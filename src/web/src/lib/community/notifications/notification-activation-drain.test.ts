import { afterEach, describe, expect, it, vi } from "vitest"
import {
  armPushActivationLock,
  isDocumentCleanForAutoUpdate,
  registerAutoReloadCleanlinessProbe,
  releasePushActivationLock,
} from "@/lib/service-worker/auto-reload-guard"
import { createNotificationActivationDrain } from "./notification-activation-drain"

describe("createNotificationActivationDrain push deep-link lock", () => {
  afterEach(() => {
    releasePushActivationLock()
    vi.useRealTimers()
  })

  it("holds auto-reload blocker during drain and releases startup push lock immediately when peek returns null", async () => {
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      armPushActivationLock()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      let resolvePeek!: (value: null) => void
      const drain = createNotificationActivationDrain({
        peek: () => new Promise<null>((resolve) => { resolvePeek = resolve }),
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        hrefFor: () => "/c/me",
      })
      const pending = drain.drain()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      resolvePeek(null)
      await pending
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      removeProbe()
    }
  })

  it("does not ack an activation if shouldAbortAck trips before ack runs (preserving re-drain on new document)", async () => {
    const ack = vi.fn(async () => undefined)
    const navigate = vi.fn()
    let abortAck = false
    const drain = createNotificationActivationDrain({
      peek: vi.fn().mockResolvedValueOnce({ notificationId: "notif-1", viewerUserId: "u1" }).mockResolvedValueOnce(null),
      ack,
      expectedViewerUserId: "u1",
      hrefFor: () => "/c/channels/s1/c1",
      queueDismiss: vi.fn(),
      navigate: (href) => {
        navigate(href)
        abortAck = true
      },
      shouldAbortAck: () => abortAck,
    })

    await drain.drain()
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/c/channels/s1/c1")
    expect(ack).not.toHaveBeenCalled()
  })

  it("auto-releases armPushActivationLock after bounded timeout when no drain runs", () => {
    vi.useFakeTimers()
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      armPushActivationLock(1_500)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      vi.advanceTimersByTime(1_499)
      expect(isDocumentCleanForAutoUpdate()).toBe(false)
      vi.advanceTimersByTime(1)
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      removeProbe()
    }
  })
})
