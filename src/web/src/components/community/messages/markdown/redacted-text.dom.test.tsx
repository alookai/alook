import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { ProfileCard } from "@/components/community/social/profile-card"
import { BotMarkStickerView } from "@/components/community/social/bot-mark-sticker"
import { MessageBlockActionsContext } from "./message-block-action-bar"
import { MessageBody } from "./message-body"
import { RedactedBadge } from "./redacted-text"

let mockCanHover = true

vi.mock("@/hooks/use-hover-capable", () => ({
  useHoverCapable: () => mockCanHover,
}))

describe("RedactedBadge", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockCanHover = true
    resetHoverTooltipWarmupForTests()
  })

  it("shows an interactive Turn it off deep link on hover for the bot owner, supports hover-then-click pinning, and navigates to that bot's Privacy settings", async () => {
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-moose",
        identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(<RedactedBadge authorId="bot-moose">[REDACTED_EMAIL]</RedactedBadge>, { wrapper })
    try {
      const chip = view.container.querySelector<HTMLElement>("[data-redacted]")!
      expect(chip).toHaveAttribute("aria-label", "redacted")
      expect(chip).toHaveAttribute("tabindex", "0")
      expect(screen.queryByText("Hidden by Privacy Filters")).toBeNull()

      fireEvent.pointerEnter(chip, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(360) })
      expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
      expect(screen.getByText("Filtered locally before sending.")).toBeInTheDocument()

      const turnOffLink = screen.getByRole("link", { name: "Turn it off" })
      expect(turnOffLink).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose")

      // Moving pointer from chip into tooltip keeps it open across the hover bridge.
      fireEvent.pointerLeave(chip, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(80) })
      fireEvent.pointerEnter(turnOffLink.closest("[data-slot='tooltip-content']")!, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(200) })
      expect(screen.getByRole("link", { name: "Turn it off" })).toBeInTheDocument()

      // Clicking a hover-opened chip pins it open even after pointer leaves; outside click dismisses it.
      fireEvent.click(chip)
      fireEvent.pointerLeave(chip, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(250) })
      expect(screen.getByRole("link", { name: "Turn it off" })).toBeInTheDocument()

      fireEvent.pointerDown(document.body)
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()

      // Re-open and click Turn it off -> navigates cleanly.
      fireEvent.click(chip)
      const pinnedLink = screen.getByRole("link", { name: "Turn it off" })
      fireEvent.pointerDown(pinnedLink)
      fireEvent.click(pinnedLink)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose")
      expect(screen.queryByText("Hidden by Privacy Filters")).toBeNull()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("reveals Turn it off on touch tap for the bot owner without hijacking links or making nested link chips focusable", async () => {
    mockCanHover = false
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-moose",
        identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(
      <div>
        <RedactedBadge authorId="bot-moose">[REDACTED_API_KEY]</RedactedBadge>
        <a href="https://example.com" onClick={(e) => e.preventDefault()}>
          <RedactedBadge authorId="bot-moose">[REDACTED_TOKEN]</RedactedBadge>
        </a>
      </div>,
      { wrapper },
    )
    try {
      const [standaloneChip, linkedChip] = Array.from(view.container.querySelectorAll<HTMLElement>("[data-redacted]"))
      expect(standaloneChip).toBeTruthy()
      expect(linkedChip).toBeTruthy()
      expect(standaloneChip).toHaveAttribute("tabindex", "0")
      expect(linkedChip).not.toHaveAttribute("tabindex")

      // First tap opens tooltip without navigating away.
      fireEvent.click(standaloneChip!)
      expect(navigatePath).not.toHaveBeenCalled()
      expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
      expect(screen.getByText("Filtered locally before sending.")).toBeInTheDocument()

      // Tapping Turn it off inside the tooltip navigates to the bot's Privacy settings.
      const turnOffLink = screen.getByRole("link", { name: "Turn it off" })
      expect(turnOffLink).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose")
      fireEvent.pointerDown(turnOffLink)
      fireEvent.click(turnOffLink)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose")

      // Clicking inside a link never hijacks the link into Privacy Filters.
      navigatePath.mockClear()
      fireEvent.click(linkedChip!)
      expect(navigatePath).not.toHaveBeenCalled()
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("supports keyboard activation (Enter/Space), Escape focus return, modifier-click, and missing navigatePath native fallback", async () => {
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-moose",
        identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(<RedactedBadge authorId="bot-moose">[REDACTED_EMAIL]</RedactedBadge>, { wrapper })
    try {
      const chip = view.container.querySelector<HTMLElement>("[data-redacted]")!
      chip.focus()
      fireEvent.keyDown(chip, { key: "Enter" })
      const link = screen.getByRole("link", { name: "Turn it off" })
      expect(document.activeElement).toBe(link)

      // Escape on the link closes the tooltip and restores focus to the chip.
      fireEvent.keyDown(link, { key: "Escape" })
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
      expect(document.activeElement).toBe(chip)

      // Space also opens and focuses the link.
      fireEvent.keyDown(chip, { key: " " })
      const link2 = screen.getByRole("link", { name: "Turn it off" })
      expect(document.activeElement).toBe(link2)

      // Ctrl/Cmd+click preserves native new-tab behavior (does not preventDefault or call navigatePath).
      const ctrlClick = new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })
      act(() => { link2.dispatchEvent(ctrlClick) })
      expect(ctrlClick.defaultPrevented).toBe(false)
      expect(navigatePath).not.toHaveBeenCalled()
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()

      // When navigatePath is absent, ordinary click does not swallow native <a href> navigation.
      registry.runtime.ui.actions.registerUiHandlers({ navigatePath: undefined })
      fireEvent.click(chip)
      const fallbackLink = screen.getByRole("link", { name: "Turn it off" })
      const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true })
      act(() => { fallbackLink.dispatchEvent(plainClick) })
      expect(plainClick.defaultPrevented).toBe(false)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("hides Turn it off and never navigates for non-owners or human authors", async () => {
    const { client, registry } = await createCommunityQueryOwner("viewer-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-other",
        identityAbout: { name: "OtherBot", discriminator: "5678", kind: "bot", ownerUserId: "someone-else" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
      {
        id: "human-1",
        identityAbout: { name: "Gus", discriminator: "1813", kind: "human", ownerUserId: null },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(
      <div>
        <MessageBody authorId="bot-other" text="Contact [REDACTED_EMAIL]" />
        <MessageBody authorId="human-1" text="Pasted [REDACTED_PHONE]" />
      </div>,
      { wrapper },
    )
    try {
      const [otherBotChip, humanChip] = Array.from(view.container.querySelectorAll<HTMLElement>("[data-redacted]"))
      expect(otherBotChip).toBeTruthy()
      expect(humanChip).toBeTruthy()
      expect(otherBotChip).not.toHaveAttribute("tabindex")
      expect(humanChip).not.toHaveAttribute("tabindex")

      fireEvent.pointerEnter(otherBotChip!, { pointerType: "mouse" })
      act(() => { vi.advanceTimersByTime(360) })
      expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
      expect(screen.getByText("Filtered locally before sending.")).toBeInTheDocument()
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
      fireEvent.click(otherBotChip!)
      expect(navigatePath).not.toHaveBeenCalled()

      fireEvent.pointerLeave(otherBotChip!, { pointerType: "mouse" })
      fireEvent.pointerDown(humanChip!)
      expect(screen.queryByText("Hidden by Privacy Filters")).toBeNull()
      fireEvent.click(humanChip!)
      expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
      expect(navigatePath).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("threads authorId through MessageBody, RedactedCode (inline & fenced), and fullscreen CodeBlockSheet", async () => {
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-cecilia",
        identityAbout: { name: "Cecilia", discriminator: "7971", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const markdown = [
      "Inline `[REDACTED_TOKEN]`",
      "",
      "```env",
      "API_KEY=[REDACTED_API_KEY]",
      "```",
    ].join("\n")

    const view = render(
      <MessageBlockActionsContext value={{ enabled: true }}>
        <MessageBody messageId="msg-code-1" authorId="bot-cecilia" text={markdown} />
      </MessageBlockActionsContext>,
      { wrapper },
    )
    try {
      const inlineChip = view.container.querySelector<HTMLElement>('code[data-streamdown="inline-code"] [data-redacted]')!
      const fencedChip = view.container.querySelector<HTMLElement>("pre code [data-redacted]")!
      expect(inlineChip).toBeTruthy()
      expect(fencedChip).toBeTruthy()

      fireEvent.click(inlineChip)
      expect(screen.getByRole("link", { name: "Turn it off" })).toHaveAttribute("href", "/c/me/privacy?bot=bot-cecilia")
      fireEvent.click(screen.getByRole("link", { name: "Turn it off" }))
      expect(navigatePath).toHaveBeenCalledTimes(1)
      expect(navigatePath).toHaveBeenLastCalledWith("/c/me/privacy?bot=bot-cecilia")

      fireEvent.click(fencedChip)
      fireEvent.click(screen.getByRole("link", { name: "Turn it off" }))
      expect(navigatePath).toHaveBeenCalledTimes(2)

      // Open fullscreen CodeBlockSheet and verify its redacted chip also inherits authorId.
      fireEvent.click(screen.getByRole("button", { name: "View fullscreen" }))
      const sheetChip = document.querySelector<HTMLElement>("[data-slot='sheet-content'] [data-redacted]")!
      expect(sheetChip).toBeTruthy()
      fireEvent.click(sheetChip)
      const sheetLink = screen.getByRole("link", { name: "Turn it off" })
      expect(sheetLink).toHaveAttribute("href", "/c/me/privacy?bot=bot-cecilia")
      fireEvent.click(sheetLink)
      expect(navigatePath).toHaveBeenCalledTimes(3)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it("navigates reliably and closes ProfileCard when clicking Turn it off inside ProfileCard -> BotMarkSticker", async () => {
    vi.useRealTimers()
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-moose",
        identityAbout: { name: "Moose", discriminator: "1234", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const onCloseProfile = vi.fn()
    const navigatePath = vi.fn(() => onCloseProfile())
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const view = render(
      <ProfileCard
        bp="desktop"
        data={{
          userId: "bot-moose",
          name: "Moose",
          avatar: "M",
          presence: "online",
          identity: { kind: "bot", ownedByViewer: true, ownerProfile: { id: "owner-1", handle: "gus#1813" } },
        }}
        x={40}
        y={40}
        onClose={onCloseProfile}
        secondaryCard={
          <BotMarkStickerView
            botId="bot-moose"
            active={false}
            showStop={false}
            stopPending={false}
            onStop={vi.fn()}
            isLoading={false}
            isError={false}
            marks={[
              {
                id: "mark-1",
                channelId: "ch-1",
                serverId: "srv-1",
                server: "Alook",
                channel: "general",
                note: "Sent follow-up to [REDACTED_EMAIL]",
                markedAt: "2026-12-13T03:00:00.000Z",
                noteUpdatedAt: "2026-12-13T03:00:00.000Z",
                m: {
                  id: "m-1",
                  type: "chat",
                  authorId: "bot-moose",
                  authorName: "Moose",
                  authorAvatar: "M",
                  content: "Original body",
                },
              },
            ]}
          />
        }
      />,
      { wrapper },
    )
    try {
      const chip = document.querySelector<HTMLElement>("[data-alook-profile-card-popover] [data-redacted]")!
      expect(chip).toBeTruthy()
      fireEvent.click(chip)

      const turnOffLink = screen.getByRole("link", { name: "Turn it off" })
      expect(turnOffLink).toHaveAttribute("href", "/c/me/privacy?bot=bot-moose")

      // Pointerdown inside portaled TooltipContent must NOT dismiss ProfileCard before click fires.
      fireEvent.pointerDown(turnOffLink)
      expect(onCloseProfile).not.toHaveBeenCalled()
      expect(screen.getByRole("link", { name: "Turn it off" })).toBeInTheDocument()

      fireEvent.click(turnOffLink)
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose")
      expect(onCloseProfile).toHaveBeenCalledOnce()
    } finally {
      view.unmount()
    }
  })
})
