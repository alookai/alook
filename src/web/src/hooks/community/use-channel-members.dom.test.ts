import { BUSINESS_SCHEMA_VERSION, CommunityMembersReadSchema, type CommunityMemberRelation, type CommunityResourceProfile } from "@alook/shared"
import { createElement, type PropsWithChildren } from "react"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { onlineManager } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { PARTICIPANT_SOURCE } from "@alook/shared/constants/community"
import { channelMembershipKey, profileSchema, serverMembershipKey } from "@/lib/community-db/schema"
import { communityKeys } from "@/lib/query-keys"

const profile = (id: string, name: string, discriminator = "0042", avatarVersion = 0): CommunityResourceProfile => ({ id, name, discriminator, avatar: name[0], avatarVersion })
const relationRow = (channelId: string, userId: string, relation: CommunityMemberRelation["relation"] = "access", source: CommunityMemberRelation["source"] = "explicit", role: string | null = "member", memberId: string | null = `membership_${userId}`, isCreator = false): CommunityMemberRelation => ({ channelId, userId, relation, source, role, memberId, isCreator })
const roster = (channelId: string, relation: CommunityMemberRelation["relation"], members: CommunityMemberRelation[], profiles: CommunityResourceProfile[]) => CommunityMembersReadSchema.parse({ contractVersion: BUSINESS_SCHEMA_VERSION, channelId, relation, members, profiles })

const apiFetchMock = vi.fn()

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

beforeEach(() => {
  apiFetchMock.mockReset()
})

describe("useChannelMembers", () => {
  it("retains authorized canonical access members on transport failure and recovers through the same refetch", async () => {
    const { useChannelMembers } = await import("./use-channel-members")
    const { publishCommunityChannelMembersSnapshot, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    const owner = await createCommunityQueryOwner()
    const peer = relationRow("private", "peer", "access", "explicit", "member", "m-peer")
    await publishCommunityChannelMembersSnapshot(owner.client, "server", "private", "access", [peer], { token: captureCommunityLiveSnapshotToken(owner.client) }, [profile("peer", "Peer")])
    apiFetchMock.mockRejectedValue(new Error("controlled first read failure"))
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const rendered = renderHook(() => useChannelMembers("private", true, "server", "access"), { wrapper })
    await waitFor(() => expect(rendered.result.current).toMatchObject({ isError: true, failed: true, members: [expect.objectContaining({ userId: "peer", discriminator: "0042" })] }))
    expect(rendered.result.current.data).toBeUndefined()
    apiFetchMock.mockResolvedValue(roster("private", "access", [peer], [profile("peer", "Peer")]))
    await act(async () => { await rendered.result.current.refetch() })
    await waitFor(() => expect(rendered.result.current).toMatchObject({ isSuccess: true, loading: false, failed: false, members: [expect.objectContaining({ userId: "peer" })] }))
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })
  it("keeps an orphan roster unknown until a successful empty response and withdraws disabled access candidates", async () => {
    const { useChannelMembers } = await import("./use-channel-members")
    const owner = await createCommunityQueryOwner()
    apiFetchMock.mockResolvedValue(roster("private", "access", [relationRow("private", "peer", "access", "explicit", "member", "m-peer")], []))
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const rendered = renderHook(({ enabled }) => useChannelMembers("private", enabled, "server", "access"), { wrapper, initialProps: { enabled: true } })
    await waitFor(() => expect(rendered.result.current).toMatchObject({ isSuccess: true, loading: false, failed: true }))
    await act(async () => owner.registry.collections.profiles.utils.writeUpsert(profileSchema.parse(profile("peer", "Peer"))))
    await waitFor(() => expect(rendered.result.current).toMatchObject({ loading: false, failed: false, members: [expect.objectContaining({ userId: "peer", discriminator: "0042" })] }))
    expect(rendered.result.current.profiles.get("peer")?.discriminator).toBe("0042")
    await act(async () => owner.registry.collections.serverMemberships.utils.writeDelete(serverMembershipKey("server", "peer")))
    await waitFor(() => expect(rendered.result.current).toMatchObject({ loading: false, failed: true, members: [], observed: false }))
    expect(rendered.result.current.data).toBeUndefined()
    expect(rendered.result.current.isCurrentRead()).toBe(false)
    apiFetchMock.mockResolvedValue(roster("private", "access", [], []))
    await act(async () => { await rendered.result.current.refetch() })
    await waitFor(() => expect(rendered.result.current).toMatchObject({ loading: false, failed: false, data: { members: [] }, observed: true }))
    rendered.rerender({ enabled: false })
    expect(rendered.result.current).toMatchObject({ loading: false, failed: false, members: [] })
    expect(rendered.result.current.data).toBeUndefined()
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
  })
  it("fetches the roster through the identity-aware query function", async () => {
    apiFetchMock.mockResolvedValue(roster("private/channel", "access", [relationRow("private/channel", "member_1", "access", "explicit", "member", "membership_1")], [profile("member_1", "Alice", "0042", 4)]))
    const { useChannelMembers } = await import("./use-channel-members")
    const queryClient = (await createCommunityQueryOwner()).client
    const wrapper = ({ children }: PropsWithChildren) => createElement(
      QueryClientProvider,
      { client: queryClient },
      children,
    )
    const rendered = renderHook(() => useChannelMembers("private/channel", true, "server_1"), { wrapper })

    await waitFor(() => {
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/api/community/channels/private%2Fchannel/members?relation=access",
        expect.objectContaining({ signal: expect.any(AbortSignal), authenticationAccount: "viewer" }),
      )
    })
    await waitFor(() => expect(rendered.result.current.members).toHaveLength(1))
  })

  it("renders a DM access pair without inventing a server membership or role", async () => {
    const { useChannelMembers } = await import("./use-channel-members")
    const { publishCommunityChannelMetadata, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    const owner = await createCommunityQueryOwner()
    await publishCommunityChannelMetadata(owner.client, { metadata: { categoryId: null, topic: "", position: 0, messageCount: 0, createdAt: "2026-10-01T00:00:00Z", id: "dm", serverId: null, name: null, type: "dm", parentChannelId: null, parentMessageId: null, creatorId: null, archived: false, lastMessageAt: null }, proof: { token: captureCommunityLiveSnapshotToken(owner.client) } })
    apiFetchMock.mockResolvedValue(roster("dm", "access", ["viewer", "peer"].map(userId => relationRow("dm", userId, "access", "explicit", null, null)), [profile("viewer", "viewer", "0001"), profile("peer", "peer", "0001")]))
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const rendered = renderHook(() => useChannelMembers("dm", true, undefined, "access"), { wrapper })
    await waitFor(() => expect(rendered.result.current.members).toHaveLength(2))
    expect(rendered.result.current.members.map((member) => member.role)).toEqual([null, null])
    expect([...owner.registry.collections.serverMemberships.values()]).toEqual([])
    expect(owner.client.getQueryData(["community", "channel", "dm", "members", "access"])).toMatchObject({ serverId: null, relation: "access" })
    expect(apiFetchMock).toHaveBeenCalledWith("/api/community/channels/dm/members?relation=access", expect.anything())
  })

  it.each(Object.values(PARTICIPANT_SOURCE))(
    "recovers a failed notify roster with source %s while retaining its resolved parent",
    async (source) => {
      const { useChannelMembers } = await import("./use-channel-members")
      const owner = await createCommunityQueryOwner()
      const wrapper = ({ children }: PropsWithChildren) => createElement(
        QueryClientProvider, { client: owner.client }, children,
      )
      const profiles = [profile("viewer", "Viewer"), profile("bob", "Bob"), profile("carol", "Carol")]
      const parentMembers = [
        relationRow("parent", "viewer", "access", "admin", "owner", "membership_viewer", true),
        relationRow("parent", "bob", "access", "explicit"),
        relationRow("parent", "carol", "access", "inherited"),
      ]
      const participants = parentMembers.slice(0, 2).map(row => ({ ...row, channelId: "thread", relation: "notify" as const, source }))
      let failParticipants = true
      let participantGets = 0
      let parentGets = 0
      apiFetchMock.mockImplementation((url: string) => {
        if (url.endsWith("/thread/members?relation=notify")) {
          participantGets += 1
          return failParticipants
            ? Promise.reject(new Error("controlled first-load failure"))
            : Promise.resolve(roster("thread", "notify", participants, profiles.slice(0, 2)))
        }
        if (url.endsWith("/parent/members?relation=access")) {
          parentGets += 1
          return Promise.resolve(roster("parent", "access", parentMembers, profiles))
        }
        throw new Error(`Unexpected roster request: ${url}`)
      })
      const rendered = renderHook(() => ({
        participants: useChannelMembers("thread", true, "server", "notify"),
        parent: useChannelMembers("parent", true, "server", "access"),
      }), { wrapper })
      await waitFor(() => {
        expect(rendered.result.current.participants.isError).toBe(true)
        expect(rendered.result.current.participants.data).toBeUndefined()
        expect(rendered.result.current.parent.data?.members.map((row) => row.name).sort())
          .toEqual(["Bob", "Carol", "Viewer"])
      })
      expect(parentGets).toBe(1)
      failParticipants = false
      await act(async () => { await rendered.result.current.participants.refetch() })
      await waitFor(() => {
        expect(rendered.result.current.participants.isSuccess).toBe(true)
        expect(rendered.result.current.participants.data?.members.map((row) => row.name).sort())
          .toEqual(["Bob", "Viewer"])
        expect(rendered.result.current.participants.members.map((row) => row.source))
          .toEqual([source, source])
      })
      expect(participantGets).toBe(2)
      expect(parentGets).toBe(1)
      expect(owner.registry.collections.channelMemberships
        .get(channelMembershipKey("thread", "bob", "notify"))?.source).toBe(source)
      expect(owner.registry.collections.channelMemberships
        .get(channelMembershipKey("parent", "carol", "access"))?.source).toBe("inherited")
      expect(rendered.result.current.parent.data?.members.map((row) => row.name).sort())
        .toEqual(["Bob", "Carol", "Viewer"])
    },
  )

  it("retires private channel reading on confirmed self-removal without aborting post-delete completion", async () => {
    const { useRemoveChannelMember } = await import("./use-channel-members")
    const { publishCommunityChannelMetadata, publishCommunityChannelMembersSnapshot, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    const owner = await createCommunityQueryOwner()
    const token = captureCommunityLiveSnapshotToken(owner.client)
    await publishCommunityChannelMetadata(owner.client, {
      metadata: { categoryId: "cat_priv", topic: "", position: 0, messageCount: 1, createdAt: "2026-10-01T00:00:00Z", id: "private", serverId: "server", name: "secret", type: "text", parentChannelId: null, parentMessageId: null, creatorId: "bob", archived: false, lastMessageAt: null },
      proof: { token },
    })
    await publishCommunityChannelMembersSnapshot(
      owner.client,
      "server",
      "private",
      "access",
      [
        relationRow("private", "viewer", "access", "explicit", "member", "m-viewer"),
        relationRow("private", "bob", "access", "explicit", "member", "m-bob"),
      ],
      { token },
      [profile("viewer", "Viewer"), profile("bob", "Bob")],
    )
    apiFetchMock.mockRejectedValueOnce(new Error("peer remove failed")).mockResolvedValue({ ok: true })
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const rendered = renderHook(() => useRemoveChannelMember("private", "server", "viewer"), { wrapper })
    const onPeerSuccess = vi.fn()
    const onSelfSuccess = vi.fn()
    await act(async () => {
      await expect(rendered.result.current.mutateAsync({ userId: "bob" })).rejects.toThrow("peer remove failed")
      await expect(rendered.result.current.mutateAsync({ userId: "bob" }, { onSuccess: onPeerSuccess })).resolves.toBeUndefined()
      await expect(rendered.result.current.mutateAsync({ userId: "viewer" }, { onSuccess: onSelfSuccess })).resolves.toBeUndefined()
    })
    expect(onPeerSuccess).toHaveBeenCalledOnce()
    expect(onSelfSuccess).toHaveBeenCalledOnce()
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/channels/private/members/viewer",
      expect.objectContaining({ method: "DELETE", signal: expect.any(AbortSignal), assertActive: expect.any(Function) }),
    )
    expect(owner.registry.collections.channels.has("private")).toBe(false)
    expect(owner.registry.collections.channelMemberships.has(channelMembershipKey("private", "viewer", "access"))).toBe(false)
    expect(owner.registry.runtime.ws.actions.isChannelAccessRevoked("private", "server")).toBe(true)
  })

  it("completes self-removal when WS revocation arrives before HTTP DELETE resolves and aborts in-flight DELETE on route exit or account retirement", async () => {
    const { useRemoveChannelMember } = await import("./use-channel-members")
    const { retireCommunityAccount } = await import("@/lib/community/account-cache-lifecycle")
    const { isAbortError } = await import("@/lib/errors")
    const {
      publishCommunityChannelMetadata,
      publishCommunityChannelMembersSnapshot,
      captureCommunityLiveSnapshotToken,
      setCanonicalCommunityChannelMember,
      retireCommunityChannelReading,
    } = await import("@/lib/community-db/sync")
    const owner = await createCommunityQueryOwner()
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const seedPrivate = async (id: string) => {
      const token = captureCommunityLiveSnapshotToken(owner.client)
      await publishCommunityChannelMetadata(owner.client, {
        metadata: { categoryId: "cat_priv", topic: "", position: 0, messageCount: 1, createdAt: "2026-10-01T00:00:00Z", id, serverId: "server", name: id, type: "text", parentChannelId: null, parentMessageId: null, creatorId: "bob", archived: false, lastMessageAt: null },
        proof: { token },
      })
      await publishCommunityChannelMembersSnapshot(
        owner.client, "server", id, "access",
        [relationRow(id, "viewer", "access", "explicit", "member", "m-viewer")],
        { token }, [profile("viewer", "Viewer")],
      )
    }

    const controlledDelete = () => {
      let resolveNetwork!: (value: unknown) => void
      let observedSignal!: AbortSignal
      let settled = false
      const impl = (_url: string, options?: { signal?: AbortSignal; assertActive?: () => void }) => new Promise((resolve, reject) => {
        const qualify = () => {
          options?.assertActive?.()
          if (options?.signal?.aborted) throw new DOMException("Cancelled request", "AbortError")
        }
        try { qualify() } catch (err) { reject(err); return }
        observedSignal = options!.signal!
        const onAbort = () => {
          if (settled) return
          settled = true
          try { qualify() } catch (err) { reject(err); return }
          reject(new DOMException("Cancelled request", "AbortError"))
        }
        observedSignal.addEventListener("abort", onAbort, { once: true })
        resolveNetwork = (value) => {
          if (settled) return
          settled = true
          observedSignal.removeEventListener("abort", onAbort)
          try { qualify(); resolve(value) } catch (err) { reject(err) }
        }
      })
      return { impl, get signal() { return observedSignal }, resolve: (value: unknown) => resolveNetwork(value) }
    }

    // Order 2: WS revocation arrives while HTTP DELETE is still in flight; signal does NOT abort and assertActive succeeds.
    await seedPrivate("ws-first")
    const wsTransport = controlledDelete()
    apiFetchMock.mockImplementationOnce(wsTransport.impl)
    const wsFirst = renderHook(() => useRemoveChannelMember("ws-first", "server", "viewer"), { wrapper })
    let pending!: Promise<void>
    act(() => { pending = wsFirst.result.current.mutateAsync({ userId: "viewer" }) })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledOnce())
    expect(wsTransport.signal.aborted).toBe(false)
    act(() => {
      setCanonicalCommunityChannelMember(owner.client, "ws-first", "viewer", "access", false, { event: true })
      retireCommunityChannelReading(owner.registry, "ws-first", { reason: "read-denied", serverId: "server" })
    })
    expect(wsTransport.signal.aborted).toBe(false)
    await act(async () => {
      wsTransport.resolve({ ok: true })
      await expect(pending).resolves.toBeUndefined()
    })
    expect(owner.registry.runtime.ws.actions.isChannelAccessRevoked("ws-first", "server")).toBe(true)

    // Order 3: User leaves the route while HTTP DELETE is in flight; signal aborts immediately without returning 204, rolling back optimistic state.
    await seedPrivate("left-page")
    const routeTransport = controlledDelete()
    apiFetchMock.mockImplementationOnce(routeTransport.impl)
    const leftPage = renderHook(() => useRemoveChannelMember("left-page", "server", "viewer"), { wrapper })
    const routeController = new AbortController()
    const assertRoute = Object.assign(() => {
      if (routeController.signal.aborted) throw new DOMException("Left route", "AbortError")
    }, { signal: routeController.signal })
    let staleOutcome!: Promise<unknown>
    act(() => { staleOutcome = leftPage.result.current.mutateAsync({ userId: "viewer", assertActive: assertRoute }).catch((error) => error) })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(2))
    expect(routeTransport.signal.aborted).toBe(false)
    await act(async () => {
      routeController.abort()
      expect(routeTransport.signal.aborted).toBe(true)
      expect(isAbortError(await staleOutcome)).toBe(true)
    })
    expect(owner.registry.collections.channels.has("left-page")).toBe(true)
    expect(owner.registry.collections.channelMemberships.has(channelMembershipKey("left-page", "viewer", "access"))).toBe(true)
    expect(owner.registry.runtime.ws.actions.isChannelAccessRevoked("left-page", "server")).toBe(false)

    // Order 4: Account owner retires while HTTP DELETE is in flight; ownerController aborts signal immediately and rejects with AbortError.
    await seedPrivate("retired-account")
    const accountTransport = controlledDelete()
    apiFetchMock.mockImplementationOnce(accountTransport.impl)
    const accountExit = renderHook(() => useRemoveChannelMember("retired-account", "server", "viewer"), { wrapper })
    let retiredOutcome!: Promise<unknown>
    act(() => { retiredOutcome = accountExit.result.current.mutateAsync({ userId: "viewer" }).catch((error) => error) })
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(3))
    expect(accountTransport.signal.aborted).toBe(false)
    await act(async () => {
      retireCommunityAccount(owner.registry)
      expect(accountTransport.signal.aborted).toBe(true)
      expect(isAbortError(await retiredOutcome)).toBe(true)
    })
  })

  it("loads group_dm side-thread notify and parent access rosters with null serverId without AbortError, keeping useAddableMembers disabled", async () => {
    const { useAddableMembers, useChannelMembers } = await import("./use-channel-members")
    const { publishCommunityChannelMetadata, captureCommunityLiveSnapshotToken } = await import("@/lib/community-db/sync")
    const owner = await createCommunityQueryOwner()
    const token = captureCommunityLiveSnapshotToken(owner.client)
    await publishCommunityChannelMetadata(owner.client, {
      metadata: { categoryId: null, topic: "", position: 0, messageCount: 1, createdAt: "2026-12-07T00:00:00Z", id: "grp_1", serverId: null, name: "Crew", type: "group_dm", parentChannelId: null, parentMessageId: null, creatorId: "viewer", archived: false, lastMessageAt: null },
      proof: { token },
    })
    await publishCommunityChannelMetadata(owner.client, {
      metadata: { categoryId: null, topic: "", position: 0, messageCount: 1, createdAt: "2026-12-07T00:01:00Z", id: "th_grp_1", serverId: null, name: "Side thread", type: "thread", parentChannelId: "grp_1", parentMessageId: "op_1", creatorId: "viewer", archived: false, lastMessageAt: null },
      proof: { token },
    })
    const profiles = [profile("viewer", "Viewer"), profile("bob", "Bob")]
    apiFetchMock.mockImplementation((url: string) => {
      if (url.endsWith("/th_grp_1/members?relation=notify")) {
        return Promise.resolve(roster("th_grp_1", "notify", [
          relationRow("th_grp_1", "viewer", "notify", "spoke", null, null, true),
        ], profiles.slice(0, 1)))
      }
      if (url.endsWith("/grp_1/members?relation=access")) {
        return Promise.resolve(roster("grp_1", "access", [
          relationRow("grp_1", "viewer", "access", "explicit", null, null, true),
          relationRow("grp_1", "bob", "access", "added", null, null, false),
        ], profiles))
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const rendered = renderHook(() => ({
      notify: useChannelMembers("th_grp_1", true, undefined, "notify"),
      parentAccess: useChannelMembers("grp_1", true, null, "access"),
      addable: useAddableMembers(null, "th_grp_1", true),
    }), { wrapper })

    await waitFor(() => {
      expect(rendered.result.current.notify.data?.members.map((m) => m.name)).toEqual(["Viewer"])
      expect(rendered.result.current.parentAccess.data?.members.map((m) => m.name).sort()).toEqual(["Bob", "Viewer"])
    })
    expect(rendered.result.current.notify.isError).toBe(false)
    expect(rendered.result.current.addable.isError).toBe(false)
    expect(rendered.result.current.addable.members).toEqual([])
  })

  it("reuses live observed notify rosters past 5s on warm remount while refetching disk-restored observed=false rosters", async () => {
    const { useChannelMembers } = await import("./use-channel-members")
    const owner = await createCommunityQueryOwner()
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client, retainOwner: true }, children)
    const viewerRow = relationRow("th_warm", "viewer", "notify", "spoke", "member", "m_viewer", true)
    apiFetchMock.mockResolvedValue(roster("th_warm", "notify", [viewerRow], [profile("viewer", "Viewer")]))

    const first = renderHook(() => useChannelMembers("th_warm", true, "server_1", "notify"), { wrapper })
    await waitFor(() => expect(first.result.current.observed).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    first.unmount()

    // Age cached observed=true data past 5s and remount: must stay warm without refetching.
    const warmKey = communityKeys.channelMembers("th_warm", "notify")
    const warmData = owner.client.getQueryData(warmKey)
    owner.client.setQueryData(warmKey, warmData, { updatedAt: Date.now() - 60_000 })
    const second = renderHook(() => useChannelMembers("th_warm", true, "server_1", "notify"), { wrapper })
    await waitFor(() => expect(second.result.current.observed).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    second.unmount()

    // Disk-restored observed=false roster must refetch online and restore observed=true.
    owner.client.setQueryData(
      communityKeys.channelMembers("th_restored", "notify"),
      { serverId: "server_1", relation: "notify", creatorIds: ["viewer"], members: [{ id: "m_viewer", userId: "viewer" }], observed: false },
      { updatedAt: Date.now() - 60_000 },
    )
    apiFetchMock.mockResolvedValueOnce(roster("th_restored", "notify", [relationRow("th_restored", "viewer", "notify", "spoke", "member", "m_viewer", true)], [profile("viewer", "Viewer")]))
    const restored = renderHook(() => useChannelMembers("th_restored", true, "server_1", "notify"), { wrapper })
    await waitFor(() => expect(restored.result.current.observed).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    restored.unmount()
  })

  it("refetches a failed channel member query automatically on reconnect even when client default disables refetchOnReconnect", async () => {
    const { useChannelMembers } = await import("./use-channel-members")
    const owner = await createCommunityQueryOwner("viewer", {
      defaultOptions: { queries: { retry: false, refetchOnReconnect: false } },
    })
    const peer = relationRow("private_reconnect", "peer", "access", "explicit", "member", "m-peer")
    apiFetchMock
      .mockRejectedValueOnce(new Error("cold boot abort"))
      .mockResolvedValueOnce(roster("private_reconnect", "access", [peer], [profile("peer", "Peer")]))
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client: owner.client }, children)
    const rendered = renderHook(() => useChannelMembers("private_reconnect", true, "server_1", "access"), { wrapper })
    try {
      await waitFor(() => expect(rendered.result.current).toMatchObject({ isError: true, failed: true }))
      expect(apiFetchMock).toHaveBeenCalledTimes(1)
      await act(async () => {
        onlineManager.setOnline(false)
        onlineManager.setOnline(true)
      })
      await waitFor(() => expect(rendered.result.current).toMatchObject({
        isSuccess: true,
        failed: false,
        loading: false,
        observed: true,
        members: [expect.objectContaining({ userId: "peer", name: "Peer" })],
      }))
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
      await act(async () => {
        onlineManager.setOnline(false)
        onlineManager.setOnline(true)
        await Promise.resolve()
      })
      expect(apiFetchMock).toHaveBeenCalledTimes(2)
    } finally {
      onlineManager.setOnline(true)
      rendered.unmount()
    }
  })

  it(
    "P0-1: masks a globally known bot to human in a Group DM (serverId === null) when hide_my_bots=1",
    async () => {
      const { useChannelMembers } = await import("./use-channel-members")
      const owner = await createCommunityQueryOwner("viewer")
      // Viewer already knows bot_hidden is a bot from another visible server, with live bot activity.
      await act(async () => {
        owner.registry.collections.profiles.utils.writeUpsert(profileSchema.parse({
          ...profile("bot_hidden", "SecretBot", "1001"),
          kind: "bot",
          statusEmoji: "⚡",
          statusText: "Working on it",
        }))
        owner.registry.runtime.ws.actions.setBotActivity("bot_hidden", "⚡", "Working on it")
      })
      const memberRow = relationRow("gdm_hidden", "bot_hidden", "access", "explicit", null, null)
      const maskedProfile: CommunityResourceProfile = {
        ...profile("bot_hidden", "SecretBot", "1001"),
        kind: "human",
        statusEmoji: "☕",
        statusText: "Coffee break",
      }
      apiFetchMock.mockResolvedValueOnce(roster("gdm_hidden", "access", [memberRow], [maskedProfile]))
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: owner.client }, children)
      const rendered = renderHook(
        () => useChannelMembers("gdm_hidden", true, null, "access"),
        { wrapper },
      )
      try {
        await waitFor(() => expect(rendered.result.current.observed).toBe(true))
        expect(rendered.result.current.members).toEqual([
          expect.objectContaining({
            userId: "bot_hidden",
            kind: "human",
            statusEmoji: "☕",
            statusText: "Coffee break",
          }),
        ])
        // Global profile remains "bot" for other visible servers.
        expect(owner.registry.collections.profiles.get("bot_hidden")?.kind).toBe("bot")
      } finally {
        rendered.unmount()
      }
    },
  )

  it(
    "P0-1: fetchAddableMembersPage propagates kind: bot and masks kind: human while preserving global bot profile",
    async () => {
      const { useAddableMembers } = await import("./use-channel-members")
      const owner = await createCommunityQueryOwner("viewer")
      await act(async () => {
        owner.registry.collections.profiles.utils.writeUpsert(profileSchema.parse({
          ...profile("bot_masked", "HiddenBot", "2002"),
          kind: "bot",
          statusEmoji: "⚡",
          statusText: "Working on it",
        }))
      })
      apiFetchMock.mockResolvedValueOnce({
        viewerId: "viewer",
        serverId: "server_add",
        members: [
          {
            id: "mem_vis",
            userId: "bot_vis",
            name: "VisibleBot",
            discriminator: "1001",
            avatar: null,
            avatarVersion: 1,
            status: "online",
            sub: "",
            role: "member",
            kind: "bot",
            statusEmoji: "⚡",
            statusText: "Working on it",
            addRestrictedReason: "owner_not_in_channel",
          },
          {
            id: "mem_mask",
            userId: "bot_masked",
            name: "HiddenBot",
            discriminator: "2002",
            avatar: null,
            avatarVersion: 1,
            status: "offline",
            sub: "",
            role: "member",
            kind: "human",
            statusEmoji: null,
            statusText: "",
            addRestrictedReason: "owner_not_in_channel",
          },
        ],
        hasMore: false,
        limit: 50,
        total: 2,
      })
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: owner.client }, children)
      const rendered = renderHook(
        () => useAddableMembers("server_add", "ch_add", true),
        { wrapper },
      )
      try {
        await waitFor(() => expect(rendered.result.current.members).toHaveLength(2))
        const windowData = owner.client.getQueryData<{
          members: Array<{ userId: string; isBot?: boolean; addRestrictedReason?: string }>
        }>(communityKeys.channelAddableMembers("ch_add"))
        expect(windowData?.members).toEqual([
          expect.objectContaining({ userId: "bot_vis", isBot: true }),
          expect.objectContaining({
            userId: "bot_masked",
            addRestrictedReason: "owner_not_in_channel",
          }),
        ])
        expect(windowData?.members.find((m) => m.userId === "bot_masked")?.isBot).toBeUndefined()
        // R3-P0-2 & P1-4: visible bot preserves addRestrictedReason while masked human hides it.
        expect(rendered.result.current.members.find((m) => m.userId === "bot_vis")?.addRestrictedReason)
          .toBe("owner_not_in_channel")
        expect(rendered.result.current.members.find((m) => m.userId === "bot_masked")?.addRestrictedReason)
          .toBeUndefined()
        expect(owner.registry.collections.profiles.get("bot_masked")?.kind).toBe("bot")
        expect(owner.registry.collections.profiles.get("bot_vis")?.kind).toBe("bot")
      } finally {
        rendered.unmount()
      }
    },
  )

  it(
    "keeps channel member search debounce alive across unrelated mid-session channelAccessScopes updates",
    async () => {
    vi.useFakeTimers()
    try {
      const { useChannelMembers } = await import("./use-channel-members")
      const owner = await createCommunityQueryOwner()
      apiFetchMock.mockResolvedValue({
        members: [],
        hasMore: false,
        limit: 50,
        total: 0,
      })
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: owner.client }, children)
      const rendered = renderHook(
        () => useChannelMembers("ch_search", true, "server_search", "access"),
        { wrapper },
      )
      try {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1)
        })
        apiFetchMock.mockClear()
        act(() => {
          rendered.result.current.searchMembers("alice")
        })
        act(() => {
          owner.registry.runtime.ws.actions.beginChannelMembershipChange("server_search", "other_ch")
        })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(350)
        })
        expect(
          apiFetchMock.mock.calls.some(
            ([url]) => typeof url === "string" && url.includes("q=alice"),
          ),
        ).toBe(true)
      } finally {
        rendered.unmount()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it(
    "R8 B-P1-1: useChannelMembers downgrades single-server hidden bot profiles while preserving cross-server bots",
    async () => {
      const { useChannelMembers } = await import("./use-channel-members")
      const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
      const owner = await createCommunityQueryOwner()
      await writeCommunityCollectionChanges(owner.registry, "serverMemberships", [
        { id: "srv_a:bot_ch_s", serverId: "srv_a", userId: "bot_ch_s", memberId: "ms", role: "member", viewer: false },
        { id: "srv_a:bot_ch_c", serverId: "srv_a", userId: "bot_ch_c", memberId: "mca", role: "member", viewer: false },
        { id: "srv_b:bot_ch_c", serverId: "srv_b", userId: "bot_ch_c", memberId: "mcb", role: "member", viewer: false },
      ])
      await writeCommunityCollectionChanges(owner.registry, "profiles", [
        {
          id: "bot_ch_s", name: "BotChS", discriminator: "0001", avatar: null, avatarVersion: 0,
          aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
          kind: "bot", ownerUserId: "u_bob",
        },
        {
          id: "bot_ch_c", name: "BotChC", discriminator: "0002", avatar: null, avatarVersion: 0,
          aboutMe: "secret2", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
          kind: "bot", ownerUserId: "u_bob",
        },
      ])
      owner.runtime.ws.actions.setBotActivity("bot_ch_s", "⚡", "Working")
      owner.runtime.ws.actions.setBotActivity("bot_ch_c", "⚡", "Working")
      owner.client.setQueryData(communityKeys.members("srv_a"), {
        pages: [{
          members: [
            { id: "ms", userId: "bot_ch_s", isBot: true },
            { id: "mca", userId: "bot_ch_c", isBot: true },
          ],
        }],
      })
      owner.client.setQueryData(communityKeys.members("srv_b"), {
        pages: [{ members: [{ id: "mcb", userId: "bot_ch_c", isBot: true }] }],
      })

      apiFetchMock.mockResolvedValueOnce(roster(
        "ch_a_priv",
        "access",
        [
          relationRow("ch_a_priv", "bot_ch_s", "access", "explicit", "member", "ms"),
          relationRow("ch_a_priv", "bot_ch_c", "access", "explicit", "member", "mca"),
        ],
        [
          { ...profile("bot_ch_s", "BotChS"), kind: "human" as const },
          { ...profile("bot_ch_c", "BotChC"), kind: "human" as const },
        ],
      ))
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: owner.client }, children)
      const rendered = renderHook(
        () => useChannelMembers("ch_a_priv", true, "srv_a", "access"),
        { wrapper },
      )
      try {
        await waitFor(() => expect(rendered.result.current.observed).toBe(true))
        expect(owner.registry.collections.profiles.get("bot_ch_s")).toMatchObject({ kind: "human", aboutMe: "" })
        expect(owner.runtime.ws.get().botActivityById.get("bot_ch_s")).toBeNull()
        expect(owner.registry.collections.profiles.get("bot_ch_c")?.kind).toBe("bot")
        expect(owner.runtime.ws.get().botActivityById.get("bot_ch_c")).toEqual({
          statusEmoji: "⚡", statusText: "Working",
        })
      } finally {
        rendered.unmount()
      }
    },
  )

  it(
    "R8 R2 P0-2: Group DM (serverId=null) 5-seg channelMembers pre-scrubbed then refetched downgrades global bot",
    async () => {
      const { useChannelMembers } = await import("./use-channel-members")
      const { writeCommunityCollectionChanges } = await import("@/lib/community-db/write")
      const owner = await createCommunityQueryOwner()
      await writeCommunityCollectionChanges(owner.registry, "profiles", [
        {
          id: "bot_gdm_scrub", name: "GdmBot", discriminator: "0001", avatar: null, avatarVersion: 0,
          aboutMe: "secret", bannerColor: null, statusEmoji: "⚡", statusText: "Working",
          kind: "bot", ownerUserId: "u_bob",
        },
      ])
      owner.runtime.ws.actions.setBotActivity("bot_gdm_scrub", "⚡", "Working")
      // 5-segment production key already pre-scrubbed (isBot: false, observed: false so mount refetches):
      owner.client.setQueryData(communityKeys.channelMembers("gdm_scrub", "access"), {
        serverId: null,
        relation: "access",
        creatorIds: [],
        members: [{ id: "bot_gdm_scrub", userId: "bot_gdm_scrub", isBot: false }],
        observed: false,
      })

      apiFetchMock.mockResolvedValueOnce(roster(
        "gdm_scrub",
        "access",
        [relationRow("gdm_scrub", "bot_gdm_scrub", "access", "explicit", null, null)],
        [{ ...profile("bot_gdm_scrub", "GdmBot"), kind: "human" as const }],
      ))
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(QueryClientProvider, { client: owner.client }, children)
      const rendered = renderHook(
        () => useChannelMembers("gdm_scrub", true, null, "access"),
        { wrapper },
      )
      try {
        await waitFor(() => expect(rendered.result.current.observed).toBe(true))
        expect(owner.registry.collections.profiles.get("bot_gdm_scrub")).toMatchObject({
          kind: "human", aboutMe: "", ownerUserId: null, statusEmoji: null, statusText: null,
        })
        expect(owner.runtime.ws.get().botActivityById.get("bot_gdm_scrub")).toBeNull()
      } finally {
        rendered.unmount()
      }
    },
  )
})
