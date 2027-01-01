import { describe, expect, it, vi, beforeEach, afterEach } from "vitest"
import { QueryClient } from "@tanstack/react-query"
import type { CommunityMessageCreate, CommunityUnreadBump } from "@alook/shared"
import {
  CORE_E2E_MAX_LATENCY_MS,
  MESSAGE_SYNC_E2E_EVENT,
  NOTIFICATION_BADGE_SYNC_EVENT,
} from "@alook/shared/analytics"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import {
  createCommunityDbRegistry,
  getCommunityDbRegistry,
} from "@/lib/community-db/collections"
import {
  observeBadgeSync,
  observeMessageSyncE2e,
  rememberLocalSentNonce,
  resetCoreMessageE2eForTests,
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

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state })
}

describe("core-message-e2e telemetry", () => {
  let queryClient: QueryClient
  let trackSpy: ReturnType<typeof vi.spyOn>
  let perfNow = 1_000
  let epochNow = Date.parse("2027-01-01T12:00:00.100Z")
  let perfSpy: ReturnType<typeof vi.spyOn>
  let dateSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetCoreMessageE2eForTests()
    setVisibility("visible")
    queryClient = new QueryClient()
    perfNow = 1_000
    epochNow = Date.parse("2027-01-01T12:00:00.100Z")
    trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    perfSpy = vi.spyOn(analyticsFoundation, "analyticsNowMs").mockImplementation(() => perfNow)
    dateSpy = vi.spyOn(Date, "now").mockImplementation(() => epochNow)
  })

  afterEach(() => {
    resetCoreMessageE2eForTests()
    setVisibility("visible")
    trackSpy.mockRestore()
    perfSpy.mockRestore()
    dateSpy.mockRestore()
  })

  it("measures message.sync_e2e across channel, dm, and thread via double-rAF with clock-skew clamping", async () => {
    const raf = setupManualRaf()
    try {
      // Seed canonical channel rows to test registry fallback for dm & thread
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

      // 1. Normal server channel peer message: created at .000, recv at .100, painted at .124 (localMs = 24)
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

      // 2. DM negative clock skew (createdAt 10s in future -> clamped to localMs = 18)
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

      // 3. Thread huge clock skew (createdAt 2h in past -> clamped to CORE_E2E_MAX_LATENCY_MS)
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ channelId: "th_row", serverId: "srv_1", createdAt: "2027-01-01T10:00:00.000Z" }),
        "u_me",
      )
      perfNow += 1_500
      epochNow += 1_500
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "operation",
        name: MESSAGE_SYNC_E2E_EVENT,
        surface: "thread",
        target: "paint",
        outcome: "ok",
        durationMs: CORE_E2E_MAX_LATENCY_MS,
        value: 1_000,
      })
    } finally {
      raf.rafSpy.mockRestore()
      raf.cafSpy.mockRestore()
    }
  })

  it("excludes own local optimistic echoes and system messages while measuring cross-device self sync", () => {
    const raf = setupManualRaf()
    try {
      rememberLocalSentNonce(undefined)
      for (let i = 0; i < 70; i += 1) rememberLocalSentNonce(`local_${i}`)

      // Recent local nonce -> excluded
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_me", clientNonce: "local_69" }),
        "u_me",
      )
      // Own message without clientNonce -> excluded
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_me", clientNonce: null }),
        "u_me",
      )
      // System message -> excluded
      observeMessageSyncE2e(
        queryClient,
        makeMessageEvent({ authorId: "u_peer", type: "system" }),
        "u_me",
      )
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).not.toHaveBeenCalled()

      // Cross-device self message (different device nonce, or evicted >64 old nonce) -> measured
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

  it("skips hidden tabs, cancels superseded same-channel rAFs, and stays 100% fail-open on errors", () => {
    const raf = setupManualRaf()
    try {
      // Hidden at arrival -> skipped
      setVisibility("hidden")
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      expect(raf.queue.size).toBe(0)

      // Becomes hidden mid-rAF -> aborted cleanly
      setVisibility("visible")
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      raf.flushNextFrame()
      setVisibility("hidden")
      raf.flushNextFrame()
      expect(trackSpy).not.toHaveBeenCalled()

      // Same-channel burst cancels previous rAF
      setVisibility("visible")
      observeMessageSyncE2e(queryClient, makeMessageEvent({ createdAt: "2027-01-01T12:00:00.000Z" }), "u_me")
      observeMessageSyncE2e(queryClient, makeMessageEvent({ createdAt: "2027-01-01T12:00:00.050Z" }), "u_me")
      expect(raf.cafSpy).toHaveBeenCalledTimes(1)
      perfNow += 10
      epochNow += 10
      raf.flushNextFrame()
      raf.flushNextFrame()
      expect(trackSpy).toHaveBeenCalledTimes(1)
      expect(trackSpy).toHaveBeenLastCalledWith(expect.objectContaining({ durationMs: 60 }))

      // Analytics throw inside rAF callback is silently absorbed
      trackSpy.mockImplementationOnce(() => {
        throw new Error("analytics down")
      })
      observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")
      expect(() => {
        raf.flushNextFrame()
        raf.flushNextFrame()
      }).not.toThrow()

      // requestAnimationFrame throwing is silently absorbed
      raf.rafSpy.mockImplementationOnce(() => {
        throw new Error("raf unavailable")
      })
      expect(() => observeMessageSyncE2e(queryClient, makeMessageEvent(), "u_me")).not.toThrow()
    } finally {
      raf.rafSpy.mockRestore()
      raf.cafSpy.mockRestore()
    }
  })

  it("measures notification.badge_sync across passive, reconcile ok/error, hidden tab, stale drop, and fail-open", () => {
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

      // 3. Reconcile unread bump -> settle ok (visible -> double-rAF)
      setVisibility("visible")
      observeBadgeSync(
        queryClient,
        makeUnreadBump({ serverId: "srv_1" }),
        { createdAt: "2027-01-01T12:00:00.000Z", messageEvent: { parentChannelId: "ch_parent" } },
        "reconcile",
      )
      perfNow += 80
      epochNow += 80
      settlePendingBadgeSync(queryClient, "ok")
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

      // 4. Reconcile error -> immediate error event with closed errorCode
      observeBadgeSync(
        queryClient,
        makeUnreadBump({ serverId: undefined }),
        { createdAt: "2027-01-01T12:00:05.000Z" },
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

      // 5. No pending entry or stale >60s -> no-op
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
  })
})
