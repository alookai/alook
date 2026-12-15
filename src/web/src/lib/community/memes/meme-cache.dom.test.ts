import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearMemeCache,
  createOptimisticMemePreviewUrl,
  getCachedMemeBlob,
  getMemeObjectUrlPoolSizeForTest,
  peekMemeObjectUrl,
  putCachedMemeBlob,
  recordSessionCollectedMemeId,
  resolveMemeObjectUrl,
  sessionCollectedMemeIdsStore,
} from "./meme-cache"
import { MEME_CACHE_MAX_ENTRIES, MEME_CACHE_NAME } from "./types"

function createMemoryCacheStorage() {
  const buckets = new Map<string, Map<string, Response>>()
  const getBucket = (name: string) => {
    let bucket = buckets.get(name)
    if (!bucket) {
      bucket = new Map()
      buckets.set(name, bucket)
    }
    return bucket
  }
  const storage = {
    open: vi.fn(async (name: string) => {
      const bucket = getBucket(name)
      return {
        match: vi.fn(async (req: string | Request) => {
          const key = typeof req === "string" ? req : req.url
          return bucket.get(key)?.clone()
        }),
        put: vi.fn(async (req: string | Request, res: Response) => {
          const key = typeof req === "string" ? req : req.url
          bucket.set(key, res.clone())
        }),
        keys: vi.fn(async () => [...bucket.keys()].map((url) => ({ url }) as Request)),
        delete: vi.fn(async (req: string | Request) => {
          const key = typeof req === "string" ? req : req.url
          return bucket.delete(key)
        }),
      }
    }),
    delete: vi.fn(async (name: string) => buckets.delete(name)),
  }
  return { storage, buckets }
}

let blobSeq = 0
const revoked: string[] = []

beforeEach(async () => {
  blobSeq = 0
  revoked.length = 0
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:meme-${++blobSeq}`)
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => { revoked.push(url) })
  await clearMemeCache()
})

afterEach(async () => {
  await clearMemeCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("meme-cache", () => {
  it("fetches once, caches in CacheStorage, and returns synchronous memory hits afterward", async () => {
    const { storage, buckets } = createMemoryCacheStorage()
    vi.stubGlobal("caches", storage)
    const fetchMock = vi.fn(async () => new Response("webp-bytes", { status: 200, headers: { "Content-Type": "image/webp" } }))
    vi.stubGlobal("fetch", fetchMock)

    const url = "https://alook.test/api/community/attachments/att_1"
    expect(peekMemeObjectUrl(url)).toBeNull()

    const first = await resolveMemeObjectUrl(url)
    expect(first).toBe("blob:meme-1")
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(peekMemeObjectUrl(url)).toBe("blob:meme-1")
    expect(buckets.get(MEME_CACHE_NAME)?.size).toBe(1)

    const second = await resolveMemeObjectUrl(url)
    expect(second).toBe("blob:meme-1")
    expect(fetchMock).toHaveBeenCalledOnce()

    const optimistic = await createOptimisticMemePreviewUrl(url)
    expect(optimistic).toBe("blob:meme-2")
    expect(optimistic).not.toBe(first)
  })

  it("evicts oldest entries past 120 in CacheStorage LRU", async () => {
    const { storage, buckets } = createMemoryCacheStorage()
    vi.stubGlobal("caches", storage)

    const blob = new Blob(["ok"], { type: "image/webp" })
    for (let i = 0; i < MEME_CACHE_MAX_ENTRIES + 5; i += 1) {
      await putCachedMemeBlob(`https://alook.test/memes/${i}.webp`, blob)
    }

    const bucket = buckets.get(MEME_CACHE_NAME)!
    expect(bucket.size).toBe(MEME_CACHE_MAX_ENTRIES)
    expect(bucket.has("https://alook.test/memes/0.webp")).toBe(false)
    expect(bucket.has(`https://alook.test/memes/${MEME_CACHE_MAX_ENTRIES + 4}.webp`)).toBe(true)
  })

  it("degrades safely when CacheStorage is unavailable", async () => {
    vi.stubGlobal("caches", undefined)
    const fetchMock = vi.fn(async () => new Response("img", { status: 200, headers: { "Content-Type": "image/webp" } }))
    vi.stubGlobal("fetch", fetchMock)

    const url = "https://alook.test/api/community/attachments/att_nocache"
    expect(await getCachedMemeBlob(url)).toBeNull()
    expect(await resolveMemeObjectUrl(url)).toBe("blob:meme-1")
    expect(await createOptimisticMemePreviewUrl(url)).toBe(url)
  })

  it("revokes object URLs and clears CacheStorage + session saved IDs on clearMemeCache", async () => {
    const { storage, buckets } = createMemoryCacheStorage()
    vi.stubGlobal("caches", storage)
    await putCachedMemeBlob("https://alook.test/memes/a.webp", new Blob(["a"], { type: "image/webp" }))
    const resolved = await resolveMemeObjectUrl("https://alook.test/memes/a.webp")
    recordSessionCollectedMemeId("att_saved_1")

    expect(getMemeObjectUrlPoolSizeForTest()).toBe(1)
    expect(sessionCollectedMemeIdsStore.state.has("att_saved_1")).toBe(true)

    await clearMemeCache()

    expect(getMemeObjectUrlPoolSizeForTest()).toBe(0)
    expect(revoked).toContain(resolved)
    expect(buckets.has(MEME_CACHE_NAME)).toBe(false)
    expect(sessionCollectedMemeIdsStore.state.size).toBe(0)
  })
})
