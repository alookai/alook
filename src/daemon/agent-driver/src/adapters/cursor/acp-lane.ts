import type {
  AdapterLaunchContext,
  LaneAdmission,
  LaneSendInput,
  LaneStartInput,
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
import { AcpToolCallTracker } from "../../internal/acp-lane-helpers.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { findAcpSelectConfigOption, flattenAcpSelectOptions } from "../../internal/model-catalog.js";
import { acpModelObservation } from "../../internal/model-observation.js";
import { isRuntimeAuthError } from "../../internal/error-classification.js";
import { asRecord } from "../../internal/utils.js";

const AUTH_METHOD_ID = "cursor_login";

export type CursorAcpProcessFactory = AcpProcessFactory<SpawnedProcess>;

type CursorAcpLaneOptions = AcpLaneBaseOptions;

export class CursorAcpLane extends AcpLaneBase<AcpBasePromptRequest, SpawnedProcess, CursorAcpLaneOptions> {
  private readonly toolCalls = new AcpToolCallTracker();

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
    try {
      await this.call("authenticate", { methodId: AUTH_METHOD_ID });
    } catch (error) {
      if (error instanceof AcpRpcError) {
        throw new AcpAuthenticationError(
          "Cursor authentication failed; run `cursor-agent login` (or set CURSOR_API_KEY) and retry",
        );
      }
      if (error instanceof Error && error.message === "Cursor ACP authenticate timed out") {
        throw new Error(
          "Cursor ACP authenticate timed out; verify sign-in via `cursor-agent login` (or CURSOR_API_KEY) and network access, then retry",
        );
      }
      throw error;
    }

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
    const modelConfig = findAcpSelectConfigOption(session.configOptions, "model", false) ?? null;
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
    const options = flattenAcpSelectOptions(modelConfig.options);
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
    const confirmedModel = findAcpSelectConfigOption(response?.configOptions, "model", false) ?? null;
    if (confirmedModel?.currentValue !== match.value) {
      throw new AcpIncompatibleError("Cursor ACP did not confirm the exact configured model");
    }
    this.emitRuntimeEvent({
      kind: "configuration_observed",
      observation: { evidence: "observed", effective: "current", model: confirmedModel.currentValue },
    });
  }

  private admitPrompt(text: string, delivery: "prompt" | "steer" = "prompt"): LaneAdmission {
    return this.admitSessionPrompt({
      text,
      delivery,
      onPromptStart: () => this.toolCalls.clear(),
    });
  }

  protected override completePrompt(prompt: AcpBasePromptRequest, value: unknown): void {
    this.completeStandardPrompt(prompt, value, () => this.toolCalls.clear());
  }

  protected override failPrompt(prompt: AcpBasePromptRequest, error: unknown, code = "cursor.prompt_failed"): void {
    const resolvedCode = isRuntimeAuthError(error) ? "cursor.unauthorized" : code;
    this.emitPromptFailure(prompt, error, resolvedCode, () => this.toolCalls.clear());
  }

  protected override handleSessionUpdate(params: unknown): void {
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
    if (update.sessionUpdate === "usage_update") return;
    if (this.dispatchStandardPromptUpdate(this.toolCalls, update, { skipModelObservation: true })) return;
    this.diagnostic("warning", `Unsupported Cursor ACP session update: ${this.safeLabel(update.sessionUpdate)}`);
  }
}
