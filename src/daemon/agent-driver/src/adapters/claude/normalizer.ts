import { messageModelObservation } from "../../internal/model-observation.js";
/**
 * ClaudeEventNormalizer — turns Claude Code's stream-json output into the
 * uniform `AdapterEvent` vocabulary.
 *
 * Claude emits one JSON object per line. The shapes we care about:
 *   - `{type:"system", subtype:"init", session_id}`            → session_init
 *   - `{type:"system", subtype:"status", status:"compacting"}` → compaction_started
 *   - `{type:"system", subtype:"compact_boundary"}`            → compaction_finished
 *   - `{type:"system", subtype:"status"|"stream_event"}`       → internal_progress
 *   - `{type:"assistant", message:{content:[…]}}`              → thinking / text / tool_call
 *   - `{type:"user", message:{content:[tool_result]}}`         → tool_output
 *   - `{type:"result", …}`                                     → telemetry + turn_end / error
 *
 * The `session_id` on any line keeps `currentSessionId` fresh for resume.
 */
import type { InputReference, TokenUsageModelDelta } from "../../contract.js";
import type { AdapterEvent } from "../../internal/adapter.js";
import { contextUsageTelemetry, SettledUsageProjector, sumContextUsageTokens } from "../../internal/token-usage.js";
import { tryParseJsonLine } from "../../internal/utils.js";
import type { ClaudeTurnProtocol } from "./turn-protocol.js";
import {
  classifyClaudeError,
  parseClaudeRateLimitEvent,
  type ClaudeRateLimitHint,
} from "./rate-limit.js";

const API_ERROR_RE = /API Error:.*(?:Connection error|\b[45]\d{2}\b)/i;
const CLAUDE_RESULT_ERROR_CODES = new Map([
  ["error_max_turns", "claude.error_max_turns"],
  ["error_during_execution", "claude.error_during_execution"],
  ["error_max_budget_usd", "claude.error_max_budget_usd"],
  ["error_max_structured_output_retries", "claude.error_max_structured_output_retries"],
]);
const CLAUDE_INTERRUPT_TERMINAL_REASONS = new Set(["aborted_streaming", "aborted_tools"]);
const SYNTHETIC_CLAUDE_MODEL = "<synthetic>";
const CLAUDE_USAGE_COMPONENTS = [
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
] as const;

interface ClaudeModelUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  costUSD: number;
}

interface ClaudeModelUsageProjection {
  highWater: Map<string, ClaudeModelUsageSnapshot>;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  byModel: TokenUsageModelDelta[];
}

function safeCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function safeMoney(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function safeAdd(left: number, right: number): number | null {
  const total = left + right;
  return Number.isSafeInteger(total) ? total : null;
}

function equalCost(left: number, right: number): boolean {
  return Math.abs(left - right) <= Math.max(1e-12, Math.abs(right) * 1e-9);
}

function isSyntheticClaudeModel(model: unknown): boolean {
  if (typeof model === "string") return model.trim() === SYNTHETIC_CLAUDE_MODEL;
  if (model && typeof model === "object" && !Array.isArray(model)) {
    const rec = model as Record<string, unknown>;
    return rec.id === SYNTHETIC_CLAUDE_MODEL || rec.modelID === SYNTHETIC_CLAUDE_MODEL;
  }
  return false;
}

function extractSyntheticText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
      parts.push(block.text);
    }
  }
  return parts.join("").trim();
}

function extractResultErrors(errors: unknown): string {
  if (!Array.isArray(errors)) return "";
  return errors
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim())
    .join("\n");
}

export class ClaudeEventNormalizer {
  private currentSession: string | null = null;
  private readonly usageProjector = new SettledUsageProjector();
  private claudeUsageSession: string | null = null;
  private claudeModelUsageHighWater = new Map<string, ClaudeModelUsageSnapshot>();
  private claudeUsageMode: "unknown" | "legacy" | "model_usage" | "invalid" = "unknown";
  private suppressPendingContent = false;
  private syntheticAssistantErrorText: string | null = null;
  private syntheticAssistantErrorCode: string | null = null;
  private pendingRateLimitHint: ClaudeRateLimitHint | null = null;
  private syntheticStreamMessage = false;
  private emittedAssistantBlocks = new Map<string, string>();
  private contextState = {
    model: null as string | null,
    used: null as number | null,
    window: null as number | null,
    emittedLimit: null as number | null,
    msgId: null as string | null,
  };

  constructor(private readonly turnProtocol?: ClaudeTurnProtocol) {}

  beginTurn(): void {
    this.usageProjector.reset();
    this.suppressPendingContent = false;
    this.syntheticAssistantErrorText = null;
    this.syntheticAssistantErrorCode = null;
    this.pendingRateLimitHint = null;
    this.syntheticStreamMessage = false;
    this.emittedAssistantBlocks.clear();
    this.contextState.msgId = null;
  }

  get currentSessionId(): string | null {
    return this.currentSession;
  }

  normalizeLine(line: string): AdapterEvent[] {
    const event = tryParseJsonLine(line) as any;
    if (!event) return [];
    if (typeof event.parent_tool_use_id === "string" && event.parent_tool_use_id) {
      if (event.type === "assistant" && isSyntheticClaudeModel(event.message?.model)) return [];
      const attribution = { scope: "child", parentCallId: event.parent_tool_use_id } as const;
      const activity: AdapterEvent[] = [];
      const model = event.type === "assistant" ? messageModelObservation(event.message) : undefined;
      if (model) activity.push({ ...model, attribution });
      for (const block of event.message?.content ?? []) {
        if (block.type === "text") activity.push({ kind: "assistant_message_completed", text: block.text, attribution });
        else if (block.type === "thinking") activity.push({ kind: "assistant_reasoning_completed", text: block.thinking, attribution });
        else if (block.type === "tool_use") activity.push({ kind: "tool_call", callId: block.id, name: block.name, input: block.input, attribution });
        else if (block.type === "tool_result") activity.push({ kind: "tool_output", callId: block.tool_use_id, name: "", outcome: block.is_error ? "failed" : "success", output: block.content, attribution });
      }
      if (event.type === "result") activity.push({ kind: "turn_end", outcome: event.is_error ? "failed" : "success", attribution });
      return activity;
    }
    if (typeof event?.session_id === "string" && event.session_id) {
      if (this.currentSession !== null && this.currentSession !== event.session_id) {
        this.contextState = { model: null, used: null, window: null, emittedLimit: null, msgId: null };
      }
      this.currentSession = event.session_id;
    }

    const out: AdapterEvent[] = [];
    switch (event?.type) {
      case "system":
        if (event.subtype === "init" || this.acceptsTurnWork()) this.handleSystem(event, out);
        break;
      case "assistant":
        if (this.acceptsTurnWork()) this.handleAssistant(event, out);
        break;
      case "stream_event":
        if (this.acceptsTurnWork()) this.handleStreamEvent(event, out);
        break;
      case "user":
        this.handleUser(event, out);
        break;
      case "rate_limit_event":
        this.handleRateLimitEvent(event);
        break;
      case "result":
        this.handleResult(event, out);
        break;
    }
    return out;
  }

  private handleRateLimitEvent(event: unknown): void {
    const parsed = parseClaudeRateLimitEvent(event);
    if (!parsed) return;
    if (parsed.status?.toLowerCase() === "rejected" || parsed.resetsAt) {
      this.pendingRateLimitHint = parsed;
    }
  }

  private handleSystem(event: any, out: AdapterEvent[]): void {
    if (event.subtype === "init") {
      if (typeof event.model === "string") out.push({ kind: "configuration_observed", observation: { evidence: "observed", effective: "current", model: event.model } });
      out.push({ kind: "session_init", sessionId: event.session_id ?? this.currentSession ?? "" });
      return;
    }
    if (event.subtype === "status" && event.status === "compacting") {
      out.push({ kind: "compaction_started" });
      return;
    }
    if (event.subtype === "compact_boundary") {
      out.push({ kind: "compaction_finished" });
      return;
    }
    if (event.subtype === "status" || event.subtype === "stream_event") {
      out.push({
        kind: "internal_progress",
        source: "claude_system",
        itemType: event.subtype,
        payloadBytes: JSON.stringify(event).length,
      });
    }
  }

  private handleAssistant(event: any, out: AdapterEvent[]): void {
    if (isSyntheticClaudeModel(event?.message?.model)) {
      const syntheticText = extractSyntheticText(event?.message?.content);
      if (syntheticText) this.syntheticAssistantErrorText = syntheticText;
      if (typeof event?.error === "string" && event.error.trim()) {
        this.syntheticAssistantErrorCode = event.error.trim();
      }
      return;
    }
    const model = messageModelObservation(event.message);
    if (model) out.push(model);
    if (typeof event?.message?.model === "string" && event.message.model.trim()) {
      const nextModel = event.message.model.trim();
      if (this.contextState.model !== null && this.contextState.model !== nextModel) {
        this.contextState.window = null;
        this.contextState.emittedLimit = null;
      }
      this.contextState.model = nextModel;
    }
    const msgId = typeof event?.message?.id === "string" && event.message.id ? event.message.id : null;
    this.emitAssistantContextUsage(event?.message?.usage, msgId, out);
    const content = event?.message?.content;
    if (!Array.isArray(content)) return;
    const completedText: string[] = [];
    for (let i = 0; i < content.length; i += 1) {
      const block = content[i];
      if (block?.type === "thinking") {
        const thinking: string = block.thinking ?? "";
        const key = msgId ? `${msgId}:${i}:thinking` : null;
        if (key && this.emittedAssistantBlocks.get(key) === thinking) continue;
        if (key) this.emittedAssistantBlocks.set(key, thinking);
        out.push({ kind: "assistant_reasoning_completed", text: thinking });
      } else if (block?.type === "text") {
        const text: string = block.text ?? "";
        const key = msgId ? `${msgId}:${i}:text` : null;
        if (key && this.emittedAssistantBlocks.get(key) === text) continue;
        if (key) this.emittedAssistantBlocks.set(key, text);
        if (API_ERROR_RE.test(text)) {
          this.suppressPendingContent = true;
          const structuredError = typeof event?.error === "string" ? event.error : undefined;
          this.emitClassifiedError(text, structuredError, "claude.api_error", out);
        }
        else completedText.push(text);
      } else if (block?.type === "tool_use") {
        const callId = typeof block.id === "string" ? block.id : "";
        const key = msgId && callId ? `${msgId}:tool_use:${callId}` : null;
        if (key && this.emittedAssistantBlocks.has(key)) continue;
        if (key) this.emittedAssistantBlocks.set(key, callId);
        out.push({ kind: "tool_call", ...(callId ? { callId } : {}), name: block.name ?? "unknown_tool", input: block.input });
      }
    }
    if (completedText.length > 0) {
      out.push({ kind: "assistant_message_completed", text: completedText.join("") });
    }
  }

  private handleStreamEvent(event: any, out: AdapterEvent[]): void {
    const inner = event?.event;
    if (inner?.type === "message_start") {
      this.syntheticStreamMessage = isSyntheticClaudeModel(inner.message?.model);
      return;
    }
    if (inner?.type === "message_stop") {
      this.syntheticStreamMessage = false;
      return;
    }
    if (this.syntheticStreamMessage || inner?.type !== "content_block_delta") return;
    const delta = inner.delta;
    if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
      out.push({ kind: "assistant_message_delta", text: delta.text });
    } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking.length > 0) {
      out.push({ kind: "assistant_reasoning_delta", text: delta.thinking });
    }
  }

  private handleUser(event: any, out: AdapterEvent[]): void {
    if (event.isReplay === true && typeof event.uuid === "string") {
      this.turnProtocol?.acknowledge(event.uuid);
      const inputs = this.turnProtocol?.inputReferences(event.uuid) ?? [];
      if (inputs.length) out.push({ kind: "input_observed", inputs, evidence: "user_message" });
    }
    if (!this.acceptsTurnWork()) return;
    const content = event?.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block?.type === "tool_result") out.push({ kind: "tool_output", ...(typeof block.tool_use_id === "string" ? { callId: block.tool_use_id } : {}), name: "", outcome: block.is_error ? "failed" : "success", output: block.content });
    }
  }

  private handleResult(event: any, out: AdapterEvent[]): void {
    const rawOwner = typeof event.user_message_uuid === "string" && event.user_message_uuid.length > 0
      ? event.user_message_uuid
      : null;
    const interruptedTerminal = Boolean(
      this.turnProtocol
      && !rawOwner
      && event.subtype === "error_during_execution"
      && CLAUDE_INTERRUPT_TERMINAL_REASONS.has(event.terminal_reason),
    );
    const ownerlessErrorTerminal = Boolean(
      this.turnProtocol
      && !rawOwner
      && !interruptedTerminal
      && (event.is_error === true || CLAUDE_RESULT_ERROR_CODES.has(event.subtype)),
    );
    let unacknowledgedInputs: InputReference[] = [];
    let turnOwner: string | null;
    if (rawOwner) {
      turnOwner = this.turnProtocol?.claimResult(rawOwner) ?? (this.turnProtocol ? null : `claude:${rawOwner}`);
    } else if (interruptedTerminal || ownerlessErrorTerminal) {
      const claimed = this.turnProtocol!.claimOwnerlessTerminal(interruptedTerminal ? "interrupted" : "error");
      turnOwner = claimed?.receipt ?? null;
      unacknowledgedInputs = claimed?.unacknowledgedInputs ?? [];
    } else {
      turnOwner = null;
    }
    if (this.turnProtocol && !turnOwner) return;
    if (unacknowledgedInputs.length > 0) {
      out.push({
        kind: "input_returned",
        inputs: unacknowledgedInputs,
        evidence: "unknown",
        reason: interruptedTerminal
          ? "Claude interrupted before confirming queued input"
          : "Claude errored before confirming queued input",
        retryable: true,
      });
    }
    const capturedSyntheticError = this.syntheticAssistantErrorText;
    const capturedSyntheticCode = this.syntheticAssistantErrorCode;
    const capturedRateLimitHint = this.pendingRateLimitHint;
    this.syntheticAssistantErrorText = null;
    this.syntheticAssistantErrorCode = null;
    this.pendingRateLimitHint = null;
    this.syntheticStreamMessage = false;
    const usage = this.buildUsageTelemetry(event, rawOwner);
    if (usage) out.push(usage);
    this.emitResultContextWindow(event, out);
    if (!interruptedTerminal && (event.is_error || CLAUDE_RESULT_ERROR_CODES.has(event.subtype))) {
      const rawResult = typeof event.result === "string"
        ? event.result
        : event.result != null
          ? String(event.result)
          : "";
      const joinedErrors = extractResultErrors(event.errors);
      const message = rawResult.trim().length > 0
        ? rawResult
        : joinedErrors || capturedSyntheticError || "Claude runtime error";
      const structuredError = typeof event.error === "string" && event.error.trim()
        ? event.error.trim()
        : capturedSyntheticCode ?? undefined;
      this.emitClassifiedError(
        message,
        structuredError,
        CLAUDE_RESULT_ERROR_CODES.get(event.subtype) ?? "claude.result_error",
        out,
        capturedRateLimitHint,
      );
    }
    const discardPending = this.suppressPendingContent;
    this.suppressPendingContent = false;
    out.push({
      kind: "turn_end",
      sessionId: event.session_id ?? this.currentSession ?? undefined,
      ...(turnOwner ? { turnOwner } : {}),
      ...(discardPending ? { pendingContent: "discard" as const } : {}),
      outcome: interruptedTerminal ? "interrupted" : event.is_error || CLAUDE_RESULT_ERROR_CODES.has(event.subtype) ? "failed" : event.subtype === "success" ? "success" : "unknown",
    });
  }

  private emitClassifiedError(
    message: string,
    structuredError: string | undefined,
    fallbackCode: string,
    out: AdapterEvent[],
    rateLimitHint: ClaudeRateLimitHint | null = this.pendingRateLimitHint,
  ): void {
    const classified = classifyClaudeError({
      message,
      ...(structuredError ? { error: structuredError } : {}),
      ...(rateLimitHint ? { rateLimitHint } : {}),
    });
    out.push({
      kind: "error",
      code: classified?.code ?? fallbackCode,
      message: classified?.message ?? message,
      ...(classified?.kind === "auth" ? { category: "authentication" as const } : {}),
      ...(classified ? { retryable: classified.retryable } : {}),
      ...(classified?.resetsAt ? { details: { resetsAt: classified.resetsAt } } : {}),
    });
  }

  private acceptsTurnWork(): boolean {
    return this.turnProtocol?.acceptsTurnWork() ?? true;
  }

  private buildUsageTelemetry(event: any, rootRequestId: string | null): AdapterEvent | null {
    const backendSessionId = event.session_id ?? this.currentSession;
    if (typeof backendSessionId !== "string" || !backendSessionId) return null;
    const providerRecordId = rootRequestId
      ?? (typeof event.request_id === "string" ? event.request_id : "invocation-result");
    const cumulative = this.prepareClaudeModelUsage(event, backendSessionId);
    if (cumulative === null) return null;
    if (cumulative) {
      const hasDelta = cumulative.input > 0
        || cumulative.output > 0
        || cumulative.cacheRead > 0
        || cumulative.cacheWrite > 0;
      if (!hasDelta) {
        this.commitClaudeModelUsage(backendSessionId, cumulative);
        return null;
      }
      const projected = this.usageProjector.project({
        runtime: "claude",
        backendSessionId,
        providerRecordId,
        source: "claude_result_model_usage",
        input: cumulative.input,
        output: cumulative.output,
        cacheRead: cumulative.cacheRead,
        cacheWrite: cumulative.cacheWrite,
        inputIncludesCache: false,
        outputIncludesReasoning: true,
        byModel: cumulative.byModel,
      });
      if (projected) this.commitClaudeModelUsage(backendSessionId, cumulative);
      return projected;
    }

    const u = event?.usage;
    if (!u) return null;
    const projected = this.usageProjector.project({
      runtime: "claude",
      backendSessionId,
      providerRecordId,
      source: "claude_result_usage",
      input: u.input_tokens,
      output: u.output_tokens,
      cacheRead: u.cache_read_input_tokens,
      cacheWrite: u.cache_creation_input_tokens,
      inputIncludesCache: false,
      outputIncludesReasoning: true,
    });
    if (projected) this.claudeUsageMode = "legacy";
    return projected;
  }

  /**
   * Claude Code reports `result.modelUsage` as a cumulative snapshot for the
   * lifetime of one physical stream-json process. Keep that high-water mark
   * across logical turns and project only the component-wise delta.
   *
   * `undefined` means this runtime has not exposed modelUsage, so the legacy
   * per-result `usage` fallback is still safe. `null` skips the snapshot
   * without committing it. Malformed/regressed snapshots may recover on a
   * later complete high-water; session or usage-mode switches lock the
   * normalizer closed because their accounting identities cannot be joined.
   */
  private prepareClaudeModelUsage(
    event: any,
    backendSessionId: string,
  ): ClaudeModelUsageProjection | null | undefined {
    if (this.claudeUsageMode === "invalid") return null;
    if (!Object.hasOwn(event ?? {}, "modelUsage")) {
      if (this.claudeUsageMode !== "model_usage") return undefined;
      return event?.usage ? this.lockClaudeUsageMode() : null;
    }
    if (this.claudeUsageMode === "legacy") return this.lockClaudeUsageMode();
    if (this.claudeUsageMode === "unknown") this.claudeUsageMode = "model_usage";
    this.claudeUsageSession ??= backendSessionId;
    if (this.claudeUsageSession !== null && this.claudeUsageSession !== backendSessionId) {
      return this.lockClaudeUsageMode();
    }
    if (!event.modelUsage || typeof event.modelUsage !== "object" || Array.isArray(event.modelUsage)) {
      return null;
    }
    const entries = Object.entries(event.modelUsage);
    if (entries.length === 0) return null;

    const highWater = new Map<string, ClaudeModelUsageSnapshot>();
    const byModel: TokenUsageModelDelta[] = [];
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let snapshotCost = 0;
    for (const [model, rawValue] of entries) {
      if (!model.trim() || !rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
        return null;
      }
      const raw = rawValue as Record<string, unknown>;
      const current = {
        inputTokens: safeCount(raw.inputTokens),
        outputTokens: safeCount(raw.outputTokens),
        cacheReadInputTokens: safeCount(raw.cacheReadInputTokens),
        cacheCreationInputTokens: safeCount(raw.cacheCreationInputTokens),
        costUSD: safeMoney(raw.costUSD),
      };
      if (Object.values(current).some((value) => value === null)) {
        return null;
      }
      const snapshot = current as ClaudeModelUsageSnapshot;
      const prior = this.claudeModelUsageHighWater.get(model) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUSD: 0,
      };
      for (const component of CLAUDE_USAGE_COMPONENTS) {
        if (snapshot[component] < prior[component]) return null;
      }
      if (snapshot.costUSD < prior.costUSD) return null;

      const deltaInput = snapshot.inputTokens - prior.inputTokens;
      const deltaOutput = snapshot.outputTokens - prior.outputTokens;
      const deltaCacheRead = snapshot.cacheReadInputTokens - prior.cacheReadInputTokens;
      const deltaCacheWrite = snapshot.cacheCreationInputTokens - prior.cacheCreationInputTokens;
      const deltaCache = safeAdd(deltaCacheRead, deltaCacheWrite);
      if (deltaCache === null) return null;
      const nextInput = safeAdd(input, deltaInput);
      const nextOutput = safeAdd(output, deltaOutput);
      const nextCacheRead = safeAdd(cacheRead, deltaCacheRead);
      const nextCacheWrite = safeAdd(cacheWrite, deltaCacheWrite);
      if (nextInput === null || nextOutput === null || nextCacheRead === null || nextCacheWrite === null) {
        return null;
      }
      input = nextInput;
      output = nextOutput;
      cacheRead = nextCacheRead;
      cacheWrite = nextCacheWrite;
      if (deltaInput > 0 || deltaOutput > 0 || deltaCache > 0) {
        byModel.push({
          model: model.trim(),
          usage: {
            input: deltaInput,
            output: deltaOutput,
            cache: deltaCache,
            cacheRead: deltaCacheRead,
            cacheWrite: deltaCacheWrite,
          },
        });
      }
      snapshotCost += snapshot.costUSD;
      if (!Number.isFinite(snapshotCost)) return null;
      highWater.set(model, snapshot);
    }
    for (const model of this.claudeModelUsageHighWater.keys()) {
      if (!highWater.has(model)) return null;
    }
    if (Object.hasOwn(event, "total_cost_usd")) {
      const totalCost = safeMoney(event.total_cost_usd);
      if (totalCost === null || !equalCost(snapshotCost, totalCost)) return null;
    }
    return { highWater, input, output, cacheRead, cacheWrite, byModel };
  }

  private commitClaudeModelUsage(
    backendSessionId: string,
    projection: ClaudeModelUsageProjection,
  ): void {
    this.claudeUsageSession ??= backendSessionId;
    this.claudeModelUsageHighWater = projection.highWater;
    this.claudeUsageMode = "model_usage";
  }

  private emitAssistantContextUsage(rawUsage: unknown, msgId: string | null, out: AdapterEvent[]): void {
    if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) return;
    const u = rawUsage as Record<string, unknown>;
    const context = sumContextUsageTokens(
      "claude.assistant_usage",
      [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens],
      this.contextState.window ?? undefined,
    );
    if (!context) return;
    if (msgId && this.contextState.msgId === msgId && this.contextState.used === context.used) return;
    this.contextState.msgId = msgId;
    this.contextState.used = context.used;
    this.contextState.emittedLimit = this.contextState.window;
    out.push(context);
  }

  private emitResultContextWindow(event: any, out: AdapterEvent[]): void {
    const modelUsage = event?.modelUsage;
    if (!modelUsage || typeof modelUsage !== "object" || Array.isArray(modelUsage)) return;
    const entries = Object.entries(modelUsage as Record<string, any>);
    const target = this.contextState.model;
    const matched = target
      ? entries.find(([key]) => key === target || key.startsWith(`${target}[`))
      : (entries.length === 1 ? entries[0] : undefined);
    const rawWindow = matched?.[1]?.contextWindow;
    const contextWindow = typeof rawWindow === "number" && Number.isSafeInteger(rawWindow) && rawWindow > 0
      ? rawWindow
      : null;
    if (contextWindow === null) return;
    this.contextState.window = contextWindow;
    if (this.contextState.used !== null && this.contextState.emittedLimit !== contextWindow) {
      this.contextState.emittedLimit = contextWindow;
      const context = contextUsageTelemetry("claude.result_context_window", this.contextState.used, contextWindow);
      if (context) out.push(context);
    }
  }

  private lockClaudeUsageMode(): null {
    this.claudeUsageMode = "invalid";
    return null;
  }
}
