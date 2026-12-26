import { messageReadPageFixture } from "@/test/community-resource-fixtures"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueryObserver } from "@tanstack/react-query"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { conversationEntryFixture as fixture } from "@/test/conversation-entry-fixtures"
import { conversationEntryOptions, publishConversationEntry } from "@/lib/community/navigation/conversation-entry"
import { captureCommunityLiveSnapshotToken, ingestMessages } from "@/lib/community-db/sync"
import { messageWindowPage, type MessagesPage, type MessagesReadPage } from "@/lib/community/models/message"
import type { MessageWindowData } from "@/lib/community/messages/message-window"
import { prefetchCommunityLatestMessage, prefetchCommunityMessage } from "../../../hooks/community/use-message"
import { isMessageWindowRetained, markMessageWindowRetained, messageReconcileOptions, reconcileConversationLanding, reconcileFocusedMessageQueries, reconcileWindow } from "@/lib/community/messages/message-reconcile"

const load = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => load(...args) }))
beforeEach(() => { load.mockReset() })

function row(seq: number) {
  return { ...fixture().messages[0], id: `m${seq}`, seq,
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, 0, seq)).toISOString(),
    authorName: "Peer", authorAvatar: "", authorAvatarVersion: 0,
    content: `Body ${seq}`, embeds: [], reactions: [],
  }
}
function page(messages: ReturnType<typeof row>[], latestSeq: number): MessagesReadPage {
  return messageReadPageFixture({ messages, latestSeq, hasMoreOlder: true, hasMoreNewer: false, olderCursor: "older" })
}
function suffix(cursor: number) { return `since=${encodeURIComponent(`${row(cursor).createdAt}|m${cursor}`)}` }

async function setup(sequences = [98, 99, 100], tag: string | null = null) {
  const owner = await createCommunityQueryOwner()
  const target = { channelId: "c1", serverId: "s1", tag }
  const messages = sequences.map(row)
  const last = messages.at(-1)!
  const packet = { ...fixture(), messages,
    channel: { ...fixture().channel, messageCount: messages.length, createdAt: messages[0].createdAt, lastMessageAt: last.createdAt },
    readState: { channelId: "c1", lastReadMessageId: last.id, lastReadAt: last.createdAt, lastReadSeq: last.seq },
    selection: { reason: "tail" as const, anchorMessageId: null },
    newBoundary: { afterSeq: last.seq, target: null },
    page: { ...fixture().page, latestSeq: last.seq, hasMoreOlder: true, hasMoreNewer: false },
  }
  const options = conversationEntryOptions(owner.client, target)
  const resource = await publishConversationEntry(owner.client, target, packet, { token: captureCommunityLiveSnapshotToken(owner.client, "c1") })
  owner.client.setQueryData(options.queryKey, resource)
  const key = resource.windowKey
  const observer = new QueryObserver(owner.client, {
    queryKey: key,
    queryFn: vi.fn(async () => undefined),
    staleTime: Infinity,
  })
  const unsubscribe = observer.subscribe(() => {})
  const read = () => owner.client.getQueryData<MessageWindowData>(key)!
  const ids = () => read().pages.flatMap(part => part.messages.map(message => message.id))
  const repairOwner = { query: owner.client.getQueryCache().find({ queryKey: options.queryKey, exact: true })!, signal: new AbortController().signal }
  return { ...owner, target, key, resource, read, ids, unsubscribe, repairOwner }
}

describe("complete canonical coverage at the existing repair owner", () => {
  it.each([
    { latestSeq: 0, split: false, incoming: false }, { latestSeq: 0, split: true, incoming: false },
    { latestSeq: 100, split: false, incoming: false }, { latestSeq: 100, split: true, incoming: false },
    { latestSeq: 0, split: false, incoming: true }, { latestSeq: 0, split: true, incoming: true },
    { latestSeq: 100, split: false, incoming: true }, { latestSeq: 100, split: true, incoming: true },
  ])("closes a retained empty window from a complete live landing (seq=$latestSeq, split=$split, incoming=$incoming)", async ({ latestSeq, split, incoming }) => {
    const h = await setup()
    const empty = messageWindowPage({ messages: [], latestSeq, hasMoreOlder: true, hasMoreNewer: true })
    h.client.setQueryData<MessageWindowData>(h.key, { pages: split ? [empty, { ...empty }] : [empty],
      pageParams: split ? [{ mode: "newest" }, { mode: "older", cursor: "saved-range" }] : [{ mode: "newest" }] })
    const params = h.read().pageParams
    const messages = incoming ? [row(latestSeq + 1)] : []
    try {
      await reconcileConversationLanding(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key,
        messageReadPageFixture({ messages, latestSeq: latestSeq + Number(incoming), hasMoreOlder: false, hasMoreNewer: false }),
        { mode: "newest" }, h.repairOwner)
      expect(load).not.toHaveBeenCalled()
      expect(h.ids()).toEqual(messages.map(message => message.id))
      expect(h.read().pages.at(-1)?.hasMoreOlder).toBe(false)
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
      expect(h.read().pageParams).toEqual(params)
    } finally { h.unsubscribe() }
  })

  it.each(["older-open", "older-unknown", "newer-open", "newer-unknown", "stale", "sequence-unknown"] as const)("keeps an empty window's history boundary unknown for %s evidence", async evidence => {
    const h = await setup()
    h.client.setQueryData<MessageWindowData>(h.key, { pages: [messageWindowPage({ messages: [], latestSeq: 100,
      hasMoreOlder: true, hasMoreNewer: true })], pageParams: [{ mode: "newest" }] })
    const fresh = messageReadPageFixture({ messages: [], latestSeq: evidence === "stale" ? 99 : 100,
      hasMoreOlder: evidence === "older-open", hasMoreNewer: evidence === "newer-open" })
    if (evidence === "older-unknown") Reflect.deleteProperty(fresh, "hasMoreOlder")
    if (evidence === "newer-unknown") Reflect.deleteProperty(fresh, "hasMoreNewer")
    if (evidence === "sequence-unknown") Reflect.deleteProperty(fresh, "latestSeq")
    try {
      await reconcileConversationLanding(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key,
        fresh, { mode: "newest" }, h.repairOwner)
      expect(load).not.toHaveBeenCalled()
      expect(h.ids()).toEqual([])
      expect(h.read().pages.at(-1)?.hasMoreOlder).toBe(true)
    } finally { h.unsubscribe() }
  })

  it.each([false, true])("preserves a completed empty history page when the fresh newest page hasMoreOlder=%s", async hasMoreOlder => {
    const h = await setup()
    h.client.setQueryData<MessageWindowData>(h.key, current => current && ({
      pages: [{ ...current.pages[0], messages: [{ id: "m100", seq: 100 }] },
        { ...current.pages[0], messages: [{ id: "m98", seq: 98 }, { id: "m99", seq: 99 }], olderCursor: "old-2" },
        { ...current.pages[0], messages: [], hasMoreOlder: false }],
      pageParams: [{ mode: "newest" }, { mode: "older", cursor: "old-1" }, { mode: "older", cursor: "old-2" }],
    }))
    const before = h.read()
    try {
      await reconcileConversationLanding(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key,
        messageReadPageFixture({ messages: [98, 99, 100].map(row), latestSeq: 100, hasMoreOlder, hasMoreNewer: false }),
        { mode: "newest" }, h.repairOwner)
      expect(load).not.toHaveBeenCalled()
      expect(h.read()).toBe(before)
      expect(h.read().pages.at(-1)?.hasMoreOlder).toBe(false)
    } finally { h.unsubscribe() }
  })

  it.each([
    { newerUnknown: false, split: false, earlier: false }, { newerUnknown: true, split: false, earlier: false },
    { newerUnknown: true, split: true, earlier: false }, { newerUnknown: false, split: false, earlier: true },
    { newerUnknown: true, split: true, earlier: true },
  ])("adopts a fresh history boundary covering the retained oldest message without another read (newer unknown=$newerUnknown, split=$split, earlier=$earlier)", async ({ newerUnknown, split, earlier }) => {
    const h = await setup(earlier ? [100] : [98, 99, 100])
    h.client.setQueryData<MessageWindowData>(h.key, current => current && ({ ...current, pages: current.pages.map(part => ({
      ...part, hasMoreOlder: true, olderCursor: `${row(98).createdAt}|m98`, hasMoreNewer: newerUnknown,
    })) }))
    if (split) h.client.setQueryData<MessageWindowData>(h.key, current => current && ({
      pages: [{ ...current.pages[0], messages: [{ id: "m100", seq: 100 }] }, { ...current.pages[0], messages: earlier ? [{ id: "m99", seq: 99 }] : [{ id: "m98", seq: 98 }, { id: "m99", seq: 99 }] }],
      pageParams: [{ mode: "newest" }, { mode: "older", cursor: "history" }],
    }))
    const params = h.read().pageParams
    try {
      await reconcileConversationLanding(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key,
        messageReadPageFixture({ messages: [98, 99, 100].map(row), latestSeq: 100, hasMoreOlder: false, hasMoreNewer: false }),
        { mode: "newest" }, h.repairOwner)
      expect(load).not.toHaveBeenCalled()
      expect(h.read().pages.at(-1)).toMatchObject({ hasMoreOlder: false, olderCursor: undefined })
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
      expect(h.ids().sort()).toEqual(["m100", "m98", "m99"])
      expect(h.read().pageParams).toEqual(params)
    } finally { h.unsubscribe() }
  })

  it.each(["truncated", "empty", "unknown"] as const)("retains the earlier history boundary when fresh evidence is %s", async evidence => {
    const h = await setup()
    const before = h.read().pages.at(-1)
    const fresh: MessagesReadPage = messageReadPageFixture({ messages: evidence === "empty" ? [] : (evidence === "truncated" ? [row(100)] : [98, 99, 100].map(row)), latestSeq: 100, hasMoreOlder: false, hasMoreNewer: false })
    if (evidence === "unknown") delete fresh.hasMoreOlder
    try {
      await reconcileConversationLanding(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key,
        fresh, { mode: "newest" }, h.repairOwner)
      expect(load).not.toHaveBeenCalled()
      expect(h.read().pages.at(-1)).toBe(before)
      expect(h.read().pages.at(-1)?.hasMoreOlder).toBe(true)
      expect(h.ids()).toEqual(["m98", "m99", "m100"])
    } finally { h.unsubscribe() }
  })

  it.each([false, true])("merges a matching complete landing without fetching its last message again (watermark ahead=%s)", async watermarkAhead => {
    const h = await setup()
    if (watermarkAhead) h.client.setQueryData<MessageWindowData>(h.key, current => current && ({ ...current, pages: current.pages.map(part => ({ ...part, latestSeq: 101 })) }))
    const params = h.read().pageParams
    const fresh = { ...fixture(), messages: [{ ...row(100), content: "edited" }, row(101)],
      selection: { reason: "tail" as const, anchorMessageId: null }, page: { ...fixture().page, latestSeq: 101 },
    }
    await publishConversationEntry(h.client, h.target, fresh, { token: captureCommunityLiveSnapshotToken(h.client, "c1") })
    load.mockResolvedValue(page([row(101)], 101))
    try {
      await reconcileConversationLanding(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key,
        page(fresh.messages, 101), { mode: "newest" }, h.repairOwner)
      expect(load).not.toHaveBeenCalled()
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101"])
      expect(h.registry.collections.messages.get("m100")?.content).toBe("edited")
      expect(h.read().pageParams).toEqual(params)
    } finally { h.unsubscribe() }
  })

  it.each(["exact-ID", "latest"] as const)("reuses a real %s prefetch without giving prefetch a window writer", async hint => {
    const h = await setup()
    load.mockResolvedValueOnce(hint === "exact-ID" ? { message: row(101), profiles: fixture().profiles } : page([row(101)], 101))
    if (hint === "exact-ID") await prefetchCommunityMessage(h.client, "m101", { channelId: "c1", serverId: "s1" })
    else await prefetchCommunityLatestMessage(h.client, "c1")
    expect(h.registry.collections.messages.get("m101")).toMatchObject(row(101))
    expect(h.ids()).toEqual(["m98", "m99", "m100"])
    load.mockReset().mockResolvedValue(page([{ ...row(100), content: "corrected" }], 101))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1"])
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101"])
      expect(h.registry.collections.messages.get("m100")?.content).toBe("corrected")
    } finally { h.unsubscribe() }
  })

  it("publishes the available complete prefix before the remaining delta settles", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(101), row(103)])
    let release!: (value: MessagesPage) => void
    load.mockResolvedValueOnce(page([row(100)], 103))
      .mockImplementationOnce(() => new Promise<MessagesPage>(resolve => { release = resolve }))
    const pending = reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
    try {
      await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101"])
      expect(h.read().pages[0].hasMoreNewer).toBe(true)
      expect(h.read().pages[0].newerCursor).toBe(`${row(101).createdAt}|m101`)
      release(page([row(102)], 103))
      await pending
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102", "m103"])
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
    } finally {
      release?.(page([row(102)], 103))
      await pending
      h.unsubscribe()
    }
  })

  it("retains current-window correction of a deleted reply target even when creations are cached", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [{ ...row(100), replyTo: { id: "gone", authorId: "peer", authorName: "Peer", } }, row(101)])
    load.mockResolvedValueOnce(page([{ ...row(100), replyTo: { id: "gone", authorName: "Deleted user", deleted: true } }], 101))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1"])
      expect(h.registry.collections.messages.get("m100")?.replyTo).toEqual({ id: "gone", authorName: "Deleted user", deleted: true })
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101"])
    } finally { h.unsubscribe() }
  })

  it("reads only beyond a proven canonical prefix while filling a hole before a higher cached seq", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(101), row(103)])
    load.mockResolvedValueOnce(page([row(100)], 103)).mockResolvedValueOnce(page([row(102), row(103)], 103))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1", `/api/community/channels/c1/messages?${suffix(101)}&includeRefs=1`])
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102", "m103"])
    } finally { h.unsubscribe() }
  })

  it("reuses a higher cached full resource only after the delta fills the intervening hole", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(101), row(103)])
    load.mockResolvedValueOnce(page([row(100)], 100)).mockResolvedValueOnce(page([row(102)], 102))
    try {
      await reconcileWindow(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key, 103)
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1", `/api/community/channels/c1/messages?${suffix(101)}&includeRefs=1`])
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102", "m103"])
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
    } finally { h.unsubscribe() }
  })

  it("closes a resumable network page when complete cached rows prove its whole remainder", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(101), row(103), row(104)])
    load.mockResolvedValueOnce(page([row(100)], 104)).mockResolvedValueOnce({
      ...page([row(102)], 104), hasMoreNewer: true, newerCursor: `${row(102).createdAt}|m102`,
    })
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load).toHaveBeenCalledTimes(2)
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102", "m103", "m104"])
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
      expect(h.read().pages[0].newerCursor).toBeUndefined()
    } finally { h.unsubscribe() }
  })

  it("accepts the resource contract's zero-seq boundary without rereading its complete successor", async () => {
    const h = await setup([0])
    ingestMessages(h.registry, "c1", [row(1)])
    load.mockResolvedValue(page([row(0)], 1))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1"])
      expect(h.ids()).toEqual(["m0", "m1"])
    } finally { h.unsubscribe() }
  })

  it("does not turn a repair target into coverage while another sequence is still missing", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(101), row(104)])
    load.mockImplementation((url: string) => Promise.resolve(url.includes("since=") ? page([row(102)], 102) : page([row(100)], 100)))
    try {
      await expect(reconcileWindow(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key, 104)).rejects.toThrow("Messages have not caught up yet")
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102"])
      expect(h.read().pages[0].latestSeq).toBe(102)
    } finally { h.unsubscribe() }
  })

  it("starts before an actual loaded-window hole rather than using its maximum seq", async () => {
    const h = await setup([98, 100])
    ingestMessages(h.registry, "c1", [row(102)])
    load.mockResolvedValueOnce(page([row(100)], 102)).mockResolvedValueOnce(page([row(99), row(100), row(101), row(102)], 102))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1", `/api/community/channels/c1/messages?${suffix(98)}&includeRefs=1`])
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102"])
    } finally { h.unsubscribe() }
  })

  it.each(["missing", "partial", "other-channel", "duplicate-seq", "cursor-order", "invalid-time", "cursor-separator"] as const)("does not let %s evidence or a maximum seq hide a missing resource", async kind => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(103)])
    if (kind === "partial") expect(() => ingestMessages(h.registry, "c1", [{ id: "m101", seq: 101, createdAt: row(101).createdAt, content: "partial" }])).toThrow()
    if (kind === "other-channel") ingestMessages(h.registry, "c2", [{ ...row(101), channelId: "c2" }])
    if (kind === "duplicate-seq") ingestMessages(h.registry, "c1", [row(101), { ...row(101), id: "other101" }])
    if (kind === "cursor-order") ingestMessages(h.registry, "c1", [{ ...row(101), createdAt: row(99).createdAt }])
    if (kind === "invalid-time") ingestMessages(h.registry, "c1", [{ ...row(101), createdAt: "not-a-time" }])
    if (kind === "cursor-separator") ingestMessages(h.registry, "c1", [{ ...row(101), id: "m|101" }])
    load.mockResolvedValueOnce(page([row(100)], 103)).mockResolvedValueOnce(page([row(101), row(102), row(103)], 103))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?includeRefs=1", `/api/community/channels/c1/messages?${suffix(100)}&includeRefs=1`])
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102", "m103"])
    } finally { h.unsubscribe() }
  })

  it("keeps tag-filtered seq gaps under the original transport contract", async () => {
    const h = await setup([98, 100], "bug")
    ingestMessages(h.registry, "c1", [row(101), row(102)])
    load.mockResolvedValueOnce(page([row(100)], 102)).mockResolvedValueOnce(page([row(102)], 102))
    try {
      await reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1")
      expect(load.mock.calls.map(([url]) => url)).toEqual(["/api/community/channels/c1/messages?tag=bug&includeRefs=1", `/api/community/channels/c1/messages?tag=bug&${suffix(100)}&includeRefs=1`])
      expect(h.ids()).toEqual(["m98", "m100", "m102"])
    } finally { h.unsubscribe() }
  })

  it("does not publish cached or returned additions into a replacement window", async () => {
    const h = await setup()
    ingestMessages(h.registry, "c1", [row(101)])
    let release!: (value: MessagesPage) => void
    load.mockImplementationOnce(() => new Promise<MessagesPage>(resolve => { release = resolve }))
    const pending = reconcileFocusedMessageQueries(h.client, "channel", "c1", "s1").catch(error => error)
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce())
    h.client.removeQueries({ queryKey: h.key, exact: true })
    const replacement = { pages: [messageWindowPage(page([row(500)], 500))], pageParams: [{ mode: "newest" as const }] }
    h.client.setQueryData(h.key, replacement)
    release(page([row(100)], 101))
    await pending
    expect(h.client.getQueryData(h.key)).toBe(replacement)
    h.unsubscribe()
  })

  it("resolves mid-window and tail 2-message same-ms nanoid inversions to hasMoreNewer=false", async () => {
    const h = await setup([98, 99, 100])
    const sameMs = "2026-10-01T00:02:00.000Z"
    const tailInverted = [
      { ...row(101), id: "z_tail_101", createdAt: sameMs },
      { ...row(102), id: "a_tail_102", createdAt: sameMs },
    ]
    try {
      await reconcileConversationLanding(
        h.client,
        { kind: "channel", scopeId: "c1", serverId: "s1" },
        h.key,
        page([row(99), row(100), ...tailInverted], 102),
        { mode: "newest" },
        h.repairOwner,
      )
      expect(load).not.toHaveBeenCalled()
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
      expect(h.ids()).toEqual(["m98", "m99", "m100", "z_tail_101", "a_tail_102"])

      const midMs = "2026-10-01T00:03:00.000Z"
      const midInverted = [
        row(103),
        { ...row(104), id: "z_mid_104", createdAt: midMs },
        { ...row(105), id: "a_mid_105", createdAt: midMs },
        row(106),
      ]
      load.mockResolvedValueOnce(page(midInverted.slice(0, 2), 106))
      await reconcileConversationLanding(
        h.client,
        { kind: "channel", scopeId: "c1", serverId: "s1" },
        h.key,
        page(midInverted.slice(2), 106),
        { mode: "newest" },
        h.repairOwner,
      )
      expect(h.read().pages[0].hasMoreNewer).toBe(false)
      expect(h.ids()).toEqual(["m98", "m99", "m100", "z_tail_101", "a_tail_102", "m103", "z_mid_104", "a_mid_105", "m106"])
    } finally {
      h.unsubscribe()
    }
  })

  it("atomically replaces with fresh tail on unbridgeable >100 gap when not retained, leaving zero holes", async () => {
    const h = await setup([1, 2, 3])
    markMessageWindowRetained(h.client, ["missing-window-key"])
    expect(isMessageWindowRetained(h.client, ["missing-window-key"])).toBe(false)
    const sincePage = {
      ...page(Array.from({ length: 50 }, (_, i) => row(4 + i)), 150),
      hasMoreNewer: true,
      newerCursor: `${row(53).createdAt}|m53`,
    }
    const freshTailRows = Array.from({ length: 30 }, (_, i) => row(121 + i))
    load.mockResolvedValueOnce(sincePage)
    try {
      await reconcileConversationLanding(
        h.client,
        { kind: "channel", scopeId: "c1", serverId: "s1" },
        h.key,
        page(freshTailRows, 150),
        { mode: "newest" },
        h.repairOwner,
      )
      const next = h.read()
      expect(next.pages).toHaveLength(1)
      expect(next.pageParams).toEqual([{ mode: "newest" }])
      expect(next.pages[0].hasMoreNewer).toBe(false)
      expect(next.pages[0].messages.map((m) => m.seq)).toEqual(freshTailRows.map((m) => m.seq))
    } finally {
      h.unsubscribe()
    }
  })

  it("configures networkMode always and retries Messages have not caught up yet", async () => {
    const h = await setup([98, 99, 100])
    const opts = messageReconcileOptions(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key)
    expect(opts.networkMode).toBe("always")
    const retryFn = opts.retry as (failureCount: number, error: Error) => boolean
    expect(retryFn(0, new Error("Messages have not caught up yet"))).toBe(true)
    expect(retryFn(2, new Error("Messages have not caught up yet"))).toBe(false)

    h.client.setQueryData([...h.key, "reconcile-target"], 102)
    load
      .mockResolvedValueOnce(page([row(100)], 100))
      .mockResolvedValueOnce(page([row(101)], 101))
      .mockResolvedValueOnce(page([row(101), row(102)], 102))
    try {
      const res = await h.client.query({
        ...messageReconcileOptions(h.client, { kind: "channel", scopeId: "c1", serverId: "s1" }, h.key),
        retryDelay: 0,
      })
      expect(res.latestSeq).toBe(102)
      expect(h.ids()).toEqual(["m98", "m99", "m100", "m101", "m102"])
    } finally {
      h.unsubscribe()
    }
  })
})
