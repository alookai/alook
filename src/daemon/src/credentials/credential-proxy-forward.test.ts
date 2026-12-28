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

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => undefined);
  }
});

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
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "sent", message: { channel: "/srv#1/digest", seq: "#1" } }));
    });
    const { proxy, mainVoucher, cloneVoucher } = await setupProxy({ upstreamUrl: upstream.url });

    const cloneRes = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${cloneVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/.dm/owner#0001/#1",
        messageRefs: ["/.dm/owner#0001/#1#2"],
      }),
    });
    expect(cloneRes.status).toBe(403);
    await expect(cloneRes.json()).resolves.toMatchObject({ code: "main_only_denied" });

    const localTargetRes = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/.local/clones",
        messageRefs: ["/srv#0001/general#1"],
      }),
    });
    expect(localTargetRes.status).toBe(404);

    const localSrcRes = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/.local/clones#1"],
      }),
    });
    expect(localSrcRes.status).toBe(404);
    expect(upstream.calls).toHaveLength(0);
  });

  it("scans comment, source text, attachments, and Pages fail-closed before forwarding", async () => {
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const u = new URL(call.path, "http://upstream");
        const seq = u.searchParams.get("seq");
        if (seq === "1") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                seq: "#1",
                channel: "/srv#0001/general",
                sender: "@alice#0001",
                content: { text: "contains TOP_SECRET text" },
                time: "",
              },
            }),
          );
          return;
        }
        if (seq === "2") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                seq: "#2",
                channel: "/srv#0001/general",
                sender: "@alice#0001",
                content: {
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
                time: "",
              },
            }),
          );
          return;
        }
        if (seq === "3") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                seq: "#3",
                channel: "/srv#0001/general",
                sender: "@alice#0001",
                content: {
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
                time: "",
              },
            }),
          );
          return;
        }
        if (seq === "4") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                seq: "#4",
                channel: "/srv#0001/general",
                sender: "@alice#0001",
                content: { text: "completely safe" },
                time: "",
              },
            }),
          );
          return;
        }
      }
      if (call.method === "GET" && call.path.includes("/attachments/att_leak")) {
        res.writeHead(200, { "content-type": "text/plain", "x-alook-filename": "notes.txt" });
        res.end("attachment body with TOP_SECRET inside");
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/page_leak/doc") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ title: "Doc", markdown: "Page body with TOP_SECRET" }));
        return;
      }
      if (call.method === "POST" && call.path === FORWARD_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            state: "sent",
            message: {
              channel: "/srv#0001/digest",
              seq: "#9",
              content: { text: "" },
            },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });

    // 1. PII in comment -> 422 before any upstream call
    const commentBlocked = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#4"],
        comment: "leaking TOP_SECRET",
      }),
    });
    expect(commentBlocked.status).toBe(422);
    await expect(commentBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 2. PII in source message text -> 422 before POST /forward
    const srcTextBlocked = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#1"],
      }),
    });
    expect(srcTextBlocked.status).toBe(422);
    await expect(srcTextBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 3. PII in source attachment -> 422 before POST /forward
    const srcAttBlocked = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#2"],
      }),
    });
    expect(srcAttBlocked.status).toBe(422);
    await expect(srcAttBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 4. PII in source Page -> 422 before POST /forward
    const srcPageBlocked = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#3"],
      }),
    });
    expect(srcPageBlocked.status).toBe(422);
    await expect(srcPageBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(0);

    // 5. Clean source message + clean comment -> forwards cleanly
    const cleanRes = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#4"],
        comment: "safe summary",
      }),
    });
    expect(cleanRes.status).toBe(200);
    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(1);
  });

  it("fails closed on broken PII filter, enforces pull+send alignment guard, and expands --ack beacons", async () => {
    const ackBeacons = new InboxAckBeaconStore();
    const upstream = await startMockUpstream((call, res) => {
      if (call.path === PULL_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          messages: [
            { channel: "/srv#0001/digest", seq: "#5", sender: "@alice#0001", content: { text: "new" }, time: "" },
          ],
          hasMore: false,
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        state: "sent",
        message: { channel: "/srv#0001/digest", seq: "#6", content: { text: "" } },
        ackApplied: [{ channel: "/srv#0001/digest", channelId: "ch_dst", seq: 5 }],
      }));
    });

    // Broken PII config blocks even without comment
    const brokenCtx = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("x", { broken: true }),
    });
    const brokenRes = await fetch(`${brokenCtx.proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${brokenCtx.mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#1"],
      }),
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
    const pullRes = await fetch(`${proxy.url}${PULL_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({ max: 10 }),
    });
    expect(pullRes.status).toBe(200);

    // Immediate forward into /srv#0001/digest is blocked by pullSendAlignmentGuard (409)
    const blockedGuard = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#1"],
      }),
    });
    expect(blockedGuard.status).toBe(409);
    await expect(blockedGuard.json()).resolves.toMatchObject({ code: "channel_not_aligned" });

    // Forward into another channel expands --ack beacon into ackCursors and strips caller ack
    const okRes = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/other",
        messageRefs: ["/srv#0001/general#1"],
        ack: beaconId,
        skipAlignment: true,
      }),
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
        if (seq === "10") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "message not found" }));
          return;
        }
        if (seq === "11") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "not-an-object" }));
          return;
        }
        if (seq === "12") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: { seq: "#12", content: "not-an-object" } }));
          return;
        }
        if (seq === "15") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: { seq: "#999", content: { text: "mismatched seq payload" } },
            }),
          );
          return;
        }
        if (seq === "13") {
          res.writeHead(200, { "content-type": "application/json", "content-length": "999999" });
          res.end("{}");
          return;
        }
        if (seq === "14") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              message: {
                seq: "#14",
                channel: "/srv#0001/general",
                sender: "@alice#0001",
                content: { question: { summary: "TOP_SECRET choice" } },
                time: "",
              },
            }),
          );
          return;
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "sent", message: { channel: "/srv#0001/digest", seq: "#1" } }));
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const postForward = (messageRefs: string[]) =>
      fetch(`${proxy.url}${FORWARD_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ target: "/srv#0001/digest", messageRefs }),
      });

    // Mixed channels rejected 400 before upstream POST
    const mixed = await postForward(["/srv#0001/general#1", "/srv#0001/other#2"]);
    expect(mixed.status).toBe(400);

    // 404 passthrough
    const missing = await postForward(["/srv#0001/general#10"]);
    expect(missing.status).toBe(404);

    // Malformed upstream message / content -> 502 forward_source_fetch_failed
    const badMsg = await postForward(["/srv#0001/general#11"]);
    expect(badMsg.status).toBe(502);
    await expect(badMsg.json()).resolves.toMatchObject({ code: "forward_source_fetch_failed" });

    const badContent = await postForward(["/srv#0001/general#12"]);
    expect(badContent.status).toBe(502);

    // Mismatched seq from upstream -> fail-closed 502 forward_source_fetch_failed
    const mismatchedSeq = await postForward(["/srv#0001/general#15"]);
    expect(mismatchedSeq.status).toBe(502);
    await expect(mismatchedSeq.json()).resolves.toMatchObject({
      code: "forward_source_fetch_failed",
    });

    // Oversized source payload (413) -> fail-closed 422 PII_UNAVAILABLE
    const oversized = await postForward(["/srv#0001/general#13"]);
    expect(oversized.status).toBe(422);
    await expect(oversized.json()).resolves.toMatchObject({ code: "PII_UNAVAILABLE" });

    // Structured content (question) scanned & blocked with 422 PII_BLOCKED
    const structuredBlocked = await postForward(["/srv#0001/general#14"]);
    expect(structuredBlocked.status).toBe(422);
    await expect(structuredBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    expect(upstream.calls.filter((c) => c.path === FORWARD_PATH)).toHaveLength(0);
  });

  it("blocks outward 1:1 DM & DM side-thread forwards locally with 403 and 0 upstream fetches (P1-2)", async () => {
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const u = new URL(call.path, "http://upstream");
        const ref = u.searchParams.get("ref") ?? "";
        const seq = u.searchParams.get("seq") ?? "1";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            message: {
              seq: `#${seq}`,
              channel: ref,
              sender: "@alice#0001",
              content: { text: "safe same-DM message" },
              time: "",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          state: "sent",
          message: { channel: "/.dm/alice#0001", seq: "#9", content: { text: "" } },
        }),
      );
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const send = (target: string, messageRefs: string[]) =>
      fetch(`${proxy.url}${FORWARD_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ target, messageRefs }),
      });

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
    const sameDm = await send("/.dm/ALICE#0001", ["/.dm/alice#0001#1"]);
    expect(sameDm.status).toBe(200);
    const sameDmThread = await send("/.dm/alice#0001/#42", ["/.dm/alice#0001/#42#1"]);
    expect(sameDmThread.status).toBe(200);
  });

  it("blocks forwarded message when msg.sender matches local PII filter (P1-3)", async () => {
    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            message: {
              seq: "#1",
              channel: "/srv#0001/general",
              sender: "@TOP_SECRET_USER#0001",
              content: { text: "benign message body" },
              time: "",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ state: "sent", message: { channel: "/srv#0001/digest", seq: "#1" } }),
      );
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const res = await fetch(`${proxy.url}${FORWARD_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        target: "/srv#0001/digest",
        messageRefs: ["/srv#0001/general#1"],
      }),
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

    const upstream = await startMockUpstream((call, res) => {
      if (call.method === "GET" && call.path.startsWith("/api/community/messages/resolve?")) {
        const seq = new URL(call.path, "http://upstream").searchParams.get("seq") ?? "";
        const pg = seqToPage[seq]!;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          message: {
            seq: `#${seq}`,
            channel: "/srv#0001/general",
            sender: "@alice#0001",
            content: { text: "see deck", pages: [{ kind: "alook_page", id: pg.id, type: pg.type, title: "Deck" }] },
            time: "",
          },
        }));
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_md_leak/doc") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "slides", title: "Deck", markdown: "# Hi\n\n![img](./assets/md.png)" }));
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_md_leak/assets/md.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(secretPng);
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_css_leak/doc") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          type: "slides", title: "Deck", markdown: "# Hi",
          themeCss: '.alook-slide-canvas { background-image: url("./assets/bg.png"); }',
        }));
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_css_leak/assets/bg.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(secretPng);
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_cov_leak/doc") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "slides", title: "Deck", markdown: "# Hi" }));
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_cov_leak/cover") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(secretPng);
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/pg_cov_leak/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          pageId: "pg_cov_leak", title: "Clean", archiveAttachmentId: "att_ok", state: {}, version: 0,
        }));
        return;
      }
      if (call.method === "GET" && call.path.includes("/attachments/att_ok")) {
        res.writeHead(200, { "content-type": "text/html", "x-alook-filename": "index.html" });
        res.end("<html>ok</html>");
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/pg_cov_leak/cover") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(secretPng);
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_clean/doc") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "slides", title: "Deck", markdown: "# Clean\n\n![ok](./assets/ok.png)" }));
        return;
      }
      if (call.method === "GET" && call.path === "/api/community/pages/sld_clean/assets/ok.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(cleanPng);
        return;
      }
      if (call.method === "POST" && call.path === FORWARD_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          state: "sent", message: { channel: "/srv#0001/digest", seq: "#10", content: { text: "" } },
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    const { proxy, mainVoucher } = await setupProxy({
      upstreamUrl: upstream.url,
      pii: makeBlockingPii("TOP_SECRET"),
    });
    const fwd = (seq: string) =>
      fetch(`${proxy.url}${FORWARD_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${mainVoucher}`, "content-type": "application/json" },
        body: JSON.stringify({ target: "/srv#0001/digest", messageRefs: [`/srv#0001/general#${seq}`] }),
      });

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
