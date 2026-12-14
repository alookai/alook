import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createMigratedDb } from "../../../../../../shared/test/helpers/migrated-db"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityThreadsReadSchema, formatHandle, formatRef, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"

const fixture = vi.hoisted(() => ({
  db: undefined as Database | undefined,
  actorId: "u_owner_f3",
  botId: "",
}))

const mockFanOutToChannel = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToServerMembers = vi.hoisted(() => vi.fn(async () => {}))
const mockFanOutToUsers = vi.hoisted(() => vi.fn(async () => {}))
const mockBroadcastDeliveriesSafe = vi.hoisted(() => vi.fn(async () => {}))

vi.mock("@/lib/db", () => ({
  getDb: () => fixture.db,
  getPrimaryDb: () => fixture.db,
}))

vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { DB: {} },
    ctx: { waitUntil: (_p: Promise<unknown>) => {} },
  }),
}))

vi.mock("@/lib/middleware/auth", () => ({
  humanAuthPolicy: {
    resolve: async () => ({
      context: {
        env: { DB: {} },
        userId: fixture.actorId,
        email: "owner@example.test",
      },
    }),
  },
}))

vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToChannel: mockFanOutToChannel,
  fanOutToServerMembers: mockFanOutToServerMembers,
  fanOutToUsers: mockFanOutToUsers,
  broadcastDeliveriesSafe: mockBroadcastDeliveriesSafe,
}))

vi.mock("@/lib/middleware/community-actor", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/middleware/community-actor")>(),
  communityActorPolicy: () => ({
    resolve: async (req: NextRequest) => ({ context: { env: { DB: {} }, actor: req.nextUrl.searchParams.has("entry")
      ? { kind: "human", userId: fixture.actorId } : { kind: "bot", userId: fixture.botId } } }),
  }),
}))

import { resolveMessageTarget } from "@/lib/community/messages/message-door"
import { GET as GET_MESSAGES } from "../channels/[id]/messages/route"
import { GET as GET_THREADS } from "../channels/[id]/threads/route"
import { PUT as PUT_PROPERTY, DELETE as DELETE_PROPERTY } from "./[id]/properties/route"
import { PUT as PUT_TAGS } from "./[id]/tags/route"
import { GET as GET_CHANNEL } from "../channels/[id]/route"
import { mutateForumTagsForActor } from "@/lib/community/server/forum-tag-operations.server"

const migration0145Sql = readFileSync(
  resolve(import.meta.dirname, "../../../../../migrations/0145_sync_forum_archived_channel_flag.sql"),
  "utf8",
)

function getForumUnarchivedCount(
  sqlite: ReturnType<typeof createMigratedDb>["sqlite"],
  serverId: string,
  forumId: string,
): number {
  const row = sqlite
    .prepare(
      "SELECT unarchived_count FROM community_forum_post_count WHERE server_id = ? AND channel_id = ?",
    )
    .get(serverId, forumId) as { unarchived_count: number } | undefined
  return row?.unarchived_count ?? 0
}

async function seedForum(sqlite: ReturnType<typeof createMigratedDb>["sqlite"], db: Database) {
  sqlite.exec(`
    INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator) VALUES
      ('u_owner_f3', 'Owner', 'owner@example.test', 1, '2026-01-01', '2026-01-01', 0, '1001'),
      ('u_reader_f3', 'Reader', 'reader@example.test', 1, '2026-01-01', '2026-01-01', 0, '1002');
    INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at)
    VALUES ('m_f3', 'u_owner_f3', 'Mac', 'mac.local', 'darwin', 'arm64', '["codex"]', 'online', '2026-01-01', '2026-01-01');
  `)

  const { botId } = await queries.communityBot.createBot(db, {
    ownerId: "u_owner_f3",
    name: "ForumBot",
    machineId: "m_f3",
    runtime: "codex",
  })
  const { server } = await queries.communityServer.createServer(db, {
    name: "ForumServer",
    ownerId: "u_owner_f3",
  })
  await queries.communityMember.addMember(db, { serverId: server.id, userId: "u_reader_f3" })
  await queries.communityMember.addMember(db, { serverId: server.id, userId: botId })

  const forum = await queries.communityChannel.createChannel(db, {
    serverId: server.id,
    name: "fixes",
    type: "forum",
  })
  return { server, forum, botId }
}

describe("Suite 3: Forum archive sync, post counts, and migration 0145 round-trip (real migrated SQLite)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("reads Web and Bot archives through the created feed, reload, next page, open and unarchive", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      fixture.db = db
      const { botId, server, forum } = await seedForum(sqlite, db)
      fixture.botId = botId
      const web = await queries.communityMessage.createMessage(db, {
        channelId: forum.id, authorId: fixture.actorId, content: "Web post",
        forumThread: { id: "thread-web", serverId: server.id, name: "Web post" },
      })
      const bot = await queries.communityMessage.createMessage(db, {
        channelId: forum.id, authorId: botId, content: "Bot post",
        forumThread: { id: "thread-bot", serverId: server.id, name: "Bot post" },
      })
      const webTags = (tags: string[]) => PUT_TAGS(new NextRequest(`http://localhost/api/community/messages/${web.id}/tags`, {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tags }),
      }), { params: { id: web.id } })
      const botTag = (method: "PUT" | "DELETE") => (method === "PUT" ? PUT_PROPERTY : DELETE_PROPERTY)(
        new NextRequest("http://localhost/api/community/messages/resolve/properties", {
          method, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            channel: formatRef({ server: formatHandle(server.name, server.discriminator), channel: forum.name }),
            seq: bot.seq, property: { type: "tag", value: ["archived"] },
          }),
        }), { params: { id: "resolve" } },
      )
      const request = (tag?: string, cursor?: string, limit = 5) => {
        const params = new URLSearchParams({ order: "createdAt", include: "parentMessage,firstMessage,tags,participants", limit: String(limit) })
        if (tag) params.set("tag", tag)
        if (cursor) params.set("cursor", cursor)
        return GET_THREADS(new NextRequest(`http://localhost/api/community/channels/${forum.id}/threads?${params}`), { params: { id: forum.id } })
      }
      const feed = async (tag?: string, cursor?: string, limit?: number) => {
        const result = await request(tag, cursor, limit)
        expect(result.status).toBe(200)
        return CommunityThreadsReadSchema.parse(await result.json())
      }
      const open = async (id: string, archived: boolean) => {
        const result = await GET_CHANNEL(new NextRequest(`http://localhost/api/community/channels/${id}`), { params: { id } })
        expect(result.status).toBe(200)
        const decision = { channel: { id, archived }, access: { canRead: true, canSend: true, canCreateDiscussion: false } }
        expect(await result.json()).toMatchObject(decision)
        const entry = await GET_MESSAGES(new NextRequest(`http://localhost/api/community/channels/${id}/messages?entry=1`, {
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) },
        }), { params: { id } })
        expect(entry.status).toBe(200)
        expect(await entry.json()).toMatchObject({
          ...decision, parent: { id: forum.id }, opener: { id: id === "thread-web" ? web.id : bot.id },
        })
      }
      expect(await queries.communityThreadPin.pinThreadConversation(db, fixture.actorId, "thread-web")).toMatchObject({ status: "pinned" })
      expect((await feed()).threads.map(t => t.id)).toEqual(["thread-web", "thread-bot"])
      expect((await feed("archived")).threads).toEqual([])
      expect((await webTags(["bug", "archived"])).status).toBe(200)
      expect(await (await botTag("PUT")).json()).toMatchObject({ type: "tag", value: ["archived"], changed: true })
      expect((await queries.communityMessageTag.listTagsForMessage(db, web.id)).sort()).toEqual(["archived", "bug"])
      expect(await queries.communityMessageTag.listTagsForMessage(db, bot.id)).toEqual(["archived"])
      expect(await queries.communityThreadPin.listPinnedThreadsInParent(db, fixture.actorId, forum.id)).toEqual([])
      await open("thread-web", true)
      await open("thread-bot", true)
      const reply = await queries.communityMessage.createMessage(db, {
        channelId: "thread-web", authorId: fixture.actorId, content: "Reply without restoring",
      })
      await open("thread-web", true)
      const ref = formatRef({ server: formatHandle(server.name, server.discriminator), channel: forum.name, threadRootSeq: web.seq })
      const botHistory = () => GET_MESSAGES(new NextRequest(`http://localhost/api/community/channels/resolve/messages?ref=${encodeURIComponent(ref)}`), { params: { id: "resolve" } })
      const botReply = () => resolveMessageTarget(db, botId, { ref }, "bot", "communicate")
      const history = await botHistory()
      expect(history.status).toBe(200)
      expect(await history.json()).toMatchObject({ items: [{ content: { text: reply.content } }] })
      expect((await botReply()).ok).toBe(true)
      const subject = { channelId: forum.id, userId: botId, targetIsBot: true }
      await queries.communityChannel.setChannelPermissionOverride(db, { ...subject, permission: "read", addedBy: fixture.actorId })
      expect((await botHistory()).status).toBe(200)
      expect(await botReply()).toMatchObject({ ok: false, status: 403 })
      await queries.communityChannel.setChannelPermissionOverride(db, { ...subject, permission: "none", addedBy: fixture.actorId })
      expect((await botHistory()).status).toBe(404)
      expect(await botReply()).toMatchObject({ ok: false, status: 404 })
      await queries.communityChannel.clearChannelPermissionOverride(db, { ...subject, resultingPermission: "write" })
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(0)
      expect((await feed()).threads).toEqual([])
      expect((await feed("bug")).threads).toEqual([])
      const first = await feed("archived", undefined, 1)
      expect(first.threads).toHaveLength(1)
      expect(first.page.hasMore).toBe(true)
      const cursor = first.page.nextCursor!
      expect(cursor).toBeTruthy()
      expect((await feed("archived", undefined, 1)).threads).toEqual(first.threads)
      const next = await feed("archived", cursor, 1)
      expect(next.page).toEqual({ hasMore: false, nextCursor: null })
      expect([...first.threads, ...next.threads].map(t => t.id).sort()).toEqual(["thread-bot", "thread-web"])
      expect([...first.included.tags, ...next.included.tags].filter(t => t.tag === "archived").map(t => t.messageId).sort()).toEqual([web.id, bot.id].sort())
      expect((await request("bug", cursor)).status).toBe(400)
      fixture.actorId = "unrelated"
      expect([403, 404]).toContain((await request("archived")).status)
      fixture.actorId = "u_owner_f3"
      expect((await webTags(["bug"])).status).toBe(200)
      expect((await feed("archived")).threads.map(t => t.id)).toEqual(["thread-bot"])
      expect((await feed("bug")).threads.map(t => t.id)).toEqual(["thread-web"])
      expect(await (await botTag("DELETE")).json()).toMatchObject({ type: "tag", value: ["archived"], changed: true })
      expect(await queries.communityMessageTag.listTagsForMessage(db, bot.id)).toEqual([])
      expect((await feed("archived")).threads).toEqual([])
      expect((await feed()).threads.map(t => t.id).sort()).toEqual(["thread-bot", "thread-web"])
      await open("thread-web", false)
      await open("thread-bot", false)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(2)
    } finally {
      fixture.db = undefined
      fixture.botId = ""
      fixture.actorId = "u_owner_f3"
      sqlite.close()
    }
  })

  it("syncs community_channel.archived with FORUM_ARCHIVE_TAG across PUT/mutate, updates GET /channels, bot-follow, inbox, and keeps unarchived_count exact across deletes and migration 0145", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      fixture.db = db
      const { server, forum, botId } = await seedForum(sqlite, db)

      // 1. Create forum post #1 + reply + bot follow + unread participant
      const thread1Id = "th_f3_1"
      const opener1 = await queries.communityMessage.createMessage(db, {
        channelId: forum.id,
        authorId: "u_owner_f3",
        content: "Post 1",
        forumThread: { id: thread1Id, serverId: server.id, name: "Post 1" },
      })
      await queries.communityMessage.createMessage(db, {
        channelId: thread1Id,
        authorId: "u_owner_f3",
        content: "Reply in post 1",
      })
      await queries.communityChannel.createChannelMember(db, {
        channelId: thread1Id,
        userId: "u_reader_f3",
        relation: "notify",
      })
      // Exercise idempotent onConflictDoUpdate follow upsert twice
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId,
        channelId: thread1Id,
        serverId: server.id,
        now: "2026-01-01T00:00:00.000Z",
      })
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId,
        channelId: thread1Id,
        serverId: server.id,
        now: "2026-01-01T00:01:00.000Z",
      })

      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(1)
      expect(
        (await queries.communityInbox.listParticipatingUnreadCandidateThreads(db, "u_reader_f3", [forum.id], { unarchivedOnly: true })).map((t) => t.id),
      ).toEqual([thread1Id])
      expect(
        (await queries.communityBotFollow.listFollowingBotsForServer(db, server.id, "u_reader_f3"))
          .filter((row) => row.channelId === thread1Id),
      ).toHaveLength(1)

      const beforeChannelRes = await GET_CHANNEL(
        new NextRequest(`http://localhost/api/community/channels/${thread1Id}`),
        { params: Promise.resolve({ id: thread1Id }) } as any,
      )
      expect(beforeChannelRes.status).toBe(200)
      expect(await beforeChannelRes.json()).toMatchObject({
        channel: { id: thread1Id, archived: false },
        access: { canRead: true, canSend: true },
      })

      // 2. Archive post #1 via PUT /api/community/messages/[openerId]/tags
      vi.clearAllMocks()
      const archiveRes = await PUT_TAGS(
        new NextRequest(`http://localhost/api/community/messages/${opener1.id}/tags`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tags: ["archived", "resolved"] }),
        }),
        { params: Promise.resolve({ id: opener1.id }) } as any,
      )
      expect(archiveRes.status).toBe(200)

      // community_channel.archived === 1, unarchived_count === 0, WS includes archived: true
      const archivedFlag = sqlite
        .prepare("SELECT archived FROM community_channel WHERE id = ?")
        .get(thread1Id) as { archived: number }
      expect(archivedFlag.archived).toBe(1)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(0)
      expect(mockFanOutToChannel).toHaveBeenCalledWith(forum.id, {
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: forum.id,
        channelId: thread1Id,
        changes: { tags: ["archived", "resolved"], archived: true },
      })

      // GET /channels/[threadId], bot-follow roster, and unarchivedOnly inbox all agree
      const archivedChannelRes = await GET_CHANNEL(
        new NextRequest(`http://localhost/api/community/channels/${thread1Id}`),
        { params: Promise.resolve({ id: thread1Id }) } as any,
      )
      expect(archivedChannelRes.status).toBe(200)
      expect(await archivedChannelRes.json()).toMatchObject({
        channel: { id: thread1Id, archived: true },
        access: { canRead: true, canSend: true, canCreateDiscussion: false },
      })
      expect(
        (await queries.communityBotFollow.listFollowingBotsForServer(db, server.id, "u_reader_f3"))
          .filter((row) => row.channelId === thread1Id),
      ).toEqual([])
      expect(
        await queries.communityInbox.listParticipatingUnreadCandidateThreads(db, "u_reader_f3", [forum.id], { unarchivedOnly: true }),
      ).toEqual([])

      // 3. Editing ordinary tags while keeping archived keeps unarchived_count = 0
      const editArchivedRes = await PUT_TAGS(
        new NextRequest(`http://localhost/api/community/messages/${opener1.id}/tags`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ tags: ["archived", "fixed"] }),
        }),
        { params: Promise.resolve({ id: opener1.id }) } as any,
      )
      expect(editArchivedRes.status).toBe(200)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(0)

      // 4. Unarchive via mutateForumTagsForActor(action: "remove") -> archived = 0, unarchived_count = 1
      vi.clearAllMocks()
      const unarchiveResult = await mutateForumTagsForActor(db, {
        messageId: opener1.id,
        userId: "u_owner_f3",
        action: "remove",
        tags: ["archived"],
      })
      expect(unarchiveResult.ok).toBe(true)
      expect(
        (sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(thread1Id) as { archived: number }).archived,
      ).toBe(0)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(1)
      expect(mockFanOutToChannel).toHaveBeenCalledWith(forum.id, {
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: forum.id,
        channelId: thread1Id,
        changes: { tags: ["fixed"], archived: false },
      })

      // 5. Re-archive via mutateForumTagsForActor(action: "set") -> archived = 1, unarchived_count = 0
      vi.clearAllMocks()
      const reArchiveResult = await mutateForumTagsForActor(db, {
        messageId: opener1.id,
        userId: "u_owner_f3",
        action: "set",
        tags: ["archived"],
      })
      expect(reArchiveResult.ok).toBe(true)
      expect(
        (sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(thread1Id) as { archived: number }).archived,
      ).toBe(1)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(0)
      expect(mockFanOutToChannel).toHaveBeenCalledWith(forum.id, {
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: forum.id,
        channelId: thread1Id,
        changes: { tags: ["archived", "fixed"], archived: true },
      })

      // 6. Verify migration 0145 backfill & idempotency on a simulated pre-0145 drifted row
      const thread2Id = "th_f3_2"
      const opener2 = await queries.communityMessage.createMessage(db, {
        channelId: forum.id,
        authorId: "u_owner_f3",
        content: "Post 2 (unarchived)",
        forumThread: { id: thread2Id, serverId: server.id, name: "Post 2" },
      })
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(1)

      // Simulate legacy pre-0145 row where tag='archived' exists but community_channel.archived=0
      sqlite.prepare("UPDATE community_channel SET archived = 0 WHERE id = ?").run(thread1Id)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(1)

      sqlite.exec(migration0145Sql)
      sqlite.exec(migration0145Sql) // idempotent second execution
      expect(
        (sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(thread1Id) as { archived: number }).archived,
      ).toBe(1)
      expect(
        (sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(thread2Id) as { archived: number }).archived,
      ).toBe(0)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(1)

      // 7. Delete archived opener1 -> unarchived_count stays exact at 1; delete unarchived opener2 -> drops to 0
      const del1 = await queries.communityForumPostDelete.deleteForumPost(db, {
        forumChannelId: forum.id,
        openerId: opener1.id,
        openerSeq: opener1.seq,
        childChannelId: thread1Id,
      })
      expect(del1.deleted).toBe(true)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(1)

      const del2 = await queries.communityForumPostDelete.deleteForumPost(db, {
        forumChannelId: forum.id,
        openerId: opener2.id,
        openerSeq: opener2.seq,
        childChannelId: thread2Id,
      })
      expect(del2.deleted).toBe(true)
      expect(getForumUnarchivedCount(sqlite, server.id, forum.id)).toBe(0)

      expect(sqlite.pragma("foreign_key_check")).toEqual([])
    } finally {
      fixture.db = undefined
      sqlite.close()
    }
  })

  it("enforces write permission on PUT /tags across active and archived forum posts for readers, writers, and admins", async () => {
    const { sqlite, db } = createMigratedDb()
    try {
      fixture.db = db
      const { server, forum } = await seedForum(sqlite, db)
      sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator) VALUES
          ('u_writer_f3', 'Writer', 'writer@example.test', 1, '2026-01-01', '2026-01-01', 0, '1003');
      `)
      await queries.communityMember.addMember(db, { serverId: server.id, userId: "u_writer_f3" })

      const post = await queries.communityMessage.createMessage(db, {
        channelId: forum.id,
        authorId: "u_reader_f3",
        content: "Author post",
        forumThread: { id: "th_sr1_perm", serverId: server.id, name: "Author post" },
      })
      const putTags = (actorId: string, tags: string[]) => {
        fixture.actorId = actorId
        return PUT_TAGS(
          new NextRequest(`http://localhost/api/community/messages/${post.id}/tags`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tags }),
          }),
          { params: Promise.resolve({ id: post.id }) } as any,
        )
      }

      // Writer-author can archive while writable.
      expect((await putTags("u_reader_f3", ["bug", "archived"])).status).toBe(200)

      // Demote author to read-only (perm_read): cannot edit tags or unarchive their own archived post.
      await queries.communityChannel.setChannelPermissionOverride(db, {
        channelId: forum.id,
        userId: "u_reader_f3",
        permission: "read",
        addedBy: "u_owner_f3",
        targetIsBot: false,
      })
      const deniedReadOnly = await putTags("u_reader_f3", ["bug"])
      expect(deniedReadOnly.status).toBe(403)
      expect(await deniedReadOnly.json()).toEqual({ error: "This channel is read-only" })

      // Non-author writer still gets 403 forbidden.
      const deniedOtherWriter = await putTags("u_writer_f3", ["bug"])
      expect(deniedOtherWriter.status).toBe(403)
      expect(await deniedOtherWriter.json()).toEqual({ error: "forbidden" })

      // Server owner/admin can still edit tags and unarchive the archived post.
      expect((await putTags("u_owner_f3", ["bug", "triaged", "archived"])).status).toBe(200)
      expect((await queries.communityMessageTag.listTagsForMessage(db, post.id)).sort()).toEqual(["archived", "bug", "triaged"])

      // Restore author to write: author can now unarchive their own archived post.
      await queries.communityChannel.clearChannelPermissionOverride(db, {
        channelId: forum.id,
        userId: "u_reader_f3",
        targetIsBot: false,
        resultingPermission: "write",
      })
      expect((await putTags("u_reader_f3", ["bug", "triaged"])).status).toBe(200)
      expect(
        (sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get("th_sr1_perm") as { archived: number }).archived,
      ).toBe(0)
    } finally {
      fixture.db = undefined
      fixture.actorId = "u_owner_f3"
      sqlite.close()
    }
  })
})
