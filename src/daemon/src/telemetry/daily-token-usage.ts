import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { TokenUsageDelta, TokenUsageIdentity, TokenUsageModelDelta } from "@alook/agent-driver";
import {
  DAILY_TOKEN_USAGE_MAX_BREAKDOWNS,
  DailyTurnEndSummarySchema,
  TurnEndReasonSchema,
  calendarDayKeyDaysAgo,
  canonicalizeDailyTurnEndReasons,
  dayKeyInTimeZone,
  type DailyTurnEndSummary,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
  type DailyUsageSnapshot,
  type TurnEndReason,
} from "@alook/shared";

const TOKEN_USAGE_WINDOW_DAYS = 30;
const TOKEN_USAGE_RECOVERY_DAYS = 2;
const TOKEN_USAGE_RETENTION_DAYS = TOKEN_USAGE_WINDOW_DAYS + TOKEN_USAGE_RECOVERY_DAYS;
const BACKEND_ID_MAX_LENGTH = 100;
const MODEL_ID_MAX_LENGTH = 256;
const MODEL_ID_RE = /^[^\s\u0000-\u001f\u007f]+$/;
const MAX_LOCAL_DAY_SPAN_MS = 26 * 60 * 60 * 1000;

export type { DailyUsageSnapshot } from "@alook/shared";

export interface ActiveRuntimeAttribution {
  backendId?: string | null;
  model?: string | null;
}

export interface ActiveRuntimeSegment {
  startMs: number;
  endMs: number;
  attribution?: ActiveRuntimeAttribution;
}

export interface TokenUsageAttribution {
  backendId: string;
  model?: string | null;
  byModel?: readonly TokenUsageModelDelta[];
}

type UsageFile = {
  version: 1;
  bots: Record<string, DailyUsageSnapshot[]>;
  sources?: Record<string, Record<string, { ranges: [number, number][]; day: string }>>;
  turnEnds?: Record<string, DailyTurnEndSummary[]>;
};

function oldestRetainedDay(at: Date, timeZone: string): string {
  const today = dayKeyInTimeZone(at, timeZone);
  return calendarDayKeyDaysAgo(today, TOKEN_USAGE_RETENTION_DAYS - 1);
}

function oldestVisibleDay(today: string): string {
  return calendarDayKeyDaysAgo(today, TOKEN_USAGE_WINDOW_DAYS - 1);
}

function isMetric(value: unknown): value is DailyUsageMetric {
  return value === null
    || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function normalizeBackendId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= BACKEND_ID_MAX_LENGTH ? trimmed : null;
}

function normalizeModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= MODEL_ID_MAX_LENGTH && MODEL_ID_RE.test(trimmed)
    ? trimmed
    : null;
}

function isOptionalMetric(value: unknown): value is DailyUsageMetric | undefined {
  return value === undefined || isMetric(value);
}

function isActiveMsMetric(value: unknown): value is DailyUsageMetric | undefined {
  return value === undefined
    || value === null
    || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function hasTokenMetrics(metrics: {
  input: DailyUsageMetric;
  output: DailyUsageMetric;
  cache: DailyUsageMetric;
  activeMs?: DailyUsageMetric;
}): boolean {
  return metrics.input !== null
    || metrics.output !== null
    || metrics.cache !== null
    || metrics.activeMs === undefined;
}

function addActiveMs(existing: DailyUsageMetric | undefined, deltaMs: number): number {
  const base = typeof existing === "number" ? existing : 0;
  return Math.min(Number.MAX_SAFE_INTEGER, base + deltaMs);
}

export function splitIntervalByLocalDay(
  startMs: number,
  endMs: number,
  timeZone: string,
): Array<{ day: string; durationMs: number }> {
  const start = Math.round(startMs);
  const end = Math.round(endMs);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return [];
  }
  const endDay = dayKeyInTimeZone(end - 1, timeZone);
  let cursor = start;
  let cursorDay = dayKeyInTimeZone(cursor, timeZone);
  if (cursorDay === endDay) {
    return [{ day: cursorDay, durationMs: end - cursor }];
  }

  const segments: Array<{ day: string; durationMs: number }> = [];
  while (cursor < end) {
    if (cursorDay === endDay) {
      segments.push({ day: cursorDay, durationMs: end - cursor });
      break;
    }
    let lo = cursor;
    let hi = Math.min(end, cursor + MAX_LOCAL_DAY_SPAN_MS);
    while (lo + 1 < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (dayKeyInTimeZone(mid, timeZone) === cursorDay) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const boundary = hi;
    if (boundary > cursor) {
      segments.push({ day: cursorDay, durationMs: boundary - cursor });
    }
    if (boundary >= end) break;
    cursor = boundary;
    cursorDay = dayKeyInTimeZone(cursor, timeZone);
  }
  return segments;
}

function isBreakdownEntry(value: unknown): value is DailyUsageBreakdownEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  const metrics = entry.metrics as Record<string, unknown> | undefined;
  const validModel = entry.model === null
    || (typeof entry.model === "string"
      && entry.model.length >= 1
      && entry.model.length <= MODEL_ID_MAX_LENGTH
      && MODEL_ID_RE.test(entry.model));
  return typeof entry.backendId === "string"
    && entry.backendId.length >= 1
    && entry.backendId.length <= BACKEND_ID_MAX_LENGTH
    && validModel
    && !!metrics
    && isMetric(metrics.input)
    && isMetric(metrics.output)
    && isMetric(metrics.cache)
    && isOptionalMetric(metrics.cacheRead)
    && isOptionalMetric(metrics.cacheWrite)
    && isActiveMsMetric(metrics.activeMs);
}

function isSnapshot(value: unknown): value is DailyUsageSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Record<string, unknown>;
  const metrics = snapshot.metrics as Record<string, unknown> | undefined;
  if (snapshot.breakdowns !== undefined) {
    if (
      !Array.isArray(snapshot.breakdowns)
      || snapshot.breakdowns.length > DAILY_TOKEN_USAGE_MAX_BREAKDOWNS
      || !snapshot.breakdowns.every(isBreakdownEntry)
    ) {
      return false;
    }
    const keys = new Set<string>();
    for (const entry of snapshot.breakdowns) {
      const key = `${entry.backendId}\u0000${entry.model ?? ""}`;
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  return typeof snapshot.botId === "string"
    && snapshot.botId.length > 0
    && typeof snapshot.day === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(snapshot.day)
    && !!metrics
    && isMetric(metrics.input)
    && isMetric(metrics.output)
    && isMetric(metrics.cache)
    && isActiveMsMetric(metrics.activeMs);
}

function mergeBreakdownCacheSplit(
  existing: DailyUsageBreakdownEntry["metrics"] | null,
  delta: TokenUsageDelta,
): { cacheRead?: DailyUsageMetric; cacheWrite?: DailyUsageMetric } {
  const deltaHasSplit = delta.cacheRead !== undefined || delta.cacheWrite !== undefined;
  const deltaCacheRead: DailyUsageMetric | undefined = deltaHasSplit
    ? (delta.cacheRead !== undefined ? delta.cacheRead : 0)
    : delta.cache === 0
      ? 0
      : undefined;
  const deltaCacheWrite: DailyUsageMetric | undefined = deltaHasSplit
    ? (delta.cacheWrite !== undefined ? delta.cacheWrite : 0)
    : delta.cache === 0
      ? 0
      : undefined;

  if (!existing) {
    if (!deltaHasSplit) return {};
    return {
      cacheRead: mergeMetric(null, deltaCacheRead ?? null, false),
      cacheWrite: mergeMetric(null, deltaCacheWrite ?? null, false),
    };
  }

  const existingHasSplit = existing.cacheRead !== undefined || existing.cacheWrite !== undefined;
  if (!existingHasSplit && !deltaHasSplit) return {};

  const existingCacheRead: DailyUsageMetric | undefined = existingHasSplit
    ? (existing.cacheRead ?? 0)
    : existing.cache === 0
      ? 0
      : undefined;
  const existingCacheWrite: DailyUsageMetric | undefined = existingHasSplit
    ? (existing.cacheWrite ?? 0)
    : existing.cache === 0
      ? 0
      : undefined;

  if (
    existingCacheRead === undefined
    || existingCacheWrite === undefined
    || deltaCacheRead === undefined
    || deltaCacheWrite === undefined
  ) {
    return {};
  }

  return {
    cacheRead: mergeMetric(existingCacheRead, deltaCacheRead, true),
    cacheWrite: mergeMetric(existingCacheWrite, deltaCacheWrite, true),
  };
}

function mergeBreakdown(
  existing: DailyUsageBreakdownEntry[] | undefined,
  backendId: string,
  entries: ReadonlyArray<{ model: string | null; usage: TokenUsageDelta }>,
): DailyUsageBreakdownEntry[] {
  const next = existing ? [...existing] : [];
  for (const item of entries) {
    const match = next.find((entry) => entry.backendId === backendId && entry.model === item.model);
    if (match) {
      const hadTokens = hasTokenMetrics(match.metrics);
      match.metrics = {
        input: mergeMetric(match.metrics.input, item.usage.input, hadTokens),
        output: mergeMetric(match.metrics.output, item.usage.output, hadTokens),
        cache: mergeMetric(match.metrics.cache, item.usage.cache, hadTokens),
        ...mergeBreakdownCacheSplit(hadTokens ? match.metrics : null, item.usage),
        ...(match.metrics.activeMs !== undefined ? { activeMs: match.metrics.activeMs } : {}),
      };
      continue;
    }
    if (next.length < DAILY_TOKEN_USAGE_MAX_BREAKDOWNS) {
      next.push({
        backendId,
        model: item.model,
        metrics: {
          input: mergeMetric(null, item.usage.input, false),
          output: mergeMetric(null, item.usage.output, false),
          cache: mergeMetric(null, item.usage.cache, false),
          ...mergeBreakdownCacheSplit(null, item.usage),
        },
      });
      continue;
    }
    const fallback = next.find((entry) => entry.backendId === backendId && entry.model === null);
    if (fallback) {
      const hadTokens = hasTokenMetrics(fallback.metrics);
      fallback.metrics = {
        input: mergeMetric(fallback.metrics.input, item.usage.input, hadTokens),
        output: mergeMetric(fallback.metrics.output, item.usage.output, hadTokens),
        cache: mergeMetric(fallback.metrics.cache, item.usage.cache, hadTokens),
        ...mergeBreakdownCacheSplit(hadTokens ? fallback.metrics : null, item.usage),
        ...(fallback.metrics.activeMs !== undefined ? { activeMs: fallback.metrics.activeMs } : {}),
      };
    }
  }
  next.sort((a, b) => a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""));
  return next;
}

function mergeActiveMsBreakdown(
  existing: DailyUsageBreakdownEntry[] | undefined,
  backendId: string,
  model: string | null,
  durationMs: number,
): DailyUsageBreakdownEntry[] {
  const next = existing ? [...existing] : [];
  const match = next.find((entry) => entry.backendId === backendId && entry.model === model);
  if (match) {
    match.metrics = {
      ...match.metrics,
      activeMs: addActiveMs(match.metrics.activeMs, durationMs),
    };
  } else if (next.length < DAILY_TOKEN_USAGE_MAX_BREAKDOWNS) {
    next.push({
      backendId,
      model,
      metrics: {
        input: null,
        output: null,
        cache: null,
        activeMs: addActiveMs(undefined, durationMs),
      },
    });
  } else {
    const fallback = next.find((entry) => entry.backendId === backendId && entry.model === null);
    if (fallback) {
      fallback.metrics = {
        ...fallback.metrics,
        activeMs: addActiveMs(fallback.metrics.activeMs, durationMs),
      };
    }
  }
  next.sort((a, b) => a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""));
  return next;
}

function mergeMetric(
  existing: DailyUsageMetric,
  delta: TokenUsageDelta["input"],
  hasExistingSnapshot: boolean,
): DailyUsageMetric {
  if (delta === null) return null;
  if (!Number.isSafeInteger(delta) || delta < 0) {
    throw new RangeError("token usage delta must be a non-negative safe integer");
  }
  if (!hasExistingSnapshot) return delta;
  if (existing === null) return null;
  const sum = existing + delta;
  if (!Number.isSafeInteger(sum)) throw new RangeError("daily token usage exceeds safe integer range");
  return sum;
}

function emptySnapshot(botId: string, day: string): DailyUsageSnapshot {
  return {
    botId,
    day,
    metrics: {
      input: null,
      output: null,
      cache: null,
    },
  };
}

type PendingIdentitySample = {
  botId: string;
  delta: TokenUsageDelta;
  identity: TokenUsageIdentity;
  attribution?: TokenUsageAttribution;
};

type QueuedUsageWrite = {
  run: () => boolean;
  identitySample?: PendingIdentitySample;
  resolve: () => void;
  reject: (error: unknown) => void;
};

function validateTokenUsageDelta(delta: TokenUsageDelta, checkCacheSplit: boolean): void {
  if (!isMetric(delta.input) || !isMetric(delta.output) || !isMetric(delta.cache)) {
    throw new RangeError("token usage delta must be a non-negative safe integer");
  }
  if (checkCacheSplit && (!isOptionalMetric(delta.cacheRead) || !isOptionalMetric(delta.cacheWrite))) {
    throw new RangeError("token usage delta must be a non-negative safe integer");
  }
}

function parseUsageFile(source: string): UsageFile {
  const parsed = JSON.parse(source) as unknown;
  if (!parsed || typeof parsed !== "object" || (parsed as { version?: unknown }).version !== 1) {
    throw new Error("invalid daily token usage file version");
  }
  const bots = (parsed as { bots?: unknown }).bots;
  if (!bots || typeof bots !== "object" || Array.isArray(bots)) {
    throw new Error("invalid daily token usage bots map");
  }
  const valid: Record<string, DailyUsageSnapshot[]> = {};
  for (const [botId, value] of Object.entries(bots)) {
    if (
      !Array.isArray(value)
      || !value.every(isSnapshot)
      || value.some((snapshot) => snapshot.botId !== botId)
    ) {
      throw new Error(`invalid daily token usage snapshots for bot ${botId}`);
    }
    if (value.length > 0) {
      valid[botId] = value;
    }
  }
  const sources = (parsed as { sources?: UsageFile["sources"] }).sources;
  if (sources !== undefined) {
    if (!sources || typeof sources !== "object" || Array.isArray(sources)) throw new Error("Invalid usage sources");
    for (const entries of Object.values(sources)) {
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("Invalid usage source map");
      for (const [sourceKey, cursor] of Object.entries(entries)) {
        if (!sourceKey || sourceKey.length > 256 || !cursor || !Array.isArray(cursor.ranges) || !cursor.ranges.every((range) => Array.isArray(range) && range.length === 2 && range.every((index) => Number.isSafeInteger(index) && index >= 0) && range[0] <= range[1]) || typeof cursor.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(cursor.day)) throw new Error("Invalid usage source cursor");
      }
    }
  }
  const rawTurnEnds = (parsed as { turnEnds?: unknown }).turnEnds;
  let turnEnds: Record<string, DailyTurnEndSummary[]> | undefined;
  if (rawTurnEnds !== undefined) {
    if (!rawTurnEnds || typeof rawTurnEnds !== "object" || Array.isArray(rawTurnEnds)) {
      throw new Error("invalid daily turn end summaries map");
    }
    const validTurnEnds: Record<string, DailyTurnEndSummary[]> = {};
    for (const [botId, entries] of Object.entries(rawTurnEnds)) {
      if (!Array.isArray(entries)) {
        throw new Error(`invalid daily turn end summaries for bot ${botId}`);
      }
      const parsedEntries: DailyTurnEndSummary[] = [];
      for (const entry of entries) {
        const res = DailyTurnEndSummarySchema.safeParse(entry);
        if (!res.success || res.data.botId !== botId) {
          throw new Error(`invalid daily turn end summaries for bot ${botId}`);
        }
        parsedEntries.push({
          ...res.data,
          reasons: canonicalizeDailyTurnEndReasons(res.data.reasons),
        });
      }
      if (parsedEntries.length > 0) {
        validTurnEnds[botId] = parsedEntries;
      }
    }
    if (Object.keys(validTurnEnds).length > 0) turnEnds = validTurnEnds;
  }
  return {
    version: 1,
    bots: valid,
    ...(sources ? { sources } : {}),
    ...(turnEnds ? { turnEnds } : {}),
  };
}

export class DailyTokenUsageStore {
  private tail: Promise<void> = Promise.resolve();
  private loaded = false;
  private pending: PendingIdentitySample[] = [];
  private pendingBatch: QueuedUsageWrite[] | null = null;
  private data: UsageFile = { version: 1, bots: {} };
  private readonly filePath: string;
  private readonly legacyFilePath?: string;
  private readonly includeLegacyBot?: (botId: string) => boolean;
  private readonly resolveTimeZone: () => string;

  constructor(
    workingDirectoryBase: string,
    private readonly now: () => Date = () => new Date(),
    timeZone: string | (() => string) = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    fileName = "daily-token-usage.json",
    options?: {
      legacyDir?: string;
      includeLegacyBot?: (botId: string) => boolean;
    },
  ) {
    this.resolveTimeZone = typeof timeZone === "string" ? () => timeZone : timeZone;
    void this.timeZone;
    this.filePath = join(workingDirectoryBase, ".telemetry", fileName);
    if (options?.legacyDir) {
      const legacyPath = join(options.legacyDir, ".telemetry", fileName);
      if (resolve(legacyPath) !== resolve(this.filePath)) {
        this.legacyFilePath = legacyPath;
        this.includeLegacyBot = options.includeLegacyBot;
      }
    }
  }

  get timeZone(): string {
    const timeZone = this.resolveTimeZone();
    dayKeyInTimeZone(0, timeZone);
    return timeZone;
  }

  record(
    botId: string,
    delta: TokenUsageDelta,
    identity?: TokenUsageIdentity,
    attribution?: TokenUsageAttribution,
  ): Promise<void> {
    if (identity && (!identity.source || identity.source.length > 256 || !Number.isSafeInteger(identity.index) || identity.index < 0 || !Number.isFinite(Date.parse(identity.occurredAt)))) {
      return Promise.reject(new Error("Invalid token usage identity"));
    }
    try {
      const backendId = normalizeBackendId(attribution?.backendId);
      const byModel = backendId && attribution?.byModel && attribution.byModel.length > 0
        ? attribution.byModel
        : null;
      validateTokenUsageDelta(delta, Boolean(backendId) && !byModel);
      if (byModel) {
        for (const item of byModel) validateTokenUsageDelta(item.usage, true);
      }
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueueWrite(
      () => { this.apply(botId, delta, identity, attribution); return true; },
      identity ? { botId, delta, identity, ...(attribution ? { attribution } : {}) } : undefined,
    );
  }

  recordActiveDuration(
    botId: string,
    startMs: number,
    endMs: number,
    attribution?: ActiveRuntimeAttribution,
  ): Promise<void> {
    return this.recordActiveDurations(botId, [{ startMs, endMs, attribution }]);
  }

  recordActiveDurations(
    botId: string,
    segments: readonly ActiveRuntimeSegment[],
  ): Promise<void> {
    const normalized: Array<{ start: number; end: number; attribution?: ActiveRuntimeAttribution }> = [];
    for (const segment of segments) {
      const start = Math.round(segment.startMs);
      const end = Math.round(segment.endMs);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
        normalized.push({ start, end, attribution: segment.attribution });
      }
    }
    if (normalized.length === 0) return Promise.resolve();
    return this.enqueueWrite(() => {
      let changed = false;
      for (const segment of normalized) {
        if (this.applyActiveDuration(botId, segment.start, segment.end, segment.attribution)) changed = true;
      }
      return changed;
    });
  }

  recordTurnEndReason(
    botId: string,
    reason: TurnEndReason,
    occurredAtMs?: number,
  ): Promise<void> {
    if (!TurnEndReasonSchema.safeParse(reason).success) {
      return Promise.reject(new RangeError(`invalid turn end reason: ${String(reason)}`));
    }
    if (occurredAtMs !== undefined && !Number.isFinite(occurredAtMs)) {
      return Promise.reject(new RangeError("turn end timestamp must be finite"));
    }
    return this.enqueueWrite(() => this.applyTurnEndReason(botId, reason, occurredAtMs));
  }

  private enqueueWrite(run: () => boolean, identitySample?: PendingIdentitySample): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const item: QueuedUsageWrite = { run, identitySample, resolve, reject };
      if (this.pendingBatch) {
        this.pendingBatch.push(item);
        return;
      }
      const batch: QueuedUsageWrite[] = [item];
      this.pendingBatch = batch;
      void this.enqueue(() => this.drainWriteBatch(batch));
    });
  }

  private queuePendingIdentity(sample: PendingIdentitySample): void {
    if (!this.pending.some((s) => s.botId === sample.botId && s.identity.source === sample.identity.source && s.identity.index === sample.identity.index)) {
      this.pending.push(sample);
    }
  }

  private applyPending(): void {
    for (const s of this.pending) this.apply(s.botId, s.delta, s.identity, s.attribution);
  }

  private async drainWriteBatch(batch: QueuedUsageWrite[]): Promise<void> {
    if (this.pendingBatch === batch) this.pendingBatch = null;
    if (batch.length === 0) return;

    try {
      await this.load();
    } catch (error) {
      for (const item of batch) {
        if (item.identitySample) this.queuePendingIdentity(item.identitySample);
        item.reject(error);
      }
      return;
    }

    const previous = this.data;
    this.data = structuredClone(previous);
    const accepted: QueuedUsageWrite[] = [];
    const settled = new Set<QueuedUsageWrite>();
    let changed = this.pending.length > 0;
    try {
      this.applyPending();
      for (const item of batch) {
        try {
          if (item.run()) changed = true;
          accepted.push(item);
        } catch (error) {
          settled.add(item);
          item.reject(error);
          this.data = structuredClone(previous);
          changed = this.pending.length > 0;
          this.applyPending();
          for (const ok of accepted) if (ok.run()) changed = true;
        }
      }
      if (changed) await this.persist();
      this.pending = [];
      for (const item of accepted) {
        settled.add(item);
        item.resolve();
      }
    } catch (error) {
      this.data = previous;
      for (const item of batch) {
        if (!settled.has(item)) {
          settled.add(item);
          if (item.identitySample) this.queuePendingIdentity(item.identitySample);
          item.reject(error);
        }
      }
    }
  }

  private async flushPending(): Promise<void> {
    if (!this.pending.length) return;
    const previous = this.data;
    this.data = structuredClone(previous);
    try {
      this.applyPending();
      await this.persist();
      this.pending = [];
    } catch (error) { this.data = previous; throw error; }
  }

  private incrementTurnEndOnDay(botId: string, day: string, reason: TurnEndReason): void {
    this.data.turnEnds ??= {};
    const list = this.data.turnEnds[botId] ?? [];
    const existing = list.find((entry) => entry.day === day);
    if (existing) {
      const current = existing.reasons[reason] ?? 0;
      existing.reasons = canonicalizeDailyTurnEndReasons({
        ...existing.reasons,
        [reason]: Math.min(Number.MAX_SAFE_INTEGER, current + 1),
      });
    } else {
      list.push({
        botId,
        day,
        reasons: { [reason]: 1 },
      });
      list.sort((a, b) => a.day.localeCompare(b.day));
    }
    this.data.turnEnds[botId] = list;
  }

  private applyTurnEndReason(
    botId: string,
    reason: TurnEndReason,
    occurredAtMs?: number,
  ): boolean {
    const at = this.now();
    const timeZone = this.timeZone;
    const targetDate = occurredAtMs !== undefined ? new Date(occurredAtMs) : at;
    const day = dayKeyInTimeZone(targetDate, timeZone);
    if (day < oldestRetainedDay(at, timeZone)) return false;
    this.prune(at, timeZone);
    this.incrementTurnEndOnDay(botId, day, reason);
    return true;
  }

  private applyActiveDuration(
    botId: string,
    startMs: number,
    endMs: number,
    attribution?: ActiveRuntimeAttribution,
  ): boolean {
    const at = this.now();
    const timeZone = this.timeZone;
    const oldestDay = oldestRetainedDay(at, timeZone);
    const segments = splitIntervalByLocalDay(startMs, endMs, timeZone)
      .filter((segment) => segment.day >= oldestDay && segment.durationMs > 0);
    if (segments.length === 0) return false;
    this.prune(at, timeZone);
    const snapshots = this.data.bots[botId] ?? [];
    const backendId = normalizeBackendId(attribution?.backendId);
    const model = normalizeModel(attribution?.model);
    const crossedLocalDay = segments.length > 1;
    for (const segment of segments) {
      const existing = snapshots.find((snapshot) => snapshot.day === segment.day);
      const next = existing ?? emptySnapshot(botId, segment.day);
      next.metrics = {
        ...next.metrics,
        activeMs: addActiveMs(next.metrics.activeMs, segment.durationMs),
      };
      if (backendId) {
        next.breakdowns = mergeActiveMsBreakdown(next.breakdowns, backendId, model, segment.durationMs);
      }
      if (!existing) snapshots.push(next);
      if (crossedLocalDay) {
        this.incrementTurnEndOnDay(botId, segment.day, "day_split");
      }
    }
    snapshots.sort((a, b) => a.day.localeCompare(b.day));
    this.data.bots[botId] = snapshots;
    return true;
  }

  private apply(
    botId: string,
    delta: TokenUsageDelta,
    identity?: TokenUsageIdentity,
    attribution?: TokenUsageAttribution,
  ): void {
    const at = this.now();
    const timeZone = this.timeZone;
    const day = dayKeyInTimeZone(identity ? new Date(identity.occurredAt) : at, timeZone);
    if (identity && day < oldestRetainedDay(at, timeZone)) return;
    if (identity && this.data.sources?.[botId]?.[identity.source]?.ranges.some(([start, end]) => identity.index >= start && identity.index <= end)) return;
    this.prune(at, timeZone);
    const snapshots = this.data.bots[botId] ?? [];
    const existing = snapshots.find((snapshot) => snapshot.day === day);
    const next = existing ?? emptySnapshot(botId, day);
    const hadTokens = existing !== undefined && hasTokenMetrics(existing.metrics);
    next.metrics = {
      input: mergeMetric(next.metrics.input, delta.input, hadTokens),
      output: mergeMetric(next.metrics.output, delta.output, hadTokens),
      cache: mergeMetric(next.metrics.cache, delta.cache, hadTokens),
      ...(next.metrics.activeMs !== undefined ? { activeMs: next.metrics.activeMs } : {}),
    };
    const backendId = normalizeBackendId(attribution?.backendId);
    if (backendId) {
      const entries = attribution?.byModel && attribution.byModel.length > 0
        ? attribution.byModel.map((item) => ({ model: normalizeModel(item.model), usage: item.usage }))
        : [{ model: normalizeModel(attribution?.model), usage: delta }];
      next.breakdowns = mergeBreakdown(next.breakdowns, backendId, entries);
    }
    if (!existing) snapshots.push(next);
    snapshots.sort((a, b) => a.day.localeCompare(b.day));
    this.data.bots[botId] = snapshots;
    if (identity) {
      this.data.sources ??= {};
      this.data.sources[botId] ??= {};
      const saved = this.data.sources[botId][identity.source];
      const ranges: [number, number][] = [...(saved?.ranges ?? []), [identity.index, identity.index] as [number, number]].sort((a, b) => a[0] - b[0]);
      const merged: [number, number][] = [];
      for (const range of ranges) {
        const last = merged.at(-1);
        if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
        else merged.push([range[0], range[1]]);
      }
      this.data.sources[botId][identity.source] = { ranges: merged, day: saved && saved.day > day ? saved.day : day };
    }
  }

  trackedBotIds(): Promise<string[]> {
    this.pendingBatch = null;
    return this.enqueue(async () => {
      await this.load();
      await this.flushPending();
      const at = this.now();
      const timeZone = this.timeZone;
      const usageDay = dayKeyInTimeZone(at, timeZone);
      if (this.prune(at, timeZone)) await this.persist();
      const oldestDay = oldestVisibleDay(usageDay);
      const ids = new Set<string>();
      for (const [botId, snapshots] of Object.entries(this.data.bots)) {
        if (snapshots.some((snapshot) => snapshot.day >= oldestDay && snapshot.day <= usageDay)) {
          ids.add(botId);
        }
      }
      for (const [botId, entries] of Object.entries(this.data.turnEnds ?? {})) {
        if (entries.some((entry) => entry.day >= oldestDay && entry.day <= usageDay)) {
          ids.add(botId);
        }
      }
      return [...ids];
    });
  }

  snapshots(botId: string): Promise<DailyUsageSnapshot[]> {
    return this.usageWindow(botId).then((window) => window.snapshots);
  }

  usageWindow(botId: string): Promise<{
    usageDay: string;
    usageTimeZone: string;
    snapshots: DailyUsageSnapshot[];
    turnEnds?: DailyTurnEndSummary[];
  }> {
    this.pendingBatch = null;
    let result: DailyUsageSnapshot[] = [];
    let turnEnds: DailyTurnEndSummary[] = [];
    let usageDay = "";
    let usageTimeZone = "";
    return this.enqueue(async () => {
      await this.load();
      await this.flushPending();
      const at = this.now();
      const timeZone = this.timeZone;
      usageTimeZone = timeZone;
      usageDay = dayKeyInTimeZone(at, timeZone);
      if (this.prune(at, timeZone)) await this.persist();
      const oldestDay = oldestVisibleDay(usageDay);
      result = (this.data.bots[botId] ?? [])
        .filter((snapshot) => snapshot.day >= oldestDay && snapshot.day <= usageDay)
        .map((snapshot) => structuredClone(snapshot));
      turnEnds = (this.data.turnEnds?.[botId] ?? [])
        .filter((entry) => entry.day >= oldestDay && entry.day <= usageDay)
        .map((entry) => ({
          botId: entry.botId,
          day: entry.day,
          reasons: canonicalizeDailyTurnEndReasons(entry.reasons),
        }));
    }).then(() => ({
      usageDay,
      usageTimeZone,
      snapshots: result,
      ...(turnEnds.length > 0 ? { turnEnds } : {}),
    }));
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    let source: string;
    try {
      source = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (
        !error
        || typeof error !== "object"
        || !("code" in error)
        || error.code !== "ENOENT"
      ) {
        throw error;
      }
      await this.seedFromLegacy();
      return;
    }

    this.data = parseUsageFile(source);
    this.loaded = true;
  }

  private async seedFromLegacy(): Promise<void> {
    this.data = { version: 1, bots: {} };
    this.loaded = true;
    if (!this.legacyFilePath) return;

    let parsed: UsageFile;
    try {
      parsed = parseUsageFile(await readFile(this.legacyFilePath, "utf8"));
    } catch {
      return;
    }

    const filter = this.includeLegacyBot;
    const bots = Object.fromEntries(
      Object.entries(parsed.bots).filter(([botId]) => !filter || filter(botId)),
    );
    const filteredSources = parsed.sources
      ? Object.fromEntries(Object.entries(parsed.sources).filter(([botId]) => !filter || filter(botId)))
      : undefined;
    const sources = filteredSources && Object.keys(filteredSources).length > 0 ? filteredSources : undefined;
    const filteredTurnEnds = parsed.turnEnds
      ? Object.fromEntries(Object.entries(parsed.turnEnds).filter(([botId]) => !filter || filter(botId)))
      : undefined;
    const turnEnds = filteredTurnEnds && Object.keys(filteredTurnEnds).length > 0 ? filteredTurnEnds : undefined;
    this.data = {
      version: 1,
      bots,
      ...(sources ? { sources } : {}),
      ...(turnEnds ? { turnEnds } : {}),
    };
    if (Object.keys(bots).length > 0 || sources !== undefined || turnEnds !== undefined) {
      await this.persist().catch(() => {});
    }
  }

  private prune(at: Date, timeZone: string): boolean {
    const oldestDay = oldestRetainedDay(at, timeZone);
    let changed = false;
    for (const [botId, snapshots] of Object.entries(this.data.bots)) {
      const retained = snapshots
        .filter((snapshot) => snapshot.day >= oldestDay)
        .sort((a, b) => a.day.localeCompare(b.day));
      if (
        retained.length !== snapshots.length
        || retained.some((snapshot, index) => snapshot !== snapshots[index])
      ) changed = true;
      if (retained.length === 0) delete this.data.bots[botId];
      else this.data.bots[botId] = retained;
    }
    for (const [botId, entries] of Object.entries(this.data.sources ?? {})) {
      for (const [source, cursor] of Object.entries(entries)) if (cursor.day < oldestDay) { delete entries[source]; changed = true; }
      if (!Object.keys(entries).length) delete this.data.sources![botId];
    }
    for (const [botId, entries] of Object.entries(this.data.turnEnds ?? {})) {
      const retained = entries
        .filter((entry) => entry.day >= oldestDay)
        .sort((a, b) => a.day.localeCompare(b.day));
      if (
        retained.length !== entries.length
        || retained.some((entry, index) => entry !== entries[index])
      ) changed = true;
      if (retained.length === 0) delete this.data.turnEnds![botId];
      else this.data.turnEnds![botId] = retained;
    }
    if (this.data.turnEnds && Object.keys(this.data.turnEnds).length === 0) {
      delete this.data.turnEnds;
    }
    return changed;
  }

  private async persist(): Promise<void> {
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(this.data), { encoding: "utf8" });
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.filePath);
      if (process.platform !== "win32") {
        await chmod(this.filePath, 0o600);
        try {
          const directoryHandle = await open(directory, "r");
          try {
            await directoryHandle.sync();
          } finally {
            await directoryHandle.close();
          }
        } catch { }
      }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
