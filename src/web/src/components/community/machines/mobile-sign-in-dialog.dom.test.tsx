import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { MobileSignInDialog } from "./mobile-sign-in-dialog"

const mocks = vi.hoisted(() => ({
  copyTextToClipboard: vi.fn(),
}))

vi.mock("@/lib/clipboard", () => ({
  copyTextToClipboard: (...args: unknown[]) => mocks.copyTextToClipboard(...args),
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
})
