import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MachineTelemetryMessageSchema } from "@alook/shared";
import {
  DAEMON_INBOX_PULL_EVENT,
  DAEMON_MESSAGE_SEND_EVENT,
  parseAnalyticsEvent,
} from "@alook/shared/analytics";
import type { DaemonGateway } from "../auth/daemon-gateway.js";
import { LocalClonesError } from "../clones/beacons.js";
import type { LocalCloneRuntime } from "../clones/runtime.js";
import {
  CredentialBroker,
  startCredentialProxy,
  type CredentialProxyOptions,
} from "../credentials/credential-proxy.js";
import type { BotWriteFence } from "../daemon/daemon-bot-sync.js";
import { PiiError } from "../pii/evaluator.js";
import type { PiiProxy } from "../pii/proxy.js";
import { OpTelemetryBuffer, type DaemonOpEvent } from "./op-telemetry-buffer.js";

const PULL_PATH = "/api/community/users/me/inbox/pull";
const SEND_PATH = "/api/community/channels/resolve/messages";
const FORWARD_PATH = "/api/community/messages/forward";
const EXTERNAL_SEND_PATH = "/api/community/messages/external-send";
const LOCAL_CLONES_MSG_PATH = "/__alook/local/clones/messages";

const cleanupDirs: string[] = [];
const closeCallbacks: Array<() => Promise<void>> = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-proxy-tel-"));
  cleanupDirs.push(dir);
  return dir;
}

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const close = () => new Promise<void>((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
  closeCallbacks.push(close);
  return { url: `http://127.0.0.1:${port}`, close };
}

function assertAllStrict0Pii(events: readonly DaemonOpEvent[]): void {
  expect(events.length).toBeGreaterThan(0);
  for (const ev of events) {
    const parsed = parseAnalyticsEvent(ev, { clientType: "daemon", platform: "macos" });
    expect(parsed, `failed parseAnalyticsEvent: ${JSON.stringify(ev)}`).not.toBeNull();
    const frame = MachineTelemetryMessageSchema.safeParse({
      type: "machine_telemetry",
      analyticsEvents: [ev],
    });
    expect(frame.success, `failed MachineTelemetryMessageSchema: ${JSON.stringify(ev)}`).toBe(true);
    expect(typeof ev.durationMs).toBe("number");
    expect(ev.durationMs!).toBeGreaterThanOrEqual(0);
  }
}

function makeStubClones(sendImpl?: () => unknown): LocalCloneRuntime {
  return {
    pullInbox: vi.fn(() => ({ messages: [], hasMore: false, markedCount: 0, ackApplied: [], ackFailed: [] })),
    sendMessage: vi.fn(sendImpl ?? (() => ({ seq: 1, msg_ref: "/.local/clones#1", state: "sent" }))),
    readHistory: vi.fn(() => ({ messages: [], hasMore: false })),
    hasLocalBeacon: vi.fn(() => false),
    listActiveOwnerDmChannelIds: vi.fn(() => []),
  } as unknown as LocalCloneRuntime;
}

async function setupProxy(args: {
  upstreamUrl: string;
  options?: CredentialProxyOptions;
}) {
  const voucherDir = makeTmpDir();
  const broker = new CredentialBroker({ upstreamBaseUrl: args.upstreamUrl, voucherDir });
  const main = broker.mint("bot_1", "launch_1", ["read", "send", "attach", "server"], "rk_secret");
  const readOnly = broker.mint("bot_1", "launch_ro", ["read"], "rk_secret");
  const boundClone = broker.mintClone("bot_1", "Bot_1234_1001", "rk_secret", ["read", "send"], {
    channelId: "ch_dm_1",
    ref: "/.dm/owner#1111/#10",
  });
  const unboundClone = broker.mintClone("bot_1", "Bot_1234_1002", "rk_secret", ["read", "send"]);
  const proxy = await startCredentialProxy(broker, args.options);
  closeCallbacks.push(() => proxy.close());
  return { proxy, broker, main, readOnly, boundClone, unboundClone };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (closeCallbacks.length > 0) {
    await closeCallbacks.pop()!().catch(() => {});
  }
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("proxy e2e latency telemetry (daemon.inbox_pull & daemon.message_send)", () => {
  it("tracks daemon.inbox_pull across cloud/local, verify fail 502, timeouts, HTTP errors, and abort", async () => {
    let mode: "ok" | "bad_json" | "hang" | "http_504" | "http_500" | "http_429" | "http_401" | "http_400" = "ok";
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      if (mode === "hang") return;
      if (mode === "bad_json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("not-json");
        return;
      }
      const statusMap = { http_504: 504, http_500: 500, http_429: 429, http_401: 401, http_400: 400 } as const;
      if (mode in statusMap) {
        res.writeHead(statusMap[mode as keyof typeof statusMap], { "content-type": "application/json" });
        res.end(JSON.stringify({ error: mode }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ messages: [], hasMore: false }));
    });

    const events: DaemonOpEvent[] = [];
    const ownerIngress = {
      isPinned: () => true,
      gateHttpIngress: () => ({ ok: true as const, policy: "owner_signed_messages_inbox" as const }),
      verifyInboxMessages: (msgs: unknown[]) => msgs,
      recordInboxAckedCursors: () => {},
      recordDeliveredOwnerCursors: () => {},
    } as unknown as DaemonGateway;

    const { proxy, main, boundClone, unboundClone } = await setupProxy({
      upstreamUrl: upstream.url,
      options: {
        upstreamTimeoutMs: 60,
        localServices: { clones: makeStubClones(), ownerIngress },
        onOpTelemetry: (ev) => events.push(ev),
      },
    });

    const pull = (voucher: string | null, body: Record<string, unknown> = {}) =>
      fetch(`${proxy.url}${PULL_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(voucher ? { authorization: `Bearer ${voucher}` } : {}),
        },
        body: JSON.stringify(body),
      });

    // Unauthenticated 401 (missing_voucher & invalid_proxy_token) emit 0 telemetry events (P1-1)
    expect((await pull(null)).status).toBe(401);
    expect((await pull("vch_bogus_invalid")).status).toBe(401);
    expect(events).toHaveLength(0);

    // 1. Main cloud ok, bound clone cloud ok, unbound clone local ok
    expect((await pull(main.voucher)).status).toBe(200);
    expect((await pull(boundClone.voucher)).status).toBe(200);
    expect((await pull(unboundClone.voucher)).status).toBe(200);
    // 2. Main local ack ref ok & invalid local ref error
    expect((await pull(main.voucher, { ack: "/.local/clones" })).status).toBe(200);
    expect((await pull(main.voucher, { ack: "/.local/unknown" })).status).toBe(400);
    // 3. Owner auth verify fail 502
    mode = "bad_json";
    expect((await pull(main.voucher)).status).toBe(502);
    // 4. Upstream timeout 504 (proxy timeout)
    mode = "hang";
    expect((await pull(main.voucher)).status).toBe(504);
    // 5. Upstream status passthroughs: 504, 500, 429, 401, 400
    for (const m of ["http_504", "http_500", "http_429", "http_401", "http_400"] as const) {
      mode = m;
      await pull(main.voucher);
    }
    // 6. Client abort mid-flight -> cancelled / client_aborted
    mode = "hang";
    const ac = new AbortController();
    const aborted = fetch(`${proxy.url}${PULL_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main.voucher}` },
      body: "{}",
      signal: ac.signal,
    }).catch(() => null);
    setTimeout(() => ac.abort(), 15);
    await aborted;
    await vi.waitFor(() => expect(events.some((e) => e.outcome === "cancelled")).toBe(true));

    assertAllStrict0Pii(events);
    expect(events.map(({ name, surface, target, outcome, errorCode }) => ({
      name, surface, target, outcome, errorCode,
    }))).toEqual([
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "ok", errorCode: undefined },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "clone", target: "cloud", outcome: "ok", errorCode: undefined },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "clone", target: "local", outcome: "ok", errorCode: undefined },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "local", outcome: "ok", errorCode: undefined },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "local", outcome: "error", errorCode: "http_4xx" },
      {
        name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud",
        outcome: "error", errorCode: "owner_auth_verify_failed",
      },
      {
        name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud",
        outcome: "timeout", errorCode: "upstream_timeout",
      },
      {
        name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud",
        outcome: "timeout", errorCode: "upstream_timeout",
      },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "error", errorCode: "http_5xx" },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "error", errorCode: "rate_limited" },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "error", errorCode: "auth_failed" },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "error", errorCode: "http_4xx" },
      {
        name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud",
        outcome: "cancelled", errorCode: "client_aborted",
      },
    ]);
  });

  it("tracks daemon.message_send across targets, PII, alignment, clone scope, and upstream errors", async () => {
    let upstreamMode: "ok" | "blocked_200" | "http_429" | "http_500" = "ok";
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      if (req.url === PULL_PATH) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          messages: [{ id: "m1", channel: "/Alook#1234/general", seq: "1", text: "hi" }],
          hasMore: false,
        }));
        return;
      }
      if (req.url === "/api/community/bots") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ bots: [] }));
        return;
      }
      if (req.url?.startsWith("/api/community/pages/page_timeout/doc")) {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "page fetch timed out" }));
        return;
      }
      if (upstreamMode === "blocked_200") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "blocked", reason: "unaligned", unreadCount: 1, latestSeq: 5 }));
        return;
      }
      const status = upstreamMode === "http_429" ? 429 : upstreamMode === "http_500" ? 500 : 200;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(status < 400 ? { state: "sent", id: "m2" } : { error: "upstream fail" }));
    });

    let piiBehavior:
      | "pass" | "block" | "timeout" | "scan_timeout" | "fail" | "unavailable" | "archive_unscannable" = "pass";
    const pii: PiiProxy = {
      hasEnabledFilters: () => true,
      filterWithResult: vi.fn(async (_botId: string, text: string) => {
        if (piiBehavior === "block") return { text, triggeredFilters: [{ id: "f1", name: "secret" }] };
        if (piiBehavior === "timeout") throw new PiiError("PII_PLUGIN_TIMEOUT", "f1");
        if (piiBehavior === "scan_timeout") throw new PiiError("PII_SCAN_TIMEOUT", "f1");
        if (piiBehavior === "fail") throw new PiiError("PII_PLUGIN_FAILED", "f1");
        if (piiBehavior === "unavailable") throw new PiiError("PII_UNAVAILABLE");
        if (piiBehavior === "archive_unscannable") throw new PiiError("PII_ARCHIVE_UNSCANNABLE");
        return { text, triggeredFilters: [] };
      }),
      filterBatchWithResult: vi.fn(async (_botId: string, texts: readonly string[]) => ({
        texts: [...texts],
        triggeredFilters: [],
      })),
      local: vi.fn(async () => ({ revision: 0, plugins: [] })),
    };

    let fenceStatus: "ok" | "stopped" = "ok";
    const botWriteFence: BotWriteFence = {
      capture: () => ({ agentId: "bot_1", generation: 1 }) as never,
      check: () => fenceStatus,
    } as unknown as BotWriteFence;

    const events: DaemonOpEvent[] = [];
    const buf = new OpTelemetryBuffer();
    const { proxy, main, readOnly, boundClone } = await setupProxy({
      upstreamUrl: upstream.url,
      options: {
        pii,
        localServices: { clones: makeStubClones(), botWriteFence },
        onLocalExternalSend: async ({ externalRef }) => ({
          ok: true,
          response: { state: "sent", externalRef, platform: "wechat", messageId: "wx_1" },
        }),
        onOpTelemetry: (ev) => {
          events.push(ev);
          buf.record(ev);
        },
      },
    });

    const post = (urlPath: string, voucher: string, body: Record<string, unknown>) =>
      fetch(`${proxy.url}${urlPath}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${voucher}` },
        body: JSON.stringify(body),
      });

    // Non-tracked routes emit 0 events
    expect((await fetch(`${proxy.url}/api/community/bots`, {
      headers: { authorization: `Bearer ${main.voucher}` },
    })).status).toBe(200);
    expect((await fetch(`${proxy.url}${LOCAL_CLONES_MSG_PATH}?ref=${encodeURIComponent("/.local/clones")}`, {
      headers: { authorization: `Bearer ${main.voucher}` },
    })).status).toBe(200);
    expect(events).toHaveLength(0);

    // 1. Community ok
    expect((await post(SEND_PATH, main.voucher, { channel: "/Alook#1234/general", content: { text: "ok" } })).status)
      .toBe(200);
    // 2. PII blocked / plugin_timeout / scan_timeout (P2-6) / plugin_failed / unavailable / archive_unscannable
    for (const b of ["block", "timeout", "scan_timeout", "fail", "unavailable", "archive_unscannable"] as const) {
      piiBehavior = b;
      expect((await post(SEND_PATH, main.voucher, { channel: "/Alook#1234/general", content: { text: "x" } })).status)
        .toBe(422);
    }
    piiBehavior = "pass";
    // 3. Ref-gate 504 upgrades page_fetch_failed -> upstream_timeout (P2-6)
    expect((await post(SEND_PATH, main.voucher, {
      channel: "/Alook#1234/general",
      content: { text: "see page" },
      page: { id: "page_timeout" },
      nonce: "nonce_page_1",
    })).status).toBe(504);
    // 4. Cloud HTTP 200 { state: "blocked" } classified as error / channel_not_aligned (P1-3)
    upstreamMode = "blocked_200";
    expect((await post(SEND_PATH, main.voucher, { channel: "/Alook#1234/general", content: { text: "blk" } })).status)
      .toBe(200);
    upstreamMode = "ok";
    // 5. Authenticated capability_denied & bot_inactive -> auth_failed (P1-1)
    expect((await post(SEND_PATH, readOnly.voucher, { channel: "/Alook#1234/general", content: { text: "no" } }))
      .status).toBe(403);
    fenceStatus = "stopped";
    expect((await post(SEND_PATH, main.voucher, { channel: "/Alook#1234/general", content: { text: "dead" } })).status)
      .toBe(403);
    fenceStatus = "ok";
    // 6. Local alignment guard 409 (pull unread on /Alook#1234/general, then send without acking)
    expect((await post(PULL_PATH, main.voucher, {})).status).toBe(200);
    const unalignedRes = await post(SEND_PATH, main.voucher, {
      channel: "/Alook#1234/general",
      content: { text: "unaligned" },
    });
    expect(unalignedRes.status).toBe(409);
    // 7. Forward DM forbidden & clone main_only denied
    expect((await post(FORWARD_PATH, main.voucher, {
      messageRefs: ["/.dm/alice#1111#1"],
      target: "/Alook#1234/general",
    })).status).toBe(403);
    expect((await post(FORWARD_PATH, boundClone.voucher, {
      messageRefs: ["/Alook#1234/general#1"],
      target: "/Alook#1234/other",
    })).status).toBe(403);
    // 8. Clone channel_scope denied on community send
    expect((await post(SEND_PATH, boundClone.voucher, {
      channel: "/Alook#1234/general",
      content: { text: "out of scope" },
    })).status).toBe(403);
    // 9. External send local (ext_wx_*) & cloud
    expect((await post(EXTERNAL_SEND_PATH, main.voucher, {
      externalRef: "ext_wx_chat1",
      text: "hi wx",
    })).status).toBe(200);
    expect((await post(EXTERNAL_SEND_PATH, main.voucher, {
      externalRef: "ext_tg_chat1",
      text: "hi tg",
    })).status).toBe(200);
    // 10. Local clone POST (main + clone)
    expect((await post(LOCAL_CLONES_MSG_PATH, main.voucher, {
      channel: "/.local/clones",
      content: { text: "hi local" },
    })).status).toBe(200);
    expect((await post(LOCAL_CLONES_MSG_PATH, boundClone.voucher, {
      channel: "/.local/clones",
      content: { text: "hi from clone" },
    })).status).toBe(200);
    // 11. Upstream 429 & 500 on community send (different channel so alignment passes)
    upstreamMode = "http_429";
    expect((await post(SEND_PATH, main.voucher, { channel: "/Alook#1234/other", content: { text: "rl" } })).status)
      .toBe(429);
    upstreamMode = "http_500";
    expect((await post(SEND_PATH, main.voucher, { channel: "/Alook#1234/other", content: { text: "err" } })).status)
      .toBe(500);

    assertAllStrict0Pii(events);
    expect(events.map(({ name, surface, target, outcome, errorCode }) => ({
      name, surface, target, outcome, errorCode,
    }))).toEqual([
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community", outcome: "ok", errorCode: undefined },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "pii_blocked",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "timeout", errorCode: "pii_plugin_timeout",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "timeout", errorCode: "pii_plugin_timeout",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "pii_plugin_failed",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "pii_unavailable",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "pii_unavailable",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "timeout", errorCode: "upstream_timeout",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "channel_not_aligned",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "auth_failed",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "auth_failed",
      },
      { name: DAEMON_INBOX_PULL_EVENT, surface: "main", target: "cloud", outcome: "ok", errorCode: undefined },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "channel_not_aligned",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "forward",
        outcome: "error", errorCode: "dm_forward_forbidden",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "clone", target: "forward",
        outcome: "error", errorCode: "clone_denied",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "clone", target: "community",
        outcome: "error", errorCode: "clone_denied",
      },
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "external", outcome: "ok", errorCode: undefined },
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "external", outcome: "ok", errorCode: undefined },
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "local", outcome: "ok", errorCode: undefined },
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "clone", target: "local", outcome: "ok", errorCode: undefined },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "rate_limited",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "http_5xx",
      },
    ]);

    // OpTelemetryBuffer preserves individual samples (not counter-aggregated)
    const drained = buf.drain();
    expect(drained).toHaveLength(events.length);
    const frame = MachineTelemetryMessageSchema.safeParse({
      type: "machine_telemetry",
      analyticsEvents: drained,
    });
    expect(frame.success).toBe(true);
  });

  it("classifies mid-response upstream reset/timeout and prototype-key error codes safely", async () => {
    let midMode: "reset" | "stall" = "reset";
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json", "content-length": "500" });
      res.write('{"partial":');
      if (midMode === "reset") {
        setTimeout(() => res.socket?.destroy(), 15);
      }
    });

    let nextLocalErr: LocalClonesError | null = null;
    const events: DaemonOpEvent[] = [];
    const { proxy, main } = await setupProxy({
      upstreamUrl: upstream.url,
      options: {
        upstreamTimeoutMs: 70,
        localServices: {
          clones: makeStubClones(() => {
            if (nextLocalErr) throw nextLocalErr;
            return { seq: 1, msg_ref: "/.local/clones#1", state: "sent" };
          }),
        },
        onOpTelemetry: (ev) => events.push(ev),
      },
    });

    // 1. Mid-response upstream socket drop -> error / upstream_error (P1-2)
    midMode = "reset";
    await fetch(`${proxy.url}${SEND_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main.voucher}` },
      body: JSON.stringify({ channel: "/Alook#1234/general", content: { text: "drop" } }),
    }).then((r) => r.text()).catch(() => null);
    await vi.waitFor(() => expect(events).toHaveLength(1));

    // 2. Mid-response upstream stall -> timeout / upstream_timeout (P1-2)
    midMode = "stall";
    await fetch(`${proxy.url}${SEND_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main.voucher}` },
      body: JSON.stringify({ channel: "/Alook#1234/general", content: { text: "stall" } }),
    }).then((r) => r.text()).catch(() => null);
    await vi.waitFor(() => expect(events).toHaveLength(2));

    // 3. Prototype-key error codes ("constructor" / "toString") fall back cleanly (P1-4)
    nextLocalErr = new LocalClonesError(500, "constructor", "proto 500");
    expect((await fetch(`${proxy.url}${LOCAL_CLONES_MSG_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main.voucher}` },
      body: JSON.stringify({ channel: "/.local/clones", content: { text: "p1" } }),
    })).status).toBe(500);
    nextLocalErr = new LocalClonesError(400, "toString", "proto 400");
    expect((await fetch(`${proxy.url}${LOCAL_CLONES_MSG_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main.voucher}` },
      body: JSON.stringify({ channel: "/.local/clones", content: { text: "p2" } }),
    })).status).toBe(400);

    assertAllStrict0Pii(events);
    expect(events.map(({ name, surface, target, outcome, errorCode }) => ({
      name, surface, target, outcome, errorCode,
    }))).toEqual([
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "error", errorCode: "upstream_error",
      },
      {
        name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "community",
        outcome: "timeout", errorCode: "upstream_timeout",
      },
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "local", outcome: "error", errorCode: "http_5xx" },
      { name: DAEMON_MESSAGE_SEND_EVENT, surface: "main", target: "local", outcome: "error", errorCode: "http_4xx" },
    ]);
  });

  it("is 100% fail-open when onOpTelemetry throws and tracks upstream_error when upstream is unreachable", async () => {
    const upstream = await startMockUpstream((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "sent", id: "m_throw" }));
    });
    const throwingTelemetry = vi.fn(() => {
      throw new Error("telemetry boom");
    });
    const { proxy, main } = await setupProxy({
      upstreamUrl: upstream.url,
      options: { onOpTelemetry: throwingTelemetry },
    });
    const res = await fetch(`${proxy.url}${SEND_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main.voucher}` },
      body: JSON.stringify({ channel: "/Alook#1234/general", content: { text: "hello" } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: "sent", id: "m_throw" });
    expect(throwingTelemetry).toHaveBeenCalledTimes(1);

    // Close upstream to trigger upstream_error (502)
    await upstream.close();
    const errEvents: DaemonOpEvent[] = [];
    const { proxy: proxy2, main: main2 } = await setupProxy({
      upstreamUrl: upstream.url,
      options: { onOpTelemetry: (ev) => errEvents.push(ev) },
    });
    const errRes = await fetch(`${proxy2.url}${PULL_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${main2.voucher}` },
      body: "{}",
    });
    expect(errRes.status).toBe(502);
    assertAllStrict0Pii(errEvents);
    expect(errEvents[0]).toMatchObject({
      name: DAEMON_INBOX_PULL_EVENT,
      surface: "main",
      target: "cloud",
      outcome: "error",
      errorCode: "upstream_error",
    });
  });
});
