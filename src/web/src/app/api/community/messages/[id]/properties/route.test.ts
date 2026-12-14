import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"

const mockResolve = vi.fn()
const mockGetChannelType = vi.fn()
const mockGetChannel = vi.fn()
const mockCanUserWriteChannel = vi.fn()
const mockGetThreadChannelByParentMessage = vi.fn()
const mockListTags = vi.fn()
const mockMutateTags = vi.fn()
const mockListReactions = vi.fn()
const mockSetReaction = vi.fn()
const mockRemoveReaction = vi.fn()
const mockGetMessageMark = vi.fn()
const mockOtherBotMarks = vi.fn()
const mockMarkMessage = vi.fn()
const mockUnmarkMessage = vi.fn()
const mockListFollowingMarks = vi.fn()
const mockHasBotChannelFollow = vi.fn()
const mockSetBotChannelFollow = vi.fn()
const mockClearBotChannelFollow = vi.fn()
const mockGetFollowingBotProfile = vi.fn()
const mockFanOutToChannel = vi.fn()

const replicaDb = { __db: "replica" }
const primaryDb = { __db: "primary" }
const mockGetDb = vi.fn(() => replicaDb)
const mockGetPrimaryDb = vi.fn(() => primaryDb)
vi.mock("@/lib/db", () => ({
  getDb: (...args: unknown[]) => mockGetDb(...args),
  getPrimaryDb: (...args: unknown[]) => mockGetPrimaryDb(...args),
}))
vi.mock("@/lib/community/server/resolve-message-ref.server", () => ({
  resolveMessageRefForBot: (...args: unknown[]) => mockResolve(...args),
}))
vi.mock("@/lib/community/server/fanout.server", () => ({
  fanOutToChannel: (...args: unknown[]) => mockFanOutToChannel(...args),
}))
vi.mock("@alook/shared/db", async () => (await import("@/test/api-route-harness")).mockSharedQueries({
  communityChannel: {
    getChannelType: (...args: unknown[]) => mockGetChannelType(...args),
    getChannel: (...args: unknown[]) => mockGetChannel(...args),
    canUserWriteChannel: (...args: unknown[]) => mockCanUserWriteChannel(...args),
    getThreadChannelByParentMessage: (...args: unknown[]) => mockGetThreadChannelByParentMessage(...args),
  },
  communityMessageMark: {
    listOtherBotMarks: (...args: unknown[]) => mockOtherBotMarks(...args),
    getMessageMark: (...args: unknown[]) => mockGetMessageMark(...args),
    markMessage: (...args: unknown[]) => mockMarkMessage(...args),
    unmarkMessage: (...args: unknown[]) => mockUnmarkMessage(...args),
    listFollowingMarksForUserInChannel: (...args: unknown[]) => mockListFollowingMarks(...args),
  },
  communityBotFollow: {
    hasBotChannelFollow: (...args: unknown[]) => mockHasBotChannelFollow(...args),
    buildSetBotChannelFollowStatement: (...args: unknown[]) => mockSetBotChannelFollow(...args),
    buildClearBotChannelFollowStatement: (...args: unknown[]) => mockClearBotChannelFollow(...args),
    getFollowingBotPublicProfile: (...args: unknown[]) => mockGetFollowingBotProfile(...args),
  },
}))
vi.mock("@/lib/community/server/forum-tag-operations.server", () => ({
  listForumTagsForActor: (...args: unknown[]) => mockListTags(...args),
  mutateForumTagsForActor: (...args: unknown[]) => mockMutateTags(...args),
}))
vi.mock("@/lib/community/server/reaction-operations.server", () => ({
  listReactionsForActor: (...args: unknown[]) => mockListReactions(...args),
  setReactionForActor: (...args: unknown[]) => mockSetReaction(...args),
  removeReactionForActor: (...args: unknown[]) => mockRemoveReaction(...args),
}))
vi.mock("@/lib/middleware/community-actor", () => ({
  communityActorPolicy: () => ({ resolve: async (req: NextRequest) => {
    const actor = req.headers.get("Authorization") === "human"
      ? { kind: "human", userId: "u1" }
      : { kind: "bot", userId: "bot1", ownerUserId: "owner1", machineId: "machine1" }
    return ({ context: { env: { DB: {} }, actor } })
  } }),
  requireBot: (actor: any) => actor.kind === "bot"
    ? { ok: true, bot: actor }
    : { ok: false, response: NextResponse.json({ error: "forbidden: bot-only endpoint" }, { status: 403 }) },
}))

import { DELETE, GET, PUT } from "./route"

const ctx = { params: { id: "resolve" } } as any
function getRequest(ref = "/demo#1234/forum", seq = 7, human = false) {
  return new NextRequest(`http://localhost/api/community/messages/resolve/properties?ref=${encodeURIComponent(ref)}&seq=${seq}`, {
    headers: human ? { Authorization: "human" } : undefined,
  })
}
function mutationRequest(method: "PUT" | "DELETE", property: unknown, human = false) {
  return new NextRequest("http://localhost/api/community/messages/resolve/properties", {
    method,
    headers: {
      "content-type": "application/json",
      ...(human ? { Authorization: "human" } : {}),
    },
    body: JSON.stringify({ channel: "/demo#1234/forum", seq: 7, property }),
  })
}

function rawMutationRequest(method: "PUT" | "DELETE", body: unknown) {
  return new NextRequest("http://localhost/api/community/messages/resolve/properties", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("bot message property route", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockOtherBotMarks.mockResolvedValue(new Map())
    mockResolve.mockResolvedValue({ ok: true, messageId: "m1", channelId: "c1" })
    mockGetChannelType.mockResolvedValue("forum")
    mockGetChannel.mockResolvedValue({ id: "c1", type: "text", serverId: "srv1", parentChannelId: null, parentMessageId: null })
    mockCanUserWriteChannel.mockResolvedValue(true)
    mockGetThreadChannelByParentMessage.mockResolvedValue(null)
    mockListTags.mockResolvedValue({ ok: true, value: ["archived", "bug"] })
    mockMutateTags.mockResolvedValue({ ok: true, value: { tags: ["bug"], changed: true } })
    mockListReactions.mockResolvedValue({ ok: true, value: [] })
    mockSetReaction.mockResolvedValue({ ok: true, value: { emoji: "👍", changed: true } })
    mockRemoveReaction.mockResolvedValue({ ok: true, value: { emoji: "👍", changed: false } })
    mockGetMessageMark.mockResolvedValue(null)
    mockMarkMessage.mockResolvedValue({ id: "mark1" })
    mockUnmarkMessage.mockResolvedValue({ id: "mark1" })
    mockListFollowingMarks.mockResolvedValue([])
    mockHasBotChannelFollow.mockResolvedValue(false)
    mockSetBotChannelFollow.mockResolvedValue(undefined)
    mockClearBotChannelFollow.mockResolvedValue(undefined)
    mockGetFollowingBotProfile.mockResolvedValue(null)
  })

  it("lists forum tags with the capability envelope", async () => {
    const res = await GET(getRequest(), ctx)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      capabilities: ["tag", "mark"],
      properties: [
        { type: "tag", value: ["archived", "bug"] },
        { type: "mark", value: false, following: false, note: null, updatedAt: null, otherBotMarks: [] },
      ],
    })
    expect(mockResolve).toHaveBeenCalledWith(replicaDb, "bot1", {
      channel: "/demo#1234/forum",
      seq: 7,
    }, { requireSurfaceAccess: true })
  })

  it("lists deterministic emoji details on a thread message", async () => {
    mockGetChannelType.mockResolvedValue("thread")
    mockListReactions.mockResolvedValue({
      ok: true,
      value: [{ emoji: "👍", actors: ["@a#0001"], me: true }],
    })
    const res = await GET(getRequest("/demo#1234/forum/#7", 2), ctx)
    expect(await res.json()).toEqual({
      capabilities: ["emoji", "mark"],
      properties: [
        { type: "emoji", value: [{ emoji: "👍", actors: ["@a#0001"], me: true }] },
        { type: "mark", value: false, following: false, note: null, updatedAt: null, otherBotMarks: [] },
      ],
    })
  })

  it("rejects a non-resolve route id for reads and mutations", async () => {
    const directCtx = { params: { id: "m1" } } as any
    const read = await GET(getRequest(), directCtx)
    const write = await PUT(mutationRequest("PUT", { type: "mark", value: true }), directCtx)
    expect(read.status).toBe(404)
    expect(write.status).toBe(404)
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it.each(["NaN", "", "1.5", "0x5", "1e25"])("passes NaN to target resolution when GET seq query (%s) is not a strict positive decimal integer", async (badSeq) => {
    mockResolve.mockResolvedValueOnce({ ok: false, status: 400, error: "valid seq required" })
    const res = await GET(
      new NextRequest(`http://localhost/api/community/messages/resolve/properties?ref=%2Fdemo%231234%2Fforum&seq=${encodeURIComponent(badSeq)}`),
      ctx,
    )
    expect(res.status).toBe(400)
    expect(mockResolve).toHaveBeenCalledWith(replicaDb, "bot1", {
      channel: "/demo#1234/forum",
      seq: Number.NaN,
    }, { requireSurfaceAccess: true })
  })

  it("masks invalid channel types and failed target resolution on reads", async () => {
    mockGetChannelType.mockResolvedValueOnce("category")
    const invalidType = await GET(getRequest(), ctx)
    expect(invalidType.status).toBe(404)
    expect(await invalidType.json()).toEqual({ error: "message not found" })

    mockResolve.mockResolvedValueOnce({ ok: false, status: 404, error: "channel not found" })
    const missing = await GET(getRequest(), ctx)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: "channel not found" })
  })

  it("propagates tag and emoji listing failures", async () => {
    mockListTags.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    const tags = await GET(getRequest(), ctx)
    expect(tags.status).toBe(403)
    expect(await tags.json()).toEqual({ error: "forbidden" })

    mockGetChannelType.mockResolvedValueOnce("thread")
    mockListReactions.mockResolvedValueOnce({ ok: false, status: 404, error: "message not found" })
    const emoji = await GET(getRequest("/demo#1234/forum/#7", 2), ctx)
    expect(emoji.status).toBe(404)
    expect(await emoji.json()).toEqual({ error: "message not found" })
  })

  it("sets and removes tag deltas through the existing tag operation", async () => {
    mockMutateTags.mockResolvedValue({
      ok: true,
      value: { tags: ["existing", "new"], changed: true },
    })
    const setRes = await PUT(mutationRequest("PUT", {
      type: "tag",
      value: [" Existing ", " NEW "],
    }), ctx)
    expect(await setRes.json()).toEqual({
      type: "tag",
      value: ["existing", "new"],
      changed: true,
    })
    expect(mockMutateTags).toHaveBeenCalledWith(primaryDb, {
      messageId: "m1",
      userId: "bot1",
      action: "set",
      tags: [" Existing ", " NEW "],
    })

    mockMutateTags.mockResolvedValue({ ok: true, value: { tags: [], changed: false } })
    const removeRes = await DELETE(mutationRequest("DELETE", { type: "tag", value: ["missing"] }), ctx)
    expect(await removeRes.json()).toEqual({ type: "tag", value: [], changed: false })
  })

  it("propagates tag mutation errors and executes emoji set/remove semantics", async () => {
    mockMutateTags.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden" })
    const deniedTag = await PUT(mutationRequest("PUT", { type: "tag", value: ["bug"] }), ctx)
    expect(deniedTag.status).toBe(403)
    expect(await deniedTag.json()).toEqual({ error: "forbidden" })

    mockGetChannelType.mockResolvedValue("thread")
    const setEmoji = await PUT(mutationRequest("PUT", { type: "emoji", value: "👍" }), ctx)
    expect(await setEmoji.json()).toEqual({ type: "emoji", value: "👍", changed: true })
    expect(mockGetPrimaryDb).toHaveBeenCalled()
    expect(mockSetReaction).toHaveBeenCalledWith(primaryDb, {
      messageId: "m1",
      userId: "bot1",
      emoji: "👍",
    })

    const removeEmoji = await DELETE(mutationRequest("DELETE", { type: "emoji", value: "👍" }), ctx)
    expect(await removeEmoji.json()).toEqual({ type: "emoji", value: "👍", changed: false })
    expect(mockRemoveReaction).toHaveBeenCalledWith(primaryDb, {
      messageId: "m1",
      userId: "bot1",
      emoji: "👍",
    })

    mockSetReaction.mockResolvedValueOnce({ ok: false, status: 400, error: "emoji too long" })
    const invalidEmoji = await PUT(mutationRequest("PUT", { type: "emoji", value: "oversized" }), ctx)
    expect(invalidEmoji.status).toBe(400)
    expect(await invalidEmoji.json()).toEqual({ error: "emoji too long" })
  })

  it("sets, lists, and removes the calling bot's universal mark and syncs channel follow projection", async () => {
    mockGetChannelType.mockResolvedValue("text")
    mockGetMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mark1", note: null, following: true, updatedAt: null })
    mockListFollowingMarks.mockResolvedValueOnce([
      { messageId: "m1", channelId: "c1", seq: 7, createdAt: "2026-12-10T00:00:00.000Z" },
    ])
    mockGetFollowingBotProfile.mockResolvedValueOnce({
      id: "bot1",
      name: "Elwira",
      discriminator: "8700",
      image: null,
      avatarVersion: 0,
      statusEmoji: null,
      statusText: null,
    })

    const setRes = await PUT(mutationRequest("PUT", { type: "mark", value: true }), ctx)
    expect(await setRes.json()).toEqual({
      type: "mark",
      value: true,
      following: true,
      changed: true,
      updatedAt: null,
      otherBotMarks: [],
      follow: {
        state: "following",
        channel: "/demo#1234/forum",
        channelId: "c1",
        resetBackoff: true,
        markRefs: ["/demo#1234/forum#7"],
      },
    })
    expect(mockMarkMessage).toHaveBeenCalledWith(primaryDb, {
      userId: "bot1",
      channelId: "c1",
      messageId: "m1",
    })
    expect(mockSetBotChannelFollow).toHaveBeenCalledWith(primaryDb, expect.objectContaining({
      botId: "bot1",
      channelId: "c1",
      serverId: "srv1",
    }))
    expect(mockFanOutToChannel).toHaveBeenCalledWith("c1", expect.objectContaining({
      type: "community:bot_follow.update",
      channelId: "c1",
      botId: "bot1",
      state: "following",
    }))

    mockGetMessageMark.mockResolvedValue({ id: "mark1", note: "waiting for QA", following: true, updatedAt: null })
    const listRes = await GET(getRequest(), ctx)
    expect((await listRes.json()).properties).toContainEqual({
      type: "mark",
      value: true,
      following: true,
      note: "waiting for QA",
      updatedAt: null,
      otherBotMarks: [],
    })

    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    mockListFollowingMarks.mockResolvedValueOnce([])
    const removeRes = await DELETE(mutationRequest("DELETE", { type: "mark", value: true }), ctx)
    expect(await removeRes.json()).toEqual({
      type: "mark",
      value: true,
      changed: true,
      follow: { state: "unfollowed", channel: "/demo#1234/forum", channelId: "c1" },
    })
    expect(mockUnmarkMessage).toHaveBeenCalledWith(primaryDb, {
      userId: "bot1",
      messageId: "m1",
    })
    expect(mockClearBotChannelFollow).toHaveBeenCalledWith(primaryDb, {
      botId: "bot1",
      channelId: "c1",
    })
  })

  it("supports follow:false to keep a long-term mark without active channel follow, and maps forum opener marks to the post thread", async () => {
    // 1. Unfollowing the last active mark keeps the mark but clears channel follow.
    mockGetChannelType.mockResolvedValue("text")
    mockGetMessageMark
      .mockResolvedValueOnce({ id: "mark1", note: "working", following: true, updatedAt: null })
      .mockResolvedValueOnce({ id: "mark1", note: "parked", following: false, updatedAt: "2026-12-10T01:00:00.000Z" })
    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    mockListFollowingMarks.mockResolvedValueOnce([])

    const parked = await PUT(mutationRequest("PUT", { type: "mark", value: true, follow: false, note: "parked" }), ctx)
    expect(parked.status).toBe(200)
    expect(mockMarkMessage).toHaveBeenCalledWith(primaryDb, {
      userId: "bot1",
      channelId: "c1",
      messageId: "m1",
      note: "parked",
      following: false,
    })
    expect(await parked.json()).toEqual({
      type: "mark",
      value: true,
      following: false,
      changed: true,
      updatedAt: "2026-12-10T01:00:00.000Z",
      otherBotMarks: [],
      follow: { state: "unfollowed", channel: "/demo#1234/forum", channelId: "c1" },
    })
    expect(mockClearBotChannelFollow).toHaveBeenCalledWith(primaryDb, { botId: "bot1", channelId: "c1" })

    // 2. Marking a forum opener projects follow to the post thread channel while preserving opener msgRef.
    mockGetChannelType.mockResolvedValue("forum")
    mockGetThreadChannelByParentMessage.mockResolvedValueOnce({ id: "th_7", serverId: "srv1" })
    mockGetMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mark_f", note: null, following: true, updatedAt: null })
    mockHasBotChannelFollow.mockResolvedValueOnce(false)
    mockListFollowingMarks.mockResolvedValueOnce([
      { messageId: "m1", channelId: "c1", seq: 7, createdAt: "2026-12-10T02:00:00.000Z" },
    ])
    const forumRes = await PUT(mutationRequest("PUT", { type: "mark", value: true }), ctx)
    expect(forumRes.status).toBe(200)
    expect(await forumRes.json()).toMatchObject({
      following: true,
      follow: {
        state: "following",
        channel: "/demo#1234/forum/#7",
        channelId: "th_7",
        resetBackoff: true,
        markRefs: ["/demo#1234/forum#7"],
      },
    })

    // 3. Rejects invalid follow value or follow on DELETE.
    expect((await PUT(mutationRequest("PUT", { type: "mark", value: true, follow: "no" }), ctx)).status).toBe(400)
    expect((await DELETE(mutationRequest("DELETE", { type: "mark", value: true, follow: false }), ctx)).status).toBe(400)
  })

  it.each(["接口完成，等验收\n下一步：合并", "", null])("writes a nullable note for the authenticated actor: %j", async (note) => {
    const res = await PUT(mutationRequest("PUT", { type: "mark", value: true, note }), ctx)
    expect(res.status).toBe(200)
    expect(mockMarkMessage).toHaveBeenCalledWith(primaryDb, {
      userId: "bot1", channelId: "c1", messageId: "m1", note,
    })
  })

  it.each([false, 7, [], {}])("rejects an invalid note without writing: %j", async (note) => {
    const res = await PUT(mutationRequest("PUT", { type: "mark", value: true, note }), ctx)
    expect(res.status).toBe(400)
    expect(mockMarkMessage).not.toHaveBeenCalled()
  })

  it("rejects note on removal and on unrelated properties", async () => {
    for (const property of [{ type: "mark", value: true, note: "keep" }, { type: "emoji", value: "👍", note: null }]) {
      expect((await DELETE(mutationRequest("DELETE", property), ctx)).status).toBe(400)
    }
    expect(mockUnmarkMessage).not.toHaveBeenCalled()
    expect(mockRemoveReaction).not.toHaveBeenCalled()
  })

  it("does not mutate a note if message access is denied", async () => {
    mockResolve.mockResolvedValue({ ok: false, status: 404, error: "message not found" })
    expect((await PUT(mutationRequest("PUT", { type: "mark", value: true, note: "private" }), ctx)).status).toBe(404)
    expect(mockMarkMessage).not.toHaveBeenCalled()
  })

  it("rejects false as a mark mutation value without writing", async () => {
    const res = await PUT(mutationRequest("PUT", { type: "mark", value: false, note: null }), ctx)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "mark value must be true" })
    expect(mockMarkMessage).not.toHaveBeenCalled()
  })

  it("rejects a property outside the target capability after resolving access", async () => {
    mockGetChannelType.mockResolvedValue("thread")
    const res = await PUT(mutationRequest("PUT", { type: "tag", value: ["bug"] }), ctx)
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "property type 'tag' is not supported for thread messages",
      hint: "supported property types: emoji, mark",
    })
    expect(mockResolve).toHaveBeenCalled()
    expect(mockMutateTags).not.toHaveBeenCalled()
  })

  it("rejects extra property fields and unknown types", async () => {
    const extra = await PUT(mutationRequest("PUT", { type: "tag", value: ["bug"], actor: "u2" }), ctx)
    expect(extra.status).toBe(400)
    expect(mockMutateTags).not.toHaveBeenCalled()

    const unknown = await PUT(mutationRequest("PUT", { type: "color", value: "blue" }), ctx)
    expect(unknown.status).toBe(400)
  })

  it("rejects extra top-level fields only after resolving the target mask", async () => {
    const res = await PUT(rawMutationRequest("PUT", {
      channel: "/demo#1234/forum",
      seq: 7,
      property: { type: "tag", value: ["bug"] },
      actor: "u2",
    }), ctx)

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: "request must contain exactly channel, seq, and property",
    })
    expect(mockResolve).toHaveBeenCalled()
    expect(mockMutateTags).not.toHaveBeenCalled()
  })

  it("rejects malformed JSON, non-object requests, and non-object properties", async () => {
    const malformed = new NextRequest("http://localhost/api/community/messages/resolve/properties", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: "{",
    })
    const malformedRes = await PUT(malformed, ctx)
    expect(malformedRes.status).toBe(400)
    expect(await malformedRes.json()).toEqual({ error: "invalid JSON body" })

    const primitiveRequest = await PUT(rawMutationRequest("PUT", null), ctx)
    expect(primitiveRequest.status).toBe(400)
    expect(await primitiveRequest.json()).toEqual({
      error: "request must contain exactly channel, seq, and property",
    })

    const primitiveProperty = await PUT(mutationRequest("PUT", null), ctx)
    expect(primitiveProperty.status).toBe(400)
    expect(await primitiveProperty.json()).toEqual({ error: "property must be an object" })
  })

  it("preserves the target existence mask before property validation", async () => {
    mockResolve.mockResolvedValue({ ok: false, status: 404, error: "channel not found" })
    const res = await PUT(mutationRequest("PUT", { type: "tag", value: "wrong" }), ctx)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "channel not found" })
    expect(mockMutateTags).not.toHaveBeenCalled()
  })

  it("is bot-only", async () => {
    const res = await GET(getRequest("/demo#1234/forum", 7, true), ctx)
    expect(res.status).toBe(403)
    const mutation = await PUT(mutationRequest("PUT", { type: "mark", value: true }, true), ctx)
    expect(mutation.status).toBe(403)
    expect(mockResolve).not.toHaveBeenCalled()
  })

  it("allows emoji and mark set/remove on read-only channels while blocking tag mutations with 403", async () => {
    mockCanUserWriteChannel.mockResolvedValue(false)

    // Forum tag mutations stay gated by channel write permission.
    mockGetChannelType.mockResolvedValue("forum")
    const putTag = await PUT(mutationRequest("PUT", { type: "tag", value: ["bug"] }), ctx)
    expect(putTag.status).toBe(403)
    expect(await putTag.json()).toEqual({ error: "This channel is read-only" })
    const delTag = await DELETE(mutationRequest("DELETE", { type: "tag", value: ["bug"] }), ctx)
    expect(delTag.status).toBe(403)
    expect(await delTag.json()).toEqual({ error: "This channel is read-only" })
    expect(mockMutateTags).not.toHaveBeenCalled()

    // Emoji set/remove remain allowed on readable channels.
    mockGetChannelType.mockResolvedValue("text")
    const putEmoji = await PUT(mutationRequest("PUT", { type: "emoji", value: "👍" }), ctx)
    expect(putEmoji.status).toBe(200)
    expect(await putEmoji.json()).toEqual({ type: "emoji", value: "👍", changed: true })
    expect(mockSetReaction).toHaveBeenCalledWith(primaryDb, {
      messageId: "m1",
      userId: "bot1",
      emoji: "👍",
    })

    const delEmoji = await DELETE(mutationRequest("DELETE", { type: "emoji", value: "👍" }), ctx)
    expect(delEmoji.status).toBe(200)
    expect(await delEmoji.json()).toEqual({ type: "emoji", value: "👍", changed: false })
    expect(mockRemoveReaction).toHaveBeenCalledWith(primaryDb, {
      messageId: "m1",
      userId: "bot1",
      emoji: "👍",
    })

    // Mark set/remove remain allowed on readable channels with follow projection sync.
    mockGetMessageMark
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "mark1", note: "track", following: true, updatedAt: null })
    mockListFollowingMarks.mockResolvedValueOnce([
      { messageId: "m1", channelId: "c1", seq: 7, createdAt: "2026-12-11T00:00:00.000Z" },
    ])
    const putMark = await PUT(mutationRequest("PUT", { type: "mark", value: true, note: "track" }), ctx)
    expect(putMark.status).toBe(200)
    expect(await putMark.json()).toMatchObject({
      type: "mark",
      value: true,
      following: true,
      changed: true,
      follow: {
        state: "following",
        channelId: "c1",
        markRefs: ["/demo#1234/forum#7"],
      },
    })
    expect(mockMarkMessage).toHaveBeenCalledWith(primaryDb, {
      userId: "bot1",
      channelId: "c1",
      messageId: "m1",
      note: "track",
    })

    mockHasBotChannelFollow.mockResolvedValueOnce(true)
    mockListFollowingMarks.mockResolvedValueOnce([])
    const delMark = await DELETE(mutationRequest("DELETE", { type: "mark", value: true }), ctx)
    expect(delMark.status).toBe(200)
    expect(await delMark.json()).toMatchObject({
      type: "mark",
      value: true,
      changed: true,
      follow: { state: "unfollowed", channelId: "c1" },
    })
    expect(mockUnmarkMessage).toHaveBeenCalledWith(primaryDb, {
      userId: "bot1",
      messageId: "m1",
    })
  })

  it("returns 404 for emoji, mark, and tag mutations when channel permission is none", async () => {
    mockResolve.mockResolvedValue({ ok: false, status: 404, error: "channel not found" })
    mockCanUserWriteChannel.mockResolvedValue(false)

    for (const property of [
      { type: "emoji", value: "👍" },
      { type: "mark", value: true },
      { type: "tag", value: ["bug"] },
    ]) {
      expect((await PUT(mutationRequest("PUT", property), ctx)).status).toBe(404)
      expect((await DELETE(mutationRequest("DELETE", property), ctx)).status).toBe(404)
    }
    expect(mockCanUserWriteChannel).not.toHaveBeenCalled()
    expect(mockSetReaction).not.toHaveBeenCalled()
    expect(mockRemoveReaction).not.toHaveBeenCalled()
    expect(mockMarkMessage).not.toHaveBeenCalled()
    expect(mockUnmarkMessage).not.toHaveBeenCalled()
    expect(mockMutateTags).not.toHaveBeenCalled()
  })
})

describe("shared mark responses and note byte limit", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockResolve.mockResolvedValue({ ok: true, messageId: "m1", channelId: "c1" })
    mockGetChannelType.mockResolvedValue("forum")
    mockGetChannel.mockResolvedValue({ id: "c1", type: "forum", serverId: "srv1", parentChannelId: null, parentMessageId: null })
    mockCanUserWriteChannel.mockResolvedValue(true)
    mockGetThreadChannelByParentMessage.mockResolvedValue(null)
    mockListTags.mockResolvedValue({ ok: true, value: [] })
    mockGetMessageMark.mockResolvedValue(null)
    mockMarkMessage.mockResolvedValue(null)
    mockListFollowingMarks.mockResolvedValue([])
    mockHasBotChannelFollow.mockResolvedValue(false)
    mockOtherBotMarks.mockResolvedValue(new Map([["m1", [{ handle: "@Peer#0002", note: "QA pending", updatedAt: "2026-11-11T12:00:00.000Z" }]]]))
  })
  it("returns other bots on unchanged set using the primary session, and permits read before marking", async () => {
    const peers = [{ handle: "@Peer#0002", note: "QA pending", updatedAt: "2026-11-11T12:00:00.000Z" }]
    const set = await PUT(mutationRequest("PUT", { type: "mark", value: true }), ctx)
    expect(await set.json()).toMatchObject({ type: "mark", value: true, following: false, changed: false, updatedAt: null, otherBotMarks: peers })
    expect(mockOtherBotMarks).toHaveBeenLastCalledWith(primaryDb, "bot1", ["m1"])
    const read = await GET(getRequest(), ctx)
    expect((await read.json()).properties).toContainEqual({ type: "mark", value: false, following: false, note: null, updatedAt: null, otherBotMarks: peers })
  })
  it("returns the stored own timestamp in set and property list", async () => {
    const updatedAt = "2026-11-11T13:00:00.000Z"
    mockGetMessageMark.mockResolvedValue({ id: "internal", note: "working", following: true, updatedAt })
    const set = await PUT(mutationRequest("PUT", { type: "mark", value: true }), ctx)
    expect(await set.json()).toMatchObject({ following: true, updatedAt, changed: false })
    expect(mockGetMessageMark).toHaveBeenLastCalledWith(primaryDb, "bot1", "m1")
    const read = await GET(getRequest(), ctx)
    expect((await read.json()).properties).toContainEqual({ type: "mark", value: true, following: true, note: "working", updatedAt, otherBotMarks: [{ handle: "@Peer#0002", note: "QA pending", updatedAt: "2026-11-11T12:00:00.000Z" }] })
  })
  it.each(["a".repeat(10240), "界".repeat(3413) + "a"])("accepts exactly 10240 UTF-8 bytes", async note => {
    expect((await PUT(mutationRequest("PUT", { type: "mark", value: true, note }), ctx)).status).toBe(200)
    expect(mockMarkMessage).toHaveBeenCalledOnce()
  })
  it.each(["a".repeat(10241), "界".repeat(3414)])("rejects overflow before writing or returning shared notes", async note => {
    const response = await PUT(mutationRequest("PUT", { type: "mark", value: true, note }), ctx)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "mark note must be at most 10240 UTF-8 bytes" })
    expect(mockMarkMessage).not.toHaveBeenCalled()
    expect(mockOtherBotMarks).not.toHaveBeenCalled()
  })
  it("does not read peers when target access is denied", async () => {
    mockResolve.mockResolvedValue({ ok: false, status: 404, error: "message not found" })
    expect((await GET(getRequest(), ctx)).status).toBe(404)
    expect((await PUT(mutationRequest("PUT", { type: "mark", value: true }), ctx)).status).toBe(404)
    expect(mockOtherBotMarks).not.toHaveBeenCalled()
  })
})
