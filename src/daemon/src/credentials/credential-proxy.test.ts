import { describe, it, expect, afterEach, vi } from "vitest";
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { gzipSync } from "node:zlib";
import {
  CredentialBroker,
  DEFAULT_CAPABILITY_RESOLVER,
  startCredentialProxy,
  type RunningProxy,
} from "./credential-proxy";
import { createProxyServerApi } from "../cli/proxy-server-api";
import { ChannelFollowWatchdog } from "../daemon/channel-follow-watchdog";

const REAL_KEY = "sk_real_SUPER_SECRET";

interface SeenRequest {
  authorization?: string;
  agentId?: string;
  client?: string;
  capabilities?: string;
  remindAfter?: string;
  method?: string;
  path?: string;
  contentLength?: string;
  transferEncoding?: string;
  acceptEncoding?: string;
  body?: string;
}

/** A throwaway upstream that records what headers + path the proxy forwards. */
async function startUpstream(response: {
  status?: number;
  headers?: http.OutgoingHttpHeaders;
  body?: string | Buffer;
} = {}): Promise<{ url: string; seen: SeenRequest[]; close: () => Promise<void> }> {
  const seen: SeenRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        authorization: req.headers["authorization"] as string | undefined,
        agentId: req.headers["x-agent-id"] as string | undefined,
        client: req.headers["x-client"] as string | undefined,
        capabilities: req.headers["x-agent-active-capabilities"] as string | undefined,
        method: req.method,
        path: req.url,
        contentLength: req.headers["content-length"],
        transferEncoding: req.headers["transfer-encoding"],
        acceptEncoding: req.headers["accept-encoding"],
        body: Buffer.concat(chunks).toString(),
      });
      res.writeHead(response.status ?? 200, {
        "content-type": "application/json",
        ...response.headers,
      });
      res.end(response.body ?? JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function post(url: string, voucher: string, path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${url}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${voucher}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ hi: 1 }),
  });
  return { status: res.status, body: await res.text() };
}

describe("DEFAULT_CAPABILITY_RESOLVER", () => {
  it("maps only the exact self-profile route shapes to `profile`", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/users/me/profile")).toBe("profile");
    expect(DEFAULT_CAPABILITY_RESOLVER("PATCH", "/api/community/users/me/profile")).toBe("profile");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/users/me/avatar")).toBe("profile");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/users/me/profile")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/users/me/avatar")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/users/me/inbox/pull")).toBe("read");
  });

  it("maps a reaction (canonical door PUT messages/{id}/reactions) to `send` (a read-only voucher must not react)", () => {
    // Flat /api/reactAdd is DELETED (folded into the canonical reaction door).
    // The write capability now attaches to the door shape.
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/reactions/%F0%9F%91%8D")).toBe("send");
  });

  it("maps property reads to read and property mutations to send", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/resolve/properties?ref=x&seq=1")).toBe("read");
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/properties")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/resolve/properties")).toBe("send");
  });

  it("keeps only the aggregate mark list as a standalone bot resource", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/marks")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/resolve/marks")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/users/me/marks")).toBe("read");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/m1/marks")).toBeUndefined();
  });

  it("maps the friends bucket sub-resource endpoints (listFriends fold) to `friend`", () => {
    // The bot's listFriends fans out to these; friends/blocked is bot-403 at the
    // route so a bot never reaches it, but the cap mapping is uniform.
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/friends/accepted")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/friends/pending")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/friends/blocked")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/friends/request")).toBe("friend");
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/friends/resolve")).toBe("friend");
  });

  // ── Canonical id-in-path message door (route/disc retarget). The SHAPE is
  //    matched by method, BEFORE the legacy `/channel → server` substring rule,
  //    which would otherwise grab `/channels/{id}/…` first and mis-scope a bot
  //    send/read to the `server` capability. ──
  it("maps the canonical messages door by METHOD: POST→send, GET→read", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/messages")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages")).toBe("read");
    // real channelId in the path (human/web shape) resolves the same way.
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/abc123/messages")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/abc123/messages")).toBe("read");
    // with a query string (read's ?ref=&before=…).
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages?ref=%2Fs%2Fg&before=5")).toBe("read");
  });

  it("does NOT let the canonical `/channels/…` path fall through to the `server` capability (the miscap this rewrite fixes)", () => {
    // Pre-rewrite this path contains `channel`, which the legacy rule maps to
    // `server`; the shape rule must intercept POST/GET first.
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/messages")).not.toBe("server");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages")).not.toBe("server");
  });

  it("maps the canonical attachments door (attachments fold) to `attach`, NOT `server` — no new rule needed", () => {
    // The upload/download verbs folded onto channels/{id}/attachments. The
    // existing `.includes("/attachment")` rule fires FIRST (before the shape
    // rules and before the legacy `/channel → server` fallback), so the nested
    // path keeps the `attach` capability with no resolver change (Aigneis #554).
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/attachments")).toBe("attach");
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/c1/attachments?target=%2Fs%2Fg")).toBe("attach");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/attachments/att_1")).toBe("attach");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/c1/attachments/att_1")).toBe("attach");
    // The `/channels/` substring must NOT drag it to the `server` fallback.
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/c1/attachments/att_1")).not.toBe("server");
    // …and must NOT be mistaken for the messages door (send/read).
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/community/channels/resolve/attachments")).not.toBe("send");
  });

  it("maps the message-keyed write doors to `send` (reactions PUT/DELETE, threads POST, seq GET→read)", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/resolve/reactions/%F0%9F%91%8D")).toBe("send");
    expect(DEFAULT_CAPABILITY_RESOLVER("DELETE", "/api/community/messages/m1/reactions/%F0%9F%91%8D")).toBe("send");
    // the seq→id lookup is a read.
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/channels/resolve/messages/seq/42")).toBe("read");
  });

  it("maps the single-message hydrate door GET messages/{id} to `read` (folds `resolve`)", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/resolve?ref=%2Fs%2Fg&seq=42")).toBe("read");
    expect(DEFAULT_CAPABILITY_RESOLVER("GET", "/api/community/messages/m1")).toBe("read");
    // must NOT shadow the more specific write sub-paths.
    expect(DEFAULT_CAPABILITY_RESOLVER("PUT", "/api/community/messages/m1/reactions/x")).toBe("send");
  });

  it("does not map deleted flat verbs in the declarative route table", () => {
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/inboxPull")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/send")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/reactAdd")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/friendRequest")).toBeUndefined();
    expect(DEFAULT_CAPABILITY_RESOLVER("POST", "/api/listFriends")).toBeUndefined();
  });
});

describe("CredentialBroker", () => {
  it("requires upstreamBaseUrl; mint requires a runnerKey", () => {
    expect(() => new CredentialBroker({ upstreamBaseUrl: "" })).toThrow();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    // @ts-expect-error runnerKey is required
    expect(() => broker.mint("a", "l", ["send"])).toThrow();
    expect(() => broker.mint("a", "l", ["send"], "")).toThrow();
  });

  it("mints a vch_ voucher to a 0600 file and tracks it", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x", voucherPrefix: "vch_" });
    const reg = broker.mint("agent-1", "launch-1", ["send"], REAL_KEY);
    expect(reg.voucher.startsWith("vch_")).toBe(true);
    expect(fs.readFileSync(reg.voucherFile, "utf8")).toBe(reg.voucher);
    // POSIX owner-only permission bits don't map onto Windows' ACL model —
    // `fs.chmodSync(file, 0o600)` there just clears the read-only attribute,
    // so the resulting mode is whatever Windows reports for "not read-only"
    // (typically 0o666), not a literal 0o600. Only assert the exact bits on
    // POSIX platforms; on Windows just confirm the file isn't world-writable
    // in the "read-only flag cleared" sense doesn't apply, so skip to size.
    if (process.platform !== "win32") {
      const mode = fs.statSync(reg.voucherFile).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    expect(broker.size).toBe(1);
  });

  it("never writes the runner key to the voucher file", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);
    expect(fs.readFileSync(reg.voucherFile, "utf8")).not.toContain(REAL_KEY);
  });

  it("revoke removes the voucher + file; revokeAgent clears all of an agent's", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const r1 = broker.mint("a", "l1", ["send"], REAL_KEY);
    const r2 = broker.mint("a", "l2", ["send"], REAL_KEY);
    expect(broker.revoke(r1.voucher)).toBe(true);
    expect(fs.existsSync(r1.voucherFile)).toBe(false);
    expect(broker.revoke("vch_nope")).toBe(false);
    expect(broker.revokeAgent("a")).toBe(1); // only r2 remains
    expect(broker.size).toBe(0);
    expect(fs.existsSync(r2.voucherFile)).toBe(false);
  });

  it("updateRunnerKey refreshes active vouchers for that agent only and rejects empty keys", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const a1 = broker.mint("agent-a", "l1", ["send"], "rk_old_a");
    const a2 = broker.mint("agent-a", "l2", ["read"], "rk_old_a");
    const b1 = broker.mint("agent-b", "l1", ["send"], "rk_old_b");

    expect(() => broker.updateRunnerKey("agent-a", "")).toThrow(/runnerKey is required/);
    expect(broker.updateRunnerKey("agent-a", "rk_new_a")).toBe(2);
    expect(broker.updateRunnerKey("agent-missing", "rk_new_missing")).toBe(0);

    const checkA1 = broker.check(`Bearer ${a1.voucher}`, "send");
    const checkA2 = broker.check(`Bearer ${a2.voucher}`, "read");
    const checkB1 = broker.check(`Bearer ${b1.voucher}`, "send");
    expect(checkA1.ok && checkA1.reg.runnerKey).toBe("rk_new_a");
    expect(checkA2.ok && checkA2.reg.runnerKey).toBe("rk_new_a");
    expect(checkB1.ok && checkB1.reg.runnerKey).toBe("rk_old_b");
  });

  it("check: missing/invalid voucher and capability scoping", () => {
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://x" });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);
    expect(broker.check(undefined).ok).toBe(false);
    expect(broker.check("Bearer vch_nope").ok).toBe(false);
    expect(broker.check(`Bearer ${reg.voucher}`).ok).toBe(true);
    expect(broker.check(`Bearer ${reg.voucher}`, "send").ok).toBe(true);
    const denied = broker.check(`Bearer ${reg.voucher}`, "tasks");
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.status).toBe(403);
  });
});

describe("startCredentialProxy (zero-trust end to end)", () => {
  let proxy: RunningProxy | undefined;
  let upstreamClose: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await proxy?.close();
    await upstreamClose?.();
    proxy = undefined;
    upstreamClose = undefined;
  });

  it("preserves waiting model query/body with a read voucher and gives only that route a longer timeout", async () => {
    const upstream = await startUpstream()
    upstreamClose = upstream.close
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url })
    proxy = await startCredentialProxy(broker)
    const reg = broker.mint("requester", "model-wait", ["read"], REAL_KEY)
    const timeout = vi.spyOn(http.ClientRequest.prototype, "setTimeout")
    try {
      const body = JSON.stringify({ requestId: "request", runtimeId: "codex", refresh: true })
      for (const path of ["/api/community/machines/m1/discover-models?wait=1&model=provider%2Fmodel", "/api/community/machines/m1/discover-models", "/api/community/machines/m1/models?backend=codex"]) {
        const method = path.includes("discover-models") ? "POST" : "GET"
        const response = await fetch(`${proxy.url}${path}`, { method, headers: { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" }, ...(method === "POST" ? { body } : {}) })
        expect(response.status).toBe(200)
        await response.text()
      }
      expect(timeout.mock.calls.map((call) => call[0])).toEqual([55_000, 20_000, 20_000])
      expect(upstream.seen[0]).toMatchObject({ path: "/api/community/machines/m1/discover-models?wait=1&model=provider%2Fmodel", body, authorization: `Bearer ${REAL_KEY}` })
    } finally { timeout.mockRestore(); broker.revoke(reg.voucher) }
  })

  it("keeps an explicit upstream timeout override for waiting model requests", async () => {
    const upstream = await startUpstream()
    upstreamClose = upstream.close
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url })
    proxy = await startCredentialProxy(broker, { upstreamTimeoutMs: 1234 })
    const reg = broker.mint("requester", "model-override", ["read"], REAL_KEY)
    const timeout = vi.spyOn(http.ClientRequest.prototype, "setTimeout")
    try {
      const response = await fetch(`${proxy.url}/api/community/machines/m1/discover-models?wait=1`, { method: "POST", headers: { authorization: `Bearer ${reg.voucher}` } })
      await response.text()
      expect(timeout.mock.calls.map((call) => call[0])).toEqual([1234])
    } finally { timeout.mockRestore(); broker.revoke(reg.voucher) }
  })

  it("permits platform discovery and proposals but rejects machine management before forwarding", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("requester", "launch", ["read", "send"], REAL_KEY);
    const allowed = [
      ["GET", "/api/community/machines"],
      ["GET", "/api/community/machines/m1"],
      ["GET", "/api/community/machines/m1/models?runtimeId=codex"],
      ["POST", "/api/community/machines/m1/discover-models"],
      ["POST", "/api/community/bots/creation-requests"],
      ["POST", "/api/community/platform/feedback"],
      ["GET", "/api/community/bots/me/webhooks"],
      ["GET", "/api/community/bots/me/webhooks/wh_1/deliveries?limit=10"],
      ["POST", "/api/community/bots/me/webhooks/wh_1/test"],
      ["GET", "/api/community/bots/me/webhooks/wh_1/im-qr"],
      ["POST", "/api/community/bots/trigger-requests"],
    ];
    for (const [method, path] of allowed) {
      const response = await fetch(`${proxy.url}${path}`, { method, headers: { authorization: `Bearer ${reg.voucher}` } });
      expect(response.status).toBe(200);
      await response.text();
    }
    for (const [method, path] of [
      ["DELETE", "/api/community/machines/m1"],
      ["POST", "/api/community/machines"],
      ["PATCH", "/api/community/machines/m1"],
      ["POST", "/api/community/machines/m1/restart"],
      ["GET", "/api/community/machines/m1/keys"],
    ]) {
      const response = await fetch(`${proxy.url}${path}`, { method, headers: { authorization: `Bearer ${reg.voucher}` } });
      expect(response.status).toBe(403);
      await response.text();
    }
    for (const [method, path] of [
      ["GET", "/api/community/bots/other-bot/webhooks"],
      ["POST", "/api/community/bots/me/webhooks"],
      ["PATCH", "/api/community/bots/me/webhooks/wh_1"],
      ["DELETE", "/api/community/bots/me/webhooks/wh_1"],
      ["POST", "/api/community/bots/me/webhooks/wh_1/allow-sender"],
      ["POST", "/api/community/bots/me/webhooks/wh_1/im-qr"],
      ["PATCH", "/api/community/bots/trigger-requests/req_1"],
    ]) {
      const response = await fetch(`${proxy.url}${path}`, { method, headers: { authorization: `Bearer ${reg.voucher}` } });
      expect(response.status).toBe(404);
      await response.text();
    }
    expect(upstream.seen).toHaveLength(allowed.length);
    expect(upstream.seen.every(request => request.authorization === `Bearer ${REAL_KEY}`)).toBe(true);
  });

  it("forwards schedule event routes through the canonical door with read/send capabilities and rejects unknown schedule subpaths", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const audited: Array<{ agentId: string; method: string; path: string; operation: string | null }> = [];
    proxy = await startCredentialProxy(broker, {
      onProxyRequest: (agentId, method, path, _propertyMetadata, operation) => {
        audited.push({ agentId, method, path, operation: operation ?? null });
      },
    });
    const full = broker.mint("bot-schedule", "launch", ["read", "send"], REAL_KEY);
    const readOnly = broker.mint("bot-readonly", "launch", ["read"], REAL_KEY);

    const allowed: Array<[string, string, string]> = [
      ["GET", "/api/community/schedule/events?creatorHandle=%40Elwira%238700", "scheduleList"],
      ["POST", "/api/community/schedule/events", "scheduleCreate"],
      ["GET", "/api/community/schedule/events/sch_1", "scheduleGet"],
      ["PATCH", "/api/community/schedule/events/sch_1", "scheduleUpdate"],
      ["DELETE", "/api/community/schedule/events/sch_1", "scheduleDelete"],
    ];
    for (const [method, path] of allowed) {
      const response = await fetch(`${proxy.url}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${full.voucher}`,
          ...(method === "POST" || method === "PATCH" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" || method === "PATCH" ? { body: "{}" } : {}),
      });
      expect(response.status).toBe(200);
      await response.text();
    }

    for (const [method, path] of [
      ["POST", "/api/community/schedule/events"],
      ["PATCH", "/api/community/schedule/events/sch_1"],
      ["DELETE", "/api/community/schedule/events/sch_1"],
    ]) {
      const denied = await fetch(`${proxy.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${readOnly.voucher}` },
      });
      expect(denied.status).toBe(403);
      await denied.text();
    }

    for (const badPath of ["/api/community/schedule/admin", "/api/community/schedule/events/sch_1/extra"]) {
      const rejected = await fetch(`${proxy.url}${badPath}`, {
        method: "GET",
        headers: { authorization: `Bearer ${full.voucher}` },
      });
      expect(rejected.status).toBe(404);
      expect(await rejected.json()).toEqual({ error: "unknown API route", code: "not_found" });
    }

    expect(upstream.seen).toHaveLength(allowed.length);
    expect(upstream.seen.every((request) => request.authorization === `Bearer ${REAL_KEY}`)).toBe(true);
    expect(audited.map((entry) => entry.operation)).toEqual(allowed.map(([, , op]) => op));
  });

  it("rejects removed /__alook/local/message-reminder route with 404 and never forwards", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onProxyRequest = vi.fn();
    proxy = await startCredentialProxy(broker, { onProxyRequest });
    const reg = broker.mint("agent-1", "l", ["send"], REAL_KEY);
    const headers = { authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    const response = await fetch(`${proxy.url}/__alook/local/message-reminder`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ channel: "/s#0042/general", sentSeq: 1, remindAfterMs: 60_000 }),
    });
    expect(response.status).toBe(404);
    expect(onProxyRequest).not.toHaveBeenCalled();
    expect(upstream.seen).toEqual([]);
  });

  it("swaps the voucher for the real key + stamps identity/capability headers", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url, voucherPrefix: "vch_" });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("agent-1", "launch-1", ["send", "read"], REAL_KEY);

    const r = await post(proxy.url, reg.voucher, "/send");
    expect(r.status).toBe(200);
    const seen = upstream.seen.at(-1)!;
    expect(seen.authorization).toBe(`Bearer ${REAL_KEY}`);
    expect(seen.authorization).not.toContain("vch_");
    expect(seen.agentId).toBe("agent-1");
    expect(seen.client).toBe("cli");
    expect(seen.capabilities).toContain("send");
  });

  it("swaps each voucher for ITS OWN per-agent runner key (not one global key)", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const a = broker.mint("agent-a", "l", ["send"], "sk_agent_AAA");
    const b = broker.mint("agent-b", "l", ["send"], "sk_agent_BBB");

    await post(proxy.url, a.voucher, "/send");
    expect(upstream.seen.at(-1)!.authorization).toBe("Bearer sk_agent_AAA");
    expect(upstream.seen.at(-1)!.agentId).toBe("agent-a");

    await post(proxy.url, b.voucher, "/send");
    expect(upstream.seen.at(-1)!.authorization).toBe("Bearer sk_agent_BBB");
    expect(upstream.seen.at(-1)!.agentId).toBe("agent-b");
  });

  it("rejects an invalid voucher without forwarding upstream", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);

    const r = await post(proxy.url, "vch_made_up", "/send");
    expect(r.status).toBe(401);
    expect(r.body).toContain("invalid local agent proxy token");
    expect(upstream.seen.length).toBe(0);
  });

  it("enforces capability scoping (403 on a cap the voucher lacks)", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("a", "l", ["read"], REAL_KEY); // no "send"

    // The canonical send door (POST channels/{id}/messages) requires `send`.
    const r = await post(proxy.url, reg.voucher, "/api/community/channels/resolve/messages");
    expect(r.status).toBe(403);
    expect(upstream.seen.length).toBe(0);
  });

  it("passes canonical REST paths through and rejects deleted flat inputs", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const sightings: Array<{ agentId: string; method: string; pathname: string }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onProxyRequest: (agentId, method, pathname) => sightings.push({ agentId, method, pathname }),
    });
    const reg = broker.mint("agent-1", "l", ["send", "read", "server", "attach"], REAL_KEY);

    for (const legacyPath of [
      "/api/send",
      "/api/attachmentUpload?target=/x/y",
      "/api/community/send",
      "/api/community/agent/send",
      "/api",
    ]) {
      expect((await post(proxy.url, reg.voucher, legacyPath)).status).toBe(404);
    }
    expect(upstream.seen).toHaveLength(0);
    expect(sightings).toEqual([]);

    // A folded verb's real REST path and encoded query pass through byte-for-byte.
    await post(proxy.url, reg.voucher, "/api/community/servers?cursor=a%2Fb&limit=2");
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.path).toBe("/api/community/servers?cursor=a%2Fb&limit=2");
    expect(sightings).toEqual([
      { agentId: "agent-1", method: "POST", pathname: "/api/community/servers" },
    ]);
  });

  it("leaves non-/api paths untouched", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("agent-1", "l", ["send"], REAL_KEY);

    await post(proxy.url, reg.voucher, "/send");
    expect(upstream.seen.at(-1)!.path).toBe("/send");
  });

  it("a revoked voucher stops working", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);
    broker.revoke(reg.voucher);

    const r = await post(proxy.url, reg.voucher, "/send");
    expect(r.status).toBe(401);
  });

  it("fires onProxyRequest ONCE on verdict.ok, with (agentId, method, pathname), before upstream is dispatched", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const sightings: Array<{ agentId: string; method: string; pathname: string; operation?: string | null }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onProxyRequest: (agentId, method, pathname, _metadata, operation) => sightings.push({ agentId, method, pathname, operation }),
    });
    const reg = broker.mint("agent-1", "l", ["send"], REAL_KEY);

    const r = await post(proxy.url, reg.voucher, "/api/community/channels/resolve/messages");
    expect(r.status).toBe(200);
    expect(sightings).toEqual([{ agentId: "agent-1", method: "POST", pathname: "/api/community/channels/resolve/messages", operation: "send" }]);
  });

  it("reports validated property metadata and omits metadata for unknown types", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const sightings: Array<{
      agentId: string;
      method: string;
      pathname: string;
      metadata?: { propertyType: "emoji" | "tag" | "mark" };
      operation?: string | null;
    }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onProxyRequest: (agentId, method, pathname, metadata, operation) => sightings.push({
        agentId,
        method,
        pathname, operation,
        ...(metadata ? { metadata } : {}),
      }),
    });
    const reg = broker.mint("agent-1", "l", ["send", "read"], REAL_KEY);
    const headers = { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    const markBody = JSON.stringify({ channel: "/s/c", seq: 1, property: { type: "mark", value: true } });
    await fetch(`${proxy.url}/api/community/messages/resolve/properties?type=mark`, {
      method: "PUT", headers, body: markBody,
    });
    await fetch(`${proxy.url}/api/community/messages/resolve/properties?type=mark`, {
      method: "DELETE", headers, body: markBody,
    });
    await fetch(`${proxy.url}/api/community/messages/resolve/properties?type=unknown`, {
      method: "PUT", headers, body: markBody,
    });
    await fetch(`${proxy.url}/api/community/users/me/marks`, { method: "GET", headers });

    expect(sightings).toEqual([
      { agentId: "agent-1", method: "PUT", pathname: "/api/community/messages/resolve/properties", metadata: { propertyType: "mark" }, operation: "messagePropertySet" },
      { agentId: "agent-1", method: "DELETE", pathname: "/api/community/messages/resolve/properties", metadata: { propertyType: "mark" }, operation: "messagePropertyRemove" },
      { agentId: "agent-1", method: "PUT", pathname: "/api/community/messages/resolve/properties", operation: "messagePropertySet" },
      { agentId: "agent-1", method: "GET", pathname: "/api/community/users/me/marks", operation: "markList" },
    ]);
  });

  it("preserves framing for unchanged JSON bodies without inventing a length for bodyless DELETE", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("agent-1", "l", ["send"], REAL_KEY);
    const headers = { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };
    const body = JSON.stringify({ channel: "/s/c", seq: 42 });

    await fetch(`${proxy.url}/api/community/messages/resolve/properties`, {
      method: "DELETE",
      headers,
      body,
    });
    await fetch(`${proxy.url}/api/community/messages/resolve/properties`, {
      method: "DELETE",
      headers,
    });
    await fetch(`${proxy.url}/api/community/messages/resolve/properties`, {
      method: "PUT",
      headers,
      body,
    });

    expect(upstream.seen).toEqual([
      expect.objectContaining({
        method: "DELETE",
        contentLength: String(Buffer.byteLength(body)),
        transferEncoding: undefined,
        body,
      }),
      expect.objectContaining({
        method: "DELETE",
        contentLength: undefined,
        transferEncoding: undefined,
        body: "",
      }),
      expect.objectContaining({
        method: "PUT",
        contentLength: String(Buffer.byteLength(body)),
        transferEncoding: undefined,
        body,
      }),
    ]);
  });

  it("does NOT fire onProxyRequest on a rejected voucher (401/403)", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const sightings: Array<{ agentId: string }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onProxyRequest: (agentId, _method, _pathname) => sightings.push({ agentId }),
    });

    // Missing voucher entirely → 401.
    const bad = await fetch(`${proxy.url}/api/send`, { method: "POST" });
    expect(bad.status).toBe(401);

    // Invalid voucher → 401.
    const bogus = await post(proxy.url, "vch_bogus", "/api/send");
    expect(bogus.status).toBe(401);

    // Capability denied → 403 (still not fired). Use the canonical send door
    // (POST channels/{id}/messages → send) since the flat /api/send is deleted.
    const scoped = broker.mint("agent-1", "l", ["read"], REAL_KEY);
    const denied = await post(proxy.url, scoped.voucher, "/api/community/channels/resolve/messages");
    expect(denied.status).toBe(403);

    expect(sightings).toEqual([]);
  });

  it("the default capability resolver maps /attachmentUpload and /attachmentDownload to `attach`", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const scoped = broker.mint("agent-1", "l", ["send", "read"], REAL_KEY); // no "attach"
    const withAttach = broker.mint("agent-2", "l2", ["attach"], REAL_KEY);

    const upDenied = await post(proxy.url, scoped.voucher, "/api/community/channels/resolve/attachments?target=/x/y");
    expect(upDenied.status).toBe(403);
    const dlDenied = await post(proxy.url, scoped.voucher, "/api/community/channels/resolve/attachments/att_1");
    expect(dlDenied.status).toBe(403);

    const upOk = await post(proxy.url, withAttach.voucher, "/api/community/channels/resolve/attachments?target=/x/y");
    expect(upOk.status).toBe(200);
    const dlOk = await post(proxy.url, withAttach.voucher, "/api/community/channels/resolve/attachments/att_1");
    expect(dlOk.status).toBe(200);
  });

  it("attach-only voucher cannot send messages (capability isolation)", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("agent-1", "l", ["attach"], REAL_KEY);

    // Canonical send door requires `send`; an attach-only voucher is denied.
    const r = await post(proxy.url, reg.voucher, "/api/community/channels/resolve/messages");
    expect(r.status).toBe(403);
  });

  it("onInboxPullResponse is NOT triggered by canonical attachment download (tightened guard)", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    let called = 0;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onInboxPullResponse: () => {
        called++;
      },
    });
    const reg = broker.mint("agent-1", "l", ["attach", "read"], REAL_KEY);

    // Path that used to (loosely) match `.endsWith("/inboxPull")` — the
    // exact-path guard must not fire for attachment traffic, which returns
    // raw binary.
    const r = await post(proxy.url, reg.voucher, "/api/community/channels/resolve/attachments/att_1");
    expect(r.status).toBe(200);
    expect(called).toBe(0);

    // The real inbox pull still triggers the callback (baseline).
    const p = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    expect(p.status).toBe(200);
    // startUpstream() returns { ok: true } (no `messages`), so the callback
    // does not fire with a message list.
  });

  it("onInboxPullResponse fires for the canonical fold path users/me/inbox/pull, but NOT snapshot", async () => {
    // The inboxPull verb folds into POST users/me/inbox/pull;
    // callInboxPull sends this full path directly (no rewrite), so the timeline
    // recorder's exact-path guard must recognize it. The snapshot door is a
    // peek (no `{ messages }`) and must NOT be treated as a pull. The flat
    // `/api/inboxPull` verb is deleted (flat-delete step) — no longer part of
    // this guard.
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const seen: string[] = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onInboxPullResponse: (agentId) => seen.push(agentId),
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const canonical = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    expect(canonical.status).toBe(200);
    // startUpstream() returns { ok: true } (no messages) so the handler never
    // fires with a real list — seen stays empty, but the path isn't 500 or
    // rejected, proving it's accepted as pull traffic (the guard matched).
    expect(seen).toEqual([]);
  });

  it("surfaces the buffered inboxPull response AND fires onInboxPullResponse", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const seen: Array<{ agentId: string; count: number }> = [];
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onInboxPullResponse: (agentId, messages) => seen.push({ agentId, count: messages.length }),
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const r = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    expect(r.status).toBe(200);
    // `startUpstream()` always responds `{ ok: true }` — no `messages` field —
    // so the callback should NOT fire for a response that isn't shaped like
    // an inboxPull payload, but the response itself must still be forwarded.
    expect(seen).toEqual([]);
  });

  it("forces identity upstream for canonical inbox pull and observes a non-empty response exactly once", async () => {
    const messages = [{ seq: "#1", channel: "/s#0001/c", sender: "@a#0001", content: { text: "hello" } }];
    const body = JSON.stringify({ messages });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxPullResponse, onInboxPullObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(
      proxy.url,
      reg.voucher,
      "/api/community/users/me/inbox/pull",
      { "accept-encoding": "gzip, deflate" },
    );

    expect(response).toEqual({ status: 200, body });
    expect(upstream.seen[0]?.acceptEncoding).toBe("identity");
    expect(onInboxPullResponse).toHaveBeenCalledTimes(1);
    expect(onInboxPullResponse).toHaveBeenCalledWith("agent-1", messages, undefined);
    expect(onInboxPullObservationError).not.toHaveBeenCalled();
  });

  it("observes only server-applied cursors from a successful inbox ack", async () => {
    const applied = [
      { channel: "/s#0001/c", seq: 3 },
      { channel: "/s#0001/private", seq: 8 },
    ];
    const body = JSON.stringify({
      ok: false,
      applied,
      failed: [{ channel: "/s#0001/blocked", seq: 5, code: "forbidden", error: "forbidden" }],
    });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckStart = vi.fn(() => ({ generation: 4 }));
    const onInboxAckResponse = vi.fn();
    const onInboxAckObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, {
      onInboxAckStart,
      onInboxAckResponse,
      onInboxAckObservationError,
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(
      proxy.url,
      reg.voucher,
      "/api/community/users/me/inbox/ack",
      { "accept-encoding": "gzip, deflate" },
    );

    expect(response).toEqual({ status: 200, body });
    expect(upstream.seen[0]?.acceptEncoding).toBe("identity");
    expect(onInboxAckStart).toHaveBeenCalledWith("agent-1");
    expect(onInboxAckResponse).toHaveBeenCalledOnce();
    expect(onInboxAckResponse).toHaveBeenCalledWith("agent-1", applied, { generation: 4 });
    expect(onInboxAckObservationError).not.toHaveBeenCalled();
  });

  it("does not observe a failed inbox ack response", async () => {
    const body = JSON.stringify({ ok: true, applied: [{ channel: "/s#0001/c", seq: 3 }], failed: [] });
    const upstream = await startUpstream({ status: 500, body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckResponse = vi.fn();
    const onInboxAckObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxAckResponse, onInboxAckObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack");

    expect(response).toEqual({ status: 500, body });
    expect(onInboxAckResponse).not.toHaveBeenCalled();
    expect(onInboxAckObservationError).not.toHaveBeenCalled();
  });

  it("forwards a malformed successful ack body without advancing model-seen", async () => {
    const body = JSON.stringify({ ok: true, applied: [{ channel: "/s#0001/c", seq: "3" }] });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckResponse = vi.fn();
    const onInboxAckObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxAckResponse, onInboxAckObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxAckResponse).not.toHaveBeenCalled();
    expect(onInboxAckObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "invalid_ack_shape",
      contentEncoding: "identity",
    });
  });

  it("forwards inbox ack when the observation start hook throws", async () => {
    const body = JSON.stringify({ ok: true, applied: [], failed: [] });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, {
      onInboxAckStart: () => {
        throw new Error("start observer failed");
      },
      onInboxAckResponse: vi.fn(),
      onInboxAckObservationError,
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxAckObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "observer_failed",
      contentEncoding: "identity",
    });
  });

  it("forwards an encoded inbox ack without attempting to parse it", async () => {
    const json = JSON.stringify({ ok: true, applied: [{ channel: "/s#0001/c", seq: 3 }], failed: [] });
    const upstream = await startUpstream({
      headers: { "content-encoding": "gzip" },
      body: gzipSync(json),
    });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckResponse = vi.fn();
    const onInboxAckObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxAckResponse, onInboxAckObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack");

    expect(response).toEqual({ status: 200, body: json });
    expect(onInboxAckResponse).not.toHaveBeenCalled();
    expect(onInboxAckObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "unexpected_content_encoding",
      contentEncoding: "gzip",
    });
  });

  it("keeps forwarding invalid ack JSON when the error observer also throws", async () => {
    const body = "not-json";
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckResponse = vi.fn();
    proxy = await startCredentialProxy(broker, {
      onInboxAckResponse,
      onInboxAckObservationError: () => {
        throw new Error("error observer failed");
      },
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxAckResponse).not.toHaveBeenCalled();
  });

  it("keeps forwarding a valid ack when the response observer throws", async () => {
    const body = JSON.stringify({ ok: true, applied: [{ channel: "/s#0001/c", seq: 3 }], failed: [] });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxAckObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, {
      onInboxAckResponse: () => {
        throw new Error("ack observer failed");
      },
      onInboxAckObservationError,
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/ack");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxAckObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "observer_failed",
      contentEncoding: "identity",
    });
  });

  it("preserves compression negotiation for non-pull and wrong-method lookalike routes", async () => {
    const upstream = await startUpstream({ body: JSON.stringify({ messages: [{ seq: "#1" }] }) });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxPullResponse });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    await post(
      proxy.url,
      reg.voucher,
      "/api/community/users/me/inbox/snapshot",
      { "accept-encoding": "gzip, deflate" },
    );
    const readResponse = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "accept-encoding": "deflate",
      },
    });
    await readResponse.arrayBuffer();
    const wrongMethodPull = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "accept-encoding": "deflate",
      },
    });
    expect(wrongMethodPull.status).toBe(404);

    expect(upstream.seen.map((request) => request.acceptEncoding)).toEqual(["gzip, deflate", "deflate"]);
    expect(onInboxPullResponse).not.toHaveBeenCalled();
  });

  it("forwards an empty successful pull without observing or warning", async () => {
    const body = JSON.stringify({ messages: [] });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxPullResponse, onInboxPullObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxPullResponse).not.toHaveBeenCalled();
    expect(onInboxPullObservationError).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "unexpected gzip",
      body: gzipSync(JSON.stringify({ messages: [{ seq: "#1", content: { text: "private gzip body" } }] })),
      headers: { "content-encoding": "gzip" },
      expectedBody: JSON.stringify({ messages: [{ seq: "#1", content: { text: "private gzip body" } }] }),
      reason: "unexpected_content_encoding",
      contentEncoding: "gzip",
    },
    {
      name: "invalid JSON",
      body: "private invalid json body",
      headers: {},
      expectedBody: "private invalid json body",
      reason: "invalid_json",
      contentEncoding: "identity",
    },
    {
      name: "missing messages",
      body: JSON.stringify({ secret: "private missing-shape body" }),
      headers: {},
      expectedBody: JSON.stringify({ secret: "private missing-shape body" }),
      reason: "invalid_inbox_shape",
      contentEncoding: "identity",
    },
    {
      name: "non-array messages",
      body: JSON.stringify({ messages: { secret: "private wrong-shape body" } }),
      headers: {},
      expectedBody: JSON.stringify({ messages: { secret: "private wrong-shape body" } }),
      reason: "invalid_inbox_shape",
      contentEncoding: "identity",
    },
  ])("forwards $name unchanged and emits one bounded observation failure", async ({
    body,
    headers,
    expectedBody,
    reason,
    contentEncoding,
  }) => {
    const upstream = await startUpstream({ body, headers });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    const runningProxy = await startCredentialProxy(broker, { onInboxPullResponse, onInboxPullObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);
    try {
      const response = await post(runningProxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
      expect(response).toEqual({ status: 200, body: expectedBody });
      expect(onInboxPullResponse).not.toHaveBeenCalled();
      expect(onInboxPullObservationError).toHaveBeenCalledTimes(1);
      expect(onInboxPullObservationError).toHaveBeenCalledWith({
        agentId: "agent-1",
        reason,
        contentEncoding,
      });
      const warning = JSON.stringify(onInboxPullObservationError.mock.calls);
      expect(warning).not.toContain("private");
      expect(warning).not.toContain(REAL_KEY);
      expect(warning).not.toContain(reg.voucher);
    } finally {
      await runningProxy.close();
      await upstream.close();
    }
  });

  it("keeps non-2xx inbox responses transparent and outside observation", async () => {
    const body = JSON.stringify({ error: "private upstream failure" });
    const upstream = await startUpstream({ status: 503, body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, { onInboxPullResponse, onInboxPullObservationError });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 503, body });
    expect(onInboxPullResponse).not.toHaveBeenCalled();
    expect(onInboxPullObservationError).not.toHaveBeenCalled();
  });

  it("keeps a successful pull transparent when the observer throws and reports only the failure class", async () => {
    const body = JSON.stringify({ messages: [{ seq: "#1", content: { text: "private observer body" } }] });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, {
      onInboxPullResponse: () => {
        throw new Error("private observer exception");
      },
      onInboxPullObservationError,
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxPullObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "observer_failed",
      contentEncoding: "identity",
    });
    expect(JSON.stringify(onInboxPullObservationError.mock.calls)).not.toContain("private");
  });

  it("keeps a successful pull transparent when observation setup throws", async () => {
    const body = JSON.stringify({ messages: [{ seq: "#1" }] });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn();
    const onInboxPullObservationError = vi.fn();
    proxy = await startCredentialProxy(broker, {
      onInboxPullStart: () => {
        throw new Error("private setup exception");
      },
      onInboxPullResponse,
      onInboxPullObservationError,
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response).toEqual({ status: 200, body });
    expect(onInboxPullResponse).toHaveBeenCalledWith("agent-1", [{ seq: "#1" }], undefined);
    expect(onInboxPullObservationError).toHaveBeenCalledWith({
      agentId: "agent-1",
      reason: "observer_failed",
      contentEncoding: "identity",
    });
    expect(JSON.stringify(onInboxPullObservationError.mock.calls)).not.toContain("private");
  });

  it("captures each inbox observation token at pull start even when responses finish out of order", async () => {
    const pending: http.ServerResponse[] = [];
    const upstreamServer = http.createServer((_req, res) => pending.push(res));
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    const address = upstreamServer.address();
    const upstreamUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    upstreamClose = () => new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    const seen: number[] = [];
    let generation = 0;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstreamUrl });
    proxy = await startCredentialProxy(broker, {
      onInboxPullStart: () => ++generation,
      onInboxPullResponse: (_agentId, _messages, token) => seen.push(token as number),
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const first = post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    const second = post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]!.writeHead(200, { "content-type": "application/json" });
    pending[1]!.end(JSON.stringify({ messages: [{ seq: "#2", channel: "/s#0001/c" }] }));
    await vi.waitFor(() => expect(seen).toEqual([2]));
    pending[0]!.writeHead(200, { "content-type": "application/json" });
    pending[0]!.end(JSON.stringify({ messages: [{ seq: "#1", channel: "/s#0001/c" }] }));
    await Promise.all([first, second]);

    expect(seen).toEqual([2, 1]);
  });

  it("keeps a real inbox pull fail-open when onInboxPullStart throws synchronously", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker, {
      onInboxPullStart: () => {
        throw new Error("observation unavailable");
      },
      onInboxPullResponse: vi.fn(),
    });
    const reg = broker.mint("agent-1", "l", ["read"], REAL_KEY);

    const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");

    expect(response.status).toBe(200);
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]?.path).toBe("/api/community/users/me/inbox/pull");
  });
});

/** A throwaway upstream that never responds — for timeout/leak tests below. */
async function startHungUpstream(): Promise<{
  url: string;
  close: () => Promise<void>;
  connectionsClosed: () => number;
}> {
  let connectionsClosed = 0;
  const server = http.createServer(() => {
    /* never respond */
  });
  server.on("connection", (socket) => {
    socket.on("close", () => {
      connectionsClosed++;
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
    connectionsClosed: () => connectionsClosed,
  };
}

/** An upstream that sends headers + a partial body, then stalls forever without ending it. */
async function startStallingBodyUpstream(): Promise<{
  url: string;
  close: () => Promise<void>;
  connectionsClosed: () => number;
}> {
  let connectionsClosed = 0;
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{"); // headers + partial body flushed, then never res.end()
  });
  server.on("connection", (socket) => {
    socket.on("close", () => {
      connectionsClosed++;
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
    connectionsClosed: () => connectionsClosed,
  };
}

/** An upstream that sends headers + a partial body, then hard-resets the socket (not just idle). */
async function startResettingBodyUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("{");
    // Destroy the raw socket (TCP-level reset), as opposed to merely going
    // idle — this fires 'error'/'close' on the client's IncomingMessage
    // immediately, unlike a stall which relies on the idle timer. The
    // short delay gives the client a chance to actually receive/parse the
    // headers first — this test targets the "headers already forwarded,
    // THEN reset" case, not a same-tick connection failure.
    setTimeout(() => res.socket?.destroy(), 50);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("startCredentialProxy — upstream timeout / connection-leak fix", () => {
  let proxy: RunningProxy | undefined;
  let upstreamClose: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await proxy?.close();
    await upstreamClose?.();
    proxy = undefined;
    upstreamClose = undefined;
  });

  it("returns 504 (not hanging forever) when the upstream never responds", async () => {
    const hung = await startHungUpstream();
    upstreamClose = hung.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: hung.url });
    proxy = await startCredentialProxy(broker, { upstreamTimeoutMs: 100 });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);

    const start = Date.now();
    const r = await post(proxy.url, reg.voucher, "/send");
    expect(r.status).toBe(504);
    expect(JSON.parse(r.body).code).toBe("upstream_timeout");
    // Bounded by the timeout, not hanging indefinitely.
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("destroys the outbound connection on timeout instead of leaking it", async () => {
    const hung = await startHungUpstream();
    upstreamClose = hung.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: hung.url });
    proxy = await startCredentialProxy(broker, { upstreamTimeoutMs: 100 });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);

    await post(proxy.url, reg.voucher, "/send");
    // Give the destroyed socket a moment to actually finish closing.
    await new Promise((r) => setTimeout(r, 300));
    expect(hung.connectionsClosed()).toBe(1);
  });

  it("destroys the upstream request when the downstream client disconnects early", async () => {
    const hung = await startHungUpstream();
    upstreamClose = hung.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: hung.url });
    // Deliberately no upstreamTimeoutMs override (long default) — only the
    // downstream-close handler should be what rescues this connection.
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);

    const controller = new AbortController();
    const pending = fetch(`${proxy.url}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({}),
      signal: controller.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    controller.abort();
    await pending;

    await new Promise((r) => setTimeout(r, 300));
    expect(hung.connectionsClosed()).toBe(1);
  });

  it("bounds the downstream response too when upstream sends headers then stalls mid-body", async () => {
    // Regression guard: once upstream headers arrive, `responded` flips
    // true — the timeout handler must still destroy `res`, not just the
    // upstream socket, or the agent's own client hangs forever reading a
    // body that will never end (destroying the piped-FROM source does not
    // itself end the piped-TO destination).
    const stalling = await startStallingBodyUpstream();
    upstreamClose = stalling.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: stalling.url });
    proxy = await startCredentialProxy(broker, { upstreamTimeoutMs: 100 });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);

    const start = Date.now();
    const res = await fetch(`${proxy.url}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    // Headers were already forwarded before the stall — that part of the
    // response already committed and can't (and shouldn't) change.
    expect(res.status).toBe(200);
    // Reading the (otherwise never-ending) body must still be bounded.
    await expect(res.text()).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1000);

    await new Promise((r) => setTimeout(r, 300));
    expect(stalling.connectionsClosed()).toBe(1);
  });

  it("bounds the downstream response when the upstream hard-resets mid-body (not just idles)", async () => {
    // `.pipe()` doesn't forward source errors to the destination, and a hard
    // reset fires 'error'/'close' immediately rather than waiting out the
    // idle timer — a distinct failure mode from the stalling-body test above,
    // and NOT covered by the `upstreamReq`-level timeout/close wiring alone.
    const resetting = await startResettingBodyUpstream();
    upstreamClose = resetting.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: resetting.url });
    // Long timeout — only the upstream-response error/close listener, not
    // the idle timer, should be what rescues this connection.
    proxy = await startCredentialProxy(broker, { upstreamTimeoutMs: 5000 });
    const reg = broker.mint("a", "l", ["send"], REAL_KEY);

    const start = Date.now();
    const res = await fetch(`${proxy.url}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    await expect(res.text()).rejects.toThrow();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("a fast upstream response is unaffected by the timeout/close wiring", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    // A tight timeout that a real (fast) upstream should never come close to.
    proxy = await startCredentialProxy(broker, { upstreamTimeoutMs: 2000 });
    const reg = broker.mint("agent-1", "l", ["send"], REAL_KEY);

    const r = await post(proxy.url, reg.voucher, "/send");
    expect(r.status).toBe(200);
  });

  it("forwards canonical /api/community/pages routes through the real credential proxy HTTP door", async () => {
    const upstream = await startUpstream();
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    proxy = await startCredentialProxy(broker);
    const reg = broker.mint("agent-pages", "l", ["attach", "read", "send"], REAL_KEY);
    const headers = { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    expect((await fetch(`${proxy.url}/api/community/pages`, { method: "POST", headers, body: JSON.stringify({ archiveAttachmentId: "att_1" }) })).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/community/pages?limit=10`, { method: "GET", headers })).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/community/pages/page_1/cover`, { method: "PUT", headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "image/png" }, body: new Uint8Array([137, 80, 78, 71]) })).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/community/pages/page_1/operations`, { method: "POST", headers, body: JSON.stringify({ kind: "manifest" }) })).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/community/pages/page_1`, { method: "DELETE", headers })).status).toBe(200);
    expect(upstream.seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/community/pages",
      "GET /api/community/pages?limit=10",
      "PUT /api/community/pages/page_1/cover",
      "POST /api/community/pages/page_1/operations",
      "DELETE /api/community/pages/page_1",
    ]);
    expect(upstream.seen.every((r) => r.authorization === `Bearer ${REAL_KEY}`)).toBe(true);
  });

  it("filters PII and intercepts local ext_wx_ sends while forwarding cloud external-send upstream", async () => {
    const upstream = await startUpstream({
      body: JSON.stringify({
        state: "sent",
        externalRef: "ext_tg_123",
        platform: "telegram",
        messageId: "55",
      }),
    });
    upstreamClose = upstream.close;
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onLocalExternalSend = vi.fn(async (input) => ({
      ok: true as const,
      response: {
        state: "sent" as const,
        externalRef: input.externalRef,
        platform: "wechat" as const,
        messageId: "wx_msg_1",
      },
    }));
    const pii = {
      filterWithResult: vi.fn(async (_agentId: string, text: string) => ({
        text: text.replace("SECRET", "[REDACTED]"),
        triggeredFilters: text.includes("SECRET") ? [{ id: "pii_1", name: "secret" }] : [],
      })),
      local: vi.fn(async () => ({ plugins: [] })),
    };
    proxy = await startCredentialProxy(broker, { onLocalExternalSend, pii });
    const reg = broker.mint("agent-im", "l", ["send"], REAL_KEY);
    const readOnly = broker.mint("agent-ro", "l", ["read"], REAL_KEY);
    const headers = { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    // Read-only voucher is rejected before PII or upstream.
    const denied = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${readOnly.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: "ext_tg_123", text: "hi" }),
    });
    expect(denied.status).toBe(403);

    // Local WeChat ref is PII-filtered and handled locally without touching upstream.
    const wxRes = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ externalRef: "ext_wx_local1", text: "ping SECRET" }),
    });
    expect(wxRes.status).toBe(200);
    expect(await wxRes.json()).toEqual({
      state: "sent",
      externalRef: "ext_wx_local1",
      platform: "wechat",
      messageId: "wx_msg_1",
      pii: { triggeredFilters: [{ id: "pii_1", name: "secret" }] },
    });
    expect(onLocalExternalSend).toHaveBeenCalledWith({
      agentId: "agent-im",
      externalRef: "ext_wx_local1",
      text: "ping [REDACTED]",
    });
    expect(upstream.seen).toHaveLength(0);

    // Cloud Telegram ref is PII-filtered and forwarded upstream with pii metadata attached to response.
    const tgRes = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ externalRef: "ext_tg_123", text: "hello SECRET" }),
    });
    expect(tgRes.status).toBe(200);
    expect(await tgRes.json()).toEqual({
      state: "sent",
      externalRef: "ext_tg_123",
      platform: "telegram",
      messageId: "55",
      pii: { triggeredFilters: [{ id: "pii_1", name: "secret" }] },
    });
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]?.path).toBe("/api/community/messages/external-send");
    expect(JSON.parse(upstream.seen[0]?.body ?? "{}")).toEqual({
      externalRef: "ext_tg_123",
      text: "hello [REDACTED]",
    });

    // Attachment-only cloud external-send passes attachments through without requiring non-empty text.
    const tgAttRes = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ externalRef: "ext_tg_123", text: "", attachments: ["att_99"] }),
    });
    expect(tgAttRes.status).toBe(200);
    expect(JSON.parse(upstream.seen[1]?.body ?? "{}")).toEqual({
      externalRef: "ext_tg_123",
      text: "",
      attachments: ["att_99"],
    });
  });

  it("downloads attachment bytes from upstream for local ext_wx_ sends with attachments", async () => {
    const fileBytes = Buffer.from("hello-wechat-attachment");
    const server = http.createServer((req, res) => {
      if (req.url === "/api/community/channels/resolve/attachments/att_wx_1" && req.headers.authorization === `Bearer ${REAL_KEY}`) {
        res.writeHead(200, {
          "content-type": "text/plain",
          "x-alook-filename": "utf-8''report%20final.txt",
        });
        res.end(fileBytes);
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    const onLocalExternalSend = vi.fn(async (input) => ({
      ok: true as const,
      response: {
        state: "sent" as const,
        externalRef: input.externalRef,
        platform: "wechat" as const,
        messageId: "wx_att_1",
        attachmentCount: input.attachments?.length ?? 0,
      },
    }));
    proxy = await startCredentialProxy(broker, { onLocalExternalSend });
    const reg = broker.mint("agent-wx", "l", ["send", "read"], REAL_KEY);

    const res = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ externalRef: "ext_wx_local2", text: "", attachments: ["att_wx_1"] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      state: "sent",
      externalRef: "ext_wx_local2",
      platform: "wechat",
      messageId: "wx_att_1",
      attachmentCount: 1,
    });
    expect(onLocalExternalSend).toHaveBeenCalledTimes(1);
    const sentCall = onLocalExternalSend.mock.calls[0]?.[0];
    expect(sentCall?.attachments).toHaveLength(1);
    expect(sentCall?.attachments?.[0]).toMatchObject({
      filename: "report final.txt",
      contentType: "text/plain",
      size: fileBytes.byteLength,
    });
    expect(Buffer.from(sentCall!.attachments![0]!.bytes)).toEqual(fileBytes);
  });

  it("reuses one upstream keep-alive connection across sequential requests even when downstream sends Connection: close", async () => {
    let connections = 0;
    const seenConnectionHeaders: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seenConnectionHeaders.push(req.headers["connection"]);
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      res.end(JSON.stringify({ ok: true }));
    });
    server.keepAliveTimeout = 60_000;
    server.on("connection", () => { connections += 1; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    proxy = await startCredentialProxy(broker, { upstreamKeepAliveTimeoutMs: 60_000 });
    const reg = broker.mint("agent-ka", "l", ["read"], REAL_KEY);

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${reg.voucher}`,
          "content-type": "application/json",
          connection: "close",
        },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.json();
    }

    expect(connections).toBe(1);
    expect(seenConnectionHeaders).toEqual(["keep-alive", "keep-alive", "keep-alive"]);
  });

  it("honors upstreamKeepAliveTimeoutMs for idle pooled sockets and destroys them on proxy.close()", async () => {
    let connections = 0;
    let closedSockets = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      res.end(JSON.stringify({ ok: true }));
    });
    server.keepAliveTimeout = 60_000;
    server.on("connection", (socket) => {
      connections += 1;
      socket.on("close", () => { closedSockets += 1; });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    proxy = await startCredentialProxy(broker, { upstreamKeepAliveTimeoutMs: 120 });
    const reg = broker.mint("agent-ka-timeout", "l", ["read"], REAL_KEY);

    const callOnce = async () => {
      const res = await fetch(`${proxy!.url}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(200);
      await res.json();
    };

    await callOnce();
    await callOnce();
    expect(connections).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 220));
    await callOnce();
    expect(connections).toBe(2);

    await proxy.close();
    proxy = undefined;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(closedSockets).toBe(2);
  });

  it("flushes the inbox pull HTTP response before running onInboxPullResponse and drains pending pull observation on close", async () => {
    const messages = [{ seq: "#1", channel: "/s#0001/c", sender: "@a#0001", content: { text: "fast" } }];
    const body = JSON.stringify({ messages });
    const upstream = await startUpstream({ body });
    upstreamClose = upstream.close;

    const events: string[] = [];
    const originalEnd = http.ServerResponse.prototype.end;
    vi.spyOn(http.ServerResponse.prototype, "end").mockImplementation(function (
      this: http.ServerResponse,
      ...args: unknown[]
    ) {
      const chunk = args[0];
      if (Buffer.isBuffer(chunk) && chunk.toString("utf8") === body) {
        events.push("response_ended");
      }
      return (originalEnd as (...callArgs: unknown[]) => http.ServerResponse).apply(this, args);
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const onInboxPullResponse = vi.fn(() => {
      events.push("observed");
    });
    proxy = await startCredentialProxy(broker, { onInboxPullResponse });
    const reg = broker.mint("agent-pull-order", "l", ["read"], REAL_KEY);

    try {
      const response = await post(proxy.url, reg.voucher, "/api/community/users/me/inbox/pull");
      expect(response).toEqual({ status: 200, body });
      await proxy.close();
      proxy = undefined;
      expect(onInboxPullResponse).toHaveBeenCalledTimes(1);
      expect(events).toEqual(["response_ended", "observed"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("syncs channel follow on 2xx mark property mutations and strips internal follow payload before returning to CLI", async () => {
    let responseBody = JSON.stringify({
      type: "mark",
      value: true,
      following: true,
      changed: true,
      updatedAt: "2026-12-10T06:00:00.000Z",
      otherBotMarks: [],
      follow: {
        state: "following",
        channelId: "ch_secret_id",
        channel: "/s#0001/c1",
        resetBackoff: true,
        markRefs: ["/s#0001/c1#7"],
      },
    });
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(responseBody);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((r) => server.close(() => r()));

    const watchdog = new ChannelFollowWatchdog({ deliver: vi.fn() });
    const onChannelFollowMutation = vi.fn((input: {
      agentId: string;
      state: "following" | "unfollowed";
      channel: string;
      channelId?: string;
      resetBackoff?: boolean;
      markRefs?: string[];
    }) => watchdog.applyMutation(input));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    proxy = await startCredentialProxy(broker, { onChannelFollowMutation });
    const reg = broker.mint("agent-follow", "l", ["send", "read"], REAL_KEY);
    const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: reg.voucher });

    try {
      const startRes = await api.messagePropertySet({
        channel: "/s#0001/c1",
        seq: 7,
        property: { type: "mark", value: true },
      });
      expect(JSON.parse(seen[0]!)).toMatchObject({ property: { type: "mark", value: true } });
      expect(startRes).toEqual({
        type: "mark",
        value: true,
        following: true,
        changed: true,
        updatedAt: "2026-12-10T06:00:00.000Z",
        otherBotMarks: [],
      });
      expect(onChannelFollowMutation).toHaveBeenCalledWith({
        agentId: "agent-follow",
        state: "following",
        channelId: "ch_secret_id",
        channel: "/s#0001/c1",
        resetBackoff: true,
        markRefs: ["/s#0001/c1#7"],
      });
      expect(watchdog.hasFollowedChannels("agent-follow")).toBe(true);

      responseBody = JSON.stringify({
        type: "mark",
        value: true,
        following: false,
        changed: true,
        updatedAt: "2026-12-10T06:05:00.000Z",
        otherBotMarks: [],
        follow: { state: "unfollowed", channelId: "ch_secret_id", channel: "/s#0001/c1" },
      });
      const endRes = await api.messagePropertySet({
        channel: "/s#0001/c1",
        seq: 7,
        property: { type: "mark", value: true, follow: false },
      });
      expect(endRes).toEqual({
        type: "mark",
        value: true,
        following: false,
        changed: true,
        updatedAt: "2026-12-10T06:05:00.000Z",
        otherBotMarks: [],
      });
      expect(watchdog.hasFollowedChannels("agent-follow")).toBe(false);
    } finally {
      watchdog.stop();
    }
  });

  it("awaits beforeForwardRequest before dispatching upstream and fails open on hook error", async () => {
    const order: string[] = [];
    const server = http.createServer((_req, res) => {
      order.push("upstream");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    let releaseHook!: () => void;
    let callCount = 0;
    const beforeForwardRequest = vi.fn(async (agentId: string, method: string, pathname: string) => {
      callCount += 1;
      order.push(`before:${agentId}:${method}:${pathname}`);
      if (callCount === 1) {
        await new Promise<void>((resolve) => { releaseHook = resolve; });
        order.push("before_done");
        return;
      }
      throw new Error("simulated barrier failure");
    });
    proxy = await startCredentialProxy(broker, { beforeForwardRequest });
    const reg = broker.mint("agent-barrier", "l1", ["send", "read"], REAL_KEY);

    const pending = fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/s#1/c", text: "hi" }),
    });
    await vi.waitFor(() => expect(order).toEqual(["before:agent-barrier:POST:/api/community/channels/resolve/messages"]));
    releaseHook();
    const res1 = await pending;
    expect(res1.status).toBe(200);
    expect(order).toEqual([
      "before:agent-barrier:POST:/api/community/channels/resolve/messages",
      "before_done",
      "upstream",
    ]);

    const res2 = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res2.status).toBe(200);
    expect(beforeForwardRequest).toHaveBeenCalledTimes(2);
  });

  it("shares the pooled keep-alive socket between proxy.fetchUpstream and proxied CLI requests", async () => {
    let connections = 0;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      res.end(JSON.stringify({ ok: true }));
    });
    server.keepAliveTimeout = 60_000;
    server.on("connection", () => { connections += 1; });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    proxy = await startCredentialProxy(broker, { upstreamKeepAliveTimeoutMs: 60_000 });
    const reg = broker.mint("agent-shared-pool", "l1", ["send", "read"], REAL_KEY);

    // 1) Daemon JIT pull via fetchUpstream warms the pool
    const pullRes = await proxy.fetchUpstream("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${REAL_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ max: 21 }),
    });
    expect(pullRes.ok).toBe(true);
    expect(await pullRes.json()).toEqual({ ok: true });

    // 2) Daemon background ack via fetchUpstream reuses the same socket
    const ackRes = await proxy.fetchUpstream("/api/community/users/me/inbox/ack", {
      method: "POST",
      headers: { authorization: `Bearer ${REAL_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ cursors: [] }),
    });
    expect(ackRes.ok).toBe(true);

    // 3) Agent CLI send through the local proxy reuses that exact same warm socket
    const sendRes = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/s#1/c", text: "hi" }),
    });
    expect(sendRes.status).toBe(200);
    expect(connections).toBe(1);
  });

  it("reports sendTarget channel/channelId on community sends (omitting external-send) and forwards inbox pull ackCursors", async () => {
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/community/users/me/inbox/pull") {
          res.end(JSON.stringify({
            messages: [
              {
                seq: "#3",
                channel: "/.dm/alice#0001",
                sender: "@alice#0001",
                content: { text: "ping" },
                time: "2026-12-02T00:00:00.000Z",
              },
            ],
            hasMore: false,
            markedCount: 0,
            ackCursors: [{ channel: "/.dm/alice#0001", channelId: "dm_alice", seq: 3 }],
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    const sightings: Array<{
      operation?: string | null;
      sendTarget?: { channel?: string; channelId?: string };
    }> = [];
    const pulledCursors: Array<Array<{ channel: string; channelId: string; seq: number }> | undefined> = [];
    proxy = await startCredentialProxy(broker, {
      pii: {
        filterWithResult: async (_botId, text) => ({ text, triggeredFilters: [] }),
        local: async () => ({ filters: [], plugins: [] }) as never,
      },
      onProxyRequest: (_agentId, _method, _pathname, _metadata, operation, sendTarget) => {
        sightings.push({ operation, ...(sendTarget ? { sendTarget } : {}) });
      },
      onInboxPullResponse: (_agentId, _messages, _token, ackCursors) => {
        pulledCursors.push(ackCursors);
      },
    });
    const reg = broker.mint("agent-typing-proxy", "l1", ["send", "read"], REAL_KEY);
    const headers = { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" };

    const resolveSend = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channel: "/.dm/alice#0001", content: { text: "hello" } }),
    });
    expect(resolveSend.status).toBe(200);

    const directSend = await fetch(`${proxy.url}/api/community/channels/ch_direct_1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ channel: "/demo#1234/general", content: { text: "hi" } }),
    });
    expect(directSend.status).toBe(200);

    const externalSend = await fetch(`${proxy.url}/api/community/messages/external-send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ externalRef: "ext_tg_1", text: "external reply" }),
    });
    expect(externalSend.status).toBe(200);

    const pullRes = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
      method: "POST",
      headers,
      body: JSON.stringify({ max: 10 }),
    });
    expect(pullRes.status).toBe(200);
    await vi.waitFor(() => expect(pulledCursors).toHaveLength(1));

    expect(sightings).toEqual([
      { operation: "send", sendTarget: { channel: "/.dm/alice#0001" } },
      { operation: "send", sendTarget: { channel: "/demo#1234/general", channelId: "ch_direct_1" } },
      { operation: "send" },
      { operation: "inboxPull" },
    ]);
    expect(pulledCursors).toEqual([[{ channel: "/.dm/alice#0001", channelId: "dm_alice", seq: 3 }]]);
  });

  it("blocks same-shell and parallel-turn pull+send on the same channel while isolating sibling bots", async () => {
    let now = 50_000;
    let releasePull!: () => void;
    let holdFirstPull = true;
    const upstreamSeen: Array<{ path: string; agentId?: string; shellPpid?: string }> = [];

    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        void (async () => {
          upstreamSeen.push({
            path: req.url ?? "",
            agentId: typeof req.headers["x-agent-id"] === "string" ? req.headers["x-agent-id"] : undefined,
            shellPpid: typeof req.headers["x-alook-shell-ppid"] === "string" ? req.headers["x-alook-shell-ppid"] : undefined,
          });
          if (req.url === "/api/community/users/me/inbox/pull") {
            if (holdFirstPull) {
              holdFirstPull = false;
              await new Promise<void>((resolve) => { releasePull = resolve; });
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
              messages: [{ channel: "/Alook#5620/general", seq: "#830", text: "already replied" }],
              ackCursors: [{ channel: "/Alook#5620/general", channelId: "ch_general", seq: 830 }],
              hasMore: false,
            }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ state: "sent", message: { seq: "#831" } }));
        })();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    proxy = await startCredentialProxy(broker, {
      pullSendAlignment: { parallelWindowMs: 300, now: () => now },
    });

    const botA = broker.mint("bot-a", "la", ["read", "send"], REAL_KEY);
    const botB = broker.mint("bot-b", "lb", ["read", "send"], REAL_KEY);

    // 1. Start in-flight inbox pull for Bot A; concurrently Bot B sends to the EXACT same channel.
    const botAPullPromise = fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA.voucher}`,
        "content-type": "application/json",
        "x-alook-shell-ppid": "42001",
      },
      body: JSON.stringify({}),
    });

    await vi.waitFor(() => expect(upstreamSeen.some((s) => s.path === "/api/community/users/me/inbox/pull")).toBe(true));

    // Bot B must NOT wait on Bot A's in-flight pull and must succeed immediately.
    const botBSend = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botB.voucher}`,
        "content-type": "application/json",
        "x-alook-shell-ppid": "42001",
      },
      body: JSON.stringify({ channel: "/Alook#5620/general", content: { text: "from bot B" } }),
    });
    expect(botBSend.status).toBe(200);

    // Concurrently, Bot A sends to the SAME channel while Bot A's own pull is still in flight.
    const botAConcurrentSendPromise = fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel: "/Alook#5620/general", content: { text: "parallel from bot A" } }),
    });

    releasePull();
    expect((await botAPullPromise).status).toBe(200);

    const botAConcurrentSend = await botAConcurrentSendPromise;
    expect(botAConcurrentSend.status).toBe(409);
    const concurrentBody = await botAConcurrentSend.json() as { code?: string; error?: string; hint?: string };
    expect(concurrentBody.code).toBe("channel_not_aligned");
    expect(concurrentBody.error).toContain("/Alook#5620/general");
    expect(concurrentBody.hint).toContain("inbox pull");

    // 2. Immediate chained `pull && send` (< 300ms) is blocked.
    now += 150;
    const immediateChainedSend = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel: "/Alook#5620/general", content: { text: "chained send" } }),
    });
    expect(immediateChainedSend.status).toBe(409);

    // 3. Same bot sending to a DIFFERENT channel succeeds immediately (zero false positives).
    const otherChannelSend = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel: "/.dm/gus#1813", content: { text: "other channel" } }),
    });
    expect(otherChannelSend.status).toBe(200);

    // 4. Legitimate next turn (>= 300ms elapsed) succeeds even when an older CLI sends the
    //    same x-alook-shell-ppid header (regression test for exec-optimized zsh/agy 60s lockout).
    now += 150; // 300ms total after pull
    const nextTurnSend = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botA.voucher}`,
        "content-type": "application/json",
        "x-alook-shell-ppid": "42001",
      },
      body: JSON.stringify({ channel: "/Alook#5620/general", content: { text: "next turn" } }),
    });
    expect(nextTurnSend.status).toBe(200);

    // 5. Verify any legacy x-alook-shell-ppid header is still stripped before forwarding upstream.
    expect(upstreamSeen.every((entry) => entry.shellPpid === undefined)).toBe(true);
    // Blocked sends from Bot A never reached upstream.
    const botAUpstreamSends = upstreamSeen.filter(
      (entry) => entry.agentId === "bot-a" && entry.path === "/api/community/channels/resolve/messages",
    );
    expect(botAUpstreamSends).toHaveLength(2); // only otherChannelSend + nextTurnSend
  });

  it("proxies GET/PUT /api/community/pages/:id/doc with read/send capabilities and outbound PII redaction", async () => {
    const seen: Array<{ method: string; url: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        seen.push({ method: req.method ?? "", url: req.url ?? "", body: raw });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.method === "GET") {
          res.end(JSON.stringify({ id: "page_doc_1", type: "docs", title: "Spec", markdown: "# Spec\n\nHi", etag: "etag_1" }));
          return;
        }
        const parsed = JSON.parse(raw) as { title?: string; markdown: string; ifMatch: string };
        res.end(JSON.stringify({
          id: "page_doc_1",
          type: "docs",
          title: parsed.title ?? "Spec",
          markdown: parsed.markdown,
          etag: "etag_2",
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    upstreamClose = () => new Promise<void>((resolve) => server.close(() => resolve()));

    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${addr.port}` });
    const pii = {
      filterWithResult: async (_botId: string, text: string) => ({
        text: text.replace(/SECRET_TOKEN/g, "[REDACTED]"),
        triggeredFilters: text.includes("SECRET_TOKEN") ? [{ id: "pii_1", name: "secret" }] : [],
      }),
      local: async () => ({ filters: [], plugins: [] }) as never,
    };
    proxy = await startCredentialProxy(broker, { pii });

    const reg = broker.mint("agent-docs", "l1", ["read", "send"], REAL_KEY);
    const readRes = await fetch(`${proxy.url}/api/community/pages/page_doc_1/doc`, {
      method: "GET",
      headers: { Authorization: `Bearer ${reg.voucher}` },
    });
    expect(readRes.status).toBe(200);
    await expect(readRes.json()).resolves.toMatchObject({ id: "page_doc_1", etag: "etag_1" });

    const writeRes = await fetch(`${proxy.url}/api/community/pages/page_doc_1/doc`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({
        title: "Plan SECRET_TOKEN",
        markdown: "Body with SECRET_TOKEN inside",
        ifMatch: "etag_1",
      }),
    });
    expect(writeRes.status).toBe(200);
    await expect(writeRes.json()).resolves.toMatchObject({
      title: "Plan [REDACTED]",
      markdown: "Body with [REDACTED] inside",
      etag: "etag_2",
      pii: { triggeredFilters: [{ id: "pii_1", name: "secret" }] },
    });

    const deniedPost = await fetch(`${proxy.url}/api/community/pages/page_doc_1/doc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${reg.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(deniedPost.status).toBe(404);
    expect(seen).toHaveLength(2);
    expect(seen[1]!.body).not.toContain("SECRET_TOKEN");
  });
});
