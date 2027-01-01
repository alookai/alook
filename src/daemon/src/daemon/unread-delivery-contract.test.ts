import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentMessage, AgentSession, AgentSessionResult, BuiltinBackendId, BuiltinBackendSpecs } from "@alook/agent-driver";
import { createDaemon, type RunningDaemon } from "./create-daemon.js";
import type { AgentBackend as Driver } from "../drivers/index.js";
import { FakeSocket, fakeDriver, taggedStubLogger } from "../test-utils/daemon-test-harness.js";

type TestSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
type TestEvent = AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>;

const DEFAULT_CFG = { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } } as const;

interface MockServerMessage {
  channel: string;
  channelId: string;
  seq: number;
  sender: string;
  text: string;
}

interface MockAlookServer {
  url: string;
  addMessage: (msg: MockServerMessage) => void;
  deleteMessage: (channel: string, seq: number) => void;
  readSeq: (channel: string) => number;
  setReadSeq: (channel: string, seq: number) => void;
  holdNextPullResponse: () => () => void;
  ackRequests: Array<Record<string, unknown>>;
  pullRequests: Array<Record<string, unknown>>;
  pullAcceptEncodings: Array<string | undefined>;
  sendRequests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

function sendJson(res: http.ServerResponse, payload: unknown, gzip = false): void {
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  if (gzip) {
    const compressed = gzipSync(raw);
    res.writeHead(200, {
      "content-type": "application/json",
      "content-encoding": "gzip",
      "content-length": String(compressed.byteLength),
    });
    res.end(compressed);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(raw);
}

async function startMockAlookServer(
  botId: string,
  extraBotIds: string[] = [],
  serverOpts: {
    ignoreAckPulled?: boolean;
    ignoreMaxBytes?: boolean;
    failAckChannels?: ReadonlySet<string>;
    gzipPullResponses?: boolean;
  } = {},
): Promise<MockAlookServer> {
  const allBotIds = [botId, ...extraBotIds];
  const messages: MockServerMessage[] = [];
  const readState = new Map<string, number>();
  const readStateById = new Map<string, number>();
  const ackRequests: Array<Record<string, unknown>> = [];
  const pullRequests: Array<Record<string, unknown>> = [];
  const pullAcceptEncodings: Array<string | undefined> = [];
  const sendRequests: Array<Record<string, unknown>> = [];
  let nextPullGate: Promise<void> | null = null;

  const keyFor = (channel: string) => channel.trim().toLowerCase();
  const readWatermark = (channel: string, channelId?: string) =>
    Math.max(readState.get(keyFor(channel)) ?? 0, channelId ? (readStateById.get(channelId) ?? 0) : 0);
  const bump = (cursors: Array<{ channel: string; channelId?: string; seq: number }>) => {
    const applied: Array<{ channel: string; seq: number }> = [];
    for (const c of cursors) {
      const k = keyFor(c.channel);
      if (c.seq > (readState.get(k) ?? 0)) readState.set(k, c.seq);
      if (c.channelId && c.seq > (readStateById.get(c.channelId) ?? 0)) readStateById.set(c.channelId, c.seq);
      applied.push({ channel: c.channel, seq: c.seq });
    }
    return { ok: true, applied, failed: [] };
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const url = req.url ?? "";

      if (url.startsWith("/api/community/daemon/bots")) {
        sendJson(res, {
          bots: allBotIds.map((id, idx) => ({
            id,
            name: idx === 0 ? "ContractBot" : `ContractBot${idx + 1}`,
            discriminator: String(idx + 1).padStart(4, "0"),
            runtime: "codex",
          })),
        });
        return;
      }
      if (url.includes("/enroll-agent")) {
        const enrolledId = typeof body.agentId === "string" ? body.agentId : botId;
        sendJson(res, { runnerKey: `rk_${enrolledId}` });
        return;
      }
      if (url.startsWith("/api/community/daemon/follow")) {
        sendJson(res, { follows: {} });
        return;
      }
      if (url.startsWith("/api/community/daemon/im-triggers")) {
        sendJson(res, { triggers: [] });
        return;
      }
      if (url === "/api/community/users/me/inbox/ack") {
        ackRequests.push(body);
        const cursors = Array.isArray(body.cursors) ? body.cursors as Array<{ channel: string; seq: number }> : [];
        sendJson(res, bump(cursors));
        return;
      }
      if (url === "/api/community/users/me/inbox/pull") {
        pullRequests.push(body);
        pullAcceptEncodings.push(req.headers["accept-encoding"]);
        const respondPull = () => {
          const preCursors = Array.isArray(body.ackCursors) ? body.ackCursors as Array<{ channel: string; channelId?: string; seq: number }> : [];
          const preApplied = preCursors.length > 0 ? bump(preCursors).applied : [];
          const max = typeof body.max === "number" ? body.max : 200;
          const maxBytes = !serverOpts.ignoreMaxBytes && typeof body.maxBytes === "number" ? body.maxBytes : undefined;
          const unread = messages
            .filter((m) => m.seq > readWatermark(m.channel, m.channelId))
            .sort((a, b) => a.seq - b.seq);
          let hasMore = unread.length > max;
          let page = unread.slice(0, max);
          let wireMessages = page.map((m) => ({ channel: m.channel, seq: `#${m.seq}`, sender: m.sender, content: { text: m.text }, time: "2026-12-10T12:00:00Z" }));
          if (maxBytes !== undefined && wireMessages.length > 0) {
            let totalBytes = 0;
            let fitted = 0;
            for (const msg of wireMessages) {
              const lineBytes = Buffer.byteLength(JSON.stringify(msg), "utf8") + (fitted > 0 ? 1 : 0);
              if (totalBytes + lineBytes > maxBytes) break;
              totalBytes += lineBytes;
              fitted += 1;
            }
            if (fitted < wireMessages.length) {
              hasMore = true;
              page = page.slice(0, fitted);
              wireMessages = wireMessages.slice(0, fitted);
            }
          }
          const cursorByChannel = new Map<string, { channel: string; channelId: string; seq: number }>();
          for (const m of page) {
            const prev = cursorByChannel.get(keyFor(m.channel));
            if (!prev || m.seq > prev.seq) {
              cursorByChannel.set(keyFor(m.channel), { channel: m.channel, channelId: m.channelId, seq: m.seq });
            }
          }
          const ackCursors = [...cursorByChannel.values()];
          const shouldAckPulled = !serverOpts.ignoreAckPulled && body.ackPulled === true;
          const isFailedCh = (c: { channel: string }) => Boolean(serverOpts.failAckChannels?.has(keyFor(c.channel)));
          const okAckCursors = ackCursors.filter((c) => !isFailedCh(c));
          const failedAckCursors = ackCursors.filter(isFailedCh).map((c) => ({ ...c, code: "transient_error", error: "transient ack failure" }));
          const postApplied = shouldAckPulled && okAckCursors.length > 0 ? bump(okAckCursors).applied : [];
          const mergedApplied = new Map<string, { channel: string; seq: number }>();
          for (const item of [...preApplied, ...postApplied]) {
            const k = keyFor(item.channel);
            const prev = mergedApplied.get(k);
            if (!prev || item.seq > prev.seq) mergedApplied.set(k, item);
          }
          sendJson(res, {
            messages: wireMessages,
            hasMore,
            markedCount: 0,
            ...(ackCursors.length > 0 ? { ackCursors } : {}),
            ...(preCursors.length > 0 || shouldAckPulled
              ? { ackApplied: [...mergedApplied.values()], ackFailed: failedAckCursors }
              : {}),
          }, serverOpts.gzipPullResponses === true);
        };
        if (nextPullGate) {
          const gate = nextPullGate;
          nextPullGate = null;
          void gate.then(respondPull);
        } else {
          respondPull();
        }
        return;
      }
      if (url === "/api/community/channels/resolve/messages") {
        sendRequests.push(body);
        const targetChannel = String(body.channel ?? "");
        const targetKey = keyFor(targetChannel);
        const cursors = Array.isArray(body.ackCursors)
          ? (body.ackCursors as Array<{ channel: string; channelId?: string; seq: number }>)
          : [];
        const targetAckSeq = cursors
          .filter((c) => keyFor(c.channel) === targetKey)
          .reduce((max, c) => Math.max(max, c.seq), 0);
        const latestSeq = messages
          .filter((m) => keyFor(m.channel) === targetKey)
          .reduce((max, m) => Math.max(max, m.seq), 0);
        const seen = Math.max(readState.get(targetKey) ?? 0, targetAckSeq);
        if (latestSeq > seen) {
          sendJson(res, { state: "blocked", reason: "unaligned", unreadCount: latestSeq - seen, latestSeq });
          return;
        }
        const newSeq = latestSeq + 1;
        readState.set(targetKey, newSeq);
        const applied = cursors.length > 0 ? bump(cursors).applied : [];
        sendJson(res, {
          state: "sent",
          message: {
            channel: targetChannel,
            seq: `#${newSeq}`,
            sender: "@ContractBot#0001",
            content: body.content ?? { text: "" },
            time: "2026-12-10T12:00:01Z",
          },
          ...(cursors.length > 0 ? { ackApplied: applied } : {}),
        });
        return;
      }
      sendJson(res, { attempted: 0 });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    addMessage: (msg) => { messages.push(msg); },
    deleteMessage: (channel, seq) => {
      const k = keyFor(channel);
      const idx = messages.findIndex((m) => keyFor(m.channel) === k && m.seq === seq);
      if (idx !== -1) messages.splice(idx, 1);
    },
    readSeq: (channel) => {
      const matching = messages.find((m) => keyFor(m.channel) === keyFor(channel));
      return readWatermark(channel, matching?.channelId);
    },
    setReadSeq: (channel, seq) => { readState.set(keyFor(channel), seq); },
    holdNextPullResponse: () => {
      let release!: () => void;
      nextPullGate = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
    ackRequests,
    pullRequests,
    pullAcceptEncodings,
    sendRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface ControlledSessionHandle {
  agentId: string;
  sessionId: string;
  resumeSessionId: string | null;
  deliveredPrompts: Array<{ id: string; text: string; delivery: "prompt" | "steer" }>;
  queuedSteers: AgentMessage[];
  completeTurn: () => Promise<void>;
  failTurn: () => Promise<void>;
  crash: () => Promise<void>;
  interruptThenCrash: () => Promise<void>;
  emitStaleAccepted: (commandId: string) => Promise<void>;
  drainQueuedNextTurn: () => Promise<void>;
  returnLastCommand: (opts: { retryable: boolean; evidence?: "explicitly_rejected" | "unknown" }) => Promise<void>;
}

interface ContractHarness {
  botId: string;
  workdir: string;
  server: MockAlookServer;
  daemon: RunningDaemon;
  socket: FakeSocket;
  voucher: (forBotId?: string) => string;
  sessions: ControlledSessionHandle[];
  releaseDeferredOpen: () => void;
  releaseDeferredStop: () => void;
  releaseDeferredSendReject: () => void;
  waitDeferredOpenEntered: () => Promise<void>;
  waitDeferredStopEntered: () => Promise<void>;
  waitDeferredSendRejectEntered: () => Promise<void>;
  wake: (
    channel: string,
    latestSeq: number,
    launchId: string,
    forBotId?: string,
    extra?: { sessionId?: string; config?: Record<string, unknown>; direct?: boolean },
  ) => void;
  sendViaProxy: (body: Record<string, unknown>, forBotId?: string) => Promise<{ status: number; json: Record<string, unknown> }>;
  pullViaProxy: (body: Record<string, unknown>, forBotId?: string) => Promise<{ status: number; json: Record<string, unknown> }>;
  commitViaProxy: (body: Record<string, unknown>) => Promise<{ status: number; json: Record<string, unknown> }>;
  cleanup: () => Promise<void>;
}

interface HarnessOptions {
  extraBotIds?: string[];
  sessionSupportsBatchPreparation?: boolean;
  /** When true, busy sends queue into `queuedSteers` instead of immediate mid-turn steer. */
  queueBusyDeliveries?: boolean;
  /** Optional hook to reject a specific delivery index before `command_accepted`. */
  rejectBeforeAcceptAt?: (deliveryIndex: number) => boolean;
  /** Optional hook to reject `session.send()` at a turn boundary BEFORE `prepareDeliveryBatch` runs. */
  rejectSendBeforePrepareAt?: (sendIndex: number) => boolean;
  /** When true, hold the first `sessionFactory` open promise until `releaseDeferredOpen()` is called. */
  deferFirstOpen?: boolean;
  /** When true, hold the first `session.stop()` in `"stopping"` state until `releaseDeferredStop()` is called. */
  deferFirstStop?: boolean;
  /** When true, hold the first `session.send()` until `releaseDeferredSendReject()` then reject with turn-boundary cancellation. */
  deferFirstSendReject?: boolean;
  /** When true, defer `command_accepted` on delivery 0 until `emitStaleAccepted` is called. */
  holdFirstAccepted?: boolean;
  /** When true, the first `sessionFactory` call rejects asynchronously (`failedOpen`). */
  failOpenOnce?: boolean;
  /** When true, the first `session.start` rejects with `failed_to_start` (`retryable: true`). */
  failStartRetryableOnce?: boolean;
  /** When true, the first `session.send` rejects with non-close `delivery_failed` (`inputFailure: false`). */
  failSendNonCloseOnce?: boolean;
  /** When true, the first busy `session.send` emits retryable `command_failed` (`scope: "input"`, `delivery_failed`, `retryable: true`). */
  failBusySteerRetryableOnce?: boolean;
  /** When true, the first `session.send` rejects with `{ status: "rejected", reason: "closed" }` and crashes S1 (non-owner lane crash race). */
  failSendClosedCrashOnce?: boolean;
  /** Simulate an older server that ignores `ackPulled: true` on `POST /me/inbox/pull`. */
  ignoreAckPulled?: boolean;
  /** Simulate a current server that honors `ackPulled: true` but ignores `maxBytes`. */
  ignoreMaxBytes?: boolean;
  /** Simulate partial transient `ackFailed` for specific lowercased channel refs during `ackPulled: true`. */
  failAckChannels?: ReadonlySet<string>;
  /** Compress `POST /me/inbox/pull` responses with gzip (simulating self-hosted reverse proxy #3164). */
  gzipPullResponses?: boolean;
  /** Route JIT inbox pulls through `proxy.fetchUpstream()` matching production `daemon-runner.ts`. */
  useProxyUpstreamPool?: boolean;
}

function makeTurnBoundaryRejection(message: string) {
  return {
    status: "rejected" as const,
    reason: "turn_completed_before_command_acceptance",
    error: {
      category: "cancelled" as const,
      code: "turn_completed_before_command_acceptance",
      message,
      retryable: true,
    },
  };
}

function createDeferredGate(enabled?: boolean): {
  gate: Promise<void> | null;
  entered: Promise<void>;
  enter: () => void;
  release: () => void;
} {
  let enterFn: (() => void) | null = null;
  let releaseFn: (() => void) | null = null;
  const entered = enabled ? new Promise<void>((resolve) => { enterFn = resolve; }) : Promise.resolve();
  const gate = enabled ? new Promise<void>((resolve) => { releaseFn = resolve; }) : null;
  return {
    gate,
    entered,
    enter: () => { enterFn?.(); },
    release: () => { releaseFn?.(); },
  };
}

async function createContractHarness(opts: HarnessOptions = {}): Promise<ContractHarness> {
  const botId = "bot_contract";
  const extraBotIds = opts.extraBotIds ?? [];
  const server = await startMockAlookServer(botId, extraBotIds, {
    ignoreAckPulled: opts.ignoreAckPulled,
    ignoreMaxBytes: opts.ignoreMaxBytes,
    failAckChannels: opts.failAckChannels,
    gzipPullResponses: opts.gzipPullResponses,
  });
  const workingDirectoryBase = mkdtempSync(join(tmpdir(), "alook-unread-contract-"));
  for (const id of [botId, ...extraBotIds]) {
    mkdirSync(join(workingDirectoryBase, id), { recursive: true });
  }

  const sockets: FakeSocket[] = [];
  const sessions: ControlledSessionHandle[] = [];
  let latestVoucher = "";
  const vouchersByBot = new Map<string, string>();
  let globalDeliveryCount = 0;
  let globalSendCount = 0;
  let openAttempts = 0;
  let stopAttempts = 0;
  let startAttempts = 0;
  const openDeferred = createDeferredGate(opts.deferFirstOpen);
  const stopDeferred = createDeferredGate(opts.deferFirstStop);
  const sendRejectDeferred = createDeferredGate(opts.deferFirstSendReject);

  const daemon = await createDaemon({
    serverUrl: server.url,
    serverWsUrl: `${server.url.replace(/^http/, "ws")}/ws`,
    machineKey: "cmk_contract",
    workingDirectoryBase,
    useProxyUpstreamPool: opts.useProxyUpstreamPool,
    capabilities: ["send", "read"],
    runtimeReport: [
      { id: "codex", status: "healthy", version: "1.0.0" },
      { id: "claude", status: "healthy", version: "1.0.0" },
    ],
    providerQuotaReader: async () => null,
    sessionSupportsBatchPreparation: opts.sessionSupportsBatchPreparation ?? true,
    driverFor: () => fakeDriver("codex") as unknown as Driver,
    webSocketFactory: (url: string) => {
      const sock = new FakeSocket(url);
      sockets.push(sock);
      return sock as never;
    },
    logger: taggedStubLogger(),
    sessionFactory: async ({ ctx, prepareDeliveryBatch }) => {
      openAttempts += 1;
      if (opts.failOpenOnce && openAttempts === 1) throw new Error("transient open failure");
      if (openDeferred.gate && openAttempts === 1) {
        openDeferred.enter();
        await openDeferred.gate;
      }
      if (ctx.credentialProxy) {
        const reg = ctx.credentialProxy.broker.mint(
          ctx.agentId,
          ctx.launchId ?? `l_${sessions.length}`,
          ["send", "read"],
          ctx.credentialProxy.runnerKey,
        );
        latestVoucher = reg.voucher;
        vouchersByBot.set(ctx.agentId, reg.voucher);
      }

      const eventQueue: TestEvent[] = [];
      const eventWaiters: Array<(res: IteratorResult<TestEvent>) => void> = [];
      let eventsClosed = false;
      const closeEvents = () => {
        if (eventsClosed) return;
        eventsClosed = true;
        while (eventWaiters.length > 0) eventWaiters.shift()!({ value: undefined as never, done: true });
      };
      const events: AsyncIterable<TestEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (eventQueue.length > 0) return Promise.resolve({ value: eventQueue.shift()!, done: false });
            if (eventsClosed) return Promise.resolve({ value: undefined as never, done: true });
            return new Promise<IteratorResult<TestEvent>>((resolve) => { eventWaiters.push(resolve); });
          },
        }),
      };
      let resolveDone!: (result: AgentSessionResult) => void;
      const done = new Promise<AgentSessionResult>((resolve) => { resolveDone = resolve; });
      let sessionState: "opening" | "idle" | "running" | "stopping" | "closed" = "idle";
      let turnActive = false;
      let preparingTurn = false;
      let turnOrdinal = 1;
      let activeTurnId = "turn_1";
      const activeTurnCommandIds: string[] = [];
      const admittedPayloads = new Map<string, { payload: string; admitted: boolean; returned: boolean; retryableFailure: boolean }>();
      const deliveredPrompts: Array<{ id: string; text: string; delivery: "prompt" | "steer" }> = [];
      const queuedSteers: AgentMessage[] = [];
      let lastDelivered: AgentMessage | null = null;
      const sessionInstanceId = `inst_${sessions.length + 1}`;
      const sessionId = `sess_${sessions.length + 1}`;

      const emit = async (event: Record<string, unknown>) => {
        if (eventsClosed) return;
        const full = { ...event, sequence: Date.now(), sessionInstanceId, at: Date.now() } as unknown as TestEvent;
        if (eventWaiters.length > 0) eventWaiters.shift()!({ value: full, done: false });
        else eventQueue.push(full);
        await Promise.resolve();
        await Promise.resolve();
      };

      const checkAdmit = (msg: AgentMessage): { ok: true } | { ok: false } => {
        const payload = JSON.stringify([msg.kind, msg.text, msg.sequence]);
        const prev = admittedPayloads.get(msg.id);
        if (prev) {
          const canRetryUnadmitted = !prev.admitted && prev.retryableFailure;
          if (!canRetryUnadmitted && (!prev.returned || prev.payload !== payload)) return { ok: false };
        }
        admittedPayloads.set(msg.id, { payload, admitted: false, returned: false, retryableFailure: false });
        return { ok: true };
      };

      const executeBatch = async (batch: AgentMessage[], delivery: "prompt" | "steer") => {
        if (delivery === "prompt") preparingTurn = true;
        let prepared: AgentMessage[];
        try {
          prepared = prepareDeliveryBatch ? [...await prepareDeliveryBatch(batch, { delivery })] : batch;
        } finally {
          if (delivery === "prompt") preparingTurn = false;
        }
        if (prepared.length === 0) return { status: "skipped" as const, commandId: batch[0]!.id };
        const idx = globalDeliveryCount++;
        const first = prepared[0]!;
        if (opts.rejectBeforeAcceptAt?.(idx)) {
          const rec = admittedPayloads.get(first.id);
          if (rec) rec.retryableFailure = true;
          const rejection = makeTurnBoundaryRejection("turn completed before acceptance");
          await emit({ type: "command_failed", scope: "input", commandId: first.id, turnId: activeTurnId, error: rejection.error });
          return rejection;
        }
        deliveredPrompts.push({ id: first.id, text: first.text, delivery });
        lastDelivered = first;
        const holdThisAccept = opts.holdFirstAccepted === true && idx === 0;
        if (delivery === "prompt") {
          activeTurnId = `turn_${turnOrdinal++}`;
          activeTurnCommandIds.splice(0, activeTurnCommandIds.length, ...prepared.map((m) => m.id));
          sessionState = "running";
          turnActive = true;
          await emit({ type: "session_started", backendSessionId: sessionId });
        } else {
          activeTurnCommandIds.push(...prepared.map((m) => m.id));
        }
        if (!holdThisAccept) {
          for (const m of prepared) {
            const rec = admittedPayloads.get(m.id);
            if (rec) rec.admitted = true;
            await emit({ type: "command_accepted", commandId: m.id, turnId: activeTurnId, delivery });
          }
          if (delivery === "prompt") {
            await emit({ type: "turn_started", turnId: activeTurnId, commandIds: [...activeTurnCommandIds] });
          }
        }
        return { status: "accepted" as const, delivery, commandId: first.id, turnId: activeTurnId };
      };

      const finishTurn = async (result: Record<string, unknown>) => {
        if (!turnActive) return;
        const completedIds = [...activeTurnCommandIds];
        const completedTurn = activeTurnId;
        turnActive = false;
        sessionState = "idle";
        activeTurnCommandIds.length = 0;
        await emit({ type: "turn_completed", turnId: completedTurn, commandIds: completedIds, result });
        if (queuedSteers.length > 0 && (sessionState as string) !== "closed") {
          const nextBatch = queuedSteers.splice(0, queuedSteers.length);
          await executeBatch(nextBatch, "prompt");
        }
      };

      const closeAsCrashed = async () => {
        const result: AgentSessionResult = { outcome: "crashed", exitCode: 1, signal: null, cleanup: { status: "released" } } as unknown as AgentSessionResult;
        await emit({ type: "session_closed", result });
        closeEvents();
        resolveDone(result);
        await Promise.resolve();
      };

      const handle: ControlledSessionHandle = {
        agentId: ctx.agentId,
        sessionId,
        resumeSessionId: ctx.config.sessionId ?? null,
        deliveredPrompts,
        queuedSteers,
        completeTurn: () => finishTurn({ outcome: "completed" }),
        failTurn: () => finishTurn({
          outcome: "failed",
          error: { category: "runtime", code: "turn_failed", message: "non-crash turn failure", retryable: true },
        }),
        drainQueuedNextTurn: async () => {
          if (queuedSteers.length === 0 || sessionState === "closed") return;
          const nextBatch = queuedSteers.splice(0, queuedSteers.length);
          await executeBatch(nextBatch, "prompt");
        },
        crash: async () => {
          const wasActive = turnActive;
          const activeIds = [...activeTurnCommandIds];
          const activeTurn = activeTurnId;
          turnActive = false;
          sessionState = "closed";
          await emit({
            type: "session_failed",
            error: { category: "process", code: "crashed", message: "Process crashed", retryable: false },
          });
          for (const q of queuedSteers.splice(0, queuedSteers.length)) {
            await emit({
              type: "command_failed",
              scope: "turn",
              commandId: q.id,
              turnId: activeTurn,
              error: { category: "process", code: "session_closed", message: "Session closed", retryable: false },
            });
          }
          if (wasActive && activeTurn) {
            await emit({ type: "turn_completed", turnId: activeTurn, commandIds: activeIds, result: { outcome: "failed" } });
          }
          await closeAsCrashed();
        },
        interruptThenCrash: async () => {
          const activeIds = [...activeTurnCommandIds];
          const activeTurn = activeTurnId;
          turnActive = false;
          sessionState = "closed";
          await emit({ type: "turn_completed", turnId: activeTurn, commandIds: activeIds, result: { outcome: "interrupted" } });
          await closeAsCrashed();
        },
        emitStaleAccepted: async (commandId: string) => {
          await emit({ type: "command_accepted", commandId, turnId: activeTurnId, delivery: "prompt" });
        },
        returnLastCommand: async ({ retryable, evidence = "explicitly_rejected" }) => {
          if (!lastDelivered) throw new Error("no lastDelivered command to return");
          const rec = admittedPayloads.get(lastDelivered.id);
          if (rec) rec.returned = true;
          await emit({
            type: "command_returned",
            input: { commandId: lastDelivered.id, attemptId: lastDelivered.attemptId ?? lastDelivered.id },
            message: lastDelivered,
            ordinal: 2,
            evidence,
            reason: "turn_closing",
            retryable,
          });
        },
      };
      sessions.push(handle);

      const session: TestSession = {
        backend: "codex",
        sessionInstanceId,
        events,
        closed: done,
        snapshot: () => ({
          backend: "codex",
          state: sessionState,
          sessionId,
          sessionInstanceId,
        }) as unknown as ReturnType<TestSession["snapshot"]>,
        start: async (msg: Parameters<TestSession["start"]>[0]) => {
          startAttempts += 1;
          if (opts.failStartRetryableOnce && startAttempts === 1) {
            return {
              status: "rejected",
              reason: "failed_to_start",
              error: { category: "process", code: "failed_to_start", message: "spawn boom", retryable: true },
            } as never;
          }
          if (!checkAdmit(msg).ok) return { status: "rejected", reason: "duplicate_conflict" } as never;
          return executeBatch([msg], "prompt") as never;
        },
        send: async (msg: Parameters<TestSession["send"]>[0]) => {
          const sendIdx = globalSendCount++;
          if (sendRejectDeferred.gate && sendIdx === 0) {
            sendRejectDeferred.enter();
            await sendRejectDeferred.gate;
            return makeTurnBoundaryRejection("turn completed before acceptance") as never;
          }
          if (opts.failSendClosedCrashOnce && sendIdx === 0) {
            queueMicrotask(() => { void handle.crash(); });
            return { status: "rejected", reason: "closed" } as never;
          }
          if (opts.failSendNonCloseOnce && sendIdx === 0) {
            return {
              status: "rejected",
              reason: "delivery_failed",
              error: { category: "process", code: "delivery_failed", message: "simulated warm-idle send failure", retryable: false },
            } as never;
          }
          if (opts.failBusySteerRetryableOnce && sendIdx === 0) {
            const error = { category: "runtime", code: "delivery_failed", message: "transient busy steer delivery failure", retryable: true };
            await emit({ type: "command_failed", scope: "input", commandId: msg.id, turnId: activeTurnId, error });
            return { status: "rejected", reason: "delivery_failed", error } as never;
          }
          if (opts.rejectSendBeforePrepareAt?.(sendIdx)) {
            return makeTurnBoundaryRejection("turn completed before batch preparation") as never;
          }
          if (!checkAdmit(msg).ok) return { status: "rejected", reason: "duplicate_conflict" } as never;
          if (preparingTurn || (turnActive && (opts.queueBusyDeliveries || msg.delivery === "next_turn"))) {
            queuedSteers.push(msg);
            await emit({ type: "command_queued", commandId: msg.id });
            return { status: "queued" } as never;
          }
          return executeBatch([msg], turnActive ? "steer" : "prompt") as never;
        },
        interrupt: async () => ({ status: "not_running" }) as never,
        stop: async () => {
          if (sessionState !== "closed") {
            sessionState = "stopping";
            if (stopDeferred.gate && ++stopAttempts === 1) {
              stopDeferred.enter();
              await stopDeferred.gate;
            }
            turnActive = false;
            sessionState = "closed";
            for (const q of queuedSteers.splice(0, queuedSteers.length)) {
              await emit({
                type: "command_failed",
                scope: "turn",
                commandId: q.id,
                turnId: activeTurnId,
                error: { category: "cancelled", code: "session_stopped", message: "Session stopped", retryable: false },
              });
            }
            const result: AgentSessionResult = { outcome: "stopped", requested: true, exitCode: null, signal: null, cleanup: { status: "released" } };
            await emit({ type: "session_closed", result });
            closeEvents();
            resolveDone(result);
          }
          return { status: "accepted", requestId: "contract-stop" } as never;
        },
      } as unknown as TestSession;
      return session;
    },
  });

  const socket = sockets[0]!;
  socket.emit("open");
  await vi.waitFor(() => expect(socket.sent.some((f) => f.includes('"type":"ready"'))).toBe(true), { timeout: 3000 });

  const postProxy = async (
    endpoint: string,
    body: Record<string, unknown>,
    forBotId?: string,
    extraHeaders?: Record<string, string>,
  ) => {
    const token = forBotId ? vouchersByBot.get(forBotId) ?? latestVoucher : latestVoucher;
    const res = await fetch(`${daemon.proxyUrl}${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  return {
    botId,
    workdir: join(workingDirectoryBase, botId),
    server,
    daemon,
    socket,
    voucher: (forBotId) => (forBotId ? vouchersByBot.get(forBotId) ?? "" : latestVoucher),
    sessions,
    releaseDeferredOpen: openDeferred.release,
    releaseDeferredStop: stopDeferred.release,
    releaseDeferredSendReject: sendRejectDeferred.release,
    waitDeferredOpenEntered: () => openDeferred.entered,
    waitDeferredStopEntered: () => stopDeferred.entered,
    waitDeferredSendRejectEntered: () => sendRejectDeferred.entered,
    wake: (channel, latestSeq, launchId, forBotId = botId, extra) => {
      socket.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: forBotId,
        config: extra?.config ?? DEFAULT_CFG,
        launchId,
        ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
        unreadNotice: {
          kind: "unread_notice",
          channel,
          latestSeq,
          ...(extra?.direct !== undefined ? { direct: extra.direct } : {}),
        },
      }));
    },
    sendViaProxy: (body, forBotId) => postProxy("/api/community/channels/resolve/messages", body, forBotId),
    pullViaProxy: (body, forBotId) => postProxy("/api/community/users/me/inbox/pull", body, forBotId),
    commitViaProxy: (body) => postProxy("/__alook/local/commit", body, undefined, { connection: "close" }),
    cleanup: async () => {
      try {
        await daemon.stop();
      } catch (err) {
        if (!opts.failOpenOnce) throw err;
      }
      await server.close();
      rmSync(workingDirectoryBase, { recursive: true, force: true });
    },
  };
}

function extractBeacon(promptText: string): string {
  const match = /\[ack:([a-z0-9]{4,8})\]/.exec(promptText);
  if (!match?.[1]) throw new Error(`Expected [ack:<id>] beacon in prompt: ${promptText}`);
  return match[1];
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const activeCleanups: Array<() => Promise<void>> = [];

async function openHarness(opts?: HarnessOptions, beforeCleanup?: (h: ContractHarness) => void): Promise<ContractHarness> {
  const h = await createContractHarness(opts);
  activeCleanups.push(async () => {
    beforeCleanup?.(h);
    await h.cleanup();
  });
  return h;
}

const addMsg = (h: ContractHarness, channel: string, channelId: string, seq: number, text: string) => {
  h.server.addMessage({ channel, channelId, seq, sender: "@gus#1813", text });
};

const addMsgRange = (
  h: ContractHarness,
  channel: string,
  channelId: string,
  fromSeq: number,
  toSeq: number,
  makeText: (seq: number) => string,
) => {
  for (let i = fromSeq; i <= toSeq; i += 1) addMsg(h, channel, channelId, i, makeText(i));
};

const pushAndWake = (
  h: ContractHarness,
  ch: string,
  chId: string,
  seq: number,
  text: string,
  launchId: string,
  forBotId?: string,
  extra?: { sessionId?: string; config?: Record<string, unknown> },
) => {
  addMsg(h, ch, chId, seq, text);
  h.wake(ch, seq, launchId, forBotId, extra);
};

const emitWs = (h: ContractHarness, payload: Record<string, unknown>) => {
  h.socket.emit("message", JSON.stringify(payload));
};

const waitPrompts = (h: ContractHarness, count: number, sessionIdx = 0) =>
  vi.waitFor(() => expect(h.sessions[sessionIdx]?.deliveredPrompts).toHaveLength(count), { timeout: 3000 });

const waitQueued = (h: ContractHarness, count: number, sessionIdx = 0) =>
  vi.waitFor(() => expect(h.sessions[sessionIdx]!.queuedSteers).toHaveLength(count), { timeout: 3000 });

const waitSessionsAtLeast = (h: ContractHarness, count: number) =>
  vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(count), { timeout: 3000 });

const waitLaunchOk = (h: ContractHarness, launchId: string) =>
  vi.waitFor(
    () => expect(h.socket.sent.some((f) => f.includes(`"launchId":"${launchId}"`) && f.includes('"status":"ok"'))).toBe(true),
    { timeout: 3000 },
  );

async function waitPromptWithText(h: ContractHarness, needle: string, fromSessionIdx = 0) {
  await vi.waitFor(
    () => expect(h.sessions.slice(fromSessionIdx).some((s) => s.deliveredPrompts.some((p) => p.text.includes(needle)))).toBe(true),
    { timeout: 3000 },
  );
  return h.sessions.slice(fromSessionIdx).flatMap((s) => s.deliveredPrompts).find((p) => p.text.includes(needle))!;
}

async function completeRecoverySession(h: ContractHarness, sessionIdx = 1) {
  await waitSessionsAtLeast(h, sessionIdx + 1);
  await vi.waitFor(() => expect(h.sessions[sessionIdx]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
  await h.sessions[sessionIdx]!.completeTurn();
}

afterEach(async () => {
  while (activeCleanups.length > 0) await activeCleanups.pop()!();
});

describe("Unread delivery & explicit ack behavioral contract (architecture-agnostic)", () => {
  it("1. idle atomic pull+ack omits beacon (0-tool silence + 409 on newer msg) while mid-turn steer keeps read-only pre-pull + [ack:<id>]", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/general", "ch_gen", 10, "first msg", "l_10");
    await waitPrompts(h, 1);
    const idlePrompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(idlePrompt).toContain("first msg");
    expect(idlePrompt).not.toContain("[ack:");
    expect(idlePrompt).not.toContain("--ack");
    expect(h.server.pullRequests[0]).toMatchObject({ max: 20, maxBytes: 32 * 1024, ackPulled: true });
    expect(h.server.ackRequests).toHaveLength(0);
    expect(h.server.readSeq("/Alook#5620/general")).toBe(10);

    // Mid-turn steer uses read-only pre-pull (no ackPulled) and carries [ack:<id>] beacon.
    pushAndWake(h, "/Alook#5620/general", "ch_gen", 11, "mid-turn steer", "l_11");
    await waitPrompts(h, 2);
    const steerPrompt = h.sessions[0]!.deliveredPrompts[1]!.text;
    expect(steerPrompt).toContain("mid-turn steer");
    expect(steerPrompt).not.toContain("first msg");
    expect(h.server.pullRequests[1]?.ackPulled).toBeUndefined();
    expect(h.server.ackRequests).toHaveLength(0);
    expect(h.server.readSeq("/Alook#5620/general")).toBe(10);

    // Blind send without --ack is still blocked (409 alignment) because #11 is unacked.
    const blockedRes = await h.sendViaProxy({ channel: "/Alook#5620/general", content: { text: "blind" } });
    expect(blockedRes.json.state).toBe("blocked");

    // Single-request send with --ack b2 advances D1 read state without extra /inbox/ack.
    const b2 = extractBeacon(steerPrompt);
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/general", content: { text: "reply" }, ack: b2 });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    expect(h.server.ackRequests).toHaveLength(0);
    expect(h.server.readSeq("/Alook#5620/general")).toBeGreaterThanOrEqual(11);
  });

  it("2. delayed --ack of Turn 1 (#10) while #11/#12 are queued never prematurely drops or duplicates Turn 2", async () => {
    const h = await openHarness({ queueBusyDeliveries: true, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch", "ch_1", 10, "msg-10", "l_10");
    await waitPrompts(h, 1);
    const b1 = extractBeacon(h.sessions[0]!.deliveredPrompts[0]!.text);

    // While Turn 1 is active, #11 queues and #12 coalesces behind it.
    pushAndWake(h, "/Alook#5620/ch", "ch_1", 11, "msg-11", "l_11");
    await waitQueued(h, 1);
    pushAndWake(h, "/Alook#5620/ch", "ch_1", 12, "msg-12", "l_12");
    await delay(30);

    // Bot runs `inbox pull --ack b1` or sends to another channel with `--ack b1` (acks ONLY #10).
    const ackRes = await h.sendViaProxy({ channel: "/Alook#5620/other", content: { text: "side note" }, ack: b1 });
    expect(ackRes.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch")).toBe(10);
    // Must NOT have dispatched a duplicate queued wake into Turn 1.
    expect(h.sessions[0]!.queuedSteers).toHaveLength(1);

    // Completing Turn 1 delivers ONE Turn 2 with BOTH #11 and #12 (and NOT already-acked #10).
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    const turn2 = h.sessions[0]!.deliveredPrompts[1]!.text;
    expect(turn2).toContain("msg-11");
    expect(turn2).toContain("msg-12");
    expect(turn2).not.toContain("msg-10");
  });

  it("3. delivery cancelled before acceptance never pollutes cumulative --ack on a later delivery", async () => {
    const h = await openHarness({ rejectBeforeAcceptAt: (idx) => idx === 1, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-root", "ch_r", 1, "root", "l_1");
    await waitPrompts(h, 1);

    // Delivery index 1 (ch-unacc#5) is cancelled before acceptance.
    pushAndWake(h, "/Alook#5620/ch-unacc", "ch_u", 5, "cancelled", "l_u5");
    await delay(40);

    // Delete ch-unacc#5 from next pull (simulating truncation) and finish Turn 1, then wake ch-ok#9.
    h.server.deleteMessage("/Alook#5620/ch-unacc", 5);
    await h.sessions[0]!.completeTurn();
    pushAndWake(h, "/Alook#5620/ch-ok", "ch_o", 9, "ok-msg", "l_o9");
    const okPrompt = await waitPromptWithText(h, "ok-msg");
    const bOk = extractBeacon(okPrompt.text);

    // Acking bOk must NOT advance ch-unacc!
    const pullRes = await h.pullViaProxy({ ack: bOk, ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-ok")).toBe(9);
    expect(h.server.readSeq("/Alook#5620/ch-unacc")).toBe(0);
  });

  it("4a. retryable command_returned after command_accepted rolls back beacon, retries without duplicate_conflict, and emits zero extra turn", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch", "ch_1", 1, "turn1", "l_1");
    await waitPrompts(h, 1);

    // Mid-turn steer #2 is accepted then returned retryable.
    pushAndWake(h, "/Alook#5620/ch", "ch_1", 2, "returned-steer", "l_2");
    await waitPrompts(h, 2);
    const returnedBeacon = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);

    await h.sessions[0]!.returnLastCommand({ retryable: true });
    // Rolled-back beacon must NOT advance D1 if someone mistakenly uses it!
    await h.pullViaProxy({ ack: returnedBeacon, ackPulled: false });
    expect(h.server.readSeq("/Alook#5620/ch")).toBe(0);

    // Completing Turn 1 runs EXACTLY ONE retry turn (no duplicate_conflict, no extra turn!).
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 3);
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("returned-steer");
    expect(h.sessions).toHaveLength(1); // Live session was NOT killed by duplicate_conflict!
  });

  it("4c. retryable command_returned on mid-turn steer NEVER double-dispatches a duplicate Turn 3 after Turn 2 finishes", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/ch-dd", "ch_dd", 1, "dd-root", "l_dd1");
    await waitPrompts(h, 1);

    // Mid-turn steer #2 is accepted then returned retryable.
    pushAndWake(h, "/Alook#5620/ch-dd", "ch_dd", 2, "dd-steer", "l_dd2");
    await waitPrompts(h, 2);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Completing Turn 1 runs Turn 2 (the single retry of #2). Completing Turn 2 MUST NOT spawn a duplicate Turn 3!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 3);
    await h.sessions[0]!.completeTurn();
    await delay(60);

    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("dd-steer");
  });

  it("4b. non-retryable command_returned after command_accepted rolls back beacon AND allows durable wake replay", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 1, "root-a", "l_a1");
    await waitPrompts(h, 1);

    pushAndWake(h, "/Alook#5620/ch-b", "ch_b", 5, "dropped-b", "l_b5");
    await waitPrompts(h, 2);

    await h.sessions[0]!.returnLastCommand({ retryable: false, evidence: "unknown" });

    // Server durable wake replay for ch-b#5 must NOT be suppressed!
    h.wake("/Alook#5620/ch-b", 5, "l_b5_replay");
    await waitPrompts(h, 3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("dropped-b");
  });

  it("5. truncated delivery (>20 messages) atomically acks ONLY returned batch, fires zero mid-turn steer storms, and keeps remainder pullable", async () => {
    const h = await openHarness();

    addMsgRange(h, "/Alook#5620/burst", "ch_b", 1, 25, (i) => `b-${i}`);
    h.wake("/Alook#5620/burst", 25, "l_burst");
    await waitPrompts(h, 1);
    await delay(60);

    // Must remain strictly 1 prompt (no steer storm defeating the 20-msg cap!).
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("(more unread remain)");
    expect(prompt).toContain("Run `inbox pull` to read the rest.");
    expect(prompt).not.toContain("[ack:");
    expect(h.server.readSeq("/Alook#5620/burst")).toBe(20);

    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect((pullRes.json.messages as unknown[]).length).toBe(5);
    expect(h.server.readSeq("/Alook#5620/burst")).toBe(25);
  });

  it("5b. truncated byte-budget burst (>32 KiB) atomically acks ONLY fitted prefix, fires zero steer storms, and keeps remainder pullable", async () => {
    const h = await openHarness();

    const payload = "x".repeat(10_000);
    addMsgRange(h, "/Alook#5620/big", "ch_big", 1, 4, (i) => `m${i}-${payload}`);
    h.wake("/Alook#5620/big", 4, "l_big");
    await waitPrompts(h, 1);
    await delay(60);

    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("(more unread remain)");
    expect(prompt).toContain("Run `inbox pull` to read the rest.");
    expect(prompt).not.toContain("[ack:");
    expect(h.server.readSeq("/Alook#5620/big")).toBeLessThan(4);

    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect((pullRes.json.messages as unknown[]).length).toBeGreaterThanOrEqual(1);
    expect(h.server.readSeq("/Alook#5620/big")).toBe(4);
  });

  it.each([
    "agent:reset",
    "machine:reset_all",
    "agent:stop",
    "agent:model_switch",
    "bot:removed",
  ] as const)("6. stale command_accepted after %s NEVER revives pre-boundary beacon into post-boundary session", async (boundary) => {
    const h = await openHarness({ holdFirstAccepted: true, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-old", "ch_old", 5, "pre-boundary", "l_old5");
    await waitPrompts(h, 1);
    const oldCommandId = h.sessions[0]!.deliveredPrompts[0]!.id;
    // Hide ch-old from any post-boundary pull (simulating truncation) so the ONLY way ch-old#5
    // could be acked is if S1's stale buffered command_accepted revived S1's pre-boundary beacon!
    h.server.deleteMessage("/Alook#5620/ch-old", 5);

    // Server emits session boundary BEFORE old session's buffered command_accepted drains.
    const boundaryMessages: Record<typeof boundary, Record<string, unknown>> = {
      "agent:reset": { type: "agent:reset", agentId: h.botId, launchId: "l_reset", config: DEFAULT_CFG },
      "machine:reset_all": { type: "machine:reset_all", resets: [{ agentId: h.botId, launchId: "l_reset_all", config: DEFAULT_CFG }] },
      "agent:stop": { type: "agent:stop", agentId: h.botId },
      "agent:model_switch": { type: "agent:model_switch", agentId: h.botId, launchId: "l_ms", config: DEFAULT_CFG },
      "bot:removed": { type: "bot:removed", botId: h.botId },
    };
    emitWs(h, boundaryMessages[boundary]);

    // Stale buffered command_accepted arrives from dying session!
    await h.sessions[0]!.emitStaleAccepted(oldCommandId);
    await delay(40);

    if (boundary === "bot:removed") {
      emitWs(h, { type: "bot:added", botId: h.botId, name: "ContractBot", discriminator: "0001" });
      await delay(20);
    }

    // Wake post-boundary session with ch-new#2.
    pushAndWake(h, "/Alook#5620/ch-new", "ch_new", 2, "post-boundary", "l_new2");
    const newPrompt = await waitPromptWithText(h, "post-boundary");
    const bNew = extractBeacon(newPrompt.text);
    const pullRes = await h.pullViaProxy({ ack: bNew, ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-new")).toBe(2);
    // CRITICAL P0 INVARIANT: pre-boundary ch-old must NOT be swallowed!
    expect(h.server.readSeq("/Alook#5620/ch-old")).toBe(0);
  });

  it("7. agent:model_switch strictly bumps sessionEpoch and clears pre-switch beacons (zero special cases)", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/ch-ms-root", "ch_ms_root", 1, "root", "l_ms1");
    await waitPrompts(h, 1);

    // Mid-turn steer delivers ch-ms#7 with an explicit [ack:<id>] beacon.
    pushAndWake(h, "/Alook#5620/ch-ms", "ch_ms", 7, "before switch", "l_ms7");
    await waitPrompts(h, 2);
    const b1 = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);

    emitWs(h, { type: "agent:model_switch", agentId: h.botId, launchId: "l_ms_switch", config: DEFAULT_CFG });
    await waitSessionsAtLeast(h, 2);

    // Pre-switch beacon b1 must be cleared by epoch++ -> sending with stale --ack b1 cannot swallow ch-ms#7!
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-ms", content: { text: "after switch" }, ack: b1 });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("blocked");
    expect(h.server.readSeq("/Alook#5620/ch-ms")).toBe(0);

    // Resumed bot falls back cleanly to `inbox pull` and then sends.
    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-ms")).toBe(7);
  });

  it("8. subprocess crash clears active-turn dedup so unacked messages are redelivered on recovery", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-crash", "ch_cr", 4, "before crash", "l_cr4");
    await waitPrompts(h, 1);

    // Subprocess crashes before turn_completed and before acking #4.
    await h.sessions[0]!.crash();
    await delay(40);

    // Next wake on another channel must still deliver unacked ch-crash#4 (never filtered out!).
    pushAndWake(h, "/Alook#5620/ch-after", "ch_af", 1, "after crash", "l_af1");
    const recoveryPrompt = await waitPromptWithText(h, "after crash");
    expect(recoveryPrompt.text).toContain("before crash");
  });

  it("9. prior-turn unacked channel A delivered when newly woken channel B was deleted neither spins nor wedges mid-turn steers", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 5, "unacked-a5", "l_a5");
    await waitPrompts(h, 1);
    await h.sessions[0]!.completeTurn();

    // Wake arrives for ch-b#1, which was already deleted on server; pull returns unacked ch-a#5 instead.
    h.wake("/Alook#5620/ch-b", 1, "l_b1_deleted");
    await waitPrompts(h, 2);
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2); // Zero spin on deleted ch-b#1!

    // Subsequent mid-turn steer on ch-c#1 must NOT be wedged!
    pushAndWake(h, "/Alook#5620/ch-c", "ch_c", 1, "live-c1", "l_c1");
    await waitPrompts(h, 3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("live-c1");
  });

  it("10. non-batch consecutive retryable command_returned (2x in a row) succeeds without duplicate_conflict or stale beacon replay", async () => {
    const h = await openHarness({ sessionSupportsBatchPreparation: false, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-nb", "ch_nb", 1, "nb-root", "l_nb1");
    await waitPrompts(h, 1);

    // Steer #2 accepted then returned retryable (1st return).
    pushAndWake(h, "/Alook#5620/ch-nb", "ch_nb", 2, "nb-steer", "l_nb2");
    await waitPrompts(h, 2);
    const beaconAttempt1 = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Turn 1 ends -> Turn 2 retries with fresh beacon; return it retryable a 2nd time!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 3);
    const beaconAttempt2 = extractBeacon(h.sessions[0]!.deliveredPrompts[2]!.text);
    expect(beaconAttempt2).not.toBe(beaconAttempt1);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Turn 2 ends -> Turn 3 retries cleanly with a 3rd fresh beacon and zero duplicate_conflict!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 4);
    const beaconAttempt3 = extractBeacon(h.sessions[0]!.deliveredPrompts[3]!.text);
    expect(beaconAttempt3).not.toBe(beaconAttempt2);
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.deliveredPrompts[3]!.text).toContain("nb-steer");
  });

  it("10b. coalesced busy wake hitting retryable command_returned retries cleanly with zero duplicate_conflict and zero extra turn", async () => {
    const h = await openHarness({ queueBusyDeliveries: true, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-c", "ch_c", 1, "c-root", "l_c1");
    await waitPrompts(h, 1);

    // Two wakes arrive while Turn 1 is active and coalesce.
    pushAndWake(h, "/Alook#5620/ch-c", "ch_c", 2, "c-2", "l_c2");
    await waitQueued(h, 1);
    pushAndWake(h, "/Alook#5620/ch-c", "ch_c", 3, "c-3", "l_c3");
    await delay(30);

    // Turn 1 ends -> coalesced Turn 2 starts -> returns retryable.
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    const bFirst = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Turn 2 ends -> exactly ONE clean retry with fresh beacon and both c-2 & c-3.
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 3);
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions).toHaveLength(1);
    expect(extractBeacon(h.sessions[0]!.deliveredPrompts[2]!.text)).not.toBe(bFirst);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("c-2");
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("c-3");
  });

  it("11. failed local memory.commit resetSession() keeps live session beacons intact", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-cm", "ch_cm", 3, "before failed commit", "l_cm3");
    await waitPrompts(h, 1);
    const b1 = extractBeacon(h.sessions[0]!.deliveredPrompts[0]!.text);

    // Obstruct `.resume-control.json` with a directory so `appendMemoryCommit` + `recordCommit`
    // succeed, but `resetSession()` fails when persisting the resume-control barrier!
    const resumeControlPath = join(h.workdir, ".context_timeline", ".resume-control.json");
    rmSync(resumeControlPath, { recursive: true, force: true });
    mkdirSync(resumeControlPath, { recursive: true });

    const commitRes = await h.commitViaProxy({ log: "test commit", reset: true });
    expect(commitRes.status).toBe(200);
    await delay(60);

    // Session stayed alive because reset aborted -> b1 MUST remain intact and ackable!
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-cm", content: { text: "still alive" }, ack: b1 });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch-cm")).toBeGreaterThanOrEqual(3);
  });

  it("12. filteredMessages.length === 0 && hasMore === true falls back to bodiless inbox pull prompt instead of silent empty skip", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    // Batch 1 (Turn 1 start): 11 messages (not truncated).
    addMsgRange(h, "/Alook#5620/ch-f", "ch_f", 1, 11, (i) => `f-${i}`);
    h.wake("/Alook#5620/ch-f", 11, "l_f11");
    await waitPrompts(h, 1);

    // Batch 2 (Turn 1 steer): 10 more messages (#12..#21, total 21 unacked; pull(max=21) has hasMore=false).
    addMsgRange(h, "/Alook#5620/ch-f", "ch_f", 12, 21, (i) => `f-${i}`);
    h.wake("/Alook#5620/ch-f", 21, "l_f21");
    await waitPrompts(h, 2);

    // Batch 3 (Turn 1 steer): #22 arrives! Server has 22 unacked messages -> pull(max=21)
    // returns #1..#21 with hasMore=true; ALL 21 are filtered by activeTurnDeliveredSeq!
    // Daemon MUST deliver a bodiless `inbox pull` fallback prompt (NEVER silently skip #22).
    pushAndWake(h, "/Alook#5620/ch-f", "ch_f", 22, "f-22", "l_f22");
    await waitPrompts(h, 3);
    const fallbackPrompt = h.sessions[0]!.deliveredPrompts[2]!.text;
    expect(fallbackPrompt).toContain("inbox pull");
    expect(fallbackPrompt).not.toContain("[ack:");
  });

  it("13. generic failed_to_start (retryable: true) NEVER spins in an infinite loop and does not wedge subsequent wakes", async () => {
    const h = await openHarness({ failStartRetryableOnce: true });

    pushAndWake(h, "/Alook#5620/ch-spin", "ch_sp", 1, "first", "l_sp1");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(1), { timeout: 3000 });
    await delay(80);

    // Must NOT spin-spawn endlessly after failed_to_start!
    expect(h.sessions).toHaveLength(1);

    // Next fresh wake recovers cleanly (inFlight was NOT wedged!).
    pushAndWake(h, "/Alook#5620/ch-spin", "ch_sp", 2, "recovered", "l_sp2");
    await vi.waitFor(() => expect(h.sessions.length).toBe(2), { timeout: 3000 });
    await waitPrompts(h, 1, 1);
    expect(h.sessions[1]!.deliveredPrompts[0]!.text).toContain("recovered");
  });

  it("14. async sessionFactory rejection (failedOpen) does NOT wedge WakeCoordinator.inFlight", async () => {
    const h = await openHarness({ failOpenOnce: true });

    pushAndWake(h, "/Alook#5620/ch-fo", "ch_fo", 1, "open-1", "l_fo1");
    await delay(80);
    expect(h.sessions).toHaveLength(0);

    // Subsequent wake MUST NOT be permanently suppressed!
    pushAndWake(h, "/Alook#5620/ch-fo", "ch_fo", 2, "open-2", "l_fo2");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(1), { timeout: 3000 });
    await waitPrompts(h, 1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).toContain("open-2");
  });

  it("15. agent:stop with an unread wake queued before prepareDeliveryBatch NEVER zombie-respawns the stopped bot", async () => {
    const h = await openHarness({ queueBusyDeliveries: true });

    pushAndWake(h, "/Alook#5620/ch-z", "ch_z", 1, "z-1", "l_z1");
    await waitPrompts(h, 1);

    // Queue #2 in LogicalSession before prepareDeliveryBatch runs, then send agent:stop!
    pushAndWake(h, "/Alook#5620/ch-z", "ch_z", 2, "z-2", "l_z2");
    await waitQueued(h, 1);

    emitWs(h, { type: "agent:stop", agentId: h.botId });
    await delay(80);

    // Must remain stopped with ZERO zombie respawn!
    expect(h.sessions).toHaveLength(1);
  });

  it("16. bot:updated rename stops subprocess and invalidates beacons/coverage so unacked messages redeliver cleanly", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-ren", "ch_ren", 4, "before-rename", "l_ren4");
    await waitPrompts(h, 1);

    emitWs(h, { type: "bot:updated", botId: h.botId, name: "RenamedBot", discriminator: "0001" });
    await delay(60);

    // Replaying wake for unacked ch-ren#4 MUST NOT be suppressed by old coveredSeq!
    h.wake("/Alook#5620/ch-ren", 4, "l_ren4_after");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2), { timeout: 3000 });
    await waitPrompts(h, 1, 1);
    expect(h.sessions[1]!.deliveredPrompts[0]!.text).toContain("before-rename");
  });

  it("17. multi-page inbox pull (hasMore: true) NEVER fires a duplicate steer while bot is still paginating", async () => {
    const h = await openHarness();

    addMsgRange(h, "/Alook#5620/mp", "ch_mp", 1, 25, (i) => `mp-${i}`);
    h.wake("/Alook#5620/mp", 25, "l_mp25");
    await waitPrompts(h, 1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).not.toContain("[ack:");
    expect(h.server.readSeq("/Alook#5620/mp")).toBe(20);

    // Bot fetches page 1 of the remainder with max: 2 -> server returns #21..#22 with hasMore: true!
    const page1 = await h.pullViaProxy({ max: 2, ackPulled: true });
    expect(page1.status).toBe(200);
    expect(page1.json.hasMore).toBe(true);
    await delay(60);

    // Must NOT have fired a duplicate mid-pagination steer for #23..#25!
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Bot fetches final page (#23..#25, hasMore: false) cleanly.
    const page2 = await h.pullViaProxy({ max: 10, ackPulled: true });
    expect(page2.status).toBe(200);
    expect(page2.json.hasMore).toBe(false);
    expect(h.server.readSeq("/Alook#5620/mp")).toBe(25);
  });

  it("18. turn-boundary rejection before prepareDeliveryBatch retries on next turn without silently dropping unread", async () => {
    const h = await openHarness({ rejectSendBeforePrepareAt: (sendIdx) => sendIdx === 0 });

    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 1, "root-a1", "l_a1");
    await waitPrompts(h, 1);

    // Mid-turn steer rejects at turn boundary BEFORE prepareDeliveryBatch runs!
    pushAndWake(h, "/Alook#5620/ch-c", "ch_c", 10, "boundary-c10", "l_c10");
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Turn 1 completes -> WakeCoordinator MUST have retained ch-c#10 as retryable dirty and deliver it on Turn 2!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("boundary-c10");
  });

  it("19. agent:stop during pre-attach starting with queued unread wakes NEVER zombie-respawns and recovers on next wake", async () => {
    const h = await openHarness({ deferFirstOpen: true });

    // Trigger pre-attach `starting` spawn, queue a second unread wake in agent.inbox, then send agent:stop!
    pushAndWake(h, "/Alook#5620/ch-pre", "ch_pre", 1, "pre-1", "l_pre1");
    await h.waitDeferredOpenEntered();

    pushAndWake(h, "/Alook#5620/ch-pre", "ch_pre", 2, "pre-2", "l_pre2");
    await delay(20);

    emitWs(h, { type: "agent:stop", agentId: h.botId });
    await delay(20);

    // Release the old pre-attach sessionFactory open — MUST NOT deliver or zombie-respawn!
    h.releaseDeferredOpen();
    await delay(60);
    expect(h.sessions.flatMap((s) => s.deliveredPrompts)).toHaveLength(0);

    // Subsequent fresh wake AFTER stop recovers cleanly!
    pushAndWake(h, "/Alook#5620/ch-post", "ch_post", 3, "post-3", "l_post3");
    await waitPromptWithText(h, "post-3");
  });

  it("20. post-stop agent:wake during async session.stop() grace window is NOT lost and never wedges WakeCoordinator", async () => {
    const h = await openHarness({ deferFirstStop: true });

    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 1, "before-stop", "l_a1");
    await waitPrompts(h, 1);

    // Start async stop (session stays in "stopping" state until releaseDeferredStop).
    emitWs(h, { type: "agent:stop", agentId: h.botId });
    await h.waitDeferredStopEntered();

    // A new post-stop wake arrives during the stop grace window (queued into agent.inbox because canSend is false!).
    pushAndWake(h, "/Alook#5620/ch-b", "ch_b", 5, "during-stop-grace", "l_post_stop");
    await delay(30);

    // Finish closing old session -> onExit strips inbox unread and signals retryable drop -> idle flushes l_post_stop!
    h.releaseDeferredStop();
    await waitPromptWithText(h, "during-stop-grace", 1);
  });

  it("21. multi-unread coalescing in prepareDeliveryBatch preserves newest unreadLaunchId so turn-boundary cancellation never wedges WakeCoordinator", async () => {
    const h = await openHarness({ queueBusyDeliveries: true, rejectBeforeAcceptAt: (idx) => idx === 1 });

    pushAndWake(h, "/Alook#5620/ch-m", "ch_m", 1, "m-root", "l_m0");
    await waitPrompts(h, 1);

    // Wake 1 queues U1 (launchId = l_m1).
    pushAndWake(h, "/Alook#5620/ch-m", "ch_m", 2, "m-1", "l_m1");
    await waitQueued(h, 1);

    // Bot acks ch-m#2 via CLI -> WakeCoordinator clears inFlightLaunchId!
    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);

    // Wake 2 arrives while U1 is still queued in Turn 1 (0-Map doorbell coalesces into dirty without stacking a 2nd queued steer).
    pushAndWake(h, "/Alook#5620/ch-m", "ch_m", 3, "m-2", "l_m2");
    await delay(20);

    // Turn 1 ends -> U1 hits turn-boundary rejection (idx=1); doorbell retries cleanly and delivers m-2 without wedging!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("m-2");
  });

  it("22. sequential machine:reset_all invalidates Bot2 beacons and coveredSeq at Bot2's actual reset boundary", async () => {
    const bot2 = "bot_contract_2";
    const h = await openHarness({ extraBotIds: [bot2], deferFirstStop: true, ignoreAckPulled: true });

    // Start both Bot1 and Bot2.
    pushAndWake(h, "/Alook#5620/ch-1", "ch_1", 1, "bot1-init", "l_b1_init", h.botId);
    pushAndWake(h, "/Alook#5620/ch-2", "ch_2", 1, "bot2-init", "l_b2_init", bot2);
    await vi.waitFor(() => expect(h.sessions.filter((s) => s.deliveredPrompts.length > 0)).toHaveLength(2), { timeout: 3000 });

    // machine:reset_all resets Bot1 first (held at deferFirstStop), leaving Bot2 still running pre-reset!
    emitWs(h, {
      type: "machine:reset_all",
      resets: [
        { agentId: h.botId, launchId: "l_r1", config: DEFAULT_CFG },
        { agentId: bot2, launchId: "l_r2", config: DEFAULT_CFG },
      ],
    });
    await h.waitDeferredStopEntered();

    // Wake arrives for Bot2 BEFORE Bot1 finishes stopping -> delivered to Bot2's OLD pre-reset session!
    pushAndWake(h, "/Alook#5620/ch-leak", "ch_leak", 9, "pre-reset-leak", "l_b2_leak", bot2);
    await vi.waitFor(
      () => expect(h.sessions.some((s) => s.agentId === bot2 && s.deliveredPrompts.some((p) => p.text.includes("pre-reset-leak")))).toBe(true),
      { timeout: 3000 },
    );
    const bot2PrePrompt = h.sessions.filter((s) => s.agentId === bot2).flatMap((s) => s.deliveredPrompts).find((p) => p.text.includes("pre-reset-leak"))!;
    const leakedBeacon = extractBeacon(bot2PrePrompt.text);

    // Release Bot1's stop -> AgentRouter proceeds to reset Bot2!
    h.releaseDeferredStop();
    await vi.waitFor(() => expect(h.sessions.filter((s) => s.agentId === bot2).length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    // Pre-reset beacon MUST be invalidated at Bot2's actual reset boundary (cannot swallow ch-leak#9)!
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-leak", content: { text: "after-reset" }, ack: leakedBeacon }, bot2);
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("blocked");
    expect(h.server.readSeq("/Alook#5620/ch-leak")).toBe(0);

    // Replaying wake for unacked ch-leak#9 MUST NOT be suppressed by pre-reset coveredSeq!
    h.wake("/Alook#5620/ch-leak", 9, "l_b2_after", bot2);
    await vi.waitFor(
      () => expect(h.sessions.filter((s) => s.agentId === bot2).slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("pre-reset-leak")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("23. agent:runtime_config_update switching runtime clears pre-restart beacons & coveredSeq and blocks stale command_accepted", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    // S1 receives ch-a#10 (b1) and finishes Turn 1 without acking.
    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 10, "pre-config-switch", "l_a10");
    await waitPrompts(h, 1);
    await h.sessions[0]!.completeTurn();

    // agent:runtime_config_update switches runtime codex -> claude -> triggers restartForRuntimeConfig!
    emitWs(h, {
      type: "agent:runtime_config_update",
      agentId: h.botId,
      config: { ...DEFAULT_CFG, runtime: "claude", runtimeConfigRevision: 2 },
    });
    await delay(60);

    // Hide ch-a from pull (simulating truncation) and wake blank S2 with ch-b#2 (b2).
    h.server.deleteMessage("/Alook#5620/ch-a", 10);
    pushAndWake(h, "/Alook#5620/ch-b", "ch_b", 2, "post-config-switch", "l_b2");
    const s2Prompt = await waitPromptWithText(h, "post-config-switch", 1);
    const b2 = extractBeacon(s2Prompt.text);
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-b", content: { text: "reply-b" }, ack: b2 });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    // CRITICAL P0 INVARIANT: S2's --ack b2 MUST NOT cumulatively swallow S1's unacked ch-a#10!
    expect(h.server.readSeq("/Alook#5620/ch-a")).toBe(0);

    // Re-add ch-a#10 and replay server durable wake -> MUST NOT be suppressed by S1's coveredSeq!
    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 10, "pre-config-switch", "l_a10_replay");
    await waitPromptWithText(h, "pre-config-switch", 1);
  });

  it("24. mid-turn subprocess crash invalidates pre-crash beacons and coveredSeq even when recovery skips idle", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    // S1 receives ch-crash#4 (b1) and crashes mid-turn (triggers interrupted recovery directly to S2 without going idle!).
    pushAndWake(h, "/Alook#5620/ch-crash", "ch_cr", 4, "unacked-before-crash", "l_cr4");
    await waitPrompts(h, 1);

    await h.sessions[0]!.crash();
    await completeRecoverySession(h);

    // 1. Hide ch-crash#4 (truncation) and deliver ch-other#2 (b2) on S2 -> sending with --ack b2 MUST NOT swallow pre-crash ch-crash#4!
    h.server.deleteMessage("/Alook#5620/ch-crash", 4);
    pushAndWake(h, "/Alook#5620/ch-other", "ch_ot", 2, "other-after-crash", "l_ot2");
    const otherPrompt = await waitPromptWithText(h, "other-after-crash", 1);
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-other", content: { text: "reply-other" }, ack: extractBeacon(otherPrompt.text) });
    expect(sendRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-crash")).toBe(0);

    // 2. Re-add ch-crash#4 and replay durable wake for the SAME ch-crash#4 -> MUST NOT be suppressed by pre-crash coveredSeq!
    pushAndWake(h, "/Alook#5620/ch-crash", "ch_cr", 4, "unacked-before-crash", "l_cr4_replay");
    await waitPromptWithText(h, "unacked-before-crash", 1);
  });

  it("25. turn_completed arriving BEFORE turn-boundary steering rejection publishes idle and immediately flushes cancelled unread", async () => {
    const h = await openHarness({ deferFirstSendReject: true });

    pushAndWake(h, "/Alook#5620/ch-a", "ch_a", 1, "turn1-root", "l_t1");
    await waitPrompts(h, 1);

    // Submit mid-turn steer (held pending in pendingAdmissions until releaseDeferredSendReject).
    pushAndWake(h, "/Alook#5620/ch-race", "ch_race", 10, "race-after-turn-end", "l_race10");
    await h.waitDeferredSendRejectEntered();

    // Turn 1 completes FIRST while l_race10 is still in pendingAdmissions (activity stays "running").
    await h.sessions[0]!.completeTurn();
    await delay(30);

    // Now l_race10 settles as turn_completed_before_command_acceptance -> MUST publish "idle" to WakeCoordinator
    // so rejectUnread(true) immediately flushes ch-race#10 into Turn 2 without wedging!
    h.releaseDeferredSendReject();
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("race-after-turn-end");
  });

  it("26. crash while server-acked unread wake is in-flight/coalesced preserves pendingDirty and auto-delivers after recovery", async () => {
    const h = await openHarness({ queueBusyDeliveries: true });

    pushAndWake(h, "/Alook#5620/ch-p", "ch_p", 1, "root-p1", "l_p1");
    await waitPrompts(h, 1);

    // Wake #10 enters inFlight (queued in LogicalSession), Wake #11 coalesces into pendingDirty (both acked "ok" to server!).
    pushAndWake(h, "/Alook#5620/ch-p", "ch_p", 10, "inflight-p10", "l_p10");
    await waitQueued(h, 1);
    pushAndWake(h, "/Alook#5620/ch-p", "ch_p", 11, "coalesced-p11", "l_p11");
    await delay(30);

    // S1 crashes mid-turn -> S2 runs recovery turn and goes idle -> preserved pendingDirty MUST auto-deliver #10 & #11 with ZERO new server wake!
    await h.sessions[0]!.crash();
    await completeRecoverySession(h);

    const flushed = await waitPromptWithText(h, "coalesced-p11", 1);
    expect(flushed.text).toContain("inflight-p10");
  });

  it("27. pre-attach agent:reset while sessionFactory is pending immediately spawns replacement without 120s starting/resetting wedge", async () => {
    const h = await openHarness({ deferFirstOpen: true }, (harness) => harness.releaseDeferredOpen());

    // Start pre-attach S1 (held in sessionFactory).
    pushAndWake(h, "/Alook#5620/ch-pr", "ch_pr", 1, "pre-attach-1", "l_pr1");
    await h.waitDeferredOpenEntered();

    // Send agent:reset BEFORE S1 attaches -> MUST NOT wedge in starting/resetting!
    emitWs(h, { type: "agent:reset", agentId: h.botId, launchId: "l_pre_reset", config: DEFAULT_CFG });

    // Replacement session S2 MUST start immediately and deliver the reset rewake prompt!
    await waitSessionsAtLeast(h, 1);
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });

    // Releasing the stale S1 open promise MUST NOT deliver any prompt on S1!
    h.releaseDeferredOpen();
    await delay(50);
    expect(h.sessions.flatMap((s) => s.deliveredPrompts).filter((p) => p.text.includes("pre-attach-1"))).toHaveLength(0);
  });

  it("28. empty inbox pull (hasMore: false, ackApplied: []) clears waitingForPullAck so mid-turn steers resume immediately", async () => {
    const h = await openHarness();

    // Truncated (>20 msg) Turn 1 sets waitingForPullAckLaunchId.
    addMsgRange(h, "/Alook#5620/ep", "ch_ep", 1, 25, (i) => `ep-${i}`);
    h.wake("/Alook#5620/ep", 25, "l_ep25");
    await waitPrompts(h, 1);

    // Simulate all messages already read/retracted on server -> bot runs `inbox pull` and gets empty final page!
    for (let i = 1; i <= 25; i += 1) h.server.deleteMessage("/Alook#5620/ep", i);
    const emptyRes = await h.pullViaProxy({ ackPulled: true });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.json.messages).toEqual([]);
    expect(emptyRes.json.hasMore).toBe(false);

    // While Turn 1 is STILL ACTIVE, a fresh message arrives on another channel -> MUST steer immediately!
    pushAndWake(h, "/Alook#5620/live", "ch_live", 1, "steer-after-empty-pull", "l_live1");
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("steer-after-empty-pull");
  });

  it("29. real crash emitting command_failed(session_closed) for a single queued unread wake preserves and delivers it after recovery", async () => {
    const h = await openHarness({ queueBusyDeliveries: true });

    pushAndWake(h, "/Alook#5620/ch-s", "ch_s", 1, "root-s1", "l_s1");
    await waitPrompts(h, 1);

    // Single queued unread wake (NO second wake in pendingDirty!).
    pushAndWake(h, "/Alook#5620/ch-s", "ch_s", 10, "single-queued-s10", "l_s10");
    await waitQueued(h, 1);

    // crash() emits command_failed(code: "session_closed") BEFORE session_closed (matching LogicalAgentSession.finish)!
    await h.sessions[0]!.crash();
    await completeRecoverySession(h);

    await waitPromptWithText(h, "single-queued-s10", 1);
  });

  it("30. successful memory.commit(reset: true) while a server-acked unread wake is queued preserves and delivers it to fresh session", async () => {
    const h = await openHarness({ queueBusyDeliveries: true });

    pushAndWake(h, "/Alook#5620/ch-mc", "ch_mc", 1, "mc-root", "l_mc1");
    await waitPrompts(h, 1);

    // Server-acked unread wake arrives and queues while bot is about to run `alook commit` (reset: true, no rewakePrompt).
    pushAndWake(h, "/Alook#5620/ch-mc", "ch_mc", 50, "after-commit-50", "l_mc50");
    await waitQueued(h, 1);

    const commitRes = await h.commitViaProxy({ log: "memory review", reset: true });
    expect(commitRes.status).toBe(200);

    // After reset finishes and old session closes, preserved wake #50 MUST auto-spawn fresh S2 and deliver!
    await waitPromptWithText(h, "after-commit-50", 1);
  });

  it("31. bot:updated rename on warm-idle session during pre-turn_started unread admission flushes pendingDirty after exit", async () => {
    const h = await openHarness({ deferFirstSendReject: true }, (harness) => harness.releaseDeferredSendReject());

    // Establish warm-idle session (Turn 1 completed -> publishedAgentActivity === "idle").
    pushAndWake(h, "/Alook#5620/ch-wi", "ch_wi", 1, "wi-1", "l_wi1");
    await waitPrompts(h, 1);
    await h.sessions[0]!.completeTurn();
    await delay(30);

    // New unread wake arrives on warm-idle session; send() is held before turn_started (publishedAgentActivity stays "idle").
    pushAndWake(h, "/Alook#5620/ch-wi", "ch_wi", 2, "wi-after-rename", "l_wi2");
    await h.waitDeferredSendRejectEntered();

    // bot:updated rename invalidates with preservePending=true and stops warm-idle S1!
    emitWs(h, { type: "bot:updated", botId: h.botId, name: "WarmRenamedBot", discriminator: "0001" });

    // After S1 exits, onAgentIdleSettled MUST flush pendingDirty so fresh S2 spawns and delivers wi-after-rename!
    await waitPromptWithText(h, "wi-after-rename", 1);
  });

  it("32. accepted-but-unacked inlined mid-turn wake survives memory.commit(reset: true) and delivers to fresh post-reset session", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/ch-mci", "ch_mci", 1, "mci-root", "l_mci1");
    await waitPrompts(h, 1);

    // Mid-turn steer #10 is INLINED and ACCEPTED (committed as active-turn beacon), NOT acked before commit --reset!
    pushAndWake(h, "/Alook#5620/ch-mci", "ch_mci", 10, "inlined-unacked-10", "l_mci10");
    await waitPromptWithText(h, "inlined-unacked-10");

    const commitRes = await h.commitViaProxy({ log: "memory review", reset: true });
    expect(commitRes.status).toBe(200);

    // Fresh post-reset session S2 MUST receive unacked #10!
    await waitPromptWithText(h, "inlined-unacked-10", 1);
  });

  it("33. crash emitting turn_completed(failed) before session_closed preserves unacked active-turn inlined wake", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-cf", "ch_cf", 1, "crash-turn-failed-1", "l_cf1");
    await waitPrompts(h, 1);
    await delay(30);

    // crash() emits turn_completed(outcome: "failed") BEFORE session_closed (matching LogicalAgentSession.finish)!
    await h.sessions[0]!.crash();
    await completeRecoverySession(h);

    await waitPromptWithText(h, "crash-turn-failed-1", 1);
  });

  it("34. mid-turn channel rename preserves in-turn dedup by channelId and --ack consumes renamed beacon cleanly", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/old-rn", "ch_rn", 1, "first-before-rename", "l_rn1");
    await waitPrompts(h, 1);

    // Rename ch_rn from /Alook#5620/old-rn -> /Alook#5620/new-rn mid-turn and post #2!
    h.server.deleteMessage("/Alook#5620/old-rn", 1);
    addMsg(h, "/Alook#5620/new-rn", "ch_rn", 1, "first-before-rename");
    pushAndWake(h, "/Alook#5620/new-rn", "ch_rn", 2, "second-after-rename", "l_rn2");
    await waitPrompts(h, 2);
    // Message #1 MUST NOT be double-delivered after rename!
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("second-after-rename");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).not.toContain("first-before-rename");

    // Replying with --ack b2 MUST consume BOTH b2 and pre-rename b1 (leaving zero orphan beacons on subsequent commit)!
    const b2Match = h.sessions[0]!.deliveredPrompts[1]!.text.match(/\[ack:([a-z0-9]+)\]/i);
    expect(b2Match).not.toBeNull();
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/new-rn", content: { text: "acked renamed" }, ack: b2Match![1] });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/new-rn")).toBeGreaterThanOrEqual(2);

    const pullAfter = await h.pullViaProxy({ ackPulled: false });
    expect(pullAfter.status).toBe(200);
    expect(pullAfter.json.messages).toEqual([]);
    const commitRes = await h.commitViaProxy({ log: "done", reset: true });
    expect(commitRes.status).toBe(200);
    await delay(80);
    expect(h.sessions).toHaveLength(1);
  });

  it("35. agent:model_switch preserves unacked wake cleanly across config update", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-ms-eq", "ch_ms_eq", 1, "before-switch-eq", "l_mseq1", h.botId, {
      config: { ...DEFAULT_CFG, model: { kind: "custom", id: "gpt-4" }, runtimeConfigRevision: 0 },
    });
    await waitPrompts(h, 1);

    // Switch model to gpt-5 (revision 1) while seq 1 is still unacked!
    emitWs(h, {
      type: "agent:model_switch",
      agentId: h.botId,
      launchId: "l_ms_eq",
      config: { ...DEFAULT_CFG, model: { kind: "custom", id: "gpt-5" }, runtimeConfigRevision: 1 },
    });

    // Wait for S2 to spawn with the model_switch rewake prompt, finish that turn -> idle flushes doorbell replay!
    await completeRecoverySession(h);

    // Doorbell replay MUST deliver unacked seq 1 to S2!
    await waitPromptWithText(h, "before-switch-eq", 1);
  });

  it("36. doorbell replay after memory.commit(reset: true) strips stale sessionId from original agent:wake", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-sid", "ch_sid", 1, "sid-msg-1", "l_sid1", h.botId, { sessionId: "sess_codex_stale" });
    await waitPrompts(h, 1);
    expect(h.sessions[0]!.resumeSessionId).toBe("sess_codex_stale");

    const commitRes = await h.commitViaProxy({ log: "reset", reset: true });
    expect(commitRes.status).toBe(200);

    await waitSessionsAtLeast(h, 2);
    expect(h.sessions[1]!.resumeSessionId).toBeNull();
    await waitPromptWithText(h, "sid-msg-1", 1);
  });

  it("37. stale in-flight pullViaProxy settling with emptyPull after mid-turn steer does NOT wipe active-turn dedup", async () => {
    const h = await openHarness();

    pushAndWake(h, "/Alook#5620/ch-sp", "ch_sp", 1, "root-sp", "l_sp1");
    await waitPrompts(h, 1);
    await h.sendViaProxy({ channel: "/Alook#5620/ch-sp", content: { text: "ack1" } });

    // Start an in-flight pull when inbox is empty, HOLD its HTTP response!
    const releaseStalePull = h.server.holdNextPullResponse();
    const stalePullPromise = h.pullViaProxy({ ackPulled: false });
    await vi.waitFor(() => expect(h.server.pullRequests.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    // While stalePull is in flight, mid-turn steer #10 arrives and is accepted!
    pushAndWake(h, "/Alook#5620/ch-sp", "ch_sp", 10, "steer-10-sp", "l_sp10");
    await waitPromptWithText(h, "steer-10-sp");

    // Now release the stale pull -> returns empty messages: [], hasMore: false (emptyPull: true)!
    // It MUST NOT wipe #10's inCurrentTurn dedup!
    releaseStalePull();
    const staleRes = await stalePullPromise;
    expect(staleRes.status).toBe(200);

    // Next mid-turn steer #11 MUST NOT double-deliver #10!
    pushAndWake(h, "/Alook#5620/ch-sp", "ch_sp", 11, "steer-11-sp", "l_sp11");
    const steer11Prompt = await waitPromptWithText(h, "steer-11-sp");
    expect(steer11Prompt.text).not.toContain("steer-10-sp");
  });

  it("38. non-crash failed turn with queued next-turn wake still delivers Turn 1 unacked message to Turn 2", async () => {
    const h = await openHarness({ queueBusyDeliveries: true, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-ft-a", "ch_fta", 1, "unacked-turn1-msg", "l_ft1");
    await waitPrompts(h, 1);

    // Queue a second wake while Turn 1 is active (`pendingAdmissions.length > 0`).
    pushAndWake(h, "/Alook#5620/ch-ft-b", "ch_ftb", 2, "queued-turn2-msg", "l_ft2");
    await waitQueued(h, 1);

    // Turn 1 fails WITHOUT crashing the session -> Turn 2 immediately starts from queuedSteers!
    await h.sessions[0]!.failTurn();

    await waitPrompts(h, 2);
    // Turn 2 MUST see BOTH Turn 1's unacked message AND Turn 2's message (never filtered out or swallowed)!
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("unacked-turn1-msg");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("queued-turn2-msg");
  });

  it("39. mid-turn bot:updated rename with deferred stop and accepted-but-unacked beacon re-delivers cleanly on S2", async () => {
    const h = await openHarness({ deferFirstStop: true, ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-bu", "ch_bu", 1, "unacked-before-bot-rename", "l_bu1");
    await waitPrompts(h, 1);

    // Mid-turn bot:updated rename while stop is deferred!
    emitWs(h, { type: "bot:updated", botId: h.botId, name: "RenamedBot", discriminator: "0001" });
    await h.waitDeferredStopEntered();
    expect(h.sessions).toHaveLength(1);

    // Release deferred stop -> S1 exits -> S2 spawns and delivers the unacked message!
    h.releaseDeferredStop();
    await waitPromptWithText(h, "unacked-before-bot-rename", 1);
  });

  it.each([true, false])(
    "40. empty cold-spawn JIT pull (skip) racing concurrent server-acked W2 delivers W2 on S2 (sessionSupportsBatchPreparation=%s)",
    async (sessionSupportsBatchPreparation) => {
      const h = await openHarness({ sessionSupportsBatchPreparation });

      // Hold the first cold-spawn JIT pull (which sees 0 unread messages in D1 -> skip)!
      const releaseEmptyPull = h.server.holdNextPullResponse();
      h.wake("/Alook#5620/ch-skip", 1, "l_skip1");
      await vi.waitFor(() => expect(h.server.pullRequests.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });

      // While S1's empty pull is in flight, a brand-new message arrives and W2 is suppressed & server-acked!
      pushAndWake(h, "/Alook#5620/ch-skip-2", "ch_skip2", 10, "must-deliver-after-skip", "l_skip2");
      await waitLaunchOk(h, "l_skip2");

      // Release S1's empty pull -> S1 skips and stops cleanly -> W2 MUST be delivered on S2!
      releaseEmptyPull();
      await waitPromptWithText(h, "must-deliver-after-skip");
    },
  );

  it("41. pre-establish launch failure racing concurrent server-acked W2 preserves W2 on S2 without infinite loop", async () => {
    const h = await openHarness({ deferFirstOpen: true, failStartRetryableOnce: true });

    pushAndWake(h, "/Alook#5620/ch-pe", "ch_pe", 1, "first-pre-est", "l_pe1");
    await h.waitDeferredOpenEntered();

    // Concurrent W2 arrives while S1 is opening (before S1's start rejects!) -> suppressed & server-acked!
    pushAndWake(h, "/Alook#5620/ch-pe", "ch_pe", 2, "second-concurrent-w2", "l_pe2");
    await waitLaunchOk(h, "l_pe2");

    // Release S1 open -> S1's start() rejects (pre-establish failure) -> S2 MUST still deliver W2!
    h.releaseDeferredOpen();
    await waitPromptWithText(h, "second-concurrent-w2", 1);
  });

  it("42. warm-idle established session.send() non-close failure redelivers unread wake on fresh S2", async () => {
    const h = await openHarness({ failSendNonCloseOnce: true });

    pushAndWake(h, "/Alook#5620/ch-wi", "ch_wi", 1, "wi-root", "l_wi1");
    await waitPrompts(h, 1);
    await h.sendViaProxy({ channel: "/Alook#5620/ch-wi", content: { text: "done1" } });
    await h.sessions[0]!.completeTurn();
    await delay(30);

    // Warm-idle S1 receives wake #3 (after bot reply #2) -> session.send() rejects with non-close delivery_failed!
    pushAndWake(h, "/Alook#5620/ch-wi", "ch_wi", 3, "wi-failed-send-3", "l_wi3");

    // S1 stops and S2 MUST redeliver #3!
    await waitPromptWithText(h, "wi-failed-send-3", 1);
  });

  it("43. turn_completed(interrupted) followed by session_closed(crashed) preserves unacked active-turn beacon onto S2", async () => {
    const h = await openHarness({ ignoreAckPulled: true });

    pushAndWake(h, "/Alook#5620/ch-ic", "ch_ic", 1, "interrupted-then-crash-1", "l_ic1");
    await waitPrompts(h, 1);
    await delay(30);

    await h.sessions[0]!.interruptThenCrash();

    await waitSessionsAtLeast(h, 2);
    await waitPromptWithText(h, "interrupted-then-crash-1", 1);
  });

  it("44. pre-establish start rejection racing W2 that enters inFlight during async session.stop() preserves W2 on S2", async () => {
    const h = await openHarness({ failStartRetryableOnce: true, deferFirstStop: true });

    pushAndWake(h, "/Alook#5620/ch-pa", "ch_pa", 1, "pa-w1", "l_pa1");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(1), { timeout: 3000 });
    // Wait for S1 start() to reject and clear l_pa1 while S1's session.stop() is deferred!
    await h.waitDeferredStopEntered();

    // W2 arrives while S1 is still stopping -> enters inFlightLaunchId = "l_pa2" (dirty === false)!
    pushAndWake(h, "/Alook#5620/ch-pa", "ch_pa", 2, "pa-w2-during-stop", "l_pa2");
    await waitLaunchOk(h, "l_pa2");

    // Release S1 stop -> teardown passes dropLaunchId: "l_pa1" -> preserves l_pa2 and delivers on S2!
    h.releaseDeferredStop();
    await waitPromptWithText(h, "pa-w2-during-stop", 1);
  });

  it("45. retryable mid-turn steer command_failed (scope=input, delivery_failed) defers to Turn 2 without dropping", async () => {
    const h = await openHarness({ failBusySteerRetryableOnce: true });

    pushAndWake(h, "/Alook#5620/ch-rs", "ch_rs", 1, "rs-turn1", "l_rs1");
    await waitPrompts(h, 1);
    await h.sendViaProxy({ channel: "/Alook#5620/ch-rs", content: { text: "reply1" } });

    // Mid-turn steer #3 hits transient retryable delivery_failed (scope=input) -> MUST stay deferred until Turn 1 ends!
    pushAndWake(h, "/Alook#5620/ch-rs", "ch_rs", 3, "rs-retryable-steer-3", "l_rs3");
    await delay(60);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Turn 1 finishes cleanly -> #3 MUST be delivered as Turn 2 prompt!
    await h.sessions[0]!.completeTurn();
    await waitPromptWithText(h, "rs-retryable-steer-3");
  });

  it("46. warm-idle admission_started skip racing runtime_config_update + W2 converges config and delivers W2 without deadlock", async () => {
    const h = await openHarness({ sessionSupportsBatchPreparation: false });

    pushAndWake(h, "/Alook#5620/ch-rc", "ch_rc", 1, "rc-turn1", "l_rc1", undefined, {
      config: { ...DEFAULT_CFG, runtimeConfigRevision: 1 },
    });
    await waitPrompts(h, 1);
    await h.sendViaProxy({ channel: "/Alook#5620/ch-rc", content: { text: "reply1" } });
    await h.sessions[0]!.completeTurn();
    await delay(30);

    // Hold W1's JIT inbox pull so S1 sits warm-idle in admission_started.
    const releasePull1 = h.server.holdNextPullResponse();
    h.wake("/Alook#5620/ch-rc", 2, "l_rc_w1");
    await vi.waitFor(() => expect(h.server.pullRequests.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    // While W1 is in admission_started, runtime_config_update defers into pendingRuntimeConfigUpdates
    // and W2 marks WakeCoordinator dirty so when W1 skips, doorbell replays W2 WITHOUT runtimeConfig.
    emitWs(h, {
      type: "agent:runtime_config_update",
      agentId: h.botId,
      config: { ...DEFAULT_CFG, runtime: "claude", runtimeConfigRevision: 2 },
    });
    await delay(20);
    h.wake("/Alook#5620/ch-rc", 3, "l_rc_w2");

    // Hold S2's upcoming pull, then release W1's pull with 0 unread so W1 settles as "skipped".
    const releasePull2 = h.server.holdNextPullResponse();
    releasePull1();

    // Pending runtime config MUST converge (restarting S1 -> S2) without deadlocking W2 in inbox!
    await waitSessionsAtLeast(h, 2);
    addMsg(h, "/Alook#5620/ch-rc", "ch_rc", 3, "rc-w2-after-skip");
    releasePull2();
    await waitPromptWithText(h, "rc-w2-after-skip", 1);
  });

  it("47. mid-turn steer session.send() rejected with reason:'closed' during non-owner crash preserves W2 onto S2 without dropping", async () => {
    const h = await openHarness({ failSendClosedCrashOnce: true });

    pushAndWake(h, "/Alook#5620/ch-cl", "ch_cl", 1, "cl-turn1", "l_cl1");
    await waitPrompts(h, 1);
    await h.sendViaProxy({ channel: "/Alook#5620/ch-cl", content: { text: "reply1" } });

    // Mid-turn steer #3 hits session.send() -> { status: "rejected", reason: "closed" } racing lane crash!
    pushAndWake(h, "/Alook#5620/ch-cl", "ch_cl", 3, "cl-steer-on-crash-3", "l_cl3");

    // S1 crashes, S2 spawns for crash recovery, and once S2 finishes recovery it MUST deliver #3 (never dropped)!
    await completeRecoverySession(h);
    await waitPromptWithText(h, "cl-steer-on-crash-3", 1);
    expect(h.socket.sent.some((f) => f.includes('"code":"closed"'))).toBe(false);
  });

  it("48. bidirectional rollout safety: new daemon talking to old server ignoring ackPulled automatically falls back to [ack:<id>]", async () => {
    const h = await openHarness({ ignoreAckPulled: true });
    pushAndWake(h, "/Alook#5620/ch-compat", "ch_compat", 10, "legacy-server-msg", "l_compat10");
    await waitPrompts(h, 1);
    expect(h.server.pullRequests[0]).toMatchObject({ ackPulled: true });
    expect(h.server.readSeq("/Alook#5620/ch-compat")).toBe(0);

    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    const beacon = extractBeacon(prompt);
    expect(prompt).toContain("legacy-server-msg");
    expect(prompt).toContain(`inbox pull --ack ${beacon}`);
    expect((await h.sendViaProxy({ channel: "/Alook#5620/ch-compat", content: { text: "ok" }, ack: beacon })).json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch-compat")).toBeGreaterThanOrEqual(10);
  });

  it("49. oversized single message (>32 KiB) on idle ackPulled returns 0 acks and falls back to bodiless inbox pull without data loss", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-huge", "ch_huge", 1, "H".repeat(40_000), "l_huge1");
    await waitPrompts(h, 1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).toContain("Use `alook inbox pull`");
    expect(h.server.readSeq("/Alook#5620/ch-huge")).toBe(0);

    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect((pullRes.json.messages as unknown[]).length).toBe(1);
    expect(h.server.readSeq("/Alook#5620/ch-huge")).toBe(1);
  });

  it("50. idle 0-tool silence advances read state with zero extra pull and still enforces 409 on a subsequent newer message", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-silent", "ch_silent", 10, "fyi-only", "l_silent10");
    await waitPrompts(h, 1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).not.toContain("[ack:");
    expect(h.server.readSeq("/Alook#5620/ch-silent")).toBe(10);

    await h.sessions[0]!.completeTurn();
    expect(h.server.pullRequests).toHaveLength(1);
    expect(h.server.ackRequests).toHaveLength(0);

    addMsg(h, "/Alook#5620/ch-silent", "ch_silent", 11, "new-msg-11");
    expect((await h.sendViaProxy({ channel: "/Alook#5620/ch-silent", content: { text: "stale send" } })).json).toMatchObject({ state: "blocked", reason: "unaligned" });
  });

  it("51. P0-1 regression: retryable command_returned on idle ackPulled turn retains server-acked batch and redelivers without message loss", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-ret", "ch_ret", 1, "must-survive-return", "l_ret1");
    await waitPrompts(h, 1);
    expect(h.server.readSeq("/Alook#5620/ch-ret")).toBe(1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).not.toContain("[ack:");

    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("must-survive-return");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).not.toContain("[ack:");
  });

  it("52. P1-3 regression: rolling deploy against server honoring ackPulled but ignoring maxBytes never drops >32 KiB already-acked messages", async () => {
    const h = await openHarness({ ignoreMaxBytes: true });
    const chunk = "R".repeat(12_000);
    addMsgRange(h, "/Alook#5620/ch-roll", "ch_roll", 1, 4, (i) => `roll-${i}-${chunk}`);
    h.wake("/Alook#5620/ch-roll", 4, "l_roll4");
    await waitPrompts(h, 1);
    expect(h.server.readSeq("/Alook#5620/ch-roll")).toBe(4);
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).not.toContain("[ack:");
    for (let i = 1; i <= 4; i += 1) expect(prompt).toContain(`roll-${i}-`);
  });

  it("53. P1-3 regression: partial ackFailed on idle ackPulled emits [ack:<id>] ONLY for the failed channel", async () => {
    const h = await openHarness({ failAckChannels: new Set(["/alook#5620/ch-fail"]) });
    addMsg(h, "/Alook#5620/ch-ok", "ch_ok", 2, "ok-msg");
    pushAndWake(h, "/Alook#5620/ch-fail", "ch_fail", 3, "fail-msg", "l_partial");
    await waitPrompts(h, 1);

    expect(h.server.readSeq("/Alook#5620/ch-ok")).toBe(2);
    expect(h.server.readSeq("/Alook#5620/ch-fail")).toBe(0);
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("ok-msg");
    expect(prompt).toContain("fail-msg");
    const beacon = extractBeacon(prompt);

    expect((await h.sendViaProxy({ channel: "/Alook#5620/ch-ok", content: { text: "reply-ok" } })).json.state).toBe("sent");
    expect((await h.sendViaProxy({ channel: "/Alook#5620/ch-fail", content: { text: "blind-fail" } })).json.state).toBe("blocked");
    expect((await h.sendViaProxy({ channel: "/Alook#5620/ch-fail", content: { text: "reply-fail" }, ack: beacon })).json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch-fail")).toBeGreaterThanOrEqual(3);
  });

  it("54. P0-1 / Claudette P1-1 regression: retry while stash is non-empty pulls read-only and never over-acks or strands #21..#25", async () => {
    const h = await openHarness();
    addMsgRange(h, "/Alook#5620/ch-strand", "ch_strand", 1, 15, (i) => `msg-${i}`);
    h.wake("/Alook#5620/ch-strand", 15, "l_strand_1");
    await waitPrompts(h, 1);
    expect(h.server.readSeq("/Alook#5620/ch-strand")).toBe(15);
    expect(h.server.pullRequests[0]?.ackPulled).toBe(true);

    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });
    addMsgRange(h, "/Alook#5620/ch-strand", "ch_strand", 16, 25, (i) => `msg-${i}`);
    await h.sessions[0]!.completeTurn();

    await waitPrompts(h, 2);
    expect(h.server.pullRequests[1]?.ackPulled).not.toBe(true);
    expect(h.server.readSeq("/Alook#5620/ch-strand")).toBe(15);
    const retryPrompt = h.sessions[0]!.deliveredPrompts[1]!.text;
    expect(retryPrompt).toContain("msg-1");
    expect(retryPrompt).toContain("msg-15");
    expect(retryPrompt).toContain("msg-20");
    expect(retryPrompt).not.toContain("msg-21");

    const rest = await h.pullViaProxy({ ack: extractBeacon(retryPrompt), ackPulled: true });
    expect(rest.status).toBe(200);
    expect((rest.json.messages as Array<{ content?: { text?: string } }>).map((m) => m.content?.text)).toEqual(["msg-21", "msg-22", "msg-23", "msg-24", "msg-25"]);
    expect(h.server.readSeq("/Alook#5620/ch-strand")).toBe(25);
  });

  it("55. Cecilia P1-1 / Claudette P2-2 regression: retryable command_returned racing epoch bump preserves server-acked msg, and bot:removed clears stash", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-ep", "ch_ep", 1, "survive-epoch-bump", "l_ep_1");
    await waitPrompts(h, 1);
    expect(h.server.readSeq("/Alook#5620/ch-ep")).toBe(1);

    emitWs(h, { type: "agent:model_switch", agentId: h.botId, launchId: "l_ms_ep", config: DEFAULT_CFG });
    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });
    await completeRecoverySession(h);

    h.wake("/Alook#5620/ch-ep", 1, "l_ep_2");
    await waitPromptWithText(h, "survive-epoch-bump", 1);

    const activeSession = h.sessions.at(-1)!;
    await activeSession.completeTurn();
    pushAndWake(h, "/Alook#5620/ch-rm", "ch_rm", 1, "removed-bot-secret", "l_rm_1");
    await vi.waitFor(() => expect(activeSession.deliveredPrompts.some((p) => p.text.includes("removed-bot-secret"))).toBe(true), { timeout: 3000 });
    await activeSession.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });

    emitWs(h, { type: "bot:removed", botId: h.botId });
    await delay(40);
    emitWs(h, { type: "bot:added", botId: h.botId, name: "ContractBot", discriminator: "0001" });
    await delay(20);
    pushAndWake(h, "/Alook#5620/ch-rm2", "ch_rm2", 1, "fresh-after-readd", "l_rm_2");
    const freshPrompt = await waitPromptWithText(h, "fresh-after-readd");
    expect(freshPrompt.text).not.toContain("removed-bot-secret");
  });

  it("56. Cecilia P1-2 regression: non-batch queued unread step on torn-down session skips runUnreadPreparation (0 D1 ackPulled mutations)", async () => {
    const h = await openHarness({ sessionSupportsBatchPreparation: false });
    pushAndWake(h, "/Alook#5620/ch-dead", "ch_dead", 1, "first-msg", "l_dead_1");
    await waitPrompts(h, 1);
    await h.sessions[0]!.completeTurn();

    const releasePull2 = h.server.holdNextPullResponse();
    pushAndWake(h, "/Alook#5620/ch-dead", "ch_dead", 2, "mid-pull-msg", "l_dead_2");
    await vi.waitFor(() => expect(h.server.pullRequests).toHaveLength(2), { timeout: 3000 });

    h.wake("/Alook#5620/ch-dead", 3, "l_dead_3");
    emitWs(h, { type: "agent:stop", agentId: h.botId });
    await delay(30);
    releasePull2();
    await delay(60);

    expect(h.server.pullRequests).toHaveLength(2);
    expect(h.server.readSeq("/Alook#5620/ch-dead")).toBe(2);
  });

  it(
    "57. Issue #3164 regression: JIT inbox pull via proxy.fetchUpstream delivers gzip-compressed responses",
    async () => {
    const h = await openHarness({ useProxyUpstreamPool: true, gzipPullResponses: true });
    pushAndWake(h, "/Alook#5620/ch-gzip", "ch_gzip", 1, "hello-from-gzip-selfhosted", "l_gzip_1");
    await waitPrompts(h, 1);

    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("hello-from-gzip-selfhosted");
    expect(h.server.pullAcceptEncodings[0]).toBe("identity");
    expect(h.server.readSeq("/Alook#5620/ch-gzip")).toBe(1);
  });

  it("58. Turn-boundary delivery: busy turn + 5 non-direct channel wakes -> 0 mid-turn steers/pulls, 1 turn-boundary prompt pull (ackPulled:true)", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-root", "ch_root", 1, "start-active-turn", "l_root_1");
    await waitPrompts(h, 1);
    expect(h.server.pullRequests).toHaveLength(1);

    // 5 non-direct bystander messages arrive while Turn 1 is actively working.
    for (let seq = 1; seq <= 5; seq++) {
      addMsg(h, "/Alook#5620/ch-bystander", "ch_bystander", seq, `chatter-${seq}`);
      h.wake("/Alook#5620/ch-bystander", seq, `l_def_${seq}`, h.botId, { direct: false });
    }
    await delay(50);
    // ZERO mid-turn steers and ZERO mid-turn inbox/pull requests!
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);
    expect(h.server.pullRequests).toHaveLength(1);
    expect(h.server.readSeq("/Alook#5620/ch-bystander")).toBe(0);

    // Active turn completes -> drains ONCE as a fresh idle prompt with atomic ackPulled:true covering all 5 messages!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    expect(h.server.pullRequests).toHaveLength(2);
    expect(h.server.pullRequests[1]?.ackPulled).toBe(true);
    expect(h.sessions[0]!.deliveredPrompts[1]!.delivery).toBe("prompt");
    for (let seq = 1; seq <= 5; seq++) {
      expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain(`chatter-${seq}`);
    }
    expect(h.server.readSeq("/Alook#5620/ch-bystander")).toBe(5);

    // Completing Turn 2 emits zero duplicate prompts.
    await h.sessions[0]!.completeTurn();
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2);
  });

  it("59. Turn-boundary delivery: urgent DM/@mention preempts parked non-direct wake mid-turn (steer, autoAck:false) with 0 turn-end double-delivery", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-root", "ch_root", 1, "active-work", "l_root_1");
    await waitPrompts(h, 1);

    // Park a non-direct channel wake mid-turn.
    addMsg(h, "/Alook#5620/ch-bystander", "ch_bystander", 1, "parked-bystander");
    h.wake("/Alook#5620/ch-bystander", 1, "l_def_1", h.botId, { direct: false });
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);
    expect(h.server.pullRequests).toHaveLength(1);

    // Urgent 1:1 DM arrives while still busy -> preempts immediately as a mid-turn steer with read-only pull & valid [ack:xxxx]!
    addMsg(h, "/.dm/gus#1813", "ch_dm", 1, "urgent-owner-dm");
    h.wake("/.dm/gus#1813", 1, "l_dm_1", h.botId, { direct: true });
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.delivery).toBe("steer");
    expect(h.server.pullRequests[1]?.ackPulled).not.toBe(true);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("urgent-owner-dm");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("parked-bystander");
    const beacon = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);

    // Acking via proxy send advances both cursors; completing turn MUST NOT double-deliver!
    const sendRes = await h.sendViaProxy({ channel: "/.dm/gus#1813", content: { text: "on it" }, ack: beacon });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    await h.sessions[0]!.completeTurn();
    await delay(50);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2);
  });

  it("60. Turn-boundary delivery: deferred main-bot unread drains immediately when main bot's turn ends even while a local clone stays working", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-root", "ch_root", 1, "main-turn-1", "l_main_1");
    await waitPrompts(h, 1);

    // Spawn a working local clone via proxy so the bot has an active working clone.
    const createRes = await fetch(`${h.daemon.proxyUrl}/__alook/local/clones`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.voucher()}`, "content-type": "application/json" },
      body: JSON.stringify({ purpose: "long background clone" }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { handle?: string; clone?: { handle: string } };
    const cloneHandle = created.handle ?? created.clone?.handle ?? "";
    const msgRes = await fetch(`${h.daemon.proxyUrl}/__alook/local/clones/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${h.voucher()}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/.local/clones", text: `@${cloneHandle} stay busy` }),
    });
    expect(msgRes.status).toBe(200);
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    // Non-direct unread arrives for main bot while both main bot and clone are working -> stays parked.
    addMsg(h, "/Alook#5620/ch-team", "ch_team", 1, "team-update-while-clone-busy");
    h.wake("/Alook#5620/ch-team", 1, "l_team_1", h.botId, { direct: false });
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Main bot finishes Turn 1 while clone (sessions[1]) stays working -> main bot MUST drain immediately!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.delivery).toBe("prompt");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("team-update-while-clone-busy");
  });

  it("61. P0-1 regression: cold-spawn direct:false wake + direct:true arrival before beginInboxPull never preempts or double-dispatches", async () => {
    const h = await openHarness({ deferFirstOpen: true });

    // Cold-spawn wake with direct:false enters starting (sessionFactory held before beginInboxPull).
    addMsg(h, "/Alook#5620/ch-cold", "ch_cold", 1, "cold-non-direct");
    h.wake("/Alook#5620/ch-cold", 1, "l_cold_def", h.botId, { direct: false });
    await h.waitDeferredOpenEntered();

    // Direct DM arrives before beginInboxPull runs -> MUST NOT preempt L1 or double-dispatch!
    addMsg(h, "/.dm/gus#1813", "ch_dm", 1, "mid-open-dm");
    h.wake("/.dm/gus#1813", 1, "l_cold_dm", h.botId, { direct: true });
    await delay(30);

    h.releaseDeferredOpen();
    await waitPrompts(h, 1);
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).toContain("cold-non-direct");
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).toContain("mid-open-dm");

    await h.sessions[0]!.completeTurn();
    await delay(50);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);
  });

  it("62. R2 P1-2 regression (supportsBatch): trailing deferred unread stays parked during Turn 2 (E1) and urgent DM preempts mid-Turn-2", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-root", "ch_root", 1, "turn-1-root", "l_r1");
    await waitPrompts(h, 1);

    // Send non-unread event E1 mid-Turn-1, then return it as retryable so E1 parks in inbox with next_turn.
    emitWs(h, {
      type: "agent:event",
      agentId: h.botId,
      launchId: "l_ev_1",
      config: DEFAULT_CFG,
      prompt: "scheduled-turn-2-event",
    });
    await waitPrompts(h, 2);
    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });

    // Park deferred non-direct unread W1 behind E1.
    addMsg(h, "/Alook#5620/ch-bystander", "ch_bystander", 1, "bystander-behind-e1");
    h.wake("/Alook#5620/ch-bystander", 1, "l_def_w1", h.botId, { direct: false });
    await delay(40);
    expect(h.server.pullRequests).toHaveLength(1);

    // Turn 1 ends -> E1 starts Turn 2 while W1 stays parked (0 inbox/pull for W1 yet!).
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("scheduled-turn-2-event");
    expect(h.server.pullRequests).toHaveLength(1);

    // Urgent DM arrives mid-Turn-2 -> preempts parked W1 immediately as a Turn 2 steer!
    addMsg(h, "/.dm/gus#1813", "ch_dm", 1, "urgent-dm-mid-turn-2");
    h.wake("/.dm/gus#1813", 1, "l_dm_t2", h.botId, { direct: true });
    await waitPrompts(h, 4);
    expect(h.sessions[0]!.deliveredPrompts[3]!.delivery).toBe("steer");
    expect(h.sessions[0]!.deliveredPrompts[3]!.text).toContain("urgent-dm-mid-turn-2");
    expect(h.sessions[0]!.deliveredPrompts[3]!.text).toContain("bystander-behind-e1");
  });

  it("63. R2 P1-2 regression (!supportsBatch): trailing deferred unread behind E1 never steers Turn 2 and drains on Turn 3 prompt", async () => {
    const h = await openHarness({ sessionSupportsBatchPreparation: false });
    pushAndWake(h, "/Alook#5620/ch-root", "ch_root", 1, "nb-turn-1", "l_nb1");
    await waitPrompts(h, 1);

    emitWs(h, {
      type: "agent:event",
      agentId: h.botId,
      launchId: "l_nb_ev",
      config: DEFAULT_CFG,
      prompt: "nb-turn-2-event",
    });
    await waitPrompts(h, 2);
    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });

    addMsg(h, "/Alook#5620/ch-bystander", "ch_bystander", 1, "nb-bystander-w1");
    h.wake("/Alook#5620/ch-bystander", 1, "l_nb_def", h.botId, { direct: false });
    await delay(40);
    expect(h.server.pullRequests).toHaveLength(1);

    // Turn 1 ends -> E1 starts Turn 2; W1 stays parked (0 mid-Turn-2 steer / 0 pull!).
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 3);
    await delay(50);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("nb-turn-2-event");
    expect(h.server.pullRequests).toHaveLength(1);

    // Turn 2 ends -> W1 drains cleanly as Turn 3 prompt with atomic ackPulled:true!
    await h.sessions[0]!.completeTurn();
    await waitPrompts(h, 4);
    expect(h.sessions[0]!.deliveredPrompts[3]!.delivery).toBe("prompt");
    expect(h.sessions[0]!.deliveredPrompts[3]!.text).toContain("nb-bystander-w1");
    expect(h.server.pullRequests).toHaveLength(2);
    expect(h.server.pullRequests[1]?.ackPulled).toBe(true);
  });

  it("64. R3 P1-1 regression: warm-idle W1 pull + W2(direct:false) during pull -> W3 urgent DM mid-Turn-2 steers immediately", async () => {
    const h = await openHarness();
    pushAndWake(h, "/Alook#5620/ch-root", "ch_root", 1, "turn-1-warm", "l_warm_1");
    await waitPrompts(h, 1);
    await h.sessions[0]!.completeTurn();
    await delay(20);

    // Hold W1's warm-idle inbox/pull so W2(direct:false) arrives while W1 is mid-pull!
    const releasePull = h.server.holdNextPullResponse();
    addMsg(h, "/Alook#5620/ch-root", "ch_root", 2, "turn-2-w1");
    h.wake("/Alook#5620/ch-root", 2, "l_warm_w1", h.botId, { direct: true });
    await vi.waitFor(() => expect(h.server.pullRequests).toHaveLength(2), { timeout: 3000 });

    // W2(direct:false) arrives during W1's pull (queued dirty in WakeCoordinator).
    addMsg(h, "/Alook#5620/ch-bystander", "ch_bystander", 1, "w2-during-w1-pull");
    h.wake("/Alook#5620/ch-bystander", 1, "l_warm_w2", h.botId, { direct: false });
    releasePull();

    // W1 starts Turn 2; W2 parks in agent.inbox with inFlightDeferred=true (no mid-Turn-2 steer for W2).
    await waitPrompts(h, 2);
    await delay(40);
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2);
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("turn-2-w1");

    // Urgent DM W3 arrives mid-Turn-2 -> MUST preempt parked W2 and steer immediately!
    addMsg(h, "/.dm/gus#1813", "ch_dm", 1, "urgent-dm-w3-preempts-w2");
    h.wake("/.dm/gus#1813", 1, "l_warm_w3", h.botId, { direct: true });
    await waitPrompts(h, 3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.delivery).toBe("steer");
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("urgent-dm-w3-preempts-w2");
  });
});
