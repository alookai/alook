import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OWNER_AUTH_CERT_DOMAIN,
  OWNER_AUTH_CLOCK_SKEW_MS,
  OWNER_AUTH_RENEW_DOMAIN,
  OWNER_AUTH_REVOKE_DOMAIN,
  OWNER_BOT_CERT_CAPABILITY,
  base64UrlToBytes,
  buildOwnerSigningInput,
  buildSpake2PairingContext,
  bytesToBase64Url,
  computePairingConfirmA,
  computePairingConfirmB,
  deriveSpake2PasswordScalar,
  type OwnerBotCertMachineFrame,
  type OwnerDeviceCert,
} from "@alook/shared/owner-auth";
import { DaemonGateway } from "./daemon-gateway.js";
import { verifyBotCertInstallWsCommand } from "./owner-bot-cert-renew.js";
import { KNOWN_LOCAL_TRUST_PATHS } from "./owner-revocation-sync.js";
import { OwnerTrustStore } from "./owner-trust-store.js";
import { daemonPairBotsViaLocalBridge } from "./owner-trust-cli.js";
import { resolveLocalBridgePath, resolveLocalBridgeTokenPath } from "../credentials/local-paths.js";
import { startLocalBridgeServer } from "../daemon/local-bridge-server.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import type { WebSocketLike } from "../server/contract.js";

const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_G: [bigint, bigint] = [
  0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
];
const P256_M: [bigint, bigint] = [
  0x886e2f97ace46e55ba9dd7242579f2993b64e16ef3dcab95afd497333d8fa12fn,
  0x5ff355163e43ce224e0b0e65ff02ac8e5c7be09419c785e0ca547d55a12e2d20n,
];
const P256_N_PT: [bigint, bigint] = [
  0xd8bbd6c639c62937b04d997f38c3770719c629d7014d49a24b4f98baa1292b49n,
  0x07d60aa6bfade45008a636337f5168c64d9bd36034808cd564490b1e656edbe7n,
];
const modP = (a: bigint) => ((a % P256_P) + P256_P) % P256_P;
const invP = (a: bigint) => {
  let r = 1n;
  let b = modP(a);
  let e = P256_P - 2n;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % P256_P;
    b = (b * b) % P256_P;
    e >>= 1n;
  }
  return r;
};
const addPt = (a: [bigint, bigint] | null, b: [bigint, bigint] | null): [bigint, bigint] | null => {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0]) {
    if (modP(a[1] + b[1]) === 0n) return null;
    const l = modP((3n * a[0] * a[0] - 3n) * invP(2n * a[1]));
    const x = modP(l * l - 2n * a[0]);
    return [x, modP(l * (a[0] - x) - a[1])];
  }
  const l = modP((b[1] - a[1]) * invP(b[0] - a[0]));
  const x = modP(l * l - a[0] - b[0]);
  return [x, modP(l * (a[0] - x) - a[1])];
};
const mulPt = (k: bigint, pt: [bigint, bigint]): [bigint, bigint] => {
  let r: [bigint, bigint] | null = null;
  let cur: [bigint, bigint] | null = pt;
  let s = ((k % P256_N) + P256_N) % P256_N;
  while (s > 0n) {
    if (s & 1n) r = addPt(r, cur);
    cur = addPt(cur, cur);
    s >>= 1n;
  }
  return r!;
};
const encPt = ([x, y]: [bigint, bigint]): Uint8Array => {
  const out = new Uint8Array(65);
  out[0] = 0x04;
  for (let i = 31; i >= 0; i -= 1) {
    out[1 + i] = Number((x >> BigInt((31 - i) * 8)) & 0xffn);
    out[33 + i] = Number((y >> BigInt((31 - i) * 8)) & 0xffn);
  }
  return out;
};
const decPt = (b: Uint8Array): [bigint, bigint] => {
  let x = 0n;
  let y = 0n;
  for (let i = 0; i < 32; i += 1) {
    x = (x << 8n) | BigInt(b[1 + i]!);
    y = (y << 8n) | BigInt(b[33 + i]!);
  }
  return [x, y];
};
const toBE32 = (n: bigint): Uint8Array => {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i -= 1) out[i] = Number((n >> BigInt((31 - i) * 8)) & 0xffn);
  return out;
};
const u64le = (n: number): Uint8Array => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setUint32(0, n, true);
  return out;
};
const beToBigInt = (b: Uint8Array): bigint => b.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);

async function makeDesktopSpake2(code: string, requestId: string, ownerUserId: string, rootKeyId: string) {
  const w = await deriveSpake2PasswordScalar(code, requestId, ownerUserId);
  const wNum = beToBigInt(w) % P256_N;
  const x = (0x123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdefn % (P256_N - 1n)) + 1n;
  const pA = encPt(addPt(mulPt(x, P256_G), mulPt(wNum, P256_M))!);
  const ctx = buildSpake2PairingContext({ ownerUserId, rootKeyId, requestId });
  return {
    pakeA: bytesToBase64Url(pA),
    finish: async (pakeB: string, devicePubKey: string) => {
      const pB = base64UrlToBytes(pakeB)!;
      const wN = mulPt(wNum, P256_N_PT);
      const K = encPt(mulPt(x, addPt(decPt(pB), [wN[0], modP(-wN[1])])!));
      const wB = toBE32(wNum);
      const tt = Buffer.concat([
        u64le(ctx.idA.length), ctx.idA, u64le(ctx.idB.length), ctx.idB,
        u64le(pA.length), pA, u64le(pB.length), pB, u64le(K.length), K, u64le(wB.length), wB,
      ]);
      const hash = crypto.createHash("sha256").update(tt).digest();
      const info = Buffer.concat([Buffer.from("ConfirmationKeys", "utf8"), ctx.aad]);
      const okm = Buffer.from(crypto.hkdfSync("sha256", hash.subarray(16), Buffer.alloc(0), info, 32));
      const KcA = new Uint8Array(okm.subarray(0, 16));
      const KcB = new Uint8Array(okm.subarray(16, 32));
      const confirmA = await computePairingConfirmA(KcA, { requestId, devicePubKey, rootKeyId });
      const expectedConfirmB = async (deviceLabel: string) =>
        computePairingConfirmB(KcB, { requestId, devicePubKey, deviceLabel });
      return { confirmA, expectedConfirmB };
    },
  };
}

function makeEd25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const pubKey = rawPub.toString("base64url");
  const keyId = crypto.createHash("sha256").update(rawPub).digest().subarray(0, 16).toString("base64url");
  const sign = (input: string) => crypto.sign(null, Buffer.from(input, "utf8"), privateKey).toString("base64url");
  return { pubKey, keyId, privateKey, publicKey, sign };
}

function issueBotCert(
  root: ReturnType<typeof makeEd25519>,
  ownerUserId: string,
  deviceKeyId: string,
  devicePubKey: string,
  issuedAt: number,
  expiresAt: number,
  allowedScopes: OwnerDeviceCert["allowedScopes"] = ["bot:message"],
): OwnerDeviceCert {
  const body = {
    v: 1 as const,
    ownerUserId,
    deviceKeyId,
    devicePubKey,
    deviceLabel: "Remote Linux Box",
    allowedScopes,
    issuedAt,
    enrolledAt: issuedAt,
    maxLifetimeExp: issuedAt + 90 * 86_400_000,
    expiresAt,
    issuerKeyId: root.keyId,
  };
  return {
    ...body,
    issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_CERT_DOMAIN, body)),
  };
}

describe("daemon #7 remote bot:message SPAKE2 pairing, capability gating, and silent renewal", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("completes Main-Computer-initiated SPAKE2 bot pairing over local bridge and silently renews expiring certs", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-bot-cert-"));
    tmpDirs.push(baseDir);
    const machineId = "cm_remote_1";
    const daemonDir = path.join(baseDir, "daemons", machineId);
    fs.mkdirSync(daemonDir, { recursive: true });

    const root = makeEd25519();
    let nowMs = 1_750_000_000_000;
    const store = new OwnerTrustStore({ daemonDir, machineId, now: () => nowMs });
    const gateway = new DaemonGateway(store, { now: () => nowMs });

    // Unpinned daemon does NOT advertise owner-bot-cert-v1.
    expect(gateway.getReadySecurityFields().capabilities).not.toContain(OWNER_BOT_CERT_CAPABILITY);

    expect(store.bootstrap({
      ownerUserId: "u_alice",
      ownerRootPubKey: root.pubKey,
      ownerHandle: "alice#1234",
    }).ok).toBe(true);
    const ma = store.ensureMachineAuthKey()!;

    // Pinned healthy daemon advertises owner-bot-cert-v1 (P2-3).
    expect(gateway.getReadySecurityFields().capabilities).toContain(OWNER_BOT_CERT_CAPABILITY);

    const sentFrames: OwnerBotCertMachineFrame[] = [];
    const onCertInstalled = vi.fn();
    const ctrl = gateway.createBotCertController({
      sendFrame: (f) => {
        sentFrames.push(f);
        return true;
      },
      onCertInstalled,
      isStopping: () => false,
      hostname: "linux-box",
      refreshIntervalMs: 0,
      cooldownMs: 60_000,
    })!;

    const socketPath = resolveLocalBridgePath({ daemonDataDir: baseDir })!;
    const bridge = await startLocalBridgeServer({
      socketPath,
      daemonDataDir: baseDir,
      localServices: {
        machineId,
        ownerUserId: "u_alice",
        ownerIngress: gateway,
        completeRemoteBotPair: (code) => ctrl.completePairingWithCode(code),
        wakeIngress: async () => "accepted",
      },
    });
    expect(bridge).not.toBeNull();

    try {
      // 1. Compromised server sending mismatched rootKeyId in challenge MUST be rejected.
      const evilRoot = makeEd25519();
      const evilSpake = await makeDesktopSpake2("123456", "rbot_evil", "u_alice", evilRoot.keyId);
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_evil",
        ownerRootPubKey: evilRoot.pubKey,
        rootKeyId: evilRoot.keyId,
        pakeA: evilSpake.pakeA,
      })).toBe(false);

      // 2. Tampered confirmA MUST fail closed and reject CLI.
      const sp1 = await makeDesktopSpake2("482913", "rbot_pair_1", "u_alice", root.keyId);
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_pair_1",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA: sp1.pakeA,
      })).toBe(true);
      const cli1 = daemonPairBotsViaLocalBridge({
        code: "482913", id: machineId, baseDir, socketPath, authToken: bridge!.authToken,
      });
      await vi.waitFor(() => expect(sentFrames).toHaveLength(1));
      const firstCert = issueBotCert(root, "u_alice", ma.keyId, ma.pubKey, nowMs, nowMs + 14 * 86_400_000);
      expect(await ctrl.handleInstall({
        type: "owner:bot_cert_install",
        requestId: "rbot_pair_1",
        cert: firstCert,
        confirmA: crypto.randomBytes(32).toString("base64url"),
      })).toBe(false);
      await expect(cli1).rejects.toThrow(/confirmation tag mismatch/i);

      // 0. Live local bridge GET /v1/owner-trust/status MUST expose top-level machineId + machineAuth.
      const statusRes = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const req = http.request({
          socketPath,
          path: "/v1/owner-trust/status",
          method: "GET",
          headers: { authorization: `Bearer ${bridge!.authToken}` },
        }, (res) => {
          let raw = "";
          res.setEncoding("utf8").on("data", (c: string) => { raw += c; }).on("end", () => {
            resolve({ status: res.statusCode ?? 500, body: JSON.parse(raw) as Record<string, unknown> });
          });
        });
        req.on("error", reject).end();
      });
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.machineId).toBe(machineId);
      expect((statusRes.body.machineAuth as { pubKey?: string; keyId?: string })?.pubKey).toBe(ma.pubKey);
      expect((statusRes.body.machineAuth as { pubKey?: string; keyId?: string })?.keyId).toBe(ma.keyId);

      // 3. Valid Main Computer challenge with custom deviceLabel + authentic confirmB/confirmA.
      const sp2 = await makeDesktopSpake2("654321", "rbot_pair_2", "u_alice", root.keyId);
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_pair_2",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA: sp2.pakeA,
        deviceLabel: "GPU Cluster Node 7",
      })).toBe(true);
      const cli2 = daemonPairBotsViaLocalBridge({
        code: "654321", id: machineId, baseDir, socketPath, authToken: bridge!.authToken,
      });
      await vi.waitFor(() => expect(sentFrames).toHaveLength(2));
      const sub2 = sentFrames[1]!;
      if (sub2.type !== "owner:bot_cert_submit") throw new Error("expected submit");
      expect(sub2.devicePubKey).toBe(ma.pubKey);
      expect(sub2.deviceLabel).toBe("GPU Cluster Node 7");
      const { confirmA, expectedConfirmB } = await sp2.finish(sub2.pakeB, sub2.devicePubKey);
      expect(sub2.confirmB).toBe(await expectedConfirmB("GPU Cluster Node 7"));
      const installCmd = {
        type: "owner:bot_cert_install" as const,
        requestId: "rbot_pair_2",
        cert: firstCert,
        confirmA,
      };
      expect(gateway.gateWsCommand(installCmd).ok).toBe(true);
      expect(await ctrl.handleInstall(installCmd)).toBe(true);
      expect(await cli2).toEqual({ machineId, certExpiresAt: firstCert.expiresAt });
      expect(onCertInstalled).toHaveBeenCalledTimes(1);

      // 3b. Newer handleChallenge immediately settles any superseded in-flight waiter.
      const spSup = await makeDesktopSpake2("111222", "rbot_sup_1", "u_alice", root.keyId);
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_sup_1", ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: spSup.pakeA,
      })).toBe(true);
      const supersededWaiter = ctrl.completePairingWithCode("111222");
      await vi.waitFor(() => expect(sentFrames).toHaveLength(3));
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_sup_2", ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: spSup.pakeA,
      })).toBe(true);
      expect(await supersededWaiter).toMatchObject({ ok: false, code: "SUPERSEDED" });

      // 3c. Local bridge rejects mismatched machineId with HTTP 409.
      const otherId = "cm_other_99";
      const otherDir = path.join(baseDir, "daemons", otherId);
      fs.mkdirSync(otherDir, { recursive: true });
      const otherStore = new OwnerTrustStore({ daemonDir: otherDir, machineId: otherId, now: () => nowMs });
      otherStore.bootstrap({ ownerUserId: "u_alice", ownerRootPubKey: root.pubKey, ownerHandle: "alice#1234" });
      await expect(daemonPairBotsViaLocalBridge({
        code: "111222", id: otherId, baseDir, socketPath, authToken: bridge!.authToken,
      })).rejects.toThrow(/Running daemon is 'cm_remote_1', not 'cm_other_99'/);

      // 4. Fresh cert (>7d left) does NOT trigger renewal.
      expect(ctrl.triggerRenewalIfDue()).toBe(false);

      // 5. Fast-forward 20d offline (cert expired 6d, within 30d grace, CRL syncing) -> renews AND passes gateWsCommand!
      nowMs += 20 * 86_400_000;
      store.beginRevocationSyncEpoch();
      expect(ctrl.triggerRenewalIfDue()).toBe(true);
      const renewFrame = sentFrames[3]!;
      expect(renewFrame.type).toBe("owner:bot_cert_renew");
      if (renewFrame.type !== "owner:bot_cert_renew") throw new Error("expected renew");
      const popInput = buildOwnerSigningInput(OWNER_AUTH_RENEW_DOMAIN, {
        v: 1, ownerUserId: "u_alice", deviceKeyId: ma.keyId, iat: renewFrame.iat, nonce: renewFrame.nonce,
      });
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(ma.pubKey, "base64url")]);
      expect(crypto.verify(
        null, Buffer.from(popInput, "utf8"),
        crypto.createPublicKey({ key: spki, format: "der", type: "spki" }),
        Buffer.from(renewFrame.renewPopSig, "base64url"),
      )).toBe(true);

      // Downgrade replay (older expiresAt) MUST fail closed!
      const olderCert = issueBotCert(root, "u_alice", ma.keyId, ma.pubKey, nowMs - 10_000, firstCert.expiresAt - 1000);
      expect(store.installMachineBotCert(olderCert, nowMs).ok).toBe(false);

      // Newer cert passes gateWsCommand even while CRL is syncing/expired AND installs cleanly!
      const renewedCert = issueBotCert(root, "u_alice", ma.keyId, ma.pubKey, nowMs, nowMs + 14 * 86_400_000);
      const renewInstallCmd = {
        type: "owner:bot_cert_install" as const,
        requestId: renewFrame.requestId,
        cert: renewedCert,
      };
      expect(gateway.gateWsCommand(renewInstallCmd).ok).toBe(true);
      expect(await ctrl.handleInstall(renewInstallCmd)).toBe(true);
      expect(onCertInstalled).toHaveBeenCalledTimes(2);

      // 6. Controller lifecycle, error branches, handleReject, and local-bridge negative paths.
      expect(await ctrl.completePairingWithCode("12")).toMatchObject({ ok: false, code: "INVALID_CODE" });
      expect(await ctrl.completePairingWithCode("999999")).toMatchObject({
        ok: false,
        code: "NO_ACTIVE_CHALLENGE",
      });

      const spRej = await makeDesktopSpake2("222333", "rbot_rej_1", "u_alice", root.keyId);
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_rej_1",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA: spRej.pakeA,
      })).toBe(true);
      const wrongWaiter = ctrl.completePairingWithCode("000000");
      await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThanOrEqual(5));
      ctrl.handleReject({
        type: "owner:bot_cert_reject",
        requestId: "rbot_rej_1",
        reason: "wrong_code",
        attemptsLeft: 2,
      });
      expect(await wrongWaiter).toMatchObject({ ok: false, code: "WRONG_CODE", attemptsLeft: 2 });

      // Missing confirmA fails pairing cleanly; denied reject clears pending.
      const missingConfirmWaiter = ctrl.completePairingWithCode("222333");
      await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThanOrEqual(6));
      expect(await ctrl.handleInstall({
        type: "owner:bot_cert_install",
        requestId: "rbot_rej_1",
        cert: renewedCert,
      })).toBe(false);
      expect(await missingConfirmWaiter).toMatchObject({ ok: false, code: "CONFIRM_MISSING" });
      ctrl.handleReject({
        type: "owner:bot_cert_reject",
        requestId: "rbot_rej_1",
        reason: "denied",
      });

      // Invalid 6-digit code in CLI helper fails before hitting bridge; missing authToken reads token file via readPrivateRegularFile.
      await expect(daemonPairBotsViaLocalBridge({
        code: "abc",
        id: machineId,
        baseDir,
        socketPath,
      })).rejects.toThrow(/6 digits/);
      await expect(daemonPairBotsViaLocalBridge({
        code: "999999",
        id: machineId,
        baseDir,
        socketPath,
      })).rejects.toThrow(/No active approval challenge|bot pairing failed|Incorrect code/i);

      // P2-4: symlinked bridge token file MUST be rejected (O_NOFOLLOW) instead of read.
      if (process.platform !== "win32") {
        const symBase = fs.mkdtempSync(path.join(os.tmpdir(), "alook-sym-tok-"));
        tmpDirs.push(symBase);
        const symDaemonDir = path.join(symBase, "daemons", machineId);
        fs.mkdirSync(symDaemonDir, { recursive: true });
        const symStore = new OwnerTrustStore({ daemonDir: symDaemonDir, machineId, now: () => nowMs });
        symStore.bootstrap({ ownerUserId: "u_alice", ownerRootPubKey: root.pubKey, ownerHandle: "alice#1234" });
        const symSock = resolveLocalBridgePath({ daemonDataDir: symBase })!;
        const symTokPath = resolveLocalBridgeTokenPath({ socketPath: symSock, daemonDataDir: symBase })!;
        const targetTok = path.join(symBase, "real-secret.txt");
        fs.writeFileSync(targetTok, "secret-token-value\n");
        fs.mkdirSync(path.dirname(symTokPath), { recursive: true });
        fs.symlinkSync(targetTok, symTokPath);
        await expect(daemonPairBotsViaLocalBridge({
          code: "123456",
          id: machineId,
          baseDir: symBase,
          socketPath: symSock,
        })).rejects.toThrow(/running daemon bridge not found/);
      }

      // Bridge rejects non-POST with 405 and empty code with 400.
      const methodNotAllowed = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          socketPath,
          path: "/v1/owner-trust/complete-bot-pair",
          method: "GET",
          headers: { authorization: `Bearer ${bridge!.authToken}` },
        }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 500);
        });
        req.on("error", reject).end();
      });
      expect(methodNotAllowed).toBe(405);

      const emptyCodeRes = await new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
        const bodyBuf = Buffer.from(JSON.stringify({ code: "  ", machineId }), "utf8");
        const req = http.request({
          socketPath,
          path: "/v1/owner-trust/complete-bot-pair",
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(bodyBuf.byteLength),
            authorization: `Bearer ${bridge!.authToken}`,
          },
        }, (res) => {
          let raw = "";
          res.setEncoding("utf8").on("data", (c: string) => {
            raw += c;
          }).on("end", () => {
            resolve({ status: res.statusCode ?? 500, body: JSON.parse(raw) as Record<string, unknown> });
          });
        });
        req.on("error", reject).end(bodyBuf);
      });
      expect(emptyCodeRes.status).toBe(400);
      expect(emptyCodeRes.body.code).toBe("INVALID_CODE");

      // Disconnected sendFrame paths (triggerRenewalIfDue false + WS_DISCONNECTED) & rejected pairing install.
      const offlineCtrl = gateway.createBotCertController({
        sendFrame: () => false,
        onCertInstalled,
        isStopping: () => false,
        hostname: "offline-box",
        refreshIntervalMs: 0,
        cooldownMs: 0,
      })!;
      expect(offlineCtrl.triggerRenewalIfDue()).toBe(false);
      const spOff = await makeDesktopSpake2("777888", "rbot_off_1", "u_alice", root.keyId);
      expect(offlineCtrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_off_1",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA: spOff.pakeA,
      })).toBe(true);
      expect(await offlineCtrl.completePairingWithCode("777888")).toMatchObject({
        ok: false,
        code: "WS_DISCONNECTED",
      });

      const spBadInst = await makeDesktopSpake2("888999", "rbot_badinst_1", "u_alice", root.keyId);
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_badinst_1",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA: spBadInst.pakeA,
      })).toBe(true);
      const badInstWaiter = ctrl.completePairingWithCode("888999");
      await vi.waitFor(() => expect(sentFrames.some((f) => f.requestId === "rbot_badinst_1")).toBe(true));
      const badSub = sentFrames.find((f) => f.requestId === "rbot_badinst_1")!;
      if (badSub.type !== "owner:bot_cert_submit") throw new Error("expected submit");
      const { confirmA: badConfirmA } = await spBadInst.finish(badSub.pakeB, badSub.devicePubKey);
      expect(await ctrl.handleInstall({
        type: "owner:bot_cert_install",
        requestId: "rbot_badinst_1",
        cert: { ...renewedCert, issuerSig: "F".repeat(86) },
        confirmA: badConfirmA,
      })).toBe(false);
      expect(await badInstWaiter).toMatchObject({ ok: false });

      // Bridge without completeRemoteBotPair returns 503 UNAVAILABLE.
      const noPairDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-nopair-bridge-"));
      tmpDirs.push(noPairDir);
      const noPairSock = resolveLocalBridgePath({ daemonDataDir: noPairDir })!;
      const noPairBridge = await startLocalBridgeServer({
        socketPath: noPairSock,
        daemonDataDir: noPairDir,
        localServices: {
          machineId,
          ownerUserId: "u_alice",
          ownerIngress: gateway,
          wakeIngress: async () => "accepted",
        },
      });
      try {
        const unavailStatus = await new Promise<number>((resolve, reject) => {
          const bodyBuf = Buffer.from(JSON.stringify({ code: "123456", machineId }), "utf8");
          const req = http.request({
            socketPath: noPairSock,
            path: "/v1/owner-trust/complete-bot-pair",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(bodyBuf.byteLength),
              authorization: `Bearer ${noPairBridge!.authToken}`,
            },
          }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 500);
          });
          req.on("error", reject).end(bodyBuf);
        });
        expect(unavailStatus).toBe(503);
      } finally {
        await noPairBridge!.close();
      }

      // Unpinned vs corrupt trust store classification in verifyBotCertInstallWsCommand (P2-6).
      const unpinnedDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-unpinned-bot-"));
      tmpDirs.push(unpinnedDir);
      const unpinnedStore = new OwnerTrustStore({ daemonDir: unpinnedDir, machineId: "cm_unp" });
      expect(verifyBotCertInstallWsCommand(unpinnedStore, renewedCert, nowMs)).toMatchObject({
        ok: false,
        code: "OWNER_TRUST_UNPINNED",
      });

      const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-corrupt-bot-"));
      tmpDirs.push(corruptDir);
      const corruptStore = new OwnerTrustStore({ daemonDir: corruptDir, machineId: "cm_corrupt" });
      fs.writeFileSync(corruptStore.trustFilePath, "{corrupt-json");
      expect(verifyBotCertInstallWsCommand(corruptStore, renewedCert, nowMs)).toMatchObject({
        ok: false,
        code: "OWNER_TRUST_CORRUPT",
      });
      const corruptGateway = new DaemonGateway(corruptStore, { now: () => nowMs });
      expect(corruptGateway.getReadySecurityFields().capabilities).not.toContain(OWNER_BOT_CERT_CAPABILITY);

      // start() schedules periodic renewal and activeRenewRequestId rejection emits error cleanly.
      const ctrlWithTimer = gateway.createBotCertController({
        sendFrame: (f) => {
          sentFrames.push(f);
          return true;
        },
        onCertInstalled,
        isStopping: () => false,
        hostname: "linux-box",
        refreshIntervalMs: 60_000,
        cooldownMs: 0,
      })!;
      nowMs += 20 * 86_400_000;
      ctrlWithTimer.start();
      const latestRenew = sentFrames.at(-1);
      expect(latestRenew?.type).toBe("owner:bot_cert_renew");
      ctrlWithTimer.handleReject({
        type: "owner:bot_cert_reject",
        requestId: latestRenew!.requestId,
        reason: "revoked",
      });
      ctrlWithTimer.clear();

      // P2-1(a): Superseding pending mid-await of createSpake2Submit returns SUPERSEDED without sending stale submit.
      const spRaceA = await makeDesktopSpake2("333444", "rbot_race_a", "u_alice", root.keyId);
      const spRaceB = await makeDesktopSpake2("444555", "rbot_race_b", "u_alice", root.keyId);
      const sentBeforeRace = sentFrames.length;
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_race_a", ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: spRaceA.pakeA,
      })).toBe(true);
      const racePairA = ctrl.completePairingWithCode("333444");
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_race_b", ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: spRaceB.pakeA,
      })).toBe(true);
      expect(await racePairA).toMatchObject({ ok: false, code: "SUPERSEDED" });
      expect(sentFrames).toHaveLength(sentBeforeRace);

      // P2-1(b) & R2 P2-3: Superseding pending mid-await of verifySpake2ConfirmA preserves the newer challenge C
      // AND handleInstall for B MUST NOT settle C's waiter!
      const pairB = ctrl.completePairingWithCode("444555");
      await vi.waitFor(() => expect(sentFrames.length).toBe(sentBeforeRace + 1));
      const subB = sentFrames[sentBeforeRace]!;
      if (subB.type !== "owner:bot_cert_submit") throw new Error("expected submit");
      const { confirmA: confirmAB } = await spRaceB.finish(subB.pakeB, subB.devicePubKey);
      const spRaceC = await makeDesktopSpake2("555666", "rbot_race_c", "u_alice", root.keyId);
      const installBPromise = ctrl.handleInstall({
        type: "owner:bot_cert_install",
        requestId: "rbot_race_b",
        cert: issueBotCert(root, "u_alice", ma.keyId, ma.pubKey, nowMs + 1_000, nowMs + 15 * 86_400_000),
        confirmA: confirmAB,
      });
      expect(ctrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_race_c", ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: spRaceC.pakeA,
      })).toBe(true);
      expect(await pairB).toMatchObject({ ok: false, code: "SUPERSEDED" });
      let pairCSettled = false;
      const pairC = ctrl.completePairingWithCode("555666").then((res) => {
        pairCSettled = true;
        return res;
      });
      expect(await installBPromise).toBe(true);
      await vi.waitFor(() => expect(sentFrames.some((f) => f.requestId === "rbot_race_c")).toBe(true));
      // installBPromise finishing MUST NOT have settled pairC's waiter!
      expect(pairCSettled).toBe(false);
      ctrl.handleReject({ type: "owner:bot_cert_reject", requestId: "rbot_race_c", reason: "cancelled" });
      expect(await pairC).toMatchObject({ ok: false, code: "CANCELLED" });

      // P2-3: Abandoned expired bot cert past 30-day offline grace + clock skew returns null from getMachineBotSigner
      // and stops triggering 6h renewal loops forever.
      const installedAfterRace = store.getMachineAuthPublicInfo();
      const pastGraceMs = (installedAfterRace?.certExpiresAt ?? nowMs) + 30 * 86_400_000 + OWNER_AUTH_CLOCK_SKEW_MS;
      expect(store.getMachineBotSigner(pastGraceMs, { forRenewal: true })).toBeNull();
      const prevNow = nowMs;
      nowMs = pastGraceMs;
      expect(ctrl.triggerRenewalIfDue()).toBe(false);
      nowMs = prevNow;

      // Wire registerDaemonWsHandlers -> WsControlChannel for bot_cert_challenge/install/reject + rejection hook.
      const wsSent: string[] = [];
      const wsListeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const fakeWs: WebSocketLike = {
        send: (data: string) => {
          wsSent.push(data);
        },
        close: vi.fn(),
        on: (ev: string, fn: (...args: unknown[]) => void) => {
          const list = wsListeners.get(ev) ?? [];
          list.push(fn);
          wsListeners.set(ev, list);
        },
      };
      const channel = new WsControlChannel({
        url: "ws://127.0.0.1:1/ws",
        webSocketFactory: () => fakeWs,
        ownerIngress: gateway,
      });
      channel.connect();
      for (const fn of wsListeners.get("open") ?? []) fn();
      const stopAc = new AbortController();
      const handlers = registerDaemonWsHandlers({
        channel,
        opts: {
          serverUrl: "https://alook.test",
          machineKey: "mk_test",
        },
        imConnectorManager: { applyBotImTriggers: vi.fn() } as never,
        localPiiStore: {} as never,
        inboxAckBeacons: {} as never,
        selfMachineId: machineId,
        selfSleepScheduler: null,
        botSync: {
          hasBot: () => false,
          isAllowedRemoteBot: () => false,
          listBotIds: () => [],
          getBot: () => undefined,
          syncBotsFromServer: async () => {},
          applyBotUpdated: async () => {},
          removeBot: () => {},
          recordBotAdded: () => {},
        } as never,
        recovery: {} as never,
        ownerIngress: gateway,
        isStopping: () => false,
        stopSignal: stopAc.signal,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
      } as never);
      const emitMsg = (obj: unknown) => {
        for (const fn of wsListeners.get("message") ?? []) fn(JSON.stringify(obj));
      };
      const spWs = await makeDesktopSpake2("555666", "rbot_ws_1", "u_alice", root.keyId);
      emitMsg({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_ws_1",
        ownerRootPubKey: root.pubKey,
        rootKeyId: root.keyId,
        pakeA: spWs.pakeA,
      });
      const pairP = handlers.completeRemoteBotPair!("555666");
      await vi.waitFor(() => expect(wsSent.some((s) => s.includes("owner:bot_cert_submit"))).toBe(true));
      // Forged cert triggers WsControlChannel ownerIngress rejection hook -> settles pairP immediately.
      emitMsg({
        type: "owner:bot_cert_install",
        requestId: "rbot_ws_1",
        cert: { ...renewedCert, issuerSig: "F".repeat(86) },
      });
      expect(await pairP).toMatchObject({ ok: false, code: "INVALID" });
      emitMsg({ type: "owner:bot_cert_reject", requestId: "rbot_ws_1", reason: "cancelled" });
      stopAc.abort();
      channel.close();

      // R3 P2(a): verifyBotCertInstallWsCommand + daemon-gateway reject older valid bot certs (downgrade) and log ws_reject.
      const installedNow = store.getMachineAuthPublicInfo();
      const downgradeCert = issueBotCert(
        root, "u_alice", ma.keyId, ma.pubKey, nowMs - 10_000, (installedNow?.certExpiresAt ?? nowMs) - 5_000,
      );
      expect(verifyBotCertInstallWsCommand(store, downgradeCert, nowMs)).toMatchObject({
        ok: false, code: "OWNER_CERT_INVALID",
      });
      const downgradeEvents: Array<Record<string, unknown>> = [];
      const gwWithTel = new DaemonGateway(store, {
        now: () => nowMs,
        onTelemetry: (ev) => downgradeEvents.push(ev as unknown as Record<string, unknown>),
      });
      const gwVerdict = gwWithTel.gateWsCommand({
        type: "owner:bot_cert_install", requestId: "rbot_downgrade_1", cert: downgradeCert,
      });
      expect(gwVerdict).toMatchObject({ ok: false, code: "OWNER_CERT_INVALID" });
      expect(downgradeEvents.some((e) => e.name === "owner_auth.ws_reject" && e.errorCode === "OWNER_CERT_INVALID"))
        .toBe(true);

      // R3 P2(b): handleInstall bails out without writing or notifying if isStopping() flips true during verifySpake2ConfirmA.
      let stoppingFlag = false;
      const stopInstallCb = vi.fn();
      const stopSent: OwnerBotCertMachineFrame[] = [];
      const stopCtrl = gwWithTel.createBotCertController({
        sendFrame: (f) => {
          stopSent.push(f);
          return true;
        },
        onCertInstalled: stopInstallCb,
        isStopping: () => stoppingFlag,
      })!;
      const spStop = await makeDesktopSpake2("888999", "rbot_stop_1", "u_alice", root.keyId);
      expect(stopCtrl.handleChallenge({
        type: "owner:bot_cert_challenge",
        requestId: "rbot_stop_1", ownerRootPubKey: root.pubKey, rootKeyId: root.keyId, pakeA: spStop.pakeA,
      })).toBe(true);
      const stopPairP = stopCtrl.completePairingWithCode("888999");
      await vi.waitFor(() => expect(stopSent).toHaveLength(1));
      const subStop = stopSent[0]!;
      if (subStop.type !== "owner:bot_cert_submit") throw new Error("expected submit");
      const { confirmA: confirmAStop } = await spStop.finish(subStop.pakeB, subStop.devicePubKey);
      const newerCert = issueBotCert(
        root, "u_alice", ma.keyId, ma.pubKey, nowMs + 5_000, nowMs + 25 * 86_400_000,
      );
      const beforeStopExp = store.getMachineAuthPublicInfo()?.certExpiresAt;
      const installStopP = stopCtrl.handleInstall({
        type: "owner:bot_cert_install", requestId: "rbot_stop_1", cert: newerCert, confirmA: confirmAStop,
      });
      stoppingFlag = true;
      expect(await installStopP).toBe(false);
      expect(stopInstallCb).not.toHaveBeenCalled();
      expect(store.getMachineAuthPublicInfo()?.certExpiresAt).toBe(beforeStopExp);
      stopCtrl.clear();
      await stopPairP;
    } finally {
      ctrl.clear();
      await bridge!.close();
    }
  }, 30_000);

  it("rotates machineAuth on self-revoking CRL, refreshes ready without looping, allows re-approval, and recovers pre-revoked trust", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-bot-cert-revoke-"));
    tmpDirs.push(baseDir);
    const machineId = "cm_revoke_1";
    const daemonDir = path.join(baseDir, "daemons", machineId);
    fs.mkdirSync(daemonDir, { recursive: true });

    const root = makeEd25519();
    let nowMs = 1_760_000_000_000;
    const makeCrl = (rev: number, revokedKeyIds: string[]) => {
      const body = {
        v: 1 as const,
        ownerUserId: "u_alice",
        rev,
        revokedKeyIds,
        issuedAt: nowMs,
        expiresAt: nowMs + 7 * 86_400_000,
        issuerKeyId: root.keyId,
      };
      return {
        ...body,
        issuerSig: root.sign(buildOwnerSigningInput(OWNER_AUTH_REVOKE_DOMAIN, body)),
      };
    };

    const store = new OwnerTrustStore({ daemonDir, machineId, now: () => nowMs });
    const onMachineAuthRotated = vi.fn();
    const gateway = new DaemonGateway(store, { now: () => nowMs, onMachineAuthRotated });
    expect(KNOWN_LOCAL_TRUST_PATHS.has("/v1/owner-trust/complete-bot-pair")).toBe(true);

    expect(store.bootstrap({
      ownerUserId: "u_alice",
      ownerRootPubKey: root.pubKey,
      ownerHandle: "alice#1234",
    }).ok).toBe(true);

    // 1. Approve initial machineAuth key -> signer works & ready advertises certExpiresAt.
    const ma1 = store.ensureMachineAuthKey()!;
    const cert1 = issueBotCert(root, "u_alice", ma1.keyId, ma1.pubKey, nowMs, nowMs + 14 * 86_400_000);
    expect(store.installMachineBotCert(cert1, nowMs).ok).toBe(true);
    expect(store.getMachineBotSigner(nowMs)?.keyId).toBe(ma1.keyId);
    expect(gateway.getReadySecurityFields()).toMatchObject({
      machineBotKeyId: ma1.keyId,
      machineBotPubKey: ma1.pubKey,
      machineBotCertExpiresAt: cert1.expiresAt,
    });

    // 2. Unrelated CRL rev=1 does NOT rotate machineAuth or trigger onMachineAuthRotated.
    const unrelatedCrl = makeCrl(1, ["UnrelatedKey1234567890"]);
    expect(gateway.gateWsCommand({ type: "owner:revocation_list", revocationList: unrelatedCrl }).ok).toBe(true);
    expect(onMachineAuthRotated).not.toHaveBeenCalled();
    expect(store.getMachineAuthPublicInfo()?.keyId).toBe(ma1.keyId);

    // 3. CRL rev=2 revoking own machineAuth.keyId stops signing, rotates keypair, drops certExpiresAt in ready,
    //    and triggers onMachineAuthRotated exactly once.
    const selfRevokeCrl = makeCrl(2, [ma1.keyId]);
    expect(gateway.gateWsCommand({ type: "owner:revocation_list", revocationList: selfRevokeCrl }).ok).toBe(true);
    expect(onMachineAuthRotated).toHaveBeenCalledTimes(1);
    expect(store.getMachineBotSigner(nowMs)).toBeNull();
    const ma2 = store.getMachineAuthPublicInfo()!;
    expect(ma2.keyId).not.toBe(ma1.keyId);
    expect(ma2.pubKey).not.toBe(ma1.pubKey);
    expect(ma2.certExpiresAt).toBeUndefined();
    const readyAfterRevoke = gateway.getReadySecurityFields();
    expect(readyAfterRevoke.machineBotKeyId).toBe(ma2.keyId);
    expect(readyAfterRevoke.machineBotPubKey).toBe(ma2.pubKey);
    expect(readyAfterRevoke.machineBotCertExpiresAt).toBeUndefined();

    // 4. Re-applying the exact same CRL is idempotent and does NOT fire onMachineAuthRotated again (0 loop).
    expect(gateway.gateWsCommand({ type: "owner:revocation_list", revocationList: selfRevokeCrl }).ok).toBe(true);
    expect(onMachineAuthRotated).toHaveBeenCalledTimes(1);

    // 5. Old key remains permanently in revokedKeyIds and cannot be re-installed.
    const statusAfter = store.getStatus(true);
    if (!statusAfter.pinned || "corrupt" in statusAfter) throw new Error("expected pinned");
    expect(statusAfter.trust.revokedKeyIds).toContain(ma1.keyId);
    expect(store.installMachineBotCert(cert1, nowMs).ok).toBe(false);

    // 6. Re-approval via SPAKE2 succeeds with the rotated keypair ma2 while old key stays rejected.
    const sentFrames: OwnerBotCertMachineFrame[] = [];
    const ctrl = gateway.createBotCertController({
      sendFrame: (f) => {
        sentFrames.push(f);
        return true;
      },
      onCertInstalled: vi.fn(),
      isStopping: () => false,
      refreshIntervalMs: 0,
    })!;
    const sp = await makeDesktopSpake2("519283", "rbot_reapprove_1", "u_alice", root.keyId);
    expect(ctrl.handleChallenge({
      type: "owner:bot_cert_challenge",
      requestId: "rbot_reapprove_1",
      ownerRootPubKey: root.pubKey,
      rootKeyId: root.keyId,
      pakeA: sp.pakeA,
      deviceLabel: "Linux Box",
    })).toBe(true);
    const pairPromise = ctrl.completePairingWithCode("519283");
    await vi.waitFor(() => expect(sentFrames).toHaveLength(1));
    const sub = sentFrames[0]!;
    if (sub.type !== "owner:bot_cert_submit") throw new Error("expected submit");
    expect(sub.devicePubKey).toBe(ma2.pubKey);
    const { confirmA } = await sp.finish(sub.pakeB, sub.devicePubKey);
    const cert2 = issueBotCert(root, "u_alice", ma2.keyId, ma2.pubKey, nowMs + 1000, nowMs + 14 * 86_400_000);
    expect(await ctrl.handleInstall({
      type: "owner:bot_cert_install",
      requestId: "rbot_reapprove_1",
      cert: cert2,
      confirmA,
    })).toBe(true);
    expect(await pairPromise).toEqual({ ok: true, certExpiresAt: cert2.expiresAt });
    expect(store.getMachineBotSigner(nowMs + 1000)?.keyId).toBe(ma2.keyId);
    expect(gateway.getReadySecurityFields().machineBotCertExpiresAt).toBe(cert2.expiresAt);
    ctrl.clear();

    // 7. Local bridge /v1/owner-trust/revoke sets readyChanged=true only when own machineAuth rotates.
    nowMs += 2000;
    const bridgeRevokeOther = gateway.handleLocalTrustRequest({
      method: "POST",
      pathname: "/v1/owner-trust/revoke",
      req: { headers: {} } as never,
      record: { revocationList: makeCrl(3, [ma1.keyId, "AnotherKey123456789012"]) },
      machineId,
      daemonOwnerUserId: "u_alice",
    });
    expect(bridgeRevokeOther.status).toBe(200);
    expect(bridgeRevokeOther.readyChanged).toBe(false);

    const bridgeRevokeSelf = gateway.handleLocalTrustRequest({
      method: "POST",
      pathname: "/v1/owner-trust/revoke",
      req: { headers: {} } as never,
      record: { revocationList: makeCrl(4, [ma1.keyId, ma2.keyId]) },
      machineId,
      daemonOwnerUserId: "u_alice",
    });
    expect(bridgeRevokeSelf.status).toBe(200);
    expect(bridgeRevokeSelf.readyChanged).toBe(true);
    const ma3 = store.getMachineAuthPublicInfo()!;
    expect(ma3.keyId).not.toBe(ma2.keyId);
    expect(ma3.certExpiresAt).toBeUndefined();

    // 8. Pre-persisted self-revoked trust on disk recovers cleanly on same-payload CRL AND on ensureMachineAuthKey().
    const cert3 = issueBotCert(root, "u_alice", ma3.keyId, ma3.pubKey, nowMs, nowMs + 14 * 86_400_000);
    expect(store.installMachineBotCert(cert3, nowMs).ok).toBe(true);
    const diskTrust = JSON.parse(fs.readFileSync(store.trustFilePath, "utf8")) as Record<string, unknown>;
    const samePayloadSelfCrl = makeCrl(5, [ma1.keyId, ma2.keyId, ma3.keyId]);
    fs.writeFileSync(store.trustFilePath, JSON.stringify({
      ...diskTrust,
      revocationRev: samePayloadSelfCrl.rev,
      revocationIssuedAt: samePayloadSelfCrl.issuedAt,
      revocationExpiresAt: samePayloadSelfCrl.expiresAt,
      revokedKeyIds: samePayloadSelfCrl.revokedKeyIds,
    }));
    const restartedStore = new OwnerTrustStore({ daemonDir, machineId, now: () => nowMs });
    // Even before rotation, getMachineAuthPublicInfo MUST hide certExpiresAt for a revoked key.
    expect(restartedStore.getMachineAuthPublicInfo()?.certExpiresAt).toBeUndefined();
    // Re-applying samePayload CRL still rotates instead of early-returning!
    const sameRes = restartedStore.applyRevocationList(samePayloadSelfCrl);
    expect(sameRes.ok).toBe(true);
    if (!sameRes.ok) throw new Error("expected ok");
    expect(sameRes.machineAuthRotated).toBe(true);
    const ma4 = restartedStore.getMachineAuthPublicInfo()!;
    expect(ma4.keyId).not.toBe(ma3.keyId);
    expect(ma4.certExpiresAt).toBeUndefined();

    // Also verify ensureMachineAuthKey() rotates a pre-revoked key directly.
    const diskTrust2 = JSON.parse(fs.readFileSync(store.trustFilePath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(store.trustFilePath, JSON.stringify({
      ...diskTrust2,
      revokedKeyIds: [ma1.keyId, ma2.keyId, ma3.keyId, ma4.keyId],
    }));
    const restartedStore2 = new OwnerTrustStore({ daemonDir, machineId, now: () => nowMs });
    const ma5 = restartedStore2.ensureMachineAuthKey()!;
    expect(ma5.keyId).not.toBe(ma4.keyId);
    expect(ma5.certExpiresAt).toBeUndefined();
  }, 30_000);
});
