import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as mode from "@alook/shared/mode"
import { clearAllPersistedCaches } from "@/lib/query-persister"
import { bindAccountLocalStorageOwner, LOCAL_STORAGE_OWNER_KEY } from "@/lib/community/account-local-storage"
import { mediaCache, type MediaCacheLimits } from "./index"

const ORIGIN = "https://alook.ai"
const TINY_LIMITS: MediaCacheLimits = {
  maxTotalBytes: 1_000,
  maxEntries: 3,
  maxEntryBytes: 400,
  maxPoolUrls: 2,
  maxPoolBytes: 600,
}

function pngResponse(size = 64, extraHeaders: Record<string, string> = {}): Response {
  const bytes = new Uint8Array(size).fill(7)
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Length": String(size),
      ...extraHeaders,
    },
  })
}

async function readRawEntry(
  key: string,
): Promise<{ lastAccessedAt: number; data?: ArrayBuffer; blob?: Blob } | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(mediaCache.dbName)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(mediaCache.storeName, "readonly").objectStore(mediaCache.storeName).get(key)
      req.onsuccess = () => resolve(
        req.result as { lastAccessedAt: number; data?: ArrayBuffer; blob?: Blob } | undefined,
      )
      req.onerror = () => reject(req.error)
    })
  } finally {
    db.close()
  }
}

describe("dedicated media cache policy and store", () => {
  let nextBlobId = 0
  let createdUrls: string[] = []
  let revokedUrls: string[] = []

  beforeEach(async () => {
    nextBlobId = 0
    createdUrls = []
    revokedUrls = []
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
      const url = `blob:https://alook.ai/media-${++nextBlobId}`
      createdUrls.push(url)
      return url
    })
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
      revokedUrls.push(url)
    })
    await mediaCache.clearAll()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await mediaCache.clearAll()
  })

  it("canonicalizes immutable same-origin media URLs and rejects mutable, revocable, and cross-origin URLs", () => {
    expect(
      mediaCache.canonicalizeUrl("/api/community/channels/ch_1/attachments/att_1", ORIGIN),
    ).toBe("/api/community/channels/ch_1/attachments/att_1")
    expect(
      mediaCache.canonicalizeUrl("/api/community/channels/ch_1/attachments/att_1/thumbnail", ORIGIN),
    ).toBe("/api/community/channels/ch_1/attachments/att_1/thumbnail")
    expect(
      mediaCache.canonicalizeUrl("/media/v1/c/ch_1/a/att_1/thumb/payloadA.sigA?exp=123", ORIGIN),
    ).toBe("/api/community/channels/ch_1/attachments/att_1/thumbnail")
    expect(
      mediaCache.canonicalizeUrl("/media/v1/c/ch_1/a/att_1/file/payloadB.sigB", ORIGIN),
    ).toBe("/api/community/channels/ch_1/attachments/att_1")
    expect(
      mediaCache.canonicalizeUrl("/api/community/users/u_1/avatar?v=4", ORIGIN),
    ).toBe("/api/community/users/u_1/avatar?v=4")
    expect(
      mediaCache.canonicalizeUrl("/api/community/bots/b_1/avatar?v=2", ORIGIN),
    ).toBe("/api/community/bots/b_1/avatar?v=2")
    expect(
      mediaCache.canonicalizeUrl("/api/community/servers/s_1/icon?v=icons%2Fs_1%2Fabc", ORIGIN),
    ).toBe("/api/community/servers/s_1/icon?v=icons%2Fs_1%2Fabc")
    expect(
      mediaCache.canonicalizeUrl("/api/community/memes/builtin/alook-lgtm?v=2", ORIGIN),
    ).toBe("/api/community/memes/builtin/alook-lgtm?v=2")
    expect(
      mediaCache.canonicalizeUrl("/api/community/pages/pg_1/assets/0123456789abcdef.png", ORIGIN),
    ).toBe("/api/community/pages/pg_1/assets/0123456789abcdef.png")

    const rejected = [
      "",
      "blob:https://alook.ai/abc",
      "data:image/png;base64,AA==",
      "https://evil.example/api/community/channels/ch_1/attachments/att_1",
      "http://[invalid",
      "/api/community/channels/ch_1/attachments/att_1?purpose=external_send",
      "/api/community/channels/ch_1/attachments/att_1?preview=html",
      "/api/community/users/u_1/avatar",
      "/api/community/users/u_1/avatar?v=",
      "/api/community/bots/b_1/avatar",
      "/api/community/servers/s_1/icon",
      "/api/community/memes/builtin/alook-lgtm",
      "/api/community/pages/pg_1/cover",
      "/api/community/invites/tok_1/icon?v=abc",
      "/api/community/invites/tok_1/avatars/u_1?v=1",
      "/api/community/share-image/avatar/u_1",
      "/p/tok_1/assets/0123456789abcdef.png",
    ]
    for (const candidate of rejected) {
      expect(mediaCache.canonicalizeUrl(candidate, ORIGIN), candidate).toBeNull()
    }
  })

  it("validates response status, Cache-Control, safe image MIME, and byte caps", () => {
    expect(mediaCache.validateImageResponse(pngResponse(100), 200)).toBe("image/png")
    expect(
      mediaCache.validateImageResponse(
        new Response(new Uint8Array(10), {
          status: 200,
          headers: { "Content-Type": "image/webp; charset=utf-8" },
        }),
        200,
      ),
    ).toBe("image/webp")
    expect(mediaCache.validateImageResponse(new Response(null, { status: 304 }), 200)).toBeNull()
    expect(mediaCache.validateImageResponse(pngResponse(100, { "Cache-Control": "private, no-store" }), 200)).toBeNull()
    expect(mediaCache.validateImageResponse(pngResponse(100, { "Cache-Control": "private, no-cache" }), 200)).toBeNull()
    expect(mediaCache.validateImageResponse(pngResponse(100, { "Content-Type": "image/svg+xml" }), 200)).toBeNull()
    expect(mediaCache.validateImageResponse(pngResponse(100, { "Content-Type": "video/mp4" }), 200)).toBeNull()
    expect(mediaCache.validateImageResponse(pngResponse(300), 200)).toBeNull()
    expect(mediaCache.validateImageResponse(pngResponse(0, { "Content-Length": "0" }), 200)).toBeNull()
  })

  it("selects distinct desktop and mobile quota profiles from getClientPlatform()", () => {
    vi.spyOn(mode, "getClientPlatform").mockReturnValue("desktop")
    expect(mediaCache.getLimits()).toEqual({
      maxTotalBytes: 150 * 1024 * 1024,
      maxEntries: 2_000,
      maxEntryBytes: 8 * 1024 * 1024,
      maxPoolUrls: 200,
      maxPoolBytes: 32 * 1024 * 1024,
    })

    vi.spyOn(mode, "getClientPlatform").mockReturnValue("mobile")
    expect(mediaCache.getLimits()).toEqual({
      maxTotalBytes: 50 * 1024 * 1024,
      maxEntries: 800,
      maxEntryBytes: 4 * 1024 * 1024,
      maxPoolUrls: 80,
      maxPoolBytes: 12 * 1024 * 1024,
    })
  })

  it(
    "deduplicates concurrent fetches, serves sync peek hits, restores from disk, and canonicalizes signed URLs",
    async () => {
    const fetcher = vi.fn<typeof fetch>(async () => pngResponse(120))
    const urlA = "/media/v1/c/ch_1/a/att_9/thumb/token1.sig1?exp=100"
    const urlB = "/media/v1/c/ch_1/a/att_9/thumb/token2.sig2?exp=200"

    const [first, second] = await Promise.all([
      mediaCache.resolveObjectUrl("acct_1", urlA, { origin: ORIGIN, fetcher }),
      mediaCache.resolveObjectUrl("acct_1", urlB, { origin: ORIGIN, fetcher }),
    ])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(first).toBe(createdUrls[0])
    expect(second).toBe(first)
    expect(mediaCache.peekObjectUrl("acct_1", urlB, ORIGIN)).toBe(first)
    expect(mediaCache.peekObjectUrl("acct_2", urlB, ORIGIN)).toBeNull()
    expect(await mediaCache.getUsageBytes()).toBe(120)

    mediaCache.evictMemoryUrls()
    expect(revokedUrls).toContain(first)
    expect(mediaCache.peekObjectUrl("acct_1", urlA, ORIGIN)).toBeNull()
    expect(await mediaCache.getUsageBytes()).toBe(120)

    const restored = await mediaCache.resolveObjectUrl("acct_1", urlB, { origin: ORIGIN, fetcher })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(restored).toBe(createdUrls[1])
  })

  it("isolates entries per account and preserves disk media cache across clearAllPersistedCaches()", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => pngResponse(90))
    const attUrl = "/api/community/channels/ch_1/attachments/att_1"

    await mediaCache.resolveObjectUrl("acct_a", attUrl, { origin: ORIGIN, fetcher })
    await mediaCache.resolveObjectUrl("acct_b", attUrl, { origin: ORIGIN, fetcher })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(await mediaCache.getUsageBytes()).toBe(180)

    await clearAllPersistedCaches()
    expect(await mediaCache.getUsageBytes()).toBe(180)

    await mediaCache.clearAccount("acct_a")
    expect(mediaCache.peekObjectUrl("acct_a", attUrl, ORIGIN)).toBeNull()
    expect(mediaCache.peekObjectUrl("acct_b", attUrl, ORIGIN)).not.toBeNull()
    expect(await mediaCache.getUsageBytes()).toBe(90)

    const store = new Map<string, string>([[LOCAL_STORAGE_OWNER_KEY, "acct_b"]])
    const fakeLocal = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size },
    }
    const fakeSession = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      key: () => null,
      length: 0,
    }
    vi.stubGlobal("window", { localStorage: fakeLocal, sessionStorage: fakeSession })
    vi.stubGlobal("localStorage", fakeLocal)
    vi.stubGlobal("sessionStorage", fakeSession)
    try {
      bindAccountLocalStorageOwner("acct_c")
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(await mediaCache.getUsageBytes()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("enforces pool LRU eviction with blob-url-lease deferral and disk LRU eviction with 15% hysteresis", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => pngResponse(250))
    let clock = 1_000
    const now = () => clock

    const u1 = await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/1", {
      origin: ORIGIN, fetcher, now, limits: TINY_LIMITS,
    })
    clock += 10
    const releaseLease = mediaCache.retainUrl(u1 ?? undefined)
    const u2 = await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/2", {
      origin: ORIGIN, fetcher, now, limits: TINY_LIMITS,
    })
    clock += 10
    const u3 = await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/3", {
      origin: ORIGIN, fetcher, now, limits: TINY_LIMITS,
    })
    expect(u1 && u2 && u3).toBeTruthy()
    expect(revokedUrls).not.toContain(u1)
    releaseLease()
    expect(revokedUrls).toContain(u1)

    clock += 10
    await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/4", {
      origin: ORIGIN, fetcher, now, limits: TINY_LIMITS,
    })
    clock += 10
    await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/5", {
      origin: ORIGIN, fetcher, now, limits: TINY_LIMITS,
    })
    const remainingBytes = await mediaCache.getUsageBytes()
    expect(remainingBytes).toBeLessThanOrEqual(850)
    expect(remainingBytes).toBeGreaterThan(0)

    const hugeFetcher = vi.fn<typeof fetch>(async () => pngResponse(500))
    const oversized = await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/huge", {
      origin: ORIGIN, fetcher: hugeFetcher, now, limits: TINY_LIMITS,
    })
    expect(oversized).toBeNull()
    expect(await mediaCache.getUsageBytes()).toBe(remainingBytes)
  })

  it("throttles lastAccessedAt write-backs to 60s and honors AbortSignal on usage reads", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => pngResponse(40))
    const url = "/api/community/channels/c/attachments/touch"
    const key = `acct_t:${url}`
    await mediaCache.resolveObjectUrl("acct_t", url, {
      origin: ORIGIN, fetcher, now: () => 10_000, limits: TINY_LIMITS,
    })
    mediaCache.evictMemoryUrls("acct_t")

    await mediaCache.resolveObjectUrl("acct_t", url, {
      origin: ORIGIN, fetcher, now: () => 10_000 + mediaCache.touchThrottleMs - 1, limits: TINY_LIMITS,
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    expect((await readRawEntry(key))?.lastAccessedAt).toBe(10_000)

    mediaCache.evictMemoryUrls("acct_t")
    const updatedAt = 10_000 + mediaCache.touchThrottleMs + 500
    await mediaCache.resolveObjectUrl("acct_t", url, {
      origin: ORIGIN, fetcher, now: () => updatedAt, limits: TINY_LIMITS,
    })
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect((await readRawEntry(key))?.lastAccessedAt).toBe(updatedAt)

    const ac = new AbortController()
    ac.abort()
    await expect(mediaCache.getUsageBytes(ac.signal)).rejects.toThrow(/Cancelled/)
  })

  it(
    "recovers from QuotaExceededError, drops stale in-flight fetches across clearAll, and fails open on IDB errors",
    async () => {
    expect(mediaCache.peekObjectUrl(null, "/api/community/channels/c/attachments/1", ORIGIN)).toBeNull()
    expect(await mediaCache.resolveObjectUrl(null, "/api/community/channels/c/attachments/1")).toBeNull()
    expect(await mediaCache.resolveObjectUrl("acct_1", "/api/community/pages/p1/cover")).toBeNull()

    const brokenFetcher = vi.fn<typeof fetch>(async () => {
      throw new Error("network down")
    })
    expect(
      await mediaCache.resolveObjectUrl("acct_1", "/api/community/channels/c/attachments/fail", {
        origin: ORIGIN, fetcher: brokenFetcher,
      }),
    ).toBeNull()

    let releaseFetch!: (res: Response) => void
    const slowFetcher = vi.fn<typeof fetch>(() => new Promise<Response>((resolve) => {
      releaseFetch = resolve
    }))
    const pending = mediaCache.resolveObjectUrl(
      "acct_race",
      "/api/community/channels/c/attachments/slow",
      { origin: ORIGIN, fetcher: slowFetcher },
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    await mediaCache.clearAll()
    releaseFetch(pngResponse(80))
    expect(await pending).toBeNull()
    expect(await mediaCache.getUsageBytes()).toBe(0)

    const deniedFetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }))
    expect(
      await mediaCache.resolveObjectUrl("acct_race", "/api/community/channels/c/attachments/403", {
        origin: ORIGIN, fetcher: deniedFetcher,
      }),
    ).toBeNull()
    const emptyFetcher = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(0), {
      status: 200,
      headers: { "Content-Type": "image/png" },
    }))
    expect(
      await mediaCache.resolveObjectUrl("acct_race", "/api/community/channels/c/attachments/empty", {
        origin: ORIGIN, fetcher: emptyFetcher,
      }),
    ).toBeNull()

    // QuotaExceededError triggers eviction + single retry
    const proto = IDBDatabase.prototype
    const origTx = proto.transaction
    let quotaCalls = 0
    vi.spyOn(proto, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (args[1] === "readwrite" && quotaCalls === 0) {
        quotaCalls += 1
        throw new DOMException("Quota exceeded", "QuotaExceededError")
      }
      return origTx.apply(this, args)
    })
    const qUrl = "/api/community/channels/c/attachments/q1"
    const recoveredUrl = await mediaCache.resolveObjectUrl("acct_q", qUrl, {
      origin: ORIGIN, fetcher: async () => pngResponse(50), limits: TINY_LIMITS,
    })
    expect(recoveredUrl).toBeTruthy()
    expect(await mediaCache.getUsageBytes()).toBe(50)

    // Persistent QuotaExceededError fails open without crashing caller
    vi.spyOn(proto, "transaction").mockImplementation(function (this: IDBDatabase, ...args) {
      if (args[1] === "readwrite") {
        throw new DOMException("Quota exceeded permanently", "QuotaExceededError")
      }
      return origTx.apply(this, args)
    })
    const q2Url = "/api/community/channels/c/attachments/q2"
    const stillDisplayed = await mediaCache.resolveObjectUrl("acct_q", q2Url, {
      origin: ORIGIN, fetcher: async () => pngResponse(50), limits: TINY_LIMITS,
    })
    expect(stillDisplayed).toBeTruthy()
    vi.restoreAllMocks()

    // Unavailable indexedDB fails open without throwing
    const originalIdb = globalThis.indexedDB
    vi.stubGlobal("indexedDB", undefined)
    try {
      expect(await mediaCache.getUsageBytes()).toBe(0)
      await expect(mediaCache.clearAll()).resolves.toBeUndefined()
      await expect(mediaCache.clearAccount("acct_1")).resolves.toBeUndefined()
      await expect(mediaCache.clearAccount(null)).resolves.toBeUndefined()
    } finally {
      vi.stubGlobal("indexedDB", originalIdb)
    }

    const dbs = await indexedDB.databases()
    expect(dbs.some((db) => db.name === mediaCache.dbName)).toBe(true)
  })

  it(
    "stores ArrayBuffer bytes for WebKit safety, reads IDB-only via readCachedObjectUrl, and warms via force-cache",
    async () => {
    const url = "/api/community/channels/ch_wk/attachments/att_wk"
    const key = `acct_wk:${url}`
    expect(await mediaCache.readCachedObjectUrl(null, url, { origin: ORIGIN })).toBeNull()
    expect(await mediaCache.readCachedObjectUrl("acct_wk", url, { origin: ORIGIN })).toBeNull()
    expect(await mediaCache.warmCache(null, url, { origin: ORIGIN })).toBeNull()

    const fetcher = vi.fn<typeof fetch>(async () => pngResponse(128))
    const warmed = await mediaCache.warmCache("acct_wk", url, { origin: ORIGIN, fetcher })
    expect(warmed).toBe(createdUrls[0])
    expect(fetcher).toHaveBeenCalledWith(url, { credentials: "same-origin", cache: "force-cache" })
    // Calling warmCache again while warm in memory pool hits synchronously with zero extra fetch.
    expect(await mediaCache.warmCache("acct_wk", url, { origin: ORIGIN, fetcher })).toBe(warmed)
    expect(fetcher).toHaveBeenCalledTimes(1)

    const raw = await readRawEntry(key)
    expect(raw?.data).toBeInstanceOf(ArrayBuffer)
    expect(raw?.data?.byteLength).toBe(128)
    expect(raw?.blob).toBeUndefined()

    mediaCache.evictMemoryUrls("acct_wk")
    const [diskA, diskB] = await Promise.all([
      mediaCache.readCachedObjectUrl("acct_wk", url, { origin: ORIGIN }),
      mediaCache.readCachedObjectUrl("acct_wk", url, { origin: ORIGIN }),
    ])
    expect(diskA).toBe(createdUrls[1])
    expect(diskB).toBe(diskA)
    expect(fetcher).toHaveBeenCalledTimes(1)

    // Legacy Blob-backed IDB rows still reconstruct cleanly on read.
    const legacyUrl = "/api/community/channels/ch_wk/attachments/att_legacy"
    const legacyKey = `acct_wk:${legacyUrl}`
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(mediaCache.dbName)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(mediaCache.storeName, "readwrite")
        tx.objectStore(mediaCache.storeName).put({
          key: legacyKey,
          accountId: "acct_wk",
          url: legacyUrl,
          blob: new Blob([new Uint8Array(64).fill(3)], { type: "image/png" }),
          contentType: "image/png",
          size: 64,
          lastAccessedAt: Date.now(),
        })
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
    const legacyRestored = await mediaCache.readCachedObjectUrl("acct_wk", legacyUrl, { origin: ORIGIN })
    expect(legacyRestored).toBe(createdUrls[2])

    // Corrupted IDB row without valid ArrayBuffer or Blob returns null cleanly.
    const corruptUrl = "/api/community/channels/ch_wk/attachments/att_corrupt"
    const db2 = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(mediaCache.dbName)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db2.transaction(mediaCache.storeName, "readwrite")
        tx.objectStore(mediaCache.storeName).put({
          key: `acct_wk:${corruptUrl}`,
          accountId: "acct_wk",
          url: corruptUrl,
          contentType: "image/png",
          size: 0,
          lastAccessedAt: Date.now(),
        })
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
    } finally {
      db2.close()
    }
    expect(await mediaCache.readCachedObjectUrl("acct_wk", corruptUrl, { origin: ORIGIN })).toBeNull()
  })

  it("prevents IDB error bubbling across open, database, transaction, and cursor failures", async () => {
    const prevented: string[] = []
    const makeErrorEvent = (tag: string) => ({
      preventDefault: () => { prevented.push(tag) },
    }) as unknown as Event

    // Trigger db.onversionchange so dbPromise resets, then stub openDb error + recovery.
    const originalIdb = globalThis.indexedDB
    const fakeDb = {
      onerror: null as ((event: Event) => void) | null,
      onclose: null as (() => void) | null,
      onversionchange: null as (() => void) | null,
      close: vi.fn(),
      transaction: vi.fn(),
    }

    // 1. Failing open() calls preventDefault() and fails open to null.
    let mode: "fail-open" | "cursor-error" | "tx-error" | "tx-abort" = "fail-open"
    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          error: new DOMException("Open denied", "UnknownError"),
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        }
        queueMicrotask(() => {
          if (mode === "fail-open") {
            ;(req.onerror as ((e: Event) => void) | null)?.(makeErrorEvent("open"))
          } else {
            ;(req.onsuccess as (() => void) | null)?.()
          }
        })
        return req
      },
    })

    // First force existing cached dbPromise to reset by deleting real DB before stubbing.
    vi.stubGlobal("indexedDB", originalIdb)
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(mediaCache.dbName)
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
      req.onblocked = () => resolve()
    })

    vi.stubGlobal("indexedDB", {
      open: () => {
        const req: Record<string, unknown> = {
          result: fakeDb,
          error: new DOMException("Open denied", "UnknownError"),
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        }
        queueMicrotask(() => {
          if (mode === "fail-open") {
            ;(req.onerror as ((e: Event) => void) | null)?.(makeErrorEvent("open"))
          } else {
            ;(req.onsuccess as (() => void) | null)?.()
          }
        })
        return req
      },
    })
    try {
      expect(await mediaCache.getUsageBytes()).toBe(0)
      expect(prevented).toContain("open")

      // 2. Cursor error, tx.onerror, tx.onabort, and db.onerror all call preventDefault().
      mode = "cursor-error"
      fakeDb.transaction.mockImplementation(() => {
        const tx: Record<string, unknown> = {
          error: new DOMException("Tx failed", "UnknownError"),
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: () => ({
            openCursor: () => {
              const creq: Record<string, unknown> = {
                result: null,
                error: new DOMException("Cursor failed", "UnknownError"),
                onsuccess: null,
                onerror: null,
              }
              queueMicrotask(() => {
                if (mode === "cursor-error") {
                  ;(creq.onerror as ((e: Event) => void) | null)?.(makeErrorEvent("cursor"))
                } else if (mode === "tx-error") {
                  ;(creq.onsuccess as (() => void) | null)?.()
                  ;(tx.onerror as ((e: Event) => void) | null)?.(makeErrorEvent("tx-error"))
                } else if (mode === "tx-abort") {
                  ;(creq.onsuccess as (() => void) | null)?.()
                  ;(tx.onabort as ((e: Event) => void) | null)?.(makeErrorEvent("tx-abort"))
                }
              })
              return creq
            },
          }),
        }
        return tx
      })

      expect(await mediaCache.getUsageBytes()).toBe(0)
      fakeDb.onerror?.(makeErrorEvent("db"))
      mode = "tx-error"
      expect(await mediaCache.getUsageBytes()).toBe(0)
      mode = "tx-abort"
      expect(await mediaCache.getUsageBytes()).toBe(0)
      fakeDb.onversionchange?.()

      expect(prevented).toEqual(expect.arrayContaining(["open", "cursor", "db", "tx-error", "tx-abort"]))
      expect(fakeDb.close).toHaveBeenCalled()
    } finally {
      vi.stubGlobal("indexedDB", originalIdb)
    }
  })

  it(
    "isolates theme-assets under reserved public scope with credentials omit, category usage, and independent clear",
    async () => {
      const themeUrl = "/api/public/theme-packs/assets/tokyo-lab/0123456789abcdef.webp"
      const mediaUrl = "/api/community/channels/ch_1/attachments/att_media_1"
      expect(mediaCache.canonicalizeUrl(themeUrl, ORIGIN)).toBe(themeUrl)
      expect(
        mediaCache.canonicalizeUrl("/api/public/theme-packs/assets/tokyo-lab/0123456789abcdef.svg", ORIGIN),
      ).toBeNull()
      expect(
        await mediaCache.resolveThemeAssetUrl(
          "/api/public/theme-packs/assets/tokyo-lab/0123456789abcdef.svg",
          { origin: ORIGIN },
        ),
      ).toBeNull()

      const themeBytes = new Uint8Array(300).fill(9)
      const mediaBytes = new Uint8Array(500).fill(4)
      const themeFetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.credentials).toBe("omit")
        return new Response(themeBytes, {
          status: 200,
          headers: { "Content-Type": "image/webp", "Content-Length": String(themeBytes.byteLength) },
        })
      })
      const mediaFetcher = vi.fn(async () => new Response(mediaBytes, {
        status: 200,
        headers: { "Content-Type": "image/png", "Content-Length": String(mediaBytes.byteLength) },
      }))

      const themeBlob = await mediaCache.resolveThemeAssetUrl(themeUrl, {
        origin: ORIGIN,
        fetcher: themeFetcher as unknown as typeof fetch,
      })
      expect(themeBlob).toMatch(/^blob:/)
      expect(mediaCache.peekThemeAssetUrl(themeUrl, ORIGIN)).toBe(themeBlob)
      // Second resolve hits warm pool with zero network calls
      expect(
        await mediaCache.resolveThemeAssetUrl(themeUrl, {
          origin: ORIGIN,
          fetcher: themeFetcher as unknown as typeof fetch,
        }),
      ).toBe(themeBlob)
      expect(themeFetcher).toHaveBeenCalledTimes(1)

      const mediaBlob = await mediaCache.resolveObjectUrl("acct_user_1", mediaUrl, {
        origin: ORIGIN,
        fetcher: mediaFetcher as unknown as typeof fetch,
      })
      expect(mediaBlob).toMatch(/^blob:/)

      // Category-filtered usage prevents double counting
      expect(await mediaCache.getUsageBytes(undefined, { category: "media" })).toBe(500)
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(300)
      expect(await mediaCache.getUsageBytes()).toBe(800)

      // Account retirement clears account media but preserves shared theme-assets
      await mediaCache.clearAccount("acct_user_1")
      expect(await mediaCache.getUsageBytes(undefined, { category: "media" })).toBe(0)
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(300)
      expect(mediaCache.peekThemeAssetUrl(themeUrl, ORIGIN)).toBe(themeBlob)

      // Re-seed media and verify clearCategory("media") leaves theme-assets intact
      await mediaCache.resolveObjectUrl("acct_user_2", mediaUrl, {
        origin: ORIGIN,
        fetcher: mediaFetcher as unknown as typeof fetch,
      })
      await mediaCache.clearCategory("media")
      expect(await mediaCache.getUsageBytes(undefined, { category: "media" })).toBe(0)
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(300)
      expect(mediaCache.peekThemeAssetUrl(themeUrl, ORIGIN)).toBe(themeBlob)

      // clearAccount on reserved scope is a no-op; clearCategory("theme-assets") clears theme assets only
      await mediaCache.resolveObjectUrl("acct_user_2", mediaUrl, {
        origin: ORIGIN,
        fetcher: mediaFetcher as unknown as typeof fetch,
      })
      await mediaCache.clearAccount("__theme-assets__")
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(300)

      await mediaCache.clearCategory("theme-assets")
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(0)
      expect(mediaCache.peekThemeAssetUrl(themeUrl, ORIGIN)).toBeNull()
      expect(await mediaCache.getUsageBytes(undefined, { category: "media" })).toBe(500)

      // Legacy v1 rows without an explicit `category` field classify cleanly via URL
      const req = indexedDB.open(mediaCache.dbName)
      await new Promise<void>((resolve, reject) => {
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction(mediaCache.storeName, "readwrite")
          tx.objectStore(mediaCache.storeName).put({
            key: `__theme-assets__:${themeUrl}`,
            accountId: "__theme-assets__",
            url: themeUrl,
            data: themeBytes.buffer.slice(0),
            contentType: "image/webp",
            size: themeBytes.byteLength,
            lastAccessedAt: Date.now(),
          })
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => reject(tx.error)
        }
        req.onerror = () => reject(req.error)
      })
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(300)

      // clearCategory("media") cancels in-flight media fetches and reads without touching theme-assets
      let resolvePendingFetch: ((res: Response) => void) | undefined
      const pendingMediaFetch = mediaCache.warmCache(
        "acct_pending",
        "/api/community/channels/ch_1/attachments/att_pending",
        {
          origin: ORIGIN,
          fetcher: (() => new Promise<Response>((resolve) => { resolvePendingFetch = resolve })) as typeof fetch,
        },
      )
      const pendingRead = mediaCache.readCachedObjectUrl(
        "acct_user_2",
        "/api/community/channels/ch_1/attachments/att_media_1",
        { origin: ORIGIN },
      )
      await mediaCache.clearCategory("media")
      resolvePendingFetch?.(new Response(mediaBytes, {
        status: 200,
        headers: { "Content-Type": "image/png", "Content-Length": String(mediaBytes.byteLength) },
      }))
      expect(await pendingMediaFetch).toBeNull()
      await pendingRead
      expect(await mediaCache.getUsageBytes(undefined, { category: "theme-assets" })).toBe(300)
    },
  )
})
