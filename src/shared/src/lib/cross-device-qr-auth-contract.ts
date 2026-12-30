import { z } from "zod";
import {
  QR_SIGNIN_CLIENT_TYPES,
  QR_SIGNIN_DEVICE_HINTS,
  QR_SIGNIN_PUBLIC_STATUSES,
  QR_SIGNIN_RISK_REASONS,
  QR_SIGNIN_SCANNER_CLIENT_TYPES,
  type QrSigninClientType,
  type QrSigninDeviceHint,
} from "./cross-device-qr-auth-values";
import {
  mobileHandoffPkceSchema,
  mobileHandoffSessionIdSchema,
} from "./mobile-handoff-contract";

export * from "./cross-device-qr-auth-values";
export * from "./mobile-handoff-contract";

const REVERSE_QR_TOKEN_RE = /^d_[A-Za-z0-9_-]{43}$/;
const TWO_DIGIT_CODE_RE = /^\d{2}$/;

// Reverse direction (Mobile -> Desktop/Web) schemas.
export const qrSigninSessionIdSchema = mobileHandoffSessionIdSchema;
export const qrSigninTokenSchema = z.string().regex(REVERSE_QR_TOKEN_RE);
export const qrSigninPkceSchema = mobileHandoffPkceSchema;
export const qrSigninChallengeCodeSchema = z.string().regex(TWO_DIGIT_CODE_RE);
export const qrSigninClientTypeSchema = z.enum(QR_SIGNIN_CLIENT_TYPES);
export const qrSigninScannerClientTypeSchema = z.enum(QR_SIGNIN_SCANNER_CLIENT_TYPES);
export const qrSigninDeviceHintSchema = z.enum(QR_SIGNIN_DEVICE_HINTS);
export const qrSigninPublicStatusSchema = z.enum(QR_SIGNIN_PUBLIC_STATUSES);
export const qrSigninRiskReasonSchema = z.enum(QR_SIGNIN_RISK_REASONS);

export const qrSigninCreateRequestSchema = z.strictObject({
  pkceChallenge: qrSigninPkceSchema,
  clientType: qrSigninClientTypeSchema,
  redirectPath: z.string().min(1).max(512).optional(),
});

export const qrSigninPollRequestSchema = z.strictObject({
  sessionId: qrSigninSessionIdSchema,
  pkceVerifier: qrSigninPkceSchema,
});

export const qrSigninCancelRequestSchema = z.strictObject({
  sessionId: qrSigninSessionIdSchema,
  pkceVerifier: qrSigninPkceSchema,
});

export const qrSigninScanRequestSchema = z.strictObject({
  qrToken: qrSigninTokenSchema,
  scannerClientType: qrSigninScannerClientTypeSchema,
});

export const qrSigninDecisionRequestSchema = z.union([
  z.strictObject({
    sessionId: qrSigninSessionIdSchema,
    action: z.literal("approve"),
    challengeCode: qrSigninChallengeCodeSchema.optional(),
  }),
  z.strictObject({
    sessionId: qrSigninSessionIdSchema,
    action: z.literal("reject"),
  }),
]);

// Reverse response contracts (unauthenticated /poll exposes zero scanner PII).
export type QrSigninCreateResponse = {
  sessionId: string;
  qrUrl: string;
  expiresAt: number;
  ttlMs: number;
};

export type QrSigninPollResponse =
  | { status: "pending"; expiresAt: number }
  | {
      status: "scanned";
      expiresAt: number;
      requireNumberMatch: boolean;
      challengeCode?: string;
    }
  | { status: "exchanging"; expiresAt: number }
  | { status: "authenticated"; redirectPath: string }
  | { status: "expired" | "rejected" | "cancelled" | "failed" };

export type QrSigninScanResponse = {
  sessionId: string;
  clientType: QrSigninClientType;
  deviceHint: QrSigninDeviceHint;
  locationHint: string | null;
  expiresAt: number;
  requireNumberMatch: boolean;
  numberChoices?: readonly [string, string, string];
};

export type QrSigninDecisionResponse =
  | { status: "approved"; expiresAt: number }
  | { status: "rejected" }
  | { status: "failed"; reason: "number_mismatch" };

export type QrSigninCancelResponse = {
  status: "cancelled" | "unchanged";
};
