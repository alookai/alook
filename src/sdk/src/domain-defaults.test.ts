import type { CommunityCategoryResource, CommunityConversationEntryRead, CommunityInvitesRead } from "@alook/shared"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { COMMUNITY_CONTRACT_HEADER } from "@alook/shared/community-contract"
import { describe, expect, expectTypeOf, it } from "vitest"
import { createAlookClient } from "./client"
import type {
  AlookCategoryRecord,
  AlookChannelCreateResult,
  AlookChannelRead,
  AlookChannelReadAdvance,
  AlookChannelRefResolution,
  AlookMessagesPage,
  AlookPostedMessage,
  AlookServerInviteRecord,
  AlookServerRecord,
} from "./index"

const wireHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }
const okJson = (body: unknown) => Response.json(body, { headers: wireHeaders })

const profileFixture = {
  id: "u1", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 1,
}
const channelFixture = {
  id: "c1", type: "text" as const, serverId: "s1", categoryId: null, name: "general",
  topic: "", parentChannelId: null, parentMessageId: null, creatorId: "u1",
  position: 0, archived: false, createdAt: "2026-12-26T00:00:00.000Z",
  lastMessageAt: null, messageCount: 1,
}
const messageFixture = {
  id: "m1", channelId: "c1", seq: 1, authorId: "u1",
  createdAt: "2026-12-26T00:00:00.000Z", type: "chat" as const,
  content: "hello", replyToId: null, clientNonce: null,
  attachments: [], embeds: [], reactions: [],
}
const serverRow: AlookServerRecord = {
  id: "s1", name: "Alook", discriminator: "0001", description: "", icon: null,
  official: false, ownerId: "u1", createdAt: "2026-12-26T00:00:00.000Z",
  invitePolicy: "everyone", privateChannelCreatePolicy: "everyone",
  defaultNotificationLevel: "all", theme: null,
}
const categoryResource: CommunityCategoryResource = {
  id: "cat1", serverId: "s1", name: "General", position: 0, private: false, creatorId: "u1",
}
const catRow: AlookCategoryRecord = {
  id: "cat1", serverId: "s1", name: "General", position: 0, private: 0, creatorId: "u1",
}
const inviteRow: AlookServerInviteRecord = {
  id: "inv1", serverId: "s1", createdBy: "u1", token: "tok1",
  maxUses: 5, uses: 0, expiresAt: null, createdAt: "2026-12-26T00:00:00.000Z",
}

describe("@alook/sdk default return generics match real wire & decoded payloads", () => {
  it("types and returns server create/update/category/invite/members payloads without <T>", async () => {
    const queue = [
      okJson({ server: serverRow }),
      okJson(serverRow),
      okJson({ category: categoryResource }),
      okJson(catRow),
      okJson({ invite: inviteRow }),
      okJson({ contractVersion: BUSINESS_SCHEMA_VERSION, serverId: "s1", invites: [], resources: {} }),
      okJson({ viewerId: "u1", serverId: "s1", members: [], hasMore: false, limit: 50, total: 0 }),
    ]
    const { servers } = createAlookClient({ token: "aac_test", fetch: async () => queue.shift()! })

    const created = await servers.create({ name: "Alook" })
    expectTypeOf(created).toEqualTypeOf<{ server: AlookServerRecord }>()
    expect(created.server.id).toBe("s1")
    const updated = await servers.update("s1", { name: "Alook" })
    expectTypeOf(updated).toEqualTypeOf<AlookServerRecord>()
    expect(updated.ownerId).toBe("u1")
    const category = await servers.createCategory("s1", { name: "General" })
    expectTypeOf(category).toEqualTypeOf<{ category: CommunityCategoryResource }>()
    expect(category.category.private).toBe(false)
    const updatedCategory = await servers.updateCategory("s1", "cat1", { name: "General" })
    expectTypeOf(updatedCategory).toEqualTypeOf<AlookCategoryRecord>()
    expect(updatedCategory.private).toBe(0)
    const invite = await servers.createInvite("s1", { maxUses: 5 })
    expectTypeOf(invite).toEqualTypeOf<{ invite: AlookServerInviteRecord }>()
    expect(invite.invite.token).toBe("tok1")
    const invites = await servers.listInvites("s1")
    expectTypeOf(invites).toEqualTypeOf<CommunityInvitesRead>()
    expect(invites.serverId).toBe("s1")
    const members = await servers.listMembers("s1")
    expect(members.serverId).toBe("s1")
    expect("total" in members ? members.total : -1).toBe(0)
  })

  it("decodes channels.get, channels.advanceRead, channels.create, and channels.resolveRef without <T>", async () => {
    const queue = [
      okJson({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "c1",
        channel: channelFixture,
        access: { channelId: "c1", canRead: true, canSend: true, canCreateDiscussion: true },
      }),
      okJson({ channel: channelFixture }),
      okJson({ contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", changed: true, targetSeq: 7, revision: 3 }),
      okJson({
        target: {
          server: { id: "s1", name: "Alook" },
          channel: { id: "c1", name: "general", parentChannelId: null },
        },
        resources: { servers: [], channels: [channelFixture] },
      }),
    ]
    const { channels } = createAlookClient({ token: "aac_test", fetch: async () => queue.shift()! })

    const read = await channels.get("c1")
    expectTypeOf(read).toEqualTypeOf<AlookChannelRead>()
    expect(read.accessDecision.canSend).toBe(true)
    const created = await channels.create({ type: "text", serverId: "s1", name: "general" })
    expectTypeOf(created).toEqualTypeOf<AlookChannelCreateResult>()
    expect("channel" in created && created.channel.id).toBe("c1")
    const adv = await channels.advanceRead("c1", "m1")
    expectTypeOf(adv).toEqualTypeOf<AlookChannelReadAdvance>()
    expect(adv).toEqual({ changed: true, targetSeq: 7, revision: 3 })
    const resolved = await channels.resolveRef("/Alook#0001/general")
    expectTypeOf(resolved).toEqualTypeOf<AlookChannelRefResolution>()
    expect(resolved.target.channel.id).toBe("c1")
  })

  it("decodes messages.list, messages.send, and messages.getBySeq without <T>", async () => {
    const queue = [
      okJson({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "c1",
        messages: [messageFixture],
        profiles: [profileFixture],
        page: { olderCursor: "cur_1", newerCursor: null, hasMoreOlder: true, hasMoreNewer: false, latestSeq: 1 },
        surfaceReceipt: { channelId: "c1", surfaceKind: "channel" },
      }),
      okJson({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        channelId: "c1",
        message: messageFixture,
        profiles: [profileFixture],
        deduped: false,
      }),
      okJson({ id: "m1" }),
    ]
    const { messages } = createAlookClient({ token: "aac_test", fetch: async () => queue.shift()! })

    const page = await messages.list("c1", { limit: 20 })
    expectTypeOf(page).toEqualTypeOf<AlookMessagesPage>()
    expect(page.olderCursor).toBe("cur_1")
    expect("page" in page).toBe(false)
    expect("contractVersion" in page).toBe(false)
    expectTypeOf(() => messages.list("c1", { entry: "1" })).returns
      .toEqualTypeOf<Promise<CommunityConversationEntryRead>>()

    const posted = await messages.send("c1", { content: "hello" })
    expectTypeOf(posted).toEqualTypeOf<AlookPostedMessage>()
    expect(posted.message.id).toBe("m1")
    expect("contractVersion" in posted).toBe(false)
    expect("channelId" in posted).toBe(false)

    const seq = await messages.getBySeq("c1", 1)
    expectTypeOf(seq).toEqualTypeOf<{ id: string }>()
    expect(seq).toEqual({ id: "m1" })
  })
})
