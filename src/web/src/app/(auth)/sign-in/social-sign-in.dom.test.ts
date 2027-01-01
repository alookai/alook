import staticContractInput0 from "../../globals.css?raw"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { NativeOauthView } from "@/lib/native-oauth-client"
import { act, render, screen, setupUser } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  capture: vi.fn(),
  tauri: false,
  social: vi.fn(),
  start: vi.fn(),
  cancel: vi.fn(),
  dispose: vi.fn(),
  remember: vi.fn(),
  emit: undefined as undefined | ((view: NativeOauthView) => void),
}))

vi.mock("@/lib/product-analytics", () => ({ captureProductAnalytics: mocks.capture, markAuthSignInStart: vi.fn() }))
vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => mocks.tauri,
}))
vi.mock("@/lib/auth-client", () => ({ signIn: { social: mocks.social } }))
vi.mock("@/lib/last-login-method", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/last-login-method")>()),
  rememberLastLoginMethod: mocks.remember,
}))
vi.mock("@/lib/native-oauth-client", () => ({
  nativeOauthBrowserDeps: {},
  createNativeOauthController: (
    _deps: unknown,
    changed: (view: NativeOauthView) => void,
  ) => {
    mocks.emit = changed
    return {
      connect: async () => changed({ phase: "idle", attempt: null }),
      start: mocks.start,
      cancel: mocks.cancel,
      dispose: mocks.dispose,
    }
  },
}))

import { SocialSignIn } from "./social-sign-in"

beforeEach(() => {
  mocks.tauri = false
  mocks.emit = undefined
  vi.clearAllMocks()
  mocks.social.mockResolvedValue({ error: null })
})

function button(id: string): HTMLButtonElement {
  return screen.getByTestId(id) as HTMLButtonElement
}

const attempt = {
  attemptId: "opaque-id",
  provider: "google" as const,
  redirectPath: "/c/me",
  expiresAt: Date.now() + 600_000,
  waiting: true,
}

describe("social sign-in stack and native boundary", () => {
  it.each(["github", "google", "apple"])("shows immediate %s progress until browser navigation", async (provider) => {
    let complete!: (value: { error: null }) => void
    mocks.social.mockReturnValueOnce(new Promise((resolve) => { complete = resolve }))
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me", appleEnabled: true }))
    const selected = button(`native-oauth-${provider}`)

    await setupUser().click(selected)

    expect(selected).toHaveAttribute("aria-busy", "true")
    const iconSlot = screen.getByTestId(`native-oauth-${provider}-content`).firstElementChild!
    expect(iconSlot.querySelector(".animate-spin")).toHaveAttribute("aria-hidden", "true")
    expect(selected.querySelectorAll("svg")).toHaveLength(1)
    for (const item of screen.getAllByRole("button")) {
      expect(item).toBeDisabled()
      if (item !== selected) {
        expect(item).toHaveAttribute("aria-busy", "false")
        expect(item.querySelector(".animate-spin")).not.toBeInTheDocument()
        expect(item.querySelectorAll("svg")).toHaveLength(1)
      }
    }
    await setupUser().click(selected)
    expect(mocks.social).toHaveBeenCalledOnce()

    await act(async () => { complete({ error: null }) })
    expect(selected).toHaveAttribute("aria-busy", "true")
    expect(selected).toBeDisabled()
  })

  it("restores browser controls on Back and ignores an obsolete request's late failure", async () => {
    let rejectOld!: (reason: Error) => void
    mocks.social.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectOld = reject }))
    mocks.social.mockReturnValueOnce(new Promise(() => {}))
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me" }))
    await setupUser().click(button("native-oauth-google"))
    act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false })))
    expect(button("native-oauth-google")).toBeDisabled()

    act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })))
    expect(button("native-oauth-google")).toBeEnabled()
    expect(button("native-oauth-google")).toHaveAttribute("aria-busy", "false")
    await setupUser().click(button("native-oauth-github"))
    await act(async () => { rejectOld(new Error("Old navigation failed")) })

    expect(button("native-oauth-github")).toHaveAttribute("aria-busy", "true")
    expect(button("native-oauth-github")).toBeDisabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it.each(["preparing", "waiting", "exchanging", "checking_status"] as const)("shows the native provider's progress while %s and clears it on cancellation", async (phase) => {
    mocks.tauri = true
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me", appleEnabled: true }))
    const providerIcon = button("native-oauth-google").querySelector("svg")!.outerHTML
    await setupUser().click(button("native-oauth-google"))
    act(() => mocks.emit!({ phase, attempt: phase === "preparing" ? null : attempt }))
    expect(button("native-oauth-google")).toHaveAttribute("aria-busy", "true")
    expect(screen.getByTestId("native-oauth-google-content").firstElementChild?.querySelector(".animate-spin")).toBeInTheDocument()
    expect(button("native-oauth-google").querySelectorAll("svg")).toHaveLength(1)
    expect(button("native-oauth-apple")).toHaveAttribute("aria-busy", "false")
    act(() => mocks.emit!({ phase: "idle", attempt: null }))
    expect(button("native-oauth-google")).toHaveAttribute("aria-busy", "false")
    expect(button("native-oauth-google").querySelector(".animate-spin")).not.toBeInTheDocument()
    expect(button("native-oauth-google").querySelector("svg")!.outerHTML).toBe(providerIcon)
  })

  it("spins the newly clicked native provider while preparation still carries the old attempt", async () => {
    mocks.tauri = true
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me", appleEnabled: true }))
    act(() => mocks.emit!({ phase: "waiting", attempt }))
    await setupUser().click(button("native-oauth-apple"))
    act(() => mocks.emit!({ phase: "preparing", attempt }))
    expect(button("native-oauth-apple")).toHaveAttribute("aria-busy", "true")
    expect(button("native-oauth-google")).toHaveAttribute("aria-busy", "false")
    act(() => mocks.emit!({ phase: "error", message: "start_failed", attempt: null }))
    expect(button("native-oauth-apple")).toHaveAttribute("aria-busy", "false")
    expect(button("native-oauth-apple")).toBeEnabled()
  })

  it.each([false, true])(
    "starts the selected provider without overwriting the last successful method, native=%s",
    async (native) => {
      mocks.tauri = native
      render(
        createElement(SocialSignIn, {
          postLoginUrl: "/c/me?tab=1",
          appleEnabled: true,
          lastUsedMethod: "github",
        }),
      )
      await setupUser().click(button("native-oauth-apple"))
      expect(mocks.remember).not.toHaveBeenCalled()
      expect(button("native-oauth-github")).toHaveAccessibleDescription("Last used")
      if (native) expect(mocks.start).toHaveBeenCalledExactlyOnceWith("apple", "/c/me?tab=1")
      else {
        expect(mocks.social).toHaveBeenCalledExactlyOnceWith({
          provider: "apple",
          callbackURL: "/c/me?tab=1",
          errorCallbackURL: "/sign-in?oauth_provider=apple&redirect=%2Fc%2Fme%3Ftab%3D1",
        })
      }
    },
  )

  it.each(["google", "github", "apple"])(
    "forwards %s rejection details and does not count successful starts as failures",
    async (provider) => {
      const error = { code: "PROVIDER_NOT_FOUND", message: "Provider not found", status: 404 }
      mocks.social.mockResolvedValueOnce({ error })
      render(createElement(SocialSignIn, { postLoginUrl: "/c/me", appleEnabled: true }))
      const providerIcon = button(`native-oauth-${provider}`).querySelector("svg")!.outerHTML
      await setupUser().click(button(`native-oauth-${provider}`))
      expect(mocks.capture).toHaveBeenCalledExactlyOnceWith({
        event: "sign_in_failed",
        method: provider,
        failureStage: "social_start",
        error,
      })
      expect(button(`native-oauth-${provider}`)).toBeEnabled()
      expect(button(`native-oauth-${provider}`).querySelector("svg")!.outerHTML).toBe(providerIcon)
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't open sign-in")
      await setupUser().click(button(`native-oauth-${provider}`))
      expect(screen.queryByRole("alert")).not.toBeInTheDocument()
      expect(mocks.capture).toHaveBeenCalledOnce()
      expect(mocks.remember).not.toHaveBeenCalled()
    },
  )

  it("forwards a social fetch rejection instead of discarding the error", async () => {
    const error = new TypeError("Failed to fetch")
    mocks.social.mockRejectedValueOnce(error)
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me", getEntrySource: () => "invite" as const }))
    await setupUser().click(button("native-oauth-google"))
    expect(mocks.capture).toHaveBeenCalledExactlyOnceWith({
      event: "sign_in_failed",
      method: "google",
      failureStage: "social_start",
      error,
      entrySource: "invite",
    })
    expect(button("native-oauth-google")).toBeEnabled()
    expect(button("native-oauth-google")).toHaveAttribute("aria-busy", "false")
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't open sign-in")
  })

  it("renders a full-width vertical stack with aligned icons, 44px touch targets, and Last used indicator", async () => {
    const user = setupUser()
    render(
      createElement(SocialSignIn, {
        postLoginUrl: "/c/me?tab=1",
        appleEnabled: true,
        lastUsedMethod: "google",
      }),
    )

    const socialButtons = screen.getAllByRole("button")
    expect(socialButtons.map((item) => item.dataset.testid)).toEqual([
      "native-oauth-github",
      "native-oauth-google",
      "native-oauth-apple",
    ])
    const github = button("native-oauth-github")
    const google = button("native-oauth-google")
    const apple = button("native-oauth-apple")
    expect(github).toHaveAccessibleName("Continue with GitHub")
    expect(google).toHaveAccessibleName("Continue with Google")
    expect(apple).toHaveAccessibleName("Continue with Apple")
    for (const provider of [github, google, apple]) {
      expect(provider.querySelector("svg")).toHaveAttribute("aria-hidden", "true")
    }

    for (const provider of [github, google, apple]) {
      expect(provider).toHaveClass(
        "h-11",
        "w-full",
        "justify-start",
        "border-0",
        "bg-apple-signin",
        "text-apple-signin-foreground",
        "hover:bg-apple-signin",
      )
    }
    for (const provider of ["github", "google", "apple"]) {
      expect(screen.getByTestId(`native-oauth-${provider}-content`)).toHaveClass(
        "flex",
        "min-w-0",
        "items-center",
        "gap-2",
      )
    }

    expect(screen.getByTestId("last-used-google")).toHaveTextContent("Last used")
    expect(google).toHaveAttribute("aria-describedby", "last-used-google-badge")
    expect(screen.queryByTestId("last-used-github")).toBeNull()
    expect(screen.queryByTestId("last-used-apple")).toBeNull()

    apple.focus()
    expect(apple).toHaveFocus()
    await user.click(apple)
    expect(mocks.social).toHaveBeenCalledWith({
      provider: "apple",
      callbackURL: "/c/me?tab=1",
      errorCallbackURL: "/sign-in?oauth_provider=apple&redirect=%2Fc%2Fme%3Ftab%3D1",
    })
  })

  it.each([
    ["/c/me", "github", "/c/me", "/sign-in?oauth_provider=github"],
    ["/pricing", "google", "/pricing", "/sign-in?oauth_provider=google&redirect=%2Fpricing"],
    ["/%5cevil", "github", "/c/me", "/sign-in?oauth_provider=github"],
    [
      "/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1",
      "github",
      "/c",
      "/sign-in?oauth_provider=github&redirect=%2Fc",
    ],
    [
      "/c/me?__alook_schema_update=26%3Ab1&__alook_update_budget=1",
      "google",
      "/c/me",
      "/sign-in?oauth_provider=google",
    ],
  ])(
    "passes sanitized callbackURL and errorCallbackURL for %s (%s)",
    async (postLoginUrl, provider, expectedCallbackURL, expectedErrorCallbackURL) => {
      const onStart = vi.fn()
      render(createElement(SocialSignIn, { postLoginUrl, onStart }))
      await setupUser().click(button(`native-oauth-${provider}`))
      expect(onStart).toHaveBeenCalledOnce()
      expect(mocks.social).toHaveBeenCalledExactlyOnceWith({
        provider,
        callbackURL: expectedCallbackURL,
        errorCallbackURL: expectedErrorCallbackURL,
      })
    },
  )

  it("keeps every provider on Apple's mandated black-on-light and white-on-dark tokens", () => {
    const globalsCss = staticContractInput0
    expect(globalsCss).toMatch(
      /:root\s*\{[^}]*--apple-signin:\s*oklch\(0 0 0\);[^}]*--apple-signin-foreground:\s*oklch\(1 0 0\);/s,
    )
    expect(globalsCss).toMatch(
      /\.dark\s*\{[^}]*--apple-signin:\s*oklch\(1 0 0\);[^}]*--apple-signin-foreground:\s*oklch\(0 0 0\);/s,
    )
    expect(globalsCss).not.toContain("apple-signin-hover")
  })

  it("does not expose Apple or an Apple Last used badge when server configuration is absent", () => {
    render(
      createElement(SocialSignIn, {
        postLoginUrl: "/c/me",
        appleEnabled: false,
        lastUsedMethod: "apple",
      }),
    )
    expect(screen.queryByTestId("native-oauth-apple")).not.toBeInTheDocument()
    expect(screen.queryByTestId("last-used-apple")).not.toBeInTheDocument()
  })

  it("never falls back to embedded social OAuth in Tauri, including unsupported apps", async () => {
    const user = setupUser()
    mocks.tauri = true
    render(createElement(SocialSignIn, { postLoginUrl: "/%5cevil" }))

    await user.click(button("native-oauth-github"))
    expect(mocks.start).toHaveBeenCalledWith("github", "/c/me")
    expect(mocks.social).not.toHaveBeenCalled()

    act(() => mocks.emit!({ phase: "unsupported", attempt: null }))

    expect(button("native-oauth-google")).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent("or use email")
  })

  it("disables only Apple when an older app rejects that provider", () => {
    mocks.tauri = true
    render(
      createElement(SocialSignIn, {
        postLoginUrl: "/c/me",
        appleEnabled: true,
      }),
    )

    act(() =>
      mocks.emit!({
        phase: "error",
        message: "apple_update_required",
        attempt: null,
      }),
    )

    expect(button("native-oauth-apple")).toBeDisabled()
    expect(button("native-oauth-github")).toBeEnabled()
    expect(button("native-oauth-google")).toBeEnabled()
    expect(screen.queryByTestId("native-oauth-retry")).not.toBeInTheDocument()
    expect(screen.getByRole("alert")).toHaveTextContent("GitHub, Google, and email still work")
  })

  it("shows bounded progress, Cancel and Retry controls without rendering proof data", async () => {
    const user = setupUser()
    mocks.tauri = true
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me" }))
    act(() => mocks.emit!({ phase: "exchanging", attempt }))
    expect(button("native-oauth-retry")).toBeDisabled()
    expect(button("native-oauth-cancel")).toBeEnabled()

    await user.click(button("native-oauth-cancel"))
    expect(mocks.cancel).toHaveBeenCalledOnce()

    act(() => mocks.emit!({ phase: "error", message: "retry_required", attempt }))
    await user.click(button("native-oauth-retry"))

    expect(mocks.start).toHaveBeenCalledWith("google", "/c/me")
    expect(document.body).not.toHaveTextContent("opaque-id")
  })

  it.each([
    {
      name: "preparing",
      view: { phase: "preparing", attempt: null } as NativeOauthView,
      copy: "Opening sign-in in your browser…",
      role: "status",
      retryDisabled: true,
    },
    {
      name: "waiting",
      view: { phase: "waiting", attempt } as NativeOauthView,
      copy: "Finish signing in in your browser.",
      role: "status",
      retryDisabled: false,
    },
    {
      name: "error",
      view: { phase: "error", message: "retry_required", attempt } as NativeOauthView,
      copy: "Couldn't confirm sign-in. Try again to start a new attempt.",
      role: "alert",
      retryDisabled: false,
    },
  ])("centers the $name state with responsive text-only actions", ({
    view,
    copy,
    role,
    retryDisabled,
  }) => {
    mocks.tauri = true
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me" }))

    act(() => mocks.emit!(view))

    const status = screen.getByTestId("native-oauth-status")
    expect(status).toHaveAttribute("role", role)
    expect(status).toHaveTextContent(copy)
    expect(status).toHaveClass("text-center")
    expect(status.nextElementSibling).toHaveClass("flex", "justify-center", "gap-2")

    const cancel = button("native-oauth-cancel")
    const retry = button("native-oauth-retry")
    for (const action of [cancel, retry]) {
      expect(action).toHaveClass(
        "h-8",
        "alook-btn-touch",
        "px-3",
        "text-primary",
        "underline-offset-4",
      )
      expect(action).not.toHaveClass(
        "h-11",
        "border-border",
        "bg-background",
        "bg-primary",
        "bg-secondary",
      )
      action.focus()
      expect(action).toHaveFocus()
    }
    expect(retry.disabled).toBe(retryDisabled)
    expect(cancel).toBeEnabled()
  })

  it("stops the button spinner and renders actionable guidance when handoff is incomplete", () => {
    mocks.tauri = true
    render(createElement(SocialSignIn, { postLoginUrl: "/c/me", appleEnabled: true }))

    act(() =>
      mocks.emit!({
        phase: "waiting",
        message: "handoff_incomplete",
        attempt,
      }),
    )

    expect(button("native-oauth-google")).toHaveAttribute("aria-busy", "false")
    expect(button("native-oauth-google")).toBeEnabled()
    expect(button("native-oauth-google").querySelector(".animate-spin")).not.toBeInTheDocument()
    expect(screen.getByTestId("native-oauth-status")).toHaveTextContent(
      "Sign-in finished in your browser, but didn't switch back here.",
    )
    expect(button("native-oauth-retry")).toBeEnabled()
    expect(button("native-oauth-cancel")).toBeEnabled()
  })

  it("hides unconfigured GitHub/Google OAuth buttons ONLY in self-hosted mode while preserving Cloud defaults", () => {
    const cloudView = render(
      createElement(SocialSignIn, {
        postLoginUrl: "/c/me",
        selfHosted: false,
        githubEnabled: false,
        googleEnabled: false,
        appleEnabled: false,
      }),
    )
    expect(cloudView.getByTestId("native-oauth-github")).toBeInTheDocument()
    expect(cloudView.getByTestId("native-oauth-google")).toBeInTheDocument()
    cloudView.unmount()

    const selfHostedView = render(
      createElement(SocialSignIn, {
        postLoginUrl: "/c/me",
        selfHosted: true,
        githubEnabled: false,
        googleEnabled: false,
        appleEnabled: false,
      }),
    )
    expect(selfHostedView.queryByTestId("native-oauth-github")).not.toBeInTheDocument()
    expect(selfHostedView.queryByTestId("native-oauth-google")).not.toBeInTheDocument()
  })
})
