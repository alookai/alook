import { z } from "zod";
import {
  OWNER_HMAC_TAG_RE,
  OWNER_P256_POINT_RE,
  OWNER_PAIR_CONFIRM_A_DOMAIN,
  OWNER_PAIR_CONFIRM_B_DOMAIN,
  buildSpake2PairingContext,
  computeSpake2TagBase64Url,
  constantTimeEqualBytes,
  deriveSpake2PasswordScalar,
  spake2FinishB,
} from "./owner-auth-pake";

export {
  OWNER_PAIR_CODE_RE,
  OWNER_PAIR_SESSION_TTL_MS,
  OWNER_QR_MAC_RE,
  OWNER_QR_SECRET_RE,
  buildSpake2PairingContext,
  computeQrCertReqMac,
  computeQrCertRespMac,
  constantTimeEqualBytes,
  deriveSpake2PasswordScalar,
  spake2FinishB,
  verifyQrCertMac,
} from "./owner-auth-pake";

export const OWNER_SIG_VERIFY_CAPABILITY = "owner-sig-v1";
export const OWNER_SIG_ENFORCED_CAPABILITY = "owner-sig-enforced-v1";
export const OWNER_MSG_SIG_CAPABILITY = "owner-msg-sig-v1";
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
const OWNER_AUTH_MAX_JSON_DEPTH = 32;

export const OWNER_AUTH_SCOPES = [
  "pii:manage", "accounts:manage", "email:approve_send", "email:connect", "im:qr_start", "im:policy",
  "local_clones:teardown_remote", "local_triggers:manage", "bot:bind", "bot:delete", "bot:message",
  "diagnostics:collect", "machine:delete", "machine:update", "message:send", "owner:rebind", "owner:inventory",
] as const;
const OwnerAuthScopeSchema = z.enum(OWNER_AUTH_SCOPES);
export type OwnerAuthScope = z.infer<typeof OwnerAuthScopeSchema>;

const OWNER_BOT_MESSAGE_SCOPE = "bot:message" as const;
export const OWNER_ROOT_ONLY_SCOPES = ["owner:rebind", "owner:inventory"] as const;
const OwnerDelegatableScopeSchema = OwnerAuthScopeSchema.exclude([...OWNER_ROOT_ONLY_SCOPES, OWNER_BOT_MESSAGE_SCOPE]);

export const OWNER_ALL_DELEGATABLE_SCOPES = "all_delegatable" as const;
const OwnerCertAllowedScopesSchema = z.union([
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

const OwnerIdStr = z.string().min(1).max(128);
const OwnerPubKeySchema = z.string().regex(OWNER_ED25519_PUBKEY_RE);
const OwnerSigSchema = z.string().regex(OWNER_ED25519_SIG_RE);
const OwnerKeyIdSchema = z.string().regex(OWNER_KEY_ID_RE);
const TimestampMsSchema = z.number().int().nonnegative();
const LabelStr = z.string().trim().min(1).max(120);
const HashHexStr = z.string().regex(OWNER_PAYLOAD_HASH_RE);
const NonceStr = z.string().regex(OWNER_NONCE_RE);
const P256PointStr = z.string().regex(OWNER_P256_POINT_RE);
const HmacTagStr = z.string().regex(OWNER_HMAC_TAG_RE);

export const OwnerDeviceCertSchema = z.strictObject({
  v: z.literal(1),
  ownerUserId: OwnerIdStr,
  deviceKeyId: OwnerKeyIdSchema,
  devicePubKey: OwnerPubKeySchema,
  deviceLabel: LabelStr,
  allowedScopes: OwnerCertAllowedScopesSchema,
  issuedAt: TimestampMsSchema,
  expiresAt: TimestampMsSchema,
  enrolledAt: TimestampMsSchema,
  maxLifetimeExp: TimestampMsSchema,
  issuerKeyId: OwnerKeyIdSchema,
  issuerSig: OwnerSigSchema,
});
export type OwnerDeviceCert = z.infer<typeof OwnerDeviceCertSchema>;

export const OwnerRevocationListSchema = z.strictObject({
  v: z.literal(1),
  ownerUserId: OwnerIdStr,
  rev: z.number().int().nonnegative(),
  revokedKeyIds: z.array(OwnerKeyIdSchema).max(256),
  issuedAt: TimestampMsSchema,
  expiresAt: z.number().int().positive(),
  issuerKeyId: OwnerKeyIdSchema,
  issuerSig: OwnerSigSchema,
});
export type OwnerRevocationList = z.infer<typeof OwnerRevocationListSchema>;

/** Unified Ed25519 owner-auth envelope covering control (`alook-owner-ctrl-v1`) and message (`alook-owner-msg-v1`). */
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
  nonce: NonceStr,
  iat: TimestampMsSchema,
  exp: TimestampMsSchema.optional(),
  payloadHash: HashHexStr,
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

export const OWNER_DEVICE_WS_TYPES = [
  "owner_device:request", "owner_device:challenge", "owner_device:submit",
  "owner_device:approve", "owner_device:reject", "owner_device:status",
] as const;

export const OwnerDeviceWsFrameSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("owner_device:request"),
    requestId: OwnerIdStr,
    kind: z.enum(["pair", "renew"]),
    devicePubKey: OwnerPubKeySchema.optional(),
    deviceKeyId: OwnerKeyIdSchema.optional(),
    deviceLabel: LabelStr,
    requestedScopes: OwnerCertAllowedScopesSchema.optional(),
    currentCert: OwnerDeviceCertSchema.optional(),
    renewPopSig: OwnerSigSchema.optional(),
    iat: TimestampMsSchema.optional(),
    nonce: NonceStr.optional(),
  }),
  z.strictObject({
    type: z.literal("owner_device:challenge"),
    requestId: OwnerIdStr,
    ownerRootPubKey: OwnerPubKeySchema,
    rootKeyId: OwnerKeyIdSchema,
    desktopLabel: LabelStr.optional(),
    pakeA: P256PointStr,
  }),
  z.strictObject({
    type: z.literal("owner_device:submit"),
    requestId: OwnerIdStr,
    devicePubKey: OwnerPubKeySchema,
    deviceKeyId: OwnerKeyIdSchema,
    deviceLabel: LabelStr,
    pakeB: P256PointStr,
    confirmB: HmacTagStr,
  }),
  z.strictObject({
    type: z.literal("owner_device:approve"),
    requestId: OwnerIdStr,
    ownerRootPubKey: OwnerPubKeySchema,
    cert: OwnerDeviceCertSchema,
    minRevocationRev: z.number().int().nonnegative().optional(),
    confirmA: HmacTagStr.optional(),
  }),
  z.strictObject({
    type: z.literal("owner_device:reject"),
    requestId: OwnerIdStr,
    reason: z.enum([
      "denied", "cancelled", "expired", "revoked", "invalid", "wrong_code", "too_many_attempts",
    ]).optional(),
    attemptsLeft: z.number().int().min(0).max(3).optional(),
  }),
  z.strictObject({
    type: z.literal("owner_device:status"),
    requestId: OwnerIdStr,
    status: z.enum(["desktop_offline", "pending", "expired", "rate_limited", "invalid"]),
  }),
]);
export type OwnerDeviceWsFrame = z.infer<typeof OwnerDeviceWsFrameSchema>;

export const OwnerRevocationListHostCommandSchema = z.strictObject({
  type: z.literal("owner:revocation_list"),
  revocationList: OwnerRevocationListSchema,
});
export type OwnerRevocationListHostCommand = z.infer<typeof OwnerRevocationListHostCommandSchema>;

export const communityOwnerSecurityChangedSchema = z.strictObject({
  type: z.literal("community:owner.security_changed"),
  rootKeyId: OwnerKeyIdSchema.nullable(),
  protectionEnabled: z.boolean(),
  updatedAt: TimestampMsSchema,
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
  deviceLabel: LabelStr,
  approvedAt: TimestampMsSchema,
  lastActiveAt: TimestampMsSchema,
  expiresAt: TimestampMsSchema.optional(),
  allowedScopes: OwnerCertAllowedScopesSchema.optional(),
});
type OwnerTrustedDeviceSummary = z.infer<typeof OwnerTrustedDeviceSummarySchema>;

export const OwnerSecurityInventorySchema = z.strictObject({
  rootKeyId: OwnerKeyIdSchema.nullable().optional(),
  rootPubKey: OwnerPubKeySchema.nullable().optional(),
  primaryDeviceLabel: z.string().max(120).nullable().optional(),
  revocationRev: z.number().int().nonnegative().default(0),
  trustedDevices: z.array(OwnerTrustedDeviceSummarySchema).max(64).default([]),
  updatedAt: TimestampMsSchema.optional(),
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
  pinnedRootKeyId: OwnerKeyIdSchema.optional(),
  machineBotKeyId: OwnerKeyIdSchema.optional(),
  machineBotPubKey: OwnerPubKeySchema.optional(),
  machineBotCertExpiresAt: TimestampMsSchema.optional(),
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

export type OwnerSignedPayload =
  | { type: "pii:manage"; botId: string; operation: Record<string, unknown> }
  | { type: "accounts:manage"; operation: Record<string, unknown> }
  | { type: "email:approve_send"; botId: string; approvalId: string; decision: "approve" | "reject"; digest: string }
  | { type: "email:connect"; botId: string; triggerId: string; provider: string; accountEmail: string }
  | { type: "im:qr_start"; botId: string; triggerId: string; provider: string }
  | {
    type: "im:config_sync";
    botId: string;
    triggerId?: string;
    provider: string;
    action: "upsert" | "delete" | "allow_sender" | "set_enabled";
    senderId?: string;
    enabled?: boolean;
    name?: string;
    accessPolicy?: string;
    allowedSenders?: readonly string[];
    outboundPolicy?: string;
    replyMode?: string;
    readScope?: string;
    folderOrLabel?: string;
    accountEmail?: string | null;
    instruction?: string;
  }
  | { type: "local_clones:teardown_remote"; agentId: string }
  | { type: "local_triggers:manage"; botId: string; operation: Record<string, unknown> }
  | { type: "bot:added"; botId?: string; name: string; description?: string; seedMemoryMd?: string }
  | { type: "bot:updated"; botId: string; name?: string; description?: string }
  | { type: "bot:delete"; botId: string }
  | { type: "diagnostics:collect"; reportId?: string; agentId?: string; clientNonce?: string }
  | { type: "machine:delete"; machineId: string }
  | { type: "machine:update"; machineId: string; targetVersion?: string }
  | { type: "machine:update_runtime"; machineId: string; runtimeId: string }
  | { type: "owner:rebind"; ownerUserId: string; newOwnerRootPubKey: string }
  | {
    type: "owner:inventory";
    ownerUserId: string;
    primaryDeviceLabel: string | null;
    trustedDevices: readonly OwnerTrustedDeviceSummary[];
  }
  | {
    type: "message:send";
    conversationRef: string;
    senderUserId: string;
    clientMsgId: string;
    textHash: string;
    attachmentIds: readonly string[];
    replyToRef: string | null;
    dmRecipientHandle?: string;
    pageId?: string;
  }
  | {
    type: "message:forward";
    conversationRef: string;
    senderUserId: string;
    clientMsgId: string;
    commentHash: string;
    sourceMessageIds: readonly string[];
    dmRecipientHandle?: string;
  }
  | {
    type: "bot:message";
    conversationRef: string;
    senderHandle: string;
    clientMsgId: string;
    textHash: string;
    attachmentIds: readonly string[];
    replyToRef: string | null;
    dmRecipientHandle?: string;
    pageId?: string;
    questionHash?: string;
  }
  | {
    type: "bot:forward";
    conversationRef: string;
    senderHandle: string;
    clientMsgId: string;
    commentHash: string;
    sourceMessageRefs: readonly string[];
    dmRecipientHandle?: string;
  };

export const normalizeOwnerHandle = (handle: string | undefined): string | undefined =>
  handle?.trim().replace(/^@/, "").toLowerCase() || undefined;

export function normalizeOwnerSignedPayload<T extends OwnerSignedPayload>(payload: T): T {
  if (payload.type === "im:config_sync") {
    const { replyMode, ...rest } = payload;
    return {
      ...rest,
      ...(replyMode && replyMode !== "ask_first" ? { replyMode } : {}),
      ...(payload.allowedSenders ? { allowedSenders: [...payload.allowedSenders] } : {}),
    } as unknown as T;
  }
  if (payload.type === "bot:updated") {
    const name = payload.name?.trim();
    const desc = payload.description?.trim();
    return {
      type: "bot:updated",
      botId: payload.botId,
      ...(name ? { name } : {}),
      ...(desc !== undefined ? { description: desc } : {}),
    } as unknown as T;
  }
  if (payload.type === "bot:added") {
    const desc = payload.description?.trim();
    return {
      type: "bot:added",
      ...(payload.botId !== undefined ? { botId: payload.botId } : {}),
      name: payload.name.trim(),
      ...(desc ? { description: desc } : {}),
      ...(payload.seedMemoryMd !== undefined ? { seedMemoryMd: payload.seedMemoryMd } : {}),
    } as unknown as T;
  }
  if (
    payload.type !== "message:send" && payload.type !== "bot:message"
    && payload.type !== "message:forward" && payload.type !== "bot:forward"
  ) {
    return payload;
  }
  const { dmRecipientHandle, ...rest } = payload;
  const normRecipient = normalizeOwnerHandle(dmRecipientHandle);
  const out: Record<string, unknown> = { ...rest, ...(normRecipient ? { dmRecipientHandle: normRecipient } : {}) };
  if (payload.type === "bot:message" || payload.type === "bot:forward") {
    out.conversationRef = payload.conversationRef.trim().toLowerCase();
    out.senderHandle = normalizeOwnerHandle(payload.senderHandle) ?? "";
  }
  if (payload.type === "message:forward") out.sourceMessageIds = [...payload.sourceMessageIds];
  else if (payload.type === "bot:forward") out.sourceMessageRefs = [...payload.sourceMessageRefs];
  else {
    out.attachmentIds = [...payload.attachmentIds].sort(compareAscii);
    out.replyToRef = payload.replyToRef ?? null;
    const trimmedPageId = payload.pageId?.trim();
    if (trimmedPageId) out.pageId = trimmedPageId;
    else delete out.pageId;
    if (payload.type === "bot:message") {
      const trimmedQuestionHash = payload.questionHash?.trim();
      if (trimmedQuestionHash) out.questionHash = trimmedQuestionHash;
      else delete out.questionHash;
    }
  }
  return out as unknown as T;
}

export interface NormalizedSignedDecisionCardOption {
  id: string;
  label: string;
  description?: string;
  recommended?: true;
}

export interface NormalizedSignedDecisionCardQuestion {
  id: string;
  header?: string;
  question: string;
  multiSelect: boolean;
  allowOther: boolean;
  options: NormalizedSignedDecisionCardOption[];
}

export interface NormalizedSignedDecisionCard {
  summary?: string;
  questions: NormalizedSignedDecisionCardQuestion[];
}

/** Deterministic canonical projection shared by bot `--ask` signer and daemon inbox verifier. */
export function normalizeDecisionCardForHash(raw: unknown): NormalizedSignedDecisionCard | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.questions) || rec.questions.length === 0 || rec.questions.length > 4) return null;
  const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
  const questions: NormalizedSignedDecisionCardQuestion[] = [];
  for (let qi = 0; qi < rec.questions.length; qi += 1) {
    const q = rec.questions[qi];
    if (!q || typeof q !== "object" || Array.isArray(q)) return null;
    const qRec = q as Record<string, unknown>;
    const qText = typeof qRec.question === "string" ? qRec.question.trim() : "";
    if (!qText || !Array.isArray(qRec.options) || qRec.options.length < 2 || qRec.options.length > 6) return null;
    const qId = typeof qRec.id === "string" && qRec.id.trim() ? qRec.id.trim() : `q${qi + 1}`;
    const header = typeof qRec.header === "string" ? qRec.header.trim() : "";
    const options: NormalizedSignedDecisionCardOption[] = [];
    for (let oi = 0; oi < qRec.options.length; oi += 1) {
      const rawOpt = qRec.options[oi];
      const optObj = typeof rawOpt === "string"
        ? { label: rawOpt }
        : (rawOpt && typeof rawOpt === "object" && !Array.isArray(rawOpt)
            ? (rawOpt as Record<string, unknown>)
            : null);
      if (!optObj) return null;
      const label = typeof optObj.label === "string" ? optObj.label.trim() : "";
      if (!label) return null;
      const optId = typeof optObj.id === "string" && optObj.id.trim() ? optObj.id.trim() : `o${oi + 1}`;
      const desc = typeof optObj.description === "string" ? optObj.description.trim() : "";
      options.push({
        id: optId,
        label,
        ...(desc ? { description: desc } : {}),
        ...(optObj.recommended === true ? { recommended: true as const } : {}),
      });
    }
    questions.push({
      id: qId,
      ...(header ? { header } : {}),
      question: qText,
      multiSelect: qRec.multiSelect === true,
      allowOther: qRec.allowOther !== false,
      options,
    });
  }
  return { ...(summary ? { summary } : {}), questions };
}

export const compareAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const bytesToBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function base64UrlToBytes(input: string): Uint8Array | null {
  try {
    const norm = input.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(norm + (norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4))));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function verifyEd25519Signature(
  pubKeyB64Url: string,
  signingInput: string,
  sigB64Url: string,
): Promise<boolean> {
  if (!OWNER_ED25519_PUBKEY_RE.test(pubKeyB64Url) || !OWNER_ED25519_SIG_RE.test(sigB64Url)) return false;
  const rawPub = base64UrlToBytes(pubKeyB64Url);
  const rawSig = base64UrlToBytes(sigB64Url);
  if (!rawPub || rawPub.byteLength !== 32 || !rawSig || rawSig.byteLength !== 64) return false;
  try {
    const key = await crypto.subtle.importKey("raw", new Uint8Array(rawPub), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" },
      key,
      new Uint8Array(rawSig),
      new TextEncoder().encode(signingInput),
    );
  } catch {
    return false;
  }
}

/** Deterministic sorted-key canonical JSON rejecting non-safe numbers (NaN/Infinity/floats) and excessive nesting. */
export function canonicalizeOwnerAuthJson(value: unknown, depth = 0, seen?: WeakSet<object>): string {
  if (depth > OWNER_AUTH_MAX_JSON_DEPTH) throw new Error("OWNER_AUTH_CANONICAL_DEPTH_EXCEEDED");
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean" || t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value as number) || !Number.isSafeInteger(value as number)) {
      throw new Error("OWNER_AUTH_CANONICAL_UNSAFE_NUMBER");
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (t !== "object") throw new Error("OWNER_AUTH_CANONICAL_UNSUPPORTED_TYPE");
  const obj = value as object;
  const visited = seen ?? new WeakSet<object>();
  if (visited.has(obj)) throw new Error("OWNER_AUTH_CANONICAL_CYCLE");
  visited.add(obj);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
      return canonicalizeOwnerAuthJson((value as { toJSON: () => unknown }).toJSON(), depth + 1, visited);
    }
    if (Array.isArray(value)) {
      return `[${value
        .map((item) => (item === undefined ? "null" : canonicalizeOwnerAuthJson(item, depth + 1, visited)))
        .join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort(compareAscii);
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalizeOwnerAuthJson(record[key], depth + 1, visited)}`)
      .join(",")}}`;
  } finally {
    visited.delete(obj);
  }
}

/** Single domain-separated canonical signing input builder for all owner-auth domains. */
export const buildOwnerSigningInput = (domain: string, fields: Record<string, unknown>): string =>
  domain + canonicalizeOwnerAuthJson(fields);

/** Computes Party B (New Device) SPAKE2 pairing confirmation tag binding device identity. */
export const computePairingConfirmB = (
  kcB: Uint8Array,
  fields: { requestId: string; devicePubKey: string; deviceLabel: string },
): Promise<string> => computeSpake2TagBase64Url(
  kcB,
  buildOwnerSigningInput(OWNER_PAIR_CONFIRM_B_DOMAIN, fields),
  bytesToBase64Url,
);

/** Computes Party A (Main Computer) SPAKE2 pairing confirmation tag binding root & device key. */
export const computePairingConfirmA = (
  kcA: Uint8Array,
  fields: { requestId: string; devicePubKey: string; rootKeyId: string },
): Promise<string> => computeSpake2TagBase64Url(
  kcA,
  buildOwnerSigningInput(OWNER_PAIR_CONFIRM_A_DOMAIN, fields),
  bytesToBase64Url,
);

/** Shared Party B (New Device / CLI) SPAKE2 code-to-submit derivation. */
export async function createSpake2Submit(input: {
  code: string;
  requestId: string;
  ownerUserId: string;
  rootKeyId: string;
  pA: Uint8Array;
  devicePubKey: string;
  deviceLabel: string;
}): Promise<{ pakeB: string; confirmB: string; KcA: Uint8Array }> {
  const w = await deriveSpake2PasswordScalar(input.code, input.requestId, input.ownerUserId);
  const ctx = buildSpake2PairingContext({
    ownerUserId: input.ownerUserId, rootKeyId: input.rootKeyId, requestId: input.requestId,
  });
  const { pB, KcA, KcB } = await spake2FinishB({ w, pA: input.pA, ...ctx });
  const confirmB = await computePairingConfirmB(KcB, {
    requestId: input.requestId, devicePubKey: input.devicePubKey, deviceLabel: input.deviceLabel,
  });
  return { pakeB: bytesToBase64Url(pB), confirmB, KcA };
}

/** Shared constant-time verification of Party A's SPAKE2 confirmation tag. */
export async function verifySpake2ConfirmA(
  kcA: Uint8Array,
  fields: { requestId: string; devicePubKey: string; rootKeyId: string },
  confirmA: string,
): Promise<boolean> {
  const expected = await computePairingConfirmA(kcA, fields);
  const enc = new TextEncoder();
  return constantTimeEqualBytes(enc.encode(expected), enc.encode(confirmA));
}

/** Shared structural validation for OwnerDeviceCert (reused by Daemon & Web). */
export function validateOwnerCertStructure(
  cert: OwnerDeviceCert,
  expected: { ownerUserId: string; pubKey?: string; keyId?: string; scope?: OwnerAuthScope; issuerKeyId?: string },
  checkTimeMs: number,
  keyIdMatchesPubKey?: (pubKey: string, keyId: string) => boolean,
): { ok: true } | { ok: false; code: OwnerAuthErrorCode; error: string } {
  const err = (code: OwnerAuthErrorCode, error: string) => ({ ok: false as const, code, error });
  if (cert.ownerUserId !== expected.ownerUserId) return err("OWNER_USER_MISMATCH", "Cert ownerUserId mismatch.");
  if (expected.pubKey && cert.devicePubKey !== expected.pubKey) {
    return err("OWNER_CERT_INVALID", "Cert pubKey mismatch.");
  }
  if (expected.keyId && cert.deviceKeyId !== expected.keyId) {
    return err("OWNER_KEY_ID_MISMATCH", "Cert keyId mismatch.");
  }
  if (keyIdMatchesPubKey && !keyIdMatchesPubKey(cert.devicePubKey, cert.deviceKeyId)) {
    return err("OWNER_KEY_ID_MISMATCH", "Cert deviceKeyId mismatch.");
  }
  if (expected.issuerKeyId && cert.issuerKeyId !== expected.issuerKeyId) {
    return err("OWNER_UNTRUSTED_SIGNER", "Cert issuerKeyId mismatch.");
  }
  if (cert.enrolledAt > cert.issuedAt) return err("OWNER_CERT_INVALID", "Cert enrolledAt exceeds issuedAt.");
  if (cert.maxLifetimeExp < cert.enrolledAt || cert.maxLifetimeExp - cert.enrolledAt > OWNER_DEVICE_MAX_LIFETIME_MS) {
    return err("OWNER_CERT_TTL_EXCEEDED", "Cert cumulative lifetime exceeds 90 days.");
  }
  if (cert.expiresAt > cert.maxLifetimeExp || cert.expiresAt < cert.issuedAt
    || cert.expiresAt - cert.issuedAt > OWNER_DEVICE_CERT_MAX_TTL_MS) {
    return err("OWNER_CERT_TTL_EXCEEDED", "Cert TTL exceeds 30 days.");
  }
  if (checkTimeMs < cert.issuedAt - OWNER_AUTH_CLOCK_SKEW_MS) return err("OWNER_CLOCK_SKEW", "Cert not yet valid.");
  if (checkTimeMs > cert.expiresAt + OWNER_AUTH_CLOCK_SKEW_MS) return err("OWNER_CERT_EXPIRED", "Cert expired.");
  if (expected.scope && !isScopeAllowedByCert(cert.allowedScopes, expected.scope)) {
    return err("OWNER_CERT_SCOPE_DENIED", `Cert does not allow scope '${expected.scope}'.`);
  }
  return { ok: true };
}

export async function computeSha256Hex(bytesOrString: Uint8Array | string): Promise<string> {
  const bytes = typeof bytesOrString === "string"
    ? new TextEncoder().encode(bytesOrString)
    : new Uint8Array(bytesOrString);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const computeOwnerPayloadHash = (payload: unknown): Promise<string> =>
  computeSha256Hex(canonicalizeOwnerAuthJson(payload));

export async function computeOwnerKeyId(rawPubKeyBytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(rawPubKeyBytes));
  return bytesToBase64Url(new Uint8Array(digest, 0, 16));
}

async function verifyOwnerKeyIdMatch(pubKeyB64Url: string, keyId: string): Promise<boolean> {
  const raw = base64UrlToBytes(pubKeyB64Url);
  return Boolean(raw && raw.byteLength === 32 && (await computeOwnerKeyId(raw)) === keyId);
}

export async function verifyOwnerRevocationListSignature(
  list: OwnerRevocationList,
  rootPubKey: string,
  expectedOwnerUserId?: string,
): Promise<boolean> {
  if (expectedOwnerUserId && list.ownerUserId !== expectedOwnerUserId) return false;
  if (list.expiresAt < list.issuedAt || list.expiresAt - list.issuedAt > OWNER_REVOCATION_MAX_TTL_MS) return false;
  if (!(await verifyOwnerKeyIdMatch(rootPubKey, list.issuerKeyId))) return false;
  const { issuerSig, ...unsigned } = list;
  return verifyEd25519Signature(rootPubKey, buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsigned), issuerSig);
}

export async function verifyOwnerDeviceCert(
  cert: OwnerDeviceCert,
  expectedRootPubKey: string,
  opts: {
    ownerUserId?: string;
    pubKey?: string;
    keyId?: string;
    scope?: OwnerAuthScope;
    issuerKeyId?: string;
    revokedKeyIds?: readonly string[];
    nowMs?: number;
    strictExpiry?: boolean;
  } = {},
): Promise<boolean> {
  const parsed = OwnerDeviceCertSchema.safeParse(cert);
  if (!parsed.success || !OWNER_ED25519_PUBKEY_RE.test(expectedRootPubKey)) return false;
  const c = parsed.data;
  const now = opts.nowMs ?? Date.now();
  const struct = validateOwnerCertStructure(
    c,
    {
      ownerUserId: opts.ownerUserId ?? c.ownerUserId,
      pubKey: opts.pubKey,
      keyId: opts.keyId,
      scope: opts.scope,
      issuerKeyId: opts.issuerKeyId,
    },
    now,
  );
  if (!struct.ok || (opts.strictExpiry && c.expiresAt <= now)) return false;
  if (opts.revokedKeyIds?.includes(c.deviceKeyId)) return false;
  if (!(await verifyOwnerKeyIdMatch(expectedRootPubKey, c.issuerKeyId))) return false;
  if (!(await verifyOwnerKeyIdMatch(c.devicePubKey, c.deviceKeyId))) return false;
  const { issuerSig, ...unsigned } = c;
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, unsigned);
  return verifyEd25519Signature(expectedRootPubKey, signingInput, issuerSig);
}

export function verifyOwnerSecurityInventoryProof(input: {
  inventory: Pick<OwnerSecurityInventory, "primaryDeviceLabel" | "trustedDevices">;
  ownerAuth: OwnerAuthEnvelope;
  expectedRootPubKey: string;
  expectedOwnerUserId: string;
  nowMs?: number;
  skipTtlCheck?: boolean;
}): Promise<boolean> {
  return verifyOwnerControlEnvelope({
    ownerAuth: input.ownerAuth,
    expectedRootPubKey: input.expectedRootPubKey,
    expectedOwnerUserId: input.expectedOwnerUserId,
    expectedScope: "owner:inventory",
    expectedPayload: {
      type: "owner:inventory",
      ownerUserId: input.expectedOwnerUserId,
      primaryDeviceLabel: input.inventory.primaryDeviceLabel ?? null,
      trustedDevices: input.inventory.trustedDevices,
    },
    requireRootOnly: true,
    nowMs: input.nowMs,
    skipTtlCheck: input.skipTtlCheck,
  });
}

export async function verifyOwnerControlEnvelope(input: {
  ownerAuth: OwnerAuthEnvelope;
  expectedRootPubKey: string;
  expectedRootKeyId?: string;
  expectedOwnerUserId: string;
  expectedScope: OwnerAuthScope;
  expectedMachineId?: string;
  expectedPayload: unknown;
  revokedKeyIds?: readonly string[];
  currentRevocationRev?: number;
  requireRootOnly?: boolean;
  skipTtlCheck?: boolean;
  skipPayloadNormalize?: boolean;
  nowMs?: number;
}): Promise<boolean> {
  const env = input.ownerAuth;
  const now = input.nowMs ?? Date.now();
  if (input.requireRootOnly && env.cert) return false;
  if (env.scope !== input.expectedScope || env.ownerUserId !== input.expectedOwnerUserId) return false;
  if (input.expectedMachineId && env.machineId !== input.expectedMachineId) return false;
  if (
    !input.skipTtlCheck
    && (env.exp === undefined || env.exp < env.iat || env.exp - env.iat > OWNER_AUTH_EPHEMERAL_MAX_TTL_MS
      || env.iat > now + OWNER_AUTH_CLOCK_SKEW_MS || now > env.exp + OWNER_AUTH_CLOCK_SKEW_MS)
  ) {
    return false;
  }
  const expectedHash = await computeOwnerPayloadHash(
    input.skipPayloadNormalize
      ? input.expectedPayload
      : normalizeOwnerSignedPayload(input.expectedPayload as OwnerSignedPayload),
  );
  if (env.payloadHash !== expectedHash) return false;
  let verifyPubKey = input.expectedRootPubKey;
  if (env.cert) {
    const certOk = await verifyOwnerDeviceCert(env.cert, input.expectedRootPubKey, {
      ownerUserId: input.expectedOwnerUserId,
      pubKey: env.pubKey,
      keyId: env.keyId,
      scope: input.expectedScope,
      issuerKeyId: input.expectedRootKeyId,
      revokedKeyIds: input.revokedKeyIds,
      nowMs: now,
    });
    if (!certOk) return false;
    verifyPubKey = env.cert.devicePubKey;
  } else {
    if (input.expectedRootKeyId && env.keyId !== input.expectedRootKeyId) return false;
    if (env.pubKey && env.pubKey !== input.expectedRootPubKey) return false;
    if (!(await verifyOwnerKeyIdMatch(input.expectedRootPubKey, env.keyId))) return false;
  }
  if (
    env.minRevocationRev !== undefined
    && input.currentRevocationRev !== undefined
    && input.currentRevocationRev < env.minRevocationRev
  ) {
    return false;
  }
  const signingInput = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
    v: env.v, keyId: env.keyId, ownerUserId: env.ownerUserId, machineId: env.machineId || undefined,
    scope: env.scope, nonce: env.nonce, iat: env.iat, exp: env.exp,
    payloadHash: env.payloadHash, minRevocationRev: env.minRevocationRev,
  });
  return verifyEd25519Signature(verifyPubKey, signingInput, env.sig);
}

export interface BotUpdatedPayloadCandidate {
  readonly payload: Extract<OwnerSignedPayload, { type: "bot:updated" }>;
  readonly coversDescription: boolean;
}

export function buildBotUpdatedPayloadCandidates(input: {
  botId: string;
  name: string;
  description?: string;
  includeDescription?: boolean;
}): BotUpdatedPayloadCandidate[] {
  const name = input.name.trim();
  const rawDesc = input.description;
  const trimmedDesc = rawDesc?.trim();
  const out: BotUpdatedPayloadCandidate[] = [];
  const seen = new Set<string>();
  const push = (
    payload: Extract<OwnerSignedPayload, { type: "bot:updated" }>,
    coversDescription: boolean,
  ) => {
    const key = `${coversDescription ? 1 : 0}:${canonicalizeOwnerAuthJson(payload)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ payload, coversDescription });
  };
  if (input.includeDescription !== false && rawDesc !== undefined) {
    push({ type: "bot:updated", botId: input.botId, name, description: trimmedDesc ?? "" }, true);
    if (rawDesc !== (trimmedDesc ?? "")) {
      push({ type: "bot:updated", botId: input.botId, name, description: rawDesc }, true);
    }
  }
  push({ type: "bot:updated", botId: input.botId, name }, false);
  if (input.includeDescription === false && rawDesc !== undefined) {
    if (trimmedDesc) {
      push({ type: "bot:updated", botId: input.botId, name, description: trimmedDesc }, true);
    }
    if (rawDesc !== trimmedDesc && rawDesc.length > 0) {
      push({ type: "bot:updated", botId: input.botId, name, description: rawDesc }, true);
    }
    if (trimmedDesc === "") {
      push({ type: "bot:updated", botId: input.botId, name, description: "" }, true);
    }
  }
  return out;
}

export function buildBotAddedPayloadCandidates(input: {
  botId: string;
  name: string;
  description?: string;
  seedMemoryMd?: string;
}): Array<Extract<OwnerSignedPayload, { type: "bot:added" }>> {
  const name = input.name.trim();
  const rawDesc = input.description;
  const trimmedDesc = rawDesc?.trim();
  const seed = input.seedMemoryMd !== undefined ? { seedMemoryMd: input.seedMemoryMd } : {};
  const out: Array<Extract<OwnerSignedPayload, { type: "bot:added" }>> = [];
  const seen = new Set<string>();
  const push = (payload: Extract<OwnerSignedPayload, { type: "bot:added" }>) => {
    const key = canonicalizeOwnerAuthJson(payload);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(payload);
  };
  push({
    type: "bot:added",
    botId: input.botId,
    name,
    ...(trimmedDesc ? { description: trimmedDesc } : {}),
    ...seed,
  });
  if (rawDesc !== undefined && rawDesc !== (trimmedDesc ?? "")) {
    push({
      type: "bot:added",
      botId: input.botId,
      name,
      ...(rawDesc ? { description: rawDesc } : {}),
      ...seed,
    });
  }
  if (trimmedDesc === "") {
    push({ type: "bot:added", botId: input.botId, name, description: "", ...seed });
  }
  return out;
}

/** Zero-Zod fast finder for read-path projection (daemon performs full schema + cryptographic verification). */
export function findRawOwnerMessageAuthEmbed(
  embeds: readonly unknown[] | undefined,
): OwnerMessageAuthEmbed | undefined {
  return embeds?.find(
    (item): item is OwnerMessageAuthEmbed =>
      Boolean(item && typeof item === "object" && (item as { kind?: unknown }).kind === OWNER_MESSAGE_AUTH_EMBED_KIND),
  );
}

/**
 * Fail-closed check for `GET /owner-security/inventory` JSON: returns `true` when
 * `rootKeyId` is set or payload/inventory is missing/malformed.
 */
export function isOwnerSecurityInventoryProtected(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return true;
  const inv = (payload as { inventory?: unknown }).inventory;
  if (!inv || typeof inv !== "object" || Array.isArray(inv)) return true;
  const rootKeyId = (inv as { rootKeyId?: unknown }).rootKeyId;
  return typeof rootKeyId === "string" && rootKeyId.trim().length > 0;
}
