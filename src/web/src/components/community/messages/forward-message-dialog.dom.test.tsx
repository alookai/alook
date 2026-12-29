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

vi.mock("@/hooks/community/use-forward-picker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-forward-picker")>()
  return {
    ...actual,
    useForwardPicker: () => ({
      loading: false,
      quickPickTargets: [],
      dmTargets: [],
      servers: [],
      activeServer: undefined,
      activeChannels: [],
      activeChannelGroups: [],
      searchResults: [],
      isSearching: false,
    }),
  }
})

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
  {
    id: "dm-maya",
    kind: "dm",
    label: "Maya",
    subtitle: "@maya#2208",
    href: "/c/me/dm-maya",
    pinnedAt: null,
    canWrite: true,
    userId: "u-maya",
    avatar: "M",
    activityAt: "2026-12-09T11:30:00.000Z",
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
    {
      id: "th-pinned-side",
      kind: "thread",
      label: "Release checklist",
      subtitle: "Acme HQ · /general",
      href: "/c/channels/srv-acme/th-pinned-side",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 0,
      pinnedAt: "2026-12-09T11:30:00.000Z",
      parentChannelId: "ch-general",
      parentChannelName: "general",
      parentChannelType: "text",
      canWrite: true,
      activityAt: "2026-12-09T11:30:00.000Z",
    },
    {
      id: "th-forum-issue",
      kind: "thread",
      label: "Forward picker parity",
      subtitle: "Acme HQ · /issues",
      href: "/c/channels/srv-acme/th-forum-issue",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      categoryId: "cat-public",
      categoryName: "Public",
      categoryPosition: 0,
      position: 2,
      pinnedAt: "2026-12-09T11:45:00.000Z",
      parentChannelId: "ch-issues",
      parentChannelName: "issues",
      parentChannelType: "forum",
      canWrite: true,
      activityAt: "2026-12-09T11:45:00.000Z",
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

  it("renders Recent avatar+name tiles, single-line DM rows without noisy subtitles, and zero divider lines", () => {
    const groupDm: ForwardTarget = {
      id: "grp-launch",
      kind: "group_dm",
      label: "Launch Crew",
      subtitle: "4 members",
      href: "/c/me/grp-launch",
      pinnedAt: "2026-12-09T10:30:00.000Z",
      canWrite: true,
      memberCount: 4,
      memberPreviews: [
        { id: "u1", name: "Alice", avatar: "A", avatarVersion: 0 },
        { id: "u2", name: "Bob", avatar: "B", avatarVersion: 0 },
      ],
      activityAt: "2026-12-09T11:50:00.000Z",
    }
    const privateChannel: ForwardTarget = {
      id: "ch-private",
      kind: "channel",
      label: "ops",
      subtitle: "Acme HQ",
      href: "/c/channels/srv-acme/ch-private",
      serverId: "srv-acme",
      serverName: "Acme HQ",
      serverInitial: "A",
      isPrivate: true,
      canWrite: true,
      activityAt: "2026-12-09T11:10:00.000Z",
    }
    const fallbackChannel: ForwardTarget = {
      id: "ch-no-server",
      kind: "channel",
      label: "notes",
      href: "/c/channels/ch-no-server",
      canWrite: true,
      activityAt: "2026-12-09T11:05:00.000Z",
    }

    const view = render(
      <ForwardMessageDialog
        open
        onOpenChange={vi.fn()}
        sourceChannelId="ch-source"
        messages={MESSAGES}
        previewData={{
          quickPickTargets: [DMS[0]!, groupDm, privateChannel, fallbackChannel],
          dmTargets: [DMS[0]!, groupDm, DMS[1]!],
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    const dialog = view.getByTestId(tid.forwardDialog)
    expect(dialog.querySelector('[data-slot="separator"]')).toBeNull()
    expect(dialog.querySelector('[data-slot="picker-row-checkbox"]')).toBeNull()

    // Recent strip uses avatar+name tiles, not cramped pills
    const quickTiles = dialog.querySelectorAll('[data-slot="quick-pick-tile"]')
    expect(quickTiles).toHaveLength(4)
    const claireTile = view.getByTestId("forward-quick-pick-dm-claire")
    expect(claireTile.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(claireTile)
    expect(claireTile.getAttribute("aria-pressed")).toBe("true")
    fireEvent.click(view.getByTestId("forward-quick-pick-ch-private"))
    expect(claireTile.getAttribute("aria-pressed")).toBe("false")
    expect(view.getByTestId("forward-quick-pick-ch-private").getAttribute("aria-pressed")).toBe("true")

    // Direct Messages rows stay clean single-line (no handle/member subtitle or count badge)
    // and expose aria-pressed selection state + click-to-deselect parity
    const claireRow = view.getByTestId("forward-target-dm-claire")
    const groupRow = view.getByTestId("forward-target-grp-launch")
    expect(claireRow.textContent).toBe("Claire")
    expect(groupRow.textContent).toBe("Launch Crew")
    expect(claireRow.getAttribute("aria-pressed")).toBe("false")
    expect(groupRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(claireRow)
    expect(claireRow.getAttribute("aria-pressed")).toBe("true")
    expect(groupRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(claireRow)
    expect(claireRow.getAttribute("aria-pressed")).toBe("false")
    expect(view.queryByText("@claire#1042")).toBeNull()
    expect(view.queryByText("@maya#2208")).toBeNull()
    expect(view.queryByText("4 members")).toBeNull()

    // GroupDmAvatar at size 40 aligns its radius with QuickPickPill's rounded-xl wrapper
    const groupTileAvatar = view
      .getByTestId("forward-quick-pick-grp-launch")
      .querySelector('[data-slot="group-dm-avatar"]')
    expect(groupTileAvatar).toHaveClass("rounded-xl")

    // Search results (QuickPickRow) also expose aria-pressed
    fireEvent.change(view.getByTestId(tid.forwardSearchInput), { target: { value: "general" } })
    const searchRow = view.getByTestId("forward-target-ch-general")
    expect(searchRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(searchRow)
    expect(searchRow.getAttribute("aria-pressed")).toBe("true")
    fireEvent.change(view.getByTestId(tid.forwardSearchInput), { target: { value: "" } })

    // Server header has zero border-b divider, and channel/thread rows expose aria-pressed
    fireEvent.click(view.getByTestId("forward-rail-server-srv-acme"))
    expect(dialog.querySelector(".border-b")).toBeNull()
    expect(view.getByTestId("forward-target-ch-general").getAttribute("aria-pressed")).toBe("true")
    const threadRow = view.getByTestId("forward-target-th-pinned-side")
    expect(threadRow.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(threadRow)
    expect(threadRow.getAttribute("aria-pressed")).toBe("true")
    expect(view.getByTestId("forward-target-ch-general").getAttribute("aria-pressed")).toBe("false")
  })

  it("renders nested sidebar threads under text and forum parents, keeps forum parents non-selectable, and omits pinned DM separators", async () => {
    const onForwarded = vi.fn()
    const view = render(
      <ForwardMessageDialog
        open
        onOpenChange={vi.fn()}
        sourceChannelId="ch-source"
        messages={MESSAGES}
        onForwarded={onForwarded}
        previewData={{
          quickPickTargets: [DMS[0]!],
          dmTargets: DMS,
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    // Pinned and regular DMs render continuously with no divider separator inside the DM list
    const targetList = view.baseElement.querySelector('[data-slot="forward-target-list"]')!
    expect(targetList.querySelector('[data-slot="separator"]')).toBeNull()
    expect(view.getByTestId("forward-target-dm-claire")).toBeTruthy()
    expect(view.getByTestId("forward-target-dm-maya")).toBeTruthy()

    // Switch to Acme HQ server
    fireEvent.click(view.getByTestId("forward-rail-server-srv-acme"))

    // Forum parent renders as non-button header while nested threads are selectable rows
    const forumParent = view.getByTestId("forward-forum-parent-ch-issues")
    expect(forumParent.tagName).toBe("DIV")
    expect(view.getByTestId("forward-target-th-pinned-side")).toHaveAttribute("data-pinned", "true")

    const forumThread = view.getByTestId("forward-target-th-forum-issue")
    fireEvent.click(forumThread)
    expect(view.getByText("· Acme HQ · /issues", { exact: false })).toBeTruthy()

    fireEvent.click(view.getByTestId(tid.forwardSubmitButton))
    await waitFor(() => {
      expect(onForwarded).toHaveBeenCalledWith(CHANNELS_BY_SERVER["srv-acme"]![3])
    })
  })

  it("ignores Enter in remark input during IME composition (keyCode 229) and submits on clean Enter", async () => {
    const onForwarded = vi.fn()
    const view = render(
      <ForwardMessageDialog
        open
        onOpenChange={vi.fn()}
        sourceChannelId="ch-source"
        messages={MESSAGES}
        onForwarded={onForwarded}
        previewData={{
          quickPickTargets: [DMS[0]!],
          dmTargets: DMS,
          servers: SERVERS,
          channelsByServer: CHANNELS_BY_SERVER,
        }}
      />,
    )

    fireEvent.click(view.getByTestId("forward-target-dm-claire"))
    const remark = view.getByTestId(tid.forwardNoteInput)
    fireEvent.change(remark, { target: { value: "FYI" } })
    fireEvent.keyDown(remark, { key: "Enter", keyCode: 229 })
    expect(onForwarded).not.toHaveBeenCalled()

    fireEvent.keyDown(remark, { key: "Enter" })
    await waitFor(() => {
      expect(onForwarded).toHaveBeenCalledWith(DMS[0])
    })
  })
})
