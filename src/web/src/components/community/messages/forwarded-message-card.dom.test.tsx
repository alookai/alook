import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ForwardedMessageEmbed } from "@alook/shared"
import { fireEvent, render } from "@/test/react-dom-harness"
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

  it("renders a single public channel forward with clickable source badge and attachment chips", () => {
    const onOpenSourceRef = vi.fn()

    const view = render(
      <ForwardedMessageCard card={PUBLIC_CHANNEL_CARD} onOpenSourceRef={onOpenSourceRef} />,
    )

    expect(view.getByTestId(tid.forwardMessageCard)).toBeTruthy()
    expect(view.getByText("Forwarded")).toBeTruthy()
    expect(view.getByText("Alice")).toBeTruthy()
    expect(view.getByText("Release notes are ready.")).toBeTruthy()
    expect(view.getByText("notes.md")).toBeTruthy()

    fireEvent.click(view.getByRole("button", { name: "#general" }))
    expect(onOpenSourceRef).toHaveBeenCalledWith("/acme#1234/general#42")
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

  it("renders a private DM multi-message bundle with collapsible overflow", () => {
    const card: ForwardedMessageEmbed = {
      kind: "forwarded_message",
      sourceKind: "dm",
      items: [
        { authorName: "Alice", content: "First line", createdAt: "2026-12-09T12:00:00.000Z" },
        { authorName: "Bob", content: "Second line", createdAt: "2026-12-09T12:01:00.000Z" },
        { authorName: "Claire", content: "Third line", createdAt: "2026-12-09T12:02:00.000Z" },
        { authorName: "Devon", content: "Fourth line", createdAt: "2026-12-09T12:03:00.000Z" },
      ],
    }

    const view = render(<ForwardedMessageCard card={card} />)

    expect(view.getByText("Forwarded · 4 messages")).toBeTruthy()
    expect(view.getByText("Direct Message")).toBeTruthy()
    expect(view.queryByText("Fourth line")).toBeNull()

    fireEvent.click(view.getByRole("button", { name: /Show 2 more messages/i }))
    expect(view.getByText("Fourth line")).toBeTruthy()

    fireEvent.click(view.getByRole("button", { name: /Show fewer/i }))
    expect(view.queryByText("Fourth line")).toBeNull()
  })
})
