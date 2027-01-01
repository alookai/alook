import { z } from "zod";
import {
  OwnerDeviceCertSchema,
  OwnerIdStr,
  OwnerKeyIdSchema,
  OwnerLabelStr,
  OwnerNonceStr,
  OwnerPubKeySchema,
  OwnerSigSchema,
  OwnerTimestampMsSchema,
} from "./owner-auth-envelope";

export const OWNER_AUTH_BOT_ATTEST_DOMAIN = "alook-bot-cert-attest-v1\n";

const P256PointStr = z.string().regex(/^[A-Za-z0-9_-]{87}$/);
const HmacTagStr = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const OwnerDeviceRejectReasonSchema = z.enum([
  "denied", "cancelled", "expired", "revoked", "invalid", "wrong_code", "too_many_attempts",
]);

export const OwnerBotCertMachineFrameSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("owner:bot_cert_renew"),
    requestId: OwnerIdStr,
    currentCert: OwnerDeviceCertSchema,
    renewPopSig: OwnerSigSchema,
    iat: OwnerTimestampMsSchema,
    nonce: OwnerNonceStr,
  }),
  z.strictObject({
    type: z.literal("owner:bot_cert_submit"),
    requestId: OwnerIdStr,
    devicePubKey: OwnerPubKeySchema,
    deviceKeyId: OwnerKeyIdSchema,
    deviceLabel: OwnerLabelStr,
    pakeB: P256PointStr,
    confirmB: HmacTagStr,
  }),
]);
export type OwnerBotCertMachineFrame = z.infer<typeof OwnerBotCertMachineFrameSchema>;

export const OwnerBotCertHostCommandSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("owner:bot_cert_challenge"),
    requestId: OwnerIdStr,
    ownerRootPubKey: OwnerPubKeySchema,
    rootKeyId: OwnerKeyIdSchema,
    pakeA: P256PointStr,
    deviceLabel: OwnerLabelStr.optional(),
  }),
  z.strictObject({
    type: z.literal("owner:bot_cert_install"),
    requestId: OwnerIdStr,
    cert: OwnerDeviceCertSchema,
    confirmA: HmacTagStr.optional(),
  }),
  z.strictObject({
    type: z.literal("owner:bot_cert_reject"),
    requestId: OwnerIdStr,
    reason: OwnerDeviceRejectReasonSchema.optional(),
    attemptsLeft: z.number().int().min(0).max(3).optional(),
  }),
]);
export type OwnerBotCertHostCommand = z.infer<typeof OwnerBotCertHostCommandSchema>;
export type OwnerBotCertChallengeHostCommand = Extract<OwnerBotCertHostCommand, { type: "owner:bot_cert_challenge" }>;
export type OwnerBotCertInstallHostCommand = Extract<OwnerBotCertHostCommand, { type: "owner:bot_cert_install" }>;
export type OwnerBotCertRejectHostCommand = Extract<OwnerBotCertHostCommand, { type: "owner:bot_cert_reject" }>;
