import "fake-indexeddb/auto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { dehydrate, QueryClient } from "@tanstack/react-query"
import { del, get, set } from "idb-keyval"
import { notifyAccountStorageReset } from "./account-storage-reset"
import { capturePersistedAccountIdentity } from "./persisted-account-identity"
import { COLD_IDENTITY_HANDOFF_TTL_MS } from "./persisted-account-store"
import { IDB_RESTORE_TIMEOUT_MS } from "./query-cache-store"
import { canonicalChannelRow, profileSchema } from "./community-db/schema"
import { channelResourceFixture, messageResourceFixture } from "@/test/community-resource-fixtures"
import { communityKeys } from "./query-keys"
import { clearAllPersistedCaches, clearPersistedCache, createIdbPersister, PERSIST_BUSTER, PERSIST_CACHE_PREFIX, readPersistedAccountIdentity, retirePersistedAccountIdentity } from "./query-persister"

const user = { id: "identity-a", email: "a@example.test" }
const blob = `${PERSIST_CACHE_PREFIX}:${user.id}:client`
async function populate(factory = createIdbPersister) {
  const client = new QueryClient()
  client.setQueryData(communityKeys.communityDbCollection(user.id, "profiles"), [profileSchema.parse({ id: user.id, name: "Cached A", discriminator: "0042", avatar: "A", avatarVersion: 1, aboutMe: "Cached self", bannerColor: null, statusEmoji: null, statusText: "" })])
  const owner = factory(user.id)
  await owner.rememberAccountIdentity(user, () => undefined)
  await owner.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(client) })
  client.clear()
  return owner
}
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await clearAllPersistedCaches() })

describe("established account recovery", () => {
  it("recovers only an online-established identity with its qualified cached self profile", async () => {
    expect(await readPersistedAccountIdentity()).toBeUndefined()
    await populate()
    expect(await readPersistedAccountIdentity()).toEqual(user)
    const newDocument = createIdbPersister(user.id)
    expect((await newDocument.restoreClient())?.clientState.queries[0]?.state.data).toEqual([expect.objectContaining({ id: user.id, name: "Cached A" })])
  })
  it("does not admit a descriptor without cached data", async () => {
    const owner = createIdbPersister(user.id)
    await owner.rememberAccountIdentity(user, () => undefined)
    expect(await readPersistedAccountIdentity()).toBeUndefined()
  })
  it.each(["missing", "corrupt", "wrong-self", "incomplete-self", "schema", "device", "account", "scope"])("rejects %s cached ownership", async kind => {
    await populate()
    if (kind === "missing") await del(blob)
    if (kind === "corrupt") await set(blob, "{")
    if (kind === "wrong-self" || kind === "incomplete-self" || kind === "schema") {
      const snapshot = JSON.parse((await get<string>(blob))!)
      if (kind === "wrong-self") snapshot.clientState.queries[0].state.data[0].id = "other-account"
      else if (kind === "incomplete-self") delete snapshot.clientState.queries[0].state.data[0].aboutMe
      else snapshot.version = -1
      await set(blob, JSON.stringify(snapshot))
    }
    if (kind === "device") await set("alook:qc:device-epoch", crypto.randomUUID())
    if (kind === "account") await set(`alook:qc:cache:${user.id}:account-epoch`, crypto.randomUUID())
    if (kind === "scope") await set(`${blob}:epoch`, { version: Number(PERSIST_BUSTER), epoch: crypto.randomUUID() })
    expect(await readPersistedAccountIdentity()).toBeUndefined()
  })
  it("prevents a retired account's delayed identity writer from replacing B", async () => {
    const old = await populate()
    await clearPersistedCache(user.id)
    const b = createIdbPersister("identity-b")
    await b.rememberAccountIdentity({ id: "identity-b", email: "b@example.test" }, () => undefined)
    const descriptor = await get("alook:qc:last-account")
    await old.rememberAccountIdentity(user, () => undefined)
    expect(await get("alook:qc:last-account")).toEqual(descriptor)
  })
  it("checks the live session at the identity write and rejection transaction", async () => {
    const owner = await populate()
    const origin = (await capturePersistedAccountIdentity())!
    const superseded = new DOMException("Superseded", "AbortError")
    await expect(owner.rememberAccountIdentity(user, () => { throw superseded })).rejects.toBe(superseded)
    await expect(retirePersistedAccountIdentity(origin, () => { throw superseded })).rejects.toBe(superseded)
    expect(await readPersistedAccountIdentity()).toEqual(user)
    await retirePersistedAccountIdentity(origin, () => undefined)
    expect(await owner.isCurrent()).toBe(false)
    expect(await readPersistedAccountIdentity()).toBeUndefined()
  })

  it("parses the persisted blob once and skips qualification reread across cold identity check and initial restore", async () => {
    const client = new QueryClient()
    client.setQueryData(communityKeys.communityDbCollection(user.id, "profiles"), [
      profileSchema.parse({ id: user.id, name: "Cached A", discriminator: "0042", avatar: "A", avatarVersion: 1, aboutMe: "Cached self", bannerColor: null, statusEmoji: null, statusText: "" }),
    ])
    client.setQueryData(communityKeys.communityDbCollection(user.id, "channels"), [
      canonicalChannelRow(channelResourceFixture({ id: "dm-1", type: "dm", serverId: null, name: "dm-1" })),
    ])
    client.setQueryData(communityKeys.communityDbCollection(user.id, "messages"), [
      messageResourceFixture({ id: "m-1", channelId: "dm-1", authorId: user.id, seq: 1, content: "cold boot body" }),
    ])
    const writer = createIdbPersister(user.id)
    await writer.rememberAccountIdentity(user, () => undefined)
    await writer.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(client) })
    writer.stopPersisting()
    client.clear()

    const raw = await get<string>(blob)
    expect(raw).toEqual(expect.any(String))

    const getSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const parseSpy = vi.spyOn(JSON, "parse")

    expect(await readPersistedAccountIdentity()).toEqual(user)
    expect(getSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)

    const reader = createIdbPersister(user.id)
    expect(await reader.isCurrent()).toBe(true)
    // Qualification consumed the cold handoff without rereading or reparsing the blob.
    expect(getSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)

    const restored = await reader.restoreClient()
    expect(restored?.clientState.queries.find(q => q.queryKey[3] === "profiles")?.state.data).toEqual([
      expect.objectContaining({ id: user.id, name: "Cached A" }),
    ])
    expect(restored?.clientState.queries.find(q => q.queryKey[3] === "messages")?.state.data).toEqual([
      expect.objectContaining({ id: "m-1", content: "cold boot body" }),
    ])
    // Restore verifies byte freshness (1 read) while reusing the already-parsed snapshot (1 total JSON.parse).
    expect(getSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(2)
    expect(parseSpy.mock.calls.filter(([input]) => input === raw)).toHaveLength(1)

    // Handoff is one-shot: a subsequent fresh persister reads and parses from IDB during qualification.
    const secondReader = createIdbPersister(user.id)
    expect(await secondReader.restoreClient()).toBeDefined()
    expect(parseSpy.mock.calls.filter(([input]) => input === raw)).toHaveLength(2)
  })

  it("invalidates cold handoff on persist, clear, account switch, storage reset, epoch drift, and cross-tab disk writes", async () => {
    await populate()

    // Application-domain persister for same user does not consume community handoff.
    expect(await readPersistedAccountIdentity()).toEqual(user)
    const appPersister = createIdbPersister(user.id, "application")
    expect(await appPersister.isCurrent()).toBe(true)
    const getSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const communityReader = createIdbPersister(user.id, "community")
    expect(await communityReader.isCurrent()).toBe(true)
    expect(getSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(0)
    getSpy.mockRestore()

    // Account switch discards handoff and never leaks identity-a into identity-b.
    expect(await readPersistedAccountIdentity()).toEqual(user)
    const otherAccount = createIdbPersister("identity-b")
    expect(await otherAccount.restoreClient()).toBeUndefined()
    const afterSwitchSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const afterSwitchReader = createIdbPersister(user.id)
    expect(await afterSwitchReader.isCurrent()).toBe(true)
    expect(afterSwitchSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)
    afterSwitchSpy.mockRestore()

    // persistClient on an already-qualified persister invalidates a live handoff so qualification rereads IDB.
    const updater = createIdbPersister(user.id)
    expect(await updater.isCurrent()).toBe(true)
    expect(await readPersistedAccountIdentity()).toEqual(user)
    const updatedClient = new QueryClient()
    updatedClient.setQueryData(communityKeys.communityDbCollection(user.id, "profiles"), [
      profileSchema.parse({ id: user.id, name: "Updated A", discriminator: "0042", avatar: "A", avatarVersion: 2, aboutMe: "Updated self", bannerColor: null, statusEmoji: null, statusText: "" }),
    ])
    await updater.persistClient({ timestamp: Date.now(), buster: PERSIST_BUSTER, clientState: dehydrate(updatedClient) })
    updatedClient.clear()
    const afterPersistSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const afterPersistReader = createIdbPersister(user.id)
    expect(await afterPersistReader.isCurrent()).toBe(true)
    expect(afterPersistSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)
    afterPersistSpy.mockRestore()
    const afterWrite = await afterPersistReader.restoreClient()
    expect(afterWrite?.clientState.queries[0]?.state.data).toEqual([expect.objectContaining({ name: "Updated A" })])

    // retireAccount on an already-qualified persister invalidates a live handoff synchronously.
    const retirable = createIdbPersister(user.id)
    expect(await retirable.isCurrent()).toBe(true)
    expect(await readPersistedAccountIdentity()).toEqual(user)
    await retirable.retireAccount()
    expect(await createIdbPersister(user.id).restoreClient()).toBeUndefined()
    await populate()

    // Cross-tab disk write after cold identity read (same epochs) is detected on restoreClient.
    expect(await readPersistedAccountIdentity()).toEqual(user)
    const crossTabReader = createIdbPersister(user.id)
    expect(await crossTabReader.isCurrent()).toBe(true)
    const disk = JSON.parse((await get<string>(blob))!)
    disk.clientState.queries[0].state.data[0].name = "Cross-Tab A"
    await set(blob, JSON.stringify(disk))
    const crossTabRestored = await crossTabReader.restoreClient()
    expect(crossTabRestored?.clientState.queries[0]?.state.data).toEqual([expect.objectContaining({ name: "Cross-Tab A" })])

    // notifyAccountStorageReset clears pending handoff so qualification rereads IDB.
    expect(await readPersistedAccountIdentity()).toEqual(user)
    notifyAccountStorageReset()
    const afterResetSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const resetReader = createIdbPersister(user.id)
    expect(await resetReader.isCurrent()).toBe(true)
    expect(afterResetSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)
    afterResetSpy.mockRestore()

    // clearPersistedCache invalidates handoff and removes account data.
    expect(await readPersistedAccountIdentity()).toEqual(user)
    await clearPersistedCache(user.id)
    expect(await createIdbPersister(user.id).restoreClient()).toBeUndefined()

    // Epoch drift after identity read rejects stale handoff cleanly.
    await populate()
    expect(await readPersistedAccountIdentity()).toEqual(user)
    await set(`${blob}:epoch`, { version: Number(PERSIST_BUSTER), epoch: crypto.randomUUID() })
    expect(await createIdbPersister(user.id).restoreClient()).toBeDefined()
  })

  it("ignores malformed non-profile collections during identity check while rejecting invalid profile rows", async () => {
    await populate()
    const disk = JSON.parse((await get<string>(blob))!)
    disk.clientState.queries.push({
      queryKey: communityKeys.communityDbCollection(user.id, "messages"),
      queryHash: JSON.stringify(communityKeys.communityDbCollection(user.id, "messages")),
      state: { status: "success", data: [{ bad: true }], dataUpdatedAt: Date.now() },
    })
    await set(blob, JSON.stringify(disk))
    expect(await readPersistedAccountIdentity()).toEqual(user)

    disk.clientState.queries[0].state.data.push({ id: "corrupt-profile" })
    await set(blob, JSON.stringify(disk))
    expect(await readPersistedAccountIdentity()).toBeUndefined()

    // Non-array clientState.queries rejects cleanly without throwing.
    await set(blob, JSON.stringify({ ...disk, clientState: { queries: "not-an-array", mutations: [] } }))
    expect(await readPersistedAccountIdentity()).toBeUndefined()
  })

  it("does not resurrect a cold handoff when an in-flight identity read completes after reset or timeout", async () => {
    await populate()
    const originalGet = IDBObjectStore.prototype.get
    let releaseRead: (() => void) | undefined
    let holdNextBlobRead = true
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, query) {
      const request = originalGet.call(this, query)
      if (query === blob && holdNextBlobRead) {
        holdNextBlobRead = false
        const intercept = (event: Event) => {
          request.removeEventListener("success", intercept)
          event.stopImmediatePropagation()
          const NativeEvent = event.constructor as new (type: string) => Event
          releaseRead = () => { request.dispatchEvent(new NativeEvent("success")) }
        }
        request.addEventListener("success", intercept, { once: true })
      }
      return request
    })

    // Case 1: notifyAccountStorageReset fires while identity read is in flight.
    const inFlightAfterReset = readPersistedAccountIdentity()
    await vi.waitFor(() => expect(releaseRead).toBeDefined())
    notifyAccountStorageReset()
    releaseRead!()
    expect(await inFlightAfterReset).toEqual(user)

    vi.restoreAllMocks()
    const afterResetSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const readerAfterReset = createIdbPersister(user.id)
    expect(await readerAfterReset.isCurrent()).toBe(true)
    expect(afterResetSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)
    afterResetSpy.mockRestore()

    // Case 2: withIdbTimeout fires while identity read is in flight, then the read settles late.
    releaseRead = undefined
    holdNextBlobRead = true
    let resolveHeld!: () => void
    const readHeld = new Promise<void>(resolve => { resolveHeld = resolve })
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, query) {
      const request = originalGet.call(this, query)
      if (query === blob && holdNextBlobRead) {
        holdNextBlobRead = false
        const intercept = (event: Event) => {
          request.removeEventListener("success", intercept)
          event.stopImmediatePropagation()
          const NativeEvent = event.constructor as new (type: string) => Event
          releaseRead = () => { request.dispatchEvent(new NativeEvent("success")) }
          resolveHeld()
        }
        request.addEventListener("success", intercept, { once: true })
      }
      return request
    })

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const inFlightTimeout = readPersistedAccountIdentity()
    await readHeld
    await vi.advanceTimersByTimeAsync(IDB_RESTORE_TIMEOUT_MS)
    expect(await inFlightTimeout).toBeUndefined()
    vi.useRealTimers()
    releaseRead!()
    await new Promise(resolve => setTimeout(resolve, 10))

    vi.restoreAllMocks()
    const afterTimeoutSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const readerAfterTimeout = createIdbPersister(user.id)
    expect(await readerAfterTimeout.isCurrent()).toBe(true)
    expect(afterTimeoutSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)
  })

  it("evicts an unconsumed cold handoff after the bounded TTL and leaves zero dangling timers", async () => {
    await populate()
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    expect(await readPersistedAccountIdentity()).toEqual(user)
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(COLD_IDENTITY_HANDOFF_TTL_MS)
    expect(vi.getTimerCount()).toBe(0)

    const getSpy = vi.spyOn(IDBObjectStore.prototype, "get")
    const reader = createIdbPersister(user.id)
    expect(await reader.isCurrent()).toBe(true)
    expect(getSpy.mock.calls.filter(([query]) => query === blob)).toHaveLength(1)
  })
})


it("captures the request account epochs without reading a private payload", async () => {
  await populate()
  const read = vi.spyOn(IDBObjectStore.prototype, "get")
  expect(await capturePersistedAccountIdentity()).toMatchObject(user)
  expect(read.mock.calls.map(([key]) => key)).not.toContain(blob)
})

it("retries the shared native connection after an unavailable cold account capture", async () => {
  vi.resetModules()
  const freshIdentity = await import("./persisted-account-identity")
  const freshPersistence = await import("./query-persister")
  const open = vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
    const request = new IDBOpenDBRequest()
    Object.defineProperty(request, "error", { value: new DOMException("Account capture unavailable", "UnknownError") })
    queueMicrotask(() => request.onerror?.call(request, new Event("error")))
    return request
  })
  await expect(freshIdentity.capturePersistedAccountIdentity()).rejects.toThrow("Account capture unavailable")
  await populate(freshPersistence.createIdbPersister)
  expect(await freshPersistence.readPersistedAccountIdentity()).toEqual(user)
  expect(open).toHaveBeenCalledTimes(2)
})
