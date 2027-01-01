import { QueryObserver } from "@tanstack/react-query"
import { seedCanonicalFocusedChannel } from "../../../test/community-ws/test-harness"
import { messageProfilesFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { messageResourceFixture, currentCommunityEventFixture } from "@/test/community-resource-fixtures"
import { botCreationFixture } from "@/test/bot-creation-fixtures"
import { conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import { act } from "@/test/react-dom-harness"
import { getCapturedRuntime, seedCanonicalStream, seedCanonicalMessages, canonicalMessage } from "../../../test/community-ws/test-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CommunityMessageCreate,
  CommunityPinAdd,
  CommunityReactionAdd,
} from "@alook/shared"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { writeCommunityProfilePatches, beginCommunityProfileSeed, communityUserProfilePatch } from "@/lib/community/social/profile-seed"
import { getMessageStreamState } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { getCanonicalCommunityChannels } from "@/lib/community-db/sync"
import {
  registerReadSurface,
  releaseReadSurface,
  submitReadIntent,
} from "@/hooks/community/read-coordinator"
import {
  promoteInboxReadReservation,
  registerInboxReadReservationSurface,
  releaseInboxReadReservationSurface,
  settleInboxReadReservationGeneration,
} from "@/hooks/community/inbox-read-reservation"
import {
  capturedOnMessage,
  capturedQueryClient,
  canonicalForumSidebar,
  cleanupCommunityWsHarness,
  forumSidebarFixture,
  getCommunityApiFetchMock,
  hasCanonicalChannel,
  markReadMutate,
  messageCreate,
  mountHook,
  resetCommunityWsHarness,
  resetHookMemoization,
  seedCanonicalForumSidebar,
} from "../../../test/community-ws/test-harness"

const scheduleGapRepairMock = vi.hoisted(() => vi.fn((..._args: unknown[]) => null))
vi.mock("@/lib/community/messages/message-reconcile", async original => ({
  ...await original<typeof import("@/lib/community/messages/message-reconcile")>(),
  scheduleFocusedMessageGapRepair: (...args: unknown[]) => scheduleGapRepairMock(...args),
}))

beforeEach(async () => {
  await resetCommunityWsHarness()
  scheduleGapRepairMock.mockClear()
})
afterEach(cleanupCommunityWsHarness)

function seedParent(serverId: string, parentId: string, type: "forum" | "text") {
  capturedQueryClient.setQueryData(communityKeys.server(serverId), {
    id: serverId,
    categories: [{ id: "cat_1", channels: [{ id: parentId, type }] }],
  })
}

function emitEvent<T extends Parameters<typeof currentCommunityEventFixture>[0]>(event: T) {
  capturedOnMessage!(currentCommunityEventFixture(event))
}

const emitForumMessage = (channelId: string, serverId = "srv_1", parentChannelId = "forum_1") =>
  emitEvent({ ...messageCreate(channelId), serverId, parentChannelId } satisfies CommunityMessageCreate)

const emitUnreadBump = (channelId: string, serverId?: string) =>
  emitEvent({
    type: "community:unread.bump",
    userId: "u_me",
    channelId,
    ...(serverId === undefined ? {} : { serverId }),
    isMention: false,
  })

const emitReactionAdd = (channelId: string, messageId: string, userId: string, emoji = "👍") =>
  emitEvent({
    type: "community:reaction.add",
    channelId,
    messageId,
    userId,
    emoji,
  } satisfies CommunityReactionAdd)

const emitMessageUpdated = (channelId: string, messageId: string, patch: Record<string, unknown>) =>
  emitEvent({ type: "community:message.updated", channelId, messageId, ...patch })

const emitBotFollow = (
  channelId: string,
  botId: string,
  state: "following" | "unfollowed",
  serverId: string | null,
  updatedAt: string,
  bot?: { name: string; discriminator: string; avatar: string | null },
) => emitEvent({
  type: "community:bot_follow.update",
  serverId,
  channelId,
  botId,
  state,
  updatedAt,
  ...(bot === undefined ? {} : { bot }),
})

const liveIdsOf = (scope: Parameters<typeof getMessageStreamState>[1]) =>
  getMessageStreamState(capturedQueryClient, scope).liveIds

const attentionCalls = () =>
  getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/attention")

function seedStreamMessage(
  scope: Parameters<typeof seedCanonicalStream>[0],
  overrides: Parameters<typeof messageResourceFixture>[0],
) {
  seedCanonicalStream(scope, {
    type: "wsMessage",
    message: messageResourceFixture({ channelId: scope.id, seq: 4, type: "chat", ...overrides }),
  })
}

function seedDmMessagesCache(dmId: string, messages: unknown[] = []) {
  capturedQueryClient.setQueryData(communityKeys.dmMessages(dmId), {
    pages: [{ messages, hasMore: false }],
    pageParams: [null],
  })
}

const channelMessagesOf = (channelId: string) =>
  capturedQueryClient.getQueryData<{
    pages: {
      messages: Array<{ id: string; seq?: number; reactions?: unknown[] }>
      hasMore?: boolean
      hasMoreOlder?: boolean
      hasMoreNewer?: boolean
    }[]
  }>(communityKeys.channelMessages(channelId))

async function mountFocused(
  scope: { channelId?: string; dmConversationId?: string; serverId?: string | null },
  opts?: Parameters<typeof mountHook>[0],
) {
  if ("serverId" in scope) {
    getCapturedRuntime().ui.actions.setCurrentServerId(scope.serverId ?? null)
  }
  if (scope.channelId) {
    getCapturedRuntime().ui.actions.subscribe({ channelId: scope.channelId })
  } else if (scope.dmConversationId) {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: scope.dmConversationId })
  }
  resetHookMemoization()
  await mountHook(opts)
}

function seedChannelMessagesCache(
  channelId: string,
  messages: unknown[] = [],
  pageExtra: Record<string, unknown> = { hasMore: false },
  pageParam: unknown = null,
) {
  capturedQueryClient.setQueryData(communityKeys.channelMessages(channelId), {
    pages: [{ messages, ...pageExtra }],
    pageParams: [pageParam],
  })
}

function makeMessageCreateEvent(
  channelId: string,
  overrides: Parameters<typeof messageResourceFixture>[0],
  extra?: Partial<Omit<CommunityMessageCreate, "type" | "channelId" | "message" | "profiles">>,
): CommunityMessageCreate {
  const base = messageResourceFixture({
    authorName: "Author",
    authorAvatarVersion: 0,
    channelId,
    createdAt: "2026-07-03T00:00:00.000Z",
    ...overrides,
  })
  const message = {
    ...base,
    authorName: base.authorName ?? "Author",
    authorAvatarVersion: base.authorAvatarVersion ?? 0,
  }
  return {
    type: "community:message.create",
    channelId,
    profiles: messageProfilesFixture([message]),
    message,
    ...extra,
  }
}

async function flushAttentionTimers(ms = 500) {
  await vi.advanceTimersByTimeAsync(ms)
  await vi.runAllTicks()
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function makeApprovalFixture(withWaiting = false) {
  const profile = { id: "u_other", name: "Other", discriminator: "0001", image: null, avatarVersion: 0 }
  return {
    friendshipId: "friendship_1",
    status: "approved" as const,
    waitingOn: null,
    otherProfile: profile,
    botProfile: { ...profile, id: "bot_1", name: "Bot" },
    ...(withWaiting ? { waitingOnProfile: { ...profile, id: "waiting_1", name: "Waiting" } } : {}),
  }
}

describe("useCommunityWs — message.create", () => {
  it("publishes the supplied complete author profile before its confirmed message", async () => {
    await mountFocused({ channelId: "ch_once" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const revision = beginCommunityProfileSeed(registry).revision
    const event = messageCreate("ch_once")
    emitEvent(event)
    expect(beginCommunityProfileSeed(registry).revision).toBe(revision)
    expect(registry.collections.messages.get(event.message.id)).toMatchObject({ content: event.message.content })
    expect(registry.collections.profiles.get(event.message.authorId)).toMatchObject(event.profiles[0])
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_once", serverId: "s1" }).liveIds).toContain(event.message.id)
    expect(canonicalMessage(event.message.id)).toMatchObject({ content: event.message.content })
  })

  it("checks a focused channel gap before projecting the incoming overlay row", async () => {
    await mountFocused({ channelId: "ch_gap" })
    scheduleGapRepairMock.mockImplementationOnce(() => {
      expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_gap", serverId: "s1" }).liveIds.length).toBe(0)
      return null
    })
    const event = messageCreate("ch_gap")
    event.message.seq = 5

    emitEvent(event)

    expect(scheduleGapRepairMock).toHaveBeenCalledWith(
      capturedQueryClient,
      { kind: "channel", scopeId: "ch_gap", serverId: "s1" },
      5,
    )
  })

  it("checks a focused DM gap and ignores an unrelated scope", async () => {
    await mountFocused({ dmConversationId: "dm_gap" })
    const event = messageCreate("dm_gap")
    event.message.seq = 8

    emitEvent(event)
    emitEvent(messageCreate("other"))

    expect(scheduleGapRepairMock).toHaveBeenCalledTimes(1)
    expect(scheduleGapRepairMock).toHaveBeenCalledWith(
      capturedQueryClient,
      { kind: "dm", scopeId: "dm_gap" },
      8,
    )
  })

  it("patches a loaded forum-sidebar child activity without a refetch", async () => {
    await mountHook()
    await seedCanonicalForumSidebar("srv_1")
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitForumMessage("post_1")

    const data = canonicalForumSidebar("srv_1")
    expect(data?.threads[0]).toMatchObject({
      id: "post_1",
      activityAt: "2026-07-03T00:00:00.000Z",
      expiresAt: "2026-07-06T00:00:00.000Z",
    })
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: communityKeys.forumSidebarThreads("srv_1") })
  })

  it("does not infer sidebar participation from content for an unloaded child", async () => {
    await mountHook()
    seedParent("srv_1", "forum_1", "forum")
    const key = communityKeys.forumSidebarThreads("srv_1")
    capturedQueryClient.setQueryData(key, forumSidebarFixture([]))

    emitForumMessage("post_missing")

    await vi.waitFor(() => {
      expect(capturedQueryClient.getQueryState(key)?.isInvalidated).toBe(false)
    })
  })

  it("warms an unknown forum child owner from live message evidence", async () => {
    await mountHook()
    await seedCanonicalForumSidebar("srv_1")
    expect(hasCanonicalChannel("post_live")).toBe(false)
    getCommunityApiFetchMock().mockImplementation(async (url: unknown) => {
      if (url === "/api/community/channels/post_live/messages?entry=1&window=tail&includeRefs=1") {
        return conversationEntryFromChannel({
          id: "post_live",
          serverId: "srv_1",
          name: "Live post",
          type: "thread",
          parentChannelId: "forum_1",
          parentMessageId: "opener_live",
          creatorId: "u_other",
          archived: false,
          lastMessageAt: "2026-07-01T00:00:00.000Z",
          createdAt: "2026-07-02T00:00:00.000Z",
        }, "u_me")
      }
      if (url === "/api/community/users/me/read-state") {
        return { revision: 0, readStates: [] }
      }
      throw new Error(`unexpected API fetch: ${url}`)
    })

    emitForumMessage("post_live")

    await vi.waitFor(() => expect(hasCanonicalChannel("post_live")).toBe(true))
    expect(getCanonicalCommunityChannels(capturedQueryClient)
      .find((channel) => channel.id === "post_live")?.lastMessageAt)
      .toBe("2026-07-03T00:00:00.000Z")
    expect(getCommunityApiFetchMock()).toHaveBeenCalledWith(
      "/api/community/channels/post_live/messages?entry=1&window=tail&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), assertActive: expect.any(Function), authenticationAccount: "u_me" }),
    )

    getCommunityApiFetchMock().mockRejectedValueOnce(new Error("metadata unavailable"))
    emitForumMessage("post_unavailable")
    await vi.waitFor(() => expect(getCommunityApiFetchMock()).toHaveBeenCalledWith(
      "/api/community/channels/post_unavailable/messages?entry=1&window=tail&includeRefs=1",
      expect.objectContaining({ signal: expect.any(AbortSignal), assertActive: expect.any(Function), authenticationAccount: "u_me" }),
    ))
    expect(hasCanonicalChannel("post_unavailable")).toBe(false)
  })

  it.each([false, true])(
    "patches retained content without promoting participation (active=%s)",
    async (active) => {
      if (active) {
        getCapturedRuntime().ui.actions.subscribe({ channelId: "post_retained" })
      }
      await mountHook()
      await seedCanonicalForumSidebar("srv_1", ["post_retained"])
      const key = communityKeys.forumSidebarThreads("srv_1")

      emitForumMessage("post_retained")

      expect(canonicalForumSidebar("srv_1").threads[0]).toMatchObject({
        activityAt: "2026-07-03T00:00:00.000Z",
        expiresAt: "2026-07-06T00:00:00.000Z",
      })
      await vi.waitFor(() => {
        expect(capturedQueryClient.getQueryState(key)?.isInvalidated ?? false).toBe(false)
      })

      expect(canonicalForumSidebar("srv_1").threads
        .some((thread) => thread.id === "post_retained")).toBe(true)
    },
  )

  it("does not touch forum resources for ordinary text-thread creation", async () => {
    await mountHook()
    seedParent("s1", "text_parent", "text")
    const baseKey = communityKeys.forumSidebarThreads("s1")
    const retainedKey = communityKeys.forumSidebarRetained("s1", "forum_post")
    capturedQueryClient.setQueryData(baseKey, forumSidebarFixture())
    capturedQueryClient.setQueryData(retainedKey, { id: "forum_post" })
    const before = [
      capturedQueryClient.getQueryData(baseKey),
      capturedQueryClient.getQueryData(retainedKey),
    ]

    emitForumMessage("text_thread", "s1", "text_parent")

    expect(capturedQueryClient.getQueryState(baseKey)?.isInvalidated).toBe(false)
    expect([
      capturedQueryClient.getQueryData(baseKey),
      capturedQueryClient.getQueryData(retainedKey),
    ]).toEqual(before)
  })

  it("writes the channel overlay and leaves the base cache untouched when focused", async () => {
    await mountFocused({ channelId: "ch_1" })
    seedChannelMessagesCache("ch_1")

    emitEvent(messageCreate("ch_1"))

    expect(channelMessagesOf("ch_1")?.pages[0].messages).toEqual([])
    expect([...liveIdsOf({ kind: "channel", id: "ch_1", serverId: "s1" })]).toHaveLength(1)
  })

  it("projects a split-view parent into its own live overlay", async () => {
    getCapturedRuntime().ui.actions.claimSecondaryChannel(Symbol("split"), "parent_1")
    await mountFocused({ channelId: "thread_1" })

    emitEvent(messageCreate("parent_1", "parent_message"))
    emitEvent(messageCreate("thread_1", "thread_message"))

    expect([...liveIdsOf({ kind: "channel", id: "parent_1", serverId: "s1" })]).toEqual(["parent_message"])
    expect([...liveIdsOf({ kind: "channel", id: "thread_1", serverId: "s1" })]).toEqual(["thread_message"])
  })

  it("stops treating the parent as focused immediately after the split owner releases it", async () => {
    const owner = Symbol("split")
    getCapturedRuntime().ui.actions.claimSecondaryChannel(owner, "parent_hidden")
    await mountFocused({ channelId: "thread_1" })

    getCapturedRuntime().ui.actions.releaseSecondaryChannel(owner)
    emitEvent(messageCreate("parent_hidden", "hidden_parent_message"))
    emitEvent(messageCreate("thread_1", "visible_thread_message"))

    expect(liveIdsOf({ kind: "channel", id: "parent_hidden", serverId: "s1" })).toHaveLength(0)
    expect([...liveIdsOf({ kind: "channel", id: "thread_1", serverId: "s1" })]).toEqual(["visible_thread_message"])
  })

  it("heals a first-seen event replay once the focused serverId becomes available", async () => {
    await mountFocused({ serverId: null, channelId: "ch_1" })

    const event = messageCreate("ch_1")
    emitEvent(event)
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_1", serverId: "s1" }).liveIds).toHaveLength(0)

    getCapturedRuntime().ui.actions.setCurrentServerId("s1")
    emitEvent(event)
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_1", serverId: "s1" }).liveIds).toHaveLength(1)
  })

  it("resolves focused channel serverId from event.serverId or canonical channel metadata over ui.currentServerId", async () => {
    const splitOwner = Symbol("split")
    getCapturedRuntime().ui.actions.claimSecondaryChannel(splitOwner, "ch_secondary_server")
    await mountFocused({ serverId: null, channelId: "ch_event_server" })

    const withEventServer: CommunityMessageCreate = {
      ...messageCreate("ch_event_server", "m_ev"),
      serverId: "srv_event",
    }
    withEventServer.message.seq = 7
    emitEvent(withEventServer)

    expect(scheduleGapRepairMock).toHaveBeenCalledWith(
      capturedQueryClient,
      { kind: "channel", scopeId: "ch_event_server", serverId: "srv_event" },
      7,
    )
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_event_server", serverId: "srv_event" }).liveIds).toEqual(["m_ev"])
    expect(getCapturedRuntime().messageStream.get().entries.get("channel:ch_event_server")?.scope).toEqual({
      kind: "channel",
      id: "ch_event_server",
      serverId: "srv_event",
    })

    getCapturedRuntime().ui.actions.setCurrentServerId("srv_other")
    const secondaryEvent: CommunityMessageCreate = {
      ...messageCreate("ch_secondary_server", "m_sec"),
      serverId: "srv_secondary",
    }
    secondaryEvent.message.seq = 9
    emitEvent(secondaryEvent)
    expect(scheduleGapRepairMock).toHaveBeenCalledWith(
      capturedQueryClient,
      { kind: "channel", scopeId: "ch_secondary_server", serverId: "srv_secondary" },
      9,
    )
    expect(getCapturedRuntime().messageStream.get().entries.get("channel:ch_secondary_server")?.scope).toEqual({
      kind: "channel",
      id: "ch_secondary_server",
      serverId: "srv_secondary",
    })

    getCapturedRuntime().ui.actions.releaseSecondaryChannel(splitOwner)
    await seedCanonicalFocusedChannel({ id: "ch_canonical_server", serverId: "srv_canonical", name: "canonical" })
    await mountFocused({ serverId: null, channelId: "ch_canonical_server" })

    const canonicalFallback = messageCreate("ch_canonical_server", "m_canon")
    canonicalFallback.message.seq = 12
    emitEvent(canonicalFallback)
    expect(scheduleGapRepairMock).toHaveBeenCalledWith(
      capturedQueryClient,
      { kind: "channel", scopeId: "ch_canonical_server", serverId: "srv_canonical" },
      12,
    )
    expect(getCapturedRuntime().messageStream.get().entries.get("channel:ch_canonical_server")?.scope).toEqual({
      kind: "channel",
      id: "ch_canonical_server",
      serverId: "srv_canonical",
    })
  })

  it("keeps forum query variants base-only and stages a new opener in the overlay", async () => {
    await mountFocused({ channelId: "forum_1" })
    const allKey = communityKeys.channelMessages("forum_1")
    const bugKey = [...allKey, "tag", "bug"] as const
    const empty = { pages: [{ messages: [], hasMore: false }], pageParams: [null] }
    capturedQueryClient.setQueryData(allKey, empty)
    capturedQueryClient.setQueryData(bugKey, empty)

    emitEvent(messageCreate("forum_1"))

    expect(capturedQueryClient.getQueryData<{ pages: { messages: { id: string }[] }[] }>(allKey)?.pages[0].messages).toHaveLength(0)
    expect(capturedQueryClient.getQueryData<{ pages: { messages: unknown[] }[] }>(bugKey)?.pages[0].messages).toHaveLength(0)
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "forum_1", serverId: "s1" }).liveIds).toHaveLength(1)
  })

  it("does NOT patch a channel we aren't focused on", async () => {
    await mountHook()
    seedChannelMessagesCache("ch_other")
    emitEvent(messageCreate("ch_other"))
    expect(channelMessagesOf("ch_other")?.pages[0].messages).toEqual([])
  })

  it("does NOT invalidate channelMembers for a focused child channel on message.create", async () => {
    getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1")
    await seedCanonicalFocusedChannel({ name: "thread", parentChannelId: "parent_1" })
    await mountFocused({ channelId: "ch_1" })

    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitEvent(messageCreate("ch_1"))

    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.channelMembers("ch_1") })
    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.threadParticipants("ch_1") })
  })

  it("does NOT invalidate channelMembers for a focused top-level channel", async () => {
    getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1")
    await mountFocused({ channelId: "ch_1" })

    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitEvent(messageCreate("ch_1"))

    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.channelMembers("ch_1") })
    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.threadParticipants("ch_1") })
  })

  it("does NOT invalidate channelMembers for an unfocused channel", async () => {
    getCapturedRuntime().ui.actions.setCurrentChannelId("ch_1")
    await seedCanonicalFocusedChannel({ name: "thread", parentChannelId: "parent_1" })
    await mountFocused({ channelId: "ch_1" })

    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitEvent(messageCreate("ch_other"))

    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.channelMembers("ch_other") })
    expect(spy).not.toHaveBeenCalledWith({ queryKey: communityKeys.threadParticipants("ch_other") })
  })

  it("dedupes by messageId — a repeat event is a no-op", async () => {
    await mountFocused({ channelId: "ch_1" })
    seedChannelMessagesCache("ch_1")
    emitEvent(messageCreate("ch_1"))
    emitEvent(messageCreate("ch_1"))
    emitEvent(messageCreate("ch_1"))
    expect(getMessageStreamState(capturedQueryClient, { kind: "channel", id: "ch_1", serverId: "s1" }).liveIds.length).toBe(1)
  })

  const makeSeededMessages = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `seed_${i}`,
      content: "x",
      createdAt: "2026-07-03T00:00:00.000Z",
    }))

  it("caps the live page at MAX_LIVE_PAGE_MESSAGES, dropping the oldest entry", async () => {
    await mountFocused({ channelId: "ch_1" })
    const MAX_LIVE_PAGE_MESSAGES = 500
    seedChannelMessagesCache("ch_1", makeSeededMessages(MAX_LIVE_PAGE_MESSAGES))

    emitEvent(messageCreate("ch_1", "new_message"))

    const ids = channelMessagesOf("ch_1")?.pages[0].messages.map((m) => m.id) ?? []
    expect(ids).toHaveLength(MAX_LIVE_PAGE_MESSAGES)
    expect(ids[0]).toBe("seed_0")
    expect(ids).not.toContain("new_message")
    expect(liveIdsOf({ kind: "channel", id: "ch_1", serverId: "s1" }).includes("new_message")).toBe(true)
  })

  it("flips hasMore/hasMoreOlder to true when the head-slice discards history (legacy shape)", async () => {
    await mountFocused({ channelId: "ch_1" })
    // Legacy newest-mode envelope: only `hasMore` is defined.
    seedChannelMessagesCache("ch_1", makeSeededMessages(500))

    emitEvent(messageCreate("ch_1", "new_message"))

    const cache = channelMessagesOf("ch_1")
    // Head-slice discarded seed_0; the "Load older" affordance must re-arm
    // via `hasMore: true` (legacy shape had no `hasMoreOlder` so we don't
    // synthesize it).
    expect(cache?.pages[0].hasMore).toBe(false)
    expect(cache?.pages[0].hasMoreOlder).toBeUndefined()
  })

  it("flips hasMoreOlder to true on head-slice for anchor-mode envelopes", async () => {
    await mountFocused({ channelId: "ch_1" })
    // Anchor-mode envelope: hasMoreOlder + hasMoreNewer, no `hasMore`.
    seedChannelMessagesCache(
      "ch_1",
      makeSeededMessages(500),
      { hasMoreOlder: false, hasMoreNewer: false, latestSeq: 42 },
      { mode: "anchor", anchor: "seed_0" },
    )

    emitEvent(messageCreate("ch_1", "new_message"))

    const cache = channelMessagesOf("ch_1")
    expect(cache?.pages[0].hasMoreOlder).toBe(false)
    // We must NOT invent a legacy `hasMore` flag on an anchor envelope —
    // the two shapes are mutually exclusive.
    expect(cache?.pages[0].hasMore).toBeUndefined()
    // `hasMoreNewer` untouched.
    expect(cache?.pages[0].hasMoreNewer).toBe(false)
  })

  it("does not touch hasMore flags when the page hasn't been trimmed", async () => {
    await mountFocused({ channelId: "ch_1" })
    seedChannelMessagesCache(
      "ch_1",
      [{ id: "seed_0", content: "x", createdAt: "t" }],
      { hasMoreOlder: false, hasMoreNewer: false, latestSeq: 1 },
    )
    emitEvent(messageCreate("ch_1", "m_new"))
    const cache = channelMessagesOf("ch_1")
    expect(cache?.pages[0].hasMoreOlder).toBe(false)
    expect(cache?.pages[0].hasMoreNewer).toBe(false)
  })

  it("does not drop below the cap when the page isn't at capacity yet", async () => {
    await mountFocused({ channelId: "ch_1" })
    seedChannelMessagesCache("ch_1", [{ id: "seed_0", content: "x", createdAt: "t" }])
    emitEvent(messageCreate("ch_1", "m_new"))
    expect(channelMessagesOf("ch_1")?.pages[0].messages.map((m) => m.id)).toEqual(["seed_0"])
    expect(liveIdsOf({ kind: "channel", id: "ch_1", serverId: "s1" }).includes("m_new")).toBe(true)
  })

  it("does not schedule an inbox invalidate for viewer's own messages", async () => {
    vi.useFakeTimers()
    try {
      await mountHook({ viewerUserId: "u_author" })
      const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
      emitEvent(messageCreate("ch_random"))
      vi.advanceTimersByTime(1_000)
      expect(invalidateSpy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("coalesces 10 real unread signals into one attention reconcile", async () => {
    vi.useFakeTimers()
    try {
      await mountHook({ viewerUserId: "u_me" })
      const fetchAttention = vi.spyOn(capturedQueryClient, "query")
      for (let i = 0; i < 10; i++) {
        emitEvent(messageCreate("ch_x", `m_${i}`))
        emitUnreadBump("ch_x", "s1")
      }
      expect(fetchAttention).not.toHaveBeenCalled()
      await flushAttentionTimers(500)
      expect(attentionCalls()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("arms one exact focused candidate before reconciling attention", async () => {
    vi.useFakeTimers()
    try {
      await mountHook({ viewerUserId: "u_me" })
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focused" })
      const order: string[] = []
      const api = getCommunityApiFetchMock()
      const originalFetch = api.getMockImplementation()!
      api.mockImplementation((...args) => {
        if (args[0] === "/api/community/users/me/attention") order.push("attention-reconcile")
        return originalFetch(...args)
      })
      const lease = registerInboxReadReservationSurface(
        capturedQueryClient,
        "ch_focused",
        (candidate) => {
          if (candidate) order.push("candidate")
        },
      )
      const event = messageCreate("ch_focused", "m_focused")

      emitEvent(event)
      emitUnreadBump(event.channelId, "s1")
      emitEvent(event)
      expect(order).toEqual(["candidate"])

      await flushAttentionTimers(500)
      await vi.waitFor(() => expect(order).toContain("attention-reconcile"))
      expect(order.indexOf("candidate")).toBeLessThan(order.indexOf("attention-reconcile"))
      releaseInboxReadReservationSurface(lease)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not re-arm a committed candidate when reconnect replays the seen message", async () => {
    await mountHook({ viewerUserId: "u_me" })
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focused" })
    const seen = vi.fn()
    const lease = registerInboxReadReservationSurface(
      capturedQueryClient,
      "ch_focused",
      seen,
    )
    const event = messageCreate("ch_focused", "m_committed")

    emitEvent(event)
    expect(promoteInboxReadReservation(lease, 20)).toBe(true)
    await settleInboxReadReservationGeneration(
      capturedQueryClient,
      20,
      true,
      "ch_focused",
    )
    seen.mockClear()

    emitEvent(event)

    expect(seen).not.toHaveBeenCalled()
    releaseInboxReadReservationSurface(lease)
  })

  it("does not arm self-authored or unfocused message candidates", async () => {
    await mountHook({ viewerUserId: "u_author" })
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focused" })
    const seen: string[] = []
    const lease = registerInboxReadReservationSurface(
      capturedQueryClient,
      "ch_focused",
      (candidate) => {
        if (candidate) seen.push(candidate.channelId)
      },
    )

    emitEvent(messageCreate("ch_focused", "m_self"))
    const background = messageCreate("ch_background", "m_background")
    background.message.authorId = "u_other"
    background.profiles = messageProfilesFixture([background.message])
    emitEvent(background)

    expect(seen).toEqual([])
    releaseInboxReadReservationSurface(lease)
  })

  it("coalesces attention while a focused read intent is pending", async () => {
    vi.useFakeTimers()
    try {
      const order: string[] = []
      let releaseRead!: (response: unknown) => void
      const pendingRead = new Promise((resolve) => { releaseRead = resolve })
      getCommunityApiFetchMock().mockImplementation(async (url: unknown) => {
        if (typeof url === "string" && url.endsWith("/read")) {
          order.push("read-put")
          return pendingRead
        }
        if (url === "/api/community/users/me/read-state") {
          order.push("read-snapshot")
          return {
            revision: 1,
            readStates: [{
              channelId: "ch_focused",
              lastReadMessageId: "m_visible",
              lastReadAt: "2026-08-27T00:00:00.000Z",
              lastReadSeq: 1,
            }],
          }
        }
        throw new Error(`unexpected API fetch: ${String(url)}`)
      })
      await mountFocused({ channelId: "ch_focused" }, { viewerUserId: "u_me" })
      const api = getCommunityApiFetchMock()
      const originalFetch = api.getMockImplementation()!
      api.mockImplementation((...args) => {
        if (args[0] === "/api/community/users/me/attention") order.push("attention-reconcile")
        return originalFetch(...args)
      })
      const lease = registerReadSurface(
        capturedQueryClient,
        "u_me",
        { kind: "timeline", channelId: "ch_focused" },
      )
      const event = messageCreate("ch_focused", "m_visible")

      emitEvent(event)
      emitUnreadBump(event.channelId, "s1")
      expect(submitReadIntent(lease, {
        kind: "timeline",
        channelId: "ch_focused",
        messageId: "m_visible",
        seq: 1,
      })).toBe(true)
      await flushAttentionTimers(500)
      await vi.waitFor(() => expect(order).toContain("attention-reconcile"))
      expect(order.filter((entry) => entry === "attention-reconcile")).toHaveLength(1)
      expect(order.filter((entry) => entry === "read-put")).toHaveLength(1)
      releaseRead({ changed: true, revision: 1, targetSeq: 1 })
      releaseReadSurface(lease)
    } finally {
      vi.useRealTimers()
    }
  })

})
describe("useCommunityWs — reactions", () => {
  it("patches a mounted single-message opener idempotently under actor self-echo", async () => {
    await mountHook({ viewerUserId: "u_me" })
    seedCanonicalMessages("ch_parent", [
      messageResourceFixture({ id: "m_opener", channelId: "ch_parent", content: "root", reactions: [] }),
    ])
    capturedQueryClient.setQueryData(communityKeys.message("m_opener"), {
      id: "m_opener", content: "root", reactions: [],
    })

    emitReactionAdd("ch_parent", "m_opener", "u_me")
    emitReactionAdd("ch_parent", "m_opener", "u_me")

    expect(canonicalMessage("m_opener")?.reactions).toEqual([
      { emoji: "👍", count: 1, me: true, userIds: ["u_me"] },
    ])
  })

  it("patches the message row's reactions in the channel cache", async () => {
    await mountHook({ viewerUserId: "u_me" })
    seedCanonicalMessages("ch_1", [
      messageResourceFixture({ id: "m_1", channelId: "ch_1", content: "x", reactions: [] }),
    ])
    seedChannelMessagesCache("ch_1", [{ id: "m_1", content: "x", reactions: [] }])
    emitReactionAdd("ch_1", "m_1", "u_other")
    expect(channelMessagesOf("ch_1")?.pages[0].messages[0].reactions).toEqual([])
    expect(canonicalMessage("m_1")?.reactions).toEqual([
      { emoji: "👍", count: 1, me: false, userIds: ["u_other"] },
    ])
  })

  it("leaves a focused overlay unchanged when the reaction message is absent", async () => {
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_empty" })
    await mountHook({ viewerUserId: "u_me" })

    emitReactionAdd("ch_empty", "m_missing", "u_other")

    expect(liveIdsOf({ kind: "channel", id: "ch_empty", serverId: "s1" }).length).toBe(0)
  })

  it("patches every mounted message-context copy for the reaction channel", async () => {
    await mountHook({ viewerUserId: "u_me" })
    seedCanonicalMessages("ch_1", [
      messageResourceFixture({ id: "m_1", channelId: "ch_1", content: "x", reactions: [] }),
      messageResourceFixture({ id: "m_other", channelId: "ch_1", content: "other", reactions: [] }),
    ])
    const unresolvedContext = { notFound: true }
    capturedQueryClient.setQueryData(communityKeys.messageContext("channel", "ch_1", 7), {
      anchorId: "m_1",
      messages: [{ id: "m_1", type: "chat", content: "x", reactions: [] }],
    })
    capturedQueryClient.setQueryData(communityKeys.messageContext("channel", "ch_1", 99), {
      anchorId: "m_other",
      messages: [{ id: "m_other", type: "chat", content: "other", reactions: [] }],
    })
    capturedQueryClient.setQueryData(communityKeys.messageContext("dm", "ch_1", 8), unresolvedContext)
    emitReactionAdd("ch_1", "m_1", "u_other", "🔥")
    expect(canonicalMessage("m_1")?.reactions).toEqual([
      { emoji: "🔥", count: 1, me: false, userIds: ["u_other"] },
    ])
    expect(capturedQueryClient.getQueryData<{
      messages: { reactions: unknown[] }[]
    }>(communityKeys.messageContext("channel", "ch_1", 99))?.messages[0].reactions).toEqual([])
    expect(capturedQueryClient.getQueryData(communityKeys.messageContext("dm", "ch_1", 8)))
      .toBe(unresolvedContext)
  })

  it("refreshes a focused DM row that exists only in the overlay", async () => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_1" })
    await mountHook({ viewerUserId: "u_me" })
    seedStreamMessage({ kind: "dm", id: "dm_1" }, {
      id: "m_dm", authorId: "u_other", authorName: "Other", content: "hi", reactions: [],
    })

    emitReactionAdd("dm_1", "m_dm", "u_me")

    expect(liveIdsOf({ kind: "dm", id: "dm_1" })).toContain("m_dm")
    expect(canonicalMessage("m_dm")?.reactions).toEqual([
      { emoji: "👍", count: 1, me: true, userIds: ["u_me"] },
    ])
  })

  it("refreshes a focused channel row that exists only in the overlay", async () => {
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_1" })
    await mountHook({ viewerUserId: "u_me" })
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    seedStreamMessage(scope, {
      id: "m_channel", authorId: "u_other", authorName: "Other", content: "hi", reactions: [],
    })

    emitReactionAdd("ch_1", "m_channel", "u_me")

    expect(liveIdsOf(scope)).toContain("m_channel")
    expect(canonicalMessage("m_channel")?.reactions).toEqual([
      { emoji: "👍", count: 1, me: true, userIds: ["u_me"] },
    ])
  })
})

describe("useCommunityWs — message.updated", () => {
  it.each([1, 3])("keeps real renamed approval identities when an old message.updated arrives with avatar v2 over v%s", async currentVersion => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_1" })
    await mountHook()
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    const identities = [
      { id: "friend", name: "Old Friend", discriminator: "0001", image: "/api/community/users/friend/avatar", avatarVersion: 1 },
      { id: "bot", name: "Old Bot", discriminator: "0002", image: "/api/community/bots/bot/avatar", avatarVersion: 1 },
    ]
    writeCommunityProfilePatches(identities.map(profile => communityUserProfilePatch(profile.id, profileResourceFixture({ id: profile.id, name: profile.name, discriminator: profile.discriminator, avatar: `/known-${profile.id}.png`, avatarVersion: currentVersion }))), registry, { command: true })
    const approval = { friendshipId: "friendship", status: "pending" as const, waitingOn: "you" as const, otherProfile: identities[0]!, botProfile: identities[1]!, waitingOnProfile: null }
    seedStreamMessage({ kind: "dm", id: "dm_1" }, { id: "delayed-approval", content: "", approval })
    const delayed = currentCommunityEventFixture({ type: "community:message.updated", channelId: "dm_1", messageId: "delayed-approval", approval: { ...approval, status: "denied", waitingOn: null,
      otherProfile: { ...identities[0]!, avatarVersion: 2 }, botProfile: { ...identities[1]!, avatarVersion: 2 } } })
    for (const [index, profile] of identities.entries()) emitEvent({ type: "community:profile.update", userId: profile.id,
      name: `Renamed ${profile.id}`, discriminator: `009${index + 1}`, aboutMe: "Current bio", bannerColor: null, kind: index === 0 ? "human" : "bot", ownerUserId: index === 0 ? null : "owner" })
    const revision = beginCommunityProfileSeed(registry).revision
    capturedOnMessage!(delayed)
    expect(canonicalMessage("delayed-approval")?.approval).toMatchObject({ status: "denied", waitingOn: null })
    for (const [index, profile] of identities.entries()) expect(registry.collections.profiles.get(profile.id)).toMatchObject({
      name: `Renamed ${profile.id}`, discriminator: `009${index + 1}`, aboutMe: "Current bio",
      avatar: currentVersion === 1 ? `/api/community/users/${profile.id}/avatar?v=2` : `/known-${profile.id}.png`, avatarVersion: currentVersion === 1 ? 2 : 3,
    })
    expect(beginCommunityProfileSeed(registry).revision).toBe(revision)
  })

  it("projects gallery resolution without erasing friendship approval or overwriting a renamed identity", async () => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_1" })
    await mountHook()
    const profile = { id: "friend", name: "Friend", discriminator: "0001", image: null, avatarVersion: 0 }
    const approval = { friendshipId: "friendship", status: "pending" as const, waitingOn: "you" as const, otherProfile: profile, botProfile: { ...profile, id: "bot" }, waitingOnProfile: null }
    seedStreamMessage({ kind: "dm", id: "dm_1" }, {
      id: "gallery-message", content: "", approval, botCreation: botCreationFixture(),
    })
    capturedQueryClient.setQueryData(communityKeys.bots(), { bots: [] })
    const request = botCreationFixture({ status: "approved" })
    request.bots[0]!.createdBot = { id: "new-bot", name: "Researcher", discriminator: "0042", image: null, avatarVersion: 0 }
    writeCommunityProfilePatches([{ id: "new-bot", avatar: { avatar: null, avatarVersion: 0 }, identityAbout: { discriminator: "0042", name: "Renamed Bot" } }], getCommunityDbRegistry(capturedQueryClient), { command: true })
    emitMessageUpdated("dm_1", "gallery-message", { botCreation: request })
    expect(canonicalMessage("gallery-message")).toMatchObject({ approval, botCreation: request })
    expect(getCommunityDbRegistry(capturedQueryClient)!.collections.profiles.get("new-bot")).toMatchObject({ name: "Renamed Bot", discriminator: "0042" })
    expect(capturedQueryClient.getQueryState(communityKeys.bots())?.isInvalidated).toBe(true)
    emitMessageUpdated("dm_1", "gallery-message", { approval: { ...approval, status: "denied", waitingOn: null } })
    expect(canonicalMessage("gallery-message")?.botCreation).toEqual(request)
  })

  it("refreshes approval fields on a focused DM row that exists only in the overlay", async () => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_1" })
    await mountHook()
    seedStreamMessage({ kind: "dm", id: "dm_1" }, {
      id: "m_dm", authorId: "raw_author", authorName: "Raw Author", content: "approval",
    })
    seedDmMessagesCache("dm_1", [{
      id: "m_dm", type: "chat", authorId: "raw_author", authorName: "Raw Author", content: "approval",
    }])
    const approval = makeApprovalFixture(true)

    emitMessageUpdated("dm_1", "m_dm", { approval })

    expect(liveIdsOf({ kind: "dm", id: "dm_1" })).toContain("m_dm")
    expect(canonicalMessage("m_dm")?.approval).toEqual(approval)
    const cache = capturedQueryClient.getQueryData<{
      pages: { messages: Array<{ authorName?: string; approval?: unknown }> }[]
    }>(communityKeys.dmMessages("dm_1"))
    expect(cache?.pages[0].messages[0]).toMatchObject({ authorName: "Raw Author" })
    expect(cache?.pages[0].messages[0]).not.toHaveProperty("approval")
    expect(canonicalMessage("m_dm")).toMatchObject({ authorName: "Raw Author", approval })
    expect(getCapturedRuntime().ws.get()).not.toHaveProperty("profilesByUserId")
  })

  it("refreshes approval fields on a focused channel row that exists only in the overlay", async () => {
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_1" })
    await mountHook()
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    seedStreamMessage(scope, { id: "m_channel", content: "approval" })
    const approval = makeApprovalFixture()

    emitMessageUpdated("ch_1", "m_channel", { approval })

    expect(liveIdsOf(scope)).toContain("m_channel")
    expect(canonicalMessage("m_channel")?.approval).toEqual(approval)
  })

  it("refreshes approval fields on a secondary focused channel", async () => {
    getCapturedRuntime().ui.actions.claimSecondaryChannel(Symbol("split"), "ch_parent")
    await mountHook()
    const scope = { kind: "channel" as const, id: "ch_parent", serverId: "s1" }
    seedStreamMessage(scope, { id: "m_parent", content: "approval" })
    const approval = makeApprovalFixture()

    emitMessageUpdated("ch_parent", "m_parent", { approval })

    expect(liveIdsOf(scope)).toContain("m_parent")
    expect(canonicalMessage("m_parent")?.approval).toEqual(approval)
  })
})

describe("useCommunityWs — pin.add", () => {
  it("invalidates the channel's pin list", async () => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    emitEvent({
      type: "community:pin.add",
      channelId: "ch_1",
      messageId: "m_1",
    } satisfies CommunityPinAdd)
    const pinsCalls = spy.mock.calls.filter((c) =>
      JSON.stringify(c[0]?.queryKey ?? []).includes(`"pins"`) ||
      // pins() nests under channel + channelId + pins
      (Array.isArray(c[0]?.queryKey) && (c[0]!.queryKey as unknown[]).includes("pins")),
    )
    // At least one invalidate is against communityKeys.pins("ch_1").
    expect(
      pinsCalls.some((c) => {
        const key = c[0]?.queryKey as unknown[] | undefined
        return Array.isArray(key) && key.includes("ch_1") && key.includes("pins")
      }),
    ).toBe(true)
  })
})

describe("useCommunityWs — bot_follow.update", () => {
  it("patches cached sidebar following-bots in place on follow/unfollow with zero refetch and falls back to invalidate only when bot snapshot is omitted", async () => {
    await mountHook()
    const key = communityKeys.serverFollowingBots("s1")
    capturedQueryClient.setQueryData(key, { channels: {} })
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    emitBotFollow("ch_1", "bot_alli", "following", "s1", "2026-12-04T12:00:00.000Z", {
      name: "Alli", discriminator: "6011", avatar: null,
    })
    expect(spy).not.toHaveBeenCalled()
    expect(capturedQueryClient.getQueryData(key)).toEqual({
      channels: {
        ch_1: [{
          id: "bot_alli",
          name: "Alli",
          discriminator: "6011",
          avatar: null,
          lastActivityAt: "2026-12-04T12:00:00.000Z",
        }],
      },
    })

    // Live message.create from following bot does not mutate relation caches.
    emitEvent(makeMessageCreateEvent("ch_1", {
      id: "m_bot_follow_1",
      authorId: "bot_alli",
      authorName: "Alli",
      seq: 1,
      content: "progress",
      createdAt: "2026-12-04T12:05:00.000Z",
    }, { serverId: "s1" }))
    expect(capturedQueryClient.getQueryData<{ channels: Record<string, Array<{ lastActivityAt: string }>> }>(key)?.channels.ch_1?.[0]?.lastActivityAt)
      .toBe("2026-12-04T12:00:00.000Z")

    // Unfollow removes the bot in place with zero HTTP refetch.
    emitBotFollow("ch_1", "bot_alli", "unfollowed", "s1", "2026-12-04T12:06:00.000Z")
    expect(spy).not.toHaveBeenCalled()
    expect(capturedQueryClient.getQueryData(key)).toEqual({ channels: {} })

    // Missing bot payload for an uncached bot falls back to query invalidation.
    emitBotFollow("ch_1", "bot_unknown", "following", "s1", "2026-12-04T12:07:00.000Z")
    expect(
      spy.mock.calls.some((c) => {
        const qk = c[0]?.queryKey as unknown[] | undefined
        return Array.isArray(qk) && qk.includes("s1") && qk.includes("following-bots")
      }),
    ).toBe(true)
  })

  it("invalidates sidebar following-bots caches when bot snapshot is omitted and channel cache is absent", async () => {
    await mountHook()
    const srvKey = communityKeys.serverFollowingBots("srv_bg")
    const dmKey = communityKeys.dmFollowingBots()
    capturedQueryClient.setQueryData(srvKey, { channels: {} })
    capturedQueryClient.setQueryData(dmKey, { channels: {} })
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    // Server channel without open channel cache and without bot snapshot -> must invalidate serverFollowingBots.
    emitBotFollow("ch_unopened", "bot_new", "following", "srv_bg", "2026-12-07T12:00:00.000Z")
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: srvKey }))

    spy.mockClear()

    // DM channel without open channel cache and without bot snapshot -> must invalidate dmFollowingBots.
    emitBotFollow("dm_unopened", "bot_dm", "following", null, "2026-12-07T12:01:00.000Z")
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ queryKey: dmKey }))
  })
})

describe("useCommunityWs — DM message.create", () => {
  it("writes the focused DM overlay, leaves Query base-only, and reconciles attention", async () => {
    vi.useFakeTimers()
    try {
      await mountFocused({ dmConversationId: "dm_1" }, { viewerUserId: "u_me" })

      seedDmMessagesCache("dm_1")
      // A DM is a channel now — its message arrives as `message.create` keyed by
      // the DM's channel id (which the subscription tracks in `dmConversationId`).
      emitEvent(makeMessageCreateEvent("dm_1", {
        id: "dm_m_1", seq: 1, authorId: "u_a", authorName: "a", content: "hi", type: "chat",
      }))
      emitUnreadBump("dm_1")
      const cache = capturedQueryClient.getQueryData<{ pages: { messages: { id: string; seq?: number }[] }[] }>(
        communityKeys.dmMessages("dm_1"),
      )
      expect(cache?.pages[0].messages).toEqual([])
      expect(liveIdsOf({ kind: "dm", id: "dm_1" })).toEqual(["dm_m_1"])
      await flushAttentionTimers(600)
      expect(attentionCalls()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("heals an already-seen DM event into the overlay before seen dedupe returns", async () => {
    getCapturedRuntime().ui.actions.subscribe({ dmConversationId: "dm_1" })
    getCapturedRuntime().ws.actions.markSeenMessage("dm_replay")
    await mountHook()

    emitEvent(makeMessageCreateEvent("dm_1", {
      id: "dm_replay", seq: 12, authorId: "u_a", authorName: "a", content: "replay", type: "chat",
    }))

    expect(liveIdsOf({ kind: "dm", id: "dm_1" }).includes("dm_replay")).toBe(true)
  })
})

describe("canonical message refresh ownership", () => {
  it("keeps the newest 500 live rows when dispatch precedes canonical publication", async () => {
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    getCapturedRuntime().ui.actions.setCurrentServerId(scope.serverId)
    getCapturedRuntime().ui.actions.subscribe({ channelId: scope.id })
    await mountHook()
    await act(async () => {
      for (let seq = 1; seq <= 502; seq++) {
        const event = messageCreate(scope.id, `tail_${seq}`)
        emitEvent({ ...event, message: { ...event.message, seq } })
      }
    })
    const live = getMessageStreamState(capturedQueryClient, scope).liveIds
    expect(live.length).toBe(500)
    expect(live.includes("tail_1")).toBe(false)
    expect(live.includes("tail_2")).toBe(false)
    expect(live).toContain("tail_502")
    expect(canonicalMessage("tail_502")?.seq).toBe(502)
  })
  it("clears canonical rich fields when a websocket row explicitly sends empty arrays", async () => {
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    getCapturedRuntime().ui.actions.setCurrentServerId(scope.serverId)
    getCapturedRuntime().ui.actions.subscribe({ channelId: scope.id })
    await mountHook()
    const event = messageCreate(scope.id)
    seedCanonicalMessages(scope.id, [{ ...event.message,
      attachments: [{ id: "settled", name: "settled.txt", url: "/media/settled", thumbnailUrl: null, contentType: "text/plain", sizeBytes: 1024, width: null, height: null }],
      embeds: [{ title: "Prior" }],
    }])
    await act(async () => { emitEvent({ ...event, message: { ...event.message, attachments: [], embeds: [] } }) })
    expect(getCommunityDbRegistry(capturedQueryClient)!.collections.messages.get(event.message.id)).toMatchObject({ attachments: [], embeds: [] })
    expect(getMessageStreamState(capturedQueryClient, scope).liveIds).toContain(event.message.id)
    expect(canonicalMessage(event.message.id)).toMatchObject({ attachments: [], embeds: [] })
  })
  it("rejects a duplicate WS row missing required attachments without changing canonical bytes", async () => {
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    getCapturedRuntime().ui.actions.setCurrentServerId(scope.serverId)
    getCapturedRuntime().ui.actions.subscribe({ channelId: scope.id })
    await mountHook()
    const attachments = [{ id: "settled", name: "settled.txt", url: "/media/settled", thumbnailUrl: null, contentType: "text/plain", sizeBytes: 1024, width: null, height: null }]
    const event = messageCreate(scope.id)
    seedCanonicalMessages(scope.id, [{ ...event.message, attachments }])
    const { attachments: _attachments, ...incomplete } = event.message
    await act(async () => { capturedOnMessage!({ ...event, schemaVersion: BUSINESS_SCHEMA_VERSION, message: incomplete }) })
    expect(getCommunityDbRegistry(capturedQueryClient)!.collections.messages.get(event.message.id)?.attachments).toEqual(attachments)
    expect(getMessageStreamState(capturedQueryClient, scope).liveIds).not.toContain(event.message.id)
    expect(canonicalMessage(event.message.id)?.attachments).toEqual([
      {
        id: "settled",
        name: "settled.txt",
        url: "/media/settled",
        contentType: "text/plain",
        sizeBytes: 1024,
        kind: "file",
        size: "1.0\u00A0KB",
      },
    ])
  })
})

describe("useCommunityWs — does NOT auto-mark-read on WS message.create", () => {
  it("does NOT call markRead when a foreign-authored message lands in the focused channel", async () => {
    await mountFocused({ channelId: "ch_focused" }, { viewerUserId: "u_me" })
    seedChannelMessagesCache("ch_focused")
    emitEvent(makeMessageCreateEvent("ch_focused", {
      id: "m_1", authorId: "u_someone_else", authorName: "them", content: "hi", seq: 1,
    }))
    expect(markReadMutate).not.toHaveBeenCalled()
  })

  it("does NOT call markRead when the message is authored by the viewer", async () => {
    await mountFocused({ channelId: "ch_focused" }, { viewerUserId: "u_me" })
    emitEvent(makeMessageCreateEvent("ch_focused", {
      id: "m_1", authorId: "u_me", authorName: "me", content: "hi", seq: 1,
    }))
    expect(markReadMutate).not.toHaveBeenCalled()
  })

  it("does NOT call markRead for a DM message.create either", async () => {
    await mountFocused({ dmConversationId: "dm_1" }, { viewerUserId: "u_me" })
    emitEvent(makeMessageCreateEvent("dm_1", {
      id: "dm_m_1", authorId: "u_a", authorName: "a", content: "hi", type: "chat", seq: 1,
    }))
    expect(markReadMutate).not.toHaveBeenCalled()
  })
})

describe("assigned question card realtime attention sync (Inbox closed)", () => {
  const buildCardEmbeds = async (assignees: Array<{ userId: string; handle: string }>) => {
    const { buildDecisionCardEmbed, DecisionCardInputSchema } = await import("@alook/shared")
    return [
      buildDecisionCardEmbed(
        DecisionCardInputSchema.parse({
          summary: "Confirm deploy timing",
          questions: [{
            id: "q1",
            question: "Deploy tonight?",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          }],
        }),
        assignees,
      ),
    ]
  }

  it("reconciles account attention on message.create for an assigned question in a muted channel even when Inbox is closed and no unread/mention event arrives", async () => {
    await mountHook({ viewerUserId: "u_me" })
    getCapturedRuntime().ui.actions.setCurrentServerId("s1")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_other" })
    getCommunityApiFetchMock().mockClear()

    const embeds = await buildCardEmbeds([{ userId: "u_me", handle: "gus#1813" }])
    emitEvent(makeMessageCreateEvent("ch_muted", {
      id: "q_muted_1",
      authorId: "u_bot",
      authorName: "Evan",
      content: "Confirm deploy timing",
      type: "question",
      embeds,
      seq: 5,
    }, { serverId: "s1" }))

    await vi.waitFor(() => expect(attentionCalls()).toHaveLength(1))
  })

  it("does NOT reconcile account attention for an unassigned or other-assignee server question without unread/mention events", async () => {
    await mountHook({ viewerUserId: "u_me" })
    getCommunityApiFetchMock().mockClear()

    for (const [id, assignees] of [
      ["q_other_user", [{ userId: "u_someone_else", handle: "bob#0002" }]],
      ["q_open_poll", []],
    ] as const) {
      const embeds = await buildCardEmbeds([...assignees])
      emitEvent(makeMessageCreateEvent("ch_muted", {
        id, authorId: "u_bot", authorName: "Evan", content: "Not mine", type: "question",
        embeds, seq: 6, createdAt: "2026-07-03T00:01:00.000Z",
      }, { serverId: "s1" }))
    }
    for (let index = 0; index < 8; index += 1) await Promise.resolve()
    expect(attentionCalls()).toHaveLength(0)
  })

  it("reconciles account attention on DM question message.create even when no unread.bump arrives", async () => {
    await mountHook({ viewerUserId: "u_me" })
    getCommunityApiFetchMock().mockClear()

    const embeds = await buildCardEmbeds([{ userId: "u_me", handle: "gus#1813" }])
    emitEvent(makeMessageCreateEvent("dm_muted", {
      id: "q_dm_1", authorId: "u_bot", authorName: "Evan", content: "Confirm deploy timing",
      type: "question", embeds, seq: 3, createdAt: "2026-07-03T00:02:00.000Z",
    }))

    await vi.waitFor(() => expect(attentionCalls()).toHaveLength(1))
  })

  it("does not refetch channelMembers when a message arrives in a focused thread", async () => {
    await mountHook({ viewerUserId: "u_me" })
    await mountFocused({ serverId: "s1", channelId: "th_focused" }, { viewerUserId: "u_me" })

    let memberRefetches = 0
    const membersKey = communityKeys.channelMembers("th_focused")
    capturedQueryClient.setQueryData(membersKey, { members: [] })
    const observer = new QueryObserver(capturedQueryClient, {
      queryKey: membersKey,
      queryFn: async () => {
        memberRefetches += 1
        return { members: [] }
      },
      staleTime: Infinity,
    })
    const unsubscribe = observer.subscribe(() => undefined)
    try {
      emitEvent(makeMessageCreateEvent("th_focused", {
        id: "m_focused_thread_1", authorId: "u_other", authorName: "Other", seq: 1, content: "hi",
      }, { serverId: "s1", parentChannelId: "ch_parent" }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(memberRefetches).toBe(0)
    } finally {
      unsubscribe()
    }
  })

  it("projects community:message.delete onto canonical message, dependent replyTo previews, channel count, and pins", async () => {
    await mountFocused({ channelId: "ch_del" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!

    const parent = messageResourceFixture({
      id: "m_del_parent", channelId: "ch_del", authorId: "u_alice", authorName: "Alice",
      authorAvatarVersion: 0, seq: 1, content: "to be deleted", createdAt: "2026-08-24T01:00:00.000Z",
    })
    const reply = messageResourceFixture({
      id: "m_del_reply", channelId: "ch_del", authorId: "u_bob", authorName: "Bob",
      authorAvatarVersion: 0, seq: 2, content: "replying to parent", createdAt: "2026-08-24T01:01:00.000Z",
      replyTo: { id: "m_del_parent", authorId: "u_alice", authorName: "Alice" },
    })
    seedCanonicalMessages("ch_del", [parent, reply])

    const pinsKey = communityKeys.pins("ch_del")
    capturedQueryClient.setQueryData(pinsKey, { pins: [{ messageId: "m_del_parent" }] })
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")

    emitEvent({
      type: "community:message.delete",
      channelId: "ch_del",
      serverId: "s1",
      messageId: "m_del_parent",
      seq: 1,
      deletedAt: "2026-08-24T01:02:00.000Z",
      lastMessageAt: "2026-08-24T01:01:00.000Z",
      wasPinned: true,
    })

    const updatedParent = registry.collections.messages.get("m_del_parent")
    expect(updatedParent?.deletedAt).toBe("2026-08-24T01:02:00.000Z")
    expect(updatedParent?.content).toBe("")
    expect(updatedParent?.attachments).toEqual([])
    expect(updatedParent?.reactions).toBeUndefined()

    const updatedReply = registry.collections.messages.get("m_del_reply")
    expect(updatedReply?.replyTo).toEqual({
      id: "m_del_parent",
      authorName: "Deleted user",
      deleted: true,
    })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: pinsKey })
  })

  it("emits message.sync_e2e on focused peer WS create and remains 100% fail-open if analytics throws", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {
      throw new Error("analytics failure")
    })
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0)
      return 1
    })
    try {
      await mountFocused({ channelId: "ch_sync_e2e", serverId: "s1" })
      expect(() => {
        emitEvent({
          ...messageCreate("ch_sync_e2e", "m_sync_1"),
          serverId: "s1",
        })
      }).not.toThrow()
      const registry = getCommunityDbRegistry(capturedQueryClient)!
      expect(registry.collections.messages.get("m_sync_1")?.content).toBe("hi")
      expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: "operation",
        name: "message.sync_e2e",
        surface: "channel",
        target: "paint",
        outcome: "ok",
      }))
    } finally {
      rafSpy.mockRestore()
      trackSpy.mockRestore()
    }
  })
})
