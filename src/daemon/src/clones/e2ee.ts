import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { writePrivateJsonAtomic } from "../cli/private-json-file.js";
import {
  E2EE_CT_RE,
  E2EE_IV_RE,
  E2EE_PUBKEY_RE,
  E2EE_TAG_RE,
  REMOTE_TUNNEL_MAX_BYTES,
  type E2eeEnvelope,
  type MachineTunnelReqFrame,
  type MachineTunnelResFrame,
} from "../server/contract.js";
import {
  E2EE_MAX_CLOCK_SKEW_MS,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  tunnelErrFrame,
  tunnelReplayKey,
  type TunnelReplayGuard,
} from "./e2ee-trust.js";

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const E2EE_INNER_VERSION = 2;

export class E2eeEnvelopeError extends Error {
  constructor(
    readonly code: "E2EE_STALE_ENVELOPE" | "E2EE_KEY_MISMATCH" | typeof E2EE_UPGRADE_REQUIRED_CODE,
    message: string,
  ) {
    super(message);
  }
}

export interface MachineE2eeKeyPair {
  pubKeyB64Url: string;
  privKeyObj: crypto.KeyObject;
}

export interface TunnelAadContext {
  src: string;
  dst: string;
  agentId: string;
  requestId: string;
  kind: "rpc" | "wake";
}

function pubKeyToB64Url(pub: crypto.KeyObject): string {
  const der = pub.export({ type: "spki", format: "der" }) as Buffer;
  return der.subarray(12).toString("base64url");
}

function rawPubToKey(b64: string): crypto.KeyObject {
  if (!E2EE_PUBKEY_RE.test(b64)) {
    throw new Error("invalid X25519 public key encoding");
  }
  const raw = Buffer.from(b64, "base64url");
  if (raw.byteLength !== 32) {
    throw new Error("invalid X25519 public key length");
  }
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function assertNonZeroSharedSecret(secret: Buffer): void {
  if (secret.byteLength !== 32 || secret.every((b) => b === 0)) {
    throw new Error("invalid X25519 shared secret");
  }
}

export function loadOrCreateMachineE2eeKey(filePath?: string): MachineE2eeKeyPair {
  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { pkcs8?: unknown } | null;
      const pkcs8 = parsed?.pkcs8;
      if (typeof pkcs8 === "string" && pkcs8.length > 0) {
        const privKeyObj = crypto.createPrivateKey({
          key: Buffer.from(pkcs8, "base64url"),
          format: "der",
          type: "pkcs8",
        });
        if (privKeyObj.asymmetricKeyType !== "x25519") {
          throw new Error("unsupported key type");
        }
        const publicKey = crypto.createPublicKey(privKeyObj);
        return { pubKeyB64Url: pubKeyToB64Url(publicKey), privKeyObj };
      }
    } catch {
      // Regenerate corrupted or incompatible key files below.
    }
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519");
  if (filePath) {
    const pkcs8 = (privateKey.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64url");
    writePrivateJsonAtomic(filePath, { pkcs8 });
  }
  return { pubKeyB64Url: pubKeyToB64Url(publicKey), privKeyObj: privateKey };
}

function deriveKeys(
  myPriv: crypto.KeyObject,
  epkKey: crypto.KeyObject,
  peerPubB64Url: string,
  requestId: string,
  isInitiator: boolean,
): { reqKey: Buffer; resKey: Buffer } {
  const peerPub = rawPubToKey(peerPubB64Url);
  const dh1 = isInitiator
    ? crypto.diffieHellman({ privateKey: epkKey, publicKey: peerPub })
    : crypto.diffieHellman({ privateKey: myPriv, publicKey: epkKey });
  const dh2 = crypto.diffieHellman({ privateKey: myPriv, publicKey: peerPub });
  assertNonZeroSharedSecret(dh1);
  assertNonZeroSharedSecret(dh2);
  const ikm = Buffer.concat([dh1, dh2]);
  return {
    reqKey: Buffer.from(crypto.hkdfSync("sha256", ikm, requestId, "alook-e2ee-req-v1", 32)),
    resKey: Buffer.from(crypto.hkdfSync("sha256", ikm, requestId, "alook-e2ee-res-v1", 32)),
  };
}

function aadFor(ctx: TunnelAadContext, epk: string): Buffer {
  return Buffer.from(
    JSON.stringify([ctx.src, ctx.dst, ctx.agentId, ctx.requestId, ctx.kind, epk]),
    "utf8",
  );
}

function gcmSeal(key: Buffer, epk: string, aad: Buffer, payload: unknown, issuedAt: number): E2eeEnvelope {
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(aad);
  const wrapped = { __e2eeV: E2EE_INNER_VERSION, issuedAt, payload };
  const ct = Buffer.concat([cipher.update(JSON.stringify(wrapped), "utf8"), cipher.final()]);
  return {
    epk,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ct: ct.toString("base64url"),
  };
}

function gcmOpen<T>(key: Buffer, aad: Buffer, env: E2eeEnvelope, nowMs: number): { payload: T; issuedAt: number } {
  if (
    !E2EE_PUBKEY_RE.test(env.epk)
    || !E2EE_IV_RE.test(env.iv)
    || !E2EE_TAG_RE.test(env.tag)
    || !E2EE_CT_RE.test(env.ct)
  ) {
    throw new E2eeEnvelopeError("E2EE_KEY_MISMATCH", "malformed E2EE envelope");
  }
  const iv = Buffer.from(env.iv, "base64url");
  const tag = Buffer.from(env.tag, "base64url");
  if (iv.byteLength !== GCM_IV_BYTES || tag.byteLength !== GCM_TAG_BYTES) {
    throw new E2eeEnvelopeError("E2EE_KEY_MISMATCH", "invalid AES-GCM IV or authentication tag length");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(Buffer.from(env.ct, "base64url")), decipher.final()]);
  const parsed = JSON.parse(plaintext.toString("utf8")) as {
    __e2eeV?: unknown;
    issuedAt?: unknown;
    payload?: unknown;
  } | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.__e2eeV !== E2EE_INNER_VERSION) {
    throw new E2eeEnvelopeError(E2EE_UPGRADE_REQUIRED_CODE, E2EE_UPGRADE_REQUIRED_ERROR);
  }
  if (
    !("payload" in parsed)
    || typeof parsed.issuedAt !== "number"
    || !Number.isSafeInteger(parsed.issuedAt)
    || parsed.issuedAt <= 0
    || Math.abs(nowMs - parsed.issuedAt) > E2EE_MAX_CLOCK_SKEW_MS
  ) {
    throw new E2eeEnvelopeError("E2EE_STALE_ENVELOPE", "E2EE envelope expired or clock skew exceeded");
  }
  return { payload: parsed.payload as T, issuedAt: parsed.issuedAt };
}

export function sealTunnelReq(
  myKey: MachineE2eeKeyPair,
  peerPubKey: string,
  ctx: TunnelAadContext,
  payload: unknown,
  now: () => number = Date.now,
): { envelope: E2eeEnvelope; resKey: Buffer } {
  const epk = crypto.generateKeyPairSync("x25519");
  const epkB64Url = pubKeyToB64Url(epk.publicKey);
  const { reqKey, resKey } = deriveKeys(myKey.privKeyObj, epk.privateKey, peerPubKey, ctx.requestId, true);
  return { envelope: gcmSeal(reqKey, epkB64Url, aadFor(ctx, epkB64Url), payload, now()), resKey };
}

export function openTunnelReq<T>(
  myKey: MachineE2eeKeyPair,
  sourcePubKey: string,
  ctx: TunnelAadContext,
  envelope: E2eeEnvelope,
  now: () => number = Date.now,
): { payload: T; resKey: Buffer; issuedAt: number } {
  const { reqKey, resKey } = deriveKeys(
    myKey.privKeyObj,
    rawPubToKey(envelope.epk),
    sourcePubKey,
    ctx.requestId,
    false,
  );
  const { payload, issuedAt } = gcmOpen<T>(reqKey, aadFor(ctx, envelope.epk), envelope, now());
  return { payload, resKey, issuedAt };
}

export function sealTunnelRes(
  resKey: Buffer,
  epk: string,
  ctx: TunnelAadContext,
  payload: unknown,
  now: () => number = Date.now,
): E2eeEnvelope {
  return gcmSeal(resKey, epk, aadFor(ctx, epk), payload, now());
}

export function openTunnelRes<T>(
  resKey: Buffer,
  ctx: TunnelAadContext,
  envelope: E2eeEnvelope,
  now: () => number = Date.now,
): T {
  return gcmOpen<T>(resKey, aadFor(ctx, envelope.epk), envelope, now()).payload;
}

export async function openAndSealTunnel<TReq, TRes>(params: {
  cmd: MachineTunnelReqFrame;
  selfMachineId: string | undefined;
  e2eeKey: MachineE2eeKeyPair | undefined;
  replayGuard?: TunnelReplayGuard;
  now?: () => number;
  handle: (payload: TReq, issuedAt: number) => Promise<TRes>;
}): Promise<MachineTunnelResFrame> {
  const { cmd, selfMachineId, e2eeKey, replayGuard, handle } = params;
  const now = params.now ?? Date.now;
  if (!selfMachineId || !e2eeKey) {
    return tunnelErrFrame(cmd.requestId, 503, "tunnel_unavailable", "remote machine E2EE tunnel unavailable");
  }
  const replayKey = replayGuard ? tunnelReplayKey(cmd) : null;
  if (replayGuard && replayKey && replayGuard.isDuplicate(replayKey, now())) {
    return tunnelErrFrame(cmd.requestId, 409, "E2EE_REPLAY_DETECTED", "replayed or duplicate E2EE tunnel requestId");
  }
  const aadCtx: TunnelAadContext = {
    src: cmd.sourceMachineId,
    dst: selfMachineId,
    agentId: cmd.agentId,
    requestId: cmd.requestId,
    kind: cmd.kind,
  };
  let payload: TReq;
  let resKey: Buffer;
  let issuedAt: number;
  try {
    ({ payload, resKey, issuedAt } = openTunnelReq<TReq>(e2eeKey, cmd.sourcePubKey, aadCtx, cmd.envelope, now));
  } catch (err) {
    if (err instanceof E2eeEnvelopeError && err.code === E2EE_UPGRADE_REQUIRED_CODE) {
      return tunnelErrFrame(cmd.requestId, 426, E2EE_UPGRADE_REQUIRED_CODE, err.message);
    }
    if (err instanceof E2eeEnvelopeError && err.code === "E2EE_STALE_ENVELOPE") {
      return tunnelErrFrame(cmd.requestId, 409, "E2EE_STALE_ENVELOPE", err.message);
    }
    return tunnelErrFrame(cmd.requestId, 409, "E2EE_KEY_MISMATCH", "E2EE key mismatch or tampered envelope");
  }
  if (replayGuard && replayKey) {
    try {
      if (!replayGuard.claim(replayKey, issuedAt, now())) {
        return tunnelErrFrame(cmd.requestId, 409, "E2EE_REPLAY_DETECTED", "replayed or duplicate E2EE tunnel requestId");
      }
    } catch (err) {
      if (err instanceof E2eeTrustStoreError) return tunnelErrFrame(cmd.requestId, 429, err.code, err.message);
      throw err;
    }
  }
  const result = await handle(payload, issuedAt);
  const envelope = sealTunnelRes(resKey, e2eeKey.pubKeyB64Url, aadCtx, result, now);
  if (envelope.ct.length > REMOTE_TUNNEL_MAX_BYTES) {
    return tunnelErrFrame(
      cmd.requestId,
      413,
      "PAYLOAD_TOO_LARGE",
      "encrypted remote response exceeds tunnel limit",
    );
  }
  return {
    type: "machine:tunnel_res",
    requestId: cmd.requestId,
    status: 200,
    envelope,
  };
}
