import { afterEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryObserver } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
} from "@/lib/community-db/collections"
import {
  EXACT_SERVER_QUERY_FAMILIES,
  reconcileCommunityWsReconnect,
} from "./reconnect"
import { communityWsReconnectPolicies } from "./registry"
import { channelResourceFixture, forumSidebarEnvelopeFixture } from "@/test/community-resource-fixtures"
import { applyTypingIndicator } from "@/lib/community/messages/typing"
import {
  captureCommunityLiveSnapshotToken,
  publishCommunityChannelMetadata,
} from "@/lib/community-db/sync"

const apiFetchMock = vi.hoisted(() => vi.fn(async (url: unknown) => {
  const path = String(url)
  if (path === "/api/community/users/me/read-state") {
    return { revision: 0, readStates: [] }
  }
  if (path === "/api/community/users/me/notifications") {
    return []
  }
  if (path.includes("/channels?")) {
    const serverId = new URL(path, "https://alook.test").pathname.split("/")[4]!
    return {
      ...forumSidebarEnvelopeFixture(serverId, [], "viewer"),
      serverNow: "2026-11-26T00:00:00.000Z",
    }
  }
  if (path.endsWith("/profile")) {
    const userId = path.split("/")[4] ?? "viewer"
    return {
      id: userId,
      name: userId,
      discriminator: "0001",
      image: `/api/community/users/${userId}/avatar?v=1`,
      avatarVersion: 1,
      aboutMe: "",
      bannerColor: null,
      mutualServers: 0,
      statusEmoji: null,
      statusText: null,
      kind: "human",
    }
  }
  if (path.includes("/messages")) {
    return {
      messages: [],
      hasMore: false,
      latestSeq: 1,
      resources: {
        viewerId: "viewer",
        servers: [],
        serverMemberships: [],
        channels: [],
        memberships: [],
        profiles: [],
        messages: [],
      },
    }
  }
  return {}
}))

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...(args as Parameters<typeof apiFetchMock>)),
  }
})

type CommunityKeyFactoryName = keyof typeof communityKeys

const RECONCILED_COMMUNITY_KEY_FACTORIES: Readonly<
  Record<
    Exclude<
      CommunityKeyFactoryName,
      | "all"
      | "communityDbCollection"
      | "channelRefPointers"
      | "channelRefTargets"
      | "channelRefTarget"
      | "adminChannels"
      | "serverMyPreferences"
      | "allServerMyPreferences"
      | "channelMessages"
      | "channelLatestMessage"
      | "channelMessagesWindow"
      | "conversationEntries"
      | "conversationEntry"
      | "dmMessages"
      | "messageRoute"
      | "messageContexts"
      | "messageContext"
      | "reactionDetailsAll"
      | "reactionDetails"
      | "inbox"
      | "messageMarked"
      | "botPii"
      | "botLocalTriggers"
      | "notificationPreferences"
      | "billing"
      | "bugReport"
      | "memes"
      | "ownedSkillPages"
      | "runtimeLatestVersions"
      | "ownerSecurityInventory"
    >,
    () => readonly unknown[]
  >
> = {
  forumPostCounts: () => communityKeys.forumPostCounts("srv_b"),
  selfProfile: () => communityKeys.selfProfile(),
  servers: () => communityKeys.servers(),
  channelRefDirectory: () => communityKeys.channelRefDirectory(),
  server: () => communityKeys.server("srv_b"),
  forumSidebarThreads: () => communityKeys.forumSidebarThreads("srv_b"),
  forumSidebarRetained: () => communityKeys.forumSidebarRetained("srv_b", "child_1"),
  members: () => communityKeys.members("srv_b"),
  presence: () => communityKeys.presence("srv_b"),
  invites: () => communityKeys.invites("srv_b"),
  bans: () => communityKeys.bans("srv_b"),
  invitableFriends: () => communityKeys.invitableFriends("srv_b"),
  inviteInfo: () => communityKeys.inviteInfo("tok_1"),
  channelMembers: () => communityKeys.channelMembers("ch_focus"),
  channelPresence: () => communityKeys.channelPresence("ch_other_group"),
  channelAddableMembers: () => communityKeys.channelAddableMembers("ch_focus"),
  channelPosters: () => communityKeys.channelPosters("ch_focus"),
  channelPermissions: () => communityKeys.channelPermissions("ch_focus"),
  threadParticipants: () => communityKeys.threadParticipants("ch_focus"),
  pins: () => communityKeys.pins("ch_focus"),
  pinnedIdsSeed: () => communityKeys.pinnedIdsSeed("ch_focus"),
  serverFollowingBots: () => communityKeys.serverFollowingBots("srv_b"),
  dmFollowingBots: () => communityKeys.dmFollowingBots(),
  threads: () => communityKeys.threads("ch_focus"),
  forumFeeds: () => communityKeys.forumFeeds("ch_focus"),
  forumFeed: () => communityKeys.forumFeed("ch_focus", "bug"),
  forumTags: () => communityKeys.forumTags("ch_other_forum"),
  accountReadStateSnapshot: () => communityKeys.accountReadStateSnapshot(),
  accountAttention: () => communityKeys.accountAttention(),
  message: () => communityKeys.message("m_opener"),
  inboxMarked: () => communityKeys.inboxMarked(),
  friends: () => communityKeys.friends(),
  friendsPresence: () => communityKeys.friendsPresence(),
  dms: () => communityKeys.dms(),
  folders: () => communityKeys.folders(),
  machines: () => communityKeys.machines(),
  machineAccounts: () => communityKeys.machineAccounts("mach_1"),
  runtimeModels: () => communityKeys.runtimeModels("mach_1", "codex"),
  bots: () => communityKeys.bots(),
  botUsage: () => communityKeys.botUsage(),
  schedule: () => communityKeys.schedule(),
  scheduleEvents: () => communityKeys.scheduleEvents({ from: "2026-01-01", to: "2026-01-07" }),
  scheduleSourceMessage: () => communityKeys.scheduleSourceMessage("m_1"),
  botAuditLog: () => communityKeys.botAuditLog("bot_1"),
  botAuditPreview: () => communityKeys.botAuditPreview("bot_1"),
  botWakeTriggers: () => communityKeys.botWakeTriggers("bot_1"),
  botMarks: () => communityKeys.botMarks("bot_1"),
  botTasks: () => communityKeys.botTasks(),
  botTaskDetail: () => communityKeys.botTaskDetail("m_1"),
  notificationSettings: () => communityKeys.notificationSettings(),
  botMemberships: () => communityKeys.botMemberships("bot_1"),
  botWebhooks: () => communityKeys.botWebhooks("bot_1"),
  botWebhookDeliveries: () => communityKeys.botWebhookDeliveries("bot_1", "wh_1"),
  botImQrStatus: () => communityKeys.botImQrStatus("bot_1", "tr_1"),
  botNotificationSetting: () => communityKeys.botNotificationSetting("bot_1", "server", "srv_b"),
  profile: () => communityKeys.profile("peer_1"),
  userFeedbackLatestReply: () => communityKeys.userFeedbackLatestReply(),
}

// Keys intentionally excluded from generic invalidation because they are
// namespace roots, local collection handles, bounded catch-up streams, or
// on-demand modal/settings reads reconciled through dedicated mechanisms.
const EXEMPT_COMMUNITY_KEY_FACTORIES: ReadonlySet<CommunityKeyFactoryName> = new Set([
  "all",
  "communityDbCollection",
  "channelRefPointers",
  "channelRefTargets",
  "channelRefTarget",
  "adminChannels",
  "serverMyPreferences",
  "allServerMyPreferences",
  "channelMessages",
  "channelLatestMessage",
  "channelMessagesWindow",
  "conversationEntries",
  "conversationEntry",
  "dmMessages",
  "messageRoute",
  "messageContexts",
  "messageContext",
  "reactionDetailsAll",
  "reactionDetails",
  "inbox",
  "messageMarked",
  "botPii",
  "botLocalTriggers",
  "notificationPreferences",
  "billing",
  "bugReport",
  "memes",
  "ownedSkillPages",
  "ownerSecurityInventory",
  "runtimeLatestVersions",
])

async function createPopulatedReconnectClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  })
  const registry = createCommunityDbRegistry(client, "viewer")
  await registry.preload()
  const unregister = registerCommunityDbRegistry(registry)
  registry.runtime.ws.actions.activateProfileAccount("viewer")
  registry.runtime.ws.actions.markAccessConnected()
  registry.runtime.ui.actions.setCurrentServerId("srv_a")
  registry.runtime.ui.actions.subscribe({ channelId: "ch_focus" })
  registry.runtime.ws.actions.observeChannelScope("srv_b", "child_1")
  registry.runtime.ws.actions.observeChannelScope("srv_a", "ch_focus", "ch_parent")
  await publishCommunityChannelMetadata(client, {
    metadata: channelResourceFixture({
      id: "ch_focus",
      serverId: "srv_a",
      name: "Focus Thread",
      type: "thread",
      parentChannelId: "ch_parent",
      parentMessageId: "m_opener",
      creatorId: "viewer",
      lastMessageAt: "2026-11-26T00:00:00.000Z",
    }),
    proof: { token: captureCommunityLiveSnapshotToken(client), signal: undefined },
  })
  registry.runtime.ui.actions.setCurrentChannelId("ch_focus")
  return {
    client,
    registry,
    cleanup: async () => {
      unregister()
      await client.cancelQueries()
      await registry.cleanup()
      client.clear()
    },
  }
}

describe("community WebSocket reconnect coverage contract", () => {
  afterEach(() => {
    apiFetchMock.mockClear()
  })

  it("classifies every communityKeys factory as either reconnect-reconciled or explicitly exempt", () => {
    const allFactories = Object.keys(communityKeys) as CommunityKeyFactoryName[]
    const reconciled = new Set(Object.keys(RECONCILED_COMMUNITY_KEY_FACTORIES) as CommunityKeyFactoryName[])
    for (const name of allFactories) {
      expect(
        reconciled.has(name) !== EXEMPT_COMMUNITY_KEY_FACTORIES.has(name),
        `communityKeys.${name} must be classified in exactly one of RECONCILED or EXEMPT`,
      ).toBe(true)
    }
  })

  it("reconciles every EXACT_SERVER_QUERY_FAMILIES entry and every classified communityKeys family on reconnect", async () => {
    const { client, cleanup } = await createPopulatedReconnectClient()
    try {
      const serverFamilyKeys = [...EXACT_SERVER_QUERY_FAMILIES].map(
        (family) => ["community", "servers", "srv_b", family] as const,
      )
      for (const key of serverFamilyKeys) {
        client.setQueryData(key, { seeded: true })
      }
      for (const [name, buildKey] of Object.entries(RECONCILED_COMMUNITY_KEY_FACTORIES)) {
        if (name === "accountReadStateSnapshot" || name === "notificationSettings") continue
        const key = buildKey()
        client.setQueryData(key, name === "channelMeta" ? { id: "child_1", serverId: "srv_b" } : { seeded: true })
      }
      client.setQueryData([...communityKeys.members("srv_b"), "search", "alice"], { members: [] })

      const summary = await reconcileCommunityWsReconnect(client, 0, {
        jitterMs: 0,
        viewerUserId: "viewer",
      })
      expect(summary.failureCount).toBe(0)

      for (const key of serverFamilyKeys) {
        expect(
          client.getQueryState(key)?.isInvalidated,
          `EXACT_SERVER_QUERY_FAMILIES entry ${JSON.stringify(key)} was not invalidated on reconnect`,
        ).toBe(true)
      }
      for (const [name, buildKey] of Object.entries(RECONCILED_COMMUNITY_KEY_FACTORIES)) {
        if (name === "accountReadStateSnapshot") {
          expect(apiFetchMock).toHaveBeenCalledWith("/api/community/users/me/read-state", expect.anything())
          continue
        }
        if (name === "notificationSettings") {
          expect(apiFetchMock).toHaveBeenCalledWith("/api/community/users/me/notifications", expect.anything())
          continue
        }
        const key = buildKey()
        expect(
          client.getQueryState(key)?.isInvalidated,
          `communityKeys.${name} (${JSON.stringify(key)}) was not invalidated on reconnect`,
        ).toBe(true)
      }
      expect(
        client.getQueryState([...communityKeys.members("srv_b"), "search", "alice"])?.isInvalidated,
      ).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it("reconciles focused group_dm threads and side-thread participants on reconnect", async () => {
    const { client, registry, cleanup } = await createPopulatedReconnectClient()
    try {
      await registry.collections.channels.utils.writeInsert([
        {
          id: "gdm_focus",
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
        },
        {
          id: "gdm_thread_focus",
          serverId: null,
          categoryId: null,
          name: "Release notes",
          type: "thread",
          topic: "",
          position: 0,
          parentChannelId: "gdm_focus",
          parentMessageId: "m_gdm_root",
          creatorId: "viewer",
          messageCount: 1,
          archived: false,
          muted: false,
          lastMessageAt: "2026-12-07T00:01:00.000Z",
          createdAt: "2026-12-07T00:01:00.000Z",
          tags: [],
          pending: false,
        },
      ])
      registry.runtime.ui.actions.subscribe({
        channelId: "gdm_thread_focus",
        dmConversationId: undefined,
      })
      client.setQueryData(communityKeys.threads("gdm_focus"), {
        threads: [{ id: "gdm_thread_focus" }],
        serverId: null,
        parentType: "group_dm",
        parentChannelId: "gdm_focus",
      })
      client.setQueryData(communityKeys.threadParticipants("gdm_thread_focus"), { participants: [] })

      await reconcileCommunityWsReconnect(client, 0, {
        jitterMs: 0,
        viewerUserId: "viewer",
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-threads"),
      })

      expect(client.getQueryState(communityKeys.threads("gdm_focus"))?.isInvalidated).toBe(true)
      expect(client.getQueryState(communityKeys.threadParticipants("gdm_thread_focus"))?.isInvalidated).toBe(true)

      // Also works when focused directly on the parent group_dm via dmConversationId.
      registry.runtime.ui.actions.subscribe({
        channelId: undefined,
        dmConversationId: "gdm_focus",
      })
      client.setQueryData(communityKeys.threads("gdm_focus"), {
        threads: [{ id: "gdm_thread_focus" }],
        serverId: null,
        parentType: "group_dm",
        parentChannelId: "gdm_focus",
      })

      await reconcileCommunityWsReconnect(client, 0, {
        jitterMs: 0,
        viewerUserId: "viewer",
        excludePolicies: communityWsReconnectPolicies.filter((policy) => policy !== "focused-threads"),
      })

      expect(client.getQueryState(communityKeys.threads("gdm_focus"))?.isInvalidated).toBe(true)
    } finally {
      await cleanup()
    }
  })

  it("ensures every registered reconnect policy performs observable reconciliation work (no noop policies)", async () => {
    for (const policy of communityWsReconnectPolicies) {
      const { client, registry, cleanup } = await createPopulatedReconnectClient()
      try {
        // Seed representative state for every domain so each policy has work to perform.
        const focusedMessagesKey = communityKeys.channelMessages("ch_focus")
        client.setQueryData(focusedMessagesKey, {
          pages: [{ messages: [], latestSeq: 1, hasMore: false }],
          pageParams: [{ mode: "newest" }],
        })
        const unsubscribeMessages = new QueryObserver(client, {
          queryKey: focusedMessagesKey,
          queryFn: async () => null,
          staleTime: Infinity,
        }).subscribe(() => undefined)
        client.setQueryData(communityKeys.message("m_opener"), { id: "m_opener" })
        client.setQueryData(communityKeys.channelMembers("ch_focus"), { members: [] })
        client.setQueryData(communityKeys.pins("ch_focus"), { pins: [] })
        client.setQueryData(communityKeys.serverFollowingBots("srv_b"), { channels: {} })
        client.setQueryData(communityKeys.threads("ch_focus"), { threads: [] })
        client.setQueryData(communityKeys.inboxMarked(), { marks: [] })
        client.setQueryData(communityKeys.servers(), { servers: [] })
        client.setQueryData(communityKeys.server("srv_b"), { id: "srv_b" })
        client.setQueryData(communityKeys.friends(), { friends: [] })
        client.setQueryData(communityKeys.profile("peer_1"), { id: "peer_1" })
        client.setQueryData(communityKeys.bots(), { bots: [] })
        client.setQueryData(communityKeys.machines(), { machines: [] })
        client.setQueryData(communityKeys.botAuditLog("bot_1"), { events: [] })
        client.setQueryData(communityKeys.schedule(), { events: [] })
        applyTypingIndicator(client, "ch:ch_focus", "peer_1", "Peer")

        const invalidateSpy = vi.spyOn(client, "invalidateQueries")
        const fetchCallsBefore = apiFetchMock.mock.calls.length
        const typingBefore = registry.runtime.ui.get().typingByScope.size

        try {
          const summary = await reconcileCommunityWsReconnect(client, 0, {
            jitterMs: 0,
            viewerUserId: "viewer",
            excludePolicies: communityWsReconnectPolicies.filter((candidate) => candidate !== policy),
          })

          const invalidatedCount = invalidateSpy.mock.calls.length
          const fetchCount = apiFetchMock.mock.calls.length - fetchCallsBefore
          const typingCleared = typingBefore > 0 && registry.runtime.ui.get().typingByScope.size === 0

          expect(summary.policyCount).toBe(1)
          expect(
            invalidatedCount > 0 || fetchCount > 0 || typingCleared,
            `reconnect policy "${policy}" performed no observable reconciliation work`,
          ).toBe(true)
        } finally {
          unsubscribeMessages()
        }
      } finally {
        await cleanup()
      }
    }
  })
})
