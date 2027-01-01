import { promisifyRequest } from "idb-keyval"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { resolveAttachmentPresentation } from "@/lib/community/media/attachment-presentation"
import {
  deleteIdbPrefixCacheChannels, parseAccountAttachmentKey, previewRecordSizeBytes,
  samePersistedPreviewOwner, type PersistedPreviewOwner,
} from "@/lib/community/media/preview-cache-utils"
import type { MessageStreamScope, OutboxIntent } from "@/lib/community/messages/message-stream"
import type { Msg, SendAttachment } from "@/lib/community/models/message"
import {
  accountEpochKey, blobKeyFor, channelFenceKey, communityScopeEpoch, DEVICE_EPOCH_KEY,
  isEpoch, isPersistedChannelFences, PERSIST_VERSION, readPersistedAccountClaim,
  scopeEpochKey, type PersistedChannelFence,
} from "@/lib/persisted-account-identity"
import { isMessageOutboxCacheKey } from "@/lib/persisted-account-store"
import { cacheTransaction } from "@/lib/query-cache-store"

const CACHE_PREFIX = "alook:outbox:"
const PREFIX = `${CACHE_PREFIX}v1:`
const OUTBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000

type PersistedOutboxUpload = Omit<SendAttachment, "file" | "thumbnailBlob"> & {
  bytes: ArrayBuffer
  name: string
  type: string
  lastModified: number
  expectedSize: number
  thumbnailBytes?: ArrayBuffer
  thumbnailType?: string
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

type AccountOwnerAccess = {
  ownerBase: Omit<PersistedPreviewOwner, "channelId" | "channelEpoch">
  fences: Map<string, PersistedChannelFence>
}

let storageResetEpoch = 0
let nextOpOrder = 0
const opVersions = new Map<string, number>()
const activeOpCounts = new Map<string, number>()
const opQueues = new Map<string, Promise<unknown>>()

registerAccountStorageResetListener(() => {
  storageResetEpoch += 1
  opVersions.clear()
  activeOpCounts.clear()
})

function validateNonEmptyChannelId(channelId: string): string | undefined {
  const trimmed = channelId.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

const accountPrefixFor = (accountId: string): string => `${PREFIX}${encodeURIComponent(accountId)}:`
const keyFor = (accountId: string, channelId: string, nonce: string): string =>
  `${accountPrefixFor(accountId)}${encodeURIComponent(channelId)}:${encodeURIComponent(nonce)}`
const nonBlobUrl = (url: string | undefined): string | undefined => (url && !url.startsWith("blob:") ? url : undefined)
const isExpired = (savedAt: unknown, now: number): boolean =>
  typeof savedAt !== "number" || !Number.isFinite(savedAt) || now - savedAt > OUTBOX_TTL_MS

function channelFromKey(key: string): string | undefined {
  if (!key.startsWith(PREFIX)) return undefined
  const sep = key.indexOf(":", PREFIX.length)
  if (sep === -1) return undefined
  const parsed = parseAccountAttachmentKey(key, key.slice(0, sep + 1))
  return parsed?.channelId ? validateNonEmptyChannelId(parsed.channelId) : undefined
}

function retainOp(opKey: string, epoch: number): () => void {
  activeOpCounts.set(opKey, (activeOpCounts.get(opKey) ?? 0) + 1)
  let released = false
  return () => {
    if (released || epoch !== storageResetEpoch) return
    released = true
    const remaining = (activeOpCounts.get(opKey) ?? 1) - 1
    if (remaining <= 0) {
      activeOpCounts.delete(opKey)
      opVersions.delete(opKey)
    } else {
      activeOpCounts.set(opKey, remaining)
    }
  }
}

function enqueueOp<T>(opKey: string, run: () => Promise<T>): Promise<T> {
  const prev = opQueues.get(opKey) ?? Promise.resolve()
  const task = prev.catch(() => undefined).then(run)
  const tracked = task.finally(() => {
    if (opQueues.get(opKey) === tracked) opQueues.delete(opKey)
  })
  opQueues.set(opKey, tracked)
  return task
}

function scanAccountRecords(
  store: IDBObjectStore,
  accountPrefix: string,
  visit: (cursor: IDBCursorWithValue) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = store.openCursor(IDBKeyRange.bound(accountPrefix, `${accountPrefix}\uffff`))
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const cursor = req.result
      if (!cursor) { resolve(); return }
      visit(cursor)
      cursor.continue()
    }
  })
}

async function readOutboxAccountOwner(store: IDBObjectStore, accountId: string): Promise<AccountOwnerAccess | null> {
  const claim = await readPersistedAccountClaim(store)
  if (claim && claim.id !== accountId) return null
  const fences = await promisifyRequest<unknown>(store.get(channelFenceKey(accountId)))
  if (!isPersistedChannelFences(fences)) return null
  if (claim) {
    const { id, version, device, account, scope } = claim
    return { ownerBase: { id, version, device, account, scope }, fences }
  }
  const [device, account, rawScope] = await Promise.all([
    promisifyRequest<unknown>(store.get(DEVICE_EPOCH_KEY)),
    promisifyRequest<unknown>(store.get(accountEpochKey(accountId))),
    promisifyRequest<unknown>(store.get(scopeEpochKey(blobKeyFor(accountId)))),
  ])
  const scope = communityScopeEpoch(rawScope)
  if (!isEpoch(device) || !isEpoch(account) || !scope) return null
  return { ownerBase: { id: accountId, version: PERSIST_VERSION, device, account, scope }, fences }
}

const ownerForChannel = (access: AccountOwnerAccess, channelId: string): PersistedPreviewOwner => ({
  ...access.ownerBase,
  channelId,
  channelEpoch: access.fences.get(channelId)?.epoch,
})

function stripTransientAttachments(message: Msg, uploadStatus: OutboxIntent["uploadStatus"]): Msg {
  if (uploadStatus === "settled") return { ...message }
  const { attachments: _transient, ...rest } = message
  return rest
}

function serializeUploadMeta(
  upload: SendAttachment,
  bytes: ArrayBuffer,
  expectedSize: number,
  thumbnailBytes?: ArrayBuffer,
): PersistedOutboxUpload {
  const { file, thumbnailBlob, previewObjectUrl, thumbnailObjectUrl, ...meta } = upload
  const preservedPreview = nonBlobUrl(previewObjectUrl)
  const preservedThumb = nonBlobUrl(thumbnailObjectUrl)
  return {
    ...meta,
    bytes,
    name: file.name,
    type: file.type,
    lastModified: file.lastModified,
    expectedSize,
    ...(preservedPreview ? { previewObjectUrl: preservedPreview } : {}),
    ...(preservedThumb ? { thumbnailObjectUrl: preservedThumb } : {}),
    ...(thumbnailBytes ? { thumbnailBytes, thumbnailType: thumbnailBlob?.type ?? "" } : {}),
  }
}

async function serializeUploads(uploads: readonly SendAttachment[]): Promise<PersistedOutboxUpload[]> {
  const out: PersistedOutboxUpload[] = []
  for (const upload of uploads) {
    const bytes = await upload.file.arrayBuffer()
    if (bytes.byteLength !== upload.file.size) throw new Error("Attachment byte length mismatch")
    const thumbnailBytes = upload.thumbnailBlob ? await upload.thumbnailBlob.arrayBuffer() : undefined
    if (upload.thumbnailBlob && thumbnailBytes && thumbnailBytes.byteLength !== upload.thumbnailBlob.size) {
      throw new Error("Thumbnail byte length mismatch")
    }
    out.push(serializeUploadMeta(upload, bytes, upload.file.size, thumbnailBytes))
  }
  return out
}

function isValidUpload(raw: unknown): raw is PersistedOutboxUpload {
  if (!raw || typeof raw !== "object") return false
  const u = raw as Partial<PersistedOutboxUpload>
  return u.bytes instanceof ArrayBuffer && typeof u.expectedSize === "number" && u.expectedSize >= 0
    && u.bytes.byteLength === u.expectedSize && typeof u.name === "string" && typeof u.type === "string"
    && typeof u.lastModified === "number"
    && (
      u.thumbnailBytes === undefined
      || (u.thumbnailBytes instanceof ArrayBuffer && typeof u.thumbnailType === "string")
    )
}

function parseStoredRecord(raw: unknown, owner: PersistedPreviewOwner, now: number): PersistedOutboxRecord | undefined {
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
    || !Array.isArray(r.localUploads) || !r.localUploads.every(isValidUpload) || isExpired(r.savedAt, now)
  ) return undefined
  return r as PersistedOutboxRecord
}

function restoreUploads(uploads: readonly PersistedOutboxUpload[], createUrls: boolean): SendAttachment[] {
  const canCreate = createUrls && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
  return uploads.map((u) => {
    const { bytes, name, type, lastModified, expectedSize: _s, thumbnailBytes, thumbnailType, ...meta } = u
    const file = new File([bytes], name, { type, lastModified })
    const thumbnailBlob = thumbnailBytes ? new Blob([thumbnailBytes], { type: thumbnailType ?? "" }) : undefined
    let previewObjectUrl = nonBlobUrl(meta.previewObjectUrl) ?? nonBlobUrl(meta.sourceUrl)
    let thumbnailObjectUrl = nonBlobUrl(meta.thumbnailObjectUrl)
    if (canCreate && !previewObjectUrl) {
      if (resolveAttachmentPresentation(file.name, file.type).category === "video") {
        previewObjectUrl = URL.createObjectURL(file)
        if (thumbnailBlob && !thumbnailObjectUrl) thumbnailObjectUrl = URL.createObjectURL(thumbnailBlob)
      } else {
        previewObjectUrl = URL.createObjectURL(thumbnailBlob ?? file)
      }
    }
    return {
      ...meta,
      file,
      ...(thumbnailBlob ? { thumbnailBlob } : {}),
      ...(previewObjectUrl ? { previewObjectUrl } : {}),
      ...(thumbnailObjectUrl ? { thumbnailObjectUrl } : {}),
    }
  })
}

function buildRecord(
  owner: PersistedPreviewOwner,
  scope: MessageStreamScope,
  intent: OutboxIntent,
  localUploads: PersistedOutboxUpload[],
  now: number,
): PersistedOutboxRecord {
  return {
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
    localUploads,
    savedAt: now,
  }
}

export async function savePersistedOutboxIntent(
  accountId: string | null,
  scope: MessageStreamScope,
  intent: OutboxIntent,
  isLive?: () => boolean,
  metadataOnly = false,
): Promise<boolean> {
  const channelId = accountId ? validateNonEmptyChannelId(scope.id) : undefined
  if (!accountId || !channelId || !intent.nonce) return false
  const epoch = storageResetEpoch
  const opKey = keyFor(accountId, channelId, intent.nonce)
  const myOrder = ++nextOpOrder
  const release = retainOp(opKey, epoch)
  const stillCurrent = () =>
    epoch === storageResetEpoch && (opVersions.get(opKey) ?? 0) <= myOrder && (!isLive || isLive())
  const commitVersion = () => { opVersions.set(opKey, Math.max(opVersions.get(opKey) ?? 0, myOrder)) }

  try {
    if (!stillCurrent()) return false
    const settledHasAttachments = intent.uploadStatus === "settled"
      && intent.message.attachments?.length === intent.localUploads.length

    if (metadataOnly || settledHasAttachments) {
      const patchResult = await enqueueOp(opKey, async (): Promise<"saved" | "aborted" | "missing"> => {
        if (!stillCurrent()) return "aborted"
        try {
          return await cacheTransaction("readwrite", async (store) => {
            const validChannelId = validateNonEmptyChannelId(channelId)
            if (!validChannelId || !stillCurrent()) return "aborted"
            const access = await readOutboxAccountOwner(store, accountId)
            if (!access || access.fences.get(validChannelId)?.deleted || !stillCurrent()) return "aborted"
            const now = Date.now()
            const owner = ownerForChannel(access, validChannelId)
            const existing = parseStoredRecord(await promisifyRequest<unknown>(store.get(opKey)), owner, now)
            if (!stillCurrent()) return "aborted"
            if (existing && existing.localUploads.length === intent.localUploads.length) {
              const patchedUploads = existing.localUploads.map((stored, idx) => {
                const cur = intent.localUploads[idx]!
                return {
                  ...stored,
                  ...(cur.uploadedAttachmentId ? { uploadedAttachmentId: cur.uploadedAttachmentId } : {}),
                  ...(cur.uploadedHasThumbnail ? { uploadedHasThumbnail: true } : {}),
                }
              })
              store.put(buildRecord(owner, scope, intent, patchedUploads, now), opKey)
              commitVersion()
              return "saved"
            }
            if (settledHasAttachments) {
              const metaUploads = intent.localUploads.map((u) => serializeUploadMeta(u, new ArrayBuffer(0), 0))
              store.put(buildRecord(owner, scope, intent, metaUploads, now), opKey)
              commitVersion()
              return "saved"
            }
            return "missing"
          })
        } catch {
          return "aborted"
        }
      })
      if (patchResult !== "missing") return patchResult === "saved"
    }

    if (!stillCurrent()) return false
    const localUploads = await serializeUploads(intent.localUploads)
    if (!stillCurrent()) return false

    return await enqueueOp(opKey, async () => {
      if (!stillCurrent()) return false
      try {
        return await cacheTransaction("readwrite", async (store) => {
          if (!stillCurrent()) return false
          const access = await readOutboxAccountOwner(store, accountId)
          if (!access || access.fences.get(channelId)?.deleted || !stillCurrent()) return false
          const now = Date.now()
          await scanAccountRecords(store, accountPrefixFor(accountId), (cursor) => {
            if (cursor.key !== opKey && isExpired((cursor.value as { savedAt?: unknown } | null)?.savedAt, now)) {
              store.delete(cursor.primaryKey)
            }
          })
          if (!stillCurrent()) return false
          store.put(buildRecord(ownerForChannel(access, channelId), scope, intent, localUploads, now), opKey)
          commitVersion()
          return true
        })
      } catch {
        return false
      }
    })
  } catch {
    return false
  } finally {
    release()
  }
}

export async function deletePersistedOutboxIntent(
  accountId: string | null,
  channelId: string,
  nonce: string,
): Promise<void> {
  const validChannel = accountId ? validateNonEmptyChannelId(channelId) : undefined
  if (!accountId || !validChannel || !nonce) return
  const epoch = storageResetEpoch
  const opKey = keyFor(accountId, validChannel, nonce)
  const myOrder = ++nextOpOrder
  const release = retainOp(opKey, epoch)
  opVersions.set(opKey, myOrder)
  try {
    await enqueueOp(opKey, async () => {
      try {
        await cacheTransaction("readwrite", async (store) => { store.delete(opKey) })
      } catch {}
    })
  } finally {
    release()
  }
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
  const accountPrefix = accountPrefixFor(accountId)
  const now = Date.now()
  const staleKeys: string[] = []
  let records: PersistedOutboxRecord[] = []
  try {
    records = await cacheTransaction("readonly", async (store) => {
      const access = await readOutboxAccountOwner(store, accountId)
      if (!access) return []
      const found: PersistedOutboxRecord[] = []
      await scanAccountRecords(store, accountPrefix, (cursor) => {
        const key = typeof cursor.key === "string" ? cursor.key : ""
        const parsedKey = parseAccountAttachmentKey(key, accountPrefix)
        const channelId = parsedKey?.channelId ? validateNonEmptyChannelId(parsedKey.channelId) : undefined
        if (!channelId || access.fences.get(channelId)?.deleted) {
          if (key) staleKeys.push(key)
          return
        }
        const parsed = parseStoredRecord(cursor.value, ownerForChannel(access, channelId), now)
        if (parsed) found.push(parsed)
        else if (key) staleKeys.push(key)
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
    const serverId = record.scope.kind === "channel" ? record.scope.serverId : null
    const parentId = registry.collections.channels.get(record.scope.id)?.parentChannelId ?? undefined
    if (
      registry.runtime.ws.actions.isChannelAccessRevoked(record.scope.id, serverId, parentId)
      || hasConfirmedCanonicalNonce(registry, record.scope.id, record.message.authorId, record.nonce)
    ) {
      staleKeys.push(keyFor(accountId, record.scope.id, record.nonce))
      continue
    }
    if (registry.runtime.messageStream.actions.getRetryPayload(record.scope, record.nonce)) continue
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
    store, CACHE_PREFIX, (key) => isMessageOutboxCacheKey(key, accountId), channelFromKey, channelIds,
  )
}

export function messageOutboxSizeBytes(value: unknown): number {
  if (!value || typeof value !== "object") return 0
  const record = value as Partial<PersistedOutboxRecord>
  let byteTotal = 0
  if (Array.isArray(record.localUploads)) {
    for (const u of record.localUploads) {
      if (u?.bytes instanceof ArrayBuffer) byteTotal += u.bytes.byteLength
      if (u?.thumbnailBytes instanceof ArrayBuffer) byteTotal += u.thumbnailBytes.byteLength
    }
  }
  return byteTotal + previewRecordSizeBytes({ ...record, localUploads: undefined })
}
