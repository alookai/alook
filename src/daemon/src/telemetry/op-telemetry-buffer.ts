import { TURN_END_REASONS, type TurnEndReason } from "@alook/shared";
import {
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_MAX_DURATION_MS,
  ANALYTICS_PUBLIC_MAX_VALUE,
  BOT_STEER_EVENT,
  BOT_TTFT_EVENT,
  sanitizeAnalyticsSlug as sharedSanitizeAnalyticsSlug,
  type AnalyticsEventInput,
  type AnalyticsEventOutcome,
  type BotSteerTarget,
  type BotTelemetrySurface,
  type BotTtftTarget,
} from "@alook/shared/analytics";

export interface DaemonOpEvent {
  kind: "operation" | "lifecycle";
  name: string;
  surface?: string;
  target?: string;
  outcome?: AnalyticsEventOutcome;
  errorCode?: string;
  endReason?: TurnEndReason;
  durationMs?: number;
  value?: number;
}

export function sanitizeAnalyticsSlug(raw: string | undefined): string | undefined {
  return sharedSanitizeAnalyticsSlug(raw) || undefined;
}

export function emitOpError(
  onOpTelemetry: ((event: DaemonOpEvent) => void) | undefined,
  name: string,
  surface: string,
  target: string,
  errorCode: string,
  outcome: AnalyticsEventOutcome = "error",
): void {
  if (!onOpTelemetry) return;
  try {
    onOpTelemetry({ kind: "operation", name, surface, target, outcome, errorCode });
  } catch {}
}

export function emitRemoteTransferOp(
  onOpTelemetry: ((event: DaemonOpEvent) => void) | undefined,
  surface: "pull" | "push",
  res: { status: number; body: unknown },
  startedAt: number,
): void {
  if (!onOpTelemetry) return;
  const body = res.body && typeof res.body === "object" && !Array.isArray(res.body)
    ? res.body as Record<string, unknown> : null;
  const code = res.status >= 400 && typeof body?.code === "string"
    ? sanitizeAnalyticsSlug(body.code) : undefined;
  try {
    onOpTelemetry({
      kind: "operation", name: "daemon.computer_exec", surface, target: "remote_tunnel",
      outcome: res.status < 400 ? "ok" : "error",
      ...(code ? { errorCode: code } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  } catch {}
}

export function buildCloneTurnTelemetryEvent(info: {
  backendId?: string | null;
  endReason: TurnEndReason;
  errorCode?: string;
  durationMs: number;
}): DaemonOpEvent {
  const { endReason, durationMs } = info;
  const outcome: AnalyticsEventOutcome = endReason === "stall_timeout" || endReason === "admission_timeout"
    ? "timeout"
    : endReason === "interrupted" || endReason === "lifecycle_reset"
      ? "cancelled"
      : endReason === "errored" || endReason === "abnormal_exit"
        ? "error"
        : "ok";
  return {
    kind: "operation",
    name: "daemon.agent_turn",
    surface: info.backendId ?? "unknown",
    target: "clone_turn",
    outcome,
    ...(outcome === "error" || outcome === "timeout" ? { errorCode: info.errorCode ?? endReason } : {}),
    endReason,
    durationMs,
  };
}

const BOT_OP_MAX_DURATION_MS = 3_600_000;

function normalizeBotOpDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.min(Math.round(durationMs), BOT_OP_MAX_DURATION_MS);
}

export function clampBotOpDurationMs(startedAtMs: number | null | undefined, nowMs: number): number {
  if (typeof startedAtMs !== "number" || !Number.isFinite(startedAtMs)) return 0;
  return normalizeBotOpDurationMs(nowMs - startedAtMs);
}

export function emitBotTtft(
  onOpTelemetry: ((event: DaemonOpEvent) => void) | undefined,
  surface: BotTelemetrySurface,
  target: BotTtftTarget,
  durationMs: number,
): void {
  if (!onOpTelemetry) return;
  try {
    onOpTelemetry({
      kind: "operation",
      name: BOT_TTFT_EVENT,
      surface,
      target,
      outcome: "ok",
      durationMs: normalizeBotOpDurationMs(durationMs),
    });
  } catch {}
}

export function emitBotSteer(
  onOpTelemetry: ((event: DaemonOpEvent) => void) | undefined,
  surface: BotTelemetrySurface,
  outcome: AnalyticsEventOutcome,
  durationMs: number,
  errorCode?: string,
  fallbackErrorCode = "steer_failed",
): void {
  if (!onOpTelemetry) return;
  const target: BotSteerTarget = "mid_turn";
  const resolvedError = outcome === "ok"
    ? undefined
    : (sanitizeAnalyticsSlug(errorCode) ?? fallbackErrorCode);
  try {
    onOpTelemetry({
      kind: "operation",
      name: BOT_STEER_EVENT,
      surface,
      target,
      outcome,
      ...(resolvedError ? { errorCode: resolvedError } : {}),
      durationMs: normalizeBotOpDurationMs(durationMs),
    });
  } catch {}
}

function toInput(ev: DaemonOpEvent, valOverride?: number): AnalyticsEventInput {
  const surface = sanitizeAnalyticsSlug(ev.surface), target = sanitizeAnalyticsSlug(ev.target), errorCode = sanitizeAnalyticsSlug(ev.errorCode);
  const endReason = typeof ev.endReason === "string" && (TURN_END_REASONS as readonly string[]).includes(ev.endReason)
    ? ev.endReason
    : undefined;
  const durationMs = typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs) && ev.durationMs > 0 ? Math.min(Math.round(ev.durationMs), ANALYTICS_MAX_DURATION_MS) : undefined;
  const rawVal = valOverride ?? ev.value;
  const value = typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 0 ? Math.min(Math.round(rawVal), ANALYTICS_PUBLIC_MAX_VALUE) : undefined;
  return {
    kind: ev.kind,
    name: ev.name,
    ...(surface ? { surface } : {}),
    ...(target ? { target } : {}),
    ...(ev.outcome ? { outcome: ev.outcome } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(endReason ? { endReason } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(value !== undefined ? { value } : {}),
  };
}

const COUNTER_AGGREGATED_OP_NAMES = new Set<string>([
  "daemon.im",
  "daemon.local_trigger",
  "daemon.local_bridge",
  "daemon.wake_cooldown",
  "daemon.account_login",
]);

export class OpTelemetryBuffer {
  private readonly events: AnalyticsEventInput[] = [];
  private readonly counters = new Map<string, { base: Omit<DaemonOpEvent, "value">; count: number }>();
  constructor(private readonly maxItems = ANALYTICS_MAX_BATCH_EVENTS) {}
  record(ev: DaemonOpEvent): void {
    try {
      if (ev.kind !== "operation" && ev.kind !== "lifecycle") return;
      if (ev.durationMs === undefined && COUNTER_AGGREGATED_OP_NAMES.has(ev.name)) {
        const norm = toInput(ev);
        const key = [
          norm.kind,
          norm.name,
          norm.surface ?? "",
          norm.target ?? "",
          norm.outcome ?? "",
          norm.errorCode ?? "",
          norm.endReason ?? "",
        ].join(":");
        const { value, ...base } = ev;
        this.increment(key, base, value ?? 1);
        return;
      }
      if (this.events.length >= this.maxItems) this.events.shift();
      this.events.push(toInput(ev));
    } catch {}
  }
  increment(key: string, base: Omit<DaemonOpEvent, "value">, delta = 1): void {
    try {
      if (!Number.isFinite(delta) || delta <= 0 || (base.kind !== "operation" && base.kind !== "lifecycle")) return;
      const existing = this.counters.get(key);
      if (existing) existing.count = Math.min(existing.count + Math.round(delta), ANALYTICS_PUBLIC_MAX_VALUE);
      else if (this.counters.size < this.maxItems) this.counters.set(key, { base, count: Math.min(Math.round(delta), ANALYTICS_PUBLIC_MAX_VALUE) });
    } catch {}
  }
  hasPending(): boolean { return this.counters.size > 0 || this.events.length > 0; }
  drain(limit = this.maxItems): AnalyticsEventInput[] {
    const out: AnalyticsEventInput[] = [];
    for (const [key, entry] of this.counters) {
      if (out.length >= limit) break;
      this.counters.delete(key);
      if (entry.count > 0) out.push(toInput(entry.base, entry.count));
    }
    if (out.length < limit && this.events.length > 0) out.push(...this.events.splice(0, limit - out.length));
    return out;
  }
}
