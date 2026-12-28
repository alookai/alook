import "fake-indexeddb/auto"
import { QueryClient } from "@tanstack/react-query"
import { MAX_HTML_PREVIEW_BYTES } from "@alook/shared/html-preview-rules"
import { keys, set } from "idb-keyval"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  clearAllPersistedCaches,
  clearPersistedCache,
  createIdbPersister,
  getPersistedCacheSizeBytes,
} from "@/lib/query-persister"
import { channelFenceKey } from "@/lib/persisted-account-identity"
import * as storage from "@/lib/query-cache-store"
import {
  captureHtmlPreviewSourceOwner,
  clearHtmlPreviewSourceChannels,
  htmlPreviewSourceSizeBytes,
  invalidateHtmlPreviewSourceMemoryCache,
  isHtmlPreviewSourceCacheKey,
  readHtmlPreviewMemorySource,
  readHtmlPreviewSource,
  saveHtmlPreviewSource,
  warmHtmlPreviewMemorySources,
  writeHtmlPreviewMemorySource,
} from "./html-preview-source-cache"

async function qualifyAccount(accountId: string, url: string) {
  const persister = createIdbPersister(accountId)
  expect(await persister.isCurrent()).toBe(true)
  await persister.rememberAccountIdentity({ id: accountId, email: `${accountId}@example.test` }, () => {})
  const owner = await captureHtmlPreviewSourceOwner(accountId, url)
  if (!owner) throw new Error(`Failed to qualify HTML preview source owner for ${accountId}`)
  return { persister, owner }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await clearAllPersistedCaches()
})

describe("html-preview-source-cache", () => {
  it(
    "persists HTML sources with owner claims, rejects invalid/oversized/100vh/non-channel URLs, and isolates accounts",
    async () => {
    const client = new QueryClient()
    const html = "<!doctype html><html><body><p>Cached preview</p></body></html>"
    writeHtmlPreviewMemorySource(client, "att-1", html)
    expect(readHtmlPreviewMemorySource(client, "att-1")).toBe(html)

    writeHtmlPreviewMemorySource(client, "att-empty", "   ")
    expect(readHtmlPreviewMemorySource(client, "att-empty")).toBeUndefined()
    writeHtmlPreviewMemorySource(client, "att-nul", "<p>a\0b</p>")
    expect(readHtmlPreviewMemorySource(client, "att-nul")).toBeUndefined()
    const oversized = "x".repeat(MAX_HTML_PREVIEW_BYTES + 1)
    writeHtmlPreviewMemorySource(client, "att-big", oversized)
    expect(readHtmlPreviewMemorySource(client, "att-big")).toBeUndefined()
    const forbiddenVh = "<style>body{min-height:100vh}</style><p>bad</p>"
    writeHtmlPreviewMemorySource(client, "att-vh", forbiddenVh)
    expect(readHtmlPreviewMemorySource(client, "att-vh")).toBeUndefined()

    const url = "/api/community/channels/ch-1/attachments/att-1"
    expect(await captureHtmlPreviewSourceOwner(null, url)).toBeNull()
    expect(await captureHtmlPreviewSourceOwner("viewer", url)).toBeNull()

    const viewer = await qualifyAccount("viewer", url)
    expect(await captureHtmlPreviewSourceOwner("viewer", "/preview/demo.html")).toBeNull()
    expect(await saveHtmlPreviewSource(viewer.owner, "att-1", "/preview/demo.html", html)).toBe(false)
    expect(
      await saveHtmlPreviewSource(viewer.owner, "att-1", "/api/community/channels/ch-other/attachments/att-1", html),
    ).toBe(false)
    expect(await saveHtmlPreviewSource(viewer.owner, "att-1", url, oversized)).toBe(false)
    expect(await saveHtmlPreviewSource(viewer.owner, "att-1", url, forbiddenVh)).toBe(false)
    expect(await saveHtmlPreviewSource(viewer.owner, "att-1", url, html)).toBe(true)

    expect(await readHtmlPreviewSource(viewer.owner, "att-1", url)).toBe(html)
    expect(await readHtmlPreviewSource(viewer.owner, "att-1", "/preview/demo.html")).toBeNull()
    expect(
      await readHtmlPreviewSource(viewer.owner, "att-1", "/api/community/channels/ch-other/attachments/att-1"),
    ).toBeNull()
    expect(htmlPreviewSourceSizeBytes({ version: 1, source: html, savedAt: 1 })).toBeGreaterThan(html.length)
    expect(htmlPreviewSourceSizeBytes(null)).toBe(0)
    expect(await getPersistedCacheSizeBytes()).toBeGreaterThan(0)
    expect(
      (await keys(storage.cacheStore)).filter((key) => isHtmlPreviewSourceCacheKey(key) && String(key).includes("::")),
    ).toHaveLength(0)

    await storage.cacheTransaction("readwrite", (store) => clearHtmlPreviewSourceChannels(store, "viewer", ["ch-1"]))
    expect(readHtmlPreviewMemorySource(client, "att-1")).toBeUndefined()
    expect(await readHtmlPreviewSource(viewer.owner, "att-1", url)).toBeNull()
    expect(isHtmlPreviewSourceCacheKey("alook:html-preview-source:v1:viewer:ch-1:att-1", "viewer")).toBe(true)
    expect(isHtmlPreviewSourceCacheKey("alook:html-preview-source:v1:viewer:ch-1:att-1", "other")).toBe(false)
    expect(isHtmlPreviewSourceCacheKey("alook:html-preview-source:v1:viewer:ch-1:att-1")).toBe(true)
    expect(isHtmlPreviewSourceCacheKey(123)).toBe(false)
    viewer.persister.stopPersisting()
  })

  it("enforces the 8 MiB maxTotalBytes cap via LRU eviction even below MAX_IDB_ENTRIES", async () => {
    const baseUrl = "/api/community/channels/ch-bytes/attachments"
    const viewer = await qualifyAccount("viewer", `${baseUrl}/att-0`)
    const payload = `<p>${"a".repeat(1_800_000)}</p>` // ~1.8 MB each -> 5 entries exceed 8 MiB
    let now = 1_000
    vi.spyOn(Date, "now").mockImplementation(() => (now += 100))

    for (let i = 0; i < 6; i += 1) {
      expect(await saveHtmlPreviewSource(viewer.owner, `att-${i}`, `${baseUrl}/att-${i}`, payload)).toBe(true)
    }

    const storedKeys = (await keys(storage.cacheStore)).filter((key) => isHtmlPreviewSourceCacheKey(key, "viewer"))
    expect(storedKeys.length).toBeLessThanOrEqual(4)
    expect(await readHtmlPreviewSource(viewer.owner, "att-0", `${baseUrl}/att-0`)).toBeNull()
    expect(await readHtmlPreviewSource(viewer.owner, "att-1", `${baseUrl}/att-1`)).toBeNull()
    expect(await readHtmlPreviewSource(viewer.owner, "att-5", `${baseUrl}/att-5`)).toBe(payload)
    viewer.persister.stopPersisting()
  })

  it(
    "blocks post-logout, post-cache-clear, and post-channel-retire resurrection and warms memory in LRU order",
    async () => {
    const urlA = "/api/community/channels/ch-1/attachments/att-a"
    const urlB = "/api/community/channels/ch-2/attachments/att-b"
    const a = await qualifyAccount("account-a", urlA)
    let now = 2_000
    vi.spyOn(Date, "now").mockImplementation(() => (now += 50))
    expect(await saveHtmlPreviewSource(a.owner, "att-a", urlA, "<p>A</p>")).toBe(true)

    const freshClient = new QueryClient()
    expect(await warmHtmlPreviewMemorySources(freshClient, "account-a")).toBe(1)
    expect(readHtmlPreviewMemorySource(freshClient, "att-a")).toBe("<p>A</p>")
    expect(await warmHtmlPreviewMemorySources(new QueryClient(), "account-a", { isCurrent: () => false })).toBe(0)
    expect(await warmHtmlPreviewMemorySources(new QueryClient(), null)).toBe(0)

    await a.persister.retireChannels(["ch-1"], false)
    expect(await readHtmlPreviewSource(a.owner, "att-a", urlA)).toBeNull()
    expect(await saveHtmlPreviewSource(a.owner, "att-a", urlA, "<p>Stale</p>")).toBe(false)

    const refreshed = await captureHtmlPreviewSourceOwner("account-a", urlA)
    expect(refreshed).not.toBeNull()
    expect(await saveHtmlPreviewSource(refreshed!, "att-a", urlA, "<p>Fresh</p>")).toBe(true)
    await a.persister.retireChannels(["ch-1"], true)
    expect(await captureHtmlPreviewSourceOwner("account-a", urlA)).toBeNull()

    const b = await qualifyAccount("account-b", urlB)
    expect(await saveHtmlPreviewSource(b.owner, "att-b", urlB, "<p>B</p>")).toBe(true)
    await clearPersistedCache("account-a")
    expect(await readHtmlPreviewSource(b.owner, "att-b", urlB)).toBe("<p>B</p>")

    // Corrupt channel fence blocks warmup gracefully
    await set(channelFenceKey("account-b"), "corrupt", storage.cacheStore)
    invalidateHtmlPreviewSourceMemoryCache()
    expect(await warmHtmlPreviewMemorySources(new QueryClient(), "account-b")).toBe(0)

    await clearAllPersistedCaches()
    expect(await readHtmlPreviewSource(b.owner, "att-b", urlB)).toBeNull()
    a.persister.stopPersisting()
    b.persister.stopPersisting()
  })
})
