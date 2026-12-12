import type {
  AgentInteractiveInputRequest,
  AgentInteractiveOption,
  BuiltinBackendId,
  EventAttribution,
  ExecutionOutcome,
  JsonValue,
  TokenUsageDelta,
  TokenUsageIdentity,
  TokenUsageModelDelta,
} from "@alook/agent-driver";

export interface WorkThreadRuntimeAttribution {
  backendId: BuiltinBackendId;
  model: string | null;
}

export interface WorkThreadTokenUsageEvent {
  channelId: string;
  backendId: BuiltinBackendId;
  usage: TokenUsageDelta;
  model?: string | null;
  byModel?: readonly TokenUsageModelDelta[];
  identity?: TokenUsageIdentity;
}
import {
  WORK_THREAD_MAX_SUBAGENTS,
  WORK_TOOL_TARGET_MAX_BYTES,
  truncateUtf8,
  type WorkHostCommand,
  type WorkPendingInput,
  type WorkPendingInputOption,
  type WorkSessionUsage,
  type WorkSubagentProgress,
  type WorkUplinkFrame,
} from "@alook/shared/community-cli-contract";
import { classifyToolCategory, extractToolTarget } from "./tool-normalizer.js";
import { clampBlocksPreservingIndices } from "./turn-bridge.js";

const QUESTION_TOOL_RE = /^(askuserquestion|ask_user_question|request_user_input)$/i;
const PLAN_TOOL_RE = /^(exitplanmode|exit_plan_mode)$/i;
const SUBAGENT_ROOT_TOOL_RE = /^(agent|task|subagent|invoke_subagent|collab_tool_call)$/i;
const SINGLE_CALL_USAGE_SOURCES = new Set([
  "codex_raw_response_completed",
  "pi_message_end",
  "pi_durable_assistant_entry",
  "copilot_assistant_usage",
  "opencode.v2",
]);

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const clampChars = (value: string, max: number): string => value.trim().slice(0, max);

const clampTarget = (value: string): string =>
  truncateUtf8(value.trim(), WORK_TOOL_TARGET_MAX_BYTES).slice(0, WORK_TOOL_TARGET_MAX_BYTES);

function mapOptionStyle(kind: AgentInteractiveOption["kind"]): WorkPendingInputOption["style"] {
  if (kind === "allow_once" || kind === "allow_always") return "primary";
  if (kind === "reject_once" || kind === "reject_always") return "danger";
  return "default";
}

export function normalizeDriverInputRequest(
  turnId: string,
  request: AgentInteractiveInputRequest,
  createdAt: string,
): WorkPendingInput {
  const requestId = clampChars(request.requestId, 128) || "req";
  const title = clampChars(request.title, 200) || "Input required";
  const description = request.description ? clampChars(request.description, 1_000) || undefined : undefined;
  const toolName = request.toolName ? clampChars(request.toolName, 128) || undefined : undefined;
  const target = request.target ? clampTarget(request.target) || undefined : undefined;
  const options: WorkPendingInputOption[] = [];
  for (const raw of request.options.slice(0, 8)) {
    const id = clampChars(raw.id, 64);
    if (!id) continue;
    const label = clampChars(raw.label, 120) || id;
    const optDesc = raw.description ? clampChars(raw.description, 240) || undefined : undefined;
    options.push({
      id,
      label,
      ...(optDesc ? { description: optDesc } : {}),
      style: mapOptionStyle(raw.kind),
    });
  }
  return {
    requestId,
    turnId: clampChars(turnId, 128),
    kind: request.kind,
    title,
    ...(description ? { description } : {}),
    ...(toolName ? { toolName } : {}),
    ...(target ? { target } : {}),
    options,
    ...(request.allowFreeText !== undefined ? { allowFreeText: request.allowFreeText } : {}),
    createdAt,
  };
}

function uniqueOptionId(raw: string, fallback: string, seen: Set<string>): string {
  const base = clampChars(raw, 64) || fallback;
  let candidate = base;
  let suffix = 2;
  while (seen.has(candidate)) {
    const tag = `_${suffix++}`;
    candidate = `${base.slice(0, 64 - tag.length)}${tag}`;
  }
  seen.add(candidate);
  return candidate;
}

function parseQuestionOptions(rawOptions: unknown): WorkPendingInputOption[] {
  if (!Array.isArray(rawOptions)) return [];
  const options: WorkPendingInputOption[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawOptions.length && options.length < 8; i += 1) {
    const item = rawOptions[i];
    if (typeof item === "string") {
      const label = clampChars(item, 120);
      if (!label) continue;
      const id = uniqueOptionId(label, `opt_${i + 1}`, seen);
      options.push({ id, label, style: "default" });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    const label = typeof rec.label === "string" ? clampChars(rec.label, 120) : typeof rec.title === "string" ? clampChars(rec.title, 120) : "";
    if (!label) continue;
    const id = uniqueOptionId(typeof rec.id === "string" ? rec.id : label, `opt_${i + 1}`, seen);
    const desc = typeof rec.description === "string" ? clampChars(rec.description, 240) || undefined : undefined;
    options.push({ id, label, ...(desc ? { description: desc } : {}), style: "default" });
  }
  return options;
}

export function extractInteractiveToolInput(
  turnId: string,
  callId: string | undefined,
  name: string,
  input: unknown,
  createdAt: string,
  fallbackId: string,
): WorkPendingInput | null {
  const trimmedName = name.trim();
  const isQuestion = QUESTION_TOOL_RE.test(trimmedName);
  const isPlan = PLAN_TOOL_RE.test(trimmedName);
  if (!isQuestion && !isPlan) return null;

  const requestId = clampChars(`tool:${callId?.trim() || fallbackId}`, 128);
  const toolName = clampChars(trimmedName, 128);
  const rec = asRecord(input);

  if (isPlan) {
    const rawTitle = typeof rec?.title === "string" ? clampChars(rec.title, 200) : "";
    const planText = typeof rec?.plan === "string"
      ? clampChars(rec.plan, 1_000)
      : typeof rec?.summary === "string"
        ? clampChars(rec.summary, 1_000)
        : undefined;
    return {
      requestId,
      turnId: clampChars(turnId, 128),
      kind: "plan",
      title: rawTitle || "Approve plan",
      ...(planText ? { description: planText } : {}),
      toolName,
      options: [
        { id: "approve", label: "Approve plan", style: "primary" },
        { id: "reject", label: "Request changes", style: "danger" },
      ],
      allowFreeText: true,
      createdAt,
    };
  }

  const questions = Array.isArray(rec?.questions) ? rec.questions.map(asRecord).filter(Boolean) as Record<string, unknown>[] : [];
  const first = questions[0] ?? rec;
  const titleRaw = typeof first?.question === "string"
    ? first.question
    : typeof first?.title === "string"
      ? first.title
      : typeof first?.prompt === "string"
        ? first.prompt
        : typeof first?.header === "string"
          ? first.header
          : "Question from agent";
  const extraQuestions = questions.slice(1)
    .map((q) => (typeof q.question === "string" ? q.question.trim() : ""))
    .filter(Boolean);
  const descRaw = extraQuestions.length > 0
    ? extraQuestions.join("\n")
    : typeof first?.description === "string"
      ? first.description
      : typeof first?.header === "string" && first.header !== titleRaw
        ? first.header
        : undefined;
  const options = parseQuestionOptions(first?.options ?? rec?.options);
  return {
    requestId,
    turnId: clampChars(turnId, 128),
    kind: "question",
    title: clampChars(titleRaw, 200) || "Question from agent",
    ...(descRaw ? { description: clampChars(descRaw, 1_000) || undefined } : {}),
    toolName,
    options,
    allowFreeText: true,
    createdAt,
  };
}

export function formatInteractiveToolResponse(
  pending: WorkPendingInput,
  cmd: Extract<WorkHostCommand, { type: "work:respond" }>,
): string {
  const matchedOption = cmd.optionId ? pending.options.find((opt) => opt.id === cmd.optionId) : undefined;
  const freeText = cmd.text?.trim();
  if (pending.kind === "plan") {
    const approved = cmd.approved ?? (cmd.optionId === "approve" ? true : cmd.optionId === "reject" ? false : undefined);
    const decision = approved === true ? "Approved." : approved === false ? "Rejected — please revise." : matchedOption?.label;
    return [decision, freeText].filter(Boolean).join("\n\n") || "Proceed.";
  }
  const choice = matchedOption?.label ?? cmd.optionId;
  if (choice && freeText) return `${choice}\n\n${freeText}`;
  return freeText || choice || (cmd.approved === false ? "Rejected." : "Approved.");
}

function safeNonNegInt(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

function safeSum(left: number, right: number): number {
  const total = left + right;
  return Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER;
}

function inferModelContextWindow(model: string | null | undefined, contextTokens?: number): number | undefined {
  const raw = model?.trim().toLowerCase();
  if (!raw) return undefined;
  if (/\b1m\b|\[1m\]/.test(raw)) return 1_000_000;
  if (raw.includes("gemini")) return 1_000_000;
  if (raw.includes("claude")) return contextTokens && contextTokens > 200_000 ? 1_000_000 : 200_000;
  if (raw.includes("gpt-5") || raw.includes("codex")) return 400_000;
  if (/(^|[/:-])o[134]([-.]|$)/.test(raw)) return 200_000;
  if (raw.includes("gpt-4o") || raw.includes("gpt-4.1")) return raw.includes("gpt-4.1") ? 1_000_000 : 128_000;
  if (raw.includes("grok")) return 256_000;
  return undefined;
}

export function accumulateWorkUsage(
  prev: WorkSessionUsage | null,
  delta: TokenUsageDelta,
  model?: string | null,
  source?: string | null,
): WorkSessionUsage | null {
  const dInput = safeNonNegInt(delta.input);
  const dOutput = safeNonNegInt(delta.output);
  const hasExplicitCache = delta.cacheRead != null || delta.cacheWrite != null;
  const dCacheRead = hasExplicitCache ? safeNonNegInt(delta.cacheRead) : safeNonNegInt(delta.cache);
  const dCacheWrite = hasExplicitCache ? safeNonNegInt(delta.cacheWrite) : 0;
  if (dInput === 0 && dOutput === 0 && dCacheRead === 0 && dCacheWrite === 0) return null;

  const inputTokens = safeSum(prev?.inputTokens ?? 0, dInput);
  const outputTokens = safeSum(prev?.outputTokens ?? 0, dOutput);
  const cacheReadTokens = prev?.cacheReadTokens !== undefined || dCacheRead > 0
    ? safeSum(prev?.cacheReadTokens ?? 0, dCacheRead)
    : undefined;
  const cacheWriteTokens = prev?.cacheWriteTokens !== undefined || dCacheWrite > 0
    ? safeSum(prev?.cacheWriteTokens ?? 0, dCacheWrite)
    : undefined;
  const isSingleCall = Boolean(source && SINGLE_CALL_USAGE_SOURCES.has(source));
  const callContext = isSingleCall ? safeSum(safeSum(dInput, dCacheRead), dCacheWrite) : 0;
  const contextTokens = callContext > 0 ? callContext : prev?.contextTokens;
  const contextWindow = contextTokens !== undefined ? inferModelContextWindow(model, contextTokens) : undefined;
  const contextPercent = contextTokens !== undefined && contextWindow !== undefined && contextWindow > 0
    ? Math.min(100, Math.max(0, Math.round((contextTokens / contextWindow) * 1000) / 10))
    : undefined;

  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(contextPercent !== undefined ? { contextPercent } : {}),
  };
}

export class SubagentTracker {
  private readonly items = new Map<string, WorkSubagentProgress>();
  private readonly rootLabels = new Map<string, string>();
  private readonly parentById = new Map<string, string>();

  observeRootToolStart(callId: string | undefined, name: string, input: unknown): void {
    const id = callId?.trim().slice(0, 128);
    if (!id || !SUBAGENT_ROOT_TOOL_RE.test(name.trim())) return;
    const rec = asRecord(input);
    const label = [rec?.description, rec?.Role, rec?.subagent_type, rec?.name, name]
      .find((v): v is string => typeof v === "string" && v.trim().length > 0);
    if (!label) return;
    if (this.rootLabels.size >= 64) {
      const oldest = this.rootLabels.keys().next().value;
      if (oldest !== undefined) this.rootLabels.delete(oldest);
    }
    this.rootLabels.set(id, clampChars(label, 160));
  }

  observeRootToolFinish(callId: string | undefined, outcome: ExecutionOutcome | undefined): "none" | "lifecycle" {
    const id = callId?.trim().slice(0, 128);
    if (!id) return "none";
    const status: WorkSubagentProgress["status"] = outcome === "failed" || outcome === "interrupted" ? "error" : "completed";
    let changed = false;
    for (const [key, existing] of this.items) {
      if (existing.status === "running" && (key === id || this.parentById.get(key) === id)) {
        this.items.set(key, { ...existing, status });
        changed = true;
      }
    }
    return changed ? "lifecycle" : "none";
  }

  observeChildActivity(
    event: {
      attribution: EventAttribution;
      kind: string;
      text?: string;
      name?: string;
      input?: JsonValue;
      outcome?: ExecutionOutcome;
    },
    cwd?: string,
  ): "none" | "detail" | "lifecycle" {
    if (event.attribution.scope !== "child") return "none";
    const rawId = event.attribution.agentId?.trim() || event.attribution.parentCallId?.trim() || "subagent";
    const id = clampChars(rawId, 128) || "subagent";
    const existing = this.items.get(id);
    const parentLabel = event.attribution.parentCallId
      ? this.rootLabels.get(event.attribution.parentCallId.trim().slice(0, 128))
      : undefined;
    const label = existing?.label
      || parentLabel
      || (event.attribution.agentId ? clampChars(event.attribution.agentId, 160) : "")
      || "Subagent";

    let status: WorkSubagentProgress["status"] = existing?.status ?? "running";
    if (event.kind === "turn_end") {
      status = event.outcome === "failed" || event.outcome === "interrupted" ? "error" : "completed";
    } else if (event.kind === "error") {
      status = "error";
    } else if (event.kind === "tool_call" || event.kind === "assistant_message_completed" || !existing) {
      status = "running";
    }

    let detail = existing?.detail;
    if (event.kind === "tool_call" && event.name?.trim()) {
      const toolName = event.name.trim();
      const target = extractToolTarget(classifyToolCategory(toolName), event.input, cwd);
      detail = clampChars(target ? `${toolName}: ${target}` : toolName, 240);
    } else if (event.kind === "assistant_message_completed" && event.text?.trim()) {
      const firstLine = event.text.trim().split(/\r?\n/, 1)[0] ?? "";
      if (firstLine) detail = clampChars(firstLine, 240);
    } else if (event.kind === "tool_output" && (event.outcome === "failed" || event.outcome === "interrupted")) {
      detail = "Tool error";
    }

    const next: WorkSubagentProgress = {
      id,
      label,
      status,
      ...(detail ? { detail } : {}),
    };

    if (!existing && this.items.size >= WORK_THREAD_MAX_SUBAGENTS) {
      let evictKey: string | undefined;
      for (const [k, v] of this.items) {
        if (v.status !== "running") { evictKey = k; break; }
      }
      evictKey ??= this.items.keys().next().value;
      if (evictKey !== undefined) {
        this.items.delete(evictKey);
        this.parentById.delete(evictKey);
      }
    }

    if (event.attribution.parentCallId?.trim()) {
      this.parentById.set(id, event.attribution.parentCallId.trim().slice(0, 128));
    }
    this.items.set(id, next);
    if (!existing || existing.status !== next.status) return "lifecycle";
    if (existing.detail !== next.detail || existing.label !== next.label) return "detail";
    return "none";
  }

  list(): WorkSubagentProgress[] {
    return [...this.items.values()];
  }
}

export function shrinkReconcileFrame(
  frame: Extract<WorkUplinkFrame, { type: "work:reconcile" }>,
  maxBytes = 512 * 1024,
): Extract<WorkUplinkFrame, { type: "work:reconcile" }> {
  let totalBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
  if (totalBytes <= maxBytes) return frame;
  const blockBytes = frame.activeTurns.map((t) => Buffer.byteLength(JSON.stringify(t.blocks), "utf8"));
  const replaceBlocks = (i: number, nextBlocks: Extract<WorkUplinkFrame, { type: "work:reconcile" }>["activeTurns"][number]["blocks"]) => {
    const nextBytes = Buffer.byteLength(JSON.stringify(nextBlocks), "utf8");
    totalBytes += nextBytes - blockBytes[i]!;
    blockBytes[i] = nextBytes;
    frame.activeTurns[i] = { ...frame.activeTurns[i]!, blocks: nextBlocks };
  };
  for (const perTurnBudget of [16_384, 8_192, 4_096, 1_024, 0]) {
    for (let i = 0; i < frame.activeTurns.length && totalBytes > maxBytes; i += 1) {
      const turn = frame.activeTurns[i]!;
      if (turn.blocks.length > 0 && blockBytes[i]! > perTurnBudget) {
        replaceBlocks(i, clampBlocksPreservingIndices(turn.blocks, perTurnBudget));
      }
    }
    if (totalBytes <= maxBytes) return frame;
  }
  const bySize = frame.activeTurns
    .map((turn, idx) => ({ idx, bytes: turn.blocks.length > 0 ? blockBytes[idx]! : 0 }))
    .filter((entry) => entry.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  for (const entry of bySize) {
    if (totalBytes <= maxBytes) break;
    replaceBlocks(entry.idx, []);
  }
  return frame;
}
