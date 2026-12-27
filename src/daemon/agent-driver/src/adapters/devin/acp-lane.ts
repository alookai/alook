import type { RuntimeSettingsUpdate, RuntimeSettingsUpdateResult } from "../../contract.js";
import type { AdapterLaunchContext, LaneAdmission, LaneSendInput, LaneStartInput, LaneStopInput, SpawnedProcess } from "../../internal/adapter.js";
import {
  AcpAuthenticationError, AcpIncompatibleError, AcpLaneBase, AcpRpcError, AcpTransientStartError,
  type AcpBasePromptRequest, type AcpLaneBaseOptions, type AcpProcessFactory, type JsonRecord,
} from "../../internal/acp-lane-base.js";
import { acpSettingsError, AcpToolCallTracker, closeAcpSession, hasAcpCapability } from "../../internal/acp-lane-helpers.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { findAcpSelectConfigOption, flattenAcpSelectOptions } from "../../internal/model-catalog.js";
import { acpModelObservation } from "../../internal/model-observation.js";
import { contextUsageTelemetry } from "../../internal/token-usage.js";
import { asRecord } from "../../internal/utils.js";
import { isDevinAuthErrorPayload } from "./catalog-probe.js";
import { classifyDevinRateLimitError } from "./rate-limit.js";

const IGNORED_UPDATES = new Set(["available_commands_update", "current_mode_update"]);

export type DevinAcpProcessFactory = AcpProcessFactory<SpawnedProcess>;

export class DevinAcpLane extends AcpLaneBase<AcpBasePromptRequest, SpawnedProcess, AcpLaneBaseOptions> {
  private readonly toolCalls = new AcpToolCallTracker();
  private readonly configOptions = new Map<string, JsonRecord>();
  private resumingSessionId: string | null = null;
  private canClose = false;

  constructor(factory: DevinAcpProcessFactory, ctx: AdapterLaunchContext, options: AcpLaneBaseOptions = {}) {
    super({
      label: "Devin ACP", source: "devin.acp", errorPrefix: "devin",
      includeRpcErrorDataDetail: true, safeLabelPattern: /^[a-z0-9_.\/-]{1,96}$/i, permissionMode: "active_prompt",
    }, factory, ctx, options);
  }

  async send(input: LaneSendInput): Promise<LaneAdmission> {
    if (!this.ready || !this.process || this.isClosed()) return { ok: false, reason: "closed" };
    if (input.mode === "busy" || this.currentPromptRequestId !== null) {
      return { ok: false, reason: "runtime_busy", error: "Devin ACP accepts messages only at a safe prompt boundary" };
    }
    return this.admitPrompt(input.text, input.terminalOwner);
  }

  async updateSettings(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> {
    if (!this.ready || !this.sessionId || this.isClosed()) {
      return { status: "failed", error: acpSettingsError("process", "settings_session_unavailable", "Devin session is not available", true) };
    }
    if (this.currentPromptRequestId !== null) {
      return { status: "failed", error: acpSettingsError("configuration", "settings_runtime_busy", "Devin settings change requires an idle session", true) };
    }
    if (input.reasoningEffort === null) return { status: "unsupported" };
    const thoughtOption = this.findConfigOption("thought_level");
    if (!thoughtOption || !this.optionValues(thoughtOption).includes(input.reasoningEffort)) {
      return { status: "failed", error: acpSettingsError("configuration", "unsupported_reasoning_effort", "Configured Devin reasoning effort is unavailable") };
    }
    try {
      await this.setConfigOption(thoughtOption.id as string, input.reasoningEffort);
      this.emitObservedConfiguration();
      return { status: "acknowledged", effective: "next_turn" };
    } catch {
      return { status: "failed", error: acpSettingsError("protocol", "settings_update_failed", "Devin rejected the settings update", true) };
    }
  }

  protected override onStopReset(): void {
    this.toolCalls.finishOpen((event) => this.emitRuntimeEvent(event));
  }

  protected override onProcessTerminalCleanup(): void {
    this.toolCalls.finishOpen((event) => this.emitRuntimeEvent(event));
  }

  protected override admitInitialPrompt(input: LaneStartInput): LaneAdmission {
    return this.admitPrompt(input.text, input.terminalOwner);
  }

  protected override async stopPhysicalOnce(input: LaneStopInput): Promise<void> {
    await closeAcpSession({
      spawnPromise: this.spawnPromise,
      getProcess: () => this.process,
      canClose: this.canClose,
      sessionId: this.sessionId,
      isClosed: () => this.isClosed(),
      call: (method, params, timeoutMs) => this.call(method, params, timeoutMs),
      rejectAllPending: (error) => this.rejectAllPending(error),
      killProcess: (proc, graceMs, signal) => this.killSpawnedProcess(proc, graceMs, signal),
      label: "Devin ACP",
      input,
    });
  }

  protected override async handshake(ctx: AdapterLaunchContext): Promise<void> {
    const initialize = await this.initializeAcp({ name: "alook-agent-driver", version: "0.1.31" });
    this.canClose = hasAcpCapability(asRecord(asRecord(initialize.agentCapabilities)?.sessionCapabilities)?.close);
    let session: JsonRecord;
    this.resumingSessionId = ctx.config.sessionId ?? null;
    try {
      session = await this.openOrResumeSession(ctx, {
        resumeMethod: "session/load",
        missingSessionMessage: "Devin session could not be loaded; reset this agent to start a new session",
        invalidResumeSessionIdMessage: "Devin ACP returned an invalid session id",
      });
    } catch (error) {
      if (isDevinAuthErrorPayload(error)) {
        throw new AcpAuthenticationError("Devin CLI authentication failed; run `devin auth login` and retry");
      }
      throw error;
    } finally {
      this.resumingSessionId = null;
    }
    if (Array.isArray(session.configOptions) && (session.configOptions.length > 0 || this.configOptions.size === 0)) {
      this.rememberConfigOptions(session.configOptions);
    }
    await this.configurePermissionMode(ctx);
    await this.configureModelAndEffort(ctx, session);
  }

  private rememberConfigOptions(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    this.configOptions.clear();
    for (const item of raw) {
      const option = asRecord(item);
      if (typeof option?.id === "string" && option.id.trim()) this.configOptions.set(option.id, option);
    }
  }

  private findConfigOption(categoryOrId: "mode" | "model" | "thought_level"): JsonRecord | undefined {
    return findAcpSelectConfigOption(this.configOptions.values(), categoryOrId);
  }

  private optionValues(option: JsonRecord | undefined): string[] {
    return option ? flattenAcpSelectOptions(option.options).map((opt) => opt.value) : [];
  }

  private async setConfigOption(configId: string, value: string): Promise<void> {
    if (!this.sessionId) throw new Error("Devin ACP session is not ready");
    const response = asRecord(await this.call("session/set_config_option", { sessionId: this.sessionId, configId, value }));
    if (Array.isArray(response?.configOptions)) {
      this.rememberConfigOptions(response.configOptions);
      const updated = this.configOptions.get(configId);
      if (!updated || updated.currentValue !== value) {
        throw new AcpIncompatibleError(`Devin ACP did not confirm configured ${configId}: ${value}`);
      }
      return;
    }
    const existing = this.configOptions.get(configId);
    if (existing) this.configOptions.set(configId, { ...existing, currentValue: value });
  }

  private async applyStrictConfigOption(configId: string, value: string, rejectedMessage: string): Promise<void> {
    try {
      await this.setConfigOption(configId, value);
    } catch (error) {
      if (error instanceof AcpIncompatibleError) throw error;
      if (error instanceof AcpRpcError) throw new AcpIncompatibleError(rejectedMessage);
      throw error;
    }
  }

  private async configurePermissionMode(ctx: AdapterLaunchContext): Promise<void> {
    const modeOption = this.findConfigOption("mode");
    if (!modeOption) return;
    if (ctx.interactivePermissions === true) {
      if (modeOption.currentValue === "ask") return;
      if (this.optionValues(modeOption).includes("ask")) {
        await this.applyStrictConfigOption(modeOption.id as string, "ask", "Devin ACP rejected interactive ask permission mode");
        return;
      }
      if (modeOption.currentValue === "bypass") {
        throw new AcpIncompatibleError("Devin ACP session is in bypass mode and cannot switch to interactive ask mode");
      }
      return;
    }
    if (modeOption.currentValue === "bypass" || !this.optionValues(modeOption).includes("bypass")) return;
    try {
      await this.setConfigOption(modeOption.id as string, "bypass");
    } catch {
      this.diagnostic("warning", "Devin ACP rejected bypass mode; falling back to per-request permission auto-approval");
    }
  }

  private async configureModelAndEffort(ctx: AdapterLaunchContext, session: JsonRecord): Promise<void> {
    const requested = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
    const modelOption = this.findConfigOption("model");
    const modelValues = this.optionValues(modelOption);
    if ((requested.model || requested.reasoningEffort) && modelValues.length === 0) {
      throw new AcpTransientStartError("Devin ACP model catalog is temporarily unavailable");
    }
    if (requested.model) {
      if (!modelOption || !modelValues.includes(requested.model)) {
        throw new AcpIncompatibleError(`Configured Devin model is unavailable: ${requested.model}`);
      }
      await this.applyStrictConfigOption(modelOption.id as string, requested.model, "Devin ACP rejected model configuration");
    }
    if (requested.reasoningEffort) {
      const thoughtOption = this.findConfigOption("thought_level");
      if (!thoughtOption || !this.optionValues(thoughtOption).includes(requested.reasoningEffort)) {
        throw new AcpIncompatibleError(`Configured Devin reasoning effort is unavailable: ${requested.reasoningEffort}`);
      }
      await this.applyStrictConfigOption(
        thoughtOption.id as string,
        requested.reasoningEffort,
        "Devin ACP rejected reasoning effort configuration",
      );
    }
    if (!this.emitObservedConfiguration()) {
      const observedModel = acpModelObservation(session);
      if (observedModel) this.emitRuntimeEvent(observedModel);
    }
  }

  private emitObservedConfiguration(): boolean {
    const model = this.findConfigOption("model")?.currentValue;
    const effort = this.findConfigOption("thought_level")?.currentValue;
    const hasModel = typeof model === "string" && model.trim().length > 0;
    const hasEffort = typeof effort === "string" && effort.trim().length > 0;
    if (!hasModel && !hasEffort) return false;
    this.emitRuntimeEvent({
      kind: "configuration_observed",
      observation: {
        evidence: "observed", effective: "current",
        ...(hasModel ? { model: model.trim() } : {}),
        ...(hasEffort ? { reasoningEffort: effort.trim() } : {}),
      },
    });
    return true;
  }

  private admitPrompt(text: string, requestedOwner?: string): LaneAdmission {
    if (!this.sessionId) return { ok: false, reason: "not_ready", error: "Devin ACP session is not ready" };
    const requestId = ++this.requestSequence;
    const receipt = requestedOwner?.trim() || `devin:acp:${requestId}`;
    const prompt: AcpBasePromptRequest = { requestId, receipt };
    this.currentPromptRequestId = requestId;
    this.terminalOwner = receipt;
    this.toolCalls.clear();
    this.pending.set(requestId, { kind: "prompt", method: "session/prompt", prompt });
    try {
      this.write({ jsonrpc: "2.0", id: requestId, method: "session/prompt", params: { sessionId: this.sessionId, prompt: [{ type: "text", text }] } });
    } catch (error) {
      this.pending.delete(requestId);
      this.currentPromptRequestId = null;
      this.terminalOwner = null;
      throw error;
    }
    return { ok: true, acceptedAs: "prompt", receipt };
  }

  protected override completePrompt(prompt: AcpBasePromptRequest, value: unknown): void {
    if (this.currentPromptRequestId !== prompt.requestId) return;
    const parsed = this.parsePromptStopReason(prompt, value);
    if (!parsed) return;
    const terminalOwner = this.terminalOwner ?? prompt.receipt;
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.toolCalls.finishOpen((event) => this.emitRuntimeEvent(event));
    this.emitPromptTurnEnd(terminalOwner, parsed.stopReason);
  }

  protected override failPrompt(prompt: AcpBasePromptRequest, error: unknown, code = "devin.prompt_failed"): void {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const rateLimit = classifyDevinRateLimitError(rawMessage);
    this.emitPromptFailure(
      prompt,
      error,
      rateLimit?.code ?? code,
      () => this.toolCalls.finishOpen((event) => this.emitRuntimeEvent(event)),
    );
  }

  protected override handleNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      this.handleSessionUpdate(params);
      return;
    }
    this.diagnostic("warning", `Unsupported Devin ACP notification: ${this.safeLabel(method)}`);
  }

  private handleSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    const update = asRecord(payload?.update) ?? {};
    if (asRecord(payload?._meta)?.isReplay === true || asRecord(update._meta)?.isReplay === true) return;
    const updateType = update.sessionUpdate;
    const activeSessionId = this.sessionId ?? this.resumingSessionId;
    if (
      payload
      && activeSessionId !== null
      && payload.sessionId === activeSessionId
      && (updateType === "config_option_update" || updateType === "config_options_update")
    ) {
      this.rememberConfigOptions(update.configOptions);
      if (this.ready) this.emitObservedConfiguration();
      return;
    }
    if (!this.ready) return;
    if (!payload || payload.sessionId !== this.sessionId) {
      this.diagnostic("warning", "Devin ACP emitted an update for a different session");
      return;
    }
    if (typeof updateType === "string" && IGNORED_UPDATES.has(updateType)) return;
    if (updateType === "usage_update") {
      const context = contextUsageTelemetry("devin.acp", update.used, update.size);
      if (context) this.emitRuntimeEvent(context);
      return;
    }
    if (this.currentPromptRequestId === null) {
      this.diagnostic("warning", "Devin ACP emitted a session update without an active prompt");
      return;
    }
    const observedModel = acpModelObservation(update);
    if (observedModel) this.emitRuntimeEvent(observedModel);
    if (this.emitCommonPromptChunkOrPlan(update)) return;
    if (updateType === "tool_call") {
      this.toolCalls.handleToolCall(
        update,
        (event) => this.emitRuntimeEvent(event),
        () => this.diagnostic("warning", "Devin ACP emitted a malformed tool_call update"),
      );
      return;
    }
    if (updateType === "tool_call_update") {
      this.toolCalls.handleToolCallUpdate(update, (event) => this.emitRuntimeEvent(event));
      return;
    }
    this.diagnostic("warning", `Unsupported Devin ACP session update: ${this.safeLabel(updateType)}`);
  }
}
