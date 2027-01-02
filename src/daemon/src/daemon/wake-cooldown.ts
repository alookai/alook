import { PRESERVED_SPAWN_ERROR_CODES, type BuiltinBackendId } from "@alook/agent-driver";
import { classifyClaudeError, classifyDevinRateLimitError } from "@alook/agent-driver/host";
import type { HostCommand } from "@alook/shared";
import { hasCustomEndpointProvider } from "../accounts/account-env.js";
import { backendToAccountPool, type AccountPool } from "../accounts/account-store.js";
import type { Logger } from "../logger.js";
import type { RuntimeConfig } from "../runtime-config.js";
import { isImmediateWakeNotice, mergeUnreadNotice } from "../server/contract.js";
import { emitOpError, sanitizeAnalyticsSlug, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import { clampTimeoutMs } from "../util/security.js";

export const WAKE_COOLDOWN_BACKOFF_MS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
] as const;
export const SERVER_OVERLOADED_BACKOFF_MS = [
  30_000,
  120_000,
  300_000,
  900_000,
] as const;
export const SPAWN_FAILURE_BACKOFF_MS = [
  15_000,
  60_000,
  5 * 60_000,
  15 * 60_000,
] as const;
export const DIRECT_WAKE_PROBE_INTERVAL_MS = 5 * 60_000;
export const SPAWN_RAPID_FAILURE_WINDOW_MS = 60_000;
export const AUTH_WAKE_COOLDOWN_CEILING_MS = 6 * 60 * 60_000;
export const RESET_HINT_BUFFER_MS = 10_000;
const MIN_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 7 * 24 * 60 * 60_000;
const BACKOFF_ESCALATION_GRACE_MS = WAKE_COOLDOWN_BACKOFF_MS[0];
const DEFINITIVE_SPAWN_ERRNOS = new Set(["EPERM", "EACCES", "ENOENT", "EISDIR", "ENOTDIR"]);
const COOLDOWN_SPAWN_ERROR_CODES = new Set([
  ...PRESERVED_SPAWN_ERROR_CODES,
  "failed_to_start",
  "runtime_exit",
  "pre_handshake_exit",
  "handshake_timeout",
]);

export type DeferredAmbientWake = Extract<HostCommand, { type: "agent:wake" }>;

const RATE_LIMIT_MESSAGE_RE = new RegExp(
  [
    "\\brate[_ -]?limit(?:ed|_error)?\\b",
    "\\btoo many requests\\b",
    "\\busage[_ -]?limit\\b",
    "\\b5-?hour (?:usage )?limit\\b",
    "\\bhit your (?:usage |5-hour |weekly |session |plan )?limit\\b",
    "\\bquota (?:has been )?(?:exhausted|exceeded)\\b",
    "\\bout of extra usage\\b",
    "\\b429\\b",
  ].join("|"),
  "i",
);

const OVERLOADED_MESSAGE_RE = new RegExp(
  [
    "\\bserver[_ -]?overloaded\\b",
    "\\bprovider[_ -]?overloaded\\b",
    "\\boverloaded_error\\b",
    "\\bmodel overloaded\\b",
    "\\b529\\b",
  ].join("|"),
  "i",
);

const AUTH_MESSAGE_RE = new RegExp(
  [
    "\\bnot logged in\\b",
    "\\bplease run \\/login\\b",
    "\\bauthentication[_ ]?(?:failed|required|error)\\b",
    "\\bfailed to authenticate\\b",
    "\\binvalid[_ ]?api[_ ]?key\\b",
    "\\bunauthorized\\b",
    "\\bgrok login\\b",
    "\\bdevin auth login\\b",
  ].join("|"),
  "i",
);

export type BackgroundWakeSource =
  | "cloud_schedule"
  | "local_trigger"
  | "follow_watchdog"
  | "marked_reconnect"
  | "interrupted_turn"
  | "maintain_idle_memory"
  | "memory_reminder"
  | "liveness_reminder"
  | "reply_delay_reminder"
  | "gmail_inbound";

export type WakeCooldownSuppressionSource =
  | BackgroundWakeSource
  | "agent_wake_ambient"
  | "agent_wake_direct_paced";

export type WakeCooldownKind =
  | "usage_limit"
  | "rate_limit"
  | "server_overloaded"
  | "auth"
  | "spawn_failure";

export interface WakeCooldownEntry {
  readonly kind: WakeCooldownKind;
  readonly code: string;
  readonly untilMs: number;
  readonly consecutiveFailures: number;
  readonly lastDirectProbeAt?: number;
}

interface StoredCooldownEntry extends WakeCooldownEntry {
  readonly backoffFailures: number;
}

interface BotCooldownScope {
  readonly backendId: BuiltinBackendId | null;
  readonly accountId: string | null;
  readonly hasCustomEndpoint: boolean;
}

export interface WakeCooldownRuntimeError {
  readonly agentId: string;
  readonly backendId: BuiltinBackendId;
  readonly code: string;
  readonly message: string;
  readonly accountId?: string | null;
  readonly resetsAt?: string;
  readonly hasCustomEndpoint?: boolean;
  readonly isClone?: boolean;
  readonly spawnStage?: string;
  readonly errno?: string;
}

export interface WakeCooldownOptions {
  readonly resolveScope: (agentId: string) => BotCooldownScope;
  readonly getCachedQuotaResetAt?: (pool: AccountPool, accountId: string | null) => string | undefined;
  readonly onOpTelemetry?: (event: DaemonOpEvent) => void;
  readonly onReplayDeferredWake?: (command: DeferredAmbientWake) => void;
  readonly setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  readonly now?: () => number;
  readonly log?: Pick<Logger, "info" | "warn" | "debug">;
}

function isAuthError(code: string, message: string): boolean {
  const lower = code.trim().toLowerCase();
  if (lower === "authentication_required" || lower === "unauthorized" || lower.endsWith(".unauthorized")) {
    return true;
  }
  return AUTH_MESSAGE_RE.test(message);
}

function isRateOrUsageLimitCode(code: string): "usage_limit" | "rate_limit" | null {
  const lower = code.trim().toLowerCase();
  if (
    lower === "usage_limit_exceeded"
    || lower === "quota_exhausted"
    || lower.endsWith(".usage_limit_exceeded")
    || lower.endsWith(".quota_exhausted")
  ) {
    return "usage_limit";
  }
  if (lower === "rate_limited" || lower.endsWith(".rate_limited")) {
    return "rate_limit";
  }
  return null;
}

function isServerOverloadedCode(code: string): boolean {
  const lower = code.trim().toLowerCase();
  return lower === "server_overloaded"
    || lower.endsWith(".server_overloaded")
    || lower === "provider_overloaded"
    || lower.endsWith(".provider_overloaded")
    || lower === "overloaded_error"
    || lower.endsWith(".overloaded_error");
}

function mergeDeferredWake(
  existing: DeferredAmbientWake | undefined,
  incoming: DeferredAmbientWake,
): DeferredAmbientWake {
  if (!existing) return incoming;
  const mergedNotice = mergeUnreadNotice(existing.unreadNotice, incoming.unreadNotice);
  return mergedNotice === incoming.unreadNotice ? incoming : { ...incoming, unreadNotice: mergedNotice };
}

function toPublicEntry(stored: StoredCooldownEntry): WakeCooldownEntry {
  return {
    kind: stored.kind,
    code: stored.code,
    untilMs: stored.untilMs,
    consecutiveFailures: stored.consecutiveFailures,
    ...(stored.lastDirectProbeAt !== undefined ? { lastDirectProbeAt: stored.lastDirectProbeAt } : {}),
  };
}

function poolScopeKey(pool: AccountPool, accountId: string | null): string {
  return `pool:${pool}:${accountId ?? "__default__"}`;
}

function agentScopeKey(agentId: string): string {
  return `agent:${agentId}`;
}

export class WakeCooldownController {
  private readonly entries = new Map<string, StoredCooldownEntry>();
  private readonly rapidSpawnFailures = new Map<string, { count: number; lastAtMs: number }>();
  private readonly deferredWakes = new Map<string, {
    command: DeferredAmbientWake;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private disposed = false;

  constructor(private readonly opts: WakeCooldownOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((cb, delayMs) => {
      const timer = setTimeout(cb, clampTimeoutMs(delayMs));
      timer.unref?.();
      return timer;
    });
    this.clearTimer = opts.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  private emitSuppressionTelemetry(
    source: WakeCooldownSuppressionSource,
    kind: WakeCooldownKind,
  ): void {
    if (!this.opts.onOpTelemetry) return;
    try {
      this.opts.onOpTelemetry({
        kind: "operation",
        name: "daemon.wake_cooldown",
        surface: source,
        target: kind,
        outcome: "cancelled",
        errorCode: kind,
      });
    } catch {}
  }

  private resolveErrorScope(info: WakeCooldownRuntimeError): {
    key: string;
    pool: AccountPool | null;
    accountId: string | null;
    hasCustomEndpoint: boolean;
  } {
    const pool = backendToAccountPool(info.backendId);
    const mainScope = this.opts.resolveScope(info.agentId);
    const hasCustomEndpoint = info.hasCustomEndpoint ?? mainScope.hasCustomEndpoint;
    const accountId = info.accountId !== undefined
      ? info.accountId
      : (info.isClone && mainScope.backendId !== info.backendId ? null : mainScope.accountId);
    const key = pool && !hasCustomEndpoint ? poolScopeKey(pool, accountId) : agentScopeKey(info.agentId);
    return { key, pool, accountId, hasCustomEndpoint };
  }

  observeRuntimeError(info: WakeCooldownRuntimeError): WakeCooldownEntry | null {
    const nowMs = this.now();
    const claude = info.backendId === "claude"
      ? classifyClaudeError({ message: info.message, nowMs })
      : null;
    const devin = info.backendId === "devin"
      ? classifyDevinRateLimitError(info.message, nowMs)
      : null;

    const auth = claude?.kind === "auth" || isAuthError(info.code, info.message);
    const codeLimitKind = isRateOrUsageLimitCode(info.code);
    const claudeLimitKind = claude && (claude.kind === "usage_limit" || claude.kind === "rate_limit")
      ? claude.kind
      : null;
    const devinLimitKind = devin
      ? (devin.code === "devin.quota_exhausted" ? "usage_limit" : "rate_limit")
      : null;
    const rateOrUsageKind = claudeLimitKind
      ?? devinLimitKind
      ?? codeLimitKind
      ?? (RATE_LIMIT_MESSAGE_RE.test(info.message) ? "rate_limit" : null);
    const serverOverloaded = !auth
      && !rateOrUsageKind
      && (claude?.kind === "overloaded"
        || isServerOverloadedCode(info.code)
        || OVERLOADED_MESSAGE_RE.test(info.message));

    if (!auth && !rateOrUsageKind && !serverOverloaded) {
      if (!COOLDOWN_SPAWN_ERROR_CODES.has(info.code) || info.isClone) return null;
      const key = agentScopeKey(info.agentId);
      const errno = info.errno?.trim().toUpperCase();
      const prevRapid = this.rapidSpawnFailures.get(key);
      const rapidWindowMs = info.code === "handshake_timeout"
        ? 3 * SPAWN_RAPID_FAILURE_WINDOW_MS
        : SPAWN_RAPID_FAILURE_WINDOW_MS;
      const rapidCount = prevRapid && nowMs - prevRapid.lastAtMs <= rapidWindowMs
        ? prevRapid.count + 1
        : 1;
      this.rapidSpawnFailures.set(key, { count: rapidCount, lastAtMs: nowMs });
      if (!DEFINITIVE_SPAWN_ERRNOS.has(errno ?? "") && rapidCount < 2) return null;
      const prev = this.entries.get(key);
      const prevActive = prev !== undefined && nowMs < prev.untilMs ? prev : undefined;
      const nextFailures = prevActive?.kind === "spawn_failure" ? prevActive.consecutiveFailures + 1 : 1;
      const nextBackoff = prev?.kind === "spawn_failure" && nowMs <= prev.untilMs + BACKOFF_ESCALATION_GRACE_MS
        ? prev.backoffFailures + 1
        : 1;
      const step = Math.min(nextBackoff - 1, SPAWN_FAILURE_BACKOFF_MS.length - 1);
      const untilMs = nowMs + SPAWN_FAILURE_BACKOFF_MS[step]!;
      const entry: StoredCooldownEntry = {
        kind: "spawn_failure",
        code: info.code,
        untilMs,
        consecutiveFailures: nextFailures,
        backoffFailures: nextBackoff,
      };
      this.entries.set(key, entry);
      emitOpError(
        this.opts.onOpTelemetry,
        "daemon.wake_cooldown",
        info.backendId,
        entry.kind,
        sanitizeAnalyticsSlug(entry.code) ?? entry.kind,
      );
      this.opts.log?.info("background wake cooldown armed", {
        agentId: info.agentId,
        backendId: info.backendId,
        code: entry.code,
        kind: entry.kind,
        ...(info.spawnStage ? { spawnStage: info.spawnStage } : {}),
        ...(errno ? { errno } : {}),
        remainingMs: Math.max(0, entry.untilMs - nowMs),
      });
      return toPublicEntry(entry);
    }

    const { key, pool, accountId, hasCustomEndpoint } = this.resolveErrorScope(info);
    if (info.isClone && key === agentScopeKey(info.agentId)) return null;
    const prev = this.entries.get(key);
    const prevActive = prev !== undefined && nowMs < prev.untilMs ? prev : undefined;
    const kind: WakeCooldownKind = auth
      ? "auth"
      : rateOrUsageKind ?? "server_overloaded";
    const nextFailures = (prevActive?.consecutiveFailures ?? 0) + 1;
    const nextBackoff = prev !== undefined
      && prev.kind === kind
      && nowMs <= prev.untilMs + BACKOFF_ESCALATION_GRACE_MS
      ? prev.backoffFailures + 1
      : 1;

    let untilMs: number;
    if (auth) {
      untilMs = nowMs + AUTH_WAKE_COOLDOWN_CEILING_MS;
    } else if (kind === "server_overloaded") {
      // Never inherit cached quota resets for transient 529/overload errors.
      const parsedResetMs = info.resetsAt ? Date.parse(info.resetsAt) : Number.NaN;
      if (Number.isFinite(parsedResetMs) && parsedResetMs > nowMs) {
        const target = parsedResetMs + RESET_HINT_BUFFER_MS;
        untilMs = Math.min(Math.max(target, nowMs + MIN_COOLDOWN_MS), nowMs + MAX_COOLDOWN_MS);
      } else {
        const step = Math.min(nextBackoff - 1, SERVER_OVERLOADED_BACKOFF_MS.length - 1);
        untilMs = nowMs + SERVER_OVERLOADED_BACKOFF_MS[step]!;
      }
    } else {
      const cachedResetAt = pool && !hasCustomEndpoint
        ? this.opts.getCachedQuotaResetAt?.(pool, accountId)
        : undefined;
      const rawResetAt = info.resetsAt ?? claude?.resetsAt ?? devin?.resetsAt ?? cachedResetAt;
      const parsedResetMs = rawResetAt ? Date.parse(rawResetAt) : Number.NaN;
      if (Number.isFinite(parsedResetMs) && parsedResetMs > nowMs) {
        const target = parsedResetMs + RESET_HINT_BUFFER_MS;
        untilMs = Math.min(Math.max(target, nowMs + MIN_COOLDOWN_MS), nowMs + MAX_COOLDOWN_MS);
      } else {
        const step = Math.min(nextBackoff - 1, WAKE_COOLDOWN_BACKOFF_MS.length - 1);
        untilMs = nowMs + WAKE_COOLDOWN_BACKOFF_MS[step]!;
      }
    }

    if (prevActive) {
      untilMs = Math.max(untilMs, prevActive.untilMs);
    }

    const entry: StoredCooldownEntry = {
      kind,
      code: info.code || (auth ? "unauthorized" : kind === "server_overloaded" ? "server_overloaded" : "rate_limited"),
      untilMs,
      consecutiveFailures: nextFailures,
      backoffFailures: nextBackoff,
      ...(prevActive?.lastDirectProbeAt !== undefined ? { lastDirectProbeAt: prevActive.lastDirectProbeAt } : {}),
    };
    this.entries.set(key, entry);
    emitOpError(this.opts.onOpTelemetry, "daemon.wake_cooldown", info.backendId, entry.kind, entry.kind);
    this.opts.log?.info("background wake cooldown armed", {
      agentId: info.agentId,
      backendId: info.backendId,
      code: entry.code,
      kind: entry.kind,
      remainingMs: Math.max(0, entry.untilMs - nowMs),
    });
    return toPublicEntry(entry);
  }

  private getActiveStoredEntry(agentId: string): { key: string; entry: StoredCooldownEntry } | null {
    const nowMs = this.now();
    const directKey = agentScopeKey(agentId);
    const direct = this.entries.get(directKey);
    if (direct && nowMs < direct.untilMs) return { key: directKey, entry: direct };
    const scope = this.opts.resolveScope(agentId);
    const pool = scope.backendId ? backendToAccountPool(scope.backendId) : null;
    if (pool && !scope.hasCustomEndpoint) {
      const poolKey = poolScopeKey(pool, scope.accountId);
      const shared = this.entries.get(poolKey);
      if (shared && nowMs < shared.untilMs) return { key: poolKey, entry: shared };
    }
    return null;
  }

  getActiveCooldown(agentId: string): WakeCooldownEntry | null {
    const active = this.getActiveStoredEntry(agentId);
    return active ? toPublicEntry(active.entry) : null;
  }

  canRunBackgroundWake(agentId: string, source: BackgroundWakeSource): boolean {
    const active = this.getActiveStoredEntry(agentId)?.entry;
    if (!active) return true;
    this.emitSuppressionTelemetry(source, active.kind);
    this.opts.log?.info("background wake suppressed during cooldown", {
      agentId,
      source,
      code: active.code,
      kind: active.kind,
      remainingMs: Math.max(0, active.untilMs - this.now()),
    });
    return false;
  }

  private deferredReplayTargetMs(
    command: DeferredAmbientWake,
    active: StoredCooldownEntry,
    nowMs: number,
  ): number {
    if (!isImmediateWakeNotice(command.unreadNotice)) {
      return active.untilMs;
    }
    if (active.kind === "spawn_failure") return nowMs;
    return active.consecutiveFailures < 2 || active.lastDirectProbeAt === undefined
      ? nowMs
      : Math.min(active.untilMs, active.lastDirectProbeAt + DIRECT_WAKE_PROBE_INTERVAL_MS);
  }

  private scheduleDeferredWake(
    command: DeferredAmbientWake,
    active: StoredCooldownEntry,
    source: "agent_wake_ambient" | "agent_wake_direct_paced",
  ): true {
    const existing = this.deferredWakes.get(command.agentId)?.command;
    const merged = mergeDeferredWake(existing, command);
    this.dropDeferredWake(command.agentId);
    const nowMs = this.now();
    const delayMs = Math.max(0, this.deferredReplayTargetMs(merged, active, nowMs) - nowMs);
    this.deferredWakes.set(command.agentId, {
      command: merged,
      timer: this.setTimer(() => this.flushDeferredAgent(command.agentId), delayMs),
    });
    this.emitSuppressionTelemetry(source, active.kind);
    this.opts.log?.info(
      source === "agent_wake_direct_paced"
        ? "direct wake paced during cooldown"
        : "ambient wake deferred during cooldown",
      {
        agentId: command.agentId,
        code: active.code,
        kind: active.kind,
        remainingMs: delayMs,
      },
    );
    return true;
  }

  deferWake(command: DeferredAmbientWake, options: { immediate: boolean }): boolean {
    if (this.disposed || !this.opts.onReplayDeferredWake) return false;
    const activeMatch = this.getActiveStoredEntry(command.agentId);
    if (!activeMatch) return false;
    const { key, entry: active } = activeMatch;
    if (!options.immediate) {
      return this.scheduleDeferredWake(command, active, "agent_wake_ambient");
    }
    if (active.kind === "spawn_failure") return false;
    const nowMs = this.now();
    if (
      active.consecutiveFailures < 2
      || active.lastDirectProbeAt === undefined
      || nowMs - active.lastDirectProbeAt >= DIRECT_WAKE_PROBE_INTERVAL_MS
    ) {
      this.entries.set(key, { ...active, lastDirectProbeAt: nowMs });
      return false;
    }
    return this.scheduleDeferredWake(command, active, "agent_wake_direct_paced");
  }

  deferAmbientWake(command: DeferredAmbientWake): boolean {
    return this.deferWake(command, { immediate: false });
  }

  private flushDeferredAgent(agentId: string): void {
    const pending = this.deferredWakes.get(agentId);
    if (this.disposed || !pending) return;
    const activeMatch = this.getActiveStoredEntry(agentId);
    if (activeMatch) {
      const nowMs = this.now();
      const targetMs = this.deferredReplayTargetMs(pending.command, activeMatch.entry, nowMs);
      if (nowMs < targetMs) {
        this.clearTimer(pending.timer);
        pending.timer = this.setTimer(
          () => this.flushDeferredAgent(agentId),
          Math.max(0, targetMs - nowMs),
        );
        return;
      }
    }
    this.dropDeferredWake(agentId);
    try {
      this.opts.onReplayDeferredWake?.(pending.command);
    } catch (err) {
      this.opts.log?.warn("deferred ambient wake replay failed", {
        agentId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private flushEligibleDeferredWakes(): void {
    if (this.disposed || this.deferredWakes.size === 0) return;
    for (const agentId of [...this.deferredWakes.keys()]) {
      if (!this.getActiveCooldown(agentId)) this.flushDeferredAgent(agentId);
    }
  }

  dropDeferredWake(agentId: string): void {
    const pending = this.deferredWakes.get(agentId);
    if (!pending) return;
    this.deferredWakes.delete(agentId);
    this.clearTimer(pending.timer);
  }

  observeTurnSuccess(agentId: string): void {
    const directKey = agentScopeKey(agentId);
    this.entries.delete(directKey);
    this.rapidSpawnFailures.delete(directKey);
    const scope = this.opts.resolveScope(agentId);
    const pool = scope.backendId ? backendToAccountPool(scope.backendId) : null;
    if (pool && !scope.hasCustomEndpoint) {
      this.entries.delete(poolScopeKey(pool, scope.accountId));
    }
    this.flushEligibleDeferredWakes();
  }

  clearPool(pool: AccountPool, accountId?: string | null): void {
    if (accountId !== undefined) {
      this.entries.delete(poolScopeKey(pool, accountId));
    } else {
      const prefix = `pool:${pool}:`;
      for (const key of [...this.entries.keys()]) {
        if (key.startsWith(prefix)) this.entries.delete(key);
      }
    }
    this.flushEligibleDeferredWakes();
  }

  clearAgent(agentId: string, options?: { dropDeferred?: boolean }): void {
    const key = agentScopeKey(agentId);
    this.entries.delete(key);
    this.rapidSpawnFailures.delete(key);
    if (options?.dropDeferred) {
      this.dropDeferredWake(agentId);
      return;
    }
    this.flushEligibleDeferredWakes();
  }

  dispose(): void {
    this.disposed = true;
    for (const agentId of [...this.deferredWakes.keys()]) this.dropDeferredWake(agentId);
  }
}

export function isCustomEndpointConfig(config: RuntimeConfig | null | undefined): boolean {
  return hasCustomEndpointProvider(config ?? undefined);
}
