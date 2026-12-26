import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { describe, expect, it } from "vitest"
import type { CommunityMessageCreate } from "@alook/shared"
import { flattenMessageItems } from "./message-list-items"
import { presentCanonicalMessage, projectCommunityMessageCreate, projectPostedMessage } from "./message-wire"

function wire(
  overrides: Partial<CommunityMessageCreate["message"]> = {},
): CommunityMessageCreate["message"] {
  const base = messageResourceFixture({
    channelId: "channel-1",
    id: "m1",
    seq: 42,
    authorId: "u1",
    authorName: "Gus",
    authorAvatarVersion: 0,
    content: "hello",
    type: "chat",
    createdAt: "2026-08-06T00:00:00.000Z",
    ...overrides,
  })
  return {
    ...base,
    authorName: "authorName" in overrides ? (overrides.authorName as string) : (base.authorName ?? "Gus"),
    authorAvatarVersion: base.authorAvatarVersion ?? 0,
  }
}

describe("projectCommunityMessageCreate", () => {
  it("derives a semantic reply from the current canonical target without copying raw text into the relation", () => {
    const target = wire({ id: "target", content: "**Visible** ||hidden|| `file_name.ts`", attachments: [{ id: "a", name: "photo.png", url: "/a", thumbnailUrl: null, contentType: "image/png", sizeBytes: 5, width: 1, height: 1 }] })
    const reply = wire({ replyToId: target.id, replyTo: { id: target.id, authorId: "u1", authorName: "Gus" } })
    expect(presentCanonicalMessage(reply, target).replyTo?.text).toBe("Visible [Spoiler] file_name.ts Photo: photo.png")
    expect(reply.replyTo).not.toHaveProperty("text")
    expect(presentCanonicalMessage(reply).replyTo).toMatchObject({ text: "", loading: true })
    expect(presentCanonicalMessage(reply, { ...target, channelId: "other" }).replyTo).toMatchObject({ text: "", loading: true })
    expect(presentCanonicalMessage(reply, { ...target, content: "edited" }).replyTo?.text).toBe("edited Photo: photo.png")
    expect(reply.replyTo).not.toHaveProperty("loading")
  })

  it.each(["Loading message…", "Loading message..."])("keeps real target text %s distinct from pending presentation state", content => {
    const target = wire({ id: "target", content })
    const reply = wire({ replyToId: target.id, replyTo: { id: target.id, authorId: "u1", authorName: "Gus" } })
    expect(presentCanonicalMessage(reply, target).replyTo).toEqual({ ...reply.replyTo, text: content })
    expect(presentCanonicalMessage(reply, target).replyTo).not.toHaveProperty("loading")
    expect(reply.replyTo).toEqual({ id: target.id, authorId: "u1", authorName: "Gus" })
  })

  it("preserves deleted reply state without treating it as a pending or stale quote", () => {
    const target = wire({ id: "target", content: "stale deleted text" })
    const reply = wire({ replyToId: target.id, replyTo: { id: target.id, authorId: "u1", authorName: "Gus", deleted: true } })
    expect(presentCanonicalMessage(reply, target).replyTo).toEqual({ ...reply.replyTo, text: "" })
    expect(presentCanonicalMessage(reply).replyTo).toEqual({ ...reply.replyTo, text: "" })
    expect(presentCanonicalMessage(reply, target).replyTo).not.toHaveProperty("loading")
    expect(presentCanonicalMessage(reply).replyTo).not.toHaveProperty("loading")
    expect(reply.replyTo).not.toHaveProperty("loading")
  })

  it("projects replyTo from replyToId when wire replyTo is omitted", () => {
    const target = wire({ id: "target", authorId: "u2", authorName: "Peer", content: "**Visible** `file.ts`" })
    const strippedReply = wire({ id: "related-reply", replyToId: target.id })
    expect(strippedReply).not.toHaveProperty("replyTo")

    const resolved = presentCanonicalMessage(strippedReply, target)
    expect(resolved.replyTo).toEqual({
      id: target.id,
      authorId: "u2",
      authorName: "Peer",
      text: "Visible file.ts",
    })
    expect(resolved.replyTo).not.toHaveProperty("loading")
    expect(strippedReply).not.toHaveProperty("replyTo")

    const targetWithoutName = wire({ id: "target", authorId: "u2", authorName: undefined, content: "plain" })
    expect(presentCanonicalMessage(strippedReply, targetWithoutName).replyTo).toEqual({
      id: target.id,
      authorId: "u2",
      authorName: "",
      text: "plain",
    })

    const loadingPlaceholder = { id: target.id, authorName: "", text: "", loading: true }
    const withoutTarget = presentCanonicalMessage(strippedReply)
    expect(withoutTarget.replyTo).toEqual(loadingPlaceholder)
    expect(presentCanonicalMessage(strippedReply, { ...target, channelId: "other" }).replyTo).toEqual(loadingPlaceholder)
    expect(presentCanonicalMessage(strippedReply, { ...target, id: "other" }).replyTo).toEqual(loadingPlaceholder)

    expect(presentCanonicalMessage(strippedReply, target)).toBe(resolved)
    expect(presentCanonicalMessage(strippedReply)).toBe(withoutTarget)
    expect(resolved).not.toBe(withoutTarget)
    expect(presentCanonicalMessage(wire({ replyToId: null })).replyTo).toBeUndefined()
  })

  it("keeps replyToId-only messages ungrouped before and after replyTo is backfilled", () => {
    const first = wire({ id: "m1", seq: 1, createdAt: "2026-08-06T00:00:00.000Z" })
    const strippedReply = wire({ id: "m2", seq: 2, replyToId: "prior", createdAt: "2026-08-06T00:01:00.000Z" })
    const backfilledReply = wire({ id: "m2", seq: 2, replyToId: "prior", replyTo: { id: "prior", authorId: "u2", authorName: "Peer" }, createdAt: "2026-08-06T00:01:00.000Z" })
    const third = wire({ id: "m3", seq: 3, createdAt: "2026-08-06T00:02:00.000Z" })

    const groupedFor = (middle: CommunityMessageCreate["message"], hasMoreOlder = false) =>
      flattenMessageItems(
        [first, middle, third].map((row) => presentCanonicalMessage(row)),
        undefined,
        hasMoreOlder,
      )
        .filter((item) => item.kind === "message")
        .map((item) => item.m.grouped)

    expect(groupedFor(strippedReply)).toEqual([false, false, false])
    expect(groupedFor(backfilledReply)).toEqual([false, false, false])

    const firstRowStripped = flattenMessageItems([presentCanonicalMessage(strippedReply)], undefined, true)
      .filter((item) => item.kind === "message")
    const firstRowBackfilled = flattenMessageItems([presentCanonicalMessage(backfilledReply)], undefined, true)
      .filter((item) => item.kind === "message")
    expect(firstRowStripped[0]?.m.grouped).toBe(false)
    expect(firstRowBackfilled[0]?.m.grouped).toBe(false)
  })
  it("presents full thread participants without altering stored facts", () => {
    const thread = { id: "thread", name: null, messageCount: 2, lastReplyAt: null, participants: [
      { id: "unknown", name: "", avatar: null, avatarVersion: 0 },
      { id: "initial", name: "Peer", avatar: null, avatarVersion: 0 },
      { id: "known", name: "Author", avatar: "/avatar", avatarVersion: 4 },
    ] }
    expect(presentCanonicalMessage(wire({ id: "opener", thread })).thread).toEqual({
      id: "thread", name: null, messageCount: 2, lastReplyAt: null, participants: [
        { id: "unknown", name: "", avatar: "?", avatarVersion: 0 },
        { id: "initial", name: "Peer", avatar: "P", avatarVersion: 0 },
        { id: "known", name: "Author", avatar: "/avatar", avatarVersion: 4 },
      ],
    })
    expect(thread.participants[0]).toEqual({ id: "unknown", name: "", avatar: null, avatarVersion: 0 })
    expect(thread.participants[1].avatar).toBeNull()
  })
  it("requires full attachments and keeps optional embeds distinct from omission", () => {
    expect(projectCommunityMessageCreate(wire({ attachments: [], embeds: [] }), "channel-1"))
      .toMatchObject({ attachments: [], embeds: [] })
    const sparse = projectCommunityMessageCreate(wire(), "channel-1")
    expect(sparse.attachments).toEqual([])
    expect(() => projectCommunityMessageCreate(Object.assign({}, wire(), { attachments: undefined }), "channel-1")).toThrow()
    expect(sparse).not.toHaveProperty("embeds")
  })
  it("preserves canonical identity and presentation fields", () => {
    const replyTo = { authorId: "peer", id: "m0", authorName: "A" }
    const approval = {
      friendshipId: "f1",
      status: "pending" as const,
      waitingOn: "you" as const,
      otherProfile: { id: "u2", name: "Other", discriminator: "0002", image: null, avatarVersion: 0 },
      botProfile: { id: "b1", name: "Bot", discriminator: "0003", image: null, avatarVersion: 0 },
    }
    const projected = projectCommunityMessageCreate(wire({
      clientNonce: "nonce",
      type: "system",
      systemKind: "thread",
      authorAvatar: "avatar",
      replyTo,
      approval,
    }), "channel-1")
    expect(projected).toEqual(expect.objectContaining({
      id: "m1",
      seq: 42,
      clientNonce: "nonce",
      type: "system",
      systemKind: "thread",
      authorId: "u1",
      authorName: "Gus",
      authorAvatar: "avatar",
      content: "hello",
      createdAt: "2026-08-06T00:00:00.000Z",
      replyTo,
      approval,
    }))
    expect(projectCommunityMessageCreate(Object.assign({}, wire(), { storageMetadata: { legacy: true } }), "channel-1"))
      .not.toHaveProperty("storageMetadata")
  })

  it("keeps valid embed fields and omits an entirely malformed field list", () => {
    const raw = projectCommunityMessageCreate(wire({ embeds: [
      { title: "Mixed", fields: [null, { name: "Key", value: "Value", inline: true }, { name: "Missing value" }] },
      { title: "Invalid", fields: [null, { name: "Missing value" }] },
    ] }), "channel-1")
    const result = presentCanonicalMessage(raw)
    expect(raw.embeds?.[0]).toMatchObject({ fields: [null, { name: "Key", value: "Value", inline: true }, { name: "Missing value" }] })
    expect(result.embeds).toEqual([
      { title: "Mixed", fields: [{ name: "Key", value: "Value", inline: true }] },
      { title: "Invalid", fields: undefined },
    ])
  })
  it("narrows embeds and maps safe image/file attachments", () => {
    const raw = projectCommunityMessageCreate(wire({
      embeds: [{ title: "Card", url: "https://example.com" }, { url: "missing-title" }, null],
      attachments: [
        { id: "a1", name: "photo.png", url: "/photo", thumbnailUrl: null, contentType: "image/png", sizeBytes: 2048, width: 640, height: 480 },
        { id: "a2", name: "doc.pdf", url: "/doc", thumbnailUrl: null, contentType: "application/pdf", sizeBytes: 2048, width: null, height: null },
        { id: "a3", name: "unsafe.svg", url: "/unsafe", thumbnailUrl: null, contentType: "image/svg+xml", sizeBytes: 1024, width: null, height: null },
      ],
    }), "channel-1")
    const projected = presentCanonicalMessage(raw)
    expect(raw.attachments?.map((row) => row.id)).toEqual(["a1", "a2", "a3"])
    expect(raw.embeds).toHaveLength(3)
    expect(projected.embeds).toEqual([{ title: "Card", url: "https://example.com" }])
    expect(projected.attachments).toEqual([
      { id: "a1", kind: "image", name: "photo.png", url: "/photo", contentType: "image/png", sizeBytes: 2048, width: 640, height: 480 },
      { id: "a2", kind: "file", name: "doc.pdf", url: "/doc", contentType: "application/pdf", sizeBytes: 2048, size: "2.0\u00A0KB" },
      { id: "a3", kind: "file", name: "unsafe.svg", url: "/unsafe", contentType: "image/svg+xml", sizeBytes: 1024, size: "1.0\u00A0KB" },
    ])
  })
})

describe("projectPostedMessage", () => {
  it.each([0, 46])("rejects raw old POST storage rows at seq %s", (seq) => {
    const replyTo = { authorId: "peer", id: "prior", authorName: "Peer", text: "quoted" }
    const attachments = [{ id: "file", name: "file.txt", url: "/file", thumbnailUrl: null,
      contentType: "text/plain", sizeBytes: 4, width: null, height: null }]
    const embeds = [{ title: "Card" }]
    const reactions = [{ emoji: "👍", count: 1, me: false, userIds: ["peer"] }]
    const thread = { id: "thread", name: "Thread", messageCount: 1, lastReplyAt: null }
    const row = { id: "legacy", channelId: "channel-1", seq, authorId: "author", authorName: "Author",
      authorImage: null, authorAvatarVersion: 4, createdAt: "2026-10-07T12:00:00Z", content: "body", type: "default",
      mentionType: null, replyToId: replyTo.id, replyTo, attachments, embeds, reactions, thread,
      clientNonce: "stored-nonce", authorEmail: "legacy@example.test", storageMetadata: { legacy: true } }

    expect(() =>
      projectPostedMessage(row as unknown as Parameters<typeof projectPostedMessage>[0], "accepted-nonce", "channel-1"),
    ).toThrow()
  })

  it.each([{ seq: undefined }, { seq: -1 }, { seq: 0.5 },
    { replyTo: { id: "prior", authorName: "Peer", text: "quoted", extra: true } },
  ])("rejects malformed current POST facts %j", (fields) => {
    const row = wire({ clientNonce: "nonce", authorId: "author", authorName: "Author" })
    expect(() => projectPostedMessage(Object.assign({}, row, fields), "nonce", "channel-1")).toThrow()
  })

  it("keeps full POST resource and confirmation requirements", () => {
    const full = { id: "full", channelId: "channel-1", seq: 47, authorId: "author", authorName: "Author",
      authorAvatar: null, authorAvatarVersion: 4, createdAt: "2026-10-07T12:00:00Z", content: "body", type: "chat" as const,
      replyToId: null, clientNonce: "nonce", attachments: [] }
    expect(projectPostedMessage(full, "nonce", "channel-1")).toEqual(full)
    for (const fields of [{ attachments: undefined }, { channelId: "foreign" }, { clientNonce: "foreign" }]) {
      expect(() => projectPostedMessage(Object.assign({}, full, fields), "nonce", "channel-1")).toThrow()
    }
  })

  it("falls back to an initial when the posted author has no canonical avatar", () => {
    const projected = projectPostedMessage(messageResourceFixture({
      id: "m2", channelId: "dm-1", seq: 43, clientNonce: "nonce-2", authorId: "u2", authorName: "Gus",
      authorAvatar: null, authorAvatarVersion: 0, content: "hello", createdAt: "2026-08-06T00:00:00.000Z",
    }), "nonce-2", "dm-1")
    expect(projected).toMatchObject({ authorAvatar: null, authorAvatarVersion: 0, clientNonce: "nonce-2" })
    expect(presentCanonicalMessage(projected).authorAvatar).toBe("G")
  })

  it("rejects an absent or mismatched actual POST channel scope", () => {
    const row = messageResourceFixture({ id: "m3", channelId: "dm-1", seq: 44, authorId: "u3", clientNonce: "nonce-3", content: "" })
    expect(() => projectPostedMessage(row, "nonce-3", "")).toThrow()
    expect(() => projectPostedMessage({ ...row, channelId: "other" }, "nonce-3", "dm-1"))
      .toThrow("Posted message confirmation mismatch")
    expect(projectPostedMessage(row, "nonce-3", "dm-1")).toEqual(row)
  })

  it("keeps required empty attachments and optional POST and WS rich content sparse", () => {
    const row = messageResourceFixture({ id: "m4", channelId: "dm-1", seq: 45, clientNonce: "nonce-4", authorId: "u4", content: "plain" })
    const posted = projectPostedMessage(row, "nonce-4", "dm-1")
    expect(projectPostedMessage({ ...row, attachments: [], embeds: [] }, "nonce-4", "dm-1"))
      .toMatchObject({ attachments: [], embeds: [] })
    for (const message of [posted, projectCommunityMessageCreate(wire(), "channel-1")]) {
      expect(message.attachments).toEqual([])
      expect(message).not.toHaveProperty("embeds")
      expect(message.channelId).toBe(message.id === "m4" ? "dm-1" : "channel-1")
      expect(message.replyToId).toBeNull()
      expect(message).not.toHaveProperty("replyTo")
    }
  })

  it.each([0, 46])("preserves all current POST rich facts at seq %s", (seq) => {
    const full = wire({ seq, clientNonce: "nonce", replyToId: "prior", replyTo: { id: "prior", authorId: "peer", authorName: "Peer" },
      attachments: [{ id: "file", name: "file.txt", url: "/file", thumbnailUrl: null, contentType: "text/plain", sizeBytes: 4, width: null, height: null }],
      embeds: [{ title: "Card" }], reactions: [{ emoji: "👍", count: 1, me: false, userIds: ["peer"] }],
      thread: { id: "thread", name: "Thread", messageCount: 1, lastReplyAt: null },
    })
    expect(projectPostedMessage(full, "nonce", "channel-1")).toEqual(full)
  })

  it("extracts decision_card embeds onto decisionCard and keeps old MessageEmbedSchema ignoring them", async () => {
    const { buildDecisionCardEmbed, DecisionCardInputSchema } = await import("@alook/shared")
    const { MessageEmbedSchema } = await import("@/lib/community/models/message")
    const card = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "Pick timing",
        questions: [
          {
            header: "Release",
            question: "Ship today?",
            options: [{ label: "Yes", recommended: true }, { label: "Later" }],
          },
        ],
      }),
      [{ userId: "u_gus", handle: "gus#1813" }],
    )
    expect(MessageEmbedSchema.safeParse(card).success).toBe(false)

    const linkEmbed = { title: "Release notes", url: "https://example.com" }
    const presented = presentCanonicalMessage(wire({ embeds: [card, linkEmbed] }))
    expect(presented.decisionCard).toEqual(card)
    expect(presented.embeds).toEqual([linkEmbed])

    const cardOnly = presentCanonicalMessage(wire({ embeds: [card] }))
    expect(cardOnly.decisionCard).toEqual(card)
    expect(cardOnly.embeds).toEqual([])
  })

  it("extracts alook_page embeds onto pages without duplicating them in generic embeds", () => {
    const pageEmbed = { kind: "alook_page", id: "pg_roadmap", type: "doc", title: "Q4 Launch Plan" }
    const linkEmbed = { title: "Release notes", url: "https://example.com" }

    const presented = presentCanonicalMessage(wire({ embeds: [pageEmbed, linkEmbed] }))
    expect(presented.pages).toEqual([pageEmbed])
    expect(presented.embeds).toEqual([linkEmbed])

    const pageOnly = presentCanonicalMessage(wire({ embeds: [pageEmbed] }))
    expect(pageOnly.pages).toEqual([pageEmbed])
    expect(pageOnly.embeds).toEqual([])
  })

  it("extracts bot_error embeds onto botError and keeps old MessageEmbedSchema ignoring them", async () => {
    const { buildBotErrorEmbed } = await import("@alook/shared")
    const { MessageEmbedSchema } = await import("@/lib/community/models/message")
    const card = buildBotErrorEmbed({
      botId: "bot_1",
      eventId: "ev_1",
      scope: "runtime",
      code: "provider_overloaded",
      message: "Upstream provider returned 529.",
      model: "claude-sonnet-4-6",
      occurredAt: "2026-09-09T06:24:12.000Z",
    })
    expect(MessageEmbedSchema.safeParse(card).success).toBe(false)

    const linkEmbed = { title: "Status", url: "https://example.com" }
    const presented = presentCanonicalMessage(wire({ embeds: [card, linkEmbed] }))
    expect(presented.botError).toEqual(card)
    expect(presented.embeds).toEqual([linkEmbed])

    const cardOnly = presentCanonicalMessage(wire({ embeds: [card] }))
    expect(cardOnly.botError).toEqual(card)
    expect(cardOnly.embeds).toEqual([])
  })

  it("extracts bot_memory_updated embeds onto botMemoryUpdate and keeps old MessageEmbedSchema ignoring them", async () => {
    const { buildBotMemoryUpdateEmbed } = await import("@alook/shared")
    const { MessageEmbedSchema } = await import("@/lib/community/models/message")
    const mem = buildBotMemoryUpdateEmbed({
      botId: "bot_1",
      eventId: "ev_mem_1",
      occurredAt: "2026-12-19T08:30:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      sections: [{ section: "Red Lines", changes: [{ op: "added", text: "- Keep UI clean." }] }],
      experiences: [{ path: "experiences/ci.md", op: "modified" }],
    })
    expect(MessageEmbedSchema.safeParse(mem).success).toBe(false)

    const presented = presentCanonicalMessage(wire({ type: "chat", content: "Updated memory (1 line, 1 experience)", embeds: [mem] }))
    expect(presented.botMemoryUpdate).toEqual(mem)
    expect(presented.embeds).toEqual([])
  })

  it("reuses memoized presented messages for unchanged canonical rows", () => {
    const row = wire({
      id: "m-memo",
      embeds: [{ title: "Release notes", url: "https://example.com" }],
      attachments: [{ id: "f1", name: "notes.txt", url: "/f1", thumbnailUrl: null, contentType: "text/plain", sizeBytes: 12, width: null, height: null }],
    })
    const first = presentCanonicalMessage(row)
    const second = presentCanonicalMessage(row)
    expect(second).toBe(first)
    expect(second.embeds).toBe(first.embeds)
    expect(second.attachments).toBe(first.attachments)

    const replyRow = wire({
      id: "m-memo-reply",
      replyToId: "m-parent",
      replyTo: { id: "m-parent", authorId: "peer", authorName: "Peer" },
    })
    const replyTarget = wire({ id: "m-parent", content: "Parent body" })
    const withoutTarget = presentCanonicalMessage(replyRow)
    const withReplyFirst = presentCanonicalMessage(replyRow, replyTarget)
    const withReplySecond = presentCanonicalMessage(replyRow, replyTarget)
    expect(withReplySecond).toBe(withReplyFirst)
    expect(withReplySecond).not.toBe(withoutTarget)
  })
})
