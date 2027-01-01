import { assertNever } from "../lib/assert-never"
import { TURN_END_REASONS, type TurnEndReason } from "../models/turn-end-reason-values"

export const ANALYTICS_EVENT_KINDS = [
  "activity",
  "interaction",
  "operation",
  "lifecycle",
  "feature",
] as const

export const ANALYTICS_EVENT_OUTCOMES = [
  "ok",
  "error",
  "timeout",
  "cancelled",
] as const

export const ANALYTICS_PUBLIC_CLIENT_TYPES = ["web", "desktop", "mobile"] as const
export const ANALYTICS_CLIENT_TYPES = ["web", "desktop", "mobile", "api", "daemon"] as const
export const ANALYTICS_PLATFORMS = [
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "web",
  "server",
] as const

export const ANALYTICS_MAX_BATCH_EVENTS = 25
export const ANALYTICS_MAX_BATCH_BYTES = 16 * 1024
export const ANALYTICS_MAX_INDEX_BYTES = 96
export const ANALYTICS_MAX_DURATION_MS = 86_400_000
export const ANALYTICS_MAX_VALUE = 1_000_000
export const ANALYTICS_PUBLIC_MAX_VALUE = 1_000
export const ANALYTICS_ANON_PREFIX = "anon_"

export const BOT_TTFT_EVENT = "bot.ttft" as const
export const BOT_STEER_EVENT = "bot.steer" as const
export const BOT_TELEMETRY_SURFACES = ["bot_wake", "local_clone"] as const
export const BOT_TTFT_TARGETS = ["cold", "warm"] as const
export const BOT_STEER_TARGETS = ["mid_turn"] as const
export type BotTelemetrySurface = (typeof BOT_TELEMETRY_SURFACES)[number]
export type BotTtftTarget = (typeof BOT_TTFT_TARGETS)[number]
export type BotSteerTarget = (typeof BOT_STEER_TARGETS)[number]

export const BOT_REPLY_TTFT_EVENT = "bot.reply_ttft" as const
export const BOT_REPLY_TTFT_SURFACES = ["channel", "dm"] as const
export const BOT_REPLY_TTFT_TARGETS = ["mention", "direct"] as const
export type BotReplyTtftSurface = (typeof BOT_REPLY_TTFT_SURFACES)[number]
export type BotReplyTtftTarget = (typeof BOT_REPLY_TTFT_TARGETS)[number]

export const BOT_STEER_ACK_EVENT = "bot.steer_ack" as const
export const BOT_STEER_ACK_SURFACES = ["profile_card", "task_detail"] as const
export const BOT_STEER_ACK_TARGETS = ["stop_turn", "task_reply"] as const
export type BotSteerAckSurface = (typeof BOT_STEER_ACK_SURFACES)[number]
export type BotSteerAckTarget = (typeof BOT_STEER_ACK_TARGETS)[number]

export const HISTORY_PAGINATE_OLDER_EVENT = "history.paginate_older" as const
export const HISTORY_PAGINATE_OLDER_SURFACES = ["channel", "dm"] as const
export const HISTORY_PAGINATE_OLDER_TARGETS = ["scroll_up", "underfill"] as const
export type HistoryPaginateOlderSurface = (typeof HISTORY_PAGINATE_OLDER_SURFACES)[number]
export type HistoryPaginateOlderTarget = (typeof HISTORY_PAGINATE_OLDER_TARGETS)[number]

export const MACHINE_SSH_ENROLL_EVENT = "machine.ssh_enroll" as const
export const MACHINE_SSH_ENROLL_SURFACES = ["pair_sheet"] as const
export const MACHINE_SSH_ENROLL_TARGETS = ["ssh_config", "known_hosts", "manual"] as const
export const MACHINE_SSH_ENROLL_ERROR_CODES = [
  "",
  "busy",
  "cancelled",
  "ssh_unavailable",
  "invalid_target",
  "unknown_host_key",
  "host_key_changed",
  "auth_required",
  "connection_failed",
  "unsupported_platform",
  "download_failed",
  "install_failed",
  "manifest_failed",
  "run_not_found",
  "activation_failed",
  "untrusted_server_url",
  "token_failed",
  "unknown",
] as const
export const NATIVE_SSH_ENROLL_EVENT = "native.ssh_enroll" as const
const NATIVE_SSH_ENROLL_SURFACES = ["ssh_remote_pair"] as const
const NATIVE_SSH_ENROLL_TARGETS = ["prepare", "activate"] as const
export type MachineSshEnrollTarget = (typeof MACHINE_SSH_ENROLL_TARGETS)[number]
export type MachineSshEnrollErrorCode = (typeof MACHINE_SSH_ENROLL_ERROR_CODES)[number]

export const DAEMON_CLONE_LIFECYCLE_EVENT = "daemon.clone_lifecycle" as const
export const DAEMON_CLONE_LIFECYCLE_SURFACES = ["clone_ctl"] as const
export const DAEMON_CLONE_LIFECYCLE_TARGETS = ["create", "delete", "restore"] as const
export const DAEMON_CLONE_LIFECYCLE_ERROR_CODES = [
  "", "daemon_stopping", "agent_unavailable", "clone_cancelled", "invalid_handle", "clone_not_found",
  "clone_already_active", "clone_limit_reached", "clone_handle_exhausted", "purpose_required", "purpose_too_long",
  "invalid_backend", "backend_not_available", "backend_unhealthy", "invalid_model", "model_required", "unknown",
] as const
export type DaemonCloneLifecycleTarget = (typeof DAEMON_CLONE_LIFECYCLE_TARGETS)[number]
export type DaemonCloneLifecycleErrorCode = (typeof DAEMON_CLONE_LIFECYCLE_ERROR_CODES)[number]

export const DAEMON_INBOX_PULL_EVENT = "daemon.inbox_pull" as const
export const DAEMON_MESSAGE_SEND_EVENT = "daemon.message_send" as const
export const DAEMON_PROXY_OP_SURFACES = ["main", "clone"] as const
export const DAEMON_INBOX_PULL_TARGETS = ["cloud", "local"] as const
export const DAEMON_MESSAGE_SEND_TARGETS = ["community", "forward", "external", "local"] as const
export const DAEMON_PROXY_OP_ERROR_CODES = [
  "pii_blocked", "pii_plugin_timeout", "pii_plugin_failed", "pii_unavailable",
  "channel_not_aligned", "owner_auth_verify_failed", "upstream_timeout", "upstream_error",
  "clone_denied", "dm_forward_forbidden", "rate_limited", "auth_failed",
  "http_4xx", "http_5xx", "client_aborted", "internal_error",
] as const
export type DaemonProxyOpSurface = (typeof DAEMON_PROXY_OP_SURFACES)[number]
export type DaemonInboxPullTarget = (typeof DAEMON_INBOX_PULL_TARGETS)[number]
export type DaemonMessageSendTarget = (typeof DAEMON_MESSAGE_SEND_TARGETS)[number]
export type DaemonProxyOpErrorCode = (typeof DAEMON_PROXY_OP_ERROR_CODES)[number]

export const CORE_E2E_MAX_LATENCY_MS = 60_000
export const MESSAGE_SYNC_E2E_EVENT = "message.sync_e2e" as const
export const NOTIFICATION_BADGE_SYNC_EVENT = "notification.badge_sync" as const
export const PUSH_E2E_DISPATCH_EVENT = "push.e2e_dispatch" as const
const CORE_E2E_SURFACES = ["channel", "dm", "thread"] as const
const PUSH_E2E_ERRORS = [
  "invalid_token", "invalid_payload", "decrypt", "credential_fingerprint", "key_import",
  "sign", "oauth_fetch", "provider_send", "navigate_failed", "ack_failed", "aborted",
] as const
export type CoreMessageE2eSurface = (typeof CORE_E2E_SURFACES)[number]

export function clampE2eLatencyMs(
  createdAt: string | null | undefined, endEpochMs: number,
  floorMs = 0, maxMs = CORE_E2E_MAX_LATENCY_MS, fallbackOnOverflow = false,
): number {
  const cap = Number.isFinite(maxMs) && maxMs > 0
    ? Math.min(ANALYTICS_MAX_DURATION_MS, Math.round(maxMs))
    : CORE_E2E_MAX_LATENCY_MS
  const floor = Number.isFinite(floorMs) && floorMs > 0 ? Math.min(cap, Math.round(floorMs)) : 0
  const createdMs = typeof createdAt === "string" && createdAt ? Date.parse(createdAt) : Number.NaN
  if (!Number.isFinite(createdMs) || !Number.isFinite(endEpochMs)) return floor
  const raw = Math.round(endEpochMs - createdMs)
  if (raw < floor) return floor
  return raw > cap ? (fallbackOnOverflow ? floor : cap) : raw
}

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
  endReason?: TurnEndReason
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
  endReason?: TurnEndReason
  durationMs: number
  value: number
}

export interface AnalyticsEngineDataPointShape {
  indexes: [string]
  blobs:
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
    | [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
  doubles: [number, number]
}

export interface AnalyticsEngineDatasetLike {
  writeDataPoint(event: AnalyticsEngineDataPointShape): void
}

const ANALYTICS_PLATFORM_ALIASES: Readonly<Record<string, AnalyticsPlatform>> = {
  darwin: "macos",
  macos: "macos",
  win32: "windows",
  windows: "windows",
  linux: "linux",
  ios: "ios",
  android: "android",
  web: "web",
  server: "server",
}

export function normalizeAnalyticsPlatform(
  raw: unknown,
  fallback: AnalyticsPlatform = "server",
): AnalyticsPlatform {
  if (typeof raw !== "string") return fallback
  return ANALYTICS_PLATFORM_ALIASES[raw.trim().toLowerCase()] ?? fallback
}

const ANALYTICS_OPTIONAL_OUTCOMES = [...ANALYTICS_EVENT_OUTCOMES, ""] as const
const ANALYTICS_OPTIONAL_END_REASONS = [...TURN_END_REASONS, ""] as const
const EVENT_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,3}$/
const SLUG_RE = /^[a-z0-9][a-z0-9_.-]{0,47}$/
const PURE_NUMERIC_RE = /^\d+$/
const IPV4_LIKE_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/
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

export function isValidAnalyticsSlug(value: string): boolean {
  return SLUG_RE.test(value) && !PURE_NUMERIC_RE.test(value) && !IPV4_LIKE_RE.test(value)
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
}

export function sanitizeAnalyticsSlug(raw: string | null | undefined, fallback = ""): string {
  if (typeof raw !== "string") return fallback
  const lower = raw.trim().toLowerCase()
  let mapped = ""
  let inInvalidRun = false
  for (let i = 0; i < lower.length; i += 1) {
    const code = lower.charCodeAt(i)
    if (isAsciiAlnum(code) || code === 95 || code === 46 || code === 45) {
      mapped += lower[i]!
      inInvalidRun = false
    } else if (!inInvalidRun) {
      mapped += "_"
      inInvalidRun = true
    }
  }
  let start = 0
  while (start < mapped.length && !isAsciiAlnum(mapped.charCodeAt(start))) start += 1
  let end = mapped.length
  while (end > start && !isAsciiAlnum(mapped.charCodeAt(end - 1))) end -= 1
  const cleaned = mapped.slice(start, Math.min(end, start + 48))
  return cleaned && isValidAnalyticsSlug(cleaned) ? cleaned : fallback
}

function parseOptionalSlug(value: unknown): string | null {
  if (value === undefined || value === "") return ""
  return typeof value === "string" && isValidAnalyticsSlug(value) ? value : null
}

export function isPrivacyOptOutExempt(kind: AnalyticsEventKind): boolean {
  switch (kind) {
    case "operation":
    case "lifecycle":
      return true
    case "activity":
    case "interaction":
    case "feature":
      return false
    default:
      return assertNever(kind, "AnalyticsEventKind")
  }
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

  const outcome = parseOneOf(ANALYTICS_OPTIONAL_OUTCOMES, r.outcome, "")
  const clientType = parseOneOf(ANALYTICS_CLIENT_TYPES, r.clientType, defaults?.clientType ?? "web")
  const platform = parseOneOf(ANALYTICS_PLATFORMS, r.platform, defaults?.platform ?? "web")
  const surface = parseOptionalSlug(r.surface)
  const target = parseOptionalSlug(r.target)
  const errorCode = parseOptionalSlug(r.errorCode)
  const appVersion = parseOptionalMatch(r.appVersion, APP_VERSION_RE, defaults?.appVersion)
  const actorId = parseOptionalMatch(r.actorId, ACTOR_ID_RE, defaults?.actorId)
  const entrySource = parseOptionalMatch(r.entrySource, ENTRY_SOURCE_RE, defaults?.entrySource)
  const endReason = parseOneOf(ANALYTICS_OPTIONAL_END_REASONS, r.endReason, "")
  if (
    outcome === null
    || clientType === null
    || platform === null
    || surface === null
    || target === null
    || errorCode === null
    || appVersion === null
    || actorId === null
    || entrySource === null
    || endReason === null
  ) {
    return null
  }
  if (r.name === BOT_TTFT_EVENT) {
    if (
      r.kind !== "operation"
      || !(BOT_TELEMETRY_SURFACES as readonly string[]).includes(surface)
      || !(BOT_TTFT_TARGETS as readonly string[]).includes(target)
      || outcome !== "ok"
    ) {
      return null
    }
  } else if (r.name === BOT_STEER_EVENT) {
    if (
      r.kind !== "operation"
      || !(BOT_TELEMETRY_SURFACES as readonly string[]).includes(surface)
      || !(BOT_STEER_TARGETS as readonly string[]).includes(target)
      || outcome === ""
    ) {
      return null
    }
  } else if (
    r.name === BOT_REPLY_TTFT_EVENT
    || r.name === BOT_STEER_ACK_EVENT
    || r.name === HISTORY_PAGINATE_OLDER_EVENT
  ) {
    const allowed = r.name === BOT_REPLY_TTFT_EVENT
      ? [BOT_REPLY_TTFT_SURFACES, BOT_REPLY_TTFT_TARGETS] as const
      : r.name === BOT_STEER_ACK_EVENT
        ? [BOT_STEER_ACK_SURFACES, BOT_STEER_ACK_TARGETS] as const
        : [HISTORY_PAGINATE_OLDER_SURFACES, HISTORY_PAGINATE_OLDER_TARGETS] as const
    if (
      r.kind !== "operation"
      || !(allowed[0] as readonly string[]).includes(surface)
      || !(allowed[1] as readonly string[]).includes(target)
      || outcome === ""
    ) {
      return null
    }
  } else if (r.name === MACHINE_SSH_ENROLL_EVENT) {
    if (
      r.kind !== "operation"
      || !(MACHINE_SSH_ENROLL_SURFACES as readonly string[]).includes(surface)
      || !(MACHINE_SSH_ENROLL_TARGETS as readonly string[]).includes(target)
      || outcome === ""
      || !(MACHINE_SSH_ENROLL_ERROR_CODES as readonly string[]).includes(errorCode)
    ) {
      return null
    }
  } else if (r.name === NATIVE_SSH_ENROLL_EVENT) {
    if (
      r.kind !== "operation"
      || !(NATIVE_SSH_ENROLL_SURFACES as readonly string[]).includes(surface)
      || !(NATIVE_SSH_ENROLL_TARGETS as readonly string[]).includes(target)
      || outcome === ""
      || !(MACHINE_SSH_ENROLL_ERROR_CODES as readonly string[]).includes(errorCode)
    ) {
      return null
    }
  } else if (r.name === DAEMON_CLONE_LIFECYCLE_EVENT) {
    const okSurface = (DAEMON_CLONE_LIFECYCLE_SURFACES as readonly string[]).includes(surface)
    const okTarget = (DAEMON_CLONE_LIFECYCLE_TARGETS as readonly string[]).includes(target)
    const okErr = (DAEMON_CLONE_LIFECYCLE_ERROR_CODES as readonly string[]).includes(errorCode)
    if (r.kind !== "operation" || !okSurface || !okTarget || outcome === "" || !okErr) return null
  } else if (r.name === DAEMON_INBOX_PULL_EVENT || r.name === DAEMON_MESSAGE_SEND_EVENT) {
    const okSurface = (DAEMON_PROXY_OP_SURFACES as readonly string[]).includes(surface)
    const targets = r.name === DAEMON_INBOX_PULL_EVENT
      ? DAEMON_INBOX_PULL_TARGETS
      : DAEMON_MESSAGE_SEND_TARGETS
    const okTarget = (targets as readonly string[]).includes(target)
    const okErr = outcome === "ok"
      ? errorCode === ""
      : (DAEMON_PROXY_OP_ERROR_CODES as readonly string[]).includes(errorCode)
    if (r.kind !== "operation" || !okSurface || !okTarget || outcome === "" || !okErr) return null
  } else if (r.name === MESSAGE_SYNC_E2E_EVENT || r.name === NOTIFICATION_BADGE_SYNC_EVENT) {
    const isSync = r.name === MESSAGE_SYNC_E2E_EVENT
    const okSurface = (CORE_E2E_SURFACES as readonly string[]).includes(surface)
    const okTarget = isSync ? target === "paint" : target === "passive" || target === "reconcile"
    const okOutcome = isSync || target === "passive" ? outcome === "ok" : outcome !== ""
    const okErr = outcome === "ok" ? errorCode === "" : errorCode === "reconcile_failed"
    if (r.kind !== "operation" || !okSurface || !okTarget || !okOutcome || !okErr) return null
  } else if (r.name === PUSH_E2E_DISPATCH_EVENT) {
    const okPair = ((surface === "apns" || surface === "fcm") && (target === "dispatch" || target === "deferred"))
      || ((surface === "web" || surface === "desktop" || surface === "mobile")
        && (target === "click_land" || target === "cold_open"))
    const okErr = outcome === "ok" ? errorCode === "" : (PUSH_E2E_ERRORS as readonly string[]).includes(errorCode)
    if (r.kind !== "operation" || !okPair || outcome === "" || !okErr) return null
  }

  let value = 1
  if (r.value !== undefined) {
    if (
      typeof r.value !== "number"
      || !Number.isFinite(r.value)
      || r.value < 0
      || r.value > ANALYTICS_MAX_VALUE
    ) {
      return null
    }
    value = r.value
  }

  const durationMs =
    typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.durationMs > 0
      ? Math.min(r.durationMs, ANALYTICS_MAX_DURATION_MS)
      : 0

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
    ...(endReason ? { endReason } : {}),
    durationMs,
    value,
  }
}

export function toAnalyticsEngineDataPoint(e: NormalizedAnalyticsEvent): AnalyticsEngineDataPointShape {
  const indexes: [string] = [`${e.kind}:${e.name}:${e.clientType}`.slice(0, ANALYTICS_MAX_INDEX_BYTES)]
  const doubles: [number, number] = [e.durationMs, e.value]
  if (e.endReason) {
    return {
      indexes,
      blobs: [
        e.kind,
        e.name,
        e.actorId,
        e.clientType,
        e.platform,
        e.appVersion,
        e.surface,
        e.target,
        e.outcome,
        e.errorCode,
        e.entrySource,
        e.endReason,
      ],
      doubles,
    }
  }
  return {
    indexes,
    blobs: [
      e.kind,
      e.name,
      e.actorId,
      e.clientType,
      e.platform,
      e.appVersion,
      e.surface,
      e.target,
      e.outcome,
      e.errorCode,
      e.entrySource,
    ],
    doubles,
  }
}

export function writeNormalizedAnalyticsEvent(
  dataset: AnalyticsEngineDatasetLike | undefined,
  event: NormalizedAnalyticsEvent,
): boolean {
  try {
    if (!dataset || typeof dataset.writeDataPoint !== "function") return false
    dataset.writeDataPoint(toAnalyticsEngineDataPoint(event))
    return true
  } catch {
    return false
  }
}

export function recordWorkerAnalyticsEvent(
  dataset: AnalyticsEngineDatasetLike | undefined,
  event: AnalyticsEventInput | NormalizedAnalyticsEvent,
  defaults?: AnalyticsEventDefaults,
): boolean {
  const normalized = parseAnalyticsEvent(event, defaults)
  if (!normalized) return false
  return writeNormalizedAnalyticsEvent(dataset, normalized)
}

const stripeZeroDecimalChargeCurrencies = new Set([
  "bif",
  "clp",
  "djf",
  "gnf",
  "jpy",
  "kmf",
  "krw",
  "mga",
  "pyg",
  "rwf",
  "vnd",
  "vuv",
  "xaf",
  "xof",
  "xpf",
])

let iso4217Currencies: ReadonlySet<string> | undefined

export function stripeAmountToMajorUnit(amount: number, currency: string): number | null {
  if (!Number.isSafeInteger(amount) || amount < 0) return null
  const normalizedCurrency = currency.toUpperCase()
  iso4217Currencies ??= new Set(Intl.supportedValuesOf("currency"))
  if (!iso4217Currencies.has(normalizedCurrency)) return null
  return amount / (stripeZeroDecimalChargeCurrencies.has(normalizedCurrency.toLowerCase()) ? 1 : 100)
}
