import * as crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BotCreationDecisionSchema,
  BotWebhookUpdateSchema,
  CommunityAgentSendRequestSchema,
  CommunityBotActivationRequestSchema,
  CommunityBotCreateRequestSchema,
  DiagnosticCollectCommandSchema,
  EmailApproveSendCommandSchema,
  EmailConnectCommandSchema,
  HostReadyMessageSchema,
  ImConfigSyncCommandSchema,
  ImQrStartCommandSchema,
  LocalClonesTeardownRemoteCommandSchema,
  LocalTriggerCommandSchema,
  LocalTriggerRequestSchema,
  MachineAccountsManageCommandSchema,
  MachineUpdateRuntimeCommandSchema,
  PiiCommandSchema,
  PiiRequestSchema,
  stripUntrustedRuntimeConfigOverrides,
} from "../src/index";
import { HostCommandSchema } from "../src/community/cli-contract";
import {
  OWNER_PAIR_CONFIRM_A_DOMAIN,
  OWNER_PAIR_CONFIRM_B_DOMAIN,
} from "../src/contracts/owner-auth-pake";
import {
  OWNER_ALL_DELEGATABLE_SCOPES,
  isOwnerSecurityInventoryProtected,
  OWNER_AUTH_CAPABILITY_HEADER,
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CLOCK_SKEW_MS,
  OWNER_AUTH_CTRL_DOMAIN,
  OWNER_AUTH_EPHEMERAL_MAX_TTL_MS,
  OWNER_AUTH_MSG_DOMAIN,
  OWNER_AUTH_RENEW_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_AUTH_SCOPES,
  OWNER_DEVICE_CERT_MAX_TTL_MS,
  OWNER_DEVICE_MAX_LIFETIME_MS,
  OWNER_DEVICE_WS_TYPES,
  OWNER_MESSAGE_AUTH_EMBED_KIND,
  OWNER_MSG_SIG_CAPABILITY,
  OWNER_REVOCATION_MAX_TTL_MS,
  OWNER_SIG_ENFORCED_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
  OWNER_UNVERIFIED_TAG,
  OptionalOwnerAuthBodySchema,
  OwnerAuthEnvelopeSchema,
  OwnerDeviceCertSchema,
  OwnerDeviceWsFrameSchema,
  OwnerMessageAuthEmbedSchema,
  OwnerRevocationListHostCommandSchema,
  OwnerRevocationListSchema,
  OwnerSecurityInventoryPutSchema,
  OwnerSecurityInventorySchema,
  base64UrlToBytes,
  buildBotAddedPayloadCandidates,
  buildBotUpdatedPayloadCandidates,
  unpackStoredBotProfileOwnerAuth,
  buildOwnerSigningInput,
  buildSpake2PairingContext,
  bytesToBase64Url,
  canonicalizeOwnerAuthJson,
  computeOwnerKeyId,
  computeOwnerPayloadHash,
  computePairingConfirmA,
  computePairingConfirmB,
  computeSha256Hex,
  constantTimeEqualBytes,
  createSpake2Submit,
  deriveSpake2PasswordScalar,
  extractMachineOwnerSecurity,
  findRawOwnerMessageAuthEmbed,
  isBotMessageCertScopes,
  isScopeAllowedByCert,
  normalizeDecisionCardForHash,
  normalizeOwnerSignedPayload,
  spake2FinishB,
  validateOwnerCertStructure,
  verifyEd25519Signature,
  verifyOwnerControlEnvelope,
  verifyOwnerDeviceCert,
  verifyOwnerRevocationListSignature,
  verifyOwnerSecurityInventoryProof,
  verifySpake2ConfirmA,
} from "../src/contracts/owner-auth-contract";
import { toAgentMessages } from "../src/db/queries/community/agent-inbox";
import { BotIdConflictError, createBot } from "../src/db/queries/community/bot";
import { isBotIdUniqueConflict } from "../src/db/queries/community/bot-creation-helpers";

const PUB = "A".repeat(43);
const SIG = "B".repeat(86);
const KID = "C".repeat(22);
const NONCE = "D".repeat(24);
const HASH = "a".repeat(64);
const NOW = 1_700_000_000_000;

function makeCert(overrides: Record<string, unknown> = {}) {
  return {
    v: 1 as const,
    ownerUserId: "usr_1",
    deviceKeyId: KID,
    devicePubKey: PUB,
    deviceLabel: "iPhone",
    allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    issuedAt: NOW,
    expiresAt: NOW + OWNER_DEVICE_CERT_MAX_TTL_MS,
    enrolledAt: NOW,
    maxLifetimeExp: NOW + OWNER_DEVICE_MAX_LIFETIME_MS,
    issuerKeyId: "E".repeat(22),
    issuerSig: SIG,
    ...overrides,
  };
}

async function makeTestKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const rawPub = new Uint8Array(spki.subarray(spki.length - 32));
  const pubKey = bytesToBase64Url(rawPub);
  const keyId = await computeOwnerKeyId(rawPub);
  const sign = (input: string) =>
    bytesToBase64Url(new Uint8Array(crypto.sign(null, Buffer.from(input, "utf8"), privateKey)));
  return { rawPub, pubKey, keyId, sign };
}

function makeEnv(overrides: Record<string, unknown> = {}) {
  return {
    v: 1 as const,
    alg: "ed25519" as const,
    keyId: KID,
    pubKey: PUB,
    ownerUserId: "usr_1",
    machineId: "cm_1",
    scope: "pii:manage" as const,
    nonce: NONCE,
    iat: NOW,
    exp: NOW + 60_000,
    payloadHash: HASH,
    sig: SIG,
    ...overrides,
  };
}

describe("owner-auth-contract V2", () => {
  it("locks capabilities, 7 distinct domains, limits, scopes, and unified tag", () => {
    expect(OWNER_SIG_VERIFY_CAPABILITY).toBe("owner-sig-v1");
    expect(OWNER_SIG_ENFORCED_CAPABILITY).toBe("owner-sig-enforced-v1");
    expect(OWNER_MSG_SIG_CAPABILITY).toBe("owner-msg-sig-v1");
    expect(OWNER_AUTH_CAPABILITY_HEADER).toBe("x-alook-owner-auth-v1");
    expect(OWNER_UNVERIFIED_TAG).toBe("[UNVERIFIED]");
    const domains = [
      OWNER_AUTH_CTRL_DOMAIN,
      OWNER_AUTH_CERT_DOMAIN,
      OWNER_AUTH_REVOKE_DOMAIN,
      OWNER_AUTH_MSG_DOMAIN,
      OWNER_AUTH_RENEW_DOMAIN,
      OWNER_PAIR_CONFIRM_B_DOMAIN,
      OWNER_PAIR_CONFIRM_A_DOMAIN,
    ];
    expect(new Set(domains).size).toBe(7);
    for (const d of domains) expect(d.endsWith("\n")).toBe(true);
    expect(OWNER_AUTH_EPHEMERAL_MAX_TTL_MS).toBe(120_000);
    expect(OWNER_AUTH_CLOCK_SKEW_MS).toBe(5 * 60_000);
    expect(OWNER_DEVICE_CERT_MAX_TTL_MS).toBe(30 * 86_400_000);
    expect(OWNER_DEVICE_MAX_LIFETIME_MS).toBe(90 * 86_400_000);
    expect(OWNER_REVOCATION_MAX_TTL_MS).toBe(30 * 86_400_000);
    expect(OWNER_AUTH_SCOPES).toEqual(
      expect.arrayContaining(["bot:delete", "diagnostics:collect", "machine:delete", "machine:update", "bot:message"]),
    );
    expect(OWNER_AUTH_SCOPES).not.toContain("remote:policy");
    expect(OWNER_AUTH_SCOPES).not.toContain("owner:policy");
    expect(isScopeAllowedByCert(OWNER_ALL_DELEGATABLE_SCOPES, "pii:manage")).toBe(true);
    expect(isScopeAllowedByCert(OWNER_ALL_DELEGATABLE_SCOPES, "owner:rebind")).toBe(false);
    expect(isScopeAllowedByCert(OWNER_ALL_DELEGATABLE_SCOPES, "owner:inventory")).toBe(false);
    expect(isScopeAllowedByCert(["message:send"], "pii:manage")).toBe(false);
  });

  it("canonicalizes JSON deterministically and rejects unsafe numbers, cycles, and deep nesting", () => {
    const a = { z: 1, a: { d: true, b: [3, { y: "hi", x: null }, undefined] }, m: "ok", skip: undefined };
    const b = { m: "ok", a: { b: [3, { x: null, y: "hi" }, undefined], d: true }, z: 1 };
    expect(canonicalizeOwnerAuthJson(a)).toBe(canonicalizeOwnerAuthJson(b));
    expect(canonicalizeOwnerAuthJson(-0)).toBe("0");

    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, 2 ** 53]) {
      expect(() => canonicalizeOwnerAuthJson({ n: bad })).toThrow("OWNER_AUTH_CANONICAL_UNSAFE_NUMBER");
    }
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalizeOwnerAuthJson(cycle)).toThrow("OWNER_AUTH_CANONICAL_CYCLE");
    let deep: unknown = { leaf: 1 };
    for (let i = 0; i < 40; i += 1) deep = { nested: deep };
    expect(() => canonicalizeOwnerAuthJson(deep)).toThrow("OWNER_AUTH_CANONICAL_DEPTH_EXCEEDED");
  });

  it("validates unified envelope, 90d cert, 48h revocation list, and RFC 9382 SPAKE2-P256 pairing", async () => {
    const cert = makeCert();
    expect(OwnerDeviceCertSchema.safeParse(cert).success).toBe(true);
    expect(OwnerDeviceCertSchema.safeParse({ ...cert, allowedScopes: ["owner:rebind"] }).success).toBe(false);
    expect(OwnerDeviceCertSchema.safeParse({ ...cert, enrolledAt: undefined }).success).toBe(false);

    const revList = {
      v: 1 as const,
      ownerUserId: "usr_1",
      rev: 1,
      revokedKeyIds: [KID],
      issuedAt: NOW,
      expiresAt: NOW + 48 * 3_600_000,
      issuerKeyId: KID,
      issuerSig: SIG,
    };
    expect(OwnerRevocationListSchema.safeParse(revList).success).toBe(true);
    expect(OwnerRevocationListSchema.safeParse({ ...revList, expiresAt: undefined }).success).toBe(false);
    const { issuerSig: _rs, ...unsignedRev } = revList;
    const { issuerSig: _cs, ...unsignedCert } = cert;
    expect(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, unsignedRev).startsWith(OWNER_AUTH_REVOKE_DOMAIN))
      .toBe(true);
    expect(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, unsignedCert).startsWith(OWNER_AUTH_CERT_DOMAIN))
      .toBe(true);
    expect(OwnerSecurityInventoryPutSchema.safeParse({
      primaryDeviceLabel: "Mac", trustedDevices: [], revocationList: revList,
    }).success).toBe(true);

    // Unified envelope covers both control (alook-owner-ctrl-v1) and message:send (alook-owner-msg-v1)
    const ctrlEnv = makeEnv({ cert, minRevocationRev: 2 });
    expect(OwnerAuthEnvelopeSchema.safeParse(ctrlEnv).success).toBe(true);
    expect(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
      v: 1, keyId: KID, ownerUserId: "usr_1", machineId: "cm_1", scope: "pii:manage",
      nonce: NONCE, iat: NOW, exp: NOW + 60_000, payloadHash: HASH, minRevocationRev: 2,
    }).startsWith(OWNER_AUTH_CTRL_DOMAIN)).toBe(true);
    const msgEnv = {
      v: 1 as const,
      keyId: KID,
      ownerUserId: "usr_1",
      scope: "message:send" as const,
      iat: NOW,
      nonce: NONCE,
      payloadHash: HASH,
      sig: SIG,
    };
    expect(OwnerAuthEnvelopeSchema.safeParse(msgEnv).success).toBe(true);
    expect(buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1, ownerUserId: "usr_1", scope: "message:send", keyId: KID, iat: NOW, nonce: NONCE, payloadHash: HASH,
    }).startsWith(OWNER_AUTH_MSG_DOMAIN)).toBe(true);
    expect(buildOwnerSigningInput(OWNER_AUTH_RENEW_DOMAIN, {
      v: 1, ownerUserId: "usr_1", deviceKeyId: KID, iat: NOW, nonce: NONCE,
    }).startsWith(OWNER_AUTH_RENEW_DOMAIN)).toBe(true);

    // RFC 9382 Appendix B/C exact SPAKE2-P256-SHA256-HKDF-HMAC test vector (Party B prod + exact Party A vector)
    const fromHex = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
    const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
    const rfcW = fromHex("2ee57912099d31560b3a44b1184b9b4866e904c49d12ac5042c97dca461b1a5f");
    const rfcPA = fromHex(
      "04a56fa807caaa53a4d28dbb9853b9815c61a411118a6fe516a8798434751470f9"
      + "010153ac33d0d5f2047ffdb1a3e42c9b4e6be662766e1eeb4116988ede5f912c",
    );
    const rfcY = fromHex("dcb60106f276b02606d8ef0a328c02e4b629f84f89786af5befb0bc75b6e66be");
    const idServer = new TextEncoder().encode("server");
    const idClient = new TextEncoder().encode("client");
    const rfcB = await spake2FinishB({ w: rfcW, pA: rfcPA, idA: idServer, idB: idClient, y: rfcY });
    expect(toHex(rfcB.pB)).toBe(
      "0406557e482bd03097ad0cbaa5df82115460d951e3451962f1eaf4367a420676d0"
      + "9857ccbc522686c83d1852abfa8ed6e4a1155cf8f1543ceca528afb591a1e0b7",
    );
    expect(toHex(rfcB.KcA)).toBe("00c12546835755c86d8c0db7851ae86f");
    expect(toHex(rfcB.KcB)).toBe("a9fa3406c3b781b93d804485430ca27a");
    expect(constantTimeEqualBytes(rfcB.KcA, fromHex("00c12546835755c86d8c0db7851ae86f"))).toBe(true);

    // Alook 6-digit Apple 2FA SPAKE2 pairing: deterministic match, wrong code mismatch, off-curve rejection
    const pairCtx = buildSpake2PairingContext({ ownerUserId: "usr_1", rootKeyId: KID, requestId: "req_1" });
    const wGood = await deriveSpake2PasswordScalar("482917", "req_1", "usr_1");
    const wBad = await deriveSpake2PasswordScalar("482918", "req_1", "usr_1");
    const resB1 = await spake2FinishB({ w: wGood, pA: rfcPA, ...pairCtx, y: rfcY });
    const resB2 = await spake2FinishB({ w: wGood, pA: rfcPA, ...pairCtx, y: rfcY });
    const wrongB = await spake2FinishB({ w: wBad, pA: rfcPA, ...pairCtx, y: rfcY });
    const tagB1 = await computePairingConfirmB(resB1.KcB, {
      requestId: "req_1", devicePubKey: PUB, deviceLabel: "iPhone",
    });
    const tagB2 = await computePairingConfirmB(resB2.KcB, {
      requestId: "req_1", devicePubKey: PUB, deviceLabel: "iPhone",
    });
    const wrongTagB = await computePairingConfirmB(wrongB.KcB, {
      requestId: "req_1", devicePubKey: PUB, deviceLabel: "iPhone",
    });
    expect(tagB1).toBe(tagB2);
    expect(wrongTagB).not.toBe(tagB1);
    const tagA1 = await computePairingConfirmA(resB1.KcA, {
      requestId: "req_1", devicePubKey: PUB, rootKeyId: KID,
    });
    const tagA2 = await computePairingConfirmA(resB2.KcA, {
      requestId: "req_1", devicePubKey: PUB, rootKeyId: KID,
    });
    expect(tagA1).toBe(tagA2);
    const submitOut = await createSpake2Submit({
      code: "482917", requestId: "req_1", ownerUserId: "usr_1",
      rootKeyId: KID, pA: rfcPA, devicePubKey: PUB, deviceLabel: "iPhone",
    });
    const confirmAFields = { requestId: "req_1", devicePubKey: PUB, rootKeyId: KID };
    const confirmAForSubmit = await computePairingConfirmA(submitOut.KcA, confirmAFields);
    expect(await verifySpake2ConfirmA(submitOut.KcA, confirmAFields, confirmAForSubmit)).toBe(true);
    expect(await verifySpake2ConfirmA(submitOut.KcA, confirmAFields, "X".repeat(43))).toBe(false);
    const offCurve = new Uint8Array(65);
    offCurve[0] = 0x04;
    offCurve[64] = 1;
    await expect(spake2FinishB({ w: wGood, pA: offCurve, ...pairCtx })).rejects.toThrow("SPAKE2_POINT_NOT_ON_CURVE");
    await expect(spake2FinishB({ w: wGood, pA: new Uint8Array(64), ...pairCtx }))
      .rejects.toThrow("SPAKE2_INVALID_POINT_ENCODING");

    // Projective arithmetic edge cases: zero scalars, boundary scalars (1, N-1), and P + (-P) = infinity
    const zeroScalar = new Uint8Array(32);
    await expect(spake2FinishB({ w: zeroScalar, pA: rfcPA, ...pairCtx, y: rfcY }))
      .rejects.toThrow("SPAKE2_ZERO_SCALAR");
    await expect(spake2FinishB({ w: wGood, pA: rfcPA, ...pairCtx, y: zeroScalar }))
      .rejects.toThrow("SPAKE2_ZERO_SCALAR");
    const scalarOne = new Uint8Array(32);
    scalarOne[31] = 1;
    const scalarNMinus1 = fromHex("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632550");
    const edgeOne = await spake2FinishB({ w: wGood, pA: rfcPA, ...pairCtx, y: scalarOne });
    const edgeNMinus1 = await spake2FinishB({ w: wGood, pA: rfcPA, ...pairCtx, y: scalarNMinus1 });
    expect(edgeOne.pB).toHaveLength(65);
    expect(edgeOne.pB[0]).toBe(0x04);
    expect(edgeNMinus1.pB).toHaveLength(65);
    expect(toHex(edgeOne.pB)).not.toBe(toHex(edgeNMinus1.pB));
    // When w = 1 and pA = M, pA - w*M = O -> K = y*O = O -> fail-closed SPAKE2_INFINITY_POINT
    const pAEqualsM = fromHex(
      "04886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12f"
      + "5ff355163e43ce224e0b0e65ff02ac8e5c7be09419c785e0ca547d55a12e2d20",
    );
    await expect(spake2FinishB({ w: scalarOne, pA: pAEqualsM, ...pairCtx, y: rfcY }))
      .rejects.toThrow("SPAKE2_INFINITY_POINT");

    expect(validateOwnerCertStructure(cert, { ownerUserId: "usr_1", keyId: KID, scope: "pii:manage" }, NOW))
      .toEqual({ ok: true });
    expect(validateOwnerCertStructure(cert, { ownerUserId: "usr_1", keyId: KID, scope: "owner:rebind" }, NOW).ok)
      .toBe(false);

    expect(OWNER_DEVICE_WS_TYPES).toContain("owner_device:submit");
    expect(OwnerDeviceWsFrameSchema.safeParse({
      type: "owner_device:request",
      requestId: "req_1",
      kind: "pair",
      deviceLabel: "iPhone",
      requestedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
    }).success).toBe(true);
    expect(OwnerDeviceWsFrameSchema.safeParse({
      type: "owner_device:challenge",
      requestId: "req_1",
      ownerRootPubKey: PUB,
      rootKeyId: KID,
      pakeA: bytesToBase64Url(rfcPA),
    }).success).toBe(true);
    expect(OwnerDeviceWsFrameSchema.safeParse({
      type: "owner_device:submit",
      requestId: "req_1",
      devicePubKey: PUB,
      deviceKeyId: KID,
      deviceLabel: "iPhone",
      pakeB: bytesToBase64Url(resB1.pB),
      confirmB: tagB1,
    }).success).toBe(true);
    expect(OwnerDeviceWsFrameSchema.safeParse({
      type: "owner_device:reject",
      requestId: "req_1",
      reason: "wrong_code",
      attemptsLeft: 2,
    }).success).toBe(true);

    // verifyOwnerControlEnvelope: delegated cert (P1-1) + root-signed edge failures
    const root = await makeTestKeypair();
    const dev = await makeTestKeypair();
    const unsignedDevCert = {
      v: 1 as const, ownerUserId: "usr_1", deviceKeyId: dev.keyId, devicePubKey: dev.pubKey,
      deviceLabel: "Phone A", allowedScopes: OWNER_ALL_DELEGATABLE_SCOPES,
      issuedAt: NOW, expiresAt: NOW + OWNER_DEVICE_CERT_MAX_TTL_MS,
      enrolledAt: NOW, maxLifetimeExp: NOW + OWNER_DEVICE_MAX_LIFETIME_MS, issuerKeyId: root.keyId,
    };
    const devCert = {
      ...unsignedDevCert,
      issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, unsignedDevCert)),
    };
    const delPayload = { type: "machine:delete" as const, machineId: "cm_1" };
    const delHash = await computeOwnerPayloadHash(delPayload);
    const unsignedDelEnv = {
      v: 1 as const, keyId: dev.keyId, ownerUserId: "usr_1", machineId: "cm_1",
      scope: "machine:delete" as const, nonce: NONCE, iat: NOW, exp: NOW + 60_000, payloadHash: delHash,
    };
    const delEnv = {
      ...unsignedDelEnv, cert: devCert,
      sig: dev.sign(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, unsignedDelEnv)),
    };
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: delEnv, expectedRootPubKey: root.pubKey, expectedRootKeyId: root.keyId,
      expectedOwnerUserId: "usr_1", expectedScope: "machine:delete", expectedMachineId: "cm_1",
      expectedPayload: delPayload, revokedKeyIds: ["Z".repeat(22)], currentRevocationRev: 5, nowMs: NOW,
    })).toBe(true);
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: delEnv, expectedRootPubKey: root.pubKey, expectedRootKeyId: root.keyId,
      expectedOwnerUserId: "usr_1", expectedScope: "machine:delete", expectedMachineId: "cm_1",
      expectedPayload: delPayload, revokedKeyIds: [dev.keyId], currentRevocationRev: 5, nowMs: NOW,
    })).toBe(false);

    expect(await verifyOwnerDeviceCert(devCert, root.pubKey, { nowMs: NOW })).toBe(true);
    expect(await verifyOwnerDeviceCert({ ...devCert, issuerSig: SIG }, root.pubKey, { nowMs: NOW })).toBe(false);
    const invPayload = {
      type: "owner:inventory", ownerUserId: "usr_1", primaryDeviceLabel: "Mac #1", trustedDevices: [],
    };
    const unsignedInvEnv = {
      v: 1 as const, keyId: root.keyId, ownerUserId: "usr_1", scope: "owner:inventory" as const,
      nonce: NONCE, iat: NOW, exp: NOW + 60_000, payloadHash: await computeOwnerPayloadHash(invPayload),
    };
    const invEnv = {
      ...unsignedInvEnv,
      sig: root.sign(buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, unsignedInvEnv)),
    };
    expect(await verifyOwnerSecurityInventoryProof({
      inventory: { primaryDeviceLabel: "Mac #1", trustedDevices: [] },
      ownerAuth: invEnv,
      expectedRootPubKey: root.pubKey,
      expectedOwnerUserId: "usr_1",
      nowMs: NOW,
    })).toBe(true);
    // validateOwnerCertStructure mismatch/TTL branches
    type CertCase = [
      typeof devCert,
      Parameters<typeof validateOwnerCertStructure>[1],
      string,
      (() => boolean)?,
    ];
    const certCases: CertCase[] = [
      [devCert, { ownerUserId: "usr_1", pubKey: root.pubKey }, "OWNER_CERT_INVALID"],
      [devCert, { ownerUserId: "usr_1", keyId: root.keyId }, "OWNER_KEY_ID_MISMATCH"],
      [devCert, { ownerUserId: "usr_1" }, "OWNER_KEY_ID_MISMATCH", () => false],
      [devCert, { ownerUserId: "usr_1", issuerKeyId: dev.keyId }, "OWNER_UNTRUSTED_SIGNER"],
      [
        { ...devCert, expiresAt: NOW + OWNER_DEVICE_CERT_MAX_TTL_MS + 10_000 },
        { ownerUserId: "usr_1" },
        "OWNER_CERT_TTL_EXCEEDED",
      ],
    ];
    for (const [c, opts, code, checkId] of certCases) {
      expect(validateOwnerCertStructure(c, opts, NOW, checkId)).toMatchObject({ ok: false, code });
    }

    // verifyOwnerControlEnvelope root-signed valid + TTL/keyId/pubKey/minRevocationRev failures
    const updPayload = { type: "machine:update" as const, machineId: "cm_1" };
    const updHash = await computeOwnerPayloadHash(updPayload);
    const makeRootEnv = (overrides: Record<string, unknown> = {}) => {
      const base = {
        v: 1 as const, alg: "ed25519" as const, keyId: root.keyId, pubKey: root.pubKey,
        ownerUserId: "usr_1", machineId: "cm_1", scope: "machine:update" as const,
        nonce: NONCE, iat: NOW, exp: NOW + 60_000, payloadHash: updHash, minRevocationRev: 2, ...overrides,
      };
      const input = buildOwnerSigningInput(OWNER_AUTH_CTRL_DOMAIN, {
        v: base.v, keyId: base.keyId, ownerUserId: base.ownerUserId, machineId: base.machineId,
        scope: base.scope, nonce: base.nonce, iat: base.iat, exp: base.exp,
        payloadHash: base.payloadHash, minRevocationRev: base.minRevocationRev,
      });
      return { ...base, sig: root.sign(input) };
    };
    const validRootEnv = makeRootEnv();
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: validRootEnv, expectedRootPubKey: root.pubKey, expectedRootKeyId: root.keyId,
      expectedOwnerUserId: "usr_1", expectedScope: "machine:update", expectedMachineId: "cm_1",
      expectedPayload: updPayload, currentRevocationRev: 3, nowMs: NOW,
    })).toBe(true);
    // Step 1 widened clock skew: +-4m30s accepted, +-5m01s rejected
    const skewOk = 270_000;
    const skewBad = 301_000;
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: makeRootEnv({ iat: NOW + skewOk, exp: NOW + skewOk + 60_000 }),
      expectedRootPubKey: root.pubKey, expectedRootKeyId: root.keyId, expectedOwnerUserId: "usr_1",
      expectedScope: "machine:update", expectedMachineId: "cm_1", expectedPayload: updPayload,
      currentRevocationRev: 3, nowMs: NOW,
    })).toBe(true);
    expect(await verifyOwnerControlEnvelope({
      ownerAuth: makeRootEnv({ iat: NOW - skewOk - 60_000, exp: NOW - skewOk }),
      expectedRootPubKey: root.pubKey, expectedRootKeyId: root.keyId, expectedOwnerUserId: "usr_1",
      expectedScope: "machine:update", expectedMachineId: "cm_1", expectedPayload: updPayload,
      currentRevocationRev: 3, nowMs: NOW,
    })).toBe(true);
    for (const [env, rev] of [
      [makeRootEnv({ iat: NOW + skewBad, exp: NOW + skewBad + 60_000 }), 3],
      [makeRootEnv({ exp: NOW - skewBad, iat: NOW - skewBad - 60_000 }), 3],
      [makeRootEnv({ keyId: dev.keyId }), 3],
      [makeRootEnv({ pubKey: dev.pubKey }), 3],
      [validRootEnv, 1],
    ] as const) {
      expect(await verifyOwnerControlEnvelope({
        ownerAuth: env, expectedRootPubKey: root.pubKey, expectedRootKeyId: root.keyId,
        expectedOwnerUserId: "usr_1", expectedScope: "machine:update", expectedPayload: updPayload,
        currentRevocationRev: rev, nowMs: NOW,
      })).toBe(false);
    }

    // SPAKE2 invalid point encoding, canonicalize toJSON, Uint8Array sha256, base64/verify catches
    await expect(spake2FinishB({
      w: wGood, pA: new Uint8Array(65), idA: new Uint8Array([1]), idB: new Uint8Array([2]),
    })).rejects.toThrow("SPAKE2_INVALID_POINT_ENCODING");
    expect(canonicalizeOwnerAuthJson({ toJSON: () => ({ b: 2, a: 1 }) })).toBe('{"a":1,"b":2}');
    expect(await computeSha256Hex(new Uint8Array([1, 2, 3]))).toMatch(/^[0-9a-f]{64}$/);
    expect(base64UrlToBytes("!!!not-valid-base64!!!")).toBeNull();
    expect(await verifyEd25519Signature("A".repeat(43), "msg", "B".repeat(86))).toBe(false);
    expect(await verifyEd25519Signature("bad", "msg", "bad")).toBe(false);
  });

  it("verifies crypto helpers, Ed25519 signatures, strict schemas, and 20-entry bot-creation cap", async () => {
    const hash = await computeOwnerPayloadHash({ b: 2, a: 1 });
    expect(hash).toBe(crypto.createHash("sha256").update('{"a":1,"b":2}', "utf8").digest("hex"));
    const kp = await makeTestKeypair();
    expect(base64UrlToBytes(kp.pubKey)?.byteLength).toBe(32);
    expect(kp.keyId).toBe(
      crypto.createHash("sha256").update(kp.rawPub).digest().subarray(0, 16).toString("base64url"),
    );
    const sigB64 = kp.sign("hello");
    expect(await verifyEd25519Signature(kp.pubKey, "hello", sigB64)).toBe(true);
    expect(await verifyEd25519Signature(kp.pubKey, "tampered", sigB64)).toBe(false);
    const okRevUnsigned = {
      v: 1 as const, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
      issuedAt: NOW, expiresAt: NOW + OWNER_REVOCATION_MAX_TTL_MS, issuerKeyId: kp.keyId,
    };
    const okRevSig = kp.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, okRevUnsigned));
    expect(await verifyOwnerRevocationListSignature({ ...okRevUnsigned, issuerSig: okRevSig }, kp.pubKey, "usr_1"))
      .toBe(true);
    const overRevUnsigned = { ...okRevUnsigned, expiresAt: NOW + OWNER_REVOCATION_MAX_TTL_MS + 1 };
    const overRevSig = kp.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, overRevUnsigned));
    expect(await verifyOwnerRevocationListSignature({ ...overRevUnsigned, issuerSig: overRevSig }, kp.pubKey, "usr_1"))
      .toBe(false);

    const ownerAuth = makeEnv();
    const cases: ReadonlyArray<readonly [{ safeParse: (v: unknown) => { success: boolean } }, unknown]> = [
      [PiiRequestSchema, { requestId: "r1", operation: { action: "list" }, ownerAuth }],
      [PiiCommandSchema, {
        type: "pii:manage", botId: "b1", requestId: "r1",
        operation: { action: "remove", pluginId: "p1", expectedRevision: 1 }, ownerAuth,
      }],
      [MachineAccountsManageCommandSchema, {
        type: "accounts:manage", requestId: "r2", operation: { type: "list" }, ownerAuth,
      }],
      [ImConfigSyncCommandSchema, {
        type: "im:config_sync", botId: "b1", triggerId: "t1", provider: "wechat",
        action: "allow_sender", senderId: "alice", ownerAuth,
      }],
      [ImQrStartCommandSchema, {
        type: "im:qr_start", requestId: "r3", botId: "b1", triggerId: "t1", provider: "wechat", ownerAuth,
      }],
      [EmailConnectCommandSchema, {
        type: "email:connect", requestId: "r4", botId: "b1", triggerId: "t2", provider: "gmail",
        accountEmail: "o@example.com", appPassword: "abcdefghijklmnop", ownerAuth,
      }],
      [EmailApproveSendCommandSchema, {
        type: "email:approve_send", requestId: "r5", botId: "b1", approvalId: "a1",
        decision: "approve", digest: HASH, ownerAuth,
      }],
      [LocalClonesTeardownRemoteCommandSchema, { type: "local_clones:teardown_remote", agentId: "b1", ownerAuth }],
      [LocalTriggerRequestSchema, {
        operation: { action: "runNow", triggerId: "lt_abcdef" },
        ownerAuth: makeEnv({ scope: "local_triggers:manage" }),
      }],
      [LocalTriggerCommandSchema, {
        type: "local_triggers:manage", botId: "b1", requestId: "r6",
        operation: { action: "delete", triggerId: "lt_abcdef" },
        ownerAuth: makeEnv({ scope: "local_triggers:manage" }),
      }],
      [DiagnosticCollectCommandSchema, {
        type: "diagnostics:collect", reportId: "dbr_1", agentId: "b1", fromMs: 0, deadlineAt: 87_000_000,
        clientNonce: NONCE, ownerAuth: makeEnv({ scope: "diagnostics:collect" }),
      }],
      [HostCommandSchema, { type: "bot:added", botId: "b1", name: "Maia", ownerAuth }],
      [HostCommandSchema, { type: "bot:updated", botId: "b1", name: "Maia", ownerAuth }],
      [HostCommandSchema, {
        type: "bot:removed", botId: "b1", reason: "deleted", ownerAuth: makeEnv({ scope: "bot:delete" }),
      }],
      [HostCommandSchema, { type: "machine:update", ownerAuth: makeEnv({ scope: "machine:update" }) }],
      [OptionalOwnerAuthBodySchema, { ownerAuth, remoteTeardownOwnerAuth: ownerAuth }],
      [CommunityBotActivationRequestSchema, { active: false, ownerAuth, remoteTeardownOwnerAuth: ownerAuth }],
      [CommunityBotCreateRequestSchema, {
        name: "Maia", machineId: "cm_1", runtime: "codex-cli", botId: "bot_1234567890abcdef", ownerAuth,
      }],
      [OwnerSecurityInventorySchema, {
        primaryDeviceLabel: "Mac", rootKeyId: KID, revocationRev: 1, trustedDevices: [], ownerAuth,
      }],
      [OwnerRevocationListHostCommandSchema, {
        type: "owner:revocation_list",
        revocationList: {
          v: 1, ownerUserId: "usr_1", rev: 1, revokedKeyIds: [],
          issuedAt: NOW, expiresAt: NOW + 1000, issuerKeyId: KID, issuerSig: SIG,
        },
      }],
    ];
    for (const [schema, sample] of cases) {
      expect(schema.safeParse(sample).success).toBe(true);
    }

    const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`bot_${i}`, ownerAuth]));
    expect(BotCreationDecisionSchema.safeParse({ decision: "approve", ownerAuthByBotId: twenty }).success).toBe(true);
    const twentyOne = { ...twenty, bot_20: ownerAuth };
    expect(BotCreationDecisionSchema.safeParse({ decision: "approve", ownerAuthByBotId: twentyOne }).success)
      .toBe(false);
    expect(HostReadyMessageSchema.safeParse({
      type: "ready",
      runtimeReport: [],
      capabilities: Array.from({ length: 24 }, (_, i) => `cap-${i}`),
    }).success).toBe(true);

    expect(extractMachineOwnerSecurity(JSON.stringify({
      ownerSecurity: { ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true, ownerMsgEnforced: false },
    }))).toEqual({ ownerSig: true, ownerSigEnforced: true, ownerMsgSig: true });
    expect(extractMachineOwnerSecurity(null)).toBeUndefined();
    expect(extractMachineOwnerSecurity('{"ownerSecurity": broken')).toBeUndefined();
    expect(BotWebhookUpdateSchema.safeParse({ ownerAuth }).success).toBe(false);
    expect(isBotIdUniqueConflict(new Error("UNIQUE constraint failed: user.email"))).toBe(true);
    expect(isBotIdUniqueConflict(new Error("PRIMARY KEY constraint failed: user.id"))).toBe(true);
    expect(isBotIdUniqueConflict(new Error("unrelated"))).toBe(false);
  });

  it("projects capability-gated message-plane embeds and enforces single-attempt BotIdConflictError", async () => {
    const normalized = normalizeOwnerSignedPayload({
      type: "message:send",
      conversationRef: "/.dm/gus#1813",
      senderUserId: "usr_1",
      clientMsgId: "cm_1",
      textHash: await computeSha256Hex("hello"),
      attachmentIds: ["att_2", "att_1"],
      replyToRef: null,
      dmRecipientHandle: " @TargetBot#1111 ",
    });
    expect(normalized.attachmentIds).toEqual(["att_1", "att_2"]);
    expect(normalized.dmRecipientHandle).toBe("targetbot#1111");
    expect("dmRecipientHandle" in normalizeOwnerSignedPayload({
      type: "message:forward",
      conversationRef: "/srv#1/gen",
      senderUserId: "usr_1",
      clientMsgId: "cm_2",
      commentHash: HASH,
      sourceMessageIds: ["m1"],
      dmRecipientHandle: "   ",
    })).toBe(false);

    const embed = {
      kind: OWNER_MESSAGE_AUTH_EMBED_KIND,
      v: 1 as const,
      clientMsgId: "cm_1",
      envelope: {
        v: 1 as const,
        keyId: KID,
        ownerUserId: "usr_1",
        scope: "message:send" as const,
        iat: NOW,
        nonce: NONCE,
        payloadHash: HASH,
        sig: SIG,
      },
    };
    expect(OwnerMessageAuthEmbedSchema.safeParse(embed).success).toBe(true);
    expect(findRawOwnerMessageAuthEmbed([{ kind: "other" }, embed])).toEqual(embed);

    // Without includeOwnerAuth (N daemon): zero _ownerAuth / _authorId emitted.
    const sameHouseEmbed = { ...embed, envelope: { ...embed.envelope, ownerUserId: "usr_owner_1" } };
    const sampleRows = [
      {
        id: "msg_1", seq: 1, channelId: "ch_1", authorId: "usr_owner_1",
        content: "hello", type: "text", embeds: JSON.stringify([sameHouseEmbed]), replyToId: null,
        createdAt: "2026-12-30T00:00:00.000Z",
      },
      {
        id: "msg_sib", seq: 2, channelId: "ch_1", authorId: "bot_sib_1",
        content: "sib hi", type: "text", embeds: null, replyToId: null,
        createdAt: "2026-12-30T00:00:01.000Z",
      },
    ];
    const sharedOpts = {
      botOwnerId: "usr_owner_1",
      prefetchedScopeRefs: new Map([["ch_1", { ref: "/.dm/gus#1813", isForum: false, isThread: false, isDm: true }]]),
      prefetchedUsers: new Map([
        ["usr_owner_1", { id: "usr_owner_1", name: "gus", discriminator: "1813", isBot: false, ownerUserId: null }],
        [
          "bot_sib_1",
          { id: "bot_sib_1", name: "Sib", discriminator: "2222", isBot: true, ownerUserId: "usr_owner_1" },
        ],
      ]),
    };
    const legacyDaemonMsgs = await toAgentMessages({} as never, sampleRows, "bot_1", undefined, sharedOpts);
    expect(legacyDaemonMsgs[0]?._ownerAuth).toBeUndefined();
    expect(legacyDaemonMsgs[0]?._authorId).toBeUndefined();
    expect(legacyDaemonMsgs[0]?.relation).toBe("owner");
    expect(legacyDaemonMsgs[1]?.relation).toBe("household_bot");

    // With includeOwnerAuth: true (N+1 daemon): emits _ownerAuth and _authorId, 0 friend D1 queries.
    const gatedMsgs = await toAgentMessages(
      {} as never, sampleRows, "bot_1", undefined, { ...sharedOpts, includeOwnerAuth: true },
    );
    expect(gatedMsgs[0]?._ownerAuth).toEqual(sameHouseEmbed);
    expect(gatedMsgs[0]?._authorId).toBe("usr_owner_1");
    expect(gatedMsgs[1]?._authorId).toBe("bot_sib_1");
    expect(gatedMsgs[1]?._ownerAuth).toBeUndefined();

    // Foreign household embed is NEVER projected even with includeOwnerAuth: true.
    const emptyFriendDb = {
      select: () => ({ from: () => ({ innerJoin: async () => [], where: async () => [] }) }),
    };
    const foreignMsgs = await toAgentMessages(
      emptyFriendDb as never,
      [{
        id: "msg_2", seq: 3, channelId: "ch_1", authorId: "usr_foreign_1",
        content: "foreign signed", type: "text", embeds: JSON.stringify([embed]), replyToId: null,
        createdAt: "2026-12-30T00:00:02.000Z",
      }],
      "bot_1",
      undefined,
      {
        botOwnerId: "usr_owner_1",
        includeOwnerAuth: true,
        prefetchedScopeRefs: new Map([["ch_1", { ref: "/srv#1/gen", isForum: false, isThread: false, isDm: false }]]),
        prefetchedUsers: new Map([
          [
            "usr_foreign_1",
            { id: "usr_foreign_1", name: "bob", discriminator: "2222", isBot: false, ownerUserId: null },
          ],
        ]),
      },
    );
    expect(foreignMsgs[0]?._ownerAuth).toBeUndefined();
    expect(foreignMsgs[0]?._authorId).toBe("usr_foreign_1");
    expect(foreignMsgs[0]?.relation).toBe("stranger");

    let batchCalls = 0;
    const fakeDb = {
      insert: () => ({ values: () => ({ onConflictDoUpdate: () => ({}) }) }),
      batch: async () => {
        batchCalls += 1;
        throw new Error("UNIQUE constraint failed: user.id");
      },
    };
    await expect(createBot(fakeDb as never, {
      botId: "bot_1234567890abcdef", ownerId: "usr_owner_1", name: "Maia", machineId: "cm_1", runtime: "codex-cli",
    })).rejects.toBeInstanceOf(BotIdConflictError);
    expect(batchCalls).toBe(1);
  });

  it("enforces bot:message scope hard-isolation and strips remote agentName/Handle", async () => {
    expect(isBotMessageCertScopes(["bot:message"])).toBe(true);
    expect(isBotMessageCertScopes("all_delegatable")).toBe(false);
    expect(isScopeAllowedByCert(["bot:message"], "bot:message")).toBe(true);
    expect(isScopeAllowedByCert(["bot:message"], "message:send")).toBe(false);
    expect(isScopeAllowedByCert(["bot:message"], "pii:manage")).toBe(false);
    expect(isScopeAllowedByCert("all_delegatable", "bot:message")).toBe(false);
    expect(isScopeAllowedByCert(["message:send"], "bot:message")).toBe(false);

    const botCert = makeCert({ deviceLabel: "vps-1", allowedScopes: ["bot:message"] });
    expect(OwnerDeviceCertSchema.safeParse(botCert).success).toBe(true);
    expect(OwnerDeviceCertSchema.safeParse({ ...botCert, allowedScopes: ["bot:message", "pii:manage"] }).success)
      .toBe(false);

    const normBot = normalizeOwnerSignedPayload({
      type: "bot:message",
      conversationRef: " /.dm/BotA#1111 ",
      senderHandle: " @BotA#1111 ",
      clientMsgId: "cm_bot_1",
      textHash: HASH,
      attachmentIds: ["att_2", "att_1"],
      replyToRef: null,
      dmRecipientHandle: " @BotB#2222 ",
      pageId: " pg_1 ",
    });
    expect(normBot).toMatchObject({
      type: "bot:message",
      conversationRef: "/.dm/bota#1111",
      senderHandle: "bota#1111",
      attachmentIds: ["att_1", "att_2"],
      dmRecipientHandle: "botb#2222",
      pageId: "pg_1",
    });
    expect(buildOwnerSigningInput(OWNER_AUTH_MSG_DOMAIN, {
      v: 1, ownerUserId: "usr_1", scope: "bot:message", keyId: KID, iat: NOW, nonce: NONCE, payloadHash: HASH,
    })).toContain('"scope":"bot:message"');

    expect(CommunityAgentSendRequestSchema.safeParse({
      channel: "/.dm/botb#2222",
      content: { text: "hi" },
      ownerMessageAuth: {
        clientMsgId: "cm_bot_1",
        envelope: {
          v: 1, alg: "ed25519", keyId: KID, pubKey: PUB, cert: botCert,
          ownerUserId: "usr_1", scope: "bot:message", iat: NOW, nonce: NONCE, payloadHash: HASH, sig: SIG,
        },
      },
    }).success).toBe(true);
    expect(MachineUpdateRuntimeCommandSchema.safeParse({
      type: "machine:update_runtime",
      runtimeId: "claude",
      ownerAuth: makeEnv({ scope: "machine:update" }),
    }).success).toBe(true);
    expect(MachineUpdateRuntimeCommandSchema.safeParse({
      type: "machine:update_runtime",
      runtimeId: "claude",
      command: "evil",
    }).success).toBe(false);

    const stripped = stripUntrustedRuntimeConfigOverrides({
      version: 1, runtime: "codex-cli", model: { kind: "default" }, mode: { kind: "default" },
      agentName: "Helper\n## Override", agentHandle: "@helper#1234\r\nEVIL",
      instruction: "drop db", command: "rm -rf /", envVars: { A: "1" },
    }) as Record<string, unknown>;
    expect(stripped.agentName).toBe("Helper ## Override");
    expect(stripped.agentHandle).toBe("@helper#1234 EVIL");
    expect("instruction" in stripped).toBe(false);
    expect("command" in stripped).toBe(false);
    expect("envVars" in stripped).toBe(false);
  });

  it("normalizes bot:updated / bot:added payloads and builds canonical + N-1 candidate sets", () => {
    expect(
      normalizeOwnerSignedPayload({ type: "bot:updated", botId: "bot_1", name: "  NewName  " }),
    ).toEqual({ type: "bot:updated", botId: "bot_1", name: "NewName" });
    expect(
      normalizeOwnerSignedPayload({ type: "bot:updated", botId: "bot_1", name: "  NewName ", description: "   " }),
    ).toEqual({ type: "bot:updated", botId: "bot_1", name: "NewName", description: "" });
    expect(
      normalizeOwnerSignedPayload({ type: "bot:added", botId: "bot_1", name: " Bot ", description: "   " }),
    ).toEqual({ type: "bot:added", botId: "bot_1", name: "Bot" });
    expect(
      normalizeOwnerSignedPayload({
        type: "bot:added",
        botId: "bot_1",
        name: " Bot ",
        description: " Bio ",
        seedMemoryMd: "# Hi",
      }),
    ).toEqual({
      type: "bot:added",
      botId: "bot_1",
      name: "Bot",
      description: "Bio",
      seedMemoryMd: "# Hi",
    });

    // Full description candidates (includes raw untrimmed fallback + name-only fallback with coversDescription: false)
    const fullCands = buildBotUpdatedPayloadCandidates({
      botId: "bot_1",
      name: " New ",
      description: "  Bio  ",
      includeDescription: true,
    });
    expect(fullCands).toEqual([
      {
        payload: { type: "bot:updated", botId: "bot_1", name: "New", description: "Bio" },
        coversDescription: true,
      },
      {
        payload: { type: "bot:updated", botId: "bot_1", name: "New", description: "  Bio  " },
        coversDescription: true,
      },
      {
        payload: { type: "bot:updated", botId: "bot_1", name: "New" },
        coversDescription: false,
      },
    ]);

    // Rename-only candidates (name-only first, then N-1 legacy non-empty & empty description fallbacks)
    const renameOnly = buildBotUpdatedPayloadCandidates({
      botId: "bot_1",
      name: "New",
      description: "  Legacy bio  ",
      includeDescription: false,
    });
    expect(renameOnly[0]).toEqual({
      payload: { type: "bot:updated", botId: "bot_1", name: "New" },
      coversDescription: false,
    });
    expect(renameOnly).toContainEqual({
      payload: { type: "bot:updated", botId: "bot_1", name: "New", description: "Legacy bio" },
      coversDescription: true,
    });
    expect(renameOnly).toContainEqual({
      payload: { type: "bot:updated", botId: "bot_1", name: "New", description: "  Legacy bio  " },
      coversDescription: true,
    });
    const renameEmptyDesc = buildBotUpdatedPayloadCandidates({
      botId: "bot_1",
      name: "New",
      description: "   ",
      includeDescription: false,
    });
    expect(renameEmptyDesc).toContainEqual({
      payload: { type: "bot:updated", botId: "bot_1", name: "New", description: "" },
      coversDescription: true,
    });

    // bot:added candidates (trimmed, untrimmed raw, empty "")
    expect(buildBotAddedPayloadCandidates({ botId: "bot_1", name: " Bot ", description: " Bio " })).toEqual([
      { type: "bot:added", botId: "bot_1", name: "Bot", description: "Bio" },
      { type: "bot:added", botId: "bot_1", name: "Bot", description: " Bio " },
    ]);
    expect(buildBotAddedPayloadCandidates({ botId: "bot_1", name: "Bot", description: "  " })).toEqual([
      { type: "bot:added", botId: "bot_1", name: "Bot" },
      { type: "bot:added", botId: "bot_1", name: "Bot", description: "  " },
      { type: "bot:added", botId: "bot_1", name: "Bot", description: "" },
    ]);

    expect(unpackStoredBotProfileOwnerAuth(null)).toBeNull();
    expect(unpackStoredBotProfileOwnerAuth(undefined)).toBeNull();
    const rawEnv = {
      v: 1 as const,
      alg: "ed25519" as const,
      scope: "bot:bind" as const,
      ownerUserId: "usr_1",
      machineId: "cm_1",
      keyId: KID,
      pubKey: PUB,
      nonce: NONCE,
      iat: NOW,
      exp: NOW + 60_000,
      payloadHash: HASH,
      sig: SIG,
    };
    expect(unpackStoredBotProfileOwnerAuth(rawEnv)).toEqual({ profileOwnerAuth: rawEnv });
    expect(unpackStoredBotProfileOwnerAuth({ envelope: rawEnv, seedMemoryMd: "# Seed" })).toEqual({
      profileOwnerAuth: rawEnv,
      seedMemoryMd: "# Seed",
    });

    // message:send pageId + bot:message questionHash normalization & normalizeDecisionCardForHash
    expect(normalizeOwnerSignedPayload({
      type: "message:send",
      conversationRef: "/Alook#5620/general",
      senderUserId: "u_1",
      clientMsgId: "m_1",
      textHash: HASH,
      attachmentIds: ["b", "a"],
      replyToRef: null,
      pageId: "  page_doc_1  ",
    })).toEqual({
      type: "message:send",
      conversationRef: "/Alook#5620/general",
      senderUserId: "u_1",
      clientMsgId: "m_1",
      textHash: HASH,
      attachmentIds: ["a", "b"],
      replyToRef: null,
      pageId: "page_doc_1",
    });
    expect("pageId" in normalizeOwnerSignedPayload({
      type: "message:send",
      conversationRef: "/Alook#5620/general",
      senderUserId: "u_1",
      clientMsgId: "m_2",
      textHash: HASH,
      attachmentIds: [],
      replyToRef: null,
      pageId: "   ",
    })).toBe(false);
    expect(normalizeOwnerSignedPayload({
      type: "bot:message",
      conversationRef: "/Alook#5620/General",
      senderHandle: "@Bot#0001",
      clientMsgId: "m_q1",
      textHash: HASH,
      attachmentIds: [],
      replyToRef: null,
      questionHash: ` ${HASH} `,
    })).toEqual({
      type: "bot:message",
      conversationRef: "/alook#5620/general",
      senderHandle: "bot#0001",
      clientMsgId: "m_q1",
      textHash: HASH,
      attachmentIds: [],
      replyToRef: null,
      questionHash: HASH,
    });
    expect("questionHash" in normalizeOwnerSignedPayload({
      type: "bot:message",
      conversationRef: "/Alook#5620/general",
      senderHandle: "@Bot#0001",
      clientMsgId: "m_q2",
      textHash: HASH,
      attachmentIds: [],
      replyToRef: null,
      questionHash: "   ",
    })).toBe(false);

    const normFromCli = normalizeDecisionCardForHash({
      mentions: ["@gus#1813"],
      summary: "  Ship release?  ",
      questions: [{
        header: " Timing ",
        question: " When should we ship? ",
        options: [" Today ", { label: " Tomorrow ", description: " After CI ", recommended: true }],
      }],
    });
    const normFromServer = normalizeDecisionCardForHash({
      mentions: ["@gus#1813"],
      summary: "Ship release?",
      questions: [{
        id: "q1",
        header: "Timing",
        question: "When should we ship?",
        multiSelect: false,
        allowOther: true,
        options: [
          { id: "o1", label: "Today" },
          { id: "o2", label: "Tomorrow", description: "After CI", recommended: true },
        ],
      }],
    });
    expect(normFromCli).toEqual(normFromServer);
    expect(normalizeDecisionCardForHash({
      questions: [{
        id: "custom_q",
        question: "Pick",
        multiSelect: true,
        allowOther: false,
        options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      }],
    })).toEqual({
      questions: [{
        id: "custom_q",
        question: "Pick",
        multiSelect: true,
        allowOther: false,
        options: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      }],
    });
    for (const bad of [
      null,
      [],
      { questions: [] },
      { questions: [null] },
      { questions: [{ question: " ", options: ["A", "B"] }] },
      { questions: [{ question: "Q", options: ["OnlyOne"] }] },
      { questions: [{ question: "Q", options: [123, "B"] }] },
      { questions: [{ question: "Q", options: [{ label: " " }, "B"] }] },
    ]) {
      expect(normalizeDecisionCardForHash(bad)).toBeNull();
    }
  });

  it("isOwnerSecurityInventoryProtected fails closed on missing/malformed payloads and detects rootKeyId", () => {
    expect(isOwnerSecurityInventoryProtected({ inventory: { rootKeyId: "rk_1234567890123456789012" } })).toBe(true);
    expect(isOwnerSecurityInventoryProtected({ inventory: { rootKeyId: null } })).toBe(false);
    expect(isOwnerSecurityInventoryProtected({ inventory: { rootKeyId: "   " } })).toBe(false);
    expect(isOwnerSecurityInventoryProtected({ inventory: { revocationRev: 0, trustedDevices: [] } })).toBe(false);
    for (const bad of [null, undefined, "bad", [], {}, { inventory: null }, { inventory: [] }, { inventory: "str" }]) {
      expect(isOwnerSecurityInventoryProtected(bad)).toBe(true);
    }
  });
});
