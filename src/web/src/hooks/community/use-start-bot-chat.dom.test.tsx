import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityViewSource } from "./use-community-view-source"
import { useStartBotChat } from "./use-start-bot-chat"

const mocks = vi.hoisted(() => ({
  createDm: vi.fn(),
  accept: vi.fn(),
  push: vi.fn(),
  cancel: vi.fn(),
  toastApiError: vi.fn(),
}))

vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer", name: "Viewer", avatar: null }),
}))
vi.mock("@/contexts/community/module-route", () => ({
  useCommunityRouter: () => ({ push: mocks.push, replace: vi.fn() }),
}))
vi.mock("@/hooks/community/mutations", () => ({
  useCreateOrGetDm: () => ({ mutateAsync: mocks.createDm }),
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({
  useDmMessageSender: () => ({ accept: mocks.accept }),
}))
vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({ cancelPendingNavigation: mocks.cancel }),
}))
vi.mock("@/lib/api/client", () => ({
  toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
}))

describe("useStartBotChat cache-first DM resolution", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.accept.mockReturnValue({ accepted: true, committed: Promise.resolve({ ok: true }) })
  })

  it("navigates and sends directly using an active cached DM with zero POST calls", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await writeCommunityCollectionRows(
      owner.registry,
      "channels",
      [canonicalChannelRow(channelResourceFixture({ id: "dm-bot-cached", type: "dm", serverId: null, name: null }))],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      owner.registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm-bot-cached", "viewer", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm-bot-cached", "bot-1", "access", { source: "added" }),
      ],
      (row) => row.id,
    )
    owner.client.setQueryData(communityKeys.dms(), { ids: ["dm-bot-cached"] })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true }, children)
    const view = renderHook(() => useStartBotChat(useCommunityViewSource("bot-chat")), { wrapper })

    await act(async () => {
      await view.result.current.start({
        botId: "bot-1",
        content: "Help me create a bot.",
        errorMessage: "Failed to start bot chat",
      })
    })

    expect(mocks.createDm).not.toHaveBeenCalled()
    expect(mocks.accept).toHaveBeenCalledWith(expect.objectContaining({ dmId: "dm-bot-cached", content: "Help me create a bot." }))
    expect(mocks.push).toHaveBeenCalledWith("/c/me/dm-bot-cached")
    view.unmount()
  })

  it("falls back to createOrGetDm POST when the DM is hidden or missing from active cache", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    await writeCommunityCollectionRows(
      owner.registry,
      "channels",
      [canonicalChannelRow(channelResourceFixture({ id: "dm-bot-hidden", type: "dm", serverId: null, name: null }))],
      (row) => row.id,
    )
    await writeCommunityCollectionRows(
      owner.registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm-bot-hidden", "viewer", "access", { source: "added" }),
        canonicalChannelMembershipRow("dm-bot-hidden", "bot-1", "access", { source: "added" }),
      ],
      (row) => row.id,
    )
    owner.client.setQueryData(communityKeys.dms(), { ids: [] })
    mocks.createDm.mockResolvedValue({ conversation: { id: "dm-bot-hidden" } })

    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true }, children)
    const view = renderHook(() => useStartBotChat(useCommunityViewSource("bot-chat")), { wrapper })

    await act(async () => {
      await view.result.current.start({
        botId: "bot-1",
        content: "Unhide me.",
        errorMessage: "Failed to start bot chat",
      })
    })

    expect(mocks.createDm).toHaveBeenCalledWith(expect.objectContaining({ userId: "bot-1" }))
    expect(mocks.push).toHaveBeenCalledWith("/c/me/dm-bot-hidden")
    view.unmount()
  })
})
