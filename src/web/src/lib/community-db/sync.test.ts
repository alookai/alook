import { profileResourceFixture } from "@/test/community-resource-fixtures"
import { messageProfilesFixture } from "@/test/community-resource-fixtures"
import { dmConversationEntryFixture, forumConversationEntryFixture, conversationEntryFromChannel } from "@/test/conversation-entry-fixtures"
import { publishConversationEntry } from "@/lib/community/navigation/conversation-entry"
import { dmListRowFixture, categoryResourceFixture, serverRailResponseFixture, serverResourceFixture, messageSeedFixture, channelResourceFixture, messageResourceFixture, fullResourceBundleFixture, resourceBundleFixture, serverDirectoryFixture } from "@/test/community-resource-fixtures"
import { seedCommunityAttentionScope } from "@/test/community-query-owner"
import { normalizeThreadResources } from "@/lib/community/channels/forum-feed-window"
import { projectHomeRailAttention } from "@/lib/community/channels/forum-sidebar"
import { projectPostedMessage } from "@/lib/community/messages/message-wire"
import { notifyManager, QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, WS_EVENTS, validateCommunityWsEvent, CommunityChannelResourceSchema, AccountAttentionSnapshotSchema, CommunityMessageResourceSchema, type CommunityWsEvent } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { canonicalChannelRow, serverMembershipKey } from "./schema"
import { rememberMessageAccessScope } from "./message-access-scope"
import { getLastChannel, setLastChannel } from "@/lib/community/navigation/last-channel"
import {
  getLastMeLeaf,
  setLastMeLocation,
} from "@/lib/community/navigation/last-me-location"
import {
  createCommunityDbRegistry,
  getCommunityDbRegistry,
  registerCommunityDbRegistry,
  type CommunityDbRegistry,
} from "./collections"
import { publishCommunityResourceBundle, publishCommunityForumFeed, ingestDms, ingestAttentionSnapshot, ingestMessages, ingestReadStateSnapshot, publishCommunityConversationReadState, ingestServerDetail, ingestServers, captureCommunityLiveSnapshotToken, getCanonicalCommunityTypingMembership, publishCommunityMembersSnapshot, publishCommunityChannelMembersSnapshot, setCanonicalCommunityChannelMember, clearAttentionOptimistically, clearAttentionScopeOptimistically, commitAttentionOptimisticSnapshot, markDecisionCardDismissedOptimistically, markDecisionCardRespondedOptimistically, patchCanonicalCommunityMessage, publishCommunityDmSummary, publishCommunityMessages, publishCommunityChannelDirectory, publishCommunityChannelMetadata, publishCommunityServerFields, publishCommunityChannelFields, publishCommunityLiveSnapshot as publishCommunityLiveSnapshotWithProof, publishAccountAttentionSnapshot, projectCommunityWsEventToDb, purgeCommunityChannel, purgeCommunityServer, retireCommunityChannelReading, removeCanonicalCommunityChannelMembership, removeAttentionItemsOptimistically, restoreAttentionOptimisticSnapshot, restoreDecisionCardDismissedOptimistically, restoreDecisionCardRespondedOptimistically, type CommunityLiveSnapshot } from "./sync"


import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { decodeCommunityReadResponse } from "@/lib/community/read-response"

import { writeCommunityCollectionRows } from "./write"
import { applySoftDeletedMessageToDb } from "./sync-ws-project"
import { applyTypingIndicator } from "@/lib/community/messages/typing"

const pendingApproval = { friendshipId: "friendship", status: "pending" as const, waitingOn: null, otherProfile: { id: "approval", name: "Approval", discriminator: "0004", image: null, avatarVersion: 1 }, botProfile: { id: "bot", name: "Bot", discriminator: "0005", image: null, avatarVersion: 1 } }

const registries: CommunityDbRegistry[] = []
const unregisters: Array<() => void> = []

describe("Marked membership after access retirement", () => {
  it.each(["initial-empty", "removed-last", "survivor"])("keeps %s separate from a successful empty read", async mode => {
    const db = await registry()
    const server = serverResourceFixture({ id: "marked-server", ownerId: "viewer" })
    const channels = ["lost", "kept"].map(id => channelResourceFixture({ id, serverId: server.id }))
    const messages = channels.map(channel => messageResourceFixture({ id: `message-${channel.id}`, channelId: channel.id }))
    await publishCommunityResourceBundle(db.queryClient, fullResourceBundleFixture("viewer", [server], channels, messages), { token: captureCommunityLiveSnapshotToken(db.queryClient) })
    const key = communityKeys.inboxMarked()
    const rows = channels.map(channel => ({ id: `mark-${channel.id}`, channelId: channel.id, serverId: server.id, server: "Server", channel: channel.name ?? "", m: { id: `message-${channel.id}` } }))
    db.queryClient.setQueryData(key, { marked: mode === "initial-empty" ? [] : mode === "removed-last" ? [rows[0]] : rows })
    const original = db.queryClient.getQueryCache().find({ queryKey: key, exact: true })
    retireCommunityChannelReading(db, "lost", { reason: "read-denied" })
    expect(db.queryClient.getQueryCache().find({ queryKey: key, exact: true })).toBe(original)
    expect(db.queryClient.getQueryData(key)).toEqual(mode === "removed-last" ? undefined : { marked: mode === "initial-empty" ? [] : [rows[1]] })
    expect(db.collections.messages.has("message-lost")).toBe(false)
  })
})

async function registry(preload = true, accountId = "viewer") {
  const result = createCommunityDbRegistry(new QueryClient(), accountId)
  registries.push(result)
  if (preload) await result.preload()
  unregisters.push(registerCommunityDbRegistry(result))
  return result
}

function forumAttentionSnapshot(seq = 4) {
  const at = "2026-10-08T00:00:00.000Z"
  const server = serverResourceFixture({ id: "s1", name: "Server", discriminator: "0001" })
  const channels = [channelResourceFixture({ id: "forum", serverId: "s1", type: "forum", name: "Forum", creatorId: "peer", lastMessageAt: at }),
    channelResourceFixture({ id: "post", serverId: "s1", type: "thread", name: "Post", parentChannelId: "forum", parentMessageId: "opener", creatorId: "peer", lastMessageAt: at })]
  const messages = [messageResourceFixture({ id: "opener", channelId: "forum", authorId: "peer", seq: 1, createdAt: at, content: "Title" }),
    messageResourceFixture({ id: `m${seq}`, channelId: "post", authorId: "peer", seq, createdAt: at, content: "Reply" })]
  const full = fullResourceBundleFixture("viewer", [server], channels, messages, [{ id: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0 }])
  return AccountAttentionSnapshotSchema.parse({ resources: resourceBundleFixture({ ...full, memberships: full.memberships.filter(row => row.relation === "access") }),
    scopes: [{ scopeId: "post", channelId: "post", serverId: "s1", parentChannelId: "forum", ordinaryUnread: true, lastUnreadSeq: seq, lastAttentionSeq: seq, attentionCount: 1 }],
    items: [{ id: `reply:m${seq}`, kind: "reply", sourceId: `m${seq}`, scopeId: "post", messageId: `m${seq}`, actorUserId: "peer", createdAt: at }],
    limit: 100, truncated: false,
    included: {
      servers: [{ id: "s1", name: "Server", discriminator: "0001" }],
      channels: [
        { id: "forum", serverId: "s1", name: "Forum", type: "forum", parentChannelId: null, parentMessageId: null, creatorId: "peer", archived: false, lastMessageAt: at },
        { id: "post", serverId: "s1", name: "Post", type: "thread", parentChannelId: "forum", parentMessageId: "opener", creatorId: "peer", archived: false, lastMessageAt: at, openerSeq: 1, openerUnread: true },
      ],
      dms: [], profiles: [{ userId: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0 }],
      messages: [
        { id: "opener", channelId: "forum", type: "chat", authorId: "peer", seq: 1, createdAt: at, content: "Title" },
        { id: `m${seq}`, channelId: "post", type: "chat", authorId: "peer", seq, createdAt: at, content: "Reply" },
      ],
    },
  })
}

it("keeps explicit attention when ordinary thread notifications are retired", async () => {
  const db = await registry()
  const attention = forumAttentionSnapshot()
  ingestAttentionSnapshot(db, attention)
  setCanonicalCommunityChannelMember(db.queryClient, "post", "viewer", "notify", true, { event: true })
  expect(removeCanonicalCommunityChannelMembership(db.queryClient, "post", "notify")).toBe(true)
  expect(db.collections.channelMemberships.get("post:viewer:notify")).toBeUndefined()
  expect(db.collections.attentionScopes.get("post")).toMatchObject({ ordinaryUnread: false, unreadCount: 0, attentionCount: 1, lastAttentionSeq: 4 })
  expect(db.collections.attentionItems.get("reply:m4")).toMatchObject(attention.items[0]!)
  expect(db.collections.messages.get("m4")?.content).toBe("Reply")
  expect(db.collections.channels.has("post")).toBe(true)
})

function publishCommunityLiveSnapshot(
  queryClient: QueryClient,
  snapshot: CommunityLiveSnapshot,
) {
  const token = captureCommunityLiveSnapshotToken(queryClient)
  if (snapshot.kind === "read-state") {
    return publishCommunityLiveSnapshotWithProof(queryClient, {
      snapshot,
      proof: {
        kind: "read-state",
        token,
        signal: undefined,
        requestGeneration: 0,
        currentRequestGeneration: 0,
        targetRevision: null,
      },
    })
  }
  return publishCommunityLiveSnapshotWithProof(queryClient, {
    snapshot,
    proof: { kind: "structural", token, signal: undefined },
  })
}

afterEach(async () => {
  unregisters.splice(0).forEach((unregister) => unregister())
  await Promise.all(registries.splice(0).map((entry) => entry.cleanup()))
  vi.unstubAllGlobals()
})

describe("community DB sync", () => {
  it("keeps a partial eligible count unknown until fresh authoritative readback, and restores it on rollback", async () => {
    const db = await registry()
    const scope = { scopeId: "dm", channelId: "dm", serverId: null, parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 9, attentionCount: 0, lastAttentionSeq: null, unreadCount: 3 }
    const seed = (unreadCount: number) => ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }), scopes: [{ ...scope, unreadCount }], items: [], limit: 100, truncated: false })
    seed(3)
    const first = clearAttentionScopeOptimistically(db, "dm", 5)
    expect(db.collections.attentionScopes.get("dm")?.unreadCount).toBeUndefined()
    restoreAttentionOptimisticSnapshot(db, first)
    expect(db.collections.attentionScopes.get("dm")?.unreadCount).toBe(3)
    const next = clearAttentionScopeOptimistically(db, "dm", 5)
    await publishCommunityConversationReadState(db.queryClient, { channelId: "dm", lastReadMessageId: "m5", lastReadAt: "2026-10-27T00:00:05.000Z", lastReadSeq: 5 }, 2, { token: captureCommunityLiveSnapshotToken(db.queryClient) }, "advance")
    seed(1)
    await commitAttentionOptimisticSnapshot(db, next)
    expect(db.collections.attentionScopes.get("dm")?.unreadCount).toBe(1)
  })

  it("preserves confirmed unreadCount when conversation entry or read-state sync does not change effective lastReadSeq", async () => {
    const db = await registry()
    const dmId = "dm-home-badge"
    ingestReadStateSnapshot(db, { revision: 0, readStates: [] })
    const scope = { scopeId: dmId, channelId: dmId, serverId: null, parentChannelId: null, ordinaryUnread: true, passiveUnread: true, lastUnreadSeq: 2, attentionCount: 0, lastAttentionSeq: null, unreadCount: 2 }
    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }), scopes: [scope], items: [], limit: 100, truncated: false })

    const baseEntry = conversationEntryFromChannel({
      id: dmId,
      type: "dm",
      serverId: null,
      name: null,
      parentChannelId: null,
      parentMessageId: null,
      creatorId: null,
      archived: false,
      lastMessageAt: "2026-10-27T00:00:02.000Z",
    }, db.accountId!)
    const entry = {
      ...baseEntry,
      profiles: [profileResourceFixture({ id: "peer", name: "Peer", discriminator: "0042", avatarVersion: 0 })],
      messages: [
        messageResourceFixture({ id: "m1", channelId: dmId, authorId: "peer", seq: 1, content: "First" }),
        messageResourceFixture({ id: "m2", channelId: dmId, authorId: "peer", seq: 2, content: "Second" }),
      ],
      page: { ...baseEntry.page, latestSeq: 2 },
    }
    publishConversationEntry(db.queryClient, { channelId: dmId, serverId: null }, entry, { token: captureCommunityLiveSnapshotToken(db.queryClient, dmId) }, "route")

    expect(db.collections.attentionScopes.get(dmId)?.unreadCount).toBe(2)
    expect(projectHomeRailAttention([...db.collections.attentionScopes.values()])).toEqual({ unread: true, count: 2 })

    ingestReadStateSnapshot(db, { revision: 1, readStates: [] })
    expect(db.collections.attentionScopes.get(dmId)?.unreadCount).toBe(2)
    expect(projectHomeRailAttention([...db.collections.attentionScopes.values()])).toEqual({ unread: true, count: 2 })

    ingestReadStateSnapshot(db, {
      mode: "delta",
      revision: 2,
      readStates: [{ channelId: dmId, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }],
    })
    expect(db.collections.attentionScopes.get(dmId)?.unreadCount).toBe(2)

    await publishCommunityConversationReadState(
      db.queryClient,
      { channelId: dmId, lastReadMessageId: "m1", lastReadAt: "2026-10-27T00:00:01.000Z", lastReadSeq: 1 },
      3,
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      "advance",
    )
    expect(db.collections.attentionScopes.get(dmId)?.unreadCount).toBeUndefined()

    ingestAttentionSnapshot(db, {
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
      resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [{ ...scope, lastUnreadSeq: 3, unreadCount: 2 }],
      items: [],
      limit: 100,
      truncated: false,
    })
    await publishCommunityConversationReadState(
      db.queryClient,
      { channelId: dmId, lastReadMessageId: "m1", lastReadAt: "2026-10-27T00:00:01.000Z", lastReadSeq: 1 },
      4,
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
    )
    expect(db.collections.attentionScopes.get(dmId)?.unreadCount).toBe(2)

    await publishCommunityConversationReadState(
      db.queryClient,
      { channelId: dmId, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 },
      5,
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
    )
    expect(db.collections.attentionScopes.get(dmId)?.unreadCount).toBeUndefined()
  })

  it("keeps unloaded and partial member data unknown but prunes a fresh complete roster without requiring profiles", async () => {
    const db = await registry()
    await publishCommunityChannelMetadata(db.queryClient, {
      metadata: channelResourceFixture({ id: "c1", serverId: "s1", type: "text", name: "Channel", parentChannelId: null, parentMessageId: null, creatorId: "viewer", archived: false, lastMessageAt: null }),
      proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) },
    })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "unknown")).toBeUndefined()
    applyTypingIndicator(db.queryClient, "ch:c1", "unknown", null)
    applyTypingIndicator(db.queryClient, "ch:c1", "kept", null)
    await publishCommunityMembersSnapshot(db.queryClient, "s1", [{ id: "mv", userId: "viewer", role: "member" }], { token: captureCommunityLiveSnapshotToken(db.queryClient) })
    projectCommunityWsEventToDb(db.queryClient, { type: "community:member.update", serverId: "s1", memberId: "mu", userId: "unknown", changes: { role: "admin" } })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "unknown")).toBeUndefined()
    expect(db.runtime.ui.get().typingByScope.get("ch:c1")).toEqual(new Map([["unknown", null], ["kept", null]]))
    const members = [{ channelId: "c1", userId: "kept", relation: "access" as const, source: "explicit", isCreator: false, role: null, memberId: null }]
    await publishCommunityChannelMembersSnapshot(db.queryClient, "s1", "c1", "access", members, { token: captureCommunityLiveSnapshotToken(db.queryClient) })
    db.queryClient.setQueryData(communityKeys.channelMembers("c1", "access"), { serverId: "s1", relation: "access", members })
    expect(db.runtime.ui.get().typingByScope.get("ch:c1")).toEqual(new Map([["kept", null]]))
    expect(db.runtime.ui.get().typingTimers.has("ch:c1|unknown")).toBe(false)
    expect(db.collections.profiles.has("kept")).toBe(false)
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "kept")).not.toBe(false)
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "unknown")).toBe(false)
  })

  it("does not let a roster response begun before leave restore typing membership and permits a later canonical join", async () => {
    const db = await registry()
    setCanonicalCommunityChannelMember(db.queryClient, "thread", "peer", "notify", true, { event: true })
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    applyTypingIndicator(db.queryClient, "ch:thread", "peer", "Peer")
    setCanonicalCommunityChannelMember(db.queryClient, "thread", "peer", "notify", false, { event: true })
    const members = [{ channelId: "thread", userId: "peer", relation: "notify" as const, source: "spoke", isCreator: false, role: null, memberId: null }]
    await publishCommunityChannelMembersSnapshot(db.queryClient, "s1", "thread", "notify", members, { token })
    db.queryClient.setQueryData(communityKeys.channelMembers("thread", "notify"), { serverId: "s1", relation: "notify", members })
    expect(db.collections.channelMemberships.has("thread:peer:notify")).toBe(false)
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "thread", "peer")).toBe(false)
    expect(db.runtime.ui.get().typingByScope.has("ch:thread")).toBe(false)
    expect(db.runtime.ui.get().typingTimers.has("ch:thread|peer")).toBe(false)
    db.queryClient.setQueryData(communityKeys.channelMembers("thread", "notify"), { serverId: "s1", relation: "notify", members: [] })
    setCanonicalCommunityChannelMember(db.queryClient, "thread", "peer", "notify", true, { event: true })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "thread", "peer")).not.toBe(false)
  })

  it("prunes only the departed server's typing even with unloaded server members and restores qualification on join", async () => {
    const db = await registry()
    ingestServerDetail(db, serverDirectoryFixture({ id: "s1", name: "Server", discriminator: "0001", description: "", icon: null, ownerId: "viewer",
      categories: [{ id: "public-category", name: "Public", private: false, channels: [{ id: "c1", name: "Forum", type: "forum", active: false, unread: false }] }] }))
    for (const [id, serverId, type] of [["c1", "s1", "forum"], ["c2", "s2", "text"], ["dm1", null, "dm"]] as const) {
      await publishCommunityChannelMetadata(db.queryClient, {
        metadata: channelResourceFixture({ id, serverId, type, name: id, parentChannelId: null, parentMessageId: null, creatorId: "viewer", archived: false, lastMessageAt: null }),
        proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      })
      applyTypingIndicator(db.queryClient, `${type === "dm" ? "dm" : "ch"}:${id}`, "peer", null)
    }
    await publishCommunityChannelMetadata(db.queryClient, {
      metadata: channelResourceFixture({ id: "child", serverId: "s1", type: "thread", name: "Child", parentChannelId: "c1", parentMessageId: "opener", creatorId: "viewer", archived: false, lastMessageAt: null }),
      proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) },
    })
    setCanonicalCommunityChannelMember(db.queryClient, "child", "peer", "notify", true, { event: true })
    applyTypingIndicator(db.queryClient, "ch:child", "peer", null)
    const beforeLeave = captureCommunityLiveSnapshotToken(db.queryClient)
    projectCommunityWsEventToDb(db.queryClient, { type: "community:member.leave", serverId: "s1", userId: "peer" })
    await publishCommunityMembersSnapshot(db.queryClient, "s1", [{ id: "mp", userId: "peer", role: "member" }], { token: beforeLeave })
    expect(db.runtime.ui.get().typingByScope.has("ch:c1")).toBe(false)
    expect(db.runtime.ui.get().typingTimers.has("ch:c1|peer")).toBe(false)
    expect(db.runtime.ui.get().typingByScope.has("ch:child")).toBe(false)
    expect(db.collections.channelMemberships.has("child:peer:notify")).toBe(false)
    expect(db.runtime.ui.get().typingByScope.get("ch:c2")?.get("peer")).toBeNull()
    expect(db.runtime.ui.get().typingByScope.get("dm:dm1")?.get("peer")).toBeNull()
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "peer")).toBe(false)
    db.queryClient.setQueryData(communityKeys.channelMembers("c1", "access"), { serverId: "s1", relation: "access", members: [] })
    projectCommunityWsEventToDb(db.queryClient, { type: "community:member.join", serverId: "s1", member: { id: "mp-new", userId: "peer", name: "Peer", discriminator: "0001", avatarVersion: 0, role: "member", joinedAt: "2026-10-01T00:00:00.000Z" } })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "peer")).toBe(true)
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "child", "peer")).toBe(false)
    setCanonicalCommunityChannelMember(db.queryClient, "child", "peer", "notify", true, { event: true })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "child", "peer")).toBe(true)
  })

  it.each(["private", "unknown"])("does not grant %s channel typing from a server join against its access roster", async (visibility) => {
    const db = await registry()
    if (visibility === "private") ingestServerDetail(db, serverDirectoryFixture({ id: "s1", name: "Server", discriminator: "0001", description: "", icon: null, ownerId: "viewer",
      categories: [{ id: "private-category", name: "Private", private: true, channels: [{ id: "c1", name: "Channel", type: "text", active: false, unread: false }] }] }))
    else await publishCommunityChannelMetadata(db.queryClient, {
      metadata: channelResourceFixture({ id: "c1", serverId: "s1", categoryId: "unloaded-category", type: "text", name: "Channel", parentChannelId: null, parentMessageId: null, creatorId: "viewer", archived: false, lastMessageAt: null }),
      proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) },
    })
    db.queryClient.setQueryData(communityKeys.channelMembers("c1", "access"), { serverId: "s1", relation: "access", members: [] })
    projectCommunityWsEventToDb(db.queryClient, { type: "community:member.join", serverId: "s1", member: { id: "mp", userId: "peer", name: "Peer", discriminator: "0001", avatarVersion: 0, role: "member", joinedAt: "2026-10-01T00:00:00.000Z" } })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "peer")).toBe(false)
    setCanonicalCommunityChannelMember(db.queryClient, "c1", "peer", "access", true, { event: true })
    expect(getCanonicalCommunityTypingMembership(db.queryClient, "c1", "peer")).toBe(true)
  })

  it.each(["newer-ws", "original"])("preserves the named WS write %s while confirming independent server fields and rejecting the older whole snapshot", async (name) => {
    const db = await registry()
    const original = { id: "s1", name: "original", description: "before", initial: "O", active: false, unread: false, mentions: 0, ownerId: "viewer" }
    ingestServers(db, serverRailResponseFixture({ servers: [original] }, db.accountId))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    projectCommunityWsEventToDb(db.queryClient, { type: "community:server.update", serverId: "s1", changes: { name } })
    publishCommunityServerFields(db.queryClient, "s1", { name: "old-confirmation", description: "confirmed" }, { token, signal: undefined })
    expect(db.collections.servers.get("s1")).toMatchObject({ name, description: "confirmed" })
    await publishCommunityLiveSnapshotWithProof(db.queryClient, { snapshot: { kind: "servers", data: serverRailResponseFixture({ servers: [original] }, "viewer") }, proof: { kind: "structural", token, signal: undefined } })
    expect(db.collections.servers.get("s1")).toMatchObject({ name, description: "confirmed" })
  })

  it("keeps confirmed reply identity on incomplete same-message input and accepts explicit deletion", async () => {
    const db = await registry()
    const replyTo = { id: "reply", authorId: "peer", authorName: "Peer" }
    const row = { id: "posted", channelId: "c1", type: "chat" as const, authorId: "viewer", clientNonce: "nonce", seq: 1, replyTo, replyToId: replyTo.id }
    ingestMessages(db, "c1", messageSeedFixture("c1", [row]))
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...row, replyTo: undefined }]))
    expect(db.collections.messages.get(row.id)?.replyTo).toBeUndefined()
    ingestMessages(db, "c1", messageSeedFixture("c1", [row]))
    const { replyTo: _reply, ...incomplete } = row
    ingestMessages(db, "c1", messageSeedFixture("c1", [incomplete]))
    expect(db.collections.messages.get(row.id)?.replyTo).toEqual(replyTo)
    const posted = projectPostedMessage(messageResourceFixture({ id: row.id, channelId: "c1", seq: row.seq, authorId: row.authorId, authorName: "Viewer",
      authorAvatar: null, authorAvatarVersion: 0, createdAt: "2026-10-08T00:00:00Z", content: "posted", clientNonce: row.clientNonce, replyToId: row.replyToId, embeds: [] }), row.clientNonce, "c1")
    ingestMessages(db, "c1", messageSeedFixture("c1", [posted]))
    expect(db.collections.messages.get(row.id)?.replyTo).toEqual(replyTo)
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...row, replyTo: { id: replyTo.id, authorName: "Deleted user", deleted: true } }]))
    expect(db.collections.messages.get(row.id)?.replyTo).toMatchObject({ deleted: true })
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...incomplete, replyToId: null }]))
    expect(db.collections.messages.get(row.id)?.replyTo).toBeUndefined()
    expect(db.collections.messages.get(row.id)?.replyToId).toBeNull()
  })

  it.each(["author", "nonce", "channel"])("does not retain a confirmed quote for a different %s owner", async (field) => {
    const db = await registry()
    const identity = { id: "owned-reply", channelId: "c1", type: "chat" as const, authorId: "viewer", clientNonce: "nonce", seq: 1 }
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...identity, replyTo: { id: "target", authorId: "peer", authorName: "Peer", }, replyToId: "target" }]))
    ingestMessages(db, field === "channel" ? "c2" : "c1", messageSeedFixture(field === "channel" ? "c2" : "c1", [{ ...identity,
      ...(field === "author" ? { authorId: "other" } : field === "nonce" ? { clientNonce: "other" } : { channelId: "c2" }) }]))
    expect(db.collections.messages.get(identity.id)?.replyTo).toBeUndefined()
    expect(db.collections.messages.get(identity.id)?.replyToId).toBeNull()
  })

  it("rejects a weak preview instead of mutating full canonical message facts", async () => {
    const db = await registry()
    const full = CommunityMessageResourceSchema.parse({ id: "raw", channelId: "c1", seq: 1, type: "chat", authorId: "peer", authorName: "Peer", authorAvatar: null, authorAvatarVersion: 4, content: "full", createdAt: "now", replyToId: "reply", replyTo: { id: "reply", authorId: "peer", authorName: "Peer", }, clientNonce: "nonce", attachments: [{ id: "a2", name: "raw", url: "/raw", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null }], embeds: [null, { unsupported: true }], thread: { id: "thread", name: null, messageCount: 0, lastReplyAt: null, participants: [{ id: "peer", name: "Peer", avatar: null, avatarVersion: 4 }] } })
    ingestMessages(db, "c1", messageSeedFixture("c1", [full]))
    const preview = { id: "raw", seq: 1, type: "chat", authorId: "peer", createdAt: "now", content: "preview" }
    expect(() => ingestMessages(db, "c1", [preview])).toThrow()
    expect(db.collections.messages.get(full.id)).toMatchObject(full)
    expect(() => ingestMessages(db, "c1", [{ id: "raw", thread: { id: "thread", participants: [{ id: "unknown" }] } }])).toThrow()
    expect(db.collections.profiles.get("unknown")).toBeUndefined()
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...full, attachments: [], embeds: [], clientNonce: null, replyToId: null, replyTo: undefined }]))
    expect(db.collections.messages.get(full.id)).toMatchObject({ attachments: [], embeds: [], clientNonce: null, replyToId: null })
    expect(db.collections.messages.get(full.id)?.replyTo).toBeUndefined()
  })

  it.each([["legacy", "empty"], ["legacy", "incomplete"], ["confirmed2", "empty"], ["confirmed2", "incomplete"]] as const)("rejects obsolete %s %s read input and handles current attachment truth", async (contract, shape) => {
    const db = await registry()
    const full = messageResourceFixture({ id: "attachment-read", channelId: "c1", authorId: "peer", content: "full",
      attachments: [{ id: "a1", name: "photo", url: "/a1", thumbnailUrl: "/thumb", contentType: "image/png", sizeBytes: 12, width: 2, height: 3 }] })
    ingestMessages(db, "c1", [full])
    const candidate = { ...full, content: "read preview", attachments: shape === "empty" ? [] : [{ kind: "file", name: "old", url: "/old" }] }
    const page = { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 1 }
    const body = contract === "legacy" ? { messages: [candidate] } : { contractVersion: 2, channelId: "c1", messages: [candidate], page, surfaceReceipt: { channelId: "c1", surfaceKind: "channel" } }
    const obsoleteResponse = new Response(null, { headers: contract === "legacy" ? {} : { "X-Alook-Community-Contract": "2" } })
    expect(() => decodeCommunityReadResponse("/api/community/channels/c1/messages", "GET", obsoleteResponse, body, 2)).toThrow()
    expect(db.collections.messages.get(full.id)?.attachments).toEqual(full.attachments)
    const currentResponse = new Response(null, { headers: { "X-Alook-Community-Contract": String(BUSINESS_SCHEMA_VERSION) } })
    const currentBody = { profiles: messageProfilesFixture([full]), contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "c1", messages: [candidate], page, surfaceReceipt: { channelId: "c1", surfaceKind: "channel" } }
    if (shape === "incomplete") {
      expect(() => decodeCommunityReadResponse("/api/community/channels/c1/messages", "GET", currentResponse, currentBody)).toThrow()
      expect(db.collections.messages.get(full.id)?.attachments).toEqual(full.attachments)
    } else {
      const decoded = decodeCommunityReadResponse("/api/community/channels/c1/messages", "GET", currentResponse, currentBody) as { messages: unknown[] }
      ingestMessages(db, "c1", decoded.messages)
      expect(db.collections.messages.get(full.id)?.attachments).toEqual([])
    }
    ingestMessages(db, "c1", [{ ...full, resourceComplete: true }])
    expect(db.collections.messages.get(full.id)).not.toHaveProperty("resourceComplete")
  })

  it.each([false, true])("does not canonicalize an Attention initial for a known full profile=%s", async known => {
    const db = await registry()
    if (known) {
      await writeCommunityCollectionRows(db, "profiles", [{
        id: "peer", name: "Peer", discriminator: "0002", aboutMe: "actual bio",
        avatar: null, avatarVersion: 4, statusEmoji: "🌿", statusText: "Actual status",
        ownerHandle: "owner#12345", mutualServers: 2, ownedByViewer: false,
      }], row => row.id)
      expect(db.collections.profiles.get("peer")).toMatchObject({ avatar: null, avatarVersion: 4 })
    }
    const snapshot = forumAttentionSnapshot()
    snapshot.included.profiles[0]!.avatarVersion = 4
    snapshot.resources.profiles[0]!.avatarVersion = 4
    snapshot.resources.profiles[0]!.avatar = null
    ingestAttentionSnapshot(db, snapshot)
    const profile = db.collections.profiles.get("peer")
    expect(profile).toMatchObject({ id: "peer", name: "Peer", discriminator: "0002", avatarVersion: 4 })
    if (known) expect(profile).toMatchObject({ avatar: null, aboutMe: "actual bio", statusEmoji: "🌿", statusText: "Actual status", ownerHandle: "owner#12345", mutualServers: 2, ownedByViewer: false })
    else expect(profile).toMatchObject({ avatar: null })
    expect(profile).not.toHaveProperty("identityComplete")
    snapshot.included.profiles[0]!.avatar = "https://cdn.example/peer.png"
    snapshot.included.profiles[0]!.avatarVersion = 5
    snapshot.resources.profiles[0]!.avatar = "https://cdn.example/peer.png"
    snapshot.resources.profiles[0]!.avatarVersion = 5
    ingestAttentionSnapshot(db, snapshot)
    expect(db.collections.profiles.get("peer")).toMatchObject({ avatar: "https://cdn.example/peer.png", avatarVersion: 5 })
    snapshot.included.profiles[0]!.avatar = "P"
    snapshot.included.profiles[0]!.avatarVersion = 4
    snapshot.resources.profiles[0]!.avatar = null
    snapshot.resources.profiles[0]!.avatarVersion = 4
    ingestAttentionSnapshot(db, snapshot)
    expect(db.collections.profiles.get("peer")).toMatchObject({ avatar: "https://cdn.example/peer.png", avatarVersion: 5 })
  })

  it("rejects invalid full batches before writing child rows", async () => {
    const db = await registry()
    const good = { id: "good", channelId: "c1", seq: 1, type: "chat" as const, authorId: "peer", createdAt: "now", content: "body", clientNonce: null, replyToId: null, attachments: [], thread: { id: "child", name: "Child", messageCount: 0 } }
    expect(() => ingestMessages(db, "c1", [good, { ...good, id: "bad", attachments: undefined }])).toThrow()
    expect(db.collections.messages.size).toBe(0)
    expect(db.collections.channels.get("child")).toBeUndefined()
  })

  it("keeps full facts through a named patch and rejects weak directory resources", async () => {
    const db = await registry()
    const full = channelResourceFixture({ id: "c1", serverId: "s1", categoryId: "cat1", name: "Channel", topic: "Full topic", position: 2, createdAt: "created", lastMessageAt: "last", messageCount: 7 })
    const detail = { server: serverResourceFixture({ id: "s1" }), categories: [categoryResourceFixture({ id: "cat1", serverId: "s1" })], channels: [full] }
    ingestServerDetail(db, detail)
    publishCommunityChannelFields(db.queryClient, full.id, { name: "Renamed" }, { token: captureCommunityLiveSnapshotToken(db.queryClient) })
    expect(db.collections.channels.get(full.id)).toMatchObject({ name: "Renamed", topic: "Full topic", createdAt: "created", lastMessageAt: "last", messageCount: 7 })
    const before = db.collections.channels.get(full.id)
    expect(() => ingestServerDetail(db, { ...detail, channels: [{ id: full.id, name: "Weak" }] } as never)).toThrow()
    ingestServerDetail(db, { ...detail, channels: [{ ...full, resourceComplete: true }] } as never)
    expect(db.collections.channels.get(full.id)).not.toHaveProperty("resourceComplete")
    ingestServerDetail(db, { ...detail, channels: [{ ...full, name: "Renamed", archived: true }] })
    expect(db.collections.channels.get(full.id)).toMatchObject({ archived: true, topic: "Full topic", createdAt: "created", lastMessageAt: "last", messageCount: 7 })
    expect(db.collections.channels.get(full.id)).not.toHaveProperty("resourceComplete")
  })

  it.each([{ archived: 2 }, { archived: "0" }, { archived: null }, { topic: null }, { messageCount: -1 }, { serverId: "foreign" }])("rejects an invalid later current directory row before any publication %j", async fields => {
    const db = await registry()
    const original = { server: serverResourceFixture({ id: "s1" }), categories: [categoryResourceFixture({ id: "cat1", serverId: "s1" })],
      channels: [channelResourceFixture({ id: "old", serverId: "s1", categoryId: "cat1", name: "Old" })] }
    ingestServerDetail(db, original)
    const beforeServer = db.collections.servers.get("s1"), beforeChannel = db.collections.channels.get("old")
    const valid = channelResourceFixture({ id: "new", serverId: "s1", categoryId: "cat1", name: "New" })
    expect(() => ingestServerDetail(db, { ...original, server: { ...original.server, name: "Changed" }, channels: [valid, { ...valid, id: "bad", ...fields }] } as never)).toThrow()
    expect(db.collections.servers.get("s1")).toEqual(beforeServer)
    expect(db.collections.channels.get("old")).toEqual(beforeChannel)
    expect(db.collections.channels.has("new")).toBe(false)
    expect(db.collections.channels.has("bad")).toBe(false)
  })

  it("cannot resurrect a deleted channel through a confirmed field patch or the older snapshot", async () => {
    const db = await registry()
    const original = serverDirectoryFixture({ id: "s1", name: "Server", discriminator: "0001", description: "", ownerId: "viewer", icon: null, categories: [{ id: "cat1", name: "General", channels: [{ id: "c1", name: "old", active: false, unread: false }] }] })
    ingestServerDetail(db, original)
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    projectCommunityWsEventToDb(db.queryClient, { type: "community:channel.delete", serverId: "s1", channelId: "c1" })
    expect(() => publishCommunityChannelFields(db.queryClient, "c1", { name: "confirmed" }, { token, signal: undefined })).toThrow(expect.objectContaining({ name: "AbortError" }))
    expect(() => publishCommunityLiveSnapshotWithProof(db.queryClient, { snapshot: { kind: "server-detail", data: original }, proof: { kind: "structural", token, signal: undefined } })).toThrow(expect.objectContaining({ name: "AbortError" }))
    const current = captureCommunityLiveSnapshotToken(db.queryClient)
    expect(publishCommunityChannelFields(db.queryClient, "c1", { name: "confirmed" }, { token: current, signal: undefined })).toBe(false)
    expect(db.collections.channels.has("c1")).toBe(false)
  })

  it("does not regress a known channel subtype when directory transport omits it", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "s1", name: "Server", initial: "S", active: false, unread: false,
      mentions: 0, ownerId: "viewer",
    }] }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer", categories: [{
        id: "cat1", name: "General", channels: [{
          id: "forum1", name: "Forum", active: false, unread: false, type: "forum",
        }],
      }],
    }))

    expect(await publishCommunityChannelDirectory(db.queryClient, {
      resources: fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "s1" })], [channelResourceFixture({ id: "forum1", serverId: "s1", categoryId: "cat1", type: "forum", name: "Forum renamed" })]),
      directory: [{
        id: "s1",
        name: "Server",
        discriminator: "0001",
        channels: [{ id: "forum1", name: "Forum renamed" }],
      }],
      proof: {
        token: captureCommunityLiveSnapshotToken(db.queryClient),
        signal: undefined,
      },
    })).toBe("published")
    expect(db.collections.channels.get("forum1")).toMatchObject({
      name: "Forum renamed",
      type: "forum",
    })
  })

  it("uses explicit full resource type for a new directory channel", async () => {
    const db = await registry()

    expect(await publishCommunityChannelDirectory(db.queryClient, {
      resources: fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "s1" })], [channelResourceFixture({ id: "c1", serverId: "s1", type: "text", name: "General" })]),
      directory: [{
        id: "s1",
        name: "Server",
        discriminator: "0001",
        channels: [{ id: "c1", name: "General" }],
      }],
      proof: {
        token: captureCommunityLiveSnapshotToken(db.queryClient),
        signal: undefined,
      },
    })).toBe("published")
    expect(db.collections.channels.get("c1")).toMatchObject({
      name: "General",
      type: "text",
    })
  })

  it.each(["directory", "attention"] as const)("keeps explicit rich server facts and viewer roles in current $0 resources", async source => {
    const db = await registry()
    const old = serverResourceFixture({ id: "s1", name: "Server", discriminator: "0001", description: "rich description", icon: "server.png", official: true })
    ingestServers(db, serverRailResponseFixture({ servers: [{ ...old, role: "admin", memberId: "member-1" }] }, "viewer"))
    const current = { ...old, name: "Updated", discriminator: "0002" }
    const added = serverResourceFixture({ id: "s2", position: 1, name: "New", discriminator: "0003", ownerId: "peer", isOwner: false })
    const resources = resourceBundleFixture({ viewerId: "viewer", servers: [current, added], serverMemberships: [
      { serverId: "s1", userId: "viewer", memberId: "member-1", role: "admin" }, { serverId: "s2", userId: "viewer", memberId: "member-2", role: "member" }] })
    const summaries = resources.servers.map(({ id, name, discriminator }) => ({ id, name, discriminator }))
    if (source === "directory") await publishCommunityChannelDirectory(db.queryClient, { resources, directory: summaries.map(server => ({ ...server, channels: [] })), proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) } })
    else ingestAttentionSnapshot(db, AccountAttentionSnapshotSchema.parse({ resources, scopes: [], items: [], limit: 100, truncated: false, included: { servers: summaries, channels: [], dms: [], profiles: [], messages: [] } }))
    expect(db.collections.servers.get("s1")).toMatchObject(current)
    expect(db.collections.servers.get("s2")).toMatchObject(added)
    expect(db.collections.serverMemberships.get("s1:viewer")).toMatchObject({ role: "admin", memberId: "member-1", viewer: true })
    expect(db.collections.serverMemberships.get("s2:viewer")).toMatchObject({ role: "member", memberId: "member-2", viewer: true })
    expect(db.collections.servers.get("s2")).not.toHaveProperty("detailComplete")
  })

  it("keeps anonymous canonical ingestion free of viewer access rows", async () => {
    const db = createCommunityDbRegistry(new QueryClient(), null)
    registries.push(db)
    await db.preload()

    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "s1", name: "Server", initial: "S", active: false, unread: false,
      mentions: 0, ownerId: "owner",
    }] }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "owner", categories: [{
        id: "cat1", name: "General", channels: [{
          id: "c1", name: "general", active: false, unread: false,
        }],
      }],
    }))

    expect([...db.collections.serverMemberships.values()]).toEqual([])
    expect([...db.collections.channelMemberships.values()]).toEqual([])
  })

  it.each(["signal", "account", "access"] as const)(
    "rejects a structurally stale %s proof before destructive replacement",
    async (race) => {
      const db = await registry()
      db.runtime.ws.actions.activateProfileAccount(`viewer-${race}`)
      ingestDms(db, {
        conversations: ([{
          id: "dm-current",
          userId: "peer",
          name: "Peer",
          discriminator: "0001",
          avatar: "P",
          status: "offline",
          preview: "",
        }]).map(row => dmListRowFixture(row, db.accountId!)),
      })
      const token = captureCommunityLiveSnapshotToken(db.queryClient)
      const controller = new AbortController()
      if (race === "signal") controller.abort()
      else if (race === "account") {
        db.runtime.ws.actions.activateProfileAccount("viewer-next")
      } else {
        db.runtime.ws.setState((state) => ({ ...state,  accessEpoch: state.accessEpoch + 1 }))
      }

      expect(() => publishCommunityLiveSnapshotWithProof(db.queryClient, {
        snapshot: { kind: "dms", data: { conversations: [] } },
        proof: { kind: "structural", token, signal: controller.signal },
      })).toThrow(expect.objectContaining({ name: "AbortError" }))
      expect(db.collections.channels.get("dm-current")).toBeDefined()
    },
  )

  it("keeps a projected Inbox DM over an older authoritative snapshot", async () => {
    const db = await registry()
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    const dm = {
      id: "dm-first-click",
      userId: "peer",
      name: "Peer",
      discriminator: "0001",
      avatar: "P",
      status: "offline" as const,
      preview: "",
      unread: false,
    }

    expect(publishCommunityDmSummary(db.queryClient, dm)).toBe("missing-resource")
    expect(db.collections.channels.has(dm.id)).toBe(false)
    const channel = channelResourceFixture({ id: dm.id, type: "dm", serverId: null, name: null })
    await publishConversationEntry(db.queryClient, { channelId: dm.id, serverId: null }, conversationEntryFromChannel(channel), { token: captureCommunityLiveSnapshotToken(db.queryClient, dm.id) })
    expect(publishCommunityDmSummary(db.queryClient, dm)).toBe("published")
    await publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: { kind: "dms", data: { conversations: ([]).map(row => dmListRowFixture(row, "viewer")) } },
      proof: { kind: "structural", token, signal: undefined },
    })

    expect(db.collections.channels.get(dm.id)).toMatchObject({ id: dm.id, type: "dm" })
    expect(db.collections.channelMemberships.get(`${dm.id}:viewer:access`)).toBeDefined()
    expect(db.collections.channelMemberships.get(`${dm.id}:peer:access`)).toBeDefined()
    expect(db.collections.profiles.get("peer")).toMatchObject({ name: "Peer" })
  })

  it.each(["alice", "bob"])("derives shared reply target reaction selection for each receiving account when %s reacted", async reactorId => {
    const alice = await registry(true, "alice"), bob = await registry(true, "bob")
    const target = messageResourceFixture({ id: "older-target", channelId: "c1", authorId: "alice", seq: 1, content: "Older target",
      reactions: [{ emoji: "👍", count: 1, me: reactorId === "alice", userIds: [reactorId] }] })
    const reply = messageResourceFixture({ id: "new-reply", channelId: "c1", authorId: "alice", authorName: "Alice", authorAvatarVersion: 0, seq: 2, content: "Reply",
      replyToId: target.id, replyTo: { id: target.id, authorId: "alice", authorName: "Alice" } })
    const profiles = messageProfilesFixture([target, reply])
    await publishCommunityMessages(bob.queryClient, { channelId: "c1", messages: [{ ...target, reactions: [{ ...target.reactions![0], me: reactorId === "bob" }] }], profiles,
      proof: { token: captureCommunityLiveSnapshotToken(bob.queryClient, "c1") } })
    expect(bob.collections.messages.get(target.id)?.reactions?.[0].me).toBe(reactorId === "bob")
    const delivery = { type: "community:message.create" as const, channelId: "c1", message: reply, relatedMessages: [target], profiles }
    const parsed = validateCommunityWsEvent(delivery, BUSINESS_SCHEMA_VERSION)
    if (!parsed.ok) throw new Error("Expected a valid shared reply event")
    for (const receiver of [alice, bob]) projectCommunityWsEventToDb(receiver.queryClient, parsed.event)
    for (const receiver of [alice, bob]) {
      expect(receiver.collections.messages.get(target.id)?.reactions).toEqual([{ emoji: "👍", count: 1, me: receiver.accountId === reactorId, userIds: [reactorId] }])
      expect(receiver.collections.messages.get(reply.id)?.replyToId).toBe(target.id)
    }
    expect(delivery.relatedMessages[0].reactions).toEqual([{ emoji: "👍", count: 1, me: reactorId === "alice", userIds: [reactorId] }])
    expect(parsed.event).toEqual(delivery)
  })

  it("preserves a same-entity WS message reaction over an older HTTP response", async () => {
    const db = await registry()
    const staleMessage = {
      id: "m1",
      type: "chat" as const,
      seq: 1,
      content: "stale HTTP",
      createdAt: "2026-09-26T00:00:00.000Z",
    }
    ingestMessages(db, "c1", messageSeedFixture("c1", [staleMessage]))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:reaction.add",
      channelId: "c1",
      messageId: "m1",
      emoji: "👍", userId: "viewer",
    } as CommunityWsEvent)
    await publishCommunityMessages(db.queryClient, { profiles: messageProfilesFixture(messageSeedFixture("c1", [staleMessage])),
      channelId: "c1",
      messages: messageSeedFixture("c1", [staleMessage]),
      proof: { token, signal: undefined },
    })

    expect(db.collections.messages.get("m1")?.reactions).toMatchObject([{ emoji: "👍", userIds: ["viewer"] }])
  })

  it("preserves a local canonical message patch over an older HTTP response", async () => {
    const db = await registry()
    const staleMessage = {
      id: "m-local",
      type: "chat" as const,
      seq: 1,
      content: "message",
      createdAt: "2026-09-26T00:00:00.000Z",
      reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["peer"] }],
    }
    ingestMessages(db, "c1", messageSeedFixture("c1", [staleMessage]))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    patchCanonicalCommunityMessage(db.queryClient, "m-local", (message) => ({
      ...message,
      reactions: [{ emoji: "👍", count: 2, me: true, userIds: ["peer", "viewer"] }],
    }))
    await publishCommunityMessages(db.queryClient, { profiles: messageProfilesFixture(messageSeedFixture("c1", [staleMessage])),
      channelId: "c1",
      messages: messageSeedFixture("c1", [staleMessage]),
      proof: { token, signal: undefined },
    })

    expect(db.collections.messages.get("m-local")?.reactions).toEqual([
      { emoji: "👍", count: 2, me: true, userIds: ["peer", "viewer"] },
    ])
  })

  it("merges a WS message reaction for an absent row into an older HTTP response", async () => {
    const db = await registry()
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:reaction.add",
      channelId: "c1",
      messageId: "m1",
      emoji: "👍", userId: "viewer",
    } as CommunityWsEvent)
    await publishCommunityMessages(db.queryClient, { profiles: messageProfilesFixture(messageSeedFixture("c1", [{
        id: "m1",
        type: "chat",
        seq: 1,
        content: "stale HTTP",
        createdAt: "2026-09-26T00:00:00.000Z",
      }])),
      channelId: "c1",
      messages: messageSeedFixture("c1", [{
        id: "m1",
        type: "chat",
        seq: 1,
        content: "stale HTTP",
        createdAt: "2026-09-26T00:00:00.000Z",
      }]),
      proof: { token, signal: undefined },
    })

    expect(db.collections.messages.get("m1")?.reactions).toMatchObject([{ emoji: "👍", userIds: ["viewer"] }])

    db.collections.messages.utils.writeDelete("m1")
    db.queryClient.setQueryData(
      communityKeys.communityDbCollection("viewer", "messages"),
      [],
    )
    await publishCommunityMessages(db.queryClient, { profiles: messageProfilesFixture(messageSeedFixture("c1", [{
        id: "m1",
        type: "chat",
        seq: 1,
        content: "stale HTTP replay",
        createdAt: "2026-09-26T00:00:00.000Z",
      }])),
      channelId: "c1",
      messages: messageSeedFixture("c1", [{
        id: "m1",
        type: "chat",
        seq: 1,
        content: "stale HTTP replay",
        createdAt: "2026-09-26T00:00:00.000Z",
      }]),
      proof: { token, signal: undefined },
    })
    expect(db.collections.messages.get("m1")).toBeUndefined()
  })

  it("does not retain pending closures for WS patches that hit an existing row", async () => {
    const db = await registry()
    ingestMessages(db, "c1", messageSeedFixture("c1", [{
      id: "m1",
      type: "chat",
      seq: 1,
      content: "seed",
      createdAt: "2026-09-26T00:00:00.000Z",
    }]))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    for (let index = 0; index < 100; index += 1) {
      projectCommunityWsEventToDb(db.queryClient, {
        type: "community:reaction.add",
        channelId: "c1",
        messageId: "m1",
        emoji: "👍", userId: "viewer",
      } as CommunityWsEvent)
    }

    db.collections.messages.utils.writeDelete("m1")
    db.queryClient.setQueryData(
      communityKeys.communityDbCollection("viewer", "messages"),
      [],
    )
    await publishCommunityMessages(db.queryClient, { profiles: messageProfilesFixture(messageSeedFixture("c1", [{
        id: "m1",
        type: "chat",
        seq: 1,
        content: "stale HTTP",
        createdAt: "2026-09-26T00:00:00.000Z",
      }])),
      channelId: "c1",
      messages: messageSeedFixture("c1", [{
        id: "m1",
        type: "chat",
        seq: 1,
        content: "stale HTTP",
        createdAt: "2026-09-26T00:00:00.000Z",
      }]),
      proof: { token, signal: undefined },
    })

    expect(db.collections.messages.get("m1")).toBeUndefined()
  })

  it("preserves same-entity WS server/channel writes over older HTTP", async () => {
    const db = await registry()
    const detail = {
      id: "s1",
      name: "Stale server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [{
          id: "c1",
          name: "stale channel",
          active: false,
          unread: false,
          type: "text" as const,
        }, {
          id: "c2",
          name: "deleted channel",
          active: false,
          unread: false,
          type: "text" as const,
        }],
      }],
    }
    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "s1", name: "Stale server", initial: "S", active: false,
      unread: false, mentions: 0, ownerId: "viewer",
    }] }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture(detail))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:server.update",
      serverId: "s1",
      changes: { name: "Fresh server" },
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.update",
      serverId: "s1",
      channelId: "c1",
      changes: { name: "fresh channel" },
    } as CommunityWsEvent)
    await publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: { kind: "server-detail", data: serverDirectoryFixture(detail) },
      proof: { kind: "structural", token, signal: undefined },
    })

    expect(db.collections.servers.get("s1")?.name).toBe("Fresh server")
    expect(db.collections.channels.get("c1")?.name).toBe("fresh channel")
  })

  it("promotes server detail completeness over a newer WS server update", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "s1", name: "Stale server", initial: "S", active: false,
      unread: false, mentions: 0, ownerId: "viewer",
    }] }, db.accountId))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:server.update",
      serverId: "s1",
      changes: { name: "Fresh server" },
    } as CommunityWsEvent)
    await publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: {
        kind: "server-detail",
        data: serverDirectoryFixture({
          id: "s1", name: "Stale server", discriminator: "0001", description: "",
          icon: null, ownerId: "viewer", categories: [{
            id: "cat1", name: "General", channels: [{
              id: "c1", name: "general", active: false, unread: false,
            }],
          }],
        }),
      },
      proof: { kind: "structural", token, signal: undefined },
    })

    expect(db.collections.servers.get("s1")).toMatchObject({ name: "Fresh server" })
    expect(db.queryClient.getQueryData(communityKeys.server("s1"))).toMatchObject({ serverId: "s1", channelIds: ["c1"] })
    expect(db.collections.channels.get("c1")?.name).toBe("general")
  })

  it("merges a WS channel update for an absent row into older HTTP", async () => {
    const db = await registry()
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    const detail = {
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer", categories: [{
        id: "cat1", name: "General", channels: [{
          id: "c1", name: "stale channel", active: false, unread: false,
          type: "text" as const,
        }],
      }],
    }

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.update",
      serverId: "s1",
      channelId: "c1",
      changes: { name: "fresh channel" },
    } as CommunityWsEvent)
    await publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: { kind: "server-detail", data: serverDirectoryFixture(detail) },
      proof: { kind: "structural", token, signal: undefined },
    })

    expect(db.collections.channels.get("c1")?.name).toBe("fresh channel")
  })

  it("does not revive a channel deleted after an HTTP request starts", async () => {
    const db = await registry()
    const detail = {
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer", categories: [{
        id: "cat1", name: "General", channels: [{
          id: "c1", name: "deleted channel", active: false, unread: false,
          type: "text" as const,
        }],
      }],
    }
    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "s1", name: "Server", initial: "S", active: false,
      unread: false, mentions: 0, ownerId: "viewer",
    }] }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture(detail))
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.delete",
      serverId: "s1",
      channelId: "c1",
    } as CommunityWsEvent)
    expect(() => publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: { kind: "server-detail", data: detail },
      proof: { kind: "structural", token, signal: undefined },
    })).toThrow(expect.objectContaining({ name: "AbortError" }))
    expect(db.collections.channels.get("c1")).toBeUndefined()
  })

  it("keeps an absent WS-deleted channel out of an older HTTP response", async () => {
    const db = await registry()
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    const detail = {
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer", categories: [{
        id: "cat1", name: "General", channels: [{
          id: "c1", name: "deleted channel", active: false, unread: false,
          type: "text" as const,
        }],
      }],
    }

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.delete",
      serverId: "s1",
      channelId: "c1",
    } as CommunityWsEvent)
    expect(() => publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: { kind: "server-detail", data: detail },
      proof: { kind: "structural", token, signal: undefined },
    })).toThrow(expect.objectContaining({ name: "AbortError" }))

    expect(db.collections.channels.get("c1")).toBeUndefined()
  })

  it("rejects a superseded read-state freshness proof before replacement", async () => {
    const db = await registry()
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "read-state",
      data: {
        revision: 1,
        readStates: [
          { channelId: "c1", lastReadMessageId: null, lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 1 },
          { channelId: "c2", lastReadMessageId: null, lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 2 },
        ],
      },
    })
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    expect(await publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: {
        kind: "read-state",
        data: {
          revision: 2,
          readStates: [{
            channelId: "c1",
            lastReadMessageId: null,
            lastReadAt: "2026-09-26T00:00:01.000Z",
            lastReadSeq: 3,
          }],
        },
      },
      proof: {
        kind: "read-state",
        token,
        signal: undefined,
        requestGeneration: 1,
        currentRequestGeneration: 2,
        targetRevision: 2,
      },
    })).toBe("superseded")
    expect(db.collections.readStates.get("c2")).toBeDefined()
  })

  it("merges delta read-state snapshots without discarding untouched channels", async () => {
    const db = await registry()
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "read-state",
      data: {
        revision: 1,
        readStates: [
          { channelId: "c1", lastReadMessageId: "m1", lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 1 },
          { channelId: "c2", lastReadMessageId: "m2", lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 2 },
        ],
      },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "read-state",
      data: {
        revision: 2,
        mode: "delta",
        readStates: [
          { channelId: "c2", lastReadMessageId: "m5", lastReadAt: "2026-09-26T00:01:00.000Z", lastReadSeq: 5 },
          { channelId: "c3", lastReadMessageId: "m1", lastReadAt: "2026-09-26T00:01:00.000Z", lastReadSeq: 1 },
        ],
      },
    })
    expect(db.collections.readStateClock.get("account")?.revision).toBe(2)
    expect(db.collections.readStates.get("c1")?.lastReadSeq).toBe(1)
    expect(db.collections.readStates.get("c2")?.lastReadSeq).toBe(5)
    expect(db.collections.readStates.get("c3")?.lastReadSeq).toBe(1)
  })

  it("rejects a delta read-state snapshot when the account clock has not been hydrated", async () => {
    const db = await registry()
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    expect(await publishCommunityLiveSnapshotWithProof(db.queryClient, {
      snapshot: {
        kind: "read-state",
        data: {
          revision: 2,
          mode: "delta",
          readStates: [{ channelId: "c1", lastReadMessageId: "m2", lastReadAt: "2026-09-26T00:01:00.000Z", lastReadSeq: 2 }],
        },
      },
      proof: {
        kind: "read-state",
        token,
        signal: undefined,
        requestGeneration: 0,
        currentRequestGeneration: 0,
        targetRevision: null,
      },
    })).toBe("superseded")
  })

  it("never treats raw server-detail query keys as canonical writers", async () => {
    const db = await registry()
    await db.preload()

    db.queryClient.setQueryData(communityKeys.channelRefDirectory(), [{
      channelId: "channel-directory-only",
      serverId: "not-a-detail",
    }])
    db.queryClient.setQueryData(communityKeys.server("__none__"), { sentinel: true })
    db.queryClient.setQueryData(communityKeys.server("__pending__"), { sentinel: true })
    expect(db.collections.servers.size).toBe(0)

    db.queryClient.setQueryData(communityKeys.server("s1"), {
      id: "s1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [],
    })
    expect(db.collections.servers.get("s1")).toBeUndefined()
  })

  it("does not replay hydrated or setQueryData transport payloads into canonical DB", async () => {
    const db = await registry()
    db.queryClient.setQueryData(communityKeys.servers(), { servers: [{
      id: "s1", name: "Server", initial: "S", active: false, unread: false,
      mentions: 0, ownerId: "viewer",
    }] })
    db.queryClient.setQueryData(communityKeys.dms(), { conversations: [{
      id: "dm1", userId: "peer", name: "Peer", discriminator: "0002",
      avatar: "P", avatarVersion: 1, status: "offline", preview: "hello",
    }] })
    db.queryClient.getQueryCache().build(db.queryClient, {
      queryKey: ["community", "pending-ingest"],
      queryFn: async () => null,
    })
    await db.preload()
    await db.preload()
    expect(db.collections.servers.get("s1")).toBeUndefined()
    expect(db.collections.channels.get("dm1")).toBeUndefined()
    db.queryClient.setQueryData(communityKeys.folders(), {
      folders: [{
        id: "f1", name: "Folder", position: 1,
        servers: [{ id: "s1", name: "Server", initial: "S", icon: null }],
      }],
    })
    db.queryClient.setQueryData(communityKeys.channelMessages("c1"), {
      pages: [{ messages: [{
        id: "page-message", type: "chat", authorId: "peer", authorName: "Peer",
        content: "page", createdAt: "2026-09-25T00:00:00.000Z",
      }] }],
      pageParams: [null],
    })
    db.queryClient.setQueryData(communityKeys.messageContext("channel", "c1", 1), {
      messages: [{
        id: "context-message", type: "chat", authorId: "peer", authorName: "Peer",
        content: "context", createdAt: "2026-09-25T00:00:01.000Z",
      }],
    })
    db.queryClient.setQueryData(communityKeys.accountReadStateSnapshot(), {
      revision: 2,
      readStates: [{
        channelId: "c1", lastReadMessageId: "page-message",
        lastReadAt: "2026-09-25T00:00:02.000Z", lastReadSeq: 2,
      }],
    })
    db.queryClient.setQueryData(communityKeys.notificationSettings(), {
      raw: [
        { serverId: "s1", level: "all" },
        { channelId: "c1", level: "mentions" },
        { serverId: "s1", channelId: "c1", level: "nothing" },
      ],
      server: {},
      channel: {},
    })
    db.queryClient.setQueryData(communityKeys.folders(), {
      folders: [{ id: "f2", name: "Replacement", position: 0, servers: [] }],
    })
    db.queryClient.setQueryData(communityKeys.notificationSettings(), {
      raw: [{ channelId: "c1", level: "nothing" }],
      server: {},
      channel: {},
    })
    db.queryClient.setQueryData(communityKeys.channelMessages("empty"), {})
    db.queryClient.setQueryData(communityKeys.forumFeed("c1", "all"), {})
    db.queryClient.setQueryData(communityKeys.forumFeed("c1", "invalid"), {
      pages: [{ included: { parentMessages: [{ id: 42, channelId: "c1" }] } }],
      pageParams: [null],
    })

    expect(db.collections.folders.get("f1")).toBeUndefined()
    expect(db.collections.folders.get("f2")).toBeUndefined()
    expect(db.collections.folderItems.get("f1:s1")).toBeUndefined()
    expect(db.collections.channels.get("c1")).toBeUndefined()
    expect(db.collections.channels.get("ignored")).toBeUndefined()
    expect(db.collections.messages.get("page-message")).toBeUndefined()
    expect(db.collections.messages.get("context-message")).toBeUndefined()
    expect(db.collections.readStateClock.get("account")).toBeUndefined()
    expect([...db.collections.notificationSettings.keys()]).toEqual([])
  })

  it("never deletes or revokes from cached-success replay", async () => {
    const db = await registry()
    await db.preload()
    const server = (id: string) => ({
      id,
      name: id,
      initial: id[0]!.toUpperCase(),
      active: false,
      unread: false,
      mentions: 0,
      ownerId: "viewer",
    })
    const dm = (id: string, userId: string) => ({
      id,
      userId,
      name: userId,
      discriminator: "0001",
      avatar: userId[0]!.toUpperCase(),
      avatarVersion: 1,
      status: "offline" as const,
      preview: "",
    })
    const detail = (channelIds: string[]) => (serverDirectoryFixture({
      id: "merge-s1",
      name: "Merge",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "merge-cat",
        name: "General",
        channels: channelIds.map((id) => ({
          id,
          name: id,
          active: false,
          unread: false,
        })),
      }],
    }))

    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "servers",
      data: serverRailResponseFixture({ servers: [server("merge-s1"), server("merge-s2")] }, "viewer"),
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "server-detail",
      data: detail(["merge-c1", "merge-c2"]),
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "dms",
      data: { conversations: ([dm("merge-dm1", "peer1"), dm("merge-dm2", "peer2")]).map(row => dmListRowFixture(row, "viewer")) },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "folders",
      data: { folders: [
        { id: "merge-f1", name: "One", position: 0, servers: [] },
        { id: "merge-f2", name: "Two", position: 1, servers: [] },
      ] },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "read-state",
      data: {
        revision: 1,
        readStates: [
          { channelId: "merge-c1", lastReadMessageId: null, lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 1 },
          { channelId: "merge-c2", lastReadMessageId: null, lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 2 },
        ],
      },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "notification-settings",
      data: {
        raw: [
          { serverId: "merge-s1", level: "all" },
          { channelId: "merge-c2", level: "mentions" },
        ],
        server: {},
        channel: {},
      },
    })

    db.queryClient.setQueryData(communityKeys.servers(), {
      servers: [server("merge-s1")],
    })
    db.queryClient.setQueryData(communityKeys.server("merge-s1"), detail(["merge-c1"]))
    db.queryClient.setQueryData(communityKeys.dms(), {
      conversations: [dm("merge-dm1", "peer1")],
    })
    db.queryClient.setQueryData(communityKeys.folders(), {
      folders: [{ id: "merge-f1", name: "One", position: 0, servers: [] }],
    })
    db.queryClient.setQueryData(communityKeys.accountReadStateSnapshot(), {
      revision: 2,
      readStates: [{
        channelId: "merge-c1",
        lastReadMessageId: null,
        lastReadAt: "2026-09-26T00:00:01.000Z",
        lastReadSeq: 3,
      }],
    })
    db.queryClient.setQueryData(communityKeys.notificationSettings(), {
      raw: [{ serverId: "merge-s1", level: "nothing" }],
      server: {},
      channel: {},
    })
    void db.queryClient.invalidateQueries({
      queryKey: communityKeys.servers(),
      exact: true,
      refetchType: "none",
    })

    expect(db.collections.servers.get("merge-s2")).toBeDefined()
    expect(db.runtime.ws.get().revokedServerIds.has("merge-s2")).toBe(false)
    expect(db.collections.channels.get("merge-c2")).toBeDefined()
    expect(db.collections.channels.get("merge-dm2")).toBeDefined()
    expect(db.collections.folders.get("merge-f2")).toBeDefined()
    expect(db.collections.readStates.get("merge-c2")).toBeDefined()
    expect(db.collections.notificationSettings.get("channel:merge-c2")).toBeDefined()
  })

  it("gives destructive replacement only to live publishers and explicit events", async () => {
    const db = await registry()
    const server = (id: string) => ({
      id,
      name: id,
      initial: id[0]!.toUpperCase(),
      active: false,
      unread: false,
      mentions: 0,
      ownerId: "viewer",
    })
    const dm = (id: string, userId: string) => ({
      id,
      userId,
      name: userId,
      discriminator: "0001",
      avatar: userId[0]!.toUpperCase(),
      avatarVersion: 1,
      status: "offline" as const,
      preview: "",
    })
    const detail = (channelIds: string[]) => (serverDirectoryFixture({
      id: "live-s1",
      name: "Live",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "live-cat",
        name: "General",
        channels: channelIds.map((id) => ({
          id,
          name: id,
          active: false,
          unread: false,
        })),
      }],
    }))

    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "servers",
      data: serverRailResponseFixture({ servers: [server("live-s1"), server("live-s2")] }, "viewer"),
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "server-detail",
      data: detail(["live-c1", "live-c2"]),
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "dms",
      data: { conversations: ([dm("live-dm1", "peer1"), dm("live-dm2", "peer2")]).map(row => dmListRowFixture(row, "viewer")) },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "folders",
      data: { folders: [
        {
          id: "live-f1",
          name: "One",
          position: 0,
          servers: [{ id: "live-s1", name: "Live one", initial: "L", icon: null }],
        },
        {
          id: "live-f2",
          name: "Two",
          position: 1,
          servers: [{ id: "live-s2", name: "Live two", initial: "L", icon: null }],
        },
      ] },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "read-state",
      data: {
        revision: 1,
        readStates: [
          { channelId: "live-c1", lastReadMessageId: null, lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 1 },
          { channelId: "live-c2", lastReadMessageId: null, lastReadAt: "2026-09-26T00:00:00.000Z", lastReadSeq: 2 },
        ],
      },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "notification-settings",
      data: {
        raw: [
          { serverId: "live-s1", level: "all" },
          { channelId: "live-c2", level: "mentions" },
        ],
        server: {},
        channel: {},
      },
    })

    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "server-detail",
      data: detail(["live-c1"]),
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "dms",
      data: { conversations: ([dm("live-dm1", "peer1")]).map(row => dmListRowFixture(row, "viewer")) },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "folders",
      data: { folders: [{
        id: "live-f1",
        name: "One",
        position: 0,
        servers: [{ id: "live-s1", name: "Live one", initial: "L", icon: null }],
      }] },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "read-state",
      data: {
        revision: 2,
        readStates: [{
          channelId: "live-c1",
          lastReadMessageId: null,
          lastReadAt: "2026-09-26T00:00:01.000Z",
          lastReadSeq: 3,
        }],
      },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "notification-settings",
      data: {
        raw: [{ serverId: "live-s1", level: "nothing" }],
        server: {},
        channel: {},
      },
    })
    await publishCommunityLiveSnapshot(db.queryClient, {
      kind: "servers",
      data: serverRailResponseFixture({ servers: [server("live-s1")] }, "viewer"),
    })

    expect(db.collections.servers.get("live-s2")).toBeUndefined()
    expect(db.runtime.ws.get().revokedServerIds.has("live-s2")).toBe(true)
    expect(db.collections.channels.get("live-c2")).toBeUndefined()
    expect(db.runtime.ws.actions.isChannelAccessRevoked("live-c2", "live-s1")).toBe(true)
    expect(db.collections.channels.get("live-dm2")).toBeUndefined()
    expect(db.collections.folders.get("live-f2")).toBeUndefined()
    expect(db.collections.folderItems.get("live-f2:live-s2")).toBeUndefined()
    expect(db.collections.readStates.get("live-c2")).toBeUndefined()
    expect(db.collections.notificationSettings.get("channel:live-c2")).toBeUndefined()

    purgeCommunityServer(db, "live-s1")
    expect(db.collections.servers.get("live-s1")).toBeUndefined()
    expect(db.runtime.ws.get().revokedServerIds.has("live-s1")).toBe(true)
    db.runtime.ws.actions.grantServerAccess("live-s1")
    db.runtime.ws.actions.grantServerAccess("live-s2")
  })

  it("preserves completed server detail when the rail identity refreshes", async () => {
    const db = await registry()
    const rail = {
      id: "s1",
      name: "Server",
      initial: "S",
      active: false,
      unread: false,
      mentions: 0,
      ownerId: "viewer",
    }

    ingestServers(db, serverRailResponseFixture({ servers: [rail] }, db.accountId))
    expect(db.queryClient.getQueryData(communityKeys.server("s1"))).toBeUndefined()
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [],
    }))
    expect(db.queryClient.getQueryData(communityKeys.server("s1"))).toMatchObject({ serverId: "s1" })
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer",
      categories: [{
        id: "cat1", name: "General",
        channels: [{ id: "c1", name: "chat", active: false, unread: false }],
      }],
    }))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer",
      categories: [{
        id: "cat1", name: "General",
        channels: [{ id: "c1", name: "renamed", active: false, unread: false }],
      }],
    }))
    ingestServers(db, serverRailResponseFixture({ servers: [rail] }, db.accountId))
    expect(db.queryClient.getQueryData(communityKeys.server("s1"))).toMatchObject({ serverId: "s1" })
    expect(getCommunityDbRegistry(db.queryClient)).toBe(db)

    const originalGetQueryData = db.queryClient.getQueryData.bind(db.queryClient)
    const collectionKey = communityKeys.communityDbCollection(db.scopeId, "servers")
    const getQueryData = vi.spyOn(db.queryClient, "getQueryData").mockImplementation((key) => (
      JSON.stringify(key) === JSON.stringify(collectionKey)
        ? undefined
        : originalGetQueryData(key)
    ))
    ingestServers(db, serverRailResponseFixture({ servers: [rail] }, db.accountId))
    getQueryData.mockRestore()
  })

  it("normalizes server, tree, and DM relationships into canonical identities", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({
      servers: [{
        id: "s1",
        name: "Alook",
        discriminator: "0001",
        description: "",
        ownerId: "viewer",
        initial: "A",
        active: false,
        unread: false,
        mentions: 0,
        isOwner: true,
      }],
    }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Alook",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [{
          id: "c1",
          name: "chat",
          active: false,
          unread: false,
          type: "text",
        }],
      }],
    }))
    ingestDms(db, {
      conversations: ([{
        id: "dm1",
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 1,
        status: "offline",
        preview: "hello",
        unread: true,
        lastUnreadSeq: 7,
      }]).map(row => dmListRowFixture(row, db.accountId!)),
    })

    expect(db.collections.servers.get("s1")).toMatchObject({ ownerId: "viewer" })
    expect(db.collections.serverMemberships.get("s1:viewer")).toMatchObject({ viewer: true })
    expect(db.collections.categories.get("cat1")).toMatchObject({ serverId: "s1" })
    expect(db.collections.channels.get("c1")).toMatchObject({ serverId: "s1", categoryId: "cat1" })
    expect(db.collections.channelMemberships.get("c1:viewer:access")).toBeUndefined()
    await publishCommunityChannelMetadata(db.queryClient, { metadata: CommunityChannelResourceSchema.strip().parse(db.collections.channels.get("c1")), proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) } })
    expect(db.collections.channelMemberships.get("c1:viewer:access")).toMatchObject({ relation: "access", source: "explicit" })
    expect(db.collections.channels.get("dm1")).toMatchObject({ type: "dm", serverId: null })
    expect(db.collections.channelMemberships.get("dm1:viewer:access")).toBeDefined()
    expect(db.collections.channelMemberships.get("dm1:peer:access")).toBeDefined()
    expect(db.collections.profiles.get("peer")).toMatchObject({ name: "Peer" })
  })

  it("keeps read-state replacement monotonic", async () => {
    const db = await registry()
    ingestReadStateSnapshot(db, {
      revision: 4,
      readStates: [{
        channelId: "c1",
        lastReadMessageId: "m4",
        lastReadAt: "2026-09-25T00:00:00.000Z",
        lastReadSeq: 4,
      }],
    })
    ingestReadStateSnapshot(db, {
      revision: 3,
      readStates: [],
    })
    ingestReadStateSnapshot(db, {
      revision: 4,
      readStates: [],
    })
    expect(db.collections.readStateClock.get("account")?.revision).toBe(4)
    expect(db.collections.readStates.get("c1")?.lastReadSeq).toBe(4)
    ingestReadStateSnapshot(db, {
      revision: 5,
      readStates: [],
    })
    expect(db.collections.readStateClock.get("account")?.revision).toBe(5)
    expect(db.collections.readStates.get("c1")).toBeUndefined()
  })

  it("orders an entry pointer and full account snapshots by server revision while permitting deletion rollback", async () => {
    const db = await registry()
    const point = (seq: number) => ({ channelId: "c1", lastReadMessageId: seq ? `m${seq}` : null, lastReadAt: seq ? `at${seq}` : null, lastReadSeq: seq })
    const publish = async (seq: number, revision: number) => await publishCommunityConversationReadState(db.queryClient, point(seq), revision, { token: captureCommunityLiveSnapshotToken(db.queryClient) })
    expect(await publish(10, 5)).toBe("published")
    expect(db.collections.readStateClock.get("account")).toBeUndefined()
    ingestReadStateSnapshot(db, { revision: 4, readStates: [{ ...point(20), lastReadAt: "at20" }] })
    expect(db.collections.readStateClock.get("account")?.revision).toBe(4)
    expect(db.collections.readStates.get("c1")).toMatchObject({ lastReadSeq: 10, observedRevision: 5 })
    ingestReadStateSnapshot(db, { revision: 6, readStates: [{ ...point(8), lastReadAt: "at8" }] })
    expect(db.collections.readStates.get("c1")).toMatchObject({ lastReadSeq: 8, observedRevision: 6 })
    expect(await publish(10, 5)).toBe("superseded")
    expect(await publish(0, 7)).toBe("published")
    ingestReadStateSnapshot(db, { revision: 6, readStates: [] })
    expect(db.collections.readStates.get("c1")).toMatchObject({ lastReadMessageId: null, lastReadSeq: 0, observedRevision: 7 })
    ingestReadStateSnapshot(db, { revision: 8, readStates: [] })
    expect(db.collections.readStates.get("c1")).toBeUndefined()
    expect(await publish(20, 7)).toBe("superseded")
    expect(db.collections.readStates.get("c1")).toBeUndefined()
  })

  it.each([{ label: "missing", loaded: false, cold: false }, { label: "cold", loaded: false, cold: true }, { label: "loaded", loaded: true, cold: false }])("keeps confirmed reads after a late valid attention snapshot with a $label scope", async ({ loaded, cold }) => {
    const db = await registry(!cold)
    const at = "2026-10-08T00:00:00.000Z"
    const snapshot = forumAttentionSnapshot()
    if (loaded) ingestAttentionSnapshot(db, snapshot)
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    const optimistic = clearAttentionScopeOptimistically(db, "post", 4)
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId: "post", lastReadMessageId: "m4", lastReadAt: at, lastReadSeq: 4 }] })
    await commitAttentionOptimisticSnapshot(db, optimistic)
    expect(db.queryClient.getQueryData<Array<{ channelId: string; lastReadSeq: number }>>(communityKeys.communityDbCollection(db.scopeId, "readStates"))?.find((row) => row.channelId === "post")?.lastReadSeq).toBe(4)
    expect(await publishAccountAttentionSnapshot(db.queryClient, { snapshot, proof: { token, signal: undefined } })).toBe("published")
    if (cold) await db.preload()
    expect(db.collections.channels.get("post")).toMatchObject({ parentChannelId: "forum", parentMessageId: "opener" })
    expect(db.collections.readStates.get("post")?.lastReadSeq).toBe(4)
    expect(db.collections.attentionScopes.get("post")).toBeUndefined()
    expect(db.collections.attentionItems.get("reply:m4")).toBeUndefined()
  })

  it.each([false, true])("projects already ingested attention when canonical read confirmation arrives without an intent (cold: %s)", async (cold) => {
    const db = await registry(!cold)
    ingestAttentionSnapshot(db, forumAttentionSnapshot())
    expect(db.queryClient.getQueryData<Array<{ scopeId: string }>>(communityKeys.communityDbCollection(db.scopeId, "attentionScopes"))?.some((scope) => scope.scopeId === "post")).toBe(true)
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId: "post", lastReadMessageId: "m4", lastReadAt: "2026-10-08T00:00:00.000Z", lastReadSeq: 4 }] })
    expect(db.queryClient.getQueryData<Array<{ scopeId: string }>>(communityKeys.communityDbCollection(db.scopeId, "attentionScopes"))?.some((scope) => scope.scopeId === "post")).toBe(false)
    if (cold) await db.preload()
    expect(db.collections.attentionItems.get("reply:m4")).toBeUndefined()
    ingestAttentionSnapshot(db, forumAttentionSnapshot(5))
    expect(db.collections.attentionScopes.get("post")).toMatchObject({ ordinaryUnread: true, lastUnreadSeq: 5, attentionCount: 1 })
    expect(db.collections.attentionItems.get("reply:m5")).toBeDefined()
  })

  it("keeps a new valid reply and ordinary unread beyond the confirmed waterline", async () => {
    const db = await registry()
    const at = "2026-10-08T00:00:00.000Z"
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId: "post", lastReadMessageId: "m4", lastReadAt: at, lastReadSeq: 4 }] })
    const newer = forumAttentionSnapshot(5)
    const older = forumAttentionSnapshot(4)
    const snapshot = AccountAttentionSnapshotSchema.parse({
      ...newer, resources: resourceBundleFixture({ ...newer.resources, messages: [...newer.resources.messages, ...older.resources.messages.filter(message => message.id === "m4")] }), scopes: newer.scopes.map((scope) => ({ ...scope, attentionCount: 2 })),
      items: [...older.items, ...newer.items],
      included: { ...newer.included, messages: [...newer.included.messages, ...older.included.messages.filter((message) => message.id === "m4")] },
    })
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    await publishAccountAttentionSnapshot(db.queryClient, { snapshot, proof: { token, signal: undefined } })
    expect(db.collections.attentionScopes.get("post")).toMatchObject({ ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: 5, attentionCount: 1 })
    expect(db.collections.attentionItems.get("reply:m4")).toBeUndefined()
    expect(db.collections.attentionItems.get("reply:m5")).toBeDefined()
  })

  it.each(["forum", "post"])("applies the %s read floor only to its exact forum or child domain", async (channelId) => {
    const db = await registry()
    const base = forumAttentionSnapshot()
    const at = base.included.messages[0]!.createdAt
    const snapshot = AccountAttentionSnapshotSchema.parse({
      ...base,
      scopes: [...base.scopes, { scopeId: "forum", channelId: "forum", serverId: "s1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 1, lastAttentionSeq: null, attentionCount: 0 }],
      items: [...base.items, { id: "forum_post:post", kind: "forum_post", sourceId: "post", scopeId: "forum", messageId: "opener", actorUserId: null, childChannelId: "post", openerSeq: 1, readTarget: { channelId: "forum", seq: 1 }, createdAt: at }],
    })
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId, lastReadMessageId: channelId === "forum" ? "opener" : "m4", lastReadAt: at, lastReadSeq: channelId === "forum" ? 1 : 4 }] })
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    await publishAccountAttentionSnapshot(db.queryClient, { snapshot, proof: { token, signal: undefined } })
    const remaining = channelId === "forum" ? "post" : "forum"
    expect(db.collections.attentionScopes.get(channelId)).toBeUndefined()
    expect(db.collections.attentionScopes.get(remaining)?.ordinaryUnread).toBe(true)
    expect(db.collections.attentionItems.get(channelId === "forum" ? "forum_post:post" : "reply:m4")).toBeUndefined()
    expect(db.collections.attentionItems.get(channelId === "forum" ? "reply:m4" : "forum_post:post")).toBeDefined()
  })

  it("retains valid friend requests when confirmed messages disappear", async () => {
    const db = await registry()
    const base = forumAttentionSnapshot()
    const at = base.included.messages[0]!.createdAt
    const snapshot = AccountAttentionSnapshotSchema.parse({
      ...base, resources: resourceBundleFixture({ ...base.resources, profiles: [...base.resources.profiles, { id: "requester", name: "Requester", discriminator: "0003", avatar: null, avatarVersion: 0 }] }),
      items: [...base.items, { id: "friend_request:request", kind: "friend_request", sourceId: "request", actorUserId: "requester", createdAt: at }],
      included: { ...base.included, profiles: [...base.included.profiles, { userId: "requester", name: "Requester", discriminator: "0003", avatar: "R", avatarVersion: 0 }] },
    })
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId: "post", lastReadMessageId: "m4", lastReadAt: at, lastReadSeq: 4 }] })
    await publishAccountAttentionSnapshot(db.queryClient, { snapshot, proof: { token: captureCommunityLiveSnapshotToken(db.queryClient), signal: undefined } })
    expect(db.collections.attentionScopes.get("post")).toBeUndefined()
    expect(db.collections.attentionItems.get("reply:m4")).toBeUndefined()
    expect(db.collections.attentionItems.get("friend_request:request")).toBeDefined()
    expect(db.collections.friendships.get("request")).toMatchObject({ kind: "incoming", userId: "requester" })
  })

  it("keeps an item with an unloaded message when another scope rebases confirmed attention", async () => {
    const db = await registry()
    const snapshot = forumAttentionSnapshot()
    ingestAttentionSnapshot(db, snapshot)
    const key = communityKeys.communityDbCollection(db.scopeId, "messages")
    await writeCommunityCollectionRows(db, "messages", db.queryClient.getQueryData<Array<{ id: string }>>(key)!.filter(row => row.id !== "m4"), row => row.id)
    expect(db.collections.messages.get("m4")).toBeUndefined()
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId: "post", lastReadMessageId: "m4", lastReadAt: snapshot.included.messages[0]!.createdAt, lastReadSeq: 4 }] })
    const optimistic = clearAttentionScopeOptimistically(db, "other", 0)
    expect(db.collections.attentionItems.get("reply:m4")).toBeDefined()
    expect(db.collections.attentionScopes.get("post")).toMatchObject({ ordinaryUnread: false, attentionCount: 1 })
    await commitAttentionOptimisticSnapshot(db, optimistic)
    expect(db.collections.attentionItems.get("reply:m4")).toBeDefined()
  })

  it("lets one authoritative snapshot replace the complete prior attention truth", async () => {
    const db = await registry()
    const scope = {
      scopeId: "c1",
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 4,
      lastAttentionSeq: 4,
      attentionCount: 1,
    }
    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [scope],
      items: [],
      limit: 100,
      truncated: false,
    })
    const token = captureCommunityLiveSnapshotToken(db.queryClient)

    expect(await publishAccountAttentionSnapshot(db.queryClient, {
      snapshot: { resources: resourceBundleFixture(), scopes: [], items: [], limit: 100, truncated: false, included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } },
      proof: { token, signal: undefined },
    })).toBe("published")
    expect(db.collections.attentionScopes.get("c1")).toBeUndefined()
  })

  it("retains passiveUnread until read state or Mark all read advances through lastUnreadSeq", async () => {
    const db = await registry()
    const at = "2026-10-08T00:00:00.000Z"
    ingestAttentionSnapshot(db, {
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
      resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [
        { scopeId: "c_muted", channelId: "c_muted", serverId: "s1", parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 5, lastAttentionSeq: null, attentionCount: 0 },
        { scopeId: "dm_muted", channelId: "dm_muted", serverId: null, parentChannelId: null, ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 3, lastAttentionSeq: null, attentionCount: 0 },
      ],
      items: [],
      limit: 100,
      truncated: false,
    })
    expect(db.collections.attentionScopes.get("c_muted")).toMatchObject({ ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 5 })

    // Partial read (seq 2 < 5) retains passiveUnread.
    ingestReadStateSnapshot(db, { revision: 1, readStates: [{ channelId: "c_muted", lastReadMessageId: "m2", lastReadAt: at, lastReadSeq: 2 }] })
    await Promise.resolve()
    expect(db.collections.attentionScopes.get("c_muted")).toMatchObject({ ordinaryUnread: false, passiveUnread: true, lastUnreadSeq: 5 })

    // Confirmed read (seq 5 >= 5) clears passiveUnread scope completely.
    ingestReadStateSnapshot(db, { revision: 2, readStates: [{ channelId: "c_muted", lastReadMessageId: "m5", lastReadAt: at, lastReadSeq: 5 }] })
    await Promise.resolve()
    expect(db.collections.attentionScopes.get("c_muted")).toBeUndefined()

    // Optimistic Mark all read clears remaining passiveUnread scopes immediately.
    const markAll = clearAttentionOptimistically(db)
    expect(db.collections.attentionScopes.get("dm_muted")).toBeUndefined()
    await commitAttentionOptimisticSnapshot(db, markAll)
    expect(db.collections.attentionScopes.get("dm_muted")).toBeUndefined()
  })

  it("hydrates new DMs while preserving richer existing channel state", async () => {
    const db = await registry()
    ingestDms(db, { conversations: ([{
      id: "existing",
      userId: "peer-existing",
      name: "Existing",
      discriminator: "0002",
      avatar: "E",
      avatarVersion: 1,
      status: "offline",
      preview: "keep preview",
      activityAt: "2026-09-27T00:00:01.000Z",
      unread: false,
    }]).map(row => dmListRowFixture(row, db.accountId!)) })
    const existing = db.collections.channels.get("existing")!
    const patched = { ...existing, position: 7, muted: true }
    await writeCommunityCollectionRows(db, "channels", [patched], row => row.id)

    ingestAttentionSnapshot(db, { resources: fullResourceBundleFixture("viewer", [], [
      { ...CommunityChannelResourceSchema.strip().parse(existing), position: 7, lastMessageAt: "2026-09-28T00:00:07.000Z" },
      channelResourceFixture({ id: "new", type: "dm", serverId: null, name: null, position: 1, lastMessageAt: "2026-09-28T00:00:08.000Z" }),
    ], [], [{ id: "peer-existing", name: "Existing", discriminator: "0002", avatar: null, avatarVersion: 2 },
      { id: "peer-new", name: "New", discriminator: "0003", avatar: null, avatarVersion: 1 }]),
      scopes: [],
      items: [],
      limit: 100,
      truncated: false,
      included: {
        servers: [],
        channels: [],
        dms: [{
          id: "existing",
          userId: "peer-existing",
          name: "Existing",
          discriminator: "0002",
          avatar: "E",
          avatarVersion: 2,
          lastMessageAt: "2026-09-28T00:00:07.000Z",
          lastUnreadSeq: 7,
        }, {
          id: "new",
          userId: "peer-new",
          name: "New",
          discriminator: "0003",
          avatar: "N",
          avatarVersion: 1,
          lastMessageAt: "2026-09-28T00:00:08.000Z",
          lastUnreadSeq: 8,
        }],
        profiles: [{
          userId: "peer-existing",
          name: "Existing",
          discriminator: "0002",
          avatar: "E",
          avatarVersion: 2,
        }, {
          userId: "peer-new",
          name: "New",
          discriminator: "0003",
          avatar: "N",
          avatarVersion: 1,
        }],
        messages: [],
      },
    })

    await vi.waitFor(() => {
      expect(db.collections.channels.get("existing")).toMatchObject({
        position: 7,
        muted: true,
        preview: "keep preview",
        lastMessageAt: "2026-09-28T00:00:07.000Z",
      })
      expect(db.collections.channels.get("new")).toMatchObject({
        position: 1,
        muted: false,
        lastMessageAt: "2026-09-28T00:00:08.000Z",
      })
    })
    expect(db.collections.channels.get("new")?.preview).toBeUndefined()
  })

  it("updates every affected scope when attention items are removed", async () => {
    const db = await registry()
    const scope = (
      scopeId: string,
      ordinaryUnread: boolean,
      attentionCount: number,
    ) => ({
      scopeId,
      channelId: scopeId,
      serverId: "s1",
      parentChannelId: null,
      ordinaryUnread,
      lastUnreadSeq: 9,
      lastAttentionSeq: 9,
      attentionCount,
    })
    const attentionItem = (scopeId: string, sourceId: string, kind: "mention" | "reply") => ({
      id: `${kind}:${sourceId}`,
      kind,
      sourceId,
      scopeId,
      messageId: `message:${sourceId}`,
      actorUserId: "actor",
      createdAt: "2026-09-28T00:00:09.000Z",
    })
    const snapshot = { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(),
      scopes: [
        scope("multiple", false, 2),
        scope("attention-only", false, 1),
        scope("ordinary", true, 1),
      ],
      items: [
        attentionItem("multiple", "remove", "mention"),
        attentionItem("multiple", "keep", "reply"),
        attentionItem("attention-only", "final", "mention"),
        attentionItem("ordinary", "ordinary-final", "reply"),
      ],
      limit: 100,
      truncated: false,
    }
    ingestAttentionSnapshot(db, snapshot)

    removeAttentionItemsOptimistically(
      db,
      (entry) => entry.sourceId !== "keep",
    )
    const token = captureCommunityLiveSnapshotToken(db.queryClient)
    expect(await publishAccountAttentionSnapshot(db.queryClient, {
      snapshot,
      proof: { token, signal: undefined },
    })).toBe("published")

    await vi.waitFor(() => {
      expect(db.collections.attentionScopes.get("multiple")).toMatchObject({
        attentionCount: 1,
        lastAttentionSeq: 9,
      })
      expect(db.collections.attentionItems.get("reply:keep")).toBeDefined()
      expect(db.collections.attentionScopes.get("attention-only")).toBeUndefined()
      expect(db.collections.attentionScopes.get("ordinary")).toMatchObject({
        ordinaryUnread: true,
        attentionCount: 0,
        lastAttentionSeq: null,
      })
    })
  })

  it("does not roll back an optimistic clear started before or during a snapshot GET", async () => {
    const db = await registry()
    const scope = {
      scopeId: "c1",
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 4,
      lastAttentionSeq: 4,
      attentionCount: 1,
    }
    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }), scopes: [scope], items: [], limit: 100, truncated: false })

    const before = clearAttentionOptimistically(db)
    const beforeToken = captureCommunityLiveSnapshotToken(db.queryClient)
    await publishAccountAttentionSnapshot(db.queryClient, {
      snapshot: { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(), scopes: [scope], items: [], limit: 100, truncated: false },
      proof: { token: beforeToken, signal: undefined },
    })
    expect(db.collections.attentionScopes.get("c1")).toBeUndefined()
    commitAttentionOptimisticSnapshot(db, before)

    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }), scopes: [scope], items: [], limit: 100, truncated: false })
    const duringToken = captureCommunityLiveSnapshotToken(db.queryClient)
    const during = clearAttentionOptimistically(db)
    await publishAccountAttentionSnapshot(db.queryClient, {
      snapshot: { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(), scopes: [scope], items: [], limit: 100, truncated: false },
      proof: { token: duringToken, signal: undefined },
    })
    expect(db.collections.attentionScopes.get("c1")).toBeUndefined()
    commitAttentionOptimisticSnapshot(db, during)
  })

  it("keeps a higher-seq scope and item through a target-seq attention reconcile", async () => {
    const db = await registry()
    ingestMessages(db, "c1", messageSeedFixture("c1", [
      {
        id: "m4",
        type: "chat",
        authorId: "u2",
        seq: 4,
        createdAt: "2026-09-27T01:00:00.000Z",
      },
      {
        id: "m5",
        type: "chat",
        authorId: "u2",
        seq: 5,
        createdAt: "2026-09-27T01:01:00.000Z",
      },
    ]))
    const oldItem = {
      id: "mention:old",
      kind: "mention" as const,
      sourceId: "old",
      scopeId: "c1",
      messageId: "m4",
      actorUserId: "u2",
      createdAt: "2026-09-27T01:00:00.000Z",
    }
    const newItem = {
      id: "mention:new",
      kind: "mention" as const,
      sourceId: "new",
      scopeId: "c1",
      messageId: "m5",
      actorUserId: "u2",
      createdAt: "2026-09-27T01:01:00.000Z",
    }
    const oldScope = {
      scopeId: "c1",
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 4,
      lastAttentionSeq: 4,
      attentionCount: 1,
    }
    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [{
        ...oldScope,
        lastUnreadSeq: 5,
        lastAttentionSeq: 5,
        attentionCount: 2,
      }],
      items: [newItem, oldItem],
      limit: 100,
      truncated: false,
    })
    expect(db.collections.messages.get("m5")?.seq).toBe(5)
    expect(db.collections.attentionScopes.get("c1")?.lastUnreadSeq).toBe(5)
    const optimistic = clearAttentionScopeOptimistically(db, "c1", 4)
    expect(db.collections.attentionScopes.get("c1")).toMatchObject({
      lastUnreadSeq: 5,
      lastAttentionSeq: 5,
      attentionCount: 1,
    })
    expect(db.collections.attentionItems.get(oldItem.id)).toBeUndefined()
    expect(db.collections.attentionItems.get(newItem.id)).toMatchObject(newItem)

    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [{
        ...oldScope,
        lastUnreadSeq: 5,
        lastAttentionSeq: 5,
        attentionCount: 2,
      }],
      items: [newItem, oldItem],
      limit: 100,
      truncated: false,
    })
    commitAttentionOptimisticSnapshot(db, optimistic)

    expect(db.collections.attentionScopes.get("c1")).toMatchObject({
      lastUnreadSeq: 5,
      lastAttentionSeq: 5,
      attentionCount: 1,
    })
    expect(db.collections.attentionItems.get(oldItem.id)).toBeUndefined()
    expect(db.collections.attentionItems.get(newItem.id)).toMatchObject(newItem)
  })

  it.each(["success", "failure"] as const)(
    "uses the exact aggregate baseline for a truncated target-seq %s",
    async (terminal) => {
      const db = await registry()
      ingestMessages(db, "c1", messageSeedFixture("c1", [{
        id: "m4",
        type: "chat",
        authorId: "u2",
        seq: 4,
        createdAt: "2026-09-27T01:00:00.000Z",
      }, {
        id: "m5",
        type: "chat",
        authorId: "u2",
        seq: 5,
        createdAt: "2026-09-27T01:01:00.000Z",
      }, {
        id: "m6",
        type: "chat",
        authorId: "u2",
        seq: 6,
        createdAt: "2026-09-27T01:02:00.000Z",
      }]))
      const newItem = {
        id: "mention:new",
        kind: "mention" as const,
        sourceId: "new",
        scopeId: "c1",
        messageId: "m5",
        actorUserId: "u2",
        createdAt: "2026-09-27T01:01:00.000Z",
      }
      const truncatedSnapshot = { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(),
        scopes: [{
          scopeId: "c1",
          channelId: "c1",
          serverId: "s1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 5,
          lastAttentionSeq: 5,
          attentionCount: 151,
        }],
        items: [newItem],
        limit: 100,
        truncated: true,
      }
      ingestAttentionSnapshot(db, truncatedSnapshot)

      const optimistic = clearAttentionScopeOptimistically(db, "c1", 4)
      expect(optimistic.clearedAttentionCount).toBe(150)
      expect(db.collections.attentionScopes.get("c1")).toMatchObject({
        lastUnreadSeq: 5,
        lastAttentionSeq: 5,
        attentionCount: 1,
      })
      expect(db.collections.attentionItems.get(newItem.id)).toMatchObject(newItem)
      if (terminal === "success") {
        ingestAttentionSnapshot(db, truncatedSnapshot)
        commitAttentionOptimisticSnapshot(db, optimistic)
        expect(db.collections.attentionScopes.get("c1")?.attentionCount).toBe(1)
      } else {
        const newerSnapshot = { resources: resourceBundleFixture(),
          scopes: [{
            ...truncatedSnapshot.scopes[0]!,
            lastUnreadSeq: 6,
            lastAttentionSeq: 6,
            attentionCount: 2,
          }],
          items: [newItem, {
            id: "mention:m6",
            kind: "mention" as const,
            sourceId: "m6",
            scopeId: "c1",
            messageId: "m6",
            actorUserId: "u2",
            createdAt: "2026-09-27T01:02:00.000Z",
          }],
          limit: 100,
          truncated: true,
          included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
        }
        const reconcileToken = captureCommunityLiveSnapshotToken(db.queryClient)
        await publishAccountAttentionSnapshot(db.queryClient, {
          snapshot: newerSnapshot,
          proof: { token: reconcileToken },
        })
        expect(restoreAttentionOptimisticSnapshot(db, optimistic)).toBe(true)
        ingestAttentionSnapshot(db, newerSnapshot)
        expect(db.collections.attentionScopes.get("c1")?.attentionCount).toBe(2)
        expect(db.collections.attentionItems.get("mention:m6")).toMatchObject({
          messageId: "m6",
        })
      }
      expect(db.collections.attentionItems.get(newItem.id)).toMatchObject(newItem)
    },
  )

  it("retires a completed attention transaction before a simultaneous canonical rebase", async () => {
    const db = await registry()
    const snapshot = { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(),
      scopes: ["c1", "c2"].map((scopeId) => ({ scopeId, channelId: scopeId, serverId: "s1", parentChannelId: null, ordinaryUnread: true, lastUnreadSeq: 5, lastAttentionSeq: null, attentionCount: 0 })),
      items: [], limit: 100, truncated: false,
    }
    ingestAttentionSnapshot(db, snapshot)
    const nativeCreate = db.dbClient.createTransaction.bind(db.dbClient)
    const transactions: Array<ReturnType<typeof nativeCreate>> = []
    vi.spyOn(db.dbClient, "createTransaction").mockImplementation((options) => {
      const transaction = nativeCreate(options)
      transactions.push(transaction)
      return transaction
    })
    const first = clearAttentionScopeOptimistically(db, "c1", 5)
    const second = clearAttentionScopeOptimistically(db, "c2", 5)
    const transaction = transactions.at(-2)!
    const nativeSetState = transaction.setState.bind(transaction)
    let rebased = false
    vi.spyOn(transaction, "setState").mockImplementation((state) => {
      nativeSetState(state)
      if (state === "completed" && !rebased) {
        rebased = true
        ingestAttentionSnapshot(db, { resources: resourceBundleFixture({ viewerId: db.accountId! }), ...snapshot, scopes: [] })
      }
    })
    await expect(Promise.all([commitAttentionOptimisticSnapshot(db, first), commitAttentionOptimisticSnapshot(db, second)])).resolves.toEqual([true, true])
    expect(rebased).toBe(true)
    expect(db.collections.attentionScopes.size).toBe(0)
    expect(db.collections.attentionItems.size).toBe(0)
  })

  it.each(["older-first", "newer-first", "rollback-older", "rollback-both"] as const)(
    "does not double-subtract nested scope fences when %s settles",
    async (settledFirst) => {
      const db = await registry()
      ingestMessages(db, "c1", messageSeedFixture("c1", [{
        id: "m4",
        type: "chat",
        authorId: "u2",
        seq: 4,
      }, {
        id: "m5",
        type: "chat",
        authorId: "u2",
        seq: 5,
      }]))
      const items = [4, 5].map((seq) => ({
        id: `mention:${seq}`,
        kind: "mention" as const,
        sourceId: String(seq),
        scopeId: "c1",
        messageId: `m${seq}`,
        actorUserId: "u2",
        createdAt: `2026-09-27T01:0${seq}:00.000Z`,
      }))
      const snapshot = { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(),
        scopes: [{
          scopeId: "c1",
          channelId: "c1",
          serverId: "s1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 5,
          lastAttentionSeq: 5,
          attentionCount: 2,
        }],
        items,
        limit: 100,
        truncated: false,
      }
      ingestAttentionSnapshot(db, snapshot)
      const older = clearAttentionScopeOptimistically(db, "c1", 4)
      const newer = clearAttentionScopeOptimistically(db, "c1", 5)

      ingestAttentionSnapshot(db, snapshot)
      expect(db.collections.attentionScopes.get("c1")).toBeUndefined()
      if (settledFirst === "older-first") {
        commitAttentionOptimisticSnapshot(db, older)
        expect(restoreAttentionOptimisticSnapshot(db, newer)).toBe(true)
        expect(db.collections.attentionScopes.get("c1")?.attentionCount).toBe(1)
        expect(db.collections.attentionItems.get("mention:4")).toBeUndefined()
        expect(db.collections.attentionItems.get("mention:5")).toBeDefined()
      } else if (settledFirst === "newer-first") {
        commitAttentionOptimisticSnapshot(db, newer)
        expect(restoreAttentionOptimisticSnapshot(db, older)).toBe(false)
        expect(db.collections.attentionScopes.get("c1")).toBeUndefined()
      } else {
        expect(restoreAttentionOptimisticSnapshot(db, older)).toBe(false)
        ingestAttentionSnapshot(db, snapshot)
        expect(db.collections.attentionScopes.get("c1")).toBeUndefined()
        if (settledFirst === "rollback-older") {
          commitAttentionOptimisticSnapshot(db, newer)
        } else {
          expect(restoreAttentionOptimisticSnapshot(db, newer)).toBe(true)
          expect(db.collections.attentionScopes.get("c1")?.attentionCount).toBe(2)
          expect(db.collections.attentionItems.get("mention:4")).toBeDefined()
          expect(db.collections.attentionItems.get("mention:5")).toBeDefined()
          ingestAttentionSnapshot(db, snapshot)
          expect(db.collections.attentionScopes.get("c1")?.attentionCount).toBe(2)
        }
      }
    },
  )

  it("merges a committed fence into the newest of multiple successors", async () => {
    const db = await registry()
    ingestMessages(db, "c1", [4, 5, 6].map((seq) => messageResourceFixture({ id: `m${seq}`, channelId: "c1", authorId: "u2", seq, content: "Body" })))
    const items = [4, 5, 6].map((seq) => ({
      id: `mention:${seq}`,
      kind: "mention" as const,
      sourceId: String(seq),
      scopeId: "c1",
      messageId: `m${seq}`,
      actorUserId: "u2",
      createdAt: `2026-09-27T01:0${seq}:00.000Z`,
    }))
    const reconcileToken = captureCommunityLiveSnapshotToken(db.queryClient)
    await publishAccountAttentionSnapshot(db.queryClient, { snapshot: { resources: resourceBundleFixture(),
      scopes: [{
        scopeId: "c1",
        channelId: "c1",
        serverId: "s1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 6,
        lastAttentionSeq: 6,
        attentionCount: 3,
      }],
      items,
      limit: 100,
      truncated: false,
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
    }, proof: { token: reconcileToken } })
    const oldest = clearAttentionScopeOptimistically(db, "c1", 4)
    const middle = clearAttentionScopeOptimistically(db, "c1", 5)
    const newest = clearAttentionScopeOptimistically(db, "c1", 6)

    commitAttentionOptimisticSnapshot(db, oldest)
    commitAttentionOptimisticSnapshot(db, middle)
    expect(restoreAttentionOptimisticSnapshot(db, newest)).toBe(true)
    expect(db.collections.attentionScopes.get("c1")?.attentionCount).toBe(1)
    expect(db.collections.attentionItems.get("mention:6")).toBeDefined()
  })

  it("preserves a higher-seq authoritative scope and item when an older optimistic read fails", async () => {
    const db = await registry()
    ingestMessages(db, "c1", messageSeedFixture("c1", [{
      id: "m5",
      type: "chat",
      authorId: "u2",
      seq: 5,
      createdAt: "2026-09-27T01:01:00.000Z",
    }]))
    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [{
        scopeId: "c1",
        channelId: "c1",
        serverId: "s1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: 4,
        attentionCount: 1,
      }],
      items: [{
        id: "mention:old",
        kind: "mention",
        sourceId: "old",
        scopeId: "c1",
        messageId: "m4",
        actorUserId: "u2",
        createdAt: "2026-09-27T01:00:00.000Z",
      }],
      limit: 100,
      truncated: false,
    })
    const optimistic = clearAttentionScopeOptimistically(db, "c1", 4)
    const newerSnapshot = { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture(),
      scopes: [{
        scopeId: "c1",
        channelId: "c1",
        serverId: "s1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 5,
        lastAttentionSeq: 5,
        attentionCount: 1,
      }],
      items: [{
        id: "mention:m5",
        kind: "mention",
        sourceId: "m5",
        scopeId: "c1",
        messageId: "m5",
        actorUserId: "u2",
        createdAt: "2026-09-27T01:01:00.000Z",
      }],
      limit: 100,
      truncated: false,
    }
    ingestAttentionSnapshot(db, newerSnapshot)

    expect(restoreAttentionOptimisticSnapshot(db, optimistic)).toBe(true)
    ingestAttentionSnapshot(db, newerSnapshot)
    expect(db.collections.attentionScopes.get("c1")).toMatchObject({
      lastUnreadSeq: 5,
      lastAttentionSeq: 5,
      attentionCount: 1,
    })
    expect(db.collections.attentionItems.get("mention:m5")).toMatchObject({
      messageId: "m5",
    })
    expect(db.collections.attentionItems.get("mention:old")).toBeUndefined()
  })

  it("publishes complete Forum member facts into their separate canonical domains", async () => {
    const db = await registry()
    const value = forumConversationEntryFixture()
    const profile = { id: "peer", name: "Peer", discriminator: "0042", avatar: null, avatarVersion: 1 }
    const page = normalizeThreadResources("c1", { ...value.forumFeed, included: { ...value.forumFeed!.included,
      members: [{ channelId: "t1", userId: "peer", relation: "notify", source: "spoke", isCreator: false, role: "member", memberId: "member-peer" }], profiles: [profile] } })
    await publishCommunityForumFeed(db.queryClient, "c1", page, { token: captureCommunityLiveSnapshotToken(db.queryClient, "c1") })
    expect(db.collections.channelMemberships.get("t1:peer:notify")).toMatchObject({ id: "t1:peer:notify", channelId: "t1", userId: "peer", relation: "notify", source: "spoke" })
    expect(db.collections.channelMemberships.get("t1:peer:notify")).not.toHaveProperty("role")
    expect(db.collections.serverMemberships.get("s1:peer")).toMatchObject({ serverId: "s1", userId: "peer", memberId: "member-peer", role: "member" })
    expect(db.collections.profiles.get("peer")).toMatchObject(profile)
  })

  it.each(["forum-empty", "forum-messages", "members"].flatMap(surface => ["missing-avatar", "later-invalid"].map(invalid => ({ surface, invalid }))))(
    "rejects raw full profile $invalid atomically through $surface", async ({ surface, invalid }) => {
      const db = await registry()
      const profile = { id: "peer", name: "Original Name", discriminator: "0042", avatar: null, avatarVersion: 7 }
      const channel = channelResourceFixture({ id: "c1", type: "forum" })
      const child = channelResourceFixture({ id: "t1", type: "thread", parentChannelId: channel.id, parentMessageId: "m1" })
      await publishCommunityResourceBundle(db.queryClient, fullResourceBundleFixture("viewer", [serverResourceFixture()], [channel, child], [], [profile]), { token: captureCommunityLiveSnapshotToken(db.queryClient, channel.id) })
      const collections = ["profiles", "channels", "channelMemberships", "serverMemberships", "messages"] as const
      const before = new Map(collections.map(name => [name, db.queryClient.getQueryData(communityKeys.communityDbCollection(db.scopeId, name))]))
      const { avatar: _avatar, ...incomplete } = profile
      const profiles = invalid === "missing-avatar" ? [incomplete] : [{ ...profile, name: "Must Not Publish" }, { ...profile, id: "bad", avatarVersion: -1 }]
      const proof = { token: captureCommunityLiveSnapshotToken(db.queryClient, channel.id) }
      const publish = () => {
        if (surface === "members") publishCommunityChannelMembersSnapshot(db.queryClient, "s1", child.id, "notify", [{ channelId: child.id, userId: profile.id, relation: "notify", source: "explicit", role: "member", memberId: "new-membership", isCreator: false }], proof, profiles as typeof profile[])
        else {
          const feed = forumConversationEntryFixture().forumFeed!
          const included = { ...feed.included, profiles, messages: surface === "forum-empty" ? [] : [messageResourceFixture({ authorId: profile.id })], previews: [] }
          publishCommunityForumFeed(db.queryClient, channel.id, { ...feed, threads: [{ ...child, name: "Must Not Publish" }], included } as Parameters<typeof publishCommunityForumFeed>[2], proof)
        }
      }
      expect(publish).toThrow()
      for (const name of collections) expect(db.queryClient.getQueryData(communityKeys.communityDbCollection(db.scopeId, name))).toBe(before.get(name))
    },
  )

  it.each(["bundle", "dm-entry", "forum-feed"].flatMap(surface => [false, true].flatMap(warm => [6, 8].map(hintVersion => ({ surface, warm, hintVersion })))))(
    "keeps full profile identity on $surface with warm=$warm and message avatar=$hintVersion", async ({ surface, warm, hintVersion }) => {
      const db = await registry()
      const profile = { id: "peer", name: "Current Name", discriminator: "0042", avatar: "current.png", avatarVersion: 7 }
      if (warm) writeCommunityProfilePatches([{ id: profile.id, identityAbout: { name: "Previously Known", discriminator: "0042", aboutMe: "Retained bio" },
        avatar: { avatar: "previous.png", avatarVersion: 5 } }], db)
      const message = messageResourceFixture({ id: "m1", channelId: "c1", authorId: profile.id, authorName: "Historical Author", authorAvatar: "hint.png", authorAvatarVersion: hintVersion,
        replyToId: "earlier", replyTo: { id: "earlier", authorId: profile.id, authorName: "Historical Reply", } })
      const proof = { token: captureCommunityLiveSnapshotToken(db.queryClient, "c1") }
      if (surface === "bundle") {
        const resources = fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "s1" })], [channelResourceFixture({ id: "c1", serverId: "s1" })], [message], [profile])
        await publishCommunityResourceBundle(db.queryClient, resources, proof)
      } else if (surface === "dm-entry") {
        const value = dmConversationEntryFixture()
        await publishConversationEntry(db.queryClient, { channelId: "c1", serverId: null }, { ...value, peer: profile, profiles: [profile], messages: [message] }, proof)
      } else {
        const value = forumConversationEntryFixture()
        const page = normalizeThreadResources("c1", { ...value.forumFeed, included: { ...value.forumFeed!.included, messages: [message], profiles: [profile] } })
        await publishCommunityForumFeed(db.queryClient, "c1", page, proof)
      }
      expect(db.collections.profiles.get(profile.id)).toMatchObject({ ...profile,
        avatar: hintVersion > profile.avatarVersion ? "hint.png" : profile.avatar, avatarVersion: Math.max(profile.avatarVersion, hintVersion),
        ...(warm ? { aboutMe: "Retained bio" } : {}) })
      expect(db.collections.messages.get(message.id)).toMatchObject({ authorName: "Historical Author", replyTo: message.replyTo, authorAvatarVersion: hintVersion })
    },
  )

  it("uses full attention resources while preserving independent profile domains and complete message fields", async () => {
    const db = await registry()
    writeCommunityProfilePatches([{ id: "u2", identityAbout: { name: "Alice", discriminator: "0002", aboutMe: "rich bio", ownerUserId: "owner" },
      avatar: { avatar: "rich.png", avatarVersion: 2 }, status: { statusEmoji: "Shipping", statusText: "Shipping" } }], db)
    const rich = messageResourceFixture({ id: "m1", channelId: "c1", authorId: "u2", authorName: "Alice", content: "rich", replyToId: "m0",
      attachments: [{ id: "proof", name: "proof.png", url: "/proof.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: null, width: null, height: null }],
      replyTo: { id: "m0", authorId: "u3", authorName: "Bob", } })
    ingestMessages(db, "c1", [rich])
    const profile = { id: "u2", name: "Alice Updated", discriminator: "0002", avatar: "base.png", avatarVersion: 2 }
    const resources = fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "s1" })], [channelResourceFixture({ id: "c1", serverId: "s1" })], [{ ...rich, content: "new preview" }], [profile, profileResourceFixture({ id: "u3", name: "Bob" })])
    ingestAttentionSnapshot(db, AccountAttentionSnapshotSchema.parse({ resources, scopes: [], items: [], limit: 100, truncated: false,
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] } }))
    expect(db.collections.profiles.get("u2")).toMatchObject({ name: "Alice Updated", aboutMe: "rich bio", ownerUserId: "owner", statusEmoji: "Shipping", statusText: "Shipping" })
    expect(db.collections.messages.get("m1")).toMatchObject({ content: "new preview", attachments: rich.attachments, replyTo: { id: "m0", authorId: "u3" } })
  })

  it("cascades roots removed by authoritative server, tree, and DM replacement", async () => {
    const db = await registry()
    const navigationMemory = new Map<string, string>()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => navigationMemory.get(key) ?? null,
      setItem: (key: string, value: string) => navigationMemory.set(key, value),
      removeItem: (key: string) => navigationMemory.delete(key),
    })

    ingestServers(db, serverRailResponseFixture({
      servers: [{
        id: "s1", name: "Server", initial: "S", active: false, unread: false,
        mentions: 0, ownerId: "viewer",
      }],
    }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [{ id: "c1", name: "chat", active: false, unread: false }],
      }],
    }))
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "c1",
      parentMessageId: "opener",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("c1")?.serverId ?? "s1", parentChannelId: "c1", parentMessageId: "opener", ...{
        id: "thread1", name: "Thread", type: "thread",
        createdAt: "2026-09-25T00:00:00.000Z",
      } }),
    } as CommunityWsEvent)
    ingestMessages(db, "thread1", messageSeedFixture("thread1", [{
      id: "m1", type: "chat", authorId: "thread-author", authorName: "Thread Author",
      content: "thread", createdAt: "2026-09-25T00:00:01.000Z",
    }]))
    seedCommunityAttentionScope(db.queryClient, { channelId: "c1", serverId: "s1", seq: 1 })
    setLastChannel("s1", "c1")
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [],
    }))
    expect(db.collections.channels.get("c1")).toBeUndefined()
    expect(db.collections.channels.get("thread1")).toBeUndefined()
    expect(db.collections.messages.get("m1")).toBeUndefined()
    expect(db.collections.channelMemberships.get("c1:viewer:access")).toBeUndefined()
    expect(db.collections.profiles.get("thread-author")).toBeUndefined()
    expect(Boolean(db.collections.attentionScopes.get("c1")?.ordinaryUnread)).toBe(false)
    expect(getLastChannel("s1")).toBeNull()

    ingestDms(db, {
      conversations: ([{
        id: "dm1", userId: "peer", name: "Peer", discriminator: "0002",
        avatar: "P", avatarVersion: 1, status: "offline", preview: "",
      }]).map(row => dmListRowFixture(row, db.accountId!)),
    })
    ingestMessages(db, "dm1", messageSeedFixture("dm1", [{
      id: "dm-message", type: "chat", authorId: "peer", authorName: "Peer",
      content: "dm", createdAt: "2026-09-25T00:00:02.000Z",
    }]))
    seedCommunityAttentionScope(db.queryClient, { channelId: "dm1", seq: 2 })
    setLastMeLocation("/c/me/dm1")
    ingestDms(db, { conversations: ([]).map(row => dmListRowFixture(row, db.accountId!)) })
    expect(db.collections.channels.get("dm1")).toBeUndefined()
    expect(db.collections.channelMemberships.get("dm1:viewer:access")).toBeUndefined()
    expect(db.collections.channelMemberships.get("dm1:peer:access")).toBeUndefined()
    expect(db.collections.messages.get("dm-message")).toBeUndefined()
    expect(db.collections.profiles.get("peer")).toBeUndefined()
    expect(Boolean(db.collections.attentionScopes.get("dm1")?.ordinaryUnread)).toBe(false)
    expect(getLastMeLeaf()).toBeNull()

    ingestServers(db, serverRailResponseFixture({ servers: [] }, db.accountId))
    expect(db.collections.servers.get("s1")).toBeUndefined()
    expect(db.collections.serverMemberships.get("s1:viewer")).toBeUndefined()
  })

  it("keeps profiles referenced only by a surviving server owner", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({
      servers: [
        {
          id: "s1", name: "Removed", initial: "R", active: false, unread: false,
          mentions: 0, ownerId: "owner-removed",
        },
        {
          id: "s2", name: "Kept", initial: "K", active: false, unread: false,
          mentions: 0, ownerId: "owner-kept",
        },
      ],
    }, db.accountId))
    await writeCommunityCollectionRows(db, "profiles", [
      { id: "owner-removed", name: "Removed", discriminator: "0001", avatar: null, avatarVersion: 0 },
      { id: "owner-kept", name: "Kept", discriminator: "0001", avatar: null, avatarVersion: 0 },
    ], row => row.id)
    for (const [userId, name] of [["owner-removed", "Removed"], ["owner-kept", "Kept"]] as const) {
      projectCommunityWsEventToDb(db.queryClient, {
        type: "community:profile.update",
        userId,
        name,
        discriminator: "0001",
        aboutMe: "",
        bannerColor: null,
        kind: "human",
        ownerUserId: null,
      } as CommunityWsEvent)
    }

    ingestServers(db, serverRailResponseFixture({
      servers: [{
        id: "s2", name: "Kept", initial: "K", active: false, unread: false,
        mentions: 0, ownerId: "owner-kept",
      }],
    }, db.accountId))

    expect(db.collections.profiles.get("owner-removed")).toBeUndefined()
    expect(db.collections.profiles.get("owner-kept")).toMatchObject({ name: "Kept" })
  })

  it("ignores sparse unknown profiles then keeps full profile patches monotonic across sparse authors", async () => {
    const db = await registry()
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:status.update",
      userId: "peer",
      statusEmoji: "🌱",
      statusText: "Growing",
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:identity.update",
      userId: "peer",
      avatar: "/peer-v5.png",
      avatarVersion: 5,
    } as CommunityWsEvent)
    expect(db.collections.profiles.has("peer")).toBe(false)
    ingestDms(db, {
      conversations: ([{
        id: "dm1", userId: "peer", name: "Peer", discriminator: "0002",
        avatar: "/stale.png", avatarVersion: 4, status: "offline", preview: "",
      }]).map(row => dmListRowFixture(row, db.accountId!)),
    })
    projectCommunityWsEventToDb(db.queryClient, { type: "community:status.update", userId: "peer", statusEmoji: "Growing", statusText: "Growing" })
    projectCommunityWsEventToDb(db.queryClient, { type: "community:identity.update", userId: "peer", avatar: "/peer-v5.png", avatarVersion: 5 })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:profile.update",
      userId: "peer",
      name: "Rich Peer",
      discriminator: "0002",
      aboutMe: "rich bio",
      bannerColor: "#fff",
      kind: "human",
      ownerUserId: null,
    } as CommunityWsEvent)
    ingestMessages(db, "dm1", messageSeedFixture("dm1", [{
      id: "m1", type: "chat", authorId: "peer", authorName: "Sparse Peer",
      authorAvatar: "/older.png", authorAvatarVersion: 3,
      content: "hello", createdAt: "2026-09-25T00:00:00.000Z",
    }]))
    expect(db.collections.profiles.get("peer")).toMatchObject({
      name: "Sparse Peer",
      discriminator: "0002",
      avatar: "/peer-v5.png",
      avatarVersion: 5,
      aboutMe: "rich bio",
      bannerColor: "#fff",
      statusEmoji: "Growing",
      statusText: "Growing",
    })
  })

  it("purges the complete server closure while preserving DMs", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({
      servers: [{
        id: "s1",
        name: "Alook",
        initial: "A",
        active: false,
        unread: false,
        mentions: 0,
        ownerId: "viewer",
      }],
    }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Alook",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [{ id: "c1", name: "chat", active: false, unread: false }],
      }],
    }))
    ingestDms(db, {
      conversations: ([{
        id: "dm1",
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 1,
        status: "offline",
        preview: "",
      }]).map(row => dmListRowFixture(row, db.accountId!)),
    })
    ingestAttentionSnapshot(db, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: db.accountId! }), scopes: [], items: [
      { id: "scope-item", kind: "mention", sourceId: "source-1", scopeId: "c1", messageId: "message-1", actorUserId: "peer", createdAt: "now" },
      { id: "child-item", kind: "forum_post", sourceId: "c1", scopeId: "forum", messageId: "opener-2", childChannelId: "c1", openerSeq: 2, readTarget: { channelId: "forum", seq: 2 }, createdAt: "now" },
      { id: "target-item", kind: "forum_post", sourceId: "other-child", scopeId: "other-forum", messageId: "opener-3", childChannelId: "other-child", openerSeq: 3, readTarget: { channelId: "c1", seq: 3 }, createdAt: "now" },
      { id: "dm-item", kind: "mention", sourceId: "source-4", scopeId: "dm1", messageId: "message-4", actorUserId: "peer", createdAt: "now" },
    ], limit: 100, truncated: false })
    purgeCommunityServer(db, "s1")
    expect(db.collections.servers.get("s1")).toBeUndefined()
    expect(db.collections.categories.get("cat1")).toBeUndefined()
    expect(db.collections.channels.get("c1")).toBeUndefined()
    expect(db.collections.channels.get("dm1")).toBeDefined()
    expect([...db.collections.attentionItems.keys()]).toEqual(["dm-item"])
  })

  it("keeps channel retirement fail-closed when native disk retirement rejects", async () => {
    const db = await registry(), error = new Error("IDB unavailable")
    ingestMessages(db, "dm-A", messageSeedFixture("dm-A", [{ id: "retire-message", type: "chat", content: "old" }]))
    ingestMessages(db, "dm-B", messageSeedFixture("dm-B", [{ id: "sibling-message", type: "chat", content: "keep" }]))
    db.bindAuthentication(() => "viewer", () => Promise.resolve(), () => Promise.reject(error))
    const report = vi.spyOn(console, "error").mockImplementation(() => {})
    retireCommunityChannelReading(db, "dm-A", { reason: "read-denied", serverId: null })
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith("Channel cache retirement failed", error))
    expect(db.collections.messages.has("retire-message")).toBe(false)
    expect(db.collections.messages.get("sibling-message")?.content).toBe("keep")
    expect(db.runtime.ws.actions.isChannelAccessRevoked("dm-A", null)).toBe(true)
    report.mockRestore()
  })

  it("purges a scoped raw single-message query before it materializes canonically", async () => {
    const db = await registry()
    rememberMessageAccessScope(db.queryClient, "cold-opener", {
      channelId: "detail-not-loaded",
      serverId: "s1",
    })
    db.queryClient.setQueryData(communityKeys.message("cold-opener"), {
      id: "cold-opener",
      type: "chat",
      authorId: "peer",
      authorName: "Peer",
      authorAvatar: "P",
      authorAvatarVersion: 0,
      content: "raw only",
      createdAt: "2026-09-25T00:00:00.000Z",
    })

    expect(db.collections.messages.get("cold-opener")).toBeUndefined()
    purgeCommunityServer(db, "s1")

    expect(db.queryClient.getQueryState(communityKeys.message("cold-opener"))).toBeUndefined()
  })

  it("purges only the selected child channel without removing its parent or siblings", async () => {
    const db = await registry()
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Alook",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [{ id: "c1", name: "chat", active: false, unread: false }],
      }],
    }))
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "c1",
      parentMessageId: "m1",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("c1")?.serverId ?? "s1", parentChannelId: "c1", parentMessageId: "m1", ...{
        id: "thread1",
        name: "Thread one",
        type: "thread",
        createdAt: "2026-09-25T00:00:00.000Z",
      } }),
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "c1",
      parentMessageId: "m2",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("c1")?.serverId ?? "s1", parentChannelId: "c1", parentMessageId: "m2", ...{
        id: "thread2",
        name: "Thread two",
        type: "thread",
        createdAt: "2026-09-25T00:00:01.000Z",
      } }),
    } as CommunityWsEvent)

    purgeCommunityChannel(db, "thread1")

    expect(db.collections.channels.get("thread1")).toBeUndefined()
    expect(db.collections.channels.get("c1")).toBeDefined()
    expect(db.collections.channels.get("thread2")).toBeDefined()
  })

  it("purges durable rows and transient owners for channel and server scopes", async () => {
    const db = await registry()
    const navigationMemory = new Map<string, string>()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => navigationMemory.get(key) ?? null,
      setItem: (key: string, value: string) => navigationMemory.set(key, value),
      removeItem: (key: string) => navigationMemory.delete(key),
    })
    await db.preload()
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "owner",
      categories: [{
        id: "cat1", name: "General",
        channels: [
          { id: "c1", name: "one", active: false, unread: false },
          { id: "c2", name: "two", active: false, unread: false },
        ],
      }],
    }))
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create", parentChannelId: "c1", parentMessageId: "opener",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("c1")?.serverId ?? "s1", parentChannelId: "c1", parentMessageId: "opener", ...{ id: "thread1", name: "Thread", type: "thread", createdAt: "2026-09-25T00:00:00.000Z" } }),
    } as CommunityWsEvent)
    ingestMessages(db, "c1", messageSeedFixture("c1", [{
      id: "m1", type: "chat", authorId: "author", authorName: "Author", content: "rich",
      createdAt: "2026-09-25T00:00:00.000Z",
      replyTo: { id: "reply", authorId: "reply-author", authorName: "Reply", },
      thread: {
        id: "thread1", name: "Thread", messageCount: 1,
        participants: [{ id: "participant", name: "Participant", avatar: "P", avatarVersion: 1 }],
      },
      approval: pendingApproval,
    }]))
    ingestReadStateSnapshot(db, {
      revision: 1,
      readStates: [{
        channelId: "c1", lastReadMessageId: "m1",
        lastReadAt: "2026-09-25T00:00:01.000Z", lastReadSeq: 1,
      }],
    })
    db.queryClient.setQueryData(communityKeys.folders(), {
      folders: [{ id: "f1", name: "Folder", position: 0, servers: [{ id: "s1", name: "Server", initial: "S", icon: null }] }],
    })
    db.queryClient.setQueryData(communityKeys.notificationSettings(), {
      raw: [
        { serverId: "s1", level: "all" },
        { channelId: "c1", level: "mentions" },
      ],
      server: {}, channel: {},
    })
    db.queryClient.setQueryData(communityKeys.messageContext("channel", "c1", 1), {
      messages: [],
    })
    setLastChannel("s1", "c1")
    db.runtime.ui.setState((state) => ({ ...state, ...{
      currentServerId: "s1",
      currentChannelId: "c1",
      typingByScope: new Map([
        ["ch:c1", new Map([["author", "Author"]])],
        ["dm:c1", new Map([["author", "Author"]])],
      ]),
      subscription: { channelId: "c1", secondaryChannelId: "thread1", dmConversationId: "c1" },
      secondaryChannelOwner: Symbol("test"),
      pendingReply: { channelId: "c1", target: { id: "m1", authorName: "Author", text: "rich" } },
    } }))
    db.runtime.messageStream.setState((state) => ({ ...state, ...{
      entries: new Map([["channel:c1", {
        scope: { kind: "channel", id: "c1", serverId: "s1" },
        state: { liveIds: [], outboxByNonce: new Map() },
      }]]),
    } }))

    purgeCommunityChannel(db, "thread1")
    purgeCommunityServer(db, "s1")

    expect(db.collections.readStates.get("c1")).toBeUndefined()
    expect(db.collections.folderItems.get("f1:s1")).toBeUndefined()
    expect(db.collections.notificationSettings.size).toBe(0)
    expect(db.runtime.ui.get()).toMatchObject({
      currentServerId: null,
      currentChannelId: null,
      subscription: {},
      pendingReply: null,
    })
    expect(db.runtime.messageStream.get().entries.size).toBe(0)
    db.runtime.ui.actions.reset()
    db.runtime.messageStream.actions.resetAll()
  })

  it("keeps writes safe across idle collections, anonymous DMs, and absent registries", async () => {
    const idleClient = new QueryClient()
    const idle = createCommunityDbRegistry(idleClient, "viewer")
    ingestServers(idle, serverRailResponseFixture({ servers: [{
      id: "idle", name: "Idle", initial: "I", active: false, unread: false,
      mentions: 0, ownerId: "viewer",
    }] }, idle.accountId))
    expect(idleClient.getQueryData(communityKeys.communityDbCollection("viewer", "servers"))).toBeDefined()
    await idle["cleanup"]()

    const anonymous = createCommunityDbRegistry(new QueryClient(), null)
    await anonymous.preload()
    ingestDms(anonymous, { conversations: ([{
      id: "dm", userId: "peer", name: "Peer", discriminator: "0001",
      avatar: "P", avatarVersion: 1, status: "offline", preview: "",
    }]).map(row => dmListRowFixture(row, "viewer")) })
    expect(anonymous.collections.channels.size).toBe(0)
    await anonymous["cleanup"]()

    projectCommunityWsEventToDb(new QueryClient(), {
      type: "community:reaction.add", channelId: "missing", messageId: "missing", emoji: "👍", userId: "viewer",
    } as CommunityWsEvent)
  })

  it("leaves channel membership projection to the type-resolved handler", async () => {
    const db = await registry()
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Alook",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "General",
        channels: [{ id: "c1", name: "chat", active: false, unread: false }],
      }],
    }))
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "c1",
      parentMessageId: "m1",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("c1")?.serverId ?? "s1", parentChannelId: "c1", parentMessageId: "m1", ...{
        id: "thread1",
        name: "Thread one",
        type: "thread",
        createdAt: "2026-09-25T00:00:00.000Z",
      } }),
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.membership.change", present: true, relation: "notify",
      serverId: "s1",
      channelId: "thread1",
      userId: "viewer",
    } as CommunityWsEvent)

    expect(db.collections.channelMemberships.get("thread1:viewer:notify")).toBeUndefined()
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.membership.change", present: false, relation: "notify",
      serverId: "s1",
      channelId: "thread1",
      userId: "viewer",
    } as CommunityWsEvent)

    expect(db.collections.channelMemberships.get("thread1:viewer:notify")).toBeUndefined()
    expect(db.collections.channels.get("thread1")).toBeDefined()
    expect(db.collections.channels.get("c1")).toBeDefined()

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.membership.change", present: false, relation: "notify",
      serverId: "s1",
      channelId: "c1",
      userId: "viewer",
    } as CommunityWsEvent)
    expect(db.collections.channels.get("c1")).toBeDefined()
    expect(db.collections.channels.get("thread1")).toBeDefined()
  })

  it("projects structural, message, and profile websocket deltas into canonical rows", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({
      servers: [{
        id: "s1",
        name: "Alook",
        initial: "A",
        active: false,
        unread: false,
        mentions: 0,
        ownerId: "viewer",
      }],
    }, db.accountId))
    ingestDms(db, {
      conversations: ([{
        id: "dm1",
        userId: "peer",
        name: "Peer",
        discriminator: "0002",
        avatar: "P",
        avatarVersion: 1,
        status: "offline",
        preview: "",
      }]).map(row => dmListRowFixture(row, db.accountId!)),
    })

    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.create",
      serverId: "s1",
      channel: channelResourceFixture({ serverId: "s1", ...{
        id: "c1",
        name: "general",
        type: "text",
        categoryId: null,
        position: 2,
        createdAt: "2026-09-25T00:00:00.000Z",
      } }),
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:message.create",
      profiles: [profileResourceFixture({ id: "peer", name: "Peer" })],
      channelId: "c1",
      serverId: "s1",
      message: messageResourceFixture({ channelId: "c1", ...{
        id: "m1", seq: 1, authorAvatarVersion: 0,
        type: "chat",
        authorId: "peer",
        authorName: "Peer",
        content: "hello",
        createdAt: "2026-09-25T00:00:01.000Z",
      } }),
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:status.update",
      userId: "peer",
      statusEmoji: "🌱",
      statusText: "Growing",
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:identity.update",
      userId: "peer",
      avatar: "/peer-v2.png",
      avatarVersion: 2,
    } as CommunityWsEvent)

    expect(db.collections.channels.get("c1")).toMatchObject({
      serverId: "s1",
      categoryId: null,
      position: 2,
    })
    expect(db.collections.messages.get("m1")).toMatchObject({
      channelId: "c1",
      content: "hello",
    })
    expect(db.collections.profiles.get("peer")).toMatchObject({
      statusEmoji: "🌱",
      statusText: "Growing",
      avatar: "/peer-v2.png",
      avatarVersion: 2,
    })
  })

  it("rejects legacy WS attachment fields then stores exact current resource attachments", async () => {
    const db = await registry()
    const message = messageResourceFixture({ id: "m-attachment", channelId: "c1", authorId: "peer", authorName: "Peer", content: "files" })
    const event = { type: "community:message.create" as const, channelId: "c1", serverId: "s1", message, profiles: messageProfilesFixture([message]) }
    const legacy = { ...event, message: { ...message, attachments: [{ id: "image", filename: "photo.png", url: "/photo.png", contentType: "image/png", size: 2048 }] } }
    expect(() => projectCommunityWsEventToDb(db.queryClient, legacy as never)).toThrow()
    expect(db.collections.messages.has(message.id)).toBe(false)
    const attachments = [
      { id: "image", name: "photo.png", url: "/photo.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: 2048, width: null, height: 480 },
      { id: "file", name: "notes.txt", url: "/notes.txt", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null },
    ]
    projectCommunityWsEventToDb(db.queryClient, { ...event, message: { ...message, attachments } })
    expect(db.collections.messages.get(message.id)?.attachments).toEqual(attachments)
  })

  it("projects every canonical websocket delta family", async () => {
    const db = await registry()
    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "s1", name: "Server", initial: "S", active: false, unread: false,
      mentions: 0, ownerId: "viewer",
    }] }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1", name: "Server", discriminator: "0001", description: "",
      icon: null, ownerId: "viewer",
      categories: [{
        id: "cat1", name: "General",
        channels: [
          { id: "c1", name: "one", active: false, unread: false },
          { id: "c2", name: "two", active: false, unread: false },
        ],
      }],
    }))
    ingestMessages(db, "c1", messageSeedFixture("c1", [{
      id: "m1", type: "chat", authorId: "peer", authorName: "Peer", content: "old",
      createdAt: "2026-09-25T00:00:00.000Z",
      reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["peer"] }],
    }]))
    const event = (value: object) => projectCommunityWsEventToDb(
      db.queryClient,
      value as CommunityWsEvent,
    )

    event({ type: "community:channel.update", serverId: "s1", channelId: "missing", changes: { name: "noop" } })
    expect(validateCommunityWsEvent({
      type: "community:channel.child_create", parentChannelId: "c1", parentMessageId: null,
      channel: { id: "missing-opener", name: "Missing", type: "thread", createdAt: "2026-09-25T00:00:00.000Z" },
    }).ok).toBe(false)
    event({
      type: "community:channel.child_create", parentChannelId: "missing", parentMessageId: "m1",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("missing")?.serverId ?? "s1", parentChannelId: "missing", parentMessageId: "m1", ...{ id: "missing-parent", name: "Missing", type: "thread", createdAt: "2026-09-25T00:00:00.000Z" } }),
    })
    event({ type: "community:unread.bump", serverId: "s1", channelId: "c1", userId: "other", isMention: true })
    event({ type: "community:message.updated", channelId: "c1", messageId: "m1", approval: pendingApproval })
    event({ type: "community:reaction.add", channelId: "c1", messageId: "m1", userId: "viewer", emoji: "👍" })
    event({ type: "community:reaction.remove", channelId: "c1", messageId: "m1", userId: "peer", emoji: "👍" })
    event({ type: "community:server.update", serverId: "s1", changes: { name: "Renamed" } })
    event({ type: "community:channel.update", serverId: "s1", channelId: "c1", changes: { name: "renamed" } })
    event({ type: "community:channel.reorder", serverId: "s1", channels: [{ id: "c1", position: 9 }] })
    event({ type: "community:category.create", serverId: "s1", category: categoryResourceFixture({ serverId: "s1", ...{ id: "cat2", name: "Other", position: 2, private: false } }) })
    event({ type: "community:category.update", serverId: "s1", categoryId: "cat2", changes: { name: "Updated" } })
    event({ type: "community:category.reorder", serverId: "s1", categories: [{ id: "cat2", position: 0 }] })
    event({
      type: "community:member.join", serverId: "s1",
      member: {
        id: "member-peer", userId: "peer", role: "member",
        joinedAt: "2026-09-25T00:00:00.000Z", name: "Peer", discriminator: "0002",
        avatar: "P", avatarVersion: 1,
      },
    })
    event({
      type: "community:member.update", serverId: "s1", memberId: "member-peer",
      userId: "peer", changes: { role: "admin" },
    })
    event({ type: "community:channel.membership.change", present: true, relation: "access", serverId: "s1", channelId: "c1", userId: "peer" })
    event({ type: "community:channel.membership.change", present: false, relation: "access", serverId: "s1", channelId: "c1", userId: "peer" })
    event({ type: "community:unread.bump", serverId: "s1", channelId: "c1", railChannelId: "c2", userId: "viewer", isMention: true })
    event({
      type: "community:profile.update", userId: "peer", name: "Peer Two",
      discriminator: "0003", aboutMe: "hello", bannerColor: "#fff", kind: "human",
      ownerUserId: null,
    })
    event({
      type: "community:channel.child_create", parentChannelId: "c1", parentMessageId: "m1",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("c1")?.serverId ?? "s1", parentChannelId: "c1", parentMessageId: "m1", ...{ id: "thread1", name: "Thread", type: "thread", createdAt: "2026-09-25T00:00:01.000Z" } }),
    })
    event({ parentChannelId: db.collections.channels.get("thread1")?.parentChannelId ?? "c1",
      type: "community:channel.child_update", channelId: "thread1",
      changes: { name: "Thread renamed", archived: false, tags: ["tag"], lastMessageAt: "2026-09-25T00:00:02.000Z" },
    })
    event({ type: "community:member.leave", serverId: "s1", userId: "peer" })
    event({ type: "community:category.delete", serverId: "s1", categoryId: "cat2" })

    expect(db.collections.servers.get("s1")).toMatchObject({ name: "Renamed" })
    expect(db.collections.channels.get("c1")).toMatchObject({ name: "renamed", position: 9 })
    expect(db.collections.channels.get("thread1")).toMatchObject({ name: "Thread renamed", tags: ["tag"] })
    expect(db.collections.messages.get("m1")?.reactions).toEqual([
      { emoji: "👍", count: 1, me: true, userIds: ["viewer"] },
    ])
    expect(db.collections.serverMemberships.get("s1:peer")).toBeUndefined()
    expect(db.collections.profiles.get("peer")).toMatchObject({ name: "Peer Two", aboutMe: "hello" })

    event({ parentChannelId: db.collections.channels.get("thread1")?.parentChannelId ?? "c1",
      type: "community:channel.child_update", channelId: "thread1",
      changes: { archived: true },
    })
    expect(db.collections.channels.get("thread1")).toMatchObject({ archived: true })
    event({ type: "community:channel.delete", serverId: "s1", channelId: "c2" })
    expect(db.collections.channels.get("c2")).toBeUndefined()
    purgeCommunityServer(db, "s1")
    expect(db.collections.servers.get("s1")).toBeUndefined()
    ingestServers(db, serverRailResponseFixture({ servers: [{
      id: "leave", name: "Leave", initial: "L", active: false, unread: false,
      mentions: 0, ownerId: "viewer",
    }] }, db.accountId))
    purgeCommunityServer(db, "leave")
    expect(db.collections.servers.get("leave")).toBeUndefined()
    event({ type: "community:unknown" })
  })

  it("ignores raw message-bearing surfaces while canonical rows still accept WS deltas", async () => {
    const db = await registry()
    await db.preload()
    const message = (id: string, content: string) => ({
      id,
      type: "chat" as const,
      authorId: "peer",
      authorName: "Peer",
      content,
      createdAt: "2026-09-25T00:00:00.000Z",
      reactions: [],
    })
    db.queryClient.setQueryData(communityKeys.inboxMarked(), {})
    db.queryClient.setQueryData(communityKeys.pins("c1"), { pins: [message("pin", "pin")] })
    db.queryClient.setQueryData(communityKeys.inboxMarked(), {
      marked: [{ id: "mark", channelId: "c1", m: message("marked-message", "marked") }],
    })
    db.queryClient.setQueryData(communityKeys.forumFeed("c1", null), {
      pages: [{
        included: {
          parentMessages: [{
            id: "forum-message",
            channelId: "c1",
            type: "chat",
            authorId: "peer",
            authorName: "Peer",
            authorImage: null,
            authorAvatarVersion: 0,
            content: "forum",
            createdAt: "2026-09-25T00:00:00.000Z",
            seq: 1,
          }],
        },
      }],
      pageParams: [null],
    })

    expect([...db.collections.messages.keys()]).toEqual([])
    ingestMessages(db, "c1", messageSeedFixture("c1", [message("pin", "pin")]))
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:reaction.add",
      channelId: "c1",
      messageId: "pin",
      emoji: "👍", userId: "viewer",
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:reaction.add",
      channelId: "c1",
      messageId: "pin",
      userId: "viewer",
      emoji: "👍",
    } as CommunityWsEvent)
    expect(db.collections.messages.get("pin")).toMatchObject({
      content: "pin",
      reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["viewer"] }],
    })
    db.queryClient.setQueryData(communityKeys.message("pin"), message("pin", "stale"))
    purgeCommunityChannel(db, "c1")
    expect(db.collections.messages.size).toBe(0)
    expect(db.queryClient.getQueryState(communityKeys.message("pin"))).toBeUndefined()
  })

  it("does not infer a cold opener from raw Query but accepts explicit canonical publication", async () => {
    const db = await registry()
    await db.preload()
    ingestServers(db, serverRailResponseFixture({
      servers: [{
        id: "s1", name: "Server", initial: "S", active: false, unread: false,
        mentions: 0, ownerId: "viewer",
      }],
    }, db.accountId))
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s1",
      name: "Server",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [{
        id: "cat1",
        name: "Forum",
        channels: [{ id: "forum1", name: "forum", active: false, unread: false, type: "forum" }],
      }],
    }))
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:channel.child_create",
      parentChannelId: "forum1",
      parentMessageId: "opener",
      channel: channelResourceFixture({ serverId: db.collections.channels.get("forum1")?.serverId ?? "s1", parentChannelId: "forum1", parentMessageId: "opener", ...{
        id: "thread1",
        name: "Thread",
        type: "thread",
        createdAt: "2026-09-25T00:00:00.000Z",
      } }),
    } as CommunityWsEvent)

    db.queryClient.setQueryData(communityKeys.message("opener"), {
      id: "opener",
      type: "chat",
      authorId: "peer",
      authorName: "Peer",
      authorAvatar: "P",
      authorAvatarVersion: 0,
      content: "cold opener",
      createdAt: "2026-09-25T00:00:00.000Z",
    })

    expect(db.collections.messages.get("opener")).toBeUndefined()
    ingestMessages(db, "forum1", messageSeedFixture("forum1", [{
      id: "opener",
      type: "chat",
      authorId: "peer",
      authorName: "Peer",
      authorAvatar: "P",
      authorAvatarVersion: 0,
      content: "cold opener",
      createdAt: "2026-09-25T00:00:00.000Z",
    }]))
    expect(db.collections.messages.get("opener")).toMatchObject({
      channelId: "forum1",
      content: "cold opener",
    })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:reaction.add",
      channelId: "forum1",
      messageId: "opener",
      emoji: "👍", userId: "viewer",
    } as CommunityWsEvent)
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:reaction.add",
      channelId: "forum1",
      messageId: "opener",
      userId: "viewer",
      emoji: "👍",
    } as CommunityWsEvent)
    expect(db.collections.messages.get("opener")).toMatchObject({
      content: "cold opener",
      reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["viewer"] }],
    })
  })
})


describe("forum archive channel semantics", () => {
  it("keeps opener tags separate after full child admission and never invents a child from a message hint", async () => {
    const db = await registry()
    const message = messageResourceFixture({ id: "opener", channelId: "forum", content: "Post", thread: { id: "post", name: "Post", messageCount: 1, tags: ["archived"], participants: [] } })
    ingestMessages(db, "forum", [message])
    expect(db.collections.channels.get("post")).toBeUndefined()
    await publishCommunityChannelMetadata(db.queryClient, { metadata: channelResourceFixture({ id: "forum", serverId: "s1", type: "forum" }), proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) } })
    await publishCommunityChannelMetadata(db.queryClient, { metadata: channelResourceFixture({ id: "post", serverId: "s1", type: "thread", parentChannelId: "forum", parentMessageId: "opener" }), proof: { token: captureCommunityLiveSnapshotToken(db.queryClient) } })
    ingestMessages(db, "forum", [message])
    expect(db.collections.channels.get("post")).toMatchObject({ archived: false, tags: ["archived"] })
    publishCommunityChannelFields(db.queryClient, "post", { archived: true }, { token: captureCommunityLiveSnapshotToken(db.queryClient) })
    ingestMessages(db, "forum", [{ ...message, thread: { ...message.thread!, tags: [] } }])
    expect(db.collections.channels.get("post")).toMatchObject({ archived: true, tags: [] })
  })
})


describe("current message reference windows", () => {
  it.each(["missing", "foreign", "duplicate", "extra"] as const)("rejects a %s reference before any canonical publication", async mode => {
    const db = await registry()
    const channel = channelResourceFixture({ id: "dm", type: "dm", serverId: null })
    const message = messageResourceFixture({ id: "message", channelId: channel.id })
    const resources = fullResourceBundleFixture("viewer", [], [channel], [message])
    const references = [{ id: mode === "missing" ? "absent" : message.id, channelId: mode === "foreign" ? "foreign" : channel.id }]
    if (mode === "duplicate") references.push({ ...references[0] })
    if (mode === "extra") resources.messages.push({ ...message, id: "extra" })
    expect(() => publishCommunityResourceBundle(db.queryClient, resources, { token: captureCommunityLiveSnapshotToken(db.queryClient), signal: undefined }, references)).toThrow()
    expect(db.collections.messages.size).toBe(0)
    expect(db.collections.channels.size).toBe(0)
  })
  it("publishes the complete current reference window under its query proof", async () => {
    const db = await registry()
    const channel = channelResourceFixture({ id: "dm", type: "dm", serverId: null })
    const message = messageResourceFixture({ id: "message", channelId: channel.id })
    await publishCommunityResourceBundle(db.queryClient, fullResourceBundleFixture("viewer", [], [channel], [message]), { token: captureCommunityLiveSnapshotToken(db.queryClient), signal: undefined }, [{ id: message.id, channelId: channel.id }])
    expect(db.collections.messages.get(message.id)).toMatchObject(message)
  })
  it.each(["outside-page", "shared-target", "target-is-root"] as const)("publishes only the root window and its direct same-channel reply dependencies: %s", async mode => {
    const db = await registry()
    const channel = channelResourceFixture({ id: "dm", type: "dm", serverId: null })
    const target = messageResourceFixture({ id: "target", channelId: channel.id, authorId: "original", content: "Original outside the marked page" })
    const root = messageResourceFixture({ id: "root", channelId: channel.id, authorId: "reply-author", replyToId: target.id,
      replyTo: { id: target.id, authorId: target.authorId, authorName: "Original" } })
    const roots = mode === "shared-target" ? [root, { ...root, id: "second-root" }] : mode === "target-is-root" ? [root, target] : [root]
    const resources = fullResourceBundleFixture("viewer", [], [channel], [...roots, ...(mode === "target-is-root" ? [] : [target])])
    await publishCommunityResourceBundle(db.queryClient, resources, { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      roots.map(message => ({ id: message.id, channelId: channel.id })))
    expect([...db.collections.messages.keys()].sort()).toEqual([...new Set([...roots.map(row => row.id), target.id])].sort())
    expect(db.collections.messages.get("target")?.content).toBe("Original outside the marked page")
    expect(db.collections.messages.get("root")?.replyTo).toMatchObject({ id: target.id, authorId: target.authorId })
  })

  it.each(["cross-channel", "transitive", "profile", "access", "viewer", "duplicate-message"] as const)("rejects an invalid reply bundle before any canonical write: %s", async mode => {
    const db = await registry()
    const channel = channelResourceFixture({ id: "dm", type: "dm", serverId: null })
    const target = messageResourceFixture({ id: "target", channelId: channel.id, authorId: "original", replyToId: "ancestor" })
    const root = messageResourceFixture({ id: "root", channelId: channel.id, replyToId: target.id })
    const resources = fullResourceBundleFixture("viewer", [], [channel], [root, target])
    if (mode === "cross-channel") {
      const other = channelResourceFixture({ id: "other", type: "dm", serverId: null })
      const validOther = fullResourceBundleFixture("viewer", [], [other])
      resources.channels.push(other); resources.memberships.push(...validOther.memberships)
      resources.messages[1] = { ...target, channelId: other.id }
    }
    if (mode === "transitive") resources.messages.push({ ...target, id: "ancestor", replyToId: null })
    if (mode === "profile") resources.profiles = resources.profiles.filter(profile => profile.id !== target.authorId)
    if (mode === "access") resources.memberships = []
    if (mode === "viewer") Object.assign(resources, fullResourceBundleFixture("another-account", [], [channel], [root, target]))
    if (mode === "duplicate-message") resources.messages.push({ ...target })
    await expect(async () => publishCommunityResourceBundle(db.queryClient, resources, { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      [{ id: root.id, channelId: channel.id }])).rejects.toThrow()
    expect(db.collections.messages.size).toBe(0)
    expect(db.collections.channels.size).toBe(0)
    expect(db.collections.profiles.size).toBe(0)
  })

})

it.each(["warm", "cold", "normal"])("retains newer profile and status domains when an older complete message create is delivered later (%s)", async order => {
  const { encodeCommunityBrowserEvent, decodeCommunityBrowserEvent } = await import("@alook/shared")
  const db = await registry()
  const oldProfile = profileResourceFixture({ id: "late-author", name: "Before", aboutMe: "Before about", bannerColor: null, statusEmoji: "old", statusText: "Before status" })
  if (order === "warm") await publishCommunityResourceBundle(db.queryClient, resourceBundleFixture({ profiles: [oldProfile] }), { token: captureCommunityLiveSnapshotToken(db.queryClient) })
  const delayed = encodeCommunityBrowserEvent({ type: "community:message.create", channelId: "c1", message: messageResourceFixture({ id: "late-create", authorId: oldProfile.id, authorName: oldProfile.name, authorAvatarVersion: oldProfile.avatarVersion }), profiles: [oldProfile] })
  if (!delayed.ok) throw new Error(JSON.stringify(delayed))
  if (order === "normal") projectCommunityWsEventToDb(db.queryClient, { type: "community:message.create", channelId: "c1", message: messageResourceFixture({ id: "late-create", authorId: oldProfile.id, authorName: oldProfile.name, authorAvatarVersion: oldProfile.avatarVersion }), profiles: [oldProfile] })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:profile.update", userId: oldProfile.id, name: "After", discriminator: "0042", aboutMe: "After about", bannerColor: "blue", kind: "human", ownerUserId: null })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:status.update", userId: oldProfile.id, statusEmoji: null, statusText: null })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:identity.update", userId: oldProfile.id, avatar: "/after.png", avatarVersion: 2 })
  const received = decodeCommunityBrowserEvent(delayed.envelope)
  if (!received.ok) throw new Error(JSON.stringify(received))
  for (let delivery = 0; delivery < 3; delivery++) projectCommunityWsEventToDb(db.queryClient, received.event)
  expect(db.collections.profiles.get(oldProfile.id)).toMatchObject({ name: "After", aboutMe: "After about", bannerColor: "blue", statusEmoji: null, statusText: null, avatar: "/after.png", avatarVersion: 2 })
  expect(db.collections.messages.get("late-create")?.authorId).toBe(oldProfile.id)
})

it("does not let a message dependency seed fence an already in-flight valid HTTP profile read", async () => {
  const { beginCommunityProfileSeed } = await import("@/lib/community/social/profile-seed")
  const db = await registry()
  const token = captureCommunityLiveSnapshotToken(db.queryClient)
  const before = beginCommunityProfileSeed(db).revision
  const profile = profileResourceFixture({ id: "seed-http", name: "Message snapshot", statusEmoji: null, statusText: "" })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:message.create", channelId: "c1", message: messageResourceFixture({ id: "seed-http-message", authorId: profile.id, authorName: profile.name, authorAvatarVersion: 0 }), profiles: [profile] })
  expect(beginCommunityProfileSeed(db).revision).toBe(before)
  await publishCommunityResourceBundle(db.queryClient, resourceBundleFixture({ profiles: [{ ...profile, name: "Current HTTP", aboutMe: "Actual current read", statusEmoji: "🎧", statusText: "Current" }] }), { token })
  expect(db.collections.profiles.get(profile.id)).toMatchObject({ name: "Current HTTP", aboutMe: "Actual current read", statusEmoji: "🎧", statusText: "Current" })
})

it("drops unmaterialized profile fields across the actual profile account epoch", async () => {
  const db = await registry()
  projectCommunityWsEventToDb(db.queryClient, { type: "community:profile.update", userId: "epoch-author", name: "Private prior account", discriminator: "9999", aboutMe: "Prior account", bannerColor: null, kind: "human", ownerUserId: null })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:status.update", userId: "epoch-author", statusEmoji: "old", statusText: "Prior account" })
  expect(db.collections.profiles.has("epoch-author")).toBe(false)
  db.runtime.ws.actions.activateProfileAccount("other")
  db.runtime.ws.actions.activateProfileAccount("viewer")
  const profile = profileResourceFixture({ id: "epoch-author", name: "Current owner", aboutMe: "Current", statusEmoji: null, statusText: "" })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:message.create", channelId: "c1", message: messageResourceFixture({ id: "epoch-message", authorId: profile.id, authorName: profile.name, authorAvatarVersion: 0 }), profiles: [profile] })
  expect(db.collections.profiles.get(profile.id)).toMatchObject(profile)
})

it.each([
  { image: "/api/community/users/other/avatar", currentVersion: 1, expected: "/api/community/users/other/avatar?v=2", expectedVersion: 2 },
  { image: "/api/community/bots/other/avatar", currentVersion: 1, expected: "/api/community/users/other/avatar?v=2", expectedVersion: 2 },
  { image: null, currentVersion: 1, expected: null, expectedVersion: 2 },
  { image: "https://images.example.test/other.png", currentVersion: 1, expected: "https://images.example.test/other.png", expectedVersion: 2 },
  { image: "/api/community/users/other/avatar", currentVersion: 3, expected: "/current.png", expectedVersion: 3 },
])("canonicalizes actual approval image values through the message writer ($image, current=$currentVersion)", async ({ image, currentVersion, expected, expectedVersion }) => {
  const db = await registry()
  const other = profileResourceFixture({ id: "other", name: "Current Other", avatar: "/current.png", avatarVersion: currentVersion })
  await publishCommunityResourceBundle(db.queryClient, resourceBundleFixture({ profiles: [other] }), { token: captureCommunityLiveSnapshotToken(db.queryClient) })
  const author = profileResourceFixture({ id: "approval-bot", name: "Bot" })
  projectCommunityWsEventToDb(db.queryClient, { type: "community:message.create", channelId: "c1", profiles: [author, other], message: messageResourceFixture({ id: "approval-image", authorId: author.id, authorName: author.name, authorAvatarVersion: 0,
    approval: { friendshipId: "friendship", status: "pending", waitingOn: "you", otherProfile: { id: other.id, name: "Card label", discriminator: "0042", image, avatarVersion: 2 }, botProfile: { id: author.id, name: author.name, discriminator: author.discriminator, image: null, avatarVersion: 0 } } }) })
  expect(db.collections.profiles.get(other.id)).toMatchObject({ name: "Current Other", avatar: expected, avatarVersion: expectedVersion })
})

it("seeds an unseen stranger's approval profile on live community:message.create so cards never show Deleted user", async () => {
  const db = await registry()
  const author = profileResourceFixture({ id: "approval-bot", name: "Cecilia", discriminator: "7971" })
  const stranger = profileResourceFixture({ id: "u_bruce", name: "Bruce", discriminator: "3303" })
  expect(db.collections.profiles.get(stranger.id)).toBeUndefined()
  projectCommunityWsEventToDb(db.queryClient, {
    type: "community:message.create",
    channelId: "dm_1",
    profiles: [author, stranger],
    message: messageResourceFixture({
      id: "approval-stranger",
      channelId: "dm_1",
      authorId: author.id,
      authorName: author.name,
      authorAvatarVersion: 0,
      approval: {
        friendshipId: "fr_stranger",
        status: "pending",
        waitingOn: "you",
        otherProfile: { id: stranger.id, name: stranger.name, discriminator: stranger.discriminator, image: null, avatarVersion: 0 },
        botProfile: { id: author.id, name: author.name, discriminator: author.discriminator, image: null, avatarVersion: 0 },
      },
    }),
  })
  expect(db.collections.profiles.get(stranger.id)).toMatchObject({ id: stranger.id, name: "Bruce", discriminator: "3303" })
})

describe("decision card responder preservation in community-db sync", () => {
  it("preserves hydrated out-of-window responders across unchecked snapshots and appends live committed replies", async () => {
    const { buildDecisionCardEmbed, extractDecisionCardFromEmbeds } = await import("@alook/shared")
    const db = await registry()
    const baseEmbed = buildDecisionCardEmbed(
      {
        summary: "Confirm ship",
        questions: [
          {
            id: "q1",
            question: "Ship?",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          },
        ],
      },
      [
        { userId: "u_gus", handle: "@gus#1813" },
        { userId: "u_alice", handle: "@alice#0001" },
      ],
    )
    const hydratedEmbed = { ...baseEmbed, respondedUserIds: ["u_gus"] }
    const channel = channelResourceFixture({ id: "c1", type: "dm", serverId: null })
    const cardMsg = messageResourceFixture({
      id: "card_1",
      channelId: "c1",
      authorId: "bot_evan",
      embeds: [hydratedEmbed],
    })
    await publishCommunityResourceBundle(
      db.queryClient,
      fullResourceBundleFixture("viewer", [], [channel], [cardMsg]),
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      [{ id: cardMsg.id, channelId: channel.id }],
    )
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus"])

    // Unchecked snapshot (respondedUserIds omitted) arrives for the same card — must NOT wipe u_gus.
    const uncheckedCard = messageResourceFixture({
      id: "card_1",
      channelId: "c1",
      authorId: "bot_evan",
      embeds: [baseEmbed],
    })
    await publishCommunityResourceBundle(
      db.queryClient,
      fullResourceBundleFixture("viewer", [], [channel], [uncheckedCard]),
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      [{ id: uncheckedCard.id, channelId: channel.id }],
    )
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus"])

    // Live committed reply from u_alice arrives in the same channel — appends u_alice.
    const aliceProfile = profileResourceFixture({ id: "u_alice", name: "alice" })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:message.create",
      channelId: "c1",
      profiles: [aliceProfile],
      message: messageResourceFixture({
        id: "reply_alice",
        channelId: "c1",
        authorId: "u_alice",
        authorName: "alice",
        replyToId: "card_1",
      }),
    })
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice"])

    // Self-reply by card author and cross-channel reply must NOT be counted.
    const botProfile = profileResourceFixture({ id: "bot_evan", name: "Evan You" })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:message.create",
      channelId: "c1",
      profiles: [botProfile],
      message: messageResourceFixture({
        id: "reply_self",
        channelId: "c1",
        authorId: "bot_evan",
        authorName: "Evan You",
        replyToId: "card_1",
      }),
    })
    const otherProfile = profileResourceFixture({ id: "u_other", name: "other" })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:message.create",
      channelId: "c_other",
      profiles: [otherProfile],
      message: messageResourceFixture({
        id: "reply_cross",
        channelId: "c_other",
        authorId: "u_other",
        authorName: "other",
        replyToId: "card_1",
      }),
    })
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice"])

    // Optimistic dismiss marks viewerDismissed, survives unchecked snapshot, and rolls back without dropping responders.
    const dismissSnapshot = markDecisionCardDismissedOptimistically(db, "card_1")
    expect(dismissSnapshot).toBeDefined()
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.viewerDismissed).toBe(true)
    await publishCommunityResourceBundle(
      db.queryClient,
      fullResourceBundleFixture("viewer", [], [channel], [uncheckedCard]),
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      [{ id: uncheckedCard.id, channelId: channel.id }],
    )
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.viewerDismissed).toBe(true)
    restoreDecisionCardDismissedOptimistically(db, dismissSnapshot!)
    const restoredCard = extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card
    expect(restoredCard?.viewerDismissed).toBe(false)
    expect(restoredCard?.respondedUserIds).toEqual(["u_gus", "u_alice"])

    // Optimistic responder marks viewer responded, skips author/missing targets, and rolls back only this viewer without dropping concurrent peer replies.
    expect(markDecisionCardRespondedOptimistically(db, "missing_card", "u_bob")).toBeUndefined()
    expect(markDecisionCardRespondedOptimistically(db, "card_1", "bot_evan")).toBeUndefined()
    const responderSnapshot = markDecisionCardRespondedOptimistically(db, "card_1", "u_bob")
    expect(responderSnapshot).toMatchObject({ messageId: "card_1", responderUserId: "u_bob" })
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice", "u_bob"])
    const carolProfile = profileResourceFixture({ id: "u_carol", name: "carol" })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:message.create",
      channelId: "c1",
      profiles: [carolProfile],
      message: messageResourceFixture({
        id: "reply_carol",
        channelId: "c1",
        authorId: "u_carol",
        authorName: "carol",
        replyToId: "card_1",
      }),
    })
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice", "u_carol", "u_bob"])
    restoreDecisionCardRespondedOptimistically(db, responderSnapshot!)
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice", "u_carol"])

    // Same-account two-device race: Device A marks Bob optimistically, Device B's confirmed WS reply lands, then Device A fails and rolls back -> Bob stays responded.
    const bobSecondDeviceSnapshot = markDecisionCardRespondedOptimistically(db, "card_1", "u_bob")
    expect(bobSecondDeviceSnapshot).toMatchObject({ messageId: "card_1", responderUserId: "u_bob" })
    const bobProfile = profileResourceFixture({ id: "u_bob", name: "bob" })
    projectCommunityWsEventToDb(db.queryClient, {
      type: "community:message.create",
      channelId: "c1",
      profiles: [bobProfile],
      message: messageResourceFixture({
        id: "reply_bob_device_b",
        seq: 11,
        channelId: "c1",
        authorId: "u_bob",
        authorName: "bob",
        replyToId: "card_1",
      }),
    })
    restoreDecisionCardRespondedOptimistically(db, bobSecondDeviceSnapshot!)
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice", "u_carol", "u_bob"])

    // Authoritative server snapshot confirming a responder also protects against a stale pending rollback even without the reply row in local window.
    const daveSnapshot = markDecisionCardRespondedOptimistically(db, "card_1", "u_dave")
    expect(daveSnapshot).toMatchObject({ messageId: "card_1", responderUserId: "u_dave" })
    const authoritativeWithDave = messageResourceFixture({
      id: "card_1",
      channelId: "c1",
      authorId: "bot_evan",
      embeds: [{ ...baseEmbed, respondedUserIds: ["u_gus", "u_alice", "u_carol", "u_bob", "u_dave"] }],
    })
    await publishCommunityResourceBundle(
      db.queryClient,
      fullResourceBundleFixture("viewer", [], [channel], [authoritativeWithDave]),
      { token: captureCommunityLiveSnapshotToken(db.queryClient) },
      [{ id: authoritativeWithDave.id, channelId: channel.id }],
    )
    restoreDecisionCardRespondedOptimistically(db, daveSnapshot!)
    expect(extractDecisionCardFromEmbeds(db.collections.messages.get("card_1")?.embeds).card?.respondedUserIds).toEqual(["u_gus", "u_alice", "u_carol", "u_bob", "u_dave"])
  })
})

describe("revision tracking and typing membership lookup", () => {
  it("keeps revision tracking mutable without O(N^2) map clones and looks up typing membership in O(1)", async () => {
    const db = await registry()

    let mapEntriesIterated = 0
    const origMapIter = Map.prototype[Symbol.iterator]
    const spyIter = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (this: Map<unknown, unknown>) {
      mapEntriesIterated += this.size
      return origMapIter.call(this)
    })

    const batchEntriesCopied: number[] = []
    try {
      for (let batch = 0; batch < 4; batch++) {
        const beforeEntries = mapEntriesIterated
        for (let i = 0; i < 500; i++) {
          const idx = batch * 500 + i
          projectCommunityWsEventToDb(db.queryClient, {
            type: WS_EVENTS.MEMBER_UPDATE,
            serverId: "srv-1",
            memberId: `mem-${idx}`,
            userId: `u-${idx}`,
            changes: { role: "member" },
          } as CommunityWsEvent, BUSINESS_SCHEMA_VERSION)
        }
        batchEntriesCopied.push(mapEntriesIterated - beforeEntries)
      }
    } finally {
      spyIter.mockRestore()
    }

    const memberRows = Array.from({ length: 1000 }, (_, i) => ({
      id: serverMembershipKey("srv-scan", `u-scan-${i}`),
      serverId: "srv-scan",
      userId: `u-scan-${i}`,
      memberId: `m-scan-${i}`,
      role: "member" as const,
      viewer: i === 0,
      nickname: null,
    }))
    await writeCommunityCollectionRows(db, "serverMemberships", memberRows, (r) => r.id)
    await writeCommunityCollectionRows(db, "channels", [
      canonicalChannelRow({
        id: "ch-scan",
        serverId: "srv-scan",
        type: "text",
        name: "general",
        topic: "",
        categoryId: null,
        parentChannelId: null,
        parentMessageId: null,
        creatorId: "u-scan-0",
        position: 0,
        archived: false,
        createdAt: "2026-11-26T00:00:00.000Z",
        lastMessageAt: null,
        messageCount: 0,
      }),
    ], (r) => r.id)

    let someIterations = 0
    const origSome = Array.prototype.some
    const someSpy = vi.spyOn(Array.prototype, "some").mockImplementation(function (
      this: unknown[],
      fn: (value: unknown, index: number, arr: unknown[]) => unknown,
      thisArg?: unknown,
    ) {
      return origSome.call(this, (value, index, arr) => {
        someIterations += 1
        return fn.call(thisArg, value, index, arr)
      })
    })
    const membershipGetSpy = vi.spyOn(db.collections.serverMemberships, "get")
    try {
      const present = getCanonicalCommunityTypingMembership(db.queryClient, "ch-scan", "u-scan-999")
      expect(present).toBe(true)
      expect(mapEntriesIterated).toBe(0)
      expect(batchEntriesCopied).toEqual([0, 0, 0, 0])
      expect(someIterations).toBe(0)
      expect(membershipGetSpy).toHaveBeenCalledWith(serverMembershipKey("srv-scan", "u-scan-999"))
    } finally {
      someSpy.mockRestore()
      membershipGetSpy.mockRestore()
    }
  })

  it("ingests included.groupDms from attention snapshots and patches memberCount and memberPreviewIds onto channels", async () => {
    const db = await registry()
    const snapshot = AccountAttentionSnapshotSchema.parse({
      scopes: [{
        scopeId: "grp12345",
        channelId: "grp12345",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 3,
        unreadCount: 2,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
      included: {
        servers: [],
        channels: [],
        dms: [],
        groupDms: [{
          id: "grp12345",
          name: "Launch Crew",
          creatorId: "u2",
          memberCount: 3,
          memberPreviewIds: ["viewer", "u2", "u3"],
          lastMessageAt: "2026-10-28T00:00:00.000Z",
          lastUnreadSeq: 3,
        }],
        profiles: [
          { userId: "viewer", name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 },
          { userId: "u2", name: "Alice", discriminator: "0002", avatar: null, avatarVersion: 0 },
          { userId: "u3", name: "Bob", discriminator: "0003", avatar: null, avatarVersion: 0 },
        ],
        messages: [],
      },
      resources: {
        viewerId: "viewer",
        servers: [],
        serverMemberships: [],
        channels: [channelResourceFixture({
          id: "grp12345",
          serverId: null,
          name: "Launch Crew",
          type: "group_dm",
          creatorId: "u2",
          lastMessageAt: "2026-10-28T00:00:00.000Z",
        })],
        memberships: [{ channelId: "grp12345", userId: "viewer", relation: "access", source: "added" }],
        profiles: [
          { id: "viewer", name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 },
          { id: "u2", name: "Alice", discriminator: "0002", avatar: null, avatarVersion: 0 },
          { id: "u3", name: "Bob", discriminator: "0003", avatar: null, avatarVersion: 0 },
        ],
        messages: [],
      },
    })

    ingestAttentionSnapshot(db, snapshot)

    expect(db.collections.attentionScopes.get("grp12345")).toMatchObject({
      scopeId: "grp12345",
      ordinaryUnread: true,
      lastUnreadSeq: 3,
      unreadCount: 2,
    })
    expect(db.collections.channels.get("grp12345")).toMatchObject({
      id: "grp12345",
      type: "group_dm",
      name: "Launch Crew",
      memberCount: 3,
      memberPreviewIds: ["viewer", "u2", "u3"],
    })
  })

  it("retains confirmed thread summary when a single-message read omits thread", async () => {
    const db = await registry()
    const thread = {
      id: "th-1",
      name: "Follow up",
      messageCount: 2,
      lastReplyAt: "2026-10-08T00:05:00.000Z",
      participants: [{ id: "peer", name: "Peer", avatar: null, avatarVersion: 0 }],
    }
    const base = {
      id: "opener-1",
      channelId: "c1",
      type: "chat" as const,
      authorId: "peer",
      clientNonce: "nonce-1",
      seq: 5,
      content: "Thread opener",
    }

    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...base, thread }]))
    expect(db.collections.messages.get("opener-1")?.thread).toEqual(thread)

    // Single-message read (e.g. ThreadOpener GET /messages/:id) omits `thread`.
    ingestMessages(db, "c1", messageSeedFixture("c1", [base]))
    expect(db.collections.messages.get("opener-1")?.thread).toEqual(thread)

    // Revoked/deleted thread must not be resurrected by an incomplete read.
    db.runtime.ws.actions.revokeChannelAccess(null, thread.id)
    ingestMessages(db, "c1", messageSeedFixture("c1", [base]))
    expect(db.collections.messages.get("opener-1")?.thread).toBeUndefined()

    // Re-seed and verify a different author does not inherit the previous thread summary.
    db.runtime.ws.actions.rememberChannelAccess(null, thread.id, "c1")
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...base, thread }]))
    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...base, authorId: "other" }]))
    expect(db.collections.messages.get("opener-1")?.thread).toBeUndefined()
  })

  it("does not mirror retained previous.thread back into channels and roll back a fresher lastMessageAt", async () => {
    const db = await registry()
    const staleAt = "2026-10-08T00:05:00.000Z"
    const freshAt = "2026-10-08T00:10:00.000Z"
    const newerIncomingAt = "2026-10-08T00:12:00.000Z"

    await writeCommunityCollectionRows(db, "channels", [
      canonicalChannelRow({
        id: "c1",
        serverId: "s1",
        name: "general",
        type: "text",
        topic: "",
        position: 0,
        creatorId: "viewer",
        parentChannelId: null,
        parentMessageId: null,
        categoryId: null,
        archived: false,
        messageCount: 1,
        createdAt: "2026-10-08T00:00:00.000Z",
        lastMessageAt: staleAt,
      }),
      canonicalChannelRow({
        id: "th-1",
        serverId: "s1",
        name: "fallback-0",
        type: "thread",
        topic: "",
        position: 0,
        creatorId: "peer",
        parentChannelId: "c1",
        parentMessageId: "opener-1",
        categoryId: null,
        archived: false,
        messageCount: 1,
        createdAt: "2026-10-08T00:01:00.000Z",
        lastMessageAt: staleAt,
      }),
    ], (row) => row.id)

    const staleThread = {
      id: "th-1",
      name: "fallback-0",
      messageCount: 1,
      lastReplyAt: staleAt,
      participants: [{ id: "peer", name: "Peer", avatar: null, avatarVersion: 0 }],
    }
    const base = {
      id: "opener-1",
      channelId: "c1",
      type: "chat" as const,
      authorId: "peer",
      clientNonce: "nonce-1",
      seq: 5,
      content: "Thread opener",
    }

    ingestMessages(db, "c1", messageSeedFixture("c1", [{ ...base, thread: staleThread }]))
    await Promise.resolve()
    await Promise.resolve()

    // Simulate a sidebar refresh writing a fresher channel row, followed by ingesting the opener omitting `thread`.
    await writeCommunityCollectionRows(db, "channels", [
      canonicalChannelRow({
        ...db.collections.channels.get("th-1")!,
        messageCount: 2,
        lastMessageAt: freshAt,
      }),
    ], (row) => row.id)

    ingestMessages(db, "c1", messageSeedFixture("c1", [base]))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(db.collections.messages.get("opener-1")?.thread).toEqual(staleThread)
    expect(db.collections.channels.get("th-1")?.lastMessageAt).toBe(freshAt)
    expect(db.collections.channels.get("th-1")?.messageCount).toBe(2)

    // Genuine incoming thread payloads still mirror forward into `channels`.
    ingestMessages(db, "c1", messageSeedFixture("c1", [{
      ...base,
      thread: { ...staleThread, messageCount: 3, lastReplyAt: newerIncomingAt },
    }]))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(db.collections.channels.get("th-1")?.lastMessageAt).toBe(newerIncomingAt)
    expect(db.collections.channels.get("th-1")?.messageCount).toBe(3)
  })

  it("requests attention reconcile on soft-delete in a passiveUnread-only scope and clears mention-only scopes when dismissed", async () => {
    const db = await registry()
    ingestAttentionSnapshot(db, {
      included: { servers: [], channels: [], dms: [], profiles: [], messages: [] },
      resources: resourceBundleFixture({ viewerId: db.accountId! }),
      scopes: [
        {
          scopeId: "ch-muted",
          channelId: "ch-muted",
          serverId: "s1",
          parentChannelId: null,
          ordinaryUnread: false,
          passiveUnread: true,
          lastUnreadSeq: 2,
          lastAttentionSeq: null,
          attentionCount: 0,
        },
        {
          scopeId: "th-mention",
          channelId: "th-mention",
          serverId: "s1",
          parentChannelId: "forum-1",
          ordinaryUnread: false,
          lastUnreadSeq: 4,
          lastAttentionSeq: 4,
          attentionCount: 1,
        },
      ],
      items: [
        {
          id: "mention:men-1",
          kind: "mention",
          sourceId: "men-1",
          scopeId: "th-mention",
          messageId: "m-mention",
          actorUserId: "peer",
          createdAt: "2026-10-08T00:02:00.000Z",
        },
      ],
      limit: 100,
      truncated: false,
    })

    // Soft-deleting a message in a passiveUnread-only channel requires attention reconciliation.
    const needsReconcile = applySoftDeletedMessageToDb(db, {
      channelId: "ch-muted",
      messageId: "m-passive",
      deletedAt: "2026-10-08T00:05:00.000Z",
    })
    expect(needsReconcile).toBe(true)

    // Dismissing the only mention on a mentionScopeRows-only non-participating thread clears the scope optimistically.
    removeAttentionItemsOptimistically(db, (item) => item.id === "mention:men-1")
    expect(db.collections.attentionScopes.get("th-mention")).toBeUndefined()
  })

  it("batches channel lastMessageAt patches inside community:message.create and keeps revision fencing when lastMessageAt is unchanged", async () => {
    const db = await registry()
    const createdAt = "2026-10-09T00:05:00.000Z"
    const staleAt = "2026-10-09T00:01:00.000Z"
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s-batch",
      name: "Batch Server",
      categories: [{
        id: "cat-1",
        name: "General",
        channels: [{ id: "ch-batch", name: "general", lastMessageAt: createdAt }],
      }],
    }))
    const batchSpy = vi.spyOn(notifyManager, "batch")
    const channelWrites: unknown[] = []
    const chSub = db.collections.channels.subscribeChanges((batch) => {
      channelWrites.push(...batch)
    }, { includeInitialState: false })
    const olderSnapshotToken = captureCommunityLiveSnapshotToken(db.queryClient)
    try {
      // Event with identical lastMessageAt: runs inside notifyManager.batch, performs 0 channel row rewrites,
      // yet still records the revision fence against older HTTP snapshots.
      projectCommunityWsEventToDb(db.queryClient, {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch-batch",
        message: messageResourceFixture({
          id: "m-same-ts",
          channelId: "ch-batch",
          seq: 10,
          authorId: "peer-1",
          content: "same timestamp",
          createdAt,
        }),
        profiles: [profileResourceFixture({ id: "peer-1", name: "Peer" })],
      })
      expect(batchSpy).toHaveBeenCalled()
      expect(channelWrites).toHaveLength(0)

      // Racing older HTTP channel metadata with stale lastMessageAt must NOT overwrite the fenced timestamp.
      publishCommunityChannelFields(
        db.queryClient,
        "ch-batch",
        { lastMessageAt: staleAt },
        { token: olderSnapshotToken },
      )
      expect(db.collections.channels.get("ch-batch")?.lastMessageAt).toBe(createdAt)
    } finally {
      chSub.unsubscribe()
      batchSpy.mockRestore()
    }
  })

  it("projects type=system community:message.create without updating channels.lastMessageAt while type=chat updates it", async () => {
    const db = await registry()
    const priorAt = "2026-10-09T00:01:00.000Z"
    const sysAt = "2026-10-09T00:05:00.000Z"
    const chatAt = "2026-10-09T00:06:00.000Z"
    ingestServerDetail(db, serverDirectoryFixture({
      id: "s-sys",
      name: "System Test Server",
      categories: [{
        id: "cat-sys",
        name: "General",
        channels: [
          { id: "ch-active", name: "active", lastMessageAt: priorAt },
          { id: "ch-empty", name: "empty", lastMessageAt: null },
        ],
      }],
    }))

    const channelWrites: unknown[] = []
    const chSub = db.collections.channels.subscribeChanges((batch) => {
      channelWrites.push(...batch)
    }, { includeInitialState: false })
    try {
      projectCommunityWsEventToDb(db.queryClient, {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch-active",
        message: messageResourceFixture({
          id: "m-sys-active",
          channelId: "ch-active",
          type: "system",
          seq: 2,
          authorId: "bot-1",
          content: "Sent DM to @Alice#1234: hi",
          createdAt: sysAt,
        }),
        profiles: [profileResourceFixture({ id: "bot-1", name: "Alli", kind: "bot" })],
      })
      projectCommunityWsEventToDb(db.queryClient, {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch-empty",
        message: messageResourceFixture({
          id: "m-sys-empty",
          channelId: "ch-empty",
          type: "system",
          systemKind: "thread",
          seq: 1,
          authorId: "peer-1",
          content: "Started a thread",
          createdAt: sysAt,
        }),
        profiles: [profileResourceFixture({ id: "peer-1", name: "Peer" })],
      })

      expect(db.collections.messages.get("m-sys-active")?.type).toBe("system")
      expect(db.collections.messages.get("m-sys-empty")?.type).toBe("system")
      expect(db.collections.channels.get("ch-active")?.lastMessageAt).toBe(priorAt)
      expect(db.collections.channels.get("ch-empty")?.lastMessageAt).toBeNull()
      expect(channelWrites).toHaveLength(0)

      projectCommunityWsEventToDb(db.queryClient, {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch-active",
        message: messageResourceFixture({
          id: "m-chat-active",
          channelId: "ch-active",
          type: "chat",
          seq: 3,
          authorId: "peer-1",
          content: "Real message",
          createdAt: chatAt,
        }),
        profiles: [profileResourceFixture({ id: "peer-1", name: "Peer" })],
      })
      projectCommunityWsEventToDb(db.queryClient, {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: "ch-empty",
        message: messageResourceFixture({
          id: "m-chat-empty",
          channelId: "ch-empty",
          type: "chat",
          seq: 2,
          authorId: "peer-1",
          content: "First real message",
          createdAt: chatAt,
        }),
        profiles: [profileResourceFixture({ id: "peer-1", name: "Peer" })],
      })

      expect(db.collections.channels.get("ch-active")?.lastMessageAt).toBe(chatAt)
      expect(db.collections.channels.get("ch-empty")?.lastMessageAt).toBe(chatAt)
    } finally {
      chSub.unsubscribe()
    }
  })
})
