import React from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  track: vi.fn(),
  armFirstHumanMessageActivation: vi.fn(),
  bindPendingFirstHumanMessageAccount: vi.fn(),
  clearUnboundFirstHumanMessageActivation: vi.fn(),
  pathname: "/c/invite/tok-invite" as string | null,
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => mocks.pathname,
}))
vi.mock("@/lib/product-analytics", () => ({
  captureProductAnalytics: mocks.track,
  armFirstHumanMessageActivation: mocks.armFirstHumanMessageActivation,
  bindPendingFirstHumanMessageAccount: mocks.bindPendingFirstHumanMessageAccount,
  clearUnboundFirstHumanMessageActivation: mocks.clearUnboundFirstHumanMessageActivation,
}))
vi.mock("./invite-accept-client", () => ({
  InviteAcceptClient: ({ token }: { token: string }) => <div data-testid="invite-client">{token}</div>,
}))

import InviteShellPage, { metadata } from "./page"
import { InviteShellFrame } from "./invite-shell-frame"
import { brand_title } from "#paraglide/messages/brand_title"

beforeEach(() => {
  vi.clearAllMocks()
  sessionStorage.clear()
  localStorage.clear()
  mocks.pathname = "/c/invite/tok-invite"
  window.history.replaceState(null, "", "/c/invite/tok-invite")
  document.cookie = "is_new_signup=; max-age=0; path=/"
  document.cookie = "is_sign_in=; max-age=0; path=/"
  document.cookie = "is_pending_onboarding=; max-age=0; path=/"
  document.cookie = "alook_locale=; max-age=0; path=/"
  document.title = ""
  document.documentElement.lang = "en"
})

describe("InviteShellPage signup tracking and token parsing", () => {
  it("keeps no-referrer and noindex metadata and emits the Layer-1 pre-hydration boot guard", () => {
    expect(metadata.referrer).toBe("no-referrer")
    expect(metadata.robots).toEqual({ index: false, follow: false })
    const ssrHtml = renderToString(<InviteShellPage />)
    expect(ssrHtml).toContain("alook:business-schema-update-attempt")
  })

  it("tracks sign_up once and suppresses auto-onboarding without setting a pending cookie", () => {
    document.cookie = "is_new_signup=email; path=/"
    render(<InviteShellPage />)

    expect(screen.getByTestId("invite-client")).toHaveTextContent("tok-invite")
    expect(document.cookie).not.toContain("is_new_signup=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_up", method: "email", entrySource: "invite" })
    expect(mocks.armFirstHumanMessageActivation).toHaveBeenCalledExactlyOnceWith({ accountId: null, entrySource: "invite" })
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("tracks sign_in_success for returning users and does not set a pending onboarding cookie", () => {
    document.cookie = "is_sign_in=google; path=/"
    render(<InviteShellPage />)

    expect(screen.getByTestId("invite-client")).toHaveTextContent("tok-invite")
    expect(document.cookie).not.toContain("is_sign_in=")
    expect(document.cookie).not.toContain("is_pending_onboarding=")
    expect(mocks.track).toHaveBeenCalledExactlyOnceWith({ event: "sign_in_success", method: "google", entrySource: "invite" })
    expect(mocks.clearUnboundFirstHumanMessageActivation).toHaveBeenCalledOnce()
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("renders not-found fallback when pathname omits an invite token", () => {
    mocks.pathname = "/c/invite-shell"
    render(<InviteShellPage />)

    expect(screen.queryByTestId("invite-client")).toBeNull()
    expect(screen.getByText(/page not found|404/i)).toBeInTheDocument()
  })

  it.each([
    "/c/invite/..%2F..%2Fservers%2Fs1%2Finvites%23",
    "/c/invite/..%2fservers%2fs1",
    "/c/invite/bad.token",
    "/c/invite/short",
  ])("renders not-found with zero fetches for traversal or malformed invite path %s", (badPath) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
    try {
      mocks.pathname = badPath
      render(<InviteShellPage />)

      expect(screen.queryByTestId("invite-client")).toBeNull()
      expect(screen.getByText(/page not found|404/i)).toBeInTheDocument()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it.each([
    "/c/invite/tok-invite",
    "/c/invite/tok-invite?autojoin=1",
  ])("hydrates static /c/invite-shell HTML onto %s without React hydration mismatch (#418)", async (clientUrl) => {
    mocks.pathname = "/c/invite-shell"
    const ssrHtml = renderToString(<InviteShellPage />)
    expect(ssrHtml).not.toContain("Page not found")
    expect(ssrHtml).not.toContain("tok-invite")

    const clientPath = clientUrl.split("?", 1)[0] ?? "/c/invite/tok-invite"
    mocks.pathname = clientPath
    window.history.replaceState(null, "", clientUrl)

    const container = document.createElement("div")
    container.innerHTML = ssrHtml
    document.body.appendChild(container)
    const onRecoverableError = vi.fn()
    let root: ReturnType<typeof hydrateRoot> | null = null
    try {
      await act(async () => {
        root = hydrateRoot(container, <InviteShellPage />, { onRecoverableError })
      })
      expect(onRecoverableError).not.toHaveBeenCalled()
      expect(container.querySelector('[data-testid="invite-client"]')?.textContent).toBe("tok-invite")
    } finally {
      if (root) {
        await act(async () => {
          root?.unmount()
        })
      }
      container.remove()
    }
  })

  it("wraps invite content in a safe-area-padded ScrollArea while keeping full-bleed backdrop and dvh bounds", () => {
    const { container } = render(
      <InviteShellFrame backdrop={<div data-testid="invite-backdrop" className="absolute inset-0" />}>
        <h1>Join Alook</h1>
      </InviteShellFrame>,
    )

    const landing = container.querySelector('[data-alook="invite-landing"]')
    const backdrop = container.querySelector('[data-testid="invite-backdrop"]')
    const viewport = container.querySelector('[data-slot="scroll-area-viewport"]')
    const content = container.querySelector('[data-slot="scroll-area-content"]')
    const card = container.querySelector('[data-alook="invite-landing-card"]')

    expect(landing).toHaveClass("h-dvh")
    expect(landing).not.toHaveClass("min-h-screen")
    expect(backdrop?.parentElement).toBe(landing)
    expect(viewport).toHaveClass("overflow-y-auto")
    expect(content).toHaveClass("min-h-full")
    expect(content?.className).toMatch(/safeContent/)
    expect(card).toHaveClass("my-auto")
    expect(content?.contains(card)).toBe(true)
  })

  it("syncs document.title and html lang to the active locale on /c/invite-shell", () => {
    document.cookie = "alook_locale=zh-CN; path=/"
    render(<InviteShellPage />)

    expect(document.documentElement.lang).toBe("zh-Hans")
    expect(document.title).toBe(brand_title({}, { locale: "zh-CN" }))
  })
})
