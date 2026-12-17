import { randomBytes } from "node:crypto";
import type {
  AgentDriverError,
  ReasoningEffort,
  RuntimeReasoningCatalog,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
} from "../../contract.js";
import type {
  AdapterLaunchContext,
  LaneAdmission,
  LaneSendInput,
  LaneStartInput,
  LaneStopInput,
  SpawnedProcess,
} from "../../internal/adapter.js";
import {
  ACP_PROMPT_STOP_REASONS,
  AcpAuthenticationError,
  AcpIncompatibleError,
  AcpLaneBase,
  AcpRpcError,
  AcpTransientStartError,
  type AcpBasePromptRequest,
  type AcpLaneBaseOptions,
  type AcpProcessFactory,
  type JsonRecord,
} from "../../internal/acp-lane-base.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { SESSION_STOP_GRACE_MS } from "../../internal/kill-tree.js";
import { acpModelObservation } from "../../internal/model-observation.js";
import { SettledUsageProjector } from "../../internal/token-usage.js";
import { asRecord } from "../../internal/utils.js";
import { parseGrokModelCatalog } from "./catalog-probe.js";
import { normalizeGrokBilling, projectGrokUsage } from "./telemetry.js";

const AUTH_METHOD_ID = "cached_token";
const INTERACTIVE_AUTH_METHOD_IDS = new Set(["grok.com"]);
const SESSION_CLOSE_TIMEOUT_MS = 1_000;

interface GrokPromptRequest extends AcpBasePromptRequest {
  readonly providerPromptId: string;
  fallbackUsage?: unknown;
}

export type GrokAcpProcessFactory = AcpProcessFactory<SpawnedProcess>;

type GrokAcpLaneOptions = AcpLaneBaseOptions;

function settingsError(
  category: AgentDriverError["category"],
  code: string,
  message: string,
  retryable = false,
): AgentDriverError {
  return { category, code, message, retryable };
}

export class GrokAcpLane extends AcpLaneBase<GrokPromptRequest, SpawnedProcess, GrokAcpLaneOptions> {
  private readonly openToolCalls = new Map<string, string>();
  private readonly usageProjector = new SettledUsageProjector();
  private readonly quotaSourceEpoch = randomBytes(16).toString("base64url");
  private catalog: RuntimeReasoningCatalog | undefined;
  private currentModelId: string | undefined;
  private currentReasoningEffort: ReasoningEffort | undefined;
  private billingInFlight = false;

  constructor(
    factory: GrokAcpProcessFactory,
    ctx: AdapterLaunchContext,
    options: GrokAcpLaneOptions = {},
  ) {
    super(
      {
        label: "Grok ACP",
        source: "grok.acp",
        errorPrefix: "grok",
        includeRpcErrorDataDetail: false,
        safeLabelPattern: /^[a-z0-9_.\/-]{1,96}$/i,
        permissionMode: "active_prompt",
      },
      factory,
      ctx,
      options,
    );
  }

  send(input: LaneSendInput): Promise<LaneAdmission> {
    if (!this.ready || !this.process || this.isClosed()) {
      return Promise.resolve({ ok: false, reason: "closed" });
    }
    if (input.mode === "busy" || this.currentPromptRequestId !== null) {
      return Promise.resolve({
        ok: false,
        reason: "runtime_busy",
        error: "Grok ACP accepts messages only at a safe prompt boundary",
      });
    }
    return Promise.resolve(this.admitPrompt(input.text, input.terminalOwner));
  }

  async updateSettings(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> {
    if (!this.ready || !this.sessionId || this.isClosed()) {
      return { status: "failed", error: settingsError("process", "settings_session_unavailable", "Grok session is not available", true) };
    }
    if (this.currentPromptRequestId !== null) {
      return { status: "failed", error: settingsError("configuration", "settings_runtime_busy", "Grok settings change requires an idle session", true) };
    }
    const modelId = this.currentModelId ?? this.catalog?.defaultModelId;
    if (!modelId) {
      return { status: "failed", error: settingsError("configuration", "settings_model_unavailable", "Grok did not publish the active model") };
    }
    if (input.reasoningEffort !== null && !this.supportsReasoning(modelId, input.reasoningEffort)) {
      return { status: "failed", error: settingsError("configuration", "unsupported_reasoning_effort", "Configured Grok reasoning effort is unavailable") };
    }
    try {
      await this.setModel(modelId, input.reasoningEffort ?? undefined);
      this.currentReasoningEffort = input.reasoningEffort ?? undefined;
      return { status: "acknowledged", effective: "next_turn" };
    } catch {
      return { status: "failed", error: settingsError("protocol", "settings_update_failed", "Grok rejected the settings update", true) };
    }
  }

  protected override onStopReset(): void {
    this.finishOpenTools();
  }

  protected override onProcessTerminalCleanup(): void {
    this.finishOpenTools();
  }

  protected override admitInitialPrompt(input: LaneStartInput): LaneAdmission {
    return this.admitPrompt(input.text, input.terminalOwner);
  }

  protected override async stopPhysicalOnce(input: LaneStopInput): Promise<void> {
    await this.spawnPromise?.catch(() => undefined);
    const proc = this.process;
    if (!proc) return;
    if (this.sessionId && !this.isClosed() && (input.forceAfterMs ?? SESSION_STOP_GRACE_MS) > 0) {
      await Promise.resolve().then(() => this.call(
        "session/close",
        { sessionId: this.sessionId },
        Math.min(input.forceAfterMs ?? SESSION_CLOSE_TIMEOUT_MS, SESSION_CLOSE_TIMEOUT_MS),
      )).catch(() => undefined);
    }
    this.rejectAllPending(new Error("Grok ACP lane stopped"));
    await this.killSpawnedProcess(proc, input.forceAfterMs ?? SESSION_STOP_GRACE_MS, input.signal);
  }

  protected override async handshake(ctx: AdapterLaunchContext): Promise<void> {
    const initialize = await this.initializeAcp({ name: "alook-agent-driver", version: "0.1.31" });
    const authMethods = Array.isArray(initialize.authMethods) ? initialize.authMethods : [];
    const authMethodIds = authMethods.flatMap((method) => {
      const id = asRecord(method)?.id;
      return typeof id === "string" ? [id] : [];
    });
    if (!authMethodIds.includes(AUTH_METHOD_ID)) {
      if (authMethodIds.some((id) => INTERACTIVE_AUTH_METHOD_IDS.has(id))) {
        throw new AcpAuthenticationError("Grok authentication failed; run `grok login` and retry");
      }
      throw new AcpIncompatibleError("Installed Grok ACP does not expose cached-token authentication");
    }
    this.adoptCatalogFromInitialize(initialize);
    try {
      await this.call("authenticate", { methodId: AUTH_METHOD_ID });
    } catch {
      throw new AcpAuthenticationError("Grok authentication failed; run `grok login` and retry");
    }
    void this.refreshBilling();

    const session = await this.openOrResumeSession(ctx, {
      resumeMethod: "session/load",
      newParams: { _meta: { yoloMode: true } },
      missingSessionMessage: "Grok session could not be loaded; reset this agent to start a new session",
      invalidResumeSessionIdMessage: "Grok ACP returned an invalid session id",
    });
    this.catalog = parseGrokModelCatalog(session.models) ?? this.catalog;
    await this.configureModel(ctx, session);
  }

  private adoptCatalogFromInitialize(initialize: JsonRecord): void {
    const meta = asRecord(initialize._meta) ?? asRecord(initialize.meta);
    this.catalog = parseGrokModelCatalog(meta?.modelState) ?? this.catalog;
    this.currentModelId = this.catalog?.defaultModelId ?? this.currentModelId;
  }

  private async configureModel(ctx: AdapterLaunchContext, session: JsonRecord): Promise<void> {
    const configured = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
    const requestedModel = configured.model;
    if ((requestedModel || configured.reasoningEffort) && (this.catalog?.models.length ?? 0) === 0) {
      throw new AcpTransientStartError("Grok ACP model catalog is temporarily unavailable");
    }
    const modelId = requestedModel ?? this.catalog?.defaultModelId;
    if (requestedModel && !this.catalog?.models.some((model) => model.id === requestedModel)) {
      throw new AcpIncompatibleError(`Configured Grok model is unavailable: ${requestedModel}`);
    }
    if (configured.reasoningEffort && (!modelId || !this.supportsReasoning(modelId, configured.reasoningEffort))) {
      throw new AcpIncompatibleError(`Configured Grok reasoning effort is unavailable: ${configured.reasoningEffort}`);
    }
    this.currentModelId = modelId;
    this.currentReasoningEffort = configured.reasoningEffort;
    if (requestedModel || configured.reasoningEffort) {
      if (!modelId) throw new AcpIncompatibleError("Grok did not publish a model catalog");
      await this.setModel(modelId, configured.reasoningEffort);
    } else {
      const observedModel = acpModelObservation(session);
      if (observedModel) this.emitRuntimeEvent(observedModel);
    }
  }

  private supportsReasoning(modelId: string, effort: ReasoningEffort): boolean {
    const model = this.catalog?.models.find((candidate) => candidate.id === modelId);
    return Boolean(model?.supportedReasoningEfforts.some((candidate) => candidate.value === effort));
  }

  private async setModel(modelId: string, reasoningEffort?: ReasoningEffort): Promise<void> {
    if (!this.sessionId) throw new Error("Grok ACP session is not ready");
    const response = await this.call("session/set_model", {
      sessionId: this.sessionId,
      modelId,
      ...(reasoningEffort ? { _meta: { reasoningEffort } } : {}),
    });
    const observedModel = acpModelObservation(response);
    if (observedModel) this.emitRuntimeEvent(observedModel);
  }

  private admitPrompt(text: string, requestedOwner?: string): LaneAdmission {
    if (!this.sessionId) return { ok: false, reason: "not_ready", error: "Grok ACP session is not ready" };
    const requestId = ++this.requestSequence;
    const receipt = requestedOwner?.trim() || `grok:acp:${requestId}`;
    const prompt: GrokPromptRequest = { requestId, receipt, providerPromptId: `alook-${requestId}` };
    this.currentPromptRequestId = requestId;
    this.terminalOwner = receipt;
    this.openToolCalls.clear();
    this.pending.set(requestId, { kind: "prompt", method: "session/prompt", prompt });
    try {
      this.write({
        jsonrpc: "2.0",
        id: requestId,
        method: "session/prompt",
        params: {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
          _meta: { promptId: prompt.providerPromptId },
        },
      });
    } catch (error) {
      this.pending.delete(requestId);
      this.currentPromptRequestId = null;
      this.terminalOwner = null;
      throw error;
    }
    return { ok: true, acceptedAs: "prompt", receipt };
  }

  protected override completePrompt(prompt: GrokPromptRequest, value: unknown): void {
    if (this.currentPromptRequestId !== prompt.requestId) return;
    const result = asRecord(value);
    if (!result || typeof result.stopReason !== "string" || !ACP_PROMPT_STOP_REASONS.has(result.stopReason)) {
      this.failPrompt(prompt, new Error("Grok ACP prompt response did not contain a supported stopReason"), "grok.invalid_stop_reason");
      return;
    }
    const terminalOwner = this.terminalOwner ?? prompt.receipt;
    const meta = asRecord(result._meta) ?? asRecord(result.meta);
    const responseUsage = projectGrokUsage(
      this.usageProjector,
      this.sessionId ?? "unknown",
      prompt.providerPromptId,
      meta?.usage,
    );
    const usage = responseUsage ?? projectGrokUsage(
      this.usageProjector,
      this.sessionId ?? "unknown",
      prompt.providerPromptId,
      prompt.fallbackUsage,
    );
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.finishOpenTools();
    if (usage) this.emitRuntimeEvent(usage);
    this.emitRuntimeEvent({
      kind: "turn_end",
      sessionId: this.sessionId ?? undefined,
      turnOwner: terminalOwner,
      outcome: result.stopReason === "cancelled" ? "interrupted" : result.stopReason === "end_turn" ? "success" : "failed",
      stopReason: result.stopReason,
    });
    void this.refreshBilling();
  }

  protected override failPrompt(prompt: GrokPromptRequest, error: unknown, code = "grok.prompt_failed"): void {
    if (this.currentPromptRequestId !== prompt.requestId) return;
    const terminalOwner = this.terminalOwner ?? prompt.receipt;
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.finishOpenTools();
    this.emitRuntimeEvent({
      kind: "error",
      code,
      message: error instanceof Error ? error.message : String(error),
    });
    this.emitRuntimeEvent({
      kind: "turn_end",
      sessionId: this.sessionId ?? undefined,
      turnOwner: terminalOwner,
      outcome: "failed",
    });
    void this.refreshBilling();
  }

  protected override handleNotification(method: string, params: unknown): void {
    if (method === "_x.ai/models/update" || method === "x.ai/models/update") {
      this.catalog = parseGrokModelCatalog(params) ?? this.catalog;
      this.currentModelId ??= this.catalog?.defaultModelId;
      return;
    }
    if (method === "session/update") {
      this.handleSessionUpdate(params);
      return;
    }
    if (method === "_x.ai/session/update" || method === "x.ai/session/update") {
      this.handlePrivateSessionUpdate(params);
      return;
    }
    this.diagnostic("warning", `Unsupported Grok ACP notification: ${this.safeLabel(method)}`);
  }

  private handleSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    const update = asRecord(payload?.update) ?? {};
    const replay = asRecord(payload?._meta)?.isReplay === true || asRecord(update?._meta)?.isReplay === true;
    if (replay || !this.ready) return;
    if (!payload || payload.sessionId !== this.sessionId) {
      this.diagnostic("warning", "Grok ACP emitted an update for a different session");
      return;
    }
    if (this.currentPromptRequestId === null) {
      this.diagnostic("warning", "Grok ACP emitted a session update without an active prompt");
      return;
    }
    const observedModel = acpModelObservation(update);
    if (observedModel) this.emitRuntimeEvent(observedModel);
    const updateType = update?.sessionUpdate;
    switch (updateType) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = asRecord(update.content);
        if (content?.type === "text" && typeof content.text === "string") {
          this.emitRuntimeEvent({
            kind: updateType === "agent_message_chunk" ? "assistant_message_delta" : "assistant_reasoning_delta",
            text: content.text,
          });
        }
        return;
      }
      case "user_message_chunk":
        return;
      case "tool_call": {
        if (typeof update.toolCallId !== "string" || typeof update.title !== "string") {
          this.diagnostic("warning", "Grok ACP emitted a malformed tool_call update");
          return;
        }
        this.openToolCalls.set(update.toolCallId, update.title);
        this.emitRuntimeEvent({
          kind: "tool_call",
          callId: update.toolCallId,
          name: update.title,
          input: update.rawInput,
        });
        return;
      }
      case "tool_call_update": {
        if (
          typeof update.toolCallId === "string"
          && (update.status === "completed" || update.status === "failed")
        ) {
          const name = this.openToolCalls.get(update.toolCallId);
          if (name) {
            this.openToolCalls.delete(update.toolCallId);
            this.emitRuntimeEvent({
              kind: "tool_output",
              callId: update.toolCallId,
              outcome: update.status === "failed" ? "failed" : "success", output: update.rawOutput,
              name: typeof update.title === "string" ? update.title : name,
            });
          }
        }
        return;
      }
      case "plan":
        this.emitRuntimeEvent({ kind: "internal_progress", source: "grok.acp", itemType: "plan" });
        return;
      case "current_model_update": {
        const modelId = typeof update.modelId === "string" ? update.modelId : update.model_id;
        if (typeof modelId === "string") this.currentModelId = modelId;
        return;
      }
      default:
        this.diagnostic("warning", `Unsupported Grok ACP session update: ${this.safeLabel(updateType)}`);
    }
  }

  private handlePrivateSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    const update = asRecord(payload?.update) ?? payload;
    const replay = asRecord(payload?._meta)?.isReplay === true || asRecord(update?._meta)?.isReplay === true;
    if (replay || !this.ready || !payload || payload.sessionId !== this.sessionId) return;
    const pending = this.currentPrompt();
    if (!pending || update?.sessionUpdate !== "turn_completed") return;
    const updateMeta = asRecord(update._meta);
    const payloadMeta = asRecord(payload._meta);
    const promptId = update.promptId ?? update.prompt_id
      ?? updateMeta?.promptId ?? updateMeta?.prompt_id
      ?? payload.promptId ?? payload.prompt_id
      ?? payloadMeta?.promptId ?? payloadMeta?.prompt_id;
    if (promptId !== pending.providerPromptId) return;
    pending.fallbackUsage ??= update.usage ?? updateMeta?.usage ?? payload.usage ?? payloadMeta?.usage;
  }

  private currentPrompt(): GrokPromptRequest | null {
    if (this.currentPromptRequestId === null) return null;
    const pending = this.pending.get(this.currentPromptRequestId);
    return pending?.kind === "prompt" ? pending.prompt : null;
  }

  private async refreshBilling(): Promise<void> {
    if (this.billingInFlight || this.requestedStopReason || this.isClosed()) return;
    this.billingInFlight = true;
    try {
      const result = await this.call("_x.ai/billing", {});
      if (this.requestedStopReason) return;
      const payload = asRecord(result);
      this.emitRuntimeEvent({
        kind: "telemetry",
        name: "rate_limits",
        source: "grok_billing",
        quota: normalizeGrokBilling(payload?.billing ?? result, this.quotaSourceEpoch),
      });
    } catch (error) {
      if (this.requestedStopReason) return;
      const code = error instanceof AcpRpcError && error.code === -32601
        ? "unavailable"
        : error instanceof AcpRpcError && (error.code === 401 || error.code === -32001)
          ? "unauthorized"
          : "provider_error";
      this.emitRuntimeEvent({
        kind: "telemetry",
        name: "rate_limits",
        source: "grok_billing",
        quota: {
          status: "error",
          sourceEpoch: this.quotaSourceEpoch,
          code,
          retryable: code !== "unauthorized" && code !== "unavailable",
        },
      });
    } finally {
      this.billingInFlight = false;
    }
  }

  private finishOpenTools(): void {
    for (const [callId, name] of this.openToolCalls) {
      this.emitRuntimeEvent({ kind: "tool_output", callId, name, outcome: "unknown" });
    }
    this.openToolCalls.clear();
  }
}
