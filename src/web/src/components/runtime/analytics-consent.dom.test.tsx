import { act, fireEvent, render, screen, waitFor, within } from "@/test/react-dom-harness"
import { StrictMode, useInsertionEffect } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const platform = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  isMobile: vi.fn(() => false),
}))

const navigation = vi.hoisted(() => ({ reload: vi.fn() }))

const route = vi.hoisted(() => ({ pathname: "/" }))
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }))

vi.mock("@alook/shared/mode", async importOriginal => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: platform.isTauri,
  isMobile: platform.isMobile,
}))

vi.mock("@next/third-parties/google", () => ({
  GoogleTagManager: ({ gtmId }: { gtmId: string }) => (
    <div data-testid="google-tag-manager" data-gtm-id={gtmId} />
  ),
}))

import { AnalyticsConsent, AnalyticsPreferenceControl } from "./analytics-consent"
import { bootstrapGoogleAnalytics, startGoogleAds, updateGooglePageFields } from "@/lib/analytics-consent"
import { tid } from "@/lib/community/testids"
import { GOOGLE_ADS_TAG_ID, GOOGLE_ADS_TRACKING_ENABLED } from "@/lib/product-analytics-contract"

function clearCookies() {
  const secure = window.location.protocol === "https:" ? "; Secure" : ""
  for (const cookie of document.cookie.split(";")) {
    const name = cookie.split("=", 1)[0]?.trim()
    if (name) document.cookie = `${name}=; Max-Age=0; Path=/${secure}`
  }
}

function successfulFetch(decision: "granted" | "denied") {
  return vi.fn(async () => {
    document.cookie = `alook_analytics_consent=v1.${decision}; Path=/`
    return new Response(JSON.stringify({ decision }), { status: 200, headers: { "Content-Type": "application/json" } })
  })
}


function installCookieStore() {
  const store = new EventTarget()
  vi.stubGlobal("cookieStore", store)
  const change = () => {
    const event = new Event("change")
    Object.assign(event, { changed: [{ name: "alook_analytics_consent" }], deleted: [] })
    act(() => store.dispatchEvent(event))
  }
  return { change }
}

function consentCommands() {
  return window.dataLayer!.map(command => Array.from(command as IArguments)).filter(command => command[0] === "consent")
}

async function withWindowPropOverride<T>(
  prop: PropertyKey,
  readValue: () => unknown,
  run: () => Promise<T> | T,
): Promise<T> {
  const previousWindow = window
  vi.stubGlobal("window", new Proxy(previousWindow, {
    get: (target, key) => (key === prop ? readValue() : Reflect.get(target, key, target)),
  }))
  try {
    return await run()
  } finally {
    vi.stubGlobal("window", previousWindow)
  }
}

async function withWindowTopOverride<T>(readTop: () => unknown, run: () => Promise<T> | T): Promise<T> {
  return withWindowPropOverride("top", readTop, run)
}

function expectNoEmbeddedTracking(fetcher: ReturnType<typeof vi.fn>) {
  expect(fetcher).not.toHaveBeenCalled()
  expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
  expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
  expect(screen.queryByTestId(tid.analyticsConsentBanner)).not.toBeInTheDocument()
  expect(document.getElementById("alook-google-ads")).toBeNull()
  expect(Reflect.get(window, "ga-disable-G-STBCL8F4ZY")).toBe(true)
}

beforeEach(() => {
  Reflect.get(globalThis, "jsdom").reconfigure({ url: "https://alook.ai/" })
  const originalWindow = window
  navigation.reload.mockReset()
  vi.stubGlobal("window", new Proxy(originalWindow, {
    get: (target, key) => key === "location" ? new Proxy({}, {
      get: (_location, field) => field === "reload" ? navigation.reload : Reflect.get(originalWindow.location, field, originalWindow.location),
    }) : Reflect.get(target, key, target),
  }))
  route.pathname = "/"
  window.history.replaceState({}, "", "/")
  clearCookies()
  platform.isTauri.mockReset().mockReturnValue(false)
  platform.isMobile.mockReset().mockReturnValue(false)
  window.dataLayer = []
  vi.stubGlobal("cookieStore", undefined)
  bootstrapGoogleAnalytics()
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })))
})

afterEach(async () => {
  document.getElementById("alook-google-ads")?.remove()
  clearCookies()
  vi.unstubAllGlobals()
  await act(async () => {
    window.history.replaceState({}, "", "/")
    await Promise.resolve()
  })
  delete window.dataLayer
  Reflect.deleteProperty(window, "ga-disable-G-STBCL8F4ZY")
})

describe("AnalyticsConsent", () => {
  it.each(["/", "/privacy", "/blog/public-article", "/tutorials", "/tutorials/first-agent", "/usecases", "/usecases/team-updates", "/terms"])("mounts GTM without waiting for default persistence on public %s without a choice UI", async pathname => {
    route.pathname = pathname
    window.history.replaceState({}, "", pathname)
    let finish!: (response: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { finish = resolve }))
    vi.stubGlobal("fetch", fetcher)
    render(<StrictMode><AnalyticsConsent /></StrictMode>)
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect(screen.queryByTestId(tid.analyticsConsentBanner)).not.toBeInTheDocument()
    expect(screen.queryByTestId(tid.analyticsPreferenceControl)).not.toBeInTheDocument()
    expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
    expect(screen.getByTestId(tid.ahrefsAnalyticsFrame)).toHaveAttribute("sandbox", "allow-scripts")
    expect(consentCommands().at(-1)?.[2]).toEqual({
      analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "denied",
    })
    expect(GOOGLE_ADS_TRACKING_ENABLED).toBe(false)
    expect(document.getElementById("alook-google-ads")).toBeNull()
    expect(window.dataLayer!.map(command => Array.from(command as IArguments))).not.toContainEqual([
      "config", GOOGLE_ADS_TAG_ID, expect.anything(),
    ])
    await act(async () => {
      document.cookie = "alook_analytics_consent=v1.granted; Path=/"
      finish(new Response(JSON.stringify({ decision: "granted" })))
    })
    expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
  })

  it("keeps Google Ads paused by default and allows one-switch re-enable via startGoogleAds(true)", () => {
    startGoogleAds()
    expect(document.getElementById("alook-google-ads")).toBeNull()
    expect(window.dataLayer!.map(command => Array.from(command as IArguments))).not.toContainEqual([
      "config", GOOGLE_ADS_TAG_ID, expect.anything(),
    ])

    startGoogleAds(true)
    startGoogleAds(true)
    expect(document.querySelectorAll("#alook-google-ads")).toHaveLength(1)
    expect(window.dataLayer!.map(command => Array.from(command as IArguments))).toContainEqual([
      "config", GOOGLE_ADS_TAG_ID, {
        groups: "alookAds", allow_google_signals: false, allow_ad_personalization_signals: false,
      },
    ])
  })

  it("honors a previous Privacy denial without resaving it", async () => {
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    render(<AnalyticsConsent />)
    expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
    expect(document.getElementById("alook-google-ads")).toBeNull()
    expect(consentCommands().at(-1)?.[2]).toEqual({
      analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied",
    })
  })

  it("keeps public tracking without an error banner when grant persistence fails", async () => {
    render(<AnalyticsConsent />)
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    expect(screen.queryByTestId(tid.analyticsConsentBanner)).not.toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(await screen.findByTestId("google-tag-manager")).toBeInTheDocument()
    expect(screen.getByTestId(tid.ahrefsAnalyticsFrame)).toBeInTheDocument()
    expect(document.cookie).not.toContain("alook_analytics_consent=")
    expect(document.cookie).not.toContain("_ga=")
  })

  it("does not resave an existing grant", async () => {
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    render(<AnalyticsConsent />)
    expect(await screen.findByTestId(tid.ahrefsAnalyticsFrame)).toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(["/c", "/c/me", "/c/channels/private/channel", "/sign-in"])("does not grant or load analytics directly on %s", async pathname => {
    route.pathname = pathname
    window.history.replaceState({}, "", pathname)
    clearCookies()
    localStorage.clear()
    bootstrapGoogleAnalytics()
    render(<AnalyticsConsent />)
    expect(screen.queryByTestId(tid.analyticsConsentBanner)).not.toBeInTheDocument()
    expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
    expect(document.getElementById("alook-google-ads")).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    expect(document.cookie).toBe("")
  })

  it("removes public analytics and blocks Google synchronously when entering the product", async () => {
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    const view = render(<AnalyticsConsent />)
    await screen.findByTestId(tid.ahrefsAnalyticsFrame)
    window.history.pushState({}, "", "/c/me?private=canary")
    expect(Reflect.get(window, "ga-disable-G-STBCL8F4ZY")).toBe(true)
    route.pathname = "/c/me"
    view.rerender(<AnalyticsConsent />)
    expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each(["focus", "pageshow", "visibilitychange"])("rereads an explicit denial on %s and disables optional public tracking", async type => {
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    const view = render(<AnalyticsConsent />)
    let visibilitySpy: { mockRestore(): void } | undefined
    try {
      await screen.findByTestId(tid.ahrefsAnalyticsFrame)
      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      if (type === "visibilitychange") {
        visibilitySpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
        fireEvent(document, new Event(type))
      } else fireEvent(window, new Event(type))
      expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
      expect(consentCommands().at(-1)?.[2]).toEqual(expect.objectContaining({ analytics_storage: "denied" }))
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      try { view.unmount() } finally { visibilitySpy?.mockRestore() }
    }
  })

  it("keeps the existing Privacy choices usable and preserves denial on reload", async () => {
    route.pathname = "/privacy"
    window.history.replaceState({}, "", "/privacy")
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    vi.stubGlobal("fetch", successfulFetch("denied"))
    const view = render(<><AnalyticsConsent /><AnalyticsPreferenceControl /></>)
    const control = screen.getByTestId(tid.analyticsPreferenceControl)
    expect(within(control).getByTestId(tid.analyticsConsentAvatarCluster).querySelectorAll("svg")).toHaveLength(3)
    fireEvent.click(within(control).getByRole("button", { name: "Only necessary" }))
    await within(control).findByText(/Analytics and conversion measurement turned off/u)
    expect(navigation.reload).toHaveBeenCalledOnce()
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
    view.unmount()
    const reload = render(<><AnalyticsConsent /><AnalyticsPreferenceControl /></>)
    expect(screen.getByTestId(tid.analyticsPreferenceControl)).toHaveTextContent("Analytics and conversion measurement turned off")
    expect(fetch).toHaveBeenCalledOnce()
    vi.stubGlobal("fetch", successfulFetch("granted"))
    fireEvent.click(screen.getByRole("button", { name: "Allow measurement" }))
    await screen.findByText(/Analytics and conversion measurement allowed/u)
    await screen.findByTestId(tid.ahrefsAnalyticsFrame)
    reload.unmount()
  })

  it("saves an immediate Privacy denial after the pending automatic grant", async () => {
    route.pathname = "/privacy"
    let finish!: (response: Response) => void
    const fetcher = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve }))
      .mockImplementationOnce(successfulFetch("denied"))
    vi.stubGlobal("fetch", fetcher)
    render(<><AnalyticsConsent /><AnalyticsPreferenceControl /></>)
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole("button", { name: "Only necessary" }))
    expect(fetcher).toHaveBeenCalledOnce()
    await act(async () => {
      document.cookie = "alook_analytics_consent=v1.granted; Path=/"
      finish(new Response(JSON.stringify({ decision: "granted" })))
    })
    await screen.findByText(/Analytics and conversion measurement turned off/u)
    expect(fetcher.mock.calls.map(call => JSON.parse(call[1].body).decision)).toEqual(["granted", "denied"])
    expect(document.cookie).toContain("v1.denied")
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
  })

  it("shows a Privacy save error and can retry after automatic saving fails", async () => {
    route.pathname = "/privacy"
    render(<><AnalyticsConsent /><AnalyticsPreferenceControl /></>)
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole("button", { name: "Only necessary" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save this choice")
    expect(navigation.reload).not.toHaveBeenCalled()
    vi.stubGlobal("fetch", successfulFetch("denied"))
    fireEvent.click(screen.getByRole("button", { name: "Only necessary" }))
    await screen.findByText(/Analytics and conversion measurement turned off/u)
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
  })

  it.each(["/privacy", "/blog", "/c/me"])("synchronizes another tab's denial on %s without disrupting product drafts", pathname => {
    route.pathname = pathname
    window.history.replaceState({}, "", pathname)
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    const cookie = installCookieStore()
    render(<AnalyticsConsent />)
    cookie.change()
    expect(navigation.reload).not.toHaveBeenCalled()
    const events = document.getElementById("alook-product-events") ?? document.createElement("iframe")
    events.id = "alook-product-events"
    document.body.appendChild(events)
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    cookie.change()
    fireEvent(window, new Event("focus"))
    fireEvent(window, new CustomEvent("alook:analytics-consent-change", { detail: "granted" }))
    expect(navigation.reload).toHaveBeenCalledTimes(pathname.startsWith("/c") ? 0 : 1)
    expect(document.getElementById("alook-product-events")).toBeNull()
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
  })

  it("keeps the native mobile exclusion", async () => {
    platform.isTauri.mockReturnValue(true)
    platform.isMobile.mockReturnValue(true)
    render(<AnalyticsConsent />)
    expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
    expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("defers third-party analytics scripts and default consent persistence until after window load", async () => {
    const readyStateSpy = vi.spyOn(document, "readyState", "get").mockReturnValue("interactive")
    try {
      vi.stubGlobal("fetch", successfulFetch("granted"))
      render(<AnalyticsConsent />)
      expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
      expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
      expect(document.getElementById("alook-google-ads")).toBeNull()
      expect(fetch).not.toHaveBeenCalled()

      readyStateSpy.mockReturnValue("complete")
      await act(async () => {
        window.dispatchEvent(new Event("load"))
      })

      await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      expect(await screen.findByTestId("google-tag-manager")).toBeInTheDocument()
      expect(screen.getByTestId(tid.ahrefsAnalyticsFrame)).toBeInTheDocument()
      expect(document.getElementById("alook-google-ads")).toBeNull()
    } finally {
      readyStateSpy.mockRestore()
    }
  })

  it("clears stored landing attribution when consent is denied", () => {
    sessionStorage.setItem("alook:landing-attribution", JSON.stringify({
      pageLocation: "https://alook.ai/?utm_source=google",
      pageReferrer: "https://www.google.com/",
      expiresAt: Date.now() + 60_000,
    }))
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    render(<AnalyticsConsent />)
    expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
  })

  it.each([
    { label: "distinct window.top", url: "/tools/codex-config-generator?embed=1", readTop: () => ({}) },
    { label: "iframe without ?embed=1", url: "/tools/codex-config-generator", readTop: () => ({}) },
    {
      label: "throwing SecurityError on window.top",
      url: "/tools/codex-config-generator?embed=1",
      readTop: () => { throw new DOMException("Blocked a frame with origin", "SecurityError") },
    },
  ])("skips consent POST and scripts inside $label", async ({ url, readTop }) => {
    route.pathname = url.split("?", 1)[0]!
    window.history.replaceState({}, "", url)
    clearCookies()
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    await withWindowTopOverride(readTop, async () => {
      const view = render(<StrictMode><AnalyticsConsent /></StrictMode>)
      try {
        await act(async () => { await Promise.resolve() })
        expectNoEmbeddedTracking(fetcher)
        expect(document.cookie).toBe("")
        expect(consentCommands().at(-1)?.[2]).toEqual({
          analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied",
        })
      } finally { view.unmount() }
    })
  })

  it("reacts to real Next.js pre-commit updateGooglePageFields + pushState/replaceState transitions", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const origPush = window.history.pushState
    const origReplace = window.history.replaceState

    const view = render(<AnalyticsConsent />)
    try {
      await act(async () => { await Promise.resolve() })
      expectNoEmbeddedTracking(fetcher)

      await act(async () => {
        updateGooglePageFields("/tools/codex-config-generator")
        window.history.pushState({}, "", "/tools/codex-config-generator")
        await Promise.resolve()
      })
      await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
      expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
      expect(screen.getByTestId(tid.ahrefsAnalyticsFrame)).toBeInTheDocument()

      await act(async () => {
        updateGooglePageFields("/tools/codex-config-generator?embed=1")
        window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
        await Promise.resolve()
      })
      expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
      expect(screen.queryByTestId(tid.ahrefsAnalyticsFrame)).not.toBeInTheDocument()
      expect(Reflect.get(window, "ga-disable-G-STBCL8F4ZY")).toBe(true)
    } finally { view.unmount() }
    expect(window.history.pushState).toBe(origPush)
    expect(window.history.replaceState).toBe(origReplace)
  })

  it("coalesces pushState/replaceState inside React useInsertionEffect with zero console.error", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    function InsertionHistoryUpdater({ target, mode }: { target: string; mode: "push" | "replace" }) {
      useInsertionEffect(() => {
        if (mode === "push") {
          window.history.pushState({}, "", target)
          window.history.replaceState({}, "", target)
        } else {
          window.history.replaceState({}, "", target)
        }
      }, [mode, target])
      return null
    }

    const view = render(
      <>
        <AnalyticsConsent />
        <InsertionHistoryUpdater target="/tools/codex-config-generator?embed=1" mode="replace" />
      </>,
    )
    try {
      await act(async () => { await Promise.resolve() })
      expectNoEmbeddedTracking(fetcher)

      await act(async () => {
        view.rerender(
          <>
            <AnalyticsConsent />
            <InsertionHistoryUpdater target="/tools/codex-config-generator" mode="push" />
          </>,
        )
        await Promise.resolve()
      })
      await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
      expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()

      await act(async () => {
        view.rerender(
          <>
            <AnalyticsConsent />
            <InsertionHistoryUpdater target="/tools/codex-config-generator?embed=1" mode="replace" />
          </>,
        )
        await Promise.resolve()
      })
      expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      try { view.unmount() } finally { errorSpy.mockRestore() }
    }
  })

  it("handles missing or frozen/restricted window.history without crashing while keeping popstate active", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const realHistory = window.history

    await withWindowPropOverride("history", () => undefined, async () => {
      const view = render(<AnalyticsConsent />)
      try {
        expectNoEmbeddedTracking(fetcher)
        realHistory.replaceState({}, "", "/tools/codex-config-generator")
        act(() => { window.dispatchEvent(new PopStateEvent("popstate")) })
        await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
        expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
      } finally { view.unmount() }
    })

    fetcher.mockClear()
    clearCookies()
    realHistory.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const restrictedHistory = Object.freeze({
      pushState: null,
      replaceState: () => {},
    })
    await withWindowPropOverride("history", () => restrictedHistory, async () => {
      const view = render(<AnalyticsConsent />)
      try {
        expectNoEmbeddedTracking(fetcher)
        realHistory.replaceState({}, "", "/tools/codex-config-generator")
        act(() => { window.dispatchEvent(new PopStateEvent("popstate")) })
        await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
        expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
      } finally { view.unmount() }
    })

    const lockableHistory = {
      pushState: realHistory.pushState.bind(realHistory),
      replaceState: realHistory.replaceState.bind(realHistory),
    }
    await withWindowPropOverride("history", () => lockableHistory, () => {
      const view = render(<AnalyticsConsent />)
      Object.freeze(lockableHistory)
      expect(() => view.unmount()).not.toThrow()
    })
  })

  it("propagates history.pushState SecurityError without firing embed listeners or consent POST", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const throwingHistory = {
      pushState: vi.fn(() => { throw new DOMException("Security error", "SecurityError") }),
      replaceState: window.history.replaceState.bind(window.history),
    }
    await withWindowPropOverride("history", () => throwingHistory, async () => {
      const view = render(<AnalyticsConsent />)
      try {
        expect(() => window.history.pushState({}, "", "https://evil.example/")).toThrow("Security error")
        await act(async () => { await Promise.resolve() })
        expectNoEmbeddedTracking(fetcher)
      } finally { view.unmount() }
    })
  })

  it("keeps unmounted wrapper inert when externally wrapped across StrictMode unmount/remount", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const origPush = window.history.pushState
    const nextWrapperSpy = vi.fn()
    let view = render(<AnalyticsConsent />)
    try {
      const w1Bound = window.history.pushState.bind(window.history)
      const next1: typeof window.history.pushState = function nextPush(...args) {
        nextWrapperSpy()
        return w1Bound(...args)
      }
      window.history.pushState = next1
      view.unmount()
      expect(window.history.pushState).toBe(next1)

      window.history.pushState({}, "", "/tools/codex-config-generator?embed=1")
      expect(nextWrapperSpy).toHaveBeenCalledTimes(1)

      view = render(<StrictMode><AnalyticsConsent /></StrictMode>)
      await act(async () => {
        window.history.pushState({}, "", "/tools/codex-config-generator")
        await Promise.resolve()
      })
      await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
      expect(nextWrapperSpy).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
    } finally {
      try { view.unmount() } finally { window.history.pushState = origPush }
    }
  })

  it("defines GA_DISABLE=true on Native cold-start inside embedded mode", () => {
    platform.isTauri.mockReturnValue(true)
    Reflect.deleteProperty(window, "ga-disable-G-STBCL8F4ZY")
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const view = render(<AnalyticsConsent />)
    try {
      expectNoEmbeddedTracking(fetcher)
    } finally { view.unmount() }
  })

  it("ignores pre-granted cookies and resume/consent events while embedded", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator?embed=1")
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    const visibilitySpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    const view = render(<AnalyticsConsent />)
    try {
      fireEvent(window, new Event("focus"))
      fireEvent(window, new Event("pageshow"))
      fireEvent(document, new Event("visibilitychange"))
      fireEvent(window, new CustomEvent("alook:analytics-consent-change", { detail: "denied" }))
      expectNoEmbeddedTracking(fetcher)
      expect(navigation.reload).not.toHaveBeenCalled()
    } finally {
      try { view.unmount() } finally { visibilitySpy.mockRestore() }
    }
  })

  it("keeps top-level non-embed /tools/codex-config-generator consent POST and scripts untouched", async () => {
    route.pathname = "/tools/codex-config-generator"
    window.history.replaceState({}, "", "/tools/codex-config-generator")
    const fetcher = vi.fn(successfulFetch("granted"))
    vi.stubGlobal("fetch", fetcher)
    render(<StrictMode><AnalyticsConsent /></StrictMode>)
    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce())
    expect(screen.getByTestId("google-tag-manager")).toBeInTheDocument()
    expect(screen.getByTestId(tid.ahrefsAnalyticsFrame)).toBeInTheDocument()
    expect(consentCommands().at(-1)?.[2]).toEqual({
      analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "denied",
    })
  })

  it("renders empty markup during SSR without hydration mismatch", () => {
    route.pathname = "/tools/codex-config-generator"
    expect(renderToStaticMarkup(<AnalyticsConsent />)).toBe("")
  })

  it("lazily attaches slow-interaction telemetry after load and skips when consent is denied", async () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    class FakeObserver {
      static supportedEntryTypes = ["event"]
      observe = observe
      disconnect = disconnect
    }
    vi.stubGlobal("PerformanceObserver", FakeObserver)
    try {
      document.cookie = "alook_analytics_consent=v1.granted; Path=/"
      const view = render(<AnalyticsConsent />)
      await waitFor(() => expect(observe).toHaveBeenCalledTimes(1))
      view.unmount()
      expect(disconnect).toHaveBeenCalledTimes(1)

      observe.mockClear()
      disconnect.mockClear()
      document.cookie = "alook_analytics_consent=v1.denied; Path=/"
      const deniedView = render(<AnalyticsConsent />)
      await act(async () => {
        await Promise.resolve()
      })
      expect(observe).not.toHaveBeenCalled()
      deniedView.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

it.each(["http://localhost:3000", "https://preview.alook.ai"])("does not load the production GTM container on %s", origin => {
  const jsdom = Reflect.get(globalThis, "jsdom")
  jsdom.reconfigure({ url: origin + "/" })
  try {
    document.cookie = "alook_analytics_consent=v1.granted; Path=/"
    render(<AnalyticsConsent />)
    expect(screen.queryByTestId("google-tag-manager")).not.toBeInTheDocument()
    expect(screen.getByTestId(tid.ahrefsAnalyticsFrame)).toBeInTheDocument()
  } finally { jsdom.reconfigure({ url: "https://alook.ai/" }) }
})

it("uses the Google command protocol and an empty direct referrer for Native Allow", async () => {
  platform.isTauri.mockReturnValue(true)
  document.cookie = "alook_analytics_consent=v1.granted; Path=/"
  const view = render(<AnalyticsConsent />)
  try {
    expect(Reflect.get(window, "ga-disable-G-STBCL8F4ZY")).toBe(false)
    await act(async () => {
      window.history.replaceState({}, "", "/?embed=1")
      await Promise.resolve()
    })
    expect(Reflect.get(window, "ga-disable-G-STBCL8F4ZY")).toBe(true)
    const command = window.dataLayer?.find(item => Array.from(item as IArguments)[1] === "page_referrer")
    expect(Object.prototype.toString.call(command)).toBe("[object Arguments]")
    expect(Array.from(command as IArguments)).toEqual(["set", "page_referrer", ""])
  } finally { view.unmount() }
})
