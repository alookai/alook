import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { act, fireEvent, installMatchMediaMock, render } from "@/test/react-dom-harness"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { DecisionCardInputSchema, buildDecisionCardEmbed, type DecisionCardEmbed } from "@alook/shared"
import { tid } from "@/lib/community/testids"
import { captureAnalyticsBeaconEvents } from "@/test/analytics-test-helpers"
import { DecisionCard } from "./decision-card"
import { Message } from "./message"
import { preloadMessageRichBlocks } from "./message-rich-blocks-lazy"

beforeAll(async () => {
  installMatchMediaMock(false)
  await preloadMessageRichBlocks()
})

function sampleCard(overrides?: Partial<DecisionCardEmbed>): DecisionCardEmbed {
  const input = DecisionCardInputSchema.parse({
    summary: "Pick rollout details",
    questions: [
      {
        id: "timing",
        header: "Timing",
        question: "When should we ship?",
        options: [
          { id: "today", label: "Today", description: "Ship now", recommended: true },
          { id: "next", label: "Next week" },
        ],
      },
      {
        id: "targets",
        header: "Targets",
        question: "Which surfaces first?",
        multiSelect: true,
        options: [
          { id: "web", label: "Web" },
          { id: "desktop", label: "Desktop" },
        ],
      },
    ],
  })
  return {
    ...buildDecisionCardEmbed(input, [{ userId: "u_gus", handle: "gus#1813" }]),
    ...overrides,
  }
}

describe("DecisionCard", () => {
  it("uses tabs for multi-question cards, auto-advances on single-select, gates submit until all answered, preserves drafts, and keeps stable retry nonce", async () => {
    const onSubmit = vi
      .fn<
        (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
      >()
      .mockRejectedValueOnce(new Error("Network offline"))
      .mockResolvedValueOnce({ replyToId: null })
      .mockResolvedValueOnce({ replyToId: "m_q1" })

    const view = render(
      <DecisionCard
        card={sampleCard()}
        messageId="m_q1"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={onSubmit}
      />,
    )

    // Multi-question shows Tabs and hides submit until all questions are answered.
    expect(view.getByTestId(tid.decisionCardTab("timing"))).toHaveTextContent("Timing")
    expect(view.getByTestId(tid.decisionCardTab("targets"))).toHaveTextContent("Targets")
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()
    expect(view.queryByTestId(tid.decisionCardOption("targets", "web"))).toBeNull()

    // Selecting single-select option auto-advances to the next unanswered tab (Targets).
    fireEvent.click(view.getByTestId(tid.decisionCardOption("timing", "today")))
    expect(view.getByTestId(tid.decisionCardOption("targets", "web"))).toBeVisible()
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()

    // Multi-select checkboxes do NOT auto-advance; selecting Web satisfies Targets so submit appears.
    fireEvent.click(view.getByTestId(tid.decisionCardOption("targets", "web")))
    expect(view.getByTestId(tid.decisionCardSubmit)).toBeVisible()

    // Toggling Other with empty text hides submit until text is entered.
    fireEvent.click(view.getByTestId(tid.decisionCardOtherToggle("targets")))
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()
    fireEvent.change(view.getByTestId(tid.decisionCardOtherInput("targets")), {
      target: { value: "Mobile" },
    })
    expect(view.getByTestId(tid.decisionCardSubmit)).toBeVisible()

    // Switching back to Timing and returning to Targets preserves both drafts.
    fireEvent.click(view.getByTestId(tid.decisionCardTab("timing")))
    expect(view.getByTestId(tid.decisionCardOption("timing", "today"))).toHaveAttribute("data-selected", "true")
    fireEvent.click(view.getByTestId(tid.decisionCardTab("targets")))
    expect(view.getByTestId(tid.decisionCardOtherInput("targets"))).toHaveValue("Mobile")

    // First submit fails (network) -> keeps error and preserves nonce for retry.
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(view.getByRole("alert")).toHaveTextContent("Network offline")
    expect(onSubmit).toHaveBeenCalledTimes(1)
    const firstNonce = onSubmit.mock.calls[0]![2]
    expect(onSubmit.mock.calls[0]![1]).toContain("1. Timing: Today")
    expect(onSubmit.mock.calls[0]![1]).toContain("2. Targets: Web, Mobile")

    // Second submit returns dropped replyToId -> reuses nonce, does NOT show "Answer sent".
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(onSubmit.mock.calls[1]![2]).toBe(firstNonce)
    expect(view.queryByRole("status")).toBeNull()
    expect(view.getByRole("alert")).toHaveTextContent("Could not link your answer")

    // Third submit succeeds with matching replyToId -> shows "Answer sent".
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(onSubmit).toHaveBeenCalledTimes(3)
    expect(view.getByRole("status")).toHaveTextContent("Answer sent")

    view.unmount()
  })

  it("shows Next for multi-select and Other when another unanswered tab remains, and falls back to Q1/Q2 tab labels", () => {
    const input = DecisionCardInputSchema.parse({
      summary: "Pick platforms and timing",
      questions: [
        {
          id: "first",
          question: "Pick platforms",
          multiSelect: true,
          options: [
            { id: "web", label: "Web" },
            { id: "ios", label: "iOS" },
          ],
        },
        {
          id: "second",
          question: "When?",
          options: [
            { id: "now", label: "Now" },
            { id: "later", label: "Later" },
          ],
        },
      ],
    })
    const card = buildDecisionCardEmbed(input, [{ userId: "u_gus", handle: "gus#1813" }])
    const view = render(
      <DecisionCard
        card={card}
        messageId="m_q2"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={vi.fn(async () => ({ replyToId: "m_q2" }))}
      />,
    )

    expect(view.getByTestId(tid.decisionCardTab("first"))).toHaveTextContent("Q1")
    expect(view.getByTestId(tid.decisionCardTab("second"))).toHaveTextContent("Q2")
    expect(view.queryByTestId(tid.decisionCardNext)).toBeNull()

    fireEvent.click(view.getByTestId(tid.decisionCardOption("first", "web")))
    expect(view.getByTestId(tid.decisionCardNext)).toBeVisible()
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()

    // IME composing Enter inside Other must NOT jump tabs; committed Enter advances.
    fireEvent.click(view.getByTestId(tid.decisionCardOtherToggle("first")))
    const otherInput = view.getByTestId(tid.decisionCardOtherInput("first"))
    expect(otherInput).toHaveAttribute("enterkeyhint", "next")
    fireEvent.change(otherInput, { target: { value: "桌面" } })
    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: true })
    expect(view.queryByTestId(tid.decisionCardOption("second", "now"))).toBeNull()
    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: false })
    expect(view.getByTestId(tid.decisionCardOption("second", "now"))).toBeVisible()

    fireEvent.click(view.getByTestId(tid.decisionCardOption("second", "now")))
    expect(view.getByTestId(tid.decisionCardSubmit)).toBeVisible()
    view.unmount()
  })

  it("renders single-question cards without tabs, gates Send answer until selected, and auto-submits on Enter in Other", async () => {
    let resolveSubmit: ((value: { replyToId: string | null }) => void) | undefined
    const onSubmit = vi.fn<
      (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
    >(() => new Promise((resolve) => { resolveSubmit = resolve }))
    const input = DecisionCardInputSchema.parse({
      summary: "Confirm release today",
      questions: [
        {
          id: "only",
          question: "PR #1421 passed all checks. Should we ship the release to production today?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
    })
    const card = buildDecisionCardEmbed(input, [{ userId: "u_gus", handle: "gus#1813" }])
    const view = render(
      <DecisionCard
        card={card}
        messageId="m_single"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={onSubmit}
      />,
    )

    expect(view.queryByTestId(tid.decisionCardTab("only"))).toBeNull()
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()

    fireEvent.click(view.getByTestId(tid.decisionCardOption("only", "yes")))
    expect(view.getByTestId(tid.decisionCardSubmit)).toHaveTextContent("Send answer")

    fireEvent.click(view.getByTestId(tid.decisionCardOtherToggle("only")))
    const otherInput = view.getByTestId(tid.decisionCardOtherInput("only"))
    expect(otherInput).toHaveAttribute("enterkeyhint", "send")

    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: false })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(otherInput, { target: { value: "   " } })
    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: false })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(otherInput, { target: { value: "Ship tomorrow" } })
    fireEvent.keyDown(otherInput, { key: "a", isComposing: false })
    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: true })
    fireEvent.keyDown(otherInput, { key: "Enter", shiftKey: true })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: false })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(otherInput, { key: "Enter", isComposing: false })
    expect(onSubmit).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSubmit?.({ replyToId: "m_single" })
    })
    expect(onSubmit).toHaveBeenCalledWith(
      "m_single",
      "Confirm release today: Ship tomorrow",
      expect.any(String),
    )
    expect(view.getByRole("status")).toHaveTextContent("Answer sent")
    view.unmount()
  })

  it("auto-submits multi-question cards on Enter in Other once all questions are answered", async () => {
    const onSubmit = vi.fn<
      (messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
    >(async () => ({ replyToId: "m_multi_enter" }))
    const view = render(
      <DecisionCard
        card={sampleCard()}
        messageId="m_multi_enter"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={onSubmit}
      />,
    )

    fireEvent.click(view.getByTestId(tid.decisionCardOption("timing", "today")))
    fireEvent.click(view.getByTestId(tid.decisionCardOption("targets", "web")))
    fireEvent.click(view.getByTestId(tid.decisionCardOtherToggle("targets")))
    const otherInput = view.getByTestId(tid.decisionCardOtherInput("targets"))
    expect(otherInput).toHaveAttribute("enterkeyhint", "send")
    fireEvent.change(otherInput, { target: { value: "iOS" } })

    await act(async () => {
      fireEvent.keyDown(otherInput, { key: "Enter", isComposing: false })
    })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      "m_multi_enter",
      "1. Timing: Today\n2. Targets: Web, iOS",
      expect.any(String),
    )
    view.unmount()
  })

  it("merges hydrated and live responders, deduplicating per user and ignoring question author", () => {
    const view = render(
      <DecisionCard
        card={sampleCard({
          assignees: [
            { userId: "u_gus", handle: "gus#1813" },
            { userId: "u_alice", handle: "alice#0001" },
          ],
          respondedUserIds: ["u_gus", "bot_evan"],
        })}
        messageId="m_q1"
        authorId="bot_evan"
        viewerUserId="u_gus"
        liveRespondedUserIds={["u_gus", "u_alice", "bot_evan"]}
        onSubmit={vi.fn(async () => ({ replyToId: "m_q1" }))}
      />,
    )

    expect(view.getByTestId(tid.decisionCardResponders)).toHaveTextContent("2/2 responded")
    view.unmount()
  })

  it("collapses by default for unassigned viewers and reveals read-only notice when expanded", () => {
    const view = render(
      <DecisionCard
        card={sampleCard()}
        messageId="m_q1"
        authorId="bot_evan"
        viewerUserId="u_other"
        onSubmit={vi.fn(async () => ({ replyToId: "m_q1" }))}
      />,
    )
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    expect(view.queryByTestId(tid.decisionCardOption("timing", "today"))).toBeNull()
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()
    expect(view.getByTestId(tid.decisionCardToggle)).toHaveAttribute("aria-expanded", "false")
    expect(view.getByTestId(tid.decisionCardResponders)).toHaveTextContent("0/1 responded")

    fireEvent.click(view.getByTestId(tid.decisionCardToggle))
    expect(view.getByTestId(tid.decisionCard)).not.toHaveAttribute("data-collapsed")
    expect(view.getByTestId(tid.decisionCardToggle)).toHaveAttribute("aria-expanded", "true")
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()
    expect(view.getByTestId(tid.decisionCardReadonlyNotice)).toHaveTextContent("Waiting for @gus to answer")
    const optionControl = view.getByTestId(tid.decisionCardOption("timing", "today")).querySelector('[role="radio"]')
    expect(optionControl).toHaveAttribute("aria-disabled", "true")

    fireEvent.click(view.getByTestId(tid.decisionCardToggle))
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    view.unmount()
  })

  it("collapses by default when viewer already answered or dismissed, and stays expandable", () => {
    const answered = render(
      <DecisionCard
        card={sampleCard({ respondedUserIds: ["u_gus"] })}
        messageId="m_q_ans"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={vi.fn(async () => ({ replyToId: "m_q_ans" }))}
      />,
    )
    expect(answered.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    expect(answered.getByTestId(tid.decisionCardToggle)).toHaveTextContent("Answered")
    expect(answered.queryByTestId(tid.decisionCardOption("timing", "today"))).toBeNull()
    fireEvent.click(answered.getByTestId(tid.decisionCardToggle))
    expect(answered.getByTestId(tid.decisionCardOption("timing", "today"))).toBeVisible()
    answered.unmount()

    const dismissed = render(
      <DecisionCard
        card={sampleCard({ viewerDismissed: true })}
        messageId="m_q_dis"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={vi.fn(async () => ({ replyToId: "m_q_dis" }))}
      />,
    )
    expect(dismissed.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    expect(dismissed.getByTestId(tid.decisionCardToggle)).toHaveTextContent("Dismissed")
    expect(dismissed.queryByTestId(tid.decisionCardOption("timing", "today"))).toBeNull()
    fireEvent.click(dismissed.getByTestId(tid.decisionCardToggle))
    expect(dismissed.getByTestId(tid.decisionCardOption("timing", "today"))).toBeVisible()
    dismissed.unmount()
  })

  it("auto-collapses an active card when live responder or dismissal arrives", () => {
    const onSubmit = vi.fn(async () => ({ replyToId: "m_q_live" }))
    const view = render(
      <DecisionCard
        card={sampleCard()}
        messageId="m_q_live"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={onSubmit}
      />,
    )
    expect(view.getByTestId(tid.decisionCard)).not.toHaveAttribute("data-collapsed")
    expect(view.queryByTestId(tid.decisionCardToggle)).toBeNull()

    view.rerender(
      <DecisionCard
        card={sampleCard()}
        messageId="m_q_live"
        authorId="bot_evan"
        viewerUserId="u_gus"
        liveRespondedUserIds={["u_gus"]}
        onSubmit={onSubmit}
      />,
    )
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    expect(view.getByTestId(tid.decisionCardToggle)).toHaveTextContent("Answered")
    view.unmount()
  })

  it("clears manual expand override on submit, restores it on failure, omits Answer sent for queued sends, and re-expands if a queued reply later fails", async () => {
    const singleCard = { ...sampleCard({ viewerDismissed: true }), questions: sampleCard().questions.slice(0, 1) }
    const onSubmit = vi
      .fn<(messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>>()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ replyToId: "m_q_reopen", queued: true })

    const view = render(
      <DecisionCard
        card={singleCard}
        messageId="m_q_reopen"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={onSubmit}
      />,
    )

    // Dismissed card starts collapsed; user manually expands it.
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    fireEvent.click(view.getByTestId(tid.decisionCardToggle))
    expect(view.getByTestId(tid.decisionCard)).not.toHaveAttribute("data-collapsed")

    // Select an option and submit -> first attempt fails -> stays expanded with inline error.
    fireEvent.click(view.getByTestId(tid.decisionCardOption("timing", "today")))
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(view.getByTestId(tid.decisionCard)).not.toHaveAttribute("data-collapsed")
    expect(view.getByRole("alert")).toHaveTextContent("Offline")

    // Retry succeeds as a queued optimistic send -> clears manual expand override and collapses without claiming "Answer sent".
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    fireEvent.click(view.getByTestId(tid.decisionCardToggle))
    expect(view.queryByRole("status")).toBeNull()

    // For an unanswered active card, queued submit collapses once live responder arrives and re-expands if the queued reply fails (dropped from liveRespondedUserIds).
    const activeCard = { ...sampleCard(), questions: sampleCard().questions.slice(0, 1) }
    const activeSubmit = vi.fn(async () => ({ replyToId: "m_q_active", queued: true }))
    view.rerender(
      <DecisionCard
        card={activeCard}
        messageId="m_q_active"
        authorId="bot_evan"
        viewerUserId="u_gus"
        liveRespondedUserIds={[]}
        onSubmit={activeSubmit}
      />,
    )
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(view.queryByRole("status")).toBeNull()
    view.rerender(
      <DecisionCard
        card={activeCard}
        messageId="m_q_active"
        authorId="bot_evan"
        viewerUserId="u_gus"
        liveRespondedUserIds={["u_gus"]}
        onSubmit={activeSubmit}
      />,
    )
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-collapsed", "true")
    view.rerender(
      <DecisionCard
        card={activeCard}
        messageId="m_q_active"
        authorId="bot_evan"
        viewerUserId="u_gus"
        liveRespondedUserIds={[]}
        onSubmit={activeSubmit}
      />,
    )
    expect(view.getByTestId(tid.decisionCard)).not.toHaveAttribute("data-collapsed")
    expect(view.getByTestId(tid.decisionCardOption("timing", "today"))).toHaveAttribute("data-selected", "true")
    view.unmount()
  })

  it("renders DecisionCard inside Message and suppresses plain summary body", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const card = sampleCard()
    const view = render(
      <QueryClientProvider client={client}>
        <Message
          m={{ id: "m_q1", type: "chat", grouped: false, content: "PLAIN_FALLBACK_SUMMARY", decisionCard: card }}
          viewerUserId="u_gus"
          onSubmitDecisionCard={vi.fn(async () => ({ replyToId: "m_q1" }))}
          onOpenThread={() => undefined}
        />
      </QueryClientProvider>,
    )
    expect(view.getByTestId(tid.decisionCard)).toBeVisible()
    expect(view.getByTestId(tid.decisionCard)).toHaveAttribute("data-surface", "sticker")
    expect(view.queryByText("PLAIN_FALLBACK_SUMMARY")).toBeNull()
    view.unmount()
  })

  it("keeps DecisionCard choices and profiles read-only in a Message even when callbacks are supplied", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const card = sampleCard()
    const message = {
      id: "m_inbox_decision",
      type: "chat" as const,
      grouped: false,
      decisionCard: { ...card, questions: card.questions.slice(0, 1) },
    }
    const onOpenProfile = vi.fn()
    const onSubmitDecisionCard = vi.fn(async () => ({ replyToId: message.id }))
    const row = (readOnly: boolean) => (
      <QueryClientProvider client={client}>
        <Message
          m={message}
          readOnly={readOnly}
          viewerUserId="u_gus"
          onOpenProfile={onOpenProfile}
          onSubmitDecisionCard={onSubmitDecisionCard}
        />
      </QueryClientProvider>
    )
    const view = render(row(true))

    expect(view.getByTestId(tid.decisionCard)).toBeVisible()
    const choice = () => view.getByTestId(tid.decisionCardOption("timing", "today"))
    expect(choice().querySelector('[role="radio"]')).toHaveAttribute("aria-disabled", "true")
    const assignee = () => view.getByText("@gus", { exact: true })
    expect(assignee().closest("button")).toBeNull()
    fireEvent.click(assignee())
    fireEvent.click(choice())
    expect(view.queryByTestId(tid.decisionCardSubmit)).toBeNull()
    expect(onOpenProfile).not.toHaveBeenCalled()
    expect(onSubmitDecisionCard).not.toHaveBeenCalled()

    view.rerender(row(false))
    expect(assignee().closest("button")).not.toBeNull()
    fireEvent.click(assignee())
    expect(onOpenProfile).toHaveBeenCalledExactlyOnceWith("gus", expect.anything(), "1813", "u_gus")
    fireEvent.click(choice())
    await act(async () => {
      fireEvent.click(view.getByTestId(tid.decisionCardSubmit))
    })
    expect(onSubmitDecisionCard).toHaveBeenCalledExactlyOnceWith(
      message.id,
      "Pick rollout details: Today",
      expect.any(String),
    )
    view.unmount()
  })

  it("renders the sliding TabsIndicator before TabsTrigger buttons with explicit stacking order and safe 2D translate in Technostalgia CSS", () => {
    const view = render(
      <DecisionCard
        embedded
        card={sampleCard()}
        messageId="m_tabs_layer"
        authorId="bot_evan"
        viewerUserId="u_gus"
        onSubmit={async () => ({ replyToId: "m_tabs_layer" })}
      />,
    )

    const tabsList = view.container.querySelector<HTMLElement>('[data-slot="tabs-list"]')!
    expect(tabsList).not.toBeNull()
    expect(tabsList).toHaveClass("overflow-visible", "w-max", "max-w-none", "flex-nowrap")
    expect(tabsList).not.toHaveClass("scrollbar-none")
    const tabsScroll = tabsList.parentElement!
    expect(tabsScroll).toHaveAttribute("data-slot", "tabs-list-scroll")
    expect(tabsScroll).toHaveClass(
      "max-w-full",
      "overflow-x-auto",
      "overscroll-x-contain",
      "scroll-fade-x",
      "scroll-fade-4",
      "scrollbar-none",
      "py-2",
      "-my-2",
    )
    const directSlots = Array.from(tabsList.children).map((child) => child.getAttribute("data-slot"))
    expect(directSlots).toEqual(["tabs-indicator", "tabs-trigger", "tabs-trigger"])

    const indicator = tabsList.querySelector<HTMLElement>('[data-slot="tabs-indicator"]')!
    expect(indicator.className).toContain("pointer-events-none")
    expect(indicator.className).toContain("z-0")

    const timingTab = view.getByTestId(tid.decisionCardTab("timing"))
    const targetsTab = view.getByTestId(tid.decisionCardTab("targets"))
    for (const tab of [timingTab, targetsTab]) {
      expect(tab.className).toContain("relative")
      expect(tab.className).toContain("z-1")
    }

    // Switching tabs preserves indicator-before-trigger DOM order and trigger stacking classes
    fireEvent.click(targetsTab)
    expect(Array.from(tabsList.children).map((child) => child.getAttribute("data-slot"))).toEqual([
      "tabs-indicator",
      "tabs-trigger",
      "tabs-trigger",
    ])
    expect(targetsTab).toHaveAttribute("data-active")

    const technostalgiaCss = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../brand/technostalgia.css"),
      "utf8",
    )
    const indicatorBlock = technostalgiaCss.match(/\.alook-tn \[data-slot="tabs-indicator"\]\s*\{([^}]*)\}/)?.[1] ?? ""
    expect(indicatorBlock).toMatch(/position:\s*absolute/)
    expect(indicatorBlock).toMatch(/z-index:\s*0/)
    expect(indicatorBlock).toMatch(/transform:\s*translate\(var\(--active-tab-left\),\s*var\(--active-tab-top\)\)/)
    expect(indicatorBlock).not.toMatch(/translate3d\(/)

    const triggerStackBlock = technostalgiaCss.match(/\.alook-tn \[data-slot="tabs-trigger"\]\s*\{([^}]*z-index:\s*1[^}]*)\}/)?.[1] ?? ""
    expect(triggerStackBlock).toMatch(/position:\s*relative/)
    expect(triggerStackBlock).toMatch(/z-index:\s*1/)

    const activeTriggerBlock = technostalgiaCss.match(
      /\.alook-tn \[data-slot="tabs-trigger"\]\[data-active\]\s*\{([^}]*color:[^}]*)\}/,
    )?.[1] ?? ""
    expect(activeTriggerBlock).toMatch(/color:\s*var\(--tn-tabs-active-color\)/)
    expect(activeTriggerBlock).toMatch(/text-shadow:\s*var\(--tn-tabs-active-text-shadow\)/)

    view.unmount()
  })

  it("emits decision_card.respond and feature.use for channel cards, skips false ok when queued, flags reply_mismatch, honors opt-out, and skips embedded cards", async () => {
    const analytics = captureAnalyticsBeaconEvents()
    const singleCard = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "Approve?",
        questions: [{ id: "q1", question: "Ship?", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }],
      }),
      [{ userId: "u_gus", handle: "gus#1813" }],
    )

    try {
      const onSubmit = vi
        .fn<(messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null; queued?: boolean }>>()
        .mockResolvedValueOnce({ replyToId: "m_dc_1" })
        .mockResolvedValueOnce({ replyToId: "m_dc_1", queued: true })
        .mockResolvedValueOnce({ replyToId: null })
        .mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }))
        .mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
        .mockResolvedValueOnce({ replyToId: "m_dc_1" })

      const view = render(
        <DecisionCard card={singleCard} messageId="m_dc_1" authorId="bot_1" viewerUserId="u_gus" onSubmit={onSubmit} />,
      )
      fireEvent.click(view.getByTestId(tid.decisionCardOption("q1", "yes")))

      // 1. Direct confirmed submit -> decision_card.respond (ok) + feature.use (channel)
      await act(async () => { fireEvent.click(view.getByTestId(tid.decisionCardSubmit)) })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.target, e.outcome])).toEqual([
        ["operation", "decision_card.respond", "channel", "", "ok"],
        ["feature", "feature.use", "channel", "decision_card", ""],
      ])

      // 2. Optimistic queued submit (queued: true) -> feature.use only, NO false 0ms decision_card.respond ok
      await act(async () => { fireEvent.click(view.getByTestId(tid.decisionCardSubmit)) })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.target, e.outcome])).toEqual([
        ["feature", "feature.use", "channel", "decision_card", ""],
      ])

      // 3. Mismatched replyToId -> operation error (reply_mismatch), NO feature.use
      await act(async () => { fireEvent.click(view.getByTestId(tid.decisionCardSubmit)) })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "channel", "error", "reply_mismatch"],
      ])

      // 4. Real error -> operation error + sanitized http_500
      await act(async () => { fireEvent.click(view.getByTestId(tid.decisionCardSubmit)) })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "channel", "error", "http_500"],
      ])

      // 5. AbortError -> operation cancelled + aborted
      await act(async () => { fireEvent.click(view.getByTestId(tid.decisionCardSubmit)) })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome, e.errorCode])).toEqual([
        ["operation", "decision_card.respond", "channel", "cancelled", "aborted"],
      ])

      // 6. Privacy opt-out -> operation exempt, feature.use dropped
      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      await act(async () => { fireEvent.click(view.getByTestId(tid.decisionCardSubmit)) })
      expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.outcome])).toEqual([
        ["operation", "decision_card.respond", "channel", "ok"],
      ])
      view.unmount()

      // 7. Embedded (Inbox) card delegates telemetry to useSubmitInboxDecisionCard (no double emit)
      document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
      const embeddedSubmit = vi
        .fn<(messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>>()
        .mockResolvedValueOnce({ replyToId: "m_dc_2" })
        .mockResolvedValueOnce({ replyToId: null })
        .mockRejectedValueOnce(new Error("inbox err"))
      const embeddedView = render(
        <DecisionCard embedded card={singleCard} messageId="m_dc_2" authorId="bot_1" viewerUserId="u_gus" onSubmit={embeddedSubmit} />,
      )
      fireEvent.click(embeddedView.getByTestId(tid.decisionCardOption("q1", "yes")))
      await act(async () => { fireEvent.click(embeddedView.getByTestId(tid.decisionCardSubmit)) })
      await act(async () => { fireEvent.click(embeddedView.getByTestId(tid.decisionCardSubmit)) })
      await act(async () => { fireEvent.click(embeddedView.getByTestId(tid.decisionCardSubmit)) })
      expect(await analytics.flushAndRead()).toEqual([])
      embeddedView.unmount()
    } finally {
      analytics.restore()
    }
  })

  it("renders optional footer slot below expanded decision card body", () => {
    const view = render(
      <DecisionCard
        card={sampleCard()}
        messageId="m_footer"
        authorId="bot_evan"
        viewerUserId="u_gus"
        footer={<div data-testid="dc-custom-footer">Custom footer</div>}
      />,
    )
    expect(view.getByTestId("dc-custom-footer")).toHaveTextContent("Custom footer")
    view.unmount()
  })

  it("renders open-card responder counts and multi-question badge for non-assigned viewers", () => {
    const oneResponder = render(
      <DecisionCard
        card={sampleCard({ assignees: [], respondedUserIds: ["u_alice"] })}
        messageId="m_open_1"
        authorId="bot_evan"
        viewerUserId="u_bob"
      />,
    )
    expect(oneResponder.getByTestId(tid.decisionCardResponders)).toHaveTextContent("1 person responded")
    oneResponder.unmount()

    const multiResponder = render(
      <DecisionCard
        card={sampleCard({
          assignees: [],
          respondedUserIds: ["u_alice", "u_carol"],
        })}
        messageId="m_open_2"
        authorId="bot_evan"
        viewerUserId="u_bob"
      />,
    )
    expect(multiResponder.getByTestId(tid.decisionCardResponders)).toHaveTextContent("2 people responded")
    multiResponder.unmount()

    const singleQuestion = render(
      <DecisionCard
        card={sampleCard({
          assignees: [{ userId: "u_gus", handle: "gus" }],
          questions: [sampleCard().questions[0]!],
        })}
        messageId="m_single_q"
        authorId="bot_evan"
        viewerUserId="u_bob"
      />,
    )
    expect(singleQuestion.getByTestId(tid.decisionCardToggle)).toHaveTextContent("Question")
    singleQuestion.unmount()

    const multiQuestion = render(
      <DecisionCard
        card={sampleCard({
          assignees: [{ userId: "u_gus", handle: "gus" }],
          questions: [
            sampleCard().questions[0]!,
            {
              id: "scope",
              header: "Scope",
              question: "Which scope?",
              multiSelect: false,
              allowOther: false,
              options: [
                { id: "a", label: "A" },
                { id: "b", label: "B" },
              ],
            },
          ],
        })}
        messageId="m_multi_q"
        authorId="bot_evan"
        viewerUserId="u_bob"
      />,
    )
    expect(multiQuestion.getByTestId(tid.decisionCardToggle)).toHaveTextContent("2 questions")
    multiQuestion.unmount()
  })
})
