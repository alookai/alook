import { afterEach, describe, expect, it, vi } from "vitest"
import {
  FANOUT_STUB_FETCH_TIMEOUT_MS,
  StubFetchTimeoutError,
  fetchStubWithTimeout,
} from "./stub-fetch"

describe("fetchStubWithTimeout", () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("returns the response and clears the timer when stub.fetch resolves in time", async () => {
    vi.useFakeTimers()
    let seenSignal: AbortSignal | undefined
    const stub = {
      fetch: vi.fn(async (request: Request) => {
        seenSignal = request.signal
        return new Response("ok", { status: 200 })
      }),
    } as unknown as DurableObjectStub

    const response = await fetchStubWithTimeout(
      stub,
      (signal) => new Request("http://internal/broadcast", { method: "POST", signal }),
      FANOUT_STUB_FETCH_TIMEOUT_MS,
    )

    expect(response.status).toBe(200)
    expect(await response.text()).toBe("ok")
    expect(seenSignal?.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("propagates disconnect rejections immediately and clears the timer", async () => {
    vi.useFakeTimers()
    const stub = {
      fetch: vi.fn(async () => {
        throw new Error("Network connection lost.")
      }),
    } as unknown as DurableObjectStub

    await expect(
      fetchStubWithTimeout(
        stub,
        (signal) => new Request("http://internal/broadcast", { method: "POST", signal }),
        FANOUT_STUB_FETCH_TIMEOUT_MS,
      ),
    ).rejects.toThrow("Network connection lost.")

    expect(vi.getTimerCount()).toBe(0)
  })

  it("clears the timer and rethrows when stub.fetch throws synchronously", async () => {
    vi.useFakeTimers()
    const stub = {
      fetch: vi.fn(() => {
        throw new Error("sync DO failure")
      }),
    } as unknown as DurableObjectStub

    await expect(
      fetchStubWithTimeout(
        stub,
        (signal) => new Request("http://internal/broadcast", { method: "POST", signal }),
        FANOUT_STUB_FETCH_TIMEOUT_MS,
      ),
    ).rejects.toThrow("sync DO failure")

    expect(vi.getTimerCount()).toBe(0)
  })

  it("times out stalled DO RPC calls, aborts the signal, and ignores late rejections", async () => {
    vi.useFakeTimers()
    let seenSignal: AbortSignal | undefined
    let rejectLate!: (reason: unknown) => void
    const stub = {
      fetch: vi.fn((request: Request) => {
        seenSignal = request.signal
        return new Promise<Response>((_resolve, reject) => {
          rejectLate = reject
        })
      }),
    } as unknown as DurableObjectStub

    const pending = fetchStubWithTimeout(
      stub,
      (signal) => new Request("http://internal/broadcast", { method: "POST", signal }),
      5_000,
    )
    const settled = pending.catch((err) => err)

    await vi.advanceTimersByTimeAsync(5_000)

    const error = await settled
    expect(error).toBeInstanceOf(StubFetchTimeoutError)
    expect((error as StubFetchTimeoutError).timeoutMs).toBe(5_000)
    expect(seenSignal?.aborted).toBe(true)
    expect(seenSignal?.reason).toBe(error)
    expect(vi.getTimerCount()).toBe(0)

    rejectLate(new Error("Network connection lost."))
    await Promise.resolve()
  })

  it("cancels a late response body stream if stub.fetch resolves after timeout", async () => {
    vi.useFakeTimers()
    const cancel = vi.fn(async () => {})
    let resolveLate!: (response: Response) => void
    const stub = {
      fetch: vi.fn(() => new Promise<Response>((resolve) => {
        resolveLate = resolve
      })),
    } as unknown as DurableObjectStub

    const pending = fetchStubWithTimeout(
      stub,
      (signal) => new Request("http://internal/broadcast", { method: "POST", signal }),
      5_000,
    )
    const settled = pending.catch((err) => err)

    await vi.advanceTimersByTimeAsync(5_000)
    expect(await settled).toBeInstanceOf(StubFetchTimeoutError)

    const lateBody = new ReadableStream({
      start() {},
      cancel,
    })
    resolveLate(new Response(lateBody, { status: 200 }))
    await Promise.resolve()
    await Promise.resolve()

    expect(cancel).toHaveBeenCalledTimes(1)
  })
})
