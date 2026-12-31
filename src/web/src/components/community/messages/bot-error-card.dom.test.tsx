import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { buildBotErrorEmbed, formatBotErrorFallbackContent, formatBotErrorFixPrompt } from "@alook/shared"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { tid } from "@/lib/community/testids"
import { BotErrorCard, BotErrorFoldRow, formatBotErrorTitle } from "./bot-error-card"
import { Message } from "./message"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"

beforeAll(async () => {
  await preloadMessageRichBlocks()
})

const navMocks = vi.hoisted(() => ({
  cancelPendingNavigation: vi.fn(),
  navigatePath: vi.fn(),
  profiles: new Map<string, Record<string, unknown>>(),
}))

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/community-db/projections")>()),
  useCanonicalCommunityIdentity: (userId: string | null | undefined) =>
    (userId ? navMocks.profiles.get(userId) : undefined),
}))

vi.mock("@/stores/community", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/community")>()),
  useUiHandlers: () => ({
    cancelPendingNavigation: navMocks.cancelPendingNavigation,
    navigatePath: navMocks.navigatePath,
  }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  navMocks.profiles.clear()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("BotErrorCard", () => {
  it("renders code, timestamp, message, and optional distinct scope/model chips with zero boilerplate and no nested buttons", () => {
    const card = buildBotErrorEmbed({
      botId: "bot_alpha",
      eventId: "ev_1",
      scope: "runtime",
      code: "provider_overloaded",
      message: "Model overloaded (529): upstream provider temporarily unavailable.",
      model: "claude-sonnet-4-6",
      occurredAt: "2026-09-09T06:24:12.000Z",
    })

    render(<BotErrorCard card={card} />)

    const root = screen.getByTestId(tid.botErrorCard)
    expect(root.querySelector("button button")).toBeNull()
    expect(screen.getByTestId(tid.botErrorCardOpen).tagName).toBe("BUTTON")
    expect(screen.getByTestId(tid.botErrorCardCopy).getAttribute("aria-label")).toBe("Copy error details")
    expect(screen.getByTestId(tid.botErrorCardCopy).getAttribute("title")).toBeNull()

    expect(screen.getByText("AI service is busy")).toBeTruthy()
    expect(screen.queryByText("provider_overloaded")).toBeNull()
    expect(screen.getByText("Model overloaded (529): upstream provider temporarily unavailable.")).toBeTruthy()
    expect(screen.queryByText("runtime")).toBeNull()
    expect(screen.getByText("claude-sonnet-4-6")).toBeTruthy()

    const timeEl = root.querySelector("time")
    expect(timeEl?.getAttribute("dateTime")).toBe("2026-09-09T06:24:12.000Z")
    expect(timeEl?.getAttribute("title")).toBeTruthy()
    expect(timeEl?.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/)

    // Zero fixed boilerplate labels
    expect(screen.queryByText(/bot error/i)).toBeNull()
    expect(screen.queryByText(/bot runtime error/i)).toBeNull()
    expect(screen.queryByText(/view in activity/i)).toBeNull()
    expect(screen.queryByText(/inspect in bot activity/i)).toBeNull()
    expect(screen.queryByText(/copy fix prompt/i)).toBeNull()
  })

  it("omits scope chip when equal to code and omits metadata row when model is null", () => {
    const card = buildBotErrorEmbed({
      botId: "bot_beta",
      eventId: "ev_2",
      scope: "exit",
      code: "exit",
      message: "Session ended unexpectedly (exit code 137).",
      model: null,
      occurredAt: "2026-09-09T06:29:04.000Z",
    })

    render(<BotErrorCard card={card} />)

    const cardEl = screen.getByTestId(tid.botErrorCard)
    expect(cardEl.querySelectorAll('[data-slot="badge"]')).toHaveLength(0)
    expect(screen.getByText("Session ended unexpectedly (exit code 137).")).toBeTruthy()
  })

  it("navigates to /c/me/bots?audit=<botId> on card click via uiHandlers", () => {
    const card = buildBotErrorEmbed({
      botId: "bot/with space",
      eventId: "ev_3",
      scope: "spawn",
      code: "runtime_not_available",
      message: 'Runtime "codex" is not available on this machine.',
      model: null,
      occurredAt: "2026-09-09T06:30:00.000Z",
    })

    render(<BotErrorCard card={card} />)

    fireEvent.click(screen.getByTestId(tid.botErrorCardOpen))
    expect(navMocks.cancelPendingNavigation).toHaveBeenCalledTimes(1)
    expect(navMocks.navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/bots?audit=bot%2Fwith%20space")
  })

  it("copies scrubbed diagnostic fix prompt with brief check feedback without navigating", async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } })

    const card = buildBotErrorEmbed({
      botId: "bot_copy",
      eventId: "ev_copy",
      scope: "runtime",
      code: "model_not_found",
      message: "Model `claude-opus-99` does not exist.",
      model: "claude-opus-99",
      occurredAt: "2026-09-09T06:32:00.000Z",
    })

    render(<BotErrorCard card={card} />)

    const copyBtn = screen.getByTestId(tid.botErrorCardCopy)
    expect(copyBtn.getAttribute("data-copied")).toBeNull()

    await act(async () => {
      fireEvent.click(copyBtn)
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledExactlyOnceWith(formatBotErrorFixPrompt(card))
    expect(navMocks.navigatePath).not.toHaveBeenCalled()
    expect(copyBtn.getAttribute("data-copied")).toBe("true")

    act(() => {
      vi.advanceTimersByTime(1900)
    })
    expect(copyBtn.getAttribute("data-copied")).toBeNull()
  })

  it("renders non-interactive container without action buttons in readOnly mode", () => {
    const card = buildBotErrorEmbed({
      botId: "bot_ro",
      eventId: "ev_4",
      scope: "runtime",
      code: "rate_limited",
      message: "Too many requests.",
      model: null,
      occurredAt: "2026-09-09T06:31:00.000Z",
    })

    render(<BotErrorCard card={card} readOnly />)

    const el = screen.getByTestId(tid.botErrorCard)
    expect(el.tagName).toBe("DIV")
    expect(el.getAttribute("role")).toBe("group")
    expect(el.querySelectorAll("button")).toHaveLength(0)
    expect(screen.queryByTestId(tid.botErrorCardCopy)).toBeNull()
    expect(screen.queryByTestId(tid.botErrorCardOpen)).toBeNull()
    fireEvent.click(el)
    expect(navMocks.navigatePath).not.toHaveBeenCalled()
  })

  it("renders inside Message and suppresses raw fallback text", () => {
    const client = new QueryClient()
    const card = buildBotErrorEmbed({
      botId: "bot_dm",
      eventId: "ev_5",
      scope: "runtime",
      code: "model_not_found",
      message: "The model `claude-opus-99` does not exist.",
      model: "claude-opus-99",
      occurredAt: "2026-09-09T06:35:00.000Z",
    })
    const fallback = formatBotErrorFallbackContent(card)

    render(
      <CommunityTestProvider client={client}>
        <Message
          m={{
            id: "msg_err_1",
            type: "chat",
            grouped: false,
            authorId: "bot_dm",
            authorName: "HelperBot",
            createdAt: "2026-09-09T06:35:00.000Z",
            content: fallback,
            botError: card,
          }}
        />
      </CommunityTestProvider>,
    )

    expect(screen.getByTestId(tid.botErrorCard)).toBeTruthy()
    expect(screen.queryByText(fallback)).toBeNull()
    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()
    act(() => {
      fireEvent.click(screen.getByTestId(tid.botErrorCardOpen))
    })
    expect(navMocks.navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/bots?audit=bot_dm")
  })

  it("renders Edit bot only for owners (canEdit), stops propagation, and navigates to /c/me/bots?edit=<botId>", () => {
    const card = buildBotErrorEmbed({
      botId: "bot/with space",
      eventId: "ev_edit",
      scope: "runtime",
      code: "model_not_found",
      message: "Model does not exist.",
      model: "claude-opus-99",
      occurredAt: "2026-09-09T06:35:00.000Z",
    })
    const parentClick = vi.fn()
    const view = render(
      <div onClick={parentClick}>
        <BotErrorCard card={card} />
      </div>,
    )

    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()

    view.rerender(
      <div onClick={parentClick}>
        <BotErrorCard card={card} canEdit />
      </div>,
    )
    const root = screen.getByTestId(tid.botErrorCard)
    expect(root.querySelector("button button")).toBeNull()
    const editBtn = screen.getByTestId(tid.botErrorCardEdit)
    const copyBtn = screen.getByTestId(tid.botErrorCardCopy)
    expect(editBtn.getAttribute("aria-label")).toBe("Edit bot")
    expect(editBtn.getAttribute("title")).toBeNull()
    const group = editBtn.closest('[data-slot="button-group"]')
    expect(group).not.toBeNull()
    expect(group?.contains(copyBtn)).toBe(true)

    fireEvent.click(editBtn)
    expect(parentClick).not.toHaveBeenCalled()
    expect(navMocks.cancelPendingNavigation).toHaveBeenCalledTimes(1)
    expect(navMocks.navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/bots?edit=bot%2Fwith%20space")

    const onEditBot = vi.fn()
    view.rerender(
      <div onClick={parentClick}>
        <BotErrorCard card={card} canEdit onEditBot={onEditBot} />
      </div>,
    )
    fireEvent.click(screen.getByTestId(tid.botErrorCardEdit))
    expect(onEditBot).toHaveBeenCalledExactlyOnceWith("/c/me/bots?edit=bot%2Fwith%20space")
    expect(parentClick).not.toHaveBeenCalled()

    view.rerender(
      <div onClick={parentClick}>
        <BotErrorCard card={card} canEdit readOnly />
      </div>,
    )
    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()
  })

  it("gates Edit bot in Message strictly to owned bots with matching botId and fails closed on Hide My Bots", () => {
    const client = new QueryClient()
    const card = buildBotErrorEmbed({
      botId: "bot_dm",
      eventId: "ev_owner",
      scope: "runtime",
      code: "model_not_found",
      message: "Model missing.",
      model: "claude-opus-99",
      occurredAt: "2026-09-09T06:35:00.000Z",
    })
    const makeMsg = (botId = "bot_dm") => ({
      id: "msg_err_owner",
      type: "chat" as const,
      grouped: false,
      authorId: "bot_dm",
      authorName: "HelperBot",
      createdAt: "2026-09-09T06:35:00.000Z",
      content: formatBotErrorFallbackContent(card),
      botError: { ...card, botId },
    })

    // Owner viewing own bot (including hidden own bot carrying ownedByViewer: true)
    navMocks.profiles.set("bot_dm", {
      userId: "bot_dm",
      name: "HelperBot",
      discriminator: "0001",
      avatar: "H",
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "viewer",
      ownedByViewer: true,
    })
    const view = render(
      <CommunityTestProvider client={client}>
        <Message m={makeMsg()} viewerUserId="viewer" />
      </CommunityTestProvider>,
    )
    expect(screen.getByTestId(tid.botErrorCardEdit)).toBeTruthy()

    // Spoofed embed botId !== authorId -> fail closed
    view.rerender(
      <CommunityTestProvider client={client}>
        <Message m={makeMsg("bot_other")} viewerUserId="viewer" />
      </CommunityTestProvider>,
    )
    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()

    // Non-owner viewing another user's bot -> fail closed
    navMocks.profiles.set("bot_dm", {
      userId: "bot_dm",
      name: "HelperBot",
      discriminator: "0001",
      avatar: "H",
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "someone_else",
    })
    view.rerender(
      <CommunityTestProvider client={client}>
        <Message m={makeMsg()} viewerUserId="viewer" />
      </CommunityTestProvider>,
    )
    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()

    // Hide My Bots: server sanitizes hidden bot to human profile -> fail closed
    navMocks.profiles.set("bot_dm", {
      userId: "bot_dm",
      name: "HelperBot",
      discriminator: "0001",
      avatar: "H",
      avatarVersion: 0,
      kind: "human",
    })
    view.rerender(
      <CommunityTestProvider client={client}>
        <Message m={makeMsg()} viewerUserId="viewer" />
      </CommunityTestProvider>,
    )
    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()

    // readOnly suppresses Edit even for owner
    navMocks.profiles.set("bot_dm", {
      userId: "bot_dm",
      name: "HelperBot",
      discriminator: "0001",
      avatar: "H",
      avatarVersion: 0,
      kind: "bot",
      ownerUserId: "viewer",
      ownedByViewer: true,
    })
    view.rerender(
      <CommunityTestProvider client={client}>
        <Message m={makeMsg()} viewerUserId="viewer" readOnly />
      </CommunityTestProvider>,
    )
    expect(screen.queryByTestId(tid.botErrorCardEdit)).toBeNull()
  })

  it("renders stall_timeout with Response timed out title and actionable guidance", () => {
    const card = buildBotErrorEmbed({
      botId: "bot_stall",
      eventId: "ev_stall",
      scope: "runtime",
      code: "stall_timeout",
      message: "No response before timeout. Check your AI agent sign-in or network connection, then try again.",
      model: "claude-sonnet-4-6",
      occurredAt: "2026-12-27T04:00:00.000Z",
    })

    render(<BotErrorCard card={card} />)

    expect(screen.getByText("Response timed out")).toBeTruthy()
    expect(screen.getByText("No response before timeout. Check your AI agent sign-in or network connection, then try again.")).toBeTruthy()
    expect(screen.getByText("claude-sonnet-4-6")).toBeTruthy()
  })

  it("formats known, vendor-prefixed, fallback, and blank error codes into human titles", () => {
    expect(formatBotErrorTitle("stall_timeout")).toBe("Response timed out")
    expect(formatBotErrorTitle("agy.prompt_failed")).toBe("Couldn't send message to AI")
    expect(formatBotErrorTitle("codex.usage_limit_exceeded")).toBe("Usage limit exceeded")
    expect(formatBotErrorTitle("custom.network_flap-retry")).toBe("Network flap retry")
    expect(formatBotErrorTitle("___")).toBe("Request failed")
    expect(formatBotErrorTitle("   ")).toBe("Request failed")
  })
})

describe("BotErrorFoldRow", () => {
  it("renders singular and plural labels, optional date range, and toggles expanded state", () => {
    const onToggle = vi.fn()
    const view = render(
      <BotErrorFoldRow count={1} expanded={false} onToggle={onToggle} />,
    )
    const button = screen.getByTestId(tid.botErrorFold)
    expect(button.getAttribute("aria-expanded")).toBe("false")
    expect(button.textContent).toContain("1 earlier error")
    fireEvent.click(button)
    expect(onToggle).toHaveBeenCalledTimes(1)

    view.rerender(
      <BotErrorFoldRow
        count={5}
        expanded={false}
        dateRangeLabel="Dec 2 – Yesterday"
        avatarSize={32}
        onToggle={onToggle}
      />,
    )
    expect(button.textContent).toContain("5 earlier errors")
    expect(button.textContent).toContain("Dec 2 – Yesterday")

    view.rerender(
      <BotErrorFoldRow
        count={5}
        expanded={true}
        dateRangeLabel="Dec 2 – Yesterday"
        avatarSize={48}
        onToggle={onToggle}
      />,
    )
    expect(button.getAttribute("aria-expanded")).toBe("true")
    expect(button.textContent).toContain("Hide 5 earlier errors")
    expect(button.textContent).not.toContain("Dec 2 – Yesterday")

    view.rerender(
      <BotErrorFoldRow
        count={4}
        expanded={false}
        collapseAll
        onToggle={onToggle}
      />,
    )
    expect(button.textContent).toContain("4 errors")
    expect(button.textContent).not.toContain("earlier")

    view.rerender(
      <BotErrorFoldRow
        count={4}
        expanded={true}
        collapseAll
        onToggle={onToggle}
      />,
    )
    expect(button.textContent).toContain("Hide 4 errors")
    expect(button.textContent).not.toContain("earlier")

    view.rerender(<BotErrorFoldRow count={1} expanded={true} collapseAll onToggle={onToggle} />)
    expect(button.textContent).toContain("Hide 1 error")

    view.rerender(<BotErrorFoldRow count={1} expanded={true} onToggle={onToggle} />)
    expect(button.textContent).toContain("Hide 1 earlier error")

    view.rerender(<BotErrorFoldRow count={1} expanded={false} collapseAll onToggle={onToggle} />)
    expect(button.textContent).toContain("1 error")
  })

  it("localizes dotted, fallback, and blank BotErrorCard titles and fold labels across locales", () => {
    try {
      setLocale("zh-CN", { reload: false })
      const dotted = buildBotErrorEmbed({
        botId: "bot_loc",
        eventId: "ev_loc_1",
        scope: "runtime",
        code: "provider.rate_limited",
        message: "Slow down",
        occurredAt: "2026-12-27T04:00:00.000Z",
      })
      const view = render(<BotErrorCard card={dotted} />)
      expect(screen.getByText(m.community_messages_bot_error_title_rate_limited())).toBeTruthy()

      const custom = buildBotErrorEmbed({
        botId: "bot_loc",
        eventId: "ev_loc_2",
        scope: "runtime",
        code: "custom.network_flap-retry",
        message: "Flap",
        occurredAt: "2026-12-27T04:00:00.000Z",
      })
      view.rerender(<BotErrorCard card={custom} />)
      expect(screen.getByText("Network flap retry")).toBeTruthy()

      const blank = buildBotErrorEmbed({
        botId: "bot_loc",
        eventId: "ev_loc_3",
        scope: "runtime",
        code: "___",
        message: "Unknown failure",
        occurredAt: "2026-12-27T04:00:00.000Z",
      })
      view.rerender(<BotErrorCard card={blank} />)
      expect(screen.getByText(m.community_messages_bot_error_title_request_failed())).toBeTruthy()
      view.unmount()

      const fold = render(<BotErrorFoldRow count={1} expanded={false} collapseAll onToggle={vi.fn()} />)
      expect(fold.getByTestId(tid.botErrorFold).textContent).toContain(m.community_messages_bot_error_fold_show_one())
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
