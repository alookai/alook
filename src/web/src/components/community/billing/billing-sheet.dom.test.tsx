import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BillingSummary } from "@alook/shared"
import { fireEvent, render } from "@/test/react-dom-harness"
import type { BillingController } from "@/hooks/community/use-billing"
import { ApiError } from "@/lib/errors"
import { BillingContent, BillingSheet } from "./billing-sheet"
import { buildCapacityLimitCopy, CapacityUpgradeStrip } from "./plan-upgrade-prompts"
import { captureAnalyticsBeaconEvents } from "@/test/analytics-test-helpers"

const analytics = vi.hoisted(() => ({ cta: vi.fn() }))
vi.mock("@/lib/analytics", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/analytics")>()
  return { ...original, trackPricingCtaClick: analytics.cta }
})

vi.mock("./billing-plan.module.css", () => ({ default: new Proxy({}, { get: (_target, key) => String(key) }) }))

vi.mock("@/components/community/shell/community-sheet", () => ({
  CommunitySheet: ({ open, children, footer }: { open: boolean; children: React.ReactNode; footer: React.ReactNode }) => open ? <div>{children}{footer}</div> : null,
}))

const priceFormat = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" })
const dateFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" })

const free: BillingSummary = {
  plan: { id: "free", displayName: "Free" }, isFounder: false, subscription: null,
  offers: [{ priceId: "price_a", plan: { id: "custom-tier", displayName: "Studio" }, botLimit: 10, machineLimit: 5, unitAmount: 2000, currency: "usd", interval: "month", intervalCount: 1 }],
}
function state(overrides: Partial<BillingController> = {}): BillingController {
  return { data: free, isCurrentRead: () => true, isPending: false, isError: false, isFetching: false, isBusy: false, returnFrom: null, polling: false, actionError: null, checkout: vi.fn(), portal: vi.fn(), cancelChange: vi.fn(), isCancelingChange: false, refresh: vi.fn(), ...overrides } as unknown as BillingController
}
function view(billing: BillingController) { return render(<BillingContent billing={billing} />) }

beforeEach(() => { analytics.cta.mockReset() })

describe("billing sheet", () => {
  it("keeps historical prices visible after a refresh error while payment actions remain unavailable", () => {
    const billing = state({ isError: true, isCurrentRead: () => false })
    const ui = view(billing)
    expect(ui.getByText(`${priceFormat.format(20)} USD / month`, { collapseWhitespace: false })).toBeInTheDocument()
    expect(ui.getByRole("alert")).toHaveTextContent("Couldn't refresh your plan")
    const choose = ui.getByRole("button", { name: "Choose Studio" })
    expect(choose).toBeDisabled()
    fireEvent.click(choose)
    expect(billing.checkout).not.toHaveBeenCalled()
    expect(billing.portal).not.toHaveBeenCalled()
    expect(ui.getByRole("button", { name: "Refresh status" })).toBeEnabled()
  })
  it("shows server offers without fixed plan IDs and sends only the selected price", () => {
    const billing = state()
    const ui = view(billing)
    expect(ui.queryByText("Up to 1 machine")).not.toBeInTheDocument()
    expect(
      ui.getByText((_text, el) => el?.tagName === "P" && el.textContent === "Up to 5 machines"),
    ).toBeInTheDocument()
    expect(ui.getByText(`${priceFormat.format(20)} USD / month`, { collapseWhitespace: false })).toBeInTheDocument()
    expect(ui.getByText((_text, element) => element?.tagName === "P" && element.textContent === "Up to 10 active bots")).toBeInTheDocument()
    expect(ui.getByRole("img", { name: "10 bot slots" })).toBeInTheDocument()
    fireEvent.click(ui.getByRole("button", { name: "Choose Studio" }))
    expect(billing.checkout).toHaveBeenCalledWith("price_a", false, "billing_sheet")
    expect(analytics.cta).not.toHaveBeenCalled()
  })
  it("shows Founder paid offers and requires explicit confirmation before checkout", () => {
    const billing = state({ data: { ...free, isFounder: true, plan: { id: "house", displayName: "House" }, offers: [...free.offers, { ...free.offers[0]!, priceId: "price_house", plan: { id: "house", displayName: "House" } }] } })
    const ui = view(billing)
    expect(ui.getByText("Founder")).toBeInTheDocument()
    expect(ui.getByText("Permanent House access")).toBeInTheDocument()
    expect(ui.getByRole("button", { name: "Choose House" })).toBeEnabled()
    fireEvent.click(ui.getByRole("button", { name: "Choose Studio" }))
    expect(ui.getByRole("alertdialog")).toHaveTextContent("permanently replaces Founder access")
    expect(billing.checkout).not.toHaveBeenCalled()
    fireEvent.click(ui.getByRole("button", { name: "Keep Founder" }))
    expect(billing.checkout).not.toHaveBeenCalled()
    fireEvent.click(ui.getByRole("button", { name: "Choose House" }))
    fireEvent.click(ui.getByRole("button", { name: "Continue to checkout" }))
    expect(billing.checkout).toHaveBeenCalledWith("price_house", true, "billing_sheet")
    expect(billing.portal).not.toHaveBeenCalled()
    expect(analytics.cta).toHaveBeenCalledWith({ plan_id: "house", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "founder", entry_point: "billing_sheet" })
  })
  it("keeps Founder while a payment is awaiting confirmation", () => {
    const ui = view(state({ data: { ...free, isFounder: true }, returnFrom: "checkout", polling: true }))
    expect(ui.getByRole("status")).toHaveTextContent("Waiting for payment confirmation")
    expect(ui.getByRole("button", { name: "Choose Studio" })).toBeDisabled()
  })
  it("shows delayed payment honestly and does not invite a second purchase", () => {
    const ui = view(state({ returnFrom: "checkout" }))
    expect(ui.getByRole("status")).toHaveTextContent("Payment confirmation hasn't arrived")
    expect(ui.getByRole("button", { name: "Choose Studio" })).toBeDisabled()
  })
  it("keeps canceled checkout state and deduplicates simultaneous read/action errors into one calm banner", () => {
    const billing = state({
      returnFrom: "cancel",
      isError: true,
      error: new ApiError("Something went wrong.", 503, undefined, "/api/community/billing", {
        kind: "server", code: "temporarily_unavailable", retryable: true, isJson: false, traceId: "req_billing_503",
      }),
      actionError: "Couldn't connect. Try another network.",
    })
    const ui = view(billing)
    expect(ui.getByRole("status")).toHaveTextContent("Checkout closed")
    const alerts = ui.getAllByRole("alert")
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent("Couldn't connect. Try another network.")
    expect(alerts[0]).not.toHaveTextContent("Ref:")
    expect(alerts[0]).not.toHaveClass("text-destructive")
    fireEvent.click(ui.getByRole("button", { name: "Try again" }))
    expect(billing.refresh).toHaveBeenCalledOnce()
  })

  it("renders classified query error copy without Ref when refresh fails with an ApiError", () => {
    const billing = state({
      isError: true,
      error: new ApiError("Couldn't connect. Try another network.", 403, undefined, "/api/community/billing", {
        kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false, traceId: "cf_ray_99",
      }),
    })
    const ui = view(billing)
    const alert = ui.getByRole("alert")
    expect(alert).toHaveTextContent("Couldn't connect. Try another network.")
    expect(alert).not.toHaveTextContent("Ref:")
    expect(ui.getByRole("button", { name: "Try again" })).toBeEnabled()
  })
  it("uses Portal for a subscriber and shows the confirmed next plan and date", () => {
    const billing = state({ data: { ...free, plan: { id: "house", displayName: "House" }, subscription: {
      plan: { id: "house", displayName: "House" }, status: "past_due", cancelAt: null,
      currentPeriodEnd: "2026-10-10T00:00:00Z", scheduledChange: { plan: free.offers[0]!.plan, effectiveAt: "2026-10-10T00:00:00Z" },
    } } })
    const ui = view(billing)
    expect(ui.getByText(/Changes to Studio on/)).toBeInTheDocument()
    expect(ui.getByText(/renewal payment needs attention/)).toBeInTheDocument()
    expect(ui.queryByRole("button", { name: "Choose Studio" })).toBeNull()
    fireEvent.click(ui.getByRole("button", { name: "Manage billing" }))
    expect(billing.portal).toHaveBeenCalledOnce()
  })
  it("keeps period-end cancellation separate from an immediate loss of access", () => {
    const ui = view(state({ data: { ...free, subscription: { plan: free.plan, status: "active", cancelAt: "2026-10-08T00:00:00Z", currentPeriodEnd: "2026-10-10T00:00:00Z", scheduledChange: null } } }))
    const expectedEnd = dateFormat.format(new Date("2026-10-08T00:00:00Z"))
    expect(ui.getByText(content => content.includes(`Ends ${expectedEnd}`), { collapseWhitespace: false })).toBeInTheDocument()
    expect(ui.queryByText(/Current period ends/)).toBeNull()
    expect(ui.getByText(/Your current access stays until then/)).toBeInTheDocument()
  })
  it("shows the billing period again after cancellation is revoked", () => {
    const ui = view(state({ data: { ...free, subscription: { plan: free.plan, status: "active", cancelAt: null, currentPeriodEnd: "2026-10-10T00:00:00Z", scheduledChange: null } } }))
    const expectedPeriodEnd = dateFormat.format(new Date("2026-10-10T00:00:00Z"))
    expect(ui.getByText(content => content.includes(`Current period ends ${expectedPeriodEnd}`), { collapseWhitespace: false })).toBeInTheDocument()
    expect(ui.queryByText(/Your current access stays until then/)).toBeNull()
  })

  it("lets a subscriber select another tier through the targeted Portal flow", () => {
    const billing = state({ data: { ...free, plan: { id: "house", displayName: "House" }, subscription: {
      plan: { id: "house", displayName: "House" }, status: "active", cancelAt: null, currentPeriodEnd: null, scheduledChange: null,
    } } })
    const ui = view(billing)
    expect(ui.getByRole("img", { name: "10 bot slots" })).toBeInTheDocument()
    fireEvent.click(ui.getByRole("button", { name: "Choose Studio" }))
    expect(billing.portal).toHaveBeenCalledWith("price_a")
    expect(billing.checkout).not.toHaveBeenCalled()
  })

  it("emits a fixed billing-sheet CTA payload for a known paid plan", () => {
    const studio = { ...free.offers[0]!, plan: { id: "studio", displayName: "Untrusted display name" } }
    const billing = state({ data: { ...free, offers: [studio] } })
    const ui = view(billing)
    fireEvent.click(ui.getByRole("button", { name: "Choose Untrusted display name" }))
    expect(analytics.cta).toHaveBeenCalledWith({ plan_id: "studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" })
  })

  it("does not send the current price back to Portal when a downgrade is scheduled", () => {
    const house = { id: "house", displayName: "House" }
    const billing = state({ data: { ...free, plan: house, offers: [...free.offers, { ...free.offers[0]!, priceId: "price_house", plan: house, botLimit: 40, unitAmount: 4000 }], subscription: {
      plan: house, status: "active", cancelAt: null, currentPeriodEnd: null,
      scheduledChange: { plan: free.offers[0]!.plan, effectiveAt: "2026-10-10T00:00:00Z" },
    } } })
    const ui = view(billing)
    expect(ui.getByRole("button", { name: "Scheduled" })).toBeDisabled()
    expect(ui.getByRole("button", { name: "Current plan" })).toBeDisabled()
    expect(billing.portal).not.toHaveBeenCalled()
    fireEvent.click(ui.getByRole("button", { name: "Keep current plan" }))
    expect(billing.cancelChange).toHaveBeenCalledOnce()
  })
  it("exposes unavailable offers without a dead purchase button", () => {
    const billing = state({ data: { ...free, offers: [] } })
    const ui = view(billing)
    expect(ui.getByText(/Paid plans are unavailable/)).toBeInTheDocument()
    expect(ui.queryByRole("button", { name: /Choose/ })).toBeNull()
    const contact = ui.getByRole("link", { name: "Contact us (opens in a new tab)" })
    expect(contact).toHaveAttribute("href", "/contact")
    expect(contact).toHaveAttribute("target", "_blank")
    expect(contact).toHaveAttribute("rel", "noopener noreferrer")
    fireEvent.click(contact)
    expect(billing.checkout).not.toHaveBeenCalled()
    expect(billing.portal).not.toHaveBeenCalled()
    expect(billing.refresh).not.toHaveBeenCalled()
    ui.rerender(<BillingContent billing={state({ data: undefined, isPending: true })} />)
    expect(ui.getByRole("link", { name: "Contact us (opens in a new tab)" })).toHaveAttribute("href", "/contact")
    const skeleton = ui.container.querySelector('[data-slot="billing-plans-skeleton"]')
    expect(skeleton).not.toBeNull()
    expect(skeleton).toHaveAttribute("role", "status")
    expect(skeleton).toHaveAttribute("aria-busy", "true")
  })
  it("renders localized return polling/refreshing notices, singular machine limit, and busy CTA label", () => {
    const singleMachineOffer = { ...free.offers[0]!, machineLimit: 1 }
    const ui = view(state({
      data: { ...free, offers: [singleMachineOffer] },
      returnFrom: "portal",
      polling: true,
      isBusy: true,
    }))
    expect(ui.getByText(/Refreshing your plan and billing status/)).toBeInTheDocument()
    expect(ui.container.textContent).toContain("1 machine")
    expect(ui.getByRole("button", { name: "Opening…" })).toBeDisabled()

    ui.rerender(<BillingContent billing={state({ data: free, returnFrom: "portal", polling: false })} />)
    expect(ui.getByText(/Your current plan is shown above/)).toBeInTheDocument()
  })
})

describe("upgrade prompt", () => {
  const studioOffer: BillingSummary["offers"][number] = {
    priceId: "price_studio",
    plan: { id: "studio", displayName: "Studio" },
    botLimit: 10,
    machineLimit: 5,
    unitAmount: 2000,
    currency: "usd",
    interval: "month",
    intervalCount: 1,
  }
  const houseOffer: BillingSummary["offers"][number] = {
    priceId: "price_house",
    plan: { id: "house", displayName: "House" },
    botLimit: 40,
    machineLimit: 10,
    unitAmount: 4000,
    currency: "usd",
    interval: "month",
    intervalCount: 1,
  }

  it("shows Free-tier upgrade options with live pricing and navigates on Upgrade plan", () => {
    const close = vi.fn(), plans = vi.fn()
    const ui = render(
      <BillingSheet
        open
        onOpenChange={close}
        limit={3}
        planId="free"
        planName="Free"
        offers={[studioOffer, houseOffer]}
        onViewPlan={plans}
      />,
    )
    expect(ui.getByText("Need more than 3 bots?")).toBeInTheDocument()
    expect(ui.getByText(/You're using all 3 bot slots on the Free plan/)).toBeInTheDocument()
    expect(ui.getByText("Studio")).toBeInTheDocument()
    expect(ui.getByText("$20/mo")).toBeInTheDocument()
    expect(ui.getByText("10 bots · 5 machines")).toBeInTheDocument()
    expect(ui.getByText("House")).toBeInTheDocument()
    expect(ui.getByText("$40/mo")).toBeInTheDocument()
    expect(ui.getByText("40 bots · 10 machines")).toBeInTheDocument()
    expect(plans).not.toHaveBeenCalled()
    fireEvent.click(ui.getByRole("button", { name: "Not now" }))
    expect(close).toHaveBeenCalledWith(false)
    expect(plans).not.toHaveBeenCalled()
    fireEvent.click(ui.getByRole("button", { name: "Upgrade plan" }))
    expect(plans).toHaveBeenCalledOnce()
  })

  it("shows only House for a Studio subscriber", () => {
    const ui = render(
      <BillingSheet
        open
        onOpenChange={vi.fn()}
        limit={10}
        planId="studio"
        planName="Studio"
        offers={[studioOffer, houseOffer]}
        onViewPlan={vi.fn()}
      />,
    )
    expect(ui.getByText("Need more than 10 bots?")).toBeInTheDocument()
    expect(ui.queryByText("Studio")).toBeNull()
    expect(ui.getByText("House")).toBeInTheDocument()
    expect(ui.getByRole("button", { name: "Upgrade plan" })).toBeInTheDocument()
  })

  it("explains top-tier and Founder ownership limits without promising an upgrade, and never claims highest plan when offers are empty", () => {
    const ui = render(<BillingSheet open onOpenChange={vi.fn()} limit={40} planId="house" planName="House" onViewPlan={vi.fn()} />)
    expect(ui.getByText("All 40 bot slots in use")).toBeInTheDocument()
    expect(ui.getByText(/You're on House, our highest plan, with 40 bot slots/)).toBeInTheDocument()
    expect(ui.getByRole("button", { name: "View plan" })).toBeInTheDocument()
    expect(ui.queryByRole("button", { name: "Upgrade plan" })).toBeNull()
    expect(ui.getByRole("button", { name: "Got it" })).toBeInTheDocument()

    ui.rerender(<BillingSheet open onOpenChange={vi.fn()} limit={10} planId="studio" planName="Studio" isFounder onViewPlan={vi.fn()} />)
    expect(ui.getByText("All 10 bot slots in use")).toBeInTheDocument()
    expect(ui.getByText(/You're on the Founder plan with 10 bot slots/)).toBeInTheDocument()
    expect(ui.queryByRole("button", { name: "Upgrade plan" })).toBeNull()

    ui.rerender(<BillingSheet open onOpenChange={vi.fn()} limit={3} planId="free" planName="Free" offers={[]} onViewPlan={vi.fn()} />)
    expect(ui.getByText("All 3 bot slots in use")).toBeInTheDocument()
    expect(ui.getByText("You're using all 3 bot slots on the Free plan. Delete an unused bot to free a slot.")).toBeInTheDocument()
    expect(ui.queryByText(/highest plan/i)).toBeNull()
    expect(ui.queryByRole("button", { name: "Upgrade plan" })).toBeNull()

    ui.rerender(<BillingSheet open onOpenChange={vi.fn()} limit={10} planId="studio" planName="Studio" offers={[]} onViewPlan={vi.fn()} />)
    expect(ui.getByText("You're using all 10 bot slots on the Studio plan. Delete an unused bot to free a slot.")).toBeInTheDocument()
    expect(ui.queryByText(/highest plan/i)).toBeNull()
  })

  it("renders the compact dashed CapacityUpgradeStrip with secondary keycap CTA, deduped offers, and top-tier suppression", () => {
    const onUpgrade = vi.fn()
    const houseYearly = { ...houseOffer, priceId: "price_house_yr", unitAmount: 40000, interval: "year" as const }
    const ui = render(
      <CapacityUpgradeStrip
        kind="bot"
        summary={{ limit: 3, ownedCount: 3, plan: { id: "free", displayName: "Free" }, isFounder: false }}
        onUpgrade={onUpgrade}
        testId="strip"
      />,
    )
    expect(ui.getByTestId("strip")).toHaveTextContent("3/3 bot slots full. Upgrade for up to 40 bots.")
    const cta = ui.getByRole("button", { name: "Upgrade plan" })
    expect(cta).toHaveAttribute("data-variant", "secondary")
    fireEvent.click(cta)
    expect(onUpgrade).toHaveBeenCalledOnce()

    ui.rerender(
      <CapacityUpgradeStrip
        kind="bot"
        summary={{ limit: 10, ownedCount: 10, plan: { id: "studio", displayName: "Studio" }, isFounder: false }}
        offers={[houseYearly, houseOffer]}
        onUpgrade={onUpgrade}
        testId="strip"
      />,
    )
    expect(ui.getByTestId("strip")).toHaveTextContent("10/10 bot slots full. Upgrade to House for 40 bots.")

    ui.rerender(<CapacityUpgradeStrip kind="machine" summary={{ limit: 1, ownedCount: 1, plan: { id: "free", displayName: "Free" }, isFounder: false }} onUpgrade={onUpgrade} testId="strip" />)
    expect(ui.getByTestId("strip")).toHaveTextContent("1/1 machine slot full. Upgrade for up to 10 machines.")

    ui.rerender(<CapacityUpgradeStrip kind="machine" summary={{ limit: 5, ownedCount: 5, plan: { id: "studio", displayName: "Studio" }, isFounder: false }} onUpgrade={onUpgrade} testId="strip" />)
    expect(ui.getByTestId("strip")).toHaveTextContent("5/5 machine slots full. Upgrade to House for 10 machines.")

    ui.rerender(<CapacityUpgradeStrip kind="bot" summary={{ limit: 3, ownedCount: 2, plan: { id: "free", displayName: "Free" }, isFounder: false }} onUpgrade={onUpgrade} testId="strip" />)
    expect(ui.queryByTestId("strip")).toBeNull()

    ui.rerender(<CapacityUpgradeStrip kind="bot" summary={{ limit: 40, ownedCount: 40, plan: { id: "house", displayName: "House" }, isFounder: false }} onUpgrade={onUpgrade} testId="strip" />)
    expect(ui.queryByTestId("strip")).toBeNull()

    ui.rerender(<CapacityUpgradeStrip kind="bot" summary={{ limit: 3, ownedCount: 3, plan: { id: "free", displayName: "Free" }, isFounder: true }} onUpgrade={onUpgrade} testId="strip" />)
    expect(ui.queryByTestId("strip")).toBeNull()

    ui.rerender(
      <CapacityUpgradeStrip
        kind="bot"
        summary={{ limit: 1, ownedCount: 1, plan: { id: "free", displayName: "Free" }, isFounder: false }}
        onUpgrade={onUpgrade}
        testId="strip"
      />,
    )
    expect(ui.getByTestId("strip")).toHaveTextContent("1/1 bot slot full. Upgrade for up to 40 bots.")
  })

  it("localizes singular, plural, reconnect, and unnamed-plan capacity copy cleanly", () => {
    const botOne = buildCapacityLimitCopy({
      kind: "bot",
      limit: 1,
      planId: "free",
      offers: [studioOffer],
    })
    expect(botOne.title).toBe("Need more than 1 bot?")
    expect(botOne.description).toContain("your 1 bot slot on your current plan")

    const machinePlural = buildCapacityLimitCopy({
      kind: "machine",
      limit: 5,
      planId: "studio",
      planName: "Studio",
      offers: [houseOffer],
    })
    expect(machinePlural.description).toContain("all 5 machine slots (online and offline) on the Studio plan")

    const reconnectPlural = buildCapacityLimitCopy({
      kind: "machine",
      reconnect: true,
      limit: 5,
      planId: "studio",
      planName: "Studio",
      offers: [houseOffer],
    })
    expect(reconnectPlural.description).toContain("All 5 online machine slots are in use on the Studio plan")

    const reconnectLocked = buildCapacityLimitCopy({
      kind: "machine",
      reconnect: true,
      limit: 1,
      planId: "free",
      offers: [],
    })
    expect(reconnectLocked.title).toBe("Your 1 online machine slot is in use")
    expect(reconnectLocked.description).toContain("Disconnect another machine before reconnecting this one.")
  })
})

it("binds a billing CTA to the community owner that handled the click", async () => {
  const client = new QueryClient()
  const registry = createCommunityDbRegistry(client, "billing-owner")
  const studio = { ...free.offers[0]!, plan: { id: "studio", displayName: "Studio" } }
  const billing = state({ data: { ...free, offers: [studio] } })
  const ui = render(<CommunityTestProvider client={client} registry={registry}><BillingContent billing={billing} /></CommunityTestProvider>)
  const offerArticle = ui.container.querySelector("article.offer")
  expect(offerArticle?.parentElement?.className).toContain("offerSlot")
  expect(offerArticle?.parentElement).toHaveClass("stagger-fade")
  fireEvent.click(ui.getByRole("button", { name: "Choose Studio" }))
  expect(analytics.cta).toHaveBeenCalledExactlyOnceWith({ plan_id: "studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "billing_sheet" }, expect.any(Function))
  const guard = analytics.cta.mock.calls[0][1]
  expect(() => guard()).not.toThrow()
  await registry.cleanup()
  expect(() => guard()).toThrow()
})

it("emits paywall.hit and paywall.upgrade_click for bot limit dialog and respects Privacy opt-out", async () => {
  const analytics = captureAnalyticsBeaconEvents()
  try {
    const ui = render(<BillingSheet open onOpenChange={vi.fn()} limit={3} planId="free" planName="Free" onViewPlan={vi.fn()} />)
    fireEvent.click(ui.getByRole("button", { name: "Upgrade plan" }))
    expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.target])).toEqual([
      ["interaction", "paywall.hit", "bot_limit", "limit_dialog"],
      ["interaction", "paywall.upgrade_click", "bot_limit", "view_plan"],
    ])

    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    ui.rerender(<BillingSheet open={false} onOpenChange={vi.fn()} limit={3} planId="free" planName="Free" onViewPlan={vi.fn()} />)
    ui.rerender(<BillingSheet open onOpenChange={vi.fn()} limit={3} planId="free" planName="Free" onViewPlan={vi.fn()} />)
    fireEvent.click(ui.getByRole("button", { name: "Upgrade plan" }))
    expect(await analytics.flushAndRead()).toEqual([])
  } finally {
    analytics.restore()
  }
})

it("emits paywall.upgrade_click for CapacityUpgradeStrip and respects Privacy opt-out", async () => {
  const analytics = captureAnalyticsBeaconEvents()
  try {
    const onUpgrade = vi.fn()
    const summary = { limit: 3, ownedCount: 3, isFounder: false, plan: { id: "free", displayName: "Free" } }
    const ui = render(
      <>
        <CapacityUpgradeStrip kind="bot" summary={summary} onUpgrade={onUpgrade} testId="bot-strip" />
        <CapacityUpgradeStrip kind="machine" summary={{ ...summary, limit: 1, ownedCount: 1 }} onUpgrade={onUpgrade} testId="machine-strip" />
      </>,
    )
    const buttons = ui.getAllByRole("button", { name: "Upgrade plan" })
    fireEvent.click(buttons[0]!)
    fireEvent.click(buttons[1]!)
    expect(onUpgrade).toHaveBeenCalledTimes(2)
    expect((await analytics.flushAndRead()).map((e) => [e.kind, e.name, e.surface, e.target])).toEqual([
      ["interaction", "paywall.upgrade_click", "bot_limit", "capacity_strip"],
      ["interaction", "paywall.upgrade_click", "machine_limit", "capacity_strip"],
    ])

    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    fireEvent.click(buttons[0]!)
    expect(await analytics.flushAndRead()).toEqual([])
  } finally {
    analytics.restore()
  }
})

it("opens the /contact link via Tauri opener instead of raw target=_blank in native clients", async () => {
  const openUrl = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(window, "__TAURI__", {
    value: { opener: { openUrl } },
    configurable: true,
    writable: true,
  })
  try {
    const ui = view(state())
    const link = ui.getByRole("link", { name: "Contact us (opens in a new tab)" }) as HTMLAnchorElement
    const click = new MouseEvent("click", { bubbles: true, cancelable: true })
    link.dispatchEvent(click)
    expect(click.defaultPrevented).toBe(true)
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(link.href)
  } finally {
    delete (window as Window & { __TAURI__?: unknown }).__TAURI__
  }
})

it("localizes multi-month, annual, multi-year, and fallback offer billing periods", () => {
  try {
    for (const locale of ["en", "zh-CN"] as const) {
      setLocale(locale, { reload: false })
      const baseOffer = free.offers[0]!
      const ui = view(
        state({
          data: {
            ...free,
            offers: [
              { ...baseOffer, priceId: "p_3m", interval: "month", intervalCount: 3 },
              { ...baseOffer, priceId: "p_1y", interval: "year", intervalCount: 1 },
              { ...baseOffer, priceId: "p_2y", interval: "year", intervalCount: 2 },
              { ...baseOffer, priceId: "p_1w", interval: "week" as never, intervalCount: 1 },
              { ...baseOffer, priceId: "p_2w", interval: "week" as never, intervalCount: 2 },
            ],
          },
        }),
      )
      expect(ui.container.textContent).toContain(m.community_billing_period_month_other({ count: 3 }))
      expect(ui.container.textContent).toContain(m.community_billing_period_year_one())
      expect(ui.container.textContent).toContain(m.community_billing_period_year_other({ count: 2 }))
      expect(ui.container.textContent).toContain("week")
      expect(ui.container.textContent).toContain("2 weeks")
      ui.unmount()
    }
    setLocale("en", { reload: false })
    const soloOffer = {
      ...free.offers[0]!,
      priceId: "p_solo",
      botLimit: 1,
      machineLimit: 1,
    }
    const soloUi = view(state({ data: { ...free, offers: [soloOffer] } }))
    expect(soloUi.container.textContent).toContain("Up to 1 active bot")
    expect(soloUi.container.textContent).toContain("Up to 1 machine")
    soloUi.unmount()
  } finally {
    setLocale("en", { reload: false })
  }
})
