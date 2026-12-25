import "fake-indexeddb/auto"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { get, keys, set } from "idb-keyval"
import * as storage from "@/lib/query-cache-store"
import { clearAllPersistedCaches, clearPersistedCache, createIdbPersister, getPersistedCacheSizeBytes } from "@/lib/query-persister"
import { MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES } from "@alook/shared/constants/community"
import {
  captureVideoPreviewOwner,
  isVideoPreviewCacheKey,
  readVideoMemoryDimensions,
  readVideoPreview,
  saveVideoPreview,
  warmVideoMemoryDimensions,
  writeVideoMemoryDimensions,
} from "./video-preview-cache"

let account: string
let channel: string
let url: string
const poster = () => new Blob([new Uint8Array([255, 216, 255, 224, 1, 2, 3, 4])], { type: "image/jpeg" })
async function qualified(id = account, source = url) {
  const persister = createIdbPersister(id)
  expect(await persister.isCurrent()).toBe(true)
  await persister.rememberAccountIdentity({ id, email: `${id}@example.test` }, () => {})
  const owner = await captureVideoPreviewOwner(id, source)
  if (!owner) throw new Error("Original account persister did not qualify the preview owner")
  return { persister, owner }
}
beforeEach(async () => {
  account = `video-${crypto.randomUUID()}`
  channel = crypto.randomUUID()
  url = `/api/community/channels/${channel}/attachments/clip`
  await clearAllPersistedCaches()
})
afterEach(() => { vi.restoreAllMocks() })

describe("derived video preview persistence", () => {
  it("commits dimensions and JPEG bytes then restores through a fresh qualified owner", async () => {
    const first = await qualified()
    const image = poster()
    expect(await saveVideoPreview(first.owner, url, { width: 640, height: 360, poster: image })).toBe(true)
    first.persister.stopPersisting()
    const second = await qualified()
    const restored = await readVideoPreview(second.owner, url)
    expect(restored).toMatchObject({ width: 640, height: 360 })
    expect(restored?.poster).toBeInstanceOf(Blob)
    expect(await restored?.poster?.arrayBuffer()).toEqual(await image.arrayBuffer())
    const bytes = await getPersistedCacheSizeBytes()
    expect(bytes).toBeGreaterThan(image.size)
    expect(bytes).toBeLessThan(image.size + 2048)
    expect(JSON.stringify(await get((await keys(storage.cacheStore)).find(key => isVideoPreviewCacheKey(key))!, storage.cacheStore))).not.toContain("blob:")
  })

  it("isolates URLs and accounts and clears only the retired account", async () => {
    const a = await qualified()
    expect(await saveVideoPreview(a.owner, url, { width: 640, height: 360, poster: poster() })).toBe(true)
    expect(await readVideoPreview(a.owner, url + "-different")).toBeNull()
    const other = `other-${crypto.randomUUID()}`
    const b = await qualified(other)
    expect(await readVideoPreview(a.owner, url)).toBeNull()
    expect(await readVideoPreview(b.owner, url)).toBeNull()
    expect(await saveVideoPreview(b.owner, url, { width: 320, height: 240 })).toBe(true)
    await clearPersistedCache(account)
    expect((await keys(storage.cacheStore)).filter(key => isVideoPreviewCacheKey(key, account))).toHaveLength(0)
    expect(await readVideoPreview(b.owner, url)).toMatchObject({ width: 320, height: 240 })
    expect(await saveVideoPreview(a.owner, url, { width: 100, height: 100 })).toBe(false)
  })

  it("retires one channel's disk rows and rejects its late frame without retiring another channel", async () => {
    const { owner, persister } = await qualified()
    const otherUrl = `/api/community/channels/${crypto.randomUUID()}/attachments/other`
    const other = await captureVideoPreviewOwner(account, otherUrl)
    if (!other) throw new Error("Other channel owner missing")
    await saveVideoPreview(owner, url, { width: 640, height: 360, poster: poster() })
    await saveVideoPreview(other, otherUrl, { width: 200, height: 100 })
    await persister.retireChannels([channel], true)
    expect(await readVideoPreview(owner, url)).toBeNull()
    expect(await saveVideoPreview(owner, url, { width: 640, height: 360, poster: poster() })).toBe(false)
    expect(await captureVideoPreviewOwner(account, url)).toBeNull()
    expect(await readVideoPreview(other, otherUrl)).toMatchObject({ width: 200, height: 100 })
    expect((await keys(storage.cacheStore)).filter(key => isVideoPreviewCacheKey(key, account))).toHaveLength(1)
  })

  it("clears all previews and fences a captured writer across a fresh device owner", async () => {
    const first = await qualified()
    await saveVideoPreview(first.owner, url, { width: 640, height: 360, poster: poster() })
    await clearAllPersistedCaches()
    expect(await saveVideoPreview(first.owner, url, { width: 640, height: 360, poster: poster() })).toBe(false)
    const fresh = await qualified()
    expect(fresh.owner.device).not.toBe(first.owner.device)
    expect(await readVideoPreview(fresh.owner, url)).toBeNull()
    expect((await keys(storage.cacheStore)).filter(key => isVideoPreviewCacheKey(key))).toHaveLength(0)
    expect(await getPersistedCacheSizeBytes()).toBe(0)
  })

  it("rejects corrupt dimensions and oversized or non-JPEG pixels without replacing a good record", async () => {
    const { owner } = await qualified()
    await saveVideoPreview(owner, url, { width: 640, height: 360, poster: poster() })
    expect(await saveVideoPreview(owner, url, { width: -1, height: 100 })).toBe(false)
    expect(await saveVideoPreview(owner, url, { width: 640, height: 360, poster: new Blob([new Uint8Array(MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + 1)], { type: "image/jpeg" }) })).toBe(false)
    expect(await saveVideoPreview(owner, url, { width: 640, height: 360, poster: new Blob(["bad"], { type: "text/html" }) })).toBe(false)
    expect(await readVideoPreview(owner, url)).toMatchObject({ width: 640, height: 360 })
    const key = (await keys(storage.cacheStore)).find(key => isVideoPreviewCacheKey(key, account))!
    const row = await get<Record<string, unknown>>(key, storage.cacheStore)
    await set(key, { ...row, width: -1 }, storage.cacheStore)
    expect(await readVideoPreview(owner, url)).toBeNull()
    expect(await get(key, storage.cacheStore)).toBeUndefined()
  })

  it("uses a readonly transaction for normal preview reads", async () => {
    const { owner } = await qualified()
    expect(await saveVideoPreview(owner, url, { width: 640, height: 360, poster: poster() })).toBe(true)
    const txSpy = vi.spyOn(storage, "cacheTransaction")
    const restored = await readVideoPreview(owner, url)
    expect(restored).toMatchObject({ width: 640, height: 360 })
    expect(txSpy).toHaveBeenCalledWith("readonly", expect.any(Function))
    expect(txSpy).toHaveBeenCalledTimes(1)
  })

  it("bounds all derived previews at 256 entries and keeps the newest committed entry", async () => {
    const { owner } = await qualified()
    for (let index = 0; index < 260; index++) {
      expect(await saveVideoPreview(owner, `${url}${index}`, { width: 640, height: 360 })).toBe(true)
    }
    expect((await keys(storage.cacheStore)).filter(key => isVideoPreviewCacheKey(key))).toHaveLength(256)
    expect(await readVideoPreview(owner, `${url}259`)).toMatchObject({ width: 640, height: 360 })
  })

  it("falls back when storage is unavailable or the source has no canonical private scope", async () => {
    const { owner } = await qualified()
    expect(await captureVideoPreviewOwner(account, "/public-demo.mp4")).toBeNull()
    expect(await captureVideoPreviewOwner("different-account", url)).toBeNull()
    vi.spyOn(storage, "cacheTransaction").mockRejectedValue(new DOMException("Storage blocked", "SecurityError"))
    expect(await captureVideoPreviewOwner(account, url)).toBeNull()
    expect(await readVideoPreview(owner, url)).toBeNull()
    expect(await saveVideoPreview(owner, url, { width: 640, height: 360 })).toBe(false)
    expect(await warmVideoMemoryDimensions({}, account)).toBe(0)
  })

  it("warms only owner-verified dimensions for the claimed account in LRU order without creating poster ObjectURLs", async () => {
    const createObjectUrl = vi.fn(() => "blob:should-not-be-created")
    const OriginalURL = URL
    vi.stubGlobal("URL", class extends OriginalURL {
      static createObjectURL = createObjectUrl
    })

    const { owner, persister } = await qualified()
    const urlOld = `/api/community/channels/${channel}/attachments/old`
    const urlMid = `/api/community/channels/${channel}/attachments/mid`
    const urlNew = `/api/community/channels/${channel}/attachments/new`
    const otherChannel = crypto.randomUUID()
    const urlDeleted = `/api/community/channels/${otherChannel}/attachments/deleted`
    const deletedOwner = await captureVideoPreviewOwner(account, urlDeleted)
    expect(deletedOwner).not.toBeNull()

    const now = vi.spyOn(Date, "now")
    now.mockReturnValue(1_000)
    expect(await saveVideoPreview(owner, urlOld, { width: 1280, height: 720, poster: poster() })).toBe(true)
    now.mockReturnValue(3_000)
    expect(await saveVideoPreview(owner, urlNew, { width: 720, height: 1280, poster: poster() })).toBe(true)
    now.mockReturnValue(2_000)
    expect(await saveVideoPreview(owner, urlMid, { width: 800, height: 600 })).toBe(true)
    expect(await saveVideoPreview(deletedOwner!, urlDeleted, { width: 640, height: 360 })).toBe(true)

    const mismatchKey = (suffix: string) => `alook:video-preview:v1:${encodeURIComponent(account)}:${encodeURIComponent(`/api/community/channels/${channel}/attachments/${suffix}`)}`
    const baseRow = await get<Record<string, unknown>>(
      (await keys(storage.cacheStore)).find(key => typeof key === "string" && key.endsWith(encodeURIComponent(urlOld)))!,
      storage.cacheStore,
    )
    const baseOwner = baseRow!.owner as Record<string, unknown>
    await set(mismatchKey("bad-device"), { ...baseRow, url: `/api/community/channels/${channel}/attachments/bad-device`, owner: { ...baseOwner, device: crypto.randomUUID() } }, storage.cacheStore)
    await set(mismatchKey("bad-account"), { ...baseRow, url: `/api/community/channels/${channel}/attachments/bad-account`, owner: { ...baseOwner, account: crypto.randomUUID() } }, storage.cacheStore)
    await set(mismatchKey("bad-scope"), { ...baseRow, url: `/api/community/channels/${channel}/attachments/bad-scope`, owner: { ...baseOwner, scope: crypto.randomUUID() } }, storage.cacheStore)
    await set(mismatchKey("bad-epoch"), { ...baseRow, url: `/api/community/channels/${channel}/attachments/bad-epoch`, owner: { ...baseOwner, channelEpoch: crypto.randomUUID() } }, storage.cacheStore)
    await set(mismatchKey("bad-version"), { ...baseRow, url: `/api/community/channels/${channel}/attachments/bad-version`, owner: { ...baseOwner, version: 99999 } }, storage.cacheStore)

    await persister.retireChannels([otherChannel], true)

    const scope = {}
    expect(await warmVideoMemoryDimensions(scope, account)).toBe(3)
    expect(createObjectUrl).not.toHaveBeenCalled()
    expect(readVideoMemoryDimensions(scope, urlOld)).toEqual({ width: 1280, height: 720 })
    expect(readVideoMemoryDimensions(scope, urlMid)).toEqual({ width: 800, height: 600 })
    expect(readVideoMemoryDimensions(scope, urlNew)).toEqual({ width: 720, height: 1280 })
    expect(readVideoMemoryDimensions(scope, urlDeleted)).toBeNull()
    expect(readVideoMemoryDimensions(scope, `/api/community/channels/${channel}/attachments/bad-device`)).toBeNull()
    expect(readVideoMemoryDimensions(scope, `/api/community/channels/${channel}/attachments/bad-account`)).toBeNull()
    expect(readVideoMemoryDimensions(scope, `/api/community/channels/${channel}/attachments/bad-scope`)).toBeNull()
    expect(readVideoMemoryDimensions(scope, `/api/community/channels/${channel}/attachments/bad-epoch`)).toBeNull()
    expect(readVideoMemoryDimensions(scope, `/api/community/channels/${channel}/attachments/bad-version`)).toBeNull()

    const lruScope = {}
    expect(await warmVideoMemoryDimensions(lruScope, account)).toBe(3)
    for (let index = 0; index < 254; index++) {
      writeVideoMemoryDimensions(lruScope, `/api/community/channels/${channel}/attachments/fill-${index}`, { width: 320, height: 240 })
    }
    expect(readVideoMemoryDimensions(lruScope, urlOld)).toBeNull()
    expect(readVideoMemoryDimensions(lruScope, urlMid)).toEqual({ width: 800, height: 600 })
    expect(readVideoMemoryDimensions(lruScope, urlNew)).toEqual({ width: 720, height: 1280 })

    const retiredScope = {}
    expect(await warmVideoMemoryDimensions(retiredScope, account, { isCurrent: () => false })).toBe(0)
    expect(readVideoMemoryDimensions(retiredScope, urlOld)).toBeNull()

    const wrongClaimScope = {}
    expect(await warmVideoMemoryDimensions(wrongClaimScope, `other-${crypto.randomUUID()}`)).toBe(0)
    persister.stopPersisting()
  })

  it("enforces 12 MiB byte-budget LRU eviction below MAX_ENTRIES and skips unchanged writes", async () => {
    const { owner, persister } = await qualified()
    const bigPoster = () => new Blob([new Uint8Array(240 * 1024)], { type: "image/jpeg" })
    const now = vi.spyOn(Date, "now")
    const urls: string[] = []
    for (let i = 0; i < 60; i++) {
      const nextUrl = `/api/community/channels/${channel}/attachments/big-${i}`
      urls.push(nextUrl)
      now.mockReturnValue(1_000 + i)
      expect(await saveVideoPreview(owner, nextUrl, { width: 1280, height: 720, poster: bigPoster() })).toBe(true)
    }
    // 60 * 240 KiB = ~14.4 MiB > 12 MiB cap, so oldest entries must be evicted while newest remain
    expect(await readVideoPreview(owner, urls[0]!)).toBeNull()
    expect(await readVideoPreview(owner, urls[59]!)).toMatchObject({ width: 1280, height: 720 })

    // Unchanged metadata-only save must not overwrite savedAt or drop existing poster
    const newestUrl = urls[59]!
    now.mockReturnValue(999_999)
    expect(await saveVideoPreview(owner, newestUrl, { width: 1280, height: 720 })).toBe(true)
    const after = await readVideoPreview(owner, newestUrl)
    expect(after?.poster).toBeInstanceOf(Blob)
    const stored = await get<{ savedAt: number }>(
      (await keys(storage.cacheStore)).find(k => typeof k === "string" && k.endsWith(encodeURIComponent(newestUrl)))!,
      storage.cacheStore,
    )
    expect(stored?.savedAt).toBe(1_059)
    persister.stopPersisting()
  })

  it("keys IDB preview and memory dimensions by canonical attachment URL across /media/v1/* bucket rollovers", async () => {
    const { owner, persister } = await qualified()
    const bucketA = `/media/v1/c/${channel}/a/vid-rollover/file/eyJlIjoxMDAwfQ.sigA`
    const bucketB = `/media/v1/c/${channel}/a/vid-rollover/file/eyJlIjoyMDAwfQ.sigB`
    const canonical = `/api/community/channels/${channel}/attachments/vid-rollover`

    const edgeOwner = await captureVideoPreviewOwner(account, bucketA)
    expect(edgeOwner).not.toBeNull()
    expect(await saveVideoPreview(edgeOwner!, bucketA, { width: 1920, height: 1080, poster: poster() })).toBe(true)

    // Reading via a rotated bucket URL or canonical URL hits the exact same IDB entry
    expect(await readVideoPreview(owner, bucketB)).toMatchObject({ width: 1920, height: 1080 })
    expect(await readVideoPreview(owner, canonical)).toMatchObject({ width: 1920, height: 1080 })

    const scope = {}
    writeVideoMemoryDimensions(scope, bucketA, { width: 1920, height: 1080 })
    expect(readVideoMemoryDimensions(scope, bucketB)).toEqual({ width: 1920, height: 1080 })
    expect(readVideoMemoryDimensions(scope, canonical)).toEqual({ width: 1920, height: 1080 })
    persister.stopPersisting()
  })
})
