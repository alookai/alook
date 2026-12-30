import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { BotWebhookUpdateSchema } from "../community/bot-webhook";
import { isBotIdUniqueConflict } from "../db/queries/community/bot-errors";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  base64UrlToBytes,
  buildOwnerSigningInput,
  bytesToBase64Url,
  canonicalizeOwnerAuthJson,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  computeSha256Hex,
  extractMachineOwnerSecurity,
  validateOwnerCertStructure,
  verifyEd25519Signature,
  verifyOwnerControlEnvelope,
  type OwnerAuthEnvelope,
  type OwnerDeviceCert,
} from "./owner-auth-contract";
import { deriveSpake2PasswordScalar, spake2FinishB } from "./owner-auth-pake";

function makeKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  const pubKey = bytesToBase64Url(rawPub);
  const sign = (input: string) =>
    bytesToBase64Url(new Uint8Array(crypto.sign(null, Buffer.from(input, "utf8"), privateKey)));
  return { rawPub, pubKey, sign };
}

describe("owner-auth-contract, owner-auth-pake, bot-webhook, and bot-errors coverage", () => {
  it("covers extractMachineOwnerSecurity invalid JSON, base64UrlToBytes catch, verifyEd25519Signature catch, canonicalizeOwnerAuthJson toJSON, and computeSha256Hex Uint8Array", async () => {
    expect(extractMachineOwnerSecurity('{"ownerSecurity": broken')).toBeUndefined();
    expect(base64UrlToBytes("!!!not-valid-base64!!!")).toBeNull();
    expect(await verifyEd25519Signature("A".repeat(43), "msg", "B".repeat(86))).toBe(false);
    expect(await verifyEd25519Signature("bad", "msg", "bad")).toBe(false);

    const withToJson = { toJSON: () => ({ b: 2, a: 1 }) };
    expect(canonicalizeOwnerAuthJson(withToJson)).toBe('{"a":1,"b":2}');
    expect(await computeSha256Hex(new Uint8Array([1, 2, 3]))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("covers validateOwnerCertStructure mismatch/TTL branches and verifyOwnerControlEnvelope root-key & rev/TTL failures", async () => {
    const root = makeKeypair();
    const other = makeKeypair();
    const rootKeyId = await computeOwnerKeyId(root.rawPub);
    const otherKeyId = await computeOwnerKeyId(other.rawPub);
    const now = Date.now();

    const baseCert: OwnerDeviceCert = {
      v: 1,
      ownerUserId: "u_1",
      deviceKeyId: otherKeyId,
      devicePubKey: other.pubKey,
      deviceLabel: "Web",
      allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: now,
      expiresAt: now + 60_000,
      enrolledAt: now,
      maxLifetimeExp: now + OWNER_DEVICE_MAX_LIFETIME_MS,
      issuerKeyId: rootKeyId,
      issuerSig: "S".repeat(86),
    };

    expect(validateOwnerCertStructure(baseCert, { ownerUserId: "u_1", pubKey: root.pubKey }, now)).toMatchObject({
      ok: false, code: "OWNER_CERT_INVALID",
    });
    expect(validateOwnerCertStructure(baseCert, { ownerUserId: "u_1", keyId: rootKeyId }, now)).toMatchObject({
      ok: false, code: "OWNER_KEY_ID_MISMATCH",
    });
    expect(validateOwnerCertStructure(baseCert, { ownerUserId: "u_1" }, now, () => false)).toMatchObject({
      ok: false, code: "OWNER_KEY_ID_MISMATCH",
    });
    expect(validateOwnerCertStructure(baseCert, { ownerUserId: "u_1", issuerKeyId: otherKeyId }, now)).toMatchObject({
      ok: false, code: "OWNER_UNTRUSTED_SIGNER",
    });
    expect(validateOwnerCertStructure(
      { ...baseCert, expiresAt: now + OWNER_DEVICE_CERT_MAX_TTL_MS + 10_000 },
      { ownerUserId: "u_1" },
      now,
    )).toMatchObject({ ok: false, code: "OWNER_CERT_TTL_EXCEEDED" });

    // verifyOwnerControlEnvelope: root-signed valid, expired TTL, wrong root keyId, wrong pubKey, minRevocationRev > current
    const payload = { type: "machine:update" as const, machineId: "cm_1" };
    const payloadHash = await computeOwnerPayloadHash(payload);
    const makeRootEnv = (overrides: Partial<OwnerAuthEnvelope> = {}): OwnerAuthEnvelope => {
      const base = {
        v: 1 as const,
        alg: "ed25519" as const,
        keyId: rootKeyId,
        pubKey: root.pubKey,
        ownerUserId: "u_1",
        machineId: "cm_1",
        scope: "machine:update" as const,
        nonce: "N".repeat(22),
        iat: now,
        exp: now + 60_000,
        payloadHash,
        minRevocationRev: 2,
        ...overrides,
      };
      const input = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
        v: base.v, keyId: base.keyId, ownerUserId: base.ownerUserId, machineId: base.machineId,
        scope: base.scope, nonce: base.nonce, iat: base.iat, exp: base.exp,
        payloadHash: base.payloadHash, minRevocationRev: base.minRevocationRev,
      });
      return { ...base, sig: root.sign(input) };
    };

    const validEnv = makeRootEnv();
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: validEnv, expectedRootPubKey: root.pubKey, expectedRootKeyId: rootKeyId,
      expectedOwnerUserId: "u_1", expectedScope: "machine:update", expectedMachineId: "cm_1",
      expectedPayload: payload, currentRevocationRev: 3, nowMs: now,
    })).toBe(true);

    // Expired TTL
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: makeRootEnv({ exp: now - 120_000, iat: now - 180_000 }),
      expectedRootPubKey: root.pubKey, expectedRootKeyId: rootKeyId,
      expectedOwnerUserId: "u_1", expectedScope: "machine:update", expectedPayload: payload, nowMs: now,
    })).toBe(false);

    // Wrong root keyId
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: makeRootEnv({ keyId: otherKeyId }),
      expectedRootPubKey: root.pubKey, expectedRootKeyId: rootKeyId,
      expectedOwnerUserId: "u_1", expectedScope: "machine:update", expectedPayload: payload, nowMs: now,
    })).toBe(false);

    // Wrong pubKey
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: makeRootEnv({ pubKey: other.pubKey }),
      expectedRootPubKey: root.pubKey, expectedRootKeyId: rootKeyId,
      expectedOwnerUserId: "u_1", expectedScope: "machine:update", expectedPayload: payload, nowMs: now,
    })).toBe(false);

    // minRevocationRev exceeds currentRevocationRev
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: validEnv, expectedRootPubKey: root.pubKey, expectedRootKeyId: rootKeyId,
      expectedOwnerUserId: "u_1", expectedScope: "machine:update", expectedPayload: payload,
      currentRevocationRev: 1, nowMs: now,
    })).toBe(false);
  });

  it("covers SPAKE2 invalid point encoding, bot-webhook ownerAuth-only refine rejection, and bot-errors email/PK collision", async () => {
    const w = await deriveSpake2PasswordScalar("123456", "req_1", "u_1");
    await expect(spake2FinishB({
      w, pA: new Uint8Array(65), idA: new Uint8Array([1]), idB: new Uint8Array([2]),
    })).rejects.toThrow("SPAKE2_INVALID_POINT_ENCODING");

    // bot-webhook: body containing ONLY ownerAuth must fail refine (at least one mutable field required)
    const root = makeKeypair();
    const keyId = await computeOwnerKeyId(root.rawPub);
    const onlyAuth = BotWebhookUpdateSchema.safeParse({
      ownerAuth: {
        v: 1, alg: "ed25519", keyId, pubKey: root.pubKey, ownerUserId: "u_1",
        scope: "im:config_sync", nonce: "N".repeat(22), iat: Date.now(), exp: Date.now() + 60_000,
        payloadHash: "a".repeat(64), sig: "S".repeat(86),
      },
    });
    expect(onlyAuth.success).toBe(false);

    // bot-errors: user.email unique constraint & PRIMARY KEY user.id message
    expect(isBotIdUniqueConflict(new Error("UNIQUE constraint failed: user.email"))).toBe(true);
    expect(isBotIdUniqueConflict(new Error("PRIMARY KEY constraint failed: user.id"))).toBe(true);
    expect(isBotIdUniqueConflict(new Error("unrelated"))).toBe(false);
  });
});
