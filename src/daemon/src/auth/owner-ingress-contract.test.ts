import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { buildScheduleEventPrompt as buildSchedPrompt } from "@alook/shared";
import { parseAnalyticsEvent } from "@alook/shared/analytics";
import { HostCommandSchema, type HostCommand } from "../server/contract.js";
import { PROXY_ROUTE_TABLE } from "../credentials/route-policy.js";
import { OpTelemetryBuffer, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  DaemonGateway,
  HOST_COMMAND_INGRESS_POLICY,
  PROXY_OWNER_INGRESS_POLICIES,
} from "./daemon-gateway.js";
import { OwnerTrustStore } from "./owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeControlEnvelope,
  makeRevocationList,
  makeTempDirFactory,
} from "./owner-auth.test-helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");

function walkProdTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkProdTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith("-helpers.ts")) {
      out.push(full);
    }
  }
  return out;
}

function extractHostCommandTypes(): string[] {
  const types: string[] = [];
  for (const option of HostCommandSchema.options) {
    const typeField = (option as { shape?: { type?: { value?: unknown; _def?: { value?: unknown } } } }).shape?.type;
    const literal = typeField?.value ?? typeField?._def?.value;
    if (typeof literal === "string") types.push(literal);
  }
  return types.sort();
}

describe("DaemonGateway permanent anti-regression contracts", () => {
  it("classifies 100% of HostCommandSchema variants and default-denies unknown commands at runtime", () => {
    const schemaTypes = extractHostCommandTypes();
    expect(schemaTypes.length).toBeGreaterThan(20);
    expect(Object.keys(HOST_COMMAND_INGRESS_POLICY).sort()).toEqual(schemaTypes);
    expect(HOST_COMMAND_INGRESS_POLICY["local_triggers:manage"]).toBe("owner_signed_control");
    expect(HOST_COMMAND_INGRESS_POLICY["machine:tunnel_req"]).toBe("peer_e2ee_tunnel");
    expect(HOST_COMMAND_INGRESS_POLICY["diagnostics:collect"]).toBe("owner_signed_control");
    expect(HOST_COMMAND_INGRESS_POLICY["machine:update"]).toBe("owner_signed_control");
    expect(HOST_COMMAND_INGRESS_POLICY["machine:update_runtime"]).toBe("owner_signed_control");
    expect(HOST_COMMAND_INGRESS_POLICY["owner:revocation_list"]).toBe("owner_signed_control");
    expect(HOST_COMMAND_INGRESS_POLICY["sidechat:renamed"]).toBe("owner_clamped_or_filtered");

    const ingress = new DaemonGateway({ isPinned: () => true } as never);
    const denied = ingress.gateWsCommand({ type: "future:unclassified_cmd" } as never);
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.policy).toBe("unknown_denied");
      expect(denied.code).toBe("OWNER_SIG_REQUIRED");
    }

    for (const direct of [false, true] as const) {
      const gated = ingress.gateWsCommand({
        type: "agent:wake",
        agentId: "bot_1",
        launchId: `l-${String(direct)}`,
        config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        unreadNotice: {
          kind: "unread_notice",
          channel: "/srv#1/general",
          latestSeq: 9,
          channelName: "Private Title",
          direct,
        },
      } as HostCommand);
      expect(gated.ok).toBe(true);
      if (gated.ok && gated.command.type === "agent:wake") {
        expect(gated.command.unreadNotice.direct).toBe(direct);
        expect(gated.command.unreadNotice.channelName).toBe("Owner DM thread");
      }
    }
  });

  it("classifies 100% of PROXY_ROUTE_TABLE entries with required ownerIngress (no default)", () => {
    const validPolicies = new Set<string>(PROXY_OWNER_INGRESS_POLICIES);
    expect(PROXY_ROUTE_TABLE.length).toBeGreaterThan(15);
    for (const route of PROXY_ROUTE_TABLE) {
      expect(validPolicies.has(route.ownerIngress), `Route ${route.id} missing valid ownerIngress`).toBe(true);
    }

    const byId = new Map(PROXY_ROUTE_TABLE.map((r) => [r.id, r]));
    expect(byId.get("users.inbox.pull")?.ownerIngress).toBe("owner_signed_messages_inbox");
    expect(byId.get("channels.messages.read")?.ownerIngress).toBe("owner_sanitized_history");
    expect(byId.get("channels.messages.seq")?.ownerIngress).toBe("owner_sanitized_history");
    expect(byId.get("channels.messages.read")?.params).toBeTypeOf("function");
    expect(byId.get("channels.messages.seq")?.params).toBeTypeOf("function");
    expect(byId.get("messages.resolve")?.ownerIngress).toBe("owner_sanitized_history");
    expect(byId.get("users.marks")?.ownerIngress).toBe("owner_sanitized_history");
    expect(byId.get("channels.attachments.download")?.ownerIngress).toBe("public_or_self_state");
    expect(byId.get("bots.list")?.ownerIngress).toBe("public_or_self_state");

    const routePolicySrc = fs.readFileSync(path.join(SRC_ROOT, "credentials", "route-policy.ts"), "utf8");
    expect(routePolicySrc).not.toMatch(/ownerIngress\??:\s*ProxyOwnerIngressPolicy\s*=/);
    expect(routePolicySrc).not.toMatch(/ownerIngress\?:/);

    const ingress = new DaemonGateway({ isPinned: () => true } as never);
    expect(ingress.gateHttpIngress(undefined).ok).toBe(false);
    expect(ingress.gateHttpIngress({ ownerIngress: "invalid_policy" }).ok).toBe(false);
    expect(ingress.gateHttpIngress({ ownerIngress: "owner_sanitized_history" })).toEqual({
      ok: true,
      policy: "owner_sanitized_history",
    });
  });

  it("P1-3 repo-wide scan: enforces ONE DaemonGateway in create-daemon wired at WsControlChannel top", () => {
    const prodFiles = walkProdTsFiles(SRC_ROOT);
    const instantiators: string[] = [];
    const factoryCallers: string[] = [];
    const directVerifiers: string[] = [];

    for (const filePath of prodFiles) {
      const rel = path.relative(SRC_ROOT, filePath).replaceAll("\\", "/");
      const content = fs.readFileSync(filePath, "utf8");
      if (content.includes("new DaemonGateway(")) instantiators.push(rel);
      if (content.includes("createDaemonOwnerGateway(") && rel !== "auth/daemon-gateway.ts") {
        factoryCallers.push(rel);
      }
      if (content.includes("verifyRemoteTunnelPolicy(") || content.includes("new SecureDaemonIngress(")) {
        directVerifiers.push(rel);
      }
    }

    expect(instantiators).toEqual(["auth/daemon-gateway.ts"]);
    expect(factoryCallers).toEqual(["daemon/create-daemon.ts"]);
    expect(directVerifiers).toEqual([]);

    // WsControlChannel.dispatchIngressCommand MUST gate via ownerIngress.gateWsCommand BEFORE any listeners
    const wsChanSrc = fs.readFileSync(path.join(SRC_ROOT, "server", "ws-control-channel.ts"), "utf8");
    const dispatchIdx = wsChanSrc.indexOf("private async dispatchIngressCommand(");
    expect(dispatchIdx).toBeGreaterThan(-1);
    const dispatchBody = wsChanSrc.slice(dispatchIdx, dispatchIdx + 3000);
    const gateIdx = dispatchBody.indexOf("this.opts.ownerIngress.gateWsCommand(");
    const listenerIdx = dispatchBody.indexOf("this.dispatchListeners(");
    expect(gateIdx).toBeGreaterThan(-1);
    expect(listenerIdx).toBeGreaterThan(gateIdx);

    // proxy-upstream-forward MUST gate HTTP ingress, advertise capability header on inbox pull, and sanitize history
    const forwardSrc = fs.readFileSync(path.join(SRC_ROOT, "credentials", "proxy-upstream-forward.ts"), "utf8");
    expect(forwardSrc).toContain("gateHttpIngress(");
    expect(forwardSrc).toContain("OWNER_AUTH_CAPABILITY_HEADER");
    expect(forwardSrc).toContain("sanitizeHistoryJsonBody(");
    expect(forwardSrc).toContain("failClosedOnOverflow: true");
    expect(forwardSrc).toContain("ownerIngress.tagPinnedServerFields(");
    expect(forwardSrc).not.toContain("import { hasInternalMessageMarkers, tagPinnedServerFields }");

    // Bridge, proxy, ws-handlers, and tunnels MUST route via DaemonGateway with 0 fallbacks
    const bridgeSrc = fs.readFileSync(path.join(SRC_ROOT, "daemon", "local-bridge-server.ts"), "utf8");
    expect(bridgeSrc).toContain("handleLocalTrustRequest(");
    expect(bridgeSrc).not.toContain("handleLocalTrustBridgeRequest(");

    const proxySrc = fs.readFileSync(path.join(SRC_ROOT, "credentials", "credential-proxy.ts"), "utf8");
    expect(proxySrc).toContain("ownerIngress.signOutboundBotMessage(");
    expect(proxySrc).not.toContain("signOutboundBotMessageBuffer(");

    const wsHandlersSrc = fs.readFileSync(path.join(SRC_ROOT, "daemon", "daemon-ws-handlers.ts"), "utf8");
    expect(wsHandlersSrc).toContain("ownerIngress.clampImTriggers(");
    expect(wsHandlersSrc).not.toContain("clampImTriggersForPullSync(");

    const tunnelInSrc = fs.readFileSync(path.join(SRC_ROOT, "credentials", "proxy-local-computer.ts"), "utf8");
    expect(tunnelInSrc).toContain("gateTunnelIngress(");
    const tunnelOutSrc = fs.readFileSync(path.join(SRC_ROOT, "credentials", "proxy-remote-tunnel.ts"), "utf8");
    expect(tunnelOutSrc).toContain("gateTunnelEgress(");
  });

  it("V12: emits 0-PII success + latency telemetry for ws_control, schedule_event, bridge_sync, and revocation_sync", async () => {
    const tmp = makeTempDirFactory("alook-gw-telemetry-");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const dir = tmp.mkDir();
      const now = 1_750_000_000_000;
      const root = generateEd25519KeyPair();
      const store = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_tel_1", now: () => now });
      const rawEvents: DaemonOpEvent[] = [];
      const buf = new OpTelemetryBuffer();
      const gw = new DaemonGateway(store, {
        now: () => now,
        onTelemetry: (ev) => {
          rawEvents.push(ev);
          buf.record(ev);
        },
      });
      const rev0 = makeRevocationList({ root, ownerUserId: "u_1", rev: 0, revokedKeyIds: [], issuedAt: now });
      // 1. bridge_sync ok
      const bridgeRes = gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_1", ownerRootPubKey: root.pubKey, revocationList: rev0 },
      });
      expect(bridgeRes.status).toBe(200);

      // 2. ws_control ok (owner_signed_control + signed bot:updated + signed bot:removed)
      const bindEnv = makeControlEnvelope({
        signer: root, ownerUserId: "u_1", machineId: "cm_tel_1", scope: "bot:bind",
        payload: { type: "bot:added", botId: "bot_1", name: "Helper" }, iat: now,
      });
      const wsRes = gw.gateWsCommand({
        type: "bot:added", botId: "bot_1", name: "Helper", ownerAuth: bindEnv,
      } as HostCommand);
      expect(wsRes.ok).toBe(true);
      store.recordAuthorizedBot("bot_1", { name: "Helper" });
      const updEnv = makeControlEnvelope({
        signer: root, ownerUserId: "u_1", machineId: "cm_tel_1", scope: "bot:bind",
        payload: { type: "bot:updated", botId: "bot_1", name: "Helper 2" }, iat: now,
      });
      expect(gw.gateWsCommand({
        type: "bot:updated", botId: "bot_1", name: "Helper 2", ownerAuth: updEnv,
      } as HostCommand).ok).toBe(true);
      const delEnv = makeControlEnvelope({
        signer: root, ownerUserId: "u_1", machineId: "cm_tel_1", scope: "bot:delete",
        payload: { type: "bot:delete", botId: "bot_1" }, iat: now,
      });
      expect(gw.gateWsCommand({
        type: "bot:removed", botId: "bot_1", reason: "deleted", ownerAuth: delEnv,
      } as HostCommand).ok).toBe(true);

      // 3. ws_control ok (verified schedule_event)
      gw.recordAuthorizedSchedule(
        "bot_1", "ev_tel", { title: "Check", description: "Run", sourceMessageRef: "/.dm/gus#1813#1" }, true,
      );
      const schedCmd: HostCommand = {
        type: "agent:event",
        agentId: "bot_1",
        launchId: "schrun_ev_tel",
        config: { runtime: "codex-cli" } as never,
        prompt: buildSchedPrompt({
          eventId: "ev_tel", title: "Check", description: "Run", scheduledAtMs: now,
          channelRef: "/.dm/gus#1813", seq: 1, channelType: "dm",
        }),
      };
      expect(gw.gateWsCommand(schedCmd).ok).toBe(true);

      // 4. revocation_sync ok
      const rev1 = makeRevocationList({ root, ownerUserId: "u_1", rev: 1, revokedKeyIds: [], issuedAt: now + 1000 });
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ revocationList: rev1 }), { status: 200 }));
      const ctrl = gw.createRevocationSyncController({
        serverUrl: "http://127.0.0.1:9999",
        machineKey: "mk_1",
        stopSignal: new AbortController().signal,
        isStopping: () => false,
        refreshIntervalMs: 0,
        log: { info: () => {}, warn: () => {} },
      });
      ctrl.start();
      await vi.waitFor(() => expect(rawEvents.some((e) => e.name === "owner_auth.revocation_sync")).toBe(true));
      ctrl.clear();

      expect(rawEvents).toEqual([
        expect.objectContaining({ name: "owner_auth.bridge_sync", target: "/v1/owner-trust/bootstrap", outcome: "ok" }),
        expect.objectContaining({ name: "owner_auth.ws_control", target: "bot:added", outcome: "ok" }),
        expect.objectContaining({ name: "owner_auth.ws_control", target: "bot:updated", outcome: "ok" }),
        expect.objectContaining({ name: "owner_auth.ws_control", target: "bot:removed", outcome: "ok" }),
        expect.objectContaining({ name: "owner_auth.ws_control", target: "schedule_event", outcome: "ok" }),
        expect.objectContaining({ name: "owner_auth.revocation_sync", outcome: "ok" }),
      ]);
      for (const ev of rawEvents) expect(ev.durationMs).toBeGreaterThanOrEqual(0);
      const drained = buf.drain();
      expect(drained).toHaveLength(6);
      expect(drained.map((d) => [d.name, d.target, d.outcome])).toEqual([
        ["owner_auth.bridge_sync", "v1_owner-trust_bootstrap", "ok"],
        ["owner_auth.ws_control", "bot_added", "ok"],
        ["owner_auth.ws_control", "bot_updated", "ok"],
        ["owner_auth.ws_control", "bot_removed", "ok"],
        ["owner_auth.ws_control", "schedule_event", "ok"],
        ["owner_auth.revocation_sync", undefined, "ok"],
      ]);

      // V13 P2-1: Throwing telemetry callback MUST NEVER fail security verification or sync!
      const throwingGw = new DaemonGateway(store, {
        now: () => now,
        onTelemetry: () => { throw new Error("telemetry boom"); },
      });
      expect(throwingGw.gateWsCommand(schedCmd).ok).toBe(true);
      expect(throwingGw.gateWsCommand({ type: "future:unknown" } as never).ok).toBe(false);

      // #582: handleLocalTrustRequest emits 0-PII owner_auth.bridge_reject on store_unavailable/method/body/route
      const rejectEvents: DaemonOpEvent[] = [];
      const rejectBuf = new OpTelemetryBuffer();
      const onRejectTel = (ev: DaemonOpEvent) => {
        rejectEvents.push(ev);
        rejectBuf.record(ev);
      };
      const noStoreGw = new DaemonGateway(undefined, { onTelemetry: onRejectTel });
      expect(noStoreGw.handleLocalTrustRequest({
        method: "POST", pathname: "/v1/owner-trust/bootstrap", req: { headers: {} }, record: {},
      }).status).toBe(404);
      expect(noStoreGw.handleLocalTrustRequest({
        method: "POST", pathname: "/v1/owner-trust/alice@example.com", req: { headers: {} }, record: {},
      }).status).toBe(404);

      const liveRejectGw = new DaemonGateway(store, { now: () => now, onTelemetry: onRejectTel });
      expect(liveRejectGw.handleLocalTrustRequest({
        method: "POST", pathname: "/v1/owner-trust/status", req: { headers: {} }, record: {},
      }).status).toBe(404);
      expect(liveRejectGw.handleLocalTrustRequest({
        method: "GET", pathname: "/v1/owner-trust/nonexistent", req: { headers: {} },
      }).status).toBe(404);
      expect(liveRejectGw.handleLocalTrustRequest({
        method: "DELETE", pathname: "/v1/owner-trust/bootstrap", req: { headers: {} },
      }).status).toBe(404);
      expect(liveRejectGw.handleLocalTrustRequest({
        method: "POST", pathname: "/v1/owner-trust/bootstrap", req: { headers: {} },
      }).status).toBe(404);
      expect(liveRejectGw.handleLocalTrustRequest({
        method: "POST", pathname: "/v1/owner-trust/secret-user-path", req: { headers: {} }, record: {},
      }).status).toBe(404);

      const mkReject = (target: string, errorCode: string) => ({
        kind: "operation", name: "owner_auth.bridge_reject", target, outcome: "error", errorCode,
      });
      expect(rejectEvents).toEqual([
        mkReject("/v1/owner-trust/bootstrap", "store_unavailable"),
        mkReject("unknown_route", "store_unavailable"),
        mkReject("/v1/owner-trust/status", "invalid_method"),
        mkReject("unknown_route", "unknown_route"),
        mkReject("/v1/owner-trust/bootstrap", "invalid_method"),
        mkReject("/v1/owner-trust/bootstrap", "invalid_body"),
        mkReject("unknown_route", "unknown_route"),
      ]);
      const rejectDrained = rejectBuf.drain();
      expect(rejectDrained).toHaveLength(7);
      for (const ev of rejectDrained) {
        expect(parseAnalyticsEvent(ev)).not.toBeNull();
        expect(JSON.stringify(ev)).not.toContain("alice");
        expect(JSON.stringify(ev)).not.toContain("secret-user-path");
      }
    } finally {
      fetchSpy.mockRestore();
      tmp.cleanup();
    }
  });

  it("enforces replyMode signing, rejects unsigned widening, and supports N<->N+1 ask_first", () => {
    const tmp = makeTempDirFactory("alook-gw-replymode-");
    try {
      const dir = tmp.mkDir();
      const now = 1_750_000_000_000;
      const root = generateEd25519KeyPair();
      const store = new OwnerTrustStore({ daemonDir: dir, machineId: "cm_rm_1", now: () => now });
      const gw = new DaemonGateway(store, { now: () => now });
      const rev0 = makeRevocationList({ root, ownerUserId: "u_1", rev: 0, revokedKeyIds: [], issuedAt: now });
      expect(gw.handleLocalTrustRequest({
        method: "POST",
        pathname: "/v1/owner-trust/bootstrap",
        req: { headers: {} },
        record: { ownerUserId: "u_1", ownerRootPubKey: root.pubKey, revocationList: rev0 },
      }).status).toBe(200);

      // 1. Signed create with replyMode="read_only" succeeds
      const createPayload = {
        type: "im:config_sync" as const,
        botId: "bot_1",
        triggerId: "tr_gm_1",
        provider: "gmail" as const,
        action: "upsert" as const,
        name: "Gmail",
        enabled: true,
        accessPolicy: "allowlist" as const,
        allowedSenders: ["alice@example.com"],
        instruction: "",
        accountEmail: "owner@gmail.com",
        folderOrLabel: "INBOX",
        outboundPolicy: "approval_required" as const,
        replyMode: "read_only" as const,
        readScope: "allowed_senders" as const,
      };
      const createEnv = makeControlEnvelope({
        signer: root, ownerUserId: "u_1", machineId: "cm_rm_1", scope: "im:policy",
        payload: createPayload, iat: now,
      });
      expect(gw.gateWsCommand({ ...createPayload, ownerAuth: createEnv } as HostCommand).ok).toBe(true);
      gw.recordAuthorizedImPolicy({
        triggerId: "tr_gm_1", botId: "bot_1", provider: "gmail", name: "Gmail", enabled: true,
        accessPolicy: "allowlist", allowedSenders: ["alice@example.com"], instruction: "",
        accountEmail: "owner@gmail.com", folderOrLabel: "INBOX",
        outboundPolicy: "approval_required", replyMode: "read_only", readScope: "allowed_senders",
      });

      // 2. Unsigned widening (read_only -> draft_only OR omitting replyMode which defaults to ask_first) is REJECTED
      expect(gw.gateWsCommand({ ...createPayload, replyMode: "draft_only" } as HostCommand).ok).toBe(false);
      const { replyMode: _omitted, ...omittedReplyCmd } = createPayload;
      expect(gw.gateWsCommand(omittedReplyCmd as HostCommand).ok).toBe(false);

      // 3. Ceiling clamp enforces read_only even when incoming pull-sync trigger omits replyMode (undefined)
      const [clamped] = gw.clampImTriggers([{
        triggerId: "tr_gm_1", botId: "bot_1", provider: "gmail", name: "Gmail", enabled: true,
        accessPolicy: "allowlist", allowedSenders: ["alice@example.com"], instruction: "",
        accountEmail: "owner@gmail.com", folderOrLabel: "INBOX",
        outboundPolicy: "approval_required", readScope: "allowed_senders",
      }]);
      expect(clamped?.replyMode).toBe("read_only");

      // 4. Signed widening to ask_first verifies against N client signature omitting default replyMode="ask_first"
      const legacySigEnv = makeControlEnvelope({
        signer: root, ownerUserId: "u_1", machineId: "cm_rm_1", scope: "im:policy",
        payload: omittedReplyCmd, iat: now + 1000,
      });
      expect(
        gw.gateWsCommand({ ...createPayload, replyMode: "ask_first", ownerAuth: legacySigEnv } as HostCommand).ok,
      ).toBe(true);
    } finally {
      tmp.cleanup();
    }
  });
});
