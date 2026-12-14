import React, { useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import { ApplicationOwnerProvider, createApplicationOwner, retireApplicationOwner } from "@/lib/application-owner"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import { ForwardedMessageCard } from "./forwarded-message-card"
import { ForwardedMessagesSheet } from "./forwarded-messages-sheet"

const mocks = vi.hoisted(() => ({
  hasCommunityDb: true,
  currentChannelId: "ch-other" as string | null,
  navigate: vi.fn(),
  navigatePath: vi.fn(),
  jumpToSeq: vi.fn(),
  previewForwardedMessages: vi.fn(),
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
  useOptionalCommunityDbRegistry: () => (mocks.hasCommunityDb
    ? {
        owner: { userId: "owner-1" },
        runtime: { ui: { get: () => ({ uiHandlers: { navigatePath: mocks.navigatePath } }) } },
      }
    : null),
  useCanonicalCommunityIdentity: () => undefined,
  useCanonicalProfileLookup: () => () => false,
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
    previewForwardedMessages: mocks.previewForwardedMessages,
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

function CardWithSheetHost({
  card,
  attachments,
  readOnly,
  onOpenSourceRef,
  onPreviewAttachment,
}: {
  card: ForwardedMessageEmbed
  attachments?: readonly Attachment[]
  readOnly?: boolean
  onOpenSourceRef?: (ref: string) => void
  onPreviewAttachment?: (attachment: Extract<Attachment, { kind: "file" }>) => void
}) {
  const [target, setTarget] = useState<ForwardedMessagesPreviewTarget | null>(null)
  return (
    <>
      <ForwardedMessageCard
        card={card}
        attachments={attachments}
        readOnly={readOnly}
        onOpenSourceRef={onOpenSourceRef}
        onOpenForwarded={setTarget}
      />
      <ForwardedMessagesSheet
        target={target}
        open={Boolean(target)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setTarget(null)
        }}
        onPreviewAttachment={onPreviewAttachment}
      />
    </>
  )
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

  it("renders a compact single-line public channel forward with clickable source badge and opens via uiHandlers", () => {
    const onOpenSourceRef = vi.fn()

    const view = render(
      <ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} onOpenSourceRef={onOpenSourceRef} />,
    )

    expect(view.getByTestId(tid.forwardMessageCard)).toBeTruthy()
    expect(view.getByText("Forwarded")).toBeTruthy()
    expect(view.getByText("Alice")).toBeTruthy()
    expect(view.getByText("Release notes are ready.")).toBeTruthy()
    expect(view.queryByText("notes.md")).toBeNull()

    const previewParagraph = view.container.querySelector('[data-slot="forwarded-preview-row"] p')
    expect(previewParagraph).toHaveClass("truncate")

    fireEvent.click(view.getByRole("button", { name: "#general" }))
    expect(onOpenSourceRef).toHaveBeenCalledWith("/acme#1234/general#42")
    expect(mocks.previewForwardedMessages).not.toHaveBeenCalled()

    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
    expect(mocks.previewForwardedMessages).toHaveBeenCalledWith({
      card: PUBLIC_CHANNEL_CARD,
      onOpenSourceRef,
    })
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

  it("collapses multi-line bundle items to single truncated rows and opens the full MessageRow sheet on click", () => {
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

    const owner = createApplicationOwner("test-forward-bundle")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <CardWithSheetHost card={card} />
      </ApplicationOwnerProvider>,
    )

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
    view.unmount()
    retireApplicationOwner(owner)
  })

  it("suppresses opening the sheet when the parent message is in selectMode", () => {
    const view = render(<ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} selectMode />)

    const trigger = view.getByTestId(tid.forwardMessageCardTrigger) as HTMLButtonElement
    expect(trigger.disabled).toBe(true)
    fireEvent.click(trigger)
    expect(mocks.previewForwardedMessages).not.toHaveBeenCalled()
  })

  it("reuses native AttachmentCard inside the opened sheet, supports attachment preview for matched parent attachments, and closes when jumping to source", () => {
    const onOpenSourceRef = vi.fn()
    const onPreviewAttachment = vi.fn()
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
          attachments: [
            { id: "att-spec", filename: "forward-spec.md", contentType: "text/markdown", size: 4820 },
          ],
        },
        {
          authorId: "u-bob",
          authorName: "Bob",
          content: "",
          createdAt: "2026-12-09T12:02:00.000Z",
          attachments: [
            { id: "att-summary-only", filename: "archive.zip", contentType: "application/zip", size: 4096 },
          ],
        },
      ],
    }
    const parentAttachments: Attachment[] = [
      {
        id: "att-spec",
        kind: "file",
        name: "forward-spec.md",
        url: "/api/community/channels/ch-1/attachments/att-spec",
        contentType: "text/markdown",
        sizeBytes: 4820,
        size: "4.7 KB",
      },
    ]

    const owner = createApplicationOwner("test-forward-attachments")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <CardWithSheetHost
          card={card}
          attachments={parentAttachments}
          onOpenSourceRef={onOpenSourceRef}
          onPreviewAttachment={onPreviewAttachment}
        />
      </ApplicationOwnerProvider>,
    )

    expect(view.queryByText("forward-spec.md")).toBeNull()
    expect(view.queryByText("archive.zip")).toBeNull()
    expect(view.getByText("Attachment")).toBeTruthy()
    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))

    const sheet = view.getByTestId(tid.forwardMessagesSheet)
    expect(within(sheet).getByRole("heading", { name: "Launch checklist" })).toBeTruthy()
    expect(within(sheet).getByText("Verify migrations")).toBeTruthy()
    expect(sheet.querySelectorAll('[data-avatar-kind="beam"]')).toHaveLength(2)

    const specCard = within(sheet).getByTestId(tid.attachmentCard("forward-spec.md")) as HTMLButtonElement
    expect(specCard.disabled).toBe(false)
    fireEvent.click(specCard)
    expect(onPreviewAttachment).toHaveBeenCalledWith(parentAttachments[0])

    const summaryOnlyCard = within(sheet).getByTestId(tid.attachmentCard("archive.zip")) as HTMLButtonElement
    expect(summaryOnlyCard.disabled).toBe(true)

    fireEvent.click(within(sheet).getByRole("button", { name: "#release" }))
    expect(onOpenSourceRef).toHaveBeenCalledWith("/acme#1234/release#99")
    expect(view.queryByTestId(tid.forwardMessagesSheet)).toBeNull()
    view.unmount()
    retireApplicationOwner(owner)
  })

  it("uses generic fallback labels instead of filenames for image-only and multi-attachment-only preview rows", () => {
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#design",
      items: [
        {
          authorId: "u-alice",
          authorName: "Alice",
          content: "",
          createdAt: "2026-12-09T12:00:00.000Z",
          attachments: [
            { id: "att-img", filename: "hero-final-v3.png", contentType: "image/png", size: 2048 },
          ],
        },
        {
          authorId: "u-bob",
          authorName: "Bob",
          content: "   ",
          createdAt: "2026-12-09T12:01:00.000Z",
          attachments: [
            { id: "att-a", filename: "spec.pdf", contentType: "application/pdf", size: 1024 },
            { id: "att-b", filename: "diagram.png", contentType: "image/png", size: 2048 },
          ],
        },
      ],
    }

    const view = render(<ForwardedMessageCard card={card} />)
    expect(view.queryByText("hero-final-v3.png")).toBeNull()
    expect(view.queryByText("spec.pdf")).toBeNull()
    expect(view.queryByText("diagram.png")).toBeNull()
    expect(view.getByText("Image")).toBeTruthy()
    expect(view.getByText("2 attachments")).toBeTruthy()
  })

  it("navigates to privacy settings via navigatePath when clicking Turn it off on a filtered attachment inside ForwardedMessagesSheet", () => {
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#release",
      sourceRef: "/acme#1234/release#101",
      items: [
        {
          authorId: "bot-moose",
          authorName: "Moose",
          content: "Filtered attachment",
          createdAt: "2026-12-09T13:00:00.000Z",
          attachments: [
            { id: "att-filtered", filename: "report.md", contentType: "text/markdown", size: 256, piiFiltered: true },
          ],
        },
      ],
    }
    const parentAttachments: Attachment[] = [
      {
        id: "att-filtered",
        kind: "file",
        name: "report.md",
        url: "/api/community/channels/ch-1/attachments/att-filtered",
        contentType: "text/markdown",
        sizeBytes: 256,
        size: "256 B",
        piiFiltered: true,
        piiBotId: "bot-moose",
        piiFilters: [{ filterId: "builtin.emails", filterName: "Email addresses" }],
      },
    ]

    const owner = createApplicationOwner("test-forward-pii-turnoff")
    const onOpenChange = vi.fn()
    mocks.navigatePath.mockImplementation(() => onOpenChange(false))

    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <ForwardedMessagesSheet
          target={{ card, attachments: parentAttachments }}
          open
          onOpenChange={onOpenChange}
        />
      </ApplicationOwnerProvider>,
    )
    try {
      const sheet = view.getByTestId(tid.forwardMessagesSheet)
      const badge = sheet.querySelector<HTMLElement>("[data-attachment-pii-filtered='true']")!
      expect(badge).not.toBeNull()
      fireEvent.click(badge)
      const link = screen.getByRole("link", { name: "Turn it off" })
      expect(link).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose&filter=builtin.emails")
      fireEvent.click(link)
      expect(mocks.navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose&filter=builtin.emails")
      expect(onOpenChange).toHaveBeenCalledWith(false)
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })
})
