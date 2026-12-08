import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture as fixture } from "@/test/conversation-entry-fixtures"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { ingestMessages, ingestReadStateSnapshot } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import type { MessageWindowData } from "@/lib/community/messages/message-window"
import { ConversationReadTimeoutError } from "@/lib/community/navigation/conversation-read"
import { useMessages } from "./use-messages"
import { reconcileFocusedMessageQueries } from "@/lib/community/messages/message-reconcile"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", async original => ({ ...await original<typeof import("@/lib/api/client")>(), apiFetch: (...args: unknown[]) => load(...args) }))
beforeEach(() => { load.mockReset() })
afterEach(() => { vi.restoreAllMocks() })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function setup() {
  const owner = await createCommunityQueryOwner()
  const wrapper = ({ children }: React.PropsWithChildren) => <QueryClientProvider client={owner.client}><CommunityDbProvider registry={owner.registry}>{children}</CommunityDbProvider></QueryClientProvider>
  return { ...owner, wrapper }
}

async function holdSelectedWindowRepair() {
  const owner = await setup()
  const old = fixture()
  old.selection = { reason: "tail", anchorMessageId: null }
  old.readState = { channelId: "c1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
  old.readStateRevision = 0
  old.newBoundary = { afterSeq: 0, target: { id: "m1", channelId: "c1", seq: 1, authorId: "peer" } }
  load.mockResolvedValueOnce(old)
  const useSurface = () => useMessages("c1", { serverId: "s1", viewerUserId: "viewer" })
  const first = renderHook(useSurface, { wrapper: owner.wrapper })
  await waitFor(() => expect(first.result.current.initialPositionKnown).toBe(true))
  first.unmount()
  await act(async () => ingestReadStateSnapshot(owner.registry, { revision: 1, readStates: [{
    channelId: "c1", lastReadMessageId: "m1", lastReadAt: old.messages[0].createdAt, lastReadSeq: 1,
  }] }))
  const fresh = fixture()
  fresh.readStateRevision = 1
  const missing = { ...fresh.messages[0], id: "m2", seq: 2, createdAt: "2026-10-01T00:00:02.000Z" }
  fresh.messages = [{ ...missing, id: "m3", seq: 3, createdAt: "2026-10-01T00:00:03.000Z" }]
  fresh.page.latestSeq = 3
  fresh.newBoundary = { afterSeq: 1, target: { id: "m2", channelId: "c1", seq: 2, authorId: "peer" } }
  const late = deferred<{ messages: typeof fresh.messages; latestSeq: number; hasMoreNewer: boolean }>()
  load.mockImplementation((url: string) => new URL(url, "https://example.test").searchParams.has("entry")
    ? Promise.resolve(fresh) : late.promise)
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000)
  const hook = renderHook(useSurface, { wrapper: owner.wrapper })
  await waitFor(() => expect(load.mock.calls.some(([url]) => new URL(url, "https://example.test").searchParams.has("since"))).toBe(true))
  const call = load.mock.calls.find(([url]) => new URL(url, "https://example.test").searchParams.has("since"))!
  expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
  expect(hook.result.current.readSnapshot?.lastReadSeq).toBe(1)
  return { ...owner, hook, late, signal: call[1].signal as AbortSignal,
    key: communityKeys.channelMessagesWindow("c1", { mode: "newest" }), fresh: { ...fresh, messages: [missing, ...fresh.messages] } }
}

describe("returned entry and selected message window", () => {
  it.each(["query replacement", "access withdrawal", "unmount", "new Present attempt"] as const)("binds updated Present data to its query owner until %s", async retirement => {
    const { wrapper, client, registry } = await setup()
    const entry = fixture()
    entry.selection = { reason: "explicit_anchor", anchorMessageId: "m1" }
    entry.page.hasMoreNewer = true
    load.mockResolvedValueOnce(entry)
    const hook = renderHook(() => useMessages("c1", { serverId: "s1", anchorMessageId: "m1" }), { wrapper })
    let unmounted = false
    try {
      await waitFor(() => expect(hook.result.current.initialPositionKnown).toBe(true))
      const held = deferred<ReturnType<typeof messageReadPageFixture>>()
      load.mockReturnValue(held.promise)
      let request!: ReturnType<typeof hook.result.current.jumpToPresent>
      act(() => { request = hook.result.current.jumpToPresent() })
      if (!request.accepted) throw new Error("Expected the current Present request to be accepted")
      const historyKey = communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m1" })
      await act(async () => { client.setQueryData<MessageWindowData>(historyKey, data => data && ({ ...data,
        pages: data.pages.map(page => ({ ...page, latestSeq: 2 })) })) })
      await act(async () => held.resolve(messageReadPageFixture({ messages: [{ ...entry.messages[0], id: "m2", seq: 2 }],
        latestSeq: 2, hasMoreOlder: false, hasMoreNewer: false })))
      const completed = await request.completed
      if (completed.status !== "success" || !completed.windowState) throw new Error("Expected a successful Present selection proof")
      const windowState = completed.windowState
      await waitFor(() => expect(hook.result.current.messages.map(message => message.id)).toEqual(["m2"]))
      expect(windowState(hook.result.current.messageWindow)).toBe("ready")
      const tailKey = communityKeys.channelMessagesWindow("c1", { mode: "newest" })
      await act(async () => { client.setQueryData<MessageWindowData>(tailKey, data => data && ({ ...data,
        pages: data.pages.map(page => ({ ...page, latestSeq: 3 })) })) })
      expect(client.getQueryData(tailKey)).not.toBe(completed.window)
      await waitFor(() => expect(hook.result.current.latestSeq).toBe(3))
      const updated = hook.result.current.messageWindow
      expect(updated).not.toBe(completed.window)
      expect(windowState(updated)).toBe("ready")
      expect(windowState(completed.window)).toBe("pending")
      if (retirement === "query replacement") {
        await act(async () => {
          client.removeQueries({ queryKey: tailKey, exact: true })
          client.setQueryData(tailKey, updated)
        })
      } else if (retirement === "access withdrawal") {
        await act(async () => registry.runtime.ws.actions.revokeChannelAccess("s1", "c1"))
      } else if (retirement === "new Present attempt") {
        act(() => { expect(hook.result.current.jumpToPresent().accepted).toBe(true) })
      } else {
        hook.unmount()
        unmounted = true
      }
      expect(windowState(updated)).toBe("retired")
    } finally { if (!unmounted) hook.unmount(); client.clear() }
  })

  it("admits complete cached rows for local placement while selected-window repair keeps reading pending", async () => {
    const { hook, late, fresh } = await holdSelectedWindowRepair()
    try {
      expect(hook.result.current.readSnapshotFetching).toBe(true)
      expect(hook.result.current.positionDataState).toBe("pending")
      expect(hook.result.current.initialDisplayReady).toBe(true)
      expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
      await act(async () => late.resolve(messageReadPageFixture({ messages: fresh.messages, latestSeq: 3, hasMoreNewer: false })))
      await waitFor(() => expect(hook.result.current.positionDataState).toBe("ready"))
    } finally { hook.unmount() }
  })

  it.each(["different-key history", "same-key newest"] as const)("publishes the new entry into the actual feed after %s return", async kind => {
    const { wrapper, client, registry } = await setup()
    const old = fixture()
    old.readStateRevision = 1
    old.page.hasMoreOlder = false
    old.page.olderCursor = null
    let anchorMessageId: string | undefined = kind === "different-key history" ? "m1" : undefined
    if (anchorMessageId) old.selection = { reason: "explicit_anchor", anchorMessageId }
    load.mockResolvedValueOnce(old)
    const useSurface = () => useMessages("c1", { serverId: "s1", viewerUserId: "viewer", anchorMessageId })
    const first = renderHook(useSurface, { wrapper })
    await waitFor(() => expect(first.result.current.initialPositionKnown).toBe(true))
    expect(first.result.current.messages.map(message => message.id)).toEqual(["m1"])
    first.unmount()
    anchorMessageId = undefined
    await act(async () => ingestReadStateSnapshot(registry, { revision: 1, readStates: [{
      channelId: "c1", lastReadMessageId: "m1", lastReadAt: old.messages[0].createdAt, lastReadSeq: 1,
    }] }))

    const fresh = fixture()
    fresh.readStateRevision = 1
    fresh.messages = Array.from({ length: 13 }, (_, index) => ({
      ...fresh.messages[0], id: `m${index + 1}`, seq: index + 1,
      content: `Mention ${index + 1}`, createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index + 1)).toISOString(),
    }))
    fresh.newBoundary = { afterSeq: 1, target: { id: "m2", channelId: "c1", seq: 2, authorId: "peer" } }
    fresh.channel.messageCount = 13
    fresh.channel.lastMessageAt = fresh.messages.at(-1)!.createdAt
    fresh.page = { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 13 }
    await act(async () => ingestMessages(registry, "c1", fresh.messages))
    expect(fresh.messages.every(message => registry.collections.messages.has(message.id))).toBe(true)
    const response = deferred<ReturnType<typeof fixture>>()
    load.mockImplementation((url: string) => {
      const search = new URL(url, "https://example.test").searchParams
      if (search.has("entry")) return response.promise
      if (search.has("since")) return Promise.resolve({ ...fresh.page, profiles: fresh.profiles, messages: fresh.messages.slice(1) })
      if (!search.has("cursor") && !search.has("anchor")) return Promise.resolve({ ...fresh.page, profiles: fresh.profiles, messages: fresh.messages })
      throw new Error(`Unexpected message window ${url}`)
    })
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000)
    const returned = renderHook(useSurface, { wrapper })
    try {
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      const oldParam = { mode: "newest" }
      expect(returned.result.current.data?.pageParams[0]).toEqual(kind === "same-key newest" ? oldParam : { mode: "anchor", anchor: "m1" })
      expect(returned.result.current.messages.map(message => message.id)).toEqual(["m1"])
      expect(returned.result.current.initialDisplayReady).toBe(true)
      expect(returned.result.current.readSnapshot?.lastReadSeq).toBe(1)
      await act(async () => response.resolve(fresh))
      await waitFor(() => expect(returned.result.current.isFetching).toBe(false))
      const expectedIds = fresh.messages.map(message => message.id)
      const latestKey = communityKeys.channelMessagesWindow("c1", { mode: "newest" })
      expect(client.getQueryData<MessageWindowData>(latestKey)?.pages.flatMap(page => page.messages.map(message => message.id))).toEqual(expectedIds)
      expect(expectedIds.every(id => registry.collections.messages.has(id))).toBe(true)
      if (kind === "different-key history") expect(client.getQueryData<MessageWindowData>(communityKeys.channelMessagesWindow("c1", { mode: "anchor", anchor: "m1" }))?.pages[0].messages.map(message => message.id)).toEqual(["m1"])
      expect(returned.result.current.readSnapshot?.lastReadMessageId).toBe("m1")
      expect(returned.result.current.readSnapshot?.lastReadSeq).toBe(1)
      expect(returned.result.current.initialPositionKnown).toBe(true)
      await waitFor(() => expect(returned.result.current.messages.map(message => message.id)).toEqual(expectedIds))
      expect(returned.result.current.latestSeq).toBe(13)
      expect(returned.result.current.data?.pageParams[0]).toEqual(oldParam)
      expect(load.mock.calls.filter(([url]) => url === "/api/community/channels/c1/messages?includeRefs=1")).toHaveLength(0)
      const capturedSnapshot = returned.result.current.readSnapshot
      await act(async () => ingestReadStateSnapshot(registry, { revision: 2, readStates: [{
        channelId: "c1", lastReadMessageId: "m13", lastReadAt: fresh.messages.at(-1)!.createdAt, lastReadSeq: 13,
      }] }))
      expect(returned.result.current.readSnapshot).toBe(capturedSnapshot)
      expect(returned.result.current.readSnapshot?.lastReadSeq).toBe(1)
    } finally {
      returned.unmount()
    }
  })

  it("keeps the new landing tail when an older selected-window reconcile completes last", async () => {
    const { wrapper, client, registry } = await setup()
    const old = fixture()
    old.selection = { reason: "tail", anchorMessageId: null }
    old.readState = { channelId: "c1", lastReadMessageId: null, lastReadAt: null, lastReadSeq: 0 }
    old.readStateRevision = 0
    old.newBoundary = { afterSeq: 0, target: { id: "m1", channelId: "c1", seq: 1, authorId: "peer" } }
    load.mockResolvedValueOnce(old)
    const useSurface = () => useMessages("c1", { serverId: "s1", viewerUserId: "viewer" })
    const first = renderHook(useSurface, { wrapper })
    await waitFor(() => expect(first.result.current.initialPositionKnown).toBe(true))
    first.unmount()
    await act(async () => ingestReadStateSnapshot(registry, { revision: 1, readStates: [{
      channelId: "c1", lastReadMessageId: "m1", lastReadAt: old.messages[0].createdAt, lastReadSeq: 1,
    }] }))
    const fresh = fixture()
    fresh.readStateRevision = 1
    fresh.messages = Array.from({ length: 13 }, (_, index) => ({
      ...fresh.messages[0], id: `m${index + 1}`, seq: index + 1,
      createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, index + 1)).toISOString(),
    }))
    fresh.page = { olderCursor: null, newerCursor: null, hasMoreOlder: false, hasMoreNewer: false, latestSeq: 13 }
    const entry = deferred<ReturnType<typeof fixture>>()
    const oldWindow = deferred<{ messages: typeof old.messages; latestSeq: number; hasMoreNewer: boolean }>()
    load.mockImplementation((url: string) => {
      const search = new URL(url, "https://example.test").searchParams
      if (search.has("entry")) return entry.promise
      if (search.has("since")) return Promise.resolve({ ...fresh.page, profiles: fresh.profiles, messages: fresh.messages.slice(1) })
      if (!search.has("cursor") && !search.has("anchor")) return oldWindow.promise
      throw new Error(`Unexpected message window ${url}`)
    })
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6000)
    const returned = renderHook(useSurface, { wrapper })
    try {
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      const key = communityKeys.channelMessagesWindow("c1", { mode: "newest" })
      const owner = client.getQueryCache().find({ queryKey: key, exact: true })
      const snapshot = returned.result.current.readSnapshot
      let olderRepair!: Promise<void>
      await act(async () => {
        olderRepair = reconcileFocusedMessageQueries(client, "channel", "c1", "s1")
        await Promise.resolve()
      })
      await waitFor(() => expect(load.mock.calls.filter(([url]) => url === "/api/community/channels/c1/messages?includeRefs=1")).toHaveLength(1))
      await act(async () => entry.resolve(fresh))
      await waitFor(() => expect(returned.result.current.isFetching).toBe(false))
      const latestKey = communityKeys.channelMessagesWindow("c1", { mode: "newest" })
      expect(client.getQueryData<MessageWindowData>(latestKey)?.pages[0].messages.map(message => message.id)).toEqual(["m1"])
      expect(fresh.messages.every(message => registry.collections.messages.has(message.id))).toBe(true)
      await act(async () => {
        oldWindow.resolve(messageReadPageFixture({ messages: old.messages, latestSeq: 1, hasMoreNewer: false }))
        await olderRepair
      })
      expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(owner)
      expect(returned.result.current.readSnapshot).toBe(snapshot)
      expect(returned.result.current.readSnapshot?.lastReadSeq).toBe(1)
      expect(returned.result.current.data?.pageParams[0]).toEqual({ mode: "newest" })
      await waitFor(() => expect(returned.result.current.messages.map(message => message.id)).toEqual(fresh.messages.map(message => message.id)))
      expect(returned.result.current.latestSeq).toBe(13)
    } finally {
      returned.unmount()
    }
  })

  it.each(["account", "access", "unmount"] as const)("drops a held selected-window repair after %s retirement", async kind => {
    const { hook, runtime, client, registry, late, signal, key, fresh } = await holdSelectedWindowRepair()
    await act(async () => {
      if (kind === "account") runtime.ws.actions.activateProfileAccount("other-viewer")
      else if (kind === "access") runtime.ws.actions.revokeChannelAccess("s1", "c1")
      else hook.unmount()
    })
    expect(signal.aborted).toBe(true)
    const lateMessage = { ...fresh.messages[0], id: "late_m4", seq: 4 }
    await act(async () => late.resolve(messageReadPageFixture({ messages: [...fresh.messages, lateMessage], latestSeq: 4, hasMoreNewer: false })))
    expect(registry.collections.messages.get("late_m4")).toBeUndefined()
    expect(client.getQueryData<MessageWindowData>(key)?.pages.flatMap(page => page.messages.map(message => message.id)) ?? []).not.toContain("late_m4")
    if (kind !== "unmount") hook.unmount()
  })

  it("retains its readable selected window and snapshot after a repair timeout", async () => {
    const { hook, client, late, key } = await holdSelectedWindowRepair()
    await act(async () => late.reject(new ConversationReadTimeoutError()))
    expect(client.getQueryState([...key, "reconcile"])?.status).toBe("pending")
    expect(client.getQueryState([...key, "reconcile"])?.fetchFailureCount).toBe(1)
    expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
    expect(hook.result.current.readSnapshot?.lastReadSeq).toBe(1)
    await waitFor(() => expect(client.getQueryState([...key, "reconcile"])?.status).toBe("error"), { timeout: 6000 })
    expect(hook.result.current.messages.map(message => message.id)).toEqual(["m1"])
    expect(hook.result.current.readSnapshot?.lastReadSeq).toBe(1)
    expect(hook.result.current.initialPositionKnown).toBe(true)
    expect(hook.result.current.initialLoadError).toBeNull()
    expect(load.mock.calls.filter(([url]) => new URL(url, "https://example.test").searchParams.has("since"))).toHaveLength(3)
    hook.unmount()
  })
})
