import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import React from "react"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, fireEvent, render as renderDom, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { tid } from "@/lib/community/testids"
import { AccountDeletionFlow } from "./account-deletion-flow"
import * as schemaLifecycle from "@/lib/business-schema-lifecycle"
import { ApiError } from "@/lib/errors"

function currentResponse(body: unknown, init?: ResponseInit) {
  return Response.json(body, { ...init, headers: { ...init?.headers, [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } })
}
function currentError(message: string, status: number) {
  return currentResponse({ contractVersion: BUSINESS_SCHEMA_VERSION, error: { code: status >= 500 ? "temporarily_unavailable" : "invalid_input", message, retryable: status >= 500 } }, { status })
}

const authTransition = vi.hoisted(() => ({
  begin: vi.fn(),
  cancel: vi.fn(),
  reportFailure: vi.fn(),
}))

vi.mock("@/lib/api/client", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api/client")>("@/lib/api/client")
  authTransition.begin.mockImplementation(actual.beginAccountDeletionAuthTransition)
  authTransition.cancel.mockImplementation(actual.cancelAccountDeletionAuthTransition)
  authTransition.reportFailure.mockImplementation(actual.reportApiRequestFailure)
  return {
    ...actual,
    beginAccountDeletionAuthTransition: authTransition.begin,
    cancelAccountDeletionAuthTransition: authTransition.cancel,
    reportApiRequestFailure: authTransition.reportFailure,
  }
})
function render(element: React.ReactNode) {
  const client = new QueryClient()
  return renderDom(element, { wrapper: ({ children }: { children: React.ReactNode }) => <CommunityTestProvider client={client} userId="owner">{children}</CommunityTestProvider> })
}

describe("AccountDeletionFlow", () => {
  beforeEach(() => {
    vi.stubGlobal("location", { replace: vi.fn() })
    authTransition.begin.mockClear()
    authTransition.cancel.mockClear()
    authTransition.reportFailure.mockClear()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    document.elementFromPoint = vi.fn(() => null)
  })

  afterEach(async () => {
    await act(() => vi.runOnlyPendingTimersAsync())
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("does not send on open and never deletes when digit six is entered", async () => {
    const user = setupUser({ advanceTimers: (delay) => vi.advanceTimersByTime(delay) })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 60 }))
      .mockResolvedValueOnce(currentResponse({ ok: true }))
    vi.stubGlobal("fetch", fetchMock)
    const onDeleted = vi.fn().mockResolvedValue(undefined)
    render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={onDeleted} />)

    expect(fetchMock).not.toHaveBeenCalled()
    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    const input = await screen.findByTestId(tid.accountDeletionOtp)
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: "123456" } })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onDeleted).not.toHaveBeenCalled()
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(authTransition.begin).toHaveBeenCalledTimes(1)
    expect(authTransition.begin.mock.invocationCallOrder[0]).toBeLessThan(fetchMock.mock.invocationCallOrder[1]!)
    expect(authTransition.cancel).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/community/users/me/account-deletion",
      expect.objectContaining({ body: JSON.stringify({ otp: "123456" }), headers: { "Content-Type": "application/json", [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) } }),
    )
  })

  it.each([
    "same-version-header",
    "lower-version-header",
    "missing-header",
    "incomplete-body",
    "invalid-json",
  ] as const)("keeps a current %s code receipt as a local error without retiring the page", async kind => {
    const headers = new Headers()
    if (kind === "lower-version-header") headers.set(COMMUNITY_CONTRACT_HEADER, String(BUSINESS_SCHEMA_VERSION - 1))
    else if (kind !== "missing-header") headers.set(COMMUNITY_CONTRACT_HEADER, String(BUSINESS_SCHEMA_VERSION) + (kind === "same-version-header" ? ".0" : ""))
    vi.stubGlobal("fetch", vi.fn(async () => (
      kind === "invalid-json"
        ? new Response("{", { status: 200, headers })
        : Response.json(kind === "incomplete-body" ? {} : { ok: true, expires_in: 300, resend_after: 60 }, { headers })
    )))
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate")
    const onDeleted = vi.fn()
    try {
      render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={onDeleted} />)
      fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode))
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load this content. Try again."))
      expect(upgrade).not.toHaveBeenCalled()
      expect(onDeleted).not.toHaveBeenCalled()
      expect(screen.queryByTestId(tid.accountDeletionOtp)).not.toBeInTheDocument()
    } finally { upgrade.mockRestore() }
  })

  it("triggers schema update when account deletion response advertises a higher contract version", async () => {
    const headers = new Headers({ [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION + 1) })
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, expires_in: 300, resend_after: 60 }, { headers })))
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate").mockImplementation(
      (version = BUSINESS_SCHEMA_VERSION) => new schemaLifecycle.BusinessSchemaMismatch(version),
    )
    try {
      render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />)
      fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode))
      await waitFor(() => expect(upgrade).toHaveBeenCalledWith(BUSINESS_SCHEMA_VERSION + 1))
    } finally { upgrade.mockRestore() }
  })

  it("clears an invalid code, returns focus to the OTP, and preserves the resend cooldown after Back", async () => {
    const user = setupUser({ advanceTimers: (delay) => vi.advanceTimersByTime(delay) })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 60 }))
      .mockResolvedValueOnce(currentError("INVALID_OTP", 400))
    vi.stubGlobal("fetch", fetchMock)
    render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />)

    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    const input = await screen.findByTestId(tid.accountDeletionOtp)
    fireEvent.change(input, { target: { value: "000000" } })
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))

    await waitFor(() => {
      expect(input).toHaveValue("")
      expect(input).toHaveFocus()
    })
    expect(screen.getByRole("alert")).toHaveTextContent("That code is incorrect")

    await user.click(screen.getByRole("button", { name: "Back" }))
    expect(screen.getByRole("button", { name: "Send deletion code in 60s" })).toBeDisabled()
    expect(authTransition.begin).toHaveBeenCalledTimes(1)
    expect(authTransition.cancel).toHaveBeenCalledTimes(1)
  })

  it("restores normal auth navigation when the deletion request cannot complete", async () => {
    const user = setupUser({ advanceTimers: (delay) => vi.advanceTimersByTime(delay) })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 60 }))
      .mockRejectedValueOnce(new TypeError("offline"))
    vi.stubGlobal("fetch", fetchMock)
    render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />)

    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    const input = await screen.findByTestId(tid.accountDeletionOtp)
    fireEvent.change(input, { target: { value: "123456" } })
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("You're offline. Try again."))
    expect(authTransition.begin).toHaveBeenCalledTimes(1)
    expect(authTransition.cancel).toHaveBeenCalledTimes(1)
    expect(authTransition.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({ status: 0, kind: "network", isJson: false }),
      { method: "POST", path: "/api/community/users/me/account-deletion" },
    )
  })

  it("classifies non-JSON 403 WAF responses on code request and reports telemetry without showing Ref", async () => {
    const user = setupUser({ advanceTimers: (delay) => vi.advanceTimersByTime(delay) })
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(
      new Response("<html><body>Cloudflare Ray ID</body></html>", {
        status: 403,
        headers: { "Content-Type": "text/html", "CF-Ray": "9b1234567890abcd-SJC" },
      }),
    ))
    render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />)

    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Couldn't connect. Try another network.")
    expect(alert).not.toHaveTextContent("Ref:")
    expect(alert).not.toHaveClass("text-destructive")
    expect(authTransition.reportFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 403,
        kind: "network_blocked",
        isJson: false,
        traceId: "9b1234567890abcd-SJC",
      }),
      { method: "POST", path: "/api/community/users/me/account-deletion/code" },
    )
  })

  it("classifies 429 rate-limited JSON, plain JSON errors, malformed JSON 502, and ApiError catches", async () => {
    const user = setupUser({ advanceTimers: (delay) => vi.advanceTimersByTime(delay) })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Please wait a moment." }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "15", "X-Request-ID": "req_429_del" },
        }),
      )
      .mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 0 }))
      .mockResolvedValueOnce(
        new Response("{not-json", { status: 502, headers: { "Content-Type": "application/json" } }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Deletion temporarily locked" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(new ApiError("Request timed out.", 0, undefined, undefined, {
        kind: "timeout", code: "timeout", retryable: true, isJson: false,
      }))
    vi.stubGlobal("fetch", fetchMock)
    render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />)

    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many requests. Try again when the timer ends.",
    )
    expect(authTransition.reportFailure).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 429, kind: "rate_limited", isJson: true, traceId: "req_429_del" }),
      { method: "POST", path: "/api/community/users/me/account-deletion/code" },
    )

    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    const input = await screen.findByTestId(tid.accountDeletionOtp)

    fireEvent.change(input, { target: { value: "123456" } })
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))
    expect(await screen.findByRole("alert")).toHaveTextContent("Something went wrong.")

    fireEvent.change(input, { target: { value: "123456" } })
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))
    expect(await screen.findByRole("alert")).toHaveTextContent("You don't have permission.")

    fireEvent.change(input, { target: { value: "123456" } })
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))
    expect(await screen.findByRole("alert")).toHaveTextContent("Request timed out.")
  })

  it("propagates schema mismatch on error responses carrying a higher contract header", async () => {
    const headers = new Headers({
      "Content-Type": "application/json",
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION + 1),
    })
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400, headers })))
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate").mockImplementation(
      (version = BUSINESS_SCHEMA_VERSION) => new schemaLifecycle.BusinessSchemaMismatch(version),
    )
    try {
      render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />)
      fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode))
      await waitFor(() => expect(upgrade).toHaveBeenCalledWith(BUSINESS_SCHEMA_VERSION + 1))
    } finally { upgrade.mockRestore() }
  })

  it.each([200, 202])("preserves the accepted deletion status %s when local cleanup rejects", async (status) => {
    const user = setupUser({ advanceTimers: (delay) => vi.advanceTimersByTime(delay) })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 60 }))
      .mockResolvedValueOnce(currentResponse({ ok: true }, { status }))
    vi.stubGlobal("fetch", fetchMock)
    const replace = vi.fn()
    vi.stubGlobal("location", { replace })
    render(<AccountDeletionFlow
      email="owner@example.com"
      onCancel={vi.fn()}
      onDeleted={vi.fn().mockRejectedValue(new Error("cleanup"))}
    />)

    await user.click(screen.getByTestId(tid.accountDeletionSendCode))
    const input = await screen.findByTestId(tid.accountDeletionOtp)
    fireEvent.change(input, { target: { value: "123456" } })
    await user.click(screen.getByTestId(tid.accountDeletionSubmit))

    await waitFor(() => expect(replace).toHaveBeenCalledWith(status === 202 ? "/sign-in?account_deleted=pending" : "/sign-in?account_deleted=1"))
    expect(authTransition.cancel).not.toHaveBeenCalled()
  })
})

describe("retired deletion UI commands", () => {
  beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); document.elementFromPoint = vi.fn(() => null) })
  afterEach(() => vi.unstubAllGlobals())
  it("held code result after view retirement cannot advance or navigate", async () => {
    let complete!: (response: Response) => void; let signal!: AbortSignal
    vi.stubGlobal("fetch", vi.fn((_path, options) => { signal = options.signal; return new Promise<Response>((resolve) => { complete = resolve }) }))
    const onDeleted = vi.fn(); const mounted = render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={onDeleted} />)
    fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode)); await waitFor(() => expect(complete).toBeTypeOf("function")); mounted.rerender(<output>Current screen</output>)
    await act(async () => complete(currentResponse({}, { status: 401 }))); expect(signal.aborted).toBe(true); expect(onDeleted).not.toHaveBeenCalled(); expect(screen.queryByTestId(tid.accountDeletionOtp)).not.toBeInTheDocument()
  })
  it("held failed delete after view retirement cannot publish its old error or invoke completion", async () => {
    let complete!: (response: Response) => void; let signal!: AbortSignal
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 0 })).mockImplementationOnce((_path, options) => { signal = options.signal; return new Promise<Response>((resolve) => { complete = resolve }) }))
    const onDeleted = vi.fn(); const mounted = render(<AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={onDeleted} />)
    fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode)); const input = await screen.findByTestId(tid.accountDeletionOtp); fireEvent.change(input, { target: { value: "123456" } }); fireEvent.click(screen.getByTestId(tid.accountDeletionSubmit))
    await waitFor(() => expect(complete).toBeTypeOf("function")); mounted.rerender(<output>Current screen</output>)
    await act(async () => complete(currentError("ACCOUNT_DELETION_FAILED", 500))); expect(signal.aborted).toBe(true); expect(onDeleted).not.toHaveBeenCalled(); expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("localizes every known server error code on send-code and submit across locales", async () => {
    try {
      for (const locale of ["en", "zh-CN"] as const) {
        setLocale(locale, { reload: false })

        for (const [code, status, expected] of [
          ["code_send_failed", 503, m.community_settings_account_delete_err_send_failed()],
          ["rate_limited", 429, m.community_settings_account_delete_err_rate_limited()],
        ] as const) {
          vi.stubGlobal(
            "fetch",
            vi.fn(async () => currentResponse({ error: "Deletion error", code }, { status })),
          )
          const mounted = render(
            <AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />,
          )
          fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode))
          expect(await screen.findByRole("alert")).toHaveTextContent(expected)
          mounted.unmount()
        }

        for (const [code, status, expected] of [
          ["invalid_otp", 400, m.community_settings_account_delete_err_invalid_otp()],
          ["otp_expired", 400, m.community_settings_account_delete_err_otp_expired()],
          ["too_many_attempts", 403, m.community_settings_account_delete_err_too_many_attempts()],
          ["account_deletion_failed", 503, m.community_settings_account_delete_err_submit_failed()],
        ] as const) {
          vi.stubGlobal(
            "fetch",
            vi.fn()
              .mockResolvedValueOnce(currentResponse({ ok: true, expires_in: 300, resend_after: 0 }))
              .mockResolvedValueOnce(currentResponse({ error: "Deletion error", code }, { status })),
          )
          const mounted = render(
            <AccountDeletionFlow email="owner@example.com" onCancel={vi.fn()} onDeleted={vi.fn()} />,
          )
          fireEvent.click(screen.getByTestId(tid.accountDeletionSendCode))
          const input = await screen.findByTestId(tid.accountDeletionOtp)
          fireEvent.change(input, { target: { value: "123456" } })
          fireEvent.click(screen.getByTestId(tid.accountDeletionSubmit))
          expect(await screen.findByRole("alert")).toHaveTextContent(expected)
          mounted.unmount()
        }
      }
    } finally {
      setLocale("en", { reload: false })
    }
  })
})
