import type Sqlite from "better-sqlite3"
import type { drizzle } from "drizzle-orm/better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database } from "../../src/db"
import { user } from "../../src/db/schema"
import { communityChannel, communityChannelMember, communityCategory, communityMessage, communityServer, communityServerMember, communityFriendship } from "../../src/db/community-schema"
import { listOtherBotMarks, markMessage, unmarkMessage } from "../../src/db/queries/community/mark"
import { createMigratedDb } from "../helpers/migrated-db"

const createdAt = "2026-01-01T00:00:00.000Z"
describe("shared bot progress with real SQLite permissions", () => {
  let sqlite: Sqlite.Database
  let db: Database
  let seed: ReturnType<typeof drizzle>
  let queryParams: unknown[][]
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date(createdAt))
    queryParams = []
    ;({ sqlite, db } = createMigratedDb({ logQuery: (_query, params) => queryParams.push(params) }))
    seed = db as unknown as ReturnType<typeof drizzle>
    for (const id of ["human", "human2", "a", "b", "gone"]) {
      seed.insert(user).values({ id, name: id, email: `${id}@mark.test`, discriminator: "0001", isBot: !id.startsWith("human"), ownerUserId: id === "a" ? "human" : id === "b" ? "human2" : null, deletedAt: id === "gone" ? createdAt : null, createdAt, updatedAt: createdAt }).run()
    }
    seed.insert(communityServer).values({ id: "s", name: "test", discriminator: "0001", ownerId: "human", createdAt }).run()
    for (const userId of ["a", "b", "human", "human2", "gone"]) {
      seed
        .insert(communityServerMember)
        .values({
          serverId: "s",
          userId,
          role: "member",
          hideMyBots: false,
          allowBotInPrivateWithoutOwner: true,
          joinedAt: createdAt,
        })
        .run()
    }
    seed.insert(communityCategory).values({ id: "private", serverId: "s", name: "private", private: 1 }).run()
    for (const id of ["public", "private"]) seed.insert(communityChannel).values({ id, name: id, type: "text", serverId: "s", categoryId: id === "private" ? "private" : null, createdAt }).run()
    seed.insert(communityChannel).values({ id: "thread", type: "thread", serverId: "s", parentChannelId: "private", createdAt }).run()
    seed.insert(communityChannel).values({ id: "dm", type: "dm", createdAt }).run()
    for (const channelId of ["private", "dm"]) {
      for (const userId of ["a", "b"]) {
        seed
          .insert(communityChannelMember)
          .values({ channelId, userId, relation: "access", addedAt: createdAt })
          .run()
      }
    }
    for (const channelId of ["public", "private", "thread", "dm"]) seed.insert(communityMessage).values({ id: channelId, channelId, authorId: "human", seq: 1, content: "task", createdAt }).run()
    queryParams = []
  })
  afterEach(() => { sqlite?.close(); vi.useRealTimers() })
  const entry = { handle: "@b#0001", note: "QA", blocked: false, updatedAt: createdAt }
  async function mark(userId: string, messageId: string, note: string | null = "QA") {
    return markMessage(db, { userId, messageId, channelId: messageId, note })
  }
  it("shares existing notes, excludes self/humans/deleted bots, and needs no own mark", async () => {
    for (const id of ["a", "b", "human", "gone"]) await mark(id, "public")
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([entry])
    expect(Object.keys((await listOtherBotMarks(db, "a", ["public"])).get("public")![0]).sort()).toEqual(["blocked", "handle", "note", "updatedAt"])
    await unmarkMessage(db, { userId: "a", messageId: "public" })
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([entry])
    await mark("b", "public", null)
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([{ ...entry, note: null }])

    // #9114: blocked otherBotMarks expose blocked:true and resolved active blockedBy @handles (filtering deleted users)
    await markMessage(db, { userId: "b", messageId: "public", channelId: "public", note: "Need review", blocked: true, following: false, blockedBy: ["human", "gone", "human2"] })
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([
      { handle: "@b#0001", note: "Need review", blocked: true, blockedBy: ["@human#0001", "@human2#0001"], updatedAt: createdAt },
    ])
    // Clearing blocked clears blockedBy; hold exposes hold:true and resolved active holdBy @handles (filtering deleted users)
    await markMessage(db, { userId: "b", messageId: "public", channelId: "public", blocked: false, following: false, blockedBy: null, hold: true, holdBy: ["human", "gone", "human2"] })
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([
      { handle: "@b#0001", note: "Need review", blocked: false, hold: true, holdBy: ["@human#0001", "@human2#0001"], updatedAt: createdAt },
    ])
    // Clearing hold clears holdBy
    await markMessage(db, { userId: "b", messageId: "public", channelId: "public", hold: false, holdBy: null, following: true })
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([
      { handle: "@b#0001", note: "Need review", blocked: false, updatedAt: createdAt },
    ])
  })
  it("keeps independent concurrent marks; update and removal never change the other bot", async () => {
    await Promise.all([mark("a", "public", "implementation"), mark("b", "public")])
    expect(await mark("a", "public", "implementation")).toBeNull()
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([entry])
    await unmarkMessage(db, { userId: "a", messageId: "public" })
    expect((await listOtherBotMarks(db, "a", ["public"])).get("public")).toEqual([entry])
  })
  it("inherits private parent access without thread notification membership", async () => {
    await mark("b", "thread")
    expect((await listOtherBotMarks(db, "a", ["thread"])).get("thread")).toEqual([entry])
    sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id='private' AND user_id='a'").run()
    expect(await listOtherBotMarks(db, "a", ["thread"])).toEqual(new Map())
  })
  it("excludes private marks after the marker loses access, even though its row remains", async () => {
    await mark("b", "private")
    sqlite.prepare("DELETE FROM community_channel_member WHERE channel_id='private' AND user_id='b'").run()
    expect(await listOtherBotMarks(db, "a", ["private"])).toEqual(new Map())
    expect(sqlite.prepare("SELECT count(*) AS n FROM community_message_mark").get()).toEqual({ n: 1 })
  })
  it.each(["a", "b"])("hides public marks when %s leaves the server", async userId => {
    await mark("b", "public")
    sqlite.prepare("DELETE FROM community_server_member WHERE user_id=?").run(userId)
    expect(await listOtherBotMarks(db, "a", ["public"])).toEqual(new Map())
  })
  it("isolates DMs and hides blocked conversations in either direction", async () => {
    seed.insert(communityFriendship).values({ requesterId: "a", addresseeId: "b", status: "accepted", createdAt, updatedAt: createdAt }).run()
    await mark("b", "dm")
    expect((await listOtherBotMarks(db, "a", ["dm"])).get("dm")).toEqual([entry])
    expect(await listOtherBotMarks(db, "human", ["dm"])).toEqual(new Map())
    sqlite.prepare("DELETE FROM community_friendship").run()
    for (const [requesterId, addresseeId] of [["a", "b"], ["b", "a"]]) {
      seed.insert(communityFriendship).values({ requesterId, addresseeId, status: "blocked", createdAt, updatedAt: createdAt }).run()
      expect(await listOtherBotMarks(db, "a", ["dm"])).toEqual(new Map())
      sqlite.prepare("DELETE FROM community_friendship").run()
    }
  })
  it("Cecilia R4 P1-1: hides unrelated bot marks in Group DMs and Group DM side threads unless same owner, bot owner, or accepted friend", async () => {
    seed.insert(user).values({ id: "b2", name: "b2", email: "b2@mark.test", discriminator: "0001", isBot: true, ownerUserId: "human2", createdAt, updatedAt: createdAt }).run()
    seed.insert(communityChannel).values({ id: "gdm", name: "Squad", type: "group_dm", creatorId: "human", createdAt }).run()
    seed.insert(communityChannel).values({ id: "gdm_thread", name: "Side", type: "thread", parentChannelId: "gdm", creatorId: "human", createdAt }).run()
    for (const userId of ["human", "human2", "a", "b", "b2"]) {
      seed
        .insert(communityChannelMember)
        .values({ channelId: "gdm", userId, relation: "access", addedAt: createdAt })
        .run()
    }
    seed.insert(communityMessage).values({ id: "gdm_msg", channelId: "gdm", authorId: "human", seq: 1, content: "hi", createdAt }).run()
    seed.insert(communityMessage).values({ id: "gdm_th_msg", channelId: "gdm_thread", authorId: "human", seq: 1, content: "side", createdAt }).run()
    await markMessage(db, { userId: "b", messageId: "gdm_msg", channelId: "gdm", note: "secret-gdm", blocked: true, blockedBy: ["human"] })
    await markMessage(db, { userId: "b", messageId: "gdm_th_msg", channelId: "gdm_thread", note: "secret-thread" })

    // Unrelated non-friend bot `a` and non-friend human `human` MUST NOT see `b`'s marks (nor blocked/blockedBy)!
    expect(await listOtherBotMarks(db, "a", ["gdm_msg", "gdm_th_msg"])).toEqual(new Map())
    expect(await listOtherBotMarks(db, "human", ["gdm_msg", "gdm_th_msg"])).toEqual(new Map())
    // Bot's own owner (`human2`) and same-owner sibling bot (`b2`) DO see `b`'s marks + blockedBy!
    expect((await listOtherBotMarks(db, "human2", ["gdm_msg", "gdm_th_msg"])).get("gdm_msg")?.[0]).toMatchObject({
      note: "secret-gdm",
      blocked: true,
      blockedBy: ["@human#0001"],
    })
    expect((await listOtherBotMarks(db, "b2", ["gdm_msg", "gdm_th_msg"])).get("gdm_th_msg")?.[0]?.note).toBe("secret-thread")
    // After accepted friendship, `a` sees `b`'s marks!
    seed.insert(communityFriendship).values({ requesterId: "a", addresseeId: "b", status: "accepted", createdAt, updatedAt: createdAt }).run()
    expect((await listOtherBotMarks(db, "a", ["gdm_msg", "gdm_th_msg"])).get("gdm_msg")?.[0]?.note).toBe("secret-gdm")
    expect((await listOtherBotMarks(db, "a", ["gdm_msg", "gdm_th_msg"])).get("gdm_th_msg")?.[0]?.note).toBe("secret-thread")
  })
  it("batches all messages under D1's bind limit without duplicate peers", async () => {
    const ids = []
    for (let i = 0; i < 180; i++) {
      const id = `message-${i}`
      ids.push(id)
      seed.insert(communityMessage).values({ id, channelId: "public", authorId: "human", seq: i + 2, content: "task", createdAt }).run()
      await markMessage(db, { userId: "b", messageId: id, channelId: "public", note: id })
    }
    queryParams = []
    const marks = await listOtherBotMarks(db, "a", [...ids, ids[0]])
    expect(marks.size).toBe(180)
    expect(queryParams.length).toBe(3)
    expect(queryParams.every(params => params.length <= 100)).toBe(true)
    expect(marks.get(ids[0])).toEqual([{ ...entry, note: ids[0] }])
  })
  it("returns an empty map without querying and installs a message-first index", async () => {
    expect(await listOtherBotMarks(db, "a", [])).toEqual(new Map())
    expect(queryParams).toHaveLength(0)
    expect(sqlite.prepare("PRAGMA index_info(idx_mark_message_user)").all()).toMatchObject([{ name: "message_id" }, { name: "user_id" }])
  })
})
