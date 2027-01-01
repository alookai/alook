import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { ForwardedSourceLink } from "./forwarded-message-source"
import { DesktopSlotContext, DesktopTabsActionsContext, type DesktopTabNavigationBridge } from "@/contexts/community/desktop-tabs"
import { DesktopPaneTabs } from "../shell/desktop-tabs/desktop-chat-pane"
import { DesktopPaneContext, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import React, { useState } from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import { ApplicationOwnerProvider, createApplicationOwner, retireApplicationOwner } from "@/lib/application-owner"
import type { Attachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import type { ForwardedMessagesPreviewTarget } from "@/stores/community"
import { InboxMessagePreview } from "../shell/inbox/inbox-message-preview"
import { Message } from "./message"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"
import { ForwardedMessageCard } from "./forwarded-message-card"
import { ForwardedMessagesSheet } from "./forwarded-messages-sheet"

beforeAll(async () => {
  await preloadMessageRichBlocks()
})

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
  messagesById: new Map<string, { channelId: string }>(),
  channelsById: new Map<string, { serverId: string | null }>(),
}))

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => (mocks.hasCommunityDb
    ? {
        owner: { userId: "owner-1" },
        collections: { messages: mocks.messagesById, channels: mocks.channelsById },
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
  messageId,
  card,
  attachments,
  readOnly,
  onOpenSourceRef,
  onPreviewAttachment,
  onOpenPage,
}: {
  messageId?: string
  card: ForwardedMessageEmbed
  attachments?: readonly Attachment[]
  readOnly?: boolean
  onOpenSourceRef?: (ref: string) => void
  onPreviewAttachment?: (attachment: Extract<Attachment, { kind: "file" }>) => void
  onOpenPage?: (target: NonNullable<ForwardedMessageEmbed["items"][number]["pages"]>[number] & { sourceMessageId?: string }) => void
}) {
  const [target, setTarget] = useState<ForwardedMessagesPreviewTarget | null>(null)
  return (
    <>
      <ForwardedMessageCard
        messageId={messageId}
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
        onOpenPage={onOpenPage}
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

  it("renders an ultra-minimal single card without footer chrome, uses an Author: colon separator, and passes messageId and onOpenSourceRef via uiHandlers", () => {
    const onOpenSourceRef = vi.fn()

    const view = render(
      <ForwardedMessageCard
        messageId="msg-fwd-container"
        card={PUBLIC_CHANNEL_CARD}
        onOpenSourceRef={onOpenSourceRef}
      />,
    )

    expect(view.getByTestId(tid.forwardMessageCard)).toBeTruthy()
    expect(view.queryByText("Forwarded")).toBeNull()
    expect(view.queryByRole("button", { name: "#general" })).toBeNull()
    expect(view.getByText("Alice:")).toBeTruthy()
    expect(view.getByText("Release notes are ready.")).toBeTruthy()
    expect(view.queryByText("notes.md")).toBeNull()

    const previewParagraph = view.container.querySelector('[data-slot="forwarded-preview-row"] p')
    expect(previewParagraph).toHaveClass("truncate")

    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
    expect(mocks.previewForwardedMessages).toHaveBeenCalledWith({
      messageId: "msg-fwd-container",
      card: PUBLIC_CHANNEL_CARD,
      onOpenSourceRef,
    })
  })

  it("renders the chosen forward through the pane host without opening the global preview", async () => {
    const open = vi.fn<(item: DesktopPaneContent) => void>()
    const onOpenSourceRef = vi.fn()
    const view = render(
      <DesktopPaneContext value={open}>
        <ForwardedMessageCard messageId="origin" card={PUBLIC_CHANNEL_CARD} onOpenSourceRef={onOpenSourceRef} />
      </DesktopPaneContext>,
    )
    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
    expect(mocks.previewForwardedMessages).not.toHaveBeenCalled()
    const item = open.mock.calls[0]![0]
    expect(item.key).toBe("message:forwarded:origin")
    expect(item.icon).toBe("forwarded")
    const owner = createApplicationOwner("test-forward-pane")
    try {
      view.rerender(
        <ApplicationOwnerProvider owner={owner}>
          <DesktopPaneTabs items={[item]} active={item.key} select={vi.fn()} close={vi.fn()} guard={() => vi.fn()} />
        </ApplicationOwnerProvider>,
      )
      const sheet = await view.findByTestId(tid.forwardMessagesSheet)
      expect(within(sheet).getByText("Release notes are ready.")).toBeTruthy()
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it.each([false, true])("focused source preserves the forward unless accepted=%s", accepted => {
    const owner = createApplicationOwner("test-focused-forward")
    const close = vi.fn()
    const openInTab = vi.fn(() => accepted)
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <DesktopTabsActionsContext value={{ openInTab } as unknown as DesktopTabNavigationBridge}>
          <DesktopSlotContext value="focused">
            <ForwardedMessagesSheet target={{ card: PUBLIC_CHANNEL_CARD }} open onOpenChange={close} />
          </DesktopSlotContext>
        </DesktopTabsActionsContext>
      </ApplicationOwnerProvider>,
    )
    try {
      fireEvent.click(view.getByRole("button", { name: "#general" }))
      expect(close).toHaveBeenCalledTimes(accepted ? 1 : 0)
      expect(openInTab).toHaveBeenCalledExactlyOnceWith("/c/channels/srv-acme/ch-general?seq=42", { activate: true })
      expect(mocks.navigate).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it("focused source keeps expanded forward images in the original image lightbox instead of the side panel", () => {
    const owner = createApplicationOwner("test-focused-image")
    const openPane = vi.fn()
    const preview = vi.fn()
    const card = { ...PUBLIC_CHANNEL_CARD, items: [{ ...PUBLIC_CHANNEL_CARD.items[0]!,
      attachments: [{ id: "img1", filename: "hero.png", contentType: "image/png", size: 2048 }] }] }
    const attachments: Attachment[] = [{ kind: "image", id: "img1", name: "hero.png", url: "/hero.png", width: 100, height: 80 }]
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <DesktopPaneContext value={openPane}>
          <ForwardedMessagesSheet target={{ card, attachments }} open onOpenChange={vi.fn()} onPreviewImage={preview} />
        </DesktopPaneContext>
      </ApplicationOwnerProvider>,
    )
    try {
      fireEvent.click(view.getByTestId(tid.forwardMessagesSheet).querySelector("[data-remote-image-frame] button")!)
      expect(preview).toHaveBeenCalledOnce()
      expect(openPane).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it("navigates across channels through the default ConnectedForwardedSourceLink inside ForwardedMessagesSheet when onOpenSourceRef is omitted", () => {
    const owner = createApplicationOwner("test-forward-source-nav")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <ForwardedMessagesSheet
          target={{ card: PUBLIC_CHANNEL_CARD }}
          open
          onOpenChange={() => {}}
        />
      </ApplicationOwnerProvider>,
    )
    try {
      fireEvent.click(view.getByRole("button", { name: "#general" }))
      expect(mocks.navigate).toHaveBeenCalledWith("srv-acme", "ch-general", { seq: 42 })
      expect(mocks.jumpToSeq).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it("jumps directly in-pane via jumpToSeq inside ForwardedMessagesSheet when forwarding from the currently open channel", () => {
    const paneJump = vi.fn()
    mocks.currentChannelId = "ch-general"
    mocks.paneNav = { channelId: "ch-general", jumpToSeq: paneJump }

    const owner = createApplicationOwner("test-forward-source-jump")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <ForwardedMessagesSheet
          target={{ card: PUBLIC_CHANNEL_CARD }}
          open
          onOpenChange={() => {}}
        />
      </ApplicationOwnerProvider>,
    )
    try {
      fireEvent.click(view.getByRole("button", { name: "#general" }))
      expect(paneJump).toHaveBeenCalledWith(42)
      expect(mocks.navigate).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it("renders plain source text inside ForwardedMessagesSheet without a clickable button when readOnly or when the source ref is unresolved", () => {
    const onOpenSourceRef = vi.fn()
    const owner = createApplicationOwner("test-forward-source-plain")

    const readOnlyView = render(
      <ApplicationOwnerProvider owner={owner}>
        <ForwardedMessagesSheet
          target={{ card: PUBLIC_CHANNEL_CARD, readOnly: true, onOpenSourceRef }}
          open
          onOpenChange={() => {}}
        />
      </ApplicationOwnerProvider>,
    )
    expect(readOnlyView.queryByRole("button", { name: "#general" })).toBeNull()
    expect(readOnlyView.getByText("#general")).toBeTruthy()
    readOnlyView.unmount()

    mocks.channelRefState = "missing"
    mocks.channelRefTarget = null
    const unresolvedView = render(
      <ApplicationOwnerProvider owner={owner}>
        <ForwardedMessagesSheet
          target={{ card: PUBLIC_CHANNEL_CARD }}
          open
          onOpenChange={() => {}}
        />
      </ApplicationOwnerProvider>,
    )
    expect(unresolvedView.queryByRole("button", { name: "#general" })).toBeNull()
    expect(unresolvedView.getByText("#general")).toBeTruthy()
    unresolvedView.unmount()
    retireApplicationOwner(owner)
  })

  it("shows all 5 rows when <= 5 items and caps to 4 preview rows plus +N more messages when > 5", () => {
    const fiveCard: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "dm",
      items: [
        { authorName: "Alice", content: "First paragraph\n\nSecond paragraph details", createdAt: "2026-12-09T12:00:00.000Z" },
        { authorName: "Bob", content: "Second line", createdAt: "2026-12-09T12:01:00.000Z" },
        { authorName: "Claire", content: "Third line", createdAt: "2026-12-09T12:02:00.000Z" },
        { authorName: "Devon", content: "Fourth line", createdAt: "2026-12-09T12:03:00.000Z" },
        { authorName: "Elena", content: "Fifth message visible", createdAt: "2026-12-09T12:04:00.000Z" },
      ],
    }

    const fiveView = render(<ForwardedMessageCard card={fiveCard} />)
    expect(fiveView.container.querySelectorAll('[data-slot="forwarded-preview-row"]')).toHaveLength(5)
    expect(fiveView.getByText("Fifth message visible")).toBeTruthy()
    expect(fiveView.queryByText(/more messages/)).toBeNull()
    fiveView.unmount()

    const sixCard: ForwardedMessageEmbed = {
      ...fiveCard,
      items: [
        ...fiveCard.items,
        { authorName: "Frank", content: "Sixth hidden message", createdAt: "2026-12-09T12:05:00.000Z" },
      ],
    }

    const owner = createApplicationOwner("test-forward-bundle")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <CardWithSheetHost card={sixCard} />
      </ApplicationOwnerProvider>,
    )

    expect(view.getByText("First paragraph Second paragraph details")).toBeTruthy()
    expect(view.getByText("+2 more messages")).toBeTruthy()
    expect(view.queryByText("Fifth message visible")).toBeNull()
    expect(view.queryByText("Sixth hidden message")).toBeNull()
    expect(view.container.querySelectorAll('[data-slot="forwarded-preview-row"]')).toHaveLength(4)

    fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))

    const sheet = view.getByTestId(tid.forwardMessagesSheet)
    expect(within(sheet).getByText("Forwarded messages")).toBeTruthy()
    expect(within(sheet).getByText("6 messages")).toBeTruthy()
    expect(within(sheet).getByText("First paragraph")).toBeTruthy()
    expect(within(sheet).getByText("Second paragraph details")).toBeTruthy()
    expect(within(sheet).getByText("Sixth hidden message")).toBeTruthy()
    expect(sheet.querySelectorAll('[data-slot="forwarded-sheet-message"]')).toHaveLength(6)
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

  it("uses generic fallback labels for image-only, attachment-only, and Page-only preview rows and renders Alook Page cards in ForwardedMessagesSheet with real sourceMessageId", () => {
    const onOpenPage = vi.fn()
    const docPage = { kind: "alook_page" as const, id: "pg-doc-1", type: "docs" as const, title: "Architecture Spec" }
    const slidesPage = { kind: "alook_page" as const, id: "pg-slides-1", type: "slides" as const, title: "Q4 Deck" }
    const htmlPage = { kind: "alook_page" as const, id: "pg-html-1", type: "page" as const, title: "Status Page" }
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
        {
          authorId: "u-claire",
          authorName: "Claire",
          content: "",
          createdAt: "2026-12-09T12:02:00.000Z",
          pages: [docPage],
        },
        {
          authorId: "u-devon",
          authorName: "Devon",
          content: "",
          createdAt: "2026-12-09T12:03:00.000Z",
          pages: [slidesPage],
        },
        {
          authorId: "u-elena",
          authorName: "Elena",
          content: "",
          createdAt: "2026-12-09T12:04:00.000Z",
          pages: [htmlPage, docPage],
        },
      ],
    }

    const owner = createApplicationOwner("test-forward-pages")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <CardWithSheetHost
          messageId="msg-fwd-real-123"
          card={card}
          onOpenPage={onOpenPage}
        />
      </ApplicationOwnerProvider>,
    )
    try {
      expect(view.queryByText("hero-final-v3.png")).toBeNull()
      expect(view.queryByText("spec.pdf")).toBeNull()
      expect(view.queryByText("diagram.png")).toBeNull()
      expect(view.getByText("Image")).toBeTruthy()
      expect(view.getByText("2 attachments")).toBeTruthy()
      expect(view.getByText("Doc")).toBeTruthy()
      expect(view.getByText("Slides")).toBeTruthy()
      expect(view.getByText("2 pages")).toBeTruthy()

      fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
      const sheet = view.getByTestId(tid.forwardMessagesSheet)
      const [docButton] = within(sheet).getAllByRole("button", { name: /Architecture Spec/i })
      fireEvent.click(docButton!)
      expect(onOpenPage).toHaveBeenCalledWith({
        ...docPage,
        sourceMessageId: "msg-fwd-real-123",
      })
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it("uses Gamepad2 icon and Game fallback label for forwarded game artifacts and opens with sourceMessageId", () => {
    const onOpenPage = vi.fn()
    const gamePage = { kind: "alook_page" as const, id: "pg-game-1", type: "game" as const, title: "Starlight Rally" }
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#arcade",
      items: [
        {
          authorId: "u-alli",
          authorName: "Alli",
          content: "",
          createdAt: "2026-12-09T12:05:00.000Z",
          pages: [gamePage],
        },
      ],
    }

    const owner = createApplicationOwner("test-forward-game")
    const view = render(
      <ApplicationOwnerProvider owner={owner}>
        <CardWithSheetHost
          messageId="msg-fwd-game-1"
          card={card}
          onOpenPage={onOpenPage}
        />
      </ApplicationOwnerProvider>,
    )
    try {
      const row = view.container.querySelector('[data-slot="forwarded-preview-row"]')!
      expect(row.querySelector("svg.lucide-gamepad-2")).not.toBeNull()
      expect(within(row as HTMLElement).getByText("Game")).toBeTruthy()

      fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
      const sheet = view.getByTestId(tid.forwardMessagesSheet)
      const gameCard = within(sheet).getByTestId(tid.openArtifactCard("pg-game-1"))
      expect(gameCard.getAttribute("data-page-type")).toBe("game")
      fireEvent.click(gameCard)
      expect(onOpenPage).toHaveBeenCalledWith({
        ...gamePage,
        sourceMessageId: "msg-fwd-game-1",
      })
    } finally {
      view.unmount()
      retireApplicationOwner(owner)
    }
  })

  it(
    "R8 B-P0-1: Inbox ForwardedMessagesSheet propagates scopeServerId ('serverA' / null) on author & @mention click",
    () => {
      mocks.currentChannelId = "ch-serverB"
      const openProfile = vi.fn()
      const forwardedCard: ForwardedMessageEmbed = {
        kind: "forwarded_message",
        sourceKind: "channel",
        sourceLabel: "#general",
        items: [
          {
            authorId: "b_hidden",
            authorName: "HiddenBot",
            content: "Ping @HiddenBot#0001 for status",
            createdAt: "2026-12-29T10:00:00.000Z",
          },
        ],
      }

      const runCase = (scopeServerId: string | null) => {
        openProfile.mockReset()
        mocks.previewForwardedMessages.mockClear()
        const owner = createApplicationOwner(`test-fwd-scope-${String(scopeServerId)}`)
        const view = render(
          <ApplicationOwnerProvider owner={owner}>
            <InboxMessagePreview
              scopeServerId={scopeServerId}
              message={{
                id: `msg-inbox-${String(scopeServerId)}`,
                type: "chat",
                authorId: "u_sender",
                authorName: "Sender",
                content: "",
                createdAt: "2026-12-29T10:01:00.000Z",
                grouped: false,
                forwarded: forwardedCard,
              }}
              onCopy={vi.fn()}
            />
          </ApplicationOwnerProvider>,
        )
        try {
          fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
          expect(mocks.previewForwardedMessages).toHaveBeenCalledTimes(1)
          const capturedTarget = mocks.previewForwardedMessages.mock.calls[0]?.[0] as
            | ForwardedMessagesPreviewTarget
            | undefined
          expect(capturedTarget?.scopeServerId).toBe(scopeServerId)

          const sheetView = render(
            <ApplicationOwnerProvider owner={owner}>
              <ForwardedMessagesSheet
                target={capturedTarget ?? null}
                open
                onOpenChange={vi.fn()}
                onOpenProfile={openProfile}
              />
            </ApplicationOwnerProvider>,
          )
          try {
            const sheet = sheetView.getByTestId(tid.forwardMessagesSheet)
            fireEvent.click(within(sheet).getByText("HiddenBot"))
            fireEvent.click(within(sheet).getByText("@HiddenBot"))
            expect(openProfile).toHaveBeenCalledTimes(2)
            expect(openProfile.mock.calls[0]?.[4]).toBe(scopeServerId)
            expect(openProfile.mock.calls[1]?.[2]).toBe("0001")
            expect(openProfile.mock.calls[1]?.[4]).toBe(scopeServerId)
          } finally {
            sheetView.unmount()
          }
        } finally {
          view.unmount()
          retireApplicationOwner(owner)
        }
      }

      runCase("serverA")
      runCase(null)
    },
  )

  it(
    "R8 R2 P0-3: Message resolves forwarded scopeServerId via canonical registry when prop is omitted",
    () => {
      mocks.messagesById.clear()
      mocks.channelsById.clear()
      mocks.messagesById.set("msg-chan-fwd", { channelId: "ch-srvA" })
      mocks.channelsById.set("ch-srvA", { serverId: "serverA" })
      mocks.messagesById.set("msg-dm-fwd", { channelId: "dm-null" })
      mocks.channelsById.set("dm-null", { serverId: null })
      const card: ForwardedMessageEmbed = {
        kind: "forwarded_message",
        sourceKind: "channel",
        sourceLabel: "#general",
        items: [{ authorId: "u1", authorName: "Alice", content: "Hi", createdAt: "2026-12-29T10:00:00.000Z" }],
      }
      const owner = createApplicationOwner("test-msg-fwd-registry")
      try {
        for (const [id, expected] of [["msg-chan-fwd", "serverA"], ["msg-dm-fwd", null]] as const) {
          mocks.previewForwardedMessages.mockClear()
          const view = render(
            <ApplicationOwnerProvider owner={owner}>
              <Message
                m={{
                  id, type: "chat", authorId: "u1", authorName: "Alice",
                  content: "", createdAt: "2026-12-29T10:01:00.000Z", grouped: false, forwarded: card,
                }}
              />
            </ApplicationOwnerProvider>,
          )
          fireEvent.click(view.getByTestId(tid.forwardMessageCardTrigger))
          const target = mocks.previewForwardedMessages.mock.calls[0]?.[0] as
            | ForwardedMessagesPreviewTarget
            | undefined
          expect(target?.scopeServerId).toBe(expected)
          view.unmount()
        }
      } finally {
        mocks.messagesById.clear()
        mocks.channelsById.clear()
        retireApplicationOwner(owner)
      }
    },
  )

  it("sanitizes custom syntax and markdown inside forwarded compact preview rows", () => {
    const leakyCard: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#general",
      items: [
        {
          authorId: "u1",
          authorName: "Alice",
          content: '<!-- c --> **Ship** [[> #12 "quote"]] ||secret|| [alook-ui](x) @Bob#1234 $$a + b$$',
          createdAt: "2026-12-29T10:00:00.000Z",
        },
      ],
    }
    const view = render(<ForwardedMessageCard card={leakyCard} />)
    const row = view.container.querySelector('[data-slot="forwarded-preview-row"]')
    expect(row?.textContent).toContain("Ship “quote” [Spoiler] @Bob Math: a + b")
    expect(row?.textContent).not.toContain("secret")
    expect(row?.textContent).not.toContain("alook-ui")
    expect(row?.textContent).not.toContain("#1234")
    view.unmount()
  })

  it("localizes fallback source labels for group_dm, thread, and channel forwarded cards", () => {
    const cases: Array<["group_dm" | "thread" | "channel", () => string]> = [
      ["group_dm", () => m.community_shell_inbox_group_chat()],
      ["thread", () => m.home_demo_thread_title()],
      ["channel", () => m.community_onboarding_privacy_channel_label()],
    ]
    try {
      setLocale("zh-CN", { reload: false })
      for (const [sourceKind, expected] of cases) {
        const card: ForwardedMessageEmbed = {
          kind: "forwarded_message",
          sourceKind,
          sourceLabel: "",
          items: [{ authorId: "u1", authorName: "Alice", content: "Hi", createdAt: "2026-12-29T10:00:00.000Z" }],
        }
        const view = render(<ForwardedSourceLink card={card} />)
        expect(view.container.textContent).toContain(expected())
        view.unmount()
      }
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
