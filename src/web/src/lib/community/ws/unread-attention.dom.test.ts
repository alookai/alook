import {
  capturedOnMessage, capturedQueryClient, canonicalRegistry, cleanupCommunityWsHarness,
  getCommunityApiFetchMock, messageCreate, mountHook, resetCommunityWsHarness, unreadBump,
} from "../../../test/community-ws/test-harness"
import {
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatch,
  prepareCommunityDeliveryEvents,
  type CommunityWsEvent,
} from "@alook/shared"
import { attentionSnapshotScenarioFixture, currentCommunityEventFixture } from "@/test/community-resource-fixtures"
import { captureCommunityLiveSnapshotToken, clearAttentionScopeOptimistically, publishCommunityConversationReadState } from "@/lib/community-db/sync"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"

const at = "2026-10-27T00:00:00.000Z"
function attention(seq: number, kind: "text" | "dm" | "child" = "text") {
  const parent = {
    id: "parent",
    serverId: "s1",
    name: "Parent",
    type: "forum" as const,
    parentChannelId: null,
    parentMessageId: null,
    creatorId: "peer",
    archived: false,
    lastMessageAt: at,
  }
  const channel = {
    ...parent,
    id: "c1",
    name: "Channel",
    type: kind === "child" ? ("thread" as const) : ("text" as const),
    parentChannelId: kind === "child" ? "parent" : null,
    parentMessageId: kind === "child" ? "opener" : null,
    ...(kind === "child" ? { openerSeq: 1, openerUnread: false } : {}),
  }
  return attentionSnapshotScenarioFixture({
    scopes: [{ scopeId: "c1", channelId: "c1", serverId: kind === "dm" ? null : "s1", parentChannelId: kind === "child" ? "parent" : null, ordinaryUnread: true, lastUnreadSeq: seq, attentionCount: 0, lastAttentionSeq: null, ...(kind === "dm" ? { unreadCount: seq } : {}) }],
    items: [], limit: 100, truncated: false,
    included: {
      servers: kind === "dm" ? [] : [{ id: "s1", name: "Server", discriminator: "0001" }],
      channels: kind === "dm" ? [] : kind === "child" ? [parent, channel] : [channel],
      dms: kind === "dm" ? [{ id: "c1", userId: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0, lastMessageAt: at, lastUnreadSeq: seq }] : [],
      profiles: [{ userId: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0 }],
      messages: kind === "child" ? [{ id: "opener", channelId: "parent", authorId: "peer", type: "chat", content: "Opener", seq: 1, createdAt: at }] : [],
    },
  }, "u_me")
}
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
type AnyApiFetchMock = ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<unknown>>>
function apiFetchMock() {
  return getCommunityApiFetchMock() as unknown as AnyApiFetchMock
}
function transport(read: () => Promise<ReturnType<typeof attention>>) {
  apiFetchMock().mockImplementation(async (path: unknown) => {
    if (path === "/api/community/users/me/attention") return read()
    if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
    if (String(path).includes("/messages")) return { messages: [], hasMore: false }
    throw new Error(`Unexpected transport ${String(path)}`)
  })
}
beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

it.each(["text", "dm", "child"] as const)("uses qualified HTTP attention for a %s arrival without writing structural unread", async kind => {
  await mountHook({ viewerUserId: "u_me" })
  const gate = deferred<ReturnType<typeof attention>>()
  transport(() => gate.promise)
  const original = { categories: [{ channels: [{ id: "c1", unread: true }] }] }
  capturedQueryClient.setQueryData(communityKeys.server("s1"), original)
  await act(async () => { await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "u_me", { ...(kind === "dm" ? {} : { serverId: "s1", railChannelId: kind === "child" ? "parent" : "c1" }) }))) })
  expect(canonicalRegistry!.collections.attentionScopes.size).toBe(0)
  expect(capturedQueryClient.getQueryData(communityKeys.server("s1"))).toBe(original)
  await act(async () => { gate.resolve(attention(4, kind)) })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")?.lastUnreadSeq).toBe(4))
  expect(canonicalRegistry!.collections.channels.get("c1")).not.toHaveProperty("unread")
  expect([...canonicalRegistry!.collections.servers.values()].every(row => !("unread" in row) && !("mentions" in row))).toBe(true)
  expect(getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/attention")).toHaveLength(1)
  expect(getCommunityApiFetchMock().mock.calls.some(([path]) => path === "/api/community/servers" || String(path).endsWith("/unreads"))).toBe(false)
})

it("coalesces a newer arrival during an in-flight attention read into one trailing refresh", async () => {
  await mountHook({ viewerUserId: "u_me" })
  const old = deferred<ReturnType<typeof attention>>()
  let requests = 0
  transport(() => ++requests === 1 ? old.promise : Promise.resolve(attention(5)))
  await act(async () => { await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "u_me", { serverId: "s1" }))) })
  await waitFor(() => expect(requests).toBe(1))
  await act(async () => { await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "u_me", { serverId: "s1" }))) })
  expect(requests).toBe(1)
  await act(async () => { old.resolve(attention(4)) })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")?.lastUnreadSeq).toBe(5))
  expect(requests).toBe(2)
})

it("ignores another account's bump without creating unread or issuing attention IO", async () => {
  await mountHook({ viewerUserId: "u_me" })
  const requests = getCommunityApiFetchMock().mock.calls.length
  await act(async () => { await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "someone-else", { serverId: "s1" }))) })
  expect(canonicalRegistry!.collections.attentionScopes.size).toBe(0)
  expect(getCommunityApiFetchMock().mock.calls).toHaveLength(requests)
})


it("rejects a pre-confirmation attention count and retries with the same original account owner", async () => {
  await mountHook({ viewerUserId: "u_me" })
  vi.useFakeTimers()
  try {
    const old = deferred<ReturnType<typeof attention>>()
    const next = deferred<ReturnType<typeof attention>>()
    let requests = 0
    const fresh = attention(5, "dm")
    fresh.scopes[0]!.unreadCount = 3
    transport(() => ++requests === 1 ? old.promise : next.promise)
    await act(async () => { await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "u_me"))) })
    expect(requests).toBe(1)
    await act(async () => {
      await publishCommunityConversationReadState(capturedQueryClient, { channelId: "c1", lastReadMessageId: "m2", lastReadAt: at, lastReadSeq: 2 }, 2, { token: captureCommunityLiveSnapshotToken(capturedQueryClient) }, "advance")
      old.resolve(attention(4, "dm"))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toBeUndefined()
    expect(requests).toBe(2)
    await act(async () => {
      next.resolve(fresh)
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({ lastUnreadSeq: 5, unreadCount: 3 })
  } finally { vi.useRealTimers() }
})

it("coalesces a rapid burst of unread.bump events without aborting in-flight attention reads", async () => {
  await mountHook({ viewerUserId: "u_me" })
  let starts = 0
  let aborts = 0
  apiFetchMock().mockImplementation(async (path: unknown, options?: unknown) => {
    const signal = (options as { signal?: AbortSignal } | undefined)?.signal
    if (path === "/api/community/users/me/attention") {
      starts += 1
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(attention(5)), 40)
        signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          aborts += 1
          reject(new DOMException("Aborted", "AbortError"))
        }, { once: true })
      })
    }
    if (path === "/api/community/users/me/read-state") return { revision: 0, readStates: [] }
    if (String(path).includes("/messages")) return { messages: [], hasMore: false }
    throw new Error(`Unexpected transport ${String(path)}`)
  })

  for (let i = 0; i < 10; i++) {
    await act(async () => {
      await capturedOnMessage!(currentCommunityEventFixture(unreadBump(`ch_burst_${i}`, "u_me", { serverId: "s1" })))
    })
  }
  await new Promise((resolve) => setTimeout(resolve, 320))
  expect(aborts).toBe(0)
  expect(starts).toBeLessThanOrEqual(2)
})

async function passiveBatch(channelId: string, msgId: string, seq: number, serverId = "s1") {
  const create = messageCreate(channelId, msgId)
  const events: CommunityWsEvent[] = [
    { ...create, serverId, message: { ...create.message, seq } },
    { ...unreadBump(channelId, "u_me", { serverId, railChannelId: channelId }), passive: true },
  ]
  const operationId = await deriveCommunityDeliveryOperationId(msgId)
  const prepared = await prepareCommunityDeliveryEvents(events)
  if (!prepared.ok) throw new Error("passive batch fixture must prepare")
  const encoded = await encodeCommunityBrowserEventBatch({
    operationId,
    operationDigest: prepared.prepared.digest,
    events,
  })
  if (!encoded.ok) throw new Error("passive batch fixture must encode")
  return encoded.batch
}

it("reconciles passive unread.bump on read->unread transition, absorbs subsequent passive bumps in-memory, and reconciles again after read", async () => {
  await mountHook({ viewerUserId: "u_me" })
  let nextSeq = 6
  transport(() => {
    const passiveSnapshot = attention(nextSeq, "text")
    passiveSnapshot.scopes = [{
      ...passiveSnapshot.scopes[0]!,
      ordinaryUnread: false,
      passiveUnread: true,
      unreadCount: undefined,
    }]
    return Promise.resolve(passiveSnapshot)
  })
  const attentionCalls = () => getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/attention").length

  // a) 1st passive bump on read channel triggers /attention reconcile once.
  await act(async () => {
    await capturedOnMessage!(await passiveBatch("c1", "m_6", 6))
  })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 6,
    attentionCount: 0,
  }))
  expect(attentionCalls()).toBe(1)

  // b) 2nd passive bump on already-passiveUnread channel skips /attention and advances lastUnreadSeq in-memory.
  await act(async () => {
    await capturedOnMessage!(await passiveBatch("c1", "m_7", 7))
  })
  await Promise.resolve()
  expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 7,
    attentionCount: 0,
  })
  expect(attentionCalls()).toBe(1)

  // c) Once read floor advances through seq 7, a subsequent passive bump triggers /attention reconcile again.
  nextSeq = 8
  await act(async () => {
    await publishCommunityConversationReadState(
      capturedQueryClient,
      { channelId: "c1", lastReadMessageId: "m_7", lastReadAt: at, lastReadSeq: 7 },
      1,
      { token: captureCommunityLiveSnapshotToken(capturedQueryClient) },
      "advance",
    )
  })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toBeUndefined())
  await act(async () => {
    await capturedOnMessage!(await passiveBatch("c1", "m_8", 8))
  })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 8,
    attentionCount: 0,
  }))
  expect(attentionCalls()).toBe(2)

  // d) An in-flight optimistic read floor through seq 8 also forces a subsequent passive bump to reconcile.
  nextSeq = 9
  act(() => {
    clearAttentionScopeOptimistically(canonicalRegistry!, "c1", 8)
  })
  await act(async () => {
    await capturedOnMessage!(await passiveBatch("c1", "m_9", 9))
  })
  await waitFor(() => expect(attentionCalls()).toBe(3))

  // e) Deleting a message on a passiveUnread-only scope triggers an attention reconcile.
  await act(async () => {
    await capturedOnMessage!(currentCommunityEventFixture({
      type: "community:message.delete",
      channelId: "c1",
      serverId: "s1",
      messageId: "m_9",
      seq: 9,
      deletedAt: at,
      lastMessageAt: at,
    }))
  })
  await waitFor(() => expect(attentionCalls()).toBe(4))
})

it("absorbs subsequent non-mention passive bumps on a mentions-only Inbox scope without bumping count, while reconciling new @mentions", async () => {
  await mountHook({ viewerUserId: "u_me" })
  let nextAttentionCount = 1
  let nextAttentionSeq = 10
  let nextUnreadSeq = 10
  transport(() => {
    const mentionSnapshot = attention(nextUnreadSeq, "text")
    mentionSnapshot.scopes = [{
      ...mentionSnapshot.scopes[0]!,
      ordinaryUnread: false,
      passiveUnread: true,
      unreadCount: undefined,
      lastUnreadSeq: nextUnreadSeq,
      lastAttentionSeq: nextAttentionSeq,
      attentionCount: nextAttentionCount,
    }]
    return Promise.resolve(mentionSnapshot)
  })
  const attentionCalls = () => getCommunityApiFetchMock().mock.calls.filter(([path]) => path === "/api/community/users/me/attention").length

  // Initial @mention surfaces the mentions-only scope in Inbox with attentionCount=1.
  await act(async () => {
    await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "u_me", { serverId: "s1", isMention: true })))
  })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 10,
    lastAttentionSeq: 10,
    attentionCount: 1,
  }))
  expect(attentionCalls()).toBe(1)

  // Follow-up non-mention passive bump does NOT bump attentionCount or trigger /attention reconcile,
  // while advancing lastUnreadSeq in-memory when paired message evidence is present.
  await act(async () => {
    await capturedOnMessage!(await passiveBatch("c1", "m_11", 11))
  })
  await Promise.resolve()
  expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 11,
    lastAttentionSeq: 10,
    attentionCount: 1,
  })
  expect(attentionCalls()).toBe(1)

  // A new @mention reconciles and increments attentionCount to 2.
  nextAttentionCount = 2
  nextAttentionSeq = 12
  nextUnreadSeq = 12
  await act(async () => {
    await capturedOnMessage!(currentCommunityEventFixture(unreadBump("c1", "u_me", { serverId: "s1", isMention: true })))
  })
  await waitFor(() => expect(canonicalRegistry!.collections.attentionScopes.get("c1")).toMatchObject({
    ordinaryUnread: false,
    passiveUnread: true,
    lastUnreadSeq: 12,
    lastAttentionSeq: 12,
    attentionCount: 2,
  }))
  expect(attentionCalls()).toBe(2)
})
