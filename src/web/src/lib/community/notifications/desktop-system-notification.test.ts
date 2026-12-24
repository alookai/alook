import { serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { CommunityMessageCreate, CommunityWsEvent } from "@alook/shared"
import { QueryClient } from "@tanstack/react-query"
import { createCommunityDbRegistry, getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { ingestServers, captureCommunityLiveSnapshotToken, publishCommunityCreatedChannel } from "@/lib/community-db/sync"
import {
  ackDesktopSystemNotificationActivation,
  buildDesktopSystemNotificationCandidate,
  clearDesktopSystemNotificationsForViewer,
  dismissDesktopSystemNotification,
  dismissDesktopSystemNotificationConversation,
  listenDesktopSystemNotificationActivations,
  peekDesktopSystemNotificationActivation,
  resolveDesktopSystemNotificationCandidate,
  showDesktopSystemNotification,
  traceNotificationDiagnostic,
} from "./desktop-system-notification"

const invoke = vi.hoisted(() => vi.fn())
const desktopMode = vi.hoisted(() => ({ value: true }))
const channelMetadataMocks = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return { ...actual, isDesktop: vi.fn(() => desktopMode.value), tauriInvoke: invoke }
})
vi.mock("@/lib/api/client", () => ({ apiFetch: channelMetadataMocks.fetch }))

type UnreadBump = Extract<CommunityWsEvent, { type: "community:unread.bump" }>
const create: CommunityMessageCreate = {
  type: "community:message.create",
  channelId: "channel_1",
  serverId: "server_1",
  message: {
    id: "message_1",
    seq: 7,
    authorId: "author_1",
    authorName: "  Ada  ",
    authorAvatarVersion: 0,
    content: "**Hello**\n   there",
    type: "chat",
    createdAt: "2026-09-12T00:00:00.000Z",
  },
}
const bump: UnreadBump = {
  type: "community:unread.bump",
  userId: "viewer_1",
  channelId: "channel_1",
  serverId: "server_1",
}
const serverRows = [{
    id: "server_1",
    name: "Studio",
    discriminator: "0042",
    description: "",
    ownerId: "owner_1",
    icon: null,
    official: false,
    isOwner: false,
    unread: false,
    mentions: 0,
}]
const channelRows = [
  { topic: "", messageCount: 0, createdAt: "2026-10-01T00:00:00Z",
    id: "channel_1",
    serverId: "server_1",
    categoryId: null,
    name: "general",
    type: "text" as const,
    parentChannelId: null,
    parentMessageId: null,
    creatorId: null,
    position: 0,
    archived: false,
    muted: false,
    unread: false,
    tags: [],
    pending: false,
    lastMessageAt: null,
  },
  { topic: "", messageCount: 0, createdAt: "2026-10-01T00:00:00Z",
    id: "thread_1",
    serverId: "server_1",
    categoryId: null,
    name: "Release notes",
    type: "thread" as const,
    parentChannelId: "channel_1",
    parentMessageId: "message_0",
    creatorId: "author_1",
    position: 0,
    archived: false,
    muted: false,
    unread: false,
    tags: [],
    pending: false,
    lastMessageAt: null,
  },
]

const owners: CommunityDbRegistry[] = []
async function createClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, "viewer_1")
  await registry.preload()
  owners.push(registry)
  return client
}
async function seedCanonicalDirectory(queryClient: QueryClient, options: { channels?: boolean } = {}) {
  const registry = getCommunityDbRegistry(queryClient)!
  ingestServers(registry, serverRailResponseFixture({ servers: serverRows }, (registry)!.accountId))
  if (options.channels !== false) {
    for (const channel of channelRows) await publishCommunityCreatedChannel(queryClient, channel, { token: captureCommunityLiveSnapshotToken(queryClient), signal: undefined })
  }
}
afterEach(async () => {
  for (const owner of owners.splice(0)) { await owner.cleanup(); owner.queryClient.clear() }
  desktopMode.value = true
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("isolated notification diagnostics", () => {
  it.each([
    ["test", undefined], ["development", undefined],
    ["production", "208"], ["development", "other"],
  ] as const)("does not emit with mode %s and switch %s", async (mode, enabled) => {
    vi.stubEnv("NODE_ENV", mode)
    vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", enabled)
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined)
    invoke.mockResolvedValueOnce(undefined)
    await dismissDesktopSystemNotificationConversation("viewer_1", { kind: "dm", channelId: "dm_1" })
    expect(invoke).toHaveBeenCalledExactlyOnceWith("desktop_system_notification_dismiss_conversation",
      { viewerUserId: "viewer_1", target: { kind: "dm", channelId: "dm_1" } })
    expect(log).not.toHaveBeenCalled()
  })

  it("preserves one invocation and the original rejection object while omitting its contents", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", "208")
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined)
    const failure = new Error("private error payload")
    invoke.mockRejectedValueOnce(failure)
    await expect(dismissDesktopSystemNotification("notification_fixture")).rejects.toBe(failure)
    expect(invoke).toHaveBeenCalledExactlyOnceWith("desktop_system_notification_dismiss",
      { notificationId: "notification_fixture" })
    const events = log.mock.calls.map(([, raw]) => JSON.parse(raw as string))
    expect(events.map(event => event.stage)).toEqual(["invoke.id.start", "invoke.id.error"])
    expect(events[1].data).toEqual({ notificationId: "notification_fixture", errorType: "object", nativeError: null })
    expect(JSON.stringify(events)).not.toContain("private error payload")
  })

  it("records the native error string and keeps its original rejection", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", "208")
    const log = vi.spyOn(console, "info").mockImplementation(() => undefined)
    invoke.mockRejectedValueOnce("notification_unavailable")
    const target = { kind: "dm" as const, channelId: "dm_1" }
    await expect(dismissDesktopSystemNotificationConversation("viewer_1", target)).rejects.toBe("notification_unavailable")
    expect(invoke).toHaveBeenCalledExactlyOnceWith("desktop_system_notification_dismiss_conversation", { viewerUserId: "viewer_1", target })
    expect(JSON.parse(log.mock.calls[1]![1] as string).data.nativeError).toBe("notification_unavailable")
  })

  it("keeps success and failure when local logging throws, and emits nothing for mobile", async () => {
    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS", "208")
    const log = vi.spyOn(console, "info").mockImplementation(() => { throw new Error("closed logger") })
    const target = { kind: "dm" as const, channelId: "dm_1" }
    invoke.mockResolvedValueOnce(undefined).mockRejectedValueOnce("untrusted_caller")
    await expect(dismissDesktopSystemNotificationConversation("viewer_1", target)).resolves.toBeUndefined()
    await expect(dismissDesktopSystemNotificationConversation("viewer_1", target)).rejects.toBe("untrusted_caller")
    expect(invoke).toHaveBeenCalledTimes(2)
    log.mockClear()
    desktopMode.value = false
    traceNotificationDiagnostic("fixture", { viewerUserId: "viewer_1" })
    expect(log).not.toHaveBeenCalled()
  })
})

describe("desktop system notification candidates", () => {
  it("derives a hygienic server notification from one paired bundle", () => {
    expect(buildDesktopSystemNotificationCandidate(create, bump, "viewer_1", {
      conversationKind: "channel",
      serverName: "Studio",
      channelName: "general",
    })).toEqual({
      viewerUserId: "viewer_1",
      title: "Studio · #general",
      body: "Ada: Hello there",
      target: {
        kind: "server",
        serverId: "server_1",
        channelId: "channel_1",
        messageId: "message_1",
        seq: 7,
      },
    })
  })

  it("never builds a desktop notification for type=system events", () => {
    expect(buildDesktopSystemNotificationCandidate(
      { ...create, serverId: undefined, message: { ...create.message, type: "system", content: "Sent DM to @Alice#1234: secret" } },
      { ...bump, serverId: undefined },
      "viewer_1",
      null,
    )).toBeNull()
  })

  it("uses the same server, parent channel, and thread title hierarchy as mobile", () => {
    expect(buildDesktopSystemNotificationCandidate({
      ...create,
      channelId: "thread_1",
    }, { ...bump, channelId: "thread_1" }, "viewer_1", {
      conversationKind: "thread",
      serverName: "Studio",
      channelName: "Release notes",
      parentChannelName: "general",
    })).toMatchObject({
      title: "Studio · #general · Release notes",
      body: "Ada: Hello there",
    })
  })

  it("uses neutral copy when no account-scoped collection row is available", () => {
    expect(buildDesktopSystemNotificationCandidate(
      create,
      bump,
      "viewer_1",
      null,
    )).toMatchObject({
      title: "Server · #Channel",
      body: "Ada: Hello there",
    })
  })

  it("does not resolve account-scoped metadata without a viewer", async () => {
    const queryClient = await createClient()

    await expect(resolveDesktopSystemNotificationCandidate(
      create,
      bump,
      null,
      queryClient,
    )).resolves.toBeNull()
    expect(channelMetadataMocks.fetch).not.toHaveBeenCalled()
  })

  it("resolves a cold channel name before formatting the desktop copy", async () => {
    const queryClient = await createClient()
    await seedCanonicalDirectory(queryClient, { channels: false })
    channelMetadataMocks.fetch.mockResolvedValue(conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "channel_1",
      serverId: "server_1",
      name: "general",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: null,
      createdAt: "2026-09-12T00:00:00.000Z",
    }, "viewer_1"))
    await expect(resolveDesktopSystemNotificationCandidate(
      create,
      bump,
      "viewer_1",
      queryClient,
    )).resolves.toMatchObject({
      title: "Studio · #general",
      body: "Ada: Hello there",
    })
    expect(channelMetadataMocks.fetch).toHaveBeenCalledWith("/api/community/channels/channel_1/messages?entry=1&window=tail&includeRefs=1", expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer_1" }))
  })

  it("uses the default empty snapshot while resolving cold channel metadata", async () => {
    const queryClient = await createClient()
    channelMetadataMocks.fetch.mockResolvedValue(conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "channel_1",
      serverId: "server_1",
      name: "general",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: null,
      createdAt: "2026-09-12T00:00:00.000Z",
    }, "viewer_1"))

    await expect(resolveDesktopSystemNotificationCandidate(
      create,
      bump,
      "viewer_1",
      queryClient,
    )).resolves.toMatchObject({
      title: "Server · #general",
      body: "Ada: Hello there",
    })
    expect(channelMetadataMocks.fetch).toHaveBeenCalledWith("/api/community/channels/channel_1/messages?entry=1&window=tail&includeRefs=1", expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer_1" }))
  })

  it("resolves cold thread and parent channel names before formatting the desktop copy", async () => {
    const queryClient = await createClient()
    await seedCanonicalDirectory(queryClient, { channels: false })
    channelMetadataMocks.fetch.mockResolvedValueOnce(conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "thread_1",
      serverId: "server_1",
      name: "Release notes",
      type: "thread",
      parentChannelId: "channel_1",
      parentMessageId: "message_0",
      creatorId: "author_1",
      archived: false,
      lastMessageAt: null,
      createdAt: "2026-09-12T00:00:00.000Z",
    }, "viewer_1")).mockResolvedValueOnce(conversationEntryFromChannel({ categoryId: null, topic: "", position: 0, messageCount: 0,
      id: "channel_1",
      serverId: "server_1",
      name: "general",
      type: "text",
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: null,
      createdAt: "2026-09-12T00:00:00.000Z",
    }, "viewer_1"))
    await expect(resolveDesktopSystemNotificationCandidate(
      { ...create, channelId: "thread_1" },
      { ...bump, channelId: "thread_1" },
      "viewer_1",
      queryClient,
    )).resolves.toMatchObject({
      title: "Studio · #general · Release notes",
      body: "Ada: Hello there",
    })
    expect(channelMetadataMocks.fetch.mock.calls.map(([path]) => path)).toEqual(["/api/community/channels/thread_1/messages?entry=1&window=tail&includeRefs=1", "/api/community/channels/channel_1/messages?entry=1&window=tail&includeRefs=1"])
  })

  it("uses complete current-account collections without metadata I/O", async () => {
    const queryClient = await createClient()
    await seedCanonicalDirectory(queryClient)
    await expect(resolveDesktopSystemNotificationCandidate(
      create,
      bump,
      "viewer_1",
      queryClient,
    )).resolves.toMatchObject({
      title: "Studio · #general",
      body: "Ada: Hello there",
    })
    expect(channelMetadataMocks.fetch).not.toHaveBeenCalled()

    await expect(resolveDesktopSystemNotificationCandidate(
      { ...create, channelId: "thread_1" },
      { ...bump, channelId: "thread_1" },
      "viewer_1",
      queryClient,
    )).resolves.toMatchObject({
      title: "Studio · #general · Release notes",
    })
  })

  it("keeps safe fallback copy when cold metadata resolution fails", async () => {
    const queryClient = await createClient()
    await seedCanonicalDirectory(queryClient, { channels: false })
    channelMetadataMocks.fetch.mockRejectedValue(new Error("metadata unavailable"))
    await expect(resolveDesktopSystemNotificationCandidate(
      create,
      bump,
      "viewer_1",
      queryClient,
    )).resolves.toMatchObject({
      title: "Studio · #Channel",
      body: "Ada: Hello there",
    })
  })

  it("rejects account, channel, scope, and own-author mismatches", () => {
    expect(buildDesktopSystemNotificationCandidate(create, bump, null)).toBeNull()
    expect(buildDesktopSystemNotificationCandidate(create, { ...bump, userId: "other" }, "viewer_1")).toBeNull()
    expect(buildDesktopSystemNotificationCandidate(create, { ...bump, channelId: "other" }, "viewer_1")).toBeNull()
    expect(buildDesktopSystemNotificationCandidate(create, { ...bump, serverId: "other" }, "viewer_1")).toBeNull()
    expect(buildDesktopSystemNotificationCandidate({
      ...create,
      message: { ...create.message, authorId: "viewer_1" },
    }, bump, "viewer_1")).toBeNull()
  })

  it.each([
    ["image/png", "Photo"],
    ["video/mp4", "Video"],
    ["audio/mpeg", "Audio"],
    ["application/pdf", "Attachment"],
  ])("uses the %s attachment fallback", (contentType, expected) => {
    const candidate = buildDesktopSystemNotificationCandidate({
      ...create,
      message: {
        ...create.message,
        content: "",
        attachments: [{ id: "a", filename: "file", url: "/file", contentType }],
      },
    }, bump, "viewer_1")
    expect(candidate?.body).toBe(`Ada: ${expected}`)
  })

  it("uses the generic fallback and derives a DM target", () => {
    expect(buildDesktopSystemNotificationCandidate({
      ...create,
      serverId: null,
      message: {
        ...create.message,
        authorName: " ",
        content: "",
        attachments: [],
      },
    }, { ...bump, serverId: null }, "viewer_1")).toEqual({
      viewerUserId: "viewer_1",
      title: "Alook",
      body: "New message",
      target: {
        kind: "dm",
        channelId: "channel_1",
        messageId: "message_1",
        seq: 7,
      },
    })
  })

  it("invokes only the narrow desktop command", async () => {
    const candidate = buildDesktopSystemNotificationCandidate(create, bump, "viewer_1")!
    await showDesktopSystemNotification(candidate)
    expect(invoke).toHaveBeenCalledWith("desktop_system_notification_show", { candidate })
  })

  it("is a no-op outside the desktop shell", async () => {
    desktopMode.value = false
    const candidate = buildDesktopSystemNotificationCandidate(create, bump, "viewer_1")!
    await showDesktopSystemNotification(candidate)
    expect(invoke).not.toHaveBeenCalled()
  })
})

describe("desktop system notification activation bridge", () => {
  it("rejects listener setup when the native channel bridge is absent", async () => {
    vi.stubGlobal("window", {})
    await expect(listenDesktopSystemNotificationActivations(vi.fn())).rejects.toThrow(
      "native_bridge_unavailable",
    )
  })

  it("registers, forwards native signals, and tolerates unlisten rejection", async () => {
    const channels: Channel[] = []
    class Channel {
      onmessage = (_value: unknown) => undefined

      constructor() {
        channels.push(this)
      }
    }
    vi.stubGlobal("window", { __TAURI__: { core: { Channel } } })
    invoke.mockResolvedValueOnce(27).mockRejectedValueOnce(new Error("already removed"))
    const ready = vi.fn()

    const stop = await listenDesktopSystemNotificationActivations(ready)
    expect(invoke).toHaveBeenCalledWith("desktop_system_notification_listen", { channel: channels[0] })
    channels[0]?.onmessage(undefined)
    expect(ready).toHaveBeenCalledOnce()

    stop()
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith(
      "desktop_system_notification_unlisten",
      { registrationId: 27 },
    ))
  })

  it("peeks and acknowledges only valid native activations and suppresses foreground notifications", async () => {
    const dmActivation = {
      notificationId: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e",
      viewerUserId: "viewer_1",
      target: {
        kind: "dm",
        channelId: "dm_1",
        messageId: "message_2",
        seq: 8,
      },
    }
    invoke.mockResolvedValueOnce(dmActivation)
    await expect(peekDesktopSystemNotificationActivation()).resolves.toEqual(dmActivation)
    expect(invoke).toHaveBeenLastCalledWith("desktop_system_notification_peek_activation")

    invoke.mockResolvedValueOnce({ href: "https://evil.test" })
    await expect(peekDesktopSystemNotificationActivation()).resolves.toBeNull()

    invoke.mockResolvedValueOnce(undefined)
    await expect(ackDesktopSystemNotificationActivation(dmActivation.notificationId)).resolves.toBeUndefined()
    expect(invoke).toHaveBeenLastCalledWith("desktop_system_notification_ack_activation", {
      notificationId: dmActivation.notificationId,
    })

    invoke.mockResolvedValueOnce(undefined)
    await expect(clearDesktopSystemNotificationsForViewer("viewer_1")).resolves.toBeUndefined()
    expect(invoke).toHaveBeenLastCalledWith("desktop_system_notification_clear_viewer", {
      viewerUserId: "viewer_1",
    })

    invoke.mockClear()
    vi.stubGlobal("window", {
      alookNativeNotificationPresentationV1: (identity: { viewerUserId: string; targetId: string }) =>
        identity.viewerUserId === "viewer_1" && identity.targetId === "dm_1",
    })
    await showDesktopSystemNotification({
      viewerUserId: "viewer_1",
      title: "Ada",
      body: "Hello",
      target: { kind: "dm", channelId: "dm_1", messageId: "message_2", seq: 8 },
    })
    expect(invoke).not.toHaveBeenCalled()
  })

  it("dismisses exactly one native notification id", async () => {
    invoke.mockResolvedValueOnce(undefined)
    const notificationId = "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e"
    await expect(dismissDesktopSystemNotification(notificationId)).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith(
      "desktop_system_notification_dismiss",
      { notificationId },
    )
  })

  it("dismisses only one exact account and conversation scope", async () => {
    invoke.mockResolvedValueOnce(undefined)
    const target = { kind: "server" as const, serverId: "server_1", channelId: "channel_1" }
    await expect(
      dismissDesktopSystemNotificationConversation("viewer_1", target),
    ).resolves.toBeUndefined()
    expect(invoke).toHaveBeenCalledWith(
      "desktop_system_notification_dismiss_conversation",
      { viewerUserId: "viewer_1", target },
    )
  })

  it("formats group_dm desktop notifications with group name and author-prefixed body", async () => {
    const queryClient = await createClient()
    const registry = getCommunityDbRegistry(queryClient)!
    await registry.collections.channels.utils.writeInsert({
      id: "grp12345",
      serverId: null,
      categoryId: null,
      name: "Launch Crew",
      type: "group_dm",
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: "author_1",
      messageCount: 1,
      archived: false,
      muted: false,
      lastMessageAt: "2026-09-12T00:00:00.000Z",
      createdAt: "2026-09-12T00:00:00.000Z",
      tags: [],
      pending: false,
    })
    const groupCreate: CommunityMessageCreate = {
      type: "community:message.create",
      channelId: "grp12345",
      message: create.message,
    }
    const groupBump: UnreadBump = {
      type: "community:unread.bump",
      userId: "viewer_1",
      channelId: "grp12345",
    }
    const candidate = await resolveDesktopSystemNotificationCandidate(
      groupCreate,
      groupBump,
      "viewer_1",
      queryClient,
    )
    expect(candidate).toEqual({
      viewerUserId: "viewer_1",
      title: "Launch Crew",
      body: "Ada: Hello there",
      target: {
        kind: "dm",
        channelId: "grp12345",
        messageId: "message_1",
        seq: 7,
      },
    })
    expect(channelMetadataMocks.fetch).not.toHaveBeenCalled()
  })

  it("classifies group_dm side threads as group_dm_thread and formats title with parent group and thread names", async () => {
    const queryClient = await createClient()
    const registry = getCommunityDbRegistry(queryClient)!
    await registry.collections.channels.utils.writeInsert([
      {
        id: "grp12345",
        serverId: null,
        categoryId: null,
        name: "Launch Crew",
        type: "group_dm",
        topic: "",
        position: 0,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: "author_1",
        messageCount: 1,
        archived: false,
        muted: false,
        lastMessageAt: "2026-09-12T00:00:00.000Z",
        createdAt: "2026-09-12T00:00:00.000Z",
        tags: [],
        pending: false,
      },
      {
        id: "th_grp_1",
        serverId: null,
        categoryId: null,
        name: "Release notes",
        type: "thread",
        topic: "",
        position: 0,
        parentChannelId: "grp12345",
        parentMessageId: "op_1",
        creatorId: "author_1",
        messageCount: 2,
        archived: false,
        muted: false,
        lastMessageAt: "2026-09-12T00:01:00.000Z",
        createdAt: "2026-09-12T00:01:00.000Z",
        tags: [],
        pending: false,
      },
    ])
    const threadCreate: CommunityMessageCreate = {
      type: "community:message.create",
      channelId: "th_grp_1",
      parentChannelId: "grp12345",
      message: create.message,
    }
    const threadBump: UnreadBump = {
      type: "community:unread.bump",
      userId: "viewer_1",
      channelId: "th_grp_1",
    }
    const candidate = await resolveDesktopSystemNotificationCandidate(
      threadCreate,
      threadBump,
      "viewer_1",
      queryClient,
    )
    expect(candidate).toEqual({
      viewerUserId: "viewer_1",
      title: "Launch Crew · Release notes",
      body: "Ada: Hello there",
      target: {
        kind: "dm",
        channelId: "th_grp_1",
        messageId: "message_1",
        seq: 7,
      },
    })
    expect(channelMetadataMocks.fetch).not.toHaveBeenCalled()
  })

  it("suppresses desktop notification candidates for passive unread bumps", () => {
    expect(buildDesktopSystemNotificationCandidate(
      create,
      { ...bump, passive: true },
      "viewer_1",
      {
        conversationKind: "channel",
        serverName: "Studio",
        channelName: "general",
      },
    )).toBeNull()
  })

  it("formats cached 1:1 DM sidechats with Bot name + topic (never Group chat) and 0 metadata fetches (P1 #15)", async () => {
    const queryClient = await createClient()
    const registry = getCommunityDbRegistry(queryClient)!
    registry.collections.channels.utils.writeBatch(() => {
      registry.collections.channels.utils.writeUpsert({
        id: "dm_alli",
        serverId: null,
        categoryId: null,
        name: null,
        type: "dm",
        topic: "",
        position: 0,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: null,
        messageCount: 1,
        archived: false,
        muted: false,
        lastMessageAt: "2026-12-25T00:00:00.000Z",
        createdAt: "2026-12-25T00:00:00.000Z",
        tags: [],
        pending: false,
      })
      registry.collections.channels.utils.writeUpsert({
        id: "ch_sc_titled",
        serverId: null,
        categoryId: null,
        name: "Fix OAuth callback race",
        type: "thread",
        topic: "",
        position: 0,
        parentChannelId: "dm_alli",
        parentMessageId: "op_sc_1",
        creatorId: "viewer_1",
        messageCount: 2,
        archived: false,
        muted: false,
        lastMessageAt: "2026-12-25T00:01:00.000Z",
        createdAt: "2026-12-25T00:01:00.000Z",
        tags: [],
        pending: false,
      })
      registry.collections.channels.utils.writeUpsert({
        id: "ch_sc_default",
        serverId: null,
        categoryId: null,
        name: "Sidechat",
        type: "thread",
        topic: "",
        position: 0,
        parentChannelId: "dm_alli",
        parentMessageId: "op_sc_2",
        creatorId: "viewer_1",
        messageCount: 2,
        archived: false,
        muted: false,
        lastMessageAt: "2026-12-25T00:02:00.000Z",
        createdAt: "2026-12-25T00:02:00.000Z",
        tags: [],
        pending: false,
      })
    })
    channelMetadataMocks.fetch.mockReset()
    const titledCandidate = await resolveDesktopSystemNotificationCandidate(
      {
        type: "community:message.create",
        channelId: "ch_sc_titled",
        parentChannelId: "dm_alli",
        message: { ...create.message, authorId: "bot_alli", authorName: "Alli", content: "Ready to verify" },
      },
      { type: "community:unread.bump", userId: "viewer_1", channelId: "ch_sc_titled" },
      "viewer_1",
      queryClient,
    )
    expect(titledCandidate).toEqual({
      viewerUserId: "viewer_1",
      title: "Alli · Fix OAuth callback race",
      body: "Ready to verify",
      target: { kind: "dm", channelId: "ch_sc_titled", messageId: "message_1", seq: 7 },
    })

    const untitledCandidate = await resolveDesktopSystemNotificationCandidate(
      {
        type: "community:message.create",
        channelId: "ch_sc_default",
        parentChannelId: "dm_alli",
        message: { ...create.message, authorId: "bot_alli", authorName: "Alli", content: "Ping" },
      },
      { type: "community:unread.bump", userId: "viewer_1", channelId: "ch_sc_default" },
      "viewer_1",
      queryClient,
    )
    expect(untitledCandidate?.title).toBe("Alli")
    expect(channelMetadataMocks.fetch).not.toHaveBeenCalled()
  })

  it("fetches only child metadata once (never refetches parent DM) for an uncached DM sidechat (P1 #15)", async () => {
    const queryClient = await createClient()
    const registry = getCommunityDbRegistry(queryClient)!
    const parentDm = {
      id: "dm_alli",
      serverId: null,
      categoryId: null,
      name: null,
      type: "dm" as const,
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T00:00:00.000Z",
      createdAt: "2026-12-25T00:00:00.000Z",
    }
    const childThread = {
      id: "ch_sc_uncached",
      serverId: null,
      categoryId: null,
      name: "Release notes",
      type: "thread" as const,
      topic: "",
      position: 0,
      parentChannelId: "dm_alli",
      parentMessageId: "op_sc_3",
      creatorId: "viewer_1",
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T00:03:00.000Z",
      createdAt: "2026-12-25T00:03:00.000Z",
    }
    channelMetadataMocks.fetch.mockReset()
    channelMetadataMocks.fetch.mockImplementationOnce(async () => {
      const entry = conversationEntryFromChannel(childThread, "viewer_1")
      return { ...entry, parent: parentDm }
    })

    const candidate = await resolveDesktopSystemNotificationCandidate(
      {
        type: "community:message.create",
        channelId: "ch_sc_uncached",
        parentChannelId: "dm_alli",
        message: { ...create.message, authorId: "bot_alli", authorName: "Alli", content: "Draft done" },
      },
      { type: "community:unread.bump", userId: "viewer_1", channelId: "ch_sc_uncached" },
      "viewer_1",
      queryClient,
    )

    expect(candidate).toEqual({
      viewerUserId: "viewer_1",
      title: "Alli · Release notes",
      body: "Draft done",
      target: { kind: "dm", channelId: "ch_sc_uncached", messageId: "message_1", seq: 7 },
    })
    expect(channelMetadataMocks.fetch).toHaveBeenCalledTimes(1)
    expect(channelMetadataMocks.fetch.mock.calls[0]?.[0]).toContain("/channels/ch_sc_uncached/")
    expect(registry.collections.channels.get("dm_alli")?.type).toBe("dm")
  })

  it("refetches missing title for a cached unnamed DM sidechat and falls back cleanly on fetch error", async () => {
    const queryClient = await createClient()
    const registry = getCommunityDbRegistry(queryClient)!
    const parentDm = {
      id: "dm_parent_only",
      serverId: null,
      categoryId: null,
      name: null,
      type: "dm" as const,
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T00:00:00.000Z",
      createdAt: "2026-12-25T00:00:00.000Z",
    }
    const unnamedCachedThread = {
      id: "ch_sc_unnamed",
      serverId: null,
      categoryId: null,
      name: "",
      type: "thread" as const,
      topic: "",
      position: 0,
      parentChannelId: "dm_parent_only",
      parentMessageId: "op_unnamed",
      creatorId: "viewer_1",
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T00:03:00.000Z",
      createdAt: "2026-12-25T00:03:00.000Z",
    }
    const toRow = (ch: typeof parentDm | typeof unnamedCachedThread) => ({
      ...ch,
      muted: false,
      tags: [] as string[],
      pending: false,
    })
    registry.collections.channels.utils.writeBatch(() => {
      registry.collections.channels.utils.writeUpsert(toRow(parentDm))
      registry.collections.channels.utils.writeUpsert(toRow(unnamedCachedThread))
    })

    // 1. Cached dm_thread with empty name fetches child metadata to hydrate title
    channelMetadataMocks.fetch.mockReset()
    channelMetadataMocks.fetch.mockResolvedValueOnce({
      ...conversationEntryFromChannel({ ...unnamedCachedThread, name: "Fetched Title" }, "viewer_1"),
      parent: parentDm,
    })
    const hydrated = await resolveDesktopSystemNotificationCandidate(
      {
        type: "community:message.create",
        channelId: "ch_sc_unnamed",
        parentChannelId: "dm_parent_only",
        message: { ...create.message, authorId: "bot_alli", authorName: "Alli", content: "Updated" },
      },
      { type: "community:unread.bump", userId: "viewer_1", channelId: "ch_sc_unnamed" },
      "viewer_1",
      queryClient,
    )
    expect(hydrated?.title).toBe("Alli · Fetched Title")

    // 2. Cached dm_thread with empty name falls back cleanly when metadata fetch fails
    registry.collections.channels.utils.writeBatch(() => {
      registry.collections.channels.utils.writeUpsert(toRow({ ...unnamedCachedThread, id: "ch_sc_fail", name: "" }))
    })
    channelMetadataMocks.fetch.mockRejectedValueOnce(new Error("network down"))
    const fallbackRes = await resolveDesktopSystemNotificationCandidate(
      {
        type: "community:message.create",
        channelId: "ch_sc_fail",
        parentChannelId: "dm_parent_only",
        message: { ...create.message, authorId: "bot_alli", authorName: "Alli", content: "Offline msg" },
      },
      { type: "community:unread.bump", userId: "viewer_1", channelId: "ch_sc_fail" },
      "viewer_1",
      queryClient,
    )
    expect(fallbackRes?.title).toBe("Alli")
  })

  it("classifies a direct sidechat as dm_thread (not group_dm_thread) after fetching a missing/cold parent DM", async () => {
    const queryClient = await createClient()
    const registry = getCommunityDbRegistry(queryClient)!
    const parentDm = {
      id: "dm_cold_parent",
      serverId: null,
      categoryId: null,
      name: null,
      type: "dm" as const,
      topic: "",
      position: 0,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T00:00:00.000Z",
      createdAt: "2026-12-25T00:00:00.000Z",
    }
    const childThread = {
      id: "ch_sc_cold_parent",
      serverId: null,
      categoryId: null,
      name: "Cold Parent Topic",
      type: "thread" as const,
      topic: "",
      position: 0,
      parentChannelId: "dm_cold_parent",
      parentMessageId: "op_cold_parent",
      creatorId: "viewer_1",
      messageCount: 1,
      archived: false,
      lastMessageAt: "2026-12-25T00:03:00.000Z",
      createdAt: "2026-12-25T00:03:00.000Z",
    }

    // Seed the child conversation entry query, then evict the parent DM row from collections so
    // the parent DM must be fetched via the cold-parent fallback branch.
    const { seedConversationEntry } = await import("@/test/conversation-entry-fixtures")
    await seedConversationEntry(
      queryClient,
      { ...conversationEntryFromChannel(childThread, "viewer_1"), parent: parentDm },
      { channelId: childThread.id, serverId: null },
    )
    registry.collections.channels.utils.writeBatch(() => {
      registry.collections.channels.utils.writeDelete(parentDm.id)
    })
    expect(registry.collections.channels.get(parentDm.id)).toBeUndefined()

    channelMetadataMocks.fetch.mockReset()
    channelMetadataMocks.fetch.mockResolvedValueOnce({
      ...conversationEntryFromChannel(parentDm, "viewer_1"),
      peer: { id: "bot_alli", name: "Alli", discriminator: "6011", avatar: null, avatarVersion: 1 },
      profiles: [{ id: "bot_alli", name: "Alli", discriminator: "6011", avatar: null, avatarVersion: 1 }],
      surfaceReceipt: { channelId: parentDm.id, surfaceKind: "dm" },
    })

    const candidate = await resolveDesktopSystemNotificationCandidate(
      {
        type: "community:message.create",
        channelId: childThread.id,
        parentChannelId: parentDm.id,
        message: { ...create.message, authorId: "bot_alli", authorName: "Alli", content: "Cold cache reply" },
      },
      { type: "community:unread.bump", userId: "viewer_1", channelId: childThread.id },
      "viewer_1",
      queryClient,
    )

    expect(candidate).toEqual({
      viewerUserId: "viewer_1",
      title: "Alli · Cold Parent Topic",
      body: "Cold cache reply",
      target: { kind: "dm", channelId: childThread.id, messageId: "message_1", seq: 7 },
    })
    expect(channelMetadataMocks.fetch).toHaveBeenCalledTimes(1)
    expect(channelMetadataMocks.fetch.mock.calls[0]?.[0]).toContain(`/channels/${parentDm.id}/`)
    expect(registry.collections.channels.get(parentDm.id)?.type).toBe("dm")
  })

})
