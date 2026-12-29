import { describe, expect, it } from "vitest"
import {
  buildMobileHandoffOttAad,
  buildMobileHandoffQrUrl,
  computeEffectiveHandoffStatus,
  decryptMobileHandoffOtt,
  deriveCoarseDeviceHint,
  encryptMobileHandoffOtt,
  generateMobileHandoffSecret,
  generateSixDigitCode,
  hashMobileHandoffCode,
} from "./mobile-handoff"

const SECRET = "test-mobile-handoff-secret-0123456789"

describe("mobile handoff crypto and helpers", () => {
  it("generates high-entropy base64url secrets and 6-digit numeric codes", () => {
    const s1 = generateMobileHandoffSecret()
    const s2 = generateMobileHandoffSecret()
    expect(s1).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(s1).not.toBe(s2)

    for (let i = 0; i < 20; i += 1) {
      expect(generateSixDigitCode()).toMatch(/^\d{6}$/)
    }
  })

  it("hashes 6-digit codes with secret-keyed HMAC-SHA256", async () => {
    const h1 = await hashMobileHandoffCode("123456", SECRET)
    const h2 = await hashMobileHandoffCode("123456", SECRET)
    const hDiffCode = await hashMobileHandoffCode("654321", SECRET)
    const hDiffSecret = await hashMobileHandoffCode("123456", `${SECRET}-other`)

    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(h1).toBe(h2)
    expect(h1).not.toBe(hDiffCode)
    expect(h1).not.toBe(hDiffSecret)
  })

  it("encrypts and decrypts OTT with AES-256-GCM AAD binding and rejects tamper", async () => {
    const aad = buildMobileHandoffOttAad("sess_1", "user_1", "c".repeat(43))
    const plaintext = "ott_super_secret_token_0123456789abcdef"
    const ciphertext = await encryptMobileHandoffOtt(plaintext, SECRET, aad)

    expect(ciphertext).not.toContain(plaintext)
    await expect(decryptMobileHandoffOtt(ciphertext, SECRET, aad)).resolves.toBe(plaintext)

    // Wrong AAD, wrong secret, tampered body, malformed formats all fail closed.
    await expect(
      decryptMobileHandoffOtt(ciphertext, SECRET, buildMobileHandoffOttAad("sess_1", "user_2", "c".repeat(43))),
    ).resolves.toBeNull()
    await expect(decryptMobileHandoffOtt(ciphertext, "wrong-secret", aad)).resolves.toBeNull()
    const parts = ciphertext.split(".")
    const ct = parts[2]!
    const flipped = `${parts[0]}.${parts[1]}.${ct.startsWith("A") ? "B" : "A"}${ct.slice(1)}`
    await expect(decryptMobileHandoffOtt(flipped, SECRET, aad)).resolves.toBeNull()
    await expect(decryptMobileHandoffOtt("v2.abc.def", SECRET, aad)).resolves.toBeNull()
    await expect(decryptMobileHandoffOtt("v1.bad!.def", SECRET, aad)).resolves.toBeNull()
    await expect(decryptMobileHandoffOtt("v1.short.short", SECRET, aad)).resolves.toBeNull()
    await expect(decryptMobileHandoffOtt("v1.abcde.abcde", SECRET, aad)).resolves.toBeNull()
  })

  it("derives coarse non-PII device hints without leaking raw UA details", () => {
    expect(deriveCoarseDeviceHint(null)).toBe("Mobile device")
    expect(deriveCoarseDeviceHint("Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X)")).toBe("iPhone")
    expect(deriveCoarseDeviceHint("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)")).toBe("iPad")
    expect(
      deriveCoarseDeviceHint("Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari/537.36"),
    ).toBe("Android phone")
    expect(deriveCoarseDeviceHint("Mozilla/5.0 (Linux; Android 15; Tab S9) Safari/537.36")).toBe("Android tablet")
    expect(deriveCoarseDeviceHint("Mozilla/5.0 Safari/605.1.15")).toBe("Mobile browser")
    expect(deriveCoarseDeviceHint("CustomAgent/1.0")).toBe("Mobile device")
  })

  it("builds fragment QR URLs and computes effective expiration across scan and confirm windows", () => {
    const token = "t".repeat(43)
    expect(buildMobileHandoffQrUrl("https://alook.ai", token)).toBe(
      `https://alook.ai/sign-in/mobile#t=${token}`,
    )

    expect(
      computeEffectiveHandoffStatus({ status: "pending", expiresAt: 1000, confirmExpiresAt: null }, 999),
    ).toBe("pending")
    expect(
      computeEffectiveHandoffStatus({ status: "pending", expiresAt: 1000, confirmExpiresAt: null }, 1000),
    ).toBe("expired")
    expect(
      computeEffectiveHandoffStatus({ status: "scanned", expiresAt: 1000, confirmExpiresAt: 1500 }, 1200),
    ).toBe("scanned")
    expect(
      computeEffectiveHandoffStatus({ status: "scanned", expiresAt: 1000, confirmExpiresAt: 1500 }, 1500),
    ).toBe("expired")
    expect(
      computeEffectiveHandoffStatus({ status: "approved", expiresAt: 1000, confirmExpiresAt: null }, 1001),
    ).toBe("expired")
    expect(
      computeEffectiveHandoffStatus({ status: "rejected", expiresAt: 1000, confirmExpiresAt: 1500 }, 9999),
    ).toBe("rejected")
  })
})
