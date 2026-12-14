import { createElement, type PropsWithChildren } from "react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import type { DiagramPlugin } from "streamdown"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { resetHoverTooltipWarmupForTests } from "@/hooks/use-hover-tooltip-delay"
import { writeCommunityProfilePatches } from "@/lib/community/social/profile-seed"
import { captureCommunityLiveSnapshotToken, publishCommunityMessages } from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"
import { ProfileCard } from "@/components/community/social/profile-card"
import { BotMarkStickerView } from "@/components/community/social/bot-mark-sticker"
import { MessageBlockActionsContext } from "./message-block-action-bar"
import { MessageBody } from "./message-body"
import { MessageBodyView } from "./message-body-view"
import { RedactedBadge } from "./redacted-text"
import { ThreadOpener } from "../thread-opener"
import { preloadMarkdownBlockSheets } from "../media/markdown-block-sheets-lazy"
import { serializeSelectionRange } from "@/lib/community/messages/message-selection-quote"

vi.mock("../media/markdown-block-sheets-bundle", async () => ({
  CodeBlockSheet: (await import("../media/code-block-sheet")).CodeBlockSheet,
  TableBlockSheet: (await import("../media/table-block-sheet")).TableBlockSheet,
}))

beforeAll(async () => {
  await preloadMarkdownBlockSheets()
})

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
      {
        id: "owner-1",
        identityAbout: { name: "Gus", discriminator: "1813", kind: "human" },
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

  it("renders exact piiSpans safely inside bold/table/spoiler/inline-code/fenced-code without false-positiving literal [REDACTED_EMAIL] or colliding with PUA chars", async () => {
    vi.useRealTimers()
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-cecilia",
        identityAbout: { name: "Cecilia", discriminator: "7971", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
      {
        id: "bot-other",
        identityAbout: { name: "OtherBot", discriminator: "9999", kind: "bot", ownerUserId: "owner-2" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const navigatePath = vi.fn()
    registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const onQuoteBlock = vi.fn()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    // Paragraph 1 has literal [REDACTED_EMAIL] and literal PUA sentinel text \uE0000\uE001 (MUST NOT become chips!).
    // Paragraph 2+ has real custom *** spans inside bold, table, spoiler, inline code, and fenced code!
    const text = [
      "Literal [REDACTED_EMAIL] and raw \uE0000\uE001 stay plain text.",
      "",
      "Bold ******* and spoiler ||key ***|| and inline `tok=***`.",
      "",
      "| Col | Val |",
      "| --- | --- |",
      "| Secret | *** |",
      "",
      "```env",
      "API_KEY=***",
      "LITERAL=[REDACTED_EMAIL]",
      "```",
    ].join("\n")

    const spanAt = (needle: string, inner: string) => {
      const outerIdx = text.indexOf(needle)
      if (outerIdx === -1) throw new Error(`missing ${needle}`)
      const innerOffset = needle.indexOf(inner)
      if (innerOffset === -1) throw new Error(`missing ${inner} in ${needle}`)
      return { start: outerIdx + innerOffset, end: outerIdx + innerOffset + inner.length }
    }
    const boldStarsStart = text.indexOf("*******") + 2
    const piiSpans = [
      { start: boldStarsStart, end: boldStarsStart + 3, filterId: "custom.secret", filterName: "Project X Secret" },
      { ...spanAt("||key ***||", "***"), filterId: "custom.spoiler", filterName: "Spoiler Secret" },
      { ...spanAt("`tok=***`", "***"), filterId: "custom.inline", filterName: "Inline Token" },
      { ...spanAt("| Secret | *** |", "***"), filterId: "custom.table", filterName: "Table Secret" },
      { ...spanAt("API_KEY=***", "***"), filterId: "custom.code", filterName: "Env Key" },
    ].sort((a, b) => a.start - b.start)

    const view = render(
      <MessageBlockActionsContext value={{ enabled: true, onQuoteBlock }}>
        <MessageBody
          messageId="msg-pii-md"
          authorId="bot-cecilia"
          text={text}
          piiSpans={piiSpans}
        />
      </MessageBlockActionsContext>,
      { wrapper },
    )
    try {
      // Exact 5 redacted chips rendered (0 false positives from literal [REDACTED_EMAIL] or literal \uE0000\uE001).
      const chips = view.container.querySelectorAll<HTMLElement>("[data-redacted]")
      expect(chips).toHaveLength(5)

      // Literal [REDACTED_EMAIL] and literal \uE0000\uE001 rendered verbatim in paragraph 1.
      const firstParagraph = view.container.querySelector("p")!
      expect(firstParagraph.textContent).toContain("Literal [REDACTED_EMAIL] and raw \uE0000\uE001 stay plain text.")
      expect(firstParagraph.querySelector("[data-redacted]")).toBeNull()

      // Bold markdown is intact: Streamdown strong wrapper contains the redacted chip!
      const strongChip = view.container.querySelector<HTMLElement>('[data-streamdown="strong"] [data-redacted]')!
      expect(strongChip).toBeTruthy()
      expect(strongChip.getAttribute("data-canonical-text")).toBe("***")

      // Table markdown is intact: <td> contains the redacted chip!
      const tableChip = view.container.querySelector<HTMLElement>("table td [data-redacted]")!
      expect(tableChip).toBeTruthy()

      // Inline code & fenced code chips present; literal [REDACTED_EMAIL] in fenced code stays plain text!
      const inlineChip = view.container.querySelector<HTMLElement>('code[data-streamdown="inline-code"] [data-redacted]')!
      const fencedCode = view.container.querySelector<HTMLElement>("pre code")!
      expect(inlineChip).toBeTruthy()
      expect(fencedCode.querySelectorAll("[data-redacted]")).toHaveLength(1)
      expect(fencedCode.textContent).toContain("LITERAL=[REDACTED_EMAIL]")

      // Owner sees exact filterName + ?bot=&filter= deep link!
      fireEvent.click(strongChip)
      expect(screen.getByText("Hidden by Project X Secret")).toBeInTheDocument()
      const link = screen.getByRole("link", { name: "Turn it off" })
      expect(link).toHaveAttribute("href", "/c/me/privacy?bot=bot-cecilia&filter=custom.secret")
      fireEvent.click(link)
      expect(navigatePath).toHaveBeenLastCalledWith("/c/me/privacy?bot=bot-cecilia&filter=custom.secret")

      // Copy code & Quote block restore exact original redacted text (zero PUA sentinels).
      const codeWrapper = view.container.querySelector<HTMLElement>('[data-message-block-wrapper="code"]')!
      fireEvent.click(codeWrapper.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')!)
      expect(writeText).toHaveBeenCalledWith("API_KEY=***\nLITERAL=[REDACTED_EMAIL]\n")
      fireEvent.click(codeWrapper.querySelector<HTMLButtonElement>('button[aria-label="Quote block"]')!)
      expect(onQuoteBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "code",
          quotedText: "```env\nAPI_KEY=***\nLITERAL=[REDACTED_EMAIL]\n```",
        }),
      )

      // Selection quote over a paragraph containing a redacted chip restores exact original "***".
      const secondParagraph = view.container.querySelectorAll("p")[1]!
      const range = document.createRange()
      range.selectNodeContents(secondParagraph)
      const quoted = serializeSelectionRange(range)
      expect(quoted).toContain("Bold ***")
      expect(quoted).not.toContain("\uE000")
      expect(quoted).not.toContain("\uE001")

      // Fullscreen CodeBlockSheet also displays exact owner filterName and ?filter= deep link.
      fireEvent.click(codeWrapper.querySelector<HTMLButtonElement>('button[aria-label="View fullscreen"]')!)
      const sheetChip = document.querySelector<HTMLElement>("[data-slot='sheet-content'] [data-redacted]")!
      expect(sheetChip).toBeTruthy()
      fireEvent.click(sheetChip)
      expect(screen.getByText("Hidden by Env Key")).toBeInTheDocument()
      expect(screen.getByRole("link", { name: "Turn it off" })).toHaveAttribute(
        "href",
        "/c/me/privacy?bot=bot-cecilia&filter=custom.code",
      )
    } finally {
      view.unmount()
    }

    // Non-owner with server-stripped spans (no filterId/filterName) AND plain-text custom replacement
    // routes through RichMessageBody, shows generic "Hidden by Privacy Filters", and renders zero link.
    const nonOwnerView = render(
      <MessageBody
        messageId="msg-pii-non-owner"
        authorId="bot-other"
        text="Secret is hidden here"
        piiSpans={[{ start: 10, end: 16 }]}
      />,
      { wrapper },
    )
    try {
      const chip = nonOwnerView.container.querySelector<HTMLElement>("[data-redacted]")!
      expect(chip).toBeTruthy()
      expect(chip.getAttribute("data-canonical-text")).toBe("hidden")
      fireEvent.click(chip)
      expect(screen.getByText("Hidden by Privacy Filters")).toBeInTheDocument()
      expect(screen.queryByRole("link", { name: "Turn it off" })).toBeNull()
    } finally {
      nonOwnerView.unmount()
    }
  })

  it("restores PUA sentinels in Mermaid Copy, Quote, error fallback, and pending (!plugins.mermaid) fallback", async () => {
    vi.useRealTimers()
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const onQuoteBlock = vi.fn()
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    const chart = "flowchart LR\n  A[\"Key *** raw \uE0000\uE001\"] --> B"
    const markdown = `\`\`\`mermaid\n${chart}\n\`\`\``
    const spanStart = markdown.indexOf("***")
    const piiSpans = [{ start: spanStart, end: spanStart + 3, filterId: "custom.m", filterName: "Mermaid Secret" }]

    // 1. Pending (!plugins?.mermaid) fallback renders MarkdownCodeBlock with restored text (no raw PUA sentinels).
    const pendingView = render(
      <MessageBlockActionsContext value={{ enabled: true, onQuoteBlock }}>
        <MessageBodyView messageId="msg-mermaid-pending" authorId="bot-cecilia" text={markdown} piiSpans={piiSpans} plugins={{}} />
      </MessageBlockActionsContext>,
      { wrapper },
    )
    try {
      const codeEl = pendingView.container.querySelector("pre code")!
      expect(codeEl.textContent).toContain('A["Key *** raw \uE0000\uE001"] --> B')
      expect(codeEl.textContent).not.toContain("\uE002")
      fireEvent.click(pendingView.container.querySelector<HTMLButtonElement>('button[aria-label="Copy code"]')!)
      expect(writeText).toHaveBeenCalledWith(`${chart}\n`)
    } finally {
      pendingView.unmount()
    }

    // 2. Active mermaid plugin render: Copy and Quote restore exact original chart (zero sentinel leakage).
    writeText.mockClear()
    onQuoteBlock.mockClear()
    const okPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: vi.fn(),
        render: vi.fn().mockResolvedValue({
          svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>OK</text></svg>',
        }),
      }),
    }
    const okView = render(
      <MessageBlockActionsContext value={{ enabled: true, onQuoteBlock }}>
        <MessageBodyView
          messageId="msg-mermaid-ok"
          authorId="bot-cecilia"
          text={markdown}
          piiSpans={piiSpans}
          plugins={{ mermaid: okPlugin }}
        />
      </MessageBlockActionsContext>,
      { wrapper },
    )
    try {
      await waitFor(() => expect(okView.container.querySelector('[data-streamdown="mermaid"] svg')).not.toBeNull())
      fireEvent.click(okView.container.querySelector<HTMLButtonElement>('button[aria-label="Copy diagram source"]')!)
      expect(writeText).toHaveBeenCalledWith(`${chart}\n`)
      fireEvent.click(okView.container.querySelector<HTMLButtonElement>('button[aria-label="Quote block"]')!)
      expect(onQuoteBlock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "mermaid",
          quotedText: markdown,
        }),
      )
    } finally {
      okView.unmount()
    }

    // 3. Mermaid render error fallback <pre> shows restored original chart (no raw PUA sentinels).
    const errChart = "flowchart TD\n  C[\"Err *** raw \uE0000\uE001\"] --> D"
    const errMarkdown = `\`\`\`mermaid\n${errChart}\n\`\`\``
    const errSpanStart = errMarkdown.indexOf("***")
    const errPiiSpans = [{ start: errSpanStart, end: errSpanStart + 3, filterId: "custom.m", filterName: "Mermaid Secret" }]
    const errPlugin: DiagramPlugin = {
      name: "mermaid",
      type: "diagram",
      language: "mermaid",
      getMermaid: () => ({
        initialize: vi.fn(),
        render: vi.fn().mockRejectedValue(new Error("syntax error")),
      }),
    }
    const errView = render(
      <MessageBodyView
        messageId="msg-mermaid-err"
        authorId="bot-cecilia"
        text={errMarkdown}
        piiSpans={errPiiSpans}
        plugins={{ mermaid: errPlugin }}
      />,
      { wrapper },
    )
    try {
      await waitFor(() => expect(errView.container.querySelector('[role="alert"] pre')).not.toBeNull())
      const preText = errView.container.querySelector('[role="alert"] pre')!.textContent ?? ""
      expect(preText).toBe(`${errChart}\n`)
      expect(preText).not.toContain("\uE002")
    } finally {
      errView.unmount()
    }
  })

  it("restores link title, image src/alt/title, percent-encoded literal PUA in href, and blocks disallowed schemes", async () => {
    vi.useRealTimers()
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    const text = [
      `[Profile](https://example.com/u/***/lit-\uE000-\uE002 "User ***")`,
      "",
      `![Avatar ***](https://example.com/img/***.png "Cap ***")`,
      "",
      `[BadLink](javascript:alert(1))`,
      "",
      `![BadImg](javascript:alert(2))`,
    ].join("\n")

    const spans: Array<{ start: number; end: number; filterId: string; filterName: string }> = []
    let searchFrom = 0
    for (const needle of ["***", "***", "***", "***", "***", "javascript:alert(1)", "javascript:alert(2)"]) {
      const idx = text.indexOf(needle, searchFrom)
      if (idx === -1) throw new Error(`missing ${needle}`)
      spans.push({ start: idx, end: idx + needle.length, filterId: "custom.url", filterName: "URL Mask" })
      searchFrom = idx + needle.length
    }

    const view = render(
      <MessageBody messageId="msg-url-img" authorId="bot-cecilia" text={text} piiSpans={spans} />,
      { wrapper },
    )
    try {
      const links = Array.from(view.container.querySelectorAll<HTMLAnchorElement>("a"))
      const profileLink = links.find((a) => a.textContent?.includes("Profile"))!
      expect(profileLink).toBeTruthy()
      const href = profileLink.getAttribute("href") ?? ""
      expect(href).toBe("https://example.com/u/***/lit-%EE%80%80-%EE%80%82")
      expect(href).not.toContain("%EE%80%82%EE%80%83")
      expect(href).not.toContain("%EE%80%82%EE%80%82")
      expect(profileLink.getAttribute("title")).toBe("User ***")

      // Disallowed scheme restored from PII span is dropped (cannot bypass rehype-harden).
      const badLink = links.find((a) => a.textContent?.includes("BadLink"))
      if (badLink) {
        expect(badLink.getAttribute("href")).toBeNull()
      }

      // Image restores src, alt, and title; disallowed image scheme is dropped (only 1 img rendered).
      const imgs = Array.from(view.container.querySelectorAll<HTMLImageElement>('img[data-streamdown="image"]'))
      expect(imgs).toHaveLength(1)
      expect(imgs[0]!.getAttribute("src")).toBe("https://example.com/img/***.png")
      expect(imgs[0]!.getAttribute("alt")).toBe("Avatar ***")
      expect(imgs[0]!.getAttribute("title")).toBe("Cap ***")
    } finally {
      view.unmount()
    }
  })

  it("drops stale piiSpans on empty BotMarkStickerView fallback and forwards piiSpans from ThreadOpener to MessageReactions", async () => {
    vi.useRealTimers()
    const { client, registry } = await createCommunityQueryOwner("owner-1")
    await writeCommunityProfilePatches([
      {
        id: "bot-cecilia",
        identityAbout: { name: "Cecilia", discriminator: "7971", kind: "bot", ownerUserId: "owner-1" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
      {
        id: "owner-1",
        identityAbout: { name: "Gus", discriminator: "1813", kind: "human" },
        avatar: { avatar: null, avatarVersion: 0 },
      },
    ], registry)
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client, registry }, children)

    // P2-3: empty/whitespace mark content falls back to "Empty message" without applying stale piiSpans.
    const markView = render(
      <BotMarkStickerView
        botId="bot-cecilia"
        active={false}
        showStop={false}
        stopPending={false}
        onStop={vi.fn()}
        marks={[
          {
            id: "mark-empty",
            note: "",
            channelId: "ch-1",
            channel: "general",
            server: "Alook",
            serverId: "srv-1",
            m: {
              id: "m-empty",
              type: "chat",
              authorId: "bot-cecilia",
              authorName: "Cecilia",
              content: "   ",
              piiSpans: [{ start: 0, end: 5, filterId: "custom.x", filterName: "Stale Filter" }],
            },
          },
        ]}
        isLoading={false}
        isError={false}
      />,
      { wrapper },
    )
    try {
      expect(markView.getByText("Empty message")).toBeInTheDocument()
      expect(markView.container.querySelector("[data-redacted]")).toBeNull()
    } finally {
      markView.unmount()
    }

    // P2-1: ThreadOpener threads piiSpans through to MessageReactions -> ReactionDetailsDialog preview.
    const openerOwner = await createCommunityQueryOwner("owner-1")
    const openerWrapper = ({ children }: PropsWithChildren) => createElement(
      CommunityTestProvider,
      { client: openerOwner.client, registry: openerOwner.registry },
      children,
    )
    await publishCommunityMessages(openerOwner.client, {
      channelId: "ch-1",
      proof: { token: captureCommunityLiveSnapshotToken(openerOwner.client, "ch-1") },
      profiles: [
        {
          id: "bot-cecilia",
          name: "Cecilia",
          discriminator: "7971",
          avatar: null,
          avatarVersion: 0,
          kind: "bot",
          ownerUserId: "owner-1",
        },
        {
          id: "owner-1",
          name: "Gus",
          discriminator: "1813",
          avatar: null,
          avatarVersion: 0,
          kind: "human",
        },
      ],
      messages: [
        {
          id: "msg-opener-1",
          channelId: "ch-1",
          seq: 1,
          authorId: "bot-cecilia",
          authorName: "Cecilia",
          authorAvatar: null,
          authorAvatarVersion: 0,
          replyToId: null,
          clientNonce: null,
          content: "Secret *** here",
          type: "chat",
          createdAt: "2026-12-13T10:00:00.000Z",
          attachments: [],
          embeds: [{
            kind: "pii_redactions",
            spans: [{ start: 7, end: 10, filterId: "custom.opener", filterName: "Opener Secret" }],
          }],
          reactions: [{ emoji: "👍", count: 1, me: true, userIds: ["owner-1"] }],
        },
      ],
    })
    openerOwner.client.setQueryData(communityKeys.message("msg-opener-1"), "msg-opener-1")

    const openerView = render(
      <ThreadOpener
        parentMessageId="msg-opener-1"
        parentChannelId="ch-1"
        serverId="srv-1"
        viewerUserId="owner-1"
      />,
      { wrapper: openerWrapper },
    )
    try {
      const reactionButton = await waitFor(() => {
        const btn = openerView.container.querySelector<HTMLButtonElement>("button[data-message-reaction]")
        expect(btn).toBeTruthy()
        return btn!
      })
      fireEvent.keyDown(reactionButton, { key: "ContextMenu" })
      const dialog = await screen.findByRole("dialog")
      const dialogChip = dialog.querySelector<HTMLElement>("[data-redacted]")!
      expect(dialogChip).toBeTruthy()
      expect(dialogChip.getAttribute("data-canonical-text")).toBe("***")
      fireEvent.click(dialogChip)
      expect(screen.getByText("Hidden by Opener Secret")).toBeInTheDocument()
    } finally {
      openerView.unmount()
    }
  })
})
