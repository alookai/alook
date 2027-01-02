import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentEvent,
  AgentSession,
  AgentSessionResult,
  BuiltinBackendId,
  BuiltinBackendSpecs,
} from "@alook/agent-driver";
import { createDaemon, type RunningDaemon } from "./create-daemon.js";
import type { AgentBackend as Driver } from "../drivers/index.js";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { FakeSocket, fakeDriver, taggedStubLogger } from "../test-utils/daemon-test-harness.js";
import { AUTH_WAKE_COOLDOWN_CEILING_MS, DIRECT_WAKE_PROBE_INTERVAL_MS } from "./wake-cooldown.js";

type TestSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
type TestEvent = AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>;

const DEFAULT_CFG = { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } } as const;
const CLEANUPS: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (CLEANUPS.length > 0) await CLEANUPS.pop()!();
});

interface MockMsg {
  channel: string;
  channelId: string;
  seq: number;
  sender: string;
  text: string;
}

interface CapturedTimer {
  delay: number;
  cb: () => void;
  cleared: boolean;
}

interface ControlledSession {
  agentId: string;
  isClone: boolean;
  voucher: string;
  prompts: Array<{ id: string; text: string; delivery: "prompt" | "steer" }>;
  completeTurn: () => void;
  failTurnUnauthorized: (commandId?: string) => void;
  returnCommand: (
    commandId: string,
    opts: { retryable: boolean; evidence?: "explicitly_rejected" | "unknown" },
  ) => void;
}

async function startLiveBlackBoxDaemon(opts?: {
  now?: () => number;
  forceHasMoreNextPull?: () => boolean;
  maxMessagesFirstPull?: number;
  beforeSessionOpen?: () => Promise<void>;
  onStartAttempt?: (info: { agentId: string; isClone: boolean; attempt: number }) =>
    | "normal"
    | "reject_eperm"
    | "fail_unauthorized";
  onBusySend?: (info: { commandId: string; text: string; callIndex: number }) =>
    | "accept"
    | "hold"
    | "return_retryable";
}) {
  const botId = "bot_liveness";
  const messages: MockMsg[] = [];
  const readSeq = new Map<string, number>();
  let pullCount = 0;
  let nextPullGate: Promise<void> | null = null;
  const keyFor = (ch: string) => ch.trim().toLowerCase();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url ?? "";
      const json = (payload: unknown) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };
      if (url.startsWith("/api/community/daemon/bots")) {
        return json({
          bots: [{
            id: botId,
            name: "LivenessBot",
            discriminator: "0001",
            ownerName: "gus",
            ownerDiscriminator: "1813",
            runtime: "codex",
          }],
        });
      }
      if (url.includes("/enroll-agent")) return json({ runnerKey: "rk_liveness" });
      if (url.startsWith("/api/community/daemon/follow")) return json({ follows: {} });
      if (url.startsWith("/api/community/daemon/im-triggers")) return json({ triggers: [] });
      if (url === "/api/community/users/me/inbox/pull") {
        const respond = () => {
          pullCount += 1;
          const unread = messages
            .filter((m) => m.seq > (readSeq.get(keyFor(m.channel)) ?? 0))
            .sort((a, b) => a.seq - b.seq);
          const limit = pullCount === 1 ? opts?.maxMessagesFirstPull : undefined;
          const page = limit !== undefined ? unread.slice(0, limit) : unread;
          const wire = page.map((m) => ({
            channel: m.channel,
            seq: `#${m.seq}`,
            sender: m.sender,
            content: { text: m.text },
            time: "2026-12-10T12:00:00Z",
          }));
          const ackCursors = [...page.reduce((acc, m) => {
            const k = keyFor(m.channel);
            const prev = acc.get(k);
            if (!prev || m.seq > prev.seq) acc.set(k, { channel: m.channel, channelId: m.channelId, seq: m.seq });
            return acc;
          }, new Map<string, { channel: string; channelId: string; seq: number }>()).values()];
          const ackApplied = body.ackPulled === true
            ? ackCursors.map((c) => {
              const k = keyFor(c.channel);
              if (c.seq > (readSeq.get(k) ?? 0)) readSeq.set(k, c.seq);
              return { channel: c.channel, seq: c.seq };
            })
            : [];
          json({
            messages: wire,
            hasMore: (opts?.forceHasMoreNextPull?.() ?? false) || unread.length > page.length,
            markedCount: 0,
            ...(ackCursors.length > 0 ? { ackCursors } : {}),
            ...(body.ackPulled === true ? { ackApplied, ackFailed: [] } : {}),
          });
        };
        if (nextPullGate) {
          const gate = nextPullGate;
          nextPullGate = null;
          void gate.then(respond);
        } else {
          respond();
        }
        return;
      }
      if (url === "/api/community/users/me/inbox/ack") {
        const cursors = Array.isArray(body.cursors) ? (body.cursors as Array<{ channel: string; seq: number }>) : [];
        for (const c of cursors) {
          const k = keyFor(c.channel);
          if (c.seq > (readSeq.get(k) ?? 0)) readSeq.set(k, c.seq);
        }
        return json({ ok: true, applied: cursors, failed: [] });
      }
      json({ ok: true });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const workdir = mkdtempSync(join(tmpdir(), "alook-liveness-e2e-"));
  mkdirSync(join(workdir, botId), { recursive: true });

  const sockets: FakeSocket[] = [];
  const sessions: ControlledSession[] = [];
  let startCountByAgent = new Map<string, number>();
  let busySendCount = 0;

  const daemon: RunningDaemon = await createDaemon({
    serverUrl,
    serverWsUrl: `${serverUrl.replace(/^http/, "ws")}/ws`,
    machineKey: "cmk_liveness",
    workingDirectoryBase: workdir,
    capabilities: ["send", "read"],
    runtimeReport: [
      { id: "codex", status: "healthy", version: "1.0.0" },
      { id: "claude", status: "healthy", version: "1.0.0" },
      { id: "cursor", status: "healthy", version: "1.0.0" },
    ],
    providerQuotaReader: async () => null,
    sessionSupportsBatchPreparation: true,
    ...(opts?.now ? { clockNow: opts.now } : {}),
    driverFor: (_agentId, cfg) => fakeDriver(cfg?.runtime ?? "codex") as unknown as Driver,
    webSocketFactory: (url: string) => {
      const sock = new FakeSocket(url);
      sockets.push(sock);
      return sock as never;
    },
    logger: taggedStubLogger(),
    sessionFactory: async ({ ctx, prepareDeliveryBatch }) => {
      await opts?.beforeSessionOpen?.();
      const isClone = Boolean(
        ctx.agentId.startsWith("clone:")
        || (ctx.workingDirectory ?? "").includes("local-clones"),
      );
      const attempt = (startCountByAgent.get(ctx.agentId) ?? 0) + 1;
      startCountByAgent.set(ctx.agentId, attempt);
      const sid = `si_${sessions.length + 1}`;
      const queue: TestEvent[] = [];
      const waiters: Array<(r: IteratorResult<TestEvent>) => void> = [];
      let closed = false;
      const emit = (ev: Record<string, unknown>) => {
        if (closed) return;
        const full = { sessionInstanceId: sid, ...ev } as unknown as TestEvent;
        const w = waiters.shift();
        if (w) w({ value: full, done: false });
        else queue.push(full);
      };
      const closeEv = () => {
        if (closed) return;
        closed = true;
        while (waiters.length > 0) waiters.shift()!({ value: undefined as never, done: true });
      };
      let resolveDone!: (r: AgentSessionResult) => void;
      const done = new Promise<AgentSessionResult>((r) => { resolveDone = r; });
      let state: "idle" | "running" | "closed" = "idle";
      let turnOrdinal = 0;
      let activeTurnId = "";
      let activeTurnCommandIds: string[] = [];
      let lastCommandId = "";
      const prompts: ControlledSession["prompts"] = [];
      const preparedTexts = new Map<string, string>();

      let voucher = "";
      if (ctx.credentialProxy) {
        const reg = ctx.credentialProxy.broker.mint(
          ctx.agentId,
          ctx.launchId ?? `l_${sessions.length}`,
          ["send", "read"],
          ctx.credentialProxy.runnerKey,
        );
        voucher = reg.voucher;
      }

      const handle: ControlledSession = {
        agentId: ctx.agentId,
        isClone,
        voucher,
        prompts,
        completeTurn: () => {
          if (state !== "running") return;
          const doneTurnId = activeTurnId;
          const doneCmdIds = [...activeTurnCommandIds];
          activeTurnCommandIds = [];
          state = "idle";
          emit({
            type: "turn_completed",
            turnId: doneTurnId,
            commandIds: doneCmdIds,
            result: { outcome: "completed" },
          });
          emit({
            type: "session_activity",
            observation: { activity: "idle", updatedAt: new Date().toISOString() },
          });
        },
        failTurnUnauthorized: (commandId) => {
          const cid = commandId ?? lastCommandId;
          state = "idle";
          emit({
            type: "command_failed",
            scope: "turn",
            commandId: cid,
            turnId: activeTurnId,
            error: { category: "runtime", code: "unauthorized", message: "401 unauthorized", retryable: false },
          });
          emit({ type: "session_activity", observation: { activity: "idle", updatedAt: new Date().toISOString() } });
        },
        returnCommand: (commandId, ret) => {
          emit({
            type: "command_returned",
            input: { commandId },
            reason: ret.retryable ? "turn_closing" : "explicit_reject",
            retryable: ret.retryable,
            evidence: ret.evidence ?? "explicitly_rejected",
          });
        },
      };

      const startMode = opts?.onStartAttempt?.({ agentId: ctx.agentId, isClone, attempt }) ?? "normal";
      const session = {
        backend: "codex" as const,
        sessionInstanceId: sid,
        events: {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
              if (closed) return Promise.resolve({ value: undefined as never, done: true });
              return new Promise<IteratorResult<TestEvent>>((r) => waiters.push(r));
            },
          }),
        },
        closed: done,
        snapshot: () => ({ backend: "codex" as const, state, sessionId: `bs_${sid}`, sessionInstanceId: sid }),
        start: async (input: { id: string; text: string }) => {
          if (startMode === "reject_eperm") {
            return {
              status: "rejected" as const,
              reason: "failed_to_start" as const,
              error: {
                category: "process" as const,
                code: "failed_to_start",
                message: "clone EPERM",
                retryable: false,
                details: { errno: "EPERM", stage: "spawn" },
              },
            };
          }
          const prepared = prepareDeliveryBatch
            ? [...(await prepareDeliveryBatch([input as never], { delivery: "prompt" }))]
            : [input];
          if (prepared.length === 0) return { status: "skipped" as const, commandId: input.id };
          const msg = prepared[0]!;
          turnOrdinal += 1;
          activeTurnId = `turn_${sid}_${turnOrdinal}`;
          activeTurnCommandIds = [msg.id];
          lastCommandId = msg.id;
          state = "running";
          prompts.push({ id: msg.id, text: msg.text, delivery: "prompt" });
          setImmediate(() => {
            emit({ type: "session_started", backendSessionId: `bs_${sid}` });
            emit({ type: "command_accepted", commandId: msg.id, turnId: activeTurnId, delivery: "prompt" });
            emit({ type: "turn_started", turnId: activeTurnId, commandIds: [msg.id] });
            emit({
              type: "session_activity",
              observation: { activity: "running", updatedAt: new Date().toISOString() },
            });
            if (startMode === "fail_unauthorized") {
              setImmediate(() => handle.failTurnUnauthorized(msg.id));
            }
          });
          return {
            status: "accepted" as const,
            delivery: "prompt" as const,
            commandId: msg.id,
            turnId: activeTurnId,
          };
        },
        send: async (input: { id: string; text: string }) => {
          const delivery = state === "running" ? "steer" : "prompt";
          const prepared = prepareDeliveryBatch
            ? [...(await prepareDeliveryBatch([input as never], { delivery }))]
            : [input];
          if (prepared.length === 0) return { status: "skipped" as const, commandId: input.id };
          const msg = prepared[0]!;
          preparedTexts.set(msg.id, msg.text);
          if (delivery === "prompt") {
            turnOrdinal += 1;
            activeTurnId = `turn_${sid}_${turnOrdinal}`;
            lastCommandId = msg.id;
            state = "running";
            prompts.push({ id: msg.id, text: msg.text, delivery: "prompt" });
            setImmediate(() => {
              emit({ type: "command_accepted", commandId: msg.id, turnId: activeTurnId, delivery: "prompt" });
              emit({ type: "turn_started", turnId: activeTurnId, commandIds: [msg.id] });
              emit({
                type: "session_activity",
                observation: { activity: "running", updatedAt: new Date().toISOString() },
              });
            });
            return {
              status: "accepted" as const,
              delivery: "prompt" as const,
              commandId: msg.id,
              turnId: activeTurnId,
            };
          }
          busySendCount += 1;
          const decision = opts?.onBusySend?.({
            commandId: msg.id,
            text: msg.text,
            callIndex: busySendCount,
          }) ?? "accept";
          lastCommandId = msg.id;
          prompts.push({ id: msg.id, text: msg.text, delivery: "steer" });
          if (decision === "accept") {
            activeTurnCommandIds.push(msg.id);
            setImmediate(() => {
              emit({ type: "command_accepted", commandId: msg.id, turnId: activeTurnId, delivery: "steer" });
            });
          } else if (decision === "return_retryable") {
            setImmediate(() => {
              handle.returnCommand(msg.id, { retryable: true });
            });
          }
          return { status: "accepted" as const, delivery: "steer" as const, commandId: msg.id, turnId: activeTurnId };
        },
        interrupt: async () => ({ status: "accepted" as const }),
        stop: async () => {
          state = "closed";
          emit({
            type: "session_closed",
            result: {
              outcome: "stopped",
              requested: true,
              exitCode: null,
              signal: null,
              backendSessionId: `bs_${sid}`,
              cleanup: { status: "released" },
            },
          });
          closeEv();
          resolveDone({
            outcome: "stopped",
            requested: true,
            exitCode: null,
            signal: null,
            backendSessionId: `bs_${sid}`,
            cleanup: { status: "released" },
          });
          return { status: "accepted" as const, requestId: `stop_${sid}` };
        },
      } as unknown as TestSession;

      sessions.push(handle);
      return session;
    },
  });

  CLEANUPS.push(async () => {
    await daemon.stop();
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(workdir, { recursive: true, force: true });
  });

  await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(0));
  const socket = sockets[0]!;
  socket.emit("open");
  await vi.waitFor(() => expect(socket.sent.some((f) => f.includes('"type":"ready"'))).toBe(true));

  const pushMsg = (
    channel: string,
    seq: number,
    text: string,
    extra?: { direct?: boolean; taskAutoUnblocked?: { taskSeq: number; remainingBlocked: boolean }; launchId?: string },
  ) => {
    messages.push({ channel, channelId: `ch_${channel}`, seq, sender: "@gus#1813", text });
    socket.emit("message", JSON.stringify({
      type: "agent:wake",
      agentId: botId,
      launchId: extra?.launchId ?? `l_${seq}`,
      config: DEFAULT_CFG,
      unreadNotice: {
        kind: "unread_notice",
        channel,
        latestSeq: seq,
        ...(extra?.direct !== undefined ? { direct: extra.direct } : {}),
        ...(extra?.taskAutoUnblocked ? { taskAutoUnblocked: extra.taskAutoUnblocked } : {}),
      },
    }));
  };

  const pushEvent = (launchId: string, prompt: string) => {
    socket.emit("message", JSON.stringify({
      type: "agent:event",
      agentId: botId,
      launchId,
      config: DEFAULT_CFG,
      prompt,
    }));
  };

  const holdNextPull = () => {
    let release!: () => void;
    nextPullGate = new Promise<void>((r) => { release = r; });
    return release;
  };

  const voucherOf = (s: ControlledSession) => s.voucher;
  const allMainPrompts = () => sessions.filter((s) => !s.isClone).flatMap((s) => s.prompts);
  const latestMainSession = () => sessions.filter((s) => !s.isClone).at(-1)!;
  const waitRunning = () =>
    vi.waitFor(() => {
      const hasRunning = socket.sent.some(
        (f) => f.includes('"type":"agent_activity"') && f.includes('"state":"running"'),
      );
      expect(hasRunning).toBe(true);
    });

  return {
    botId,
    daemon,
    socket,
    sessions,
    pushMsg,
    pushEvent,
    holdNextPull,
    voucherOf,
    allMainPrompts,
    latestMainSession,
    waitRunning,
  };
}

function captureLongTimers(minDelayMs = 60_000): CapturedTimer[] {
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const captured: CapturedTimer[] = [];
  const byToken = new Map<unknown, CapturedTimer>();

  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    cb: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (typeof delay === "number" && delay >= minDelayMs) {
      const entry: CapturedTimer = { delay, cb: () => cb(...args), cleared: false };
      captured.push(entry);
      const tok = { __capturedTimerId: captured.length } as unknown as ReturnType<typeof setTimeout>;
      byToken.set(tok, entry);
      return tok;
    }
    return realSetTimeout(cb, delay, ...args);
  }) as typeof setTimeout);

  vi.spyOn(globalThis, "clearTimeout").mockImplementation(((tok?: ReturnType<typeof setTimeout>) => {
    const entry = byToken.get(tok);
    if (entry) {
      entry.cleared = true;
      return;
    }
    realClearTimeout(tok);
  }) as typeof clearTimeout);

  return captured;
}

const DIRECT_KINDS = [
  {
    label: "@mention (direct: true)",
    channel: "/Alook#5620/gus-infra",
    extra: (_seq: number) => ({ direct: true }),
  },
  {
    label: "1:1 owner DM (direct: false)",
    channel: "/.dm/gus#1813",
    extra: (_seq: number) => ({ direct: false }),
  },
  {
    label: "taskAutoUnblocked (direct: false)",
    channel: "/Alook#5620/tasks",
    extra: (seq: number) => ({ direct: false, taskAutoUnblocked: { taskSeq: seq, remainingBlocked: false } }),
  },
] as const;

describe("Invariant 1 (Black-Box createDaemon): Direct-Owner Wake Liveness Contract Suite", () => {
  it.each(DIRECT_KINDS)(
    "Interleaving 1 (P0-1 + P1-2): busy + deferred ambient + live proxy CLI inbox pull + 3 consecutive $label wakes steer immediately",
    async ({ channel, extra }) => {
      const h = await startLiveBlackBoxDaemon();
      h.pushMsg("/.dm/gus#1813", 1, "start long turn", { direct: true });
      await vi.waitFor(() => expect(h.sessions[0]?.prompts).toHaveLength(1));
      await h.waitRunning();
      const main = h.sessions[0]!;

      // Ambient wake defers onto next_turn while Turn 1 is active.
      h.pushMsg("/Alook#5620/general", 10, "ambient chatter", { direct: false });
      await new Promise((r) => setTimeout(r, 30));
      expect(main.prompts).toHaveLength(1);

      // Mid-turn CLI `inbox pull` via real HTTP CredentialProxy (no launchId) MUST NOT clear inFlightDeferred!
      const pullRes = await fetch(`${h.daemon.proxyUrl}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${h.voucherOf(main)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ max: 20 }),
      });
      expect(pullRes.status).toBe(200);

      // 3 consecutive urgent wakes MUST all steer mid-turn immediately without waiting for completeTurn()!
      for (const [idx, seq] of ([11, 12, 13] as const).entries()) {
        h.pushMsg(channel, seq, `urgent-${seq}`, extra(seq));
        await vi.waitFor(() => expect(main.prompts).toHaveLength(2 + idx));
        expect(main.prompts.at(-1)?.delivery).toBe("steer");
        expect(main.prompts.at(-1)?.text).toContain(`urgent-${seq}`);
      }
    },
  );

  it.each(DIRECT_KINDS)(
    "Interleaving 2 (P0-3 + R1 P1-2): truncated waitingForPullLaunchId + in-flight pull race lets genuinely newer $label punch through immediately",
    async ({ channel, extra }) => {
      let truncatedNext = false;
      const h = await startLiveBlackBoxDaemon({
        forceHasMoreNextPull: () => {
          const val = truncatedNext;
          truncatedNext = false;
          return val;
        },
      });
      h.pushMsg("/.dm/gus#1813", 1, "root turn", { direct: true });
      await vi.waitFor(() => expect(h.sessions[0]?.prompts).toHaveLength(1));
      await h.waitRunning();
      const main = h.sessions[0]!;

      // Steer #1 returns hasMore:true -> arms waitingForPullLaunchId.
      truncatedNext = true;
      h.pushMsg("/Alook#5620/gus-infra", 20, "truncated-steer", { direct: true });
      await vi.waitFor(() => expect(main.prompts).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 20));

      // Ambient wake stays suppressed behind waitingForPullLaunchId.
      h.pushMsg("/Alook#5620/gus-infra", 21, "ambient-suppressed", { direct: false });
      await new Promise((r) => setTimeout(r, 30));
      expect(main.prompts).toHaveLength(2);

      // Direct owner wake punches through waitingForPullLaunchId immediately!
      h.pushMsg(channel, 22, "punch-through-22", extra(22));
      await vi.waitFor(() => expect(main.prompts).toHaveLength(3));
      expect(main.prompts[2]!.text).toContain("punch-through-22");

      // R1 P1-2 race: hold pull response on a truncated steer, inject urgent wake BEFORE pull settles!
      truncatedNext = true;
      const releasePull = h.holdNextPull();
      h.pushMsg("/Alook#5620/gus-infra", 23, "in-flight-truncated-23", { direct: true });
      await new Promise((r) => setTimeout(r, 25));
      h.pushMsg(channel, 24, "race-urgent-24", extra(24));
      await new Promise((r) => setTimeout(r, 25));
      releasePull();
      await vi.waitFor(() => expect(main.prompts.some((p) => p.text.includes("race-urgent-24"))).toBe(true));
    },
  );

  it.each(DIRECT_KINDS)(
    "Interleaving 3 (P1-3): returned non-unread agent:event FIFO barrier lets $label steer mid-turn while preserving FIFO for events on turn_end",
    async ({ channel, extra }) => {
      const h = await startLiveBlackBoxDaemon({
        onBusySend: ({ text }) => (text.includes("scheduled-ev-1") ? "return_retryable" : "accept"),
      });
      h.pushMsg("/.dm/gus#1813", 1, "root turn", { direct: true });
      await vi.waitFor(() => expect(h.sessions[0]?.prompts).toHaveLength(1));
      await h.waitRunning();
      const main = h.sessions[0]!;

      // Inject non-unread agent:event #1 -> retryably returned -> forms returned FIFO barrier in agent.inbox.
      h.pushEvent("ev_barrier_1", "scheduled-ev-1");
      await vi.waitFor(() => expect(main.prompts).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 25));
      // Inject 2nd non-unread agent:event -> queues strictly behind ev_barrier_1.
      h.pushEvent("ev_barrier_2", "scheduled-ev-2");
      await new Promise((r) => setTimeout(r, 25));
      expect(main.prompts).toHaveLength(2);

      // Urgent owner wake MUST steer immediately ahead of the non-unread FIFO barrier!
      h.pushMsg(channel, 30, "urgent-over-barrier", extra(30));
      await vi.waitFor(() => expect(main.prompts).toHaveLength(3));
      expect(main.prompts[2]!.delivery).toBe("steer");
      expect(main.prompts[2]!.text).toContain("urgent-over-barrier");

      // Completing Turn 1 drains ev_barrier_1 then ev_barrier_2 in strict FIFO order!
      main.completeTurn();
      await vi.waitFor(() => expect(main.prompts).toHaveLength(5));
      expect(main.prompts[3]!.delivery).toBe("prompt");
      expect(main.prompts[3]!.text).toContain("scheduled-ev-1");
      expect(main.prompts[4]!.text).toContain("scheduled-ev-2");
    },
  );

  it(
    "Interleaving 4 (P0-2 + R1 P2-2 + R1 P1-1): 6h auth cooldown auto-probes direct DM at 5m, avoids 0ms loop on 3rd failure, and preserves 5m + taskAutoUnblocked across ambient merges",
    async () => {
      let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
      const timers = captureLongTimers(60_000);
      const h = await startLiveBlackBoxDaemon({ now: () => nowMs });

      // Start Turn 1 and hit real command_failed(unauthorized) -> arms 6h auth cooldown.
      h.pushMsg("/.dm/gus#1813", 1, "turn-1-auth-fail", { direct: true });
      await vi.waitFor(() => expect(h.allMainPrompts()).toHaveLength(1));
      await h.waitRunning();
      h.latestMainSession().failTurnUnauthorized();
      await new Promise((r) => setTimeout(r, 40));

      // 1st direct DM probe penetrates 6h cooldown immediately and fails auth again (#2).
      h.pushMsg("/.dm/gus#1813", 2, "probe-1", { direct: true });
      await vi.waitFor(() => expect(h.allMainPrompts()).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 20));
      h.latestMainSession().failTurnUnauthorized();
      await new Promise((r) => setTimeout(r, 40));

      // 20s later, 2nd direct DM arrives -> MUST be paced to 5m - 20s (NOT 6h!).
      nowMs += 20_000;
      const beforePacedCount = timers.length;
      h.pushMsg("/.dm/gus#1813", 3, "probe-2-auto", { direct: true });
      await vi.waitFor(() => expect(timers.length).toBeGreaterThan(beforePacedCount));
      const pacedTimer = timers.at(-1)!;
      expect(pacedTimer.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 20_000);
      expect(pacedTimer.delay).toBeLessThan(AUTH_WAKE_COOLDOWN_CEILING_MS);
      expect(h.allMainPrompts()).toHaveLength(2);

      // Advance clock to T0 + 5m and fire timer -> DM #2 auto-probes with ZERO human nudge!
      nowMs += DIRECT_WAKE_PROBE_INTERVAL_MS - 20_000;
      pacedTimer.cb();
      await vi.waitFor(() => expect(h.allMainPrompts()).toHaveLength(3));
      expect(h.allMainPrompts()[2]!.text).toContain("probe-2-auto");

      // Probe fails again (#3) -> MUST NOT spawn a 0ms retry loop!
      await new Promise((r) => setTimeout(r, 20));
      h.latestMainSession().failTurnUnauthorized();
      await new Promise((r) => setTimeout(r, 40));
      expect(h.allMainPrompts()).toHaveLength(3);

      // Merge test: ambient first (6h), then taskAutoUnblocked on /tasks (tightens to 5m), then ambient on /general (keeps 5m!).
      nowMs += 10_000;
      h.pushMsg("/Alook#5620/general", 4, "ambient-before", { direct: false });
      await new Promise((r) => setTimeout(r, 25));
      const tAmbient = timers.at(-1)!;
      expect(tAmbient.delay).toBeGreaterThan(DIRECT_WAKE_PROBE_INTERVAL_MS);

      h.pushMsg("/Alook#5620/tasks", 5, "task-unblocked-5", {
        direct: false,
        taskAutoUnblocked: { taskSeq: 5, remainingBlocked: false },
      });
      await vi.waitFor(() => expect(timers.at(-1)!.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 10_000));

      // Subsequent ambient chatter MUST NOT push timer back to 6h!
      h.pushMsg("/Alook#5620/general", 6, "ambient-after", { direct: false });
      await new Promise((r) => setTimeout(r, 25));
      const tAfterAmbient = timers.at(-1)!;
      expect(tAfterAmbient.cleared).toBe(false);
      expect(tAfterAmbient.delay).toBe(DIRECT_WAKE_PROBE_INTERVAL_MS - 10_000);

      // Advance to T0 + 10m and fire -> bot wakes with task-unblocked-5!
      nowMs += DIRECT_WAKE_PROBE_INTERVAL_MS - 10_000;
      tAfterAmbient.cb();
      await vi.waitFor(() => expect(h.allMainPrompts()).toHaveLength(4));
      expect(h.allMainPrompts()[3]!.text).toContain("task-unblocked-5");
    },
  );

  it(
    "Interleaving 5 (P1-1 + R1 P1-3 + R1 P2-1): real local clone spawn EPERM + mid-turn unauthorized failures never arm main-bot cooldown",
    async () => {
      let cloneStarts = 0;
      const h = await startLiveBlackBoxDaemon({
        onStartAttempt: ({ isClone }) => {
          if (!isClone) return "normal";
          cloneStarts += 1;
          return cloneStarts === 1 ? "reject_eperm" : "fail_unauthorized";
        },
      });
      // Establish main bot session & complete Turn 1 so main bot is idle.
      h.pushMsg("/.dm/gus#1813", 1, "boot main", { direct: true });
      await vi.waitFor(() => expect(h.sessions[0]?.prompts).toHaveLength(1));
      await h.waitRunning();
      const main = h.sessions[0]!;
      main.completeTurn();
      await new Promise((r) => setTimeout(r, 30));

      // Main bot creates two real local clones via live HTTP CredentialProxy:
      // clone 1 fails spawn with definitive EPERM; clone 2 (non-pooled cursor -> agentScopeKey) fails mid-turn 401.
      const api = createProxyServerApi({ proxyUrl: h.daemon.proxyUrl, voucher: h.voucherOf(main) });
      const createClone = async (purpose: string, backend: "claude" | "cursor") => {
        const res = await fetch(`${h.daemon.proxyUrl}/__alook/local/clones`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${h.voucherOf(main)}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ purpose, backend }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as { handle: string };
      };
      const clone1 = await createClone("Spawn EPERM clone", "claude");
      const clone2 = await createClone("Mid-turn 401 non-pooled clone", "cursor");

      await api.send({ agentId: "", channel: "/.local/clones", content: { text: "Clone thread" } });
      await api.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${clone1.handle} attempt 1` } });
      await api.send({ agentId: "", channel: "/.local/clones/#1", content: { text: `@${clone2.handle} attempt 2` } });
      await vi.waitFor(() => expect(cloneStarts).toBeGreaterThanOrEqual(2));
      // Drain the local clone failure notification delivered to main so main is idle again.
      await vi.waitFor(() => expect(main.prompts.some((p) => p.text.includes("clone EPERM"))).toBe(true));
      await new Promise((r) => setTimeout(r, 30));
      main.completeTurn();
      await new Promise((r) => setTimeout(r, 30));

      // Ambient (direct: false) WS wake for main bot MUST wake immediately with ZERO cooldown armed!
      h.pushMsg("/Alook#5620/general", 2, "ambient-main-healthy", { direct: false });
      await vi.waitFor(() => expect(main.prompts.some((p) => p.text.includes("ambient-main-healthy"))).toBe(true));
    },
  );

  it(
    "Interleaving 6 (D-P1-2): non-retryable steer command_returned while turn active flushes newer urgent wake immediately, and retryable return recovers on idle",
    async () => {
      let holdNextSteer = false;
      const h = await startLiveBlackBoxDaemon({
        onBusySend: () => {
          if (holdNextSteer) {
            holdNextSteer = false;
            return "hold";
          }
          return "accept";
        },
      });
      h.pushMsg("/.dm/gus#1813", 1, "root turn", { direct: true });
      await vi.waitFor(() => expect(h.sessions[0]?.prompts).toHaveLength(1));
      await h.waitRunning();
      const main = h.sessions[0]!;

      // Steer #1 is held unaccepted while Turn 1 is active; urgent DM #2 arrives while #1 is in-flight.
      holdNextSteer = true;
      h.pushMsg("/.dm/gus#1813", 50, "steer-50-nonretryable", { direct: true });
      await vi.waitFor(() => expect(main.prompts).toHaveLength(2));
      const steer50CmdId = main.prompts[1]!.id;

      h.pushMsg("/.dm/gus#1813", 51, "urgent-51-must-flush", { direct: true });
      await new Promise((r) => setTimeout(r, 25));
      expect(main.prompts).toHaveLength(2);

      // Steer #1 returns NON-RETRYABLE while Turn 1 is STILL active -> urgent #51 MUST flush immediately!
      main.returnCommand(steer50CmdId, { retryable: false, evidence: "explicitly_rejected" });
      await vi.waitFor(() => expect(main.prompts).toHaveLength(3));
      expect(main.prompts[2]!.delivery).toBe("steer");
      expect(main.prompts[2]!.text).toContain("urgent-51-must-flush");

      // Retryable steer return stays deferred until idle, then recovers cleanly on completeTurn().
      holdNextSteer = true;
      h.pushMsg("/.dm/gus#1813", 52, "steer-52-retryable", { direct: true });
      await vi.waitFor(() => expect(main.prompts).toHaveLength(4));
      const steer52CmdId = main.prompts[3]!.id;
      main.returnCommand(steer52CmdId, { retryable: true });
      await new Promise((r) => setTimeout(r, 25));
      expect(main.prompts).toHaveLength(4);

      main.completeTurn();
      await vi.waitFor(() => expect(main.prompts).toHaveLength(5));
      expect(main.prompts[4]!.delivery).toBe("prompt");
      expect(main.prompts[4]!.text).toContain("steer-52-retryable");
    },
  );

  it(
    "Interleaving 7 (R2 P1): urgent DM W2 arriving BEFORE beginInboxPull on a truncated cold wake W1 flushes immediately on accept",
    async () => {
      let releaseOpen!: () => void;
      let openEntered!: () => void;
      const enteredP = new Promise<void>((r) => { openEntered = r; });
      const openGate = new Promise<void>((r) => { releaseOpen = r; });
      let gatedOnce = false;
      const h = await startLiveBlackBoxDaemon({
        maxMessagesFirstPull: 1,
        beforeSessionOpen: async () => {
          if (!gatedOnce) {
            gatedOnce = true;
            openEntered();
            await openGate;
          }
        },
      });
      // W1 triggers cold spawn; hold sessionFactory BEFORE prepareDeliveryBatch/beginInboxPull!
      h.pushMsg("/Alook#5620/general", 70, "cold-truncated-w1", { direct: false });
      await enteredP;
      // Inject urgent DM W2 BEFORE W1's beginInboxPull even executes!
      h.pushMsg("/.dm/gus#1813", 71, "urgent-dm-before-pull", { direct: true });
      await new Promise((r) => setTimeout(r, 25));
      releaseOpen();

      // W1 pulls only msg #70 (truncated, hasMore:true), then recordAccepted MUST immediately flush W2 as a mid-turn steer!
      await vi.waitFor(() =>
        expect(h.allMainPrompts().some((p) => p.text.includes("urgent-dm-before-pull"))).toBe(true),
      );
      expect(h.allMainPrompts()[0]!.text).toContain("cold-truncated-w1");
      expect(h.allMainPrompts()[0]!.text).not.toContain("urgent-dm-before-pull");
      expect(h.allMainPrompts()[1]!.delivery).toBe("steer");
    },
  );
});
