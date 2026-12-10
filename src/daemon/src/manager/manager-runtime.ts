import {
  BOT_AUDIT_TEXT_MAX_BYTES,
  type AgentActivityState,
  type AgentModelReport,
} from "@alook/shared";
import { MEMORY_MAINTENANCE_PROMPT } from "./memory-maintenance-prompt.js";
import {
  reduceManager,
  createInitialManagerState,
  DEFAULT_IDLE_RESET_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_STOPPING_STUCK_THRESHOLD_MS,
  type ManagerState,
  type ManagerEvent,
  type ManagerEffect,
  type AgentMsg,
  type AgentState,
  type AgentStatus,
  type NativeActivityKind,
  type RuntimePhase,
  isActivelyWorking,
} from "./manager-policy.js";
import type {
  AgentEvent,
  AgentMessage,
  AgentSession,
  AgentSessionSnapshot,
  AgentSessionResult,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  DeliveryReceipt,
  RuntimeSettingsUpdateResult,
  ProviderQuotaObservation,
  TokenUsageDelta,
  TokenUsageIdentity,
  TokenUsageModelDelta,
} from "@alook/agent-driver";
import type { HostLaunchContext } from "./host-context.js";
import { runtimeModelName, type RuntimeConfig } from "../runtime-config.js";
import { scrubRuntimeErrorDiagnosticText } from "../runtime/error-diagnostics.js";
import { buildCliSystemPrompt } from "../drivers/system-prompt.js";
import { createLogger, type Logger } from "../logger.js";
import { nowLocalISO } from "../util/local-time.js";
import type { ResumeSessionResolution } from "../timeline/timeline.js";
import type { SystemEntryType } from "../timeline/types.js";
import { randomUUID } from "node:crypto";
import type { TimelineTurnOwner } from "../timeline/recorder.js";
import type { Message } from "../server/contract.js";
import { mergeTypingChannelScopes, type TypingChannelScope } from "./typing-scope-tracker.js";
const SESSION_STOP_GRACE_MS = 2_000;
export type { AgentActivityState } from "@alook/shared";
export type DaemonAgentSession = AgentSession<BuiltinBackendSpecs, BuiltinBackendId>;
export type RuntimeConfigUpdateResult = "applied" | "acknowledged" | "deferred" | "saved_for_start" | "stale" | "idempotent";
export type PreparedUnreadDelivery =
  | { kind: "skip"; onSkipped?: () => void }
  | {
      kind: "deliver";
      text: string;
      includeWakeFooter: boolean;
      inlinedMessages?: Message[];
      typingChannels?: readonly TypingChannelScope[];
      onAccepted?: () => void;
      onReturned?: (retryable: boolean) => void;
      onRejected?: (retryable: boolean) => void;
    };
type ManagedEvent = AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>;
type TraceTerminationCause = "runtime_error" | "killed_stalled" | "other";
type TraceSpawnFailureReason = "ENOENT" | "handshake_timeout" | "pre_handshake_exit" | "spawn_threw" | "other";
type TraceTerminationSemantics = "killed_stalled" | "idle_stop" | "force_exit" | "other";
type TraceAbortCause =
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
interface ActiveTurnSpan {
  traceTurnId: string;
  daemonTurnOrdinal: number;
  spawnOrdinal: number;
  turnOrdinal: number;
  launchIdSnapshot: string | null;
}
interface PendingDeliveryTrace {
  sessionInstanceId: string;
  span: ActiveTurnSpan | null;
  mode: "busy" | "idle";
  driverObserved: boolean;
}
interface ActiveSpawnState {
  agentId: string;
  session: DaemonAgentSession | null;
  sessionInstanceId: string | null;
  hasEstablished: boolean;
  hasReportedSpawnFailure: boolean;
  suppressExitLog: boolean;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  torndown: boolean;
  superseded: boolean;
  discardEvents: boolean;
  stalledSessionIdAtLaunch: string | null;
  spawnFailureReason: string | null;
  terminationSemantics: string | null;
  hadActiveTurnAtInterrupt: boolean;
  spawnOrdinal: number;
  launchIdSnapshot: string | null;
  initialUnreadLaunchId: string | null;
  nextTurnOrdinal: number;
  activeSpan: ActiveTurnSpan | null;
  timelineTurnOwner: TimelineTurnOwner | null;
  pendingDeliverySpans: Map<string, PendingDeliveryTrace>;
  inputDeliveries: Map<string, AgentMsg>;
  pendingUnreadMessages: Map<string, AgentMsg>;
  unreadHooks: Map<string, { launchId?: string; onReturned?: (retryable: boolean) => void; onRejected?: (retryable: boolean) => void }>;
  acceptedCallbacks: Map<string, { onAccepted?: () => void; inlinedMessages?: Message[]; typingChannels?: readonly TypingChannelScope[] }>;
  pendingTypingChannels: Map<string, readonly TypingChannelScope[]>;
  pendingTimelineInboxPulls: Map<string, Message[]>;
  retriedCommandIds: Set<string>;
}

function isTurnBoundarySteeringCancellation(code: string): boolean {
  return code === "turn_completed_before_command_acceptance"
    || code === "turn_closed_before_command_acceptance";
}
interface ManagedSessionLifecycle {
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

interface FsmTraceRecord extends TraceRecordBase, Partial<ActiveTurnSpan> {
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
type TurnSpanTraceRecord = TraceRecordBase &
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
function normalizeTerminationCause(value: unknown): TraceTerminationCause {
  return value === "runtime_error" || value === "killed_stalled" ? value : "other";
}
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
export type DeliveryBatchPreparer = (
  messages: readonly AgentMessage[],
  context?: { readonly delivery: "prompt" | "steer" },
) => Promise<readonly AgentMessage[]>;
export type SessionFactory = (args: {
  agentId: string;
  ctx: HostLaunchContext;
  runtimeConfig: RuntimeConfig;
  prepareDeliveryBatch?: DeliveryBatchPreparer;
}) => DaemonAgentSession | Promise<DaemonAgentSession>;
export interface ManagerRuntimeOpts {
  driverFor: (agentId: string, runtimeConfig?: RuntimeConfig) => { readonly id: BuiltinBackendId };
  baseContextFor: (agentId: string) => Omit<HostLaunchContext, "prompt" | "config" | "standingPrompt"> & {
    standingPrompt?: string;
    config?: HostLaunchContext["config"];
  };
  sessionFactory?: SessionFactory;
  credentialProxy?: HostLaunchContext["credentialProxy"];
  staleThresholdMs?: number;
  idleTimeoutMs?: number;
  idleResetTimeoutMs?: number;
  resetStuckThresholdMs?: number;
  stoppingStuckThresholdMs?: number;
  handshakeTimeoutMs?: number;
  tickIntervalMs?: number;
  now?: () => number;
  onAgentSession?: (info: { agentId: string; sessionId: string; launchId: string }) => void;
  onAgentActivity?: (info: { agentId: string; state: AgentActivityState }) => void;
  onTypingChannelsActivated?: (info: { agentId: string; channels: readonly TypingChannelScope[] }) => void;
  onTurnCompleted?: (info: { agentId: string; ok: boolean; sessionClosing?: boolean }) => void;
  onTokenUsageStatus?: (info: { agentId: string; backendId: BuiltinBackendId; status: "available" | "unavailable" }) => void;
  onTokenUsage?: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    usage: TokenUsageDelta;
    model?: string | null;
    byModel?: readonly TokenUsageModelDelta[];
    identity?: TokenUsageIdentity;
  }) => void;
  onProviderQuota?: (info: { agentId: string; backendId: BuiltinBackendId; quota: ProviderQuotaObservation }) => void;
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
    fallbackTypingChannels?: readonly TypingChannelScope[],
  ) => Promise<PreparedUnreadDelivery>;
  onUnreadDropped?: (agentId: string, launchId?: string, retryable?: boolean) => void;
  onSessionBoundaryReset?: (agentId: string, options: { preservePending: boolean; dropLaunchId?: string }) => void;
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
export interface TimelineRecorder {
  barrierGeneration(agentId: string): number;
  beginTurn(agentId: string, owner: TimelineTurnOwner): void;
  recordInboxPull?(agentId: string, owner: TimelineTurnOwner | null, messages: ReadonlyArray<Message>): void;
  recordAssistantMessage(agentId: string, owner: TimelineTurnOwner, text: string, truncated?: boolean): void;
  finalizeTurn(agentId: string, owner: TimelineTurnOwner): void;
  fenceSession(agentId: string): void;
  setSession(agentId: string, sessionId: string, sessionInstanceId?: string): boolean;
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
const AUDIT_ERROR_MESSAGE_MAX_LEN = 2000;
const MAX_TARGET_CODE_UNITS = 200;
export function canonicalToolName(rawName: string): string {
  const lower = rawName.toLowerCase();
  switch (lower) {
    case "bash":
    case "shell":
      return "bash";
    case "read":
      return "read";
    case "edit":
    case "multiedit":
    case "file_change":
      return "edit";
    case "write":
      return "write";
    case "grep":
      return "grep";
    case "glob":
      return "glob";
    case "find":
      return "find";
    case "ls":
      return "ls";
    case "notebookedit":
    case "notebook_edit":
      return "notebook_edit";
    case "websearch":
    case "web_search":
      return "web_search";
    case "webfetch":
    case "web_fetch":
      return "web_fetch";
    case "todowrite":
    case "todo_write":
      return "todo_write";
    default:
      return lower;
  }
}
type ToolClass = "shell" | "file_target" | "pattern" | "fallthrough";
function classify(canonicalName: string): ToolClass {
  switch (canonicalName) {
    case "bash":
      return "shell";
    case "read":
    case "edit":
    case "write":
    case "ls":
    case "notebook_edit":
      return "file_target";
    case "grep":
    case "glob":
    case "find":
      return "pattern";
    default:
      return "fallthrough";
  }
}
function coerceInputRecord(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}
export function pickCommandString(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.command === "string") return rec.command;
  if (Array.isArray(rec.command)) return rec.command.filter((v) => typeof v === "string").join(" ");
  return undefined;
}
function pickFileTarget(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.file_path === "string") return rec.file_path;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.notebook_path === "string") return rec.notebook_path;
  return undefined;
}
function pickPatternTarget(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.pattern === "string") return rec.pattern;
  if (typeof rec.query === "string") return rec.query;
  if (typeof rec.path === "string") return rec.path;
  return undefined;
}
function pickFallthroughTarget(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.url === "string") return rec.url;
  if (typeof rec.query === "string") return rec.query;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.name === "string") return rec.name;
  return undefined;
}
const ALOOK_CLI_ENV_VAR = "ALOOK_CLI";
const ALOOK_SHELL_INVOCATION_RE = new RegExp(
  `^(?:alook|\\$\\{?${ALOOK_CLI_ENV_VAR}\\}?)(\\s|$)`,
);
export function isAlookShellInvocation(command: string | undefined): boolean {
  if (!command) return false;
  return ALOOK_SHELL_INVOCATION_RE.test(command.trimStart());
}
export function truncateTargetToCodeUnits(s: string): string {
  if (s.length <= MAX_TARGET_CODE_UNITS) return s;
  let end = MAX_TARGET_CODE_UNITS - 1;
  const cu = s.charCodeAt(end - 1);
  if (cu >= 0xd800 && cu <= 0xdbff) end -= 1;
  return s.slice(0, end) + "…";
}
export function extractToolAudit(
  rawName: string,
  rawInput: unknown
): { name: string; target?: string; suppressed: boolean } {
  const name = canonicalToolName(rawName);
  const cls = classify(name);
  if (cls === "shell") {
    const raw = pickCommandString(rawInput);
    if (isAlookShellInvocation(raw)) {
      return { name, suppressed: true };
    }
    const firstLine = typeof raw === "string"
      ? raw.split("\n").map((s) => s.trim()).find((s) => s.length > 0)
      : undefined;
    if (!firstLine) return { name, suppressed: false };
    return { name, target: truncateTargetToCodeUnits(firstLine), suppressed: false };
  }
  let target: string | undefined;
  if (cls === "file_target") target = pickFileTarget(rawInput);
  else if (cls === "pattern") target = pickPatternTarget(rawInput);
  else target = pickFallthroughTarget(rawInput);
  if (typeof target !== "string" || target.length === 0) {
    return { name, suppressed: false };
  }
  return { name, target: truncateTargetToCodeUnits(target), suppressed: false };
}
export function truncateAuditText(
  text: string
): { text: string; truncated: boolean; chars: number } {
  const chars = [...text].length;
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= BOT_AUDIT_TEXT_MAX_BYTES) {
    return { text, truncated: false, chars };
  }
  let end = BOT_AUDIT_TEXT_MAX_BYTES;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  const truncatedText = buf.subarray(0, end).toString("utf8");
  return { text: truncatedText, truncated: true, chars };
}
export class AgentProcessManager {
  private state: ManagerState;
  private readonly sessions = new Map<string, DaemonAgentSession>();
  private readonly runtimeConfigs = new Map<string, RuntimeConfig>();
  private readonly appliedRuntimeConfigs = new Map<string, RuntimeConfig>();
  private readonly pendingRuntimeConfigUpdates = new Map<string, RuntimeConfig>();
  private readonly runtimeConfigApplyRunning = new Set<string>();
  private readonly resumeSessions = new Map<string, string>();
  private readonly launchIds = new Map<string, string>();
  private readonly liveSessions = new Map<string, string>();
  private readonly liveBackendIds = new Map<string, BuiltinBackendId>();
  private readonly activeSpawnState = new Map<string, ActiveSpawnState>();
  private readonly sessionLifecycles = new Map<DaemonAgentSession, ManagedSessionLifecycle>();
  private readonly sessionFactories = new Set<Promise<void>>();
  private readonly deliveryPreparationTails = new Map<string, Promise<void>>();
  private shuttingDown = false;
  private shutdownPromise?: Promise<void>;
  private readonly publishedAgentActivity = new Map<string, AgentActivityState>();
  private readonly traceProcessNonce = randomUUID();
  private nextSpawnOrdinal = 1;
  private nextDaemonTurnOrdinal = 1;
  private nextDeliveryOrdinal = 1;
  private readonly nonCleanEndMarker = new Map<
    string,
    { cause: "runtime_error" | "killed_stalled"; detail?: string }
  >();
  private readonly opts: Required<
    Omit<
      ManagerRuntimeOpts,
      | "sessionFactory"
      | "now"
      | "credentialProxy"
      | "onAgentSession"
      | "onAgentActivity"
      | "onTypingChannelsActivated"
      | "onTurnCompleted"
      | "onTokenUsageStatus"
      | "onTokenUsage"
      | "onProviderQuota"
      | "onBotAuditEvent"
      | "onAgentLocallyStopped"
      | "onRuntimeRawLine"
      | "onFsmTransition"
      | "timeline"
      | "wakePromptFooter"
      | "prepareUnreadDelivery"
      | "onUnreadDropped"
      | "onSessionBoundaryReset"
      | "onAgentIdleSettled"
      | "sessionSupportsBatchPreparation"
      | "onRuntimeSpawnFailed"
      | "onRuntimeSessionEstablished"
      | "logger"
    >
  > &
    Pick<
      ManagerRuntimeOpts,
      | "sessionFactory"
      | "now"
      | "credentialProxy"
      | "onAgentSession"
      | "onAgentActivity"
      | "onTypingChannelsActivated"
      | "onTurnCompleted"
      | "onTokenUsageStatus"
      | "onTokenUsage"
      | "onProviderQuota"
      | "onBotAuditEvent"
      | "onAgentLocallyStopped"
      | "onRuntimeRawLine"
      | "onFsmTransition"
      | "timeline"
      | "wakePromptFooter"
      | "prepareUnreadDelivery"
      | "onUnreadDropped"
      | "onSessionBoundaryReset"
      | "onAgentIdleSettled"
      | "sessionSupportsBatchPreparation"
      | "onRuntimeSpawnFailed"
      | "onRuntimeSessionEstablished"
      | "logger"
    >;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly log: Logger;
  constructor(opts: ManagerRuntimeOpts) {
    this.opts = {
      tickIntervalMs: 5_000,
      staleThresholdMs: 120_000,
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
      idleResetTimeoutMs: DEFAULT_IDLE_RESET_TIMEOUT_MS,
      resetStuckThresholdMs: 120_000,
      stoppingStuckThresholdMs: DEFAULT_STOPPING_STUCK_THRESHOLD_MS,
      handshakeTimeoutMs: 60_000,
      stampWakePromptTime: false,
      ...opts,
    };
    this.now = opts.now ?? (() => Date.now());
    this.log = opts.logger ?? createLogger({ header: "@alook/daemon:manager" });
    this.state = createInitialManagerState(
      this.opts.staleThresholdMs,
      this.opts.idleTimeoutMs,
      this.opts.resetStuckThresholdMs,
      this.opts.stoppingStuckThresholdMs,
      this.opts.idleResetTimeoutMs,
    );
  }
  register(agentId: string, launch?: {
    runtimeConfig?: RuntimeConfig;
    sessionId?: string;
    launchId?: string;
    applyRuntimeConfig?: boolean;
  }): void {
    if (this.shuttingDown) throw new Error("Agent manager is shutting down");
    const runtimeConfigAcceptance = launch?.runtimeConfig
      ? this.acceptRuntimeConfig(agentId, launch.runtimeConfig)
      : undefined;
    if (launch?.sessionId) this.resumeSessions.set(agentId, launch.sessionId);
    if (launch?.launchId) this.launchIds.set(agentId, launch.launchId);
    this.dispatch({ type: "register", agentId });
    const registered = this.state.agents[agentId];
    if (
      launch?.applyRuntimeConfig !== false
      && (runtimeConfigAcceptance === "accepted" || this.pendingRuntimeConfigUpdates.has(agentId))
      && this.sessions.has(agentId)
      && this.canConvergeRuntimeConfigNow(registered)
    ) {
      void this.convergeRuntimeConfig(agentId);
    }
  }

  private canConvergeRuntimeConfigNow(agent: AgentState | undefined): boolean {
    if (!agent || agent.status !== "running" || agent.resetting) return false;
    return !agent.turnActive
      && agent.sessionActivity?.status !== "running"
      && agent.execution.lease.state !== "active"
      && agent.execution.lease.state !== "suspect_active"
      && agent.pendingAdmissions.length === 0;
  }

  async updateRuntimeConfig(agentId: string, config: RuntimeConfig): Promise<RuntimeConfigUpdateResult> {
    if (this.shuttingDown) throw new Error("Agent manager is shutting down");
    const accepted = this.acceptRuntimeConfig(agentId, config);
    if (accepted === "stale" || accepted === "idempotent") return accepted;
    const session = this.sessions.get(agentId);
    if (!session) {
      if (this.activeSpawnState.has(agentId)) return "deferred";
      this.pendingRuntimeConfigUpdates.delete(agentId);
      return "saved_for_start";
    }
    const agent = this.state.agents[agentId];
    if (!this.canConvergeRuntimeConfigNow(agent)) return "deferred";
    return this.convergeRuntimeConfig(agentId);
  }

  private acceptRuntimeConfig(
    agentId: string,
    config: RuntimeConfig,
  ): "accepted" | "stale" | "idempotent" {
    const desired = this.runtimeConfigs.get(agentId);
    const revision = config.runtimeConfigRevision ?? 0;
    const desiredRevision = desired?.runtimeConfigRevision ?? 0;
    if (desired && revision < desiredRevision) return "stale";
    if (desired && revision === desiredRevision) {
      if (this.runtimeConfigTuple(desired) !== this.runtimeConfigTuple(config)) {
        throw new Error(`Conflicting runtime config for ${agentId} at revision ${revision}`);
      }
      this.runtimeConfigs.set(agentId, config);
      return "idempotent";
    }
    this.runtimeConfigs.set(agentId, config);
    this.pendingRuntimeConfigUpdates.set(agentId, config);
    return "accepted";
  }

  private runtimeConfigTuple(config: RuntimeConfig): string {
    return JSON.stringify({
      version: config.version,
      runtime: config.runtime,
      model: config.model,
      mode: config.mode,
      reasoningEffort: config.reasoningEffort ?? null,
      provider: config.provider ?? null,
      command: config.command ?? null,
      disallowedTools: config.disallowedTools ?? null,
      envVars: config.envVars ?? null,
    });
  }

  private runtimeLaunchTuple(config: RuntimeConfig): string {
    return JSON.stringify({
      version: config.version,
      runtime: config.runtime,
      model: config.model,
      mode: config.mode,
      provider: config.provider ?? null,
      command: config.command ?? null,
      disallowedTools: config.disallowedTools ?? null,
      envVars: config.envVars ?? null,
    });
  }

  private async convergeRuntimeConfig(
    agentId: string,
    restartOnFailure = true,
  ): Promise<RuntimeConfigUpdateResult> {
    if (this.runtimeConfigApplyRunning.has(agentId)) return "deferred";
    const session = this.sessions.get(agentId);
    if (!session) return "saved_for_start";
    this.runtimeConfigApplyRunning.add(agentId);
    try {
      while (!this.shuttingDown && this.sessions.get(agentId) === session) {
        const desired = this.pendingRuntimeConfigUpdates.get(agentId) ?? this.runtimeConfigs.get(agentId);
        if (!desired) return "idempotent";
        const desiredRevision = desired.runtimeConfigRevision ?? 0;
        const applied = this.appliedRuntimeConfigs.get(agentId);
        const appliedRevision = applied?.runtimeConfigRevision ?? -1;
        if (applied && desiredRevision <= appliedRevision) {
          this.pendingRuntimeConfigUpdates.delete(agentId);
          return desiredRevision === appliedRevision ? "idempotent" : "stale";
        }
        const canApplyNatively = applied
          && this.runtimeLaunchTuple(applied) === this.runtimeLaunchTuple(desired)
          && typeof session.updateSettings === "function";
        let result: RuntimeSettingsUpdateResult = { status: "unsupported" };
        if (canApplyNatively) {
          try {
            result = await session.updateSettings!({
              reasoningEffort: desired.reasoningEffort ?? null,
            });
          } catch (error) {
            this.log.warn("runtime config live apply threw; restarting at safe boundary", {
              agentId,
              revision: desiredRevision,
              error: String(error),
            });
            if (restartOnFailure) await this.restartForRuntimeConfig(agentId, session);
            return "saved_for_start";
          }
        }
        if (result.status !== "applied" && result.status !== "acknowledged") {
          this.log.warn("runtime config live apply unavailable; restarting at safe boundary", {
            agentId,
            revision: desiredRevision,
            status: result.status,
            code: result.error?.code,
          });
          if (restartOnFailure) await this.restartForRuntimeConfig(agentId, session);
          return "saved_for_start";
        }
        this.appliedRuntimeConfigs.set(agentId, desired);
        if ((this.pendingRuntimeConfigUpdates.get(agentId)?.runtimeConfigRevision ?? -1) === desiredRevision) {
          this.pendingRuntimeConfigUpdates.delete(agentId);
        }
        const latestRevision = this.runtimeConfigs.get(agentId)?.runtimeConfigRevision ?? 0;
        if (latestRevision <= desiredRevision) {
          this.dispatch({ type: "runtime_config_applied", agentId });
          return result.status;
        }
      }
      return "saved_for_start";
    } finally {
      this.runtimeConfigApplyRunning.delete(agentId);
    }
  }

  private async restartForRuntimeConfig(agentId: string, session: DaemonAgentSession): Promise<void> {
    if (this.sessions.get(agentId) !== session) return;
    this.opts.onSessionBoundaryReset?.(agentId, { preservePending: true });
    this.opts.timeline?.fenceSession(agentId);
    this.markResetting(agentId);
    await this.stop(agentId);
  }
  deliver(agentId: string, message: AgentMsg): boolean {
    if (this.shuttingDown) return false;
    const normalized = message.id
      ? message
      : {
          ...message,
          id: message.seq !== undefined
            ? `${agentId}:source:${message.seq}`
            : `${agentId}:synthetic:${this.nextDeliveryOrdinal++}`,
        };
    if (this.sessions.has(agentId) && this.pendingRuntimeConfigUpdates.has(agentId)) {
      this.dispatch({
        type: "runtime_config_queued",
        agentId,
        message: normalized,
      });
      if (this.canConvergeRuntimeConfigNow(this.state.agents[agentId])) {
        void this.convergeRuntimeConfig(agentId);
      }
      return this.state.agents[agentId] !== undefined;
    }
    const effects = this.dispatch({ type: "wake", agentId, message: normalized, nowMs: this.now() });
    return effects.length > 0;
  }
  forgetSession(
    agentId: string,
    barrierType: "reset_session" | "nap" = "reset_session",
    forgottenSessionId?: string,
    pendingIdleResetEvent?: { eventId: string; occurredAt: string },
  ): boolean {
    if (!this.forgetSessionSources(
      agentId,
      barrierType,
      forgottenSessionId,
      pendingIdleResetEvent,
    )) return false;
    this.dispatch({ type: "reset_session", agentId });
    return true;
  }
  private forgetSessionSources(
    agentId: string,
    barrierType: SystemEntryType,
    forgottenSessionId?: string,
    pendingIdleResetEvent?: { eventId: string; occurredAt: string },
  ): boolean {
    const persisted = pendingIdleResetEvent
      ? this.opts.timeline?.forgetSession(
        agentId,
        barrierType,
        forgottenSessionId,
        pendingIdleResetEvent,
      )
      : this.opts.timeline?.forgetSession(agentId, barrierType, forgottenSessionId);
    if (persisted === false) return false;
    this.resumeSessions.delete(agentId);
    this.liveSessions.delete(agentId);
    return true;
  }
  enqueueRewake(agentId: string, message: AgentMsg): void {
    this.dispatch({ type: "rewake_after_reset", agentId, message });
  }
  markResetting(agentId: string): void {
    this.dispatch({ type: "begin_reset", agentId, nowMs: this.now() });
    const live = this.activeSpawnState.get(agentId);
    if (live) live.superseded = true;
  }
  prepareLocalReset(agentId: string, launchId: string, onResetPersisted?: () => void): () => Promise<void> {
    const owner = this.activeSpawnState.get(agentId);
    if (!owner || !this.runtimeConfigs.has(agentId) || owner.launchIdSnapshot !== launchId || owner.superseded || this.shuttingDown) {
      throw new Error("commit: the calling session is no longer current");
    }
    return async () => {
      if (this.activeSpawnState.get(agentId) !== owner || owner.launchIdSnapshot !== launchId || owner.superseded || this.shuttingDown) {
        throw new Error("commit: the calling session was replaced; reset skipped");
      }
      const runtimeConfig = this.runtimeConfigs.get(agentId);
      if (!runtimeConfig) throw new Error("commit: runtime is no longer available");
      await this.resetSession(agentId, { runtimeConfig, launchId: randomUUID(), ...(onResetPersisted ? { onResetPersisted } : {}) });
    };
  }
  async resetSession(
    agentId: string,
    opts: {
      runtimeConfig: RuntimeConfig;
      launchId: string;
      rewakePrompt?: string;
      barrierType?: "reset_session" | "nap";
      onResetPersisted?: () => void;
    },
  ): Promise<void> {
    await this.restartAgent(agentId, {
      runtimeConfig: opts.runtimeConfig,
      launchId: opts.launchId,
      rewakePrompt: opts.rewakePrompt,
      forgetSession: true,
      onResetPersisted: opts.onResetPersisted,
      barrierType: opts.barrierType ?? "reset_session",
      abortCause: opts.barrierType === "nap" ? "nap" : "reset",
      opName: "reset",
    });
  }
  private async restartAgent(
    agentId: string,
    opts: {
      runtimeConfig: RuntimeConfig;
      launchId: string;
      rewakePrompt?: string;
      forgetSession: boolean;
      onResetPersisted?: () => void;
      barrierType?: "reset_session" | "nap";
      abortCause: "reset" | "nap" | "model_switch";
      opName: string;
    },
  ): Promise<void> {
    if (this.shuttingDown) throw new Error("Agent manager is shutting down");
    if (opts.forgetSession && !this.forgetSession(agentId, opts.barrierType ?? "reset_session")) {
      this.log.error("resume control transition failed; reset aborted", { agentId, barrierType: opts.barrierType });
      this.emitErrorAudit(agentId, "reset", "resume_control_update_failed", "Reset aborted because resume control could not be persisted");
      throw new Error("Reset aborted because resume control could not be persisted");
    }
    if (opts.forgetSession) opts.onResetPersisted?.();
    this.opts.onSessionBoundaryReset?.(agentId, {
      preservePending: !opts.forgetSession || opts.rewakePrompt === undefined,
    });
    this.register(agentId, {
      runtimeConfig: opts.runtimeConfig,
      launchId: opts.launchId,
      applyRuntimeConfig: false,
    });
    if (!opts.forgetSession) this.opts.timeline?.fenceSession(agentId);
    this.abortCurrentTurn(agentId, opts.abortCause);
    this.markResetting(agentId);
    const previousOwner = this.activeSpawnState.get(agentId);
    if (opts.forgetSession && previousOwner) previousOwner.discardEvents = true;
    const status = this.state.agents[agentId]?.status;
    if (status === "idle") {
      if (opts.rewakePrompt === undefined) {
        this.dispatch({ type: "exit", agentId });
        return;
      }
      try {
        this.deliver(agentId, {
          id: `${opts.launchId}:${opts.abortCause}:rewake`,
          text: opts.rewakePrompt,
        });
      } catch (err) {
        this.log.error(`agent ${opts.opName} idle-branch spawn threw synchronously`, {
          agentId,
          err: err instanceof Error ? err.message : String(err),
        });
        this.dispatch({ type: "exit", agentId });
        throw err;
      }
      return;
    }
    if (opts.rewakePrompt !== undefined) {
      this.enqueueRewake(agentId, {
        id: `${opts.launchId}:${opts.abortCause}:rewake`,
        text: opts.rewakePrompt,
      });
    }
    const previousSession = previousOwner?.session ?? this.sessions.get(agentId);
    const previousLifecycle = previousSession ? this.sessionLifecycles.get(previousSession) : undefined;
    await this.stop(agentId);
    if (opts.rewakePrompt === undefined && previousSession) {
      await (previousLifecycle?.done ?? previousSession.closed).catch(() => {});
    }
  }
  async switchModel(
    agentId: string,
    opts: { runtimeConfig: RuntimeConfig; launchId: string; rewakePrompt: string },
  ): Promise<void> {
    await this.restartAgent(agentId, {
      runtimeConfig: opts.runtimeConfig,
      launchId: opts.launchId,
      rewakePrompt: opts.rewakePrompt,
      forgetSession: false,
      abortCause: "model_switch",
      opName: "model switch",
    });
  }
  start(): void {
    if (this.shuttingDown) return;
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.dispatch({ type: "tick", nowMs: this.now() }), this.opts.tickIntervalMs);
    this.tickTimer.unref?.();
  }
  beginShutdown(): void {
    // Fence router continuations before WS/proxy cleanup starts awaiting I/O.
    this.shuttingDown = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }
  async stop(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    const owner = this.activeSpawnState.get(agentId);
    if (!session) {
      if (owner && !owner.session && !owner.torndown) {
        owner.superseded = true;
        owner.torndown = true;
        owner.terminationSemantics = "owner_request";
        const strippedInboxUnread = (this.state.agents[agentId]?.inbox ?? [])
          .filter((m) => m.includeWakeFooter && m.unreadLaunchId)
          .map((m) => m.unreadLaunchId!);
        this.activeSpawnState.delete(agentId);
        try {
          this.dispatch({ type: "exit", agentId, terminationSemantics: "owner_request", stripInboxUnread: true }, owner);
        } finally {
          for (const launchId of strippedInboxUnread) this.notifyUnreadDropped(agentId, launchId, true);
        }
      }
      return;
    }
    if (owner) owner.terminationSemantics = "owner_request";
    this.abortCurrentTurn(agentId, "requested_stop");
    await session.stop({ reason: "owner_request", forceAfterMs: SESSION_STOP_GRACE_MS });
    if (this.sessions.get(agentId) === session) this.sessions.delete(agentId);
  }
  async interrupt(agentId: string): Promise<void> {
    const session = this.sessions.get(agentId);
    if (!session) return;
    const result = await session.interrupt({ requestId: randomUUID(), reason: "owner_request" });
    if (result.status !== "accepted") return;
    this.log.info("agent turn interrupt accepted", {
      agentId,
      sessionInstanceId: session.sessionInstanceId,
      turnId: result.turnId,
    });
    try {
      this.opts.onBotAuditEvent?.(
        agentId,
        { kind: "turn_interrupt", payload: { status: "accepted" } },
        this.auditContext(agentId),
      );
    } catch (err) {
      this.log.debug("audit emit failed (turn interrupt)", { agentId, err: String(err) });
    }
  }
  stopAll(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.beginShutdown();
    this.shutdownPromise = Promise.resolve().then(async () => {
      const failures: unknown[] = [];
      for (const agentId of this.activeSpawnState.keys()) {
        try { this.abortCurrentTurn(agentId, "shutdown"); } catch (error) { failures.push(error); }
      }
      for (const lifecycle of this.sessionLifecycles.values()) void this.stopManagedSession(lifecycle);
      // The synchronous business fence makes this factory set stable. Late
      // results attach a consumer and stop, without ever starting a prompt.
      const factories = await Promise.allSettled([...this.sessionFactories]);
      const lifecycles = [...this.sessionLifecycles.values()];
      const completed = await Promise.allSettled(lifecycles.flatMap((lifecycle) => [
        this.stopManagedSession(lifecycle),
        lifecycle.done,
      ]));
      this.sessions.clear();
      this.sessionLifecycles.clear();
      failures.push(...[...factories, ...completed]
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason));
      if (failures.length) throw new AggregateError(failures, "Agent shutdown did not complete cleanly");
    });
    return this.shutdownPromise;
  }
  private stopManagedSession(lifecycle: ManagedSessionLifecycle): Promise<void> {
    if (!lifecycle.stopping) {
      lifecycle.stopping = Promise.resolve().then(async () => {
        const receipt = await lifecycle.session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
        if (receipt.status === "failed") throw new Error("Agent session stop failed", { cause: receipt.error });
      });
      void lifecycle.stopping.catch(() => {});
    }
    return lifecycle.stopping;
  }
  snapshot(): ManagerState {
    return this.state;
  }

  interruptedTurns(): Array<{ agentId: string; sessionId: string | null }> {
    return Object.values(this.state.agents).filter(agent => {
      const owner = this.activeSpawnState.get(agent.agentId);
      return agent.turnActive && !agent.recoveryAttempted && !agent.resetting && !owner?.discardEvents
        && !["owner_request", "idle_stop", "force_exit"].includes(owner?.terminationSemantics ?? "");
    }).map(({ agentId, sessionId }) => ({ agentId, sessionId }));
  }

  runningAgentCount(): number {
    return this.sessions.size;
  }
  auditContext(agentId: string): { sessionId: string | null; launchId: string | null } {
    return {
      sessionId: this.liveSessions.get(agentId) ?? null,
      launchId: this.launchIds.get(agentId) ?? null,
    };
  }
  timelineTurnOwner(agentId: string): TimelineTurnOwner | null {
    const owner = this.traceOwnerFor(agentId);
    return owner?.timelineTurnOwner ? { ...owner.timelineTurnOwner } : null;
  }
  liveSessionReports(): Array<{ agentId: string; sessionId: string; launchId: string }> {
    return [...this.liveSessions.entries()].map(([agentId, sessionId]) => ({
      agentId,
      sessionId,
      launchId: this.launchIds.get(agentId) ?? "",
    }));
  }
  liveAgentActivities(): Array<{ agentId: string; state: AgentActivityState }> {
    return Object.entries(this.deriveActivitySnapshot(this.state)).map(([agentId, state]) => ({
      agentId,
      state,
    }));
  }
  agentActivity(agentId: string): AgentActivityState | null {
    const agent = this.state.agents[agentId];
    return agent ? this.deriveActivity(agent) : null;
  }
  agentBackendId(agentId: string): BuiltinBackendId | null {
    return this.liveBackendIds.get(agentId) ?? null;
  }
  agentCurrentModel(agentId: string): string | null {
    return this.modelReportFor(agentId)?.model
      ?? runtimeModelName(this.appliedRuntimeConfigs.get(agentId))
      ?? runtimeModelName(this.runtimeConfigs.get(agentId))
      ?? null;
  }
  modelReportFor(agentId: string): AgentModelReport | undefined {
    const owner = this.activeSpawnState.get(agentId);
    if (!owner || owner.superseded || owner.torndown || owner.discardEvents) return undefined;
    const snapshot = owner.session?.snapshot();
    const observed = snapshot?.observedModel;
    const backendId = this.agentBackendId(agentId);
    if (!observed || observed.source === "aggregate" || !backendId || snapshot?.sessionInstanceId !== owner.sessionInstanceId) return undefined;
    const observedAt = new Date(observed.observedAt);
    if (!Number.isFinite(observedAt.getTime())) return undefined;
    return {
      agentId, backendId, runtimeConfigRevision: this.appliedRuntimeConfigs.get(agentId)?.runtimeConfigRevision ?? 0, sessionInstanceId: snapshot.sessionInstanceId,
      ...(snapshot.backendSessionId ? { sessionId: snapshot.backendSessionId } : {}),
      ...(this.launchIds.get(agentId) ? { launchId: this.launchIds.get(agentId)! } : {}),
      model: observed.model, source: observed.source,
      ...(observed.provider ? { provider: observed.provider } : {}),
      ...(observed.responseId ? { responseId: observed.responseId } : {}),
      observedAt: observedAt.toISOString(),
    };
  }
  statusProjection(nowMs: number): Array<{
    agentId: string;
    status: AgentStatus;
    derivedActivity: AgentActivityState;
    turnActive: boolean;
    inbox: number;
    sinceProgressMs: number;
    stoppingSince: number | null;
  }> {
    return Object.values(this.state.agents).map((a) => ({
      agentId: a.agentId,
      status: a.status,
      derivedActivity: this.deriveActivity(a),
      turnActive: a.turnActive,
      inbox: a.inbox.length,
      sinceProgressMs: nowMs - a.lastProgressAt,
      stoppingSince: a.stoppingSince,
    }));
  }
  private emitTrace(rec: ManagerTraceRecord): void {
    if (!this.opts.onFsmTransition) return;
    try {
      this.opts.onFsmTransition(rec);
    } catch {
    }
  }
  private traceOwnerFor(agentId: string, captured?: ActiveSpawnState): ActiveSpawnState | undefined {
    if (captured) return captured.agentId === agentId ? captured : undefined;
    const owner = this.activeSpawnState.get(agentId);
    return owner && this.sessions.get(agentId) === owner.session ? owner : undefined;
  }
  private openTurn(owner: ActiveSpawnState): ActiveTurnSpan {
    if (owner.activeSpan) return owner.activeSpan;
    const daemonTurnOrdinal = this.nextDaemonTurnOrdinal++;
    const span: ActiveTurnSpan = {
      traceTurnId: `${owner.launchIdSnapshot ?? this.traceProcessNonce}:${daemonTurnOrdinal}`,
      daemonTurnOrdinal,
      spawnOrdinal: owner.spawnOrdinal,
      turnOrdinal: owner.nextTurnOrdinal++,
      launchIdSnapshot: owner.launchIdSnapshot,
    };
    owner.activeSpan = span;
    const nowMs = this.now();
    this.emitTrace({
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
  private closeTurn(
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
    if (timelineTurnOwner) this.opts.timeline?.finalizeTurn(owner.agentId, timelineTurnOwner);
    const nowMs = this.now();
    const base = {
      recordKind: "turn_span" as const,
      agentId: owner.agentId,
      ...expectedSpan,
      effects: [],
      nowMs,
      timeIso: new Date(nowMs).toISOString(),
    };
    if (close.event === "turn_end") {
      this.emitTrace({
        ...base,
        event: "turn_end",
        outcome: close.outcome,
        ...(close.terminationCause ? { terminationCause: close.terminationCause } : {}),
      });
    } else {
      this.emitTrace({
        ...base,
        event: "turn_abort",
        abortCause: normalizeAbortCause(close.abortCause),
      });
    }
    return true;
  }
  private abortCurrentTurn(agentId: string, cause: TraceAbortCause): void {
    const owner = this.traceOwnerFor(agentId);
    if (owner) this.closeTurn(owner, owner.activeSpan, { event: "turn_abort", abortCause: cause });
  }
  private dispatch(event: ManagerEvent, capturedOwner?: ActiveSpawnState): ManagerEffect[] {
    const before = this.deriveActivitySnapshot(this.state);
    const previousState = this.state;
    const { state, effects } = reduceManager(this.state, event);
    this.state = state;
    const eventAgentId = (event as { agentId?: string }).agentId;
    const closingOwner =
      event.type === "turn_completed" && eventAgentId && state !== previousState
        ? this.traceOwnerFor(eventAgentId, capturedOwner)
        : undefined;
    const closingSpan = closingOwner?.activeSpan ?? null;
    if (this.opts.onFsmTransition) {
      const emit = (agentId: string): void => {
        const a = this.state.agents[agentId];
        if (!a) return;
        const nowMs = this.now();
        const diagnostics = this.traceDiagnostics(agentId, capturedOwner);
        const activeSpan = this.traceOwnerFor(agentId, capturedOwner)?.activeSpan ?? null;
        const myEffects = effects.filter((e) => (e as { agentId?: string }).agentId === agentId).map((e) => e.type);
        this.emitTrace({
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
        for (const id of Object.keys(this.state.agents)) emit(id);
      }
    }
    if (closingOwner && closingSpan) {
      const errored = (event as { endReason?: unknown }).endReason === "errored";
      this.closeTurn(
        closingOwner,
        closingSpan,
        errored
          ? {
              event: "turn_end",
              outcome: "errored",
              terminationCause: normalizeTerminationCause(
                (event as { terminationCause?: unknown }).terminationCause,
              ),
            }
          : { event: "turn_end", outcome: "clean" },
      );
    }
    const sessionStoppingOrClosed = event.type === "turn_completed"
      && (
        capturedOwner?.session?.snapshot().state === "stopping"
        || capturedOwner?.session?.snapshot().state === "closed"
        || state.agents[event.agentId]?.resetting === true
      );
    if (
      (this.opts.onAgentActivity || this.opts.onAgentIdleSettled)
      && !sessionStoppingOrClosed
      && event.type !== "session_closed"
      && event.type !== "admission_started"
      && !(event.type === "admission_settled" && event.outcome === "accepted")
    ) {
      const after = this.deriveActivitySnapshot(state);
      for (const [agentId, activity] of Object.entries(after)) {
        if (!(agentId in before)) {
          this.publishedAgentActivity.set(agentId, activity);
          continue;
        }
        const previouslyPublished = this.publishedAgentActivity.get(agentId) ?? before[agentId];
        const postStartupTerminal = activity === "idle"
          && state.agents[agentId]?.execution.lease.state === "none"
          && state.agents[agentId]?.execution.lease.lastTerminal !== null;
        const publishable = event.type !== "spawned" || activity === "running" || postStartupTerminal;
        if (publishable && previouslyPublished !== activity) {
          this.opts.onAgentActivity?.({ agentId, state: activity });
          this.publishedAgentActivity.set(agentId, activity);
        } else if (event.type === "exit" && agentId === event.agentId && activity === "idle") {
          this.opts.onAgentIdleSettled?.(agentId);
        }
      }
    }
    const completed = new Set<ManagerEffect>();
    const deferSends = (agentId?: string): void => {
      const remaining = effects.filter((candidate): candidate is Extract<ManagerEffect, { type: "send" }> =>
        candidate.type === "send" && !completed.has(candidate) && (agentId === undefined || candidate.agentId === agentId));
      for (const id of new Set(remaining.map((candidate) => candidate.agentId))) {
        const batch = remaining.filter((candidate) => candidate.agentId === id);
        batch.forEach((candidate) => completed.add(candidate));
        this.dispatch({
          type: "queue_delivery",
          agentId: id,
          messages: batch.map((candidate) => candidate.message),
        });
      }
    };
    try {
      for (const effect of effects) {
        if (completed.has(effect)) continue;
        if (effect.type === "send" && !this.canSend(effect.agentId)) {
          deferSends(effect.agentId);
          continue;
        }
        this.applyEffect(effect);
        completed.add(effect);
      }
    } catch (error) {
      deferSends();
      throw error;
    }
    return effects;
  }
  private deriveActivitySnapshot(state: ManagerState): Record<string, AgentActivityState> {
    const snapshot: Record<string, AgentActivityState> = {};
    for (const [agentId, agent] of Object.entries(state.agents)) snapshot[agentId] = this.deriveActivity(agent);
    return snapshot;
  }
  private deriveActivity(agent: AgentState): AgentActivityState {
    if (agent.status === "running") return isActivelyWorking(agent) ? "running" : "idle";
    return agent.status;
  }
  private traceDiagnostics(agentId: string, capturedOwner?: ActiveSpawnState): Pick<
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
    const owner = this.traceOwnerFor(agentId, capturedOwner);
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
  private withFooter(text: string, includeWakeFooter = false): string {
    return includeWakeFooter && this.opts.wakePromptFooter
      ? `${text}\n\n${this.opts.wakePromptFooter}`
      : text;
  }
  private stampNow(text: string): string {
    return this.opts.stampWakePromptTime ? `[${nowLocalISO()}] ${text}` : text;
  }
  private prepareDelivery(message: AgentMsg): AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> } {
    return {
      ...message,
      preparedInput: message.preparedInput ?? {
        id: message.id!,
        kind: "user",
        text: this.stampNow(this.withFooter(message.text, message.includeWakeFooter)),
        sequence: message.seq,
      },
    };
  }
  private canSend(agentId: string): boolean {
    const session = this.sessions.get(agentId);
    const owner = this.activeSpawnState.get(agentId);
    const agent = this.state.agents[agentId];
    if (!session || !owner || owner.session !== session || owner.torndown || owner.superseded
      || agent?.status !== "running" || agent.resetting
      || agent.execution.sessionInstanceId !== session.sessionInstanceId) return false;
    const driverState = session.snapshot().state;
    return driverState !== "stopping" && driverState !== "closed";
  }
  private beginPendingDelivery(
    owner: ActiveSpawnState,
    commandId: string,
    message: AgentMsg,
    mode: "busy" | "idle",
    span: ActiveTurnSpan | null,
    requeueOnFailure = true,
  ): boolean {
    const sessionInstanceId = owner.sessionInstanceId;
    if (!sessionInstanceId || owner.pendingDeliverySpans.has(commandId)) return false;
    owner.inputDeliveries.set(commandId, message);
    if (message.typingChannels && message.typingChannels.length > 0) {
      owner.pendingTypingChannels.set(commandId, message.typingChannels);
    }
    owner.pendingDeliverySpans.set(commandId, {
      sessionInstanceId,
      span,
      mode,
      driverObserved: false,
    });
    this.dispatch({
      type: "admission_started",
      agentId: owner.agentId,
      sessionInstanceId,
      commandId,
      exactAgentMsg: message,
      mode,
      requeueOnFailure,
      nowMs: this.now(),
    }, owner);
    return true;
  }
  private markPendingDeliveryObserved(owner: ActiveSpawnState, commandId: string): void {
    const pending = owner.pendingDeliverySpans.get(commandId);
    if (pending) pending.driverObserved = true;
  }
  private acknowledgePendingDelivery(owner: ActiveSpawnState, commandId: string): void {
    const pending = owner.pendingDeliverySpans.get(commandId);
    if (!pending) return;
    this.dispatch({
      type: "admission_acknowledged",
      agentId: owner.agentId,
      sessionInstanceId: pending.sessionInstanceId,
      commandId,
    }, owner);
  }
  private settlePendingDelivery(
    owner: ActiveSpawnState,
    commandId: string,
    outcome: "accepted" | "failed" | "rejected" | "skipped" = "failed",
  ): PendingDeliveryTrace | undefined {
    const pending = owner.pendingDeliverySpans.get(commandId);
    if (!pending) return undefined;
    owner.pendingDeliverySpans.delete(commandId);
    this.dispatch({
      type: "admission_settled",
      agentId: owner.agentId,
      sessionInstanceId: pending.sessionInstanceId,
      commandId,
      outcome,
      ...(outcome === "skipped" || outcome === "rejected" ? { nowMs: this.now() } : {}),
    }, owner);
    if (
      (outcome === "skipped" || outcome === "rejected" || outcome === "failed")
      && this.pendingRuntimeConfigUpdates.has(owner.agentId)
    ) {
      queueMicrotask(() => {
        if (
          this.shuttingDown
          || owner.torndown
          || owner.superseded
          || owner.terminationSemantics === "owner_request"
          || !this.pendingRuntimeConfigUpdates.has(owner.agentId)
          || this.sessions.get(owner.agentId) !== owner.session
          || !this.canConvergeRuntimeConfigNow(this.state.agents[owner.agentId])
        ) {
          return;
        }
        void this.convergeRuntimeConfig(owner.agentId);
      });
    }
    return pending;
  }
  private clearCommandHooks(owner: ActiveSpawnState, commandId: string): void {
    owner.pendingUnreadMessages.delete(commandId);
    owner.unreadHooks.delete(commandId);
    owner.pendingTypingChannels.delete(commandId);
    owner.acceptedCallbacks.delete(commandId);
    owner.pendingTimelineInboxPulls.delete(commandId);
  }
  private notifyUnreadDropped(agentId: string, launchId?: string, retryable = false): void {
    try { this.opts.onUnreadDropped?.(agentId, launchId, retryable); } catch {}
  }
  private dropPendingUnreadForState(agentId: string, state: ActiveSpawnState): void {
    const seen = new Set<string>();
    for (const commandId of state.pendingDeliverySpans.keys()) {
      const launchId = state.unreadHooks.get(commandId)?.launchId
        ?? state.pendingUnreadMessages.get(commandId)?.unreadLaunchId;
      if (!launchId || seen.has(launchId)) continue;
      seen.add(launchId);
      this.notifyUnreadDropped(agentId, launchId);
    }
  }
  private takeUnreadRejecter(agentId: string, owner: ActiveSpawnState, commandId: string): ((retryable: boolean) => void) | null {
    const unreadHook = owner.unreadHooks.get(commandId);
    const pendingUnread = owner.pendingUnreadMessages.get(commandId);
    this.clearCommandHooks(owner, commandId);
    if (unreadHook?.onRejected) return (retryable) => { try { unreadHook.onRejected!(retryable); } catch {} };
    if (unreadHook || pendingUnread) {
      const launchId = unreadHook?.launchId ?? pendingUnread?.unreadLaunchId;
      return (retryable) => this.notifyUnreadDropped(agentId, launchId, retryable);
    }
    return null;
  }
  private async runUnreadPreparation(
    agentId: string,
    message: AgentMsg,
    fallbackTypingChannels?: readonly TypingChannelScope[],
  ): Promise<PreparedUnreadDelivery> {
    try {
      return await this.opts.prepareUnreadDelivery!(agentId, message, fallbackTypingChannels);
    } catch {
      return { kind: "deliver", text: message.text, includeWakeFooter: true };
    }
  }
  private skipPendingDelivery(owner: ActiveSpawnState, commandId: string): void {
    this.clearCommandHooks(owner, commandId);
    if (owner.pendingDeliverySpans.has(commandId)) {
      this.settlePendingDelivery(owner, commandId, "skipped");
      owner.inputDeliveries.delete(commandId);
    }
  }
  private registerPreparedUnreadHooks(
    owner: ActiveSpawnState,
    commandId: string,
    launchId: string | undefined,
    prepared: Extract<PreparedUnreadDelivery, { kind: "deliver" }>,
    fallbackTypingChannels?: readonly TypingChannelScope[],
  ): void {
    owner.unreadHooks.set(commandId, {
      launchId,
      onReturned: prepared.onReturned,
      onRejected: prepared.onRejected,
    });
    const resolvedTypingChannels = prepared.typingChannels ?? fallbackTypingChannels;
    owner.pendingTypingChannels.delete(commandId);
    if (prepared.onAccepted || prepared.inlinedMessages?.length || resolvedTypingChannels?.length) {
      owner.acceptedCallbacks.set(commandId, {
        onAccepted: prepared.onAccepted,
        inlinedMessages: prepared.inlinedMessages,
        ...(resolvedTypingChannels?.length ? { typingChannels: resolvedTypingChannels } : {}),
      });
    } else {
      owner.acceptedCallbacks.delete(commandId);
    }
  }
  private handleFailedCommand(opts: {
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
  }): void {
    const { agentId, owner, commandId, inputFailure, code, detail } = opts;
    if (opts.requirePending && !owner.pendingDeliverySpans.has(commandId)) return;
    const rejectUnread = this.takeUnreadRejecter(agentId, owner, commandId);
    const turnBoundarySteeringCancelled = inputFailure && isTurnBoundarySteeringCancellation(code);
    const isCloseCode = code === "session_stopping" || code === "session_stopped" || code === "session_closed" || code === "closed";
    const ownerOrCleanClose = this.shuttingDown
      || owner.superseded
      || owner.terminationSemantics === "owner_request"
      || owner.terminationSemantics === "idle_stop";
    const nonOwnerAbortClose = isCloseCode && !ownerOrCleanClose;
    const cleanStopCancel = isCloseCode && ownerOrCleanClose;
    if (!rejectUnread && turnBoundarySteeringCancelled) owner.retriedCommandIds.add(commandId);
    const requeueInputOnClose = nonOwnerAbortClose
      || (cleanStopCancel && !this.shuttingDown && this.state.agents[agentId]?.resetting === true);
    const pending = this.settlePendingDelivery(
      owner,
      commandId,
      rejectUnread
        ? "skipped"
        : inputFailure && !turnBoundarySteeringCancelled && !requeueInputOnClose
          ? "rejected"
          : "failed",
    );
    owner.inputDeliveries.delete(commandId);
    // On non-owner session aborts or abort+stopSession paths, keep `inFlightLaunchId` intact
    // until `onSessionBoundaryReset` runs so the wake is atomically preserved (established) or
    // dropped without wiping concurrent dirty wakes (unestablished).
    const willAbortAndStop = !turnBoundarySteeringCancelled
      && !nonOwnerAbortClose
      && !cleanStopCancel
      && !inputFailure
      && (!opts.shouldAbortRoot || opts.shouldAbortRoot(pending))
      && Boolean(opts.stopSession);
    if (!nonOwnerAbortClose && !willAbortAndStop) {
      rejectUnread?.(turnBoundarySteeringCancelled || (inputFailure && opts.retryable === true));
    }
    if (turnBoundarySteeringCancelled) {
      if (!rejectUnread && pending) {
        this.log.info("steering delivery cancelled at turn boundary; requeued for next turn", { agentId, commandId, code });
      }
      return;
    }
    if (nonOwnerAbortClose || cleanStopCancel) return;
    if (inputFailure) {
      this.emitErrorAudit(agentId, "runtime", code, detail);
      return;
    }
    if (!opts.shouldAbortRoot || opts.shouldAbortRoot(pending)) {
      this.closeTurn(owner, opts.abortSpan ? opts.abortSpan(pending) : (pending?.span ?? null), { event: "turn_abort", abortCause: "send_threw" });
      this.emitErrorAudit(agentId, "runtime", code, detail);
      if (opts.stopSession) {
        const dropLaunchId = !owner.hasEstablished && owner.initialUnreadLaunchId ? owner.initialUnreadLaunchId : undefined;
        this.opts.onSessionBoundaryReset?.(agentId, {
          preservePending: true,
          ...(dropLaunchId ? { dropLaunchId } : {}),
        });
        opts.stopSession();
      }
    }
  }
  private submitSessionSend(
    agentId: string,
    owner: ActiveSpawnState,
    session: DaemonAgentSession,
    mode: "busy" | "idle",
    input: AgentMessage,
    hasExistingRoot: boolean,
    associatedSpan: ActiveTurnSpan | null,
    rethrowIdleSyncError: boolean,
  ): void {
    const rejectDelivery = (code: string, detail: string, retryable = false) =>
      this.handleFailedCommand({
        agentId,
        owner,
        commandId: input.id,
        inputFailure: hasExistingRoot,
        retryable,
        code,
        detail,
        requirePending: true,
        abortSpan: (pending) => pending?.span ?? associatedSpan,
        stopSession: () => { void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS }); },
      });
    let sent: ReturnType<DaemonAgentSession["send"]>;
    try {
      sent = session.send(input);
      this.markPendingDeliveryObserved(owner, input.id);
      this.log.info("steering message submitted to logical session", { agentId, mode });
    } catch (error) {
      rejectDelivery("send_failed", String(error));
      if (rethrowIdleSyncError && !hasExistingRoot) throw error;
      return;
    }
    void Promise.resolve(sent).then((receipt) => {
      if (owner.torndown || this.sessions.get(agentId) !== session || this.activeSpawnState.get(agentId) !== owner) return;
      if (receipt.status === "rejected" && owner.pendingDeliverySpans.has(input.id)) {
        rejectDelivery(
          receipt.error?.code ?? receipt.reason,
          receipt.error?.message ?? `Delivery rejected (${receipt.reason})`,
          receipt.error?.retryable === true,
        );
      }
    }).catch((error) => {
      if (owner.torndown || this.sessions.get(agentId) !== session || this.activeSpawnState.get(agentId) !== owner) return;
      if (owner.pendingDeliverySpans.has(input.id)) rejectDelivery("send_failed", String(error));
    });
  }
  private enqueueDeliveryStep(agentId: string, step: () => Promise<void>): void {
    const previous = this.deliveryPreparationTails.get(agentId) ?? Promise.resolve();
    const next = previous.then(step, step);
    this.deliveryPreparationTails.set(agentId, next);
    void next.finally(() => {
      if (this.deliveryPreparationTails.get(agentId) === next) {
        this.deliveryPreparationTails.delete(agentId);
      }
    });
  }
  private notifyCommandAccepted(agentId: string, owner: ActiveSpawnState, commandId: string): void {
    owner.pendingUnreadMessages.delete(commandId);
    const accepted = owner.acceptedCallbacks.get(commandId);
    if (accepted) owner.acceptedCallbacks.delete(commandId);
    const pendingTyping = owner.pendingTypingChannels.get(commandId);
    if (pendingTyping) owner.pendingTypingChannels.delete(commandId);
    const typingChannels = accepted?.typingChannels ?? pendingTyping;
    if (typingChannels && typingChannels.length > 0) {
      try {
        this.opts.onTypingChannelsActivated?.({ agentId, channels: typingChannels });
      } catch {
        // Post-acceptance hook must never disrupt runtime event processing.
      }
    }
    if (!accepted) return;
    try {
      accepted.onAccepted?.();
    } catch {
      // Post-acceptance hook must never disrupt runtime event processing.
    }
    if (accepted.inlinedMessages && accepted.inlinedMessages.length > 0) {
      if (owner.timelineTurnOwner) {
        this.opts.timeline?.recordInboxPull?.(agentId, owner.timelineTurnOwner, accepted.inlinedMessages);
      } else {
        owner.pendingTimelineInboxPulls.set(commandId, accepted.inlinedMessages);
      }
    }
  }
  private applyEffect(effect: ManagerEffect): void {
    if (this.shuttingDown && (effect.type === "spawn" || effect.type === "send")) return;
    switch (effect.type) {
      case "spawn":
        this.doSpawn(effect.agentId, effect.messages, effect.resumeSessionId);
        break;
      case "send": {
        const session = this.sessions.get(effect.agentId);
        if (session && this.canSend(effect.agentId)) {
          const exactOwner = this.activeSpawnState.get(effect.agentId)!;
          const isUnread = Boolean(this.opts.prepareUnreadDelivery && effect.message.includeWakeFooter);
          const needsAsyncPrep = !this.opts.sessionSupportsBatchPreparation
            && (isUnread || this.deliveryPreparationTails.has(effect.agentId));
          if (needsAsyncPrep) {
            const baseId = effect.message.preparedInput?.id ?? effect.message.id!;
            const initialDeliveryMode = exactOwner.activeSpan != null ? "busy" : "idle";
            this.beginPendingDelivery(exactOwner, baseId, effect.message, initialDeliveryMode, null, !isUnread);
            this.enqueueDeliveryStep(effect.agentId, async () => {
              const prepared = isUnread
                ? await this.runUnreadPreparation(effect.agentId, effect.message, effect.message.typingChannels)
                : null;
              if (
                this.shuttingDown
                || exactOwner.torndown
                || exactOwner.superseded
                || this.sessions.get(effect.agentId) !== session
                || this.activeSpawnState.get(effect.agentId) !== exactOwner
                || !this.canSend(effect.agentId)
              ) {
                exactOwner.pendingTypingChannels.delete(baseId);
                if (exactOwner.pendingDeliverySpans.has(baseId)) {
                  this.settlePendingDelivery(exactOwner, baseId, isUnread ? "rejected" : "failed");
                  exactOwner.inputDeliveries.delete(baseId);
                }
                if (isUnread) {
                  const retryable = !this.shuttingDown && !exactOwner.superseded && exactOwner.terminationSemantics !== "owner_request";
                  this.notifyUnreadDropped(effect.agentId, effect.message.unreadLaunchId, retryable);
                }
                return;
              }
              if (prepared?.kind === "skip") {
                this.skipPendingDelivery(exactOwner, baseId);
                try { prepared.onSkipped?.(); } catch {}
                return;
              }
              const preparedMsg = prepared
                ? this.prepareDelivery({
                    ...effect.message,
                    id: baseId,
                    text: prepared.text,
                    includeWakeFooter: prepared.includeWakeFooter,
                    preparedInput: undefined,
                  })
                : this.prepareDelivery({ ...effect.message, id: baseId });
              const finalMsg = exactOwner.retriedCommandIds.has(baseId)
                ? { ...preparedMsg, preparedInput: { ...preparedMsg.preparedInput, attemptId: randomUUID() } }
                : preparedMsg;
              const input = finalMsg.preparedInput;
              const hasExistingRoot = exactOwner.activeSpan != null;
              const associatedSpan = !hasExistingRoot
                ? this.openTurn(exactOwner)
                : exactOwner.activeSpan;
              const pendingTrace = exactOwner.pendingDeliverySpans.get(input.id);
              if (pendingTrace) pendingTrace.span = associatedSpan;
              exactOwner.inputDeliveries.set(input.id, finalMsg);
              if (prepared) {
                this.registerPreparedUnreadHooks(exactOwner, input.id, effect.message.unreadLaunchId, prepared, effect.message.typingChannels);
              }
              this.submitSessionSend(effect.agentId, exactOwner, session, hasExistingRoot ? "busy" : "idle", input, hasExistingRoot, associatedSpan, false);
            });
            break;
          }
          const preparedMessage = this.prepareDelivery(effect.message);
          const message = exactOwner.retriedCommandIds.has(preparedMessage.preparedInput.id)
            ? { ...preparedMessage, preparedInput: { ...preparedMessage.preparedInput, attemptId: randomUUID() } }
            : preparedMessage;
          const input = message.preparedInput;
          const deferUnreadInSession = Boolean(this.opts.sessionSupportsBatchPreparation && isUnread);
          if (deferUnreadInSession) exactOwner.pendingUnreadMessages.set(input.id, message);
          const hasExistingRoot = exactOwner.activeSpan != null;
          const deliveryMode = hasExistingRoot ? "busy" : "idle";
          const associatedSpan = effect.mode === "idle" && !deferUnreadInSession
            ? this.openTurn(exactOwner)
            : exactOwner.activeSpan;
          this.beginPendingDelivery(exactOwner, input.id, message, deliveryMode, associatedSpan, !isUnread);
          this.submitSessionSend(effect.agentId, exactOwner, session, effect.mode, input, hasExistingRoot, associatedSpan, true);
        } else {
          this.dispatch({
            type: "delivery_rejected",
            agentId: effect.agentId,
            message: effect.message,
            mode: effect.mode,
          });
        }
        break;
      }
      case "stop":
      case "terminate_stalled": {
        const session = this.sessions.get(effect.agentId);
        const spawnState = this.activeSpawnState.get(effect.agentId);
        const endedSessionId = this.liveSessions.get(effect.agentId) ?? "";
        if (effect.type === "terminate_stalled" && effect.recordSessionId) {
          const persisted = this.opts.timeline?.recordSessionStall?.(effect.agentId, effect.recordSessionId);
          if (persisted === false) {
            this.dispatch({
              type: "stall_control_failed",
              agentId: effect.agentId,
              sessionId: effect.recordSessionId,
              transition: "attempt",
            });
            this.log.error("stall recovery attempt was not persisted; termination deferred", {
              agentId: effect.agentId,
              sessionId: effect.recordSessionId,
            });
            this.emitErrorAudit(
              effect.agentId,
              "runtime",
              "resume_control_update_failed",
              "Stall termination deferred because the recovery attempt could not be persisted",
            );
            break;
          }
        }
        if (effect.type === "terminate_stalled" && effect.forgetSessionId) {
          const persisted = this.forgetSessionSources(effect.agentId, "stall_recovery", effect.forgetSessionId);
          if (!persisted) {
            this.dispatch({
              type: "stall_control_failed",
              agentId: effect.agentId,
              sessionId: effect.forgetSessionId,
              transition: "fence",
            });
            this.log.error("repeated-session fence was not persisted; termination deferred", {
              agentId: effect.agentId,
              sessionId: effect.forgetSessionId,
            });
            this.emitErrorAudit(
              effect.agentId,
              "runtime",
              "resume_control_update_failed",
              "Stall termination deferred because the exact session fence could not be persisted",
            );
            break;
          }
          if (spawnState) spawnState.discardEvents = true;
          this.log.warn("repeatedly stalled backend session fenced", {
            agentId: effect.agentId,
            sessionId: effect.forgetSessionId,
          });
        }
        if (effect.type === "terminate_stalled" && spawnState) {
          if (this.state.agents[effect.agentId]?.turnActive) spawnState.hadActiveTurnAtInterrupt = true;
          this.closeTurn(spawnState, spawnState.activeSpan, {
            event: "turn_abort",
            abortCause: "terminate_stalled",
          });
        }
        if (spawnState) spawnState.suppressExitLog = true;
        if (effect.type === "terminate_stalled") {
          this.nonCleanEndMarker.set(effect.agentId, { cause: "killed_stalled" });
        }
        if (spawnState) {
          spawnState.terminationSemantics = effect.type === "terminate_stalled" ? "killed_stalled" : "idle_stop";
        }
        this.logSessionEnded(
          effect.agentId,
          effect.type === "stop" ? "stopped" : "terminate_stalled",
          endedSessionId,
        );
        this.opts.onSessionBoundaryReset?.(effect.agentId, { preservePending: true });
        void session?.stop({
          reason: effect.type === "stop" ? "idle_timeout" : "stalled",
          forceAfterMs: SESSION_STOP_GRACE_MS,
        });
        this.opts.onAgentLocallyStopped?.({
          agentId: effect.agentId,
          reason: effect.type,
        });
        break;
      }
      case "clear_stall_recovery": {
        const persisted = this.opts.timeline?.clearSessionStall?.(effect.agentId, effect.sessionId);
        if (persisted === false) {
          this.dispatch({
            type: "stall_control_failed",
            agentId: effect.agentId,
            sessionId: effect.sessionId,
            transition: "clear",
          });
          this.log.error("stall recovery clear was not persisted; allowance remains consumed", {
            agentId: effect.agentId,
            sessionId: effect.sessionId,
          });
          this.emitErrorAudit(
            effect.agentId,
            "runtime",
            "resume_control_update_failed",
            "Stall recovery allowance remains consumed because its clear could not be persisted",
          );
        }
        break;
      }
      case "expire_admission": {
        const owner = this.activeSpawnState.get(effect.agentId);
        if (!owner || owner.sessionInstanceId !== effect.sessionInstanceId) break;
        this.opts.onSessionBoundaryReset?.(effect.agentId, { preservePending: true });
        for (const commandId of effect.commandIds) {
          owner.pendingDeliverySpans.delete(commandId);
          this.takeUnreadRejecter(effect.agentId, owner, commandId)?.(false);
        }
        this.closeTurn(owner, owner.activeSpan, { event: "turn_abort", abortCause: "send_threw" });
        owner.terminationSemantics = "killed_stalled";
        void owner.session?.stop({ reason: "stalled", forceAfterMs: SESSION_STOP_GRACE_MS });
        this.logSessionEnded(effect.agentId, "terminate_stalled");
        this.opts.onAgentLocallyStopped?.({ agentId: effect.agentId, reason: "terminate_stalled" });
        break;
      }
      case "requeue_delivery":
        this.dispatch({
          type: "delivery_rejected",
          agentId: effect.agentId,
          message: effect.message,
          mode: effect.mode,
        });
        break;
      case "maintain_idle_memory": {
        const agent = this.state.agents[effect.agentId];
        if (!agent || agent.sessionId !== effect.sessionId || agent.resetting) break;
        if (effect.reason !== "daily" && agent.idleSince === null) break;
        this.deliver(effect.agentId, {
          id: `${effect.agentId}:memory-maintenance:${randomUUID()}`,
          text: MEMORY_MAINTENANCE_PROMPT,
        });
        break;
      }
      case "force_exit": {
        const session = this.sessions.get(effect.agentId);
        const state = this.activeSpawnState.get(effect.agentId);
        if (state) {
          this.closeTurn(state, state.activeSpan, {
            event: "turn_abort",
            abortCause: "force_exit",
          });
        }
        if (session) {
          void Promise.resolve(
            session.stop({ reason: "stalled", forceAfterMs: SESSION_STOP_GRACE_MS }),
          ).catch(() => {});
        } else {
          this.log.warn("force_exit: logical session handle is already absent", {
            agentId: effect.agentId,
            reason: effect.reason,
          });
        }
        this.opts.onSessionBoundaryReset?.(effect.agentId, { preservePending: true });
        if (state) {
          state.torndown = true;
          this.dropPendingUnreadForState(effect.agentId, state);
          state.pendingUnreadMessages.clear();
          state.unreadHooks.clear();
        }
        this.logSessionEnded(effect.agentId, "terminate_stalled");
        if (this.sessions.get(effect.agentId) === session) this.sessions.delete(effect.agentId);
        this.liveSessions.delete(effect.agentId);
        if (this.activeSpawnState.get(effect.agentId) === state) this.activeSpawnState.delete(effect.agentId);
        this.nonCleanEndMarker.delete(effect.agentId);
        this.opts.onAgentLocallyStopped?.({ agentId: effect.agentId, reason: "terminate_stalled" });
        this.dispatch({ type: "exit", agentId: effect.agentId, terminationSemantics: "force_exit", stripInboxUnread: true });
        break;
      }
    }
  }
  private logSessionEnded(
    agentId: string,
    reason: "turn_end" | "stopped" | "terminate_stalled" | "exit",
    sessionId = this.liveSessions.get(agentId) ?? "",
  ): void {
    this.log.info("agent session ended", { agentId, sessionId, reason });
  }
  private doSpawn(agentId: string, messages: AgentMsg[], resumeSessionId: string | null): void {
    if (this.shuttingDown) return;
    const [initial, ...pending] = messages;
    if (!initial) throw new Error(`AgentProcessManager: spawn for ${agentId} has no command`);
    const abortSyncSpawn = (err: unknown): never => {
      for (const msg of messages) {
        if (msg.includeWakeFooter) this.notifyUnreadDropped(agentId, msg.unreadLaunchId);
      }
      this.dispatch({ type: "exit", agentId, spawnFailureReason: "spawn_threw", stripInboxUnread: true });
      throw err;
    };
    const first = this.prepareDelivery(initial);
    const prompt = this.withFooter(first.text, first.includeWakeFooter);
    let driver: ReturnType<ManagerRuntimeOpts["driverFor"]>;
    let base: ReturnType<ManagerRuntimeOpts["baseContextFor"]>;
    const sessionFactory = this.opts.sessionFactory;
    try {
      driver = this.opts.driverFor(agentId, this.runtimeConfigs.get(agentId));
      this.liveBackendIds.set(agentId, driver.id);
      base = this.opts.baseContextFor(agentId);
      if (!sessionFactory) {
        throw new Error("AgentProcessManager: a public AgentSession factory is required");
      }
    } catch (error) {
      throw abortSyncSpawn(error);
    }
    const configuredRuntime = this.runtimeConfigs.get(agentId) ?? base.config?.runtimeConfig;
    this.log.info("spawning agent", {
      agentId,
      runtime: driver.id,
      model: runtimeModelName(configuredRuntime) ?? "default",
    });
    const runtimeConfig = configuredRuntime ?? ({
      version: 1,
      runtime: driver.id,
      model: { kind: "default" },
      mode: { kind: "default" },
    } as RuntimeConfig);
    const provider = runtimeConfig.runtime;
    const timelineResolution = this.opts.timeline?.resolveResumeSession?.(agentId, provider);
    const timelineSessionId = timelineResolution?.kind === "session"
      ? timelineResolution.sessionId
      : timelineResolution === undefined
        ? this.opts.timeline?.resumeSessionId(agentId, provider)
        : null;
    const candidateSessionId =
      resumeSessionId ??
      this.resumeSessions.get(agentId) ??
      timelineSessionId ??
      base.config?.sessionId;
    const blockedByBarrier = timelineResolution?.kind === "barrier"
      && (
        timelineResolution.type !== "stall_recovery"
        || timelineResolution.forgottenSessionId === null
        || timelineResolution.forgottenSessionId === candidateSessionId
      );
    const blockedByExactFence = candidateSessionId !== undefined
      && timelineResolution?.fencedSessionId === candidateSessionId;
    const sessionId = blockedByBarrier || blockedByExactFence ? undefined : candidateSessionId;
    const stalledSessionIdAtLaunch = timelineResolution !== undefined
      && (timelineResolution.kind === "session" || timelineResolution.kind === "none")
      && timelineResolution.stalledSessionId === sessionId
      ? timelineResolution.stalledSessionId
      : null;
    const description = runtimeConfig.instruction ?? base.config?.description ?? runtimeConfig.agentName;
    const agentName = runtimeConfig.agentName ?? base.config?.agentName;
    const agentHandle = runtimeConfig.agentHandle ?? base.config?.agentHandle;
    const config: HostLaunchContext["config"] = {
      ...(base.config ?? {}),
      runtimeConfig,
      sessionId,
      description,
      agentName,
      agentHandle,
    };
    const standingPrompt = base.standingPrompt || buildCliSystemPrompt(config);
    const ctx: HostLaunchContext = {
      ...base,
      prompt,
      standingPrompt,
      credentialProxy: base.credentialProxy ?? this.opts.credentialProxy,
      launchId: this.launchIds.get(agentId) ?? base.launchId,
      config,
    };
    const state: ActiveSpawnState = {
      agentId,
      session: null,
      sessionInstanceId: null,
      hasEstablished: false,
      hasReportedSpawnFailure: false,
      suppressExitLog: false,
      handshakeTimer: null,
      torndown: false,
      superseded: false,
      discardEvents: false,
      stalledSessionIdAtLaunch,
      spawnFailureReason: null,
      terminationSemantics: null,
      hadActiveTurnAtInterrupt: false,
      spawnOrdinal: this.nextSpawnOrdinal++,
      launchIdSnapshot: typeof ctx.launchId === "string" && ctx.launchId.length > 0 ? ctx.launchId : null,
      initialUnreadLaunchId: first.includeWakeFooter && first.unreadLaunchId ? first.unreadLaunchId : null,
      nextTurnOrdinal: 1,
      activeSpan: null,
      timelineTurnOwner: null,
      pendingDeliverySpans: new Map(),
      inputDeliveries: new Map(),
      pendingUnreadMessages: new Map(),
      unreadHooks: new Map(),
      acceptedCallbacks: new Map(),
      pendingTypingChannels: new Map(),
      pendingTimelineInboxPulls: new Map(),
      retriedCommandIds: new Set(),
    };
    const previousOwner = this.activeSpawnState.get(agentId);
    if (previousOwner && previousOwner !== state) {
      previousOwner.superseded = true;
    }
    this.activeSpawnState.set(agentId, state);
    const clearHandshakeTimer = () => {
      if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    };
    const reportSpawnFailure = (
      reason: string,
      options?: { message?: string; scope?: "spawn" | "handshake_timeout" },
    ) => {
      if (state.hasEstablished || state.hasReportedSpawnFailure) return;
      state.hasReportedSpawnFailure = true;
      state.spawnFailureReason = reason;
      this.closeTurn(state, state.activeSpan, {
        event: "turn_abort",
        abortCause: options?.scope === "handshake_timeout" ? "handshake_timeout" : "spawn_failure",
      });
      this.log.warn("spawn failed", { agentId, runtime: driver.id, reason });
      if (this.activeSpawnState.get(agentId) !== state) return;
      this.opts.onRuntimeSpawnFailed?.(driver.id, reason);
      this.emitErrorAudit(
        agentId,
        options?.scope ?? "spawn",
        reason,
        options?.message ?? `Launch failed (${reason})`,
      );
    };
    const teardown = (result: AgentSessionResult) => {
      clearHandshakeTimer();
      if (state.torndown) return;
      state.torndown = true;
      if (this.activeSpawnState.get(agentId) !== state) {
        if (state.session && this.sessions.get(agentId) === state.session) this.sessions.delete(agentId);
        this.closeTurn(state, state.activeSpan, { event: "turn_abort", abortCause: "physical_exit" });
        return;
      }
      const failedStart = result.outcome === "failed_to_start";
      const requested = "requested" in result && result.requested === true;
      const cleanStop = requested || this.shuttingDown || state.superseded
        || state.terminationSemantics === "owner_request"
        || state.terminationSemantics === "idle_stop";
      if (failedStart) reportSpawnFailure(result.error.code || "failed_to_start");
      if (!state.hasEstablished && !failedStart && !cleanStop) reportSpawnFailure("pre_handshake_exit");
      this.closeTurn(state, state.activeSpan, {
        event: "turn_abort",
        abortCause: failedStart ? "spawn_failure" : "physical_exit",
      });
      const exitCode = "exitCode" in result ? result.exitCode ?? null : null;
      const exitSignal = "signal" in result ? result.signal ?? null : null;
      const abnormal = !requested && (exitSignal !== null || (exitCode !== null && exitCode !== 0));
      const interrupted = !this.shuttingDown && state.hasEstablished && !state.superseded && !state.discardEvents
        && (state.hadActiveTurnAtInterrupt || this.state.agents[agentId]?.turnActive === true)
        && (state.terminationSemantics === "killed_stalled" || (result.outcome === "crashed" && state.terminationSemantics === null));
      if (state.hasEstablished && !state.suppressExitLog) {
        this.logSessionEnded(agentId, "exit");
        if (abnormal) {
          const detail = exitSignal ? `signal ${exitSignal}` : `code ${exitCode}`;
          this.emitErrorAudit(agentId, "exit", "abnormal_exit", `Session ended unexpectedly (${detail})`);
        }
      }
      const isAbnormalExit = !this.shuttingDown && !state.superseded
        && state.terminationSemantics !== "owner_request"
        && state.terminationSemantics !== "idle_stop";
      const preserveBoundaryReset = result.outcome === "crashed"
        || interrupted
        || (isAbnormalExit && state.hasEstablished && (result.outcome === "forced" || state.discardEvents));
      const preEstablishBoundaryReset = !preserveBoundaryReset
        && isAbnormalExit
        && !state.hasEstablished;
      if (preserveBoundaryReset && state.hasEstablished) {
        this.opts.onSessionBoundaryReset?.(agentId, { preservePending: true });
      } else if (preserveBoundaryReset || preEstablishBoundaryReset) {
        this.opts.onSessionBoundaryReset?.(agentId, {
          preservePending: true,
          ...(state.initialUnreadLaunchId ? { dropLaunchId: state.initialUnreadLaunchId } : {}),
        });
      }
      if (state.sessionInstanceId) {
        this.dispatch({ type: "session_closed", agentId, sessionInstanceId: state.sessionInstanceId }, state);
      }
      this.dropPendingUnreadForState(agentId, state);
      state.pendingDeliverySpans.clear();
      state.pendingUnreadMessages.clear();
      state.unreadHooks.clear();
      state.acceptedCallbacks.clear();
      state.pendingTypingChannels.clear();
      state.pendingTimelineInboxPulls.clear();
      state.retriedCommandIds.clear();
      if (state.session && this.sessions.get(agentId) === state.session) this.sessions.delete(agentId);
      this.liveSessions.delete(agentId);
      if (this.activeSpawnState.get(agentId) === state) this.liveBackendIds.delete(agentId);
      if (this.activeSpawnState.get(agentId) === state) {
        this.appliedRuntimeConfigs.delete(agentId);
        this.activeSpawnState.delete(agentId);
        this.nonCleanEndMarker.delete(agentId);
      }
      const stripInboxUnread = state.terminationSemantics === "owner_request"
        || this.state.agents[agentId]?.resetting === true
        || preserveBoundaryReset
        || preEstablishBoundaryReset
        || state.terminationSemantics === "killed_stalled";
      const strippedInboxUnread = stripInboxUnread
        ? (this.state.agents[agentId]?.inbox ?? [])
            .filter((m) => m.includeWakeFooter && m.unreadLaunchId)
            .map((m) => m.unreadLaunchId!)
        : [];
      try {
        this.dispatch({
          type: "exit",
          agentId,
          exitCode,
          exitSignal,
          abnormal,
          spawnFailureReason: state.spawnFailureReason,
          terminationSemantics: state.terminationSemantics,
          interrupted,
          stripInboxUnread,
          nowMs: this.now(),
        }, state);
      } finally {
        for (const launchId of strippedInboxUnread) this.notifyUnreadDropped(agentId, launchId, true);
      }
    };
    const onEvent = (event: ManagedEvent) => {
      if (state.torndown) return;
      if (state.discardEvents) {
        this.log.warn("ignored event from discarded backend session owner", { agentId, event: event.type });
        return;
      }
      if (event.sessionInstanceId !== state.sessionInstanceId
        || (state.superseded && this.state.agents[agentId]?.execution.sessionInstanceId !== state.sessionInstanceId)) {
        this.onAgentEvent(agentId, event, driver.id, state);
        return;
      }
      if (event.type === "session_failed") {
        if (this.state.agents[agentId]?.turnActive) state.hadActiveTurnAtInterrupt = true;
        if (!state.hasEstablished) {
          reportSpawnFailure(event.error.code || "failed_to_start", { message: event.error.message });
        }
      }
      if (event.type === "session_started") {
        const persisted = this.opts.timeline?.setSession(
          agentId,
          event.backendSessionId,
          event.sessionInstanceId,
        );
        if (persisted === false) {
          state.discardEvents = true;
          reportSpawnFailure("resume_control_update_failed", {
            message: "Backend session rejected because resume control could not be persisted",
          });
          void state.session?.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
          return;
        }
        state.hasEstablished = true;
        clearHandshakeTimer();
        this.opts.onRuntimeSessionEstablished?.(driver.id);
      }
      this.onAgentEvent(agentId, event, driver.id, state);
    };
    const attach = (session: DaemonAgentSession) => {
      state.session = session;
      state.sessionInstanceId = session.sessionInstanceId;
      const eventsDone = (async () => {
        try {
          for await (const event of session.events) onEvent(event as ManagedEvent);
        } catch (error) {
          reportSpawnFailure("event_stream_failed", { message: String(error) });
          throw error;
        }
      })();
      const closed = session.closed.catch((error) => {
        reportSpawnFailure("session_closed_rejected", { message: String(error) });
        if (this.activeSpawnState.get(agentId) === state) {
          teardown({
            outcome: "crashed",
            requested: false,
            exitCode: null,
            signal: null,
            cleanup: { status: "not_acquired" },
          });
        }
        throw error;
      });
      // closed seals the producer; only the consumer can prove FIFO exhaustion.
      // Retain this owner until both settle, including explicit failed outcomes.
      const done = Promise.allSettled([closed, eventsDone]).then(([closedResult, eventsResult]) => {
        if (closedResult.status === "fulfilled") teardown(closedResult.value);
        const failures = [closedResult, eventsResult]
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map((result) => result.reason);
        if (closedResult.status === "fulfilled" && (closedResult.value.cleanup.status === "failed" || closedResult.value.cleanup.status === "timed_out")) {
          failures.push(closedResult.value.cleanup.error);
        }
        if (closedResult.status === "fulfilled" && closedResult.value.outcome === "forced") failures.push(closedResult.value.error);
        if (failures.length) throw new AggregateError(failures, "Agent session did not finish cleanly");
      });
      const lifecycle: ManagedSessionLifecycle = { session, done };
      this.sessionLifecycles.set(session, lifecycle);
      void done.then(() => {
        if (!this.shuttingDown) this.sessionLifecycles.delete(session);
      }, () => {});
      if (state.torndown || state.superseded || this.activeSpawnState.get(agentId) !== state || this.shuttingDown) {
        void this.stopManagedSession(lifecycle);
        return;
      }
      this.sessions.set(agentId, session);
      this.appliedRuntimeConfigs.set(agentId, runtimeConfig);
      const latestRuntimeConfig = this.runtimeConfigs.get(agentId);
      if (
        latestRuntimeConfig
        && (latestRuntimeConfig.runtimeConfigRevision ?? 0) > (runtimeConfig.runtimeConfigRevision ?? 0)
      ) {
        this.pendingRuntimeConfigUpdates.set(agentId, latestRuntimeConfig);
      } else if (
        (this.pendingRuntimeConfigUpdates.get(agentId)?.runtimeConfigRevision ?? -1)
        <= (runtimeConfig.runtimeConfigRevision ?? 0)
      ) {
        this.pendingRuntimeConfigUpdates.delete(agentId);
      }
      this.dispatch({
        type: "attach_session",
        agentId,
        sessionInstanceId: session.sessionInstanceId,
        nowMs: this.now(),
        turnSilence: session.snapshot().diagnostics?.turnSilence,
      }, state);
      previousOwner?.pendingDeliverySpans.clear();
      const startAttachedSession = (
        launchMsg: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> },
        deferOpenTurn = false,
      ) => {
        const startedSpan = deferOpenTurn ? null : this.openTurn(state);
        const commandId = launchMsg.id!;
        this.beginPendingDelivery(state, commandId, launchMsg, "idle", startedSpan, false);
        let startResult: Promise<DeliveryReceipt>;
        try {
          startResult = session.start(launchMsg.preparedInput);
          this.markPendingDeliveryObserved(state, commandId);
        } catch (error) {
          const rejectUnread = this.takeUnreadRejecter(agentId, state, commandId);
          this.settlePendingDelivery(state, commandId);
          this.closeTurn(state, startedSpan ?? state.activeSpan, { event: "turn_abort", abortCause: "start_threw" });
          rejectUnread?.(false);
          throw error;
        }
        void startResult.then((receipt) => {
          if (this.sessions.get(agentId) !== session || state.torndown || state.superseded
            || this.activeSpawnState.get(agentId) !== state) return;
          if (receipt?.status === "skipped") {
            this.clearCommandHooks(state, commandId);
            state.terminationSemantics = "idle_stop";
            state.suppressExitLog = true;
            state.hasReportedSpawnFailure = true;
            this.opts.onAgentLocallyStopped?.({ agentId, reason: "stop" });
            void this.stopManagedSession(lifecycle);
            return;
          }
          if (receipt?.status === "rejected") {
            const rejectUnread = this.takeUnreadRejecter(agentId, state, commandId);
            this.settlePendingDelivery(state, commandId);
            rejectUnread?.(false);
            const reason = receipt.error?.code ?? receipt.reason;
            reportSpawnFailure(reason, { message: receipt.error?.message });
            void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
            return;
          }
          if (this.shuttingDown) return;
          const driverState = session.snapshot().state;
          if (this.state.agents[agentId]?.status !== "starting" || driverState === "stopping" || driverState === "closed") return;
          try {
            this.dispatch({ type: "spawned", agentId, nowMs: this.now() }, state);
          } catch (error) {
            this.emitErrorAudit(agentId, "runtime", "send_failed", String(error));
            void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
            return;
          }
          if (state.hasEstablished || state.hasReportedSpawnFailure) return;
          state.handshakeTimer = setTimeout(() => {
            state.handshakeTimer = null;
            if (state.hasEstablished || state.hasReportedSpawnFailure || state.torndown) return;
            if (this.sessions.get(agentId) !== session) return;
            reportSpawnFailure("handshake_timeout", {
              scope: "handshake_timeout",
              message: `No response ${Math.round(this.opts.handshakeTimeoutMs / 1000)}s after launch — the runtime may be misconfigured (e.g. an invalid model).`,
            });
            state.suppressExitLog = true;
            void session.stop({ reason: "stalled", forceAfterMs: SESSION_STOP_GRACE_MS });
          }, this.opts.handshakeTimeoutMs);
        }).catch((error: unknown) => {
          if (this.sessions.get(agentId) !== session || state.torndown || state.superseded
            || this.activeSpawnState.get(agentId) !== state) return;
          const rejectUnread = this.takeUnreadRejecter(agentId, state, commandId);
          this.settlePendingDelivery(state, commandId);
          this.closeTurn(state, startedSpan ?? state.activeSpan, { event: "turn_abort", abortCause: "start_rejected" });
          rejectUnread?.(false);
          const code = (error as { code?: string } | undefined)?.code ?? "spawn_threw";
          reportSpawnFailure(String(code), { message: String(error) });
          void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
        });
      };
      if (this.opts.prepareUnreadDelivery && first.includeWakeFooter) {
        if (this.opts.sessionSupportsBatchPreparation) {
          state.pendingUnreadMessages.set(first.id!, first);
          startAttachedSession(first, true);
          return;
        }
        this.enqueueDeliveryStep(agentId, async () => {
          const prepared = await this.runUnreadPreparation(agentId, first, first.typingChannels);
          if (
            state.torndown
            || state.superseded
            || this.activeSpawnState.get(agentId) !== state
            || this.sessions.get(agentId) !== session
            || this.shuttingDown
          ) {
            this.notifyUnreadDropped(agentId, first.unreadLaunchId);
            void this.stopManagedSession(lifecycle);
            return;
          }
          if (prepared.kind === "skip") {
            state.terminationSemantics = "idle_stop";
            state.suppressExitLog = true;
            state.hasReportedSpawnFailure = true;
            this.opts.onAgentLocallyStopped?.({ agentId, reason: "stop" });
            void this.stopManagedSession(lifecycle);
            try { prepared.onSkipped?.(); } catch {}
            return;
          }
          const resolvedTypingChannels = prepared.typingChannels ?? first.typingChannels;
          const finalFirst = this.prepareDelivery({
            ...first,
            id: first.id!,
            text: prepared.text,
            includeWakeFooter: prepared.includeWakeFooter,
            typingChannels: resolvedTypingChannels,
            preparedInput: undefined,
          });
          try {
            this.registerPreparedUnreadHooks(state, first.id!, first.unreadLaunchId, prepared, first.typingChannels);
            startAttachedSession(finalFirst);
          } catch (error) {
            const code = (error as { code?: string } | undefined)?.code ?? "spawn_threw";
            reportSpawnFailure(String(code), { message: String(error) });
            void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
          }
        });
        return;
      }
      startAttachedSession(first);
    };
    const failedOpen = (error: unknown) => {
      if (first.includeWakeFooter) this.notifyUnreadDropped(agentId, first.unreadLaunchId);
      reportSpawnFailure(
        (error as { code?: string } | undefined)?.code ?? "open_failed",
        { message: String(error) },
      );
      if (state.session) {
        const leakedSession = state.session;
        state.torndown = true;
        if (this.sessions.get(agentId) === leakedSession) this.sessions.delete(agentId);
        this.liveSessions.delete(agentId);
        const lifecycle = this.sessionLifecycles.get(leakedSession);
        if (lifecycle) void this.stopManagedSession(lifecycle);
        else void leakedSession.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
      }
      if (this.activeSpawnState.get(agentId) === state) {
        this.appliedRuntimeConfigs.delete(agentId);
        this.liveBackendIds.delete(agentId);
        this.activeSpawnState.delete(agentId);
        this.dispatch({ type: "exit", agentId, spawnFailureReason: state.spawnFailureReason }, state);
      }
    };
    const prepareDeliveryBatch: DeliveryBatchPreparer | undefined = this.opts.prepareUnreadDelivery
      ? async (batch) => {
          const unreadIndices: number[] = [];
          for (let i = 0; i < batch.length; i += 1) {
            if (state.pendingUnreadMessages.has(batch[i]!.id)) {
              unreadIndices.push(i);
            }
          }
          if (unreadIndices.length === 0) return batch;
          const firstUnreadIdx = unreadIndices[0]!;
          const keptId = batch[firstUnreadIdx]!.id;
          const lastUnreadId = batch[unreadIndices[unreadIndices.length - 1]!]!.id;
          const representativeMsg = state.pendingUnreadMessages.get(lastUnreadId)!;
          const fallbackTypingChannels = mergeTypingChannelScopes(
            ...unreadIndices.map((idx) => state.pendingUnreadMessages.get(batch[idx]!.id)?.typingChannels),
          );
          state.pendingUnreadMessages.set(keptId, {
            ...representativeMsg,
            id: keptId,
            ...(fallbackTypingChannels.length > 0 ? { typingChannels: fallbackTypingChannels } : {}),
          });
          for (const dupIdx of unreadIndices.slice(1)) {
            this.skipPendingDelivery(state, batch[dupIdx]!.id);
          }
          const prepared = await this.runUnreadPreparation(agentId, representativeMsg, fallbackTypingChannels);
          if (
            this.shuttingDown
            || state.torndown
            || state.superseded
            || this.activeSpawnState.get(agentId) !== state
            || !state.pendingDeliverySpans.has(keptId)
          ) {
            if (state.pendingDeliverySpans.has(keptId)) {
              this.notifyUnreadDropped(agentId, representativeMsg.unreadLaunchId);
            }
            return [];
          }
          if (prepared.kind === "skip") {
            this.skipPendingDelivery(state, keptId);
            try { prepared.onSkipped?.(); } catch {}
            const dropSet = new Set(unreadIndices);
            const remaining = batch.filter((_, idx) => !dropSet.has(idx));
            if (remaining.length > 0 && state.activeSpan == null) {
              const opened = this.openTurn(state);
              const pending = state.pendingDeliverySpans.get(remaining[0]!.id);
              if (pending) pending.span = opened;
            }
            return remaining;
          }
          const resolvedTypingChannels = prepared.typingChannels ?? fallbackTypingChannels;
          const keptAttemptId = batch[firstUnreadIdx]?.attemptId;
          const preparedFormattedMsg = this.prepareDelivery({
            ...representativeMsg,
            id: keptId,
            text: prepared.text,
            includeWakeFooter: prepared.includeWakeFooter,
            typingChannels: resolvedTypingChannels,
            preparedInput: undefined,
          });
          const formattedMsg = keptAttemptId
            ? { ...preparedFormattedMsg, preparedInput: { ...preparedFormattedMsg.preparedInput, attemptId: keptAttemptId } }
            : preparedFormattedMsg;
          state.inputDeliveries.set(keptId, formattedMsg);
          this.registerPreparedUnreadHooks(state, keptId, representativeMsg.unreadLaunchId, prepared, fallbackTypingChannels);
          if (state.activeSpan == null) {
            const opened = this.openTurn(state);
            const pending = state.pendingDeliverySpans.get(keptId);
            if (pending) pending.span = opened;
          }
          const dupSet = new Set(unreadIndices.slice(1));
          const resolved: AgentMessage[] = [];
          for (let i = 0; i < batch.length; i += 1) {
            if (dupSet.has(i)) continue;
            resolved.push(i === firstUnreadIdx ? formattedMsg.preparedInput : batch[i]!);
          }
          return resolved;
        }
      : undefined;
    let created: ReturnType<SessionFactory>;
    try {
      created = sessionFactory!({
        agentId,
        ctx,
        runtimeConfig,
        ...(prepareDeliveryBatch ? { prepareDeliveryBatch } : {}),
      });
    } catch (error) {
      if (this.activeSpawnState.get(agentId) === state) this.activeSpawnState.delete(agentId);
      throw abortSyncSpawn(error);
    }
    if (pending.length > 0) this.dispatch({ type: "queue_delivery", agentId, messages: pending });
    if (created && typeof (created as Promise<DaemonAgentSession>).then === "function") {
      const factory = Promise.resolve(created).then(attach).catch((error) => {
        failedOpen(error);
        throw error;
      });
      this.sessionFactories.add(factory);
      void factory.then(() => this.sessionFactories.delete(factory), () => {});
    } else {
      try {
        attach(created as DaemonAgentSession);
      } catch (error) {
        failedOpen(error);
      }
    }
  }
  private currentModelFor(agentId: string): string | null {
    return runtimeModelName(this.runtimeConfigs.get(agentId)) ?? null;
  }
  private emitErrorAudit(
    agentId: string,
    scope: "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset",
    code: string,
    rawMessage: string,
  ): void {
    if (!this.opts.onBotAuditEvent) return;
    const stableCode = /^[A-Za-z0-9_.-]{1,100}$/.test(code) ? code : "runtime_error";
    const message = scrubRuntimeErrorDiagnosticText(rawMessage).slice(0, AUDIT_ERROR_MESSAGE_MAX_LEN);
    try {
      this.opts.onBotAuditEvent(agentId, {
        kind: "error",
        payload: { scope, code: stableCode, message, model: this.currentModelFor(agentId) },
      }, {
        sessionId: this.liveSessions.get(agentId) ?? null,
        launchId: this.launchIds.get(agentId) ?? null,
      });
    } catch (err) {
      this.log.debug("audit emit failed (error)", { agentId, err: String(err) });
    }
  }
  private onAgentEvent(
    agentId: string,
    event: ManagedEvent,
    runtimeId: BuiltinBackendId,
    owner: ActiveSpawnState,
  ): void {
    if (event.type === "session_closed") return;
    if (!owner.sessionInstanceId || event.sessionInstanceId !== owner.sessionInstanceId) {
      this.log.warn("ignored event from stale session epoch", {
        agentId,
        event: event.type,
        expectedSessionInstanceId: owner.sessionInstanceId,
      });
      return;
    }
    if (
      owner.superseded
      && this.state.agents[agentId]?.execution.sessionInstanceId !== owner.sessionInstanceId
    ) {
      this.log.warn("ignored event from superseded session owner", { agentId, event: event.type });
      return;
    }
    const sessionSuperseded = owner.superseded;
    if (event.type === "session_activity" && !sessionSuperseded) {
      this.dispatch({ type: "session_activity", agentId, sessionInstanceId: event.sessionInstanceId, observation: event.observation, nowMs: this.now() }, owner);
      if (
        this.pendingRuntimeConfigUpdates.has(agentId)
        && this.sessions.get(agentId) === owner.session
        && this.canConvergeRuntimeConfigNow(this.state.agents[agentId])
      ) {
        void this.convergeRuntimeConfig(agentId);
      }
    }
    const runtimeError = event.type === "session_failed"
      ? event.error
      : event.type === "turn_completed" && event.result.outcome === "failed"
        ? event.result.error
        : undefined;
    if (runtimeError !== undefined && !sessionSuperseded) {
      this.emitErrorAudit(agentId, "runtime", runtimeError.code, runtimeError.message);
      if (this.nonCleanEndMarker.get(agentId)?.cause !== "killed_stalled") {
        this.nonCleanEndMarker.set(agentId, { cause: "runtime_error", detail: runtimeError.message });
      }
      const agent = this.state.agents[agentId];
      if (
        agent?.resetting &&
        agent.resettingSince !== null &&
        this.now() - agent.resettingSince >= this.state.resetStuckThresholdMs
      ) {
        this.log.warn("runtime error during a stuck reset window", {
          agentId,
          resettingForMs: this.now() - agent.resettingSince,
          message: runtimeError.message,
        });
      }
    }
    if (this.opts.onBotAuditEvent) {
      if ((event.type === "assistant_message_completed" || event.type === "activity" && event.kind === "assistant_message_completed") && event.text && event.text.length > 0) {
        const { text, truncated, chars } = truncateAuditText(event.text);
        try {
          this.opts.onBotAuditEvent(agentId, {
            kind: "text",
            payload: { text, truncated: truncated || event.truncated === true, chars },
          }, {
            sessionId: this.liveSessions.get(agentId) ?? null,
            launchId: this.launchIds.get(agentId) ?? null,
          });
        } catch (err) {
          this.log.debug("audit emit failed (text)", { agentId, err: String(err) });
        }
      }
      if (event.type === "tool_started") {
        const audit = extractToolAudit(event.name, event.input);
        if (!audit.suppressed) {
          const payload = audit.target !== undefined
            ? { name: audit.name, target: audit.target }
            : { name: audit.name };
          try {
            this.opts.onBotAuditEvent(agentId, { kind: "tool_call", payload }, {
              sessionId: this.liveSessions.get(agentId) ?? null,
              launchId: this.launchIds.get(agentId) ?? null,
            });
          } catch (err) {
            this.log.debug("audit emit failed (tool_call)", { agentId, err: String(err) });
          }
        }
      }
    }
    if (event.type === "session_started") {
      this.dispatch({
        type: "backend_session",
        agentId,
        sessionId: event.backendSessionId,
        stalledBefore: owner.stalledSessionIdAtLaunch === event.backendSessionId,
        nowMs: this.now(),
      }, owner);
      this.liveSessions.set(agentId, event.backendSessionId);
      this.opts.onAgentSession?.({
        agentId,
        sessionId: event.backendSessionId,
        launchId: this.launchIds.get(agentId) ?? "",
      });
      this.log.info("agent session established", {
        agentId,
        sessionId: event.backendSessionId,
        runtime: runtimeId,
      });
    }
    if (event.type === "token_usage_status") this.opts.onTokenUsageStatus?.({ agentId, backendId: runtimeId, status: event.status });
    if (event.type === "token_usage") {
      this.opts.onTokenUsage?.({
        agentId,
        backendId: runtimeId,
        usage: event.usage,
        ...(event.model !== undefined ? { model: event.model } : {}),
        ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
        ...(event.identity ? { identity: event.identity } : {}),
      });
    }
    if (event.type === "rate_limits") {
      this.opts.onProviderQuota?.({ agentId, backendId: runtimeId, quota: event.quota });
    }
    if (event.type === "turn_started") {
      const timelineTurnOwner: TimelineTurnOwner = {
        sessionInstanceId: event.sessionInstanceId,
        rootTurnId: event.turnId,
        barrierGeneration: this.opts.timeline?.barrierGeneration(agentId) ?? 0,
      };
      owner.timelineTurnOwner = timelineTurnOwner;
      this.opts.timeline?.beginTurn(agentId, timelineTurnOwner);
      for (const commandId of event.commandIds) {
        this.notifyCommandAccepted(agentId, owner, commandId);
        const pendingMsgs = owner.pendingTimelineInboxPulls.get(commandId);
        if (pendingMsgs) {
          owner.pendingTimelineInboxPulls.delete(commandId);
          this.opts.timeline?.recordInboxPull?.(agentId, timelineTurnOwner, pendingMsgs);
        }
      }
    }
    if (event.type === "assistant_message_completed" && event.text.length > 0) {
      const timelineTurnOwner = owner.timelineTurnOwner;
      if (
        timelineTurnOwner
        && timelineTurnOwner.sessionInstanceId === event.sessionInstanceId
        && timelineTurnOwner.rootTurnId === event.turnId
      ) {
        this.opts.timeline?.recordAssistantMessage(
          agentId,
          timelineTurnOwner,
          event.text,
          event.truncated,
        );
      }
    }
    if (event.type === "command_returned" && !sessionSuperseded) {
      const original = owner.inputDeliveries.get(event.input.commandId);
      const input = original?.preparedInput;
      if (!original || !input || (input.attemptId ?? input.id) !== event.input.attemptId) return;
      const unreadHook = owner.unreadHooks.get(event.input.commandId);
      owner.inputDeliveries.delete(event.input.commandId);
      this.clearCommandHooks(owner, event.input.commandId);
      const retryable = event.evidence !== "unknown" && event.retryable;
      if (unreadHook) {
        // Hard Rule: manager-runtime never re-queues ephemeral unread deliveries.
        try { unreadHook.onReturned?.(retryable); } catch {}
        if (!retryable) {
          this.emitErrorAudit(agentId, "runtime", "input_delivery_returned", `Input responsibility returned (${event.evidence}): ${event.reason}`);
        }
        return;
      }
      if (retryable) {
        const retried = { ...original, preparedInput: { ...input, attemptId: randomUUID(), delivery: "next_turn" as const } };
        this.dispatch({ type: "queue_delivery", agentId, messages: [retried] }, owner);
      } else {
        this.emitErrorAudit(agentId, "runtime", "input_delivery_returned", `Input responsibility returned (${event.evidence}): ${event.reason}`);
      }
      return;
    }
    if (event.type === "command_queued") this.acknowledgePendingDelivery(owner, event.commandId);
    if (event.type === "command_accepted") {
      this.settlePendingDelivery(owner, event.commandId, "accepted");
      this.notifyCommandAccepted(agentId, owner, event.commandId);
    }
    if (event.type === "command_failed") {
      const inputFailure = event.scope === "input" || (event.scope !== "turn" && owner.pendingDeliverySpans.get(event.commandId)?.mode === "busy");
      this.handleFailedCommand({
        agentId,
        owner,
        commandId: event.commandId,
        inputFailure,
        retryable: event.error?.retryable === true,
        code: event.error?.code ?? "command_failed",
        detail: event.error?.message ?? "Command failed",
        shouldAbortRoot: (pending) => Boolean(pending && !sessionSuperseded && this.state.agents[agentId]?.status === "running"),
        stopSession: () => { void owner.session?.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS }); },
      });
    }
    const rootWork = (() => {
      switch (event.type) {
        case "turn_started":
          return { type: "turn_started" as const, turnId: event.turnId, commandIds: event.commandIds };
        case "work_heartbeat":
        case "assistant_reasoning_completed":
        case "assistant_message_completed":
          return { type: "turn_work" as const, turnId: event.turnId };
        case "tool_started":
          return { type: "turn_tool_started" as const, turnId: event.turnId, callId: event.callId };
        case "tool_finished":
          return { type: "turn_tool_finished" as const, turnId: event.turnId, callId: event.callId };
        case "compaction_started":
        case "compaction_finished":
        case "review_started":
        case "review_finished":
          return { type: "turn_work" as const, turnId: event.turnId };
        case "internal_progress":
          return event.turnId ? { type: "turn_work" as const, turnId: event.turnId } : null;
        default:
          return null;
      }
    })();
    if (rootWork) {
      const wasActive = this.state.agents[agentId]?.turnActive === true;
      this.dispatch({
        ...rootWork,
        agentId,
        sessionInstanceId: event.sessionInstanceId,
        nowMs: this.now(),
      }, owner);
      if (!wasActive && this.state.agents[agentId]?.turnActive && !owner.activeSpan) this.openTurn(owner);
    }
    const nativeSignal = (() => {
      switch (event.type) {
        case "turn_started":
          return { kind: "turn_started" as const, phase: "inference" as const, turnId: event.turnId };
        case "backend_turn_started":
          return {
            kind: "backend_turn_started" as const,
            phase: "inference" as const,
            turnId: event.turnId,
            backendTurnId: event.backendTurnId,
          };
        case "assistant_reasoning_completed":
          return { kind: "thinking" as const, phase: "inference" as const, turnId: event.turnId };
        case "assistant_message_completed":
          return { kind: "text" as const, phase: "inference" as const, turnId: event.turnId };
        case "work_heartbeat":
          return { kind: "internal_progress" as const, phase: "inference" as const, turnId: event.turnId };
        case "tool_started":
          return { kind: "tool_call" as const, phase: "tool" as const, turnId: event.turnId };
        case "tool_finished":
          return { kind: "tool_output" as const, phase: "inference" as const, turnId: event.turnId };
        case "compaction_started":
        case "compaction_finished":
        case "review_started":
        case "review_finished":
        case "internal_progress":
          return event.turnId
            ? { kind: "internal_progress" as const, phase: "inference" as const, turnId: event.turnId }
            : null;
        case "recovery":
          return event.turnId
            ? {
                kind: "recovery" as const,
                phase: event.stage === "retrying" ? "recovery" as const : "inference" as const,
                recoveryStage: event.stage,
                turnId: event.turnId,
              }
            : null;
        case "turn_completed":
          return { kind: "turn_end" as const, phase: "terminal" as const, turnId: event.turnId };
        default:
          return null;
      }
    })();
    if (nativeSignal) {
      this.dispatch({
        type: "runtime_signal",
        agentId,
        sessionInstanceId: event.sessionInstanceId,
        ...nativeSignal,
        nowMs: this.now(),
      }, owner);
    }
    if (event.type === "turn_completed") {
      for (const commandId of event.commandIds) {
        owner.inputDeliveries.delete(commandId);
        this.clearCommandHooks(owner, commandId);
      }
      const marker = this.nonCleanEndMarker.get(agentId);
      const ok = event.result.outcome !== "failed" && marker === undefined;
      const sessionState = owner.session?.snapshot().state;
      const sessionClosing = sessionState === "stopping" || sessionState === "closed"
        || owner.superseded || owner.discardEvents || this.state.agents[agentId]?.resetting === true;
      try {
        this.opts.onTurnCompleted?.({ agentId, ok, sessionClosing });
      } catch {
        // Post-turn hook must never disrupt runtime event processing.
      }
      this.logSessionEnded(agentId, "turn_end");
      this.nonCleanEndMarker.delete(agentId);
      const completionEvent: Extract<ManagerEvent, { type: "turn_completed" }> = marker !== undefined
        ? {
            type: "turn_completed",
            agentId,
            sessionInstanceId: event.sessionInstanceId,
            nowMs: this.now(),
            turnId: event.turnId,
            endReason: "errored",
            terminationCause: marker.cause,
            errorDetail: marker.detail,
          }
        : {
            type: "turn_completed",
            agentId,
            sessionInstanceId: event.sessionInstanceId,
            nowMs: this.now(),
            turnId: event.turnId,
          };
      if (this.pendingRuntimeConfigUpdates.has(agentId) && this.sessions.get(agentId) === owner.session) {
        const isCurrentOwner = () =>
          !this.shuttingDown
          && !owner.torndown
          && !owner.superseded
          && owner.session !== null
          && this.sessions.get(agentId) === owner.session;
        void this.convergeRuntimeConfig(agentId, false).then((result) => {
          if (!isCurrentOwner()) return;
          if (result === "saved_for_start") this.markResetting(agentId);
          this.dispatch(completionEvent, owner);
          if (result === "saved_for_start" && owner.session) {
            void this.restartForRuntimeConfig(agentId, owner.session);
          }
        }).catch((error) => {
          this.log.error("runtime config convergence failed", { agentId, error: String(error) });
          if (!isCurrentOwner()) return;
          this.markResetting(agentId);
          this.dispatch(completionEvent, owner);
          if (owner.session) void this.restartForRuntimeConfig(agentId, owner.session);
        });
        return;
      }
      this.dispatch(completionEvent, owner);
    }
  }
}
