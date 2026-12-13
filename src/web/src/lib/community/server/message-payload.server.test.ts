import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { beforeEach, describe, it, expect, vi } from "vitest"
const creationMocks = vi.hoisted(() => ({ hydrate: vi.fn(), approvals: vi.fn(), attachments: vi.fn(), reactions: vi.fn() }))
vi.mock("@alook/shared", async () => {
  const actual = await vi.importActual<typeof import("@alook/shared")>("@alook/shared")
  return { ...actual, queries: { ...actual.queries, communityFriendship: { ...actual.queries.communityFriendship, hydrateApprovalsForDmMessages: creationMocks.approvals }, communityBotCreation: { hydrateCreationRequestsForDmMessages: creationMocks.hydrate }, communityAttachment: { listByMessageIds: creationMocks.attachments }, communityReaction: { listReactionsByMessageIds: creationMocks.reactions } } }
})
import { flattenMessageItems } from "../messages/message-list-items"
import { presentCanonicalMessage } from "../messages/message-wire"
import { botCreationFixture } from "@/test/bot-creation-fixtures"
import { readCommunityMessageResource, mapMessageForApi, mapMessageForWs, type MessagePayloadRow } from "./message-payload.server"

const baseRow: MessagePayloadRow = {
  id: "m1",
  authorId: "u_alice",
  authorAvatarVersion: 0,
  authorName: "Alice",
  authorImage: "https://avatars/alice.png",
  content: "hello",
  type: null,
  mentionType: null,
  replyToId: null,
  embeds: null,
  seq: 42,
  createdAt: "2026-07-03T12:00:00.000Z",
}

const emptyApiCtx = { viewerId: "u_alice",
  replyMap: new Map(),
  attachmentsByMessage: {},
  reactionsByMessage: {},
}

const emptyWsCtx = { replyMap: new Map(), resourceAttachments: [] }

describe("mapMessageForApi", () => {
  it("returns the core author/content/timestamp fields with avatar fallback", () => {
    const out = mapMessageForApi(baseRow, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.id).toBe("m1")
    expect(out.authorName).toBe("Alice")
    expect(out.authorAvatar).toBe("https://avatars/alice.png")
    expect(out.content).toBe("hello")
    expect(out.createdAt).toBe("2026-07-03T12:00:00.000Z")
  })

  it("coerces null content to empty string (message with attachments only)", () => {
    const out = mapMessageForApi({ ...baseRow, content: null }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.content).toBe("")
  })

  it("keeps a null stored avatar as null in the full resource", () => {
    const out = mapMessageForApi({ ...baseRow, authorImage: null, authorName: "Alice" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.authorAvatar).toBeNull()
  })

  it("maps ordinary rows to type: \"chat\" (never undefined — #12's exhaustive discriminator) and surfaces `system` verbatim", () => {
    expect(mapMessageForApi({ ...baseRow, type: null }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel").type).toBe("chat")
    expect(mapMessageForApi({ ...baseRow, type: "default" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel").type).toBe("chat")
    expect(mapMessageForApi({ ...baseRow, type: "system" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel").type).toBe("system")
  })

  it("splits `type: \"thread_created\"` into { type: \"system\", systemKind: \"thread\" }", () => {
    const out = mapMessageForApi({ ...baseRow, type: "thread_created" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.type).toBe("system")
    expect(out.systemKind).toBe("thread")
  })

  it("a bare `type: \"system\"` row (no known kind) omits systemKind", () => {
    const out = mapMessageForApi({ ...baseRow, type: "system" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.systemKind).toBeUndefined()
  })

  it("resolves replyTo from an in-scope replyMap entry", () => {
    const replyMap = new Map([["m0", { id: "m0", authorId: "bob", authorName: "Bob", content: "hey there" }]])
    const out = mapMessageForApi({ ...baseRow, replyToId: "m0" }, { ...emptyApiCtx, replyMap }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.replyTo).toEqual({ id: "m0", authorId: "bob", authorName: "Bob" })
  })

  it("emits { deleted: true } when replyToId is set but the target is missing (out-of-scope filtered upstream)", () => {
    const out = mapMessageForApi({ ...baseRow, replyToId: "m-gone" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.replyTo).toEqual({ id: "m-gone", authorName: "Deleted user", deleted: true })
  })

  it("gives API and WS the same relation without copying source text", () => {
    const long = "x".repeat(500)
    const replyMap = new Map([["m0", { id: "m0", authorId: "bob", authorName: "Bob", content: long }]])
    const apiOut = mapMessageForApi({ ...baseRow, replyToId: "m0" }, { ...emptyApiCtx, replyMap }, BUSINESS_SCHEMA_VERSION, "channel")
    const wsOut = mapMessageForWs({ ...baseRow, replyToId: "m0" }, { ...emptyWsCtx, replyMap }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(apiOut.replyTo).toEqual(wsOut.replyTo)
    expect(apiOut.replyTo).not.toHaveProperty("text")
  })

  it("omits attachments/reactions when there are none", () => {
    const out = mapMessageForApi(baseRow, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.attachments).toEqual([])
    expect(out.reactions).toBeUndefined()
  })

  it("passes through UI-shaped attachments and reactions", () => {
    const out = mapMessageForApi(baseRow, {
      ...emptyApiCtx,
      attachmentsByMessage: {
        m1: [{ id: "a", name: "a.png", url: "/a.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: null, width: null, height: null }],
      },
      reactionsByMessage: {
        m1: [{ emoji: "🎉", count: 2, me: true, userIds: ["u_alice", "u_bob"] }],
      },
    }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.attachments).toEqual([{ id: "a", name: "a.png", url: "/a.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: null, width: null, height: null }])
    expect(out.reactions).toEqual([{ emoji: "🎉", count: 2, me: true, userIds: ["u_alice", "u_bob"] }])
  })

  it("adds thread info only when threadByMessageId hits", () => {
    const threadByMessageId = new Map([["m1", { id: "t1", name: "post title", messageCount: 5 }]])
    const withThread = mapMessageForApi(baseRow, { ...emptyApiCtx, threadByMessageId }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(withThread.thread).toEqual({ id: "t1", name: "post title", messageCount: 5 })

    const withoutThread = mapMessageForApi(baseRow, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(withoutThread.thread).toBeUndefined()
  })

  it.each(["u_alice", "other-viewer"])("keeps message and New row identity through actual WS to GET with viewer=%s", viewerId => {
    const row = { ...baseRow, clientNonce: "client-1" }
    const live = mapMessageForWs(row, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel")
    const refreshed = mapMessageForApi(row, { ...emptyApiCtx, viewerId }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(live.clientNonce).toBe("client-1")
    expect(refreshed.clientNonce).toBe(viewerId === row.authorId ? "client-1" : null)
    const keys = (resource: typeof live) => flattenMessageItems([presentCanonicalMessage(resource)],
      resource.id, false, false, true, viewerId).map(item => item.key)
    expect(keys(refreshed)).toEqual(keys(live))
    expect(refreshed.id).toBe(live.id)
    expect(refreshed.authorId).toBe(live.authorId)
  })

  it("returns client-provided nonces and filters srv fallbacks", () => {
    expect(mapMessageForApi({ ...baseRow, clientNonce: "client-1" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel").clientNonce)
      .toBe("client-1")
    expect(mapMessageForApi({ ...baseRow, clientNonce: "srv:fallback" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel").clientNonce)
      .toBeNull()
    expect(mapMessageForApi({ ...baseRow, clientNonce: null }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel").clientNonce)
      .toBeNull()
  })
})

describe("mapMessageForWs", () => {
  it("preserves the required server seq", () => {
    expect(mapMessageForWs(baseRow, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").seq).toBe(42)
  })

  it("maps ordinary rows to type: \"chat\" (was \"default\" before #12's exhaustive discriminator)", () => {
    expect(mapMessageForWs({ ...baseRow, type: null }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").type).toBe("chat")
    expect(mapMessageForWs({ ...baseRow, type: "default" }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").type).toBe("chat")
    expect(mapMessageForWs({ ...baseRow, type: "system" }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").type).toBe("system")
  })

  it("splits `type: \"thread_created\"` into { type: \"system\", systemKind: \"thread\" } for both mappers", () => {
    const wsOut = mapMessageForWs({ ...baseRow, type: "thread_created" }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(wsOut.type).toBe("system")
    expect(wsOut.systemKind).toBe("thread")

    const apiOut = mapMessageForApi({ ...baseRow, type: "thread_created" }, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(apiOut.type).toBe("system")
    expect(apiOut.systemKind).toBe("thread")
  })

  it("a bare `type: \"system\"` row (no known kind) round-trips to { type: \"system\" } with systemKind omitted", () => {
    const out = mapMessageForWs({ ...baseRow, type: "system" }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.type).toBe("system")
    expect(out.systemKind).toBeUndefined()
  })

  it("carries replyTo and mentionType — regression for the thread-payload skip bug", () => {
    const replyMap = new Map([["m0", { id: "m0", authorId: "bob", authorName: "Bob", content: "hey there" }]])
    const out = mapMessageForWs(
      { ...baseRow, replyToId: "m0", mentionType: "everyone" },
      { ...emptyWsCtx, replyMap }, BUSINESS_SCHEMA_VERSION, "channel"
    )
    expect(out.replyTo).toEqual({ id: "m0", authorId: "bob", authorName: "Bob" })
    expect(out.mentionType).toBe("everyone")
  })

  it("narrows non-array embeds to undefined (WS schema demands unknown[])", () => {
    expect(mapMessageForWs({ ...baseRow, embeds: null }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").embeds).toBeUndefined()
    expect(mapMessageForWs({ ...baseRow, embeds: { foo: 1 } }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").embeds).toBeUndefined()
    expect(mapMessageForWs({ ...baseRow, embeds: [{ url: "x" }] }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").embeds).toEqual([{ url: "x" }])
  })

  it("returns raw attachment shape (id/filename/url/contentType/size)", () => {
    const out = mapMessageForWs(baseRow, {
      ...emptyWsCtx,
      resourceAttachments: [
        { id: "a1", name: "x.png", url: "/x.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: 4096, width: null, height: null },
      ],
    }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.attachments).toEqual([
      { id: "a1", name: "x.png", url: "/x.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: 4096, width: null, height: null },
    ])
  })

  it("omits attachments when the raw list is empty", () => {
    expect(mapMessageForWs(baseRow, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").attachments).toEqual([])
  })

  it("includes width/height on an image attachment when present on the input", () => {
    const out = mapMessageForWs(baseRow, {
      ...emptyWsCtx,
      resourceAttachments: [
        { id: "a1", name: "x.png", url: "/x.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: 4096, width: 1920, height: 1080 },
      ],
    }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.attachments).toEqual([
      { id: "a1", name: "x.png", url: "/x.png", thumbnailUrl: null, contentType: "image/png", sizeBytes: 4096, width: 1920, height: 1080 },
    ])
  })

  it("coerces null content to empty string (attachments-only message)", () => {
    expect(mapMessageForWs({ ...baseRow, content: null }, emptyWsCtx, BUSINESS_SCHEMA_VERSION, "channel").content).toBe("")
  })
})


describe("attachment contract selection", () => {
  it("keeps exact nullable attachment facts only on the current contract", () => {
    const attachment = { id: "attachment", name: "file.bin", url: "/file", thumbnailUrl: null, contentType: null, sizeBytes: null, width: null, height: null }
    const ctx = { ...emptyApiCtx, attachmentsByMessage: { m1: [attachment] } }
    for (const contract of [1, 2, 3, 6]) expect(() => mapMessageForApi(baseRow, ctx, contract, "channel")).toThrow("protocol mismatch")
    expect(mapMessageForApi({ ...baseRow, authorAvatarVersion: 2 }, ctx, BUSINESS_SCHEMA_VERSION, "channel").attachments).toEqual([attachment])
  })
})


describe("single-message creation payload hydration", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    creationMocks.attachments.mockResolvedValue([])
    creationMocks.reactions.mockResolvedValue([])
  })
  it.each(["default", "friend_approval"])("does not query creation requests for %s", async type => {
    await readCommunityMessageResource({} as never, "viewer", { ...baseRow, type, channelId: "dm" }, BUSINESS_SCHEMA_VERSION)
    expect(creationMocks.hydrate).not.toHaveBeenCalled()
  })
  it("hydrates a root friendship card from its canonical relation rather than raw content", async () => {
    const profile = { id: "peer", name: "Peer", discriminator: "0042", image: null, avatarVersion: 0 }
    const approval = { friendshipId: "friendship", status: "pending" as const, waitingOn: "you" as const, otherProfile: profile, botProfile: { ...profile, id: "bot" } }
    creationMocks.approvals.mockResolvedValue(new Map([[baseRow.id, approval]]))
    const resource = await readCommunityMessageResource({} as never, "viewer", { ...baseRow, friendshipId: approval.friendshipId, channelId: "dm" }, BUSINESS_SCHEMA_VERSION)
    expect(creationMocks.approvals).toHaveBeenCalledExactlyOnceWith({}, [baseRow.id], "viewer")
    expect(resource.message.approval).toEqual(approval)
    expect(resource.message.content).toBe(baseRow.content)
  })
  it("hydrates a creation card with the same immutable owner identity", async () => {
    const payload = botCreationFixture()
    creationMocks.hydrate.mockResolvedValue(new Map([[baseRow.id, payload]]))
    const message = await readCommunityMessageResource({} as never, "viewer", { ...baseRow, type: "bot_creation_request", channelId: "dm" }, BUSINESS_SCHEMA_VERSION)
    expect(creationMocks.hydrate).toHaveBeenCalledExactlyOnceWith({}, [baseRow.id], "viewer")
    expect(message.message.botCreation).toEqual(payload)
    expect(message.message.botCreation).not.toHaveProperty("canDecide")
  })

  it("validates profiles and graph completeness without re-parsing each message resource", async () => {
    const { readCommunityMessageProfiles } = await import("./message-payload.server")
    const { CommunityMessageResourceSchema } = await import("@alook/shared")
    const mapped = mapMessageForApi(baseRow, emptyApiCtx, BUSINESS_SCHEMA_VERSION, "channel")
    const parseSpy = vi.spyOn(CommunityMessageResourceSchema, "parse")
    try {
      const profiles = await readCommunityMessageProfiles(
        {} as never,
        [mapped],
        async () => [{ id: mapped.authorId, name: "Alice", discriminator: "0001", avatar: null, avatarVersion: 0 }],
      )
      expect(profiles).toHaveLength(1)
      expect(parseSpy).not.toHaveBeenCalled()

      await expect(
        readCommunityMessageProfiles({} as never, [mapped], async () => []),
      ).rejects.toThrow("Message profile missing or duplicated")
    } finally {
      parseSpy.mockRestore()
    }
  })
})

describe("pii_redactions server-side non-owner privacy stripping", () => {
  const botRow: MessagePayloadRow = {
    ...baseRow,
    id: "m_pii",
    authorId: "bot_cecilia",
    authorName: "Cecilia",
    authorOwnerUserId: "u_owner",
    content: "Contact [REDACTED_EMAIL] and ***",
    embeds: [
      {
        kind: "pii_redactions",
        spans: [
          { start: 8, end: 24, filterId: "builtin.emails", filterName: "Email addresses" },
          { start: 29, end: 32, filterId: "custom.secret", filterName: "Project X Secret" },
        ],
      },
    ],
  }

  it("preserves filterId and filterName for the bot owner on HTTP reads", () => {
    const out = mapMessageForApi(botRow, { ...emptyApiCtx, viewerId: "u_owner" }, BUSINESS_SCHEMA_VERSION, "channel")
    expect(out.embeds).toEqual(botRow.embeds)
  })

  it("strips filterId and filterName for non-owners, the bot itself, and rows missing authorOwnerUserId (fail-closed)", () => {
    const expectedStripped = [
      {
        kind: "pii_redactions",
        spans: [
          { start: 8, end: 24 },
          { start: 29, end: 32 },
        ],
      },
    ]

    for (const [row, viewerId] of [
      [botRow, "u_stranger"],
      [botRow, "bot_cecilia"],
      [{ ...botRow, authorOwnerUserId: null }, "u_owner"],
      [{ ...botRow, authorOwnerUserId: undefined }, "u_owner"],
    ] as const) {
      const out = mapMessageForApi(row, { ...emptyApiCtx, viewerId }, BUSINESS_SCHEMA_VERSION, "channel")
      expect(out.embeds).toEqual(expectedStripped)
      expect(JSON.stringify(out)).not.toContain("Project X Secret")
      expect(JSON.stringify(out)).not.toContain("custom.secret")
    }
  })
})
