import type { AgentActivityState, TurnEndReason } from "@alook/shared";
import type {
  AgentMsg,
  AgentStatus,
  ManagerEffect,
  ManagerEvent,
  NativeActivityKind,
  RuntimePhase,
  TurnSilencePolicy,
} from "./manager-policy.js";
import type {
  AgentEvent,
  AgentMessage,
  AgentSession,
  AgentSessionSnapshot,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  ProviderQuotaObservation,
  TokenUsageDelta,
  TokenUsageIdentity,
  TokenUsageModelDelta,
} from "@alook/agent-driver";
import type { HostLaunchContext } from "./host-context.js";
import type { RuntimeConfig } from "../runtime-config.js";
import type { Logger } from "../logger.js";
import type { ResumeSessionResolution } from "../timeline/timeline.js";
import type { SystemEntryType } from "../timeline/types.js";
import type { TimelineTurnOwner } from "../timeline/recorder.js";
import type { Message } from "../server/contract.js";
import type { ActiveSessionScopeForFn } from "../accounts/account-env.js";
import type { DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";

export const SESSION_STOP_GRACE_MS = 2_000;
export const ACCOUNT_ROLLOVER_GRACE_MS = 8_000;
export const ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS = 1_000;

export interface RolloverBackendSessionsOptions {
  readonly immediate?: boolean;
  readonly graceMs?: number;
  readonly workloadKind?: "main" | "clone";
}

export interface RolloverBackendSessionsResult {
  readonly immediate: number;
  readonly deferred: number;
}

export type { AgentActivityState } from "@alook/shared";
export type DaemonAgentSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
export type RuntimeConfigUpdateResult =
  | "applied"
  | "acknowledged"
  | "deferred"
  | "saved_for_start"
  | "stale"
  | "idempotent";

export type PreparedUnreadDelivery =
  | { kind: "skip"; onSkipped?: () => void }
  | {
      kind: "deliver";
      text: string;
      includeWakeFooter: boolean;
      inlinedMessages?: Message[];
      onAccepted?: () => void;
      onReturned?: (retryable: boolean) => void;
      onRejected?: (retryable: boolean) => void;
    };

export type ManagedEvent = AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>;
export type TraceTerminationCause = "runtime_error" | "killed_stalled" | "other";
export type TraceSpawnFailureReason =
  | "ENOENT"
  | "handshake_timeout"
  | "pre_handshake_exit"
  | "spawn_threw"
  | "other";
export type TraceTerminationSemantics = "killed_stalled" | "idle_stop" | "force_exit" | "other";
export type TraceAbortCause =
  | "start_threw"
  | "start_rejected"
  | "send_threw"
  | "spawn_failure"
  | "handshake_timeout"
  | "reset"
  | "nap"
  | "model_switch"
  | "requested_stop"
  | "shutdown"
  | "physical_exit"
  | "terminate_stalled"
  | "force_exit"
  | "other";

export interface ActiveTurnSpan {
  traceTurnId: string;
  daemonTurnOrdinal: number;
  spawnOrdinal: number;
  turnOrdinal: number;
  launchIdSnapshot: string | null;
}

export interface PendingDeliveryTrace {
  sessionInstanceId: string;
  span: ActiveTurnSpan | null;
  mode: "busy" | "idle";
  driverObserved: boolean;
  submittedAtMs?: number;
  steerTelemetryEmitted?: boolean;
}

export interface ActiveSpawnState {
  agentId: string;
  workingDirectory?: string; agentCliPath?: string;
  onAgentCliPathHealed?: (nextPath: string) => void;
  session: DaemonAgentSession | null;
  pendingFactory?: Promise<void>;
  pendingStop?: Promise<void>;
  sessionInstanceId: string | null;
  preopened?: boolean;
  wasPreopened?: boolean;
  started?: boolean;
  launchMsg?: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> };
  revokeLaunchVoucher?: () => void;
  hasEstablished: boolean;
  resumedSessionId: string | null;
  hasReportedSpawnFailure: boolean;
  suppressExitLog: boolean;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  torndown: boolean;
  superseded: boolean;
  discardEvents: boolean;
  stalledSessionIdAtLaunch: string | null;
  accountId: string | null;
  sessionScope?: string;
  hasCustomEndpoint?: boolean;
  userEnv?: Readonly<Record<string, string | undefined>>;
  configuredModel?: string | null;
  observedModel?: string | null;
  workingSince?: string | null;
  spawnFailureReason: string | null;
  terminationSemantics: string | null;
  hadActiveTurnAtInterrupt: boolean;
  pendingInterruptedSwitch?: boolean;
  stallAuditEmitted: boolean;
  commandFailed: boolean;
  driverCommandFailed?: boolean;
  turnHasTokenUsage: boolean;
  turnUsageUnavailable: boolean;
  turnEndRecorded: boolean;
  admissionExpired: boolean;
  spawnOrdinal: number;
  spawnStartedAtMs: number;
  completedTurnsInSpawn: number;
  turnIsCold: boolean;
  turnStartedAtMs: number | null;
  turnWarmStartedAtMs: number | null;
  turnTtftRecorded: boolean;
  launchIdSnapshot: string | null;
  initialUnreadLaunchId: string | null;
  nextTurnOrdinal: number;
  activeSpan: ActiveTurnSpan | null;
  timelineTurnOwner: TimelineTurnOwner | null;
  pendingDeliverySpans: Map<string, PendingDeliveryTrace>;
  acceptedIdleDeliveries: Map<string, number>;
  acceptedBusySteers: Map<string, number>;
  inputDeliveries: Map<string, AgentMsg>;
  pendingUnreadMessages: Map<string, AgentMsg>;
  unreadHooks: Map<
    string,
    {
      launchId?: string;
      onReturned?: (retryable: boolean) => void;
      onRejected?: (retryable: boolean) => void;
    }
  >;
  acceptedCallbacks: Map<
    string,
    {
      onAccepted?: () => void;
      inlinedMessages?: Message[];
    }
  >;
  pendingTimelineInboxPulls: Map<string, Message[]>;
  retriedCommandIds: Set<string>;
}

export function isTurnBoundarySteeringCancellation(code: string): boolean {
  return code === "turn_completed_before_command_acceptance"
    || code === "turn_closed_before_command_acceptance";
}

export interface ManagedSessionLifecycle {
  agentId: string;
  session: DaemonAgentSession;
  done: Promise<void>;
  stopping?: Promise<void>;
}

interface TraceRecordBase {
  agentId: string;
  effects: ManagerEffect["type"][];
  nowMs: number;
  timeIso: string;
}

export type ManagerFsmTraceEvent = ManagerEvent["type"] | "root_work" | "turn_end";

export interface FsmTraceRecord extends TraceRecordBase, Partial<ActiveTurnSpan> {
  recordKind: "fsm";
  event: ManagerFsmTraceEvent;
  status: AgentStatus;
  turnId: string | null;
  turnActive: boolean;
  inbox: number;
  lastDeliverAt: number | null;
  lastProgressAt: number;
  lastNativeActivityAt: number;
  lastNativeActivityKind: NativeActivityKind | null;
  runtimePhase: RuntimePhase;
  backendTurnId: string | null;
  turnSilenceBudgetMs: number;
  nativeDeadlineAt: number | null;
  recoveryExtensionsUsed: number;
  idleSince: number | null;
  resetting: boolean;
  resettingSince: number | null;
  stoppingSince: number | null;
  deliveryPhase: AgentSessionSnapshot["diagnostics"]["deliveryPhase"];
  physicalOpenCount?: number;
  turnCount?: number;
  commandAdmissionCount?: number;
  commandAdmissionLatencyTotalMs?: number;
  queueDwellCount?: number;
  queueDwellTotalMs?: number;
  sseReconnectCount?: number;
  outstandingToolUses?: number;
  anonymousOutstandingToolUses?: number;
  toolLifecycleMismatchCount?: number;
  resumeOutcome?: "not_requested" | "pending" | "resumed" | "unverified" | "reset_required" | "failed";
  terminalOwnerKind?: "transport_request" | "vendor_message" | "prompt_invocation" | "lane_generation";
  sinceProgressMs: number;
  sinceNativeActivityMs: number;
  sinceDeliverMs: number | null;
  sinceStoppingMs: number | null;
  endReason?: "errored";
  terminationCause?: TraceTerminationCause;
  exitCode?: number | null;
  exitSignal?: string | null;
  abnormal?: boolean;
  spawnFailureReason?: TraceSpawnFailureReason;
  terminationSemantics?: TraceTerminationSemantics;
}

export type TurnSpanTraceRecord = TraceRecordBase &
  ActiveTurnSpan &
  (
    | { recordKind: "turn_span"; event: "turn_begin" }
    | {
        recordKind: "turn_span";
        event: "turn_end";
        outcome: "clean" | "errored";
        terminationCause?: TraceTerminationCause;
      }
    | { recordKind: "turn_span"; event: "turn_abort"; abortCause: TraceAbortCause }
  );

export type ManagerTraceRecord = FsmTraceRecord | TurnSpanTraceRecord;

export function normalizeTerminationCause(value: unknown): TraceTerminationCause {
  return value === "runtime_error" || value === "killed_stalled" ? value : "other";
}

export type UnreadDeliveryContext = { readonly delivery: "prompt" | "steer"; readonly preSpawn?: boolean };

export type DeliveryBatchPreparer = (
  messages: readonly AgentMessage[],
  context?: UnreadDeliveryContext,
) => Promise<readonly AgentMessage[]>;

export type SessionFactory = (args: {
  agentId: string;
  ctx: HostLaunchContext;
  runtimeConfig: RuntimeConfig;
  prepareDeliveryBatch?: DeliveryBatchPreparer;
}) => DaemonAgentSession | Promise<DaemonAgentSession>;

interface WorkloadCallbacks {
  readonly onActivityChange?: (
    working: boolean,
    info: {
      backendId: BuiltinBackendId | null;
      model: string | null;
    },
  ) => void;
  readonly onModelObserved?: (model: string) => void;
  readonly onSessionStarted?: (info: {
    sessionId: string;
    backendId: BuiltinBackendId;
    accountId: string | null;
    sessionScope?: string;
  }) => void;
  readonly onTurnFailed?: (info: {
    backendId: BuiltinBackendId | null;
    code: string;
    reason: string;
    resetsAt?: string;
    beforeStart: boolean;
    hasCustomEndpoint: boolean;
  }) => void;
  readonly onTokenMilestone?: (usage: TokenUsageDelta, identity?: TokenUsageIdentity) => void;
  readonly onSpawnFailed?: (reason: string, message?: string) => void;
  readonly onSessionClosed?: (info: {
    requested: boolean;
    abnormal: boolean;
    stalled: boolean;
    commandFailed?: boolean;
    reason: string;
  }) => void;
  readonly onIdleSettled?: () => void;
}

type BaseContextResult = Omit<HostLaunchContext, "prompt" | "config" | "standingPrompt"> & {
  standingPrompt?: string;
  config?: HostLaunchContext["config"];
};

export interface WorkloadSpec {
  readonly kind: "main" | "clone";
  readonly workloadId: string;
  readonly ownerAgentId: string;
  readonly cloneHandle?: string;
  readonly formatUsageIdentity?: (identity: TokenUsageIdentity) => TokenUsageIdentity;
  readonly idleTimeoutMs?: number;
  readonly dailyMemoryReset?: boolean;
  readonly turnSilenceOverride?: TurnSilencePolicy;
  readonly driverFor?: (runtimeConfig?: RuntimeConfig) => { readonly id: BuiltinBackendId };
  readonly baseContextFor?: () => BaseContextResult;
  readonly sessionFactory?: SessionFactory;
  readonly sessionSupportsBatchPreparation?: boolean;
  readonly resolveResumeSession?: (provider: string | null) => {
    sessionId: string | null;
    accountId?: string | null;
    sessionScope?: string;
  };
  readonly clearResumeSession?: () => void;
  readonly hasPendingUnread?: () => boolean;
  readonly prepareUnreadDelivery?: (msg: AgentMsg, context?: UnreadDeliveryContext) => Promise<PreparedUnreadDelivery>;
  readonly callbacks?: WorkloadCallbacks;
}

export interface WorkloadActivityMeta {
  readonly workloadId: string;
  readonly state: AgentActivityState;
  readonly backendId: BuiltinBackendId | null;
  readonly model: string | null;
}

export interface EffectiveActivityEntry {
  readonly state: AgentActivityState;
  readonly mainState: AgentActivityState;
}

export interface WorkloadLiveSnapshot {
  readonly live: boolean;
  readonly hasPendingLifecycle: boolean;
  readonly status?: AgentStatus;
  readonly pendingResumeHandshake?: boolean;
  readonly midTurnDelivery?: string;
  readonly working: boolean;
  readonly workingSince: string | null;
  readonly backendId: BuiltinBackendId | null;
  readonly configuredModel: string | null;
  readonly observedModel: string | null;
}

export interface ManagerRuntimeOpts {
  driverFor: (agentId: string, runtimeConfig?: RuntimeConfig) => { readonly id: BuiltinBackendId };
  baseContextFor: (agentId: string) => BaseContextResult;
  sessionFactory?: SessionFactory;
  credentialProxy?: HostLaunchContext["credentialProxy"];
  isOwnerPinned?: () => boolean;
  staleThresholdMs?: number;
  idleTimeoutMs?: number;
  idleResetTimeoutMs?: number;
  resetStuckThresholdMs?: number;
  stoppingStuckThresholdMs?: number;
  handshakeTimeoutMs?: number;
  accountRolloverGraceMs?: number;
  tickIntervalMs?: number;
  now?: () => number;
  onAgentSession?: (info: { agentId: string; sessionId: string; launchId: string }) => void;
  onAgentActivity?: (info: { agentId: string; state: AgentActivityState }) => void;
  onTurnStarted?: (info: { agentId: string }) => void;
  onTurnCompleted?: (info: {
    agentId: string;
    ok: boolean;
    interrupted?: boolean;
    endReason?: TurnEndReason;
    sessionClosing?: boolean;
    sessionId?: string | null;
    launchId?: string | null;
  }) => void;
  onTurnEnded?: (info: {
    agentId: string;
    cloneHandle?: string;
    backendId?: BuiltinBackendId | null;
    endReason: TurnEndReason;
    errorCode?: string;
    durationMs?: number;
  }) => void;
  onTokenUsageStatus?: (info: { agentId: string; backendId: BuiltinBackendId; status: "available" | "unavailable" }) => void;
  onTokenUsage?: (info: {
    agentId: string;
    cloneHandle?: string;
    backendId: BuiltinBackendId;
    usage: TokenUsageDelta;
    model?: string | null;
    byModel?: readonly TokenUsageModelDelta[];
    identity?: TokenUsageIdentity;
  }) => void;
  onContextUsage?: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    used: number;
    limit?: number | null;
  }) => void;
  activeAccountIdFor?: (
    backendId: BuiltinBackendId,
    options?: { hasCustomEndpoint?: boolean },
  ) => string | null;
  activeSessionScopeFor?: ActiveSessionScopeForFn;
  onWorkloadActivity?: (info: WorkloadActivityMeta & {
    ownerAgentId: string;
    kind: "main" | "clone";
    effectiveState: AgentActivityState;
    mainState: AgentActivityState;
    stateChanged: boolean;
    mainStateChanged: boolean;
    effectiveSuppressed?: boolean;
  }) => void;
  onProviderQuota?: (info: {
    agentId: string;
    cloneHandle?: string;
    backendId: BuiltinBackendId;
    quota: ProviderQuotaObservation;
    accountId?: string | null;
  }) => void;
  onRuntimeError?: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    code: string;
    message: string;
    accountId?: string | null;
    resetsAt?: string;
    hasCustomEndpoint?: boolean;
    isClone?: boolean;
    spawnStage?: string;
    errno?: string;
  }) => void;
  canRunBackgroundWake?: (agentId: string, source: "maintain_idle_memory") => boolean;
  onBotAuditEvent?: (
    agentId: string,
    event:
      | { kind: "tool_call"; payload: { name: string; target?: string } }
      | { kind: "text"; payload: { text: string; truncated: boolean; chars: number } }
      | { kind: "turn_interrupt"; payload: { status: "accepted" } }
      | { kind: "session_reset"; payload: { trigger: "idle_timeout" } }
      | {
          kind: "error";
          payload: {
            scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset";
            code: string;
            message: string;
            model: string | null;
          };
        },
    context: {
      sessionId: string | null;
      launchId: string | null;
      eventId?: string;
      occurredAt?: string;
    }
  ) => void;
  onAgentLocallyStopped?: (info: { agentId: string; reason: "stop" | "terminate_stalled" }) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  onRuntimeRawLine?: (agentId: string, line: string) => void;
  onFsmTransition?: (rec: ManagerTraceRecord) => void;
  timeline?: TimelineRecorder;
  wakePromptFooter?: string;
  stampWakePromptTime?: boolean;
  /**
   * Optional just-in-time hook invoked right before an unread-wake prompt
   * (`includeWakeFooter === true`) enters the runtime lane. When
   * `sessionSupportsBatchPreparation` is true (real `LogicalSession`), runs
   * inside `LogicalSession` at actual dequeue time so multi-batch queued wakes
   * and mixed `agent:event` (external IM / webhook) messages coalesce cleanly.
   */
  prepareUnreadDelivery?: (
    agentId: string,
    message: AgentMsg,
    context?: UnreadDeliveryContext,
  ) => Promise<PreparedUnreadDelivery>;
  onUnreadDropped?: (agentId: string, launchId?: string, retryable?: boolean) => void;
  onSessionBoundaryReset?: (
    agentId: string,
    options: { preservePending: boolean; dropLaunchId?: string; sessionForgotten?: boolean; modelSwitched?: boolean },
  ) => void;
  onAgentTeardown?: (agentId: string, reason: "stop" | "reset" | "nap" | "model_switch" | "runtime_config" | "idle_stop" | "stalled" | "force_exit" | "crash") => void | Promise<void>;
  onAgentIdleSettled?: (agentId: string) => void;
  /**
   * True when `sessionFactory` forwards `prepareDeliveryBatch` to
   * `LogicalSession` (`AgentDriverHost.prepareDeliveryBatch`).
   */
  sessionSupportsBatchPreparation?: boolean;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
  logger?: Logger;
}

type RequiredRuntimeOptKeys =
  | "driverFor"
  | "baseContextFor"
  | "staleThresholdMs"
  | "idleTimeoutMs"
  | "idleResetTimeoutMs"
  | "resetStuckThresholdMs"
  | "stoppingStuckThresholdMs"
  | "handshakeTimeoutMs"
  | "accountRolloverGraceMs"
  | "tickIntervalMs"
  | "stampWakePromptTime";

export type ResolvedManagerRuntimeOpts =
  Omit<ManagerRuntimeOpts, RequiredRuntimeOptKeys> &
  Required<Pick<ManagerRuntimeOpts, RequiredRuntimeOptKeys>>;

export interface TimelineRecorder {
  barrierGeneration(agentId: string): number;
  beginTurn(agentId: string, owner: TimelineTurnOwner): void;
  recordInboxPull?(agentId: string, owner: TimelineTurnOwner | null, messages: ReadonlyArray<Message>): void;
  recordAssistantMessage(agentId: string, owner: TimelineTurnOwner, text: string, truncated?: boolean): void;
  finalizeTurn(agentId: string, owner: TimelineTurnOwner): void;
  fenceSession(agentId: string): void;
  setSession(
    agentId: string,
    sessionId: string,
    sessionInstanceId?: string,
    accountId?: string | null,
    sessionScope?: string,
  ): boolean;
  resumeSessionId(agentId: string, provider: string | null): string | null;
  resolveResumeSession?(agentId: string, provider: string | null): ResumeSessionResolution;
  recordSessionStall?(agentId: string, sessionId: string): boolean;
  clearSessionStall?(agentId: string, sessionId: string): boolean;
  forgetSession(
    agentId: string,
    barrierType?: SystemEntryType,
    forgottenSessionId?: string,
    pendingIdleResetEvent?: { eventId: string; occurredAt: string },
  ): boolean;
}
