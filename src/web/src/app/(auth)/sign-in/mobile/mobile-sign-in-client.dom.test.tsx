import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { publicTid } from "@/lib/public-testids"

const mocks = vi.hoisted(() => ({
  isMobile: vi.fn(() => false),
  tauriInvoke: vi.fn(),
  useSession: vi.fn<() => {
    data: { user?: { id: string; isBot?: boolean; deletedAt?: string | null } } | null
    isPending: boolean
    error: unknown
  }>(() => ({ data: null, isPending: false, error: null })),
  otpOnChange: undefined as undefined | ((value: string) => void),
  externalLinkClick: vi.fn(),
}))

vi.mock("@alook/shared/mode", () => ({
  isMobile: mocks.isMobile,
  tauriInvoke: mocks.tauriInvoke,
}))

vi.mock("@/components/community/messages/markdown/message-external-link", () => ({
  handleMessageExternalLinkClick: mocks.externalLinkClick,
}))

vi.mock("@/lib/auth-client", () => ({
  useSession: mocks.useSession,
}))

vi.mock("../sign-in-otp-field", () => ({
  SignInOtpField: ({
    error,
    onChange,
  }: {
    error?: string
    onChange: (value: string) => void
  }) => {
    mocks.otpOnChange = onChange
    return createElement("div", { "data-testid": "otp-stub", "data-error": error ?? "" }, error ?? "")
  },
}))

import { SignInMobileCode } from "../sign-in-mobile-code"
import MobileSignInClient from "./mobile-sign-in-client"

const FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
const nativePerformanceNow = typeof performance !== "undefined" && typeof performance.now === "function"
  ? performance.now.bind(performance)
  : () => Date.now()

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

async function flushUntil<T>(read: () => T, timeoutMs = 3_000): Promise<T> {
  const deadline = nativePerformanceNow() + timeoutMs
  let attempt = 0
  while (nativePerformanceNow() < deadline) {
    try {
      const value = read()
      if (value) return value
    } catch {
      // Allow WebCrypto threadpool & React microtasks to settle without advancing fake timers.
    }
    attempt += 1
    await act(async () => {
      await new Promise<void>((resolve) => {
        // Yield real wall-clock slices after initial microtasks so libuv WebCrypto digests
        // and React.lazy imports never starve under CI threadpool contention.
        if (attempt <= 4) setImmediate(resolve)
        else nativeSetTimeout(resolve, 4)
      })
    })
  }
  return read()
}

const VALID_TOKEN = `qr_token_${"a".repeat(34)}`

describe("MobileSignInClient (/sign-in/mobile)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] })
    vi.setSystemTime(1_790_000_000_000)
    mocks.isMobile.mockReturnValue(false)
    mocks.tauriInvoke.mockReset()
    mocks.useSession.mockReturnValue({ data: null, isPending: false, error: null })
    window.history.replaceState(null, "", "/sign-in/mobile")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("fails closed with already-signed-in notice when viewer has an active session", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)
    mocks.useSession.mockReturnValue({
      data: { user: { id: "human_1", isBot: false, deletedAt: null } },
      isPending: false,
      error: null,
    })
    window.history.replaceState(null, "", `/sign-in/mobile#t=${VALID_TOKEN}`)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileAlreadySignedIn))

    expect(screen.getByText("Already signed in")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Go to Alook" }).getAttribute("href")).toBe("/c/me")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(window.location.hash).toBe("")
  })

  it("scrubs #t= token, renders app trampoline + stores, and completes browser handoff", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ claimId: "c".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "waiting_approval", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "authenticated", redirectPath: "/c/me" }))
    vi.stubGlobal("fetch", fetchMock)
    window.history.replaceState(null, "", `/sign-in/mobile#t=${VALID_TOKEN}`)

    render(<MobileSignInClient />)
    const trampoline = await flushUntil(() => screen.getByTestId(publicTid.signInMobileTrampoline))
    expect(trampoline.innerHTML).not.toMatch(/\bborder-t\b/)

    expect(window.location.hash).toBe("")
    expect(screen.getByRole("button", { name: "Open Alook" }).getAttribute("href")).toBe(
      `ai.alook://sign-in/mobile#t=${VALID_TOKEN}`,
    )
    const iosLink = screen.getByRole("link", { name: "App Store" })
    const androidLink = screen.getByRole("link", { name: "Google Play" })
    expect(iosLink.getAttribute("href")).toContain("apps.apple.com")
    expect(androidLink.getAttribute("href")).toContain("ai.alook.android")

    iosLink.addEventListener("click", (event) => { event.preventDefault() })
    androidLink.addEventListener("click", (event) => { event.preventDefault() })
    fireEvent.click(iosLink)
    fireEvent.click(androidLink)
    expect(mocks.externalLinkClick).toHaveBeenCalledTimes(2)
    expect(mocks.externalLinkClick).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      expect.stringContaining("apps.apple.com"),
    )
    expect(mocks.externalLinkClick).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      expect.stringContaining("ai.alook.android"),
    )

    fireEvent.click(screen.getByRole("button", { name: "Continue in browser" }))
    await flushUntil(() => screen.getByText("Approve on desktop"))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => fetchMock.mock.calls.length >= 2)
    expect(screen.getByText("Approve on desktop")).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => fetchMock.mock.calls.length >= 3)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("shows Link expired notice when fragment token is missing or invalid", async () => {
    window.history.replaceState(null, "", "/sign-in/mobile#t=short")
    const view = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Link expired"))
    expect(screen.getByRole("button", { name: "Back to sign in" }).getAttribute("href")).toBe("/sign-in")
    view.unmount()

    const v2 = render(<MobileSignInClient previewMode="trampoline" />)
    expect(screen.getByTestId(publicTid.signInMobileTrampoline)).toBeTruthy()
    v2.unmount()

    const v3 = render(<MobileSignInClient previewMode="invalid-link" />)
    expect(screen.getByText("Link expired")).toBeTruthy()
    const noticeBox = v3.container.querySelector('[class*="bg-muted/40"]')
    expect(noticeBox).not.toBeNull()
    expect(noticeBox?.className).not.toMatch(/\bborder\b/)
    v3.unmount()
  })

  it("handles QR claim expiry and exchange rejection cleanly on /sign-in/mobile", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ error: "invalid_or_expired" }, 400))
      .mockResolvedValueOnce(jsonRes({ claimId: "c".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "rejected" }))
    vi.stubGlobal("fetch", fetchMock)

    window.history.replaceState(null, "", `/sign-in/mobile#t=${VALID_TOKEN}`)
    const view = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileTrampoline))
    fireEvent.click(screen.getByRole("button", { name: "Continue in browser" }))
    await flushUntil(() => screen.getByText("Link expired"))
    view.unmount()

    window.history.replaceState(null, "", `/sign-in/mobile#t=${VALID_TOKEN}`)
    const view2 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileTrampoline))
    fireEvent.click(screen.getByRole("button", { name: "Continue in browser" }))
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => screen.getByText("Sign-in cancelled"))
    view2.unmount()
  })

  it("auto-claims native mobile tokens and supersedes terminal on warm re-scan", async () => {
    mocks.isMobile.mockReturnValue(true)
    const start = Date.now()
    const coldToken = `qr_cold_${"c".repeat(34)}`
    const warmToken = `qr_warm_${"w".repeat(34)}`
    class FakeChannel {
      onmessage: (payload?: unknown) => void = () => {}
    }
    const prevTauri = (window as unknown as { __TAURI__?: unknown }).__TAURI__
    ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
      core: { Channel: FakeChannel },
    }
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ error: "invalid_or_expired" }, 400))
      .mockResolvedValueOnce(jsonRes({ claimId: "w".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "authenticated", redirectPath: "/c/me" }))
    vi.stubGlobal("fetch", fetchMock)
    mocks.tauriInvoke
      .mockResolvedValueOnce(coldToken)
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(warmToken)
      .mockResolvedValueOnce(undefined)

    try {
      window.history.replaceState(null, "", "/sign-in/mobile")
      const view = render(<MobileSignInClient />)
      // Cold native mobile auto-claims immediately without rendering the browser trampoline.
      await flushUntil(() => screen.getByText("Link expired"))
      expect(screen.queryByTestId(publicTid.signInMobileTrampoline)).toBeNull()
      expect(screen.queryByRole("button", { name: "Open Alook" })).toBeNull()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(coldToken)

      // Warm re-scan delivers a fresh token that immediately supersedes terminal and auto-claims.
      const listenCall = mocks.tauriInvoke.mock.calls.find(([cmd]) => cmd === "mobile_handoff_listen")
      const activeChannel = (listenCall?.[1] as { channel: FakeChannel } | undefined)?.channel
      act(() => { activeChannel?.onmessage() })
      await flushUntil(() => screen.getByText("Approve on desktop"))
      expect(screen.queryByTestId(publicTid.signInMobileTrampoline)).toBeNull()
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain(warmToken)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500)
      })
      await flushUntil(() => fetchMock.mock.calls.length >= 3)
      expect(fetchMock).toHaveBeenCalledTimes(3)

      view.unmount()
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("mobile_handoff_unlisten", {
        registrationId: 11,
      })
    } finally {
      ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = prevTauri
    }
  })

  it("fails closed on native mobile when viewer is already signed in without claiming", async () => {
    mocks.isMobile.mockReturnValue(true)
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)
    mocks.useSession.mockReturnValue({
      data: { user: { id: "human_native", isBot: false, deletedAt: null } },
      isPending: false,
      error: null,
    })
    mocks.tauriInvoke.mockResolvedValueOnce(`qr_signed_${"s".repeat(34)}`)

    window.history.replaceState(null, "", "/sign-in/mobile")
    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileAlreadySignedIn))

    expect(screen.getByText("Already signed in")).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.tauriInvoke).toHaveBeenCalledWith("mobile_handoff_take_token")
  })
})

describe("SignInMobileCode (/sign-in 6-digit fallback)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] })
    vi.setSystemTime(1_790_000_000_000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("claims 6-digit code, waits for approval, completes sign-in, and handles errors", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ error: "invalid_or_expired" }, 400))
      .mockResolvedValueOnce(jsonRes({ error: "rate_limited" }, 429))
      .mockResolvedValueOnce(jsonRes({ error: "temporarily_unavailable" }, 503))
      .mockResolvedValueOnce(jsonRes({ claimId: "c".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "rejected" }))
      .mockResolvedValueOnce(jsonRes({ claimId: "e".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "expired" }))
      .mockResolvedValueOnce(jsonRes({ claimId: "f".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ error: "invalid_handoff" }, 400))
      .mockResolvedValueOnce(jsonRes({ claimId: "d".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "authenticated", redirectPath: "/c/me" }))
    vi.stubGlobal("fetch", fetchMock)

    const onAuthenticated = vi.fn()
    render(<SignInMobileCode onBack={vi.fn()} onAuthenticated={onAuthenticated} />)
    await flushUntil(() => screen.getByTestId("otp-stub"))
    expect(screen.getByText("Enter 6-digit code")).toBeTruthy()

    act(() => { mocks.otpOnChange?.("123456") })
    await flushUntil(() => screen.getByTestId("otp-stub").getAttribute("data-error") === "Invalid or expired code.")

    act(() => { mocks.otpOnChange?.("654321") })
    await flushUntil(
      () => screen.getByTestId("otp-stub").getAttribute("data-error") === "Too many attempts. Try again later.",
    )

    act(() => { mocks.otpOnChange?.("555444") })
    await flushUntil(
      () => screen.getByTestId("otp-stub").getAttribute("data-error") === "Something went wrong. Try again.",
    )

    act(() => { mocks.otpOnChange?.("999888") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => screen.getByText("Sign-in cancelled"))

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await flushUntil(() => screen.getByTestId("otp-stub"))
    act(() => { mocks.otpOnChange?.("222333") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => screen.getByText("Code expired"))

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await flushUntil(() => screen.getByTestId("otp-stub"))
    act(() => { mocks.otpOnChange?.("333444") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => screen.getByText("Something went wrong. Try again."))

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await flushUntil(() => screen.getByTestId("otp-stub"))
    act(() => { mocks.otpOnChange?.("777666") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    await flushUntil(() => onAuthenticated.mock.calls.length === 1)
    expect(onAuthenticated).toHaveBeenCalledWith("/c/me")
  })

  it("serializes /exchange polling so a slow >1.5s request never fires an overlapping poll", async () => {
    const start = Date.now()
    let resolveExchange!: (value: Response) => void
    const slowExchange = new Promise<Response>((resolve) => {
      resolveExchange = resolve
    })
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ claimId: "g".repeat(22), status: "scanned", expiresAt: start + 60_000 }))
      .mockImplementationOnce(() => slowExchange)
    vi.stubGlobal("fetch", fetchMock)

    const onAuthenticated = vi.fn()
    render(<SignInMobileCode onBack={vi.fn()} onAuthenticated={onAuthenticated} />)
    await flushUntil(() => screen.getByTestId("otp-stub"))

    act(() => { mocks.otpOnChange?.("888999") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Advance well past 2 more intervals while poll #1 is still pending — zero overlap allowed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    resolveExchange(jsonRes({ status: "authenticated", redirectPath: "/c/me" }))
    await flushUntil(() => onAuthenticated.mock.calls.length === 1)
    expect(onAuthenticated).toHaveBeenCalledWith("/c/me")

    // After authentication completes, polling stops cleanly.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

const REVERSE_TOKEN_1 = `d_${"A".repeat(43)}`
const REVERSE_TOKEN_2 = `d_${"B".repeat(43)}`
const REVERSE_TOKEN_3 = `d_${"C".repeat(43)}`

describe("MobileSignInClient reverse QR sign-in (/sign-in/mobile#t=d_...)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] })
    vi.setSystemTime(1_790_000_000_000)
    mocks.isMobile.mockReturnValue(false)
    mocks.tauriInvoke.mockReset()
    mocks.useSession.mockReturnValue({ data: null, isPending: false, error: null })
    window.history.replaceState(null, "", "/sign-in/mobile")
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("renders unauthenticated Mobile Web reverse trampoline with Open Alook, Sign in, and store links", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)
    window.history.replaceState(null, "", `/sign-in/mobile#t=${REVERSE_TOKEN_1}`)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrReverseTrampoline))

    expect(window.location.hash).toBe("")
    expect(screen.getByRole("button", { name: "Open Alook" }).getAttribute("href")).toBe(
      `ai.alook://sign-in/mobile#t=${REVERSE_TOKEN_1}`,
    )
    expect(screen.getByRole("button", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in")
    expect(screen.getByRole("link", { name: "App Store" }).getAttribute("href")).toContain("apps.apple.com")
    expect(screen.getByRole("link", { name: "Google Play" }).getAttribute("href")).toContain("ai.alook.android")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("shows Sign in first on unauthenticated native Mobile App without auto-claiming d_ tokens", async () => {
    mocks.isMobile.mockReturnValue(true)
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)
    mocks.tauriInvoke.mockResolvedValueOnce(REVERSE_TOKEN_1)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Sign in first"))

    expect(screen.getByRole("button", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("completes 1-tap same-city confirm and cancel flows when signed in", async () => {
    const start = Date.now()
    mocks.useSession.mockReturnValue({
      data: { user: { id: "human_1", isBot: false, deletedAt: null } },
      isPending: false,
      error: null,
    })
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "s".repeat(22),
          clientType: "desktop",
          deviceHint: "Alook Desktop (macOS)",
          locationHint: "San Francisco, US",
          expiresAt: start + 30_000,
          requireNumberMatch: false,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "approved", expiresAt: start + 30_000 }))
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "r".repeat(22),
          clientType: "web",
          deviceHint: "Chrome (macOS)",
          locationHint: null,
          expiresAt: start + 30_000,
          requireNumberMatch: false,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "rejected" }))
    vi.stubGlobal("fetch", fetchMock)

    window.history.replaceState(null, "", `/sign-in/mobile#t=${REVERSE_TOKEN_1}`)
    const view1 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrConfirm))

    expect(screen.getByText("Alook Desktop (macOS) · San Francisco, US")).toBeTruthy()
    expect(screen.getByText("Only confirm if you scanned this code.")).toBeTruthy()
    fireEvent.click(screen.getByTestId(publicTid.signInMobileQrConfirm))
    await flushUntil(() => screen.getByText("Signed in"))
    expect(screen.getByRole("button", { name: "Done" }).getAttribute("href")).toBe("/c/me")
    view1.unmount()

    window.history.replaceState(null, "", `/sign-in/mobile#t=${REVERSE_TOKEN_2}`)
    const view2 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrCancel))
    expect(screen.getByText("Chrome (macOS)")).toBeTruthy()
    fireEvent.click(screen.getByTestId(publicTid.signInMobileQrCancel))
    await flushUntil(() => screen.getByText("Sign-in cancelled"))
    view2.unmount()
  })

  it("handles 2-digit 3-choice geo-mismatch, 1-strike kill, and Q2 state reset on warm re-scan", async () => {
    mocks.isMobile.mockReturnValue(true)
    const start = Date.now()
    mocks.useSession.mockReturnValue({
      data: { user: { id: "human_native", isBot: false, deletedAt: null } },
      isPending: false,
      error: null,
    })
    class FakeChannel {
      onmessage: (payload?: unknown) => void = () => {}
    }
    const prevTauri = (window as unknown as { __TAURI__?: unknown }).__TAURI__
    ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = {
      core: { Channel: FakeChannel },
    }
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "a".repeat(22),
          clientType: "web",
          deviceHint: "Chrome (macOS)",
          locationHint: "Tokyo, JP",
          expiresAt: start + 30_000,
          requireNumberMatch: true,
          numberChoices: ["19", "47", "82"],
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "failed", reason: "number_mismatch" }, 400))
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "b".repeat(22),
          clientType: "desktop",
          deviceHint: "Alook Desktop (macOS)",
          locationHint: "San Francisco, US",
          expiresAt: start + 30_000,
          requireNumberMatch: true,
          numberChoices: ["12", "47", "90"],
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "approved", expiresAt: start + 30_000 }))
      .mockResolvedValueOnce(jsonRes({ error: "invalid_or_expired" }, 400))
    vi.stubGlobal("fetch", fetchMock)
    mocks.tauriInvoke
      .mockResolvedValueOnce(REVERSE_TOKEN_1)
      .mockResolvedValueOnce(21)
      .mockResolvedValueOnce(REVERSE_TOKEN_2)
      .mockResolvedValueOnce(REVERSE_TOKEN_3)
      .mockResolvedValueOnce(undefined)

    try {
      const view = render(<MobileSignInClient />)
      await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrChoice("19")))
      expect(screen.getByText("Different location detected")).toBeTruthy()

      // Wrong choice kills the session immediately (1-strike).
      fireEvent.click(screen.getByTestId(publicTid.signInMobileQrChoice("19")))
      await flushUntil(() => screen.getByText("Sign-in blocked"))

      // Q2: warm re-scan delivers REVERSE_TOKEN_2 -> resets blocked state & scans cleanly.
      const listenCall = mocks.tauriInvoke.mock.calls.find(([cmd]) => cmd === "mobile_handoff_listen")
      const activeChannel = (listenCall?.[1] as { channel: FakeChannel } | undefined)?.channel
      act(() => { activeChannel?.onmessage() })
      await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrChoice("47")))

      fireEvent.click(screen.getByTestId(publicTid.signInMobileQrChoice("47")))
      await flushUntil(() => screen.getByText("Signed in"))

      // Q2: second warm re-scan after approved resets approved state & handles expired token.
      act(() => { activeChannel?.onmessage() })
      await flushUntil(() => screen.getByText("Link expired"))

      // Zero forward /claim requests ever sent for reverse tokens.
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/mobile-handoff/claim"))).toBe(false)
      view.unmount()
    } finally {
      ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = prevTauri
    }
  })

  it("treats malformed d_ tokens as expired without hitting mobile-handoff claim", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)
    window.history.replaceState(null, "", `/sign-in/mobile#t=d_${"x".repeat(32)}`)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Link expired"))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("handles approval countdown expiry, decision 409 invalid_state, and scan/decision rate limits", async () => {
    const start = Date.now()
    mocks.useSession.mockReturnValue({
      data: { user: { id: "human_1", isBot: false, deletedAt: null } },
      isPending: false,
      error: null,
    })
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "e".repeat(22),
          clientType: "desktop",
          deviceHint: "Alook Desktop (macOS)",
          locationHint: "San Francisco, US",
          expiresAt: start + 2_000,
          requireNumberMatch: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "f".repeat(22),
          clientType: "desktop",
          deviceHint: "Alook Desktop (macOS)",
          locationHint: "San Francisco, US",
          expiresAt: start + 30_000,
          requireNumberMatch: false,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ error: "invalid_state" }, 409))
      .mockResolvedValueOnce(jsonRes({ error: "rate_limited" }, 429))
    vi.stubGlobal("fetch", fetchMock)

    window.history.replaceState(null, "", `/sign-in/mobile#t=${REVERSE_TOKEN_1}`)
    const view1 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrConfirm))
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
    await flushUntil(() => screen.getByText("Link expired"))
    view1.unmount()

    window.history.replaceState(null, "", `/sign-in/mobile#t=${REVERSE_TOKEN_2}`)
    const view2 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrConfirm))
    fireEvent.click(screen.getByTestId(publicTid.signInMobileQrConfirm))
    await flushUntil(() => screen.getByText("Link expired"))
    view2.unmount()

    window.history.replaceState(null, "", `/sign-in/mobile#t=${REVERSE_TOKEN_3}`)
    const view3 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Too many attempts. Try again later."))
    view3.unmount()
  })
})
