import { createElement, type MouseEvent as ReactMouseEvent } from "react"
import { aroundEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
const mocks = vi.hoisted(() => ({ capture: vi.fn(), trackDownload: vi.fn() }))
vi.mock("@/lib/analytics", () => ({
  trackLandingCtaClicked: mocks.capture,
  trackDesktopDownloadClicked: mocks.trackDownload,
}))
vi.mock("./landing-page.module.css", () => ({ default: new Proxy({}, { get: (_target, key) => String(key) }) }))
vi.mock("./hero-section", () => ({ HeroSection: () => null }))
vi.mock("./homepage-faq", () => ({ HomepageFaq: () => null }))
vi.mock("./landing-reach-motion", () => ({ LandingReachMotion: () => null }))
vi.mock("./marketing-nav", () => ({ MarketingNav: () => null }))
vi.mock("./landing-shell-motion", () => ({ LandingShellMotion: () => null }))
vi.mock("./landing-footer", () => ({ LandingFooter: () => null }))
import { LandingPage, LandingPageShell } from "./landing-page"
import { CAMPAIGN_LANDING_PAGES } from "./campaign-landing-content"
import { MULTIPLAYER_AI_HERO } from "./multiplayer-ai-content"

beforeEach(() => {
  mocks.capture.mockReset()
  mocks.trackDownload.mockReset()
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} })
})
aroundEach(async run => {
  try { await run() }
  finally {
    try { await vi.dynamicImportSettled() }
    finally { vi.unstubAllGlobals() }
  }
})
describe("landing closing funnel entrance", () => {
  it.each([false, true])("captures the actual closing click for signed-in=%s before document navigation", isLoggedIn => {
    render(createElement("div", { onClick: (event: ReactMouseEvent) => event.preventDefault() },
      createElement(LandingPage, { isLoggedIn })))
    const heading = screen.getByRole("heading", { name: "Bring your team into the conversation" })
    const closing = heading.closest("section")!
    const anchor = within(closing).getByTestId("landing-closing-open")
    expect(closing).toHaveTextContent("Ready to share")
    expect(within(closing).getByRole("heading", { name: "Bring your team into the conversation" })).toBeVisible()
    expect(closing).toHaveTextContent("Connect your agent and invite a teammate.")
    expect(anchor).toHaveTextContent(isLoggedIn ? "Open Alook" : "Use Web")
    expect(within(closing).queryByRole("link", { name: /GitHub/i })).toBeNull()
    expect(anchor).toHaveAttribute("href", isLoggedIn ? "/c/me" : "/sign-in")
    expect(mocks.capture).not.toHaveBeenCalled()
    const event = new MouseEvent("click", { bubbles: true, cancelable: true })
    expect(event.defaultPrevented).toBe(false)
    fireEvent(anchor, event)
    expect(event.defaultPrevented).toBe(true)
    expect(mocks.capture).toHaveBeenCalledTimes(1)
    expect(mocks.capture).toHaveBeenCalledWith({ cta_name: isLoggedIn ? "closing_open_app" : "closing_get_started" }, expect.objectContaining({ type: "click", button: 0 }))

    if (!isLoggedIn) {
      const closingBadge = within(closing).getByTestId("landing-closing-benefit-note")
      expect(closingBadge).toHaveTextContent("Less setup")
      expect(closingBadge).toHaveAttribute("data-slot", "gold-badge")
      expect(closingBadge).toHaveAttribute("data-variant", "gold")
      const downloadBtn = within(closing).getByTestId("landing-closing-download")
      expect(downloadBtn).toHaveAttribute("aria-describedby", closingBadge.id)
      fireEvent.click(downloadBtn)
      expect(mocks.trackDownload).toHaveBeenCalledWith(expect.objectContaining({
        surface: "closing",
      }))
    }
  })

  it.each([
    {
      label: "multiplayer-ai",
      hero: MULTIPLAYER_AI_HERO,
      refHost: "multiplayer_ai_host",
      refWeb: "multiplayer_ai_web",
      badge: "Host local agents",
      webText: "Join or Chat on Web",
    },
    {
      label: "chatgpt-group-chat",
      hero: CAMPAIGN_LANDING_PAGES["chatgpt-group-chat"].hero,
      refHost: "chatgpt_group_chat_host",
      refWeb: "chatgpt_group_chat_web",
      badge: "Pair local Codex",
      webText: "Open Free Web Room",
    },
  ])(
    "attributes $label host download and web CTAs with ?ref params without altering / defaults",
    ({ hero, refHost, refWeb, badge, webText }) => {
      render(createElement("div", { onClick: (event: ReactMouseEvent) => event.preventDefault() },
        createElement(LandingPageShell, {
          isLoggedIn: false,
          hero: {
            ...hero,
            headline: "Campaign Hero",
          },
        })))
      const closing = screen.getByTestId("landing-closing")
      const downloadBtn = within(closing).getByTestId("landing-closing-download")
      expect(downloadBtn.getAttribute("href")).toMatch(new RegExp(`^/download\\?ref=${refHost}(?:#.+)?$`))
      expect(within(closing).getByTestId("landing-closing-benefit-note")).toHaveTextContent(badge)
      fireEvent.click(downloadBtn)
      expect(mocks.trackDownload).toHaveBeenCalledWith(expect.objectContaining({
        surface: refHost,
      }))

      const webLink = within(closing).getByTestId("landing-closing-open")
      expect(webLink).toHaveAttribute("href", `/sign-in?ref=${refWeb}`)
      expect(webLink).toHaveTextContent(webText)
      expect(webLink.className).toContain("min-h-11")
      fireEvent.click(webLink, { metaKey: true })
      expect(mocks.capture).toHaveBeenCalledWith(
        { cta_name: refWeb },
        expect.objectContaining({ type: "click", metaKey: true }),
      )
    },
  )

  it("supports primaryCtaMode='app' closing entrance with custom web CTA attribution", () => {
    render(createElement("div", { onClick: (event: ReactMouseEvent) => event.preventDefault() },
      createElement(LandingPageShell, {
        isLoggedIn: false,
        primaryCtaMode: "app",
        hero: {
          ...MULTIPLAYER_AI_HERO,
          headline: "Multiplayer AI",
        },
      })))
    const closing = screen.getByTestId("landing-closing")
    expect(within(closing).queryByTestId("landing-closing-download")).toBeNull()
    const openLink = within(closing).getByTestId("landing-closing-open")
    expect(openLink).toHaveAttribute("href", "/sign-in?ref=multiplayer_ai_web")
    fireEvent.click(openLink)
    expect(mocks.capture).toHaveBeenCalledWith(
      { cta_name: "multiplayer_ai_web" },
      expect.objectContaining({ type: "click", button: 0 }),
    )
  })
})
