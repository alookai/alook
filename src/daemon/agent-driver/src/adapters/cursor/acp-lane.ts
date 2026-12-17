import type {
  AdapterLaunchContext,
  LaneAdmission,
  LaneSendInput,
  LaneStartInput,
  SpawnedProcess,
} from "../../internal/adapter.js";
import {
  ACP_PROMPT_STOP_REASONS,
  AcpIncompatibleError,
  AcpLaneBase,
  AcpTransientStartError,
  type AcpBasePromptRequest,
  type AcpLaneBaseOptions,
  type AcpProcessFactory,
  type JsonRecord,
} from "../../internal/acp-lane-base.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { acpModelObservation } from "../../internal/model-observation.js";
import { asRecord } from "../../internal/utils.js";
import { flattenCursorAcpSelectOptions } from "./catalog-probe.js";

const AUTH_METHOD_ID = "cursor_login";

export type CursorAcpProcessFactory = AcpProcessFactory<SpawnedProcess>;

type CursorAcpLaneOptions = AcpLaneBaseOptions;

export class CursorAcpLane extends AcpLaneBase<AcpBasePromptRequest, SpawnedProcess, CursorAcpLaneOptions> {
  private readonly toolCalls = new Map<string, string | null>();

  constructor(
    factory: CursorAcpProcessFactory,
    ctx: AdapterLaunchContext,
    options: CursorAcpLaneOptions = {},
  ) {
    super(
      {
        label: "Cursor ACP",
        source: "cursor.acp",
        errorPrefix: "cursor",
        includeRpcErrorDataDetail: true,
        permissionMode: "active_prompt",
      },
      factory,
      ctx,
      options,
    );
  }

  async send(input: LaneSendInput): Promise<LaneAdmission> {
    if (!this.ready || !this.process || this.isClosed()) return { ok: false, reason: "closed" };
    if (input.mode === "busy") {
      if (this.currentPromptRequestId === null) {
        return { ok: false, reason: "runtime_busy", error: "Cursor ACP has no active prompt to steer" };
      }
      return this.admitPrompt(input.text, "steer");
    }
    if (this.currentPromptRequestId !== null) {
      return { ok: false, reason: "runtime_busy", error: "Cursor ACP prompt is still active" };
    }
    return this.admitPrompt(input.text);
  }

  protected override onStopReset(): void {
    this.toolCalls.clear();
    this.rejectAllPending(new Error("Cursor ACP lane stopped"));
  }

  protected override onProcessTerminalCleanup(): void {
    this.toolCalls.clear();
  }

  protected override admitInitialPrompt(input: LaneStartInput): LaneAdmission {
    return this.admitPrompt(input.text);
  }

  protected override async handshake(ctx: AdapterLaunchContext): Promise<void> {
    const initialize = await this.initializeAcp({ name: "alook-agent-driver", version: "0.1.14" });
    const authMethods = Array.isArray(initialize.authMethods) ? initialize.authMethods : [];
    if (!authMethods.some((method) => asRecord(method)?.id === AUTH_METHOD_ID)) {
      throw new AcpIncompatibleError("Installed Cursor ACP does not expose Cursor login authentication");
    }
    await this.call("authenticate", { methodId: AUTH_METHOD_ID });

    const session = await this.openOrResumeSession(ctx, {
      resumeMethod: "session/load",
      missingSessionMessage:
        "Cursor session cannot be loaded through ACP; reset this agent to start a new ACP session",
    });
    const nativeModel = acpModelObservation(session);
    if (nativeModel) this.emitRuntimeEvent(nativeModel);
    await this.configureModel(session, ctx);
  }

  private async configureModel(session: JsonRecord, ctx: AdapterLaunchContext): Promise<void> {
    const requestedModel = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).model;
    const configOptions = Array.isArray(session.configOptions) ? session.configOptions : [];
    const modelConfig = configOptions.map(asRecord).find((option) => option?.id === "model") ?? null;
    if (!requestedModel) {
      if (typeof modelConfig?.currentValue === "string") {
        this.emitRuntimeEvent({
          kind: "configuration_observed",
          observation: { evidence: "observed", effective: "current", model: modelConfig.currentValue },
        });
      }
      return;
    }
    if (!modelConfig) {
      throw new AcpIncompatibleError("Installed Cursor ACP does not support model configuration");
    }
    const options = flattenCursorAcpSelectOptions(modelConfig.options);
    if (options.length === 0) {
      throw new AcpTransientStartError("Cursor ACP model catalog is temporarily unavailable");
    }
    const match = options.find((option) => option.value === requestedModel);
    if (!match) {
      throw new AcpIncompatibleError(`Configured Cursor model is unavailable through ACP: ${requestedModel}`);
    }
    let response: JsonRecord | null;
    try {
      response = asRecord(await this.call("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "model",
        value: match.value,
      }));
    } catch {
      throw new AcpIncompatibleError("Installed Cursor ACP rejected model configuration");
    }
    const confirmedOptions = Array.isArray(response?.configOptions) ? response.configOptions : [];
    const confirmedModel = confirmedOptions.map(asRecord).find((option) => option?.id === "model") ?? null;
    if (confirmedModel?.currentValue !== match.value) {
      throw new AcpIncompatibleError("Cursor ACP did not confirm the exact configured model");
    }
    this.emitRuntimeEvent({
      kind: "configuration_observed",
      observation: { evidence: "observed", effective: "current", model: confirmedModel.currentValue },
    });
  }

  private admitPrompt(text: string, delivery: "prompt" | "steer" = "prompt"): LaneAdmission {
    if (!this.sessionId) return { ok: false, reason: "not_ready", error: "Cursor ACP session is not ready" };
    const requestId = ++this.requestSequence;
    const prompt: AcpBasePromptRequest = {
      requestId,
      receipt: `cursor:acp:${requestId}`,
    };
    const previousPromptRequestId = this.currentPromptRequestId;
    const previousTerminalOwner = this.terminalOwner;
    const previousToolCalls = new Map(this.toolCalls);
    if (delivery === "prompt") this.terminalOwner = prompt.receipt;
    this.currentPromptRequestId = requestId;
    if (delivery === "prompt") {
      this.toolCalls.clear();
    }
    this.pending.set(requestId, { kind: "prompt", method: "session/prompt", prompt });
    try {
      this.write({
        jsonrpc: "2.0",
        id: requestId,
        method: "session/prompt",
        params: {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text }],
        },
      });
    } catch (error) {
      this.pending.delete(requestId);
      if (this.currentPromptRequestId === requestId) {
        this.currentPromptRequestId = previousPromptRequestId;
        this.terminalOwner = previousTerminalOwner;
        this.toolCalls.clear();
        for (const [toolCallId, name] of previousToolCalls) this.toolCalls.set(toolCallId, name);
      }
      throw error;
    }
    return { ok: true, acceptedAs: delivery, receipt: prompt.receipt };
  }

  protected override completePrompt(prompt: AcpBasePromptRequest, value: unknown): void {
    if (this.currentPromptRequestId !== prompt.requestId) return;
    const result = asRecord(value);
    if (!result || typeof result.stopReason !== "string" || !ACP_PROMPT_STOP_REASONS.has(result.stopReason)) {
      this.failPrompt(
        prompt,
        new Error("Cursor ACP prompt response did not contain a supported stopReason"),
        "cursor.invalid_stop_reason",
      );
      return;
    }
    const terminalOwner = this.terminalOwner ?? prompt.receipt;
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.toolCalls.clear();
    this.emitRuntimeEvent({
      kind: "turn_end",
      sessionId: this.sessionId ?? undefined,
      turnOwner: terminalOwner,
      outcome: result.stopReason === "cancelled" ? "interrupted" : result.stopReason === "end_turn" ? "success" : "failed",
      stopReason: result.stopReason,
    });
  }

  protected override failPrompt(prompt: AcpBasePromptRequest, error: unknown, code = "cursor.prompt_failed"): void {
    if (this.currentPromptRequestId !== prompt.requestId) return;
    const terminalOwner = this.terminalOwner ?? prompt.receipt;
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.toolCalls.clear();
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
  }

  protected override handleNotification(method: string, params: unknown): void {
    if (method === "session/update") {
      this.handleSessionUpdate(params);
      return;
    }
    this.diagnostic("warning", `Unsupported Cursor ACP notification: ${this.safeLabel(method)}`);
  }

  private handleSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    if (!payload || payload.sessionId !== this.sessionId) {
      this.diagnostic("warning", "Cursor ACP emitted an update for a different session");
      return;
    }
    const observedModel = acpModelObservation(payload.update);
    if (observedModel) this.emitRuntimeEvent(observedModel);
    if (!this.ready || this.currentPromptRequestId === null) {
      this.diagnostic("warning", "Cursor ACP emitted a session update without an active prompt");
      return;
    }
    const update = asRecord(payload.update) ?? {};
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
          this.diagnostic("warning", "Cursor ACP emitted a malformed tool_call update");
          return;
        }
        if (!this.toolCalls.has(update.toolCallId)) {
          this.toolCalls.set(update.toolCallId, update.title);
          this.emitRuntimeEvent({
            kind: "tool_call", callId: update.toolCallId, name: update.title, input: update.rawInput,
          });
        }
        if ((update.status === "completed" || update.status === "failed") && this.toolCalls.get(update.toolCallId) !== null) {
          this.toolCalls.set(update.toolCallId, null);
          this.emitRuntimeEvent({
            kind: "tool_output", callId: update.toolCallId, name: update.title,
            outcome: update.status === "failed" ? "failed" : "success", output: update.rawOutput,
          });
        }
        return;
      }
      case "tool_call_update": {
        if (
          typeof update.toolCallId === "string"
          && (update.status === "completed" || update.status === "failed")
        ) {
          const name = this.toolCalls.get(update.toolCallId);
          if (name === undefined || name === null) return;
          this.toolCalls.set(update.toolCallId, null);
          this.emitRuntimeEvent({
            kind: "tool_output",
            callId: update.toolCallId,
            outcome: update.status === "failed" ? "failed" : "success", output: update.rawOutput,
            name: typeof update.title === "string" ? update.title : name,
          });
        }
        return;
      }
      case "plan":
        this.emitRuntimeEvent({
          kind: "internal_progress",
          source: "cursor.acp",
          itemType: "plan",
        });
        return;
      default:
        this.diagnostic("warning", `Unsupported Cursor ACP session update: ${this.safeLabel(updateType)}`);
    }
  }
}
