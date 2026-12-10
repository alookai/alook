import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { fireEvent, render, within } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { ForwardedMessageCard } from "./forwarded-message-card"

const mocks = vi.hoisted(() => ({
  hasCommunityDb: true,
  currentChannelId: "ch-other" as string | null,
  navigate: vi.fn(),
  navigatePath: vi.fn(),
  jumpToSeq: vi.fn(),
  paneNav: null as { channelId: string; jumpToSeq: ReturnType<typeof vi.fn> } | null,
  channelRefState: "ready" as "ready" | "missing" | "loading",
  channelRefTarget: {
    server: { id: "srv-acme", name: "Acme", discriminator: "1234" },
    channel: { id: "ch-general", name: "general" },
  } as {
    server: { id: string; name: string; discriminator: string } | null
    channel: { id: string; name: string }
  } | null,
  channelRefSeq: 42 as number | undefined,
}))

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => (mocks.hasCommunityDb ? {} : null),
  useCanonicalCommunityIdentity: () => undefined,
}))

vi.mock("@/hooks/community/use-channel-ref-target", () => ({
  useChannelRefTarget: () => ({
    state: mocks.channelRefState,
    target: mocks.channelRefTarget,
    messageSeq: mocks.channelRefSeq,
    currentTarget: () => mocks.channelRefTarget,
  }),
}))

vi.mock("@/stores/community", () => ({
  useCommunityStore: (selector: (s: { currentChannelId: string | null }) => unknown) =>
    selector({ currentChannelId: mocks.currentChannelId }),
  useUiHandlers: () => ({
    navigate: mocks.navigate,
    navigatePath: mocks.navigatePath,
    jumpToSeq: mocks.jumpToSeq,
  }),
}))

vi.mock("./message-pane-navigation", () => ({
  useMessagePaneNavigation: () => mocks.paneNav,
}))

vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({
    open,
    title,
    description,
    children,
    contentTestId,
  }: {
    open: boolean
    title: React.ReactNode
    description?: React.ReactNode
    children: React.ReactNode
    contentTestId?: string
  }) =>
    open ? (
      <aside role="dialog" data-testid={contentTestId}>
        <header>
          <div>{title}</div>
          <div>{description}</div>
        </header>
        <div>{children}</div>
      </aside>
    ) : null,
}))

const PUBLIC_CHANNEL_CARD: ForwardedMessageEmbed = {
  kind: "forwarded_message",
  sourceKind: "channel",
  sourceLabel: "#general",
  sourceRef: "/acme#1234/general#42",
  items: [
    {
      authorId: "u-alice",
      authorName: "Alice",
      content: "Release notes are ready.",
      createdAt: "2026-12-09T12:00:00.000Z",
      attachments: [
        { id: "a1", filename: "notes.md", contentType: "text/markdown", size: 512 },
      ],
    },
  ],
}

describe("ForwardedMessageCard", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.hasCommunityDb = true
    mocks.currentChannelId = "ch-other"
    mocks.paneNav = null
    mocks.channelRefState = "ready"
    mocks.channelRefTarget = {
      server: { id: "srv-acme", name: "Acme", discriminator: "1234" },
      channel: { id: "ch-general", name: "general" },
    }
    mocks.channelRefSeq = 42
  })

  it("renders a compact single-line public channel forward with clickable source badge and attachment pill", () => {
    const onOpenSourceRef = vi.fn()

    const view = render(
      <ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} onOpenSourceRef={onOpenSourceRef} />,
    )

    expect(view.getByTestId(tid.forwardMessageCard)).toBeTruthy()
    expect(view.getByText("Forwarded")).toBeTruthy()
    expect(view.getByText("Alice")).toBeTruthy()
    expect(view.getByText("Release notes are ready.")).toBeTruthy()
    expect(view.getByText("notes.md")).toBeTruthy()

    const previewParagraph = view.container.querySelector('[data-slot="forwarded-preview-row"] p')
    expect(previewParagraph).toHaveClass("truncate")

    fireEvent.click(view.getByRole("button", { name: "#general" }))
    expect(onOpenSourceRef).toHaveBeenCalledWith("/acme#1234/general#42")
    expect(view.queryByTestId(tid.forwardMessagesSheet)).toBeNull()
  })

  it("navigates across channels through the default ConnectedForwardedSourceLink when onOpenSourceRef is omitted", () => {
    const view = render(<ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} />)

    fireEvent.click(view.getByRole("button", { name: "#general" }))
    expect(mocks.navigate).toHaveBeenCalledWith("srv-acme", "ch-general", { seq: 42 })
    expect(mocks.jumpToSeq).not.toHaveBeenCalled()
  })

  it("jumps directly in-pane via jumpToSeq when forwarding from the currently open channel", () => {
    const paneJump = vi.fn()
    mocks.currentChannelId = "ch-general"
    mocks.paneNav = { channelId: "ch-general", jumpToSeq: paneJump }

    const view = render(<ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} />)

    fireEvent.click(view.getByRole("button", { name: "#general" }))
    expect(paneJump).toHaveBeenCalledWith(42)
    expect(mocks.navigate).not.toHaveBeenCalled()
  })

  it("renders plain source text without a clickable button when readOnly or when the source ref is unresolved", () => {
    const onOpenSourceRef = vi.fn()

    const readOnlyView = render(
      <ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} readOnly onOpenSourceRef={onOpenSourceRef} />,
    )
    expect(readOnlyView.queryByRole("button", { name: "#general" })).toBeNull()
    expect(readOnlyView.getByText("#general")).toBeTruthy()
    readOnlyView.unmount()

    mocks.channelRefState = "missing"
    mocks.channelRefTarget = null
    const unresolvedView = render(<ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} />)
    expect(unresolvedView.queryByRole("button", { name: "#general" })).toBeNull()
    expect(unresolvedView.getByText("#general")).toBeTruthy()
  })

  it("collapses multi-line bundle items to single truncated rows and opens the full conversation sheet on click", () => {
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "dm",
      items: [
        { authorName: "Alice", content: "First paragraph\n\nSecond paragraph details", createdAt: "2026-12-09T12:00:00.000Z" },
        { authorName: "Bob", content: "Second line", createdAt: "2026-12-09T12:01:00.000Z" },
        { authorName: "Claire", content: "Third line", createdAt: "2026-12-09T12:02:00.000Z" },
        { authorName: "Devon", content: "Fourth line", createdAt: "2026-12-09T12:03:00.000Z" },
        { authorName: "Elena", content: "Fifth hidden message", createdAt: "2026-12-09T12:04:00.000Z" },
      ],
    }

    const view = render(<ForwardedMessageCard card={card} />)

    expect(view.getByText("Forwarded · 5 messages")).toBeTruthy()
    expect(view.getByText("Direct Message")).toBeTruthy()
    expect(view.getByText("First paragraph Second paragraph details")).toBeTruthy()
    expect(view.getByText("+1 more message")).toBeTruthy()
    expect(view.queryByText("Fifth hidden message")).toBeNull()
    expect(view.container.querySelectorAll('[data-slot="forwarded-preview-row"]')).toHaveLength(4)

    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))

    const sheet = view.getByTestId(tid.forwardMessagesSheet)
    expect(within(sheet).getByText("Forwarded messages")).toBeTruthy()
    expect(within(sheet).getByText("5 messages")).toBeTruthy()
    expect(within(sheet).getByText("First paragraph")).toBeTruthy()
    expect(within(sheet).getByText("Second paragraph details")).toBeTruthy()
    expect(within(sheet).getByText("Fifth hidden message")).toBeTruthy()
    expect(sheet.querySelectorAll('[data-slot="forwarded-sheet-message"]')).toHaveLength(5)
  })

  it("suppresses opening the sheet when the parent message is in selectMode", () => {
    const view = render(<ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} selectMode />)

    const trigger = view.getByTestId(tid.forwardMessageCardTrigger) as HTMLButtonElement
    expect(trigger.disabled).toBe(true)
    fireEvent.click(trigger)
    expect(view.queryByTestId(tid.forwardMessagesSheet)).toBeNull()
  })

  it("renders attachment-only items on one preview line, shows full markdown & attachments in the sheet, and closes the sheet when jumping to source", () => {
    const onOpenSourceRef = vi.fn()
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#release",
      sourceRef: "/acme#1234/release#99",
      items: [
        {
          authorId: "u-alice",
          authorName: "Alice",
          content: "## Launch checklist\n\n- Verify migrations\n- Publish release notes",
          createdAt: "2026-12-09T12:00:00.000Z",
        },
        {
          authorId: "u-bob",
          authorName: "Bob",
          content: "",
          createdAt: "2026-12-09T12:02:00.000Z",
          attachments: [
            { id: "att-shot", filename: "screenshot.png", contentType: "image/png", size: 4096 },
          ],
        },
      ],
    }

    const view = render(
      <ForwardedMessageCard card={card} onOpenSourceRef={onOpenSourceRef} />,
    )

    expect(view.getByText("screenshot.png")).toBeTruthy()
    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))

    const sheet = view.getByTestId(tid.forwardMessagesSheet)
    expect(within(sheet).getByRole("heading", { name: "Launch checklist" })).toBeTruthy()
    expect(within(sheet).getByText("Verify migrations")).toBeTruthy()
    expect(within(sheet).getByText("screenshot.png")).toBeTruthy()
    expect(within(sheet).getByText("4.0 KB")).toBeTruthy()

    fireEvent.click(within(sheet).getByRole("button", { name: "#release" }))
    expect(onOpenSourceRef).toHaveBeenCalledWith("/acme#1234/release#99")
    expect(view.queryByTestId(tid.forwardMessagesSheet)).toBeNull()
  })
})
