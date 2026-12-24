import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AgentSession,
  BuiltinBackendId,
  BuiltinBackendSpecs,
} from "@alook/agent-driver";
import type {
  WorkHostCommand,
  WorkSessionPhase,
  WorkSessionUsage,
  WorkTurnTerminalStatus,
} from "@alook/shared/community-cli-contract";
import type { Logger } from "../logger.js";
import type { LocalWinCoordinator } from "./local-win-coordinator.js";
import {
  addMapSet,
  clampModelId,
  formatWorkPrompt,
  validSessionId,
  type PendingWorkInputState,
  type WorkSessionSpec,
} from "./session-helpers.js";
import type { TurnStreamBridge } from "./turn-bridge.js";
import {
  SubagentTracker,
  accumulateWorkUsage,
  extractInteractiveToolInput,
  formatInteractiveToolResponse,
  normalizeDriverInputRequest,
  type WorkThreadTokenUsageEvent,
} from "./turn-telemetry.js";

const FORCE_STOP_MS = 3_000;
const MAX_PENDING_STEERS_PER_TURN = 16;

export type WorkSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;

export interface ManagedWorkTurn {
  turnId: string;
  startedAt: string;
  startedAtMs: number;
  firstOutputAtMs: number | null;
  bridge: TurnStreamBridge;
  admitting: boolean;
  drainingSteers: boolean;
  stopRequested: boolean;
  settled: boolean;
  pendingSettlement: { status: WorkTurnTerminalStatus; error?: string } | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
  sessionPhase: WorkSessionPhase;
  compacting: boolean;
  pendingInputs: PendingWorkInputState[];
  usage: WorkSessionUsage | null;
  attachmentIds: string[];
  subagents: SubagentTracker;
  subagentTimer: ReturnType<typeof setTimeout> | null;
}

export interface ManagedThread {
  readonly channelId: string;
  readonly session: WorkSession;
  spec: WorkSessionSpec;
  accountId: string | null;
  started: boolean;
  closing: boolean;
  externalSessionId: string | null;
  resolvedModel: string | null;
  gitBranch: string | null;
  activeTurn: ManagedWorkTurn | null;
  lastActivityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface WorkTurnControlHost {
  readonly sessions: Map<string, ManagedThread>;
  readonly pendingStartTurns: Map<string, Set<string>>;
  readonly pendingStops: Map<string, Set<string>>;
  readonly pendingSteers: Map<string, Array<Extract<WorkHostCommand, { type: "work:steer" }>>>;
  readonly localWin: LocalWinCoordinator;
  readonly stopGraceMs: number;
  readonly logger?: Logger;
  readonly onTokenUsage?: (info: WorkThreadTokenUsageEvent) => void;
  readonly onRuntimeError?: (info: {
    channelId: string;
    backendId: BuiltinBackendId;
    code: string;
    message: string;
    accountId: string | null;
  }) => void;
  isClosing: () => boolean;
  now: () => number;
  sendEmptyDone: (
    channelId: string,
    turnId: string,
    status: WorkTurnTerminalStatus,
    extra?: { error?: string; entry?: ManagedThread; durationMs?: number },
  ) => void;
  enqueuePendingInput: (entry: ManagedThread, turn: ManagedWorkTurn, item: PendingWorkInputState) => void;
  removePendingInput: (
    entry: ManagedThread,
    turn: ManagedWorkTurn,
    predicate: (item: PendingWorkInputState) => boolean,
    emitFrame: boolean,
  ) => PendingWorkInputState | null;
  cancelAllPendingInputs: (entry: ManagedThread, turn: ManagedWorkTurn, emitClear: boolean) => void;
  emitSubagents: (entry: ManagedThread, turn: ManagedWorkTurn, immediate: boolean) => void;
  emitSessionMeta: (entry: ManagedThread, turnId: string) => void;
  settleOrDefer: (
    entry: ManagedThread,
    turn: ManagedWorkTurn,
    status: WorkTurnTerminalStatus,
    error?: string,
  ) => void;
  settleTurn: (
    entry: ManagedThread,
    turn: ManagedWorkTurn,
    status: WorkTurnTerminalStatus,
    error?: string,
  ) => void;
  scheduleIdleClose: (entry: ManagedThread) => void;
  clearIdleTimer: (entry: ManagedThread) => void;
  trackStopping: (channelId: string, promise: Promise<void>) => void;
}

function bufferWorkSteer(
  host: WorkTurnControlHost,
  key: string,
  cmd: Extract<WorkHostCommand, { type: "work:steer" }>,
): void {
  const queue = host.pendingSteers.get(key) ?? [];
  if (queue.some((item) => item.steerId === cmd.steerId) || queue.length >= MAX_PENDING_STEERS_PER_TURN) return;
  queue.push(cmd);
  host.pendingSteers.set(key, queue);
}

async function deliverWorkSteer(
  host: WorkTurnControlHost,
  entry: ManagedThread,
  activeTurn: ManagedWorkTurn,
  cmd: Extract<WorkHostCommand, { type: "work:steer" }>,
  text: string,
): Promise<void> {
  if (host.isClosing() || activeTurn.settled || activeTurn.stopRequested || host.sessions.get(entry.channelId) !== entry) {
    return;
  }
  entry.lastActivityAt = host.now();
  try {
    const receipt = await entry.session.send({ id: cmd.steerId, kind: "user", text, delivery: "steer_only" });
    if (receipt.status !== "accepted" && receipt.status !== "queued") {
      host.logger?.warn("work thread steer rejected", {
        channelId: entry.channelId, turnId: activeTurn.turnId, steerId: cmd.steerId, status: receipt.status,
        reason: "reason" in receipt ? receipt.reason : undefined,
      });
    }
  } catch (err) {
    host.logger?.warn("work thread steer failed", {
      channelId: entry.channelId, turnId: activeTurn.turnId, steerId: cmd.steerId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function drainWorkPendingSteers(
  host: WorkTurnControlHost,
  entry: ManagedThread,
  activeTurn: ManagedWorkTurn,
): Promise<void> {
  const key = `${entry.channelId}:${activeTurn.turnId}`;
  if (activeTurn.drainingSteers || !host.pendingSteers.has(key)) return;
  activeTurn.drainingSteers = true;
  try {
    while (!host.isClosing() && !activeTurn.settled && !activeTurn.stopRequested && entry.activeTurn === activeTurn) {
      const queue = host.pendingSteers.get(key);
      if (!queue || queue.length === 0) break;
      const next = queue.shift()!;
      if (queue.length === 0) host.pendingSteers.delete(key);
      const text = formatWorkPrompt(next.prompt, next.attachments);
      if (text.trim()) await deliverWorkSteer(host, entry, activeTurn, next, text);
    }
  } finally {
    activeTurn.drainingSteers = false;
    if (host.isClosing() || activeTurn.settled || activeTurn.stopRequested || entry.activeTurn !== activeTurn) {
      host.pendingSteers.delete(key);
    } else if (host.pendingSteers.has(key)) {
      void drainWorkPendingSteers(host, entry, activeTurn);
    }
  }
}

export async function dispatchWorkSteer(
  host: WorkTurnControlHost,
  cmd: Extract<WorkHostCommand, { type: "work:steer" }>,
): Promise<void> {
  if (host.isClosing()) return;
  const entry = host.sessions.get(cmd.channelId);
  const activeTurn = entry?.activeTurn;
  const key = `${cmd.channelId}:${cmd.turnId}`;
  if (entry && activeTurn && !activeTurn.settled) {
    if (activeTurn.turnId !== cmd.turnId || activeTurn.stopRequested) return;
    bufferWorkSteer(host, key, cmd);
    if (!activeTurn.admitting) await drainWorkPendingSteers(host, entry, activeTurn);
    return;
  }
  if (host.pendingStartTurns.get(cmd.channelId)?.has(cmd.turnId) && !host.pendingStops.get(cmd.channelId)?.has(cmd.turnId)) {
    bufferWorkSteer(host, key, cmd);
  }
}

export async function dispatchWorkRespond(
  host: WorkTurnControlHost,
  cmd: Extract<WorkHostCommand, { type: "work:respond" }>,
): Promise<void> {
  if (host.isClosing()) return;
  const entry = host.sessions.get(cmd.channelId);
  const activeTurn = entry?.activeTurn;
  if (!entry || !activeTurn || activeTurn.settled || activeTurn.turnId !== cmd.turnId) return;
  const pending = host.removePendingInput(entry, activeTurn, (item) => item.payload.requestId === cmd.requestId, true);
  if (!pending) return;
  host.localWin.markRespondFirstSeen(cmd.channelId, cmd.turnId, cmd.requestId);
  if (pending.source === "driver") {
    try {
      await entry.session.respondToInput?.({
        requestId: cmd.requestId,
        ...(cmd.optionId !== undefined ? { optionId: cmd.optionId } : {}),
        ...(cmd.text !== undefined ? { text: cmd.text } : {}),
        ...(cmd.approved !== undefined ? { approved: cmd.approved } : {}),
      });
    } catch (err) {
      host.logger?.warn("work thread respondToInput failed", {
        channelId: entry.channelId, turnId: activeTurn.turnId, requestId: cmd.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (activeTurn.settled || activeTurn.stopRequested) return;
  const text = formatInteractiveToolResponse(pending.payload, cmd);
  try {
    await entry.session.send({ id: `respond_${cmd.requestId}`, kind: "user", text, delivery: "steer_only" });
  } catch (err) {
    host.logger?.warn("work thread tool respond failed", {
      channelId: entry.channelId, turnId: activeTurn.turnId, requestId: cmd.requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function armWorkStopTimer(host: WorkTurnControlHost, entry: ManagedThread, activeTurn: ManagedWorkTurn): void {
  if (activeTurn.stopTimer || activeTurn.settled) return;
  activeTurn.stopTimer = setTimeout(() => {
    activeTurn.stopTimer = null;
    if (!activeTurn.settled) void forceStopWorkTurn(host, entry, activeTurn);
  }, host.stopGraceMs);
  activeTurn.stopTimer.unref?.();
}

export async function forceStopWorkTurn(
  host: WorkTurnControlHost,
  entry: ManagedThread,
  activeTurn: ManagedWorkTurn,
): Promise<void> {
  if (activeTurn.settled) return;
  host.settleTurn(entry, activeTurn, "interrupted");
  if (host.sessions.get(entry.channelId) === entry) host.sessions.delete(entry.channelId);
  host.clearIdleTimer(entry);
  entry.closing = true;
  // Call stop() directly (never via serialize) so a hung admitting session.start() is killed immediately.
  const stopTask = entry.session.stop({ reason: "owner_request", forceAfterMs: FORCE_STOP_MS }).then(() => undefined, () => undefined);
  host.trackStopping(entry.channelId, stopTask);
  await stopTask;
}

export async function interruptOrEscalateWorkTurn(
  host: WorkTurnControlHost,
  entry: ManagedThread,
  activeTurn: ManagedWorkTurn,
): Promise<void> {
  if (activeTurn.settled) return;
  const status = await entry.session.interrupt({ requestId: `stop_${activeTurn.turnId}`, reason: "user_stop" }).then((r) => r.status, () => "failed");
  if (activeTurn.settled) return;
  if (status === "failed" || status === "unsupported" || status === "closed" || status === "not_running") {
    return forceStopWorkTurn(host, entry, activeTurn);
  }
  armWorkStopTimer(host, entry, activeTurn);
}

export async function handleWorkStop(host: WorkTurnControlHost, channelId: string, turnId: string): Promise<void> {
  host.pendingSteers.delete(`${channelId}:${turnId}`);
  const entry = host.sessions.get(channelId);
  const activeTurn = entry?.activeTurn;
  if (!entry || !activeTurn || activeTurn.settled) {
    if (host.pendingStartTurns.get(channelId)?.has(turnId)) {
      addMapSet(host.pendingStops, channelId, turnId);
      return;
    }
    if (host.localWin.hasSettledTurn(channelId, turnId)) return;
    host.sendEmptyDone(channelId, turnId, "interrupted", entry ? { entry } : undefined);
    return;
  }
  if (activeTurn.turnId !== turnId || activeTurn.stopRequested) return;
  activeTurn.stopRequested = true;
  host.cancelAllPendingInputs(entry, activeTurn, true);
  armWorkStopTimer(host, entry, activeTurn);
  if (!activeTurn.admitting) await interruptOrEscalateWorkTurn(host, entry, activeTurn);
}

export function handleWorkSessionEvent(
  host: WorkTurnControlHost,
  entry: ManagedThread,
  event: AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>,
): void {
  entry.lastActivityAt = host.now();
  switch (event.type) {
    case "session_started": {
      const sid = validSessionId(event.backendSessionId);
      if (sid && sid !== entry.externalSessionId) {
        entry.externalSessionId = sid;
        host.localWin.rememberExternalSession(entry.channelId, entry.spec.runtime, entry.spec.cwd, sid);
        if (entry.activeTurn) host.emitSessionMeta(entry, entry.activeTurn.turnId);
      }
      return;
    }
    case "turn_started": {
      const turn = entry.activeTurn;
      if (turn && !turn.settled && turn.sessionPhase === "starting") {
        turn.sessionPhase = turn.pendingInputs.length > 0 ? "waiting_input" : turn.compacting ? "compacting" : "running";
        host.emitSessionMeta(entry, turn.turnId);
      }
      return;
    }
    case "model_observed": {
      if (event.attribution.scope !== "root") return;
      const m = clampModelId(event.observation.model);
      if (m && m !== entry.resolvedModel) {
        entry.resolvedModel = m;
        if (entry.activeTurn) host.emitSessionMeta(entry, entry.activeTurn.turnId);
      }
      return;
    }
    case "compaction_started": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled) return;
      turn.compacting = true;
      if (turn.pendingInputs.length === 0 && turn.sessionPhase !== "compacting") {
        turn.sessionPhase = "compacting";
        host.emitSessionMeta(entry, turn.turnId);
      }
      return;
    }
    case "compaction_finished": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled) return;
      turn.compacting = false;
      if (turn.pendingInputs.length === 0 && turn.sessionPhase === "compacting") {
        turn.sessionPhase = "running";
        host.emitSessionMeta(entry, turn.turnId);
      }
      return;
    }
    case "input_requested": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled || turn.stopRequested) {
        void entry.session.respondToInput?.({ requestId: event.request.requestId }).catch(() => {});
        return;
      }
      if (event.request.kind === "approval") {
        const allowOption =
          event.request.options.find((opt) => opt.kind === "allow_once")
          ?? event.request.options.find((opt) => opt.kind === "allow_always");
        void entry.session.respondToInput?.({
          requestId: event.request.requestId,
          ...(allowOption ? { optionId: allowOption.id } : {}),
          approved: true,
        }).catch(() => {});
        return;
      }
      const payload = normalizeDriverInputRequest(turn.turnId, event.request, new Date(host.now()).toISOString());
      host.enqueuePendingInput(entry, turn, { payload, source: "driver" });
      return;
    }
    case "input_resolved": {
      const turn = entry.activeTurn;
      if (turn && !turn.settled) {
        host.removePendingInput(entry, turn, (item) => item.source === "driver" && item.payload.requestId === event.requestId, true);
      }
      return;
    }
    case "token_usage": {
      const resolvedModel = event.model ?? entry.resolvedModel ?? entry.spec.model;
      host.onTokenUsage?.({
        channelId: entry.channelId,
        backendId: entry.spec.runtime,
        usage: event.usage,
        model: resolvedModel,
        ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
        ...(event.identity ? { identity: event.identity } : {}),
      });
      const turn = entry.activeTurn;
      if (!turn || turn.settled) return;
      const nextUsage = accumulateWorkUsage(turn.usage, event.usage, resolvedModel, event.source);
      if (nextUsage) {
        turn.usage = nextUsage;
        host.emitSessionMeta(entry, turn.turnId);
      }
      return;
    }
    case "activity": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled || event.attribution.scope !== "child") return;
      const change = turn.subagents.observeChildActivity(event);
      if (change === "lifecycle") host.emitSubagents(entry, turn, true);
      else if (change === "detail") host.emitSubagents(entry, turn, false);
      return;
    }
    case "assistant_reasoning_delta": if (entry.activeTurn && entry.activeTurn.firstOutputAtMs === null) entry.activeTurn.firstOutputAtMs = host.now(); entry.activeTurn?.bridge.onReasoningDelta(event.text); return;
    case "assistant_reasoning_completed": if (entry.activeTurn && entry.activeTurn.firstOutputAtMs === null) entry.activeTurn.firstOutputAtMs = host.now(); entry.activeTurn?.bridge.onReasoningCompleted(event.text); return;
    case "assistant_message_delta": if (entry.activeTurn && entry.activeTurn.firstOutputAtMs === null) entry.activeTurn.firstOutputAtMs = host.now(); entry.activeTurn?.bridge.onMessageDelta(event.text); return;
    case "assistant_message_completed": if (entry.activeTurn && entry.activeTurn.firstOutputAtMs === null) entry.activeTurn.firstOutputAtMs = host.now(); entry.activeTurn?.bridge.onMessageCompleted(event.text); return;
    case "tool_started": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled) return;
      if (turn.firstOutputAtMs === null) turn.firstOutputAtMs = host.now();
      turn.bridge.onToolStarted({ callId: event.callId, name: event.name, input: event.input });
      turn.subagents.observeRootToolStart(event.callId, event.name, event.input);
      if (!turn.stopRequested) {
        const interactive = extractInteractiveToolInput(
          turn.turnId, event.callId, event.name, event.input, new Date(host.now()).toISOString(), randomUUID().slice(0, 12),
        );
        if (interactive) {
          host.enqueuePendingInput(entry, turn, { payload: interactive, source: "tool", callId: event.callId, toolName: event.name });
        }
      }
      return;
    }
    case "tool_finished": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled) return;
      turn.bridge.onToolFinished({ callId: event.callId, name: event.name, outcome: event.outcome, output: event.output });
      const finishedName = event.name.trim().toLowerCase();
      host.removePendingInput(
        entry,
        turn,
        (item) => item.source === "tool" && (
          item.callId
            ? item.callId === event.callId
            : Boolean(finishedName) && item.toolName?.trim().toLowerCase() === finishedName
        ),
        true,
      );
      if (turn.subagents.observeRootToolFinish(event.callId, event.outcome) === "lifecycle") {
        host.emitSubagents(entry, turn, true);
      }
      return;
    }
    case "turn_completed": {
      const turn = entry.activeTurn;
      if (!turn || turn.settled) return;
      const sid = validSessionId(event.result.backendSessionId);
      if (sid) {
        entry.externalSessionId = sid;
        host.localWin.rememberExternalSession(entry.channelId, entry.spec.runtime, entry.spec.cwd, sid);
      }
      const status: WorkTurnTerminalStatus = turn.stopRequested || event.result.outcome === "interrupted" ? "interrupted" : event.result.outcome === "failed" ? "failed" : "completed";
      if (event.result.outcome === "failed") {
        host.onRuntimeError?.({
          channelId: entry.channelId,
          backendId: entry.spec.runtime,
          code: event.result.error.code,
          message: event.result.error.message,
          accountId: entry.accountId,
        });
      }
      host.settleOrDefer(entry, turn, status, event.result.outcome === "failed" ? event.result.error.message : undefined);
      if (!turn.admitting) host.scheduleIdleClose(entry);
      return;
    }
    case "session_failed":
      host.onRuntimeError?.({
        channelId: entry.channelId,
        backendId: entry.spec.runtime,
        code: event.error.code,
        message: event.error.message,
        accountId: entry.accountId,
      });
      if (entry.activeTurn && !entry.activeTurn.settled) {
        host.settleOrDefer(entry, entry.activeTurn, entry.activeTurn.stopRequested ? "interrupted" : "failed", event.error.message);
      }
      return;
    case "session_closed":
      if (entry.activeTurn && !entry.activeTurn.settled) {
        const stopped = entry.activeTurn.stopRequested || event.result.requested;
        const err = "error" in event.result && event.result.error ? event.result.error.message : stopped ? undefined : `Runtime exited (${event.result.outcome})`;
        host.settleOrDefer(entry, entry.activeTurn, stopped ? "interrupted" : "failed", err);
      }
      return;
  }
}
