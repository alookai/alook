import { asRecord } from "../../internal/utils.js";

const MIN_RESET_OFFSET_MS = 30_000;
const MAX_RESET_OFFSET_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

const AUTH_ERROR_ENUMS = new Set([
  "authentication_failed",
  "authentication_error",
  "invalid_api_key",
  "unauthorized",
]);
const RATE_LIMIT_ERROR_ENUMS = new Set(["rate_limit", "rate_limit_error"]);
const OVERLOADED_ERROR_ENUMS = new Set(["overloaded", "overloaded_error"]);

const CLAUDE_AUTH_RE = new RegExp(
  [
    "\\bnot logged in\\b",
    "\\bplease run \\/login\\b",
    "\\binvalid api key\\b",
    "\\bfix external api key\\b",
    "\\bauthentication[_ ]?(?:error|failed|required)\\b",
    "\\bfailed to authenticate\\b",
    "\\bunauthorized\\b",
  ].join("|"),
  "i",
);

const CLAUDE_OAUTH_RE = /\boauth\b/i;
const CLAUDE_OAUTH_STATE_RE = /\b(?:expired|invalid|revoked|login)\b/i;
const CLAUDE_HTTP_401_RE = /\b401\b/;
const CLAUDE_401_CONTEXT_RE = /\b(?:auth|key|login|token|credential|unauthor)/i;

function isClaudeAuthText(message: string): boolean {
  if (CLAUDE_AUTH_RE.test(message)) return true;
  if (CLAUDE_OAUTH_RE.test(message) && CLAUDE_OAUTH_STATE_RE.test(message)) return true;
  return CLAUDE_HTTP_401_RE.test(message) && CLAUDE_401_CONTEXT_RE.test(message);
}

const CLAUDE_USAGE_LIMIT_RE = new RegExp(
  [
    "\\bhit your (?:usage |5-hour |weekly |session |plan )?limit\\b",
    "\\b5-?hour (?:usage )?limit\\b",
    "\\busage limit\\b",
    "\\bout of extra usage\\b",
    "\\bquota (?:has been )?exceeded\\b",
    "\\bcredit balance is too low\\b",
    "\\bweekly limit\\b",
  ].join("|"),
  "i",
);

const CLAUDE_RATE_LIMIT_RE = new RegExp(
  ["\\brate[_ -]?limit(?:ed|_error)?\\b", "\\btoo many requests\\b", "\\b429\\b"].join("|"),
  "i",
);

const CLAUDE_OVERLOADED_RE = /\b(?:overloaded_error|overloaded|529)\b/i;

const USAGE_WINDOW_TYPES = new Set([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "daily",
  "weekly",
  "monthly",
  "usage",
  "quota",
]);

const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const TZ_ALIAS_MAP: Readonly<Record<string, string>> = {
  UTC: "UTC",
  GMT: "UTC",
  Z: "UTC",
  PST: "Etc/GMT+8",
  PDT: "Etc/GMT+7",
  MST: "Etc/GMT+7",
  MDT: "Etc/GMT+6",
  CST: "Etc/GMT+6",
  CDT: "Etc/GMT+5",
  EST: "Etc/GMT+5",
  EDT: "Etc/GMT+4",
  CET: "Etc/GMT-1",
  CEST: "Etc/GMT-2",
  IST: "Asia/Kolkata",
  JST: "Asia/Tokyo",
  KST: "Asia/Seoul",
  SGT: "Asia/Singapore",
  HKT: "Asia/Hong_Kong",
  AEST: "Etc/GMT-10",
  AEDT: "Etc/GMT-11",
};

const ISO_RESET_RE = new RegExp(
  [
    "\\b(?:resets?(?:\\s+at)?|try again (?:at|after)|until)\\s+",
    "(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,6})?)?(?:Z|[+-]\\d{2}:?\\d{2}))",
  ].join(""),
  "i",
);
const RELATIVE_PREFIX_RE = /\b(?:resets?|try again|retry)\s+(?:in|after)\s+/gi;
const RELATIVE_UNIT_RE =
  /^(\d{1,6})[ \t]*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b[ \t]*/i;
const DATE_TIME_RESET_RE = new RegExp(
  [
    "\\b(?:resets?|try again)\\s+(?:at\\s+)?([A-Za-z]{3,9})\\s+(\\d{1,2})(?:st|nd|rd|th)?",
    "(?:,\\s*|\\s+(?:at\\s+)?)(\\d{1,2})(?::(\\d{2}))?(?:[ \\t]*(am|pm))?",
    "(?:[ \\t]*\\(([^)\\r\\n]{1,64})\\)|[ \\t]+(UTC|GMT))?",
  ].join(""),
  "i",
);
const TIME_ONLY_RESET_RE = new RegExp(
  [
    "\\b(?:resets?|try again)\\s+(?:at\\s+)?(\\d{1,2})(?::(\\d{2}))?(?:[ \\t]*(am|pm))?",
    "(?:[ \\t]*\\(([^)\\r\\n]{1,64})\\)|[ \\t]+(UTC|GMT))(?=\\b|\\s|[.,;)]|$)",
  ].join(""),
  "i",
);
const NUMERIC_EPOCH_RE = /^\d{1,16}(?:\.\d{1,6})?$/;

export interface ClaudeRateLimitHint {
  readonly status?: string;
  readonly rateLimitType?: string;
  readonly resetsAt?: string;
}

export interface ClaudeErrorClassification {
  readonly code:
    | "claude.usage_limit_exceeded"
    | "claude.rate_limited"
    | "claude.server_overloaded"
    | "claude.unauthorized";
  readonly kind: "usage_limit" | "rate_limit" | "overloaded" | "auth";
  readonly retryable: boolean;
  readonly resetsAt?: string;
  readonly message?: string;
}

function clampResetMs(candidateMs: number, nowMs: number): string | undefined {
  if (!Number.isFinite(candidateMs)) return undefined;
  const minMs = nowMs + MIN_RESET_OFFSET_MS;
  const maxMs = nowMs + MAX_RESET_OFFSET_MS;
  if (candidateMs <= nowMs) return undefined;
  const clamped = Math.min(Math.max(candidateMs, minMs), maxMs);
  return new Date(clamped).toISOString();
}

function parseEpochOrIsoReset(value: unknown, nowMs: number): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value >= 1e12 ? value : value * 1_000;
    return clampResetMs(ms, nowMs);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (NUMERIC_EPOCH_RE.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
      return clampResetMs(numeric >= 1e12 ? numeric : numeric * 1_000, nowMs);
    }
    const parsed = Date.parse(trimmed);
    return clampResetMs(parsed, nowMs);
  }
  return undefined;
}

function resolveTimeZone(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return "UTC";
  const alias = TZ_ALIAS_MAP[trimmed.toUpperCase()];
  const candidate = alias ?? trimmed;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return null;
  }
}

function readZoneParts(ms: number, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const values: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return {
    year: values.year ?? 1970,
    month: values.month ?? 1,
    day: values.day ?? 1,
    hour: values.hour ?? 0,
    minute: values.minute ?? 0,
    second: values.second ?? 0,
  };
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = target;
  for (let i = 0; i < 2; i += 1) {
    const parts = readZoneParts(guess, timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, 0);
    const diff = asUtc - target;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

function parseClockHourMinute(
  rawHour: string,
  rawMinute: string | undefined,
  meridiem: string | undefined,
): { hour: number; minute: number } | null {
  const hourNum = Number(rawHour);
  const minuteNum = rawMinute !== undefined ? Number(rawMinute) : 0;
  if (!Number.isInteger(hourNum) || !Number.isInteger(minuteNum) || minuteNum < 0 || minuteNum > 59) {
    return null;
  }
  if (meridiem) {
    if (hourNum < 1 || hourNum > 12) return null;
    const isPm = meridiem.toLowerCase() === "pm";
    const hour24 = (hourNum % 12) + (isPm ? 12 : 0);
    return { hour: hour24, minute: minuteNum };
  }
  if (rawMinute === undefined || hourNum < 0 || hourNum > 23) return null;
  return { hour: hourNum, minute: minuteNum };
}

export function parseClaudeRateLimitEvent(event: unknown, nowMs = Date.now()): ClaudeRateLimitHint | null {
  const rec = asRecord(event);
  if (!rec || rec.type !== "rate_limit_event") return null;
  const info = asRecord(rec.rate_limit_info ?? rec.rateLimitInfo);
  if (!info) return null;
  const status = typeof info.status === "string" && info.status.trim() ? info.status.trim() : undefined;
  const rawType = info.rateLimitType ?? info.rate_limit_type;
  const rateLimitType = typeof rawType === "string" && rawType.trim() ? rawType.trim() : undefined;
  const resetsAt = parseEpochOrIsoReset(info.resetsAt ?? info.resets_at, nowMs);
  if (!status && !rateLimitType && !resetsAt) return null;
  return {
    ...(status ? { status } : {}),
    ...(rateLimitType ? { rateLimitType } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function parseRelativeDurationMs(text: string): number {
  RELATIVE_PREFIX_RE.lastIndex = 0;
  for (const prefix of text.matchAll(RELATIVE_PREFIX_RE)) {
    let cursor = prefix.index + prefix[0].length;
    let deltaMs = 0;
    while (cursor < text.length) {
      const unitMatch = RELATIVE_UNIT_RE.exec(text.slice(cursor));
      if (!unitMatch) break;
      cursor += unitMatch[0].length;
      const amount = Number(unitMatch[1]);
      const unit = unitMatch[2]!.toLowerCase();
      if (!Number.isFinite(amount) || amount <= 0) continue;
      if (unit.startsWith("d")) deltaMs += amount * DAY_MS;
      else if (unit.startsWith("h")) deltaMs += amount * 60 * 60_000;
      else if (unit.startsWith("m")) deltaMs += amount * 60_000;
      else if (unit.startsWith("s")) deltaMs += amount * 1_000;
    }
    if (deltaMs > 0) return deltaMs;
  }
  return 0;
}

export function parseClaudeResetTime(text: string, nowMs = Date.now()): string | undefined {
  if (!text) return undefined;

  const isoMatch = ISO_RESET_RE.exec(text);
  if (isoMatch?.[1]) {
    const iso = clampResetMs(Date.parse(isoMatch[1]), nowMs);
    if (iso) return iso;
  }

  const relativeMs = parseRelativeDurationMs(text);
  if (relativeMs > 0) return clampResetMs(nowMs + relativeMs, nowMs);

  const dateMatch = DATE_TIME_RESET_RE.exec(text);
  if (dateMatch) {
    const month = MONTH_INDEX[dateMatch[1]!.toLowerCase()];
    const day = Number(dateMatch[2]);
    const clock = parseClockHourMinute(dateMatch[3]!, dateMatch[4], dateMatch[5]);
    const tz = resolveTimeZone(dateMatch[6] ?? dateMatch[7]);
    if (month && Number.isInteger(day) && day >= 1 && day <= 31 && clock && tz) {
      const nowParts = readZoneParts(nowMs, tz);
      let candidate = zonedWallClockToUtcMs(nowParts.year, month, day, clock.hour, clock.minute, tz);
      if (candidate < nowMs - DAY_MS) {
        candidate = zonedWallClockToUtcMs(nowParts.year + 1, month, day, clock.hour, clock.minute, tz);
      }
      if (candidate > nowMs) return clampResetMs(candidate, nowMs);
    }
  }

  const timeMatch = TIME_ONLY_RESET_RE.exec(text);
  if (timeMatch) {
    const clock = parseClockHourMinute(timeMatch[1]!, timeMatch[2], timeMatch[3]);
    const tz = resolveTimeZone(timeMatch[4] ?? timeMatch[5]);
    if (clock && tz) {
      const today = readZoneParts(nowMs, tz);
      let candidate = zonedWallClockToUtcMs(today.year, today.month, today.day, clock.hour, clock.minute, tz);
      if (candidate <= nowMs) {
        const nextDay = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
        candidate = zonedWallClockToUtcMs(
          nextDay.getUTCFullYear(),
          nextDay.getUTCMonth() + 1,
          nextDay.getUTCDate(),
          clock.hour,
          clock.minute,
          tz,
        );
      }
      return clampResetMs(candidate, nowMs);
    }
  }

  return undefined;
}

function formatClaudeAuthMessage(rawMessage: string): string {
  const trimmed = rawMessage.trim();
  if (!trimmed) {
    return "Claude is not signed in. Run /login in Claude Code (or check your API key) and try again.";
  }
  if (/\/login\b|api key/i.test(trimmed)) return trimmed;
  return `${trimmed} — Run /login in Claude Code (or check your API key) and try again.`;
}

export function classifyClaudeError(input: {
  readonly message: string;
  readonly error?: string;
  readonly rateLimitHint?: ClaudeRateLimitHint | null;
  readonly nowMs?: number;
}): ClaudeErrorClassification | null {
  const nowMs = input.nowMs ?? Date.now();
  const message = input.message.trim();
  const structured = input.error?.trim().toLowerCase() ?? "";
  const hint = input.rateLimitHint;

  if (AUTH_ERROR_ENUMS.has(structured) || isClaudeAuthText(message)) {
    return {
      code: "claude.unauthorized",
      kind: "auth",
      retryable: false,
      message: formatClaudeAuthMessage(message),
    };
  }

  const resetsAt = hint?.resetsAt ?? parseClaudeResetTime(message, nowMs);
  const hintRejected = hint?.status?.toLowerCase() === "rejected";
  const hintType = hint?.rateLimitType?.toLowerCase() ?? "";
  const isUsageWindow = (hintRejected && (USAGE_WINDOW_TYPES.has(hintType) || Boolean(hint?.resetsAt)))
    || CLAUDE_USAGE_LIMIT_RE.test(message);
  if (isUsageWindow) {
    return {
      code: "claude.usage_limit_exceeded",
      kind: "usage_limit",
      retryable: true,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  if (RATE_LIMIT_ERROR_ENUMS.has(structured) || hintRejected || CLAUDE_RATE_LIMIT_RE.test(message)) {
    return {
      code: "claude.rate_limited",
      kind: "rate_limit",
      retryable: true,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  if (OVERLOADED_ERROR_ENUMS.has(structured) || CLAUDE_OVERLOADED_RE.test(message)) {
    return {
      code: "claude.server_overloaded",
      kind: "overloaded",
      retryable: true,
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  return null;
}
