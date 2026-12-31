import type { AgentActivityState } from "@alook/shared";
import type { AgentMessage, BuiltinBackendId } from "@alook/agent-driver";
import type {
  AgentMsg,
  AgentState,
  ManagerEffect,
  ManagerEvent,
  ManagerState,
} from "./manager-policy.js";
import type {
  ActiveSpawnState,
  ActiveTurnSpan,
  DaemonAgentSession,
  EffectiveActivityEntry,
  ManagedEvent,
  ManagedSessionLifecycle,
  PendingDeliveryTrace,
  PreparedUnreadDelivery,
  ResolvedManagerRuntimeOpts,
  RuntimeConfigUpdateResult,
  TraceAbortCause,
  TraceTerminationCause,
  UnreadDeliveryContext,
  WorkloadActivityMeta,
  WorkloadSpec,
} from "./manager-trace-types.js";
import type { RuntimeConfig } from "../runtime-config.js";
import type { Logger } from "../logger.js";
import type { SystemEntryType } from "../timeline/types.js";

export interface FailedCommandOpts {
  agentId: string;
  owner: ActiveSpawnState;
  commandId: string;
  inputFailure: boolean;
  retryable?: boolean;
  code: string;
  detail: string;
  requirePending?: boolean;
  shouldAbortRoot?: (pending: PendingDeliveryTrace | undefined) => boolean;
  abortSpan?: (pending: PendingDeliveryTrace | undefined) => ActiveTurnSpan | null;
  stopSession?: () => void;
}

export interface ManagerRuntimeHost {
  state: ManagerState;
  readonly sessions: Map<string, DaemonAgentSession>;
  readonly runtimeConfigs: Map<string, RuntimeConfig>;
  readonly appliedRuntimeConfigs: Map<string, RuntimeConfig>;
  readonly pendingRuntimeConfigUpdates: Map<string, RuntimeConfig>;
  readonly pendingAccountRollover: Set<string>;
  readonly accountRolloverTimers: Map<string, { timer: ReturnType<typeof setTimeout>; deadlineAt: number }>;
  readonly runtimeConfigApplyRunning: Set<string>;
  readonly resumeSessions: Map<string, string>;
  readonly launchIds: Map<string, string>;
  readonly liveSessions: Map<string, string>;
  readonly liveBackendIds: Map<string, BuiltinBackendId>;
  readonly activeSpawnState: Map<string, ActiveSpawnState>;
  readonly sessionLifecycles: Map<DaemonAgentSession, ManagedSessionLifecycle>;
  readonly sessionFactories: Set<Promise<void>>;
  readonly pendingSpawns: Map<string, Set<Promise<void>>>;
  readonly deliveryPreparationTails: Map<string, Promise<void>>;
  readonly publishedAgentActivity: Map<string, AgentActivityState>;
  readonly workloads: Map<string, WorkloadSpec>;
  readonly effectiveActivities: Map<string, EffectiveActivityEntry>;
  readonly nonCleanEndMarker: Map<string, { cause: "runtime_error" | "killed_stalled"; detail?: string }>;
  readonly traceProcessNonce: string;
  readonly opts: ResolvedManagerRuntimeOpts;
  readonly now: () => number;
  readonly log: Logger;
  shuttingDown: boolean;
  nextSpawnOrdinal(): number;
  nextDaemonTurnOrdinal(): number;
  emitEffectiveActivity(
    ownerAgentId: string,
    source: "parent" | "clone",
    parentStateOverride?: AgentActivityState,
    workload?: WorkloadActivityMeta,
  ): boolean;

  dispatch(event: ManagerEvent, capturedOwner?: ActiveSpawnState): ManagerEffect[];
  applyEffect(effect: ManagerEffect): void;
  traceOwnerFor(agentId: string, captured?: ActiveSpawnState): ActiveSpawnState | undefined;
  openTurn(owner: ActiveSpawnState): ActiveTurnSpan;
  closeTurn(
    owner: ActiveSpawnState,
    expectedSpan: ActiveTurnSpan | null,
    close:
      | { event: "turn_end"; outcome: "clean" | "errored"; terminationCause?: TraceTerminationCause }
      | { event: "turn_abort"; abortCause: TraceAbortCause },
  ): boolean;
  abortCurrentTurn(agentId: string, cause: TraceAbortCause): void;
  emitFsmTransitionTrace(event: ManagerEvent, effects: ManagerEffect[], capturedOwner?: ActiveSpawnState): void;
  logSessionEnded(
    agentId: string,
    reason: "turn_end" | "stopped" | "terminate_stalled" | "exit",
    sessionId?: string,
  ): void;
  emitErrorAudit(
    agentId: string,
    scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset",
    code: string,
    rawMessage: string,
  ): void;
  withFooter(text: string, includeWakeFooter?: boolean): string;
  prepareDelivery(
    message: AgentMsg,
    agentId?: string,
  ): AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> };
  canSend(agentId: string): boolean;
  beginPendingDelivery(
    owner: ActiveSpawnState,
    commandId: string,
    message: AgentMsg,
    mode: "busy" | "idle",
    span: ActiveTurnSpan | null,
    requeueOnFailure?: boolean,
  ): boolean;
  markPendingDeliveryObserved(owner: ActiveSpawnState, commandId: string): void;
  acknowledgePendingDelivery(owner: ActiveSpawnState, commandId: string): void;
  settlePendingDelivery(
    owner: ActiveSpawnState,
    commandId: string,
    outcome?: "accepted" | "failed" | "rejected" | "skipped",
    allowIdlePublish?: boolean,
  ): PendingDeliveryTrace | undefined;
  clearCommandHooks(owner: ActiveSpawnState, commandId: string): void;
  notifyUnreadDropped(agentId: string, launchId?: string, retryable?: boolean): void;
  dropPendingUnreadForState(agentId: string, state: ActiveSpawnState): void;
  takeUnreadRejecter(agentId: string, owner: ActiveSpawnState, commandId: string): ((retryable: boolean) => void) | null;
  runUnreadPreparation(
    agentId: string,
    message: AgentMsg,
    context?: UnreadDeliveryContext,
  ): Promise<PreparedUnreadDelivery>;
  skipPendingDelivery(owner: ActiveSpawnState, commandId: string): void;
  registerPreparedUnreadHooks(
    owner: ActiveSpawnState,
    commandId: string,
    launchId: string | undefined,
    prepared: Extract<PreparedUnreadDelivery, { kind: "deliver" }>,
  ): void;
  handleFailedCommand(opts: FailedCommandOpts): void;
  submitSessionSend(
    agentId: string,
    owner: ActiveSpawnState,
    session: DaemonAgentSession,
    mode: "busy" | "idle",
    input: AgentMessage,
    hasExistingRoot: boolean,
    associatedSpan: ActiveTurnSpan | null,
    rethrowIdleSyncError: boolean,
  ): void;
  enqueueDeliveryStep(agentId: string, step: () => Promise<void>): void;
  notifyCommandAccepted(agentId: string, owner: ActiveSpawnState, commandId: string): void;
  canConvergeRuntimeConfigNow(agent: AgentState | undefined, owner?: ActiveSpawnState): boolean;
  convergeRuntimeConfig(agentId: string, restartOnFailure?: boolean): Promise<RuntimeConfigUpdateResult>;
  restartForRuntimeConfig(
    agentId: string,
    session: DaemonAgentSession,
    options?: { forgetSession?: boolean },
  ): Promise<void>;
  register(agentId: string, launch?: {
    runtimeConfig?: RuntimeConfig;
    sessionId?: string;
    launchId?: string;
    applyRuntimeConfig?: boolean;
  }): void;
  deliver(agentId: string, message: AgentMsg): boolean;
  forgetSessionSources(
    agentId: string,
    barrierType: SystemEntryType,
    forgottenSessionId?: string,
    pendingIdleResetEvent?: { eventId: string; occurredAt: string },
  ): boolean;
  enqueueRewake(agentId: string, message: AgentMsg): void;
  markResetting(agentId: string): void;
  resetSession(
    agentId: string,
    opts: { runtimeConfig: RuntimeConfig; launchId: string; rewakePrompt?: string; barrierType?: "reset_session" | "nap"; onResetPersisted?: () => void },
  ): Promise<void>;
  stop(
    agentId: string,
    opts?: {
      expectedSession?: DaemonAgentSession;
      skipTeardown?: boolean;
      terminationSemantics?: "owner_request" | "idle_stop" | "lifecycle_reset";
    },
  ): Promise<void>;
  stopManagedSession(lifecycle: ManagedSessionLifecycle): Promise<void>;
  doSpawn(agentId: string, messages: AgentMsg[], resumeSessionId: string | null): void;
  onAgentEvent(agentId: string, event: ManagedEvent, runtimeId: BuiltinBackendId, owner: ActiveSpawnState): void;
}
