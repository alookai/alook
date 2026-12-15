/// <reference types="@cloudflare/vitest-plugin/types" />

import type { WebDbRuntimeEnv } from "./runtime-env"
import { env } from "cloudflare:workers"
import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, CommunityForumSidebarEnvelopeSchema, CommunityForumSidebarChannelSummarySchema } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { hydrateAttentionResources, readCommunityResourceBundle } from "@alook/api/services"

const runtimeEnv = env as unknown as WebDbRuntimeEnv

describe("Web D1 and storage bindings runtime", () => {
  it("hydrates an actual unread DM projection into full current scoped resources", async () => {
    const db = createDb(runtimeEnv.DB)
    const sender = await queries.user.createUser(db, { name: "AttentionSender", email: `${crypto.randomUUID()}@runtime.test` })
    const viewer = await queries.user.createUser(db, { name: "AttentionViewer", email: `${crypto.randomUUID()}@runtime.test` })
    const dm = await queries.communityDm.createOrGetDM(db, { userId1: sender.id, userId2: viewer.id })
    const message = await queries.communityMessage.createMessage(db, { channelId: dm.id, authorId: sender.id, authorKind: "human", content: "Current unread resource", clientNonce: "private-sender-nonce" })
    const projection = await queries.communityAttention.getAccountAttentionProjection(db, viewer.id)
    const snapshot = await hydrateAttentionResources(db, viewer.id, projection)
    expect(snapshot.scopes.some(row => row.channelId === dm.id && row.ordinaryUnread)).toBe(true)
    expect(snapshot.resources.viewerId).toBe(viewer.id)
    expect(snapshot.resources.channels.find(row => row.id === dm.id)).toMatchObject({ type: "dm", serverId: null, categoryId: null, topic: "", messageCount: 1 })
    const actual = await readCommunityResourceBundle(db, viewer.id, { channelIds: [dm.id], messageIds: [message.id] })
    expect(actual.messages).toHaveLength(1)
    expect(actual.messages[0]).toMatchObject({ channelId: dm.id, id: message.id, replyToId: null, clientNonce: null, attachments: [] })
    const authorRead = await readCommunityResourceBundle(db, sender.id, { channelIds: [dm.id], messageIds: [message.id] })
    expect(authorRead.messages[0]).toMatchObject({ id: message.id, authorId: sender.id, clientNonce: "private-sender-nonce" })
    expect(actual.profiles.find(row => row.id === sender.id)).toMatchObject({ name: "AttentionSender", avatar: null, avatarVersion: 0 })
    expect(actual.memberships).toEqual([{ channelId: dm.id, userId: viewer.id, relation: "access", source: "added" }])
    expect(Object.keys(actual.messages[0])).not.toContain("resourceComplete")
  })

  it("rejects unauthorized resource scope before a faulted message D1 table is opened", async () => {
    const db = createDb(runtimeEnv.DB)
    const [sender, peer, stranger] = await Promise.all(["Sender", "Peer", "Stranger"].map(name => queries.user.createUser(db, { name, email: `${crypto.randomUUID()}@runtime.test` })))
    const dm = await queries.communityDm.createOrGetDM(db, { userId1: sender.id, userId2: peer.id })
    await runtimeEnv.DB.prepare("ALTER TABLE community_message RENAME TO community_message_resource_unavailable").run()
    try {
      await expect(readCommunityResourceBundle(db, stranger.id, { channelIds: [dm.id], messageIds: ["missing"] })).rejects.toThrow("Attention access changed")
      const failure = await readCommunityResourceBundle(db, peer.id, { channelIds: [dm.id], messageIds: ["missing"] }).then(
        () => { throw new Error("Expected message-table failure") },
        error => error as unknown,
      )
      const causes: string[] = []
      const seen = new Set<unknown>()
      for (let cause: unknown = failure; cause && typeof cause === "object" && !seen.has(cause);) {
        seen.add(cause)
        if ("message" in cause && typeof cause.message === "string") causes.push(cause.message)
        cause = "cause" in cause ? cause.cause : undefined
      }
      expect(causes.join("\n")).toContain("no such table: community_message")
    } finally {
      await runtimeEnv.DB.prepare("ALTER TABLE community_message_resource_unavailable RENAME TO community_message").run()
    }
    await expect(readCommunityResourceBundle(db, peer.id, { channelIds: [dm.id], messageIds: ["missing"] })).rejects.toThrow("Requested message resource missing from scope")
  })

  it("closes actual Forum sidebar references over full D1 resources and notify membership", async () => {
    const db = createDb(runtimeEnv.DB)
    const viewer = await queries.user.createUser(db, { name: "ForumViewer", email: `${crypto.randomUUID()}@runtime.test` })
    const { server, ownerMember } = await queries.communityServer.createServer(db, { name: "Current Forum", ownerId: viewer.id })
    const forum = await queries.communityChannel.createChannel(db, { serverId: server.id, name: "Forum", type: "forum", creatorId: viewer.id })
    const threadId = crypto.randomUUID()
    const opener = await queries.communityMessage.createMessage(db, { channelId: forum.id, authorId: viewer.id, authorKind: "human", content: "Full opener",
      forumThread: { id: threadId, serverId: server.id, name: "Current post" } })
    const now = Date.now()
    const projection = await queries.communityThread.listParticipatingForumThreads(db, { parentChannelIds: [forum.id], userId: viewer.id, activeAfter: new Date(now - 72 * 60 * 60 * 1000).toISOString(), limitPerParent: 5 })
    expect(projection.canonical.map(row => row.id)).toEqual([threadId])
    const resources = await readCommunityResourceBundle(db, viewer.id, { channelIds: [forum.id, threadId], messageIds: [opener.id], serverIds: [server.id] })
    const canonicalChannels = projection.canonical.map(row => CommunityForumSidebarChannelSummarySchema.strip().parse({ ...row, unread: false, expiresAt: new Date(Date.parse(row.activityAt) + 72 * 60 * 60 * 1000).toISOString() }))
    const value = { schemaVersion: BUSINESS_SCHEMA_VERSION, serverId: server.id, channels: canonicalChannels, canonicalChannels,
      retainedChannel: null, retainedDisposition: null, resources, serverNow: new Date(now).toISOString() }
    expect(CommunityForumSidebarEnvelopeSchema.parse(value)).toEqual(value)
    expect(resources.serverMemberships).toEqual([{ serverId: server.id, userId: viewer.id, memberId: ownerMember.id, role: "owner" }])
    expect(resources.memberships).toContainEqual({ channelId: threadId, userId: viewer.id, relation: "notify", source: "spoke" })
    expect(resources.messages[0]).toMatchObject({ id: opener.id, channelId: forum.id, attachments: [], replyToId: null })
    for (const broken of [
      { ...value, schemaVersion: BUSINESS_SCHEMA_VERSION - 1 },
      { ...value, resources: { ...resources, messages: [] } },
      { ...value, resources: { ...resources, memberships: resources.memberships.filter(row => row.relation !== "notify") } },
    ]) expect(CommunityForumSidebarEnvelopeSchema.safeParse(broken).success).toBe(false)
  })

  it("loads production migrations and local storage bindings", async () => {
    const schema = await runtimeEnv.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    ).bind("community_machine").first<{ name: string }>()
    expect(schema?.name).toBe("community_machine")

    const r2Key = `runtime/${crypto.randomUUID()}`
    await runtimeEnv.COMMUNITY_MEDIA.put(r2Key, "runtime media")
    await expect((await runtimeEnv.COMMUNITY_MEDIA.get(r2Key))!.text()).resolves.toBe("runtime media")
    await runtimeEnv.COMMUNITY_MEDIA.delete(r2Key)

    const kvKey = `runtime:${crypto.randomUUID()}`
    await runtimeEnv.CACHE_KV.put(kvKey, "runtime cache")
    await expect(runtimeEnv.CACHE_KV.get(kvKey)).resolves.toBe("runtime cache")
    await runtimeEnv.CACHE_KV.delete(kvKey)
  })
})
