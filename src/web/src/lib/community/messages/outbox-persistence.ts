import { promisifyRequest } from "idb-keyval"
import { MEDIA_EXTENSION_CONTENT_TYPES } from "@alook/shared/constants/community"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import {
  deleteIdbPrefixCacheChannels, parseAccountAttachmentKey, previewRecordSizeBytes,
  pruneIdbPrefixCache, readCurrentPreviewOwner, samePersistedPreviewOwner, type PersistedPreviewOwner,
} from "@/lib/community/media/preview-cache-utils"
import type { MessageStreamScope, OutboxIntent } from "@/lib/community/messages/message-stream"
import type { Msg, SendAttachment } from "@/lib/community/models/message"
import { channelFenceKey, isPersistedChannelFences, readPersistedAccountClaim } from "@/lib/persisted-account-identity"
import { isMessageOutboxCacheKey } from "@/lib/persisted-account-store"
import { cacheTransaction } from "@/lib/query-cache-store"

const CACHE_PREFIX = "alook:outbox:"
const META_PREFIX = `${CACHE_PREFIX}v1:`
const BLOB_PREFIX = `${CACHE_PREFIX}v2:`
const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_OUTBOX_FILE_BYTES = 10 * 1024 * 1024
const MAX_OUTBOX_BLOBS = 24
const MAX_OUTBOX_BLOB_BYTES = 24 * 1024 * 1024

type PreparedBlob = {
  index: number; bytes: ArrayBuffer; expectedSize: number; thumbnailBytes?: ArrayBuffer; thumbnailType?: string
}
type PersistedUploadMeta = Omit<SendAttachment, "file" | "thumbnailBlob"> & {
  name: string; type: string; lastModified: number; size: number
}
type PersistedOutboxMeta = Pick<
  OutboxIntent,
  "nonce" | "tempId" | "localOrdinal" | "message" | "uploadStatus" | "mentionType" | "analyticsOperation"
> & {
  version: 1; owner: PersistedPreviewOwner; scope: MessageStreamScope; uploads: PersistedUploadMeta[]; savedAt: number
}
type PersistedOutboxBlobs = { version: 1; owner: PersistedPreviewOwner; items: PreparedBlob[]; savedAt: number }

let storageResetEpoch = 0
const opQueues = new Map<string, Promise<void>>()
registerAccountStorageResetListener(() => { storageResetEpoch += 1 })

const validateNonEmptyChannelId = (channelId: string): string | undefined => channelId.trim() || undefined
const prefixFor = (kind: string, accountId: string): string => `${kind}${encodeURIComponent(accountId)}:`
const entryKey = (kind: string, accountId: string, channelId: string, nonce: string): string =>
  `${prefixFor(kind, accountId)}${encodeURIComponent(channelId)}:${encodeURIComponent(nonce)}`
const nonBlobUrl = (url: string | undefined): string | undefined => (url && !url.startsWith("blob:") ? url : undefined)
const needsRawBytes = (u: Pick<SendAttachment, "uploadedAttachmentId" | "existingAttachmentId" | "builtinMemeSlug">) =>
  !u.uploadedAttachmentId && !u.existingAttachmentId && !u.builtinMemeSlug

function isVideoFile(name: string, type: string): boolean {
  if (type.trim().toLowerCase().startsWith("video/")) return true
  const dot = name.lastIndexOf(".")
  const ext = dot !== -1 ? name.slice(dot + 1).toLowerCase() : ""
  return Boolean(ext && MEDIA_EXTENSION_CONTENT_TYPES[ext]?.startsWith("video/"))
}

function trackOutbox(target: "save" | "hydrate", outcome: "ok" | "error", error?: unknown): void {
  const name = error && typeof error === "object" && "name" in error ? String((error as { name?: unknown }).name) : ""
  const errorCode = outcome === "error"
    ? (name === "QuotaExceededError" ? "quota_exceeded" : name === "NotReadableError" ? "not_readable" : "idb_error")
    : undefined
  recordClientErrorBreadcrumb(`idb:outbox:${target}:${outcome}${errorCode ? `:${errorCode}` : ""}`)
  const epoch = storageResetEpoch
  void import("@/lib/analytics-foundation").then(({ trackAnalyticsEvent }) => {
    if (epoch !== storageResetEpoch) return
    trackAnalyticsEvent({
      kind: "operation", name: "outbox.persist", surface: "outbox", target, outcome,
      ...(errorCode ? { errorCode } : {}),
    })
  }).catch(() => undefined)
}

function channelFromKey(key: string): string | undefined {
  const prefix = key.startsWith(META_PREFIX) ? META_PREFIX : key.startsWith(BLOB_PREFIX) ? BLOB_PREFIX : undefined
  const sep = prefix ? key.indexOf(":", prefix.length) : -1
  const parsed = sep !== -1 ? parseAccountAttachmentKey(key, key.slice(0, sep + 1)) : undefined
  return parsed?.channelId ? validateNonEmptyChannelId(parsed.channelId) : undefined
}

function enqueueOp<T>(opKey: string, run: () => Promise<T>): Promise<T> {
  const task = (opQueues.get(opKey) ?? Promise.resolve()).then(run)
  const settled = task.then(() => undefined, () => undefined).finally(() => {
    if (opQueues.get(opKey) === settled) opQueues.delete(opKey)
  })
  opQueues.set(opKey, settled)
  return task
}

async function readExactBytes(blob: Blob): Promise<ArrayBuffer> {
  const bytes = await blob.arrayBuffer()
  if (bytes.byteLength !== blob.size) throw new DOMException("Attachment byte mismatch", "NotReadableError")
  return bytes
}

async function readPreparedBlobs(uploads: readonly SendAttachment[]): Promise<PreparedBlob[]> {
  const items: PreparedBlob[] = []
  let totalBytes = 0
  for (let index = 0; index < uploads.length; index += 1) {
    const u = uploads[index]!
    const thumbSize = u.thumbnailBlob?.size ?? 0
    if (
      !needsRawBytes(u) || u.file.size > MAX_OUTBOX_FILE_BYTES
      || totalBytes + u.file.size + thumbSize > MAX_OUTBOX_BLOB_BYTES
    ) continue
    const bytes = await readExactBytes(u.file)
    const thumbnailBytes = u.thumbnailBlob ? await readExactBytes(u.thumbnailBlob) : undefined
    totalBytes += bytes.byteLength + (thumbnailBytes?.byteLength ?? 0)
    items.push({
      index, bytes, expectedSize: u.file.size,
      ...(thumbnailBytes ? { thumbnailBytes, thumbnailType: u.thumbnailBlob?.type ?? "" } : {}),
    })
  }
  return items
}

function parseMeta(raw: unknown, owner: PersistedPreviewOwner, now: number): PersistedOutboxMeta | undefined {
  const r = raw && typeof raw === "object" ? raw as Partial<PersistedOutboxMeta> : undefined
  const s = r?.scope as Partial<MessageStreamScope> | undefined
  const scopeOk = s?.id === owner.channelId
    && (s.kind === "dm" || (s.kind === "channel" && typeof s.serverId === "string"))
  const uploadsOk = Array.isArray(r?.uploads) && r.uploads.every((u) => Boolean(
    u && typeof u === "object" && typeof u.name === "string" && typeof u.type === "string"
    && typeof u.lastModified === "number" && typeof u.size === "number",
  ))
  const fresh = typeof r?.savedAt === "number" && Number.isFinite(r.savedAt) && now - r.savedAt <= OUTBOX_TTL_MS
  return r && r.version === 1 && r.owner && samePersistedPreviewOwner(r.owner, owner) && scopeOk && uploadsOk && fresh
    && typeof r.nonce === "string" && r.nonce.length > 0 && typeof r.tempId === "string" && r.tempId.length > 0
    && typeof r.localOrdinal === "number" && Boolean(r.message && typeof r.message === "object")
    ? r as PersistedOutboxMeta : undefined
}

function parseBlobs(raw: unknown, owner: PersistedPreviewOwner): Map<number, PreparedBlob> {
  const b = raw && typeof raw === "object" ? raw as Partial<PersistedOutboxBlobs> : undefined
  if (!b || b.version !== 1 || !b.owner || !samePersistedPreviewOwner(b.owner, owner) || !Array.isArray(b.items)) {
    return new Map()
  }
  return new Map(b.items.filter((item) => Boolean(
    item && typeof item.index === "number" && item.bytes instanceof ArrayBuffer
    && typeof item.expectedSize === "number" && item.bytes.byteLength === item.expectedSize
    && (item.thumbnailBytes === undefined
      || (item.thumbnailBytes instanceof ArrayBuffer && typeof item.thumbnailType === "string")),
  )).map((item) => [item.index, item]))
}

function restoreUpload(
  meta: PersistedUploadMeta, blob: PreparedBlob | undefined, createUrls: boolean,
): SendAttachment | null {
  if (needsRawBytes(meta) && !blob) return null
  const { name, type, lastModified, size, ...rest } = meta
  const file = new File(blob ? [blob.bytes] : [], name, { type, lastModified })
  const thumbnailBlob = blob?.thumbnailBytes
    ? new Blob([blob.thumbnailBytes], { type: blob.thumbnailType ?? "" }) : undefined
  const isVideo = isVideoFile(file.name, file.type)
  const previewObjectUrl = nonBlobUrl(rest.previewObjectUrl) ?? nonBlobUrl(rest.sourceUrl)
    ?? (createUrls && blob ? URL.createObjectURL(isVideo ? file : (thumbnailBlob ?? file)) : undefined)
  const thumbnailObjectUrl = nonBlobUrl(rest.thumbnailObjectUrl)
    ?? (createUrls && blob && isVideo && thumbnailBlob ? URL.createObjectURL(thumbnailBlob) : undefined)
  return {
    ...rest, file,
    ...(size > 0 ? { uploadedSizeBytes: size } : {}),
    ...(thumbnailBlob ? { thumbnailBlob } : {}),
    ...(previewObjectUrl ? { previewObjectUrl } : {}),
    ...(thumbnailObjectUrl ? { thumbnailObjectUrl } : {}),
  }
}

export async function savePersistedOutboxIntent(
  accountId: string | null,
  scope: MessageStreamScope,
  intent: OutboxIntent,
  isLive?: () => boolean,
  writeBlobs = true,
): Promise<boolean> {
  const channelId = accountId ? validateNonEmptyChannelId(scope.id) : undefined
  if (!accountId || !channelId || !intent.nonce || typeof indexedDB === "undefined") return false
  const epoch = storageResetEpoch
  const metaKey = entryKey(META_PREFIX, accountId, channelId, intent.nonce)
  const blobKey = entryKey(BLOB_PREFIX, accountId, channelId, intent.nonce)
  const stillCurrent = () => epoch === storageResetEpoch && (!isLive || isLive())

  return enqueueOp(metaKey, async () => {
    try {
      if (!stillCurrent()) return false
      const items = writeBlobs && intent.uploadStatus !== "settled" ? await readPreparedBlobs(intent.localUploads) : []
      if (!stillCurrent()) return false
      return await cacheTransaction("readwrite", async (store) => {
        const owner = stillCurrent() ? await readCurrentPreviewOwner(store, accountId, channelId) : null
        if (!owner || !stillCurrent()) return false
        const now = Date.now()
        const uploads: PersistedUploadMeta[] = intent.localUploads.map((u) => {
          const { file, thumbnailBlob: _tb, previewObjectUrl, thumbnailObjectUrl, ...meta } = u
          const preview = nonBlobUrl(previewObjectUrl), thumb = nonBlobUrl(thumbnailObjectUrl)
          const size = file.size || u.uploadedSizeBytes || 0
          return {
            ...meta, name: file.name, type: file.type, lastModified: file.lastModified, size,
            ...(preview ? { previewObjectUrl: preview } : {}), ...(thumb ? { thumbnailObjectUrl: thumb } : {}),
          }
        })
        const message: Msg = intent.uploadStatus === "settled"
          ? { ...intent.message } : (({ attachments: _a, ...rest }) => rest)(intent.message)
        store.put({
          version: 1, owner, scope, nonce: intent.nonce, tempId: intent.tempId, localOrdinal: intent.localOrdinal,
          message, uploadStatus: intent.uploadStatus, uploads, savedAt: now,
          ...(intent.mentionType ? { mentionType: intent.mentionType } : {}),
          ...(intent.analyticsOperation ? { analyticsOperation: intent.analyticsOperation } : {}),
        } satisfies PersistedOutboxMeta, metaKey)
        if (intent.uploadStatus === "settled") store.delete(blobKey)
        else if (items.length > 0) {
          store.put({ version: 1, owner, items, savedAt: now } satisfies PersistedOutboxBlobs, blobKey)
          await pruneIdbPrefixCache(
            store, prefixFor(BLOB_PREFIX, accountId), (k) => isMessageOutboxCacheKey(k, accountId),
            MAX_OUTBOX_BLOBS, blobKey, { limit: MAX_OUTBOX_BLOB_BYTES, sizeOf: messageOutboxSizeBytes },
          )
        }
        return true
      })
    } catch (error) {
      trackOutbox("save", "error", error)
      return false
    }
  })
}

export async function deletePersistedOutboxIntent(
  accountId: string | null, channelId: string, nonce: string,
): Promise<void> {
  const validChannel = accountId ? validateNonEmptyChannelId(channelId) : undefined
  if (!accountId || !validChannel || !nonce || typeof indexedDB === "undefined") return
  const epoch = storageResetEpoch
  const metaKey = entryKey(META_PREFIX, accountId, validChannel, nonce)
  const blobKey = entryKey(BLOB_PREFIX, accountId, validChannel, nonce)
  await enqueueOp(metaKey, async () => {
    if (epoch !== storageResetEpoch) return
    try {
      await cacheTransaction("readwrite", async (store) => {
        store.delete(metaKey)
        store.delete(blobKey)
      })
    } catch {}
  })
}

export async function hydratePersistedMessageOutbox(registry: CommunityDbRegistry): Promise<number> {
  const accountId = registry.accountId
  if (!accountId || !registry.runtime.lifecycle.get().active || typeof indexedDB === "undefined") return 0
  const generation = registry.runtime.lifecycle.get().generation, resetEpoch = storageResetEpoch
  const metaPrefix = prefixFor(META_PREFIX, accountId), blobPrefix = prefixFor(BLOB_PREFIX, accountId)
  const now = Date.now(), staleKeys: string[] = []
  let entries: Array<{ record: PersistedOutboxMeta; blobs: Map<number, PreparedBlob> }> = []
  try {
    entries = await cacheTransaction("readonly", async (store) => {
      const claim = await readPersistedAccountClaim(store)
      if (!claim || claim.id !== accountId) return []
      const fences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
      if (!isPersistedChannelFences(fences)) return []
      const range = IDBKeyRange.bound(metaPrefix, `${metaPrefix}\uffff`)
      const [keys, values] = await Promise.all([
        promisifyRequest<IDBValidKey[]>(store.getAllKeys(range)),
        promisifyRequest<unknown[]>(store.getAll(range)),
      ])
      const metas: PersistedOutboxMeta[] = []
      for (let i = 0; i < keys.length; i += 1) {
        const key = typeof keys[i] === "string" ? keys[i] as string : ""
        const channelId = validateNonEmptyChannelId(parseAccountAttachmentKey(key, metaPrefix)?.channelId ?? "")
        const fence = channelId ? fences.get(channelId) : undefined
        const owner = channelId && !fence?.deleted ? { ...claim, channelId, channelEpoch: fence?.epoch } : undefined
        const parsed = owner ? parseMeta(values[i], owner, now) : undefined
        if (parsed) metas.push(parsed)
        else if (key) staleKeys.push(key, `${blobPrefix}${key.slice(metaPrefix.length)}`)
      }
      return Promise.all(metas.map(async (record) => {
        const raw = record.uploadStatus !== "settled" && record.uploads.length > 0
          ? await promisifyRequest<unknown>(store.get(entryKey(BLOB_PREFIX, accountId, record.scope.id, record.nonce)))
          : undefined
        return { record, blobs: parseBlobs(raw, record.owner) }
      }))
    })
  } catch (error) {
    trackOutbox("hydrate", "error", error)
    return 0
  }

  const state = registry.runtime.lifecycle.get()
  if (resetEpoch !== storageResetEpoch || !state.active || state.generation !== generation) return 0

  entries.sort((a, b) => a.record.savedAt - b.record.savedAt || a.record.localOrdinal - b.record.localOrdinal)
  const canCreateUrls = typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
  const markStale = (channelId: string, nonce: string) => {
    staleKeys.push(entryKey(META_PREFIX, accountId, channelId, nonce))
    staleKeys.push(entryKey(BLOB_PREFIX, accountId, channelId, nonce))
  }
  let hydrated = 0
  for (const { record, blobs } of entries) {
    const { scope, nonce, message } = record
    const serverId = scope.kind === "channel" ? scope.serverId : null
    const parentId = registry.collections.channels.get(scope.id)?.parentChannelId ?? undefined
    const settled = record.uploadStatus === "settled"
    const confirmed = Boolean(message.authorId && !nonce.startsWith("srv:"))
      && [...registry.collections.messages.values()].some((row) =>
        row.channelId === scope.id && row.authorId === message.authorId && row.clientNonce === nonce
        && typeof row.seq === "number" && Number.isSafeInteger(row.seq) && row.seq > 0)
    if (registry.runtime.ws.actions.isChannelAccessRevoked(scope.id, serverId, parentId) || confirmed) {
      markStale(scope.id, nonce)
      continue
    }
    if (registry.runtime.messageStream.actions.getRetryPayload(scope, nonce)) continue
    const restored = record.uploads
      .map((u, idx) => restoreUpload(u, blobs.get(idx), canCreateUrls && !settled))
      .filter((u): u is SendAttachment => u !== null)
    if (!settled && record.uploads.length > 0 && !message.content?.trim() && restored.length === 0) {
      markStale(scope.id, nonce)
      continue
    }
    const { id: _id, seq: _seq, clientNonce: _cn, failed: _f, ...messageBody } = message
    registry.runtime.messageStream.actions.dispatch(scope, {
      type: "hydrateFailed",
      intent: {
        nonce, tempId: record.tempId, localOrdinal: record.localOrdinal, message: messageBody, localUploads: restored,
        ...(record.mentionType ? { mentionType: record.mentionType } : {}),
        ...(record.analyticsOperation ? { analyticsOperation: record.analyticsOperation } : {}),
      },
      uploadStatus: settled ? "settled" : restored.length === 0 ? "none" : "failed",
      ...(settled && message.attachments ? { settledAttachments: message.attachments } : {}),
    })
    hydrated += 1
  }

  if (staleKeys.length > 0) {
    void cacheTransaction("readwrite", async (store) => {
      for (const key of staleKeys) store.delete(key)
    }).catch(() => undefined)
  }
  if (hydrated > 0) trackOutbox("hydrate", "ok")
  return hydrated
}

export async function clearMessageOutboxChannels(
  store: IDBObjectStore, accountId: string | null, channelIds: readonly string[],
): Promise<void> {
  await deleteIdbPrefixCacheChannels(
    store, CACHE_PREFIX, (key) => isMessageOutboxCacheKey(key, accountId), channelFromKey, channelIds,
  )
}

export function messageOutboxSizeBytes(value: unknown): number {
  const bundle = value && typeof value === "object" ? value as Partial<PersistedOutboxBlobs> : undefined
  if (!Array.isArray(bundle?.items)) return previewRecordSizeBytes(value)
  return bundle.items.reduce(
    (sum, item) => sum
      + (item?.bytes instanceof ArrayBuffer ? item.bytes.byteLength : 0)
      + (item?.thumbnailBytes instanceof ArrayBuffer ? item.thumbnailBytes.byteLength : 0),
    0,
  )
}
