import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { render, setupUser, waitFor } from "@/test/react-dom-harness"
import PricingClient from "./pricing-client"
import { renderToString } from "react-dom/server"
import "fake-indexeddb/auto"
import { clearAllPersistedCaches } from "@/lib/query-persister"

vi.mock("./pricing.module.css", () => ({ default: new Proxy({}, { get: (_target, key) => String(key) }) }))

const state = vi.hoisted(() => ({
  session: { data: null as null | { user: { id: string } }, isPending: false, error: null },
  search: new URLSearchParams(),
  suspendSearch: false,
  assign: vi.fn(), api: vi.fn(), checkout: vi.fn(), portal: vi.fn(), refresh: vi.fn(),
  billing: {} as Record<string, unknown>,
  landing: vi.fn(), pricingView: vi.fn(), pricingCta: vi.fn(),
}))
vi.mock("@/lib/auth-client", () => { const sessionSDK = { useSession: () => state.session }; return { ...sessionSDK, currentSessionViewer: () => { const value = sessionSDK.useSession(); return !value || value.isPending || value.error ? undefined : value.data?.user.id ?? null } } })
vi.mock("next/navigation", () => ({ useSearchParams: () => { if (state.suspendSearch) throw new Promise(() => {}); return state.search } }))
vi.mock("@/lib/api/client", () => ({ apiFetch: state.api }))
vi.mock("@/hooks/billing/use-public-billing", () => ({ usePublicBilling: () => ({ ...state.billing, checkout: state.checkout, portal: state.portal, refresh: state.refresh }) }))
vi.mock("@/lib/analytics", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/analytics")>()
  return { ...original, trackLandingCtaClicked: state.landing, trackPricingView: state.pricingView, trackPricingCtaClick: state.pricingCta }
})

const offers = [
  { plan: { id: "studio", displayName: "Studio" }, botLimit: 10, machineLimit: 5, priceId: "price_server_studio", unitAmount: 2000, currency: "usd", interval: "month", intervalCount: 1 },
  { plan: { id: "house", displayName: "House" }, botLimit: 40, machineLimit: 10, priceId: "price_server_house", unitAmount: 4000, currency: "usd", interval: "month", intervalCount: 1 },
]
const catalog = { free: { plan: { id: "free", displayName: "Free" }, botLimit: 3, machineLimit: 1 }, offers }
const free = { plan: catalog.free.plan, isFounder: false, subscription: null, offers }
const subscription = { plan: offers[0].plan, status: "active", currentPeriodEnd: null, cancelAt: null, scheduledChange: null }

afterEach(() => vi.unstubAllGlobals())

beforeEach(async () => {
  await clearAllPersistedCaches()
  const originalWindow = window
  vi.stubGlobal("window", new Proxy(originalWindow, {
    get: (target, key) => key === "location" ? new Proxy({}, {
      get: (_location, field) => field === "assign" ? state.assign : Reflect.get(originalWindow.location, field, originalWindow.location),
    }) : Reflect.get(target, key, target),
  }))
  vi.clearAllMocks()
  state.session = { data: null, isPending: false, error: null }
  state.suspendSearch = false
  state.search = new URLSearchParams()
  state.api.mockResolvedValue(catalog)
  state.billing = { data: undefined, isCurrentRead: () => true, isPending: false, isBusy: false, isError: false, actionError: null }
})

it("sends guests to sign-in with a valid selected plan preserved", async () => {
  const view = render(<PricingClient />)
  const button = view.getByRole("button", { name: "Choose Studio" })
  await waitFor(() => expect(button).toBeEnabled())
  await setupUser().click(button)
  const url = new URL(state.assign.mock.calls[0][0], "https://alook.ai")
  expect(url.pathname).toBe("/sign-in")
  expect(state.landing).toHaveBeenCalledWith({ cta_name: "pricing_get_started" }, url.pathname + url.search)
  expect(url.searchParams.get("redirect")).toBe("/pricing?plan=studio")
  expect(state.checkout).not.toHaveBeenCalled()
  expect(state.pricingCta).toHaveBeenCalledWith({ plan_id: "studio", cta_action: "choose_plan", auth_state: "guest", current_plan: "none", entry_point: "pricing_page" })
})

it("opens the free product with document navigation rather than leaving public trackers alive", async () => {
  state.session.data = { user: { id: "buyer" } }
  state.billing.data = free
  const view = render(<PricingClient />)
  const button = view.getByRole("button", { name: "Open Alook" })
  await waitFor(() => expect(button).toBeEnabled())
  await setupUser().click(button)
  expect(state.assign).toHaveBeenCalledWith("/c/me/bots")
})

it("preserves selected plan after sign-in without automatically starting payment", async () => {
  state.session.data = { user: { id: "buyer" } }
  state.billing.data = free
  state.search = new URLSearchParams({ plan: "studio", priceId: "price_attacker" })
  const view = render(<PricingClient />)
  expect(await view.findByText("Studio selected. Choose it below to continue.")).toBeInTheDocument()
  expect(state.checkout).not.toHaveBeenCalled()
  await waitFor(() => expect(view.getByRole("button", { name: "Choose Studio" })).toBeEnabled())
  await setupUser().click(view.getByRole("button", { name: "Choose Studio" }))
  expect(state.checkout).toHaveBeenCalledWith("price_server_studio", false, "pricing_page")
  expect(state.pricingCta).toHaveBeenCalledWith({ plan_id: "studio", cta_action: "choose_plan", auth_state: "signed_in", current_plan: "free", entry_point: "pricing_page" })
})

it("uses the authenticated offer price and Portal for subscription changes", async () => {
  state.session.data = { user: { id: "subscriber" } }
  state.billing.data = { ...free, plan: offers[0].plan, subscription, offers: [offers[0], { ...offers[1], priceId: "price_current_house" }] }
  const view = render(<PricingClient />)
  const houseButton = view.getByRole("button", { name: "Choose House" })
  await waitFor(() => expect(houseButton).toBeEnabled())
  await setupUser().click(houseButton)
  expect(state.portal).toHaveBeenCalledWith("price_current_house")
  expect(state.checkout).not.toHaveBeenCalled()
  expect(view.getByRole("button", { name: "Current plan" })).toBeDisabled()
  await setupUser().click(view.getByRole("button", { name: "Manage cancellation" }))
  expect(state.portal).toHaveBeenLastCalledWith()
  expect(state.pricingCta).toHaveBeenLastCalledWith({ plan_id: "free", cta_action: "manage_cancellation", auth_state: "signed_in", current_plan: "studio", entry_point: "pricing_page" })
})

it.each(["Studio", "House"])("requires explicit Founder confirmation for %s", async (name) => {
  state.session.data = { user: { id: "founder" } }
  state.billing.data = { ...free, plan: offers[1].plan, isFounder: true }
  const view = render(<PricingClient />)
  const user = setupUser()
  await waitFor(() => expect(view.getByRole("button", { name: `Choose ${name}` })).toBeEnabled())
  await user.click(view.getByRole("button", { name: `Choose ${name}` }))
  expect(await view.findByRole("alertdialog")).toHaveTextContent("permanently replaces Founder access")
  expect(state.checkout).not.toHaveBeenCalled()
  await user.click(view.getByRole("button", { name: "Keep Founder" }))
  await waitFor(() => expect(view.queryByRole("alertdialog")).not.toBeInTheDocument())
  expect(state.checkout).not.toHaveBeenCalled()
  await user.click(view.getByRole("button", { name: `Choose ${name}` }))
  await user.click(view.getByRole("button", { name: "Continue to checkout" }))
  expect(state.checkout).toHaveBeenCalledTimes(1)
  expect(state.checkout).toHaveBeenCalledWith(offers.find((offer) => offer.plan.displayName === name)!.priceId, true, "pricing_page")
  expect(state.portal).not.toHaveBeenCalled()
})

it("disables scheduled changes", async () => {
  state.session.data = { user: { id: "subscriber" } }
  state.billing.data = { ...free, plan: offers[1].plan, subscription: { ...subscription, plan: offers[1].plan, scheduledChange: { plan: offers[0].plan, effectiveAt: "2027-01-01T00:00:00Z" } } }
  const view = render(<PricingClient />)
  expect(await view.findByRole("button", { name: "Scheduled" })).toBeDisabled()
})

it("fails closed on a catalog error and supports retry", async () => {
  state.api.mockRejectedValueOnce(new Error("offline"))
  const view = render(<PricingClient />)
  expect(await view.findByRole("alert")).toHaveTextContent("Couldn't load plans")
  expect(view.getByRole("link", { name: "Contact us" })).toHaveAttribute("href", "/contact")
  expect(view.getByTestId("pricing-choose-studio")).toBeDisabled()
  await setupUser().click(view.getByRole("button", { name: "Try again" }))
  await waitFor(() => expect(view.getByRole("button", { name: "Choose Studio" })).toBeEnabled())
})

it("retains the focused public Contact node when a pending anonymous session confirms over a catalog error", async () => {
  state.session.isPending = true
  state.api.mockRejectedValue(new Error("catalog unavailable"))
  const view = render(<PricingClient />)
  await view.findByRole("alert")
  expect(view.getByTestId("pricing-choose-free")).toHaveTextContent("Start free")
  expect(view.getByTestId("pricing-choose-free")).toHaveAttribute("aria-busy", "true")
  expect(view.getByTestId("pricing-choose-free")).toBeDisabled()
  const contact = view.getByRole("link", { name: "Contact us" })
  contact.focus()
  expect(document.activeElement).toBe(contact)
  state.session = { data: null, isPending: false, error: null }
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByTestId("pricing-choose-free")).not.toHaveAttribute("aria-busy"))
  expect(view.getByTestId("pricing-choose-free")).toHaveTextContent("Start free")
  expect(view.getByRole("link", { name: "Contact us" })).toBe(contact)
  expect(contact.isConnected).toBe(true)
  expect(document.activeElement).toBe(contact)
  expect(contact).toHaveAttribute("href", "/contact")
  expect(view.getByTestId("pricing-choose-free")).toBeDisabled()
  expect(state.checkout).not.toHaveBeenCalled()
  expect(state.portal).not.toHaveBeenCalled()
})

it("does not invent purchasable offers when the catalog is empty", async () => {
  state.api.mockResolvedValue({ ...catalog, offers: [] })
  state.search = new URLSearchParams({ plan: "unknown" })
  const view = render(<PricingClient />)
  await waitFor(() => expect(view.getByRole("button", { name: "Start free" })).toBeEnabled())
  expect(view.getAllByRole("button", { name: "Unavailable" })).toHaveLength(2)
  expect(view.queryByText(/selected/)).not.toBeInTheDocument()
})

it.each([false, true])("keeps free document navigation with a validated empty paid catalog, signed-in=%s", async signedIn => {
  state.api.mockResolvedValue({ ...catalog, offers: [] })
  if (signedIn) {
    state.session.data = { user: { id: "buyer" } }
    state.billing.data = { ...free, offers: [] }
  }
  const view = render(<PricingClient />)
  const action = await view.findByRole("button", { name: signedIn ? "Open Alook" : "Start free" })
  await waitFor(() => expect(action).toBeEnabled())
  expect(view.getAllByRole("button", { name: "Unavailable" })).toHaveLength(2)
  await setupUser().click(action)
  expect(state.assign).toHaveBeenCalledExactlyOnceWith(signedIn ? "/c/me/bots" : "/sign-in?redirect=%2Fc%2Fme%2Fbots")
  expect(state.checkout).not.toHaveBeenCalled()
  expect(state.portal).not.toHaveBeenCalled()
  expect(state.pricingCta).toHaveBeenCalledExactlyOnceWith({ plan_id: "free", cta_action: signedIn ? "open_app" : "start_free", auth_state: signedIn ? "signed_in" : "guest", current_plan: signedIn ? "free" : "none", entry_point: "pricing_page" })
})

it("does not allow stale public prices to initiate purchase when account loading failed", async () => {
  state.session.data = { user: { id: "buyer" } }
  state.billing = { ...state.billing, isError: true }
  const view = render(<PricingClient />)
  await view.findByRole("alert")
  expect(view.getByTestId("pricing-choose-studio")).toBeDisabled()
  expect(state.checkout).not.toHaveBeenCalled()
})

it("emits one pricing view across rerenders and a session-key change", async () => {
  const view = render(<PricingClient />)
  await waitFor(() => expect(state.pricingView).toHaveBeenCalledWith({ auth_state: "guest", current_plan: "none" }))
  view.rerender(<PricingClient />)
  state.session.data = { user: { id: "buyer" } }
  state.billing.data = free
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByText("Your current plan: Free.")).toBeInTheDocument())
  expect(state.pricingView).toHaveBeenCalledTimes(1)
})

it("uses fixed CTA actions instead of deriving analytics from button labels", async () => {
  const guest = render(<PricingClient />)
  const startFree = guest.getByRole("button", { name: "Start free" })
  await waitFor(() => expect(startFree).toBeEnabled())
  await setupUser().click(startFree)
  expect(state.pricingCta).toHaveBeenLastCalledWith({ plan_id: "free", cta_action: "start_free", auth_state: "guest", current_plan: "none", entry_point: "pricing_page" })
  guest.unmount()
  vi.clearAllMocks()
  state.session.data = { user: { id: "buyer" } }
  state.billing.data = free
  const signed = render(<PricingClient />)
  const openAlook = signed.getByRole("button", { name: "Open Alook" })
  await waitFor(() => expect(openAlook).toBeEnabled())
  await setupUser().click(openAlook)
  expect(state.pricingCta).toHaveBeenLastCalledWith({ plan_id: "free", cta_action: "open_app", auth_state: "signed_in", current_plan: "free", entry_point: "pricing_page" })
})


it("shows machine and bot allowances supplied by the catalog with plain-English FAQ and no-markup copy", async () => {
  state.api.mockResolvedValue({ ...catalog, offers: [{ ...offers[0], machineLimit: 7 }, offers[1]] })
  const ui = render(<PricingClient />)
  expect(await ui.findByText((_text, el) => el?.tagName === "P" && el.textContent === "Up to 7 machines")).toBeInTheDocument()
  expect(ui.getByText((_text, el) => el?.tagName === "P" && el.textContent === "Up to 1 machine")).toBeInTheDocument()
  expect(ui.getByText((_text, el) => el?.tagName === "P" && el.textContent === "Up to 3 AI agents")).toBeInTheDocument()
  const subline = ui.getByText("People and rooms are always free. Pay only for more AI agents or machines — zero token markup.")
  expect(subline).toBeInTheDocument()
  expect((subline.textContent ?? "").trim().split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(20)
  expect(ui.getByText("Zero per-seat fees. Zero token markup.")).toBeInTheDocument()
  expect(ui.getByText("Unlimited servers & members")).toBeInTheDocument()
  expect(ui.getByText("Any human ↔ any bot")).toBeInTheDocument()
  expect(ui.getByText("Remote local agents")).toBeInTheDocument()
  expect(ui.getByText("Reach agents in other apps, alerts & schedules")).toBeInTheDocument()
  expect(ui.getByText(/Free \(\$0\) gives 3 agents \/ 1 machine/)).toBeInTheDocument()
})


it("renders the pricing document even while search parameters suspend", () => {
  state.suspendSearch = true
  const html = renderToString(<PricingClient />)
  const document = new DOMParser().parseFromString(html, "text/html")
  expect(document.querySelectorAll("h1")).toHaveLength(1)
  expect(document.querySelector("h1")?.textContent).toBe("Choose the right space for your AI agents")
  expect(document.querySelector('h1 [data-slot="hand-accent"]')?.textContent).toBe("space")
  expect(document.body.textContent).toContain("Does Alook charge extra for AI model usage?")
  expect(document.querySelectorAll("article")).toHaveLength(3)
  expect(document.querySelectorAll("article.stagger-enter")).toHaveLength(3)
  expect(document.querySelectorAll("ul li.stagger-enter")).toHaveLength(4)
  expect(document.querySelectorAll("button[data-testid^=\"pricing-choose-\"]:disabled")).toHaveLength(3)
  expect(state.checkout).not.toHaveBeenCalled()
})

it("keeps PricingDetails DOM nodes mounted across pending -> guest -> signed-in -> account switch without remounting", async () => {
  state.session = { data: null, isPending: true, error: null }
  const view = render(<PricingClient />)
  const plans = view.getByRole("region", { name: "Alook plans" })
  const articles = Array.from(view.container.querySelectorAll("article"))
  const buttons = [
    view.getByTestId("pricing-choose-free"),
    view.getByTestId("pricing-choose-studio"),
    view.getByTestId("pricing-choose-house"),
  ]

  state.session = { data: null, isPending: false, error: null }
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByRole("button", { name: "Start free" })).toBeEnabled())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)
  expect(plans.isConnected).toBe(true)
  expect(Array.from(view.container.querySelectorAll("article"))).toEqual(articles)
  expect(buttons.every((btn) => btn.isConnected)).toBe(true)

  state.session = { data: { user: { id: "buyer" } }, isPending: false, error: null }
  state.billing.data = free
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByRole("button", { name: "Open Alook" })).toBeEnabled())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)
  expect(Array.from(view.container.querySelectorAll("article"))).toEqual(articles)
  expect(buttons.every((btn) => btn.isConnected)).toBe(true)

  state.session = { data: { user: { id: "founder" } }, isPending: false, error: null }
  state.billing.data = { ...free, plan: offers[1].plan, isFounder: true }
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByText(/Your Founder plan includes permanent House access/)).toBeInTheDocument())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)
  expect(buttons.every((btn) => btn.isConnected)).toBe(true)
})

it("survives Chrome-Translate-style text-node wrapping across session resolve, Founder toggle, and catalog limits without removeChild errors", async () => {
  state.session = { data: null, isPending: true, error: null }
  const view = render(<PricingClient />)
  await waitFor(() => expect(view.getByText((_text, el) => el?.tagName === "P" && el.textContent === "Up to 1 machine")).toBeInTheDocument())

  // Simulate Chrome Translate replacing text nodes inside spans/buttons/dd with wrapper elements.
  const wrapTextNodes = (root: Element) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes: Text[] = []
    let current = walker.nextNode()
    while (current) {
      if (current.textContent?.trim()) nodes.push(current as Text)
      current = walker.nextNode()
    }
    for (const node of nodes) {
      const parent = node.parentNode
      if (!parent || (parent instanceof HTMLElement && parent.dataset.translated === "true")) continue
      const wrapper = document.createElement("span")
      wrapper.dataset.translated = "true"
      parent.replaceChild(wrapper, node)
      wrapper.appendChild(node)
    }
  }
  const plans = view.getByRole("region", { name: "Alook plans" })
  wrapTextNodes(view.container)

  state.session = { data: null, isPending: false, error: null }
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByTestId("pricing-choose-free")).toBeEnabled())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)

  state.session = { data: { user: { id: "founder" } }, isPending: false, error: null }
  state.billing.data = { ...free, plan: offers[1].plan, isFounder: true }
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByText(/Your Founder plan includes permanent House access/)).toBeInTheDocument())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)

  state.session = { data: { user: { id: "buyer" } }, isPending: false, error: null }
  state.billing.data = free
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.getByText("Your current plan: Free.")).toBeInTheDocument())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)
})

it("closes an open Founder confirmation dialog when the active account changes without unmounting PricingDetails", async () => {
  state.session = { data: { user: { id: "founder" } }, isPending: false, error: null }
  state.billing.data = { ...free, plan: offers[1].plan, isFounder: true }
  const view = render(<PricingClient />)
  const plans = view.getByRole("region", { name: "Alook plans" })
  await waitFor(() => expect(view.getByRole("button", { name: "Choose Studio" })).toBeEnabled())
  await setupUser().click(view.getByRole("button", { name: "Choose Studio" }))
  expect(await view.findByRole("alertdialog")).toHaveTextContent("permanently replaces Founder access")

  state.session = { data: { user: { id: "buyer" } }, isPending: false, error: null }
  state.billing.data = free
  view.rerender(<PricingClient />)
  await waitFor(() => expect(view.queryByRole("alertdialog")).not.toBeInTheDocument())
  expect(view.getByRole("region", { name: "Alook plans" })).toBe(plans)
  expect(plans.isConnected).toBe(true)
})
