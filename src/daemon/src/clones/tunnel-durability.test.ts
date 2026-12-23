import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { E2eeEnvelopeSchema, type E2eeEnvelope } from "@alook/shared";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { createRemoteTunnelClient } from "../credentials/proxy-remote-tunnel.js";
import { createDaemonBotSync } from "../daemon/daemon-bot-sync.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { createLogger } from "../logger.js";
import type { PiiProxy } from "../pii/proxy.js";
import type { MachineTunnelReqFrame, MachineTunnelResFrame } from "../server/contract.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { loadOrCreateMachineE2eeKey, sealTunnelReq, type TunnelAadContext } from "./e2ee.js";
import {
  E2EE_KEY_PIN_MISMATCH_CODE,
  E2EE_PIN_STORE_CORRUPT_CODE,
  E2EE_UPGRADE_REQUIRED_CODE,
  PeerKeyPinStore,
  TunnelReplayGuard,
} from "./e2ee-trust.js";
import {
  TunnelDurabilityStoreError,
  TunnelIdempotencyStore,
  TunnelOutbox,
  classifyTunnelFailure,
  tunnelIdempotencyKey,
} from "./tunnel-durability.js";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-tunnel-dur-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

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

describe("Cross-machine E2EE tunnel durability primitives", () => {
  it("classifies retryable vs terminal errors accurately, including 503 E2EE_PIN_STORE_CORRUPT and purge scopes", () => {
    for (const [status, code] of [
      [null, undefined],
      [undefined, undefined],
      [0, undefined],
      [429, "E2EE_REPLAY_CAPACITY_EXCEEDED"],
      [502, "invalid_upstream_response"],
      [503, "MACHINE_OFFLINE"],
      [503, "RPC_UNAVAILABLE"],
      [503, "TOO_MANY_CONCURRENT_REQUESTS"],
      [503, "clones_unavailable"],
      [504, "RPC_TIMEOUT"],
      [504, "TUNNEL_TIMEOUT"],
    ] as const) {
      expect(classifyTunnelFailure(status, code)).toEqual({ retryable: true });
    }

    for (const [status, code] of [
      [400, "SAME_HOST_FORBIDDEN"],
      [400, "SELF_MACHINE_FORBIDDEN"],
      [403, E2EE_KEY_PIN_MISMATCH_CODE],
      [403, "clone_read_only"],
      [404, "thread_not_found"],
      [409, "E2EE_KEY_MISMATCH"],
      [409, "E2EE_STALE_ENVELOPE"],
      [409, "UPGRADE_REQUIRED"],
      [409, "channel_not_aligned"],
      [413, "message_too_large"],
      [422, "PII_BLOCKED"],
      [426, E2EE_UPGRADE_REQUIRED_CODE],
      [500, "internal_error"],
      [503, E2EE_PIN_STORE_CORRUPT_CODE],
    ] as const) {
      expect(classifyTunnelFailure(status, code).retryable).toBe(false);
    }

    expect(classifyTunnelFailure(403, "REMOTE_MACHINES_DISABLED")).toEqual({ retryable: false, purgeAgent: true });
    expect(classifyTunnelFailure(403, "BOT_INACTIVE")).toEqual({ retryable: false, purgeAgent: true });
    expect(classifyTunnelFailure(404, "BOT_NOT_FOUND")).toEqual({ retryable: false, purgeAgent: true });
    expect(classifyTunnelFailure(404, "MACHINE_NOT_FOUND")).toEqual({ retryable: false, purgeTarget: true });
  });

  it("persists TunnelOutbox with 0600 permissions, preserves per-(agent,target) FIFO, enforces bounds/TTL, and defends against symlinks & corrupt JSON", async () => {
    const dir = mkTmp();
    const outboxPath = path.join(dir, "tunnel-outbox.json");
    let now = 1_750_000_000_000;
    const deadLetters: string[] = [];
    const warns: string[] = [];

    const outbox = new TunnelOutbox(outboxPath, {
      maxEntries: 3,
      maxPerAgent: 2,
      maxBytes: 2048,
      ttlMs: 10_000,
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      jitterRatio: 0,
      now: () => now,
      onWarn: (m) => warns.push(m),
      onDeadLetter: (e, reason) => deadLetters.push(`${e.requestId}:${reason}`),
    });

    outbox.enqueue({ requestId: "r1", kind: "rpc", agentId: "bot_1", targetMachineId: "cm_B", payload: { n: 1 }, initialDelayMs: 0 });
    outbox.enqueue({ requestId: "r1", kind: "rpc", agentId: "bot_1", targetMachineId: "cm_B", payload: { n: 1 }, initialDelayMs: 0 });
    outbox.enqueue({ requestId: "r2", kind: "rpc", agentId: "bot_1", targetMachineId: "cm_B", payload: { n: 2 }, initialDelayMs: 0 });
    expect(outbox.size()).toBe(2);
    if (process.platform !== "win32") {
      expect(fs.statSync(outboxPath).mode & 0o777).toBe(0o600);
    }

    // Per-agent cap enforced fail-closed
    expect(() =>
      outbox.enqueue({ requestId: "r3", kind: "rpc", agentId: "bot_1", targetMachineId: "cm_B", payload: { n: 3 } }),
    ).toThrow(TunnelDurabilityStoreError);

    // Different agent uses independent lane
    outbox.enqueue({ requestId: "rB1", kind: "rpc", agentId: "bot_2", targetMachineId: "cm_C", payload: { n: 9 }, initialDelayMs: 0 });
    expect(outbox.size()).toBe(3);

    // Reload from disk preserves all entries
    outbox.close();
    const reloaded = new TunnelOutbox(outboxPath, {
      backoffBaseMs: 100,
      backoffMaxMs: 400,
      jitterRatio: 0,
      ttlMs: 10_000,
      now: () => now,
      onDeadLetter: (e, reason) => deadLetters.push(`${e.requestId}:${reason}`),
    });
    const order: string[] = [];
    let failR1 = true;
    reloaded.setHandler("rpc", async (entry) => {
      order.push(entry.requestId);
      if (entry.requestId === "r1" && failR1) {
        failR1 = false;
        return { outcome: "retryable", status: 503, code: "MACHINE_OFFLINE" };
      }
      return { outcome: "delivered" };
    });

    // Lane (bot_1, cm_B) stops at r1 on retryable failure, while lane (bot_2, cm_C) drains rB1
    await reloaded.drain();
    expect(order).toEqual(["r1", "rB1"]);
    expect(reloaded.list("bot_1").map((e) => e.requestId)).toEqual(["r1", "r2"]);
    expect(reloaded.list("bot_2")).toEqual([]);

    // Regression (BUG #1): a newly enqueued ready entry in the SAME lane (initialDelayMs: 0) MUST NOT overtake backed-off r1!
    reloaded.enqueue({ requestId: "r_late", kind: "rpc", agentId: "bot_1", targetMachineId: "cm_B", payload: { n: 3 }, initialDelayMs: 0 });
    await reloaded.drain();
    expect(order).toEqual(["r1", "rB1"]);

    // Once r1's backoff elapses, the lane drains r1 -> r2 -> r_late in strict FIFO order
    now += 250;
    await reloaded.drain();
    expect(order).toEqual(["r1", "rB1", "r1", "r2", "r_late"]);
    expect(reloaded.size()).toBe(0);

    // TTL expiration emits dead-letter and drops
    reloaded.enqueue({ requestId: "r_exp", kind: "rpc", agentId: "bot_1", targetMachineId: "cm_B", payload: { n: 4 } });
    now += 20_000;
    await reloaded.drain();
    expect(reloaded.size()).toBe(0);
    expect(deadLetters).toEqual(["r_exp:outbox TTL expired"]);
    reloaded.close();

    // Corrupt JSON fails safely without crashing startup
    fs.writeFileSync(outboxPath, "{corrupt json");
    const corruptWarnings: string[] = [];
    const recovered = new TunnelOutbox(outboxPath, { onWarn: (m) => corruptWarnings.push(m) });
    expect(recovered.size()).toBe(0);
    expect(corruptWarnings.length).toBeGreaterThanOrEqual(1);
    recovered.close();

    // Symlink defense on BOTH read and write
    if (process.platform !== "win32") {
      const victim = path.join(dir, "victim.json");
      const sym = path.join(dir, "sym-outbox.json");
      fs.writeFileSync(victim, JSON.stringify({ sentinel: true }));
      fs.symlinkSync(victim, sym);

      const symWarnings: string[] = [];
      const symOutbox = new TunnelOutbox(sym, { onWarn: (m) => symWarnings.push(m) });
      expect(() => symOutbox.size()).toThrow(TunnelDurabilityStoreError);
      expect(() =>
        symOutbox.enqueue({ requestId: "x", kind: "rpc", agentId: "b", targetMachineId: "cm_B", payload: {} }),
      ).toThrow(TunnelDurabilityStoreError);
      // kick() catches symlink error cleanly without crashing daemon startup
      await expect(symOutbox.kick()).resolves.toBeUndefined();
      expect(symWarnings.length).toBeGreaterThanOrEqual(1);
      // Victim file must remain completely untouched
      expect(JSON.parse(fs.readFileSync(victim, "utf8"))).toEqual({ sentinel: true });
      symOutbox.close();
    }
  });

  it("persists TunnelIdempotencyStore with concurrent coalescing, byte-budget eviction, purge, and symlink defense", async () => {
    const dir = mkTmp();
    const idemPath = path.join(dir, "tunnel-idempotency.json");
    let now = 1_750_000_000_000;
    const store = new TunnelIdempotencyStore(idemPath, { maxEntries: 3, maxBytes: 1024, ttlMs: 5_000, now: () => now });
    const k1 = tunnelIdempotencyKey({ kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", scope: "POST /msg", requestId: "req_1" });

    let execCount = 0;
    const [a, b] = await Promise.all([
      store.runOnce(k1, "bot_1", async () => {
        execCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return { status: 200, body: { ok: 1 } };
      }, (r) => r.status === 200),
      store.runOnce(k1, "bot_1", async () => {
        execCount += 1;
        return { status: 200, body: { ok: 2 } };
      }, (r) => r.status === 200),
    ]);
    expect(execCount).toBe(1);
    expect(a).toEqual({ status: 200, body: { ok: 1 } });
    expect(b).toEqual({ status: 200, body: { ok: 1 } });

    // Non-cacheable result is NOT persisted
    const kFail = tunnelIdempotencyKey({ kind: "wake", agentId: "bot_1", sourceMachineId: "cm_B", scope: "wake", requestId: "w_fail" });
    await store.runOnce(kFail, "bot_1", async () => ({ delivered: false }), (r) => r.delivered);
    expect(store.get(kFail)).toBeUndefined();

    // Reload from disk preserves cached result until TTL
    const reloaded = new TunnelIdempotencyStore(idemPath, { ttlMs: 5_000, now: () => now });
    expect(reloaded.get(k1)).toEqual({ status: 200, body: { ok: 1 } });
    if (process.platform !== "win32") {
      expect(fs.statSync(idemPath).mode & 0o777).toBe(0o600);
    }

    // Purge agent removes only that agent's keys
    const kOther = tunnelIdempotencyKey({ kind: "rpc", agentId: "bot_2", sourceMachineId: "cm_A", scope: "POST /msg", requestId: "req_2" });
    reloaded.set(kOther, "bot_2", { status: 200 });
    expect(reloaded.purgeAgent("bot_1")).toBe(true);
    expect(reloaded.get(k1)).toBeUndefined();
    expect(reloaded.get(kOther)).toEqual({ status: 200 });

    // TTL expiry
    now += 6_000;
    expect(reloaded.get(kOther)).toBeUndefined();

    // Symlink refusal on read and write
    if (process.platform !== "win32") {
      const victim = path.join(dir, "victim-idem.json");
      const sym = path.join(dir, "sym-idem.json");
      fs.writeFileSync(victim, JSON.stringify({ intact: true }));
      fs.symlinkSync(victim, sym);
      const symStore = new TunnelIdempotencyStore(sym);
      expect(() => symStore.get(k1)).toThrow(TunnelDurabilityStoreError);
      expect(() => symStore.set(k1, "bot_1", { ok: true })).toThrow(TunnelDurabilityStoreError);
      expect(JSON.parse(fs.readFileSync(victim, "utf8"))).toEqual({ intact: true });
    }
  });
});

describe("Multi-daemon E2EE durable outbox, restart recovery, requestId dedup & N<->N+1 compatibility", () => {
  it("queues A->B message/delete/recover when B is offline, keeps clone create inline-only, survives A restart with fresh E2EE v2 & zero secrets on disk, and dedups response-lost retries across B restart", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee-key-cm_A.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee-key-cm_B.json"));
    const brokerA = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const brokerB = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const regA = brokerA.mint("bot_1", "l1", ["read", "send"], "crk_secret_runner_A");
    const checkedA = brokerA.check(`Bearer ${regA.voucher}`);
    if (!checkedA.ok) throw new Error("expected valid voucher");

    const makeB = () =>
      createDaemonLocalCloneRuntime({
        stateRootDir: dirB,
        selfMachineId: "cm_B",
        e2eeKey: keyB,
        broker: brokerB,
        machineService: HEALTHY_RUNTIME,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => dirB,
        daemonSessionFactory: makeIdleSessionFactory(),
        getBot: () => undefined,
        getEnrolledKey: () => undefined,
        deliverLocalMessage: async () => false,
        getManager: () => null,
        log: createLogger({ header: "dur-B" }),
      });

    let lcB = makeB();
    let bOnline = true;
    let dropNextTunnelRes = false;
    let omitOuterMainBot = false;
    const observedFrames: Array<{ outerReqId: string; envelope: E2eeEnvelope }> = [];

    const makeClientA = (outbox: TunnelOutbox, pins: PeerKeyPinStore) =>
      createRemoteTunnelClient({
        broker: brokerA,
        selfMachineId: "cm_A",
        selfHostFingerprint: "a".repeat(64),
        e2eeKey: keyA,
        peerKeyPinStore: pins,
        tunnelOutbox: outbox,
        inlineRetryDelayMs: 5,
        resolveMainBot: () => ({ botId: "bot_1", handle: "Cecilia#7971", name: "Cecilia", ownerHandle: "gus#1813" }),
        fetchUpstream: async (pathname, init) => {
          if (pathname === "/api/community/machines/cm_B") {
            return { ok: true, status: 200, json: async () => ({ e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
          }
          const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: E2eeEnvelope };
          observedFrames.push({ outerReqId: parsed.requestId, envelope: parsed.envelope });
          // Verify outer E2eeEnvelopeSchema stays strictly 4 fields (N<->N+1 invariant)
          expect(Object.keys(parsed.envelope).sort()).toEqual(["ct", "epk", "iv", "tag"]);
          expect(E2eeEnvelopeSchema.parse(parsed.envelope)).toEqual(parsed.envelope);
          if (!bOnline) {
            return { ok: false, status: 503, json: async () => ({ type: "machine:tunnel_res", requestId: parsed.requestId, status: 503, code: "MACHINE_OFFLINE", error: "target machine is offline" }) } as any;
          }
          const res = await lcB.handleTunnelReq({
            type: "machine:tunnel_req",
            requestId: parsed.requestId,
            kind: "rpc",
            agentId: "bot_1",
            sourceMachineId: "cm_A",
            sourcePubKey: keyA.pubKeyB64Url,
            envelope: parsed.envelope,
            ...(omitOuterMainBot ? {} : { mainBot: { botId: "bot_1", handle: "Cecilia#7971", name: "Cecilia", authorizedAt: Date.now() } }),
          });
          if (dropNextTunnelRes) {
            dropNextTunnelRes = false;
            return { ok: false, status: 504, json: async () => ({ type: "machine:tunnel_res", requestId: parsed.requestId, status: 504, code: "TUNNEL_TIMEOUT", error: "remote tunnel timed out" }) } as any;
          }
          return { ok: res.status === 200, status: res.status, json: async () => res } as any;
        },
      });

    const outboxPathA = path.join(dirA, "local-clones", "tunnel-outbox.json");
    const pinsA = new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json"));
    const outboxA1 = new TunnelOutbox(outboxPathA, { backoffBaseMs: 60_000, jitterRatio: 0 });
    const clientA1 = makeClientA(outboxA1, pinsA);

    try {
      // 1. Response-lost on `clone create` -> inline retry with fresh outer attemptId + same inner requestId returns exact handle with 0 duplicates!
      dropNextTunnelRes = true;
      const created = await clientA1.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST",
        pathname: "/__alook/local/clones",
        body: { purpose: "dedup create" },
      });
      expect(created.status).toBe(200);
      const createdHandle = (created.body as { handle: string }).handle;
      expect(lcB.runtime.listActiveClones("bot_1")).toHaveLength(1);
      expect(observedFrames).toHaveLength(2);
      // Outer attemptId, epk, iv MUST be fresh on retry!
      expect(observedFrames[0]!.outerReqId).not.toBe(observedFrames[1]!.outerReqId);
      expect(observedFrames[0]!.envelope.epk).not.toBe(observedFrames[1]!.envelope.epk);
      expect(observedFrames[0]!.envelope.iv).not.toBe(observedFrames[1]!.envelope.iv);

      // Replaying the exact captured outer requestId MUST STILL be blocked by TunnelReplayGuard!
      const rawReplay = await lcB.handleTunnelReq({
        type: "machine:tunnel_req",
        requestId: observedFrames[0]!.outerReqId,
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_A",
        sourcePubKey: keyA.pubKeyB64Url,
        envelope: observedFrames[0]!.envelope,
      });
      expect(rawReplay).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });

      // 2. Machine B goes offline: `clone create` fails fast (NOT queued), while `message send` / `clone delete` / `clone recover` return 202 queued!
      bOnline = false;
      const offlineCreate = await clientA1.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST",
        pathname: "/__alook/local/clones",
        body: { purpose: "should not queue" },
      });
      expect(offlineCreate.status).toBe(503);
      expect(outboxA1.size()).toBe(0);

      const queuedSend = await clientA1.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST",
        pathname: "/__alook/local/clones/messages",
        body: { channel: "/.local/cm_B", content: { text: `@${createdHandle} TASK_QUEUED_WHILE_B_ASLEEP` } },
      });
      expect(queuedSend.status).toBe(202);
      expect(queuedSend.body).toMatchObject({ state: "queued", queued: true, targetMachineId: "cm_B", channel: "/.local/cm_B" });

      const queuedDel = await clientA1.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "DELETE",
        pathname: `/__alook/local/clones/${encodeURIComponent(createdHandle)}`,
      });
      expect(queuedDel.status).toBe(202);

      const queuedRec = await clientA1.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST",
        pathname: `/__alook/local/clones/${encodeURIComponent(createdHandle)}/recover`,
      });
      expect(queuedRec.status).toBe(202);
      expect(outboxA1.size()).toBe(3);

      // Verify ZERO secrets or ciphertext on disk in tunnel-outbox.json
      const rawOutboxDisk = fs.readFileSync(outboxPathA, "utf8");
      expect(rawOutboxDisk).not.toContain("crk_secret_runner_A");
      expect(rawOutboxDisk).not.toContain(regA.voucher);
      expect(rawOutboxDisk).not.toContain("\"epk\"");

      // 3. Machine A restarts while items are queued -> reloads outbox -> B also restarts & outer cmd.mainBot is omitted -> deliverOutboxRpc reconstructs encrypted inner mainBot and drains FIFO!
      outboxA1.close();
      await lcB.runtime.closeAll();
      lcB = makeB();
      const outboxA2 = new TunnelOutbox(outboxPathA, { backoffBaseMs: 60_000, jitterRatio: 0 });
      const clientA2 = makeClientA(outboxA2, new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json")));
      outboxA2.setHandler("rpc", (entry) => clientA2.deliverOutboxRpc(entry, checkedA.reg));

      bOnline = true;
      omitOuterMainBot = true;
      await outboxA2.kick();
      omitOuterMainBot = false;
      expect(outboxA2.size()).toBe(0);
      // Clone survived send -> soft_delete -> recover in FIFO order!
      expect(lcB.runtime.listActiveClones("bot_1").map((c) => c.handle)).toEqual([createdHandle]);
      const hist = lcB.runtime.readHistory("bot_1", { threadSeq: null });
      expect(hist.items.filter((m) => m.content.text.includes("TASK_QUEUED_WHILE_B_ASLEEP"))).toHaveLength(1);

      // 4. Response-lost on `message send` across Machine B RESTART -> persistent TunnelIdempotencyStore dedups with 0 duplicate messages!
      const stableMsgReqId = "stable_msg_dedup_1";
      dropNextTunnelRes = true;
      const firstSend = await clientA2.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST",
        pathname: "/__alook/local/clones/messages",
        requestId: stableMsgReqId,
        body: { channel: "/.local/cm_B", content: { text: "ONCE_ACROSS_B_RESTART" }, nonce: stableMsgReqId },
      });
      expect(firstSend.status).toBe(200);
      // Now RESTART Machine B and replay same inner requestId (fresh outer attemptId) -> MUST return cached seq without inserting a 2nd message!
      await lcB.runtime.closeAll();
      lcB = makeB();
      const replayAfterRestart = await clientA2.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST",
        pathname: "/__alook/local/clones/messages",
        requestId: stableMsgReqId,
        body: { channel: "/.local/cm_B", content: { text: "ONCE_ACROSS_B_RESTART" }, nonce: stableMsgReqId },
      });
      expect(replayAfterRestart).toEqual(firstSend);
      const afterHist = lcB.runtime.readHistory("bot_1", { threadSeq: null });
      expect(afterHist.items.filter((m) => m.content.text === "ONCE_ACROSS_B_RESTART")).toHaveLength(1);

      // 5. Old-peer N->N+1 compatibility: Old A sends ONLY `body.nonce` (no inner `requestId`) -> New B persists dedup across B restart!
      const oldA = (reqId: string, nonce: string) => {
        const aad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: reqId, kind: "rpc" };
        const { envelope } = sealTunnelReq(keyA, keyB.pubKeyB64Url, aad, {
          method: "POST",
          pathname: "/__alook/local/clones/messages",
          body: { channel: "/.local/cm_B", content: { text: "OLD_A_NONCE_ONLY" }, nonce },
        });
        return lcB.handleTunnelReq({
          type: "machine:tunnel_req", requestId: reqId, kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: keyA.pubKeyB64Url, envelope,
          mainBot: { botId: "bot_1", handle: "Cecilia#7971", name: "Cecilia", authorizedAt: Date.now() },
        });
      };
      expect((await oldA("old_att_1", "legacy_nonce_42")).status).toBe(200);
      await lcB.runtime.closeAll();
      lcB = makeB();
      expect((await oldA("old_att_2", "legacy_nonce_42")).status).toBe(200);
      expect(lcB.runtime.readHistory("bot_1", { threadSeq: null }).items.filter((m) => m.content.text === "OLD_A_NONCE_ONLY")).toHaveLength(1);

      // 6. Terminal errors (426, 403 pin mismatch, 503 pin corrupt, 403 REMOTE_MACHINES_DISABLED) NEVER enqueue in outbox
      const badClient = createRemoteTunnelClient({
        broker: brokerA, selfMachineId: "cm_A", selfHostFingerprint: "a".repeat(64), e2eeKey: keyA,
        peerKeyPinStore: new PeerKeyPinStore(), tunnelOutbox: outboxA2, inlineRetryDelayMs: 1,
        fetchUpstream: async (pathname) => {
          if (pathname === "/api/community/machines/cm_B") {
            return { ok: true, status: 200, json: async () => ({ e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
          }
          return { ok: false, status: 426, json: async () => ({ type: "machine:tunnel_res", requestId: "x", status: 426, code: E2EE_UPGRADE_REQUIRED_CODE, error: "upgrade" }) } as any;
        },
      });
      const res426 = await badClient.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST", pathname: "/__alook/local/clones/messages", body: { channel: "/.local/cm_B", content: { text: "no retry" } },
      });
      expect(res426.status).toBe(426);
      expect(outboxA2.size()).toBe(0);

      const pinCorruptClient = createRemoteTunnelClient({
        broker: brokerA, selfMachineId: "cm_A", selfHostFingerprint: "a".repeat(64), e2eeKey: keyA,
        peerKeyPinStore: new PeerKeyPinStore(), tunnelOutbox: outboxA2, inlineRetryDelayMs: 1,
        fetchUpstream: async (pathname) => {
          if (pathname === "/api/community/machines/cm_B") {
            return { ok: true, status: 200, json: async () => ({ e2eePubKey: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) }) } as any;
          }
          return { ok: false, status: 503, json: async () => ({ type: "machine:tunnel_res", requestId: "x", status: 503, code: E2EE_PIN_STORE_CORRUPT_CODE, error: "corrupt pin store" }) } as any;
        },
      });
      const resPinCorrupt = await pinCorruptClient.sendTunnelRpc("cm_B", checkedA.reg, {
        method: "POST", pathname: "/__alook/local/clones/messages", body: { channel: "/.local/cm_B", content: { text: "no retry on corrupt pin" } },
      });
      expect(resPinCorrupt.status).toBe(503);
      expect(outboxA2.size()).toBe(0);

      // Local PII filtering executes BEFORE enqueueing when target is offline (0 outbox entries!)
      const piiStub: PiiProxy = {
        filterWithResult: async (_botId, text) => ({
          text,
          triggeredFilters: text.includes("SECRET_PII_TOKEN") ? [{ id: "f1", name: "SecretGuard" }] : [],
        }),
        filterBatchWithResult: async (_botId, texts) => ({
          texts: [...texts],
          triggeredFilters: texts.some((t) => t.includes("SECRET_PII_TOKEN")) ? [{ id: "f1", name: "SecretGuard" }] : [],
        }),
        local: async () => ({ revision: 0, plugins: [] }),
      };
      const proxyA = await startCredentialProxy(brokerA, {
        localServices: {
          machineId: "cm_A",
          hostFingerprint: "a".repeat(64),
          e2eeKey: keyA,
          peerKeyPinStore: new PeerKeyPinStore(),
          tunnelOutbox: outboxA2,
          pii: piiStub,
        },
      });
      try {
        const piiRes = await fetch(`${proxyA.url}/__alook/local/clones/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${regA.voucher}`, "content-type": "application/json" },
          body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "leaking SECRET_PII_TOKEN" } }),
        });
        expect(piiRes.status).toBe(422);
        expect(outboxA2.size()).toBe(0);
      } finally {
        await proxyA.close();
      }
      outboxA2.close();
    } finally {
      await lcB.runtime.closeAll();
    }
  });

  it("persists B->A remote wakes across B restart, dedups response-lost wakes across A restart, supports Old B wake, and purges on allowRemoteMachines OFF teardown", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee-key-cm_A.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee-key-cm_B.json"));
    const brokerB = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });

    const deliveredWakesA: Array<{ id: string; text: string }> = [];
    let aOnline = false;
    let dropNextWakeRes = false;
    const wakeFramesSeen: MachineTunnelReqFrame[] = [];

    const makeHostA = () => {
      const pinsA = new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json"));
      pinsA.pin("bot_1", "cm_B", keyB.pubKeyB64Url);
      const idemA = new TunnelIdempotencyStore(path.join(dirA, "local-clones", "tunnel-idempotency.json"));
      const outboxA = new TunnelOutbox(path.join(dirA, "local-clones", "tunnel-outbox.json"));
      const replayA = new TunnelReplayGuard();
      const listeners: Array<(cmd: any) => unknown> = [];
      let resolveRes: ((f: MachineTunnelResFrame) => void) | null = null;
      registerDaemonWsHandlers({
        opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_A" },
        channel: {
          onCommand: (cb: any) => { listeners.push(cb); },
          onWakeDesiredAdvance: () => {},
          onOpen: () => {},
          reportMachineTunnelRes: (f: MachineTunnelResFrame) => { resolveRes?.(f); return true; },
        } as any,
        imConnectorManager: {} as any,
        workThreads: {} as any,
        localPiiStore: {} as any,
        inboxAckBeacons: new InboxAckBeaconStore(),
        selfMachineId: "cm_A",
        e2eeKey: keyA,
        peerKeyPinStore: pinsA,
        replayGuard: replayA,
        tunnelOutbox: outboxA,
        tunnelIdempotency: idemA,
        selfSleepScheduler: null,
        botSync: { getBot: () => ({ name: "Cecilia", discriminator: "7971" }), handleBotFrame: () => {} } as any,
        recovery: {
          deliverLocalMessage: async (_id: string, msg: any) => {
            deliveredWakesA.push({ id: msg.id, text: msg.text });
            return true;
          },
          bumpServerWakeEpoch: () => {},
          bumpLocalMessageEpoch: () => {},
          clearInterruptedTurnBestEffort: () => {},
          restoreLocalWork: async () => {},
          resyncPendingDiagnostics: async () => {},
        } as any,
        stopSignal: new AbortController().signal,
        log: createLogger({ header: "wake-A" }),
        isStopping: () => false,
        getFollowWatchdog: () => null,
        invalidateAgentUnreadBoundary: () => {},
        refreshMachineQuotas: () => {},
      });
      return {
        idemA,
        outboxA,
        dispatch: (frame: MachineTunnelReqFrame): Promise<MachineTunnelResFrame> =>
          new Promise((resolve) => {
            resolveRes = resolve;
            for (const cb of listeners) cb(frame);
          }),
      };
    };

    let hostA = makeHostA();
    const makeB = () =>
      createDaemonLocalCloneRuntime({
        stateRootDir: dirB,
        selfMachineId: "cm_B",
        e2eeKey: keyB,
        broker: brokerB,
        machineService: HEALTHY_RUNTIME,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => dirB,
        daemonSessionFactory: makeIdleSessionFactory(),
        getBot: () => undefined,
        getEnrolledKey: () => undefined,
        deliverLocalMessage: async () => false,
        sendMachineTunnelReq: async (frame) => {
          wakeFramesSeen.push(frame);
          if (!aOnline) return null;
          const res = await hostA.dispatch(frame);
          if (dropNextWakeRes) {
            dropNextWakeRes = false;
            return null;
          }
          return res;
        },
        getManager: () => null,
        log: createLogger({ header: "wake-B" }),
      });

    let lcB = makeB();
    try {
      // Establish remote main bot + pin on B
      const setupAad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "setup_1", kind: "rpc" };
      const { envelope: setupEnv } = sealTunnelReq(keyA, keyB.pubKeyB64Url, setupAad, { method: "GET", pathname: "/__alook/local/clones" });
      expect((await lcB.handleTunnelReq({
        type: "machine:tunnel_req", requestId: "setup_1", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: keyA.pubKeyB64Url, envelope: setupEnv,
        mainBot: { botId: "bot_1", handle: "Cecilia#7971", name: "Cecilia", authorizedAt: Date.now() },
      })).status).toBe(200);

      const cloneB = await lcB.runtime.createClone("bot_1", "durable wake test");

      // 1. Machine A is offline when clone B replies -> queued in B's durable outbox!
      lcB.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: cloneB.handle }, { threadSeq: null, text: "REPLY_SURVIVES_B_RESTART" });
      await vi.waitFor(() => expect(lcB.tunnelOutbox.size()).toBe(1));
      expect(deliveredWakesA).toHaveLength(0);

      // 2. Machine B RESTARTS (loadJsonlIndex seeds cursors to EOF, but tunnel-outbox.json preserves the wake!)
      await lcB.runtime.closeAll();
      lcB = makeB();
      expect(lcB.tunnelOutbox.size()).toBe(1);

      // 3. Machine A comes online, FIRST wake response drops in flight AFTER A delivered it -> A ALSO restarts -> B retries -> A dedups (only 1 delivery)!
      aOnline = true;
      dropNextWakeRes = true;
      await lcB.tunnelOutbox.kick();
      expect(deliveredWakesA).toHaveLength(1);
      expect(deliveredWakesA[0]!.text).toContain("REPLY_SURVIVES_B_RESTART");
      expect(lcB.tunnelOutbox.size()).toBe(1);

      // Restart Machine A and kick B's outbox -> A returns cached { delivered: true }, 0 duplicate wake!
      hostA.outboxA.close();
      hostA = makeHostA();
      await lcB.tunnelOutbox.kick();
      expect(lcB.tunnelOutbox.size()).toBe(0);
      expect(deliveredWakesA).toHaveLength(1);
      // Verify fresh outer requestId + fresh epk/iv on retry
      expect(wakeFramesSeen.length).toBeGreaterThanOrEqual(3);
      const last = wakeFramesSeen.at(-1)!;
      const prev = wakeFramesSeen.at(-2)!;
      expect(last.requestId).not.toBe(prev.requestId);
      expect(last.envelope.epk).not.toBe(prev.envelope.epk);
      expect(last.envelope.iv).not.toBe(prev.envelope.iv);

      // 4. Old-B (N) wake without inner `requestId` still delivers cleanly on New-A (N+1)
      const oldWakeAad: TunnelAadContext = { src: "cm_B", dst: "cm_A", agentId: "bot_1", requestId: "old_wake_1", kind: "wake" };
      const { envelope: oldWakeEnv } = sealTunnelReq(keyB, keyA.pubKeyB64Url, oldWakeAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#9", channel: "/.local/cm_B", sender: `@${cloneB.handle}`, content: { text: "OLD_B_WAKE" }, time: new Date().toISOString() }],
        hasMore: false,
        ackBeaconId: "cm_B:r123",
      });
      const oldWakeRes = await hostA.dispatch({
        type: "machine:tunnel_req", requestId: "old_wake_1", kind: "wake", agentId: "bot_1", sourceMachineId: "cm_B", sourcePubKey: keyB.pubKeyB64Url, envelope: oldWakeEnv,
      });
      expect(oldWakeRes.status).toBe(200);
      expect(deliveredWakesA).toHaveLength(2);

      // 5. Regression (BUG #3): OUTBOX_FULL on B->A wake logs cleanly and does NOT commit deliveredSeqs!
      const fullOutboxWarnings: string[] = [];
      const dirBFull = mkTmp();
      const lcBFull = createDaemonLocalCloneRuntime({
        stateRootDir: dirBFull,
        selfMachineId: "cm_B",
        e2eeKey: keyB,
        tunnelOutbox: new TunnelOutbox(path.join(dirBFull, "local-clones", "tunnel-outbox.json"), { maxEntries: 1 }),
        broker: brokerB,
        machineService: HEALTHY_RUNTIME,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => dirBFull,
        daemonSessionFactory: makeIdleSessionFactory(),
        getBot: () => undefined,
        getEnrolledKey: () => undefined,
        deliverLocalMessage: async () => false,
        sendMachineTunnelReq: async () => null,
        getManager: () => null,
        log: { ...createLogger({ header: "full-B" }), warn: (m: string) => { fullOutboxWarnings.push(m); } },
      });
      try {
        const sAad: TunnelAadContext = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "full_setup", kind: "rpc" };
        const { envelope: sEnv } = sealTunnelReq(keyA, keyB.pubKeyB64Url, sAad, { method: "GET", pathname: "/__alook/local/clones" });
        await lcBFull.handleTunnelReq({
          type: "machine:tunnel_req", requestId: "full_setup", kind: "rpc", agentId: "bot_1", sourceMachineId: "cm_A", sourcePubKey: keyA.pubKeyB64Url, envelope: sEnv,
          mainBot: { botId: "bot_1", handle: "Cecilia#7971", name: "Cecilia", authorizedAt: Date.now() },
        });
        const fullClone = await lcBFull.runtime.createClone("bot_1", "outbox full test");
        lcBFull.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: fullClone.handle }, { threadSeq: null, text: "FILLS_SLOT_1" });
        await vi.waitFor(() => expect(lcBFull.tunnelOutbox.size()).toBe(1));
        lcBFull.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: fullClone.handle }, { threadSeq: null, text: "MUST_REMAIN_UNDELIVERED" });
        await vi.waitFor(() => expect(fullOutboxWarnings.some((m) => m.includes("failed to enqueue remote wake"))).toBe(true));
        expect(lcBFull.tunnelOutbox.size()).toBe(1);
        const undelivered = lcBFull.runtime.store.issueUnreadBatch("bot_1", "Cecilia#7971", { isMain: true });
        expect(undelivered.messages.map((m) => m.content.text)).toEqual(["MUST_REMAIN_UNDELIVERED"]);
      } finally {
        await lcBFull.runtime.closeAll();
      }

      // 6. allowRemoteMachines OFF via coldStartWarmup `allowedRemoteBotIds` prune purges pending outbox & idempotency BEFORE any drain!
      aOnline = false;
      lcB.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: cloneB.handle }, { threadSeq: null, text: "PURGED_ON_WARMUP_PRUNE" });
      await vi.waitFor(() => expect(lcB.tunnelOutbox.size()).toBe(1));
      const botsServer = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ bots: [], allowedRemoteBotIds: [], serverTimeMs: Date.now() + 60_000 }),
        );
      });
      await new Promise<void>((r) => botsServer.listen(0, "127.0.0.1", () => r()));
      try {
        const port = (botsServer.address() as { port: number }).port;
        const botSyncB = createDaemonBotSync({
          serverUrl: `http://127.0.0.1:${port}`,
          machineKey: "cmk_B",
          stopSignal: new AbortController().signal,
          log: createLogger({ header: "sync-B" }),
          timeline: { pendingIdleResetEvents: () => [] } as any,
          isStopping: () => false,
          getBroker: () => brokerB,
          getLocalClones: () => lcB,
          getManager: () => null,
          getChannel: () => null,
          invalidateAgentUnreadBoundary: () => {},
        });
        expect(await botSyncB.coldStartWarmup()).toBe(true);
        expect(lcB.tunnelOutbox.size()).toBe(0);
        expect(lcB.tunnelIdempotency.size()).toBe(0);
      } finally {
        await new Promise<void>((r) => botsServer.close(() => r()));
      }
    } finally {
      hostA.outboxA.close();
      await lcB.runtime.closeAll();
    }
  });
});
