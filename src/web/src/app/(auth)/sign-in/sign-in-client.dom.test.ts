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
  mobile: false,
  clientPlatform: "desktop" as "mobile" | "desktop" | "unknown",
  nativeOauthConnect: vi.fn(),
  nativeOauthStart: vi.fn(),
  nativeOauthCancel: vi.fn(),
  nativeOauthDispose: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => mocks.tauri,
  isMobile: () => mocks.mobile,
  getClientPlatform: () => mocks.clientPlatform,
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
  }: { autoFocus?: boolean; error?: string; onChange: (value: string) => Promise<void> }) => {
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
  }: { postLoginUrl: string; appleEnabled: boolean; lastUsedMethod?: LoginMethod | null }) =>
    createElement("div", {
      "data-testid": "social-sign-in-props",
      "data-post-login-url": postLoginUrl,
      "data-apple-enabled": String(appleEnabled),
      "data-last-used": lastUsedMethod ?? "",
    }),
}))
vi.mock("@/components/brand/gradient-background", () => ({ GradientBackground: () => null }))
vi.mock("@/components/brand/logo", () => ({ Logo: () => null }))
vi.mock("@/components/home/landing-shell-motion", () => ({ LandingShellMotion: () => null }))
vi.mock("@/components/home/landing-shell-motion.module.css", () => ({ default: {} }))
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

const signInElement = (props: SignInPageClientProps = {}) =>
  createElement(SignInPageClient, { isProd: true, appleEnabled: false, ...props })
const renderSignIn = (props?: SignInPageClientProps) => render(signInElement(props))
const getButton = (name: string | RegExp) => screen.getByRole("button", { name })
const getEmailInput = () => screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement
const flushMicrotask = () => act(async () => { await Promise.resolve() })
const submitOtp = (code = "123456") => act(async () => { await mocks.verifyInput?.(code) })
const expectOtpError = (expected: string) =>
  expect(screen.getByTestId("otp-field-stub")).toHaveAttribute("data-error", expected)
const expectWelcomeVisible = () =>
  expect(screen.getByRole("heading", { name: /Welcome to\s+Alook/i })).toBeVisible()

function setSession(overrides: Partial<ReturnType<typeof mocks.useSession>> = {}) {
  mocks.useSession.mockReturnValue({ data: null, isPending: false, error: null, ...overrides })
}

function mockMatchMedia(matcher: boolean | ((query: string) => boolean)) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: typeof matcher === "function" ? matcher(query) : matcher,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as never
}

function fireTransformEnd(target: Element) {
  act(() => {
    const ev = new Event("transitionend", { bubbles: true })
    Object.defineProperty(ev, "propertyName", { value: "transform" })
    fireEvent(target, ev)
  })
}

async function withRafQueue(run: (rafQueue: FrameRequestCallback[]) => void | Promise<void>) {
  const rafQueue: FrameRequestCallback[] = []
  const origRaf = window.requestAnimationFrame
  const origCancelRaf = window.cancelAnimationFrame
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafQueue.push(cb)
    return rafQueue.length
  }) as typeof window.requestAnimationFrame
  window.cancelAnimationFrame = vi.fn()
  try {
    await run(rafQueue)
  } finally {
    window.requestAnimationFrame = origRaf
    window.cancelAnimationFrame = origCancelRaf
  }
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

async function withMockedFetch(
  impl: () => Promise<Response>,
  run: (fetchMock: ReturnType<typeof vi.fn>) => void | Promise<void>,
) {
  const fetchMock = vi.fn(impl)
  vi.stubGlobal("fetch", fetchMock)
  try {
    await run(fetchMock)
  } finally {
    vi.unstubAllGlobals()
  }
}

async function submitEmailStep(user: ReturnType<typeof setupUser>, email: string, submitLabel = "Continue") {
  await user.click(getButton("Continue with email"))
  await user.type(getEmailInput(), email)
  await user.click(getButton(submitLabel))
}

function expectSignInFailed(
  method: string,
  failureStage: string,
  error: unknown,
  options: { entrySource?: string; last?: boolean } = {},
) {
  const payload = {
    event: "sign_in_failed",
    method,
    failureStage,
    error,
    entrySource: options.entrySource ?? "web_direct",
  }
  if (options.last) expect(mocks.capture).toHaveBeenLastCalledWith(payload)
  else expect(mocks.capture).toHaveBeenCalledWith(payload)
}

function expectOAuthAlert(expectedText: string, forbidden: string[] = []) {
  const alert = screen.getByTestId("oauth-callback-error")
  expect(alert).toHaveTextContent(expectedText)
  for (const text of forbidden) expect(alert).not.toHaveTextContent(text)
  return alert
}

function installTurnstileHarness() {
  const callbacksByTestId = new Map<string, TurnstileCallbacks>()
  const renderWidget = vi.fn(
    (container: HTMLElement, options: TurnstileCallbacks & { sitekey?: string }) => {
      callbacksByTestId.set(container.getAttribute("data-testid") ?? "", options)
      return `widget-${renderWidget.mock.calls.length}`
    },
  )
  const resetWidget = vi.fn()
  const removeWidget = vi.fn()
  window.turnstile = { render: renderWidget, reset: resetWidget, remove: removeWidget }
  return {
    callbacksByTestId,
    renderWidget,
    resetWidget,
    removeWidget,
    emitToken: (testId: string, token: string) =>
      act(async () => {
        callbacksByTestId.get(testId)?.callback?.(token)
        await Promise.resolve()
      }),
    emitCallback: (testId: string, key: Exclude<keyof TurnstileCallbacks, "callback">) =>
      act(async () => { callbacksByTestId.get(testId)?.[key]?.() }),
    restore: () => { delete window.turnstile },
  }
}

type TurnstileHarness = ReturnType<typeof installTurnstileHarness>

async function withTurnstileHarness(run: (ts: TurnstileHarness) => void | Promise<void>) {
  const ts = installTurnstileHarness()
  try {
    await run(ts)
  } finally {
    ts.restore()
  }
}

function expectTurnstileRender(
  ts: TurnstileHarness,
  action: "email-otp-send" | "email-otp-resend",
  options: { last?: boolean; size?: string } = {},
) {
  const expected = {
    sitekey: TEST_TURNSTILE_SITE_KEY,
    appearance: "interaction-only",
    "refresh-expired": "auto",
    action,
    ...(options.size ? { size: options.size } : {}),
  }
  const matcher = options.last ? "toHaveBeenLastCalledWith" : "toHaveBeenCalledWith"
  expect(ts.renderWidget)[matcher](expect.any(HTMLElement), expect.objectContaining(expected))
}

function expectTurnstileOtpSend(email: string, token: string, mode: "once" | "last" = "once") {
  const expected = {
    email,
    type: "sign-in",
    fetchOptions: expect.objectContaining({ headers: { "X-Turnstile-Token": token } }),
  }
  if (mode === "last") expect(mocks.send).toHaveBeenLastCalledWith(expected)
  else expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expected)
}

function expectTurnstileLoadFailed(submitLabel = "Continue") {
  expect(screen.getByText("Verification check failed to load.")).toBeVisible()
  expect(getButton(submitLabel)).toBeDisabled()
}

function expectResendRemoved(ts: TurnstileHarness, widgetId: string) {
  expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
  expect(ts.removeWidget).toHaveBeenCalledWith(widgetId)
}

async function focusEmailStep(user?: ReturnType<typeof setupUser>) {
  if (user) await user.click(getButton("Continue with email"))
  else fireEvent.click(getButton("Continue with email"))
  fireEvent.focus(getEmailInput())
  await flushMicrotask()
}

async function openResendTurnstile(user?: ReturnType<typeof setupUser>) {
  await clickButtonAndFlush("Resend code", user)
  const slot = screen.getByTestId("sign-in-resend-turnstile")
  expect(slot).toBeVisible()
  return slot
}

async function clickButtonAndFlush(label: string, user?: ReturnType<typeof setupUser>) {
  if (user) await user.click(getButton(label))
  else fireEvent.click(getButton(label))
  await flushMicrotask()
}

async function enterOtpStepWithTurnstile(
  user: ReturnType<typeof setupUser> | null,
  ts: TurnstileHarness,
  token: string,
  email = "alice@example.com",
) {
  const view = renderSignIn({ turnstileSiteKey: TEST_TURNSTILE_SITE_KEY })
  if (user) {
    await user.click(getButton("Continue with email"))
    await user.type(getEmailInput(), email)
  } else {
    fireEvent.click(getButton("Continue with email"))
    fireEvent.change(getEmailInput(), { target: { value: email } })
  }
  await flushMicrotask()
  await ts.emitToken("sign-in-turnstile", token)
  if (user) await user.click(getButton("Continue"))
  else await clickButtonAndFlush("Continue")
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
    setSession()
    mocks.verifyInput = undefined
    mocks.searchParams = new URLSearchParams("redirect=%2Fc%2Fme")
    mockMatchMedia(true)
  })

  it("enables the same email entry only after hydration and handles its first enabled click", async () => {
    const element = signInElement({ appleEnabled: true })
    const container = document.createElement("div")
    container.innerHTML = renderToString(element)
    document.body.appendChild(container)
    const entry = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Continue with email",
    )!
    expect(entry).toBeDisabled()
    const user = setupUser()
    await user.click(entry)
    expect(container.querySelector('input[type="email"]')).toBeNull()

    render(element, { container, hydrate: true })
    expect(getButton("Continue with email")).toBe(entry)
    expect(entry).toBeEnabled()
    await user.click(entry)
    expect(getEmailInput()).toBeVisible()
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it("shows only method buttons before opening a separate email screen", async () => {
    renderSignIn({ appleEnabled: true })
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.getByRole("heading", { name: /Welcome to\s+Alook/i })).toBeVisible()
    expect(screen.getByTestId("social-sign-in-props")).toBeVisible()
    await setupUser().click(getButton("Continue with email"))
    expect(getEmailInput()).toBeVisible()
    expect(screen.queryByTestId("social-sign-in-props")).toBeNull()
    expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
  })

  it("does not claim removal is complete while deletion remains pending", () => {
    mocks.searchParams = new URLSearchParams("account_deleted=pending")
    renderSignIn()
    expect(screen.getByRole("status")).toHaveTextContent("Account deletion requested")
    expect(screen.getByRole("status")).toHaveTextContent("cancel billing and delete your data")
    expect(screen.queryByText("Your account and its data were removed.")).toBeNull()
  })

  it("sends OTP and verifies code immediately without requiring a checkbox or modal, then allows switching email", async () => {
    renderSignIn({ appleEnabled: true })
    const user = setupUser()

    await submitEmailStep(user, "person@example.com")

    expect(mocks.send).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledWith(
      expect.objectContaining({ email: "person@example.com", type: "sign-in" }),
    )
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    expect(screen.queryByTestId("social-sign-in-props")).toBeNull()
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeVisible()

    await submitOtp("123456")
    expect(mocks.verify).toHaveBeenCalledExactlyOnceWith({
      email: "person@example.com",
      otp: "123456",
    })

    await user.click(getButton("Change email"))
    expect(getEmailInput()).toHaveValue("person@example.com")
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    await user.click(getButton("Back"))
    expect(screen.queryByRole("textbox")).toBeNull()
    await user.click(getButton("Continue with email"))
    expect(getEmailInput()).toHaveValue("person@example.com")
  })

  it("preserves development sign-in and signup fallback immediately on submit", async () => {
    mocks.devSignIn.mockResolvedValue({ error: { message: "Account not found" } })
    mocks.devSignUp.mockResolvedValue({ error: { message: "Try again" } })
    renderSignIn({ isProd: false })
    const user = setupUser()

    await submitEmailStep(user, "person@example.com", "Sign in")

    expect(mocks.devSignIn).toHaveBeenCalledOnce()
    expect(mocks.devSignUp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ email: "person@example.com", name: "person" }),
      expect.any(Object),
    )
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    expect(getButton("Sign in")).toBeEnabled()
  })

  it.each(
    [true, false].flatMap((isProd) =>
      ["", "not-an-email"].map((email) => ({ isProd, email })),
    ),
  )(
    "with isProd=$isProd, validates '$email' natively before sending",
    async ({ isProd, email }) => {
      renderSignIn({ isProd })
      const user = setupUser()
      await user.click(getButton("Continue with email"))
      const input = getEmailInput()
      const label = isProd ? "Continue" : "Sign in"
      const request = isProd ? mocks.send : mocks.devSignIn
      const onInvalid = vi.fn()
      input.addEventListener("invalid", onInvalid)

      expect(input).toBeRequired()
      expect(input).toHaveAttribute("type", "email")
      if (email) await user.type(input, email)
      await user.click(getButton(label))

      expect(onInvalid).toHaveBeenCalledOnce()
      expect(request).not.toHaveBeenCalled()
    },
  )

  it("renders Last used from SSR prop or client cookie and keeps exact button accessible names intact", () => {
    const first = renderSignIn({ appleEnabled: true, initialLastUsedMethod: "email" })
    const emailButton = getButton("Continue with email")
    expect(emailButton).toHaveAttribute("aria-describedby", "last-used-email-badge")
    expect(screen.getByTestId("last-used-email")).toHaveTextContent("Last used")
    first.unmount()

    mocks.getLastUsedLoginMethod.mockReturnValue("github")
    renderSignIn({ appleEnabled: true })
    expect(screen.getByTestId("social-sign-in-props")).toHaveAttribute(
      "data-last-used",
      "github",
    )
  })

  it("reports a pending landing CTA before the sign-in page view and consumes it once", async () => {
    await withSignInUrl("https://alook.ai/", () => {
      try {
        expect(handoffLandingSignInCta("get_started", "/sign-in")).toBe(true)
        window.history.replaceState(null, "", "/sign-in")
        const element = signInElement()
        render(element).unmount()
        render(element)
        expect(mocks.capture.mock.calls.map(([event]) => event)).toEqual([
          { event: "landing_cta_clicked", ctaName: "get_started", sourcePath: "/" },
          { event: "login_page_view", entrySource: "web_landing" },
          { event: "login_page_view", entrySource: "web_landing" },
        ])
      } finally {
        sessionStorage.clear()
      }
    })
  })

  it("segments login_page_view by invite, desktop, landing attribution, OAuth retry, and logout reset", () => {
    const dom = Reflect.get(globalThis, "jsdom")
    const originalUrl = window.location.href
    const mountAt = (url: string) => {
      dom.reconfigure({ url })
      mocks.searchParams = new URLSearchParams(window.location.search)
      renderSignIn().unmount()
    }
    const expectPageView = (url: string, entrySource: string) => {
      mountAt(url)
      expect(mocks.capture).toHaveBeenLastCalledWith({ event: "login_page_view", entrySource })
    }
    const seedLandingAttribution = (pageLocation = "https://alook.ai/download") => {
      sessionStorage.setItem(
        "alook:landing-attribution",
        JSON.stringify({ pageLocation, pageReferrer: "", expiresAt: Date.now() + 60_000 }),
      )
    }
    try {
      sessionStorage.clear()
      seedLandingAttribution("https://alook.ai/")
      expectPageView("https://alook.ai/sign-in?redirect=%2Fc%2Finvite%2Ftok1%3Fautojoin%3D1", "invite")

      // OAuth callback error after landing -> invite preserves "invite" despite stale landing attribution
      mountAt("https://alook.ai/sign-in?oauth_provider=google&error=access_denied")
      expectSignInFailed("google", "provider_callback", { code: "access_denied" }, { entrySource: "invite" })

      sessionStorage.clear()
      seedLandingAttribution()
      expectPageView("https://alook.ai/sign-in?redirect=%2Fc%2Fme", "web_landing")

      // OAuth callback error preserves web_landing even after landing-attribution is consumed
      sessionStorage.removeItem("alook:landing-attribution")
      mountAt("https://alook.ai/sign-in?oauth_provider=google&error=access_denied")
      expectSignInFailed("google", "provider_callback", { code: "access_denied" }, { entrySource: "web_landing" })

      // Logout clears both auth entry source and landing attribution so subsequent reload/OAuth error stays web_direct
      seedLandingAttribution()
      expectPageView("https://alook.ai/sign-in?logout=1", "web_direct")
      expect(sessionStorage.getItem("alook:landing-attribution")).toBeNull()
      sessionStorage.removeItem("alook:auth-entry-source")
      expectPageView("https://alook.ai/sign-in", "web_direct")

      mocks.tauri = true
      expectPageView("https://alook.ai/sign-in", "desktop")
    } finally {
      mocks.tauri = false
      sessionStorage.clear()
      dom.reconfigure({ url: originalUrl })
    }
  })

  it("counts login entry once and records only bounded OTP failure dimensions", async () => {
    sessionStorage.clear()
    renderSignIn()
    expect(mocks.capture).toHaveBeenCalledWith({ event: "login_page_view", entrySource: "web_direct" })
    await submitEmailStep(setupUser(), "person@example.com")
    expect(mocks.capture).toHaveBeenCalledTimes(1)
    await submitOtp("123456")
    expectSignInFailed("email_otp", "verify_code", { code: "INVALID_OTP", status: 400 }, { last: true })
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("123456")
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("bad code")
  })

  it("records send-code failure without mistaking it for successful authentication", async () => {
    sessionStorage.clear()
    mocks.send.mockResolvedValueOnce({ error: { status: 429 } })
    renderSignIn()
    await submitEmailStep(setupUser(), "person@example.com")
    expectSignInFailed("email_otp", "send_code", { status: 429 }, { last: true })
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("private detail")
    expect(JSON.stringify(mocks.capture.mock.calls)).not.toContain("sign_in_success")
  })

  it("forwards caught send and verification failures with their actual stage", async () => {
    sessionStorage.clear()
    const error = new TypeError("Failed to fetch")
    mocks.send.mockRejectedValueOnce(error)
    renderSignIn()
    const user = setupUser()
    await submitEmailStep(user, "person@example.com")
    expectSignInFailed("email_otp", "send_code", error, { last: true })
    await user.click(getButton("Continue"))
    mocks.verify.mockRejectedValueOnce(error)
    await submitOtp("123456")
    expectSignInFailed("email_otp", "verify_code", error, { last: true })
  })

  it.each([true, false])("passes server-derived appleEnabled=%s unchanged", (appleEnabled) => {
    renderSignIn({ appleEnabled })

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
      renderSignIn({ isProd, appleEnabled: true })

      fireEvent.click(getButton("Continue with email"))
      const button = getButton(label)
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
    mockMatchMedia((query) => query.includes("max-width") || query.includes("prefers-reduced-motion"))
    const original = Object.getOwnPropertyDescriptor(window, "visualViewport")
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 })
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })
    try {
      const view = renderSignIn({ appleEnabled: true })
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
      await setupUser().click(getButton("Continue with email"))
      fireEvent.focusIn(getEmailInput())
      expect(root.style.height).toBe("")
      expect(root.style.top).toBe("")
      expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
      expect(screen.getByTestId("sign-in-email-pane")).not.toHaveClass(
        "overflow-y-auto",
        "overflow-hidden",
        "h-full",
      )
      act(() => {
        viewport.height = 844
        viewport.offsetTop = 0
        viewport.dispatchEvent(new Event("resize"))
      })
      expect(root.style.height).toBe("")
      expect(root.style.top).toBe("")
    } finally {
      if (original) Object.defineProperty(window, "visualViewport", original)
      else Reflect.deleteProperty(window, "visualViewport")
    }
  })

  it.each([390, 1440])(
    "slides all steps in both directions at %ipx and focuses OTP only after completion",
    async (width) => {
      mockMatchMedia((query) => query.includes("max-width"))
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 })
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width })

      await withRafQueue(async (rafQueue) => {
        const finishSlide = (
          track: HTMLElement,
          slidingView: string,
          finalView: string,
          transform: string,
          tick: number,
        ) => {
          act(() => {
            while (rafQueue.length > 0) rafQueue.shift()?.(tick)
          })
          expect(track).toHaveAttribute("data-step-view", slidingView)
          expect(track.style.transform).toBe(transform)
          fireTransformEnd(track)
          expect(track).toHaveAttribute("data-step-view", finalView)
        }
        renderSignIn({ appleEnabled: true })
        const user = setupUser()

        await user.click(getButton("Continue with email"))
        const methodsTrack = screen.getByTestId("sign-in-step-track")
        expect(methodsTrack).toHaveAttribute("data-step-view", "prepare-from-methods")
        expect(getEmailInput()).toBeDisabled()
        act(() => { rafQueue.shift()?.(16) })
        expect(methodsTrack.style.transform).toBe("translate3d(-100%, 0, 0)")
        fireTransformEnd(methodsTrack)
        expect(getEmailInput()).toBeEnabled()
        await user.type(getEmailInput(), "person@example.com")
        await user.click(getButton("Continue"))

        const track = screen.getByTestId("sign-in-step-track")
        expect(track).toHaveAttribute("data-step-view", "prepare-to-code")
        expect(screen.getByTestId("sign-in-email-pane")).toHaveAttribute("aria-hidden", "true")
        expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()
        expect(screen.getByTestId("otp-field-stub")).toHaveAttribute("data-autofocus", "false")
        expect(screen.getByTestId("otp-field-stub")).not.toHaveFocus()

        finishSlide(track, "sliding-to-code", "code", "translate3d(-100%, 0, 0)", 16)
        expect(screen.queryByTestId("sign-in-email-pane")).toBeNull()
        expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()
        expect(screen.getByTestId("otp-field-stub")).toHaveFocus()

        await user.click(getButton("Change email"))
        expect(track).toHaveAttribute("data-step-view", "prepare-to-email")
        expect(track.style.transform).toBe("translate3d(-100%, 0, 0)")
        finishSlide(track, "sliding-to-email", "email", "translate3d(0%, 0, 0)", 32)
        expect(screen.queryByTestId("sign-in-code-pane")).toBeNull()
        expect(screen.queryByTestId("sign-in-mobile-typewriter")).toBeNull()

        await user.click(getButton("Back"))
        expect(track).toHaveAttribute("data-step-view", "prepare-to-methods")
        expect(track.style.transform).toBe("translate3d(-100%, 0, 0)")
        finishSlide(track, "sliding-to-methods", "methods", "translate3d(0%, 0, 0)", 48)
        expect(screen.queryByRole("textbox")).toBeNull()
      })
    },
  )

  it("updates Last used only after OTP authentication succeeds", async () => {
    mocks.getLastUsedLoginMethod.mockReturnValue("github")
    mocks.verify.mockResolvedValueOnce({ error: null })
    renderSignIn({ appleEnabled: true })
    await submitEmailStep(setupUser(), "person@example.com")
    expect(mocks.rememberLastLoginMethod).not.toHaveBeenCalled()
    await submitOtp("123456")
    expect(mocks.rememberLastLoginMethod).toHaveBeenCalledExactlyOnceWith("email")
  })

  it("keeps the native OAuth listener mounted across email and OTP pane switches in Tauri", async () => {
    mocks.tauri = true
    const view = renderSignIn({ appleEnabled: true })
    const user = setupUser()

    expect(mocks.nativeOauthConnect).toHaveBeenCalledOnce()
    expect(mocks.nativeOauthDispose).not.toHaveBeenCalled()

    await submitEmailStep(user, "person@example.com")
    await user.click(getButton("Change email"))
    await user.click(getButton("Back"))

    expect(mocks.nativeOauthConnect).toHaveBeenCalledOnce()
    expect(mocks.nativeOauthDispose).not.toHaveBeenCalled()

    view.unmount()
    expect(mocks.nativeOauthDispose).toHaveBeenCalledOnce()
  })

  it("shows a spam-folder hint, resends without replaying slide animation, and clears cooldown on email switch", async () => {
    mockMatchMedia(false)
    await withRafQueue(async (rafQueue) => {
      const flushSlide = (track: Element) => {
        act(() => {
          while (rafQueue.length > 0) rafQueue.shift()?.(16)
        })
        fireTransformEnd(track)
      }
      const view = renderSignIn()
      const user = setupUser()
      await user.click(getButton("Continue with email"))
      const track = view.container.querySelector("[data-step-view]")!
      flushSlide(track)
      await user.type(getEmailInput(), "person@example.com")
      await user.click(getButton("Continue"))
      flushSlide(track)
      expect(track).toHaveAttribute("data-step-view", "code")

      expect(screen.getByText(/check your spam folder/i)).toBeInTheDocument()
      const resend = getButton("Resend code")
      expect(resend).toBeEnabled()

      mocks.send.mockClear()
      mocks.send.mockResolvedValueOnce({ error: null })
      await user.click(resend)
      expect(mocks.send).toHaveBeenCalledOnce()
      // Resend must stay on "code" without flashing back to "prepare-to-code"
      expect(track).toHaveAttribute("data-step-view", "code")
      expect(getButton(/Resend code \(30s\)/)).toBeDisabled()

      // Switching email clears resend cooldown and does not leak a 429 rate-limit error
      await user.click(getButton("Change email"))
      flushSlide(track)
      expect(screen.queryByText(/Too many requests/i)).toBeNull()
      expect(getButton("Continue")).toBeEnabled()
    })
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

    renderSignIn()
    expect(screen.getByTestId("social-sign-in-props")).toHaveAttribute("data-post-login-url", expected)
  })

  it("keeps relative non-/c redirects intact in a regular browser", () => {
    mocks.tauri = false
    mocks.searchParams = new URLSearchParams({ redirect: "/pricing" })

    renderSignIn()
    expect(screen.getByTestId("social-sign-in-props")).toHaveAttribute("data-post-login-url", "/pricing")
  })

  it("shows concise local-agent expectation below sign-in methods without prohibited aria-label on p", () => {
    renderSignIn()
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
        render(createElement(StrictMode, null, signInElement()))

        const alert = expectOAuthAlert("Sign-in cancelled. Try again.", [
          "private detail",
          "access_denied",
        ])
        expect(alert).toHaveAttribute("role", "alert")

        const failedCalls = mocks.capture.mock.calls.filter(([event]) => event.event === "sign_in_failed")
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

        await setupUser().click(getButton("Continue with email"))
        await setupUser().click(getButton("Back"))
        expect(screen.queryByTestId("oauth-callback-error")).toBeNull()
      },
    )
  })

  it("shows a safe generic message without reflecting arbitrary callback error or provider params", async () => {
    await withSignInUrl(
      "https://alook.ai/sign-in?oauth_provider=evil_provider&error=private%40example.test",
      () => {
        renderSignIn()
        expectOAuthAlert("Couldn't complete sign-in. Try again or use email.", [
          "private@example.test",
          "evil_provider",
        ])
        expectSignInFailed("", "provider_callback", { code: "private@example.test" })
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
        renderSignIn()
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
      setSession({ isPending: true })
      const view = renderSignIn()
      expect(screen.queryByRole("heading")).toBeNull()
      expect(mocks.capture).not.toHaveBeenCalled()
      expect(replaceSpy).not.toHaveBeenCalled()

      mocks.searchParams = new URLSearchParams("redirect=%2F%5Cevil.com")
      setSession({ data: { user: { id: "u1" } } })
      view.rerender(signInElement())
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
      setSession({ data: { user: { id: "u1" } } })
      renderSignIn()
      expect(replaceSpy).toHaveBeenCalledExactlyOnceWith("/c")
    })
  })

  it.each(["logout=1", "account_deleted=1", "account_deleted=pending"])(
    "bypasses signed-in redirect on ?%s to prevent redirect loops",
    async (query) => {
      await withStubbedLocationReplace((replaceSpy) => {
        mocks.searchParams = new URLSearchParams(query)
        setSession({ data: { user: { id: "u1" } } })
        renderSignIn()
        expectWelcomeVisible()
        expect(replaceSpy).not.toHaveBeenCalled()
      })
    },
  )

  it("fails open to the sign-in form for deleted/bot users or session errors without looping", async () => {
    await withStubbedLocationReplace((replaceSpy) => {
      setSession({ data: { user: { id: "bot_1", isBot: true } } })
      const view = renderSignIn()
      expectWelcomeVisible()
      expect(replaceSpy).not.toHaveBeenCalled()

      setSession({ error: new Error("offline") })
      view.rerender(signInElement())
      expectWelcomeVisible()
      expect(replaceSpy).not.toHaveBeenCalled()
    })
  })

  it("fetches GET /api/auth/config when initial config props are omitted", async () => {
    await withMockedFetch(
      async () => Response.json({ isProd: false, appleEnabled: true }),
      async (fetchMock) => {
        render(createElement(SignInPageClient))
        expect(screen.queryByTestId("social-sign-in-props")).toBeNull()
        await flushMicrotask()
        const social = await screen.findByTestId("social-sign-in-props")
        expect(social).toHaveAttribute("data-apple-enabled", "true")
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/auth/config",
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        )
      },
    )
  })

  it("latches entry unlocked so post-submit session refetch and sign-in updates never unmount the form or trigger a competing location.replace", async () => {
    await withStubbedLocationReplace(async (replaceSpy) => {
      mocks.searchParams = new URLSearchParams("redirect=%2Fc%2Finvite%2Ftok123")
      setSession({ isPending: true })
      const view = renderSignIn({ isProd: false })
      expect(screen.queryByRole("heading")).toBeNull()

      setSession()
      view.rerender(signInElement({ isProd: false }))
      expectWelcomeVisible()
      await setupUser().click(getButton("Continue with email"))
      const emailInput = getEmailInput()
      await setupUser().type(emailInput, "invitee@example.com")

      for (const nextSession of [{ isPending: true }, { data: { user: { id: "u1" } } }]) {
        setSession(nextSession)
        view.rerender(signInElement({ isProd: false }))
        expect(getEmailInput()).toBe(emailInput)
        expect(emailInput).toHaveValue("invitee@example.com")
        expect(replaceSpy).not.toHaveBeenCalled()
      }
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
    ["ACCOUNT_DELETED", 403, "This account has been deleted and cannot sign in."],
  ])("surfaces %s (%i) inline under the email input on OTP send", async (code, status, message) => {
    mocks.send.mockResolvedValueOnce({ error: { code, status, message } })
    renderSignIn()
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
    renderSignIn({ isProd: false })
    await submitEmailStep(setupUser(), "deleted@example.com", "Sign in")

    expect(mocks.devSignUp).not.toHaveBeenCalled()
    expect(screen.getByRole("alert")).toHaveTextContent("This account has been deleted and cannot sign in.")
  })

  it("renders inline fallback when 429 lacks Retry-After on email and resend panes, and clears stale otpError on resend 429", async () => {
    mocks.send.mockResolvedValueOnce({ error: { status: 429 } })
    renderSignIn()
    const user = setupUser()
    await submitEmailStep(user, "person@example.com")

    expect(screen.getByRole("alert")).toHaveTextContent("Too many requests. Wait a moment and try again.")

    mocks.send.mockResolvedValueOnce({ error: null })
    await user.click(getButton("Continue"))
    expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()

    // Resend 429 without Retry-After routes fallback to OTP error
    mocks.send.mockResolvedValueOnce({
      error: { status: 429, message: "Too many requests. Try again in 60s." },
    })
    await user.click(getButton("Resend code"))
    expectOtpError("Too many requests. Try again in 60s.")

    // Resend 429 WITH Retry-After clears stale otpError and sets countdown
    mocks.send.mockImplementationOnce(
      async ({ fetchOptions }: { fetchOptions?: { onError?: (ctx: { response: Response }) => void } }) => {
        fetchOptions?.onError?.({
          response: new Response(null, { status: 429, headers: { "Retry-After": "12" } }),
        })
        return { error: { status: 429, message: "Too many requests" } }
      },
    )
    await user.click(getButton("Resend code"))
    expectOtpError("")
    expect(getButton("Resend code (12s)")).toBeDisabled()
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
    ["ACCOUNT_DELETED", "This account has been deleted and cannot sign in."],
  ])("maps Web OAuth callback ?error=%s to user-facing copy and cleans query params", async (code, expectedMessage) => {
    await withSignInUrl(
      `https://alook.ai/sign-in?oauth_provider=github&error=${code}&error_description=internal`,
      () => {
        renderSignIn()
        expectOAuthAlert(expectedMessage, ["internal"])
        expect(window.location.search).toBe("")
      },
    )
  })

  it("lazily activates interaction-only Turnstile on focus/input, keeps Submit enabled, sends X-Turnstile-Token, resets after error, and leaves OAuth untouched", async () => {
    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      renderSignIn({ appleEnabled: true, turnstileSiteKey: TEST_TURNSTILE_SITE_KEY })
      expect(screen.getByTestId("social-sign-in-props")).toBeVisible()
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(ts.renderWidget).not.toHaveBeenCalled()

      await clickButtonAndFlush("Continue with email", user)
      // Initial email step must NOT eagerly load Turnstile or disable Continue
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(ts.renderWidget).not.toHaveBeenCalled()

      const submitBtn = getButton("Continue")
      expect(submitBtn).toBeEnabled()

      // Empty/invalid submit triggers native validation without activating Turnstile
      await user.click(submitBtn)
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(ts.renderWidget).not.toHaveBeenCalled()

      // Focusing/typing email activates Turnstile lazily with interaction-only + auto-refresh + action binding + 0px slot
      await user.type(getEmailInput(), "alice@gmail.com")
      await flushMicrotask()
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")
      expectTurnstileRender(ts, "email-otp-send", { size: "flexible" })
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

      expectTurnstileOtpSend("alice@gmail.com", "ts-tok-abc", "last")
      // Successful initial email-pane send transitions to code pane without redundantly resetting exiting widget.
      expect(ts.resetWidget).not.toHaveBeenCalled()
    })
  })

  it("auto-submits once when Submit is clicked before token arrives, and cancels pending submit on edit, Back, or failure", async () => {
    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      renderSignIn({ turnstileSiteKey: TEST_TURNSTILE_SITE_KEY })
      await user.click(getButton("Continue with email"))
      const emailInput = getEmailInput()

      // 1) Simulate DOM autofill without focus -> valid submit activates Turnstile, shows Verifying..., and auto-submits once on token
      fireEvent.change(emailInput, { target: { value: "auto@example.com" } })
      await flushMicrotask()
      fireEvent.click(getButton("Continue"))
      expect(getButton("Verifying…")).toBeDisabled()
      expect(mocks.send).not.toHaveBeenCalled()

      // Editing email mid-verify cancels pending auto-submit cleanly
      fireEvent.change(emailInput, { target: { value: "edited@example.com" } })
      expect(getButton("Continue")).toBeEnabled()
      await ts.emitToken("sign-in-turnstile", "ts-tok-edited-ignored")
      expect(mocks.send).not.toHaveBeenCalled()

      // Expired token clears stale token without disabling Continue; clicking Continue waits & auto-submits on refreshed token
      await ts.emitCallback("sign-in-turnstile", "expired-callback")
      expect(getButton("Continue")).toBeEnabled()
      await user.click(getButton("Continue"))
      expect(getButton("Verifying…")).toBeDisabled()

      // Interactive challenge expands slot with min-h-16.25; after-interactive collapses it
      await ts.emitCallback("sign-in-turnstile", "before-interactive-callback")
      expect(screen.getByTestId("sign-in-turnstile")).toHaveClass("min-h-16.25")
      await ts.emitCallback("sign-in-turnstile", "after-interactive-callback")
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")

      // Clicking Back mid-verify aborts pending submit and unmounts Turnstile
      await user.click(getButton("Back"))
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      await ts.emitToken("sign-in-turnstile", "ts-tok-late-after-back")
      expect(mocks.send).not.toHaveBeenCalled()

      // Re-entering email pane with existing email activates Turnstile lazily; submit before token auto-submits ONCE
      await clickButtonAndFlush("Continue with email", user)
      await user.click(getButton("Continue"))
      expect(getButton("Verifying…")).toBeDisabled()

      // Failure mid-verify clears Verifying... to inline Retry without a 65px blank slot
      await ts.emitCallback("sign-in-turnstile", "error-callback")
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")
      expectTurnstileLoadFailed()

      // Retry re-enables Continue; submitting enters Verifying... and auto-submits once on token (duplicate ignored)
      await clickButtonAndFlush("Retry", user)
      expect(getButton("Continue")).toBeEnabled()
      await user.click(getButton("Continue"))
      expect(getButton("Verifying…")).toBeDisabled()
      await ts.emitToken("sign-in-turnstile", "ts-tok-once")
      await ts.emitToken("sign-in-turnstile", "ts-tok-once")
      expectTurnstileOtpSend("edited@example.com", "ts-tok-once")
    })
  })

  it("shows inline Retry on Turnstile failure and re-renders on click, while skipping Turnstile when unconfigured", async () => {
    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      const { unmount } = renderSignIn({ turnstileSiteKey: TEST_TURNSTILE_SITE_KEY })
      await focusEmailStep(user)
      expect(ts.renderWidget).toHaveBeenCalledTimes(1)

      await ts.emitCallback("sign-in-turnstile", "error-callback")
      expect(screen.getByTestId("sign-in-turnstile")).not.toHaveClass("min-h-16.25")
      expectTurnstileLoadFailed()

      await clickButtonAndFlush("Retry", user)
      expect(ts.renderWidget).toHaveBeenCalledTimes(2)

      await ts.emitToken("sign-in-turnstile", "ts-tok-recovered")
      expect(screen.queryByText("Verification check failed to load.")).toBeNull()
      expect(getButton("Continue")).toBeEnabled()
      unmount()

      renderSignIn({ turnstileSiteKey: "" })
      await focusEmailStep(user)
      expect(screen.queryByTestId("sign-in-turnstile")).toBeNull()
      expect(getButton("Continue")).toBeEnabled()
    })
  })

  it("mounts Turnstile from runtime GET /api/auth/config turnstileSiteKey even when NEXT_PUBLIC_TURNSTILE_SITE_KEY is unset", async () => {
    const originalEnv = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY
    try {
      await withTurnstileHarness(async (ts) => {
        await withMockedFetch(
          async () =>
            Response.json({
              isProd: true,
              appleEnabled: false,
              turnstileSiteKey: TEST_TURNSTILE_SITE_KEY,
            }),
          async (fetchMock) => {
            const user = setupUser()
            render(createElement(SignInPageClient))
            await user.click(await screen.findByRole("button", { name: "Continue with email" }))
            fireEvent.focus(getEmailInput())
            await flushMicrotask()
            expect(fetchMock).toHaveBeenCalledWith(
              "/api/auth/config",
              expect.objectContaining({ signal: expect.any(AbortSignal) }),
            )
            expect(screen.getByTestId("sign-in-turnstile")).toBeInTheDocument()
            expectTurnstileRender(ts, "email-otp-send")
          },
        )
      })
    } finally {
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
      const { unmount } = renderSignIn({ turnstileSiteKey: TEST_TURNSTILE_SITE_KEY })
      fireEvent.click(getButton("Continue with email"))
      expect(document.querySelector(scriptSelector)).toBeNull()
      fireEvent.focus(getEmailInput())
      const firstScript = document.querySelector<HTMLScriptElement>(scriptSelector)
      expect(firstScript).not.toBeNull()

      await act(() => vi.advanceTimersByTimeAsync(12_000))
      expect(document.querySelector(scriptSelector)).toBeNull()
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()

      fireEvent.click(getButton("Retry"))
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
      expect(getButton("Continue")).toBeEnabled()
      await ts.emitCallback("sign-in-turnstile", "timeout-callback")
      expectTurnstileLoadFailed()
      unmount()

      // 3) api.render() returning undefined treats widget as failed and surfaces inline Retry.
      window.turnstile = { render: vi.fn(() => undefined), reset: vi.fn(), remove: vi.fn() }
      renderSignIn({ turnstileSiteKey: TEST_TURNSTILE_SITE_KEY })
      await focusEmailStep()
      expectTurnstileLoadFailed()
      expect(getButton("Retry")).toBeVisible()
    } finally {
      vi.useRealTimers()
      delete window.turnstile
      document.querySelectorAll(scriptSelector).forEach((el) => el.remove())
    }
  })

  it("mounts resend Turnstile on demand, auto-sends once token is issued, unmounts cleanly, and opens a fresh challenge after cooldown", async () => {
    vi.useFakeTimers()
    try {
      await withTurnstileHarness(async (ts) => {
        await enterOtpStepWithTurnstile(null, ts, "ts-email-1")
        expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()
        expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
        expect(ts.renderWidget).toHaveBeenCalledTimes(1)
        expect(getButton("Resend code")).toBeEnabled()

        const runResendRound = async (token: string, widgetId: string, renderCount: number) => {
          mocks.send.mockClear()
          const resendSlot = await openResendTurnstile()
          expect(resendSlot).not.toHaveClass("min-h-16.25")
          expect(ts.renderWidget).toHaveBeenCalledTimes(renderCount)
          expectTurnstileRender(ts, "email-otp-resend", { last: true })
          expect(getButton("Verifying…")).toBeDisabled()
          expect(mocks.send).not.toHaveBeenCalled()

          await ts.emitToken("sign-in-resend-turnstile", token)
          expectTurnstileOtpSend("alice@example.com", token)
          expectResendRemoved(ts, widgetId)
        }

        await runResendRound("ts-resend-1", "widget-2", 2)
        expect(getButton("Resend code (30s)")).toBeDisabled()

        for (let i = 0; i < 30; i += 1) {
          await act(() => vi.advanceTimersByTimeAsync(1_000))
        }
        expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
        expect(getButton("Resend code")).toBeEnabled()

        await runResendRound("ts-resend-2", "widget-3", 3)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps resend Turnstile mounted on widget error or timeout with Retry recovery and auto-submits once recovered", async () => {
    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      await enterOtpStepWithTurnstile(user, ts, "ts-email-err")

      await openResendTurnstile(user)
      expect(getButton("Verifying…")).toBeDisabled()

      await ts.emitCallback("sign-in-resend-turnstile", "error-callback")
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      expectTurnstileLoadFailed("Resend code")

      await clickButtonAndFlush("Retry", user)
      expect(getButton("Verifying…")).toBeDisabled()

      await ts.emitCallback("sign-in-resend-turnstile", "timeout-callback")
      expect(screen.getByText("Verification check failed to load.")).toBeVisible()

      await clickButtonAndFlush("Retry", user)
      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-recovered")
      expectTurnstileOtpSend("alice@example.com", "ts-resend-recovered")
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
    })
  })

  it("surfaces resend API rejection without an infinite auto-submit loop and allows manual retry once refreshed", async () => {
    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      await enterOtpStepWithTurnstile(user, ts, "ts-email-api-err")

      mocks.send.mockResolvedValueOnce({
        error: { status: 403, message: "Verification check failed. Please try again." },
      })
      await clickButtonAndFlush("Resend code", user)
      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-rejected")

      expect(mocks.send).toHaveBeenCalledTimes(1)
      expectOtpError("Verification check failed. Please try again.")
      expect(screen.getByTestId("sign-in-resend-turnstile")).toBeVisible()
      expect(ts.resetWidget).toHaveBeenCalledWith("widget-2")
      expect(getButton("Verifying…")).toBeDisabled()

      // Duplicate consumed token must never re-submit, and a fresh token must not auto-loop.
      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-rejected")
      expect(mocks.send).toHaveBeenCalledTimes(1)

      await ts.emitToken("sign-in-resend-turnstile", "ts-resend-fresh")
      expect(mocks.send).toHaveBeenCalledTimes(1)
      const retryResendBtn = getButton("Resend code")
      expect(retryResendBtn).toBeEnabled()

      mocks.send.mockResolvedValueOnce({ error: null })
      await user.click(retryResendBtn)
      expect(mocks.send).toHaveBeenCalledTimes(2)
      expectTurnstileOtpSend("alice@example.com", "ts-resend-fresh", "last")
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(getButton("Resend code (30s)")).toBeDisabled()
    })
  })

  it("collapses resend Turnstile on leaving OTP step and resends immediately without Turnstile when disabled", async () => {
    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      const { unmount } = await enterOtpStepWithTurnstile(user, ts, "ts-email-leave-1")
      await openResendTurnstile(user)

      await user.click(getButton("Change email"))
      expectResendRemoved(ts, "widget-2")

      await flushMicrotask()
      await ts.emitToken("sign-in-turnstile", "ts-email-leave-2")
      await user.click(getButton("Continue"))
      expect(screen.getByTestId("sign-in-code-pane")).toBeVisible()
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(getButton("Resend code")).toBeEnabled()
      unmount()

      // When Turnstile is disabled, Resend fires immediately without mounting TurnstileSlot.
      mocks.send.mockClear()
      renderSignIn({ turnstileSiteKey: "" })
      await submitEmailStep(user, "review@alook.ai")
      mocks.send.mockClear()
      await user.click(getButton("Resend code"))
      expect(screen.queryByTestId("sign-in-resend-turnstile")).toBeNull()
      expect(mocks.send).toHaveBeenCalledExactlyOnceWith({
        email: "review@alook.ai",
        type: "sign-in",
        fetchOptions: expect.not.objectContaining({ headers: expect.anything() }),
      })
    })
  })

  it("collapses resend Turnstile and ignores late resend tokens when submitting a 6-digit OTP", async () => {
    let resolveVerify: ((result: { error: { code: string; status: number } }) => void) | null = null
    mocks.verify.mockImplementationOnce(
      () => new Promise((resolve) => { resolveVerify = resolve }),
    )

    await withTurnstileHarness(async (ts) => {
      const user = setupUser()
      await enterOtpStepWithTurnstile(user, ts, "ts-email-race")

      await openResendTurnstile(user)
      const lateResendCallback = ts.callbacksByTestId.get("sign-in-resend-turnstile")?.callback

      let verifyPromise!: Promise<void>
      act(() => { verifyPromise = mocks.verifyInput!("123456") })

      expectResendRemoved(ts, "widget-2")
      expect(getButton("Resend code")).toBeDisabled()

      await act(async () => {
        lateResendCallback?.("ts-resend-late")
        await Promise.resolve()
      })
      expect(mocks.send).not.toHaveBeenCalled()
      expect(getButton("Resend code")).toBeDisabled()

      await act(async () => {
        resolveVerify?.({ error: { code: "INVALID_OTP", status: 400 } })
        await verifyPromise
      })
      expect(getButton("Resend code")).toBeEnabled()
    })
  })

  it("renders password input in self-hosted mode (localPasswordRequired=true) and submits user password without DEV_PASSWORD or signUp fallback", async () => {
    mocks.devSignIn.mockResolvedValueOnce({ error: { message: "Invalid email or password" } })
    const user = setupUser()
    renderSignIn({ isProd: false, localPasswordRequired: true })

    await user.click(getButton("Continue with email"))
    const passwordInput = screen.getByLabelText("Password") as HTMLInputElement
    expect(passwordInput.type).toBe("password")

    await user.type(getEmailInput(), "owner@local.alook")
    await user.type(passwordInput, "my-random-owner-secret")
    await user.click(getButton("Sign in"))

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
    renderSignIn()

    await submitEmailStep(user, "alice@example.com")
    expect(screen.getByText("Too many requests. Wait a moment and try again.")).toBeVisible()

    mocks.send.mockResolvedValueOnce({ error: { status: 400, message: "Failed to send code" } })
    await user.click(getButton("Continue"))
    expect(
      screen.getByText("Couldn't send the sign-in code. Check your email address and try again."),
    ).toBeVisible()

    mocks.send.mockResolvedValueOnce({ error: { status: 400, message: "Domain blocked" } })
    await user.click(getButton("Continue"))
    expect(screen.getByText("Domain blocked")).toBeVisible()

    mocks.send.mockResolvedValueOnce({ error: null })
    await user.click(getButton("Continue"))
    mocks.verify.mockResolvedValueOnce({ error: { message: "Code expired" } })
    await submitOtp("123456")
    expectOtpError("Code expired")

    mocks.verify.mockRejectedValueOnce(new Error("network down"))
    await submitOtp("123456")
    expectOtpError("That code didn't work. Check the 6-digit code or request a new one.")
  })

  it("opens lazy 6-digit mobile code pane on mobile platforms and returns cleanly on Back", async () => {
    mocks.mobile = false
    mocks.clientPlatform = "mobile"
    try {
      const user = setupUser()
      renderSignIn()

      const trigger = screen.getByTestId("sign-in-mobile-code-open")
      expect(screen.queryByTestId("sign-in-phone-qr-open")).toBeNull()
      fireEvent.pointerEnter(trigger)
      fireEvent.focus(trigger)
      await user.click(trigger)
      expect(await screen.findByTestId("sign-in-mobile-code-pane")).toBeVisible()
      expect(screen.getByText("Enter 6-digit code")).toBeVisible()

      await user.click(getButton("Back"))
      expect(screen.getByTestId("sign-in-mobile-code-open")).toBeVisible()
    } finally {
      mocks.clientPlatform = "desktop"
      mocks.mobile = false
    }
  })

  it("renders Sign in with phone on desktop and narrow web viewports and opens lazy QR pane", async () => {
    mocks.mobile = false
    mocks.clientPlatform = "desktop"
    mockMatchMedia(false)
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            sessionId: "q".repeat(22),
            qrUrl: `https://alook.ai/sign-in/mobile#t=d_${"a".repeat(43)}`,
            expiresAt: start + 90_000,
            ttlMs: 90_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "cancelled" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
    vi.stubGlobal("fetch", fetchMock)
    try {
      const user = setupUser()
      renderSignIn()

      const trigger = screen.getByTestId("sign-in-phone-qr-open")
      expect(trigger).toHaveTextContent("Sign in with phone")
      expect(screen.queryByTestId("sign-in-mobile-code-open")).toBeNull()
      fireEvent.pointerEnter(trigger)
      fireEvent.focus(trigger)
      await user.click(trigger)
      expect(await screen.findByTestId("sign-in-phone-qr-pane")).toBeVisible()
      expect(await screen.findByTestId("sign-in-phone-qr-svg")).toBeVisible()

      await user.click(getButton("Back"))
      expect(screen.getByTestId("sign-in-phone-qr-open")).toBeVisible()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
