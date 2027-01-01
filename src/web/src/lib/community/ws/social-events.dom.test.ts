import { getCapturedRuntime } from "../../../test/community-ws/test-harness"
import {
  currentCommunityEventFixture,
  dmListRowFixture,
  messageResourceFixture,
} from "@/test/community-resource-fixtures"
import { conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  CommunityFriendBlock,
  CommunityMentionCreate,
  CommunityWsEvent,
} from "@alook/shared"
import {
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatch,
  prepareCommunityDeliveryEvents,
} from "@alook/shared"
import { getMessageStreamState } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import {
  registerInboxReadReservationSurface,
  releaseInboxReadReservationSurface,
} from "@/hooks/community/inbox-read-reservation"
import { act } from "@/test/react-dom-harness"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, ingestDms, publishCommunityMessages } from "@/lib/community-db/sync"
import { channelMetadataOptions, captureChannelMetadataToken, isChannelMetadataTokenCurrent } from "@/lib/community/channels/channel-metadata"
import {
  capturedOnMessage,
  capturedQueryClient,
  cleanupCommunityWsHarness,
  getCommunityApiFetchMock,
  messageCreate,
  mountHook,
  resetCommunityWsHarness,
  resetHookMemoization,
  unreadBump,
  seedCanonicalMessages,
  canonicalMessage,
} from "../../../test/community-ws/test-harness"

const desktopMode = vi.hoisted(() => ({ value: true }))
const webNotifEnabled = vi.hoisted(() => ({ value: false }))
const notificationMocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  show: vi.fn(async () => undefined),
  dismissConversation: vi.fn(async () => undefined),
  clearDesktop: vi.fn(async () => undefined),
  showWeb: vi.fn(async () => undefined),
  dismissWebConversation: vi.fn(async () => undefined),
  clearWeb: vi.fn(async () => undefined),
}))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return { ...actual, isDesktop: vi.fn(() => desktopMode.value) }
})
vi.mock("@/lib/community/notifications/system-notification-candidate", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/community/notifications/system-notification-candidate")
  >("@/lib/community/notifications/system-notification-candidate")
  notificationMocks.resolve.mockImplementation(actual.resolveSystemNotificationCandidate)
  return {
    ...actual,
    resolveSystemNotificationCandidate: notificationMocks.resolve,
  }
})
vi.mock("@/lib/community/notifications/desktop-system-notification", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/notifications/desktop-system-notification")>(
    "@/lib/community/notifications/desktop-system-notification",
  )
  return {
    ...actual,
    resolveDesktopSystemNotificationCandidate: notificationMocks.resolve,
    showDesktopSystemNotification: notificationMocks.show,
    dismissDesktopSystemNotificationConversation: notificationMocks.dismissConversation,
    clearDesktopSystemNotificationsForViewer: notificationMocks.clearDesktop,
  }
})
vi.mock("@/lib/community/notifications/web-system-notification", async () => {
  const actual = await vi.importActual<typeof import("@/lib/community/notifications/web-system-notification")>(
    "@/lib/community/notifications/web-system-notification",
  )
  return {
    ...actual,
    isWebNotificationsEnabled: vi.fn(() => webNotifEnabled.value),
    showWebSystemNotification: notificationMocks.showWeb,
    dismissWebSystemNotificationConversation: notificationMocks.dismissWebConversation,
    clearWebSystemNotificationsForViewer: notificationMocks.clearWeb,
  }
})

beforeEach(async () => {
  desktopMode.value = true
  webNotifEnabled.value = false
  await resetCommunityWsHarness()
})
afterEach(cleanupCommunityWsHarness)

async function batchFor(messageId: string, events: readonly CommunityWsEvent[]) {
  const operationId = await deriveCommunityDeliveryOperationId(messageId)
  const prepared = await prepareCommunityDeliveryEvents(events)
  if (!prepared.ok) throw new Error("bundle fixture must prepare")
  const encoded = await encodeCommunityBrowserEventBatch({
    operationId,
    operationDigest: prepared.prepared.digest,
    events,
  })
  if (!encoded.ok) throw new Error("bundle fixture must encode")
  return encoded.batch
}

describe("useCommunityWs — account unread projection", () => {
  function serverDetailFixture(channelId: string) {
    return {
      id: "srv_open",
      name: "Server",
      description: "",
      icon: null,
      ownerId: "u_owner",
      categories: [{
        id: "cat_A",
        name: "Category A",
        channels: [{
          id: channelId,
          name: "random",
          type: "text",
          active: false,
          unread: false,
        }],
      }],
    }
  }

  it("notifies only when message.create and the viewer's unread.bump share one bundle", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const create = messageCreate("dm_1", "message_1")
    capturedOnMessage!(await batchFor("message_1", [
      create,
      unreadBump("dm_1", "u_me"),
    ]))

    await vi.waitFor(() => expect(notificationMocks.show).toHaveBeenCalledOnce())
    expect(notificationMocks.show).toHaveBeenCalledWith(expect.objectContaining({
      viewerUserId: "u_me",
      target: {
        kind: "dm",
        channelId: "dm_1",
        messageId: "message_1",
        seq: 1,
      },
    }))
  })

  it("does not notify for an orphan unread.bump", async () => {
    await mountHook({ viewerUserId: "u_me" })
    capturedOnMessage!(currentCommunityEventFixture(unreadBump("dm_1", "u_me")))
    expect(notificationMocks.show).not.toHaveBeenCalled()
  })

  it("does not resolve native copy outside the desktop shell", async () => {
    desktopMode.value = false
    await mountHook({ viewerUserId: "u_me" })
    capturedOnMessage!(await batchFor("message_1", [
      messageCreate("dm_1", "message_1"),
      unreadBump("dm_1", "u_me"),
    ]))

    expect(notificationMocks.resolve).not.toHaveBeenCalled()
    expect(notificationMocks.show).not.toHaveBeenCalled()
  })

  it("keeps a native-copy resolution rejection fail-closed", async () => {
    notificationMocks.resolve.mockRejectedValueOnce(new Error("metadata unavailable"))
    await mountHook({ viewerUserId: "u_me" })
    capturedOnMessage!(await batchFor("message_1", [
      messageCreate("dm_1", "message_1"),
      unreadBump("dm_1", "u_me"),
    ]))

    await vi.waitFor(() => expect(notificationMocks.resolve).toHaveBeenCalledOnce())
    expect(notificationMocks.show).not.toHaveBeenCalled()
  })

  it("syncs focused content without refreshing notification surfaces", async () => {
    vi.useFakeTimers()
    try {
      await mountHook({ viewerUserId: "u_me" })
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_open")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_focused" })
      resetHookMemoization()
      await mountHook({ viewerUserId: "u_me" })
      const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")

      capturedOnMessage!(currentCommunityEventFixture(messageCreate("ch_focused")))
      await vi.advanceTimersByTimeAsync(500)

      expect(getMessageStreamState(capturedQueryClient, {
        kind: "channel",
        id: "ch_focused",
        serverId: "s1",
      }).liveIds.includes("m_1")).toBe(true)
      expect(invalidateSpy.mock.calls.some((call) => (
        (call[0]?.queryKey as unknown[] | undefined)?.includes("inbox")
      ))).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("useCommunityWs — friend + mention → invalidate", () => {
  it.each<CommunityWsEvent>([
    {
      type: "community:friend.request",
      friendship: {
        id: "f_1",
        requesterId: "u_a",
        addresseeId: "u_b",
        status: "pending",
        createdAt: "2026-07-03T00:00:00.000Z",
      },
    },
    { type: "community:friend.accept", friendshipId: "f_1" },
    { type: "community:friend.reject", friendshipId: "f_1" },
    { type: "community:friend.remove", friendshipId: "f_1" },
    { type: "community:friend.block", userId: "u_a" },
    { type: "community:friend.unblock", userId: "u_a" },
  ])("$type invalidates Friends and reconciles canonical attention once", async (event) => {
    await mountHook()
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedOnMessage!(currentCommunityEventFixture(event))
    await vi.waitFor(() => expect(getCommunityApiFetchMock()).toHaveBeenCalledWith(
      "/api/community/users/me/attention",
      expect.objectContaining({ signal: expect.anything() }),
    ))
    const friendCalls = spy.mock.calls.filter((call) => (
      JSON.stringify(call[0]?.queryKey) === JSON.stringify(communityKeys.friends())
    ))
    expect(friendCalls).toHaveLength(1)
    expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => (
      path === "/api/community/users/me/attention"
    ))).toHaveLength(1)
  })

  it("friend.block evicts cached DM reactor identities", async () => {
    await mountHook()
    capturedQueryClient.setQueryData(communityKeys.reactionDetails("dm_message"), {
      messageId: "dm_message",
      scope: { kind: "dm", channelId: "dm_1" },
      actors: [],
    })
    capturedQueryClient.setQueryData(communityKeys.reactionDetails("server_message"), {
      messageId: "server_message",
      scope: { kind: "server", serverId: "server_1", channelId: "channel_1" },
      actors: [],
    })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.block",
      userId: "blocked_1",
    } satisfies CommunityFriendBlock))
    expect(capturedQueryClient.getQueryState(communityKeys.reactionDetails("dm_message"))).toBeUndefined()
    expect(capturedQueryClient.getQueryState(communityKeys.reactionDetails("server_message"))).toBeDefined()
  })

  it.each([false, true])("retires a visible DM and late reads with viewer-owned Block=%s, preserving siblings", async (blockedByViewer) => {
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    ingestDms(registry, { conversations: ["u_a", "u_other"].map((userId) => dmListRowFixture({
      id: `dm_${userId}`, userId, name: userId, discriminator: "0001", avatar: "A", avatarVersion: 0,
      status: "offline" as const, preview: "old private preview",
    }, "u_me")) })
    seedCanonicalMessages("dm_u_a", [
      messageResourceFixture({ id: "private", channelId: "dm_u_a", content: "private body" }),
    ])
    seedCanonicalMessages("dm_u_other", [
      messageResourceFixture({ id: "other", channelId: "dm_u_other", content: "other body" }),
    ])
    const baseMetadata = conversationEntryFromChannel({
      id: "dm_u_a",
      serverId: null,
      name: null,
      type: "dm",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: null,
      createdAt: "2026-10-08T00:00:00Z",
    }, "u_me")
    const metadata = { ...baseMetadata, peer: { ...baseMetadata.peer!, id: "u_a" } }
    const api = getCommunityApiFetchMock()
    const original = api.getMockImplementation()!
    api.mockImplementation((...args: unknown[]) => args[0] === "/api/community/channels/dm_u_a/messages?entry=1&window=tail&includeRefs=1" ? Promise.resolve(metadata) : original(...args))
    await capturedQueryClient.query(channelMetadataOptions(capturedQueryClient, null, "dm_u_a"))
    const proof = captureCommunityLiveSnapshotToken(capturedQueryClient)
    const oldMetadata = captureChannelMetadataToken(capturedQueryClient, "dm_u_a")
    expect(isChannelMetadataTokenCurrent(oldMetadata)).toBe(true)
    expect(canonicalMessage("private")?.content).toBe("private body")
    let release!: (value: typeof metadata) => void
    const held = new Promise<typeof metadata>((resolve) => { release = resolve })
    api.mockImplementation((...args: unknown[]) => args[0] === "/api/community/channels/dm_u_a/messages?entry=1&window=tail&includeRefs=1" ? held : original(...args))
    const pending = capturedQueryClient.query({ ...channelMetadataOptions(capturedQueryClient, null, "dm_u_a"), staleTime: 0 }).catch((error: unknown) => error)
    await vi.waitFor(() => expect(api.mock.calls.filter(([path]) => path === "/api/community/channels/dm_u_a/messages?entry=1&window=tail&includeRefs=1")).toHaveLength(2))
    act(() => {
      getCapturedRuntime().ui.actions.setCurrentChannelId("dm_u_a")
      getCapturedRuntime().ui.setState((state) => ({ ...state, subscription: { dmConversationId: "dm_u_a" } }))
    })
    await mountHook({ viewerUserId: "u_me" })
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:friend.block", userId: "u_a", ...(blockedByViewer ? { blockedByViewer: true } : {}) }))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_a", null)).toBe(true)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_other", null)).toBe(false)
    expect(isChannelMetadataTokenCurrent(oldMetadata)).toBe(false)
    expect(registry.collections.messages.has("private")).toBe(false)
    expect(registry.collections.messages.get("other")?.content).toBe("other body")
    expect(registry.collections.channels.get("dm_u_a")?.preview).toBe("")
    expect(registry.collections.channelMemberships.has("dm_u_a:u_a:access")).toBe(true)
    expect(registry.collections.friendships.has("blocked:u_a")).toBe(blockedByViewer)
    expect(getCapturedRuntime().ui.get().subscription.dmConversationId).toBeUndefined()
    expect(() =>
      publishCommunityMessages(capturedQueryClient, {
        channelId: "dm_u_a",
        messages: [messageResourceFixture({
          id: "late",
          channelId: "dm_u_a",
          content: "late body",
          type: "chat",
          seq: 2,
        })],
        profiles: [],
        proof: { token: proof },
      }),
    ).toThrow("Stale community live snapshot")
    capturedOnMessage!(currentCommunityEventFixture(messageCreate("dm_u_a", "late-ws")))
    expect(registry.collections.messages.has("late-ws")).toBe(false)
    await act(async () => { release(metadata); await pending })
    expect(registry.collections.messages.has("private")).toBe(false)
  })

  it("does not retire the focused DM for an unrelated block or a retired provider", async () => {
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    ingestDms(registry, { conversations: [dmListRowFixture({ id: "dm_keep", userId: "peer", name: "Peer", discriminator: "0001", avatar: "P", avatarVersion: 0, status: "offline", preview: "keep" }, "u_me")] })
    seedCanonicalMessages("dm_keep", [
      messageResourceFixture({ id: "keep", channelId: "dm_keep", content: "keep body" }),
    ])
    await mountHook({ viewerUserId: "u_me" })
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:friend.block", userId: "unrelated" }))
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:friend.block", userId: "u_me" }))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_keep", null)).toBe(false)
    act(() => getCapturedRuntime().lifecycle.setState((state) => ({ active: false, generation: state.generation + 1 })))
    capturedOnMessage!(currentCommunityEventFixture({ type: "community:friend.block", userId: "peer" }))
    expect(registry.collections.messages.get("keep")?.content).toBe("keep body")
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_keep", null)).toBe(false)
  })

  it("friend.block evicts an unresolved reaction-details request", async () => {
    await mountHook()
    const key = communityKeys.reactionDetails("pending_message")
    void capturedQueryClient.query({
      queryKey: key,
      queryFn: () => new Promise(() => undefined),
    }).catch(() => undefined)
    expect(capturedQueryClient.getQueryState(key)).toBeDefined()

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.block",
      userId: "blocked_1",
    } satisfies CommunityFriendBlock))

    expect(capturedQueryClient.getQueryState(key)).toBeUndefined()
  })

  it("coalesces mention.create through the canonical attention owner", async () => {
    vi.useFakeTimers()
    try {
      await mountHook({ viewerUserId: "u_1" })
      const event: CommunityMentionCreate = {
        type: "community:mention.create",
        userId: "u_1",
        messageId: "m_1",
        authorName: "A",
      }
      capturedOnMessage!(currentCommunityEventFixture(event))
      await vi.advanceTimersByTimeAsync(500)
      expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => (
        path === "/api/community/users/me/attention"
      ))).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("mention.create leaves server structure untouched", async () => {
    await mountHook({ viewerUserId: "u_1" })
    const spy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    const event: CommunityMentionCreate = {
      type: "community:mention.create",
      userId: "u_1",
      messageId: "m_1",
      authorName: "A",
    }
    capturedOnMessage!(currentCommunityEventFixture(event))
    expect(spy.mock.calls.filter((call) => {
      const key = call[0]?.queryKey as unknown[] | undefined
      return key?.length === 2 && key[0] === "community" && key[1] === "servers"
    })).toHaveLength(0)
  })

  it("dismisses native notifications when multi-device read_state.advanced advances a channel", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    ingestDms(registry, {
      conversations: [dmListRowFixture({ id: "dm_sync", userId: "u_peer", name: "Sync Peer" }, "u_me")],
    })
    const fetchMock = getCommunityApiFetchMock()
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((...args: unknown[]) => {
      if (args[0] === "/api/community/users/me/read-state") {
        return Promise.resolve({
          revision: 5,
          readStates: [{
            channelId: "dm_sync",
            lastReadMessageId: "m_9",
            lastReadAt: "2026-10-01T00:00:00.000Z",
            lastReadSeq: 9,
          }],
        })
      }
      return original(...args)
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:read_state.advanced",
      revision: 5,
      inboxChanged: true,
    }))

    await vi.waitFor(() => {
      expect(notificationMocks.dismissConversation).toHaveBeenCalledWith("u_me", {
        kind: "dm",
        channelId: "dm_sync",
      })
    })
  })

  it("never triggers desktop system notifications for passive unread.bump batches", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const passiveCreate = messageCreate("dm_1", "m_passive")
    await capturedOnMessage!(await batchFor("m_passive", [
      passiveCreate,
      { ...unreadBump("dm_1", "u_me"), passive: true },
    ]))
    await Promise.resolve()
    await Promise.resolve()
    expect(notificationMocks.resolve).not.toHaveBeenCalled()
    expect(notificationMocks.show).not.toHaveBeenCalled()

    // Control: the identical non-passive batch in the same harness DOES notify,
    // proving removing `!event.passive` fails this test.
    const activeCreate = messageCreate("dm_1", "m_active")
    await capturedOnMessage!(await batchFor("m_active", [
      activeCreate,
      unreadBump("dm_1", "u_me"),
    ]))
    await vi.waitFor(() => expect(notificationMocks.show).toHaveBeenCalledOnce())
  })

  it("does not defer unread.bump attention reconcile for secondary-only secondaryChannelId focus", async () => {
    vi.useFakeTimers()
    let parentLease: ReturnType<typeof registerInboxReadReservationSurface> | null = null
    let childLease: ReturnType<typeof registerInboxReadReservationSurface> | null = null
    try {
      act(() => {
        getCapturedRuntime().ui.setState((state) => ({
          ...state,
          subscription: { channelId: "child_1", secondaryChannelId: "parent_1" },
        }))
      })
      await mountHook({ viewerUserId: "u_me" })
      parentLease = registerInboxReadReservationSurface(capturedQueryClient, "parent_1", vi.fn(), {
        isDeferralReadable: () => true,
      })
      childLease = registerInboxReadReservationSurface(capturedQueryClient, "child_1", vi.fn(), {
        isDeferralReadable: () => true,
      })
      const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
      const attentionInvalidations = () => invalidateSpy.mock.calls.filter((call) => (
        JSON.stringify(call[0]?.queryKey) === JSON.stringify(communityKeys.accountAttention())
      ))

      // Secondary-only channel must NOT defer attention reconciliation.
      await capturedOnMessage!(await batchFor("m_parent_1", [
        messageCreate("parent_1", "m_parent_1"),
        unreadBump("parent_1", "u_me"),
      ]))
      await vi.advanceTimersByTimeAsync(500)
      expect(attentionInvalidations()).toHaveLength(1)

      // Control: primary focused channel with a readable reservation DOES defer.
      invalidateSpy.mockClear()
      await capturedOnMessage!(await batchFor("m_child_1", [
        messageCreate("child_1", "m_child_1"),
        unreadBump("child_1", "u_me"),
      ]))
      await vi.advanceTimersByTimeAsync(500)
      expect(attentionInvalidations()).toHaveLength(0)
    } finally {
      if (parentLease) releaseInboxReadReservationSurface(parentLease)
      if (childLease) releaseInboxReadReservationSurface(childLease)
      vi.useRealTimers()
    }
  })

  it("invalidates message mark queries on community:message_mark.changed", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const invalidateSpy = vi.spyOn(capturedQueryClient, "invalidateQueries")
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:message_mark.changed",
      messageId: "m_mark_1",
      channelId: "ch_1",
      marked: true,
    }))
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: communityKeys.messageMarked("m_mark_1"),
      exact: true,
      refetchType: "active",
    })
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: communityKeys.inboxMarked(),
      exact: true,
      refetchType: "active",
    })
  })

  it("un-revokes blocked 1:1 DM on friend.unblock while preserving mutual-block revocation", async () => {
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    ingestDms(registry, {
      conversations: [
        dmListRowFixture({
          id: "dm_u_a",
          userId: "u_a",
          name: "Alice",
          discriminator: "0001",
          avatar: "A",
          avatarVersion: 0,
          status: "offline",
          preview: "hello",
        }, "u_me"),
      ],
    })
    await mountHook({ viewerUserId: "u_me" })

    // 1. Peer blocks viewer -> DM revoked, retireAuxiliaryDisk fires exactly once, and non-shared bot downgraded.
    const retireSpy = vi.spyOn(registry, "retireAuxiliaryDisk").mockResolvedValue(undefined)
    registry.collections.friendships.utils.writeUpsert({ id: "fr_u_a", userId: "u_a", kind: "accepted" })
    registry.collections.profiles.utils.writeUpsert({
      id: "u_a", name: "BotA", discriminator: "0001", avatar: "A", avatarVersion: 0,
      aboutMe: "bot bio", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
      kind: "bot", ownerUserId: "u_other",
    })
    getCapturedRuntime().ws.actions.setBotActivity("u_a", "⚡", "Working")
    const gdmKey = communityKeys.channelMembers("gdm_block_test")
    capturedQueryClient.setQueryData(gdmKey, {
      serverId: null,
      members: [{ userId: "u_a", isBot: true, statusEmoji: "⚡", statusText: "Working" }],
    })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.block",
      userId: "u_a",
    }))
    const visibilityCalls = retireSpy.mock.calls.filter(([scopes]) =>
      [...scopes].some((s) => s.kind === "user-visibility" && s.id === "u_a"),
    )
    expect(visibilityCalls).toHaveLength(1)
    expect(registry.collections.friendships.has("fr_u_a")).toBe(false)
    expect(registry.collections.profiles.get("u_a")).toMatchObject({
      kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
    })
    expect(getCapturedRuntime().ws.get().botActivityById.get("u_a")).toBeNull()
    retireSpy.mockRestore()
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_a", null)).toBe(true)
    expect(
      (capturedQueryClient.getQueryData<{ members: Array<Record<string, unknown>> }>(gdmKey))?.members[0],
    ).toEqual({ userId: "u_a", isBot: false, statusEmoji: undefined, statusText: undefined })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.unblock",
      userId: "u_a",
    }))
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_a", null)).toBe(false)

    // 2. Mutual block: viewer blocks u_a; peer unblocks viewer -> DM stays revoked and blocked row stays.
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.block",
      userId: "u_a",
      blockedByViewer: true,
    }))
    expect(registry.collections.friendships.has("blocked:u_a")).toBe(true)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_a", null)).toBe(true)
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.unblock",
      userId: "u_a",
    }))
    expect(registry.collections.friendships.has("blocked:u_a")).toBe(true)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_a", null)).toBe(true)

    // 3. Viewer unblocks u_a from another tab -> blocked row removed and DM un-revoked.
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:friend.unblock",
      userId: "u_a",
      unblockedByViewer: true,
    }))
    expect(registry.collections.friendships.has("blocked:u_a")).toBe(false)
    expect(getCapturedRuntime().ws.actions.isChannelAccessRevoked("dm_u_a", null)).toBe(false)
  })

  it("shows and dismisses browser web notifications when enabled outside desktop/mobile Tauri", async () => {
    desktopMode.value = false
    webNotifEnabled.value = true
    await mountHook({ viewerUserId: "u_me" })

    await capturedOnMessage!(await batchFor("m_web_1", [
      messageCreate("dm_web", "m_web_1"),
      unreadBump("dm_web", "u_me"),
    ]))
    await vi.waitFor(() => expect(notificationMocks.showWeb).toHaveBeenCalledOnce())
    expect(notificationMocks.show).not.toHaveBeenCalled()

    const fetchMock = getCommunityApiFetchMock()
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((...args: unknown[]) => {
      if (String(args[0]).startsWith("/api/community/users/me/read-state")) {
        return Promise.resolve({
          revision: 6,
          readStates: [{
            channelId: "dm_web",
            lastReadMessageId: "m_web_1",
            lastReadAt: "2026-10-01T00:00:00.000Z",
            lastReadSeq: 1,
          }],
        })
      }
      return original(...args)
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:read_state.advanced",
      revision: 6,
      inboxChanged: true,
    }))
    await vi.waitFor(() =>
      expect(notificationMocks.dismissWebConversation).toHaveBeenCalledWith("u_me", "dm_web"),
    )

    fetchMock.mockImplementation((...args: unknown[]) => {
      if (String(args[0]).startsWith("/api/community/users/me/read-state")) {
        return Promise.resolve({
          revision: 7,
          readStates: [{
            channelId: "dm_web_2",
            lastReadMessageId: "m_web_2",
            lastReadAt: "2026-10-01T00:01:00.000Z",
            lastReadSeq: 4,
          }],
        })
      }
      return original(...args)
    })
    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:inbox.changed",
      revision: 7,
      inboxChanged: true,
      reason: "read_all",
    }))
    await vi.waitFor(() => {
      expect(notificationMocks.dismissWebConversation).toHaveBeenCalledWith("u_me", "dm_web_2")
    })
    expect(notificationMocks.clearWeb).not.toHaveBeenCalled()
  })

  it("dismisses uncached Desktop notifications via attentionScopes and DM fallback", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await registry.collections.attentionScopes.utils.writeUpsert({
      scopeId: "ch_uncached_srv",
      channelId: "ch_uncached_srv",
      serverId: "srv_uncached",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 5,
      unreadCount: 1,
      attentionCount: 0,
      lastAttentionSeq: null,
    })
    const fetchMock = getCommunityApiFetchMock()
    const original = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((...args: unknown[]) => {
      if (String(args[0]).startsWith("/api/community/users/me/read-state")) {
        return Promise.resolve({
          revision: 8,
          readStates: [
            {
              channelId: "ch_uncached_srv",
              lastReadMessageId: "m_5",
              lastReadAt: "2026-10-01T00:00:00.000Z",
              lastReadSeq: 5,
            },
            {
              channelId: "dm_uncached",
              lastReadMessageId: "m_2",
              lastReadAt: "2026-10-01T00:00:00.000Z",
              lastReadSeq: 2,
            },
          ],
        })
      }
      return original(...args)
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:read_state.advanced",
      revision: 8,
      inboxChanged: true,
    }))

    await vi.waitFor(() => {
      expect(notificationMocks.dismissConversation).toHaveBeenCalledWith("u_me", {
        kind: "server",
        serverId: "srv_uncached",
        channelId: "ch_uncached_srv",
      })
      expect(notificationMocks.dismissConversation).toHaveBeenCalledWith("u_me", {
        kind: "dm",
        channelId: "dm_uncached",
      })
    })
  })

  it("reconciles and dismisses scoped read_all even when readStateClock already passed revision", async () => {
    await mountHook({ viewerUserId: "u_me" })
    const registry = getCommunityDbRegistry(capturedQueryClient)!
    await registry.collections.readStateClock.utils.writeUpsert({ id: "account", revision: 9 })
    ingestDms(registry, {
      conversations: [dmListRowFixture({ id: "dm_stale_race", userId: "u_peer", name: "Race Peer" }, "u_me")],
    })
    const fetchMock = getCommunityApiFetchMock()
    const original = fetchMock.getMockImplementation()!
    const requestedUrls: string[] = []
    fetchMock.mockImplementation((...args: unknown[]) => {
      const url = String(args[0])
      if (url.startsWith("/api/community/users/me/read-state")) {
        requestedUrls.push(url)
        return Promise.resolve({
          revision: 9,
          readStates: [{
            channelId: "dm_stale_race",
            lastReadMessageId: "m_12",
            lastReadAt: "2026-10-01T00:02:00.000Z",
            lastReadSeq: 12,
          }],
        })
      }
      return original(...args)
    })

    capturedOnMessage!(currentCommunityEventFixture({
      type: "community:inbox.changed",
      revision: 8,
      inboxChanged: true,
      reason: "read_all",
    }))

    await vi.waitFor(() => {
      expect(notificationMocks.dismissConversation).toHaveBeenCalledWith("u_me", {
        kind: "dm",
        channelId: "dm_stale_race",
      })
    })
    expect(requestedUrls).toContain("/api/community/users/me/read-state?sinceRevision=7")
    expect(notificationMocks.clearDesktop).not.toHaveBeenCalled()
  })

  it("emits notification.badge_sync on unread.bump reconcile and stays fail-open when analytics throws", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const { settlePendingBadgeSync } = await import("@/lib/community/analytics/core-message-e2e")
    const trackSpy = vi.spyOn(analytics, "trackAnalyticsEvent").mockImplementation(() => {
      throw new Error("analytics down")
    })
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(0)
      return 1
    })
    try {
      await mountHook({ viewerUserId: "u_me" })
      await capturedOnMessage!(currentCommunityEventFixture(unreadBump("ch_badge_1", "u_me", { serverId: "s1" })))
      expect(() => settlePendingBadgeSync(capturedQueryClient, "ok")).not.toThrow()
      expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: "operation",
        name: "notification.badge_sync",
        surface: "channel",
        target: "reconcile",
        outcome: "ok",
      }))
    } finally {
      rafSpy.mockRestore()
      trackSpy.mockRestore()
    }
  })
})
