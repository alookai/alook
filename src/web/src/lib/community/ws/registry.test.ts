import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { registerCommunityDbRegistry } from "@/lib/community-db/collections"
import { ingestMessages } from "@/lib/community-db/sync"
import { messageSeedFixture } from "@/test/community-resource-fixtures"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { describe, expect, it, vi } from "vitest"
import { notifyManager, QueryClient } from "@tanstack/react-query"
import { WS_EVENTS, type CommunityWsEvent } from "@alook/shared"
import { communityWsEventFixtures } from "../../../../../shared/test/community-ws-events.fixtures"
import type {
  CommunityWsDispatchContext,
  CommunityWsHandlerContext,
} from "./handler-context"
import {
  communityWsReconnectPolicies,
  communityWsRegistry,
  dispatchCommunityWsEvent,
  dispatchCommunityWsEvents,
} from "./registry"

const handlers = vi.hoisted(() => new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
  get(target, property: string) {
    target[property] ??= vi.fn()
    return target[property]
  },
}))

vi.mock("./im-status-events", () => ({ handleBotImStatus: handlers.handleBotImStatus }))
vi.mock("./machine-accounts-events", () => ({ handleMachineAccounts: handlers.handleMachineAccounts }))
vi.mock("./machine-update-status-events", () => ({ handleMachineUpdateStatus: handlers.handleMachineUpdateStatus }))
vi.mock("./pii-events", () => ({ handleBotPii: handlers.handleBotPii }))
vi.mock("./schedule-events", () => ({ handleScheduleChanged: handlers.handleScheduleChanged }))

vi.mock("./server-rail-reconciliation", () => ({ handleServerRailChanged: handlers.handleServerRailChanged }))

vi.mock("./message-events", () => ({
  handleBotFollowUpdate: handlers.handleBotFollowUpdate,
  handleMessageCreate: handlers.handleMessageCreate,
  handleMessageUpdated: handlers.handleMessageUpdated,
  handleMessageDelete: handlers.handleMessageDelete,
  handlePinEvent: handlers.handlePinEvent,
}))
vi.mock("./typing-events", () => ({
  handleTypingStart: handlers.handleTypingStart,
  handleTypingStop: handlers.handleTypingStop,
}))
vi.mock("./structure-tree-events", () => ({
  handleCategoryEvent: handlers.handleCategoryEvent,
  handleChannelEvent: handlers.handleChannelEvent,
  handleChildChannelCreate: handlers.handleChildChannelCreate,
  handleChildChannelUpdate: handlers.handleChildChannelUpdate,
  handleChannelPinChanged: handlers.handleChannelPinChanged,
  handleInviteCreate: handlers.handleInviteCreate,
  handleServerDelete: handlers.handleServerDelete,
  handleServerUpdate: handlers.handleServerUpdate,
}))
vi.mock("./membership-events", () => ({
  handleChannelMembershipChange: handlers.handleChannelMembershipChange,
  handleChannelPermissionChange: handlers.handleChannelPermissionChange,
  handleChannelPosterChange: handlers.handleChannelPosterChange,
  handleChannelMemberEvent: handlers.handleChannelMemberEvent,
  handleMemberJoin: handlers.handleMemberJoin,
  handleMemberLeave: handlers.handleMemberLeave,
  handleMemberUpdate: handlers.handleMemberUpdate,
}))
vi.mock("./social-events", () => ({
  handleFriendEvent: handlers.handleFriendEvent,
  handleInboxChanged: handlers.handleInboxChanged,
  handleMentionCreate: handlers.handleMentionCreate,
  handleMessageMarkChanged: handlers.handleMessageMarkChanged,
  handleReadStateAdvanced: handlers.handleReadStateAdvanced,
  handleUnreadBump: handlers.handleUnreadBump,
}))
vi.mock("./presence-machine-events", () => ({
  handleBotModelChanged: handlers.handleBotModelChanged,
  handleBotAuditEvent: handlers.handleBotAuditEvent,
  handleBotContextUsage: handlers.handleBotContextUsage,
  handleBotRuntimeSnapshot: handlers.handleBotRuntimeSnapshot,
  handleBotRuntimeUpdate: handlers.handleBotRuntimeUpdate,
  handleBotTaskUpdate: handlers.handleBotTaskUpdate,
  handleMachineCreated: handlers.handleMachineCreated,
  handleMachineQuotaUpdated: handlers.handleMachineQuotaUpdated,
  handleMachineRemoved: handlers.handleMachineRemoved,
  handleMachineStatus: handlers.handleMachineStatus,
  handleMachineUpdated: handlers.handleMachineUpdated,
  handlePresenceSnapshot: handlers.handlePresenceSnapshot,
  handlePresenceUpdate: handlers.handlePresenceUpdate,
  handleRuntimeModels: handlers.handleRuntimeModels,
}))
function dispatchContext(queryClient = new QueryClient()): CommunityWsDispatchContext {
  const runtime = createCommunityDbRegistry(queryClient, "u1").runtime
  return {
    deliveryMode: "single",
    queryClient,
    communityStore: runtime.ui,
    wsStore: runtime.ws,
    sub: {},
    viewerUserIdRef: { current: null },
    matchesFocus: () => false,

  }
}

describe("community WebSocket registry", () => {
  it("has exactly one entry for each runtime event type", () => {
    const eventTypes = Object.values(WS_EVENTS).sort()
    const registryTypes = Object.keys(communityWsRegistry).sort()
    expect(eventTypes).toHaveLength(69)
    expect(eventTypes).not.toContain("community:channel.member_add")
    expect(eventTypes).not.toContain("community:channel.member_remove")
    expect(registryTypes).toEqual(eventTypes)
  })

  it("assigns reconnect policies to every active event", () => {
    for (const entry of Object.values(communityWsRegistry)) {
      expect(entry.reconnectPolicies.length).toBeGreaterThan(0)
    }
  })

  it("deduplicates the complete policy set", () => {
    expect(communityWsReconnectPolicies).toHaveLength(18)
    expect(new Set(communityWsReconnectPolicies).size).toBe(18)
  })

  it.each([
    "community:server.update",
    "community:category.update",
    "community:channel.update",
    "community:channel.membership.change",
    "community:member.update",
    "community:unread.bump",
    "community:presence.update",
    "community:invite.create",
  ] as const)("assigns %s to all-cached-server reconciliation", (type) => {
    expect(communityWsRegistry[type].reconnectPolicies).toContain("all-cached-servers")
  })

  it.each([
    "community:friend.request",
    "community:friend.accept",
    "community:friend.reject",
    "community:friend.remove",
    "community:friend.block",
    "community:friend.unblock",
  ] as const)("assigns %s to Friends and Inbox reconnect reconciliation", (type) => {
    expect(communityWsRegistry[type].reconnectPolicies).toEqual(["friends", "inbox-dms"])
  })

  it.each([
    ["community:message.create", "handleMessageCreate"],
    ["community:bot_follow.update", "handleBotFollowUpdate"],
    ["community:typing.start", "handleTypingStart"],
    ["community:server.update", "handleServerUpdate"],
    ["community:server_rail.changed", "handleServerRailChanged"],
    ["community:member.join", "handleMemberJoin"],
    ["community:channel.poster.change", "handleChannelPosterChange"],
    ["community:channel.permission.change", "handleChannelPermissionChange"],
    ["community:friend.accept", "handleFriendEvent"],
    ["community:friend.unblock", "handleFriendEvent"],
    ["community:message_mark.changed", "handleMessageMarkChanged"],
    ["community:presence.update", "handlePresenceUpdate"],
    ["community:machine.created", "handleMachineCreated"],
    ["community:machine.update_status", "handleMachineUpdateStatus"],
    ["community:machine_accounts", "handleMachineAccounts"],
    ["community:runtime.models", "handleRuntimeModels"],
    ["community:bot.context_usage", "handleBotContextUsage"],
    ["community:bot.im_status", "handleBotImStatus"],
    ["community:bot.pii", "handleBotPii"],
    ["community:bot.model_changed", "handleBotModelChanged"],
    ["community:bot.audit_event", "handleBotAuditEvent"],
    ["community:schedule.changed", "handleScheduleChanged"],
  ] as const)("dispatches %s through its existing handler group", (type, handlerName) => {
    const context = dispatchContext()
    dispatchCommunityWsEvent(communityWsEventFixtures[type], context)
    expect(handlers[handlerName]).toHaveBeenCalled()
  })

  it.each(["single", "batch"] as const)("projects canonical-only events through %s dispatch", async (mode) => {
    const { client, registry, runtime } = await createCommunityQueryOwner("viewer")
    const unregister = registerCommunityDbRegistry(registry)
    try {
      ingestMessages(registry, "channel-1", messageSeedFixture("channel-1", [{ id: "message-1", type: "chat", authorId: "user-1", authorName: "Before", content: "hello", reactions: [] }]))
      const context: CommunityWsDispatchContext = { queryClient: client, communityStore: runtime.ui, wsStore: runtime.ws, sub: {}, viewerUserIdRef: { current: "viewer" }, matchesFocus: () => false, deliveryMode: mode }
      const dispatch = async (events: CommunityWsEvent[]) => {
        if (mode === "batch") await dispatchCommunityWsEvents(events, context)
        else for (const event of events) await dispatchCommunityWsEvent(event, context)
      }
      await dispatch([communityWsEventFixtures["community:reaction.add"]])
      expect(registry.collections.messages.get("message-1")?.reactions).toMatchObject([{ emoji: "👍", count: 1, me: false, userIds: ["user-1"] }])
      const statusUpdate: CommunityWsEvent = {
        ...communityWsEventFixtures["community:status.update"],
        statusEmoji: "🌱",
        statusText: "Growing",
      }
      await dispatch([
        communityWsEventFixtures["community:profile.update"],
        statusUpdate,
        communityWsEventFixtures["community:identity.update"],
      ])
      expect(registry.collections.profiles.get("user-1")).toMatchObject({ name: "Alice", discriminator: "0042", aboutMe: "Hello", statusEmoji: "🌱", statusText: "Growing", avatar: "/api/community/users/user-1/avatar?v=2", avatarVersion: 2 })
      await dispatch([communityWsEventFixtures["community:reaction.remove"]])
      expect(registry.collections.messages.get("message-1")?.reactions).toEqual([])
    } finally { unregister() }
  })

  it("provides projection transactions to context-owning handlers", () => {
    dispatchCommunityWsEvent(
      communityWsEventFixtures["community:message.create"],
      dispatchContext(),
    )

    expect(handlers.handleMessageCreate).toHaveBeenCalledWith(
      communityWsEventFixtures["community:message.create"],
      expect.objectContaining({
        projection: expect.objectContaining({
          project: expect.any(Function),
          invalidate: expect.any(Function),
        }),
      }),
    )
  })

  it("wraps public single-event dispatch in one projection batch", () => {
    const batch = vi.spyOn(notifyManager, "batch")

    try {
      dispatchCommunityWsEvent(
        communityWsEventFixtures["community:typing.stop"],
        dispatchContext(),
      )
      expect(batch).toHaveBeenCalledTimes(1)
    } finally {
      batch.mockRestore()
    }
  })

  it("wraps a multi-event delivery in exactly one projection batch", () => {
    const batch = vi.spyOn(notifyManager, "batch")
    try {
      dispatchCommunityWsEvents([
        communityWsEventFixtures["community:typing.start"],
        communityWsEventFixtures["community:typing.stop"],
      ], dispatchContext())
      expect(batch).toHaveBeenCalledTimes(1)
    } finally {
      batch.mockRestore()
    }
  })

  it("lets later events observe synchronous projections from earlier events", () => {
    const queryClient = new QueryClient()
    const observed: number[] = []
    handlers.handleMessageCreate.mockImplementationOnce((
      _event: unknown,
      context: CommunityWsHandlerContext,
    ) => {
      context.projection.project(() => queryClient.setQueryData(["ordered"], 1))
    })
    handlers.handleTypingStart.mockImplementationOnce(() => {
      observed.push(queryClient.getQueryData<number>(["ordered"]) ?? 0)
    })

    dispatchCommunityWsEvents([
      communityWsEventFixtures["community:message.create"],
      communityWsEventFixtures["community:typing.start"],
    ], dispatchContext(queryClient))

    expect(observed).toEqual([1])
  })

  it("exposes the complete message only to a bump in the same unambiguous bundle", () => {
    handlers.handleUnreadBump.mockClear()
    const create = communityWsEventFixtures["community:message.create"]
    const bump = communityWsEventFixtures["community:unread.bump"]

    dispatchCommunityWsEvents([create, bump], dispatchContext())
    const pairedContext = handlers.handleUnreadBump.mock.calls[0]?.[1] as CommunityWsHandlerContext
    expect(pairedContext.unreadBumpEvidence?.get(bump)).toEqual({
      messageId: create.message.id,
      seq: create.message.seq,
      createdAt: create.message.createdAt,
      messageEvent: create,
    })

    handlers.handleUnreadBump.mockClear()
    dispatchCommunityWsEvents([create, { ...create, message: { ...create.message, id: "message-2" } }, bump], dispatchContext())
    const ambiguousContext = handlers.handleUnreadBump.mock.calls[0]?.[1] as CommunityWsHandlerContext
    expect(ambiguousContext.unreadBumpEvidence?.get(bump)).toBeUndefined()
  })

  it("applies bots in handleBotRuntimeSnapshot while ignoring retired runningWorkThreads without discovering updates", async () => {
    vi.resetModules()
    const [lifecycle, collections, actualPresence] = await Promise.all([
      import("@/lib/business-schema-lifecycle"),
      import("@/lib/community-db/collections"),
      vi.importActual<typeof import("./presence-machine-events")>("./presence-machine-events"),
    ])
    const queryClient = new QueryClient()
    const db = collections.createCommunityDbRegistry(queryClient, "u1")
    const unregister = collections.registerCommunityDbRegistry(db)
    const discover = vi.spyOn(lifecycle, "discoverDocumentUpdate").mockResolvedValue(undefined)
    try {
      expect(discover).not.toHaveBeenCalled()

      actualPresence.handleBotRuntimeSnapshot(
        {
          ...communityWsEventFixtures["community:bot.runtime_snapshot"],
          snapshotAt: "2026-12-20T00:00:00.000Z",
          bots: [
            {
              botId: "bot-1",
              online: true,
              activityState: "running",
              workingClones: 1,
              totalClones: 1,
            },
          ],
          runningWorkThreads: [
            {
              channelId: "wt-1",
              status: "running",
              activeTurnId: "t-1",
              updatedAt: "2026-12-20T00:00:00.000Z",
            },
          ],
        } as unknown as Parameters<typeof actualPresence.handleBotRuntimeSnapshot>[0],
        { queryClient },
      )
      expect(db.runtime.ws.get().botRuntimeById.get("bot-1")).toMatchObject({
        online: true,
        activityState: "running",
        workingClones: 1,
      })

      actualPresence.handleBotContextUsage(
        {
          type: "community:bot.context_usage",
          snapshot: true,
          bots: [{ botId: "bot-1", contextUsage: { used: 128_420, limit: 272_000 } }],
        },
        { queryClient },
      )
      expect(db.runtime.ws.get().botContextUsageById.get("bot-1")).toEqual({
        used: 128_420,
        limit: 272_000,
      })

      actualPresence.handleBotContextUsage(
        {
          type: "community:bot.context_usage",
          bots: [{ botId: "bot-1", contextUsage: null }],
        },
        { queryClient },
      )
      expect(db.runtime.ws.get().botContextUsageById.has("bot-1")).toBe(false)

      actualPresence.handleBotContextUsage(
        {
          type: "community:bot.context_usage",
          bots: [{ botId: "bot-1", contextUsage: { used: 42_000, limit: 272_000 } }],
        },
        { queryClient },
      )
      actualPresence.handleBotRuntimeSnapshot(
        {
          ...communityWsEventFixtures["community:bot.runtime_snapshot"],
          bots: [],
        },
        { queryClient },
      )
      expect(db.runtime.ws.get().botContextUsageById.size).toBe(0)
    } finally {
      discover.mockRestore()
      unregister()
      queryClient.clear()
    }
  })

  it(
    "R2-P1-16: allows bot_follow.update(unfollowed) and bot_task.update(done) to bypass access revocation",
    () => {
      const queryClient = new QueryClient()
      const db = createCommunityDbRegistry(queryClient, "u_viewer")
      const unregister = registerCommunityDbRegistry(db)
      try {
        handlers.handleBotFollowUpdate.mockClear()
        handlers.handleBotTaskUpdate.mockClear()
        db.runtime.ws.actions.revokeChannelAccess("srv_rev", "ch_rev")
        expect(db.runtime.ws.actions.isChannelAccessRevoked("ch_rev", "srv_rev")).toBe(true)

        const dispatch = (event: Parameters<typeof dispatchCommunityWsEvent>[0]) =>
          dispatchCommunityWsEvent(event, {
            queryClient,
            viewerUserIdRef: { current: "u_viewer" },
            wsStore: db.runtime.ws,
            sub: {},
            matchesFocus: () => false,
            contract: 1,
          } as unknown as Parameters<typeof dispatchCommunityWsEvent>[1])

        // Blocked non-cleanup events on revoked channel:
        dispatch({
          type: "community:bot_follow.update",
          botId: "bot_1",
          channelId: "ch_rev",
          serverId: "srv_rev",
          state: "following",
          updatedAt: "2026-12-28T00:00:00.000Z",
        })
        expect(handlers.handleBotFollowUpdate).not.toHaveBeenCalled()

        dispatch({
          type: "community:bot_task.update",
          botId: "bot_1",
          channelId: "ch_rev",
          messageId: "msg_1",
          state: "running",
          updatedAt: "2026-12-28T00:00:00.000Z",
        })
        expect(handlers.handleBotTaskUpdate).not.toHaveBeenCalled()

        // Cleanup events bypass revocation so ghost follows & tasks clear:
        dispatch({
          type: "community:bot_follow.update",
          botId: "bot_1",
          channelId: "ch_rev",
          serverId: "srv_rev",
          state: "unfollowed",
          updatedAt: "2026-12-28T00:00:01.000Z",
        })
        expect(handlers.handleBotFollowUpdate).toHaveBeenCalledTimes(1)

        dispatch({
          type: "community:bot_task.update",
          botId: "bot_1",
          channelId: "ch_rev",
          messageId: "msg_1",
          state: "done",
          updatedAt: "2026-12-28T00:00:01.000Z",
        })
        expect(handlers.handleBotTaskUpdate).toHaveBeenCalledTimes(1)
      } finally {
        unregister()
        queryClient.clear()
      }
    },
  )

  it("handles community:user.feedback_reply via query while boot-deferred and invalidateQueries when active", async () => {
    const queryClient = new QueryClient()
    const fetchSpy = vi.spyOn(queryClient, "query").mockResolvedValue({ reply: null })
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue(undefined)
    try {
      const feedbackEvent = communityWsEventFixtures["community:user.feedback_reply"]
      dispatchCommunityWsEvent(feedbackEvent, dispatchContext(queryClient))
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      expect(invalidateSpy).not.toHaveBeenCalled()

      fetchSpy.mockClear()
      const key = ["community", "user-feedback", "latest-reply"] as const
      queryClient.setQueryData(key, { reply: null })
      const existing = queryClient.getQueryCache().find({ queryKey: key, exact: true })!
      vi.spyOn(existing, "isActive").mockReturnValue(true)
      dispatchCommunityWsEvent(feedbackEvent, dispatchContext(queryClient))
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: key,
        exact: true,
        refetchType: "active",
      })
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      invalidateSpy.mockRestore()
      queryClient.clear()
    }
  })
})
