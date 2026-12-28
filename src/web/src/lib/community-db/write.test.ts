import { profileResourceFixture } from "@/test/community-resource-fixtures"
import { messageResourceFixture } from "@/test/community-resource-fixtures"
import { createCollection } from "@tanstack/react-db"
import { queryCollectionOptions } from "@tanstack/query-db-collection"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import { communityKeys } from "@/lib/query-keys"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { communityCollectionSchemas, profileSchema } from "./schema"
import { readCommunityCollectionRow, readCommunityCollectionRows, writeCommunityCollectionChanges, writeCommunityCollectionRows } from "./write"
import { ingestMessages, projectCommunityWsEventToDb } from "./sync"

const owners: CommunityDbRegistry[] = []

async function cleanupResources(operations: Array<() => unknown>) {
  const errors: unknown[] = []
  for (const operation of operations) {
    try { await operation() }
    catch (error) { errors.push(error) }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, "Canonical publication cleanup failed")
}

afterEach(async () => {
  await cleanupResources([
    ...owners.splice(0).flatMap((owner) => [() => owner.cleanup(), () => owner.queryClient.clear()]),
    () => vi.useRealTimers(),
  ])
})

function owner() {
  const registry = createCommunityDbRegistry(new QueryClient(), "viewer")
  owners.push(registry)
  return registry
}

function observeProfilePublications(registry: CommunityDbRegistry) {
  const cache = registry.queryClient.getQueryCache()
  const query = cache.find({
    queryKey: communityKeys.communityDbCollection(registry.scopeId, "profiles"),
    exact: true,
  })
  expect(query).toBeDefined()
  const publish = vi.fn()
  const unsubscribe = cache.subscribe((event) => {
    if (event.type === "updated" && event.query === query) publish(event.query.state.data)
  })
  return { publish, unsubscribe }
}

describe("canonical collection publication", () => {
  it.each([false, true])("recovers a failed native source from a confirmed snapshot with empty=%s", async empty => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const failure = new Error("controlled restore failure")
    const registry = createCommunityDbRegistry(client, "viewer", { waitForRestore: Promise.reject(failure) })
    owners.push(registry)
    const collection = registry.collections.profiles
    const key = communityKeys.communityDbCollection("viewer", "profiles")
    await expect(collection.preload()).rejects.toBe(failure)
    const defaults = client.getQueryDefaults(key)
    const row = profileSchema.parse({ id: "peer", name: "Peer", discriminator: "0042", avatar: null, avatarVersion: 0 })
    const rows = empty ? [] : [row]
    await writeCommunityCollectionRows(registry, "profiles", rows, profile => profile.id, { updatedAt: 346 })
    expect(collection.status).toBe("ready")
    expect(client.getQueryData(key)).toEqual(rows)
    expect(client.getQueryState(key)?.dataUpdatedAt).toBe(346)
    expect(collection.size).toBe(rows.length)
    expect(client.getQueryDefaults(key)).toEqual(defaults)
    client.removeQueries({ queryKey: key, exact: true })
    expect(client.getQueryData(key)).toBeUndefined()
  })

  it.each(["lifecycle", "account-epoch"] as const)("does not restore a canonical snapshot after %s retirement during native recovery", async boundary => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const failure = new Error("controlled restore failure")
    const registry = createCommunityDbRegistry(client, "viewer", { waitForRestore: Promise.reject(failure) })
    owners.push(registry)
    const key = communityKeys.communityDbCollection("viewer", "profiles")
    await expect(registry.collections.profiles.preload()).rejects.toBe(failure)
    const old = client.getQueryCache().find({ queryKey: key, exact: true })
    let retired = false
    const late: unknown[] = []
    const release = client.getQueryCache().subscribe(event => {
      if (event.type === "removed" && event.query === old) {
        retired = true
        if (boundary === "lifecycle") registry.runtime.lifecycle.setState(state => ({ active: false, generation: state.generation + 1 }))
        else registry.runtime.ws.setState(state => ({ ...state, profileAccountEpoch: state.profileAccountEpoch + 1 }))
      } else if (retired && event.type === "updated" && event.query.state.data !== undefined) late.push(event.query.state.data)
    })
    try {
      const row = profileSchema.parse({ id: "peer", name: "Peer", discriminator: "0042", avatar: null, avatarVersion: 0 })
      await expect(writeCommunityCollectionRows(registry, "profiles", [row], profile => profile.id)).rejects.toBe(failure)
      expect(retired).toBe(true)
      expect(client.getQueryData(key)).toBeUndefined()
      expect(late).toEqual([])
    } finally { release() }
  })

  it("replaces optional business fields and avoids republishing repeated equivalent snapshots", async () => {
    const registry = owner()
    await registry.preload()
    const profile = profileSchema.parse({ id: "complete", name: "Complete", discriminator: "0042", avatar: null, avatarVersion: 0 })
    await writeCommunityCollectionRows(registry, "profiles", [{ ...profile, aboutMe: "Private previous content" }], item => item.id)
    const { publish, unsubscribe } = observeProfilePublications(registry)
    try {
      await writeCommunityCollectionRows(registry, "profiles", [profile], item => item.id)
      expect(registry.collections.profiles.get(profile.id)?.aboutMe).toBeUndefined()
      expect(publish).toHaveBeenCalledOnce()
      await writeCommunityCollectionRows(registry, "profiles", [profile], item => item.id)
      await writeCommunityCollectionRows(registry, "profiles", [{ ...profile, aboutMe: undefined }], item => item.id)
      expect(publish).toHaveBeenCalledOnce()
    } finally { unsubscribe() }
  })

  it("removes only documented live row metadata and still rejects missing or unknown business fields", async () => {
    const registry = owner()
    await registry.preload()
    const profile = profileSchema.parse({ id: "complete", name: "Complete", discriminator: "0042", avatar: null, avatarVersion: 0 })
    await writeCommunityCollectionRows(registry, "profiles", [profile], item => item.id)
    const live = registry.collections.profiles.get(profile.id)!
    expect(live).toHaveProperty("$key", profile.id)
    await writeCommunityCollectionRows(registry, "profiles", [{ ...live, name: "Updated" }], item => item.id)
    const key = communityKeys.communityDbCollection(registry.scopeId, "profiles")
    const before = registry.queryClient.getQueryData(key)
    await expect(async () => writeCommunityCollectionRows(registry, "profiles", [{ ...live, $unknown: true }], item => item.id)).rejects.toThrow()
    await expect(async () => writeCommunityCollectionRows(registry, "profiles", [{ ...live, avatar: undefined }], item => item.id)).rejects.toThrow()
    expect(registry.queryClient.getQueryData(key)).toBe(before)
    expect(registry.collections.profiles.get(profile.id)?.name).toBe("Updated")
  })

  it.each([false, true])("rejects incomplete rows before canonical publication with ready=%s", async ready => {
    const registry = owner()
    if (ready) await registry.preload()
    const expected = { id: "complete", name: "Complete", discriminator: "0042", avatar: null, avatarVersion: 0 }
    const row = profileSchema.parse({ ...expected })
    await writeCommunityCollectionRows(registry, "profiles", [row], item => item.id)
    const key = communityKeys.communityDbCollection(registry.scopeId, "profiles")
    const before = registry.queryClient.getQueryData(key)
    await expect(async () => writeCommunityCollectionRows(registry, "profiles", [{ ...row, avatar: undefined }], item => item.id)).rejects.toThrow()
    expect(registry.queryClient.getQueryData(key)).toBe(before)
    expect(registry.queryClient.getQueryData(key)).toEqual([expected])
    await registry.preload()
    expect(registry.collections.profiles.get("complete")).toMatchObject(expected)
  })

  it.each([false, true])("requires full WS messages before ready=%s and honors explicit empty", async (ready) => {
    const registry = owner()
    if (ready) await registry.preload()
    const attachments = [{ id: "notes", name: "notes.txt", url: "/notes.txt", thumbnailUrl: null, contentType: "text/plain", sizeBytes: 1024, width: null, height: null }]
    const embeds = [{ title: "Reference" }]
    const message = messageResourceFixture({ id: "m-rich", channelId: "channel", seq: 3, authorId: "peer", authorName: "Peer",
      authorAvatar: "peer-avatar", authorAvatarVersion: 0, content: "before", createdAt: "2026-08-07T10:00:00.000Z", attachments, embeds })
    ingestMessages(registry, "channel", [message])
    const key = communityKeys.communityDbCollection(registry.scopeId, "messages")
    const before = registry.queryClient.getQueryData(key)
    expect(() => ingestMessages(registry, "channel", [{ id: message.id, content: "summary" }])).toThrow()
    expect(registry.queryClient.getQueryData(key)).toBe(before)
    expect(registry.collections.messages.status === "ready").toBe(ready)
    projectCommunityWsEventToDb(registry.queryClient, {
      type: "community:message.create",
      profiles: [profileResourceFixture({ id: "peer", name: "Peer", avatar: "peer-avatar" })],
      serverId: "server",
      channelId: "channel",
      message: { ...message, authorName: "Peer", authorAvatarVersion: 0, content: "after" },
    })
    expect(registry.queryClient.getQueryData(key)).toMatchObject([{ ...message, content: "after" }])
    await registry.preload()
    expect(registry.collections.messages.get(message.id)).toMatchObject({ content: "after", attachments, embeds })
    projectCommunityWsEventToDb(registry.queryClient, {
      type: "community:message.create",
      profiles: [profileResourceFixture({ id: "peer", name: "Peer", avatar: "peer-avatar" })],
      serverId: "server",
      channelId: "channel",
      message: { ...message, authorName: "Peer", authorAvatarVersion: 0, attachments: [], embeds: [] },
    })
    expect(registry.collections.messages.get(message.id)).toMatchObject({ attachments: [], embeds: [] })
  })

  it.each([false, true])("does not create an absent profile from a sparse patch with ready=%s", async ready => {
    const registry = owner()
    if (ready) await registry.preload()
    writeCommunityProfilePatches([{ id: "unknown", identityAbout: { name: "Unknown" } }], registry)
    const key = communityKeys.communityDbCollection(registry.scopeId, "profiles")
    expect(registry.queryClient.getQueryData<Array<{ id: string }>>(key)?.some(row => row.id === "unknown") ?? false).toBe(false)
    writeCommunityProfilePatches([{ id: "known", identityAbout: { name: "Known", discriminator: "0042" }, avatar: { avatar: null, avatarVersion: 0 } }], registry)
    writeCommunityProfilePatches([{ id: "known", identityAbout: { name: "Renamed" } }], registry)
    expect(registry.queryClient.getQueryData(key)).toMatchObject([{ id: "known", name: "Renamed", discriminator: "0042", avatar: null, avatarVersion: 0 }])
  })

  it("reproduces snapshot loss with the library default collection GC", async () => {
    vi.useFakeTimers()
    const queryClient = new QueryClient()
    const queryKey = ["default-gc-control"]
    const collection = createCollection(queryCollectionOptions({
      id: "default-gc-control",
      queryClient,
      queryKey,
      queryFn: () => queryClient.getQueryData<Array<{ id: string }>>(queryKey) ?? [],
      getKey: (row) => row.id,
      staleTime: Infinity,
      gcTime: 24 * 60 * 60 * 1000,
    }))
    try {
      await collection.preload()
      collection.utils.writeUpsert({ id: "alice" })
      expect(collection.get("alice")).toMatchObject({ id: "alice" })
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      expect(queryClient.getQueryData(queryKey)).toBeUndefined()
      await collection.preload()
      expect(collection.get("alice")).toBeUndefined()
    } finally {
      await cleanupResources([() => collection.cleanup(), () => queryClient.clear()])
    }
  })

  it("retains account facts beyond the former idle GC window and releases them on owner cleanup", async () => {
    vi.useFakeTimers()
    const registry = owner()
    await registry.preload()
    writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Alice", discriminator: "0042" }, avatar: { avatar: null, avatarVersion: 0 } }], registry)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(registry.collections.profiles.status).toBe("ready")
    expect(registry.collections.profiles.get("alice")?.name).toBe("Alice")
    await registry.collections.profiles.preload()
    expect(registry.collections.profiles.get("alice")?.name).toBe("Alice")
    await registry.cleanup()
    expect(registry.collections.profiles.size).toBe(0)
    expect(registry.queryClient.getQueryData(
      communityKeys.communityDbCollection("viewer", "profiles"),
    )).toBeUndefined()
  })

  it("publishes one changed profile once and leaves unrelated rows untouched", async () => {
    const registry = owner()
    await registry.preload()
    await writeCommunityProfilePatches([
      { id: "alice", identityAbout: { name: "Alice", discriminator: "0042" }, avatar: { avatar: null, avatarVersion: 0 } },
      { id: "bob", identityAbout: { name: "Bob", discriminator: "0042" }, avatar: { avatar: null, avatarVersion: 0 } },
    ], registry)
    const bob = registry.collections.profiles.get("bob")
    expect(bob).toMatchObject({ id: "bob", name: "Bob", discriminator: "0042", avatar: null, avatarVersion: 0 })
    const changes: Array<{ key: string; type: string; id: string; name: string }> = []
    let subscription: ReturnType<typeof registry.collections.profiles.subscribeChanges> | undefined
    const { publish, unsubscribe } = observeProfilePublications(registry)
    try {
      subscription = registry.collections.profiles.subscribeChanges((batch) => {
        for (const { key, type, value } of batch) changes.push({ key, type, id: value.id, name: value.name })
      }, { includeInitialState: false })
      await writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Alicia" } }], registry)

      expect(registry.collections.profiles.get("alice")).toMatchObject({ id: "alice", name: "Alicia", discriminator: "0042", avatar: null, avatarVersion: 0 })
      expect(changes).toEqual([{ key: "alice", type: "update", id: "alice", name: "Alicia" }])
      expect(publish).toHaveBeenCalledOnce()
      expect(publish.mock.calls[0]?.[0]).toMatchObject([{ id: "alice", name: "Alicia" }, { id: "bob", name: "Bob" }])
      expect(registry.collections.profiles.get("bob")).toBe(bob)
      expect(registry.collections.profiles.get("bob")).toMatchObject({ id: "bob", name: "Bob", discriminator: "0042", avatar: null, avatarVersion: 0 })
      expect(registry.queryClient.getQueryData(
        communityKeys.communityDbCollection("viewer", "profiles"),
      )).toMatchObject([{ id: "alice", name: "Alicia" }, { id: "bob", name: "Bob" }])
    } finally {
      await cleanupResources([() => subscription?.unsubscribe(), unsubscribe])
    }
  })

  it("keeps equal rows silent and synchronizes deleting the final row", async () => {
    const registry = owner()
    await registry.preload()
    writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Alice", discriminator: "0042" }, avatar: { avatar: null, avatarVersion: 0 } }], registry)
    const current = Array.from(registry.collections.profiles.values())
    const key = communityKeys.communityDbCollection("viewer", "profiles")
    const previous = registry.queryClient.getQueryData(key)
    const { publish, unsubscribe } = observeProfilePublications(registry)
    try {
      await writeCommunityCollectionRows(registry, "profiles", current.map((row) => ({ ...row })), (row) => row.id)
      expect(publish).not.toHaveBeenCalled()
      expect(registry.queryClient.getQueryData(key)).toBe(previous)

      await writeCommunityCollectionRows(registry, "profiles", [], (row) => row.id)
      expect(publish).toHaveBeenCalledExactlyOnceWith([])
      expect(registry.collections.profiles.size).toBe(0)
      expect(registry.queryClient.getQueryData(key)).toEqual([])
    } finally {
      unsubscribe()
    }
  })

  it("commits a confirmed value equal to the visible optimistic overlay before the native transaction drops it", async () => {
    const registry = owner()
    await registry.preload()
    writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Alice", discriminator: "0042" }, avatar: { avatar: null, avatarVersion: 0 } }], registry)
    const transaction = registry.dbClient.createTransaction({ mutationFn: async () => {
      writeCommunityProfilePatches([{ id: "alice", identityAbout: { name: "Alicia" } }], registry)
    } })
    transaction.mutate(() => registry.collections.profiles.update("alice", (row) => { row.name = "Alicia" }))
    await transaction.when("settled")
    expect(registry.collections.profiles.get("alice")?.name).toBe("Alicia")
    expect(registry.queryClient.getQueryData(communityKeys.communityDbCollection("viewer", "profiles"))).toMatchObject([{ id: "alice", name: "Alicia" }])
  })

  it("seeds a not-ready collection through the restore snapshot and then synchronizes", async () => {
    const registry = owner()
    const row = profileSchema.parse({
      id: "alice", name: "Alice", discriminator: "0001", avatar: "A", avatarVersion: 1,
    })
    expect(registry.collections.profiles.status).not.toBe("ready")
    writeCommunityCollectionRows(registry, "profiles", [row], (profile) => profile.id)
    expect(registry.queryClient.getQueryData(
      communityKeys.communityDbCollection("viewer", "profiles"),
    )).toEqual([row])

    await registry.preload()
    expect(registry.collections.profiles.get("alice")).toMatchObject(row)
    writeCommunityCollectionRows(registry, "profiles", [{ ...row, name: "Alicia" }], (profile) => profile.id)
    expect(registry.collections.profiles.get("alice")?.name).toBe("Alicia")
  })

  it("caches collectionRows reads with zero redundant safeParse calls and invalidates cleanly on mutation", async () => {
    const registry = owner()
    await registry.preload()
    const rows = Array.from({ length: 15 }, (_, i) =>
      profileSchema.parse({ id: `u_${i}`, name: `User ${i}`, discriminator: String(1000 + i), avatar: null, avatarVersion: 0 }),
    )
    await writeCommunityCollectionChanges(registry, "profiles", rows)
    expect(readCommunityCollectionRows(registry, "profiles")).toHaveLength(15)

    const safeParseSpy = vi.spyOn(communityCollectionSchemas.profiles, "safeParse")
    for (let i = 0; i < 10; i += 1) {
      expect(readCommunityCollectionRows(registry, "profiles")).toHaveLength(15)
    }
    expect(safeParseSpy).toHaveBeenCalledTimes(0)

    await writeCommunityCollectionChanges(registry, "profiles", [{ ...rows[0]!, name: "Updated 0" }])
    const afterMutation = readCommunityCollectionRows(registry, "profiles")
    expect(afterMutation.find((r) => r.id === "u_0")?.name).toBe("Updated 0")
    // Only the 1 mutated row (at most) may be parsed; the 14 unchanged rows hit the per-row WeakMap cache.
    expect(safeParseSpy.mock.calls.length).toBeLessThanOrEqual(1)
    const callsAfterFirstPostWriteRead = safeParseSpy.mock.calls.length
    for (let i = 0; i < 5; i += 1) {
      expect(readCommunityCollectionRows(registry, "profiles")).toHaveLength(15)
    }
    expect(safeParseSpy).toHaveBeenCalledTimes(callsAfterFirstPostWriteRead)
  })

  it("drops stale liveIndexes when an interleaved same-length setQueryData races with writeBatch completion (P1-3)", async () => {
    const registry = owner()
    await registry.preload()
    const p1 = profileSchema.parse({ id: "u_1", name: "One", discriminator: "0001", avatar: null, avatarVersion: 0 })
    const p2 = profileSchema.parse({ id: "u_2", name: "Two", discriminator: "0002", avatar: null, avatarVersion: 0 })
    await writeCommunityCollectionChanges(registry, "profiles", [p1, p2])
    // Warm liveIndexes
    expect(readCommunityCollectionRow(registry, "profiles", "u_1")?.name).toBe("One")

    // Kick off a writeBatch without awaiting yet, then interleave a same-length out-of-band setQueryData
    const pendingWrite = writeCommunityCollectionChanges(registry, "profiles", [{ ...p1, name: "One-Batch" }])
    const queryKey = communityKeys.communityDbCollection("viewer", "profiles")
    registry.queryClient.setQueryData(queryKey, [
      { ...p1, name: "One-Interleaved" },
      { ...p2, name: "Two-Interleaved" },
    ])
    await pendingWrite

    // Must observe the interleaved rows, never stale liveIndexes entries
    expect(readCommunityCollectionRow(registry, "profiles", "u_1")?.name).toBe("One-Interleaved")
    expect(readCommunityCollectionRow(registry, "profiles", "u_2")?.name).toBe("Two-Interleaved")
  })

  it("reads live QueryCache collection data via pre-hashed keys across empty, updated, removed, and multi-scope registries", async () => {
    const clientA = new QueryClient()
    const clientB = new QueryClient()
    const registryA = createCommunityDbRegistry(clientA, "viewer-a")
    const registryB = createCommunityDbRegistry(clientB, "viewer-b")
    owners.push(registryA, registryB)
    await Promise.all([registryA.preload(), registryB.preload()])

    const getQueryDataSpyA = vi.spyOn(clientA, "getQueryData")
    const getQueryDataSpyB = vi.spyOn(clientB, "getQueryData")
    const defaultOptionsSpyB = vi.spyOn(clientB, "defaultQueryOptions")

    // Empty/missing initially.
    expect(readCommunityCollectionRows(registryA, "profiles")).toEqual([])
    expect(readCommunityCollectionRow(registryA, "profiles", "u_1")).toBeUndefined()

    const rowA = profileSchema.parse({ id: "u_1", name: "Alice A", discriminator: "0001", avatar: null, avatarVersion: 0 })
    const rowB = profileSchema.parse({ id: "u_1", name: "Alice B", discriminator: "0002", avatar: null, avatarVersion: 0 })
    await writeCommunityCollectionChanges(registryA, "profiles", [rowA])
    await writeCommunityCollectionChanges(registryB, "profiles", [rowB])

    expect(readCommunityCollectionRow(registryA, "profiles", "u_1")?.name).toBe("Alice A")
    expect(readCommunityCollectionRow(registryB, "profiles", "u_1")?.name).toBe("Alice B")
    expect(readCommunityCollectionRows(registryA, "profiles")).toEqual([rowA])
    expect(readCommunityCollectionRows(registryB, "profiles")).toEqual([rowB])

    // Updates and removals reflect live QueryCache state immediately.
    await writeCommunityCollectionChanges(registryA, "profiles", [{ ...rowA, name: "Alice A2" }])
    expect(readCommunityCollectionRow(registryA, "profiles", "u_1")?.name).toBe("Alice A2")
    await writeCommunityCollectionChanges(registryA, "profiles", [], ["u_1"])
    expect(readCommunityCollectionRow(registryA, "profiles", "u_1")).toBeUndefined()
    expect(readCommunityCollectionRows(registryA, "profiles")).toEqual([])
    expect(readCommunityCollectionRow(registryB, "profiles", "u_1")?.name).toBe("Alice B")

    // Hot reads bypass QueryClient.getQueryData and reuse the cached hash (zero extra defaultQueryOptions calls).
    expect(getQueryDataSpyA).not.toHaveBeenCalled()
    expect(getQueryDataSpyB).not.toHaveBeenCalled()
    defaultOptionsSpyB.mockClear()
    for (let i = 0; i < 5; i += 1) {
      expect(readCommunityCollectionRow(registryB, "profiles", "u_1")?.name).toBe("Alice B")
      expect(readCommunityCollectionRows(registryB, "profiles")).toEqual([rowB])
    }
    expect(getQueryDataSpyB).not.toHaveBeenCalled()
    expect(defaultOptionsSpyB).not.toHaveBeenCalled()
  })

  it("skips republishing deep-equal nested arrays and detects nested array/object edits", async () => {
    const registry = owner()
    await registry.preload()
    const key = communityKeys.communityDbCollection(registry.scopeId, "messages")
    const query = registry.queryClient.getQueryCache().find({ queryKey: key, exact: true })
    expect(query).toBeDefined()
    const attachments = [{
      id: "att-1",
      name: "doc.txt",
      url: "/doc.txt",
      thumbnailUrl: null,
      contentType: "text/plain",
      sizeBytes: 128,
      width: null,
      height: null,
    }]
    const embeds = [{ title: "Doc", description: "Initial" }]
    const message = messageResourceFixture({
      id: "m-nested",
      channelId: "ch-1",
      seq: 1,
      authorId: "peer",
      authorName: "Peer",
      authorAvatar: null,
      authorAvatarVersion: 0,
      content: "hello",
      createdAt: "2026-08-07T10:00:00.000Z",
      attachments,
      embeds,
    })
    await writeCommunityCollectionChanges(registry, "messages", [message])
    const publish = vi.fn()
    const unsubscribe = registry.queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.query === query) publish()
    })
    try {
      await writeCommunityCollectionChanges(registry, "messages", [{
        ...message,
        attachments: attachments.map((item) => ({ ...item })),
        embeds: embeds.map((item) => ({ ...item })),
      }])
      expect(publish).not.toHaveBeenCalled()

      await writeCommunityCollectionChanges(registry, "messages", [{
        ...message,
        embeds: [{ title: "Doc", description: "Updated" }],
      }])
      expect(publish).toHaveBeenCalledTimes(1)

      await writeCommunityCollectionChanges(registry, "messages", [{
        ...message,
        embeds: [{ title: "Doc", description: "Updated" }, { title: "Second" }],
      }])
      expect(publish).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
  })
})
