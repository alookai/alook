import { describe, expect, it } from "vitest"
import { mapWithConcurrency, runBoundedSettled, runBoundedTasks } from "./concurrency"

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
})
