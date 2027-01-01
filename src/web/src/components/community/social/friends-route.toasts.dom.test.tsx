import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { render } from "@/test/react-dom-harness"
import { FRIENDS_ERROR_MAP } from "@/lib/community/social/social-error-map"
import MeFriendsPage from "./friends-route"

type FriendsPageProps = {
  onAccept: (id: string) => Promise<void>
  onReject: (id: string) => Promise<void>
  onCancelRequest: (req: { id: string }) => void
  onUnblock: (id: string) => void
  onSendRequest: (payload: { userId?: string; username?: string }) => Promise<boolean>
  onRemoveFriend: (id: string) => Promise<void>
  onBlock: (id: string) => void
  onDm: (userId: string) => Promise<void>
}

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  toastApiError: vi.fn(),
  captured: null as FriendsPageProps | null,
  acceptMutateAsync: vi.fn(),
  rejectMutateAsync: vi.fn(),
  cancelMutate: vi.fn(),
  unblockMutate: vi.fn(),
  sendMutateAsync: vi.fn(),
  removeMutateAsync: vi.fn(),
  blockMutate: vi.fn(),
  dmMutateAsync: vi.fn(),
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api/client", () => ({ toastApiError: mocks.toastApiError }))
vi.mock("@tanstack/react-query", async (orig) => ({
  ...await orig<typeof import("@tanstack/react-query")>(),
  useQueryClient: () => null,
}))
vi.mock("@/contexts/community/module-route", () => ({
  useCommunityModuleLocation: () => ({
    router: { push: vi.fn(), replace: vi.fn() },
    searchParams: new URLSearchParams(),
  }),
}))
vi.mock("@/components/community/shell/community-route-context", () => ({
  useOptionalCommunityRouteFrame: () => null,
}))
vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({}),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({
    friends: [],
    pending: [],
    blocked: [],
    isDisplayReady: true,
    isInitialError: false,
    error: null,
    isFetching: false,
    refetch: vi.fn(),
  }),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useAcceptFriendRequest: () => ({ mutateAsync: mocks.acceptMutateAsync }),
  useRejectFriendRequest: () => ({ mutateAsync: mocks.rejectMutateAsync }),
  useCancelBotFriendRequest: () => ({ mutate: mocks.cancelMutate }),
  useUnblockUser: () => ({ mutate: mocks.unblockMutate }),
  useSendFriendRequest: () => ({ mutateAsync: mocks.sendMutateAsync }),
  useRemoveFriend: () => ({ mutateAsync: mocks.removeMutateAsync }),
  useBlockUser: () => ({ mutate: mocks.blockMutate }),
  useCreateOrGetDm: () => ({ mutateAsync: mocks.dmMutateAsync }),
}))
vi.mock("./friends-page", () => ({
  FriendsPage: (props: FriendsPageProps) => {
    mocks.captured = props
    return null
  },
}))

describe("MeFriendsPage localized mutation toasts", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.captured = null
  })

  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("emits localized success and error toasts across all friend actions", async () => {
    setLocale("zh-CN", { reload: false })
    render(<MeFriendsPage />)
    const props = mocks.captured!
    expect(props).not.toBeNull()

    const boom = new Error("boom")

    mocks.acceptMutateAsync.mockResolvedValueOnce({})
    await props.onAccept("f1")
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_profile_friend_accepted())
    mocks.acceptMutateAsync.mockRejectedValueOnce(boom)
    await expect(props.onAccept("f1")).rejects.toThrow("boom")
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_profile_accept_failed(),
      { map: FRIENDS_ERROR_MAP },
    )

    mocks.rejectMutateAsync.mockRejectedValueOnce(boom)
    await expect(props.onReject("f2")).rejects.toThrow("boom")
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_social_friends_reject_failed(),
      { map: FRIENDS_ERROR_MAP },
    )

    props.onCancelRequest({ id: "req1" })
    const cancelOpts = mocks.cancelMutate.mock.calls[0]?.[1] as { onError: (e: unknown) => void }
    cancelOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_social_friends_cancel_failed(),
      { map: FRIENDS_ERROR_MAP },
    )

    props.onUnblock("u1")
    const unblockOpts = mocks.unblockMutate.mock.calls[0]?.[1] as {
      onSuccess: () => void
      onError: (e: unknown) => void
    }
    unblockOpts.onSuccess()
    expect(mocks.toast).toHaveBeenCalledWith(m.community_social_friends_user_unblocked())
    unblockOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_social_friends_unblock_failed())

    mocks.sendMutateAsync.mockResolvedValueOnce({})
    expect(await props.onSendRequest({ username: "ada" })).toBe(true)
    expect(mocks.toast).toHaveBeenCalledWith(m.community_shell_profile_friend_sent())
    mocks.sendMutateAsync.mockRejectedValueOnce(boom)
    expect(await props.onSendRequest({ username: "ada" })).toBe(false)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_shell_profile_friend_send_failed(),
      { map: FRIENDS_ERROR_MAP },
    )

    mocks.removeMutateAsync.mockResolvedValueOnce({})
    await props.onRemoveFriend("f3")
    expect(mocks.toast).toHaveBeenCalledWith(m.community_social_friends_removed())
    mocks.removeMutateAsync.mockRejectedValueOnce(boom)
    await expect(props.onRemoveFriend("f3")).rejects.toThrow("boom")
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_social_friends_remove_failed(),
      { map: FRIENDS_ERROR_MAP },
    )

    props.onBlock("u2")
    const blockOpts = mocks.blockMutate.mock.calls[0]?.[1] as {
      onSuccess: () => void
      onError: (e: unknown) => void
    }
    blockOpts.onSuccess()
    expect(mocks.toast).toHaveBeenCalledWith(m.community_social_friends_user_blocked())
    blockOpts.onError(boom)
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      boom,
      m.community_social_friends_block_failed(),
      expect.objectContaining({
        map: expect.objectContaining({ cannot_block_self: expect.any(Function) }),
      }),
    )
    const blockMap = (
      mocks.toastApiError.mock.calls.at(-1)?.[2] as { map: Record<string, () => string> }
    ).map
    expect(blockMap.cannot_block_self!()).toBe(m.community_settings_err_cannot_block_self())

    mocks.dmMutateAsync.mockRejectedValueOnce(boom)
    await props.onDm("u3")
    expect(mocks.toastApiError).toHaveBeenCalledWith(boom, m.community_shell_profile_dm_open_failed())
  })
})
