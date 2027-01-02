import React, { createContext, useContext } from "react"
import { describe, expect, it, vi } from "vitest"
import { common_status_unavailable } from "#paraglide/messages/common_status_unavailable"
import { pricing_action_unavailable } from "#paraglide/messages/pricing_action_unavailable"
import { setLocale } from "#paraglide/runtime"
import { fireEvent, render as renderDom } from "@/test/react-dom-harness"
import type { QuotaLimit } from "@alook/shared"
import type { MachineBackendQuota } from "@/hooks/community/use-machines"

vi.mock("@/components/icons/lucide", () => ({ ChevronRight: "chevron-icon", Gauge: "gauge-icon" }))
vi.mock("@/components/brand/provider-logo", () => ({
  ProviderLogo: ({ provider }: { provider: string }) => React.createElement("span", {
    "data-provider-logo": provider,
  }),
}))

const PopoverContext = createContext<{
  open: boolean
  onOpenChange: (open: boolean) => void
}>({ open: false, onOpenChange: () => undefined })

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ open, onOpenChange, children }: React.PropsWithChildren<{
    open: boolean
    onOpenChange: (open: boolean) => void
  }>) => React.createElement(PopoverContext.Provider, { value: { open, onOpenChange } }, children),
  PopoverTrigger: ({ render }: { render: React.ReactElement<{ onClick?: () => void }> }) => {
    const context = useContext(PopoverContext)
    return React.cloneElement(render, { onClick: () => context.onOpenChange(!context.open) })
  },
  PopoverContent: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => {
    const context = useContext(PopoverContext)
    return context.open ? React.createElement("popover-content", props, children) : null
  },
}))

vi.mock("@/lib/time", () => ({ timeAgo: () => "2m ago" }))

import {
  MachineQuotaSummary,
  groupQuotaLimits,
  quotaBucketIdentity,
  quotaRowWindowLabel,
  remainingPercent,
  resetLabel,
  selectMostConstrainedLimit,
  selectPrimaryPoolLimits,
  sortQuotaEntries,
  summarizeQuotaEntries,
} from "./bot-quota-summary"

function limit({
  limitId = "primary",
  productId = "spark",
  productName = "Spark",
  modelId = "gpt-5.3-codex-spark",
  window = { kind: "rolling" as const, durationSeconds: 18_000, displayName: "5 hour usage limit" },
  usedPercent = 82,
  resetsAt,
}: Partial<{
  limitId: string
  productId: string
  productName: string
  modelId: string
  window: QuotaLimit["bucket"]["window"]
  usedPercent: number
  resetsAt: string
}> = {}): QuotaLimit {
  return {
    bucket: {
      limitId,
      product: { kind: "reported", id: productId, displayName: productName },
      model: { kind: "reported", id: modelId },
      window,
    },
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function quotaEntry(
  limits: QuotaLimit[],
  status: "available" | "stale" = "available",
  backend = "codex",
): MachineBackendQuota {
  return {
    scope: { kind: "machine_backend", machineId: "m1", agentBackendId: backend },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: {
      status,
      observedAt: "2026-08-29T00:00:00.000Z",
      planName: "Plus",
      limits,
    },
  }
}

function render(entries?: MachineBackendQuota[]) {
  return renderDom(React.createElement(MachineQuotaSummary, { machineId: "m1", entries }))
}

function text(node: Element): string {
  return node.textContent!.replace(/\s+/g, " ").trim()
}

describe("quota helpers", () => {
  it("uses only canonical identity fields for stable bucket keys", () => {
    const first = limit({ usedPercent: 82, productName: "Spark", resetsAt: "2026-08-30T00:00:00Z" })
    const relabeled = limit({ usedPercent: 10, productName: "Spark Plus", resetsAt: "2026-09-01T00:00:00Z" })
    expect(quotaBucketIdentity(first)).toBe(quotaBucketIdentity(relabeled))
  })

  it("selects lowest remaining, then earliest reset, then canonical identity", () => {
    const loose = limit({ limitId: "loose", usedPercent: 20 })
    const later = limit({ limitId: "later", usedPercent: 80, resetsAt: "2026-08-31T00:00:00Z" })
    const sooner = limit({ limitId: "sooner", usedPercent: 80, resetsAt: "2026-08-30T00:00:00Z" })
    expect(selectMostConstrainedLimit([loose, later, sooner])).toBe(sooner)
    expect(remainingPercent(sooner)).toBe(20)

    const a = limit({ limitId: "a", usedPercent: 80 })
    const b = limit({ limitId: "b", usedPercent: 80 })
    expect(selectMostConstrainedLimit([b, a])).toBe(a)
  })

  it("keeps Spark rolling and weekly windows distinct in one product/model group", () => {
    const rolling = limit()
    const weekly = limit({
      limitId: "weekly",
      window: { kind: "calendar", period: "week", displayName: "Weekly usage limit" },
      usedPercent: 55.5,
    })
    const groups = groupQuotaLimits([rolling, weekly])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.limits.map(quotaBucketIdentity)).toHaveLength(2)
    expect(new Set(groups[0]!.limits.map(quotaBucketIdentity)).size).toBe(2)
  })

  it("summarizes every backend with data and sorts data ahead of placeholders", () => {
    const codex = quotaEntry([limit({ usedPercent: 82 })], "available", "codex")
    const grok = quotaEntry([limit({ usedPercent: 35 })], "available", "grok")
    const claude: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "pending" },
    }

    expect(summarizeQuotaEntries([grok, claude, codex]).map(({ entry, limit: item }) => [
      entry.scope.agentBackendId,
      remainingPercent(item),
    ])).toEqual([["codex", 18], ["grok", 65]])
    expect(sortQuotaEntries([claude, grok, codex]).map((entry) => entry.scope.agentBackendId))
      .toEqual(["codex", "grok", "claude"])
  })

  it("rounds remaining percentages half-up to at most one decimal place without trailing .0", () => {
    expect(remainingPercent(limit({ usedPercent: 8.102625608444 }))).toBe(91.9)
    expect(remainingPercent(limit({ usedPercent: 28.828197717667 }))).toBe(71.2)
    expect(remainingPercent(limit({ usedPercent: 30.5 }))).toBe(69.5)
    expect(remainingPercent(limit({ usedPercent: 64.15 }))).toBe(35.9)
    expect(remainingPercent(limit({ usedPercent: 30.04 }))).toBe(70)
    expect(remainingPercent(limit({ usedPercent: 0 }))).toBe(100)
    expect(remainingPercent(limit({ usedPercent: 100 }))).toBe(0)
  })

  it("normalizes verbose provider window labels without altering already concise labels", () => {
    expect(quotaRowWindowLabel(limit({ window: { kind: "provider_defined", id: "5h", displayName: "Five Hour Limit Remaining" } }))).toBe("5h limit")
    expect(quotaRowWindowLabel(limit({ window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" } }))).toBe("Weekly limit")
    expect(quotaRowWindowLabel(limit({ window: { kind: "provider_defined", id: "daily", displayName: "Daily Limit Remaining" } }))).toBe("Daily limit")
    expect(
      quotaRowWindowLabel(
        limit({ window: { kind: "provider_defined", id: "monthly", displayName: "Monthly Limit Remaining" } }),
      ),
    ).toBe("Monthly limit")
    expect(
      quotaRowWindowLabel(
        limit({ window: { kind: "provider_defined", id: "session", displayName: "Session Limit Remaining" } }),
      ),
    ).toBe("Session limit")
    expect(quotaRowWindowLabel(limit({ window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hour usage limit" } }))).toBe("5 hour usage limit")
    expect(quotaRowWindowLabel(limit({ window: { kind: "calendar", period: "week", displayName: "Weekly usage limit" } }))).toBe("Weekly usage limit")
  })

  it("formats future resets as relative countdowns and falls back honestly for past or missing resets", () => {
    const now = Date.parse("2026-12-08T09:19:00.000Z")
    expect(resetLabel(limit({ resetsAt: "2026-12-12T22:57:00.000Z" }), now)).toBe("Resets in 4d 13h")
    expect(resetLabel(limit({ resetsAt: "2026-12-08T13:06:00.000Z" }), now)).toBe("Resets in 3h 47m")
    expect(resetLabel(limit({ resetsAt: "2026-12-08T10:01:00.000Z" }), now)).toBe("Resets in 42m")
    expect(resetLabel(limit({ resetsAt: "2026-12-08T09:19:30.000Z" }), now)).toBe("Resets in <1m")
    expect(resetLabel(limit({ resetsAt: "2026-12-07T09:19:00.000Z" }), now)).toMatch(/^Resets /)
    expect(resetLabel(limit({ resetsAt: undefined }), now)).toBe("Reset unavailable")
  })

  it("prefers each backend primary model pool and falls back when only secondary pools are present", () => {
    const agyGemini = limit({ limitId: "gemini-weekly", productId: "antigravity", productName: "Antigravity", modelId: "Gemini Models", usedPercent: 30.1 })
    const agyArgon = limit({ limitId: "gemini-argon-wtu-weekly", productId: "antigravity", productName: "Antigravity", modelId: "Gemini Models", usedPercent: 80 })
    const agy3p = limit({ limitId: "3p-weekly", productId: "antigravity", productName: "Antigravity", modelId: "Claude and GPT models", usedPercent: 36.5 })
    expect(selectPrimaryPoolLimits([agy3p, agyArgon, agyGemini])).toEqual([agyGemini])
    expect(selectPrimaryPoolLimits([agy3p])).toEqual([agy3p])

    const claudeAccount: QuotaLimit = {
      bucket: { limitId: "seven_day", product: { kind: "reported", id: "claude", displayName: "Claude" }, model: { kind: "not_applicable" }, window: { kind: "rolling", durationSeconds: 604_800, displayName: "7 day usage limit" } },
      usedPercent: 40,
    }
    const claudeOpus = limit({ limitId: "seven_day_opus", productId: "claude", productName: "Claude", modelId: "claude-opus", usedPercent: 90 })
    expect(selectPrimaryPoolLimits([claudeOpus, claudeAccount])).toEqual([claudeAccount])

    const codexMain: QuotaLimit = {
      bucket: { limitId: "codex", product: { kind: "reported", id: "codex", displayName: "Codex" }, model: { kind: "not_applicable" }, window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly usage limit" } },
      usedPercent: 25,
    }
    const codexSpark = limit({ limitId: "codex-spark", productId: "codex-spark", productName: "Spark", modelId: "gpt-5.3-codex-spark", usedPercent: 85 })
    expect(selectPrimaryPoolLimits([codexSpark, codexMain])).toEqual([codexMain])
    expect(selectPrimaryPoolLimits([codexSpark])).toEqual([codexSpark])

    const cursorPrimary = limit({ limitId: "cursor-models", productId: "cursor", productName: "Cursor", usedPercent: 15 })
    const cursorOther = limit({ limitId: "other-models", productId: "cursor", productName: "Cursor", usedPercent: 75 })
    expect(selectPrimaryPoolLimits([cursorOther, cursorPrimary])).toEqual([cursorPrimary])
  })
})

describe("MachineQuotaSummary", () => {
  it("renders one machine-level summary and groups every backend in complete detail", () => {
    const rolling = limit({ usedPercent: 82 })
    const weekly = limit({
      limitId: "weekly",
      window: { kind: "calendar", period: "week", displayName: "Weekly usage limit" },
      usedPercent: 55.5,
    })
    const codex = quotaEntry([weekly, rolling])
    const grok = quotaEntry([limit({
      limitId: "grok-primary",
      productId: "grok",
      productName: "Grok",
      modelId: "grok-4.6",
      usedPercent: 35,
    })], "available", "grok")
    const pi: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "pi" },
      capability: "unsupported",
      runtimeState: "healthy",
      snapshot: { status: "pending" },
    }
    const claude: MachineBackendQuota = {
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
      capability: "supported",
      runtimeState: "healthy",
      snapshot: { status: "pending" },
    }
    const renderer = render([pi, codex, claude, grok])
    const trigger = renderer.getByTestId("community-machine-quota-m1")
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    expect(text(trigger)).toBe("18% 65%")
    expect(trigger).toHaveAttribute(
      "aria-label",
      expect.stringContaining("Codex (automatic) 18% left; Grok 65% left"),
    )
    expect([...trigger.querySelectorAll<HTMLElement>("[data-provider-logo]")]
      .map((node) => node.dataset.providerLogo))
      .toEqual(["codex", "grok"])

    fireEvent.click(trigger)
    expect(renderer.getByTestId("community-machine-quota-m1")).toHaveAttribute("aria-expanded", "true")
    const detail = renderer.getByTestId("community-machine-quota-detail-m1")
    expect(text(detail)).toContain("AI usage limits")
    expect(text(detail)).toContain("Claude")
    expect(text(detail)).toContain("Codex")
    expect(text(detail)).toContain("Grok")
    expect(text(detail)).toContain("Pi")
    expect(text(detail)).toContain("Checking…")
    expect(text(detail)).toContain("Not supported")
    expect(text(detail)).toContain("5 hour usage limit")
    expect(text(detail)).toContain("Weekly usage limit")
    expect(text(detail)).toContain("18% left")
    expect(text(detail)).toContain("44.5% left")
    expect(text(detail)).toContain("2m ago")
    expect([...detail.querySelectorAll<HTMLElement>("[data-provider-logo]")]
      .map((node) => node.dataset.providerLogo))
      .toEqual(["codex", "grok", "claude", "pi"])
    expect([...detail.querySelectorAll<HTMLElement>("[data-quota-backend]")]
      .map((node) => node.dataset.quotaBackend))
      .toEqual(["codex", "grok", "claude", "pi"])
  })

  it("shows one limit's server-authored window and stale state", () => {
    const renderer = render([quotaEntry([limit({ usedPercent: 37.5 })], "stale")])
    const trigger = renderer.getByTestId("community-machine-quota-m1")
    expect(text(trigger)).toBe("62.5%")
    expect(trigger).toHaveAttribute("aria-label", expect.stringContaining("Codex (automatic) 62.5% left, outdated"))
  })

  it("formats multi-decimal provider telemetry to at most one decimal place in summary and popover", () => {
    const cursorWeekly = limit({
      limitId: "cursor-weekly",
      productId: "cursor",
      productName: "Cursor",
      window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" },
      usedPercent: 8.102625608444,
    })
    const cursorFiveHour = limit({
      limitId: "cursor-five-hour",
      productId: "cursor",
      productName: "Cursor",
      window: { kind: "provider_defined", id: "five_hour", displayName: "Five Hour Limit Remaining" },
      usedPercent: 28.828197717667,
    })
    const cursorFull = limit({
      limitId: "cursor-secondary",
      productId: "cursor",
      productName: "Cursor",
      window: { kind: "provider_defined", id: "weekly-2", displayName: "Weekly Limit Remaining" },
      usedPercent: 0,
    })
    const renderer = render([quotaEntry([cursorWeekly, cursorFiveHour, cursorFull], "available", "cursor")])
    const trigger = renderer.getByTestId("community-machine-quota-m1")
    expect(text(trigger)).toBe("71.2%")
    expect(trigger).toHaveAttribute("aria-label", "Quota details: Cursor 71.2% left. 3 limits")
    fireEvent.click(trigger)
    const detail = renderer.getByTestId("community-machine-quota-detail-m1")
    expect(text(detail)).toContain("91.9% left")
    expect(text(detail)).toContain("71.2% left")
    expect(text(detail)).toContain("100% left")
    expect(text(detail)).not.toContain("91.897")
    expect(text(detail)).not.toContain("71.171")
  })

  it("never renders stored limits when a backend capability is unsupported", () => {
    const unsupportedLegacy: MachineBackendQuota = {
      ...quotaEntry([limit({ usedPercent: 40 })], "available", "antigravity"),
      capability: "unsupported",
    }
    const renderer = render([unsupportedLegacy])
    const trigger = renderer.getByTestId("community-machine-quota-m1")
    expect(text(trigger)).toBe("")
    expect(trigger).toHaveAttribute("aria-label", "Quota details: Antigravity. Usage limits not supported")
    fireEvent.click(trigger)
    const detail = renderer.getByTestId("community-machine-quota-detail-m1")
    expect(text(detail.querySelector('[data-quota-backend="antigravity"]')!)).toBe("AntigravityNot supported")
    expect(text(detail)).not.toContain("%")
  })

  it("exposes unavailable backend details alongside pending peers without inventing limits", () => {
    const pending = { ...quotaEntry([]), snapshot: { status: "pending" as const } }
    const unavailable = {
      ...quotaEntry([], "available", "cursor"),
      snapshot: { status: "error" as const, code: "unavailable" as const },
    }
    const renderer = render([pending, unavailable])
    const trigger = renderer.getByTestId("community-machine-quota-m1")
    expect(text(trigger)).toBe("")
    expect(trigger).toHaveAttribute("aria-label", "Quota details: Codex (automatic), Cursor. Checking usage limits…")
    expect(trigger).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(trigger)
    const detail = renderer.getByTestId("community-machine-quota-detail-m1")
    expect(text(detail.querySelector('[data-quota-backend="cursor"]')!)).toBe("CursorUnavailable")
    expect(text(detail.querySelector('[data-quota-backend="codex"]')!)).toBe("Codex (automatic)Checking…")
    expect(text(detail)).not.toMatch(/%|Resets|Updated/)
  })

  it("keeps an available backend with no reported limits visible in details", () => {
    const renderer = render([quotaEntry([], "available", "cursor")])
    fireEvent.click(renderer.getByTestId("community-machine-quota-m1"))
    const detail = renderer.getByTestId("community-machine-quota-detail-m1")
    expect(text(detail)).toContain("Cursor")
    expect(text(detail)).toContain("Unavailable")
    expect(text(detail)).not.toContain("%")
  })

  it("renders honest fixed-height placeholders for missing capability states", () => {
    const unavailable = render().getByRole("img", { name: "Usage limits unavailable" })
    expect(text(unavailable)).toBe("")
    expect(unavailable.querySelector("gauge-icon")).toBeInTheDocument()
    const unsupported = render([{
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "pi" },
      capability: "unsupported",
      runtimeState: "healthy",
      snapshot: { status: "pending" },
    }])
    const unsupportedTrigger = unsupported.getByRole("button", { name: /Usage limits not supported/ })
    expect(text(unsupportedTrigger)).toBe("")
    expect(unsupportedTrigger.querySelector("[data-provider-logo]")).toHaveAttribute(
      "data-provider-logo",
      "pi",
    )
    const pending = render([{
      scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "codex" },
      capability: "supported",
      runtimeState: "offline",
      snapshot: { status: "pending" },
    }]).getByRole("button", { name: /Checking usage limits…/ })
    expect(text(pending)).toBe("")
  })
})

it("shows explicit Codex sources in the summary while retaining legacy details", () => {
  const renderer = render([
    quotaEntry([limit({ usedPercent: 20 })], "available", "codex"),
    quotaEntry([limit({ usedPercent: 20 })], "available", "codex-app"),
    quotaEntry([limit({ usedPercent: 70 })], "available", "codex-cli"),
  ])
  const trigger = renderer.getByTestId("community-machine-quota-m1")
  expect(trigger).toHaveAttribute("aria-label", expect.stringContaining("Codex App 80% left"))
  expect(trigger).toHaveAttribute("aria-label", expect.stringContaining("Codex CLI 30% left"))
  expect(text(trigger)).toBe("80% 30%")
  expect([...trigger.querySelectorAll<HTMLElement>("[data-provider-logo]")]
    .map((node) => node.dataset.providerLogo))
    .toEqual(["codex-app", "codex-cli"])
  expect(trigger.querySelector('[title="Codex App: 80% left"]')).toBeInTheDocument()
  expect(trigger.querySelector('[title="Codex CLI: 30% left"]')).toBeInTheDocument()
  fireEvent.click(trigger)
  const detail = renderer.getByTestId("community-machine-quota-detail-m1")
  expect(text(detail.querySelector('[data-quota-backend="codex"]')!)).toContain("Codex (automatic)")
  expect(text(detail.querySelector('[data-quota-backend="codex-app"]')!)).toContain("Codex App")
  expect(text(detail.querySelector('[data-quota-backend="codex-cli"]')!)).toContain("Codex CLI")
})

it("does not use legacy quota for pending or unavailable explicit Codex sources", () => {
  const renderer = render([
    quotaEntry([limit({ usedPercent: 20 })], "available", "codex"),
    { ...quotaEntry([], "available", "codex-app"), snapshot: { status: "pending" } },
    { ...quotaEntry([], "available", "codex-cli"), snapshot: { status: "error", code: "unavailable" } },
  ])
  const trigger = renderer.getByTestId("community-machine-quota-m1")
  expect(text(trigger)).toBe("")
  expect(trigger).toHaveAttribute("aria-label", "Quota details: Codex App, Codex CLI. Checking usage limits…")
  fireEvent.click(trigger)
  const detail = renderer.getByTestId("community-machine-quota-detail-m1")
  expect(text(detail.querySelector('[data-quota-backend="codex"]')!)).toContain("80% left")
  expect(text(detail.querySelector('[data-quota-backend="codex-app"]')!)).toContain("Checking…")
  expect(text(detail.querySelector('[data-quota-backend="codex-cli"]')!)).toContain("Unavailable")
})

it("renders multi-group agy quota preferring primary Gemini pool in summary/headline while keeping secondary pool details", () => {
  const geminiFiveHour = limit({
    limitId: "gemini-5h",
    productId: "antigravity",
    productName: "Antigravity",
    modelId: "Gemini Models",
    window: { kind: "provider_defined", id: "5h", displayName: "Five Hour Limit Remaining" },
    usedPercent: 7.3,
    resetsAt: "2026-12-01T07:30:14.000Z",
  })
  const geminiWeekly = limit({
    limitId: "gemini-weekly",
    productId: "antigravity",
    productName: "Antigravity",
    modelId: "Gemini Models",
    window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" },
    usedPercent: 30.1,
    resetsAt: "2026-12-06T04:14:05.000Z",
  })
  const thirdPartyWeekly = limit({
    limitId: "3p-weekly",
    productId: "antigravity",
    productName: "Antigravity",
    modelId: "Claude and GPT models",
    window: { kind: "provider_defined", id: "weekly", displayName: "Weekly Limit Remaining" },
    usedPercent: 36.5,
    resetsAt: undefined,
  })
  const renderer = render([quotaEntry([geminiFiveHour, geminiWeekly, thirdPartyWeekly], "available", "agy")])
  const trigger = renderer.getByTestId("community-machine-quota-m1")
  expect(text(trigger)).toBe("69.9%")
  expect(trigger).toHaveAttribute(
    "aria-label",
    "Quota details: Antigravity CLI 69.9% left. 3 limits",
  )
  fireEvent.click(trigger)
  const detail = renderer.getByTestId("community-machine-quota-detail-m1")
  const agySection = detail.querySelector('[data-quota-backend="agy"]')!
  const sectionText = text(agySection)
  expect(sectionText).toContain("Weekly · Gemini Models")
  expect(sectionText).toContain("Gemini Models")
  expect(sectionText).toContain("Claude and GPT models")
  expect(sectionText).toContain("Weekly limit")
  expect(sectionText).toContain("5h limit")
  expect(sectionText).not.toContain("Five Hour Limit Remaining")
  expect(sectionText).not.toContain("Weekly Limit Remaining")
  expect(sectionText.indexOf("Weekly limit")).toBeLessThan(sectionText.indexOf("5h limit"))
  expect(sectionText).toContain("92.7% left")
  expect(sectionText).toContain("69.9% left")
  expect(sectionText).toContain("63.5% left")
  expect(sectionText).toContain("Reset unavailable")
  expect(sectionText).not.toContain("Model unavailable")
  expect(agySection.querySelectorAll("[data-quota-ring]")).toHaveLength(3)
})

it("renders 30-day daily quota history bars in Manage quota cards and lets users inspect a past day and return to Live", () => {
  const fiveHour = limit({
    limitId: "five-hour",
    productId: "claude",
    productName: "Claude",
    window: { kind: "rolling", durationSeconds: 18_000, displayName: "5-hour" },
    usedPercent: 42,
    resetsAt: "2026-12-01T18:00:00.000Z",
  })
  const weekly = limit({
    limitId: "weekly",
    productId: "claude",
    productName: "Claude",
    window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly" },
    usedPercent: 71,
    resetsAt: "2026-12-05T00:00:00.000Z",
  })
  const pastWeekly = limit({
    limitId: "weekly",
    productId: "claude",
    productName: "Claude",
    window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly" },
    usedPercent: 16,
  })
  const pastFiveHour = limit({
    limitId: "five-hour",
    productId: "claude",
    productName: "Claude",
    window: { kind: "rolling", durationSeconds: 18_000, displayName: "5-hour" },
    usedPercent: 85,
  })
  const claude: MachineBackendQuota = {
    ...quotaEntry([fiveHour, weekly], "available", "claude"),
    dailyHistory: [
      {
        day: "2026-11-29",
        planName: "Max",
        observedAt: "2026-11-29T21:14:00.000Z",
        limits: [pastFiveHour, pastWeekly],
      },
      {
        day: "2026-12-01",
        planName: "Max",
        observedAt: "2026-12-01T14:00:00.000Z",
        limits: [fiveHour, weekly],
      },
    ],
  }
  const renderer = render([claude])
  fireEvent.click(renderer.getByTestId("community-machine-quota-m1"))
  const detail = renderer.getByTestId("community-machine-quota-detail-m1")
  expect(text(detail)).toContain("30d daily history")

  // Prefers Weekly (84% left) over 5-hour (15% left) on the historical bar
  const pastBar = detail.querySelector('button[aria-label*="84% usage left"]') as HTMLButtonElement
  expect(pastBar).not.toBeNull()
  fireEvent.click(pastBar)
  expect(pastBar).toHaveAttribute("aria-pressed", "true")
  expect(text(detail)).toContain("84% left")
  expect(text(detail)).toContain("15% left")
  expect(text(detail)).toContain("Live")

  fireEvent.click(renderer.getByRole("button", { name: "Live" }))
  expect(pastBar).toHaveAttribute("aria-pressed", "false")
  expect(text(detail)).toContain("29% left")
  expect(text(detail)).toContain("58% left")
})

it("renders Outdated, No data, and empty history day copy when stale or unrecorded", () => {
  const fiveHour = limit({
    limitId: "five-hour",
    productId: "claude",
    productName: "Claude",
    window: { kind: "rolling", durationSeconds: 18_000, displayName: "5-hour" },
    usedPercent: 42,
  })
  const staleClaude: MachineBackendQuota = {
    ...quotaEntry([fiveHour], "stale", "claude"),
    dailyHistory: [
      {
        day: "2026-12-01",
        planName: "Max",
        observedAt: "2026-12-01T14:00:00.000Z",
        limits: [fiveHour],
      },
    ],
  }
  const renderer = render([staleClaude])
  fireEvent.click(renderer.getByTestId("community-machine-quota-m1"))
  const detail = renderer.getByTestId("community-machine-quota-detail-m1")
  expect(text(detail)).toContain("Outdated")

  const emptyDayBar = detail.querySelector('button[aria-label*="No data"]') as HTMLButtonElement
  expect(emptyDayBar).not.toBeNull()
  fireEvent.click(emptyDayBar)
  expect(text(detail)).toContain("No data")
  expect(text(detail)).toContain("No usage recorded for this day")
})

it("uses common_status_unavailable instead of pricing_action_unavailable for unavailable quota entries", () => {
  const unavailableClaude: MachineBackendQuota = {
    scope: { kind: "machine_backend", machineId: "m1", agentBackendId: "claude" },
    capability: "supported",
    runtimeState: "healthy",
    snapshot: { status: "error", code: "unavailable" },
  }
  const emptyCodex = quotaEntry([], "available", "codex")
  setLocale("ko")
  try {
    const renderer = render([unavailableClaude, emptyCodex])
    fireEvent.click(renderer.getByTestId("community-machine-quota-m1"))
    const detail = renderer.getByTestId("community-machine-quota-detail-m1")
    const rendered = text(detail)
    expect(common_status_unavailable()).toBe("확인할 수 없음") // cjk-fixture
    expect(rendered).toContain(common_status_unavailable())
    expect(rendered).not.toContain(pricing_action_unavailable())
    renderer.unmount()
  } finally {
    setLocale("en")
  }
})
