import { afterEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } from "@/lib/business-schema-lifecycle"
import { subscribeAutoReloadBlockerChanges } from "@/lib/service-worker/auto-reload-guard"
import { useSyncUnsavedDirty, useUnsavedCloseGuard } from "./use-unsaved-close-guard"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("useUnsavedCloseGuard", () => {
  it("closes immediately without canceling swipe details when clean", () => {
    const onClose = vi.fn()
    const cancel = vi.fn()
    const { result } = renderHook(() =>
      useUnsavedCloseGuard({ dirty: false, onClose }),
    )

    act(() => result.current.onOpenChange(false, { cancel, reason: "swipe" }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()
    expect(result.current.confirmOpen).toBe(false)
  })

  it("intercepts close, cancels swipe details, and resolves via Keep editing or Discard when dirty", () => {
    const onClose = vi.fn()
    const cancel = vi.fn()
    const { result } = renderHook(() =>
      useUnsavedCloseGuard({ dirty: true, onClose }),
    )

    act(() => result.current.onOpenChange(false, { cancel, reason: "swipe" }))
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(result.current.confirmOpen).toBe(true)

    act(() => result.current.cancelDiscard())
    expect(result.current.confirmOpen).toBe(false)
    expect(onClose).not.toHaveBeenCalled()

    act(() => result.current.requestClose())
    expect(result.current.confirmOpen).toBe(true)

    act(() => result.current.confirmDiscard())
    expect(result.current.confirmOpen).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it("bypasses confirmation when disabled and resets pending state across open or dirty transitions", () => {
    const onClose = vi.fn()
    const onOpen = vi.fn()
    let props = { open: true, dirty: true, disabled: false, onClose, onOpen }
    const { result, rerender } = renderHook(() => useUnsavedCloseGuard(props))

    act(() => result.current.requestClose())
    expect(result.current.confirmOpen).toBe(true)

    // External close + reopen clears stale confirmation.
    props = { ...props, open: false }
    rerender()
    expect(result.current.confirmOpen).toBe(false)
    props = { ...props, open: true }
    rerender()
    expect(result.current.confirmOpen).toBe(false)

    // onOpenChange(true) forwards onOpen and clears pending state.
    act(() => result.current.requestClose())
    expect(result.current.confirmOpen).toBe(true)
    act(() => result.current.onOpenChange(true))
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(result.current.confirmOpen).toBe(false)

    // Becoming clean hides confirmation immediately.
    act(() => result.current.requestClose())
    expect(result.current.confirmOpen).toBe(true)
    props = { ...props, dirty: false }
    rerender()
    expect(result.current.confirmOpen).toBe(false)

    // Disabled bypasses confirmation even while dirty.
    props = { ...props, dirty: true, disabled: true }
    rerender()
    act(() => result.current.requestClose())
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(result.current.confirmOpen).toBe(false)
  })

  it("blocks auto-reload while dirty and open, and notifies when becoming clean, closed, or unmounted", () => {
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    const observedClean: boolean[] = []
    const unsubChanges = subscribeAutoReloadBlockerChanges(() => {
      observedClean.push(isDocumentCleanForAutoUpdate())
    })
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      let props = { open: true, dirty: false, disabled: false, onClose: vi.fn() }
      const { rerender, unmount } = renderHook(() => useUnsavedCloseGuard(props))
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      props = { ...props, dirty: true }
      rerender()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      observedClean.length = 0
      props = { ...props, dirty: false }
      rerender()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      expect(observedClean).toContain(true)

      props = { ...props, dirty: true }
      rerender()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      observedClean.length = 0
      unmount()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      expect(observedClean).toContain(true)

      // useSyncUnsavedDirty also protects dirty sub-forms and releases on unmount
      const synced = renderHook(() => useSyncUnsavedDirty(true))
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      synced.unmount()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      unsubChanges()
      unregisterProbe()
    }
  })
})
