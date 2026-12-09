import { messageProfilesFixture } from "@/test/community-resource-fixtures"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { channelResourceFixture, messageResourceFixture, currentCommunityEventFixture } from "@/test/community-resource-fixtures"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { conversationEntryFixture, conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import type { MessageWindowData } from "@/lib/community/messages/message-window"
import { canonicalMessage } from "../../../test/community-ws/test-harness"
import { readCurrentCommunityChannelMeta } from "@/stores/community/runtime"
import { act } from "@/test/react-dom-harness"
import { seedCanonicalFocusedChannel } from "../../../test/community-ws/test-harness"
import { getCapturedRuntime, seedCanonicalStream, mountCanonicalHook } from "../../../test/community-ws/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryObserver } from "@tanstack/react-query"
import { ApiError } from "@/lib/errors"
import { channelMetadataOptions, isChannelMetadataTokenCurrent } from "@/lib/community/channels/channel-metadata"
import type { CommunityMemberJoin, CommunityMemberLeave, CommunityMemberUpdate } from "@alook/shared"
import { deriveCommunityDeliveryOperationId, encodeCommunityBrowserEventBatch, prepareCommunityDeliveryEvents } from "@alook/shared"
import { getMessageStreamState } from "@/test/community-query-owner"
import type { PresenceResponse } from "@/hooks/community/use-server-panels"
import { communityKeys } from "@/lib/query-keys"
import {
  getCanonicalCommunityChannels,
  patchCanonicalCommunityChannel,
  setCanonicalCommunityChannelMember,
} from "@/lib/community-db/sync"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import { useServerMembers } from "@/hooks/community/use-server-members"
import {
  capturedOnMessage,
  capturedQueryClient,
  hasCanonicalChannel,
  hasCanonicalChannelAccess,
  hasCanonicalChannelNotify,
  cleanupCommunityWsHarness,
  forumSidebarFixture,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
  seedCanonicalForumSidebar,
  seedCanonicalThread,
} from "../../../test/community-ws/test-harness"

const entryKey = (serverId: string | null, channelId: string) => channelMetadataOptions(capturedQueryClient, serverId, channelId).queryKey

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

describe("useCommunityWs — member events", () => {
  it("clears the active private route immediately when the viewer leaves the server", async () => {
    await mountHook({ viewerUserId: "u_me" })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "private_child", serverId: "srv_1", seq: 1 })
    const { useCommunityStore } = await import("@/stores/community")
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_1")
    getCapturedRuntime().ui.actions.setCurrentChannelId("private_child")
    await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "private_parent",
    })
    capturedQueryClient.setQueryData(communityKeys.server("srv_1"), {
      id: "srv_1",
      categories: [],
    })
    capturedQueryClient.setQueryData(communityKeys.reactionDetails("message_1"), {
      messageId: "message_1",
      scope: { kind: "server", serverId: "srv_1", channelId: "channel_1" },
      actors: [],
    })
    capturedQueryClient.setQueryData(communityKeys.reactionDetails("message_2"), {
      messageId: "message_2",
      scope: { kind: "server", serverId: "srv_2", channelId: "channel_2" },
      actors: [],
    })

    seedCanonicalStream(
      { kind: "channel", id: "stream-only-child", serverId: "srv_1" },
      { type: "wsMessage", message: {
        id: "stream-only-message", seq: 1, authorId: "author", authorName: "Author",
        authorAvatar: "", authorAvatarVersion: 0, content: "private", type: "chat",
        createdAt: "2026-09-05T00:00:00.000Z",
      } },
    )

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "u_me",
    } satisfies CommunityMemberLeave))

    expect(getCapturedRuntime().ui.get()).toMatchObject({
      currentServerId: null,
      currentChannelId: null,
    })
    expect(capturedQueryClient.getQueryState(communityKeys.server("srv_1"))).toBeUndefined()
    expect(capturedQueryClient.getQueryState(communityKeys.reactionDetails("message_1"))).toBeUndefined()
    expect(capturedQueryClient.getQueryState(communityKeys.reactionDetails("message_2"))).toBeDefined()
    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("private_child")?.ordinaryUnread)).toBe(false)
    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("private_child")?.ordinaryUnread)).toBe(false)
  })

  it("evicts an unresolved reaction-details request when the viewer leaves", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const key = communityKeys.reactionDetails("pending_message")
    void capturedQueryClient.query({
      queryKey: key,
      queryFn: () => new Promise(() => undefined),
    }).catch(() => undefined)
    expect(capturedQueryClient.getQueryState(key)).toBeDefined()

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "u_me",
    } satisfies CommunityMemberLeave))

    expect(capturedQueryClient.getQueryState(key)).toBeUndefined()
  })

  it("invalidates matching reactor identities when another member leaves", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const matching = communityKeys.reactionDetails("message_1")
    const other = communityKeys.reactionDetails("message_2")
    capturedQueryClient.setQueryData(matching, {
      messageId: "message_1",
      scope: { kind: "server", serverId: "srv_1", channelId: "channel_1" },
      actors: [],
    })
    capturedQueryClient.setQueryData(other, {
      messageId: "message_2",
      scope: { kind: "server", serverId: "srv_2", channelId: "channel_2" },
      actors: [],
    })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "u_other",
    } satisfies CommunityMemberLeave))
    expect(capturedQueryClient.getQueryState(matching)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(other)?.isInvalidated).toBe(false)
  })

  it("invalidates an unresolved active reaction-details request on member leave", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const key = communityKeys.reactionDetails("pending_message")
    const queryFn = vi.fn(() => new Promise<never>(() => undefined))
    const observer = new QueryObserver(capturedQueryClient, {
      queryKey: key,
      queryFn,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    expect(queryFn).toHaveBeenCalledOnce()

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "u_other",
    } satisfies CommunityMemberLeave))

    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
    expect(capturedQueryClient.getQueryState(key)?.data).toBeUndefined()
    unsubscribe()
  })

  it.each([false, true])("keeps member window boundaries and totals with tail hasMore=%s", async (tailHasMore) => {
    await mountHook()
    const join = (id: string): CommunityMemberJoin => ({ type: "community:member.join", serverId: "srv_1", member: { id: `mem_${id}`, userId: id, name: id, discriminator: "0001", avatar: null, avatarVersion: 0, role: "member", joinedAt: "2026-07-03T00:00:00.000Z" } })
    for (const id of tailHasMore ? ["a", "b", "g"] : ["a", "b"]) await capturedOnMessage!(currentCommunityEventFixture(join(id)))
    if (tailHasMore) expect([...getCommunityDbRegistry(capturedQueryClient)!.collections.serverMemberships.values()].some(row => row.serverId === "srv_1" && row.userId === "g")).toBe(true)
    const key = communityKeys.members("srv_1")
    const total = tailHasMore ? 3 : 2
    capturedQueryClient.setQueryData(key, { pages: [
      { members: [{ id: "mem_a", userId: "a" }], hasMore: true, cursor: "next", limit: 50, total, liveRevision: 0 },
      { members: [{ id: "mem_b", userId: "b" }], hasMore: tailHasMore, ...(tailHasMore ? { cursor: "unloaded" } : {}), limit: 50, total, liveRevision: 0 },
    ], pageParams: [null, "next"] })
    const otherKey = communityKeys.members("srv_2")
    const other = { pages: [{ members: [], hasMore: false, limit: 50, total: 0, liveRevision: 0 }], pageParams: [null] }
    capturedQueryClient.setQueryData(otherKey, other)
    const members = await mountCanonicalHook(() => useServerMembers("srv_1"))
    const read = () => capturedQueryClient.getQueryData<import("@/hooks/community/use-server-members").MembersWindowCache>(key)!
    await capturedOnMessage!(currentCommunityEventFixture(join("c")))
    expect(read().pages.map(page => page.total)).toEqual([total + 1, total + 1])
    expect(read().pages.map(page => page.members.map(member => member.userId))).toEqual(tailHasMore ? [["a"], ["b"]] : [["a"], ["b", "c"]])
    const beforeDuplicate = read()
    await capturedOnMessage!(currentCommunityEventFixture(join("a")))
    expect(read()).toBe(beforeDuplicate)
    if (tailHasMore) {
      await capturedOnMessage!(currentCommunityEventFixture({ type: "community:member.leave", serverId: "srv_1", userId: "g" }))
      expect(read().pages.map(page => page.total)).toEqual([3, 3])
      expect(read().pages.flatMap(page => page.members.map(member => member.userId))).toEqual(["a", "b"])
      expect([...getCommunityDbRegistry(capturedQueryClient)!.collections.serverMemberships.values()].some(row => row.serverId === "srv_1" && row.userId === "g")).toBe(false)
      await vi.waitFor(() => expect(members.result.current.total).toBe(3))
    }
    expect(capturedQueryClient.getQueryData(otherKey)).toBe(other)
  })

  it("patches the members cache with a join event", async () => {
    await mountHook()
    capturedQueryClient.setQueryData(communityKeys.members("srv_1"), {
      pages: [{ members: [], hasMore: false, limit: 50, total: 0 }],
      pageParams: [null],
    })
    const members = await mountCanonicalHook(() => useServerMembers("srv_1"))
    const event: CommunityMemberJoin = {
      type: "community:member.join",
      serverId: "srv_1",
      member: { avatar: null,
        id: "mem_1",
        userId: "u_1",
        name: "n",
        discriminator: "0000",
        avatarVersion: 0,
        role: "member",
        joinedAt: "2026-07-03T00:00:00.000Z",
      },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    const cache = capturedQueryClient.getQueryData<{
      pages: { members: { userId: string }[]; total: number }[]
    }>(communityKeys.members("srv_1"))
    expect(cache?.pages[0].members.map((m) => m.userId)).toEqual(["u_1"])
    expect(cache?.pages[0].total).toBe(1)
    expect(cache?.pages[0].members[0]).toEqual({ id: "mem_1", userId: "u_1" })
    await vi.waitFor(() => expect(members.result.current.members[0]).toMatchObject({
      userId: "u_1",
      name: "n",
      discriminator: "0000",
      avatarVersion: 0,
      sub: "",
    }))
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    expect(getCapturedRuntime().ws.get()).not.toHaveProperty("profilesByUserId")
  })

  it("seeds the joined member's presence directly without refetching the server presence snapshot", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const affectedKey = communityKeys.presence("srv_1")
    const otherKey = communityKeys.presence("srv_2")
    const affectedQuery = vi.fn(async (): Promise<PresenceResponse> => ({ online: [] }))
    const otherQuery = vi.fn(async (): Promise<PresenceResponse> => ({
      online: ["u_other"],
    }))

    await capturedQueryClient.query({ queryKey: affectedKey, queryFn: affectedQuery })
    await capturedQueryClient.query({ queryKey: otherKey, queryFn: otherQuery })
    const observer = new QueryObserver(capturedQueryClient, {
      queryKey: affectedKey,
      queryFn: affectedQuery,
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.join",
      serverId: "srv_1",
      online: true,
      member: { avatar: null,
        id: "mem_online",
        userId: "u_online",
        name: "Online member",
        discriminator: "0001",
        avatarVersion: 0,
        role: "member",
        joinedAt: "2026-08-17T00:00:00.000Z",
      },
    } satisfies CommunityMemberJoin))

    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: affectedKey }),
    )
    expect(invalidateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: otherKey }),
    )
    expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_online")).toBe("online")

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.join",
      serverId: "srv_1",
      online: false,
      member: { avatar: null,
        id: "mem_offline",
        userId: "u_offline",
        name: "Offline member",
        discriminator: "0002",
        avatarVersion: 0,
        role: "member",
        joinedAt: "2026-08-17T00:01:00.000Z",
      },
    } satisfies CommunityMemberJoin))

    expect(getCapturedRuntime().ws.get().presenceByUserId.get("u_offline")).toBe("offline")
    expect(affectedQuery).toHaveBeenCalledTimes(1)
    expect(otherQuery).toHaveBeenCalledTimes(1)
    unsubscribe()
  })

  it("refreshes rail and server detail only when the joining member is the viewer", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const event = {
      type: "community:member.join",
      serverId: "srv_new",
      member: { avatar: null,
        id: "mem_me",
        userId: "u_me",
        name: "Me",
        discriminator: "0001",
        avatarVersion: 0,
        role: "member",
        joinedAt: "2026-08-14T00:00:00.000Z",
      },
    } satisfies CommunityMemberJoin

    capturedOnMessage!(currentCommunityEventFixture(event))

    expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.servers(), exact: true })
    expect(spy).toHaveBeenCalledWith({ queryKey: communityKeys.server("srv_new"), exact: true })

    spy.mockClear()
    capturedOnMessage!(currentCommunityEventFixture({
      ...event,
      member: { avatar: null, ...event.member, id: "mem_peer", userId: "u_peer" },
    }))
    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.servers(), exact: true })
  })

  it("projects WS membership changes into the server-scoped member window", async () => {
    await mountHook()
    const server = (id: string) => {
      capturedOnMessage!(currentCommunityEventFixture({ type: "community:member.join", serverId: id, member: { avatar: null, id: `${id}-gone`, userId: "u_gone", name: "Gone", discriminator: "0001", avatarVersion: 0, role: "member", joinedAt: "2026-07-03T00:00:00.000Z" } }))
      capturedOnMessage!(currentCommunityEventFixture({ type: "community:member.join", serverId: id, member: { avatar: null, id: `${id}-remaining`, userId: "u_remaining", name: "Remaining", discriminator: "0002", avatarVersion: 0, role: "member", joinedAt: "2026-07-03T00:00:00.000Z" } }))
      const key = [...communityKeys.members(id), "search", "g"]
      capturedQueryClient.setQueryData(key, { pages: [{ members: [{ id: `${id}-gone`, userId: "u_gone" }, { id: `${id}-remaining`, userId: "u_remaining" }], hasMore: false, limit: 50 }], pageParams: [null] })
      return key
    }
    const current = server("srv_1"), other = server("srv_2")
    const otherBefore = capturedQueryClient.getQueryData(other)

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "u_gone",
    } satisfies CommunityMemberLeave))
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.update",
      serverId: "srv_1",
      memberId: "srv_1-remaining",
      changes: { role: "admin" },
    } satisfies CommunityMemberUpdate))
    expect(capturedQueryClient.getQueryData<{ pages: Array<{ members: Array<{ userId: string }> }> }>(current)?.pages[0]?.members.map((member) => member.userId)).toEqual(["u_remaining"])
    expect(capturedQueryClient.getQueryData(other)).toBe(otherBefore)
    const registry = (await import("../../../test/community-ws/test-harness")).canonicalRegistry!
    expect([...registry.collections.serverMemberships.values()].find((row) => row.serverId === "srv_1" && row.userId === "u_remaining")?.role).toBe("admin")
    expect([...registry.collections.serverMemberships.values()].find((row) => row.serverId === "srv_2" && row.userId === "u_remaining")?.role).toBe("member")
  })

  it("keeps message snapshots raw when member.update carries a rename", async () => {
    await mountHook()
    seedCanonicalStream(
      { kind: "dm", id: "dm_overlay" },
      {
        type: "wsMessage",
        message: {
          id: "m_overlay",
          seq: 9,
          type: "chat",
          authorId: "u_renamed",
          authorName: "OldName",
          content: "overlay only",
        },
      },
    )

    capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_1"), {
      pages: [{
        messages: [
          { id: "m_1", authorId: "u_renamed", authorName: "OldName", content: "hi" },
          { id: "m_2", authorId: "u_other", authorName: "Someone Else", content: "yo" },
        ],
        hasMore: false,
      }],
      pageParams: [null],
    })
    capturedQueryClient.setQueryData(communityKeys.dmMessages("dm_1"), {
      pages: [{
        messages: [
          { id: "m_3", authorId: "u_renamed", authorName: "OldName", content: "sup" },
        ],
        hasMore: false,
      }],
      pageParams: [null],
    })

    const event: CommunityMemberUpdate = {
      type: "community:member.update",
      serverId: "srv_1",
      memberId: "mem_1",
      userId: "u_renamed",
      changes: { nickname: "NewName" },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

    const channelCache = capturedQueryClient.getQueryData<{
      pages: { messages: { id: string; authorName: string }[] }[]
    }>(communityKeys.channelMessages("ch_1"))
    expect(channelCache?.pages[0].messages).toEqual([
      { id: "m_1", authorId: "u_renamed", authorName: "OldName", content: "hi" },
      { id: "m_2", authorId: "u_other", authorName: "Someone Else", content: "yo" },
    ])

    const dmCache = capturedQueryClient.getQueryData<{
      pages: { messages: { id: string; authorName: string }[] }[]
    }>(communityKeys.dmMessages("dm_1"))
    expect(dmCache?.pages[0].messages).toEqual([
      { id: "m_3", authorId: "u_renamed", authorName: "OldName", content: "sup" },
    ])
    expect(getMessageStreamState(capturedQueryClient, { kind: "dm", id: "dm_overlay" }).liveIds).toContain("m_overlay")
    expect(
      canonicalMessage("m_overlay")?.authorName,
    ).toBe("OldName")
  })

  it("a role-only member.update (no userId/nickname) does not touch any message cache", async () => {
    await mountHook()
    capturedQueryClient.setQueryData(communityKeys.channelMessages("ch_1"), {
      pages: [{
        messages: [{ id: "m_1", authorId: "u_1", authorName: "Name", content: "hi" }],
        hasMore: false,
      }],
      pageParams: [null],
    })

    const event: CommunityMemberUpdate = {
      type: "community:member.update",
      serverId: "srv_1",
      memberId: "mem_1",
      changes: { role: "admin" },
    }
    capturedOnMessage!(currentCommunityEventFixture(event))

    const cache = capturedQueryClient.getQueryData<{
      pages: { messages: { id: string; authorName: string }[] }[]
    }>(communityKeys.channelMessages("ch_1"))
    expect(cache?.pages[0].messages).toEqual([
      { id: "m_1", authorId: "u_1", authorName: "Name", content: "hi" },
    ])
  })
})
describe("useCommunityWs — channel.member_add/remove → invalidate rosters", () => {
  it("retires notification arrivals on participant removal without retiring access", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    await seedCanonicalThread("srv_1", "private_parent", "forum", "private")

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "private", serverId: "srv_1", seq: 1 })
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", relation: "notify", present: false, serverId: "srv_1", channelId: "private", userId: "u_me" }))
    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("private")?.ordinaryUnread)).toBe(false)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("private")).toBe(false)
    seedCommunityAttentionScope(capturedQueryClient, { channelId: "private", serverId: "srv_1", seq: 2 })
    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("private")?.ordinaryUnread)).toBe(true)
  })


  it("member_add invalidates channelMembers AND threadParticipants for a child thread", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedOnMessage!(currentCommunityEventFixture({ relation: "notify", present: true,
      type: "community:channel.membership.change",
      serverId: "srv_1",
      channelId: "ch_1",
      userId: "u_new",
    }))
    const invalidated = (key: unknown) =>
      spy.mock.calls.some((c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(key))
    await vi.waitFor(() => expect(invalidated(communityKeys.channelMembers("ch_1", "notify"))).toBe(true))
    expect(invalidated(communityKeys.threadParticipants("ch_1"))).toBe(true)
  })

  it("member_remove invalidates threadParticipants too", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedOnMessage!(currentCommunityEventFixture({ relation: "notify", present: false,
      type: "community:channel.membership.change",
      serverId: "srv_1",
      channelId: "ch_1",
      userId: "u_gone",
    }))
    expect(
      spy.mock.calls.some(
        (c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(communityKeys.threadParticipants("ch_1")),
      ),
    ).toBe(true)
  })

  it("does not evict channel scope when another user is removed", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const serverKey = communityKeys.server("srv_1")
    const messagesKey = communityKeys.channelMessages("ch_1")
    const pinsKey = communityKeys.pins("ch_1")
    const threadsKey = communityKeys.threads("ch_1")
    capturedQueryClient.setQueryData(messagesKey, { pages: [], pageParams: [] })
    capturedQueryClient.setQueryData(pinsKey, { pins: [] })
    capturedQueryClient.setQueryData(threadsKey, { threads: [] })
    capturedQueryClient.setQueryData(serverKey, {
      id: "srv_1",
      categories: [{ id: "cat_1", channels: [{ id: "ch_1", type: "text" }] }],
    })

    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: false,
      type: "community:channel.membership.change",
      serverId: "srv_1",
      channelId: "ch_1",
      userId: "u_other",
    }))

    expect(capturedQueryClient.getQueryState(messagesKey)).toBeDefined()
    expect(capturedQueryClient.getQueryState(pinsKey)).toBeDefined()
    expect(capturedQueryClient.getQueryState(threadsKey)).toBeDefined()
    expect(capturedQueryClient.getQueryData<{
      categories: { channels: { id: string }[] }[]
    }>(serverKey)?.categories[0].channels).toEqual([{ id: "ch_1", type: "text" }])
  })

  it("removes a private channel from the viewer's server tree on access loss", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const serverKey = communityKeys.server("srv_1")
    await seedCanonicalThread("srv_1", "ch_1", "text", "private-child")
    capturedQueryClient.setQueryData(serverKey, {
      id: "srv_1",
      categories: [{ id: "cat_1", channels: [{ id: "ch_1", type: "text" }] }],
    })
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: false,
      type: "community:channel.membership.change",
      serverId: "srv_1",
      channelId: "ch_1",
      userId: "u_me",
    }))

    expect(hasCanonicalChannel("ch_1")).toBe(false)
  })

  it.each(["forum", "text"] as const)("adds/removes the viewer's participating child below a %s parent", async (parentType) => {
    await mountHook({ viewerUserId: "u_me" })
    const { useCommunityStore } = await import("@/stores/community")
    const key = communityKeys.forumSidebarThreads("srv_1")
    await act(async () => { await seedCanonicalForumSidebar("srv_1", ["post_1", "post_2"]) })
    await act(async () => {
      patchCanonicalCommunityChannel(capturedQueryClient, "forum_1", row => ({ ...row, type: parentType }))
      seedCommunityAttentionScope(capturedQueryClient, { channelId: "post_1", serverId: "srv_1", parentChannelId: "forum_1", seq: 1 })
    })
    await act(async () => { getCapturedRuntime().ui.actions.setCurrentChannelId("post_1") })
    await act(async () => { await seedCanonicalFocusedChannel({
      name: "Private forum title",
      parentChannelId: "forum_1",
      parentMessageId: "opener-post_1",
    }) })

    const { useCommunityWsStore } = await import("@/stores/community/ws")
    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.membership.change", relation: "notify", present: false,
      serverId: "srv_1",
      channelId: "post_1",
      userId: "u_me",
    })) })
    expect(hasCanonicalChannelAccess("post_1", "u_me")).toBe(true)
    expect(hasCanonicalChannelNotify("post_1", "u_me")).toBe(false)
    expect(getCanonicalCommunityChannels(capturedQueryClient)
      .find(({ id }) => id === "post_1")).not.toHaveProperty("unread")
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)?.name).toBe("Private forum title")

    await act(async () => { capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.membership.change", relation: "notify", present: true,
      serverId: "srv_1",
      channelId: "post_2",
      userId: "u_me",
    })) })
    expect(hasCanonicalChannelAccess("post_2", "u_me")).toBe(true)
    expect(hasCanonicalChannelNotify("post_2", "u_me")).toBe(true)
  })

  it("refreshes the shared text-thread sidebar without evicting other resources", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const { useCommunityStore } = await import("@/stores/community")
    const baseKey = communityKeys.forumSidebarThreads("srv_1")
    const retainedKey = communityKeys.forumSidebarRetained("srv_1", "forum_post")
    const metaKey = entryKey("srv_1", "text_thread")
    await seedCanonicalThread("srv_1", "text_parent", "text", "text_thread")
    capturedQueryClient.setQueryData(communityKeys.server("srv_1"), {
      id: "srv_1",
      categories: [{
        id: "cat_1",
        channels: [{ id: "text_parent", type: "text" }],
      }],
    })
    capturedQueryClient.setQueryData(baseKey, forumSidebarFixture())
    capturedQueryClient.setQueryData(retainedKey, { id: "forum_post" })
    const before = {
      base: capturedQueryClient.getQueryData(baseKey),
      retained: capturedQueryClient.getQueryData(retainedKey),
      meta: capturedQueryClient.getQueryData(metaKey),
    }

    await act(async () => { await capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.membership.change", relation: "notify", present: true,
      serverId: "srv_1",
      channelId: "text_thread",
      userId: "u_me",
    })) })

    expect(capturedQueryClient.getQueryData(baseKey)).toBe(before.base)
    expect(capturedQueryClient.getQueryState(baseKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryData(retainedKey)).toBe(before.retained)
    expect(capturedQueryClient.getQueryData(metaKey)).toBe(before.meta)

    getCapturedRuntime().ui.actions.setCurrentChannelId("text_thread")
    await seedCanonicalFocusedChannel({
      name: "Private title",
      parentChannelId: "text_parent",
    })
    await act(async () => { await capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.membership.change", relation: "notify", present: false,
      serverId: "srv_1",
      channelId: "text_thread",
      userId: "u_me",
    })) })

    expect(capturedQueryClient.getQueryData(baseKey)).toBe(before.base)
    expect(capturedQueryClient.getQueryState(baseKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryData(retainedKey)).toBe(before.retained)
    expect(capturedQueryClient.getQueryData(metaKey)).toBe(before.meta)
    expect(readCurrentCommunityChannelMeta(capturedQueryClient)?.name).toBe("Private title")
    expect(hasCanonicalChannelAccess("text_thread", "u_me")).toBe(true)
    expect(hasCanonicalChannelNotify("text_thread", "u_me")).toBe(false)
  })
})

describe("membership metadata and access lifetime", () => {
  it.each([false, true])("rechecks explicit access present=%s without treating it as a notify change", async present => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const key = communityKeys.channelMessages("child")
    const content = { pages: [{ messages: [{ id: "private" }] }] }
    capturedQueryClient.setQueryData(key, content)
    const api = getCommunityApiFetchMock()
    api.mockResolvedValue(conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0, creatorId: null, createdAt: "2026-10-01T00:00:00Z", lastMessageAt: null, id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener", name: "Child", archived: false }, "u_me"))
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me", relation: "access", present }))
    if (!present) expect(capturedQueryClient.getQueryData(key)).toBeUndefined()
    else expect(capturedQueryClient.getQueryData(key)).toEqual(content)
    await vi.waitFor(() => expect(capturedQueryClient.getQueryData(entryKey("server", "child"))).toMatchObject({ channelId: "child", proof: expect.any(Object) }))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child", "server")).toBe(false)
    expect(api).toHaveBeenCalledWith("/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1", expect.anything())
  })

  it("retires a DM access denial including only its subscription and content", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const key = communityKeys.dmMessages("dm-private")
    const otherKey = communityKeys.dmMessages("dm-other")
    capturedQueryClient.setQueryData(key, { pages: [{ messages: [{ id: "private" }] }] })
    capturedQueryClient.setQueryData(otherKey, { pages: [{ messages: [{ id: "other" }] }] })
    getCapturedRuntime().ui.actions.setCurrentChannelId("dm-private")
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm-private", channelId: "other-channel" })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "dm-private", serverId: null, seq: 2 })
    const api = getCommunityApiFetchMock()
    api.mockRejectedValue(new ApiError("DM blocked", 403))
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", channelId: "dm-private", serverId: null, userId: "u_me", relation: "access", present: false }))
    expect(capturedQueryClient.getQueryData(key)).toBeUndefined()
    expect(capturedQueryClient.getQueryData(otherKey)).toBeDefined()
    expect(getCapturedRuntime().ui.get()).toMatchObject({ currentChannelId: null, subscription: { channelId: "other-channel" } })
    expect(getCapturedRuntime().ui.get().subscription.dmConversationId).toBeUndefined()
    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("dm-private")?.ordinaryUnread)).toBe(false)
    await vi.waitFor(() => expect(capturedQueryClient.getQueryState(entryKey(null, "dm-private"))?.status).toBe("error"))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm-private", null)).toBe(true)
  })

  it.each([403, 404, 500])("lets the real metadata owner resolve access failure %s without a second retirement", async status => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const key = communityKeys.channelMessages("child")
    const content = { pages: [{ messages: [{ id: "private" }] }] }
    capturedQueryClient.setQueryData(key, content)
    const before = getCapturedRuntime().ws.get().accessEpoch
    const api = getCommunityApiFetchMock()
    const fallback = api.getMockImplementation()!
    const error = new ApiError("metadata lookup failed", status)
    api.mockImplementation((...args) => args[0] === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1" ? Promise.reject(error) : fallback(...args))
    const query = vi.spyOn(capturedQueryClient, "query")
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me", relation: "access", present: true }))
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1", expect.anything()))
    await expect(query.mock.results[0]!.value).rejects.toBe(error)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child", "server")).toBe(status !== 500)
    expect(getCapturedRuntime().ws.get().accessEpoch).toBe(before)
    expect(getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation ?? 0).toBe(status === 500 ? 1 : 2)
    if (status === 500) expect(capturedQueryClient.getQueryData(key)).toEqual(content)
    else { expect(capturedQueryClient.getQueryData(key)).toBeUndefined(); expect(hasCanonicalChannel("child")).toBe(false) }
  })

  it("retires a channel when its explicit access refresh confirms it is archived", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const api = getCommunityApiFetchMock()
    const fallback = api.getMockImplementation()!
    const archived = new ApiError("archived", 403)
    api.mockImplementation((...args) => args[0] === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1" ? Promise.reject(archived) : fallback(...args))
    const key = communityKeys.channelMessages("child")
    capturedQueryClient.setQueryData(key, { pages: [{ messages: [{ id: "private" }] }] })
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child", "server")).toBe(false)
    const query = vi.spyOn(capturedQueryClient, "query")
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me", relation: "access", present: true }))
    await vi.waitFor(() => expect(api).toHaveBeenCalledWith("/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1", expect.anything()))
    await expect(query.mock.results[0]!.value).rejects.toBe(archived)
    await vi.waitFor(() => expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child", "server")).toBe(true))
    expect(capturedQueryClient.getQueryData(key)).toBeUndefined()
    expect(hasCanonicalChannel("child")).toBe(false)
  })

  it("publishes the current notify roster and rejects the retired response without replacing the body", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const payload = conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0, id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener",
      creatorId: "u_me", name: "Child", archived: false, lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z",
 }, "u_me")
    const member = { channelId: "child", userId: "u_me", relation: "notify" as const, role: "member", memberId: "member", source: "explicit", isCreator: true }
    const memberResponse = (members: typeof member[]) => ({ contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "child", relation: "notify", members,
      profiles: [{ id: "u_me", name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 }] })
    const api = getCommunityApiFetchMock()
    api.mockImplementation(async (path: string) => path.endsWith("/members?relation=notify") ? memberResponse([member]) : payload)
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    const roster = await mountCanonicalHook(() => useChannelMembers("child", true, "server", "notify"))
    await vi.waitFor(() => {
      expect(metadata.result.current.isVerified).toBe(true)
      expect(roster.result.current.members).toHaveLength(1)
    })
    const proof = metadata.result.current.data!.readProof
    expect(proof).toBeDefined()
    const key = communityKeys.channelMessages("child")
    const content = { pages: [{ messages: [{ id: "message" }] }] }
    act(() => capturedQueryClient.setQueryData(key, content))
    const bodyQuery = capturedQueryClient.getQueryCache().find({ queryKey: key, exact: true })
    const generation = getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation
    const reads: Array<{ signal: AbortSignal; resolve: (value: unknown) => void }> = []
    api.mockImplementation(async (path: string, options: { signal: AbortSignal }) => {
      if (!path.endsWith("/members?relation=notify")) return payload
      return await new Promise((resolve) => reads.push({ signal: options.signal, resolve }))
    })
    let pending!: ReturnType<typeof roster.result.current.refetch>
    act(() => { pending = roster.result.current.refetch() })
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    await act(async () => capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me", relation: "notify", present: false })))
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    expect(reads[0]!.signal.aborted).toBe(true)
    await act(async () => reads[1]!.resolve(memberResponse([])))
    await vi.waitFor(() => {
      expect(roster.result.current.members).toHaveLength(0)
      expect(hasCanonicalChannelNotify("child", "u_me")).toBe(false)
    })
    await act(async () => { reads[0]!.resolve(memberResponse([member])); await pending })
    expect(roster.result.current.members).toHaveLength(0)
    expect(hasCanonicalChannelNotify("child", "u_me")).toBe(false)
    expect(metadata.result.current.data!.readProof).toBe(proof)
    expect(metadata.result.current.isVerified).toBe(true)
    expect(getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation).toBe(generation)
    expect(capturedQueryClient.getQueryCache().find({ queryKey: key, exact: true })).toBe(bodyQuery)
    expect(capturedQueryClient.getQueryData(key)).toEqual(content)
  })
  it.each([true, false])("keeps the verified body and access generation for explicit notify present=%s", async (present) => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const payload = conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0, id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener",
      creatorId: "u_me", name: "Child", archived: false, lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z" }, "u_me")
    getCommunityApiFetchMock().mockResolvedValue(payload)
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    const proof = metadata.result.current.data!.identityProof
    const content = { pages: [{ messages: [{ id: "message" }] }] }
    capturedQueryClient.setQueryData(communityKeys.channelMessages("child"), content)
    const bodyQuery = capturedQueryClient.getQueryCache().find({ queryKey: communityKeys.channelMessages("child"), exact: true })
    const generation = getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation
    await act(async () => capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me", relation: "notify", present })))
    expect(metadata.result.current.isVerified).toBe(true)
    expect(metadata.result.current.data!.identityProof).toBe(proof)
    expect(getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation).toBe(generation)
    expect(capturedQueryClient.getQueryCache().find({ queryKey: communityKeys.channelMessages("child"), exact: true })).toBe(bodyQuery)
    expect(capturedQueryClient.getQueryData(communityKeys.channelMessages("child"))).toEqual(content)
  })
  it.each(["text", "forum"] as const)("replaces an in-flight %s child metadata read when explicit access refresh changes again", async (parentType) => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", parentType, "child")
    const payload = conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "child", serverId: "server", type: "thread", parentChannelId: "parent",
      parentMessageId: "opener", creatorId: "u_me", name: "Current child", archived: false,
      lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z",
    }, "u_me")
    const currentBody = { ...conversationEntryFixture().messages[0]!, id: "m_current", channelId: "child", seq: 2, content: "Current body" }
    const historyBody = { ...currentBody, id: "m_history", seq: 1, content: "History body", createdAt: "2026-09-30T00:00:01.000Z" }
    payload.messages = [historyBody, currentBody]
    payload.profiles = messageProfilesFixture(payload.messages)
    payload.page = { olderCursor: `${historyBody.createdAt}|${historyBody.id}`, newerCursor: null, hasMoreOlder: true, hasMoreNewer: false, latestSeq: 2 }
    const api = getCommunityApiFetchMock()
    api.mockResolvedValue(payload)
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    const key = communityKeys.channelMessages("child")
    const cursor = `${currentBody.createdAt}|${currentBody.id}`
    const content: MessageWindowData = {
      pages: [
        { messages: [{ id: currentBody.id, seq: 2 }], olderCursor: cursor, hasMoreOlder: true, hasMoreNewer: false, latestSeq: 2, newestCursor: cursor },
        { messages: [{ id: historyBody.id, seq: 1 }], olderCursor: payload.page.olderCursor!, newerCursor: cursor, hasMoreOlder: true, hasMoreNewer: true, latestSeq: 2, newestCursor: payload.page.olderCursor! },
      ],
      pageParams: [{ mode: "newest" }, { mode: "older", cursor }],
    }
    act(() => capturedQueryClient.setQueryData(key, content))
    const retainedWindow = capturedQueryClient.getQueryData<MessageWindowData>(key)!
    await vi.waitFor(() => expect(canonicalMessage(currentBody.id)?.content).toBe("Current body"))
    const reads: Array<{ signal: AbortSignal; resolve: (value: unknown) => void; reject: (error: unknown) => void }> = []
    api.mockImplementation(async (...args: unknown[]) => {
      if (args[0] !== "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1") return payload
      return await new Promise((resolve, reject) => {
        reads.push({ signal: (args[1] as { signal: AbortSignal }).signal, resolve, reject })
      })
    })
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(reads).toHaveLength(1))
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(reads).toHaveLength(2))
    expect(reads[0]!.signal.aborted).toBe(true)
    expect(reads[1]!.signal.aborted).toBe(false)
    const generation = getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation
    await act(async () => {
      if (parentType === "text") reads[0]!.resolve({ ...payload, channel: { ...payload.channel, name: "Old archived child", archived: true }, messages: [{ ...currentBody, content: "Old body" }, { ...historyBody, id: "m_late_only", content: "Late private body" }] })
      else reads[0]!.reject(new ApiError("Old denial", 403))
    })
    expect(metadata.result.current.data?.name).not.toBe("Old archived child")
    expect(metadata.result.current.isVerified).toBe(false)
    expect(getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation).toBe(generation)
    expect(canonicalMessage(currentBody.id)?.content).toBe("Current body")
    expect(canonicalMessage("m_late_only")).toBeUndefined()
    expect(capturedQueryClient.getQueryData(key)).toBe(retainedWindow)
    await act(async () => reads[1]!.resolve(payload))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    expect(isChannelMetadataTokenCurrent(metadata.result.current.data!.identityProof!)).toBe(true)
    expect(metadata.result.current.data).toMatchObject({ name: "Current child", archived: false })
    expect(capturedQueryClient.getQueryData(key)).toEqual(content)
    expect(capturedQueryClient.getQueryData(key)).toBe(retainedWindow)
    expect(capturedQueryClient.getQueryData<MessageWindowData>(key)?.pages).toBe(retainedWindow.pages)
    expect(capturedQueryClient.getQueryData<MessageWindowData>(key)?.pageParams).toBe(retainedWindow.pageParams)
    expect(canonicalMessage(currentBody.id)?.content).toBe("Current body")
    expect(canonicalMessage(historyBody.id)?.content).toBe("History body")
    expect(canonicalMessage("m_late_only")).toBeUndefined()
    expect(getCapturedRuntime().ws.get().channelAccessScopes.get("child")?.generation).toBe(generation)
    expect(hasCanonicalChannelAccess("child", "u_me")).toBe(true)
    expect(hasCanonicalChannelNotify("child", "u_me")).toBe(false)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child")).toBe(false)
  })

  it("hands batched explicit access refreshes to the latest access generation", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "text", "child")
    const payload = conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener",
      creatorId: "u_me", name: "Child", archived: false, lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z",
    }, "u_me")
    const api = getCommunityApiFetchMock()
    api.mockResolvedValue(payload)
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    const before = api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1").length
    const events = [
      { relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" },
      { relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" },
    ] as const
    const prepared = await prepareCommunityDeliveryEvents(events)
    if (!prepared.ok) throw new Error("Participant events must prepare")
    const encoded = await encodeCommunityBrowserEventBatch({
      operationId: await deriveCommunityDeliveryOperationId("participation-change"),
      operationDigest: prepared.prepared.digest,
      events,
    })
    if (!encoded.ok) throw new Error("Participant events must encode")
    await act(async () => capturedOnMessage!(encoded.batch))
    await vi.waitFor(() => expect(api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(before + 1))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    expect(isChannelMetadataTokenCurrent(metadata.result.current.data!.identityProof!)).toBe(true)
    expect(hasCanonicalChannelNotify("child", "u_me")).toBe(false)
  })

  it("settles a failed current-generation read without rebuilding it and recovers on explicit Retry", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const payload = conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener",
      creatorId: "u_me", name: "Child", archived: false, lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z",
    }, "u_me")
    const api = getCommunityApiFetchMock()
    api.mockResolvedValue(payload)
    const metaKey = entryKey("server", "child")
    capturedQueryClient.setQueryDefaults(communityKeys.conversationEntries("child"), { retryDelay: 0 })
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    const before = api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1").length
    api.mockRejectedValue(new ApiError("temporary", 503))
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(metadata.result.current).toMatchObject({ isError: true, fetchStatus: "idle", isVerified: false }))
    expect(api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(before + 2)
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 20)) })
    expect(api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(before + 2)
    api.mockResolvedValue(payload)
    await act(async () => { await metadata.result.current.refetch({ cancelRefetch: false }) })
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    expect(api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(before + 3)
  })

  it.each(["parent", "server", "account", "unmount"] as const)("does not restart participation metadata after %s retirement before handoff", async (race) => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", "forum", "child")
    const payload = conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener",
      creatorId: "u_me", name: "Child", archived: false, lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z",
    }, "u_me")
    const api = getCommunityApiFetchMock()
    api.mockResolvedValue(payload)
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    const metaKey = entryKey("server", "child")
    const original = capturedQueryClient.getQueryCache().find({ queryKey: metaKey, exact: true })
    const observer = race === "account"
      ? new QueryObserver(capturedQueryClient, channelMetadataOptions(capturedQueryClient, "server", "child")) : null
    const unsubscribe = observer?.subscribe(() => {})
    if (race === "account") act(() => metadata.unmount())
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const cancel = capturedQueryClient.cancelQueries.bind(capturedQueryClient)
    vi.spyOn(capturedQueryClient, "cancelQueries").mockImplementation(async (...args) => { await cancel(...args); await gate })
    const before = api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1").length
    await act(async () => {
      capturedOnMessage!(currentCommunityEventFixture({ relation: "notify", present: false, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
      if (race === "parent") capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: false, type: "community:channel.membership.change", channelId: "parent", serverId: "server", userId: "u_me" }))
      else if (race === "server") capturedOnMessage!(currentCommunityEventFixture({ type: "community:member.leave", serverId: "server", userId: "u_me" }))
      else if (race === "account") getCapturedRuntime().ws.actions.activateProfileAccount("other")
      else metadata.unmount()
    })
    await act(async () => { release(); await Promise.resolve(); await Promise.resolve() })
    expect(api.mock.calls.filter(([path]) => path === "/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(before)
    if (race === "parent" || race === "server") {
      const current = capturedQueryClient.getQueryCache().find({ queryKey: metaKey, exact: true })
      expect(current).not.toBe(original)
      expect(current?.state.data).toBeUndefined()
      expect(hasCanonicalChannel("child")).toBe(false)
      expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child", "server")).toBe(true)
    }
    unsubscribe?.()
  })

  it.each(["text", "forum"] as const)("keeps %s child content after notify removal with ID-only metadata", async (parentType) => {
    await mountHook({ viewerUserId: "u_me" })
    await seedCanonicalThread("server", "parent", parentType, "child")
    act(() => { setCanonicalCommunityChannelMember(capturedQueryClient, "child", "u_me", "notify", true) })
    getCommunityApiFetchMock().mockResolvedValue(conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "child", serverId: "server", type: "thread", parentChannelId: "parent",
      parentMessageId: "opener", creatorId: "u_me", name: "Child", archived: false,
      lastMessageAt: null, createdAt: "2026-08-01T00:00:00.000Z",
    }, "u_me"))
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    const key = communityKeys.channelMessages("child")
    const metaKey = entryKey("server", "child")
    expect(capturedQueryClient.getQueryData(metaKey)).not.toHaveProperty("type")
    const content = { pages: [{ messages: [{ id: "m1" }] }] }
    act(() => { capturedQueryClient.setQueryData(key, content) })
    capturedOnMessage!(currentCommunityEventFixture({ relation: "notify", present: false, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    expect(metadata.result.current.data).toMatchObject({ id: "child", type: "thread" })
    expect(hasCanonicalChannelAccess("child", "u_me")).toBe(true)
    expect(hasCanonicalChannel("child")).toBe(true)
    expect(hasCanonicalChannelNotify("child", "u_me")).toBe(false)
    expect(capturedQueryClient.getQueryData(key)).toEqual(content)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child")).toBe(false)
  })

  it("replaces unqualified transport content after a cold explicit access recheck", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const api = getCommunityApiFetchMock()
    api.mockResolvedValue({ ...conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0, creatorId: null, createdAt: "2026-10-01T00:00:00Z", lastMessageAt: null, id: "child", serverId: "server", type: "thread", parentChannelId: "parent", parentMessageId: "opener", name: "Child", archived: false }, "u_me"), parent: channelResourceFixture({ id: "parent", serverId: "server", type: "text" }) })
    const key = communityKeys.channelMessages("child")
    const content = { pages: [{ messages: [{ id: "m1", content: "readable" }] }] }
    capturedQueryClient.setQueryData(key, content)
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(capturedQueryClient.getQueryData(entryKey("server", "child"))).toMatchObject({ channelId: "child", proof: expect.any(Object) }))
    expect(capturedQueryClient.getQueryData(entryKey("server", "child"))).not.toHaveProperty("type")
    const metadata = await mountCanonicalHook(() => useChannelMetadata("server", "child"))
    await vi.waitFor(() => expect(metadata.result.current.isVerified).toBe(true))
    expect(JSON.stringify(capturedQueryClient.getQueryData(key))).not.toContain("readable")
    expect(capturedQueryClient.getQueryData(key)).toMatchObject({ pages: [{ messages: [] }] })
  })

  it("restores a newly mentioned forum participant and refreshes the mounted sidebar after complete metadata recovery", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const api = getCommunityApiFetchMock()
    const base = communityKeys.forumSidebarThreads("server")
    capturedQueryClient.setQueryData(base, { threads: [], serverNow: "2026-10-01T00:00:00Z", verifiedEpoch: 0, serverClockOffsetMs: 0 })

    seedCommunityAttentionScope(capturedQueryClient, { channelId: "child", serverId: "server", parentChannelId: "forum", seq: 1, attentionCount: 1 })
    api.mockResolvedValue({ ...conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 1, creatorId: "peer", createdAt: "2026-10-01T00:00:00Z", lastMessageAt: "2026-10-01T00:00:01Z", id: "child", serverId: "server", type: "thread", parentChannelId: "forum", parentMessageId: "opener", name: "New post", archived: false }, "u_me"), parent: channelResourceFixture({ id: "forum", serverId: "server", type: "forum" }) })
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(capturedQueryClient.getQueryData(entryKey("server", "child"))).toMatchObject({ channelId: "child", proof: expect.any(Object) }))
    await act(async () => capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", relation: "notify", present: true, channelId: "child", serverId: "server", userId: "u_me" })))
    await vi.waitFor(() => expect(hasCanonicalChannelNotify("child", "u_me")).toBe(true))
    await vi.waitFor(() => expect(capturedQueryClient.getQueryState(base)?.isInvalidated).toBe(true))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child", "server")).toBe(false)
    expect(Boolean(getCommunityDbRegistry(capturedQueryClient)!.collections.attentionScopes.get("child")?.ordinaryUnread)).toBe(true)
  })

  it.each([403, 404, 500].flatMap((status) => ([true, false] as const).map((present) => ({ status, present }))))("keeps denied access retired and transient access unqualified for present=$present and status=$status", async ({ status, present }) => {
    await mountHook({ viewerUserId: "u_me" })
    const { ApiError } = await import("@/lib/errors")
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    getCommunityApiFetchMock().mockRejectedValue(new ApiError("lookup failed", status))
    const key = communityKeys.channelMessages("child")
    capturedQueryClient.setQueryData(key, { pages: [] })
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:channel.membership.change", relation: "access", present, channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(getCommunityApiFetchMock()).toHaveBeenCalledWith("/api/community/channels/child/messages?entry=1&window=tail&includeRefs=1", expect.anything()))
    await vi.waitFor(() => expect(capturedQueryClient.getQueryState(entryKey("server", "child"))?.fetchStatus ?? "idle").toBe("idle"))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child")).toBe(!present || status !== 500)
    expect(capturedQueryClient.getQueryData(key) === undefined).toBe(!present || status !== 500)
    expect(hasCanonicalChannelNotify("child", "u_me")).toBe(false)
  })

  it("discards a slow removal after a newer add and a slow metadata result after server leave", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    let release!: (value: unknown) => void
    const api = getCommunityApiFetchMock()
    api.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: false, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(release).toBeTypeOf("function"))
    const meta = { ...conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0, createdAt: "2026-10-01T00:00:00Z",
      id: "child", serverId: "server", name: "Child", type: "thread",
      parentChannelId: "parent", parentMessageId: "opener", creatorId: null,
      archived: false, lastMessageAt: null,
    }, "u_me"), parent: channelResourceFixture({ id: "parent", serverId: "server", type: "text" }) }
    api.mockResolvedValue(meta)
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "child", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(capturedQueryClient.getQueryData(entryKey("server", "child"))).toMatchObject({ channelId: "child", proof: expect.any(Object) }))
    release({ ...meta, channel: { ...meta.channel, type: "text", parentChannelId: null, parentMessageId: null } })
    await Promise.resolve()
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("child")).toBe(false)
    expect(getCanonicalCommunityChannels(capturedQueryClient).find(({ id }) => id === "child")).toMatchObject({ type: "thread" })

    let releaseAfterLeave!: (value: unknown) => void
    api.mockImplementationOnce(() => new Promise((resolve) => { releaseAfterLeave = resolve }))
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: true, type: "community:channel.membership.change", channelId: "other", serverId: "server", userId: "u_me" }))
    await vi.waitFor(() => expect(releaseAfterLeave).toBeTypeOf("function"))
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:member.leave", serverId: "server", userId: "u_me" }))
    releaseAfterLeave(conversationEntryFromChannel({ ...meta.channel, id: "other" }, "u_me"))
    await Promise.resolve()
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("other", "server")).toBe(true)
    expect(capturedQueryClient.getQueryData(entryKey("server", "other"))).toBeUndefined()
  })

  it("evicts private descendants and ignores late content after parent removal", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const { useCommunityWsStore } = await import("@/stores/community/ws")
    const { useCommunityStore } = await import("@/stores/community")
    await seedCanonicalThread("server", "parent", "forum", "child")
    getCapturedRuntime().ws.actions.rememberChannelAccess("server", "parent")
    getCapturedRuntime().ws.actions.rememberChannelAccess("server", "child", "parent")
    capturedQueryClient.setQueryData(communityKeys.pins("child"), { pins: [{ id: "m1" }] })
    getCapturedRuntime().ui.actions.setCurrentServerId("server")
    getCapturedRuntime().ui.actions.setCurrentChannelId("child")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "child" })
    capturedOnMessage!(currentCommunityEventFixture({ relation: "access", present: false, type: "community:channel.membership.change", channelId: "parent", serverId: "server", userId: "u_me" }))
    expect(capturedQueryClient.getQueryData(communityKeys.pins("child"))).toBeUndefined()
    expect(getCapturedRuntime().ui.get().currentChannelId).toBeNull()
    capturedOnMessage!(currentCommunityEventFixture({ profiles: messageProfilesFixture([messageResourceFixture({ channelId: "child",
      id: "late", seq: 2, authorId: "author", authorName: "Author", authorAvatarVersion: 0, content: "late", type: "chat", createdAt: "2026-09-06T00:00:00.000Z",
    })]), type: "community:message.create", channelId: "child", parentChannelId: "parent", serverId: "server", message: messageResourceFixture({ channelId: "child",
      id: "late", seq: 2, authorId: "author", authorName: "Author", authorAvatarVersion: 0, content: "late", type: "chat", createdAt: "2026-09-06T00:00:00.000Z",
    }) }))
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "child", serverId: "server" }).liveIds.length).toBe(0)
  })

  it("seeds presence from member.join without refetching server presence", async () => {
    await mountHook({ viewerUserId: "u_me" })
    let presenceFetches = 0
    const presenceKey = communityKeys.presence("srv-1")
    const observer = new QueryObserver(capturedQueryClient, {
      queryKey: presenceKey,
      queryFn: async () => {
        presenceFetches += 1
        return { online: ["u-1"], offline: ["u-2"] }
      },
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      await capturedQueryClient.query({
        queryKey: presenceKey,
        queryFn: async () => {
          presenceFetches += 1
          return { online: ["u-1"], offline: ["u-2"] }
        },
        staleTime: Infinity,
      })
      expect(presenceFetches).toBe(1)

      for (let i = 1; i <= 5; i++) {
        capturedOnMessage!(currentCommunityEventFixture({
          type: "community:member.join",
          serverId: "srv-1",
          online: i % 2 === 1,
          member: {
            id: `mem-new-${i}`,
            userId: `u-new-${i}`,
            role: "member",
            name: `NewUser${i}`,
            discriminator: String(i).padStart(4, "0"),
            avatar: null,
            avatarVersion: 0,
            joinedAt: "2026-11-26T00:00:00.000Z",
          },
        } satisfies CommunityMemberJoin))
      }
      await new Promise((resolve) => setTimeout(resolve, 30))

      expect(presenceFetches).toBe(1)
      expect(getCapturedRuntime().ws.get().presenceByUserId.get("u-new-1")).toBe("online")
      expect(getCapturedRuntime().ws.get().presenceByUserId.get("u-new-2")).toBe("offline")
      expect(getCapturedRuntime().ws.get().presenceByUserId.get("u-new-5")).toBe("online")
    } finally {
      unsubscribe()
    }
  })

  it("suppresses attention, server, directory, and addable-member refetches on non-viewer leave and notify membership changes", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const counts = {
      attention: 0,
      serverDetail: 0,
      channelRefDir: 0,
      channelMembersNotify: 0,
      channelAddable: 0,
      threadParticipants: 0,
    }
    const unsubscribers: Array<() => void> = []
    const observe = (queryKey: readonly unknown[], fn: () => Promise<unknown>) => {
      capturedQueryClient.setQueryData(queryKey, { seeded: true })
      const obs = new QueryObserver(capturedQueryClient, {
        queryKey,
        queryFn: fn,
        staleTime: Infinity,
      })
      unsubscribers.push(obs.subscribe(() => undefined))
    }
    try {
      observe(communityKeys.accountAttention(), async () => {
        counts.attention += 1
        return { loaded: true, readRevision: 0 }
      })
      observe(communityKeys.server("srv-0"), async () => {
        counts.serverDetail += 1
        return { id: "srv-0" }
      })
      observe(communityKeys.channelRefDirectory(), async () => {
        counts.channelRefDir += 1
        return { servers: [] }
      })
      observe(communityKeys.channelMembers("th-other", "notify"), async () => {
        counts.channelMembersNotify += 1
        return { members: [] }
      })
      observe(communityKeys.channelAddableMembers("th-other"), async () => {
        counts.channelAddable += 1
        return { members: [] }
      })
      observe(communityKeys.threadParticipants("th-other"), async () => {
        counts.threadParticipants += 1
        return { participants: [] }
      })

      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:member.leave",
        serverId: "srv-0",
        userId: "other-user",
      } satisfies CommunityMemberLeave))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(counts.attention).toBe(0)

      capturedOnMessage!(currentCommunityEventFixture({
        type: "community:channel.membership.change",
        serverId: "srv-0",
        channelId: "th-other",
        userId: "other-user",
        relation: "notify",
        present: false,
      }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(counts.serverDetail).toBe(0)
      expect(counts.channelRefDir).toBe(0)
      expect(counts.channelAddable).toBe(0)
      expect(counts.attention).toBe(0)
      expect(counts.channelMembersNotify).toBe(1)
      expect(counts.threadParticipants).toBe(1)
    } finally {
      for (const unsub of unsubscribers) unsub()
    }
  })

  it("removes departing bots from channel and sidebar following-bots caches on member leave and channel access revocation", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const botLeaving = {
      id: "bot_depart",
      name: "DepartBot",
      discriminator: "0001",
      avatar: null,
      running: true,
      lastActivityAt: "2026-12-07T10:00:00.000Z",
    }
    const botStaying = {
      id: "bot_stay",
      name: "StayBot",
      discriminator: "0002",
      avatar: null,
      running: true,
      lastActivityAt: "2026-12-07T10:01:00.000Z",
    }
    const ch1Key = communityKeys.channelFollowingBots("ch_priv_1")
    const ch2Key = communityKeys.channelFollowingBots("ch_priv_2")
    const otherChKey = communityKeys.channelFollowingBots("ch_other_srv")
    const srv1Key = communityKeys.serverFollowingBots("srv_1")
    const srv2Key = communityKeys.serverFollowingBots("srv_2")
    capturedQueryClient.setQueryData(ch1Key, { bots: [botLeaving, botStaying] })
    capturedQueryClient.setQueryData(ch2Key, { bots: [botLeaving] })
    capturedQueryClient.setQueryData(otherChKey, { bots: [botLeaving] })
    capturedQueryClient.setQueryData(srv1Key, {
      channels: { ch_priv_1: [botLeaving, botStaying], ch_priv_2: [botLeaving] },
    })
    capturedQueryClient.setQueryData(srv2Key, {
      channels: { ch_other_srv: [botLeaving] },
    })

    // Revoking channel access removes bot only from that channel.
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:channel.membership.change",
      serverId: "srv_1",
      channelId: "ch_priv_1",
      userId: "bot_depart",
      relation: "access",
      present: false,
    }))
    expect(capturedQueryClient.getQueryData<{ bots: Array<{ id: string }> }>(ch1Key)?.bots.map((b) => b.id)).toEqual(["bot_stay"])
    expect(capturedQueryClient.getQueryData<{ channels: Record<string, Array<{ id: string }>> }>(srv1Key)?.channels).toEqual({
      ch_priv_1: [botStaying],
      ch_priv_2: [botLeaving],
    })

    // Leaving srv_1 removes bot from srv_1 caches but leaves srv_2 channel & sidebar caches untouched.
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "bot_depart",
    } satisfies CommunityMemberLeave))
    expect(capturedQueryClient.getQueryData<{ bots: Array<{ id: string }> }>(ch2Key)?.bots).toEqual([])
    expect(capturedQueryClient.getQueryData<{ bots: Array<{ id: string }> }>(otherChKey)?.bots.map((b) => b.id)).toEqual(["bot_depart"])
    expect(capturedQueryClient.getQueryData<{ channels: Record<string, Array<{ id: string }>> }>(srv1Key)?.channels).toEqual({
      ch_priv_1: [botStaying],
    })
    expect(capturedQueryClient.getQueryData<{ channels: Record<string, Array<{ id: string }>> }>(srv2Key)?.channels).toEqual({
      ch_other_srv: [botLeaving],
    })
  })

  it("invalidates serverMyPreferences on member join and member leave for that server", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const srv1PrefsKey = communityKeys.serverMyPreferences("srv_1")
    const srv2PrefsKey = communityKeys.serverMyPreferences("srv_2")
    capturedQueryClient.setQueryData(srv1PrefsKey, {
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: [],
    })
    capturedQueryClient.setQueryData(srv2PrefsKey, {
      serverId: "srv_2",
      allowBotInPrivateWithoutOwner: false,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: [],
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.join",
      serverId: "srv_1",
      member: {
        id: "mem_bot",
        userId: "bot_1",
        role: "member",
        joinedAt: "2026-12-09T00:00:00.000Z",
        name: "Bot 1",
        discriminator: "0001",
        avatar: null,
        avatarVersion: 0,
      },
    } satisfies CommunityMemberJoin))
    expect(capturedQueryClient.getQueryState(srv1PrefsKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(srv2PrefsKey)?.isInvalidated).toBe(false)

    capturedQueryClient.setQueryData(srv1PrefsKey, {
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_1"],
    })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:member.leave",
      serverId: "srv_1",
      userId: "bot_1",
    } satisfies CommunityMemberLeave))
    expect(capturedQueryClient.getQueryState(srv1PrefsKey)?.isInvalidated).toBe(true)
    expect(capturedQueryClient.getQueryState(srv2PrefsKey)?.isInvalidated).toBe(false)
  })
})
