import { z } from "zod";

export const OWNER_SIG_VERIFY_CAPABILITY = "owner-sig-v1";
export const OWNER_SIG_ENFORCED_CAPABILITY = "owner-sig-enforced-v1";
export const OWNER_MSG_SIG_CAPABILITY = "owner-msg-sig-v1";
export const OWNER_BOT_CERT_CAPABILITY = "owner-bot-cert-v1";
export const OWNER_AUTH_CAPABILITY_HEADER = "x-alook-owner-auth-v1";

export const OWNER_AUTH_CTRL_DOMAIN = "alook-owner-ctrl-v1\n";
export const OWNER_AUTH_CERT_DOMAIN = "alook-owner-cert-v1\n";
export const OWNER_AUTH_REVOKE_DOMAIN = "alook-owner-revoke-v1\n";
export const OWNER_AUTH_MSG_DOMAIN = "alook-owner-msg-v1\n";
export const OWNER_AUTH_RENEW_DOMAIN = "alook-owner-renew-v1\n";
export const OWNER_MESSAGE_AUTH_EMBED_KIND = "owner_message_auth" as const;
export const OWNER_UNVERIFIED_TAG = "[UNVERIFIED]" as const;

export const OWNER_AUTH_EPHEMERAL_MAX_TTL_MS = 120_000;
export const OWNER_AUTH_CLOCK_SKEW_MS = 5 * 60_000;
export const OWNER_DEVICE_CERT_MAX_TTL_MS = 30 * 86_400_000;
export const OWNER_DEVICE_MAX_LIFETIME_MS = 90 * 86_400_000;
export const OWNER_REVOCATION_MAX_TTL_MS = 30 * 86_400_000;

export const OWNER_AUTH_SCOPES = [
  "pii:manage", "accounts:manage", "email:approve_send", "email:connect", "im:qr_start", "im:policy",
  "local_clones:teardown_remote", "local_triggers:manage", "bot:bind", "bot:delete", "bot:message",
  "diagnostics:collect", "machine:delete", "machine:update", "message:send", "owner:rebind", "owner:inventory",
] as const;
export const OwnerAuthScopeSchema = z.enum(OWNER_AUTH_SCOPES);
export type OwnerAuthScope = z.infer<typeof OwnerAuthScopeSchema>;

const OWNER_BOT_MESSAGE_SCOPE = "bot:message" as const;
export const OWNER_ROOT_ONLY_SCOPES = ["owner:rebind", "owner:inventory"] as const;
const OwnerDelegatableScopeSchema = OwnerAuthScopeSchema.exclude([...OWNER_ROOT_ONLY_SCOPES, OWNER_BOT_MESSAGE_SCOPE]);

export const OWNER_ALL_DELEGATABLE_SCOPES = "all_delegatable" as const;
export const OwnerCertAllowedScopesSchema = z.union([
  z.literal(OWNER_ALL_DELEGATABLE_SCOPES),
  z.tuple([z.literal(OWNER_BOT_MESSAGE_SCOPE)]),
  z.array(OwnerDelegatableScopeSchema).min(1).max(24),
]);
export type OwnerCertAllowedScopes = z.infer<typeof OwnerCertAllowedScopesSchema>;

export const isBotMessageCertScopes = (allowedScopes: OwnerCertAllowedScopes): boolean =>
  Array.isArray(allowedScopes) && allowedScopes.length === 1 && allowedScopes[0] === OWNER_BOT_MESSAGE_SCOPE;

export function isScopeAllowedByCert(allowedScopes: OwnerCertAllowedScopes, scope: OwnerAuthScope): boolean {
  if ((OWNER_ROOT_ONLY_SCOPES as readonly string[]).includes(scope)) return false;
  if (scope === OWNER_BOT_MESSAGE_SCOPE) return isBotMessageCertScopes(allowedScopes);
  if (isBotMessageCertScopes(allowedScopes)) return false;
  return allowedScopes === OWNER_ALL_DELEGATABLE_SCOPES || (allowedScopes as readonly string[]).includes(scope);
}

export const OWNER_AUTH_ERROR_CODES = [
  "OWNER_TRUST_CORRUPT", "OWNER_TRUST_ALREADY_PINNED", "OWNER_TRUST_UNPINNED", "OWNER_REBIND_UNAUTHORIZED",
  "OWNER_INVALID_INPUT", "OWNER_SIG_REQUIRED", "OWNER_SIG_MALFORMED", "OWNER_USER_MISMATCH", "OWNER_MACHINE_MISMATCH",
  "OWNER_SCOPE_MISMATCH", "OWNER_TTL_EXCEEDED", "OWNER_CLOCK_SKEW", "OWNER_SIG_EXPIRED", "OWNER_PAYLOAD_HASH_MISMATCH",
  "OWNER_KEY_ID_MISMATCH", "OWNER_UNTRUSTED_SIGNER", "OWNER_ROOT_REQUIRED", "OWNER_REVOCATION_STALE",
  "OWNER_REVOCATION_EXPIRED", "OWNER_DEVICE_REVOKED", "OWNER_CERT_INVALID", "OWNER_CERT_TTL_EXCEEDED",
  "OWNER_CERT_EXPIRED", "OWNER_CERT_SCOPE_DENIED", "OWNER_CERT_SIG_INVALID", "OWNER_SIG_INVALID",
  "OWNER_SIG_REPLAYED", "OWNER_REPLAY_CORRUPT", "OWNER_REPLAY_CAPACITY_EXCEEDED",
] as const;
export type OwnerAuthErrorCode = (typeof OWNER_AUTH_ERROR_CODES)[number];

export const OWNER_ED25519_PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/;
export const OWNER_ED25519_SIG_RE = /^[A-Za-z0-9_-]{86}$/;
export const OWNER_KEY_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const OWNER_NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const OWNER_PAYLOAD_HASH_RE = /^[0-9a-f]{64}$/;

export const OwnerIdStr = z.string().min(1).max(128);
export const OwnerPubKeySchema = z.string().regex(OWNER_ED25519_PUBKEY_RE);
export const OwnerSigSchema = z.string().regex(OWNER_ED25519_SIG_RE);
export const OwnerKeyIdSchema = z.string().regex(OWNER_KEY_ID_RE);
export const OwnerTimestampMsSchema = z.number().int().nonnegative();
export const OwnerLabelStr = z.string().trim().min(1).max(120);
export const OwnerHashHexStr = z.string().regex(OWNER_PAYLOAD_HASH_RE);
export const OwnerNonceStr = z.string().regex(OWNER_NONCE_RE);

export const OwnerDeviceCertSchema = z.strictObject({
  v: z.literal(1),
  ownerUserId: OwnerIdStr,
  deviceKeyId: OwnerKeyIdSchema,
  devicePubKey: OwnerPubKeySchema,
  deviceLabel: OwnerLabelStr,
  allowedScopes: OwnerCertAllowedScopesSchema,
  issuedAt: OwnerTimestampMsSchema,
  expiresAt: OwnerTimestampMsSchema,
  enrolledAt: OwnerTimestampMsSchema,
  maxLifetimeExp: OwnerTimestampMsSchema,
  issuerKeyId: OwnerKeyIdSchema,
  issuerSig: OwnerSigSchema,
});
export type OwnerDeviceCert = z.infer<typeof OwnerDeviceCertSchema>;

export const OwnerRevocationListSchema = z.strictObject({
  v: z.literal(1),
  ownerUserId: OwnerIdStr,
  rev: z.number().int().nonnegative(),
  revokedKeyIds: z.array(OwnerKeyIdSchema).max(256),
  issuedAt: OwnerTimestampMsSchema,
  expiresAt: z.number().int().positive(),
  issuerKeyId: OwnerKeyIdSchema,
  issuerSig: OwnerSigSchema,
});
export type OwnerRevocationList = z.infer<typeof OwnerRevocationListSchema>;

/** Unified Ed25519 owner-auth envelope covering control and message signatures. */
export const OwnerAuthEnvelopeSchema = z.strictObject({
  v: z.literal(1),
  alg: z.literal("ed25519").optional(),
  keyId: OwnerKeyIdSchema,
  pubKey: OwnerPubKeySchema.optional(),
  cert: OwnerDeviceCertSchema.optional(),
  minRevocationRev: z.number().int().nonnegative().optional(),
  ownerUserId: OwnerIdStr,
  machineId: OwnerIdStr.optional(),
  scope: OwnerAuthScopeSchema,
  nonce: OwnerNonceStr,
  iat: OwnerTimestampMsSchema,
  exp: OwnerTimestampMsSchema.optional(),
  payloadHash: OwnerHashHexStr,
  sig: OwnerSigSchema,
});
export type OwnerAuthEnvelope = z.infer<typeof OwnerAuthEnvelopeSchema>;

export type StoredBotProfileOwnerAuth =
  | OwnerAuthEnvelope
  | { envelope: OwnerAuthEnvelope; seedMemoryMd: string };

export function unpackStoredBotProfileOwnerAuth(
  raw: StoredBotProfileOwnerAuth | null | undefined,
): { profileOwnerAuth: OwnerAuthEnvelope; seedMemoryMd?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  if ("envelope" in raw && typeof raw.seedMemoryMd === "string") {
    return { profileOwnerAuth: raw.envelope, seedMemoryMd: raw.seedMemoryMd };
  }
  return { profileOwnerAuth: raw as OwnerAuthEnvelope };
}

export const OptionalOwnerAuthBodySchema = z.strictObject({
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  remoteTeardownOwnerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export const OptionalOwnerAuthOnlySchema = z.strictObject({
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});

export const OwnerMessageAuthInputSchema = z.strictObject({
  envelope: OwnerAuthEnvelopeSchema,
  clientMsgId: OwnerIdStr,
  attachmentIds: z.array(OwnerIdStr).max(32).optional(),
});
export type OwnerMessageAuthInput = z.infer<typeof OwnerMessageAuthInputSchema>;

export const OwnerMessageAuthEmbedSchema = OwnerMessageAuthInputSchema.extend({
  kind: z.literal(OWNER_MESSAGE_AUTH_EMBED_KIND),
  v: z.literal(1),
  forwardSourceMessageIds: z.array(OwnerIdStr).min(1).max(64).optional(),
  forwardSourceMessageRefs: z.array(z.string().min(1).max(256)).min(1).max(16).optional(),
  forwardComment: z.string().max(4096).optional(),
});
export type OwnerMessageAuthEmbed = z.infer<typeof OwnerMessageAuthEmbedSchema>;

export const OwnerRevocationListHostCommandSchema = z.strictObject({
  type: z.literal("owner:revocation_list"),
  revocationList: OwnerRevocationListSchema,
});
export type OwnerRevocationListHostCommand = z.infer<typeof OwnerRevocationListHostCommandSchema>;

export const communityOwnerSecurityChangedSchema = z.strictObject({
  type: z.literal("community:owner.security_changed"),
  rootKeyId: OwnerKeyIdSchema.nullable(),
  protectionEnabled: z.boolean(),
  updatedAt: OwnerTimestampMsSchema,
});
export type CommunityOwnerSecurityChanged = z.infer<typeof communityOwnerSecurityChangedSchema>;

export interface MachineBotReadyFields {
  pinnedRootKeyId?: string;
  machineBotKeyId?: string;
  machineBotPubKey?: string;
  machineBotCertExpiresAt?: number;
}

const OwnerTrustedDeviceSummarySchema = z.strictObject({
  deviceKeyId: OwnerKeyIdSchema,
  deviceLabel: OwnerLabelStr,
  approvedAt: OwnerTimestampMsSchema,
  lastActiveAt: OwnerTimestampMsSchema,
  expiresAt: OwnerTimestampMsSchema.optional(),
  allowedScopes: OwnerCertAllowedScopesSchema.optional(),
});
export type OwnerTrustedDeviceSummary = z.infer<typeof OwnerTrustedDeviceSummarySchema>;

export const OwnerSecurityInventorySchema = z.strictObject({
  rootKeyId: OwnerKeyIdSchema.nullable().optional(),
  rootPubKey: OwnerPubKeySchema.nullable().optional(),
  primaryDeviceLabel: z.string().max(120).nullable().optional(),
  revocationRev: z.number().int().nonnegative().default(0),
  trustedDevices: z.array(OwnerTrustedDeviceSummarySchema).max(64).default([]),
  updatedAt: OwnerTimestampMsSchema.optional(),
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
});
export type OwnerSecurityInventory = z.infer<typeof OwnerSecurityInventorySchema>;

export const OwnerSecurityInventoryPutSchema = OwnerSecurityInventorySchema.extend({
  revocationList: OwnerRevocationListSchema.optional(),
  replaceRoot: z.boolean().optional(),
});

export const OwnerMachineSecurityMetadataSchema = z.object({
  ownerSig: z.boolean(),
  ownerSigEnforced: z.boolean(),
  ownerMsgSig: z.boolean(),
  ownerBotCert: z.boolean().optional(),
  pinnedRootKeyId: OwnerKeyIdSchema.optional(),
  machineBotKeyId: OwnerKeyIdSchema.optional(),
  machineBotPubKey: OwnerPubKeySchema.optional(),
  machineBotCertExpiresAt: OwnerTimestampMsSchema.optional(),
});
export type OwnerMachineSecurityMetadata = z.infer<typeof OwnerMachineSecurityMetadataSchema>;

export function extractMachineOwnerSecurity(metadataJson?: string | null): OwnerMachineSecurityMetadata | undefined {
  if (!metadataJson || !metadataJson.includes('"ownerSecurity"')) return undefined;
  try {
    const checked = OwnerMachineSecurityMetadataSchema.safeParse(JSON.parse(metadataJson)?.ownerSecurity);
    return checked.success ? checked.data : undefined;
  } catch {
    return undefined;
  }
}
