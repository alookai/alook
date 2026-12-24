import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { E2eeEnvelopeSchema, type E2eeEnvelope } from "@alook/shared";
import { CredentialBroker } from "../credentials/index.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import {
  createLazyComputerDriverController,
  handleRemoteComputerTunnelReq,
} from "../credentials/proxy-local-computer.js";
import { createRemoteTunnelClient } from "../credentials/proxy-remote-tunnel.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { createLogger } from "../logger.js";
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
    const v1Env = sealLegacyV1Req(kA, kB.pubKeyB64Url, v1Aad, { kind: "computer", payload: { op: "hostInfo" } });
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, v1Aad, v1Env)).toThrow(E2eeEnvelopeError);
    expect(
      await openAndSealTunnel({
        cmd: { type: "machine:tunnel_req", requestId: "req_v1_in", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: v1Env },
        selfMachineId: "cm_B",
        e2eeKey: kB,
        handle: async () => ({ ok: true }),
      }),
    ).toMatchObject({ status: 426, code: E2EE_UPGRADE_REQUIRED_CODE, error: E2EE_UPGRADE_REQUIRED_ERROR });

    // New v2 -> Old v1 returns 426 E2EE_UPGRADE_REQUIRED on RPC
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const reg = broker.mint("bot_1", "l1", ["chat:read", "computer:exec"], "crk_1");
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
          return { status: 400, body: { error: "invalid request", code: "invalid_request" } };
        });
        return { ok: true, status: 200, json: async () => ({ type: "machine:tunnel_res", requestId: parsed.requestId, status: 200, envelope: legacyResEnv }) } as any;
      },
    });
    expect(await client.sendTunnelRpc("cm_B", checked.reg, { kind: "computer", payload: { op: "hostInfo" } })).toMatchObject({
      status: 426,
      body: { code: E2EE_UPGRADE_REQUIRED_CODE, error: E2EE_UPGRADE_REQUIRED_ERROR },
    });
  });

  it("wires registerDaemonWsHandlers to execute remote computer RPCs without localClones and clear pins on teardown_remote", async () => {
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const pinStoreB = new PeerKeyPinStore(path.join(dirB, "local-clones", "peer-key-pins.json"));
    const replayGuardB = new TunnelReplayGuard();

    const wireWs = (stores?: { pinStore: PeerKeyPinStore; replayGuard: TunnelReplayGuard }) => {
      const responses: any[] = [];
      const listeners: Array<(cmd: any) => unknown> = [];
      const allowedRemoteBots = new Set(["bot_1"]);
      registerDaemonWsHandlers({
        opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_B" },
        channel: { onCommand: (cb: any) => { listeners.push(cb); }, onWakeDesiredAdvance: () => {}, onOpen: () => {}, reportMachineTunnelRes: (f: any) => { responses.push(f); return true; } } as any,
        imConnectorManager: {} as any, localPiiStore: { hasEnabledFilters: () => false } as any,
        inboxAckBeacons: new InboxAckBeaconStore(), selfMachineId: "cm_B", e2eeKey: kB,
        ...(stores ? { peerKeyPinStore: stores.pinStore, replayGuard: stores.replayGuard } : {}),
        selfSleepScheduler: null,
        botSync: {
          hasBot: () => false,
          getBot: () => undefined,
          isAllowedRemoteBot: async (id: string) => allowedRemoteBots.has(id),
          revokeRemoteBot: (id: string) => { allowedRemoteBots.delete(id); },
          handleBotFrame: () => {},
        } as never,
        recovery: { deliverLocalMessage: async () => false, bumpServerWakeEpoch: () => {}, bumpLocalMessageEpoch: () => {}, clearInterruptedTurnBestEffort: () => {}, restoreLocalWork: async () => {}, resyncPendingDiagnostics: async () => {} } as any,
        stopSignal: new AbortController().signal, log: createLogger({ header: "ws-B" }), isStopping: () => false,
        getFollowWatchdog: () => null, invalidateAgentUnreadBoundary: () => {}, refreshMachineQuotas: () => {},
      });
      return { responses, emit: (frame: any) => { for (const cb of listeners) cb(frame); } };
    };

    const h = wireWs({ pinStore: pinStoreB, replayGuard: replayGuardB });
    const makeRpc = (key: MachineE2eeKeyPair, src: string, requestId: string, nowFn: () => number = Date.now) => {
      const { envelope, resKey } = sealTunnelReq(key, kB.pubKeyB64Url, { src, dst: "cm_B", agentId: "bot_1", requestId, kind: "rpc" }, {
        kind: "computer",
        payload: { op: "hostInfo" },
      }, nowFn);
      return {
        resKey,
        frame: { type: "machine:tunnel_req", requestId, kind: "rpc", agentId: "bot_1", sourceMachineId: src, sourcePubKey: key.pubKeyB64Url, envelope },
      };
    };

    // Missing trust stores fails closed 503 (no silent ephemeral fallback)
    const noStore = wireWs();
    noStore.emit(makeRpc(kA, "cm_A", "r_nostore").frame);
    await vi.waitFor(() => expect(noStore.responses).toHaveLength(1));
    expect(noStore.responses[0]).toMatchObject({ status: 503, code: "tunnel_unavailable" });

    // Valid RPC succeeds on a bot-less lightweight daemon, pins kA, blocks replay (409), blocks spoofed peer (403)
    const okReq = makeRpc(kA, "cm_A", "r_ok");
    h.emit(okReq.frame);
    await vi.waitFor(() => expect(h.responses).toHaveLength(1));
    expect(h.responses[0]).toMatchObject({ status: 200 });
    expect(pinStoreB.get("bot_1", "cm_A")).toBe(kA.pubKeyB64Url);

    h.emit(okReq.frame);
    await vi.waitFor(() => expect(h.responses).toHaveLength(2));
    expect(h.responses[1]).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });

    h.emit(makeRpc(kEvil, "cm_A", "r_evil").frame);
    await vi.waitFor(() => expect(h.responses).toHaveLength(3));
    expect(h.responses[2]).toMatchObject({ status: 403, code: E2EE_KEY_PIN_MISMATCH_CODE });

    // Retired wake frames are rejected 400
    h.emit({ ...okReq.frame, requestId: "w_retired", kind: "wake" });
    await vi.waitFor(() => expect(h.responses).toHaveLength(4));
    expect(h.responses[3]).toMatchObject({ status: 400, code: "INVALID_TUNNEL" });

    // local_clones:teardown_remote revokes BOTH pinned keys AND remote authorization (preventing TOFU re-hijack!)
    h.emit({ type: "local_clones:teardown_remote", agentId: "bot_1", issuedAt: Date.now() });
    expect(pinStoreB.get("bot_1", "cm_A")).toBeUndefined();

    h.emit(makeRpc(kEvil, "cm_A", "r_post_teardown").frame);
    await vi.waitFor(() => expect(h.responses).toHaveLength(5));
    expect(h.responses[4]).toMatchObject({ status: 403, code: "REMOTE_BOT_FORBIDDEN" });
    expect(pinStoreB.get("bot_1", "cm_A")).toBeUndefined();
  });

  it("enforces single-source PeerKeyPinStore, 409 no-retransmit, corrupt/symlink/oversize fail-closed, and pin reset recovery", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kB2 = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });

    // Persist/reload + corrupt/oversize/symlink fail-closed 503 E2EE_PIN_STORE_CORRUPT
    const unitPinPath = path.join(dirA, "unit-pins.json");
    const unitPins = new PeerKeyPinStore(unitPinPath);
    unitPins.pin("bot_1", "cm_B", kB.pubKeyB64Url, false, 1_700_000_000_000);
    expect(new PeerKeyPinStore(unitPinPath).get("bot_1", "cm_B")).toBe(kB.pubKeyB64Url);

    fs.writeFileSync(unitPinPath, "{corrupt");
    expect(() => new PeerKeyPinStore(unitPinPath).get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    fs.writeFileSync(unitPinPath, " ".repeat(E2EE_TRUST_STORE_MAX_BYTES + 16));
    expect(() => new PeerKeyPinStore(unitPinPath).get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    if (process.platform !== "win32") {
      const target = path.join(dirA, "real.json");
      const sym = path.join(dirA, "sym.json");
      fs.writeFileSync(target, JSON.stringify({ version: 1, pins: {} }));
      fs.symlinkSync(target, sym);
      expect(() => new PeerKeyPinStore(sym).get("bot_1", "cm_B")).toThrow(E2eeTrustStoreError);
    }

    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "pins.json"));
    const bPinPath = path.join(dirB, "pins.json");
    let pinStoreB = new PeerKeyPinStore(bPinPath);
    const replayGuardB = new TunnelReplayGuard();
    const controllerB = createLazyComputerDriverController();
    let activeKeyB = kB;

    const reg1 = broker.mint("bot_1", "l1", ["chat:read", "computer:exec"], "crk_1");
    const reg2 = broker.mint("bot_2", "l2", ["chat:read", "computer:exec"], "crk_2");
    const c1 = broker.check(`Bearer ${reg1.voucher}`);
    const c2 = broker.check(`Bearer ${reg2.voucher}`);
    if (!c1.ok || !c2.ok) throw new Error("expected valid vouchers");

    let tunnelPosts = 0;
    let force409 = true;
    const clientA = createRemoteTunnelClient({
      broker, selfMachineId: "cm_A", selfHostFingerprint: "a".repeat(64), e2eeKey: kA, peerKeyPinStore: pinStoreA,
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
        const res = await handleRemoteComputerTunnelReq(
          { type: "machine:tunnel_req", requestId: parsed.requestId, kind: "rpc", agentId, sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: parsed.envelope },
          { selfMachineId: "cm_B", e2eeKey: activeKeyB, peerKeyPinStore: pinStoreB, replayGuard: replayGuardB, computerController: controllerB, hasLocalBot: () => false, isAllowedRemoteBot: (id) => id === "bot_1" || id === "bot_2" },
        );
        return { ok: res.status === 200, status: res.status, json: async () => res } as any;
      },
    });

    // 409 E2EE_KEY_MISMATCH makes ONLY 1 tunnel POST (no silent retry/re-encrypt)
    expect(await clientA.sendTunnelRpc("cm_B", c1.reg, { kind: "computer", payload: { op: "hostInfo" } })).toMatchObject({
      status: 409, body: { code: "E2EE_KEY_MISMATCH", error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR },
    });
    expect(tunnelPosts).toBe(1);

    // Normal RPC pins both A and B; bot_2 uses independent peerCache entry
    force409 = false;
    expect((await clientA.sendTunnelRpc("cm_B", c1.reg, { kind: "computer", payload: { op: "hostInfo" } })).status).toBe(200);
    expect((await clientA.sendTunnelRpc("cm_B", c2.reg, { kind: "computer", payload: { op: "hostInfo" } })).status).toBe(200);

    // Corrupt pin store on Machine B returns distinct 503 E2EE_PIN_STORE_CORRUPT
    const savedB = fs.readFileSync(bPinPath, "utf8");
    fs.writeFileSync(bPinPath, "corrupt!");
    pinStoreB = new PeerKeyPinStore(bPinPath);
    expect(await clientA.sendTunnelRpc("cm_B", c1.reg, { kind: "computer", payload: { op: "hostInfo" } })).toMatchObject({
      status: 503, body: { code: E2EE_PIN_STORE_CORRUPT_CODE },
    });
    fs.writeFileSync(bPinPath, savedB);
    pinStoreB = new PeerKeyPinStore(bPinPath);

    // Machine B reinstall (kB -> kB2) fails closed until pins are cleared on A & B
    fs.rmSync(bPinPath, { force: true });
    activeKeyB = kB2;
    pinStoreB = new PeerKeyPinStore(bPinPath);
    expect(await clientA.sendTunnelRpc("cm_B", c1.reg, { kind: "computer", payload: { op: "hostInfo" } })).toMatchObject({
      status: 409, body: { code: "E2EE_KEY_MISMATCH", error: E2EE_KEY_MISMATCH_ACTIONABLE_ERROR },
    });
    pinStoreA.clear("bot_1");
    pinStoreB.clear("bot_1");
    expect((await clientA.sendTunnelRpc("cm_B", c1.reg, { kind: "computer", payload: { op: "hostInfo" } })).status).toBe(200);
    expect(pinStoreA.get("bot_1", "cm_B")).toBe(kB2.pubKeyB64Url);

    // Spoofed sourceMachineId rejected 403 via PeerKeyPinStore single source of truth
    const evilAad: TunnelAadContext = { src: "cm_EVIL", dst: "cm_B", agentId: "bot_1", requestId: "evil_1", kind: "rpc" };
    const { envelope: evilEnv } = sealTunnelReq(kEvil, kB2.pubKeyB64Url, evilAad, { kind: "computer", payload: { op: "hostInfo" } });
    expect(
      await handleRemoteComputerTunnelReq(
        { type: "machine:tunnel_req", requestId: "evil_1", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_EVIL", sourcePubKey: kEvil.pubKeyB64Url, envelope: evilEnv },
        { selfMachineId: "cm_B", e2eeKey: kB2, peerKeyPinStore: pinStoreB, replayGuard: replayGuardB, computerController: controllerB, hasLocalBot: () => false, isAllowedRemoteBot: (id) => id === "bot_1" },
      ),
    ).toMatchObject({ status: 403, code: E2EE_KEY_PIN_MISMATCH_CODE });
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
