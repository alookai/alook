import { SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER } from "@/lib/session-account"
import { describe, it, expect, vi, beforeEach } from "vitest"
import { ApiError } from "@/lib/errors"

const toastErrorMock = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}))

import { getErrorMessage, toastApiError } from "./client"

describe("getErrorMessage", () => {
  it("returns the ApiError's message when non-empty", () => {
    const err = new ApiError("File too large", 413)
    expect(getErrorMessage(err, "Upload failed")).toBe("File too large")
  })

  it("returns the fallback when the ApiError's message is empty", () => {
    const err = new ApiError("", 500)
    expect(getErrorMessage(err, "Something went wrong")).toBe("Something went wrong")
  })

  it("returns a plain Error's message when non-empty", () => {
    const err = new Error("network hiccup")
    expect(getErrorMessage(err, "Failed to save")).toBe("network hiccup")
  })

  it("returns the fallback when the plain Error's message is empty", () => {
    const err = new Error("")
    expect(getErrorMessage(err, "Failed to save")).toBe("Failed to save")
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
  it("calls toast.error with the resolved message from an ApiError", async () => {
    toastApiError(new ApiError("Name already taken", 409), "Failed to create server")
    await new Promise((r) => setTimeout(r, 0))
    expect(toastErrorMock).toHaveBeenCalledWith("Name already taken")
  })

  it("calls toast.error with the fallback when the error carries no message", async () => {
    toastApiError(new ApiError("", 500), "Failed to create server")
    await new Promise((r) => setTimeout(r, 0))
    expect(toastErrorMock).toHaveBeenCalledWith("Failed to create server")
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
    toastApiError(new Error("current failure"), "Failed", assertActive)
    await new Promise((done) => setTimeout(done, 0))
    expect(assertActive).toHaveBeenCalledOnce()
    expect(toastErrorMock).toHaveBeenCalledWith("current failure")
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
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { release = resolve }))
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
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared/community-contract")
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
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared/community-contract")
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
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared/community-contract")
    const schemaLifecycle = await import("@/lib/business-schema-lifecycle")
    const { apiFetch } = await import("./client")
    const upgrade = vi.spyOn(schemaLifecycle, "requestBusinessSchemaUpdate").mockImplementation(
      (version = COMMUNITY_CONTRACT_VERSION) => new schemaLifecycle.BusinessSchemaMismatch(version),
    )
    const stubCommunityJson = (body: unknown, status: number, headerVersion: number) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(
        Response.json(body, { status, headers: { [COMMUNITY_CONTRACT_HEADER]: String(headerVersion) } }),
      ))
    }
    try {
      const lower = COMMUNITY_CONTRACT_VERSION - 1
      const cases: Array<[unknown, number, number, string, number | null]> = [
        [{ ok: true }, 200, lower, "CommunityResourceError", null],
        [{ contractVersion: lower, error: { code: "internal", message: "lagging", retryable: true } }, 503, COMMUNITY_CONTRACT_VERSION, "CommunityResourceError", null],
        [{ ok: true }, 200, COMMUNITY_CONTRACT_VERSION + 1, "BusinessSchemaMismatch", COMMUNITY_CONTRACT_VERSION + 1],
        [{ contractVersion: COMMUNITY_CONTRACT_VERSION + 2, error: { code: "upgrade_required", message: "upgrade", retryable: false } }, 426, COMMUNITY_CONTRACT_VERSION, "BusinessSchemaMismatch", COMMUNITY_CONTRACT_VERSION + 2],
      ]
      for (const [body, status, headerVersion, errorName, expectedUpgrade] of cases) {
        upgrade.mockClear()
        stubCommunityJson(body, status, headerVersion)
        await expect(apiFetch("/api/community/servers")).rejects.toMatchObject({
          name: errorName,
          ...(expectedUpgrade !== null ? { expectedVersion: expectedUpgrade } : {}),
        })
        if (expectedUpgrade === null) expect(upgrade).not.toHaveBeenCalled()
        else expect(upgrade).toHaveBeenCalledWith(expectedUpgrade)
      }
    } finally {
      upgrade.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("triggers discoverDocumentUpdate on malformed community JSON parse errors", async () => {
    vi.useFakeTimers()
    vi.advanceTimersByTime(31_000)
    const { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } = await import("@alook/shared/community-contract")
    const schemaLifecycle = await import("@/lib/business-schema-lifecycle")
    const { apiFetch } = await import("./client")
    const discover = vi.spyOn(schemaLifecycle, "discoverDocumentUpdate").mockResolvedValue(undefined)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(
      new Response("{invalid-json", {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
        },
      }),
    ))
    try {
      await expect(apiFetch("/api/community/servers")).rejects.toMatchObject({ name: "CommunityResourceError" })
      expect(discover).toHaveBeenCalledOnce()
    } finally {
      discover.mockRestore()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })
})
