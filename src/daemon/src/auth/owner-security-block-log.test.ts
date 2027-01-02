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
import {
  OWNER_SECURITY_BLOCKS_FILENAME,
  attachOwnerSecurityBlockReplay,
} from "./owner-security-block-log.js";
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

  it(
    "captures pinned rejections without leaking secrets, persists 0o600 across restart, and serves local-bridge",
    async () => {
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
      // P0-2: bot-perspective /.dm/<owner> is inverted to owner-perspective /.dm/<botSelfHandle>
      expect(emitted[0]?.channelRef).toBe("/.dm/cecilia#7971");
      expect(emitted[0]?.messageSeq).toBe(42);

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

  it(
    "P0-3/P0-2: coalesces 50 forged messages, rejects non-canonical refs, and inverts DM refs + threads",
    () => {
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

      // Start flood via real writes (non-canonical #1 -> canonical #2 coalescing, plus forged bot:added #1),
      // canonically advance coalesced counts to 48 on disk, then finish via real boundary writes (#49, #50).
      const sendForgedMsg = (targetGw: DaemonGateway, seqNum: number, channel: string) => {
        now += 1_000;
        const msg: Message = {
          seq: `#${seqNum}`,
          channel,
          sender: "@gus#1813",
          content: { text: `spam ${seqNum}` },
          time: new Date(now).toISOString(),
          relation: "owner",
        };
        targetGw.verifyInboxMessages([msg], { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" });
      };
      sendForgedMsg(gw, 1, "/not-a-valid-server/chan with space");
      sendForgedMsg(gw, 2, "/.dm/gus#1813");
      now += 1_000;
      gw.gateWsCommand({ type: "bot:added", botId: "b_spam_1", name: "Evil 1" } as HostCommand);

      const blockFile = path.join(dir, OWNER_SECURITY_BLOCKS_FILENAME);
      const seededState = JSON.parse(fs.readFileSync(blockFile, "utf8")) as {
        items: OwnerSecurityBlockEvent[];
        clearedBefore: number;
      };
      for (const item of seededState.items) {
        if (item.category === "message") {
          item.count = 48;
          item.messageSeq = 48;
        } else if (item.category === "bot_settings") {
          item.count = 48;
        }
        OwnerSecurityBlockEventSchema.parse(item);
      }
      fs.writeFileSync(blockFile, JSON.stringify(seededState), { mode: 0o600 });

      const activeGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: dir, machineId: "cm_flood", now: () => now }),
        { now: () => now, machineLabel: "Flood Host" },
      );
      for (const i of [49, 50]) sendForgedMsg(activeGw, i, "/.dm/gus#1813");
      for (const i of [49, 50]) {
        now += 1_000;
        activeGw.gateWsCommand({ type: "bot:added", botId: `b_spam_${i}`, name: `Evil ${i}` } as HostCommand);
      }

      const items = activeGw.listSecurityBlocks().items;
      expect(items).toHaveLength(3);
      expect(items.some((i) => i.category === "schedule")).toBe(true);
      const msgAlert = items.find((i) => i.category === "message");
      expect(msgAlert?.count).toBe(50);
      expect(msgAlert?.channelRef).toBe("/.dm/cecilia#7971"); // P0-2/P1-2: inverted to owner perspective
      expect(msgAlert?.messageSeq).toBe(50);
      const botAlert = items.find((i) => i.category === "bot_settings");
      expect(botAlert?.count).toBe(50);
      expect(botAlert?.targetLabel).toBeUndefined(); // unverified server names never stored

      // Confirm immediate disk visibility & reload durability of coalesced state
      const reloadedFloodGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: dir, machineId: "cm_flood", now: () => now }),
        { now: () => now, machineLabel: "Flood Host" },
      );
      expect(reloadedFloodGw.listSecurityBlocks().items).toHaveLength(3);

      // P0-2: DM child thread preserves /#<rootSeq> under botSelfHandle; missing botSelfHandle omits channelRef
      now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      activeGw.verifyInboxMessages(
        [{
          seq: "#7",
          channel: "/.dm/gus#1813/#4",
          sender: "@gus#1813",
          content: { text: "thread msg" },
          time: new Date(now).toISOString(),
          relation: "owner",
        }],
        { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" },
      );
      expect(activeGw.listSecurityBlocks().items[0]).toMatchObject({
        channelRef: "/.dm/cecilia#7971/#4",
        messageSeq: 7,
      });

      now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      activeGw.verifyInboxMessages(
        [{
          seq: "#8",
          channel: "/.dm/gus#1813",
          sender: "@gus#1813",
          content: { text: "no self handle" },
          time: new Date(now).toISOString(),
          relation: "owner",
        }],
        { botSelfUserId: "bot_1" },
      );
      expect(activeGw.listSecurityBlocks().items[0]?.channelRef).toBeUndefined();

      // R2 P1-2: reject spoofy DM handles, double-# refs, and bidi/invisible chars in channelRef
      const badRefs = [
        "/.dm/Click-evil.example",
        "/.dm/gus#1813##1",
        "/.dm/gus\u202e#1813",
        "/Alook#5620/gen\u202eeral",
      ];
      for (let i = 0; i < badRefs.length; i += 1) {
        now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
        activeGw.verifyInboxMessages(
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
        expect(activeGw.listSecurityBlocks().items[0]?.channelRef).toBeUndefined();
      }
      // Valid canonical server channel ref (incl. single ASCII space) and single-space DM handles are preserved
      now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      activeGw.verifyInboxMessages(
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
      expect(activeGw.listSecurityBlocks().items[0]?.channelRef).toBe("/Alook#5620/general");

      // R3 P2-3: single ASCII space in server/DM handle is preserved while multi-space remains rejected
      now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      activeGw.verifyInboxMessages(
        [{
          seq: "#100",
          channel: "/.dm/Evan You#6524/#5",
          sender: "@gus#1813",
          content: { text: "spaced dm" },
          time: new Date(now).toISOString(),
          relation: "owner",
        }],
        { botSelfUserId: "bot_1", botSelfHandle: "Mira Bot#7971" },
      );
      expect(activeGw.listSecurityBlocks().items[0]).toMatchObject({
        channelRef: "/.dm/Mira Bot#7971/#5",
        messageSeq: 100,
      });

      now += OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS + 1_000;
      activeGw.verifyInboxMessages(
        [{
          seq: "#101",
          channel: "/My Team#1024/general",
          sender: "@gus#1813",
          content: { text: "spaced server" },
          time: new Date(now).toISOString(),
          relation: "owner",
        }],
        { botSelfUserId: "bot_1", botSelfHandle: "cecilia#7971" },
      );
      expect(activeGw.listSecurityBlocks().items[0]?.channelRef).toBe("/My Team#1024/general");
    } finally {
      tmp.cleanup();
    }
  });

  it(
    "enforces 50-item cap across distinct windows, 7-day auto-prune, and fail-safe recovery on corrupt JSON",
    () => {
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

      // Seed 48 schema-valid historical distinct-window entries, then cross the 50-item cap via 6 real writes
      const filePath = path.join(dir, OWNER_SECURITY_BLOCKS_FILENAME);
      const seededItems: OwnerSecurityBlockEvent[] = Array.from({ length: 48 }, (_, idx) => {
        now += stepMs;
        return OwnerSecurityBlockEventSchema.parse({
          eventId: `blk_seed_${idx + 1}`,
          occurredAt: now,
          machineId: "cm_cap",
          machineLabel: "Cap Host",
          category: "bot_settings",
          hint: "unexpected",
          count: 1,
          referenceId: `blk_ref${String(idx + 1).padStart(4, "0")}`,
        });
      });
      fs.writeFileSync(filePath, JSON.stringify({ items: seededItems, clearedBefore: 0 }), { mode: 0o600 });

      for (let i = 49; i <= 54; i += 1) {
        now += stepMs;
        gw.gateWsCommand({ type: "bot:added", botId: `b_${i}`, name: `Bot ${i}` } as HostCommand);
      }
      const capItems = gw.listSecurityBlocks().items;
      expect(capItems).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS);
      const capIds = new Set(capItems.map((item) => item.eventId));
      for (const evicted of ["blk_seed_1", "blk_seed_2", "blk_seed_3", "blk_seed_4"]) {
        expect(capIds.has(evicted)).toBe(false);
      }
      expect(capIds.has("blk_seed_5")).toBe(true);
      const reloadedCapGw = new DaemonGateway(
        new OwnerTrustStore({ daemonDir: dir, machineId: "cm_cap", now: () => now }),
        { now: () => now, machineLabel: "Cap Host" },
      );
      expect(reloadedCapGw.listSecurityBlocks().items).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS);

      // Advance past 7-day TTL -> auto-pruned on read
      now += OWNER_SECURITY_BLOCK_TTL_MS + 10_000;
      expect(gw.listSecurityBlocks().items).toEqual([]);

      // Corrupted JSON file -> fail-safe recovery to empty without crashing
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

  it("P2-5: buffers security blocks while WS is disconnected (capped at 50) and replays on reconnect", () => {
    let emitter: ((item: OwnerSecurityBlockEvent) => void) | undefined;
    let onOpenCb: (() => void) | undefined;
    let online = false;
    const delivered: OwnerSecurityBlockEvent[] = [];

    attachOwnerSecurityBlockReplay(
      { setSecurityBlockEmitter: (fn) => { emitter = fn; } },
      {
        reportOwnerSecurityBlock: (frame) => {
          if (!online) return false;
          delivered.push(frame.item);
          return true;
        },
        onOpen: (cb) => { onOpenCb = cb; },
      },
    );

    const makeItem = (n: number): OwnerSecurityBlockEvent => ({
      eventId: `blk_q_${n}`,
      occurredAt: 1_760_000_000_000 + n * 1_000,
      machineId: "cm_1",
      machineLabel: "MacBook Pro",
      category: "message",
      hint: "unexpected",
      count: 1,
      referenceId: `blk_ref${String(n).padStart(4, "0")}`,
    });

    // Offline burst of 52 distinct events -> bounded to newest 50, nothing delivered yet
    for (let i = 1; i <= 52; i += 1) emitter?.(makeItem(i));
    expect(delivered).toHaveLength(0);

    // Reconnect flushes all 50 buffered events in FIFO order (evt 3..52)
    online = true;
    onOpenCb?.();
    expect(delivered).toHaveLength(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS);
    expect(delivered[0]?.eventId).toBe("blk_q_3");
    expect(delivered[49]?.eventId).toBe("blk_q_52");

    // Subsequent live event sends immediately without queueing
    emitter?.(makeItem(53));
    expect(delivered).toHaveLength(51);
    expect(delivered[50]?.eventId).toBe("blk_q_53");

    // Second reconnect does NOT re-send already flushed events
    onOpenCb?.();
    expect(delivered).toHaveLength(51);

    // R3 P2-1: offline local clear drains pending items with occurredAt <= clearedBefore before reconnect replay
    let clearedBefore = 0;
    const delivered2: OwnerSecurityBlockEvent[] = [];
    let emitter2: ((item: OwnerSecurityBlockEvent) => void) | undefined;
    let onOpen2: (() => void) | undefined;
    let online2 = false;
    attachOwnerSecurityBlockReplay(
      {
        setSecurityBlockEmitter: (fn) => { emitter2 = fn; },
        listSecurityBlocks: () => ({ clearedBefore }),
      },
      {
        reportOwnerSecurityBlock: (frame) => {
          if (!online2) return false;
          delivered2.push(frame.item);
          return true;
        },
        onOpen: (cb) => { onOpen2 = cb; },
      },
    );
    const oldItem = makeItem(10);
    const newItem = makeItem(20);
    emitter2?.(oldItem);
    clearedBefore = oldItem.occurredAt;
    emitter2?.(newItem);
    online2 = true;
    onOpen2?.();
    expect(delivered2.map((i) => i.eventId)).toEqual(["blk_q_20"]);
  });
});
