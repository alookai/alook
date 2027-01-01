import type { Msg, SendAttachment, CanonicalMessage } from "@/lib/community/models/message"
import type { MentionType } from "@alook/shared"
import type { MessageSendAnalyticsOperation } from "./message-send-input"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import { presentMessageAttachment } from "@/lib/community/media/attachment-presentation"

export const MAX_LIVE_MESSAGE_DELTAS = 500

export type { CanonicalMessage } from "@/lib/community/models/message"

export type MessageStreamScope =
  | { kind: "channel"; id: string; serverId: string }
  | { kind: "dm"; id: string }

type LocalUploadInput = Readonly<SendAttachment>

type LocalOutboxMessage = Omit<Msg, "id" | "seq" | "clientNonce" | "failed">

export type NewOutboxIntent = Readonly<{
  nonce: string
  tempId: string
  localOrdinal: number
  message: LocalOutboxMessage
  localUploads: readonly LocalUploadInput[]
  mentionType?: MentionType
  analyticsOperation?: MessageSendAnalyticsOperation
}>

export type OutboxRetryPayload = Readonly<{
  nonce: string
  message: Msg
  localUploads: NewOutboxIntent["localUploads"]
  uploadStatus: "none" | "pending" | "settled" | "failed"
  mentionType?: MentionType
  analyticsOperation?: MessageSendAnalyticsOperation
}>

export type OutboxIntent = Omit<NewOutboxIntent, "message"> & {
  message: Msg
  status: "pending" | "failed"
  uploadStatus: "none" | "pending" | "settled" | "failed"
}

type MessageOverlayEffect = {
  type: "revokeObjectUrl"
  url: string
}

export type MessageOverlayIds = {
  liveIds: readonly string[]
  outboxByNonce: ReadonlyMap<string, OutboxIntent>
}

export type MessageOverlayTransition = {
  state: MessageOverlayIds
  effects: MessageOverlayEffect[]
}

export type MessageOverlayEvent =
  | { type: "submit"; intent: NewOutboxIntent }
  | {
      type: "hydrateFailed"
      intent: NewOutboxIntent
      uploadStatus: "none" | "settled" | "failed"
      settledAttachments?: Msg["attachments"]
    }
  | { type: "uploadFileSettled"; nonce: string; index: number; attachmentId: string; hasThumbnail?: boolean }
  | { type: "uploadSettled"; nonce: string; attachments: Msg["attachments"] }
  | { type: "uploadFailed"; nonce: string }
  | { type: "postAck"; nonce: string; message: CanonicalMessage }
  | { type: "postFail"; nonce: string }
  | { type: "terminalReject"; nonce: string }
  | { type: "retry"; nonce: string }
  | { type: "wsMessage"; message: CanonicalMessage }
  | { type: "messageRemoved"; messageId: string }
  | { type: "baseChanged"; messages: CanonicalMessage[]; latestSeq?: number; pruneContained?: boolean }
  | { type: "dismissFailed"; nonce: string }
  | { type: "clear" }

type MaterializedEntry = {
  message: Msg
  localOrdinal?: number
}

export function emptyMessageOverlay(): MessageOverlayIds {
  return {
    liveIds: [],
    outboxByNonce: new Map(),
  }
}

function unchanged(state: MessageOverlayIds): MessageOverlayTransition {
  return { state, effects: [] }
}

function revokeEffects(intent: OutboxIntent): MessageOverlayEffect[] {
  const urls = intent.localUploads.flatMap(({ previewObjectUrl, thumbnailObjectUrl }) => [
    ...(previewObjectUrl !== undefined && previewObjectUrl.startsWith("blob:") ? [previewObjectUrl] : []),
    ...(thumbnailObjectUrl !== undefined && thumbnailObjectUrl.startsWith("blob:") ? [thumbnailObjectUrl] : []),
  ])
  return [...new Set(urls)].map((url) => ({
    type: "revokeObjectUrl" as const,
    url,
  }))
}

function updateIntent(
  state: MessageOverlayIds,
  nonce: string,
  update: (intent: OutboxIntent) => OutboxIntent,
): MessageOverlayTransition {
  const current = state.outboxByNonce.get(nonce)
  if (!current) return unchanged(state)
  const outboxByNonce = new Map(state.outboxByNonce)
  outboxByNonce.set(nonce, update(current))
  return { state: { ...state, outboxByNonce }, effects: [] }
}

type CompoundIdentity = { authorId: string; clientNonce: string }
type IdentityIndex<V> = Map<string, Map<string, V>>

function hasCompoundIdentity(
  message: Partial<Pick<CanonicalMessage, "authorId" | "clientNonce">>,
): message is CompoundIdentity {
  return Boolean(message.authorId && message.clientNonce && !message.clientNonce.startsWith("srv:"))
}

function getByIdentity<V>(index: IdentityIndex<V>, authorId: string, clientNonce: string): V | undefined {
  return index.get(authorId)?.get(clientNonce)
}

function setByIdentity<V>(index: IdentityIndex<V>, authorId: string, clientNonce: string, value: V): void {
  let byNonce = index.get(authorId)
  if (!byNonce) {
    byNonce = new Map()
    index.set(authorId, byNonce)
  }
  byNonce.set(clientNonce, value)
}

function addToIdentitySet(
  index: IdentityIndex<Set<string>>,
  authorId: string,
  clientNonce: string,
  id: string,
): void {
  let ids = getByIdentity(index, authorId, clientNonce)
  if (!ids) {
    ids = new Set()
    setByIdentity(index, authorId, clientNonce, ids)
  }
  ids.add(id)
}

function trimLiveDeltas(liveIds: Set<string>, read: (id: string) => CanonicalMessage | undefined): void {
  const overflow = liveIds.size - MAX_LIVE_MESSAGE_DELTAS
  if (overflow <= 0) return
  const oldest = [...liveIds].sort((a, b) => (read(a)?.seq ?? 0) - (read(b)?.seq ?? 0)).slice(0, overflow)
  for (const id of oldest) liveIds.delete(id)
}

function upsertLiveCanonical(
  liveIds: Set<string>,
  message: CanonicalMessage,
  read: (id: string) => CanonicalMessage | undefined,
  liveIdsByIdentity?: IdentityIndex<Set<string>>,
): void {
  if (hasCompoundIdentity(message)) {
    if (liveIdsByIdentity) {
      const existingIds = getByIdentity(liveIdsByIdentity, message.authorId, message.clientNonce)
      if (existingIds) {
        for (const id of existingIds) {
          if (id !== message.id) liveIds.delete(id)
        }
        existingIds.clear()
      }
    } else {
      for (const id of liveIds) {
        const current = read(id)
        if (id !== message.id && current && current.authorId === message.authorId && current.clientNonce === message.clientNonce) {
          liveIds.delete(id)
        }
      }
    }
  }
  liveIds.add(message.id)
  if (liveIdsByIdentity) {
    const indexed = read(message.id)
    if (indexed && hasCompoundIdentity(indexed)) {
      addToIdentitySet(liveIdsByIdentity, indexed.authorId, indexed.clientNonce, message.id)
    }
  }
}

export function materializeIntent(intent: OutboxIntent): Msg {
  return {
    ...intent.message,
    id: intent.tempId,
    clientNonce: intent.nonce,
    failed: intent.status === "failed" || intent.uploadStatus === "failed",
  }
}

function localUploadAttachments(
  uploads: readonly LocalUploadInput[],
): Msg["attachments"] {
  const attachments = uploads.flatMap((upload) => upload.previewObjectUrl ? [presentMessageAttachment({
    ...(upload.existingAttachmentId ? { id: upload.existingAttachmentId } : {}),
    name: upload.file.name, url: upload.previewObjectUrl, contentType: upload.file.type, sizeBytes: upload.file.size,
    ...(upload.thumbnailObjectUrl ? { thumbnailUrl: upload.thumbnailObjectUrl } : {}),
    width: upload.width, height: upload.height,
    ...(upload.displayMode != null ? { displayMode: upload.displayMode } : {}),
  })] : [])
  return attachments.length > 0 ? attachments : undefined
}

function upsertMaterialized(
  byId: Map<string, MaterializedEntry>,
  idByIdentity: IdentityIndex<string>,
  entry: MaterializedEntry,
): void {
  const { message } = entry
  if (hasCompoundIdentity(message)) {
    const priorId = getByIdentity(idByIdentity, message.authorId, message.clientNonce)
    if (priorId && priorId !== message.id) byId.delete(priorId)
    setByIdentity(idByIdentity, message.authorId, message.clientNonce, message.id)
  }
  byId.set(message.id, entry)
}

function materializedOrder(a: MaterializedEntry, b: MaterializedEntry): number {
  const aSeq = a.message.seq
  const bSeq = b.message.seq
  if (aSeq !== undefined && bSeq !== undefined && aSeq !== bSeq) return aSeq - bSeq
  if (aSeq !== undefined && bSeq === undefined) return -1
  if (aSeq === undefined && bSeq !== undefined) return 1

  const aOrdinal = a.localOrdinal
  const bOrdinal = b.localOrdinal
  if (aOrdinal !== undefined && bOrdinal !== undefined && aOrdinal !== bOrdinal) {
    return aOrdinal - bOrdinal
  }
  if (aOrdinal !== undefined && bOrdinal === undefined) return 1
  if (aOrdinal === undefined && bOrdinal !== undefined) return -1

  return 0
}

const nonFailedMessageCache = new WeakMap<Msg, Msg>()

function withNotFailed(message: Msg): Msg {
  if (message.failed === false) return message
  const cached = nonFailedMessageCache.get(message)
  if (cached) return cached
  const next: Msg = { ...message, failed: false }
  nonFailedMessageCache.set(message, next)
  return next
}

export function materializeMessageStream(
  baseMessages: CanonicalMessage[],
  overlay: MessageOverlayIds,
  canonical: Pick<ReadonlyMap<string, CanonicalMessage>, "get">,
): Msg[] {
  const byId = new Map<string, MaterializedEntry>()
  const idByIdentity: IdentityIndex<string> = new Map()

  for (const intent of overlay.outboxByNonce.values()) {
    upsertMaterialized(byId, idByIdentity, {
      message: materializeIntent(intent),
      localOrdinal: intent.localOrdinal,
    })
  }
  for (const id of overlay.liveIds) {
    const message = canonical.get(id)
    if (message) upsertMaterialized(byId, idByIdentity, {
      message: withNotFailed(presentCanonicalMessage(message, message.replyToId ? canonical.get(message.replyToId) : undefined)),
    })
  }
  for (const message of baseMessages) {
    upsertMaterialized(byId, idByIdentity, { message: presentCanonicalMessage(message, message.replyToId ? canonical.get(message.replyToId) : undefined) })
  }

  return [...byId.values()].sort(materializedOrder).map((entry) => entry.message)
}

export function getOutboxRetryPayload(
  state: MessageOverlayIds,
  nonce: string,
): OutboxRetryPayload | undefined {
  const intent = state.outboxByNonce.get(nonce)
  if (!intent) return undefined
  return {
    nonce,
    message: intent.message,
    localUploads: intent.localUploads,
    uploadStatus: intent.uploadStatus,
    mentionType: intent.mentionType,
    ...(intent.analyticsOperation ? { analyticsOperation: intent.analyticsOperation } : {}),
  }
}

export function reduceMessageOverlay(
  state: MessageOverlayIds,
  event: Exclude<MessageOverlayEvent, { type: "postAck" }>,
  canonical: Pick<ReadonlyMap<string, CanonicalMessage>, "get"> = new Map(),
): MessageOverlayTransition {
  switch (event.type) {
    case "submit": {
      if (state.outboxByNonce.has(event.intent.nonce)) return unchanged(state)
      const outboxByNonce = new Map(state.outboxByNonce)
      const optimisticAttachments = localUploadAttachments(event.intent.localUploads)
      const message: Msg = {
        ...event.intent.message,
        id: event.intent.tempId,
        clientNonce: event.intent.nonce,
        failed: false,
        ...(optimisticAttachments !== undefined
          ? { attachments: optimisticAttachments }
          : {}),
      }
      delete message.seq
      outboxByNonce.set(event.intent.nonce, {
        nonce: event.intent.nonce,
        tempId: event.intent.tempId,
        localOrdinal: event.intent.localOrdinal,
        localUploads: event.intent.localUploads.map((upload) => ({ ...upload })),
        status: "pending",
        uploadStatus: event.intent.localUploads.length === 0 ? "none" : "pending",
        message,
        mentionType: event.intent.mentionType,
        ...(event.intent.analyticsOperation ? { analyticsOperation: event.intent.analyticsOperation } : {}),
      })
      return { state: { ...state, outboxByNonce }, effects: [] }
    }

    case "hydrateFailed": {
      if (state.outboxByNonce.has(event.intent.nonce)) {
        return {
          state,
          effects: revokeEffects({
            nonce: event.intent.nonce,
            tempId: event.intent.tempId,
            localOrdinal: event.intent.localOrdinal,
            localUploads: event.intent.localUploads,
            status: "failed",
            uploadStatus: event.uploadStatus,
            message: {
              ...event.intent.message,
              id: event.intent.tempId,
              clientNonce: event.intent.nonce,
              failed: true,
            },
          }),
        }
      }
      const outboxByNonce = new Map(state.outboxByNonce)
      const attachments = event.settledAttachments ?? localUploadAttachments(event.intent.localUploads)
      const message: Msg = {
        ...event.intent.message,
        id: event.intent.tempId,
        clientNonce: event.intent.nonce,
        failed: true,
        ...(attachments !== undefined ? { attachments } : {}),
      }
      delete message.seq
      outboxByNonce.set(event.intent.nonce, {
        nonce: event.intent.nonce,
        tempId: event.intent.tempId,
        localOrdinal: event.intent.localOrdinal,
        localUploads: event.intent.localUploads.map((upload) => ({ ...upload })),
        status: "failed",
        uploadStatus: event.uploadStatus,
        message,
        mentionType: event.intent.mentionType,
        ...(event.intent.analyticsOperation ? { analyticsOperation: event.intent.analyticsOperation } : {}),
      })
      return { state: { ...state, outboxByNonce }, effects: [] }
    }

    case "uploadFileSettled":
      return updateIntent(state, event.nonce, (intent) => {
        if (event.index < 0 || event.index >= intent.localUploads.length) return intent
        const nextUploads = intent.localUploads.map((upload, idx) => (
          idx === event.index
            ? {
                ...upload,
                uploadedAttachmentId: event.attachmentId,
                ...(event.hasThumbnail ? { uploadedHasThumbnail: true } : {}),
              }
            : upload
        ))
        return { ...intent, localUploads: nextUploads }
      })

    case "uploadSettled":
      return updateIntent(state, event.nonce, (intent) => ({
        ...intent,
        uploadStatus: "settled",
        message: { ...intent.message, attachments: event.attachments },
      }))

    case "uploadFailed":
      return updateIntent(state, event.nonce, (intent) => ({
        ...intent,
        status: "failed",
        uploadStatus: "failed",
        message: { ...intent.message, failed: true },
      }))

    case "postFail":
      return updateIntent(state, event.nonce, (intent) => ({
        ...intent,
        status: "failed",
        message: { ...intent.message, failed: true },
      }))

    case "terminalReject": {
      const intent = state.outboxByNonce.get(event.nonce)
      if (!intent) return unchanged(state)
      const outboxByNonce = new Map(state.outboxByNonce)
      outboxByNonce.delete(event.nonce)
      return {
        state: { ...state, outboxByNonce },
        effects: revokeEffects(intent),
      }
    }

    case "retry":
      return updateIntent(state, event.nonce, (intent) => ({
        ...intent,
        status: "pending",
        uploadStatus: intent.uploadStatus === "failed" ? "pending" : intent.uploadStatus,
        message: { ...intent.message, failed: false },
      }))

    case "wsMessage": {
      const liveIds = new Set(state.liveIds.filter((id) => canonical.get(id) !== undefined))
      const outboxByNonce = new Map(state.outboxByNonce)
      const effects: MessageOverlayEffect[] = []

      if (hasCompoundIdentity(event.message)) {
        const intent = outboxByNonce.get(event.message.clientNonce)
        if (intent && intent.message.authorId === event.message.authorId) {
          outboxByNonce.delete(event.message.clientNonce)
          effects.push(...revokeEffects(intent))
        }
      }

      const read = (id: string) => id === event.message.id ? event.message : canonical.get(id)
      upsertLiveCanonical(liveIds, event.message, read)
      trimLiveDeltas(liveIds, read)
      return { state: { liveIds: [...liveIds], outboxByNonce }, effects }
    }

    case "messageRemoved": {
      const liveIds = new Set(state.liveIds.filter((id) => canonical.get(id) !== undefined))
      let changed = liveIds.size !== state.liveIds.length
      if (liveIds.delete(event.messageId)) changed = true
      const outboxByNonce = new Map(state.outboxByNonce)
      const effects: MessageOverlayEffect[] = []
      for (const [nonce, intent] of outboxByNonce) {
        if (intent.tempId !== event.messageId) continue
        outboxByNonce.delete(nonce)
        effects.push(...revokeEffects(intent))
        changed = true
      }
      return changed
        ? { state: { liveIds: [...liveIds], outboxByNonce }, effects }
        : unchanged(state)
    }

    case "baseChanged": {
      if (!state.liveIds.length && !state.outboxByNonce.size) return unchanged(state)
      const baseById = new Map<string, CanonicalMessage>()
      const baseByIdentity: IdentityIndex<CanonicalMessage> = new Map()
      for (const message of event.messages) {
        baseById.set(message.id, message)
        if (hasCompoundIdentity(message)) {
          setByIdentity(baseByIdentity, message.authorId, message.clientNonce, message)
        }
      }
      const pruneContained = event.pruneContained === true
      const liveIds = new Set(state.liveIds.filter((id) => canonical.get(id) !== undefined))
      const outboxByNonce = new Map(state.outboxByNonce)
      const effects: MessageOverlayEffect[] = []

      const read = (id: string) => baseById.get(id) ?? canonical.get(id)
      const liveIdsByIdentity: IdentityIndex<Set<string>> | undefined = pruneContained ? undefined : new Map()
      if (liveIdsByIdentity) {
        for (const id of liveIds) {
          const current = read(id)
          if (current && hasCompoundIdentity(current)) {
            addToIdentitySet(liveIdsByIdentity, current.authorId, current.clientNonce, id)
          }
        }
      }
      for (const id of state.liveIds) {
        const message = canonical.get(id)
        const replacement = baseById.get(id)
          ?? (message && hasCompoundIdentity(message) ? getByIdentity(baseByIdentity, message.authorId, message.clientNonce) : undefined)
        if (!replacement) continue
        if (pruneContained) {
          liveIds.delete(id)
          liveIds.delete(replacement.id)
        } else {
          upsertLiveCanonical(liveIds, replacement, read, liveIdsByIdentity)
        }
      }
      for (const [nonce, intent] of outboxByNonce) {
        const intentIdentity = { authorId: intent.message.authorId, clientNonce: nonce }
        if (!hasCompoundIdentity(intentIdentity)) continue
        const matched = getByIdentity(baseByIdentity, intentIdentity.authorId, intentIdentity.clientNonce)
        if (!matched) continue
        outboxByNonce.delete(nonce)
        if (!pruneContained) upsertLiveCanonical(liveIds, matched, read, liveIdsByIdentity)
        effects.push(...revokeEffects(intent))
      }
      trimLiveDeltas(liveIds, read)
      const nextLiveIds = [...liveIds]
      const liveIdsChanged = nextLiveIds.length !== state.liveIds.length
        || nextLiveIds.some((id, index) => id !== state.liveIds[index])
      const outboxChanged = outboxByNonce.size !== state.outboxByNonce.size

      if (!liveIdsChanged && !outboxChanged && effects.length === 0) {
        return unchanged(state)
      }

      // `latestSeq` is deliberately not a deletion predicate: an anchor page
      // can report a high stream seq while omitting this visible tail row. A
      // base hit refreshes the bounded fallback but does not delete it, because
      // a later window may omit the row again.
      return {
        state: {
          liveIds: liveIdsChanged ? nextLiveIds : state.liveIds,
          outboxByNonce: outboxChanged ? outboxByNonce : state.outboxByNonce,
        },
        effects,
      }
    }

    case "dismissFailed": {
      const intent = state.outboxByNonce.get(event.nonce)
      if (!intent || (intent.status !== "failed" && intent.uploadStatus !== "failed")) {
        return unchanged(state)
      }
      const outboxByNonce = new Map(state.outboxByNonce)
      outboxByNonce.delete(event.nonce)
      return {
        state: { ...state, outboxByNonce },
        effects: revokeEffects(intent),
      }
    }

    case "clear": {
      const effects = [...state.outboxByNonce.values()].flatMap(revokeEffects)
      return { state: emptyMessageOverlay(), effects }
    }
  }
}
