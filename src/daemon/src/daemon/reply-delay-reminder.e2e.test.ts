import * as http from "node:http";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as drainEventTasks } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinnedGateway, signOwnerMessage } from "../auth/owner-auth.test-helpers.js";
import type { OwnerTrustStore } from "../auth/owner-trust-store.js";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { LOCAL_MEMORY_COMMIT_PATH } from "../credentials/local-paths.js";
import type { SessionFactory } from "../manager/manager-runtime.js";
import type { Message } from "../server/contract.js";
import { OpTelemetryBuffer, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  FakeSocket,
  fakeSession,
  persistentFakeDriver,
  taggedStubLogger,
  type FakeSession,
} from "../test-utils/daemon-test-harness.js";
import { createDaemon, type RunningDaemon } from "./create-daemon.js";
import { buildReplyDelayReminderPrompt, DEFAULT_REPLY_DELAY_MS } from "./reply-delay-reminder.js";

const realFetch = globalThis.fetch;
const INFRA_CH = "/Alook#5620/gus-infra";
const FORWARD_SOURCE_MSG = {
  seq: "#1",
  channel: "/Alook#5620/other",
  sender: "@gus#1813",
  content: { text: "forwarded context" },
  time: "2027-01-02T14:50:00.000Z",
};

interface FakeClockTimer {
  callback: () => void;
  delayMs: number;
  cancelled: boolean;
  fired: boolean;
  unref(): void;
}

function makeFakeClock(initialNow = 10_000) {
  let nowMs = initialNow;
  const timers: FakeClockTimer[] = [];
  return {
    now: () => nowMs,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    clock: {
      now: () => nowMs,
      setTimer: (callback: () => void, delayMs: number) => {
        const entry: FakeClockTimer = {
          callback: () => {
            entry.fired = true;
            callback();
          },
          delayMs,
          cancelled: false,
          fired: false,
          unref() {},
        };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle: ReturnType<typeof setTimeout>) => {
        const entry = timers.find((t) => t === (handle as unknown));
        if (entry) entry.cancelled = true;
      },
    },
    timers,
    activeTimers: () => timers.filter((t) => !t.cancelled && !t.fired),
  };
}

function makeOwnerMsg(
  seq: string,
  text: string,
  channel = INFRA_CH,
  overrides: Partial<Message> = {},
): Message {
  return {
    seq,
    channel,
    sender: "@gus#1813",
    content: { text },
    time: "2027-01-02T14:55:00.000Z",
    relation: "owner",
    ...overrides,
  };
}

function startMockUpstream(
  handler: (req: {
    method: string;
    url: string;
    body: Record<string, unknown> | null;
  }) => { status?: number; json: unknown },
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown> | null = null;
        if (raw.trim()) {
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
        }
        const out = handler({ method: req.method ?? "GET", url: req.url ?? "/", body: parsed });
        const payload = JSON.stringify(out.json);
        res.writeHead(out.status ?? 200, {
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function makeWakeFrame(
  agentId: string,
  channel: string,
  latestSeq: number,
  launchId: string,
  channelId?: string,
) {
  return JSON.stringify({
    type: "agent:wake",
    agentId,
    launchId,
    config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
    unreadNotice: {
      kind: "unread_notice",
      channel,
      latestSeq,
      ...(channelId ? { channelId } : {}),
      direct: true,
    },
  });
}

async function httpProxyRequest(
  proxyUrl: string,
  voucher: string,
  method: string,
  reqPath: string,
  body?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  return realFetch(`${proxyUrl}${reqPath}`, {
    method,
    headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json", ...extraHeaders },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupLiveDaemon(opts: {
  botId: string;
  botName?: string;
  discriminator?: string;
  machineId?: string;
  ownerTrustStore?: OwnerTrustStore;
  daemonDir?: string;
  getInbox?: () => {
    messages: Message[];
    ackCursors?: Array<{ channel: string; channelId: string; seq: number }>;
  };
  resolveForwardMessage?: boolean;
  upstreamHandler?: Parameters<typeof startMockUpstream>[0];
}) {
  const botName = opts.botName ?? "Elwira";
  const discriminator = opts.discriminator ?? "8700";
  const root = opts.daemonDir ?? mkdtempSync(join(tmpdir(), `alook-reply-delay-${opts.botId}-`));
  mkdirSync(join(root, opts.botId), { recursive: true });
  const recordedOpEvents: DaemonOpEvent[] = [];
  const origRecord = OpTelemetryBuffer.prototype.record;
  vi.spyOn(OpTelemetryBuffer.prototype, "record").mockImplementation(function (
    this: OpTelemetryBuffer,
    ev: DaemonOpEvent,
  ) {
    recordedOpEvents.push(ev);
    return origRecord.call(this, ev);
  });

  const upstream = await startMockUpstream((req) => {
    if (req.url.startsWith("/api/community/daemon/bots")) {
      return { json: { bots: [{ id: opts.botId, name: botName, discriminator, runtime: "codex", isActive: true }] } };
    }
    if (req.url.includes("/enroll-agent")) return { json: { runnerKey: `runner_${opts.botId}` } };
    if (req.url.startsWith("/api/community/daemon/follow")) return { json: { follows: {} } };
    if (req.url === "/api/community/daemon/im-triggers") return { json: { triggers: [] } };
    if (opts.getInbox && req.url === "/api/community/users/me/inbox/pull") {
      const inbox = opts.getInbox();
      return {
        json: {
          messages: inbox.messages,
          ...(inbox.ackCursors ? { ackCursors: inbox.ackCursors } : {}),
          hasMore: false,
          markedCount: 0,
        },
      };
    }
    if (opts.resolveForwardMessage && req.url.startsWith("/api/community/messages/resolve?")) {
      return { status: 200, json: { message: FORWARD_SOURCE_MSG } };
    }
    return opts.upstreamHandler ? opts.upstreamHandler(req) : { status: 200, json: { ok: true } };
  });

  const sockets: FakeSocket[] = [];
  const clock = makeFakeClock(10_000);
  const mainDelivered: Array<{ id: string; text: string }> = [];
  const cloneDelivered: Array<{ id: string; text: string }> = [];
  const mainSessions: FakeSession[] = [];
  const cloneSessions: FakeSession[] = [];
  let mainVoucher = "";

  const sessionFactory: SessionFactory = ({ ctx }) => {
    const preMinted = ctx.credentialProxy?.preMintedVoucher;
    if (!preMinted && ctx.credentialProxy) {
      mainVoucher = ctx.credentialProxy.broker.mint(
        ctx.agentId,
        ctx.launchId ?? `launch_${opts.botId}`,
        ["read", "send"],
        ctx.credentialProxy.runnerKey,
      ).voucher;
    }
    const bucket = preMinted ? cloneDelivered : mainDelivered;
    const list = preMinted ? cloneSessions : mainSessions;
    const session = fakeSession({
      immediateStart: true,
      emitOnImmediateStart: true,
      establish: true,
      closeOnStop: true,
      onStart: (input) => bucket.push({ id: input.id, text: input.text }),
      onSend: (input) => bucket.push({ id: input.id, text: input.text }),
    });
    list.push(session);
    return session;
  };

  const daemon: RunningDaemon = await createDaemon({
    ...(opts.machineId ? { machineId: opts.machineId } : {}),
    ...(opts.ownerTrustStore ? { ownerTrustStore: opts.ownerTrustStore } : {}),
    machineKey: `cmk_rd_${opts.botId}`,
    serverUrl: upstream.url,
    serverWsUrl: "ws://127.0.0.1:1/ws",
    workingDirectoryBase: root,
    daemonDir: root,
    runtimeReport: [{ id: "codex" }],
    driverFor: () => persistentFakeDriver({ supportsStdinNotification: true, busyDeliveryMode: "stdin_notification" }),
    detectSystemProxy: async () => ({}),
    sessionFactory,
    capabilities: ["read", "send"],
    logger: taggedStubLogger(),
    replyDelayReminderClock: clock.clock,
    webSocketFactory: (url) => {
      const sock = new FakeSocket(url);
      sockets.push(sock);
      return sock as never;
    },
  });

  cleanups.push(async () => {
    await daemon.stop().catch(() => {});
    await upstream.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  sockets[0]!.emit("open");
  await vi.waitFor(() => expect(sockets[0]!.sent.length).toBeGreaterThan(0));

  return {
    daemon,
    sockets,
    clock,
    recordedOpEvents,
    mainDelivered,
    mainSessions,
    cloneSessions,
    getMainVoucher: () => mainVoucher,
    proxy: (
      method: string,
      reqPath: string,
      body?: Record<string, unknown>,
      extraHeaders?: Record<string, string>,
    ) => httpProxyRequest(daemon.proxyUrl, mainVoucher, method, reqPath, body, extraHeaders),
    wake: (channel: string, seq: number, launchId: string, channelId?: string) =>
      sockets[0]!.emit("message", makeWakeFrame(opts.botId, channel, seq, launchId, channelId)),
    replyDelayDeliveries: () => mainDelivered.filter((m) => m.id.includes(":reply-delay:")),
  };
}

describe("reply-delay reminder end-to-end (live CredentialProxy HTTP + createDaemon)", () => {
  it("steers busy bot at 120s, wakes idle bot at 120s, prevents unacked ghost re-arm, and emits 0-PII WAE telemetry", async () => {
    let pulledMessages: Message[] = [
      makeOwnerMsg("#10", "@Elwira#8700 please check this", INFRA_CH, { time: "2026-01-01T00:00:00.000Z" }),
    ];
    let pulledAckCursors = [{ channel: INFRA_CH, channelId: "ch_infra", seq: 10 }];

    const h = await setupLiveDaemon({
      botId: "bot_elwira",
      getInbox: () => ({ messages: pulledMessages, ackCursors: pulledAckCursors }),
    });

    // 1. Human @mention wakes busy main bot -> arms 120s timer.
    h.wake(INFRA_CH, 10, "launch_1", "ch_infra");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    expect(h.clock.activeTimers()[0]!.delayMs).toBe(DEFAULT_REPLY_DELAY_MS);

    // 2. 120s passes while main bot is STILL busy -> immediate steer!
    h.clock.setNow(10_000 + DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await vi.waitFor(() => expect(h.replyDelayDeliveries()).toHaveLength(1));
    expect(h.replyDelayDeliveries()[0]!.text).toContain(buildReplyDelayReminderPrompt(INFRA_CH));

    // 3. Unacked CLI `inbox pull` via real CredentialProxy returning the SAME seq #10 does NOT ghost-rearm.
    const pullRes = await h.proxy("POST", "/api/community/users/me/inbox/pull", {});
    expect(pullRes.status).toBe(200);
    await drainEventTasks();
    expect(h.clock.activeTimers()).toHaveLength(0);

    // 4. Turn ends -> bot goes idle -> new DM arrives -> bot finishes turn without replying -> 120s wakes idle bot.
    await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
    pulledMessages = [makeOwnerMsg("#1", "are you there?", "/.dm/gus#1813")];
    pulledAckCursors = [{ channel: "/.dm/gus#1813", channelId: "ch_dm", seq: 1 }];
    h.wake("/.dm/gus#1813", 1, "launch_2", "ch_dm");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });

    h.clock.setNow(10_000 + 2 * DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await vi.waitFor(() => expect(h.replyDelayDeliveries()).toHaveLength(2));
    expect(h.replyDelayDeliveries()[1]!.text).toContain(buildReplyDelayReminderPrompt("/.dm/gus#1813"));

    const events = h.recordedOpEvents.filter((e) => e.name === "daemon.reply_delay_reminder");
    expect(events).toEqual([
      {
        kind: "operation",
        name: "daemon.reply_delay_reminder",
        surface: "channel",
        target: "steer",
        outcome: "ok",
        durationMs: DEFAULT_REPLY_DELAY_MS,
        value: 1,
      },
      {
        kind: "operation",
        name: "daemon.reply_delay_reminder",
        surface: "dm",
        target: "wake",
        outcome: "ok",
        durationMs: DEFAULT_REPLY_DELAY_MS,
        value: 1,
      },
    ]);
  });

  it("cancels ONLY on 2xx send, forward, or real CLI PUT emoji (never on 409/422/500, PUT mark, DELETE emoji, or clone sends)", async () => {
    let sendStatus = 409;
    let pulledMessages: Message[] = [makeOwnerMsg("#20", "@Elwira#8700 status?")];

    const h = await setupLiveDaemon({
      botId: "bot_cancel",
      getInbox: () => ({
        messages: pulledMessages,
        ackCursors: [{ channel: pulledMessages[0]!.channel, channelId: "ch_x", seq: 20 }],
      }),
      resolveForwardMessage: true,
      upstreamHandler: (req) => {
        if (req.url.includes("/messages") && req.method === "POST") {
          return { status: sendStatus, json: sendStatus >= 400 ? { error: "failed" } : { ok: true, seq: 21 } };
        }
        if (req.url.startsWith("/api/community/messages/resolve/properties")) {
          return { status: 200, json: { ok: true, changed: true } };
        }
        return { status: 200, json: { ok: true } };
      },
    });

    h.wake(INFRA_CH, 20, "launch_c1", "ch_x");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

    // Failed sends (409, 422, 500) MUST NOT cancel the timer.
    for (const status of [409, 422, 500]) {
      sendStatus = status;
      const res = await h.proxy("POST", "/api/community/channels/resolve/messages", {
        channel: INFRA_CH,
        content: { text: "ack" },
      });
      expect(res.status).toBe(status);
      expect(h.clock.activeTimers()).toHaveLength(1);
    }

    // Real CLI `messagePropertySet` with type:"mark" and `messagePropertyRemove` with type:"emoji" MUST NOT cancel.
    const cliApi = createProxyServerApi({
      proxyUrl: h.daemon.proxyUrl,
      voucher: h.getMainVoucher(),
      fetchImpl: realFetch,
    });
    await cliApi.messagePropertySet({ channel: INFRA_CH, seq: 20, property: { type: "mark", value: true } });
    await cliApi.messagePropertyRemove({ channel: INFRA_CH, seq: 20, property: { type: "emoji", value: "👍" } });
    expect(h.clock.activeTimers()).toHaveLength(1);

    // Local clone traffic never arms or cancels main-bot reminders.
    const cloneCreate = await h.proxy("POST", "/__alook/local/clones", { purpose: "worker" });
    expect(cloneCreate.status).toBe(200);
    const created = (await cloneCreate.json()) as { handle?: string; clone?: { handle: string } };
    const cloneHandle = created.handle ?? created.clone?.handle ?? "";
    const cloneMsg = await h.proxy("POST", "/__alook/local/clones/messages", {
      channel: "/.local/clones",
      text: `@${cloneHandle} help`,
    });
    expect(cloneMsg.status).toBe(200);
    await vi.waitFor(() => expect(h.cloneSessions).toHaveLength(1));
    expect(h.clock.activeTimers()).toHaveLength(1);

    // Real CLI `messagePropertySet` with type:"emoji" (200) DOES cancel the timer!
    await cliApi.messagePropertySet({ channel: INFRA_CH, seq: 20, property: { type: "emoji", value: "👍" } });
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));

    // New message #21 -> cancelled by 200 `messages.forward` to exact channel.
    pulledMessages = [makeOwnerMsg("#21", "@Elwira#8700 forward test")];
    h.wake(INFRA_CH, 21, "launch_c2", "ch_x");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    sendStatus = 200;
    const fwdRes = await h.proxy("POST", "/api/community/messages/forward", {
      target: INFRA_CH,
      messageRefs: ["/Alook#5620/other#1"],
    });
    expect(fwdRes.status).toBe(200);
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));

    // New message #22 -> cancelled by 200 `channels.messages.send`.
    pulledMessages = [makeOwnerMsg("#22", "@Elwira#8700 send test")];
    h.wake(INFRA_CH, 22, "launch_c3", "ch_x");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    const sendRes = await h.proxy("POST", "/api/community/channels/resolve/messages", {
      channel: INFRA_CH,
      content: { text: "on it!" },
    });
    expect(sendRes.status).toBe(200);
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));
  });

  it("cancels cleanly on agent:stop, agent:reset, machine:reset_all, commit --reset, bot:removed, and daemon stop()", async () => {
    let seq = 30;
    let pendingInbox: Message[] = [];
    const h = await setupLiveDaemon({
      botId: "bot_life",
      getInbox: () => {
        const batch = pendingInbox;
        pendingInbox = [];
        return { messages: batch };
      },
    });

    const arm = async (label: string) => {
      seq += 1;
      pendingInbox = [makeOwnerMsg(`#${seq}`, "@Elwira#8700 ping")];
      h.wake(INFRA_CH, seq, `launch_l_${seq}`);
      await vi.waitFor(() => expect(h.clock.activeTimers(), `arm failed at ${label}`).toHaveLength(1));
    };

    const resetCfg = { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } };
    // 1. agent:stop
    await arm("agent:stop");
    let prevClosed = h.mainSessions.at(-1)!.closed;
    h.sockets[0]!.emit("message", JSON.stringify({ type: "agent:stop", agentId: "bot_life" }));
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));
    await prevClosed;

    // 2. agent:reset
    await arm("agent:reset");
    prevClosed = h.mainSessions.at(-1)!.closed;
    h.sockets[0]!.emit(
      "message",
      JSON.stringify({ type: "agent:reset", agentId: "bot_life", launchId: "launch_reset_1", config: resetCfg }),
    );
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));
    await prevClosed;

    // 3. machine:reset_all
    await arm("machine:reset_all");
    prevClosed = h.mainSessions.at(-1)!.closed;
    h.sockets[0]!.emit(
      "message",
      JSON.stringify({
        type: "machine:reset_all",
        resets: [{ agentId: "bot_life", launchId: "launch_reset_all_1", config: resetCfg }],
      }),
    );
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));
    await prevClosed;

    // 4. local commit --reset via CredentialProxy (keep-alive + post-end agent.destroy mirrors real CLI exit)
    await arm("commit --reset");
    prevClosed = h.mainSessions.at(-1)!.closed;
    const commitAgent = new http.Agent({ keepAlive: true });
    const commitStatus = await new Promise<number>((resolve, reject) => {
      const payload = JSON.stringify({ log: "distilled", reset: true });
      const u = new URL(LOCAL_MEMORY_COMMIT_PATH, h.daemon.proxyUrl);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: "POST",
          agent: commitAgent,
          headers: {
            authorization: `Bearer ${h.getMainVoucher()}`,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
        },
        (res) => {
          res.resume();
          res.once("end", () => {
            setImmediate(() => commitAgent.destroy());
            resolve(res.statusCode ?? 0);
          });
        },
      );
      req.once("error", reject);
      req.end(payload);
    });
    expect(commitStatus).toBe(200);
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));
    await prevClosed;

    // 5. bot:removed
    await arm("bot:removed");
    h.sockets[0]!.emit("message", JSON.stringify({ type: "bot:removed", botId: "bot_life" }));
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));

    // 6. daemon.stop() emits zero error telemetry
    await h.daemon.stop();
    expect(h.recordedOpEvents.filter((e) => e.name === "daemon.reply_delay_reminder")).toEqual([]);
  });

  it("suppresses reply-delay reminder when bot is in wake cooldown (e.g. rate_limited runtime error)", async () => {
    const h = await setupLiveDaemon({
      botId: "bot_cool",
      getInbox: () => ({ messages: [makeOwnerMsg("#40", "@Elwira#8700 check cooldown")] }),
    });

    h.wake(INFRA_CH, 40, "launch_cool");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    await h.mainSessions[0]!.fire("runtime_event", {
      kind: "error",
      code: "rate_limited",
      message: "rate limited",
    });
    await h.mainSessions[0]!.fire("runtime_event", { kind: "turn_end" });
    await drainEventTasks();

    h.clock.setNow(10_000 + DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await drainEventTasks();
    expect(h.replyDelayDeliveries()).toHaveLength(0);
    expect(h.clock.activeTimers()).toHaveLength(0);
  });

  it("standalone no-telemetry CredentialProxy ignores HTTP 200 blocked send/forward, handles malformed PUT JSON, and daemon logs warn on cold failure", async () => {
    let sendBody: Record<string, unknown> = { state: "blocked", reason: "unaligned", unreadCount: 1, latestSeq: "#9" };
    const upstream = await startMockUpstream((req) => {
      if (req.url.startsWith("/api/community/messages/resolve?")) {
        return { status: 200, json: { message: FORWARD_SOURCE_MSG } };
      }
      if (
        req.url.includes("/messages/forward")
        || (req.url.includes("/channels/resolve/messages") && req.method === "POST")
      ) {
        return { status: 200, json: sendBody };
      }
      return { status: 200, json: { ok: true } };
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const responded: unknown[] = [];
    // Omit onOpTelemetry so hasProxyOpTelemetry(res) === false (fail-if-reverted proof for P1-1 || onSendBlocked).
    const proxy = await startCredentialProxy(broker, {
      onChannelResponded: (_agentId, target) => responded.push(target),
    });
    cleanups.push(async () => {
      await proxy.close();
      await upstream.close();
    });
    const { voucher } = broker.mint("bot_raw", "launch_raw", ["read", "send"], "runner_raw");

    // 1. Malformed JSON body on PUT properties?type=emoji does not crash or emit false response.
    const badRes = await realFetch(`${proxy.url}/api/community/messages/resolve/properties?type=emoji`, {
      method: "PUT",
      headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
      body: "{not-json",
    });
    expect(badRes.status).toBe(200);
    // 2. String seq "#7" on PUT properties?type=emoji extracts numeric seq 7 cleanly.
    const strSeqRes = await httpProxyRequest(
      proxy.url,
      voucher,
      "PUT",
      "/api/community/messages/resolve/properties?type=emoji",
      { channel: "/srv#1001/forum", seq: "#7", property: { type: "emoji", value: "👍" } },
    );
    expect(strSeqRes.status).toBe(200);
    await vi.waitFor(() => expect(responded).toEqual([{ channel: "/srv#1001/forum", seq: 7, kind: "emoji" }]));

    // 3. No-telemetry P1-1: HTTP 200 { state: "blocked" } on send & forward MUST NOT call onChannelResponded.
    const blkSend = await httpProxyRequest(proxy.url, voucher, "POST", "/api/community/channels/resolve/messages", {
      channel: INFRA_CH,
      content: { text: "blocked" },
    });
    expect(blkSend.status).toBe(200);
    const blkFwd = await httpProxyRequest(proxy.url, voucher, "POST", "/api/community/messages/forward", {
      target: INFRA_CH,
      messageRefs: ["/Alook#5620/other#1"],
    });
    expect(blkFwd.status).toBe(200);
    await drainEventTasks();
    expect(responded).toHaveLength(1);

    // 4. Real HTTP 200 { state: "sent" } on send & forward DOES call onChannelResponded.
    sendBody = { state: "sent", message: { id: "m1", seq: "#10" } };
    await httpProxyRequest(proxy.url, voucher, "POST", "/api/community/channels/resolve/messages", {
      channel: INFRA_CH,
      content: { text: "sent" },
    });
    await httpProxyRequest(proxy.url, voucher, "POST", "/api/community/messages/forward", {
      target: INFRA_CH,
      messageRefs: ["/Alook#5620/other#1"],
    });
    await vi.waitFor(() => expect(responded).toHaveLength(3));
    expect(responded.slice(1)).toEqual([
      { channel: INFRA_CH, kind: "send" },
      { channel: INFRA_CH, kind: "send" },
    ]);

    // 5. Cold delivery failure hits onLog + error telemetry inside createDaemonReminders.
    const h = await setupLiveDaemon({
      botId: "bot_log",
      getInbox: () => ({ messages: [makeOwnerMsg("#50", "@Elwira#8700 log test")] }),
    });
    h.wake(INFRA_CH, 50, "launch_log");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    await h.mainSessions[0]!.fire("exit", { code: 0, reason: "requested" });
    h.mainSessions[0]!.finishClosed({
      outcome: "stopped",
      requested: true,
      exitCode: 0,
      signal: null,
      cleanup: { status: "released" },
    });
    const origFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/daemon/bots")) return Promise.resolve(new Response("boom", { status: 500 }));
      return origFetch(input, init);
    });
    h.clock.setNow(10_000 + DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await vi.waitFor(() => expect(h.recordedOpEvents.some((e) => e.name === "daemon.reply_delay_reminder")).toBe(true));
  });

  it("P1-1 regression: HTTP 200 { state: 'blocked', reason: 'unaligned' } on send/forward never cancels reminder or poisons cleared", async () => {
    let sendState: "blocked" | "sent" = "blocked";
    let pulledMessages: Message[] = [makeOwnerMsg("#10", "@Elwira#8700 check unaligned block")];
    let pulledAckCursors = [{ channel: INFRA_CH, channelId: "ch_infra", seq: 10 }];

    const h = await setupLiveDaemon({
      botId: "bot_block",
      getInbox: () => ({ messages: pulledMessages, ackCursors: pulledAckCursors }),
      resolveForwardMessage: true,
      upstreamHandler: (req) => {
        if (
          req.url.includes("/messages/forward")
          || (req.url.includes("/channels/resolve/messages") && req.method === "POST")
        ) {
          return sendState === "blocked"
            ? { status: 200, json: { state: "blocked", reason: "unaligned", unreadCount: 1, latestSeq: "#11" } }
            : { status: 200, json: { state: "sent", message: { id: "msg_1", seq: "#12" } } };
        }
        return { status: 200, json: { ok: true } };
      },
    });

    h.wake(INFRA_CH, 10, "launch_block_1", "ch_infra");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

    // 1. HTTP 200 { state: "blocked" } on channels.messages.send MUST NOT cancel or poison cleared.
    const blockedSendRes = await h.proxy("POST", "/api/community/channels/resolve/messages", {
      channel: INFRA_CH,
      content: { text: "blocked reply" },
    });
    expect(blockedSendRes.status).toBe(200);
    expect(await blockedSendRes.json()).toMatchObject({ state: "blocked", reason: "unaligned" });
    await drainEventTasks();
    expect(h.clock.activeTimers()).toHaveLength(1);

    // 2. HTTP 200 { state: "blocked" } on messages.forward MUST NOT cancel or poison cleared.
    const blockedFwdRes = await h.proxy("POST", "/api/community/messages/forward", {
      target: INFRA_CH,
      messageRefs: ["/Alook#5620/other#1"],
    });
    expect(blockedFwdRes.status).toBe(200);
    expect(await blockedFwdRes.json()).toMatchObject({ state: "blocked", reason: "unaligned" });
    await drainEventTasks();
    expect(h.clock.activeTimers()).toHaveLength(1);

    // 3. Reminder still fires at 120s because neither blocked response cancelled it.
    h.clock.setNow(10_000 + DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await vi.waitFor(() => expect(h.replyDelayDeliveries()).toHaveLength(1));
    expect(h.replyDelayDeliveries()[0]!.text).toContain(buildReplyDelayReminderPrompt(INFRA_CH));

    // 4. New human episode: blocked send leaves timer armed, then real state:"sent" cancels it cleanly.
    pulledMessages = [makeOwnerMsg("#12", "@Elwira#8700 second ping")];
    pulledAckCursors = [{ channel: INFRA_CH, channelId: "ch_infra", seq: 12 }];
    h.wake(INFRA_CH, 12, "launch_block_2", "ch_infra");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));

    const blocked2 = await h.proxy("POST", "/api/community/channels/resolve/messages", {
      channel: INFRA_CH,
      content: { text: "still blocked" },
    });
    expect(blocked2.status).toBe(200);
    await drainEventTasks();
    expect(h.clock.activeTimers()).toHaveLength(1);

    sendState = "sent";
    const sentRes = await h.proxy("POST", "/api/community/channels/resolve/messages", {
      channel: INFRA_CH,
      content: { text: "actual reply" },
    });
    expect(sentRes.status).toBe(200);
    expect(await sentRes.json()).toMatchObject({ state: "sent" });
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(0));
  });

  it("P1-2 regression: pinned OwnerMessageTrust preserves stripped replyTo.sender in prompts while arming 120s reminder", async () => {
    const nowMs = Date.now();
    const daemonDir = mkdtempSync(join(tmpdir(), "alook-reply-delay-pinned-"));
    const pinned = createPinnedGateway({
      daemonDir,
      machineId: "cm_pinned_e2e",
      ownerUserId: "usr_owner_1",
      ownerHandle: "gus#1813",
      nowMs,
      seedBotIds: ["bot_pinned"],
      seedBotProfiles: { bot_pinned: { name: "Elwira", description: "", discriminator: "8700" } },
    });

    const signedWakeReply = signOwnerMessage({
      signer: pinned.root,
      ownerUserId: "usr_owner_1",
      channel: INFRA_CH,
      sender: "@gus#1813",
      text: "please check this without explicit mention",
      clientMsgId: "cmsg_pinned_wake_1",
      iat: nowMs,
      seq: "#20",
      replyTo: { seq: "#5", sender: "@Elwira#8700" },
    });
    const signedPullReply = signOwnerMessage({
      signer: pinned.root,
      ownerUserId: "usr_owner_1",
      channel: "/Alook#5620/other-chan",
      sender: "@gus#1813",
      text: "second reply via direct inbox pull",
      clientMsgId: "cmsg_pinned_pull_2",
      iat: nowMs,
      seq: "#21",
      replyTo: { seq: "#9", sender: "@Elwira#8700" },
    });

    let pullBatch: Message[] = [signedWakeReply];
    let ackCursors = [{ channel: INFRA_CH, channelId: "ch_infra", seq: 20 }];
    const h = await setupLiveDaemon({
      botId: "bot_pinned",
      machineId: "cm_pinned_e2e",
      ownerTrustStore: pinned.store,
      daemonDir,
      getInbox: () => ({ messages: pullBatch, ackCursors }),
    });

    // 1. Normal unread delivery path (daemon-unread-wiring.ts):
    h.wake(INFRA_CH, 20, "launch_pinned_1", "ch_infra");
    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    await vi.waitFor(() => expect(h.mainDelivered.length).toBeGreaterThanOrEqual(1));

    // Bot-visible prompt MUST keep replyTo.sender stripped to "" (buildVerifiedMessage untouched!).
    const wakePrompt = h.mainDelivered[0]!.text;
    expect(wakePrompt).toContain(`"replyTo":{"msg_ref":"${INFRA_CH}#5","sender":""}`);
    expect(wakePrompt).not.toContain("@Elwira#8700");

    // Reminder still fires at 120s for /Alook#5620/gus-infra.
    h.clock.setNow(10_000 + DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await vi.waitFor(() => expect(h.replyDelayDeliveries()).toHaveLength(1));
    expect(h.replyDelayDeliveries()[0]!.text).toContain(buildReplyDelayReminderPrompt(INFRA_CH));

    // 2. Direct bot CLI inbox pull path (proxy-inbox-observer.ts -> onInboxPullResponse):
    pullBatch = [signedPullReply];
    ackCursors = [{ channel: "/Alook#5620/other-chan", channelId: "ch_other", seq: 21 }];
    const pullRes = await h.proxy("POST", "/api/community/users/me/inbox/pull", { max: 20 });
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as { messages: Message[] };
    expect(pullJson.messages).toHaveLength(1);
    expect(pullJson.messages[0]!.content.replyTo).toEqual({ seq: "#9", sender: "" });

    await vi.waitFor(() => expect(h.clock.activeTimers()).toHaveLength(1));
    h.clock.setNow(10_000 + 2 * DEFAULT_REPLY_DELAY_MS);
    h.clock.activeTimers()[0]!.callback();
    await vi.waitFor(() => expect(h.replyDelayDeliveries()).toHaveLength(2));
    expect(h.replyDelayDeliveries()[1]!.text).toContain(buildReplyDelayReminderPrompt("/Alook#5620/other-chan"));
  });
});
