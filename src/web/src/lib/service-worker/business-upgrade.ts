import { resolveCommunityModulePlan } from "../community/navigation/community-route"
import { isCommunityApplicationPath } from "../community/navigation/application-route"

export const BUSINESS_UPDATE_MARKER = "__alook_schema_update"
export const BUSINESS_UPDATE_BUDGET_PARAM = "__alook_update_budget"
export const UPDATE_ATTEMPT_STORAGE_KEY = "alook:business-schema-update-attempt"
const BOOT_RETRY_WEB_RELOAD_STORAGE_KEY = "alook:boot-retry-web-reload"
const UPDATE_TIMING_STORAGE_KEY = "alook:web-update-timing"
export const WORKER_VERSION_PROBE = "alook:worker-version"
export const CURRENT_DOCUMENT_REQUEST = "alook:current-document"
export const WARM_COMMUNITY_ENTRY_ASSETS = "alook:warm-community-entry-assets"

const MAX_AUTO_ATTEMPTS = 3
export const MAX_CROSS_BUILD_ATTEMPTS = 5
export const CROSS_BUILD_BUDGET_WINDOW_MS = 10 * 60 * 1_000
export const CLOCK_SKEW_TOLERANCE_MS = 60_000
const UPDATE_TIMING_MAX_NAV_AGE_MS = 2 * 60 * 1_000
const AUTO_ATTEMPT_BACKOFF_MS = [30_000, 120_000] as const

export type LiveWebVersion = { schemaVersion: number; buildId: string; latestDaemonVersion?: string }
export type BusinessDocumentIdentity = { schemaVersion: number; buildId?: string }
export type VersionProbeFailure = { reason: string; httpStatus?: number }
export type UpdateAttemptRecord = {
  marker: string
  attempts: number
  at: number
  totalAttempts: number
  windowStartedAt: number
}
export type UpdateBudgetDecision = {
  allowed: boolean
  reason: "budget_exhausted" | "per_build_cap" | "backoff" | null
  nextAttempt: number
  nextTotal: number
}
export type UpdateTimingHandoff = {
  startedAt: number
  readyAt?: number
  navAt: number
  trigger: string
  layer: "inline_boot_guard" | "runtime_orchestrator"
  fromBuild?: string
  toBuild?: string
  attempt: number
  usedSwUnregister?: boolean
}

let lastVersionProbeFailure: VersionProbeFailure | null = null
const bootRetryReloadTargets = new Set<string>()

export function getLastVersionProbeFailure(): VersionProbeFailure | null {
  return lastVersionProbeFailure
}

export function resetLastVersionProbeFailureForTests(): void {
  lastVersionProbeFailure = null
  bootRetryReloadTargets.clear()
}

const WEB_BUILD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const CHUNK_LOAD_ERROR_PATTERN =
  /\bChunkLoadError\b|Loading (?:CSS )?chunk\b|Failed to load chunk\b|Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b|Unable to preload CSS\b/i
const CHUNK_ASSET_PATH_PATTERN = /^\/_next\/static\/(?:chunks|css)\//

function parseReleaseTuple(value: unknown): readonly [number, number, number] | null {
  const match = typeof value === "string" ? RELEASE_VERSION_PATTERN.exec(value) : null
  if (!match) return null
  const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])]
  return tuple.every(Number.isSafeInteger) ? tuple : null
}

export const isValidReleaseVersion = (value: unknown): value is string => parseReleaseTuple(value) !== null

export function pickHigherReleaseVersion(a: string | undefined, b: string | undefined): string | undefined {
  const parsedA = parseReleaseTuple(a), parsedB = parseReleaseTuple(b)
  if (!parsedA) return parsedB ? b : undefined
  if (!parsedB) return a
  return (parsedA[0] - parsedB[0] || parsedA[1] - parsedB[1] || parsedA[2] - parsedB[2]) >= 0 ? a : b
}

export function isValidWebBuildId(value: unknown): value is string {
  return typeof value === "string" && WEB_BUILD_ID_PATTERN.test(value)
}

export function isChunkLoadError(error: unknown, depth = 0): boolean {
  if (depth > 3 || !error || typeof error !== "object") return false
  const record = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (record.name === "ChunkLoadError") return true
  if (typeof record.message === "string" && CHUNK_LOAD_ERROR_PATTERN.test(record.message)) return true
  if (record.cause !== undefined && record.cause !== error) return isChunkLoadError(record.cause, depth + 1)
  return false
}

export function isChunkResourceErrorEvent(event: Event): boolean {
  const target = event.target as { tagName?: unknown; src?: unknown; href?: unknown } | null | undefined
  if (!target || typeof target.tagName !== "string") return false
  const tag = target.tagName.toUpperCase()
  const rawUrl = tag === "SCRIPT" ? target.src : tag === "LINK" ? target.href : undefined
  if (typeof rawUrl !== "string" || !rawUrl) return false
  try {
    const base = typeof window !== "undefined" ? window.location.href : "https://alook.invalid"
    const url = new URL(rawUrl, base)
    if (typeof window !== "undefined" && url.origin !== new URL(base).origin) return false
    return CHUNK_ASSET_PATH_PATTERN.test(url.pathname)
  } catch {
    return false
  }
}

export function isBusinessDocumentPath(pathname: string): boolean {
  return isCommunityApplicationPath(pathname) || resolveCommunityModulePlan(pathname).route === "public-invite"
}

export function isCurrentBusinessDocument(): boolean {
  try { return typeof window !== "undefined" && isBusinessDocumentPath(new URL(window.location.href).pathname) } catch { return false }
}

export function businessUpdateMarker(version: number, buildId?: string): string {
  return buildId ? `${version}:${buildId}` : String(version)
}

export function parseBusinessUpdateMarker(raw: string | null): { marker: string; attempt: number } | null {
  if (!raw) return null
  const sep = raw.indexOf("~")
  const marker = sep === -1 ? raw : raw.slice(0, sep)
  const colon = marker.indexOf(":")
  const versionPart = colon === -1 ? marker : marker.slice(0, colon)
  if (!/^[1-9]\d*$/.test(versionPart) || !Number.isSafeInteger(Number.parseInt(versionPart, 10))) return null
  if (colon !== -1 && !isValidWebBuildId(marker.slice(colon + 1))) return null
  if (sep === -1) return { marker, attempt: 1 }
  const suffix = raw.slice(sep + 1)
  if (!/^[1-9]\d*$/.test(suffix)) return null
  const parsed = Number.parseInt(suffix, 10)
  return Number.isSafeInteger(parsed) ? { marker, attempt: parsed } : null
}

export function parseBusinessUpdateBudget(raw: string | null): number | null {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null
  const parsed = Number.parseInt(raw, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

export function stripBusinessUpdateParams(url: URL): boolean {
  const hadMarker = url.searchParams.has(BUSINESS_UPDATE_MARKER)
  const hadBudget = url.searchParams.has(BUSINESS_UPDATE_BUDGET_PARAM)
  if (hadMarker) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
  if (hadBudget) url.searchParams.delete(BUSINESS_UPDATE_BUDGET_PARAM)
  return hadMarker || hadBudget
}

export function businessUpdateUrl(
  href: string,
  version: number,
  buildId?: string,
  attempt?: number,
  totalBudget?: number,
): string | null {
  const url = new URL(href)
  if (!isBusinessDocumentPath(url.pathname)) return null
  const base = businessUpdateMarker(version, buildId)
  const current = url.searchParams.get(BUSINESS_UPDATE_MARKER)
  if (attempt === undefined) {
    if (current === base) return null
    url.searchParams.set(BUSINESS_UPDATE_MARKER, base)
  } else {
    let suffix = attempt > 1 ? attempt : 0
    let param = suffix > 0 ? `${base}~${suffix}` : base
    while (param === current) {
      suffix = suffix > 0 ? suffix + 1 : 2
      param = `${base}~${suffix}`
    }
    url.searchParams.set(BUSINESS_UPDATE_MARKER, param)
  }
  if (totalBudget !== undefined && Number.isSafeInteger(totalBudget) && totalBudget > 0) {
    url.searchParams.set(BUSINESS_UPDATE_BUDGET_PARAM, String(totalBudget))
  }
  return url.href
}

export function parseUpdateAttemptRecord(raw: string | null, now = Date.now()): UpdateAttemptRecord | null {
  if (!raw) return null
  try {
    const p = JSON.parse(raw) as Partial<UpdateAttemptRecord> | null
    if (
      p
      && typeof p === "object"
      && typeof p.marker === "string"
      && p.marker.length > 0
      && typeof p.attempts === "number"
      && Number.isSafeInteger(p.attempts)
      && p.attempts > 0
      && typeof p.at === "number"
      && Number.isFinite(p.at)
    ) {
      if (p.at > now + CLOCK_SKEW_TOLERANCE_MS) return null
      const rawTotal = typeof p.totalAttempts === "number" && Number.isSafeInteger(p.totalAttempts) && p.totalAttempts >= 0
        ? p.totalAttempts
        : p.attempts
      const rawWindowStart = typeof p.windowStartedAt === "number" && Number.isFinite(p.windowStartedAt)
        ? p.windowStartedAt
        : p.at
      const clampedWindowStart = rawWindowStart > now + CLOCK_SKEW_TOLERANCE_MS ? now : rawWindowStart
      const windowExpired = Math.max(0, now - clampedWindowStart) >= CROSS_BUILD_BUDGET_WINDOW_MS
      return {
        marker: p.marker,
        attempts: p.attempts,
        at: p.at,
        totalAttempts: windowExpired ? 0 : Math.max(rawTotal, windowExpired ? 0 : p.attempts),
        windowStartedAt: windowExpired ? now : clampedWindowStart,
      }
    }
    if (p !== null && typeof p === "object") return null
  } catch {
    if (raw.trim().startsWith("{") || raw.trim().startsWith("[")) return null
  }
  const trimmed = raw.trim()
  if (!trimmed || !parseBusinessUpdateMarker(trimmed)) return null
  return {
    marker: trimmed,
    attempts: MAX_AUTO_ATTEMPTS,
    at: now,
    totalAttempts: MAX_AUTO_ATTEMPTS,
    windowStartedAt: now,
  }
}

export function readUpdateAttemptRecord(href: string, now = Date.now()): UpdateAttemptRecord | null {
  let urlMarker: { marker: string; attempt: number } | null = null
  let urlBudget: number | null = null
  try {
    const url = new URL(href)
    urlMarker = parseBusinessUpdateMarker(url.searchParams.get(BUSINESS_UPDATE_MARKER))
    urlBudget = parseBusinessUpdateBudget(url.searchParams.get(BUSINESS_UPDATE_BUDGET_PARAM))
  } catch {}
  let stored: UpdateAttemptRecord | null = null
  let storageFailed = false
  try {
    stored = parseUpdateAttemptRecord(sessionStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY), now)
  } catch {
    storageFailed = true
  }
  if (stored) {
    if (urlBudget !== null && urlBudget > stored.totalAttempts) {
      return { ...stored, totalAttempts: urlBudget }
    }
    return stored
  }
  if (urlMarker) {
    const attempts = urlMarker.attempt
    const totalAttempts = Math.max(attempts, urlBudget ?? (storageFailed ? attempts : attempts))
    return {
      marker: urlMarker.marker,
      attempts,
      at: now,
      totalAttempts,
      windowStartedAt: now,
    }
  }
  if (urlBudget !== null) {
    return {
      marker: "",
      attempts: 0,
      at: now,
      totalAttempts: urlBudget,
      windowStartedAt: now,
    }
  }
  return null
}

function activeTotalAttempts(record: UpdateAttemptRecord | null, now: number): number {
  if (!record || record.totalAttempts <= 0) return 0
  if (record.windowStartedAt > now + CLOCK_SKEW_TOLERANCE_MS) return 0
  if (Math.max(0, now - record.windowStartedAt) >= CROSS_BUILD_BUDGET_WINDOW_MS) return 0
  return record.totalAttempts
}

function perBuildBlockReason(
  record: UpdateAttemptRecord | null,
  marker: string,
  now: number,
): "per_build_cap" | "backoff" | null {
  if (!record || record.marker !== marker || record.attempts <= 0) return null
  if (record.at > now + CLOCK_SKEW_TOLERANCE_MS) return null
  if (record.attempts >= MAX_AUTO_ATTEMPTS) return "per_build_cap"
  const elapsed = Math.max(0, now - record.at)
  const delay = AUTO_ATTEMPT_BACKOFF_MS[Math.max(0, Math.min(record.attempts - 1, AUTO_ATTEMPT_BACKOFF_MS.length - 1))]!
  return elapsed < delay ? "backoff" : null
}

export function evaluateUpdateAttemptBudget(
  stored: UpdateAttemptRecord | null,
  local: UpdateAttemptRecord | null,
  marker: string,
  now = Date.now(),
): UpdateBudgetDecision {
  const storedAttempts = stored?.marker === marker ? stored.attempts : 0
  const localAttempts = local?.marker === marker ? local.attempts : 0
  const nextAttempt = Math.max(storedAttempts, localAttempts) + 1
  const currentTotal = Math.max(activeTotalAttempts(stored, now), activeTotalAttempts(local, now))
  const nextTotal = currentTotal + 1

  if (currentTotal >= MAX_CROSS_BUILD_ATTEMPTS) {
    return { allowed: false, reason: "budget_exhausted", nextAttempt, nextTotal }
  }
  const blockReason = perBuildBlockReason(stored, marker, now) ?? perBuildBlockReason(local, marker, now)
  if (blockReason) {
    return { allowed: false, reason: blockReason, nextAttempt, nextTotal }
  }
  return { allowed: true, reason: null, nextAttempt, nextTotal }
}

export function computeNextAttemptRecord(
  prev: UpdateAttemptRecord | null,
  marker: string,
  now = Date.now(),
  minTotal = 0,
): UpdateAttemptRecord {
  const prevTotal = activeTotalAttempts(prev, now)
  const windowStartedAt = prevTotal > 0 && prev ? prev.windowStartedAt : now
  const attempts = prev?.marker === marker ? prev.attempts + 1 : 1
  const totalAttempts = Math.max(prevTotal + 1, minTotal, attempts)
  return {
    marker,
    attempts,
    at: now,
    totalAttempts,
    windowStartedAt,
  }
}

export function writeUpdateAttemptRecord(
  href: string,
  marker: string,
  minTotal = 0,
  now = Date.now(),
): { previousRaw: string | null; writtenRaw: string; record: UpdateAttemptRecord } {
  let previousRaw: string | null = null
  let prev: UpdateAttemptRecord | null = null
  try {
    previousRaw = sessionStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY)
    prev = parseUpdateAttemptRecord(previousRaw, now)
  } catch {}
  const baseline = prev ?? readUpdateAttemptRecord(href, now)
  const record = computeNextAttemptRecord(baseline, marker, now, minTotal)
  const writtenRaw = JSON.stringify(record)
  try { sessionStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, writtenRaw) } catch {}
  return { previousRaw, writtenRaw, record }
}

export function restoreUpdateAttemptRecord(saved: { previousRaw: string | null; writtenRaw: string }): void {
  try {
    if (sessionStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY) !== saved.writtenRaw) return
    if (saved.previousRaw === null) sessionStorage.removeItem(UPDATE_ATTEMPT_STORAGE_KEY)
    else sessionStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, saved.previousRaw)
  } catch {}
}

export function writeUpdateTimingHandoff(handoff: UpdateTimingHandoff): void {
  try {
    sessionStorage.setItem(UPDATE_TIMING_STORAGE_KEY, JSON.stringify({
      startedAt: handoff.startedAt,
      ...(handoff.readyAt !== undefined ? { readyAt: handoff.readyAt } : {}),
      navAt: handoff.navAt,
      trigger: handoff.trigger,
      layer: handoff.layer,
      ...(handoff.fromBuild ? { fromBuild: handoff.fromBuild } : {}),
      ...(handoff.toBuild ? { toBuild: handoff.toBuild } : {}),
      attempt: handoff.attempt,
      ...(handoff.usedSwUnregister ? { usedSwUnregister: true } : {}),
    }))
  } catch {}
}

export function clearUpdateTimingHandoff(): void {
  try { sessionStorage.removeItem(UPDATE_TIMING_STORAGE_KEY) } catch {}
}

export function consumeUpdateTimingHandoff(
  now = Date.now(),
  expected?: { toBuild?: string; attempt?: number },
): {
  handoff: UpdateTimingHandoff
  totalMs: number
  switchMs: number
  readyMs?: number
} | null {
  let raw: string | null = null
  try {
    raw = sessionStorage.getItem(UPDATE_TIMING_STORAGE_KEY)
    if (raw !== null) sessionStorage.removeItem(UPDATE_TIMING_STORAGE_KEY)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<UpdateTimingHandoff> | null
    if (
      !parsed
      || typeof parsed !== "object"
      || typeof parsed.startedAt !== "number"
      || !Number.isFinite(parsed.startedAt)
      || typeof parsed.navAt !== "number"
      || !Number.isFinite(parsed.navAt)
      || typeof parsed.trigger !== "string"
      || (parsed.layer !== "inline_boot_guard" && parsed.layer !== "runtime_orchestrator")
      || typeof parsed.attempt !== "number"
      || !Number.isSafeInteger(parsed.attempt)
      || parsed.attempt <= 0
    ) {
      return null
    }
    if (parsed.toBuild !== undefined && !isValidWebBuildId(parsed.toBuild)) return null
    if (expected?.toBuild !== undefined && parsed.toBuild !== expected.toBuild) return null
    if (expected?.attempt !== undefined && parsed.attempt !== expected.attempt) return null
    if (
      parsed.navAt > now + CLOCK_SKEW_TOLERANCE_MS
      || parsed.startedAt > now + CLOCK_SKEW_TOLERANCE_MS
      || parsed.navAt < parsed.startedAt - CLOCK_SKEW_TOLERANCE_MS
      || now - parsed.navAt > UPDATE_TIMING_MAX_NAV_AGE_MS
      || now - parsed.startedAt > CROSS_BUILD_BUDGET_WINDOW_MS
    ) {
      return null
    }
    const clampDuration = (delta: number) => Math.max(0, Math.min(CROSS_BUILD_BUDGET_WINDOW_MS, Math.round(delta)))
    const totalMs = clampDuration(now - parsed.startedAt)
    const switchMs = clampDuration(now - parsed.navAt)
    const readyMs = typeof parsed.readyAt === "number" && Number.isFinite(parsed.readyAt)
      ? clampDuration(parsed.readyAt - parsed.startedAt)
      : undefined
    return {
      handoff: {
        startedAt: parsed.startedAt,
        ...(parsed.readyAt !== undefined ? { readyAt: parsed.readyAt } : {}),
        navAt: parsed.navAt,
        trigger: parsed.trigger,
        layer: parsed.layer,
        ...(typeof parsed.fromBuild === "string" ? { fromBuild: parsed.fromBuild } : {}),
        ...(typeof parsed.toBuild === "string" ? { toBuild: parsed.toBuild } : {}),
        attempt: parsed.attempt,
        ...(parsed.usedSwUnregister === true ? { usedSwUnregister: true } : {}),
      },
      totalMs,
      switchMs,
      ...(readyMs !== undefined ? { readyMs } : {}),
    }
  } catch {
    return null
  }
}

export async function navigateLegacyBusinessWindow(
  client: { url: string; navigate(url: string): Promise<unknown> },
  origin: string,
  schemaVersion: number,
  buildId: string,
  explicitRetry = false,
): Promise<boolean> {
  try {
    const url = new URL(client.url)
    if (url.origin !== origin || !isBusinessDocumentPath(url.pathname)) return false
    if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const next = businessUpdateUrl(url.href, schemaVersion, buildId)
    return next ? Boolean(await Promise.resolve(client.navigate(next))) : false
  } catch {
    return false
  }
}

type WorkerPostMessageTarget = { postMessage(message: unknown, transfer: Transferable[]): void }

export function probeBusinessIdentity(target: WorkerPostMessageTarget, type: string, timeout = 1500): Promise<BusinessDocumentIdentity | null> {
  return new Promise(resolve => {
    const channel = new MessageChannel()
    const finish = (identity: BusinessDocumentIdentity | null) => {
      clearTimeout(timer)
      channel.port1.close()
      channel.port2.close()
      resolve(identity)
    }
    const timer = setTimeout(() => finish(null), timeout)
    channel.port1.onmessage = event => {
      const data = event.data
      finish(Number.isSafeInteger(data?.schemaVersion) && data.schemaVersion > 0 ? {
        schemaVersion: data.schemaVersion,
        ...(isValidWebBuildId(data.buildId) ? { buildId: data.buildId } : {}),
      } : null)
    }
    try { target.postMessage({ type }, [channel.port2]) } catch { finish(null) }
  })
}

export async function fetchLiveVersion(
  origin: string,
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<LiveWebVersion | null> {
  if (typeof fetch !== "function") {
    lastVersionProbeFailure = { reason: "no_fetch" }
    return null
  }
  if (signal?.aborted) {
    lastVersionProbeFailure = { reason: "aborted" }
    return null
  }
  let targetUrl: string
  try { targetUrl = new URL("/version.json", origin).href } catch {
    lastVersionProbeFailure = { reason: "invalid_url" }
    return null
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let aborted = false
  let onAbort = () => controller?.abort()
  const cancelPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      aborted = true
      controller?.abort()
      reject(new Error("Version check aborted"))
    }
    timer = setTimeout(() => {
      timedOut = true
      controller?.abort()
      reject(new Error("Version check timed out"))
    }, timeoutMs)
  })
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const response = await Promise.race([
      fetch(targetUrl, {
        cache: "no-store",
        redirect: "error",
        mode: "same-origin",
        credentials: "omit",
        ...(controller ? { signal: controller.signal } : {}),
      }),
      cancelPromise,
    ])
    if (response.redirected) {
      lastVersionProbeFailure = { reason: "redirected", httpStatus: response.status }
      return null
    }
    if (!response.ok || response.status !== 200) {
      lastVersionProbeFailure = { reason: "http_error", httpStatus: response.status }
      return null
    }
    const mediaType = (response.headers?.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase()
    if (mediaType !== "application/json") {
      lastVersionProbeFailure = { reason: "non_json", httpStatus: response.status }
      return null
    }
    const data: unknown = await Promise.race([response.json(), cancelPromise])
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      lastVersionProbeFailure = { reason: "invalid_payload", httpStatus: response.status }
      return null
    }
    const { schemaVersion, buildId, latestDaemonVersion } = data as { schemaVersion?: unknown; buildId?: unknown; latestDaemonVersion?: unknown }
    if (!Number.isSafeInteger(schemaVersion) || Number(schemaVersion) <= 0 || !isValidWebBuildId(buildId)) {
      lastVersionProbeFailure = { reason: "invalid_payload", httpStatus: response.status }
      return null
    }
    lastVersionProbeFailure = null
    return { schemaVersion: Number(schemaVersion), buildId, ...(isValidReleaseVersion(latestDaemonVersion) ? { latestDaemonVersion } : {}) }
  } catch {
    lastVersionProbeFailure = { reason: timedOut ? "timeout" : aborted ? "aborted" : "network" }
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

export type SwUnregisterOutcome = "none" | "unregistered" | "failed"

export const withDeadline = <T>(promise: Promise<T>, timeoutMs: number) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Operation timed out")), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })

export async function unregisterServiceWorker(timeoutMs: number): Promise<SwUnregisterOutcome> {
  let hasController = false
  let foundRegistration = false
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return "none"
    const sw = navigator.serviceWorker
    if (!sw || typeof sw.getRegistration !== "function") return "none"
    hasController = Boolean(sw.controller)
    const registration = await withDeadline(Promise.resolve(sw.getRegistration()), timeoutMs)
    if (!registration) return "none"
    foundRegistration = true
    if (typeof registration.unregister !== "function") return hasController ? "failed" : "none"
    return Boolean(await withDeadline(Promise.resolve(registration.unregister()), timeoutMs)) ? "unregistered" : "failed"
  } catch {
    return foundRegistration || hasController ? "failed" : "none"
  }
}

export function reregisterServiceWorker(): void {
  try {
    const sw = typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : undefined
    if (sw && typeof sw.register === "function") {
      void Promise.resolve(sw.register("/sw.js", { scope: "/", updateViaCache: "none" })).catch(() => undefined)
    }
  } catch {}
}

function hasBootRetryReloadTarget(targetKey: string): boolean {
  if (bootRetryReloadTargets.has(targetKey)) return true
  try {
    return sessionStorage.getItem(BOOT_RETRY_WEB_RELOAD_STORAGE_KEY) === targetKey
  } catch {
    return false
  }
}

function recordBootRetryReloadTarget(targetKey: string): void {
  bootRetryReloadTargets.add(targetKey)
  try {
    sessionStorage.setItem(BOOT_RETRY_WEB_RELOAD_STORAGE_KEY, targetKey)
  } catch {}
}

async function readWaitingServiceWorker(timeoutMs: number): Promise<ServiceWorker | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null
    const sw = navigator.serviceWorker
    if (!sw || typeof sw.getRegistration !== "function") return null
    const registration = await Promise.race([
      Promise.resolve(sw.getRegistration()),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
      }),
    ])
    return registration?.waiting ?? null
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function runBootRetryNewerDocumentReload(
  timeoutMs: number,
  deps: {
    schemaVersion: number
    buildId: string
    canProceed: () => boolean
    evaluateBudget: (marker: string) => UpdateBudgetDecision
    reload: () => Promise<boolean>
  },
): Promise<boolean> {
  const isOnline = typeof navigator === "undefined" || navigator.onLine !== false
  if (!isCurrentBusinessDocument() || !isOnline || !deps.canProceed()) return false
  let origin: string
  try {
    origin = new URL(window.location.href).origin
  } catch {
    return false
  }
  const boundedTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(2_000, Math.floor(timeoutMs))
      : 2_000
  const controller = typeof AbortController === "function" ? new AbortController() : null
  const timer = setTimeout(() => controller?.abort(), boundedTimeoutMs)
  let waitingSw: ServiceWorker | null = null
  let live: LiveWebVersion | null = null
  try {
    const [foundWaiting, fetchedLive] = await Promise.all([
      readWaitingServiceWorker(boundedTimeoutMs),
      fetchLiveVersion(origin, boundedTimeoutMs, controller?.signal).catch(() => null),
    ])
    waitingSw = foundWaiting
    live = fetchedLive
  } finally {
    clearTimeout(timer)
  }
  const stillOnline = typeof navigator === "undefined" || navigator.onLine !== false
  if (!isCurrentBusinessDocument() || !stillOnline || !deps.canProceed()) return false
  const hasNewerBuild =
    live !== null
    && (live.schemaVersion > deps.schemaVersion
      || (live.schemaVersion === deps.schemaVersion && live.buildId !== deps.buildId))
  if (!hasNewerBuild && !waitingSw) return false
  const targetKey =
    hasNewerBuild && live
      ? `${live.schemaVersion}:${live.buildId}`
      : `waiting_sw:${deps.buildId}`
  const marker =
    hasNewerBuild && live
      ? businessUpdateMarker(live.schemaVersion, live.buildId)
      : targetKey
  if (hasBootRetryReloadTarget(targetKey)) return false
  if (!deps.evaluateBudget(marker).allowed) return false
  recordBootRetryReloadTarget(targetKey)
  if (waitingSw) {
    try {
      waitingSw.postMessage({ type: "SKIP_WAITING" })
    } catch {}
  }
  return deps.reload()
}
