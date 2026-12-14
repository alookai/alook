import { describe, expect, it, vi } from "vitest"
import { isRetryableR2Error, R2_TRANSIENT_BASE_DELAY_MS, R2_TRANSIENT_MAX_RETRIES, withR2Retry } from "@alook/shared/r2-retry"

describe("isRetryableR2Error", () => {
  it.each([
    new Error("put: We encountered an internal error. Please try again. (10001)"),
    new Error("get: We encountered an internal error. Please try again. (10001)"),
    new Error("wrapped", { cause: new Error("head: internal error (10001)") }),
    Object.assign(new Error("R2 internal error"), { code: 10001 }),
    new Error("R2 failed with code: 10001"),
  ])("classifies R2 10001 internal error as retryable: %s", (error) => {
    expect(isRetryableR2Error(error)).toBe(true)
  })

  it.each([
    new Error("R2 unavailable"),
    new Error("Invalid ETag"),
    new Error("attachment content verification failed"),
    new Error("internal error (10002)"),
    new Error("entity 100010 not found"),
    null,
    undefined,
  ])("does not classify non-10001 error as retryable: %s", (error) => {
    expect(isRetryableR2Error(error)).toBe(false)
  })
})

describe("withR2Retry", () => {
  it("retries up to maxRetries with exponential backoff and returns on recovery", async () => {
    const delays: number[] = []
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error("put: We encountered an internal error. Please try again. (10001)"))
      .mockRejectedValueOnce(new Error("put: We encountered an internal error. Please try again. (10001)"))
      .mockResolvedValueOnce("stored")

    const result = await withR2Retry(fn, {
      op: "put",
      sleep: async (ms) => { delays.push(ms) },
    })

    expect(result).toBe("stored")
    expect(fn).toHaveBeenCalledTimes(R2_TRANSIENT_MAX_RETRIES + 1)
    expect(delays).toEqual([R2_TRANSIENT_BASE_DELAY_MS, R2_TRANSIENT_BASE_DELAY_MS * 2])
  })

  it("rethrows after exhausting bounded retries on persistent 10001 errors", async () => {
    const delays: number[] = []
    const err = new Error("put: We encountered an internal error. Please try again. (10001)")
    const fn = vi.fn().mockRejectedValue(err)

    await expect(
      withR2Retry(fn, {
        op: "put",
        sleep: async (ms) => { delays.push(ms) },
      }),
    ).rejects.toBe(err)

    expect(fn).toHaveBeenCalledTimes(R2_TRANSIENT_MAX_RETRIES + 1)
    expect(delays).toEqual([R2_TRANSIENT_BASE_DELAY_MS, R2_TRANSIENT_BASE_DELAY_MS * 2])
  })

  it("fails immediately without sleeping on non-10001 errors", async () => {
    const sleep = vi.fn(async () => {})
    const fn = vi.fn().mockRejectedValue(new Error("permission denied"))

    await expect(withR2Retry(fn, { op: "get", sleep })).rejects.toThrow("permission denied")
    expect(fn).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it("retries Network connection lost only when retryNetworkLoss is enabled", async () => {
    const sleep = vi.fn(async () => {})
    const err = new Error("Network connection lost.")
    await expect(withR2Retry(async () => { throw err }, { op: "put", sleep })).rejects.toBe(err)
    expect(sleep).not.toHaveBeenCalled()

    const fn = vi.fn()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce("recovered")
    const result = await withR2Retry(fn, { op: "get", retryNetworkLoss: true, sleep })
    expect(result).toBe("recovered")
    expect(fn).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledTimes(1)
  })

  it("stops retrying immediately when signal is aborted before attempt 0, mid-attempt, or during backoff", async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    const fn0 = vi.fn(async () => "never")
    await expect(
      withR2Retry(fn0, { op: "get", retryNetworkLoss: true, signal: preAborted.signal }),
    ).rejects.toThrow()
    expect(fn0).not.toHaveBeenCalled()

    const ac = new AbortController()
    const sleep = vi.fn(async () => {})
    const err = new Error("Network connection lost.")
    const fn = vi.fn(async () => {
      ac.abort()
      throw err
    })

    await expect(
      withR2Retry(fn, { op: "get", retryNetworkLoss: true, signal: ac.signal, sleep }),
    ).rejects.toBe(err)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()

    const ac2 = new AbortController()
    const fn2 = vi.fn().mockRejectedValue(err)
    const p = withR2Retry(fn2, {
      op: "get",
      retryNetworkLoss: true,
      signal: ac2.signal,
      baseDelayMs: 60_000,
    })
    await Promise.resolve()
    ac2.abort()
    await expect(p).rejects.toBe(err)
    expect(fn2).toHaveBeenCalledTimes(1)
  })
})
