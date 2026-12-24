import { describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { mapMessageForApi, mapMessageForWs, type ApiMessagePayloadRow } from "./message-payload"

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
