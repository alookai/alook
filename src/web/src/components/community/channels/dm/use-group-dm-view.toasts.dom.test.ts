import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { renderHook } from "@/test/react-dom-harness"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { useGroupDmView } from "./use-group-dm-view"

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastApiError: vi.fn(),
  renameMutateAsync: vi.fn(),
  removeMutateAsync: vi.fn(),
  dissolveMutateAsync: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", async (orig) => ({
  ...await orig<typeof import("@/lib/api/client")>(),
  toastApiError: mocks.toastApiError,
}))
vi.mock("@/hooks/community/use-channel-members", () => ({
  useChannelMembers: () => ({
    members: [],
    loading: false,
    observed: true,
    failed: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-channel-panels", () => ({
  useThreads: () => ({
    threads: [],
    isLoading: false,
    isSuccess: true,
    isError: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useChannelPresence: () => {},
}))
vi.mock("@/hooks/community/use-group-dm-mutations", () => ({
  useRenameGroupDm: () => ({ mutateAsync: mocks.renameMutateAsync }),
  useRemoveGroupDmMember: () => ({ mutateAsync: mocks.removeMutateAsync }),
  useDissolveGroupDm: () => ({ mutateAsync: mocks.dissolveMutateAsync }),
}))

describe("useGroupDmView localized toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("emits localized rename error, leave success, and leave error toasts", async () => {
    setLocale("zh-CN", { reload: false })
    const onExitGroupDm = vi.fn()
    const { result, unmount } = renderHook(() => useGroupDmView({
      dmId: "grp1",
      isGroupDm: true,
      readDenied: false,
      currentUserId: "u1",
      routeChannelName: "Design",
      routeChannelCreatorId: "u1",
      routeChannelMemberCount: 3,
      metadataName: "Design",
      metadataCreatorId: "u1",
      directoryDm: undefined,
      onExitGroupDm,
    }))

    const boom = new Error("boom")
    mocks.renameMutateAsync.mockRejectedValueOnce(boom)
    await expect(result.current.onRename?.("Ops")).rejects.toThrow("boom")
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_channels_group_rename_failed(),
      { map: CHANNEL_ERROR_MAP },
    )

    mocks.removeMutateAsync.mockResolvedValueOnce({})
    await result.current.leaveGroup()
    expect(mocks.toast).toHaveBeenCalledWith(m.community_channels_group_left())
    expect(onExitGroupDm).toHaveBeenCalledOnce()

    mocks.removeMutateAsync.mockRejectedValueOnce(boom)
    await expect(result.current.leaveGroup()).rejects.toThrow("boom")
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_channels_group_leave_failed(),
      { map: CHANNEL_ERROR_MAP },
    )

    unmount()
  })
})
