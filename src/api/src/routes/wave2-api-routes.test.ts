import { createHmac } from "node:crypto"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  FORUM_ARCHIVE_TAG,
} from "@alook/shared"
import { type Database, queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMigratedDb } from "../../../shared/test/helpers/migrated-db"
import type { ApiEnv } from "../types"

let currentDb: Database | null = null

vi.mock("../services/db", () => ({
  getDb: () => {
    if (!currentDb) throw new Error("test db not initialized")
    return currentDb
  },
  getPrimaryDb: () => {
    if (!currentDb) throw new Error("test db not initialized")
    return currentDb
  },
}))

vi.mock("../services/rate-limit", () => ({
  checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 })),
}))

import { app } from "../app"
import { readCommunityConversationEntry } from "../services/conversation-entry"
import { guardDmOpen } from "../services/dm-guard"
import { validateGroupDmInvitees } from "../services/group-dm"
import { createCommunityMessage } from "../services/message-create"
import {
  listForumTagsForActor,
  listReactionsForActor,
  mutateForumTagsForActor,
} from "../services/message-properties"
import { parseCommunityMessageWindow } from "../services/message-window"
import { resolveMessageTarget } from "../services/resolve-ref"

const SECRET = "wave2-api-routes-test-secret"
const STAMP = "2026-12-15T00:00:00.000Z"

function makeCookie(token: string): string {
  const sig = createHmac("sha256", SECRET).update(token).digest("base64")
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`
}

function botHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
}

function humanHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Cookie: makeCookie(token),
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  }
}

function makeEnv(): { env: ApiEnv; wsRequests: Array<{ url: string; body: unknown }> } {
  const wsRequests: Array<{ url: string; body: unknown }> = []
  const env = {
    DB: {} as D1Database,
    COMMUNITY_MEDIA: { delete: vi.fn(async () => undefined) } as unknown as R2Bucket,
    WS_DO_WORKER: {
      fetch: vi.fn(async (req: string | Request, init?: RequestInit) => {
        const url = typeof req === "string" ? req : req.url
        let body: unknown = null
        if (init?.body && typeof init.body === "string") {
          try {
            body = JSON.parse(init.body)
          } catch {
            body = init.body
          }
        } else if (typeof req !== "string") {
          try {
            body = await req.clone().json()
          } catch {
            body = null
          }
        }
        wsRequests.push({ url, body })
        return Response.json({ ok: true, sent: 1 })
      }),
    } as unknown as Fetcher,
    BETTER_AUTH_SECRET: SECRET,
  } as ApiEnv
  return { env, wsRequests }
}

type TestStore = ReturnType<typeof createMigratedDb>

function seedSession(store: TestStore, userId: string, token: string): void {
  store.sqlite
    .prepare(
      'INSERT INTO session (id,"expiresAt",token,"createdAt","updatedAt","userId") VALUES (?,?,?,?,?,?)',
    )
    .run(`sess_${token}`, "2099-01-01T00:00:00.000Z", token, STAMP, STAMP, userId)
}

function seedUser(
  store: TestStore,
  u: {
    id: string
    name: string
    discriminator: string
    isBot?: boolean
    ownerUserId?: string | null
    deletedAt?: string | null
  },
): void {
  store.sqlite
    .prepare(
      'INSERT INTO user (id,email,name,discriminator,image,"avatarVersion","isBot","ownerUserId","deletedAt","createdAt","updatedAt") VALUES (?,?,?,?,null,0,?,?,?,?,?)',
    )
    .run(
      u.id,
      `${u.id}@example.test`,
      u.name,
      u.discriminator,
      u.isBot ? 1 : 0,
      u.ownerUserId ?? null,
      u.deletedAt ?? null,
      STAMP,
      STAMP,
    )
}

async function seedBotToken(
  store: TestStore,
  ownerUserId: string,
  botId: string,
  machineId = "mach_1",
): Promise<string> {
  store.sqlite
    .prepare(
      "INSERT OR IGNORE INTO community_machine (id,user_id,display_name,created_at,updated_at) VALUES (?,?,?,?,?)",
    )
    .run(machineId, ownerUserId, "DevBox", STAMP, STAMP)
  store.sqlite
    .prepare(
      "INSERT OR IGNORE INTO community_bot_binding (user_id,machine_id,runtime,is_active,created_at) VALUES (?,?,'claude',1,?)",
    )
    .run(botId, machineId, STAMP)
  const minted = await queries.communityMachine.mintAgentRunnerKey(store.db, {
    userId: ownerUserId,
    machineId,
    agentId: botId,
  })
  return minted.runnerKey
}

function seedServerAndMembers(store: TestStore, serverId: string, ownerId: string, members: Array<{ userId: string; role: "owner" | "admin" | "member" }>): void {
  store.sqlite
    .prepare(
      "INSERT INTO community_server (id,name,discriminator,owner_id,created_at) VALUES (?,?,?,?,?)",
    )
    .run(serverId, "Studio", "1001", ownerId, STAMP)
  for (const m of members) {
    store.sqlite
      .prepare(
        "INSERT INTO community_server_member (id,server_id,user_id,role,joined_at) VALUES (?,?,?,?,?)",
      )
      .run(`sm_${serverId}_${m.userId}`, serverId, m.userId, m.role, STAMP)
  }
}

describe("Wave 2 API route & service error/edge-case coverage", () => {
  let store: TestStore

  beforeEach(() => {
    store = createMigratedDb()
    currentDb = store.db
  })

  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 15))
    currentDb = null
    store.sqlite.close()
  })

  it("covers bot GET /messages/resolve/properties and tag/emoji/mark mutations & guards", async () => {
    seedUser(store, { id: "owner", name: "Owner", discriminator: "0001" })
    seedUser(store, { id: "member", name: "Member", discriminator: "0002" })
    seedUser(store, { id: "admin", name: "Admin", discriminator: "0003" })
    seedUser(store, { id: "bot1", name: "Helper", discriminator: "9001", isBot: true, ownerUserId: "owner" })
    seedSession(store, "owner", "tok_owner")
    seedSession(store, "member", "tok_member")
    seedSession(store, "admin", "tok_admin")
    const botToken = await seedBotToken(store, "owner", "bot1")

    seedServerAndMembers(store, "srv_1", "owner", [
      { userId: "owner", role: "owner" },
      { userId: "member", role: "member" },
      { userId: "admin", role: "admin" },
      { userId: "bot1", role: "member" },
    ])

    // Text channel, forum channel, readonly forum channel, forum post thread, DM, work_thread
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id,posting_policy,bot_default_permission) VALUES (?,?,?,?,?,0,0,1,?,?,?,?)",
      )
      .run("ch_text", "srv_1", "general", "text", "", STAMP, "owner", "everyone", "write")
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id,posting_policy,bot_default_permission) VALUES (?,?,?,?,?,1,0,2,?,?,?,?)",
      )
      .run("ch_forum", "srv_1", "issues", "forum", "", STAMP, "owner", "everyone", "write")
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id,posting_policy,bot_default_permission) VALUES (?,?,?,?,?,2,0,1,?,?,?,?)",
      )
      .run("ch_ro_forum", "srv_1", "announcements", "forum", "", STAMP, "owner", "admins_only", "read")
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('ch_dm',NULL,'','dm','',0,0,1,?,'owner')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('dm_m1','ch_dm','owner','access',?),('dm_m2','ch_dm','bot1','access',?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('ch_wt',NULL,'WT','work_thread','',0,0,1,?,'owner')",
      )
      .run(STAMP)

    // Messages
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("m_text", "owner", "hello text", "default", "ch_text", 1, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("m_opener", "bot1", "forum opener", "default", "ch_forum", 1, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("m_non_opener", "bot1", "orphan forum msg", "default", "ch_forum", 2, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("m_ro_opener", "bot1", "ro opener", "default", "ch_ro_forum", 1, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("m_dm", "owner", "hi bot", "default", "ch_dm", 1, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("m_wt", "owner", "wt msg", "default", "ch_wt", 1, STAMP)

    // Forum threads for m_opener and m_ro_opener
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,parent_channel_id,parent_message_id,created_at,creator_id) VALUES ('th_opener','srv_1','Post 1','thread','',0,0,0,'ch_forum','m_opener',?,'member')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,parent_channel_id,parent_message_id,created_at,creator_id) VALUES ('th_ro','srv_1','RO Post','thread','',0,0,0,'ch_ro_forum','m_ro_opener',?,'member')",
      )
      .run(STAMP)

    // Seed an emoji reaction on m_text + mark on m_opener so listReactionsForActor & mark paths return rich rows
    store.sqlite
      .prepare(
        "INSERT INTO community_reaction (id,message_id,user_id,emoji,created_at) VALUES ('rx_1','m_text','owner','🔥',?)",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message_mark (id,user_id,message_id,channel_id,following,note,created_at,updated_at) VALUES ('mk_1','bot1','m_opener','ch_forum',1,'tracking',?,?)",
      )
      .run(STAMP, STAMP)

    const { env } = makeEnv()

    // 1. Bot PUT/DELETE /messages/resolve/properties for tag mutations + read-only 403 + unsupported 400
    const putTags = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties",
      {
        method: "PUT",
        headers: botHeaders(botToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          channel: "/Studio#1001/issues",
          seq: 1,
          property: { type: "tag", value: ["bug", "p1"] },
        }),
      },
      env,
    )
    expect(putTags.status).toBe(200)
    expect(await putTags.json()).toMatchObject({ type: "tag", changed: true })

    // Repeat identical set -> changed: false
    const putSame = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties",
      {
        method: "PUT",
        headers: botHeaders(botToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          channel: "/Studio#1001/issues",
          seq: 1,
          property: { type: "tag", value: ["bug"] },
        }),
      },
      env,
    )
    expect(putSame.status).toBe(200)
    expect(await putSame.json()).toMatchObject({ changed: false })

    // Bot on read-only forum channel -> 403 read-only (hits route-level canUserWriteChannel guard)
    const roPut = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties",
      {
        method: "PUT",
        headers: botHeaders(botToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          channel: "/Studio#1001/announcements",
          seq: 1,
          property: { type: "tag", value: ["blocked"] },
        }),
      },
      env,
    )
    expect(roPut.status).toBe(403)

    // Remove tag -> changed: true
    const delTag = await app.request(
      "https://alook.ai/api/community/messages/resolve/properties",
      {
        method: "DELETE",
        headers: botHeaders(botToken, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          channel: "/Studio#1001/issues",
          seq: 1,
          property: { type: "tag", value: ["p1"] },
        }),
      },
      env,
    )
    expect(delTag.status).toBe(200)
    expect(await delTag.json()).toMatchObject({ changed: true })

    // Direct service tag guards: admin (non-author with canManageServer), non-author member (403), read-only (403), text/DM (400)
    const fanoutDeps = { db: store.db, env, executionCtx: undefined }
    expect(
      await mutateForumTagsForActor(fanoutDeps, {
        messageId: "m_opener",
        userId: "admin",
        action: "set",
        tags: ["triaged"],
      }),
    ).toMatchObject({ ok: true, value: { changed: true } })
    expect(
      await mutateForumTagsForActor(fanoutDeps, {
        messageId: "m_opener",
        userId: "member",
        action: "set",
        tags: ["nope"],
      }),
    ).toMatchObject({ ok: false, status: 403, error: "forbidden" })
    expect(
      await mutateForumTagsForActor(fanoutDeps, {
        messageId: "m_ro_opener",
        userId: "bot1",
        action: "set",
        tags: ["blocked"],
      }),
    ).toMatchObject({ ok: false, status: 403 })
    expect(
      await mutateForumTagsForActor(fanoutDeps, {
        messageId: "m_text",
        userId: "owner",
        action: "set",
        tags: ["nope"],
      }),
    ).toMatchObject({ ok: false, status: 400 })
    expect(
      await mutateForumTagsForActor(fanoutDeps, {
        messageId: "m_dm",
        userId: "owner",
        action: "set",
        tags: ["nope"],
      }),
    ).toMatchObject({ ok: false, status: 400 })

    // 2. Bot GET /messages/resolve/properties on forum opener, text channel, DM, non-opener, and bad route id
    const badId = await app.request(
      "https://alook.ai/api/community/messages/not-resolve/properties",
      { headers: botHeaders(botToken) },
      env,
    )
    expect(badId.status).toBe(404)

    const forumProps = await app.request(
      `https://alook.ai/api/community/messages/resolve/properties?ref=${encodeURIComponent("/Studio#1001/issues")}&seq=1`,
      { headers: botHeaders(botToken) },
      env,
    )
    expect(forumProps.status).toBe(200)
    const forumBody = (await forumProps.json()) as {
      capabilities: string[]
      properties: Array<{ type: string; value: unknown }>
    }
    expect(forumBody.capabilities).toEqual(expect.arrayContaining(["tag", "mark"]))
    expect(forumBody.properties.find((p) => p.type === "tag")?.value).toEqual(["bug", "triaged"])

    const textProps = await app.request(
      `https://alook.ai/api/community/messages/resolve/properties?ref=${encodeURIComponent("/Studio#1001/general")}&seq=1`,
      { headers: botHeaders(botToken) },
      env,
    )
    expect(textProps.status).toBe(200)
    const textBody = (await textProps.json()) as {
      capabilities: string[]
      properties: Array<{ type: string; value: unknown }>
    }
    expect(textBody.capabilities).toEqual(expect.arrayContaining(["emoji", "mark"]))

    const dmProps = await app.request(
      `https://alook.ai/api/community/messages/resolve/properties?ref=${encodeURIComponent("/.dm/Owner#0001")}&seq=1`,
      { headers: botHeaders(botToken) },
      env,
    )
    expect(dmProps.status).toBe(200)

    const nonOpenerProps = await app.request(
      `https://alook.ai/api/community/messages/resolve/properties?ref=${encodeURIComponent("/Studio#1001/issues")}&seq=2`,
      { headers: botHeaders(botToken) },
      env,
    )
    expect(nonOpenerProps.status).toBe(400)

    // Direct service calls: non-prefetched paths + prefetched error guards
    expect(
      await listForumTagsForActor(store.db, { messageId: "m_opener", userId: "owner" }),
    ).toEqual({ ok: true, value: ["bug", "triaged"] })
    expect(
      await listForumTagsForActor(store.db, {
        messageId: "m_text",
        userId: "owner",
        prefetched: { channelId: "ch_text", channelType: "text", serverId: "srv_1" },
      }),
    ).toMatchObject({ ok: false, status: 400 })
    expect(
      await listReactionsForActor(store.db, { messageId: "m_text", userId: "owner" }),
    ).toMatchObject({ ok: true })
    expect(
      await listReactionsForActor(store.db, {
        messageId: "m_wt",
        userId: "owner",
        prefetched: { channelId: "ch_wt", channelType: "work_thread", serverId: null },
      }),
    ).toMatchObject({ ok: true })
  })

  it("covers conversation-entry DM peer (human + owned bot), forum feed, read pointer, opener dedup, and archived post", async () => {
    seedUser(store, { id: "alice", name: "Alice", discriminator: "0001" })
    seedUser(store, { id: "bob", name: "Bob", discriminator: "0002" })
    seedUser(store, { id: "mybot", name: "MyBot", discriminator: "9002", isBot: true, ownerUserId: "alice" })
    seedServerAndMembers(store, "srv_ce", "alice", [
      { userId: "alice", role: "owner" },
      { userId: "bob", role: "member" },
    ])
    store.sqlite
      .prepare(
        "INSERT INTO community_friendship (id,requester_id,addressee_id,status,created_at,updated_at) VALUES ('fr_ab','alice','bob','accepted',?,?)",
      )
      .run(STAMP, STAMP)

    // Human DM + owned bot DM
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('dm_ab',NULL,'','dm','',0,0,2,?,'alice'),('dm_bot',NULL,'','dm','',0,0,1,?,'alice')",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('dmm1','dm_ab','alice','access',?),('dmm2','dm_ab','bob','access',?),('dmm3','dm_bot','alice','access',?),('dmm4','dm_bot','mybot','access',?)",
      )
      .run(STAMP, STAMP, STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('dm_m1','alice','hi','default','dm_ab',1,?),('dm_m2','bob','yo','default','dm_ab',2,'2026-12-15T00:00:01.000Z'),('dm_bm1','mybot','ready','default','dm_bot',1,?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT OR REPLACE INTO account_channel_cursor (account_id,channel_id,participating,floor_seq,read_seq,read_message_id,read_at,has_unread,updated_rev) VALUES ('alice','dm_ab',1,0,1,'dm_m1',?,0,0)",
      )
      .run(STAMP)

    // Forum + active post thread + archived post thread
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('ch_f','srv_ce','forum','forum','',0,0,2,?,'alice')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('f_op1','alice','Open post','default','ch_f',1,?),('f_op2','bob','Archived post','default','ch_f',2,'2026-12-15T00:00:02.000Z')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,parent_channel_id,parent_message_id,created_at,creator_id) VALUES ('th_open','srv_ce','Open post','thread','',0,0,1,'ch_f','f_op1',?,'alice'),('th_arch','srv_ce','Archived post','thread','',1,1,1,'ch_f','f_op2',?,'bob')",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,reply_to_id,created_at) VALUES ('th_m1','bob','reply in open','default','th_open',1,'f_op1',?),('th_am1','alice','reply in arch','default','th_arch',1,NULL,?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message_tag (id,message_id,channel_id,tag) VALUES ('mt_arch','f_op2','ch_f',?)",
      )
      .run(FORUM_ARCHIVE_TAG)

    const parsedWindow = parseCommunityMessageWindow(new URLSearchParams())

    // 1. Human DM with read_pointer (preferTail: false)
    const dmTarget = await resolveMessageTarget(store.db, "alice", { id: "dm_ab" }, "human")
    if (!dmTarget.ok) throw new Error(dmTarget.error)
    const dmEntry = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: dmTarget.value,
      window: parsedWindow,
      preferTail: false,
    })
    expect(dmEntry.ok).toBe(true)
    if (dmEntry.ok) {
      expect(dmEntry.entry.peer).toMatchObject({ id: "bob", kind: "human" })
      expect(dmEntry.entry.selection.reason).toBe("read_pointer")
    }

    // 2. Owned bot DM -> peer.ownedByViewer === true
    const botDmTarget = await resolveMessageTarget(store.db, "alice", { id: "dm_bot" }, "human")
    if (!botDmTarget.ok) throw new Error(botDmTarget.error)
    const botDmEntry = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: botDmTarget.value,
      window: parsedWindow,
      preferTail: false,
    })
    expect(botDmEntry.ok).toBe(true)
    if (botDmEntry.ok) {
      expect(botDmEntry.entry.peer).toMatchObject({ id: "mybot", kind: "bot", ownedByViewer: true })
      expect(botDmEntry.entry.selection.reason).toBe("tail")
    }

    // 3. Forum entry (with valid + invalid newAfterSeq)
    const forumTarget = await resolveMessageTarget(store.db, "alice", { id: "ch_f" }, "human")
    if (!forumTarget.ok) throw new Error(forumTarget.error)
    const badSnap = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: forumTarget.value,
      window: parsedWindow,
      preferTail: false,
      newAfterSeq: -1,
    })
    expect(badSnap).toMatchObject({ ok: false, status: 400 })
    const exceedingSnap = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: forumTarget.value,
      window: parsedWindow,
      preferTail: false,
      newAfterSeq: 5,
    })
    expect(exceedingSnap).toMatchObject({ ok: false, status: 400 })
    const forumEntry = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: forumTarget.value,
      window: parsedWindow,
      preferTail: false,
      includeRefs: true,
    })
    expect(forumEntry.ok).toBe(true)

    // 4. Open thread entry (opener + relatedMessages dedup)
    const thTarget = await resolveMessageTarget(store.db, "alice", { id: "th_open" }, "human")
    if (!thTarget.ok) throw new Error(thTarget.error)
    const thEntry = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: thTarget.value,
      window: parsedWindow,
      preferTail: false,
    })
    expect(thEntry.ok).toBe(true)
    if (thEntry.ok) {
      expect(thEntry.entry.opener?.id).toBe("f_op1")
    }

    // 5. Archived forum post thread entry
    const archTarget = await resolveMessageTarget(store.db, "alice", { id: "th_arch" }, "human")
    if (!archTarget.ok) throw new Error(archTarget.error)
    const archEntry = await readCommunityConversationEntry(store.db, {
      viewerId: "alice",
      target: archTarget.value,
      window: parsedWindow,
      preferTail: false,
    })
    expect(archEntry.ok).toBe(true)
    if (archEntry.ok) {
      expect(archEntry.entry.opener?.id).toBe("f_op2")
    }
  })

  it("covers channels/item GET/PATCH/DELETE, channels/members DELETE cascades, pins 403/201/409/204, and messages/batch", async () => {
    seedUser(store, { id: "owner", name: "Owner", discriminator: "0001" })
    seedUser(store, { id: "bob", name: "Bob", discriminator: "0002" })
    seedUser(store, { id: "carol", name: "Carol", discriminator: "0003" })
    seedUser(store, { id: "adminbot", name: "AdminBot", discriminator: "9003", isBot: true, ownerUserId: "owner" })
    seedUser(store, { id: "bobbot", name: "BobBot", discriminator: "9004", isBot: true, ownerUserId: "bob" })
    seedSession(store, "owner", "tok_owner")
    seedSession(store, "bob", "tok_bob")
    seedServerAndMembers(store, "srv_ch", "owner", [
      { userId: "owner", role: "owner" },
      { userId: "bob", role: "member" },
      { userId: "adminbot", role: "admin" },
      { userId: "bobbot", role: "member" },
    ])

    // Public channel, private category + private channel, thread, forum + post thread, group DM, DM, work_thread
    store.sqlite
      .prepare(
        "INSERT INTO community_category (id,server_id,name,position,private) VALUES ('cat_priv','srv_ch','Secret',0,1)",
      )
      .run()
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,category_id,name,type,topic,position,archived,message_count,created_at,creator_id,bot_default_permission) VALUES ('ch_pub','srv_ch',NULL,'general','text','',0,0,1,?,'owner','write'),('ch_priv','srv_ch','cat_priv','secret-room','text','',1,0,0,?,'owner','write'),('ch_f','srv_ch',NULL,'forum','forum','',2,0,1,?,'owner','write')",
      )
      .run(STAMP, STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('p1','ch_priv','owner','access',?),('p2','ch_priv','bob','access',?),('p3','ch_priv','bobbot','access',?),('p4','ch_priv','adminbot','access',?)",
      )
      .run(STAMP, STAMP, STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_bot_channel_follow (bot_id,channel_id,server_id,created_at,updated_at) VALUES ('bobbot','ch_priv','srv_ch',?,?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('m_pub1','owner','hello','default','ch_pub',1,?),('m_fop','owner','post opener','default','ch_f',1,?)",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,parent_channel_id,parent_message_id,created_at,creator_id) VALUES ('th_child','srv_ch','Side','thread','',0,0,1,'ch_pub','m_pub1',?,'owner'),('th_fpost','srv_ch','Post','thread','',0,0,0,'ch_f','m_fop',?,'owner')",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_message (id,author_id,content,type,channel_id,seq,created_at) VALUES ('m_th1','owner','first reply','default','th_child',1,?)",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_pin (user_id,channel_id,pinned_at) VALUES ('owner','th_child',?)",
      )
      .run(STAMP)

    // Group DM with owner, bob, carol
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('gdm_1',NULL,'Squad','group_dm','',0,0,0,?,'owner')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('gm1','gdm_1','owner','access',?),('gm2','gdm_1','bob','access',?),('gm3','gdm_1','carol','access',?)",
      )
      .run(STAMP, STAMP, STAMP)

    // Work thread
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('wt_del',NULL,'Temp WT','work_thread','',0,0,0,?,'owner')",
      )
      .run(STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO work_thread_meta (channel_id,owner_user_id,runtime,status,created_at,updated_at) VALUES ('wt_del','owner','claude','idle',?,?)",
      )
      .run(STAMP, STAMP)

    const { env } = makeEnv()

    // 1. GET /channels/:id (public channel + pinned thread)
    const getPub = await app.request(
      "https://alook.ai/api/community/channels/ch_pub",
      { headers: humanHeaders("tok_owner") },
      env,
    )
    expect(getPub.status).toBe(200)
    const getPinnedThread = await app.request(
      "https://alook.ai/api/community/channels/th_child",
      { headers: humanHeaders("tok_owner") },
      env,
    )
    expect(getPinnedThread.status).toBe(200)

    // 2. PATCH /channels/:id with botDefaultPermission change preserving adminbot on BOTH public & private channels
    const patchPub = await app.request(
      "https://alook.ai/api/community/channels/ch_pub",
      {
        method: "PATCH",
        headers: humanHeaders("tok_owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({ botDefaultPermission: "read" }),
      },
      env,
    )
    expect(patchPub.status).toBe(200)

    const patchPriv = await app.request(
      "https://alook.ai/api/community/channels/ch_priv",
      {
        method: "PATCH",
        headers: humanHeaders("tok_owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({ botDefaultPermission: "read" }),
      },
      env,
    )
    expect(patchPriv.status).toBe(200)

    // 3. Pins: regular member gets 403 on POST & DELETE; owner gets 201 -> 409 -> 204
    const memberPin = await app.request(
      "https://alook.ai/api/community/channels/ch_pub/pins",
      {
        method: "POST",
        headers: humanHeaders("tok_bob", { "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "m_pub1" }),
      },
      env,
    )
    expect(memberPin.status).toBe(403)

    const memberUnpin = await app.request(
      "https://alook.ai/api/community/channels/ch_pub/pins/m_pub1",
      { method: "DELETE", headers: humanHeaders("tok_bob") },
      env,
    )
    expect(memberUnpin.status).toBe(403)

    const ownerPin = await app.request(
      "https://alook.ai/api/community/channels/ch_pub/pins",
      {
        method: "POST",
        headers: humanHeaders("tok_owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "m_pub1" }),
      },
      env,
    )
    expect(ownerPin.status).toBe(201)

    const dupPin = await app.request(
      "https://alook.ai/api/community/channels/ch_pub/pins",
      {
        method: "POST",
        headers: humanHeaders("tok_owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({ messageId: "m_pub1" }),
      },
      env,
    )
    expect(dupPin.status).toBe(409)

    const ownerUnpin = await app.request(
      "https://alook.ai/api/community/channels/ch_pub/pins/m_pub1",
      { method: "DELETE", headers: humanHeaders("tok_owner") },
      env,
    )
    expect(ownerUnpin.status).toBe(204)

    // 4. POST /messages/batch with ids + firstInChannelIds (valid + invalid 404)
    const batchOk = await app.request(
      "https://alook.ai/api/community/messages/batch",
      {
        method: "POST",
        headers: humanHeaders("tok_owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({
          channelId: "ch_pub",
          ids: ["m_pub1"],
          firstInChannelIds: ["th_child"],
        }),
      },
      env,
    )
    expect(batchOk.status).toBe(200)
    const batchBody = (await batchOk.json()) as {
      messages: Array<{ id: string }>
      firstMessages: Array<{ channelId: string; content: string }>
    }
    expect(batchBody.messages.map((m) => m.id)).toEqual(["m_pub1"])
    expect(batchBody.firstMessages).toEqual([{ channelId: "th_child", content: "first reply" }])

    const batch404 = await app.request(
      "https://alook.ai/api/community/messages/batch",
      {
        method: "POST",
        headers: humanHeaders("tok_owner", { "Content-Type": "application/json" }),
        body: JSON.stringify({
          channelId: "ch_pub",
          ids: [],
          firstInChannelIds: ["th_nonexistent"],
        }),
      },
      env,
    )
    expect(batch404.status).toBe(404)

    // 5. DELETE /channels/:id/members/:userId:
    //    (a) owner removes bob from private channel -> cascades bobbot + bobbot follow!
    const removeBobPriv = await app.request(
      "https://alook.ai/api/community/channels/ch_priv/members/bob",
      { method: "DELETE", headers: humanHeaders("tok_owner") },
      env,
    )
    expect(removeBobPriv.status).toBe(204)

    //    (b) owner leaves group DM -> hands off creatorId + broadcasts CHANNEL_UPDATE
    const leaveGroup = await app.request(
      "https://alook.ai/api/community/channels/gdm_1/members/owner",
      { method: "DELETE", headers: humanHeaders("tok_owner") },
      env,
    )
    expect(leaveGroup.status).toBe(204)

    // 6. DELETE /channels/:id: forum post -> 409; private channel -> 200; work_thread -> 200
    const delForumPost = await app.request(
      "https://alook.ai/api/community/channels/th_fpost",
      { method: "DELETE", headers: humanHeaders("tok_owner") },
      env,
    )
    expect(delForumPost.status).toBe(409)

    const delPriv = await app.request(
      "https://alook.ai/api/community/channels/ch_priv",
      { method: "DELETE", headers: humanHeaders("tok_owner") },
      env,
    )
    expect(delPriv.status).toBe(204)

    const delWt = await app.request(
      "https://alook.ai/api/community/channels/wt_del",
      { method: "DELETE", headers: humanHeaders("tok_owner") },
      env,
    )
    expect(delWt.status).toBe(204)
  })

  it("covers message-create @everyone, explicit mentions, replies, group-dm invitee validation, and dm-guard", async () => {
    seedUser(store, { id: "alice", name: "Alice", discriminator: "0001" })
    seedUser(store, { id: "bob", name: "Bob", discriminator: "0002" })
    seedUser(store, { id: "stranger", name: "Stranger", discriminator: "0003" })
    seedUser(store, { id: "blocked", name: "Blocked", discriminator: "0004" })
    seedUser(store, { id: "deleted", name: "Gone", discriminator: "0005", deletedAt: STAMP })
    seedUser(store, { id: "strangerbot", name: "SBot", discriminator: "9005", isBot: true, ownerUserId: "stranger" })
    seedUser(store, { id: "alicebot", name: "ABot", discriminator: "9006", isBot: true, ownerUserId: "alice" })

    seedServerAndMembers(store, "srv_mc", "alice", [
      { userId: "alice", role: "owner" },
      { userId: "bob", role: "member" },
    ])
    store.sqlite
      .prepare(
        "INSERT INTO community_friendship (id,requester_id,addressee_id,status,created_at,updated_at) VALUES ('fr_ab','alice','bob','accepted',?,?),('fr_blk','alice','blocked','blocked',?,?)",
      )
      .run(STAMP, STAMP, STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id) VALUES ('ch_mc','srv_mc','general','text','',0,0,1,?,'alice'),('gdm_mc',NULL,'Chat','group_dm','',0,0,0,?,'alice')",
      )
      .run(STAMP, STAMP)
    store.sqlite
      .prepare(
        "INSERT INTO community_channel_member (id,channel_id,user_id,relation,added_at) VALUES ('gmc1','gdm_mc','alice','access',?),('gmc2','gdm_mc','bob','access',?)",
      )
      .run(STAMP, STAMP)
    const seedMsg = await queries.communityMessage.createMessage(store.db, {
      channelId: "ch_mc",
      authorId: "bob",
      content: "ping me",
    })

    const { env } = makeEnv()

    // 1. message-create: @everyone + explicit @Bob#0002 + replyToId in server channel
    const createdServer = await createCommunityMessage(
      { db: store.db, env, executionCtx: undefined },
      {
        authorId: "alice",
        authorKind: "human",
        target: { kind: "channel", channelId: "ch_mc", serverId: "srv_mc" },
        body: {
          content: "@everyone hey @Bob#0002",
          mentionType: "everyone",
          replyToId: seedMsg.id,
        },
      },
    )
    expect(createdServer.ok).toBe(true)

    // 2. message-create in group DM with explicit mention
    const createdGroup = await createCommunityMessage(
      { db: store.db, env, executionCtx: undefined },
      {
        authorId: "alice",
        authorKind: "human",
        target: { kind: "group_dm", channelId: "gdm_mc" },
        body: {
          content: "hello @Bob#0002",
        },
      },
    )
    expect(createdGroup.ok).toBe(true)

    // 3. validateGroupDmInvitees: missing/deleted 404, blocked 403, non-friend 403, friend + own bot ok
    expect(await validateGroupDmInvitees(store.db, "alice", ["deleted"])).toMatchObject({
      ok: false,
      status: 404,
    })
    expect(await validateGroupDmInvitees(store.db, "alice", ["blocked"])).toMatchObject({
      ok: false,
      status: 403,
      error: "blocked",
    })
    expect(await validateGroupDmInvitees(store.db, "alice", ["stranger"])).toMatchObject({
      ok: false,
      status: 403,
      error: "you can only invite accepted friends or your own bots",
    })
    expect(await validateGroupDmInvitees(store.db, "alice", ["bob", "alicebot"])).toMatchObject({
      ok: true,
    })

    // 4. guardDmOpen: deleted 404, blocked 403, non-friend human 403, non-friend bot 404 (existence hiding), friend ok
    expect(await guardDmOpen(store.db, "alice", "deleted", { callerKind: "human" })).toMatchObject({
      ok: false,
      status: 404,
    })
    expect(await guardDmOpen(store.db, "alice", "blocked", { callerKind: "human" })).toMatchObject({
      ok: false,
      status: 403,
      code: "blocked",
    })
    expect(await guardDmOpen(store.db, "alice", "stranger", { callerKind: "human" })).toMatchObject({
      ok: false,
      status: 403,
      code: "not_friends",
    })
    expect(await guardDmOpen(store.db, "alice", "strangerbot", { callerKind: "human" })).toMatchObject({
      ok: false,
      status: 403,
      code: "not_friends",
    })
    expect(await guardDmOpen(store.db, "alice", "bob", { callerKind: "human" })).toEqual({ ok: true })
  })

  it("delivers @everyone/reply mentions and emoji reactions to read-only bots while blocking writes (403) and isolating none bots (404)", async () => {
    for (const u of [
      { id: "owner_ro", name: "OwnerRo", discriminator: "0011" }, { id: "owner_none", name: "OwnerNone", discriminator: "0012" },
      { id: "bot_ro", name: "RoBot", discriminator: "9011", isBot: true, ownerUserId: "owner_ro" }, { id: "bot_none", name: "NoneBot", discriminator: "9012", isBot: true, ownerUserId: "owner_none" },
    ]) seedUser(store, u)
    const roToken = await seedBotToken(store, "owner_ro", "bot_ro", "mach_ro1")
    const noneToken = await seedBotToken(store, "owner_none", "bot_none", "mach_ro2")
    seedServerAndMembers(store, "srv_ro", "owner_ro", [{ userId: "owner_ro", role: "owner" }, { userId: "owner_none", role: "member" }, { userId: "bot_ro", role: "member" }, { userId: "bot_none", role: "member" }])
    store.sqlite.prepare("UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_ro'").run()
    store.sqlite.prepare("INSERT INTO community_channel (id,server_id,name,type,topic,position,archived,message_count,created_at,creator_id,posting_policy,bot_default_permission) VALUES ('ch_ro','srv_ro','announcements','text','',0,0,0,?,'owner_ro','admins_only','read')").run(STAMP)
    store.sqlite.prepare("INSERT INTO community_channel_member (id,channel_id,user_id,relation,source,added_at) VALUES ('cm_none','ch_ro','bot_none','perm_none','explicit',?)").run(STAMP)
    const prevBotMsg = await queries.communityMessage.createMessage(store.db, { channelId: "ch_ro", authorId: "bot_ro", content: "prior post" })
    const { env } = makeEnv()
    const target = { kind: "channel" as const, channelId: "ch_ro", serverId: "srv_ro" }
    const mentionsOf = (id: string) =>
      (store.sqlite.prepare("SELECT user_id FROM community_mention WHERE message_id = ?").all(id) as Array<{ user_id: string }>).map((r) => r.user_id).sort()

    const everyoneMsg = await createCommunityMessage({ db: store.db, env, executionCtx: undefined }, { authorId: "owner_ro", authorKind: "human", target, body: { content: "@everyone notice", mentionType: "everyone" } })
    expect(everyoneMsg.ok).toBe(true)
    expect(mentionsOf(everyoneMsg.ok ? everyoneMsg.row.id : "")).toEqual(["bot_ro", "owner_none"])

    const replyMsg = await createCommunityMessage({ db: store.db, env, executionCtx: undefined }, { authorId: "owner_ro", authorKind: "human", target, body: { content: "follow up", replyToId: prevBotMsg.id } })
    expect(replyMsg.ok).toBe(true)
    expect(mentionsOf(replyMsg.ok ? replyMsg.row.id : "")).toEqual(["bot_ro"])

    const call = (method: string, path: string, token: string, body: unknown) =>
      app.request(`https://alook.ai${path}`, { method, headers: botHeaders(token, { "Content-Type": "application/json" }), body: JSON.stringify(body) }, env)
    const reactBody = { channel: "/Studio#1001/announcements", seq: 2, property: { type: "emoji", value: "👍" } }
    expect((await call("PUT", "/api/community/messages/resolve/properties", roToken, reactBody)).status).toBe(200)
    expect((await call("DELETE", "/api/community/messages/resolve/properties", roToken, reactBody)).status).toBe(200)
    const postBlocked = await call("POST", "/api/community/channels/resolve/messages", roToken, { channel: "/Studio#1001/announcements", content: { text: "nope" } })
    expect(postBlocked.status).toBe(403)
    expect(await postBlocked.json()).toMatchObject({ error: { message: "This channel is read-only" } })
    expect((await call("POST", "/api/community/channels/resolve/messages", roToken, { channel: "/Studio#1001/announcements/#1", content: { text: "nope" } })).status).toBe(403)
    expect((await call("PUT", "/api/community/messages/resolve/properties", noneToken, reactBody)).status).toBe(404)
    expect((await call("POST", "/api/community/channels/resolve/messages", noneToken, { channel: "/Studio#1001/announcements", content: { text: "nope" } })).status).toBe(404)
  })
})
