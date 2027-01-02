import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { ApiError, CommunityApiError } from "@/lib/errors"
import { registerActiveUserWsNetworkProbe } from "@/lib/ws-network-probe-bridge"
import { useUploadFile } from "./uploads"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/service-worker/auto-reload-guard"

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
const sizedFile = (size: number) => {
  const file = new File(["x"], "large.bin", { type: "application/octet-stream" })
  Object.defineProperty(file, "size", { value: size })
  return file
}
const stallUntilAbort = (
  _path: string,
  options?: {
    signal?: AbortSignal
    uploadProgress?: { onProgress?: (loaded: number, total?: number) => void; onUploadComplete?: () => void }
  },
) =>
  new Promise((_resolve, reject) => {
    const onAbort = () => reject(options?.signal?.reason ?? new DOMException("Aborted", "AbortError"))
    if (options?.signal?.aborted) { onAbort(); return }
    options?.signal?.addEventListener("abort", onAbort, { once: true })
  })

const trickleProgressUntilAbort = (
  _path: string,
  options?: {
    signal?: AbortSignal
    uploadProgress?: { onProgress?: (loaded: number, total?: number) => void; onUploadComplete?: () => void }
  },
) =>
  new Promise((_resolve, reject) => {
    let loaded = 0
    const tick = setInterval(() => {
      loaded += 1024
      options?.uploadProgress?.onProgress?.(loaded)
    }, 5_000)
    const onAbort = () => {
      clearInterval(tick)
      reject(options?.signal?.reason ?? new DOMException("Aborted", "AbortError"))
    }
    if (options?.signal?.aborted) {
      onAbort()
      return
    }
    options?.signal?.addEventListener("abort", onAbort, { once: true })
  })

describe("useUploadFile timeout and transient retry", () => {
  it("retries once after backoff on network drop ApiError(0) with a fresh FormData body and respects abort during backoff", async () => {
    vi.useFakeTimers()
    api
      .mockRejectedValueOnce(new ApiError("Unable to connect", 0))
      .mockResolvedValueOnce(okResult)

    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })
    const uploadPromise = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    const uploaded = await uploadPromise
    expect(uploaded).toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[0]?.[1]?.body).toBeInstanceOf(FormData)
    expect(api.mock.calls[1]?.[1]?.body).toBeInstanceOf(FormData)
    expect(api.mock.calls[0]?.[1]?.body).not.toBe(api.mock.calls[1]?.[1]?.body)

    // Caller abort during retry backoff cancels immediately without launching attempt 2
    api.mockReset()
    const abortCtrl = new AbortController()
    const assertActive = Object.assign(() => {}, { signal: abortCtrl.signal })
    api.mockRejectedValueOnce(new ApiError("Unable to connect", 0))
    const pendingBackoff = result.current.mutateAsync({ target: { dmId: "dm_1" }, file: sampleFile(), assertActive })
    const settledAbort = expect(pendingBackoff).rejects.toMatchObject({ name: "AbortError" })
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    abortCtrl.abort(new DOMException("Cancelled during backoff", "AbortError"))
    await settledAbort
    expect(api).toHaveBeenCalledTimes(1)
  })

  it(
    "scales outer budget by size when bytes advance: retries <= 10 MiB once, extends > 10 MiB without blind retry",
    async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })

    // Small file with active trickle progress stays alive past 10s stall window until 31s outer budget, then retries.
    api.mockImplementationOnce(trickleProgressUntilAbort).mockResolvedValueOnce(okResult)
    const recoverPromise = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
    expect(api).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    await expect(recoverPromise).resolves.toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(2)

    // Small file exceeding outer budget twice records upload_budget_timeout.
    api.mockReset()
    flushAnalyticsEvents()
    sendBeacon.mockClear()
    api.mockImplementation(trickleProgressUntilAbort)
    const failSmall = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    const settledSmall = expect(failSmall).rejects.toMatchObject({ name: "TimeoutError" })
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000 + 350 + 31_000) })
    await settledSmall
    expect(api).toHaveBeenCalledTimes(2)

    flushAnalyticsEvents()
    const batches = await Promise.all(
      sendBeacon.mock.calls.map(async (call) =>
        JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> },
      ),
    )
    expect(batches.flatMap((b) => b.events)).toContainEqual(
      expect.objectContaining({
        name: "attachment.upload",
        outcome: "timeout",
        errorCode: "upload_budget_timeout",
      }),
    )

    // Mobile photo (5 MiB <= 10 MiB -> 30s + 20s = 50s outer budget): retries once on budget timeout and recovers.
    api.mockReset()
    api.mockImplementationOnce(trickleProgressUntilAbort).mockResolvedValueOnce(okResult)
    let photoSettled = false
    const recoverPhoto = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sizedFile(5 * 1024 * 1024) })
      .finally(() => { photoSettled = true })
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000) })
    expect(photoSettled).toBe(false)
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000 + 350) })
    await expect(recoverPhoto).resolves.toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(2)

    // Large file (12 MiB > 10 MiB -> 30s + 48s = 78s outer budget): fails after 1 attempt without blind retry.
    api.mockReset()
    api.mockImplementation(trickleProgressUntilAbort)
    const failLargeOnce = result.current.mutateAsync({
      target: { channelId: "ch_1" },
      file: sizedFile(12 * 1024 * 1024),
    })
    const settledLargeOnce = expect(failLargeOnce).rejects.toMatchObject({ name: "TimeoutError" })
    await act(async () => { await vi.advanceTimersByTimeAsync(78_000) })
    await settledLargeOnce
    expect(api).toHaveBeenCalledTimes(1)
  })

  it(
    "aborts stalled uploads at 10s (upload_stall) and post-upload blackholes at 12s (upload_response_timeout)",
    async () => {
    vi.useFakeTimers()
    const probe = vi.fn()
    const unregister = registerActiveUserWsNetworkProbe(probe)
    try {
      const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })

      // 1. Phase 1: 0-byte stall (including non-advancing 0-delta progress ticks) aborts at 10s and retries once.
      api.mockImplementation((_path: string, options?: {
        signal?: AbortSignal
        uploadProgress?: { onProgress?: (loaded: number) => void }
      }) => new Promise((_resolve, reject) => {
        const t = setInterval(() => options?.uploadProgress?.onProgress?.(0), 3_000)
        options?.signal?.addEventListener("abort", () => {
          clearInterval(t)
          reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError"))
        }, { once: true })
      }))
      flushAnalyticsEvents()
      sendBeacon.mockClear()
      const stallFail = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
      const settledStall = expect(stallFail).rejects.toMatchObject({ name: "TimeoutError" })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000 + 350 + 10_000) })
      await settledStall
      expect(api).toHaveBeenCalledTimes(2)
      expect(probe).toHaveBeenCalledWith("mutation_timeout")

      flushAnalyticsEvents()
      const stallBatches = await Promise.all(
        sendBeacon.mock.calls.map(async (call) =>
          JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> },
        ),
      )
      expect(stallBatches.flatMap((b) => b.events)).toContainEqual(
        expect.objectContaining({ name: "attachment.upload", outcome: "timeout", errorCode: "upload_stall" }),
      )

      // 2. Phase 2: small file immediately flushes TCP buffer (onUploadComplete) then hangs -> aborts at 12s.
      api.mockReset()
      probe.mockClear()
      flushAnalyticsEvents()
      sendBeacon.mockClear()
      api.mockImplementation((_path: string, options?: {
        signal?: AbortSignal
        uploadProgress?: { onProgress?: (loaded: number) => void; onUploadComplete?: () => void }
      }) => new Promise((_resolve, reject) => {
        options?.uploadProgress?.onProgress?.(4096)
        options?.uploadProgress?.onUploadComplete?.()
        options?.signal?.addEventListener("abort", () => {
          reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError"))
        }, { once: true })
      }))
      const respFail = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
      const settledResp = expect(respFail).rejects.toMatchObject({ name: "TimeoutError" })
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000 + 350 + 12_000) })
      await settledResp
      expect(api).toHaveBeenCalledTimes(2)
      expect(probe).toHaveBeenCalledWith("mutation_timeout")

      flushAnalyticsEvents()
      const respBatches = await Promise.all(
        sendBeacon.mock.calls.map(async (call) =>
          JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> },
        ),
      )
      expect(respBatches.flatMap((b) => b.events)).toContainEqual(
        expect.objectContaining({
          name: "attachment.upload",
          outcome: "timeout",
          errorCode: "upload_response_timeout",
        }),
      )

      // 3. Network drop ApiError(0) records network_error without duplicating api/client.ts probe,
      // and built-in meme JSON skips uploadProgress.
      api.mockReset()
      probe.mockClear()
      flushAnalyticsEvents()
      sendBeacon.mockClear()
      api.mockRejectedValue(new ApiError("Load failed", 0))
      const netFail = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
      const settledNet = expect(netFail).rejects.toBeInstanceOf(ApiError)
      await act(async () => { await vi.advanceTimersByTimeAsync(350) })
      await settledNet
      expect(probe).not.toHaveBeenCalled()
      flushAnalyticsEvents()
      const netBatches = await Promise.all(
        sendBeacon.mock.calls.map(async (call) =>
          JSON.parse(await (call[1] as Blob).text()) as { events: Array<Record<string, unknown>> },
        ),
      )
      expect(netBatches.flatMap((b) => b.events)).toContainEqual(
        expect.objectContaining({ name: "attachment.upload", outcome: "error", errorCode: "network_error" }),
      )

      api.mockReset()
      api.mockResolvedValueOnce(okResult)
      await result.current.mutateAsync({
        target: { channelId: "ch_1" },
        file: sampleFile(),
        builtinMemeSlug: "alook-cooking",
      })
      expect(api.mock.calls[0]?.[1]?.uploadProgress).toBeUndefined()
    } finally {
      unregister()
    }
  })

  it("reports cancelled (not timeout) when the account origin retires concurrently with an upload timeout", async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })

    api.mockImplementationOnce(stallUntilAbort)
    const uploadPromise = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
    const settled = expect(uploadPromise).rejects.toMatchObject({ name: "AbortError" })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
      registry.runtime.lifecycle.setState((s) => ({ active: false, generation: s.generation + 1 }))
      await vi.advanceTimersByTimeAsync(31_000)
    })
    await settled
    expect(api).toHaveBeenCalledTimes(1)
  })

  it("never retries HTTP 4xx/5xx responses (including CommunityApiError 503), plain errors, or caller aborts", async () => {
    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })

    const nonRetryableErrors = [
      new CommunityApiError({ code: "invalid_input", message: "bad", retryable: false }, 400),
      new CommunityApiError({ code: "not_allowed", message: "forbidden", retryable: false }, 403),
      new ApiError("too large", 413),
      new CommunityApiError({ code: "rate_limited", message: "slow down", retryable: true }, 429),
      new ApiError("server error", 500),
      new ApiError("upload 503", 503),
      new CommunityApiError({ code: "temporarily_unavailable", message: "down", retryable: true }, 503),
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

  it("holds an auto-reload blocker for the entire in-flight upload and releases it on settlement", async () => {
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    let releaseUpload!: (value: unknown) => void
    api.mockImplementationOnce(() => new Promise((resolve) => { releaseUpload = resolve }))
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })
      const pending = result.current.mutateAsync({ target: { channelId: "ch_1" }, file: sampleFile() })
      await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(1))
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      releaseUpload({ attachment: { id: "att-1" } })
      await pending
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      removeProbe()
    }
  })

  it("retries video upload once without thumbnail on HTTP 400 and preserves transient retry budget", async () => {
    vi.useFakeTimers()
    const videoFile = new File(["mp4"], "clip.mp4", { type: "video/mp4" })
    const thumb = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" })
    api
      .mockRejectedValueOnce(new ApiError("Thumbnail is only supported for images", 400))
      .mockRejectedValueOnce(new ApiError("Unable to connect", 0))
      .mockResolvedValueOnce(okResult)

    const { result } = renderHook(() => useUploadFile(), { wrapper: Owner })
    const uploadPromise = result.current.mutateAsync({
      target: { channelId: "ch_1" },
      file: videoFile,
      thumbnailBlob: thumb,
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    await expect(uploadPromise).resolves.toEqual(okResult)
    expect(api).toHaveBeenCalledTimes(3)
    expect((api.mock.calls[0]?.[1]?.body as FormData).has("thumbnail")).toBe(true)
    expect((api.mock.calls[1]?.[1]?.body as FormData).has("thumbnail")).toBe(false)
    expect((api.mock.calls[2]?.[1]?.body as FormData).has("thumbnail")).toBe(false)
  })
})
