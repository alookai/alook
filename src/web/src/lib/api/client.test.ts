import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "@/lib/session-account"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { ApiError, CommunityResourceError, isApiErrorCode, UnauthorizedError, type ApiErrorKind } from "@/lib/errors"
import { OwnerEgressDeniedError } from "@/lib/owner-auth/sign-context"
import { BusinessSchemaMismatch } from "@/lib/business-schema-lifecycle"

const toastErrorMock = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}))

import {
  formatApiError,
  getErrorMessage,
  toastApiError,
  type FormattedApiError,
} from "./client"
import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONTRACT_VERSION,
} from "@alook/shared/community-contract"

function makeLaggingResponse(status = 200, body: unknown = { ok: true }, extraHeaders?: Record<string, string>) {
  return Response.json(body, {
    status,
    headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION - 1), ...extraHeaders },
  })
}

function makeApiErr(
  status: number,
  kind: ApiErrorKind,
  code: string,
  opts: { message?: string; retryable?: boolean; isJson?: boolean; endpoint?: string; traceId?: string } = {},
) {
  return new ApiError(
    opts.message ?? "Error",
    status,
    undefined,
    opts.endpoint,
    {
      kind,
      code,
      retryable: opts.retryable ?? (status === 0 || status === 429 || status >= 500),
      isJson: opts.isJson ?? (status >= 400 && status < 500),
      ...(opts.traceId ? { traceId: opts.traceId } : {}),
    },
  )
}

describe("getErrorMessage & formatApiError", () => {
  it("uses caller localized fallback for uncoded 4xx ApiError instead of leaking raw server English", () => {
    const err = new ApiError("File too large", 413)
    expect(getErrorMessage(err, "Upload failed")).toBe("Upload failed")
  })

  it("maps domainCode via FeatureErrorMap before core keys and fallback", () => {
    const err = new ApiError("raw", 413, undefined, "/api/community/upload", {
      domainCode: "file_too_large",
      params: { maxMb: 25 },
    })
    expect(
      getErrorMessage(err, "Upload failed", {
        file_too_large: (params) => `Max ${String(params?.maxMb ?? 0)} MB`,
      }),
    ).toBe("Max 25 MB")
  })

  it("returns localized core server message for 500 ApiError even when raw message is empty", () => {
    const err = new ApiError("", 500)
    expect(getErrorMessage(err, "Custom fallback")).toBe("Something went wrong.")
  })

  it("hides arbitrary internal Error messages behind the safe fallback", () => {
    expect(getErrorMessage(new Error("TypeError: cannot read x"), "Failed to save")).toBe("Failed to save")
    expect(getErrorMessage(new Error(""), "Failed to save")).toBe("Failed to save")
  })

  it("preserves localized messages from CommunityResourceError and BusinessSchemaMismatch", () => {
    const resErr = new CommunityResourceError(new Error("raw"))
    expect(getErrorMessage(resErr, "Fallback")).toBe("Couldn't load this content. Try again.")
    const mismatch = new BusinessSchemaMismatch(99)
    expect(getErrorMessage(mismatch, "Fallback")).toBe("This page needs an update")
  })

  it("preserves traceId metadata on formatted errors without exposing UI Ref strings", () => {
    const blocked = new ApiError(
      "Couldn't connect. Try another network.",
      403,
      undefined,
      "/api/community/machines/pair",
      {
        kind: "network_blocked",
        code: "network_blocked",
        retryable: true,
        isJson: false,
        traceId: "8f123-SJC",
      },
    )
    const formattedBlocked: FormattedApiError = formatApiError(blocked, "Fallback")
    const kind: ApiErrorKind = formattedBlocked.kind
    expect(kind).toBe("network_blocked")
    expect(formattedBlocked).toEqual({
      message: "Couldn't connect. Try another network.",
      retryable: true,
      kind: "network_blocked",
      code: "network_blocked",
      traceId: "8f123-SJC",
    })

    const server = new ApiError("Something went wrong.", 502, undefined, "/api/x", {
      kind: "server",
      code: "server_error",
      retryable: true,
      isJson: false,
      traceId: "req-502-1",
    })
    expect(formatApiError(server, "Fallback")).toEqual({
      message: "Something went wrong.",
      retryable: true,
      kind: "server",
      code: "server_error",
      traceId: "req-502-1",
    })

    const perm = new ApiError("You don't have permission.", 403, undefined, "/api/x", {
      kind: "permission",
      code: "not_allowed",
      serverCode: "MACHINE_LIMIT_REACHED",
      retryable: false,
      isJson: true,
      traceId: "req-403-1",
    })
    expect(formatApiError(perm, "Fallback")).toEqual({
      message: "You don't have permission.",
      retryable: false,
      kind: "permission",
      code: "not_allowed",
      domainCode: "machine_limit_reached",
      traceId: "req-403-1",
    })
    expect(isApiErrorCode(perm, "MACHINE_LIMIT_REACHED")).toBe(true)
    expect(new UnauthorizedError("/api/x", { traceId: "req-401", isJson: true })).toMatchObject({
      status: 401,
      kind: "unauthorized",
      traceId: "req-401",
      isJson: true,
    })
  })

  it("surfaces userFacing OwnerEgressDeniedError messages while hiding internal codes behind fallback", () => {
    const userErr = new OwnerEgressDeniedError(
      "OWNER_PROTECTION_CHECK_FAILED",
      "Couldn't check your device protection status.",
      { userFacing: true },
    )
    expect(formatApiError(userErr, "Fallback")).toEqual({
      message: "Couldn't check your device protection status.",
      retryable: true,
      kind: "unknown",
      code: "OWNER_PROTECTION_CHECK_FAILED",
    })
    const internalErr = new OwnerEgressDeniedError("OWNER_SIGN_FAILED", "Desktop signing failed (ipc_failed)")
    expect(getErrorMessage(internalErr, "Fallback")).toBe("Fallback")
  })

  it("returns the fallback for non-Error values", () => {
    expect(getErrorMessage(undefined, "fallback")).toBe("fallback")
    expect(getErrorMessage(null, "fallback")).toBe("fallback")
    expect(getErrorMessage("just a string", "fallback")).toBe("fallback")
    expect(getErrorMessage({ message: "not an Error instance" }, "fallback")).toBe("fallback")
  })
})

describe("toastApiError", () => {
  beforeEach(() => { toastErrorMock.mockReset() })

  // `toastApiError` lazily `import("sonner")`s (see client.ts's doc comment
  // on why) — flush the microtask queue before asserting.
  it("calls toast.error with feature map message or localized fallback", async () => {
    toastApiError(
      new ApiError("Name already taken", 409, undefined, "/api/community/servers", {
        domainCode: "server_name_taken",
      }),
      "Failed to create server",
      { map: { server_name_taken: () => "Server name already taken" } },
    )
    await new Promise((r) => setTimeout(r, 0))
    expect(toastErrorMock).toHaveBeenCalledWith("Server name already taken")
  })

  it("calls toast.error with localized fallback for uncoded 409 ApiError", async () => {
    toastApiError(new ApiError("Raw server text", 409), "Failed to create server")
    await new Promise((r) => setTimeout(r, 0))
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to create server")
  })

  it("calls toast.error with localized server message for 500 ApiError", async () => {
    toastApiError(new ApiError("", 500), "Failed to create server")
    await new Promise((r) => setTimeout(r, 0))
    expect(toastErrorMock).toHaveBeenCalledWith("Something went wrong.")
  })

  it("calls toast.error with the fallback for a non-Error value", async () => {
    toastApiError(undefined, "Failed to create server")
    await new Promise((r) => setTimeout(r, 0))
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to create server")
  })
})

describe("toast eligibility at publication", () => {
  beforeEach(() => { toastErrorMock.mockReset() })
  it("drops an ordinary failure retired during sonner import", async () => {
    let active = true
    const assertActive = vi.fn(() => { if (!active) throw new DOMException("retired", "AbortError") })
    toastApiError(new Error("old failure"), "Failed", assertActive)
    active = false
    await new Promise((done) => setTimeout(done, 0))
    expect(assertActive).toHaveBeenCalledOnce()
    expect(toastErrorMock).not.toHaveBeenCalled()
  })
  it("publishes a current failure after checking the original intent", async () => {
    const assertActive = vi.fn()
    toastApiError(new ApiError("current failure", 400), "Failed", assertActive)
    await new Promise((done) => setTimeout(done, 0))
    expect(assertActive).toHaveBeenCalledOnce()
    expect(toastErrorMock).toHaveBeenCalledWith("Failed")
  })
  it("keeps normal owner retirement silent", async () => {
    toastApiError(new DOMException("retired", "AbortError"), "Failed")
    await new Promise((done) => setTimeout(done, 0))
    expect(toastErrorMock).not.toHaveBeenCalled()
  })
})

vi.mock("@/lib/auth-client", () => { const sessionSDK = { useSession: vi.fn() }; return { ...sessionSDK, currentSessionViewer: () => { const value = sessionSDK.useSession(); return !value || value.isPending || value.error ? undefined : value.data?.user.id ?? null } } })
vi.mock("next/navigation", () => ({ useRouter: vi.fn() }))

describe("apiFetch account-qualified authentication effects", () => {
  it("late 401 after account retirement cannot redirect the next account", async () => {
    const { createApplicationOwner, retireApplicationOwner, runApplicationRequest } = await import("@/lib/application-owner")
    const { apiFetch } = await import("./client")
    let release!: (response: Response) => void
    const fetchMock = vi.fn<typeof fetch>(
      () => new Promise<Response>((resolve) => { release = resolve }),
    )
    const assign = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })
    const application = createApplicationOwner("viewer-a")
    try {
      const request = runApplicationRequest(application, (options) => apiFetch("/api/test", options))
      const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" })
      retireApplicationOwner(application)
      release(new Response(null, { status: 401 }))
      await rejected
      expect(assign).not.toHaveBeenCalled()
      expect(fetchMock.mock.calls[0][1]).not.toHaveProperty("assertActive")
    } finally {
      application.queryClient.clear()
      vi.unstubAllGlobals()
    }
  })

  it("current owner 401 keeps the full-document sign-in navigation", async () => {
    const { createApplicationOwner, runApplicationRequest } = await import("@/lib/application-owner")
    const { apiFetch } = await import("./client")
    const assign = vi.fn()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 })))
    vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })
    const application = createApplicationOwner("viewer-a")
    try {
      await expect(runApplicationRequest(application, (options) => apiFetch("/api/test", options)))
        .rejects.toMatchObject({ status: 401 })
      expect(assign).toHaveBeenCalledOnce()
      expect(String(assign.mock.calls[0][0])).toBe("https://alook.test/sign-in")
    } finally {
      application.queryClient.clear()
      vi.unstubAllGlobals()
    }
  })
})

describe("account-qualified deletion auth transition", () => {
  it("A transition does not suppress B authentication exit", async () => {
    const { apiFetch, beginAccountDeletionAuthTransition, cancelAccountDeletionAuthTransition } = await import("./client")
    const lease = beginAccountDeletionAuthTransition("A"), exit = vi.fn().mockResolvedValue(true), assign = vi.fn()
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 }))); vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })
    try { await expect(apiFetch("/private", { authenticationAccount: "B", onUnauthorized: exit })).rejects.toMatchObject({ status: 401 }); expect(exit).toHaveBeenCalledOnce(); expect(assign).toHaveBeenCalledOnce() }
    finally { cancelAccountDeletionAuthTransition(lease); vi.unstubAllGlobals() }
  })
  it("A in-progress delete keeps its own owner until completion and an old lease cannot clear a newer one", async () => {
    const { apiFetch, beginAccountDeletionAuthTransition, cancelAccountDeletionAuthTransition, hasAccountDeletionAuthTransition } = await import("./client")
    const old = beginAccountDeletionAuthTransition("A"), current = beginAccountDeletionAuthTransition("A"), exit = vi.fn(), assign = vi.fn()
    cancelAccountDeletionAuthTransition(old); expect(hasAccountDeletionAuthTransition("A")).toBe(true)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 401 }))); vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })
    try { await expect(apiFetch("/private", { authenticationAccount: "A", onUnauthorized: exit })).rejects.toMatchObject({ status: 401 }); expect(exit).not.toHaveBeenCalled(); expect(assign).not.toHaveBeenCalled() }
    finally { cancelAccountDeletionAuthTransition(current); vi.unstubAllGlobals() }
  })
})

it("binds a community read to its account and cancels an explicit mismatch without navigation", async () => {
  const native = vi.fn().mockResolvedValue(Response.json({ error: "account changed" }, { status: 409, headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" } }))
  const assign = vi.fn()
  vi.stubGlobal("fetch", native)
  vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })
  try {
    const { apiFetch } = await import("./client")
    await expect(apiFetch("/api/community/servers", { authenticationAccount: "A" })).rejects.toMatchObject({ name: "AbortError" })
    expect(new Headers(native.mock.calls[0][1].headers).get(SESSION_ACCOUNT_HEADER)).toBe("A")
    expect(assign).not.toHaveBeenCalled()
  } finally { vi.unstubAllGlobals() }
})

describe("registerCommunityReadDecoder", () => {
  it("invokes the registered decoder synchronously without dynamic import fallback", async () => {
    const { apiFetch, registerCommunityReadDecoder } = await import("./client")
    const payload = { contractVersion: COMMUNITY_CONTRACT_VERSION, changed: true, targetSeq: 7, revision: 1 }
    const decoder = vi.fn((_path, _method, _res, value) => ({ decoded: true, value }))
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      Response.json(payload, { status: 200, headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) } }),
    ))
    registerCommunityReadDecoder(decoder)
    try {
      const result = await apiFetch("/api/community/channels/ch_1/read", { method: "PUT" })
      expect(decoder).toHaveBeenCalledOnce()
      expect(decoder).toHaveBeenCalledWith(
        "/api/community/channels/ch_1/read",
        "PUT",
        expect.any(Response),
        payload,
        COMMUNITY_CONTRACT_VERSION,
      )
      expect(result).toEqual({ decoded: true, value: payload })
    } finally {
      registerCommunityReadDecoder(null)
      vi.unstubAllGlobals()
    }
  })

  it("falls back to dynamic decodeCommunityReadResponse when unregistered", async () => {
    const { apiFetch, registerCommunityReadDecoder } = await import("./client")
    const payload = { contractVersion: COMMUNITY_CONTRACT_VERSION, channelId: "ch_1", changed: true, targetSeq: 9, revision: 2 }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      Response.json(payload, { status: 200, headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) } }),
    ))
    registerCommunityReadDecoder(null)
    try {
      const result = await apiFetch("/api/community/channels/ch_1/read", { method: "PUT" })
      expect(result).toEqual({ changed: true, targetSeq: 9, revision: 2 })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe("HTTP community contract direction", () => {
  it("triggers schema update only when server version is greater, and throws retryable CommunityResourceError when server lags behind", async () => {
    vi.useFakeTimers()
    const schemaLifecycle = await import("@/lib/business-schema-lifecycle")
    const { apiFetch } = await import("./client")
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate").mockImplementation(
      (version = COMMUNITY_CONTRACT_VERSION) => new schemaLifecycle.BusinessSchemaMismatch(version),
    )
    const discover = vi.spyOn(schemaLifecycle, "discoverDocumentUpdate").mockResolvedValue(undefined)
    const stubCommunityJson = (body: unknown, status: number, headerVersion: number) => {
      vi.stubGlobal("fetch", vi.fn(async () =>
        Response.json(body, { status, headers: { [COMMUNITY_CONTRACT_HEADER]: String(headerVersion) } }),
      ))
    }
    try {
      const lower = COMMUNITY_CONTRACT_VERSION - 1
      const cases: Array<[unknown, number, number, string, number | null, boolean]> = [
        [{ ok: true }, 200, lower, "CommunityResourceError", null, true],
        [{ contractVersion: lower, error: { code: "internal", message: "lagging", retryable: true } }, 503, COMMUNITY_CONTRACT_VERSION, "CommunityResourceError", null, false],
        [{ ok: true }, 200, COMMUNITY_CONTRACT_VERSION + 1, "BusinessSchemaMismatch", COMMUNITY_CONTRACT_VERSION + 1, false],
        [{ contractVersion: COMMUNITY_CONTRACT_VERSION + 2, error: { code: "upgrade_required", message: "upgrade", retryable: false } }, 426, COMMUNITY_CONTRACT_VERSION, "BusinessSchemaMismatch", COMMUNITY_CONTRACT_VERSION + 2, false],
      ]
      for (const [body, status, headerVersion, errorName, expectedUpgrade, expectsDiscover] of cases) {
        upgrade.mockClear()
        discover.mockClear()
        stubCommunityJson(body, status, headerVersion)
        const pending = apiFetch("/api/community/servers").catch((err) => err)
        await vi.advanceTimersByTimeAsync(2_000)
        const failure = await pending
        expect(failure).toMatchObject({
          name: errorName,
          ...(expectedUpgrade !== null ? { expectedVersion: expectedUpgrade } : {}),
        })
        if (expectedUpgrade === null) expect(upgrade).not.toHaveBeenCalled()
        else expect(upgrade).toHaveBeenCalledWith(expectedUpgrade)
        if (expectsDiscover) expect(discover).toHaveBeenCalledOnce()
      }
    } finally {
      discover.mockRestore()
      upgrade.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

describe("safe-read skew retry on server < client", () => {
  it("retries GET on lagging contract, cancels unread body, and recovers with zero telemetry or SW update", async () => {
    vi.useFakeTimers()
    const schemaLifecycle = await import("@/lib/business-schema-lifecycle")
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")

    const discover = vi.spyOn(schemaLifecycle, "discoverDocumentUpdate").mockResolvedValue(undefined)
    const report = vi.spyOn(clientErrors, "reportClientError").mockImplementation(() => false)
    const cancelSpy = vi.fn(async () => undefined)
    let calls = 0

    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1
      if (calls <= 2) {
        const lagging = makeLaggingResponse(200, { stale: true })
        Object.defineProperty(lagging, "body", { value: { cancel: cancelSpy } })
        return lagging
      }
      return Response.json({ ok: true, recovered: true }, {
        status: 200,
        headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) },
      })
    }))

    try {
      const pending = apiFetch<{ ok: boolean; recovered: boolean }>("/api/community/users/me/read-state")
      await vi.advanceTimersByTimeAsync(1_000)
      await expect(pending).resolves.toEqual({ ok: true, recovered: true })
      expect(calls).toBe(3)
      expect(cancelSpy).toHaveBeenCalledTimes(2)
      expect(report).not.toHaveBeenCalled()
      expect(discover).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      discover.mockRestore()
      report.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it("retries HEAD safely and recovers when backend catches up", async () => {
    vi.useFakeTimers()
    const { apiFetch } = await import("./client")
    let calls = 0

    vi.stubGlobal("fetch", vi.fn(async () => {
      calls += 1
      return new Response(null, {
        status: 204,
        headers: {
          [COMMUNITY_CONTRACT_HEADER]: String(calls === 1 ? COMMUNITY_CONTRACT_VERSION - 1 : COMMUNITY_CONTRACT_VERSION),
        },
      })
    }))

    try {
      const pending = apiFetch("/api/community/users/me/read-state", { method: "HEAD" })
      await vi.advanceTimersByTimeAsync(300)
      await expect(pending).resolves.toBeUndefined()
      expect(calls).toBe(2)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it.each(["POST", "PUT", "PATCH", "DELETE"] as const)("never replays %s mutations on server < client", async (method) => {
    vi.useFakeTimers()
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")

    const report = vi.spyOn(clientErrors, "reportClientError").mockImplementation(() => false)
    const fetchMock = vi.fn(async () => makeLaggingResponse())
    vi.stubGlobal("fetch", fetchMock)

    try {
      await expect(apiFetch("/api/community/servers", { method, body: JSON.stringify({ name: "x" }) }))
        .rejects.toMatchObject({ name: "CommunityResourceError" })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledOnce()
      expect(report.mock.calls[0]?.[1]).toMatchObject({ code: "server_behind_client" })
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      report.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it("exhausts after 4 GET attempts (bounded <= 1600ms total sleep), emitting server_behind_client and discoverDocumentUpdate once", async () => {
    vi.useFakeTimers()
    const schemaLifecycle = await import("@/lib/business-schema-lifecycle")
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")

    // Advance past SW update cooldown from earlier tests.
    vi.setSystemTime(Date.now() + 120_000)
    const discover = vi.spyOn(schemaLifecycle, "discoverDocumentUpdate").mockResolvedValue(undefined)
    const report = vi.spyOn(clientErrors, "reportClientError").mockImplementation(() => false)
    const fetchMock = vi.fn(async () => makeLaggingResponse())
    vi.stubGlobal("fetch", fetchMock)

    try {
      const pending = apiFetch("/api/community/servers").catch((err) => err)
      await vi.advanceTimersByTimeAsync(1_600)
      const failure = await pending
      expect(failure).toMatchObject({ name: "CommunityResourceError" })
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report.mock.calls[0]?.[1]).toMatchObject({ code: "server_behind_client" })
      expect(discover).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      discover.mockRestore()
      report.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it("cancels immediately when AbortSignal fires mid-backoff with zero extra fetches and zero dangling timers", async () => {
    vi.useFakeTimers()
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")

    const report = vi.spyOn(clientErrors, "reportClientError").mockImplementation(() => false)
    const fetchMock = vi.fn(async () => makeLaggingResponse())
    vi.stubGlobal("fetch", fetchMock)
    const controller = new AbortController()

    try {
      const pending = apiFetch("/api/community/servers", { signal: controller.signal }).catch((err) => err)
      await vi.advanceTimersByTimeAsync(50)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(1)

      controller.abort()
      const failure = await pending
      expect(failure).toMatchObject({ name: "AbortError" })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(report).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      report.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it("stops retrying when assertActive retires mid-backoff with zero extra fetches", async () => {
    vi.useFakeTimers()
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")

    const report = vi.spyOn(clientErrors, "reportClientError").mockImplementation(() => false)
    const fetchMock = vi.fn(async () => makeLaggingResponse())
    vi.stubGlobal("fetch", fetchMock)
    let active = true
    const assertActive = () => {
      if (!active) throw new DOMException("retired", "AbortError")
    }

    try {
      const pending = apiFetch("/api/community/servers", { assertActive }).catch((err) => err)
      await vi.advanceTimersByTimeAsync(50)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      active = false
      await vi.advanceTimersByTimeAsync(250)
      const failure = await pending
      expect(failure).toMatchObject({ name: "AbortError" })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(report).not.toHaveBeenCalled()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      report.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it("preserves 401, 409 session mismatch, and 429 immediately without skew retry or false server_behind_client telemetry", async () => {
    vi.useFakeTimers()
    const schemaLifecycle = await import("@/lib/business-schema-lifecycle")
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")

    const discover = vi.spyOn(schemaLifecycle, "discoverDocumentUpdate").mockResolvedValue(undefined)
    const report = vi.spyOn(clientErrors, "reportClientError").mockImplementation(() => false)
    const assign = vi.fn()
    vi.stubGlobal("window", { location: { origin: "https://alook.test", assign } })

    try {
      const mismatchFetch = vi.fn(async () =>
        makeLaggingResponse(409, { error: "mismatch" }, { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" }),
      )
      vi.stubGlobal("fetch", mismatchFetch)
      await expect(apiFetch("/api/community/servers")).rejects.toMatchObject({ name: "AbortError" })
      expect(mismatchFetch).toHaveBeenCalledTimes(1)

      const unauthFetch = vi.fn(async () => makeLaggingResponse(401, { error: "unauth" }))
      vi.stubGlobal("fetch", unauthFetch)
      await expect(apiFetch("/api/community/servers")).rejects.toMatchObject({ status: 401 })
      expect(unauthFetch).toHaveBeenCalledTimes(1)

      const rateLimitedLaggingFetch = vi.fn(async () => makeLaggingResponse(429, {
        contractVersion: COMMUNITY_CONTRACT_VERSION - 1,
        error: { code: "rate_limited", message: "slow down", retryable: true },
      }))
      vi.stubGlobal("fetch", rateLimitedLaggingFetch)
      const rateLimitErr = await apiFetch("/api/community/servers").catch((err) => err)
      expect(rateLimitErr).toBeInstanceOf(ApiError)
      expect(rateLimitErr).toMatchObject({ status: 429 })
      expect(rateLimitedLaggingFetch).toHaveBeenCalledTimes(1)
      expect(report).not.toHaveBeenCalled()
      expect(discover).not.toHaveBeenCalled()
    } finally {
      discover.mockRestore()
      report.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})

describe("API request failure auto-telemetry", () => {
  beforeEach(async () => {
    const { resetApiErrorTelemetryForTests } = await import("./client")
    resetApiErrorTelemetryForTests()
  })

  it("reports non-JSON 403 and 5xx on any endpoint with redacted endpoint, isJson, and safe digest", async () => {
    const clientErrors = await import("@/lib/client-errors")
    const { reportApiRequestFailure } = await import("./client")
    const report = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)

    try {
      const wafErr = new ApiError(
        "Request was blocked by a network filter. Try again or switch networks.",
        403,
        undefined,
        "/api/community/channels/:id/messages",
        { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false, traceId: "8f1234-SJC" },
      )
      expect(
        reportApiRequestFailure(wafErr, {
          method: "GET",
          path: "https://alook.ai/api/community/channels/ch_9/messages?x=1",
        }),
      ).toBe(true)
      expect(report).toHaveBeenLastCalledWith(wafErr, {
        kind: "api_request_failed",
        boundary: "api_client",
        code: "non_json_403",
        noStack: true,
        state: {
          httpStatus: 403,
          endpoint: "/api/community/channels/:id/messages",
          isJson: false,
          digest: "8f1234-SJC",
        },
      })

      const serverErr = new ApiError("Something went wrong — please try again", 502, undefined, "/api/community/bots", {
        kind: "server",
        code: "server_error",
        retryable: true,
        isJson: true,
        traceId: "req.with.dots",
      })
      expect(reportApiRequestFailure(serverErr, { method: "get", path: "/api/community/bots/" })).toBe(true)
      expect(report).toHaveBeenLastCalledWith(serverErr, {
        kind: "api_request_failed",
        boundary: "api_client",
        code: "http_502",
        noStack: true,
        state: {
          httpStatus: 502,
          endpoint: "/api/community/bots",
          isJson: true,
        },
      })

      // Falls back to error.endpoint when path is non-API, and omits endpoint when neither is an /api path.
      const fallbackEndpointErr = new ApiError(
        "Something went wrong — please try again",
        503,
        undefined,
        "/api/health",
        {
          kind: "server",
          code: "server_error",
          retryable: true,
          isJson: false,
        },
      )
      expect(reportApiRequestFailure(fallbackEndpointErr, { method: "GET", path: "" })).toBe(true)
      expect(report).toHaveBeenLastCalledWith(fallbackEndpointErr, {
        kind: "api_request_failed",
        boundary: "api_client",
        code: "http_503",
        noStack: true,
        state: { httpStatus: 503, endpoint: "/api/health", isJson: false },
      })

      const noEndpointErr = new ApiError("Something went wrong — please try again", 500, undefined, undefined, {
        kind: "server",
        code: "server_error",
        retryable: true,
        isJson: false,
      })
      expect(reportApiRequestFailure(noEndpointErr, { method: "GET", path: "/not-api/probe" })).toBe(true)
      expect(report).toHaveBeenLastCalledWith(noEndpointErr, {
        kind: "api_request_failed",
        boundary: "api_client",
        code: "http_500",
        noStack: true,
        state: { httpStatus: 500, isJson: false },
      })
    } finally {
      report.mockRestore()
    }
  })

  it("reports network/timeout/429/JSON-403 on critical funnels and skips routine or self paths", async () => {
    const clientErrors = await import("@/lib/client-errors")
    const { reportApiRequestFailure } = await import("./client")
    const report = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)

    try {
      const netErr = () => makeApiErr(0, "network", "network_error")
      const timeoutErr = () => makeApiErr(0, "timeout", "timeout")
      const rateErr = () => makeApiErr(429, "rate_limited", "rate_limited")
      const permErr = () => makeApiErr(403, "permission", "not_allowed")
      const funnelCases: Array<[string, string, ApiError, string, string]> = [
        ["POST", "/api/community/machines/pair", netErr(), "network_error", "/api/community/machines/:id"],
        [
          "POST",
          "/api/community/machines/cm_123/reconnect",
          timeoutErr(),
          "timeout",
          "/api/community/machines/:id/reconnect",
        ],
        [
          "POST",
          "/api/community/servers/srv_1/invites",
          rateErr(),
          "rate_limited",
          "/api/community/servers/:id/invites",
        ],
        [
          "POST",
          "/api/community/invites/inv_tok/join",
          permErr(),
          "permission_denied",
          "/api/community/invites/:id/join",
        ],
        ["POST", "/api/community/billing/checkout", netErr(), "network_error", "/api/community/billing/checkout"],
        [
          "POST",
          "/api/community/users/me/account-deletion/code",
          timeoutErr(),
          "timeout",
          "/api/community/users/me/account-deletion/code",
        ],
        [
          "POST",
          "/api/community/me/delete-account/confirm",
          rateErr(),
          "rate_limited",
          "/api/community/me/delete-account/confirm",
        ],
        ["POST", "/api/community/bots", permErr(), "permission_denied", "/api/community/bots"],
        ["POST", "/api/community/servers", rateErr(), "rate_limited", "/api/community/servers"],
        ["POST", "/api/community/channels", netErr(), "network_error", "/api/community/channels"],
      ]

      for (const [method, path, err, expectedCode, expectedEndpoint] of funnelCases) {
        expect(reportApiRequestFailure(err, { method, path }), `${method} ${path}`).toBe(true)
        expect(report).toHaveBeenLastCalledWith(err, {
          kind: "api_request_failed",
          boundary: "api_critical_funnel",
          code: expectedCode,
          noStack: true,
          state: { httpStatus: err.status, endpoint: expectedEndpoint, isJson: err.isJson },
        })
      }

      report.mockClear()

      // Non-critical endpoints skip network, timeout, 429, and JSON 403.
      for (const [method, path, err] of [
        ["GET", "/api/community/servers", makeApiErr(429, "rate_limited", "rate_limited")],
        ["GET", "/api/community/bots", makeApiErr(0, "network", "network_error")],
        ["GET", "/api/community/channels/ch_1", makeApiErr(0, "timeout", "timeout")],
        ["GET", "/api/community/servers/s1/invites", makeApiErr(403, "permission", "not_allowed")],
        // Exotic 4xx on critical funnel is also skipped.
        ["POST", "/api/community/bots", makeApiErr(413, "unknown", "http_413")],
      ] as const) {
        expect(reportApiRequestFailure(err, { method, path })).toBe(false)
      }

      // Routine statuses are skipped even on critical funnels.
      for (const status of [400, 401, 404, 409, 410, 422]) {
        expect(
          reportApiRequestFailure(makeApiErr(status, "validation", "invalid_input"), {
            method: "POST",
            path: "/api/community/machines/pair",
          }),
        ).toBe(false)
      }

      // Self-telemetry & analytics endpoints never recurse, even on 5xx or non-JSON 403.
      const fatal500 = makeApiErr(500, "server", "server_error", { isJson: false })
      for (const selfPath of [
        "/api/client-errors",
        "/api/client-errors/batch",
        "/api/analytics",
        "/api/analytics/events?x=1",
      ]) {
        expect(reportApiRequestFailure(fatal500, { method: "POST", path: selfPath })).toBe(false)
      }

      expect(report).not.toHaveBeenCalled()
    } finally {
      report.mockRestore()
    }
  })

  it("dedupes bursts for 30s and evicts the oldest entry past 64 keys", async () => {
    vi.useFakeTimers()
    const clientErrors = await import("@/lib/client-errors")
    const { reportApiRequestFailure } = await import("./client")
    const report = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)

    try {
      const err500 = new ApiError("Something went wrong — please try again", 500, undefined, undefined, {
        kind: "server", code: "server_error", retryable: true, isJson: false,
      })
      expect(reportApiRequestFailure(err500, { method: "GET", path: "/api/burst/alpha" })).toBe(true)
      expect(reportApiRequestFailure(err500, { method: "GET", path: "/api/burst/alpha" })).toBe(false)
      expect(report).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(30_000)
      expect(reportApiRequestFailure(err500, { method: "GET", path: "/api/burst/alpha" })).toBe(true)
      expect(report).toHaveBeenCalledTimes(2)

      // Fill 64 distinct alphabetic endpoints beyond alpha so alpha is evicted from the 64-entry map.
      const letters = "abcdefghijklmnopqrstuvwxyz"
      for (let i = 0; i < 64; i += 1) {
        const seg = `${letters[Math.floor(i / 26)]}${letters[i % 26]}`
        expect(reportApiRequestFailure(err500, { method: "GET", path: `/api/burst/${seg}` })).toBe(true)
      }
      // Alpha was evicted and can report again immediately even within the 30s window.
      expect(reportApiRequestFailure(err500, { method: "GET", path: "/api/burst/alpha" })).toBe(true)
      expect(report).toHaveBeenCalledTimes(67)
    } finally {
      report.mockRestore()
      vi.useRealTimers()
    }
  })

  it("wires webTransport onRequestError automatically on apiFetch failures", async () => {
    const clientErrors = await import("@/lib/client-errors")
    const { apiFetch } = await import("./client")
    const report = vi.spyOn(clientErrors, "reportClientError").mockReturnValue(true)

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html><body>Attention Required!</body></html>", {
          status: 403,
          headers: { "Content-Type": "text/html", "CF-Ray": "9a8b7c6d-SJC" },
        }),
      ),
    )

    try {
      await expect(apiFetch("/api/community/machines/pair", { method: "POST" })).rejects.toMatchObject({
        status: 403,
        kind: "network_blocked",
        isJson: false,
        traceId: "9a8b7c6d-SJC",
      })
      expect(report).toHaveBeenCalledOnce()
      expect(report.mock.calls[0]?.[1]).toEqual({
        kind: "api_request_failed",
        boundary: "api_critical_funnel",
        code: "non_json_403",
        noStack: true,
        state: {
          httpStatus: 403,
          endpoint: "/api/community/machines/:id",
          isJson: false,
          digest: "9a8b7c6d-SJC",
        },
      })
    } finally {
      report.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("triggers mutation_timeout WS probe only on non-GET non-telemetry status 0 errors", async () => {
    const { registerActiveUserWsNetworkProbe } = await import("@/lib/ws-network-probe-bridge")
    const { apiFetch } = await import("./client")
    const probe = vi.fn()
    const unregister = registerActiveUserWsNetworkProbe(probe)
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Load failed")))

    try {
      await expect(apiFetch("/api/community/channels/c1/messages", { method: "POST", body: "{}" }))
        .rejects.toMatchObject({ status: 0 })
      expect(probe).toHaveBeenCalledTimes(1)
      expect(probe).toHaveBeenCalledWith("mutation_timeout")

      // GET, OPTIONS, and telemetry paths do not trigger mutation_timeout probe.
      probe.mockClear()
      await expect(apiFetch("/api/community/bots", { method: "GET" })).rejects.toMatchObject({ status: 0 })
      await expect(apiFetch("/api/community/bots", { method: "OPTIONS" })).rejects.toMatchObject({ status: 0 })
      await expect(apiFetch("/api/analytics/events", { method: "POST", body: "{}" }))
        .rejects.toMatchObject({ status: 0 })
      expect(probe).not.toHaveBeenCalled()
    } finally {
      unregister()
      vi.unstubAllGlobals()
    }
  })
})
