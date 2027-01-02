import type { BuiltinBackendId } from "@alook/agent-driver";
import { scrubAgentDriverDiagnosticText } from "@alook/agent-driver/host";
import type { AgentActivityState, AgentModelReport, TurnEndReason } from "@alook/shared";
import { hasCustomEndpointProvider } from "../accounts/account-env.js";
import {
  isActivelyWorking,
  type AgentState,
  type AgentStatus,
  type ManagerEffect,
  type ManagerEvent,
  type ManagerState,
} from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import {
  normalizeTerminationCause,
  type ActiveSpawnState,
  type ActiveTurnSpan,
  type FsmTraceRecord,
  type ManagerTraceRecord,
  type TraceAbortCause,
  type TraceSpawnFailureReason,
  type TraceTerminationCause,
  type TraceTerminationSemantics,
} from "./manager-trace-types.js";
import { AUDIT_ERROR_MESSAGE_MAX_LEN } from "./tool-audit-extractor.js";
import { runtimeModelName } from "../runtime-config.js";

function normalizeAbortCause(value: unknown): TraceAbortCause {
  switch (value) {
    case "start_threw":
    case "start_rejected":
    case "send_threw":
    case "spawn_failure":
    case "handshake_timeout":
    case "reset":
    case "nap":
    case "model_switch":
    case "requested_stop":
    case "shutdown":
    case "physical_exit":
    case "terminate_stalled":
    case "force_exit":
      return value;
    default:
      return "other";
  }
}

function normalizeSpawnFailureReason(value: unknown): TraceSpawnFailureReason {
  switch (value) {
    case "ENOENT":
    case "handshake_timeout":
    case "pre_handshake_exit":
    case "spawn_threw":
      return value;
    default:
      return "other";
  }
}

function normalizeTerminationSemantics(value: unknown): TraceTerminationSemantics {
  switch (value) {
    case "killed_stalled":
    case "idle_stop":
    case "force_exit":
      return value;
    default:
      return "other";
  }
}

export function deriveActivity(agent: AgentState): AgentActivityState {
  if (agent.status === "running") return isActivelyWorking(agent) ? "running" : "idle";
  if (agent.status === "stopping" && agent.idleSince !== null) return "idle";
  return agent.status;
}

export function deriveActivitySnapshot(state: ManagerState): Record<string, AgentActivityState> {
  const snapshot: Record<string, AgentActivityState> = {};
  for (const [agentId, agent] of Object.entries(state.agents)) snapshot[agentId] = deriveActivity(agent);
  return snapshot;
}

function emitTrace(host: ManagerRuntimeHost, rec: ManagerTraceRecord): void {
  if (!host.opts.onFsmTransition) return;
  try {
    host.opts.onFsmTransition(rec);
  } catch {
  }
}

export function traceOwnerFor(
  host: ManagerRuntimeHost,
  agentId: string,
  captured?: ActiveSpawnState,
): ActiveSpawnState | undefined {
  if (captured) return captured.agentId === agentId ? captured : undefined;
  const owner = host.activeSpawnState.get(agentId);
  return owner && host.sessions.get(agentId) === owner.session ? owner : undefined;
}

export function openTurn(host: ManagerRuntimeHost, owner: ActiveSpawnState): ActiveTurnSpan {
  if (owner.activeSpan) return owner.activeSpan;
  const daemonTurnOrdinal = host.nextDaemonTurnOrdinal();
  const span: ActiveTurnSpan = {
    traceTurnId: `${owner.launchIdSnapshot ?? host.traceProcessNonce}:${daemonTurnOrdinal}`,
    daemonTurnOrdinal,
    spawnOrdinal: owner.spawnOrdinal,
    turnOrdinal: owner.nextTurnOrdinal++,
    launchIdSnapshot: owner.launchIdSnapshot,
  };
  owner.activeSpan = span;
  const nowMs = host.now();
  emitTrace(host, {
    recordKind: "turn_span",
    agentId: owner.agentId,
    event: "turn_begin",
    ...span,
    effects: [],
    nowMs,
    timeIso: new Date(nowMs).toISOString(),
  });
  return span;
}

export function closeTurn(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  expectedSpan: ActiveTurnSpan | null,
  close:
    | { event: "turn_end"; outcome: "clean" | "errored"; terminationCause?: TraceTerminationCause }
    | { event: "turn_abort"; abortCause: TraceAbortCause },
): boolean {
  if (!expectedSpan || owner.activeSpan !== expectedSpan) return false;
  owner.activeSpan = null;
  const timelineTurnOwner = owner.timelineTurnOwner;
  owner.timelineTurnOwner = null;
  if (timelineTurnOwner) host.opts.timeline?.finalizeTurn(owner.agentId, timelineTurnOwner);
  const nowMs = host.now();
  const base = {
    recordKind: "turn_span" as const,
    agentId: owner.agentId,
    ...expectedSpan,
    effects: [],
    nowMs,
    timeIso: new Date(nowMs).toISOString(),
  };
  if (close.event === "turn_end") {
    emitTrace(host, {
      ...base,
      event: "turn_end",
      outcome: close.outcome,
      ...(close.terminationCause ? { terminationCause: close.terminationCause } : {}),
    });
  } else {
    emitTrace(host, {
      ...base,
      event: "turn_abort",
      abortCause: normalizeAbortCause(close.abortCause),
    });
  }
  return true;
}

export function abortCurrentTurn(host: ManagerRuntimeHost, agentId: string, cause: TraceAbortCause): void {
  const owner = traceOwnerFor(host, agentId);
  if (owner) closeTurn(host, owner, owner.activeSpan, { event: "turn_abort", abortCause: cause });
}

function traceDiagnostics(
  host: ManagerRuntimeHost,
  agentId: string,
  capturedOwner?: ActiveSpawnState,
): Pick<
  FsmTraceRecord,
  | "deliveryPhase"
  | "physicalOpenCount"
  | "turnCount"
  | "commandAdmissionCount"
  | "commandAdmissionLatencyTotalMs"
  | "queueDwellCount"
  | "queueDwellTotalMs"
  | "sseReconnectCount"
  | "outstandingToolUses"
  | "anonymousOutstandingToolUses"
  | "toolLifecycleMismatchCount"
  | "resumeOutcome"
  | "terminalOwnerKind"
> {
  const owner = host.traceOwnerFor(agentId, capturedOwner);
  const snapshot = owner?.session?.snapshot();
  const pending = owner
    ? [...owner.pendingDeliverySpans.values()].find((delivery) => !delivery.driverObserved)
    : undefined;
  const snapshotDiagnostics = snapshot?.diagnostics;
  const deliveryPhase = pending
    ? pending.mode === "idle" ? "admission_wait" : "steering"
    : snapshotDiagnostics?.deliveryPhase ?? "idle";
  if (!snapshotDiagnostics) return { deliveryPhase };
  return { deliveryPhase, ...snapshotDiagnostics.metrics };
}

export function emitFsmTransitionTrace(
  host: ManagerRuntimeHost,
  event: ManagerEvent,
  effects: ManagerEffect[],
  capturedOwner?: ActiveSpawnState,
): void {
  if (!host.opts.onFsmTransition) return;
  const eventAgentId = (event as { agentId?: string }).agentId;
  const emit = (agentId: string): void => {
    const a = host.state.agents[agentId];
    if (!a) return;
    const nowMs = host.now();
    const diagnostics = traceDiagnostics(host, agentId, capturedOwner);
    const activeSpan = host.traceOwnerFor(agentId, capturedOwner)?.activeSpan ?? null;
    const myEffects = effects.filter((e) => (e as { agentId?: string }).agentId === agentId).map((e) => e.type);
    emitTrace(host, {
      recordKind: "fsm",
      agentId,
      event: event.type === "turn_work"
        ? "root_work"
        : event.type === "turn_completed"
          ? "turn_end"
          : event.type,
      status: a.status,
      turnId: a.turnId,
      turnActive: a.turnActive,
      inbox: a.inbox.length,
      lastDeliverAt: a.lastDeliverAt,
      lastProgressAt: a.lastProgressAt,
      lastNativeActivityAt: a.lastNativeActivityAt,
      lastNativeActivityKind: a.lastNativeActivityKind,
      runtimePhase: a.runtimePhase,
      backendTurnId: a.backendTurnId,
      turnSilenceBudgetMs: a.turnSilence.normalBudgetMs,
      nativeDeadlineAt:
        a.execution.lease.state === "active" || a.execution.lease.state === "suspect_active"
          ? a.execution.lease.nativeDeadlineAt
          : null,
      recoveryExtensionsUsed:
        a.execution.lease.state === "active" || a.execution.lease.state === "suspect_active"
          ? a.execution.lease.recoveryExtensionsUsed
          : 0,
      idleSince: a.idleSince,
      resetting: a.resetting,
      resettingSince: a.resettingSince,
      stoppingSince: a.stoppingSince,
      ...diagnostics,
      effects: myEffects,
      nowMs,
      timeIso: new Date(nowMs).toISOString(),
      ...(activeSpan ? activeSpan : {}),
      sinceProgressMs: nowMs - a.lastProgressAt,
      sinceNativeActivityMs: nowMs - a.lastNativeActivityAt,
      sinceDeliverMs: a.lastDeliverAt === null ? null : nowMs - a.lastDeliverAt,
      sinceStoppingMs: a.stoppingSince === null ? null : nowMs - a.stoppingSince,
      ...(event.type === "turn_completed" && (event as { endReason?: "errored" }).endReason === "errored"
        ? {
            endReason: "errored" as const,
            terminationCause: normalizeTerminationCause(
              (event as { terminationCause?: unknown }).terminationCause,
            ),
          }
        : {}),
      ...(event.type === "exit"
        ? {
            exitCode: (event as { exitCode?: number | null }).exitCode ?? null,
            exitSignal: (event as { exitSignal?: string | null }).exitSignal ?? null,
            abnormal: (event as { abnormal?: boolean }).abnormal ?? false,
            ...((event as { spawnFailureReason?: string | null }).spawnFailureReason != null
              ? {
                  spawnFailureReason: normalizeSpawnFailureReason(
                    (event as { spawnFailureReason?: unknown }).spawnFailureReason,
                  ),
                }
              : {}),
            ...((event as { terminationSemantics?: string | null }).terminationSemantics != null
              ? {
                  terminationSemantics: normalizeTerminationSemantics(
                    (event as { terminationSemantics?: unknown }).terminationSemantics,
                  ),
                }
              : {}),
          }
        : {}),
    });
  };
  if (eventAgentId) {
    emit(eventAgentId);
  } else if (event.type === "tick") {
    for (const id of Object.keys(host.state.agents)) emit(id);
  }
}

export function logSessionEnded(
  host: ManagerRuntimeHost,
  agentId: string,
  reason: "turn_end" | "stopped" | "terminate_stalled" | "exit",
  sessionId = host.liveSessions.get(agentId) ?? "",
): void {
  host.log.info("agent session ended", { agentId, sessionId, reason });
}

export const isCloneWorkload = (host: ManagerRuntimeHost, agentId: string): boolean =>
  host.workloads.get(agentId)?.kind === "clone";

export function emitMainBotAuditEvent(
  host: ManagerRuntimeHost,
  agentId: string,
  event: Parameters<NonNullable<ManagerRuntimeHost["opts"]["onBotAuditEvent"]>>[1],
  debugLabel: string,
): void {
  if (!host.opts.onBotAuditEvent || isCloneWorkload(host, agentId)) return;
  try {
    host.opts.onBotAuditEvent(agentId, event, {
      sessionId: host.liveSessions.get(agentId) ?? null,
      launchId: host.launchIds.get(agentId) ?? null,
    });
  } catch (err) {
    host.log.debug(`audit emit failed (${debugLabel})`, { agentId, err: String(err) });
  }
}

export function notifyMainSessionBoundary(
  host: ManagerRuntimeHost,
  agentId: string,
  opts: {
    fenceTimeline?: boolean;
    boundary?: Parameters<NonNullable<ManagerRuntimeHost["opts"]["onSessionBoundaryReset"]>>[1];
    locallyStopped?: Parameters<NonNullable<ManagerRuntimeHost["opts"]["onAgentLocallyStopped"]>>[0]["reason"];
    teardown?: Parameters<NonNullable<ManagerRuntimeHost["opts"]["onAgentTeardown"]>>[1];
  },
): Promise<void> {
  if (isCloneWorkload(host, agentId)) return Promise.resolve();
  if (opts.fenceTimeline) host.opts.timeline?.fenceSession(agentId);
  if (opts.boundary) host.opts.onSessionBoundaryReset?.(agentId, opts.boundary);
  if (opts.locallyStopped) host.opts.onAgentLocallyStopped?.({ agentId, reason: opts.locallyStopped });
  return opts.teardown && host.opts.onAgentTeardown
    ? Promise.resolve(host.opts.onAgentTeardown(agentId, opts.teardown)).catch(() => {})
    : Promise.resolve();
}

export function emitErrorAudit(
  host: ManagerRuntimeHost,
  agentId: string,
  scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset",
  code: string,
  rawMessage: string,
): void {
  if (!host.opts.onBotAuditEvent || isCloneWorkload(host, agentId)) return;
  const stableCode = /^[A-Za-z0-9_.-]{1,100}$/.test(code) ? code : "runtime_error";
  const message = scrubAgentDriverDiagnosticText(rawMessage).slice(0, AUDIT_ERROR_MESSAGE_MAX_LEN);
  emitMainBotAuditEvent(host, agentId, {
    kind: "error",
    payload: { scope, code: stableCode, message, model: runtimeModelName(host.runtimeConfigs.get(agentId)) ?? null },
  }, "error");
}

export function getInterruptedTurns(host: ManagerRuntimeHost): Array<{ agentId: string; sessionId: string | null }> {
  return Object.values(host.state.agents).filter((agent) => {
    if (host.workloads.get(agent.agentId)?.kind === "clone") return false;
    const owner = host.activeSpawnState.get(agent.agentId);
    return agent.turnActive && !agent.recoveryAttempted && !agent.resetting && !owner?.discardEvents
      && !["owner_request", "idle_stop", "force_exit"].includes(owner?.terminationSemantics ?? "");
  }).map(({ agentId, sessionId }) => ({ agentId, sessionId }));
}

export function buildModelReport(host: ManagerRuntimeHost, agentId: string): AgentModelReport | undefined {
  const owner = host.activeSpawnState.get(agentId);
  if (!owner || owner.superseded || owner.torndown || owner.discardEvents) return undefined;
  const snapshot = owner.session?.snapshot();
  const observed = snapshot?.observedModel;
  const backendId = host.liveBackendIds.get(agentId) ?? null;
  if (!observed || observed.source === "aggregate" || !backendId || snapshot?.sessionInstanceId !== owner.sessionInstanceId) return undefined;
  const observedAt = new Date(observed.observedAt);
  if (!Number.isFinite(observedAt.getTime())) return undefined;
  return {
    agentId,
    backendId,
    runtimeConfigRevision: host.appliedRuntimeConfigs.get(agentId)?.runtimeConfigRevision ?? 0,
    sessionInstanceId: snapshot.sessionInstanceId,
    ...(snapshot.backendSessionId ? { sessionId: snapshot.backendSessionId } : {}),
    ...(host.launchIds.get(agentId) ? { launchId: host.launchIds.get(agentId)! } : {}),
    model: observed.model,
    source: observed.source,
    ...(backendId === "grok" && observed.source === "session" ? { afterSetup: true as const } : {}),
    ...(observed.provider ? { provider: observed.provider } : {}),
    ...(observed.responseId ? { responseId: observed.responseId } : {}),
    observedAt: observedAt.toISOString(),
  };
}

export function emitWorkloadRuntimeError(
  host: ManagerRuntimeHost,
  agentId: string,
  owner: ActiveSpawnState,
  info: {
    backendId: BuiltinBackendId;
    code: string;
    message: string;
    resetsAt?: string;
    spawnStage?: string;
    errno?: string;
    notifyTurnFailed?: { beforeStart: boolean };
  },
): void {
  const workload = host.workloads.get(agentId);
  const cfg = host.appliedRuntimeConfigs.get(agentId) ?? host.runtimeConfigs.get(agentId);
  const hasCustomEndpoint = owner.hasCustomEndpoint ?? hasCustomEndpointProvider(cfg);
  try {
    host.opts.onRuntimeError?.({
      agentId: workload?.ownerAgentId ?? agentId, backendId: info.backendId,
      code: info.code, message: info.message, accountId: owner.accountId, hasCustomEndpoint,
      ...(workload?.kind === "clone" ? { isClone: true } : {}),
      ...(info.resetsAt ? { resetsAt: info.resetsAt } : {}),
      ...(info.spawnStage ? { spawnStage: info.spawnStage } : {}),
      ...(info.errno ? { errno: info.errno } : {}),
    });
    if (info.notifyTurnFailed) {
      workload?.callbacks?.onTurnFailed?.({
        backendId: info.backendId, code: info.code, reason: info.message,
        ...(info.resetsAt ? { resetsAt: info.resetsAt } : {}),
        beforeStart: info.notifyTurnFailed.beforeStart, hasCustomEndpoint,
      });
    }
  } catch {}
}

export function emitWorkloadTurnEnded(
  host: ManagerRuntimeHost,
  agentId: string,
  info: {
    backendId: BuiltinBackendId | null;
    endReason: TurnEndReason;
    errorCode?: string;
    durationMs: number;
    emitTurnEnded?: boolean;
    op?: { outcome: "ok" | "error" | "timeout" | "cancelled"; spawn?: boolean; errorCode?: string };
  },
): void {
  const workload = host.workloads.get(agentId);
  const isClone = workload?.kind === "clone";
  if (info.emitTurnEnded !== false) {
    try {
      host.opts.onTurnEnded?.(
        workload?.cloneHandle
          ? {
              agentId: workload.ownerAgentId, cloneHandle: workload.cloneHandle,
              backendId: info.backendId, endReason: info.endReason, durationMs: info.durationMs,
              ...(info.errorCode ? { errorCode: info.errorCode } : {}),
            }
          : { agentId, endReason: info.endReason },
      );
    } catch {}
  }
  if (!info.op) return;
  const opErrorCode = info.op.errorCode ?? info.errorCode;
  try {
    host.opts.onOpTelemetry?.({
      kind: "operation", name: "daemon.agent_turn", surface: info.backendId ?? "unknown",
      target: info.op.spawn ? (isClone ? "clone_spawn" : "spawn") : (isClone ? "clone_turn" : "bot_turn"),
      outcome: info.op.outcome, endReason: info.endReason, durationMs: info.durationMs,
      ...(opErrorCode ? { errorCode: opErrorCode } : {}),
    });
  } catch {}
}

export function publishWorkloadActivity(
  host: ManagerRuntimeHost,
  agentId: string,
  prevActivity: AgentActivityState | undefined,
  nextActivity: AgentActivityState,
  opts: {
    backendId?: BuiltinBackendId | null;
    model?: string | null;
    emitIdleSettled?: boolean;
  } = {},
): void {
  const workload = host.workloads.get(agentId);
  const isClone = workload?.kind === "clone";
  const owner = host.activeSpawnState.get(agentId);
  const backendId = opts.backendId !== undefined ? opts.backendId : (host.liveBackendIds.get(agentId) ?? null);
  const model = opts.model !== undefined ? opts.model : (owner?.observedModel ?? owner?.configuredModel ?? null);
  host.emitEffectiveActivity(workload?.ownerAgentId ?? agentId, isClone ? "clone" : "parent",
    isClone ? undefined : nextActivity, { workloadId: agentId, state: nextActivity, backendId, model });
  if (isClone) {
    if ((prevActivity === "running") !== (nextActivity === "running")) {
      workload.callbacks?.onActivityChange?.(nextActivity === "running", { backendId, model });
    }
    if (opts.emitIdleSettled && nextActivity === "idle") workload.callbacks?.onIdleSettled?.();
  } else {
    host.opts.onAgentActivity?.({ agentId, state: nextActivity });
  }
}

export function buildStatusProjection(host: ManagerRuntimeHost, nowMs: number): Array<{
  agentId: string;
  status: AgentStatus;
  derivedActivity: AgentActivityState;
  turnActive: boolean;
  inbox: number;
  sinceProgressMs: number;
  stoppingSince: number | null;
}> {
  const workingOwners = new Set<string>();
  for (const [wid, spec] of host.workloads) {
    if (spec.kind === "clone" && host.state.agents[wid] && deriveActivity(host.state.agents[wid]!) === "running") {
      workingOwners.add(spec.ownerAgentId);
    }
  }
  const out = Object.values(host.state.agents)
    .filter((a) => host.workloads.get(a.agentId)?.kind !== "clone")
    .map((a) => {
      const hasWorkingClone = workingOwners.has(a.agentId);
      return {
        agentId: a.agentId,
        status: a.status,
        derivedActivity: hasWorkingClone ? "running" : deriveActivity(a),
        turnActive: hasWorkingClone || a.turnActive,
        inbox: a.inbox.length,
        sinceProgressMs: nowMs - a.lastProgressAt,
        stoppingSince: a.stoppingSince,
      };
    });
  for (const ownerId of workingOwners) {
    if (out.some((entry) => entry.agentId === ownerId)) continue;
    out.push({
      agentId: ownerId, status: "running", derivedActivity: "running",
      turnActive: true, inbox: 0, sinceProgressMs: 0, stoppingSince: null,
    });
  }
  return out;
}
