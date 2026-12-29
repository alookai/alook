import {
  BOOT_IPC_FAILURE_REASONS,
  BOOT_PATH_SOURCES,
  BOOT_PROBE_IDS,
  BOOT_TIMING_KINDS,
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_MAX_ASSET_PATH_LENGTH,
  CLIENT_ERROR_MAX_BATCH_EVENTS,
  CLIENT_ERROR_MAX_BREADCRUMBS,
  CLIENT_ERROR_MAX_BREADCRUMB_LENGTH,
  CLIENT_ERROR_MAX_CAUSE_LENGTH,
  CLIENT_ERROR_MAX_COMPONENT_FRAME_LENGTH,
  CLIENT_ERROR_MAX_COMPONENT_STACK_FRAMES,
  CLIENT_ERROR_MAX_ENDPOINT_LENGTH,
  CLIENT_ERROR_MAX_FRAME_LENGTH,
  CLIENT_ERROR_MAX_MESSAGE_LENGTH,
  CLIENT_ERROR_MAX_STACK_FRAMES,
  CLIENT_ERROR_PLATFORMS,
  CLIENT_ERROR_SEMVER_RE,
  DAEMON_INSTALL_SOURCES,
  DAEMON_UPDATE_OUTCOMES,
  MOBILE_PUSH_WAKE_OUTCOMES,
  MOBILE_PUSH_WAKE_SOURCES,
  NATIVE_CLIENT_ERROR_KINDS,
  NATIVE_CLIENT_ERROR_PLATFORMS,
  NOTIF_PIPELINE_OUTCOMES,
  NOTIF_PIPELINE_STAGES,
  isLowSeverityClientErrorKind,
  normalizeClientErrorEvent,
  sanitizeClientErrorAssetPath,
  sanitizeClientErrorEndpoint,
  toClientErrorWaeDataPoint,
  type ClientErrorPlatform,
  type NormalizedClientErrorEvent,
} from "@alook/shared/client-errors"
import { z } from "zod"
import type { ApiEnv } from "../types"

const LOG_WINDOW_MS = 60_000
const LOG_SAMPLE_EVERY = 20
const MAX_LOG_BUCKETS = 128

const clientErrorStateSchema = z.strictObject({
  swState: z.string().max(24).optional(),
  online: z.boolean().optional(),
  visibilityState: z.string().max(16).optional(),
  recoveryAttempt: z.number().int().min(0).max(999).optional(),
  expectedSchemaVersion: z.number().int().min(0).max(999_999).optional(),
  availableBuildId: z.string().max(64).optional(),
  elapsedMs: z.number().int().min(0).max(86_400_000).optional(),
  stallStage: z.string().max(32).optional(),
  assetPath: z.string().max(CLIENT_ERROR_MAX_ASSET_PATH_LENGTH).refine(
    (v) => sanitizeClientErrorAssetPath(v) === v,
    { error: "invalid assetPath" },
  ).optional(),
  digest: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  cause: z.string().max(CLIENT_ERROR_MAX_CAUSE_LENGTH * 2).optional(),
  httpStatus: z.number().int().min(0).max(599).optional(),
  endpoint: z.string().max(CLIENT_ERROR_MAX_ENDPOINT_LENGTH).refine(
    (v) => sanitizeClientErrorEndpoint(v) === v,
    { error: "invalid endpoint" },
  ).optional(),
  isJson: z.boolean().optional(),
  probeReason: z.string().regex(/^[a-z0-9_]{1,24}$/).optional(),
  bootKind: z.enum(BOOT_TIMING_KINDS).optional(),
  pathRefreshMs: z.number().int().min(0).max(86_400_000).optional(),
  pathSource: z.enum(BOOT_PATH_SOURCES).optional(),
  discoveryTotalMs: z.number().int().min(0).max(86_400_000).optional(),
  healthyCount: z.number().int().min(0).max(128).optional(),
  slowestProbeId: z.enum(BOOT_PROBE_IDS).optional(),
  slowestProbeMs: z.number().int().min(0).max(86_400_000).optional(),
  bootTotalMs: z.number().int().min(0).max(86_400_000).optional(),
  updateOutcome: z.enum(DAEMON_UPDATE_OUTCOMES).optional(),
  installSource: z.enum(DAEMON_INSTALL_SOURCES).optional(),
  fromVersion: z.string().max(32).regex(CLIENT_ERROR_SEMVER_RE).optional(),
  toVersion: z.string().max(32).regex(CLIENT_ERROR_SEMVER_RE).optional(),
  durationMs: z.number().int().min(0).max(86_400_000).optional(),
  shellVersion: z.string().max(32).regex(CLIENT_ERROR_SEMVER_RE).optional(),
  ipcFailureReason: z.enum(BOOT_IPC_FAILURE_REASONS).optional(),
  wakeSource: z.enum(MOBILE_PUSH_WAKE_SOURCES).optional(),
  wakeOutcome: z.enum(MOBILE_PUSH_WAKE_OUTCOMES).optional(),
  notifStage: z.enum(NOTIF_PIPELINE_STAGES).optional(),
  notifOutcome: z.enum(NOTIF_PIPELINE_OUTCOMES).optional(),
})

const clientErrorEventSchema = z.strictObject({
  platform: z.enum(CLIENT_ERROR_PLATFORMS),
  kind: z.enum(CLIENT_ERROR_KINDS),
  appVersion: z.string().max(32).optional(),
  webBuildId: z.string().max(64).optional(),
  schemaVersion: z.number().int().min(0).max(999_999).optional(),
  surface: z.string().max(128).optional(),
  boundary: z.string().max(64).optional(),
  fingerprint: z.string().max(64).optional(),
  name: z.string().max(64).optional(),
  code: z.string().max(64).optional(),
  message: z.string().max(CLIENT_ERROR_MAX_MESSAGE_LENGTH * 2).optional(),
  stack: z.array(z.string().max(CLIENT_ERROR_MAX_FRAME_LENGTH * 2)).max(CLIENT_ERROR_MAX_STACK_FRAMES).optional(),
  componentStack: z.array(z.string().max(CLIENT_ERROR_MAX_COMPONENT_FRAME_LENGTH + 32)).max(CLIENT_ERROR_MAX_COMPONENT_STACK_FRAMES).optional(),
  breadcrumbs: z.array(z.string().max(CLIENT_ERROR_MAX_BREADCRUMB_LENGTH * 2)).max(CLIENT_ERROR_MAX_BREADCRUMBS).optional(),
  state: clientErrorStateSchema.optional(),
})

const clientErrorBatchSchema = z.strictObject({
  events: z.array(clientErrorEventSchema).min(1).max(CLIENT_ERROR_MAX_BATCH_EVENTS),
})

const nativeClientErrorEventSchema = clientErrorEventSchema.extend({
  platform: z.enum(NATIVE_CLIENT_ERROR_PLATFORMS),
  kind: z.enum(NATIVE_CLIENT_ERROR_KINDS),
  appVersion: z.string().max(32).regex(CLIENT_ERROR_SEMVER_RE),
})

const nativeClientErrorBatchSchema = z.strictObject({
  events: z.array(nativeClientErrorEventSchema).min(1).max(CLIENT_ERROR_MAX_BATCH_EVENTS),
})

const NATIVE_PLATFORM_SET = new Set<string>(NATIVE_CLIENT_ERROR_PLATFORMS)
const NATIVE_UA_RE = /^AlookNative\/\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,24})?\s*\(([^()]{1,48})\)/
const NATIVE_OS_MACOS_RE = /^macOS(?:\s+(\d{1,2}))?(?:$|[.\s;])/i
const NATIVE_OS_WINDOWS_RE = /^Windows(?:$|[.\s;])/i
const NATIVE_OS_LINUX_RE = /^Linux(?:$|[.\s;])/i
const NATIVE_OS_IOS_RE = /^iOS(?:\s+(\d{1,2}))?(?:$|[.\s;])/i
const NATIVE_OS_ANDROID_RE = /^Android(?:\s+(\d{1,2}))?(?:$|[.\s;])/i

export interface ParseApiClientErrorOptions {
  nativeOnly?: boolean
}

function fallbackOsForNativePlatform(platform: ClientErrorPlatform | undefined): string {
  switch (platform) {
    case "desktop_macos":
      return "macos"
    case "desktop_windows":
      return "windows"
    case "desktop_linux":
      return "linux"
    case "ios":
      return "ios"
    case "android":
      return "android"
    default:
      return "other"
  }
}

function parseNativeOsToken(rawToken: string): string {
  const token = rawToken.split(";", 1)[0]?.trim() ?? ""
  if (!token) return ""
  const macos = NATIVE_OS_MACOS_RE.exec(token)
  if (macos) return withMajor("macos", macos[1])
  if (NATIVE_OS_WINDOWS_RE.test(token)) return "windows"
  if (NATIVE_OS_LINUX_RE.test(token)) return "linux"
  const ios = NATIVE_OS_IOS_RE.exec(token)
  if (ios) return withMajor("ios", ios[1])
  const android = NATIVE_OS_ANDROID_RE.exec(token)
  if (android) return withMajor("android", android[1])
  return ""
}

export interface ApiClientUserAgentInfo {
  browser: string
  os: string
}

export type ApiClientErrorParseResult =
  | { ok: true; events: NormalizedClientErrorEvent[] }
  | { ok: false }

export interface ApiClientErrorIngestResult {
  written: number
  logged: number
}

interface LogSampleBucket {
  windowStart: number
  count: number
  suppressed: number
}

const logSampleBuckets = new Map<string, LogSampleBucket>()

function clampMajor(raw: string | undefined): string {
  if (!raw) return ""
  const n = Number(raw)
  return Number.isInteger(n) && n >= 1 && n <= 999 ? String(n) : ""
}

function withMajor(family: string, major: string | undefined): string {
  const m = clampMajor(major)
  return m ? `${family}/${m}` : family
}

function parseChUaBrand(chUa: string): string {
  if (!chUa) return ""
  const edg = /"Microsoft Edge";\s*v="(\d{1,3})"/i.exec(chUa)
  if (edg) return withMajor("edge", edg[1])
  const opr = /"Opera";\s*v="(\d{1,3})"/i.exec(chUa)
  if (opr) return withMajor("opera", opr[1])
  const chrome = /"Google Chrome";\s*v="(\d{1,3})"/i.exec(chUa)
  if (chrome) return withMajor("chrome", chrome[1])
  const chromium = /"Chromium";\s*v="(\d{1,3})"/i.exec(chUa)
  if (chromium) return withMajor("chrome", chromium[1])
  return ""
}

export function parseApiClientUserAgent(
  headers: Headers | undefined,
  platform?: ClientErrorPlatform,
  options?: ParseApiClientErrorOptions,
): ApiClientUserAgentInfo {
  const nativeOnly = options?.nativeOnly === true
  const isNativePlatform = platform !== undefined && NATIVE_PLATFORM_SET.has(platform)
  const ua = (headers?.get("user-agent") ?? "").slice(0, 512)

  if (nativeOnly || isNativePlatform) {
    const nativeMatch = NATIVE_UA_RE.exec(ua)
    if (nativeMatch) {
      const parsedOs = parseNativeOsToken(nativeMatch[1] ?? "")
      return {
        browser: "native_shell",
        os: parsedOs || fallbackOsForNativePlatform(platform),
      }
    }
    if (nativeOnly) {
      return {
        browser: "native_shell",
        os: fallbackOsForNativePlatform(platform),
      }
    }
  }

  if (!headers) return { browser: "other", os: "other" }
  const chUa = (headers.get("sec-ch-ua") ?? "").slice(0, 256)
  const chPlatRaw = (headers.get("sec-ch-ua-platform") ?? "").slice(0, 64).replaceAll('"', "").trim().toLowerCase()

  let os = "other"
  if (/\b(?:iPhone|iPad|iPod)\b/i.test(ua) || chPlatRaw === "ios") {
    const m = /\bOS (\d{1,2})[_.\d]{0,10}/i.exec(ua)
    os = withMajor("ios", m?.[1])
  } else if (/\bAndroid\b/i.test(ua) || chPlatRaw === "android") {
    const m = /\bAndroid (\d{1,2})\b/i.exec(ua)
    os = withMajor("android", m?.[1])
  } else if (/\bWindows\b/i.test(ua) || chPlatRaw === "windows") {
    os = "windows"
  } else if (/\b(?:Macintosh|Mac OS X)\b/i.test(ua) || chPlatRaw === "macos") {
    os = "macos"
  } else if (/\bCrOS\b/i.test(ua) || chPlatRaw === "chrome os") {
    os = "chromeos"
  } else if (/\bLinux\b/i.test(ua) || chPlatRaw === "linux") {
    os = "linux"
  }

  let browser = "other"
  const isWv = /;\s*wv\)/i.test(ua)
  const edg = /\bEdg(?:A|iOS)?\/(\d{1,3})\b/.exec(ua)
  const opr = /\b(?:OPR|Opera|OPiOS)\/(\d{1,3})\b/.exec(ua)
  const samsung = /\bSamsungBrowser\/(\d{1,3})\b/.exec(ua)
  const crios = /\bCriOS\/(\d{1,3})\b/.exec(ua)
  const fxios = /\bFxiOS\/(\d{1,3})\b/.exec(ua)
  const chrome = /\b(?:Chrome|Chromium)\/(\d{1,3})\b/.exec(ua)
  const firefox = /\bFirefox\/(\d{1,3})\b/.exec(ua)
  const safariVer = /\bVersion\/(\d{1,3})\b/.exec(ua)

  if (edg) {
    const family = platform === "desktop_windows" || isWv || /\bWebView2\b/i.test(ua) ? "webview2" : "edge"
    browser = withMajor(family, edg[1])
  } else if (os.startsWith("android") && (isWv || (safariVer && chrome && /\bMobile\b/i.test(ua)))) {
    browser = withMajor("android_webview", chrome?.[1])
  } else if (crios) {
    browser = withMajor("chrome_ios", crios[1])
  } else if (fxios) {
    browser = withMajor("firefox_ios", fxios[1])
  } else if (opr) {
    browser = withMajor("opera", opr[1])
  } else if (samsung) {
    browser = withMajor("samsung", samsung[1])
  } else if (firefox) {
    browser = withMajor("firefox", firefox[1])
  } else if (chrome) {
    const chBrand = parseChUaBrand(chUa)
    browser = chBrand && chBrand.startsWith("edge/")
      ? (platform === "desktop_windows" ? chBrand.replace("edge/", "webview2/") : chBrand)
      : withMajor("chrome", chrome[1])
  } else if (/\bWebKitGTK\b/i.test(ua) || (platform === "desktop_linux" && /\bAppleWebKit\//i.test(ua))) {
    browser = "webkitgtk"
  } else if (/\bAppleWebKit\//i.test(ua) && /\bSafari\//i.test(ua)) {
    browser = withMajor("safari", safariVer?.[1])
  } else if (/\bAppleWebKit\//i.test(ua) && (os.startsWith("ios") || platform === "ios" || platform === "desktop_macos")) {
    browser = "wkwebview"
  } else {
    const chBrand = parseChUaBrand(chUa)
    if (chBrand) browser = chBrand
  }

  return { browser, os }
}

export function parseApiClientErrorBatch(
  raw: unknown,
  headers?: Headers,
  options?: ParseApiClientErrorOptions,
): ApiClientErrorParseResult {
  const schema = options?.nativeOnly ? nativeClientErrorBatchSchema : clientErrorBatchSchema
  const parsed = schema.safeParse(raw)
  if (!parsed.success) return { ok: false }
  return {
    ok: true,
    events: parsed.data.events.map((item) =>
      normalizeClientErrorEvent(item, parseApiClientUserAgent(headers, item.platform, options)),
    ),
  }
}

function shouldEmitSampledLog(key: string, nowMs: number): { emit: boolean; suppressedCount: number } {
  const existing = logSampleBuckets.get(key)
  if (!existing || nowMs - existing.windowStart >= LOG_WINDOW_MS) {
    if (logSampleBuckets.size >= MAX_LOG_BUCKETS) {
      const oldest = logSampleBuckets.keys().next().value
      if (oldest !== undefined) logSampleBuckets.delete(oldest)
    }
    logSampleBuckets.set(key, { windowStart: nowMs, count: 1, suppressed: 0 })
    return { emit: true, suppressedCount: 0 }
  }
  existing.count += 1
  if ((existing.count - 1) % LOG_SAMPLE_EVERY === 0) {
    const suppressedCount = existing.suppressed
    existing.suppressed = 0
    return { emit: true, suppressedCount }
  }
  existing.suppressed += 1
  return { emit: false, suppressedCount: 0 }
}

export function ingestApiClientErrors(
  env: Pick<ApiEnv, "CLIENT_ERRORS"> | undefined,
  events: readonly NormalizedClientErrorEvent[],
  nowMs = Date.now(),
): ApiClientErrorIngestResult {
  let written = 0
  let logged = 0
  const dataset = env?.CLIENT_ERRORS

  for (const event of events) {
    try {
      if (dataset && typeof dataset.writeDataPoint === "function") {
        dataset.writeDataPoint(toClientErrorWaeDataPoint(event))
        written += 1
      }
    } catch {}

    const sampleKey = `${event.platform}:${event.appVersion}:${event.kind}:${event.fingerprint}`
    const sample = shouldEmitSampledLog(sampleKey, nowMs)
    if (sample.emit) {
      logged += 1
      const lowSeverity = isLowSeverityClientErrorKind(event.kind)
      const payload = JSON.stringify({
        event: lowSeverity ? "client_error_info" : "client_error",
        platform: event.platform,
        browser: event.browser,
        os: event.os,
        appVersion: event.appVersion,
        webBuildId: event.webBuildId,
        schemaVersion: event.schemaVersion,
        surface: event.surface,
        kind: event.kind,
        boundary: event.boundary,
        fingerprint: event.fingerprint,
        name: event.name,
        code: event.code,
        message: event.message,
        stack: event.stack,
        ...(event.componentStack?.length ? { componentStack: event.componentStack } : {}),
        breadcrumbs: event.breadcrumbs,
        ...(event.state ? { state: event.state } : {}),
        ...(sample.suppressedCount > 0 ? { suppressedCount: sample.suppressedCount } : {}),
      })
      if (lowSeverity) {
        console.info(payload)
      } else {
        console.warn(payload)
      }
    }
  }

  return { written, logged }
}

export function resetApiClientErrorLogSamplingForTests(): void {
  logSampleBuckets.clear()
}
