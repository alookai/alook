import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentMessage, AgentSession, AgentSessionResult, BuiltinBackendId, BuiltinBackendSpecs } from "@alook/agent-driver";
import { createDaemon, type RunningDaemon } from "./create-daemon.js";
import type { AgentBackend as Driver } from "../drivers/index.js";
import { FakeSocket, fakeDriver, taggedStubLogger } from "../test-utils/daemon-test-harness.js";

type TestSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
type TestEvent = AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>;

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
  sendRequests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startMockAlookServer(
  botId: string,
  extraBotIds: string[] = [],
  serverOpts: {
    ignoreAckPulled?: boolean;
    ignoreMaxBytes?: boolean;
    failAckChannels?: ReadonlySet<string>;
  } = {},
): Promise<MockAlookServer> {
  const allBotIds = [botId, ...extraBotIds];
  const messages: MockServerMessage[] = [];
  const readState = new Map<string, number>();
  const readStateById = new Map<string, number>();
  const ackRequests: Array<Record<string, unknown>> = [];
  const pullRequests: Array<Record<string, unknown>> = [];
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
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          bots: allBotIds.map((id, idx) => ({
            id,
            name: idx === 0 ? "ContractBot" : `ContractBot${idx + 1}`,
            discriminator: String(idx + 1).padStart(4, "0"),
            runtime: "codex",
          })),
        }));
        return;
      }
      if (url.includes("/enroll-agent")) {
        const enrolledId = typeof body.agentId === "string" ? body.agentId : botId;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ runnerKey: `rk_${enrolledId}` }));
        return;
      }
      if (url.startsWith("/api/community/daemon/follow")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ follows: {} }));
        return;
      }
      if (url.startsWith("/api/community/daemon/im-triggers")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ triggers: [] }));
        return;
      }
      if (url === "/api/community/users/me/inbox/ack") {
        ackRequests.push(body);
        const cursors = Array.isArray(body.cursors) ? body.cursors as Array<{ channel: string; seq: number }> : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(bump(cursors)));
        return;
      }
      if (url === "/api/community/users/me/inbox/pull") {
        pullRequests.push(body);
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
          let wireMessages = page.map((m) => ({
            channel: m.channel,
            seq: `#${m.seq}`,
            sender: m.sender,
            content: { text: m.text },
            time: "2026-12-10T12:00:00Z",
          }));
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
          const okAckCursors = serverOpts.failAckChannels
            ? ackCursors.filter((c) => !serverOpts.failAckChannels!.has(keyFor(c.channel)))
            : ackCursors;
          const failedAckCursors = serverOpts.failAckChannels
            ? ackCursors
                .filter((c) => serverOpts.failAckChannels!.has(keyFor(c.channel)))
                .map((c) => ({ ...c, code: "transient_error", error: "transient ack failure" }))
            : [];
          const postApplied = shouldAckPulled && okAckCursors.length > 0 ? bump(okAckCursors).applied : [];
          const mergedApplied = new Map<string, { channel: string; seq: number }>();
          for (const item of [...preApplied, ...postApplied]) {
            const k = keyFor(item.channel);
            const prev = mergedApplied.get(k);
            if (!prev || item.seq > prev.seq) mergedApplied.set(k, item);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            messages: wireMessages,
            hasMore,
            markedCount: 0,
            ...(ackCursors.length > 0 ? { ackCursors } : {}),
            ...(preCursors.length > 0 || shouldAckPulled
              ? { ackApplied: [...mergedApplied.values()], ackFailed: failedAckCursors }
              : {}),
          }));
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
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ state: "blocked", reason: "unaligned", unreadCount: latestSeq - seen, latestSeq }));
          return;
        }
        const newSeq = latestSeq + 1;
        readState.set(targetKey, newSeq);
        const applied = cursors.length > 0 ? bump(cursors).applied : [];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          state: "sent",
          message: {
            channel: targetChannel,
            seq: `#${newSeq}`,
            sender: "@ContractBot#0001",
            content: body.content ?? { text: "" },
            time: "2026-12-10T12:00:01Z",
          },
          ...(cursors.length > 0 ? { ackApplied: applied } : {}),
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ attempted: 0 }));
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
  wake: (channel: string, latestSeq: number, launchId: string, forBotId?: string, extra?: { sessionId?: string; config?: Record<string, unknown> }) => void;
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
}

async function createContractHarness(opts: HarnessOptions = {}): Promise<ContractHarness> {
  const botId = "bot_contract";
  const extraBotIds = opts.extraBotIds ?? [];
  const server = await startMockAlookServer(botId, extraBotIds, {
    ignoreAckPulled: opts.ignoreAckPulled,
    ignoreMaxBytes: opts.ignoreMaxBytes,
    failAckChannels: opts.failAckChannels,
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
  let releaseOpen: (() => void) | null = null;
  const openGate = opts.deferFirstOpen
    ? new Promise<void>((resolve) => { releaseOpen = resolve; })
    : null;
  let releaseStop: (() => void) | null = null;
  const stopGate = opts.deferFirstStop
    ? new Promise<void>((resolve) => { releaseStop = resolve; })
    : null;
  let releaseSendReject: (() => void) | null = null;
  const sendRejectGate = opts.deferFirstSendReject
    ? new Promise<void>((resolve) => { releaseSendReject = resolve; })
    : null;

  const daemon = await createDaemon({
    serverUrl: server.url,
    machineKey: "cmk_contract",
    workingDirectoryBase,
    capabilities: ["send", "read"],
    runtimeReport: [
      { id: "codex", available: true, version: "1.0.0" },
      { id: "claude", available: true, version: "1.0.0" },
    ],
    providerQuotaReader: async () => null,
    sessionSupportsBatchPreparation: opts.sessionSupportsBatchPreparation ?? true,
    driverFor: () => fakeDriver("codex") as unknown as Driver,
    webSocketFactory: (url: string) => {
      const sock = new FakeSocket(url);
      sockets.push(sock);
      return sock as never;
    },
    logger: taggedStubLogger("contract"),
    sessionFactory: async ({ ctx, prepareDeliveryBatch }) => {
      openAttempts += 1;
      if (opts.failOpenOnce && openAttempts === 1) {
        throw new Error("transient open failure");
      }
      if (openGate && openAttempts === 1) {
        await openGate;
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
        while (eventWaiters.length > 0) {
          eventWaiters.shift()!({ value: undefined as never, done: true });
        }
      };
      const events: AsyncIterable<TestEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (eventQueue.length > 0) {
              return Promise.resolve({ value: eventQueue.shift()!, done: false });
            }
            if (eventsClosed) {
              return Promise.resolve({ value: undefined as never, done: true });
            }
            return new Promise<IteratorResult<TestEvent>>((resolve) => {
              eventWaiters.push(resolve);
            });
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
        const full = {
          ...event,
          sequence: Date.now(),
          sessionInstanceId,
          at: Date.now(),
        } as unknown as TestEvent;
        if (eventWaiters.length > 0) {
          eventWaiters.shift()!({ value: full, done: false });
        } else {
          eventQueue.push(full);
        }
        await Promise.resolve();
        await Promise.resolve();
      };

      const checkAdmit = (msg: AgentMessage): { ok: true } | { ok: false } => {
        const payload = JSON.stringify([msg.kind, msg.text, msg.sequence]);
        const prev = admittedPayloads.get(msg.id);
        if (prev) {
          const canRetryUnadmitted = !prev.admitted && prev.retryableFailure;
          if (!canRetryUnadmitted && (!prev.returned || prev.payload !== payload)) {
            return { ok: false };
          }
        }
        admittedPayloads.set(msg.id, { payload, admitted: false, returned: false, retryableFailure: false });
        return { ok: true };
      };

      const executeBatch = async (batch: AgentMessage[], delivery: "prompt" | "steer") => {
        if (delivery === "prompt") preparingTurn = true;
        let prepared: AgentMessage[];
        try {
          prepared = prepareDeliveryBatch
            ? [...await prepareDeliveryBatch(batch, { delivery })]
            : batch;
        } finally {
          if (delivery === "prompt") preparingTurn = false;
        }
        if (prepared.length === 0) {
          return { status: "skipped" as const, commandId: batch[0]!.id };
        }
        const idx = globalDeliveryCount++;
        const first = prepared[0]!;
        if (opts.rejectBeforeAcceptAt?.(idx)) {
          const rec = admittedPayloads.get(first.id);
          if (rec) rec.retryableFailure = true;
          await emit({
            type: "command_failed",
            scope: "input",
            commandId: first.id,
            turnId: activeTurnId,
            error: {
              category: "cancelled",
              code: "turn_completed_before_command_acceptance",
              message: "turn completed before acceptance",
              retryable: true,
            },
          });
          return {
            status: "rejected" as const,
            reason: "turn_completed_before_command_acceptance",
            error: {
              category: "cancelled" as const,
              code: "turn_completed_before_command_acceptance",
              message: "turn completed before acceptance",
              retryable: true,
            },
          };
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

      const handle: ControlledSessionHandle = {
        agentId: ctx.agentId,
        sessionId,
        resumeSessionId: ctx.config.sessionId ?? null,
        deliveredPrompts,
        queuedSteers,
        completeTurn: async () => {
          if (!turnActive) return;
          const completedIds = [...activeTurnCommandIds];
          const completedTurn = activeTurnId;
          turnActive = false;
          sessionState = "idle";
          activeTurnCommandIds.length = 0;
          await emit({
            type: "turn_completed",
            turnId: completedTurn,
            commandIds: completedIds,
            result: { outcome: "completed" },
          });
          if (queuedSteers.length > 0 && sessionState !== "closed") {
            const nextBatch = queuedSteers.splice(0, queuedSteers.length);
            await executeBatch(nextBatch, "prompt");
          }
        },
        failTurn: async () => {
          if (!turnActive) return;
          const completedIds = [...activeTurnCommandIds];
          const completedTurn = activeTurnId;
          turnActive = false;
          sessionState = "idle";
          activeTurnCommandIds.length = 0;
          await emit({
            type: "turn_completed",
            turnId: completedTurn,
            commandIds: completedIds,
            result: {
              outcome: "failed",
              error: { category: "runtime", code: "turn_failed", message: "non-crash turn failure", retryable: true },
            },
          });
          if (queuedSteers.length > 0 && sessionState !== "closed") {
            const nextBatch = queuedSteers.splice(0, queuedSteers.length);
            await executeBatch(nextBatch, "prompt");
          }
        },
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
          const queued = queuedSteers.splice(0, queuedSteers.length);
          for (const q of queued) {
            await emit({
              type: "command_failed",
              scope: "turn",
              commandId: q.id,
              turnId: activeTurn,
              error: { category: "process", code: "session_closed", message: "Session closed", retryable: false },
            });
          }
          if (wasActive && activeTurn) {
            await emit({
              type: "turn_completed",
              turnId: activeTurn,
              commandIds: activeIds,
              result: { outcome: "failed" },
            });
          }
          const result: AgentSessionResult = { outcome: "crashed", exitCode: 1, signal: null, cleanup: { status: "released" } } as unknown as AgentSessionResult;
          await emit({ type: "session_closed", result });
          closeEvents();
          resolveDone(result);
          await Promise.resolve();
        },
        interruptThenCrash: async () => {
          const activeIds = [...activeTurnCommandIds];
          const activeTurn = activeTurnId;
          turnActive = false;
          sessionState = "closed";
          await emit({
            type: "turn_completed",
            turnId: activeTurn,
            commandIds: activeIds,
            result: { outcome: "interrupted" },
          });
          const result: AgentSessionResult = { outcome: "crashed", exitCode: 1, signal: null, cleanup: { status: "released" } } as unknown as AgentSessionResult;
          await emit({ type: "session_closed", result });
          closeEvents();
          resolveDone(result);
          await Promise.resolve();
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
        }) as ReturnType<TestSession["snapshot"]>,
        start: async (msg) => {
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
        send: async (msg) => {
          const sendIdx = globalSendCount++;
          if (sendRejectGate && sendIdx === 0) {
            await sendRejectGate;
            return {
              status: "rejected",
              reason: "turn_completed_before_command_acceptance",
              error: {
                category: "cancelled",
                code: "turn_completed_before_command_acceptance",
                message: "turn completed before acceptance",
                retryable: true,
              },
            } as never;
          }
          if (opts.failSendClosedCrashOnce && sendIdx === 0) {
            queueMicrotask(() => { void handle.crash(); });
            return { status: "rejected", reason: "closed" } as never;
          }
          if (opts.failSendNonCloseOnce && sendIdx === 0) {
            return {
              status: "rejected",
              reason: "delivery_failed",
              error: {
                category: "process",
                code: "delivery_failed",
                message: "simulated warm-idle send failure",
                retryable: false,
              },
            } as never;
          }
          if (opts.failBusySteerRetryableOnce && sendIdx === 0) {
            await emit({
              type: "command_failed",
              scope: "input",
              commandId: msg.id,
              turnId: activeTurnId,
              error: {
                category: "runtime",
                code: "delivery_failed",
                message: "transient busy steer delivery failure",
                retryable: true,
              },
            });
            return {
              status: "rejected",
              reason: "delivery_failed",
              error: {
                category: "runtime",
                code: "delivery_failed",
                message: "transient busy steer delivery failure",
                retryable: true,
              },
            } as never;
          }
          if (opts.rejectSendBeforePrepareAt?.(sendIdx)) {
            return {
              status: "rejected",
              reason: "turn_completed_before_command_acceptance",
              error: {
                category: "cancelled",
                code: "turn_completed_before_command_acceptance",
                message: "turn completed before batch preparation",
                retryable: true,
              },
            } as never;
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
            if (stopGate && ++stopAttempts === 1) {
              await stopGate;
            }
            turnActive = false;
            sessionState = "closed";
            const queued = queuedSteers.splice(0, queuedSteers.length);
            for (const q of queued) {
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

  return {
    botId,
    workdir: join(workingDirectoryBase, botId),
    server,
    daemon,
    socket,
    voucher: (forBotId) => (forBotId ? vouchersByBot.get(forBotId) ?? "" : latestVoucher),
    sessions,
    releaseDeferredOpen: () => { releaseOpen?.(); },
    releaseDeferredStop: () => { releaseStop?.(); },
    releaseDeferredSendReject: () => { releaseSendReject?.(); },
    wake: (channel, latestSeq, launchId, forBotId = botId, extra) => {
      socket.emit("message", JSON.stringify({
        type: "agent:wake",
        agentId: forBotId,
        config: extra?.config ?? { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
        launchId,
        ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
        unreadNotice: { kind: "unread_notice", channel, latestSeq },
      }));
    },
    sendViaProxy: async (body, forBotId) => {
      const token = forBotId ? vouchersByBot.get(forBotId) ?? latestVoucher : latestVoucher;
      const res = await fetch(`${daemon.proxyUrl}/api/community/channels/resolve/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
    pullViaProxy: async (body, forBotId) => {
      const token = forBotId ? vouchersByBot.get(forBotId) ?? latestVoucher : latestVoucher;
      const res = await fetch(`${daemon.proxyUrl}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
    commitViaProxy: async (body) => {
      const res = await fetch(`${daemon.proxyUrl}/__alook/local/commit`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${latestVoucher}`,
          "content-type": "application/json",
          connection: "close",
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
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

const activeCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn();
  }
});

describe("Unread delivery & explicit ack behavioral contract (architecture-agnostic)", () => {
  it("1. idle atomic pull+ack omits beacon (0-tool silence + 409 on newer msg) while mid-turn steer keeps read-only pre-pull + [ack:<id>]", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 10, sender: "@gus#1813", text: "first msg" });
    h.wake("/Alook#5620/general", 10, "l_10");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    const idlePrompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(idlePrompt).toContain("first msg");
    expect(idlePrompt).not.toContain("[ack:");
    expect(idlePrompt).not.toContain("--ack");
    expect(h.server.pullRequests[0]).toMatchObject({ max: 20, maxBytes: 32 * 1024, ackPulled: true });
    expect(h.server.ackRequests).toHaveLength(0);
    expect(h.server.readSeq("/Alook#5620/general")).toBe(10);

    // Mid-turn steer uses read-only pre-pull (no ackPulled) and carries [ack:<id>] beacon.
    h.server.addMessage({ channel: "/Alook#5620/general", channelId: "ch_gen", seq: 11, sender: "@gus#1813", text: "mid-turn steer" });
    h.wake("/Alook#5620/general", 11, "l_11");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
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
    const h = await createContractHarness({ queueBusyDeliveries: true, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch", channelId: "ch_1", seq: 10, sender: "@gus#1813", text: "msg-10" });
    h.wake("/Alook#5620/ch", 10, "l_10");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    const b1 = extractBeacon(h.sessions[0]!.deliveredPrompts[0]!.text);

    // While Turn 1 is active, #11 queues and #12 coalesces behind it.
    h.server.addMessage({ channel: "/Alook#5620/ch", channelId: "ch_1", seq: 11, sender: "@gus#1813", text: "msg-11" });
    h.wake("/Alook#5620/ch", 11, "l_11");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });
    h.server.addMessage({ channel: "/Alook#5620/ch", channelId: "ch_1", seq: 12, sender: "@gus#1813", text: "msg-12" });
    h.wake("/Alook#5620/ch", 12, "l_12");
    await new Promise((r) => setTimeout(r, 30));

    // Bot runs `inbox pull --ack b1` or sends to another channel with `--ack b1` (acks ONLY #10).
    const ackRes = await h.sendViaProxy({ channel: "/Alook#5620/other", content: { text: "side note" }, ack: b1 });
    expect(ackRes.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch")).toBe(10);
    // Must NOT have dispatched a duplicate queued wake into Turn 1.
    expect(h.sessions[0]!.queuedSteers).toHaveLength(1);

    // Completing Turn 1 delivers ONE Turn 2 with BOTH #11 and #12 (and NOT already-acked #10).
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    const turn2 = h.sessions[0]!.deliveredPrompts[1]!.text;
    expect(turn2).toContain("msg-11");
    expect(turn2).toContain("msg-12");
    expect(turn2).not.toContain("msg-10");
  });

  it("3. delivery cancelled before acceptance never pollutes cumulative --ack on a later delivery", async () => {
    const h = await createContractHarness({ rejectBeforeAcceptAt: (idx) => idx === 1, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-root", channelId: "ch_r", seq: 1, sender: "@gus#1813", text: "root" });
    h.wake("/Alook#5620/ch-root", 1, "l_1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Delivery index 1 (ch-unacc#5) is cancelled before acceptance.
    h.server.addMessage({ channel: "/Alook#5620/ch-unacc", channelId: "ch_u", seq: 5, sender: "@gus#1813", text: "cancelled" });
    h.wake("/Alook#5620/ch-unacc", 5, "l_u5");
    await new Promise((r) => setTimeout(r, 40));

    // Delete ch-unacc#5 from next pull (simulating truncation) and finish Turn 1, then wake ch-ok#9.
    h.server.deleteMessage("/Alook#5620/ch-unacc", 5);
    await h.sessions[0]!.completeTurn();
    h.server.addMessage({ channel: "/Alook#5620/ch-ok", channelId: "ch_o", seq: 9, sender: "@gus#1813", text: "ok-msg" });
    h.wake("/Alook#5620/ch-ok", 9, "l_o9");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts.some((p) => p.text.includes("ok-msg"))).toBe(true), { timeout: 3000 });
    const bOk = extractBeacon(h.sessions[0]!.deliveredPrompts.find((p) => p.text.includes("ok-msg"))!.text);

    // Acking bOk must NOT advance ch-unacc!
    const pullRes = await h.pullViaProxy({ ack: bOk, ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-ok")).toBe(9);
    expect(h.server.readSeq("/Alook#5620/ch-unacc")).toBe(0);
  });

  it("4a. retryable command_returned after command_accepted rolls back beacon, retries without duplicate_conflict, and emits zero extra turn", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch", channelId: "ch_1", seq: 1, sender: "@gus#1813", text: "turn1" });
    h.wake("/Alook#5620/ch", 1, "l_1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Mid-turn steer #2 is accepted then returned retryable.
    h.server.addMessage({ channel: "/Alook#5620/ch", channelId: "ch_1", seq: 2, sender: "@gus#1813", text: "returned-steer" });
    h.wake("/Alook#5620/ch", 2, "l_2");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    const returnedBeacon = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);

    await h.sessions[0]!.returnLastCommand({ retryable: true });
    // Rolled-back beacon must NOT advance D1 if someone mistakenly uses it!
    await h.pullViaProxy({ ack: returnedBeacon, ackPulled: false });
    expect(h.server.readSeq("/Alook#5620/ch")).toBe(0);

    // Completing Turn 1 runs EXACTLY ONE retry turn (no duplicate_conflict, no extra turn!).
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("returned-steer");
    expect(h.sessions).toHaveLength(1); // Live session was NOT killed by duplicate_conflict!
  });

  it("4c. retryable command_returned on mid-turn steer NEVER double-dispatches a duplicate Turn 3 after Turn 2 finishes", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-dd", channelId: "ch_dd", seq: 1, sender: "@gus#1813", text: "dd-root" });
    h.wake("/Alook#5620/ch-dd", 1, "l_dd1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Mid-turn steer #2 is accepted then returned retryable.
    h.server.addMessage({ channel: "/Alook#5620/ch-dd", channelId: "ch_dd", seq: 2, sender: "@gus#1813", text: "dd-steer" });
    h.wake("/Alook#5620/ch-dd", 2, "l_dd2");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Completing Turn 1 runs Turn 2 (the single retry of #2). Completing Turn 2 MUST NOT spawn a duplicate Turn 3!
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    await h.sessions[0]!.completeTurn();
    await new Promise((r) => setTimeout(r, 60));

    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("dd-steer");
  });

  it("4b. non-retryable command_returned after command_accepted rolls back beacon AND allows durable wake replay", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 1, sender: "@gus#1813", text: "root-a" });
    h.wake("/Alook#5620/ch-a", 1, "l_a1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    h.server.addMessage({ channel: "/Alook#5620/ch-b", channelId: "ch_b", seq: 5, sender: "@gus#1813", text: "dropped-b" });
    h.wake("/Alook#5620/ch-b", 5, "l_b5");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });

    await h.sessions[0]!.returnLastCommand({ retryable: false, evidence: "unknown" });

    // Server durable wake replay for ch-b#5 must NOT be suppressed!
    h.wake("/Alook#5620/ch-b", 5, "l_b5_replay");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("dropped-b");
  });

  it("5. truncated delivery (>20 messages) atomically acks ONLY returned batch, fires zero mid-turn steer storms, and keeps remainder pullable", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    for (let i = 1; i <= 25; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/burst", channelId: "ch_b", seq: i, sender: "@gus#1813", text: `b-${i}` });
    }
    h.wake("/Alook#5620/burst", 25, "l_burst");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 60));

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
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    const payload = "x".repeat(10_000);
    for (let i = 1; i <= 4; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/big", channelId: "ch_big", seq: i, sender: "@gus#1813", text: `m${i}-${payload}` });
    }
    h.wake("/Alook#5620/big", 4, "l_big");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 60));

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
    const h = await createContractHarness({ holdFirstAccepted: true, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-old", channelId: "ch_old", seq: 5, sender: "@gus#1813", text: "pre-boundary" });
    h.wake("/Alook#5620/ch-old", 5, "l_old5");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    const oldCommandId = h.sessions[0]!.deliveredPrompts[0]!.id;
    const cfg = { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } };
    // Hide ch-old from any post-boundary pull (simulating truncation) so the ONLY way ch-old#5
    // could be acked is if S1's stale buffered command_accepted revived S1's pre-boundary beacon!
    h.server.deleteMessage("/Alook#5620/ch-old", 5);

    // Server emits session boundary BEFORE old session's buffered command_accepted drains.
    if (boundary === "agent:reset") {
      h.socket.emit("message", JSON.stringify({ type: "agent:reset", agentId: h.botId, launchId: "l_reset", config: cfg }));
    } else if (boundary === "machine:reset_all") {
      h.socket.emit("message", JSON.stringify({ type: "machine:reset_all", resets: [{ agentId: h.botId, launchId: "l_reset_all", config: cfg }] }));
    } else if (boundary === "agent:stop") {
      h.socket.emit("message", JSON.stringify({ type: "agent:stop", agentId: h.botId }));
    } else if (boundary === "agent:model_switch") {
      h.socket.emit("message", JSON.stringify({ type: "agent:model_switch", agentId: h.botId, launchId: "l_ms", config: cfg }));
    } else {
      h.socket.emit("message", JSON.stringify({ type: "bot:removed", botId: h.botId }));
    }

    // Stale buffered command_accepted arrives from dying session!
    await h.sessions[0]!.emitStaleAccepted(oldCommandId);
    await new Promise((r) => setTimeout(r, 40));

    if (boundary === "bot:removed") {
      h.socket.emit("message", JSON.stringify({ type: "bot:added", botId: h.botId, name: "ContractBot", discriminator: "0001" }));
      await new Promise((r) => setTimeout(r, 20));
    }

    // Wake post-boundary session with ch-new#2.
    h.server.addMessage({ channel: "/Alook#5620/ch-new", channelId: "ch_new", seq: 2, sender: "@gus#1813", text: "post-boundary" });
    h.wake("/Alook#5620/ch-new", 2, "l_new2");
    await vi.waitFor(() => expect(h.sessions.some((s) => s.deliveredPrompts.some((p) => p.text.includes("post-boundary")))).toBe(true), { timeout: 3000 });

    const newPrompt = h.sessions.flatMap((s) => s.deliveredPrompts).find((p) => p.text.includes("post-boundary"))!;
    const bNew = extractBeacon(newPrompt.text);
    const pullRes = await h.pullViaProxy({ ack: bNew, ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-new")).toBe(2);
    // CRITICAL P0 INVARIANT: pre-boundary ch-old must NOT be swallowed!
    expect(h.server.readSeq("/Alook#5620/ch-old")).toBe(0);
  });

  it("7. agent:model_switch strictly bumps sessionEpoch and clears pre-switch beacons (zero special cases)", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ms-root", channelId: "ch_ms_root", seq: 1, sender: "@gus#1813", text: "root" });
    h.wake("/Alook#5620/ch-ms-root", 1, "l_ms1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Mid-turn steer delivers ch-ms#7 with an explicit [ack:<id>] beacon.
    h.server.addMessage({ channel: "/Alook#5620/ch-ms", channelId: "ch_ms", seq: 7, sender: "@gus#1813", text: "before switch" });
    h.wake("/Alook#5620/ch-ms", 7, "l_ms7");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    const b1 = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);

    h.socket.emit("message", JSON.stringify({
      type: "agent:model_switch",
      agentId: h.botId,
      launchId: "l_ms_switch",
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
    }));
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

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
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-crash", channelId: "ch_cr", seq: 4, sender: "@gus#1813", text: "before crash" });
    h.wake("/Alook#5620/ch-crash", 4, "l_cr4");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Subprocess crashes before turn_completed and before acking #4.
    await h.sessions[0]!.crash();
    await new Promise((r) => setTimeout(r, 40));

    // Next wake on another channel must still deliver unacked ch-crash#4 (never filtered out!).
    h.server.addMessage({ channel: "/Alook#5620/ch-after", channelId: "ch_af", seq: 1, sender: "@gus#1813", text: "after crash" });
    h.wake("/Alook#5620/ch-after", 1, "l_af1");
    await vi.waitFor(() => expect(h.sessions.some((s) => s.deliveredPrompts.some((p) => p.text.includes("after crash")))).toBe(true), { timeout: 3000 });
    const recoveryPrompt = h.sessions.flatMap((s) => s.deliveredPrompts).find((p) => p.text.includes("after crash"))!;
    expect(recoveryPrompt.text).toContain("before crash");
  });

  it("9. prior-turn unacked channel A delivered when newly woken channel B was deleted neither spins nor wedges mid-turn steers", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 5, sender: "@gus#1813", text: "unacked-a5" });
    h.wake("/Alook#5620/ch-a", 5, "l_a5");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sessions[0]!.completeTurn();

    // Wake arrives for ch-b#1, which was already deleted on server; pull returns unacked ch-a#5 instead.
    h.wake("/Alook#5620/ch-b", 1, "l_b1_deleted");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2); // Zero spin on deleted ch-b#1!

    // Subsequent mid-turn steer on ch-c#1 must NOT be wedged!
    h.server.addMessage({ channel: "/Alook#5620/ch-c", channelId: "ch_c", seq: 1, sender: "@gus#1813", text: "live-c1" });
    h.wake("/Alook#5620/ch-c", 1, "l_c1");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("live-c1");
  });

  it("10. non-batch consecutive retryable command_returned (2x in a row) succeeds without duplicate_conflict or stale beacon replay", async () => {
    const h = await createContractHarness({ sessionSupportsBatchPreparation: false, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-nb", channelId: "ch_nb", seq: 1, sender: "@gus#1813", text: "nb-root" });
    h.wake("/Alook#5620/ch-nb", 1, "l_nb1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Steer #2 accepted then returned retryable (1st return).
    h.server.addMessage({ channel: "/Alook#5620/ch-nb", channelId: "ch_nb", seq: 2, sender: "@gus#1813", text: "nb-steer" });
    h.wake("/Alook#5620/ch-nb", 2, "l_nb2");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    const beaconAttempt1 = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Turn 1 ends -> Turn 2 retries with fresh beacon; return it retryable a 2nd time!
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    const beaconAttempt2 = extractBeacon(h.sessions[0]!.deliveredPrompts[2]!.text);
    expect(beaconAttempt2).not.toBe(beaconAttempt1);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Turn 2 ends -> Turn 3 retries cleanly with a 3rd fresh beacon and zero duplicate_conflict!
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(4), { timeout: 3000 });
    const beaconAttempt3 = extractBeacon(h.sessions[0]!.deliveredPrompts[3]!.text);
    expect(beaconAttempt3).not.toBe(beaconAttempt2);
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.deliveredPrompts[3]!.text).toContain("nb-steer");
  });

  it("10b. coalesced busy wake hitting retryable command_returned retries cleanly with zero duplicate_conflict and zero extra turn", async () => {
    const h = await createContractHarness({ queueBusyDeliveries: true, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-c", channelId: "ch_c", seq: 1, sender: "@gus#1813", text: "c-root" });
    h.wake("/Alook#5620/ch-c", 1, "l_c1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Two wakes arrive while Turn 1 is active and coalesce.
    h.server.addMessage({ channel: "/Alook#5620/ch-c", channelId: "ch_c", seq: 2, sender: "@gus#1813", text: "c-2" });
    h.wake("/Alook#5620/ch-c", 2, "l_c2");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });
    h.server.addMessage({ channel: "/Alook#5620/ch-c", channelId: "ch_c", seq: 3, sender: "@gus#1813", text: "c-3" });
    h.wake("/Alook#5620/ch-c", 3, "l_c3");
    await new Promise((r) => setTimeout(r, 30));

    // Turn 1 ends -> coalesced Turn 2 starts -> returns retryable.
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    const bFirst = extractBeacon(h.sessions[0]!.deliveredPrompts[1]!.text);
    await h.sessions[0]!.returnLastCommand({ retryable: true });

    // Turn 2 ends -> exactly ONE clean retry with fresh beacon and both c-2 & c-3.
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3);
    expect(h.sessions).toHaveLength(1);
    expect(extractBeacon(h.sessions[0]!.deliveredPrompts[2]!.text)).not.toBe(bFirst);
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("c-2");
    expect(h.sessions[0]!.deliveredPrompts[2]!.text).toContain("c-3");
  });

  it("11. failed local memory.commit resetSession() keeps live session beacons intact", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-cm", channelId: "ch_cm", seq: 3, sender: "@gus#1813", text: "before failed commit" });
    h.wake("/Alook#5620/ch-cm", 3, "l_cm3");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    const b1 = extractBeacon(h.sessions[0]!.deliveredPrompts[0]!.text);

    // Obstruct `.resume-control.json` with a directory so `appendMemoryCommit` + `recordCommit`
    // succeed, but `resetSession()` fails when persisting the resume-control barrier!
    const timelineDir = join(h.workdir, ".context_timeline");
    const resumeControlPath = join(timelineDir, ".resume-control.json");
    rmSync(resumeControlPath, { recursive: true, force: true });
    mkdirSync(resumeControlPath, { recursive: true });

    const commitRes = await h.commitViaProxy({ log: "test commit", reset: true });
    expect(commitRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 60));

    // Session stayed alive because reset aborted -> b1 MUST remain intact and ackable!
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-cm", content: { text: "still alive" }, ack: b1 });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch-cm")).toBeGreaterThanOrEqual(3);
  });

  it("12. filteredMessages.length === 0 && hasMore === true falls back to bodiless inbox pull prompt instead of silent empty skip", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    // Batch 1 (Turn 1 start): 11 messages (not truncated).
    for (let i = 1; i <= 11; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/ch-f", channelId: "ch_f", seq: i, sender: "@gus#1813", text: `f-${i}` });
    }
    h.wake("/Alook#5620/ch-f", 11, "l_f11");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Batch 2 (Turn 1 steer): 10 more messages (#12..#21, total 21 unacked; pull(max=21) has hasMore=false).
    for (let i = 12; i <= 21; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/ch-f", channelId: "ch_f", seq: i, sender: "@gus#1813", text: `f-${i}` });
    }
    h.wake("/Alook#5620/ch-f", 21, "l_f21");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });

    // Batch 3 (Turn 1 steer): #22 arrives! Server has 22 unacked messages -> pull(max=21)
    // returns #1..#21 with hasMore=true; ALL 21 are filtered by activeTurnDeliveredSeq!
    // Daemon MUST deliver a bodiless `inbox pull` fallback prompt (NEVER silently skip #22).
    h.server.addMessage({ channel: "/Alook#5620/ch-f", channelId: "ch_f", seq: 22, sender: "@gus#1813", text: "f-22" });
    h.wake("/Alook#5620/ch-f", 22, "l_f22");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(3), { timeout: 3000 });
    const fallbackPrompt = h.sessions[0]!.deliveredPrompts[2]!.text;
    expect(fallbackPrompt).toContain("inbox pull");
    expect(fallbackPrompt).not.toContain("[ack:");
  });

  it("13. generic failed_to_start (retryable: true) NEVER spins in an infinite loop and does not wedge subsequent wakes", async () => {
    const h = await createContractHarness({ failStartRetryableOnce: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-spin", channelId: "ch_sp", seq: 1, sender: "@gus#1813", text: "first" });
    h.wake("/Alook#5620/ch-spin", 1, "l_sp1");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 80));

    // Must NOT spin-spawn endlessly after failed_to_start!
    expect(h.sessions).toHaveLength(1);

    // Next fresh wake recovers cleanly (inFlight was NOT wedged!).
    h.server.addMessage({ channel: "/Alook#5620/ch-spin", channelId: "ch_sp", seq: 2, sender: "@gus#1813", text: "recovered" });
    h.wake("/Alook#5620/ch-spin", 2, "l_sp2");
    await vi.waitFor(() => expect(h.sessions.length).toBe(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.sessions[1]!.deliveredPrompts[0]!.text).toContain("recovered");
  });

  it("14. async sessionFactory rejection (failedOpen) does NOT wedge WakeCoordinator.inFlight", async () => {
    const h = await createContractHarness({ failOpenOnce: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-fo", channelId: "ch_fo", seq: 1, sender: "@gus#1813", text: "open-1" });
    h.wake("/Alook#5620/ch-fo", 1, "l_fo1");
    await new Promise((r) => setTimeout(r, 80));
    expect(h.sessions).toHaveLength(0);

    // Subsequent wake MUST NOT be permanently suppressed!
    h.server.addMessage({ channel: "/Alook#5620/ch-fo", channelId: "ch_fo", seq: 2, sender: "@gus#1813", text: "open-2" });
    h.wake("/Alook#5620/ch-fo", 2, "l_fo2");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(1), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).toContain("open-2");
  });

  it("15. agent:stop with an unread wake queued before prepareDeliveryBatch NEVER zombie-respawns the stopped bot", async () => {
    const h = await createContractHarness({ queueBusyDeliveries: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-z", channelId: "ch_z", seq: 1, sender: "@gus#1813", text: "z-1" });
    h.wake("/Alook#5620/ch-z", 1, "l_z1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Queue #2 in LogicalSession before prepareDeliveryBatch runs, then send agent:stop!
    h.server.addMessage({ channel: "/Alook#5620/ch-z", channelId: "ch_z", seq: 2, sender: "@gus#1813", text: "z-2" });
    h.wake("/Alook#5620/ch-z", 2, "l_z2");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });

    h.socket.emit("message", JSON.stringify({ type: "agent:stop", agentId: h.botId }));
    await new Promise((r) => setTimeout(r, 80));

    // Must remain stopped with ZERO zombie respawn!
    expect(h.sessions).toHaveLength(1);
  });

  it("16. bot:updated rename stops subprocess and invalidates beacons/coverage so unacked messages redeliver cleanly", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ren", channelId: "ch_ren", seq: 4, sender: "@gus#1813", text: "before-rename" });
    h.wake("/Alook#5620/ch-ren", 4, "l_ren4");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    h.socket.emit("message", JSON.stringify({
      type: "bot:updated",
      botId: h.botId,
      name: "RenamedBot",
      discriminator: "0001",
    }));
    await new Promise((r) => setTimeout(r, 60));

    // Replaying wake for unacked ch-ren#4 MUST NOT be suppressed by old coveredSeq!
    h.wake("/Alook#5620/ch-ren", 4, "l_ren4_after");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.sessions[1]!.deliveredPrompts[0]!.text).toContain("before-rename");
  });

  it("17. multi-page inbox pull (hasMore: true) NEVER fires a duplicate steer while bot is still paginating", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    for (let i = 1; i <= 25; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/mp", channelId: "ch_mp", seq: i, sender: "@gus#1813", text: `mp-${i}` });
    }
    h.wake("/Alook#5620/mp", 25, "l_mp25");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).not.toContain("[ack:");
    expect(h.server.readSeq("/Alook#5620/mp")).toBe(20);

    // Bot fetches page 1 of the remainder with max: 2 -> server returns #21..#22 with hasMore: true!
    const page1 = await h.pullViaProxy({ max: 2, ackPulled: true });
    expect(page1.status).toBe(200);
    expect(page1.json.hasMore).toBe(true);
    await new Promise((r) => setTimeout(r, 60));

    // Must NOT have fired a duplicate mid-pagination steer for #23..#25!
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Bot fetches final page (#23..#25, hasMore: false) cleanly.
    const page2 = await h.pullViaProxy({ max: 10, ackPulled: true });
    expect(page2.status).toBe(200);
    expect(page2.json.hasMore).toBe(false);
    expect(h.server.readSeq("/Alook#5620/mp")).toBe(25);
  });

  it("18. turn-boundary rejection before prepareDeliveryBatch retries on next turn without silently dropping unread", async () => {
    const h = await createContractHarness({
      rejectSendBeforePrepareAt: (sendIdx) => sendIdx === 0,
    });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 1, sender: "@gus#1813", text: "root-a1" });
    h.wake("/Alook#5620/ch-a", 1, "l_a1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Mid-turn steer rejects at turn boundary BEFORE prepareDeliveryBatch runs!
    h.server.addMessage({ channel: "/Alook#5620/ch-c", channelId: "ch_c", seq: 10, sender: "@gus#1813", text: "boundary-c10" });
    h.wake("/Alook#5620/ch-c", 10, "l_c10");
    await new Promise((r) => setTimeout(r, 40));
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Turn 1 completes -> WakeCoordinator MUST have retained ch-c#10 as retryable dirty and deliver it on Turn 2!
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("boundary-c10");
  });

  it("19. agent:stop during pre-attach starting with queued unread wakes NEVER zombie-respawns and recovers on next wake", async () => {
    const h = await createContractHarness({ deferFirstOpen: true });
    activeCleanups.push(h.cleanup);

    // Trigger pre-attach `starting` spawn, queue a second unread wake in agent.inbox, then send agent:stop!
    h.server.addMessage({ channel: "/Alook#5620/ch-pre", channelId: "ch_pre", seq: 1, sender: "@gus#1813", text: "pre-1" });
    h.wake("/Alook#5620/ch-pre", 1, "l_pre1");
    await new Promise((r) => setTimeout(r, 30));

    h.server.addMessage({ channel: "/Alook#5620/ch-pre", channelId: "ch_pre", seq: 2, sender: "@gus#1813", text: "pre-2" });
    h.wake("/Alook#5620/ch-pre", 2, "l_pre2");
    await new Promise((r) => setTimeout(r, 20));

    h.socket.emit("message", JSON.stringify({ type: "agent:stop", agentId: h.botId }));
    await new Promise((r) => setTimeout(r, 20));

    // Release the old pre-attach sessionFactory open — MUST NOT deliver or zombie-respawn!
    h.releaseDeferredOpen();
    await new Promise((r) => setTimeout(r, 60));
    expect(h.sessions.flatMap((s) => s.deliveredPrompts)).toHaveLength(0);

    // Subsequent fresh wake AFTER stop recovers cleanly!
    h.server.addMessage({ channel: "/Alook#5620/ch-post", channelId: "ch_post", seq: 3, sender: "@gus#1813", text: "post-3" });
    h.wake("/Alook#5620/ch-post", 3, "l_post3");
    await vi.waitFor(
      () => expect(h.sessions.some((s) => s.deliveredPrompts.some((p) => p.text.includes("post-3")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("20. post-stop agent:wake during async session.stop() grace window is NOT lost and never wedges WakeCoordinator", async () => {
    const h = await createContractHarness({ deferFirstStop: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 1, sender: "@gus#1813", text: "before-stop" });
    h.wake("/Alook#5620/ch-a", 1, "l_a1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Start async stop (session stays in "stopping" state until releaseDeferredStop).
    h.socket.emit("message", JSON.stringify({ type: "agent:stop", agentId: h.botId }));
    await new Promise((r) => setTimeout(r, 30));

    // A new post-stop wake arrives during the stop grace window (queued into agent.inbox because canSend is false!).
    h.server.addMessage({ channel: "/Alook#5620/ch-b", channelId: "ch_b", seq: 5, sender: "@gus#1813", text: "during-stop-grace" });
    h.wake("/Alook#5620/ch-b", 5, "l_post_stop");
    await new Promise((r) => setTimeout(r, 30));

    // Finish closing old session -> onExit strips inbox unread and signals retryable drop -> idle flushes l_post_stop!
    h.releaseDeferredStop();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("during-stop-grace")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("21. multi-unread coalescing in prepareDeliveryBatch preserves newest unreadLaunchId so turn-boundary cancellation never wedges WakeCoordinator", async () => {
    const h = await createContractHarness({
      queueBusyDeliveries: true,
      rejectBeforeAcceptAt: (idx) => idx === 1,
    });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-m", channelId: "ch_m", seq: 1, sender: "@gus#1813", text: "m-root" });
    h.wake("/Alook#5620/ch-m", 1, "l_m0");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Wake 1 queues U1 (launchId = l_m1).
    h.server.addMessage({ channel: "/Alook#5620/ch-m", channelId: "ch_m", seq: 2, sender: "@gus#1813", text: "m-1" });
    h.wake("/Alook#5620/ch-m", 2, "l_m1");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });

    // Bot acks ch-m#2 via CLI -> WakeCoordinator clears inFlightLaunchId!
    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);

    // Wake 2 arrives while U1 is still queued in Turn 1 (0-Map doorbell coalesces into dirty without stacking a 2nd queued steer).
    h.server.addMessage({ channel: "/Alook#5620/ch-m", channelId: "ch_m", seq: 3, sender: "@gus#1813", text: "m-2" });
    h.wake("/Alook#5620/ch-m", 3, "l_m2");
    await new Promise((r) => setTimeout(r, 20));

    // Turn 1 ends -> U1 hits turn-boundary rejection (idx=1); doorbell retries cleanly and delivers m-2 without wedging!
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("m-2");
  });

  it("22. sequential machine:reset_all invalidates Bot2 beacons and coveredSeq at Bot2's actual reset boundary", async () => {
    const bot2 = "bot_contract_2";
    const h = await createContractHarness({ extraBotIds: [bot2], deferFirstStop: true, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    // Start both Bot1 and Bot2.
    h.server.addMessage({ channel: "/Alook#5620/ch-1", channelId: "ch_1", seq: 1, sender: "@gus#1813", text: "bot1-init" });
    h.wake("/Alook#5620/ch-1", 1, "l_b1_init", h.botId);
    h.server.addMessage({ channel: "/Alook#5620/ch-2", channelId: "ch_2", seq: 1, sender: "@gus#1813", text: "bot2-init" });
    h.wake("/Alook#5620/ch-2", 1, "l_b2_init", bot2);
    await vi.waitFor(() => expect(h.sessions.filter((s) => s.deliveredPrompts.length > 0)).toHaveLength(2), { timeout: 3000 });

    const cfg = { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } };
    // machine:reset_all resets Bot1 first (held at deferFirstStop), leaving Bot2 still running pre-reset!
    h.socket.emit("message", JSON.stringify({
      type: "machine:reset_all",
      resets: [
        { agentId: h.botId, launchId: "l_r1", config: cfg },
        { agentId: bot2, launchId: "l_r2", config: cfg },
      ],
    }));
    await new Promise((r) => setTimeout(r, 40));

    // Wake arrives for Bot2 BEFORE Bot1 finishes stopping -> delivered to Bot2's OLD pre-reset session!
    h.server.addMessage({ channel: "/Alook#5620/ch-leak", channelId: "ch_leak", seq: 9, sender: "@gus#1813", text: "pre-reset-leak" });
    h.wake("/Alook#5620/ch-leak", 9, "l_b2_leak", bot2);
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
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    // S1 receives ch-a#10 (b1) and finishes Turn 1 without acking.
    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 10, sender: "@gus#1813", text: "pre-config-switch" });
    h.wake("/Alook#5620/ch-a", 10, "l_a10");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sessions[0]!.completeTurn();

    // agent:runtime_config_update switches runtime codex -> claude -> triggers restartForRuntimeConfig!
    h.socket.emit("message", JSON.stringify({
      type: "agent:runtime_config_update",
      agentId: h.botId,
      config: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" }, runtimeConfigRevision: 2 },
    }));
    await new Promise((r) => setTimeout(r, 60));

    // Hide ch-a from pull (simulating truncation) and wake blank S2 with ch-b#2 (b2).
    h.server.deleteMessage("/Alook#5620/ch-a", 10);
    h.server.addMessage({ channel: "/Alook#5620/ch-b", channelId: "ch_b", seq: 2, sender: "@gus#1813", text: "post-config-switch" });
    h.wake("/Alook#5620/ch-b", 2, "l_b2");
    await vi.waitFor(() => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("post-config-switch")))).toBe(true), { timeout: 3000 });

    const s2Prompt = h.sessions.slice(1).flatMap((s) => s.deliveredPrompts).find((p) => p.text.includes("post-config-switch"))!;
    const b2 = extractBeacon(s2Prompt.text);
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-b", content: { text: "reply-b" }, ack: b2 });
    expect(sendRes.status).toBe(200);
    expect(sendRes.json.state).toBe("sent");
    // CRITICAL P0 INVARIANT: S2's --ack b2 MUST NOT cumulatively swallow S1's unacked ch-a#10!
    expect(h.server.readSeq("/Alook#5620/ch-a")).toBe(0);

    // Re-add ch-a#10 and replay server durable wake -> MUST NOT be suppressed by S1's coveredSeq!
    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 10, sender: "@gus#1813", text: "pre-config-switch" });
    h.wake("/Alook#5620/ch-a", 10, "l_a10_replay");
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("pre-config-switch")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("24. mid-turn subprocess crash invalidates pre-crash beacons and coveredSeq even when recovery skips idle", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    // S1 receives ch-crash#4 (b1) and crashes mid-turn (triggers interrupted recovery directly to S2 without going idle!).
    h.server.addMessage({ channel: "/Alook#5620/ch-crash", channelId: "ch_cr", seq: 4, sender: "@gus#1813", text: "unacked-before-crash" });
    h.wake("/Alook#5620/ch-crash", 4, "l_cr4");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    await h.sessions[0]!.crash();
    // Wait for automatic recovery session S2 to start and complete its recovery turn.
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();

    // 1. Hide ch-crash#4 (truncation) and deliver ch-other#2 (b2) on S2 -> sending with --ack b2 MUST NOT swallow pre-crash ch-crash#4!
    h.server.deleteMessage("/Alook#5620/ch-crash", 4);
    h.server.addMessage({ channel: "/Alook#5620/ch-other", channelId: "ch_ot", seq: 2, sender: "@gus#1813", text: "other-after-crash" });
    h.wake("/Alook#5620/ch-other", 2, "l_ot2");
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.some((p) => p.text.includes("other-after-crash"))).toBe(true), { timeout: 3000 });
    const otherPrompt = h.sessions[1]!.deliveredPrompts.find((p) => p.text.includes("other-after-crash"))!;
    const bOther = extractBeacon(otherPrompt.text);
    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-other", content: { text: "reply-other" }, ack: bOther });
    expect(sendRes.status).toBe(200);
    expect(h.server.readSeq("/Alook#5620/ch-crash")).toBe(0);

    // 2. Re-add ch-crash#4 and replay durable wake for the SAME ch-crash#4 -> MUST NOT be suppressed by pre-crash coveredSeq!
    h.server.addMessage({ channel: "/Alook#5620/ch-crash", channelId: "ch_cr", seq: 4, sender: "@gus#1813", text: "unacked-before-crash" });
    h.wake("/Alook#5620/ch-crash", 4, "l_cr4_replay");
    await vi.waitFor(
      () => expect(h.sessions[1]!.deliveredPrompts.some((p) => p.text.includes("unacked-before-crash"))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("25. turn_completed arriving BEFORE turn-boundary steering rejection publishes idle and immediately flushes cancelled unread", async () => {
    const h = await createContractHarness({ deferFirstSendReject: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-a", channelId: "ch_a", seq: 1, sender: "@gus#1813", text: "turn1-root" });
    h.wake("/Alook#5620/ch-a", 1, "l_t1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Submit mid-turn steer (held pending in pendingAdmissions until releaseDeferredSendReject).
    h.server.addMessage({ channel: "/Alook#5620/ch-race", channelId: "ch_race", seq: 10, sender: "@gus#1813", text: "race-after-turn-end" });
    h.wake("/Alook#5620/ch-race", 10, "l_race10");
    await new Promise((r) => setTimeout(r, 40));

    // Turn 1 completes FIRST while l_race10 is still in pendingAdmissions (activity stays "running").
    await h.sessions[0]!.completeTurn();
    await new Promise((r) => setTimeout(r, 30));

    // Now l_race10 settles as turn_completed_before_command_acceptance -> MUST publish "idle" to WakeCoordinator
    // so rejectUnread(true) immediately flushes ch-race#10 into Turn 2 without wedging!
    h.releaseDeferredSendReject();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("race-after-turn-end");
  });

  it("26. crash while server-acked unread wake is in-flight/coalesced preserves pendingDirty and auto-delivers after recovery", async () => {
    const h = await createContractHarness({ queueBusyDeliveries: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-p", channelId: "ch_p", seq: 1, sender: "@gus#1813", text: "root-p1" });
    h.wake("/Alook#5620/ch-p", 1, "l_p1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Wake #10 enters inFlight (queued in LogicalSession), Wake #11 coalesces into pendingDirty (both acked "ok" to server!).
    h.server.addMessage({ channel: "/Alook#5620/ch-p", channelId: "ch_p", seq: 10, sender: "@gus#1813", text: "inflight-p10" });
    h.wake("/Alook#5620/ch-p", 10, "l_p10");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });
    h.server.addMessage({ channel: "/Alook#5620/ch-p", channelId: "ch_p", seq: 11, sender: "@gus#1813", text: "coalesced-p11" });
    h.wake("/Alook#5620/ch-p", 11, "l_p11");
    await new Promise((r) => setTimeout(r, 30));

    // S1 crashes mid-turn -> S2 runs recovery turn and goes idle -> preserved pendingDirty MUST auto-deliver #10 & #11 with ZERO new server wake!
    await h.sessions[0]!.crash();
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();

    await vi.waitFor(
      () => expect(h.sessions[1]!.deliveredPrompts.some((p) => p.text.includes("coalesced-p11"))).toBe(true),
      { timeout: 3000 },
    );
    const flushed = h.sessions[1]!.deliveredPrompts.find((p) => p.text.includes("coalesced-p11"))!;
    expect(flushed.text).toContain("inflight-p10");
  });

  it("27. pre-attach agent:reset while sessionFactory is pending immediately spawns replacement without 120s starting/resetting wedge", async () => {
    const h = await createContractHarness({ deferFirstOpen: true });
    activeCleanups.push(async () => {
      h.releaseDeferredOpen();
      await h.cleanup();
    });

    // Start pre-attach S1 (held in sessionFactory).
    h.server.addMessage({ channel: "/Alook#5620/ch-pr", channelId: "ch_pr", seq: 1, sender: "@gus#1813", text: "pre-attach-1" });
    h.wake("/Alook#5620/ch-pr", 1, "l_pr1");
    await new Promise((r) => setTimeout(r, 30));

    // Send agent:reset BEFORE S1 attaches -> MUST NOT wedge in starting/resetting!
    h.socket.emit("message", JSON.stringify({
      type: "agent:reset",
      agentId: h.botId,
      launchId: "l_pre_reset",
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } },
    }));

    // Replacement session S2 MUST start immediately and deliver the reset rewake prompt!
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });

    // Releasing the stale S1 open promise MUST NOT deliver any prompt on S1!
    h.releaseDeferredOpen();
    await new Promise((r) => setTimeout(r, 50));
    expect(h.sessions.flatMap((s) => s.deliveredPrompts).filter((p) => p.text.includes("pre-attach-1"))).toHaveLength(0);
  });

  it("28. empty inbox pull (hasMore: false, ackApplied: []) clears waitingForPullAck so mid-turn steers resume immediately", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    // Truncated (>20 msg) Turn 1 sets waitingForPullAckLaunchId.
    for (let i = 1; i <= 25; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/ep", channelId: "ch_ep", seq: i, sender: "@gus#1813", text: `ep-${i}` });
    }
    h.wake("/Alook#5620/ep", 25, "l_ep25");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Simulate all messages already read/retracted on server -> bot runs `inbox pull` and gets empty final page!
    for (let i = 1; i <= 25; i += 1) h.server.deleteMessage("/Alook#5620/ep", i);
    const emptyRes = await h.pullViaProxy({ ackPulled: true });
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.json.messages).toEqual([]);
    expect(emptyRes.json.hasMore).toBe(false);

    // While Turn 1 is STILL ACTIVE, a fresh message arrives on another channel -> MUST steer immediately!
    h.server.addMessage({ channel: "/Alook#5620/live", channelId: "ch_live", seq: 1, sender: "@gus#1813", text: "steer-after-empty-pull" });
    h.wake("/Alook#5620/live", 1, "l_live1");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("steer-after-empty-pull");
  });

  it("29. real crash emitting command_failed(session_closed) for a single queued unread wake preserves and delivers it after recovery", async () => {
    const h = await createContractHarness({ queueBusyDeliveries: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-s", channelId: "ch_s", seq: 1, sender: "@gus#1813", text: "root-s1" });
    h.wake("/Alook#5620/ch-s", 1, "l_s1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Single queued unread wake (NO second wake in pendingDirty!).
    h.server.addMessage({ channel: "/Alook#5620/ch-s", channelId: "ch_s", seq: 10, sender: "@gus#1813", text: "single-queued-s10" });
    h.wake("/Alook#5620/ch-s", 10, "l_s10");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });

    // crash() emits command_failed(code: "session_closed") BEFORE session_closed (matching LogicalAgentSession.finish)!
    await h.sessions[0]!.crash();
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();

    await vi.waitFor(
      () => expect(h.sessions[1]!.deliveredPrompts.some((p) => p.text.includes("single-queued-s10"))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("30. successful memory.commit(reset: true) while a server-acked unread wake is queued preserves and delivers it to fresh session", async () => {
    const h = await createContractHarness({ queueBusyDeliveries: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-mc", channelId: "ch_mc", seq: 1, sender: "@gus#1813", text: "mc-root" });
    h.wake("/Alook#5620/ch-mc", 1, "l_mc1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Server-acked unread wake arrives and queues while bot is about to run `alook commit` (reset: true, no rewakePrompt).
    h.server.addMessage({ channel: "/Alook#5620/ch-mc", channelId: "ch_mc", seq: 50, sender: "@gus#1813", text: "after-commit-50" });
    h.wake("/Alook#5620/ch-mc", 50, "l_mc50");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });

    const commitRes = await h.commitViaProxy({ log: "memory review", reset: true });
    expect(commitRes.status).toBe(200);

    // After reset finishes and old session closes, preserved wake #50 MUST auto-spawn fresh S2 and deliver!
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("after-commit-50")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("31. bot:updated rename on warm-idle session during pre-turn_started unread admission flushes pendingDirty after exit", async () => {
    const h = await createContractHarness({ deferFirstSendReject: true });
    activeCleanups.push(async () => {
      h.releaseDeferredSendReject();
      await h.cleanup();
    });

    // Establish warm-idle session (Turn 1 completed -> publishedAgentActivity === "idle").
    h.server.addMessage({ channel: "/Alook#5620/ch-wi", channelId: "ch_wi", seq: 1, sender: "@gus#1813", text: "wi-1" });
    h.wake("/Alook#5620/ch-wi", 1, "l_wi1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sessions[0]!.completeTurn();
    await new Promise((r) => setTimeout(r, 30));

    // New unread wake arrives on warm-idle session; send() is held before turn_started (publishedAgentActivity stays "idle").
    h.server.addMessage({ channel: "/Alook#5620/ch-wi", channelId: "ch_wi", seq: 2, sender: "@gus#1813", text: "wi-after-rename" });
    h.wake("/Alook#5620/ch-wi", 2, "l_wi2");
    await new Promise((r) => setTimeout(r, 30));

    // bot:updated rename invalidates with preservePending=true and stops warm-idle S1!
    h.socket.emit("message", JSON.stringify({
      type: "bot:updated",
      botId: h.botId,
      name: "WarmRenamedBot",
      discriminator: "0001",
    }));

    // After S1 exits, onAgentIdleSettled MUST flush pendingDirty so fresh S2 spawns and delivers wi-after-rename!
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("wi-after-rename")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("32. accepted-but-unacked inlined mid-turn wake survives memory.commit(reset: true) and delivers to fresh post-reset session", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-mci", channelId: "ch_mci", seq: 1, sender: "@gus#1813", text: "mci-root" });
    h.wake("/Alook#5620/ch-mci", 1, "l_mci1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Mid-turn steer #10 is INLINED and ACCEPTED (committed as active-turn beacon), NOT acked before commit --reset!
    h.server.addMessage({ channel: "/Alook#5620/ch-mci", channelId: "ch_mci", seq: 10, sender: "@gus#1813", text: "inlined-unacked-10" });
    h.wake("/Alook#5620/ch-mci", 10, "l_mci10");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts.some((p) => p.text.includes("inlined-unacked-10"))).toBe(true), { timeout: 3000 });

    const commitRes = await h.commitViaProxy({ log: "memory review", reset: true });
    expect(commitRes.status).toBe(200);

    // Fresh post-reset session S2 MUST receive unacked #10!
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("inlined-unacked-10")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("33. crash emitting turn_completed(failed) before session_closed preserves unacked active-turn inlined wake", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-cf", channelId: "ch_cf", seq: 1, sender: "@gus#1813", text: "crash-turn-failed-1" });
    h.wake("/Alook#5620/ch-cf", 1, "l_cf1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 30));

    // crash() emits turn_completed(outcome: "failed") BEFORE session_closed (matching LogicalAgentSession.finish)!
    await h.sessions[0]!.crash();

    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("crash-turn-failed-1")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("34. mid-turn channel rename preserves in-turn dedup by channelId and --ack consumes renamed beacon cleanly", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/old-rn", channelId: "ch_rn", seq: 1, sender: "@gus#1813", text: "first-before-rename" });
    h.wake("/Alook#5620/old-rn", 1, "l_rn1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Rename ch_rn from /Alook#5620/old-rn -> /Alook#5620/new-rn mid-turn and post #2!
    h.server.deleteMessage("/Alook#5620/old-rn", 1);
    h.server.addMessage({ channel: "/Alook#5620/new-rn", channelId: "ch_rn", seq: 1, sender: "@gus#1813", text: "first-before-rename" });
    h.server.addMessage({ channel: "/Alook#5620/new-rn", channelId: "ch_rn", seq: 2, sender: "@gus#1813", text: "second-after-rename" });
    h.wake("/Alook#5620/new-rn", 2, "l_rn2");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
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
    await new Promise((r) => setTimeout(r, 80));
    expect(h.sessions).toHaveLength(1);
  });

  it("35. agent:model_switch preserves unacked wake cleanly across config update", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ms-eq", channelId: "ch_ms_eq", seq: 1, sender: "@gus#1813", text: "before-switch-eq" });
    h.wake("/Alook#5620/ch-ms-eq", 1, "l_mseq1", h.botId, {
      config: { version: 1, runtime: "codex", model: { kind: "custom", id: "gpt-4" }, mode: { kind: "default" }, runtimeConfigRevision: 0 },
    });
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Switch model to gpt-5 (revision 1) while seq 1 is still unacked!
    h.socket.emit("message", JSON.stringify({
      type: "agent:model_switch",
      agentId: h.botId,
      launchId: "l_ms_eq",
      config: { version: 1, runtime: "codex", model: { kind: "custom", id: "gpt-5" }, mode: { kind: "default" }, runtimeConfigRevision: 1 },
    }));

    // Wait for S2 to spawn with the model_switch rewake prompt, finish that turn -> idle flushes doorbell replay!
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();

    // Doorbell replay MUST deliver unacked seq 1 to S2!
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("before-switch-eq")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("36. doorbell replay after memory.commit(reset: true) strips stale sessionId from original agent:wake", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-sid", channelId: "ch_sid", seq: 1, sender: "@gus#1813", text: "sid-msg-1" });
    h.wake("/Alook#5620/ch-sid", 1, "l_sid1", h.botId, { sessionId: "sess_codex_stale" });
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.sessions[0]!.resumeSessionId).toBe("sess_codex_stale");

    const commitRes = await h.commitViaProxy({ log: "reset", reset: true });
    expect(commitRes.status).toBe(200);

    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    expect(h.sessions[1]!.resumeSessionId).toBeNull();
    await vi.waitFor(
      () => expect(h.sessions[1]!.deliveredPrompts.some((p) => p.text.includes("sid-msg-1"))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("37. stale in-flight pullViaProxy settling with emptyPull after mid-turn steer does NOT wipe active-turn dedup", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-sp", channelId: "ch_sp", seq: 1, sender: "@gus#1813", text: "root-sp" });
    h.wake("/Alook#5620/ch-sp", 1, "l_sp1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sendViaProxy({ channel: "/Alook#5620/ch-sp", content: { text: "ack1" } });

    // Start an in-flight pull when inbox is empty, HOLD its HTTP response!
    const releaseStalePull = h.server.holdNextPullResponse();
    const stalePullPromise = h.pullViaProxy({ ackPulled: false });
    await vi.waitFor(() => expect(h.server.pullRequests.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    // While stalePull is in flight, mid-turn steer #10 arrives and is accepted!
    h.server.addMessage({ channel: "/Alook#5620/ch-sp", channelId: "ch_sp", seq: 10, sender: "@gus#1813", text: "steer-10-sp" });
    h.wake("/Alook#5620/ch-sp", 10, "l_sp10");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts.some((p) => p.text.includes("steer-10-sp"))).toBe(true), { timeout: 3000 });

    // Now release the stale pull -> returns empty messages: [], hasMore: false (emptyPull: true)!
    // It MUST NOT wipe #10's inCurrentTurn dedup!
    releaseStalePull();
    const staleRes = await stalePullPromise;
    expect(staleRes.status).toBe(200);

    // Next mid-turn steer #11 MUST NOT double-deliver #10!
    h.server.addMessage({ channel: "/Alook#5620/ch-sp", channelId: "ch_sp", seq: 11, sender: "@gus#1813", text: "steer-11-sp" });
    h.wake("/Alook#5620/ch-sp", 11, "l_sp11");
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts.some((p) => p.text.includes("steer-11-sp"))).toBe(true), { timeout: 3000 });
    const steer11Prompt = h.sessions[0]!.deliveredPrompts.find((p) => p.text.includes("steer-11-sp"))!;
    expect(steer11Prompt.text).not.toContain("steer-10-sp");
  });

  it("38. non-crash failed turn with queued next-turn wake still delivers Turn 1 unacked message to Turn 2", async () => {
    const h = await createContractHarness({ queueBusyDeliveries: true, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ft-a", channelId: "ch_fta", seq: 1, sender: "@gus#1813", text: "unacked-turn1-msg" });
    h.wake("/Alook#5620/ch-ft-a", 1, "l_ft1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Queue a second wake while Turn 1 is active (`pendingAdmissions.length > 0`).
    h.server.addMessage({ channel: "/Alook#5620/ch-ft-b", channelId: "ch_ftb", seq: 2, sender: "@gus#1813", text: "queued-turn2-msg" });
    h.wake("/Alook#5620/ch-ft-b", 2, "l_ft2");
    await vi.waitFor(() => expect(h.sessions[0]!.queuedSteers).toHaveLength(1), { timeout: 3000 });

    // Turn 1 fails WITHOUT crashing the session -> Turn 2 immediately starts from queuedSteers!
    await h.sessions[0]!.failTurn();

    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    // Turn 2 MUST see BOTH Turn 1's unacked message AND Turn 2's message (never filtered out or swallowed)!
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("unacked-turn1-msg");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("queued-turn2-msg");
  });

  it("39. mid-turn bot:updated rename with deferred stop and accepted-but-unacked beacon re-delivers cleanly on S2", async () => {
    const h = await createContractHarness({ deferFirstStop: true, ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-bu", channelId: "ch_bu", seq: 1, sender: "@gus#1813", text: "unacked-before-bot-rename" });
    h.wake("/Alook#5620/ch-bu", 1, "l_bu1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    // Mid-turn bot:updated rename while stop is deferred!
    h.socket.emit("message", JSON.stringify({
      type: "bot:updated",
      botId: h.botId,
      name: "RenamedBot",
      discriminator: "0001",
    }));
    await new Promise((r) => setTimeout(r, 40));
    expect(h.sessions).toHaveLength(1);

    // Release deferred stop -> S1 exits -> S2 spawns and delivers the unacked message!
    h.releaseDeferredStop();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("unacked-before-bot-rename")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it.each([true, false])(
    "40. empty cold-spawn JIT pull (skip) racing concurrent server-acked W2 delivers W2 on S2 (sessionSupportsBatchPreparation=%s)",
    async (sessionSupportsBatchPreparation) => {
      const h = await createContractHarness({ sessionSupportsBatchPreparation });
      activeCleanups.push(h.cleanup);

      // Hold the first cold-spawn JIT pull (which sees 0 unread messages in D1 -> skip)!
      const releaseEmptyPull = h.server.holdNextPullResponse();
      h.wake("/Alook#5620/ch-skip", 1, "l_skip1");
      await vi.waitFor(() => expect(h.server.pullRequests.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });

      // While S1's empty pull is in flight, a brand-new message arrives and W2 is suppressed & server-acked!
      h.server.addMessage({ channel: "/Alook#5620/ch-skip-2", channelId: "ch_skip2", seq: 10, sender: "@gus#1813", text: "must-deliver-after-skip" });
      h.wake("/Alook#5620/ch-skip-2", 10, "l_skip2");
      await vi.waitFor(
        () => expect(h.socket.sent.some((f) => f.includes('"launchId":"l_skip2"') && f.includes('"status":"ok"'))).toBe(true),
        { timeout: 3000 },
      );

      // Release S1's empty pull -> S1 skips and stops cleanly -> W2 MUST be delivered on S2!
      releaseEmptyPull();
      await vi.waitFor(
        () => expect(h.sessions.some((s) => s.deliveredPrompts.some((p) => p.text.includes("must-deliver-after-skip")))).toBe(true),
        { timeout: 3000 },
      );
    },
  );

  it("41. pre-establish launch failure racing concurrent server-acked W2 preserves W2 on S2 without infinite loop", async () => {
    const h = await createContractHarness({ deferFirstOpen: true, failStartRetryableOnce: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-pe", channelId: "ch_pe", seq: 1, sender: "@gus#1813", text: "first-pre-est" });
    h.wake("/Alook#5620/ch-pe", 1, "l_pe1");
    await new Promise((r) => setTimeout(r, 30));

    // Concurrent W2 arrives while S1 is opening (before S1's start rejects!) -> suppressed & server-acked!
    h.server.addMessage({ channel: "/Alook#5620/ch-pe", channelId: "ch_pe", seq: 2, sender: "@gus#1813", text: "second-concurrent-w2" });
    h.wake("/Alook#5620/ch-pe", 2, "l_pe2");
    await vi.waitFor(
      () => expect(h.socket.sent.some((f) => f.includes('"launchId":"l_pe2"') && f.includes('"status":"ok"'))).toBe(true),
      { timeout: 3000 },
    );

    // Release S1 open -> S1's start() rejects (pre-establish failure) -> S2 MUST still deliver W2!
    h.releaseDeferredOpen();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("second-concurrent-w2")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("42. warm-idle established session.send() non-close failure redelivers unread wake on fresh S2", async () => {
    const h = await createContractHarness({ failSendNonCloseOnce: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-wi", channelId: "ch_wi", seq: 1, sender: "@gus#1813", text: "wi-root" });
    h.wake("/Alook#5620/ch-wi", 1, "l_wi1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sendViaProxy({ channel: "/Alook#5620/ch-wi", content: { text: "done1" } });
    await h.sessions[0]!.completeTurn();
    await new Promise((r) => setTimeout(r, 30));

    // Warm-idle S1 receives wake #3 (after bot reply #2) -> session.send() rejects with non-close delivery_failed!
    h.server.addMessage({ channel: "/Alook#5620/ch-wi", channelId: "ch_wi", seq: 3, sender: "@gus#1813", text: "wi-failed-send-3" });
    h.wake("/Alook#5620/ch-wi", 3, "l_wi3");

    // S1 stops and S2 MUST redeliver #3!
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("wi-failed-send-3")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("43. turn_completed(interrupted) followed by session_closed(crashed) preserves unacked active-turn beacon onto S2", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ic", channelId: "ch_ic", seq: 1, sender: "@gus#1813", text: "interrupted-then-crash-1" });
    h.wake("/Alook#5620/ch-ic", 1, "l_ic1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 30));

    await h.sessions[0]!.interruptThenCrash();

    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("interrupted-then-crash-1")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("44. pre-establish start rejection racing W2 that enters inFlight during async session.stop() preserves W2 on S2", async () => {
    const h = await createContractHarness({ failStartRetryableOnce: true, deferFirstStop: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-pa", channelId: "ch_pa", seq: 1, sender: "@gus#1813", text: "pa-w1" });
    h.wake("/Alook#5620/ch-pa", 1, "l_pa1");
    await vi.waitFor(() => expect(h.sessions).toHaveLength(1), { timeout: 3000 });
    // Wait for S1 start() to reject and clear l_pa1 while S1's session.stop() is deferred!
    await new Promise((r) => setTimeout(r, 40));

    // W2 arrives while S1 is still stopping -> enters inFlightLaunchId = "l_pa2" (dirty === false)!
    h.server.addMessage({ channel: "/Alook#5620/ch-pa", channelId: "ch_pa", seq: 2, sender: "@gus#1813", text: "pa-w2-during-stop" });
    h.wake("/Alook#5620/ch-pa", 2, "l_pa2");
    await vi.waitFor(
      () => expect(h.socket.sent.some((f) => f.includes('"launchId":"l_pa2"') && f.includes('"status":"ok"'))).toBe(true),
      { timeout: 3000 },
    );

    // Release S1 stop -> teardown passes dropLaunchId: "l_pa1" -> preserves l_pa2 and delivers on S2!
    h.releaseDeferredStop();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("pa-w2-during-stop")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("45. retryable mid-turn steer command_failed (scope=input, delivery_failed) defers to Turn 2 without dropping", async () => {
    const h = await createContractHarness({ failBusySteerRetryableOnce: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-rs", channelId: "ch_rs", seq: 1, sender: "@gus#1813", text: "rs-turn1" });
    h.wake("/Alook#5620/ch-rs", 1, "l_rs1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sendViaProxy({ channel: "/Alook#5620/ch-rs", content: { text: "reply1" } });

    // Mid-turn steer #3 hits transient retryable delivery_failed (scope=input) -> MUST stay deferred until Turn 1 ends!
    h.server.addMessage({ channel: "/Alook#5620/ch-rs", channelId: "ch_rs", seq: 3, sender: "@gus#1813", text: "rs-retryable-steer-3" });
    h.wake("/Alook#5620/ch-rs", 3, "l_rs3");
    await new Promise((r) => setTimeout(r, 60));
    expect(h.sessions[0]!.deliveredPrompts).toHaveLength(1);

    // Turn 1 finishes cleanly -> #3 MUST be delivered as Turn 2 prompt!
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(
      () => expect(h.sessions[0]!.deliveredPrompts.some((p) => p.text.includes("rs-retryable-steer-3"))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("46. warm-idle admission_started skip racing runtime_config_update + W2 converges config and delivers W2 without deadlock", async () => {
    const h = await createContractHarness({ sessionSupportsBatchPreparation: false });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-rc", channelId: "ch_rc", seq: 1, sender: "@gus#1813", text: "rc-turn1" });
    h.wake("/Alook#5620/ch-rc", 1, "l_rc1", undefined, {
      config: { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" }, runtimeConfigRevision: 1 },
    });
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sendViaProxy({ channel: "/Alook#5620/ch-rc", content: { text: "reply1" } });
    await h.sessions[0]!.completeTurn();
    await new Promise((r) => setTimeout(r, 30));

    // Hold W1's JIT inbox pull so S1 sits warm-idle in admission_started.
    const releasePull1 = h.server.holdNextPullResponse();
    h.wake("/Alook#5620/ch-rc", 2, "l_rc_w1");
    await vi.waitFor(() => expect(h.server.pullRequests.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });

    // While W1 is in admission_started, runtime_config_update defers into pendingRuntimeConfigUpdates
    // and W2 marks WakeCoordinator dirty so when W1 skips, doorbell replays W2 WITHOUT runtimeConfig.
    h.socket.emit("message", JSON.stringify({
      type: "agent:runtime_config_update",
      agentId: h.botId,
      config: { version: 1, runtime: "claude", model: { kind: "default" }, mode: { kind: "default" }, runtimeConfigRevision: 2 },
    }));
    await new Promise((r) => setTimeout(r, 20));
    h.wake("/Alook#5620/ch-rc", 3, "l_rc_w2");

    // Hold S2's upcoming pull, then release W1's pull with 0 unread so W1 settles as "skipped".
    const releasePull2 = h.server.holdNextPullResponse();
    releasePull1();

    // Pending runtime config MUST converge (restarting S1 -> S2) without deadlocking W2 in inbox!
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    h.server.addMessage({ channel: "/Alook#5620/ch-rc", channelId: "ch_rc", seq: 3, sender: "@gus#1813", text: "rc-w2-after-skip" });
    releasePull2();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("rc-w2-after-skip")))).toBe(true),
      { timeout: 3000 },
    );
  });

  it("47. mid-turn steer session.send() rejected with reason:'closed' during non-owner crash preserves W2 onto S2 without dropping", async () => {
    const h = await createContractHarness({ failSendClosedCrashOnce: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-cl", channelId: "ch_cl", seq: 1, sender: "@gus#1813", text: "cl-turn1" });
    h.wake("/Alook#5620/ch-cl", 1, "l_cl1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sendViaProxy({ channel: "/Alook#5620/ch-cl", content: { text: "reply1" } });

    // Mid-turn steer #3 hits session.send() -> { status: "rejected", reason: "closed" } racing lane crash!
    h.server.addMessage({ channel: "/Alook#5620/ch-cl", channelId: "ch_cl", seq: 3, sender: "@gus#1813", text: "cl-steer-on-crash-3" });
    h.wake("/Alook#5620/ch-cl", 3, "l_cl3");

    // S1 crashes, S2 spawns for crash recovery, and once S2 finishes recovery it MUST deliver #3 (never dropped)!
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();
    await vi.waitFor(
      () => expect(h.sessions.slice(1).some((s) => s.deliveredPrompts.some((p) => p.text.includes("cl-steer-on-crash-3")))).toBe(true),
      { timeout: 3000 },
    );
    expect(h.socket.sent.some((f) => f.includes('"code":"closed"'))).toBe(false);
  });

  it("48. bidirectional rollout safety: new daemon talking to old server ignoring ackPulled automatically falls back to [ack:<id>]", async () => {
    const h = await createContractHarness({ ignoreAckPulled: true });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-compat", channelId: "ch_compat", seq: 10, sender: "@gus#1813", text: "legacy-server-msg" });
    h.wake("/Alook#5620/ch-compat", 10, "l_compat10");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.server.pullRequests[0]).toMatchObject({ ackPulled: true });
    expect(h.server.readSeq("/Alook#5620/ch-compat")).toBe(0);

    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("legacy-server-msg");
    const beacon = extractBeacon(prompt);
    expect(prompt).toContain(`inbox pull --ack ${beacon}`);

    const sendRes = await h.sendViaProxy({ channel: "/Alook#5620/ch-compat", content: { text: "ok" }, ack: beacon });
    expect(sendRes.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch-compat")).toBeGreaterThanOrEqual(10);
  });

  it("49. oversized single message (>32 KiB) on idle ackPulled returns 0 acks and falls back to bodiless inbox pull without data loss", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({
      channel: "/Alook#5620/ch-huge",
      channelId: "ch_huge",
      seq: 1,
      sender: "@gus#1813",
      text: "H".repeat(40_000),
    });
    h.wake("/Alook#5620/ch-huge", 1, "l_huge1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("Use `alook inbox pull`");
    expect(h.server.readSeq("/Alook#5620/ch-huge")).toBe(0);

    const pullRes = await h.pullViaProxy({ ackPulled: true });
    expect(pullRes.status).toBe(200);
    expect((pullRes.json.messages as unknown[]).length).toBe(1);
    expect(h.server.readSeq("/Alook#5620/ch-huge")).toBe(1);
  });

  it("50. idle 0-tool silence advances read state with zero extra pull and still enforces 409 on a subsequent newer message", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-silent", channelId: "ch_silent", seq: 10, sender: "@gus#1813", text: "fyi-only" });
    h.wake("/Alook#5620/ch-silent", 10, "l_silent10");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).not.toContain("[ack:");
    expect(h.server.readSeq("/Alook#5620/ch-silent")).toBe(10);

    // Bot stays completely silent (0 tool calls) and finishes Turn 1 cleanly.
    await h.sessions[0]!.completeTurn();
    expect(h.server.pullRequests).toHaveLength(1);
    expect(h.server.ackRequests).toHaveLength(0);

    // A newer message #11 arrives later -> blind send without reading #11 is STILL blocked (409)!
    h.server.addMessage({ channel: "/Alook#5620/ch-silent", channelId: "ch_silent", seq: 11, sender: "@gus#1813", text: "new-msg-11" });
    const blindSend = await h.sendViaProxy({ channel: "/Alook#5620/ch-silent", content: { text: "stale send" } });
    expect(blindSend.json.state).toBe("blocked");
    expect(blindSend.json.reason).toBe("unaligned");
  });

  it("51. P0-1 regression: retryable command_returned on idle ackPulled turn retains server-acked batch and redelivers without message loss", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ret", channelId: "ch_ret", seq: 1, sender: "@gus#1813", text: "must-survive-return" });
    h.wake("/Alook#5620/ch-ret", 1, "l_ret1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.server.readSeq("/Alook#5620/ch-ret")).toBe(1);
    expect(h.sessions[0]!.deliveredPrompts[0]!.text).not.toContain("[ack:");

    // Driver returns the already-server-acked prompt with retryable: true -> daemon MUST retain and redeliver it!
    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });
    await h.sessions[0]!.completeTurn();
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).toContain("must-survive-return");
    expect(h.sessions[0]!.deliveredPrompts[1]!.text).not.toContain("[ack:");
  });

  it("52. P1-3 regression: rolling deploy against server honoring ackPulled but ignoring maxBytes never drops >32 KiB already-acked messages", async () => {
    const h = await createContractHarness({ ignoreMaxBytes: true });
    activeCleanups.push(h.cleanup);

    const chunk = "R".repeat(12_000);
    for (let i = 1; i <= 4; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/ch-roll", channelId: "ch_roll", seq: i, sender: "@gus#1813", text: `roll-${i}-${chunk}` });
    }
    h.wake("/Alook#5620/ch-roll", 4, "l_roll4");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.server.readSeq("/Alook#5620/ch-roll")).toBe(4);
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).not.toContain("[ack:");
    for (let i = 1; i <= 4; i += 1) {
      expect(prompt).toContain(`roll-${i}-`);
    }
  });

  it("53. P1-3 regression: partial ackFailed on idle ackPulled emits [ack:<id>] ONLY for the failed channel", async () => {
    const h = await createContractHarness({
      failAckChannels: new Set(["/alook#5620/ch-fail"]),
    });
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ok", channelId: "ch_ok", seq: 2, sender: "@gus#1813", text: "ok-msg" });
    h.server.addMessage({ channel: "/Alook#5620/ch-fail", channelId: "ch_fail", seq: 3, sender: "@gus#1813", text: "fail-msg" });
    h.wake("/Alook#5620/ch-fail", 3, "l_partial");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });

    expect(h.server.readSeq("/Alook#5620/ch-ok")).toBe(2);
    expect(h.server.readSeq("/Alook#5620/ch-fail")).toBe(0);
    const prompt = h.sessions[0]!.deliveredPrompts[0]!.text;
    expect(prompt).toContain("ok-msg");
    expect(prompt).toContain("fail-msg");
    const beacon = extractBeacon(prompt);

    // ch-ok is already aligned without --ack; ch-fail is blocked without --ack and succeeds with --ack!
    const okSend = await h.sendViaProxy({ channel: "/Alook#5620/ch-ok", content: { text: "reply-ok" } });
    expect(okSend.json.state).toBe("sent");
    const blindFail = await h.sendViaProxy({ channel: "/Alook#5620/ch-fail", content: { text: "blind-fail" } });
    expect(blindFail.json.state).toBe("blocked");
    const ackedFail = await h.sendViaProxy({ channel: "/Alook#5620/ch-fail", content: { text: "reply-fail" }, ack: beacon });
    expect(ackedFail.json.state).toBe("sent");
    expect(h.server.readSeq("/Alook#5620/ch-fail")).toBeGreaterThanOrEqual(3);
  });

  it("54. P0-1 / Claudette P1-1 regression: retry while stash is non-empty pulls read-only and never over-acks or strands #21..#25", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    // Turn 1 pulls #1..#15 with ackPulled: true (server bumps readSeq to 15), then returns retryable.
    for (let i = 1; i <= 15; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/ch-strand", channelId: "ch_strand", seq: i, sender: "@gus#1813", text: `msg-${i}` });
    }
    h.wake("/Alook#5620/ch-strand", 15, "l_strand_1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.server.readSeq("/Alook#5620/ch-strand")).toBe(15);
    expect(h.server.pullRequests[0]?.ackPulled).toBe(true);

    // Driver returns Turn 1 retryable -> #1..#15 re-stashed. Meanwhile #16..#25 arrive!
    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });
    for (let i = 16; i <= 25; i += 1) {
      h.server.addMessage({ channel: "/Alook#5620/ch-strand", channelId: "ch_strand", seq: i, sender: "@gus#1813", text: `msg-${i}` });
    }
    await h.sessions[0]!.completeTurn();

    // Retry Turn 2 MUST pull read-only (ackPulled omitted), deliver #1..#20, and keep #16..#25 UNACKED in D1!
    await vi.waitFor(() => expect(h.sessions[0]!.deliveredPrompts).toHaveLength(2), { timeout: 3000 });
    expect(h.server.pullRequests[1]?.ackPulled).not.toBe(true);
    expect(h.server.readSeq("/Alook#5620/ch-strand")).toBe(15);
    const retryPrompt = h.sessions[0]!.deliveredPrompts[1]!.text;
    expect(retryPrompt).toContain("msg-1");
    expect(retryPrompt).toContain("msg-15");
    expect(retryPrompt).toContain("msg-20");
    expect(retryPrompt).not.toContain("msg-21");
    const beacon = extractBeacon(retryPrompt);

    // Bot runs inbox pull --ack <beacon> -> #16..#20 acked AND #21..#25 returned cleanly (0 stranded)!
    const rest = await h.pullViaProxy({ ack: beacon, ackPulled: true });
    expect(rest.status).toBe(200);
    const restTexts = (rest.json.messages as Array<{ content?: { text?: string } }>).map((m) => m.content?.text);
    expect(restTexts).toEqual(["msg-21", "msg-22", "msg-23", "msg-24", "msg-25"]);
    expect(h.server.readSeq("/Alook#5620/ch-strand")).toBe(25);
  });

  it("55. Cecilia P1-1 / Claudette P2-2 regression: retryable command_returned racing epoch bump preserves server-acked msg, and bot:removed clears stash", async () => {
    const h = await createContractHarness();
    activeCleanups.push(h.cleanup);

    h.server.addMessage({ channel: "/Alook#5620/ch-ep", channelId: "ch_ep", seq: 1, sender: "@gus#1813", text: "survive-epoch-bump" });
    h.wake("/Alook#5620/ch-ep", 1, "l_ep_1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    expect(h.server.readSeq("/Alook#5620/ch-ep")).toBe(1);

    // Model switch bumps epoch while S1 is running, then S1 emits retryable command_returned BEFORE exit.
    const cfg = { version: 1, runtime: "codex", model: { kind: "default" }, mode: { kind: "default" } };
    h.socket.emit("message", JSON.stringify({ type: "agent:model_switch", agentId: h.botId, launchId: "l_ms_ep", config: cfg }));
    await h.sessions[0]!.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });
    await vi.waitFor(() => expect(h.sessions.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
    await vi.waitFor(() => expect(h.sessions[1]!.deliveredPrompts.length).toBeGreaterThanOrEqual(1), { timeout: 3000 });
    await h.sessions[1]!.completeTurn();

    // Next wake on S2 (even with 0 unread left in D1 for ch-ep!) MUST deliver the re-stashed server-acked message!
    h.wake("/Alook#5620/ch-ep", 1, "l_ep_2");
    await vi.waitFor(
      () => expect(h.sessions[1]!.deliveredPrompts.some((p) => p.text.includes("survive-epoch-bump"))).toBe(true),
      { timeout: 3000 },
    );

    // Now test bot:removed clears unaccepted stash cleanly: hold S2 return -> bot:removed -> bot:added -> new wake must NOT replay removed bot's stash!
    const activeSession = h.sessions.at(-1)!;
    await activeSession.completeTurn();
    h.server.addMessage({ channel: "/Alook#5620/ch-rm", channelId: "ch_rm", seq: 1, sender: "@gus#1813", text: "removed-bot-secret" });
    h.wake("/Alook#5620/ch-rm", 1, "l_rm_1");
    await vi.waitFor(() => expect(activeSession.deliveredPrompts.some((p) => p.text.includes("removed-bot-secret"))).toBe(true), { timeout: 3000 });
    await activeSession.returnLastCommand({ retryable: true, evidence: "explicitly_rejected" });

    h.socket.emit("message", JSON.stringify({ type: "bot:removed", botId: h.botId }));
    await new Promise((r) => setTimeout(r, 40));
    h.socket.emit("message", JSON.stringify({ type: "bot:added", botId: h.botId, name: "ContractBot", discriminator: "0001" }));
    await new Promise((r) => setTimeout(r, 20));
    h.server.addMessage({ channel: "/Alook#5620/ch-rm2", channelId: "ch_rm2", seq: 1, sender: "@gus#1813", text: "fresh-after-readd" });
    h.wake("/Alook#5620/ch-rm2", 1, "l_rm_2");
    await vi.waitFor(
      () => expect(h.sessions.some((s) => s.deliveredPrompts.some((p) => p.text.includes("fresh-after-readd")))).toBe(true),
      { timeout: 3000 },
    );
    const readdPrompt = h.sessions.flatMap((s) => s.deliveredPrompts).find((p) => p.text.includes("fresh-after-readd"))!;
    expect(readdPrompt.text).not.toContain("removed-bot-secret");
  });

  it("56. Cecilia P1-2 regression: non-batch queued unread step on torn-down session skips runUnreadPreparation (0 D1 ackPulled mutations)", async () => {
    const h = await createContractHarness({ sessionSupportsBatchPreparation: false });
    activeCleanups.push(h.cleanup);

    // First turn completes so session S1 is live warm-idle.
    h.server.addMessage({ channel: "/Alook#5620/ch-dead", channelId: "ch_dead", seq: 1, sender: "@gus#1813", text: "first-msg" });
    h.wake("/Alook#5620/ch-dead", 1, "l_dead_1");
    await vi.waitFor(() => expect(h.sessions[0]?.deliveredPrompts).toHaveLength(1), { timeout: 3000 });
    await h.sessions[0]!.completeTurn();

    // Hold pull #2 while queuing a 3rd unread wake behind it in deliveryPreparationTails, then stop S1 BEFORE releasing pull #2.
    const releasePull2 = h.server.holdNextPullResponse();
    h.server.addMessage({ channel: "/Alook#5620/ch-dead", channelId: "ch_dead", seq: 2, sender: "@gus#1813", text: "mid-pull-msg" });
    h.wake("/Alook#5620/ch-dead", 2, "l_dead_2");
    await vi.waitFor(() => expect(h.server.pullRequests).toHaveLength(2), { timeout: 3000 });

    // Queue step #3 behind held step #2, then stop the session BEFORE releasing step #2!
    h.wake("/Alook#5620/ch-dead", 3, "l_dead_3");
    h.socket.emit("message", JSON.stringify({ type: "agent:stop", agentId: h.botId }));
    await new Promise((r) => setTimeout(r, 30));
    releasePull2();
    await new Promise((r) => setTimeout(r, 60));

    // Queued step #3 MUST skip runUnreadPreparation completely -> zero 3rd pull, readSeq stays at 2!
    expect(h.server.pullRequests).toHaveLength(2);
    expect(h.server.readSeq("/Alook#5620/ch-dead")).toBe(2);
  });
});
