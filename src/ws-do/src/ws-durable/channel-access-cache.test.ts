import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEvent,
  prepareCommunityDeliveryEvents,
  WS_EVENTS,
} from "@alook/shared"
import { createMockCtx, createUserSocket } from "../__mocks__/cf"
import { INTERNAL_USER_TARGET_HEADER } from "../internal-user-broadcast"
import { createCountingSqliteD1, seedServerWithMembers } from "../test/sqlite-d1"
import { ChannelAccessCache } from "./channel-access-cache"

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

const { WebSocketDurableObject } = await import("../ws-durable")

const openDbs: Array<{ close: () => void }> = []

afterEach(() => {
  for (const sqlite of openDbs) sqlite.close()
  openDbs.length = 0
})

describe("in-DO channel access cache", () => {
  it("caches repeated channel access reads and evicts only on matching user revocation control events", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 1)
    const { ctx } = createMockCtx()
    const env = { DB: db.d1, WS_DO: {} } as unknown as Env
    const durable = new WebSocketDurableObject(ctx, env)
    const ws = createUserSocket({ userId: "user-1", targetUserId: "user-1", communityContract: BUSINESS_SCHEMA_VERSION, sessionId: "sess-1", sessionValidUntil: Date.now() + 60_000 })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])

    const makeBundleRequest = async (messageId: string) => {
      const event = {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch-1",
        serverId: "srv-1",
        profiles: [{ id: "user-0", name: "User0", discriminator: "0000", avatar: null, avatarVersion: 0 }],
        message: {
          id: messageId,
          channelId: "ch-1",
          replyToId: null,
          clientNonce: null,
          attachments: [],
          seq: 1,
          authorId: "user-0",
          authorName: "User0",
          authorAvatarVersion: 0,
          content: "hello",
          type: "chat",
          createdAt: "2026-11-26T00:00:00.000Z",
        },
      }
      const prepared = await prepareCommunityDeliveryEvents([event], BUSINESS_SCHEMA_VERSION)
      if (!prepared.ok) throw new Error(prepared.reason)
      return new Request("http://internal/community-broadcast-bundle", {
        method: "POST",
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
          [INTERNAL_USER_TARGET_HEADER]: "user-1",
        },
        body: JSON.stringify({
          operationId: await deriveCommunityDeliveryOperationId(messageId),
          operationDigest: prepared.prepared.digest,
          events: prepared.prepared.envelopes,
          communityContract: BUSINESS_SCHEMA_VERSION,
        }),
      })
    }

    db.resetCount()
    for (let i = 0; i < 10; i++) {
      const res = await durable.fetch(await makeBundleRequest(`m-${i}`))
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ status: "complete" })
    }
    expect(db.queries.length).toBe(1)

    db.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 'srv-1' AND user_id = 'user-1'").run()

    const otherLeaveEnvelope = encodeCommunityBrowserEvent({
      type: WS_EVENTS.MEMBER_LEAVE,
      serverId: "srv-1",
      userId: "user-other",
    })
    if (!otherLeaveEnvelope.ok) throw new Error(otherLeaveEnvelope.reason)
    await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: "user-1",
      },
      body: JSON.stringify(otherLeaveEnvelope.envelope),
    }))
    const otherMembershipEnvelope = encodeCommunityBrowserEvent({
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      serverId: "srv-1",
      channelId: "ch-1",
      userId: "user-other",
      relation: "access",
      present: false,
    })
    if (!otherMembershipEnvelope.ok) throw new Error(otherMembershipEnvelope.reason)
    await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: "user-1",
      },
      body: JSON.stringify(otherMembershipEnvelope.envelope),
    }))
    const stillCachedRes = await durable.fetch(await makeBundleRequest("m-after-other-leave"))
    expect(stillCachedRes.status).toBe(200)
    expect(await stillCachedRes.json()).toMatchObject({ status: "complete" })
    expect(db.queries.length).toBe(1)

    const leaveEnvelope = encodeCommunityBrowserEvent({
      type: WS_EVENTS.MEMBER_LEAVE,
      serverId: "srv-1",
      userId: "user-1",
    })
    if (!leaveEnvelope.ok) throw new Error(leaveEnvelope.reason)
    await durable.fetch(new Request("http://internal/community-broadcast", {
      method: "POST",
      headers: {
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        [INTERNAL_USER_TARGET_HEADER]: "user-1",
      },
      body: JSON.stringify(leaveEnvelope.envelope),
    }))

    const revokedRes = await durable.fetch(await makeBundleRequest("m-after-leave"))
    expect(revokedRes.status).toBe(200)
    expect(await revokedRes.json()).toMatchObject({ status: "cancelled", reason: "access-revoked" })
  })
})

describe("ChannelAccessCache TTL and jitter", () => {
  const row = { id: "ch-1", serverId: "srv-1", parentChannelId: null }

  it("uses 180s default TTL plus bounded 0..60s jitter driven by injected RNG", () => {
    const baseNow = 1_000_000

    const minCache = new ChannelAccessCache({ random: () => 0 })
    minCache.setReadable("u-1", [row], baseNow)
    expect(minCache.getReadable("u-1", "ch-1", baseNow + 179_999)).toEqual({ serverId: "srv-1", parentChannelId: null })
    expect(minCache.getReadable("u-1", "ch-1", baseNow + 180_000)).toBeUndefined()

    const midCache = new ChannelAccessCache({ random: () => 0.5 })
    midCache.setReadable("u-1", [row], baseNow)
    expect(midCache.getReadable("u-1", "ch-1", baseNow + 209_999)).toEqual({ serverId: "srv-1", parentChannelId: null })
    expect(midCache.getReadable("u-1", "ch-1", baseNow + 210_000)).toBeUndefined()

    const maxCache = new ChannelAccessCache({ random: () => 1 })
    maxCache.setReadable("u-1", [row], baseNow)
    expect(maxCache.getReadable("u-1", "ch-1", baseNow + 239_999)).toEqual({ serverId: "srv-1", parentChannelId: null })
    expect(maxCache.getReadable("u-1", "ch-1", baseNow + 240_000)).toBeUndefined()
  })

  it("clamps out-of-range and non-finite RNG values and supports zero jitter", () => {
    const baseNow = 5_000_000

    const negativeRng = new ChannelAccessCache({ random: () => -0.5 })
    negativeRng.setReadable("u-1", [row], baseNow)
    expect(negativeRng.getReadable("u-1", "ch-1", baseNow + 179_999)).toBeDefined()
    expect(negativeRng.getReadable("u-1", "ch-1", baseNow + 180_000)).toBeUndefined()

    const nanRng = new ChannelAccessCache({ random: () => Number.NaN })
    nanRng.setReadable("u-1", [row], baseNow)
    expect(nanRng.getReadable("u-1", "ch-1", baseNow + 179_999)).toBeDefined()
    expect(nanRng.getReadable("u-1", "ch-1", baseNow + 180_000)).toBeUndefined()

    const overflowRng = new ChannelAccessCache({ random: () => 2.5 })
    overflowRng.setReadable("u-1", [row], baseNow)
    expect(overflowRng.getReadable("u-1", "ch-1", baseNow + 239_999)).toBeDefined()
    expect(overflowRng.getReadable("u-1", "ch-1", baseNow + 240_000)).toBeUndefined()

    const randomSpy = vi.fn(() => 0.75)
    const zeroJitter = new ChannelAccessCache({ jitterMs: 0, random: randomSpy })
    zeroJitter.setReadable("u-1", [row], baseNow)
    expect(randomSpy).not.toHaveBeenCalled()
    expect(zeroJitter.getReadable("u-1", "ch-1", baseNow + 179_999)).toBeDefined()
    expect(zeroJitter.getReadable("u-1", "ch-1", baseNow + 180_000)).toBeUndefined()
  })

  it("samples independent jitter per channel row on multi-row writes", () => {
    const baseNow = 2_000_000
    const values = [0.1, 0.9]
    let cursor = 0
    const cache = new ChannelAccessCache({
      random: () => values[cursor++] ?? 0,
    })

    cache.setReadable("u-1", [
      { id: "ch-a", serverId: "srv-1", parentChannelId: null },
      { id: "ch-b", serverId: "srv-1", parentChannelId: "ch-a" },
    ], baseNow)

    expect(cache.getReadable("u-1", "ch-a", baseNow + 186_000)).toBeUndefined()
    expect(cache.getReadable("u-1", "ch-b", baseNow + 186_000)).toEqual({ serverId: "srv-1", parentChannelId: "ch-a" })
    expect(cache.getReadable("u-1", "ch-b", baseNow + 233_999)).toEqual({ serverId: "srv-1", parentChannelId: "ch-a" })
    expect(cache.getReadable("u-1", "ch-b", baseNow + 234_000)).toBeUndefined()
  })

  it("evicts target channel and child threads on community:channel.permission.change for the matching user only", () => {
    const baseNow = 3_000_000
    const cache = new ChannelAccessCache({ jitterMs: 0 })
    cache.setReadable("u-1", [
      { id: "ch-a", serverId: "srv-1", parentChannelId: null },
      { id: "th-a", serverId: "srv-1", parentChannelId: "ch-a" },
      { id: "ch-other", serverId: "srv-1", parentChannelId: null },
    ], baseNow)

    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: "srv-1",
      channelId: "ch-a",
      userId: "u-other",
      permission: "none",
    })
    expect(cache.getReadable("u-1", "ch-a", baseNow)).toBeDefined()
    expect(cache.getReadable("u-1", "th-a", baseNow)).toBeDefined()

    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.CHANNEL_PERMISSION_CHANGE,
      serverId: "srv-1",
      channelId: "ch-a",
      userId: "u-1",
      permission: "none",
    })
    expect(cache.getReadable("u-1", "ch-a", baseNow)).toBeUndefined()
    expect(cache.getReadable("u-1", "th-a", baseNow)).toBeUndefined()
    expect(cache.getReadable("u-1", "ch-other", baseNow)).toBeDefined()
  })

  it("caches typing write-scope entries and invalidates on poster/permission/block events", () => {
    const baseNow = 4_000_000
    const cache = new ChannelAccessCache({ jitterMs: 0 })
    cache.setTypingWritable("u-1", { id: "ch-a", serverId: "srv-1", parentChannelId: null, type: "text" }, baseNow)
    cache.setTypingWritable("u-1", { id: "th-a", serverId: "srv-1", parentChannelId: "ch-a", type: "thread" }, baseNow)
    cache.setTypingWritable("u-1", { id: "dm-1", serverId: null, parentChannelId: null, type: "dm" }, baseNow)

    expect(cache.getTypingWritable("u-1", "ch-a", baseNow)).toEqual({ serverId: "srv-1", parentChannelId: null, type: "text" })
    expect(cache.getTypingWritable("u-1", "th-a", baseNow)).toEqual({ serverId: "srv-1", parentChannelId: "ch-a", type: "thread" })
    expect(cache.getTypingWritable("u-1", "dm-1", baseNow)).toEqual({ serverId: null, parentChannelId: null, type: "dm" })

    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.CHANNEL_POSTER_CHANGE,
      serverId: "srv-1",
      channelId: "ch-a",
      userId: "u-1",
      present: false,
    })
    expect(cache.getTypingWritable("u-1", "ch-a", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "th-a", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "dm-1", baseNow)).toBeDefined()

    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.FRIEND_BLOCK,
      userId: "u-1",
      blockedByViewer: true,
    })
    expect(cache.getTypingWritable("u-1", "dm-1", baseNow)).toBeUndefined()

    cache.setTypingWritable("u-1", { id: "dm-1", serverId: null, parentChannelId: null, type: "dm" }, baseNow)
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.FRIEND_UNBLOCK,
      userId: "u-2",
      unblockedByViewer: true,
    })
    expect(cache.getTypingWritable("u-1", "dm-1", baseNow)).toBeUndefined()
  })

  it("invalidates server read & typing caches on role demotion and ownership transfer, and enforces short 20s typing TTL (P0-2)", () => {
    const cache = new ChannelAccessCache({ jitterMs: 0, typingJitterMs: 0 })
    const baseNow = 10_000

    // Seed both read (`byUser`) and typing (`typingByUser`) caches on srv-1 and srv-2
    const seed = () => {
      cache.setReadable("u-1", [
        { id: "ch-1", serverId: "srv-1", parentChannelId: null },
        { id: "ch-2", serverId: "srv-2", parentChannelId: null },
      ], baseNow)
      cache.setTypingWritable("u-1", { id: "ch-1", serverId: "srv-1", parentChannelId: null, type: "text" }, baseNow)
      cache.setTypingWritable("u-1", { id: "ch-2", serverId: "srv-2", parentChannelId: null, type: "text" }, baseNow)
    }

    // 1. Role demotion (matching userId) invalidates srv-1 (read & typing), leaves srv-2 intact
    seed()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv-1",
      memberId: "m-1",
      userId: "u-1",
      changes: { role: "member" },
    })
    expect(cache.getReadable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getReadable("u-1", "ch-2", baseNow)).toBeDefined()
    expect(cache.getTypingWritable("u-1", "ch-2", baseNow)).toBeDefined()

    // 2. Role update with omitted userId fails closed and invalidates srv-1; nickname-only update does not invalidate
    seed()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv-1",
      memberId: "m-1",
      userId: "u-1",
      changes: { nickname: "NewNick" },
    })
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow)).toBeDefined()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv-1",
      memberId: "m-1",
      changes: { role: "member" },
    })
    expect(cache.getReadable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow)).toBeUndefined()

    // 3. Server ownership transfer invalidates srv-1 (read & typing), name-only update does not
    seed()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.SERVER_UPDATE,
      serverId: "srv-1",
      changes: { name: "Renamed" },
    })
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow)).toBeDefined()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.SERVER_UPDATE,
      serverId: "srv-1",
      changes: { ownerId: "u-2" },
    })
    expect(cache.getReadable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "ch-2", baseNow)).toBeDefined()

    // 4. Short 20s default typing TTL (while read cache stays 180s)
    seed()
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow + 19_999)).toBeDefined()
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow + 20_000)).toBeUndefined()
    expect(cache.getReadable("u-1", "ch-1", baseNow + 20_000)).toBeDefined()

    // 5. Targeted bot preference MEMBER_UPDATE (memberId === "", userId === target) invalidates server cache only
    seed()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv-1",
      memberId: "",
      userId: "u-other",
      changes: {},
    })
    expect(cache.getReadable("u-1", "ch-1", baseNow)).toBeDefined()
    cache.invalidateForControlEvent("u-1", {
      type: WS_EVENTS.MEMBER_UPDATE,
      serverId: "srv-1",
      memberId: "",
      userId: "u-1",
      changes: {},
    })
    expect(cache.getReadable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getTypingWritable("u-1", "ch-1", baseNow)).toBeUndefined()
    expect(cache.getReadable("u-1", "ch-2", baseNow)).toBeDefined()
  })

  it("drops TYPING_START for read_only bots and evicts typing cache on preference MEMBER_UPDATE", async () => {
    const db = createCountingSqliteD1(openDbs as never)
    seedServerWithMembers(db.sqlite, 1)
    db.sqlite.exec(`
      UPDATE user SET isBot = 1, ownerUserId = 'user-0' WHERE id = 'user-1';
      UPDATE community_server_member SET bot_access_mode = 'read_only'
        WHERE server_id = 'srv-1' AND user_id = 'user-1';
    `)
    const roomFetches: string[] = []
    const { ctx } = createMockCtx()
    const env = {
      DB: db.d1,
      WS_DO: {
        idFromName: (name: string) => name,
        get: () => ({
          fetch: async (req: Request) => {
            roomFetches.push(req.url)
            return new Response("ok")
          },
        }),
      },
    } as unknown as Env
    const durable = new WebSocketDurableObject(ctx, env)
    const ws = createUserSocket({
      userId: "user-1",
      targetUserId: "user-1",
      communityContract: BUSINESS_SCHEMA_VERSION,
      sessionId: "sess-bot",
      sessionValidUntil: Date.now() + 60_000,
    })
    ;(ctx.getWebSockets as ReturnType<typeof vi.fn>).mockReturnValue([ws])
    await durable.webSocketMessage(
      ws as unknown as WebSocket,
      JSON.stringify({ type: WS_EVENTS.TYPING_START, channelId: "ch-1" }),
    )
    expect(roomFetches).toEqual([])
  })
})
