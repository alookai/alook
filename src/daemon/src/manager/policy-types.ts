import type { AgentMessage, SessionActivityObservation } from "@alook/agent-driver";

export type AgentStatus = "idle" | "starting" | "running" | "stopping";

export interface AgentMsg {
  recovery?: boolean;
  ephemeral?: boolean;
  memoryMaintenance?: boolean;
  id?: string;
  seq?: number;
  text: string;
  includeWakeFooter?: boolean;
  unreadLaunchId?: string;
  systemNotice?: string;
  readonly delivery?: AgentMessage["delivery"];
  readonly preparedInput?: AgentMessage;
}

export interface TurnIdentity {
  sessionInstanceId: string;
  turnId: string;
}

export interface RootTerminal {
  identity: TurnIdentity;
  at: number;
}

export type NativeActivityKind =
  | "turn_started"
  | "backend_turn_started"
  | "thinking"
  | "text"
  | "tool_call"
  | "tool_output"
  | "internal_progress"
  | "recovery"
  | "turn_end";

export type RuntimePhase = "idle" | "admission" | "inference" | "tool" | "recovery" | "terminal";

export interface TurnSilencePolicy {
  nativeIdleTimeoutMs: number;
  daemonGraceMs: number;
  recoveryGraceMs: number;
  maxRecoveryExtensions: number;
  normalBudgetMs: number;
}

export interface PendingAdmission {
  sessionInstanceId: string;
  commandId: string;
  exactAgentMsg: AgentMsg;
  admittedAt: number;
  driverAcknowledged: boolean;
  mode: "busy" | "idle";
  requeueOnFailure: boolean;
}

export type RootLease =
  | { state: "detached" }
  | { state: "none"; lastTerminal: RootTerminal | null }
  | {
      state: "active";
      identity: TurnIdentity;
      lastWorkAt: number;
      nativeDeadlineAt: number;
      recoveryExtensionsUsed: number;
      outstandingToolUses?: number;
      outstandingToolCallIds?: readonly string[];
    }
  | {
      state: "suspect_active";
      identity: TurnIdentity;
      lastWorkAt: number;
      nativeDeadlineAt: number;
      recoveryExtensionsUsed: number;
      outstandingToolUses?: number;
      outstandingToolCallIds?: readonly string[];
      reason: "work_after_terminal";
    };

export type ExecutionEpoch =
  | { sessionInstanceId: null; lease: { state: "detached" } }
  | { sessionInstanceId: string; lease: Exclude<RootLease, { state: "detached" }> };

export interface AgentState {
  recoveryAttempted?: boolean;
  sessionActivity?: SessionActivityObservation;
  agentId: string;
  status: AgentStatus;
  inbox: AgentMsg[];
  sessionId: string | null;
  sessionStartedAtMs: number | null;
  lastDailyResetDayKey: string | null;
  /** Backend session that has already consumed its one same-session stall recovery. */
  stalledSessionId: string | null;
  execution: ExecutionEpoch;
  pendingAdmissions: PendingAdmission[];
  turnId: string | null;
  turnActive: boolean;
  lastProgressAt: number;
  lastNativeActivityAt: number;
  lastNativeActivityKind: NativeActivityKind | null;
  runtimePhase: RuntimePhase;
  backendTurnId: string | null;
  turnSilence: TurnSilencePolicy;
  lastDeliverAt: number | null;
  idleSince: number | null;
  memoryMaintenanceDirty: boolean;
  memoryMaintenanceInFlight: boolean;
  memoryMaintenanceBlocked: boolean;
  pendingRealWork: boolean;
  activeTurnReal: boolean;
  stoppingSince: number | null;
  resetting: boolean;
  resettingSince: number | null;
  idleTimeoutMs?: number;
  dailyMemoryReset?: boolean;
}

export interface ManagerState {
  agents: Record<string, AgentState>;
  staleThresholdMs: number;
  idleTimeoutMs: number;
  idleResetTimeoutMs: number;
  resetStuckThresholdMs: number;
  stoppingStuckThresholdMs: number;
  activeDailyReset: { agentId: string; startedAtMs: number } | null;
}

export type ManagerEvent =
  | { type: "session_activity"; agentId: string; sessionInstanceId: string; observation: SessionActivityObservation; nowMs: number }
  | {
      type: "register";
      agentId: string;
      idleTimeoutMs?: number;
      dailyMemoryReset?: boolean;
    }
  | { type: "wake"; agentId: string; message: AgentMsg; nowMs: number }
  | { type: "spawned"; agentId: string; nowMs: number }
  | { type: "queue_delivery"; agentId: string; messages: readonly AgentMsg[] }
  | { type: "backend_session"; agentId: string; sessionId: string; stalledBefore?: boolean; nowMs?: number }
  | {
      type: "attach_session";
      agentId: string;
      sessionInstanceId: string;
      nowMs: number;
      turnSilence?: TurnSilencePolicy;
    }
  | {
      type: "admission_started";
      agentId: string;
      sessionInstanceId: string;
      commandId: string;
      exactAgentMsg: AgentMsg;
      mode: "busy" | "idle";
      requeueOnFailure: boolean;
      nowMs: number;
    }
  | {
      type: "admission_settled";
      agentId: string;
      sessionInstanceId: string;
      commandId: string;
      outcome: "accepted" | "failed" | "rejected" | "skipped";
      allowIdlePublish?: boolean;
      nowMs?: number;
    }
  | {
      type: "admission_acknowledged";
      agentId: string;
      sessionInstanceId: string;
      commandId: string;
    }
  | {
      type: "turn_started";
      agentId: string;
      sessionInstanceId: string;
      turnId: string;
      commandIds: readonly string[];
      nowMs: number;
    }
  | { type: "turn_work"; agentId: string; sessionInstanceId: string; turnId: string; nowMs: number }
  | { type: "turn_tool_started"; agentId: string; sessionInstanceId: string; turnId: string; callId?: string; nowMs: number }
  | { type: "turn_tool_finished"; agentId: string; sessionInstanceId: string; turnId: string; callId?: string; nowMs: number }
  | {
      type: "turn_completed";
      agentId: string;
      sessionInstanceId: string;
      nowMs: number;
      endReason?: "errored" | "interrupted";
      turnId: string;
      terminationCause?: "runtime_error" | "killed_stalled";
      errorDetail?: string;
    }
  | { type: "session_closed"; agentId: string; sessionInstanceId: string }
  | {
      type: "exit";
      agentId: string;
      exitCode?: number | null;
      exitSignal?: string | null;
      abnormal?: boolean;
      spawnFailureReason?: string | null;
      terminationSemantics?: string | null;
      interrupted?: boolean;
      commandFailed?: boolean;
      stripInboxUnread?: boolean;
      nowMs?: number;
    }
  | { type: "tick"; nowMs: number }
  | { type: "reset_session"; agentId: string; preserveMaintenance?: boolean }
  | { type: "memory_committed"; agentId: string }
  | { type: "memory_maintenance_aborted"; agentId: string; block?: boolean }
  | { type: "begin_reset"; agentId: string; nowMs: number }
  | { type: "rewake_after_reset"; agentId: string; message: AgentMsg }
  | { type: "runtime_config_queued"; agentId: string; message: AgentMsg }
  | { type: "runtime_config_applied"; agentId: string }
  | {
      type: "runtime_signal";
      agentId: string;
      sessionInstanceId: string;
      turnId: string;
      kind: NativeActivityKind;
      phase: RuntimePhase;
      nowMs: number;
      backendTurnId?: string;
      recoveryStage?: "retrying" | "recovered";
    }
  | {
      type: "stall_control_failed";
      agentId: string;
      sessionId: string;
      transition: "attempt" | "fence" | "clear";
    }
  | {
      type: "delivery_rejected";
      agentId: string;
      message: AgentMsg;
      mode: "busy" | "idle";
    };

export type ManagerEffect =
  | { type: "spawn"; agentId: string; messages: AgentMsg[]; resumeSessionId: string | null }
  | { type: "send"; agentId: string; message: AgentMsg; mode: "busy" | "idle" }
  | { type: "stop"; agentId: string; reason: string }
  | { type: "terminate_stalled"; agentId: string; recordSessionId?: string; forgetSessionId?: string }
  | { type: "clear_stall_recovery"; agentId: string; sessionId: string }
  | { type: "expire_admission"; agentId: string; sessionInstanceId: string; commandIds: string[] }
  | { type: "requeue_delivery"; agentId: string; message: AgentMsg; mode: "busy" | "idle" }
  | { type: "maintain_idle_memory"; agentId: string; sessionId: string; reason?: "daily" }
  | { type: "force_exit"; agentId: string; reason: string };

export const DEFAULT_STALE_THRESHOLD_MS = 120_000;
export const DEFAULT_TURN_SILENCE_POLICY: TurnSilencePolicy = {
  nativeIdleTimeoutMs: 300_000,
  daemonGraceMs: 60_000,
  recoveryGraceMs: 60_000,
  maxRecoveryExtensions: 1,
  normalBudgetMs: 360_000,
};
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;
export const DEFAULT_IDLE_RESET_TIMEOUT_MS = 3 * 60 * 60 * 1_000;
export const DEFAULT_RESET_STUCK_THRESHOLD_MS = 120_000;
export const DEFAULT_STOPPING_STUCK_THRESHOLD_MS = 30_000;
export const DAILY_RESET_START_HOUR = 5;
export const DAILY_RESET_END_HOUR = 8;
export const DAILY_RESET_ACTIVE_TIMEOUT_MS = 15 * 60_000;
export const DAILY_RESET_MIN_SESSION_AGE_MS = 60_000;

export interface ReduceResult {
  state: ManagerState;
  effects: ManagerEffect[];
}

export function createInitialManagerState(
  staleThresholdMs = DEFAULT_STALE_THRESHOLD_MS,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  resetStuckThresholdMs = DEFAULT_RESET_STUCK_THRESHOLD_MS,
  stoppingStuckThresholdMs = DEFAULT_STOPPING_STUCK_THRESHOLD_MS,
  idleResetTimeoutMs = DEFAULT_IDLE_RESET_TIMEOUT_MS,
): ManagerState {
  return {
    agents: {},
    staleThresholdMs,
    idleTimeoutMs,
    idleResetTimeoutMs,
    resetStuckThresholdMs,
    stoppingStuckThresholdMs,
    activeDailyReset: null,
  };
}
