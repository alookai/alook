import { afterEach, describe, expect, it, vi } from "vitest"
import { useQueryClient } from "@tanstack/react-query"
import { act, waitFor } from "@/test/react-dom-harness"
import { renderCommunityHook } from "@/test/community-owner-harness"
import { communityKeys } from "@/lib/query-keys"
import { apiFetch, toastApiError } from "@/lib/api/client"
import { fenceChannelPermissions } from "@/lib/community/ws/invalidation-projections"
import { runCommunityWsProjectionTransaction } from "@/lib/community/ws/projection-transaction"
import type { Member } from "@/lib/community/models/people"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { useReadOnlyChannelPosters } from "./use-channel-posters"

vi.mock("@/lib/api/client", () => ({
  apiFetch: vi.fn(),
  toastApiError: vi.fn(),
}))

describe("useReadOnlyChannelPosters permission management gating", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("exposes permission management handlers only for top-level server channel admins and keeps child threads read-only", async () => {
    const onSetBotDefaultPermission = vi.fn()

    // Top-level channel + admin: full permission management is exposed.
    const topLevelAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "admins_only",
        botDefaultPermission: "write",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: true,
      }),
    )
    expect(topLevelAdmin.result.current.canManagePosters).toBe(true)
    expect(topLevelAdmin.result.current.readOnlyPosters?.canManage).toBe(true)
    expect(topLevelAdmin.result.current.readOnlyPosters?.onTogglePoster).toBeTypeOf("function")
    expect(topLevelAdmin.result.current.readOnlyPosters?.onSetPermission).toBeTypeOf("function")
    expect(topLevelAdmin.result.current.readOnlyPosters?.onResetPermission).toBeTypeOf("function")
    expect(topLevelAdmin.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBe(onSetBotDefaultPermission)
    expect(topLevelAdmin.result.current.readOnlyPosters?.botDefaultPermissionPending).toBe(true)
    topLevelAdmin.unmount()

    // Default thread / forum post + admin: no permission management chrome at all.
    const defaultThreadAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        isChildChannel: true,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: true,
      }),
    )
    expect(defaultThreadAdmin.result.current.canManagePosters).toBe(false)
    expect(defaultThreadAdmin.result.current.readOnlyPosters).toBeUndefined()
    defaultThreadAdmin.unmount()

    // Restricted thread / forum post + admin: inherited permission state stays visible read-only,
    // while every mutation handler is stripped so post-level actions cannot mutate the parent channel.
    const restrictedThreadAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "admins_only",
        botDefaultPermission: "none",
        isChildChannel: true,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: true,
      }),
    )
    expect(restrictedThreadAdmin.result.current.canManagePosters).toBe(false)
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.isReadOnlyChannel).toBe(true)
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.botDefaultPermission).toBe("none")
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.canManage).toBe(false)
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onTogglePoster).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onSetPermission).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onResetPermission).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.botDefaultPermissionPending).toBeUndefined()
    restrictedThreadAdmin.unmount()

    // Top-level channel + non-admin member: stripped even when permission layer is active.
    const topLevelMember = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: false,
      }),
    )
    expect(topLevelMember.result.current.canManagePosters).toBe(false)
    expect(topLevelMember.result.current.readOnlyPosters?.canManage).toBe(false)
    expect(topLevelMember.result.current.readOnlyPosters?.onTogglePoster).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.onSetPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.onResetPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.botDefaultPermissionPending).toBeUndefined()
    topLevelMember.unmount()
  })

  it("prevents frame-1 write flash on perm_read, keeps warm write flicker-free, and fails closed while invalidated", async () => {
    const apiMock = vi.mocked(apiFetch)
    apiMock.mockReset()
    apiMock.mockImplementation(() => new Promise(() => {}))

    // Cold perm_read: entryCanSend=false fails closed on frame 1 before GET /permissions settles.
    const coldReadOnly = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_perm_read",
        postingPolicy: "everyone",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        entryCanSend: false,
        enabled: true,
      }),
    )
    expect(coldReadOnly.result.current.canPost).toBe(false)
    coldReadOnly.unmount()

    // Cold/warm write: entryCanSend=true stays flicker-free on frame 1 before GET /permissions settles.
    let resolveInitialWrite!: (value: unknown) => void
    apiMock.mockImplementationOnce(() => new Promise((resolve) => { resolveInitialWrite = resolve }))
    const warmWrite = await renderCommunityHook(() => ({
      queryClient: useQueryClient(),
      posters: useReadOnlyChannelPosters({
        anchorChannelId: "ch_write",
        postingPolicy: "everyone",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        entryCanSend: true,
        enabled: true,
      }),
    }))
    expect(warmWrite.result.current.posters.canPost).toBe(true)

    await act(async () => {
      resolveInitialWrite({
        channelId: "ch_write",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        overrides: [],
        readOnlyUserIds: [],
        noAccessUserIds: [],
      })
    })
    await waitFor(() => expect(warmWrite.result.current.posters.canPost).toBe(true))

    // After permission invalidation (e.g., WS write -> read), fail closed while refetching.
    let resolveFresh!: (value: unknown) => void
    apiMock.mockImplementationOnce(() => new Promise((resolve) => { resolveFresh = resolve }))
    act(() => {
      void warmWrite.result.current.queryClient.invalidateQueries({
        queryKey: communityKeys.channelPermissions("ch_write"),
        exact: true,
      })
    })
    await waitFor(() => expect(warmWrite.result.current.posters.canPost).toBe(false))

    await act(async () => {
      resolveFresh({
        channelId: "ch_write",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        overrides: [{
          userId: "u_member",
          permission: "read",
          name: "Member",
          discriminator: "0001",
          avatar: "",
          avatarVersion: 0,
          role: "member",
          kind: "human",
          addedBy: "u_admin",
          addedAt: "2026-12-13T00:00:00.000Z",
        }],
        readOnlyUserIds: ["u_member"],
        noAccessUserIds: [],
      })
    })
    await waitFor(() => expect(warmWrite.result.current.posters.canPost).toBe(false))
    warmWrite.unmount()

    // Unknown entryCanSend + pending permissions fails closed for non-admin, stays true for human admin.
    const pendingUnknown = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_unknown",
        postingPolicy: "everyone",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        enabled: true,
      }),
    )
    expect(pendingUnknown.result.current.canPost).toBe(false)
    pendingUnknown.unmount()

    const pendingAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_admin",
        postingPolicy: "everyone",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: true,
      }),
    )
    expect(pendingAdmin.result.current.canPost).toBe(true)
    pendingAdmin.unmount()
  })

  it("keeps qualified cached entryCanSend true when an initial permissions fetch fails without prior cached permissions", async () => {
    vi.mocked(apiFetch).mockRejectedValueOnce(new Error("offline"))
    const cachedRoute = await renderCommunityHook(() => {
      const queryClient = useQueryClient()
      const posters = useReadOnlyChannelPosters({
        anchorChannelId: "ch_cached_error",
        postingPolicy: "everyone",
        isChildChannel: true,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        entryCanSend: true,
        enabled: true,
      })
      return { queryClient, posters }
    })

    expect(cachedRoute.result.current.posters.canPost).toBe(true)
    await waitFor(() =>
      expect(
        cachedRoute.result.current.queryClient.getQueryState(
          communityKeys.channelPermissions("ch_cached_error"),
        )?.status,
      ).toBe("error"),
    )
    // TanStack Query marks errored queries `isInvalidated: true`; with no prior
    // cached permissions data and no active refetch, cached entryCanSend stays intact.
    expect(
      cachedRoute.result.current.queryClient.getQueryState(
        communityKeys.channelPermissions("ch_cached_error"),
      )?.isInvalidated,
    ).toBe(true)
    expect(cachedRoute.result.current.posters.canPost).toBe(true)
    cachedRoute.unmount()
  })

  it("keeps writer composer available on warm IDB-restored reload with reads held, keeps read-only users gated, and fails closed on live WS fence", async () => {
    // Hold all /permissions reads to simulate a warm reload before network responses arrive.
    vi.mocked(apiFetch).mockImplementation(() => new Promise(() => {}))

    const renderRestored = async (
      channelId: string,
      viewerUserId: string,
      restored: {
        postingPolicy: "everyone" | "admins_only"
        readOnlyUserIds: string[]
        noAccessUserIds: string[]
      },
    ) => {
      // Seed the restored display window into QueryClient before mounting the channel hook,
      // mirroring persistQueryClientRestore hydrating IDB before ChannelRoute renders.
      const seeder = await renderCommunityHook(() => useQueryClient())
      const queryClient = seeder.result.current
      const key = communityKeys.channelPermissions(channelId)
      queryClient.setQueryData(key, {
        channelId,
        postingPolicy: restored.postingPolicy,
        botDefaultPermission: "write",
        overrides: [],
        readOnlyUserIds: restored.readOnlyUserIds,
        noAccessUserIds: restored.noAccessUserIds,
        observed: false,
      })
      await queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: "none" })
      seeder.unmount()

      const rendered = await renderCommunityHook(() => ({
        queryClient: useQueryClient(),
        posters: useReadOnlyChannelPosters({
          anchorChannelId: channelId,
          postingPolicy: restored.postingPolicy,
          isChildChannel: false,
          isPrivate: false,
          viewerUserId,
          viewerRole: undefined,
          entryCanSend: undefined,
          enabled: true,
        }),
      }))
      return rendered
    }

    // Warm reload for owner AND non-admin writer on postingPolicy="everyone" with reads held -> frame-1 canPost=true.
    const ownerWarm = await renderRestored("ch_warm_owner", "u_owner", {
      postingPolicy: "everyone",
      readOnlyUserIds: [],
      noAccessUserIds: [],
    })
    expect(ownerWarm.result.current.posters.canPost).toBe(true)
    ownerWarm.unmount()

    const writerWarm = await renderRestored("ch_warm_writer", "u_member", {
      postingPolicy: "everyone",
      readOnlyUserIds: [],
      noAccessUserIds: [],
    })
    expect(writerWarm.result.current.posters.canPost).toBe(true)

    // Live WS demotion arriving on top of an IDB-restored snapshot fails closed immediately.
    await act(async () => {
      await runCommunityWsProjectionTransaction(writerWarm.result.current.queryClient, (projection) => {
        fenceChannelPermissions(writerWarm.result.current.queryClient, projection, "ch_warm_writer")
      })
    })
    await waitFor(() => expect(writerWarm.result.current.posters.canPost).toBe(false))
    writerWarm.unmount()

    // Background WS demotion while inactive evicts the persisted snapshot so reopen fails closed on frame 1.
    const bgTarget = await renderRestored("ch_bg_demote", "u_member", {
      postingPolicy: "everyone",
      readOnlyUserIds: [],
      noAccessUserIds: [],
    })
    const bgClient = bgTarget.result.current.queryClient
    bgTarget.unmount()
    await act(async () => {
      await runCommunityWsProjectionTransaction(bgClient, (projection) => {
        fenceChannelPermissions(bgClient, projection, "ch_bg_demote")
      })
    })
    const reopened = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_bg_demote",
        postingPolicy: "everyone",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        entryCanSend: undefined,
        enabled: true,
      }),
    )
    expect(reopened.result.current.canPost).toBe(false)
    reopened.unmount()

    // Warm reload for a read-only member on postingPolicy="everyone" stays read-only (zero flash).
    const readOnlyWarm = await renderRestored("ch_warm_ro", "u_ro", {
      postingPolicy: "everyone",
      readOnlyUserIds: ["u_ro"],
      noAccessUserIds: [],
    })
    expect(readOnlyWarm.result.current.posters.canPost).toBe(false)
    readOnlyWarm.unmount()

    // Warm reload on postingPolicy="admins_only": non-admin member stays read-only, explicit poster/owner stays writable.
    const adminsOnlyMember = await renderRestored("ch_warm_admins_only", "u_member", {
      postingPolicy: "admins_only",
      readOnlyUserIds: ["u_member"],
      noAccessUserIds: [],
    })
    expect(adminsOnlyMember.result.current.posters.canPost).toBe(false)
    adminsOnlyMember.unmount()

    const adminsOnlyPoster = await renderRestored("ch_warm_admins_only_poster", "u_poster", {
      postingPolicy: "admins_only",
      readOnlyUserIds: ["u_other"],
      noAccessUserIds: [],
    })
    expect(adminsOnlyPoster.result.current.posters.canPost).toBe(true)
    adminsOnlyPoster.unmount()
  })

  it("clears pendingUserIds and surfaces errors independently for overlapping concurrent set and reset permission mutations", async () => {
    const apiMock = vi.mocked(apiFetch)
    const toastMock = vi.mocked(toastApiError)
    apiMock.mockReset()
    toastMock.mockReset()

    const deferred = <T,>() => {
      let resolve!: (value: T) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const userA: Member = {
      id: "mem_a",
      userId: "user_a",
      name: "Alice",
      discriminator: "0001",
      avatar: "",
      avatarVersion: 0,
      status: "online",
      sub: "",
      role: "member",
      kind: "human",
    }
    const userB: Member = {
      id: "mem_b",
      userId: "user_b",
      name: "Bob",
      discriminator: "0002",
      avatar: "",
      avatarVersion: 0,
      status: "online",
      sub: "",
      role: "member",
      kind: "human",
    }

    const hook = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_concurrent",
        postingPolicy: "admins_only",
        botDefaultPermission: "write",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
      }),
    )

    // Scenario 1: Set(user_a) starts first and fails while overlapping Reset(user_b) succeeds.
    const reqSetA = deferred<unknown>()
    const reqResetB = deferred<unknown>()
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.endsWith("/permissions/user_a") && init?.method === "PUT") return reqSetA.promise
      if (path.endsWith("/permissions/user_b") && init?.method === "DELETE") return reqResetB.promise
      return Promise.resolve({
        channelId: "ch_concurrent",
        postingPolicy: "admins_only",
        botDefaultPermission: "write",
        overrides: [],
        readOnlyUserIds: [],
        noAccessUserIds: [],
      })
    })

    act(() => {
      hook.result.current.readOnlyPosters?.onSetPermission?.(userA, "write")
      hook.result.current.readOnlyPosters?.onResetPermission?.(userB)
    })
    expect(hook.result.current.readOnlyPosters?.pendingUserIds?.has("user_a")).toBe(true)
    expect(hook.result.current.readOnlyPosters?.pendingUserIds?.has("user_b")).toBe(true)

    const setErr = new Error("put failed")
    await act(async () => {
      reqSetA.reject(setErr)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(hook.result.current.readOnlyPosters?.pendingUserIds?.has("user_a")).toBe(false)
      expect(hook.result.current.readOnlyPosters?.pendingUserIds?.has("user_b")).toBe(true)
    })
    expect(toastMock).toHaveBeenCalledWith(setErr, "Failed to update channel permission", {
      map: CHANNEL_ERROR_MAP,
    })

    await act(async () => {
      reqResetB.resolve({
        ok: true,
        channelId: "ch_concurrent",
        userId: "user_b",
        permission: null,
        resultingPermission: "read",
      })
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(hook.result.current.readOnlyPosters?.pendingUserIds?.size).toBe(0)
    })

    // Scenario 2: Reset(user_b) starts first and fails while overlapping Set(user_a) succeeds.
    toastMock.mockReset()
    const reqResetB2 = deferred<unknown>()
    const reqSetA2 = deferred<unknown>()
    apiMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path.endsWith("/permissions/user_b") && init?.method === "DELETE") return reqResetB2.promise
      if (path.endsWith("/permissions/user_a") && init?.method === "PUT") return reqSetA2.promise
      return Promise.resolve({
        channelId: "ch_concurrent",
        postingPolicy: "admins_only",
        botDefaultPermission: "write",
        overrides: [],
        readOnlyUserIds: [],
        noAccessUserIds: [],
      })
    })

    act(() => {
      hook.result.current.readOnlyPosters?.onResetPermission?.(userB)
      hook.result.current.readOnlyPosters?.onSetPermission?.(userA, "read")
    })
    expect(hook.result.current.readOnlyPosters?.pendingUserIds?.has("user_a")).toBe(true)
    expect(hook.result.current.readOnlyPosters?.pendingUserIds?.has("user_b")).toBe(true)

    const resetErr = new Error("delete failed")
    await act(async () => {
      reqSetA2.resolve({ ok: true, channelId: "ch_concurrent", userId: "user_a", permission: "read" })
      reqResetB2.reject(resetErr)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(hook.result.current.readOnlyPosters?.pendingUserIds?.size).toBe(0)
    })
    expect(toastMock).toHaveBeenCalledWith(resetErr, "Failed to reset channel permission", {
      map: CHANNEL_ERROR_MAP,
    })

    hook.unmount()
  })
})
