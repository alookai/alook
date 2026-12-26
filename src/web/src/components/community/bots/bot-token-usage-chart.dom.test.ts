import React from "react"
import { describe, expect, it, vi } from "vitest"
import type { BotSummary, BotUsageDay } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { fireEvent, render as rtlRender } from "@/test/react-dom-harness"

vi.mock("@/components/avatar", () => ({
  AgentAvatar: ({ name }: { name: string }) => React.createElement("span", { "data-testid": "avatar" }, name[0]),
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, open, onOpenChange }: React.PropsWithChildren<{ open?: boolean; onOpenChange?: (next: boolean) => void }>) =>
    open
      ? React.createElement("mock-dialog", {
          onKeyDown: (event: React.KeyboardEvent) => {
            if (event.key === "Escape") onOpenChange?.(false)
          },
        }, children)
      : null,
  DialogContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-content", props, children),
  DialogDescription: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-description", props, children),
  DialogHeader: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-header", props, children),
  DialogTitle: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-title", props, children),
}))

vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children, onValueChange, value }: React.PropsWithChildren<{ value?: string; onValueChange?: (v: string) => void }>) =>
    React.createElement("div", { "data-tabs-value": value }, React.Children.map(children, (child) =>
      React.isValidElement(child)
        ? React.cloneElement(child as React.ReactElement<{ onValueChange?: (v: string) => void; activeValue?: string }>, { onValueChange, activeValue: value })
        : child,
    )),
  TabsList: ({
    children,
    className,
    onValueChange,
    activeValue,
  }: React.PropsWithChildren<{
    className?: string
    onValueChange?: (v: string) => void
    activeValue?: string
  }>) =>
    React.createElement("div", { role: "tablist", className }, React.Children.map(children, (child) =>
      React.isValidElement(child)
        ? React.cloneElement(child as React.ReactElement<{ onValueChange?: (v: string) => void; activeValue?: string }>, { onValueChange, activeValue })
        : child,
    )),
  TabsTrigger: ({ children, value, onValueChange, activeValue, ...props }: React.PropsWithChildren<{ value: string; onValueChange?: (v: string) => void; activeValue?: string } & Record<string, unknown>>) =>
    React.createElement("button", {
      type: "button",
      role: "tab",
      "aria-selected": activeValue === value,
      onClick: () => onValueChange?.(value),
      ...props,
    }, children),
}))

import { BotTokenUsagePanel } from "./bot-token-usage-chart"

const unavailable = null
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" })

function usageDay(
  day: string,
  metrics: BotUsageDay["metrics"],
  period: BotUsageDay["period"] = "closed",
): BotUsageDay {
  return { day, period, metrics }
}

function thirtyDays(overrides: Partial<Record<number, BotUsageDay["metrics"]>> = {}): BotUsageDay[] {
  return Array.from({ length: 30 }, (_, index) => usageDay(
    `2026-08-${String(index + 1).padStart(2, "0")}`,
    overrides[index + 1] ?? { input: unavailable, output: unavailable, cache: unavailable },
    index === 29 ? "in_progress" : "closed",
  ))
}

function makeBot(id: string, name: string, day30Total: number): BotSummary {
  return {
    id,
    name,
    image: null,
    usage: {
      capability: "supported",
      days: thirtyDays({
        30: { input: Math.round(day30Total * 0.2), output: Math.round(day30Total * 0.1), cache: Math.round(day30Total * 0.7) },
      }),
    },
  } as BotSummary
}

function text(node: Node): string {
  return Array.from(node.childNodes)
    .map((child) => child.nodeType === Node.TEXT_NODE ? child.textContent : text(child))
    .join(" ")
}

describe("BotTokenUsagePanel", () => {
  const botOne = {
    id: "b1",
    name: "Alli",
    image: null,
    usage: {
      capability: "supported" as const,
      days: thirtyDays({
        10: { input: 2_000_000, output: 500_000, cache: 17_500_000 },
        28: { input: 6_000_000, output: 3_000_000, cache: unavailable },
        30: { input: 1_000_000, output: 200_000, cache: 8_800_000 },
      }),
    },
  } as BotSummary
  const botTwo = {
    id: "b2",
    name: "Evan",
    image: null,
    usage: {
      capability: "supported" as const,
      days: thirtyDays({
        30: { input: 500_000, output: 100_000, cache: 4_400_000 },
      }),
    },
  } as BotSummary

  it("renders total overview, switches By bot / By machine leaderboard, and opens machine detail dialog", () => {
    const onWindowDaysChange = vi.fn()
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [
        { machineId: "m1", machine: { id: "m1", status: "online" } as never, bots: [botOne] },
        { machineId: "m2", machine: { id: "m2", status: "offline" } as never, bots: [botTwo] },
      ],
      machineName: (id: string) => (id === "m1" ? "MacBook" : "Studio"),
      windowDays: 30,
      onWindowDaysChange,
    }))

    const overview = renderer.getByTestId(tid.botUsageOverview)
    expect(overview).toHaveTextContent("44M")
    expect(overview).toHaveTextContent("2 machines · 2 bots")

    fireEvent.click(renderer.getByTestId(tid.botUsageOverviewPeriod(7)))
    expect(onWindowDaysChange).toHaveBeenCalledWith(7)

    expect(renderer.getByTestId(tid.botUsageTrigger("b1"))).toHaveTextContent("1st")
    expect(renderer.getByTestId(tid.botUsageTrigger("b2"))).toHaveTextContent("2nd")

    fireEvent.click(renderer.getByRole("tab", { name: /By machine/ }))
    const macRow = renderer.getByTestId(tid.machineTokenUsage("m1"))
    expect(macRow).toHaveTextContent("1st")
    expect(macRow).toHaveTextContent("MacBook")
    expect(macRow).toHaveTextContent("39M")

    fireEvent.click(macRow)
    const machineDialog = renderer.getByTestId(tid.machineTokenUsageDetail("m1"))
    expect(machineDialog).toHaveTextContent("MacBook · Token usage")
    expect(machineDialog).toHaveTextContent("Alli")
  })

  it("paginates the bot leaderboard beyond 5 entries", () => {
    const bots = [
      makeBot("b1", "Bot 1", 6_000_000),
      makeBot("b2", "Bot 2", 5_000_000),
      makeBot("b3", "Bot 3", 4_000_000),
      makeBot("b4", "Bot 4", 3_000_000),
      makeBot("b5", "Bot 5", 2_000_000),
      makeBot("b6", "Bot 6", 1_000_000),
    ]
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: null, bots }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    expect(renderer.getByText(/Page 1 \/ 2/)).toHaveTextContent("Page 1 / 2 · 6 bots")
    expect(renderer.getByTestId(tid.botUsageTrigger("b1"))).toHaveTextContent("1st")
    expect(renderer.queryByTestId(tid.botUsageTrigger("b6"))).toBeNull()

    fireEvent.click(renderer.getByRole("button", { name: /Next/ }))
    expect(renderer.getByText(/Page 2 \/ 2/)).toHaveTextContent("Page 2 / 2 · 6 bots")
    expect(renderer.getByTestId(tid.botUsageTrigger("b6"))).toHaveTextContent("6th")
    expect(renderer.queryByTestId(tid.botUsageTrigger("b1"))).toBeNull()
  })

  it("opens a bot daily detail dialog and updates selected day metrics including unavailable days", () => {
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: null, bots: [botOne] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    expect(renderer.queryByTestId(tid.botUsageDialog("b1"))).toBeNull()
    fireEvent.click(renderer.getByTestId(tid.botUsageTrigger("b1")))

    const dialog = renderer.getByTestId(tid.botUsageDialog("b1"))
    expect(dialog).toHaveTextContent("Alli · Token usage")

    const newestBar = renderer.getByTestId(tid.botUsageDialogDay("b1", "2026-08-30"))
    expect(newestBar).toHaveAttribute("aria-pressed", "false")

    const summary = renderer.getByTestId(tid.botUsageDialogSummary("b1"))
    expect(text(summary)).toContain("39M")
    expect(text(summary)).toContain("Today")
    expect(text(summary)).toContain("10M")

    fireEvent.click(newestBar)
    expect(newestBar).toHaveAttribute("aria-pressed", "true")
    expect(text(summary)).toContain(dayFormat.format(new Date("2026-08-30T00:00:00Z")))
    expect(text(summary)).toContain("10M")

    const olderBar = renderer.getByTestId(tid.botUsageDialogDay("b1", "2026-08-28"))
    fireEvent.click(olderBar)
    expect(olderBar).toHaveAttribute("aria-pressed", "true")
    expect(newestBar).toHaveAttribute("aria-pressed", "false")
    expect(text(summary)).toContain("9M")
    expect(text(dialog)).toContain("No data")

    const emptyBar = renderer.getByTestId(tid.botUsageDialogDay("b1", "2026-08-25"))
    fireEvent.click(emptyBar)
    expect(text(summary)).toContain("No data")

    fireEvent.click(renderer.getByRole("button", { name: "All 30d" }))
    expect(emptyBar).toHaveAttribute("aria-pressed", "false")
    expect(text(summary)).toContain("39M")
  })

  it("renders a calm empty state when no bot supports token usage", () => {
    const unsupported = { id: "b3", name: "Cursor", image: null, usage: { capability: "unsupported" as const, days: [] } } as BotSummary
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: null, bots: [unsupported] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))
    const panel = renderer.getByTestId(tid.botUsagePanel)
    expect(panel).toHaveTextContent("No usage yet")
  })

  it("renders By agent and By model tabs, drills into dialogs, and handles legacy unattributed usage", () => {
    const daysWithBreakdown = thirtyDays({
      29: { input: 1_000_000, output: 500_000, cache: 3_500_000 },
      30: { input: 2_000_000, output: 500_000, cache: 7_500_000 },
    })
    daysWithBreakdown[29] = {
      ...daysWithBreakdown[29]!,
      breakdowns: [
        {
          backendId: "claude",
          model: "claude-opus-4-6",
          metrics: { input: 1_500_000, output: 300_000, cache: 5_200_000, cacheRead: 4_800_000, cacheWrite: 400_000 },
        },
        {
          backendId: "codex-cli",
          model: "gpt-5.3-codex",
          metrics: { input: 500_000, output: 200_000, cache: 2_300_000, cacheRead: 2_300_000, cacheWrite: 0 },
        },
      ],
    }
    const bot = {
      id: "b_break",
      name: "Alli",
      image: null,
      usage: { capability: "supported" as const, days: daysWithBreakdown },
    } as BotSummary

    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: null, bots: [bot] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    fireEvent.click(renderer.getByRole("tab", { name: /By agent/ }))
    const claudeRow = renderer.getByTestId(tid.botUsageAgent("claude"))
    expect(claudeRow).toHaveTextContent("Claude")
    expect(claudeRow).toHaveTextContent("7M")
    expect(renderer.getByTestId(tid.botUsagePanel)).toHaveTextContent("5M tokens from earlier days have no agent/model breakdown.")

    fireEvent.click(claudeRow)
    const agentDialog = renderer.getByTestId(tid.botUsageAgentDetail("claude"))
    expect(agentDialog).toHaveTextContent("Claude · Token usage")
    expect(agentDialog).toHaveTextContent("claude-opus-4-6")

    fireEvent.click(renderer.getByRole("button", { name: /claude-opus-4-6/ }))
    const modelDialog = renderer.getByTestId(tid.botUsageModelDetail("claude:claude-opus-4-6"))
    expect(modelDialog).toHaveTextContent("claude-opus-4-6")
    expect(modelDialog).toHaveTextContent("API list rate: $5 in · $25 out · $0.5 read · $6.25 write / 1M")
    expect(modelDialog).toHaveTextContent("Est. API")
    expect(modelDialog).toHaveTextContent("~$19.90")
    expect(modelDialog).toHaveTextContent("(~$19.90/d)")
    expect(modelDialog).toHaveTextContent("Bots using this model")
    expect(modelDialog).toHaveTextContent("Alli")
    expect(modelDialog.className).toContain("overflow-hidden")

    fireEvent.click(renderer.getByRole("tab", { name: /By model/ }))
    const codexModelRow = renderer.getByTestId(tid.botUsageModel("codex-cli:gpt-5.3-codex"))
    expect(codexModelRow).toHaveTextContent("gpt-5.3-codex")
    expect(codexModelRow).toHaveTextContent("Codex CLI")
    expect(codexModelRow).toHaveTextContent("3M")
    expect(codexModelRow).toHaveTextContent("~$4.08")
  })

  it("shows active time only inside bot detail dialogs and averages strictly over days with data", () => {
    const claudeDays = thirtyDays({
      29: { input: 200_000, output: 50_000, cache: 750_000, activeMs: 30 * 60_000 },
      30: { input: 300_000, output: 100_000, cache: 600_000, activeMs: 45 * 60_000 },
    })
    claudeDays[29] = {
      ...claudeDays[29]!,
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 300_000, output: 100_000, cache: 600_000, activeMs: 45 * 60_000 } },
      ],
    }
    const cursorDays = thirtyDays({
      29: { input: unavailable, output: unavailable, cache: unavailable, activeMs: 60 * 60_000 },
      30: { input: unavailable, output: unavailable, cache: unavailable, activeMs: 90 * 60_000 },
    })
    cursorDays[29] = {
      ...cursorDays[29]!,
      breakdowns: [
        { backendId: "cursor", model: null, metrics: { input: unavailable, output: unavailable, cache: unavailable, activeMs: 90 * 60_000 } },
      ],
    }

    const claudeBot = {
      id: "b_claude",
      name: "ClaudeBot",
      image: null,
      usage: { capability: "supported" as const, days: claudeDays },
    } as BotSummary
    const cursorBot = {
      id: "b_cursor",
      name: "CursorBot",
      image: null,
      usage: { capability: "unsupported" as const, days: cursorDays },
    } as BotSummary

    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: { id: "m1", status: "online" } as never, bots: [claudeBot, cursorBot] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    // Overview stays token-only (no Agent time badge or detail switcher) and averages over 2 days with token data (2M / 2 = 1M/d)
    const overview = renderer.getByTestId(tid.botUsageOverview)
    expect(overview).toHaveTextContent("Total usage")
    expect(overview).toHaveTextContent("2M")
    expect(overview).toHaveTextContent("1M/d")
    expect(overview).not.toHaveTextContent("Agent time")
    expect(renderer.queryByTestId(tid.botUsageDetailMetric("active_time"))).toBeNull()

    // Non-bot aggregate dialogs (Machine / Agent / Model) stay token-only with no Agent time switcher
    fireEvent.click(renderer.getByRole("tab", { name: /By machine/ }))
    fireEvent.click(renderer.getByTestId(tid.machineTokenUsage("m1")))
    const machineDialog = renderer.getByTestId(tid.machineTokenUsageDetail("m1"))
    expect(machineDialog).toHaveTextContent("MacBook · Token usage")
    expect(machineDialog).not.toHaveTextContent("Agent time")
    expect(renderer.queryByTestId(tid.botUsageDetailMetric("active_time"))).toBeNull()
    fireEvent.keyDown(machineDialog, { key: "Escape" })

    fireEvent.click(renderer.getByRole("tab", { name: /By agent/ }))
    fireEvent.click(renderer.getByTestId(tid.botUsageAgent("claude")))
    const agentDialog = renderer.getByTestId(tid.botUsageAgentDetail("claude"))
    expect(agentDialog).toHaveTextContent("Claude · Token usage")
    expect(agentDialog).not.toHaveTextContent("Agent time")
    expect(renderer.queryByTestId(tid.botUsageDetailMetric("active_time"))).toBeNull()
    fireEvent.keyDown(agentDialog, { key: "Escape" })

    // Bot leaderboard keeps token ordering and notes active runtime for token-unsupported bots
    fireEvent.click(renderer.getByRole("tab", { name: /By bot/ }))
    expect(renderer.getByTestId(tid.botUsageTrigger("b_claude"))).toHaveTextContent("1st")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_cursor"))).toHaveTextContent("2h 30m")

    // Clicking ClaudeBot opens Bot detail dialog with Tokens | Agent time toggle and days-with-data averages:
    // 2 active days (30m + 45m = 75m) -> 37.5m -> "38m/d" (NOT 75m / 30 = "3m/d")
    fireEvent.click(renderer.getByTestId(tid.botUsageTrigger("b_claude")))
    const claudeDialog = renderer.getByTestId(tid.botUsageDialog("b_claude"))
    expect(claudeDialog).toHaveTextContent("ClaudeBot · Token usage")
    expect(claudeDialog).toHaveTextContent("Agent time")
    expect(claudeDialog).toHaveTextContent("38m/d")
    fireEvent.click(renderer.getByTestId(tid.botUsageDetailMetric("active_time")))
    expect(claudeDialog).toHaveTextContent("ClaudeBot · Agent time")
    expect(claudeDialog).toHaveTextContent("1h 15m")
    expect(claudeDialog).toHaveTextContent("38m/d")
    expect(claudeDialog).toHaveTextContent("Today")
    expect(claudeDialog).toHaveTextContent("45m")

    // Clicking a single day bar inside the detail dialog updates its summary to that day's active runtime
    fireEvent.click(renderer.getByTestId(tid.botUsageDialogDay("b_claude", "2026-08-30")))
    expect(renderer.getByTestId(tid.botUsageDialogSummary("b_claude"))).toHaveTextContent("45m")
  })

  it("supports Agent time leaderboard mode in By bot with >24h clone totals, zero-active bots, and detail dialog handoff", () => {
    const heavyTokenIdleBot = {
      id: "b_tokens",
      name: "TokenLeader",
      image: null,
      usage: {
        capability: "supported" as const,
        days: thirtyDays({
          30: { input: 5_000_000, output: 1_000_000, cache: 14_000_000 },
        }),
      },
    } as BotSummary
    const cloneSwarmBot = {
      id: "b_clones",
      name: "CloneSwarm",
      image: null,
      usage: {
        capability: "supported" as const,
        days: thirtyDays({
          29: { input: 200_000, output: 100_000, cache: 700_000, activeMs: 12 * 3_600_000 },
          30: { input: 300_000, output: 100_000, cache: 600_000, activeMs: 26 * 3_600_000 + 30 * 60_000 },
        }),
      },
    } as BotSummary
    const cursorBot = {
      id: "b_cursor",
      name: "CursorBot",
      image: null,
      usage: {
        capability: "unsupported" as const,
        days: thirtyDays({
          30: { input: unavailable, output: unavailable, cache: unavailable, activeMs: 2 * 3_600_000 + 15 * 60_000 },
        }),
      },
    } as BotSummary

    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: { id: "m1", status: "online" } as never, bots: [heavyTokenIdleBot, cloneSwarmBot, cursorBot] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    // Default Tokens leaderboard ranks TokenLeader 1st
    expect(renderer.getByTestId(tid.botUsageTrigger("b_tokens"))).toHaveTextContent("1st")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_clones"))).toHaveTextContent("2nd")

    // Switch By bot leaderboard to Agent time
    fireEvent.click(renderer.getByTestId(tid.botUsageLeaderboardMetric("active_time")))
    expect(renderer.getByTestId(tid.botUsageTrigger("b_clones"))).toHaveTextContent("1st")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_clones"))).toHaveTextContent("38h 30m")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_clones"))).toHaveTextContent("2M tok")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_cursor"))).toHaveTextContent("2nd")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_cursor"))).toHaveTextContent("2h 15m")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_tokens"))).toHaveTextContent("3rd")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_tokens"))).toHaveTextContent("0m")
    expect(renderer.getByTestId(tid.botUsageTrigger("b_tokens"))).toHaveTextContent("20M tok")

    // Clicking a bot from Agent time leaderboard opens BotUsageDetailDialog directly on Agent time with >24h formatting
    fireEvent.click(renderer.getByTestId(tid.botUsageTrigger("b_clones")))
    const cloneDialog = renderer.getByTestId(tid.botUsageDialog("b_clones"))
    expect(cloneDialog).toHaveTextContent("CloneSwarm · Agent time")
    expect(cloneDialog).toHaveTextContent("38h 30m")
    expect(cloneDialog).toHaveTextContent("Today")
    expect(cloneDialog).toHaveTextContent("26h 30m")

    // Switching tab inside dialog, closing, and reopening the SAME bot resets to the current leaderboard mode
    fireEvent.click(renderer.getByTestId(tid.botUsageDetailMetric("tokens")))
    expect(cloneDialog).toHaveTextContent("CloneSwarm · Token usage")
    fireEvent.keyDown(cloneDialog, { key: "Escape" })
    expect(renderer.queryByTestId(tid.botUsageDialog("b_clones"))).toBeNull()

    fireEvent.click(renderer.getByTestId(tid.botUsageTrigger("b_clones")))
    const reopenedFromAgentTime = renderer.getByTestId(tid.botUsageDialog("b_clones"))
    expect(reopenedFromAgentTime).toHaveTextContent("CloneSwarm · Agent time")
    fireEvent.keyDown(reopenedFromAgentTime, { key: "Escape" })

    // Switching leaderboard back to Tokens and reopening the SAME bot opens on Token usage
    fireEvent.click(renderer.getByTestId(tid.botUsageLeaderboardMetric("tokens")))
    fireEvent.click(renderer.getByTestId(tid.botUsageTrigger("b_clones")))
    const reopenedFromTokens = renderer.getByTestId(tid.botUsageDialog("b_clones"))
    expect(reopenedFromTokens).toHaveTextContent("CloneSwarm · Token usage")
    fireEvent.keyDown(reopenedFromTokens, { key: "Escape" })

    // Switching to By machine hides the By bot leaderboard metric toggle
    fireEvent.click(renderer.getByRole("tab", { name: /By machine/ }))
    expect(renderer.queryByTestId(tid.botUsageLeaderboardMetric("active_time"))).toBeNull()
  })

  it("renders a calm empty state in Agent time leaderboard when no bots have active time and hides pagination", () => {
    const bots = [
      makeBot("b1", "Bot 1", 6_000_000),
      makeBot("b2", "Bot 2", 5_000_000),
      makeBot("b3", "Bot 3", 4_000_000),
      makeBot("b4", "Bot 4", 3_000_000),
      makeBot("b5", "Bot 5", 2_000_000),
      makeBot("b6", "Bot 6", 1_000_000),
    ]
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: null, bots }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    expect(renderer.getByText(/Page 1 \/ 2/)).toBeTruthy()
    fireEvent.click(renderer.getByTestId(tid.botUsageLeaderboardMetric("active_time")))
    expect(renderer.getByTestId(tid.botUsagePanel)).toHaveTextContent("No agent time recorded yet")
    expect(renderer.queryByText(/Page 1 \/ 2/)).toBeNull()
  })

  it("drives daily bar stagger with stagger-token-bar CSS class and no inline animationDelay", () => {
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: { id: "m1", status: "online" } as never, bots: [botOne] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    const barButtons = renderer.container.querySelectorAll<HTMLButtonElement>('[role="group"] > button.stagger-token-bar')
    expect(barButtons.length).toBeGreaterThan(0)
    const risingBars = renderer.container.querySelectorAll<HTMLElement>(".animate-token-bar-rise")
    expect(risingBars.length).toBeGreaterThan(0)
    for (const bar of risingBars) {
      expect(bar.style.animationDelay).toBe("")
    }
  })

  it("keeps Top usage TabsList horizontally scrollable with scroll-fade-x on narrow screens", () => {
    const renderer = rtlRender(React.createElement(BotTokenUsagePanel, {
      groups: [{ machineId: "m1", machine: { id: "m1", status: "online" } as never, bots: [botOne] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    }))

    const machineTab = renderer.getByRole("tab", { name: /By machine/ })
    const tabList = machineTab.closest('[role="tablist"]')!
    expect(tabList).toHaveClass("overflow-x-auto", "scroll-fade-x", "scroll-fade-4")
    expect(tabList).not.toHaveClass("grid-cols-4")
    for (const label of [/By bot/, /By machine/, /By agent/, /By model/]) {
      expect(renderer.getByRole("tab", { name: label })).toHaveClass("shrink-0", "whitespace-nowrap")
    }
  })
})
