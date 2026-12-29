import React from "react"
import { onlineManager, QueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import {
  BUG_REPORT_POLL_INTERVAL_MS,
  bugReportErrorMessage,
  createActionFromApiError,
  initialBugReportState,
  projectOwnerBugReport,
  startBugReportAttempt,
  useBotBugReport,
} from "./use-bot-bug-report"

const apiFetchMock = vi.fn()

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

type BugReportHookResult = ReturnType<typeof useBotBugReport>

function renderBugReportHook(initialOpen = true) {
  const result: { current: BugReportHookResult } = { current: null as never }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })

  function Probe({ open }: { open: boolean }) {
    result.current = useBotBugReport({ agentId: "bot_1", open })
    return null
  }

  let renderer!: ReturnType<typeof render>
  act(() => {
    renderer = render(
      React.createElement(
        CommunityTestProvider,
        { client: queryClient },
        React.createElement(Probe, { open: initialOpen }),
      ),
    )
  })

  return {
    queryClient,
    renderer,
    result,
    setOpen(open: boolean) {
      act(() => {
        renderer.rerender(
          React.createElement(
            CommunityTestProvider,
            { client: queryClient },
            React.createElement(Probe, { open }),
          ),
        )
      })
    },
  }
}

async function flushMicrotasks() {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1)
    else await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function pendingReport(nowMs = Date.now()) {
  return {
    reportId: "dbr_pending",
    status: "pending",
    deadlineAt: nowMs + 600_000,
    completedAt: null,
    failureCode: null,
    objectExpired: false,
  }
}

beforeEach(() => {
  onlineManager.setOnline(true)
  apiFetchMock.mockReset()
  vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue(
    "00000000-0000-4000-8000-000000000001",
  )
})

afterEach(() => {
  onlineManager.setOnline(true)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("bug-report frontend adapter", () => {
  it("projects only owner-visible status fields and drops storage and machine metadata", () => {
    const projected = projectOwnerBugReport({
      reportId: "dbr_test123",
      status: "uploaded",
      deadlineAt: 2_000,
      completedAt: 1_500,
      failureCode: null,
      objectExpired: false,
      machineId: "cm_private",
      objectKey: "reports/dbr_test123.ndjson.gz",
      objectExpiresAt: 3_000,
      expiresAt: 3_000,
      url: "https://example.invalid/report",
      downloadUrl: "https://example.invalid/download",
      sha256: "a".repeat(64),
      checksum: "secret-metadata",
    })

    expect(projected).toEqual({
      reportId: "dbr_test123",
      status: "uploaded",
      deadlineAt: 2_000,
      completedAt: 1_500,
      failureCode: null,
      objectExpired: false,
    })
    expect(JSON.stringify(projected)).not.toMatch(/machine|objectKey|url|sha|checksum/i)
  })

  it.each([
    ["offline", "Make sure this machine is online in Machines, then try again."],
    ["timeout", "Collection timed out. Try again."],
    ["upload_conflict", "The report could not be uploaded safely. Try again."],
    ["invalid_upload", "The report upload was rejected. Try again."],
    ["diagnostics_unavailable", "Diagnostics are unavailable right now. Try again."],
    ["collector_busy", "Another report is being collected. Try again shortly."],
    ["bot_not_bound", "This bot is no longer available on that machine."],
    ["collection_failed", "Diagnostics could not be collected. Try again."],
    ["local_artifact_invalid", "Couldn't package the error logs. Try again."],
    ["bundle_too_large", "The error logs were too large to send."],
    ["upload_failed", "The report upload failed. Try again."],
    ["internal_error", "The report could not be completed. Try again."],
  ])("maps %s to fixed safe copy", (code, expected) => {
    expect(bugReportErrorMessage(code)).toBe(expected)
  })

  it("uses one fixed generic message for unknown codes instead of reflecting arbitrary detail", () => {
    expect(bugReportErrorMessage("Bearer secret /Users/private")).toBe(
      "The report could not be completed. Try again.",
    )
  })
})

describe("bug-report client state", () => {
  it("generates one UUID per logical attempt and ignores double confirmation", () => {
    const randomUUID = vi
      .fn()
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000002")

    const first = startBugReportAttempt(initialBugReportState, randomUUID)
    const doubleConfirm = startBugReportAttempt(first, randomUUID)
    expect(randomUUID).toHaveBeenCalledTimes(1)
    expect(doubleConfirm).toEqual(first)
  })

  it("maps non-ApiError create failures to unknown internal_error", () => {
    expect(createActionFromApiError(new TypeError("connection dropped"))).toEqual({
      type: "create_error",
    })
  })

  it("never projects client request codes onto OwnerBugReport.failureCode", () => {
    for (const code of ["rate_limited", "target_unavailable", "nonce_conflict", "network_error"]) {
      expect(projectOwnerBugReport({
        reportId: "dbr_clientcode123",
        status: "failed",
        deadlineAt: 5_000,
        completedAt: 1_000,
        failureCode: code,
        objectExpired: false,
      })).toBeNull()
    }
  })

  it("creates a fresh UUID only for an explicit new attempt after confirmed terminal", () => {
    const failed = {
      ...initialBugReportState,
      phase: "failed" as const,
      terminal: true,
      clientNonce: "nonce-old",
      reportId: "dbr_old",
      errorCode: "offline" as const,
    }
    const randomUUID = vi.fn(() => "nonce-new")
    const next = startBugReportAttempt(failed, randomUUID)
    expect(randomUUID).toHaveBeenCalledTimes(1)
    expect(next).toMatchObject({
      phase: "submitting",
      terminal: false,
      clientNonce: "nonce-new",
      reportId: null,
    })
  })
})

describe("useBotBugReport", () => {
  it("turns two synchronous confirms into one POST with one nonce", async () => {
    let resolveCreate!: (value: unknown) => void
    apiFetchMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveCreate = resolve
      }),
    )

    const { renderer, result } = renderBugReportHook()
    act(() => {
      void result.current.confirm()
      void result.current.confirm()
    })

    await flushMicrotasks()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(globalThis.crypto.randomUUID).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/bots/bot_1/diagnostics",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          clientNonce: "00000000-0000-4000-8000-000000000001",
        }),
      }),
    )

    resolveCreate({ report: { ...pendingReport(), status: "uploaded", completedAt: 2_000 } })
    await flushMicrotasks()
    renderer.unmount()
  })

  it("starts fresh after a completed report is closed and reopened", async () => {
    apiFetchMock.mockResolvedValueOnce({
      delivery: "accepted",
      report: { ...pendingReport(), status: "uploaded", completedAt: 2_000 },
    })

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    expect(hook.result.current.state).toMatchObject({
      phase: "uploaded",
      terminal: true,
      reportId: "dbr_pending",
    })

    hook.setOpen(false)
    expect(hook.result.current.state).toEqual(initialBugReportState)

    hook.setOpen(true)
    expect(hook.result.current.state).toEqual(initialBugReportState)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    hook.renderer.unmount()
  })

  it.each([
    [
      "uploaded",
      {
        delivery: "accepted",
        report: { ...pendingReport(), status: "uploaded" as const, completedAt: 2_000 },
      },
      { phase: "uploaded", reportId: "dbr_pending" },
    ],
    [
      "failed",
      {
        delivery: "accepted",
        report: {
          ...pendingReport(),
          status: "failed" as const,
          failureCode: "collection_failed" as const,
          completedAt: 2_000,
        },
      },
      { phase: "failed", reportId: "dbr_pending", errorCode: "collection_failed" },
    ],
  ] as const)("resets when create resolves %s after the dialog already closed", async (_label, envelope, expected) => {
    let resolveCreate!: (value: unknown) => void
    apiFetchMock
      .mockImplementationOnce(
        () => new Promise((resolve) => {
          resolveCreate = resolve
        }),
      )
      .mockResolvedValueOnce(envelope)

    const hook = renderBugReportHook()
    await act(async () => {
      void hook.result.current.confirm()
    })
    expect(hook.result.current.state.phase).toBe("submitting")

    hook.setOpen(false)
    expect(hook.result.current.state.phase).toBe("submitting")

    await act(async () => {
      resolveCreate(envelope)
      await Promise.resolve()
      await Promise.resolve()
    })
    await flushMicrotasks()
    await vi.waitFor(() => expect(hook.result.current.state).toEqual(initialBugReportState))

    hook.setOpen(true)
    expect(hook.result.current.state).toEqual(initialBugReportState)
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    expect(hook.result.current.state).toMatchObject(expected)
    expect(apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "POST",
    )).toHaveLength(2)
    hook.renderer.unmount()
  })

  it("keeps the same collecting report across close/reopen and resumes GET without a new POST", async () => {
    apiFetchMock
      .mockResolvedValueOnce({ delivery: "accepted", report: pendingReport() })
      .mockResolvedValue({ report: pendingReport() })

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()
    expect(hook.result.current.state).toMatchObject({
      phase: "collecting",
      reportId: "dbr_pending",
      clientNonce: "00000000-0000-4000-8000-000000000001",
      terminal: false,
    })
    const postsBeforeClose = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "POST",
    ).length
    expect(postsBeforeClose).toBe(1)
    const getsBeforeClose = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    ).length
    expect(getsBeforeClose).toBeGreaterThanOrEqual(1)

    hook.setOpen(false)
    expect(hook.result.current.state).toMatchObject({
      phase: "collecting",
      reportId: "dbr_pending",
      clientNonce: "00000000-0000-4000-8000-000000000001",
    })
    const getsWhileClosed = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    ).length

    hook.setOpen(true)
    await flushMicrotasks()
    await vi.waitFor(() => {
      const getsAfterReopen = apiFetchMock.mock.calls.filter(([, init]) =>
        (init as RequestInit | undefined)?.method === "GET",
      ).length
      expect(getsAfterReopen).toBeGreaterThan(getsWhileClosed)
    })

    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()

    const postsAfterReopen = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "POST",
    )
    expect(postsAfterReopen).toHaveLength(1)
    expect(globalThis.crypto.randomUUID).toHaveBeenCalledTimes(1)
    expect(hook.result.current.state).toMatchObject({
      phase: "collecting",
      reportId: "dbr_pending",
      clientNonce: "00000000-0000-4000-8000-000000000001",
    })
    hook.renderer.unmount()
  })

  it.each([
    [0, "network_error", false],
    [404, "target_unavailable", false],
    [409, "nonce_conflict", true],
    [429, "rate_limited", true],
  ] as const)("keeps create HTTP %s as %s instead of wiping to internal_error", async (status, code, terminal) => {
    apiFetchMock.mockRejectedValueOnce(new ApiError("server detail must not leak", status))

    const { renderer, result } = renderBugReportHook()
    await act(async () => {
      await result.current.confirm()
    })
    await flushMicrotasks()
    expect(result.current.state).toMatchObject({
      phase: "failed",
      terminal,
      errorCode: code,
    })
    expect(bugReportErrorMessage(result.current.state.errorCode)).not.toBe(
      bugReportErrorMessage("internal_error"),
    )
    renderer.unmount()
  })

  it("retries an ambiguous POST with the same nonce, then polls the adopted pending id", async () => {
    apiFetchMock
      .mockRejectedValueOnce(new TypeError("connection dropped"))
      .mockResolvedValueOnce({ report: pendingReport(), delivery: "unknown" })
      .mockResolvedValueOnce({ report: pendingReport() })

    const { renderer, result } = renderBugReportHook()
    await act(async () => {
      await result.current.confirm()
    })
    await flushMicrotasks()
    expect(result.current.state).toMatchObject({ phase: "failed", terminal: false })

    await act(async () => {
      await result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()

    const postCalls = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "POST",
    )
    expect(postCalls).toHaveLength(2)
    expect(postCalls.map(([, init]) => ({ method: init.method, body: init.body, headers: init.headers, authenticationAccount: init.authenticationAccount }))).toEqual([
      expect.objectContaining({ method: "POST", body: postCalls[0]?.[1].body, authenticationAccount: "viewer" }),
      expect.objectContaining({ method: "POST", body: postCalls[0]?.[1].body, authenticationAccount: "viewer" }),
    ])
    expect(globalThis.crypto.randomUUID).toHaveBeenCalledTimes(1)
    expect(result.current.state).toMatchObject({
      phase: "collecting",
      reportId: "dbr_pending",
      clientNonce: "00000000-0000-4000-8000-000000000001",
    })
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/diagnostics/dbr_pending",
      expect.objectContaining({ method: "GET", signal: expect.any(AbortSignal) }),
    )

    act(() => {
      void result.current.confirm()
    })
    expect(apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "POST",
    )).toHaveLength(2)
    renderer.unmount()
  })

  it("aborts the exact in-flight status query and stops polling when the dialog closes", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let statusSignal: AbortSignal | undefined
    apiFetchMock
      .mockResolvedValueOnce({ report: pendingReport(), delivery: "accepted" })
      .mockImplementationOnce((_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
        statusSignal = init.signal as AbortSignal
        statusSignal.addEventListener("abort", () => reject(new Error("aborted")))
      }))

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await vi.waitFor(() => expect(statusSignal).toBeDefined())

    hook.setOpen(false)
    expect(statusSignal?.aborted).toBe(true)
    const getCount = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    ).length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    )).toHaveLength(getCount)
    hook.renderer.unmount()
  })

  it("aborts the exact in-flight status query on unmount", async () => {
    let statusSignal: AbortSignal | undefined
    apiFetchMock
      .mockResolvedValueOnce({ report: pendingReport(), delivery: "accepted" })
      .mockImplementationOnce((_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
        statusSignal = init.signal as AbortSignal
        statusSignal.addEventListener("abort", () => reject(new Error("aborted")))
      }))

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await vi.waitFor(() => expect(statusSignal).toBeDefined())

    act(() => hook.renderer.unmount())
    expect(statusSignal?.aborted).toBe(true)
  })

  it("refetches only while the adopted report remains collecting", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    apiFetchMock
      .mockResolvedValueOnce({ report: pendingReport(), delivery: "accepted" })
      .mockResolvedValue({ report: pendingReport() })

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()
    expect(apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    )).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(BUG_REPORT_POLL_INTERVAL_MS)
    })
    expect(apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    )).toHaveLength(2)
    hook.renderer.unmount()
  })

  it.each([
    ["uploaded", null, "uploaded"],
    ["failed", "timeout", "timeout"],
  ] as const)("retains a terminal %s creation receipt without GET on reconnect", async (status, failureCode, phase) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const report = { ...pendingReport(), status, failureCode, completedAt: 1_000 }
    apiFetchMock.mockResolvedValueOnce({ report, delivery: "accepted" })
    const hook = renderBugReportHook()
    await act(async () => { await hook.result.current.confirm() })
    await flushMicrotasks()
    expect(hook.result.current.state.phase).toBe(phase)
    expect(hook.queryClient.getQueryData(communityKeys.bugReport(report.reportId))).toEqual(report)
    await act(async () => {
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(apiFetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "GET")).toHaveLength(0)
    expect(hook.result.current.state.phase).toBe(phase)
    expect(hook.queryClient.getQueryData(communityKeys.bugReport(report.reportId))).toEqual(report)
    hook.renderer.unmount()
  })

  it.each([
    ["uploaded", null, "uploaded"],
    ["failed", "timeout", "timeout"],
  ] as const)("does not poll again after %s becomes terminal", async (status, failureCode, phase) => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    apiFetchMock
      .mockResolvedValueOnce({ report: pendingReport(), delivery: "accepted" })
      .mockResolvedValueOnce({
        report: {
          ...pendingReport(),
          status,
          failureCode,
          completedAt: 2_000,
        },
      })

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()
    expect(hook.result.current.state.phase).toBe(phase)

    const getCount = apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    ).length
    await act(async () => {
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(apiFetchMock.mock.calls.filter(([, init]) =>
      (init as RequestInit | undefined)?.method === "GET",
    )).toHaveLength(getCount)
    hook.renderer.unmount()
  })

  it("fails closed on malformed owner payload without reflecting unknown fields", async () => {
    apiFetchMock.mockResolvedValueOnce({
      report: {
        reportId: "dbr_hostile",
        status: "provider-secret-status",
        deadlineAt: 60_000,
        completedAt: null,
        failureCode: "Bearer secret /Users/private",
        detail: "raw provider detail must not render",
        objectExpired: false,
      },
    })

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()

    expect(hook.result.current.state).toMatchObject({
      phase: "failed",
      terminal: true,
      errorCode: "internal_error",
    })
    expect(bugReportErrorMessage(hook.result.current.state.errorCode)).toBe(
      "The report could not be completed. Try again.",
    )
    expect(JSON.stringify(hook.result.current.state)).not.toMatch(
      /provider-secret-status|Bearer secret|Users\/private|raw provider detail/,
    )
    hook.renderer.unmount()
  })

  it("fires deadline expiration even after unrelated mid-session accessEpoch updates", async () => {
    vi.useFakeTimers()
    const now = Date.now()
    const report = {
      ...pendingReport(now),
      deadlineAt: now + 5_000,
    }
    apiFetchMock.mockResolvedValue({ report })

    const hook = renderBugReportHook()
    await act(async () => {
      await hook.result.current.confirm()
    })
    await flushMicrotasks()
    await flushMicrotasks()
    expect(hook.result.current.state.phase).toBe("collecting")

    const registry = getCommunityDbRegistry(hook.queryClient)!
    act(() => {
      registry.runtime.ws.actions.revokeServerAccess("unrelated_server")
      registry.runtime.ws.actions.beginChannelMembershipChange("s1", "unrelated_ch")
    })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_500)
    })
    expect(hook.result.current.state).toMatchObject({
      phase: "timeout",
      terminal: true,
      errorCode: "timeout",
    })
    hook.renderer.unmount()
  })
})
