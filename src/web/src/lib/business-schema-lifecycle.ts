import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"

const trackUpgradeRecovery = (target: string, outcome: "ok" | "error" | "timeout", errorCode?: string, durationMs?: number) => {
  void import("@/lib/analytics-foundation").then(({ trackAnalyticsEvent }) => trackAnalyticsEvent({
    kind: "lifecycle", name: "upgrade.recovery", surface: "web_update", target, outcome, errorCode, ...(durationMs !== undefined ? { durationMs } : {}),
  })).catch(() => {})
}
import {
  BUSINESS_UPDATE_MARKER, businessUpdateMarker, businessUpdateUrl, fetchLiveVersion, getLastVersionProbeFailure,
  isChunkLoadError, isChunkResourceErrorEvent, isCurrentBusinessDocument, isValidReleaseVersion, isValidWebBuildId,
  parseBusinessUpdateMarker, pickHigherReleaseVersion, resetLastVersionProbeFailureForTests, type LiveWebVersion,
  type VersionProbeFailure,
} from "./service-worker/business-upgrade"
import {
  isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe,
  subscribeAutoReloadBlockerChanges,
} from "./service-worker/auto-reload-guard"
import { recordClientErrorBreadcrumb, reportClientError } from "@alook/shared/client-errors/collector"
import { WEB_BUILD_ID } from "./web-build"

const UPDATING_POLL_INTERVAL_MS = 5_000, FAILED_POLL_INTERVAL_MS = 15_000, WORKER_READY_DEADLINE_MS = 300_000, VERSION_FETCH_TIMEOUT_MS = 5_000, VERSION_DISCOVERY_COOLDOWN_MS = 15_000
const OWNER_RETIRE_TIMEOUT_MS = 30_000, EXPLICIT_RELOAD_RETIRE_CAP_MS = 2_000, SW_UNREGISTER_TIMEOUT_MS = 4_000, NAVIGATION_WATCHDOG_MS = 15_000
const UNFOCUSED_AUTO_UPDATE_DELAY_MS = 60_000, RESUME_AUTO_UPDATE_WINDOW_MS = 5_000, MAX_AUTO_ATTEMPTS = 3
const AUTO_ATTEMPT_BACKOFF_MS = [30_000, 120_000] as const
const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel", "compositionstart", "input", "beforeinput", "paste", "dragenter", "drop", "touchstart"] as const
const ATTEMPT_KEY = "alook:business-schema-update-attempt", UPDATE_BROADCAST_CHANNEL = "alook:web-update"
const TAB_ID = `tab-${Math.random().toString(36).slice(2)}`

export { isChunkLoadError, isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe }

type UpdateState = { phase: "current" | "updating" | "failed"; expectedVersion: number; availableBuildId?: string; latestDaemonVersion?: string; edgeReady?: true; ready?: true }
type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
type SwUnregisterOutcome = "none" | "unregistered" | "failed"
type BroadcastPayload = ({ type: "build"; buildId: string } | { type: "schema"; expectedVersion: number } | { type: "daemon"; version: string }) & { sender?: string }
type AttemptRecord = { marker: string; attempts: number; at: number }
type AutoUpdateMode = "hidden" | "unfocused" | "foreground" | "suspended" | "resume"

export const businessSchemaLifecycle = createStore<UpdateState>({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })

export function resolveLatestDaemonVersion(liveVersion: string | undefined, bundledVersion: string | undefined = process.env.NEXT_PUBLIC_LATEST_DAEMON_VERSION): string | undefined {
  return pickHigherReleaseVersion(liveVersion, bundledVersion)
}

const owners = new Set<Owner>()
const lifecycleSignals = { interaction: new Set<() => void>(), nativeResumed: new Set<() => void>() }
let attempt = 0, pollToken = 0, retiring = false, retiringSchema = false, loopActive = false, applying = false, explicitRetryActive = false, autoUpdateInFlight = false, manualReloadInFlight = false, schemaSwUnregistered = false
let lastAutoRecovery: AttemptRecord | null = null, resumedAt: number | null = null, interactedSinceResume = false
let lifecycleSeq = 0, hiddenSeq = 0, interactionSeq = 0, lastVersionCheckedAt = Number.NEGATIVE_INFINITY
let discoverInFlight: Promise<LiveWebVersion | null> | null = null, discoverInFlightForced = false, discoverController: AbortController | null = null, discoverGeneration = 0
let inFlightManualReload: Promise<boolean> | null = null
let pollTimer: ReturnType<typeof setTimeout> | undefined, deadlineTimer: ReturnType<typeof setTimeout> | undefined
let deadlineStartedAt: number | null = null, remainingBudgetMs = WORKER_READY_DEADLINE_MS, inFlightController: AbortController | null = null
let recoveryStartedAt: number | null = null
let pendingSchemaBuildId: string | undefined
let lastProbeDiagnostic: VersionProbeFailure | null = null
let cancelSchemaWatchdog = () => {}, removeLoopListeners = () => {}, lastPhase: UpdateState["phase"] = "current"

export class BusinessSchemaMismatch extends Error {
  constructor(public expectedVersion = BUSINESS_SCHEMA_VERSION as number, message = "This page needs an update") {
    super(message); this.name = "BusinessSchemaMismatch"
  }
}

const currentWindow = () => (typeof window !== "undefined" ? window : undefined)
const currentDocument = () => (typeof document !== "undefined" ? document : undefined)
const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
const hasDocumentFocus = () => typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus()
const currentOrigin = () => new URL(window.location.href).origin
const isResumeWindowOpen = () => resumedAt !== null && !interactedSinceResume && Date.now() - resumedAt <= RESUME_AUTO_UPDATE_WINDOW_MS
const canAutoUpdateForMode = (mode: AutoUpdateMode) => isCurrentBusinessDocument()
  && (mode === "foreground" || mode === "suspended"
    || (mode === "resume" ? isResumeWindowOpen() : mode === "unfocused" ? (!isVisible() || !hasDocumentFocus()) : !isVisible()))
  && isDocumentCleanForAutoUpdate()
const emitSignal = (set: Set<() => void>) => { for (const fn of [...set]) { try { fn() } catch {} } }
const subscribeSignal = (set: Set<() => void>, fn: () => void) => { set.add(fn); return () => { set.delete(fn) } }
const noteHiddenOrSuspended = () => { hiddenSeq = ++lifecycleSeq }
const markDocumentResumed = () => {
  if (isVisible() && interactionSeq > hiddenSeq) return
  resumedAt = Date.now(); interactedSinceResume = false
}
const markUserInteracted = () => {
  interactionSeq = ++lifecycleSeq
  if (interactedSinceResume) return
  interactedSinceResume = true; emitSignal(lifecycleSignals.interaction)
}
export function noteNativeLifecycleState(state: "suspended" | "resumed"): void {
  if (state === "suspended") { noteHiddenOrSuspended(); return }
  markDocumentResumed(); emitSignal(lifecycleSignals.nativeResumed)
}

const withDeadline = <T>(promise: Promise<T>, timeoutMs: number) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Operation timed out")), timeoutMs)
  promise.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
})
const addListener = (target: EventTarget | undefined, type: string, listener: EventListener, options?: AddEventListenerOptions) => {
  if (!target || typeof target.addEventListener !== "function") return () => {}
  target.addEventListener(type, listener, options)
  return () => { if (typeof target.removeEventListener === "function") target.removeEventListener(type, listener, options) }
}
const broadcastUpdate = (payload: BroadcastPayload) => {
  if (typeof BroadcastChannel !== "function") return
  try { const ch = new BroadcastChannel(UPDATE_BROADCAST_CHANNEL); ch.postMessage({ ...payload, sender: TAB_ID }); ch.close() } catch {}
}
const noteLatestDaemonVersion = (version: string | undefined, broadcast: boolean) => {
  if (!version || !isCurrentBusinessDocument()) return
  const current = businessSchemaLifecycle.get().latestDaemonVersion
  const next = pickHigherReleaseVersion(version, current)
  if (!next || next === current) return
  businessSchemaLifecycle.setState(state => ({ ...state, latestDaemonVersion: next }))
  if (broadcast) broadcastUpdate({ type: "daemon", version: next })
}

async function readLiveVersion(signal?: AbortSignal): Promise<LiveWebVersion | null> {
  const live = await fetchLiveVersion(currentOrigin(), VERSION_FETCH_TIMEOUT_MS, signal)
  if (live) {
    lastProbeDiagnostic = null
    if (live.latestDaemonVersion) noteLatestDaemonVersion(live.latestDaemonVersion, true)
  } else {
    lastProbeDiagnostic = getLastVersionProbeFailure()
  }
  return live
}

function parseAttemptRecord(raw: string | null): AttemptRecord | null {
  if (!raw) return null
  try {
    const p = JSON.parse(raw) as Partial<AttemptRecord> | null
    if (p && typeof p === "object" && typeof p.marker === "string" && p.marker.length > 0
      && typeof p.attempts === "number" && Number.isSafeInteger(p.attempts) && p.attempts > 0
      && typeof p.at === "number" && Number.isFinite(p.at)) return { marker: p.marker, attempts: p.attempts, at: p.at }
  } catch {}
  return { marker: raw, attempts: MAX_AUTO_ATTEMPTS, at: Date.now() }
}

function readAttemptRecord(): AttemptRecord | null {
  let urlMarker: { marker: string; attempt: number } | null = null
  try { urlMarker = parseBusinessUpdateMarker(new URL(window.location.href).searchParams.get(BUSINESS_UPDATE_MARKER)) } catch {}
  try { return parseAttemptRecord(sessionStorage.getItem(ATTEMPT_KEY)) ?? (urlMarker ? { marker: urlMarker.marker, attempts: urlMarker.attempt, at: Date.now() } : null) }
  catch { return urlMarker ? { marker: urlMarker.marker, attempts: MAX_AUTO_ATTEMPTS, at: Date.now() } : null }
}

const nextAttemptNumber = (marker: string): number => {
  const stored = readAttemptRecord()
  const storedAttempts = stored?.marker === marker ? stored.attempts : 0
  const localAttempts = lastAutoRecovery?.marker === marker ? lastAutoRecovery.attempts : 0
  return Math.max(storedAttempts, localAttempts) + 1
}

const isAttemptBackedOff = (record: AttemptRecord | null, marker: string, now = Date.now()) =>
  Boolean(record && record.marker === marker && (record.attempts >= MAX_AUTO_ATTEMPTS
    || now - record.at < AUTO_ATTEMPT_BACKOFF_MS[Math.max(0, Math.min(record.attempts - 1, AUTO_ATTEMPT_BACKOFF_MS.length - 1))]!))
const shouldSkipAutoAttempt = (marker: string, now = Date.now()) =>
  isAttemptBackedOff(readAttemptRecord(), marker, now) || isAttemptBackedOff(lastAutoRecovery, marker, now)
const recordFailedAutoRecovery = (marker: string) => {
  lastAutoRecovery = { marker, attempts: lastAutoRecovery?.marker === marker ? lastAutoRecovery.attempts + 1 : 1, at: Date.now() }
}

function writeAttemptMarker(marker: string): { previousRaw: string | null; writtenRaw: string } {
  let previousRaw: string | null = null, writtenRaw = JSON.stringify({ marker, attempts: 1, at: Date.now() })
  try {
    previousRaw = sessionStorage.getItem(ATTEMPT_KEY)
    const prev = parseAttemptRecord(previousRaw)
    writtenRaw = JSON.stringify({ marker, attempts: prev?.marker === marker ? prev.attempts + 1 : 1, at: Date.now() })
    sessionStorage.setItem(ATTEMPT_KEY, writtenRaw)
  } catch {}
  return { previousRaw, writtenRaw }
}

function restoreAttemptMarker(saved: { previousRaw: string | null; writtenRaw: string }): void {
  try {
    if (sessionStorage.getItem(ATTEMPT_KEY) !== saved.writtenRaw) return
    if (saved.previousRaw === null) sessionStorage.removeItem(ATTEMPT_KEY)
    else sessionStorage.setItem(ATTEMPT_KEY, saved.previousRaw)
  } catch {}
}

async function unregisterServiceWorker(timeoutMs = SW_UNREGISTER_TIMEOUT_MS): Promise<SwUnregisterOutcome> {
  let hasController = false, foundRegistration = false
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

function reregisterServiceWorker(): void {
  try {
    const sw = typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : undefined
    if (sw && typeof sw.register === "function") void Promise.resolve(sw.register("/sw.js", { scope: "/", updateViaCache: "none" })).catch(() => undefined)
  } catch {}
}

const restoreSchemaServiceWorker = () => { if (!schemaSwUnregistered) return; schemaSwUnregistered = false; reregisterServiceWorker() }
const clearPoll = () => { if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined } }
const clearDeadline = () => { if (deadlineTimer !== undefined) { clearTimeout(deadlineTimer); deadlineTimer = undefined } }
const abortFetch = () => { pollToken += 1; inFlightController?.abort(); inFlightController = null }
const clearSchemaWatchdog = () => { cancelSchemaWatchdog(); cancelSchemaWatchdog = () => {} }
const stopLoop = () => { loopActive = false; deadlineStartedAt = null; schemaSwUnregistered = false; clearPoll(); clearDeadline(); abortFetch(); removeLoopListeners(); removeLoopListeners = () => {} }
const pauseLoop = () => {
  clearPoll(); abortFetch()
  if (deadlineStartedAt !== null) { remainingBudgetMs = Math.max(0, remainingBudgetMs - Math.max(0, Date.now() - deadlineStartedAt)); deadlineStartedAt = null }
  clearDeadline()
}

function createNavigationWatchdog(onStall: () => void, onPageHide?: (event: Event) => void): () => void {
  let active = true
  const cancel = () => { if (!active) return; active = false; clearTimeout(timer); removePageHide() }
  const removePageHide = addListener(typeof window !== "undefined" ? window : undefined, "pagehide", event => { cancel(); onPageHide?.(event) }, { once: true })
  const timer = setTimeout(() => { cancel(); try { window.stop?.() } catch {}; onStall() }, NAVIGATION_WATCHDOG_MS)
  return cancel
}

function reportLifecycleFailure(
  code: string,
  extra?: {
    expectedSchemaVersion?: number
    availableBuildId?: string
    recoveryAttempt?: number
    elapsedMs?: number
    error?: unknown
  },
): void {
  recordClientErrorBreadcrumb(`sw:${code}`)
  const current = businessSchemaLifecycle.get()
  const expectedSchemaVersion = extra?.expectedSchemaVersion ?? current.expectedVersion
  const availableBuildId = extra?.availableBuildId ?? current.availableBuildId ?? pendingSchemaBuildId
  const probe = lastProbeDiagnostic ?? getLastVersionProbeFailure()
  const hasError = extra?.error !== undefined && extra?.error !== null
  reportClientError(hasError ? extra.error : `Business schema update ${code}`, {
    kind: "sw_update_failed",
    boundary: "business_schema_lifecycle",
    code,
    noStack: !hasError,
    state: {
      recoveryAttempt: extra?.recoveryAttempt ?? attempt,
      expectedSchemaVersion,
      ...(availableBuildId ? { availableBuildId } : {}),
      ...(extra?.elapsedMs !== undefined ? { elapsedMs: extra.elapsedMs } : {}),
      ...(probe?.reason ? { probeReason: probe.reason } : {}),
      ...(probe?.httpStatus !== undefined ? { httpStatus: probe.httpStatus } : {}),
    },
    force: true,
  })
}

function setFailedState(expectedVersion?: number, errorCode = "probe", availableBuildId?: string, error?: unknown): void {
  clearDeadline(); deadlineStartedAt = null; clearSchemaWatchdog(); applying = false; explicitRetryActive = false; retiring = false; retiringSchema = false
  const elapsed = recoveryStartedAt !== null ? Math.max(0, Date.now() - recoveryStartedAt) : undefined
  recoveryStartedAt = null
  const prev = businessSchemaLifecycle.get()
  const resolvedExpected = Math.max(expectedVersion ?? prev.expectedVersion, prev.expectedVersion)
  const resolvedBuildId = availableBuildId ?? prev.availableBuildId ?? pendingSchemaBuildId
  trackUpgradeRecovery("schema_update", errorCode === "navigation_stall" || errorCode === "deadline" ? "timeout" : "error", errorCode, elapsed)
  reportLifecycleFailure(errorCode, {
    expectedSchemaVersion: resolvedExpected,
    availableBuildId: resolvedBuildId,
    recoveryAttempt: attempt,
    elapsedMs: elapsed,
    error,
  })
  businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => ({
    ...rest, phase: "failed", expectedVersion: resolvedExpected,
  }))
  if (isCurrentBusinessDocument()) { ensureLoop(); scheduleNextPoll() }
}

function armDeadline(reset = false): void {
  clearDeadline()
  if (reset) remainingBudgetMs = WORKER_READY_DEADLINE_MS
  if (!loopActive || applying || !isVisible() || businessSchemaLifecycle.get().phase !== "updating") return
  deadlineStartedAt = Date.now()
  deadlineTimer = setTimeout(() => {
    deadlineTimer = undefined; deadlineStartedAt = null
    if (!loopActive || applying || businessSchemaLifecycle.get().phase !== "updating") return
    abortFetch(); setFailedState(undefined, "deadline")
  }, remainingBudgetMs)
}

function scheduleNextPoll(): void {
  clearPoll()
  if (!loopActive || applying || !isVisible()) return
  const phase = businessSchemaLifecycle.get().phase
  if (phase !== "updating" && phase !== "failed") { stopLoop(); return }
  pollTimer = setTimeout(() => { pollTimer = undefined; void pollOnce() }, phase === "failed" ? FAILED_POLL_INTERVAL_MS : UPDATING_POLL_INTERVAL_MS)
}

function ensureLoop(): void {
  if (loopActive) return
  loopActive = true
  const onResume = () => {
    if (!loopActive || !isVisible()) return
    if (businessSchemaLifecycle.get().phase === "updating" && deadlineStartedAt === null) armDeadline(false)
    void pollOnce()
  }
  const unsubs = [
    addListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", () => { if (loopActive) { if (!isVisible()) pauseLoop(); else onResume() } }),
    addListener(typeof window !== "undefined" ? window : undefined, "focus", onResume),
    addListener(typeof window !== "undefined" ? window : undefined, "online", onResume),
    addListener(typeof window !== "undefined" ? window : undefined, "pageshow", onResume),
    addListener(typeof window !== "undefined" ? window : undefined, "pagehide", () => { if (loopActive) pauseLoop() }),
  ]
  removeLoopListeners = () => { for (const unsub of unsubs) unsub() }
}

function retireOwner(owner: Owner, currentAttempt: number, invalidatePersisted: boolean): Promise<void> {
  if (!isCurrentBusinessDocument()) return Promise.resolve()
  const purpose = invalidatePersisted ? "schema" : "build"
  if (owner.retired === "schema" || owner.retired === purpose) return Promise.resolve()
  if (owner.pending) return owner.pending
  if (owner.failure?.attempt === currentAttempt && owner.failure.purpose === purpose) return Promise.reject(owner.failure.error)
  let retirement: Promise<void>
  try { retirement = owner.retire(invalidatePersisted) } catch (error) { retirement = Promise.reject(error) }
  owner.pending = Promise.resolve(retirement).then(() => {
    owner.retired = purpose
    if (!owner.registered && owner.retired === "schema") owners.delete(owner)
  }, error => { owner.failure = { attempt: currentAttempt, purpose, error }; throw error }).finally(() => { owner.pending = undefined })
  return owner.pending
}

async function retireOwners(currentAttempt: number, invalidatePersisted: boolean): Promise<void> {
  retiring = true
  if (invalidatePersisted) retiringSchema = true
  try {
    while (isCurrentBusinessDocument() && [...owners].some(owner => !owner.retired || (retiringSchema && owner.retired !== "schema"))) {
      await Promise.all([...owners].map(owner => retireOwner(owner, currentAttempt, retiringSchema)))
    }
  } finally {
    if (!retiringSchema) retiring = false
  }
}

export function registerBusinessSchemaOwner(retire: (invalidatePersisted: boolean) => Promise<void>) {
  const owner: Owner = { retire, registered: true, retired: false }
  owners.add(owner)
  if (isCurrentBusinessDocument() && retiring) void retireOwner(owner, attempt, retiringSchema).catch(() => undefined)
  return () => {
    owner.registered = false
    if (owner.retired === "schema" || (!retiring && businessSchemaLifecycle.get().phase === "current")) owners.delete(owner)
  }
}

function resumePollingForEscalation(): void {
  applying = false
  businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => rest)
  ensureLoop(); armDeadline(true); void pollOnce()
}

async function applyLiveUpdate(live: LiveWebVersion, explicitRetry: boolean, escapeHungRetire = false): Promise<void> {
  if (!isCurrentBusinessDocument()) return
  const currentAttempt = ++attempt
  applying = true; clearPoll(); clearDeadline(); deadlineStartedAt = null; abortFetch(); clearSchemaWatchdog()
  const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
  if (!explicitRetry && shouldSkipAutoAttempt(marker)) { setFailedState(live.schemaVersion, "probe", live.buildId); return }
  const startHref = window.location.href
  const nextHref = businessUpdateUrl(startHref, live.schemaVersion, live.buildId, nextAttemptNumber(marker))
  if (!nextHref || typeof window.location.replace !== "function") { setFailedState(live.schemaVersion, "probe", live.buildId); return }
  pendingSchemaBuildId = live.buildId
  businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true }))
  const abortIfSuperseded = () => {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) return false
    if (!applying || !isCurrentBusinessDocument()) restoreSchemaServiceWorker()
    return true
  }
  let swUnregisterFailed = false
  try {
    const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
    if (swStatus === "unregistered") schemaSwUnregistered = true
    else if (swStatus === "failed") swUnregisterFailed = true
    if (abortIfSuperseded()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { restoreSchemaServiceWorker(); resumePollingForEscalation(); return }
    if (escapeHungRetire) await withDeadline(retireOwners(currentAttempt, true), EXPLICIT_RELOAD_RETIRE_CAP_MS).catch(() => undefined)
    else await withDeadline(retireOwners(currentAttempt, true), OWNER_RETIRE_TIMEOUT_MS)
    if (abortIfSuperseded()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { restoreSchemaServiceWorker(); resumePollingForEscalation(); return }
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true, ready: true }))
    writeAttemptMarker(marker)
    window.location.replace(nextHref)
    cancelSchemaWatchdog = createNavigationWatchdog(
      () => { if (currentAttempt === attempt && isCurrentBusinessDocument()) { restoreSchemaServiceWorker(); recordFailedAutoRecovery(marker); setFailedState(live.schemaVersion, "navigation_stall", live.buildId) } },
      event => {
        if ((event as PageTransitionEvent).persisted) {
          applying = false; businessSchemaLifecycle.setState(({ ready: _r, ...rest }) => rest); restoreSchemaServiceWorker(); pauseLoop(); return
        }
        stopLoop()
      },
    )
  } catch (err) {
    if (currentAttempt === attempt || !applying || !isCurrentBusinessDocument()) restoreSchemaServiceWorker()
    if (currentAttempt === attempt && isCurrentBusinessDocument()) { recordFailedAutoRecovery(marker); setFailedState(live.schemaVersion, swUnregisterFailed ? "sw_unregister" : "probe", live.buildId, err) }
  }
}

async function pollOnce(): Promise<void> {
  if (!loopActive || applying || !isVisible()) return
  if (!isCurrentBusinessDocument()) { stopLoop(); businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })); return }
  const initialPhase = businessSchemaLifecycle.get().phase
  if (initialPhase !== "updating" && initialPhase !== "failed") { stopLoop(); return }
  clearPoll(); abortFetch()
  const token = ++pollToken
  const controller = typeof AbortController === "function" ? new AbortController() : null
  inFlightController = controller
  const live = await readLiveVersion(controller?.signal)
  if (inFlightController === controller) inFlightController = null
  if (token !== pollToken || !loopActive || applying || !isVisible()) return
  if (!isCurrentBusinessDocument()) { stopLoop(); businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })); return }
  const state = businessSchemaLifecycle.get()
  if (state.phase !== "updating" && state.phase !== "failed") { stopLoop(); return }
  if (live !== null && live.schemaVersion < state.expectedVersion) {
    lastProbeDiagnostic = { reason: "stale_version" }
    if (state.phase === "updating") {
      if (state.edgeReady) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
      if (deadlineStartedAt === null) armDeadline(false)
    }
    scheduleNextPoll(); return
  }
  if (live !== null && live.schemaVersion >= state.expectedVersion) {
    const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
    if (state.phase === "failed" && shouldSkipAutoAttempt(marker)) { scheduleNextPoll(); return }
    await applyLiveUpdate(live, state.phase === "updating" ? explicitRetryActive : false)
    return
  }
  if (state.phase === "updating" && deadlineStartedAt === null) armDeadline(false)
  scheduleNextPoll()
}

function startSchemaUpdate(expectedVersion: number, explicitRetry: boolean): void {
  if (!isCurrentBusinessDocument()) return
  attempt += 1
  recoveryStartedAt ??= Date.now()
  recordClientErrorBreadcrumb("sw:schema_update_start")
  clearSchemaWatchdog(); applying = false; explicitRetryActive = explicitRetry; retiring = false; retiringSchema = false
  remainingBudgetMs = WORKER_READY_DEADLINE_MS; deadlineStartedAt = null
  clearDeadline(); clearPoll(); abortFetch()
  businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => ({
    ...rest, phase: "updating", expectedVersion: Math.max(expectedVersion, rest.expectedVersion),
  }))
  ensureLoop(); armDeadline(true); void pollOnce()
}

businessSchemaLifecycle.subscribe(() => {
  const phase = businessSchemaLifecycle.get().phase
  const previous = lastPhase
  lastPhase = phase
  if (phase === "current" && previous !== "current") {
    attempt += 1; retiring = false; retiringSchema = false; applying = false; explicitRetryActive = false; autoUpdateInFlight = false; manualReloadInFlight = false; schemaSwUnregistered = false; lastAutoRecovery = null; recoveryStartedAt = null; pendingSchemaBuildId = undefined
    for (const owner of owners) if (!owner.registered) owners.delete(owner)
    clearSchemaWatchdog(); stopLoop()
  }
})

export function resetBusinessSchemaLifecycleForTests(): void {
  resumedAt = null; interactedSinceResume = false; hiddenSeq = 0; interactionSeq = 0; lastVersionCheckedAt = Number.NEGATIVE_INFINITY; lastAutoRecovery = null; recoveryStartedAt = null; pendingSchemaBuildId = undefined; lastProbeDiagnostic = null
  resetLastVersionProbeFailureForTests()
  autoUpdateInFlight = false; manualReloadInFlight = false
  discoverGeneration += 1; discoverController?.abort(); discoverController = null; discoverInFlight = null; discoverInFlightForced = false
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
}

export function rememberBusinessUpdateAttempt(): boolean {
  if (!isCurrentBusinessDocument()) return false
  const url = new URL(window.location.href)
  const parsedMarker = parseBusinessUpdateMarker(url.searchParams.get(BUSINESS_UPDATE_MARKER))
  if (!parsedMarker) return false
  const { marker, attempt: urlAttempt } = parsedMarker
  const versionPart = marker.split(":", 1)[0]
  const parsed = /^\d+$/.test(versionPart) ? Number.parseInt(versionPart, 10) : NaN
  const satisfied = marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    || marker === String(BUSINESS_SCHEMA_VERSION)
    || (Number.isSafeInteger(parsed) && parsed > 0 && parsed < BUSINESS_SCHEMA_VERSION)
  if (satisfied) {
    trackUpgradeRecovery("reload", "ok")
    try { sessionStorage.removeItem(ATTEMPT_KEY) } catch {}
    url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    try { window.history?.replaceState?.(window.history.state, "", `${url.pathname}${url.search}${url.hash}`) } catch {}
    return true
  }
  try {
    const existing = parseAttemptRecord(sessionStorage.getItem(ATTEMPT_KEY))
    if (!existing || existing.marker !== marker) {
      sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ marker, attempts: urlAttempt, at: Date.now() }))
    }
  } catch {}
  return true
}

export function requestBusinessSchemaUpdate(expectedVersion: number = BUSINESS_SCHEMA_VERSION, fromBroadcast = false): BusinessSchemaMismatch {
  const expected = Number.isSafeInteger(expectedVersion) && expectedVersion > 0 ? Math.max(BUSINESS_SCHEMA_VERSION, expectedVersion) : BUSINESS_SCHEMA_VERSION
  const error = new BusinessSchemaMismatch(expected)
  if (!isCurrentBusinessDocument()) return error
  const state = businessSchemaLifecycle.get()
  if (state.phase === "current") {
    const wasRetiring = retiring
    startSchemaUpdate(expected, false)
    if (wasRetiring) { retiring = true; retiringSchema = true; void retireOwners(attempt, true).catch(() => undefined) }
    if (!fromBroadcast && expected > BUSINESS_SCHEMA_VERSION) broadcastUpdate({ type: "schema", expectedVersion: expected })
  } else {
    if (expected > state.expectedVersion) {
      businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => ({ ...rest, expectedVersion: expected }))
      if (state.phase === "updating") { armDeadline(true); if (!applying) void pollOnce() }
      if (!fromBroadcast && expected > BUSINESS_SCHEMA_VERSION) broadcastUpdate({ type: "schema", expectedVersion: expected })
    }
    if (retiring) { retiringSchema = true; void retireOwners(attempt, true).catch(() => undefined) }
  }
  return error
}

export function retryBusinessSchemaUpdate(): void {
  const state = businessSchemaLifecycle.get()
  if (isCurrentBusinessDocument() && state.phase === "failed") {
    reportLifecycleFailure("retry_stuck_overlay", {
      expectedSchemaVersion: state.expectedVersion,
      availableBuildId: state.availableBuildId,
      recoveryAttempt: attempt,
      elapsedMs: recoveryStartedAt !== null ? Math.max(0, Date.now() - recoveryStartedAt) : undefined,
    })
    lastAutoRecovery = null
    startSchemaUpdate(state.expectedVersion, true)
  }
}

export function reloadBusinessSchemaUpdate(): void {
  if (manualReloadInFlight || !isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase === "current") return
  const initial = businessSchemaLifecycle.get()
  reportLifecycleFailure("reload_stuck_overlay", {
    expectedSchemaVersion: initial.expectedVersion,
    availableBuildId: initial.availableBuildId,
    recoveryAttempt: attempt,
    elapsedMs: recoveryStartedAt !== null ? Math.max(0, Date.now() - recoveryStartedAt) : undefined,
  })
  manualReloadInFlight = true
  void (async () => {
    try {
      const live = await readLiveVersion()
      if (!isCurrentBusinessDocument()) return
      const latest = businessSchemaLifecycle.get()
      if (latest.phase === "current") return
      if (live !== null && live.schemaVersion >= latest.expectedVersion) { await applyLiveUpdate(live, true, applying || Boolean(latest.edgeReady)); return }
      if (live !== null && live.schemaVersion < latest.expectedVersion) {
        attempt += 1; applying = false; restoreSchemaServiceWorker()
        if (latest.edgeReady) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
        if (latest.phase === "updating") { ensureLoop(); if (deadlineStartedAt === null) armDeadline(false); scheduleNextPoll() }
        return
      }
      if (latest.edgeReady && !applying) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
      if (latest.phase === "updating" && !applying) { ensureLoop(); if (deadlineStartedAt === null) armDeadline(false); scheduleNextPoll() }
    } finally { manualReloadInFlight = false }
  })()
}

export function noteAvailableDocumentBuild(buildId: string, fromBroadcast = false): void {
  if (!isCurrentBusinessDocument() || !isValidWebBuildId(buildId) || buildId === WEB_BUILD_ID) return
  if (businessSchemaLifecycle.get().availableBuildId !== buildId) {
    businessSchemaLifecycle.setState(state => ({ ...state, availableBuildId: buildId }))
    if (!fromBroadcast) broadcastUpdate({ type: "build", buildId })
  }
}

function maybeAutoUpdateDocument(mode: AutoUpdateMode): boolean {
  const state = businessSchemaLifecycle.get()
  if (autoUpdateInFlight || inFlightManualReload || state.phase !== "current" || !state.availableBuildId || state.availableBuildId === WEB_BUILD_ID || !canAutoUpdateForMode(mode)) return false
  const buildId = state.availableBuildId, marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, buildId)
  if (shouldSkipAutoAttempt(marker)) return false
  const startHref = window.location.href, nextHref = businessUpdateUrl(startHref, BUSINESS_SCHEMA_VERSION, buildId, nextAttemptNumber(marker))
  if (!nextHref || typeof window.location.replace !== "function") return false
  autoUpdateInFlight = true
  const currentAttempt = attempt
  void (async () => {
    let armed = false, cancelled = false, unregistered = false
    const onCancelCheck = () => { if (!canAutoUpdateForMode(mode)) cancelled = true }
    const unsubBlocker = subscribeAutoReloadBlockerChanges(onCancelCheck)
    const unsubMode = mode === "hidden" ? addListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", onCancelCheck)
      : mode === "unfocused" ? addListener(typeof window !== "undefined" ? window : undefined, "focus", onCancelCheck)
      : mode === "resume" ? subscribeSignal(lifecycleSignals.interaction, onCancelCheck)
      : mode === "suspended" ? subscribeSignal(lifecycleSignals.nativeResumed, () => { cancelled = true }) : () => {}
    try {
      const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      unregistered = swStatus === "unregistered"
      if (swStatus === "failed") {
        reportLifecycleFailure("sw_unregister", {
          expectedSchemaVersion: BUSINESS_SCHEMA_VERSION,
          availableBuildId: buildId,
          recoveryAttempt: nextAttemptNumber(marker),
        })
        if (mode !== "resume") return
      }
      if (cancelled || currentAttempt !== attempt || businessSchemaLifecycle.get().phase !== "current" || !canAutoUpdateForMode(mode) || window.location.href !== startHref) {
        if (unregistered) reregisterServiceWorker(); return
      }
      const saved = writeAttemptMarker(marker)
      try { window.location.replace(nextHref) } catch (err) {
        reportLifecycleFailure("probe", {
          expectedSchemaVersion: BUSINESS_SCHEMA_VERSION,
          availableBuildId: buildId,
          recoveryAttempt: nextAttemptNumber(marker),
          error: err,
        })
        restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker(); return
      }
      armed = true
      createNavigationWatchdog(
        () => {
          reportLifecycleFailure("navigation_stall", {
            expectedSchemaVersion: BUSINESS_SCHEMA_VERSION,
            availableBuildId: buildId,
            recoveryAttempt: nextAttemptNumber(marker),
          })
          restoreAttemptMarker(saved); autoUpdateInFlight = false; if (unregistered) reregisterServiceWorker()
        },
        () => { autoUpdateInFlight = false; if (window.location.href === startHref) void retireOwners(currentAttempt, false).catch(() => undefined) },
      )
    } finally { unsubBlocker(); unsubMode(); if (!armed) autoUpdateInFlight = false }
  })()
  return true
}

export const maybeAutoUpdateHiddenDocument = (): boolean => maybeAutoUpdateDocument("hidden")
export const maybeAutoUpdateSuspendedDocument = (): boolean => maybeAutoUpdateDocument("suspended")

export function attachDocumentUpdateSignals(onFocusCheck: () => void): { scheduleUnfocusedUpdate: () => void; clearUnfocusedTimer: () => void; dispose: () => void } {
  let disposed = false, blurredAt: number | null = isVisible() && !hasDocumentFocus() ? Date.now() : null, blurTimer: ReturnType<typeof setTimeout> | undefined
  let wasHidden = !isVisible()
  if (isVisible() && isCurrentBusinessDocument()) markDocumentResumed()
  const clearUnfocusedTimer = () => { if (blurTimer !== undefined) { clearTimeout(blurTimer); blurTimer = undefined } }
  const scheduleUnfocusedUpdate = () => {
    if (disposed || !isVisible() || hasDocumentFocus()) return
    blurredAt ??= Date.now()
    const available = businessSchemaLifecycle.get().availableBuildId
    if (!available || available === WEB_BUILD_ID) return
    const remaining = Math.max(0, UNFOCUSED_AUTO_UPDATE_DELAY_MS - (Date.now() - blurredAt))
    clearUnfocusedTimer()
    if (remaining === 0) { maybeAutoUpdateDocument("unfocused"); return }
    blurTimer = setTimeout(() => { blurTimer = undefined; if (!disposed && blurredAt !== null && !hasDocumentFocus()) maybeAutoUpdateDocument("unfocused") }, remaining)
  }
  const onFocus = () => { blurredAt = null; clearUnfocusedTimer(); onFocusCheck() }
  const onBlur = () => { if (!disposed && isVisible()) { blurredAt = Date.now(); scheduleUnfocusedUpdate() } }
  const onChunkError = (error: unknown) => { if (!disposed && isCurrentBusinessDocument() && isChunkLoadError(error)) void discoverDocumentUpdate({ reloadIfClean: true, force: true }) }
  let broadcast: BroadcastChannel | null = null
  if (typeof BroadcastChannel === "function") {
    try {
      broadcast = new BroadcastChannel(UPDATE_BROADCAST_CHANNEL)
      broadcast.onmessage = event => {
        if (disposed || !isCurrentBusinessDocument()) return
        const data = event.data as Partial<BroadcastPayload> | null | undefined
        if (data?.sender === TAB_ID) return
        if (data?.type === "schema" && typeof data.expectedVersion === "number" && data.expectedVersion > BUSINESS_SCHEMA_VERSION) {
          requestBusinessSchemaUpdate(data.expectedVersion, true)
        } else if (data?.type === "daemon" && isValidReleaseVersion(data.version)) {
          noteLatestDaemonVersion(data.version, false)
        } else if (data?.type === "build" && typeof data.buildId === "string" && isValidWebBuildId(data.buildId) && data.buildId !== WEB_BUILD_ID) {
          noteAvailableDocumentBuild(data.buildId, true)
          if (!isVisible()) maybeAutoUpdateDocument("hidden")
          else if (isResumeWindowOpen()) maybeAutoUpdateDocument("resume")
          else if (!hasDocumentFocus()) scheduleUnfocusedUpdate()
        }
      }
    } catch { broadcast = null }
  }
  const unsubs = [
    addListener(currentWindow(), "focus", onFocus),
    addListener(currentWindow(), "blur", onBlur),
    addListener(currentDocument(), "visibilitychange", () => {
      if (disposed) return
      if (!isVisible()) { wasHidden = true; noteHiddenOrSuspended(); return }
      if (wasHidden) { wasHidden = false; markDocumentResumed() }
    }),
    addListener(currentWindow(), "pagehide", () => { if (!disposed) noteHiddenOrSuspended() }),
    addListener(currentWindow(), "pageshow", () => { if (!disposed && isVisible()) markDocumentResumed() }),
    addListener(currentWindow(), "online", () => {
      if (!disposed && isVisible() && isCurrentBusinessDocument() && resumedAt !== null && !interactedSinceResume) resumedAt = Date.now()
    }),
    ...INTERACTION_EVENTS.map(type => addListener(currentWindow(), type, markUserInteracted, { capture: true, passive: true })),
    addListener(currentWindow(), "error", event => {
      if (disposed || !isCurrentBusinessDocument()) return
      const e = event as ErrorEvent
      if (isChunkResourceErrorEvent(event) || isChunkLoadError(e.error ?? e)) void discoverDocumentUpdate({ reloadIfClean: true, force: true })
    }, { capture: true }),
    addListener(currentWindow(), "unhandledrejection", event => { onChunkError((event as PromiseRejectionEvent).reason) }),
    subscribeAutoReloadBlockerChanges(() => {
      if (disposed || !isCurrentBusinessDocument()) return
      const available = businessSchemaLifecycle.get().availableBuildId
      if (!available || available === WEB_BUILD_ID) return
      if (!isVisible()) { maybeAutoUpdateDocument("hidden"); return }
      if (isResumeWindowOpen() && maybeAutoUpdateDocument("resume")) return
      if (!hasDocumentFocus() && blurredAt !== null) scheduleUnfocusedUpdate()
    }),
  ]
  return {
    scheduleUnfocusedUpdate,
    clearUnfocusedTimer: () => { blurredAt = null; clearUnfocusedTimer() },
    dispose: () => { disposed = true; clearUnfocusedTimer(); try { broadcast?.close() } catch {}; for (const unsub of unsubs) unsub() },
  }
}

export function discoverDocumentUpdate(options?: { reloadIfClean?: boolean; force?: boolean }): Promise<void> {
  if (!isCurrentBusinessDocument()) return Promise.resolve()
  const forced = Boolean(options?.force)
  let pending = discoverInFlight
  if (pending && forced && !discoverInFlightForced) {
    discoverGeneration += 1
    discoverController?.abort()
    discoverController = null
    discoverInFlight = null
    pending = null
  }
  if (!pending) {
    const now = Date.now()
    if (!forced && !options?.reloadIfClean && now >= lastVersionCheckedAt && now - lastVersionCheckedAt < VERSION_DISCOVERY_COOLDOWN_MS) {
      return Promise.resolve()
    }
    lastVersionCheckedAt = now
    const generation = ++discoverGeneration
    const controller = typeof AbortController === "function" ? new AbortController() : null
    discoverController = controller
    discoverInFlightForced = forced
    pending = (async () => {
      const live = await readLiveVersion(controller?.signal)
      if (generation !== discoverGeneration || !live || !isCurrentBusinessDocument()) return null
      if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) { requestBusinessSchemaUpdate(live.schemaVersion); return live }
      if (live.schemaVersion === BUSINESS_SCHEMA_VERSION) {
        if (live.buildId !== WEB_BUILD_ID) {
          noteAvailableDocumentBuild(live.buildId)
          if (!maybeAutoUpdateDocument("hidden")) maybeAutoUpdateDocument("resume")
        } else {
          try { if (parseAttemptRecord(sessionStorage.getItem(ATTEMPT_KEY))?.marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)) sessionStorage.removeItem(ATTEMPT_KEY) } catch {}
          if (businessSchemaLifecycle.get().availableBuildId) businessSchemaLifecycle.setState(({ availableBuildId: _a, ...rest }) => rest)
        }
      }
      return live
    })().finally(() => {
      if (discoverInFlight === pending) {
        discoverInFlight = null
        discoverInFlightForced = false
      }
      if (discoverController === controller) discoverController = null
    })
    discoverInFlight = pending
  }
  return pending.then(live => {
    if (options?.reloadIfClean && live && live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID) maybeAutoUpdateDocument("foreground")
  })
}

export function reloadForLatestDocument(): Promise<boolean> {
  if (inFlightManualReload) return inFlightManualReload
  const run = (async () => {
    if (!isCurrentBusinessDocument()) { window.location.reload?.(); return true }
    const startHref = window.location.href
    const live = await readLiveVersion()
    if (!isCurrentBusinessDocument() || window.location.href !== startHref) return false
    if (!live) {
      reportLifecycleFailure("probe")
      window.location.reload?.()
      return true
    }
    if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) {
      const state = businessSchemaLifecycle.get()
      const expected = Math.max(state.expectedVersion, live.schemaVersion)
      lastAutoRecovery = null
      if (state.phase === "current" || live.schemaVersion > state.expectedVersion) {
        broadcastUpdate({ type: "schema", expectedVersion: expected })
      }
      if (live.schemaVersion < state.expectedVersion) {
        startSchemaUpdate(expected, true)
        return true
      }
      await applyLiveUpdate(live, true, applying || Boolean(state.edgeReady))
      return businessSchemaLifecycle.get().phase !== "failed"
    }
    if (live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID && typeof window.location.replace === "function") {
      const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
      const nextHref = businessUpdateUrl(startHref, live.schemaVersion, live.buildId, nextAttemptNumber(marker))
      if (!nextHref) return false
      const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      const unregistered = swStatus === "unregistered"
      if (swStatus === "failed") {
        reportLifecycleFailure("sw_unregister", {
          expectedSchemaVersion: live.schemaVersion,
          availableBuildId: live.buildId,
          recoveryAttempt: nextAttemptNumber(marker),
        })
      }
      if (!isCurrentBusinessDocument() || window.location.href !== startHref) { if (unregistered) reregisterServiceWorker(); return false }
      const saved = writeAttemptMarker(marker), currentAttempt = attempt
      try { window.location.replace(nextHref) } catch (err) {
        reportLifecycleFailure("probe", {
          expectedSchemaVersion: live.schemaVersion,
          availableBuildId: live.buildId,
          recoveryAttempt: nextAttemptNumber(marker),
          error: err,
        })
        restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker(); return false
      }
      createNavigationWatchdog(
        () => {
          reportLifecycleFailure("navigation_stall", {
            expectedSchemaVersion: live.schemaVersion,
            availableBuildId: live.buildId,
            recoveryAttempt: nextAttemptNumber(marker),
          })
          restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker()
        },
        () => { if (window.location.href === startHref) void retireOwners(currentAttempt, false).catch(() => undefined) },
      )
      return true
    }
    window.location.reload?.(); return true
  })().finally(() => { if (inFlightManualReload === run) inFlightManualReload = null })
  inFlightManualReload = run
  return run
}
