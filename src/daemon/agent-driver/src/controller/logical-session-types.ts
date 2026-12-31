import type {
  AgentDriverError,
  AgentDriverHost,
  AgentEvent,
  AgentMessage,
  AgentSessionResult,
  AgentSessionSnapshot,
  BackendCapabilities,
  BackendId,
  CapabilitiesOf,
  ConfigOf,
  DeliveryReceipt,
  ExecutionOutcome,
  HostCleanupResult,
  InputReference,
  InputReturnEvidence,
  JsonObject,
  JsonValue,
  ModelObservation,
  PreparedExecutionResource,
  RuntimeConfigurationObservation,
  SessionAcquisition,
  SessionActivityObservation,
} from "../contract.js";
import type {
  AdapterEvent,
  BackendAdapter,
  LaneAdmission,
  RuntimeLane,
} from "../internal/adapter.js";
import {
  DEFAULT_DAEMON_GRACE_MS,
  DEFAULT_MAX_RECOVERY_EXTENSIONS,
  DEFAULT_NATIVE_IDLE_TIMEOUT_MS,
  DEFAULT_RECOVERY_GRACE_MS,
} from "../internal/adapter.js";
import { scrubDriverError, scrubDriverErrorMessage } from "../internal/errors.js";
import type { BufferedEventQueue } from "./event-queue.js";

export type SessionState = AgentSessionSnapshot["state"];

export type LaneStopSettlement =
  | { status: "stopped"; forced: boolean }
  | { status: "failed"; forced: boolean; error: AgentDriverError }
  | { status: "timed_out"; forced: true; error: AgentDriverError };

export interface QueuedCommand {
  message: AgentMessage;
  reason: "unsafe_boundary" | "runtime_busy" | "waiting_for_message";
  queuedAt: number;
}

export interface CommandRecord {
  method: "start" | "send";
  canonical: string;
  promise: Promise<DeliveryReceipt>;
  message: AgentMessage;
  attemptId: string;
  ordinal: number;
  admitted: boolean;
  returned: boolean;
  retryableFailure: boolean;
  pendingReturn?: { evidence: InputReturnEvidence; reason: string; retryable: boolean };
  observations: Set<"native_ack" | "user_message" | "conversation">;
}

export interface SafeBoundaryDelivery {
  items: QueuedCommand[];
  activeTurn: { turnId: string; commandIds: string[] };
  finalized: boolean;
}

export interface SteeringDelivery {
  message: AgentMessage;
  activeTurn: ActiveTurn;
  finalized: boolean;
  failure?: AgentDriverError;
  resolve(receipt: DeliveryReceipt): void;
  cancel(error: AgentDriverError): void;
  cancellation: Promise<never>;
}

export interface TurnAdmission {
  messages: AgentMessage[];
  turnId: string;
  delivery: "prompt" | "steer";
  finalized: boolean;
  accepted: boolean;
  pendingEvents: Array<{
    event: AdapterEvent;
    physicalOwner: RuntimeLane;
    generation: number;
  }>;
}

export interface SemanticAssembler {
  chunks: string[];
  bytes: number;
  truncated: boolean;
}

export interface ActiveTurn {
  turnId: string;
  commandIds: string[];
  terminalOwner?: string;
  pendingMessage: SemanticAssembler;
  pendingReasoning: SemanticAssembler;
  lastWorkHeartbeatAt: number | null;
  outcome?: ExecutionOutcome;
  stopReason?: string;
}

export interface ClosedLaneTombstone {
  sessionInstanceId: string;
  localTurnId: string;
  commandIds: string[];
  terminalOwner?: string;
  physicalOwner: RuntimeLane;
  generation: number;
  state: "closed" | "reopened_after_terminal";
}

export interface LogicalSessionLaunch {
  workingDirectory: string;
  instructions: string;
  instructionDelivery?: "workspace_file" | "append_only";
  resumeSessionId?: string;
  launchId: string;
  streamDeltas?: boolean;
  interactivePermissions?: boolean;
}

export interface LogicalSessionOps {
  onAdapterEvent(event: AdapterEvent, physicalOwner: RuntimeLane, generation: number): void;
  reopenClosedLaneForWork(event: AdapterEvent, physicalOwner: RuntimeLane, generation: number): string | undefined;
  sendLane(text: string, mode: "busy" | "idle", messages?: readonly AgentMessage[]): Promise<LaneAdmission>;
  acceptTurnAdmission(admission: TurnAdmission, laneAdmission: LaneAdmission): void;
  enqueueLaneAdmission<T>(operation: () => Promise<T>): Promise<T>;
  queueCommand(
    message: AgentMessage,
    reason: QueuedCommand["reason"],
    nextState?: SessionState,
  ): DeliveryReceipt;
  completeTurn(
    sessionId?: string,
    physicalOwner?: RuntimeLane | null,
    generation?: number,
    terminalOwner?: string,
  ): void;
  startNextQueued(): Promise<void>;
  flushSafeBoundaryQueue(): Promise<void>;
  finish(
    buildResult: (cleanup: HostCleanupResult) => AgentSessionResult,
    releaseReason: Parameters<PreparedExecutionResource["release"]>[0]["reason"],
  ): Promise<void>;
}

export interface LogicalSessionContext<Specs, Id extends BackendId<Specs>> {
  readonly backend: Id;
  readonly config: ConfigOf<Specs, Id>;
  readonly launch: LogicalSessionLaunch;
  readonly adapter: BackendAdapter<Id, ConfigOf<Specs, Id>>;
  readonly capabilities: CapabilitiesOf<Specs, Id>;
  readonly behavior: BackendCapabilities;
  readonly host: AgentDriverHost;
  readonly prepared: PreparedExecutionResource;
  readonly hostReleaseTimeoutMs: number;
  readonly transientStartRetryDelaysMs?: readonly number[];
  readonly sessionInstanceId: string;
  readonly turnSilence: AgentSessionSnapshot["diagnostics"]["turnSilence"];
  readonly eventQueue: BufferedEventQueue<AgentEvent<Specs, Id>>;
  readonly resolveClosed: (result: AgentSessionResult) => void;
  readonly ops: LogicalSessionOps;

  readonly queued: QueuedCommand[];
  readonly commands: Map<string, CommandRecord>;
  readonly latestCommands: Map<string, CommandRecord>;
  readonly commandAdmittedAt: Map<string, number>;
  readonly outstandingToolCallIds: Set<string>;
  readonly steeringDeliveries: Set<SteeringDelivery>;
  readonly pendingSteers: SteeringDelivery[];

  state: SessionState;
  activity?: SessionActivityObservation;
  sessionMessage: SemanticAssembler;
  sessionReasoning: SemanticAssembler;
  sessionContentTimer?: ReturnType<typeof setTimeout>;
  backendSessionId?: string;
  acquisition?: SessionAcquisition;
  configuration?: RuntimeConfigurationObservation;
  observedModel?: ModelObservation & { readonly observedAt: number };
  lane: RuntimeLane | null;
  activeTurn?: ActiveTurn;
  commandOrdinal: number;
  startedAdmitted: boolean;
  eventSequence: number;
  terminalResult?: AgentSessionResult;
  finishing: boolean;
  finishPromise?: Promise<void>;
  turnError?: AgentDriverError;
  interruptedTurnId?: string;
  processTurnEnded: boolean;
  preparingTurn: boolean;
  retiringLane: RuntimeLane | null;
  openAbort?: AbortController;
  cancelStartRetry?: () => void;
  laneCleanupFailure?: Extract<HostCleanupResult, { status: "failed" | "timed_out" }>;
  stopRequestId?: string;
  anonymousOutstandingToolUses: number;
  toolLifecycleMismatchCount: number;
  compacting: boolean;
  reviewing: boolean;
  pendingSteerFlushTurn?: ActiveTurn;
  laneAdmissionTail: Promise<void>;
  laneAdmissionPending: number;
  /**
   * Whether a safe-boundary backend may accept queued steering now.
   *
   * A valid tool start closes the latch. The next valid tool output reopens it,
   * even when other concurrent tool calls remain outstanding. This models the
   * serialized provider boundary instead of waiting for global tool quiescence.
   */
  toolBoundaryOpen: boolean;
  toolBoundaryFlushDisabled: boolean;
  safeBoundaryFlush?: Promise<void>;
  safeBoundaryDelivery?: SafeBoundaryDelivery;
  settingsUpdateTail: Promise<void>;
  settingsUpdatePending: boolean;
  turnAdmission?: TurnAdmission;
  instructionsMaterialized: boolean;
  lifecycleGeneration: number;
  closedLaneTombstone?: ClosedLaneTombstone;
  physicalOpenCount: number;
  turnCount: number;
  commandAdmissionCount: number;
  commandAdmissionLatencyTotalMs: number;
  queueDwellCount: number;
  queueDwellTotalMs: number;
  sseReconnectCount: number;
  resumeOutcome: AgentSessionSnapshot["diagnostics"]["metrics"]["resumeOutcome"];
}

const SEMANTIC_ASSEMBLER_MAX_BYTES = 1_048_576;
export const WORK_HEARTBEAT_MIN_INTERVAL_MS = 1_000;
const QUEUED_BATCH_MAX_BYTES = 64 * 1024;
export const QUEUED_BATCH_SEPARATOR = "\n\n";
const QUEUED_BATCH_SEPARATOR_BYTES = Buffer.byteLength(QUEUED_BATCH_SEPARATOR, "utf8");

export function isTurnBoundaryBeforeAcceptanceCode(code: string): boolean {
  return code === "turn_completed_before_command_acceptance"
    || code === "turn_closed_before_command_acceptance";
}

export function emptySemanticAssembler(): SemanticAssembler {
  return { chunks: [], bytes: 0, truncated: false };
}

function utf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    let end = mid;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    if (Buffer.byteLength(text.slice(0, end), "utf8") <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), "utf8") > maxBytes) end -= 1;
  return text.slice(0, end);
}

export function appendSemanticFragment(buffer: SemanticAssembler, text: string): void {
  if (text.length === 0 || buffer.truncated) return;
  const remaining = SEMANTIC_ASSEMBLER_MAX_BYTES - buffer.bytes;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= remaining) {
    buffer.chunks.push(text);
    buffer.bytes += bytes;
    return;
  }
  const prefix = utf8Prefix(text, remaining);
  if (prefix.length > 0) {
    buffer.chunks.push(prefix);
    buffer.bytes += Buffer.byteLength(prefix, "utf8");
  }
  buffer.truncated = true;
}

export function finishSemanticAssembler(buffer: SemanticAssembler): { text: string; truncated: boolean } {
  return { text: buffer.chunks.join(""), truncated: buffer.truncated };
}

export function boundedSemanticCompletion(text: string): { text: string; truncated: boolean } {
  const buffer = emptySemanticAssembler();
  appendSemanticFragment(buffer, text);
  return finishSemanticAssembler(buffer);
}

export function driverError(
  category: AgentDriverError["category"],
  code: string,
  message: string,
  retryable = false,
  details?: JsonObject,
): AgentDriverError {
  const base: AgentDriverError = {
    category,
    code,
    message: scrubDriverErrorMessage(message),
    retryable,
    ...(details ? { details } : {}),
  };
  return details ? scrubDriverError(base) : base;
}

export class StructuredLaneAdmissionError extends Error {
  constructor(
    readonly code: "reset_required" | "incompatible_configuration" | "authentication_required" | "runtime_busy",
    message: string,
  ) {
    super(message);
  }
}

export class TransientStartFailureError extends Error {}

export class SpawnStartFailureError extends Error {
  constructor(
    message: string,
    readonly details: JsonObject,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export function jsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return String(value);
  }
}

export function inputReferences(messages: readonly AgentMessage[]): InputReference[] {
  return messages.map((message) => ({ commandId: message.id, attemptId: message.attemptId ?? message.id }));
}

export function toolCallId(rawCallId?: string): string | undefined {
  const callId = rawCallId?.trim();
  return callId && callId.length <= 1_024 ? callId : undefined;
}

export function metricNow(host: AgentDriverHost): number {
  const now = host.now();
  return Number.isFinite(now) && now >= 0 ? now : 0;
}

export function metricValue(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

export function buildTurnSilence(
  declaredSilence: BackendAdapter<string, unknown>["execution"]["turnSilence"],
): AgentSessionSnapshot["diagnostics"]["turnSilence"] {
  const nativeIdleTimeoutMs = declaredSilence?.nativeIdleTimeoutMs ?? DEFAULT_NATIVE_IDLE_TIMEOUT_MS;
  const daemonGraceMs = declaredSilence?.daemonGraceMs ?? DEFAULT_DAEMON_GRACE_MS;
  const recoveryGraceMs = declaredSilence?.recoveryGraceMs ?? DEFAULT_RECOVERY_GRACE_MS;
  const maxRecoveryExtensions = declaredSilence?.maxRecoveryExtensions ?? DEFAULT_MAX_RECOVERY_EXTENSIONS;
  return {
    nativeIdleTimeoutMs,
    daemonGraceMs,
    recoveryGraceMs,
    maxRecoveryExtensions,
    normalBudgetMs: nativeIdleTimeoutMs + daemonGraceMs,
  };
}

export function takeBatch<T>(
  queue: T[],
  getMessage: (entry: T) => AgentMessage,
  opts: { stopAtNextTurn?: boolean; predicate?: (entry: T) => boolean } = {},
): T[] {
  const batch: T[] = [];
  let totalBytes = 0;
  while (queue.length > 0) {
    const next = queue[0]!;
    if (opts.predicate && !opts.predicate(next)) break;
    const message = getMessage(next);
    if (opts.stopAtNextTurn && message.delivery === "next_turn") break;
    const nextBytes = Buffer.byteLength(message.text, "utf8");
    const projected = batch.length === 0
      ? nextBytes
      : totalBytes + QUEUED_BATCH_SEPARATOR_BYTES + nextBytes;
    if (batch.length > 0 && projected > QUEUED_BATCH_MAX_BYTES) break;
    queue.shift();
    batch.push(next);
    totalBytes = projected;
  }
  return batch;
}
