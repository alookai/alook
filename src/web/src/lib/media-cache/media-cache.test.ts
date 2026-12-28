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

async function readRawEntry(key: string): Promise<{ lastAccessedAt: number } | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(mediaCache.dbName)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction(mediaCache.storeName, "readonly").objectStore(mediaCache.storeName).get(key)
      req.onsuccess = () => resolve(req.result as { lastAccessedAt: number } | undefined)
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
})
