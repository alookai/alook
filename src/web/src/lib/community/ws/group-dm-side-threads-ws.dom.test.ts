import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, WS_EVENTS, type CommunityWsEvent } from "@alook/shared"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { communityKeys } from "@/lib/query-keys"
import { dispatchCommunityWsEvents } from "./registry"
import type { CommunityWsDispatchContext } from "./handler-context"
import { pruneSidebarFollowingBots } from "@/lib/community/bots/bot-cache-lifecycle"
import {
  applyBotFollowUpdateToCache,
  type ChannelFollowingBot,
} from "@/hooks/community/use-channel-following-bots"

type SidebarFollowingBotsResponse = {
  channels: Record<string, Array<Omit<ChannelFollowingBot, "running"> & { running?: boolean }>>
}

function makeContext(
  owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>,
  viewerId = "viewer",
): CommunityWsDispatchContext {
  const runtime = getCommunityRuntime(owner.client)
  return {
    deliveryMode: "batch",
    queryClient: owner.client,
    communityStore: runtime.ui,
    wsStore: runtime.ws,
    sub: runtime.ui.get().subscription,
    viewerUserIdRef: { current: viewerId },
    contract: BUSINESS_SCHEMA_VERSION,
    matchesFocus: () => false,
  }
}

describe("group_dm side threads WS sync, parent->child revocation cascade, and following-bot symmetry", () => {
  it("projects child_create for group_dm side threads, observes scopes, and cascades parent group_dm leave revocation", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const runtime = getCommunityRuntime(owner.client)
    const context = makeContext(owner, "viewer")

    await owner.registry.collections.channels.utils.writeInsert({
      id: "gdm_1",
      serverId: null,
      categoryId: null,
      name: "Launch Crew",
      type: "group_dm",
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: "viewer",
      messageCount: 1,
      archived: false,
      muted: false,
      lastMessageAt: "2026-12-07T00:00:00.000Z",
      createdAt: "2026-12-07T00:00:00.000Z",
      tags: [],
      pending: false,
    })
    await owner.registry.collections.channelMemberships.utils.writeInsert([
      {
        id: channelMembershipKey("gdm_1", "viewer", "access"),
        channelId: "gdm_1",
        userId: "viewer",
        relation: "access",
        source: "explicit",
      },
      {
        id: channelMembershipKey("gdm_1", "peer_1", "access"),
        channelId: "gdm_1",
        userId: "peer_1",
        relation: "access",
        source: "added",
      },
    ])

    // 1. Live channel.child_create projects the group_dm side thread and observes its scope.
    const childCreate: CommunityWsEvent = {
      type: WS_EVENTS.CHILD_CHANNEL_CREATE,
      parentChannelId: "gdm_1",
      parentMessageId: "op_1",
      channel: {
        id: "th_gdm_1",
        serverId: null,
        categoryId: null,
        name: "Release notes",
        type: "thread",
        topic: "",
        position: 0,
        parentChannelId: "gdm_1",
        parentMessageId: "op_1",
        creatorId: "peer_1",
        messageCount: 0,
        archived: false,
        lastMessageAt: null,
        createdAt: "2026-12-07T00:01:00.000Z",
      },
    }
    await dispatchCommunityWsEvents([childCreate], context)

    expect(owner.registry.collections.channels.get("th_gdm_1")).toMatchObject({
      id: "th_gdm_1",
      serverId: null,
      type: "thread",
      parentChannelId: "gdm_1",
      parentMessageId: "op_1",
    })
    expect(runtime.ws.get().channelAccessScopes.get("th_gdm_1")).toMatchObject({
      serverId: null,
      parentChannelId: "gdm_1",
      revoked: false,
    })

    // Bug #2: live channel.child_create with parent.type === "dm" projects the child thread row into channels.
    await owner.registry.collections.channels.utils.writeInsert({
      id: "dm_1", serverId: null, categoryId: null, name: null, type: "dm", topic: "", position: 0,
      parentChannelId: null, parentMessageId: null, creatorId: null, messageCount: 0, archived: false,
      muted: false, lastMessageAt: null, createdAt: "2026-12-07T00:00:00.000Z", tags: [], pending: false,
    })
    await dispatchCommunityWsEvents([{
      type: WS_EVENTS.CHILD_CHANNEL_CREATE, parentChannelId: "dm_1", parentMessageId: "op_dm_1",
      channel: {
        id: "th_dm_1", serverId: null, categoryId: null, name: "New chat", type: "thread", topic: "",
        position: 0, parentChannelId: "dm_1", parentMessageId: "op_dm_1", creatorId: "peer_1",
        messageCount: 0, archived: false, lastMessageAt: null, createdAt: "2026-12-07T00:01:00.000Z",
      },
    }], context)
    expect(owner.registry.collections.channels.get("th_dm_1")).toMatchObject({
      id: "th_dm_1", serverId: null, type: "thread", parentChannelId: "dm_1", parentMessageId: "op_dm_1",
    })

    // Seed peer_1 as notify participant + bot follow on the side thread, and seed threads cache with serverId: null.
    await owner.registry.collections.channelMemberships.utils.writeInsert({
      id: channelMembershipKey("th_gdm_1", "peer_1", "notify"),
      channelId: "th_gdm_1",
      userId: "peer_1",
      relation: "notify",
      source: "spoke",
    })
    owner.client.setQueryData(communityKeys.threads("gdm_1"), {
      threads: [{ id: "th_gdm_1", openerMessageId: "op_1" }],
      serverId: null,
      parentType: "group_dm",
      parentChannelId: "gdm_1",
    })
    owner.client.setQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots(), {
      channels: {
        th_gdm_1: [{
          id: "peer_1",
          name: "PeerBot",
          discriminator: "0001",
          avatar: "",
          running: true,
          lastActivityAt: "2026-12-07T00:02:00.000Z",
        }],
      },
    })

    // 2. Non-viewer removal from parent group_dm cascades to child thread notify + following-bot caches.
    await dispatchCommunityWsEvents([{
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      channelId: "gdm_1",
      serverId: null,
      userId: "peer_1",
      relation: "access",
      present: false,
    }], context)

    expect(owner.registry.collections.channelMemberships.get(channelMembershipKey("th_gdm_1", "peer_1", "notify"))).toBeUndefined()
    expect(owner.client.getQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots())?.channels.th_gdm_1).toBeUndefined()

    // 3. Viewer removal from parent group_dm cascades revocation to child side thread!
    await dispatchCommunityWsEvents([{
      type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
      channelId: "gdm_1",
      serverId: null,
      userId: "viewer",
      relation: "access",
      present: false,
    }], context)

    expect(runtime.ws.actions.isChannelAccessRevoked("gdm_1", null)).toBe(true)
    expect(runtime.ws.actions.isChannelAccessRevoked("th_gdm_1", null, "gdm_1")).toBe(true)
    expect(owner.registry.collections.channels.get("th_gdm_1")).toBeUndefined()
  })

  it("keeps group_dm side-thread following bots symmetric across channel sync, WS updates, and removal", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await owner.registry.collections.channels.utils.writeInsert({
      id: "th_gdm_bot",
      serverId: null,
      categoryId: null,
      name: "Bot side thread",
      type: "thread",
      topic: "",
      position: 0,
      parentChannelId: "gdm_1",
      parentMessageId: "op_1",
      creatorId: "viewer",
      messageCount: 0,
      archived: false,
      muted: false,
      lastMessageAt: null,
      createdAt: "2026-12-07T00:00:00.000Z",
      tags: [],
      pending: false,
    })
    owner.client.setQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots(), { channels: {} })

    const bot = {
      id: "bot_1",
      name: "HelperBot",
      discriminator: "0042",
      avatar: "",
      lastActivityAt: "2026-12-07T00:05:00.000Z",
    }

    applyBotFollowUpdateToCache(owner.client, {
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      serverId: null,
      channelId: "th_gdm_bot",
      botId: "bot_1",
      state: "following",
      updatedAt: "2026-12-07T00:05:00.000Z",
      bot: { name: "HelperBot", discriminator: "0042", avatar: "" },
    })
    expect(owner.client.getQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots())?.channels.th_gdm_bot).toEqual([bot])

    applyBotFollowUpdateToCache(owner.client, {
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      serverId: null,
      channelId: "th_gdm_bot",
      botId: "bot_1",
      state: "unfollowed",
      updatedAt: "2026-12-07T00:06:00.000Z",
    })
    expect(owner.client.getQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots())?.channels.th_gdm_bot).toBeUndefined()

    owner.client.setQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots(), {
      channels: { th_gdm_bot: [bot] },
    })
    pruneSidebarFollowingBots(owner.client, { botId: "bot_1", serverId: null })
    expect(owner.client.getQueryData<SidebarFollowingBotsResponse>(communityKeys.dmFollowingBots())?.channels.th_gdm_bot).toBeUndefined()
  })
})
