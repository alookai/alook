import { createAsyncStoragePersister } from "@tanstack/query-async-storage-persister"
import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client"
import type { BillingSummary, PublicPricing } from "@alook/shared/billing"
import { get, promisifyRequest } from "idb-keyval"
import { parseBillingSummary, parsePublicPricing } from "@/lib/billing/public-billing-parsers"
import { PERSIST_VERSION, PERSIST_BUSTER, blobKeyFor, isEpoch } from "./persisted-account-identity"
import {
  clearAccountRows,
  decodeDiskSnapshot,
  publishCacheInvalidation,
  qualifyPersister,
  withEligiblePersister,
} from "./persisted-account-store"
import { cacheStore, cacheTransaction, IDB_RESTORE_TIMEOUT_MS, IDB_RETIRE_TIMEOUT_MS, withIdbTimeout } from "./query-cache-store"
import { PERSIST_MAX_AGE_MS } from "./query-client"

const MAX_PERSISTED_APPLICATION_ROWS = 400
const MAX_PERSISTED_APPLICATION_WINDOWS = 20

type DisplayProof = { observed?: boolean; auxiliaryReadEpoch?: string }
type ApplicationDisplayWindow =
  | { kind: "pricing"; data: PublicPricing & DisplayProof }
  | { kind: "billing"; accountId: string; data: BillingSummary & DisplayProof }

function parseDisplayProof(value: unknown): DisplayProof | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.observed !== undefined && typeof record.observed !== "boolean") return undefined
  if (record.auxiliaryReadEpoch !== undefined && !isEpoch(record.auxiliaryReadEpoch)) return undefined
  return record.auxiliaryReadEpoch !== undefined ? { auxiliaryReadEpoch: record.auxiliaryReadEpoch } : {}
}

function hasUniqueBoundedOffers(offers: readonly { priceId: string }[]): boolean {
  return offers.length <= MAX_PERSISTED_APPLICATION_ROWS
    && new Set(offers.map((row) => row.priceId)).size === offers.length
}

function readApplicationDisplayWindow(key: readonly unknown[], value: unknown): ApplicationDisplayWindow | undefined {
  const proof = parseDisplayProof(value)
  if (!proof) return undefined
  if (key.length === 1 && key[0] === "public-pricing") {
    try {
      const parsed = parsePublicPricing(value)
      if (!hasUniqueBoundedOffers(parsed.offers)) return undefined
      return { kind: "pricing", data: { ...parsed, ...proof, observed: false } }
    } catch {
      return undefined
    }
  }
  if (
    key.length === 3
    && key[0] === "application"
    && typeof key[1] === "string"
    && key[1].length > 0
    && !key[1].startsWith("__")
    && key[2] === "billing"
  ) {
    try {
      const parsed = parseBillingSummary(value)
      if (!hasUniqueBoundedOffers(parsed.offers)) return undefined
      return { kind: "billing", accountId: key[1], data: { ...parsed, ...proof, observed: false } }
    } catch {
      return undefined
    }
  }
  return undefined
}

export function shouldDehydrateApplicationDisplayQuery(query: { queryKey: readonly unknown[]; state: { data: unknown } }) {
  return readApplicationDisplayWindow(query.queryKey, query.state.data) !== undefined
}

type PersistedQuery = PersistedClient["clientState"]["queries"][number]

function currentDisplayTime(query: PersistedQuery) {
  return Number.isFinite(query.state.dataUpdatedAt)
    && query.state.dataUpdatedAt > 0
    && Date.now() - query.state.dataUpdatedAt <= PERSIST_MAX_AGE_MS
}

function displayQuery(query: PersistedQuery, data: ApplicationDisplayWindow["data"]): PersistedQuery {
  return {
    ...query,
    state: {
      ...query.state,
      data,
      status: "success",
      error: null,
      errorUpdatedAt: 0,
      errorUpdateCount: 0,
      isInvalidated: true,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchStatus: "idle",
      fetchMeta: null,
    },
  }
}

function scrubApplicationDisplayClient(client: PersistedClient, userId: string | null): PersistedClient {
  const queries = client.clientState.queries
    .slice()
    .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    .flatMap((query) => {
      const window = readApplicationDisplayWindow(query.queryKey, query.state.data)
      if (!window || !currentDisplayTime(query)) return []
      if (window.kind === "billing" && (userId === null || window.accountId !== userId)) return []
      return [displayQuery(query, window.data)]
    })
    .slice(0, MAX_PERSISTED_APPLICATION_WINDOWS)
  return { ...client, clientState: { queries, mutations: [] } }
}

export async function clearApplicationPersistedCache(userId: string | null): Promise<void> {
  await cacheTransaction("readwrite", (store) => clearAccountRows(store, userId), { timeoutMs: IDB_RETIRE_TIMEOUT_MS })
  publishCacheInvalidation()
}

export type ApplicationPersister = Persister & {
  stopPersisting: () => void
  flushPendingPersist: () => Promise<void>
  isCurrent: () => Promise<boolean>
  retireAccount: () => Promise<void>
}

export function createApplicationIdbPersister(
  userId: string | null,
  options?: { throttleTime?: number },
): ApplicationPersister {
  const key = blobKeyFor(userId, "application")
  let persisting = true
  let initialSnapshot: { raw: string; decoded: NonNullable<ReturnType<typeof decodeDiskSnapshot>> } | undefined
  let captureInitialSnapshot = true
  const discardInitialSnapshot = () => { captureInitialSnapshot = false; initialSnapshot = undefined }
  const eligibility = qualifyPersister(key, userId, (raw, decoded) => {
    if (captureInitialSnapshot) initialSnapshot = { raw, decoded }
  })
  void eligibility.catch(() => undefined)
  const clientVersions = new WeakMap<PersistedClient, number>()
  let queuedVersion = 0
  let completedVersion = 0
  let activeSerializeVersion: number | undefined
  let queuedClient: { version: number; client: PersistedClient } | undefined
  const invalidateQueuedPersist = () => {
    queuedClient = undefined
    completedVersion = Math.max(completedVersion, ++queuedVersion)
  }
  const writeSnapshot = (rawClient: PersistedClient, version: number) => withEligiblePersister(
    key,
    userId,
    eligibility,
    "readwrite",
    undefined,
    async (store, current) => {
      if (!persisting || version <= completedVersion) return
      const { device, account } = await eligibility
      const snapshot = scrubApplicationDisplayClient(rawClient, userId)
      if (persisting && version > completedVersion) {
        completedVersion = version
        store.put(
          JSON.stringify({
            ...snapshot,
            version: PERSIST_VERSION,
            ownerEpochs: { device, account },
            channelFences: [...current],
          }),
          key,
        )
      }
    },
  )
  const writer = createAsyncStoragePersister({
    storage: {
      getItem: (get<string>).bind(undefined, key, cacheStore),
      setItem: (_k: string, value: string) => {
        const rawClient = JSON.parse(value) as PersistedClient
        const version = activeSerializeVersion ?? ++queuedVersion
        activeSerializeVersion = undefined
        return writeSnapshot(rawClient, version)
      },
      removeItem: () => withEligiblePersister(
        key,
        userId,
        eligibility,
        "readwrite",
        undefined,
        async (store) => { if (persisting) store.delete(key) },
      ),
    },
    key: "alook-query-cache",
    ...(options?.throttleTime !== undefined ? { throttleTime: options.throttleTime } : {}),
    serialize: (client) => {
      const version = clientVersions.get(client) ?? ++queuedVersion
      activeSerializeVersion = version
      return JSON.stringify(client)
    },
  })
  const isCurrent = () => withIdbTimeout(withEligiblePersister(key, userId, eligibility, "readonly", false, async () => true), IDB_RESTORE_TIMEOUT_MS, false)
  const persister: Persister = {
    persistClient: (client) => {
      if (!persisting) return
      discardInitialSnapshot()
      const version = ++queuedVersion
      clientVersions.set(client, version)
      queuedClient = { version, client }
      return writer.persistClient(client)
    },
    restoreClient: async () => {
      try {
        const read = withEligiblePersister(key, userId, eligibility, "readwrite", undefined, async (store) => {
          const raw = await promisifyRequest<unknown>(store.get(key))
          const decoded = initialSnapshot && initialSnapshot.raw === raw ? initialSnapshot.decoded : decodeDiskSnapshot(raw)
          discardInitialSnapshot()
          const expected = await eligibility
          if (!decoded || decoded.ownerEpochs.device !== expected.device || decoded.ownerEpochs.account !== expected.account) {
            store.delete(key)
            return undefined
          }
          return decoded
        })
        const input = await withIdbTimeout(read, IDB_RESTORE_TIMEOUT_MS, undefined, () => {
          void read.then(
            () => isCurrent(),
            () => isCurrent(),
          ).catch(() => undefined)
        })
        if (!input) return undefined
        return scrubApplicationDisplayClient(input.snapshot, userId)
      } finally {
        discardInitialSnapshot()
      }
    },
    removeClient: () => {
      if (!persisting) return
      discardInitialSnapshot()
      invalidateQueuedPersist()
      return writer.removeClient()
    },
  }
  return Object.assign(persister, {
    stopPersisting: () => {
      persisting = false
      invalidateQueuedPersist()
    },
    flushPendingPersist: async () => {
      if (!persisting) return
      const pending = queuedClient
      if (!pending || pending.version <= completedVersion) return
      await writeSnapshot(pending.client, pending.version)
    },
    isCurrent,
    retireAccount: async () => {
      discardInitialSnapshot()
      invalidateQueuedPersist()
      const retired = await withEligiblePersister(key, userId, eligibility, "readwrite", false, async (store) => {
        await clearAccountRows(store, userId)
        return true
      }, { timeoutMs: IDB_RETIRE_TIMEOUT_MS })
      if (retired) publishCacheInvalidation()
    },
  })
}

export { PERSIST_BUSTER, PERSIST_MAX_AGE_MS }
