import { NextRequest } from "next/server"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, queries } from "@alook/shared"
import { createMigratedDb } from "../../../../../../shared/test/helpers/migrated-db"
import { seedCategories, seedChannelMembers, seedChannels, seedMessages, seedServerMembers, seedServers, seedUsers } from "../../../../../../shared/test/helpers/community-fixtures"
import { resolveMessageTarget } from "@/lib/community/messages/message-door"
import { GET as metadata } from "../channels/[id]/route"
import { GET as messages } from "../channels/[id]/messages/route"

let fixture: ReturnType<typeof createMigratedDb>
const { policy } = vi.hoisted(() => ({
  policy: { resolve: async () => ({ context: { env: { DB: {} }, userId: "member", actor: { kind: "human", userId: "member" } } }) },
}))
vi.mock("@/lib/db", () => ({ getDb: () => fixture.db }))
vi.mock("@/lib/middleware/auth", () => ({ humanAuthPolicy: policy }))
vi.mock("@/lib/middleware/community-actor", () => ({ communityActorPolicy: () => policy }))

beforeEach(async () => {
  fixture = createMigratedDb()
  const { db } = fixture
  await seedUsers(db, [{ id: "owner" }, { id: "member" }])
  await seedServers(db, [{ id: "server" }])
  await seedServerMembers(db, [{ id: "membership", serverId: "server", userId: "member" }])
  await seedCategories(db, [{ id: "section", serverId: "server", creatorId: "owner", private: 1 }])
  await seedChannels(db, [{ id: "forum", serverId: "server", type: "forum", name: "Forum", categoryId: "section", creatorId: "owner" }])
  await seedMessages(db, [{ id: "opener", channelId: "forum", authorId: "owner", seq: 1, content: "Topic" }])
  await seedChannels(db, [{ id: "post", serverId: "server", type: "thread", name: "Topic", parentMessageId: "opener", parentChannelId: "forum" }])
  await seedMessages(db, [{ id: "reply", channelId: "post", authorId: "owner", seq: 1, content: "Existing reply" }])
  await seedChannelMembers(db, [
    { id: "visibility", channelId: "forum", userId: "member" },
    { id: "following", channelId: "post", userId: "member", relation: "notify" },
  ])
  await queries.communityMessageTag.addMessageTag(db, { channelId: "forum", messageId: "opener", threadId: "post", tag: "archived" })
})
afterEach(() => fixture.sqlite.close())

async function open(id = "post") {
  const url = "http://localhost/api/community/channels/" + id
  const headers = { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) }
  const route = { params: Promise.resolve({ id }) }
  const channel = await metadata(new NextRequest(url, { headers }), route)
  const entry = await messages(new NextRequest(url + "/messages?entry=1&window=tail", { headers }), route)
  return { channel, entry }
}

it.each([true, false])("inherits private forum access for history and replies, canSend=%s", async canSend => {
  const { db } = fixture
  if (!canSend) await seedChannelMembers(db, [{ id: "reader", channelId: "forum", userId: "member", relation: "perm_read" }])
  const { channel, entry } = await open()
  const decision = { channel: { id: "post", archived: true }, access: { canRead: true, canSend, canCreateDiscussion: false } }
  expect(channel.status).toBe(200)
  expect(await channel.json()).toMatchObject(decision)
  expect(entry.status).toBe(200)
  expect(await entry.json()).toMatchObject({
    ...decision, parent: { id: "forum", type: "forum" },
    opener: { id: "opener", thread: { id: "post", tags: ["archived"] } },
    messages: [{ id: "reply", content: "Existing reply" }],
  })
  expect((await resolveMessageTarget(db, "member", { id: "post" }, "human", "communicate")).ok).toBe(canSend)
})

it.each(["private", "none"] as const)("does not substitute child notifications for parent access after %s denial", async reason => {
  expect((await open()).entry.status).toBe(200)
  if (reason === "private") fixture.sqlite.prepare("DELETE FROM community_channel_member WHERE id = ?").run("visibility")
  else await seedChannelMembers(fixture.db, [{ id: "denial", channelId: "forum", userId: "member", relation: "perm_none" }])
  const { channel, entry } = await open()
  const expected = reason === "private" ? 403 : 404
  expect([channel.status, entry.status]).toEqual([expected, expected])
})

it.each(["channel", "side thread", "flag only", "archived parent", "wrong opener"] as const)("keeps the entry exclusion for %s", async reason => {
  const { db, sqlite } = fixture
  if (reason === "channel" || reason === "archived parent") await queries.communityChannel.updateChannel(db, "forum", { archived: 1 })
  if (reason === "side thread") sqlite.prepare("UPDATE community_channel SET type = 'text' WHERE id = ?").run("forum")
  if (reason === "flag only") await queries.communityMessageTag.removeMessageTag(db, { messageId: "opener", tag: "archived" })
  if (reason === "wrong opener") sqlite.prepare("UPDATE community_channel SET parent_message_id = ? WHERE id = ?").run("reply", "post")
  const { channel, entry } = await open(reason === "channel" ? "forum" : "post")
  expect(await channel.json()).toMatchObject({ channel: { archived: true }, access: { canRead: false, canSend: false } })
  expect(entry.status).toBe(403)
})
