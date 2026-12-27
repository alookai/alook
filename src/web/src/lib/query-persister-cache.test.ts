import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { PersistedClient } from "@tanstack/react-query-persist-client"
import * as clientErrors from "@alook/shared/client-errors/collector"
import { clearLegacyChatCaches } from "@/lib/legacy-chat-persistence"
import { clearAccountRows } from "@/lib/persisted-account-store"
import {
  clearAllPersistedCaches,
  getPersistedCacheSizeBytes,
  PERSIST_BUSTER,
  readCommunityRestoredCollections,
} from "@/lib/query-persister"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import { communityKeys } from "@/lib/query-keys"
import {
  channelResourceFixture,
  messageResourceFixture,
  profileResourceFixture,
  serverResourceFixture,
} from "@/test/community-resource-fixtures"

function makeSnapshot(userId: string, profiles: unknown[], extras: PersistedClient["clientState"]["queries"] = []): PersistedClient {
  const baseState = {
    dataUpdateCount: 1,
    dataUpdatedAt: 1_000,
    error: null,
    errorUpdateCount: 0,
    errorUpdatedAt: 0,
    fetchFailureCount: 0,
    fetchFailureReason: null,
    fetchMeta: null,
    isInvalidated: false,
    status: "success" as const,
    fetchStatus: "idle" as const,
  }
  return {
    timestamp: 1_000,
    buster: PERSIST_BUSTER,
    clientState: {
      mutations: [],
      queries: [
        {
          queryKey: ["community", "db", userId, "profiles"],
          queryHash: JSON.stringify(["community", "db", userId, "profiles"]),
          state: { ...baseState, data: profiles },
          dehydratedAt: 1_000,
        },
        ...extras,
      ],
    },
  }
}

describe("query-persister per-row Zod cache isolation & pre-indexed restore (P1-2 / P2-3)", () => {
  it("detects same-length in-place row replacement and isolates downstream array mutations", () => {
    const userId = "u_isolation"
    const p0 = profileResourceFixture({ id: "p_0", name: "Alice", discriminator: "0001" })
    const p1 = profileResourceFixture({ id: "p_1", name: "Bob", discriminator: "0002" })
    const mutableRows: unknown[] = [p0, p1]
    const snapshot = makeSnapshot(userId, mutableRows)

    const first = readCommunityRestoredCollections(snapshot, userId)
    expect(first.profiles?.rows.map((r) => r.name)).toEqual(["Alice", "Bob"])

    // Downstream caller mutates the returned array; must never poison subsequent reads
    first.profiles!.rows.pop()
    const afterDownstreamMutation = readCommunityRestoredCollections(snapshot, userId)
    expect(afterDownstreamMutation.profiles?.rows.map((r) => r.name)).toEqual(["Alice", "Bob"])

    // Same-length in-place replacement on the input array MUST be observed (no stale array-ref snapshot cache)
    mutableRows[1] = profileResourceFixture({ id: "p_1", name: "Robert", discriminator: "0002" })
    const afterInPlaceReplace = readCommunityRestoredCollections(snapshot, userId)
    expect(afterInPlaceReplace.profiles?.rows.map((r) => r.name)).toEqual(["Alice", "Robert"])
  })

  it("restores complete message windows using pre-indexed lookup in readCommunityRestoredCollections", () => {
    const userId = "u_restore_idx"
    const server = serverResourceFixture({ id: "srv_1" })
    const channel = canonicalChannelRow(channelResourceFixture({ id: "ch_1", serverId: "srv_1", name: "general" }))
    const author = profileResourceFixture({ id: "u_author", name: "Author", discriminator: "1234" })
    const msg = messageResourceFixture({ id: "m_1", channelId: "ch_1", seq: 1, authorId: "u_author" })
    const membership = { id: `ch_1:${userId}:access`, channelId: "ch_1", userId, relation: "access", source: "explicit" }
    const baseState = {
      dataUpdateCount: 1,
      dataUpdatedAt: 2_000,
      error: null,
      errorUpdateCount: 0,
      errorUpdatedAt: 0,
      fetchFailureCount: 0,
      fetchFailureReason: null,
      fetchMeta: null,
      isInvalidated: false,
      status: "success" as const,
      fetchStatus: "idle" as const,
    }
    const snapshot = makeSnapshot(userId, [author], [
      {
        queryKey: ["community", "db", userId, "servers"],
        queryHash: "servers",
        state: { ...baseState, data: [server] },
        dehydratedAt: 2_000,
      },
      {
        queryKey: ["community", "db", userId, "channels"],
        queryHash: "channels",
        state: { ...baseState, data: [channel] },
        dehydratedAt: 2_000,
      },
      {
        queryKey: ["community", "db", userId, "channelMemberships"],
        queryHash: "mems",
        state: { ...baseState, data: [membership] },
        dehydratedAt: 2_000,
      },
      {
        queryKey: ["community", "db", userId, "messages"],
        queryHash: "msgs",
        state: { ...baseState, data: [msg] },
        dehydratedAt: 2_000,
      },
      {
        queryKey: communityKeys.channelMessages("ch_1"),
        queryHash: JSON.stringify(communityKeys.channelMessages("ch_1")),
        dehydratedAt: 2_000,
        state: {
          ...baseState,
          data: {
            pages: [{
              messages: [{ id: "m_1", seq: 1 }],
              hasMore: false,
              hasMoreOlder: false,
              hasMoreNewer: false,
              latestSeq: 1,
            }],
            pageParams: [{ mode: "newest" }],
          },
        },
      },
    ])

    const restored = readCommunityRestoredCollections(snapshot, userId)
    expect(restored.messageWindows).toHaveLength(1)
    expect(restored.messageWindows?.[0]?.channelId).toBe("ch_1")
  })
})

describe("nullable IDBRequest.onerror fallback guards", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("rejects with a named non-null DOMException and records idb:err when IDBRequest.error is null", async () => {
    const breadcrumbSpy = vi.spyOn(clientErrors, "recordClientErrorBreadcrumb")
    const failingCursor = () => {
      const req = { error: null as DOMException | null, onerror: null as (() => void) | null, onsuccess: null as (() => void) | null }
      queueMicrotask(() => req.onerror?.())
      return req as unknown as IDBRequest<IDBCursorWithValue | null>
    }

    // 1. clearAccountRows (persisted-account-store.ts)
    const fakeKeyCursorStore = {
      openKeyCursor: failingCursor,
    } as unknown as IDBObjectStore
    await expect(clearAccountRows(fakeKeyCursorStore, null, true)).rejects.toThrow(
      /IndexedDB clear account rows cursor failed/,
    )

    // 2. getPersistedCacheSizeBytes & 3. clearAllPersistedCaches (query-persister.ts)
    const openCursorSpy = vi.spyOn(IDBObjectStore.prototype, "openCursor").mockImplementation(failingCursor)
    try {
      await expect(getPersistedCacheSizeBytes()).rejects.toThrow(/IndexedDB cache size cursor failed/)
      await expect(clearAllPersistedCaches()).rejects.toThrow(/IndexedDB clear all caches cursor failed/)
    } finally {
      openCursorSpy.mockRestore()
    }

    // 4. clearLegacyChatCaches (legacy-chat-persistence.ts)
    const databasesSpy = vi.spyOn(indexedDB, "databases").mockResolvedValue([{ name: "alook-chat-cache-v1", version: 1 }])
    const deleteSpy = vi.spyOn(indexedDB, "deleteDatabase").mockImplementation(() => {
      const req = {
        error: null as DOMException | null,
        onerror: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      }
      queueMicrotask(() => req.onerror?.())
      return req as unknown as IDBOpenDBRequest
    })
    try {
      await expect(clearLegacyChatCaches()).rejects.toThrow(/IndexedDB legacy cache delete failed/)
    } finally {
      databasesSpy.mockRestore()
      deleteSpy.mockRestore()
    }

    expect(breadcrumbSpy.mock.calls.filter(([entry]) => entry === "idb:err").length).toBeGreaterThanOrEqual(4)
  })

  it("reports plain temporary-files error when indexedDB.databases is unavailable", async () => {
    const origDatabases = Object.getOwnPropertyDescriptor(indexedDB, "databases")
    Object.defineProperty(indexedDB, "databases", { value: undefined, configurable: true, writable: true })
    try {
      await expect(clearLegacyChatCaches()).rejects.toThrow(
        "Temporary files could not be listed on this browser. Temporary files were not fully cleared.",
      )
    } finally {
      if (origDatabases) Object.defineProperty(indexedDB, "databases", origDatabases)
      else Reflect.deleteProperty(indexedDB, "databases")
    }
    expect(typeof indexedDB.databases).toBe("function")
  })
})
