import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { CommunityMessageCreate, CommunityUnreadBump } from "@alook/shared"
import {
  CORE_E2E_MAX_LATENCY_MS,
  MESSAGE_SYNC_E2E_EVENT,
  NOTIFICATION_BADGE_SYNC_EVENT,
  PUSH_E2E_DISPATCH_EVENT,
} from "@alook/shared/analytics"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import {
  createCommunityDbRegistry,
  getCommunityDbRegistry,
} from "@/lib/community-db/collections"
import { sendNonce } from "@/lib/community/messages/message-send-input"
import {
  observeBadgeSync,
  observeMessageSyncE2e,
  rememberLocalSentNonce,
  settlePendingBadgeSync,
} from "./core-message-e2e"

function makeMessageEvent(overrides?: {
  channelId?: string
  serverId?: string | null
  parentChannelId?: string | null
  authorId?: string
  clientNonce?: string | null
  createdAt?: string
  type?: "chat" | "system"
}): CommunityMessageCreate {
  const serverField = overrides != null && "serverId" in overrides
    ? (overrides.serverId !== undefined ? { serverId: overrides.serverId } : {})
    : { serverId: "srv_1" }
  return {
    type: "community:message.create",
    channelId: overrides?.channelId ?? "ch_1",
    ...serverField,
    ...(overrides?.parentChannelId !== undefined ? { parentChannelId: overrides.parentChannelId } : {}),
    message: {
      id: "m_1",
      channelId: overrides?.channelId ?? "ch_1",
      seq: 10,
      authorId: overrides?.authorId ?? "u_peer",
      content: "hello",
      type: overrides?.type ?? "chat",
      replyToId: null,
      clientNonce: overrides?.clientNonce ?? null,
      createdAt: overrides?.createdAt ?? "2027-01-01T12:00:00.000Z",
      attachments: [],
    },
  } as unknown as CommunityMessageCreate
}

function makeUnreadBump(overrides?: Partial<CommunityUnreadBump>): CommunityUnreadBump {
  return {
    type: "community:unread.bump",
    userId: "u_me",
    channelId: "ch_1",
    serverId: "srv_1",
    isMention: false,
    ...overrides,
  }
}

function setupManualRaf() {
  let nextId = 1
  const queue = new Map<number, FrameRequestCallback>()
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextId++
    queue.set(id, cb)
    return id
  })
  const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    queue.delete(id)
  })
  const flushNextFrame = () => {
    const entries = [...queue.entries()]
    queue.clear()
    for (const [, cb] of entries) cb(0)
  }
  return { rafSpy, cafSpy, queue, flushNextFrame }
}

function setVisibility(state: DocumentVisibilityState, dispatch = false) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state })
  if (dispatch) document.dispatchEvent(new Event("visibilitychange"))
}

describe("core-message-e2e telemetry", () => {
  let queryClient: QueryClient
  let trackSpy: ReturnType<typeof vi.spyOn>
  let perfNow = 1_000
  let epochNow = Date.parse("2027-01-01T12:00:00.100Z")
  let perfSpy: ReturnType<typeof vi.spyOn>
  let dateSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    analyticsFoundation.resetAnalyticsFoundationForTests()
    setVisibility("visible")
    queryClient = new QueryClient()
    perfNow = 1_000
    epochNow = Date.parse("2027-01-01T12:00:00.100Z")
    trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    perfSpy = vi.spyOn(analyticsFoundation, "analyticsNowMs").mockImplementation(() => perfNow)
    dateSpy = vi.spyOn(Date, "now").mockImplementation(() => epochNow)
  })

  afterEach(() => {
    analyticsFoundation.resetAnalyticsFoundationForTests()
    setVisibility("visible")
    trackSpy.mockRestore()
    perfSpy.mockRestore()
    dateSpy.mockRestore()
  })

  it("measures message.sync_e2e across channel/dm/thread and falls back to localMs on +/- clock skew", async () => {
    const raf = setupManualRaf()
    try {
      const registry = createCommunityDbRegistry(queryClient, "u_me")
      const baseRow = {
        position: 0, categoryId: null, topic: "", lastMessageAt: null, messageCount: 0,
        pinnedAt: null, muted: false, tags: [] as string[], pending: false,
        createdAt: "2027-01-01T00:00:00.000Z",
      }
      await registry.collections.channels.utils.writeUpsert({
        ...baseRow, id: "dm_1", serverId: null, name: null, type: "dm", parentChannelId: null,
        parentMessageId: null, creatorId: null, archived: false,
      })
      await registry.collections.channels.utils.writeUpsert({
        ...baseRow, id: "th_row", serverId: "srv_1", name: "Thread", type: "thread", parentChannelId: "ch_1",
        parentMessageId: "m_root", creatorId: null, archived: false,
      })
      expect(getCommunityDbRegistry(queryClient)).toBe(registry)

      // 1. Normal server channel peer message: created .000, recv .100, painted .124 (localMs = 24)
      observeMessageSyncE2e(queryClient, makeMessageEvent({ channelId: "ch_1", serverId: "srv_1" }), "u_me")
      expect(trackSpy).not.toHaveBeenCalled()
      perfNow += 12
      epochNow += 12
      raf.flushNextFrame()
      expect(trackSpy).not.toHaveBeenCalled()
      perfNow += 12
      epochNow += 12
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "operation",
        name: MESSAGE_SYNC_E2E_EVENT,
        surface: "channel",
        target: "paint",
        outcome: "ok",
        durationMs: 124,
        value: 24,
      })

      // 2. DM negative clock skew (createdAt 10s in future -> falls back to localMs = 18)
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ channelId: "dm_1", serverId: undefined, createdAt: "2027-01-01T12:00:10.000Z" }),
        "u_me",
      )
      perfNow += 18
      epochNow += 18
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "operation",
        name: MESSAGE_SYNC_E2E_EVENT,
        surface: "dm",
        target: "paint",
        outcome: "ok",
        durationMs: 18,
        value: 18,
      })

      // 3. Thread +2h positive clock skew falls back to localMs (25ms), NEVER emits a 60,000ms P99 spike
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ channelId: "th_row", serverId: "srv_1", createdAt: "2027-01-01T10:00:00.000Z" }),
        "u_me",
      )
      perfNow += 25
      epochNow += 25
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "operation",
        name: MESSAGE_SYNC_E2E_EVENT,
        surface: "thread",
        target: "paint",
        outcome: "ok",
        durationMs: 25,
        value: 25,
      })
    } finally {
      raf.rafSpy.mockRestore()
      raf.cafSpy.mockRestore()
    }
  })

  it("excludes local optimistic/sendNonce echoes (with LRU refresh) while measuring cross-device self sync", () => {
    const raf = setupManualRaf()
    try {
      rememberLocalSentNonce(undefined)
      const mintedNonce = sendNonce()
      for (let i = 0; i < 63; i += 1) rememberLocalSentNonce(`local_${i}`)
      // Refreshing mintedNonce on a full 64-item set must keep local_0 (no spurious eviction)
      rememberLocalSentNonce(mintedNonce)

      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_me", clientNonce: mintedNonce }),
        "u_me",
      )
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_me", clientNonce: "local_0" }),
        "u_me",
      )
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_me", clientNonce: null }),
        "u_me",
      )
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_peer", type: "system" }),
        "u_me",
      )
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).not.toHaveBeenCalled()

      // Evicting 64th entry drops local_0, and cross-device self message is measured
      rememberLocalSentNonce("local_overflow")
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_me", clientNonce: "ios_other_device_1", parentChannelId: "ch_parent" }),
        "u_me",
      )
      perfNow += 20
      epochNow += 20
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenCalledTimes(1)
      expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({
        name: MESSAGE_SYNC_E2E_EVENT,
        surface: "thread",
        target: "paint",
        outcome: "ok",
      }))
    } finally {
      raf.rafSpy.mockRestore()
      raf.cafSpy.mockRestore()
    }
  })

  it("cancels rAFs on account switch & hide-then-show, drops >60s stalls, and stays fail-open", () => {
    const raf = setupManualRaf()
    try {
      // 1. Account switch clears pending rAFs, badge samples, and local nonces (zero cross-account leak)
      rememberLocalSentNonce("acct_a_nonce")
      observeMessageSyncE2e(queryClient, makeMessageEvent({ channelId: "ch_acct_a" }), "u_a")
      observeBadgeSync(queryClient, makeUnreadBump({ channelId: "ch_acct_a" }), undefined, "reconcile")
      analyticsFoundation.clearAnalyticsAccountState()
      raf.flushNextFrame()
      raf.flushNextFrame()
      settlePendingBadgeSync(queryClient, "ok")
      expect(trackSpy).not.toHaveBeenCalled()

      // After account reset, acct_a_nonce is cleared so Account B isn't polluted
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_b", clientNonce: "acct_a_nonce" }),
        "u_b",
      )
      perfNow += 10
      epochNow += 10
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenCalledTimes(1)
      trackSpy.mockClear()

      // 2. Background-tab rAF suspension: hide -> return visible must NOT emit a 60,000ms spike
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      setVisibility("hidden", true)
      perfNow += 120_000
      epochNow += 120_000
      setVisibility("visible", true)
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).not.toHaveBeenCalled()

      // 3. Even without visibilitychange, >60s localMs stall is dropped instead of emitting 60,000ms
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      perfNow += CORE_E2E_MAX_LATENCY_MS + 10
      epochNow += CORE_E2E_MAX_LATENCY_MS + 10
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).not.toHaveBeenCalled()

      // 4. Hidden at arrival -> skipped; burst cancels previous rAF
      setVisibility("hidden")
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      expect(raf.queue.size).toBe(0)

      setVisibility("visible")
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ createdAt: new Date(epochNow - 100).toISOString() }),
        "u_me",
      )
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ createdAt: new Date(epochNow - 50).toISOString() }),
        "u_me",
      )
      perfNow += 10
      epochNow += 10
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenCalledTimes(1)
      expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ durationMs: 60 }))

      // 5. Throwing trackAnalyticsEvent or requestAnimationFrame is 100% fail-open
      trackSpy.mockImplementationOnce(() => {
        throw new Error("analytics down")
      })
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      expect(() => {
        raf.flushNextFrame()
        raf.flushNextFrame()
      }).not.toThrow()

      raf.rafSpy.mockImplementationOnce(() => {
        throw new Error("raf unavailable")
      })
      expect(() => observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")).not.toThrow()
    } finally {
      raf.rafSpy.mockRestore()
      raf.cafSpy.mockRestore()
    }
  })

  it(
    "measures notification.badge_sync across passive, reconcile ok/error, in-flight race, and fail-open",
    () => {
      const raf = setupManualRaf()
      try {
        // 1. Passive unread bump (visible -> double-rAF)
        observeBadgeSync(
          queryClient,
          makeUnreadBump({ serverId: "srv_1" }),
          { createdAt: "2027-01-01T12:00:00.000Z" },
          "passive",
        )
        perfNow += 15
        epochNow += 15
        raf.flushNextFrame()
        raf.flushNextFrame()
        expect(trackSpy).toHaveBeenLastCalledWith({
          kind: "operation",
          name: NOTIFICATION_BADGE_SYNC_EVENT,
          surface: "channel",
          target: "passive",
          outcome: "ok",
          durationMs: 115,
          value: 15,
        })

        // 2. Passive unread bump in hidden tab -> emits immediately without rAF
        setVisibility("hidden")
        observeBadgeSync(
          queryClient,
          makeUnreadBump({ serverId: undefined }),
          { createdAt: "2027-01-01T12:00:00.050Z" },
          "passive",
        )
        expect(trackSpy).toHaveBeenLastCalledWith({
          kind: "operation",
          name: NOTIFICATION_BADGE_SYNC_EVENT,
          surface: "dm",
          target: "passive",
          outcome: "ok",
          durationMs: 65,
          value: 0,
        })

        // 3. Reconcile unread bump: earlier in-flight startedAt < recvPerfMs must NOT settle it
        setVisibility("visible")
        const bumpPerfAt = perfNow
        observeBadgeSync(
          queryClient,
          makeUnreadBump({ serverId: "srv_1" }),
          { createdAt: "2027-01-01T12:00:00.000Z", messageEvent: { parentChannelId: "ch_parent" } },
          "reconcile",
        )
        perfNow += 10
        epochNow += 10
        const callsBeforeRace = trackSpy.mock.calls.length
        settlePendingBadgeSync(queryClient, "ok", bumpPerfAt - 50)
        raf.flushNextFrame()
        raf.flushNextFrame()
        expect(trackSpy).toHaveBeenCalledTimes(callsBeforeRace)

        // Newer fetch started after bump DOES settle accurately
        perfNow += 70
        epochNow += 70
        settlePendingBadgeSync(queryClient, "ok", bumpPerfAt + 5)
        perfNow += 10
        epochNow += 10
        raf.flushNextFrame()
        raf.flushNextFrame()
        expect(trackSpy).toHaveBeenLastCalledWith({
          kind: "operation",
          name: NOTIFICATION_BADGE_SYNC_EVENT,
          surface: "thread",
          target: "reconcile",
          outcome: "ok",
          durationMs: 205,
          value: 90,
        })

        // 4. Reconcile error with +2h positive clock skew falls back to localMs (45ms)
        observeBadgeSync(
          queryClient,
          makeUnreadBump({ serverId: undefined }),
          { createdAt: "2027-01-01T10:00:00.000Z" },
          "reconcile",
        )
        perfNow += 45
        epochNow += 45
        settlePendingBadgeSync(queryClient, "error")
        expect(trackSpy).toHaveBeenLastCalledWith({
          kind: "operation",
          name: NOTIFICATION_BADGE_SYNC_EVENT,
          surface: "dm",
          target: "reconcile",
          outcome: "error",
          errorCode: "reconcile_failed",
          durationMs: 45,
          value: 45,
        })

        // 5. No pending entry or stale >60s -> dropped
        const countBefore = trackSpy.mock.calls.length
        settlePendingBadgeSync(queryClient, "ok")
        observeBadgeSync(queryClient, makeUnreadBump(), undefined, "reconcile")
        perfNow += CORE_E2E_MAX_LATENCY_MS + 1
        settlePendingBadgeSync(queryClient, "ok")
        expect(trackSpy).toHaveBeenCalledTimes(countBefore)

        // 6. Fail-open when trackAnalyticsEvent throws during passive or reconcile
        trackSpy.mockImplementation(() => {
          throw new Error("boom")
        })
        setVisibility("hidden")
        expect(() => observeBadgeSync(queryClient, makeUnreadBump(), undefined, "passive")).not.toThrow()
        observeBadgeSync(queryClient, makeUnreadBump(), undefined, "reconcile")
        expect(() => settlePendingBadgeSync(queryClient, "ok")).not.toThrow()
      } finally {
        raf.rafSpy.mockRestore()
        raf.cafSpy.mockRestore()
      }
    },
  )

  it("emits push.e2e_dispatch when started while hidden and finished after transitioning to visible", async () => {
    const raf = setupManualRaf()
    const perfNowSpy = vi.spyOn(performance, "now").mockImplementation(() => perfNow)
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })
    trackSpy.mockRestore()
    try {
      setVisibility("hidden")
      const token = analyticsFoundation.startAnalyticsTimer(PUSH_E2E_DISPATCH_EVENT, PUSH_E2E_DISPATCH_EVENT, {
        surface: "mobile",
        target: "cold_open",
        matchId: "dm_wake",
        emitPhaseSpans: false,
        allowHiddenStart: true,
      })
      expect(token).toBeGreaterThan(0)
      perfNow += 40
      setVisibility("visible", true)
      expect(analyticsFoundation.finishAnalyticsTimer(PUSH_E2E_DISPATCH_EVENT, {
        matchId: "dm_wake",
        afterPaint: true,
      })).toBe(true)
      perfNow += 16
      raf.flushNextFrame()
      perfNow += 16
      raf.flushNextFrame()
      analyticsFoundation.flushAnalyticsEvents()
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as {
        events: Array<Record<string, unknown>>
      }
      expect(payload.events.map((e) => [e.name, e.surface, e.target, e.outcome, e.durationMs])).toEqual([
        [PUSH_E2E_DISPATCH_EVENT, "mobile", "cold_open", "ok", 72],
      ])
    } finally {
      perfNowSpy.mockRestore()
      raf.rafSpy.mockRestore()
      raf.cafSpy.mockRestore()
    }
  })
})
