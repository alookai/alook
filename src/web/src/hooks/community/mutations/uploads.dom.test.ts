import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { ApiError, CommunityApiError } from "@/lib/errors"
import { useUploadFile } from "./uploads"

const api = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => api(...args) }))

let client: QueryClient
let registry: CommunityDbRegistry
let sendBeacon: ReturnType<typeof vi.fn<(url: string, data?: BodyInit | null) => boolean>>

beforeEach(async () => {
  resetAnalyticsFoundationForTests()
  sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
  Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
  api.mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  registry = createCommunityDbRegistry(client, "viewer")
  await registry.preload()
})

afterEach(async () => {
  vi.useRealTimers()
  resetAnalyticsFoundationForTests()
  await act(async () => {
    await client.cancelQueries()
    await registry.cleanup()
    client.clear()
  })
})

function Owner({ children }: PropsWithChildren) {
  return createElement(QueryClientProvider, { client }, createElement(CommunityDbProvider, { registry }, children))
}

const okResult = { id: "att_1", filename: "a.png", contentType: "image/png", size: 4 }
const sampleFile = () => new File(["data"], "a.png", { type: "image/png" })

describe("useUploadFile timeout and transient retry", () => {
  it("retries once on retryable 5xx CommunityApiError and network ApiError(0) with a fresh FormData body", async () => {
    api
      .mockRejectedValueOnce(new CommunityApiError({ code: "temporarily_unavailable", message: "down", retryable: true }, 503))
      .mockResolvedValueOnce(okResult)

    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })
    const uploaded = await result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    expect(uploaded).toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[0]?.[1]?.body).toBeInstanceOf(FormData)
    expect(api.mock.calls[1]?.[1]?.body).toBeInstanceOf(FormData)
    expect(api.mock.calls[0]?.[1]?.body).not.toBe(api.mock.calls[1]?.[1]?.body)

    api.mockReset()
    api
      .mockRejectedValueOnce(new ApiError("Unable to connect", 0))
      .mockResolvedValueOnce(okResult)
    await expect(result.current.mutateAsync({ target: { dmId: "dm_1" }, file: sampleFile() })).resolves.toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(2)
  })

  it("times out a stalled upload at 30s, retries once, and records timeout when both attempts stall", async () => {
    vi.useFakeTimers()
    const stallOnce = (_path: string, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true })
      })

    api.mockImplementationOnce(stallOnce).mockResolvedValueOnce(okResult)
    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })
    const recoverPromise = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    await expect(recoverPromise).resolves.toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(2)

    api.mockReset()
    flushAnalyticsEvents()
    sendBeacon.mockClear()
    api.mockImplementation(stallOnce)
    const failPromise = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    const settled = expect(failPromise).rejects.toMatchObject({ name: "TimeoutError" })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    await settled
    expect(api).toHaveBeenCalledTimes(2)

    flushAnalyticsEvents()
    const batches = await Promise.all(sendBeacon.mock.calls.map(async (call) => JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> }))
    const events = batches.flatMap((batch) => batch.events)
    expect(events).toContainEqual(expect.objectContaining({ name: "attachment.upload", outcome: "timeout", errorCode: "timeout" }))
  })

  it("never retries 4xx errors (including 429) or caller aborts (pre-aborted and mid-flight)", async () => {
    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })

    const nonRetryableErrors = [
      new CommunityApiError({ code: "invalid_input", message: "bad", retryable: false }, 400),
      new CommunityApiError({ code: "not_allowed", message: "forbidden", retryable: false }, 403),
      new ApiError("too large", 413),
      new CommunityApiError({ code: "rate_limited", message: "slow down", retryable: true }, 429),
      new Error("unexpected"),
    ]
    for (const err of nonRetryableErrors) {
      api.mockReset()
      api.mockRejectedValueOnce(err)
      await expect(result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })).rejects.toBe(err)
      expect(api).toHaveBeenCalledTimes(1)
    }

    // Pre-aborted caller signal
    api.mockReset()
    const preAborted = new AbortController()
    preAborted.abort(new DOMException("User cancelled", "AbortError"))
    const preAssert = Object.assign(() => {}, { signal: preAborted.signal })
    await expect(result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile(), assertActive: preAssert })).rejects.toMatchObject({ name: "AbortError" })
    expect(api).not.toHaveBeenCalled()

    // Mid-flight caller abort
    api.mockReset()
    const midAbort = new AbortController()
    const midAssert = Object.assign(() => {}, { signal: midAbort.signal })
    let enteredFetch!: () => void
    const inFlight = new Promise<void>((resolve) => { enteredFetch = resolve })
    api.mockImplementationOnce((_path: string, options?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        enteredFetch()
        const onAbort = () => reject(options?.signal?.reason ?? new DOMException("Aborted", "AbortError"))
        if (options?.signal?.aborted) { onAbort(); return }
        options?.signal?.addEventListener("abort", onAbort, { once: true })
      }),
    )
    const pending = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile(), assertActive: midAssert })
    await inFlight
    midAbort.abort(new DOMException("Navigated away", "AbortError"))
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(api).toHaveBeenCalledTimes(1)
  })
})
