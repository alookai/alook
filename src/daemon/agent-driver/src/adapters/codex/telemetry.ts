import type { AdapterEvent } from "../../internal/adapter.js";
import type { QuotaLimit, QuotaWindowIdentity } from "../../contract.js";
import type { SettledUsageProjector } from "../../internal/token-usage.js";

function canonicalId(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 64
    ? value
    : fallback;
}

function mappedPlanName(value: unknown): string | undefined {
  switch (value) {
    case "free": return "Free";
    case "plus": return "Plus";
    case "pro": return "Pro";
    case "team": return "Team";
    case "business": return "Business";
    case "enterprise": return "Enterprise";
    case "edu": return "Education";
    default: return undefined;
  }
}

function quotaWindow(minutes: unknown, slot: "primary" | "secondary"): QuotaWindowIdentity | null {
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return null;
  if (minutes === 1_440) return { kind: "calendar", period: "day", displayName: "Daily usage limit" };
  if (minutes === 10_080) return { kind: "calendar", period: "week", displayName: "Weekly usage limit" };
  if (minutes === 43_200) return { kind: "calendar", period: "month", displayName: "Monthly usage limit" };
  return {
    kind: "rolling",
    durationSeconds: minutes * 60,
    displayName: slot === "primary" && minutes === 300
      ? "5 hour usage limit"
      : `${minutes} minute usage limit`,
  };
}

function resetIso(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    const date = new Date(value < 10_000_000_000 ? value * 1_000 : value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

export function mapCodexQuotaSnapshots(snapshots: any[], sourceEpoch: string): AdapterEvent {
  const limits: QuotaLimit[] = [];
  let planName: string | undefined;
  for (const snapshot of snapshots) {
    const limitId = canonicalId(snapshot?.limitId ?? snapshot?.limit_id, "codex");
    const spark = /spark/i.test(limitId) || /spark/i.test(String(snapshot?.limitName ?? snapshot?.limit_name ?? ""));
    const product = spark
      ? { kind: "reported" as const, id: "codex-spark", displayName: "Spark" }
      : { kind: "reported" as const, id: "codex", displayName: "Codex" };
    const model = spark
      ? { kind: "reported" as const, id: "gpt-5.3-codex-spark" }
      : { kind: "not_applicable" as const };
    planName ??= mappedPlanName(snapshot?.planType ?? snapshot?.plan_type);
    for (const slot of ["primary", "secondary"] as const) {
      const value = snapshot?.[slot];
      const window = quotaWindow(value?.windowDurationMins ?? value?.window_duration_mins, slot);
      const usedPercent = value?.usedPercent ?? value?.used_percent;
      if (!window || typeof usedPercent !== "number" || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue;
      const resetsAt = resetIso(value?.resetsAt ?? value?.resets_at);
      limits.push({
        bucket: { limitId, product, model, window },
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }
  if (limits.length === 0) {
    return {
      kind: "telemetry",
      name: "rate_limits",
      source: "codex_account_rate_limits_updated",
      quota: { status: "error", sourceEpoch, code: "invalid_response", retryable: true },
    };
  }
  return {
    kind: "telemetry",
    name: "rate_limits",
    source: "codex_account_rate_limits_updated",
    quota: {
      status: "available",
      sourceEpoch,
      ...(planName ? { planName } : {}),
      freshForSeconds: 300,
      limits,
    },
  };
}

export function mapCodexSettledUsage(
  params: any,
  projector: SettledUsageProjector,
): AdapterEvent | null {
  const backendSessionId = params?.threadId ?? params?.thread_id;
  const providerRecordId = params?.responseId ?? params?.response_id;
  const usage = params?.usage;
  if (
    typeof backendSessionId !== "string"
    || typeof providerRecordId !== "string"
    || !usage
  ) return null;
  return projector.project({
    runtime: "codex",
    backendSessionId,
    providerRecordId,
    source: "codex_raw_response_completed",
    input: usage.inputTokens ?? usage.input_tokens,
    output: usage.outputTokens ?? usage.output_tokens,
    cacheRead: usage.cachedInputTokens ?? usage.cached_input_tokens,
    cacheWrite: usage.cacheWriteInputTokens ?? usage.cache_write_input_tokens,
    inputIncludesCache: true,
    outputIncludesReasoning: true,
  });
}

type CodexTokenBreakdown = {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
};

type ThreadFallbackState = {
  lastTotal: CodexTokenBreakdown | null;
  pendingByTurn: Map<string, CodexTokenBreakdown>;
  rawSettledTurns: Set<string>;
};

const CODEX_BREAKDOWN_FIELDS = [
  "inputTokens",
  "cachedInputTokens",
  "cacheWriteInputTokens",
  "outputTokens",
] as const;

function nonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function extractCodexBreakdown(raw: unknown): CodexTokenBreakdown | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const inputTokens = nonNegativeSafeInt(row.inputTokens ?? row.input_tokens);
  const cachedInputTokens = nonNegativeSafeInt(row.cachedInputTokens ?? row.cached_input_tokens);
  const cacheWriteInputTokens = nonNegativeSafeInt(row.cacheWriteInputTokens ?? row.cache_write_input_tokens);
  const outputTokens = nonNegativeSafeInt(row.outputTokens ?? row.output_tokens);
  if (
    inputTokens === undefined
    && cachedInputTokens === undefined
    && cacheWriteInputTokens === undefined
    && outputTokens === undefined
  ) return null;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function hasNonZeroMetric(breakdown: CodexTokenBreakdown): boolean {
  return (breakdown.inputTokens ?? 0) > 0
    || (breakdown.cachedInputTokens ?? 0) > 0
    || (breakdown.cacheWriteInputTokens ?? 0) > 0
    || (breakdown.outputTokens ?? 0) > 0;
}

function subtractBreakdowns(
  current: CodexTokenBreakdown,
  previous: CodexTokenBreakdown,
): CodexTokenBreakdown | null {
  const delta: CodexTokenBreakdown = {};
  for (const field of CODEX_BREAKDOWN_FIELDS) {
    const curr = current[field];
    const prev = previous[field];
    if (curr === undefined && prev === undefined) continue;
    if (curr === undefined) return null;
    const base = prev ?? 0;
    if (curr < base) return null;
    delta[field] = curr - base;
  }
  return delta;
}

function addBreakdowns(
  accumulated: CodexTokenBreakdown | undefined,
  delta: CodexTokenBreakdown,
): CodexTokenBreakdown {
  const next: CodexTokenBreakdown = {};
  for (const field of CODEX_BREAKDOWN_FIELDS) {
    const base = accumulated?.[field];
    const add = delta[field];
    if (base === undefined && add === undefined) continue;
    next[field] = (base ?? 0) + (add ?? 0);
  }
  return next;
}

export class CodexThreadUsageFallback {
  private readonly threads = new Map<string, ThreadFallbackState>();

  private stateFor(threadId: string): ThreadFallbackState {
    let state = this.threads.get(threadId);
    if (!state) {
      state = {
        lastTotal: null,
        pendingByTurn: new Map(),
        rawSettledTurns: new Set(),
      };
      this.threads.set(threadId, state);
    }
    return state;
  }

  recordRawSettled(threadId: string, turnId: string): void {
    const state = this.stateFor(threadId);
    state.rawSettledTurns.add(turnId);
    state.pendingByTurn.delete(turnId);
  }

  observeTokenUsage(threadId: string, turnId: string | null, tokenUsage: unknown): void {
    if (!tokenUsage || typeof tokenUsage !== "object" || Array.isArray(tokenUsage)) return;
    const record = tokenUsage as Record<string, unknown>;
    const total = extractCodexBreakdown(record.total);
    const last = extractCodexBreakdown(record.last);
    if (!total && !last) return;
    const state = this.stateFor(threadId);
    const previousTotal = state.lastTotal;
    if (total) state.lastTotal = total;
    if (!turnId || state.rawSettledTurns.has(turnId)) return;
    let delta: CodexTokenBreakdown | null;
    if (total && previousTotal) {
      const diff = subtractBreakdowns(total, previousTotal);
      if (diff !== null) {
        delta = hasNonZeroMetric(diff) ? diff : null;
      } else {
        delta = last && hasNonZeroMetric(last) ? last : null;
      }
    } else {
      delta = last && hasNonZeroMetric(last) ? last : null;
    }
    if (!delta) return;
    state.pendingByTurn.set(turnId, addBreakdowns(state.pendingByTurn.get(turnId), delta));
  }

  flushTurn(
    threadId: string,
    turnId: string,
    projector: SettledUsageProjector,
  ): AdapterEvent | null {
    const state = this.threads.get(threadId);
    if (!state) return null;
    const pending = state.pendingByTurn.get(turnId);
    state.pendingByTurn.delete(turnId);
    const wasRawSettled = state.rawSettledTurns.delete(turnId);
    if (wasRawSettled || !pending) return null;
    const identity = {
      runtime: "codex",
      backendSessionId: threadId,
      providerRecordId: `thread_token_usage:${turnId}`,
    } as const;
    const event = projector.project({
      ...identity,
      source: "codex_thread_token_usage_updated",
      input: pending.inputTokens,
      output: pending.outputTokens,
      cacheRead: pending.cachedInputTokens,
      cacheWrite: pending.cacheWriteInputTokens,
      inputIncludesCache: true,
      outputIncludesReasoning: true,
    });
    projector.release(identity);
    return event;
  }

  reset(): void {
    this.threads.clear();
  }
}
