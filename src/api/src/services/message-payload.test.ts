import { afterEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  DECISION_CARD_MESSAGE_TYPE,
  type BotCreationPayload,
  type BotTriggerRequestPayload,
  type FriendApprovalPayload,
  type ServerSetupPayload,
} from "@alook/shared"
import { OWNER_MESSAGE_AUTH_EMBED_KIND, type OwnerMessageAuthInput } from "@alook/shared/owner-auth"
import { queries, type Database } from "@alook/shared/db"
import {
  appendOwnerMessageAuthEmbed,
  loadApiMessageContext,
  mapMessageForApi,
  mapMessageForWs,
  stripViewerHiddenEmbeds,
  type ApiMessagePayloadRow,
} from "./message-payload"
import { createActorEgress } from "./actor-egress"

function baseRow(overrides: Partial<ApiMessagePayloadRow> = {}): ApiMessagePayloadRow {
  return {
    id: "msg-1",
    authorId: "author-1",
    authorName: "Alice",
    authorImage: null,
    authorAvatarVersion: 0,
    content: "hello",
    type: "chat",
    mentionType: null,
    replyToId: null,
    embeds: undefined,
    seq: 1,
    createdAt: "2026-12-25T00:00:00.000Z",
    authorOwnerUserId: null,
    clientNonce: "row-nonce-1",
    ...overrides,
  }
}

describe("mapMessageForWs clientNonce handling", () => {
  it("always emits clientNonce: null for bot-authored rows via authorIsBot or authorOwnerUserId", () => {
    const byFlag = mapMessageForWs(
      baseRow({ authorId: "bot-1", authorName: "Bot", authorIsBot: true, clientNonce: "bot-row-nonce" }),
      { replyMap: new Map(), resourceAttachments: [], clientNonce: "bot-ctx-nonce" },
      BUSINESS_SCHEMA_VERSION,
      "ch-1",
    )
    expect(byFlag.clientNonce).toBeNull()

    const byOwner = mapMessageForWs(
      baseRow({
        authorId: "bot-2",
        authorName: "OwnedBot",
        authorOwnerUserId: "owner-1",
        clientNonce: "bot-row-nonce",
      }),
      { replyMap: new Map(), resourceAttachments: [], clientNonce: "bot-ctx-nonce" },
      BUSINESS_SCHEMA_VERSION,
      "ch-1",
    )
    expect(byOwner.clientNonce).toBeNull()
  })

  it("preserves non-srv clientNonce for human-authored WS events and strips srv: nonces", () => {
    const humanWs = mapMessageForWs(
      baseRow({ authorId: "human-1", authorIsBot: false, authorOwnerUserId: null }),
      { replyMap: new Map(), resourceAttachments: [], clientNonce: "human-opt-nonce-1" },
      BUSINESS_SCHEMA_VERSION,
      "ch-1",
    )
    expect(humanWs.clientNonce).toBe("human-opt-nonce-1")

    const srvWs = mapMessageForWs(
      baseRow({ authorId: "human-1", authorIsBot: false, authorOwnerUserId: null, clientNonce: "srv:internal" }),
      { replyMap: new Map(), resourceAttachments: [], clientNonce: "srv:internal" },
      BUSINESS_SCHEMA_VERSION,
      "ch-1",
    )
    expect(srvWs.clientNonce).toBeNull()
  })

  it("matches mapMessageForApi viewer scoping for clientNonce", () => {
    const row = baseRow({ authorId: "human-1", clientNonce: "human-opt-nonce-1" })
    const ownView = mapMessageForApi(
      row,
      { viewerId: "human-1", replyMap: new Map(), attachmentsByMessage: {}, reactionsByMessage: {} },
      BUSINESS_SCHEMA_VERSION,
      "ch-1",
    )
    const peerView = mapMessageForApi(
      row,
      { viewerId: "human-2", replyMap: new Map(), attachmentsByMessage: {}, reactionsByMessage: {} },
      BUSINESS_SCHEMA_VERSION,
      "ch-1",
    )
    expect(ownView.clientNonce).toBe("human-opt-nonce-1")
    expect(peerView.clientNonce).toBeNull()
  })
})

describe("loadApiMessageContext card sidecar hydration", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("hydrates all four card sidecars and merges prefetched and missing decision card responders/dismissals", async () => {
    const fakeDb = {} as Database
    const approvalPayload = { friendshipId: "fr-1", status: "pending" } as unknown as FriendApprovalPayload
    const botCreationPayload = { requestId: "bc-1", status: "pending" } as unknown as BotCreationPayload
    const serverSetupPayload = { requestId: "ss-1", status: "pending" } as unknown as ServerSetupPayload
    const botTriggerPayload = { requestId: "bt-1", category: "webhook" } as unknown as BotTriggerRequestPayload

    const approvalSpy = vi
      .spyOn(queries.communityFriendship, "hydrateApprovalsForDmMessages")
      .mockResolvedValue(new Map([["m_app", approvalPayload]]) as never)
    const creationSpy = vi
      .spyOn(queries.communityBotCreation, "hydrateCreationRequestsForDmMessages")
      .mockResolvedValue(new Map([["m_bc", botCreationPayload]]))
    const setupSpy = vi
      .spyOn(queries.communityServerSetup, "hydrateServerSetupRequestsForDmMessages")
      .mockResolvedValue(new Map([["m_ss", serverSetupPayload]]))
    const triggerSpy = vi
      .spyOn(queries.communityBotTriggerRequest, "hydrateBotTriggerRequestsForDmMessages")
      .mockResolvedValue(new Map([["m_bt", botTriggerPayload]]))
    const replierSpy = vi
      .spyOn(queries.communityMessage, "listReplierUserIdsByReplyTargets")
      .mockResolvedValue(new Map([["m_q2", ["u_r2"]]]))
    const dismissedSpy = vi
      .spyOn(queries.communityInbox, "listDismissedQuestionMessageIdsForUser")
      .mockResolvedValue(new Set(["m_q2"]))

    const roots = [
      { id: "m_app", channelId: "dm_1", type: "chat", friendshipId: "fr-1" },
      { id: "m_bc", channelId: "dm_1", type: "bot_creation_request", friendshipId: null },
      { id: "m_ss", channelId: "dm_1", type: "server_setup_request", friendshipId: null },
      { id: "m_bt", channelId: "dm_1", type: "bot_trigger_request", friendshipId: null },
      { id: "m_q1", channelId: "dm_1", type: DECISION_CARD_MESSAGE_TYPE, friendshipId: null },
      { id: "m_q2", channelId: "dm_1", type: DECISION_CARD_MESSAGE_TYPE, friendshipId: null },
    ]

    const context = await loadApiMessageContext(fakeDb, "u_viewer", roots.map((r) => r.id), async () => [], {
      skipEmpty: true,
      rootMessages: roots,
      prefetchedContext: {
        attachments: [],
        reactionsByMessage: {},
        replyRows: [],
        respondedUserIdsByMessageId: new Map([["m_q1", ["u_r1"]]]),
        dismissedQuestionMessageIds: new Set(["m_q1"]),
      },
    })

    expect(approvalSpy).toHaveBeenCalledWith(fakeDb, ["m_app"], "u_viewer")
    expect(creationSpy).toHaveBeenCalledWith(fakeDb, ["m_bc"], "u_viewer")
    expect(setupSpy).toHaveBeenCalledWith(fakeDb, ["m_ss"], "u_viewer")
    expect(triggerSpy).toHaveBeenCalledWith(fakeDb, ["m_bt"], "u_viewer")
    expect(replierSpy).toHaveBeenCalledWith(fakeDb, new Map([["dm_1", ["m_q2"]]]))
    expect(dismissedSpy).toHaveBeenCalledWith(fakeDb, "u_viewer", ["m_q2"])

    const ctx = context("dm_1")
    expect(ctx.approvalByMessageId?.get("m_app")).toBe(approvalPayload)
    expect(ctx.botCreationByMessageId?.get("m_bc")).toBe(botCreationPayload)
    expect(ctx.serverSetupByMessageId?.get("m_ss")).toBe(serverSetupPayload)
    expect(ctx.botTriggerByMessageId?.get("m_bt")).toBe(botTriggerPayload)
    expect(ctx.respondedUserIdsByMessageId?.get("m_q1")).toEqual(["u_r1"])
    expect(ctx.respondedUserIdsByMessageId?.get("m_q2")).toEqual(["u_r2"])
    expect(ctx.dismissedQuestionMessageIds).toEqual(new Set(["m_q1", "m_q2"]))
  })
})

describe("stripViewerHiddenEmbeds and actor-egress batch projection", () => {
  it("strips owner_message_auth, pii_redactions, and bot_trigger_request while keeping public embeds", async () => {
    const publicEmbed = { kind: "link_preview", url: "https://example.com" }
    const hiddenEmbeds = [
      { kind: "owner_message_auth", envelope: { ownerUserId: "u_owner", scope: "bot:message" } },
      { kind: "pii_redactions", spans: [] },
      { kind: "bot_trigger_request", payload: { requestId: "tr_1" } },
      publicEmbed,
    ]
    expect(stripViewerHiddenEmbeds(hiddenEmbeds, true)).toEqual([publicEmbed])
    expect(stripViewerHiddenEmbeds(hiddenEmbeds, false)).toEqual([
      { kind: "bot_trigger_request", payload: { requestId: "tr_1" } },
      publicEmbed,
    ])

    const egress = createActorEgress({} as Database, "viewer_1")
    const projected = await egress.projectBatchMessages(
      { kind: "dm", viewerId: "viewer_1" },
      [{
        authorId: "viewer_1",
        authorImage: null,
        authorAvatarVersion: 0,
        authorIsBot: false,
        authorOwnerUserId: null,
        clientNonce: "nonce-1",
        embeds: hiddenEmbeds,
      }],
    )
    expect(projected[0]!.embeds).toEqual([publicEmbed])
  })

  it("appendOwnerMessageAuthEmbed handles array, JSON string, malformed JSON, extra fields, and absent auth", () => {
    const auth: OwnerMessageAuthInput = {
      envelope: {
        v: 1,
        alg: "ed25519",
        keyId: "C".repeat(22),
        pubKey: "A".repeat(43),
        ownerUserId: "u_owner",
        scope: "bot:message",
        nonce: "D".repeat(24),
        iat: 1_700_000_000_000,
        payloadHash: "a".repeat(64),
        sig: "B".repeat(86),
      },
      clientMsgId: "cm_1",
    }
    const pub = { kind: "link_preview", url: "https://example.com" }

    expect(appendOwnerMessageAuthEmbed(undefined, undefined)).toBeUndefined()
    expect(appendOwnerMessageAuthEmbed('[{"kind":"x"}]', undefined)).toBe('[{"kind":"x"}]')
    expect(appendOwnerMessageAuthEmbed([pub], undefined)).toBe(JSON.stringify([pub]))

    const fromArr = JSON.parse(appendOwnerMessageAuthEmbed([pub], auth, { forwarded: true })!)
    expect(fromArr).toEqual([pub, { kind: OWNER_MESSAGE_AUTH_EMBED_KIND, v: 1, ...auth, forwarded: true }])

    const fromJson = JSON.parse(appendOwnerMessageAuthEmbed(JSON.stringify([pub]), auth)!)
    expect(fromJson).toEqual([pub, { kind: OWNER_MESSAGE_AUTH_EMBED_KIND, v: 1, ...auth }])

    const fromMalformed = JSON.parse(appendOwnerMessageAuthEmbed("{not-json", auth)!)
    expect(fromMalformed).toEqual([{ kind: OWNER_MESSAGE_AUTH_EMBED_KIND, v: 1, ...auth }])

    const fromUndef = JSON.parse(appendOwnerMessageAuthEmbed(undefined, auth)!)
    expect(fromUndef).toEqual([{ kind: OWNER_MESSAGE_AUTH_EMBED_KIND, v: 1, ...auth }])
  })
})
