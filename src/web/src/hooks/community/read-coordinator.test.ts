import { messageSeedFixture, fullResourceBundleFixture, channelResourceFixture, serverResourceFixture, messageResourceFixture, resourceBundleFixture } from "@/test/community-resource-fixtures"
import { AccountAttentionSnapshotSchema } from "@alook/shared"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import {
  getCommunityDbRegistry,
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
} from "@/lib/community-db/collections"
import { canonicalChannelRow } from "@/lib/community-db/schema"
import {
  ingestAttentionSnapshot,
  captureCommunityLiveSnapshotToken,
  publishAccountAttentionSnapshot,
  ingestMessages,
  projectCommunityWsEventToDb,
} from "@/lib/community-db/sync"

const apiFetch = vi.hoisted(() => vi.fn())
const reconcileAccountReadState = vi.hoisted(() => vi.fn())
const reconcileAccountAttention = vi.hoisted(() => vi.fn())

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}))

vi.mock("@/lib/community/ws/read-state-reconciliation", () => ({
  reconcileAccountReadState: (...args: unknown[]) => reconcileAccountReadState(...args),
}))

vi.mock("./use-account-attention", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./use-account-attention")>()
  return {
    ...actual,
    reconcileAccountAttention: (...args: unknown[]) => reconcileAccountAttention(...args),
  }
})

import {
  confirmReadSurface,
  disposeReadCoordinator,
  flushPendingReadIntents,
  getReadCoordinator,
  getLocalReadingPosition,
  projectReadCoordinatorSnapshot,
  READ_COORDINATOR_DEBOUNCE_MS,
  registerReadSurface,
  releaseReadSurface,
  resumeReadCoordinator,
  submitReadIntent,
  submitReadIntentGeneration,
  waitForInFlightOwnReadIfContiguous,
} from "./read-coordinator"
import {
  activateInboxProjectionTicket,
  armInboxReadReservationCandidate,
  cancelInboxProjectionTicket,
  disposeInboxReadReservation,
  inboxReadCandidateFingerprint,
  promoteInboxReadReservation,
  publishInboxProjectionGenerationTerminal,
  registerInboxProjectionTicket,
  registerInboxReadReservationSurface,
  releaseInboxReadReservationSurface,
  settleInboxReadReservationGeneration,
  type InboxRowTarget,
} from "./inbox-read-reservation"

const ownedClients = new Set<QueryClient>()
function createOwnedClient() {
  const client = new QueryClient()
  registerCommunityDbRegistry(createCommunityDbRegistry(client, "user-1"))
  ownedClients.add(client)
  return client
}
afterEach(async () => {
  for (const client of ownedClients) { await getCommunityDbRegistry(client)?.cleanup(); client.clear() }
  ownedClients.clear()
})

const leaseClients = new WeakMap<object, QueryClient>()
function timelineLease(queryClient: QueryClient, confirmedSeq = 0) {
  const lease = registerReadSurface(
    queryClient,
    "user-1",
    { kind: "timeline", channelId: "channel-1" },
    confirmedSeq,
  )
  leaseClients.set(lease, queryClient)
  return lease
}

function submitTimeline(
  lease: ReturnType<typeof timelineLease>,
  seq: number,
) {
  const registry = getCommunityDbRegistry(leaseClients.get(lease)!)
  if (registry) ingestMessages(registry, "channel-1", messageSeedFixture("channel-1", [{ id: `message-${seq}`, type: "chat", authorId: "peer", seq, createdAt: new Date(seq * 1000).toISOString(), content: "Message" }]))
  return submitReadIntent(lease, {
    kind: "timeline",
    channelId: "channel-1",
    messageId: `message-${seq}`,
    seq,
  })
}

describe("read coordinator", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    apiFetch.mockReset()
    reconcileAccountReadState.mockReset().mockImplementation(async (client) => { const registry = getCommunityDbRegistry(client); if (registry) await reconcileAccountAttention(registry) })
    reconcileAccountAttention.mockReset().mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it("retains exact normal reading after ACK and failed reconciliation without lowering local progress", async () => {
    const client = createOwnedClient(), lease = timelineLease(client)
    apiFetch.mockResolvedValue({ changed: true, revision: 1, targetSeq: 8 })
    reconcileAccountReadState.mockRejectedValue(new Error("readback unavailable"))
    expect(submitTimeline(lease, 8)).toBe(true)
    expect(submitTimeline(lease, 4)).toBe(false)
    expect(getLocalReadingPosition(client, "channel-1")).toEqual({ kind: "timeline", channelId: "channel-1", messageId: "message-8", seq: 8 })
    releaseReadSurface(lease)
    await vi.advanceTimersByTimeAsync(0)
    const scope = getReadCoordinator(client, "user-1").state.get().scopes.get("timeline:channel-1")!
    expect(scope.inFlight).toBeNull()
    expect(scope.confirmedSeq).toBe(8)
    expect(getLocalReadingPosition(client, "channel-1")?.messageId).toBe("message-8")
  })

  it("does not lend an opener handoff as a viewport reading position", () => {
    const client = createOwnedClient()
    const lease = registerReadSurface(client, "user-1", { kind: "timeline", channelId: "channel-1" }, 0, "cancel-uncommitted")
    expect(submitTimeline(lease, 8)).toBe(true)
    expect(getLocalReadingPosition(client, "channel-1")).toBeNull()
    releaseReadSurface(lease)
    expect(getLocalReadingPosition(client, "channel-1")).toBeNull()
  })

  it("retires local and confirmed maxima with original access instead of borrowing the next generation", () => {
    const client = createOwnedClient(), runtime = getCommunityDbRegistry(client)!.runtime
    runtime.ws.actions.rememberChannelAccess("server", "channel-1")
    const old = timelineLease(client, 40)
    expect(submitTimeline(old, 80)).toBe(true)
    client.setQueryData(communityKeys.accountReadStateSnapshot(), { revision: 1, readStates: [{ channelId: "channel-1", lastReadSeq: 80 }] })
    runtime.ws.actions.revokeChannelAccess("server", "channel-1")
    runtime.ws.actions.rememberChannelAccess("server", "channel-1")
    expect(getLocalReadingPosition(client, "channel-1")).toBeNull()
    expect(submitTimeline(old, 90)).toBe(false)
    const current = timelineLease(client, 2)
    expect(getReadCoordinator(client, "user-1").state.get().scopes.get("timeline:channel-1")?.confirmedSeq).toBe(2)
    expect(submitTimeline(current, 3)).toBe(true)
    expect(getLocalReadingPosition(client, "channel-1")?.seq).toBe(3)
  })

  it("drops local position when its original account retires", () => {
    const client = createOwnedClient(), lease = timelineLease(client)
    expect(submitTimeline(lease, 8)).toBe(true)
    getCommunityDbRegistry(client)!.runtime.ws.actions.activateProfileAccount("replacement")
    expect(getLocalReadingPosition(client, "channel-1")).toBeNull()
    expect(submitTimeline(lease, 9)).toBe(false)
  })

  it("is an account-owned singleton and returns an unconsumed flush before and after disposal", async () => {
    const queryClient = createOwnedClient()
    expect(getReadCoordinator(queryClient, "user-1"))
      .toBe(getReadCoordinator(queryClient, "user-1"))
    expect(() => getReadCoordinator(queryClient, "user-2"))
      .toThrow("read coordinator owner mismatch")
    await expect(flushPendingReadIntents(queryClient)).resolves.toEqual({
      consumed: false,
      cutoff: null,
    })

    disposeReadCoordinator(queryClient)
    await expect(flushPendingReadIntents(queryClient)).resolves.toEqual({
      consumed: false,
      cutoff: null,
    })
    expect(() => getReadCoordinator(queryClient, "user-1"))
      .toThrow("read coordinator disposed")
  })

  it("coalesces a visible timeline burst to its maximum target and hands off the returned revision", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: false, revision: 9, targetSeq: 7 })

    expect(submitTimeline(lease, 3)).toBe(true)
    expect(submitTimeline(lease, 7)).toBe(true)
    expect(submitTimeline(lease, 5)).toBe(false)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/channels/channel-1/read",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ lastReadMessageId: "message-7" }),
        signal: expect.any(AbortSignal),
      }),
    )
    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, {


      targetRevision: 9,
    })
    expect(submitTimeline(lease, 7)).toBe(false)
  })

  it("rejects hidden submissions without accepting a target", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    vi.stubGlobal("document", { visibilityState: "hidden" })

    expect(submitTimeline(lease, 4)).toBe(false)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS * 2)
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it("does not automatically retry terminal responses", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockRejectedValue(new ApiError("forbidden", 403))

    submitTimeline(lease, 4)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it("clears canonical attention while the read PUT is pending and restores it on failure", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    const scope = {
      scopeId: "channel-1",
      channelId: "channel-1",
      serverId: "server-1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 4,
      lastAttentionSeq: 4,
      attentionCount: 1,
    }
    const item = {
      id: "mention:mention-1",
      kind: "mention" as const,
      sourceId: "mention-1",
      scopeId: "channel-1",
      messageId: "message-4",
      actorUserId: "user-2",
      createdAt: "2026-09-27T01:00:00.000Z",
    }
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [scope],
      items: [item],
      limit: 100,
      truncated: false,
    })
    let rejectPut!: (error: unknown) => void
    apiFetch.mockReturnValueOnce(new Promise((_resolve, reject) => {
      rejectPut = reject
    }))

    try {
      const lease = timelineLease(queryClient)
      expect(submitTimeline(lease, 4)).toBe(true)
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
      expect(registry.collections.attentionItems.get(item.id)).toBeUndefined()

      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
      expect(apiFetch).toHaveBeenCalledOnce()
      ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
        scopes: [scope],
        items: [item],
        limit: 100,
        truncated: false,
      })
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
      expect(registry.collections.attentionItems.get(item.id)).toBeUndefined()

      rejectPut(new ApiError("forbidden", 403))
      await vi.waitFor(() => {
        expect(registry.collections.attentionScopes.get("channel-1"))
          .toMatchObject(scope)
      })
      expect(registry.collections.attentionItems.get(item.id)).toMatchObject(item)
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("advances a coalesced attention fence and restores every cleared target on failure", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestMessages(registry, "channel-1", messageSeedFixture("channel-1", [3, 4].map((seq) => ({
      id: `message-${seq}`,
      type: "chat" as const,
      authorId: "user-2",
      seq,
    }))))
    const items = [3, 4].map((seq) => ({
      id: `mention:${seq}`,
      kind: "mention" as const,
      sourceId: String(seq),
      scopeId: "channel-1",
      messageId: `message-${seq}`,
      actorUserId: "user-2",
      createdAt: `2026-09-27T01:0${seq}:00.000Z`,
    }))
    const scope = {
      scopeId: "channel-1",
      channelId: "channel-1",
      serverId: "server-1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 4,
      lastAttentionSeq: 4,
      attentionCount: 2,
    }
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [scope],
      items,
      limit: 100,
      truncated: false,
    })
    apiFetch.mockRejectedValueOnce(new ApiError("forbidden", 403))

    try {
      const lease = timelineLease(queryClient)
      expect(submitTimeline(lease, 3)).toBe(true)
      expect(registry.collections.attentionScopes.get("channel-1")?.attentionCount).toBe(1)
      expect(registry.collections.attentionItems.get("mention:3")).toBeUndefined()
      expect(registry.collections.attentionItems.get("mention:4")).toBeDefined()

      expect(submitTimeline(lease, 4)).toBe(true)
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
      expect(registry.collections.attentionItems.get("mention:4")).toBeUndefined()

      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
      expect(apiFetch).toHaveBeenCalledOnce()
      expect(registry.collections.attentionScopes.get("channel-1")).toMatchObject(scope)
      expect(registry.collections.attentionItems.get("mention:3")).toMatchObject(items[0])
      expect(registry.collections.attentionItems.get("mention:4")).toMatchObject(items[1])
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("reconciles canonical attention when a retry succeeds after its fence rolled back", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    const scope = {
      scopeId: "channel-1",
      channelId: "channel-1",
      serverId: "server-1",
      parentChannelId: null,
      ordinaryUnread: true,
      lastUnreadSeq: 4,
      lastAttentionSeq: null,
      attentionCount: 0,
    }
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [scope],
      items: [],
      limit: 100,
      truncated: false,
    })
    apiFetch
      .mockRejectedValueOnce(new ApiError("unavailable", 500))
      .mockResolvedValueOnce({ changed: true, revision: 9, targetSeq: 4 })
    reconcileAccountAttention.mockImplementationOnce(async () => {
      ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
        scopes: [],
        items: [],
        limit: 100,
        truncated: false,
      })
    })

    try {
      const lease = timelineLease(queryClient)
      expect(submitTimeline(lease, 4)).toBe(true)
      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

      expect(apiFetch).toHaveBeenCalledOnce()
      expect(reconcileAccountAttention).not.toHaveBeenCalled()
      expect(registry.collections.attentionScopes.get("channel-1")).toMatchObject(scope)

      await vi.advanceTimersByTimeAsync(251)
      expect(apiFetch).toHaveBeenCalledTimes(2)
      expect(reconcileAccountAttention).toHaveBeenCalledWith(registry)
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("restores its attention transaction without replacing an intervening unrelated canonical fact", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    let rejectPut!: (error: unknown) => void
    apiFetch.mockReturnValueOnce(new Promise((_resolve, reject) => {
      rejectPut = reject
    }))

    try {
      const lease = timelineLease(queryClient)
      submitTimeline(lease, 4)
      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
      ingestMessages(registry, "other", messageSeedFixture("other", [{ id: "event", type: "chat", content: "old" }]))
      projectCommunityWsEventToDb(queryClient, {
        type: "community:reaction.add",
        channelId: "other",
        messageId: "event",
        emoji: "👍", userId: "peer",
      })

      rejectPut(new ApiError("forbidden", 403))
      await vi.waitFor(() => expect(registry.collections.attentionScopes.get("channel-1")?.lastUnreadSeq).toBe(4))
      expect(registry.collections.messages.get("event")?.reactions).toMatchObject([{ emoji: "👍", userIds: ["peer"] }])
      expect(reconcileAccountAttention).not.toHaveBeenCalled()
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("keeps canonical attention cleared when a failed request has a newer generation", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 3,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    let rejectFirst!: (error: unknown) => void
    apiFetch
      .mockReturnValueOnce(new Promise((_resolve, reject) => {
        rejectFirst = reject
      }))
      .mockReturnValueOnce(new Promise(() => undefined))

    try {
      const lease = timelineLease(queryClient)
      submitTimeline(lease, 3)
      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
      submitTimeline(lease, 4)

      rejectFirst(new ApiError("forbidden", 403))
      await vi.advanceTimersByTimeAsync(0)
      expect(apiFetch).toHaveBeenCalledOnce()
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("reconciles canonical attention after a committed read", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    apiFetch.mockResolvedValue({ changed: true, revision: 9, targetSeq: 4 })
    reconcileAccountAttention.mockRejectedValueOnce(new Error("attention unavailable"))

    try {
      const lease = timelineLease(queryClient)
      submitTimeline(lease, 4)
      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

      expect(reconcileAccountAttention).toHaveBeenCalledWith(registry)
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("lets an activated Inbox ticket own the pre-observer canonical clear", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    const lastMessageAt = "2026-09-27T01:00:00.000Z"
    const target: InboxRowTarget = {
      kind: "channel-direct",
      identity: JSON.stringify(["channel-direct", "server-1", "channel-1"]),
      fingerprint: inboxReadCandidateFingerprint({
        channelId: "channel-1",
        lastMessageAt,
        openerUnread: false,
      }),
      confirmationChannelId: "channel-1",
      serverId: "server-1",
      channelId: "channel-1",
      reservedThroughSeq: 4,
    }
    const receipt = vi.fn()
    const reservation = registerInboxReadReservationSurface(
      queryClient,
      "channel-1",
      vi.fn(),
    )
    armInboxReadReservationCandidate(queryClient, { channelId: "channel-1", lastMessageAt })
    activateInboxProjectionTicket(registerInboxProjectionTicket(
      queryClient,
      1,
      target,
      receipt,
    ))
    activateInboxProjectionTicket(registerInboxProjectionTicket(
      queryClient,
      2,
      target,
      vi.fn(),
    ))

    try {
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
      const lease = timelineLease(queryClient)
      const generation = submitReadIntentGeneration(lease, {
        kind: "timeline",
        channelId: "channel-1",
        messageId: "message-4",
        seq: 4,
      })!
      promoteInboxReadReservation(reservation, generation)
      publishInboxProjectionGenerationTerminal(queryClient, generation, "success")

      await vi.waitFor(() => expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ terminal: "success" })))
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("restores a canceled Inbox ticket and reconciles a conflicted cancellation", async () => {
    const run = async (conflict: boolean) => {
      const queryClient = createOwnedClient()
      const registry = createCommunityDbRegistry(queryClient, "user-1")
      await registry.preload()
      const unregister = registerCommunityDbRegistry(registry)
      ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
        scopes: [{
          scopeId: "channel-1",
          channelId: "channel-1",
          serverId: "server-1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 4,
          lastAttentionSeq: null,
          attentionCount: 0,
        }],
        items: [],
        limit: 100,
        truncated: false,
      })
      const target: InboxRowTarget = {
        kind: "channel-direct",
        identity: JSON.stringify(["channel-direct", "server-1", "channel-1"]),
        fingerprint: "focused",
        confirmationChannelId: "channel-1",
        serverId: "server-1",
        channelId: "channel-1",
        reservedThroughSeq: 4,
      }
      const ticket = registerInboxProjectionTicket(queryClient, 1, target, vi.fn())
      activateInboxProjectionTicket(ticket)
      if (conflict) {
        ingestMessages(registry, "other", messageSeedFixture("other", [{ id: "event", type: "chat", content: "old" }]))
        projectCommunityWsEventToDb(queryClient, {
          type: "community:reaction.add",
          channelId: "other",
          messageId: "event",
          emoji: "👍", userId: "peer",
        })
      }

      try {
        expect(cancelInboxProjectionTicket(ticket)).toBe(true)
        expect(registry.collections.attentionScopes.get("channel-1")?.lastUnreadSeq).toBe(4)
        expect(reconcileAccountAttention).not.toHaveBeenCalled()
        if (conflict) expect(registry.collections.messages.get("event")?.reactions).toMatchObject([{ emoji: "👍", userIds: ["peer"] }])
      } finally {
        disposeInboxReadReservation(queryClient)
        unregister()
        await registry.cleanup()
      }
    }

    await run(false)
    reconcileAccountAttention.mockClear()
    await run(true)
  })

  it("commits an active Inbox attention fence on reservation disposal", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    activateInboxProjectionTicket(registerInboxProjectionTicket(
      queryClient,
      1,
      {
        kind: "channel-direct",
        identity: "dispose",
        fingerprint: "dispose",
        confirmationChannelId: "channel-1",
        serverId: "server-1",
        channelId: "channel-1",
        reservedThroughSeq: 4,
      },
      vi.fn(),
    ))

    disposeInboxReadReservation(queryClient)
    await vi.waitFor(() => expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined())
    unregister()
    await registry.cleanup()
  })

  it.each(["commit", "rollback"] as const)(
    "%s settles a focused WS attention fence at its exact sequence",
    async (terminal) => {
      const queryClient = createOwnedClient()
      const registry = createCommunityDbRegistry(queryClient, "user-1")
      await registry.preload()
      const unregister = registerCommunityDbRegistry(registry)
      ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
        scopes: [{
          scopeId: "channel-1",
          channelId: "channel-1",
          serverId: "server-1",
          parentChannelId: null,
          ordinaryUnread: true,
          lastUnreadSeq: 4,
          lastAttentionSeq: null,
          attentionCount: 0,
        }],
        items: [],
        limit: 100,
        truncated: false,
      })
      const lease = registerInboxReadReservationSurface(
        queryClient,
        "channel-1",
        vi.fn(),
      )

      try {
        expect(armInboxReadReservationCandidate(queryClient, {
          channelId: "channel-1",
          lastMessageAt: "2026-09-27T01:00:00.000Z",
          seq: 4,
        })).toBe(true)
        expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()

        if (terminal === "commit") {
          expect(promoteInboxReadReservation(lease, 41)).toBe(true)
          await settleInboxReadReservationGeneration(queryClient, 41, true, "channel-1")
          expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
        } else {
          releaseInboxReadReservationSurface(lease)
          expect(registry.collections.attentionScopes.get("channel-1")?.lastUnreadSeq).toBe(4)
        }
      } finally {
        disposeInboxReadReservation(queryClient)
        unregister()
        await registry.cleanup()
      }
    },
  )

  it("does not duplicate a focused WS fence already owned by an Inbox ticket", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    activateInboxProjectionTicket(registerInboxProjectionTicket(
      queryClient,
      1,
      {
        kind: "channel-direct",
        identity: "existing-fence",
        fingerprint: "existing-fence",
        confirmationChannelId: "channel-1",
        serverId: "server-1",
        channelId: "channel-1",
        reservedThroughSeq: 4,
      },
      vi.fn(),
    ))
    registerInboxReadReservationSurface(queryClient, "channel-1", vi.fn())

    expect(armInboxReadReservationCandidate(queryClient, {
      channelId: "channel-1",
      lastMessageAt: "2026-09-27T01:00:00.000Z",
      seq: 4,
    })).toBe(true)
    expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()

    disposeInboxReadReservation(queryClient)
    unregister()
    await registry.cleanup()
  })

  it("keeps canonical attention restored while a transient retry waits", async () => {
    const queryClient = createOwnedClient()
    const registry = createCommunityDbRegistry(queryClient, "user-1")
    await registry.preload()
    const unregister = registerCommunityDbRegistry(registry)
    ingestAttentionSnapshot(registry, { included: { servers: [], channels: [], dms: [], profiles: [], messages: [] }, resources: resourceBundleFixture({ viewerId: registry.accountId! }),
      scopes: [{
        scopeId: "channel-1",
        channelId: "channel-1",
        serverId: "server-1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      items: [],
      limit: 100,
      truncated: false,
    })
    apiFetch
      .mockRejectedValueOnce(new ApiError("busy", 503))
      .mockReturnValueOnce(new Promise(() => undefined))

    try {
      submitTimeline(timelineLease(queryClient), 4)
      expect(registry.collections.attentionScopes.get("channel-1")).toBeUndefined()
      await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
      expect(registry.collections.attentionScopes.get("channel-1")?.lastUnreadSeq).toBe(4)

      await vi.advanceTimersByTimeAsync(251)
      expect(apiFetch).toHaveBeenCalledTimes(2)
      expect(registry.collections.attentionScopes.get("channel-1")?.lastUnreadSeq).toBe(4)
    } finally {
      disposeReadCoordinator(queryClient)
      unregister()
      await registry.cleanup()
    }
  })

  it("bounds transient retries, retains dirty intent, and resumes it later", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch
      .mockRejectedValueOnce(new ApiError("offline", 0))
      .mockRejectedValueOnce(new ApiError("busy", 503))
      .mockRejectedValueOnce(new ApiError("busy", 503))
      .mockRejectedValueOnce(new ApiError("busy", 503))
      .mockResolvedValueOnce({ changed: true, revision: 11, targetSeq: 8 })

    submitTimeline(lease, 8)
    await vi.runAllTimersAsync()
    expect(apiFetch).toHaveBeenCalledTimes(4)

    await vi.runAllTimersAsync()
    expect(apiFetch).toHaveBeenCalledTimes(4)
    resumeReadCoordinator(queryClient)
    await vi.runAllTimersAsync()
    expect(apiFetch).toHaveBeenCalledTimes(5)
    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, {


      targetRevision: 11,
    })
  })

  it("lets an authoritative snapshot cancel scheduled and in-flight work", async () => {
    const scheduledClient = createOwnedClient()
    const scheduledLease = timelineLease(scheduledClient)
    submitTimeline(scheduledLease, 6)
    projectReadCoordinatorSnapshot(scheduledClient, {
      readStates: [{ channelId: "channel-1", lastReadSeq: 6 }],
    })
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    expect(apiFetch).not.toHaveBeenCalled()

    const inFlightClient = createOwnedClient()
    const inFlightLease = timelineLease(inFlightClient)
    let resolveRequest!: (value: unknown) => void
    apiFetch.mockReturnValueOnce(new Promise((resolve) => {
      resolveRequest = resolve
    }))
    submitTimeline(inFlightLease, 10)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    const signal = apiFetch.mock.calls[0]?.[1]?.signal as AbortSignal
    projectReadCoordinatorSnapshot(inFlightClient, {
      readStates: [{ channelId: "channel-1", lastReadSeq: 10 }],
    })
    expect(signal.aborted).toBe(true)
    resolveRequest({ changed: true, revision: 12, targetSeq: 10 })
    await Promise.resolve()
    expect(reconcileAccountReadState).not.toHaveBeenCalled()
  })

  it("preserves accepted work across a deferred StrictMode-style release and remount", async () => {
    const queryClient = createOwnedClient()
    const firstLease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: true, revision: 4, targetSeq: 2 })
    submitTimeline(firstLease, 2)
    releaseReadSurface(firstLease)

    const secondLease = timelineLease(queryClient)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(submitTimeline(secondLease, 2)).toBe(false)
  })

  it("flushes one accepted target on a real route release and rejects the stale lease", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: true, revision: 4, targetSeq: 3 })

    expect(submitTimeline(lease, 3)).toBe(true)
    releaseReadSurface(lease)
    expect(submitTimeline(lease, 4)).toBe(false)
    await vi.advanceTimersByTimeAsync(0)

    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/channels/channel-1/read",
      expect.objectContaining({ body: JSON.stringify({ lastReadMessageId: "message-3" }) }),
    )
  })

  it("cancels an uncommitted navigation-owned opener without flushing it", async () => {
    const queryClient = createOwnedClient()
    const lease = registerReadSurface(
      queryClient,
      "user-1",
      { kind: "timeline", channelId: "forum-1" },
      0,
      "cancel-uncommitted",
    )
    expect(submitReadIntentGeneration(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-7",
      seq: 7,
    })).toBe(1)

    releaseReadSurface(lease)
    await vi.runAllTimersAsync()
    expect(apiFetch).not.toHaveBeenCalled()
    expect(submitReadIntentGeneration(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-8",
      seq: 8,
    })).toBeNull()
  })

  it("uses default registration semantics and confirms monotonically through the public adapter", async () => {
    const queryClient = createOwnedClient()
    const lease = registerReadSurface(queryClient, "user-1", {
      kind: "timeline",
      channelId: "channel-1",
    })
    expect(submitTimeline(lease, 6)).toBe(true)
    confirmReadSurface(lease, 6)
    confirmReadSurface(lease, 2)
    expect(submitTimeline(lease, 5)).toBe(false)
    await vi.runAllTimersAsync()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it("aborts and fences an active navigation-owned mutation on release", async () => {
    const queryClient = createOwnedClient()
    const lease = registerReadSurface(
      queryClient,
      "user-1",
      { kind: "timeline", channelId: "forum-1" },
      0,
      "cancel-uncommitted",
    )
    apiFetch.mockReturnValue(new Promise(() => undefined))
    submitReadIntentGeneration(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-7",
      seq: 7,
    })
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    const signal = apiFetch.mock.calls[0]?.[1]?.signal as AbortSignal

    releaseReadSurface(lease)

    expect(signal.aborted).toBe(true)
    expect(reconcileAccountReadState).not.toHaveBeenCalled()
  })

  it("cancels a navigation-owned retry timer and dirty generation on release", async () => {
    const queryClient = createOwnedClient()
    const lease = registerReadSurface(
      queryClient,
      "user-1",
      { kind: "timeline", channelId: "forum-1" },
      0,
      "cancel-uncommitted",
    )
    apiFetch.mockRejectedValue(new ApiError("busy", 503))
    submitReadIntentGeneration(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-7",
      seq: 7,
    })
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    expect(apiFetch).toHaveBeenCalledOnce()

    releaseReadSurface(lease)
    await vi.runAllTimersAsync()

    expect(apiFetch).toHaveBeenCalledOnce()
  })

  it.each(["snapshot", "surface"] as const)("sends a queued newer target when %s confirmation retires the active request after debounce", async (confirmation) => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch
      .mockImplementationOnce((_path: string, options: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
      }))
      .mockResolvedValueOnce({ changed: true, revision: 6, targetSeq: 8 })

    submitTimeline(lease, 3)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    const signal = apiFetch.mock.calls[0]?.[1]?.signal as AbortSignal
    submitTimeline(lease, 8)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    expect(apiFetch).toHaveBeenCalledTimes(1)

    if (confirmation === "snapshot") {
      projectReadCoordinatorSnapshot(queryClient, {
        readStates: [{ channelId: "channel-1", lastReadSeq: 3 }],
      })
    } else {
      confirmReadSurface(lease, 3)
    }
    expect(signal.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ lastReadMessageId: "message-8" }))
    disposeReadCoordinator(queryClient)
  })

  it("serializes a newer visible target behind the active request", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    let resolveFirst!: (value: unknown) => void
    apiFetch
      .mockReturnValueOnce(new Promise((resolve) => {
        resolveFirst = resolve
      }))
      .mockResolvedValueOnce({ changed: true, revision: 6, targetSeq: 8 })

    submitTimeline(lease, 3)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    submitTimeline(lease, 8)
    expect(apiFetch).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(100)
    resolveFirst({ changed: true, revision: 5, targetSeq: 3 })
    await vi.advanceTimersByTimeAsync(0)

    await vi.advanceTimersByTimeAsync(399)
    expect(apiFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)

    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.calls[1]?.[1]).toEqual(expect.objectContaining({
      body: JSON.stringify({ lastReadMessageId: "message-8" }),
    }))
  })

  it("aborts and fences an in-flight completion on account disposal", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    let resolveRequest!: (value: unknown) => void
    apiFetch.mockReturnValue(new Promise((resolve) => {
      resolveRequest = resolve
    }))

    submitTimeline(lease, 4)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    const signal = apiFetch.mock.calls[0]?.[1]?.signal as AbortSignal
    disposeReadCoordinator(queryClient)
    expect(signal.aborted).toBe(true)

    resolveRequest({ changed: true, revision: 7, targetSeq: 4 })
    await Promise.resolve()
    expect(reconcileAccountReadState).not.toHaveBeenCalled()
    expect(submitTimeline(lease, 5)).toBe(false)
  })

  it("coalesces visible forum cards through the ordinary channel transport", async () => {
    const queryClient = createOwnedClient()
    const lease = registerReadSurface(queryClient, "user-1", {
      kind: "timeline",
      channelId: "forum-1",
    })
    apiFetch.mockResolvedValue({
      changed: true,
      revision: 8,
      targetSeq: 12,
    })

    expect(submitReadIntent(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-9",
      seq: 9,
    })).toBe(true)
    expect(submitReadIntent(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-12",
      seq: 12,
    })).toBe(true)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

    expect(apiFetch).toHaveBeenCalledWith(
      "/api/community/channels/forum-1/read",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ lastReadMessageId: "opener-12" }),
        signal: expect.any(AbortSignal),
      }),
    )
    expect(submitReadIntent(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-9",
      seq: 9,
    })).toBe(false)
  })

  it("treats the ordinary forum channel cursor as card confirmation", async () => {
    const queryClient = createOwnedClient()
    const lease = registerReadSurface(queryClient, "user-1", {
      kind: "timeline",
      channelId: "forum-1",
    })
    projectReadCoordinatorSnapshot(queryClient, {
      readStates: [{ channelId: "forum-1", lastReadSeq: 12 }],
    })
    expect(submitReadIntent(lease, {
      kind: "timeline",
      channelId: "forum-1",
      messageId: "opener-12",
      seq: 12,
    })).toBe(false)
    await vi.runAllTimersAsync()
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it.each([true, false])("preserves only successful PUT confirmation after failed reconciliation and a late valid attention snapshot (committed: %s)", async (committed) => {
    const queryClient = createOwnedClient()
    const db = getCommunityDbRegistry(queryClient)!
    await db.preload()
    const at = "2026-10-08T00:00:00.000Z"
    const snapshot = (seq: number) => AccountAttentionSnapshotSchema.parse({ resources: { ...fullResourceBundleFixture("user-1", [serverResourceFixture({ id: "server-1" })], [channelResourceFixture({ id: "forum-1", serverId: "server-1", type: "forum", creatorId: "peer", lastMessageAt: at }), channelResourceFixture({ id: "channel-1", serverId: "server-1", type: "thread", parentChannelId: "forum-1", parentMessageId: "opener-1", creatorId: "peer", lastMessageAt: at })], [messageResourceFixture({ id: "opener-1", channelId: "forum-1", authorId: "peer", seq: 1, createdAt: at, content: "Title" }), messageResourceFixture({ id: `message-${seq}`, channelId: "channel-1", authorId: "peer", seq, createdAt: at, content: "Reply" })], [{ id: "peer", name: "Peer", discriminator: "0002", avatar: null, avatarVersion: 0 }]), memberships: [{ channelId: "forum-1", userId: "user-1", relation: "access", source: "explicit" }, { channelId: "channel-1", userId: "user-1", relation: "access", source: "explicit" }] },
      scopes: [{ scopeId: "channel-1", channelId: "channel-1", serverId: "server-1", parentChannelId: "forum-1", ordinaryUnread: true, lastUnreadSeq: seq, lastAttentionSeq: seq, attentionCount: 1 }],
      items: [{ id: `reply:message-${seq}`, kind: "reply", sourceId: `message-${seq}`, scopeId: "channel-1", messageId: `message-${seq}`, actorUserId: "peer", createdAt: at }],
      limit: 100, truncated: false,
      included: {
        servers: [{ id: "server-1", name: "Server", discriminator: "0001" }],
        channels: [
          { id: "forum-1", serverId: "server-1", name: "Forum", type: "forum", parentChannelId: null, parentMessageId: null, creatorId: "peer", archived: false, lastMessageAt: at },
          { id: "channel-1", serverId: "server-1", name: "Post", type: "thread", parentChannelId: "forum-1", parentMessageId: "opener-1", creatorId: "peer", archived: false, lastMessageAt: at, openerSeq: 1, openerUnread: true },
        ],
        dms: [], profiles: [{ userId: "peer", name: "Peer", discriminator: "0002", avatar: "P", avatarVersion: 0 }],
        messages: [
          { id: "opener-1", channelId: "forum-1", type: "chat", authorId: "peer", seq: 1, createdAt: at, content: "Title" },
          { id: `message-${seq}`, channelId: "channel-1", type: "chat", authorId: "peer", seq, createdAt: at, content: "Reply" },
        ],
      },
    })
    const token = captureCommunityLiveSnapshotToken(queryClient)
    const lease = timelineLease(queryClient)
    if (committed) apiFetch.mockResolvedValue({ changed: true, revision: 14, targetSeq: 4 })
    else apiFetch.mockRejectedValue(new ApiError("forbidden", 403))
    reconcileAccountReadState.mockRejectedValue(new Error("snapshot unavailable"))
    submitTimeline(lease, 4)
    await expect(flushPendingReadIntents(queryClient)).resolves.toMatchObject({ consumed: false, cutoff: 1 })
    releaseReadSurface(lease)
    await vi.advanceTimersByTimeAsync(1)
    expect(db.collections.readStates.get("channel-1")?.lastReadSeq).toBe(committed ? 4 : undefined)
    expect(await publishAccountAttentionSnapshot(queryClient, { snapshot: snapshot(4), proof: { token, signal: undefined } })).toBe("published")
    if (committed) {
      expect(db.collections.attentionScopes.get("channel-1")).toBeUndefined()
      expect(db.collections.attentionItems.get("reply:message-4")).toBeUndefined()
    } else {
      expect(db.collections.attentionScopes.get("channel-1")).toMatchObject({ ordinaryUnread: true, attentionCount: 1 })
      expect(db.collections.attentionItems.get("reply:message-4")).toBeDefined()
    }
    ingestAttentionSnapshot(db, snapshot(5))
    expect(db.collections.attentionScopes.get("channel-1")).toMatchObject({ ordinaryUnread: true, lastUnreadSeq: 5, attentionCount: 1 })
    expect(db.collections.attentionItems.get("reply:message-5")).toBeDefined()
  })

  it("absorbs reconciliation failures after a committed read response", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: true, revision: 14, targetSeq: 4 })
    reconcileAccountReadState.mockRejectedValue(new Error("snapshot unavailable"))

    submitTimeline(lease, 4)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    await Promise.resolve()

    expect(apiFetch).toHaveBeenCalledOnce()
    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, {


      targetRevision: 14,
    })
  })

  it("cancels a queued transient retry when a snapshot confirms its target", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockRejectedValue(new ApiError("busy", 503))

    submitTimeline(lease, 6)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    expect(apiFetch).toHaveBeenCalledOnce()

    projectReadCoordinatorSnapshot(queryClient, {
      readStates: [{ channelId: "channel-1", lastReadSeq: 6 }],
    })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(apiFetch).toHaveBeenCalledOnce()
  })

  it("flushes accepted work before its debounce and consumes only after reconciliation", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: true, revision: 15, targetSeq: 4 })

    submitTimeline(lease, 4)
    const work = flushPendingReadIntents(queryClient)
    await expect(work).resolves.toEqual({ consumed: true, cutoff: 1 })
    expect(apiFetch).toHaveBeenCalledOnce()
    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, {


      targetRevision: 15,
    })
  })

  it("joins an active attempt and drains only work accepted by its cutoff", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    let resolveFirst!: (value: unknown) => void
    apiFetch
      .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ changed: true, revision: 17, targetSeq: 8 })

    submitTimeline(lease, 3)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    submitTimeline(lease, 8)
    const work = flushPendingReadIntents(queryClient)
    resolveFirst({ changed: true, revision: 16, targetSeq: 3 })

    await expect(work).resolves.toEqual({ consumed: true, cutoff: 2 })
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.calls[1]?.[1]).toEqual(expect.objectContaining({
      body: JSON.stringify({ lastReadMessageId: "message-8" }),
    }))
  })

  it("freezes the cutoff and preserves a later intent's original debounce", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    let resolvePut!: (value: unknown) => void
    let resolveReconcile!: () => void
    apiFetch
      .mockReturnValueOnce(new Promise((resolve) => { resolvePut = resolve }))
      .mockResolvedValueOnce({ changed: true, revision: 19, targetSeq: 9 })
    reconcileAccountReadState
      .mockReturnValueOnce(new Promise<void>((resolve) => { resolveReconcile = resolve }))
      .mockResolvedValue(undefined)

    submitTimeline(lease, 3)
    const firstFlush = flushPendingReadIntents(queryClient)
    submitTimeline(lease, 6)
    await vi.advanceTimersByTimeAsync(100)
    resolvePut({ changed: true, revision: 18, targetSeq: 3 })
    await vi.waitFor(() => expect(reconcileAccountReadState).toHaveBeenCalledOnce())
    submitTimeline(lease, 9)
    resolveReconcile()

    await expect(firstFlush).resolves.toEqual({
      consumed: false,
      cutoff: 1,
      deferred: true,
    })
    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, {


      targetRevision: 18,
    })
    expect(apiFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(499)
    expect(apiFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.calls[1]?.[1]).toEqual(expect.objectContaining({
      body: JSON.stringify({ lastReadMessageId: "message-9" }),
    }))
  })

  it("defers Inbox/DM when the owner already queued a later generation", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: true, revision: 20, targetSeq: 4 })

    submitTimeline(lease, 4)
    const work = flushPendingReadIntents(queryClient, {
      deferInboxDms: () => true,
    })

    await expect(work).resolves.toEqual({
      consumed: false,
      cutoff: 1,
      deferred: true,
    })
    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, {


      targetRevision: 20,
    })
  })

  it("returns an unconsumed result without waiting through retry backoff", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockRejectedValue(new ApiError("busy", 503))

    submitTimeline(lease, 4)
    await expect(flushPendingReadIntents(queryClient)).resolves.toEqual({
      consumed: false,
      cutoff: 1,
    })
    expect(apiFetch).toHaveBeenCalledOnce()
  })

  it("returns unconsumed when a joined active attempt fails", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    let rejectRequest!: (error: unknown) => void
    apiFetch.mockReturnValue(new Promise((_resolve, reject) => {
      rejectRequest = reject
    }))

    submitTimeline(lease, 4)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    const work = flushPendingReadIntents(queryClient)
    rejectRequest(new ApiError("busy", 503))

    await expect(work).resolves.toEqual({ consumed: false, cutoff: 1 })
    expect(apiFetch).toHaveBeenCalledOnce()
  })

  it("fences a rejected mutation completion after disposal", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    let rejectRequest!: (error: unknown) => void
    apiFetch.mockReturnValue(new Promise((_resolve, reject) => {
      rejectRequest = reject
    }))

    submitTimeline(lease, 4)
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)
    disposeReadCoordinator(queryClient)
    rejectRequest(new Error("aborted"))
    await vi.waitFor(() => expect(reconcileAccountReadState).not.toHaveBeenCalled())
  })

  it("fences committed read reconciliation after account disposal", async () => {
    const queryClient = createOwnedClient()
    const data = {
      servers: [{
        serverId: "s1",
        channels: [{
          channelId: "channel-1",
          lastMessageAt: "2026-08-27T01:00:00.000Z",
          hasDirectUnread: true,
          children: [],
        }],
      }],
      dms: [],
    }
    const reservation = registerInboxReadReservationSurface(
      queryClient,
      "channel-1",
      vi.fn(),
    )
    armInboxReadReservationCandidate(queryClient, { channelId: "channel-1", lastMessageAt: "2026-08-27T01:00:00.000Z" })
    const lease = timelineLease(queryClient)
    const generation = submitReadIntentGeneration(lease, {
      kind: "timeline",
      channelId: "channel-1",
      messageId: "message-4",
      seq: 4,
    })!
    const { promoteInboxReadReservation } = await import("./inbox-read-reservation")
    promoteInboxReadReservation(reservation, generation)
    apiFetch.mockResolvedValue({ changed: true, revision: 20, targetSeq: 4 })
    let releaseReconciliation!: () => void
    reconcileAccountReadState.mockReturnValue(new Promise<void>(resolve => { releaseReconciliation = resolve }))
    const work = flushPendingReadIntents(queryClient)
    await vi.waitFor(() => expect(reconcileAccountReadState).toHaveBeenCalledOnce())
    disposeReadCoordinator(queryClient)
    releaseReconciliation()
    await expect(work).resolves.toEqual({ consumed: false, cutoff: generation })
    expect(reconcileAccountReadState).toHaveBeenCalledOnce()

  })

  it("does not consume a committed read whose authoritative refresh fails", async () => {
    const queryClient = createOwnedClient()
    const lease = timelineLease(queryClient)
    apiFetch.mockResolvedValue({ changed: true, revision: 20, targetSeq: 4 })
    reconcileAccountReadState.mockRejectedValue(new Error("surface refresh failed"))

    submitTimeline(lease, 4)
    await expect(flushPendingReadIntents(queryClient)).resolves.toEqual({
      consumed: false,
      cutoff: 1,
    })
  })

  it("publishes success only after the owned Inbox reconciliation settles", async () => {
    const queryClient = createOwnedClient()
    const target: InboxRowTarget = {
      kind: "channel-direct",
      identity: JSON.stringify(["channel-direct", "s1", "channel-1"]),
      fingerprint: inboxReadCandidateFingerprint({
        channelId: "channel-1",
        lastMessageAt: "2026-08-27T01:00:00.000Z",
        openerUnread: false,
      }),
      confirmationChannelId: "channel-1",
      serverId: "s1",
      channelId: "channel-1",
    }
    const receipt = vi.fn()
    activateInboxProjectionTicket(registerInboxProjectionTicket(
      queryClient,
      1,
      target,
      receipt,
    ))
    const reservation = registerInboxReadReservationSurface(
      queryClient,
      "channel-1",
      vi.fn(),
    )
    armInboxReadReservationCandidate(queryClient, { channelId: "channel-1", lastMessageAt: "2026-08-27T01:00:00.000Z" })
    const readLease = timelineLease(queryClient)
    const generation = submitReadIntentGeneration(readLease, {
      kind: "timeline",
      channelId: "channel-1",
      messageId: "message-4",
      seq: 4,
    })!
    const { promoteInboxReadReservation } = await import("./inbox-read-reservation")
    promoteInboxReadReservation(reservation, generation)
    apiFetch.mockResolvedValue({ changed: true, revision: 20, targetSeq: 4 })
    let resolveReconciliation!: () => void
    reconcileAccountReadState.mockReturnValue(new Promise<void>((resolve) => {
      resolveReconciliation = resolve
    }))

    const work = flushPendingReadIntents(queryClient)
    await vi.waitFor(() => expect(reconcileAccountReadState).toHaveBeenCalled())
    expect(receipt).not.toHaveBeenCalled()
    resolveReconciliation()
    await expect(work).resolves.toEqual({ consumed: true, cutoff: generation })
    expect(receipt).toHaveBeenCalledWith(expect.objectContaining({
      terminal: "success",
      disposition: "retire",
    }))
  })

  it("publishes deferred and reconciliation-error receipts as deterministic rollback", async () => {
    const run = async (mode: "deferred" | "error") => {
      const queryClient = createOwnedClient()
      const target: InboxRowTarget = {
        kind: "channel-direct",
        identity: JSON.stringify(["channel-direct", "s1", "channel-1"]),
        fingerprint: inboxReadCandidateFingerprint({
          channelId: "channel-1",
          lastMessageAt: "2026-08-27T01:00:00.000Z",
          openerUnread: false,
        }),
        confirmationChannelId: "channel-1",
        serverId: "s1",
        channelId: "channel-1",
      }
      const receipt = vi.fn()
      activateInboxProjectionTicket(registerInboxProjectionTicket(
        queryClient,
        1,
        target,
        receipt,
      ))
      const reservation = registerInboxReadReservationSurface(
        queryClient,
        "channel-1",
        vi.fn(),
      )
      armInboxReadReservationCandidate(queryClient, { channelId: "channel-1", lastMessageAt: "2026-08-27T01:00:00.000Z" })
      const readLease = timelineLease(queryClient)
      const generation = submitReadIntentGeneration(readLease, {
        kind: "timeline",
        channelId: "channel-1",
        messageId: "message-4",
        seq: 4,
      })!
      const { promoteInboxReadReservation } = await import("./inbox-read-reservation")
      promoteInboxReadReservation(reservation, generation)
      apiFetch.mockResolvedValue({ changed: true, revision: 20, targetSeq: 4 })
      if (mode === "error") {
        reconcileAccountReadState.mockRejectedValue(new Error("refresh failed"))
      }
      await flushPendingReadIntents(queryClient, mode === "deferred"
        ? { deferInboxDms: () => true }
        : undefined)
      expect(receipt).toHaveBeenCalledWith(expect.objectContaining({
        terminal: mode,
        disposition: "rollback",
        observedFingerprint: null,
      }))
    }
    await run("deferred")
    apiFetch.mockReset()
    reconcileAccountReadState.mockReset().mockImplementation(async (client) => { const registry = getCommunityDbRegistry(client); if (registry) await reconcileAccountAttention(registry) })
    await run("error")
  })

  it("mutates scopes in place without cloning the Map and notifies state subscribers only on localPosition or dispose changes", () => {
    const queryClient = createOwnedClient()
    const coordinator = getReadCoordinator(queryClient, "user-1")
    const initialScopesRef = coordinator.state.get().scopes
    let notifications = 0
    const subscription = coordinator.state.subscribe(() => {
      notifications += 1
    })
    try {
      const lease = registerReadSurface(queryClient, "user-1", { kind: "timeline", channelId: "channel-1" }, 0)
      expect(coordinator.state.get().scopes).toBe(initialScopesRef)
      expect(notifications).toBe(0)

      confirmReadSurface(lease, 1)
      expect(coordinator.state.get().scopes).toBe(initialScopesRef)
      expect(notifications).toBe(0)

      // Advancing localPosition via flush-policy submit notifies narrow subscribers without cloning scopes.
      expect(submitReadIntent(lease, { kind: "timeline", channelId: "channel-1", messageId: "m2", seq: 2 })).toBe(true)
      expect(coordinator.state.get().scopes).toBe(initialScopesRef)
      expect(notifications).toBe(1)
      expect(getLocalReadingPosition(queryClient, "channel-1")?.seq).toBe(2)

      // Cancel-uncommitted release or confirm transitions do not clone scopes or wake localPosition subscribers.
      const cancelLease = registerReadSurface(queryClient, "user-1", { kind: "timeline", channelId: "channel-2" }, 0, "cancel-uncommitted")
      expect(submitReadIntent(cancelLease, { kind: "timeline", channelId: "channel-2", messageId: "m1", seq: 1 })).toBe(true)
      expect(coordinator.state.get().scopes).toBe(initialScopesRef)
      expect(notifications).toBe(1)

      releaseReadSurface(cancelLease)
      expect(coordinator.state.get().scopes).toBe(initialScopesRef)
      expect(notifications).toBe(1)

      // Disposing clears scopes in place and notifies subscribers so localPosition resets to null.
      disposeReadCoordinator(queryClient)
      expect(coordinator.state.get().scopes).toBe(initialScopesRef)
      expect(initialScopesRef.size).toBe(0)
      expect(notifications).toBe(2)
      expect(getLocalReadingPosition(queryClient, "channel-1")).toBeNull()
    } finally {
      subscription.unsubscribe()
    }
  })

  async function seedContiguousReadClient(opts: {
    channelType?: "text" | "forum"
    clock?: number
    lastUnreadSeq?: number
    attentionInvalidated?: boolean
    todosTruncated?: boolean
    attentionTruncated?: boolean
    unresolvedItem?: boolean
  } = {}) {
    const queryClient = createOwnedClient()
    const registry = getCommunityDbRegistry(queryClient)!
    await registry.preload()
    const clock = opts.clock ?? 10
    const channelType = opts.channelType ?? "text"
    const channelId = "channel-1"
    await registry.collections.channels.utils.writeUpsert(
      canonicalChannelRow(channelResourceFixture({ id: channelId, serverId: "server-1", type: channelType })),
    )
    await registry.collections.readStateClock.utils.writeUpsert({ id: "account", revision: clock })
    await registry.collections.attentionScopes.utils.writeUpsert({
      scopeId: channelId,
      channelId,
      serverId: "server-1",
      parentChannelId: null,
      ordinaryUnread: true,
      passiveUnread: false,
      unreadCount: 1,
      attentionCount: 0,
      lastUnreadSeq: opts.lastUnreadSeq ?? 4,
      lastAttentionSeq: null,
    })
    if (opts.unresolvedItem) {
      await registry.collections.attentionItems.utils.writeUpsert({
        id: "mention:m-unresolved",
        kind: "mention",
        scopeId: channelId,
        messageId: "m-unresolved",
        sourceId: "m-unresolved",
        actorUserId: "u-2",
        createdAt: "2026-12-16T00:00:00.000Z",
      })
    }
    const attentionKey = communityKeys.accountAttention()
    queryClient.setQueryData(attentionKey, {
      loaded: true,
      readRevision: clock,
      todosTruncated: opts.todosTruncated ?? false,
    })
    const query = queryClient.getQueryCache().find({ queryKey: attentionKey, exact: true })!
    if (opts.attentionTruncated) {
      query.setOptions({ ...query.options, meta: { ...query.options.meta, attentionTruncated: true } })
    }
    if (opts.attentionInvalidated) {
      query.invalidate()
    }
    ingestMessages(registry, channelId, messageSeedFixture(channelId, [
      { id: "message-4", seq: 4, content: "hi", createdAt: "2026-12-16T00:00:04.000Z" },
    ]))
    return { queryClient, registry }
  }

  it("advances readStateClock and accountAttention contiguously on own PUT /read without HTTP reconciliation when all 6 guards pass", async () => {
    const { queryClient, registry } = await seedContiguousReadClient({ clock: 10, lastUnreadSeq: 4 })
    const lease = registerReadSurface(queryClient, "user-1", { kind: "timeline", channelId: "channel-1" }, 0)
    apiFetch.mockResolvedValue({ changed: true, revision: 11, targetSeq: 4 })

    submitReadIntent(lease, { kind: "timeline", channelId: "channel-1", messageId: "message-4", seq: 4 })
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

    expect(apiFetch).toHaveBeenCalledOnce()
    expect(reconcileAccountReadState).not.toHaveBeenCalled()
    expect(reconcileAccountAttention).not.toHaveBeenCalled()
    expect(registry.collections.readStateClock.get("account")?.revision).toBe(11)
    expect(queryClient.getQueryData(communityKeys.accountAttention())).toEqual({
      loaded: true,
      readRevision: 11,
      todosTruncated: false,
    })
  })

  it.each([
    { label: "non-contiguous revision", seed: { clock: 10 }, response: { changed: true, revision: 12, targetSeq: 4 } },
    { label: "invalidated accountAttention (pending channel B)", seed: { clock: 10, attentionInvalidated: true }, response: { changed: true, revision: 11, targetSeq: 4 } },
    { label: "forum parent channel (openerUnread)", seed: { clock: 10, channelType: "forum" as const }, response: { changed: true, revision: 11, targetSeq: 4 } },
    { label: "partial read (targetSeq < lastUnreadSeq)", seed: { clock: 10, lastUnreadSeq: 6 }, response: { changed: true, revision: 11, targetSeq: 4 } },
    { label: "unresolved attention item without seq", seed: { clock: 10, unresolvedItem: true }, response: { changed: true, revision: 11, targetSeq: 4 } },
    { label: "todosTruncated snapshot", seed: { clock: 10, todosTruncated: true }, response: { changed: true, revision: 11, targetSeq: 4 } },
    { label: "attentionTruncated snapshot", seed: { clock: 10, attentionTruncated: true }, response: { changed: true, revision: 11, targetSeq: 4 } },
  ])("falls back to reconcileAccountReadState when guard fails: $label", async ({ seed, response }) => {
    const { queryClient } = await seedContiguousReadClient(seed)
    const lease = registerReadSurface(queryClient, "user-1", { kind: "timeline", channelId: "channel-1" }, 0)
    apiFetch.mockResolvedValue(response)

    submitReadIntent(lease, { kind: "timeline", channelId: "channel-1", messageId: "message-4", seq: 4 })
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

    expect(reconcileAccountReadState).toHaveBeenCalledWith(queryClient, { targetRevision: response.revision })
  })

  it("waitForInFlightOwnReadIfContiguous yields to an active own PUT /read for clock + 1 and returns null otherwise", async () => {
    const { queryClient, registry } = await seedContiguousReadClient({ clock: 10 })
    const lease = registerReadSurface(queryClient, "user-1", { kind: "timeline", channelId: "channel-1" }, 0)
    let resolveRead!: (value: { changed: boolean; revision: number; targetSeq: number }) => void
    apiFetch.mockReturnValue(new Promise((resolve) => { resolveRead = resolve }))

    expect(waitForInFlightOwnReadIfContiguous(queryClient, 11)).toBeNull()

    submitReadIntent(lease, { kind: "timeline", channelId: "channel-1", messageId: "message-4", seq: 4 })
    await vi.advanceTimersByTimeAsync(READ_COORDINATOR_DEBOUNCE_MS)

    expect(waitForInFlightOwnReadIfContiguous(queryClient, 12)).toBeNull()
    const wait = waitForInFlightOwnReadIfContiguous(queryClient, 11)
    expect(wait).not.toBeNull()

    let settled = false
    void wait!.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    resolveRead({ changed: true, revision: 11, targetSeq: 4 })
    await wait
    expect(settled).toBe(true)
    expect(registry.collections.readStateClock.get("account")?.revision).toBe(11)
  })
})
