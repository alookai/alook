import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Msg } from "@/lib/community/models/message"
import {
  MAX_LIVE_MESSAGE_DELTAS,
  emptyMessageOverlay,
  getOutboxRetryPayload,
  materializeMessageStream as materialize,
  reduceMessageOverlay,
  type CanonicalMessage,
  type MessageOverlayEvent,
  type MessageOverlayIds,
  type NewOutboxIntent,
} from "./message-stream"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { ingestMessages } from "@/lib/community-db/sync"

function message(id: string, seq: number, extra: Partial<CanonicalMessage> = {}): CanonicalMessage {
  return messageResourceFixture({ channelId: "channel",
    id,
    seq,
    type: "chat",
    authorId: "u1",
    authorName: "Gus",
    content: id,
    createdAt: `2026-08-06T00:00:${String(seq).padStart(2, "0")}.000Z`,
    ...extra,
  })
}

function localMessage(content: string): NewOutboxIntent["message"] {
  return {
    type: "chat",
    authorId: "u1",
    authorName: "Gus",
    content,
    createdAt: "2026-08-06T00:00:00.000Z",
  }
}

function intent(
  nonce: string,
  localOrdinal: number,
  extra: Partial<NewOutboxIntent> = {},
): NewOutboxIntent {
  const tempId = `temp_${nonce}`
  return {
    nonce,
    tempId,
    localOrdinal,
    message: localMessage(nonce),
    localUploads: [],
    ...extra,
  }
}

let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
beforeEach(async () => { owner = await createCommunityQueryOwner("u1") })
const canonicalRows = () => new Map([...owner.registry.collections.messages.values()].flatMap((row) =>
  typeof row.seq === "number" ? [[row.id, row as CanonicalMessage] as const] : []))
function materializeMessageStream(base: CanonicalMessage[], state: MessageOverlayIds) {
  return materialize(base, state, canonicalRows())
}
function apply(state: MessageOverlayIds, event: MessageOverlayEvent) {
  if (event.type === "wsMessage") ingestMessages(owner.registry, "channel", [event.message])
  if (event.type === "baseChanged") ingestMessages(owner.registry, "channel", event.messages)
  if (event.type === "postAck") throw new Error("POST confirmation belongs to the native mutation suite")
  return reduceMessageOverlay(state, event, canonicalRows())
}

function ids(base: CanonicalMessage[], state: MessageOverlayIds): string[] {
  return materializeMessageStream(base, state).map((row) => row.id)
}

function submit(state: MessageOverlayIds, value = intent("n1", 1)) {
  return apply(state, { type: "submit", intent: value }).state
}

function canonical(
  id = "m1",
  seq = 11,
  nonce = "n1",
  extra: Partial<CanonicalMessage> = {},
): CanonicalMessage {
  return message(id, seq, { clientNonce: nonce, authorName: "Canonical", ...extra })
}

function confirmation(nonce = "n1", id = "m1", seq = 11, extra: Partial<CanonicalMessage> = {}): MessageOverlayEvent {
  return { type: "wsMessage", message: canonical(id, seq, nonce, extra) }
}

describe("message stream monotonic visibility", () => {
  it("gives the original window priority over a live ID with the same author and nonce", () => {
    const state = apply(emptyMessageOverlay(), confirmation("same", "live", 20)).state
    expect(state.liveIds).toEqual(["live"])
    expect(materializeMessageStream([canonical("window", 5, "same")], state)).toEqual([
      expect.objectContaining({ id: "window", seq: 5, clientNonce: "same" }),
    ])
  })
  it("removes a canonical live row after a post-unit delete", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("m_delete", 11, "delete"),
    }).state

    state = apply(state, { type: "messageRemoved", messageId: "m_delete" }).state

    expect(state.liveIds.includes("m_delete")).toBe(false)
    expect(ids([], state)).toEqual([])
  })

  it("revokes preview URLs when a pending message is removed", () => {
    const state = submit(emptyMessageOverlay(), intent("delete", 1, {
      localUploads: [{
        file: {} as File,
        previewObjectUrl: "blob:delete-preview",
      }],
    }))
    const transition = apply(state, { type: "messageRemoved", messageId: "temp_delete" })

    expect(transition.state.outboxByNonce.has("delete")).toBe(false)
    expect(transition.effects).toEqual([{
      type: "revokeObjectUrl",
      url: "blob:delete-preview",
    }])
  })

  it("keeps a pending row when an anchor snapshot started first and resolves without it", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, {
      type: "baseChanged",
      messages: [message("anchor", 5)],
      latestSeq: 99,
    }).state

    expect(ids([message("anchor", 5)], state)).toEqual(["anchor", "temp_n1"])
  })

  it.each([
    ["confirmed → WS → stale snapshot", [
      confirmation(),
      { type: "wsMessage", message: canonical() },
      { type: "baseChanged", messages: [message("older", 5)], latestSeq: 10 },
    ]],
    ["WS → confirmed → stale snapshot", [
      { type: "wsMessage", message: canonical() },
      confirmation(),
      { type: "baseChanged", messages: [message("older", 5)], latestSeq: 10 },
    ]],
    ["stale snapshot → confirmed → delayed WS", [
      { type: "baseChanged", messages: [message("older", 5)], latestSeq: 10 },
      confirmation(),
      { type: "wsMessage", message: canonical() },
    ]],
    ["WS → stale snapshot → confirmed", [
      { type: "wsMessage", message: canonical() },
      { type: "baseChanged", messages: [message("older", 5)], latestSeq: 10 },
      confirmation(),
    ]],
  ] satisfies Array<[string, MessageOverlayEvent[]]>) (
    "%s always materializes exactly one canonical row",
    (_label, events) => {
      let state = submit(emptyMessageOverlay())
      for (const event of events) state = apply(state, event).state
      expect(ids([message("older", 5)], state)).toEqual(["older", "m1"])
      expect(materializeMessageStream([message("older", 5)], state)[1].authorName).toBe("Canonical")
    },
  )

  it("replaying a first-seen WS event after a snapshot overwrite attempt is idempotent", () => {
    const row = canonical()
    let state = apply(emptyMessageOverlay(), { type: "wsMessage", message: row }).state
    state = apply(state, { type: "baseChanged", messages: [], latestSeq: 12 }).state
    state = apply(state, { type: "wsMessage", message: row }).state

    expect(ids([], state)).toEqual(["m1"])
    expect(state.liveIds.length).toBe(1)
  })

  it("retains WS canonical rows when different authors reuse the same nonce", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("m1", 11, "same", { authorId: "u1" }),
    }).state
    state = apply(state, {
      type: "wsMessage",
      message: canonical("m2", 12, "same", { authorId: "u2" }),
    }).state

    expect(materializeMessageStream([], state).map(({ id, authorId }) => [id, authorId])).toEqual([
      ["m1", "u1"],
      ["m2", "u2"],
    ])
  })

  it("retains GET base rows when different authors reuse the same nonce", () => {
    const base = [
      canonical("m1", 11, "same", { authorId: "u1" }),
      canonical("m2", 12, "same", { authorId: "u2" }),
    ]

    expect(materializeMessageStream(base, emptyMessageOverlay()).map(({ id, authorId }) => [id, authorId])).toEqual([
      ["m1", "u1"],
      ["m2", "u2"],
    ])
  })

  it("does not use srv-prefixed nonce values as canonical identity", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("m1", 11, "srv:fallback", { authorId: "u1" }),
    }).state
    state = apply(state, {
      type: "wsMessage",
      message: canonical("m2", 12, "srv:fallback", { authorId: "u1" }),
    }).state
    const base = [
      canonical("m3", 13, "srv:fallback", { authorId: "u1" }),
      canonical("m4", 14, "srv:fallback", { authorId: "u1" }),
    ]

    expect(ids([], state)).toEqual(["m1", "m2"])
    expect(ids(base, emptyMessageOverlay())).toEqual(["m3", "m4"])
  })

  it("does not settle a viewer outbox intent from a peer WS row with the same nonce", () => {
    let state = submit(emptyMessageOverlay(), intent("same", 1, {
      message: { ...localMessage("mine"), authorId: "u1" },
    }))
    state = apply(state, {
      type: "wsMessage",
      message: canonical("m2", 12, "same", { authorId: "u2" }),
    }).state

    expect(state.outboxByNonce.has("same")).toBe(true)
    expect(ids([], state)).toEqual(["m2", "temp_same"])
  })

  it("does not settle a viewer outbox intent from a peer base row with the same nonce", () => {
    let state = submit(emptyMessageOverlay(), intent("same", 1, {
      message: { ...localMessage("mine"), authorId: "u1" },
    }))
    const peer = canonical("m2", 12, "same", { authorId: "u2" })
    state = apply(state, { type: "baseChanged", messages: [peer] }).state

    expect(state.outboxByNonce.has("same")).toBe(true)
    expect(ids([peer], state)).toEqual(["m2", "temp_same"])
  })

  it("retains server-id WS settlement when the canonical row omits the nonce", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, confirmation()).state
    state = apply(state, {
      type: "wsMessage",
      message: message("m1", 11, { authorId: "u1", authorName: "Canonical" }),
    }).state

    expect(state.outboxByNonce.size).toBe(0)
    expect(ids([], state)).toEqual(["m1"])
  })

  it("retains server-id base settlement when the canonical row omits the nonce", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, confirmation()).state
    const base = [message("m1", 11, { authorId: "u1", authorName: "Canonical" })]
    state = apply(state, { type: "baseChanged", messages: base }).state

    expect(state.outboxByNonce.size).toBe(0)
    expect(ids(base, state)).toEqual(["m1"])
  })

  it("materializes an outbox row synchronously when base/pages are absent", () => {
    const state = submit(emptyMessageOverlay())
    expect(ids([], state)).toEqual(["temp_n1"])
  })

  it("initializes submit state without accepting caller-supplied server identity", () => {
    const injected = {
      ...intent("n1", 1),
      status: "acked",
      uploadStatus: "settled",
      serverMessageId: "injected",
      serverSeq: 999,
      message: { ...localMessage("n1"), id: "injected", seq: 999, clientNonce: "other" },
    } as unknown as NewOutboxIntent

    const state = submit(emptyMessageOverlay(), injected)
    const stored = state.outboxByNonce.get("n1")
    expect(stored).toEqual(expect.objectContaining({
      status: "pending",
      uploadStatus: "none",
    }))
    expect(stored).not.toHaveProperty("serverMessageId")
    expect(stored).not.toHaveProperty("serverSeq")
    const materialized = materializeMessageStream([], state)[0]
    expect(materialized).toEqual(expect.objectContaining({
      id: "temp_n1",
      clientNonce: "n1",
    }))
    expect(materialized.seq).toBeUndefined()
  })

  it("retains mentionType in the retry payload", () => {
    let state = submit(emptyMessageOverlay(), intent("n1", 1, { mentionType: "everyone" }))
    expect(getOutboxRetryPayload(state, "n1")?.mentionType).toBe("everyone")
    state = apply(state, { type: "postFail", nonce: "n1" }).state
    state = apply(state, { type: "retry", nonce: "n1" }).state
    expect(getOutboxRetryPayload(state, "n1")?.mentionType).toBe("everyone")
  })

  it("failed retry reuses one nonce and converges through deduped ack + WS", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, { type: "postFail", nonce: "n1" }).state
    expect(materializeMessageStream([], state)[0].failed).toBe(true)

    state = apply(state, { type: "retry", nonce: "n1" }).state
    expect(state.outboxByNonce.size).toBe(1)
    expect(state.outboxByNonce.get("n1")?.status).toBe("pending")

    state = apply(state, confirmation()).state
    state = apply(state, { type: "wsMessage", message: canonical() }).state
    expect(ids([], state)).toEqual(["m1"])
    expect(state.outboxByNonce.size).toBe(0)
  })



  it("does not treat latestSeq as proof that an anchor window contains the row", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, confirmation()).state
    state = apply(state, {
      type: "baseChanged",
      messages: [message("anchor", 50)],
      latestSeq: 100,
    }).state

    expect(ids([message("anchor", 50)], state)).toEqual(["m1", "anchor"])
    expect(state.outboxByNonce.has("n1")).toBe(false)
  })

  it("settles an exact base hit into a bounded fallback that survives later window omission", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, confirmation()).state
    state = apply(state, {
      type: "baseChanged",
      messages: [canonical("m1", 11, "n1", { content: "from base" })],
    }).state

    expect(state.outboxByNonce.size).toBe(0)
    expect(state.liveIds).toContain("m1")
    expect(canonicalRows().get("m1")?.content).toBe("from base")
    expect(ids([canonical()], state)).toEqual(["m1"])

    state = apply(state, {
      type: "baseChanged",
      messages: [message("older", 5)],
      latestSeq: 50,
    }).state
    expect(ids([message("older", 5)], state)).toEqual(["older", "m1"])
    expect(materializeMessageStream([message("older", 5)], state)[1].content).toBe("from base")
  })

  it("keeps a realtime row as fallback after base contains it and later omits it", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("m1", 11, "n1", { content: "from ws" }),
    }).state
    state = apply(state, {
      type: "baseChanged",
      messages: [canonical("m1", 11, "n1", { content: "from base" })],
    }).state
    state = apply(state, { type: "baseChanged", messages: [], latestSeq: 50 }).state

    expect(materializeMessageStream([], state)).toEqual([
      expect.objectContaining({ id: "m1", seq: 11, content: "from base" }),
    ])
  })

  it("uses complete WS presentation for a same-nonce optimistic intent", () => {
    let state = submit(emptyMessageOverlay())
    state = apply(state, {
      type: "wsMessage",
      message: canonical("m1", 11, "n1", { content: "enriched", authorAvatar: "avatar" }),
    }).state

    expect(materializeMessageStream([], state)).toEqual([
      expect.objectContaining({ id: "m1", content: "enriched", authorAvatar: "avatar", failed: false }),
    ])
  })

  it("sorts canonical rows by seq and pending rows by explicit localOrdinal", () => {
    let state = submit(emptyMessageOverlay(), intent("n2", 2))
    state = submit(state, intent("n1", 1))

    expect(ids([message("m20", 20), message("m10", 10)], state)).toEqual([
      "m10", "m20", "temp_n1", "temp_n2",
    ])

    state = apply(state, confirmation("n2", "m15", 15)).state
    expect(ids([message("m20", 20), message("m10", 10)], state)).toEqual([
      "m10", "m15", "m20", "temp_n1",
    ])
  })

  it("bounds canonical live deltas to the existing 500-row live-tail scale", () => {
    let state = emptyMessageOverlay()
    for (let seq = 1; seq <= MAX_LIVE_MESSAGE_DELTAS + 2; seq++) {
      state = apply(state, { type: "wsMessage", message: message(`m${seq}`, seq) }).state
    }

    expect(state.liveIds.length).toBe(MAX_LIVE_MESSAGE_DELTAS)
    expect(state.liveIds.includes("m1")).toBe(false)
    expect(state.liveIds.includes("m2")).toBe(false)
    expect(state.liveIds.includes(`m${MAX_LIVE_MESSAGE_DELTAS + 2}`)).toBe(true)
  })

  it("returns the exact same state reference on baseChanged when liveIds and outbox are unchanged", () => {
    const initial = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("m1", 11, "n1", { content: "initial" }),
    }).state

    const sameBase = apply(initial, {
      type: "baseChanged",
      messages: [canonical("m1", 11, "n1", { content: "edited body" }), message("m10", 10)],
    })
    expect(sameBase.state).toBe(initial)
    expect(sameBase.effects).toEqual([])

    const unrelatedBase = apply(initial, {
      type: "baseChanged",
      messages: [message("m10", 10)],
      latestSeq: 11,
    })
    expect(unrelatedBase.state).toBe(initial)
    expect(unrelatedBase.effects).toEqual([])

    const replacedId = apply(initial, {
      type: "baseChanged",
      messages: [canonical("m1-server", 11, "n1", { content: "replaced" })],
    })
    expect(replacedId.state).not.toBe(initial)
    expect(replacedId.state.liveIds).toEqual(["m1-server"])

    const withOutbox = submit(replacedId.state, intent("n2", 2))
    const settled = apply(withOutbox, {
      type: "baseChanged",
      messages: [canonical("m2", 12, "n2")],
    })
    expect(settled.state).not.toBe(withOutbox)
    expect(settled.state.outboxByNonce.size).toBe(0)
    expect(settled.state.liveIds).toEqual(["m1-server", "m2"])
  })

  it("prunes contained liveIds and settled outbox entries when pruneContained is true while retaining uncontained gaps", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("m1", 11, "n1"),
    }).state
    state = apply(state, {
      type: "wsMessage",
      message: canonical("m_gap", 20, "n_gap"),
    }).state
    state = submit(state, intent("n2", 2, {
      localUploads: [{ file: {} as File, previewObjectUrl: "blob:prune-preview" }],
    }))

    const pruned = apply(state, {
      type: "baseChanged",
      messages: [canonical("m1", 11, "n1"), canonical("m2", 12, "n2")],
      pruneContained: true,
    })
    expect(pruned.state.liveIds).toEqual(["m_gap"])
    expect(pruned.state.outboxByNonce.size).toBe(0)
    expect(pruned.effects).toEqual([{ type: "revokeObjectUrl", url: "blob:prune-preview" }])

    const steady = apply(pruned.state, {
      type: "baseChanged",
      messages: [canonical("m1", 11, "n1"), canonical("m2", 12, "n2")],
      pruneContained: true,
    })
    expect(steady.state).toBe(pruned.state)
  })

  it("keeps compound (authorId, clientNonce) lookups collision-free without JSON.stringify", () => {
    const pairs: Array<[string, string]> = [
      ["a:b", "c"],
      ["a", "b:c"],
      ["a\0b", "c2"],
      ["a", "b\0c2"],
      ['a","b', "c3"],
      ["a", 'b","c3'],
      ["__proto__", "toString"],
      ["constructor", "valueOf"],
    ]

    let state = emptyMessageOverlay()
    for (let i = 0; i < pairs.length; i++) {
      const [authorId, nonce] = pairs[i]!
      state = submit(state, intent(nonce, i + 1, {
        message: { ...localMessage(`pending-${i}`), authorId },
      }))
    }

    const wsMessage = canonical("m-ab-c", 10, "c", { authorId: "a:b" })
    const baseMessages = pairs.map(([authorId, nonce], i) =>
      canonical(`m-base-${i}`, 20 + i, nonce, { authorId }),
    )
    const canonicalMap = new Map<string, CanonicalMessage>([
      [wsMessage.id, wsMessage],
      ...baseMessages.map((msg) => [msg.id, msg] as const),
    ])

    const stringifySpy = vi.spyOn(JSON, "stringify")

    // WS message for ("a:b", "c") settles ONLY ("a:b", "c"), never ("a", "b:c").
    const wsRes = reduceMessageOverlay(state, { type: "wsMessage", message: wsMessage }, canonicalMap)
    expect(wsRes.state.outboxByNonce.has("c")).toBe(false)
    expect(wsRes.state.outboxByNonce.has("b:c")).toBe(true)

    // A second WS message with the same ("a:b", "c") identity and a new id replaces the prior liveId.
    const wsReplacement = canonical("m-ab-c-v2", 11, "c", { authorId: "a:b" })
    canonicalMap.set(wsReplacement.id, wsReplacement)
    const wsReplaced = reduceMessageOverlay(wsRes.state, { type: "wsMessage", message: wsReplacement }, canonicalMap)
    expect(wsReplaced.state.liveIds).toEqual(["m-ab-c-v2"])

    // Outbox intent with srv: nonce is never matched as compound identity.
    const withSrvIntent = submit(wsReplaced.state, intent("srv:non-identity", 99, {
      message: { ...localMessage("srv-pending"), authorId: "a:b" },
    }))
    const srvBase = canonical("m-srv", 99, "srv:non-identity", { authorId: "a:b" })
    canonicalMap.set(srvBase.id, srvBase)

    // baseChanged for remaining pairs settles exact author+nonce pairs only.
    const baseRes = reduceMessageOverlay(withSrvIntent, { type: "baseChanged", messages: [...baseMessages, srvBase] }, canonicalMap)
    expect(baseRes.state.outboxByNonce.has("srv:non-identity")).toBe(true)
    expect(baseRes.state.outboxByNonce.size).toBe(1)
    expect(baseRes.state.liveIds).toHaveLength(pairs.length)
    expect(baseRes.state.liveIds).toContain("m-base-0")
    expect(baseRes.state.liveIds).not.toContain("m-ab-c-v2")

    const materialized = materialize(baseMessages, { ...baseRes.state, outboxByNonce: new Map() }, canonicalMap)
    expect(materialized.map(m => m.id)).toEqual(baseMessages.map(m => m.id))
    expect(stringifySpy).not.toHaveBeenCalled()
    stringifySpy.mockRestore()
  })
})

describe("attachment ownership effects", () => {
  const retryFile = { name: "notes.txt", size: 1024, type: "text/plain" } as File
  const retryThumbnail = new Blob(["thumbnail"], { type: "image/jpeg" })
  const settledAttachments: NonNullable<Msg["attachments"]> = [{
    kind: "image", contentType: "image/png",
    name: "photo.png",
    url: "/media/photo",
    thumbnailUrl: "/media/photo/thumbnail",
    width: 320,
    height: 240,
  }]
  const settledResourceAttachments = [{ id: "photo", name: "photo.png", url: "/media/photo", thumbnailUrl: "/media/photo/thumbnail", contentType: "image/png", sizeBytes: null, width: 320, height: 240 }]
  const attachedIntent = () => intent("files", 1, {
    localUploads: [
      { file: retryFile, thumbnailBlob: retryThumbnail, previewObjectUrl: "blob:a", width: 640, height: 480 },
      { file: { name: "photo.png", size: 2048, type: "image/png" } as File, previewObjectUrl: "blob:b", width: 320, height: 240 },
      { file: { name: "copy.txt", size: 1024, type: "text/plain" } as File, previewObjectUrl: "blob:a" },
    ],
  })

  it("keeps upload intent without inventing an attachment URL when preview is absent", () => {
    const local = { file: retryFile, thumbnailBlob: retryThumbnail }
    const state = submit(emptyMessageOverlay(), intent("no-preview", 1, { localUploads: [local] }))
    expect(materializeMessageStream([], state)[0].attachments).toBeUndefined()
    expect(getOutboxRetryPayload(state, "no-preview")?.localUploads[0].file).toBe(retryFile)
    expect(getOutboxRetryPayload(state, "no-preview")?.localUploads[0].thumbnailBlob).toBe(retryThumbnail)
  })
  it("initializes lifecycle and retains immutable upload inputs through retry", () => {
    let state = submit(emptyMessageOverlay(), attachedIntent())
    expect(state.outboxByNonce.get("files")).toEqual(expect.objectContaining({
      status: "pending",
      uploadStatus: "pending",
    }))

    state = apply(state, { type: "uploadFailed", nonce: "files" }).state
    state = apply(state, { type: "retry", nonce: "files" }).state

    const retried = state.outboxByNonce.get("files")
    expect(retried?.localUploads[0].file).toBe(retryFile)
    expect(retried?.localUploads[0].thumbnailBlob).toBe(retryThumbnail)
    expect(getOutboxRetryPayload(state, "files")?.localUploads[0].thumbnailBlob).toBe(retryThumbnail)
    expect(retried?.localUploads[0].previewObjectUrl).toBe("blob:a")
    expect(retried?.localUploads[0].width).toBe(640)
    expect(retried?.localUploads[0].height).toBe(480)
    expect(retried?.uploadStatus).toBe("pending")
    expect(materializeMessageStream([], state)[0].attachments).toEqual([
      { kind: "file", name: "notes.txt", url: "blob:a", contentType: "text/plain", sizeBytes: 1024, size: "1.0\u00A0KB" },
      { kind: "image", name: "photo.png", url: "blob:b", contentType: "image/png", sizeBytes: 2048, width: 320, height: 240 },
      { kind: "file", name: "copy.txt", url: "blob:a", contentType: "text/plain", sizeBytes: 1024, size: "1.0\u00A0KB" },
    ])
  })

  it("releases attachment previews on confirmation and never revokes twice on WS/base/clear", () => {
    let state = submit(emptyMessageOverlay(), attachedIntent())
    state = apply(state, {
      type: "uploadSettled",
      nonce: "files",
      attachments: [{ kind: "file", name: "notes.txt", url: "/media/notes", size: "1 KB" }],
    }).state
    const acked = apply(state, confirmation("files", "mf", 20))
    expect(acked.effects).toEqual([
      { type: "revokeObjectUrl", url: "blob:a" },
      { type: "revokeObjectUrl", url: "blob:b" },
    ])
    expect(acked.state.outboxByNonce.has("files")).toBe(false)

    const ws = apply(acked.state, { type: "wsMessage", message: canonical("mf", 20, "files") })
    expect(ws.effects).toEqual([])
    expect(ws.state.outboxByNonce.size).toBe(0)
    const base = apply(ws.state, { type: "baseChanged", messages: [canonical("mf", 20, "files")] })
    expect(base.effects).toEqual([])
    const cleared = apply(base.state, { type: "clear" })
    expect(cleared.effects).toEqual([])

    const replay = apply(cleared.state, { type: "wsMessage", message: canonical("mf", 20, "files") })
    expect(replay.effects).toEqual([])
    expect(ids([], replay.state)).toEqual(["mf"])
  })

  it.each([
    ["WS then base", (state: MessageOverlayIds) => {
      const ws = apply(state, {
        type: "wsMessage",
        message: canonical("mf", 20, "files", { attachments: settledResourceAttachments }),
      })
      return apply(ws.state, {
        type: "baseChanged",
        messages: [canonical("mf", 20, "files", { attachments: settledResourceAttachments })],
      }).state
    }],
  ])("preserves settled attachments through matching full canonical %s", (_label, arrange) => {
    let state = submit(emptyMessageOverlay(), attachedIntent())
    state = apply(state, {
      type: "uploadSettled",
      nonce: "files",
      attachments: settledAttachments,
    }).state

    const converged = arrange(state)
    const currentBase = canonicalRows().get("mf")!

    expect(converged.outboxByNonce.size).toBe(0)
    expect(converged.liveIds).toContain("mf")
    expect(canonicalRows().get("mf")?.attachments).toEqual(settledResourceAttachments)
    expect(materializeMessageStream([currentBase], converged)[0]?.attachments).toEqual(
      settledAttachments.map((attachment) => ({ ...attachment, id: "photo" })),
    )
  })

  it("lets an explicit canonical empty attachment list replace prior attachments", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("mf", 20, "files", { attachments: settledResourceAttachments }),
    }).state

    const emptyCanonical = canonical("mf", 20, "files", { attachments: [] })
    state = apply(state, {
      type: "baseChanged",
      messages: [emptyCanonical],
    }).state

    expect(state.liveIds).toContain("mf")
    expect(canonicalRows().get("mf")?.attachments).toEqual([])
    expect(materializeMessageStream([emptyCanonical], state)[0]?.attachments).toEqual([])
  })

  it("lets explicit canonical attachments replace prior attachments", () => {
    const replacement: NonNullable<Msg["attachments"]> = [{
      id: "replacement",
      kind: "file",
      name: "canonical.txt",
      url: "/media/canonical",
      sizeBytes: 2048, size: "2.0\u00A0KB",
    }]
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("mf", 20, "files", { attachments: settledResourceAttachments }),
    }).state

    const replacementCanonical = canonical("mf", 20, "files", {
      attachments: [{ id: "replacement", name: "canonical.txt", url: "/media/canonical", sizeBytes: 2048, thumbnailUrl: null, contentType: null, width: null, height: null }],
    })
    state = apply(state, {
      type: "baseChanged",
      messages: [replacementCanonical],
    }).state

    expect(state.liveIds).toContain("mf")
    expect(canonicalRows().get("mf")?.attachments).toEqual([{ id: "replacement", name: "canonical.txt", url: "/media/canonical", sizeBytes: 2048, thumbnailUrl: null, contentType: null, width: null, height: null }])
    expect(materializeMessageStream([replacementCanonical], state)[0]?.attachments).toEqual(
      replacement,
    )
  })

  it("preserves complete canonical attachments when reconciling a matching nonce under a new id", () => {
    let state = apply(emptyMessageOverlay(), {
      type: "wsMessage",
      message: canonical("ws-id", 20, "files", { attachments: settledResourceAttachments }),
    }).state
    const completeBase = canonical("base-id", 20, "files", { attachments: settledResourceAttachments })
    state = apply(state, { type: "baseChanged", messages: [completeBase] }).state

    expect(materializeMessageStream([completeBase], state)).toEqual([
      expect.objectContaining({ id: "base-id", attachments: settledAttachments.map((attachment) => ({ ...attachment, id: "photo" })) }),
    ])
  })

  it("revokes once when WS wins before ack, while postFail keeps previews owned", () => {
    const submitted = submit(emptyMessageOverlay(), attachedIntent())
    const failed = apply(submitted, { type: "postFail", nonce: "files" })
    expect(failed.effects).toEqual([])
    expect(failed.state.outboxByNonce.get("files")?.localUploads).toHaveLength(3)

    const ws = apply(submitted, { type: "wsMessage", message: canonical("mf", 20, "files") })
    expect(ws.effects).toEqual([
      { type: "revokeObjectUrl", url: "blob:a" },
      { type: "revokeObjectUrl", url: "blob:b" },
    ])
    const lateAck = apply(ws.state, confirmation("files", "mf", 20))
    expect(lateAck.effects).toEqual([])
  })

  it("retains upload failure across retry and only dismisses explicitly", () => {
    let state = submit(emptyMessageOverlay(), attachedIntent())
    state = apply(state, { type: "uploadFailed", nonce: "files" }).state
    expect(state.outboxByNonce.get("files")).toEqual(expect.objectContaining({
      status: "failed",
      uploadStatus: "failed",
    }))

    state = apply(state, { type: "retry", nonce: "files" }).state
    expect(state.outboxByNonce.get("files")).toEqual(expect.objectContaining({
      status: "pending",
      uploadStatus: "pending",
    }))

    state = apply(state, { type: "uploadFailed", nonce: "files" }).state
    const dismissed = apply(state, { type: "dismissFailed", nonce: "files" })
    expect(dismissed.effects).toHaveLength(2)
    expect(dismissed.state.outboxByNonce.size).toBe(0)
  })

  it("terminally rejects a confirmed non-commit and revokes owned URLs once", () => {
    const state = submit(emptyMessageOverlay(), attachedIntent())
    const rejected = apply(state, { type: "terminalReject", nonce: "files" })

    expect(rejected.state.outboxByNonce.size).toBe(0)
    expect(rejected.effects).toEqual([
      { type: "revokeObjectUrl", url: "blob:a" },
      { type: "revokeObjectUrl", url: "blob:b" },
    ])
    expect(apply(rejected.state, { type: "terminalReject", nonce: "files" }).effects).toEqual([])
  })

  it("emits cleanup exactly once for canonical base absorption and clear", () => {
    const state = submit(emptyMessageOverlay(), attachedIntent())
    const acked = apply(state, confirmation("files", "mf", 20))
    expect(acked.effects).toHaveLength(2)
    const absorbed = apply(acked.state, { type: "baseChanged", messages: [canonical("mf", 20, "files")] })
    expect(absorbed.effects).toEqual([])

    const absorbedAgain = apply(absorbed.state, { type: "baseChanged", messages: [canonical("mf", 20, "files")] })
    expect(absorbedAgain.effects).toEqual([])

    const withSecond = submit(absorbedAgain.state, intent("second", 2, {
      localUploads: [{ file: { name: "second.txt" } as File, previewObjectUrl: "blob:c" }],
    }))
    const cleared = apply(withSecond, { type: "clear" })
    expect(cleared.effects).toEqual([{ type: "revokeObjectUrl", url: "blob:c" }])
    expect(cleared.state).toEqual(emptyMessageOverlay())
  })

  it("preserves analyticsOperation across postFail and retry while omitting it on ordinary sends", () => {
    let state = submit(emptyMessageOverlay(), intent("dc_nonce", 1, {
      analyticsOperation: "decision_card.respond",
    }))
    state = submit(state, intent("chat_nonce", 2))

    expect(getOutboxRetryPayload(state, "dc_nonce")?.analyticsOperation).toBe("decision_card.respond")
    expect(getOutboxRetryPayload(state, "chat_nonce")).not.toHaveProperty("analyticsOperation")

    state = apply(state, { type: "postFail", nonce: "dc_nonce" }).state
    state = apply(state, { type: "retry", nonce: "dc_nonce" }).state
    expect(getOutboxRetryPayload(state, "dc_nonce")?.analyticsOperation).toBe("decision_card.respond")
  })

  it("revokes newly allocated blob URLs when hydrateFailed receives a duplicate nonce", () => {
    const existing = submit(emptyMessageOverlay(), intent("dup_n", 1))
    const dup = apply(existing, {
      type: "hydrateFailed",
      uploadStatus: "failed",
      intent: intent("dup_n", 2, {
        localUploads: [{ file: { name: "a.png" } as File, previewObjectUrl: "blob:dup-1" }],
      }),
    })
    expect(dup.state).toBe(existing)
    expect(dup.effects).toEqual([{ type: "revokeObjectUrl", url: "blob:dup-1" }])
  })
})
