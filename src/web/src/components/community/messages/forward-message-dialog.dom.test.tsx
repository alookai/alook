import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import type { ForwardServerOption, ForwardTarget } from "@/hooks/community/use-forward-picker"
import type { RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { ForwardMessageDialog } from "./forward-message-dialog"

const mockMutateAsync = vi.fn()

vi.mock("@/hooks/community/mutations/forward", () => ({
  useForwardMessages: () => ({
    mutateAsync: mockMutateAsync,
    isPending: false,
  }),
}))

vi.mock("@/hooks/community/use-forward-picker", () => ({
  useForwardPicker: () => ({
    loading: false,
    quickPickTargets: [],
    dmTargets: [],
    servers: [],
    activeServer: undefined,
    activeChannels: [],
    searchResults: [],
    isSearching: false,
  }),
}))

const MESSAGES: RenderMsg[] = [
  {
    id: "m-1",
    type: "chat",
    authorId: "u-alice",
    authorName: "Alice",
    authorAvatar: "A",
    content: "Ready for release review.",
    createdAt: "2026-12-09T12:00:00.000Z",
    grouped: false,
  },
]

const SERVERS: ForwardServerOption[] = [
  { id: "srv-acme", name: "Acme HQ", initial: "A", icon: null, writableCount: 1 },
]

const DMS: ForwardTarget[] = [
  {
    id: "dm-claire",
    kind: "dm",
    label: "Claire",
    subtitle: "@claire#1042",
    href: "/c/me/dm-claire",
    pinnedAt: "2026-12-09T10:00:00.000Z",
    canWrite: true,
    userId: "u-claire",
    avatar: "C",
    activityAt: "2026-12-09T12:00:00.000Z",
    visitedRank: 0,
  },
]

const CHANNELS_BY_SERVER: Record<string, ForwardTarget[]> = {
  "srv-acme": [
    {
      id: "ch-general",
      kind: "channel",
      label: "general",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-general",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      canWrite: true,
      activityAt: "2026-12-09T11:00:00.000Z",
      visitedRank: 1,
    },
    {
      id: "ch-readonly",
      kind: "channel",
      label: "announcements",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-readonly",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 1,
      canWrite: false,
      readOnlyReason: "Read-only",
      activityAt: "2026-12-09T09:00:00.000Z",
    },
  ],
}

describe("ForwardMessageDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockMutateAsync.mockResolvedValue({})
  })

  it("lets users browse quick picks, switch server rail to channels, respect read-only state, and forward", async () => {
    const onOpenChange = vi.fn()
    const onForwarded = vi.fn()

    const view = render(
      <ForwardMessageDialog
        open
        onOpenChange={onOpenChange}
        sourceChannelId="ch-source"
        messages={MESSAGES}
        onForwarded={onForwarded}
        previewData={{
          quickPickTargets: [DMS[0]!, CHANNELS_BY_SERVER["srv-acme"]![0]!],
          dmTargets: DMS,
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    expect(view.getByTestId(tid.forwardDialog)).toBeTruthy()
    expect(view.getByTestId(tid.forwardDialog)).toHaveClass(
      "h-[calc(var(--app-overlay-safe-height,100dvh)*0.9)]",
    )
    const quickPickRail = view.baseElement.querySelector('[data-slot="forward-quick-pick-rail"]')
    expect(quickPickRail).toHaveClass("flex-nowrap", "overflow-x-auto", "scrollbar-none")
    expect(view.getByTestId("forward-quick-pick-dm-claire")).toHaveClass("shrink-0", "whitespace-nowrap")
    expect(view.getByTestId("forward-rail-dms")).toBeTruthy()
    expect(view.getByTestId("forward-target-dm-claire")).toBeTruthy()

    // Switch rail to Acme HQ server to inspect categorized channels and read-only enforcement
    fireEvent.click(view.getByTestId("forward-rail-server-srv-acme"))
    expect(view.getByText("Public")).toBeTruthy()
    const readonlyButton = view.getByTestId("forward-target-ch-readonly") as HTMLButtonElement
    expect(readonlyButton.disabled).toBe(true)
    expect(view.getByText("Read-only")).toBeTruthy()

    // Select writable channel and add an optional comment
    fireEvent.click(view.getByTestId("forward-target-ch-general"))
    const commentInput = view.getByTestId(tid.forwardNoteInput) as HTMLInputElement
    fireEvent.change(commentInput, { target: { value: "Passing this along" } })

    // Submit forward
    fireEvent.click(view.getByTestId(tid.forwardSubmitButton))
    await waitFor(() => {
      expect(onForwarded).toHaveBeenCalledWith(CHANNELS_BY_SERVER["srv-acme"]![0])
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("filters targets across DMs and channels via search input", () => {
    const view = render(
      <ForwardMessageDialog
        open
        onOpenChange={vi.fn()}
        sourceChannelId="ch-source"
        messages={MESSAGES}
        previewData={{
          quickPickTargets: [DMS[0]!],
          dmTargets: DMS,
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    fireEvent.change(view.getByTestId(tid.forwardSearchInput), { target: { value: "general" } })
    expect(view.getByTestId("forward-target-ch-general")).toBeTruthy()
    expect(view.queryByTestId("forward-target-dm-claire")).toBeNull()
  })

  it("shows only a compact selected message count in the header instead of full message text", () => {
    const longBody = "A very long selected message body that should never bloat the forward dialog header."
    const view = render(
      <ForwardMessageDialog
        open
        onOpenChange={vi.fn()}
        sourceChannelId="ch-source"
        messages={[{ ...MESSAGES[0]!, content: longBody }]}
        previewData={{
          quickPickTargets: [],
          dmTargets: DMS,
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    expect(view.getByText("Forward message")).toBeTruthy()
    expect(view.getByText("1 message selected")).toBeTruthy()
    expect(view.queryByText(longBody, { exact: false })).toBeNull()

    view.rerender(
      <ForwardMessageDialog
        open
        onOpenChange={vi.fn()}
        sourceChannelId="ch-source"
        messages={[
          { ...MESSAGES[0]!, id: "m-1", content: longBody },
          { ...MESSAGES[0]!, id: "m-2", content: "Second selected message" },
          { ...MESSAGES[0]!, id: "m-3", content: "Third selected message" },
        ]}
        previewData={{
          quickPickTargets: [],
          dmTargets: DMS,
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    expect(view.getByText("Forward messages")).toBeTruthy()
    expect(view.getByText("3 messages selected")).toBeTruthy()
    expect(view.queryByText("Second selected message", { exact: false })).toBeNull()
  })
})
