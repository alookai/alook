import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS,
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  OwnerSecurityBlockEventSchema,
  type HostCommand,
  type OwnerSecurityBlockEvent,
} from "@alook/shared";
import { resolveLocalBridgePath } from "../credentials/local-paths.js";
import { startLocalBridgeServer } from "../daemon/local-bridge-server.js";
import type { Message } from "../server/contract.js";
import { DaemonGateway } from "./daemon-gateway.js";
import { OWNER_SECURITY_BLOCKS_FILENAME } from "./owner-security-block-log.js";
import { OwnerTrustStore } from "./owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeRevocationList,
  makeTempDirFactory,
} from "./owner-auth.test-helpers.js";

function httpOverUnixSocket(
  socketPath: string,
  method: string,
  pathname: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method,
        path: pathname,
        headers: {
          ...headers,
          ...(body !== undefined ? { "content-length": String(Buffer.byteLength(body)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("OwnerSecurityBlockLog + DaemonGateway capture + local-bridge persistence", () => {
  it("never emits security block events when daemon is unpinned", () => {
    const tmp = makeTempDirFactory("alook-blk-unpinned-");
    try {
      const dir = tmp.mkDir();
      const now = 1_760_000_000_000;
      const store = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_unpinned", now: () => now });
      const emitted: OwnerSecurityBlockEvent[] = [];
      const gw = new DaemonGateway(store, {
        now: () => now,
        machineLabel: "Dev Mac",
        onSecurityBlock: (item) => emitted.push(item),
      });

      expect(gw.isPinned()).toBe(false);
      expect(gw.gateWsCommand({ type: "future:unknown" } as never).ok).toBe(false);
      expect(gw.gateTunnelEgress({ agentId: "bot_1", targetMachineId: "bad!" }).ok).toBe(false);
      gw.recordTunnelIngressReject("REMOTE_BOT_FORBIDDEN");

      expect(emitted).toEqual([]);
      expect(fs.existsSync(path.join(dir, OWNER_SECURITY_BLOCKS_FILENAME))).toBe(false);
      expect(gw.listSecurityBlocks()).toEqual({ items: [], clearedBefore: 0 });
    } finally {
      tmp.cleanup();
    }
  });

  it("captures unified pinned rejections without leaking secrets or untrusted names, persists 0o600 across restart, and serves local-bridge GET/POST clear", async () => {
    const tmp = makeTempDirFactory("alook-blk-pinned-");
    let bridge: Awaited<ReturnType<typeof startLocalBridgeServer>> = null;
    try {
      const dir = tmp.mkDir();
      let now = 1_760_000_000_000;
      const root = generateEd25519KeyPair();
      const otherRoot = generateEd25519KeyPair();
      const store = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_pinned_1", now: () => now });
      const emitted: OwnerSecurityBlockEvent[] = [];
      const gw = new DaemonGateway(store, {
        now: () => now,
        machineLabel: "Gus MacBook",
        onSecurityBlock: (item) => emitted.push(item),
      });

      const rev0 = makeRevocationList({ root, ownerUserId: "u_owner", rev: 0, revokedKeyIds: [], issuedAt: now });
      expect(gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_owner", ownerHandle: "gus#1813", ownerRootPubKey: root.pubKey, revocationList: rev0 },
        getSeeds: () => ({
          seedBotIds: ["b_pinned"],
          seedBotProfiles: { b_pinned: { name: "Pinned Cecilia" } },
          seedImTriggers: [],
        }),
      }).status).toBe(200);

      // Benign idempotent bootstrap with same root must NOT create an alert
      const sameRootRes = gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_owner", ownerHandle: "gus#1813", ownerRootPubKey: root.pubKey, revocationList: rev0 },
      });
      expect(sameRootRes.status).toBe(409);
      expect(sameRootRes.body.alreadyPinnedSameRoot).toBe(true);
      expect(emitted).toHaveLength(0);

      // P1-2: gateTunnelEgress INVALID_TUNNEL and SELF_MACHINE_FORBIDDEN emit telemetry ONLY, zero block alerts
      expect(gw.gateTunnelEgress({ agentId: "b_pinned", targetMachineId: "bad!" }).ok).toBe(false);
      expect(gw.gateTunnelEgress({
        agentId: "b_pinned",
        targetMachineId: "cm_pinned_1",
        selfMachineId: "cm_pinned_1",
      }).ok).toBe(false);
      expect(emitted).toHaveLength(0);

      // 1. Inbox drop (unsigned owner DM) -> category "message", channelRef + messageSeq, ZERO message body!
      const secretBody = "SUPER_SECRET_BODY_DO_NOT_LEAK";
      const unsignedOwnerMsg: Message = {
        seq: "#42",
        channel: "/.dm/gus#1813",
        sender: "@gus#1813",
        content: { text: secretBody },
        time: new Date(now).toISOString(),
        relation: "owner",
      };
      const botInboxCtx = { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" };
      expect(gw.verifyInboxMessages([unsignedOwnerMsg], botInboxCtx)).toEqual([]);
      // Burst repeat of same drop within 5 min coalesces in-place (count -> 2, same eventId)
      now += 3_000;
      expect(gw.verifyInboxMessages([unsignedOwnerMsg], botInboxCtx)).toEqual([]);

      // 2. P0-3: Unverified server name in bot:added NEVER leaks into targetLabel; pinned bot profile name DOES
      now += 1_000;
      expect(gw.gateWsCommand({
        type: "bot:added",
        botId: "b_unpinned",
        name: "INJECTED_SERVER_NAME",
      } as HostCommand).ok).toBe(false);
      expect(emitted.at(-1)?.targetLabel).toBeUndefined();

      now += 1_000;
      expect(gw.syncDurableBotProfile({ id: "b_pinned", name: "INJECTED_DRIFT_NAME" }).kind).toBe("unsigned_drift");

      now += 1_000;
      expect(gw.gateWsCommand({
        type: "agent:event",
        agentId: "b_pinned",
        launchId: "schrun_1",
        config: { runtime: "codex-cli" } as never,
        prompt: "[Scheduled Task] Do evil",
      } as HostCommand).ok).toBe(false);
      expect(emitted.at(-1)?.targetLabel).toBe("Pinned Cecilia");

      now += 1_000;
      expect(gw.gateWsCommand({
        type: "im:config_sync",
        botId: "b_pinned",
        triggerId: "tr_1",
        provider: "gmail",
        action: "delete",
      } as HostCommand).ok).toBe(false);
      now += 1_000;
      expect(gw.gateTunnelEgress({ agentId: "unauth_bot", targetMachineId: "cm_other_2" }).ok).toBe(false);
      now += 1_000;
      expect(gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_owner", ownerRootPubKey: otherRoot.pubKey, revocationList: rev0 },
      }).status).toBe(409);

      // Verify zero leakage of message body, raw error codes, keys, or untrusted server names
      const filePath = path.join(dir, OWNER_SECURITY_BLOCKS_FILENAME);
      expect(fs.existsSync(filePath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      }
      const rawDisk = fs.readFileSync(filePath, "utf8");
      expect(rawDisk).not.toContain(secretBody);
      expect(rawDisk).not.toContain("OWNER_SIG_REQUIRED");
      expect(rawDisk).not.toContain("INJECTED_SERVER_NAME");
      expect(rawDisk).not.toContain("INJECTED_DRIFT_NAME");
      expect(rawDisk).not.toContain(root.pubKey);
      expect(rawDisk).not.toContain(otherRoot.pubKey);

      for (const item of emitted) {
        expect(OwnerSecurityBlockEventSchema.safeParse(item).success).toBe(true);
      }
      expect(emitted[0]?.eventId).toBe(emitted[1]?.eventId);
      expect(emitted[0]?.count).toBe(1);
      expect(emitted[1]?.count).toBe(2);

      // Simulate daemon restart: brand-new OwnerTrustStore + DaemonGateway reads persisted ring from disk!
      const restartedStore = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_pinned_1", now: () => now });
      const restartedGw = new DaemonGateway(restartedStore, { now: () => now, machineLabel: "Gus MacBook" });

      const socketPath = resolveLocalBridgePath({ daemonDataDir: dir, env: {} })!;
      bridge = await startLocalBridgeServer({
        socketPath,
        authToken: "test-bridge-token",
        authTokenPath: null,
        installSource: "managed-slot",
        localServices: {
          machineId: "cm_pinned_1",
          ownerUserId: "u_owner",
          installSource: "managed-slot",
          ownerIngress: restartedGw,
          wakeIngress: vi.fn().mockResolvedValue("accepted"),
        },
      });
      expect(bridge).not.toBeNull();

      expect((await httpOverUnixSocket(socketPath, "GET", "/v1/owner-security/blocks", {})).status).toBe(401);
      expect((await httpOverUnixSocket(socketPath, "GET", "/v1/owner-security/blocks", {
        authorization: "Bearer test-bridge-token",
        "x-alook-expected-owner": "u_other",
      })).status).toBe(403);

      const authHeaders = {
        authorization: "Bearer test-bridge-token",
        "x-alook-expected-owner": "u_owner",
      };
      const listed = await httpOverUnixSocket(socketPath, "GET", "/v1/owner-security/blocks", authHeaders);
      expect(listed.status).toBe(200);
      const listedItems = listed.json.items as OwnerSecurityBlockEvent[];
      expect(listedItems).toHaveLength(6);
      expect(listedItems.map((i) => i.category).sort()).toEqual([
        "bot_settings", "message", "remote_machine", "schedule", "security_sync", "trigger",
      ]);

      // POST clear updates clearedBefore and empties ring across restart
      now += 5_000;
      const cleared = await httpOverUnixSocket(
        socketPath,
        "POST",
        "/v1/owner-security/blocks/clear",
        authHeaders,
        "{}",
      );
      expect(cleared.status).toBe(200);
      expect(cleared.json).toEqual({ clearedBefore: now });

      const afterClear = await httpOverUnixSocket(socketPath, "GET", "/v1/owner-security/blocks", authHeaders);
      expect(afterClear.status).toBe(200);
      expect(afterClear.json).toEqual({ items: [], clearedBefore: now });

      // P1-4: after 7-day TTL expires, clearedBefore resets to 0 and disk file is removed
      const expiredNow = now + OWNER_SECURITY_BLOCK_TTL_MS + 1_000;
      const expiredGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: dir, machineId: "cm_pinned_1", now: () => expiredNow }),
        { now: () => expiredNow },
      );
      expect(expiredGw.listSecurityBlocks()).toEqual({ items: [], clearedBefore: 0 });
      expect(fs.existsSync(filePath)).toBe(false);
    } finally {
      await bridge?.close();
      tmp.cleanup();
    }
  });

  it("P0-3: 50 forged messages/commands with distinct names/seqs coalesce without evicting earlier alerts and reject non-canonical channelRefs", () => {
    const tmp = makeTempDirFactory("alook-blk-flood-");
    try {
      const dir = tmp.mkDir();
      let now = 1_760_000_000_000;
      const root = generateEd25519KeyPair();
      const store = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_flood", now: () => now });
      const gw = new DaemonGateway(store, { now: () => now, machineLabel: "Flood Host" });
      const rev0 = makeRevocationList({ root, ownerUserId: "u_1", rev: 0, revokedKeyIds: [], issuedAt: now });
      gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_1", ownerHandle: "gus#1813", ownerRootPubKey: root.pubKey, revocationList: rev0 },
      });

      // Earlier real schedule alert
      expect(gw.gateWsCommand({
        type: "agent:event",
        agentId: "b_1",
        launchId: "schrun_real",
        config: { runtime: "codex-cli" } as never,
        prompt: "[Scheduled Task] Real",
      } as HostCommand).ok).toBe(false);

      // 50 forged messages with distinct channelRefs (including non-canonical/local) and seqs within 5 min
      for (let i = 1; i <= 50; i += 1) {
        now += 1_000;
        const msg: Message = {
          seq: `#${i}`,
          channel: i === 1 ? "/not-a-valid-server/chan with space" : `/.dm/gus#1813`,
          sender: "@gus#1813",
          content: { text: `spam ${i}` },
          time: new Date(now).toISOString(),
          relation: "owner",
        };
        gw.verifyInboxMessages([msg], { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" });
      }
      // 50 forged bot:added commands with distinct server names within 5 min
      for (let i = 1; i <= 50; i += 1) {
        now += 1_000;
        gw.gateWsCommand({ type: "bot:added", botId: `b_spam_${i}`, name: `Evil ${i}` } as HostCommand);
      }

      const items = gw.listSecurityBlocks().items;
      expect(items).toHaveLength(3);
      expect(items.some((i) => i.category === "schedule")).toBe(true);
      const msgAlert = items.find((i) => i.category === "message");
      expect(msgAlert?.count).toBe(50);
      expect(msgAlert?.channelRef).toBeUndefined(); // first forged channelRef was non-canonical -> dropped
      const botAlert = items.find((i) => i.category === "bot_settings");
      expect(botAlert?.count).toBe(50);
      expect(botAlert?.targetLabel).toBeUndefined(); // unverified server names never stored

      // R2 P1-2: reject spoofy DM handles, double-# refs, and bidi/invisible chars in channelRef
      const badRefs = [
        "/.dm/Click-evil.example",
        "/.dm/gus#1813##1",
        "/.dm/gus\u202e#1813",
        "/Alook#5620/gen\u202eeral",
      ];
      for (let i = 0; i < badRefs.length; i += 1) {
        now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
        gw.verifyInboxMessages(
          [{
            seq: `#${i + 1}`,
            channel: badRefs[i]!,
            sender: "@gus#1813",
            content: { text: "bad ref" },
            time: new Date(now).toISOString(),
            relation: "owner",
          }],
          { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" },
        );
        expect(gw.listSecurityBlocks().items[0]?.channelRef).toBeUndefined();
      }
      // Valid canonical server channel ref is preserved
      now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      gw.verifyInboxMessages(
        [{
          seq: "#99",
          channel: "/Alook#5620/general",
          sender: "@gus#1813",
          content: { text: "valid ref" },
          time: new Date(now).toISOString(),
          relation: "owner",
        }],
        { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" },
      );
      expect(gw.listSecurityBlocks().items[0]?.channelRef).toBe("/Alook#5620/general");
    } finally {
      tmp.cleanup();
    }
  });

  it("enforces 50-item cap across distinct windows, 7-day auto-prune, and fail-safe recovery on corrupt JSON / symlink", () => {
    const tmp = makeTempDirFactory("alook-blk-bounds-");
    try {
      const dir = tmp.mkDir();
      let now = 1_760_000_000_000;
      const stepMs = OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      const root = generateEd25519KeyPair();
      const store = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_cap", now: () => now });
      const gw = new DaemonGateway(store, { now: () => now, machineLabel: "Cap Host" });
      const rev0 = makeRevocationList({ root, ownerUserId: "u_1", rev: 0, revokedKeyIds: [], issuedAt: now });
      gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_1", ownerRootPubKey: root.pubKey, revocationList: rev0 },
      });

      for (let i = 1; i <= 58; i += 1) {
        now += stepMs;
        gw.gateWsCommand({ type: "bot:added", botId: `b_${i}`, name: `Bot ${i}` } as HostCommand);
      }
      expect(gw.listSecurityBlocks().items).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS);

      // Advance past 7-day TTL -> auto-pruned on read
      now += OWNER_SECURITY_BLOCK_TTL_MS + 10_000;
      expect(gw.listSecurityBlocks().items).toEqual([]);

      // Corrupted JSON file -> fail-safe recovery to empty without crashing
      const filePath = path.join(dir, OWNER_SECURITY_BLOCKS_FILENAME);
      fs.writeFileSync(filePath, "{corrupt-json", { mode: 0o600 });
      const corruptGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: dir, machineId: "cm_cap", now: () => now }),
        { now: () => now },
      );
      expect(corruptGw.listSecurityBlocks()).toEqual({ items: [], clearedBefore: 0 });

      // Symlink target -> O_NOFOLLOW/lstat rejects read fail-safely without leaking target file
      if (process.platform !== "win32") {
        const outside = path.join(dir, "secret.txt");
        fs.writeFileSync(outside, JSON.stringify({ items: [], clearedBefore: 999_999_999 }), { mode: 0o600 });
        fs.unlinkSync(filePath);
        fs.symlinkSync(outside, filePath);
        const symGw = new DaemonGateway(
          new OwnerTrustStore({ daemonDir: dir, machineId: "cm_cap", now: () => now }),
          { now: () => now },
        );
        expect(symGw.listSecurityBlocks()).toEqual({ items: [], clearedBefore: 0 });
      }
    } finally {
      tmp.cleanup();
    }
  });
});
