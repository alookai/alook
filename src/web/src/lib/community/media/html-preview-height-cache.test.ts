import "fake-indexeddb/auto"
import { QueryClient } from "@tanstack/react-query"
import { keys, set } from "idb-keyval"
import { afterEach, describe, expect, it, vi } from "vitest"
import { notifyAccountStorageReset } from "@/lib/account-storage-reset"
import {
  clearAllPersistedCaches,
  clearPersistedCache,
  createIdbPersister,
  getPersistedCacheSizeBytes,
} from "@/lib/query-persister"
import { channelFenceKey } from "@/lib/persisted-account-identity"
import * as storage from "@/lib/query-cache-store"
import {
  captureHtmlPreviewHeightOwner,
  clearHtmlPreviewHeightChannels,
  htmlPreviewHeightSizeBytes,
  invalidateHtmlPreviewHeightMemoryCache,
  isHtmlPreviewHeightCacheKey,
  readHtmlPreviewHeight,
  readHtmlPreviewMemoryHeight,
  saveHtmlPreviewHeight,
  warmHtmlPreviewMemoryHeights,
  writeHtmlPreviewMemoryHeight,
} from "./html-preview-height-cache"

async function qualifyAccount(accountId: string, url: string) {
  const persister = createIdbPersister(accountId)
  expect(await persister.isCurrent()).toBe(true)
  await persister.rememberAccountIdentity({ id: accountId, email: `${accountId}@example.test` }, () => {})
  const owner = await captureHtmlPreviewHeightOwner(accountId, url)
  if (!owner) throw new Error(`Failed to qualify HTML preview height owner for ${accountId}`)
  return { persister, owner }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await clearAllPersistedCaches()
})

describe("html-preview-height-cache", () => {
  it("persists clamped heights with qualified owner claims, blocks non-channel URLs from IDB, and clears memory on storage reset", async () => {
    const client = new QueryClient()
    expect(writeHtmlPreviewMemoryHeight(client, "att-1", 512.3)).toBe(513)
    expect(readHtmlPreviewMemoryHeight(client, "att-1")).toBe(513)

    // registerAccountStorageResetListener clears in-memory heights even on direct storage reset notifications
    notifyAccountStorageReset()
    expect(readHtmlPreviewMemoryHeight(client, "att-1")).toBeUndefined()
    expect(writeHtmlPreviewMemoryHeight(client, "att-1", 512.3)).toBe(513)

    const url = "/api/community/channels/ch-1/attachments/att-1"
    // Missing account claim fails closed before any IDB write
    expect(await captureHtmlPreviewHeightOwner(null, url)).toBeNull()
    expect(await captureHtmlPreviewHeightOwner("viewer", url)).toBeNull()

    const viewer = await qualifyAccount("viewer", url)
    // Non-channel / static fixture URLs must stay memory-only and never write empty `::` keys to IDB
    expect(await captureHtmlPreviewHeightOwner("viewer", "/preview/demo.html")).toBeNull()
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", "/preview/demo.html", 400)).toBe(false)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", "/api/community/channels/ch-other/attachments/att-1", 400)).toBe(false)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, Number.NaN)).toBe(false)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, 0)).toBe(false)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, 512.3)).toBe(true)

    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", url)).toBe(513)
    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", "/preview/demo.html")).toBeNull()
    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", "/api/community/channels/ch-other/attachments/att-1")).toBeNull()
    expect(htmlPreviewHeightSizeBytes({ version: 1, height: 513, savedAt: 1 })).toBeGreaterThan(0)
    expect(htmlPreviewHeightSizeBytes(null)).toBe(0)
    expect(await getPersistedCacheSizeBytes()).toBeGreaterThan(0)
    expect((await keys(storage.cacheStore)).filter((key) => isHtmlPreviewHeightCacheKey(key) && String(key).includes("::"))).toHaveLength(0)

    await storage.cacheTransaction("readwrite", (store) => clearHtmlPreviewHeightChannels(store, "viewer", ["ch-1"]))
    expect(readHtmlPreviewMemoryHeight(client, "att-1")).toBeUndefined()
    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", url)).toBeNull()
    expect(isHtmlPreviewHeightCacheKey("alook:html-preview-height:v1:viewer:ch-1:att-1", "viewer")).toBe(true)
    expect(isHtmlPreviewHeightCacheKey("alook:html-preview-height:v1:viewer:ch-1:att-1", "other")).toBe(false)
    viewer.persister.stopPersisting()
  })

  it("blocks post-logout, post-cache-clear, and post-channel-retire reads and writes without resurrection", async () => {
    const urlA = "/api/community/channels/ch-1/attachments/att-a"
    const urlB = "/api/community/channels/ch-2/attachments/att-b"
    const a = await qualifyAccount("account-a", urlA)
    expect(await saveHtmlPreviewHeight(a.owner, "att-a", urlA, 420)).toBe(true)

    // Non-deleted channel retirement rotates fence epoch -> stale owner cannot read or resurrect
    await a.persister.retireChannels(["ch-1"], false)
    expect(await readHtmlPreviewHeight(a.owner, "att-a", urlA)).toBeNull()
    expect(await saveHtmlPreviewHeight(a.owner, "att-a", urlA, 460)).toBe(false)
    expect((await keys(storage.cacheStore)).filter((key) => isHtmlPreviewHeightCacheKey(key, "account-a"))).toHaveLength(0)

    // Re-capturing owner after non-deleted retirement succeeds; deleted retirement blocks capture
    const refreshed = await captureHtmlPreviewHeightOwner("account-a", urlA)
    expect(refreshed).not.toBeNull()
    expect(refreshed!.channelEpoch).toBeTruthy()
    expect(await saveHtmlPreviewHeight(refreshed!, "att-a", urlA, 500)).toBe(true)
    expect(await readHtmlPreviewHeight(refreshed!, "att-a", urlA)).toBe(500)

    await a.persister.retireChannels(["ch-1"], true)
    expect(await captureHtmlPreviewHeightOwner("account-a", urlA)).toBeNull()
    expect(await readHtmlPreviewHeight(refreshed!, "att-a", urlA)).toBeNull()
    expect(await saveHtmlPreviewHeight(refreshed!, "att-a", urlA, 520)).toBe(false)

    // Switch to account-b and clear account-a -> account-b stays intact, account-a stale owner cannot resurrect
    const b = await qualifyAccount("account-b", urlB)
    expect(await saveHtmlPreviewHeight(b.owner, "att-b", urlB, 610)).toBe(true)
    await clearPersistedCache("account-a")
    expect(await saveHtmlPreviewHeight(refreshed!, "att-a", urlA, 530)).toBe(false)
    expect(await readHtmlPreviewHeight(b.owner, "att-b", urlB)).toBe(610)

    // clearAllPersistedCaches rotates device epoch -> account-b stale owner cannot read or write
    await clearAllPersistedCaches()
    expect(await readHtmlPreviewHeight(b.owner, "att-b", urlB)).toBeNull()
    expect(await saveHtmlPreviewHeight(b.owner, "att-b", urlB, 640)).toBe(false)
    a.persister.stopPersisting()
    b.persister.stopPersisting()
  })

  it("warms only the target account with a valid claim, skips fenced/corrupt/mismatched entries, and preserves LRU order", async () => {
    const otherUrl = "/api/community/channels/ch-ok/attachments/att-other"
    const other = await qualifyAccount("other", otherUrl)
    expect(await saveHtmlPreviewHeight(other.owner, "att-other", otherUrl, 700)).toBe(true)
    other.persister.stopPersisting()

    const neighborUrl = "/api/community/channels/ch-ok/attachments/att-prefix-neighbor"
    const neighbor = await qualifyAccount("viewer-2", neighborUrl)
    expect(await saveHtmlPreviewHeight(neighbor.owner, "att-prefix-neighbor", neighborUrl, 600)).toBe(true)
    neighbor.persister.stopPersisting()

    const viewer = await qualifyAccount("viewer", "/api/community/channels/ch-ok/attachments/att-old")
    const deletedOwner = await captureHtmlPreviewHeightOwner("viewer", "/api/community/channels/ch-deleted/attachments/att-deleted")
    const retiredOwner = await captureHtmlPreviewHeightOwner("viewer", "/api/community/channels/ch-retired/attachments/att-retired")
    expect(deletedOwner).not.toBeNull()
    expect(retiredOwner).not.toBeNull()

    const now = vi.spyOn(Date, "now")
    now.mockReturnValue(1_000)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-old", "/api/community/channels/ch-ok/attachments/att-old", 140)).toBe(true)
    now.mockReturnValue(3_000)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-new", "/api/community/channels/ch-ok/attachments/att-new", 480)).toBe(true)
    now.mockReturnValue(2_000)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-mid", "/api/community/channels/ch-ok/attachments/att-mid", 260)).toBe(true)
    expect(await saveHtmlPreviewHeight(deletedOwner!, "att-deleted", "/api/community/channels/ch-deleted/attachments/att-deleted", 300)).toBe(true)
    expect(await saveHtmlPreviewHeight(retiredOwner!, "att-retired", "/api/community/channels/ch-retired/attachments/att-retired", 350)).toBe(true)

    await set(
      channelFenceKey("viewer"),
      new Map([
        ["ch-deleted", { epoch: crypto.randomUUID(), deleted: true }],
        ["ch-retired", { epoch: crypto.randomUUID(), deleted: false }],
      ]),
      storage.cacheStore,
    )
    await set("alook:html-preview-height:v1:viewer:ch-ok:att-bad-version", { version: 2, owner: viewer.owner, height: 200, channelId: "ch-ok", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:html-preview-height:v1:viewer:ch-ok:att-bad-height", { version: 1, owner: viewer.owner, height: 50, channelId: "ch-ok", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:html-preview-height:v1:viewer:ch-ok:att-bad-channel", { version: 1, owner: viewer.owner, height: 220, channelId: "ch-mismatch", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:html-preview-height:v1:viewer:ch-ok:att-missing-owner", { version: 1, height: 220, channelId: "ch-ok", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:html-preview-height:v1:viewer::att-empty-channel", { version: 1, owner: viewer.owner, height: 220, channelId: "", savedAt: 4_000 }, storage.cacheStore)

    invalidateHtmlPreviewHeightMemoryCache()
    const fresh = new QueryClient()
    // Mismatched active account claim (claim belongs to viewer, warming "other") must fail closed
    expect(await warmHtmlPreviewMemoryHeights(fresh, "other")).toBe(0)
    expect(readHtmlPreviewMemoryHeight(fresh, "att-other")).toBeUndefined()

    const warmed = await warmHtmlPreviewMemoryHeights(fresh, "viewer")
    expect(warmed).toBe(3)
    expect(readHtmlPreviewMemoryHeight(fresh, "att-old")).toBe(140)
    expect(readHtmlPreviewMemoryHeight(fresh, "att-mid")).toBe(260)
    expect(readHtmlPreviewMemoryHeight(fresh, "att-new")).toBe(480)
    expect(readHtmlPreviewMemoryHeight(fresh, "att-deleted")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-retired")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-prefix-neighbor")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-other")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-bad-version")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-bad-height")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-bad-channel")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-missing-owner")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(fresh, "att-empty-channel")).toBeUndefined()

    const lruClient = new QueryClient()
    expect(await warmHtmlPreviewMemoryHeights(lruClient, "viewer")).toBe(3)
    for (let index = 0; index < 254; index++) {
      writeHtmlPreviewMemoryHeight(lruClient, `fill-${index}`, 120)
    }
    expect(readHtmlPreviewMemoryHeight(lruClient, "att-old")).toBeUndefined()
    expect(readHtmlPreviewMemoryHeight(lruClient, "att-mid")).toBe(260)
    expect(readHtmlPreviewMemoryHeight(lruClient, "att-new")).toBe(480)
    viewer.persister.stopPersisting()
  })

  it("fails closed on corrupt fences, tampered channelId, retired lifecycle, or storage failure", async () => {
    const url = "/api/community/channels/ch-1/attachments/att-1"
    const viewer = await qualifyAccount("viewer", url)
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, 420)).toBe(true)

    const retiredClient = new QueryClient()
    expect(await warmHtmlPreviewMemoryHeights(retiredClient, "viewer", { isCurrent: () => false })).toBe(0)
    expect(await warmHtmlPreviewMemoryHeights(retiredClient, null)).toBe(0)
    expect(readHtmlPreviewMemoryHeight(retiredClient, "att-1")).toBeUndefined()

    // Tampered record with mismatched channelId fails closed on read
    await set(
      "alook:html-preview-height:v1:viewer:ch-1:att-1",
      { version: 1, owner: viewer.owner, height: 420, channelId: "ch-other", savedAt: Date.now() },
      storage.cacheStore,
    )
    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", url)).toBeNull()

    // Restore valid row, then corrupt fence -> read, save, warm, and capture all fail closed
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, 420)).toBe(true)
    await set(channelFenceKey("viewer"), "corrupt-fence", storage.cacheStore)
    const corruptFenceClient = new QueryClient()
    expect(await warmHtmlPreviewMemoryHeights(corruptFenceClient, "viewer")).toBe(0)
    expect(readHtmlPreviewMemoryHeight(corruptFenceClient, "att-1")).toBeUndefined()
    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", url)).toBeNull()
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, 450)).toBe(false)
    expect(await captureHtmlPreviewHeightOwner("viewer", url)).toBeNull()

    vi.spyOn(storage, "cacheTransaction").mockRejectedValue(new DOMException("Blocked", "SecurityError"))
    const errorClient = new QueryClient()
    expect(await warmHtmlPreviewMemoryHeights(errorClient, "viewer")).toBe(0)
    expect(await captureHtmlPreviewHeightOwner("viewer", url)).toBeNull()
    expect(await readHtmlPreviewHeight(viewer.owner, "att-1", url)).toBeNull()
    expect(await saveHtmlPreviewHeight(viewer.owner, "att-1", url, 450)).toBe(false)
    expect(readHtmlPreviewMemoryHeight(errorClient, "att-1")).toBeUndefined()
    viewer.persister.stopPersisting()
  })
})
