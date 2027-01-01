import { promisifyRequest } from "idb-keyval"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { isVideoUploadFile } from "@/lib/community/media/video-upload-prep"
import {
  deleteIdbPrefixCacheChannels,
  previewRecordSizeBytes,
  readCurrentPreviewOwner,
  samePersistedPreviewOwner,
  type PersistedPreviewOwner,
} from "@/lib/community/media/preview-cache-utils"
import type { MessageStreamScope, OutboxIntent } from "@/lib/community/messages/message-stream"
import type { Msg, SendAttachment } from "@/lib/community/models/message"
import {
  channelFenceKey,
  isPersistedChannelFences,
  readPersistedAccountClaim,
} from "@/lib/persisted-account-identity"
import { isMessageOutboxCacheKey } from "@/lib/persisted-account-store"
import { cacheTransaction } from "@/lib/query-cache-store"

const CACHE_PREFIX = "alook:outbox:"
const PREFIX = `${CACHE_PREFIX}v1:`

type PersistedOutboxUpload = Omit<SendAttachment, "file" | "previewObjectUrl" | "thumbnailObjectUrl"> & {
  blob: Blob
  name: string
  type: string
  lastModified: number
}

type PersistedOutboxRecord = Pick<
  OutboxIntent,
  "nonce" | "tempId" | "localOrdinal" | "message" | "uploadStatus" | "mentionType" | "analyticsOperation"
> & {
  version: 1
  owner: PersistedPreviewOwner
  scope: MessageStreamScope
  localUploads: PersistedOutboxUpload[]
  savedAt: number
}

let storageResetEpoch = 0
registerAccountStorageResetListener(() => { storageResetEpoch += 1 })

export function validateNonEmptyChannelId(channelId: string): string | undefined {
  const trimmed = channelId.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const keyFor = (accountId: string, channelId: string, nonce: string): string =>
  `${PREFIX}${encodeURIComponent(accountId)}:${encodeURIComponent(channelId)}:${encodeURIComponent(nonce)}`

function channelFromKey(key: string): string | undefined {
  if (!key.startsWith(PREFIX)) return undefined
  const rest = key.slice(PREFIX.length)
  const firstSep = rest.indexOf(":")
  const secondSep = firstSep === -1 ? -1 : rest.indexOf(":", firstSep + 1)
  if (firstSep === -1 || secondSep === -1) return undefined
  try { return validateNonEmptyChannelId(decodeURIComponent(rest.slice(firstSep + 1, secondSep))) }
  catch { return undefined }
}

function stripTransientAttachments(message: Msg, uploadStatus: OutboxIntent["uploadStatus"]): Msg {
  if (uploadStatus === "settled") return { ...message }
  const { attachments: _transient, ...rest } = message
  return rest
}

function serializeUploads(uploads: readonly SendAttachment[]): PersistedOutboxUpload[] {
  return uploads.map(({ file, previewObjectUrl: _p, thumbnailObjectUrl: _t, ...meta }) => ({
    ...meta,
    blob: file,
    name: file.name,
    type: file.type,
    lastModified: file.lastModified,
  }))
}

function isValidUpload(raw: unknown): raw is PersistedOutboxUpload {
  if (!raw || typeof raw !== "object") return false
  const u = raw as Partial<PersistedOutboxUpload>
  return u.blob instanceof Blob && typeof u.name === "string" && typeof u.type === "string"
    && typeof u.lastModified === "number" && (u.thumbnailBlob === undefined || u.thumbnailBlob instanceof Blob)
}

function parseStoredRecord(raw: unknown, owner: PersistedPreviewOwner): PersistedOutboxRecord | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const r = raw as Partial<PersistedOutboxRecord>
  const scope = r.scope as Partial<MessageStreamScope> | undefined
  const scopeValid = Boolean(
    scope && typeof scope.id === "string" && scope.id === owner.channelId
    && (scope.kind === "dm" || (scope.kind === "channel" && typeof scope.serverId === "string")),
  )
  if (
    r.version !== 1 || !r.owner || !samePersistedPreviewOwner(r.owner, owner) || !scopeValid
    || typeof r.nonce !== "string" || !r.nonce || typeof r.tempId !== "string" || !r.tempId
    || typeof r.localOrdinal !== "number" || !r.message || typeof r.message !== "object"
    || !Array.isArray(r.localUploads) || !r.localUploads.every(isValidUpload) || typeof r.savedAt !== "number"
  ) return undefined
  return r as PersistedOutboxRecord
}

function restoreUploads(uploads: readonly PersistedOutboxUpload[], createUrls: boolean): SendAttachment[] {
  const canCreate = createUrls && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
  return uploads.map(({ blob, name, type, lastModified, ...meta }) => {
    const file = new File([blob], name, { type, lastModified })
    let previewObjectUrl = meta.sourceUrl
    let thumbnailObjectUrl: string | undefined
    if (canCreate && !previewObjectUrl) {
      if (isVideoUploadFile(file)) {
        previewObjectUrl = URL.createObjectURL(file)
        if (meta.thumbnailBlob) thumbnailObjectUrl = URL.createObjectURL(meta.thumbnailBlob)
      } else {
        previewObjectUrl = URL.createObjectURL(meta.thumbnailBlob ?? file)
      }
    }
    return {
      ...meta,
      file,
      ...(previewObjectUrl ? { previewObjectUrl } : {}),
      ...(thumbnailObjectUrl ? { thumbnailObjectUrl } : {}),
    }
  })
}

export async function savePersistedOutboxIntent(
  accountId: string | null,
  scope: MessageStreamScope,
  intent: OutboxIntent,
): Promise<boolean> {
  const channelId = accountId ? validateNonEmptyChannelId(scope.id) : undefined
  if (!accountId || !channelId || !intent.nonce) return false
  const epoch = storageResetEpoch
  try {
    return await cacheTransaction("readwrite", async (store) => {
      if (epoch !== storageResetEpoch) return false
      const owner = await readCurrentPreviewOwner(store, accountId, channelId)
      if (!owner) return false
      const record: PersistedOutboxRecord = {
        version: 1,
        owner,
        scope,
        nonce: intent.nonce,
        tempId: intent.tempId,
        localOrdinal: intent.localOrdinal,
        message: stripTransientAttachments(intent.message, intent.uploadStatus),
        uploadStatus: intent.uploadStatus,
        ...(intent.mentionType ? { mentionType: intent.mentionType } : {}),
        ...(intent.analyticsOperation ? { analyticsOperation: intent.analyticsOperation } : {}),
        localUploads: serializeUploads(intent.localUploads),
        savedAt: Date.now(),
      }
      store.put(record, keyFor(accountId, channelId, intent.nonce))
      return true
    })
  } catch {
    return false
  }
}

export async function deletePersistedOutboxIntent(
  accountId: string | null,
  channelId: string,
  nonce: string,
): Promise<void> {
  const validChannel = accountId ? validateNonEmptyChannelId(channelId) : undefined
  if (!accountId || !validChannel || !nonce) return
  try {
    await cacheTransaction("readwrite", async (store) => {
      store.delete(keyFor(accountId, validChannel, nonce))
    })
  } catch {}
}

function hasConfirmedCanonicalNonce(
  registry: CommunityDbRegistry,
  channelId: string,
  authorId: string | undefined,
  nonce: string,
): boolean {
  if (!authorId || !nonce || nonce.startsWith("srv:")) return false
  for (const row of registry.collections.messages.values()) {
    if (
      row.channelId === channelId && row.authorId === authorId && row.clientNonce === nonce
      && typeof row.seq === "number" && Number.isSafeInteger(row.seq) && row.seq > 0
    ) return true
  }
  return false
}

export async function hydratePersistedMessageOutbox(registry: CommunityDbRegistry): Promise<number> {
  const accountId = registry.accountId
  if (!accountId || !registry.runtime.lifecycle.get().active) return 0
  const generation = registry.runtime.lifecycle.get().generation
  const resetEpoch = storageResetEpoch
  const accountPrefix = `${PREFIX}${encodeURIComponent(accountId)}:`
  const staleKeys: string[] = []
  let records: PersistedOutboxRecord[] = []
  try {
    records = await cacheTransaction("readonly", async (store) => {
      const claim = await readPersistedAccountClaim(store)
      if (!claim || claim.id !== accountId) return []
      const fences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
      if (!isPersistedChannelFences(fences)) return []
      const found: PersistedOutboxRecord[] = []
      await new Promise<void>((resolve, reject) => {
        const req = store.openCursor(IDBKeyRange.bound(accountPrefix, `${accountPrefix}\uffff`))
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) { resolve(); return }
          const key = typeof cursor.key === "string" ? cursor.key : ""
          const channelId = channelFromKey(key)
          if (!channelId || fences.get(channelId)?.deleted) {
            if (key) staleKeys.push(key)
            cursor.continue()
            return
          }
          const owner: PersistedPreviewOwner = {
            id: claim.id,
            version: claim.version,
            device: claim.device,
            account: claim.account,
            scope: claim.scope,
            channelId,
            channelEpoch: fences.get(channelId)?.epoch,
          }
          const parsed = parseStoredRecord(cursor.value, owner)
          if (parsed) found.push(parsed)
          else if (key) staleKeys.push(key)
          cursor.continue()
        }
      })
      return found
    })
  } catch {
    return 0
  }

  const state = registry.runtime.lifecycle.get()
  if (resetEpoch !== storageResetEpoch || !state.active || state.generation !== generation) return 0

  records.sort((a, b) => a.savedAt - b.savedAt || a.localOrdinal - b.localOrdinal)
  let hydrated = 0
  for (const record of records) {
    if (hasConfirmedCanonicalNonce(registry, record.scope.id, record.message.authorId, record.nonce)) {
      staleKeys.push(keyFor(accountId, record.scope.id, record.nonce))
      continue
    }
    const uploadStatus = record.uploadStatus === "settled"
      ? "settled"
      : record.localUploads.length === 0 ? "none" : "failed"
    const localUploads = restoreUploads(record.localUploads, uploadStatus !== "settled")
    const { id: _id, seq: _seq, clientNonce: _cn, failed: _f, ...messageBody } = record.message
    registry.runtime.messageStream.actions.dispatch(record.scope, {
      type: "hydrateFailed",
      intent: {
        nonce: record.nonce,
        tempId: record.tempId,
        localOrdinal: record.localOrdinal,
        message: messageBody,
        localUploads,
        ...(record.mentionType ? { mentionType: record.mentionType } : {}),
        ...(record.analyticsOperation ? { analyticsOperation: record.analyticsOperation } : {}),
      },
      uploadStatus,
      ...(uploadStatus === "settled" && record.message.attachments
        ? { settledAttachments: record.message.attachments }
        : {}),
    })
    hydrated += 1
  }

  if (staleKeys.length > 0) {
    void cacheTransaction("readwrite", async (store) => {
      for (const key of staleKeys) store.delete(key)
    }).catch(() => undefined)
  }
  return hydrated
}

export async function clearMessageOutboxChannels(
  store: IDBObjectStore,
  accountId: string | null,
  channelIds: readonly string[],
): Promise<void> {
  await deleteIdbPrefixCacheChannels(
    store,
    CACHE_PREFIX,
    (key) => isMessageOutboxCacheKey(key, accountId),
    channelFromKey,
    channelIds,
  )
}

export function messageOutboxSizeBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0
  const record = value as Partial<PersistedOutboxRecord>
  let blobBytes = 0
  if (Array.isArray(record.localUploads)) {
    for (const u of record.localUploads) {
      if (u?.blob instanceof Blob) blobBytes += u.blob.size
      if (u?.thumbnailBlob instanceof Blob) blobBytes += u.thumbnailBlob.size
    }
  }
  return blobBytes + previewRecordSizeBytes({ ...record, localUploads: undefined })
}
