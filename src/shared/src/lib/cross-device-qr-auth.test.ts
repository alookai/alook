import { describe, expect, it } from "vitest";
import {
  computeQrCertReqMac,
  computeQrCertRespMac,
  verifyQrCertMac,
} from "../contracts/owner-auth-contract";
import {
  MOBILE_HANDOFF_SCAN_TTL_MS,
  QR_SIGNIN_CONFIRM_GRACE_MS,
  QR_SIGNIN_MAX_LIFETIME_MS,
  QR_SIGNIN_SCAN_TTL_MS,
  QR_SIGNIN_TOKEN_PREFIX,
  classifyCrossDeviceQrToken,
  computeEffectiveQrAuthStatus,
  evaluateQrScanRisk,
  qrSigninCancelRequestSchema,
  qrSigninCreateRequestSchema,
  qrSigninDecisionRequestSchema,
  qrSigninPollRequestSchema,
  qrSigninScanRequestSchema,
} from "./cross-device-qr-auth-contract";
import {
  mobileHandoffClaimRequestSchema,
  mobileHandoffDecisionRequestSchema,
  mobileHandoffExchangeRequestSchema,
  mobileHandoffStatusRequestSchema,
} from "./mobile-handoff-contract";

const NOW = 1_790_000_000_000;
const SESSION_ID = "qrsignin_session_1234567890ab";
const BASE64URL_43 = "A".repeat(43);
const REVERSE_TOKEN = `${QR_SIGNIN_TOKEN_PREFIX}${BASE64URL_43}`;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

describe("cross-device QR auth values, risk scoring, and contracts", () => {
  it("classifies forward 43-char and reverse d_-prefixed 45-char tokens disjointly", () => {
    expect(classifyCrossDeviceQrToken(BASE64URL_43)).toEqual({
      direction: "desktop_to_mobile",
      token: BASE64URL_43,
    });
    expect(classifyCrossDeviceQrToken(` ${REVERSE_TOKEN} `)).toEqual({
      direction: "mobile_to_desktop",
      token: REVERSE_TOKEN,
    });

    // Rejects wrong lengths, wrong prefixes, and invalid characters.
    expect(classifyCrossDeviceQrToken("")).toBeNull();
    expect(classifyCrossDeviceQrToken("d_short")).toBeNull();
    expect(classifyCrossDeviceQrToken(`d_${"A".repeat(41)}`)).toEqual({
      direction: "desktop_to_mobile",
      token: `d_${"A".repeat(41)}`,
    });
    expect(classifyCrossDeviceQrToken(`x_${BASE64URL_43}`)).toBeNull();
    expect(classifyCrossDeviceQrToken(`${REVERSE_TOKEN}!`)).toBeNull();
    expect(classifyCrossDeviceQrToken("A".repeat(44))).toBeNull();
  });

  it("computes effective status across 90s+30s reverse and 60s+30s forward windows", () => {
    expect(QR_SIGNIN_SCAN_TTL_MS).toBe(90_000);
    expect(QR_SIGNIN_CONFIRM_GRACE_MS).toBe(30_000);
    expect(QR_SIGNIN_MAX_LIFETIME_MS).toBe(120_000);
    expect(MOBILE_HANDOFF_SCAN_TTL_MS).toBe(60_000);

    expect(
      computeEffectiveQrAuthStatus({ status: "pending", expiresAt: NOW + 1_000, confirmExpiresAt: null }, NOW),
    ).toBe("pending");
    expect(
      computeEffectiveQrAuthStatus({ status: "pending", expiresAt: NOW, confirmExpiresAt: null }, NOW),
    ).toBe("expired");
    expect(
      computeEffectiveQrAuthStatus({ status: "scanned", expiresAt: NOW - 5_000, confirmExpiresAt: NOW + 5_000 }, NOW),
    ).toBe("scanned");
    expect(
      computeEffectiveQrAuthStatus({ status: "approved", expiresAt: NOW - 5_000, confirmExpiresAt: NOW }, NOW),
    ).toBe("expired");
    expect(
      computeEffectiveQrAuthStatus({ status: "exchanging", expiresAt: NOW + 1_000, confirmExpiresAt: null }, NOW),
    ).toBe("exchanging");
    expect(
      computeEffectiveQrAuthStatus({ status: "consumed", expiresAt: NOW - 10_000, confirmExpiresAt: NOW - 5_000 }, NOW),
    ).toBe("consumed");
    expect(
      computeEffectiveQrAuthStatus({ status: "failed", expiresAt: NOW - 10_000, confirmExpiresAt: null }, NOW),
    ).toBe("failed");
  });

  it("evaluates all 5 risk-adaptive buckets accurately and fails closed in production", () => {
    // 1. same_network: same country + same ASN hash -> 1-tap confirm
    expect(
      evaluateQrScanRisk({
        requester: { country: "us", cityHash: HASH_A, asnHash: HASH_A },
        scanner: { country: "US", cityHash: HASH_B, asnHash: HASH_A },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: false, riskReason: "same_network" });

    // 2. same_city: same country + different ASN + same city hash -> 1-tap confirm (5G vs Wi-Fi same city)
    expect(
      evaluateQrScanRisk({
        requester: { country: "US", cityHash: HASH_A, asnHash: HASH_A },
        scanner: { country: "US", cityHash: HASH_A, asnHash: HASH_B },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: false, riskReason: "same_city" });

    // 3. country_mismatch -> 2-digit match
    expect(
      evaluateQrScanRisk({
        requester: { country: "US", cityHash: HASH_A, asnHash: HASH_A },
        scanner: { country: "JP", cityHash: HASH_A, asnHash: HASH_A },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: true, riskReason: "country_mismatch" });

    // 4. city_asn_mismatch: different city + different ASN, OR missing cf.city + different cf.asn -> 2-digit match
    expect(
      evaluateQrScanRisk({
        requester: { country: "US", cityHash: HASH_A, asnHash: HASH_A },
        scanner: { country: "US", cityHash: HASH_B, asnHash: HASH_B },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: true, riskReason: "city_asn_mismatch" });
    expect(
      evaluateQrScanRisk({
        requester: { country: "US", cityHash: null, asnHash: HASH_A },
        scanner: { country: "US", cityHash: null, asnHash: HASH_B },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: true, riskReason: "city_asn_mismatch" });

    // 5. geo_unavailable: fail closed in prod, allow in dev or self-hosted
    expect(
      evaluateQrScanRisk({
        requester: { country: null, cityHash: null, asnHash: null },
        scanner: { country: "US", cityHash: HASH_A, asnHash: HASH_A },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: true, riskReason: "geo_unavailable" });
    expect(
      evaluateQrScanRisk({
        requester: { country: "INVALID", cityHash: "bad", asnHash: "bad" },
        scanner: { country: "US", cityHash: HASH_A, asnHash: HASH_A },
        isProduction: true,
      }),
    ).toEqual({ requireNumberMatch: true, riskReason: "geo_unavailable" });
    expect(
      evaluateQrScanRisk({
        requester: { country: null },
        scanner: { country: null },
        isProduction: false,
      }),
    ).toEqual({ requireNumberMatch: false, riskReason: "geo_unavailable" });
    expect(
      evaluateQrScanRisk({
        requester: { country: null },
        scanner: { country: null },
        isProduction: true,
        isSelfHosted: true,
      }),
    ).toEqual({ requireNumberMatch: false, riskReason: "geo_unavailable" });
  });

  it("validates strict reverse QR sign-in and N-1 forward schemas", () => {
    expect(
      qrSigninCreateRequestSchema.safeParse({
        pkceChallenge: BASE64URL_43,
        clientType: "desktop",
        redirectPath: "/c/me",
      }).success,
    ).toBe(true);
    expect(
      qrSigninCreateRequestSchema.safeParse({
        pkceChallenge: BASE64URL_43,
        clientType: "desktop",
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      qrSigninPollRequestSchema.safeParse({ sessionId: SESSION_ID, pkceVerifier: BASE64URL_43 }).success,
    ).toBe(true);
    expect(
      qrSigninCancelRequestSchema.safeParse({ sessionId: SESSION_ID, pkceVerifier: BASE64URL_43 }).success,
    ).toBe(true);
    expect(
      qrSigninScanRequestSchema.safeParse({ qrToken: REVERSE_TOKEN, scannerClientType: "mobile_app" }).success,
    ).toBe(true);
    expect(
      qrSigninScanRequestSchema.safeParse({ qrToken: BASE64URL_43, scannerClientType: "mobile_app" }).success,
    ).toBe(false);

    expect(
      qrSigninDecisionRequestSchema.safeParse({ sessionId: SESSION_ID, action: "approve" }).success,
    ).toBe(true);
    expect(
      qrSigninDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "approve",
        challengeCode: "07",
      }).success,
    ).toBe(true);
    expect(
      qrSigninDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "approve",
        challengeCode: "7",
      }).success,
    ).toBe(false);
    expect(
      qrSigninDecisionRequestSchema.safeParse({ sessionId: SESSION_ID, action: "reject" }).success,
    ).toBe(true);
    expect(
      qrSigninDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "reject",
        challengeCode: "07",
      }).success,
    ).toBe(false);

    // N-1 mobile-handoff shim schemas still parse identically.
    expect(mobileHandoffStatusRequestSchema.safeParse({ sessionId: SESSION_ID }).success).toBe(true);
    expect(
      mobileHandoffClaimRequestSchema.safeParse({ qrToken: BASE64URL_43, claimChallenge: BASE64URL_43 }).success,
    ).toBe(true);
    expect(
      mobileHandoffDecisionRequestSchema.safeParse({ sessionId: SESSION_ID, action: "approve" }).success,
    ).toBe(true);
    expect(
      mobileHandoffExchangeRequestSchema.safeParse({ claimId: SESSION_ID, claimVerifier: BASE64URL_43 }).success,
    ).toBe(true);

    // Optional Trusted Device cert piggyback fields:
    // - Forward claim requires qrToken + all 3 of (devicePubKey, deviceLabel, reqMac); forbidden on 6-digit code.
    // - Reverse create never accepts devicePubKey/deviceLabel (strictly out-of-band #fragment).
    // - Decision deviceCertBundle requires respMac and is approve-only.
    const validBundle = {
      ownerRootPubKey: BASE64URL_43,
      minRevocationRev: 2,
      respMac: "m".repeat(43),
      cert: {
        v: 1,
        ownerUserId: "human_1",
        deviceKeyId: "k".repeat(22),
        devicePubKey: BASE64URL_43,
        deviceLabel: "Safari on iPhone",
        allowedScopes: "all_delegatable",
        issuedAt: 1_000,
        expiresAt: 2_000,
        enrolledAt: 1_000,
        maxLifetimeExp: 3_000,
        issuerKeyId: "r".repeat(22),
        issuerSig: "s".repeat(86),
      },
    };
    expect(
      mobileHandoffClaimRequestSchema.safeParse({
        qrToken: BASE64URL_43,
        claimChallenge: BASE64URL_43,
        devicePubKey: BASE64URL_43,
        deviceLabel: "Safari on iPhone",
        reqMac: "m".repeat(43),
      }).success,
    ).toBe(true);
    expect(
      mobileHandoffClaimRequestSchema.safeParse({
        qrToken: BASE64URL_43,
        claimChallenge: BASE64URL_43,
        devicePubKey: BASE64URL_43,
        deviceLabel: "Safari on iPhone",
      }).success,
    ).toBe(false);
    expect(
      mobileHandoffClaimRequestSchema.safeParse({
        code: "123456",
        claimChallenge: BASE64URL_43,
        devicePubKey: BASE64URL_43,
        deviceLabel: "Safari on iPhone",
        reqMac: "m".repeat(43),
      }).success,
    ).toBe(false);
    expect(
      qrSigninCreateRequestSchema.safeParse({
        pkceChallenge: BASE64URL_43,
        clientType: "web",
        devicePubKey: BASE64URL_43,
        deviceLabel: "Chrome on Mac",
      }).success,
    ).toBe(false);
    expect(
      mobileHandoffDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "approve",
        deviceCertBundle: validBundle,
      }).success,
    ).toBe(true);
    const { respMac: _dropMac, ...bundleNoMac } = validBundle;
    expect(
      mobileHandoffDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "approve",
        deviceCertBundle: bundleNoMac,
      }).success,
    ).toBe(false);
    expect(
      mobileHandoffDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "reject",
        deviceCertBundle: validBundle,
      }).success,
    ).toBe(false);
    expect(
      qrSigninDecisionRequestSchema.safeParse({
        sessionId: SESSION_ID,
        action: "approve",
        deviceCertBundle: validBundle,
      }).success,
    ).toBe(false);
  });

  it("computes and verifies domain-separated HMAC-SHA256 MACs for QR device cert binding", async () => {
    const secretA = "S".repeat(43);
    const secretB = "T".repeat(43);
    const reqMac = await computeQrCertReqMac(secretA, {
      qrToken: BASE64URL_43,
      devicePubKey: "D".repeat(43),
      deviceLabel: "Safari on iPhone",
    });
    expect(reqMac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verifyQrCertMac(reqMac, reqMac)).toBe(true);
    expect(verifyQrCertMac(reqMac, "X".repeat(43))).toBe(false);
    expect(verifyQrCertMac(reqMac, "short")).toBe(false);

    const swappedPubMac = await computeQrCertReqMac(secretA, {
      qrToken: BASE64URL_43,
      devicePubKey: "E".repeat(43),
      deviceLabel: "Safari on iPhone",
    });
    expect(verifyQrCertMac(reqMac, swappedPubMac)).toBe(false);
    const wrongSecretMac = await computeQrCertReqMac(secretB, {
      qrToken: BASE64URL_43,
      devicePubKey: "D".repeat(43),
      deviceLabel: "Safari on iPhone",
    });
    expect(verifyQrCertMac(reqMac, wrongSecretMac)).toBe(false);

    const respMac = await computeQrCertRespMac(secretA, {
      qrToken: BASE64URL_43,
      ownerRootPubKey: "R".repeat(43),
      ownerUserId: "human_1",
      devicePubKey: "D".repeat(43),
      minRevocationRev: 2,
    });
    expect(respMac).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(respMac).not.toBe(reqMac);
    const fakeRootMac = await computeQrCertRespMac(secretA, {
      qrToken: BASE64URL_43,
      ownerRootPubKey: "F".repeat(43),
      ownerUserId: "human_1",
      devicePubKey: "D".repeat(43),
      minRevocationRev: 2,
    });
    expect(verifyQrCertMac(respMac, fakeRootMac)).toBe(false);
    const crossAccountMac = await computeQrCertRespMac(secretA, {
      qrToken: BASE64URL_43,
      ownerRootPubKey: "R".repeat(43),
      ownerUserId: "human_2",
      devicePubKey: "D".repeat(43),
      minRevocationRev: 2,
    });
    expect(verifyQrCertMac(respMac, crossAccountMac)).toBe(false);
    const inflatedRevMac = await computeQrCertRespMac(secretA, {
      qrToken: BASE64URL_43,
      ownerRootPubKey: "R".repeat(43),
      ownerUserId: "human_1",
      devicePubKey: "D".repeat(43),
      minRevocationRev: 999_999,
    });
    expect(verifyQrCertMac(respMac, inflatedRevMac)).toBe(false);
  });
});
