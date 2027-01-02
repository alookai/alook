import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { InputReference, RuntimeSettingsUpdate, RuntimeSettingsUpdateResult } from "../../contract.js";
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
  AcpIncompatibleError,
  AcpLaneBase,
  AcpResetRequiredError,
  AcpTransientStartError,
  AcpRpcError,
  type AcpBasePromptRequest,
  type AcpLaneBaseOptions,
  type AcpProcessFactory,
  type JsonRecord,
} from "../../internal/acp-lane-base.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { SESSION_STOP_GRACE_MS } from "../../internal/kill-tree.js";
import { acpModelObservation } from "../../internal/model-observation.js";
import { contextUsageTelemetry, SettledUsageProjector } from "../../internal/token-usage.js";
import { isRuntimeAuthError, isRuntimeRateLimitError } from "../../internal/error-classification.js";
import { stopSpawnedProcess } from "../../internal/stop-process.js";
import { asRecord } from "../../internal/utils.js";
import {
  agyAppDataDir,
  agyStateHome,
  DEFAULT_AGY_APP_DATA_DIR,
  hasNativeSessionDatabase,
  isAgyVersionAtLeast,
  MIN_AGY_VERSION,
  NativeExecutionReader,
  NativeSessionActivityReader,
  readNativeSessionWorkspaces,
  resolveAgyUsageProfile,
  resolveAlookClientInfo,
  type NativeChildConversationProgress,
} from "./execution.js";

const POST_TURN_ACTIVITY_SETTLE_MS = 5_000;
const SESSION_PROGRESS_HEARTBEAT_MIN_INTERVAL_MS = 1_000;

interface AgyPromptRequest extends AcpBasePromptRequest {
  readonly inputs: readonly InputReference[];
  readonly text: string;
  readonly steered: boolean;
}

type AgySpawnedProcess = SpawnedProcess & { stateHome?: string; appDataDir?: string };
type AgyAcpProcessFactory = AcpProcessFactory<AgySpawnedProcess>;
type AgyActivityReader = Pick<NativeSessionActivityReader, "activity">
  & Partial<Pick<NativeSessionActivityReader, "childProgress" | "close">>;

interface AgyAcpLaneOptions extends AcpLaneBaseOptions {
  readonly executionReader?: Pick<NativeExecutionReader, "checkpoint" | "terminal">;
  readonly activityReader?: AgyActivityReader;
  readonly readSessionWorkspaces?: (sessionId: string) => Promise<readonly string[] | null>;
  readonly hasSessionDatabase?: (sessionId: string) => boolean;
  readonly activityPollMs?: number;
  readonly postTurnActivitySettleMs?: number;
  readonly sessionProgressMinIntervalMs?: number;
  readonly now?: () => number;
}

function timestampAdvanced(previous: string, next: string): boolean {
  if (!next || next === previous) return false;
  if (!previous) return true;
  const previousMs = Date.parse(previous);
  const nextMs = Date.parse(next);
  if (Number.isFinite(previousMs) && Number.isFinite(nextMs)) {
    return nextMs > previousMs || (nextMs === previousMs && next > previous);
  }
  return next > previous;
}

function toChildProgressMap(
  children: readonly NativeChildConversationProgress[],
): Map<string, { stepCount: number; lastModifiedTime: string }> {
  const map = new Map<string, { stepCount: number; lastModifiedTime: string }>();
  for (const child of children) {
    map.set(child.conversationId, {
      stepCount: child.stepCount,
      lastModifiedTime: child.lastModifiedTime,
    });
  }
  return map;
}

function isDaemonToolInput(rawInput: unknown): boolean {
  const input = asRecord(rawInput);
  return input?.IsDaemon === true || input?.isDaemon === true;
}

function isTerminalToolStatus(status: unknown): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "canceled";
}

export class AgyAcpLane extends AcpLaneBase<AgyPromptRequest, AgySpawnedProcess, AgyAcpLaneOptions> {
  private readonly toolCalls = new Map<string, { name: string; owner?: string; daemon: boolean }>();
  private readonly completedTools = new Set<string>();
  private unownedContent = false;
  private postTurnSettleUntil: number | null = null;
  private lastSessionProgressAt: number | null = null;
  private activityReader?: AgyActivityReader;
  private activityRead?: Promise<void>;
  private activityTimer?: ReturnType<typeof setTimeout>;
  private nativeActivity: "running" | "idle" | "unknown" = "unknown";
  private publishedActivity?: "running" | "idle" | "unknown";
  private activityRevision = 0;
  private childProgressBaseline: Map<string, { stepCount: number; lastModifiedTime: string }> | null = null;
  private resumedSession = false;
  private nativeVersion = "";
  private contentOwner?: string;
  private executionIsolated = true;
  private nativeClose = false;
  private readonly promptOutcomes = new Map<number, { stopReason: string; error?: Error; usage?: JsonRecord }>();
  private readonly observedPrompts = new Set<number>();
  private readonly usage = new SettledUsageProjector();
  private readonly usageSource = `agy:acp:${randomUUID()}`;
  private loopStartedAt = "";
  private executionReader?: Pick<NativeExecutionReader, "checkpoint" | "terminal">;
  private executionRead?: Promise<unknown>;
  private executionCheckpoint?: Awaited<ReturnType<NativeExecutionReader["checkpoint"]>>;
  private stateHome = "";
  private appDataDir = DEFAULT_AGY_APP_DATA_DIR;
  private finishing = false;
  private admitting = false;
  private readonly configOptions = new Map<string, JsonRecord>();
  private readonly observedOptions = new Map<string, unknown>();
  private configWaiter?: { id: string; value: string; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

  constructor(
    factory: AgyAcpProcessFactory,
    ctx: AdapterLaunchContext,
    options: AgyAcpLaneOptions = {},
  ) {
    super(
      {
        label: "Agy ACP",
        source: "agy.acp",
        errorPrefix: "agy",
        includeRpcErrorDataDetail: true,
        permissionMode: "active_session",
      },
      factory,
      ctx,
      options,
    );
  }

  protected override onStartBegin(input: LaneStartInput): void {
    this.resumedSession = Boolean(input.sessionId ?? this.ctx.config.sessionId);
  }

  protected override onSpawned(spawned: AgySpawnedProcess, ctx: AdapterLaunchContext): void {
    this.stateHome = spawned.stateHome ?? agyStateHome(process.env, ctx.workingDirectory);
    this.appDataDir = spawned.appDataDir ?? agyAppDataDir(process.env);
  }

  protected override beforeReady(sessionId: string): void {
    this.executionReader = this.options.executionReader
      ?? new NativeExecutionReader(
        this.stateHome,
        sessionId,
        undefined,
        isAgyVersionAtLeast(this.nativeVersion, [1, 5, 16], 2),
        this.appDataDir,
      );
  }

  protected override async admitInitialPrompt(input: LaneStartInput, sessionId: string): Promise<LaneAdmission> {
    this.activityReader?.close?.();
    this.activityReader = this.options.activityReader
      ?? new NativeSessionActivityReader(
        this.stateHome,
        sessionId,
        this.nativeVersion,
        undefined,
        this.appDataDir,
        true,
      );
    await this.refreshActivity();
    this.scheduleActivity();
    const admission = await this.admitRoot(input.text, input.inputs);
    if (!admission.ok) throw new AcpIncompatibleError(admission.error ?? "Native execution state unavailable");
    return admission;
  }

  protected override mapStartError(error: unknown): LaneAdmission | null {
    if (error instanceof Error && /authentication (required|failed)|not authenticated|sign[ -]?in required/i.test(error.message)) {
      return {
        ok: false,
        reason: "authentication",
        error: "Antigravity CLI authentication is unavailable. Run the configured Antigravity CLI in a terminal, complete sign-in, then retry.",
      };
    }
    return null;
  }

  async send(input: LaneSendInput): Promise<LaneAdmission> {
    if (!this.ready || !this.process || this.isClosed()) return { ok: false, reason: "closed" };
    if (this.finishing || this.admitting) return { ok: false, reason: "runtime_busy", error: "Agy ACP root boundary is being verified" };
    if (input.mode === "busy") {
      if (this.currentPromptRequestId === null) {
        return { ok: false, reason: "runtime_busy", error: "Agy ACP has no active prompt to steer" };
      }
      return this.admitPrompt(input.text, "steer", input.inputs);
    }
    if (this.currentPromptRequestId !== null) {
      return { ok: false, reason: "runtime_busy", error: "Agy ACP prompt is still active" };
    }
    return await this.admitRoot(input.text, input.inputs);
  }

  protected override onStopReset(): void {
    this.clearActivityTimer();
    this.closeActivityReaderWhenIdle();
    this.childProgressBaseline = null;
    this.postTurnSettleUntil = null;
    this.lastSessionProgressAt = null;
    this.toolCalls.clear();
    this.rejectAllPending(new Error("Agy ACP lane stopped"));
    this.promptOutcomes.clear();
    this.observedPrompts.clear();
    this.usage.reset();
    this.rejectConfigWaiter(new Error("Antigravity CLI lane stopped"));
  }

  protected override onProcessTerminalCleanup(error: Error): void {
    this.clearActivityTimer();
    this.closeActivityReaderWhenIdle();
    this.postTurnSettleUntil = null;
    this.lastSessionProgressAt = null;
    this.rejectConfigWaiter(error);
    this.toolCalls.clear();
  }

  private closeActivityReaderWhenIdle(): void {
    const reader = this.activityReader;
    if (!reader?.close) return;
    if (this.activityRead) {
      void this.activityRead.finally(() => {
        if (this.requestedStopReason || this.processTerminal) reader.close?.();
      });
      return;
    }
    reader.close();
  }

  protected override onBackgroundPermissionAllowed(): void {
    this.markUnownedContent();
    this.observeOutsideWork();
  }

  protected override async stopPhysicalOnce(input: LaneStopInput): Promise<void> {
    const deadline = Date.now() + (input.forceAfterMs ?? SESSION_STOP_GRACE_MS);
    await this.spawnPromise?.catch(() => undefined);
    const proc = this.process;
    if (!proc) return;
    let closeAcknowledged = false;
    if (this.nativeClose && this.sessionId && !this.isClosed() && deadline > Date.now()) {
      try {
        await this.request("session/close", { sessionId: this.sessionId }, Math.max(1, deadline - Date.now())).promise;
        closeAcknowledged = true;
      } catch {}
    }
    await stopSpawnedProcess(proc, {
      graceMs: closeAcknowledged ? 0 : Math.max(0, deadline - Date.now()),
      signal: input.signal,
      closed: this.isClosed(),
    });
    await this.executionRead?.catch(() => undefined);
    await this.activityRead;
    this.activityReader?.close?.();
    this.activityReader = undefined;
  }

  protected override async handshake(ctx: AdapterLaunchContext): Promise<void> {
    const initialize = await this.initializeAcp(resolveAlookClientInfo());
    const capabilities = asRecord(initialize.agentCapabilities);
    this.nativeClose = asRecord(asRecord(capabilities?.sessionCapabilities)?.close) !== null;
    if (asRecord(initialize.agentInfo)?.name !== "Antigravity ACP Server") {
      throw new AcpIncompatibleError("Expected the native Antigravity CLI ACP server");
    }
    const version = asRecord(initialize.agentInfo)?.version;
    if (typeof version !== "string" || !isAgyVersionAtLeast(version, MIN_AGY_VERSION)) {
      throw new AcpIncompatibleError(
        `Antigravity CLI >= 1.5.1 is required (found ${typeof version === "string" && version.trim() ? version.trim() : "unknown"}). Please upgrade agy.`,
      );
    }
    this.nativeVersion = version;
    if (!asRecord(asRecord(initialize.agentCapabilities)?.sessionCapabilities)?.resume) {
      throw new AcpIncompatibleError("Antigravity CLI ACP does not support native session resume");
    }

    const session = await this.openOrResumeSession(ctx, {
      resumeMethod: "session/resume",
      beforeResume: (sessionId) => this.confirmResumeCwd(sessionId, ctx.workingDirectory),
      isMissingSessionError: (error, sessionId) => this.isAgyMissingSessionError(error, sessionId),
      missingSessionMessage:
        "Agy session cannot be loaded through ACP; reset this agent to start a new ACP session",
    });
    const nativeModel = acpModelObservation(session);
    if (nativeModel) this.emitRuntimeEvent(nativeModel);
    await this.configureModel(session, ctx);
  }

  private isAgyMissingSessionError(error: unknown, sessionId: string): boolean {
    const message = error instanceof Error ? error.message : String(error);
    if (!/\bfailed to read session\b/i.test(message)) return false;
    const exists = this.options.hasSessionDatabase
      ? this.options.hasSessionDatabase(sessionId)
      : hasNativeSessionDatabase(this.stateHome, sessionId, this.appDataDir);
    return !exists;
  }

  private async confirmResumeCwd(sessionId: string, cwd: string): Promise<void> {
    const workspaces = await (this.options.readSessionWorkspaces
      ? this.options.readSessionWorkspaces(sessionId)
      : readNativeSessionWorkspaces(this.stateHome, sessionId, undefined, this.appDataDir));
    if (!workspaces || workspaces.length === 0) return;
    const resolvedTarget = resolve(cwd);
    let realTarget: string | undefined;
    for (const recorded of workspaces) {
      let actual = recorded;
      if (actual.startsWith("file:")) {
        try { actual = fileURLToPath(actual); } catch { continue; }
      }
      if (process.platform === "win32" && /^\/[a-z]:[\/]/i.test(actual)) actual = actual.slice(1);
      if (resolve(actual) === resolvedTarget) return;
      try {
        realTarget ??= await realpath(cwd);
        if (await realpath(actual) === realTarget) return;
      } catch {}
    }
    throw new AcpResetRequiredError("Antigravity CLI saved session directory differs; reset explicitly before starting elsewhere");
  }

  private rememberConfig(value: unknown, observed = false): void {
    const options = asRecord(value)?.configOptions;
    if (!Array.isArray(options)) return;
    for (const item of options) {
      const option = asRecord(item);
      if (typeof option?.id !== "string") continue;
      this.configOptions.set(option.id, option);
      if (observed) this.observedOptions.set(option.id, option.currentValue);
    }
    const waiter = this.configWaiter;
    if (waiter && this.observedOptions.get(waiter.id) === waiter.value) {
      clearTimeout(waiter.timer);
      this.configWaiter = undefined;
      waiter.resolve();
    }
  }

  private selectValues(id: string): string[] {
    const values: string[] = [];
    const walk = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        const option = asRecord(item);
        if (typeof option?.value === "string") values.push(option.value);
        walk(option?.options);
      }
    };
    walk(this.configOptions.get(id)?.options);
    return values;
  }

  private async setOption(id: string, value: string): Promise<void> {
    if (!this.selectValues(id).includes(value)) throw new AcpIncompatibleError(`Antigravity CLI did not offer configured ${id}: ${value}`);
    this.observedOptions.delete(id);
    const observed = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.configWaiter = undefined;
        reject(new AcpIncompatibleError(`Antigravity CLI did not confirm ${id}: ${value}`));
      }, this.handshakeTimeoutMs());
      timer.unref?.();
      this.configWaiter = { id, value, resolve, reject, timer };
    });
    void observed.catch(() => {});
    try {
      const response = await this.call("session/set_config_option", { sessionId: this.sessionId, configId: id, value });
      this.rememberConfig(response);
      if (this.configOptions.get(id)?.currentValue !== value) throw new AcpIncompatibleError(`Antigravity CLI returned a different ${id}`);
      await observed;
    } catch (error) {
      const waiter = this.configWaiter;
      if (waiter) { clearTimeout(waiter.timer); this.configWaiter = undefined; waiter.reject(error instanceof Error ? error : new Error(String(error))); }
      throw error;
    }
  }

  private async configureModel(session: JsonRecord, ctx: AdapterLaunchContext): Promise<void> {
    this.rememberConfig(session);
    const requested = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
    let model = requested.model;
    let effort = requested.reasoningEffort;
    const modelValues = this.selectValues("model");
    const legacy = asRecord(session.models);
    const available = Array.isArray(legacy?.availableModels) ? legacy.availableModels : [];
    if ((model || effort) && modelValues.length === 0 && available.length === 0) {
      throw new AcpTransientStartError("Antigravity CLI model catalog is temporarily unavailable");
    }
    if (model && !modelValues.includes(model)) {
      if (!available.some((item) => asRecord(item)?.modelId === model)) throw new AcpIncompatibleError("Configured Antigravity CLI model is unavailable");
      const family = modelValues.filter((value) => model!.startsWith(value + "-")).sort((a, b) => b.length - a.length)[0];
      if (!family) throw new AcpIncompatibleError("Configured Antigravity CLI model has no native family");
      effort ??= model.slice(family.length + 1);
      model = family;
    }
    if (model) await this.setOption("model", model);
    if (effort) await this.setOption("thought_level", effort);
    this.emitRuntimeEvent({
      kind: "configuration_observed",
      observation: {
        evidence: "observed", effective: "current",
        ...(typeof this.configOptions.get("model")?.currentValue === "string" ? { model: this.configOptions.get("model")!.currentValue as string } : {}),
        ...(effort ? { reasoningEffort: effort } : {}),
      },
    });
  }

  async updateSettings(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> {
    if (input.model !== undefined) return { status: "unsupported" };
    if (!this.ready || this.isClosed()) return { status: "failed", error: { category: "process", code: "settings_session_unavailable", message: "Antigravity CLI session is unavailable", retryable: true } };
    if (this.currentPromptRequestId !== null) return { status: "failed", error: { category: "configuration", code: "settings_runtime_busy", message: "Antigravity CLI settings require an idle session", retryable: true } };
    if (!input.reasoningEffort) return { status: "unsupported" };
    try {
      await this.setOption("thought_level", input.reasoningEffort);
      return { status: "acknowledged", effective: "next_turn" };
    } catch (error) {
      return { status: "failed", error: { category: "configuration", code: "settings_update_failed", message: String(error), retryable: true } };
    }
  }

  private async admitRoot(text: string, inputs: readonly InputReference[] = []): Promise<LaneAdmission> {
    this.admitting = true;
    try {
      const read = this.executionReader!.checkpoint();
      this.executionRead = read;
      const checkpoint = await read;
      if (!this.ready || this.requestedStopReason || this.isClosed()) return { ok: false, reason: "closed" };
      const childBaseline = await this.readChildProgress();
      if (!this.ready || this.requestedStopReason || this.isClosed()) return { ok: false, reason: "closed" };
      if (childBaseline) this.childProgressBaseline = toChildProgressMap(childBaseline);
      this.executionCheckpoint = checkpoint;
      this.executionIsolated = !this.unownedContent && !this.hasPendingActiveTools();
      return this.admitPrompt(text, "prompt", inputs);
    } catch {
      return { ok: false, reason: "runtime_error", error: "Antigravity CLI native execution state cannot be verified. A readable native conversation database and the packaged SQLite runtime are required." };
    } finally { this.executionRead = undefined; this.admitting = false; }
  }

  private admitPrompt(text: string, delivery: "prompt" | "steer" = "prompt", inputs: readonly InputReference[] = []): LaneAdmission {
    if (!this.sessionId) return { ok: false, reason: "not_ready", error: "Agy ACP session is not ready" };
    const requestId = ++this.requestSequence;
    const prompt: AgyPromptRequest = {
      requestId,
      receipt: `agy:acp:${requestId}`,
      inputs, text, steered: delivery === "steer",
    };
    const previousPromptRequestId = this.currentPromptRequestId;
    const previousTerminalOwner = this.terminalOwner;
    const previousToolCalls = new Map(this.toolCalls);
    if (delivery === "prompt") this.terminalOwner = prompt.receipt;
    this.currentPromptRequestId = requestId;
    if (delivery === "prompt") {
      this.contentOwner = !this.unownedContent && !this.hasPendingActiveTools() ? prompt.receipt : undefined;
      this.promptOutcomes.clear();
      this.observedPrompts.clear();
      this.loopStartedAt = new Date().toISOString();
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
      if (delivery === "steer") throw this.failActiveWriteError(error);
      throw error;
    }
    if (delivery === "prompt") {
      this.postTurnSettleUntil = null;
      this.lastSessionProgressAt = null;
    }
    return { ok: true, acceptedAs: delivery, receipt: prompt.receipt };
  }

  protected override completePrompt(prompt: AgyPromptRequest, value: unknown): void {
    if (!this.terminalOwner) return;
    const result = asRecord(value);
    if (typeof result?.stopReason !== "string" || !ACP_PROMPT_STOP_REASONS.has(result.stopReason)) {
      this.failPrompt(prompt, new Error("Antigravity CLI prompt response has no supported stopReason"), "agy.invalid_response");
      return;
    }
    this.promptOutcomes.set(prompt.requestId, { stopReason: result.stopReason, ...(asRecord(result.usage) ? { usage: asRecord(result.usage)! } : {}) });
    this.finishLoop();
  }

  protected override failPrompt(prompt: AgyPromptRequest, error: unknown, code = "agy.prompt_failed"): void {
    if (!this.terminalOwner) return;
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (prompt.steered && error instanceof AcpRpcError) {
      this.emitRuntimeEvent({
        kind: "input_returned",
        inputs: prompt.inputs,
        evidence: "explicitly_rejected",
        reason: code,
        retryable: true,
      });
    } else {
      this.promptOutcomes.set(prompt.requestId, { stopReason: "failed", error: normalized });
    }
    this.finishLoop();
  }

  private finishLoop(): void {
    if (this.finishing || !this.terminalOwner || [...this.pending.values()].some((value) => value.kind === "prompt")) return;
    this.finishing = true;
    const owner = this.terminalOwner;
    void this.verifyLoop(owner);
  }

  private async verifyLoop(owner: string): Promise<void> {
    let nativeOutcome: "success" | "interrupted" | "failed" | "unknown" = "failed";
    let nativeErrorMessage: string | undefined;
    let verificationError: Error | undefined;
    try {
      if (!this.executionReader || !this.executionCheckpoint) throw new Error("Native execution checkpoint missing");
      const read = this.executionReader.terminal(this.executionCheckpoint);
      this.executionRead = read;
      const terminal = await read;
      nativeOutcome = terminal.outcome;
      nativeErrorMessage = terminal.errorMessage;
      if (!this.executionIsolated) {
        nativeOutcome = "unknown";
        nativeErrorMessage = undefined;
      }
    } catch {
      if (this.executionIsolated) verificationError = new Error("Antigravity CLI native execution terminal could not be verified");
      else nativeOutcome = "unknown";
    }
    finally { this.executionRead = undefined; }
    if (this.terminalOwner !== owner || this.requestedStopReason || this.processTerminal) return;
    if (this.hasPendingActiveTools()) this.markUnownedContent();
    this.postTurnSettleUntil = !this.hasPendingActiveTools() && !this.unownedContent
      ? this.now() + (this.options.postTurnActivitySettleMs ?? POST_TURN_ACTIVITY_SETTLE_MS)
      : null;
    this.observeOutsideWork();
    void this.refreshActivity();
    this.finishing = false;
    const outcomes = [...this.promptOutcomes].sort(([a], [b]) => b - a);
    let latest = outcomes.find(([, outcome]) => outcome.error)?.[1] ?? outcomes[0]?.[1];
    if (verificationError || nativeOutcome === "failed") {
      const error = verificationError
        ?? (nativeErrorMessage ? new Error(nativeErrorMessage) : undefined)
        ?? latest?.error
        ?? new Error("Antigravity CLI native executor failed");
      latest = { stopReason: "failed", error };
    } else if (!latest?.error && nativeOutcome === "interrupted") latest = { ...latest, stopReason: "cancelled" };
    const terminalOwner = this.terminalOwner;
    const usage = outcomes.find(([, outcome]) => outcome.usage)?.[1].usage;
    const projected = usage && this.sessionId
      ? this.usage.project({
        runtime: "antigravity-cli",
        backendSessionId: this.sessionId,
        providerRecordId: terminalOwner,
        source: "agy.acp",
        input: usage.inputTokens,
        output: usage.outputTokens,
        reasoning: usage.thoughtTokens === null ? undefined : usage.thoughtTokens,
        cacheRead: usage.cachedReadTokens === null ? undefined : usage.cachedReadTokens,
        cacheWrite: usage.cachedWriteTokens === null ? undefined : usage.cachedWriteTokens,
        ...resolveAgyUsageProfile(usage),
      })
      : null;
    if (projected?.kind === "telemetry" && projected.name === "token_usage") {
      this.emitRuntimeEvent({
        ...projected,
        identity: {
          source: `${this.usageSource}:${this.sessionId}`, index: Number(terminalOwner.split(":").at(-1)), occurredAt: this.loopStartedAt,
        },
      });
    }
    this.emitRuntimeEvent({ kind: "telemetry", name: "token_usage_status", source: "agy.acp", status: projected ? "available" : "unavailable" });
    this.usage.reset();
    this.currentPromptRequestId = null;
    this.terminalOwner = null;
    this.contentOwner = undefined;
    this.lastSessionProgressAt = null;
    this.promptOutcomes.clear();
    this.observedPrompts.clear();
    if (!latest) {
      this.emitRuntimeEvent({ kind: "error", code: "agy.missing_outcome", message: "Antigravity CLI loop ended without a native outcome" });
    } else if (latest.error) {
      const code = isRuntimeAuthError(latest.error)
        ? "agy.unauthorized"
        : isRuntimeRateLimitError(latest.error)
          ? "agy.rate_limited"
          : "agy.prompt_failed";
      this.emitRuntimeEvent({ kind: "error", code, message: latest.error.message });
    }
    this.emitRuntimeEvent({
      kind: "turn_end", sessionId: this.sessionId ?? undefined, turnOwner: terminalOwner,
      outcome: latest?.stopReason === "cancelled" ? "interrupted" : latest?.stopReason === "end_turn" ? nativeOutcome === "unknown" ? "unknown" : "success" : "failed",
      stopReason: latest?.stopReason,
      ...(latest?.stopReason === "cancelled" ? { pendingContent: "discard" as const } : {}),
    });
  }

  protected override handleSessionUpdate(params: unknown): void {
    const payload = asRecord(params);
    if (!payload || payload.sessionId !== this.sessionId) {
      this.diagnostic("warning", "Agy ACP emitted an update for a different session");
      return;
    }
    const observedModel = acpModelObservation(payload.update);
    if (observedModel) this.emitRuntimeEvent(observedModel);
    const configuration = asRecord(payload.update);
    if (configuration?.sessionUpdate === "config_option_update") {
      this.rememberConfig(configuration, true);
      return;
    }
    if (!this.ready || this.requestedStopReason || this.processTerminal) return;
    const update = asRecord(payload.update) ?? {};
    const updateType = update?.sessionUpdate;
    switch (updateType) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = asRecord(update.content);
        if (content?.type === "text" && typeof content.text === "string") {
          const isMessage = updateType === "agent_message_chunk";
          const sessionScoped = this.isSessionScopedEvent(this.contentOwner);
          if (sessionScoped) {
            this.markUnownedContent();
            this.observeOutsideWork();
            if (content.text.length > 0) this.emitSessionProgress(isMessage ? "session_message" : "session_reasoning");
          }
          this.emitRuntimeEvent({
            kind: isMessage ? "assistant_message_delta" : "assistant_reasoning_delta",
            text: content.text,
            ...(sessionScoped ? { attribution: { scope: "session" as const } } : {}),
          });
        }
        return;
      }
      case "user_message_chunk": {
        const content = asRecord(update.content);
        if (content?.type !== "text" || typeof content.text !== "string") return;
        const matching = [...this.pending.values()].find((value) => value.kind === "prompt" && value.prompt.text === content.text && !this.observedPrompts.has(value.prompt.requestId));
        if (matching?.kind === "prompt") {
          this.observedPrompts.add(matching.prompt.requestId);
          this.emitRuntimeEvent({ kind: "input_observed", inputs: matching.prompt.inputs, evidence: "user_message" });
        }
        return;
      }
      case "session_info_update":
      case "available_commands_update":
        return;
      case "usage_update": {
        const context = contextUsageTelemetry("agy.acp", update.used, update.size);
        if (context) this.emitRuntimeEvent(context);
        return;
      }
      case "tool_call": {
        if (typeof update.toolCallId !== "string" || typeof update.title !== "string") {
          this.diagnostic("warning", "Agy ACP emitted a malformed tool_call update");
          return;
        }
        if (this.completedTools.has(update.toolCallId)) return;
        let tool = this.toolCalls.get(update.toolCallId);
        const daemon = isDaemonToolInput(update.rawInput);
        if (!tool) {
          tool = {
            name: typeof update.name === "string" ? update.name : update.title,
            owner: this.contentOwner,
            daemon,
          };
          this.toolCalls.set(update.toolCallId, tool);
          const sessionScoped = this.isSessionScopedEvent(tool.owner);
          if (sessionScoped) this.emitSessionProgress("session_tool_call");
          this.emitRuntimeEvent({
            kind: "tool_call", callId: update.toolCallId, name: tool.name, input: update.rawInput,
            ...(sessionScoped ? { attribution: { scope: "session" as const } } : {}),
          });
        } else {
          if (daemon) tool.daemon = true;
          if (!isTerminalToolStatus(update.status) && this.isSessionScopedEvent(tool.owner)) {
            this.emitSessionProgress("session_tool_update");
          }
        }
        this.observeOutsideWork();
        if (isTerminalToolStatus(update.status)) this.finishTool(update, tool);
        return;
      }
      case "tool_call_update": {
        if (typeof update.toolCallId !== "string") return;
        const tool = this.toolCalls.get(update.toolCallId);
        if (!tool) return;
        if (isDaemonToolInput(update.rawInput) && !tool.daemon) {
          tool.daemon = true;
          this.publishActivity();
        }
        if (isTerminalToolStatus(update.status)) {
          this.finishTool(update, tool);
        } else if (this.isSessionScopedEvent(tool.owner)) {
          this.emitSessionProgress("session_tool_update");
        }
        return;
      }
      case "plan": {
        const sessionScoped = this.isSessionScopedEvent(this.contentOwner);
        if (sessionScoped) this.emitSessionProgress("session_plan");
        this.emitRuntimeEvent({
          kind: "internal_progress",
          source: "agy.acp",
          itemType: "plan",
          ...(sessionScoped ? { attribution: { scope: "session" as const } } : {}),
        });
        return;
      }
      default:
        this.diagnostic("warning", `Unsupported Agy ACP session update: ${this.safeLabel(updateType)}`);
    }
  }

  private finishTool(update: JsonRecord, tool: { name: string; owner?: string; daemon: boolean }): void {
    this.toolCalls.delete(update.toolCallId as string);
    this.completedTools.add(update.toolCallId as string);
    if (this.completedTools.size > 4096) this.completedTools.delete(this.completedTools.values().next().value!);
    const sessionScoped = this.isSessionScopedEvent(tool.owner);
    if (sessionScoped) {
      if (!tool.daemon) this.markUnownedContent();
      this.emitSessionProgress("session_tool_output");
    }
    this.observeOutsideWork();
    this.emitRuntimeEvent({
      kind: "tool_output", callId: update.toolCallId as string, name: tool.name,
      outcome: update.status === "completed" ? "success" : "failed", output: update.rawOutput ?? update.content,
      ...(sessionScoped ? { attribution: { scope: "session" as const } } : {}),
    });
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private hasActiveRootTurn(): boolean {
    return this.currentPromptRequestId !== null && this.terminalOwner !== null && !this.finishing;
  }

  private isSessionScopedEvent(owner?: string): boolean {
    return !owner || owner !== this.terminalOwner;
  }

  private markUnownedContent(): void {
    this.unownedContent = true;
    this.postTurnSettleUntil = null;
  }

  private emitSessionProgress(itemType: string): void {
    if (!this.hasActiveRootTurn()) return;
    const now = this.now();
    const minIntervalMs = this.options.sessionProgressMinIntervalMs ?? SESSION_PROGRESS_HEARTBEAT_MIN_INTERVAL_MS;
    if (this.lastSessionProgressAt !== null && now - this.lastSessionProgressAt < minIntervalMs) return;
    this.lastSessionProgressAt = now;
    this.emitRuntimeEvent({
      kind: "internal_progress",
      source: "agy.acp",
      itemType,
    });
  }

  private hasPendingActiveTools(): boolean {
    for (const tool of this.toolCalls.values()) {
      if (!tool.daemon) return true;
    }
    return false;
  }

  private publishActivity(): void {
    if (!this.ready || this.requestedStopReason || this.processTerminal) return;
    const status = this.hasPendingActiveTools() ? "running" : this.nativeActivity;
    if (status === this.publishedActivity) return;
    this.publishedActivity = status;
    this.emitRuntimeEvent({ kind: "session_activity", observation: { status, source: "agy.native" } });
  }

  private observeOutsideWork(): void {
    this.activityRevision += 1;
    this.nativeActivity = "unknown";
    this.publishActivity();
  }

  private async readChildProgress(): Promise<readonly NativeChildConversationProgress[] | null> {
    if (!this.activityReader?.childProgress) return null;
    try {
      return await this.activityReader.childProgress();
    } catch {
      return null;
    }
  }

  private observeChildProgress(children: readonly NativeChildConversationProgress[] | null): void {
    if (!children || !this.hasActiveRootTurn()) return;
    if (this.childProgressBaseline === null) {
      this.childProgressBaseline = toChildProgressMap(children);
      if (!this.resumedSession && children.length > 0) {
        this.emitRuntimeEvent({
          kind: "internal_progress",
          source: "agy.native",
          itemType: "subagent_progress",
        });
      }
      return;
    }
    let advanced = false;
    for (const child of children) {
      const previous = this.childProgressBaseline.get(child.conversationId);
      if (
        !previous
        || child.stepCount > previous.stepCount
        || timestampAdvanced(previous.lastModifiedTime, child.lastModifiedTime)
      ) {
        advanced = true;
      }
      this.childProgressBaseline.set(child.conversationId, {
        stepCount: Math.max(previous?.stepCount ?? 0, child.stepCount),
        lastModifiedTime: previous && !timestampAdvanced(previous.lastModifiedTime, child.lastModifiedTime)
          ? previous.lastModifiedTime
          : child.lastModifiedTime,
      });
    }
    while (this.childProgressBaseline.size > 256) {
      this.childProgressBaseline.delete(this.childProgressBaseline.keys().next().value!);
    }
    if (advanced) {
      this.emitRuntimeEvent({
        kind: "internal_progress",
        source: "agy.native",
        itemType: "subagent_progress",
      });
    }
  }

  private refreshActivity(): Promise<void> {
    if (this.activityRead) return this.activityRead;
    if (!this.ready || !this.activityReader || this.requestedStopReason || this.processTerminal) return Promise.resolve();
    const revision = this.activityRevision;
    const startedWhileIdle = this.currentPromptRequestId === null;
    const reading = (async () => {
      let status: "running" | "idle" | "unknown" = "unknown";
      try { status = await this.activityReader!.activity(); } catch {}
      if (!this.ready || this.requestedStopReason || this.processTerminal) return;
      if (revision === this.activityRevision) this.nativeActivity = status;
      if (status === "idle") {
        this.postTurnSettleUntil = null;
        if (
          revision === this.activityRevision
          && !this.hasPendingActiveTools()
          && this.currentPromptRequestId === null
        ) {
          this.unownedContent = false;
        }
      } else if (status === "running" && this.currentPromptRequestId === null) {
        const withinSettleWindow = !startedWhileIdle
          || (this.postTurnSettleUntil !== null && this.now() < this.postTurnSettleUntil);
        if (!withinSettleWindow) this.markUnownedContent();
      }
      this.publishActivity();
      if (this.hasActiveRootTurn()) {
        const children = await this.readChildProgress();
        if (!this.ready || this.requestedStopReason || this.processTerminal) return;
        this.observeChildProgress(children);
      }
    })();
    this.activityRead = reading;
    void reading.finally(() => { if (this.activityRead === reading) this.activityRead = undefined; });
    return reading;
  }

  private clearActivityTimer(): void {
    if (!this.activityTimer) return;
    clearTimeout(this.activityTimer);
    this.activityTimer = undefined;
  }

  private rejectConfigWaiter(error: Error): void {
    const waiter = this.configWaiter;
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.configWaiter = undefined;
    waiter.reject(error);
  }

  private scheduleActivity(): void {
    if (!this.ready || this.requestedStopReason || this.processTerminal || this.activityTimer) return;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined;
      void this.refreshActivity().then(() => this.scheduleActivity());
    }, this.options.activityPollMs ?? 1_000);
    this.activityTimer.unref?.();
  }
}
