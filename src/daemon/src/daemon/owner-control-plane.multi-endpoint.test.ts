import * as http from "node:http";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OWNER_SIG_ENFORCED_CAPABILITY,
  OWNER_SIG_VERIFY_CAPABILITY,
} from "@alook/shared/owner-auth";
import { OwnerTrustStore } from "../auth/owner-trust-store.js";
import {
  DaemonGateway,
  LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV,
} from "../auth/daemon-gateway.js";
import { daemonRevokeOwnerDevice, pinOwnerPubKeyOnStart } from "../auth/owner-trust-cli.js";
import { daemonDirById } from "../cli/daemon-state.js";
import { handleAuthRejectedPostStop } from "../cli/daemon-runner.js";
import {
  LOCAL_BRIDGE_NATIVE_REBIND_HEADER,
  startLocalBridgeServer,
  type RunningLocalBridge,
} from "./local-bridge-server.js";
import { AgentRouter } from "../manager/agent-router.js";
import { createLogger } from "../logger.js";
import {
  createTestControlChannel,
  generateEd25519KeyPair,
  makeControlEnvelope,
  makeDeviceCert,
  makeRevocationList,
  makeTempDirFactory,
} from "../auth/owner-auth.test-helpers.js";

async function bridgeJson(
  bridge: RunningLocalBridge,
  method: string,
  reqPath: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: bridge.socketPath,
        method,
        path: reqPath,
        headers: {
          authorization: `Bearer ${bridge.authToken}`,
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("Owner Control Plane Multi-Endpoint + 4-Quadrant Rolling Upgrade V2", () => {
  const tmp = makeTempDirFactory("alook-multi-ep-");
  let rootDir = "";
  let desktopBridge: RunningLocalBridge | null = null;

  beforeEach(() => {
    rootDir = tmp.mkDir();
    desktopBridge = null;
  });
  afterEach(async () => {
    if (desktopBridge) await desktopBridge.close();
    tmp.cleanup();
  });

  it("simulates 4 actors + Compromised Relay over real Unix socket bridge and remote SSH daemon", async () => {
    const ownerUserId = "usr_fleet_1";
    const now = Date.now();
    const desktopRoot = generateEd25519KeyPair();
    const phone = generateEd25519KeyPair();

    const desktopDir = tmp.mkDir();
    const remoteDir = tmp.mkDir();
    const desktopStore = new OwnerTrustStore({ daemonDir: desktopDir, machineId: "cm_desktop" });
    desktopBridge = await startLocalBridgeServer({
      socketPath: process.platform === "win32"
        ? `\\\\.\\pipe\\alook-owner-ep1-${process.pid}-${Date.now()}`
        : path.join(desktopDir, "local-bridge.sock"),
      daemonDataDir: desktopDir,
      installSource: "npm",
      localServices: {
        machineId: "cm_desktop",
        ownerUserId,
        installSource: "npm",
        ownerIngress: new DaemonGateway(desktopStore),
        wakeIngress: async () => "accepted",
        reprobeRuntimes: async () => ({ ok: true, healthyCount: 0, changed: false }),
        getWakeCounters: () => ({ wsWin: 0, localWin: 0, localErr: 0 }),
        recordLocalWakeError: () => undefined,
      },
      logger: createLogger({ header: "multi-ep-bridge" }),
    });
    expect(desktopBridge).not.toBeNull();
    const rev0 = makeRevocationList({ root: desktopRoot, ownerUserId, rev: 0, revokedKeyIds: [], issuedAt: now });
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/bootstrap", {
      ownerUserId, ownerRootPubKey: desktopRoot.pubKey, ownerHandle: "gus#1813", revocationList: rev0,
    })).status).toBe(200);
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/bootstrap", {
      ownerUserId, ownerRootPubKey: generateEd25519KeyPair().pubKey,
    })).status).toBe(409);

    // RED-P0-2: Static header `x-alook-native-rebind-confirmed: 1` MUST be rejected (403);
    // only a >=32ch per-boot secret in ALOOK_DESKTOP_NATIVE_REBIND_SECRET authorizes native rebind.
    const otherRoot = generateEd25519KeyPair();
    expect((await bridgeJson(
      desktopBridge!, "POST", "/v1/owner-trust/rebind",
      { ownerUserId, newOwnerRootPubKey: otherRoot.pubKey },
      { [LOCAL_BRIDGE_NATIVE_REBIND_HEADER]: "1" },
    )).status).toBe(403);
    // Dead /v1/owner-trust/policy route returns 404
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/policy", {})).status).toBe(404);

    // Actor C: Pure Remote SSH Daemon pinned via --owner-pubkey + --owner-handle
    const remoteMachineId = "cm_1234567890remote";
    expect(pinOwnerPubKeyOnStart({
      baseDir: remoteDir, machineId: remoteMachineId, ownerUserId,
      ownerPubKey: desktopRoot.pubKey, ownerHandle: "gus#1813",
    }).ownerHandle).toBe("gus#1813");
    const remoteStore = new OwnerTrustStore({
      daemonDir: daemonDirById(remoteDir, remoteMachineId), machineId: remoteMachineId,
    });

    // Actor D: 14-day Phone cert passes on Desktop, fails cross-machine & cross-restart replay
    const phoneCert = makeDeviceCert({
      root: desktopRoot, device: phone, ownerUserId,
      allowedScopes: ["pii:manage", "email:approve_send"],
      issuedAt: now, expiresAt: now + 7 * 86_400_000,
    });
    const piiPayload = {
      type: "pii:manage", botId: "bot_1", operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
    };
    const envForDesktop = makeControlEnvelope({
      signer: phone, ownerUserId, machineId: "cm_desktop", scope: "pii:manage",
      payload: piiPayload, iat: now, cert: phoneCert,
    });
    expect(desktopStore.verifyCommand({
      envelope: envForDesktop, expectedScope: "pii:manage", expectedPayload: piiPayload, requireMachineId: true, now,
    })).toMatchObject({ ok: true, signerKind: "delegated" });
    expect(remoteStore.verifyCommand({
      envelope: envForDesktop, expectedScope: "pii:manage", expectedPayload: piiPayload, requireMachineId: true, now,
    })).toMatchObject({ ok: false, code: "OWNER_MACHINE_MISMATCH" });
    expect(new OwnerTrustStore({ daemonDir: desktopDir, machineId: "cm_desktop" }).verifyCommand({
      envelope: envForDesktop,
      expectedScope: "pii:manage",
      expectedPayload: piiPayload,
      requireMachineId: true,
      now: now + 5000,
    })).toMatchObject({ ok: false, code: "OWNER_SIG_REPLAYED" });

    // Actor A revokes Phone via bridge + CLI -> immediately rejected on both machines
    const rev1 = makeRevocationList({
      root: desktopRoot, ownerUserId, rev: 1, revokedKeyIds: [phone.keyId], issuedAt: now,
    });
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/revoke", {
      revocationList: rev1,
    })).status).toBe(200);
    // Identical CRL replay is idempotent 200 OK
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/revoke", {
      revocationList: rev1,
    })).status).toBe(200);
    expect(daemonRevokeOwnerDevice({
      baseDir: remoteDir, id: remoteMachineId, rawJson: JSON.stringify(rev1),
    }).trust.revocationRev).toBe(1);

    const emailPayload = {
      type: "email:approve_send", botId: "bot_1", approvalId: "ap_1", decision: "approve", digest: "a".repeat(64),
    };
    for (const [st, mid] of [[desktopStore, "cm_desktop"], [remoteStore, remoteMachineId]] as const) {
      expect(st.verifyCommand({
        envelope: makeControlEnvelope({
          signer: phone, ownerUserId, machineId: mid,
          scope: "email:approve_send", payload: emailPayload, iat: now, cert: phoneCert,
        }),
        expectedScope: "email:approve_send", expectedPayload: emailPayload, requireMachineId: true, now,
      })).toMatchObject({ ok: false, code: "OWNER_DEVICE_REVOKED" });
    }
  });

  it("Quadrants 2 & 3 + P0-5: rolling upgrade, rebind, and AUTH_REJECTED trust preservation", async () => {
    const ownerUserId = "usr_upgrade_1";
    const machineId = "cm_upgrade";
    const now = Date.now();
    const root1 = generateEd25519KeyPair();
    const root2 = generateEd25519KeyPair();

    const storeV1 = new OwnerTrustStore({ daemonDir: rootDir, machineId });
    const ch1 = createTestControlChannel({ ownerIngress: new DaemonGateway(storeV1) });
    let receivedPii = 0;
    ch1.channel.onCommand((c) => { if (c.type === "pii:manage") receivedPii += 1; });
    await ch1.pushCommand({
      type: "pii:manage", botId: "bot_1", requestId: "u1",
      operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
    });
    expect(receivedPii).toBe(1);
    const routerUnpinned = new AgentRouter({
      runtimeReport: [], channel: ch1.channel, ownerIngress: new DaemonGateway(storeV1),
    } as never);
    expect(routerUnpinned.buildReady().capabilities).toContain(OWNER_SIG_VERIFY_CAPABILITY);
    expect(routerUnpinned.buildReady().capabilities).not.toContain(OWNER_SIG_ENFORCED_CAPABILITY);

    desktopBridge = await startLocalBridgeServer({
      socketPath: process.platform === "win32"
        ? `\\\\.\\pipe\\alook-owner-ep2-${process.pid}-${Date.now()}`
        : path.join(rootDir, "bridge.sock"),
      daemonDataDir: rootDir,
      installSource: "npm",
      localServices: {
        machineId, ownerUserId, installSource: "npm", ownerIngress: new DaemonGateway(storeV1),
        wakeIngress: async () => "accepted",
        reprobeRuntimes: async () => ({ ok: true, healthyCount: 0, changed: false }),
        getWakeCounters: () => ({ wsWin: 0, localWin: 0, localErr: 0 }),
        recordLocalWakeError: () => undefined,
      },
      logger: createLogger({ header: "upgrade-bridge" }),
    });
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/bootstrap", {
      ownerUserId, ownerRootPubKey: root1.pubKey,
    })).status).toBe(200);

    const storeRestarted = new OwnerTrustStore({ daemonDir: rootDir, machineId });
    const ch2 = createTestControlChannel({ ownerIngress: new DaemonGateway(storeRestarted) });
    let receivedAfterPin = 0;
    ch2.channel.onCommand((c) => { if (c.type === "pii:manage") receivedAfterPin += 1; });
    await ch2.pushCommand({
      type: "pii:manage", botId: "bot_1", requestId: "u2",
      operation: { action: "remove", pluginId: "p1", expectedRevision: 1 },
    });
    expect(receivedAfterPin).toBe(0);

    // Rebind root1 -> root2 with old-root signature; then native rebind with >=32ch env secret succeeds
    const rebindPayload = { type: "owner:rebind", newOwnerRootPubKey: root2.pubKey, ownerUserId };
    expect((await bridgeJson(desktopBridge!, "POST", "/v1/owner-trust/rebind", {
      ownerUserId, newOwnerRootPubKey: root2.pubKey,
      ownerAuth: makeControlEnvelope({
        signer: root1, ownerUserId, machineId, scope: "owner:rebind", payload: rebindPayload, iat: now,
      }),
    })).status).toBe(200);
    const nativeSecret = "S".repeat(48);
    const prevSecret = process.env[LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV];
    process.env[LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV] = nativeSecret;
    try {
      expect((await bridgeJson(
        desktopBridge!, "POST", "/v1/owner-trust/rebind",
        { ownerUserId, newOwnerRootPubKey: root1.pubKey },
        { [LOCAL_BRIDGE_NATIVE_REBIND_HEADER]: "wrong-secret" },
      )).status).toBe(403);
      expect((await bridgeJson(
        desktopBridge!, "POST", "/v1/owner-trust/rebind",
        { ownerUserId, newOwnerRootPubKey: root2.pubKey },
        { [LOCAL_BRIDGE_NATIVE_REBIND_HEADER]: nativeSecret },
      )).status).toBe(200);
    } finally {
      if (prevSecret === undefined) delete process.env[LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV];
      else process.env[LOCAL_BRIDGE_NATIVE_REBIND_SECRET_ENV] = prevSecret;
    }
    expect(new OwnerTrustStore({ daemonDir: rootDir, machineId }).getStatus())
      .toMatchObject({ pinned: true, trust: { ownerRootPubKey: root2.pubKey } });

    // P0-5: Unsigned AUTH_REJECTED(machine_deleted) MUST preserve pinned owner trust store on disk
    const purgeDir = tmp.mkDir();
    const mId = "cm_1234567890pinned";
    const mDir = daemonDirById(purgeDir, mId);
    const pinnedStore = new OwnerTrustStore({ daemonDir: mDir, machineId: mId });
    pinnedStore.bootstrap({ ownerUserId, ownerRootPubKey: root1.pubKey });
    const { credentialFilePathByMachineId, writeCredentialFile } = await import("../cli/daemon-state.js");
    writeCredentialFile(credentialFilePathByMachineId(purgeDir, mId), {
      schemaVersion: 1, daemonVersion: "0.0.1",
      machineId: mId, credential: "cmk_test", serverUrl: "http://127.0.0.1", wsUrl: "ws://127.0.0.1", ownerUserId,
    });
    const postStop = await handleAuthRejectedPostStop({
      baseDir: purgeDir, machineId: mId, machineKey: "cmk_test", ownerUserId,
      installSource: "npm", pid: process.pid, info: { reason: "machine_deleted", deletedBotIds: ["bot_1"] },
    });
    expect(postStop).toBe("skipped_pinned_trust_preserved");
    expect(new OwnerTrustStore({ daemonDir: mDir, machineId: mId }).isPinned()).toBe(true);
  });
});
