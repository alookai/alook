import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { MobileSignInDialog } from "./mobile-sign-in-dialog"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  isDesktop: vi.fn(() => false),
  copyTextToClipboard: vi.fn(),
  createPrimaryDesktopQrSecret: vi.fn<() => Promise<string | null>>(async () => null),
  approveWithQrDeviceCert: vi.fn<
    (input: { sendDecision: (bundle?: unknown) => Promise<unknown> }) => Promise<unknown>
  >(async ({ sendDecision }) => sendDecision(undefined)),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => mocks.isTauri(),
  isDesktop: () => mocks.isDesktop(),
}))

vi.mock("@/lib/clipboard", () => ({
  copyTextToClipboard: (...args: unknown[]) => mocks.copyTextToClipboard(...args),
}))

vi.mock("@/lib/owner-auth/qr-device-cert", () => ({
  isMobileHandoffQrCertEmitEnabled: () => process.env.NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF === "1",
  createPrimaryDesktopQrSecret: () => mocks.createPrimaryDesktopQrSecret(),
  approveWithQrDeviceCert: (input: { sendDecision: (bundle?: unknown) => Promise<unknown> }) =>
    mocks.approveWithQrDeviceCert(input),
  prepareForwardQrClaimCert: vi.fn(async () => null),
  persistQrDeviceCertBundle: vi.fn(async () => false),
  discardPendingQrDeviceKey: vi.fn(async () => {}),
}))

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

const SAMPLE_QR = `https://alook.ai/sign-in/mobile#t=${"a".repeat(43)}`
const FAKE_TIMERS = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const

async function flushUntil<T>(read: () => T): Promise<T> {
  for (let i = 0; i < 60; i += 1) {
    try {
      const value = read()
      if (value) return value
    } catch {
      // Wait for async fetch/React settlement without advancing fake timers.
    }
    await act(async () => {
      await new Promise<void>((resolve) => {
        setImmediate(resolve)
      })
    })
  }
  return read()
}

describe("MobileSignInDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] })
    vi.setSystemTime(1_790_000_000_000)
    mocks.copyTextToClipboard.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it("walks waiting -> copy link -> confirm -> approve -> success cleanly", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "s".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "482910",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "scanned",
          deviceHint: "iPhone",
          expiresAt: start + 60_000,
          confirmExpiresAt: start + 90_000,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "approved", expiresAt: start + 90_000 }))
    vi.stubGlobal("fetch", fetchMock)

    const onOpenChange = vi.fn()
    render(<MobileSignInDialog open onOpenChange={onOpenChange} />)

    await act(async () => {
      await Promise.resolve()
    })

    expect(screen.getByTestId(tid.machineMobileSignInQr)).toBeTruthy()
    expect(screen.getByTestId(tid.machineMobileSignInCode).textContent).toBe("482 910")
    expect(screen.getByText("Expires in 60s")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy link" }))
      await Promise.resolve()
    })
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith(SAMPLE_QR)
    expect(screen.getByText("Copied")).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(screen.getByText("Approve sign-in on iPhone?")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }))
      await Promise.resolve()
    })
    expect(screen.getByText("Signed in on mobile")).toBeTruthy()

    fireEvent.click(screen.getByRole("button", { name: "Done" }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("handles reject, countdown expiry, error rate limit, and New code retry", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(jsonRes({ error: "rate_limited" }, 429))
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "s".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "112233",
          expiresAt: start + 2_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "pending",
          expiresAt: start + 2_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "b".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "654321",
          expiresAt: start + 65_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "scanned",
          deviceHint: "Android phone",
          expiresAt: start + 65_000,
          confirmExpiresAt: start + 95_000,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "rejected" }))
    vi.stubGlobal("fetch", fetchMock)

    render(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByText("Couldn't create code")).toBeTruthy()
    expect(screen.getByText("Too many attempts. Try again later.")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New code" }))
      await Promise.resolve()
    })
    expect(screen.getByTestId(tid.machineMobileSignInCode).textContent).toBe("112 233")

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_100)
    })
    expect(screen.getByText("Code expired")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New code" }))
      await Promise.resolve()
    })
    expect(screen.getByTestId(tid.machineMobileSignInCode).textContent).toBe("654 321")

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(screen.getByText("Approve sign-in on Android phone?")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
      await Promise.resolve()
    })
    expect(screen.getByText("Sign-in cancelled")).toBeTruthy()
  })

  it("covers poll terminal statuses, decide errors, clipboard failure, and closed state", async () => {
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>()
    mocks.copyTextToClipboard.mockRejectedValueOnce(new Error("no clipboard"))
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "s".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "102030",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "expired", expiresAt: start }))
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "c".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "203040",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "rejected", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "d".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "304050",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "consumed", expiresAt: start + 60_000 }))
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "e".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "405060",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({ status: "scanned", deviceHint: "iPad", expiresAt: start + 60_000 }),
      )
      .mockResolvedValueOnce(jsonRes({ error: "invalid_state" }, 409))
      .mockRejectedValueOnce(new Error("offline"))
    vi.stubGlobal("fetch", fetchMock)

    const view = render(<MobileSignInDialog open={false} onOpenChange={vi.fn()} />)
    expect(screen.queryByTestId(tid.machineMobileSignInDialog)).toBeNull()

    view.rerender(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy link" }))
      await Promise.resolve()
    })
    expect(screen.getByText("Copy link")).toBeTruthy()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(screen.getByText("Code expired")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New code" }))
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(screen.getByText("Sign-in cancelled")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New code" }))
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(screen.getByText("Signed in on mobile")).toBeTruthy()

    view.rerender(
      <MobileSignInDialog
        open
        onOpenChange={vi.fn()}
        previewState={{ phase: "terminal", reason: "error", code: "temporarily_unavailable" }}
      />,
    )
    expect(screen.getByText("Something went wrong. Try again.")).toBeTruthy()

    view.unmount()
    const view2 = render(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(screen.getByText("Approve sign-in on iPad?")).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }))
      await Promise.resolve()
    })
    expect(screen.getByText("Code expired")).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New code" }))
      await Promise.resolve()
    })
    expect(screen.getByText("Couldn't create code")).toBeTruthy()
    view2.unmount()
  })

  it("serializes desktop /status polling so a slow >1.5s status call never overlaps", async () => {
    const start = Date.now()
    let resolveStatus!: (value: Response) => void
    const slowStatus = new Promise<Response>((resolve) => {
      resolveStatus = resolve
    })
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "z".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "555666",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockImplementationOnce(() => slowStatus)
    vi.stubGlobal("fetch", fetchMock)

    render(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(tid.machineMobileSignInCode))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_500)
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    resolveStatus(
      jsonRes({
        status: "scanned",
        deviceHint: "iPhone",
        expiresAt: start + 60_000,
        confirmExpiresAt: start + 90_000,
      }),
    )
    await flushUntil(() => screen.getByText("Approve sign-in on iPhone?"))
  })

  it("defaults to strict #t=<43> without &s= on Primary Desktop unless rollout flag is enabled", async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    const start = Date.now()
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonRes({
        sessionId: "d".repeat(22),
        qrUrl: SAMPLE_QR,
        code: "123456",
        expiresAt: start + 60_000,
        ttlMs: 60_000,
      }),
    )
    vi.stubGlobal("fetch", fetchMock)

    render(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(tid.machineMobileSignInCode))
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy link" }))
      await Promise.resolve()
    })
    expect(mocks.createPrimaryDesktopQrSecret).not.toHaveBeenCalled()
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith(SAMPLE_QR)
  })

  it("appends #s= qrSecret when enabled on Primary Desktop and delegates approve with cert", async () => {
    vi.stubEnv("NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF", "1")
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    const start = Date.now()
    const qrSecret = "s".repeat(43)
    const deviceCertRequest = {
      devicePubKey: "d".repeat(43),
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
        deviceKeyId: "k".repeat(22),
        devicePubKey: "d".repeat(43),
        deviceLabel: "Safari on iPhone",
        allowedScopes: "all_delegatable" as const,
        issuedAt: start,
        expiresAt: start + 60_000,
        enrolledAt: start,
        maxLifetimeExp: start + 120_000,
        issuerKeyId: "i".repeat(22),
        issuerSig: "s".repeat(86),
      },
    }
    mocks.createPrimaryDesktopQrSecret.mockResolvedValueOnce(qrSecret)
    mocks.approveWithQrDeviceCert.mockImplementationOnce(async ({ sendDecision }) => sendDecision(deviceCertBundle))
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "c".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "777888",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "scanned",
          deviceHint: "iPhone",
          expiresAt: start + 60_000,
          confirmExpiresAt: start + 90_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "scanned",
          deviceHint: "iPhone",
          deviceCertRequest,
          expiresAt: start + 60_000,
          confirmExpiresAt: start + 90_000,
        }),
      )
      .mockResolvedValueOnce(jsonRes({ status: "approved", expiresAt: start + 90_000 }))
    vi.stubGlobal("fetch", fetchMock)

    render(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(tid.machineMobileSignInCode))
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy link" }))
      await Promise.resolve()
    })
    expect(mocks.copyTextToClipboard).toHaveBeenCalledWith(`${SAMPLE_QR}&s=${qrSecret}`)

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("Approve sign-in on iPhone?"))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Approve" }))
      await Promise.resolve()
    })
    await flushUntil(() => screen.getByText("Signed in on mobile"))
    expect(mocks.approveWithQrDeviceCert).toHaveBeenCalledWith(
      expect.objectContaining({
        qrToken: "a".repeat(43),
        qrSecret,
        devicePubKey: deviceCertRequest.devicePubKey,
        deviceLabel: deviceCertRequest.deviceLabel,
        reqMac: deviceCertRequest.reqMac,
      }),
    )
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/mobile-handoff/decision",
      expect.objectContaining({
        body: JSON.stringify({
          sessionId: "c".repeat(22),
          action: "approve",
          deviceCertBundle,
        }),
      }),
    )
  })

  it("omits AbortSignal on cert-bearing /decision and guards close-then-reopen against stale UI clobber", async () => {
    vi.stubEnv("NEXT_PUBLIC_ALOOK_QR_CERT_HANDOFF", "1")
    mocks.isTauri.mockReturnValue(true)
    mocks.isDesktop.mockReturnValue(true)
    const start = Date.now()
    const qrSecret = "s".repeat(43)
    const deviceCertRequest = {
      devicePubKey: "d".repeat(43),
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
        deviceKeyId: "k".repeat(22),
        devicePubKey: "d".repeat(43),
        deviceLabel: "Safari on iPhone",
        allowedScopes: "all_delegatable" as const,
        issuedAt: start,
        expiresAt: start + 60_000,
        enrolledAt: start,
        maxLifetimeExp: start + 120_000,
        issuerKeyId: "i".repeat(22),
        issuerSig: "s".repeat(86),
      },
    }
    let committed = 0
    let discarded = 0
    let capturedIsAborted: (() => boolean) | undefined
    mocks.createPrimaryDesktopQrSecret
      .mockResolvedValueOnce(qrSecret)
      .mockResolvedValueOnce("q".repeat(43))
    mocks.approveWithQrDeviceCert.mockImplementationOnce(async (input) => {
      capturedIsAborted = (input as { isAborted?: () => boolean }).isAborted
      try {
        const res = (await input.sendDecision(deviceCertBundle)) as { ok: boolean; approved: boolean }
        if (res.ok && res.approved) committed += 1
        else discarded += 1
        return res
      } catch (err) {
        discarded += 1
        throw err
      }
    })

    let resolveDecision!: (res: Response) => void
    let decisionSignal: AbortSignal | null | undefined = null
    const fetchMock = vi.fn<typeof fetch>()
    fetchMock
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "a".repeat(22),
          qrUrl: SAMPLE_QR,
          code: "777888",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
      .mockResolvedValueOnce(
        jsonRes({
          status: "scanned",
          deviceHint: "iPhone",
          deviceCertRequest,
          expiresAt: start + 60_000,
          confirmExpiresAt: start + 90_000,
        }),
      )
      .mockImplementationOnce((_url, init) => {
        decisionSignal = init?.signal
        return new Promise<Response>((resolve, reject) => {
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"))
          if (init?.signal?.aborted) {
            onAbort()
            return
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true })
          resolveDecision = resolve
        })
      })
      .mockResolvedValueOnce(
        jsonRes({
          sessionId: "b".repeat(22),
          qrUrl: `https://alook.ai/sign-in/mobile#t=${"b".repeat(43)}`,
          code: "999000",
          expiresAt: start + 60_000,
          ttlMs: 60_000,
        }),
      )
    vi.stubGlobal("fetch", fetchMock)

    const view = render(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(tid.machineMobileSignInCode))
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500) })
    await flushUntil(() => screen.getByText("Approve sign-in on iPhone?"))

    fireEvent.click(screen.getByRole("button", { name: "Approve" }))
    await flushUntil(() => fetchMock.mock.calls.length === 3)
    expect(decisionSignal).toBeUndefined()

    // Close and immediately reopen while Session 1's /decision is still in-flight (P1-2):
    // Session 1's captured isAborted() must stay true even after Session 2 installs a fresh AbortController,
    // Session 1 still commits cleanly, and Session 2's live QR code (999 000) must NOT be clobbered!
    view.rerender(<MobileSignInDialog open={false} onOpenChange={vi.fn()} />)
    view.rerender(<MobileSignInDialog open onOpenChange={vi.fn()} />)
    await flushUntil(() => screen.getByTestId(tid.machineMobileSignInCode).textContent === "999 000")
    expect(capturedIsAborted?.()).toBe(true)

    resolveDecision(jsonRes({ status: "approved", expiresAt: start + 90_000 }))
    await flushUntil(() => committed === 1)
    await act(async () => {
      await Promise.resolve()
      await new Promise<void>((resolve) => { setImmediate(resolve) })
    })
    expect(discarded).toBe(0)
    expect(screen.getByTestId(tid.machineMobileSignInCode).textContent).toBe("999 000")
    expect(screen.queryByText("Signed in on mobile")).toBeNull()
    view.unmount()
  })
})
