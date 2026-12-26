import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  getBuiltinBackendCapabilities,
  type BackendCapabilities,
  type BackendProbe,
} from "@alook/agent-driver";
import { projectMachineBackends, projectModelOptions, type RuntimeReasoningCatalog } from "@alook/shared";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "./credential-proxy.js";
import {
  matchProxyRoute,
  PROXY_ROUTE_TABLE,
  resolveProxyAuditOperation,
  resolveProxyCapability,
} from "./route-policy.js";
import { pipeJsonResponse } from "./json-response-pipeline.js";
import { LocalMachineService } from "../daemon/local-machine-service.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { PiiStore } from "../pii/store.js";
import type { HostRuntimeModelsFrame } from "../server/contract.js";
import { AgentRouter } from "../manager/agent-router.js";

const REAL_KEY = "crk_step1_test_key";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{ url: string; seen: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }>; close: () => Promise<void> }> {
  const seen: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers });
      void handler(req, res, Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${addr.port}`, seen, close };
}

describe("Step 1.1: Declarative PROXY_ROUTE_TABLE fail-closed invariants", () => {
  it("declares an exhaustive locality on every route and removes stale nap audit dead-code", () => {
    const allowedKinds = new Set(["denied", "local_only", "local_first", "cloud_only"]);
    expect(PROXY_ROUTE_TABLE.length).toBeGreaterThan(20);
    for (const spec of PROXY_ROUTE_TABLE) {
      expect(allowedKinds.has(spec.locality.kind)).toBe(true);
    }
    expect(resolveProxyAuditOperation("/api/community/bots/me/nap", "POST")).toBeNull();
  });

  it("resolves method-scoped audit operations, invalid percent-encoding, and unmatched routes", () => {
    expect(resolveProxyAuditOperation("/api/community/channels/ch_1/members", "GET")).toBe("channelMember");
    expect(resolveProxyAuditOperation("/api/community/channels/ch_1/members/self", "DELETE")).toBeNull();
    expect(resolveProxyAuditOperation("/api/community/messages/m_1/properties", "GET")).toBe("messagePropertyList");
    expect(resolveProxyAuditOperation("/api/community/messages/m_1/properties", "PUT")).toBe("messagePropertySet");
    expect(resolveProxyAuditOperation("/api/community/messages/m_1/properties", "DELETE")).toBe(
      "messagePropertyRemove",
    );
    expect(resolveProxyAuditOperation("/api/community/users/me/profile", "GET")).toBeNull();
    expect(resolveProxyAuditOperation("/api/community/users/me/profile", "PATCH")).toBe("profileBioUpdate");
    expect(resolveProxyAuditOperation("/api/community/schedule/events", "GET")).toBe("scheduleList");
    expect(resolveProxyAuditOperation("/api/community/schedule/events", "POST")).toBe("scheduleCreate");
    expect(resolveProxyAuditOperation("/api/community/schedule/events/ev_1", "GET")).toBe("scheduleGet");
    expect(resolveProxyAuditOperation("/api/community/schedule/events/ev_1", "PATCH")).toBe("scheduleUpdate");
    expect(resolveProxyAuditOperation("/api/community/schedule/events/ev_1", "DELETE")).toBe("scheduleDelete");
    expect(resolveProxyAuditOperation("/not-an-api-route")).toBeNull();
    expect(resolveProxyCapability("GET", "/not-an-api-route")).toBeUndefined();
    expect(matchProxyRoute("POST", "/api/community/channels/%E0%A4%A/messages")?.params).toEqual({
      channelId: "%E0%A4%A",
    });
  });

  it("fails closed on unlisted /api/* and /__alook/local/* (404), nap (410), bots/:id/pii (403), and non-allowed /machines/* (403)", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const proxy: RunningProxy = await startCredentialProxy(broker);
    cleanups.push(() => proxy.close());
    const reg = broker.mint("bot-1", "launch-1", ["read", "send", "attach", "server", "friend", "profile"], REAL_KEY);
    const headers = { authorization: `Bearer ${reg.voucher}` };

    for (const unlistedPath of [
      "/api",
      "/api/unknown",
      "/api/community/unknown-door",
      "/api/community/channels/c1/unknown-sub",
      "/__alook/local/unknown",
      "/__alook/local/secret",
    ]) {
      const res = await fetch(`${proxy.url}${unlistedPath}`, { method: "GET", headers });
      expect(res.status, unlistedPath).toBe(404);
    }

    const napRes = await fetch(`${proxy.url}/api/community/bots/me/nap`, { method: "POST", headers });
    expect(napRes.status).toBe(410);
    expect(await napRes.json()).toMatchObject({ code: "command_removed" });

    const piiRes = await fetch(`${proxy.url}/api/community/bots/bot-2/pii`, { method: "POST", headers });
    expect(piiRes.status).toBe(403);
    expect(await piiRes.json()).toMatchObject({ code: "forbidden" });

    for (const [method, p] of [
      ["DELETE", "/api/community/machines/m1"],
      ["POST", "/api/community/machines"],
      ["PATCH", "/api/community/machines/m1"],
      ["POST", "/api/community/machines/m1/restart"],
      ["GET", "/api/community/machines/m1/keys"],
    ] as const) {
      const res = await fetch(`${proxy.url}${p}`, { method, headers });
      expect(res.status, `${method} ${p}`).toBe(403);
    }

    expect(upstream.seen).toEqual([]);
  });
});

describe("Step 1.2: Composable JsonResponsePipeline", () => {
  it("enforces local PII blocking on message send and composes syncChannelFollow on mark property mutations while stripping internal follow delta", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-pii-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const piiStore = new PiiStore(path.join(dir, "state"));
    cleanups.push(() => piiStore.close());

    const upstream = await startMockUpstream((req, res) => {
      res.writeHead(200, { "content-type": "application/json", etag: '"weak-etag"' });
      if (req.url?.includes("/properties")) {
        res.end(
          JSON.stringify({
            type: "mark",
            value: true,
            following: true,
            changed: true,
            updatedAt: "2026-12-10T06:00:00.000Z",
            otherBotMarks: [],
            follow: {
              state: "following",
              channelId: "ch_internal_1",
              channel: "/team#1234/general",
              resetBackoff: true,
              markRefs: ["/team#1234/general#42"],
            },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          state: "sent",
          message: { channel: "/team#1234/general", seq: "#42" },
        }),
      );
    });
    const followSpy = vi.fn();
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url, voucherDir: path.join(dir, "vouchers") });
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        pii: piiStore,
        follow: {
          applyMutation: followSpy,
        },
      },
    });
    cleanups.push(() => proxy.close());
    const reg = broker.mint("bot-a", "launch-a", ["send", "read"], REAL_KEY);

    const blockedResponse = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: "/team#1234/general",
        content: { text: "Contact alice@example.com ASAP" },
      }),
    });

    expect(blockedResponse.status).toBe(422);
    const blockedJson = (await blockedResponse.json()) as Record<string, unknown>;
    expect(blockedJson).toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
    });
    expect(String(blockedJson.hint)).toContain("owner's 1:1 DM");

    const response = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: "/team#1234/general",
        content: { text: "All clear, proceeding with the task." },
      }),
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, unknown>;
    expect(json).toEqual({
      state: "sent",
      message: { channel: "/team#1234/general", seq: "#42" },
    });

    const markResponse = await fetch(`${proxy.url}/api/community/messages/resolve/properties`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        channel: "/team#1234/general",
        seq: 42,
        property: { type: "mark", value: true },
      }),
    });
    expect(markResponse.status).toBe(200);
    expect(await markResponse.json()).toEqual({
      type: "mark",
      value: true,
      following: true,
      changed: true,
      updatedAt: "2026-12-10T06:00:00.000Z",
      otherBotMarks: [],
    });
    expect(followSpy).toHaveBeenCalledExactlyOnceWith({
      agentId: "bot-a",
      state: "following",
      channelId: "ch_internal_1",
      channel: "/team#1234/general",
      resetBackoff: true,
      markRefs: ["/team#1234/general#42"],
    });
  });

  it("streams payloads above 64 KiB safely without truncating", async () => {
    const bigPayload = JSON.stringify({ state: "sent", pad: "x".repeat(80_000) });
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(bigPayload);
    });
    const relay = http.createServer((_req, res) => {
      http.get(upstream.url, (upstreamRes) => {
        pipeJsonResponse(upstreamRes, res, {
          transforms: [
            (ctx) => {
              ctx.body.mutated = true;
              ctx.bodyModified = true;
            },
          ],
        });
      });
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => relay.close(() => resolve())));
    const relayAddr = relay.address() as { port: number };

    const res = await fetch(`http://127.0.0.1:${relayAddr.port}/`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toBe(bigPayload);
  });
});

describe("Step 1.3: Self-machine local_first routes via shared LocalMachineService", () => {
  const sampleCatalog = (modelId: string): RuntimeReasoningCatalog => ({
    updateMode: "live_next_turn",
    catalogOrigin: "native_report",
    defaultModelId: modelId,
    models: [
      {
        id: modelId,
        displayName: `Display ${modelId}`,
        supportedReasoningEfforts: [{ value: "high" }],
        defaultReasoningEffort: "high",
      },
    ],
  });

  it("handles self-machine GET /machines/:id, GET /models, and POST /discover-models locally with zero cloud calls, 5m TTL, refresh: true, async reportRuntimeModels, and cloud fallback for other machines", async () => {
    let nowMs = 1_700_000_000_000;
    const discoveredFrames: HostRuntimeModelsFrame[] = [];
    let probeCalls = 0;
    const discoverModels = vi.fn(async (runtimeId: string) => {
      probeCalls += 1;
      return {
        status: "healthy" as const,
        capabilities: getBuiltinBackendCapabilities("codex-app"),
        reasoning: sampleCatalog(`${runtimeId}-model-v${probeCalls}`),
      };
    });

    const machineService = new LocalMachineService({
      machineId: "mach_self",
      runtimeReport: [
        { id: "codex", status: "healthy", version: "0.0" },
        { id: "codex-app", status: "healthy", version: "1.5", reasoning: sampleCatalog("initial-model") },
        { id: "opencode", status: "healthy", version: "0.9" },
      ],
      discoverModels,
      reportRuntimeModels: (frame) => discoveredFrames.push(frame),
      now: () => nowMs,
    });

    const upstream = await startMockUpstream((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ fromCloud: true, path: req.url }));
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        machineId: "mach_self",
        machine: machineService,
      },
    });
    cleanups.push(() => proxy.close());
    const reg = broker.mint("bot-1", "launch-1", ["read"], REAL_KEY);
    const headers = { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    // 1. GET /machines/:selfId -> byte-identical projectMachineBackends, 0 cloud calls
    const infoRes = await fetch(`${proxy.url}/api/community/machines/mach_self`, { headers });
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toEqual({
      machineId: "mach_self",
      status: "online",
      backends: projectMachineBackends([
        { id: "codex", status: "healthy", version: "0.0" },
        { id: "codex-app", status: "healthy", version: "1.5", reasoning: sampleCatalog("initial-model") },
        { id: "opencode", status: "healthy", version: "0.9" },
      ]),
    });

    // 2. GET /machines/:selfId/models?backend=codex-app -> byte-identical projectModelOptions
    const modelsRes = await fetch(`${proxy.url}/api/community/machines/mach_self/models?backend=codex-app&model=initial-model`, { headers });
    expect(modelsRes.status).toBe(200);
    const modelsJson = (await modelsRes.json()) as Record<string, unknown>;
    const expectedModels = projectModelOptions(
      "mach_self",
      { id: "codex-app", reasoning: sampleCatalog("initial-model") },
      "initial-model",
    );
    expect({ ...modelsJson, readAt: "FIXED" }).toEqual({ ...expectedModels, readAt: "FIXED" });

    // Unknown backend -> 404 BACKEND_NOT_FOUND
    const missingBackendRes = await fetch(`${proxy.url}/api/community/machines/mach_self/models?backend=missing`, { headers });
    expect(missingBackendRes.status).toBe(404);
    expect(await missingBackendRes.json()).toEqual({
      error: "backend not found",
      code: "BACKEND_NOT_FOUND",
      machineId: "mach_self",
      backendId: "missing",
    });

    // Unknown runtime on discover-models -> 400 BACKEND_NOT_FOUND with plain AI agent copy
    const missingDiscoverRes = await fetch(`${proxy.url}/api/community/machines/mach_self/discover-models?wait=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "req-missing", runtimeId: "missing" }),
    });
    expect(missingDiscoverRes.status).toBe(400);
    expect(await missingDiscoverRes.json()).toEqual({
      error: "AI agent not found on this machine.",
      code: "BACKEND_NOT_FOUND",
      machineId: "mach_self",
    });

    // 3. POST /machines/:selfId/discover-models?wait=1 -> fresh discovery + async reportRuntimeModels
    const disc1 = await fetch(`${proxy.url}/api/community/machines/mach_self/discover-models?wait=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "req-1", runtimeId: "codex-app" }),
    });
    expect(disc1.status).toBe(200);
    const disc1Json = (await disc1.json()) as Record<string, unknown>;
    expect(disc1Json).toMatchObject({
      machineId: "mach_self",
      backendId: "codex-app",
      source: "fresh_discovery",
      observedAt: new Date(nowMs).toISOString(),
      requestId: "req-1",
      defaultModelId: "codex-app-model-v1",
    });
    expect(discoverModels).toHaveBeenCalledTimes(1);
    expect(discoveredFrames).toHaveLength(1);
    expect(discoveredFrames[0]).toMatchObject({
      type: "runtime_models",
      requestId: "req-1",
      runtimeId: "codex-app",
      result: { status: "complete" },
    });

    // 4. Within 5m TTL -> cached_report without re-probing or emitting duplicate sync
    nowMs += 60_000;
    const disc2 = await fetch(`${proxy.url}/api/community/machines/mach_self/discover-models?wait=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "req-2", runtimeId: "codex-app" }),
    });
    expect(disc2.status).toBe(200);
    expect(await disc2.json()).toMatchObject({
      source: "cached_report",
      requestId: "req-2",
      defaultModelId: "codex-app-model-v1",
    });
    expect(discoverModels).toHaveBeenCalledTimes(1);
    expect(discoveredFrames).toHaveLength(1);

    // 5. refresh: true -> bypasses 5m TTL, re-probes, and emits async reportRuntimeModels
    const disc3 = await fetch(`${proxy.url}/api/community/machines/mach_self/discover-models?wait=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "req-3", runtimeId: "codex-app", refresh: true }),
    });
    expect(disc3.status).toBe(200);
    expect(await disc3.json()).toMatchObject({
      source: "fresh_discovery",
      observedAt: new Date(nowMs).toISOString(),
      requestId: "req-3",
      defaultModelId: "codex-app-model-v2",
    });
    expect(discoverModels).toHaveBeenCalledTimes(2);
    expect(discoveredFrames).toHaveLength(2);

    // 6. TTL expired (>= 5m) -> fresh discovery again
    nowMs += 5 * 60_000;
    const disc4 = await fetch(`${proxy.url}/api/community/machines/mach_self/discover-models?wait=1`, {
      method: "POST",
      headers,
      body: JSON.stringify({ requestId: "req-4", runtimeId: "codex-app" }),
    });
    expect(disc4.status).toBe(200);
    expect(await disc4.json()).toMatchObject({
      source: "fresh_discovery",
      defaultModelId: "codex-app-model-v3",
    });
    expect(discoverModels).toHaveBeenCalledTimes(3);

    // Zero upstream cloud requests for all self-machine calls!
    expect(upstream.seen).toEqual([]);

    // 7. Other machineId falls back to cloud cleanly
    const otherRes = await fetch(`${proxy.url}/api/community/machines/mach_other`, { headers });
    expect(otherRes.status).toBe(200);
    expect(await otherRes.json()).toEqual({ fromCloud: true, path: "/api/community/machines/mach_other" });
    expect(upstream.seen).toHaveLength(1);
  });

  it("falls back to cloud when machineId is unset and shares in-flight discovery dedup between WS AgentRouter and HTTP proxy", async () => {
    let resolveProbe!: (v: BackendProbe<BackendCapabilities>) => void;
    const discoverModels = vi.fn(
      () =>
        new Promise<BackendProbe<BackendCapabilities>>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    // Part A: unset machineId -> falls back to cloud
    const upstream = await startMockUpstream((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ fromCloud: true, path: req.url }));
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const noIdProxy = await startCredentialProxy(broker, {
      localServices: {
        machine: new LocalMachineService({
          runtimeReport: [{ id: "codex-app", status: "healthy" }],
          discoverModels,
        }),
      },
    });
    cleanups.push(() => noIdProxy.close());
    const regNoId = broker.mint("bot-1", "l1", ["read"], REAL_KEY);
    const cloudFallback = await fetch(`${noIdProxy.url}/api/community/machines/mach_any`, {
      headers: { authorization: `Bearer ${regNoId.voucher}` },
    });
    expect(await cloudFallback.json()).toEqual({ fromCloud: true, path: "/api/community/machines/mach_any" });
    expect(upstream.seen).toHaveLength(1);

    // Part B: shared LocalMachineService dedups concurrent WS + HTTP discovery
    const sharedMachine = new LocalMachineService({
      machineId: "mach_shared",
      runtimeReport: [{ id: "codex-app", status: "healthy" }],
      discoverModels,
    });
    const wsFrames: HostRuntimeModelsFrame[] = [];
    let onCmd!: (cmd: unknown) => void | Promise<void>;
    const router = new AgentRouter({
      manager: {
        liveSessionReports: () => [],
        liveAgentActivities: () => [],
      } as never,
      channel: {
        onCommand: (cb: (cmd: unknown) => void | Promise<void>) => {
          onCmd = cb;
        },
        reportReady: async () => {},
        reportRuntimeModels: (frame: HostRuntimeModelsFrame) => wsFrames.push(frame),
      } as never,
      runtimeReport: [{ id: "codex-app", status: "healthy" }],
      machineService: sharedMachine,
    });
    await router.start();

    const sharedProxy = await startCredentialProxy(broker, {
      localServices: { machineId: "mach_shared", machine: sharedMachine },
    });
    cleanups.push(() => sharedProxy.close());
    const regShared = broker.mint("bot-2", "l2", ["read"], REAL_KEY);

    const httpReq = fetch(`${sharedProxy.url}/api/community/machines/mach_shared/discover-models?wait=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${regShared.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "http-req", runtimeId: "codex-app" }),
    });
    const wsPromise = onCmd({ type: "runtime:discover_models", requestId: "ws-req", runtimeId: "codex-app" });

    await vi.waitFor(() => expect(discoverModels).toHaveBeenCalledTimes(1));
    resolveProbe({
      status: "healthy",
      capabilities: getBuiltinBackendCapabilities("codex-app"),
      reasoning: sampleCatalog("deduped-model"),
    });

    const [httpRes] = await Promise.all([httpReq, wsPromise]);
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toMatchObject({ defaultModelId: "deduped-model" });
    expect(wsFrames).toHaveLength(1);
    expect(wsFrames[0]).toMatchObject({ requestId: "ws-req", result: { status: "complete" } });
    expect(discoverModels).toHaveBeenCalledTimes(1);
  });
});

describe("Step 1.4: LocalSelfUploadCache + ext_wx_* zero-download + ACL isolation + pooled miss", () => {
  it("hits LocalSelfUploadCache on ext_wx_* self-uploads with zero R2 download, isolates cross-bot access, keeps GET /attachments cloud_only, and uses pooled upstream on miss", async () => {
    const remoteSockets = new Set<string>();
    const upstream = await startMockUpstream((req, res) => {
      remoteSockets.add(`${req.socket.remoteAddress}:${req.socket.remotePort}`);
      if (req.method === "POST" && req.url?.startsWith("/api/community/channels/resolve/attachments")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "att_self_1",
            filename: "report.png",
            contentType: "image/png",
            size: 11,
            hasThumbnail: false,
          }),
        );
        return;
      }
      if (
        req.method === "GET"
        && (req.url === "/api/community/channels/resolve/attachments/att_self_1"
          || req.url === "/api/community/channels/resolve/attachments/att_self_1?purpose=external_send")
      ) {
        res.writeHead(200, {
          "content-type": "image/png",
          "x-alook-filename": encodeURIComponent("from-r2.png"),
        });
        res.end(Buffer.from("FROM_R2_BYTES"));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    const selfUploads = new LocalSelfUploadCache();
    const receivedExternalSends: Array<{
      agentId: string;
      externalRef: string;
      text: string;
      attachments?: Array<{ filename: string; contentType: string; data: string }>;
    }> = [];

    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        selfUploads,
        pii: {
          filterWithResult: async (_botId, text) => ({ text, triggeredFilters: [] }),
          local: async () => ({ revision: 0, plugins: [] }),
        },
        im: {
          sendExternalReply: async ({ agentId, externalRef, text, attachments }) => {
            receivedExternalSends.push({
              agentId,
              externalRef,
              text,
              attachments: attachments?.map((a) => ({
                filename: a.filename,
                contentType: a.contentType,
                data: Buffer.from(a.bytes).toString("utf8"),
              })),
            });
            return {
              ok: true,
              response: { state: "sent", externalRef, platform: "wechat", messageId: "wx_1" },
            };
          },
        },
      },
    });
    cleanups.push(() => proxy.close());

    const botA = broker.mint("bot-a", "la", ["attach", "send", "read"], REAL_KEY);
    const botB = broker.mint("bot-b", "lb", ["attach", "send", "read"], REAL_KEY);

    // 1. Bot A uploads an attachment via canonical multipart POST
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("HELLO_IMAGE")], { type: "image/png" }), "report.png");
    const uploadRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${botA.voucher}` },
      body: form,
    });
    expect(uploadRes.status).toBe(200);
    expect(await uploadRes.json()).toMatchObject({ id: "att_self_1" });
    expect(upstream.seen.filter((r) => r.method === "GET")).toHaveLength(0);

    // 2. Bot A sends ext_wx_* with att_self_1 -> hits LocalSelfUploadCache, ZERO R2 GET!
    const wxSendA = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: { authorization: `Bearer ${botA.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: "ext_wx_chat_1", text: "Here it is", attachments: ["att_self_1"] }),
    });
    expect(wxSendA.status).toBe(200);
    expect(upstream.seen.filter((r) => r.method === "GET")).toHaveLength(0);
    expect(receivedExternalSends[0]).toEqual({
      agentId: "bot-a",
      externalRef: "ext_wx_chat_1",
      text: "Here it is",
      attachments: [{ filename: "report.png", contentType: "image/png", data: "HELLO_IMAGE" }],
    });

    // 3. Bot B CANNOT read Bot A's cached upload -> misses cache and fetches via pooled upstreamAgent (not bare fetch)
    const bareFetchSpy = vi.spyOn(globalThis, "fetch");
    const wxSendB = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: { authorization: `Bearer ${botB.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: "ext_wx_chat_2", text: "Other bot", attachments: ["att_self_1"] }),
    });
    expect(wxSendB.status).toBe(200);
    // Only our own test client called globalThis.fetch once; proxy did NOT call globalThis.fetch for upstream R2 download!
    expect(bareFetchSpy).toHaveBeenCalledTimes(1);
    expect(upstream.seen.filter((r) => r.method === "GET")).toHaveLength(1);
    expect(upstream.seen.at(-1)?.headers.connection).toBe("keep-alive");
    expect(receivedExternalSends[1]).toEqual({
      agentId: "bot-b",
      externalRef: "ext_wx_chat_2",
      text: "Other bot",
      attachments: [{ filename: "from-r2.png", contentType: "image/png", data: "FROM_R2_BYTES" }],
    });

    // 4. Direct GET /attachments/:id remains strictly cloud_only even for Bot A
    const directDownload = await fetch(`${proxy.url}/api/community/channels/resolve/attachments/att_self_1`, {
      method: "GET",
      headers: { authorization: `Bearer ${botA.voucher}` },
    });
    expect(directDownload.status).toBe(200);
    expect(await directDownload.text()).toBe("FROM_R2_BYTES");
    expect(upstream.seen.filter((r) => r.method === "GET")).toHaveLength(2);
    // Pooled keep-alive socket reused across upload, pooled miss fetch, and direct download
    expect(remoteSockets.size).toBe(1);
  });

  it("enforces TTL, maxEntries, and maxTotalBytes caps on LocalSelfUploadCache", () => {
    let now = 1_000;
    const cache = new LocalSelfUploadCache({
      ttlMs: 5_000,
      maxEntries: 2,
      maxTotalBytes: 10,
      maxEntryBytes: 8,
      now: () => now,
    });

    expect(cache.set("a", "1", { bytes: new Uint8Array(4), filename: "1", contentType: "text/plain", size: 4 })).toBe(true);
    expect(cache.set("a", "2", { bytes: new Uint8Array(4), filename: "2", contentType: "text/plain", size: 4 })).toBe(true);
    // Exceeds maxEntries -> evicts "1"
    expect(cache.set("a", "3", { bytes: new Uint8Array(4), filename: "3", contentType: "text/plain", size: 4 })).toBe(true);
    expect(cache.get("a", "1")).toBeNull();
    expect(cache.get("a", "2")).not.toBeNull();
    expect(cache.get("b", "2")).toBeNull();

    // Exceeds maxTotalBytes (4 + 7 > 10) -> evicts oldest until fits
    expect(cache.set("a", "4", { bytes: new Uint8Array(7), filename: "4", contentType: "text/plain", size: 7 })).toBe(true);
    expect(cache.bytes).toBe(7);

    // TTL expiry
    now += 5_000;
    expect(cache.get("a", "4")).toBeNull();
    expect(cache.size).toBe(0);
  });
});
