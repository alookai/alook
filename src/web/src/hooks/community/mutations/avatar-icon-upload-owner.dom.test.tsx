import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { serverDirectoryFixture, serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { ingestServerDetail, ingestServers } from "@/lib/community-db/sync"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityViewSource } from "../use-community-view-source"
import { useUploadUserAvatar } from "./profile"
import { useUploadServerIcon } from "./servers"

const apiMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: apiMock, toastApiError: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

describe("non-mocked avatar and server icon upload owner-only lifecycle", () => {
  beforeEach(() => {
    apiMock.mockReset()
  })

  it("completes useUploadUserAvatar, writes profile cache, and fires onSuccess across in-flight WS ticks", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    owner.registry.bindAuthentication(() => "viewer", async () => {})
    await writeCommunityProfilePatches([{
      id: "viewer",
      identityAbout: { name: "Viewer", discriminator: "0001", aboutMe: "", kind: "human" },
      avatar: { avatar: "V", avatarVersion: 1 },
    }], owner.registry)

    const uploadGate = deferred<{ url: string; avatarVersion: number }>()
    apiMock.mockImplementationOnce(() => uploadGate.promise)

    const wrapper = ({ children }: PropsWithChildren) => createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true },
      children,
    )
    const hook = renderHook(() => ({
      source: useCommunityViewSource("avatar-upload-owner-test"),
      upload: useUploadUserAvatar(),
    }), { wrapper })

    const onSuccess = vi.fn()
    const onError = vi.fn()
    const captured = hook.result.current.source.capture()

    act(() => {
      hook.result.current.upload.mutate(
        { file: new File(["webp"], "avatar.webp", { type: "image/webp" }), assertActive: captured.ownerGuard },
        { onSuccess, onError },
      )
    })
    await waitFor(() => expect(apiMock).toHaveBeenCalledOnce())

    // Trigger both global accessEpoch bump and channelAccessScopes mutation while HTTP upload is in-flight
    owner.registry.runtime.ws.actions.revokeServerAccess("unrelated-server")
    owner.registry.runtime.ws.actions.revokeChannelAccess("unrelated-server", "ch-unrelated")

    await act(async () => {
      uploadGate.resolve({ url: "/api/community/users/viewer/avatar?v=2", avatarVersion: 2 })
      await uploadGate.promise
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(onError).not.toHaveBeenCalled()
    expect(owner.registry.collections.profiles.get("viewer")).toMatchObject({
      avatar: "/api/community/users/viewer/avatar?v=2",
      avatarVersion: 2,
    })

    // Owner retirement while in-flight aborts the active AbortSignal and skips profile writeback & onSuccess
    const retireGate = deferred<{ url: string; avatarVersion: number }>()
    let retireSignal: AbortSignal | undefined
    apiMock.mockImplementationOnce((_path: string, options?: { signal?: AbortSignal }) => {
      retireSignal = options?.signal
      return retireGate.promise
    })
    const onRetireSuccess = vi.fn()
    const captured2 = hook.result.current.source.capture()
    act(() => {
      hook.result.current.upload.mutate(
        { file: new File(["webp"], "avatar2.webp", { type: "image/webp" }), assertActive: captured2.ownerGuard },
        { onSuccess: onRetireSuccess },
      )
    })
    await waitFor(() => expect(apiMock).toHaveBeenCalledTimes(2))
    expect(retireSignal?.aborted).toBe(false)
    act(() => {
      owner.registry.runtime.lifecycle.setState((state) => ({
        ...state,
        active: false,
        generation: state.generation + 1,
      }))
    })
    expect(retireSignal?.aborted).toBe(true)
    await act(async () => {
      retireGate.resolve({ url: "/api/community/users/viewer/avatar?v=3", avatarVersion: 3 })
      await retireGate.promise
    })
    await act(async () => { await Promise.resolve() })
    expect(onRetireSuccess).not.toHaveBeenCalled()
    expect(owner.registry.collections.profiles.get("viewer")?.avatarVersion).toBe(2)
    hook.unmount()
  })

  it("completes useUploadServerIcon, writes server cache, and fires onSuccess across in-flight WS ticks", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    owner.registry.bindAuthentication(() => "viewer", async () => {})
    const server = {
      id: "srv_icon",
      name: "Studio",
      description: "",
      initial: "S",
      active: false,
      unread: false,
      mentions: 0,
      ownerId: "viewer",
      isOwner: true,
    }
    ingestServers(owner.registry, serverRailResponseFixture({ servers: [server] }, "viewer"))
    ingestServerDetail(owner.registry, serverDirectoryFixture({
      id: "srv_icon",
      name: "Studio",
      discriminator: "0001",
      description: "",
      icon: null,
      ownerId: "viewer",
      categories: [],
    }))
    owner.client.setQueryData(communityKeys.servers(), ["srv_icon"])

    const uploadGate = deferred<{ url: string }>()
    apiMock.mockImplementation((path: string, options?: { method?: string }) => {
      if (path.endsWith("/icon") && options?.method === "POST") return uploadGate.promise
      return Promise.resolve(serverRailResponseFixture({ servers: [server] }, "viewer"))
    })

    const wrapper = ({ children }: PropsWithChildren) => createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true },
      children,
    )
    const hook = renderHook(() => ({
      source: useCommunityViewSource("server-icon-upload-owner-test"),
      upload: useUploadServerIcon(),
    }), { wrapper })

    const onSuccess = vi.fn()
    const onError = vi.fn()
    const captured = hook.result.current.source.capture()

    act(() => {
      hook.result.current.upload.mutate(
        {
          serverId: "srv_icon",
          file: new File(["webp"], "icon.webp", { type: "image/webp" }),
          assertActive: captured.ownerGuard,
        },
        { onSuccess, onError },
      )
    })
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith(
      "/api/community/servers/srv_icon/icon",
      expect.objectContaining({ method: "POST" }),
    ))

    // Trigger both global accessEpoch bump and channelAccessScopes mutation while HTTP upload is in-flight
    owner.registry.runtime.ws.actions.revokeServerAccess("unrelated-server")
    owner.registry.runtime.ws.actions.revokeChannelAccess("srv_icon", "ch-unrelated")

    await act(async () => {
      uploadGate.resolve({ url: "/api/community/servers/srv_icon/icon?v=2" })
      await uploadGate.promise
    })

    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce())
    expect(onError).not.toHaveBeenCalled()
    expect(owner.registry.collections.servers.get("srv_icon")?.icon).toBe(
      "/api/community/servers/srv_icon/icon?v=2",
    )

    // Account switch while in-flight aborts cleanly and skips cache writeback & onSuccess
    const switchGate = deferred<{ url: string }>()
    apiMock.mockImplementationOnce(() => switchGate.promise)
    const onSwitchSuccess = vi.fn()
    const captured2 = hook.result.current.source.capture()
    act(() => {
      hook.result.current.upload.mutate(
        {
          serverId: "srv_icon",
          file: new File(["webp"], "icon2.webp", { type: "image/webp" }),
          assertActive: captured2.ownerGuard,
        },
        { onSuccess: onSwitchSuccess },
      )
    })
    await waitFor(() => expect(
      apiMock.mock.calls.filter(([path]) => path === "/api/community/servers/srv_icon/icon"),
    ).toHaveLength(2))
    owner.registry.runtime.ws.actions.activateProfileAccount("other-user")
    await act(async () => {
      switchGate.resolve({ url: "/api/community/servers/srv_icon/icon?v=3" })
      await switchGate.promise
    })
    await act(async () => { await Promise.resolve() })
    expect(onSwitchSuccess).not.toHaveBeenCalled()
    expect(owner.registry.collections.servers.get("srv_icon")?.icon).toBe(
      "/api/community/servers/srv_icon/icon?v=2",
    )
    hook.unmount()
  })
})
