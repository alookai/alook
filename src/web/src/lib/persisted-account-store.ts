import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister"
import { createStore as createNativeStore } from "@tanstack/store"
import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client"
import { get, promisifyRequest } from "idb-keyval"
import { recordClientErrorBreadcrumb } from "@alook/shared/client-errors/collector"
import { registerAccountStorageResetListener } from "./account-storage-reset"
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
import {
  cacheStore,
  cacheTransaction,
  IDB_RESTORE_TIMEOUT_MS,
  IDB_RETIRE_TIMEOUT_MS,
  isRecoverableIdbConnectionError,
  withIdbRejectTimeout,
  withIdbTimeout,
} from "./query-cache-store"

export const CACHE_INVALIDATION_STORAGE_KEY = "alook:qc:invalidation"
export const cacheInvalidation = createNativeStore(0)

export function publishCacheInvalidation() {
  invalidateColdIdentityHandoff()
  cacheInvalidation.setState((version) => version + 1)
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(CACHE_INVALIDATION_STORAGE_KEY, crypto.randomUUID())
    }
  } catch {}
}

export const COLD_IDENTITY_HANDOFF_TTL_MS = 30_000

type ColdIdentityHandoff = {
  key: string
  userId: string
  device: string
  account: string
  scope: string
  raw: string
  decoded: DecodedDiskSnapshot
}

let coldIdentityHandoff: ColdIdentityHandoff | undefined
let coldIdentityHandoffGeneration = 0
let coldIdentityHandoffTimer: ReturnType<typeof setTimeout> | undefined

function clearColdIdentityHandoffTimer(): void {
  if (coldIdentityHandoffTimer !== undefined) {
    clearTimeout(coldIdentityHandoffTimer)
    coldIdentityHandoffTimer = undefined
  }
}

export function invalidateColdIdentityHandoff(): void {
  coldIdentityHandoffGeneration += 1
  coldIdentityHandoff = undefined
  clearColdIdentityHandoffTimer()
}

export function beginColdIdentityHandoff(): number {
  invalidateColdIdentityHandoff()
  return coldIdentityHandoffGeneration
}

export function rememberColdIdentityHandoff(
  token: number,
  key: string,
  userId: string,
  epochs: { device: string; account: string; scope: string },
  raw: string,
  decoded: DecodedDiskSnapshot,
): void {
  if (token !== coldIdentityHandoffGeneration) return
  coldIdentityHandoff = {
    key,
    userId,
    device: epochs.device,
    account: epochs.account,
    scope: epochs.scope,
    raw,
    decoded,
  }
  const timer = setTimeout(() => {
    coldIdentityHandoffTimer = undefined
    coldIdentityHandoff = undefined
  }, COLD_IDENTITY_HANDOFF_TTL_MS)
  ;(timer as { unref?: () => void }).unref?.()
  coldIdentityHandoffTimer = timer
}

registerAccountStorageResetListener(invalidateColdIdentityHandoff)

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

export function isHtmlPreviewSourceCacheKey(key: IDBValidKey, accountId?: string | null): key is string {
  if (typeof key !== "string") return false
  const match = /^alook:html-preview-source:v\d+:([^:]+):([^:]*):(.+)$/.exec(key)
  return Boolean(match && (accountId === undefined || accountId !== null && match[1] === encodeURIComponent(accountId)))
}

export function isGenUiSourceCacheKey(key: IDBValidKey, accountId?: string | null): key is string {
  if (typeof key !== "string") return false
  const match = /^alook:genui-source:v\d+:([^:]+):([^:]*):(.+)$/.exec(key)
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
    invalidateColdIdentityHandoff()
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
    request.onerror = () => {
      recordClientErrorBreadcrumb("idb:err")
      reject(request.error ?? new DOMException("IndexedDB clear account rows cursor failed", "UnknownError"))
    }
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(); return }
      if (
        !legacyOnly
        && (
          isVideoPreviewCacheKey(cursor.key, userId)
          || isHtmlPreviewHeightCacheKey(cursor.key, userId)
          || isHtmlPreviewSourceCacheKey(cursor.key, userId)
          || isGenUiSourceCacheKey(cursor.key, userId)
        )
      ) {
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

function consumeColdIdentityHandoff(
  key: string,
  userId: string | null,
  current: Awaited<ReturnType<typeof readEligibility>>,
): ColdIdentityHandoff | undefined {
  const handoff = coldIdentityHandoff
  if (!handoff) return undefined
  if (handoff.userId !== userId) {
    invalidateColdIdentityHandoff()
    return undefined
  }
  if (handoff.key !== key) return undefined
  invalidateColdIdentityHandoff()
  if (
    current.device !== handoff.device
    || current.account !== handoff.account
    || communityScopeEpoch(current.scope) !== handoff.scope
    || !isPersistedChannelFences(current.channels)
  ) {
    return undefined
  }
  return handoff
}

// Qualification starts when the account owner is created, before restore or
// any throttled persistence. Missing/corrupt eligibility never revives an old
// writer or trusts its payload; generation tombstones survive payload removal.
function qualifyPersister(
  key: string,
  userId: string | null,
  captureSnapshot: (raw: string, decoded: DecodedDiskSnapshot) => void,
): Promise<PersistedAccountEligibility> {
  return cacheTransaction("readwrite", async (store) => {
    await clearAccountRows(store, userId, true)
    const current = await readEligibility(store, key, userId)
    const handoff = consumeColdIdentityHandoff(key, userId, current)
    if (handoff) {
      captureSnapshot(handoff.raw, handoff.decoded)
      return {
        device: handoff.device,
        scope: handoff.scope,
        account: handoff.account,
        channels: current.channels as Map<string, PersistedChannelFence>,
      }
    }
    const raw = await promisifyRequest<unknown>(store.get(key))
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

export type DecodedDiskSnapshot = NonNullable<ReturnType<typeof decodeDiskSnapshot>>

export function createAccountIdbPersisterCore(options: {
  key: string
  userId: string | null
  throttleTime?: number
  deferSerialize?: boolean
  writeClient: (args: {
    store: IDBObjectStore
    rawClient: PersistedClient
    current: Map<string, PersistedChannelFence>
    expected: Map<string, PersistedChannelFence>
    device: string
    account: string
    canCommit: () => boolean
    markCommitted: () => void
  }) => Promise<void>
  restoreDecoded: (decoded: DecodedDiskSnapshot, current: Map<string, PersistedChannelFence>) => PersistedClient | undefined
  onRestoreTimeoutCheck?: () => Promise<unknown>
}) {
  const { key, userId } = options
  let persisting = true
  let initialSnapshot: { raw: string; decoded: DecodedDiskSnapshot } | undefined
  let captureInitialSnapshot = true
  const discardInitialSnapshot = () => { captureInitialSnapshot = false; initialSnapshot = undefined }
  const eligibility = qualifyPersister(key, userId, (raw, decoded) => {
    if (captureInitialSnapshot) initialSnapshot = { raw, decoded }
  })
  void eligibility.catch(() => undefined)
  const pendingClients = new Map<string, { client: PersistedClient; version: number }>()
  const clientVersions = new WeakMap<PersistedClient, number>()
  let pendingClientCounter = 0
  let queuedVersion = 0
  let completedVersion = 0
  let activeSerializeVersion: number | undefined
  let queuedClient: { version: number; client: PersistedClient } | undefined
  const invalidateQueuedPersist = () => {
    queuedClient = undefined
    pendingClients.clear()
    completedVersion = Math.max(completedVersion, ++queuedVersion)
  }
  const writeSnapshot = async (rawClient: PersistedClient, version: number) => {
    let committedWrite = false
    await withEligiblePersister(
      key,
      userId,
      eligibility,
      "readwrite",
      undefined,
      async (store, current, expected) => {
        committedWrite = false
        if (!persisting || version <= completedVersion) return
        invalidateColdIdentityHandoff()
        const { device, account } = await eligibility
        await options.writeClient({
          store,
          rawClient,
          current,
          expected,
          device,
          account,
          canCommit: () => persisting && version > completedVersion,
          markCommitted: () => { committedWrite = true },
        })
      },
    )
    if (committedWrite && version > completedVersion) {
      completedVersion = version
    }
  }
  const writer = createAsyncStoragePersister({
    storage: {
      getItem: (get<string>).bind(undefined, key, cacheStore),
      setItem: async (_k: string, value: string) => {
        const pending = pendingClients.get(value)
        if (pending !== undefined) pendingClients.delete(value)
        const rawClient = pending?.client ?? (JSON.parse(value) as PersistedClient)
        const version = pending?.version ?? activeSerializeVersion ?? ++queuedVersion
        activeSerializeVersion = undefined
        try {
          await writeSnapshot(rawClient, version)
        } catch (error) {
          if (!isRecoverableIdbConnectionError(error)) throw error
        }
      },
      removeItem: async () => {
        try {
          await withEligiblePersister(
            key,
            userId,
            eligibility,
            "readwrite",
            undefined,
            async (store) => { if (persisting) store.delete(key) },
          )
        } catch (error) {
          if (!isRecoverableIdbConnectionError(error)) throw error
        }
      },
    },
    key: "alook-query-cache",
    ...(options.throttleTime !== undefined ? { throttleTime: options.throttleTime } : {}),
    serialize: (client) => {
      const version = clientVersions.get(client) ?? ++queuedVersion
      if (!options.deferSerialize) {
        activeSerializeVersion = version
        return JSON.stringify(client)
      }
      const token = `__pending_client__:${++pendingClientCounter}`
      pendingClients.set(token, { client, version })
      return token
    },
  })
  const persister: Persister = {
    persistClient: (client) => {
      if (!persisting) return
      invalidateColdIdentityHandoff()
      discardInitialSnapshot()
      const version = ++queuedVersion
      clientVersions.set(client, version)
      queuedClient = { version, client }
      return writer.persistClient(client)
    },
    restoreClient: async () => {
      try {
        const read = withEligiblePersister(key, userId, eligibility, "readwrite", undefined, async (store, current) => {
          const raw = await promisifyRequest<unknown>(store.get(key))
          const decoded = initialSnapshot && initialSnapshot.raw === raw ? initialSnapshot.decoded : decodeDiskSnapshot(raw)
          discardInitialSnapshot()
          const expected = await eligibility
          if (!decoded || decoded.ownerEpochs.device !== expected.device || decoded.ownerEpochs.account !== expected.account) {
            store.delete(key)
            return undefined
          }
          return { decoded, current }
        })
        const input = await withIdbTimeout(read, IDB_RESTORE_TIMEOUT_MS, undefined, () => {
          if (!options.onRestoreTimeoutCheck) return
          const check = options.onRestoreTimeoutCheck
          void read.then(() => check(), () => check()).catch(() => undefined)
        })
        if (!input) return undefined
        return options.restoreDecoded(input.decoded, input.current)
      } catch (error) {
        if (isRecoverableIdbConnectionError(error)) return undefined
        throw error
      } finally {
        discardInitialSnapshot()
      }
    },
    removeClient: () => {
      if (!persisting) return
      invalidateColdIdentityHandoff()
      discardInitialSnapshot()
      invalidateQueuedPersist()
      return writer.removeClient()
    },
  }
  return {
    eligibility,
    discardInitialSnapshot,
    persister,
    stopPersisting: () => {
      persisting = false
      invalidateQueuedPersist()
    },
    flushPendingPersist: async () => {
      if (!persisting) return
      const pending = queuedClient
      if (!pending || pending.version <= completedVersion) return
      try {
        await writeSnapshot(pending.client, pending.version)
      } catch (error) {
        if (!isRecoverableIdbConnectionError(error)) throw error
      }
    },
    retireAccount: async () => {
      invalidateColdIdentityHandoff()
      discardInitialSnapshot()
      invalidateQueuedPersist()
      const retired = await withEligiblePersister(key, userId, eligibility, "readwrite", false, async (store) => {
        await clearAccountRows(store, userId)
        return true
      }, { timeoutMs: IDB_RETIRE_TIMEOUT_MS })
      if (retired) publishCacheInvalidation()
    },
  }
}
