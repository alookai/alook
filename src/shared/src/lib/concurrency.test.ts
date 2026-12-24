import { describe, expect, it } from "vitest"
import { mapWithConcurrency, pipelineBounded, runBoundedSettled, runBoundedTasks } from "./concurrency"

const tick = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe("concurrency helpers", () => {
  it("returns empty array for empty input without invoking worker", async () => {
    let calls = 0
    const result = await mapWithConcurrency([], 4, async () => {
      calls += 1
      return 1
    })
    expect(result).toEqual([])
    expect(calls).toBe(0)
  })

  it("preserves input order while enforcing the concurrency cap", async () => {
    let active = 0
    let maxActive = 0
    const delays = [25, 5, 20, 1, 15, 3]
    const result = await mapWithConcurrency(delays, 2, async (delay, index) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await tick(delay)
      active -= 1
      return `${index}:${delay}`
    })
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(result).toEqual(["0:25", "1:5", "2:20", "3:1", "4:15", "5:3"])
  })

  it.each([0, -1, Number.NaN, Number.NEGATIVE_INFINITY])(
    "clamps non-positive or non-finite limit (%s) to sequential concurrency of 1",
    async (limit) => {
      let active = 0
      let maxActive = 0
      const result = await mapWithConcurrency([1, 2, 3], limit, async (item) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await tick(5)
        active -= 1
        return item * 10
      })
      expect(maxActive).toBe(1)
      expect(result).toEqual([10, 20, 30])
    },
  )

  it("runs all items concurrently when maxConcurrency is Infinity", async () => {
    let active = 0
    let maxActive = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const promise = mapWithConcurrency([1, 2, 3, 4], Number.POSITIVE_INFINITY, async (item) => {
      active += 1
      maxActive = Math.max(maxActive, active)
      if (active === 4) release()
      await gate
      active -= 1
      return item
    })
    expect(await promise).toEqual([1, 2, 3, 4])
    expect(maxActive).toBe(4)
  })

  it("propagates worker rejections in mapWithConcurrency and runBoundedTasks", async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (item) => {
        if (item === 2) throw new Error("boom-2")
        return item
      }),
    ).rejects.toThrow("boom-2")

    const executed: number[] = []
    await expect(
      runBoundedTasks(
        [
          async () => {
            executed.push(1)
          },
          async () => {
            throw new Error("task-fail")
          },
        ],
        1,
      ),
    ).rejects.toThrow("task-fail")
    expect(executed).toEqual([1])
  })

  it("runs all tasks and counts rejections in runBoundedSettled", async () => {
    let active = 0
    let maxActive = 0
    const completed: number[] = []
    const failures = await runBoundedSettled(
      [0, 1, 2, 3, 4].map((n) => async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await tick(5)
        active -= 1
        if (n % 2 === 1) throw new Error(`fail-${n}`)
        completed.push(n)
      }),
      2,
    )
    expect(maxActive).toBeLessThanOrEqual(2)
    expect(failures).toBe(2)
    expect(completed.sort((a, b) => a - b)).toEqual([0, 2, 4])
  })

  it("stops launching remaining items and settles in-flight workers before rethrowing on worker throw", async () => {
    const started: number[] = []
    let inFlightFinished = false
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4], 2, async (item) => {
        started.push(item)
        if (item === 0) {
          await tick(25)
          inFlightFinished = true
          return item
        }
        if (item === 1) {
          await tick(5)
          throw new Error("boom-1")
        }
        return item
      }),
    ).rejects.toThrow("boom-1")
    // In-flight worker (item 0) settled BEFORE mapWithConcurrency rejected,
    // and remaining items (2, 3, 4) were NEVER launched after rejection.
    expect(inFlightFinished).toBe(true)
    expect(started).toEqual([0, 1])
  })

  it("honors shouldStop in mapWithConcurrency while completing earlier indices", async () => {
    const started: number[] = []
    const res = await mapWithConcurrency(
      [0, 1, 2, 3, 4, 5],
      2,
      async (item) => {
        started.push(item)
        await tick(item === 0 ? 25 : 5)
        return item === 1 ? { ok: false, idx: item } : { ok: true, idx: item }
      },
      { shouldStop: (r) => !r.ok },
    )
    expect(started).toEqual([0, 1])
    expect(res[0]).toEqual({ ok: true, idx: 0 })
    expect(res[1]).toEqual({ ok: false, idx: 1 })
    expect(res[2]).toBeUndefined()
  })

  it("pipelineBounded overlaps prepares, consumes in strict order, cancels on stop, and never deadlocks on prepare throw", async () => {
    // 1. Overlaps prepare while consuming strictly sequentially + stops early
    const prepared: number[] = []
    const consumed: number[] = []
    const stopped = await pipelineBounded(
      [0, 1, 2, 3, 4, 5],
      2,
      async (item) => {
        prepared.push(item)
        await tick(item <= 1 ? 5 : 40)
        return item * 10
      },
      async (val, idx) => {
        consumed.push(val)
        return idx === 1 ? "stopped-at-1" : undefined
      },
    )
    expect(stopped).toBe("stopped-at-1")
    expect(consumed).toEqual([0, 10])
    expect(prepared.length).toBeLessThan(6)

    // 2. Unexpected throw in prepare settles all workers without deadlocking await preparedPromises[i]
    const startedBeforeThrow: number[] = []
    let item0Settled = false
    await expect(
      pipelineBounded(
        [0, 1, 2, 3, 4],
        2,
        async (item) => {
          startedBeforeThrow.push(item)
          if (item === 0) {
            await tick(20)
            item0Settled = true
            return "ok-0"
          }
          if (item === 1) {
            await tick(5)
            throw new Error("prepare-boom-1")
          }
          return `ok-${item}`
        },
        async () => undefined,
      ),
    ).rejects.toThrow("prepare-boom-1")
    expect(item0Settled).toBe(true)
    expect(startedBeforeThrow).toEqual([0, 1])

    // 3. P1-2 regression: shouldStop triggering while consume returns undefined returns undefined (NEVER throws null!)
    const seen: number[] = []
    const res = await pipelineBounded(
      [0, 1, 2, 3],
      2,
      async (item) => item,
      async (val) => {
        seen.push(val)
        return undefined
      },
      { shouldStop: (val) => val === 1 },
    )
    expect(res).toBeUndefined()
    expect(seen).toEqual([0, 1])

    // 4. Backpressure: fast prepare + slow consume never buffers more than maxConcurrency ahead
    let maxAhead = 0
    let preparedCount = 0
    let consumedCount = 0
    await pipelineBounded(
      [0, 1, 2, 3, 4, 5],
      2,
      async (item) => {
        preparedCount += 1
        maxAhead = Math.max(maxAhead, preparedCount - consumedCount)
        return item
      },
      async () => {
        await tick(10)
        consumedCount += 1
        return undefined
      },
    )
    expect(maxAhead).toBeLessThanOrEqual(2)
  })
})
