import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION, communityChannelResourceFromStorage, CommunityMessageAttachmentSchema, CommunityResourceProfileSchema, CommunityChannelResourceSchema, CommunityMessageResourceSchema } from "../src"
import { communityResourceChannelFixture, communityResourceMessageFixture } from "./community-ws-events.fixtures"
import { COMMUNITY_CONTRACT_HEADER, requestsCommunityContract } from "../src/community/contract"
import { CommunityMessageResourcesSchema, CommunityMessageReadSchema, CommunityMessagePostedSchema, communityMessageProfileIds, CommunityConversationEntryReadSchema, communityReadSchemas, type CommunityChannelResource, parseChannelRefDestination, parsePositiveSeqParam, parseCommunityMessageWindow, buildSinceResponse, groupAttachmentsWithUrls } from "../src/community/resources"

describe("current community resources", () => {
  it("accepts only the exact current read contract", () => {
    const body = { contractVersion: BUSINESS_SCHEMA_VERSION, channelId: "channel", changed: true, targetSeq: 7, revision: 9 }
    expect(communityReadSchemas().readAdvance.parse(body)).toEqual(body)
    for (const version of [undefined, 1, 2, 3, BUSINESS_SCHEMA_VERSION - 1, BUSINESS_SCHEMA_VERSION + 1]) {
      expect(() => communityReadSchemas(version === undefined ? 0 : version)).toThrow("protocol mismatch")
      expect(communityReadSchemas().readAdvance.safeParse({ ...body, contractVersion: version }).success).toBe(false)
    }
  })
  it.each([undefined, "1", "2", "02", "3", String(BUSINESS_SCHEMA_VERSION), `0${BUSINESS_SCHEMA_VERSION}`])("requires exact header %s", version => {
    expect(requestsCommunityContract(new Headers(version === undefined ? {} : { [COMMUNITY_CONTRACT_HEADER]: version }))).toBe(version === String(BUSINESS_SCHEMA_VERSION))
  })
  it.each(["text", "forum", "thread", "dm"] as const)("requires complete current %s channel facts", type => {
    const value = { ...communityResourceChannelFixture, type }
    expect(CommunityChannelResourceSchema.parse(value)).toEqual(value)
    for (const key of Object.keys(value)) {
      const partial: Record<string, unknown> = { ...value }; delete partial[key]
      expect(CommunityChannelResourceSchema.safeParse(partial).success).toBe(false)
    }
    for (const fields of [{ archived: 0 }, { topic: null }, { messageCount: -1 }, { position: Infinity }]) {
      expect(CommunityChannelResourceSchema.safeParse({ ...value, ...fields }).success).toBe(false)
    }
    expect(CommunityChannelResourceSchema.parse({ ...value, resourceComplete: true })).toEqual(value)
  })
  it("rejects incomplete committed messages and old attachment formats", () => {
    const value = communityResourceMessageFixture.message
    for (const key of ["id", "channelId", "seq", "authorId", "createdAt", "content", "replyToId", "clientNonce", "attachments"]) {
      const partial: Record<string, unknown> = { ...value }; delete partial[key]
      expect(CommunityMessageResourceSchema.safeParse(partial).success).toBe(false)
    }
    expect(CommunityMessageResourceSchema.safeParse({ ...value, attachments: [{ kind: "file", name: "file", url: "/file", size: "1 KB" }] }).success).toBe(false)
  })
})

describe("canonical reply resources", () => {
  it("accepts one full same-channel reply target and rejects unrelated or duplicated rows", () => {
    const target = { ...communityResourceMessageFixture.message, id: "target", replyToId: null }
    const message = { ...target, id: "root", replyToId: target.id }
    const value = { contractVersion: BUSINESS_SCHEMA_VERSION, channelId: message.channelId, message, relatedMessages: [target], profiles: communityResourceMessageFixture.profiles }
    expect(CommunityMessageReadSchema.parse(value)).toEqual(value)
    for (const relatedMessages of [
      [{ ...target, channelId: "foreign" }], [{ ...target, id: "unrelated" }], [target, target], [message],
      [target, { ...target, id: "second-level" }],
    ]) expect(CommunityMessageReadSchema.safeParse({ ...value, relatedMessages }).success).toBe(false)
    expect(CommunityMessageReadSchema.safeParse({ ...value, channelId: "foreign" }).success).toBe(false)
  })
})

describe("conversation entry resource", () => {
  const entry = () => ({
    contractVersion: BUSINESS_SCHEMA_VERSION,
    channelId: communityResourceChannelFixture.id,
    viewerId: "viewer", peer: null,
    channel: communityResourceChannelFixture,
    access: { channelId: communityResourceChannelFixture.id, canRead: true, canSend: true, canCreateDiscussion: false },
    readState: { channelId: communityResourceChannelFixture.id, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 },
    messages: [], profiles: [],
    page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 0 },
    surfaceReceipt: { channelId: communityResourceChannelFixture.id, surfaceKind: "channel" },
    readStateRevision: 0, newBoundary: { afterSeq: 0, target: null }, selection: { reason: "tail", anchorMessageId: null },
  })


  const forumEntry = () => {
    const value = entry()
    const channel: CommunityChannelResource = { ...value.channel, type: "forum" }
    const child = { ...channel, id: "child", type: "thread" as const, parentChannelId: channel.id, parentMessageId: "opener" }
    const opener = { ...communityResourceMessageFixture.message, id: "opener", channelId: channel.id }
    const message = { ...opener, id: "reply", channelId: child.id }
    return { ...value, channel, surfaceReceipt: { ...value.surfaceReceipt, surfaceKind: "forum" }, forumFeed: {
      contractVersion: BUSINESS_SCHEMA_VERSION, channelId: channel.id, channel, threads: [child],
      included: { messages: [opener, message], tags: [{ messageId: "opener", tag: "tag" }], participantCounts: [{ channelId: child.id, count: 1 }],
        profiles: [...communityResourceMessageFixture.profiles, { id: "peer", name: "Peer", discriminator: "1234", avatar: null, avatarVersion: 0 }],
        members: [{ channelId: child.id, userId: "peer", relation: "notify", source: "added", isCreator: false, role: null, memberId: null }] },
      page: { nextCursor: null, hasMore: false },
    } }
  }

  it("accepts a complete forum entry with opener, child messages and matching notification profiles", () => {
    const value = forumEntry()
    expect(CommunityConversationEntryReadSchema.parse(value)).toEqual(value)
  })

  it.each(["feed-server", "thread-parent", "thread-server", "message", "tag", "count", "member-channel", "member-relation", "member-profile"] as const)("rejects foreign forum included scope: %s", kind => {
    const value = forumEntry()
    const feed = value.forumFeed
    if (kind === "feed-server") feed.channel = { ...feed.channel, serverId: "foreign" }
    if (kind === "thread-parent") feed.threads[0].parentChannelId = "foreign"
    if (kind === "thread-server") feed.threads[0].serverId = "foreign"
    if (kind === "message") feed.included.messages[1].channelId = "foreign"
    if (kind === "tag") feed.included.tags[0].messageId = "foreign"
    if (kind === "count") feed.included.participantCounts[0].channelId = "foreign"
    if (kind === "member-channel") feed.included.members[0].channelId = "foreign"
    if (kind === "member-relation") feed.included.members[0].relation = "access"
    if (kind === "member-profile") feed.included.profiles = []
    const result = CommunityConversationEntryReadSchema.safeParse(value)
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.some(issue => issue.code === "custom" && issue.path[0] === "forumFeed")).toBe(true)
  })

  it("preserves a confirmed empty entry without inventing a read pointer", () => {
    const value = entry()
    expect(CommunityConversationEntryReadSchema.parse(value)).toEqual(value)
    const asOrdinaryMessages = communityReadSchemas().messages.parse(value)
    expect(asOrdinaryMessages).not.toHaveProperty("selection")
    expect(asOrdinaryMessages).not.toHaveProperty("readState")
    expect(asOrdinaryMessages).not.toHaveProperty("viewerId")
  })

  it("qualifies the exact New boundary independently of a later read ACK", () => {
    const target = { id: "unloaded", channelId: communityResourceChannelFixture.id, seq: 9, authorId: communityResourceMessageFixture.message.authorId }
    const value = { ...entry(), readState: { ...entry().readState, lastReadSeq: 20 },
      page: { ...entry().page, latestSeq: 30 }, newBoundary: { afterSeq: 5, target } }
    expect(CommunityConversationEntryReadSchema.parse(value).newBoundary).toEqual(value.newBoundary)
    expect(CommunityConversationEntryReadSchema.parse({ ...value, newBoundary: { afterSeq: 5, target: null } }).newBoundary.target).toBeNull()
    for (const newBoundary of [undefined, { afterSeq: 31, target: null },
      { afterSeq: 5, target: undefined },
      ...[{ ...target, channelId: "foreign" }, { ...target, authorId: "viewer" },
        { ...target, seq: 5 }, { ...target, seq: 31 }, { ...target, authorId: undefined }]
        .map(target => ({ afterSeq: 5, target })),
    ]) expect(CommunityConversationEntryReadSchema.safeParse({ ...value, newBoundary }).success).toBe(false)
    const message = { ...communityResourceMessageFixture.message, id: target.id, channelId: value.channelId,
      seq: target.seq, authorId: target.authorId }
    const loaded = { ...value, messages: [message], profiles: communityResourceMessageFixture.profiles }
    expect(CommunityConversationEntryReadSchema.parse(loaded).newBoundary).toEqual(value.newBoundary)
    const mismatch = CommunityConversationEntryReadSchema.safeParse({ ...loaded, messages: [{ ...message, seq: 10 }] })
    expect(mismatch.success).toBe(false)
    if (!mismatch.success) expect(mismatch.error.issues.some(issue => issue.path[0] === "newBoundary")).toBe(true)
    const forum = forumEntry()
    expect(CommunityConversationEntryReadSchema.safeParse({ ...forum, page: value.page, newBoundary: { afterSeq: 0, target } }).success).toBe(false)
  })

  it("permits authorId === viewerId on work_thread newBoundary.target only for assistant work_turn messages", () => {
    const wtChannel = { ...communityResourceChannelFixture, id: "wt-1", type: "work_thread" as const, serverId: null }
    const wtBase = {
      ...entry(),
      channelId: wtChannel.id,
      channel: wtChannel,
      access: { channelId: wtChannel.id, canRead: true, canSend: true, canCreateDiscussion: false },
      readState: { channelId: wtChannel.id, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 2 },
      page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 5 },
      surfaceReceipt: { channelId: wtChannel.id, surfaceKind: "work_thread" as const },
    }
    const selfTarget = { id: "m-turn", channelId: wtChannel.id, seq: 4, authorId: "viewer" }
    const viewerProfile = { id: "viewer", name: "Owner", discriminator: "0001", avatar: null, avatarVersion: 0 }

    // Unloaded target on work_thread is allowed
    expect(CommunityConversationEntryReadSchema.safeParse({
      ...wtBase,
      newBoundary: { afterSeq: 2, target: selfTarget },
    }).success).toBe(true)

    // Loaded assistant work_turn target (embeds contains kind: "work_turn") is allowed
    const workTurnMsg = {
      ...communityResourceMessageFixture.message,
      id: selfTarget.id,
      channelId: wtChannel.id,
      seq: selfTarget.seq,
      authorId: "viewer",
      clientNonce: null,
      embeds: [{ kind: "work_turn", turnId: "t1", runtime: "claude", status: "completed", blocks: [] }],
    }
    expect(CommunityConversationEntryReadSchema.safeParse({
      ...wtBase,
      messages: [workTurnMsg],
      profiles: [viewerProfile],
      newBoundary: { afterSeq: 2, target: selfTarget },
    }).success).toBe(true)

    // Loaded human prompt (no work_turn embed) on work_thread is rejected
    const humanPromptMsg = {
      ...workTurnMsg,
      embeds: [],
    }
    expect(CommunityConversationEntryReadSchema.safeParse({
      ...wtBase,
      messages: [humanPromptMsg],
      profiles: [viewerProfile],
      newBoundary: { afterSeq: 2, target: selfTarget },
    }).success).toBe(false)

    // Same work_turn embed on ordinary text channel still rejects authorId === viewerId
    const normalChannelBase = {
      ...entry(),
      readState: { ...entry().readState, lastReadSeq: 2 },
      page: { ...entry().page, latestSeq: 5 },
    }
    const normalTarget = { id: "m-normal", channelId: normalChannelBase.channelId, seq: 4, authorId: "viewer" }
    expect(CommunityConversationEntryReadSchema.safeParse({
      ...normalChannelBase,
      messages: [{ ...workTurnMsg, id: normalTarget.id, channelId: normalChannelBase.channelId }],
      profiles: [viewerProfile],
      newBoundary: { afterSeq: 2, target: normalTarget },
    }).success).toBe(false)
  })

  it.each(["channel", "access", "readState", "surfaceReceipt"] as const)("rejects a foreign %s in the entry", (field) => {
    const value = entry()
    const input = { ...value, [field]: { ...value[field], [field === "channel" ? "id" : "channelId"]: "foreign" } }
    expect(() => CommunityConversationEntryReadSchema.parse(input)).toThrow("scope mismatch")
  })

  it("rejects foreign message rows and a mismatching surface before publication", () => {
    const value = entry()
    const message = { ...communityResourceMessageFixture.message, channelId: "foreign" }
    expect(() => CommunityConversationEntryReadSchema.parse({ ...value, messages: [message] })).toThrow("scope mismatch")
    expect(() => CommunityConversationEntryReadSchema.parse({ ...value, surfaceReceipt: { ...value.surfaceReceipt, surfaceKind: "dm" } })).toThrow("surface mismatch")
  })

  it("admits an archived entry only for a tagged, correctly scoped forum opener", () => {
    const base = entry()
    const parent = { ...base.channel, id: "forum", type: "forum" }
    const thread = { id: base.channel.id, name: "Post", messageCount: 0, tags: ["archived"] }
    const opener = { ...communityResourceMessageFixture.message, id: "opener", channelId: parent.id, thread }
    const value = { ...base, parent, opener, profiles: communityResourceMessageFixture.profiles,
      channel: { ...base.channel, type: "thread", archived: true, parentChannelId: parent.id, parentMessageId: opener.id },
      surfaceReceipt: { ...base.surfaceReceipt, surfaceKind: "thread" } }
    expect(CommunityConversationEntryReadSchema.parse(value)).toEqual(value)
    for (const change of [
      { contractVersion: BUSINESS_SCHEMA_VERSION - 1 }, { parent: undefined }, { opener: undefined },
      { parent: { ...parent, type: "text" } }, { parent: { ...parent, archived: true } },
      { parent: { ...parent, serverId: "foreign" } }, { opener: { ...opener, channelId: "foreign" } },
      { opener: { ...opener, thread: { ...thread, id: "other" } } },
      { opener: { ...opener, thread: { ...thread, tags: [] } } },
      { opener: { ...opener, deletedAt: "2026-01-01T00:00:00Z" } },
      { access: { ...base.access, canRead: false } }, { access: { ...base.access, canCreateDiscussion: true } },
    ]) expect(CommunityConversationEntryReadSchema.safeParse({ ...value, ...change }).success).toBe(false)
  })

  it("requires current readable identity and the explicit entry contract", () => {
    const value = entry()
    for (const input of [
      { ...value, contractVersion: 2 }, { ...value, viewerId: "" },
      { ...value, channel: { ...value.channel, archived: true } },
      { ...value, access: { ...value.access, canRead: false } },
    ]) expect(CommunityConversationEntryReadSchema.safeParse(input).success).toBe(false)
    expect(CommunityConversationEntryReadSchema.parse({ ...value, readProof: { restored: true } })).toEqual(value)
  })

  it("distinguishes an explicit anchor, a current read anchor and a missing read anchor", () => {
    const value = entry()
    const readState = { ...value.readState, lastReadMessageId: "read", lastReadAt: "read-at", lastReadSeq: 4 }
    for (const selection of [
      { reason: "explicit_anchor", anchorMessageId: "deep-link" },
      { reason: "read_pointer", anchorMessageId: "read" },
      { reason: "read_pointer_missing", anchorMessageId: null },
    ]) expect(CommunityConversationEntryReadSchema.parse({ ...value, readState, selection }).selection).toEqual(selection)
    for (const selection of [
      { reason: "explicit_anchor", anchorMessageId: null },
      { reason: "read_pointer", anchorMessageId: "other" },
      { reason: "tail", anchorMessageId: "read" },
    ]) expect(CommunityConversationEntryReadSchema.safeParse({ ...value, readState, selection }).success).toBe(false)
    expect(CommunityConversationEntryReadSchema.safeParse({ ...value, selection: { reason: "read_pointer_missing", anchorMessageId: null } }).success).toBe(false)
  })
})


describe("full current resource facts", () => {
  it("preserves nullable metadata, IDs, order and raw embeds without presentation fields", () => {
    const value = JSON.parse(JSON.stringify(communityResourceMessageFixture.message))
    expect(CommunityMessageResourceSchema.parse(value)).toEqual(value)
    expect(CommunityMessageResourceSchema.parse(CommunityMessageResourceSchema.parse(value))).toEqual(value)
    expect(value.attachments.map((row: { id: string }) => row.id)).toEqual(["attachment-2", "attachment-1"])
    for (const key of ["id", "name", "url", "thumbnailUrl", "contentType", "sizeBytes", "width", "height"]) {
      const attachment = { ...value.attachments[0] }
      delete attachment[key]
      expect(CommunityMessageAttachmentSchema.safeParse(attachment).success).toBe(false)
    }
    for (const sizeBytes of [-1, 0.5, Infinity]) expect(CommunityMessageAttachmentSchema.safeParse({ ...value.attachments[0], sizeBytes }).success).toBe(false)
    expect(CommunityMessageResourceSchema.safeParse({ id: "preview", type: "chat" }).success).toBe(false)
  })
  it("decodes only actual storage booleans and requires every full channel field", () => {
    const value = { ...communityResourceChannelFixture, archived: 0 }
    expect(communityChannelResourceFromStorage(value)).toEqual(communityResourceChannelFixture)
    for (const key of Object.keys(value)) {
      const incomplete: Record<string, unknown> = { ...value }
      delete incomplete[key]
      expect(() => communityChannelResourceFromStorage(incomplete)).toThrow()
    }
    expect(() => communityChannelResourceFromStorage({ ...value, archived: 2 })).toThrow()
    const profile = { id: "user-1", name: "Author", discriminator: "12345", avatar: null, avatarVersion: 0 }
    expect(CommunityResourceProfileSchema.parse(profile)).toEqual(profile)
    expect(CommunityResourceProfileSchema.parse(profile)).not.toHaveProperty("statusText")
  })
})


describe("nested current resource facts", () => {
  it("preserves actual nullable thread fields and requires participant facts", () => {
    const thread = { id: "thread", name: null, messageCount: 0, lastReplyAt: null, participants: [{ id: "peer", name: "Peer", avatar: null, avatarVersion: 4 }] }
    const message = { ...communityResourceMessageFixture.message, thread }
    expect(CommunityMessageResourceSchema.parse(message).thread).toEqual(thread)
    for (const field of ["name", "avatar", "avatarVersion"]) {
      const participant: Record<string, unknown> = { ...thread.participants[0] }; delete participant[field]
      expect(CommunityMessageResourceSchema.safeParse({ ...message, thread: { ...thread, participants: [participant] } }).success).toBe(false)
    }
  })
})


describe("complete message author dependency graphs", () => {
  const author = { id: "author", name: "Former", discriminator: "0042", avatar: null, avatarVersion: 0 }
  const replyAuthor = { ...author, id: "reply-author", name: "Reply author" }
  const message = { ...communityResourceMessageFixture.message, authorId: author.id, replyToId: "prior", replyTo: { id: "prior", authorId: replyAuthor.id, authorName: replyAuthor.name } }
  it("requires every live author and preserves real nullable profile fields", () => {
    const graph = { messages: [message], profiles: [author, replyAuthor] }
    expect(CommunityMessageResourcesSchema.parse(graph)).toEqual(graph)
    expect(communityMessageProfileIds(graph.messages)).toEqual([author.id, replyAuthor.id])
    expect(CommunityMessageResourcesSchema.parse({ messages: [], profiles: [] })).toEqual({ messages: [], profiles: [] })
  })
  it.each(["main", "reply", "duplicate", "null-discriminator", "missing-avatar", "live-reply-id"])("rejects incomplete or ambiguous author dependencies (%s)", defect => {
    const profiles = defect === "main" ? [replyAuthor] : defect === "reply" ? [author] : defect === "duplicate" ? [author, replyAuthor, author] : [author, replyAuthor]
    const graph: { messages: unknown[]; profiles: unknown[] } = { messages: [message], profiles }
    if (defect === "null-discriminator") graph.profiles = [{ ...author, discriminator: null }, replyAuthor]
    if (defect === "missing-avatar") { const { avatar: _avatar, ...partial } = author; graph.profiles = [partial, replyAuthor] }
    if (defect === "live-reply-id") { const { authorId: _authorId, ...partial } = message.replyTo; graph.messages = [{ ...message, replyTo: partial }] }
    expect(CommunityMessageResourcesSchema.safeParse(graph).success).toBe(false)
  })
  it("keeps an explicit deleted reply sentinel separate from a missing live person", () => {
    const sentinel = { ...message, replyTo: { id: "prior", authorName: "Deleted user", deleted: true } }
    expect(CommunityMessageResourcesSchema.parse({ messages: [sentinel], profiles: [author] }).messages[0].replyTo).toEqual(sentinel.replyTo)
    expect(communityMessageProfileIds([sentinel])).toEqual([author.id])
  })

  it("requires approval otherProfile, botProfile, and waitingOnProfile in the message dependency graph", () => {
    const other = { ...author, id: "stranger", name: "Bruce", discriminator: "3303" }
    const waiting = { ...author, id: "other-owner", name: "Other Owner", discriminator: "0099" }
    const approvalMessage = {
      ...communityResourceMessageFixture.message,
      authorId: author.id,
      approval: {
        friendshipId: "fr_1",
        status: "pending" as const,
        waitingOn: "other-owner" as const,
        otherProfile: { id: other.id, name: other.name, discriminator: other.discriminator, image: null, avatarVersion: 0 },
        botProfile: { id: author.id, name: author.name, discriminator: author.discriminator, image: null, avatarVersion: 0 },
        waitingOnProfile: { id: waiting.id, name: waiting.name, discriminator: waiting.discriminator, image: null, avatarVersion: 0 },
      },
    }
    expect(communityMessageProfileIds([approvalMessage])).toEqual([author.id, other.id, waiting.id])
    expect(CommunityMessageResourcesSchema.parse({ messages: [approvalMessage], profiles: [author, other, waiting] }).profiles).toHaveLength(3)
    expect(CommunityMessageResourcesSchema.safeParse({ messages: [approvalMessage], profiles: [author] }).success).toBe(false)
    expect(CommunityMessageResourcesSchema.safeParse({ messages: [approvalMessage], profiles: [author, other] }).success).toBe(false)
  })

  it.each([CommunityMessageReadSchema, CommunityMessagePostedSchema])("validates the complete current single-message envelope and its graph issues", schema => {
    const value = { contractVersion: BUSINESS_SCHEMA_VERSION, channelId: message.channelId, message, profiles: [author, replyAuthor],
      ...(schema === CommunityMessagePostedSchema ? { deduped: false } : {}) }
    expect(schema.parse(value)).toEqual(value)
    for (const profiles of [[author], [replyAuthor], []]) {
      const result = schema.safeParse({ ...value, profiles })
      expect(result.success).toBe(false)
      if (!result.success) expect(result.error.issues.some(issue => issue.code === "custom")).toBe(true)
    }
  })

  it("requires the explicit thread opener author in the current entry graph", () => {
    const parent = { ...communityResourceChannelFixture, id: "parent", type: "text" as const }
    const channel = { ...parent, id: "thread", type: "thread" as const, parentChannelId: parent.id, parentMessageId: "opener" }
    const opener = { ...communityResourceMessageFixture.message, id: "opener", channelId: parent.id, authorId: author.id }
    const value = { contractVersion: BUSINESS_SCHEMA_VERSION, channelId: channel.id, viewerId: "viewer", peer: null, channel, parent, opener,
      access: { channelId: channel.id, canRead: true, canSend: true, canCreateDiscussion: false },
      readState: { channelId: channel.id, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 },
      messages: [], profiles: [author], page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 0 },
      surfaceReceipt: { channelId: channel.id, surfaceKind: "thread" }, readStateRevision: 0, newBoundary: { afterSeq: 0, target: null }, selection: { reason: "tail", anchorMessageId: null } }
    expect(CommunityConversationEntryReadSchema.parse(value)).toEqual(value)
    const result = CommunityConversationEntryReadSchema.safeParse({ ...value, profiles: [] })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues).toContainEqual(expect.objectContaining({ code: "custom", path: ["profiles"], message: "Message profile missing or duplicated in resource graph" }))
  })
})

describe("message-window-helpers", () => {
  it("parses channel/group destinations and rejects dm, work, local, and malformed refs", () => {
    for (const bad of ["not-a-ref", "/.dm/alice#0001", "/.work/wt_1", "/.local/clones", "/.group/bad"]) {
      expect(parseChannelRefDestination(bad)).toBeNull()
    }
    expect(parseChannelRefDestination("/.group/abcd1234/#5#6")).toEqual({
      ref: "/.group/abcd1234/#5", server: ".group", serverName: "", channel: "abcd1234", threadRootSeq: 5, messageSeq: 6, isGroup: true,
    })
    expect(parseChannelRefDestination("/Alook#5620/gen/#2#9")).toEqual({
      ref: "/alook#5620/gen/#2", server: "alook#5620", serverName: "Alook", channel: "gen", threadRootSeq: 2, messageSeq: 9, isGroup: false,
    })
  })

  it("validates positive seq params, message windows, since responses, and attachment grouping", () => {
    expect([null, undefined, "0", "-3", "abc", "999999999999999999999"].map(parsePositiveSeqParam)).toEqual(Array(6).fill(undefined))
    expect(parsePositiveSeqParam(" 42 ")).toBe(42)
    expect(parseCommunityMessageWindow(new URLSearchParams("anchorSeq=5&limit=10"))).toMatchObject({ anchorSeq: 5, pageSize: 10 })
    expect(parseCommunityMessageWindow(new URLSearchParams("since=2026-01-01T00:00:00Z|m1"))).toMatchObject({ since: { createdAt: "2026-01-01T00:00:00Z", id: "m1" } })
    for (const [q, msg] of [
      ["window=bogus", "invalid message window"],
      ["cursor=a|b&since=a|b", "invalid message window"],
      ["anchorSeq=0", "invalid anchorSeq"],
      ["window=around", "invalid message window inputs"],
      ["before=5", "seq windows require community contract v1"],
      ["cursor=bad", "invalid message cursor"],
      ["cursor=not-a-date|m1", "invalid message cursor"],
      ["limit=0", "invalid message limit"],
    ] as const) expect(() => parseCommunityMessageWindow(new URLSearchParams(q))).toThrow(msg)

    const rows = [{ createdAt: "2026-01-01T00:00:00Z", id: "m1" }, { createdAt: "2026-01-01T00:00:01Z", id: "m2" }]
    expect(buildSinceResponse([], 1)).toEqual({ items: [], hasMoreNewer: false, newerCursor: undefined, hasMoreOlder: false, olderCursor: undefined })
    expect(buildSinceResponse(rows, 1)).toEqual({ items: [rows[0]], hasMoreNewer: true, newerCursor: "2026-01-01T00:00:00Z|m1", hasMoreOlder: true, olderCursor: "2026-01-01T00:00:00Z|m1" })
    expect(buildSinceResponse(rows, 5).hasMoreNewer).toBe(false)

    const grouped = groupAttachmentsWithUrls(
      [
        { id: "skip", messageId: null, targetId: "c1", filename: "x.png", r2Key: "k0", contentType: "image/png", size: 1 },
        { id: "a1", messageId: "m1", targetId: "c1", filename: "a.png", r2Key: "k1", thumbnailR2Key: "t1", contentType: "image/png", size: 10, width: 1, height: 2 },
        { id: "a2", messageId: "m1", targetId: "c1", filename: "s.webp", r2Key: "k2", contentType: "image/webp", size: 20, displayMode: "sticker" },
      ],
      (t, id) => `/att/${t}/${id}`,
      (t, id) => `/thumb/${t}/${id}`,
    )
    expect(Object.keys(grouped)).toEqual(["m1"])
    expect(grouped.m1).toMatchObject([{ id: "a1", url: "/att/c1/a1", thumbnailUrl: "/thumb/c1/a1" }, { id: "a2", displayMode: "sticker" }])
  })
})
