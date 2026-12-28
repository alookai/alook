import { createElement, StrictMode, type ComponentType } from "react"
import { renderToString } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, setupUser } from "@/test/react-dom-harness"
import { handoffLandingSignInCta } from "@/lib/landing-sign-in-cta"
import type { LoginMethod } from "@/lib/last-login-method"

const mocks = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  capture: vi.fn(),
  send: vi.fn(),
  verify: vi.fn(),
  devSignIn: vi.fn(),
  devSignUp: vi.fn(),
  useSession: vi.fn<() => { data: { user?: { id: string; isBot?: boolean; deletedAt?: string | null } } | null; isPending: boolean; error: unknown }>(() => ({
    data: null,
    isPending: false,
    error: null,
  })),
  getLastUsedLoginMethod: vi.fn<() => string | null>(() => null),
  rememberLastLoginMethod: vi.fn(),
  verifyInput: undefined as undefined | ((value: string) => Promise<void>),
  tauri: false,
  nativeOauthConnect: vi.fn(),
  nativeOauthStart: vi.fn(),
  nativeOauthCancel: vi.fn(),
  nativeOauthDispose: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => mocks.tauri,
}))
vi.mock("@/lib/native-oauth-client", () => ({
  nativeOauthBrowserDeps: {},
  createNativeOauthController: () => ({
    connect: mocks.nativeOauthConnect,
    start: mocks.nativeOauthStart,
    cancel: mocks.nativeOauthCancel,
    dispose: mocks.nativeOauthDispose,
  }),
}))

vi.mock("@/lib/product-analytics", () => ({
  captureProductAnalytics: mocks.capture,
  clearUnboundFirstHumanMessageActivation: vi.fn(),
  markAuthSignInStart: vi.fn(),
}))
vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}))
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    emailOtp: { sendVerificationOtp: mocks.send },
    signIn: { emailOtp: mocks.verify },
    getLastUsedLoginMethod: mocks.getLastUsedLoginMethod,
  },
  signIn: { email: mocks.devSignIn },
  signUp: { email: mocks.devSignUp },
  useSession: mocks.useSession,
}))
vi.mock("@/lib/last-login-method", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/last-login-method")>()),
  rememberLastLoginMethod: mocks.rememberLastLoginMethod,
}))
vi.mock("./sign-in-otp-field", () => ({
  SignInOtpField: ({
    autoFocus = true,
    error,
    onChange,
  }: {
    autoFocus?: boolean
    error?: string
    onChange: (value: string) => Promise<void>
  }) => {
    mocks.verifyInput = onChange
    return createElement("input", {
      "aria-label": "Verification code",
      "data-testid": "otp-field-stub",
      "data-autofocus": String(autoFocus),
      "data-error": error ?? "",
    })
  },
}))
vi.mock("./social-sign-in", () => ({
  SocialSignIn: ({
    postLoginUrl,
    appleEnabled,
    lastUsedMethod,
  }: {
    postLoginUrl: string
    appleEnabled: boolean
    lastUsedMethod?: LoginMethod | null
  }) => {
    return createElement("div", {
      "data-testid": "social-sign-in-props",
      "data-post-login-url": postLoginUrl,
      "data-apple-enabled": String(appleEnabled),
      "data-last-used": lastUsedMethod ?? "",
    })
  },
}))
vi.mock("@/components/brand/gradient-background", () => ({
  GradientBackground: () => null,
}))
vi.mock("@/components/brand/logo", () => ({
  Logo: () => null,
}))
vi.mock("@/components/home/landing-shell-motion", () => ({
  LandingShellMotion: () => null,
}))
vi.mock("@/components/home/landing-shell-motion.module.css", () => ({
  default: {},
}))
vi.mock("@/components/brand/typewriter-visual", () => ({
  TypewriterVisual: () => createElement("div", { "data-testid": "mobile-typewriter-stub" }),
}))

import SignInPageClientComponent from "./sign-in-client"

type SignInPageClientProps = NonNullable<Parameters<typeof SignInPageClientComponent>[0]>
const SignInPageClient: ComponentType<SignInPageClientProps> = SignInPageClientComponent

const TEST_TURNSTILE_SITE_KEY = "1x00000000000000000000AA"

type TurnstileCallbacks = {
  callback?: (token: string) => void
  "before-interactive-callback"?: () => void
  "after-interactive-callback"?: () => void
  "expired-callback"?: () => void
  "error-callback"?: () => void
  "timeout-callback"?: () => void
}

async function flushMicrotask() {
  await act(async () => {
    await Promise.resolve()
  })
}

function fireTransformEnd(target: Element) {
  act(() => {
    const ev = new Event("transitionend", { bubbles: true })
    Object.defineProperty(ev, "propertyName", { value: "transform" })
    fireEvent(target, ev)
  })
}

async function withSignInUrl(url: string, run: () => void | Promise<void>) {
  const dom = Reflect.get(globalThis, "jsdom")
  const originalUrl = window.location.href
  dom.reconfigure({ url })
  mocks.searchParams = new URLSearchParams(window.location.search)
  try {
    await run()
  } finally {
    dom.reconfigure({ url: originalUrl })
  }
}

async function withStubbedLocationReplace(run: (replaceSpy: ReturnType<typeof vi.fn>) => void | Promise<void>) {
  const replaceSpy = vi.fn()
  vi.stubGlobal("location", { ...window.location, replace: replaceSpy })
  try {
    await run(replaceSpy)
  } finally {
    vi.unstubAllGlobals()
  }
}

async function submitEmailStep(
  user: ReturnType<typeof setupUser>,
  email: string,
  submitLabel = "Continue",
) {
  await user.click(screen.getByRole("button", { name: "Continue with email" }))
  await user.type(screen.getByRole("textbox", { name: "Email" }), email)
  await user.click(screen.getByRole("button", { name: submitLabel }))
}

function installTurnstileHarness() {
  const callbacksByTestId = new Map<string, TurnstileCallbacks>()
  const renderWidget = vi.fn((container: HTMLElement, options: TurnstileCallbacks & { sitekey?: string }) => {
    callbacksByTestId.set(container.getAttribute("data-testid") ?? "", options)
    return `widget-${renderWidget.mock.calls.length}`
  })
  const resetWidget = vi.fn()
  const removeWidget = vi.fn()
  window.turnstile = { render: renderWidget, reset: resetWidget, remove: removeWidget }
  return {
    callbacksByTestId,
    renderWidget,
    resetWidget,
    removeWidget,
    emitToken: async (testId: string, token: string) => {
      await act(async () => {
        callbacksByTestId.get(testId)?.callback?.(token)
        await Promise.resolve()
      })
    },
    emitCallback: async (
      testId: string,
      key:
        | "error-callback"
        | "timeout-callback"
        | "before-interactive-callback"
        | "after-interactive-callback"
        | "expired-callback",
    ) => {
      await act(async () => {
        callbacksByTestId.get(testId)?.[key]?.()
      })
    },
    restore: () => {
      delete window.turnstile
    },
  }
}

async function enterOtpStepWithTurnstile(
  user: ReturnType<typeof setupUser>,
  ts: ReturnType<typeof installTurnstileHarness>,
  token: string,
  email = "alice@example.com",
) {
  const view = render(
    createElement(SignInPageClient, {
      isProd: true,
      appleEnabled: false,
      turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
    }),
  )
  await user.click(screen.getByRole("button", { name: "Continue with email" }))
  await user.type(screen.getByRole("textbox", { name: "Email" }), email)
  await flushMicrotask()
  await ts.emitToken("sign-in-turnstile", token)
  await user.click(screen.getByRole("button", { name: "Continue" }))
  mocks.send.mockClear()
  return view
}

describe("sign-in client layout, consent-on-continue, and last-used method", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.tauri = false
    mocks.nativeOauthConnect.mockResolvedValue(undefined)
    mocks.send.mockResolvedValue({})
    mocks.verify.mockResolvedValue({ error: { code: "INVALID_OTP", status: 400 } })
    mocks.getLastUsedLoginMethod.mockReturnValue(null)
    mocks.useSession.mockReturnValue({ data: null, isPending: false, error: null })
    mocks.verifyInput = undefined
    mocks.searchParams = new URLSearchParams("redirect=%2Fc%2Fme")
    window.matchMedia = vi.fn(() => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as never
  })

  it("enables the same email entry only after hydration and handles its first enabled click", async () => {
    const element = createElement(SignInPageClient, { isProd: true, appleEnabled: true })
    const container = document.createElement("div")
    container.innerHTML = renderToString(element)
    document.body.appendChild(container)
    const entry = Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Continue with email")!
    expect(entry).toBeDisabled()
    const user = setupUser()
    await user.click(entry)
    expect(container.querySelector('input[type="email"]')).toBeNull()

    render(element, { container, hydrate: true })
    expect(screen.getByRole("button", { name: "Continue with email" })).toBe(entry)
    expect(entry).toBeEnabled()
    await user.click(entry)
    expect(screen.getByRole("textbox", { name: "Email" })).toBeVisible()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it("shows only method buttons before opening a separate email screen", async () => {
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.getByRole("heading", { name: /Welcome to\s+Alook/i })).toBeVisible()
    expect(screen.getByTestId("social-sign-in-props")).toBeVisible()
    await setupUser().click(screen.getByRole("button", { name: "Continue with email" }))
    expect(screen.getByRole("textbox", { name: "Email" })).toBeVisible()
    expect(screen.queryByTestId("social-sign-in-props")).toBeNull()
    expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
  })

  it("does not claim removal is complete while deletion remains pending", () => {
    mocks.searchParams = new URLSearchParams("account_deleted=pending")
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    expect(screen.getByRole("status")).toHaveTextContent("Account deletion requested")
    expect(screen.getByRole("status")).toHaveTextContent("cancel billing and delete your data")
    expect(screen.queryByText("Your account and its data were removed.")).toBeNull()
  })

  it("sends OTP and verifies code immediately without requiring a checkbox or modal, then allows switching email", async () => {
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
    const user = setupUser()

    await submitEmailStep(user, "person@example.com")

    expect(mocks.send).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ email: "person@example.com", type: "sign-in" }),
    )
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    expect(screen.queryByTestId("social-sign-in-props")).toBeNull()
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeVisible()

    await act(async () => {
      await mocks.verifyInput!("123456")
    })
    expect(mocks.verify).toHaveBeenCalledExactlyOnceWith({
      email: "person@example.com",
      otp: "123456",
    })

    await user.click(screen.getByRole("button", { name: "Use a different email" }))
    expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue("person@example.com")
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    await user.click(screen.getByRole("button", { name: "Back" }))
    expect(screen.queryByRole("textbox")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Continue with email" }))
    expect(screen.getByRole("textbox", { name: "Email" })).toHaveValue("person@example.com")
  })

  it("preserves development sign-in and signup fallback immediately on submit", async () => {
    mocks.devSignIn.mockResolvedValue({ error: { message: "Account not found" } })
    mocks.devSignUp.mockResolvedValue({ error: { message: "Try again" } })
    render(createElement(SignInPageClient, { isProd: false, appleEnabled: false }))
    const user = setupUser()

    await submitEmailStep(user, "person@example.com", "Sign in")

    expect(mocks.devSignIn).toHaveBeenCalledOnce()
    expect(mocks.devSignUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ email: "person@example.com", name: "person" }),
      expect.any(Object),
    )
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled()
  })

  it.each(
    [true, false].flatMap((isProd) =>
      ["", "not-an-email"].map((email) => ({ isProd, email })),
    ),
  )(
    "with isProd=$isProd, validates '$email' natively before sending",
    async ({ isProd, email }) => {
      render(createElement(SignInPageClient, { isProd, appleEnabled: false }))
      const user = setupUser()
      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      const input = screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement
      const label = isProd ? "Continue" : "Sign in"
      const request = isProd ? mocks.send : mocks.devSignIn
      const onInvalid = vi.fn()
      input.addEventListener("invalid", onInvalid)

      expect(input).toBeRequired()
      expect(input).toHaveAttribute("type", "email")
      if (email) await user.type(input, email)
      await user.click(screen.getByRole("button", { name: label }))

      expect(onInvalid).toHaveBeenCalledOnce()
      expect(request).not.toHaveBeenCalled()
    },
  )

  it("renders Last used from SSR prop or client cookie and keeps exact button accessible names intact", () => {
    const first = render(
      createElement(SignInPageClient, {
        isProd: true,
        appleEnabled: true,
        initialLastUsedMethod: "email",
      }),
    )
    const emailButton = screen.getByRole("button", {
      name: "Continue with email",
    })
    expect(emailButton).toHaveAttribute("aria-describedby", "last-used-email-badge")
    expect(screen.getByTestId("last-used-email")).toHaveTextContent("Last used")
    first.unmount()

    mocks.getLastUsedLoginMethod.mockReturnValue("github")
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
    expect(screen.getByTestId("social-sign-in-props")).toHaveAttribute(
      "data-last-used",
      "github",
    )

  })

  it("reports a pending landing CTA before the sign-in page view and consumes it once", () => {
    const dom = Reflect.get(globalThis, "jsdom")
    const originalUrl = window.location.href
    dom.reconfigure({ url: "https://alook.ai/" })
    try {
      expect(handoffLandingSignInCta("get_started", "/sign-in")).toBe(true)
      window.history.replaceState(null, "", "/sign-in")
      const screen = createElement(SignInPageClient, { isProd: true, appleEnabled: false })
      render(screen).unmount()
      render(screen)
      expect(mocks.capture.mock.calls.map(([event]) => event)).toEqual([
        { event: "landing_cta_clicked", ctaName: "get_started", sourcePath: "/" },
        { event: "login_page_view", entrySource: "web_landing" },
        { event: "login_page_view", entrySource: "web_landing" },
      ])
    } finally {
      sessionStorage.clear()
      dom.reconfigure({ url: originalUrl })
    }
  })

  it("segments login_page_view by invite, desktop, landing attribution, OAuth retry, and logout reset", () => {
    const dom = Reflect.get(globalThis, "jsdom")
    const originalUrl = window.location.href
    const mountAt = (url: string) => {
      dom.reconfigure({ url })
      mocks.searchParams = new URLSearchParams(window.location.search)
      render(createElement(SignInPageClient, { isProd: true, appleEnabled: false })).unmount()
    }
    const seedLandingAttribution = (pageLocation = "https://alook.ai/download") => {
      sessionStorage.setItem("alook:landing-attribution", JSON.stringify({
        pageLocation, pageReferrer: "", expiresAt: Date.now() + 60_000,
      }))
    }
    try {
      sessionStorage.clear()
      seedLandingAttribution("https://alook.ai/")
      mountAt("https://alook.ai/sign-in?redirect=%2Fc%2Finvite%2Ftok1%3Fautojoin%3D1")
      expect(mocks.capture).toHaveBeenLastCalledWith({ event: "login_page_view", entrySource: "invite" })

      // OAuth callback error after landing -> invite preserves "invite" despite stale landing attribution
      mountAt("https://alook.ai/sign-in?oauth_provider=google&error=access_denied")
      expect(mocks.capture).toHaveBeenCalledWith({
        event: "sign_in_failed", method: "google", failureStage: "provider_callback",
        error: { code: "access_denied" }, entrySource: "invite",
      })

      sessionStorage.clear()
      seedLandingAttribution()
      mountAt("https://alook.ai/sign-in?redirect=%2Fc%2Fme")
      expect(mocks.capture).toHaveBeenLastCalledWith({ event: "login_page_view", entrySource: "web_landing" })

      // OAuth callback error preserves web_landing even after landing-attribution is consumed
      sessionStorage.removeItem("alook:landing-attribution")
      mountAt("https://alook.ai/sign-in?oauth_provider=google&error=access_denied")
      expect(mocks.capture).toHaveBeenCalledWith({
        event: "sign_in_failed", method: "google", failureStage: "provider_callback",
        error: { code: "access_denied" }, entrySource: "web_landing",
      })

      // Logout clears both auth entry source and landing attribution so subsequent reload/OAuth error stays web_direct
      seedLandingAttribution()
      mountAt("https://alook.ai/sign-in?logout=1")
      expect(mocks.capture).toHaveBeenLastCalledWith({ event: "login_page_view", entrySource: "web_direct" })
      expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
      sessionStorage.removeItem("alook:auth-entry-source")
      mountAt("https://alook.ai/sign-in")
      expect(mocks.capture).toHaveBeenLastCalledWith({ event: "login_page_view", entrySource: "web_direct" })

      mocks.tauri = true
      mountAt("https://alook.ai/sign-in")
      expect(mocks.capture).toHaveBeenLastCalledWith({ event: "login_page_view", entrySource: "desktop" })
    } finally {
      mocks.tauri = false
      sessionStorage.clear()
      dom.reconfigure({ url: originalUrl })
    }
  })

  it("counts login entry once and records only bounded OTP failure dimensions", async () => {
    sessionStorage.clear()
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    expect(mocks.capture).toHaveBeenCalledWith({ event: "login_page_view", entrySource: "web_direct" })
    await submitEmailStep(setupUser(), "person@example.com")
    expect(mocks.capture).toHaveBeenCalledTimes(1)
    await act(async () => {
      await mocks.verifyInput!("123456")
    })
    expect(mocks.capture).toHaveBeenLastCalledWith({
      event: "sign_in_failed",
      method: "email_otp",
      failureStage: "verify_code",
      error: { code: "INVALID_OTP", status: 400 },
      entrySource: "web_direct",
    })
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("123456")
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("bad code")
  })

  it("records send-code failure without mistaking it for successful authentication", async () => {
    sessionStorage.clear()
    mocks.send.mockResolvedValueOnce({ error: { status: 429 } })
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    await submitEmailStep(setupUser(), "person@example.com")
    expect(mocks.capture).toHaveBeenLastCalledWith({
      event: "sign_in_failed",
      method: "email_otp",
      failureStage: "send_code",
      error: { status: 429 },
      entrySource: "web_direct",
    })
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("private detail")
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("sign_in_success")
  })

  it("forwards caught send and verification failures with their actual stage", async () => {
    sessionStorage.clear()
    const error = new TypeError("Failed to fetch")
    mocks.send.mockRejectedValueOnce(error)
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    const user = setupUser()
    await submitEmailStep(user, "person@example.com")
    expect(mocks.capture).toHaveBeenLastCalledWith({
      event: "sign_in_failed",
      method: "email_otp",
      failureStage: "send_code",
      error,
      entrySource: "web_direct",
    })
    await user.click(screen.getByRole("button", { name: "Continue" }))
    mocks.verify.mockRejectedValueOnce(error)
    await act(async () => {
      await mocks.verifyInput!("123456")
    })
    expect(mocks.capture).toHaveBeenLastCalledWith({
      event: "sign_in_failed",
      method: "email_otp",
      failureStage: "verify_code",
      error,
      entrySource: "web_direct",
    })
  })

  it.each([true, false])("passes server-derived appleEnabled=%s unchanged", (appleEnabled) => {
    render(createElement(SignInPageClient, { isProd: true, appleEnabled }))

    const social = screen.getByTestId("social-sign-in-props")
    expect(social).toHaveAttribute("data-post-login-url", "/c/me")
    expect(social).toHaveAttribute("data-apple-enabled", String(appleEnabled))
  })

  it.each([
    [true, "Continue"],
    [false, "Sign in"],
  ] as const)(
    "uses the primary default style and 44px touch target for the email action when isProd=%s",
    (isProd, label) => {
      render(createElement(SignInPageClient, { isProd, appleEnabled: true }))

      fireEvent.click(screen.getByRole("button", { name: "Continue with email" }))
      const button = screen.getByRole("button", { name: label })
      expect(button).toHaveAttribute("data-variant", "default")
      expect(button).toHaveClass(
        "h-11",
        "justify-center",
        "bg-primary",
        "text-primary-foreground",
        "w-full",
      )
      expect(button.className).not.toMatch(/\bdark:(?:border|bg|hover):/)
      expect(button.querySelector("svg")).toBeNull()
    },
  )

  it("leaves layout and artwork unchanged when the keyboard viewport pans or resizes", async () => {
    window.matchMedia = vi.fn((query: string) => ({ matches: query.includes("max-width") || query.includes("prefers-reduced-motion"), addEventListener: vi.fn(), removeEventListener: vi.fn() })) as never
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport")
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 })
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })
    try {
      const view = render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
      const root = view.container.firstElementChild as HTMLElement
      expect(root).not.toHaveClass("fixed", "h-dvh", "overflow-hidden")
      const stage = screen.getByTestId("sign-in-mobile-typewriter")
      act(() => {
        viewport.height = 390
        viewport.offsetTop = 240
        viewport.dispatchEvent(new Event("resize"))
        viewport.dispatchEvent(new Event("scroll"))
      })
      expect(screen.getByTestId("sign-in-mobile-typewriter")).toBe(stage)
      expect(stage).toBeVisible()
      await setupUser().click(screen.getByRole("button", { name: "Continue with email" }))
      const email = screen.getByRole("textbox", { name: "Email" })
      fireEvent.focusIn(email)
      expect(root.style.height).toBe("")
      expect(root.style.top).toBe("")
      expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
      expect(screen.getByTestId("sign-in-email-pane")).not.toHaveClass("overflow-y-auto", "overflow-hidden", "h-full")
      act(() => { viewport.height = 844; viewport.offsetTop = 0; viewport.dispatchEvent(new Event("resize")) })
      expect(root.style.height).toBe("")
      expect(root.style.top).toBe("")
    } finally {
      if (original) Object.defineProperty(window, "visualViewport", original)
      else Reflect.deleteProperty(window, "visualViewport")
    }
  })

  it.each([390, 1440])("slides all steps in both directions at %ipx and focuses OTP only after completion", async (width) => {
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = vi.fn()
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes("max-width"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })) as never
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 })
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width })

    try {
      render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
      const user = setupUser()

      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      const methodsTrack = screen.getByTestId("sign-in-step-track")
      expect(methodsTrack).toHaveAttribute("data-step-view", "prepare-from-methods")
      expect(screen.getByRole("textbox", { name: "Email" })).toBeDisabled()
      act(() => { rafQueue.shift()?.(16) })
      expect(methodsTrack.style.transform).toBe("translate3d(-100%, 0, 0)")
      fireTransformEnd(methodsTrack)
      expect(screen.getByRole("textbox", { name: "Email" })).toBeEnabled()
      await user.type(screen.getByRole("textbox", { name: "Email" }), "person@example.com")
      await user.click(screen.getByRole("button", { name: "Continue" }))

      const track = screen.getByTestId("sign-in-step-track")
      expect(track).toHaveAttribute("data-step-view", "prepare-to-code")
      expect(screen.getByTestId("sign-in-email-pane")).toHaveAttribute("aria-hidden", "true")
      expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()
      expect(screen.getByTestId("otp-field-stub")).toHaveAttribute("data-autofocus", "false")
      expect(screen.getByTestId("otp-field-stub")).not.toHaveFocus()

      act(() => {
        const next = rafQueue.shift()
        next?.(16)
      })
      expect(track).toHaveAttribute("data-step-view", "sliding-to-code")
      expect(track.style.transform).toBe("translate3d(-100%, 0, 0)")

      fireTransformEnd(track)
      expect(track).toHaveAttribute("data-step-view", "code")
      expect(screen.queryByTestId("sign-in-email-pane")).toBeNull()
      expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
      expect(screen.getByTestId("otp-field-stub")).toHaveFocus()

      await user.click(screen.getByRole("button", { name: "Use a different email" }))
      expect(track).toHaveAttribute("data-step-view", "prepare-to-email")
      expect(track.style.transform).toBe("translate3d(-100%, 0, 0)")

      act(() => {
        while (rafQueue.length > 0) {
          rafQueue.shift()?.(32)
        }
      })
      expect(track).toHaveAttribute("data-step-view", "sliding-to-email")
      expect(track.style.transform).toBe("translate3d(0%, 0, 0)")

      fireTransformEnd(track)
      expect(track).toHaveAttribute("data-step-view", "email")
      expect(screen.queryByTestId("sign-in-code-pane")).toBeNull()
      expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
      await user.click(screen.getByRole("button", { name: "Back" }))
      expect(track).toHaveAttribute("data-step-view", "prepare-to-methods")
      expect(track.style.transform).toBe("translate3d(-100%, 0, 0)")
      act(() => { while (rafQueue.length) rafQueue.shift()?.(48) })
      expect(track).toHaveAttribute("data-step-view", "sliding-to-methods")
      expect(track.style.transform).toBe("translate3d(0%, 0, 0)")
      fireTransformEnd(track)
      expect(track).toHaveAttribute("data-step-view", "methods")
      expect(screen.queryByRole("textbox")).toBeNull()
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    }
  })

  it("updates Last used only after OTP authentication succeeds", async () => {
    mocks.getLastUsedLoginMethod.mockReturnValue("github")
    mocks.verify.mockResolvedValueOnce({ error: null })
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
    await submitEmailStep(setupUser(), "person@example.com")
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    await act(async () => { await mocks.verifyInput!("123456") })
    expect(mocks.rememberLastLoginMethod).toHaveBeenCalledExactlyOnceWith("email")
  })

  it("keeps the native OAuth listener mounted across email and OTP pane switches in Tauri", async () => {
    mocks.tauri = true
    const view = render(createElement(SignInPageClient, { isProd: true, appleEnabled: true }))
    const user = setupUser()

    expect(mocks.nativeOauthConnect).toHaveBeenCalledOnce()
    expect(mocks.nativeOauthDispose).not.toHaveBeenCalled()

    await submitEmailStep(user, "person@example.com")
    await user.click(screen.getByRole("button", { name: "Use a different email" }))
    await user.click(screen.getByRole("button", { name: "Back" }))

    expect(mocks.nativeOauthConnect).toHaveBeenCalledOnce()
    expect(mocks.nativeOauthDispose).not.toHaveBeenCalled()

    view.unmount()
    expect(mocks.nativeOauthDispose).toHaveBeenCalledOnce()
  })

  it("shows a spam-folder hint, resends without replaying slide animation, and clears cooldown on email switch", async () => {
    window.matchMedia = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })) as never
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame
    const origCancelRaf = window.cancelAnimationFrame
    window.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    window.cancelAnimationFrame = () => {}
    const flushSlide = (track: Element) => {
      act(() => {
        while (rafQueue.length > 0) rafQueue.shift()?.(16)
      })
      fireTransformEnd(track)
    }
    try {
      const view = render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
      const user = setupUser()
      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      const track = view.container.querySelector("[data-step-view]")!
      flushSlide(track)
      await user.type(screen.getByRole("textbox", { name: "Email" }), "person@example.com")
      await user.click(screen.getByRole("button", { name: "Continue" }))
      flushSlide(track)
      expect(track).toHaveAttribute("data-step-view", "code")

      expect(screen.getByText(/check your spam folder/i)).toBeInTheDocument()
      const resend = screen.getByRole("button", { name: "Resend code" })
      expect(resend).toBeEnabled()

      mocks.send.mockClear()
      mocks.send.mockResolvedValueOnce({ error: null })
      await user.click(resend)
      expect(mocks.send).toHaveBeenCalledOnce()
      // Resend must stay on "code" without flashing back to "prepare-to-code"
      expect(track).toHaveAttribute("data-step-view", "code")
      expect(screen.getByRole("button", { name: /Resend code \(30s\)/ })).toBeDisabled()

      // Switching email clears resend cooldown and does not leak a 429 rate-limit error
      await user.click(screen.getByRole("button", { name: "Use a different email" }))
      flushSlide(track)
      expect(screen.queryByText(/Too many requests/i)).toBeNull()
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
    } finally {
      window.requestAnimationFrame = origRaf
      window.cancelAnimationFrame = origCancelRaf
    }
  })

  it.each([
    ["/", "/c/me"],
    ["/pricing", "/c/me"],
    ["/download", "/c/me"],
    ["/c-fake", "/c/me"],
    ["/c/../pricing", "/c/me"],
    ["/c/channels/s1/c1?seq=4", "/c/channels/s1/c1?seq=4"],
    ["/c", "/c"],
  ])("restricts native sign-in redirect %s to %s", (rawRedirect, expected) => {
    mocks.tauri = true
    mocks.searchParams = new URLSearchParams({ redirect: rawRedirect })

    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    expect(screen.getByTestId("social-sign-in-props")).toHaveAttribute("data-post-login-url", expected)
  })

  it("keeps relative non-/c redirects intact in a regular browser", () => {
    mocks.tauri = false
    mocks.searchParams = new URLSearchParams({ redirect: "/pricing" })

    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    expect(screen.getByTestId("social-sign-in-props")).toHaveAttribute("data-post-login-url", "/pricing")
  })

  it("shows concise local-agent expectation below sign-in methods without prohibited aria-label on p", () => {
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    const note = screen.getByText(
      "Free to start, no card required. Your AI agents and files stay on your computer.",
    )
    expect(note.tagName).toBe("P")
    expect(note).not.toHaveAttribute("aria-label")
  })

  it("handles browser OAuth callback error once under StrictMode, cleans URL params, and clears on retry", async () => {
    await withSignInUrl(
      "https://alook.ai/sign-in?redirect=%2Fpricing&oauth_provider=google&error=access_denied&error_description=private%20detail",
      async () => {
        render(
          createElement(
            StrictMode,
            null,
            createElement(SignInPageClient, { isProd: true, appleEnabled: false }),
          ),
        )

        const alert = screen.getByTestId("oauth-callback-error")
        expect(alert).toHaveAttribute("role", "alert")
        expect(alert).toHaveTextContent("Sign-in was cancelled. You can try again.")
        expect(alert).not.toHaveTextContent("private detail")
        expect(alert).not.toHaveTextContent("access_denied")

        const failedCalls = mocks.capture.mock.calls.filter(
          ([event]) => event.event === "sign_in_failed",
        )
        expect(failedCalls).toEqual([
          [
            {
              event: "sign_in_failed",
              method: "google",
              failureStage: "provider_callback",
              error: { code: "access_denied" },
              entrySource: "web_direct",
            },
          ],
        ])
        expect(window.location.pathname).toBe("/sign-in")
        expect(window.location.search).toBe("?redirect=%2Fpricing")

        await setupUser().click(screen.getByRole("button", { name: "Continue with email" }))
        await setupUser().click(screen.getByRole("button", { name: "Back" }))
        expect(screen.queryByTestId("oauth-callback-error")).toBeNull()
      },
    )
  })

  it("shows a safe generic message without reflecting arbitrary callback error or provider params", async () => {
    await withSignInUrl(
      "https://alook.ai/sign-in?oauth_provider=evil_provider&error=private%40example.test",
      () => {
        render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
        const alert = screen.getByTestId("oauth-callback-error")
        expect(alert).toHaveTextContent("Couldn't complete sign-in. Try again or use email.")
        expect(alert).not.toHaveTextContent("private@example.test")
        expect(alert).not.toHaveTextContent("evil_provider")
        expect(mocks.capture).toHaveBeenCalledWith({
          event: "sign_in_failed",
          method: "",
          failureStage: "provider_callback",
          error: { code: "private@example.test" },
          entrySource: "web_direct",
        })
        expect(window.location.pathname).toBe("/sign-in")
        expect(window.location.search).toBe("")
      },
    )
  })

  it("ignores browser OAuth callback error params in Tauri", async () => {
    mocks.tauri = true
    await withSignInUrl(
      "https://alook.ai/sign-in?oauth_provider=google&error=access_denied",
      () => {
        render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
        expect(screen.queryByTestId("oauth-callback-error")).toBeNull()
        expect(
          mocks.capture.mock.calls.filter(([event]) => event.event === "sign_in_failed"),
        ).toEqual([])
        expect(window.location.search).toBe("?oauth_provider=google&error=access_denied")
      },
    )
  })

  it("holds the form hidden with zero flash while session is pending and redirects signed-in users via safeRedirectPath", async () => {
    await withStubbedLocationReplace((replaceSpy) => {
      mocks.useSession.mockReturnValue({ data: null, isPending: true, error: null })
      const view = render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
      expect(screen.queryByRole("heading")).toBeNull()
      expect(mocks.capture).not.toHaveBeenCalled()
      expect(replaceSpy).not.toHaveBeenCalled()

      mocks.searchParams = new URLSearchParams("redirect=%2F%5Cevil.com")
      mocks.useSession.mockReturnValue({ data: { user: { id: "u1" } }, isPending: false, error: null })
      view.rerender(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
      expect(screen.queryByRole("heading")).toBeNull()
      expect(mocks.capture).not.toHaveBeenCalled()
      expect(replaceSpy).toHaveBeenCalledExactlyOnceWith("/c/me")
    })
  })

  it("strips internal service-worker update params when redirecting signed-in users", async () => {
    await withStubbedLocationReplace((replaceSpy) => {
      mocks.searchParams = new URLSearchParams(
        "redirect=%2Fc%3F__alook_schema_update%3D26%253Ab1%26__alook_update_budget%3D1",
      )
      mocks.useSession.mockReturnValue({ data: { user: { id: "u1" } }, isPending: false, error: null })
      render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
      expect(replaceSpy).toHaveBeenCalledExactlyOnceWith("/c")
    })
  })

  it.each(["logout=1", "account_deleted=1", "account_deleted=pending"])(
    "bypasses signed-in redirect on ?%s to prevent redirect loops",
    async (query) => {
      await withStubbedLocationReplace((replaceSpy) => {
        mocks.searchParams = new URLSearchParams(query)
        mocks.useSession.mockReturnValue({ data: { user: { id: "u1" } }, isPending: false, error: null })
        render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
        expect(screen.getByRole("heading", { name: /Welcome to\s+Alook/i })).toBeVisible()
        expect(replaceSpy).not.toHaveBeenCalled()
      })
    },
  )

  it("fails open to the sign-in form for deleted/bot users or session errors without looping", async () => {
    await withStubbedLocationReplace((replaceSpy) => {
      mocks.useSession.mockReturnValue({ data: { user: { id: "bot_1", isBot: true } }, isPending: false, error: null })
      const view = render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
      expect(screen.getByRole("heading", { name: /Welcome to\s+Alook/i })).toBeVisible()
      expect(replaceSpy).not.toHaveBeenCalled()

      mocks.useSession.mockReturnValue({ data: null, isPending: false, error: new Error("offline") })
      view.rerender(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
      expect(screen.getByRole("heading", { name: /Welcome to\s+Alook/i })).toBeVisible()
      expect(replaceSpy).not.toHaveBeenCalled()
    })
  })

  it("fetches GET /api/auth/config when initial config props are omitted", async () => {
    const fetchMock = vi.fn(async () => Response.json({ isProd: false, appleEnabled: true }))
    vi.stubGlobal("fetch", fetchMock)
    try {
      render(createElement(SignInPageClient))
      expect(screen.queryByTestId("social-sign-in-props")).toBeNull()
      await flushMicrotask()
      const social = await screen.findByTestId("social-sign-in-props")
      expect(social).toHaveAttribute("data-apple-enabled", "true")
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/config", expect.objectContaining({ signal: expect.any(AbortSignal) }))
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("latches entry unlocked so post-submit session refetch and sign-in updates never unmount the form or trigger a competing location.replace", async () => {
    await withStubbedLocationReplace(async (replaceSpy) => {
      mocks.searchParams = new URLSearchParams("redirect=%2Fc%2Finvite%2Ftok123")
      mocks.useSession.mockReturnValue({ data: null, isPending: true, error: null })
      const view = render(createElement(SignInPageClient, { isProd: false, appleEnabled: false }))
      expect(screen.queryByRole("heading")).toBeNull()

      mocks.useSession.mockReturnValue({ data: null, isPending: false, error: null })
      view.rerender(createElement(SignInPageClient, { isProd: false, appleEnabled: false }))
      const heading = screen.getByRole("heading", { name: /Welcome to\s+Alook/i })
      expect(heading).toBeVisible()
      await setupUser().click(screen.getByRole("button", { name: "Continue with email" }))
      const emailInput = screen.getByRole("textbox", { name: "Email" })
      await setupUser().type(emailInput, "invitee@example.com")

      mocks.useSession.mockReturnValue({ data: null, isPending: true, error: null })
      view.rerender(createElement(SignInPageClient, { isProd: false, appleEnabled: false }))
      expect(screen.getByRole("textbox", { name: "Email" })).toBe(emailInput)
      expect(emailInput).toHaveValue("invitee@example.com")
      expect(replaceSpy).not.toHaveBeenCalled()

      mocks.useSession.mockReturnValue({ data: { user: { id: "u1" } }, isPending: false, error: null })
      view.rerender(createElement(SignInPageClient, { isProd: false, appleEnabled: false }))
      expect(screen.getByRole("textbox", { name: "Email" })).toBe(emailInput)
      expect(emailInput).toHaveValue("invitee@example.com")
      expect(replaceSpy).not.toHaveBeenCalled()
    })
  })

  it.each([
    [
      "DISPOSABLE_EMAIL_NOT_ALLOWED",
      400,
      "Disposable email addresses are not allowed. Please use a permanent email address.",
    ],
    [
      "INVALID_EMAIL_DOMAIN",
      400,
      "This email domain cannot receive emails. Please check the address or use another email.",
    ],
    [
      "ACCOUNT_DELETED",
      403,
      "This account has been deleted and cannot sign in.",
    ],
  ])("surfaces %s (%i) inline under the email input on OTP send", async (code, status, message) => {
    mocks.send.mockResolvedValueOnce({ error: { code, status, message } })
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    await submitEmailStep(setupUser(), "person@example.com")

    expect(screen.getByRole("alert")).toHaveTextContent(message)
    expect(screen.queryByTestId("sign-in-code-pane")).toBeNull()
  })

  it("short-circuits dev sign-in on ACCOUNT_DELETED without falling through to signUp.email", async () => {
    mocks.devSignIn.mockResolvedValueOnce({
      error: {
        code: "ACCOUNT_DELETED",
        status: 403,
        message: "This account has been deleted and cannot sign in.",
      },
    })
    render(createElement(SignInPageClient, { isProd: false, appleEnabled: false }))
    await submitEmailStep(setupUser(), "deleted@example.com", "Sign in")

    expect(mocks.devSignUp).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("This account has been deleted and cannot sign in.")
  })

  it("renders inline fallback when 429 lacks Retry-After on email and resend panes, and clears stale otpError on resend 429", async () => {
    mocks.send.mockResolvedValueOnce({ error: { status: 429 } })
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
    const user = setupUser()
    await submitEmailStep(user, "person@example.com")

    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests. Wait a moment and try again.")

    mocks.send.mockResolvedValueOnce({ error: null })
    await user.click(screen.getByRole("button", { name: "Continue" }))
    expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()

    // Resend 429 without Retry-After routes fallback to OTP error
    mocks.send.mockResolvedValueOnce({
      error: { status: 429, message: "Too many requests. Try again in 60s." },
    })
    await user.click(screen.getByRole("button", { name: "Resend code" }))
    expect(screen.getByTestId("otp-field-stub")).toHaveAttribute(
      "data-error",
      "Too many requests. Try again in 60s.",
    )

    // Resend 429 WITH Retry-After clears stale otpError and sets countdown
    mocks.send.mockImplementationOnce(
      async ({ fetchOptions }: { fetchOptions?: { onError?: (ctx: { response: Response }) => void } }) => {
        fetchOptions?.onError?.({
          response: new Response(null, { status: 429, headers: { "Retry-After": "12" } }),
        })
        return { error: { status: 429, message: "Too many requests" } }
      },
    )
    await user.click(screen.getByRole("button", { name: "Resend code" }))
    expect(screen.getByTestId("otp-field-stub")).toHaveAttribute("data-error", "")
    expect(screen.getByRole("button", { name: "Resend code (12s)" })).toBeDisabled()
  })

  it.each([
    [
      "DISPOSABLE_EMAIL_NOT_ALLOWED",
      "Disposable email addresses are not allowed. Use a permanent email address or another account.",
    ],
    [
      "INVALID_EMAIL_DOMAIN",
      "This email domain cannot receive emails. Try another sign-in method or use a different email.",
    ],
    [
      "ACCOUNT_DELETED",
      "This account has been deleted and cannot sign in.",
    ],
  ])("maps Web OAuth callback ?error=%s to user-facing copy and cleans query params", async (code, expectedMessage) => {
    await withSignInUrl(
      `https://alook.ai/sign-in?oauth_provider=github&error=${code}&error_description=internal`,
      () => {
        render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))
        const alert = screen.getByTestId("oauth-callback-error")
        expect(alert).toHaveTextContent(expectedMessage)
        expect(alert).not.toHaveTextContent("internal")
        expect(window.location.search).toBe("")
      },
    )
  })

  it("lazily activates interaction-only Turnstile on focus/input, keeps Submit enabled, sends X-Turnstile-Token, resets after error, and leaves OAuth untouched", async () => {
    const ts = installTurnstileHarness()
    try {
      const user = setupUser()
      render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: true,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
      )
      expect(screen.getByTestId("social-sign-in-props")).toBeVisible()
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(ts.renderWidget).not.toHaveBeenCalled()

      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      await flushMicrotask()
      // Initial email step must NOT eagerly load Turnstile or disable Continue
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(ts.renderWidget).not.toHaveBeenCalled()

      const submitBtn = screen.getByRole("button", { name: "Continue" })
      expect(submitBtn).toBeEnabled()

      // Empty/invalid submit triggers native validation without activating Turnstile
      await user.click(submitBtn)
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(ts.renderWidget).not.toHaveBeenCalled()

      // Focusing/typing email activates Turnstile lazily with interaction-only + auto-refresh + action binding + 0px slot
      const emailInput = screen.getByRole("textbox", { name: "Email" })
      await user.type(emailInput, "alice@gmail.com")
      await flushMicrotask()
      const slot = screen.getByTestId("sign-in-turnstile")
      expect(slot).not.toHaveClass("min-h-16.25")
      expect(ts.renderWidget).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({
          sitekey: TEST_TURNSTILE_SITE_KEY,
          size: "flexible",
          appearance: "interaction-only",
          "refresh-expired": "auto",
          action: "email-otp-send",
        }),
      )
      expect(submitBtn).toBeEnabled()
      expect(mocks.send).not.toHaveBeenCalled()

      await ts.emitToken("sign-in-turnstile", "ts-tok-fail")
      mocks.send.mockResolvedValueOnce({
        error: { status: 403, message: "Verification check failed. Please try again." },
      })
      await user.click(submitBtn)
      expect(ts.resetWidget).toHaveBeenCalledTimes(1)
      expect(ts.resetWidget).toHaveBeenCalledWith("widget-1")

      ts.resetWidget.mockClear()
      await ts.emitToken("sign-in-turnstile", "ts-tok-abc")
      expect(submitBtn).toBeEnabled()
      await user.click(submitBtn)

      expect(mocks.send).toHaveBeenLastCalledWith({
        email: "alice@gmail.com",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "X-Turnstile-Token": "ts-tok-abc" },
        }),
      })
      // Successful initial email-pane send transitions to code pane without redundantly resetting exiting widget.
      expect(ts.resetWidget).not.toHaveBeenCalled()
    } finally {
      ts.restore()
    }
  })

  it("auto-submits once when Submit is clicked before token arrives, and cancels pending submit on edit, Back, or failure", async () => {
    const ts = installTurnstileHarness()
    try {
      const user = setupUser()
      render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
      )
      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      const emailInput = screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement

      // 1) Simulate DOM autofill without focus -> valid submit activates Turnstile, shows Verifying..., and auto-submits once on token
      fireEvent.change(emailInput, { target: { value: "auto@example.com" } })
      await flushMicrotask()
      fireEvent.click(screen.getByRole("button", { name: "Continue" }))
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()
      expect(mocks.send).not.toHaveBeenCalled()

      // Editing email mid-verify cancels pending auto-submit cleanly
      fireEvent.change(emailInput, { target: { value: "edited@example.com" } })
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
      await ts.emitToken("sign-in-turnstile", "ts-tok-edited-ignored")
      expect(mocks.send).not.toHaveBeenCalled()

      // Expired token clears stale token without disabling Continue; clicking Continue waits & auto-submits on refreshed token
      await ts.emitCallback("sign-in-turnstile", "expired-callback")
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
      await user.click(screen.getByRole("button", { name: "Continue" }))
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()

      // Interactive challenge expands slot with min-h-16.25; after-interactive collapses it
      await ts.emitCallback("sign-in-turnstile", "before-interactive-callback")
      expect(screen.getByTestId("sign-in-turnstile")).toHaveClass("min-h-16.25")
      await ts.emitCallback("sign-in-turnstile", "after-interactive-callback")
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")

      // Clicking Back mid-verify aborts pending submit and unmounts Turnstile
      await user.click(screen.getByRole("button", { name: "Back" }))
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      await ts.emitToken("sign-in-turnstile", "ts-tok-late-after-back")
      expect(mocks.send).not.toHaveBeenCalled()

      // Re-entering email pane with existing email activates Turnstile lazily; submit before token auto-submits ONCE
      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      await flushMicrotask()
      await user.click(screen.getByRole("button", { name: "Continue" }))
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()

      // Failure mid-verify clears Verifying... to inline Retry without a 65px blank slot
      await ts.emitCallback("sign-in-turnstile", "error-callback")
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()

      // Retry re-enables Continue; submitting enters Verifying... and auto-submits once on token (duplicate ignored)
      await user.click(screen.getByRole("button", { name: "Retry" }))
      await flushMicrotask()
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
      await user.click(screen.getByRole("button", { name: "Continue" }))
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()
      await ts.emitToken("sign-in-turnstile", "ts-tok-once")
      await ts.emitToken("sign-in-turnstile", "ts-tok-once")
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
        email: "edited@example.com",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "X-Turnstile-Token": "ts-tok-once" },
        }),
      })
    } finally {
      ts.restore()
    }
  })

  it("shows inline Retry on Turnstile failure and re-renders on click, while skipping Turnstile when unconfigured", async () => {
    const ts = installTurnstileHarness()
    try {
      const user = setupUser()
      const { unmount } = render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
      )
      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      fireEvent.focus(screen.getByRole("textbox", { name: "Email" }))
      await flushMicrotask()
      expect(ts.renderWidget).toHaveBeenCalledTimes(1)

      await ts.emitCallback("sign-in-turnstile", "error-callback")
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()

      await user.click(screen.getByRole("button", { name: "Retry" }))
      await flushMicrotask()
      expect(ts.renderWidget).toHaveBeenCalledTimes(2)

      await ts.emitToken("sign-in-turnstile", "ts-tok-recovered")
      expect(screen.queryByText("Verification check failed to load.")).toBeNull()
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
      unmount()

      render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: "",
        }),
      )
      await user.click(screen.getByRole("button", { name: "Continue with email" }))
      fireEvent.focus(screen.getByRole("textbox", { name: "Email" }))
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
    } finally {
      ts.restore()
    }
  })

  it("mounts Turnstile from runtime GET /api/auth/config turnstileSiteKey even when NEXT_PUBLIC_TURNSTILE_SITE_KEY is unset", async () => {
    const ts = installTurnstileHarness()
    const originalEnv = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    )
    vi.stubGlobal("fetch", fetchMock)

    try {
      const user = setupUser()
      render(createElement(SignInPageClient))
      const emailMethodButton = await screen.findByRole("button", {
        name: "Continue with email",
        })
      await user.click(emailMethodButton)
      fireEvent.focus(screen.getByRole("textbox", { name: "Email" }))
      await flushMicrotask()
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auth/config",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      )
      expect(screen.getByTestId("sign-in-turnstile")).toBeInTheDocument()
      expect(ts.renderWidget).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({
          sitekey: TEST_TURNSTILE_SITE_KEY,
          appearance: "interaction-only",
          "refresh-expired": "auto",
          action: "email-otp-send",
        }),
      )
    } finally {
      vi.unstubAllGlobals()
      ts.restore()
      if (originalEnv !== undefined) process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = originalEnv
    }
  })

  it("recovers via inline Retry when Turnstile script hangs (12s timeout), render returns undefined, or timeout-callback fires", async () => {
    // 1) Hanging script load times out after 12s, removes stuck <script>, shows Retry, and Retry loads a fresh script.
    vi.useFakeTimers()
    delete window.turnstile
    const scriptSelector =
      'script[src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"]'
    document.querySelectorAll(scriptSelector).forEach((el) => el.remove())

    try {
      const { unmount } = render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
      )
      fireEvent.click(screen.getByRole("button", { name: "Continue with email" }))
      expect(document.querySelector(scriptSelector)).toBeNull()
      fireEvent.focus(screen.getByRole("textbox", { name: "Email" }))
      const firstScript = document.querySelector<HTMLScriptElement>(scriptSelector)
      expect(firstScript).not.toBeNull()

      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000)
      })
      expect(document.querySelector(scriptSelector)).toBeNull()
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()

      fireEvent.click(screen.getByRole("button", { name: "Retry" }))
      const secondScript = document.querySelector<HTMLScriptElement>(scriptSelector)
      expect(secondScript).not.toBeNull()
      expect(secondScript).not.toBe(firstScript)

      const ts = installTurnstileHarness()
      await act(async () => {
        secondScript!.dispatchEvent(new Event("load"))
        await Promise.resolve()
      })
      expect(ts.renderWidget).toHaveBeenCalledTimes(1)

      // 2) timeout-callback clears token, disables submit, and surfaces inline Retry.
      await ts.emitToken("sign-in-turnstile", "ts-tok-before-timeout")
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
      await ts.emitCallback("sign-in-turnstile", "timeout-callback")
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()
      unmount()

      // 3) api.render() returning undefined treats widget as failed and surfaces inline Retry.
      window.turnstile = {
        render: vi.fn(() => undefined),
        reset: vi.fn(),
        remove: vi.fn(),
      }
      render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
      )
      fireEvent.click(screen.getByRole("button", { name: "Continue with email" }))
      fireEvent.focus(screen.getByRole("textbox", { name: "Email" }))
      await flushMicrotask()
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()
      expect(screen.getByRole("button", { name: "Retry" })).toBeVisible()
      expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
    } finally {
      vi.useRealTimers()
      delete window.turnstile
      document.querySelectorAll(scriptSelector).forEach((el) => el.remove())
    }
  })

  it("mounts resend Turnstile on demand, auto-sends once token is issued, unmounts cleanly, and opens a fresh challenge after cooldown", async () => {
    vi.useFakeTimers()
    const ts = installTurnstileHarness()

    try {
      render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
        }),
      )

      fireEvent.click(screen.getByRole("button", { name: "Continue with email" }))
      fireEvent.change(screen.getByRole("textbox", { name: "Email" }), {
        target: { value: "alice@example.com" },
      })
      await flushMicrotask()
      await ts.emitToken("sign-in-turnstile", "ts-email-1")
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Continue" }))
        await Promise.resolve()
      })

      expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(ts.renderWidget).toHaveBeenCalledTimes(1)
      const resendBtn = screen.getByRole("button", { name: "Resend code" })
      expect(resendBtn).toBeEnabled()

      mocks.send.mockClear()
      fireEvent.click(resendBtn)
      await flushMicrotask()

      const resendSlot = screen.getByTestId("sign-in-resend-turnstile")
      expect(resendSlot).toBeInTheDocument()
      expect(resendSlot).not.toHaveClass("min-h-16.25")
      expect(ts.renderWidget).toHaveBeenCalledTimes(2)
      expect(ts.renderWidget).toHaveBeenLastCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({
          sitekey: TEST_TURNSTILE_SITE_KEY,
          appearance: "interaction-only",
          "refresh-expired": "auto",
          action: "email-otp-resend",
        }),
      )
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()
      expect(mocks.send).not.toHaveBeenCalled()

      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-1")

      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
        email: "alice@example.com",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "X-Turnstile-Token": "ts-resend-1" },
        }),
      })
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(ts.removeWidget).toHaveBeenCalledWith("widget-2")
      expect(screen.getByRole("button", { name: "Resend code (30s)" })).toBeDisabled()

      for (let i = 0; i < 30; i += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_000)
        })
      }
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(screen.getByRole("button", { name: "Resend code" })).toBeEnabled()

      mocks.send.mockClear()
      fireEvent.click(screen.getByRole("button", { name: "Resend code" }))
      await flushMicrotask()

      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      expect(ts.renderWidget).toHaveBeenCalledTimes(3)
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()
      expect(mocks.send).not.toHaveBeenCalled()

      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-2")
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
        email: "alice@example.com",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "X-Turnstile-Token": "ts-resend-2" },
        }),
      })
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(ts.removeWidget).toHaveBeenCalledWith("widget-3")
    } finally {
      vi.useRealTimers()
      ts.restore()
    }
  })

  it("keeps resend Turnstile mounted on widget error or timeout with Retry recovery and auto-submits once recovered", async () => {
    const ts = installTurnstileHarness()
    try {
      const user = setupUser()
      await enterOtpStepWithTurnstile(user, ts, "ts-email-err")

      await user.click(screen.getByRole("button", { name: "Resend code" }))
      await flushMicrotask()
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()

      await ts.emitCallback("sign-in-resend-turnstile", "error-callback")
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()
      expect(screen.getByRole("button", { name: "Resend code" })).toBeDisabled()

      await user.click(screen.getByRole("button", { name: "Retry" }))
      await flushMicrotask()
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()

      await ts.emitCallback("sign-in-resend-turnstile", "timeout-callback")
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()

      await user.click(screen.getByRole("button", { name: "Retry" }))
      await flushMicrotask()
      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-recovered")
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
        email: "alice@example.com",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "X-Turnstile-Token": "ts-resend-recovered" },
        }),
      })
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
    } finally {
      ts.restore()
    }
  })

  it("surfaces resend API rejection without an infinite auto-submit loop and allows manual retry once refreshed", async () => {
    const ts = installTurnstileHarness()
    try {
      const user = setupUser()
      await enterOtpStepWithTurnstile(user, ts, "ts-email-api-err")

      mocks.send.mockResolvedValueOnce({
        error: { status: 403, message: "Verification check failed. Please try again." },
      })
      await user.click(screen.getByRole("button", { name: "Resend code" }))
      await flushMicrotask()

      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-rejected")

      expect(mocks.send).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("otp-field-stub")).toHaveAttribute(
        "data-error",
        "Verification check failed. Please try again.",
      )
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      expect(ts.resetWidget).toHaveBeenCalledWith("widget-2")
      expect(screen.getByRole("button", { name: "Verifying..." })).toBeDisabled()

      // Duplicate consumed token must never re-submit, and a fresh token must not auto-loop.
      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-rejected")
      expect(mocks.send).toHaveBeenCalledTimes(1)

      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-fresh")
      expect(mocks.send).toHaveBeenCalledTimes(1)
      const retryResendBtn = screen.getByRole("button", { name: "Resend code" })
      expect(retryResendBtn).toBeEnabled()

      mocks.send.mockResolvedValueOnce({ error: null })
      await user.click(retryResendBtn)
      expect(mocks.send).toHaveBeenCalledTimes(2)
      expect(mocks.send).toHaveBeenLastCalledWith({
        email: "alice@example.com",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "X-Turnstile-Token": "ts-resend-fresh" },
        }),
      })
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(screen.getByRole("button", { name: "Resend code (30s)" })).toBeDisabled()
    } finally {
      ts.restore()
    }
  })

  it("collapses resend Turnstile on leaving OTP step and resends immediately without Turnstile when disabled", async () => {
    const ts = installTurnstileHarness()
    try {
      const user = setupUser()
      const { unmount } = await enterOtpStepWithTurnstile(user, ts, "ts-email-leave-1")
      await user.click(screen.getByRole("button", { name: "Resend code" }))
      await flushMicrotask()
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()

      await user.click(screen.getByRole("button", { name: "Use a different email" }))
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(ts.removeWidget).toHaveBeenCalledWith("widget-2")

      await flushMicrotask()
      await ts.emitToken("sign-in-turnstile", "ts-email-leave-2")
      await user.click(screen.getByRole("button", { name: "Continue" }))
      expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(screen.getByRole("button", { name: "Resend code" })).toBeEnabled()
      unmount()

      // When Turnstile is disabled, Resend fires immediately without mounting TurnstileSlot.
      mocks.send.mockClear()
      render(
        createElement(SignInPageClient, {
          isProd: true,
          appleEnabled: false,
          turnstileSiteKey: "",
        }),
      )
      await submitEmailStep(user, "review@alook.ai")
      mocks.send.mockClear()
      await user.click(screen.getByRole("button", { name: "Resend code" }))
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
        email: "review@alook.ai",
        type: "sign-in",
        fetchOptions: expect.not.objectContaining({
          headers: expect.anything(),
        }),
      })
    } finally {
      ts.restore()
    }
  })

  it("collapses resend Turnstile and ignores late resend tokens when submitting a 6-digit OTP", async () => {
    const ts = installTurnstileHarness()
    let resolveVerify: ((result: { error: { code: string; status: number } }) => void) | null = null
    mocks.verify.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve
        }),
    )

    try {
      const user = setupUser()
      await enterOtpStepWithTurnstile(user, ts, "ts-email-race")

      await user.click(screen.getByRole("button", { name: "Resend code" }))
      await flushMicrotask()
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      const lateResendCallback = ts.callbacksByTestId.get("sign-in-resend-turnstile")?.callback

      let verifyPromise!: Promise<void>
      act(() => {
        verifyPromise = mocks.verifyInput!("123456")
      })

      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(ts.removeWidget).toHaveBeenCalledWith("widget-2")
      expect(screen.getByRole("button", { name: "Resend code" })).toBeDisabled()

      await act(async () => {
        lateResendCallback?.("ts-resend-late")
        await Promise.resolve()
      })
      expect(mocks.send).not.toHaveBeenCalled()
      expect(screen.getByRole("button", { name: "Resend code" })).toBeDisabled()

      await act(async () => {
        resolveVerify?.({ error: { code: "INVALID_OTP", status: 400 } })
        await verifyPromise
      })
      expect(screen.getByRole("button", { name: "Resend code" })).toBeEnabled()
    } finally {
      ts.restore()
    }
  })

  it("renders password input in self-hosted mode (localPasswordRequired=true) and submits user password without DEV_PASSWORD or signUp fallback", async () => {
    mocks.devSignIn.mockResolvedValueOnce({
      error: { message: "Invalid email or password" },
    })
    const user = setupUser()
    render(
      createElement(SignInPageClient, {
        isProd: false,
        appleEnabled: false,
        localPasswordRequired: true,
      }),
    )

    await user.click(screen.getByRole("button", { name: "Continue with email" }))
    const emailInput = screen.getByRole("textbox", { name: "Email" })
    const passwordInput = screen.getByLabelText("Password") as HTMLInputElement
    expect(passwordInput.type).toBe("password")

    await user.type(emailInput, "owner@local.alook")
    await user.type(passwordInput, "my-random-owner-secret")
    await user.click(screen.getByRole("button", { name: "Sign in" }))

    expect(mocks.devSignIn).toHaveBeenCalledWith(
      { email: "owner@local.alook", password: "my-random-owner-secret" },
      expect.any(Object),
    )
    expect(mocks.devSignUp).not.toHaveBeenCalled()
    expect(screen.getByText("Invalid email or password")).toBeVisible()
  })

  it("shows plain-language fallbacks on 429 without Retry-After and OTP verify network throws", async () => {
    mocks.send.mockResolvedValueOnce({ error: { status: 429 } })
    const user = setupUser()
    render(createElement(SignInPageClient, { isProd: true, appleEnabled: false }))

    await submitEmailStep(user, "alice@example.com")
    expect(screen.getByText("Too many requests. Wait a moment and try again.")).toBeVisible()

    mocks.send.mockResolvedValueOnce({ error: { status: 400, message: "Failed to send code" } })
    await user.click(screen.getByRole("button", { name: "Continue" }))
    expect(
      screen.getByText("Couldn't send the sign-in code. Check your email address and try again."),
    ).toBeVisible()

    mocks.send.mockResolvedValueOnce({ error: { status: 400, message: "Domain blocked" } })
    await user.click(screen.getByRole("button", { name: "Continue" }))
    expect(screen.getByText("Domain blocked")).toBeVisible()

    mocks.send.mockResolvedValueOnce({ error: null })
    await user.click(screen.getByRole("button", { name: "Continue" }))
    mocks.verify.mockResolvedValueOnce({ error: { message: "Code expired" } })
    await act(async () => {
      await mocks.verifyInput?.("123456")
    })
    expect(screen.getByTestId("otp-field-stub")).toHaveAttribute("data-error", "Code expired")

    mocks.verify.mockRejectedValueOnce(new Error("network down"))
    await act(async () => {
      await mocks.verifyInput?.("123456")
    })
    expect(screen.getByTestId("otp-field-stub")).toHaveAttribute(
      "data-error",
      "That code didn't work. Check the 6-digit code or request a new one.",
    )
  })
})
