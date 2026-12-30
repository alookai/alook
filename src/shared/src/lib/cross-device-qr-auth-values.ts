// Browser-safe, zero-zod primitives for unified cross-device QR authentication
// (Desktop/Web -> Mobile handoff and Mobile -> Desktop/Web QR sign-in).

export const CROSS_DEVICE_QR_LANDING_PATH = "/sign-in/mobile";
export const CROSS_DEVICE_QR_MAX_FAILED_ATTEMPTS = 5;

export const QR_SIGNIN_SCAN_TTL_MS = 90_000;
export const QR_SIGNIN_CONFIRM_GRACE_MS = 30_000;
export const QR_SIGNIN_MAX_LIFETIME_MS = QR_SIGNIN_SCAN_TTL_MS + QR_SIGNIN_CONFIRM_GRACE_MS;
export const QR_SIGNIN_MAX_FAILED_ATTEMPTS = CROSS_DEVICE_QR_MAX_FAILED_ATTEMPTS;
export const QR_SIGNIN_TOKEN_PREFIX = "d_";
export const QR_SIGNIN_NUMBER_MATCH_CHOICE_COUNT = 3;

export const CROSS_DEVICE_QR_DIRECTIONS = [
  "desktop_to_mobile",
  "mobile_to_desktop",
] as const;
export type CrossDeviceQrDirection = (typeof CROSS_DEVICE_QR_DIRECTIONS)[number];

export const QR_SIGNIN_STORED_STATUSES = [
  "pending",
  "scanned",
  "approved",
  "exchanging",
  "consumed",
  "rejected",
  "cancelled",
  "failed",
] as const;
export type QrSigninStatus = (typeof QR_SIGNIN_STORED_STATUSES)[number];

export const QR_SIGNIN_PUBLIC_STATUSES = [
  ...QR_SIGNIN_STORED_STATUSES,
  "expired",
] as const;
export type QrSigninPublicStatus = (typeof QR_SIGNIN_PUBLIC_STATUSES)[number];

export const QR_SIGNIN_CLIENT_TYPES = ["desktop", "web"] as const;
export type QrSigninClientType = (typeof QR_SIGNIN_CLIENT_TYPES)[number];

export const QR_SIGNIN_SCANNER_CLIENT_TYPES = ["mobile_app", "mobile_web"] as const;
export type QrSigninScannerClientType = (typeof QR_SIGNIN_SCANNER_CLIENT_TYPES)[number];

export const QR_SIGNIN_RISK_REASONS = [
  "same_network",
  "same_city",
  "country_mismatch",
  "city_asn_mismatch",
  "geo_unavailable",
] as const;
export type QrSigninRiskReason = (typeof QR_SIGNIN_RISK_REASONS)[number];

export const QR_SIGNIN_DEVICE_HINTS = [
  "Alook Desktop (macOS)",
  "Alook Desktop (Windows)",
  "Alook Desktop (Linux)",
  "Alook Desktop",
  "Chrome (macOS)",
  "Chrome (Windows)",
  "Chrome (Linux)",
  "Safari (macOS)",
  "Firefox (macOS)",
  "Firefox (Windows)",
  "Firefox (Linux)",
  "Edge (macOS)",
  "Edge (Windows)",
  "Edge (Linux)",
  "Desktop browser",
] as const;
export type QrSigninDeviceHint = (typeof QR_SIGNIN_DEVICE_HINTS)[number];

export interface ClassifiedCrossDeviceQrToken {
  direction: CrossDeviceQrDirection;
  token: string;
}

export interface QrSigninGeoFingerprint {
  country?: string | null;
  cityHash?: string | null;
  asnHash?: string | null;
}

export interface QrSigninRiskEvaluation {
  requireNumberMatch: boolean;
  riskReason: QrSigninRiskReason;
}

const FORWARD_QR_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const REVERSE_QR_TOKEN_RE = /^d_[A-Za-z0-9_-]{43}$/;
const ISO_COUNTRY_RE = /^[A-Z]{2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function classifyCrossDeviceQrToken(raw: string): ClassifiedCrossDeviceQrToken | null {
  const token = raw.trim();
  if (REVERSE_QR_TOKEN_RE.test(token)) {
    return { direction: "mobile_to_desktop", token };
  }
  if (FORWARD_QR_TOKEN_RE.test(token)) {
    return { direction: "desktop_to_mobile", token };
  }
  return null;
}

export function computeEffectiveQrAuthStatus<T extends string>(
  row: {
    status: T;
    expiresAt: number;
    confirmExpiresAt: number | null;
  },
  now = Date.now(),
): T | "expired" {
  if (row.status === "pending") {
    return row.expiresAt <= now ? "expired" : row.status;
  }
  if (row.status === "scanned" || row.status === "approved" || row.status === "exchanging") {
    return (row.confirmExpiresAt ?? row.expiresAt) <= now ? "expired" : row.status;
  }
  return row.status;
}

function normalizeIsoCountry(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return ISO_COUNTRY_RE.test(upper) ? upper : null;
}

function normalizeSha256Hex(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  return SHA256_HEX_RE.test(lower) ? lower : null;
}

export function evaluateQrScanRisk(input: {
  requester: QrSigninGeoFingerprint;
  scanner: QrSigninGeoFingerprint;
  isProduction: boolean;
  isSelfHosted?: boolean;
}): QrSigninRiskEvaluation {
  const reqCountry = normalizeIsoCountry(input.requester.country);
  const scanCountry = normalizeIsoCountry(input.scanner.country);
  if (!reqCountry || !scanCountry) {
    return {
      requireNumberMatch: input.isProduction && !input.isSelfHosted,
      riskReason: "geo_unavailable",
    };
  }
  if (reqCountry !== scanCountry) {
    return { requireNumberMatch: true, riskReason: "country_mismatch" };
  }

  const reqAsn = normalizeSha256Hex(input.requester.asnHash);
  const scanAsn = normalizeSha256Hex(input.scanner.asnHash);
  if (reqAsn && scanAsn && reqAsn === scanAsn) {
    return { requireNumberMatch: false, riskReason: "same_network" };
  }

  const reqCity = normalizeSha256Hex(input.requester.cityHash);
  const scanCity = normalizeSha256Hex(input.scanner.cityHash);
  if (reqCity && scanCity && reqCity === scanCity) {
    return { requireNumberMatch: false, riskReason: "same_city" };
  }

  return { requireNumberMatch: true, riskReason: "city_asn_mismatch" };
}
