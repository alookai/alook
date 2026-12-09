import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createCommunitySqliteDb } from "@/test/community-sqlite-db"

const state = vi.hoisted(() => ({
  db: null as unknown,
  actor: { kind: "human" as "human" | "bot", userId: "u_owner", email: "owner@example.test" },
  rateLimitAllowed: true,
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {} },
    ctx: { waitUntil: vi.fn() },
  }),
}))

vi.mock("@/lib/db", () => ({
  getDb: () => state.db,
  getPrimaryDb: () => state.db,
}))

vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: vi.fn(async () =>
    state.rateLimitAllowed
      ? { allowed: true }
      : { allowed: false, retryAfterSec: 12 },
  ),
}))

vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({
    resolve: async () => ({
      context: {
        env: { DB: {} },
        actor: state.actor,
      },
    }),
  }),
}))

vi.mock("@/lib/community/server/message-dispatcher.server", () => ({
  dispatchCommittedMessage: vi.fn(async () => {}),
  buildLocalMachineWakeCommands: vi.fn(async () => []),
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToChannel: vi.fn(async () => {}),
  fanOutToUsers: vi.fn(async () => {}),
  broadcastToUserSafe: vi.fn(async () => {}),
}))

import { POST as postMessage } from "@/app/api/community/channels/[id]/messages/route"
import {
  requireDMAccess,
  requireDMCommunicationAccess,
  requireMessageSurfaceAccess,
  requireMessageSurfaceCommunicationAccess,
} from "@/lib/community/server/permissions.server"

function postReq(channelId: string, body: Record<string, unknown>) {
  return new NextRequest(`https://app.example.test/api/community/channels/${channelId}/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    },
    body: JSON.stringify(body),
  })
}

describe("POST /api/community/channels/[id]/messages hot-path D1 round-trips (real SQLite)", () => {
  let fixture: ReturnType<typeof createCommunitySqliteDb>

  beforeEach(() => {
    vi.clearAllMocks()
    state.rateLimitAllowed = true
    state.actor = { kind: "human", userId: "u_owner", email: "owner@t.test" }
    fixture = createCommunitySqliteDb()

    fixture.sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId, avatarVersion) VALUES
        ('u_owner', 'Owner', 'owner@t.test', '0001', 0, NULL, 1),
        ('u_member', 'Member', 'member@t.test', '0002', 0, NULL, 0),
        ('u_peer', 'Peer', 'peer@t.test', '0003', 0, NULL, 0),
        ('u_outsider', 'Outsider', 'outsider@t.test', '0004', 0, NULL, 0),
        ('b_own', 'OwnBot', 'bot@t.test', '9001', 1, 'u_owner', 0);

      INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text) VALUES
        ('u_owner', 'Bio', '#223344', '🚀', 'Online');

      INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES
        ('s1', 'alook', '5620', '', 'u_owner', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_owner', 's1', 'u_owner', 'owner', '2026-10-01T00:00:00.000Z'),
        ('sm_member', 's1', 'u_member', 'member', '2026-10-01T00:00:01.000Z');

      INSERT INTO community_category (id, server_id, name, position, private, creator_id) VALUES
        ('cat_pub', 's1', 'Public', 0, 0, 'u_owner'),
        ('cat_priv', 's1', 'Private', 1, 1, 'u_owner');

      INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, posting_policy, created_at) VALUES
        ('ch_pub', 's1', 'cat_pub', 'general', 'text', 0, 'u_owner', 'everyone', '2026-10-01T00:00:00.000Z'),
        ('ch_ro', 's1', 'cat_pub', 'announcements', 'text', 1, 'u_owner', 'admins_only', '2026-10-01T00:00:00.000Z'),
        ('ch_priv', 's1', 'cat_priv', 'secret', 'text', 2, 'u_member', 'everyone', '2026-10-01T00:00:00.000Z'),
        ('dm_acc', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', '2026-10-01T00:00:00.000Z'),
        ('dm_unfr', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', '2026-10-01T00:00:00.000Z'),
        ('dm_blk', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_priv_m', 'ch_priv', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_a1', 'dm_acc', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_a2', 'dm_acc', 'u_peer', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_u1', 'dm_unfr', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_u2', 'dm_unfr', 'u_outsider', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_b1', 'dm_blk', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_b2', 'dm_blk', 'u_peer', 'access', 'added', '2026-10-01T00:00:00.000Z', 0);

      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_acc', 'u_owner', 'u_peer', 'accepted', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z'),
        ('fr_blk', 'u_peer', 'u_member', 'blocked', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
    `)
    state.db = fixture.db
  })

  afterEach(() => fixture.sqlite.close())

  it("sends a plain message with zero post-insert D1 read-backs (parallel preflight + 1 atomic batch)", async () => {
    const preBatchSql: string[] = []
    const postBatchSql: string[] = []
    let inBatch = false
    let batchCount = 0

    const origPrepare = fixture.sqlite.prepare.bind(fixture.sqlite)
    fixture.sqlite.prepare = ((sqlText: string) => {
      if (!inBatch) {
        if (batchCount === 0) preBatchSql.push(sqlText)
        else postBatchSql.push(sqlText)
      }
      return origPrepare(sqlText)
    }) as typeof fixture.sqlite.prepare

    const db = fixture.db as unknown as { batch: (...args: unknown[]) => Promise<unknown> }
    const origBatch = db.batch.bind(db)
    db.batch = (async (...args: unknown[]) => {
      batchCount++
      inBatch = true
      try {
        return await origBatch(...args)
      } finally {
        inBatch = false
      }
    }) as typeof db.batch

    const res = await postMessage(
      postReq("ch_pub", { content: "hello fast path", nonce: "nonce-fast-1" }),
      { params: Promise.resolve({ id: "ch_pub" }) },
    )
    expect(res.status).toBe(201)
    const body = await res.json() as {
      channelId: string
      deduped: boolean
      message: { id: string; content: string; seq: number; clientNonce: string; authorName: string; attachments: unknown[] }
      profiles: Array<{ id: string; name: string; discriminator: string; aboutMe?: string; statusEmoji?: string }>
    }
    expect(body.channelId).toBe("ch_pub")
    expect(body.deduped).toBe(false)
    expect(body.message).toMatchObject({
      content: "hello fast path",
      seq: 1,
      clientNonce: "nonce-fast-1",
      authorName: "Owner",
      attachments: [],
    })
    expect(body.profiles).toEqual([
      expect.objectContaining({
        id: "u_owner",
        name: "Owner",
        discriminator: "0001",
        aboutMe: "Bio",
        statusEmoji: "🚀",
      }),
    ])

    // 1 parallel preflight wave (1 access query + 1 nonce query + 1 getIssuedSeq) + 1 atomic batch + 0 post-insert read-backs
    expect(preBatchSql).toHaveLength(3)
    expect(batchCount).toBe(1)
    expect(postBatchSql).toHaveLength(0)

    // Nonce replay still deduplicates cleanly with 200 and zero new batch writes
    const replayRes = await postMessage(
      postReq("ch_pub", { content: "hello fast path", nonce: "nonce-fast-1" }),
      { params: Promise.resolve({ id: "ch_pub" }) },
    )
    expect(replayRes.status).toBe(200)
    const replayBody = await replayRes.json() as { deduped: boolean; message: { id: string; seq: number } }
    expect(replayBody.deduped).toBe(true)
    expect(replayBody.message.id).toBe(body.message.id)
    expect(replayBody.message.seq).toBe(1)
    expect(batchCount).toBe(1)
  })

  it("still hydrates replyTo, relatedMessages, and peer profiles for reply messages", async () => {
    const firstRes = await postMessage(
      postReq("ch_pub", { content: "parent message" }),
      { params: Promise.resolve({ id: "ch_pub" }) },
    )
    expect(firstRes.status).toBe(201)
    const firstBody = await firstRes.json() as { message: { id: string } }

    state.actor = { kind: "human", userId: "u_member", email: "member@t.test" }
    const replyRes = await postMessage(
      postReq("ch_pub", { content: "replying to owner", replyToId: firstBody.message.id }),
      { params: Promise.resolve({ id: "ch_pub" }) },
    )
    expect(replyRes.status).toBe(201)
    const replyBody = await replyRes.json() as {
      message: { replyTo?: { id: string; authorId: string; authorName: string } }
      relatedMessages?: Array<{ id: string }>
      profiles: Array<{ id: string }>
    }
    expect(replyBody.message.replyTo).toEqual({
      id: firstBody.message.id,
      authorId: "u_owner",
      authorName: "Owner",
    })
    expect(replyBody.relatedMessages?.map((m) => m.id)).toEqual([firstBody.message.id])
    expect(replyBody.profiles.map((p) => p.id).sort()).toEqual(["u_member", "u_owner"])
  })

  it("preserves exact 404/403 masks across DM, read-only, private, and unknown surfaces via 1-query gate", async () => {
    // Unknown -> 404 "not found"
    await expect(requireMessageSurfaceAccess(fixture.db, "missing", "u_owner")).resolves.toEqual({
      ok: false, status: 404, error: "not found",
    })
    // Private non-member -> 403 "forbidden"
    await expect(requireMessageSurfaceAccess(fixture.db, "ch_priv", "u_owner")).resolves.toEqual({
      ok: false, status: 403, error: "forbidden",
    })
    // Read-only channel: member can read, cannot post
    await expect(requireMessageSurfaceAccess(fixture.db, "ch_ro", "u_member")).resolves.toMatchObject({ ok: true })
    await expect(requireMessageSurfaceCommunicationAccess(fixture.db, "ch_ro", "u_member")).resolves.toEqual({
      ok: false, status: 403, error: "This channel is read-only",
    })
    // DM stranger -> opaque 404 "not found" on surface gate, "dm not found" on requireDMAccess
    await expect(requireMessageSurfaceCommunicationAccess(fixture.db, "dm_acc", "u_outsider")).resolves.toEqual({
      ok: false, status: 404, error: "not found",
    })
    await expect(requireDMAccess(fixture.db, "dm_acc", "u_outsider")).resolves.toEqual({
      ok: false, status: 404, error: "dm not found",
    })
    // DM blocked -> 403 "blocked" on both read and communicate
    await expect(requireMessageSurfaceAccess(fixture.db, "dm_blk", "u_member")).resolves.toEqual({
      ok: false, status: 403, error: "blocked",
    })
    await expect(requireDMCommunicationAccess(fixture.db, "dm_blk", "u_member")).resolves.toEqual({
      ok: false, status: 403, error: "blocked",
    })
    // DM unfriended -> readable via requireDMAccess, rejected via requireDMCommunicationAccess
    await expect(requireDMAccess(fixture.db, "dm_unfr", "u_owner")).resolves.toMatchObject({ ok: true })
    await expect(requireDMCommunicationAccess(fixture.db, "dm_unfr", "u_owner")).resolves.toEqual({
      ok: false, status: 403, error: "accepted friendship required",
    })
    // DM accepted friend -> 201 on POST
    const dmRes = await postMessage(
      postReq("dm_acc", { content: "hi friend" }),
      { params: Promise.resolve({ id: "dm_acc" }) },
    )
    expect(dmRes.status).toBe(201)
  })
})
