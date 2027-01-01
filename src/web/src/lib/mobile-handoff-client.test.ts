import { afterEach, describe, expect, it, vi } from "vitest"

const modeMocks = vi.hoisted(() => ({
  isMobile: vi.fn(() => false),
  tauriInvoke: vi.fn(),
}))

vi.mock("@alook/shared/mode", () => ({
  isMobile: modeMocks.isMobile,
  tauriInvoke: modeMocks.tauriInvoke,
}))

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
  listenNativeMobileHandoff,
  MOBILE_STORE_URLS,
  parseMobileHandoffFragment,
  takeNativeMobileHandoffToken,
} from "./mobile-handoff-client"
import {
  buildCrossDeviceQrDisplayUrl,
  parseCrossDeviceQrPayload,
  serializeCrossDeviceQrFragment,
  takeNativeCrossDeviceQrToken,
} from "./cross-device-qr-client"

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

  it("parses/scrubs #t=&s= fragments, formats codes, and builds app trampoline URLs", () => {
    const token = "AbCdEf0123456789_-" + "x".repeat(25)
    const secret = "s".repeat(43)
    expect(parseMobileHandoffFragment(`#t=${token}`)).toBe(token)
    expect(parseMobileHandoffFragment(`#t=${token}&s=${secret}`)).toBe(`t=${token}&s=${secret}`)
    expect(parseCrossDeviceQrPayload(`#t=${token}&s=${secret}&pk=${"p".repeat(43)}`)).toBeNull()
    expect(parseCrossDeviceQrPayload(`t=${token}&s=${secret}`)).toEqual({
      token,
      secret,
    })
    expect(parseCrossDeviceQrPayload(`#t=${token}&s=short`)).toBeNull()
    expect(parseCrossDeviceQrPayload(`#t=${token}&s=${secret}&s=${secret}`)).toBeNull()
    expect(parseCrossDeviceQrPayload(`#t=${token}&unknown=1`)).toBeNull()
    expect(serializeCrossDeviceQrFragment({ token, secret })).toBe(`t=${token}&s=${secret}`)
    expect(
      buildCrossDeviceQrDisplayUrl(`https://alook.ai/sign-in/mobile#t=${token}&extra=tampered`, {
        token,
        secret,
      }),
    ).toBe(`https://alook.ai/sign-in/mobile#t=${token}&s=${secret}`)
    expect(buildCrossDeviceQrDisplayUrl(`/sign-in/mobile#${token}`, { token, secret })).toBe(
      `/sign-in/mobile#t=${token}&s=${secret}`,
    )
    expect(parseMobileHandoffFragment("#t=short")).toBeNull()
    expect(parseMobileHandoffFragment("?t=" + token)).toBeNull()
    expect(parseMobileHandoffFragment("")).toBeNull()

    expect(formatSixDigitCode("123456")).toBe("123 456")
    expect(formatSixDigitCode("12-34")).toBe("1234")
    expect(buildMobileAppTrampolineUrl(token)).toBe(`ai.alook://sign-in/mobile#t=${token}`)
    expect(buildMobileAppTrampolineUrl(`t=${token}&s=${secret}`)).toBe(
      `ai.alook://sign-in/mobile#t=${token}&s=${secret}`,
    )
    expect(MOBILE_STORE_URLS.ios).toContain("apps.apple.com")
    expect(MOBILE_STORE_URLS.android).toContain("ai.alook.android")

    const replaceState = vi.fn()
    vi.stubGlobal("window", {
      location: { pathname: "/sign-in/mobile", search: "?from=qr", hash: `#t=${token}&s=${secret}` },
      history: { replaceState },
    })
    expect(consumeMobileHandoffFragment()).toBe(`t=${token}&s=${secret}`)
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

    const certBundle = {
      ownerRootPubKey: "r".repeat(43),
      minRevocationRev: 1,
      respMac: "m".repeat(43),
      cert: {
        v: 1 as const,
        ownerUserId: "human_1",
        deviceKeyId: "k".repeat(22),
        devicePubKey: "d".repeat(43),
        deviceLabel: "Safari on iPhone",
        allowedScopes: "all_delegatable" as const,
        issuedAt: 1000,
        expiresAt: 2000,
        enrolledAt: 1000,
        maxLifetimeExp: 3000,
        issuerKeyId: "i".repeat(22),
        issuerSig: "s".repeat(86),
      },
    }
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "approved", expiresAt: 2000 }))
    expect(await decideMobileHandoff("s".repeat(22), "approve", undefined, certBundle)).toEqual({
      ok: true,
      data: { status: "approved", expiresAt: 2000 },
    })
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/auth/mobile-handoff/decision",
      expect.objectContaining({
        body: JSON.stringify({ sessionId: "s".repeat(22), action: "approve", deviceCertBundle: certBundle }),
      }),
    )
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ status: "authenticated", redirectPath: "/c/me", userId: "human_1", deviceCertBundle: certBundle }),
    )
    expect(await exchangeMobileHandoff("s".repeat(22), "v".repeat(43))).toEqual({
      ok: true,
      data: { status: "authenticated", redirectPath: "/c/me", userId: "human_1", deviceCertBundle: certBundle },
    })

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

  it("reads and listens for native mobile handoff tokens only on native mobile", async () => {
    modeMocks.isMobile.mockReturnValue(false)
    modeMocks.tauriInvoke.mockReset()
    expect(await takeNativeMobileHandoffToken()).toBeNull()
    const noopStop = await listenNativeMobileHandoff(vi.fn())
    noopStop()
    expect(modeMocks.tauriInvoke).not.toHaveBeenCalled()

    modeMocks.isMobile.mockReturnValue(true)
    const token = "native_token_" + "a".repeat(32)
    modeMocks.tauriInvoke.mockResolvedValueOnce(token)
    expect(await takeNativeMobileHandoffToken()).toBe(token)
    expect(modeMocks.tauriInvoke).toHaveBeenCalledWith("mobile_handoff_take_token")

    const secret = "s".repeat(43)
    modeMocks.tauriInvoke.mockResolvedValueOnce(`t=${token}&s=${secret}`)
    expect(await takeNativeCrossDeviceQrToken()).toBe(`t=${token}&s=${secret}`)

    modeMocks.tauriInvoke.mockResolvedValueOnce("too_short")
    expect(await takeNativeMobileHandoffToken()).toBeNull()

    modeMocks.tauriInvoke.mockResolvedValueOnce(null)
    expect(await takeNativeMobileHandoffToken()).toBeNull()

    modeMocks.tauriInvoke.mockRejectedValueOnce(new Error("untrusted_caller"))
    expect(await takeNativeMobileHandoffToken()).toBeNull()

    vi.stubGlobal("window", {})
    const noChannelStop = await listenNativeMobileHandoff(vi.fn())
    noChannelStop()

    class FakeChannel {
      onmessage: (payload?: unknown) => void = () => {}
    }
    vi.stubGlobal("window", { __TAURI__: { core: { Channel: FakeChannel } } })

    modeMocks.tauriInvoke.mockRejectedValueOnce(new Error("listener_unavailable"))
    const failedStop = await listenNativeMobileHandoff(vi.fn())
    failedStop()

    const onPending = vi.fn()
    modeMocks.tauriInvoke.mockResolvedValueOnce(42)
    modeMocks.tauriInvoke.mockResolvedValueOnce(undefined)
    const stop = await listenNativeMobileHandoff(onPending)
    const listenCall = modeMocks.tauriInvoke.mock.calls.findLast(([cmd]) => cmd === "mobile_handoff_listen")
    expect(listenCall?.[1]).toEqual({ channel: expect.any(FakeChannel) })
    const createdChannel = (listenCall?.[1] as { channel: FakeChannel }).channel
    createdChannel.onmessage()
    expect(onPending).toHaveBeenCalledTimes(1)

    stop()
    expect(modeMocks.tauriInvoke).toHaveBeenCalledWith("mobile_handoff_unlisten", {
      registrationId: 42,
    })
  })
})
