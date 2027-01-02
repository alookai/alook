import type { InputReference } from "../../contract.js";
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

interface CursorPromptRequest extends AcpBasePromptRequest {
  readonly steered: boolean;
  readonly inputs: readonly InputReference[];
}

export class CursorAcpLane extends AcpLaneBase<CursorPromptRequest, SpawnedProcess, CursorAcpLaneOptions> {
  private readonly toolCalls = new AcpToolCallTracker();
  private readonly promptOutcomes = new Map<
    number,
    { stopReason: string; error?: { code: string; message: string } }
  >();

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
      return this.admitPrompt(input.text, "steer", input.inputs);
    }
    if (this.currentPromptRequestId !== null) {
      return { ok: false, reason: "runtime_busy", error: "Cursor ACP prompt is still active" };
    }
    return this.admitPrompt(input.text, "prompt", input.inputs);
  }

  protected override onStopReset(): void {
    this.toolCalls.clear();
    this.promptOutcomes.clear();
    this.rejectAllPending(new Error("Cursor ACP lane stopped"));
  }

  protected override onProcessTerminalCleanup(): void {
    this.toolCalls.clear();
    this.promptOutcomes.clear();
  }

  protected override admitInitialPrompt(input: LaneStartInput): LaneAdmission {
    return this.admitPrompt(input.text, "prompt", input.inputs);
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

  private admitPrompt(
    text: string,
    delivery: "prompt" | "steer" = "prompt",
    inputs: readonly InputReference[] = [],
  ): LaneAdmission {
    return this.admitSessionPrompt({
      text,
      delivery,
      createPrompt: (requestId, receipt) => ({
        requestId,
        receipt,
        steered: delivery === "steer",
        inputs,
      }),
      onPromptStart: () => {
        this.toolCalls.clear();
        this.promptOutcomes.clear();
      },
    });
  }

  protected override completePrompt(prompt: CursorPromptRequest, value: unknown): void {
    if (!this.terminalOwner) return;
    const parsed = this.parsePromptStopReason(prompt, value);
    if (!parsed) return;
    this.promptOutcomes.set(prompt.requestId, { stopReason: parsed.stopReason });
    this.settlePromptsIfIdle();
  }

  protected override failPrompt(prompt: CursorPromptRequest, error: unknown, code = "cursor.prompt_failed"): void {
    if (!this.terminalOwner) return;
    if (prompt.steered && error instanceof AcpRpcError) {
      this.emitRuntimeEvent({
        kind: "input_returned",
        inputs: prompt.inputs,
        evidence: "explicitly_rejected",
        reason: error.message,
        retryable: true,
      });
    } else {
      const resolvedCode = isRuntimeAuthError(error) ? "cursor.unauthorized" : code;
      this.promptOutcomes.set(prompt.requestId, {
        stopReason: "failed",
        error: { code: resolvedCode, message: error instanceof Error ? error.message : String(error) },
      });
    }
    this.settlePromptsIfIdle();
  }

  private settlePromptsIfIdle(): void {
    const nextPendingId = this.latestPendingPromptId();
    if (nextPendingId !== null) {
      this.currentPromptRequestId = nextPendingId;
      return;
    }
    const terminalOwner = this.terminalOwner;
    if (!terminalOwner) return;
    const outcomes = [...this.promptOutcomes].sort(([a], [b]) => b - a);
    const latest = outcomes.find(([, outcome]) => outcome.error)?.[1] ?? outcomes[0]?.[1];
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.toolCalls.clear();
    this.promptOutcomes.clear();
    if (!latest || latest.error) {
      this.emitRuntimeEvent({
        kind: "error",
        code: latest?.error?.code ?? "cursor.missing_outcome",
        message: latest?.error?.message ?? "Cursor ACP loop ended without a prompt outcome",
      });
      this.emitRuntimeEvent({
        kind: "turn_end",
        sessionId: this.sessionId ?? undefined,
        turnOwner: terminalOwner,
        outcome: "failed",
      });
      return;
    }
    this.emitPromptTurnEnd(terminalOwner, latest.stopReason);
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
