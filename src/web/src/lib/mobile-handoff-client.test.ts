import { afterEach, describe, expect, it, vi } from "vitest"
import {
  buildMobileAppTrampolineUrl,
  claimMobileHandoff,
  consumeMobileHandoffFragment,
  createMobileHandoff,
  createMobileHandoffPkce,
  decideMobileHandoff,
  exchangeMobileHandoff,
  formatSixDigitCode,
  getMobileHandoffStatus,
  MOBILE_STORE_URLS,
  parseMobileHandoffFragment,
} from "./mobile-handoff-client"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

describe("mobile-handoff-client", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it("generates RFC 7636 PKCE verifier and SHA-256 base64url challenge", async () => {
    const pair = await createMobileHandoffPkce()
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(pair.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(pair.verifier).not.toBe(pair.challenge)
  })

  it("parses and scrubs #t= fragments, formats codes, and builds app trampoline URLs", () => {
    const token = "AbCdEf0123456789_-" + "x".repeat(25)
    expect(parseMobileHandoffFragment(`#t=${token}`)).toBe(token)
    expect(parseMobileHandoffFragment("#t=short")).toBeNull()
    expect(parseMobileHandoffFragment("?t=" + token)).toBeNull()
    expect(parseMobileHandoffFragment("")).toBeNull()

    expect(formatSixDigitCode("123456")).toBe("123 456")
    expect(formatSixDigitCode("12-34")).toBe("1234")
    expect(buildMobileAppTrampolineUrl(token)).toBe(`ai.alook://sign-in/mobile#t=${token}`)
    expect(MOBILE_STORE_URLS.ios).toContain("apps.apple.com")
    expect(MOBILE_STORE_URLS.android).toContain("ai.alook.android")

    const replaceState = vi.fn()
    vi.stubGlobal("window", {
      location: { pathname: "/sign-in/mobile", search: "?from=qr", hash: `#t=${token}` },
      history: { replaceState },
    })
    expect(consumeMobileHandoffFragment()).toBe(token)
    expect(replaceState).toHaveBeenCalledWith(null, "", "/sign-in/mobile?from=qr")

    vi.stubGlobal("window", {
      location: { pathname: "/sign-in/mobile", search: "", hash: "" },
      history: { replaceState },
    })
    expect(consumeMobileHandoffFragment()).toBeNull()
  })

  it("calls all 5 endpoints with credentials, no-store, and JSON headers and classifies errors", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal("fetch", fetchMock)

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        sessionId: "s".repeat(22),
        qrUrl: "https://alook.ai/sign-in/mobile#t=" + "t".repeat(43),
        code: "123456",
        expiresAt: 1000,
        ttlMs: 60_000,
      }),
    )
    const created = await createMobileHandoff()
    expect(created.ok).toBe(true)
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/mobile-handoff/create",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
      }),
    )

    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "scanned", deviceHint: "iPhone", expiresAt: 2000 }))
    const status = await getMobileHandoffStatus("s".repeat(22))
    expect(status).toEqual({ ok: true, data: { status: "scanned", deviceHint: "iPhone", expiresAt: 2000 } })

    fetchMock.mockResolvedValueOnce(jsonResponse({ claimId: "s".repeat(22), status: "scanned", expiresAt: 2000 }))
    const claimed = await claimMobileHandoff({ code: "123456", claimChallenge: "c".repeat(43) })
    expect(claimed.ok).toBe(true)

    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "approved", expiresAt: 2000 }))
    const approved = await decideMobileHandoff("s".repeat(22), "approve")
    expect(approved).toEqual({ ok: true, data: { status: "approved", expiresAt: 2000 } })

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ status: "authenticated", redirectPath: "https://evil.example" }),
    )
    const exchanged = await exchangeMobileHandoff("s".repeat(22), "v".repeat(43))
    expect(exchanged).toEqual({ ok: true, data: { status: "authenticated", redirectPath: "/c/me" } })

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "rate_limited" }, 429))
    expect(await createMobileHandoff()).toEqual({ ok: false, code: "rate_limited", status: 429 })

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "invalid_or_expired" }, 400))
    expect(await claimMobileHandoff({ qrToken: "t".repeat(43), claimChallenge: "c".repeat(43) })).toEqual({
      ok: false,
      code: "invalid_or_expired",
      status: 400,
    })

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "invalid_state" }, 409))
    expect(await decideMobileHandoff("s".repeat(22), "reject")).toEqual({
      ok: false,
      code: "invalid_state",
      status: 409,
    })

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "not_found" }, 404))
    expect(await getMobileHandoffStatus("s".repeat(22))).toEqual({
      ok: false,
      code: "not_found",
      status: 404,
    })

    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "invalid_handoff" }, 400))
    expect(await exchangeMobileHandoff("s".repeat(22), "v".repeat(43))).toEqual({
      ok: false,
      code: "invalid_handoff",
      status: 400,
    })

    fetchMock.mockResolvedValueOnce(new Response("not json", { status: 503 }))
    expect(await createMobileHandoff()).toEqual({
      ok: false,
      code: "temporarily_unavailable",
      status: 503,
    })

    fetchMock.mockRejectedValueOnce(new Error("offline"))
    expect(await createMobileHandoff()).toEqual({ ok: false, code: "network", status: 0 })

    fetchMock.mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    await expect(createMobileHandoff()).rejects.toThrow("aborted")
  })
})
