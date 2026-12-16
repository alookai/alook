import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { PiiStore } from "../pii/store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Work Thread scoped credential proxy (Route B — zero new CLI commands)", () => {
  it("forwards own thread uploads, owner-readable cloud GETs, and owner platform routes with cmk_ + X-Work-Thread-Id and blocks all cloud writes, cross-channel uploads, and local routes", async () => {
    const received: Array<{
      method: string;
      url: string;
      auth: string | undefined;
      workThreadId: string | undefined;
      agentId: string | undefined;
      botActorId: string | undefined;
    }> = [];

    const upstream = http.createServer((req, res) => {
      received.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers["authorization"],
        workThreadId: typeof req.headers["x-work-thread-id"] === "string" ? req.headers["x-work-thread-id"] : undefined,
        agentId: typeof req.headers["x-agent-id"] === "string" ? req.headers["x-agent-id"] : undefined,
        botActorId: typeof req.headers["x-alook-bot-id"] === "string" ? req.headers["x-alook-bot-id"] : undefined,
      });
      if (req.method === "GET" && req.url === "/api/community/channels/resolve/attachments/att_1") {
        res.writeHead(200, { "content-type": "text/plain", "x-alook-filename": encodeURIComponent("log.txt") });
        res.end("log-body");
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "att_1", filename: "shot.png", contentType: "image/png", size: 4 }));
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}`, voucherDir: makeTempDir("alook-wt-v-") });
    const uploadedHooks: Array<{ channelId: string; attachmentId: string }> = [];
    const proxy = await startCredentialProxy(broker, {
      onWorkThreadAttachmentUploaded: (channelId, attachmentId) => {
        uploadedHooks.push({ channelId, attachmentId });
      },
    });

    try {
      const reg = broker.mintWorkThread("ch_wt_1", "cmk_owner_secret");
      expect(reg.voucher).not.toContain("cmk_owner_secret");
      expect(reg.capabilities).toEqual(expect.arrayContaining(["read", "attach", "send", "server", "friend", "profile"]));

      // Reused standard ProxyServerApi (alook message attachment upload|download) routes through /channels/resolve/attachments.
      const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: reg.voucher });
      const uploaded = await api.attachmentUpload({
        agentId: "ch_wt_1",
        file: { data: new Uint8Array([1, 2, 3, 4]), filename: "shot.png", contentType: "image/png" },
      });
      expect(uploaded.id).toBe("att_1");
      expect(uploadedHooks).toEqual([{ channelId: "ch_wt_1", attachmentId: "att_1" }]);
      expect(received.at(-1)).toEqual({
        method: "POST",
        url: "/api/community/channels/resolve/attachments",
        auth: "Bearer cmk_owner_secret",
        workThreadId: "ch_wt_1",
        agentId: undefined,
        botActorId: undefined,
      });

      const outPath = path.join(makeTempDir("alook-wt-dl-"), "log.txt");
      const dl = await api.attachmentDownload({ agentId: "ch_wt_1", id: "att_1", destPath: outPath });
      expect(dl.filename).toBe("log.txt");
      expect(fs.readFileSync(outPath, "utf8")).toBe("log-body");

      // Spoofed headers are stripped and overwritten; allowed owner platform and read-only cloud GET routes succeed.
      for (const [method, endpoint] of [
        ["GET", "/api/community/machines"],
        ["GET", "/api/community/machines/m_1"],
        ["GET", "/api/community/machines/m_1/models"],
        ["POST", "/api/community/machines/m_1/discover-models"],
        ["GET", "/api/community/bots"],
        ["POST", "/api/community/bots/creation-requests"],
        ["POST", "/api/community/servers/setup-requests"],
        ["POST", "/api/community/platform/feedback"],
        ["GET", "/api/community/servers"],
        ["GET", "/api/community/pages"],
        ["POST", "/api/community/channels/resolve/messages"],
        ["POST", "/api/community/users/me/inbox/pull"],
        ["POST", "/api/community/pages"],
        ["GET", "/api/community/channels/other_ch/attachments/att_1"],
        ["GET", "/api/community/channels/resolve/attachments/att_1?ref=/other#1/general"],
      ] as const) {
        const res = await fetch(`${proxy.url}${endpoint}`, {
          method,
          headers: {
            authorization: `Bearer ${reg.voucher}`,
            "x-work-thread-id": "ch_spoofed",
            "x-agent-id": "bot_spoofed",
            "x-alook-bot-id": "bot_actor_spoofed",
          },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(res.status, `${method} ${endpoint}`).toBe(200);
        expect(received.at(-1)?.workThreadId).toBe("ch_wt_1");
        expect(received.at(-1)?.agentId).toBeUndefined();
        expect(received.at(-1)?.botActorId).toBeUndefined();
      }

      // Blocked routes return 403 work_thread_scope_denied (cross-channel uploads, schedule create, webhooks, notifications, local routes).
      for (const [method, endpoint] of [
        ["POST", "/api/community/channels/other_ch/attachments"],
        ["POST", "/api/community/channels/resolve/attachments?target=/other#1/general"],
        ["POST", "/api/community/channels/resolve/attachments?Target=/other#1/general"],
        ["POST", "/api/community/schedule/events"],
        ["PATCH", "/api/community/schedule/events/evt_1"],
        ["DELETE", "/api/community/schedule/events/evt_1"],
        ["POST", "/api/community/servers"],
        ["GET", "/api/community/users/me/notifications"],
        ["GET", "/api/community/friends/blocked"],
        ["GET", "/api/community/bots/me/webhooks"],
        ["GET", "/__alook/local/pii"],
        ["POST", "/__alook/local/commit"],
        ["POST", "/__alook/local/clones"],
      ] as const) {
        const res = await fetch(`${proxy.url}${endpoint}`, {
          method,
          headers: { authorization: `Bearer ${reg.voucher}` },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        expect(res.status, `${method} ${endpoint}`).toBe(403);
        expect(await res.json()).toMatchObject({ code: "work_thread_scope_denied" });
      }

      // Self and cross-work-thread sends are rejected fail-closed with 403 work_thread_send_forbidden.
      for (const [endpoint, body] of [
        ["/api/community/channels/ch_wt_1/messages", JSON.stringify({ channel: "/.work/ch_wt_1", content: { text: "loop" } })],
        ["/api/community/channels/resolve/messages", JSON.stringify({ channel: "/.work/ch_wt_other", content: { text: "cross-wt" } })],
      ] as const) {
        const sendRes = await fetch(`${proxy.url}${endpoint}`, {
          method: "POST",
          headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
          body,
        });
        expect(sendRes.status, endpoint).toBe(403);
        expect(await sendRes.json(), endpoint).toMatchObject({ code: "work_thread_send_forbidden" });
      }

      // Regular bot voucher cannot spoof X-Work-Thread-Id.
      const botReg = broker.mint("bot_1", "l_1", ["read", "attach"], "crk_bot");
      const botRes = await fetch(`${proxy.url}/api/community/machines`, {
        method: "GET",
        headers: { authorization: `Bearer ${botReg.voucher}`, "x-work-thread-id": "ch_wt_1" },
      });
      expect(botRes.status).toBe(200);
      expect(received.at(-1)?.workThreadId).toBeUndefined();
      expect(received.at(-1)?.agentId).toBe("bot_1");
      // Bot uploads must NEVER trigger onWorkThreadAttachmentUploaded.
      const botUploadRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
        method: "POST",
        headers: { authorization: `Bearer ${botReg.voucher}` },
        body: "{}",
      });
      expect(botUploadRes.status).toBe(200);
      expect(uploadedHooks).toEqual([{ channelId: "ch_wt_1", attachmentId: "att_1" }]);
      broker.revoke(botReg.voucher);

      expect(broker.revoke(reg.voucher)).toBe(true);
      expect(fs.existsSync(reg.voucherFile)).toBe(false);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("skips bot PII attachment filtering for work-thread <= 64 KiB .html uploads with real PiiStore", async () => {
    let seenHeaders: http.IncomingHttpHeaders | undefined;
    const upstream = http.createServer((req, res) => {
      seenHeaders = req.headers;
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "att_html_1", filename: "demo.html", contentType: "text/html", size: 64 }));
      });
    });

    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as { port: number }).port;
    const piiStore = new PiiStore(makeTempDir("alook-wt-pii-"));
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}`, voucherDir: makeTempDir("alook-wt-v2-") });
    const uploadedHooks: Array<{ channelId: string; attachmentId: string }> = [];
    const proxy = await startCredentialProxy(broker, {
      localServices: { pii: piiStore },
      onWorkThreadAttachmentUploaded: (channelId, attachmentId) => {
        uploadedHooks.push({ channelId, attachmentId });
      },
    });

    try {
      const reg = broker.mintWorkThread("ch_wt_html", "cmk_owner_secret");
      const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: reg.voucher });
      const htmlBytes = new TextEncoder().encode("<!doctype html><html><body><h1>OK</h1></body></html>");
      const uploaded = await api.attachmentUpload({
        agentId: "ch_wt_html",
        file: { data: htmlBytes, filename: "demo.html", contentType: "text/html" },
      });
      expect(uploaded.id).toBe("att_html_1");
      expect(uploadedHooks).toEqual([{ channelId: "ch_wt_html", attachmentId: "att_html_1" }]);
      expect(seenHeaders?.["x-work-thread-id"]).toBe("ch_wt_html");
      expect(seenHeaders?.["x-alook-pii-attachment-filters"]).toBeUndefined();
      broker.revoke(reg.voucher);
    } finally {
      await proxy.close();
      piiStore.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
