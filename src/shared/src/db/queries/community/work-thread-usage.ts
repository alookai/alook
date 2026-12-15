import { and, eq, gte, sql } from "drizzle-orm";
import type { Database } from "../..";
import { workThreadDailyTokenUsage, workThreadMeta } from "../../work-threads-schema";
import {
  DAILY_TOKEN_USAGE_WINDOW_DAYS,
  DailyUsageBreakdownListSchema,
  type DailyUsageBreakdownEntry,
  type DailyUsageMetric,
} from "../../../models/provider-telemetry";
import { WorkSessionUsageSchema, type WorkSessionUsage } from "../../../community/work-threads";
import { calendarDayKeyDaysAgo, utcDayKey, utcDayKeyDaysAgo } from "../../../lib/day-key";

export interface WorkThreadUsageDay {
  day: string;
  metrics: {
    input: DailyUsageMetric;
    output: DailyUsageMetric;
    cache: DailyUsageMetric;
    activeMs?: DailyUsageMetric;
  };
  breakdowns?: DailyUsageBreakdownEntry[];
}

export interface WorkThreadDailyUsageSummary {
  days: WorkThreadUsageDay[];
  totals: {
    input: number;
    output: number;
    cache: number;
    activeMs: number;
  };
  breakdowns: DailyUsageBreakdownEntry[];
  windowDays: number;
}

function clampSafeSum(left: number, right: number): number {
  const total = left + right;
  return Number.isSafeInteger(total) ? total : Number.MAX_SAFE_INTEGER;
}

function sumNullableMetric(left: DailyUsageMetric, right: DailyUsageMetric): DailyUsageMetric {
  if (left === null) return right;
  if (right === null) return left;
  return clampSafeSum(left, right);
}

function sumOptionalMetric(
  left: DailyUsageMetric | undefined,
  right: DailyUsageMetric | undefined,
): DailyUsageMetric | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return sumNullableMetric(left, right);
}

function parseStoredBreakdowns(raw: string | null): DailyUsageBreakdownEntry[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const validated = DailyUsageBreakdownListSchema.safeParse(parsed);
  if (!validated.success || validated.data.length === 0) return undefined;
  return validated.data;
}

function mergeBreakdownEntries(
  target: Map<string, DailyUsageBreakdownEntry>,
  entries: readonly DailyUsageBreakdownEntry[],
): void {
  for (const entry of entries) {
    const key = `${entry.backendId}\u0000${entry.model ?? ""}`;
    const existing = target.get(key);
    if (!existing) {
      target.set(key, {
        backendId: entry.backendId,
        model: entry.model,
        metrics: { ...entry.metrics },
      });
      continue;
    }
    const cacheRead = sumOptionalMetric(existing.metrics.cacheRead, entry.metrics.cacheRead);
    const cacheWrite = sumOptionalMetric(existing.metrics.cacheWrite, entry.metrics.cacheWrite);
    const activeMs = sumOptionalMetric(existing.metrics.activeMs, entry.metrics.activeMs);
    existing.metrics = {
      input: sumNullableMetric(existing.metrics.input, entry.metrics.input),
      output: sumNullableMetric(existing.metrics.output, entry.metrics.output),
      cache: sumNullableMetric(existing.metrics.cache, entry.metrics.cache),
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
      ...(activeMs !== undefined ? { activeMs } : {}),
    };
  }
}

function sortBreakdowns(map: Map<string, DailyUsageBreakdownEntry>): DailyUsageBreakdownEntry[] {
  return [...map.values()].sort(
    (a, b) => a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""),
  );
}

export function parseTotalUsage(raw: string | null | undefined): WorkSessionUsage | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const candidate: Record<string, unknown> = {
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
  };
  if (record.cacheReadTokens !== undefined && record.cacheReadTokens !== null) {
    candidate.cacheReadTokens = record.cacheReadTokens;
  }
  if (record.cacheWriteTokens !== undefined && record.cacheWriteTokens !== null) {
    candidate.cacheWriteTokens = record.cacheWriteTokens;
  }
  const validated = WorkSessionUsageSchema.safeParse(candidate);
  return validated.success ? validated.data : null;
}

export function parseLastSettledTurnId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const id = (parsed as Record<string, unknown>).lastSettledTurnId;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export function buildRecordSettledTurnSql(
  column: typeof workThreadMeta.totalUsageJson,
  turnId: string,
) {
  const validJson = sql`json_valid(${column}) AND json_type(${column}) = 'object'`;
  return sql<string>`CASE WHEN ${validJson} THEN json_set(${column}, '$.lastSettledTurnId', ${turnId}) ELSE json_object('lastSettledTurnId', ${turnId}) END`;
}

export function buildAccumulateTotalUsageSql(
  column: typeof workThreadMeta.totalUsageJson,
  turnId: string,
  usage: WorkSessionUsage,
) {
  const dInput = Math.max(0, Math.trunc(usage.inputTokens));
  const dOutput = Math.max(0, Math.trunc(usage.outputTokens));
  const hasCacheRead = usage.cacheReadTokens !== undefined;
  const dCacheRead = hasCacheRead ? Math.max(0, Math.trunc(usage.cacheReadTokens!)) : 0;
  const hasCacheWrite = usage.cacheWriteTokens !== undefined;
  const dCacheWrite = hasCacheWrite ? Math.max(0, Math.trunc(usage.cacheWriteTokens!)) : 0;

  const validJson = sql`json_valid(${column}) AND json_type(${column}) = 'object'`;
  const alreadySettled = sql`(${validJson} AND json_extract(${column}, '$.lastSettledTurnId') = ${turnId})`;
  const prevInput = sql`CASE WHEN ${validJson} THEN COALESCE(CAST(json_extract(${column}, '$.inputTokens') AS INTEGER), 0) ELSE 0 END`;
  const prevOutput = sql`CASE WHEN ${validJson} THEN COALESCE(CAST(json_extract(${column}, '$.outputTokens') AS INTEGER), 0) ELSE 0 END`;
  const prevCacheRead = sql`CASE WHEN ${validJson} AND json_type(${column}, '$.cacheReadTokens') IN ('integer', 'real') THEN CAST(json_extract(${column}, '$.cacheReadTokens') AS INTEGER) ELSE NULL END`;
  const prevCacheWrite = sql`CASE WHEN ${validJson} AND json_type(${column}, '$.cacheWriteTokens') IN ('integer', 'real') THEN CAST(json_extract(${column}, '$.cacheWriteTokens') AS INTEGER) ELSE NULL END`;
  const nextCacheRead = hasCacheRead ? sql`COALESCE(${prevCacheRead}, 0) + ${dCacheRead}` : prevCacheRead;
  const nextCacheWrite = hasCacheWrite ? sql`COALESCE(${prevCacheWrite}, 0) + ${dCacheWrite}` : prevCacheWrite;

  return sql<string>`CASE WHEN ${alreadySettled} THEN ${column} ELSE json_patch(json_object('inputTokens', ${prevInput} + ${dInput}, 'outputTokens', ${prevOutput} + ${dOutput}, 'lastSettledTurnId', ${turnId}), json_object('cacheReadTokens', ${nextCacheRead}, 'cacheWriteTokens', ${nextCacheWrite})) END`;
}

export async function getWorkThreadDailyUsage(
  db: Database,
  ownerUserId: string,
  opts?: { days?: number; now?: Date },
): Promise<WorkThreadDailyUsageSummary> {
  const rawDays = opts?.days ?? DAILY_TOKEN_USAGE_WINDOW_DAYS;
  const windowDays = Number.isFinite(rawDays)
    ? Math.min(DAILY_TOKEN_USAGE_WINDOW_DAYS, Math.max(1, Math.trunc(rawDays)))
    : DAILY_TOKEN_USAGE_WINDOW_DAYS;
  const now = opts?.now ?? new Date();
  const utcToday = utcDayKey(now);
  const sinceDay = utcDayKeyDaysAgo(now, windowDays - 1);
  const maxLegalDay = calendarDayKeyDaysAgo(utcToday, -1);

  const rows = await db
    .select({
      day: workThreadDailyTokenUsage.day,
      inputTokens: workThreadDailyTokenUsage.inputTokens,
      outputTokens: workThreadDailyTokenUsage.outputTokens,
      cacheTokens: workThreadDailyTokenUsage.cacheTokens,
      activeMs: workThreadDailyTokenUsage.activeMs,
      breakdowns: workThreadDailyTokenUsage.breakdowns,
    })
    .from(workThreadDailyTokenUsage)
    .where(
      and(
        eq(workThreadDailyTokenUsage.ownerUserId, ownerUserId),
        gte(workThreadDailyTokenUsage.day, sinceDay),
      ),
    );

  const byDay = new Map<
    string,
    {
      input: DailyUsageMetric;
      output: DailyUsageMetric;
      cache: DailyUsageMetric;
      activeMs: DailyUsageMetric | undefined;
      breakdowns: Map<string, DailyUsageBreakdownEntry>;
    }
  >();

  for (const row of rows) {
    let bucket = byDay.get(row.day);
    if (!bucket) {
      bucket = {
        input: null,
        output: null,
        cache: null,
        activeMs: undefined,
        breakdowns: new Map(),
      };
      byDay.set(row.day, bucket);
    }
    bucket.input = sumNullableMetric(bucket.input, row.inputTokens);
    bucket.output = sumNullableMetric(bucket.output, row.outputTokens);
    bucket.cache = sumNullableMetric(bucket.cache, row.cacheTokens);
    if (row.activeMs !== null) {
      bucket.activeMs = sumOptionalMetric(bucket.activeMs, row.activeMs);
    }
    const parsedBreakdowns = parseStoredBreakdowns(row.breakdowns);
    if (parsedBreakdowns) {
      mergeBreakdownEntries(bucket.breakdowns, parsedBreakdowns);
    }
  }

  const allDays = [...byDay.entries()].sort(([left], [right]) => left.localeCompare(right));
  const latestObserved = allDays.at(-1)?.[0];
  const windowEndDay = latestObserved && latestObserved > utcToday && latestObserved <= maxLegalDay
    ? latestObserved
    : utcToday;
  const windowStartDay = calendarDayKeyDaysAgo(windowEndDay, windowDays - 1);
  const sortedDays = allDays.filter(([day]) => day >= windowStartDay && day <= windowEndDay);

  const totalBreakdowns = new Map<string, DailyUsageBreakdownEntry>();
  const totals = { input: 0, output: 0, cache: 0, activeMs: 0 };
  const days: WorkThreadUsageDay[] = [];

  for (const [day, bucket] of sortedDays) {
    if (bucket.input !== null) totals.input = clampSafeSum(totals.input, bucket.input);
    if (bucket.output !== null) totals.output = clampSafeSum(totals.output, bucket.output);
    if (bucket.cache !== null) totals.cache = clampSafeSum(totals.cache, bucket.cache);
    if (typeof bucket.activeMs === "number") totals.activeMs = clampSafeSum(totals.activeMs, bucket.activeMs);
    const dayBreakdowns = sortBreakdowns(bucket.breakdowns);
    if (dayBreakdowns.length > 0) {
      mergeBreakdownEntries(totalBreakdowns, dayBreakdowns);
    }
    days.push({
      day,
      metrics: {
        input: bucket.input,
        output: bucket.output,
        cache: bucket.cache,
        ...(bucket.activeMs !== undefined ? { activeMs: bucket.activeMs } : {}),
      },
      ...(dayBreakdowns.length > 0 ? { breakdowns: dayBreakdowns } : {}),
    });
  }

  return {
    days,
    totals,
    breakdowns: sortBreakdowns(totalBreakdowns),
    windowDays,
  };
}
