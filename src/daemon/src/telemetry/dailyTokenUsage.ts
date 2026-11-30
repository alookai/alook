import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { TokenUsageDelta, TokenUsageIdentity, TokenUsageModelDelta } from "@alook/agent-driver";
import {
  DAILY_TOKEN_USAGE_MAX_BREAKDOWNS,
  calendarDayKeyDaysAgo,
  dayKeyInTimeZone,
  type DailyUsageBreakdownEntry,
} from "@alook/shared";

const TOKEN_USAGE_WINDOW_DAYS = 30;
const TOKEN_USAGE_RECOVERY_DAYS = 2;
const TOKEN_USAGE_RETENTION_DAYS = TOKEN_USAGE_WINDOW_DAYS + TOKEN_USAGE_RECOVERY_DAYS;
const BACKEND_ID_MAX_LENGTH = 100;
const MODEL_ID_MAX_LENGTH = 256;
const MODEL_ID_RE = /^[^\s\u0000-\u001f\u007f]+$/;

export type DailyUsageMetric = number | null;

export interface DailyUsageSnapshot {
  botId: string;
  day: string;
  metrics: {
    input: DailyUsageMetric;
    output: DailyUsageMetric;
    cache: DailyUsageMetric;
  };
  breakdowns?: DailyUsageBreakdownEntry[];
}

interface TokenUsageAttribution {
  backendId: string;
  model?: string | null;
  byModel?: readonly TokenUsageModelDelta[];
}

type UsageFile = {
  version: 1;
  bots: Record<string, DailyUsageSnapshot[]>;
  sources?: Record<string, Record<string, { ranges: [number, number][]; day: string }>>;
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
    && isOptionalMetric(metrics.cacheWrite);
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
    && isMetric(metrics.cache);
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
      match.metrics = {
        input: mergeMetric(match.metrics.input, item.usage.input, true),
        output: mergeMetric(match.metrics.output, item.usage.output, true),
        cache: mergeMetric(match.metrics.cache, item.usage.cache, true),
        ...mergeBreakdownCacheSplit(match.metrics, item.usage),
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
      fallback.metrics = {
        input: mergeMetric(fallback.metrics.input, item.usage.input, true),
        output: mergeMetric(fallback.metrics.output, item.usage.output, true),
        cache: mergeMetric(fallback.metrics.cache, item.usage.cache, true),
        ...mergeBreakdownCacheSplit(fallback.metrics, item.usage),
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

export class DailyTokenUsageStore {
  private tail: Promise<void> = Promise.resolve();
  private loaded = false;
  private pending: { botId: string; delta: TokenUsageDelta; identity: TokenUsageIdentity; attribution?: TokenUsageAttribution }[] = [];
  private data: UsageFile = { version: 1, bots: {} };
  private readonly filePath: string;
  private readonly resolveTimeZone: () => string;

  constructor(
    workingDirectoryBase: string,
    private readonly now: () => Date = () => new Date(),
    timeZone: string | (() => string) = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {
    this.resolveTimeZone = typeof timeZone === "string" ? () => timeZone : timeZone;
    void this.timeZone;
    this.filePath = join(workingDirectoryBase, ".telemetry", "daily-token-usage.json");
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
    return this.enqueue(async () => {
      if (identity) {
        if (!identity.source || identity.source.length > 256 || !Number.isSafeInteger(identity.index) || identity.index < 0 || !Number.isFinite(Date.parse(identity.occurredAt))) throw new Error("Invalid token usage identity");
        if (!this.pending.some((sample) => sample.botId === botId && sample.identity.source === identity.source && sample.identity.index === identity.index)) {
          this.pending.push({ botId, delta, identity, ...(attribution ? { attribution } : {}) });
        }
        await this.load();
        await this.flushPending();
      } else {
        await this.load();
        await this.flushPending();
        const previous = this.data;
        this.data = structuredClone(previous);
        try { this.apply(botId, delta, undefined, attribution); await this.persist(); }
        catch (error) { this.data = previous; throw error; }
      }
    });
  }

  private async flushPending(): Promise<void> {
    if (!this.pending.length) return;
    const previous = this.data;
    this.data = structuredClone(previous);
    try {
      for (const sample of this.pending) this.apply(sample.botId, sample.delta, sample.identity, sample.attribution);
      await this.persist();
      this.pending = [];
    } catch (error) { this.data = previous; throw error; }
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
    next.metrics = {
      input: mergeMetric(next.metrics.input, delta.input, existing !== undefined),
      output: mergeMetric(next.metrics.output, delta.output, existing !== undefined),
      cache: mergeMetric(next.metrics.cache, delta.cache, existing !== undefined),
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

  snapshots(botId: string): Promise<DailyUsageSnapshot[]> {
    return this.usageWindow(botId).then((window) => window.snapshots);
  }

  usageWindow(botId: string): Promise<{
    usageDay: string;
    usageTimeZone: string;
    snapshots: DailyUsageSnapshot[];
  }> {
    let result: DailyUsageSnapshot[] = [];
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
    }).then(() => ({
      usageDay,
      usageTimeZone,
      snapshots: result,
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
      this.data = { version: 1, bots: {} };
      this.loaded = true;
      return;
    }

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
        for (const [source, cursor] of Object.entries(entries)) {
          if (!source || source.length > 256 || !cursor || !Array.isArray(cursor.ranges) || !cursor.ranges.every((range) => Array.isArray(range) && range.length === 2 && range.every((index) => Number.isSafeInteger(index) && index >= 0) && range[0] <= range[1]) || typeof cursor.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(cursor.day)) throw new Error("Invalid usage source cursor");
        }
      }
    }
    this.data = { version: 1, bots: valid, ...(sources ? { sources } : {}) };
    this.loaded = true;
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
      await chmod(this.filePath, 0o600);
      try {
        const directoryHandle = await open(directory, "r");
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      } catch { }
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }
}
