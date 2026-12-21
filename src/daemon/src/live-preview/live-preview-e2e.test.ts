import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  LIVE_PREVIEW_MAX_WS_FRAME_BYTES,
  LIVE_PREVIEW_WS_CHUNK_B64_CHARS,
  LivePreviewHttpResChunkFrameSchema,
  LivePreviewHttpResFrameSchema,
  guardInternalWorkerHttpRequest,
  type LivePreviewHostCommand,
  type LivePreviewUplinkFrame,
} from "@alook/shared";
import { handleStaticPageHostRequest } from "../../../page-host/src/static-host.mjs";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "../credentials/index.js";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import { collectDynamicBlockedPorts, isLivePreviewError, LivePreviewHost } from "./live-preview-host.js";

const SERVICE_KEY = "test-live-preview-e2e-service-key-32bytes-ok";
const INTERNAL_TOKEN = "test-live-preview-internal-worker-token";
const OWNER_ID = "user_owner_1";
const NON_OWNER_ID = "user_stranger_2";
const MACHINE_ID = "cm_test_machine_1";
const DO_NAME = "0123456789abcdef0123456789abcdef";

function createTestLocalApp(host: "127.0.0.1" | "::1" = "127.0.0.1") {
  let counter = 0;
  const largePayload = Buffer.alloc(450 * 1024);
  for (let i = 0; i < largePayload.byteLength; i += 1) largePayload[i] = i % 251;
  const largeSha256 = createHash("sha256").update(largePayload).digest("hex");
  const openSseTimers = new Set<ReturnType<typeof setInterval>>();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Access-Control-Allow-Origin", "https://art-evil.alook.page");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Service-Worker-Allowed", "/");
      res.setHeader("Set-Cookie", ["app_sess=session_xyz; Domain=.alook.page; Path=/", "__Host-alook_lp=forged; Path=/"]);
      res.end(`<!doctype html><html><body><h1>Live Preview</h1><span id="val">${counter}</span></body></html>`);
      return;
    }
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/headers") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          method: req.method,
          host: req.headers.host,
          origin: req.headers.origin ?? null,
          referer: req.headers.referer ?? null,
          xfHost: req.headers["x-forwarded-host"] ?? null,
          xfProto: req.headers["x-forwarded-proto"] ?? null,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/counter") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { delta?: number };
        counter += Number(body.delta ?? 1);
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ count: counter, receivedCookie: req.headers.cookie ?? null }));
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/sha256") {
      const hash = createHash("sha256");
      let size = 0;
      req.on("data", (chunk: Buffer) => { size += chunk.byteLength; hash.update(chunk); });
      req.on("end", () => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ size, sha256: hash.digest("hex") }));
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/early-close") {
      req.socket.destroy();
      return;
    }
    if (req.method === "GET" && url.pathname === "/large.bin") {
      res.setHeader("Content-Type", "application/octet-stream");
      res.end(largePayload);
      return;
    }
    if (req.method === "GET" && url.pathname === "/huge.bin") {
      res.setHeader("Content-Type", "application/octet-stream");
      const chunk = Buffer.alloc(256 * 1024, 0x42);
      for (let i = 0; i < 18; i += 1) res.write(chunk);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/oversized-headers") {
      for (let i = 0; i < 12; i += 1) res.setHeader(`X-Big-${i}`, "v".repeat(6000));
      res.end("too many headers");
      return;
    }
    if (req.method === "GET" && url.pathname === "/medium-headers") {
      for (let i = 0; i < 4; i += 1) res.setHeader(`X-Med-${i}`, "m".repeat(6000));
      res.setHeader("Content-Type", "text/plain");
      res.end("head-body-split-ok");
      return;
    }
    if (req.method === "GET" && url.pathname === "/sse") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write("data: ping\n\n");
      const iv = setInterval(() => { if (!res.destroyed) res.write("data: ping\n\n"); }, 50);
      openSseTimers.add(iv);
      res.on("close", () => { clearInterval(iv); openSseTimers.delete(iv); });
      return;
    }
    if (req.method === "DELETE" && url.pathname === "/no-content") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/redirect-local") {
      res.statusCode = 302;
      res.setHeader("Location", `http://127.0.0.1:${(server.address() as { port: number }).port}/welcome?ok=1`);
      res.end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/redirect-ssrf") {
      res.statusCode = 302;
      res.setHeader("Location", "http://169.254.169.254/latest/meta-data/");
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });

  return {
    largeSha256,
    largeSize: largePayload.byteLength,
    start: async () => {
      await new Promise<void>((r) => server.listen(0, host, r));
      return (server.address() as { port: number }).port;
    },
    close: () => {
      for (const iv of openSseTimers) clearInterval(iv);
      openSseTimers.clear();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

interface LocalRelayPending {
  port: number;
  resolve: (res: Response) => void;
  controller?: ReadableStreamDefaultController<Uint8Array>;
  settled: boolean;
}

function createInProcessRelay(ownerUserId: string, opts?: { quotaLimit?: number; ownedPages?: number; onCommand?: (cmd: LivePreviewHostCommand) => void }) {
  const previews = new Map<string, { ownerUserId: string; port: number; title: string; expiresAt: number }>();
  const closedIds = new Set<string>();
  const jtis = new Set<string>();
  const pending = new Map<string, LocalRelayPending>();
  let onCommand = opts?.onCommand;

  const handleUplink = (frame: LivePreviewUplinkFrame) => {
    if (frame.type === "live_preview:register") {
      const samePortId = [...previews.entries()].find(([id, p]) => p.port === frame.port && id !== frame.previewId)?.[0];
      if (!previews.has(frame.previewId) && !samePortId && opts?.quotaLimit !== undefined) {
        const used = (opts.ownedPages ?? 0) + previews.size;
        if (used >= opts.quotaLimit) {
          onCommand?.({
            type: "live_preview:register_result",
            previewId: frame.previewId,
            ok: false,
            status: 409,
            code: "PAGE_LIMIT_REACHED",
            error: `Page limit reached (${used}/${opts.quotaLimit}). Close an active Live Preview or delete an existing Page first.`,
          });
          return;
        }
      }
      if (samePortId) {
        previews.delete(samePortId);
        closedIds.add(samePortId);
      }
      closedIds.delete(frame.previewId);
      previews.set(frame.previewId, { ownerUserId, port: frame.port, title: frame.title, expiresAt: frame.expiresAt });
      onCommand?.({ type: "live_preview:register_result", previewId: frame.previewId, ok: true });
      return;
    }
    if (frame.type === "live_preview:close") {
      if (previews.delete(frame.previewId)) closedIds.add(frame.previewId);
      return;
    }
    if (frame.type === "live_preview:http_res") {
      const parsed = LivePreviewHttpResFrameSchema.safeParse(frame);
      const entry = pending.get(frame.requestId);
      if (!parsed.success || !entry || entry.settled) return;
      const headers = new Headers(parsed.data.headers);
      headers.set("x-alook-lp-port", String(entry.port));
      const chunk = parsed.data.bodyBase64 ? new Uint8Array(Buffer.from(parsed.data.bodyBase64, "base64")) : new Uint8Array(0);
      const nullBody = parsed.data.status === 204 || parsed.data.status === 205 || parsed.data.status === 304;
      entry.settled = true;
      if (parsed.data.done || nullBody) {
        pending.delete(frame.requestId);
        entry.resolve(new Response(nullBody ? null : chunk, { status: parsed.data.status, headers }));
        return;
      }
      entry.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          entry.controller = controller;
          if (chunk.byteLength > 0) controller.enqueue(chunk);
        },
        cancel() { pending.delete(frame.requestId); },
      }), { status: parsed.data.status, headers }));
      return;
    }
    if (frame.type === "live_preview:http_res_chunk") {
      const parsed = LivePreviewHttpResChunkFrameSchema.safeParse(frame);
      const entry = pending.get(frame.requestId);
      if (!parsed.success || !entry?.controller) return;
      if (parsed.data.error) {
        pending.delete(frame.requestId);
        entry.controller.error(new Error(parsed.data.error));
        return;
      }
      const chunk = new Uint8Array(Buffer.from(parsed.data.bodyBase64, "base64"));
      if (chunk.byteLength > 0) entry.controller.enqueue(chunk);
      if (parsed.data.done) {
        pending.delete(frame.requestId);
        entry.controller.close();
      }
    }
  };

  const clearOffline = () => {
    for (const id of previews.keys()) closedIds.add(id);
    previews.clear();
    for (const [reqId, entry] of pending) {
      pending.delete(reqId);
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve(Response.json({ error: "Live Preview disconnected" }, { status: 410 }));
      } else {
        try { entry.controller?.error(new Error("Live Preview disconnected")); } catch {}
      }
    }
  };

  const handleFetch = async (
    request: Request,
    subpath: string,
    dispatch: (frames: string[]) => boolean,
  ): Promise<Response> => {
    const match = /^\/live-preview\/([^/]+)\/(exchange|proxy)$/.exec(subpath);
    if (!match) return Response.json({ error: "not found" }, { status: 404 });
    const [, previewId, action] = match;
    const preview = previews.get(previewId!);
    if (!preview) return Response.json({ error: "gone" }, { status: closedIds.has(previewId!) ? 410 : 404 });
    if (preview.expiresAt <= Date.now()) {
      previews.delete(previewId!);
      closedIds.add(previewId!);
      return Response.json({ error: "expired" }, { status: 410 });
    }
    if (request.headers.get("x-alook-owner-id") !== preview.ownerUserId) {
      return Response.json({ error: "Forbidden" }, { status: 403 });
    }
    if (action === "exchange") {
      const body = (await request.json()) as { jti: string; exp: number };
      if (jtis.has(body.jti)) return Response.json({ error: "ticket used" }, { status: 403 });
      jtis.add(body.jti);
      return Response.json(
        { previewId, ownerUserId: preview.ownerUserId, title: preview.title, expiresAt: preview.expiresAt },
        { headers: { "x-alook-do-name": DO_NAME } },
      );
    }
    const raw = (await request.json()) as { method: string; path: string; headers: [string, string][]; bodyBase64?: string };
    const requestId = `lpr_${randomUUID().replace(/-/g, "")}`;
    const hasMore = Boolean(raw.bodyBase64 && raw.bodyBase64.length > LIVE_PREVIEW_WS_CHUNK_B64_CHARS);
    const frames: string[] = [JSON.stringify({
      type: "live_preview:http_req",
      requestId,
      previewId,
      method: raw.method,
      path: raw.path,
      headers: raw.headers,
      ...(raw.bodyBase64 ? { bodyBase64: raw.bodyBase64.slice(0, LIVE_PREVIEW_WS_CHUNK_B64_CHARS) } : {}),
      done: !hasMore,
    })];
    for (let off = LIVE_PREVIEW_WS_CHUNK_B64_CHARS, seq = 1; hasMore && raw.bodyBase64 && off < raw.bodyBase64.length; off += LIVE_PREVIEW_WS_CHUNK_B64_CHARS, seq += 1) {
      const end = off + LIVE_PREVIEW_WS_CHUNK_B64_CHARS;
      frames.push(JSON.stringify({ type: "live_preview:http_req_chunk", requestId, seq, bodyBase64: raw.bodyBase64.slice(off, end), done: end >= raw.bodyBase64.length }));
    }
    return new Promise<Response>((resolve) => {
      pending.set(requestId, { port: preview.port, resolve, settled: false });
      if (!dispatch(frames)) {
        pending.delete(requestId);
        clearOffline();
        resolve(Response.json({ error: "offline" }, { status: 410 }));
      }
    });
  };

  return { previews, handleUplink, clearOffline, handleFetch, setOnCommand: (fn: (cmd: LivePreviewHostCommand) => void) => { onCommand = fn; } };
}

function makePageHostEnv(
  wsDoFetch: (req: Request) => Promise<Response>,
  overrides: Record<string, unknown> = {},
) {
  return {
    PAGES_BUCKET: {
      async get() { return null; },
      async put() {},
      async delete() {},
      async list() { return { objects: [], truncated: false }; },
    },
    ALOOK_PAGE_SERVICE_KEY: SERVICE_KEY,
    ALOOK_INTERNAL_TOKEN: INTERNAL_TOKEN,
    ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
    ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page",
    ALOOK_WEB_ORIGIN: "https://alook.ai",
    ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
    ALOOK_EMBED_ORIGINS: "[\"https://alook.ai\",\"https://alook.page\"]",
    WS_DO_WORKER: {
      async fetch(request: Request) {
        const isWrite = request.method === "POST" || request.method === "PUT" || request.method === "PATCH";
        const blocked = await guardInternalWorkerHttpRequest(request, {
          internalToken: INTERNAL_TOKEN,
          requireJson: isWrite,
        });
        if (blocked) return blocked;
        return wsDoFetch(request);
      },
    },
    ...overrides,
  };
}

async function mintAndExchangeCookie(
  env: Record<string, unknown>,
  previewId: string,
  ownerUserId = OWNER_ID,
  pageOrigin = "https://page.alook.ai",
): Promise<{ status: number; cookie: string; authUrl: string; authHtml: string }> {
  const ticketRes = await handleStaticPageHostRequest(
    new Request(`${pageOrigin}/alook/live-preview/ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${SERVICE_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ previewId, machineId: MACHINE_ID, ownerUserId }),
    }),
    env,
  );
  if (!ticketRes.ok) return { status: ticketRes.status, cookie: "", authUrl: "", authHtml: "" };
  const { authUrl } = (await ticketRes.json()) as { authUrl: string };
  const authRes = await handleStaticPageHostRequest(new Request(authUrl), env);
  const setCookie = authRes.headers.get("set-cookie") ?? "";
  return { status: authRes.status, cookie: setCookie.split(";")[0] ?? "", authUrl, authHtml: await authRes.text() };
}

describe("Live Preview Page real loopback E2E (page-host -> Daemon -> 127.0.0.1/::1)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function setupHarness(opts?: {
    livenessIntervalMs?: number;
    livenessFailureThreshold?: number;
    idleTimeoutMs?: number;
    registerTimeoutMs?: number;
    probePort?: (port: number, host: "127.0.0.1" | "::1") => Promise<boolean>;
    quotaLimit?: number;
    ownedPages?: number;
    suppressRegisterAck?: boolean;
  }) {
    const localApp = createTestLocalApp("127.0.0.1");
    const appPort = await localApp.start();
    cleanups.push(() => localApp.close());

    const relay = createInProcessRelay(OWNER_ID, {
      ...(opts?.quotaLimit !== undefined ? { quotaLimit: opts.quotaLimit } : {}),
      ...(opts?.ownedPages !== undefined ? { ownedPages: opts.ownedPages } : {}),
    });
    let wsConnected = true;
    let nowMs = Date.now();
    const observedWsFrameSizes: number[] = [];
    const observedUplinkFrames: LivePreviewUplinkFrame[] = [];

    let proxy: RunningProxy | null = null;
    const daemonHost = new LivePreviewHost({
      sendFrame: (frame: LivePreviewUplinkFrame) => {
        if (!wsConnected) return false;
        observedUplinkFrames.push(frame);
        observedWsFrameSizes.push(Buffer.byteLength(JSON.stringify(frame), "utf8"));
        if (!(opts?.suppressRegisterAck && frame.type === "live_preview:register")) {
          relay.handleUplink(frame);
        }
        return true;
      },
      getBlockedPorts: () => collectDynamicBlockedPorts([proxy?.port]),
      machineId: MACHINE_ID,
      openUrlOrigin: "https://alook.ai///",
      now: () => nowMs,
      ...(opts?.livenessIntervalMs !== undefined ? { livenessIntervalMs: opts.livenessIntervalMs } : {}),
      ...(opts?.livenessFailureThreshold !== undefined ? { livenessFailureThreshold: opts.livenessFailureThreshold } : {}),
      ...(opts?.idleTimeoutMs !== undefined ? { idleTimeoutMs: opts.idleTimeoutMs } : {}),
      ...(opts?.registerTimeoutMs !== undefined ? { registerTimeoutMs: opts.registerTimeoutMs } : {}),
      ...(opts?.probePort ? { probePort: opts.probePort } : {}),
    });
    relay.setOnCommand((cmd) => {
      queueMicrotask(() => { void daemonHost.handleHostCommand(cmd); });
    });
    cleanups.push(() => daemonHost.closeAll());

    const voucherDir = mkdtempSync(join(tmpdir(), "alook-lp-vouchers-"));
    cleanups.push(() => rmSync(voucherDir, { recursive: true, force: true }));
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir });
    const voucherBotA = broker.mint("bot_a", "launch_a", ["read", "send"], "ak_a");
    const voucherBotB = broker.mint("bot_b", "launch_b", ["read", "send"], "ak_b");
    proxy = await startCredentialProxy(broker, { localServices: { livePreview: daemonHost } });
    cleanups.push(() => proxy!.close());

    const cliA = createProxyServerApi({ proxyUrl: proxy.url, voucher: voucherBotA.voucher });
    const cliB = createProxyServerApi({ proxyUrl: proxy.url, voucher: voucherBotB.voucher });

    const pageHostEnv = makePageHostEnv(async (request) => {
      const url = new URL(request.url);
      const m = /^\/community-machine\/by-id\/([^/]+)(\/live-preview\/.+)$/.exec(url.pathname);
      if (!m || m[1] !== MACHINE_ID) return Response.json({ error: "not found" }, { status: 404 });
      return relay.handleFetch(request, m[2]!, (frames) => {
        if (!wsConnected) return false;
        for (const raw of frames) observedWsFrameSizes.push(Buffer.byteLength(raw, "utf8"));
        queueMicrotask(() => {
          for (const raw of frames) void daemonHost.handleHostCommand(JSON.parse(raw) as LivePreviewHostCommand);
        });
        return true;
      });
    });

    return {
      localApp,
      appPort,
      proxy: proxy!,
      daemonHost,
      cliA,
      cliB,
      pageHostEnv,
      relay,
      observedWsFrameSizes,
      observedUplinkFrames,
      setWsConnected: (v: boolean) => { wsConnected = v; },
      advanceClock: (deltaMs: number) => { nowMs += deltaMs; },
    };
  }

  it("rejects blocked/dynamic ports and non-loopback hosts", async () => {
    const h = await setupHarness();
    for (const badPort of [h.proxy.port, 6379, 11434, 22, 2379, 8795, 15672, 8789]) {
      await expect(h.cliA.livePreviewOpen!({ port: badPort })).rejects.toThrow(/reserved|blocked/i);
    }
    await expect(h.daemonHost.open({ host: "192.168.1.50", port: h.appPort })).rejects.toThrow();
    try { await h.daemonHost.open({ host: "192.168.1.50", port: h.appPort }); } catch (err) { expect(isLivePreviewError(err)).toBe(true); }
  });

  it("shares previews across bots of the same owner (list, per-port dedup reuse without extra quota slot, stop), trims trailing slashes on openUrlOrigin, and enforces owner-only /exchange + single-use jti", async () => {
    const h = await setupHarness({ quotaLimit: 1, ownedPages: 0 });
    const sessionA = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "60m", title: "Counter App" });
    expect(sessionA.previewId).toMatch(/^lp_[a-f0-9]{24}$/);
    expect(sessionA.liveUrl).toBe(`https://alook.ai/api/community/machines/${MACHINE_ID}/live-previews/${sessionA.previewId}/open`);
    expect(sessionA.contentOrigin).toBe(`https://${sessionA.previewId.replace("_", "-")}.alook.page`);

    // Same-owner bots share list()
    expect((await h.cliA.livePreviewList!()).previews).toHaveLength(1);
    expect((await h.cliB.livePreviewList!()).previews).toHaveLength(1);

    // Bot B opening the same port reuses previewId and refreshes title without consuming a 2nd quota slot (even at 1/1!)
    const reusedByB = await h.cliB.livePreviewOpen!({ port: h.appPort, ttl: "2h", title: "Refreshed Counter" });
    expect(reusedByB.previewId).toBe(sessionA.previewId);
    expect(reusedByB.title).toBe("Refreshed Counter");
    expect((await h.cliA.livePreviewList!()).previews).toHaveLength(1);

    // Opening a DIFFERENT port when at 1/1 quota fails with 409 PAGE_LIMIT_REACHED and rolls back cleanly
    await expect(h.cliB.livePreviewOpen!({ port: h.appPort === 4001 ? 4002 : 4001 })).rejects.toThrow(/Page limit reached/i);
    expect((await h.cliA.livePreviewList!()).previews).toHaveLength(1);

    expect((await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId, NON_OWNER_ID)).status).toBe(403);
    expect((await handleStaticPageHostRequest(new Request(`${sessionA.contentOrigin}/`), h.pageHostEnv)).status).toBe(401);

    const auth = await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId);
    expect(auth.status).toBe(200);
    expect(auth.authHtml).toContain('content="0;url=/"');
    expect(auth.cookie).toContain("__Host-alook_lp=");
    expect((await handleStaticPageHostRequest(new Request(auth.authUrl), h.pageHostEnv)).status).toBe(403);

    // Bot B can stop the shared owner preview
    expect(await h.cliB.livePreviewClose!({ previewId: sessionA.previewId })).toEqual({ closed: true, previewId: sessionA.previewId });
    expect((await h.cliA.livePreviewList!()).previews).toHaveLength(0);
  });

  it("blocks sibling *.alook.page CSRF & editor-launch RCE paths and sanitizes response headers/cookies", async () => {
    const h = await setupHarness();
    const sessionA = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "60m", title: "Counter App" });
    const auth = await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId);

    const okRes = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain("Live Preview");
    expect(okRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(okRes.headers.get("service-worker-allowed")).toBeNull();
    expect(okRes.headers.getSetCookie()).toEqual(["app_sess=session_xyz; Path=/; Secure"]);

    expect((await handleStaticPageHostRequest(new Request(`${sessionA.contentOrigin}/api/counter`, {
      method: "POST",
      headers: { cookie: auth.cookie, origin: "https://art-evil.alook.page", "sec-fetch-site": "same-site" },
      body: JSON.stringify({ delta: 99 }),
    }), h.pageHostEnv)).status).toBe(403);

    for (const rcePath of [
      "/__open-in-editor?file=/etc/passwd",
      "/__open-in-editor.js?file=/etc/passwd",
      "/__open-in-editor%3ffile=/etc/passwd",
      "/__open-in-editor%23x",
      "/__open-in-editor%253ffile=/etc/passwd",
      "/__open-stack-frame-in-editor",
    ]) {
      expect((await handleStaticPageHostRequest(
        new Request(`${sessionA.contentOrigin}${rcePath}`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
        h.pageHostEnv,
      )).status, rcePath).toBe(403);
    }
  });

  it("rewrites only the exact preview hostname in Origin/Referer and never rewrites attacker lookalike domains", async () => {
    const h = await setupHarness();
    const sessionA = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "60m", title: "App" });
    const auth = await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId);

    const postRes = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/headers`, {
        method: "POST",
        headers: {
          cookie: auth.cookie,
          origin: sessionA.contentOrigin!,
          referer: `${sessionA.contentOrigin}/form`,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
          "x-forwarded-host": "spoofed.example",
        },
        body: JSON.stringify({ ok: true }),
      }),
      h.pageHostEnv,
    );
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({
      method: "POST",
      host: `127.0.0.1:${h.appPort}`,
      origin: `http://127.0.0.1:${h.appPort}`,
      referer: `http://127.0.0.1:${h.appPort}/form`,
      xfHost: null,
      xfProto: null,
      body: JSON.stringify({ ok: true }),
    });

    // Spoofed lookalike hostname sharing the lp-<hex> first label MUST NOT be rewritten to 127.0.0.1
    const spoofedReferer = `https://${sessionA.previewId.replace("_", "-")}.attacker.example/admin`;
    const spoofedRes = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/headers`, {
        method: "GET",
        headers: {
          cookie: auth.cookie,
          referer: spoofedReferer,
          "sec-fetch-site": "same-origin",
        },
      }),
      h.pageHostEnv,
    );
    expect(spoofedRes.status).toBe(200);
    expect(await spoofedRes.json()).toMatchObject({
      host: `127.0.0.1:${h.appPort}`,
      referer: spoofedReferer,
    });
  });

  it("caps response headers at 64 KiB, splits head/body for >16 KiB headers, maps <200 status to 502, and guards early upstream write close", async () => {
    const h = await setupHarness();
    const sessionA = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "60m", title: "Header Cap App" });
    const auth = await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId);

    // >64 KiB upstream headers -> 502 for this request only, never emits an oversized WS frame
    h.observedWsFrameSizes.length = 0;
    const tooBigHeaders = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/oversized-headers`, {
        headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" },
      }),
      h.pageHostEnv,
    );
    expect(tooBigHeaders.status).toBe(502);
    expect(await tooBigHeaders.json()).toMatchObject({ error: expect.stringMatching(/64 KiB/i) });
    for (const sz of h.observedWsFrameSizes) expect(sz).toBeLessThanOrEqual(LIVE_PREVIEW_MAX_WS_FRAME_BYTES);

    // 24 KiB headers (>16 KiB, <=64 KiB) -> head-only http_res (done:false) followed by http_res_chunk
    h.observedUplinkFrames.length = 0;
    const mediumHeaders = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/medium-headers`, {
        headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" },
      }),
      h.pageHostEnv,
    );
    expect(mediumHeaders.status).toBe(200);
    expect(await mediumHeaders.text()).toBe("head-body-split-ok");
    const headFrame = h.observedUplinkFrames.find((f) => f.type === "live_preview:http_res");
    const chunkFrame = h.observedUplinkFrames.find((f) => f.type === "live_preview:http_res_chunk");
    expect(headFrame && headFrame.type === "live_preview:http_res" && headFrame.done).toBe(false);
    expect(headFrame && headFrame.type === "live_preview:http_res" && headFrame.bodyBase64).toBeUndefined();
    expect(chunkFrame && chunkFrame.type === "live_preview:http_res_chunk" && chunkFrame.done).toBe(true);

    // Raw TCP server replying with non-2xx/199 status -> daemon maps <200 to 502
    const rawServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 199 Weird\r\nContent-Length: 0\r\n\r\n");
      });
    });
    await new Promise<void>((r) => rawServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise<void>((r) => rawServer.close(() => r())));
    const rawPort = (rawServer.address() as net.AddressInfo).port;
    const rawSession = await h.daemonHost.open({ port: rawPort, ttl: "5m" });
    h.observedUplinkFrames.length = 0;
    await h.daemonHost.handleHostCommand({
      type: "live_preview:http_req",
      requestId: "req_status_199",
      previewId: rawSession.previewId,
      method: "GET",
      path: "/",
      headers: [],
    });
    const status199Res = h.observedUplinkFrames.find((f) => f.type === "live_preview:http_res" && f.requestId === "req_status_199");
    expect(status199Res && status199Res.type === "live_preview:http_res" && status199Res.status).toBe(502);

    // Early upstream connection drop while streaming http_req_chunk -> guarded cleanly without throwing
    h.observedUplinkFrames.length = 0;
    const earlyReqPromise = h.daemonHost.handleHostCommand({
      type: "live_preview:http_req",
      requestId: "req_early_close",
      previewId: sessionA.previewId,
      method: "POST",
      path: "/early-close",
      headers: [],
      bodyBase64: Buffer.from("part1").toString("base64"),
      done: false,
    });
    await new Promise((r) => setTimeout(r, 40));
    await expect(h.daemonHost.handleHostCommand({
      type: "live_preview:http_req_chunk",
      requestId: "req_early_close",
      seq: 1,
      bodyBase64: Buffer.from("part2").toString("base64"),
      done: true,
    })).resolves.toBeUndefined();
    await earlyReqPromise;
    const earlyRes = h.observedUplinkFrames.find((f) => f.type === "live_preview:http_res" && f.requestId === "req_early_close");
    expect(earlyRes && earlyRes.type === "live_preview:http_res" && earlyRes.status).toBe(502);
  });

  it("streams >1 MiB chunked POST, 450 KiB response, 204 empty body, safe/SSRF redirects, and aborts >4 MiB responses", async () => {
    const h = await setupHarness();
    const sessionA = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "60m", title: "Streaming App" });
    const auth = await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId);

    const bigBody = Buffer.alloc(1_200_000);
    for (let i = 0; i < bigBody.byteLength; i += 1) bigBody[i] = (i * 7) % 256;
    const expectedSha = createHash("sha256").update(bigBody).digest("hex");
    h.observedWsFrameSizes.length = 0;
    const bigPost = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/api/sha256`, {
        method: "POST",
        headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin", "content-type": "application/octet-stream" },
        body: bigBody,
      }),
      h.pageHostEnv,
    );
    expect(bigPost.status).toBe(200);
    expect(await bigPost.json()).toEqual({ size: bigBody.byteLength, sha256: expectedSha });
    expect(h.observedWsFrameSizes.length).toBeGreaterThan(5);
    for (const sz of h.observedWsFrameSizes) expect(sz).toBeLessThan(LIVE_PREVIEW_MAX_WS_FRAME_BYTES);

    const largeRes = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/large.bin`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    );
    expect(largeRes.status).toBe(200);
    expect(createHash("sha256").update(Buffer.from(await largeRes.arrayBuffer())).digest("hex")).toBe(h.localApp.largeSha256);

    const del204 = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/no-content`, { method: "DELETE", headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    );
    expect(del204.status).toBe(204);

    const localRedir = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/redirect-local`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    );
    expect(localRedir.status).toBe(302);
    expect(localRedir.headers.get("location")).toBe("/welcome?ok=1");

    const ssrfRedir = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/redirect-ssrf`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    );
    expect(ssrfRedir.status).toBe(502);

    const hugeRes = await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/huge.bin`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    );
    await expect(hugeRes.arrayBuffer()).rejects.toThrow();
  });

  it("revokes previews on explicit close, rolls back offline open, and expires by TTL", async () => {
    const h = await setupHarness();
    const sessionA = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "60m", title: "Close Me" });
    const authA = await mintAndExchangeCookie(h.pageHostEnv, sessionA.previewId);

    expect(await h.cliA.livePreviewClose!({ previewId: sessionA.previewId })).toEqual({ closed: true, previewId: sessionA.previewId });
    expect((await handleStaticPageHostRequest(
      new Request(`${sessionA.contentOrigin}/`, { headers: { cookie: authA.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    )).status).toBe(410);

    h.setWsConnected(false);
    await expect(h.cliA.livePreviewOpen!({ port: h.appPort })).rejects.toThrow(/offline/i);
    expect((await h.cliA.livePreviewList!()).previews).toHaveLength(0);

    h.setWsConnected(true);
    const sessionC = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "1m", title: "Short TTL" });
    const authC = await mintAndExchangeCookie(h.pageHostEnv, sessionC.previewId);
    h.relay.previews.get(sessionC.previewId)!.expiresAt = Date.now() - 1;
    h.advanceClock(61_000);
    expect((await handleStaticPageHostRequest(
      new Request(`${sessionC.contentOrigin}/`, { headers: { cookie: authC.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    )).status).toBe(410);
  });

  it("enforces SSE wall-clock timeout slot recovery, WS backpressure pause/stall, and IPv6 [::1] fallback", async () => {
    const localApp = createTestLocalApp("127.0.0.1");
    const appPort = await localApp.start();
    cleanups.push(() => localApp.close());

    const frames: LivePreviewUplinkFrame[] = [];
    let bufferedBytes = 0;
    let host!: LivePreviewHost;
    host = new LivePreviewHost({
      sendFrame: (f) => {
        frames.push(f);
        if (f.type === "live_preview:register") {
          queueMicrotask(() => { void host.handleHostCommand({ type: "live_preview:register_result", previewId: f.previewId, ok: true }); });
        }
        return true;
      },
      getBufferedAmount: () => bufferedBytes,
      maxConcurrent: 1,
      requestTimeoutMs: 250,
      backpressureHighWaterBytes: 1024,
      backpressureStallMs: 120,
    });
    cleanups.push(() => host.closeAll());
    const session = await host.open({ port: appPort, ttl: "5m" });

    await host.handleHostCommand({
      type: "live_preview:http_req",
      requestId: "req_sse",
      previewId: session.previewId,
      method: "GET",
      path: "/sse",
      headers: [],
    });
    const sseRes = frames.find((f) => f.type === "live_preview:http_res" && f.requestId === "req_sse");
    expect(sseRes && sseRes.type === "live_preview:http_res" && sseRes.status).toBe(504);

    await host.handleHostCommand({
      type: "live_preview:http_req",
      requestId: "req_after_sse",
      previewId: session.previewId,
      method: "GET",
      path: "/",
      headers: [],
    });
    const okAfterSse = frames.find((f) => f.type === "live_preview:http_res" && f.requestId === "req_after_sse");
    expect(okAfterSse && okAfterSse.type === "live_preview:http_res" && okAfterSse.status).toBe(200);

    bufferedBytes = 512 * 1024;
    await host.handleHostCommand({
      type: "live_preview:http_req",
      requestId: "req_bp",
      previewId: session.previewId,
      method: "GET",
      path: "/large.bin",
      headers: [],
    });
    const bpRes = frames.find((f) => f.type === "live_preview:http_res" && f.requestId === "req_bp");
    expect(bpRes && bpRes.type === "live_preview:http_res" && bpRes.status).toBe(503);
    bufferedBytes = 0;

    const ipv6App = createTestLocalApp("::1");
    let ipv6Port = 0;
    try { ipv6Port = await ipv6App.start(); } catch { return; }
    cleanups.push(() => ipv6App.close());
    const v6Session = await host.open({ port: ipv6Port, ttl: "5m" });
    await host.handleHostCommand({
      type: "live_preview:http_req",
      requestId: "req_v6",
      previewId: v6Session.previewId,
      method: "GET",
      path: "/",
      headers: [],
    });
    const v6Res = frames.find((f) => f.type === "live_preview:http_res" && f.requestId === "req_v6");
    expect(v6Res && v6Res.type === "live_preview:http_res" && v6Res.status).toBe(200);
  });

  it("relays live HTTP over a real TCP WebSocket (WsControlChannel <-> ws.WebSocketServer) with local HTTP dev fallback and instant drop teardown", async () => {
    const localApp = createTestLocalApp("127.0.0.1");
    const appPort = await localApp.start();
    cleanups.push(() => localApp.close());

    const relay = createInProcessRelay(OWNER_ID);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", r));
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
    const wsPort = (wss.address() as { port: number }).port;
    let serverSocket: WebSocket | null = null;

    wss.on("connection", (ws) => {
      serverSocket = ws;
      relay.setOnCommand((cmd) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(cmd));
      });
      ws.on("message", (raw) => { relay.handleUplink(JSON.parse(String(raw)) as LivePreviewUplinkFrame); });
      ws.on("close", () => {
        if (serverSocket === ws) serverSocket = null;
        relay.clearOffline();
      });
    });

    let daemonHost!: LivePreviewHost;
    const channel = new WsControlChannel({
      url: `ws://127.0.0.1:${wsPort}/ws`,
      webSocketFactory: (url) => new WebSocket(url) as never,
      onClose: () => daemonHost.closeAll(),
    });
    daemonHost = new LivePreviewHost({
      sendFrame: (frame) => channel.reportLivePreviewFrame(frame),
      getBufferedAmount: () => channel.getBufferedAmount(),
    });
    channel.onCommand((cmd) => {
      if (
        cmd.type === "live_preview:register_result"
        || cmd.type === "live_preview:http_req"
        || cmd.type === "live_preview:http_req_chunk"
        || cmd.type === "live_preview:http_cancel"
      ) {
        void daemonHost.handleHostCommand(cmd);
      }
    });
    cleanups.push(() => { daemonHost.closeAll(); channel.close(); });

    await new Promise<void>((resolve) => { channel.onOpen(() => resolve()); channel.connect(); });
    const opened = await daemonHost.open({ port: appPort, ttl: "10m", title: "Real WS App" });
    await new Promise((r) => setTimeout(r, 30));

    const devContentOrigin = `http://${opened.previewId.replace("_", "-")}.localhost:8795`;
    const devEnv = makePageHostEnv(
      async (request) => {
        const url = new URL(request.url);
        const m = /^\/community-machine\/by-id\/([^/]+)(\/live-preview\/.+)$/.exec(url.pathname);
        if (!m || m[1] !== MACHINE_ID) return Response.json({ error: "not found" }, { status: 404 });
        return relay.handleFetch(request, m[2]!, (frames) => {
          if (!serverSocket || serverSocket.readyState !== WebSocket.OPEN) return false;
          for (const raw of frames) serverSocket.send(raw);
          return true;
        });
      },
      { ALOOK_PAGE_ORIGIN: "http://127.0.0.1:8795", ALOOK_CONTENT_ORIGIN: "http://{id}.localhost:8795", ALOOK_EMBED_ORIGINS: "[\"http://127.0.0.1:3000\"]" },
    );

    const auth = await mintAndExchangeCookie(devEnv, opened.previewId, OWNER_ID, "http://127.0.0.1:8795");
    expect(auth.status).toBe(200);
    expect(auth.cookie).toContain("alook_lp=");

    const livePost = await handleStaticPageHostRequest(
      new Request(`${devContentOrigin}/api/counter`, {
        method: "POST",
        headers: { cookie: auth.cookie, "content-type": "application/json", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ delta: 7 }),
      }),
      devEnv,
    );
    expect(livePost.status).toBe(200);
    expect(await livePost.json()).toEqual({ count: 7, receivedCookie: null });

    channel.close();
    await new Promise((r) => setTimeout(r, 30));
    expect((await handleStaticPageHostRequest(new Request(`${devContentOrigin}/`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }), devEnv)).status).toBe(410);
  });

  it("auto-cancels stopped local servers after 3 missed TCP probes, tolerates transient restarts, stops idle timer, and supports IPv6 [::1]", async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // 1. Stays alive (200) across multiple real TCP probes while server is listening
    const h1 = await setupHarness({ livenessIntervalMs: 25, livenessFailureThreshold: 3 });
    const s1 = await h1.cliA.livePreviewOpen!({ port: h1.appPort, ttl: "5m", title: "Alive App" });
    const auth1 = await mintAndExchangeCookie(h1.pageHostEnv, s1.previewId);
    await wait(110);
    expect((await handleStaticPageHostRequest(
      new Request(`${s1.contentOrigin}/`, { headers: { cookie: auth1.cookie, "sec-fetch-site": "same-origin" } }),
      h1.pageHostEnv,
    )).status).toBe(200);
    expect(h1.daemonHost.list()).toHaveLength(1);

    // 2. Transient stop + restart within <3 missed probes resets missedProbes to 0 and does NOT falsely kill preview
    // 3. Permanent stop triggers auto-close after 3 consecutive misses -> live_preview:close, list() empty, 410, and timer stops
    let probeCalls = 0;
    let tickIdx = 0;
    const tickSchedule = [false, false, true, false, false, true, false, false, false];
    let allowPermanentStop = false;
    let recoveredCount = 0;
    let currentTickAlive = true;
    const h2 = await setupHarness({
      livenessIntervalMs: 15,
      livenessFailureThreshold: 3,
      probePort: async (_port, host) => {
        probeCalls += 1;
        if (host === "127.0.0.1") {
          if (tickIdx < 6) {
            currentTickAlive = tickSchedule[tickIdx]!;
            tickIdx += 1;
            if (currentTickAlive) recoveredCount += 1;
          } else {
            currentTickAlive = !allowPermanentStop;
          }
        }
        return currentTickAlive;
      },
    });
    const s2 = await h2.cliA.livePreviewOpen!({ port: h2.appPort, ttl: "5m", title: "Restarting App" });
    const auth2 = await mintAndExchangeCookie(h2.pageHostEnv, s2.previewId);

    // Wait for two separate 2-miss-then-recover cycles (proves missedProbes reset to 0 on recovery)
    for (let i = 0; i < 40 && recoveredCount < 2; i += 1) await wait(15);
    expect(recoveredCount).toBe(2);
    expect(h2.daemonHost.list()).toHaveLength(1);
    expect((await handleStaticPageHostRequest(
      new Request(`${s2.contentOrigin}/`, { headers: { cookie: auth2.cookie, "sec-fetch-site": "same-origin" } }),
      h2.pageHostEnv,
    )).status).toBe(200);

    // Permanent stop -> 3 consecutive misses auto-closes preview on the background tick
    allowPermanentStop = true;
    for (let i = 0; i < 40 && !h2.observedUplinkFrames.some((f) => f.type === "live_preview:close" && f.previewId === s2.previewId); i += 1) await wait(15);
    expect(h2.observedUplinkFrames.some((f) => f.type === "live_preview:close" && f.previewId === s2.previewId)).toBe(true);
    expect(h2.daemonHost.list()).toHaveLength(0);
    expect((await handleStaticPageHostRequest(
      new Request(`${s2.contentOrigin}/`, { headers: { cookie: auth2.cookie, "sec-fetch-site": "same-origin" } }),
      h2.pageHostEnv,
    )).status).toBe(410);

    // Verify shared interval timer stopped cleanly when previews.size === 0
    const callsAfterClose = probeCalls;
    await wait(70);
    expect(probeCalls).toBe(callsAfterClose);

    // 4. Real TCP liveness probe works for IPv6 [::1]-only server (alive while up, auto-closes when stopped)
    const ipv6App = createTestLocalApp("::1");
    let ipv6Port = 0;
    try { ipv6Port = await ipv6App.start(); } catch { return; }
    let ipv6Closed = false;
    const closeIpv6 = async () => {
      if (ipv6Closed) return;
      ipv6Closed = true;
      await ipv6App.close();
    };
    cleanups.push(closeIpv6);

    const s6 = await h1.cliA.livePreviewOpen!({ port: ipv6Port, ttl: "5m", title: "IPv6 App" });
    const auth6 = await mintAndExchangeCookie(h1.pageHostEnv, s6.previewId);
    await wait(110);
    expect((await handleStaticPageHostRequest(
      new Request(`${s6.contentOrigin}/`, { headers: { cookie: auth6.cookie, "sec-fetch-site": "same-origin" } }),
      h1.pageHostEnv,
    )).status).toBe(200);

    await closeIpv6();
    for (let i = 0; i < 25 && h1.daemonHost.list().some((p) => p.previewId === s6.previewId); i += 1) await wait(25);
    expect(h1.daemonHost.list().some((p) => p.previewId === s6.previewId)).toBe(false);
    expect((await handleStaticPageHostRequest(
      new Request(`${s6.contentOrigin}/`, { headers: { cookie: auth6.cookie, "sec-fetch-site": "same-origin" } }),
      h1.pageHostEnv,
    )).status).toBe(410);
  });

  it("auto-closes idle previews after idleTimeoutMs while active HTTP requests extend liveness, and times out unacked register", async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const h = await setupHarness({ livenessIntervalMs: 25, idleTimeoutMs: 200 });
    const session = await h.cliA.livePreviewOpen!({ port: h.appPort, ttl: "10m", title: "Idle Test" });
    const auth = await mintAndExchangeCookie(h.pageHostEnv, session.previewId);

    // Active HTTP traffic extends past idleTimeoutMs
    h.advanceClock(150);
    expect((await handleStaticPageHostRequest(
      new Request(`${session.contentOrigin}/`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    )).status).toBe(200);
    h.advanceClock(150);
    expect((await handleStaticPageHostRequest(
      new Request(`${session.contentOrigin}/`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    )).status).toBe(200);

    // Inactivity >= idleTimeoutMs triggers auto-close on next liveness tick (without calling list()) even while local server is still listening
    h.advanceClock(250);
    for (let i = 0; i < 30 && !h.observedUplinkFrames.some((f) => f.type === "live_preview:close" && f.previewId === session.previewId); i += 1) await wait(20);
    expect(h.observedUplinkFrames.some((f) => f.type === "live_preview:close" && f.previewId === session.previewId)).toBe(true);
    expect(h.daemonHost.list()).toHaveLength(0);
    expect((await handleStaticPageHostRequest(
      new Request(`${session.contentOrigin}/`, { headers: { cookie: auth.cookie, "sec-fetch-site": "same-origin" } }),
      h.pageHostEnv,
    )).status).toBe(410);

    // Unacknowledged registration times out cleanly with 504 LIVE_PREVIEW_REGISTER_TIMEOUT, emits live_preview:close cleanup, and leaves no entry
    const hTimeout = await setupHarness({ registerTimeoutMs: 50, suppressRegisterAck: true });
    await expect(hTimeout.cliA.livePreviewOpen!({ port: hTimeout.appPort })).rejects.toThrow(/Timed out registering/i);
    expect(hTimeout.daemonHost.list()).toHaveLength(0);
    const timedOutReg = hTimeout.observedUplinkFrames.find((f) => f.type === "live_preview:register");
    expect(timedOutReg).toBeDefined();
    expect(hTimeout.observedUplinkFrames.some((f) => f.type === "live_preview:close" && f.previewId === timedOutReg?.previewId)).toBe(true);

    // Concurrent open() calls on the same port coalesce into one single previewId & 1 register frame
    const hCoalesce = await setupHarness();
    const [coA, coB] = await Promise.all([
      hCoalesce.daemonHost.open({ port: hCoalesce.appPort, title: "Coalesce" }),
      hCoalesce.daemonHost.open({ port: hCoalesce.appPort, title: "Coalesce" }),
    ]);
    expect(coA.previewId).toBe(coB.previewId);
    expect(hCoalesce.observedUplinkFrames.filter((f) => f.type === "live_preview:register")).toHaveLength(1);
  });
});
