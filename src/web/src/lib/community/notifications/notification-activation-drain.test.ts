import { afterEach, describe, expect, it, vi } from "vitest"
import * as analyticsFoundation from "@/lib/analytics-foundation"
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

  it("emits push.activate telemetry for ok, navigate_failed, ack_failed, and aborted outcomes", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    try {
      const okDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_ok", viewerUserId: "u1" }).mockResolvedValueOnce(null),
        ack: vi.fn().mockResolvedValue(undefined),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_1",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
      })
      await okDrain.drain()

      const noAckDrain = createNotificationActivationDrain({
        surface: "desktop",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_noack", viewerUserId: "u1" }),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_2",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
      })
      await noAckDrain.drain()

      const navFailDrain = createNotificationActivationDrain({
        surface: "desktop",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_nav", viewerUserId: "u1" }),
        ack: vi.fn(),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_3",
        queueDismiss: vi.fn(),
        navigate: () => { throw new Error("router offline") },
      })
      await navFailDrain.drain()

      const ackFailDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_ack", viewerUserId: "u1" }),
        ack: vi.fn().mockRejectedValueOnce(new Error("ipc timeout")),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_4",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
      })
      await ackFailDrain.drain()

      let abortBeforeNav = false
      const abortPreNavDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_abort1", viewerUserId: "u1" }),
        ack: vi.fn(),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_5",
        queueDismiss: () => { abortBeforeNav = true },
        navigate: vi.fn(),
        shouldAbortAck: () => abortBeforeNav,
      })
      await abortPreNavDrain.drain()

      let abortAfterPrewarm = false
      const abortPrewarmDrain = createNotificationActivationDrain({
        surface: "desktop",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_abort2", viewerUserId: "u1" }),
        ack: vi.fn(),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_6",
        queueDismiss: vi.fn(),
        prewarm: () => { abortAfterPrewarm = true },
        navigate: vi.fn(),
        shouldAbortAck: () => abortAfterPrewarm,
      })
      await abortPrewarmDrain.drain()

      const events = trackSpy.mock.calls.map((c) => c[0])
      expect(events.map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode ?? ""])).toEqual([
        ["operation", "push.activate", "mobile", "ok", ""],
        ["operation", "push.activate", "desktop", "ok", ""],
        ["operation", "push.activate", "desktop", "error", "navigate_failed"],
        ["operation", "push.activate", "mobile", "error", "ack_failed"],
        ["operation", "push.activate", "mobile", "cancelled", "aborted"],
        ["operation", "push.activate", "desktop", "cancelled", "aborted"],
      ])
    } finally {
      trackSpy.mockRestore()
    }
  })

  it("reports onOutcome for real drains, viewer mismatch, peek error (with error detail), and concurrent rerun source only", async () => {
    const outcomes: Array<{ source?: string; outcome: string; error?: unknown }> = []
    let releaseFirstPeek!: (value: { notificationId: string; viewerUserId: string } | null) => void
    const peekError = new Error("store unavailable")
    const peek = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise<{ notificationId: string; viewerUserId: string } | null>((resolve) => {
          releaseFirstPeek = resolve
        }),
      )
      .mockResolvedValueOnce({ notificationId: "n_other", viewerUserId: "u_other" })
      .mockResolvedValueOnce({ notificationId: "n_ok", viewerUserId: "u1" })
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(peekError)
      .mockResolvedValueOnce(null)

    const drain = createNotificationActivationDrain({
      surface: "mobile",
      peek,
      ack: vi.fn().mockResolvedValue(undefined),
      expectedViewerUserId: "u1",
      hrefFor: () => "/c/me/dm_1",
      queueDismiss: vi.fn(),
      navigate: vi.fn(),
      onOutcome: (event) => {
        outcomes.push({
          source: event.source,
          outcome: event.outcome,
          ...(event.error !== undefined ? { error: event.error } : {}),
        })
      },
    })

    const firstPass = drain.drain("mount")
    void drain.drain("resume")
    releaseFirstPeek(null)
    await firstPass

    await drain.drain("channel")
    await drain.drain("visibility")

    expect(outcomes).toEqual([
      { source: "resume", outcome: "viewer_mismatch" },
      { source: "resume", outcome: "navigated" },
      { source: "channel", outcome: "peek_failed", error: peekError },
    ])
  })

  it(
    "swallows AbortError and disposed rejections in peek without emitting peek_failed and releases push lock",
    async () => {
    const outcomes: Array<{ source?: string; outcome: string }> = []
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      armPushActivationLock()
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      const abortDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockRejectedValueOnce(new DOMException("Retired community mutation owner", "AbortError")),
        hrefFor: () => "/c/me",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      await abortDrain.drain("resume")
      expect(outcomes).toEqual([])
      expect(trackSpy).not.toHaveBeenCalled()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      armPushActivationLock()
      let rejectPendingPeek!: (error: unknown) => void
      const disposedDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: () => new Promise<null>((_, reject) => {
          rejectPendingPeek = reject
        }),
        hrefFor: () => "/c/me",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      const pending = disposedDrain.drain("visibility")
      disposedDrain.dispose()
      rejectPendingPeek(new Error("bridge closed during teardown"))
      await pending
      expect(outcomes).toEqual([])
      expect(trackSpy).not.toHaveBeenCalled()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      armPushActivationLock()
      const realErrorDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockRejectedValueOnce(new Error("ipc store unavailable")),
        hrefFor: () => "/c/me",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      await realErrorDrain.drain("channel")
      expect(outcomes).toEqual([{ source: "channel", outcome: "peek_failed" }])
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      removeProbe()
      trackSpy.mockRestore()
    }
  })

  it(
    "classifies AbortError and disposed failures in hrefFor, navigate, and ack as aborted without leaking lock",
    async () => {
    const outcomes: Array<{ source?: string; outcome: string }> = []
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const removeProbe = registerAutoReloadCleanlinessProbe(() => true)
    try {
      armPushActivationLock()
      const hrefAbortDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_href_abort", viewerUserId: "u1" }),
        ack: vi.fn(),
        expectedViewerUserId: "u1",
        hrefFor: () => {
          throw new DOMException("Retired owner", "AbortError")
        },
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      await expect(hrefAbortDrain.drain("mount")).resolves.toBeUndefined()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      armPushActivationLock()
      const hrefRealErrorDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_href_err", viewerUserId: "u1" }),
        ack: vi.fn(),
        expectedViewerUserId: "u1",
        hrefFor: () => {
          throw new Error("bad href payload")
        },
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      await expect(hrefRealErrorDrain.drain("resume")).resolves.toBeUndefined()
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      armPushActivationLock()
      const navAbortDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_nav_abort", viewerUserId: "u1" }),
        ack: vi.fn(),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_1",
        queueDismiss: vi.fn(),
        navigate: () => {
          throw new DOMException("Retired owner", "AbortError")
        },
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      await navAbortDrain.drain("visibility")
      expect(isDocumentCleanForAutoUpdate()).toBe(true)

      const ackAbortDrain = createNotificationActivationDrain({
        surface: "mobile",
        peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_ack_abort", viewerUserId: "u1" }),
        ack: vi.fn().mockRejectedValueOnce(new DOMException("Retired owner", "AbortError")),
        expectedViewerUserId: "u1",
        hrefFor: () => "/c/me/dm_2",
        queueDismiss: vi.fn(),
        navigate: vi.fn(),
        onOutcome: (event) => {
          outcomes.push({ source: event.source, outcome: event.outcome })
        },
      })
      await ackAbortDrain.drain("channel")

      expect(outcomes).toEqual([
        { source: "mount", outcome: "aborted" },
        { source: "resume", outcome: "navigate_failed" },
        { source: "visibility", outcome: "aborted" },
        { source: "channel", outcome: "aborted" },
      ])
      const events = trackSpy.mock.calls.map((c) => c[0])
      expect(events.map((e) => [e.name, e.outcome, e.errorCode ?? ""])).toEqual([
        ["push.activate", "cancelled", "aborted"],
        ["push.activate", "error", "navigate_failed"],
        ["push.activate", "cancelled", "aborted"],
        ["push.activate", "cancelled", "aborted"],
      ])
    } finally {
      removeProbe()
      trackSpy.mockRestore()
    }
  })

  it(
    "arms push.e2e_dispatch for click_land/cold_open (including hidden wakes) and finishes on error/cancel",
    async () => {
      const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
      const doc = {
        visibilityState: "hidden" as DocumentVisibilityState,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }
      vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() })
      vi.stubGlobal("document", doc)
      vi.stubGlobal("navigator", { sendBeacon, userAgent: "jsdom" })
      analyticsFoundation.resetAnalyticsFoundationForTests()
      try {
        // Cold open ("mount") started while hidden still arms push.e2e_dispatch and finishes once visible
        const coldDrain = createNotificationActivationDrain({
          surface: "mobile",
          peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_cold", viewerUserId: "u1" }),
          ack: vi.fn().mockResolvedValue(undefined),
          expectedViewerUserId: "u1",
          hrefFor: () => "/c/me/dm_cold",
          targetIdFor: () => "dm_cold",
          queueDismiss: vi.fn(),
          navigate: vi.fn(),
        })
        await coldDrain.drain("mount")
        expect(analyticsFoundation.peekAnalyticsTimerToken("push.e2e_dispatch", "dm_cold")).toBeGreaterThan(0)
        doc.visibilityState = "visible"
        expect(analyticsFoundation.finishAnalyticsTimer("push.e2e_dispatch", { matchId: "dm_cold" })).toBe(true)

        // Warm click ("channel") navigate failure while still hidden emits navigate_failed
        doc.visibilityState = "hidden"
        const failDrain = createNotificationActivationDrain({
          surface: "desktop",
          peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_fail", viewerUserId: "u1" }),
          ack: vi.fn(),
          expectedViewerUserId: "u1",
          hrefFor: () => "/c/channels/s1/ch_fail",
          targetIdFor: () => "ch_fail",
          queueDismiss: vi.fn(),
          navigate: () => { throw new Error("nav broke") },
        })
        await failDrain.drain("channel")

        // Ack failure after navigate finishes push.e2e_dispatch with ack_failed
        doc.visibilityState = "visible"
        const ackFailDrain = createNotificationActivationDrain({
          surface: "mobile",
          peek: vi.fn().mockResolvedValueOnce({ notificationId: "n_ackf", viewerUserId: "u1" }),
          ack: vi.fn().mockRejectedValueOnce(new Error("ack broke")),
          expectedViewerUserId: "u1",
          hrefFor: () => "/c/channels/s1/ch_ack",
          targetIdFor: () => "ch_ack",
          queueDismiss: vi.fn(),
          navigate: vi.fn(),
        })
        await ackFailDrain.drain("resume")

        analyticsFoundation.flushAnalyticsEvents()
        const payloads = await Promise.all(
          sendBeacon.mock.calls.map(async (c) => {
            const text = await (c[1] as Blob).text()
            return JSON.parse(text) as { events: Array<Record<string, unknown>> }
          }),
        )
        const e2eEvents = payloads
          .flatMap((p) => p.events)
          .filter((e) => e.name === "push.e2e_dispatch")
        expect(e2eEvents.map((e) => [e.surface, e.target, e.outcome, e.errorCode ?? ""])).toEqual([
          ["mobile", "cold_open", "ok", ""],
          ["desktop", "click_land", "error", "navigate_failed"],
          ["mobile", "click_land", "error", "ack_failed"],
        ])
      } finally {
        analyticsFoundation.resetAnalyticsFoundationForTests()
        vi.unstubAllGlobals()
      }
    },
  )
})
