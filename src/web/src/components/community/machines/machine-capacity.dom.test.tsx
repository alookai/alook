import { describe, expect, it, vi } from "vitest"
import type { BillingOffer } from "@alook/shared"
import { render, setupUser } from "@/test/react-dom-harness"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import { MachineCapacityUsage, MachineLimitDialog } from "./machine-capacity"

const summary = { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 5, onlineCount: 1 }
const offers: BillingOffer[] = [
  { priceId: "price_studio", plan: { id: "studio", displayName: "Studio" }, botLimit: 10, machineLimit: 5, unitAmount: 2000, currency: "usd", interval: "month", intervalCount: 1 },
  { priceId: "price_house", plan: { id: "house", displayName: "House" }, botLimit: 40, machineLimit: 10, unitAmount: 4000, currency: "usd", interval: "month", intervalCount: 1 },
]

describe("Machine capacity", () => {
  it("shows inline machine quota, separates online use from owned total, and opens billing", async () => {
    const viewPlan = vi.fn()
    const view = render(<MachineCapacityUsage summary={summary} onViewPlan={viewPlan} />)
    const user = setupUser()
    const trigger = view.getByRole("button", { name: "Online machines: 1 of 1 allowed, 5 owned, Free plan" })
    expect(trigger).toHaveTextContent("5/1 machines· Free")
    await user.click(trigger)
    expect(view.getByText("5 machines owned")).toBeInTheDocument()
    expect(view.getByLabelText("1 of 1 online machine slots used")).toBeInTheDocument()
    expect(view.container.querySelector('[pathLength="100"]')).toHaveAttribute("stroke-dasharray", "100 100")
    await user.click(view.getByRole("button", { name: "View plan" }))
    expect(viewPlan).toHaveBeenCalledOnce()
  })
  it("matches trigger ring to owned/limit even when offline, shows Founder allowance, and handles zero/loading", () => {
    const view = render(<MachineCapacityUsage summary={{ ...summary, ownedCount: 1, onlineCount: 0 }} onViewPlan={vi.fn()} />)
    expect(view.getByRole("button", { name: /Free plan/ })).toHaveTextContent("1/1 machine· Free")
    expect(view.container.querySelector('[pathLength="100"]')).toHaveAttribute("stroke-dasharray", "100 100")
    view.rerender(<MachineCapacityUsage summary={{ ...summary, isFounder: true, limit: 10, ownedCount: 2, onlineCount: 0 }} onViewPlan={vi.fn()} />)
    expect(view.getByRole("button", { name: /Founder plan/ })).toHaveTextContent("2/10 machines· Founder")
    expect(view.container.querySelector('[pathLength="100"]')).toHaveAttribute("stroke-dasharray", "20 100")
    view.rerender(<MachineCapacityUsage summary={{ ...summary, isFounder: true, limit: 10, ownedCount: 0, onlineCount: 0 }} onViewPlan={vi.fn()} />)
    expect(view.container.querySelector('[pathLength="100"]')).toHaveAttribute("stroke-dasharray", "0 100")
    view.rerender(<MachineCapacityUsage summary={null} onViewPlan={vi.fn()} />)
    expect(view.getByRole("button", { name: "Online machines loading" })).toBeDisabled()
  })
  it("shows upgrade tiers for Free connect and closes before opening plans", async () => {
    const close = vi.fn(), viewPlan = vi.fn()
    const view = render(<MachineLimitDialog open onOpenChange={close} onViewPlan={viewPlan} limit={1} planId="free" planName="Free" offers={offers} />)
    expect(view.getByText("Need more than 1 machine?")).toBeInTheDocument()
    expect(view.getByText(/your 1 machine slot on the Free plan — offline machines count too/)).toBeInTheDocument()
    expect(view.getByText("Studio")).toBeInTheDocument()
    expect(view.getByText("5 machines")).toBeInTheDocument()
    expect(view.getByText("Includes 10 bots")).toBeInTheDocument()
    expect(view.getByText("House")).toBeInTheDocument()
    expect(view.getByText("10 machines")).toBeInTheDocument()
    await setupUser().click(view.getByRole("button", { name: "Upgrade plan" }))
    expect(close).toHaveBeenCalledWith(false)
    expect(viewPlan).toHaveBeenCalledOnce()
  })
  it("explains online capacity for a reconnect instead of asking to delete records", () => {
    const view = render(<MachineLimitDialog open reconnect onOpenChange={vi.fn()} onViewPlan={vi.fn()} limit={1} planId="free" planName="Free" offers={offers} />)
    expect(view.getByText(/Your 1 online machine slot is in use on the Free plan/)).toBeInTheDocument()
    expect(view.queryByText(/offline machines count too/i)).not.toBeInTheDocument()
  })
  it("dismisses without navigating on Studio and suppresses upsell on House/Founder", async () => {
    const close = vi.fn(), viewPlan = vi.fn()
    const view = render(<MachineLimitDialog open onOpenChange={close} onViewPlan={viewPlan} limit={5} planId="studio" planName="Studio" offers={offers} />)
    expect(view.queryByText("Studio")).toBeNull()
    expect(view.getByText("House")).toBeInTheDocument()
    await setupUser().click(view.getByRole("button", { name: "Not now" }))
    expect(close).toHaveBeenCalledWith(false)
    expect(viewPlan).not.toHaveBeenCalled()

    view.rerender(<MachineLimitDialog open onOpenChange={close} onViewPlan={viewPlan} limit={10} planId="house" planName="House" offers={offers} />)
    expect(view.getByText("All 10 machine slots in use")).toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Upgrade plan" })).toBeNull()
    expect(view.getByRole("button", { name: "View plan" })).toBeInTheDocument()
    expect(view.getByRole("button", { name: "Got it" })).toBeInTheDocument()

    view.rerender(<MachineLimitDialog open onOpenChange={close} onViewPlan={viewPlan} limit={1} planId="free" planName="Free" offers={[]} />)
    expect(view.getByText("Your 1 machine slot is in use")).toBeInTheDocument()
    expect(view.queryByText(/highest plan/i)).toBeNull()
    expect(view.queryByRole("button", { name: "Upgrade plan" })).toBeNull()
  })
  it("emits paywall.hit and paywall.upgrade_click for machine limit dialog and respects Privacy opt-out", async () => {
    resetAnalyticsFoundationForTests()
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    const sendBeacon = vi.fn<(url: string, data?: BodyInit | null) => boolean>(() => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, writable: true, value: sendBeacon })

    const view = render(<MachineLimitDialog open onOpenChange={vi.fn()} onViewPlan={vi.fn()} limit={1} planId="free" planName="Free" offers={offers} />)
    await setupUser().click(view.getByRole("button", { name: "Upgrade plan" }))
    flushAnalyticsEvents()
    const batch = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as { events: Array<Record<string, unknown>> }
    expect(batch.events.map((e) => [e.kind, e.name, e.surface, e.target])).toEqual([
      ["interaction", "paywall.hit", "machine_limit", "limit_dialog"],
      ["interaction", "paywall.upgrade_click", "machine_limit", "view_plan"],
    ])

    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    view.rerender(<MachineLimitDialog open={false} onOpenChange={vi.fn()} onViewPlan={vi.fn()} limit={1} planId="free" planName="Free" offers={offers} />)
    view.rerender(<MachineLimitDialog open onOpenChange={vi.fn()} onViewPlan={vi.fn()} limit={1} planId="free" planName="Free" offers={offers} />)
    await setupUser().click(view.getByRole("button", { name: "Upgrade plan" }))
    flushAnalyticsEvents()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    document.cookie = "alook_analytics_consent=; Max-Age=0; Path=/"
    resetAnalyticsFoundationForTests()
  })

  it("hides machine unit and plan name below sm while keeping compact ratio and full aria-label", () => {
    const view = render(<MachineCapacityUsage summary={{ ...summary, ownedCount: 2, limit: 3 }} onViewPlan={vi.fn()} />)
    const trigger = view.getByRole("button", { name: "Online machines: 1 of 3 allowed, 2 owned, Free plan" })
    expect(trigger).toHaveClass("max-w-full", "min-w-0")
    expect(trigger.textContent).toContain("2/3")
    expect(view.getByText("machines")).toHaveClass("hidden", "sm:inline")
    expect(view.getByText("· Free")).toHaveClass("hidden", "sm:inline")
  })
})
