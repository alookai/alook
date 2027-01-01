import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OWNER_SECURITY_BLOCK_TTL_MS,
  OwnerSecurityBlockEventSchema,
  type HostCommand,
  type OwnerSecurityBlockEvent,
} from "@alook/shared";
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
      expect(gw.handleLocalSecurityBlocksRequest("GET", "/v1/owner-security/blocks")).toEqual({
        status: 200,
        body: { items: [], clearedBefore: 0 },
      });
    } finally {
      tmp.cleanup();
    }
  });

  it("captures unified pinned rejections without leaking secrets, persists 0o600 across restart, and serves local-bridge GET/POST clear", async () => {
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
      expect(gw.verifyInboxMessages([unsignedOwnerMsg], { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" })).toEqual([]);
      // Burst repeat of same drop within 5 min coalesces in-place (count -> 2, same eventId)
      now += 3_000;
      expect(gw.verifyInboxMessages([unsignedOwnerMsg], { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" })).toEqual([]);

      // 2. WS control rejections: bot_settings, schedule, trigger, remote_machine, security_sync
      now += 1_000;
      expect(gw.gateWsCommand({ type: "bot:added", botId: "b1", name: "RogueBot" } as HostCommand).ok).toBe(false);
      now += 1_000;
      expect(gw.gateWsCommand({
        type: "agent:event",
        agentId: "b1",
        launchId: "schrun_1",
        config: { runtime: "codex-cli" } as never,
        prompt: "[Scheduled Task] Do evil",
      } as HostCommand).ok).toBe(false);
      now += 1_000;
      expect(gw.gateWsCommand({
        type: "im:config_sync",
        botId: "b1",
        triggerId: "tr_1",
        provider: "gmail",
        action: "delete",
      } as HostCommand).ok).toBe(false);
      now += 1_000;
      expect(gw.gateTunnelEgress({ agentId: "unauth_bot", targetMachineId: "cm_other_2" }).ok).toBe(false);
      now += 1_000;
      // Malicious bootstrap with a different root key -> security_sync alert
      expect(gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_owner", ownerRootPubKey: otherRoot.pubKey, revocationList: rev0 },
      }).status).toBe(409);

      // Verify zero leakage of message body or raw internal error codes
      const filePath = path.join(dir, OWNER_SECURITY_BLOCKS_FILENAME);
      expect(fs.existsSync(filePath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      }
      const rawDisk = fs.readFileSync(filePath, "utf8");
      expect(rawDisk).not.toContain(secretBody);
      expect(rawDisk).not.toContain("OWNER_SIG_REQUIRED");
      expect(rawDisk).not.toContain(root.pubKey);
      expect(rawDisk).not.toContain(otherRoot.pubKey);

      // Verify all emitted events satisfy schema and coalescing worked on message drop
      for (const item of emitted) {
        expect(OwnerSecurityBlockEventSchema.safeParse(item).success).toBe(true);
      }
      expect(emitted[0]?.eventId).toBe(emitted[1]?.eventId);
      expect(emitted[0]?.count).toBe(1);
      expect(emitted[1]?.count).toBe(2);

      // Simulate daemon restart: brand-new OwnerTrustStore + DaemonGateway reads persisted ring from disk!
      const restartedStore = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_pinned_1", now: () => now });
      const restartedGw = new DaemonGateway(restartedStore, {
        now: () => now,
        machineLabel: "Gus MacBook",
      });

      const socketPath = path.join(dir, "bridge.sock");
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

      // Auth checks reused: 401 without bearer, 403 wrong owner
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
      const msgItem = listedItems.find((i) => i.category === "message");
      expect(msgItem).toMatchObject({
        machineId: "cm_pinned_1",
        machineLabel: "Gus MacBook",
        hint: "device_reapproval",
        count: 2,
        channelRef: "/.dm/gus#1813",
        messageSeq: 42,
      });

      // POST clear updates clearedBefore and empties ring across subsequent restart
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

      // 3rd restart verifies cleared state persisted on disk
      const postClearGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: dir, machineId: "cm_pinned_1", now: () => now + 1_000 }),
        { now: () => now + 1_000 },
      );
      expect(postClearGw.handleLocalSecurityBlocksRequest("GET", "/v1/owner-security/blocks")).toEqual({
        status: 200,
        body: { items: [], clearedBefore: now },
      });
    } finally {
      await bridge?.close();
      tmp.cleanup();
    }
  });

  it("enforces 50-item cap and 7-day auto-pruning on disk reads/writes", () => {
    const tmp = makeTempDirFactory("alook-blk-bounds-");
    try {
      const dir = tmp.mkDir();
      let now = 1_760_000_000_000;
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
        now += 1_000;
        gw.gateWsCommand({ type: "bot:added", botId: `b_${i}`, name: `Bot ${i}` } as HostCommand);
      }
      const res1 = gw.handleLocalSecurityBlocksRequest("GET", "/v1/owner-security/blocks");
      const items1 = res1.body.items as OwnerSecurityBlockEvent[];
      expect(items1).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS);
      expect(items1[0]?.targetLabel).toBe("Bot 58");
      expect(items1[49]?.targetLabel).toBe("Bot 9");

      // Advance past 7-day TTL -> auto-pruned on read
      now += OWNER_SECURITY_BLOCK_TTL_MS + 10_000;
      const res2 = gw.handleLocalSecurityBlocksRequest("GET", "/v1/owner-security/blocks");
      expect(res2.body.items).toEqual([]);
    } finally {
      tmp.cleanup();
    }
  });
});
