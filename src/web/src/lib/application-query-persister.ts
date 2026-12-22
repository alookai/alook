import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client"
import type { BillingSummary, PublicPricing } from "@alook/shared/billing"
import { parseBillingSummary, parsePublicPricing } from "@/lib/billing/public-billing-parsers"
import { PERSIST_VERSION, PERSIST_BUSTER, blobKeyFor, isEpoch } from "./persisted-account-identity"
import {
  clearAccountRows,
  createAccountIdbPersisterCore,
  publishCacheInvalidation,
  withEligiblePersister,
} from "./persisted-account-store"
import { cacheTransaction, IDB_RESTORE_TIMEOUT_MS, IDB_RETIRE_TIMEOUT_MS, withIdbTimeout } from "./query-cache-store"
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
  let isCurrentFn: () => Promise<boolean> = async () => false
  const core = createAccountIdbPersisterCore({
    key,
    userId,
    throttleTime: options?.throttleTime,
    writeClient: async ({ store, rawClient, current, device, account, canCommit, markCommitted }) => {
      const snapshot = scrubApplicationDisplayClient(rawClient, userId)
      if (canCommit()) {
        markCommitted()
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
    restoreDecoded: (decoded) => scrubApplicationDisplayClient(decoded.snapshot, userId),
    onRestoreTimeoutCheck: () => isCurrentFn(),
  })
  isCurrentFn = () => withIdbTimeout(
    withEligiblePersister(key, userId, core.eligibility, "readonly", false, async () => true).catch(() => false),
    IDB_RESTORE_TIMEOUT_MS,
    false,
  )
  return Object.assign(core.persister, {
    stopPersisting: core.stopPersisting,
    flushPendingPersist: core.flushPendingPersist,
    isCurrent: isCurrentFn,
    retireAccount: core.retireAccount,
  })
}

export { PERSIST_BUSTER, PERSIST_MAX_AGE_MS }
