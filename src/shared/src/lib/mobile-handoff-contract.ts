import { z } from "zod";
import {
  OWNER_ED25519_PUBKEY_RE,
  OWNER_QR_MAC_RE,
  OwnerDeviceCertSchema,
} from "../contracts/owner-auth-contract";

export const MOBILE_HANDOFF_SCAN_TTL_MS = 60_000;
export const MOBILE_HANDOFF_CONFIRM_GRACE_MS = 30_000;
export const MOBILE_HANDOFF_MAX_FAILED_ATTEMPTS = 5;
export const MOBILE_HANDOFF_LANDING_PATH = "/sign-in/mobile";

export const MOBILE_HANDOFF_DEVICE_HINTS = [
  "iPhone",
  "iPad",
  "Android phone",
  "Android tablet",
  "Mobile browser",
  "Mobile device",
] as const;

export const MOBILE_HANDOFF_PUBLIC_STATUSES = [
  "pending",
  "scanned",
  "approved",
  "exchanging",
  "consumed",
  "rejected",
  "cancelled",
  "replaced",
  "failed",
  "expired",
] as const;

const SESSION_ID_RE = /^[A-Za-z0-9_-]{22,64}$/;
const BASE64URL_32_BYTES_RE = /^[A-Za-z0-9_-]{43}$/;
const SIX_DIGIT_CODE_RE = /^\d{6}$/;

export const mobileHandoffSessionIdSchema = z.string().regex(SESSION_ID_RE);
export const mobileHandoffQrTokenSchema = z.string().regex(BASE64URL_32_BYTES_RE);
export const mobileHandoffCodeSchema = z.string().regex(SIX_DIGIT_CODE_RE);
export const mobileHandoffPkceSchema = z.string().regex(BASE64URL_32_BYTES_RE);
export const mobileHandoffDeviceHintSchema = z.enum(MOBILE_HANDOFF_DEVICE_HINTS);
export const mobileHandoffPublicStatusSchema = z.enum(MOBILE_HANDOFF_PUBLIC_STATUSES);

const qrAuthDevicePubKeySchema = z.string().regex(OWNER_ED25519_PUBKEY_RE);
const qrAuthDeviceLabelSchema = z.string().trim().min(1).max(120);
const qrAuthMacSchema = z.string().regex(OWNER_QR_MAC_RE);

export const qrAuthDeviceCertRequestSchema = z.strictObject({
  devicePubKey: qrAuthDevicePubKeySchema,
  deviceLabel: qrAuthDeviceLabelSchema,
  reqMac: qrAuthMacSchema,
});
export type QrAuthDeviceCertRequest = z.infer<typeof qrAuthDeviceCertRequestSchema>;

export const qrAuthDeviceCertBundleSchema = z.strictObject({
  cert: OwnerDeviceCertSchema,
  ownerRootPubKey: qrAuthDevicePubKeySchema,
  minRevocationRev: z.number().int().nonnegative().optional(),
  respMac: qrAuthMacSchema,
});
export type QrAuthDeviceCertBundle = z.infer<typeof qrAuthDeviceCertBundleSchema>;

export type MobileHandoffDeviceHint = z.infer<typeof mobileHandoffDeviceHintSchema>;
export type MobileHandoffPublicStatus = z.infer<typeof mobileHandoffPublicStatusSchema>;

export const mobileHandoffStatusRequestSchema = z.strictObject({
  sessionId: mobileHandoffSessionIdSchema,
});

const optionalDeviceCertFields = {
  devicePubKey: qrAuthDevicePubKeySchema.optional(),
  deviceLabel: qrAuthDeviceLabelSchema.optional(),
  reqMac: qrAuthMacSchema.optional(),
};

export const mobileHandoffClaimRequestSchema = z.union([
  z.strictObject({
    qrToken: mobileHandoffQrTokenSchema,
    claimChallenge: mobileHandoffPkceSchema,
    sessionId: mobileHandoffSessionIdSchema.optional(),
    ...optionalDeviceCertFields,
  }),
  z.strictObject({
    code: mobileHandoffCodeSchema,
    claimChallenge: mobileHandoffPkceSchema,
    sessionId: mobileHandoffSessionIdSchema.optional(),
  }),
]).refine(
  (d) => {
    if (!("qrToken" in d)) return true;
    const count = Number(d.devicePubKey !== undefined)
      + Number(d.deviceLabel !== undefined)
      + Number(d.reqMac !== undefined);
    return count === 0 || count === 3;
  },
  "devicePubKey, deviceLabel, and reqMac must be provided together",
);

export const mobileHandoffDecisionRequestSchema = z.union([
  z.strictObject({
    sessionId: mobileHandoffSessionIdSchema,
    action: z.literal("approve"),
    deviceCertBundle: qrAuthDeviceCertBundleSchema.optional(),
  }),
  z.strictObject({
    sessionId: mobileHandoffSessionIdSchema,
    action: z.literal("reject"),
  }),
]);

export const mobileHandoffExchangeRequestSchema = z.strictObject({
  claimId: mobileHandoffSessionIdSchema,
  claimVerifier: mobileHandoffPkceSchema,
});
