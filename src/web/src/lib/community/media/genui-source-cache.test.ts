import "fake-indexeddb/auto"
import { QueryClient } from "@tanstack/react-query"
import { MAX_GENUI_BYTES } from "@alook/shared/genui-preview"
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
  captureGenUiSourceOwner,
  clearGenUiSourceChannels,
  genUiSourceSizeBytes,
  invalidateGenUiSourceMemoryCache,
  isGenUiSourceCacheKey,
  readGenUiMemorySource,
  readGenUiSource,
  saveGenUiSource,
  warmGenUiMemorySources,
  writeGenUiMemorySource,
} from "./genui-source-cache"

async function qualifyAccount(accountId: string, url: string) {
  const persister = createIdbPersister(accountId)
  expect(await persister.isCurrent()).toBe(true)
  await persister.rememberAccountIdentity({ id: accountId, email: `${accountId}@example.test` }, () => {})
  const owner = await captureGenUiSourceOwner(accountId, url)
  if (!owner) throw new Error(`Failed to qualify GenUI owner for ${accountId}`)
  return { persister, owner }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await clearAllPersistedCaches()
})

describe("genui-source-cache", () => {
  it("persists GenUI sources with qualified owner claims, rejects invalid/oversized/non-channel URLs, and isolates accounts", async () => {
    const client = new QueryClient()
    const source = `<Card title="Estimator"><Text>Ready</Text></Card>`
    writeGenUiMemorySource(client, "att-1", source)
    expect(readGenUiMemorySource(client, "att-1")).toBe(source)

    writeGenUiMemorySource(client, "att-empty", "")
    expect(readGenUiMemorySource(client, "att-empty")).toBeUndefined()
    const oversized = "x".repeat(MAX_GENUI_BYTES + 1)
    writeGenUiMemorySource(client, "att-big", oversized)
    expect(readGenUiMemorySource(client, "att-big")).toBeUndefined()

    const url = "/api/community/channels/ch-1/attachments/att-1"
    expect(await captureGenUiSourceOwner(null, url)).toBeNull()
    expect(await captureGenUiSourceOwner("viewer", url)).toBeNull()

    const viewer = await qualifyAccount("viewer", url)
    // Non-channel URLs (e.g. static fixtures) must never capture a persisted owner or write empty `::` keys.
    expect(await captureGenUiSourceOwner("viewer", "/preview/demo.jsx")).toBeNull()
    expect(await saveGenUiSource(viewer.owner, "att-1", "/preview/demo.jsx", source)).toBe(false)
    expect(await saveGenUiSource(viewer.owner, "att-1", "/api/community/channels/ch-other/attachments/att-1", source)).toBe(false)
    expect(await saveGenUiSource(viewer.owner, "att-1", url, oversized)).toBe(false)
    const openCursorSpy = vi.spyOn(IDBObjectStore.prototype, "openCursor")
    expect(await saveGenUiSource(viewer.owner, "att-1", url, source)).toBe(true)
    expect(openCursorSpy).not.toHaveBeenCalled()
    openCursorSpy.mockRestore()
    expect(await readGenUiSource(viewer.owner, "att-1", url)).toBe(source)
    expect(await readGenUiSource(viewer.owner, "att-1", "/preview/demo.jsx")).toBeNull()
    expect(await readGenUiSource(viewer.owner, "att-1", "/api/community/channels/ch-other/attachments/att-1")).toBeNull()
    expect(genUiSourceSizeBytes({ version: 1, source, savedAt: 1 })).toBeGreaterThan(source.length)
    expect(genUiSourceSizeBytes(null)).toBe(0)
    expect(await getPersistedCacheSizeBytes()).toBeGreaterThan(0)
    expect((await keys(storage.cacheStore)).filter((key) => isGenUiSourceCacheKey(key) && String(key).includes("::"))).toHaveLength(0)

    await storage.cacheTransaction("readwrite", (store) => clearGenUiSourceChannels(store, "viewer", ["ch-1"]))
    expect(readGenUiMemorySource(client, "att-1")).toBeUndefined()
    expect(await readGenUiSource(viewer.owner, "att-1", url)).toBeNull()
    expect(isGenUiSourceCacheKey("alook:genui-source:v1:viewer:ch-1:att-1", "viewer")).toBe(true)
    expect(isGenUiSourceCacheKey("alook:genui-source:v1:viewer:ch-1:att-1", "other")).toBe(false)
    expect(isGenUiSourceCacheKey("alook:genui-source:v1:viewer:ch-1:att-1")).toBe(true)
    expect(isGenUiSourceCacheKey(123)).toBe(false)
    viewer.persister.stopPersisting()
  })

  it("blocks post-logout, post-cache-clear, and post-channel-leave resurrection and clears only the retired account", async () => {
    const urlA = "/api/community/channels/ch-1/attachments/att-a"
    const urlB = "/api/community/channels/ch-2/attachments/att-b"
    const a = await qualifyAccount("account-a", urlA)
    expect(await saveGenUiSource(a.owner, "att-a", urlA, "<Text>A</Text>")).toBe(true)

    // Channel retirement (non-deleted) rotates channel epoch -> stale owner cannot read or resurrect
    await a.persister.retireChannels(["ch-1"], false)
    expect(await readGenUiSource(a.owner, "att-a", urlA)).toBeNull()
    expect(await saveGenUiSource(a.owner, "att-a", urlA, "<Text>Resurrected</Text>")).toBe(false)
    expect((await keys(storage.cacheStore)).filter((key) => isGenUiSourceCacheKey(key, "account-a"))).toHaveLength(0)

    // Re-capturing owner after non-deleted retirement succeeds with the new epoch; deleted retirement blocks capture
    const refreshedOwner = await captureGenUiSourceOwner("account-a", urlA)
    expect(refreshedOwner).not.toBeNull()
    expect(refreshedOwner!.channelEpoch).toBeTruthy()
    expect(await saveGenUiSource(refreshedOwner!, "att-a", urlA, "<Text>Fresh</Text>")).toBe(true)
    expect(await readGenUiSource(refreshedOwner!, "att-a", urlA)).toBe("<Text>Fresh</Text>")

    await a.persister.retireChannels(["ch-1"], true)
    expect(await captureGenUiSourceOwner("account-a", urlA)).toBeNull()
    expect(await readGenUiSource(refreshedOwner!, "att-a", urlA)).toBeNull()
    expect(await saveGenUiSource(refreshedOwner!, "att-a", urlA, "<Text>DeletedResurrect</Text>")).toBe(false)

    // Switch to account-b and clear account-a -> account-b stays intact, account-a owner cannot resurrect
    const b = await qualifyAccount("account-b", urlB)
    expect(await saveGenUiSource(b.owner, "att-b", urlB, "<Text>B</Text>")).toBe(true)
    await clearPersistedCache("account-a")
    expect(await saveGenUiSource(refreshedOwner!, "att-a", urlA, "<Text>LogoutResurrect</Text>")).toBe(false)
    expect(await readGenUiSource(b.owner, "att-b", urlB)).toBe("<Text>B</Text>")

    // clearAllPersistedCaches rotates device epoch -> account-b stale owner cannot resurrect
    await clearAllPersistedCaches()
    expect(await readGenUiSource(b.owner, "att-b", urlB)).toBeNull()
    expect(await saveGenUiSource(b.owner, "att-b", urlB, "<Text>ClearAllResurrect</Text>")).toBe(false)
    a.persister.stopPersisting()
    b.persister.stopPersisting()
  })

  it("fails closed on readIdb when fence is corrupt, channel is fenced, or stored record channelId mismatches", async () => {
    const url = "/api/community/channels/ch-ok/attachments/att-1"
    const viewer = await qualifyAccount("viewer", url)
    expect(await saveGenUiSource(viewer.owner, "att-1", url, "<Text>Secret</Text>")).toBe(true)

    // Tampered record with mismatched channelId must fail closed on read
    await set(
      "alook:genui-source:v1:viewer:ch-ok:att-1",
      { version: 1, owner: viewer.owner, source: "<Text>Tampered</Text>", channelId: "ch-other", savedAt: Date.now() },
      storage.cacheStore,
    )
    expect(await readGenUiSource(viewer.owner, "att-1", url)).toBeNull()

    // Restore valid row, then corrupt fence -> read & save both fail closed
    expect(await saveGenUiSource(viewer.owner, "att-1", url, "<Text>Secret</Text>")).toBe(true)
    await set(channelFenceKey("viewer"), "corrupt-fence", storage.cacheStore)
    expect(await readGenUiSource(viewer.owner, "att-1", url)).toBeNull()
    expect(await saveGenUiSource(viewer.owner, "att-1", url, "<Text>AfterCorrupt</Text>")).toBe(false)
    expect(await captureGenUiSourceOwner("viewer", url)).toBeNull()
    viewer.persister.stopPersisting()
  })

  it("warms only the target account prefix, skips fenced/corrupt/mismatched entries, and preserves LRU order", async () => {
    const otherUrl = "/api/community/channels/ch-ok/attachments/att-other"
    const other = await qualifyAccount("other", otherUrl)
    expect(await saveGenUiSource(other.owner, "att-other", otherUrl, "<Text>O</Text>")).toBe(true)
    other.persister.stopPersisting()

    const viewer = await qualifyAccount("viewer", "/api/community/channels/ch-ok/attachments/att-old")
    const deletedOwner = await captureGenUiSourceOwner("viewer", "/api/community/channels/ch-deleted/attachments/att-deleted")
    const retiredOwner = await captureGenUiSourceOwner("viewer", "/api/community/channels/ch-retired/attachments/att-retired")
    expect(deletedOwner).not.toBeNull()
    expect(retiredOwner).not.toBeNull()

    const now = vi.spyOn(Date, "now")
    now.mockReturnValue(1_000)
    expect(await saveGenUiSource(viewer.owner, "att-old", "/api/community/channels/ch-ok/attachments/att-old", "<Text>Old</Text>")).toBe(true)
    now.mockReturnValue(3_000)
    expect(await saveGenUiSource(viewer.owner, "att-new", "/api/community/channels/ch-ok/attachments/att-new", "<Text>New</Text>")).toBe(true)
    now.mockReturnValue(2_000)
    expect(await saveGenUiSource(viewer.owner, "att-mid", "/api/community/channels/ch-ok/attachments/att-mid", "<Text>Mid</Text>")).toBe(true)
    expect(await saveGenUiSource(deletedOwner!, "att-deleted", "/api/community/channels/ch-deleted/attachments/att-deleted", "<Text>Del</Text>")).toBe(true)
    expect(await saveGenUiSource(retiredOwner!, "att-retired", "/api/community/channels/ch-retired/attachments/att-retired", "<Text>Ret</Text>")).toBe(true)

    await set(
      channelFenceKey("viewer"),
      new Map([
        ["ch-deleted", { epoch: crypto.randomUUID(), deleted: true }],
        ["ch-retired", { epoch: crypto.randomUUID(), deleted: false }],
      ]),
      storage.cacheStore,
    )
    await set("alook:genui-source:v1:viewer:ch-ok:att-bad-ver", { version: 2, owner: viewer.owner, source: "<Text>Bad</Text>", channelId: "ch-ok", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:genui-source:v1:viewer:ch-ok:att-empty", { version: 1, owner: viewer.owner, source: "", channelId: "ch-ok", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:genui-source:v1:viewer:ch-ok:att-mismatch", { version: 1, owner: viewer.owner, source: "<Text>M</Text>", channelId: "ch-other", savedAt: 4_000 }, storage.cacheStore)
    await set("alook:genui-source:v1:viewer::att-no-channel", { version: 1, owner: viewer.owner, source: "<Text>NoCh</Text>", channelId: "", savedAt: 4_000 }, storage.cacheStore)

    invalidateGenUiSourceMemoryCache()
    const fresh = new QueryClient()
    const warmed = await warmGenUiMemorySources(fresh, "viewer")
    expect(warmed).toBe(3)
    expect(readGenUiMemorySource(fresh, "att-old")).toBe("<Text>Old</Text>")
    expect(readGenUiMemorySource(fresh, "att-mid")).toBe("<Text>Mid</Text>")
    expect(readGenUiMemorySource(fresh, "att-new")).toBe("<Text>New</Text>")
    expect(readGenUiMemorySource(fresh, "att-deleted")).toBeUndefined()
    expect(readGenUiMemorySource(fresh, "att-retired")).toBeUndefined()
    expect(readGenUiMemorySource(fresh, "att-other")).toBeUndefined()
    expect(readGenUiMemorySource(fresh, "att-bad-ver")).toBeUndefined()
    expect(readGenUiMemorySource(fresh, "att-empty")).toBeUndefined()
    expect(readGenUiMemorySource(fresh, "att-mismatch")).toBeUndefined()
    expect(readGenUiMemorySource(fresh, "att-no-channel")).toBeUndefined()

    const lruClient = new QueryClient()
    expect(await warmGenUiMemorySources(lruClient, "viewer")).toBe(3)
    for (let index = 0; index < 126; index++) {
      writeGenUiMemorySource(lruClient, `fill-${index}`, `<Text>${index}</Text>`)
    }
    expect(readGenUiMemorySource(lruClient, "att-old")).toBeUndefined()
    expect(readGenUiMemorySource(lruClient, "att-mid")).toBe("<Text>Mid</Text>")
    expect(readGenUiMemorySource(lruClient, "att-new")).toBe("<Text>New</Text>")
    viewer.persister.stopPersisting()
  })

  it("fails closed on corrupt fences, retired lifecycle, or storage failure", async () => {
    const url = "/api/community/channels/ch-1/attachments/att-1"
    const viewer = await qualifyAccount("viewer", url)
    expect(await saveGenUiSource(viewer.owner, "att-1", url, "<Text>OK</Text>")).toBe(true)

    const retiredClient = new QueryClient()
    expect(await warmGenUiMemorySources(retiredClient, "viewer", { isCurrent: () => false })).toBe(0)
    expect(readGenUiMemorySource(retiredClient, "att-1")).toBeUndefined()
    expect(await warmGenUiMemorySources(retiredClient, null)).toBe(0)

    await set(channelFenceKey("viewer"), "corrupt-fence", storage.cacheStore)
    const corruptFenceClient = new QueryClient()
    expect(await warmGenUiMemorySources(corruptFenceClient, "viewer")).toBe(0)
    expect(readGenUiMemorySource(corruptFenceClient, "att-1")).toBeUndefined()

    vi.spyOn(storage, "cacheTransaction").mockRejectedValue(new DOMException("Blocked", "SecurityError"))
    const errorClient = new QueryClient()
    expect(await warmGenUiMemorySources(errorClient, "viewer")).toBe(0)
    expect(await captureGenUiSourceOwner("viewer", url)).toBeNull()
    expect(await readGenUiSource(viewer.owner, "att-1", url)).toBeNull()
    expect(await saveGenUiSource(viewer.owner, "att-1", url, "<Text>OK</Text>")).toBe(false)
    viewer.persister.stopPersisting()
  })
})
