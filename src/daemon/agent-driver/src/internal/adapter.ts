import type {
  BackendInstallMethod,
  BackendUpdateCapability,
  BuiltinBackendId,
  ClaudeConfig,
  CodexConfig,
  CursorConfig,
  GrokConfig,
  OpenCodeConfig,
  PiConfig,
  QoderConfig, CopilotConfig, CursorSdkConfig, PiDurableConfig,
  InputReference, InputReturnEvidence, ExecutionOutcome, EventAttribution, SessionAcquisition, RuntimeConfigurationObservation, ModelObservation,
  PreparedExecutionResource,
  JsonValue,
  RuntimeReasoningCatalog,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
  RecentContextDiscoveryData,
  RecentContextDiscoveryRequest,
  SessionActivityObservation,
  AgentInteractiveInputRequest,
  AgentInteractiveInputResponse,
  AgentDriverError,
  ModelDiscoveryError,
  JsonObject,
} from "../contract.js";
import type { ProviderQuotaObservation, TokenUsageDelta, TokenUsageIdentity, TokenUsageModelDelta } from "../contract.js";

export type BackendConfig = ClaudeConfig | CodexConfig | CursorConfig | GrokConfig | OpenCodeConfig | PiConfig | QoderConfig | CopilotConfig | CursorSdkConfig | PiDurableConfig;

export type WellKnownTransportKind =
  | "stdio_stream"
  | "stdio_rpc"
  | "http_sse"
  | "in_process_sdk"
  | "one_shot_cli";

export interface AdapterTransport {
  readonly kind: WellKnownTransportKind | (string & {});
  readonly protocol: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export type TerminalOwnership =
  | "transport_request"
  | "vendor_message"
  | "prompt_invocation"
  | "lane_generation";

export interface BackendExecution {
  readonly lifetime: "session" | "turn";
  readonly transport: AdapterTransport;
  readonly wakeStart: "immediate" | "deferred";
  readonly terminalOwnership: TerminalOwnership;
  readonly turnSilence?: {
    readonly nativeIdleTimeoutMs: number;
    readonly daemonGraceMs: number;
    readonly recoveryGraceMs: number;
    readonly maxRecoveryExtensions: number;
  };
}

export const DEFAULT_NATIVE_IDLE_TIMEOUT_MS = 300_000;
export const DEFAULT_DAEMON_GRACE_MS = 60_000;
export const DEFAULT_RECOVERY_GRACE_MS = 60_000;
export const DEFAULT_MAX_RECOVERY_EXTENSIONS = 1;

export type InputMode = "busy" | "idle";
export interface EncodeMessageOptions { mode?: InputMode; inputs?: readonly InputReference[] }

export type AdapterEvent = AdapterEventPayload & { readonly attribution?: EventAttribution };
type AdapterEventPayload =
  | { kind: "session_activity"; observation: SessionActivityObservation }
  | { kind: "model_observed"; observation: ModelObservation }
  | { kind: "session_init"; sessionId: string; acquisition?: SessionAcquisition }
  | { kind: "configuration_observed"; observation: RuntimeConfigurationObservation }
  | { kind: "input_observed"; inputs: readonly InputReference[]; evidence: "native_ack" | "user_message" | "conversation" }
  | { kind: "input_returned"; inputs: readonly InputReference[]; evidence: InputReturnEvidence; reason: string; retryable?: boolean }
  | { kind: "assistant_reasoning_delta"; text: string }
  | { kind: "assistant_reasoning_completed"; text: string }
  | { kind: "assistant_message_delta"; text: string }
  | { kind: "assistant_message_completed"; text: string }
  | { kind: "tool_call"; callId?: string; name: string; input: unknown }
  | { kind: "tool_output"; callId?: string; name: string; outcome?: ExecutionOutcome; output?: unknown }
  | { kind: "compaction_started" }
  | { kind: "compaction_finished" }
  | { kind: "review_started" }
  | { kind: "review_finished" }
  | { kind: "input_requested"; request: AgentInteractiveInputRequest }
  | { kind: "input_resolved"; requestId: string }
  | { kind: "internal_progress"; source?: string; itemType?: string; payloadBytes?: number }
  | { kind: "runtime_diagnostic"; severity?: string; source?: string; message: string }
  | { kind: "runtime_recovery"; stage: "retrying" | "recovered"; source?: string }
  | { kind: "runtime_metric"; name: "sse_reconnect"; increment: 1 }
  | { kind: "turn_owner"; receipt: string; nativeTurnId?: string }
  | { kind: "turn_end"; sessionId?: string; turnOwner?: string; pendingContent?: "discard"; outcome?: ExecutionOutcome; stopReason?: string }
  | {
      kind: "error";
      code?: string;
      message: string;
      category?: AgentDriverError["category"];
      retryable?: boolean;
      details?: JsonObject;
      scope?: "input" | "operation" | "turn" | "session" | "diagnostic";
      inputs?: readonly InputReference[];
    }
  | { kind: "telemetry"; name: "token_usage"; source: string; usage: TokenUsageDelta; model?: string | null; byModel?: readonly TokenUsageModelDelta[]; identity?: TokenUsageIdentity }
  | { kind: "telemetry"; name: "token_usage_status"; source: string; status: "available" | "unavailable" }
  | { kind: "telemetry"; name: "context_usage"; source: string; used: number; limit?: number | null }
  | { kind: "telemetry"; name: "rate_limits"; source: string; quota: ProviderQuotaObservation };

export interface LaneStartInput {
  readonly text: string;
  readonly sessionId?: string;
  readonly terminalOwner?: string;
  readonly inputs?: readonly InputReference[];
}

export interface LaneSendInput extends LaneStartInput {
  readonly mode: InputMode;
}

export type LaneAdmission =
  | { readonly ok: true; readonly acceptedAs: "prompt" | "steer"; readonly receipt: string }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly error?: string;
      readonly details?: JsonObject;
      readonly retryable?: boolean;
    };

export interface LaneInterruptInput {
  readonly requestId?: string;
  readonly reason?: string;
}

export interface LaneStopInput {
  readonly reason?: string;
  readonly signal?: "SIGTERM" | "SIGINT" | "SIGKILL";
  readonly forceAfterMs?: number;
}

export interface RuntimeLaneExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly reason: "requested" | "runtime_exit";
}

export interface RuntimeLaneEventMap {
  readonly runtime_event: AdapterEvent;
  readonly stderr: string;
  readonly error: unknown;
  readonly exit: RuntimeLaneExit;
}

export interface RuntimeLane {
  readonly currentSessionId: string | null;
  start(input: LaneStartInput): Promise<LaneAdmission>;
  send(input: LaneSendInput): Promise<LaneAdmission>;
  interrupt(input: LaneInterruptInput): Promise<boolean>;
  respondToInput?(input: AgentInteractiveInputResponse): Promise<boolean>;
  updateSettings?(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult>;
  stop(input: LaneStopInput): Promise<void>;
  on<K extends keyof RuntimeLaneEventMap>(
    event: K,
    listener: (value: RuntimeLaneEventMap[K]) => void,
  ): void;
}

export interface RuntimeLaneOpenOptions {
  readonly onRawStdoutLine?: (line: string) => void;
}

export interface AdapterRuntimeContext {
  agentId: string;
  serverId: string;
  computerId: string;
  computerName: string;
  hostname: string;
  os: string;
  daemonVersion: string;
  workspacePath: string;
}

export interface AdapterLaunchConfig<Config = BackendConfig> {
  sessionId?: string;
  runtimeConfig?: Config;
  description?: string;
  runtimeContext?: AdapterRuntimeContext;
  agentName?: string;
  agentDiscriminator?: string;
  agentHandle?: string;
  ownerHandle?: string;
}

export interface AdapterLaunchContext<Id extends string = BuiltinBackendId, Config = BackendConfig> {
  inputs?: readonly InputReference[];
  backend: Id;
  agentId: string;
  launchId: string;
  workingDirectory: string;
  standingPrompt: string;
  instructionDelivery?: "workspace_file" | "append_only";
  interactivePermissions?: boolean;
  prompt: string;
  prepared: PreparedExecutionResource;
  config: AdapterLaunchConfig<Config>;
  readonly abortSignal?: AbortSignal;
}

interface ProcessOutputStream {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

export interface SpawnedProcessHandle {
  readonly stdout?: ProcessOutputStream | null;
  readonly stderr?: ProcessOutputStream | null;
  readonly stdin?: {
    readonly destroyed?: boolean;
    readonly writable?: boolean;
    readonly writableEnded?: boolean;
    write(chunk: string): unknown;
    on?(event: "error", listener: (error: unknown) => void): unknown;
  } | null;
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  kill(signal?: "SIGTERM" | "SIGINT" | "SIGKILL"): boolean;
  on(event: "error", listener: (error: unknown) => void): unknown;
  on(event: "exit" | "close", listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface SpawnedProcess { process: SpawnedProcessHandle }
export interface ProbeResult {
  status: "healthy" | "unhealthy";
  version?: string;
  lastError?: string;
  lastErrorDetail?: string;
  reasoning?: RuntimeReasoningCatalog;
  modelDiscoveryError?: ModelDiscoveryError;
  installMethod?: BackendInstallMethod;
  updateCapability?: BackendUpdateCapability;
}

export interface VendorSessionHandle {
  prompt(text: string): void | Promise<void>;
  steer(text: string): void | Promise<void>;
  abort?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
  readonly isStreaming?: boolean;
}

export interface BackendAdapter<Id extends string = BuiltinBackendId, Config = BackendConfig> {
  readonly modelCatalogOrigin?: "native_report" | "adapter_suggestions";
  readonly id: Id;
  readonly instructionDelivery:
    | { readonly kind: "native" }
    | { readonly kind: "workspace_file"; readonly canonical: string; readonly aliases: readonly string[] };
  readonly nativeAppendPrompt?: boolean;
  readonly execution: BackendExecution;
  probe(
    command?: string,
    includeModels?: boolean,
    options?: { readonly env?: Readonly<Record<string, string | undefined>> },
  ): ProbeResult | Promise<ProbeResult>;
  discoverRecentContext?(input: RecentContextDiscoveryRequest): Promise<RecentContextDiscoveryData>;
  openLane(
    ctx: AdapterLaunchContext<Id, Config>,
    options?: RuntimeLaneOpenOptions,
  ): Promise<RuntimeLane>;
  /** Binds a logical turn to an authoritative vendor/transport invocation. */
  beginTurn?(): string;
}
