export const ANALYTICS_EVENT_KINDS = ["activity", "interaction", "operation", "lifecycle", "feature"] as const
export const ANALYTICS_EVENT_OUTCOMES = ["ok", "error", "timeout", "cancelled"] as const
export const ANALYTICS_CLIENT_TYPES = ["web", "desktop", "mobile", "api", "daemon"] as const
export const ANALYTICS_PLATFORMS = ["macos", "windows", "linux", "ios", "android", "web", "server"] as const

export const ANALYTICS_MAX_BATCH_EVENTS = 25
export const ANALYTICS_MAX_BATCH_BYTES = 16 * 1024
export const ANALYTICS_MAX_INDEX_BYTES = 96
export const ANALYTICS_MAX_DURATION_MS = 86_400_000
export const ANALYTICS_ANON_PREFIX = "anon_"

export type AnalyticsEventKind = (typeof ANALYTICS_EVENT_KINDS)[number]
export type AnalyticsEventOutcome = (typeof ANALYTICS_EVENT_OUTCOMES)[number]
export type AnalyticsClientType = (typeof ANALYTICS_CLIENT_TYPES)[number]
export type AnalyticsPlatform = (typeof ANALYTICS_PLATFORMS)[number]

export interface AnalyticsEventDefaults {
  actorId?: string
  clientType?: AnalyticsClientType
  platform?: AnalyticsPlatform
  appVersion?: string
  entrySource?: string
}

export interface AnalyticsEventInput extends AnalyticsEventDefaults {
  kind: AnalyticsEventKind
  name: string
  surface?: string
  target?: string
  outcome?: AnalyticsEventOutcome
  errorCode?: string
  durationMs?: number
  value?: number
}

export interface NormalizedAnalyticsEvent {
  kind: AnalyticsEventKind
  name: string
  actorId: string
  clientType: AnalyticsClientType
  platform: AnalyticsPlatform
  appVersion: string
  surface: string
  target: string
  outcome: AnalyticsEventOutcome | ""
  errorCode: string
  entrySource: string
  durationMs: number
  value: number
}

export interface AnalyticsEngineDataPointShape {
  indexes: [string]
  blobs: [string, string, string, string, string, string, string, string, string, string, string]
  doubles: [number, number]
}

const EVENT_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,3}$/
const SLUG_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/
const ENTRY_SOURCE_RE = /^[a-z][a-z0-9_-]{0,31}$/
const APP_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,23}$/
const ACTOR_ID_RE = /^[A-Za-z0-9_-]{1,48}$/
const ANON_ACTOR_ID_RE = /^anon_[A-Za-z0-9_-]{4,43}$/

function parseOneOf<T extends string>(list: readonly T[], value: unknown, fallback: T): T | null {
  if (value === undefined || value === "") return fallback
  return typeof value === "string" && (list as readonly string[]).includes(value) ? (value as T) : null
}

function parseOptionalMatch(value: unknown, pattern: RegExp, fallback = ""): string | null {
  if (value === undefined || value === "") return fallback && pattern.test(fallback) ? fallback : ""
  return typeof value === "string" && pattern.test(value) ? value : null
}

export function isPrivacyOptOutExempt(kind: AnalyticsEventKind): boolean {
  return kind === "operation" || kind === "lifecycle"
}

export function isValidAnonymousActorId(value: string): boolean {
  return ANON_ACTOR_ID_RE.test(value)
}

export function parseAnalyticsEvent(
  raw: unknown,
  defaults?: AnalyticsEventDefaults,
): NormalizedAnalyticsEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.kind !== "string" || !(ANALYTICS_EVENT_KINDS as readonly string[]).includes(r.kind)) return null
  if (typeof r.name !== "string" || r.name.length > 48 || !EVENT_NAME_RE.test(r.name)) return null

  const outcome = parseOneOf([...ANALYTICS_EVENT_OUTCOMES, ""] as const, r.outcome, "")
  const clientType = parseOneOf(ANALYTICS_CLIENT_TYPES, r.clientType, defaults?.clientType ?? "web")
  const platform = parseOneOf(ANALYTICS_PLATFORMS, r.platform, defaults?.platform ?? "web")
  const surface = parseOptionalMatch(r.surface, SLUG_RE)
  const target = parseOptionalMatch(r.target, SLUG_RE)
  const errorCode = parseOptionalMatch(r.errorCode, SLUG_RE)
  const appVersion = parseOptionalMatch(r.appVersion, APP_VERSION_RE, defaults?.appVersion)
  const actorId = parseOptionalMatch(r.actorId, ACTOR_ID_RE, defaults?.actorId)
  const entrySource = parseOptionalMatch(r.entrySource, ENTRY_SOURCE_RE, defaults?.entrySource)
  if (
    outcome === null || clientType === null || platform === null
    || surface === null || target === null || errorCode === null
    || appVersion === null || actorId === null || entrySource === null
  ) {
    return null
  }

  const durationMs =
    typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0
      ? Math.min(r.durationMs, ANALYTICS_MAX_DURATION_MS)
      : 0
  const value = typeof r.value === "number" && Number.isFinite(r.value) ? r.value : 1
  return {
    kind: r.kind as AnalyticsEventKind,
    name: r.name,
    actorId,
    clientType,
    platform,
    appVersion,
    surface,
    target,
    outcome,
    errorCode,
    entrySource,
    durationMs,
    value,
  }
}

export function toAnalyticsEngineDataPoint(e: NormalizedAnalyticsEvent): AnalyticsEngineDataPointShape {
  return {
    indexes: [`${e.kind}:${e.name}:${e.clientType}`.slice(0, ANALYTICS_MAX_INDEX_BYTES)],
    blobs: [
      e.kind, e.name, e.actorId, e.clientType, e.platform, e.appVersion,
      e.surface, e.target, e.outcome, e.errorCode, e.entrySource,
    ],
    doubles: [e.durationMs, e.value],
  }
}
