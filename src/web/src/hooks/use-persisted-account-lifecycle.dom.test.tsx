import React from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { resetClientErrorTelemetryForTests } from "@alook/shared/client-errors"
import * as clientErrors from "@/lib/client-errors"
import { act, render } from "@/test/react-dom-harness"
import { usePersistedAccountLifecycle } from "./use-persisted-account-lifecycle"

function LifecycleHarness({
  persister,
  onRetired,
}: {
  persister: Parameters<typeof usePersistedAccountLifecycle>[0]
  onRetired: Parameters<typeof usePersistedAccountLifecycle>[1]
}) {
  usePersistedAccountLifecycle(persister, onRetired)
  return null
}

describe("usePersistedAccountLifecycle WebKit background IDB rejection guard", () => {
  const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState")

  afterEach(() => {
    resetClientErrorTelemetryForTests()
    if (originalVisibility) Object.defineProperty(document, "visibilityState", originalVisibility)
    else delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState
    vi.restoreAllMocks()
  })

  it("swallows rejecting flushPendingPersist on vis:hidden and pagehide without unhandled rejections or false retirement", async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)

    let visibility: DocumentVisibilityState = "visible"
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    })

    const idbError = new DOMException(
      "Attempt to get a record from database without an in-progress transaction",
      "UnknownError",
    )
    const flushPendingPersist = vi.fn(() => Promise.reject(idbError))
    const getRetirementStatus = vi.fn(async () => "current" as const)
    const onRetired = vi.fn()
    const breadcrumbSpy = vi.spyOn(clientErrors, "recordClientErrorBreadcrumb")

    try {
      const mounted = render(
        <LifecycleHarness
          persister={{
            isCurrent: async () => true,
            getRetirementStatus,
            flushPendingPersist,
          }}
          onRetired={onRetired}
        />,
      )

      visibility = "hidden"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        window.dispatchEvent(new Event("pagehide"))
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      expect(flushPendingPersist).toHaveBeenCalledTimes(2)
      expect(onRetired).not.toHaveBeenCalled()
      expect(unhandled).toEqual([])
      expect(breadcrumbSpy).toHaveBeenCalledWith("idb:flush")

      visibility = "visible"
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"))
        await new Promise((resolve) => setTimeout(resolve, 10))
      })
      expect(breadcrumbSpy).toHaveBeenCalledWith("idb:resume")
      mounted.unmount()
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})
