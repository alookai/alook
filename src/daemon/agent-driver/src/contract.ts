export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export type JsonObject = { readonly [key: string]: JsonValue };

export type BuiltinBackendId = "claude" | "codex-app" | "codex-cli" | "cursor" | "devin" | "grok" | "opencode" | "pi" | "agy" | "qoder" | "copilot" | "cursor-sdk" | "pi-durable";
export type BackendInstallMethod = "npm" | "pnpm" | "brew" | "native" | "app_managed" | "unknown";
export type BackendUpdateCapability = "supported" | "manual" | "app_managed";
export type ReasoningEffort =
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | (string & Record<never, never>);

export type RuntimeSettingsUpdate = {
  readonly reasoningEffort: ReasoningEffort | null;
  readonly model?: string | null;
};

export type RuntimeSettingsUpdateResult =
  | { readonly status: "applied"; readonly observed: RuntimeSettingsUpdate }
  | { readonly status: "acknowledged"; readonly effective: "current" | "next_turn" | "unknown" }
  | { readonly status: "unsupported"; readonly error?: AgentDriverError }
  | { readonly status: "failed"; readonly error: AgentDriverError };

export type RuntimeReasoningCatalog = {
  readonly catalogOrigin?: "native_report" | "adapter_suggestions";
  readonly updateMode: "live_next_turn" | "context_preserving_restart" | "unsupported";
  readonly defaultModelId?: string;
  readonly models: readonly {
    readonly id: string;
    readonly displayName?: string;
    readonly supportedReasoningEfforts: readonly {
      readonly value: ReasoningEffort;
      readonly description?: string;
    }[];
    readonly defaultReasoningEffort?: ReasoningEffort;
  }[];
};

export type ModelSelection =
  | { readonly kind: "default" }
  | { readonly kind: "named"; readonly name: string }
  | { readonly kind: "custom"; readonly name: string };

export type DefaultProvider = { readonly kind: "default" };
export type ClaudeProvider =
  | DefaultProvider
  | { readonly kind: "custom_endpoint"; readonly apiUrl: string; readonly apiKey: string };
export type PiProvider =
  | DefaultProvider
  | {
      readonly kind: "builtin";
      readonly providerId: "google" | "openai" | "openrouter" | (string & {});
      readonly apiKey: string;
    };

export interface BaseBackendConfig {
  readonly command?: string;
  readonly environment?: Readonly<Record<string, string>>;
}

export interface ClaudeConfig extends BaseBackendConfig {
  readonly model: ModelSelection;
  readonly provider: ClaudeProvider;
  readonly reasoningEffort?: ReasoningEffort;
  readonly mode: "default" | "fast";
  readonly disallowedTools?: string;
}

export interface CodexConfig extends BaseBackendConfig {
  readonly model: ModelSelection;
  readonly reasoningEffort?: ReasoningEffort;
  readonly mode: "default" | "fast";
}

export interface ModelBackendConfig extends BaseBackendConfig {
  readonly model: ModelSelection;
}

export interface AgyConfig extends ModelBackendConfig {
  readonly reasoningEffort?: ReasoningEffort;
}
export type CursorConfig = ModelBackendConfig;
export interface DevinConfig extends ModelBackendConfig {
  readonly reasoningEffort?: ReasoningEffort;
}
export interface GrokConfig extends ModelBackendConfig {
  readonly reasoningEffort?: ReasoningEffort;
}
export type OpenCodeConfig = ModelBackendConfig;
export interface QoderConfig extends ModelBackendConfig { readonly reasoningEffort?: ReasoningEffort }
export interface CopilotConfig extends ModelBackendConfig { readonly reasoningEffort?: ReasoningEffort }
export interface CursorSdkConfig extends Omit<ModelBackendConfig, "command"> { readonly reasoningEffort?: ReasoningEffort }

export interface PiConfig extends Omit<BaseBackendConfig, "command"> {
  readonly model: ModelSelection;
  readonly provider: PiProvider;
  readonly reasoningEffort?: ReasoningEffort;
}
export type PiDurableConfig = PiConfig;

export interface BackendCapabilities {
  readonly modelSelection: "launchable" | "suggestion_only" | "unsupported";
  readonly providerConfiguration: boolean;
  readonly reasoningEffort: boolean;
  readonly fastMode: boolean;
  readonly disallowedTools: boolean;
  readonly commandOverride: boolean;
  readonly resume: "by_id" | "none";
  readonly sessionLifetime: "persistent" | "per_turn";
  readonly midTurnDelivery: "steer" | "safe_boundary_queue" | "next_turn_queue";
  readonly interrupt: boolean;
}

export type FixedCapabilities<
  Provider extends boolean,
  Reasoning extends boolean,
  Fast extends boolean,
  Tools extends boolean,
  Command extends boolean,
  Delivery extends BackendCapabilities["midTurnDelivery"],
  Lifetime extends BackendCapabilities["sessionLifetime"],
> = BackendCapabilities & {
  readonly modelSelection: "launchable";
  readonly providerConfiguration: Provider;
  readonly reasoningEffort: Reasoning;
  readonly fastMode: Fast;
  readonly disallowedTools: Tools;
  readonly commandOverride: Command;
  readonly resume: "by_id";
  readonly sessionLifetime: Lifetime;
  readonly midTurnDelivery: Delivery;
  readonly interrupt: true;
};

export type AgyCapabilities = FixedCapabilities<false, true, false, false, true, "steer", "persistent">;
export type ClaudeCapabilities = FixedCapabilities<true, true, true, true, true, "steer", "persistent">;
export type CodexCapabilities = FixedCapabilities<false, true, true, false, true, "steer", "persistent">;
export type CursorCapabilities = FixedCapabilities<false, false, false, false, true, "steer", "persistent">;
export type DevinCapabilities = FixedCapabilities<false, true, false, false, true, "safe_boundary_queue", "persistent">;
export type GrokCapabilities = FixedCapabilities<false, true, false, false, true, "safe_boundary_queue", "persistent">;
export type OpenCodeCapabilities = FixedCapabilities<false, false, false, false, true, "steer", "persistent">;
export type PiCapabilities = FixedCapabilities<true, true, false, false, false, "steer", "persistent">;
export type QoderCapabilities = FixedCapabilities<false, true, false, false, true, "steer", "persistent">;
export type CopilotCapabilities = FixedCapabilities<false, true, false, false, true, "steer", "persistent">;
export type CursorSdkCapabilities = FixedCapabilities<false, true, false, false, false, "steer", "persistent">;
export type PiDurableCapabilities = PiCapabilities;

export interface BackendExtensionSpec<Input, Output> {
  readonly input: Input;
  readonly output: Output;
}

export interface BackendTypeSpec<Config, Capabilities, Extensions, ExtraEvent> {
  readonly config: Config;
  readonly capabilities: Capabilities;
  readonly extensions: Extensions;
  readonly extraEvent: ExtraEvent;
}

export interface BuiltinBackendSpecs {
  readonly qoder: BackendTypeSpec<QoderConfig, QoderCapabilities, {}, never>;
  readonly copilot: BackendTypeSpec<CopilotConfig, CopilotCapabilities, {}, never>;
  readonly "cursor-sdk": BackendTypeSpec<CursorSdkConfig, CursorSdkCapabilities, {}, never>;
  readonly "pi-durable": BackendTypeSpec<PiDurableConfig, PiDurableCapabilities, {}, never>;
  readonly agy: BackendTypeSpec<AgyConfig, AgyCapabilities, {}, never>;
  readonly claude: BackendTypeSpec<ClaudeConfig, ClaudeCapabilities, {}, never>;
  readonly "codex-app": BackendTypeSpec<CodexConfig, CodexCapabilities, {}, never>;
  readonly "codex-cli": BackendTypeSpec<CodexConfig, CodexCapabilities, {}, never>;
  readonly cursor: BackendTypeSpec<CursorConfig, CursorCapabilities, {}, never>;
  readonly devin: BackendTypeSpec<DevinConfig, DevinCapabilities, {}, never>;
  readonly grok: BackendTypeSpec<GrokConfig, GrokCapabilities, {}, never>;
  readonly opencode: BackendTypeSpec<OpenCodeConfig, OpenCodeCapabilities, {}, never>;
  readonly pi: BackendTypeSpec<PiConfig, PiCapabilities, {}, never>;
}

export type BackendId<Specs> = Extract<keyof Specs, string>;
export type ConfigOf<Specs, Id extends BackendId<Specs>> =
  Specs[Id] extends BackendTypeSpec<infer Config, infer _Caps, infer _Extensions, infer _Event>
    ? Config
    : never;
export type CapabilitiesOf<Specs, Id extends BackendId<Specs>> =
  Specs[Id] extends BackendTypeSpec<infer _Config, infer Caps, infer _Extensions, infer _Event>
    ? Caps
    : never;
export type ExtensionsOf<Specs, Id extends BackendId<Specs>> =
  Specs[Id] extends BackendTypeSpec<infer _Config, infer _Caps, infer Extensions, infer _Event>
    ? Extensions
    : never;
export type ExtraEventOf<Specs, Id extends BackendId<Specs>> =
  Specs[Id] extends BackendTypeSpec<infer _Config, infer _Caps, infer _Extensions, infer Event>
    ? Event
    : never;

export interface AgentInstructions {
  readonly format: "markdown";
  readonly content: string;
  readonly delivery?: "workspace_file" | "append_only";
}

export interface AgentLaunchContext {
  readonly workingDirectory: string;
  readonly instructions: AgentInstructions;
  readonly resumeSessionId?: string;
  readonly launchId: string;
  readonly streamDeltas?: boolean;
  readonly interactivePermissions?: boolean;
}

export interface AgentInteractiveOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | "default";
}

export interface AgentInteractiveInputRequest {
  readonly requestId: string;
  readonly kind: "approval" | "question" | "plan";
  readonly title: string;
  readonly description?: string;
  readonly toolName?: string;
  readonly target?: string;
  readonly options: readonly AgentInteractiveOption[];
  readonly allowFreeText?: boolean;
}

export interface AgentInteractiveInputResponse {
  readonly requestId: string;
  readonly optionId?: string;
  readonly text?: string;
  readonly approved?: boolean;
}

export type AgentInteractiveInputResponseResult =
  | { readonly status: "accepted" }
  | { readonly status: "not_found" }
  | { readonly status: "unsupported" }
  | { readonly status: "closed" };

export interface InputReference {
  readonly commandId: string;
  readonly attemptId: string;
}

export type InputReturnEvidence = "not_submitted" | "explicitly_rejected" | "unknown";
export type ExecutionOutcome = "success" | "failed" | "interrupted" | "unknown";
export interface SessionActivityObservation {
  readonly status: "running" | "idle" | "unknown";
  readonly source: string;
}
export interface EventAttribution {
  readonly scope: "root" | "child" | "unknown" | "session";
  readonly agentId?: string;
  readonly parentCallId?: string;
  readonly nativeTurnId?: string;
}

export interface SessionAcquisition {
  readonly status: "created" | "resumed" | "unverified";
  readonly evidence: "native_api" | "native_protocol" | "history" | "none";
}

export interface RuntimeConfigurationObservation {
  readonly evidence: "observed" | "acknowledged" | "unverified" | "unsupported" | "refused";
  readonly effective: "current" | "next_turn" | "after_resume" | "unknown";
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort | null;
}

export interface ModelObservation {
  readonly model: string;
  readonly provider?: string;
  readonly source: "response" | "session" | "aggregate";
  readonly responseId?: string;
}

export interface AgentMessage {
  readonly id: string;
  readonly kind: "user" | "system" | "recovery";
  readonly text: string;
  readonly sequence?: number;
  readonly attemptId?: string;
  readonly delivery?: "auto" | "next_turn" | "steer_only";
}

export interface AgentDriverError {
  readonly category:
    | "runtime_unavailable"
    | "authentication"
    | "configuration"
    | "protocol"
    | "process"
    | "sdk"
    | "timeout"
    | "cancelled"
    | "buffer_overflow"
    | "internal";
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly details?: JsonObject;
}

export type OpenSessionResult<Specs, Id extends BackendId<Specs>> =
  | {
      readonly ok: true;
      readonly session: AgentSession<Specs, Id>;
      readonly capabilities: CapabilitiesOf<Specs, Id>;
    }
  | { readonly ok: false; readonly error: AgentDriverError };

export type DeliveryReceipt =
  | {
      readonly status: "accepted";
      readonly delivery: "prompt" | "steer";
      readonly commandId: string;
      readonly turnId: string;
    }
  | {
      readonly status: "queued";
      readonly reason: "unsafe_boundary" | "runtime_busy" | "waiting_for_message";
      readonly commandId: string;
    }
  | {
      readonly status: "skipped";
      readonly commandId: string;
    }
  | {
      readonly status: "rejected";
      readonly reason:
        | "closed"
        | "unsupported"
        | "invalid_input"
        | "runtime_unavailable"
        | "already_started"
        | "not_started"
        | "not_running"
        | "duplicate_conflict";
      readonly error?: AgentDriverError;
    };

export type InterruptResult =
  | { readonly status: "accepted"; readonly requestId: string; readonly turnId: string }
  | { readonly status: "not_running" }
  | { readonly status: "unsupported" }
  | { readonly status: "closed" }
  | { readonly status: "failed"; readonly error: AgentDriverError };

export interface StopInput {
  readonly reason: "owner_request" | "idle_timeout" | "stalled" | "shutdown" | "reset";
  readonly forceAfterMs: number;
}

export type StopReceipt =
  | { readonly status: "accepted"; readonly requestId: string }
  | { readonly status: "already_stopping"; readonly requestId: string }
  | { readonly status: "closed"; readonly result: AgentSessionResult }
  | { readonly status: "failed"; readonly error: AgentDriverError };

export type HostCleanupResult =
  | { readonly status: "not_acquired" }
  | { readonly status: "released" }
  | { readonly status: "failed"; readonly error: AgentDriverError }
  | { readonly status: "timed_out"; readonly error: AgentDriverError };

export type AgentSessionResult =
  | {
      readonly outcome: "stopped";
      readonly requested: true;
      readonly backendSessionId?: string;
      readonly exitCode?: number | null;
      readonly signal?: string | null;
      readonly cleanup: HostCleanupResult;
    }
  | {
      readonly outcome: "crashed";
      readonly requested: false;
      readonly backendSessionId?: string;
      readonly exitCode: number | null;
      readonly signal: string | null;
      readonly error?: AgentDriverError;
      readonly cleanup: HostCleanupResult;
    }
  | {
      readonly outcome: "failed_to_start";
      readonly requested: false;
      readonly error: AgentDriverError;
      readonly cleanup: HostCleanupResult;
    }
  | {
      readonly outcome: "forced";
      readonly requested: true;
      readonly backendSessionId?: string;
      readonly error: AgentDriverError;
      readonly cleanup: HostCleanupResult;
    };

export type AgentTurnResult = { readonly stopReason?: string } & (
  | { readonly outcome: "success"; readonly backendSessionId: string }
  | { readonly outcome: "interrupted"; readonly backendSessionId?: string }
  | { readonly outcome: "failed"; readonly backendSessionId?: string; readonly error: AgentDriverError }
  | { readonly outcome: "unknown"; readonly backendSessionId?: string }
);

export type TokenUsageIdentity = { readonly source: string; readonly index: number; readonly occurredAt: string };

export type TokenMetricDelta = number | null;

export interface TokenUsageDelta {
  readonly input: TokenMetricDelta;
  readonly output: TokenMetricDelta;
  readonly cache: TokenMetricDelta;
  readonly cacheRead?: TokenMetricDelta;
  readonly cacheWrite?: TokenMetricDelta;
}

export interface TokenUsageModelDelta {
  readonly model: string;
  readonly usage: TokenUsageDelta;
}

export type QuotaErrorCode =
  | "unavailable"
  | "unauthorized"
  | "network"
  | "provider_error"
  | "invalid_response";

export type QuotaProductIdentity =
  | { readonly kind: "reported"; readonly id: string; readonly displayName: string }
  | { readonly kind: "unknown"; readonly displayName: string };

export type QuotaModelIdentity =
  | { readonly kind: "reported"; readonly id: string }
  | { readonly kind: "not_applicable" }
  | { readonly kind: "unknown" };

export type QuotaWindowIdentity =
  | { readonly kind: "rolling"; readonly durationSeconds: number; readonly displayName: string }
  | { readonly kind: "calendar"; readonly period: "day" | "week" | "month"; readonly displayName: string }
  | {
      readonly kind: "provider_defined";
      readonly id: string;
      readonly durationSeconds?: number;
      readonly displayName: string;
    };

export interface QuotaLimit {
  readonly bucket: {
    readonly limitId: string;
    readonly product: QuotaProductIdentity;
    readonly model: QuotaModelIdentity;
    readonly window: QuotaWindowIdentity;
  };
  readonly usedPercent: number;
  readonly resetsAt?: string;
}

export type ProviderQuotaObservation =
  | {
      readonly status: "available";
      readonly sourceEpoch: string;
      readonly planName?: string;
      readonly freshForSeconds: number;
      readonly limits: readonly QuotaLimit[];
    }
  | {
      readonly status: "error";
      readonly sourceEpoch: string;
      readonly code: QuotaErrorCode;
      readonly retryable: boolean;
    };

export type CoreAgentEventPayload =
  | { readonly type: "session_activity"; readonly observation: SessionActivityObservation }
  | { readonly type: "model_observed"; readonly observation: ModelObservation; readonly attribution: EventAttribution; readonly turnId?: string }
  | { readonly type: "session_acquired"; readonly backendSessionId: string; readonly acquisition: SessionAcquisition }
  | { readonly type: "configuration_observed"; readonly observation: RuntimeConfigurationObservation }
  | { readonly type: "input_observed"; readonly input: InputReference; readonly evidence: "native_ack" | "user_message" | "conversation" }
  | { readonly type: "command_returned"; readonly input: InputReference; readonly message: AgentMessage; readonly ordinal: number; readonly evidence: InputReturnEvidence; readonly reason: string; readonly retryable: boolean }
  | { readonly type: "activity"; readonly attribution: EventAttribution; readonly kind: string; readonly text?: string; readonly truncated?: boolean; readonly callId?: string; readonly name?: string; readonly input?: JsonValue; readonly outcome?: ExecutionOutcome; readonly output?: JsonValue }
  | { readonly type: "session_started"; readonly backendSessionId: string }
  | {
      readonly type: "command_queued";
      readonly commandId: string;
      readonly reason: "unsafe_boundary" | "runtime_busy" | "waiting_for_message";
    }
  | {
      readonly type: "command_accepted";
      readonly commandId: string;
      readonly turnId: string;
      readonly delivery: "prompt" | "steer";
    }
  | {
      readonly type: "command_failed";
      readonly scope?: "input" | "turn";
      readonly commandId: string;
      readonly turnId?: string;
      readonly error: AgentDriverError;
    }
  | { readonly type: "turn_started"; readonly turnId: string; readonly commandIds: readonly string[] }
  | { readonly type: "backend_turn_started"; readonly turnId: string; readonly backendTurnId: string }
  | { readonly type: "work_heartbeat"; readonly turnId: string }
  | { readonly type: "assistant_reasoning_delta"; readonly turnId: string; readonly text: string }
  | { readonly type: "assistant_message_delta"; readonly turnId: string; readonly text: string }
  | {
      readonly type: "assistant_reasoning_completed";
      readonly turnId: string;
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly type: "assistant_message_completed";
      readonly turnId: string;
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly type: "tool_started";
      readonly turnId: string;
      readonly callId?: string;
      readonly name: string;
      readonly input: JsonValue;
    }
  | {
      readonly type: "tool_finished";
      readonly turnId: string;
      readonly callId?: string;
      readonly name: string;
      readonly output?: JsonValue;
      readonly outcome?: ExecutionOutcome;
    }
  | { readonly type: "compaction_started"; readonly turnId: string }
  | { readonly type: "compaction_finished"; readonly turnId: string }
  | { readonly type: "review_started"; readonly turnId: string }
  | { readonly type: "review_finished"; readonly turnId: string }
  | { readonly type: "input_requested"; readonly turnId?: string; readonly request: AgentInteractiveInputRequest }
  | { readonly type: "input_resolved"; readonly turnId?: string; readonly requestId: string }
  | {
      readonly type: "internal_progress";
      readonly turnId?: string;
      readonly source?: string;
      readonly itemType?: string;
      readonly payloadBytes?: number;
    }
  | {
      readonly type: "diagnostic";
      readonly turnId?: string;
      readonly severity: "debug" | "info" | "warning" | "error";
      readonly source?: string;
      readonly message: string;
    }
  | {
      readonly type: "recovery";
      readonly turnId?: string;
      readonly stage: "retrying" | "recovered";
      readonly source?: string;
    }
  | {
      readonly type: "token_usage";
      readonly turnId?: string;
      readonly source: string;
      readonly usage: TokenUsageDelta;
      readonly model?: string | null;
      readonly byModel?: readonly TokenUsageModelDelta[];
      readonly identity?: TokenUsageIdentity;
    }
  | {
      readonly type: "token_usage_status";
      readonly turnId?: string;
      readonly source: string;
      readonly status: "available" | "unavailable";
    }
  | {
      readonly type: "context_usage";
      readonly turnId?: string;
      readonly source: string;
      readonly used: number;
      readonly limit?: number | null;
    }
  | {
      readonly type: "rate_limits";
      readonly turnId?: string;
      readonly source: string;
      readonly quota: ProviderQuotaObservation;
    }
  | {
      readonly type: "turn_completed";
      readonly turnId: string;
      readonly commandIds: readonly string[];
      readonly result: AgentTurnResult;
    }
  | { readonly type: "session_failed"; readonly error: AgentDriverError }
  | { readonly type: "session_closed"; readonly result: AgentSessionResult };

export interface AgentEventEnvelope {
  readonly sequence: number;
  readonly sessionInstanceId: string;
  readonly at: number;
}

export type AgentEvent<Specs, Id extends BackendId<Specs>> =
  AgentEventEnvelope & (CoreAgentEventPayload | ExtraEventOf<Specs, Id>);

export interface AgentSessionSnapshot {
  readonly activity?: SessionActivityObservation;
  readonly observedModel?: ModelObservation & { readonly observedAt: number };
  readonly acquisition?: SessionAcquisition;
  readonly configuration?: RuntimeConfigurationObservation;
  readonly sessionInstanceId: string;
  readonly state:
    | "new"
    | "awaiting_first_message"
    | "starting"
    | "idle"
    | "working"
    | "stopping"
    | "closed";
  readonly backendSessionId?: string;
  readonly activeTurn?: { readonly turnId: string; readonly commandIds: readonly string[] };
  readonly queuedCommands: readonly {
    readonly commandId: string;
    readonly kind: AgentMessage["kind"];
  }[];
  readonly lastEventSequence: number;
  readonly diagnostics: {
    readonly deliveryPhase:
      | "idle"
      | "admission_wait"
      | "steering"
      | "next_turn_queued"
      | "compacting"
      | "reviewing"
      | "tool_wait"
      | "working";
    readonly turnSilence: {
      readonly nativeIdleTimeoutMs: number;
      readonly daemonGraceMs: number;
      readonly recoveryGraceMs: number;
      readonly maxRecoveryExtensions: number;
      readonly normalBudgetMs: number;
    };
    readonly metrics: {
      readonly physicalOpenCount: number;
      readonly turnCount: number;
      readonly commandAdmissionCount: number;
      readonly commandAdmissionLatencyTotalMs: number;
      readonly queueDwellCount: number;
      readonly queueDwellTotalMs: number;
      readonly sseReconnectCount: number;
      /** Current blocker count only; call identities and tool names are never exposed. */
      readonly outstandingToolUses?: number;
      /** Outstanding calls whose adapter did not provide a stable identity. */
      readonly anonymousOutstandingToolUses?: number;
      /** Duplicate starts, unmatched finishes, or unattributable lifecycle events. */
      readonly toolLifecycleMismatchCount?: number;
      readonly resumeOutcome: "not_requested" | "pending" | "resumed" | "unverified" | "reset_required" | "failed";
      readonly terminalOwnerKind:
        | "transport_request"
        | "vendor_message"
        | "prompt_invocation"
        | "lane_generation";
    };
  };
}

export interface AgentEventStream<Event> extends AsyncIterable<Event> {
  readonly maxBufferedBytes: 4_194_304;
}

export type ExtensionNames<Specs, Id extends BackendId<Specs>> = Extract<keyof ExtensionsOf<Specs, Id>, string>;
export type ExtensionInput<Specs, Id extends BackendId<Specs>, Name extends ExtensionNames<Specs, Id>> =
  ExtensionsOf<Specs, Id>[Name] extends BackendExtensionSpec<infer Input, infer _Output>
    ? Input
    : never;
export type ExtensionOutput<Specs, Id extends BackendId<Specs>, Name extends ExtensionNames<Specs, Id>> =
  ExtensionsOf<Specs, Id>[Name] extends BackendExtensionSpec<infer _Input, infer Output>
    ? Output
    : never;

export type ExtensionResult<Output> =
  | { readonly ok: true; readonly value: Output }
  | { readonly ok: false; readonly error: AgentDriverError };

export interface AgentSession<Specs, Id extends BackendId<Specs>> {
  readonly backend: Id;
  readonly capabilities: CapabilitiesOf<Specs, Id>;
  readonly sessionInstanceId: string;
  readonly events: AgentEventStream<AgentEvent<Specs, Id>>;
  readonly closed: Promise<AgentSessionResult>;
  start(message: AgentMessage): Promise<DeliveryReceipt>;
  send(message: AgentMessage): Promise<DeliveryReceipt>;
  interrupt(input: { readonly requestId: string; readonly reason: string }): Promise<InterruptResult>;
  respondToInput?(input: AgentInteractiveInputResponse): Promise<AgentInteractiveInputResponseResult>;
  updateSettings?(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult>;
  stop(input: StopInput): Promise<StopReceipt>;
  snapshot(): AgentSessionSnapshot;
  invokeExtension<Name extends ExtensionNames<Specs, Id>>(
    name: Name,
    input: ExtensionInput<Specs, Id, Name>,
  ): Promise<ExtensionResult<ExtensionOutput<Specs, Id, Name>>>;
}

export interface ProbeInput<Specs, Id extends BackendId<Specs>> {
  readonly backend: Id;
  readonly command?: string;
  readonly includeModels?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface DiscoveredSessionFile {
  readonly sessionFilePath: string;
  readonly projectPath: string;
  readonly modifiedAt: string;
}

export interface DiscoveredProject {
  readonly projectPath: string;
  readonly modifiedAt: string;
}

export const SESSION_FILE_DISCOVERY_CAPABILITIES = ["supported", "unavailable"] as const;

export type SessionFileDiscoveryCapability = (typeof SESSION_FILE_DISCOVERY_CAPABILITIES)[number];

export interface RecentContextDiscoveryRequest {
  readonly recentSessionFilesTopK: number;
  readonly recentProjectsTopK: number;
  readonly command?: string;
}

export interface RecentContextDiscoveryInput<Specs, Id extends BackendId<Specs>>
  extends RecentContextDiscoveryRequest {
  readonly backend: Id;
}

export interface RecentContextDiscoveryData {
  readonly sessionFiles: {
    readonly capability: SessionFileDiscoveryCapability;
    readonly items: readonly DiscoveredSessionFile[];
  };
  readonly recentProjects: readonly DiscoveredProject[];
}

export type RecentContextDiscoveryResult =
  | ({ readonly ok: true } & RecentContextDiscoveryData)
  | { readonly ok: false; readonly error: AgentDriverError };

export type ModelDiscoveryFailureReason =
  | "timeout"
  | "exit_nonzero"
  | "spawn_error"
  | "output_limit"
  | "parse_empty"
  | "protocol_error"
  | "auth_required"
  | "probe_failed";

export interface ModelDiscoveryError {
  readonly reason: ModelDiscoveryFailureReason;
  readonly code: string;
  readonly message: string;
}

export type BackendProbe<Capabilities> =
  | {
      readonly status: "healthy";
      readonly version?: string;
      readonly capabilities: Capabilities;
      readonly reasoning?: RuntimeReasoningCatalog;
      readonly modelDiscoveryError?: ModelDiscoveryError;
      readonly installMethod?: BackendInstallMethod;
      readonly updateCapability?: BackendUpdateCapability;
    }
  | {
      readonly status: "unhealthy";
      readonly error: AgentDriverError;
      readonly capabilities: Capabilities;
      readonly reasoning?: RuntimeReasoningCatalog;
      readonly installMethod?: BackendInstallMethod;
      readonly updateCapability?: BackendUpdateCapability;
    };

export interface OpenSessionInput<Specs, Id extends BackendId<Specs>> {
  readonly backend: Id;
  readonly launch: AgentLaunchContext;
  readonly config: ConfigOf<Specs, Id>;
}

export interface AgentDriverSdk<Specs = BuiltinBackendSpecs> {
  readonly backendIds: readonly BackendId<Specs>[];
  probe<Id extends BackendId<Specs>>(
    input: ProbeInput<Specs, Id>,
  ): Promise<BackendProbe<CapabilitiesOf<Specs, Id>>>;
  discoverRecentContext<Id extends BackendId<Specs>>(
    input: RecentContextDiscoveryInput<Specs, Id>,
  ): Promise<RecentContextDiscoveryResult>;
  open<Id extends BackendId<Specs>>(
    input: OpenSessionInput<Specs, Id>,
  ): Promise<OpenSessionResult<Specs, Id>>;
}

export interface PrepareExecutionInput {
  readonly backend: string;
  readonly launchId: string;
  readonly workingDirectory: string;
}

export type PrepareExecutionResult =
  | { readonly ok: true; readonly resource: PreparedExecutionResource }
  | { readonly ok: false; readonly error: AgentDriverError };

export interface RawOutputEvent {
  readonly backend: string;
  readonly launchId: string;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
}

export interface PreparedExecutionResource {
  readonly environmentLayers: Readonly<Record<
    "base" | "hostStatic" | "identityProtected" | "platformProtected" |
    "runtimeProtected" | "networkProtected" | "credentialSensitive",
    Readonly<Record<string, string | undefined>>
  >>;
  readonly executablePath?: string;
  release(input: {
    readonly reason: "normal" | "failed_start" | "crash" | "requested_stop" | "consumer_closed";
    readonly signal: AbortSignal;
    readonly deadlineAt: number;
  }): Promise<void>;
}

export interface DeliveryBatchPreparationContext {
  readonly delivery: "prompt" | "steer";
}

export interface AgentDriverHost {
  prepareExecution(input: PrepareExecutionInput): Promise<PrepareExecutionResult>;
  /**
   * Optional just-in-time hook invoked right before a dequeued batch of
   * messages is joined and written to the runtime lane (prompt start,
   * safe-boundary flush, or steer flush). May transform, coalesce, or drop
   * stale placeholder messages while preserving other items in the batch.
   */
  prepareDeliveryBatch?(
    messages: readonly AgentMessage[],
    context?: DeliveryBatchPreparationContext,
  ): Promise<readonly AgentMessage[]>;
  onRawOutput(event: RawOutputEvent): void;
  now(): number;
  createId(): string;
}

export interface DefaultAgentDriverHostOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly onRawOutput?: (event: RawOutputEvent) => void;
}

export interface CreateAgentDriverSdkOptions {
  readonly host?: AgentDriverHost;
  readonly hostReleaseTimeoutMs?: number;
}
