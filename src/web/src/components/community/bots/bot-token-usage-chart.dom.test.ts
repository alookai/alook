import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotSummary, BotTokenUsage, BotUsageDay } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"
import { fireEvent, render as rtlRender } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({ breakpoint: "desktop" as "unknown" | "desktop" | "mobile" }))

vi.mock("@/hooks/use-mobile", () => ({
  useBreakpoint: () => mocks.breakpoint,
}))

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: React.PropsWithChildren) => React.createElement(React.Fragment, null, children),
  TooltipTrigger: ({ render }: { render: React.ReactElement }) =>
    React.cloneElement(render, { "data-cell": true }),
  TooltipContent: ({ children }: React.PropsWithChildren) =>
    React.createElement("tooltip-content", null, children),
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("mock-dialog", props, children),
  DialogTrigger: ({ render, children }: { render: React.ReactElement; children?: React.ReactNode }) =>
    React.cloneElement(render, {}, children),
  DialogContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-content", props, children),
  DialogDescription: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-description", props, children),
  DialogHeader: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-header", props, children),
  DialogTitle: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("dialog-title", props, children),
}))

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("mock-popover", props, children),
  PopoverTrigger: ({ render, children }: { render: React.ReactElement; children?: React.ReactNode }) =>
    children !== undefined ? React.cloneElement(render, {}, children) : render,
  PopoverContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("popover-content", props, children),
}))

vi.mock("@/components/ui/tabs", () => ({
  Tabs: ({ children, onValueChange, value }: React.PropsWithChildren<{ value?: string; onValueChange?: (v: string) => void }>) =>
    React.createElement("div", { "data-tabs-value": value }, React.Children.map(children, (child) =>
      React.isValidElement(child)
        ? React.cloneElement(child as React.ReactElement<{ onValueChange?: (v: string) => void; activeValue?: string }>, { onValueChange, activeValue: value })
        : child,
    )),
  TabsList: ({ children, onValueChange, activeValue }: React.PropsWithChildren<{ onValueChange?: (v: string) => void; activeValue?: string }>) =>
    React.createElement("div", { role: "tablist" }, React.Children.map(children, (child) =>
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

import {
  BotTokenUsageHeatmap,
  BotTokenUsageOverviewCard,
  MachineTokenUsageSummary,
} from "./bot-token-usage-chart"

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

function renderUsage(usage?: BotTokenUsage, windowDays: 7 | 30 = 30) {
  return rtlRender(React.createElement(BotTokenUsageHeatmap, { botId: "bot_1", botName: "Alli", usage, windowDays }))
}

function text(node: Node): string {
  return Array.from(node.childNodes)
    .map((child) => child.nodeType === Node.TEXT_NODE ? child.textContent : text(child))
    .join(" ")
}

describe("BotTokenUsageHeatmap", () => {
  beforeEach(() => {
    mocks.breakpoint = "desktop"
  })

  it("renders a visible compact headline total and relative spark-bars oldest to newest on desktop", () => {
    const usage: BotTokenUsage = {
      capability: "supported",
      days: thirtyDays({
        27: { input: 100_000, output: 20_000, cache: 880_000 },
        28: { input: 1_000_000, output: 200_000, cache: 8_800_000 },
        29: { input: 10_000_000, output: 2_000_000, cache: 88_000_000 },
        30: { input: 50_000_000, output: 10_000_000, cache: 440_000_000 },
      }),
    }
    const renderer = renderUsage(usage)
    const trigger = renderer.getByTestId(tid.botUsageTrigger("bot_1"))
    expect(trigger).toHaveTextContent("611M")
    expect(trigger).toHaveTextContent("30d · 88% cached")

    const cells = Array.from(renderer.container.querySelectorAll<HTMLElement>("[data-cell]"))
    expect(cells).toHaveLength(30)
    expect(cells[0]).toHaveAttribute("data-testid", tid.botUsageDay("bot_1", "2026-08-01"))
    expect(cells[29]).toHaveAttribute("data-testid", tid.botUsageDay("bot_1", "2026-08-30"))
  })

  it("omits missing and unsupported usage without reserving a slot", () => {
    expect(renderUsage({ capability: "unsupported", days: [] }).container.firstChild).toBeNull()
    expect(renderUsage().container.firstChild).toBeNull()
  })

  it("renders a single mobile trigger and tappable daily bar chart dialog without a horizontal date rail", () => {
    mocks.breakpoint = "mobile"
    const usage: BotTokenUsage = {
      capability: "supported",
      days: thirtyDays({
        28: { input: 6_000_000, output: 3_000_000, cache: unavailable },
        30: { input: 8, output: 2, cache: 10 },
      }),
    }
    const renderer = renderUsage(usage)
    const trigger = renderer.getByTestId(tid.botUsageTrigger("bot_1"))
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog")
    expect(trigger).toHaveTextContent("9M")
    expect(renderer.queryByTestId(tid.botUsageDateRail("bot_1"))).toBeNull()

    const newestBar = renderer.getByTestId(tid.botUsageDialogDay("bot_1", "2026-08-30"))
    expect(newestBar).toHaveAttribute("aria-pressed", "true")

    const summary = renderer.getByTestId(tid.botUsageDialogSummary("bot_1"))
    expect(text(summary)).toContain(dayFormat.format(new Date("2026-08-30T00:00:00Z")))
    expect(text(summary)).toContain("20")

    const olderBar = renderer.getByTestId(tid.botUsageDialogDay("bot_1", "2026-08-28"))
    fireEvent.click(olderBar)
    expect(olderBar).toHaveAttribute("aria-pressed", "true")
    expect(newestBar).toHaveAttribute("aria-pressed", "false")
    expect(text(summary)).toContain("9M")
    expect(text(summary)).toContain("Not reported")
  })

  it("shows Not reported for an unknown day and preserves explicit zero", () => {
    mocks.breakpoint = "mobile"
    const renderer = renderUsage({
      capability: "supported",
      days: thirtyDays({ 30: { input: 0, output: 0, cache: 0 } }),
    })
    const summary = renderer.getByTestId(tid.botUsageDialogSummary("bot_1"))
    expect(text(summary)).toContain("0")
    expect(text(summary)).not.toContain("Not reported")

    fireEvent.click(renderer.getByTestId(tid.botUsageDialogDay("bot_1", "2026-08-25")))
    expect(text(summary)).toContain("Not reported")
  })
})

describe("MachineTokenUsageSummary and BotTokenUsageOverviewCard", () => {
  const botOne = {
    id: "b1",
    name: "Alli",
    image: null,
    usage: {
      capability: "supported" as const,
      days: thirtyDays({
        10: { input: 2_000_000, output: 500_000, cache: 17_500_000 },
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

  it("rolls up per-machine totals and per-bot rankings", () => {
    const renderer = rtlRender(React.createElement(MachineTokenUsageSummary, {
      machineId: "m1",
      machineName: "Gus's MacBook",
      bots: [botOne, botTwo],
      windowDays: 30,
    }))
    const trigger = renderer.getByTestId(tid.machineTokenUsage("m1"))
    expect(trigger).toHaveTextContent("Tokens 30d")
    expect(trigger).toHaveTextContent("35M")
    expect(trigger).toHaveTextContent("88% cached")

    const detail = renderer.getByTestId(tid.machineTokenUsageDetail("m1"))
    expect(detail).toHaveTextContent("Alli")
    expect(detail).toHaveTextContent("30M")
    expect(detail).toHaveTextContent("Evan")
    expect(detail).toHaveTextContent("5M")
  })

  it("renders cross-machine overview, switches 7D/30D, and expands machine/bot breakdown", () => {
    const onWindowDaysChange = vi.fn()
    const renderer = rtlRender(React.createElement(BotTokenUsageOverviewCard, {
      groups: [
        { machineId: "m1", machine: null, bots: [botOne] },
        { machineId: "m2", machine: null, bots: [botTwo] },
      ],
      machineName: (id: string) => (id === "m1" ? "MacBook" : "Studio"),
      windowDays: 30,
      onWindowDaysChange,
    }))

    const card = renderer.getByTestId(tid.botUsageOverview)
    expect(card).toHaveTextContent("35M")
    expect(card).toHaveTextContent("2 machines · 2 bots")
    expect(card).toHaveTextContent("88% from cached context")

    fireEvent.click(renderer.getByTestId(tid.botUsageOverviewPeriod(7)))
    expect(onWindowDaysChange).toHaveBeenCalledWith(7)

    fireEvent.click(renderer.getByRole("button", { name: /Breakdown by machine & bot/ }))
    expect(card).toHaveTextContent("MacBook")
    expect(card).toHaveTextContent("Studio")
  })

  it("omits overview and machine summary when no bot supports token usage", () => {
    const unsupported = { id: "b3", name: "Cursor", image: null, usage: { capability: "unsupported" as const, days: [] } } as BotSummary
    expect(rtlRender(React.createElement(MachineTokenUsageSummary, {
      machineId: "m1",
      machineName: "MacBook",
      bots: [unsupported],
    })).container.firstChild).toBeNull()
    expect(rtlRender(React.createElement(BotTokenUsageOverviewCard, {
      groups: [{ machineId: "m1", machine: null, bots: [unsupported] }],
      machineName: () => "MacBook",
      windowDays: 30,
      onWindowDaysChange: vi.fn(),
    })).container.firstChild).toBeNull()
  })
})
