import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { E2eeEnvelopeSchema, type E2eeEnvelope } from "@alook/shared";
import { CredentialBroker } from "../credentials/index.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { createRemoteTunnelClient } from "../credentials/proxy-remote-tunnel.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { createLogger } from "../logger.js";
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
  E2EE_TRUST_STORE_MAX_BYTES,
  E2EE_UPGRADE_REQUIRED_CODE,
  E2EE_UPGRADE_REQUIRED_ERROR,
  E2eeTrustStoreError,
  PeerKeyPinStore,
  TunnelReplayGuard,
} from "./e2ee-trust.js";

const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const tmpDirs: string[] = [];

function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-e2ee-trust-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function rawPubToKey(b64: string): crypto.KeyObject {
  return crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(b64, "base64url")]),
    format: "der",
    type: "spki",
  });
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

const legacyAad = (ctx: TunnelAadContext, epk: string): Buffer =>
  Buffer.from(JSON.stringify([ctx.src, ctx.dst, ctx.agentId, ctx.requestId, ctx.kind, epk]), "utf8");

function sealLegacyV1Req(myKey: MachineE2eeKeyPair, peerPubKey: string, ctx: TunnelAadContext, payload: unknown): E2eeEnvelope {
  const epk = crypto.generateKeyPairSync("x25519");
  const epkB64 = (epk.publicKey.export({ type: "spki", format: "der" }) as Buffer).subarray(12).toString("base64url");
  const { reqKey } = deriveLegacyV1Keys(myKey.privKeyObj, epk.privateKey, peerPubKey, ctx.requestId, true);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", reqKey, iv, { authTagLength: 16 });
  cipher.setAAD(legacyAad(ctx, epkB64));
  const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return { epk: epkB64, iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ct: ct.toString("base64url") };
}

function legacyV1RoundtripRes(
  myKey: MachineE2eeKeyPair,
  sourcePubKey: string,
  ctx: TunnelAadContext,
  envelope: E2eeEnvelope,
  respond: (inner: unknown) => unknown,
): E2eeEnvelope {
  const { reqKey, resKey } = deriveLegacyV1Keys(myKey.privKeyObj, rawPubToKey(envelope.epk), sourcePubKey, ctx.requestId, false);
  const decipher = crypto.createDecipheriv("aes-256-gcm", reqKey, Buffer.from(envelope.iv, "base64url"), { authTagLength: 16 });
  decipher.setAAD(legacyAad(ctx, envelope.epk));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
  const inner = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ct, "base64url")), decipher.final()]).toString("utf8")) as unknown;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", resKey, iv, { authTagLength: 16 });
  cipher.setAAD(legacyAad(ctx, myKey.pubKeyB64Url));
  const ct = Buffer.concat([cipher.update(JSON.stringify(respond(inner)), "utf8"), cipher.final()]);
  return { epk: myKey.pubKeyB64Url, iv: iv.toString("base64url"), tag: cipher.getAuthTag().toString("base64url"), ct: ct.toString("base64url") };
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

const HEALTHY_RUNTIME = {
  getRuntime: () => ({ id: "claude-code", status: "healthy" as const }),
  listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
};

describe("E2EE v2 mixed-version compatibility, pinning, replay protection, and recovery", () => {
  it("keeps 6-element AAD with no outer issuedAt, enforces ±120s inner freshness, and returns 426 E2EE_UPGRADE_REQUIRED for mixed v1/v2 peers", async () => {
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const baseNow = 1_750_000_000_000;
    const aad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_fresh", kind: "rpc" };

    const { envelope, resKey } = sealTunnelReq(kA, kB.pubKeyB64Url, aad, { ok: 1 }, () => baseNow);
    expect(Object.keys(envelope).sort()).toEqual(["ct", "epk", "iv", "tag"]);
    expect(E2eeEnvelopeSchema.parse(envelope)).toEqual(envelope);
    expect(openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS - 1_000).payload).toEqual({ ok: 1 });
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS + 1)).toThrow(/expired|skew/);
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow - E2EE_MAX_CLOCK_SKEW_MS - 1)).toThrow(/expired|skew/);

    const resEnv = sealTunnelRes(resKey, kB.pubKeyB64Url, aad, { ok: 2 }, () => baseNow);
    expect(Object.keys(resEnv).sort()).toEqual(["ct", "epk", "iv", "tag"]);
    expect(openTunnelRes(resKey, aad, resEnv, () => baseNow)).toEqual({ ok: 2 });
    expect(() => openTunnelRes(resKey, aad, resEnv, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS + 1)).toThrow(/expired|skew/);

    // Old v1 -> New v2 returns 426 E2EE_UPGRADE_REQUIRED
    const v1Aad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_v1_in", kind: "rpc" };
    const v1Env = sealLegacyV1Req(kA, kB.pubKeyB64Url, v1Aad, { method: "GET", pathname: "/__alook/local/clones" });
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, v1Aad, v1Env)).toThrow(E2eeEnvelopeError);
    expect(
      await openAndSealTunnel({
        cmd: { type: "machine:tunnel_req", requestId: "req_v1_in", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: v1Env },
        selfMachineId: "cm_B",
        e2eeKey: kB,
        handle: async () => ({ ok: true }),
      }),
    ).toMatchObject({ status: 426, code: E2EE_UPGRADE_REQUIRED_CODE, error: E2EE_UPGRADE_REQUIRED_ERROR });

    // New v2 -> Old v1 returns 426 E2EE_UPGRADE_REQUIRED on RPC and logs upgrade required on wake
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
        const legacyResEnv = legacyV1RoundtripRes(kB, kA.pubKeyB64Url, ctx, parsed.envelope, (inner) => {
          expect(inner).toMatchObject({ __e2eeV: 2 });
          return { status: 400, body: { error: "invalid local clones request", code: "invalid_request" } };
        });
        return { ok: true, status: 200, json: async () => ({ type: "machine:tunnel_res", requestId: parsed.requestId, status: 200, envelope: legacyResEnv }) } as any;
      },
    });
    expect(await client.sendTunnelRpc("cm_B", checked.reg, { method: "GET", pathname: "/__alook/local/clones" })).toMatchObject({
      status: 426,
      body: { code: E2EE_UPGRADE_REQUIRED_CODE, error: E2EE_UPGRADE_REQUIRED_ERROR },
    });

    const dirWake = mkTmp();
    const warnLogs: string[] = [];
    const lcBMix = createDaemonLocalCloneRuntime({
      stateRootDir: dirWake,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      broker,
      machineService: HEALTHY_RUNTIME,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => dirWake,
      daemonSessionFactory: makeIdleSessionFactory(),
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      sendMachineTunnelReq: async (frame) => {
        const ctx: TunnelAadContext = { src: "cm_B", dst: "cm_A", agentId: frame.agentId, requestId: frame.requestId, kind: "wake" };
        return { type: "machine:tunnel_res", requestId: frame.requestId, status: 200, envelope: legacyV1RoundtripRes(kA, kB.pubKeyB64Url, ctx, frame.envelope, () => ({ delivered: false })) };
      },
      getManager: () => null,
      log: { ...createLogger({ header: "wake-mix" }), warn: (msg: string) => { warnLogs.push(msg); } },
    });
    try {
      const setupAad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "mix_setup", kind: "rpc" };
      const { envelope: setupEnv } = sealTunnelReq(kA, kB.pubKeyB64Url, setupAad, { method: "GET", pathname: "/__alook/local/clones" });
      await lcBMix.handleTunnelReq({
        type: "machine:tunnel_req", requestId: "mix_setup", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: setupEnv,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      });
      const cloneMix = await lcBMix.runtime.createClone("bot_1", "wake mix");
      lcBMix.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: cloneMix.handle }, { threadSeq: null, text: "hi old A" });
      await vi.waitFor(() => expect(warnLogs).toContain(E2EE_UPGRADE_REQUIRED_ERROR));
      expect(warnLogs).not.toContain(E2EE_KEY_MISMATCH_ACTIONABLE_ERROR);
    } finally {
      await lcBMix.runtime.closeAll();
    }
  });

  it("rejects unpinned inbound wake on Machine A with 403 E2EE_KEY_PIN_MISMATCH, never creates a pin, and enforces pinned replay/stale checks", async () => {
    const dirA = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json"));
    const replayGuardA = new TunnelReplayGuard();

    const wireWs = (stores?: { pinStore: PeerKeyPinStore; replayGuard: TunnelReplayGuard }) => {
      const responses: any[] = [];
      const delivered: any[] = [];
      const listeners: Array<(cmd: any) => unknown> = [];
      registerDaemonWsHandlers({
        opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_A" },
        channel: { onCommand: (cb: any) => { listeners.push(cb); }, onWakeDesiredAdvance: () => {}, onOpen: () => {}, reportMachineTunnelRes: (f: any) => { responses.push(f); return true; } } as any,
        imConnectorManager: {} as any, workThreads: {} as any, localPiiStore: {} as any,
        inboxAckBeacons: new InboxAckBeaconStore(), selfMachineId: "cm_A", e2eeKey: kA,
        ...(stores ? { peerKeyPinStore: stores.pinStore, replayGuard: stores.replayGuard } : {}),
        selfSleepScheduler: null,
        botSync: { getBot: () => ({ name: "Elwira", discriminator: "8700" }), handleBotFrame: () => {} } as any,
        recovery: { deliverLocalMessage: async (_id: string, msg: any) => { delivered.push(msg); return true; }, bumpServerWakeEpoch: () => {}, bumpLocalMessageEpoch: () => {}, clearInterruptedTurnBestEffort: () => {}, restoreLocalWork: async () => {}, resyncPendingDiagnostics: async () => {} } as any,
        stopSignal: new AbortController().signal, log: createLogger({ header: "ws-A" }), isStopping: () => false,
        getFollowWatchdog: () => null, invalidateAgentUnreadBoundary: () => {}, refreshMachineQuotas: () => {},
      });
      return { responses, delivered, emit: (frame: any) => { for (const cb of listeners) cb(frame); } };
    };

    const h = wireWs({ pinStore: pinStoreA, replayGuard: replayGuardA });
    const makeWake = (key: MachineE2eeKeyPair, src: string, requestId: string, nowFn: () => number = Date.now) => {
      const { envelope } = sealTunnelReq(key, kA.pubKeyB64Url, { src, dst: "cm_A", agentId: "bot_1", requestId, kind: "wake" }, {
        channel: `/.local/${src}`,
        messages: [{ seq: "#1", channel: `/.local/${src}`, sender: "@Elwira#8700#1234", content: { text: "ping" }, time: new Date().toISOString() }],
        hasMore: false, ackBeaconId: `${src}:r123`,
      }, nowFn);
      return { type: "machine:tunnel_req", requestId, kind: "wake", agentId: "bot_1", sourceMachineId: src, sourcePubKey: key.pubKeyB64Url, envelope };
    };

    // Unpinned wake rejected 403 and NEVER creates a pin
    h.emit(makeWake(kEvil, "cm_UNPINNED", "w_unpinned"));
    await vi.waitFor(() => expect(h.responses).toHaveLength(1));
    expect(h.responses[0]).toMatchObject({ status: 403, code: E2EE_KEY_PIN_MISMATCH_CODE, error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR });
    expect(h.delivered).toHaveLength(0);
    expect(pinStoreA.get("bot_1", "cm_UNPINNED")).toBeUndefined();

    // Missing trust stores fails closed 503 (no silent ephemeral fallback)
    const noStore = wireWs();
    noStore.emit(makeWake(kEvil, "cm_B", "w_nostore"));
    await vi.waitFor(() => expect(noStore.responses).toHaveLength(1));
    expect(noStore.responses[0]).toMatchObject({ status: 503, code: "clones_unavailable" });

    // Once pinned, valid wake succeeds once, replay returns 409 E2EE_REPLAY_DETECTED, stale returns 409 E2EE_STALE_ENVELOPE
    pinStoreA.pin("bot_1", "cm_B", kB.pubKeyB64Url);
    const validFrame = makeWake(kB, "cm_B", "w_ok");
    h.emit(validFrame);
    await vi.waitFor(() => expect(h.responses).toHaveLength(2));
    expect(h.responses[1]).toMatchObject({ status: 200 });
    expect(h.delivered).toHaveLength(1);

    h.emit(validFrame);
    await vi.waitFor(() => expect(h.responses).toHaveLength(3));
    expect(h.responses[2]).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });

    h.emit(makeWake(kB, "cm_B", "w_stale", () => Date.now() - E2EE_MAX_CLOCK_SKEW_MS - 5_000));
    await vi.waitFor(() => expect(h.responses).toHaveLength(4));
    expect(h.responses[3]).toMatchObject({ status: 409, code: "E2EE_STALE_ENVELOPE" });
  });

  it("enforces single-source PeerKeyPinStore, 409 no-retransmit, corrupt/symlink/oversize fail-closed, and allowRemoteMachines teardown recovery", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kB2 = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });

    // Same-ms equal-size edit detection + corrupt/oversize/symlink fail-closed 503 E2EE_PIN_STORE_CORRUPT
    const unitPinPath = path.join(dirA, "unit-pins.json");
    const unitPins = new PeerKeyPinStore(unitPinPath);
    unitPins.pin("bot_1", "cm_B", kB.pubKeyB64Url, 1_700_000_000_000);
    const st = fs.statSync(unitPinPath);
    fs.writeFileSync(unitPinPath, fs.readFileSync(unitPinPath, "utf8").replace(kB.pubKeyB64Url, kB2.pubKeyB64Url));
    fs.utimesSync(unitPinPath, st.atime, st.mtime);
    expect(unitPins.get("bot_1", "cm_B")).toBe(kB2.pubKeyB64Url);

    fs.writeFileSync(unitPinPath, "{corrupt");
    expect(() => unitPins.get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    fs.writeFileSync(unitPinPath, " ".repeat(E2EE_TRUST_STORE_MAX_BYTES + 16));
    expect(() => unitPins.get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    if (process.platform !== "win32") {
      const target = path.join(dirA, "real.json");
      const sym = path.join(dirA, "sym.json");
      fs.writeFileSync(target, JSON.stringify({ version: 1, pins: {} }));
      fs.symlinkSync(target, sym);
      expect(() => new PeerKeyPinStore(sym).get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    }

    // Dual-node A <-> B pinning, 409 single-attempt no-override, and teardownRemoteAgent recovery
    const wakeSent: string[] = [];
    const lcA = createDaemonLocalCloneRuntime({
      stateRootDir: dirA, selfMachineId: "cm_A", e2eeKey: kA, broker, machineService: HEALTHY_RUNTIME,
      capabilities: ["read", "send"], agentCliPath: undefined, workdirFor: () => dirA,
      daemonSessionFactory: makeIdleSessionFactory(),
      getBot: (id) => id === "bot_1" ? { name: "Elwira", discriminator: "8700", runtime: "claude-code", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0 } : undefined,
      getEnrolledKey: () => "crk_1", deliverLocalMessage: async () => true, getManager: () => null,
      log: createLogger({ header: "rec-A" }),
    });
    let activeKeyB = kB;
    const makeLcB = (key: MachineE2eeKeyPair) =>
      createDaemonLocalCloneRuntime({
        stateRootDir: dirB, selfMachineId: "cm_B", e2eeKey: key, broker, machineService: HEALTHY_RUNTIME,
        capabilities: ["read", "send"], agentCliPath: undefined, workdirFor: () => dirB,
        daemonSessionFactory: makeIdleSessionFactory(),
        getBot: () => undefined, getEnrolledKey: () => undefined, deliverLocalMessage: async () => false,
        sendMachineTunnelReq: async (frame) => {
          wakeSent.push(frame.requestId);
          return { type: "machine:tunnel_res", requestId: frame.requestId, status: 409, code: "E2EE_KEY_MISMATCH", error: "mismatch", targetPubKey: kEvil.pubKeyB64Url };
        },
        getManager: () => null, log: createLogger({ header: "rec-B" }),
      });
    let lcB = makeLcB(kB);

    const reg1 = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
    const reg2 = broker.mint("bot_2", "l2", ["read", "send"], "crk_2");
    const c1 = broker.check(`Bearer ${reg1.voucher}`);
    const c2 = broker.check(`Bearer ${reg2.voucher}`);
    if (!c1.ok || !c2.ok) throw new Error("expected valid vouchers");

    let tunnelPosts = 0;
    let force409 = true;
    const clientA = createRemoteTunnelClient({
      broker, selfMachineId: "cm_A", selfHostFingerprint: "a".repeat(64), e2eeKey: kA, peerKeyPinStore: lcA.peerKeyPinStore,
      fetchUpstream: async (pathname, init) => {
        if (pathname === "/api/community/machines/cm_B") {
          return { ok: true, status: 200, json: async () => ({ e2eePubKey: activeKeyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
        }
        tunnelPosts += 1;
        if (force409) {
          return { ok: false, status: 409, json: async () => ({ type: "machine:tunnel_res", requestId: "x", status: 409, code: "E2EE_KEY_MISMATCH", error: "mismatch" }) } as any;
        }
        const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: E2eeEnvelope };
        const agentId = String(init.headers?.["x-agent-id"] ?? "bot_1");
        const res = await lcB.handleTunnelReq({
          type: "machine:tunnel_req", requestId: parsed.requestId, kind: "rpc", agentId, sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: parsed.envelope,
          mainBot: { botId: agentId, handle: "Elwira#8700", name: "Elwira", authorizedAt: Date.now() },
        });
        return { ok: res.status === 200, status: res.status, json: async () => res } as any;
      },
    });

    try {
      // 409 E2EE_KEY_MISMATCH makes ONLY 1 tunnel POST (no silent retry/re-encrypt)
      expect(await clientA.sendTunnelRpc("cm_B", c1.reg, { method: "GET", pathname: "/__alook/local/clones" })).toMatchObject({
        status: 409, body: { code: "E2EE_KEY_MISMATCH", error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR },
      });
      expect(tunnelPosts).toBe(1);

      // Local clone on Machine A survives allowRemoteMachines OFF teardown
      const localCloneA = await lcA.runtime.createClone("bot_1", "local task on A");

      // Normal RPC pins both A and B; .remote.json has NO sourcePubKey; bot_2 uses independent peerCache entry
      force409 = false;
      expect((await clientA.sendTunnelRpc("cm_B", c1.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect((await clientA.sendTunnelRpc("cm_B", c2.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(path.join(dirB, "local-clones", "bot_1.remote.json"), "utf8"))).not.toHaveProperty("sourcePubKey");

      // Machine B wake getting 409 + targetPubKey=kEvil makes ONLY 1 wake and NEVER overwrites pin
      const remoteCloneB = await lcB.runtime.createClone("bot_1", "wake test");
      lcB.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: remoteCloneB.handle }, { threadSeq: null, text: "hi" });
      await new Promise((r) => setTimeout(r, 80));
      expect(wakeSent).toHaveLength(1);
      expect(lcB.peerKeyPinStore.get("bot_1", "cm_A")).toBe(kA.pubKeyB64Url);

      // Corrupt pin store on Machine B or Machine A returns distinct 503 E2EE_PIN_STORE_CORRUPT
      const bPinPath = path.join(dirB, "local-clones", "peer-key-pins.json");
      const savedB = fs.readFileSync(bPinPath, "utf8");
      fs.writeFileSync(bPinPath, "corrupt!");
      expect(await clientA.sendTunnelRpc("cm_B", c1.reg, { method: "GET", pathname: "/__alook/local/clones" })).toMatchObject({
        status: 503, body: { code: E2EE_PIN_STORE_CORRUPT_CODE },
      });
      fs.writeFileSync(bPinPath, savedB);

      // Machine B reinstall (kB -> kB2) fails closed until allowRemoteMachines OFF->ON teardown resets both A and B
      await lcB.runtime.closeAll();
      fs.rmSync(dirB, { recursive: true, force: true });
      fs.mkdirSync(dirB, { recursive: true });
      activeKeyB = kB2;
      lcB = makeLcB(kB2);

      expect(await clientA.sendTunnelRpc("cm_B", c1.reg, { method: "GET", pathname: "/__alook/local/clones" })).toMatchObject({
        status: 409, body: { code: "E2EE_KEY_MISMATCH", error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR },
      });

      expect(await lcA.teardownRemoteAgent("bot_1")).toBe(true);
      expect(await lcB.teardownRemoteAgent("bot_1")).toBe(true);
      expect(lcA.runtime.listActiveClones("bot_1").map((c) => c.handle)).toEqual([localCloneA.handle]);

      expect((await clientA.sendTunnelRpc("cm_B", c1.reg, { method: "GET", pathname: "/__alook/local/clones" })).status).toBe(200);
      expect(lcA.peerKeyPinStore.get("bot_1", "cm_B")).toBe(kB2.pubKeyB64Url);

      // Spoofed sourceMachineId rejected 403 via PeerKeyPinStore single source of truth
      const evilAad: TunnelAadContext = { src: "cm_EVIL", dst: "cm_B", agentId: "bot_1", requestId: "evil_1", kind: "rpc" };
      const { envelope: evilEnv } = sealTunnelReq(kEvil, kB2.pubKeyB64Url, evilAad, { method: "GET", pathname: "/__alook/local/clones" });
      expect(
        await lcB.handleTunnelReq({
          type: "machine:tunnel_req", requestId: "evil_1", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_EVIL", sourcePubKey: kEvil.pubKeyB64Url, envelope: evilEnv,
          mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: Date.now() },
        }),
      ).toMatchObject({ status: 403, code: E2EE_KEY_PIN_MISMATCH_CODE });
    } finally {
      await lcA.runtime.closeAll();
      await lcB.runtime.closeAll();
    }
  });

  it("blocks in-memory replays without FIFO-evicting unexpired entries and prunes expired entries before capacity check", async () => {
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const baseNow = 1_750_000_000_000;
    const guard = new TunnelReplayGuard(2);
    const run = (requestId: string, nowMs: number) => {
      const { envelope } = sealTunnelReq(kA, kB.pubKeyB64Url, { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId, kind: "rpc" }, { ok: requestId }, () => nowMs);
      return openAndSealTunnel({
        cmd: { type: "machine:tunnel_req", requestId, kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope },
        selfMachineId: "cm_B", e2eeKey: kB, replayGuard: guard, now: () => nowMs, handle: async (p) => p,
      });
    };

    expect((await run("req_1", baseNow)).status).toBe(200);
    expect((await run("req_2", baseNow + 1_000)).status).toBe(200);
    expect(await run("req_3", baseNow + 2_000)).toMatchObject({ status: 429, code: E2EE_REPLAY_CAPACITY_EXCEEDED_CODE });
    expect(await run("req_1", baseNow + 2_000)).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });
    expect((await run("req_after_expiry", baseNow + E2EE_MAX_CLOCK_SKEW_MS + 20_000)).status).toBe(200);
  });
});
