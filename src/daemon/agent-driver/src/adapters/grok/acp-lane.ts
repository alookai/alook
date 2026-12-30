import { randomBytes } from "node:crypto";
import type {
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
import { acpSettingsError, AcpToolCallTracker, isAcpReplayUpdate } from "../../internal/acp-lane-helpers.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { acpModelObservation } from "../../internal/model-observation.js";
import { SettledUsageProjector } from "../../internal/token-usage.js";
import { isRuntimeAuthError } from "../../internal/error-classification.js";
import { asRecord } from "../../internal/utils.js";
import { parseGrokModelCatalog } from "./catalog-probe.js";
import { normalizeGrokBilling, projectGrokUsage } from "./telemetry.js";

const AUTH_METHOD_ID = "cached_token";
const INTERACTIVE_AUTH_METHOD_IDS = new Set(["grok.com"]);

interface GrokPromptRequest extends AcpBasePromptRequest {
  readonly providerPromptId: string;
  fallbackUsage?: unknown;
}

export type GrokAcpProcessFactory = AcpProcessFactory<SpawnedProcess>;

type GrokAcpLaneOptions = AcpLaneBaseOptions;

export class GrokAcpLane extends AcpLaneBase<GrokPromptRequest, SpawnedProcess, GrokAcpLaneOptions> {
  private readonly toolCalls = new AcpToolCallTracker();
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
    if (!this.ready || !this.process || this.isClosed()) return Promise.resolve({ ok: false, reason: "closed" });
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
    if (input.model !== undefined) return { status: "unsupported" };
    if (!this.ready || !this.sessionId || this.isClosed()) {
      return { status: "failed", error: acpSettingsError("process", "settings_session_unavailable", "Grok session is not available", true) };
    }
    if (this.currentPromptRequestId !== null) {
      return { status: "failed", error: acpSettingsError("configuration", "settings_runtime_busy", "Grok settings change requires an idle session", true) };
    }
    const modelId = this.currentModelId ?? this.catalog?.defaultModelId;
    if (!modelId) {
      return { status: "failed", error: acpSettingsError("configuration", "settings_model_unavailable", "Grok did not publish the active model") };
    }
    if (input.reasoningEffort !== null && !this.supportsReasoning(modelId, input.reasoningEffort)) {
      return { status: "failed", error: acpSettingsError("configuration", "unsupported_reasoning_effort", "Configured Grok reasoning effort is unavailable") };
    }
    try {
      await this.setModel(modelId, input.reasoningEffort ?? undefined);
      this.currentReasoningEffort = input.reasoningEffort ?? undefined;
      return { status: "acknowledged", effective: "next_turn" };
    } catch {
      return { status: "failed", error: acpSettingsError("protocol", "settings_update_failed", "Grok rejected the settings update", true) };
    }
  }

  private finishOpenTools(): void {
    this.toolCalls.finishOpen((event) => this.emitRuntimeEvent(event));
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

  protected override stopPhysicalOnce(input: LaneStopInput): Promise<void> {
    return this.closeSessionOnStop(input, true);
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
    return this.admitSessionPrompt({
      text,
      requestedOwner,
      createPrompt: (requestId, receipt) => ({ requestId, receipt, providerPromptId: `alook-${requestId}` }),
      extraParams: (prompt) => ({ _meta: { promptId: prompt.providerPromptId } }),
      onPromptStart: () => this.toolCalls.clear(),
    });
  }

  protected override completePrompt(prompt: GrokPromptRequest, value: unknown): void {
    const completed = this.completeStandardPrompt(
      prompt,
      value,
      () => this.finishOpenTools(),
      (result) => {
        const meta = asRecord(result._meta) ?? asRecord(result.meta);
        const sessionId = this.sessionId ?? "unknown";
        const usage =
          projectGrokUsage(this.usageProjector, sessionId, prompt.providerPromptId, meta?.usage)
          ?? projectGrokUsage(this.usageProjector, sessionId, prompt.providerPromptId, prompt.fallbackUsage);
        if (usage) this.emitRuntimeEvent(usage);
      },
    );
    if (completed) void this.refreshBilling();
  }

  protected override failPrompt(prompt: GrokPromptRequest, error: unknown, code = "grok.prompt_failed"): void {
    const resolvedCode = isRuntimeAuthError(error, undefined, { authRpcCodes: [-32001] })
      ? "grok.unauthorized"
      : code;
    if (this.emitPromptFailure(prompt, error, resolvedCode, () => this.finishOpenTools())) {
      void this.refreshBilling();
    }
  }

  protected override handleNotification(method: string, params: unknown): void {
    if (method === "_x.ai/models/update" || method === "x.ai/models/update") {
      this.catalog = parseGrokModelCatalog(params) ?? this.catalog;
      this.currentModelId ??= this.catalog?.defaultModelId;
      return;
    }
    if (method === "_x.ai/session/update" || method === "x.ai/session/update") {
      this.handlePrivateSessionUpdate(params);
      return;
    }
    super.handleNotification(method, params);
  }

  protected override handleSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    const update = asRecord(payload?.update) ?? {};
    if (isAcpReplayUpdate(payload, update) || !this.ready) return;
    if (!payload || payload.sessionId !== this.sessionId) {
      this.diagnostic("warning", "Grok ACP emitted an update for a different session");
      return;
    }
    if (this.currentPromptRequestId === null) {
      this.diagnostic("warning", "Grok ACP emitted a session update without an active prompt");
      return;
    }
    if (this.dispatchStandardPromptUpdate(this.toolCalls, update)) return;
    if (update.sessionUpdate === "current_model_update") {
      const modelId = typeof update.modelId === "string" ? update.modelId : update.model_id;
      if (typeof modelId === "string") this.currentModelId = modelId;
      return;
    }
    this.diagnostic("warning", `Unsupported Grok ACP session update: ${this.safeLabel(update.sessionUpdate)}`);
  }

  private handlePrivateSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    const update = asRecord(payload?.update) ?? payload;
    if (isAcpReplayUpdate(payload, update) || !this.ready || !payload || payload.sessionId !== this.sessionId) return;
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
}
