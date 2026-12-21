import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { PiiStore } from "../pii/store.js";
import { CredentialBroker, startCredentialProxy } from "./credential-proxy.js";
import { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Work Thread owner-proxy route policy and broker cleanup", () => {
  it("allows owner-readable cloud GET endpoints and denies all cloud write routes and cross-channel uploads", async () => {
    const received: Array<{
      method: string;
      url: string;
      auth: string | undefined;
      workThreadId: string | undefined;
      agentId: string | undefined;
    }> = [];

    const upstream = http.createServer((req, res) => {
      received.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        auth: req.headers["authorization"],
        workThreadId: typeof req.headers["x-work-thread-id"] === "string" ? req.headers["x-work-thread-id"] : undefined,
        agentId: typeof req.headers["x-agent-id"] === "string" ? req.headers["x-agent-id"] : undefined,
      });
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${port}`,
      voucherDir: path.join(makeTempDir("alook-wt-cred-"), "vouchers"),
    });
    const proxy = await startCredentialProxy(broker);

    try {
      const reg = broker.mintWorkThread("wt_owner_1", "cmk_owner_key");
      expect(reg.capabilities).toEqual(
        expect.arrayContaining(["read", "attach", "send", "server", "friend", "profile"]),
      );

      const allowedGets: readonly string[] = [
        "/api/community/servers",
        "/api/community/servers/channels",
        "/api/community/servers/resolve/channels?server=Alook%235620",
        "/api/community/servers/resolve/members?server=Alook%235620",
        `/api/community/channels/resolve/messages?ref=${encodeURIComponent("/Alook#5620/general")}`,
        `/api/community/channels/resolve/messages/seq/42?ref=${encodeURIComponent("/Alook#5620/general")}`,
        `/api/community/channels/resolve/members?ref=${encodeURIComponent("/Alook#5620/general")}`,
        `/api/community/messages/resolve?ref=${encodeURIComponent("/Alook#5620/general")}&seq=42`,
        `/api/community/messages/resolve/properties?ref=${encodeURIComponent("/Alook#5620/general")}&seq=42`,
        "/api/community/users/me/marks",
        "/api/community/users/me/profile",
        "/api/community/friends/accepted",
        "/api/community/friends/pending",
        "/api/community/pages",
        "/api/community/pages/pg_1/doc",
        "/api/community/schedule/events",
        "/api/community/schedule/events/evt_1",
        "/api/community/channels/resolve/attachments/att_from_other_channel",
        "/api/community/channels/other_channel_id/attachments/att_from_other_channel",
      ];

      for (const endpoint of allowedGets) {
        const res = await fetch(`${proxy.url}${endpoint}`, {
          method: "GET",
          headers: { authorization: `Bearer ${reg.voucher}` },
        });
        expect(res.status, `GET ${endpoint}`).toBe(200);
        expect(received.at(-1)).toMatchObject({
          method: "GET",
          url: endpoint,
          auth: "Bearer cmk_owner_key",
          workThreadId: "wt_owner_1",
          agentId: undefined,
        });
      }

      // Own-thread attachment uploads succeed via resolve or own channelId.
      for (const ownUpload of [
        "/api/community/channels/resolve/attachments",
        "/api/community/channels/wt_owner_1/attachments",
      ]) {
        const res = await fetch(`${proxy.url}${ownUpload}`, {
          method: "POST",
          headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
          body: "{}",
        });
        expect(res.status, `POST ${ownUpload}`).toBe(200);
      }

      // Owner-identity write endpoints and inbox pull/ack/snapshot are permitted.
      const allowedOwnerWrites: ReadonlyArray<[string, string, string?]> = [
        ["POST", "/api/community/channels/resolve/messages", JSON.stringify({ channel: "/Alook#5620/general", content: { text: "hello" } })],
        ["PUT", "/api/community/messages/resolve/properties?type=emoji", JSON.stringify({ channel: "/Alook#5620/general", seq: 1, property: { type: "emoji", value: "👍" } })],
        ["DELETE", "/api/community/messages/resolve/properties?type=tag", JSON.stringify({ channel: "/Alook#5620/general", seq: 1, property: { type: "tag", value: ["bug"] } })],
        ["PATCH", `/api/community/channels/resolve?ref=${encodeURIComponent("/Alook#5620/general/#1")}`, JSON.stringify({ name: "renamed" })],
        ["POST", "/api/community/users/me/inbox/pull", "{}"],
        ["POST", "/api/community/users/me/inbox/ack", JSON.stringify({ cursors: [] })],
        ["GET", "/api/community/users/me/inbox/snapshot"],
        ["POST", "/api/community/pages", "{}"],
        ["PUT", "/api/community/pages/pg_1", JSON.stringify({ archiveAttachmentId: "att_2" })],
        ["PUT", "/api/community/pages/pg_1/doc", JSON.stringify({ markdown: "ok", ifMatch: "e1" })],
        ["PUT", "/api/community/pages/pg_1/cover", "{}"],
        ["DELETE", "/api/community/pages/pg_1"],
      ];
      for (const [method, endpoint, body] of allowedOwnerWrites) {
        const res = await fetch(`${proxy.url}${endpoint}`, {
          method,
          headers: {
            authorization: `Bearer ${reg.voucher}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body } : {}),
        });
        expect(res.status, `${method} ${endpoint}`).toBe(200);
      }

      const upstreamCountBeforeBlocked = received.length;

      // Self and cross-work-thread sends are rejected early with 403 work_thread_send_forbidden.
      for (const [endpoint, body] of [
        ["/api/community/channels/wt_owner_1/messages", JSON.stringify({ channel: "/.work/wt_owner_1", content: { text: "no" } })],
        ["/api/community/channels/resolve/messages", JSON.stringify({ channel: "/.work/wt_owner_1", content: { text: "no" } })],
        ["/api/community/channels/resolve/messages", JSON.stringify({ channel: "/.work/wt_other_99", content: { text: "no" } })],
        ["/api/community/channels/resolve/messages?ref=/.work/wt_other_99", JSON.stringify({ channel: "/.work/wt_other_99", content: { text: "no" } })],
        ["/api/community/channels/resolve/messages?ref=/Alook%235620/general&ref=/.work/wt_other_99", JSON.stringify({ content: { text: "no" } })],
        ["/api/community/channels/resolve/messages?Ref=/.work/wt_other_99", JSON.stringify({ content: { text: "no" } })],
      ] as const) {
        const res = await fetch(`${proxy.url}${endpoint}`, {
          method: "POST",
          headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
          body,
        });
        expect(res.status, `POST ${endpoint}`).toBe(403);
        expect(await res.json(), `POST ${endpoint}`).toMatchObject({ code: "work_thread_send_forbidden" });
      }

      // Non-allowlisted routes (external IM, raw reactions, channel leave, server create/leave,
      // invites, friends mutations/blocked, profile/avatar, notifications, webhooks/triggers,
      // and cross-channel uploads) remain 403 work_thread_scope_denied.
      const blocked: ReadonlyArray<[string, string, string?]> = [
        ["POST", "/api/community/messages/external-send", JSON.stringify({ externalRef: "ext_tg_1", text: "no" })],
        ["PUT", "/api/community/messages/m1/reactions/%F0%9F%91%8D"],
        ["DELETE", "/api/community/messages/m1/reactions/%F0%9F%91%8D"],
        ["DELETE", `/api/community/channels/resolve/members/self?ref=${encodeURIComponent("/Alook#5620/general")}`],
        ["DELETE", `/api/community/channels/resolve/participants/self?ref=${encodeURIComponent("/Alook#5620/general/#1")}`],
        ["POST", "/api/community/channels/other_ch/attachments", "{}"],
        ["POST", "/api/community/channels/resolve/attachments?target=/Alook#5620/general", "{}"],
        ["POST", "/api/community/channels/resolve/attachments?ref=/Alook#5620/general", "{}"],
        ["POST", "/api/community/channels/resolve/attachments?channelId=other_ch", "{}"],
        ["POST", "/api/community/channels/resolve/attachments?channel_id=other_ch", "{}"],
        ["POST", "/api/community/channels/resolve/attachments/att_1", "{}"],
        ["POST", "/api/community/servers", JSON.stringify({ name: "nope" })],
        ["POST", "/api/community/servers/srv_1/leave", "{}"],
        ["POST", "/api/community/invites/inv_1/join", "{}"],
        ["GET", "/api/community/friends/blocked"],
        ["POST", "/api/community/friends/request", JSON.stringify({ username: "alice#0001" })],
        ["DELETE", "/api/community/friends/resolve?username=alice%230001"],
        ["PATCH", "/api/community/users/me/profile", JSON.stringify({ bio: "nope" })],
        ["POST", "/api/community/users/me/avatar", "{}"],
        ["GET", "/api/community/users/me/notifications"],
        ["PUT", "/api/community/users/me/notifications/channel/resolve", "{}"],
        ["DELETE", "/api/community/users/me/notifications/server/resolve"],
        ["POST", "/api/community/pages/pg_1/operations", "{}"],
        ["POST", "/api/community/schedule/events", "{}"],
        ["PATCH", "/api/community/schedule/events/evt_1", "{}"],
        ["DELETE", "/api/community/schedule/events/evt_1"],
        ["GET", "/api/community/bots/me/webhooks"],
        ["POST", "/api/community/bots/trigger-requests", "{}"],
      ];

      for (const [method, endpoint, body] of blocked) {
        const res = await fetch(`${proxy.url}${endpoint}`, {
          method,
          headers: {
            authorization: `Bearer ${reg.voucher}`,
            ...(body ? { "content-type": "application/json" } : {}),
          },
          ...(body ? { body } : {}),
        });
        expect(res.status, `${method} ${endpoint}`).toBe(403);
        expect(await res.json(), `${method} ${endpoint}`).toMatchObject({ code: "work_thread_scope_denied" });
      }

      expect(received).toHaveLength(upstreamCountBeforeBlocked);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("revokeWorkThread revokes all vouchers and removes matching disk dirs without touching other work threads", () => {
    const baseDir = makeTempDir("alook-wt-revoke-");
    const voucherDir = path.join(baseDir, "vouchers");
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9", voucherDir });

    // Fail-soft when work-threads voucher root dir does not exist yet.
    expect(broker.revokeWorkThread("wt_missing")).toBe(0);

    const a1 = broker.mintWorkThread("wt_1", "cmk_1");
    const a2 = broker.mintWorkThread("wt_1", "cmk_1");
    const prefixSibling = broker.mintWorkThread("wt_1-sub", "cmk_1");
    const other = broker.mintWorkThread("wt_2", "cmk_1");

    // Simulate an orphaned disk dir from a prior daemon run for wt_1.
    const workRootDir = path.join(baseDir, "vouchers-work-threads");
    const staleDir = path.join(workRootDir, "work-wt_1-deadbeef");
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, "voucher.token"), "stale");

    expect(broker.revokeWorkThread("wt_1")).toBe(2);

    // Both active vouchers and the stale dir for wt_1 are gone.
    expect(broker.check(`Bearer ${a1.voucher}`).ok).toBe(false);
    expect(broker.check(`Bearer ${a2.voucher}`).ok).toBe(false);
    expect(fs.existsSync(path.dirname(a1.voucherFile))).toBe(false);
    expect(fs.existsSync(path.dirname(a2.voucherFile))).toBe(false);
    expect(fs.existsSync(staleDir)).toBe(false);

    // Other work threads (including prefix-sharing wt_1-sub) remain intact.
    expect(broker.check(`Bearer ${prefixSibling.voucher}`).ok).toBe(true);
    expect(broker.check(`Bearer ${other.voucher}`).ok).toBe(true);
    expect(fs.existsSync(prefixSibling.voucherFile)).toBe(true);
    expect(fs.existsSync(other.voucherFile)).toBe(true);

    // Second call is idempotent & fail-soft.
    expect(broker.revokeWorkThread("wt_1")).toBe(0);
  });

  it("evicts deleted /.work/<id> bot ack beacons cleanly on terminal ackFailed while preserving live channels, and allows CLI /.work/<id> read/send", async () => {
    const seenRequests: Array<{ method: string; url: string; body: string }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        seenRequests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        if (req.url === "/api/community/users/me/inbox/pull") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: [],
            hasMore: false,
            ackApplied: [{ channel: "/demo#1234/general", channelId: "ch_live", seq: 5 }],
            ackFailed: [
              { channel: "/.work/wt_deleted_1", seq: 3, code: "unresolvable", error: "work thread not found" },
            ],
          }));
          return;
        }
        if (req.method === "GET" && req.url?.startsWith("/api/community/channels/resolve/messages")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            items: [{ seq: "#1", channel: "/.work/wt_live_1", sender: "@gus#1813", content: { text: "hi" }, time: "2026-01-01T00:00:00Z" }],
            hasMore: false,
            latestSeq: 1,
          }));
          return;
        }
        if (req.method === "POST" && req.url === "/api/community/channels/resolve/messages") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            state: "sent",
            message: { seq: "#2", channel: "/.work/wt_live_1", sender: "@Maia#6751", content: { text: "reply" }, time: "2026-01-01T00:00:01Z" },
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${port}`,
      voucherDir: path.join(makeTempDir("alook-wt-ack-"), "vouchers"),
    });
    const ackBeacons = new InboxAckBeaconStore();
    const proxy = await startCredentialProxy(broker, { ackBeacons });

    try {
      const botReg = broker.mint("bot_1", "launch_1", ["read", "send", "server", "friend"], "crk_bot_1");
      ackBeacons.commitAccepted("bot_1", "a1b2", [
        { channel: "/.work/wt_deleted_1", channelId: "wt_deleted_1", seq: 3 },
        { channel: "/demo#1234/general", channelId: "ch_live", seq: 5 },
      ]);
      ackBeacons.commitAccepted("bot_1", "c3d4", [
        { channel: "/demo#1234/other", channelId: "ch_other", seq: 9 },
      ]);

      const pullRes = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { authorization: `Bearer ${botReg.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ ack: "a1b2", ackPulled: true }),
      });
      expect(pullRes.status).toBe(200);
      await pullRes.json();

      // Deleted /.work/<id> cursor and applied ch_live are evicted; untouched c3d4 remains!
      expect(ackBeacons.resolveCumulativeCursors("bot_1", "a1b2")).toBeNull();
      expect(ackBeacons.resolveCumulativeCursors("bot_1", "c3d4")?.cursors).toEqual([
        { channel: "/demo#1234/other", channelId: "ch_other", seq: 9 },
      ]);

      // Bot ProxyServerApi reads and replies to /.work/<id> seamlessly.
      const botApi = createProxyServerApi({ proxyUrl: proxy.url, voucher: botReg.voucher });
      const hist = await botApi.read({ agentId: "bot_1", channel: "/.work/wt_live_1", limit: 10 });
      expect(hist.items).toHaveLength(1);
      expect(hist.items[0]?.channel).toBe("/.work/wt_live_1");

      const sent = await botApi.send({
        agentId: "bot_1",
        channel: "/.work/wt_live_1",
        content: { text: "reply" },
        replyToSeq: 1,
      });
      expect(sent.state).toBe("sent");
      expect(seenRequests.some((r) => r.method === "GET" && r.url.includes(encodeURIComponent("/.work/wt_live_1")))).toBe(true);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("mints ackBeacon on work-thread inbox pull, expands --ack beacon, runs piiSend safely, and consumes sent attachments", async () => {
    const seenBodies: Array<{ url: string; body: Record<string, unknown> }> = [];
    const seenUploads: Array<{ url: string; raw: string }> = [];
    const consumedCalls: Array<{ channelId: string; attachmentIds: readonly string[] }> = [];
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        if (req.url === "/api/community/channels/wt_owner_2/attachments" && req.method === "POST") {
          seenUploads.push({ url: req.url, raw });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "att_pii_md_1", filename: "notes.md", contentType: "text/markdown", size: raw.length }));
          return;
        }
        const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        seenBodies.push({ url: req.url ?? "/", body: parsed });
        if (req.url === "/api/community/users/me/inbox/pull") {
          const ackCursors = Array.isArray(parsed.ackCursors) ? parsed.ackCursors : [];
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: ackCursors.length > 0
              ? []
              : [{ seq: "#7", channel: "/Alook#5620/general", sender: "@alice#0001", content: { text: "ping" }, time: "2026-01-01T00:00:00Z" }],
            hasMore: false,
            markedCount: 0,
            ...(ackCursors.length > 0
              ? { ackApplied: ackCursors, ackFailed: [] }
              : { ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 7 }], ackApplied: [], ackFailed: [] }),
          }));
          return;
        }
        if (req.url === "/api/community/channels/resolve/messages") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            state: "sent",
            message: { seq: "#8", channel: "/Alook#5620/general", sender: "@gus#1813", content: { text: (parsed.content as { text: string }).text }, time: "2026-01-01T00:00:01Z" },
          }));
          return;
        }
        if (req.url === "/api/community/pages" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            kind: "alook_page",
            id: "page_wt_1",
            type: "page",
            title: "Demo",
          }));
          return;
        }
        if (req.url === "/api/community/pages/page_wt_1" && req.method === "PUT") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            kind: "alook_page",
            id: "page_wt_1",
            type: "page",
            title: "Demo v2",
          }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const baseDir = makeTempDir("alook-wt-owner-proxy-");
    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${port}`,
      voucherDir: path.join(baseDir, "vouchers"),
    });
    const ackBeacons = new InboxAckBeaconStore({ generateId: () => "b4d2" });
    const piiStore = new PiiStore(path.join(baseDir, "pii"));
    const proxy = await startCredentialProxy(broker, {
      ackBeacons,
      pii: piiStore,
      onWorkThreadAttachmentsConsumed: (channelId, attachmentIds) => {
        consumedCalls.push({ channelId, attachmentIds });
      },
    });

    try {
      const wtReg = broker.mintWorkThread("wt_owner_2", "cmk_owner_key");
      const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: wtReg.voucher });

      // 1. Plain inbox pull mints ackBeacon and stores cursors under work thread agentId
      const pulled = await api.inboxPull({ agentId: wtReg.agentId, ackPulled: true });
      expect(pulled.messages).toHaveLength(1);
      expect(pulled.ackBeacon).toBe("b4d2");

      // 2. Follow-up inbox pull --ack b4d2 expands ackCursors cleanly
      const ackedPull = await api.inboxPull({ agentId: wtReg.agentId, ack: "b4d2", ackPulled: true });
      expect(ackedPull.messages).toEqual([]);
      expect(ackedPull.ackApplied).toEqual([{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 7 }]);
      expect(seenBodies.at(-1)?.body.ackCursors).toEqual([{ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 7 }]);

      // 3. Outbound message send with PII is blocked locally (422 PII_BLOCKED) without consuming attachments; clean send passes piiSend safely AND consumes sent attachmentIds
      await expect(
        api.send({
          agentId: wtReg.agentId,
          channel: "/Alook#5620/general",
          content: { text: "Reach me at alice@example.com" },
          attachments: ["att_sent_1"],
        }),
      ).rejects.toMatchObject({ status: 422, code: "PII_BLOCKED" });
      expect(consumedCalls).toEqual([]);

      const sent = await api.send({
        agentId: wtReg.agentId,
        channel: "/Alook#5620/general",
        content: { text: "Status update with no PII" },
        attachments: ["att_sent_1"],
      });
      expect(sent.state).toBe("sent");
      expect(consumedCalls).toEqual([{ channelId: "wt_owner_2", attachmentIds: ["att_sent_1"] }]);
      expect((seenBodies.at(-1)?.body.content as { text: string }).text).toBe("Status update with no PII");

      // 4. Page creation and in-place update both consume archiveAttachmentId so page.zip never leaks onto the work thread reply
      const pageRes = await fetch(`${proxy.url}/api/community/pages`, {
        method: "POST",
        headers: { authorization: `Bearer ${wtReg.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ archiveAttachmentId: "att_page_zip_1", title: "Demo" }),
      });
      expect(pageRes.status).toBe(200);
      const pageUpdateRes = await fetch(`${proxy.url}/api/community/pages/page_wt_1`, {
        method: "PUT",
        headers: { authorization: `Bearer ${wtReg.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ archiveAttachmentId: "att_page_zip_2", title: "Demo v2" }),
      });
      expect(pageUpdateRes.status).toBe(200);
      expect(consumedCalls).toEqual([
        { channelId: "wt_owner_2", attachmentIds: ["att_sent_1"] },
        { channelId: "wt_owner_2", attachmentIds: ["att_page_zip_1"] },
        { channelId: "wt_owner_2", attachmentIds: ["att_page_zip_2"] },
      ]);

      // 5. P1-1: <= 64 KiB text/Markdown uploads from Work Threads block PII locally before leaving the machine
      const boundary = "----AlookWtPiiBoundary";
      const multipart = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="notes.md"',
        "Content-Type: text/markdown",
        "",
        "# Notes\nContact: secret-owner@example.com\n",
        `--${boundary}--`,
        "",
      ].join("\r\n");
      const uploadRes = await fetch(`${proxy.url}/api/community/channels/wt_owner_2/attachments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${wtReg.voucher}`,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body: multipart,
      });
      expect(uploadRes.status).toBe(422);
      await expect(uploadRes.json()).resolves.toMatchObject({
        code: "PII_BLOCKED",
        triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
      });
      expect(seenUploads).toHaveLength(0);

      const cleanMultipart = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="clean.md"',
        "Content-Type: text/markdown",
        "",
        "# Notes\nAll clear.\n",
        `--${boundary}--`,
        "",
      ].join("\r\n");
      const cleanUploadRes = await fetch(`${proxy.url}/api/community/channels/wt_owner_2/attachments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${wtReg.voucher}`,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body: cleanMultipart,
      });
      expect(cleanUploadRes.status).toBe(200);
      expect(seenUploads).toHaveLength(1);
    } finally {
      await piiStore.close();
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("enforces host owned-bot custom PII rules on work thread sends & uploads and alerts owner on broken inherited filters", async () => {
    const ownerAlerts: Array<{ channel?: string; text?: string; auth?: string }> = [];
    let uploadHits = 0;
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (req.url === "/api/community/channels/resolve/messages" && req.method === "POST") {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            channel?: string;
            content?: { text?: string };
          };
          if (parsed.channel === "/.dm/gus#1813") {
            ownerAlerts.push({
              channel: parsed.channel,
              text: parsed.content?.text,
              auth: req.headers.authorization,
            });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ state: "sent", message: { seq: "#1" } }));
          return;
        }
        if (req.url === "/api/community/channels/wt_owner_3/attachments" && req.method === "POST") {
          uploadHits += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ id: "att_1" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const port = (upstream.address() as { port: number }).port;
    const baseDir = makeTempDir("alook-wt-custom-pii-");
    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${port}`,
      voucherDir: path.join(baseDir, "vouchers"),
    });
    const piiStore = new PiiStore(path.join(baseDir, "pii"));
    await piiStore.local("bot_owner_1", {
      action: "add",
      name: "OwnerCodename",
      description: "Blocks internal codename",
      source: 'export default (text: string): boolean => text.includes("PROJECT_HYPERION_77");',
    });
    await piiStore.local("bot_owner_1", {
      action: "add",
      name: "BrokenCustomRule",
      description: "Throws on BROKEN_TRIGGER",
      source: 'export default (text: string): boolean => { if (text.includes("BROKEN_TRIGGER")) throw new Error("boom"); return false; };',
    });

    const brokenCallbackCalls: Array<{ subjectId: string; workThread: boolean }> = [];
    const proxy = await startCredentialProxy(broker, {
      pii: piiStore,
      onBrokenPiiFilter: ({ subjectId, workThread }) => {
        brokenCallbackCalls.push({ subjectId, workThread });
      },
      resolveWorkThreadPiiAlertTarget: (error) => {
        const sourceBotId = (error as { sourceBotId?: string })?.sourceBotId;
        if (sourceBotId !== "bot_owner_1") return undefined;
        return { botId: "bot_owner_1", runnerKey: "crk_owner_bot_1", ownerHandle: "gus#1813" };
      },
    });

    try {
      const wtReg = broker.mintWorkThread("wt_owner_3", "cmk_owner_key");
      const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: wtReg.voucher });

      // 1. Work Thread outbound send blocked by owner's custom bot PII rule (422 PII_BLOCKED)
      await expect(
        api.send({
          agentId: wtReg.agentId,
          channel: "/Alook#5620/general",
          content: { text: "Shipping PROJECT_HYPERION_77 today" },
        }),
      ).rejects.toMatchObject({ status: 422, code: "PII_BLOCKED" });
      expect(brokenCallbackCalls).toHaveLength(0);

      // 2. Work Thread attachment upload blocked by owner's custom bot PII rule (422 PII_BLOCKED)
      const boundary = "----AlookWtCustomPiiBoundary";
      const multipart = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="spec.md"',
        "Content-Type: text/markdown",
        "",
        "Codename: PROJECT_HYPERION_77\n",
        `--${boundary}--`,
        "",
      ].join("\r\n");
      const uploadRes = await fetch(`${proxy.url}/api/community/channels/wt_owner_3/attachments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${wtReg.voucher}`,
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body: multipart,
      });
      expect(uploadRes.status).toBe(422);
      await expect(uploadRes.json()).resolves.toMatchObject({
        code: "PII_BLOCKED",
        triggeredFilters: [{ name: "OwnerCodename" }],
      });
      expect(uploadHits).toBe(0);

      // 3. Broken inherited filter on Work Thread triggers onBrokenPiiFilter AND alerts owner via owning bot
      await expect(
        api.send({
          agentId: wtReg.agentId,
          channel: "/Alook#5620/general",
          content: { text: "trigger BROKEN_TRIGGER now" },
        }),
      ).rejects.toMatchObject({ status: 422, code: "PII_PLUGIN_FAILED" });
      expect(brokenCallbackCalls).toEqual([{ subjectId: "work_threads", workThread: true }]);
      await new Promise((r) => setTimeout(r, 80));
      expect(ownerAlerts).toHaveLength(1);
      expect(ownerAlerts[0]).toMatchObject({
        channel: "/.dm/gus#1813",
        auth: "Bearer crk_owner_bot_1",
        text: expect.stringContaining("BrokenCustomRule"),
      });
    } finally {
      await piiStore.close();
      await proxy.close();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
