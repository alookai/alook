import { z } from "zod";

export const REMOTE_CLONES_CAPABILITY = "remote-clones-v1";
export const LOCAL_CLONES_MAX_TEXT_BYTES = 256 * 1024;
export const REMOTE_TUNNEL_MAX_BYTES = 768 * 1024;
export const REMOTE_TUNNEL_INTERNAL_MAX_BYTES = REMOTE_TUNNEL_MAX_BYTES + 4 * 1024;
export const REMOTE_TUNNEL_TIMEOUT_MS = 30_000;
export const E2EE_PUBKEY_RE = /^[A-Za-z0-9_-]{43}$/;
export const E2EE_IV_RE = /^[A-Za-z0-9_-]{16}$/;
export const E2EE_TAG_RE = /^[A-Za-z0-9_-]{22}$/;
export const E2EE_CT_RE = /^[A-Za-z0-9_-]+$/;
export const REMOTE_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const HOST_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
export const REMOTE_CLONE_ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_REMOTE_CLONE_ATTACHMENTS = 10;
export const SAME_HOST_FORBIDDEN_CODE = "SAME_HOST_FORBIDDEN";
export const SAME_HOST_FORBIDDEN_ERROR =
  "cannot run remote clones on another daemon on the same physical machine";
export const SAME_HOST_FORBIDDEN_HINT =
  "This machine is on the same physical computer as you — it's the same as your local clones. Use your local group chat (/.local/clones without --machine) instead.";

export function sameHostForbiddenBody(): { error: string; code: string; hint: string } {
  return {
    error: SAME_HOST_FORBIDDEN_ERROR,
    code: SAME_HOST_FORBIDDEN_CODE,
    hint: SAME_HOST_FORBIDDEN_HINT,
  };
}

export function parseMachineMetadataObject(metadata: string | null | undefined): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const parsed = JSON.parse(metadata) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function mergeMachineMetadata(
  existing: string | null | undefined,
  patch: string | null | undefined,
): string | null {
  if (patch === undefined) return existing ?? null;
  if (patch === null) return null;
  const base = parseMachineMetadataObject(existing);
  const delta = parseMachineMetadataObject(patch);
  if (Object.keys(delta).length === 0) return existing ?? patch;
  return JSON.stringify({ ...base, ...delta });
}

export function extractMachineE2eePubKey(metadata: string | null | undefined): string | undefined {
  const raw = parseMachineMetadataObject(metadata).e2eePubKey;
  return typeof raw === "string" && E2EE_PUBKEY_RE.test(raw) ? raw : undefined;
}

export function extractMachineHostFingerprint(
  metadata: string | null | undefined,
  deviceFingerprint?: string | null,
): string | undefined {
  const raw = parseMachineMetadataObject(metadata).hostFingerprint;
  if (typeof raw === "string" && HOST_FINGERPRINT_RE.test(raw)) return raw;
  if (typeof deviceFingerprint === "string" && HOST_FINGERPRINT_RE.test(deviceFingerprint)) {
    return deviceFingerprint;
  }
  return undefined;
}

export function isSamePhysicalHost(
  a: { metadata?: string | null; deviceFingerprint?: string | null; hostFingerprint?: string | null } | null | undefined,
  b: { metadata?: string | null; deviceFingerprint?: string | null; hostFingerprint?: string | null } | null | undefined,
): boolean {
  const fpA =
    (typeof a?.hostFingerprint === "string" && HOST_FINGERPRINT_RE.test(a.hostFingerprint)
      ? a.hostFingerprint
      : undefined)
    ?? extractMachineHostFingerprint(a?.metadata, a?.deviceFingerprint);
  const fpB =
    (typeof b?.hostFingerprint === "string" && HOST_FINGERPRINT_RE.test(b.hostFingerprint)
      ? b.hostFingerprint
      : undefined)
    ?? extractMachineHostFingerprint(b?.metadata, b?.deviceFingerprint);
  return Boolean(fpA && fpB && fpA === fpB);
}

export const E2eeEnvelopeSchema = z.object({
  epk: z.string().regex(E2EE_PUBKEY_RE),
  iv: z.string().regex(E2EE_IV_RE),
  tag: z.string().regex(E2EE_TAG_RE),
  ct: z.string().max(REMOTE_TUNNEL_MAX_BYTES).regex(E2EE_CT_RE),
});
export type E2eeEnvelope = z.infer<typeof E2eeEnvelopeSchema>;

const NO_CONTROL_CHARS_RE = /^[^\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+$/;
const safeSingleLineField = () => z.string().min(1).max(128).regex(NO_CONTROL_CHARS_RE);

export const RemoteLocalClonesMainBotIdentitySchema = z.object({
  botId: safeSingleLineField(),
  handle: safeSingleLineField(),
  name: safeSingleLineField(),
  ownerHandle: safeSingleLineField().optional(),
});
export type RemoteLocalClonesMainBotIdentity = z.infer<typeof RemoteLocalClonesMainBotIdentitySchema>;

export const RemoteLocalClonesMainBotSchema = RemoteLocalClonesMainBotIdentitySchema.extend({
  authorizedAt: z.number().int().nonnegative(),
});
export type RemoteLocalClonesMainBot = z.infer<typeof RemoteLocalClonesMainBotSchema>;

export const RemoteLocalCloneWireAttachmentSchema = z.object({
  id: z.string().regex(REMOTE_CLONE_ATTACHMENT_ID_RE),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(128).nullable(),
  size: z.number().int().nonnegative().nullable(),
});

export const RemoteLocalCloneWireMessageSchema = z.object({
  seq: z.string().regex(/^#[1-9]\d*$/),
  channel: z.string().min(1).max(128),
  sender: z.string().min(2).max(160),
  content: z.object({
    text: z
      .string()
      .max(LOCAL_CLONES_MAX_TEXT_BYTES)
      .refine(
        (value) => new TextEncoder().encode(value).byteLength <= LOCAL_CLONES_MAX_TEXT_BYTES,
        "message text exceeds 256 KiB UTF-8 limit",
      ),
    attachments: z.array(RemoteLocalCloneWireAttachmentSchema).max(MAX_REMOTE_CLONE_ATTACHMENTS).optional(),
    replyTo: z.object({
      seq: z.string().regex(/^#[1-9]\d*$/),
      sender: z.string().min(2).max(160),
    }).optional(),
  }),
  time: z.string().min(1).max(64),
});
export type RemoteLocalCloneWireMessage = z.infer<typeof RemoteLocalCloneWireMessageSchema>;

export const MachineTunnelReqFrameSchema = z.object({
  type: z.literal("machine:tunnel_req"),
  requestId: z.string().regex(REMOTE_REQUEST_ID_RE),
  kind: z.enum(["rpc", "wake"]),
  agentId: z.string().min(1).max(128),
  sourceMachineId: z.string().min(1).max(128),
  sourcePubKey: z.string().regex(E2EE_PUBKEY_RE),
  envelope: E2eeEnvelopeSchema,
  mainBot: RemoteLocalClonesMainBotSchema.optional(),
});
export type MachineTunnelReqFrame = z.infer<typeof MachineTunnelReqFrameSchema>;

export const MachineTunnelResFrameSchema = z.object({
  type: z.literal("machine:tunnel_res"),
  requestId: z.string().regex(REMOTE_REQUEST_ID_RE),
  status: z.number().int().refine((s) => s === 200 || (s >= 400 && s <= 599), "invalid tunnel status"),
  envelope: E2eeEnvelopeSchema.optional(),
  targetPubKey: z.string().regex(E2EE_PUBKEY_RE).optional(),
  error: z.string().max(512).optional(),
  code: z.string().max(64).optional(),
  hint: z.string().max(512).optional(),
});
export type MachineTunnelResFrame = z.infer<typeof MachineTunnelResFrameSchema>;

export const LocalClonesTeardownRemoteCommandSchema = z.object({
  type: z.literal("local_clones:teardown_remote"),
  agentId: z.string().min(1).max(128),
  issuedAt: z.number().int().nonnegative().optional(),
});
export type LocalClonesTeardownRemoteCommand = z.infer<typeof LocalClonesTeardownRemoteCommandSchema>;

export const RemoteClonesHostCommandSchema = z.discriminatedUnion("type", [
  MachineTunnelReqFrameSchema,
  LocalClonesTeardownRemoteCommandSchema,
]);
export type RemoteClonesHostCommand = z.infer<typeof RemoteClonesHostCommandSchema>;
