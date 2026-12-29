import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateMachineE2eeKey, openTunnelRes } from "../clones/e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "../clones/e2ee-trust.js";
import { createLazyComputerDriverController } from "./proxy-local-computer.js";
import {
  createTestHelpers,
  HOST_INFO_RPC,
  makeMacDriver,
  makeTestBotSync,
  sendJson,
  sendSealedTunnelReq,
} from "../test-utils/remote-computer-helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];
const { mkTmp, listenLocalServer } = createTestHelpers(cleanups);

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe("remote computer tunnel auth, TOFU ordering, bot sync & machine PII", () => {
  it(
    "enforces fail-closed remote bot auth before TOFU, rejects retired work:*, syncs allowedRemoteBotIds, and checks per-bot + machine PII",
    async () => {
    const dir = mkTmp("alook-sec-tunnel-auth-");
    const kA = loadOrCreateMachineE2eeKey(path.join(dir, "a.json"));
    const kB = loadOrCreateMachineE2eeKey(path.join(dir, "b.json"));
    const pinB = new PeerKeyPinStore(path.join(dir, "pins-b.json"));
    const replayB = new TunnelReplayGuard();
    const ctrl = createLazyComputerDriverController(() => makeMacDriver());
    cleanups.push(() => ctrl.dispose());
    const { PiiStore, MACHINE_INHERITED_PII_ID } = await import("../pii/store.js");
    const baseSecCtx = { peerKeyPinStore: pinB, replayGuard: replayB, computerController: ctrl };

    // 1. Unapproved non-work bot is rejected 403 REMOTE_BOT_FORBIDDEN BEFORE decryption and BEFORE TOFU pin across computer, file_pull, and file_push
    const probeFile = path.join(dir, "probe.txt");
    fs.writeFileSync(probeFile, "ok");
    const tid = `tr_${"c".repeat(32)}`;
    const payloads = [
      { kind: "computer", payload: { op: "shell", params: { command: "echo pwned" } } },
      {
        kind: "file_pull",
        path: probeFile,
        transfer: {
          transferId: tid,
          uploadToken: "u",
          keyBase64: Buffer.alloc(32, 1).toString("base64"),
          ivBase64: Buffer.alloc(12, 2).toString("base64"),
          maxBytes: 1024,
        },
      },
      {
        kind: "file_push",
        path: path.join(dir, "out.bin"),
        bytes: 0,
        sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      },
    ];
    for (let i = 0; i < payloads.length; i += 1) {
      const { res } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: "bot_unapproved",
        requestId: `unauth_${i}`,
        inner: payloads[i],
        ctx: { ...baseSecCtx, serverBaseUrl: "http://127.0.0.1:1", isAllowedRemoteBot: () => false },
      });
      expect(res).toMatchObject({ status: 403, code: "REMOTE_BOT_FORBIDDEN" });
      expect(res.envelope).toBeUndefined();
    }
    expect(pinB.get("bot_unapproved", "cm_A")).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "out.bin"))).toBe(false);

    // 2. Invalid sourceMachineId fails closed 400 INVALID_TUNNEL; all retired work:* agentIds fail closed 403 REMOTE_BOT_FORBIDDEN even if allowlists return true
    const badSrc = await sendSealedTunnelReq({
      src: "not_a_machine",
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "bad_src",
      inner: HOST_INFO_RPC,
      ctx: { ...baseSecCtx, isAllowedRemoteBot: () => true },
    });
    expect(badSrc.res).toMatchObject({ status: 400, code: "INVALID_TUNNEL" });

    for (const workAgentId of ["work:wt_9", "work:../escape", "work:"]) {
      const { res } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: workAgentId,
        requestId: `retired_${workAgentId}`,
        inner: HOST_INFO_RPC,
        ctx: { ...baseSecCtx, isAllowedRemoteBot: () => true, isAllowedPeerMachine: () => true },
      });
      expect(res).toMatchObject({ status: 403, code: "REMOTE_BOT_FORBIDDEN" });
      expect(res.envelope).toBeUndefined();
      expect(pinB.get(workAgentId, "cm_A")).toBeUndefined();
    }
    for (const reservedId of [MACHINE_INHERITED_PII_ID, "Machine", "work_threads", "WORK_THREADS", "../escape"]) {
      const isAllowedRemoteBot = vi.fn(() => true);
      const { res } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId: reservedId,
        requestId: `reserved_${reservedId}`,
        inner: HOST_INFO_RPC,
        ctx: { ...baseSecCtx, isAllowedRemoteBot, isAllowedPeerMachine: () => true },
      });
      expect(res).toMatchObject({ status: 403, code: "REMOTE_BOT_FORBIDDEN" });
      expect(res.envelope).toBeUndefined();
      expect(isAllowedRemoteBot).not.toHaveBeenCalled();
      expect(pinB.get(reservedId, "cm_A")).toBeUndefined();
    }

    // 3. Per-bot PII rules enforced alongside MACHINE_INHERITED_PII_ID without creating stray PII dirs for unconfigured remote bots
    const piiDir = path.join(dir, "pii");
    const piiStore = new PiiStore(piiDir, { getActiveBotIds: () => [] });
    cleanups.push(() => piiStore.close());
    await piiStore.local(MACHINE_INHERITED_PII_ID, {
      action: "add",
      name: "HostSecret",
      description: "Host secret",
      source: "export default (text) => text.includes('HOST_ONLY_SECRET');",
    });
    await piiStore.local("bot_custom_pii", {
      action: "add",
      name: "CallerBotSecret",
      description: "Caller bot secret",
      source: "export default (text) => text.includes('BOT_SPECIFIC_SECRET');",
    });

    const hostSecretFile = path.join(dir, "host-secret.txt");
    const botSecretFile = path.join(dir, "bot-secret.txt");
    const cleanFile = path.join(dir, "clean.txt");
    fs.writeFileSync(hostSecretFile, "HOST_ONLY_SECRET");
    fs.writeFileSync(botSecretFile, "BOT_SPECIFIC_SECRET");
    fs.writeFileSync(cleanFile, "ordinary report");

    const openPiiRpc = async (
      agentId: string,
      requestId: string,
      inner: unknown,
      computerController = ctrl,
    ) => {
      const { res, aad, resKey } = await sendSealedTunnelReq({
        srcKey: kA,
        dstKey: kB,
        agentId,
        requestId,
        inner,
        ctx: { ...baseSecCtx, computerController, piiProxy: piiStore, isAllowedRemoteBot: () => true },
      });
      expect(res.status).toBe(200);
      return openTunnelRes<{ status: number; body: Record<string, unknown> }>(resKey, aad, res.envelope!);
    };
    const runRead = (agentId: string, filePath: string, requestId: string) =>
      openPiiRpc(agentId, requestId, {
        kind: "computer",
        payload: { op: "run", params: { code: `return await c.readFile(${JSON.stringify(filePath)});` } },
      });

    expect((await runRead("bot_custom_pii", hostSecretFile, "pii_1")).status).toBe(422);
    expect((await runRead("bot_custom_pii", botSecretFile, "pii_2")).status).toBe(422);
    expect((await runRead("bot_custom_pii", cleanFile, "pii_3")).status).toBe(200);
    // Unconfigured remote bot still enforces MACHINE_INHERITED_PII_ID and does NOT write a stray pii dir on disk
    expect((await runRead("bot_no_local_pii", hostSecretFile, "pii_4")).status).toBe(422);
    expect((await runRead("bot_no_local_pii", cleanFile, "pii_5")).status).toBe(200);
    expect(fs.existsSync(path.join(piiDir, "bot_no_local_pii"))).toBe(false);

    // Numeric PII returned in structured remote computer tool results is blocked with 422 PII_BLOCKED while benign numbers pass
    const numCtrl = createLazyComputerDriverController(() => {
      const driver = makeMacDriver();
      return {
        ...driver,
        execute: async (cmd: { op: string; params?: unknown }) => {
          const app = (cmd.params as { app?: string } | undefined)?.app;
          if (cmd.op === "observe" && app === "NumericLeak") {
            return { ok: true, elements: [{ label: "Contact", phoneNumber: 13812345678 }] };
          }
          return { ok: true, exitCode: 0, mtimeMs: 1735152000000 };
        },
      };
    });
    cleanups.push(() => numCtrl.dispose());
    const runNumObs = (app: string, requestId: string) =>
      openPiiRpc(
        "bot_custom_pii",
        requestId,
        { kind: "computer", payload: { op: "run", params: { code: `return await c.observe({ app: ${JSON.stringify(app)} });` } } },
        numCtrl,
      );
    const numBlocked = await runNumObs("NumericLeak", "pii_num_1");
    expect(numBlocked.status).toBe(422);
    expect(numBlocked.body).toMatchObject({ code: "PII_BLOCKED" });
    const numClean = await runNumObs("BenignApp", "pii_num_2");
    expect(numClean.status).toBe(200);

    // P2-5: file_push filesystem error path containing target PII is blocked 422 instead of leaking path
    const openedPushErr = await openPiiRpc("bot_custom_pii", "pii_push_err", {
      kind: "file_push",
      allowMutations: true,
      path: path.join(dir, "missing-BOT_SPECIFIC_SECRET-dir", "out.bin"),
      bytes: 0,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(openedPushErr.status).toBe(422);
    expect(openedPushErr.body).toMatchObject({ code: "PII_BLOCKED" });
    expect(JSON.stringify(openedPushErr.body)).not.toContain("BOT_SPECIFIC_SECRET");

    // 4. daemon-bot-sync allowedRemoteBotIds + allowedPeerMachineIds sync, revokeRemoteBot (>5s anti-resurrection), 60s TTL, and work:* peer check
    let serverAllowed = ["bot_initial"];
    let serverPeers = ["cm_A"];
    let fetchCount = 0;
    const apiUrl = await listenLocalServer((req, res) => {
      if (req.url === "/api/community/daemon/bots") {
        fetchCount += 1;
        return sendJson(res, 200, {
          bots: [],
          allowedRemoteBotIds: serverAllowed,
          allowedPeerMachineIds: serverPeers,
        });
      }
      sendJson(res, 404, {});
    });
    const botSync = makeTestBotSync(apiUrl, "bot-sync-test");

    expect(await botSync.coldStartWarmup()).toBe(true);
    expect(await botSync.isAllowedRemoteBot("bot_initial")).toBe(true);
    expect(await botSync.isAllowedPeerMachine?.("cm_A")).toBe(true);
    expect(fetchCount).toBe(1);

    // Unauthorized peer machine is rejected 403 REMOTE_MACHINE_FORBIDDEN before TOFU/decryption even for an allowed remote bot
    const kEvil = loadOrCreateMachineE2eeKey();
    const { res: evilPeerRes } = await sendSealedTunnelReq({
      src: "cm_EVIL",
      srcKey: kEvil,
      dstKey: kB,
      agentId: "bot_initial",
      requestId: "peer_evil",
      inner: HOST_INFO_RPC,
      ctx: {
        ...baseSecCtx,
        isAllowedRemoteBot: (id) => botSync.isAllowedRemoteBot(id),
        isAllowedPeerMachine: (id) => botSync.isAllowedPeerMachine!(id),
      },
    });
    expect(evilPeerRes).toMatchObject({ status: 403, code: "REMOTE_MACHINE_FORBIDDEN" });
    expect(pinB.get("bot_initial", "cm_EVIL")).toBeUndefined();

    // P1-1: revoking >5s after startup still suppresses immediate refetch (0 refetches, no stale D1 resurrection!)
    const realNow = Date.now;
    let fakeOffsetMs = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + fakeOffsetMs);
    try {
      // Server still has stale bot_initial; revokeRemoteBot must block immediately with 0 refetches
      botSync.revokeRemoteBot("bot_initial");
      expect(await botSync.isAllowedRemoteBot("bot_initial")).toBe(false);
      expect(fetchCount).toBe(1);

      // Once 5s cooldown elapses after revoke, newly enabled bot is picked up
      serverAllowed = ["bot_newly_enabled"];
      serverPeers = ["cm_A", "cm_C"];
      fakeOffsetMs += 6_000;
      expect(await botSync.isAllowedRemoteBot("bot_newly_enabled")).toBe(true);
      expect(fetchCount).toBe(2);
      expect(await botSync.isAllowedRemoteBot("bot_initial")).toBe(false);
      expect(await botSync.isAllowedPeerMachine?.("cm_C")).toBe(true);

      // Within 60s TTL, cache hit succeeds without refetching
      serverAllowed = [];
      fakeOffsetMs += 30_000;
      expect(await botSync.isAllowedRemoteBot("bot_newly_enabled")).toBe(true);
      expect(fetchCount).toBe(2);

      // Past 60s TTL, cache hit triggers bounded refresh and revokes the removed remote bot
      fakeOffsetMs += 31_000;
      expect(await botSync.isAllowedRemoteBot("bot_newly_enabled")).toBe(false);
      expect(fetchCount).toBe(3);
    } finally {
      nowSpy.mockRestore();
    }

    // 5. Cold-start /bots fetch failure AND omitted allowedPeerMachineIds both fail CLOSED (never fall back to remoteBotAuthReady)
    const missingPeersUrl = await listenLocalServer((_req, res) =>
      sendJson(res, 200, { bots: [], allowedRemoteBotIds: ["bot_1"] }),
    );
    const missingPeersSync = makeTestBotSync(missingPeersUrl, "bot-sync-missing-peers");
    expect(await missingPeersSync.coldStartWarmup()).toBe(true);
    expect(await missingPeersSync.isAllowedRemoteBot("bot_1")).toBe(true);
    expect(await missingPeersSync.isAllowedPeerMachine?.("cm_A")).toBe(false);

    const failingUrl = await listenLocalServer((_req, res) =>
      sendJson(res, 503, { error: "unavailable" }),
    );
    const coldFailSync = makeTestBotSync(failingUrl, "bot-sync-cold-fail");
    expect(await coldFailSync.isAllowedPeerMachine?.("cm_A")).toBe(false);
    const { res: coldFailRes } = await sendSealedTunnelReq({
      srcKey: kA,
      dstKey: kB,
      agentId: "bot_1",
      requestId: "bot_cold_fail",
      inner: HOST_INFO_RPC,
      ctx: {
        ...baseSecCtx,
        isAllowedRemoteBot: () => true,
        isAllowedPeerMachine: (id) => coldFailSync.isAllowedPeerMachine!(id),
      },
    });
    expect(coldFailRes).toMatchObject({ status: 403, code: "REMOTE_MACHINE_FORBIDDEN" });
  });
});
