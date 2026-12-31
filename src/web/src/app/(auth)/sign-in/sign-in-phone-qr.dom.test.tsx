import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { publicTid } from "@/lib/public-testids"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  startAnalyticsTimer: vi.fn(() => 1),
  finishAnalyticsTimer: vi.fn(() => true),
  cancelAnalyticsTimer: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: mocks.isTauri,
}))

vi.mock("@/lib/analytics-foundation", () => ({
  startAnalyticsTimer: mocks.startAnalyticsTimer,
  finishAnalyticsTimer: mocks.finishAnalyticsTimer,
  cancelAnalyticsTimer: mocks.cancelAnalyticsTimer,
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

import { QrCodeSvg } from "@/components/auth/qr-code-svg"
import { SignInPhoneQr } from "./sign-in-phone-qr"

const FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis)
const nativePerformanceNow =
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now.bind(performance)
    : () => Date.now()

const SAMPLE_QR = `https://alook.ai/sign-in/mobile#t=d_${"a".repeat(43)}`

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
      // Allow WebCrypto SHA-256 and React state updates to settle under fake timers.
    }
    attempt += 1
    await act(async () => {
      await new Promise<void>((resolve) => {
        if (attempt <= 4) setImmediate(resolve)
        else nativeSetTimeout(resolve, 4)
      })
    })
  }
  return read()
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  })
}

describe("SignInPhoneQr (/sign-in desktop/web QR flow)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] })
    vi.setSystemTime(1_790_000_000_000)
    mocks.isTauri.mockReturnValue(false)
    setVisibility("visible")
  })

  afterEach(() => {
    setVisibility("visible")
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("walks create -> waiting -> scanned (1-tap & 2-digit) -> exchanging -> authenticated", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "s".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 90_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "pending", expiresAt: start + 90_000 }))
      .mockResolvedValueOnce(
        jsonRes({ status: "scanned", expiresAt: start + 110_000, requireNumberMatch: false }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "scanned",
          expiresAt: start + 110_000,
          requireNumberMatch: true,
          challengeCode: "47",
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "exchanging", expiresAt: start + 110_000 }))
      .mockResolvedValueOnce(jsonRes({ status: "authenticated", redirectPath: "https://evil.example" }))
    vi.stubGlobal("fetch", fetchMock)

    const onAuthenticated = vi.fn()
    render(
      <SignInPhoneQr postLoginUrl="/c/me" onBack={vi.fn()} onAuthenticated={onAuthenticated} />,
    )

    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
    expect(screen.getByText("Scan with your phone")).toBeTruthy()
    expect(screen.getByText("Expires in 90s")).toBeTruthy()
    expect(mocks.startAnalyticsTimer).toHaveBeenCalledWith("qr_auth.pane_open", "qr_auth.pane_open", {
      surface: "qr_signin_web",
      target: "qr",
    })
    expect(mocks.finishAnalyticsTimer).toHaveBeenCalledWith("qr_auth.pane_open", {
      outcome: "ok",
      afterPaint: true,
    })

    // Poll 1: pending
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => fetchMock.mock.calls.length >= 2)
    expect(screen.getByTestId(publicTid.signInPhoneQrSvg)).toBeTruthy()

    // Poll 2: scanned (same location 1-tap)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("Scanned on phone"))
    expect(screen.getByText("Confirm sign-in on your phone to continue.")).toBeTruthy()

    // Poll 3: scanned (2-digit step-up challenge)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrChallenge))
    expect(screen.getByTestId(publicTid.signInPhoneQrChallenge).textContent).toBe("47")
    expect(screen.getByText("Tap this number on your phone to confirm.")).toBeTruthy()

    // Poll 4: exchanging (stays cleanly on scanned state)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => fetchMock.mock.calls.length >= 5)
    expect(screen.getByText("Scanned on phone")).toBeTruthy()

    // Poll 5: authenticated (unsafe redirect clamped to /c/me)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => onAuthenticated.mock.calls.length === 1)
    expect(onAuthenticated).toHaveBeenCalledWith("/c/me")
    expect(screen.getByText("Signed in")).toBeTruthy()
  })

  it("auto-refreshes up to 3 times while visible, then pauses on Refresh button", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    let sessionIdx = 0
    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("/create")) {
        sessionIdx += 1
        return jsonRes({
          sessionId: `sess_${String(sessionIdx).padStart(17, "0")}`,
          qrUrl: SAMPLE_QR,
          expiresAt: Date.now() + 2_000,
          ttlMs: 90_000,
        })
      }
      if (url.endsWith("/poll")) {
        return jsonRes({ status: "pending", expiresAt: Date.now() + 2_000 })
      }
      return jsonRes({ status: "cancelled" })
    })
    vi.stubGlobal("fetch", fetchMock)

    render(<SignInPhoneQr onBack={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
    expect(sessionIdx).toBe(1)

    // 3 visible expiries -> 3 automatic refreshes (sessions 2, 3, 4)
    for (let i = 1; i <= 3; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
      await flushUntil(() => sessionIdx === i + 1)
      await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
    }
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledTimes(3)
    expect(mocks.trackAnalyticsEvent).toHaveBeenLastCalledWith({
      kind: "operation",
      name: "qr_auth.auto_refresh",
      surface: "qr_signin_web",
      target: "visible",
      outcome: "ok",
      value: 3,
    })

    // 4th expiry -> pauses on manual Refresh button (no 5th create)
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
    await flushUntil(() => screen.getByText("QR code expired"))
    expect(sessionIdx).toBe(4)

    // Manual Refresh resets budget and creates session 5
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await flushUntil(() => sessionIdx === 5)
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
  })

  it("skips auto-refresh when tab is hidden and cancels active session on Back", async () => {
    mocks.isTauri.mockReturnValue(true)
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "h".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 2_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "pending", expiresAt: start + 2_000 }))
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "b".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 90_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "cancelled" }))
    vi.stubGlobal("fetch", fetchMock)

    const onBack = vi.fn()
    render(<SignInPhoneQr onBack={onBack} />)
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))

    setVisibility("hidden")
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
    await flushUntil(() => screen.getByText("QR code expired"))
    expect(mocks.trackAnalyticsEvent).not.toHaveBeenCalled()

    setVisibility("visible")
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))

    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect(onBack).toHaveBeenCalledTimes(1)
    const cancelCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/cancel"))
    expect(cancelCall).toBeTruthy()
    expect((cancelCall?.[1] as RequestInit | undefined)?.keepalive).toBe(true)
  })

  it("handles rejected, blocked, rate-limited, network errors, and oversized QR fallback", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ error: "rate_limited" }, 429))
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "r".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 90_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "rejected" }))
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "f".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 90_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "failed" }))
      .mockRejectedValueOnce(new Error("offline"))
    vi.stubGlobal("fetch", fetchMock)

    const view = render(<SignInPhoneQr onBack={vi.fn()} />)
    await flushUntil(() => screen.getByText("Too many attempts. Try again later."))
    expect(mocks.finishAnalyticsTimer).toHaveBeenCalledWith("qr_auth.pane_open", {
      outcome: "error",
      errorCode: "rate_limited",
    })

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("Sign-in cancelled"))

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("Sign-in blocked"))

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await flushUntil(() => screen.getByText("Something went wrong. Try again."))
    view.unmount()

    render(
      <QrCodeSvg
        value={"x".repeat(300)}
        ariaLabel="QR code"
        errorLabel="QR unavailable"
      />,
    )
    expect(screen.getByText("QR unavailable")).toBeTruthy()
  })

  it("handles poll expired, poll 429 retry, and non-429 poll failure", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "p".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 90_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ error: "rate_limited" }, 429))
      .mockResolvedValueOnce(jsonRes({ status: "expired" }))
      .mockResolvedValueOnce(
        jsonRes({ sessionId: "q".repeat(22), qrUrl: SAMPLE_QR, expiresAt: start + 90_000, ttlMs: 90_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ error: "invalid_handoff" }, 400))
    vi.stubGlobal("fetch", fetchMock)

    setVisibility("hidden")
    render(<SignInPhoneQr onBack={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))

    // 429 during poll retries cleanly without killing session.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => fetchMock.mock.calls.length >= 2)
    expect(screen.getByTestId(publicTid.signInPhoneQrSvg)).toBeTruthy()

    // Server-reported expired transitions to expired when hidden.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("QR code expired"))

    // Non-429 poll failure transitions to generic error terminal.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }))
    await flushUntil(() => screen.getByTestId(publicTid.signInPhoneQrSvg))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("Something went wrong. Try again."))
  })
})
