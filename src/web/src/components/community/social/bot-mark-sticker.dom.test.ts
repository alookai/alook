import React from "react"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotCloneSummary } from "@alook/shared"
import { fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as renderDom } from "@/test/community-owner-harness"
import { BotParallelTasksList } from "./bot-parallel-tasks-list"

const mocks = vi.hoisted(() => ({
  result: {
    marks: [] as Array<any>,
    isLoading: false,
    isError: false,
    isNotFound: false,
    hasData: false,
    isFetching: false,
    refetch: vi.fn(),
  },
  parallelTasks: [] as BotCloneSummary[],
}))

vi.mock("@/hooks/community/use-bot-marks", () => ({
  useBotMarks: () => mocks.result,
}))
vi.mock("@/hooks/community/use-bot-clones", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-bot-clones")>(),
  useCanonicalBotClones: () => mocks.parallelTasks,
  useParallelTaskClockMs: () => Date.parse("2026-12-13T10:05:00.000Z"),
}))
vi.mock("../community-avatar", () => ({
  Avatar: ({ label }: { label: string }) => React.createElement("div", {
    "data-avatar-label": label,
  }),
}))
vi.mock("@/components/icons/lucide", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/icons/lucide")>(),
  Activity: "activity-icon",
  Bookmark: "bookmark-icon",
  CircleStop: "stop-icon",
  LoaderCircle: "loader-icon",
  Lock: "lock-icon",
  Pencil: "pencil-icon",
}))

import { BotMarkSticker } from "./bot-mark-sticker"

const mark = (
  id: string,
  content = `Task ${id}`,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  server: "Alook",
  serverId: "server_1",
  channel: "planning",
  channelId: "channel_1",
  note: `Progress note for ${id}`,
  markedAt: "2026-09-04T00:02:00.000Z",
  noteUpdatedAt: "2026-09-04T00:05:00.000Z",
  m: {
    id: `message_${id}`,
    authorId: "author_1",
    authorName: "Gus",
    authorAvatar: "G",
    content,
    createdAt: "2026-09-04T00:00:00.000Z",
  },
  ...overrides,
})

function render(overrides: Partial<React.ComponentProps<typeof BotMarkSticker>> = {}) {
  const props = {
    botId: "bot_1",
    active: false,
    showStop: false,
    stopPending: false,
    onStop: vi.fn(),
    ...overrides,
  }
  const renderer = renderDom(React.createElement(BotMarkSticker, props))
  return { renderer, props }
}

describe("BotMarkSticker", () => {
  beforeEach(() => {
    mocks.result = {
      marks: [],
      isLoading: false,
      isError: false,
      isNotFound: false,
      hasData: true,
      isFetching: false,
      refetch: vi.fn(),
    }
    mocks.parallelTasks = []
  })

  it("defaults to the Parallel tasks tab with a calm empty state and switches cleanly to Marks", () => {
    const { renderer } = render()
    expect(renderer.container.textContent).toContain("Bot activity")
    expect(renderer.container.textContent).not.toContain("Only you")
    expect(renderer.container.textContent).not.toContain("Local clones")
    expect(renderer.container.textContent).not.toContain("Thoughts")

    const tabs = renderer.container.querySelectorAll('[role="tab"]')
    expect(tabs).toHaveLength(2)
    const tasksTab = renderer.getByTestId("community-bot-mark-sticker-tab-tasks")
    const marksTab = renderer.getByTestId("community-bot-mark-sticker-tab-marks")
    expect(tasksTab).toHaveTextContent("Parallel tasks")
    expect(marksTab).toHaveTextContent("Marks")
    expect(tasksTab).toHaveAttribute("aria-selected", "true")
    expect(renderer.container.textContent).toContain("No parallel tasks")
    expect(renderer.container.textContent).toContain("splits work into extra chats")

    fireEvent.click(marksTab)
    expect(marksTab).toHaveAttribute("aria-selected", "true")
    expect(renderer.container.textContent).toContain("No marked messages")
  })

  it("renders active working tasks before dimmed idle tasks without Local clones wording or raw handles", () => {
    mocks.parallelTasks = [
      {
        id: "c_idle000000000001",
        purpose: "Cross-check Shipmas dark contrast tokens",
        status: "idle",
        createdAt: "2026-12-13T10:00:00.000Z",
        workingSince: null,
        model: "gpt-5.4",
      },
      {
        id: "c_work000000000002",
        purpose: "Audit Bot log switch tab layout",
        status: "working",
        createdAt: "2026-12-13T10:01:00.000Z",
        workingSince: "2026-12-13T10:02:00.000Z",
        model: "claude-opus-4-6",
      },
    ]
    const { renderer } = render({ active: true })
    const rows = renderer.container.querySelectorAll('[data-testid^="community-bot-mark-sticker-task-row-"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveAttribute("data-status", "working")
    expect(rows[0]).toHaveTextContent("Audit Bot log switch tab layout")
    expect(rows[0]!.querySelector('[title="Audit Bot log switch tab layout"]')).toHaveClass("line-clamp-2")
    expect(rows[0]).not.toHaveTextContent("Running")
    expect(rows[0]).toHaveTextContent("3m")
    const spinner = rows[0]!.querySelector('[data-slot="parallel-task-spinner"]')
    expect(spinner).not.toBeNull()
    expect(spinner).toHaveAttribute("role", "img")
    expect(spinner).toHaveAttribute("aria-label", "Working")
    expect(rows[0]!.querySelector('[data-slot="parallel-task-model-icon"]')).toHaveAttribute("data-provider", "claude")
    expect(rows[0]!.querySelector('[data-slot="parallel-task-model-label"]')).toHaveTextContent("opus-4-6")
    expect(rows[0]!.querySelector('[data-slot="parallel-task-model"]')).toHaveAttribute("title", "claude-opus-4-6")
    expect(rows[1]).toHaveAttribute("data-status", "idle")
    expect(rows[1]).toHaveTextContent("Cross-check Shipmas dark contrast tokens")
    expect(rows[1]).toHaveTextContent("Idle")
    expect(rows[1]).toHaveTextContent("5m")
    expect(rows[1]!.querySelector('[data-slot="parallel-task-idle-dot"]')).not.toBeNull()
    expect(rows[1]!.querySelector('[data-slot="parallel-task-model-icon"]')).toHaveAttribute("data-provider", "openai")
    expect(rows[1]!.querySelector('[data-slot="parallel-task-model-label"]')).toHaveTextContent("gpt-5.4")
    expect(rows[1]!.querySelector('[data-slot="parallel-task-model"]')?.className).toContain("opacity-55")
    expect(renderer.container.textContent).not.toContain("Local clones")
    expect(renderer.container.querySelector('[data-slot="bot-log-count"]')?.textContent).toBe("2 tasks")
  })

  it("renders all marks with rich source messages, mark notes, timestamps, and empty-note fallback", () => {
    mocks.result.marks = [
      mark("1", "**First** task with `code` and [Docs](https://example.com/marks) ||marked secret|| @Gus#1813", {
        note: "Working on **PR #1652** with `pnpm check`",
      }),
      mark("2", "```ts\nconst kept = true\n```", { note: null }),
      mark("3", "   ", { note: "Investigating empty message mark" }),
      mark("4", "Fourth task", { note: "Queued next" }),
    ]
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    expect(renderer.container.querySelectorAll('[data-testid^="community-bot-mark-sticker-task-row-"]')).toHaveLength(0)
    const rows = renderer.container.querySelectorAll(
      '[data-testid^="community-bot-mark-sticker-row-"]',
    )

    expect(rows).toHaveLength(4)
    expect(renderer.container.querySelector('[data-slot="bot-log-count"]')?.textContent).toBe("4 marks")
    expect(rows[1]!.querySelector("pre")).toHaveTextContent("const kept = true")
    expect(rows[2]).toHaveTextContent("Empty message")

    const authorLine = rows[0]!.querySelector("[data-message-author-line]")!
    expect(authorLine.querySelector("button")).toBeNull()
    expect(authorLine.querySelector('[title="Gus"]')).toHaveTextContent("Gus")

    const bodies = rows[0]!.querySelectorAll("[data-community-message-body]")
    expect(bodies).toHaveLength(2)
    // Primary body is the bot's note; subordinate body is the marked source message
    const noteBox = rows[0]!.querySelector('[data-slot="bot-mark-note"]')!
    expect(noteBox.querySelector("time")).toHaveAttribute("datetime", "2026-09-04T00:05:00.000Z")
    expect(bodies[0]!.querySelector('[data-streamdown="strong"]')).toHaveTextContent("PR #1652")
    expect(bodies[0]!.querySelector("code")).toHaveTextContent("pnpm check")

    expect(bodies[1]!.querySelector('[data-streamdown="strong"]')).toHaveTextContent("First")
    expect(bodies[1]!.querySelector("code")).toHaveTextContent("code")
    expect(bodies[1]!.querySelector('[title="@Gus"]')).toHaveTextContent("@Gus")
    const link = bodies[1]!.querySelector("a")!
    expect(link).toHaveAttribute("href", "https://example.com/marks")

    expect(rows[1]!.querySelector('[data-slot="bot-mark-note-empty"]')).toHaveTextContent("No note yet")
    expect(rows[1]!.querySelector('[data-slot="bot-mark-note"] time')).toBeNull()

    const sourceBox = rows[0]!.querySelector('[data-slot="bot-mark-source"]')!
    const location = sourceBox.querySelector('[title="Alook · #planning"]')!
    expect(location).not.toBeNull()
    expect(location.parentElement).toBe(authorLine.parentElement?.parentElement)
    expect(noteBox.querySelector('[title="Alook · #planning"]')).toBeNull()
    const locationParts = location.querySelectorAll("span")
    expect([...locationParts].map((part) => part.textContent)).toEqual(["Alook", "·", "#planning"])
  })

  it("clamps very long mark notes and toggles full visibility", () => {
    const longNote = "Step 1: verify layout.\nStep 2: verify dark mode.\nStep 3: run unit suite.\nStep 4: watch CI.\nStep 5: merge cleanly.\nStep 6: clean up branch."
    mocks.result.marks = [mark("long", "Track release", { note: longNote })]
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))

    const toggle = renderer.getByRole("button", { name: "Show more" })
    fireEvent.click(toggle)
    expect(renderer.getByRole("button", { name: "Show less" })).toBeVisible()
    fireEvent.click(renderer.getByRole("button", { name: "Show less" }))
    expect(renderer.getByRole("button", { name: "Show more" })).toBeVisible()
  })

  it("keeps the DM label and channel name in separate location spans", () => {
    mocks.result.marks = [mark("dm", "DM task", {
      server: "",
      serverId: null,
      channel: "a-very-long-direct-message-channel",
    })]
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    const location = renderer.container.querySelector(
      '[title="DM · a-very-long-direct-message-channel"]',
    )!
    const parts = location.querySelectorAll("span")
    expect([...parts].map((part) => part.textContent)).toEqual(["DM", "·", "a-very-long-direct-message-channel"])
  })

  it("shows only DM when the direct-message location has no suffix", () => {
    mocks.result.marks = [mark("dm-empty", "DM task", {
      server: "",
      serverId: null,
      channel: "Unknown",
    })]
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    const location = renderer.container.querySelector('[title="DM"]')!
    const parts = location.querySelectorAll("span")
    expect(parts).toHaveLength(1)
    expect(parts[0]?.textContent).toBe("DM")
    expect(renderer.container.textContent).not.toContain("Unknown")
    expect(renderer.container.textContent).not.toContain("·")
  })

  it("preserves the running character indicator and Stop button in the header with no footer", () => {
    const onStop = vi.fn()
    const { renderer } = render({ active: true, showStop: true, onStop })
    const stop = renderer.container.querySelector<HTMLButtonElement>(
      '[data-testid="community-bot-mark-sticker-stop"]',
    )!
    expect(stop.disabled).toBe(false)
    const header = renderer.container.querySelector("header")!
    expect(renderer.container.querySelector("footer")).toBeNull()
    expect(header.textContent).not.toContain("running")
    expect(renderer.getByRole("status")).toHaveAccessibleName("Bot activity in progress")
    expect(header.querySelector("time")).toBeNull()
    fireEvent.click(stop)
    expect(onStop).toHaveBeenCalledOnce()
  })

  it("shows loading skeletons on first load and disables Stop while pending", () => {
    mocks.result.isLoading = true
    mocks.result.hasData = false
    const { renderer } = render({ showStop: true, stopPending: true })
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    const status = renderer.container.querySelector('[role="status"][aria-label="Loading marked messages"]')!
    expect(status).not.toBeNull()
    expect(status.className).toMatch(/loadingList/)
    const items = status.querySelectorAll('[aria-hidden="true"]')
    expect(items).toHaveLength(2)
    for (const item of items) {
      expect(item.className).toMatch(/entry/)
    }
    const stop = renderer.container.querySelector<HTMLButtonElement>(
      '[data-testid="community-bot-mark-sticker-stop"]',
    )!
    expect(stop.disabled).toBe(true)
    expect(stop.getAttribute("aria-label")).toBe("Stopping bot")
    expect(renderer.container.textContent).toContain("Stopping…")
  })

  it("does not expose cached marks after an authoritative ownership 404", () => {
    mocks.result.marks = [mark("stale", "Private cached mark")]
    mocks.result.isNotFound = true
    const { renderer } = render()
    expect(renderer.container).toBeEmptyDOMElement()
  })

  it.each([false, true])("keeps known marked data on refresh failure, empty=%s", (empty) => {
    const refetch = vi.fn()
    Object.assign(mocks.result, { marks: empty ? [] : [mark("saved")], hasData: true, isError: true, refetch })
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    expect(renderer.container).toHaveTextContent("Could not refresh marked messages")
    expect(renderer.container).toHaveTextContent(empty ? "No marked messages" : "Task saved")
    fireEvent.click(renderer.getByRole("button", { name: "Retry" }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it("allows .sourceMeta to shrink beside .sourceLocation so long authors never overflow .sourceHead", () => {
    const longAuthor = "VeryLongCommunityDisplayNameThatMustTruncateCleanly"
    mocks.result.marks = [
      mark("long-author", "Check truncation", {
        server: "EngineeringWorkspace",
        channel: "design-systems-review",
        m: {
          id: "message_long_author",
          authorId: "author_long",
          authorName: longAuthor,
          authorAvatar: "V",
          content: "Check truncation",
          createdAt: "2026-09-04T00:00:00.000Z",
        },
      }),
    ]
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))

    const sourceBox = renderer.container.querySelector('[data-slot="bot-mark-source"]')!
    const authorLine = sourceBox.querySelector("[data-message-author-line]")!
    const sourceMeta = authorLine.parentElement!
    const sourceHead = sourceMeta.parentElement!
    const location = sourceBox.querySelector('[title="EngineeringWorkspace · #design-systems-review"]')!
    expect(location.parentElement).toBe(sourceHead)
    expect(authorLine.querySelector(`[title="${longAuthor}"]`)).toHaveTextContent(longAuthor)

    const dir = path.dirname(fileURLToPath(import.meta.url))
    const css = fs.readFileSync(path.resolve(dir, "./bot-mark-sticker.module.css"), "utf8")
    const sourceHeadRule = css.match(/\.sourceHead\s*\{[^}]*\}/)?.[0] ?? ""
    const sourceMetaRule = css.match(/\.sourceMeta\s*\{[^}]*\}/)?.[0] ?? ""
    const sourceLocRule = css.match(/\.sourceLocation\s*\{[^}]*\}/)?.[0] ?? ""
    expect(sourceHeadRule).toContain("display: flex;")
    expect(sourceHeadRule).toContain("min-width: 0;")
    expect(sourceMetaRule).toContain("min-width: 0;")
    expect(sourceMetaRule).toContain("flex-shrink: 1;")
    expect(sourceMetaRule).not.toContain("flex-shrink: 0;")
    expect(sourceLocRule).toContain("min-width: 0;")
    expect(sourceLocRule).toContain("flex-shrink: 1;")
  })

  it("shows active empty-marks copy when the bot is working without a marked message", () => {
    Object.assign(mocks.result, { marks: [], hasData: true, isLoading: false, isError: false })
    const { renderer } = render({ active: true })
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    expect(renderer.container).toHaveTextContent(
      "Working without a marked message. Messages this bot marks appear here.",
    )
  })

  it("shows unavailable state with retry action when initial marks load fails", () => {
    const refetch = vi.fn()
    Object.assign(mocks.result, { marks: [], hasData: false, isLoading: false, isError: true, refetch })
    const { renderer } = render()
    fireEvent.click(renderer.getByTestId("community-bot-mark-sticker-tab-marks"))
    expect(renderer.container).toHaveTextContent("Marked messages unavailable")
    fireEvent.click(renderer.getByRole("button", { name: "Retry" }))
    expect(refetch).toHaveBeenCalledOnce()
  })

  it("renders the default localized emptyLabel in BotParallelTasksList when omitted", () => {
    const renderer = renderDom(React.createElement(BotParallelTasksList, { tasks: [] }))
    expect(renderer.container).toHaveTextContent("No parallel tasks")
    renderer.unmount()
  })
})
