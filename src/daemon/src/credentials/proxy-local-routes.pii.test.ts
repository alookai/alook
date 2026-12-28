import { mkdtempSync, rmSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker, startCredentialProxy, type LocalExternalSendAttachment } from "./credential-proxy.js";
import { isMainOnlyRoute, matchProxyRoute } from "./route-policy.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { createDaemonLocalServices } from "../daemon/daemon-unread-wiring.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import { PiiStore } from "../pii/store.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startAttachmentUpstream(
  files: Record<
    string,
    {
      body: Buffer;
      filename: string;
      contentType: string;
      uploadScope?: "bot" | "human" | "remote_clone";
      uploaderId?: string;
      sourceChannelType?: "dm" | "text" | "group_dm";
    }
  >,
): Promise<{ url: string; requestedUrls: string[] }> {
  const requestedUrls: string[] = [];
  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? "";
    requestedUrls.push(rawUrl);
    const parsed = new URL(rawUrl, "http://127.0.0.1");
    const match = /^\/api\/community\/channels\/resolve\/attachments\/([^/]+)$/.exec(parsed.pathname);
    const id = match ? decodeURIComponent(match[1]!) : "";
    const entry = id ? files[id] : undefined;
    if (!entry) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const purpose = parsed.searchParams.get("purpose");
    const authMatch = /^Bearer crk_(.+)$/.exec(String(req.headers.authorization ?? ""));
    const callerBot = authMatch?.[1] ?? "";
    const scope = entry.uploadScope ?? "bot";
    const owner = entry.uploaderId ?? callerBot;
    const isOwnBotUpload = scope === "bot" && owner === callerBot;
    const isReadableNonDm = entry.sourceChannelType !== undefined && entry.sourceChannelType !== "dm";
    if (purpose === "external_send" && (scope === "remote_clone" || (!isOwnBotUpload && !isReadableNonDm))) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: `Attachment cannot be forwarded outward: ${id}`,
          code: "ATTACHMENT_FORWARD_FORBIDDEN",
          hint: "1:1 DM attachments cannot be forwarded outward by reference; download and re-upload through the local PII filter if intended.",
        }),
      );
      return;
    }
    res.writeHead(200, {
      "content-type": entry.contentType,
      "x-alook-filename": encodeURIComponent(entry.filename),
      "content-length": String(entry.body.byteLength),
    });
    res.end(entry.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { url: `http://127.0.0.1:${port}`, requestedUrls };
}

function makePiiProxy(secret: string, throwRuntimeError?: boolean): PiiProxy {
  const check = (value: string) => {
    if (throwRuntimeError) {
      throw new PiiError("PII_PLUGIN_FAILED", "p_broken", { message: "broken filter" });
    }
    return value.includes(secret) ? [{ id: "f_secret", name: "OwnerSecret" }] : [];
  };
  return {
    filterWithResult: async (_botId, text) => ({ text, triggeredFilters: check(text) }),
    filterBatchWithResult: async (_botId, texts) => {
      for (const text of texts) {
        const hit = check(text);
        if (hit.length > 0) return { texts: [...texts], triggeredFilters: hit };
      }
      return { texts: [...texts], triggeredFilters: [] };
    },
    local: async () => ({ revision: 0, plugins: [] }),
  };
}

describe("localExternalSend upstream-fetch PII attachment scanning", () => {
  it("scans fetched attachment bytes and filename on selfUploads miss and blocks PII_BLOCKED before localExternalSend", async () => {
    const upstream = await startAttachmentUpstream({
      att_secret_body: {
        body: Buffer.from("Owner private key: SECRET_TOKEN_42"),
        filename: "notes.txt",
        contentType: "text/plain",
      },
      att_secret_name: {
        body: Buffer.from("harmless body"),
        filename: "SECRET_TOKEN_42-report.txt",
        contentType: "text/plain",
      },
      att_clean: {
        body: Buffer.from("public summary"),
        filename: "summary.txt",
        contentType: "text/plain",
      },
    });

    const delivered: Array<{ externalRef: string; text: string; attachments?: LocalExternalSendAttachment[] }> = [];
    const localExternalSend = vi.fn(async (input: {
      agentId: string;
      externalRef: string;
      text: string;
      attachments?: LocalExternalSendAttachment[];
    }) => {
      delivered.push({ externalRef: input.externalRef, text: input.text, attachments: input.attachments });
      return {
        ok: true as const,
        response: { state: "sent" as const, externalRef: input.externalRef, platform: "wechat", messageId: "wx_1" },
      };
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii: makePiiProxy("SECRET_TOKEN_42"),
      localServices: {
        selfUploads: new LocalSelfUploadCache(),
        im: { sendExternalReply: localExternalSend },
      } as never,
    });
    cleanups.push(() => proxy.close());

    const postExternal = (attachments: string[]) =>
      fetch(`${proxy.url}/api/community/messages/external-send`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${reg.voucher}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ externalRef: "ext_wx_123", text: "forwarding file", attachments }),
      });

    // 1. Upstream attachment body contains PII -> 422 PII_BLOCKED, localExternalSend never invoked
    const bodyBlocked = await postExternal(["att_secret_body"]);
    expect(bodyBlocked.status).toBe(422);
    await expect(bodyBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(localExternalSend).not.toHaveBeenCalled();

    // 2. Upstream attachment filename contains PII -> 422 PII_BLOCKED, localExternalSend never invoked
    const nameBlocked = await postExternal(["att_secret_name"]);
    expect(nameBlocked.status).toBe(422);
    await expect(nameBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(localExternalSend).not.toHaveBeenCalled();

    // 3. Clean upstream attachment passes PII scan and reaches localExternalSend
    const cleanRes = await postExternal(["att_clean"]);
    expect(cleanRes.status).toBe(200);
    expect(localExternalSend).toHaveBeenCalledTimes(1);
    expect(delivered[0]?.attachments).toHaveLength(1);
    expect(delivered[0]?.attachments?.[0]?.filename).toBe("summary.txt");
    expect(Buffer.from(delivered[0]!.attachments![0]!.bytes).toString("utf8")).toBe("public summary");
  });

  it("fails closed with 422 when the PII scanner throws a runtime error on an upstream-fetched attachment", async () => {
    const upstream = await startAttachmentUpstream({
      att_any: {
        body: Buffer.from("normal content"),
        filename: "doc.txt",
        contentType: "text/plain",
      },
    });
    const localExternalSend = vi.fn();
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii: makePiiProxy("UNUSED", true),
      localServices: {
        selfUploads: new LocalSelfUploadCache(),
        im: { sendExternalReply: localExternalSend },
      } as never,
    });
    cleanups.push(() => proxy.close());

    const res = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ externalRef: "ext_wx_999", text: "", attachments: ["att_any"] }),
    });
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toMatchObject({ code: "PII_PLUGIN_FAILED" });
    expect(localExternalSend).not.toHaveBeenCalled();
  });

  it("sends ?purpose=external_send and rejects 1:1 DM and remote_clone attachments on WeChat localExternalSend even with ZERO PII filters while allowing server-channel and bot uploads", async () => {
    const upstream = await startAttachmentUpstream({
      att_owner_dm_image: {
        body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        filename: "private-id-card.png",
        contentType: "image/png",
        uploadScope: "human",
        uploaderId: "owner_1",
        sourceChannelType: "dm",
      },
      att_remote_clone: {
        body: Buffer.from("remote clone artifact"),
        filename: "remote.txt",
        contentType: "text/plain",
        uploadScope: "remote_clone",
        uploaderId: "bot_1",
      },
      att_server_channel_human: {
        body: Buffer.from("server channel spec"),
        filename: "spec.txt",
        contentType: "text/plain",
        uploadScope: "human",
        uploaderId: "owner_1",
        sourceChannelType: "text",
      },
      att_own_bot: {
        body: Buffer.from("bot own report"),
        filename: "report.txt",
        contentType: "text/plain",
        uploadScope: "bot",
        uploaderId: "bot_1",
      },
    });
    const localExternalSend = vi.fn(async (input: { externalRef: string }) => ({
      ok: true as const,
      response: { state: "sent" as const, externalRef: input.externalRef, platform: "wechat", messageId: "wx_ok" },
    }));
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["send", "attach"], "crk_bot_1");
    // Explicitly NO pii proxy configured (zero PII filters).
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        selfUploads: new LocalSelfUploadCache(),
        im: { sendExternalReply: localExternalSend },
      } as never,
    });
    cleanups.push(() => proxy.close());

    const postWx = (attachments: string[]) =>
      fetch(`${proxy.url}/api/community/messages/external-send`, {
        method: "POST",
        headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ externalRef: "ext_wx_no_pii", text: "see file", attachments }),
      });

    for (const badId of ["att_owner_dm_image", "att_remote_clone"]) {
      const denied = await postWx([badId]);
      expect(denied.status, badId).toBe(403);
      await expect(denied.json()).resolves.toMatchObject({
        code: "ATTACHMENT_FORWARD_FORBIDDEN",
        hint: expect.stringContaining("1:1 DM attachments cannot be forwarded outward"),
      });
    }
    expect(localExternalSend).not.toHaveBeenCalled();
    expect(upstream.requestedUrls).toEqual([
      "/api/community/channels/resolve/attachments/att_owner_dm_image?purpose=external_send",
      "/api/community/channels/resolve/attachments/att_remote_clone?purpose=external_send",
    ]);

    expect((await postWx(["att_server_channel_human"])).status).toBe(200);
    expect((await postWx(["att_own_bot"])).status).toBe(200);
    expect(localExternalSend).toHaveBeenCalledTimes(2);
  });

  it("re-scans cached selfUploads on WeChat localExternalSend immediately after a new PII rule is added", async () => {
    const piiDir = mkdtempSync(join(tmpdir(), "pii-wechat-self-upload-"));
    const store = new PiiStore(piiDir);
    cleanups.push(async () => {
      await store.close();
      rmSync(piiDir, { recursive: true, force: true });
    });

    const uploadServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/community/channels/resolve/attachments") {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "att_cached_1", filename: "memo.txt", contentType: "text/plain" }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => uploadServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (uploadServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((resolve) => uploadServer.close(() => resolve())));

    const localExternalSend = vi.fn(async (input: { externalRef: string }) => ({
      ok: true as const,
      response: { state: "sent" as const, externalRef: input.externalRef, platform: "wechat", messageId: "wx_cached" },
    }));
    const selfUploads = new LocalSelfUploadCache();
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}` });
    const reg = broker.mint("bot_1", "launch_1", ["send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii: store,
      localServices: { selfUploads, im: { sendExternalReply: localExternalSend } } as never,
    });
    cleanups.push(() => proxy.close());

    // 1. Bot uploads a clean file under initial PII policy revision (cached in selfUploads)
    const boundary = "----AlookWeChatCacheBoundary";
    const multipart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="memo.txt"\r\n`
      + `Content-Type: text/plain\r\n\r\nProject codename: PROJECT_ORION_INTERNAL\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const upRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": `multipart/form-data; boundary=${boundary}` },
      body: multipart,
    });
    expect(upRes.status).toBe(200);
    expect(selfUploads.get("bot_1", "att_cached_1")?.piiPolicyRevision).toBe(store.policyRevision("bot_1"));

    // 2. Sending to WeChat while policy revision matches succeeds without upstream refetch
    const okRes = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: "ext_wx_cached", text: "memo", attachments: ["att_cached_1"] }),
    });
    expect(okRes.status).toBe(200);
    expect(localExternalSend).toHaveBeenCalledTimes(1);

    // 3. Owner adds a new PII rule blocking PROJECT_ORION_INTERNAL -> revision changes
    await store.local("bot_1", {
      action: "add",
      name: "BlockOrion",
      description: "Block Orion codename",
      source: "export default (text) => text.includes('PROJECT_ORION_INTERNAL');",
    });

    // 4. Re-sending the same cached attachment to WeChat must immediately re-scan and block (422 PII_BLOCKED)
    const blockedRes = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: "ext_wx_cached", text: "memo", attachments: ["att_cached_1"] }),
    });
    expect(blockedRes.status).toBe(422);
    await expect(blockedRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(localExternalSend).toHaveBeenCalledTimes(1);
  });

  it("enforces attachment-reference PII gate across cloud external-send, channels.messages.send, and JSON pages with O(1) selfUploads fast-path and stale-policy re-scan", async () => {
    const piiDir = mkdtempSync(join(tmpdir(), "pii-cloud-att-ref-"));
    const store = new PiiStore(piiDir);
    cleanups.push(async () => {
      await store.close();
      rmSync(piiDir, { recursive: true, force: true });
    });

    const attFetches: string[] = [];
    const forwardedWrites: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/api/community/channels/resolve/attachments") {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "att_bot_fresh", filename: "memo.txt", contentType: "text/plain" }));
        });
        return;
      }
      const getMatch = /^\/api\/community\/channels\/resolve\/attachments\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && getMatch) {
        const id = decodeURIComponent(getMatch[1]!);
        attFetches.push(url.pathname + url.search);
        if (id === "att_human_secret") {
          res.writeHead(200, { "content-type": "text/plain", "x-alook-filename": "human.txt" });
          res.end("Owner email: owner-leak@example.com");
          return;
        }
        if (id === "att_human_clean") {
          res.writeHead(200, { "content-type": "text/plain", "x-alook-filename": "public.txt" });
          res.end("Public release notes");
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
        forwardedWrites.push({ method: req.method ?? "POST", url: url.pathname, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "sent", id: "page_1" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    const selfUploads = new LocalSelfUploadCache();
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}` });
    const reg = broker.mint("bot_cloud_1", "launch_c1", ["send", "attach"], "crk_bot_cloud_1");
    const proxy = await startCredentialProxy(broker, {
      pii: store,
      localServices: { selfUploads } as never,
    });
    cleanups.push(() => proxy.close());

    const postJson = (path: string, body: Record<string, unknown>, method: "POST" | "PUT" = "POST") =>
      fetch(`${proxy.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // 1. Unscanned human upload with PII is blocked 422 PII_BLOCKED across cloud external-send, channels.messages.send, and JSON POST/PUT pages
    for (const [method, path, body] of [
      ["POST", "/api/community/messages/external-send", { externalRef: "ext_tg_99", text: "see file", attachments: ["att_human_secret"] }],
      ["POST", "/api/community/channels/resolve/messages", { channel: "/team#1234/general", content: { text: "see file" }, attachments: ["att_human_secret"] }],
      ["POST", "/api/community/pages", { title: "Leak Page", archiveAttachmentId: "att_human_secret" }],
      ["PUT", "/api/community/pages/page_1", { title: "Leak Page v2", archiveAttachmentId: "att_human_secret" }],
    ] as const) {
      const r = await postJson(path, body, method);
      expect(r.status, `${method} ${path}`).toBe(422);
      await expect(r.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect(forwardedWrites).toHaveLength(0);
    expect(attFetches[0]).toBe("/api/community/channels/resolve/attachments/att_human_secret?purpose=external_send");

    // 2. Upstream fetch failure (404) fails closed 422 PII_UNAVAILABLE when PII is enabled
    const missingRes = await postJson("/api/community/channels/resolve/messages", {
      channel: "/team#1234/general",
      content: { text: "missing" },
      attachments: ["att_does_not_exist"],
    });
    expect(missingRes.status).toBe(422);
    await expect(missingRes.json()).resolves.toMatchObject({ code: "PII_UNAVAILABLE" });
    expect(forwardedWrites).toHaveLength(0);

    // 3. Clean human upload passes after upstream fetch + scan
    const cleanHumanRes = await postJson("/api/community/channels/resolve/messages", {
      channel: "/team#1234/general",
      content: { text: "ok" },
      attachments: ["att_human_clean"],
    });
    expect(cleanHumanRes.status).toBe(200);
    expect(forwardedWrites).toHaveLength(1);

    // 4. Bot's own fresh upload hits O(1) selfUploads fast-path with ZERO upstream attachment refetches across all 4 routes
    const boundary = "----AlookCloudFastPathBoundary";
    const multipart = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="memo.txt"\r\n`
      + `Content-Type: text/plain\r\n\r\nProject codename: PROJECT_VEGA_SECRET\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const upRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": `multipart/form-data; boundary=${boundary}` },
      body: multipart,
    });
    expect(upRes.status).toBe(200);
    const fetchesBeforeFastPath = attFetches.length;

    for (const [method, path, body] of [
      ["POST", "/api/community/messages/external-send", { externalRef: "ext_tg_99", text: "memo", attachments: ["att_bot_fresh"] }],
      ["POST", "/api/community/channels/resolve/messages", { channel: "/team#1234/general", content: { text: "memo" }, attachments: ["att_bot_fresh"] }],
      ["POST", "/api/community/pages", { title: "Vega Page", archiveAttachmentId: "att_bot_fresh" }],
      ["PUT", "/api/community/pages/page_1", { title: "Vega Page v2", archiveAttachmentId: "att_bot_fresh" }],
    ] as const) {
      const r = await postJson(path, body, method);
      expect(r.status, `${method} ${path}`).toBe(200);
    }
    expect(attFetches.length).toBe(fetchesBeforeFastPath);

    // 5. After owner adds a new PII rule (bumping policyRevision), stale selfUploads entry is re-scanned locally (0 fetches) and blocked 422 PII_BLOCKED!
    await store.local("bot_cloud_1", {
      action: "add",
      name: "BlockVega",
      description: "Block Vega codename",
      source: "export default (text) => text.includes('PROJECT_VEGA_SECRET');",
    });
    for (const [method, path, body] of [
      ["POST", "/api/community/messages/external-send", { externalRef: "ext_tg_99", text: "memo", attachments: ["att_bot_fresh"] }],
      ["POST", "/api/community/channels/resolve/messages", { channel: "/team#1234/general", content: { text: "memo" }, attachments: ["att_bot_fresh"] }],
      ["POST", "/api/community/pages", { title: "Vega Page", archiveAttachmentId: "att_bot_fresh" }],
      ["PUT", "/api/community/pages/page_1", { title: "Vega Page v2", archiveAttachmentId: "att_bot_fresh" }],
    ] as const) {
      const r = await postJson(path, body, method);
      expect(r.status, `stale ${method} ${path}`).toBe(422);
      await expect(r.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect(attFetches.length).toBe(fetchesBeforeFastPath);
  });

  it("preserves transient 502/503 referenced attachment fetch failures as retryable 5xx, allows 0-byte attachments, and wires localPiiStore directly in createDaemonLocalServices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alook-pii-transient-att-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const store = new PiiStore(join(dir, "state"));
    cleanups.push(() => store.close());

    // Verify createDaemonLocalServices passes localPiiStore directly (preserving policyRevision & hasConfiguredPipeline)
    const services = createDaemonLocalServices({
      localMachineService: {} as never,
      localPiiStore: store,
      imConnectorManager: {} as never,
      localFollowService: {} as never,
      localSelfUploadCache: new LocalSelfUploadCache(),
      inboxAckBeacons: {} as never,
      timeline: {} as never,
      workdirFor: () => dir,
      log: { child: () => ({ warn: vi.fn() }), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
      hasBot: () => true,
      getManager: () => null,
      getRouter: () => null,
      getChannel: () => null,
      emitBotAuditEvent: vi.fn(),
    });
    expect(services.pii).toBe(store);
    expect(typeof services.pii?.policyRevision).toBe("function");
    expect(typeof services.pii?.hasConfiguredPipeline).toBe("function");

    const upstream = http.createServer((req, res) => {
      const rawUrl = req.url ?? "";
      if (req.method === "GET" && rawUrl.startsWith("/api/community/channels/resolve/attachments/")) {
        const id = rawUrl.split("/").pop()?.split("?")[0] ?? "";
        if (id === "att_503") {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "temporary upstream outage" }));
          return;
        }
        if (id === "att_empty") {
          res.writeHead(200, {
            "content-type": "text/plain",
            "x-alook-filename": "empty.txt",
            "content-length": "0",
          });
          res.end();
          return;
        }
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "sent", message: { seq: "#1", channel: "/team#1234/general" } }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
    const addr = upstream.address();
    if (!addr || typeof addr === "string") throw new Error("missing address");

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}`, voucherDir: join(dir, "vouchers") });
    const reg = broker.mint("bot_att_1", "launch-1", ["send", "read", "attach"], "crk_att_1");
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const proxy = await startCredentialProxy(broker, {
      localServices: { pii: store },
      log: { warn: (message, fields) => warnings.push({ message, fields }) },
    });
    cleanups.push(() => proxy.close());

    // 1. Transient 503 upstream attachment fetch stays HTTP 503 (retryable, NOT 422 PII_UNAVAILABLE)
    const transientRes = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/team#1234/general", content: { text: "hi" }, attachments: ["att_503"] }),
    });
    expect(transientRes.status).toBe(503);
    expect(warnings).toContainEqual({
      message: "pii_referenced_attachment_fetch_failed",
      fields: { botId: "bot_att_1", route: "channels.messages.send.attachments", status: 503 },
    });

    // 2. Legitimate 0-byte referenced attachment passes cleanly
    const emptyRes = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/team#1234/general", content: { text: "empty file" }, attachments: ["att_empty"] }),
    });
    expect(emptyRes.status).toBe(200);
  });
});

interface MockPageResp {
  status: number;
  body?: unknown;
  rawBody?: string;
  bytes?: Buffer;
  contentType?: string;
  delayMs?: number;
}

interface MockPageEntry {
  doc?: MockPageResp;
  state?: MockPageResp;
  cover?: MockPageResp;
  assets?: Record<string, MockPageResp>;
}

function makePngWithTextChunk(secretText: string): Buffer {
  const png1x1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
    "base64",
  );
  // Insert valid PNG tEXt chunk immediately before the 12-byte IEND chunk
  const iendOffset = png1x1.length - 12;
  const payload = Buffer.from(`Comment\0${secretText}`, "latin1");
  const typeAndData = Buffer.concat([Buffer.from("tEXt", "ascii"), payload]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.byteLength, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(0x12345678, 0);
  return Buffer.concat([png1x1.subarray(0, iendOffset), lenBuf, typeAndData, crcBuf, png1x1.subarray(iendOffset)]);
}

const CLEAN_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
  "base64",
);

async function startPageScanUpstream(
  pages: Record<string, MockPageEntry>,
  attachments: Record<string, { body: Buffer; filename: string; contentType: string }> = {},
): Promise<{ url: string; calls: Array<{ method: string; url: string; body: string }> }> {
  const calls: Array<{ method: string; url: string; body: string }> = [];
  const respond = (res: http.ServerResponse, entry: MockPageResp | undefined, missingErr: string) => {
    if (!entry) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: missingErr }));
      return;
    }
    const write = () => {
      if (res.destroyed || res.writableEnded) return;
      if (entry.bytes !== undefined) {
        res.writeHead(entry.status, {
          "content-type": entry.contentType ?? "image/png",
          "content-length": String(entry.bytes.byteLength),
        });
        res.end(entry.bytes);
        return;
      }
      res.writeHead(entry.status, { "content-type": entry.contentType ?? "application/json" });
      res.end(entry.rawBody ?? JSON.stringify(entry.body ?? {}));
    };
    if (entry.delayMs) setTimeout(write, entry.delayMs);
    else write();
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const method = req.method ?? "GET";
      const rawUrl = req.url ?? "";
      calls.push({ method, url: rawUrl, body: Buffer.concat(chunks).toString("utf8") });

      const docMatch = /^\/api\/community\/pages\/([^/]+)\/doc$/.exec(rawUrl);
      if (method === "GET" && docMatch) {
        respond(res, pages[decodeURIComponent(docMatch[1]!)]?.doc, "Doc not found");
        return;
      }
      const stateMatch = /^\/api\/community\/pages\/([^/]+)\/state$/.exec(rawUrl);
      if (method === "GET" && stateMatch) {
        respond(res, pages[decodeURIComponent(stateMatch[1]!)]?.state, "Page not found");
        return;
      }
      const coverMatch = /^\/api\/community\/pages\/([^/]+)\/cover$/.exec(rawUrl);
      if (method === "GET" && coverMatch) {
        respond(res, pages[decodeURIComponent(coverMatch[1]!)]?.cover, "Page cover not found");
        return;
      }
      const assetMatch = /^\/api\/community\/pages\/([^/]+)\/assets\/([^/]+)$/.exec(rawUrl);
      if (method === "GET" && assetMatch) {
        const page = pages[decodeURIComponent(assetMatch[1]!)];
        respond(res, page?.assets?.[decodeURIComponent(assetMatch[2]!)], "Page asset not found");
        return;
      }
      const attMatch = /^\/api\/community\/channels\/resolve\/attachments\/([^/]+)$/.exec(rawUrl);
      if (method === "GET" && attMatch) {
        const file = attachments[decodeURIComponent(attMatch[1]!)];
        if (!file) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Attachment not found" }));
          return;
        }
        res.writeHead(200, {
          "content-type": file.contentType,
          "x-alook-filename": encodeURIComponent(file.filename),
          "content-length": String(file.body.byteLength),
        });
        res.end(file.body);
        return;
      }
      if (method === "POST" && rawUrl === "/api/community/channels/resolve/messages") {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "sent", message: { seq: "#1", channel: "/team#1234/general" } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("missing address");
  return { url: `http://127.0.0.1:${addr.port}`, calls };
}

describe("referenced Page PII/DLP egress gate on channels.messages.send", () => {
  const postPage = (proxyUrl: string, voucher: string, pageId: string, nonce: string) =>
    fetch(`${proxyUrl}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/team#1234/general",
        content: { text: "sharing page" },
        page: { id: pageId },
        nonce,
      }),
    });

  it("incurs zero extra upstream fetches when PII filters are disabled", async () => {
    const upstream = await startPageScanUpstream({
      page_secret_doc: {
        doc: {
          status: 200,
          body: { id: "page_secret_doc", type: "docs", title: "Notes", markdown: "SECRET_TOKEN_42" },
        },
      },
    });
    const pii: PiiProxy = { ...makePiiProxy("SECRET_TOKEN_42"), hasEnabledFilters: () => false };
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, { pii });
    cleanups.push(() => proxy.close());

    const res = await postPage(proxy.url, reg.voucher, "page_secret_doc", "n_disabled");
    expect(res.status).toBe(201);
    expect(upstream.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /api/community/channels/resolve/messages",
    ]);
  });

  it("blocks Docs/Slides PII in markdown/title/themeCss/excerpt; allows clean & >768 KiB Dashboards", async () => {
    const largeEscapedDashboard = "x".repeat(800 * 1024);
    const upstream = await startPageScanUpstream({
      page_secret_md: {
        doc: { status: 200, body: { type: "docs", title: "Roadmap", markdown: "Human edit: SECRET_TOKEN_42" } },
      },
      page_secret_title: {
        doc: { status: 200, body: { type: "docs", title: "Key SECRET_TOKEN_42", markdown: "clean body" } },
      },
      page_secret_css: {
        doc: {
          status: 200,
          body: { type: "slides", title: "Deck", markdown: "# Slide 1", themeCss: "/* SECRET_TOKEN_42 */" },
        },
      },
      page_secret_excerpt: {
        doc: {
          status: 200,
          body: { type: "docs", title: "Summary", markdown: "clean", excerpt: "leaked SECRET_TOKEN_42" },
        },
      },
      page_clean_doc: {
        doc: { status: 200, body: { type: "docs", title: "Public", markdown: "# Clean summary" } },
      },
      page_large_dash: {
        doc: { status: 200, body: { type: "dashboard", title: "Metrics", markdown: largeEscapedDashboard } },
      },
      page_oversize_doc: {
        doc: { status: 200, body: { type: "dashboard", title: "Huge", markdown: "y".repeat(1400 * 1024) } },
      },
      page_missing_md: {
        doc: { status: 200, body: { type: "docs", title: "Broken" } },
      },
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, { pii: makePiiProxy("SECRET_TOKEN_42") });
    cleanups.push(() => proxy.close());

    for (const id of ["page_secret_md", "page_secret_title", "page_secret_css", "page_secret_excerpt"]) {
      const res = await postPage(proxy.url, reg.voucher, id, `n_${id}`);
      expect(res.status).toBe(422);
      await expect(res.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect((await postPage(proxy.url, reg.voucher, "page_oversize_doc", "n_big")).status).toBe(422);
    expect((await postPage(proxy.url, reg.voucher, "page_missing_md", "n_nomd")).status).toBe(502);
    expect(upstream.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    expect((await postPage(proxy.url, reg.voucher, "page_clean_doc", "n_clean")).status).toBe(201);
    expect((await postPage(proxy.url, reg.voucher, "page_large_dash", "n_dash")).status).toBe(201);
    expect(upstream.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("scans static Page title/state/archive via selfUploads or live fetch, failing closed on N-1", async () => {
    const selfUploads = new LocalSelfUploadCache();
    selfUploads.set("bot_1", "att_self_clean", {
      bytes: Buffer.from("<html><body>clean cached archive</body></html>", "utf8"),
      filename: "index.html",
      contentType: "text/html",
      size: 46,
      piiPolicyRevision: "rev_1",
    });

    const pages: Record<string, MockPageEntry> = {
      page_static_cached: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: {
            pageId: "page_static_cached",
            title: "Clean Board",
            archiveAttachmentId: "att_self_clean",
            state: { items: ["ok"] },
            version: 1,
          },
        },
      },
      page_static_live_secret: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: {
            pageId: "page_static_live_secret",
            title: "Sibling Board",
            archiveAttachmentId: "att_live_secret_zip",
            state: { items: ["ok"] },
            version: 1,
          },
        },
      },
      page_static_secret_title: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: {
            pageId: "page_static_secret_title",
            title: "Board SECRET_TOKEN_42",
            archiveAttachmentId: "att_self_clean",
            state: {},
            version: 0,
          },
        },
      },
      page_static_secret_state: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: {
            pageId: "page_static_secret_state",
            title: "Clean Board",
            archiveAttachmentId: "att_self_clean",
            state: { secret: "SECRET_TOKEN_42" },
            version: 2,
          },
        },
      },
      page_static_missing_archive: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: { pageId: "page_static_missing_archive", state: {}, version: 0 },
        },
      },
    };
    const upstream = await startPageScanUpstream(pages, {
      att_live_secret_zip: {
        body: Buffer.from("<html><body>leaked SECRET_TOKEN_42</body></html>", "utf8"),
        filename: "page.html",
        contentType: "text/html",
      },
    });
    const pii: PiiProxy = {
      ...makePiiProxy("SECRET_TOKEN_42"),
      hasEnabledFilters: () => true,
      policyRevision: () => "rev_1",
    };
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii,
      localServices: { selfUploads } as never,
    });
    cleanups.push(() => proxy.close());

    // 1. selfUploads hit -> 0 attachment fetch calls + clean title/state -> 201
    const okRes = await postPage(proxy.url, reg.voucher, "page_static_cached", "n_cached");
    expect(okRes.status).toBe(201);
    expect(upstream.calls.filter((c) => c.url.includes("/attachments/"))).toHaveLength(0);

    // 2. Cache miss (sibling bot / restart) -> live archive fetch -> PII_BLOCKED (0 POST /messages)
    const msgPostsBefore = upstream.calls.filter((c) => c.url.endsWith("/messages")).length;
    const liveBlocked = await postPage(proxy.url, reg.voucher, "page_static_live_secret", "n_live");
    expect(liveBlocked.status).toBe(422);
    await expect(liveBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(upstream.calls.some((c) => c.url.includes("/attachments/att_live_secret_zip"))).toBe(true);

    // 3. Secret in static title or /state -> 422 PII_BLOCKED
    for (const id of ["page_static_secret_title", "page_static_secret_state"]) {
      const blocked = await postPage(proxy.url, reg.voucher, id, `n_${id}`);
      expect(blocked.status).toBe(422);
      await expect(blocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }

    // 4. Missing archiveAttachmentId (N-1 API) -> fail-closed 422 PII_ARCHIVE_UNSCANNABLE
    const n1Res = await postPage(proxy.url, reg.voucher, "page_static_missing_archive", "n_n1");
    expect(n1Res.status).toBe(422);
    await expect(n1Res.json()).resolves.toMatchObject({ code: "PII_ARCHIVE_UNSCANNABLE" });
    expect(upstream.calls.filter((c) => c.url.endsWith("/messages"))).toHaveLength(msgPostsBefore);
  });

  it("passes through 404/429 and fails closed on 403/5xx/timeout/bad JSON/PII throw with 0 sends", async () => {
    const upstream = await startPageScanUpstream({
      page_missing: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: { status: 404, body: { error: "Page not found" } },
      },
      page_doc_429: { doc: { status: 429, body: { error: "rate limited", code: "rate_limited" } } },
      page_state_429: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: { status: 429, body: { error: "rate limited" } },
      },
      page_doc_403: { doc: { status: 403, body: { error: "forbidden", hint: "denied" } } },
      page_doc_503: { doc: { status: 503, body: { error: "storage unavailable" } } },
      page_doc_timeout: { doc: { status: 200, body: { markdown: "late" }, delayMs: 400 } },
      page_doc_bad_json: { doc: { status: 200, rawBody: "not-valid-json{" } },
      page_state_503: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: { status: 503, body: { error: "db outage" } },
      },
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii: makePiiProxy("SECRET_TOKEN_42"),
      upstreamTimeoutMs: 120,
    });
    cleanups.push(() => proxy.close());

    const missing = await postPage(proxy.url, reg.voucher, "page_missing", "n_404");
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: "Page not found" });

    expect((await postPage(proxy.url, reg.voucher, "page_doc_429", "n_d429")).status).toBe(429);
    expect((await postPage(proxy.url, reg.voucher, "page_state_429", "n_s429")).status).toBe(429);
    expect((await postPage(proxy.url, reg.voucher, "page_doc_403", "n_403")).status).toBe(422);
    expect((await postPage(proxy.url, reg.voucher, "page_doc_503", "n_503")).status).toBe(503);
    expect((await postPage(proxy.url, reg.voucher, "page_doc_timeout", "n_to")).status).toBe(502);
    expect((await postPage(proxy.url, reg.voucher, "page_doc_bad_json", "n_bad")).status).toBe(502);
    expect((await postPage(proxy.url, reg.voucher, "page_state_503", "n_s503")).status).toBe(503);
    expect(upstream.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    const throwingProxy = await startCredentialProxy(broker, {
      pii: {
        ...makePiiProxy("SECRET_TOKEN_42"),
        hasEnabledFilters: () => {
          throw new PiiError("PII_CONFIG_UNAVAILABLE");
        },
      },
    });
    cleanups.push(() => throwingProxy.close());
    upstream.calls.length = 0;
    const errRes = await postPage(throwingProxy.url, reg.voucher, "page_doc_503", "n_throw");
    expect(errRes.status).toBe(422);
    await expect(errRes.json()).resolves.toMatchObject({ code: "PII_CONFIG_UNAVAILABLE" });
    expect(upstream.calls).toHaveLength(0);
  });

  it("blocks PNG tEXt secrets in Slides ./assets/* and Page/Slides covers, failing closed on errors", async () => {
    const secretPng = makePngWithTextChunk("SECRET_TOKEN_42");
    const selfUploads = new LocalSelfUploadCache();
    selfUploads.set("bot_1", "att_page_clean", {
      bytes: Buffer.from("<html><body>clean page</body></html>", "utf8"),
      filename: "index.html",
      contentType: "text/html",
      size: 36,
      piiPolicyRevision: "rev_1",
    });

    const tooManyAssetsMd = Array.from({ length: 201 }, (_, i) => `![a${i}](./assets/a${i}.png)`).join("\n\n");
    const upstream = await startPageScanUpstream({
      page_slides_md_leak: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1\n\n![chart](./assets/leak.png)" } },
        assets: { "leak.png": { status: 200, bytes: secretPng } },
      },
      page_slides_css_leak: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1",
            themeCss: '/* comment */ .alook-slide-canvas { background-image: ur/*x*/l("./assets/bg.png"); }',
          },
        },
        assets: { "bg.png": { status: 200, bytes: secretPng } },
      },
      page_slides_css_ctrl_fn: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1",
            themeCss: '.alook-slide-canvas { background-image: u\u0001rl("./assets/bg.png"); }',
          },
        },
        assets: { "bg.png": { status: 200, bytes: secretPng } },
      },
      page_slides_css_ctrl_path: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1",
            themeCss: '.alook-slide-canvas { background-image: url("./as\u0001sets/bg.png"); }',
          },
        },
        assets: { "bg.png": { status: 200, bytes: secretPng } },
      },
      page_slides_css_quoted_url: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1",
            themeCss: '.a { content: "url("; } .b { background-image: url("./assets/bg.png"); }',
          },
        },
        assets: { "bg.png": { status: 200, bytes: secretPng } },
      },
      page_slides_css_script_url: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1",
            themeCss: '<script>url(</script>.b { background-image: url("./assets/bg.png"); }',
          },
        },
        assets: { "bg.png": { status: 200, bytes: secretPng } },
      },
      page_slides_deadline_expiry: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1\n\n![1](./assets/a1.png)\n\n![2](./assets/a2.png)\n\n![3](./assets/a3.png)\n\n"
              + "![4](./assets/a4.png)\n\n![5](./assets/a5.png)",
          },
        },
        assets: {
          "a1.png": { status: 200, bytes: CLEAN_PNG_1X1 },
          "a2.png": { status: 200, bytes: CLEAN_PNG_1X1, delayMs: 25 },
          "a3.png": { status: 200, bytes: CLEAN_PNG_1X1, delayMs: 25 },
          "a4.png": { status: 200, bytes: CLEAN_PNG_1X1, delayMs: 25 },
          "a5.png": { status: 200, bytes: CLEAN_PNG_1X1 },
        },
      },
      page_slides_sibling_abort: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1\n\n![leak](./assets/leak.png)\n\n![slow](./assets/slow.png)",
          },
        },
        assets: {
          "leak.png": { status: 200, bytes: secretPng },
          "slow.png": { status: 200, bytes: CLEAN_PNG_1X1, delayMs: 5_000 },
        },
      },
      page_slides_cover_401: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1" } },
        cover: { status: 401, body: { error: "unauthorized" } },
      },
      page_slides_cover_oversize: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1" } },
        cover: { status: 200, bytes: Buffer.alloc(2 * 1024 * 1024 + 1, 0x41) },
      },
      page_slides_cover_leak: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1\n\n![ok](./assets/ok.png)" } },
        assets: { "ok.png": { status: 200, bytes: CLEAN_PNG_1X1 } },
        cover: { status: 200, bytes: secretPng },
      },
      page_cover_leak: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: {
            pageId: "page_cover_leak", title: "Clean", archiveAttachmentId: "att_page_clean", state: {}, version: 0,
          },
        },
        cover: { status: 200, bytes: secretPng },
      },
      page_slides_clean_no_cover: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1\n\n![ok](./assets/ok.png)" } },
        assets: { "ok.png": { status: 200, bytes: CLEAN_PNG_1X1 } },
      },
      page_slides_clean_with_cover: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1\n\n![ok](./assets/ok.png)",
            themeCss: '.alook-slide-canvas { background-image: url("assets/ok.png"); } /* unclosed',
          },
        },
        assets: { "ok.png": { status: 200, bytes: CLEAN_PNG_1X1 } },
        cover: { status: 200, bytes: CLEAN_PNG_1X1 },
      },
      page_slides_invalid_md_asset: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1\n\n![bad](./assets/../evil.png)" } },
      },
      page_slides_invalid_css_asset: {
        doc: {
          status: 200,
          body: {
            type: "slides",
            title: "Deck",
            markdown: "# S1",
            themeCss: '.alook-slide-canvas { background-image: url("./assets/bad.svg"); }',
          },
        },
      },
      page_slides_too_many_assets: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: tooManyAssetsMd } },
      },
      page_slides_asset_404: {
        doc: {
          status: 200,
          body: { type: "slides", title: "Deck", markdown: "# S1\n\n![missing](./assets/missing.png)" },
        },
      },
      page_slides_asset_503: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1\n\n![err](./assets/err.png)" } },
        assets: { "err.png": { status: 503, body: { error: "r2 down" } } },
      },
      page_slides_cover_403: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1" } },
        cover: { status: 403, body: { error: "forbidden" } },
      },
      page_slides_cover_503: {
        doc: { status: 200, body: { type: "slides", title: "Deck", markdown: "# S1" } },
        cover: { status: 503, body: { error: "r2 down" } },
      },
      page_cover_503: {
        doc: { status: 404, body: { error: "Doc not found" } },
        state: {
          status: 200,
          body: {
            pageId: "page_cover_503", title: "Clean", archiveAttachmentId: "att_page_clean", state: {}, version: 0,
          },
        },
        cover: { status: 503, body: { error: "r2 down" } },
      },
    });
    const pii: PiiProxy = {
      ...makePiiProxy("SECRET_TOKEN_42"),
      hasEnabledFilters: () => true,
      policyRevision: () => "rev_1",
    };
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const reg = broker.mint("bot_1", "launch_1", ["read", "send", "attach"], "crk_bot_1");
    const proxy = await startCredentialProxy(broker, {
      pii,
      localServices: { selfUploads } as never,
    });
    cleanups.push(() => proxy.close());

    for (const id of [
      "page_slides_md_leak",
      "page_slides_css_leak",
      "page_slides_css_ctrl_fn",
      "page_slides_css_ctrl_path",
      "page_slides_css_quoted_url",
      "page_slides_css_script_url",
      "page_slides_cover_leak",
      "page_cover_leak",
    ]) {
      const res = await postPage(proxy.url, reg.voucher, id, `n_${id}`);
      expect(res.status, id).toBe(422);
      await expect(res.json(), id).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    const abortStartMs = Date.now();
    const siblingRes = await postPage(proxy.url, reg.voucher, "page_slides_sibling_abort", "n_sibling");
    expect(siblingRes.status).toBe(422);
    await expect(siblingRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(Date.now() - abortStartMs).toBeLessThan(1_500);
    for (const id of ["page_slides_invalid_md_asset", "page_slides_too_many_assets"]) {
      const res = await postPage(proxy.url, reg.voucher, id, `n_${id}`);
      expect(res.status, id).toBe(422);
      await expect(res.json(), id).resolves.toMatchObject({ code: "PII_ARCHIVE_UNSCANNABLE" });
    }
    const matchedCoverRead = matchProxyRoute("GET", "/api/community/pages/page_1/cover");
    expect(matchedCoverRead?.spec.id).toBe("pages.cover.read");
    expect(matchedCoverRead?.capability).toBe("read");
    expect(isMainOnlyRoute(matchedCoverRead!.spec, "GET")).toBe(false);

    expect((await postPage(proxy.url, reg.voucher, "page_slides_asset_404", "n_a404")).status).toBe(404);
    expect((await postPage(proxy.url, reg.voucher, "page_slides_asset_503", "n_a503")).status).toBe(503);
    expect((await postPage(proxy.url, reg.voucher, "page_slides_cover_401", "n_c401")).status).toBe(422);
    expect((await postPage(proxy.url, reg.voucher, "page_slides_cover_403", "n_c403")).status).toBe(422);
    expect((await postPage(proxy.url, reg.voucher, "page_slides_cover_oversize", "n_c413")).status).toBe(422);
    expect((await postPage(proxy.url, reg.voucher, "page_slides_cover_503", "n_c503")).status).toBe(503);
    expect((await postPage(proxy.url, reg.voucher, "page_cover_503", "n_pc503")).status).toBe(503);
    expect(upstream.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    // Clean Slides (404 no-cover and clean cover with deduplicated asset ref) succeed cleanly
    expect((await postPage(proxy.url, reg.voucher, "page_slides_clean_no_cover", "n_clean_nocover")).status).toBe(201);
    const assetCallsBefore = upstream.calls.filter(
      (c) => c.url === "/api/community/pages/page_slides_clean_with_cover/assets/ok.png",
    ).length;
    expect((await postPage(proxy.url, reg.voucher, "page_slides_clean_with_cover", "n_clean_cover")).status).toBe(201);
    const assetCallsAfter = upstream.calls.filter(
      (c) => c.url === "/api/community/pages/page_slides_clean_with_cover/assets/ok.png",
    ).length;
    expect(assetCallsAfter - assetCallsBefore).toBe(1);
    // Stripped non-image CSS url (bad.svg) is dropped by scopeSlideThemeCss and triggers 0 asset fetches
    expect((await postPage(proxy.url, reg.voucher, "page_slides_invalid_css_asset", "n_dropped_svg")).status).toBe(201);
    expect(upstream.calls.some((c) => c.url.includes("bad.svg"))).toBe(false);
    expect(upstream.calls.filter((c) => c.method === "POST")).toHaveLength(3);

    // Expired scan deadline inside scanSlidesAssets short-circuits queued fetches with 422 PII_PLUGIN_TIMEOUT
    const realNow = Date.now;
    const beforeExp = upstream.calls.length;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      const a1Fetched = upstream.calls.slice(beforeExp).some((c) => c.url.endsWith("/assets/a1.png"));
      return a1Fetched ? realNow() + 60_000 : realNow();
    });
    try {
      const expiredRes = await postPage(proxy.url, reg.voucher, "page_slides_deadline_expiry", "n_expired");
      expect(expiredRes.status).toBe(422);
      await expect(expiredRes.json()).resolves.toMatchObject({ code: "PII_PLUGIN_TIMEOUT" });
      expect(upstream.calls.slice(beforeExp).some((c) => c.url.endsWith("/assets/a5.png"))).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
