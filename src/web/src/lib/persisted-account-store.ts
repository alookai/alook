import { createStore as createNativeStore } from "@tanstack/store"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import { promisifyRequest } from "idb-keyval"
import {
  PERSIST_VERSION,
  PERSIST_BUSTER,
  PERSIST_CACHE_PREFIX,
  PERSIST_ACCOUNT_PREFIX,
  DEVICE_EPOCH_KEY,
  LAST_ACCOUNT_KEY,
  accountEpochKey,
  scopeEpochKey,
  blobKeyFor,
  accountIdentityRecord,
  isEpoch,
  communityScopeEpoch,
  channelFenceKey,
  isPersistedChannelFences,
  type PersistedChannelFence,
} from "./persisted-account-identity"
import { cacheTransaction, withIdbRejectTimeout } from "./query-cache-store"

export const CACHE_INVALIDATION_STORAGE_KEY = "alook:qc:invalidation"
export const cacheInvalidation = createNativeStore(0)

export function publishCacheInvalidation() {
  cacheInvalidation.setState((version) => version + 1)
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CACHE_INVALIDATION_STORAGE_KEY, crypto.randomUUID())
    }
  } catch {}
}

export function isVideoPreviewCacheKey(key: IDBValidKey, accountId?: string | null): key is string {
  if (typeof key !== "string") return false
  const match = /^alook:video-preview:v\d+:([^:]+):(.+)$/.exec(key)
  return Boolean(match && (accountId === undefined || accountId !== null && match[1] === encodeURIComponent(accountId)))
}

export function isHtmlPreviewHeightCacheKey(key: IDBValidKey, accountId?: string | null): key is string {
  if (typeof key !== "string") return false
  const match = /^alook:html-preview-height:v\d+:([^:]+):([^:]*):(.+)$/.exec(key)
  return Boolean(match && (accountId === undefined || accountId !== null && match[1] === encodeURIComponent(accountId)))
}

export type PersistedAccountEligibility = {
  device: string
  scope: string
  account: string
  channels: Map<string, PersistedChannelFence>
}

export function changedChannelFences(
  current: Map<string, PersistedChannelFence>,
  expected: Map<string, PersistedChannelFence>,
) {
  return new Map([...current].filter(([id, fence]) => fence.epoch !== expected.get(id)?.epoch))
}

export function decodeDiskSnapshot(raw: unknown) {
  try {
    if (typeof raw !== "string") return undefined
    const { version, channelFences, ownerEpochs, ...snapshot } = JSON.parse(raw) as PersistedClient & {
      version?: unknown
      channelFences?: unknown
      ownerEpochs?: { device?: unknown; account?: unknown }
    }
    if (
      version !== PERSIST_VERSION
      || snapshot.buster !== PERSIST_BUSTER
      || !ownerEpochs
      || !isEpoch(ownerEpochs.device)
      || !isEpoch(ownerEpochs.account)
      || !Array.isArray(channelFences)
      || !channelFences.every((entry) => Array.isArray(entry) && entry.length === 2)
    ) {
      return undefined
    }
    const fences = new Map(channelFences)
    return isPersistedChannelFences(fences)
      ? { snapshot, fences, ownerEpochs: { device: ownerEpochs.device, account: ownerEpochs.account } }
      : undefined
  } catch {
    return undefined
  }
}

export async function readEligibility(store: IDBObjectStore, key: string, userId: string | null) {
  const [device, scope, account, channels] = await Promise.all([
    promisifyRequest<unknown>(store.get(DEVICE_EPOCH_KEY)),
    promisifyRequest<unknown>(store.get(scopeEpochKey(key))),
    promisifyRequest<unknown>(store.get(accountEpochKey(userId))),
    promisifyRequest<unknown>(store.get(channelFenceKey(userId))),
  ])
  return { device, scope, account, channels }
}

export async function clearAccountRows(store: IDBObjectStore, userId: string | null, legacyOnly = false): Promise<void> {
  if (!legacyOnly) {
    const identity = accountIdentityRecord(await promisifyRequest<unknown>(store.get(LAST_ACCOUNT_KEY)))
    if (identity?.id === userId) store.delete(LAST_ACCOUNT_KEY)
    store.put(crypto.randomUUID(), accountEpochKey(userId))
    store.put(new Map(), channelFenceKey(userId))
    for (const domain of ["community", "application"] as const) {
      const key = blobKeyFor(userId, domain)
      store.put(crypto.randomUUID(), scopeEpochKey(key))
      store.delete(key)
    }
  }
  await new Promise<void>((resolve, reject) => {
    const request = store.openKeyCursor()
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(); return }
      if (!legacyOnly && (isVideoPreviewCacheKey(cursor.key, userId) || isHtmlPreviewHeightCacheKey(cursor.key, userId))) {
        store.delete(cursor.primaryKey)
      }
      const match = typeof cursor.key === "string"
        && /^(alook:(?:qc:[^:]+|business:v[1-9]\d*)):([^:]+):((?:application:)?client(?::epoch)?|account-epoch(?::channels)?)$/.exec(cursor.key)
      if (match && match[2] === (userId ?? "anon")) {
        const version = /^alook:(?:business|qc):v([1-9]\d*)$/.exec(match[1])
        const older = match[1] === PERSIST_ACCOUNT_PREFIX
          || Boolean(version && Number.isSafeInteger(Number(version[1])) && Number(version[1]) < PERSIST_VERSION)
        const payload = match[3].startsWith("client") || match[3].startsWith("application:client")
        if (legacyOnly ? older && payload : older || match[1] === PERSIST_CACHE_PREFIX) {
          if (match[3] === "account-epoch:channels") store.put(new Map(), cursor.key)
          else if (match[3].endsWith("epoch")) store.put(crypto.randomUUID(), cursor.key)
          else store.delete(cursor.key)
        }
      }
      cursor.continue()
    }
  })
}

// Qualification starts when the account owner is created, before restore or
// any throttled persistence. Missing/corrupt eligibility never revives an old
// writer or trusts its payload; generation tombstones survive payload removal.
export function qualifyPersister(
  key: string,
  userId: string | null,
  captureSnapshot: (raw: string, decoded: NonNullable<ReturnType<typeof decodeDiskSnapshot>>) => void,
): Promise<PersistedAccountEligibility> {
  return cacheTransaction("readwrite", async (store) => {
    await clearAccountRows(store, userId, true)
    const raw = await promisifyRequest<unknown>(store.get(key))
    const current = await readEligibility(store, key, userId)
    const device = isEpoch(current.device) ? current.device : crypto.randomUUID()
    const intact = isEpoch(current.account) && isPersistedChannelFences(current.channels)
    const account = intact ? current.account as string : crypto.randomUUID()
    const channels = intact ? current.channels as Map<string, PersistedChannelFence> : new Map<string, PersistedChannelFence>()
    const currentScope = communityScopeEpoch(current.scope)
    const decoded = decodeDiskSnapshot(raw)
    const compatiblePayload = raw === undefined
      || Boolean(decoded && decoded.ownerEpochs.device === device && decoded.ownerEpochs.account === account)
    let scope = currentScope && compatiblePayload ? currentScope : crypto.randomUUID()
    if (!intact) {
      for (const domain of ["community", "application"] as const) {
        const payloadKey = blobKeyFor(userId, domain)
        const epoch = crypto.randomUUID()
        store.delete(payloadKey)
        store.put(epoch, scopeEpochKey(payloadKey))
        if (payloadKey === key) scope = epoch
      }
      store.put(account, accountEpochKey(userId))
      store.put(channels, channelFenceKey(userId))
    }
    if (!isEpoch(current.device) || !currentScope || !compatiblePayload) store.delete(key)
    if (!isEpoch(current.device)) store.put(device, DEVICE_EPOCH_KEY)
    store.put({ version: PERSIST_VERSION, epoch: scope }, scopeEpochKey(key))
    if (intact && isEpoch(current.device) && currentScope && compatiblePayload && decoded && typeof raw === "string") {
      captureSnapshot(raw, decoded)
    }
    return { device, scope, account, channels }
  })
}

export async function withEligiblePersister<T>(
  key: string,
  userId: string | null,
  eligibility: Promise<PersistedAccountEligibility>,
  mode: IDBTransactionMode,
  staleValue: T,
  operation: (
    store: IDBObjectStore,
    current: Map<string, PersistedChannelFence>,
    expected: Map<string, PersistedChannelFence>,
  ) => Promise<T>,
  options?: { timeoutMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs
  const startedAt = timeoutMs !== undefined ? Date.now() : 0
  const expected = timeoutMs !== undefined ? await withIdbRejectTimeout(eligibility, timeoutMs) : await eligibility
  const remainingTimeoutMs = timeoutMs !== undefined ? Math.max(0, timeoutMs - Math.max(0, Date.now() - startedAt)) : undefined
  if (remainingTimeoutMs === 0) throw new DOMException("IndexedDB transaction timed out", "TimeoutError")
  return cacheTransaction(mode, async (store) => {
    const current = await readEligibility(store, key, userId)
    if (
      current.device !== expected.device
      || communityScopeEpoch(current.scope) !== expected.scope
      || current.account !== expected.account
      || !isPersistedChannelFences(current.channels)
    ) {
      return staleValue
    }
    return operation(store, current.channels, expected.channels)
  }, remainingTimeoutMs !== undefined ? { timeoutMs: remainingTimeoutMs } : undefined)
}
