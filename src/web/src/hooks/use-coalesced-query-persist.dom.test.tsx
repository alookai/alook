import { StrictMode } from "react"
import { QueryClient } from "@tanstack/react-query"
import type { Persister } from "@tanstack/react-query-persist-client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  persistQueryClientRestore: vi.fn<(...args: unknown[]) => Promise<void>>(),
  subscribeCoalescedQueryPersist: vi.fn(),
}))

vi.mock("@tanstack/react-query-persist-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-query-persist-client")>()),
  persistQueryClientRestore: (...args: unknown[]) => mocks.persistQueryClientRestore(...args),
}))

vi.mock("@/lib/coalesced-query-persist", () => ({
  subscribeCoalescedQueryPersist: (...args: unknown[]) =>
    mocks.subscribeCoalescedQueryPersist(...args),
}))

import { useCoalescedQueryPersist } from "./use-coalesced-query-persist"

interface Deferred<T = void> {
  readonly promise: Promise<T>
  readonly resolve: (value: T | PromiseLike<T>) => void
  readonly reject: (reason?: unknown) => void
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const SETTLE_MICROTASK_TICKS = 6

async function settleAndFlush(settle?: () => void): Promise<void> {
  await act(async () => {
    settle?.()
    for (let i = 0; i < SETTLE_MICROTASK_TICKS; i += 1) {
      await Promise.resolve()
    }
  })
}

function makePersister(): Persister {
  return {
    persistClient: vi.fn(),
    restoreClient: vi.fn(),
    removeClient: vi.fn(),
  }
}

function HookHost({
  queryClient,
  persister,
  onSuccess,
  onError,
  onRenderRestoring,
}: {
  readonly queryClient: QueryClient
  readonly persister: Persister
  readonly onSuccess?: () => void | Promise<void>
  readonly onError?: () => void | Promise<void>
  readonly onRenderRestoring?: (isRestoring: boolean) => void
}) {
  const { isRestoring } = useCoalescedQueryPersist({
    queryClient,
    persister,
    maxAge: 60_000,
    buster: "v1",
    coalesceMs: 100,
    onSuccess,
    onError,
  })
  onRenderRestoring?.(isRestoring)
  return <div data-testid="restoring-state">{isRestoring ? "restoring" : "ready"}</div>
}

describe("useCoalescedQueryPersist unmount & StrictMode lifecycle", () => {
  let unsubscribe: ReturnType<typeof vi.fn>
  let flush: ReturnType<typeof vi.fn>

  beforeEach(() => {
    unsubscribe = vi.fn()
    flush = vi.fn()
    mocks.persistQueryClientRestore.mockReset()
    mocks.subscribeCoalescedQueryPersist.mockReset()
    mocks.subscribeCoalescedQueryPersist.mockReturnValue({ flush, unsubscribe })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("skips onSuccess, setIsRestoring, and subscription if unmounted before restore resolves", async () => {
    const restore = createDeferred<void>()
    mocks.persistQueryClientRestore.mockReturnValue(restore.promise)
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const seenRestoring: boolean[] = []
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    const view = render(
      <HookHost
        queryClient={new QueryClient()}
        persister={makePersister()}
        onSuccess={onSuccess}
        onError={onError}
        onRenderRestoring={(val) => seenRestoring.push(val)}
      />,
    )
    expect(screen.getByTestId("restoring-state").textContent).toBe("restoring")
    expect(mocks.persistQueryClientRestore).toHaveBeenCalledTimes(1)

    view.unmount()
    await settleAndFlush(() => restore.resolve())

    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(mocks.subscribeCoalescedQueryPersist).not.toHaveBeenCalled()
    expect(seenRestoring).toEqual([true])
    expect(consoleErrorSpy).not.toHaveBeenCalled()
  })

  it("skips onError and subscription without unhandled rejection if unmounted before restore rejects", async () => {
    const restore = createDeferred<void>()
    mocks.persistQueryClientRestore.mockReturnValue(restore.promise)
    const onSuccess = vi.fn()
    const onError = vi.fn()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)

    try {
      const view = render(
        <HookHost
          queryClient={new QueryClient()}
          persister={makePersister()}
          onSuccess={onSuccess}
          onError={onError}
        />,
      )
      view.unmount()
      await settleAndFlush(() => restore.reject(new Error("idb read failed")))

      expect(onSuccess).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(mocks.subscribeCoalescedQueryPersist).not.toHaveBeenCalled()
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("skips setIsRestoring and subscription when unmounted mid-async onSuccess or onError", async () => {
    // 1. Unmount while async onSuccess is still pending
    const restoreOk = createDeferred<void>()
    const successGate = createDeferred<void>()
    mocks.persistQueryClientRestore.mockReturnValueOnce(restoreOk.promise)
    const onSuccess = vi.fn(() => successGate.promise)
    const seenOk: boolean[] = []

    const okView = render(
      <HookHost
        queryClient={new QueryClient()}
        persister={makePersister()}
        onSuccess={onSuccess}
        onRenderRestoring={(val) => seenOk.push(val)}
      />,
    )
    await settleAndFlush(() => restoreOk.resolve())
    expect(onSuccess).toHaveBeenCalledTimes(1)
    okView.unmount()
    await settleAndFlush(() => successGate.resolve())

    expect(seenOk).toEqual([true])
    expect(mocks.subscribeCoalescedQueryPersist).not.toHaveBeenCalled()

    // 2. Unmount while async onError is still pending
    const restoreErr = createDeferred<void>()
    const errorGate = createDeferred<void>()
    mocks.persistQueryClientRestore.mockReturnValueOnce(restoreErr.promise)
    const onError = vi.fn(() => errorGate.promise)
    const seenErr: boolean[] = []

    const errView = render(
      <HookHost
        queryClient={new QueryClient()}
        persister={makePersister()}
        onError={onError}
        onRenderRestoring={(val) => seenErr.push(val)}
      />,
    )
    await settleAndFlush(() => restoreErr.reject(new Error("corrupt store")))
    expect(onError).toHaveBeenCalledTimes(1)
    errView.unmount()
    await settleAndFlush(() => errorGate.resolve())

    expect(seenErr).toEqual([true])
    expect(mocks.subscribeCoalescedQueryPersist).not.toHaveBeenCalled()
  })

  it("completes restore once under React 19 StrictMode and subscribes/unsubscribes cleanly", async () => {
    const restore = createDeferred<void>()
    mocks.persistQueryClientRestore.mockReturnValue(restore.promise)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const view = render(
      <StrictMode>
        <HookHost
          queryClient={new QueryClient()}
          persister={makePersister()}
          onSuccess={onSuccess}
          onError={onError}
        />
      </StrictMode>,
    )
    expect(screen.getByTestId("restoring-state").textContent).toBe("restoring")
    expect(mocks.persistQueryClientRestore).toHaveBeenCalledTimes(1)

    await settleAndFlush(() => restore.resolve())
    expect(screen.getByTestId("restoring-state").textContent).toBe("ready")
    expect(mocks.persistQueryClientRestore).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(mocks.subscribeCoalescedQueryPersist).toHaveBeenCalledTimes(1)
    expect(unsubscribe).not.toHaveBeenCalled()

    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("runs onError, transitions isRestoring to false, and subscribes once when mounted on restore error", async () => {
    const restore = createDeferred<void>()
    mocks.persistQueryClientRestore.mockReturnValue(restore.promise)
    const onSuccess = vi.fn()
    const onError = vi.fn()

    const view = render(
      <HookHost
        queryClient={new QueryClient()}
        persister={makePersister()}
        onSuccess={onSuccess}
        onError={onError}
      />,
    )
    await settleAndFlush(() => restore.reject(new Error("storage unavailable")))
    expect(screen.getByTestId("restoring-state").textContent).toBe("ready")

    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(mocks.subscribeCoalescedQueryPersist).toHaveBeenCalledTimes(1)

    view.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
