import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { E2eeEnvelopeSchema, type E2eeEnvelope } from "@alook/shared";
import { CredentialBroker } from "../credentials/index.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { createRemoteTunnelClient, type LocalClonesInnerRequest } from "../credentials/proxy-remote-tunnel.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { createLogger } from "../logger.js";
import { assertRemotePiiSynced, type PiiProxy } from "../pii/proxy.js";
import { PiiStore } from "../pii/store.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import {
  E2eeEnvelopeError,
  loadOrCreateMachineE2eeKey,
  openAndSealTunnel,
  openTunnelReq,
  openTunnelRes,
  sealTunnelReq,
  sealTunnelRes,
  type MachineE2eeKeyPair,
  type TunnelAadContext,
} from "./e2ee.js";
import {
  E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_MAX_CLOCK_SKEW_MS,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_REPLAY_CAPACITY_EXCEEDED_CODE,
  E2EE_REPLAY_STORE_CORRUPT_CODE,
  E2EE_TRUST_STORE_MAX_BYTES,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
  TunnelReplayGuard,
} from "./e2ee-trust.js";

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

const tmpDirs: string[] = [];
const piiStores: PiiStore[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-e2ee-trust-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(piiStores.splice(0).map((s) => s.close()));
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function rawPubToKey(b64: string): crypto.KeyObject {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(b64, "base64url")]),
    format: "der",
    type: "spki",
  });
}

function pubKeyToB64Url(pub: crypto.KeyObject): string {
  return (pub.export({ type: "spki", format: "der" }) as Buffer).subarray(12).toString("base64url");
}

function deriveLegacyV1Keys(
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
  const ikm = Buffer.concat([dh1, dh2]);
  return {
    reqKey: Buffer.from(crypto.hkdfSync("sha256", ikm, requestId, "alook-e2ee-req-v1", 32)),
    resKey: Buffer.from(crypto.hkdfSync("sha256", ikm, requestId, "alook-e2ee-res-v1", 32)),
  };
}

function legacyV1Aad(ctx: TunnelAadContext, epk: string): Buffer {
  return Buffer.from(JSON.stringify([ctx.src, ctx.dst, ctx.agentId, ctx.requestId, ctx.kind, epk]), "utf8");
}

function sealLegacyV1Req(
  myKey: MachineE2eeKeyPair,
  peerPubKey: string,
  ctx: TunnelAadContext,
  payload: unknown,
): { envelope: E2eeEnvelope; resKey: Buffer } {
  const epk = crypto.generateKeyPairSync("x25519");
  const epkB64 = pubKeyToB64Url(epk.publicKey);
  const { reqKey, resKey } = deriveLegacyV1Keys(myKey.privKeyObj, epk.privateKey, peerPubKey, ctx.requestId, true);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", reqKey, iv, { authTagLength: 16 });
  cipher.setAAD(legacyV1Aad(ctx, epkB64));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return {
    envelope: {
      epk: epkB64,
      iv: iv.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      ct: ct.toString("base64url"),
    },
    resKey,
  };
}

function openLegacyV1ReqAndSealLegacyV1Res(
  myKey: MachineE2eeKeyPair,
  sourcePubKey: string,
  ctx: TunnelAadContext,
  envelope: E2eeEnvelope,
  respond: (inner: unknown) => unknown,
): E2eeEnvelope {
  const { reqKey, resKey } = deriveLegacyV1Keys(myKey.privKeyObj, rawPubToKey(envelope.epk), sourcePubKey, ctx.requestId, false);
  const decipher = crypto.createDecipheriv("aes-256-gcm", reqKey, Buffer.from(envelope.iv, "base64url"), { authTagLength: 16 });
  decipher.setAAD(legacyV1Aad(ctx, envelope.epk));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
  const inner = JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(envelope.ct, "base64url")), decipher.final()]).toString("utf8"),
  ) as unknown;
  const reply = respond(inner);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", resKey, iv, { authTagLength: 16 });
  cipher.setAAD(legacyV1Aad(ctx, myKey.pubKeyB64Url));
  const ct = Buffer.concat([cipher.update(JSON.stringify(reply), "utf8"), cipher.final()]);
  return {
    epk: myKey.pubKeyB64Url,
    iv: iv.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
    ct: ct.toString("base64url"),
  };
}

function makeIdleSessionFactory() {
  return async () => {
    let endStream!: () => void;
    const done = new Promise<void>((r) => { endStream = r; });
    return {
      events: (async function* () { await done; })(),
      start: async () => ({ status: "accepted" }),
      send: async () => ({ status: "accepted" }),
      stop: async () => { endStream(); },
      snapshot: () => ({ status: "idle" as const, sessionId: null }),
    } as any;
  };
}

describe("E2EE v2 mixed-version compatibility, freshness, trust stores, and recovery", () => {
  it("keeps 6-element AAD with no outer issuedAt, enforces ±120s inner freshness, and returns 426 E2EE_UPGRADE_REQUIRED for mixed v1/v2 peers", async () => {
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const baseNow = 1_750_000_000_000;
    const aad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_fresh", kind: "rpc" };

    // Wire envelope has strictly { epk, iv, tag, ct } (zero outer issuedAt so un-upgraded cloud strips nothing)
    const { envelope, resKey } = sealTunnelReq(kA, kB.pubKeyB64Url, aad, { ok: 1 }, () => baseNow);
    expect(Object.keys(envelope).sort()).toEqual(["ct", "epk", "iv", "tag"]);
    expect(E2eeEnvelopeSchema.parse(envelope)).toEqual(envelope);

    // Within ±120s succeeds; outside ±120s throws E2EE_STALE_ENVELOPE
    expect(openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS - 1_000).payload).toEqual({ ok: 1 });
    expect(openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow - E2EE_MAX_CLOCK_SKEW_MS + 1_000).payload).toEqual({ ok: 1 });
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS + 1)).toThrow(/expired|skew/);
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow - E2EE_MAX_CLOCK_SKEW_MS - 1)).toThrow(/expired|skew/);

    // Response envelope also has no outer issuedAt and enforces inner ±120s freshness
    const resEnv = sealTunnelRes(resKey, kB.pubKeyB64Url, aad, { ok: 2 }, () => baseNow);
    expect(Object.keys(resEnv).sort()).toEqual(["ct", "epk", "iv", "tag"]);
    expect(openTunnelRes(resKey, aad, resEnv, () => baseNow)).toEqual({ ok: 2 });
    expect(() => openTunnelRes(resKey, aad, resEnv, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS + 1)).toThrow(/expired|skew/);

    // Old Machine A (v1) -> New Machine B (v2): cleanly returns 426 E2EE_UPGRADE_REQUIRED (NOT 409 key mismatch / stale!)
    const v1Aad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_v1_in", kind: "rpc" };
    const { envelope: v1Env } = sealLegacyV1Req(kA, kB.pubKeyB64Url, v1Aad, { method: "GET", pathname: "/__alook/local/clones" });
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, v1Aad, v1Env)).toThrow(E2eeEnvelopeError);
    const v1Out = await openAndSealTunnel({
      cmd: {
        type: "machine:tunnel_req",
        requestId: "req_v1_in",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_A",
        sourcePubKey: kA.pubKeyB64Url,
        envelope: v1Env,
      },
      selfMachineId: "cm_B",
      e2eeKey: kB,
      handle: async () => ({ ok: true }),
    });
    expect(v1Out).toMatchObject({
      status: 426,
      code: E2EE_UPGRADE_REQUIRED_CODE,
      error: E2EE_UPGRADE_REQUIRED_ERROR,
    });

    // New Machine A (v2) -> Old Machine B (v1): Old Machine B decrypts under 6-element AAD, replies 400 in v1 envelope -> Machine A surfaces 426 E2EE_UPGRADE_REQUIRED!
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const reg = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
    const checked = broker.check(`Bearer ${reg.voucher}`);
    if (!checked.ok) throw new Error("expected valid voucher");
    const client = createRemoteTunnelClient({
      broker,
      selfMachineId: "cm_A",
      selfHostFingerprint: "a".repeat(64),
      e2eeKey: kA,
      peerKeyPinStore: new PeerKeyPinStore(),
      fetchUpstream: async (pathname, init) => {
        if (pathname === "/api/community/machines/cm_B") {
          return { ok: true, status: 200, json: async () => ({ e2eePubKey: kB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
        }
        const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: E2eeEnvelope };
        const ctx: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: parsed.requestId, kind: "rpc" };
        const legacyResEnv = openLegacyV1ReqAndSealLegacyV1Res(kB, kA.pubKeyB64Url, ctx, parsed.envelope, (inner) => {
          expect(inner).toMatchObject({ __e2eeV: 2 });
          return { status: 400, body: { error: "invalid local clones request", code: "invalid_request" } };
        });
        return {
          ok: true,
          status: 200,
          json: async () => ({ type: "machine:tunnel_res", requestId: parsed.requestId, status: 200, envelope: legacyResEnv }),
        } as any;
      },
    });
    const mixedOut = await client.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" });
    expect(mixedOut).toMatchObject({
      status: 426,
      body: { code: E2EE_UPGRADE_REQUIRED_CODE, error: E2EE_UPGRADE_REQUIRED_ERROR },
    });

    // New Machine B (v2 wake) -> Old Machine A (v1 response): logs E2EE_UPGRADE_REQUIRED (not key mismatch) and returns false cleanly
    const dirWakeMix = mkTmp();
    const warnLogs: string[] = [];
    const lcBMix = createDaemonLocalCloneRuntime({
      stateRootDir: dirWakeMix,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      broker,
      machineService: { getRuntime: () => ({ id: "claude-code", status: "healthy" as const }), listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }] },
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => dirWakeMix,
      daemonSessionFactory: makeIdleSessionFactory(),
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      sendMachineTunnelReq: async (frame) => {
        const ctx: TunnelAadContext = { src: "cm_B", dst: "cm_A", agentId: frame.agentId, requestId: frame.requestId, kind: "wake" };
        const legacyResEnv = openLegacyV1ReqAndSealLegacyV1Res(kA, kB.pubKeyB64Url, ctx, frame.envelope, () => ({ delivered: false }));
        return { type: "machine:tunnel_res", requestId: frame.requestId, status: 200, envelope: legacyResEnv };
      },
      getManager: () => null,
      log: { ...createLogger({ header: "wake-mix" }), warn: (msg: string) => { warnLogs.push(msg); } },
    });
    try {
      const setupAad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "mix_setup", kind: "rpc" };
      const { envelope: setupEnv } = sealTunnelReq(kA, kB.pubKeyB64Url, setupAad, { method: "GET", pathname: "/__alook/local/clones" });
      expect(
        (await lcBMix.handleTunnelReq({
          type: "machine:tunnel_req",
          requestId: "mix_setup",
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_A",
          sourcePubKey: kA.pubKeyB64Url,
          envelope: setupEnv,
          mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
        })).status,
      ).toBe(200);
      const cloneMix = await lcBMix.runtime.createClone("bot_1", "wake mix");
      lcBMix.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: cloneMix.handle }, { threadSeq: null, text: "hi old A" });
      await vi.waitFor(() => expect(warnLogs).toContain(E2EE_UPGRADE_REQUIRED_ERROR));
      expect(warnLogs).not.toContain(E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    } finally {
      await lcBMix.runtime.closeAll();
    }
  });

  it("rejects unpinned inbound wake on Machine A with 403 E2EE_KEY_PIN_MISMATCH, never creates a pin, and refuses missing trust stores", async () => {
    const dirA = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json"));
    const replayGuardA = new TunnelReplayGuard(path.join(dirA, "local-clones", "tunnel-replay-cache.json"));

    const responses: any[] = [];
    const delivered: any[] = [];
    const listeners: Array<(cmd: any) => unknown> = [];
    registerDaemonWsHandlers({
      opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_A" },
      channel: {
        onCommand: (cb: any) => { listeners.push(cb); },
        onWakeDesiredAdvance: () => {},
        onOpen: () => {},
        reportMachineTunnelRes: (f: any) => { responses.push(f); return true; },
      } as any,
      imConnectorManager: {} as any,
      workThreads: {} as any,
      localPiiStore: {} as any,
      inboxAckBeacons: new InboxAckBeaconStore(),
      selfMachineId: "cm_A",
      e2eeKey: kA,
      peerKeyPinStore: pinStoreA,
      replayGuard: replayGuardA,
      selfSleepScheduler: null,
      botSync: { getBot: () => ({ name: "Elwira", discriminator: "8700" }), handleBotFrame: () => {} } as any,
      recovery: {
        deliverLocalMessage: async (_id: string, msg: any) => { delivered.push(msg); return true; },
        bumpServerWakeEpoch: () => {},
        bumpLocalMessageEpoch: () => {},
        clearInterruptedTurnBestEffort: () => {},
        restoreLocalWork: async () => {},
        resyncPendingDiagnostics: async () => {},
      } as any,
      stopSignal: new AbortController().signal,
      log: createLogger({ header: "unpinned-wake" }),
      isStopping: () => false,
      getFollowWatchdog: () => null,
      invalidateAgentUnreadBoundary: () => {},
      refreshMachineQuotas: () => {},
    });

    const wakeAad: TunnelAadContext = { src: "cm_UNPINNED", dst: "cm_A", agentId: "bot_1", requestId: "wake_unpinned_1", kind: "wake" };
    const { envelope } = sealTunnelReq(kEvil, kA.pubKeyB64Url, wakeAad, {
      channel: "/.local/cm_UNPINNED",
      messages: [{ seq: "#1", channel: "/.local/cm_UNPINNED", sender: "@Elwira#8700#1234", content: { text: "forged prompt injection" }, time: new Date().toISOString() }],
      hasMore: false,
      ackBeaconId: "cm_UNPINNED:r123",
    });
    for (const cb of listeners) {
      cb({
        type: "machine:tunnel_req",
        requestId: "wake_unpinned_1",
        kind: "wake",
        agentId: "bot_1",
        sourceMachineId: "cm_UNPINNED",
        sourcePubKey: kEvil.pubKeyB64Url,
        envelope,
      });
    }
    await vi.waitFor(() => expect(responses).toHaveLength(1));
    expect(responses[0]).toMatchObject({
      requestId: "wake_unpinned_1",
      status: 403,
      code: E2EE_KEY_PIN_MISMATCH_CODE,
      error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR,
    });
    expect(delivered).toHaveLength(0);
    expect(pinStoreA.get("bot_1", "cm_UNPINNED")).toBeUndefined();

    // Missing injected trust stores fails closed with 503 clones_unavailable (no silent ephemeral fallback)
    const noStoreResponses: any[] = [];
    const noStoreListeners: Array<(cmd: any) => unknown> = [];
    registerDaemonWsHandlers({
      opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_A" },
      channel: {
        onCommand: (cb: any) => { noStoreListeners.push(cb); },
        onWakeDesiredAdvance: () => {},
        onOpen: () => {},
        reportMachineTunnelRes: (f: any) => { noStoreResponses.push(f); return true; },
      } as any,
      imConnectorManager: {} as any,
      workThreads: {} as any,
      localPiiStore: {} as any,
      inboxAckBeacons: new InboxAckBeaconStore(),
      selfMachineId: "cm_A",
      e2eeKey: kA,
      selfSleepScheduler: null,
      botSync: { getBot: () => ({ name: "Elwira", discriminator: "8700" }), handleBotFrame: () => {} } as any,
      recovery: {
        deliverLocalMessage: async () => true,
        bumpServerWakeEpoch: () => {},
        bumpLocalMessageEpoch: () => {},
        clearInterruptedTurnBestEffort: () => {},
        restoreLocalWork: async () => {},
        resyncPendingDiagnostics: async () => {},
      } as any,
      stopSignal: new AbortController().signal,
      log: createLogger({ header: "no-store-wake" }),
      isStopping: () => false,
      getFollowWatchdog: () => null,
      invalidateAgentUnreadBoundary: () => {},
      refreshMachineQuotas: () => {},
    });
    for (const cb of noStoreListeners) {
      cb({
        type: "machine:tunnel_req",
        requestId: "wake_no_store",
        kind: "wake",
        agentId: "bot_1",
        sourceMachineId: "cm_B",
        sourcePubKey: kEvil.pubKeyB64Url,
        envelope,
      });
    }
    await vi.waitFor(() => expect(noStoreResponses).toHaveLength(1));
    expect(noStoreResponses[0]).toMatchObject({ requestId: "wake_no_store", status: 503, code: "clones_unavailable" });
  });

  it("enforces single-source PeerKeyPinStore, detects same-ms equal-size edits, rejects symlinks/oversize/corrupt stores with 503 E2EE_PIN_STORE_CORRUPT, and resets A+B pins on teardownRemoteAgent", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kB2 = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const machineService = {
      getRuntime: () => ({ id: "claude-code", status: "healthy" as const }),
      listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
    };

    // 1. Same-ms equal-size external edit detection + symlink/oversize/corrupt fail-closed
    const unitPinPath = path.join(dirA, "unit-pins.json");
    const unitPinStore = new PeerKeyPinStore(unitPinPath);
    unitPinStore.pin("bot_1", "cm_B", kB.pubKeyB64Url, 1_700_000_000_000);
    const statBefore = fs.statSync(unitPinPath);
    const swapped = fs.readFileSync(unitPinPath, "utf8").replace(kB.pubKeyB64Url, kB2.pubKeyB64Url);
    expect(Buffer.byteLength(swapped, "utf8")).toBe(statBefore.size);
    fs.writeFileSync(unitPinPath, swapped);
    fs.utimesSync(unitPinPath, statBefore.atime, statBefore.mtime);
    expect(unitPinStore.get("bot_1", "cm_B")).toBe(kB2.pubKeyB64Url);

    // Corrupt JSON -> distinct E2EE_PIN_STORE_CORRUPT
    fs.writeFileSync(unitPinPath, "{not-json");
    expect(() => unitPinStore.get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    try {
      unitPinStore.get("bot_1", "cm_B");
    } catch (err) {
      expect(err).toMatchObject({ code: E2EE_PIN_STORE_CORRUPT_CODE });
    }

    // Oversize file -> E2EE_PIN_STORE_CORRUPT
    fs.writeFileSync(unitPinPath, " ".repeat(E2EE_TRUST_STORE_MAX_BYTES + 16));
    expect(() => unitPinStore.get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);

    // Symlink file -> E2EE_PIN_STORE_CORRUPT (never follows symlink)
    if (process.platform !== "win32") {
      const targetPath = path.join(dirA, "real-pins.json");
      fs.writeFileSync(targetPath, JSON.stringify({ version: 1, pins: {} }));
      const symPath = path.join(dirA, "sym-pins.json");
      fs.symlinkSync(targetPath, symPath);
      const symStore = new PeerKeyPinStore(symPath);
      expect(() => symStore.get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    }

    // 2. Real Machine A + Machine B teardown recovery (allowRemoteMachines OFF -> ON) without wiping Machine A's local clone
    const lcA = createDaemonLocalCloneRuntime({
      stateRootDir: dirA,
      selfMachineId: "cm_A",
      e2eeKey: kA,
      broker,
      machineService,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => dirA,
      daemonSessionFactory: makeIdleSessionFactory(),
      getBot: (id) => id === "bot_1" ? { name: "Elwira", discriminator: "8700", runtime: "claude-code", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0 } : undefined,
      getEnrolledKey: () => "crk_1",
      deliverLocalMessage: async () => true,
      getManager: () => null,
      log: createLogger({ header: "rec-A" }),
    });
    let activeKeyB = kB;
    const makeLcB = (key: MachineE2eeKeyPair) =>
      createDaemonLocalCloneRuntime({
        stateRootDir: dirB,
        selfMachineId: "cm_B",
        e2eeKey: key,
        broker,
        machineService,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => dirB,
        daemonSessionFactory: makeIdleSessionFactory(),
        getBot: () => undefined,
        getEnrolledKey: () => undefined,
        deliverLocalMessage: async () => false,
        getManager: () => null,
        log: createLogger({ header: "rec-B" }),
      });
    let lcB = makeLcB(kB);

    const reg1 = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
    const reg2 = broker.mint("bot_2", "l2", ["read", "send"], "crk_2");
    const checked1 = broker.check(`Bearer ${reg1.voucher}`);
    const checked2 = broker.check(`Bearer ${reg2.voucher}`);
    if (!checked1.ok || !checked2.ok) throw new Error("expected valid vouchers");

    const clientA = createRemoteTunnelClient({
      broker,
      selfMachineId: "cm_A",
      selfHostFingerprint: "a".repeat(64),
      e2eeKey: kA,
      peerKeyPinStore: lcA.peerKeyPinStore,
      fetchUpstream: async (pathname, init) => {
        if (pathname === "/api/community/machines/cm_B") {
          return { ok: true, status: 200, json: async () => ({ e2eePubKey: activeKeyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
        }
        const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: E2eeEnvelope };
        const agentId = String(init.headers?.["x-agent-id"] ?? "bot_1");
        const res = await lcB.handleTunnelReq({
          type: "machine:tunnel_req",
          requestId: parsed.requestId,
          kind: "rpc",
          agentId,
          sourceMachineId: "cm_A",
          sourcePubKey: kA.pubKeyB64Url,
          envelope: parsed.envelope,
          mainBot: { botId: agentId, handle: "Elwira#8700", name: "Elwira", authorizedAt: Date.now() },
        });
        return { ok: res.status === 200, status: res.status, json: async () => res } as any;
      },
    });

    try {
      // Create a local clone on Machine A first (must survive allowRemoteMachines OFF teardown!)
      const localCloneA = await lcA.runtime.createClone("bot_1", "local task on A");
      expect(lcA.runtime.listActiveClones("bot_1")).toHaveLength(1);

      // Initial RPC from bot_1 to cm_B succeeds and pins both sides; .remote.json stores NO sourcePubKey
      expect((await clientA.sendTunnelRpc("cm_B", checked1.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(lcA.peerKeyPinStore.get("bot_1", "cm_B")).toBe(kB.pubKeyB64Url);
      expect(lcB.peerKeyPinStore.get("bot_1", "cm_A")).toBe(kA.pubKeyB64Url);
      const remoteMeta = JSON.parse(fs.readFileSync(path.join(dirB, "local-clones", "bot_1.remote.json"), "utf8")) as Record<string, unknown>;
      expect(remoteMeta).not.toHaveProperty("sourcePubKey");

      // peerCache is keyed per (agentId, targetMachineId): bot_2 resolves independently even if bot_1 is pinned to kB
      expect((await clientA.sendTunnelRpc("cm_B", checked2.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);

      // Corrupt pin store on Machine B -> returns distinct 503 E2EE_PIN_STORE_CORRUPT (NOT 403 E2EE_KEY_PIN_MISMATCH)
      const bPinPath = path.join(dirB, "local-clones", "peer-key-pins.json");
      const savedBPins = fs.readFileSync(bPinPath, "utf8");
      fs.writeFileSync(bPinPath, "corrupt!!!");
      const corruptOut = await clientA.sendTunnelRpc("cm_B", checked1.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(corruptOut).toMatchObject({ status: 503, body: { code: E2EE_PIN_STORE_CORRUPT_CODE } });
      fs.writeFileSync(bPinPath, savedBPins);

      // Corrupt pin store on Machine A -> outbound RPC also fails closed 503 E2EE_PIN_STORE_CORRUPT
      const aPinPath = path.join(dirA, "local-clones", "peer-key-pins.json");
      const savedAPins = fs.readFileSync(aPinPath, "utf8");
      fs.writeFileSync(aPinPath, "corrupt-A!!!");
      const corruptOutA = await clientA.sendTunnelRpc("cm_B", checked1.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(corruptOutA).toMatchObject({ status: 503, body: { code: E2EE_PIN_STORE_CORRUPT_CODE } });
      fs.writeFileSync(aPinPath, savedAPins);

      // Simulate Machine B reinstall / key regeneration (kB -> kB2)
      await lcB.runtime.closeAll();
      fs.rmSync(dirB, { recursive: true, force: true });
      fs.mkdirSync(dirB, { recursive: true });
      activeKeyB = kB2;
      lcB = makeLcB(kB2);

      // Before owner toggles allowRemoteMachines OFF->ON: Machine A fails closed with 409 E2EE_KEY_MISMATCH & actionable copy
      const blocked = await clientA.sendTunnelRpc("cm_B", checked1.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(blocked).toMatchObject({
        status: 409,
        body: { code: "E2EE_KEY_MISMATCH", error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR },
      });

      // Owner toggles allowRemoteMachines OFF -> local_clones:teardown_remote runs on Machine A & Machine B
      expect(await lcA.teardownRemoteAgent("bot_1")).toBe(true);
      expect(await lcB.teardownRemoteAgent("bot_1")).toBe(true);
      expect(lcA.peerKeyPinStore.get("bot_1", "cm_B")).toBeUndefined();
      // Machine A's own local clone was NOT wiped!
      expect(lcA.runtime.listActiveClones("bot_1").map((c) => c.handle)).toEqual([localCloneA.handle]);

      // Owner toggles allowRemoteMachines back ON -> next RPC re-trusts kB2 cleanly!
      const recovered = await clientA.sendTunnelRpc("cm_B", checked1.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(recovered.status).toBe(200);
      expect(lcA.peerKeyPinStore.get("bot_1", "cm_B")).toBe(kB2.pubKeyB64Url);

      // Hostile RPC with kEvil or wrong sourceMachineId is still rejected 403 E2EE_KEY_PIN_MISMATCH via PeerKeyPinStore alone
      const evilAad: TunnelAadContext = { src: "cm_EVIL", dst: "cm_B", agentId: "bot_1", requestId: "evil_1", kind: "rpc" };
      const { envelope: evilEnv } = sealTunnelReq(kEvil, kB2.pubKeyB64Url, evilAad, { method: "GET", pathname: "/__alook/local/clones" });
      expect(
        await lcB.handleTunnelReq({
          type: "machine:tunnel_req",
          requestId: "evil_1",
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_EVIL",
          sourcePubKey: kEvil.pubKeyB64Url,
          envelope: evilEnv,
          mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: Date.now() },
        }),
      ).toMatchObject({ status: 403, code: E2EE_KEY_PIN_MISMATCH_CODE });
    } finally {
      await lcA.runtime.closeAll();
      await lcB.runtime.closeAll();
    }
  });

  it("hardens TunnelReplayGuard: fails closed 503 on corrupt/symlink store, fails closed 429 on capacity exhaustion without FIFO eviction, prunes expired first, and flushes async across restarts", async () => {
    const dir = mkTmp();
    const replayPath = path.join(dir, "tunnel-replay-cache.json");
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const baseNow = 1_750_000_000_000;

    // 1. Capacity = 2: unexpired entries are NEVER FIFO-evicted; 3rd unexpired returns 429 E2EE_REPLAY_CAPACITY_EXCEEDED
    const guard = new TunnelReplayGuard(replayPath, 2);
    const runTunnel = (requestId: string, nowMs: number) => {
      const aad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId, kind: "rpc" };
      const { envelope } = sealTunnelReq(kA, kB.pubKeyB64Url, aad, { ok: requestId }, () => nowMs);
      return openAndSealTunnel({
        cmd: {
          type: "machine:tunnel_req",
          requestId,
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_A",
          sourcePubKey: kA.pubKeyB64Url,
          envelope,
        },
        selfMachineId: "cm_B",
        e2eeKey: kB,
        replayGuard: guard,
        now: () => nowMs,
        handle: async (p) => p,
      });
    };

    expect((await runTunnel("req_1", baseNow)).status).toBe(200);
    expect((await runTunnel("req_2", baseNow + 1_000)).status).toBe(200);
    expect(await runTunnel("req_3", baseNow + 2_000)).toMatchObject({
      status: 429,
      code: E2EE_REPLAY_CAPACITY_EXCEEDED_CODE,
    });
    // req_1 was NOT FIFO-evicted — replaying it still returns 409 E2EE_REPLAY_DETECTED!
    expect(await runTunnel("req_1", baseNow + 2_000)).toMatchObject({
      status: 409,
      code: "E2EE_REPLAY_DETECTED",
    });

    // Coalesced async persistence survived restart without fsyncSync
    await guard.flush();
    const restartedGuard = new TunnelReplayGuard(replayPath, 2);
    expect(restartedGuard.isDuplicate("rpc\0cm_A\0bot_1\0req_1", baseNow + 2_000)).toBe(true);
    expect(restartedGuard.isDuplicate("rpc\0cm_A\0bot_1\0req_2", baseNow + 2_000)).toBe(true);

    // Advancing clock past expiration prunes expired entries so new claims succeed
    const afterExpiry = baseNow + E2EE_MAX_CLOCK_SKEW_MS + 20_000;
    expect((await runTunnel("req_after_expiry", afterExpiry)).status).toBe(200);

    // 2. Corrupt replay store fails closed with 503 E2EE_REPLAY_STORE_CORRUPT (NEVER wipes seen / fails open!)
    await guard.flush();
    fs.writeFileSync(replayPath, "{corrupt-replay");
    expect(await runTunnel("req_corrupt", afterExpiry + 1_000)).toMatchObject({
      status: 503,
      code: E2EE_REPLAY_STORE_CORRUPT_CODE,
    });
    // Symlink replay store also fails closed with E2EE_REPLAY_STORE_CORRUPT
    if (process.platform !== "win32") {
      const symReplay = path.join(dir, "sym-replay.json");
      const realReplay = path.join(dir, "real-replay.json");
      fs.writeFileSync(realReplay, JSON.stringify({ version: 1, entries: [] }));
      fs.symlinkSync(realReplay, symReplay);
      const symGuard = new TunnelReplayGuard(symReplay);
      expect(() => symGuard.isDuplicate("any")).toThrow(E2eeTrustStoreError);
    }
  });

  it("omits full piiSync on steady-state RPCs and retries once with full piiSync on 422 PII_SYNC_REQUIRED", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const piiA = new PiiStore(path.join(dirA, "pii"));
    const piiB = new PiiStore(path.join(dirB, "pii"));
    piiStores.push(piiA, piiB);

    await piiA.local("bot_1", {
      action: "add",
      name: "SteadySecret",
      description: "Blocks STEADY_SECRET",
      source: 'export default (text: string): boolean => text.includes("STEADY_SECRET");',
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const lcB = createDaemonLocalCloneRuntime({
      stateRootDir: dirB,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      piiProxy: piiB,
      broker,
      machineService: { getRuntime: () => ({ id: "claude-code", status: "healthy" as const }), listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }] },
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => dirB,
      daemonSessionFactory: makeIdleSessionFactory(),
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      getManager: () => null,
      log: createLogger({ header: "pii-steady-B" }),
    });

    const observedInners: Array<{ hasPiiSync: boolean; piiSyncRevision?: number }> = [];
    const reg = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
    const checked = broker.check(`Bearer ${reg.voucher}`);
    if (!checked.ok) throw new Error("expected valid voucher");

    const clientA = createRemoteTunnelClient({
      broker,
      selfMachineId: "cm_A",
      selfHostFingerprint: "a".repeat(64),
      e2eeKey: kA,
      peerKeyPinStore: new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json")),
      piiProxy: piiA,
      fetchUpstream: async (pathname, init) => {
        if (pathname === "/api/community/machines/cm_B") {
          return { ok: true, status: 200, json: async () => ({ e2eePubKey: kB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
        }
        const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: E2eeEnvelope };
        const inspectAad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: parsed.requestId, kind: "rpc" };
        const opened = openTunnelReq<LocalClonesInnerRequest>(kB, kA.pubKeyB64Url, inspectAad, parsed.envelope);
        observedInners.push({
          hasPiiSync: opened.payload.piiSync !== undefined,
          piiSyncRevision: opened.payload.piiSyncRevision,
        });
        const res = await lcB.handleTunnelReq({
          type: "machine:tunnel_req",
          requestId: parsed.requestId,
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_A",
          sourcePubKey: kA.pubKeyB64Url,
          envelope: parsed.envelope,
          mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: Date.now() },
        });
        return { ok: res.status === 200, status: res.status, json: async () => res } as any;
      },
    });

    try {
      // 1. First RPC sends full piiSync
      expect((await clientA.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(observedInners).toEqual([{ hasPiiSync: true, piiSyncRevision: undefined }]);

      // 2. Steady-state RPC omits full piiSync and sends only piiSyncRevision
      expect((await clientA.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(observedInners.at(-1)).toEqual({ hasPiiSync: false, piiSyncRevision: 1 });

      // 3. Machine B loses synced PII -> replies 422 PII_SYNC_REQUIRED -> Machine A retries ONCE with full piiSync!
      piiB.clearSyncedPipeline("bot_1");
      expect(piiB.hasSyncedPipeline("bot_1")).toBe(false);
      const countBefore = observedInners.length;
      expect((await clientA.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(observedInners.slice(countBefore)).toEqual([
        { hasPiiSync: false, piiSyncRevision: 1 },
        { hasPiiSync: true, piiSyncRevision: undefined },
      ]);
      expect(piiB.hasSyncedPipeline("bot_1")).toBe(true);

      // 4. Updating PII rules on Machine A bumps revision -> next RPC sends full piiSync automatically
      await piiA.local("bot_1", {
        action: "add",
        name: "Rev2Secret",
        description: "Blocks REV2_SECRET",
        source: 'export default (text: string): boolean => text.includes("REV2_SECRET");',
      });
      expect((await clientA.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(observedInners.at(-1)).toEqual({ hasPiiSync: true, piiSyncRevision: undefined });
      expect(await piiB.filter("bot_1", "REV2_SECRET")).toBe(true);
    } finally {
      await lcB.runtime.closeAll();
    }
  });

  it("prevents 409 silent key overwrite/retransmit on wake & RPC, enforces durable replay/stale protection across restarts, and fails closed when hasSyncedPipeline is omitted", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const machineService = {
      getRuntime: () => ({ id: "claude-code", status: "healthy" as const }),
      listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
    };

    const wakeSentFrames: Array<{ requestId: string }> = [];
    const lcB = createDaemonLocalCloneRuntime({
      stateRootDir: dirB,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      broker,
      machineService,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => dirB,
      daemonSessionFactory: makeIdleSessionFactory(),
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      sendMachineTunnelReq: async (frame) => {
        wakeSentFrames.push({ requestId: frame.requestId });
        return {
          type: "machine:tunnel_res",
          requestId: frame.requestId,
          status: 409,
          code: "E2EE_KEY_MISMATCH",
          error: "mismatch",
          targetPubKey: kEvil.pubKeyB64Url,
        };
      },
      getManager: () => null,
      log: createLogger({ header: "pin-409-B" }),
    });

    try {
      // Initial RPC pins Machine A on Machine B
      const aad1: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "r409_1", kind: "rpc" };
      const { envelope: env1 } = sealTunnelReq(kA, kB.pubKeyB64Url, aad1, { method: "GET", pathname: "/__alook/local/clones" });
      expect(
        (await lcB.handleTunnelReq({
          type: "machine:tunnel_req",
          requestId: "r409_1",
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_A",
          sourcePubKey: kA.pubKeyB64Url,
          envelope: env1,
          mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
        })).status,
      ).toBe(200);

      // Machine B wake receiving 409 + targetPubKey=kEvil makes ONLY 1 request and NEVER overwrites pin
      const cloneRec = await lcB.runtime.createClone("bot_1", "wake 409 test");
      lcB.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: cloneRec.handle }, { threadSeq: null, text: "hello" });
      await new Promise((r) => setTimeout(r, 80));
      expect(wakeSentFrames).toHaveLength(1);
      expect(lcB.peerKeyPinStore.get("bot_1", "cm_A")).toBe(kA.pubKeyB64Url);

      // Machine A outbound RPC receiving 409 makes ONLY 1 tunnel POST (no retry, no re-encrypt)
      let tunnelPosts = 0;
      let machineInfoFetches = 0;
      let tunnelMode: "409" | "ok" = "409";
      const reg = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
      const checked = broker.check(`Bearer ${reg.voucher}`);
      if (!checked.ok) throw new Error("expected valid voucher");
      const pinStorePathA = path.join(dirA, "local-clones", "peer-key-pins.json");
      const client1 = createRemoteTunnelClient({
        broker,
        selfMachineId: "cm_A",
        selfHostFingerprint: "a".repeat(64),
        e2eeKey: kA,
        peerKeyPinStore: new PeerKeyPinStore(pinStorePathA),
        fetchUpstream: async (pathname, init) => {
          if (pathname === "/api/community/machines/cm_B") {
            machineInfoFetches += 1;
            return { ok: true, status: 200, json: async () => ({ e2eePubKey: kB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
          }
          tunnelPosts += 1;
          if (tunnelMode === "409") {
            return {
              ok: false,
              status: 409,
              json: async () => ({ type: "machine:tunnel_res", requestId: "x", status: 409, code: "E2EE_KEY_MISMATCH", error: "mismatch" }),
            } as any;
          }
          const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: E2eeEnvelope };
          const res = await lcB.handleTunnelReq({
            type: "machine:tunnel_req",
            requestId: parsed.requestId,
            kind: "rpc",
            agentId: "bot_1",
            sourceMachineId: "cm_A",
            sourcePubKey: kA.pubKeyB64Url,
            envelope: parsed.envelope,
            mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
          });
          return { ok: res.status === 200, status: res.status, json: async () => res } as any;
        },
      });
      const mismatchOut = await client1.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(mismatchOut).toMatchObject({
        status: 409,
        body: { code: "E2EE_KEY_MISMATCH", error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR },
      });
      expect(tunnelPosts).toBe(1);
      expect(machineInfoFetches).toBe(1);

      // Pin Machine B on Machine A via successful RPC, then test pinned inbound wake replay + stale across restart
      tunnelMode = "ok";
      expect((await client1.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);

      const wakeResponses: any[] = [];
      const deliveredWakes: any[] = [];
      const listeners: Array<(cmd: any) => unknown> = [];
      const wireWsA = () => {
        listeners.length = 0;
        registerDaemonWsHandlers({
          opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_A" },
          channel: {
            onCommand: (cb: any) => { listeners.push(cb); },
            onWakeDesiredAdvance: () => {},
            onOpen: () => {},
            reportMachineTunnelRes: (f: any) => { wakeResponses.push(f); return true; },
          } as any,
          imConnectorManager: {} as any,
          workThreads: {} as any,
          localPiiStore: {} as any,
          inboxAckBeacons: new InboxAckBeaconStore(),
          selfMachineId: "cm_A",
          e2eeKey: kA,
          peerKeyPinStore: new PeerKeyPinStore(pinStorePathA),
          replayGuard: new TunnelReplayGuard(path.join(dirA, "local-clones", "tunnel-replay-cache.json")),
          selfSleepScheduler: null,
          botSync: { getBot: () => ({ name: "Elwira", discriminator: "8700" }), handleBotFrame: () => {} } as any,
          recovery: {
            deliverLocalMessage: async (_id: string, msg: any) => { deliveredWakes.push(msg); return true; },
            bumpServerWakeEpoch: () => {},
            bumpLocalMessageEpoch: () => {},
            clearInterruptedTurnBestEffort: () => {},
            restoreLocalWork: async () => {},
            resyncPendingDiagnostics: async () => {},
          } as any,
          stopSignal: new AbortController().signal,
          log: createLogger({ header: "ws-A" }),
          isStopping: () => false,
          getFollowWatchdog: () => null,
          invalidateAgentUnreadBoundary: () => {},
          refreshMachineQuotas: () => {},
        });
      };
      wireWsA();

      const validWakeAad: TunnelAadContext = { src: "cm_B", dst: "cm_A", agentId: "bot_1", requestId: "wake_replay_1", kind: "wake" };
      const { envelope: validWakeEnv } = sealTunnelReq(kB, kA.pubKeyB64Url, validWakeAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#2", channel: "/.local/cm_B", sender: "@Elwira#8700#1234", content: { text: "once only" }, time: new Date().toISOString() }],
        hasMore: false,
        ackBeaconId: "cm_B:r124",
      });
      const wakeFrame = {
        type: "machine:tunnel_req",
        requestId: "wake_replay_1",
        kind: "wake",
        agentId: "bot_1",
        sourceMachineId: "cm_B",
        sourcePubKey: kB.pubKeyB64Url,
        envelope: validWakeEnv,
      };
      for (const cb of listeners) cb(wakeFrame);
      await vi.waitFor(() => expect(wakeResponses).toHaveLength(1));
      expect(wakeResponses[0]).toMatchObject({ requestId: "wake_replay_1", status: 200 });
      expect(deliveredWakes).toHaveLength(1);

      // Restart Machine A WS handlers -> replaying same wakeFrame returns 409 E2EE_REPLAY_DETECTED
      wireWsA();
      for (const cb of listeners) cb(wakeFrame);
      await vi.waitFor(() => expect(wakeResponses).toHaveLength(2));
      expect(wakeResponses[1]).toMatchObject({ requestId: "wake_replay_1", status: 409, code: "E2EE_REPLAY_DETECTED" });
      expect(deliveredWakes).toHaveLength(1);

      // Stale wake -> 409 E2EE_STALE_ENVELOPE
      const staleWakeAad: TunnelAadContext = { src: "cm_B", dst: "cm_A", agentId: "bot_1", requestId: "wake_stale_1", kind: "wake" };
      const { envelope: staleWakeEnv } = sealTunnelReq(
        kB,
        kA.pubKeyB64Url,
        staleWakeAad,
        {
          channel: "/.local/cm_B",
          messages: [{ seq: "#3", channel: "/.local/cm_B", sender: "@Elwira#8700#1234", content: { text: "old" }, time: new Date().toISOString() }],
          hasMore: false,
          ackBeaconId: "cm_B:r125",
        },
        () => Date.now() - E2EE_MAX_CLOCK_SKEW_MS - 5_000,
      );
      for (const cb of listeners) {
        cb({
          type: "machine:tunnel_req",
          requestId: "wake_stale_1",
          kind: "wake",
          agentId: "bot_1",
          sourceMachineId: "cm_B",
          sourcePubKey: kB.pubKeyB64Url,
          envelope: staleWakeEnv,
        });
      }
      await vi.waitFor(() => expect(wakeResponses).toHaveLength(3));
      expect(wakeResponses[2]).toMatchObject({ requestId: "wake_stale_1", status: 409, code: "E2EE_STALE_ENVELOPE" });

      // Machine B RPC replay without inner.body.nonce survives restart
      const noNonceAad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "rpc_no_nonce_1", kind: "rpc" };
      const { envelope: noNonceEnv } = sealTunnelReq(kA, kB.pubKeyB64Url, noNonceAad, {
        method: "POST",
        pathname: "/__alook/local/clones/messages",
        body: { channel: "/.local/cm_B", content: { text: "no nonce payload" } },
      });
      const noNonceFrame = {
        type: "machine:tunnel_req" as const,
        requestId: "rpc_no_nonce_1",
        kind: "rpc" as const,
        agentId: "bot_1",
        sourceMachineId: "cm_A",
        sourcePubKey: kA.pubKeyB64Url,
        envelope: noNonceEnv,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      };
      expect((await lcB.handleTunnelReq(noNonceFrame)).status).toBe(200);
      expect(await lcB.handleTunnelReq(noNonceFrame)).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });

      const lcBRestarted = createDaemonLocalCloneRuntime({
        stateRootDir: dirB,
        selfMachineId: "cm_B",
        e2eeKey: kB,
        broker,
        machineService,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => dirB,
        daemonSessionFactory: async () => ({} as any),
        getBot: () => undefined,
        getEnrolledKey: () => undefined,
        deliverLocalMessage: async () => false,
        getManager: () => null,
        log: createLogger({ header: "pin-B-restarted" }),
      });
      try {
        expect(await lcBRestarted.handleTunnelReq(noNonceFrame)).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });
      } finally {
        await lcBRestarted.runtime.closeAll();
      }

      // assertRemotePiiSynced fails closed when piiProxy or hasSyncedPipeline is omitted or false
      const partialPii: PiiProxy = {
        filterWithResult: async (_id, text) => ({ text, triggeredFilters: [] }),
        local: async () => ({ revision: 0, plugins: [] }),
      };
      expect(() => assertRemotePiiSynced(undefined, "bot_1")).toThrow(/PII/);
      expect(() => assertRemotePiiSynced(partialPii, "bot_1")).toThrow(/PII/);
      expect(() => assertRemotePiiSynced({ ...partialPii, hasSyncedPipeline: () => false }, "bot_1")).toThrow(/PII/);
      expect(() => assertRemotePiiSynced({ ...partialPii, hasSyncedPipeline: () => true }, "bot_1")).not.toThrow();
    } finally {
      await lcB.runtime.closeAll();
    }
  });
});
