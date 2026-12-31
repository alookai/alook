import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "./credential-proxy.js";
import { InboxAckBeaconStore } from "./inbox-ack-beacon-store.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";

const FORWARD_PATH = "/api/community/messages/forward";
const PULL_PATH = "/api/community/users/me/inbox/pull";

interface UpstreamCall {
  method: string;
  path: string;
  body: string;
}

const cleanups: Array<() => Promise<void>> = [];
const JSON_CT = { "content-type": "application/json" } as const;

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

function sendJson(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, JSON_CT);
  res.end(JSON.stringify(body));
}

function sendResolveMsg(
  res: http.ServerResponse,
  seq: string,
  content: Record<string, unknown>,
  extra: { channel?: string; sender?: string } = {},
): void {
  sendJson(res, {
    message: {
      seq: `#${seq}`,
      channel: extra.channel ?? "/srv#0001/general",
      sender: extra.sender ?? "@alice#0001",
      content,
      time: "",
    },
  });
}

function postJson(
  url: string,
  voucher: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function postForward(
  proxy: RunningProxy,
  voucher: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return postJson(`${proxy.url}${FORWARD_PATH}`, voucher, body);
}

async function startMockUpstream(
  handler: (call: UpstreamCall, res: http.ServerResponse) => void,
): Promise<{ url: string; calls: UpstreamCall[] }> {
  const calls: UpstreamCall[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const call: UpstreamCall = {
        method: req.method ?? "GET",
        path: req.url ?? "/",
        body: Buffer.concat(chunks).toString("utf8"),
      };
      calls.push(call);
      handler(call, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${addr.port}`, calls };
}

function makeBlockingPii(secret: string, options: { broken?: boolean; enabled?: boolean } = {}): PiiProxy {
  const filter = { id: "builtin.secret", name: "Secret Filter" };
  const check = (text: string) => {
    if (options.broken) throw new PiiError("PII_PLUGIN_FAILED", "builtin.secret");
    return secret.length > 0 && text.includes(secret) ? [filter] : [];
  };
  return {
    hasEnabledFilters: () => {
      if (options.broken) throw new PiiError("PII_CONFIG_UNAVAILABLE");
      return options.enabled !== false;
    },
    filterWithResult: vi.fn(async (_botId, text) => ({ text, triggeredFilters: check(text) })),
    filterBatchWithResult: vi.fn(async (_botId: string, texts: readonly string[]) => ({
      texts: [...texts],
      triggeredFilters: texts.some((t: string) => check(t).length > 0) ? [filter] : [],
    })),
    local: vi.fn(async () => ({ revision: 0, plugins: [] })),
  };
}

async function setupProxy(options: {
  upstreamUrl: string;
  pii?: PiiProxy;
  ackBeacons?: InboxAckBeaconStore;
  pullSendAlignment?: { parallelWindowMs: number };
}): Promise<{
  proxy: RunningProxy;
  mainVoucher: string;
  cloneVoucher: string;
}> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-fwd-proxy-"));
  const broker = new CredentialBroker({
    upstreamBaseUrl: options.upstreamUrl,
    voucherDir: path.join(tmpDir, "vouchers"),
  });
  const mainVoucher = broker.mint(
    "bot_main",
    "launch_main",
    ["read", "send", "attach", "profile", "server"],
    "crk_main_key",
  ).voucher;
  const cloneVoucher = broker.mintClone(
    "bot_main",
    "Maia#6751#1234",
    "crk_main_key",
    ["read", "send", "attach", "server"],
    { channelId: "dm_thread_1", ref: "/.dm/owner#0001/#1" },
  ).voucher;
  const proxy = await startCredentialProxy(broker, {
    pii: options.pii,
    ackBeacons: options.ackBeacons,
    pullSendAlignment: options.pullSendAlignment,
  });
  cleanups.push(async () => {
    await proxy.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { proxy, mainVoucher, cloneVoucher };
}

describe("credential proxy POST /api/community/messages/forward", () => {
  it("blocks clones with 403 main_only_denied and blocks /.local/* refs before upstream", async () => {
    const upstream = await startMockUpstream((_call, res) => {
      sendJson(res, { state: "sent", message: { channel: "/srv#1/digest", seq: "#1" } });
    });
    const { proxy, mainVoucher, cloneVoucher } = await setupProxy({ upstreamUrl: upstream.url });

    const cloneRes = await postForward(proxy, cloneVoucher, {
      target: "/.dm/owner#0001/#1",
      messageRefs: ["/.dm/owner#0001/#1#2"],
    });
    expect(cloneRes.status).toBe(403);
    await expect(cloneRes.json()).resolves.toMatchObject({ code: "main_only_denied" });

    const localTargetRes = await postForward(proxy, mainVoucher, {
      target: "/.local/clones",
      messageRefs: ["/srv#0001/general#1"],
    });
    expect(localTargetRes.status).toBe(404);

    const localSrcRes = await postForward(proxy, mainVoucher, {
      target: "/srv#0001/digest",
      messageRefs: ["/.local/clones#1"],
    });
    expect(localSrcRes.status).toBe(404);
    expect(upstream.calls).toHaveLength(0);
  });

  it("scans comment, source text, attachments, and Pages fail-closed before forwarding", async () => {
    const resolveContents: Record<string, Record<string, unknown>> = {
      "1": { text: "contains TOP_SECRET text" },
      "2": {
        text: "clean text",
        attachments: [
          {
            id: "att_leak",
            filename: "notes.txt",
            contentType: "text/plain",
            size: 20,
          },
        ],
      },
      "3": {
        text: "clean text",
        pages: [
          {
            kind: "alook_page",
            id: "page_leak",
            type: "docs",
            title: "Doc",
          },
        ],
      },
      "4": { text: "completely safe" },
    };
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const seq = new URL(call.path, "http://upstream").searchParams.get("seq") ?? "";
        if (resolveContents[seq]) {
          sendResolveMsg(res, seq, resolveContents[seq]!);
          return;
        }
      }
      if (call.method === "GET" && call.path.includes("/attachments/att_leak")) {
        res.writeHead(200, { "content-type": "text/plain", "x-alook-filename": "notes.txt" });
        res.end("attachment body with TOP_SECRET inside");
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/page_leak/doc") {
        sendJson(res, { title: "Doc", markdown: "Page body with TOP_SECRET" });
        return;
      }
      if (call.method === "POST" && call.path === FORWARD_PATH) {
        sendJson(res, {
          state: "sent",
          message: {
            channel: "/srv#0001/digest",
            seq: "#9",
            content: { text: "" },
          },
        });
        return;
      }
      sendJson(res, { error: "not found" }, 404);
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const fwd = (seq: string, comment?: string) =>
      postForward(proxy, mainVoucher, {
        target: "/srv#0001/digest",
        messageRefs: [`/srv#0001/general#${seq}`],
        ...(comment !== undefined ? { comment } : {}),
      });

    // 1. PII in comment -> 422 before any upstream call
    const commentBlocked = await fwd("4", "leaking TOP_SECRET");
    expect(commentBlocked.status).toBe(422);
    await expect(commentBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 2-4. PII in source text (#1), attachment (#2), and Page (#3) -> 422 before POST /forward
    for (const seq of ["1", "2", "3"]) {
      const blocked = await fwd(seq);
      expect(blocked.status, `seq ${seq}`).toBe(422);
      await expect(blocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(0);

    // 5. Clean source message + clean comment -> forwards cleanly
    const cleanRes = await fwd("4", "safe summary");
    expect(cleanRes.status).toBe(200);
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(1);
  });

  it("fails closed on broken PII filter, enforces pull+send alignment guard, and expands --ack beacons", async () => {
    const ackBeacons = new InboxAckBeaconStore();
    const upstream = await startMockUpstream((call, res) => {
      if (call.path === PULL_PATH) {
        sendJson(res, {
          messages: [
            { channel: "/srv#0001/digest", seq: "#5", sender: "@alice#0001", content: { text: "new" }, time: "" },
          ],
          hasMore: false,
        });
        return;
      }
      sendJson(res, {
        state: "sent",
        message: { channel: "/srv#0001/digest", seq: "#6", content: { text: "" } },
        ackApplied: [{ channel: "/srv#0001/digest", channelId: "ch_dst", seq: 5 }],
      });
    });

    // Broken PII config blocks even without comment
    const brokenCtx = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("x", { broken: true }),
    });
    const brokenRes = await postForward(brokenCtx.proxy, brokenCtx.mainVoucher, {
      target: "/srv#0001/digest",
      messageRefs: ["/srv#0001/general#1"],
    });
    expect(brokenRes.status).toBe(422);
    await expect(brokenRes.json()).resolves.toMatchObject({ code: "PII_CONFIG_UNAVAILABLE" });

    // Pull+send alignment guard + ack beacon expansion
    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      ackBeacons,
      pullSendAlignment: { parallelWindowMs: 10_000 },
    });
    const beaconId = ackBeacons.commitAccepted("bot_main", "a7f2", [
      { channel: "/srv#0001/digest", channelId: "ch_dst", seq: 5 },
    ]);

    // Trigger inbox pull -> opens post-pull alignment window for /srv#0001/digest
    const pullRes = await postJson(`${proxy.url}${PULL_PATH}`, mainVoucher, { max: 10 });
    expect(pullRes.status).toBe(200);

    // Immediate forward into /srv#0001/digest is blocked by pullSendAlignmentGuard (409)
    const blockedGuard = await postForward(proxy, mainVoucher, {
      target: "/srv#0001/digest",
      messageRefs: ["/srv#0001/general#1"],
    });
    expect(blockedGuard.status).toBe(409);
    await expect(blockedGuard.json()).resolves.toMatchObject({ code: "channel_not_aligned" });

    // Forward into another channel expands --ack beacon into ackCursors and strips caller ack
    const okRes = await postForward(proxy, mainVoucher, {
      target: "/srv#0001/other",
      messageRefs: ["/srv#0001/general#1"],
      ack: beaconId,
      skipAlignment: true,
    });
    expect(okRes.status).toBe(200);
    const fwdCall = upstream.calls.find((c) => c.path === FORWARD_PATH);
    expect(fwdCall).toBeDefined();
    const sentBody = JSON.parse(fwdCall!.body);
    expect(sentBody.ack).toBeUndefined();
    expect(sentBody.skipAlignment).toBeUndefined();
    expect(sentBody.ackCursors).toEqual([{ channel: "/srv#0001/digest", channelId: "ch_dst", seq: 5 }]);
  });

  it("handles forward source fetch errors fail-closed (400/404/502/413) and structured PII", async () => {
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const seq = new URL(call.path, "http://upstream").searchParams.get("seq");
        if (seq === "10") return sendJson(res, { error: "message not found" }, 404);
        if (seq === "11") return sendJson(res, { message: "not-an-object" });
        if (seq === "12") return sendJson(res, { message: { seq: "#12", content: "not-an-object" } });
        if (seq === "15") {
          return sendJson(res, { message: { seq: "#999", content: { text: "mismatched seq payload" } } });
        }
        if (seq === "13") {
          res.writeHead(200, { ...JSON_CT, "content-length": "999999" });
          res.end("{}");
          return;
        }
        if (seq === "14") {
          return sendResolveMsg(res, "14", {
            question: { summary: "TOP_SECRET choice" },
          });
        }
      }
      sendJson(res, {
        state: "sent",
        message: {
          channel: "/srv#0001/digest",
          seq: "#1",
        },
      });
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const fwd = (messageRefs: string[]) =>
      postForward(proxy, mainVoucher, { target: "/srv#0001/digest", messageRefs });

    // Mixed channels rejected 400 before upstream POST
    expect((await fwd(["/srv#0001/general#1", "/srv#0001/other#2"])).status).toBe(400);
    // 404 passthrough
    expect((await fwd(["/srv#0001/general#10"])).status).toBe(404);

    // Malformed upstream message / content / mismatched seq -> 502 forward_source_fetch_failed
    const badMsg = await fwd(["/srv#0001/general#11"]);
    expect(badMsg.status).toBe(502);
    await expect(badMsg.json()).resolves.toMatchObject({ code: "forward_source_fetch_failed" });

    expect((await fwd(["/srv#0001/general#12"])).status).toBe(502);

    const mismatchedSeq = await fwd(["/srv#0001/general#15"]);
    expect(mismatchedSeq.status).toBe(502);
    await expect(mismatchedSeq.json()).resolves.toMatchObject({ code: "forward_source_fetch_failed" });

    // Oversized source payload (413) -> fail-closed 422 PII_UNAVAILABLE
    const oversized = await fwd(["/srv#0001/general#13"]);
    expect(oversized.status).toBe(422);
    await expect(oversized.json()).resolves.toMatchObject({ code: "PII_UNAVAILABLE" });

    // Structured content (question) scanned & blocked with 422 PII_BLOCKED
    const structuredBlocked = await fwd(["/srv#0001/general#14"]);
    expect(structuredBlocked.status).toBe(422);
    await expect(structuredBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(0);
  });

  it("blocks outward 1:1 DM & DM side-thread forwards locally with 403 and 0 upstream fetches (P1-2)", async () => {
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const u = new URL(call.path, "http://upstream");
        sendResolveMsg(res, u.searchParams.get("seq") ?? "1", { text: "safe same-DM message" }, {
          channel: u.searchParams.get("ref") ?? "",
        });
        return;
      }
      sendJson(res, {
        state: "sent",
        message: {
          channel: "/.dm/alice#0001",
          seq: "#9",
          content: { text: "" },
        },
      });
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const send = (target: string, messageRefs: string[]) =>
      postForward(proxy, mainVoucher, { target, messageRefs });

    const outwardCases: Array<[string, string[]]> = [
      ["/srv#0001/general", ["/.dm/alice#0001#1"]],
      ["/.group/grp_1", ["/.dm/alice#0001#1"]],
      ["/.dm/bob#0002", ["/.dm/alice#0001#1"]],
      ["/.dm/alice#0001/#42", ["/.dm/alice#0001#1"]],
      ["/.dm/alice#0001", ["/.dm/alice#0001/#42#1"]],
      ["/srv#0001/general", ["/.dm/alice#0001/#42#1"]],
    ];
    for (const [target, refs] of outwardCases) {
      const r = await send(target, refs);
      expect(r.status, `${refs[0]} -> ${target}`).toBe(403);
      await expect(r.json()).resolves.toMatchObject({ code: "DM_FORWARD_FORBIDDEN" });
    }
    expect(upstream.calls).toHaveLength(0);

    // Same-DM and same-DM-thread forwards are allowed through
    expect((await send("/.dm/ALICE#0001", ["/.dm/alice#0001#1"])).status).toBe(200);
    expect((await send("/.dm/alice#0001/#42", ["/.dm/alice#0001/#42#1"])).status).toBe(200);
  });

  it("blocks forwarded message when msg.sender matches local PII filter (P1-3)", async () => {
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        return sendResolveMsg(
          res,
          "1",
          { text: "benign message body" },
          { sender: "@TOP_SECRET_USER#0001" },
        );
      }
      sendJson(res, {
        state: "sent",
        message: {
          channel: "/srv#0001/digest",
          seq: "#1",
        },
      });
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const res = await postForward(proxy, mainVoucher, {
      target: "/srv#0001/digest",
      messageRefs: ["/srv#0001/general#1"],
    });
    expect(res.status).toBe(422);
    await expect(res.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(0);
  });

  it("blocks forwarded Slides ./assets/* and Page/Slides cover PNG tEXt secrets, allowing clean forward", async () => {
    const cleanPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
      "base64",
    );
    const makeSecretPng = (secret: string) => {
      const iend = cleanPng.length - 12;
      const payload = Buffer.from(`Comment\0${secret}`, "latin1");
      const len = Buffer.alloc(4);
      len.writeUInt32BE(payload.byteLength, 0);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(0x12345678, 0);
      return Buffer.concat([
        cleanPng.subarray(0, iend), len, Buffer.from("tEXt", "ascii"), payload, crc, cleanPng.subarray(iend),
      ]);
    };
    const secretPng = makeSecretPng("TOP_SECRET");
    const seqToPage: Record<string, { id: string; type: string }> = {
      "1": { id: "sld_md_leak", type: "slides" },
      "2": { id: "sld_css_leak", type: "slides" },
      "3": { id: "sld_cov_leak", type: "slides" },
      "4": { id: "pg_cov_leak", type: "page" },
      "5": { id: "sld_clean", type: "slides" },
    };
    const jsonRoutes: Record<string, unknown> = {
      "/api/community/pages/sld_md_leak/doc": {
        type: "slides",
        title: "Deck",
        markdown: "# Hi\n\n![img](./assets/md.png)",
      },
      "/api/community/pages/sld_css_leak/doc": {
        type: "slides",
        title: "Deck",
        markdown: "# Hi",
        themeCss: '.alook-slide-canvas { background-image: url("./assets/bg.png"); }',
      },
      "/api/community/pages/sld_cov_leak/doc": {
        type: "slides",
        title: "Deck",
        markdown: "# Hi",
      },
      "/api/community/pages/pg_cov_leak/state": {
        pageId: "pg_cov_leak",
        title: "Clean",
        archiveAttachmentId: "att_ok",
        state: {},
        version: 0,
      },
      "/api/community/pages/sld_clean/doc": {
        type: "slides",
        title: "Deck",
        markdown: "# Clean\n\n![ok](./assets/ok.png)",
      },
    };
    const pngRoutes: Record<string, Buffer> = {
      "/api/community/pages/sld_md_leak/assets/md.png": secretPng,
      "/api/community/pages/sld_css_leak/assets/bg.png": secretPng,
      "/api/community/pages/sld_cov_leak/cover": secretPng,
      "/api/community/pages/pg_cov_leak/cover": secretPng,
      "/api/community/pages/sld_clean/assets/ok.png": cleanPng,
    };

    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const seq = new URL(call.path, "http://upstream").searchParams.get("seq") ?? "";
        const pg = seqToPage[seq]!;
        return sendResolveMsg(res, seq, {
          text: "see deck",
          pages: [
            {
              kind: "alook_page",
              id: pg.id,
              type: pg.type,
              title: "Deck",
            },
          ],
        });
      }
      if (call.method === "GET" && call.path in jsonRoutes) return sendJson(res, jsonRoutes[call.path]);
      if (call.method === "GET" && call.path in pngRoutes) {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(pngRoutes[call.path]);
        return;
      }
      if (call.method === "GET" && call.path.includes("/attachments/att_ok")) {
        res.writeHead(200, { "content-type": "text/html", "x-alook-filename": "index.html" });
        res.end("<html>ok</html>");
        return;
      }
      if (call.method === "POST" && call.path === FORWARD_PATH) {
        return sendJson(res, {
          state: "sent",
          message: {
            channel: "/srv#0001/digest",
            seq: "#10",
            content: { text: "" },
          },
        });
      }
      sendJson(res, { error: "not found" }, 404);
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const fwd = (seq: string) =>
      postForward(proxy, mainVoucher, { target: "/srv#0001/digest", messageRefs: [`/srv#0001/general#${seq}`] });

    for (const seq of ["1", "2", "3", "4"]) {
      const r = await fwd(seq);
      expect(r.status, `seq ${seq}`).toBe(422);
      await expect(r.json(), `seq ${seq}`).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(0);

    const ok = await fwd("5");
    expect(ok.status).toBe(200);
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(1);
  });
});
