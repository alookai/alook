import { dmListRowFixture, channelResourceFixture, profileResourceFixture } from "@/test/community-resource-fixtures"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONVERSATION_ANCHOR_MISSING, type CommunityConversationEntryRead } from "@alook/shared"
import { ApiError } from "@/lib/errors"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken, projectCommunityWsEventToDb, publishCommunityLiveSnapshot } from "@/lib/community-db/sync"
import { retireCommunityAccount } from "../account-cache-lifecycle"
import { assessConversationScope, CONVERSATION_ENTRY_DEFAULT_STALE_TIME_MS, CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS, contiguousWindowLatestSeq, conversationEntryOptions, currentConversationReadState, deriveLocalConversationNewBoundary, findConversationDisplayWindow, findConversationEntryWindow, getInFlightConversationEntryCutoff, getQualifiedConversationScope, publishConversationEntry } from "./conversation-entry"
import type { ChannelRow } from "@/lib/community-db/schema"
import type { MessageWindowData } from "../messages/message-window"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async (original) => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: (...args: unknown[]) => load(...args) }))
beforeEach(() => { load.mockReset() })

import { conversationEntryFixture as entry, conversationEntryTarget as target, dmConversationEntryFixture, forumConversationEntryFixture } from "@/test/conversation-entry-fixtures"

describe("conversation entry canonical publication", () => {
  it("shares the qualified display and landing window through unrelated profile changes", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const scope = getQualifiedConversationScope(client, target)!
    const first = findConversationDisplayWindow(client, target, scope)
    expect(first).toBeDefined()
    expect(findConversationEntryWindow(client, target, scope, value.readState)).toBe(first)
    const profiles = [...registry.collections.profiles.values(), profileResourceFixture({ id: "unrelated" })]
    await writeCommunityCollectionRows(registry, "profiles", profiles, row => row.id)
    expect(findConversationDisplayWindow(client, target, scope)).toBe(first)
    await writeCommunityCollectionRows(registry, "profiles", [], row => row.id)
    expect(findConversationDisplayWindow(client, target, scope)).toBeUndefined()
  })

  it("preserves a qualified window after actual native Query garbage collection removes its entry", async () => {
    vi.useFakeTimers()
    try {
      const { client } = await createCommunityQueryOwner()
      load.mockResolvedValue(entry())
      const options = { ...conversationEntryOptions(client, target), gcTime: 1 }
      const resource = await client.query(options)
      const window = client.getQueryData(resource.windowKey)
      await vi.advanceTimersByTimeAsync(2)
      expect(client.getQueryData(options.queryKey)).toBeUndefined()
      expect(client.getQueryData(resource.windowKey)).toBe(window)
      const scope = getQualifiedConversationScope(client, target)!
      expect(findConversationEntryWindow(client, target, scope, currentConversationReadState(client, "c1"))?.key).toEqual(resource.windowKey)
    } finally { vi.useRealTimers() }
  })

  it.each(["missing", "pending", "archived", "foreign", "parent-missing", "parent-foreign", "retired"] as const)("rejects a %s cache closure without deleting its retained message window", async condition => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    if (condition.startsWith("parent")) {
      value.channel = { ...value.channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
      value.parent = { ...entry().channel, id: "parent" }
      value.surfaceReceipt = { channelId: "c1", surfaceKind: "thread" }
    }
    const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const before = client.getQueryData(resource.windowKey)
    const channels = communityKeys.communityDbCollection("viewer", "channels")
    if (condition === "retired") registry.runtime.lifecycle.setState(state => ({ active: false, generation: state.generation + 1 }))
    else await writeCommunityCollectionRows(registry, "channels", (client.getQueryData<ChannelRow[]>(channels) ?? []).flatMap(row => {
      if (condition === "missing" && row.id === "c1" || condition === "parent-missing" && row.id === "parent") return []
      if (row.id === "c1") return [{ ...row, ...(condition === "pending" ? { pending: true } : {}), ...(condition === "archived" ? { archived: true } : {}),
        ...(condition === "foreign" ? { serverId: "foreign" } : {}) }]
      return [{ ...row, ...(condition === "parent-foreign" ? { serverId: "foreign" } : {}) }]
    }), row => row.id)
    expect(getQualifiedConversationScope(client, target)).toBeUndefined()
    expect(assessConversationScope(client, target).reason).not.toBe("qualified")
    expect(client.getQueryData(resource.windowKey)).toBe(before)
  })

  it("cancels an entry before response delivery and refuses an ignored-abort late body", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    let resolve!: (value: CommunityConversationEntryRead) => void
    load.mockReturnValue(new Promise<CommunityConversationEntryRead>(done => { resolve = done }))
    const options = conversationEntryOptions(client, target)
    const pending = client.query(options).catch(error => error)
    await client.cancelQueries({ queryKey: options.queryKey, exact: true })
    resolve(entry())
    await pending
    await Promise.resolve()
    expect(registry.collections.messages.has("m1")).toBe(false)
    expect(getQualifiedConversationScope(client, target)).toBeUndefined()
  })

  it.each(["text", "dm", "forum", "thread"] as const)("qualifies the canonical %s closure after every short-lived entry is removed", async kind => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = kind === "dm" ? dmConversationEntryFixture() : kind === "forum" ? forumConversationEntryFixture() : entry()
    if (kind === "thread") {
      value.channel = { ...value.channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
      value.parent = { ...entry().channel, id: "parent" }
      value.surfaceReceipt = { channelId: "c1", surfaceKind: "thread" }
    }
    const destination = { channelId: "c1", serverId: value.channel.serverId }
    const options = conversationEntryOptions(client, destination)
    const resource = await publishConversationEntry(client, destination, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    client.setQueryData(options.queryKey, resource)
    client.removeQueries({ queryKey: communityKeys.conversationEntries("c1") })
    const scope = getQualifiedConversationScope(client, destination)
    expect(scope).toBeDefined()
    expect(scope).not.toHaveProperty("access")
    expect(findConversationDisplayWindow(client, destination, scope!)?.key).toEqual(resource.windowKey)
    expect(findConversationEntryWindow(client, destination, scope!, value.readState)?.key).toEqual(resource.windowKey)
    registry.runtime.ws.actions.revokeChannelAccess(destination.serverId, "c1")
    expect(getQualifiedConversationScope(client, destination)).toBeUndefined()
  })

  it("rejects residual entities without viewer access and retires the same cache on an account change", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    await publishConversationEntry(client, target, entry(), { token: captureCommunityLiveSnapshotToken(client, "c1") })
    expect(getQualifiedConversationScope(client, target)).toBeDefined()
    const key = communityKeys.communityDbCollection("viewer", "channelMemberships")
    const rows = client.getQueryData(key)
    await writeCommunityCollectionRows(registry, "channelMemberships", [], (row: { id: string }) => row.id)
    expect(getQualifiedConversationScope(client, target)).toBeUndefined()
    expect(registry.collections.messages.has("m1")).toBe(true)
    client.setQueryData(key, rows)
    registry.runtime.ws.actions.activateProfileAccount("other")
    expect(getQualifiedConversationScope(client, target)).toBeUndefined()
  })

  it.each(["history", "newer-pages"] as const)("displays a complete %s cache without granting ordinary tail or explicit target coverage", async kind => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    const initialTarget = kind === "history" ? { ...target, anchorMessageId: "m1" } : target
    if (kind === "history") value.selection = { reason: "explicit_anchor", anchorMessageId: "m1" }
    const resource = await publishConversationEntry(client, initialTarget, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    client.setQueryData<MessageWindowData>(resource.windowKey, data => data && ({ ...data,
      pages: data.pages.map(page => ({ ...page, hasMoreNewer: true })),
    }))
    const scope = getQualifiedConversationScope(client, target)!
    expect(findConversationDisplayWindow(client, target, scope)?.key).toEqual(resource.windowKey)
    expect(findConversationEntryWindow(client, target, scope, value.readState)).toBeUndefined()
    const selected = { ...target, anchorMessageId: "elsewhere" }
    expect(findConversationDisplayWindow(client, selected, scope)?.key).toEqual(resource.windowKey)
    expect(findConversationEntryWindow(client, selected, scope, value.readState)).toBeUndefined()
    client.removeQueries({ queryKey: communityKeys.channelMessages("c1") })
    expect(registry.collections.messages.has("m1")).toBe(true)
    expect(findConversationDisplayWindow(client, target, scope)).toBeUndefined()
  })

  it.each([false, true])("delivers entry while reconciliation is held and preserves its own result after repair failure=%s", async fail => {
    const { client, registry } = await createCommunityQueryOwner()
    const options = conversationEntryOptions(client, target)
    load.mockResolvedValueOnce(entry())
    const previous = await client.query(options)
    const before = client.getQueryData(previous.windowKey)
    const next = entry()
    next.page = { ...next.page, latestSeq: 2, hasMoreNewer: true, newerCursor: "next" }
    let resolve!: (value: unknown) => void
    let reject!: (error: unknown) => void
    const held = new Promise((yes, no) => { resolve = yes; reject = no })
    load.mockImplementation((url: string) => url.includes("entry=1") ? Promise.resolve(next) : held)
    const delivered = await client.query({ ...options, staleTime: 0 })
    const repairKey = [...previous.windowKey, "reconcile"]
    expect(delivered).toMatchObject({ channelId: "c1", readStateRevision: 4 })
    expect(client.getQueryState(options.queryKey)?.status).toBe("success")
    expect(client.getQueryState(repairKey)?.fetchStatus).toBe("fetching")
    expect(client.getQueryData(previous.windowKey)).toBe(before)
    const repair = client.getQueryCache().find({ queryKey: repairKey, exact: true })!.promise!.catch(error => error)
    if (fail) reject(new Error("held repair failed"))
    else resolve({ profiles: next.profiles, messages: [{ ...next.messages[0], id: "m2", seq: 2 }], latestSeq: 2, hasMoreNewer: false })
    await repair
    expect(client.getQueryState(options.queryKey)?.status).toBe("success")
    expect(client.getQueryState(repairKey)?.status).toBe(fail ? "error" : "success")
    expect(registry.collections.messages.has("m2")).toBe(!fail)
  })

  it.each(["missing-body", "mismatched-params"] as const)("does not repair the fresh entry selected over a %s window before its reader requests pages", async defect => {
    const { client } = await createCommunityQueryOwner()
    const previous = await publishConversationEntry(client, target, entry(), { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const retained = client.getQueryData<MessageWindowData>(previous.windowKey)!
    client.setQueryData(previous.windowKey, defect === "missing-body"
      ? { ...retained, pages: retained.pages.map(page => ({ ...page, messages: [{ id: "not-a-cached-member", seq: 2 }] })) }
      : { ...retained, pageParams: [] })
    const fresh = entry()
    fresh.page = { ...fresh.page, latestSeq: 2, hasMoreNewer: true, newerCursor: "next" }
    load.mockImplementation((url: string) => url.includes("entry=1") ? Promise.resolve(fresh) : Promise.reject(new Error("Fresh landing must wait for its reader")))
    const resource = await client.query({ ...conversationEntryOptions(client, target), retry: false })
    await client.getQueryCache().find({ queryKey: [...resource.windowKey, "reconcile"], exact: true })?.promise
    expect(load).toHaveBeenCalledOnce()
    expect(client.getQueryData<MessageWindowData>(resource.windowKey)?.pages[0].messages.map(message => message.id)).toEqual(["m1"])
    expect(client.getQueryData<MessageWindowData>(resource.windowKey)?.pageParams).toEqual([{ mode: "newest" }])
  })

  it("keeps one failed DM verification attempt local until an explicit retry", async () => {
    const { client } = await createCommunityQueryOwner()
    const temporary = new ApiError("temporary", 503)
    const missing = new ApiError("missing", 404)
    load.mockRejectedValueOnce(temporary).mockRejectedValueOnce(missing)
    const options = conversationEntryOptions(client, { channelId: "missing-dm", serverId: null })
    await expect(client.query({ ...options, select: undefined })).rejects.toBe(temporary)
    expect(load).toHaveBeenCalledOnce()
    await expect(client.query({ ...options, select: undefined })).rejects.toBe(missing)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it("publishes and reuses the actual forum window without a second messages or threads body cache", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    load.mockResolvedValue(forumConversationEntryFixture())
    const resource = await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(resource.windowKey).toEqual(communityKeys.forumFeed("c1", null))
    const window = client.getQueryData(resource.windowKey)
    expect(JSON.stringify(window)).not.toContain("Body")
    expect(window).toMatchObject({ pages: [{ threads: [{ id: "t1", openerMessageId: "m1" }] }], pageParams: [null] })
    expect(registry.collections.messages.get("m1")?.content).toBe("Body")
    expect(registry.collections.channels.get("t1")).toMatchObject({ parentChannelId: "c1" })
    expect(client.getQueryCache().findAll({ queryKey: communityKeys.channelMessages("c1") })).toHaveLength(0)
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(load).toHaveBeenCalledOnce()
  })

  it.each(["child-missing", "child-type", "child-server", "child-parent", "opener-missing", "opener-channel"] as const)("rejects a cached Forum display window with %s without refreshing its qualification", async invalid => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = forumConversationEntryFixture()
    const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const scope = getQualifiedConversationScope(client, target)!
    expect(findConversationDisplayWindow(client, target, scope)?.key).toEqual(resource.windowKey)
    if (invalid === "child-missing") await registry.collections.channels.utils.writeDelete("t1")
    else if (invalid.startsWith("child-")) {
      const child = registry.collections.channels.get("t1")!
      await writeCommunityCollectionRows(registry, "channels", Array.from(registry.collections.channels.values()).map(row => row.id === child.id ? { ...row,
        ...(invalid === "child-type" ? { type: "text" as const } : {}),
        ...(invalid === "child-server" ? { serverId: "other" } : {}),
        ...(invalid === "child-parent" ? { parentChannelId: "other" } : {}),
      } : row), row => row.id)
    } else if (invalid === "opener-missing") await registry.collections.messages.utils.writeDelete("m1")
    else {
      const opener = registry.collections.messages.get("m1")!
      await writeCommunityCollectionRows(registry, "messages", Array.from(registry.collections.messages.values()).map(row => row.id === opener.id ? { ...row, channelId: "other" } : row), row => row.id)
    }
    expect(getQualifiedConversationScope(client, target)).toBeDefined()
    expect(findConversationDisplayWindow(client, target, scope)).toBeUndefined()
    expect(load).not.toHaveBeenCalled()
  })
  it.each(["empty-query", "failed-query", "empty-pages", "mismatched-params"] as const)("installs the real first window over %s for text and forum", async state => {
    for (const forum of [false, true]) {
      const { client } = await createCommunityQueryOwner()
      const value = forum ? forumConversationEntryFixture() : entry()
      const key = forum ? communityKeys.forumFeed("c1", null) : communityKeys.channelMessagesWindow("c1", { mode: "newest" })
      client.getQueryCache().build(client, { queryKey: key })
      if (state === "failed-query") await expect(client.query({ queryKey: key, queryFn: () => Promise.reject(new Error("first read failed")), retry: false, select: undefined })).rejects.toThrow("first read failed")
      if (state === "empty-pages") client.setQueryData(key, { pages: [], pageParams: [] })
      if (state === "mismatched-params") client.setQueryData(key, { pages: [forum ? { threads: [] } : { messages: [] }], pageParams: [] })
      const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
      expect(client.getQueryData<{ pages: unknown[] }>(key)?.pages).toHaveLength(1)
      expect(findConversationEntryWindow(client, target, resource, value.readState)?.key).toEqual(key)
    }
  })

  it("reconciles page 0 of a valid multipage forum feed when page 0 cursor matches pageParams[1]", async () => {
    const { client } = await createCommunityQueryOwner()
    const key = communityKeys.forumFeed("c1", null)
    const initial = forumConversationEntryFixture()
    await publishConversationEntry(client, target, initial, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const previous = {
      pages: [
        { serverId: "s1", parentType: "forum", threads: [], hasMore: true, nextCursor: "older" },
        { serverId: "s1", parentType: "forum", threads: [{ id: "t1", openerMessageId: "m1", participantIds: [] }], hasMore: false },
      ],
      pageParams: [null, "older"],
    }
    client.setQueryData(key, previous)
    const fresh = forumConversationEntryFixture()
    const secondOpener = { ...fresh.forumFeed!.included.messages[0], id: "m2", seq: 2, content: "Second post", createdAt: "2026-10-01T00:00:02.000Z" }
    const secondThread = { ...fresh.forumFeed!.threads[0], id: "t2", parentMessageId: "m2", name: "Second post", createdAt: "2026-10-01T00:00:02.000Z" }
    fresh.forumFeed = {
      ...fresh.forumFeed!,
      threads: [secondThread, fresh.forumFeed!.threads[0]],
      included: { ...fresh.forumFeed!.included, messages: [secondOpener, fresh.forumFeed!.included.messages[0]] },
      page: { hasMore: true, nextCursor: "older" },
    }
    const resource = await publishConversationEntry(client, target, fresh, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    expect(client.getQueryData(key)).toEqual({
      pages: [
        {
          serverId: "s1",
          parentType: "forum",
          threads: [
            { id: "t2", openerMessageId: "m2", participantIds: [] },
            { id: "t1", openerMessageId: "m1", participantIds: [] },
          ],
          hasMore: true,
          nextCursor: "older",
        },
        { serverId: "s1", parentType: "forum", threads: [], hasMore: false },
      ],
      pageParams: [null, "older"],
    })
    expect(findConversationEntryWindow(client, target, resource, fresh.readState)?.key).toEqual(key)
  })

  it.each(["cursor-shifted", "shrunk"] as const)("resets a multipage forum feed to fresh page 0 when %s", async reason => {
    const { client } = await createCommunityQueryOwner()
    const key = communityKeys.forumFeed("c1", null)
    const initial = forumConversationEntryFixture()
    await publishConversationEntry(client, target, initial, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const previous = {
      pages: [
        { serverId: "s1", parentType: "forum", threads: [], hasMore: true, nextCursor: "older" },
        { serverId: "s1", parentType: "forum", threads: [{ id: "t1", openerMessageId: "m1", participantIds: [] }], hasMore: false },
      ],
      pageParams: [null, "older"],
    }
    client.setQueryData(key, previous)
    const fresh = forumConversationEntryFixture()
    const secondOpener = { ...fresh.forumFeed!.included.messages[0], id: "m2", seq: 2, content: "Second post", createdAt: "2026-10-01T00:00:02.000Z" }
    const secondThread = { ...fresh.forumFeed!.threads[0], id: "t2", parentMessageId: "m2", name: "Second post", createdAt: "2026-10-01T00:00:02.000Z" }
    fresh.forumFeed = {
      ...fresh.forumFeed!,
      threads: [secondThread],
      included: { ...fresh.forumFeed!.included, messages: [secondOpener] },
      page: reason === "cursor-shifted"
        ? { hasMore: true, nextCursor: "newer-boundary" }
        : { hasMore: false, nextCursor: null },
    }
    const resource = await publishConversationEntry(client, target, fresh, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    expect(client.getQueryData(key)).toEqual({
      pages: [
        {
          serverId: "s1",
          parentType: "forum",
          threads: [{ id: "t2", openerMessageId: "m2", participantIds: [] }],
          hasMore: reason === "cursor-shifted",
          ...(reason === "cursor-shifted" ? { nextCursor: "newer-boundary" } : {}),
        },
      ],
      pageParams: [null],
    })
    expect(findConversationEntryWindow(client, target, resource, fresh.readState)?.key).toEqual(key)
  })

  it("refreshes a stale cached forum feed on entry=1 and marks entry stale when attention seq is ahead", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const initial = forumConversationEntryFixture()
    load.mockResolvedValueOnce(initial)
    const options = conversationEntryOptions(client, target)
    await client.query({ ...options, select: undefined })
    expect(load).toHaveBeenCalledOnce()

    // Within staleTime without newer attention, cached forum entry is reused without refetch.
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(load).toHaveBeenCalledOnce()

    // When Inbox attention reports a newer unread opener seq, forum entry becomes stale immediately.
    await writeCommunityCollectionRows(registry, "attentionScopes", [{
      scopeId: "c1",
      channelId: "c1",
      serverId: "s1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 2,
      lastAttentionSeq: 2,
      attentionCount: 1,
    }], (row) => row.scopeId)

    const updated = forumConversationEntryFixture()
    const secondOpener = { ...updated.forumFeed!.included.messages[0], id: "m2", seq: 2, content: "New post", createdAt: "2026-10-01T00:00:02.000Z" }
    const secondThread = { ...updated.forumFeed!.threads[0], id: "t2", parentMessageId: "m2", name: "New post", createdAt: "2026-10-01T00:00:02.000Z" }
    updated.forumFeed = {
      ...updated.forumFeed!,
      threads: [secondThread, updated.forumFeed!.threads[0]],
      included: { ...updated.forumFeed!.included, messages: [secondOpener, updated.forumFeed!.included.messages[0]] },
    }
    load.mockResolvedValueOnce(updated)
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(load).toHaveBeenCalledTimes(2)
    expect(client.getQueryData<{ pages: Array<{ threads: Array<{ id: string; openerMessageId: string | null }> }> }>(communityKeys.forumFeed("c1", null))?.pages[0]?.threads.map(t => t.openerMessageId)).toEqual(["m2", "m1"])
  })

  it("publishes a cold DM peer closure without another directory or message body cache", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    load.mockResolvedValue(dmConversationEntryFixture())
    const result = await client.query({ ...conversationEntryOptions(client, { channelId: "c1", serverId: null }), select: undefined })
    expect(registry.collections.channelMemberships.get("c1:peer:access")).toMatchObject({ userId: "peer", relation: "access" })
    expect(registry.collections.profiles.get("peer")).toMatchObject({ name: "Peer", avatarVersion: 5 })
    expect(client.getQueryData(communityKeys.dms())).toBeUndefined()
    const { proof: _proof, ...references } = result
    expect(JSON.stringify(references)).not.toContain('"name":"Peer"')
    expect(load).toHaveBeenCalledOnce()
  })

  it("does not overwrite a newer WS peer name or avatar with the original entry snapshot", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const token = captureCommunityLiveSnapshotToken(client, "c1")
    const { writeCommunityProfilePatches } = await import("../social/profile-seed")
    writeCommunityProfilePatches([{ id: "peer", identityAbout: { name: "Current", discriminator: "0042" }, avatar: { avatar: "new-avatar", avatarVersion: 8 } }], registry, { event: true })
    await publishConversationEntry(client, { channelId: "c1", serverId: null }, dmConversationEntryFixture(), { token })
    expect(registry.collections.profiles.get("peer")).toMatchObject({ name: "Current", avatar: "new-avatar", avatarVersion: 8 })
  })

  it("keeps a freshly verified DM when an older full directory response omits it", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const previous = captureCommunityLiveSnapshotToken(client)
    await publishConversationEntry(client, { channelId: "c1", serverId: null }, dmConversationEntryFixture(), { token: captureCommunityLiveSnapshotToken(client, "c1") })
    await publishCommunityLiveSnapshot(client, { snapshot: { kind: "dms", data: { conversations: [] } }, proof: { kind: "structural", token: previous, signal: undefined } })
    expect(registry.collections.channels.get("c1")).toMatchObject({ type: "dm" })
    expect(registry.collections.channelMemberships.get("c1:peer:access")).toBeDefined()
    await publishCommunityLiveSnapshot(client, { snapshot: { kind: "dms", data: { conversations: [] } }, proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined } })
    expect(registry.collections.channels.get("c1")).toBeUndefined()
  })

  it("keeps a structural directory from creating a second reading-proof cache", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    await publishCommunityLiveSnapshot(client, { snapshot: { kind: "dms", data: { conversations: [dmListRowFixture({ id: "dm", userId: "peer", name: "Peer", discriminator: "0042", avatar: "P", avatarVersion: 0, status: "offline", preview: "" })] } }, proof: { kind: "structural", token: captureCommunityLiveSnapshotToken(client), signal: undefined } })
    expect(registry.collections.channels.has("dm")).toBe(true)
    expect(client.getQueryCache().findAll({ queryKey: communityKeys.conversationEntries("dm") })).toEqual([])
  })

  it("loads identity, permission, pointer and first window in one native Query and reuses its qualified result", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    load.mockResolvedValue(entry())
    const resource = await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(load).toHaveBeenCalledOnce()
    expect(load).toHaveBeenCalledWith("/api/community/channels/c1/messages?entry=1&window=tail&includeRefs=1", expect.objectContaining({
      authenticationAccount: "viewer", signal: expect.any(AbortSignal), headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
    }))
    expect(registry.collections.channels.get("c1")).toMatchObject({ name: "Channel" })
    expect(registry.collections.messages.get("m1")).toMatchObject({ content: "Body" })
    expect(registry.collections.readStates.get("c1")).toMatchObject({ lastReadSeq: 1, observedRevision: 4 })
    expect(registry.collections.readStateClock.get("account")).toBeUndefined()
    const window = client.getQueryData<MessageWindowData>(resource.windowKey)!
    expect(window.pageParams).toEqual([{ mode: "newest" }])
    expect(window.pages[0].messages).toEqual([{ id: "m1", seq: 1 }])
    expect(JSON.stringify(window)).not.toContain("Body")
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(load).toHaveBeenCalledOnce()
    await expect(client.query({ ...conversationEntryOptions(client, { ...target, serverId: "foreign" }), retry: false, select: undefined })).rejects.toThrow("target mismatch")
    expect(load).toHaveBeenCalledTimes(2)
    load.mockClear()
    registry.runtime.ws.actions.beginChannelMembershipChange("s1", "c1")
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(load).toHaveBeenCalledOnce()
  })

  it("keeps the pages and pageParams of an existing matching historical window", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const { ingestMessages } = await import("@/lib/community-db/sync")
    const { writeCommunityProfilePatches, communityUserProfilePatch } = await import("../social/profile-seed")
    const value = entry()
    writeCommunityProfilePatches(value.profiles.map(profile => communityUserProfilePatch(profile.id, profile)), registry)
    ingestMessages(registry, "c1", [{ ...value.messages[0], id: "history", seq: 0 }])
    const key = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m1" })
    const previous: MessageWindowData = {
      pages: [{ messages: [{ id: "m1", seq: 1 }] }, { messages: [{ id: "history", seq: 0 }] }],
      pageParams: [{ mode: "anchor", anchor: "m1" }, { mode: "older", cursor: "old" }],
    }
    client.setQueryData(key, previous)
    await publishConversationEntry(client, target, entry(), { token: captureCommunityLiveSnapshotToken(client, "c1") })
    expect(client.getQueryData(key)).toBe(previous)
  })

  it.each([true, false])("preserves an explicit window when cached target coverage=%s has no new member proof to apply", async covered => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    value.selection = { reason: "explicit_anchor", anchorMessageId: "m1" }
    const selected = { ...target, anchorMessageId: "m1" }
    const resource = await publishConversationEntry(client, selected, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const other = { ...value.messages[0], id: "m2", seq: 2 }
    await writeCommunityCollectionRows(registry, "messages", [...registry.collections.messages.values(), other], row => row.id)
    const previous: MessageWindowData = {
      pages: [{ messages: [{ id: covered ? "m1" : "m2", seq: covered ? 1 : 2 }], hasMoreOlder: true, olderCursor: "history" }],
      pageParams: [{ mode: "newer", cursor: "retained-page" }],
    }
    const retained = client.setQueryData(resource.windowKey, previous)
    await publishConversationEntry(client, selected, { ...value, messages: covered ? value.messages : [] }, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    expect(client.getQueryData(resource.windowKey)).toBe(retained)
  })

  it("keeps an explicit missing anchor local to its window and does not retire readable history", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    await publishConversationEntry(client, target, entry(), { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const missing = new ApiError("anchor not found", 404, [COMMUNITY_CONVERSATION_ANCHOR_MISSING])
    load.mockRejectedValue(missing)
    await expect(client.query({ ...conversationEntryOptions(client, { ...target, anchorMessageId: "missing" }), select: undefined })).rejects.toBe(missing)
    expect(load).toHaveBeenCalledOnce()
    expect(registry.runtime.ws.actions.isChannelAccessRevoked("c1", "s1")).toBe(false)
    expect(registry.collections.messages.get("m1")?.content).toBe("Body")
  })

  it.each(["revoke", "delete", "retired-owner"])("rejects a late seed after %s without recapturing permission", async (reason) => {
    const { client, registry } = await createCommunityQueryOwner()
    const original = captureCommunityLiveSnapshotToken(client, "c1")
    if (reason === "retired-owner") retireCommunityAccount(registry)
    else if (reason === "delete") projectCommunityWsEventToDb(client, { type: "community:channel.delete", serverId: "s1", channelId: "c1" })
    else registry.runtime.ws.actions.revokeChannelAccess("s1", "c1")
    expect(() => publishConversationEntry(client, target, entry(), { token: original })).toThrow(expect.objectContaining({ name: "AbortError" }))
    expect(registry.collections.messages.get("m1")).toBeUndefined()
  })

  it("does not publish a decoded response into a replaced entry Query", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    let resolve!: (value: CommunityConversationEntryRead) => void
    load.mockReturnValue(new Promise<CommunityConversationEntryRead>((settle) => { resolve = settle }))
    const options = conversationEntryOptions(client, target)
    const reading = client.query({ ...options, select: undefined }).catch((error: unknown) => error)
    const original = client.getQueryCache().find({ queryKey: options.queryKey, exact: true })!
    client.removeQueries({ queryKey: options.queryKey, exact: true })
    const replacement = client.getQueryCache().build(client, client.defaultQueryOptions(options))
    resolve(entry())
    await reading
    expect(replacement).not.toBe(original)
    expect(replacement.state.data).toBeUndefined()
    expect(registry.collections.messages.get("m1")).toBeUndefined()
  })

  it.each(["viewer", "server", "anchor"])("rejects a mismatched %s before any canonical writes", async (field) => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    if (field === "viewer") value.viewerId = "foreign"
    if (field === "server") value.channel.serverId = "foreign"
    const destination = field === "anchor" ? { ...target, anchorMessageId: "explicit" } : target
    expect(() => publishConversationEntry(client, destination, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })).toThrow("target mismatch")
    expect(registry.collections.channels.get("c1")).toBeUndefined()
    expect(registry.collections.messages.get("m1")).toBeUndefined()
  })
  it("reads canonical registry rows and clock after their transport queries are removed", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const row = { channelId: "c1", lastReadMessageId: "read", lastReadAt: "at", lastReadSeq: 7, observedRevision: 9 }
    registry.collections.readStates.utils.writeUpsert(row)
    client.removeQueries({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "readStates"), exact: true })
    const indexed = registry.collections.readStates.get("c1")
    expect(indexed).toMatchObject(row)
    expect(currentConversationReadState(client, "c1")).toBe(indexed)
    registry.collections.readStateClock.utils.writeUpsert({ id: "account", revision: 9 })
    client.removeQueries({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "readStateClock"), exact: true })
    expect(currentConversationReadState(client, "not-yet-read")).toEqual({ channelId: "not-yet-read", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0, observedRevision: 9 })
  })

  it("has no current read pointer before either a row or an account clock is known", async () => {
    const { client } = await createCommunityQueryOwner()
    expect(currentConversationReadState(client, "unknown")).toBeUndefined()
  })

  it("finds its canonical window after channel transport query eviction", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    client.removeQueries({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "channels"), exact: true })
    expect(registry.collections.channels.get("c1")).toMatchObject(value.channel)
    expect(findConversationEntryWindow(client, target, resource, value.readState)?.key).toEqual(resource.windowKey)
  })

  it("admits a missing read pointer only for its qualified newest window with no newer page", async () => {
    const { client } = await createCommunityQueryOwner()
    const value = entry()
    value.readState = { channelId: "c1", lastReadMessageId: "missing", lastReadAt: "at", lastReadSeq: 10 }
    value.selection = { reason: "tail", anchorMessageId: null }
    value.newBoundary = { afterSeq: 10, target: null }
    const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    expect(findConversationEntryWindow(client, target, resource, value.readState)?.initial).toEqual({ mode: "newest" })
    expect(findConversationEntryWindow(client, target, resource, { ...value.readState, lastReadMessageId: "newer", lastReadSeq: 11 })).toBeUndefined()
    expect(findConversationEntryWindow(client, { ...target, anchorMessageId: "explicit" }, resource, value.readState)).toBeUndefined()
    const data = client.getQueryData<MessageWindowData>(resource.windowKey)!
    client.setQueryData(resource.windowKey, { ...data, pages: data.pages.map(page => ({ ...page, hasMoreNewer: true })) })
    expect(findConversationEntryWindow(client, target, resource, value.readState)).toBeUndefined()
    client.setQueryData(resource.windowKey, data)
    const historical = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "elsewhere" })
    client.setQueryData(historical, data)
    client.removeQueries({ queryKey: resource.windowKey, exact: true })
    expect(findConversationEntryWindow(client, target, resource, value.readState)).toBeUndefined()
  })

})


it.each(["main", "opener"] as const)("validates the effective retained %s reply graph before any entry write", async location => {
  const { communityRegistrySnapshot } = await import("@/test/community-registry-snapshot")
  const { ingestMessages } = await import("@/lib/community-db/sync")
  const { communityUserProfilePatch, writeCommunityProfilePatches } = await import("../social/profile-seed")
  const { client, registry } = await createCommunityQueryOwner()
  const value = entry()
  const original = { ...value.messages[0], ...(location === "opener" ? { id: "opener", channelId: "parent" } : {}) }
  const retainedReply = { id: "prior", authorId: "prior-author", authorName: "Prior author" }
  ingestMessages(registry, original.channelId, [{ ...original, replyToId: "prior", replyTo: retainedReply }])
  const incoming = { ...original, replyToId: "prior" }
  if (location === "main") value.messages = [incoming]
  else {
    value.channel = { ...value.channel, type: "thread", parentChannelId: "parent", parentMessageId: "opener" }
    value.parent = channelResourceFixture({ id: "parent", serverId: "s1", type: "text" })
    value.opener = incoming
    value.surfaceReceipt = { channelId: "c1", surfaceKind: "thread" }
  }
  const before = communityRegistrySnapshot(registry)
  const queries = client.getQueryCache().getAll().map(query => [query.queryKey, structuredClone(query.state.data)])
  const access = structuredClone(registry.runtime.ws.get().channelAccessScopes)
  expect(() => publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })).toThrow("Retained message profile resource missing")
  expect(communityRegistrySnapshot(registry)).toEqual(before)
  expect(registry.runtime.ws.get().channelAccessScopes).toEqual(access)
  expect(client.getQueryCache().getAll().map(query => [query.queryKey, query.state.data])).toEqual(queries)
  const prior = profileResourceFixture({ id: "prior-author", name: "Prior author" })
  writeCommunityProfilePatches([communityUserProfilePatch(prior.id, prior)], registry)
  const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
  expect(registry.collections.messages.get(original.id)?.replyTo).toEqual(retainedReply)
  expect(findConversationEntryWindow(client, target, resource, value.readState)).toBeDefined()
})

describe("local New boundary derivation and cross-window lookup", () => {
  it("derives exact first peer boundary across deleted server seqs and contiguous live WS rows while rejecting gaps", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner()
    const value = entry()
    const rows = [
      { ...value.messages[0], id: "m5", seq: 5, authorId: "viewer", createdAt: "2026-10-01T00:00:05.000Z" },
      { ...value.messages[0], id: "m6", seq: 6, authorId: "viewer", createdAt: "2026-10-01T00:00:06.000Z" },
      { ...value.messages[0], id: "m7", seq: 7, authorId: "viewer", createdAt: "2026-10-01T00:00:07.000Z" },
      { ...value.messages[0], id: "m9", seq: 9, authorId: "peer", createdAt: "2026-10-01T00:00:09.000Z" },
    ]
    value.messages = rows
    value.profiles = [...value.profiles, profileResourceFixture({ id: "viewer", name: "Viewer" })]
    value.page = { olderCursor: "2026-10-01T00:00:05.000Z|m5", newerCursor: null, hasMoreOlder: true, hasMoreNewer: false, latestSeq: 9 }
    const resource = await publishConversationEntry(client, target, value, { token: captureCommunityLiveSnapshotToken(client, "c1") })
    const scope = getQualifiedConversationScope(client, target)!

    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 5)).toEqual({
      boundary: { afterSeq: 5, target: { id: "m9", channelId: "c1", seq: 9, authorId: "peer" } },
      latestSeq: 9,
      tailComplete: true,
    })
    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 4)).toBeUndefined()
    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 9)).toEqual({
      boundary: { afterSeq: 9, target: null },
      latestSeq: 9,
      tailComplete: true,
    })

    const { ingestMessages } = await import("@/lib/community-db/sync")
    const liveOwn = { ...value.messages[0], id: "m10", seq: 10, authorId: "viewer", createdAt: "2026-10-01T00:00:10.000Z" }
    const livePeer = { ...value.messages[0], id: "m11", seq: 11, authorId: "peer", createdAt: "2026-10-01T00:00:11.000Z" }
    ingestMessages(registry, "c1", [liveOwn, livePeer])
    runtime.messageStream.actions.dispatch({ kind: "channel", id: "c1", serverId: "s1" }, { type: "wsMessage", message: liveOwn })
    runtime.messageStream.actions.dispatch({ kind: "channel", id: "c1", serverId: "s1" }, { type: "wsMessage", message: livePeer })
    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 9)).toEqual({
      boundary: { afterSeq: 9, target: { id: "m11", channelId: "c1", seq: 11, authorId: "peer" } },
      latestSeq: 11,
      tailComplete: true,
    })
    expect(contiguousWindowLatestSeq(client, target, client.getQueryData<MessageWindowData>(resource.windowKey))).toEqual({
      latestSeq: 11,
      liveGap: false,
    })

    const gapPeer = { ...value.messages[0], id: "m13", seq: 13, authorId: "peer", createdAt: "2026-10-01T00:00:13.000Z" }
    ingestMessages(registry, "c1", [gapPeer])
    runtime.messageStream.actions.dispatch({ kind: "channel", id: "c1", serverId: "s1" }, { type: "wsMessage", message: gapPeer })
    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 11)).toEqual({
      boundary: { afterSeq: 11, target: null },
      latestSeq: 11,
      tailComplete: false,
    })
    expect(contiguousWindowLatestSeq(client, target, client.getQueryData<MessageWindowData>(resource.windowKey))).toEqual({
      latestSeq: 11,
      liveGap: true,
    })

    const windowData = client.getQueryData<MessageWindowData>(resource.windowKey)!
    client.setQueryData<MessageWindowData>(resource.windowKey, {
      ...windowData,
      pages: windowData.pages.map(page => ({ ...page, hasMoreNewer: true })),
    })
    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 5)).toBeUndefined()
  })

  it("prioritizes a cached newest window over a newer anchor window on ordinary tail display", async () => {
    const { client } = await createCommunityQueryOwner()
    const newestEntry = entry()
    newestEntry.messages = [{ ...newestEntry.messages[0], id: "m50", seq: 50 }]
    newestEntry.page = { olderCursor: "old50", newerCursor: null, hasMoreOlder: true, hasMoreNewer: false, latestSeq: 50 }
    const newestResource = await publishConversationEntry(client, target, newestEntry, { token: captureCommunityLiveSnapshotToken(client, "c1") })

    const anchorTarget = { ...target, anchorMessageId: "m10" }
    const anchorEntry = entry()
    anchorEntry.selection = { reason: "explicit_anchor", anchorMessageId: "m10" }
    anchorEntry.messages = [{ ...anchorEntry.messages[0], id: "m10", seq: 10, authorId: "peer" }]
    anchorEntry.page = { olderCursor: "old10", newerCursor: "new10", hasMoreOlder: true, hasMoreNewer: true, latestSeq: 50 }
    const anchorResource = await publishConversationEntry(client, anchorTarget, anchorEntry, { token: captureCommunityLiveSnapshotToken(client, "c1") })

    const now = Date.now()
    client.setQueryData(newestResource.windowKey, client.getQueryData(newestResource.windowKey), { updatedAt: now })
    client.setQueryData(anchorResource.windowKey, client.getQueryData(anchorResource.windowKey), { updatedAt: now + 5_000 })

    const scope = getQualifiedConversationScope(client, target)!
    expect(findConversationDisplayWindow(client, target, scope)?.key).toEqual(newestResource.windowKey)
    expect(findConversationDisplayWindow(client, target, anchorResource)?.key).toEqual(newestResource.windowKey)
    expect(findConversationDisplayWindow(client, anchorTarget, anchorResource)?.key).toEqual(anchorResource.windowKey)
  })

  it("reads the current read pointer live inside staleTime after cold options construction", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const options = conversationEntryOptions(client, target)
    load.mockResolvedValueOnce(entry())
    await client.query({ ...options, select: undefined })
    const query = client.getQueryCache().find({ queryKey: options.queryKey, exact: true })!
    const staleTime = options.staleTime as (q: typeof query) => number
    expect(staleTime(query)).toBe(5_000)

    await writeCommunityCollectionRows(registry, "readStates", [{
      channelId: "c1",
      lastReadMessageId: "m5",
      lastReadAt: "2026-10-01T00:05:00.000Z",
      lastReadSeq: 5,
      observedRevision: 5,
    }], row => row.channelId)
    expect(staleTime(query)).toBe(0)
  })

  it("marks entry stale when read cutoff or window tail advances past latestSeqAtEntry after live tail append", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const initial = dmConversationEntryFixture()
    initial.messages = [{ ...initial.messages[0], id: "m1", seq: 1, authorId: "peer", createdAt: "2026-10-01T00:00:01.000Z" }]
    initial.page = { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 1 }
    initial.readState = { channelId: "c1", lastReadMessageId: "m1", lastReadSeq: 1, lastReadAt: "2026-10-01T00:00:01.000Z" }
    initial.newBoundary = { afterSeq: 1, target: null }
    const dmTarget = { channelId: "c1", serverId: null }
    const options = conversationEntryOptions(client, dmTarget)
    load.mockResolvedValueOnce(initial)
    const resource = await client.query({ ...options, select: undefined })
    const query = client.getQueryCache().find({ queryKey: options.queryKey, exact: true })!
    const staleTime = options.staleTime as (q: typeof query) => number
    expect(staleTime(query)).toBe(5_000)

    // 1. Live contiguous tail append advances cachedWindow.pages[0].latestSeq without unread
    // attention or a read-pointer change: entry remains warm (no spurious refetch on switch).
    const { appendContiguousTailMessageToWindow } = await import("../messages/message-reconcile")
    const { ingestMessages } = await import("@/lib/community-db/sync")
    const livePeer = { ...initial.messages[0], id: "m2", seq: 2, authorId: "peer", createdAt: "2026-10-01T00:00:02.000Z" }
    ingestMessages(registry, "c1", [livePeer])
    expect(appendContiguousTailMessageToWindow(client, "c1", livePeer)).toBe(true)
    expect(client.getQueryData<MessageWindowData>(resource.windowKey)?.pages[0]?.latestSeq).toBe(2)
    expect(staleTime(query)).toBe(5_000)

    // 2. Once unread attention advances past latestSeqAtEntry (even though cachedWindow.latestSeq
    // already equals 2), entry becomes stale immediately until refreshed.
    await writeCommunityCollectionRows(registry, "attentionScopes", [{
      scopeId: "c1",
      serverId: null,
      channelId: "c1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 2,
      attentionCount: 0,
      lastAttentionSeq: null,
    }], row => row.scopeId)
    expect(staleTime(query)).toBe(0)

    const refreshed = {
      ...initial,
      messages: [initial.messages[0], livePeer],
      page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 2 },
      newBoundary: { afterSeq: 1, target: { id: "m2", channelId: "c1", seq: 2, authorId: "peer" } },
    }
    load.mockResolvedValueOnce(refreshed)
    await client.query({ ...options, select: undefined })
    expect(staleTime(query)).toBe(5_000)

    // 3. When read pointer advances past newBoundaryAtEntry.afterSeq (even while cached window covers it),
    // unpinned entry=1 (newAfterSeq == null) becomes stale immediately.
    await writeCommunityCollectionRows(registry, "readStates", [{
      channelId: "c1",
      lastReadMessageId: "m2",
      lastReadAt: "2026-10-01T00:00:02.000Z",
      lastReadSeq: 2,
      observedRevision: 10,
    }], row => row.channelId)
    expect(staleTime(query)).toBe(0)
  })

  it("publishes and qualifies a direct work_thread conversation entry without a peer", async () => {
    const { client } = await createCommunityQueryOwner()
    const dm = dmConversationEntryFixture()
    const workEntry: CommunityConversationEntryRead = {
      ...dm,
      peer: null,
      channel: { ...dm.channel, id: "wt1", type: "work_thread", serverId: null, name: "Fix scroll" },
      channelId: "wt1",
      access: { ...dm.access, channelId: "wt1" },
      readState: { ...dm.readState, channelId: "wt1" },
      surfaceReceipt: { channelId: "wt1", surfaceKind: "work_thread" },
      messages: dm.messages.map((m) => ({ ...m, channelId: "wt1" })),
    }
    const workTarget = { serverId: null, channelId: "wt1" } as const
    const resource = await publishConversationEntry(client, workTarget, workEntry, {
      token: captureCommunityLiveSnapshotToken(client, "wt1"),
    })
    expect(resource.channelId).toBe("wt1")
    const assessment = assessConversationScope(client, workTarget)
    expect(assessment.reason).toBe("qualified")
    expect(findConversationDisplayWindow(client, workTarget, assessment.scope!)).toBeDefined()
  })

  it("derives local New boundary on work_thread from assistant work_turn embeds only", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const dm = dmConversationEntryFixture()
    const promptMsg = {
      ...dm.messages[0],
      id: "wt-u1",
      channelId: "wt-nb",
      seq: 2,
      authorId: dm.viewerId,
      content: "User prompt",
      embeds: [],
    }
    const assistantMsg = {
      ...dm.messages[0],
      id: "wt-a1",
      channelId: "wt-nb",
      seq: 3,
      authorId: dm.viewerId,
      content: "Assistant reply",
      embeds: [{ kind: "work_turn", turnId: "t1", runtime: "claude", status: "completed", blocks: [] }],
    }
    const workEntry: CommunityConversationEntryRead = {
      ...dm,
      peer: null,
      channel: { ...dm.channel, id: "wt-nb", type: "work_thread", serverId: null, name: "Work boundary" },
      channelId: "wt-nb",
      access: { ...dm.access, channelId: "wt-nb" },
      readState: { channelId: "wt-nb", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 1 },
      page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 3 },
      newBoundary: { afterSeq: 1, target: { id: "wt-a1", channelId: "wt-nb", seq: 3, authorId: dm.viewerId } },
      surfaceReceipt: { channelId: "wt-nb", surfaceKind: "work_thread" },
      messages: [promptMsg, assistantMsg],
      profiles: [{ id: dm.viewerId, name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 }],
    }
    const workTarget = { serverId: null, channelId: "wt-nb" } as const
    await publishConversationEntry(client, workTarget, workEntry, {
      token: captureCommunityLiveSnapshotToken(client, "wt-nb"),
    })
    expect(registry.collections.messages.get("wt-a1")?.seq).toBe(3)
    const assessment = assessConversationScope(client, workTarget)
    expect(assessment.reason).toBe("qualified")
    const displayWindow = findConversationDisplayWindow(client, workTarget, assessment.scope!)
    expect(displayWindow).toBeDefined()
    const { deriveLocalConversationNewBoundary } = await import("./conversation-entry")
    const derived = deriveLocalConversationNewBoundary(client, workTarget, assessment.scope!, displayWindow!.key, 1)
    expect(derived?.boundary).toEqual({
      afterSeq: 1,
      target: { id: "wt-a1", channelId: "wt-nb", seq: 3, authorId: dm.viewerId },
    })
  })

  it("derives local New boundary on work_thread across all owner unread candidates, invited peer bots, live WS tail, and excludes NO_REPLY/system/owner prompts", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const dm = dmConversationEntryFixture()
    const channelId = "wt-nb-all"
    const viewerId = dm.viewerId
    const botId = "bot-invited"
    const baseMsg = { ...dm.messages[0], channelId, embeds: [] as unknown[] }
    const makeWorkEntry = (messages: typeof dm.messages, latestSeq: number) => ({
      ...dm,
      peer: null,
      channel: { ...dm.channel, id: channelId, type: "work_thread" as const, serverId: null, name: "Work all" },
      channelId,
      access: { ...dm.access, channelId },
      readState: { channelId, lastReadMessageId: null, lastReadAt: null, lastReadSeq: 1 },
      page: { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq },
      newBoundary: { afterSeq: 1, target: null },
      surfaceReceipt: { channelId, surfaceKind: "work_thread" as const },
      messages,
      profiles: [
        { id: viewerId, name: "Viewer", discriminator: "0001", avatar: null, avatarVersion: 0 },
        { id: botId, name: "HelperBot", discriminator: "0002", avatar: null, avatarVersion: 0 },
      ],
    })

    const messages = [
      { ...baseMsg, id: "m-1", seq: 1, authorId: viewerId, content: "Initial prompt" },
      { ...baseMsg, id: "m-2", seq: 2, authorId: viewerId, content: "Second prompt" },
      { ...baseMsg, id: "m-3", seq: 3, authorId: viewerId, type: "system" as const, authorRole: "work_agent" as const, content: "System note" },
      { ...baseMsg, id: "m-4", seq: 4, authorId: viewerId, authorRole: "work_agent" as const, content: " `NO_REPLY`\n", embeds: [{ kind: "work_turn", turnId: "t-nr", runtime: "claude", status: "completed", blocks: [] }] },
      { ...baseMsg, id: "m-5", seq: 5, authorId: viewerId, authorRole: "work_agent" as const, content: "   " },
      { ...baseMsg, id: "m-6", seq: 6, authorId: botId, content: "NO_REPLY" },
      { ...baseMsg, id: "m-7", seq: 7, authorId: viewerId, authorRole: "work_agent" as const, content: "Plain work_agent turn" },
      {
        ...baseMsg,
        id: "m-8",
        seq: 8,
        authorId: viewerId,
        content: "Email trigger",
        embeds: [{
          kind: "bot_trigger_request",
          payload: {
            requestId: "req-e1",
            status: "pending",
            requesterId: viewerId,
            ownerUserId: viewerId,
            createdAt: baseMsg.createdAt,
            resolvedAt: null,
            action: "create",
            provider: "gmail",
            category: "email",
            transport: "daemon_poll",
            targetTriggerId: null,
            targetName: "Inbox",
            reason: "Watch inbox",
          },
        }],
      },
      {
        ...baseMsg,
        id: "m-9",
        seq: 9,
        authorId: viewerId,
        content: "Bot creation",
        botCreation: {
          requestId: "req-bc1",
          status: "pending" as const,
          requesterId: viewerId,
          ownerUserId: viewerId,
          createdAt: baseMsg.createdAt,
          resolvedAt: null,
          bots: [{
            itemId: "i1",
            name: "Bot",
            description: "Desc",
            model: "claude-sonnet-4-6",
            reasoningEffort: "medium" as const,
            backendId: "claude",
            reason: "Help",
            machineId: "m1",
            machineName: "Mac",
            createdBot: null,
          }],
        },
      },
    ]

    const workTarget = { serverId: null, channelId } as const
    await publishConversationEntry(client, workTarget, makeWorkEntry(messages, 9), {
      token: captureCommunityLiveSnapshotToken(client, channelId),
    })
    const scope = assessConversationScope(client, workTarget).scope!
    const displayWindow = findConversationDisplayWindow(client, workTarget, scope)!

    // Skips owner prompt (2), system (3), work_agent NO_REPLY (4), empty work_agent (5) -> lands on invited peer bot NO_REPLY (6)
    expect(deriveLocalConversationNewBoundary(client, workTarget, scope, displayWindow.key, 1)?.boundary.target).toEqual({
      id: "m-6", channelId, seq: 6, authorId: botId,
    })
    // Advancing past peer bot (6) -> lands on non-embed authorRole: "work_agent" (7)
    expect(deriveLocalConversationNewBoundary(client, workTarget, scope, displayWindow.key, 6)?.boundary.target).toEqual({
      id: "m-7", channelId, seq: 7, authorId: viewerId,
    })
    // Advancing past (7) -> lands on email bot_trigger_request embed (8)
    expect(deriveLocalConversationNewBoundary(client, workTarget, scope, displayWindow.key, 7)?.boundary.target).toEqual({
      id: "m-8", channelId, seq: 8, authorId: viewerId,
    })
    // Advancing past (8) -> lands on botCreation card (9)
    expect(deriveLocalConversationNewBoundary(client, workTarget, scope, displayWindow.key, 8)?.boundary.target).toEqual({
      id: "m-9", channelId, seq: 9, authorId: viewerId,
    })

    // Live WS tail message (seq 10, non-embed authorRole: "work_agent") via ingestMessages + liveIds without reload!
    const { ingestMessages } = await import("@/lib/community-db/sync")
    const liveAgentMsg = {
      ...baseMsg,
      id: "m-10-live",
      seq: 10,
      authorId: viewerId,
      authorRole: "work_agent" as const,
      content: "Live WS work agent reply",
    }
    ingestMessages(registry, channelId, [liveAgentMsg])
    registry.runtime.messageStream.actions.dispatch({ kind: "dm", id: channelId }, { type: "wsMessage", message: liveAgentMsg })
    expect(deriveLocalConversationNewBoundary(client, workTarget, scope, displayWindow.key, 9)?.boundary.target).toEqual({
      id: "m-10-live", channelId, seq: 10, authorId: viewerId,
    })
  })

  it("ignores cached forum feed entries and guards malformed or sparse message pages during anchorSeq reuse", async () => {
    // 1. Live production repro: forum channel entry caches a forumFeed windowKey ({ pages: [{ threads }] })
    //    which must be skipped (not flatMapped as MessageWindowData) when entering with anchorSeq.
    const forumOwner = await createCommunityQueryOwner()
    const forumEntry = forumConversationEntryFixture()
    const forumTarget = { channelId: forumEntry.channelId, serverId: forumEntry.channel.serverId } as const
    const forumBaseOptions = conversationEntryOptions(forumOwner.client, forumTarget)
    const forumResource = await publishConversationEntry(forumOwner.client, forumTarget, forumEntry, {
      token: captureCommunityLiveSnapshotToken(forumOwner.client, forumTarget.channelId),
    })
    forumOwner.client.setQueryData(forumBaseOptions.queryKey, forumResource)

    const forumAnchorOptions = conversationEntryOptions(forumOwner.client, { ...forumTarget, anchorSeq: 1 })
    expect(forumAnchorOptions.initialData).toBeUndefined()

    // 2. Normal text channel anchorSeq reuse finds the exact target message.
    const { client } = await createCommunityQueryOwner()
    const value = entry()
    const baseOptions = conversationEntryOptions(client, target)
    const resource = await publishConversationEntry(client, target, value, {
      token: captureCommunityLiveSnapshotToken(client, target.channelId),
    })
    client.setQueryData(baseOptions.queryKey, resource)

    const normalAnchor = conversationEntryOptions(client, { ...target, anchorSeq: 1 })
    expect(normalAnchor.initialData?.selection).toEqual({ reason: "explicit_anchor", anchorMessageId: "m1" })

    // 3. Cached message window with pages missing .messages (undefined, {}, non-message shape)
    //    does not throw and still finds a valid message in later pages (or falls through when absent).
    client.setQueryData(resource.windowKey, {
      pages: [undefined, {}, { posts: [] }, { messages: [{ id: "m1", seq: 1 }] }],
      pageParams: [null, null, null, null],
    })
    expect(conversationEntryOptions(client, { ...target, anchorSeq: 1 }).initialData?.selection).toEqual({
      reason: "explicit_anchor",
      anchorMessageId: "m1",
    })
    expect(conversationEntryOptions(client, { ...target, anchorSeq: 999 }).initialData).toBeUndefined()

    // 4. Null/undefined entries inside page.messages do not throw and still match valid entries.
    client.setQueryData(resource.windowKey, {
      pages: [{ messages: [undefined, null, { id: "m2", seq: 2 }] }],
      pageParams: [null],
    })
    expect(conversationEntryOptions(client, { ...target, anchorSeq: 2 }).initialData?.selection).toEqual({
      reason: "explicit_anchor",
      anchorMessageId: "m2",
    })
    expect(conversationEntryOptions(client, { ...target, anchorSeq: 999 }).initialData).toBeUndefined()
  })

  it("rejects evicted-newer windows across findConversationEntryWindow, deriveLocalConversationNewBoundary, and contiguousWindowLatestSeq", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const value = entry()
    const msg50 = { ...value.messages[0], id: "m50", seq: 50, createdAt: "2026-10-01T00:00:50.000Z" }
    value.messages = [msg50]
    value.readState = { channelId: "c1", lastReadMessageId: "m50", lastReadAt: msg50.createdAt, lastReadSeq: 40 }
    value.page = { ...value.page, latestSeq: 100, hasMoreOlder: false, hasMoreNewer: false }
    const resource = await publishConversationEntry(client, target, value, {
      token: captureCommunityLiveSnapshotToken(client, "c1"),
    })
    const evictedWindow: MessageWindowData = {
      pages: [{
        messages: [{ id: "m50", seq: 50 }],
        hasMoreOlder: false,
        hasMoreNewer: false,
        newestCursor: `${msg50.createdAt}|m50`,
        latestSeq: 100,
      }],
      pageParams: [{ mode: "older", cursor: "2026-10-01T00:00:51.000Z|m51" }],
    }
    client.setQueryData(resource.windowKey, evictedWindow)
    // Add live seq 101 to stream to prove contiguousWindowLatestSeq does not extend an evicted window.
    const msg101 = { ...msg50, id: "m101", seq: 101, createdAt: "2026-10-01T00:01:41.000Z" }
    const canonical101 = { ...msg101, channelId: "c1", embeds: [], reactions: [], attachments: [] }
    await writeCommunityCollectionRows(registry, "messages", [{ ...msg50, channelId: "c1", embeds: [], reactions: [], attachments: [] }, canonical101], m => m.id)
    registry.runtime.messageStream.actions.dispatch({ kind: "channel", id: "c1", serverId: "s1" }, { type: "wsMessage", message: canonical101 })

    const scope = getQualifiedConversationScope(client, target)!
    expect(findConversationEntryWindow(client, target, scope, value.readState)).toBeUndefined()
    const missingReadState = { ...value.readState, lastReadMessageId: "deleted-m" }
    expect(findConversationEntryWindow(
      client,
      { ...target, preferTail: false },
      { ...resource, readStateAtEntry: missingReadState, selection: { reason: "read_pointer_missing", anchorMessageId: null } },
      missingReadState,
    )).toBeUndefined()
    expect(deriveLocalConversationNewBoundary(client, target, scope, resource.windowKey, 40)).toBeUndefined()
    expect(contiguousWindowLatestSeq(client, target, evictedWindow)).toEqual({ latestSeq: 100, liveGap: false })
  })

  it("unifies conversationEntry QueryKey across newAfterSeq values and tracks in-flight cutoffs", async () => {
    const { client } = await createCommunityQueryOwner()
    const unpinned = conversationEntryOptions(client, target)
    const pinned = conversationEntryOptions(client, { ...target, newAfterSeq: 50 })
    expect(pinned.queryKey).toEqual(unpinned.queryKey)

    let releaseUnpinned!: (value: CommunityConversationEntryRead) => void
    load.mockReturnValueOnce(new Promise<CommunityConversationEntryRead>((resolve) => { releaseUnpinned = resolve }))
    const unpinnedRead = client.query({ ...unpinned, select: undefined })
    expect(getInFlightConversationEntryCutoff(client, unpinned.queryKey)).toBeNull()
    releaseUnpinned(entry())
    await unpinnedRead
    expect(getInFlightConversationEntryCutoff(client, unpinned.queryKey)).toBeUndefined()

    let releasePinned!: (value: CommunityConversationEntryRead) => void
    load.mockReturnValueOnce(new Promise<CommunityConversationEntryRead>((resolve) => { releasePinned = resolve }))
    const pinnedRead = client.query({ ...conversationEntryOptions(client, { ...target, newAfterSeq: 1 }), staleTime: 0, select: undefined })
    expect(getInFlightConversationEntryCutoff(client, unpinned.queryKey)).toBe(1)
    releasePinned(entry())
    await pinnedRead
    expect(getInFlightConversationEntryCutoff(client, unpinned.queryKey)).toBeUndefined()
  })

  it("extends staleTime to 60s only when WS is live and aligned, and revalidates immediately on offline, disconnect/reconnect, cutoff mismatch, or seq advance", async () => {
    const { client, registry, runtime } = await createCommunityQueryOwner()
    const initial = entry()
    load.mockResolvedValueOnce(initial)
    const options = conversationEntryOptions(client, target)
    await client.query({ ...options, select: undefined })
    const query = client.getQueryCache().find({ queryKey: options.queryKey, exact: true })!
    const getStaleTime = (opts: ReturnType<typeof conversationEntryOptions>) => (opts.staleTime as (q: typeof query) => number)(query)

    // Before initial WS auth: stays at default 5_000ms.
    expect(getStaleTime(options)).toBe(CONVERSATION_ENTRY_DEFAULT_STALE_TIME_MS)

    // Pre-auth entries MUST NOT be promoted to 60_000ms after markAccessConnected(): they return 0 to revalidate once.
    runtime.ws.actions.markAccessConnected()
    runtime.ws.actions.setConnectionStatus("connected")
    expect(getStaleTime(options)).toBe(0)

    // A fresh entry fetched while WS is live stamps live disconnectEpoch and extends staleTime to 60_000ms.
    load.mockResolvedValueOnce(entry())
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(getStaleTime(options)).toBe(CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS)

    // Negative case 1: WS reconnecting or failed drops staleTime to 0 immediately.
    runtime.ws.actions.setConnectionStatus("reconnecting")
    expect(getStaleTime(options)).toBe(0)
    runtime.ws.actions.setConnectionStatus("failed")
    expect(getStaleTime(options)).toBe(0)
    runtime.ws.actions.setConnectionStatus("connected")
    expect(getStaleTime(options)).toBe(CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS)

    // Negative case 2: explicit newAfterSeq differing from cached newBoundaryAtEntry.afterSeq drops staleTime to 0.
    expect(getStaleTime(conversationEntryOptions(client, { ...target, newAfterSeq: 2 }))).toBe(0)
    expect(getStaleTime(conversationEntryOptions(client, { ...target, newAfterSeq: 1 }))).toBe(CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS)

    // Negative case 3: WS disconnect + reconnect increments disconnectEpoch so pre-disconnect cache revalidates once.
    runtime.ws.actions.markAccessDisconnected()
    expect(getStaleTime(options)).toBe(0)
    runtime.ws.actions.markAccessConnected()
    expect(getStaleTime(options)).toBe(0)

    // Refetch after reconnect captures the new disconnectEpoch and restores 60_000ms live staleTime.
    load.mockResolvedValueOnce(entry())
    await client.query({ ...conversationEntryOptions(client, target), select: undefined })
    expect(getStaleTime(conversationEntryOptions(client, target))).toBe(CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS)

    // Negative case 4: newer unread attention seq while WS live drops staleTime to 0.
    await writeCommunityCollectionRows(registry, "attentionScopes", [{
      scopeId: "c1",
      serverId: "s1",
      channelId: "c1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 2,
      lastAttentionSeq: null,
      attentionCount: 0,
    }], (row) => row.scopeId)
    expect(getStaleTime(conversationEntryOptions(client, target))).toBe(0)

    // Negative case 5: read pointer advancing while WS live drops unpinned staleTime to 0.
    await writeCommunityCollectionRows(registry, "attentionScopes", [], (row) => row.scopeId)
    expect(getStaleTime(conversationEntryOptions(client, target))).toBe(CONVERSATION_ENTRY_WS_LIVE_STALE_TIME_MS)
    await writeCommunityCollectionRows(registry, "readStates", [{
      channelId: "c1",
      lastReadMessageId: "m2",
      lastReadAt: "2026-10-01T00:02:00.000Z",
      lastReadSeq: 2,
      observedRevision: 5,
    }], (row) => row.channelId)
    expect(getStaleTime(conversationEntryOptions(client, target))).toBe(0)
  })

  it("seeds pinnedIdsSeed without writing partial stubs into communityKeys.pins, and marks empty pins observed=true", async () => {
    const { client } = await createCommunityQueryOwner()

    // Non-empty pins seed the dedicated pinnedIdsSeed cache and NEVER write partial { id } stubs into communityKeys.pins
    load.mockResolvedValueOnce({ ...entry(), pinnedMessageIds: ["m1", "m2"] })
    await client.query({ ...conversationEntryOptions(client, target), staleTime: 0, select: undefined })
    expect(client.getQueryData(communityKeys.pins("c1"))).toBeUndefined()
    const seeded = client.getQueryData<string[]>(communityKeys.pinnedIdsSeed("c1"))
    expect(seeded).toEqual(["m1", "m2"])

    // Re-publishing identical pin IDs keeps the cached seed array reference intact (no spurious rerender)
    load.mockResolvedValueOnce({ ...entry(), pinnedMessageIds: ["m1", "m2"] })
    await client.query({ ...conversationEntryOptions(client, target), staleTime: 0, select: undefined })
    expect(client.getQueryData(communityKeys.pinnedIdsSeed("c1"))).toBe(seeded)

    // Already-hydrated full pins cache stays untouched when a subsequent entry seeds non-empty pin IDs
    const hydratedPins = { pins: [{ id: "m1" }], observed: true }
    client.setQueryData(communityKeys.pins("c1"), hydratedPins)
    load.mockResolvedValueOnce({ ...entry(), pinnedMessageIds: ["m1", "m3"] })
    await client.query({ ...conversationEntryOptions(client, target), staleTime: 0, select: undefined })
    expect(client.getQueryData(communityKeys.pins("c1"))).toBe(hydratedPins)
    expect(client.getQueryData(communityKeys.pinnedIdsSeed("c1"))).toEqual(["m1", "m3"])

    // Empty pinnedMessageIds clears any stale seed and marks communityKeys.pins observed=true
    load.mockResolvedValueOnce({ ...entry(), pinnedMessageIds: [] })
    await client.query({ ...conversationEntryOptions(client, target), staleTime: 0, select: undefined })
    expect(client.getQueryData(communityKeys.pinnedIdsSeed("c1"))).toBeUndefined()
    expect(client.getQueryData(communityKeys.pins("c1"))).toEqual({ pins: [], observed: true })
  })
})
