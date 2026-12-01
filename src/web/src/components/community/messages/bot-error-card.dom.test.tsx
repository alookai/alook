import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildBotErrorEmbed, formatBotErrorFallbackContent, formatBotErrorFixPrompt } from "@alook/shared"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { tid } from "@/lib/community/testids"
import { BotErrorCard } from "./bot-error-card"
import { Message } from "./message"

const navMocks = vi.hoisted(() => ({
  cancelPendingNavigation: vi.fn(),
  navigatePath: vi.fn(),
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
    expect(screen.getByTestId(tid.botErrorCardCopy).getAttribute("aria-label")).toBe("Copy fix prompt")
    expect(screen.getByTestId(tid.botErrorCardCopy).getAttribute("title")).toBe("Copy fix prompt")

    expect(screen.getByText("provider_overloaded")).toBeTruthy()
    expect(screen.getByText("Model overloaded (529): upstream provider temporarily unavailable.")).toBeTruthy()
    expect(screen.getByText("runtime")).toBeTruthy()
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
    act(() => {
      fireEvent.click(screen.getByTestId(tid.botErrorCardOpen))
    })
    expect(navMocks.navigatePath).toHaveBeenCalledExactlyOnceWith("/c/me/bots?audit=bot_dm")
  })
})
