import { describe, expect, it } from "vitest"
import {
  buildCrossDeviceQrUrl,
  buildNumberMatchChoices,
  buildQrSigninOttAad,
  decryptQrAuthOtt,
  deriveRequesterDeviceHint,
  encryptQrAuthOtt,
  extractEdgeGeoContext,
  generateQrSigninToken,
  generateTwoDigitChallenge,
  MOBILE_HANDOFF_OTT_DOMAIN,
  QR_SIGNIN_OTT_DOMAIN,
} from "./cross-device-qr-auth"

const SECRET = "cross-device-qr-auth-test-secret-0123456789"

describe("cross-device QR auth service helpers", () => {
  it("generates d_-prefixed reverse tokens, URLs, and 3 distinct 2-digit number choices", () => {
    const token = generateQrSigninToken()
    expect(token).toMatch(/^d_[A-Za-z0-9_-]{43}$/)
    expect(buildCrossDeviceQrUrl("https://alook.ai", token)).toBe(
      `https://alook.ai/sign-in/mobile#t=${token}`,
    )

    for (let i = 0; i < 20; i += 1) {
      const code = generateTwoDigitChallenge()
      expect(code).toMatch(/^\d{2}$/)
      const choices = buildNumberMatchChoices(code)
      expect(choices).toHaveLength(3)
      expect(new Set(choices).size).toBe(3)
      expect(choices).toContain(code)
      for (const c of choices) expect(c).toMatch(/^\d{2}$/)
    }
  })

  it("enforces strict AES-256-GCM domain separation and AAD binding between forward and reverse flows", async () => {
    const aad = buildQrSigninOttAad("sess_1", "user_1", "c".repeat(43))
    const ott = "ott_reverse_qr_secret_0123456789abcdef"
    const ciphertext = await encryptQrAuthOtt(ott, SECRET, QR_SIGNIN_OTT_DOMAIN, aad)

    expect(ciphertext).not.toContain(ott)
    await expect(
      decryptQrAuthOtt(ciphertext, SECRET, QR_SIGNIN_OTT_DOMAIN, aad),
    ).resolves.toBe(ott)

    // Cross-domain decrypt must fail closed.
    await expect(
      decryptQrAuthOtt(ciphertext, SECRET, MOBILE_HANDOFF_OTT_DOMAIN, aad),
    ).resolves.toBeNull()
    // Wrong AAD, wrong secret, and malformed envelopes fail closed.
    await expect(
      decryptQrAuthOtt(
        ciphertext,
        SECRET,
        QR_SIGNIN_OTT_DOMAIN,
        buildQrSigninOttAad("sess_1", "user_2", "c".repeat(43)),
      ),
    ).resolves.toBeNull()
    await expect(
      decryptQrAuthOtt(ciphertext, "other-secret", QR_SIGNIN_OTT_DOMAIN, aad),
    ).resolves.toBeNull()
    await expect(
      decryptQrAuthOtt("v2.abc.def", SECRET, QR_SIGNIN_OTT_DOMAIN, aad),
    ).resolves.toBeNull()
  })

  it("derives allowlisted desktop and browser requester device hints", () => {
    const cases: Array<[string | null, "desktop" | "web", string]> = [
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0)", "desktop", "Alook Desktop (macOS)"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "desktop", "Alook Desktop (Windows)"],
      ["Mozilla/5.0 (X11; Linux x86_64)", "desktop", "Alook Desktop (Linux)"],
      [null, "desktop", "Alook Desktop"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Edg/131.0", "web", "Edge (macOS)"],
      ["Mozilla/5.0 (Windows NT 10.0) Edg/131.0", "web", "Edge (Windows)"],
      ["Mozilla/5.0 (X11; Linux x86_64) Edg/131.0", "web", "Edge (Linux)"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Firefox/133.0", "web", "Firefox (macOS)"],
      ["Mozilla/5.0 (Windows NT 10.0) Firefox/133.0", "web", "Firefox (Windows)"],
      ["Mozilla/5.0 (X11; Linux x86_64) Firefox/133.0", "web", "Firefox (Linux)"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Chrome/131.0", "web", "Chrome (macOS)"],
      ["Mozilla/5.0 (Windows NT 10.0) Chrome/131.0", "web", "Chrome (Windows)"],
      ["Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0", "web", "Chrome (Linux)"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 15_0) Safari/605.1.15", "web", "Safari (macOS)"],
      ["CustomClient/1.0", "web", "Desktop browser"],
    ]
    for (const [ua, clientType, expected] of cases) {
      expect(deriveRequesterDeviceHint(ua, clientType)).toBe(expected)
    }
  })

  it("extracts Cloudflare request.cf geo with SHA-256 city/ASN hashes and cf-ipcountry fallback", async () => {
    const reqWithCf = {
      headers: new Headers(),
      cf: { country: "us", city: "San\tFrancisco\n", asn: 13335 },
    }
    const geo = await extractEdgeGeoContext(reqWithCf)
    expect(geo.locationHint).toBe("San Francisco, US")
    expect(geo.fingerprint.country).toBe("US")
    expect(geo.fingerprint.cityHash).toMatch(/^[0-9a-f]{64}$/)
    expect(geo.fingerprint.asnHash).toMatch(/^[0-9a-f]{64}$/)

    const reqStringAsn = {
      headers: new Headers(),
      cf: { country: "JP", city: "Tokyo", asn: "2516" },
    }
    const geo2 = await extractEdgeGeoContext(reqStringAsn)
    expect(geo2.locationHint).toBe("Tokyo, JP")
    expect(geo2.fingerprint.asnHash).toMatch(/^[0-9a-f]{64}$/)
    expect(geo2.fingerprint.cityHash).not.toBe(geo.fingerprint.cityHash)

    const reqHeaderFallback = {
      headers: new Headers({ "cf-ipcountry": "de" }),
    }
    const geo3 = await extractEdgeGeoContext(reqHeaderFallback)
    expect(geo3).toEqual({
      fingerprint: { country: "DE", cityHash: null, asnHash: null },
      locationHint: "DE",
    })

    const reqMissing = { headers: new Headers() }
    const geo4 = await extractEdgeGeoContext(reqMissing)
    expect(geo4).toEqual({
      fingerprint: { country: null, cityHash: null, asnHash: null },
      locationHint: null,
    })
  })
})
