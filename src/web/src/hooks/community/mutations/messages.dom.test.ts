import { messageProfilesFixture } from "@/test/community-resource-fixtures"
import { AccountAttentionSnapshotSchema, AttentionIncludedChannelSchema, AttentionIncludedMessageSchema, extractDecisionCardFromEmbeds, type AccountAttentionSnapshot, BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { messageResourceFixture, channelResourceFixture, serverResourceFixture, fullResourceBundleFixture, messageSeedFixture } from "@/test/community-resource-fixtures"
import { serverDirectoryFixture } from "@/test/community-resource-fixtures"
import { serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { getMessageStreamState, canonicalMessageReader } from "@/test/community-query-owner"
import { materializeMessageStream } from "@/lib/community/messages/message-stream"
import { createElement, type PropsWithChildren } from "react"
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import type { Msg } from "@/lib/community/models/message"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { ingestMessages } from "@/lib/community-db/sync"

const apiFetchMock = vi.fn(), toastMock = vi.fn(), clearNativeNotificationsMock = vi.fn()
let lastToastApiErrorMap: Record<string, () => string> | undefined
vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  toastApiError: (
    error: unknown,
    fallback: string,
    options?: (() => void) | { assertActive?: () => void; map?: Record<string, () => string> },
  ) => {
    const assertActive = typeof options === "function" ? options : options?.assertActive
    if (options && typeof options === "object") lastToastApiErrorMap = options.map
    try {
      assertActive?.()
    } catch {
      return
    }
    toastMock(error instanceof Error && error.message ? error.message : fallback)
  },
}))
vi.mock("@/hooks/community/use-native-system-notifications", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-native-system-notifications")>(),
  clearNativeSystemNotificationsForViewer: (...args: unknown[]) => clearNativeNotificationsMock(...args),
}))
vi.mock("sonner", () => ({ toast: Object.assign((...args: unknown[]) => toastMock(...args), { error: (...args: unknown[]) => toastMock(...args), success: (...args: unknown[]) => toastMock(...args) }) }))
let capturedQc: QueryClient, canonicalRegistry: CommunityDbRegistry
let active: { mutateAsync: (args: never) => Promise<unknown> }
function Owner({ children }: PropsWithChildren) { return createElement(QueryClientProvider, { client: capturedQc }, createElement(CommunityDbProvider, { registry: canonicalRegistry }, children)) }
function mountHook<T>(hook: () => T): T {
  const rendered = renderHook(hook, { wrapper: Owner })
  const value = rendered.result.current
  if (value && typeof value === "object" && "mutateAsync" in value) active = value as typeof active
  return value
}
async function runMutation<Args>(args: Args) {
  let data: unknown
  await act(async () => { data = await active.mutateAsync(args as never) })
  return { data }
}
function startMutation<Args>(args: Args) {
  let pending!: Promise<unknown>
  act(() => { pending = active.mutateAsync(args as never).catch((error) => error) })
  return pending
}
async function loadMod() { return import("./messages") }

function makeCache(msgs: Array<{ id: string } & Record<string, unknown>> = []) {
  return {
    pages: [{ ids: msgs.map((msg) => msg.id), hasMore: false }],
    pageParams: [null],
  }
}

function postedMessage(id: string, seq: number, channelId: string, fields: Partial<import("@alook/shared").CommunityMessageResource> = {}) {
  return messageResourceFixture({ id, seq, channelId,
    createdAt: "2026-08-07T10:00:00.000Z", content: "canonical content", authorId: "u_me",
    authorName: "Canonical Name", authorAvatar: "https://avatar.test/me.png",
    embeds: [{ title: "Canonical embed" }], ...fields })
}

function postedEnvelope(id: string, seq: number, channelId: string, fields: Partial<import("@alook/shared").CommunityMessageResource> = {}) {
  const message = postedMessage(id, seq, channelId, fields)
  return { message, profiles: messageProfilesFixture([message]) }
}

const DEFAULT_SEND_AUTHOR = { id: "u_me", name: "me", avatar: "M" }

function makeSendArgs(
  channelId: string,
  content: string,
  nonce?: string,
  extra: Record<string, unknown> = {},
) {
  return { serverId: "s1", channelId, content, nonce, author: DEFAULT_SEND_AUTHOR, ...extra }
}

function makeMentionQuestionScenario(channelId: string, mentionId: string, questionId: string, questionContent = "Confirm rollout") {
  return attentionScenarioFixture({
    scopes: [{
      scopeId: channelId, channelId, serverId: "s_1", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 5, attentionCount: 1, lastAttentionSeq: 5,
    }],
    items: [
      {
        id: `mention:${mentionId}`, sourceId: mentionId, kind: "mention" as const,
        scopeId: channelId, messageId: mentionId, actorUserId: "u_2",
        createdAt: "2026-11-23T01:00:00.000Z",
      },
      {
        id: `question:${questionId}`, sourceId: questionId, kind: "question" as const,
        scopeId: channelId, messageId: questionId, actorUserId: "u_2",
        createdAt: "2026-11-23T01:00:00.000Z",
      },
    ],
    limit: 100,
    truncated: false,
    included: attentionIncluded({
      profiles: [{ userId: "u_2", name: "Two", discriminator: "0002", avatar: "T", avatarVersion: 1 }],
      messages: [
        { id: mentionId, channelId, authorId: "u_2", content: "Ping", createdAt: "2026-11-23T01:00:00.000Z", seq: 5 },
        { id: questionId, channelId, authorId: "u_2", content: questionContent, createdAt: "2026-11-23T01:00:00.000Z", seq: 4, type: "question" },
      ],
    }),
  })
}

function makeSingleMentionScenario() {
  return attentionScenarioFixture({
    scopes: [{
      scopeId: "ch_1", channelId: "ch_1", serverId: "s_1", parentChannelId: null,
      ordinaryUnread: false, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: 1,
    }],
    items: [{
      id: "mention:men_1", kind: "mention" as const, sourceId: "men_1", scopeId: "ch_1",
      messageId: "m_1", actorUserId: "u_2", createdAt: "2026-09-27T00:00:00.000Z",
    }],
    limit: 100,
    truncated: false,
    included: attentionIncluded({
      profiles: [{ userId: "u_2", name: "Two", discriminator: "0002", avatar: "T", avatarVersion: 1 }],
      messages: [{
        id: "m_1", channelId: "ch_1", authorId: "u_2", content: "hello",
        createdAt: "2026-09-27T00:00:00.000Z", seq: 4, type: "chat",
      }],
    }),
  })
}

function sidebarData(threadId = "post_1") {
  return {
    channels: [],
    included: { parentMessages: [] },
    serverNow: "2026-08-07T00:00:00.000Z",
    serverClockOffsetMs: 0,
    threads: [{
      id: threadId,
      parentChannelId: "forum_1",
      parentMessageId: "opener_1",
      title: "Old title",
      activityAt: "2026-08-06T00:00:00.000Z",
      expiresAt: "2026-08-09T00:00:00.000Z",
      unread: false,
    }],
  }
}

async function seedParent(type: "forum" | "text", parentId = "forum_1") {
  const sync = await import("@/lib/community-db/sync")
  sync.ingestServers(canonicalRegistry, serverRailResponseFixture({ servers: [{ id: "s1", name: "Server", initial: "S", active: false, unread: false, mentions: 0, ownerId: "u_me" }] }, (canonicalRegistry)!.accountId))
  sync.ingestServerDetail(canonicalRegistry, serverDirectoryFixture({ id: "s1", name: "Server", discriminator: "0001", description: "", icon: null, ownerId: "u_me", categories: [{ id: "cat_1", name: "Category", channels: [{ id: parentId, name: "Parent", active: false, unread: false, type }] }] }))
  capturedQc.setQueryData(communityKeys.server("s1"), "s1")
}
beforeEach(async () => {
  apiFetchMock.mockReset()
  toastMock.mockReset()
  clearNativeNotificationsMock.mockReset().mockResolvedValue(undefined)
  capturedQc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  canonicalRegistry = createCommunityDbRegistry(capturedQc, "u_me")
  await canonicalRegistry.preload()
})
afterEach(async () => { await capturedQc.cancelQueries(); await canonicalRegistry.cleanup(); capturedQc.clear() })
async function installCanonicalRegistry() { await canonicalRegistry.ready }

function attentionIncluded(overrides: {
  messages?: Array<Record<string, unknown>>
  profiles?: Array<Record<string, unknown>>
} = {}) {
  return {
    servers: [{ id: "s_1", name: "Server", discriminator: "0001" }],
    channels: [{ categoryId: null, topic: "", position: 0, messageCount: 0, createdAt: "2026-10-01T00:00:00Z",
      id: "channel", serverId: "s_1", name: "Channel", type: "text",
      parentChannelId: null, parentMessageId: null, creatorId: null,
      archived: false, lastMessageAt: null,
    }, { categoryId: null, topic: "", position: 0, messageCount: 0, createdAt: "2026-10-01T00:00:00Z",
      id: "ch_1", serverId: "s_1", name: "Channel", type: "text",
      parentChannelId: null, parentMessageId: null, creatorId: null,
      archived: false, lastMessageAt: null,
    }],
    dms: [],
    profiles: overrides.profiles ?? [],
    messages: overrides.messages ?? [],
  }
}

function attentionScenarioFixture(scenario: Pick<AccountAttentionSnapshot, "scopes" | "items" | "limit" | "truncated"> & { included?: ReturnType<typeof attentionIncluded> }) {
  const scopes = scenario.scopes
  const channels = scopes.map(scope => channelResourceFixture({ id: scope.channelId, serverId: scope.serverId ?? null,
    type: scope.serverId ? "text" : "dm", name: scope.serverId ? "Channel" : null }))
  const servers = [...new Set(scopes.flatMap(scope => scope.serverId ? [scope.serverId] : []))].map(id => serverResourceFixture({ id, ownerId: "u_me" }))
  const declaredProfiles = new Map((scenario.included?.profiles ?? []).map(profile => [String(profile.userId), profile]))
  const peerIds = scopes.filter(scope => !scope.serverId).map(scope => `peer-${scope.channelId}`)
  const profiles = [...new Set([...scenario.items.flatMap(item => item.actorUserId ? [item.actorUserId] : item.messageId ? ["system"] : []), ...peerIds, ...declaredProfiles.keys()])].map(id => {
    const declared = declaredProfiles.get(id)
    return { id, name: typeof declared?.name === "string" ? declared.name : id,
      discriminator: typeof declared?.discriminator === "string" ? declared.discriminator : "0042",
      avatar: typeof declared?.avatar === "string" ? declared.avatar : null,
      avatarVersion: typeof declared?.avatarVersion === "number" ? declared.avatarVersion : 0 }
  })
  const declaredMessages = new Map((scenario.included?.messages ?? []).map(message => [String(message.id), message]))
  const messages = [...new Set(scenario.items.flatMap(item => item.messageId ? [item.messageId] : []))].map(id => {
    const item = scenario.items.find(row => row.messageId === id)!
    const scope = scopes.find(row => row.scopeId === item.scopeId)!
    const declared = declaredMessages.get(id)
    return messageResourceFixture({ id, channelId: scope.channelId, authorId: item.actorUserId ?? "system", seq: scope.lastAttentionSeq ?? scope.lastUnreadSeq, createdAt: item.createdAt,
      ...(typeof declared?.content === "string" ? { content: declared.content } : {}),
      ...(typeof declared?.seq === "number" ? { seq: declared.seq } : {}) })
  })
  const resources = fullResourceBundleFixture("u_me", servers, channels, messages, profiles)
  const included = { servers: servers.map(({ id, name, discriminator }) => ({ id, name, discriminator })),
    channels: channels.filter(row => row.type !== "dm").map(row => AttentionIncludedChannelSchema.strip().parse(row)),
    dms: scopes.filter(scope => !scope.serverId).map(scope => {
      const profile = profiles.find(row => row.id === `peer-${scope.channelId}`)!
      return { id: scope.channelId, userId: profile.id, name: profile.name, discriminator: "1234", avatar: profile.avatar, avatarVersion: profile.avatarVersion,
        lastMessageAt: "2026-09-27T00:00:00Z", lastUnreadSeq: scope.lastUnreadSeq }
    }),
    profiles: profiles.map(({ id, ...profile }) => ({ userId: id, ...profile })),
    messages: messages.map(row => AttentionIncludedMessageSchema.strip().parse(row)),
  }
  return AccountAttentionSnapshotSchema.parse({ scopes, items: scenario.items, limit: scenario.limit, truncated: scenario.truncated, resources, included })
}

async function seedCanonicalParent(type: "forum" | "text") {
  if (!canonicalRegistry) throw new Error("canonical test registry is not active")
  const sync = await import("@/lib/community-db/sync")
  sync.ingestServers(canonicalRegistry, serverRailResponseFixture({ servers: [{
    id: "s1", name: "Server", initial: "S", active: false, unread: false,
    mentions: 0, ownerId: "u_me",
  }] }, (canonicalRegistry)!.accountId))
  sync.ingestServerDetail(canonicalRegistry, serverDirectoryFixture({
    id: "s1", name: "Server", discriminator: "0001", description: "",
    icon: null, ownerId: "u_me", categories: [{
      id: "cat_1", name: "Category", channels: [{
        id: "forum_1", name: "Parent", active: false, unread: false, type,
      }],
    }],
  }))
}

async function seedCanonicalSidebar() {
  await seedCanonicalParent("forum")
  const sync = await import("@/lib/community-db/sync")
  const server = serverResourceFixture({ id: "s1", ownerId: "u_me" })
  const parent = channelResourceFixture({ id: "forum_1", serverId: "s1", type: "forum" })
  const channel = channelResourceFixture({ id: "post_1", serverId: "s1", name: "Post", type: "thread", parentChannelId: "forum_1", parentMessageId: "opener_1", lastMessageAt: "2026-08-06T00:00:00.000Z" })
  const opener = messageResourceFixture({ id: "opener_1", channelId: "forum_1", content: "Old title" })
  sync.publishCommunityForumSidebar(capturedQc, { serverId: "s1", resources: fullResourceBundleFixture("u_me", [server], [parent, channel], [opener], messageProfilesFixture([opener])),
    channels: [{ ...channel, activityAt: channel.lastMessageAt!, unread: false, participating: true }], openers: [opener],
    proof: { token: sync.captureCommunityLiveSnapshotToken(capturedQc) } })
}

async function canonicalSidebar() {
  const { getForumSidebarBase } = await import("../use-forum-sidebar-threads")
  return getForumSidebarBase(capturedQc, "s1")
}

// ── useSendMessage ────────────────────────────────────────────────────────

describe("useSendMessage — happy path", () => {
  it.each([
    ["POST→WS→base", ["post", "ws", "base"]],
    ["WS→POST→base", ["ws", "post", "base"]],
    ["base→POST→WS", ["base", "post", "ws"]],
    ["WS→base→POST", ["ws", "base", "post"]],
    ["POST→matching GET base", ["post", "matchingBase"]],
    ["matching GET base→POST", ["matchingBase", "post"]],
  ] as const)("keeps one rich confirmed row and releases previews once for %s", async (_name, stages) => {
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    const runtime = canonicalRegistry.runtime
    runtime.ui.actions.setCurrentServerId(scope.serverId)
    runtime.ui.actions.subscribe({ channelId: scope.id })
    const replyTo = { id: "reply_1", authorId: "reply-author", authorName: "Reply Author", text: "preview" }
    const { text: _previewText, ...replyRelation } = replyTo
    const replyTarget = messageResourceFixture({ id: replyTo.id, channelId: scope.id, authorId: "reply-author", authorName: replyTo.authorName, content: "preview" })
    const attachment = { id: "file_1", filename: "notes.txt", contentType: "text/plain", size: 1024 }
    const remoteAttachment = { id: attachment.id, kind: "file" as const, name: attachment.filename,
      url: "/api/community/channels/ch_1/attachments/file_1", contentType: attachment.contentType,
      sizeBytes: attachment.size, size: "1.0\u00A0KB" }
    const wireAttachment = { id: attachment.id, name: remoteAttachment.name, url: remoteAttachment.url, contentType: remoteAttachment.contentType, sizeBytes: remoteAttachment.sizeBytes, thumbnailUrl: null, width: null, height: null }
    const revoke = vi.fn(), originalRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = revoke
    try {
      runtime.messageStream.actions.accept(scope, { nonce: "n1", tempId: "temp_n1",
        message: { type: "chat", content: "optimistic", authorId: "u_me", replyTo },
        localUploads: [{ file: new File(["local"], "notes.txt", { type: "text/plain" }), previewObjectUrl: "blob:owned" }],
      })
      runtime.messageStream.actions.dispatch(scope, { type: "uploadSettled", nonce: "n1", attachments: [remoteAttachment] })
      let release!: (value: unknown) => void
      apiFetchMock.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
      const mod = await loadMod()
      mountHook(() => mod.useSendMessage())
      const pending = startMutation({ serverId: scope.serverId, channelId: scope.id,
        content: "hi", nonce: "n1", replyToId: replyTo.id, attachments: [attachment] })
      await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
      const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
      const { getMessageStreamState } = await import("@/test/community-query-owner")
      const { materializeMessageStream } = await import("@/lib/community/messages/message-stream")
      const older = messageResourceFixture({ id: "older", channelId: scope.id, seq: 1, content: "anchor", authorId: "peer", createdAt: "2026-08-07T09:00:00.000Z" })
      let currentBase: import("@/lib/community/messages/message-stream").CanonicalMessage[] = [older]
      for (const stage of stages) {
        if (stage === "post") {
          await act(async () => { release({ relatedMessages: [replyTarget], profiles: messageProfilesFixture([postedMessage("server_id_1", 9, scope.id, { clientNonce: "n1", replyToId: replyTo.id, replyTo: replyRelation, attachments: [wireAttachment] })]), message: postedMessage("server_id_1", 9, scope.id, { clientNonce: "n1", replyToId: replyTo.id, replyTo: replyRelation, attachments: [wireAttachment] }) }); await pending })
          expect(getMessageStreamState(capturedQc, scope).liveIds).toContain("server_id_1")
          expect(materializeMessageStream([], getMessageStreamState(capturedQc, scope), canonicalMessageReader(capturedQc)).find(row => row.id === "server_id_1")).toMatchObject({
            id: "server_id_1", seq: 9, authorName: "Canonical Name", content: "canonical content",
            authorAvatar: "https://avatar.test/me.png", createdAt: "2026-08-07T10:00:00.000Z",
            embeds: [{ title: "Canonical embed" }], replyTo, attachments: [remoteAttachment], clientNonce: "n1", failed: false,
          })
        } else if (stage === "ws") {
          await act(async () => { dispatchCommunityWsEvent({ relatedMessages: [replyTarget], profiles: messageProfilesFixture([{ id: "server_id_1", channelId: scope.id, seq: 9, type: "chat", authorId: "u_me",
              authorName: "Canonical Name", authorAvatar: "https://avatar.test/me.png", authorAvatarVersion: 0, content: "canonical content",
              createdAt: "2026-08-07T10:00:00.000Z", clientNonce: "n1", replyToId: replyTo.id, replyTo: replyRelation,
              embeds: [{ title: "Canonical embed" }],
              attachments: [wireAttachment],
            }]), type: "community:message.create", serverId: scope.serverId,
            channelId: scope.id, message: { id: "server_id_1", channelId: scope.id, seq: 9, type: "chat", authorId: "u_me",
              authorName: "Canonical Name", authorAvatar: "https://avatar.test/me.png", authorAvatarVersion: 0, content: "canonical content",
              createdAt: "2026-08-07T10:00:00.000Z", clientNonce: "n1", replyToId: replyTo.id, replyTo: replyRelation,
              embeds: [{ title: "Canonical embed" }],
              attachments: [wireAttachment],
            } }, { deliveryMode: "single", queryClient: capturedQc, communityStore: runtime.ui, wsStore: runtime.ws,
              sub: { channelId: scope.id }, viewerUserIdRef: { current: "u_me" },
              matchesFocus: event => event.channelId === scope.id }) })
        } else if (stage === "matchingBase") {
          const { channelMessagesQueryFn } = await import("@/hooks/community/use-messages")
          const { decodeCommunityReadResponse } = await import("@/lib/community/read-response")
          const path = `/api/community/channels/${scope.id}/messages`
          const confirmed = postedMessage("server_id_1", 9, scope.id, { clientNonce: "n1", replyToId: replyTo.id, replyTo: replyRelation, attachments: [wireAttachment] })
          apiFetchMock.mockResolvedValueOnce(decodeCommunityReadResponse(path, "GET", new Response(null, { headers: { "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION) } }), { profiles: messageProfilesFixture([older, confirmed]),
            contractVersion: BUSINESS_SCHEMA_VERSION, relatedMessages: [replyTarget], channelId: scope.id, messages: [older, confirmed],
            surfaceReceipt: { channelId: scope.id, surfaceKind: "channel" },
            page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 9 },
          }))
          await act(async () => { await channelMessagesQueryFn(scope.id, undefined, { queryClient: capturedQc })({ pageParam: { mode: "newest" } })
            const canonical = canonicalRegistry.collections.messages.get(confirmed.id)
            if (typeof canonical?.seq !== "number") throw new Error("Missing confirmed canonical seq")
            currentBase = [older, { ...canonical, seq: canonical.seq }]
            runtime.messageStream.actions.dispatch(scope, { type: "baseChanged", messages: currentBase, latestSeq: 9 }) })
          expect(canonicalRegistry.collections.messages.get(confirmed.id)?.attachments).toEqual([wireAttachment])
          expect(materializeMessageStream(currentBase, getMessageStreamState(capturedQc, scope), canonicalMessageReader(capturedQc))).toEqual([
            expect.objectContaining({ id: older.id }),
            expect.objectContaining({ id: confirmed.id, replyTo, attachments: [remoteAttachment] }),
          ])
        } else {
          await act(async () => { ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [older]))
            runtime.messageStream.actions.dispatch(scope, { type: "baseChanged", messages: [older], latestSeq: 100 }) })
        }
      }
      const overlay = getMessageStreamState(capturedQc, scope)
      expect(overlay.outboxByNonce.size).toBe(0)
      expect(materializeMessageStream(currentBase, overlay, canonicalMessageReader(capturedQc)).filter(row => row.id === "server_id_1")).toEqual([
        expect.objectContaining({ seq: 9, content: "canonical content", replyTo, attachments: [remoteAttachment],
          ...(!stages.some(stage => stage === "matchingBase") ? { failed: false } : {}) }),
      ])
      expect(materializeMessageStream(currentBase, overlay, canonicalMessageReader(capturedQc)).find(row => row.id === "server_id_1")?.failed).not.toBe(true)
      runtime.messageStream.actions.dispatch(scope, { type: "baseChanged", messages: [older], latestSeq: 100 })
      runtime.messageStream.actions.removeScope(scope)
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:owned")
    } finally { URL.revokeObjectURL = originalRevoke }
  })

  it("keeps Query base-only and acknowledges the accepted overlay intent", async () => {
    capturedQc.setQueryData(communityKeys.channelMessages("ch_1"), makeCache([]))
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("server_id_1", 9, "ch_1", { clientNonce: "n1" }))

    const mod = await loadMod()
    canonicalRegistry.runtime.messageStream.actions.accept(
      { kind: "channel", id: "ch_1", serverId: "s1" },
      { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi", authorId: "u_me" }, localUploads: [] },
    )
    mountHook(() => mod.useSendMessage()) // populate capturedConfig
    await runMutation(makeSendArgs("ch_1", "hi", "n1"))

    const cache = capturedQc.getQueryData<{ pages: { ids: string[] }[] }>(
      communityKeys.channelMessages("ch_1"),
    )
    expect(cache?.pages[0].ids).toEqual([])
    const overlay = getMessageStreamState(capturedQc, { kind: "channel", id: "ch_1", serverId: "s1" })
    expect(overlay.outboxByNonce.size).toBe(0)
    expect(overlay.liveIds.length).toBe(1)
    expect(overlay.liveIds).toContain("server_id_1")
    expect(materializeMessageStream([], overlay, canonicalMessageReader(capturedQc)).find(row => row.id === "server_id_1")).toMatchObject({ seq: 9, authorId: "u_me", content: "canonical content", clientNonce: "n1" })
    expect(canonicalRegistry.collections.messages.get("server_id_1")).toMatchObject({ authorId: "u_me", content: "canonical content", embeds: [{ title: "Canonical embed" }] })
    expect(canonicalRegistry.collections.profiles.get("u_me")).toMatchObject({ id: "u_me", name: "Canonical Name", discriminator: "0042", avatar: "https://avatar.test/me.png", avatarVersion: 0 })
  })

  it("re-ranks a loaded participating forum thread from the canonical send timestamp", async () => {
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("server_id_1", 9, "post_1"))
    const mod = await loadMod()
    await installCanonicalRegistry()
    await seedCanonicalSidebar()
    mountHook(() => mod.useSendMessage())

    await runMutation(makeSendArgs("post_1", "hi", undefined, { forumParentChannelId: "forum_1" }))

    expect((await canonicalSidebar()).threads[0]).toMatchObject({
      activityAt: "2026-08-07T10:00:00.000Z",
      expiresAt: "2026-08-10T10:00:00.000Z",
    })
  })

  it("invalidates the sidebar collection when a just-enrolled thread is not loaded", async () => {
    const sidebarKey = communityKeys.forumSidebarThreads("s1")
    capturedQc.setQueryData(sidebarKey, { ...sidebarData(), threads: [] })
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("server_id_1", 9, "post_new"))
    const mod = await loadMod()
    await installCanonicalRegistry()
    await seedCanonicalParent("forum")
    mountHook(() => mod.useSendMessage())

    await runMutation(makeSendArgs("post_new", "hi", undefined, { forumParentChannelId: "forum_1" }))

    await vi.waitFor(() => {
      expect(capturedQc.getQueryState(sidebarKey)?.isInvalidated).toBe(true)
    })
  })

  it("refreshes the shared sidebar when sending in an ordinary text thread", async () => {
    await seedParent("text", "text_parent")
    const baseKey = communityKeys.forumSidebarThreads("s1")
    const retainedKey = communityKeys.forumSidebarRetained("s1", "forum_post")
    capturedQc.setQueryData(baseKey, sidebarData())
    capturedQc.setQueryData(retainedKey, { id: "forum_post" })
    const before = [
      capturedQc.getQueryData(baseKey),
      capturedQc.getQueryData(retainedKey),
    ]
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("server_id_1", 9, "text_thread"))
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())

    await runMutation(makeSendArgs("text_thread", "hi", undefined, { forumParentChannelId: "text_parent" }))

    expect(capturedQc.getQueryState(baseKey)?.isInvalidated).toBe(true)
    expect([
      capturedQc.getQueryData(baseKey),
      capturedQc.getQueryData(retainedKey),
    ]).toEqual(before)
  })
})

describe("useSendMessage — rollback", () => {
  it("marks the optimistic row as failed on server error", async () => {
    capturedQc.setQueryData(communityKeys.channelMessages("ch_1"), makeCache([]))
    apiFetchMock.mockRejectedValueOnce(new Error("boom"))
    const mod = await loadMod()
    canonicalRegistry.runtime.messageStream.actions.accept(
      { kind: "channel", id: "ch_1", serverId: "s1" },
      { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi" }, localUploads: [] },
    )
    mountHook(() => mod.useSendMessage())
    await runMutation(makeSendArgs("ch_1", "hi", "n1")).catch(() => { })
    const cache = capturedQc.getQueryData<{ pages: { ids: string[] }[] }>(
      communityKeys.channelMessages("ch_1"),
    )
    expect(cache?.pages[0].ids).toEqual([])
    expect(getMessageStreamState(capturedQc, { kind: "channel", id: "ch_1", serverId: "s1" }).outboxByNonce.get("n1")?.status).toBe("failed")
  })

  it(
    "resets cached uploadedAttachmentId on HTTP 400 only for re-uploadable files, keeping >10 MiB settled siblings",
    async () => {
      const { ApiError } = await import("@/lib/errors")
      const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
      const bigReloaded = new File([], "big.mp4", { type: "video/mp4" })
      const photo = new File([new Uint8Array([1, 2, 3])], "photo.jpg", { type: "image/jpeg" })
      canonicalRegistry.runtime.messageStream.actions.accept(scope, {
        nonce: "n_400",
        tempId: "temp_n400",
        message: { type: "chat", content: "mixed attachments" },
        localUploads: [
          { file: bigReloaded, uploadedAttachmentId: "att_big_keep", uploadedSizeBytes: 15_000_000 },
          { file: photo, uploadedAttachmentId: "att_stale_1" },
        ],
      })
      canonicalRegistry.runtime.messageStream.actions.dispatch(scope, {
        type: "uploadSettled",
        nonce: "n_400",
        attachments: [
          {
            id: "att_big_keep",
            name: "big.mp4",
            url: "/api/community/channels/ch_1/attachments/att_big_keep",
            contentType: "video/mp4",
            sizeBytes: 15_000_000,
          } as never,
          {
            id: "att_stale_1",
            name: "photo.jpg",
            url: "/api/community/channels/ch_1/attachments/att_stale_1",
            contentType: "image/jpeg",
            sizeBytes: 3,
          } as never,
        ],
      })
      apiFetchMock.mockRejectedValueOnce(new ApiError("Invalid attachment", 400))
      const mod = await loadMod()
      mountHook(() => mod.useSendMessage())
      await runMutation(makeSendArgs("ch_1", "mixed attachments", "n_400")).catch(() => {})
      const failed = getMessageStreamState(capturedQc, scope).outboxByNonce.get("n_400")
      expect(failed?.status).toBe("failed")
      expect(failed?.uploadStatus).toBe("failed")
      expect(failed?.localUploads[0]?.uploadedAttachmentId).toBe("att_big_keep")
      expect(failed?.localUploads[1]?.uploadedAttachmentId).toBeUndefined()
    },
  )
})

// Regression pin — the mount-time effect in <MessageList> gates self-send
// auto-scroll on `tail.authorId === viewerUserId`.
describe("useSendMessage — stamps authorId on optimistic row", () => {
  it("optimistic row carries the sender's authorId", async () => {
    capturedQc.setQueryData(communityKeys.channelMessages("ch_1"), makeCache([]))
    const mod = await loadMod()
    canonicalRegistry.runtime.messageStream.actions.accept(
      { kind: "channel", id: "ch_1", serverId: "s1" },
      {
        nonce: "n1",
        tempId: "temp_n1",
        message: { type: "chat", content: "hi", authorId: "u_me" },
        localUploads: [],
      },
    )
    expect(getMessageStreamState(capturedQc, { kind: "channel", id: "ch_1", serverId: "s1" }).outboxByNonce.get("n1")?.message.authorId).toBe("u_me")
    expect(mod.useSendMessage).toBeTypeOf("function")
  })
})

// ── useSendDmMessage ──────────────────────────────────────────────────────

function acceptDmIntent(nonce = "n1") {
  canonicalRegistry.runtime.messageStream.actions.accept(
    { kind: "dm", id: "dm_1" },
    {
      nonce,
      tempId: `temp_${nonce}`,
      message: { type: "chat", content: "hi", authorId: "u_me" },
      localUploads: [],
    },
  )
}

describe("useSendDmMessage — overlay terminal emitter", () => {
  it("keeps Query base-only and emits exactly one postAck", async () => {
    capturedQc.setQueryData(communityKeys.dmMessages("dm_1"), makeCache([]))
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("server_1", 8, "dm_1", { clientNonce: "n1" }))
    const mod = await loadMod()
    acceptDmIntent()
    const dispatch = vi.spyOn(canonicalRegistry.runtime.messageStream.actions, "dispatch")
    mountHook(() => mod.useSendDmMessage())
    await runMutation({ dmId: "dm_1", content: "hi", nonce: "n1" })

    expect(capturedQc.getQueryData(communityKeys.dmMessages("dm_1"))).toEqual(makeCache([]))
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(
      { kind: "dm", id: "dm_1" },
      {
        type: "postAck",
        nonce: "n1",
        message: expect.objectContaining({
          id: "server_1",
          seq: 8,
          authorName: "Canonical Name",
          content: "canonical content",
          clientNonce: "n1",
        }),
      },
    )
  })

  it("keeps the accepted channel intent failed with one native terminal transition after runner rejection", async () => {
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    const runtime = canonicalRegistry.runtime
    runtime.messageStream.actions.accept(scope, { nonce: "runner_failure", tempId: "temp_runner_failure",
      message: { type: "chat", content: "keep optimistic", authorId: "u_me" }, localUploads: [] })
    const dispatch = vi.spyOn(runtime.messageStream.actions, "dispatch")
    apiFetchMock.mockRejectedValueOnce(new Error("send failed"))
    const mod = await loadMod()
    const mutation = mountHook(() => mod.useSendMessage())
    const { runAcceptedMessageIntent } = await import("@/components/community/messages/list/message-channel-controller-send")
    await act(async () => { await expect(runAcceptedMessageIntent({ assertCommand: () => {}, runtime, messageScope: scope, nonce: "runner_failure",
      uploadFileAsync: vi.fn(), sendMessageAsync: mutation.mutateAsync,
      channelId: scope.id, serverId: scope.serverId, viewer: { id: "u_me", name: "Me", avatar: "M" },
    })).resolves.toBeUndefined() })
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(runtime.messageStream.actions.getRetryPayload(scope, "runner_failure")?.message).toMatchObject({ content: "keep optimistic", failed: true })
    expect(dispatch.mock.calls).toEqual([[scope, { type: "postFail", nonce: "runner_failure" }]])
    expect(toastMock).toHaveBeenCalledExactlyOnceWith("send failed")
  })

  it("emits postFail for a generic network failure and leaves Query untouched", async () => {
    capturedQc.setQueryData(communityKeys.dmMessages("dm_1"), makeCache([]))
    apiFetchMock.mockRejectedValueOnce(new Error("boom"))
    const mod = await loadMod()
    acceptDmIntent()
    const dispatch = vi.spyOn(canonicalRegistry.runtime.messageStream.actions, "dispatch")
    mountHook(() => mod.useSendDmMessage())
    await runMutation({ dmId: "dm_1", content: "hi", nonce: "n1" }).catch(() => { })

    expect(capturedQc.getQueryData(communityKeys.dmMessages("dm_1"))).toEqual(makeCache([]))
    expect(getMessageStreamState(capturedQc, { kind: "dm", id: "dm_1" }).outboxByNonce.get("n1")?.status).toBe("failed")
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith(
      { kind: "dm", id: "dm_1" },
      { type: "postFail", nonce: "n1" },
    )
  })

  it("continues the upload intent when its view retires after upload succeeds, before native POST", async () => {
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("confirmed", 12, "ch_1", { content: "keep optimistic", authorName: "Me", authorAvatar: null, clientNonce: "upload-view", createdAt: "2026-10-09T01:00:00Z", embeds: [] }))
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }, runtime = canonicalRegistry.runtime
    const file = new File(["x"], "x.txt", { type: "text/plain" })
    runtime.messageStream.actions.accept(scope, { nonce: "upload-view", tempId: "temp-upload-view", message: { type: "chat", content: "file", authorId: "u_me" }, localUploads: [{ file, previewObjectUrl: "blob:view" }] })
    const dispatch = vi.spyOn(runtime.messageStream.actions, "dispatch"), mod = await loadMod(), mutation = mountHook(() => mod.useSendMessage())
    let current = true, finish!: (value: { id: string; filename: string; contentType: string; size: number }) => void
    const uploadFileAsync = vi.fn(() => new Promise<{ id: string; filename: string; contentType: string; size: number }>(resolve => { finish = resolve }))
    const assertActive = Object.assign(() => { if (!current) throw new DOMException("Retired view", "AbortError") }, { signal: new AbortController().signal })
    const { runAcceptedMessageIntent } = await import("@/components/community/messages/list/message-channel-controller-send")
    await act(async () => {
      const pending = runAcceptedMessageIntent({ assertCommand: () => {}, runtime, messageScope: scope, nonce: "upload-view", assertActive, uploadFileAsync, sendMessageAsync: mutation.mutateAsync,
        channelId: scope.id, serverId: scope.serverId, viewer: { id: "u_me", name: "Me", avatar: "M" } })
      current = false
      finish({ id: "uploaded", filename: "x.txt", contentType: "text/plain", size: 1 })
      await pending
    })
    expect(uploadFileAsync).toHaveBeenCalledOnce()
    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls.some(([, event]) => event.type === "uploadFailed")).toBe(false)
    expect(dispatch.mock.calls.some(([, event]) => event.type === "postAck")).toBe(true)
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("continues the accepted channel intent when its view retires before native POST starts", async () => {
    apiFetchMock.mockResolvedValueOnce(postedEnvelope("confirmed", 12, "ch_1", { content: "keep optimistic", authorName: "Me", authorAvatar: null, clientNonce: "retired_view", createdAt: "2026-10-09T01:00:00Z", embeds: [] }))
    const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
    const runtime = canonicalRegistry.runtime
    runtime.messageStream.actions.accept(scope, { nonce: "retired_view", tempId: "temp_retired_view",
      message: { type: "chat", content: "keep optimistic", authorId: "u_me" }, localUploads: [] })
    const dispatch = vi.spyOn(runtime.messageStream.actions, "dispatch")
    const mod = await loadMod()
    const mutation = mountHook(() => mod.useSendMessage())
    let current = true
    const assertActive = Object.assign(() => { if (!current) throw new DOMException("Retired view", "AbortError") }, { signal: new AbortController().signal })
    const { runAcceptedMessageIntent } = await import("@/components/community/messages/list/message-channel-controller-send")
    await act(async () => {
      const pending = runAcceptedMessageIntent({ assertCommand: () => {}, runtime, messageScope: scope, nonce: "retired_view", assertActive,
        uploadFileAsync: vi.fn(), sendMessageAsync: mutation.mutateAsync,
        channelId: scope.id, serverId: scope.serverId, viewer: { id: "u_me", name: "Me", avatar: "M" },
      })
      current = false
      await expect(pending).resolves.toBeUndefined()
    })
    expect(apiFetchMock).toHaveBeenCalledOnce()
    expect(dispatch.mock.calls.some(([, event]) => event.type === "postFail")).toBe(false)
    expect(dispatch.mock.calls.some(([, event]) => event.type === "postAck")).toBe(true)
    expect(toastMock).not.toHaveBeenCalled()
  })
})

describe("useSendDmMessage — 403 blocked special-case", () => {
  it("removes the temp row and fires the scoped toast, no failed:true state", async () => {
    capturedQc.setQueryData(communityKeys.dmMessages("dm_1"), makeCache([]))
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    apiFetchMock.mockRejectedValueOnce(new ApiError("blocked", 403))
    acceptDmIntent()
    const dispatch = vi.spyOn(canonicalRegistry.runtime.messageStream.actions, "dispatch")
    mountHook(() => mod.useSendDmMessage())
    await runMutation({ dmId: "dm_1", content: "hi", nonce: "n1" }).catch(() => { })
    expect(getMessageStreamState(capturedQc, { kind: "dm", id: "dm_1" }).outboxByNonce.size).toBe(0)
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(dispatch).toHaveBeenCalledWith({ kind: "dm", id: "dm_1" }, { type: "terminalReject", nonce: "n1" })
    expect(capturedQc.getQueryData(communityKeys.dmMessages("dm_1"))).toEqual(makeCache([]))
    expect(toastMock).toHaveBeenCalledWith("You cannot send messages to this user")
  })

  it("regression: a generic 500 still marks the row failed and fires the generic send-failed toast (not the blocked toast)", async () => {
    capturedQc.setQueryData(communityKeys.dmMessages("dm_1"), makeCache([]))
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    apiFetchMock.mockRejectedValueOnce(new ApiError("boom", 500))
    acceptDmIntent()
    mountHook(() => mod.useSendDmMessage())
    await runMutation({ dmId: "dm_1", content: "hi", nonce: "n1" }).catch(() => { })
    expect(getMessageStreamState(capturedQc, { kind: "dm", id: "dm_1" }).outboxByNonce.get("n1")?.status).toBe("failed")
    expect(capturedQc.getQueryData(communityKeys.dmMessages("dm_1"))).toEqual(makeCache([]))
    expect(toastMock).not.toHaveBeenCalledWith("You cannot send messages to this user")
    expect(toastMock).toHaveBeenCalledWith("boom")
  })
})

describe("useSendMessage — 429 rate limit fires a toast + marks failed", () => {
  it("channel 429: toast fires and row is marked failed:true", async () => {
    capturedQc.setQueryData(communityKeys.channelMessages("ch_1"), makeCache([]))
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    apiFetchMock.mockRejectedValueOnce(new ApiError("rate_limited", 429))
    mountHook(() => mod.useSendMessage())
    canonicalRegistry.runtime.messageStream.actions.accept(
      { kind: "channel", id: "ch_1", serverId: "s1" },
      { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi" }, localUploads: [] },
    )
    await runMutation(makeSendArgs("ch_1", "hi", "n1")).catch(() => { })
    const cache = capturedQc.getQueryData<{ pages: { ids: string[] }[] }>(
      communityKeys.channelMessages("ch_1"),
    )
    expect(cache?.pages[0].ids).toEqual([])
    expect(getMessageStreamState(capturedQc, { kind: "channel", id: "ch_1", serverId: "s1" }).outboxByNonce.get("n1")?.status).toBe("failed")
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining("sending messages too quickly"))
  })
})

describe("useSendDmMessage — 429 rate limit fires a toast + marks failed", () => {
  it("DM 429: toast fires and row is marked failed:true (not scrubbed like 403 blocked)", async () => {
    capturedQc.setQueryData(communityKeys.dmMessages("dm_1"), makeCache([]))
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    apiFetchMock.mockRejectedValueOnce(new ApiError("rate_limited", 429))
    acceptDmIntent()
    mountHook(() => mod.useSendDmMessage())
    await runMutation({ dmId: "dm_1", content: "hi", nonce: "n1" }).catch(() => { })
    expect(getMessageStreamState(capturedQc, { kind: "dm", id: "dm_1" }).outboxByNonce.get("n1")?.status).toBe("failed")
    expect(capturedQc.getQueryData(communityKeys.dmMessages("dm_1"))).toEqual(makeCache([]))
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining("sending messages too quickly"))
  })
})

describe("useSendMessage — no blocked branch on channel path", () => {
  it("403 blocked on channel POST still marks failed:true and skips the DM-specific toast", async () => {
    capturedQc.setQueryData(communityKeys.channelMessages("ch_1"), makeCache([]))
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    apiFetchMock.mockRejectedValueOnce(new ApiError("blocked", 403))
    mountHook(() => mod.useSendMessage())
    canonicalRegistry.runtime.messageStream.actions.accept(
      { kind: "channel", id: "ch_1", serverId: "s1" },
      { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi" }, localUploads: [] },
    )
    await runMutation(makeSendArgs("ch_1", "hi", "n1")).catch(() => { })
    const cache = capturedQc.getQueryData<{ pages: { ids: string[] }[] }>(
      communityKeys.channelMessages("ch_1"),
    )
    expect(cache?.pages[0].ids).toEqual([])
    expect(getMessageStreamState(capturedQc, { kind: "channel", id: "ch_1", serverId: "s1" }).outboxByNonce.get("n1")?.status).toBe("failed")
    expect(toastMock).not.toHaveBeenCalledWith("You cannot send messages to this user")
    expect(toastMock).toHaveBeenCalledWith("blocked")
  })
})

// ── usePinMessage ─────────────────────────────────────────────────────────

describe("usePinMessage — invalidates pins on success", () => {
  it("triggers invalidateQueries on pins(channelId)", async () => {
    capturedQc.setQueryData(communityKeys.pins("ch_1"), { pins: [] })
    apiFetchMock.mockResolvedValueOnce(undefined)
    const mod = await loadMod()
    mountHook(() => mod.usePinMessage())
    const spy = vi.spyOn(capturedQc, "invalidateQueries")
    await runMutation({ channelId: "ch_1", messageId: "m_1" })
    expect(
      spy.mock.calls.some((c) => {
        const key = c[0]?.queryKey as unknown[] | undefined
        return Array.isArray(key) && key.includes("pins")
      }),
    ).toBe(true)
  })
})

// ── useUnpinMessage ───────────────────────────────────────────────────────

describe("useUnpinMessage — rollback", () => {
  it("removes optimistically and restores on failure", async () => {
    capturedQc.setQueryData(communityKeys.pins("ch_1"), { pins: [{ id: "m_1", content: "hi" }] })
    apiFetchMock.mockRejectedValueOnce(new Error("boom"))
    const mod = await loadMod()
    mountHook(() => mod.useUnpinMessage())
    await runMutation({ channelId: "ch_1", messageId: "m_1" }).catch(() => { })
    const cache = capturedQc.getQueryData<{ pins: unknown[] }>(communityKeys.pins("ch_1"))
    expect(cache?.pins).toHaveLength(1)
  })
})

// ── useCreateThread ───────────────────────────────────────────────────────

describe("useCreateThread — patches parent message + invalidates threads", () => {
  it.each(["partial", "server", "parent", "opener"] as const)("rejects %s thread create confirmation without publishing a channel", async mismatch => {
    const channel = channelResourceFixture({ id: "wrong_thread", type: "thread", serverId: mismatch === "server" ? "other" : "s1",
      parentChannelId: mismatch === "parent" ? "other" : "ch_parent", parentMessageId: mismatch === "opener" ? "other" : "m_p" })
    apiFetchMock.mockResolvedValueOnce(mismatch === "partial" ? { id: "wrong_thread" } : channel)
    const mod = await loadMod()
    mountHook(() => mod.useCreateThread())
    await expect(runMutation({ serverId: "s1", channelId: "ch_parent", messageId: "m_p", name: "Discussion" }))
      .rejects.toThrow(mismatch === "partial" ? undefined : "Created thread scope mismatch")
    expect(canonicalRegistry.collections.channels.has("wrong_thread")).toBe(false)
  })

  it("adds thread indicator to the parent message with messageCount: 0", async () => {
    // Regression: previously patched messageCount=1 on the assumption that
    // the parent message was cloned into the thread. #6 removed the
    // parent-clone, so new threads start empty. `messageCount` MUST be 0
    // to avoid the UI showing "1 reply" on an empty thread.
    ingestMessages(canonicalRegistry, "ch_parent", messageSeedFixture("ch_parent", [{ id: "m_p", type: "chat", content: "Opener" }]))
    capturedQc.setQueryData(communityKeys.channelMessages("ch_parent"), makeCache([{ id: "m_p" }]))
    apiFetchMock.mockResolvedValueOnce(channelResourceFixture({ id: "thr_1", serverId: "s1", type: "thread", parentChannelId: "ch_parent", parentMessageId: "m_p", name: "Discussion" }))
    const mod = await loadMod()
    mountHook(() => mod.useCreateThread())
    await runMutation({ serverId: "s1", channelId: "ch_parent", messageId: "m_p", name: "Discussion" })
    expect(canonicalRegistry.collections.channels.get("thr_1")).toMatchObject({ parentMessageId: "m_p", name: "Discussion", messageCount: 0 })
    expect(capturedQc.getQueryData(communityKeys.channelMessages("ch_parent"))).toEqual(makeCache([{ id: "m_p" }]))
  })
})

// ── useMarkAllInboxRead ───────────────────────────────────────────────────

describe("useMarkAllInboxRead", () => {
  it("uses the three existing read-all endpoints", async () => {
    apiFetchMock.mockResolvedValue({ revision: 2 })
    const mod = await loadMod()
    mountHook(() => mod.useMarkAllInboxRead())
    await runMutation<void>(undefined as unknown as void)
    const posts = apiFetchMock.mock.calls.filter(
      (c) => (c[1] as { method?: string })?.method === "POST",
    )
    expect(posts.map((call) => call[0])).toEqual([
      "/api/community/users/me/inbox/mentions/read-all",
      "/api/community/users/me/inbox/unreads/read-all",
      "/api/community/users/me/inbox/dms/read-all",
    ])
  })

  it("clears the canonical attention owner optimistically without rewriting legacy raw caches", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    ingestAttentionSnapshot(canonicalRegistry!, attentionScenarioFixture({
      scopes: [{
        scopeId: "ch_1", channelId: "ch_1", serverId: "s_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 1, lastAttentionSeq: 1, attentionCount: 1,
      }],
      items: [{
        id: "mention:men_1", kind: "mention", sourceId: "men_1", scopeId: "ch_1",
        messageId: "m_1", actorUserId: "u_2", createdAt: "2026-09-27T00:00:00.000Z",
      }, {
        id: "friend_request:f_1", kind: "friend_request", sourceId: "f_1",
        scopeId: null, messageId: null, actorUserId: "u_3",
        createdAt: "2026-09-27T00:00:01.000Z",
      }],
      limit: 100,
      truncated: false,
    }))
    mountHook(() => mod.useMarkAllInboxRead())
    let release!: (value: { revision: number }) => void
    apiFetchMock.mockReturnValue(new Promise((resolve) => { release = resolve }))
    const pending = startMutation(undefined)
    await waitFor(() => expect(canonicalRegistry.collections.attentionScopes.get("ch_1")).toBeUndefined())
    expect(clearNativeNotificationsMock).toHaveBeenCalledExactlyOnceWith("u_me")
    await vi.waitFor(() => {
      expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")).toBeUndefined()
      expect(canonicalRegistry!.collections.attentionItems.get("mention:men_1")).toBeUndefined()
      expect(canonicalRegistry!.collections.attentionItems.get("friend_request:f_1")).toBeDefined()
    })
    apiFetchMock.mockResolvedValue(attentionScenarioFixture({ scopes: [], items: [], limit: 100, truncated: false }))
    await act(async () => { release({ revision: 2 }); await pending })
    expect(clearNativeNotificationsMock).toHaveBeenCalledExactlyOnceWith("u_me")
  })

  it("reconciles the canonical attention and read-state snapshots after success", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path.endsWith("/read-all")) {
        return { revision: 3 }
      }
      if (path === "/api/community/users/me/attention") {
        return attentionScenarioFixture({ scopes: [], items: [], limit: 100, truncated: false })
      }
      if (path === "/api/community/users/me/read-state") {
        return { revision: 3, readStates: [] }
      }
      throw new Error(`unexpected path: ${path}`)
    })
    mountHook(() => mod.useMarkAllInboxRead())
    await runMutation<void>(undefined as unknown as void)
    await vi.waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/attention",
        expect.objectContaining({ signal: expect.anything() }),
      )
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/read-state",
        expect.objectContaining({ signal: expect.anything() }),
      )
    })
  })

  it("preserves the failed mention domain when channel and DM mark-all succeed", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const mentionOnly = attentionScenarioFixture({
      scopes: [{
        scopeId: "ch_1", channelId: "ch_1", serverId: "s_1", parentChannelId: null,
        ordinaryUnread: false, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: 1,
      }],
      items: [{
        id: "mention:men_1", kind: "mention" as const, sourceId: "men_1", scopeId: "ch_1",
        messageId: "m_1", actorUserId: "u_2", createdAt: "2026-09-27T00:00:00.000Z",
      }],
      limit: 100,
      truncated: false,
    })
    ingestAttentionSnapshot(canonicalRegistry!, {
      ...mentionOnly,
      scopes: [{ ...mentionOnly.scopes[0]!, ordinaryUnread: true }],
    })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/users/me/inbox/mentions/read-all") throw new Error("mentions failed")
      if (path.endsWith("/read-all")) return { revision: 5 }
      if (path === "/api/community/users/me/attention") return mentionOnly
      if (path === "/api/community/users/me/read-state") return { revision: 5, readStates: [] }
      throw new Error(`unexpected path: ${path}`)
    })
    mountHook(() => mod.useMarkAllInboxRead())

    await runMutation<void>(undefined as unknown as void)

    await vi.waitFor(() => {
      expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")).toMatchObject({
        ordinaryUnread: false,
        attentionCount: 1,
        lastAttentionSeq: 4,
      })
      expect(canonicalRegistry!.collections.attentionItems.get("mention:men_1")).toBeDefined()
    })
  })

  it("toasts the failure reason when all three read-all requests fail", async () => {
    apiFetchMock.mockRejectedValue(new Error("boom"))
    const mod = await loadMod()
    mountHook(() => mod.useMarkAllInboxRead())
    await runMutation<void>(undefined as unknown as void).catch(() => { })
    expect(toastMock).toHaveBeenCalledWith("boom")
  })

  it("restores canonical attention when the atomic read-all request fails", async () => {
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    ingestAttentionSnapshot(canonicalRegistry!, attentionScenarioFixture({
      scopes: [{
        scopeId: "channel", channelId: "channel", serverId: "s_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 1, lastAttentionSeq: null, attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    }))
    apiFetchMock.mockRejectedValue(new Error("account read-all failed"))
    const mod = await loadMod()
    mountHook(() => mod.useMarkAllInboxRead())

    await expect(runMutation<void>(undefined as unknown as void))
      .rejects.toThrow("account read-all failed")

    expect(canonicalRegistry!.collections.attentionScopes.get("channel")).toBeDefined()
    expect(clearNativeNotificationsMock).toHaveBeenCalledExactlyOnceWith("u_me")
    expect(toastMock).toHaveBeenCalledWith("account read-all failed")
  })

  it("reconciles mark-all after an intervening canonical event declines rollback", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot, ingestMessages, projectCommunityWsEventToDb } = await import(
      "@/lib/community-db/sync"
    )
    const canonical = attentionScenarioFixture({
      scopes: [{
        scopeId: "channel", channelId: "channel", serverId: "s_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 1, lastAttentionSeq: null, attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
      included: attentionIncluded(),
    })
    ingestAttentionSnapshot(canonicalRegistry!, canonical)
    let fail!: (error: Error) => void
    const held = new Promise((_, reject) => { fail = reject })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/users/me/attention") return canonical
      if (path.endsWith("/read-all")) return held
      if (path.endsWith("/read-state")) return { revision: 1, readStates: [] }
      throw new Error("unexpected " + path)
    })
    mountHook(() => mod.useMarkAllInboxRead())
    const pending = startMutation(undefined)
    await waitFor(() => expect(canonicalRegistry.collections.attentionScopes.get("channel")).toBeUndefined())
    ingestMessages(canonicalRegistry!, "other", messageSeedFixture("other", [{ id: "event", type: "chat", content: "old" }]))
    projectCommunityWsEventToDb(capturedQc, {
      type: "community:reaction.add",
      channelId: "other",
      messageId: "event",
      emoji: "👍", userId: "peer",
    } as never)

    await act(async () => { fail(new Error("account read-all failed")); await pending })

    await vi.waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/attention",
        expect.objectContaining({ signal: expect.anything() }),
      )
      expect(canonicalRegistry!.collections.attentionScopes.get("channel")).toBeDefined()
    })
  })

  it("rejects an action after its canonical owner retires without IO or visible effects", async () => {
    const mod = await loadMod()
    mountHook(() => mod.useMarkAllInboxRead())
    canonicalRegistry.runtime.lifecycle.setState((state) => ({ ...state, active: false, generation: state.generation + 1 }))
    await expect(runMutation(undefined)).rejects.toMatchObject({ name: "AbortError" })
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(clearNativeNotificationsMock).not.toHaveBeenCalled()
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("skips optimistic native clear when the account switches before preload finishes", async () => {
    const mod = await loadMod()
    let releasePreload!: () => void
    const preloadSpy = vi.spyOn(canonicalRegistry.collections.attentionScopes, "preload")
      .mockImplementationOnce(() => new Promise<void>((resolve) => { releasePreload = resolve }))
    try {
      mountHook(() => mod.useMarkAllInboxRead())
      const pending = startMutation(undefined)
      await waitFor(() => expect(releasePreload).toBeTypeOf("function"))
      act(() => {
        canonicalRegistry.runtime.ws.actions.activateProfileAccount("u_other")
        releasePreload()
      })
      const result = await pending
      expect(result).toMatchObject({ name: "AbortError" })
      expect(clearNativeNotificationsMock).not.toHaveBeenCalled()
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally {
      preloadSpy.mockRestore()
    }
  })

  it("retries the same existing domain mutations after a transient failure", async () => {
    let attempts = 0
    apiFetchMock.mockImplementation(async () => {
      if (attempts++ === 0) {
        throw new Error("account read-all failed")
      }
      return { revision: 2 }
    })
    const mod = await loadMod()
    mountHook(() => mod.useMarkAllInboxRead())

    await runMutation<void>(undefined as unknown as void).catch(() => { })
    await runMutation<void>(undefined as unknown as void)

    expect(apiFetchMock.mock.calls.filter(
      (call) => String(call[0]).endsWith("/read-all"),
    )).toHaveLength(6)
    expect(toastMock).toHaveBeenCalledWith("account read-all failed")
  })
})

// ── useDeleteMention — rollback ──────────────────────────────────────────

describe("useDeleteMention — rollback", () => {
  it("commits canonical attention removal and reconciles after success", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const canonical = makeSingleMentionScenario()
    ingestAttentionSnapshot(canonicalRegistry!, canonical)
    apiFetchMock.mockImplementation(async (path: string) => (
      path === "/api/community/users/me/attention"
        ? { ...canonical, scopes: [], items: [] }
        : { revision: 5 }
    ))

    mountHook(() => mod.useDeleteMention())
    await runMutation({ mentionId: "men_1" })

    await vi.waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/attention",
        expect.objectContaining({ signal: expect.anything() }),
      )
    })
  })

  it("reconciles a failed dismissal after an intervening canonical event", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot, ingestMessages, projectCommunityWsEventToDb } = await import(
      "@/lib/community-db/sync"
    )
    const canonical = makeSingleMentionScenario()
    ingestAttentionSnapshot(canonicalRegistry!, canonical)
    let fail!: (error: Error) => void
    const held = new Promise((_, reject) => { fail = reject })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/users/me/attention") return canonical
      if (path.includes("/inbox/mentions/")) return held
      throw new Error("unexpected " + path)
    })
    mountHook(() => mod.useDeleteMention())
    const pending = startMutation({ mentionId: "men_1" })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("mention:men_1")).toBeUndefined())
    ingestMessages(canonicalRegistry!, "other", messageSeedFixture("other", [{ id: "event", type: "chat", content: "old" }]))
    projectCommunityWsEventToDb(capturedQc, {
      type: "community:reaction.add",
      channelId: "other",
      messageId: "event",
      emoji: "👍", userId: "peer",
    } as never)

    await act(async () => { fail(new Error("dismiss failed")); await pending })

    await vi.waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/attention",
        expect.objectContaining({ signal: expect.anything() }),
      )
      expect(canonicalRegistry!.collections.attentionItems.get("mention:men_1")).toBeDefined()
    })
  })

  it("keeps a same-seq sibling and only decrements badges for direct mentions", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const reply = {
      id: "reply-1",
      kind: "reply",
      channelId: "ch_1",
      m: { id: "msg_1", seq: 4 },
    }
    const mention = {
      id: "mention-1",
      kind: "mention",
      channelId: "ch_1",
      m: { id: "msg_1", seq: 4 },
    }
    const { ingestAttentionSnapshot, ingestMessages } = await import(
      "@/lib/community-db/sync"
    )
    ingestMessages(canonicalRegistry!, "ch_1", messageSeedFixture("ch_1", [{
      id: "msg_1", type: "chat", authorId: "u_2", seq: 4,
    }]))
    ingestAttentionSnapshot(canonicalRegistry!, attentionScenarioFixture({
      scopes: [{
        scopeId: "ch_1", channelId: "ch_1", serverId: "srv_1", parentChannelId: null,
        ordinaryUnread: false, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: 2,
      }],
      items: [reply, mention].map((row) => ({
        id: `mention:${row.id}`,
        kind: row.kind as "mention" | "reply",
        sourceId: row.id,
        scopeId: "ch_1",
        messageId: "msg_1",
        actorUserId: "u_2",
        createdAt: "2026-09-27T00:00:00.000Z",
      })),
      limit: 100,
      truncated: false,
    }))
    mountHook(() => mod.useDeleteMention())
    let fail!: (error: Error) => void
    apiFetchMock.mockImplementation((path: string) => path === "/api/community/users/me/attention"
      ? new Promise(() => {})
      : new Promise((_, reject) => { fail = reject }))
    const cachedAttentionItems = () => Array.from(canonicalRegistry.collections.attentionItems.values())
    const cachedAttentionCount = () => canonicalRegistry.collections.attentionScopes.get("ch_1")?.attentionCount
    const baseItems = capturedQc.getQueryData(communityKeys.communityDbCollection(canonicalRegistry.scopeId, "attentionItems"))

    const replyPending = startMutation({ mentionId: reply.id })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("mention:reply-1")).toBeUndefined())
    expect(capturedQc.getQueryData(communityKeys.communityDbCollection(canonicalRegistry.scopeId, "attentionItems"))).toBe(baseItems)
    expect(cachedAttentionItems().map((item) => item.id)).toEqual(["mention:mention-1"])
    expect(cachedAttentionCount()).toBe(1)
    await vi.waitFor(() => {
      expect(canonicalRegistry!.collections.attentionItems.get("mention:reply-1")).toBeUndefined()
      expect(canonicalRegistry!.collections.attentionItems.get("mention:mention-1")).toBeDefined()
      expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")?.attentionCount).toBe(1)
    })
    await act(async () => { fail(new Error("retry direct")); await replyPending })
    expect(cachedAttentionItems().map((item) => item.id).sort()).toEqual([
      "mention:mention-1", "mention:reply-1",
    ])
    expect(cachedAttentionCount()).toBe(2)
    const mentionPending = startMutation({ mentionId: mention.id })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("mention:mention-1")).toBeUndefined())
    expect(cachedAttentionItems().map((item) => item.id)).toEqual(["mention:reply-1"])
    expect(cachedAttentionCount()).toBe(1)
    await vi.waitFor(() => {
      expect(canonicalRegistry!.collections.attentionItems.get("mention:mention-1")).toBeUndefined()
      expect(canonicalRegistry!.collections.attentionItems.get("mention:reply-1")).toBeDefined()
      expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")?.attentionCount).toBe(1)
    })
    await act(async () => { fail(new Error("cleanup")); await mentionPending })
    expect(cachedAttentionItems().map((item) => item.id).sort()).toEqual([
      "mention:mention-1", "mention:reply-1",
    ])
    expect(cachedAttentionCount()).toBe(2)
    await vi.waitFor(() => {
      expect(canonicalRegistry!.collections.attentionItems.get("mention:reply-1")).toBeDefined()
      expect(canonicalRegistry!.collections.attentionItems.get("mention:mention-1")).toBeDefined()
      expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")?.attentionCount).toBe(2)
    })
  })

  it("hides only the exact attention facet and restores it on failure", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot, ingestMessages } = await import(
      "@/lib/community-db/sync"
    )
    ingestMessages(canonicalRegistry!, "ch_1", messageSeedFixture("ch_1", [{
      id: "msg_1", type: "chat", authorId: "u_2", seq: 4,
    }]))
    ingestAttentionSnapshot(canonicalRegistry!, attentionScenarioFixture({
      scopes: [{
        scopeId: "ch_1", channelId: "ch_1", serverId: "srv_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 4, lastAttentionSeq: 4, attentionCount: 1,
      }],
      items: [{
        id: "mention:men_1", kind: "mention", sourceId: "men_1", scopeId: "ch_1",
        messageId: "msg_1", actorUserId: "u_2", createdAt: "2026-09-27T00:00:00.000Z",
      }],
      limit: 100,
      truncated: false,
    }))
    mountHook(() => mod.useDeleteMention())
    let fail!: (error: Error) => void
    apiFetchMock.mockImplementation((path: string) => path === "/api/community/users/me/attention"
      ? new Promise(() => {})
      : new Promise((_, reject) => { fail = reject }))
    const pending = startMutation({ mentionId: "men_1" })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("mention:men_1")).toBeUndefined())
    expect(canonicalRegistry!.collections.attentionItems.get("mention:men_1")).toBeUndefined()
    expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")).toMatchObject({
      ordinaryUnread: true,
      attentionCount: 0,
    })

    await act(async () => { fail(new Error("boom")); await pending })
    expect(canonicalRegistry!.collections.attentionItems.get("mention:men_1")).toBeDefined()
    expect(canonicalRegistry!.collections.attentionScopes.get("ch_1")?.attentionCount).toBe(1)
  })

  it("toasts the failure reason on delete failure", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("boom"))
    const mod = await loadMod()
    mountHook(() => mod.useDeleteMention())
    await runMutation({ mentionId: "men_1" }).catch(() => { })
    expect(toastMock).toHaveBeenCalledWith("boom")
  })

  it("keeps server structure unchanged after a native mention dismissal", async () => {
    apiFetchMock.mockResolvedValueOnce(undefined)
    const mod = await loadMod()
    mountHook(() => mod.useDeleteMention())
    const spy = vi.spyOn(capturedQc, "invalidateQueries")
    await runMutation({ mentionId: "men_1" })
    const serversInvalidates = spy.mock.calls.filter((c) => {
      const key = c[0]?.queryKey as unknown[] | undefined
      return Array.isArray(key) && key.length === 2 && key[0] === "community" && key[1] === "servers"
    })
    expect(serversInvalidates).toHaveLength(0)
  })
})


describe("confirmed send failures", () => {
  const scope = { kind: "channel" as const, id: "ch_1", serverId: "s1" }
  const args = { serverId: "s1", channelId: "ch_1", content: "hi", nonce: "n1", author: { id: "u_me", name: "me", avatar: "M" } }
  const confirmed = messageResourceFixture({ id: "server_confirmed", channelId: "ch_1", seq: 7, content: "hi", authorId: "u_me", clientNonce: "n1" })
  it.each(["ordinary", "network", "500", "503"].flatMap(kind => ["canonical", "ws", "base"].map(stage => [kind, stage])))("settles the existing intent when %s failure follows %s confirmation", async (kind, stage) => {
    const { ApiError } = await import("@/lib/errors")
    const error = kind === "ordinary" ? new Error("late failure") : new ApiError("late failure", kind === "network" ? 0 : Number(kind))
    canonicalRegistry.runtime.messageStream.actions.accept(scope, { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi", authorId: "u_me" }, localUploads: [] })
    canonicalRegistry.runtime.ui.actions.setCurrentServerId(scope.serverId)
    canonicalRegistry.runtime.ui.actions.subscribe({ channelId: scope.id })
    apiFetchMock.mockImplementationOnce(async () => {
      if (stage === "ws") {
        const { dispatchCommunityWsEvent } = await import("@/lib/community/ws/registry")
        dispatchCommunityWsEvent({ profiles: messageProfilesFixture([{ ...confirmed, authorName: "Me", authorAvatar: "M", authorAvatarVersion: 0, createdAt: "2026-08-07T10:00:00.000Z" }]), type: "community:message.create", serverId: scope.serverId, channelId: scope.id,
          message: { ...confirmed, authorName: "Me", authorAvatar: "M", authorAvatarVersion: 0, createdAt: "2026-08-07T10:00:00.000Z" } }, {
          deliveryMode: "single", queryClient: capturedQc, communityStore: canonicalRegistry.runtime.ui, wsStore: canonicalRegistry.runtime.ws,
          sub: { channelId: scope.id }, viewerUserIdRef: { current: "u_me" }, matchesFocus: event => event.channelId === scope.id,
        })
      } else {
        ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [confirmed]))
        if (stage === "base") canonicalRegistry.runtime.messageStream.actions.dispatch(scope, { type: "baseChanged", messages: [confirmed] })
      }
      throw error
    })
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())
    await expect(runMutation(args)).rejects.toBe(error)
    expect(toastMock).not.toHaveBeenCalled()
    expect(getMessageStreamState(capturedQc, scope).outboxByNonce.size).toBe(0)
    expect(materializeMessageStream([], getMessageStreamState(capturedQc, scope), canonicalMessageReader(capturedQc)).map(({ id }) => id)).toEqual(["server_confirmed"])
  })
  it.each([400, 401, 403, 429])("retains explicit %s despite matching canonical confirmation", async (status) => {
    const { ApiError } = await import("@/lib/errors")
    const error = new ApiError("explicit rejection", status)
    ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [confirmed]))
    apiFetchMock.mockRejectedValueOnce(error)
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())
    await expect(runMutation(args)).rejects.toBe(error)
    expect(toastMock).toHaveBeenCalledOnce()
  })
  it.each([
    { authorId: "other" }, { clientNonce: "other" }, { seq: undefined }, { seq: 0 },
  ])("does not accept an invalid confirmation %j", async (change) => {
    if ("seq" in change && change.seq === undefined) expect(() => ingestMessages(canonicalRegistry, scope.id, [{ ...confirmed, ...change }])).toThrow()
    else ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [{ ...confirmed, ...change }]))
    apiFetchMock.mockRejectedValueOnce(new Error("not confirmed"))
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())
    await runMutation(args).catch(() => {})
    expect(toastMock).toHaveBeenCalledWith("not confirmed")
  })
  it.each(["owner", "view", "abort", "synthetic nonce"])("does not confirm after %s loses eligibility", async (mode) => {
    ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [confirmed]))
    const { useCommunityMutationOrigin } = await import("../community-origin")
    const origin = mountHook(() => useCommunityMutationOrigin()), original = origin.begin().token
    const mod = await loadMod()
    let error: Error = new Error("late failure")
    if (mode === "owner") canonicalRegistry.runtime.lifecycle.setState(state => ({ ...state, active: false, generation: state.generation + 1 }))
    if (mode === "abort") error = new DOMException("cancelled", "AbortError")
    const assertActive = mode === "view" ? Object.assign(() => { throw new DOMException("retired view", "AbortError") }, { signal: new AbortController().signal }) : undefined
    expect(mod.getConfirmedSentMessage(error, origin, original, scope.id, mode === "synthetic nonce" ? "srv:n1" : "n1", assertActive)).toBeUndefined()
  })
  it("releases accepted previews once through reducer settlement and keeps confirmed remote data", async () => {
    const revoke = vi.fn(), originalRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = revoke
    try {
      canonicalRegistry.runtime.messageStream.actions.accept(scope, { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi", authorId: "u_me" }, localUploads: [{ file: new File(["x"], "x.txt"), previewObjectUrl: "blob:confirmed" }] })
      apiFetchMock.mockImplementationOnce(async () => { ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [confirmed])); throw new Error("late failure") })
      const mod = await loadMod()
      mountHook(() => mod.useSendMessage())
      await runMutation(args).catch(() => {})
      expect(toastMock).not.toHaveBeenCalled()
      canonicalRegistry.runtime.messageStream.actions.dispatch(scope, { type: "wsMessage", message: confirmed })
      canonicalRegistry.runtime.messageStream.actions.removeScope(scope)
      expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:confirmed")
      expect(canonicalRegistry.collections.messages.get(confirmed.id)).toMatchObject(confirmed)
    } finally { URL.revokeObjectURL = originalRevoke }
  })
  it.each([{ id: "" }, { seq: -1 }, { seq: 1.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 }])("rejects invalid server id/seq at canonical ingestion %j", (change) => {
    expect(() => ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [{ ...confirmed, ...change }]))).toThrow()
  })
  it("does not accept another target or an absent outbox as confirmation", async () => {
    ingestMessages(canonicalRegistry, "other_channel", messageSeedFixture("other_channel", [{ ...confirmed, channelId: "other_channel" }]))
    apiFetchMock.mockRejectedValueOnce(new Error("not confirmed"))
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())
    await runMutation(args).catch(() => {})
    expect(toastMock).toHaveBeenCalledWith("not confirmed")
  })
  it("retains failure before a later WS confirmation then reconciles through the existing reducer", async () => {
    canonicalRegistry.runtime.messageStream.actions.accept(scope, { nonce: "n1", tempId: "temp_n1", message: { type: "chat", content: "hi", authorId: "u_me" }, localUploads: [] })
    apiFetchMock.mockRejectedValueOnce(new Error("not confirmed yet"))
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())
    await runMutation(args).catch(() => {})
    expect(toastMock).toHaveBeenCalledWith("not confirmed yet")
    expect(getMessageStreamState(capturedQc, scope).outboxByNonce.get("n1")?.status).toBe("failed")
    ingestMessages(canonicalRegistry, scope.id, messageSeedFixture(scope.id, [confirmed]))
    canonicalRegistry.runtime.messageStream.actions.dispatch(scope, { type: "wsMessage", message: confirmed })
    expect(getMessageStreamState(capturedQc, scope).outboxByNonce.size).toBe(0)
  })
})

it("passes the accepted message owner and channel conversationType to first_human_message analytics", async () => {
  let commandActive = true
  const assertCommand = () => { if (!commandActive) throw new DOMException("Completed command", "AbortError") }
  const analytics = await import("@/lib/product-analytics")
  const capture = vi.spyOn(analytics, "captureFirstHumanMessage").mockImplementation(() => {})
  try {
    capturedQc.setQueryData(communityKeys.channelMessages("ch_1"), makeCache([]))
    apiFetchMock.mockResolvedValueOnce({ profiles: messageProfilesFixture([postedMessage("analytics_message", 9, "ch_1", { clientNonce: "analytics-nonce" })]), message: postedMessage("analytics_message", 9, "ch_1", { clientNonce: "analytics-nonce" }) })
    const mod = await loadMod()
    mountHook(() => mod.useSendMessage())
    await runMutation({ serverId: "s1", channelId: "ch_1", content: "hi", nonce: "analytics-nonce", author: { id: "u_me", name: "me", avatar: "M" }, assertCommand })
    expect(capture).toHaveBeenCalledExactlyOnceWith("u_me", "channel", expect.any(Function))
    const guard = capture.mock.calls[0][2]!
    commandActive = false
    expect(() => guard()).not.toThrow()
    await canonicalRegistry.cleanup()
    expect(() => guard()).toThrow()
  } finally { capture.mockRestore() }
})

it("tracks first_human_message with dm and thread conversation types for DM and forum/thread sends", async () => {
  const analytics = await import("@/lib/product-analytics")
  const capture = vi.spyOn(analytics, "captureFirstHumanMessage").mockImplementation(() => {})
  try {
    capturedQc.setQueryData(communityKeys.dmMessages("dm_butler"), makeCache([]))
    apiFetchMock.mockResolvedValueOnce({ profiles: messageProfilesFixture([postedMessage("dm_msg_1", 2, "dm_butler", { authorId: "u_me", clientNonce: "dm-nonce" })]), message: postedMessage("dm_msg_1", 2, "dm_butler", { authorId: "u_me", clientNonce: "dm-nonce" }) })
    const mod = await loadMod()
    mountHook(() => mod.useSendDmMessage())
    await runMutation({ dmId: "dm_butler", content: "Start PR fix", nonce: "dm-nonce", replyTo: { id: "q_turn1", authorName: "Mireille", text: "Pick next step" } })
    expect(capture).toHaveBeenCalledExactlyOnceWith("u_me", "dm", expect.any(Function))

    capture.mockClear()
    capturedQc.setQueryData(communityKeys.channelMessages("th_1"), makeCache([]))
    apiFetchMock.mockResolvedValueOnce({ profiles: messageProfilesFixture([postedMessage("th_msg_1", 2, "th_1", { authorId: "u_me", clientNonce: "th-nonce" })]), message: postedMessage("th_msg_1", 2, "th_1", { authorId: "u_me", clientNonce: "th-nonce" }) })
    mountHook(() => mod.useSendMessage())
    await runMutation({ serverId: "s1", channelId: "th_1", forumParentChannelId: "forum_1", content: "Thread reply", nonce: "th-nonce", author: { id: "u_me", name: "me", avatar: "M" } })
    expect(capture).toHaveBeenCalledExactlyOnceWith("u_me", "thread", expect.any(Function))

    capture.mockClear()
    const { useForwardMessages } = await import("./forward")
    const { channelResourceFixture } = await import("@/test/community-resource-fixtures")
    canonicalRegistry.collections.channels.utils.writeUpsert({
      ...channelResourceFixture({ id: "ch_fwd_srv", serverId: "s1", name: "general", type: "text" }),
      muted: false,
      tags: [],
      pending: false,
    })
    apiFetchMock.mockResolvedValueOnce({ channelId: "ch_fwd_srv", message: postedMessage("fwd_msg_1", 10, "ch_fwd_srv", { authorId: "u_me" }) })
    mountHook(() => useForwardMessages())
    await runMutation({ sourceChannelId: "dm_butler", messageIds: ["dm_msg_1"], targetChannelId: "ch_fwd_srv" })
    expect(capture).toHaveBeenCalledExactlyOnceWith("u_me", "channel", expect.any(Function))
  } finally { capture.mockRestore() }
})

// ── useSubmitInboxDecisionCard & useDismissInboxTodo ─────────────────────

describe("useSubmitInboxDecisionCard & useDismissInboxTodo", () => {
  async function seedPendingQuestionTodo(messageId = "m_q1", channelId = "ch_1") {
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const { buildDecisionCardEmbed, DecisionCardInputSchema } = await import("@alook/shared")
    const embed = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "Confirm rollout",
        questions: [{
          id: "q1",
          question: "Ship tonight?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        }],
      }),
      [{ userId: "u_me", handle: "gus#1813" }],
    )
    const canonical = attentionScenarioFixture({
      scopes: [{
        scopeId: channelId, channelId, serverId: "s_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 4, lastAttentionSeq: null, attentionCount: 0,
      }],
      items: [{
        id: `question:${messageId}`,
        kind: "question" as const,
        sourceId: messageId,
        scopeId: channelId,
        messageId,
        actorUserId: "u_2",
        createdAt: "2026-09-27T00:00:00.000Z",
      }],
      limit: 100,
      truncated: false,
      included: attentionIncluded({
        profiles: [{
          userId: "u_2", name: "Two", discriminator: "0002", avatar: "T", avatarVersion: 1,
        }],
        messages: [{
          id: messageId, channelId, authorId: "u_2", content: "Confirm rollout",
          createdAt: "2026-09-27T00:00:00.000Z", seq: 4, type: "question",
        }],
      }),
    })
    canonical.resources.messages = canonical.resources.messages.map((m) => (
      m.id === messageId ? { ...m, type: "question" as const, embeds: [embed] } : m
    ))
    ingestAttentionSnapshot(canonicalRegistry!, canonical)
    return canonical
  }

  it("submits an Inbox decision card answer, commits Todo removal, reconciles, and toasts", async () => {
    const analytics = await import("@/lib/product-analytics")
    const capture = vi.spyOn(analytics, "captureFirstHumanMessage").mockImplementation(() => {})
    try {
      const mod = await loadMod()
      const canonical = await seedPendingQuestionTodo("m_q1", "ch_1")
      canonicalRegistry!.collections.channels.utils.writeDelete("ch_1")
      expect(canonicalRegistry!.collections.channels.get("ch_1")).toBeUndefined()
      const reply = postedMessage("m_reply_1", 5, "ch_1", {
        replyToId: "m_q1",
        content: "Ship tonight?: Yes",
        clientNonce: "nonce-q1",
      })
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === "/api/community/channels/ch_1/messages") {
          return { message: reply, profiles: messageProfilesFixture([reply]) }
        }
        if (path === "/api/community/users/me/read-state") {
          return { revision: 2, readStates: [] }
        }
        if (path === "/api/community/users/me/attention") {
          return { ...canonical, items: [], included: { ...canonical.included, messages: [] } }
        }
        throw new Error("unexpected " + path)
      })

      mountHook(() => mod.useSubmitInboxDecisionCard())
      const { data } = await runMutation({
        channelId: "ch_1",
        messageId: "m_q1",
        content: "Ship tonight?: Yes",
        nonce: "nonce-q1",
      })

      expect(data).toEqual({ replyToId: "m_q1" })
      expect(capture).toHaveBeenCalledExactlyOnceWith("u_me", "channel", expect.any(Function))
      expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/ch_1/messages",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          content: "Ship tonight?: Yes",
          replyToId: "m_q1",
          nonce: "nonce-q1",
          preserveReadState: true,
        }),
      }),
    )
      expect(canonicalRegistry.collections.messages.get("m_reply_1")?.content).toBe("Ship tonight?: Yes")
      expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeUndefined()
      expect(toastMock).toHaveBeenCalledWith("Answer sent")

      capture.mockClear()
      canonicalRegistry!.collections.attentionScopes.utils.writeUpsert({
        scopeId: "th_cold", channelId: "th_cold", serverId: "s_1", parentChannelId: "ch_parent",
        ordinaryUnread: true, lastUnreadSeq: 2, lastAttentionSeq: 2, attentionCount: 1,
      })
      expect(canonicalRegistry!.collections.channels.get("th_cold")).toBeUndefined()
      const threadReply = postedMessage("m_th_reply", 3, "th_cold", { clientNonce: "nonce-th-cold" })
      apiFetchMock.mockResolvedValueOnce({ message: threadReply, profiles: messageProfilesFixture([threadReply]) })
      mountHook(() => mod.useReplyInboxChannel())
      await runMutation({ channelId: "th_cold", content: "On it", nonce: "nonce-th-cold" })
      expect(capture).toHaveBeenCalledExactlyOnceWith("u_me", "thread", expect.any(Function))
    } finally { capture.mockRestore() }
  })

  it("keeps the Todo item and skips toast when server returns a non-matching replyToId", async () => {
    const mod = await loadMod()
    await seedPendingQuestionTodo("m_q1", "ch_1")
    const reply = postedMessage("m_reply_2", 6, "ch_1", {
      replyToId: null,
      content: "Ship tonight?: Yes",
      clientNonce: "nonce-q2",
    })
    apiFetchMock.mockResolvedValueOnce({
      message: reply,
      profiles: messageProfilesFixture([reply]),
    })

    mountHook(() => mod.useSubmitInboxDecisionCard())
    const { data } = await runMutation({
      channelId: "ch_1",
      messageId: "m_q1",
      content: "Ship tonight?: Yes",
      nonce: "nonce-q2",
    })

    expect(data).toEqual({ replyToId: null })
    expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeDefined()
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("removes the Todo and marks the decision card responded optimistically before POST settles, and rolls back only this viewer on error while preserving concurrent peer replies", async () => {
    const mod = await loadMod()
    const canonical = await seedPendingQuestionTodo("m_q1", "ch_1")
    const { extractDecisionCardFromEmbeds } = await import("@alook/shared")
    const { projectCommunityWsEventToDb } = await import("@/lib/community-db/sync")
    let rejectPost!: (error: Error) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectPost = reject }))
    apiFetchMock.mockResolvedValueOnce(canonical)

    const hook = mountHook(() => mod.useSubmitInboxDecisionCard())
    let pendingPromise!: Promise<{ replyToId: string | null }>
    act(() => {
      pendingPromise = hook.mutateAsync({
        channelId: "ch_1",
        messageId: "m_q1",
        content: "Confirm rollout: Yes",
        nonce: "nonce-opt-fail",
      })
    })

    await waitFor(() => {
      expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeUndefined()
      expect(
        extractDecisionCardFromEmbeds(canonicalRegistry.collections.messages.get("m_q1")?.embeds).card?.respondedUserIds,
      ).toContain("u_me")
    })
    expect(rejectPost).toBeTypeOf("function")

    const peerReply = postedMessage("m_peer_reply", 6, "ch_1", {
      authorId: "u_peer",
      replyToId: "m_q1",
      content: "Confirm rollout: No",
    })
    act(() => {
      projectCommunityWsEventToDb(canonicalRegistry.queryClient, {
        type: "community:message.create",
        channelId: "ch_1",
        profiles: messageProfilesFixture([peerReply]),
        message: peerReply as unknown as Extract<
          Parameters<typeof projectCommunityWsEventToDb>[1],
          { type: "community:message.create" }
        >["message"],
      })
    })
    expect(
      extractDecisionCardFromEmbeds(canonicalRegistry.collections.messages.get("m_q1")?.embeds).card?.respondedUserIds,
    ).toEqual(["u_peer", "u_me"])

    await act(async () => {
      rejectPost(new Error("Offline"))
      await pendingPromise.catch(() => undefined)
    })

    expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeDefined()
    expect(
      extractDecisionCardFromEmbeds(canonicalRegistry.collections.messages.get("m_q1")?.embeds).card?.respondedUserIds,
    ).toEqual(["u_peer"])
    expect(toastMock).toHaveBeenCalledWith("Offline")
  })

  it("supports mutate() wrapper on useSubmitInboxDecisionCard and ignores stale origin on success", async () => {
    const mod = await loadMod()
    await seedPendingQuestionTodo("m_q1", "ch_1")
    let resolvePost!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePost = resolve }))
    const hook = mountHook(() => mod.useSubmitInboxDecisionCard())
    act(() => {
      hook.mutate({
        channelId: "ch_1",
        messageId: "m_q1",
        content: "Ship tonight?: No",
        nonce: "nonce-q3",
      })
    })
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"))
    const reply = postedMessage("m_reply_3", 7, "ch_1", {
      replyToId: "m_q1",
      content: "Ship tonight?: No",
      clientNonce: "nonce-q3",
    })
    await act(async () => {
      await canonicalRegistry.cleanup()
      resolvePost({ message: reply, profiles: messageProfilesFixture([reply]) })
      await Promise.resolve()
    })
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("optimistically removes a dismissed Todo, commits on success, and reconciles attention", async () => {
    const mod = await loadMod()
    const canonical = await seedPendingQuestionTodo("m_q1", "ch_1")
    let resolveDelete!: (value: unknown) => void
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/users/me/inbox/todos/m_q1") {
        return new Promise((resolve) => { resolveDelete = resolve })
      }
      if (path === "/api/community/users/me/attention") {
        return { ...canonical, items: [], included: { ...canonical.included, messages: [] } }
      }
      throw new Error("unexpected " + path)
    })

    mountHook(() => mod.useDismissInboxTodo())
    const pending = startMutation({ messageId: "m_q1" })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeUndefined())
    expect(extractDecisionCardFromEmbeds(canonicalRegistry.collections.messages.get("m_q1")?.embeds).card?.viewerDismissed).toBe(true)
    expect(resolveDelete).toBeTypeOf("function")

    await act(async () => {
      resolveDelete({ ok: true, changed: true, revision: 9 })
      await pending
    })
    await vi.waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/users/me/attention",
        expect.objectContaining({ signal: expect.anything() }),
      )
    })
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("restores the dismissed Todo and shows error toast when DELETE fails", async () => {
    const mod = await loadMod()
    const canonical = await seedPendingQuestionTodo("m_q1", "ch_1")
    let rejectDelete!: (error: Error) => void
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/users/me/inbox/todos/m_q1") {
        return new Promise((_, reject) => { rejectDelete = reject })
      }
      if (path === "/api/community/users/me/attention") return canonical
      throw new Error("unexpected " + path)
    })

    mountHook(() => mod.useDismissInboxTodo())
    const pending = startMutation({ messageId: "m_q1" })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeUndefined())
    expect(extractDecisionCardFromEmbeds(canonicalRegistry.collections.messages.get("m_q1")?.embeds).card?.viewerDismissed).toBe(true)

    await act(async () => {
      rejectDelete(new Error("dismiss unavailable"))
      await pending
    })

    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeDefined())
    expect(extractDecisionCardFromEmbeds(canonicalRegistry.collections.messages.get("m_q1")?.embeds).card?.viewerDismissed).toBe(false)
    expect(toastMock).toHaveBeenCalledWith("dismiss unavailable")
  })

  it("restores the dismissed Todo quietly on AbortError or retired origin and supports mutate()", async () => {
    const mod = await loadMod()
    await seedPendingQuestionTodo("m_q1", "ch_1")
    apiFetchMock.mockRejectedValueOnce(new DOMException("aborted", "AbortError"))

    const hook = mountHook(() => mod.useDismissInboxTodo())
    await act(async () => {
      hook.mutate({ messageId: "m_q1" })
      await Promise.resolve()
    })
    await waitFor(() => expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeDefined())
    expect(toastMock).not.toHaveBeenCalled()

    // Retired origin error suppresses both reconcile and toast.
    let rejectRetired!: (error: Error) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((_, reject) => { rejectRetired = reject }))
    const pending = startMutation({ messageId: "m_q1" })
    await waitFor(() => expect(rejectRetired).toBeTypeOf("function"))
    await act(async () => {
      await canonicalRegistry.cleanup()
      rejectRetired(new Error("stale failure"))
      await pending
    })
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("supports custom toastMessage on useSubmitInboxDecisionCard for free-text Todo replies", async () => {
    const mod = await loadMod()
    await seedPendingQuestionTodo("m_q1", "ch_1")
    const reply = postedMessage("m_reply_ft", 6, "ch_1", {
      replyToId: "m_q1",
      content: "Wait until tomorrow",
      clientNonce: "nonce-ft",
    })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/channels/ch_1/messages") {
        return { message: reply, profiles: messageProfilesFixture([reply]) }
      }
      if (path === "/api/community/users/me/read-state") {
        return { revision: 8, readStates: [] }
      }
      if (path === "/api/community/users/me/attention") {
        return { revision: 8, scopes: [], items: [], truncated: { scopes: false, items: false, todos: false }, included: { servers: [], channels: [], dms: [], messages: [], profiles: [] } }
      }
      throw new Error("unexpected " + path)
    })

    mountHook(() => mod.useSubmitInboxDecisionCard())
    await runMutation({
      channelId: "ch_1",
      messageId: "m_q1",
      content: "Wait until tomorrow",
      nonce: "nonce-ft",
      toastMessage: "Reply sent",
    })

    expect(toastMock).toHaveBeenCalledWith("Reply sent")
  })
})

describe("useReplyInboxChannel", () => {
  it("posts a plain reply, clears channel unread scope while keeping pending Todos, dismisses notifications, and reconciles", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const canonical = makeMentionQuestionScenario("ch_1", "m_5", "m_q1")
    ingestAttentionSnapshot(canonicalRegistry!, canonical)

    const reply = postedMessage("m_reply_10", 6, "ch_1", {
      content: "On it",
      clientNonce: "nonce-r1",
    })
    apiFetchMock.mockImplementation(async (path: string) => {
      if (path === "/api/community/channels/ch_1/messages") {
        return { message: reply, profiles: messageProfilesFixture([reply]) }
      }
      if (path === "/api/community/users/me/read-state") {
        return {
          revision: 9,
          readStates: [{
            channelId: "ch_1",
            lastReadMessageId: "m_reply_10",
            lastReadAt: reply.createdAt,
            lastReadSeq: 6,
          }],
        }
      }
      if (path === "/api/community/users/me/attention") {
        return {
          ...canonical,
          revision: 9,
          scopes: [],
          items: canonical.items.filter((item) => item.kind === "question"),
        }
      }
      throw new Error("unexpected " + path)
    })

    const dismissConversation = vi.fn()
    mountHook(() => mod.useReplyInboxChannel(dismissConversation))
    const { data } = await runMutation({
      channelId: "ch_1",
      content: "On it",
      nonce: "nonce-r1",
    })

    expect(data).toEqual({ id: "m_reply_10", seq: 6 })
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/ch_1/messages",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ content: "On it", nonce: "nonce-r1" }),
      }),
    )
    expect(canonicalRegistry.collections.messages.get("m_reply_10")?.content).toBe("On it")
    expect(canonicalRegistry.collections.attentionScopes.get("ch_1")).toBeUndefined()
    expect(canonicalRegistry.collections.attentionItems.get("mention:m_5")).toBeUndefined()
    expect(canonicalRegistry.collections.attentionItems.get("question:m_q1")).toBeDefined()
    expect(dismissConversation).toHaveBeenCalledExactlyOnceWith("u_me", { kind: "server", serverId: "s_1", channelId: "ch_1" })
    expect(toastMock).toHaveBeenCalledWith("Reply sent")
  })

  it("uploads multiple inbox attachments sequentially on mobile and retries once on <=10 MiB timeout", async () => {
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
    try {
      const mod = await loadMod()
      await installCanonicalRegistry()
      const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
      ingestAttentionSnapshot(canonicalRegistry!, makeMentionQuestionScenario("ch_1", "m_5", "m_q1"))

      let inFlight = 0
      let maxConcurrent = 0
      let uploadCalls = 0
      const reply = postedMessage("m_reply_11", 7, "ch_1", {
        content: "With 2 photos",
        clientNonce: "nonce-r2",
      })
      apiFetchMock.mockImplementation(async (path: string) => {
        if (path === "/api/community/channels/ch_1/attachments") {
          uploadCalls += 1
          inFlight += 1
          maxConcurrent = Math.max(maxConcurrent, inFlight)
          await Promise.resolve()
          inFlight -= 1
          if (uploadCalls === 1) throw new DOMException("Request timed out", "TimeoutError")
          return {
            id: `att_inbox_${uploadCalls}`,
            filename: "photo.jpg",
            contentType: "image/jpeg",
            size: 4,
          }
        }
        if (path === "/api/community/channels/ch_1/messages") {
          return { message: reply, profiles: messageProfilesFixture([reply]) }
        }
        if (path === "/api/community/users/me/read-state") return { revision: 10, readStates: [] }
        if (path === "/api/community/users/me/attention") {
          return attentionScenarioFixture({ scopes: [], items: [], limit: 100, truncated: false })
        }
        throw new Error("unexpected " + path)
      })

      mountHook(() => mod.useReplyInboxChannel())
      const { data } = await runMutation({
        channelId: "ch_1",
        content: "With 2 photos",
        nonce: "nonce-r2",
        attachments: [
          { file: new File([new Uint8Array([1, 2, 3, 4])], "p1.jpg", { type: "image/jpeg" }) },
          { file: new File([new Uint8Array([5, 6, 7, 8])], "p2.png", { type: "image/png" }) },
        ],
      })
      expect(data).toEqual({ id: "m_reply_11", seq: 7 })
      expect(maxConcurrent).toBe(1)
      expect(uploadCalls).toBe(3) // 1st file timed out once + succeeded on retry + 2nd file succeeded
    } finally {
      window.matchMedia = origMatchMedia
    }
  })

  it("dismisses server and direct-thread notifications optimistically before POST resolves without double-dismissing", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const { canonicalChannelRow } = await import("@/lib/community-db/schema")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const canonical = makeMentionQuestionScenario("ch_1", "m_5", "m_q1")
    ingestAttentionSnapshot(canonicalRegistry!, canonical)
    await writeCommunityCollectionRows(canonicalRegistry, "channels", [
      ...canonicalRegistry.collections.channels.values(),
      canonicalChannelRow(channelResourceFixture({
        id: "dm_thread_1",
        type: "thread",
        serverId: null,
        parentChannelId: "dm_parent",
        parentMessageId: "m_open",
        name: "Side thread",
      })),
    ], (row) => row.id)
    await writeCommunityCollectionRows(canonicalRegistry, "attentionScopes", [
      ...canonicalRegistry.collections.attentionScopes.values(),
      {
        scopeId: "dm_thread_1", channelId: "dm_thread_1", serverId: null, parentChannelId: "dm_parent",
        ordinaryUnread: true, lastUnreadSeq: 3, lastAttentionSeq: 3, attentionCount: 1,
      },
    ], (row) => row.scopeId)

    let resolveServer: ((value: unknown) => void) | undefined
    let resolveDirectThread: ((value: unknown) => void) | undefined
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/api/community/channels/ch_1/messages") {
        return new Promise((resolve) => { resolveServer = resolve })
      }
      if (path === "/api/community/channels/dm_thread_1/messages") {
        return new Promise((resolve) => { resolveDirectThread = resolve })
      }
      return Promise.resolve({
        revision: 10,
        readStates: [],
        scopes: [],
        items: [],
        limit: 100,
        truncated: false,
        included: attentionIncluded(),
      })
    })

    const dismissConversation = vi.fn()
    mountHook(() => mod.useReplyInboxChannel(dismissConversation))

    const serverPending = startMutation({ channelId: "ch_1", content: "Server reply", nonce: "nonce-srv-opt" })
    try {
      await waitFor(() => expect(resolveServer).toBeTypeOf("function"))
      expect(dismissConversation).toHaveBeenCalledExactlyOnceWith("u_me", { kind: "server", serverId: "s_1", channelId: "ch_1" })
      await act(async () => {
        resolveServer?.(postedEnvelope("m_srv_6", 6, "ch_1", { content: "Server reply", clientNonce: "nonce-srv-opt" }))
        await serverPending
      })
      expect(dismissConversation).toHaveBeenCalledTimes(1)
    } finally {
      resolveServer?.(postedEnvelope("m_srv_6", 6, "ch_1", { content: "Server reply", clientNonce: "nonce-srv-opt" }))
      await serverPending
    }

    const threadPending = startMutation({ channelId: "dm_thread_1", content: "Thread reply", nonce: "nonce-thr-opt" })
    try {
      await waitFor(() => expect(resolveDirectThread).toBeTypeOf("function"))
      expect(dismissConversation).toHaveBeenNthCalledWith(2, "u_me", { kind: "dm", channelId: "dm_thread_1" })
      await act(async () => {
        resolveDirectThread?.(postedEnvelope("m_thr_4", 4, "dm_thread_1", { content: "Thread reply", clientNonce: "nonce-thr-opt" }))
        await threadPending
      })
      expect(dismissConversation).toHaveBeenCalledTimes(2)
    } finally {
      resolveDirectThread?.(postedEnvelope("m_thr_4", 4, "dm_thread_1", { content: "Thread reply", clientNonce: "nonce-thr-opt" }))
      await threadPending
    }
  })

  it("re-dismisses on reply success only for intervening unreads up to data.seq and preserves newer unreads", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    ingestAttentionSnapshot(canonicalRegistry!, makeMentionQuestionScenario("ch_1", "m_5", "m_q1"))

    let resolveIntervening!: (value: unknown) => void
    let resolveNewer!: (value: unknown) => void
    apiFetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === "/api/community/channels/ch_1/messages") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { nonce?: string }
        if (body.nonce === "nonce-intervening") return new Promise((resolve) => { resolveIntervening = resolve })
        if (body.nonce === "nonce-newer") return new Promise((resolve) => { resolveNewer = resolve })
      }
      return Promise.resolve({
        revision: 12,
        readStates: [],
        scopes: [],
        items: [],
        limit: 100,
        truncated: false,
        included: attentionIncluded(),
      })
    })

    const dismissConversation = vi.fn()
    mountHook(() => mod.useReplyInboxChannel(dismissConversation))

    const firstPending = startMutation({ channelId: "ch_1", content: "Reply 1", nonce: "nonce-intervening" })
    await waitFor(() => expect(resolveIntervening).toBeTypeOf("function"))
    expect(dismissConversation).toHaveBeenCalledTimes(1)
    await act(async () => {
      await writeCommunityCollectionRows(canonicalRegistry, "attentionScopes", [{
        scopeId: "ch_1", channelId: "ch_1", serverId: "s_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 6, lastAttentionSeq: 6, attentionCount: 1,
      }], (row) => row.scopeId)
      resolveIntervening(postedEnvelope("m_reply_7", 7, "ch_1", { content: "Reply 1", clientNonce: "nonce-intervening" }))
      await firstPending
    })
    expect(dismissConversation).toHaveBeenCalledTimes(2)

    await writeCommunityCollectionRows(canonicalRegistry, "attentionScopes", [{
      scopeId: "ch_1", channelId: "ch_1", serverId: "s_1", parentChannelId: null,
      ordinaryUnread: true, lastUnreadSeq: 8, lastAttentionSeq: 8, attentionCount: 1,
    }], (row) => row.scopeId)
    const secondPending = startMutation({ channelId: "ch_1", content: "Reply 2", nonce: "nonce-newer" })
    await waitFor(() => expect(resolveNewer).toBeTypeOf("function"))
    expect(dismissConversation).toHaveBeenCalledTimes(3)
    await act(async () => {
      await writeCommunityCollectionRows(canonicalRegistry, "attentionScopes", [{
        scopeId: "ch_1", channelId: "ch_1", serverId: "s_1", parentChannelId: null,
        ordinaryUnread: true, lastUnreadSeq: 10, lastAttentionSeq: 10, attentionCount: 1,
      }], (row) => row.scopeId)
      resolveNewer(postedEnvelope("m_reply_9", 9, "ch_1", { content: "Reply 2", clientNonce: "nonce-newer" }))
      await secondPending
    })
    expect(dismissConversation).toHaveBeenCalledTimes(3)
  })

  it("skips optimistic reply dismissal when the account switches before preload finishes", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    ingestAttentionSnapshot(canonicalRegistry!, makeMentionQuestionScenario("ch_1", "m_5", "m_q1"))
    let releasePreload!: () => void
    const preloadSpy = vi.spyOn(canonicalRegistry.collections.attentionScopes, "preload")
      .mockImplementationOnce(() => new Promise<void>((resolve) => { releasePreload = resolve }))
    try {
      const dismissConversation = vi.fn()
      mountHook(() => mod.useReplyInboxChannel(dismissConversation))
      const pending = startMutation({ channelId: "ch_1", content: "Stale reply", nonce: "nonce-preload-abort" })
      await waitFor(() => expect(releasePreload).toBeTypeOf("function"))
      act(() => {
        canonicalRegistry.runtime.ws.actions.activateProfileAccount("u_other")
        releasePreload()
      })
      const result = await pending
      expect(result).toMatchObject({ name: "AbortError" })
      expect(dismissConversation).not.toHaveBeenCalled()
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally {
      preloadSpy.mockRestore()
    }
  })

  it("supports mutate() and ignores stale account origin on success", async () => {
    const mod = await loadMod()
    let resolvePost!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { resolvePost = resolve }))
    const hook = mountHook(() => mod.useReplyInboxChannel())
    act(() => {
      hook.mutate({ channelId: "ch_1", content: "Late reply", nonce: "nonce-stale" })
    })
    await waitFor(() => expect(resolvePost).toBeTypeOf("function"))
    const reply = postedMessage("m_reply_stale", 7, "ch_1", {
      content: "Late reply",
      clientNonce: "nonce-stale",
    })
    await act(async () => {
      await canonicalRegistry.cleanup()
      resolvePost({ message: reply, profiles: messageProfilesFixture([reply]) })
      await Promise.resolve()
    })
    expect(toastMock).not.toHaveBeenCalled()
  })

  it("uploads pending attachments and forwards replyToId and mentionType when replying from Inbox", async () => {
    const mod = await loadMod()
    const reply = postedMessage("m_reply_att", 8, "ch_1", {
      content: "See attached",
      clientNonce: "nonce-att",
      replyToId: "m_orig",
    })
    apiFetchMock
      .mockResolvedValueOnce({ id: "att_1", filename: "report.txt", contentType: "text/plain", size: 12 })
      .mockResolvedValueOnce({ message: reply, profiles: messageProfilesFixture([reply]) })

    const hook = mountHook(() => mod.useReplyInboxChannel())
    const file = new File(["report data"], "report.txt", { type: "text/plain" })
    const data = await hook.mutateAsync({
      channelId: "ch_1",
      content: "See attached",
      nonce: "nonce-att",
      replyToId: "m_orig",
      mentionType: "everyone",
      attachments: [{ file }],
    })

    expect(data).toEqual({ id: "m_reply_att", seq: 8 })
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/community/channels/ch_1/attachments",
      expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
    )
    expect(apiFetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/community/channels/ch_1/messages",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          content: "See attached",
          nonce: "nonce-att",
          replyToId: "m_orig",
          mentionType: "everyone",
          attachments: ["att_1"],
        }),
      }),
    )
  })

  it("optimistically clears channel unread scope before the background POST resolves, and rolls back with a toast on failure", async () => {
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const canonical = makeMentionQuestionScenario("ch_opt", "m_opt_5", "m_opt_q1", "Confirm")
    ingestAttentionSnapshot(canonicalRegistry!, canonical)

    let rejectPost!: (reason: unknown) => void
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/api/community/channels/ch_opt/messages") {
        return new Promise((_resolve, reject) => { rejectPost = reject })
      }
      if (path === "/api/community/users/me/attention") {
        return Promise.resolve(canonical)
      }
      throw new Error("unexpected " + path)
    })

    mountHook(() => mod.useReplyInboxChannel())
    const pending = startMutation({
      channelId: "ch_opt",
      content: "Optimistic reply",
      nonce: "nonce-opt-fail",
    })

    // Unread scope and mention clear optimistically while the POST is still in flight; question Todo remains
    await waitFor(() => {
      expect(rejectPost).toBeTypeOf("function")
      expect(canonicalRegistry.collections.attentionScopes.get("ch_opt")).toBeUndefined()
      expect(canonicalRegistry.collections.attentionItems.get("mention:m_opt_5")).toBeUndefined()
    })
    expect(canonicalRegistry.collections.attentionItems.get("question:m_opt_q1")).toBeDefined()

    // Failing in the background restores the unread scope and fires an error toast
    await act(async () => {
      rejectPost(new ApiError("rate_limited", 429))
      await pending
    })
    expect(canonicalRegistry.collections.attentionScopes.get("ch_opt")).toBeDefined()
    expect(canonicalRegistry.collections.attentionItems.get("mention:m_opt_5")).toBeDefined()
    expect(toastMock).toHaveBeenCalledWith("You're sending messages too quickly — wait a moment and try again.")
  })

  it("recovers idempotently when POST fails after the reply was already confirmed via WS", async () => {
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    await installCanonicalRegistry()
    const { ingestAttentionSnapshot } = await import("@/lib/community-db/sync")
    const canonical = makeMentionQuestionScenario("ch_idem", "m_idem_5", "m_idem_q1", "Confirm")
    ingestAttentionSnapshot(canonicalRegistry!, canonical)

    let rejectPost!: (reason: unknown) => void
    const fetchedPaths: string[] = []
    apiFetchMock.mockImplementation((path: string) => {
      fetchedPaths.push(path)
      if (path === "/api/community/channels/ch_idem/messages") {
        return new Promise((_resolve, reject) => { rejectPost = reject })
      }
      if (path === "/api/community/users/me/read-state") {
        return Promise.resolve({ revision: 13, readStates: [{ channelId: "ch_idem", lastReadSeq: 6 }] })
      }
      if (path === "/api/community/users/me/attention") {
        return Promise.resolve({ revision: 13, scopes: [], items: [] })
      }
      throw new Error("unexpected " + path)
    })

    const dismissConversation = vi.fn()
    mountHook(() => mod.useReplyInboxChannel(dismissConversation))
    const pending = startMutation({
      channelId: "ch_idem",
      content: "Already landed",
      nonce: "nonce-idem-confirm",
    })

    await waitFor(() => {
      expect(rejectPost).toBeTypeOf("function")
      expect(canonicalRegistry.collections.attentionScopes.get("ch_idem")).toBeUndefined()
    })

    // Simulate WS delivering the confirmed reply with matching clientNonce before the HTTP 502 arrives.
    ingestMessages(canonicalRegistry, "ch_idem", messageSeedFixture("ch_idem", [{
      id: "m_idem_6",
      authorId: "u_me",
      content: "Already landed",
      seq: 6,
      clientNonce: "nonce-idem-confirm",
      type: "chat",
    }]))

    fetchedPaths.length = 0
    await act(async () => {
      rejectPost(new ApiError("bad_gateway", 502))
      await pending
    })

    expect(canonicalRegistry.collections.attentionScopes.get("ch_idem")).toBeUndefined()
    expect(toastMock).not.toHaveBeenCalled()
    expect(dismissConversation).toHaveBeenCalledWith("u_me", {
      channelId: "ch_idem",
      kind: "server",
      serverId: "s_1",
    })
    expect(fetchedPaths).toContain("/api/community/users/me/read-state")
  })

  it("blocks auto-reload while an Inbox reply request is in flight and unblocks on settle", async () => {
    const mod = await loadMod()
    const { isDocumentCleanForAutoUpdate, registerAutoReloadCleanlinessProbe } = await import("@/lib/service-worker/auto-reload-guard")
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() => true)
    let resolvePost!: (value: unknown) => void
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/api/community/channels/ch_guard/messages") {
        return new Promise((resolve) => { resolvePost = resolve })
      }
      return Promise.resolve({ scopes: [], items: [] })
    })
    try {
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
      mountHook(() => mod.useReplyInboxChannel())
      const pending = startMutation({
        channelId: "ch_guard",
        content: "Background reply",
        nonce: "nonce-guard-1",
      })
      await waitFor(() => expect(resolvePost).toBeTypeOf("function"))
      expect(isDocumentCleanForAutoUpdate()).toBe(false)

      await act(async () => {
        resolvePost({
          message: {
            id: "m_guard_1",
            channelId: "ch_guard",
            authorId: "u_me",
            content: "Background reply",
            seq: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          profiles: [],
        })
        await pending
      })
      expect(isDocumentCleanForAutoUpdate()).toBe(true)
    } finally {
      unregisterProbe()
    }
  })
})

describe("useSendScopedMessage — per-scope FIFO serialization", () => {
  it("serializes same-channel and same-DM sends in FIFO order", async () => {
    const mod = await loadMod()
    const resolvers: Array<{ url: string; content: string; resolve: (value: unknown) => void }> = []
    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => new Promise((resolve) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string }
      resolvers.push({ url, content: body.content ?? "", resolve })
    }))

    const sendChannel = mountHook(() => mod.useSendMessage())
    const sendDm = mountHook(() => mod.useSendDmMessage())

    let ch1!: Promise<unknown>
    let ch2!: Promise<unknown>
    let dm1!: Promise<unknown>
    let dm2!: Promise<unknown>
    act(() => {
      ch1 = sendChannel.mutateAsync(makeSendArgs("ch_fifo", "first-ch", "n_ch_1"))
      ch2 = sendChannel.mutateAsync(makeSendArgs("ch_fifo", "second-ch", "n_ch_2"))
      dm1 = sendDm.mutateAsync({ dmId: "dm_fifo", content: "first-dm", nonce: "n_dm_1" })
      dm2 = sendDm.mutateAsync({ dmId: "dm_fifo", content: "second-dm", nonce: "n_dm_2" })
    })

    // First send for each scope starts immediately; second send for each scope waits.
    await waitFor(() => expect(resolvers).toHaveLength(2))
    expect(resolvers.map((r) => [r.url, r.content])).toEqual([
      ["/api/community/channels/ch_fifo/messages", "first-ch"],
      ["/api/community/channels/dm_fifo/messages", "first-dm"],
    ])

    await act(async () => {
      resolvers[0]!.resolve(postedEnvelope("srv_ch_1", 1, "ch_fifo", { content: "first-ch", clientNonce: "n_ch_1" }))
      await ch1
    })
    await waitFor(() => expect(resolvers).toHaveLength(3))
    expect(resolvers[2]).toMatchObject({ url: "/api/community/channels/ch_fifo/messages", content: "second-ch" })

    await act(async () => {
      resolvers[1]!.resolve(postedEnvelope("srv_dm_1", 1, "dm_fifo", { content: "first-dm", clientNonce: "n_dm_1" }))
      await dm1
    })
    await waitFor(() => expect(resolvers).toHaveLength(4))
    expect(resolvers[3]).toMatchObject({ url: "/api/community/channels/dm_fifo/messages", content: "second-dm" })

    await act(async () => {
      resolvers[2]!.resolve(postedEnvelope("srv_ch_2", 2, "ch_fifo", { content: "second-ch", clientNonce: "n_ch_2" }))
      resolvers[3]!.resolve(postedEnvelope("srv_dm_2", 2, "dm_fifo", { content: "second-dm", clientNonce: "n_dm_2" }))
      await Promise.all([ch2, dm2])
    })
    expect(apiFetchMock).toHaveBeenCalledTimes(4)
  })

  it("releases queued sends when an earlier send fails or aborts, and keeps later sends waiting if a middle send aborts", async () => {
    const mod = await loadMod()
    const { ApiError } = await import("@/lib/errors")
    const pending: Array<{ content: string; resolve: (value: unknown) => void; reject: (err: unknown) => void }> = []
    apiFetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((resolve, reject) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string }
      pending.push({ content: body.content ?? "", resolve, reject })
    }))

    const sendChannel = mountHook(() => mod.useSendMessage())

    // 1. M1 fails with 500 -> M2 still dispatches and succeeds.
    let err1!: Promise<unknown>
    let ok2!: Promise<unknown>
    act(() => {
      err1 = sendChannel.mutateAsync(makeSendArgs("ch_err", "m1-fail", "n_err_1")).catch((e) => e)
      ok2 = sendChannel.mutateAsync(makeSendArgs("ch_err", "m2-ok", "n_err_2"))
    })
    await waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]?.content).toBe("m1-fail")

    await act(async () => {
      pending[0]!.reject(new ApiError("boom", 500))
      const result1 = await err1
      expect(result1).toBeInstanceOf(ApiError)
    })
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]?.content).toBe("m2-ok")

    await act(async () => {
      pending[1]!.resolve(postedEnvelope("srv_err_2", 2, "ch_err", { content: "m2-ok", clientNonce: "n_err_2" }))
      await ok2
    })

    // 2. M1 in-flight, M2 aborts while queued, M3 waits until M1 aborts then succeeds.
    pending.length = 0
    const ctrl1 = new AbortController()
    const ctrl2 = new AbortController()
    const assert1 = Object.assign(() => {
      if (ctrl1.signal.aborted) throw new DOMException("Aborted", "AbortError")
    }, { signal: ctrl1.signal })
    const assert2 = Object.assign(() => {
      if (ctrl2.signal.aborted) throw new DOMException("Aborted", "AbortError")
    }, { signal: ctrl2.signal })

    let aborted1!: Promise<unknown>
    let aborted2!: Promise<unknown>
    let ok3!: Promise<unknown>
    act(() => {
      aborted1 = sendChannel.mutateAsync(makeSendArgs("ch_abort", "m1-abort", "n_ab_1", { assertActive: assert1 })).catch((e) => e)
      aborted2 = sendChannel.mutateAsync(makeSendArgs("ch_abort", "m2-queued-abort", "n_ab_2", { assertActive: assert2 })).catch((e) => e)
      ok3 = sendChannel.mutateAsync(makeSendArgs("ch_abort", "m3-after-abort", "n_ab_3"))
    })

    await waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0]?.content).toBe("m1-abort")

    // Aborting queued M2 rejects M2 immediately without firing its POST, while M3 still waits for M1.
    await act(async () => {
      ctrl2.abort()
      const res2 = await aborted2
      expect((res2 as Error).name).toBe("AbortError")
    })
    expect(pending).toHaveLength(1)

    // Aborting in-flight M1 releases M3.
    await act(async () => {
      ctrl1.abort()
      pending[0]!.reject(new DOMException("Aborted", "AbortError"))
      const res1 = await aborted1
      expect((res1 as Error).name).toBe("AbortError")
    })
    await waitFor(() => expect(pending).toHaveLength(2))
    expect(pending[1]?.content).toBe("m3-after-abort")

    await act(async () => {
      pending[1]!.resolve(postedEnvelope("srv_ab_3", 3, "ch_abort", { content: "m3-after-abort", clientNonce: "n_ab_3" }))
      await ok3
    })
  })

  it("allows concurrent sends across different scopes and isolates queues per QueryClient", async () => {
    const mod = await loadMod()
    const inFlight: Array<{ url: string; content: string; resolve: (value: unknown) => void }> = []
    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => new Promise((resolve) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { content?: string }
      inFlight.push({ url, content: body.content ?? "", resolve })
    }))

    const sendChannel = mountHook(() => mod.useSendMessage())

    // Mount a second independent QueryClient + CommunityDbRegistry targeting the same channel ID.
    const otherQc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const otherRegistry = createCommunityDbRegistry(otherQc, "u_me")
    await otherRegistry.preload()
    try {
      const OtherOwner = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: otherQc }, createElement(CommunityDbProvider, { registry: otherRegistry }, children))
      const otherSend = renderHook(() => mod.useSendMessage(), { wrapper: OtherOwner }).result.current

      let p1!: Promise<unknown>
      let p2!: Promise<unknown>
      let pOtherQc!: Promise<unknown>
      act(() => {
        p1 = sendChannel.mutateAsync(makeSendArgs("ch_shared", "qc1-ch1", "n_iso_1"))
        p2 = sendChannel.mutateAsync(makeSendArgs("ch_other", "qc1-ch2", "n_iso_2"))
        pOtherQc = otherSend.mutateAsync(makeSendArgs("ch_shared", "qc2-ch1", "n_iso_3"))
      })

      await waitFor(() => expect(inFlight).toHaveLength(3))
      expect(inFlight.map((r) => [r.url, r.content])).toEqual([
        ["/api/community/channels/ch_shared/messages", "qc1-ch1"],
        ["/api/community/channels/ch_other/messages", "qc1-ch2"],
        ["/api/community/channels/ch_shared/messages", "qc2-ch1"],
      ])

      await act(async () => {
        inFlight[0]!.resolve(postedEnvelope("srv_iso_1", 1, "ch_shared", { content: "qc1-ch1", clientNonce: "n_iso_1" }))
        inFlight[1]!.resolve(postedEnvelope("srv_iso_2", 1, "ch_other", { content: "qc1-ch2", clientNonce: "n_iso_2" }))
        inFlight[2]!.resolve(postedEnvelope("srv_iso_3", 1, "ch_shared", { content: "qc2-ch1", clientNonce: "n_iso_3" }))
        await Promise.all([p1, p2, pOtherQc])
      })
    } finally {
      await otherQc.cancelQueries()
      await otherRegistry.cleanup()
      otherQc.clear()
    }
  })
})

describe("Inbox WAE telemetry (useSubmitInboxDecisionCard & useReplyInboxChannel)", () => {
  it("measures decision_card.respond, attachment.upload, and message.send with surface inbox and honors Privacy opt-out", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const analytics = captureAnalyticsBeaconEvents()
    const mod = await loadMod()
    try {
      // 1. Inbox DecisionCard ok + feature.use
      apiFetchMock.mockImplementation((path: string) => {
        if (path === "/api/community/channels/ch_dc/messages") {
          return Promise.resolve(postedEnvelope("m_ans_1", 10, "ch_dc", { replyToId: "m_q_1", clientNonce: "n_dc_1" }))
        }
        return Promise.resolve({ scopes: [], items: [], revision: 1, readStates: [] })
      })
      const submitCard = mountHook(() => mod.useSubmitInboxDecisionCard())
      await act(async () => {
        await submitCard.mutateAsync({ channelId: "ch_dc", messageId: "m_q_1", content: "Yes", nonce: "n_dc_1" })
      })
      expect((await analytics.flushAndRead()).filter((e) => e.name !== "attention.sync").map((e) => [e.kind, e.name, e.surface, e.target, e.outcome])).toEqual([
        ["operation", "decision_card.respond", "inbox", "", "ok"],
        ["feature", "feature.use", "inbox", "decision_card", ""],
      ])

      // 2. Inbox DecisionCard error + opt-out check
      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("fail"), { status: 503 }))
      await act(async () => {
        await expect(
          submitCard.mutateAsync({ channelId: "ch_dc", messageId: "m_q_2", content: "No", nonce: "n_dc_2" }),
        ).rejects.toThrow("fail")
      })
      expect((await analytics.flushAndRead()).filter((e) => e.name !== "attention.sync").map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "inbox", "error", "http_503"],
      ])

      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      apiFetchMock.mockImplementation((path: string) => {
        if (path === "/api/community/channels/ch_dc/messages") {
          return Promise.resolve(postedEnvelope("m_ans_2", 11, "ch_dc", { replyToId: "m_q_3", clientNonce: "n_dc_3" }))
        }
        return Promise.resolve({ scopes: [], items: [], revision: 1, readStates: [] })
      })
      await act(async () => {
        await submitCard.mutateAsync({ channelId: "ch_dc", messageId: "m_q_3", content: "OptOut", nonce: "n_dc_3" })
      })
      expect((await analytics.flushAndRead()).filter((e) => e.name !== "attention.sync").map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "decision_card.respond", "inbox", "ok"],
      ])
      document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"

      // 3. Inbox reply with attachment: attachment.upload + message.send (surface: inbox)
      apiFetchMock.mockImplementation((path: string) => {
        if (path === "/api/community/channels/ch_rep/attachments") {
          return Promise.resolve({ id: "att_1", filename: "a.txt", contentType: "text/plain", size: 4 })
        }
        if (path === "/api/community/channels/ch_rep/messages") {
          return Promise.resolve(postedEnvelope("m_rep_1", 12, "ch_rep", { content: "Hi", clientNonce: "n_rep_1" }))
        }
        return Promise.resolve({ scopes: [], items: [], revision: 1, readStates: [] })
      })
      const replyHook = mountHook(() => mod.useReplyInboxChannel())
      await act(async () => {
        await replyHook.mutateAsync({
          channelId: "ch_rep",
          content: "Hi",
          nonce: "n_rep_1",
          attachments: [{ file: new File(["test"], "a.txt", { type: "text/plain" }), displayMode: "sticker" }],
        })
      })
      expect((await analytics.flushAndRead()).filter((e) => e.name !== "attention.sync").map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "attachment.upload", "inbox", "ok"],
        ["operation", "message.send", "inbox", "ok"],
      ])

      // 4. Inbox reply upload failure & send AbortError
      apiFetchMock.mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
      await act(async () => {
        await expect(
          replyHook.mutateAsync({
            channelId: "ch_rep",
            content: "Fail upload",
            nonce: "n_rep_2",
            attachments: [{ file: new File(["x"], "b.txt", { type: "text/plain" }) }],
          }),
        ).rejects.toMatchObject({ name: "AbortError" })
      })
      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("server err"), { status: 500 }))
      await act(async () => {
        await expect(
          replyHook.mutateAsync({ channelId: "ch_rep", content: "Fail send", nonce: "n_rep_3" }),
        ).rejects.toThrow("server err")
      })
      expect((await analytics.flushAndRead()).filter((e) => e.name !== "attention.sync").map((e) => [e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["attachment.upload", "inbox", "cancelled", "aborted"],
        ["message.send", "inbox", "error", "http_500"],
      ])
    } finally {
      analytics.restore()
    }
  })

  it("emits decision_card.respond for queued channel DecisionCard (error + retry + zero double-count) while ordinary sends emit message.send", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const { fireEvent, render } = await import("@/test/react-dom-harness")
    const { DecisionCard } = await import("@/components/community/messages/decision-card")
    const { acceptChannelMessage, runAcceptedMessageIntent } = await import("@/components/community/messages/list/message-channel-controller-send")
    const { buildDecisionCardEmbed, DecisionCardInputSchema } = await import("@alook/shared")
    const { tid } = await import("@/lib/community/testids")
    const analytics = captureAnalyticsBeaconEvents()
    const mod = await loadMod()
    const scope = { kind: "channel" as const, id: "ch_dc_queued", serverId: "s1" }
    const viewer = DEFAULT_SEND_AUTHOR
    const card = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "Ship telemetry fix?",
        questions: [{ id: "q1", question: "Approve?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }],
      }),
      [{ userId: "u_me", handle: "me#0001" }],
    )
    try {
      const sendChannel = mountHook(() => mod.useSendMessage())
      const sendDm = mountHook(() => mod.useSendDmMessage())
      let queuedNonce = ""
      let pendingSend: Promise<void> | undefined

      apiFetchMock.mockRejectedValueOnce(Object.assign(new Error("unavailable"), { status: 503 }))
      const view = render(
        createElement(DecisionCard, {
          card,
          messageId: "m_q_ch",
          authorId: "bot_1",
          viewerUserId: "u_me",
          onSubmit: async (messageId: string, content: string, nonce: string) => {
            queuedNonce = nonce
            const accepted = acceptChannelMessage({
              runtime: canonicalRegistry.runtime,
              markdown: content,
              messageScope: scope,
              viewer,
              replyTo: { id: messageId, authorName: "Bot", text: "Approve?" },
              nonce,
              analyticsOperation: "decision_card.respond",
              runAcceptedIntent: (acceptedNonce) => {
                pendingSend = runAcceptedMessageIntent({
                  assertCommand: () => {},
                  runtime: canonicalRegistry.runtime,
                  messageScope: scope,
                  nonce: acceptedNonce,
                  uploadFileAsync: vi.fn(),
                  sendMessageAsync: (sendArgs) => sendChannel.mutateAsync(sendArgs),
                  channelId: scope.id,
                  serverId: scope.serverId,
                  viewer,
                })
                return pendingSend
              },
              channelId: scope.id,
            })
            if (!accepted) throw new Error("not accepted")
            return { replyToId: messageId, queued: true }
          },
        }),
      )

      fireEvent.click(view.getByTestId(tid.decisionCardOption("q1", "yes")))
      await act(async () => {
        fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
      })
      await act(async () => {
        await pendingSend
      })
      view.unmount()

      const firstBatch = await analytics.flushAndRead()
      expect(firstBatch.map((e) => [e.kind, e.name, e.surface, e.target, e.outcome, e.errorCode])).toEqual([
        ["feature", "feature.use", "channel", "decision_card", "", ""],
        ["operation", "decision_card.respond", "channel", "", "error", "http_503"],
      ])

      apiFetchMock.mockResolvedValueOnce(
        postedEnvelope("m_dc_ok", 15, scope.id, { replyToId: "m_q_ch", clientNonce: queuedNonce }),
      )
      await act(async () => {
        canonicalRegistry.runtime.messageStream.actions.dispatch(scope, { type: "retry", nonce: queuedNonce })
        await runAcceptedMessageIntent({
          assertCommand: () => {},
          runtime: canonicalRegistry.runtime,
          messageScope: scope,
          nonce: queuedNonce,
          uploadFileAsync: vi.fn(),
          sendMessageAsync: (sendArgs) => sendChannel.mutateAsync(sendArgs),
          channelId: scope.id,
          serverId: scope.serverId,
          viewer,
        })
      })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "channel", "ok", ""],
      ])

      apiFetchMock
        .mockResolvedValueOnce(postedEnvelope("m_norm_ch", 16, scope.id, { clientNonce: "n_norm_ch" }))
        .mockResolvedValueOnce(postedEnvelope("m_norm_dm", 17, "dm_norm", { clientNonce: "n_norm_dm" }))
      await act(async () => {
        await sendChannel.mutateAsync(makeSendArgs(scope.id, "regular channel msg", "n_norm_ch"))
        await sendDm.mutateAsync({ dmId: "dm_norm", content: "regular dm msg", nonce: "n_norm_dm" })
      })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "message.send", "channel", "ok"],
        ["operation", "message.send", "dm", "ok"],
      ])
    } finally {
      analytics.restore()
    }
  })

  it("resolves ownerSign with replyToRef on unopened Inbox channels via replyToSeq", async () => {
    const mod = await loadMod()
    const { readOwnerSignContext } = await import("@/lib/owner-auth/egress-stub")
    const { preloadCanonicalMessageSignContext, resolveCanonicalMessageSignSpec } =
      await import("@/lib/community/messages/owner-message-sign-context")
    await preloadCanonicalMessageSignContext(null)
    await seedParent("text", "ch_unopened")
    // Confirm the replied-to message is NOT hydrated in canonicalRegistry.collections.messages
    expect(canonicalRegistry.collections.messages.get("m_unopened_dc")).toBeUndefined()
    expect(resolveCanonicalMessageSignSpec(canonicalRegistry, "ch_unopened", "u_me", {
      replyToId: "m_unopened_dc",
    })).toBeNull()

    const dcReply = postedMessage("m_dc_ans", 8, "ch_unopened", {
      replyToId: "m_unopened_dc",
      content: "Ship?: Yes",
      clientNonce: "n_inbox_dc",
    })
    apiFetchMock.mockResolvedValueOnce({
      message: dcReply,
      profiles: messageProfilesFixture([dcReply]),
    })
    const submitCard = mountHook(() => mod.useSubmitInboxDecisionCard())
    await act(async () => {
      await submitCard.mutateAsync({
        channelId: "ch_unopened",
        messageId: "m_unopened_dc",
        replyToSeq: 7,
        content: "Ship?: Yes",
        nonce: "n_inbox_dc",
      })
    })
    const dcCall = apiFetchMock.mock.calls.find(
      ([path]) => path === "/api/community/channels/ch_unopened/messages",
    )
    expect(readOwnerSignContext(dcCall?.[1] as RequestInit)).toEqual({
      kind: "message",
      conversationRef: "/Server#0001/Parent",
      replyToRef: "#7",
    })

    apiFetchMock.mockReset()
    const quickReply = postedMessage("m_qr_ans", 13, "ch_unopened", {
      replyToId: "m_unopened_msg",
      content: "Got it",
      clientNonce: "n_inbox_qr",
    })
    apiFetchMock.mockResolvedValueOnce({
      message: quickReply,
      profiles: messageProfilesFixture([quickReply]),
    })
    const replyInbox = mountHook(() => mod.useReplyInboxChannel())
    await act(async () => {
      await replyInbox.mutateAsync({
        channelId: "ch_unopened",
        content: "Got it",
        nonce: "n_inbox_qr",
        replyToId: "m_unopened_msg",
        replyToSeq: 12,
      })
    })
    const qrCall = apiFetchMock.mock.calls.find(
      ([path]) => path === "/api/community/channels/ch_unopened/messages",
    )
    expect(readOwnerSignContext(qrCall?.[1] as RequestInit)).toEqual({
      kind: "message",
      conversationRef: "/Server#0001/Parent",
      replyToRef: "#12",
    })
  })

  it("resolves ownerSign with replyToRef on unopened Task channels via replyTo.seq -> replyToSeq", async () => {
    const mod = await loadMod()
    const { acceptMessageIntent } = await import("@/lib/community/messages/message-send-intent")
    const { runAcceptedMessageIntent } = await import(
      "@/components/community/messages/list/message-channel-controller-send"
    )
    const { readOwnerSignContext } = await import("@/lib/owner-auth/egress-stub")
    const { resolveCanonicalMessageSignSpec } = await import(
      "@/lib/community/messages/owner-message-sign-context"
    )
    await seedParent("text", "ch_task_unopened")
    expect(canonicalRegistry.collections.messages.get("m_task_root")).toBeUndefined()
    expect(resolveCanonicalMessageSignSpec(canonicalRegistry, "ch_task_unopened", "u_me", {
      replyToId: "m_task_root",
    })).toBeNull()

    const sendChannel = mountHook(() => mod.useSendMessage())
    const scope = { kind: "channel" as const, id: "ch_task_unopened", serverId: "s1" }
    const viewer = { id: "u_me", name: "me", avatar: "M" }
    const taskNonce = acceptMessageIntent(canonicalRegistry.runtime, scope, {
      content: "Steer from TaskDetailSheet",
      author: viewer,
      replyTo: { id: "m_task_root", seq: 42, authorId: "u_2", authorName: "Two", text: "Root task" },
    })!
    apiFetchMock.mockResolvedValueOnce(
      postedEnvelope("m_task_reply_1", 43, "ch_task_unopened", {
        replyToId: "m_task_root",
        content: "Steer from TaskDetailSheet",
        clientNonce: taskNonce,
      }),
    )
    await act(async () => {
      await runAcceptedMessageIntent({
        assertCommand: () => {},
        runtime: canonicalRegistry.runtime,
        messageScope: scope,
        nonce: taskNonce,
        uploadFileAsync: vi.fn(),
        sendMessageAsync: (sendArgs) => sendChannel.mutateAsync(sendArgs),
        channelId: "ch_task_unopened",
        serverId: "s1",
        viewer,
      })
    })
    const taskCall = apiFetchMock.mock.calls.find(
      ([path]) => path === "/api/community/channels/ch_task_unopened/messages",
    )
    expect(readOwnerSignContext(taskCall?.[1] as RequestInit)).toEqual({
      kind: "message",
      conversationRef: "/Server#0001/Parent",
      replyToRef: "#42",
    })

    // Direct useSendMessage fallback: replyTo.seq used when replyToSeq is omitted
    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValueOnce(
      postedEnvelope("m_task_reply_2", 44, "ch_task_unopened", {
        replyToId: "m_task_other",
        content: "Direct replyTo.seq",
        clientNonce: "n_direct_seq",
      }),
    )
    await act(async () => {
      await sendChannel.mutateAsync(makeSendArgs("ch_task_unopened", "Direct replyTo.seq", "n_direct_seq", {
        replyTo: { id: "m_task_other", seq: 43, authorId: "u_2", authorName: "Two", text: "Other" },
      }))
    })
    const directCall = apiFetchMock.mock.calls.find(
      ([path]) => path === "/api/community/channels/ch_task_unopened/messages",
    )
    expect(readOwnerSignContext(directCall?.[1] as RequestInit)).toEqual({
      kind: "message",
      conversationRef: "/Server#0001/Parent",
      replyToRef: "#43",
    })

    // Forwarding unblockTaskMessageId preserves ownerSign context without altering signed payload metadata
    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValueOnce(
      postedEnvelope("m_task_reply_3", 45, "ch_task_unopened", {
        replyToId: "m_task_root",
        content: "Unblock task reply",
        clientNonce: "n_unblock_signed",
      }),
    )
    await act(async () => {
      await sendChannel.mutateAsync(makeSendArgs("ch_task_unopened", "Unblock task reply", "n_unblock_signed", {
        replyToId: "m_task_root",
        replyToSeq: 42,
        unblockTaskMessageId: "m_task_root",
      }))
    })
    const unblockCall = apiFetchMock.mock.calls.find(
      ([path]) => path === "/api/community/channels/ch_task_unopened/messages",
    )
    expect(JSON.parse(String((unblockCall?.[1] as RequestInit)?.body))).toMatchObject({
      content: "Unblock task reply",
      replyToId: "m_task_root",
      nonce: "n_unblock_signed",
      unblockTaskMessageId: "m_task_root",
    })
    expect(readOwnerSignContext(unblockCall?.[1] as RequestInit)).toEqual({
      kind: "message",
      conversationRef: "/Server#0001/Parent",
      replyToRef: "#42",
    })

    // Verify MESSAGE_SEND_ERROR_MAP localized resolvers via captured map
    apiFetchMock.mockRejectedValueOnce(new Error("fail"))
    await act(async () => {
      await sendChannel.mutateAsync(makeSendArgs("ch_task_unopened", "trigger map", "n_map_check")).catch(() => {})
    })
    expect(lastToastApiErrorMap?.rate_limited?.()).toMatch(/too quickly/i)
    expect(lastToastApiErrorMap?.user_blocked?.()).toMatch(/cannot send messages/i)
    expect(lastToastApiErrorMap?.attachment_too_large?.()).toMatch(/too large/i)
  })

  it("preserves top-level openerSeq in useCreateThread before schema stripping, ignores invalid values, and falls back to cached parent seq", async () => {
    const mod = await loadMod()
    await installCanonicalRegistry()
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const { canonicalChannelRow } = await import("@/lib/community-db/schema")
    await writeCommunityCollectionRows(
      canonicalRegistry,
      "channels",
      [canonicalChannelRow(channelResourceFixture({ id: "dm_root_th", serverId: null, type: "dm", name: null }))],
      (row) => row.id,
    )
    const { ingestMessages } = await import("@/lib/community-db/sync")
    ingestMessages(canonicalRegistry, "dm_root_th", [
      postedMessage("m_parent_opener", 14, "dm_root_th", { authorId: "u_me", content: "Opener" }),
    ])

    const makeThreadResponse = (id: string, parentMessageId: string, extra?: Record<string, unknown>) => ({
      ...channelResourceFixture({
        id,
        type: "thread",
        serverId: null,
        name: `Side ${id}`,
        parentChannelId: "dm_root_th",
        parentMessageId,
        creatorId: "u_me",
      }),
      ...extra,
    })

    // 1. Positive integer openerSeq on raw API response survives CommunityChannelResourceSchema.parse stripping
    capturedQc.setQueryData(communityKeys.threads("dm_root_th"), [])
    const invalidateSpy = vi.spyOn(capturedQc, "invalidateQueries")
    apiFetchMock.mockResolvedValueOnce(
      makeThreadResponse("th_with_seq", "m_unloaded_opener", {
        openerSeq: 1,
        ref: "/.dm/gus#1813/#1",
      }),
    )
    const createThreadHook = mountHook(() => mod.useCreateThread())
    await runMutation({
      serverId: null,
      channelId: "dm_root_th",
      messageId: "m_unloaded_opener",
      name: "Side th_with_seq",
    })
    expect(canonicalRegistry.collections.channels.get("th_with_seq")?.openerSeq).toBe(1)
    expect(invalidateSpy).toHaveBeenCalledWith(
      { queryKey: communityKeys.threads("dm_root_th"), exact: true },
      { cancelRefetch: false },
    )
    invalidateSpy.mockRestore()

    // 2. When API omits openerSeq, falls back to cached parent message seq cleanly (also exercises mutate() facade)
    apiFetchMock.mockResolvedValueOnce(makeThreadResponse("th_fallback_seq", "m_parent_opener"))
    await act(async () => {
      createThreadHook.mutate({
        serverId: null,
        channelId: "dm_root_th",
        messageId: "m_parent_opener",
        name: "Side th_fallback_seq",
      })
    })
    await waitFor(() => {
      expect(canonicalRegistry.collections.channels.get("th_fallback_seq")?.openerSeq).toBe(14)
    })

    // 3. Invalid non-positive / non-integer openerSeq values are safely ignored (falling back to undefined when parent msg uncached)
    for (const [suffix, badVal] of [["zero", 0], ["neg", -3], ["float", 1.5], ["str", "7"]] as const) {
      const tid = `th_bad_${suffix}`
      apiFetchMock.mockResolvedValueOnce(makeThreadResponse(tid, "m_unknown", { openerSeq: badVal }))
      await runMutation({ serverId: null, channelId: "dm_root_th", messageId: "m_unknown", name: `Side ${tid}` })
      expect(canonicalRegistry.collections.channels.get(tid)?.openerSeq).toBeUndefined()
    }
  })

  it("hydrates cold DM metadata in resolveOrHydrateCanonicalMessageSignSpec only when protection is active, and handles sidechat fallbackChannelId", async () => {
    await installCanonicalRegistry()
    const {
      resolveCanonicalMessageSignSpec,
      resolveOrHydrateCanonicalMessageSignSpec,
    } = await import("@/lib/community/messages/owner-message-sign-context")
    const { setAccountProtectionEnabled } = await import("@/lib/owner-auth/egress-stub")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const { canonicalChannelMembershipRow, canonicalChannelRow } = await import("@/lib/community-db/schema")
    const { dmListRowFixture, profileResourceFixture } = await import("@/test/community-resource-fixtures")

    await writeCommunityCollectionRows(
      canonicalRegistry,
      "profiles",
      [
        profileResourceFixture({ id: "u_me", name: "Gus", discriminator: "1813" }),
        profileResourceFixture({ id: "u_peer_side", name: "Peer", discriminator: "4242" }),
      ],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      canonicalRegistry,
      "channels",
      [
        canonicalChannelRow(channelResourceFixture({ id: "dm_parent_fb", serverId: null, type: "dm", name: null })),
        canonicalChannelRow({
          ...channelResourceFixture({
            id: "th_dm_fb",
            serverId: null,
            type: "thread",
            name: "Sidechat",
            parentChannelId: "dm_parent_fb",
            parentMessageId: "m_op_fb",
          }),
          openerSeq: 5,
        }),
      ],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      canonicalRegistry,
      "channelMemberships",
      [
        // Parent DM only has an unhydrated profile; fallbackChannelId (th_dm_fb) has the complete peer profile
        canonicalChannelMembershipRow("dm_parent_fb", "u_incomplete", "access", { source: "added" }),
        canonicalChannelMembershipRow("th_dm_fb", "u_peer_side", "access", { source: "added" }),
      ],
      (row) => row.id,
    )
    expect(resolveCanonicalMessageSignSpec(canonicalRegistry, "th_dm_fb", "u_me")).toEqual({
      kind: "message",
      conversationRef: "/.dm/Gus#1813/#5",
      replyToRef: null,
      dmRecipientHandle: "peer#4242",
    })

    // Cold DM miss when protection is NOT active -> 0 network fetches
    setAccountProtectionEnabled("u_me", false)
    apiFetchMock.mockClear()
    expect(
      await resolveOrHydrateCanonicalMessageSignSpec(capturedQc, canonicalRegistry, "dm_cold_1", "u_me"),
    ).toBeNull()
    expect(apiFetchMock).not.toHaveBeenCalled()

    // Cold DM miss when protection IS active -> hydrates /api/community/dms once and resolves signing spec
    setAccountProtectionEnabled("u_me", true)
    try {
      apiFetchMock.mockResolvedValueOnce({
        conversations: [
          dmListRowFixture({
            id: "dm_cold_1",
            userId: "u_cold_peer",
            name: "ColdBot",
            discriminator: "9001",
            avatarVersion: 1,
            status: "online",
            preview: "",
          }, "u_me"),
        ],
      })
      const hydrated = await resolveOrHydrateCanonicalMessageSignSpec(
        capturedQc,
        canonicalRegistry,
        "dm_cold_1",
        "u_me",
      )
      expect(hydrated).toEqual({
        kind: "message",
        conversationRef: "/.dm/Gus#1813",
        replyToRef: null,
        dmRecipientHandle: "coldbot#9001",
      })

      // Hydration failure fails closed cleanly to null
      apiFetchMock.mockRejectedValueOnce(new Error("dm list unavailable"))
      expect(
        await resolveOrHydrateCanonicalMessageSignSpec(capturedQc, canonicalRegistry, "dm_cold_err", "u_me"),
      ).toBeNull()

      // Group DM already cached skips GET /api/community/dms even when isDmScope=true and protection is active
      await writeCommunityCollectionRows(
        canonicalRegistry,
        "channels",
        [canonicalChannelRow(channelResourceFixture({ id: "gdm_1", serverId: null, type: "group_dm", name: "Group" }))],
        (row) => row.id,
      )
      apiFetchMock.mockClear()
      expect(
        await resolveOrHydrateCanonicalMessageSignSpec(
          capturedQc,
          canonicalRegistry,
          "gdm_1",
          "u_me",
          { replyToId: "m_missing_reply" },
          { isDmScope: true },
        ),
      ).toBeNull()
      expect(apiFetchMock).not.toHaveBeenCalled()
    } finally {
      setAccountProtectionEnabled("u_me", false)
    }
  })

  it("patches openerSeq onto an existing thread row when WS child_create beats useCreateThread HTTP response", async () => {
    const { useCreateThread } = await loadMod()
    const { projectCommunityWsEventToDb } = await import("@/lib/community-db/sync")
    const { resolveCanonicalMessageSignSpec } = await import("@/lib/community/messages/owner-message-sign-context")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const { canonicalChannelMembershipRow, canonicalChannelRow } = await import("@/lib/community-db/schema")
    const { profileResourceFixture } = await import("@/test/community-resource-fixtures")

    await writeCommunityCollectionRows(
      canonicalRegistry,
      "profiles",
      [
        profileResourceFixture({ id: "u_me", name: "Gus", discriminator: "1813" }),
        profileResourceFixture({ id: "u_dm_bot", name: "Alli", discriminator: "6011", kind: "bot" }),
      ],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      canonicalRegistry,
      "channels",
      [canonicalChannelRow(channelResourceFixture({ id: "dm_ws_race", serverId: null, type: "dm", name: null }))],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      canonicalRegistry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm_ws_race", "u_me", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm_ws_race", "u_dm_bot", "access", { source: "added" }),
      ],
      (row) => row.id,
    )

    let releaseCreate!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(() => new Promise((resolve) => { releaseCreate = resolve }))

    mountHook(() => useCreateThread())
    const pending = startMutation({
      serverId: null,
      channelId: "dm_ws_race",
      messageId: "m_dm_root_1",
      name: "Sidechat",
    })
    await waitFor(() => expect(releaseCreate).toBeDefined())

    const threadResource = channelResourceFixture({
      id: "th_ws_race",
      serverId: null,
      type: "thread",
      name: "Sidechat",
      parentChannelId: "dm_ws_race",
      parentMessageId: "m_dm_root_1",
    })

    // WS community:channel.child_create arrives BEFORE HTTP response (carries no openerSeq under v26)
    await act(async () => {
      projectCommunityWsEventToDb(capturedQc, {
        type: "community:channel.child_create",
        serverId: null,
        parentChannelId: "dm_ws_race",
        parentMessageId: "m_dm_root_1",
        channel: threadResource,
      } as never)
    })
    expect(canonicalRegistry.collections.channels.get("th_ws_race")?.openerSeq).toBeUndefined()

    // Now HTTP response lands with top-level openerSeq: 1
    await act(async () => {
      releaseCreate({ ...threadResource, openerSeq: 1 })
      await pending
    })

    expect(canonicalRegistry.collections.channels.get("th_ws_race")?.openerSeq).toBe(1)
    expect(resolveCanonicalMessageSignSpec(canonicalRegistry, "th_ws_race", "u_me")).toEqual({
      kind: "message",
      conversationRef: "/.dm/Gus#1813/#1",
      replyToRef: null,
      dmRecipientHandle: "alli#6011",
    })
  })
})
