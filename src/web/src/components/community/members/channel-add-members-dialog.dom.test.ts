import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { AddMembersDialog } from "./add-members-dialog"
import { ChannelAddMembersDialog } from "./channel-add-members-dialog"

const mocks = vi.hoisted(() => ({
  members: [{ userId: "user_1", name: "Alice", avatar: "A" }],
  data: undefined as { members: Array<{ userId: string; name: string; avatar: string }> } | undefined,
  isLoading: true,
  isError: false,
  isFetching: true,
  refetch: vi.fn(),
  add: vi.fn(),
}))

vi.mock("@/hooks/community/use-channel-members", () => ({
  useAddableMembers: () => ({
    members: mocks.members,
    data: mocks.data,
    isLoading: mocks.isLoading,
    isError: mocks.isError,
    isFetching: mocks.isFetching,
    observed: !!mocks.data && !mocks.isError,
    isCurrentRead: () => !!mocks.data && !mocks.isError,
    refetch: mocks.refetch,
  }),
  useAddChannelMember: () => ({ mutateAsync: mocks.add }),
}))
vi.mock("./add-members-dialog", () => ({
  AddMembersDialog: vi.fn(() => null),
}))

const mockedDialog = vi.mocked(AddMembersDialog)

describe("ChannelAddMembersDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.data = undefined
    mocks.isLoading = true
    mocks.isError = false
    mocks.isFetching = true
    mocks.refetch.mockResolvedValue({})
    mocks.add.mockResolvedValue({})
  })

  it("forwards unresolved addable-member state and Retry", () => {
    render(createElement(ChannelAddMembersDialog, {
      serverId: "server_1",
      channelId: "channel_1",
      channelName: "private",
      onClose: vi.fn(),
    }))

    const props = mockedDialog.mock.calls.at(-1)![0]
    expect(props.candidates).toEqual(mocks.members)
    expect(props.queryState).toEqual(expect.objectContaining({
      resolved: false,
      loading: true,
      error: false,
      retrying: true,
    }))
    act(() => props.queryState.retry())
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
  })

  it("treats cached data as resolved during a background error", () => {
    mocks.data = { members: mocks.members }
    mocks.isLoading = false
    mocks.isError = true
    mocks.isFetching = true
    render(createElement(ChannelAddMembersDialog, {
      serverId: "server_1",
      channelId: "channel_1",
      channelName: "private",
      onClose: vi.fn(),
    }))

    expect(mockedDialog.mock.calls.at(-1)![0].queryState).toEqual(expect.objectContaining({
      resolved: true,
      actionable: false,
      loading: false,
      error: true,
      retrying: true,
    }))
  })

  it("maps owner_not_in_channel restriction to a localized disabledReason", async () => {
    const m = await import("#paraglide/messages")
    const { setLocale } = await import("#paraglide/runtime")
    setLocale("zh-CN", { reload: false })
    try {
      mocks.members = [{
        userId: "bot_1",
        name: "Helper",
        avatar: "H",
        addRestrictedReason: "owner_not_in_channel",
      } as never]
      mocks.data = { members: mocks.members }
      mocks.isLoading = false
      mocks.isError = false
      render(createElement(ChannelAddMembersDialog, {
        serverId: "server_1",
        channelId: "channel_1",
        channelName: "private",
        onClose: vi.fn(),
      }))
      expect(mockedDialog.mock.calls.at(-1)![0].candidates[0]?.disabledReason).toBe(
        m.community_members_dialog_add_bot_owner_first(),
      )
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
