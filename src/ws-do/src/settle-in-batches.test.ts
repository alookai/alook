import { describe, expect, it, vi } from "vitest"
import { settleInBatches, settleWithConcurrency } from "./settle-in-batches"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

describe("settleInBatches", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "throws synchronously for invalid batch size %s",
    (batchSize) => {
      const mapper = vi.fn(async (value: number) => value)

      expect(() => settleInBatches([1], mapper, batchSize)).toThrow(RangeError)
      expect(mapper).not.toHaveBeenCalled()
    },
  )

  it.each([0, 1, 40, 41, 81, 1000])(
    "settles %i inputs in input-index order",
    async (inputCount) => {
      const inputs = Array.from({ length: inputCount }, (_, index) => index)
      let active = 0
      let maxActive = 0
      const mapper = vi.fn(async (value: number, index: number) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        active -= 1
        return `${index}:${value}`
      })

      const results = await settleInBatches(inputs, mapper, 40)

      expect(results).toEqual(inputs.map((value, index) => ({
        status: "fulfilled",
        value: `${index}:${value}`,
      })))
      expect(mapper).toHaveBeenCalledTimes(inputCount)
      expect(maxActive).toBe(Math.min(inputCount, 40))
    },
  )

  it("waits for every item in one batch before starting the next", async () => {
    const gates = Array.from({ length: 41 }, () => deferred<number>())
    const started: number[] = []
    const execution = settleInBatches(gates, async (gate, index) => {
      started.push(index)
      return gate.promise
    }, 40)

    await vi.waitFor(() => expect(started).toEqual(Array.from({ length: 40 }, (_, index) => index)))
    for (let index = 0; index < 39; index++) gates[index].resolve(index)
    await Promise.resolve()
    expect(started).toHaveLength(40)

    gates[39].resolve(39)
    await vi.waitFor(() => expect(started).toHaveLength(41))
    gates[40].resolve(40)

    await expect(execution).resolves.toEqual(Array.from({ length: 41 }, (_, index) => ({
      status: "fulfilled",
      value: index,
    })))
  })

  it("preserves input indexes when items settle out of order", async () => {
    const gates = Array.from({ length: 3 }, () => deferred<string>())
    const execution = settleInBatches(gates, (gate) => gate.promise, 3)

    gates[2].resolve("third")
    gates[0].resolve("first")
    gates[1].reject(new Error("second failed"))

    const results = await execution

    expect(results[0]).toEqual({ status: "fulfilled", value: "first" })
    expect(results[1]).toEqual({ status: "rejected", reason: expect.any(Error) })
    expect(results[2]).toEqual({ status: "fulfilled", value: "third" })
  })

  it("settles synchronous throws and rejections without blocking later items", async () => {
    const mapper = vi.fn((value: number) => {
      if (value === 1) throw new Error("sync")
      if (value === 2) return Promise.reject(new Error("async"))
      return Promise.resolve(value)
    })

    const results = await settleInBatches([0, 1, 2, 3], mapper, 2)

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
      "fulfilled",
    ])
    expect(mapper).toHaveBeenCalledTimes(4)
  })
})

describe("settleWithConcurrency", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "throws synchronously for invalid concurrency %s",
    (concurrency) => {
      const mapper = vi.fn(async (value: number) => value)

      expect(() => settleWithConcurrency([1], mapper, concurrency)).toThrow(RangeError)
      expect(mapper).not.toHaveBeenCalled()
    },
  )

  it.each([0, 1, 80, 81, 300])(
    "settles %i inputs in input-index order with bounded concurrency",
    async (inputCount) => {
      const inputs = Array.from({ length: inputCount }, (_, index) => index)
      let active = 0
      let maxActive = 0
      const mapper = vi.fn(async (value: number, index: number) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Promise.resolve()
        active -= 1
        return `${index}:${value}`
      })

      const results = await settleWithConcurrency(inputs, mapper, 80)

      expect(results).toEqual(inputs.map((value, index) => ({
        status: "fulfilled",
        value: `${index}:${value}`,
      })))
      expect(mapper).toHaveBeenCalledTimes(inputCount)
      expect(maxActive).toBe(Math.min(inputCount, 80))
    },
  )

  it("starts queued items immediately when any slot finishes without waiting on stragglers", async () => {
    const gates = Array.from({ length: 5 }, () => deferred<number>())
    const started: number[] = []
    let active = 0
    let maxActive = 0
    const execution = settleWithConcurrency(gates, async (gate, index) => {
      started.push(index)
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        return await gate.promise
      } finally {
        active -= 1
      }
    }, 3)

    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]))
    expect(maxActive).toBe(3)

    gates[1].resolve(10)
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]))
    expect(active).toBe(3)

    gates[3].resolve(30)
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4]))
    expect(maxActive).toBe(3)

    gates[4].resolve(40)
    gates[2].resolve(20)
    gates[0].resolve(0)

    await expect(execution).resolves.toEqual([
      { status: "fulfilled", value: 0 },
      { status: "fulfilled", value: 10 },
      { status: "fulfilled", value: 20 },
      { status: "fulfilled", value: 30 },
      { status: "fulfilled", value: 40 },
    ])
  })

  it("preserves input indexes when items settle out of order", async () => {
    const gates = Array.from({ length: 4 }, () => deferred<string>())
    const execution = settleWithConcurrency(gates, (gate) => gate.promise, 3)

    gates[2].resolve("third")
    await vi.waitFor(() => expect(true).toBe(true))
    gates[3].resolve("fourth")
    gates[0].resolve("first")
    gates[1].reject(new Error("second failed"))

    const results = await execution

    expect(results[0]).toEqual({ status: "fulfilled", value: "first" })
    expect(results[1]).toEqual({ status: "rejected", reason: expect.any(Error) })
    expect(results[2]).toEqual({ status: "fulfilled", value: "third" })
    expect(results[3]).toEqual({ status: "fulfilled", value: "fourth" })
  })

  it("settles synchronous throws and rejections without stalling workers", async () => {
    const mapper = vi.fn((value: number) => {
      if (value === 1) throw new Error("sync")
      if (value === 2) return Promise.reject(new Error("async"))
      return Promise.resolve(value)
    })

    const results = await settleWithConcurrency([0, 1, 2, 3, 4], mapper, 2)

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
      "fulfilled",
      "fulfilled",
    ])
    expect(mapper).toHaveBeenCalledTimes(5)
  })
})
