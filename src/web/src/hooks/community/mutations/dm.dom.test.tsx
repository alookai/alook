import { createElement, type PropsWithChildren } from "react"
import { useQuery } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { communityKeys } from "@/lib/query-keys"
import { captureCommunityLiveSnapshotToken, publishCommunityCreatedChannel } from "@/lib/community-db/sync"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { useCreateOrGetDm, usePinDm } from "./dm"

const api = vi.fn()
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => api(...args), toastApiError: vi.fn() }))

beforeEach(() => { api.mockReset() })

describe("DM open completion", () => {
  it("returns the authorized target while its active sidebar refresh is held", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)
    const initial = { conversations: [] }
    client.setQueryData(communityKeys.dms(), initial)
    let release!: (value: typeof initial) => void
    const refresh = vi.fn(() => new Promise<typeof initial>(resolve => { release = resolve }))
    api.mockResolvedValue({ conversation: { id: "dm-a" } })
    const view = renderHook(() => {
      const sidebar = useQuery({ queryKey: communityKeys.dms(), queryFn: refresh, staleTime: Infinity })
      return { sidebar, open: useCreateOrGetDm() }
    }, { wrapper })
    try {
      let target: unknown
      await act(async () => { target = await view.result.current.open.mutateAsync({ userId: "peer-a" }) })
      expect(target).toEqual({ conversation: { id: "dm-a" } })
      expect(refresh).toHaveBeenCalledOnce()
      expect(client.getQueryState(communityKeys.dms())?.fetchStatus).toBe("fetching")
      expect(view.result.current.sidebar.data).toBe(initial)
      await act(async () => { release(initial) })
      await waitFor(() => expect(view.result.current.sidebar.isFetching).toBe(false))
    } finally { release?.(initial); view.unmount() }
  })

  it("keeps a failed command from reporting a target or refreshing the sidebar", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)
    const invalidate = vi.spyOn(client, "invalidateQueries")
    api.mockRejectedValue(new Error("not allowed"))
    const view = renderHook(() => useCreateOrGetDm(), { wrapper })
    await act(async () => { await expect(view.result.current.mutateAsync({ userId: "peer-a" })).rejects.toThrow("not allowed") })
    expect(invalidate).not.toHaveBeenCalled()
    view.unmount()
  })

  it("synchronously seeds DM channel and peer access memberships so first-send ownerSign resolves before dms refresh completes", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const { profileResourceFixture } = await import("@/test/community-resource-fixtures")
    const { resolveCanonicalMessageSignSpec } = await import("@/lib/community/messages/owner-message-sign-context")
    await writeCommunityCollectionRows(
      registry,
      "profiles",
      [
        profileResourceFixture({ id: "viewer", name: "Gus", discriminator: "1813" }),
        profileResourceFixture({ id: "bot-peer", name: "Butler", discriminator: "6524", kind: "bot" }),
      ],
      (row) => row.id,
    )
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client, registry, userId: "viewer" }, children)
    const initial = { conversations: [] }
    client.setQueryData(communityKeys.dms(), initial)
    let release!: (value: typeof initial) => void
    const refresh = vi.fn(() => new Promise<typeof initial>((resolve) => { release = resolve }))
    api.mockResolvedValueOnce({
      conversation: {
        id: "dm-new-bot",
        createdAt: "2027-01-02T00:00:00.000Z",
        lastMessageAt: null,
      },
    })

    const view = renderHook(() => {
      const sidebar = useQuery({ queryKey: communityKeys.dms(), queryFn: refresh, staleTime: Infinity })
      return { sidebar, open: useCreateOrGetDm() }
    }, { wrapper })
    try {
      await act(async () => {
        await view.result.current.open.mutateAsync({ userId: "bot-peer" })
      })
      // Even while sidebar dms() refresh is still pending, registry already has channel + access memberships for signing
      expect(client.getQueryState(communityKeys.dms())?.fetchStatus).toBe("fetching")
      expect(registry.collections.channels.get("dm-new-bot")).toMatchObject({ id: "dm-new-bot", type: "dm" })
      expect(registry.collections.channelMemberships.get("dm-new-bot:viewer:access")).toBeDefined()
      expect(registry.collections.channelMemberships.get("dm-new-bot:bot-peer:access")).toBeDefined()
      expect(resolveCanonicalMessageSignSpec(registry, "dm-new-bot", "viewer")).toEqual({
        kind: "message",
        conversationRef: "/.dm/Gus#1813",
        replyToRef: null,
        dmRecipientHandle: "butler#6524",
      })
      await act(async () => { release(initial) })
    } finally {
      release?.(initial)
      view.unmount()
    }
  })

  it("fences seeded DM and peer access memberships against stale in-flight authoritative ingestDms", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer")
    const { writeCommunityCollectionRows } = await import("@/lib/community-db/write")
    const { profileResourceFixture } = await import("@/test/community-resource-fixtures")
    const { resolveCanonicalMessageSignSpec } = await import("@/lib/community/messages/owner-message-sign-context")
    const { publishCommunityLiveSnapshot } = await import("@/lib/community-db/sync")
    await writeCommunityCollectionRows(
      registry,
      "profiles",
      [
        profileResourceFixture({ id: "viewer", name: "Gus", discriminator: "1813" }),
        profileResourceFixture({ id: "bot-peer", name: "Butler", discriminator: "6524", kind: "bot" }),
      ],
      (row) => row.id,
    )
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client, registry, userId: "viewer" }, children)

    // Capture a stale snapshot token BEFORE useCreateOrGetDm runs (simulating an in-flight GET /api/community/dms)
    const staleToken = captureCommunityLiveSnapshotToken(client)
    api.mockResolvedValueOnce({
      conversation: {
        id: "dm-raced-bot",
        createdAt: "2027-01-02T00:00:00.000Z",
        lastMessageAt: null,
      },
    })

    const view = renderHook(() => useCreateOrGetDm(), { wrapper })
    try {
      await act(async () => {
        await view.result.current.mutateAsync({ userId: "bot-peer" })
      })
      expect(registry.runtime.ws.get().channelAccessScopes.get("dm-raced-bot")).toBeDefined()

      // Older authoritative dms() response lands WITHOUT dm-raced-bot
      await act(async () => {
        await publishCommunityLiveSnapshot(client, {
          snapshot: { kind: "dms", data: { conversations: [] } },
          proof: { kind: "structural", token: staleToken, signal: undefined },
        })
      })

      // Event-fenced DM channel, peer membership, and signing metadata must survive intact
      expect(registry.collections.channels.get("dm-raced-bot")).toMatchObject({ id: "dm-raced-bot", type: "dm" })
      expect(registry.collections.channelMemberships.get("dm-raced-bot:viewer:access")).toBeDefined()
      expect(registry.collections.channelMemberships.get("dm-raced-bot:bot-peer:access")).toBeDefined()
      expect(resolveCanonicalMessageSignSpec(registry, "dm-raced-bot", "viewer")).toEqual({
        kind: "message",
        conversationRef: "/.dm/Gus#1813",
        replyToRef: null,
        dmRecipientHandle: "butler#6524",
      })
    } finally {
      view.unmount()
    }
  })
})

describe("DM pin optimistic publication", () => {
  it("persists confirmed pinnedAt into canonical channels on commit without snapping back before WS or refetch", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)
    await publishCommunityCreatedChannel(
      client,
      channelResourceFixture({ id: "dm_1", serverId: null, type: "dm", name: null, createdAt: "2026-12-10T00:00:00.000Z" }),
      { token: captureCommunityLiveSnapshotToken(client) },
    )

    let resolvePin!: (value: { channelId: string; pinnedAt: string }) => void
    api.mockImplementationOnce(() => new Promise((resolve) => { resolvePin = resolve }))

    const view = renderHook(() => usePinDm(), { wrapper })
    try {
      let pending!: Promise<unknown>
      act(() => {
        pending = view.result.current.mutateAsync({ channelId: "dm_1", pinned: true })
      })

      // Optimistic state applies immediately before HTTP resolves.
      await waitFor(() => {
        expect(typeof registry.collections.channels.get("dm_1")?.pinnedAt).toBe("string")
      })

      // Confirm with server timestamp; after transaction.commit(), canonical collection must retain pinnedAt (no snap-back).
      await act(async () => {
        resolvePin({ channelId: "dm_1", pinnedAt: "2026-12-11T08:15:00.000Z" })
        await pending
      })
      expect(registry.collections.channels.get("dm_1")?.pinnedAt).toBe("2026-12-11T08:15:00.000Z")

      // Unpin clears canonical pinnedAt to null on commit as well.
      api.mockResolvedValueOnce({ channelId: "dm_1", pinnedAt: null })
      await act(async () => {
        await view.result.current.mutateAsync({ channelId: "dm_1", pinned: false })
      })
      expect(registry.collections.channels.get("dm_1")?.pinnedAt).toBeNull()
    } finally {
      view.unmount()
    }
  })
})
