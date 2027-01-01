import { cleanup } from "@testing-library/react"
import { createElement, StrictMode } from "react"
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
  prepareForwardQrClaimCert: vi.fn<
    (qrToken: string, qrSecret?: string) => Promise<{
      devicePubKey: string
      deviceKeyId: string
      deviceLabel: string
      reqMac: string
    } | null>
  >(async () => null),
  persistQrDeviceCertBundle: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
  discardPendingQrDeviceKey: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}))

vi.mock("@/lib/owner-auth/qr-device-cert", () => ({
  prepareForwardQrClaimCert: (t: string, s?: string) => mocks.prepareForwardQrClaimCert(t, s),
  persistQrDeviceCertBundle: (...args: unknown[]) => mocks.persistQrDeviceCertBundle(...args),
  discardPendingQrDeviceKey: (...args: unknown[]) => mocks.discardPendingQrDeviceKey(...args),
  createPrimaryDesktopQrSecret: vi.fn(async () => null),
  isMobileHandoffQrCertEmitEnabled: vi.fn(() => false),
  approveWithQrDeviceCert: vi.fn(async ({ sendDecision }: { sendDecision: (b?: unknown) => Promise<unknown> }) =>
    sendDecision(undefined),
  ),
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
const REVERSE_TOKEN_1 = `d_${"A".repeat(43)}`
const REVERSE_TOKEN_2 = `d_${"B".repeat(43)}`
const REVERSE_TOKEN_3 = `d_${"C".repeat(43)}`

function resetMobileSignInTestEnv() {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: [...FAKE_TIMERS] })
  vi.setSystemTime(1_790_000_000_000)
  mocks.isMobile.mockReturnValue(false)
  mocks.tauriInvoke.mockReset()
  mocks.useSession.mockReturnValue({ data: null, isPending: false, error: null })
  window.history.replaceState(null, "", "/sign-in/mobile")
}

function cleanupMobileSignInTestEnv() {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
}

function mockSignedIn(id = "human_1") {
  mocks.useSession.mockReturnValue({
    data: { user: { id, isBot: false, deletedAt: null } },
    isPending: false,
    error: null,
  })
}

function stubFetchSequence(...responses: Response[]) {
  const fetchMock = vi.fn<typeof fetch>()
  for (const res of responses) fetchMock.mockResolvedValueOnce(res)
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

const scannedClaimRes = (ch: string, ttlMs = 60_000) =>
  jsonRes({ claimId: ch.repeat(22), status: "scanned", expiresAt: Date.now() + ttlMs })

const reverseScanRes = (
  ch: string,
  overrides: Record<string, unknown> = {},
) =>
  jsonRes({
    sessionId: ch.repeat(22),
    clientType: "desktop",
    deviceHint: "Alook Desktop (macOS)",
    locationHint: "San Francisco, US",
    expiresAt: Date.now() + 30_000,
    requireNumberMatch: false,
    ...overrides,
  })

async function advanceTimers(ms = 1_500) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function setTokenHash(token: string) {
  window.history.replaceState(null, "", `/sign-in/mobile#t=${token}`)
}

async function withFakeTauriChannel(
  fn: (getChannel: () => { onmessage: (payload?: unknown) => void } | undefined) => Promise<void>,
) {
  class FakeChannel {
    onmessage: (payload?: unknown) => void = () => {}
  }
  const prevTauri = (window as unknown as { __TAURI__?: unknown }).__TAURI__
  ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = { core: { Channel: FakeChannel } }
  const getChannel = () => {
    const listenCall = mocks.tauriInvoke.mock.calls.find(([cmd]) => cmd === "mobile_handoff_listen")
    return (listenCall?.[1] as { channel: FakeChannel } | undefined)?.channel
  }
  try {
    await fn(getChannel)
  } finally {
    ;(window as unknown as { __TAURI__?: unknown }).__TAURI__ = prevTauri
  }
}

describe("MobileSignInClient (/sign-in/mobile)", () => {
  beforeEach(resetMobileSignInTestEnv)
  afterEach(cleanupMobileSignInTestEnv)

  it("fails closed with already-signed-in notice when viewer has an active session", async () => {
    const fetchMock = stubFetchSequence()
    mockSignedIn()
    setTokenHash(VALID_TOKEN)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileAlreadySignedIn))

    expect(screen.getByText("Already signed in")).toBeTruthy()
    expect(screen.getByRole("button", { name: "Go to Alook" }).getAttribute("href")).toBe("/c/me")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(window.location.hash).toBe("")
  })

  it("scrubs #t= token, renders app trampoline + stores, and completes browser handoff", async () => {
    const fetchMock = stubFetchSequence(
      scannedClaimRes("c"),
      jsonRes({ status: "waiting_approval", expiresAt: Date.now() + 60_000 }),
      jsonRes({ status: "authenticated", redirectPath: "/c/me" }),
    )
    setTokenHash(VALID_TOKEN)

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

    await advanceTimers()
    await flushUntil(() => fetchMock.mock.calls.length >= 2)
    expect(screen.getByText("Approve on desktop")).toBeTruthy()

    await advanceTimers()
    await flushUntil(() => fetchMock.mock.calls.length >= 3)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("shows Link expired notice when fragment token is missing or invalid", async () => {
    setTokenHash("short")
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
    stubFetchSequence(
      jsonRes({ error: "invalid_or_expired" }, 400),
      scannedClaimRes("c"),
      jsonRes({ status: "rejected" }),
    )

    setTokenHash(VALID_TOKEN)
    const view = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileTrampoline))
    fireEvent.click(screen.getByRole("button", { name: "Continue in browser" }))
    await flushUntil(() => screen.getByText("Link expired"))
    view.unmount()

    setTokenHash(VALID_TOKEN)
    const view2 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileTrampoline))
    fireEvent.click(screen.getByRole("button", { name: "Continue in browser" }))
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await advanceTimers()
    await flushUntil(() => screen.getByText("Sign-in cancelled"))
    view2.unmount()
  })

  it("auto-claims native mobile tokens and supersedes terminal on warm re-scan", async () => {
    mocks.isMobile.mockReturnValue(true)
    const coldToken = `qr_cold_${"c".repeat(34)}`
    const warmToken = `qr_warm_${"w".repeat(34)}`
    const fetchMock = stubFetchSequence(
      jsonRes({ error: "invalid_or_expired" }, 400),
      scannedClaimRes("w"),
      jsonRes({ status: "authenticated", redirectPath: "/c/me" }),
    )
    mocks.tauriInvoke
      .mockResolvedValueOnce(coldToken)
      .mockResolvedValueOnce(11)
      .mockResolvedValueOnce(warmToken)
      .mockResolvedValueOnce(undefined)

    await withFakeTauriChannel(async (getChannel) => {
      window.history.replaceState(null, "", "/sign-in/mobile")
      const view = render(<MobileSignInClient />)
      try {
        // Cold native mobile auto-claims immediately without rendering the browser trampoline.
        await flushUntil(() => screen.getByText("Link expired"))
        expect(screen.queryByTestId(publicTid.signInMobileTrampoline)).toBeNull()
        expect(screen.queryByRole("button", { name: "Open Alook" })).toBeNull()
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(coldToken)

        // Warm re-scan delivers a fresh token that immediately supersedes terminal and auto-claims.
        act(() => { getChannel()?.onmessage() })
        await flushUntil(() =>
          fetchMock.mock.calls.length >= 2 && vi.getTimerCount() > 0
            ? screen.getByText("Approve on desktop")
            : null,
        )
        expect(screen.queryByTestId(publicTid.signInMobileTrampoline)).toBeNull()
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(String(fetchMock.mock.calls[1]?.[1]?.body)).toContain(warmToken)

        await advanceTimers()
        await flushUntil(() => fetchMock.mock.calls.length >= 3)
        expect(fetchMock).toHaveBeenCalledTimes(3)
      } finally {
        view.unmount()
      }
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("mobile_handoff_unlisten", { registrationId: 11 })
    })
  })

  it("aborts mid-PKCE auto-claim on unmount without issuing fetch", async () => {
    mocks.isMobile.mockReturnValue(true)
    const coldToken = `qr_mid_pkce_${"p".repeat(32)}`
    const fetchMock = stubFetchSequence()
    mocks.tauriInvoke.mockResolvedValueOnce(coldToken)

    let resolveDigest!: (buf: ArrayBuffer) => void
    const digestSpy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(
      () => new Promise<ArrayBuffer>((resolve) => {
        resolveDigest = resolve
      }),
    )

    try {
      const view = render(<MobileSignInClient />)
      await flushUntil(() => digestSpy.mock.calls.length === 1)
      expect(fetchMock).not.toHaveBeenCalled()

      view.unmount()
      resolveDigest(new Uint8Array(32).buffer)

      await act(async () => {
        await Promise.resolve()
        await new Promise<void>((resolve) => setImmediate(resolve))
      })
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      digestSpy.mockRestore()
    }
  })

  it("aborts superseded in-flight claim and ignores late rejection or resolution", async () => {
    mocks.isMobile.mockReturnValue(true)
    const token1 = `qr_sup_1_${"a".repeat(34)}`
    const token2 = `qr_sup_2_${"b".repeat(34)}`
    const token3 = `qr_sup_3_${"c".repeat(34)}`

    let rejectFirst!: (err: unknown) => void
    let resolveSecond!: (res: Response) => void
    const signals: Array<AbortSignal | undefined> = []

    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockImplementationOnce((_input, init) => {
        signals.push(init?.signal ?? undefined)
        return new Promise<Response>((_resolve, reject) => {
          rejectFirst = reject
        })
      })
      .mockImplementationOnce((_input, init) => {
        signals.push(init?.signal ?? undefined)
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve
        })
      })
      .mockImplementationOnce((_input, init) => {
        signals.push(init?.signal ?? undefined)
        return Promise.resolve(scannedClaimRes("3"))
      })
      .mockResolvedValueOnce(jsonRes({ status: "authenticated", redirectPath: "/c/me" }))
    vi.stubGlobal("fetch", fetchMock)

    mocks.tauriInvoke
      .mockResolvedValueOnce(token1)
      .mockResolvedValueOnce(41)
      .mockResolvedValueOnce(token2)
      .mockResolvedValueOnce(token3)
      .mockResolvedValueOnce(undefined)

    await withFakeTauriChannel(async (getChannel) => {
      const view = render(<MobileSignInClient />)
      try {
        await flushUntil(() => fetchMock.mock.calls.length === 1)
        expect(signals[0]?.aborted).toBe(false)

        // Warm re-scan #1 supersedes claim #1 and aborts its AbortSignal.
        act(() => { getChannel()?.onmessage() })
        await flushUntil(() => fetchMock.mock.calls.length === 2)
        expect(signals[0]?.aborted).toBe(true)
        expect(signals[1]?.aborted).toBe(false)

        // Late AbortError rejection from claim #1 must not disturb claim #2.
        rejectFirst(new DOMException("The operation was aborted.", "AbortError"))
        await act(async () => {
          await Promise.resolve()
          await new Promise<void>((resolve) => setImmediate(resolve))
        })

        // Warm re-scan #2 supersedes claim #2 and transitions to waiting on claim #3.
        act(() => { getChannel()?.onmessage() })
        await flushUntil(() =>
          fetchMock.mock.calls.length >= 3 && vi.getTimerCount() > 0
            ? screen.getByText("Approve on desktop")
            : null,
        )
        expect(signals[1]?.aborted).toBe(true)
        expect(signals[2]?.aborted).toBe(false)

        // Late error resolution from claim #2 must not overwrite claim #3's waiting state.
        resolveSecond(jsonRes({ error: "invalid_or_expired" }, 400))
        await act(async () => {
          await Promise.resolve()
          await new Promise<void>((resolve) => setImmediate(resolve))
        })
        expect(screen.getByText("Approve on desktop")).toBeTruthy()
        expect(screen.queryByText("Link expired")).toBeNull()

        await advanceTimers()
        await flushUntil(() => fetchMock.mock.calls.length >= 4)
        expect(fetchMock).toHaveBeenCalledTimes(4)
      } finally {
        view.unmount()
      }
      expect(mocks.tauriInvoke).toHaveBeenCalledWith("mobile_handoff_unlisten", { registrationId: 41 })
    })
  })

  it("completes auto-claim under React StrictMode without deadlocking", async () => {
    mocks.isMobile.mockReturnValue(true)
    const coldToken = `qr_strict_${"s".repeat(34)}`
    const fetchMock = stubFetchSequence(
      scannedClaimRes("s"),
      jsonRes({ status: "authenticated", redirectPath: "/c/me" }),
    )

    const view = render(
      <StrictMode>
        <MobileSignInClient previewToken={coldToken} />
      </StrictMode>,
    )
    try {
      await flushUntil(() =>
        fetchMock.mock.calls.length >= 1 && vi.getTimerCount() > 0
          ? screen.getByText("Approve on desktop")
          : null,
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/auth/mobile-handoff/claim")
      expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toContain(coldToken)

      // Non-unmount re-render with the same token must not trigger a duplicate claim.
      view.rerender(
        <StrictMode>
          <MobileSignInClient previewToken={coldToken} />
        </StrictMode>,
      )
      await act(async () => {
        await Promise.resolve()
        await new Promise<void>((resolve) => setImmediate(resolve))
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)

      await advanceTimers()
      await flushUntil(() => fetchMock.mock.calls.length >= 2)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(String(fetchMock.mock.calls[1]?.[0])).toContain("/api/auth/mobile-handoff/exchange")
    } finally {
      view.unmount()
    }
  })

  it("fails closed on native mobile when viewer is already signed in without claiming", async () => {
    mocks.isMobile.mockReturnValue(true)
    const fetchMock = stubFetchSequence()
    mockSignedIn("human_native")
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
  beforeEach(resetMobileSignInTestEnv)
  afterEach(cleanupMobileSignInTestEnv)

  it("claims 6-digit code, waits for approval, completes sign-in, and handles errors", async () => {
    stubFetchSequence(
      jsonRes({ error: "invalid_or_expired" }, 400),
      jsonRes({ error: "rate_limited" }, 429),
      jsonRes({ error: "temporarily_unavailable" }, 503),
      scannedClaimRes("c"),
      jsonRes({ status: "rejected" }),
      scannedClaimRes("e"),
      jsonRes({ status: "expired" }),
      scannedClaimRes("f"),
      jsonRes({ error: "invalid_handoff" }, 400),
      scannedClaimRes("d"),
      jsonRes({ status: "authenticated", redirectPath: "/c/me" }),
    )

    const onAuthenticated = vi.fn()
    render(<SignInMobileCode onBack={vi.fn()} onAuthenticated={onAuthenticated} />)
    await flushUntil(() => screen.getByTestId("otp-stub"))
    expect(screen.getByText("Enter 6-digit code")).toBeTruthy()

    for (const [code, expectedErr] of [
      ["123456", "Invalid or expired code."],
      ["654321", "Too many attempts. Try again later."],
      ["555444", "Something went wrong. Try again."],
    ] as const) {
      act(() => { mocks.otpOnChange?.(code) })
      await flushUntil(() => screen.getByTestId("otp-stub").getAttribute("data-error") === expectedErr)
    }

    for (const [code, terminalText] of [
      ["999888", "Sign-in cancelled"],
      ["222333", "Code expired"],
      ["333444", "Something went wrong. Try again."],
    ] as const) {
      act(() => { mocks.otpOnChange?.(code) })
      await flushUntil(() => screen.getByText("Approve on desktop"))
      await advanceTimers()
      await flushUntil(() => screen.getByText(terminalText))
      fireEvent.click(screen.getByRole("button", { name: "Try again" }))
      await flushUntil(() => screen.getByTestId("otp-stub"))
    }

    act(() => { mocks.otpOnChange?.("777666") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    await advanceTimers()
    await flushUntil(() => onAuthenticated.mock.calls.length === 1)
    expect(onAuthenticated).toHaveBeenCalledWith("/c/me")
  })

  it("serializes /exchange polling so a slow >1.5s request never fires an overlapping poll", async () => {
    let resolveExchange!: (value: Response) => void
    const slowExchange = new Promise<Response>((resolve) => {
      resolveExchange = resolve
    })
    const fetchMock = stubFetchSequence(scannedClaimRes("g"))
    fetchMock.mockImplementationOnce(() => slowExchange)

    const onAuthenticated = vi.fn()
    render(<SignInMobileCode onBack={vi.fn()} onAuthenticated={onAuthenticated} />)
    await flushUntil(() => screen.getByTestId("otp-stub"))

    act(() => { mocks.otpOnChange?.("888999") })
    await flushUntil(() => screen.getByText("Approve on desktop"))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await advanceTimers()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Advance well past 2 more intervals while poll #1 is still pending — zero overlap allowed.
    await advanceTimers(4_500)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    resolveExchange(jsonRes({ status: "authenticated", redirectPath: "/c/me" }))
    await flushUntil(() => onAuthenticated.mock.calls.length === 1)
    expect(onAuthenticated).toHaveBeenCalledWith("/c/me")

    // After authentication completes, polling stops cleanly.
    await advanceTimers(3_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe("MobileSignInClient reverse QR sign-in (/sign-in/mobile#t=d_...)", () => {
  beforeEach(resetMobileSignInTestEnv)
  afterEach(cleanupMobileSignInTestEnv)

  it("renders unauthenticated Mobile Web reverse trampoline with Open Alook, Sign in, and store links", async () => {
    const fetchMock = stubFetchSequence()
    setTokenHash(REVERSE_TOKEN_1)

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
    const fetchMock = stubFetchSequence()
    mocks.tauriInvoke.mockResolvedValueOnce(REVERSE_TOKEN_1)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Sign in first"))

    expect(screen.getByRole("button", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("completes 1-tap same-city confirm and cancel flows when signed in", async () => {
    mockSignedIn()
    stubFetchSequence(
      reverseScanRes("s"),
      jsonRes({ status: "approved", expiresAt: Date.now() + 30_000 }),
      reverseScanRes("r", { clientType: "web", deviceHint: "Chrome (macOS)", locationHint: null }),
      jsonRes({ status: "rejected" }),
    )

    setTokenHash(REVERSE_TOKEN_1)
    const view1 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrConfirm))

    expect(screen.getByText("Alook Desktop (macOS) · San Francisco, US")).toBeTruthy()
    expect(screen.getByText("Only confirm if you scanned this code.")).toBeTruthy()
    fireEvent.click(screen.getByTestId(publicTid.signInMobileQrConfirm))
    await flushUntil(() => screen.getByText("Signed in"))
    expect(screen.getByRole("button", { name: "Done" }).getAttribute("href")).toBe("/c/me")
    view1.unmount()

    setTokenHash(REVERSE_TOKEN_2)
    const view2 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrCancel))
    expect(screen.getByText("Chrome (macOS)")).toBeTruthy()
    fireEvent.click(screen.getByTestId(publicTid.signInMobileQrCancel))
    await flushUntil(() => screen.getByText("Sign-in cancelled"))
    view2.unmount()
  })

  it("handles 2-digit 3-choice geo-mismatch, 1-strike kill, and Q2 state reset on warm re-scan", async () => {
    mocks.isMobile.mockReturnValue(true)
    mockSignedIn("human_native")
    const fetchMock = stubFetchSequence(
      reverseScanRes("a", {
        clientType: "web",
        deviceHint: "Chrome (macOS)",
        locationHint: "Tokyo, JP",
        requireNumberMatch: true,
        numberChoices: ["19", "47", "82"],
      }),
      jsonRes({ status: "failed", reason: "number_mismatch" }, 400),
      reverseScanRes("b", { requireNumberMatch: true, numberChoices: ["12", "47", "90"] }),
      jsonRes({ status: "approved", expiresAt: Date.now() + 30_000 }),
      jsonRes({ error: "invalid_or_expired" }, 400),
    )
    mocks.tauriInvoke
      .mockResolvedValueOnce(REVERSE_TOKEN_1)
      .mockResolvedValueOnce(21)
      .mockResolvedValueOnce(REVERSE_TOKEN_2)
      .mockResolvedValueOnce(REVERSE_TOKEN_3)
      .mockResolvedValueOnce(undefined)

    await withFakeTauriChannel(async (getChannel) => {
      const view = render(<MobileSignInClient />)
      await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrChoice("19")))
      expect(screen.getByText("Different location detected")).toBeTruthy()

      // Wrong choice kills the session immediately (1-strike).
      fireEvent.click(screen.getByTestId(publicTid.signInMobileQrChoice("19")))
      await flushUntil(() => screen.getByText("Sign-in blocked"))

      // Q2: warm re-scan delivers REVERSE_TOKEN_2 -> resets blocked state & scans cleanly.
      act(() => { getChannel()?.onmessage() })
      await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrChoice("47")))

      fireEvent.click(screen.getByTestId(publicTid.signInMobileQrChoice("47")))
      await flushUntil(() => screen.getByText("Signed in"))

      // Q2: second warm re-scan after approved resets approved state & handles expired token.
      act(() => { getChannel()?.onmessage() })
      await flushUntil(() => screen.getByText("Link expired"))

      // Zero forward /claim requests ever sent for reverse tokens.
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/mobile-handoff/claim"))).toBe(false)
      view.unmount()
    })
  })

  it("treats malformed d_ tokens as expired without hitting mobile-handoff claim", async () => {
    const fetchMock = stubFetchSequence()
    setTokenHash(`d_${"x".repeat(32)}`)

    render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Link expired"))
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("handles approval countdown expiry, decision 409 invalid_state, and scan/decision rate limits", async () => {
    mockSignedIn()
    stubFetchSequence(
      reverseScanRes("e", { expiresAt: Date.now() + 2_000 }),
      reverseScanRes("f"),
      jsonRes({ error: "invalid_state" }, 409),
      jsonRes({ error: "rate_limited" }, 429),
    )

    setTokenHash(REVERSE_TOKEN_1)
    const view1 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrConfirm))
    await advanceTimers(2_100)
    await flushUntil(() => screen.getByText("Link expired"))
    view1.unmount()

    setTokenHash(REVERSE_TOKEN_2)
    const view2 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByTestId(publicTid.signInMobileQrConfirm))
    fireEvent.click(screen.getByTestId(publicTid.signInMobileQrConfirm))
    await flushUntil(() => screen.getByText("Link expired"))
    view2.unmount()

    setTokenHash(REVERSE_TOKEN_3)
    const view3 = render(<MobileSignInClient />)
    await flushUntil(() => screen.getByText("Too many attempts. Try again later."))
    view3.unmount()
  })

  it("wires #fragment qrSecret cert piggyback on forward QR and handles strict-API 400 fallback", async () => {
    const qrSecret = "s".repeat(43)
    const fwdToken = "f".repeat(43)
    const deviceReq = {
      devicePubKey: "d".repeat(43),
      deviceKeyId: "k".repeat(22),
      deviceLabel: "Safari on iPhone",
      reqMac: "m".repeat(43),
    }
    const deviceCertBundle = {
      ownerRootPubKey: "r".repeat(43),
      minRevocationRev: 1,
      respMac: "n".repeat(43),
      cert: {
        v: 1 as const,
        ownerUserId: "human_1",
        deviceKeyId: deviceReq.deviceKeyId,
        devicePubKey: deviceReq.devicePubKey,
        deviceLabel: deviceReq.deviceLabel,
        allowedScopes: "all_delegatable" as const,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        enrolledAt: Date.now(),
        maxLifetimeExp: Date.now() + 120_000,
        issuerKeyId: "i".repeat(22),
        issuerSig: "s".repeat(86),
      },
    }

    // 1. Manual 6-digit code has NO #s= -> never calls prepareForwardQrClaimCert, never sends devicePubKey
    const codeFetch = stubFetchSequence(
      scannedClaimRes("c"),
      jsonRes({ status: "authenticated", redirectPath: "/c/me", userId: "human_1" }),
    )
    const codeView = render(<SignInMobileCode onBack={vi.fn()} onAuthenticated={vi.fn()} />)
    await flushUntil(() => Boolean(mocks.otpOnChange))
    act(() => { mocks.otpOnChange?.("123456") })
    await flushUntil(() => codeFetch.mock.calls.length >= 1)
    expect(mocks.prepareForwardQrClaimCert).not.toHaveBeenCalled()
    expect(JSON.parse(String(codeFetch.mock.calls[0]?.[1]?.body))).not.toHaveProperty("devicePubKey")
    codeView.unmount()

    // 2. Forward QR claim with #t=...&s=... attaches (devicePubKey, deviceLabel, reqMac) and persists before redirect
    mocks.isMobile.mockReturnValue(true)
    mocks.prepareForwardQrClaimCert.mockResolvedValueOnce(deviceReq)
    mocks.persistQrDeviceCertBundle.mockResolvedValueOnce(true)
    const fwdFetch = stubFetchSequence(
      scannedClaimRes("m"),
      jsonRes({ status: "authenticated", redirectPath: "/c/me", userId: "human_1", deviceCertBundle }),
    )
    const fwdView = render(<MobileSignInClient previewToken={`t=${fwdToken}&s=${qrSecret}`} />)
    await flushUntil(() => fwdFetch.mock.calls.length >= 1)
    expect(mocks.prepareForwardQrClaimCert).toHaveBeenCalledWith(fwdToken, qrSecret)
    expect(JSON.parse(String(fwdFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      qrToken: fwdToken,
      devicePubKey: deviceReq.devicePubKey,
      deviceLabel: deviceReq.deviceLabel,
      reqMac: deviceReq.reqMac,
    })
    await advanceTimers(1_500)
    await flushUntil(() => mocks.persistQrDeviceCertBundle.mock.calls.length === 1)
    expect(mocks.persistQrDeviceCertBundle).toHaveBeenCalledWith({
      bundle: deviceCertBundle,
      sessionUserId: "human_1",
      qrSecret,
      qrToken: fwdToken,
      deviceKeyId: deviceReq.deviceKeyId,
      devicePubKey: deviceReq.devicePubKey,
    })
    fwdView.unmount()

    // 2b. Rejected exchange discards pending device key cleanly
    mocks.prepareForwardQrClaimCert.mockResolvedValueOnce(deviceReq)
    const rejFetch = stubFetchSequence(scannedClaimRes("r"), jsonRes({ status: "rejected" }))
    const rejView = render(<MobileSignInClient previewToken={`t=${fwdToken}&s=${qrSecret}`} />)
    await flushUntil(() => rejFetch.mock.calls.length >= 1)
    await advanceTimers(1_500)
    await flushUntil(() => mocks.discardPendingQrDeviceKey.mock.calls.length >= 1)
    expect(mocks.discardPendingQrDeviceKey).toHaveBeenCalledWith(deviceReq.deviceKeyId)
    rejView.unmount()

    // 3. P1-3: Forward /claim 400 (older strict API) discards pending key and retries once without cert fields
    mocks.prepareForwardQrClaimCert.mockResolvedValueOnce(deviceReq)
    mocks.discardPendingQrDeviceKey.mockClear()
    mocks.persistQrDeviceCertBundle.mockClear()
    const claimFallbackFetch = stubFetchSequence(
      jsonRes({ error: "invalid_request" }, 400),
      scannedClaimRes("f"),
      jsonRes({ status: "authenticated", redirectPath: "/c/me", userId: "human_1" }),
    )
    const fallbackView = render(<MobileSignInClient previewToken={`t=${fwdToken}&s=${qrSecret}`} />)
    await flushUntil(() => claimFallbackFetch.mock.calls.length >= 2)
    expect(mocks.discardPendingQrDeviceKey).toHaveBeenCalledWith(deviceReq.deviceKeyId)
    expect(JSON.parse(String(claimFallbackFetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      qrToken: fwdToken,
      devicePubKey: deviceReq.devicePubKey,
      deviceLabel: deviceReq.deviceLabel,
      reqMac: deviceReq.reqMac,
    })
    const retryBody = JSON.parse(String(claimFallbackFetch.mock.calls[1]?.[1]?.body))
    expect(retryBody.qrToken).toBe(fwdToken)
    expect(retryBody).not.toHaveProperty("devicePubKey")
    expect(retryBody).not.toHaveProperty("deviceLabel")
    expect(retryBody).not.toHaveProperty("reqMac")
    await advanceTimers(1_500)
    await flushUntil(() => claimFallbackFetch.mock.calls.length >= 3)
    expect(mocks.persistQrDeviceCertBundle).not.toHaveBeenCalled()
    fallbackView.unmount()
    mocks.isMobile.mockReturnValue(false)
  })
})
