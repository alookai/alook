import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  OWNER_MESSAGE_AUTH_EMBED_KIND,
  OWNER_REVOCATION_MAX_TTL_MS,
  buildOwnerSigningInput,
  normalizeOwnerSignedPayload,
  type OwnerAuthEnvelope,
  type OwnerAuthScope,
  type OwnerCertAllowedScopes,
  type OwnerDeviceCert,
  type OwnerRevocationList,
} from "@alook/shared/owner-auth";
import type { HostCommand, Message } from "../server/contract.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import type { DaemonGateway } from "./daemon-gateway.js";
import {
  computeOwnerKeyIdSync,
  computeOwnerPayloadHashSync,
  computeSha256HexSync,
} from "./owner-trust-store.js";

export interface TestKeyPair {
  privKey: crypto.KeyObject;
  pubKey: string;
  keyId: string;
  sign: (input: string) => string;
}

export function generateEd25519KeyPair(): TestKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const raw = der.subarray(12);
  return {
    privKey: privateKey,
    pubKey: raw.toString("base64url"),
    keyId: computeOwnerKeyIdSync(raw),
    sign: (input: string) =>
      crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url"),
  };
}

export function makeTempDirFactory(prefix: string): {
  mkDir: () => string;
  cleanup: () => void;
} {
  const dirs: string[] = [];
  return {
    mkDir: () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup: () => {
      while (dirs.length > 0) {
        fs.rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

export function makeDeviceCert(opts: {
  root: TestKeyPair;
  device: TestKeyPair;
  ownerUserId: string;
  allowedScopes: OwnerCertAllowedScopes;
  issuedAt: number;
  expiresAt: number;
  enrolledAt?: number;
  maxLifetimeExp?: number;
  deviceLabel?: string;
  domainOverride?: string;
}): OwnerDeviceCert {
  const enrolledAt = opts.enrolledAt ?? opts.issuedAt;
  const unsigned = {
    v: 1 as const,
    ownerUserId: opts.ownerUserId,
    deviceKeyId: opts.device.keyId,
    devicePubKey: opts.device.pubKey,
    deviceLabel: opts.deviceLabel ?? "Owner Phone",
    allowedScopes: opts.allowedScopes,
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt,
    enrolledAt,
    maxLifetimeExp: opts.maxLifetimeExp ?? enrolledAt + OWNER_DEVICE_MAX_LIFETIME_MS,
    issuerKeyId: opts.root.keyId,
  };
  const input = buildOwnerSigningInput(opts.domainOverride ?? OWNER_AUTH_CERT_DOMAIN, unsigned);
  return { ...unsigned, issuerSig: opts.root.sign(input) };
}

export function makeControlEnvelope(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  machineId?: string;
  scope: OwnerAuthScope;
  payload: unknown;
  iat: number;
  exp?: number;
  ttlMs?: number;
  nonce?: string;
  cert?: OwnerDeviceCert;
  minRevocationRev?: number;
  domainOverride?: string;
}): OwnerAuthEnvelope {
  const fields = {
    v: 1 as const,
    keyId: opts.signer.keyId,
    ownerUserId: opts.ownerUserId,
    ...(opts.machineId !== undefined ? { machineId: opts.machineId } : {}),
    scope: opts.scope,
    nonce: opts.nonce ?? crypto.randomBytes(18).toString("base64url"),
    iat: opts.iat,
    exp: opts.exp ?? opts.iat + (opts.ttlMs ?? 60_000),
    payloadHash: computeOwnerPayloadHashSync(opts.payload),
    ...(opts.minRevocationRev !== undefined ? { minRevocationRev: opts.minRevocationRev } : {}),
  };
  const input = buildOwnerSigningInput(opts.domainOverride ?? OWNER_AUTH_CTRL_DOMAIN, fields);
  return {
    ...fields,
    alg: "ed25519",
    pubKey: opts.signer.pubKey,
    ...(opts.cert ? { cert: opts.cert } : {}),
    sig: opts.signer.sign(input),
  };
}

export function makeRevocationList(opts: {
  root: TestKeyPair;
  ownerUserId: string;
  rev: number;
  revokedKeyIds: string[];
  issuedAt: number;
  expiresAt?: number;
  domainOverride?: string;
}): OwnerRevocationList {
  const unsigned = {
    v: 1 as const,
    ownerUserId: opts.ownerUserId,
    rev: opts.rev,
    revokedKeyIds: opts.revokedKeyIds,
    issuedAt: opts.issuedAt,
    expiresAt: opts.expiresAt ?? opts.issuedAt + OWNER_REVOCATION_MAX_TTL_MS,
    issuerKeyId: opts.root.keyId,
  };
  const input = buildOwnerSigningInput(opts.domainOverride ?? OWNER_AUTH_REVOKE_DOMAIN, unsigned);
  return { ...unsigned, issuerSig: opts.root.sign(input) };
}

export function signOwnerMessage(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  channel: string;
  sender: string;
  text: string;
  clientMsgId: string;
  iat: number;
  seq?: string;
  hint?: string;
  replyTo?: { seq: string; sender: string };
  attachments?: Array<{ id: string; bytes: Buffer; filename?: string; contentType?: string }>;
  cert?: OwnerDeviceCert;
  minRevocationRev?: number;
  signConversationRefOverride?: string;
  dmRecipientHandle?: string;
}): Message {
  const attachmentIds = (opts.attachments ?? []).map((a) => a.id);
  const payload = normalizeOwnerSignedPayload({
    type: "message:send",
    conversationRef: opts.signConversationRefOverride ?? opts.channel,
    senderUserId: opts.ownerUserId,
    clientMsgId: opts.clientMsgId,
    textHash: computeSha256HexSync(opts.text),
    attachmentIds,
    replyToRef: opts.replyTo?.seq ?? null,
    ...(opts.dmRecipientHandle ? { dmRecipientHandle: opts.dmRecipientHandle } : {}),
  });
  const payloadHash = computeOwnerPayloadHashSync(payload);
  const nonce = crypto.randomBytes(16).toString("base64url");
  const sig = opts.signer.sign(
    buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1,
      ownerUserId: opts.ownerUserId,
      scope: "message:send",
      keyId: opts.signer.keyId,
      iat: opts.iat,
      nonce,
      payloadHash,
      minRevocationRev: opts.minRevocationRev,
    }),
  );
  return {
    seq: opts.seq ?? "#1",
    channel: opts.channel,
    sender: opts.sender,
    ...(opts.hint ? { hint: opts.hint } : {}),
    time: new Date(opts.iat).toISOString(),
    relation: "owner",
    content: {
      text: opts.text,
      ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(opts.attachments
        ? {
            attachments: opts.attachments.map((a) => ({
              id: a.id,
              filename: a.filename ?? "file.bin",
              contentType: a.contentType ?? "application/octet-stream",
              size: a.bytes.byteLength,
            })),
          }
        : {}),
    },
    _authorId: opts.ownerUserId,
    _ownerAuth: {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1,
      clientMsgId: opts.clientMsgId,
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      envelope: {
        v: 1,
        keyId: opts.signer.keyId,
        ownerUserId: opts.ownerUserId,
        scope: "message:send",
        iat: opts.iat,
        nonce,
        payloadHash,
        sig,
        ...(opts.minRevocationRev !== undefined ? { minRevocationRev: opts.minRevocationRev } : {}),
        ...(opts.cert ? { cert: opts.cert } : {}),
      },
    },
  };
}

export function signOwnerForwardMessage(opts: {
  signer: TestKeyPair;
  ownerUserId: string;
  channel: string;
  sender: string;
  comment: string;
  renderedText: string;
  sourceMessageIds: string[];
  clientMsgId: string;
  iat: number;
  seq?: string;
  attachments?: Array<{ id: string; bytes: Buffer; filename?: string; contentType?: string }>;
  dmRecipientHandle?: string;
}): Message {
  const payload = normalizeOwnerSignedPayload({
    type: "message:forward",
    conversationRef: opts.channel,
    senderUserId: opts.ownerUserId,
    clientMsgId: opts.clientMsgId,
    commentHash: computeSha256HexSync(opts.comment.trim()),
    sourceMessageIds: opts.sourceMessageIds,
    ...(opts.dmRecipientHandle ? { dmRecipientHandle: opts.dmRecipientHandle } : {}),
  });
  const payloadHash = computeOwnerPayloadHashSync(payload);
  const nonce = crypto.randomBytes(16).toString("base64url");
  const sig = opts.signer.sign(
    buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1,
      ownerUserId: opts.ownerUserId,
      scope: "message:send",
      keyId: opts.signer.keyId,
      iat: opts.iat,
      nonce,
      payloadHash,
    }),
  );
  return {
    seq: opts.seq ?? "#2",
    channel: opts.channel,
    sender: opts.sender,
    time: new Date(opts.iat).toISOString(),
    relation: "owner",
    content: {
      text: opts.renderedText,
      ...(opts.attachments
        ? {
            attachments: opts.attachments.map((a) => ({
              id: a.id,
              filename: a.filename ?? "fwd.bin",
              contentType: a.contentType ?? "application/octet-stream",
              size: a.bytes.byteLength,
            })),
          }
        : {}),
    },
    _authorId: opts.ownerUserId,
    _ownerAuth: {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1,
      clientMsgId: opts.clientMsgId,
      forwardSourceMessageIds: opts.sourceMessageIds,
      forwardComment: opts.comment.trim(),
      envelope: {
        v: 1,
        keyId: opts.signer.keyId,
        ownerUserId: opts.ownerUserId,
        scope: "message:send",
        iat: opts.iat,
        nonce,
        payloadHash,
        sig,
      },
    },
  };
}

export function createTestControlChannel(opts: {
  ownerIngress?: DaemonGateway;
  managedSlotUpdate?: boolean;
}) {
  const sentFrames: unknown[] = [];
  const handlers: { message?: (raw: string) => void; open?: () => void } = {};
  const fakeWs = {
    readyState: 1,
    send: (raw: string) => { sentFrames.push(JSON.parse(raw)); },
    close: () => {},
    terminate: () => {},
    on: (ev: string, fn: (arg?: unknown) => void) => {
      if (ev === "message") handlers.message = fn as (raw: string) => void;
      if (ev === "open") handlers.open = fn as () => void;
    },
    off: () => {},
  };
  const channel = new WsControlChannel({
    url: "ws://127.0.0.1:0",
    webSocketFactory: () => fakeWs as never,
    ownerIngress: opts.ownerIngress,
    managedSlotUpdate: opts.managedSlotUpdate,
  });
  channel.connect();
  handlers.open?.();
  return {
    channel,
    sentFrames,
    pushCommand: async (cmd: HostCommand) => {
      handlers.message?.(JSON.stringify(cmd));
      await new Promise((r) => setImmediate(r));
    },
  };
}
