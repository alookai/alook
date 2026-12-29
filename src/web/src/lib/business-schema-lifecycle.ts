import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
const trackUpgradeRecovery = (target: string, outcome: "ok" | "error" | "timeout", errorCode?: string, durationMs?: number) => {
  const generation = discoverGeneration
  void import("@/lib/analytics-foundation").then(({ trackAnalyticsEvent }) => (
    generation === discoverGeneration && trackAnalyticsEvent({
      kind: "lifecycle", name: "upgrade.recovery", surface: "web_update", target, outcome, errorCode, ...(durationMs !== undefined ? { durationMs } : {}),
    })
  )).catch(() => {})
}
import {
  BUSINESS_UPDATE_BUDGET_PARAM, BUSINESS_UPDATE_MARKER, MAX_CROSS_BUILD_ATTEMPTS, UPDATE_ATTEMPT_STORAGE_KEY,
  businessUpdateMarker, businessUpdateUrl, clearUpdateTimingHandoff, computeNextAttemptRecord, consumeUpdateTimingHandoff,
  evaluateUpdateAttemptBudget, fetchLiveVersion, getLastVersionProbeFailure, isChunkLoadError,
  isChunkResourceErrorEvent, isCurrentBusinessDocument, isValidReleaseVersion, isValidWebBuildId,
  parseBusinessUpdateBudget, parseBusinessUpdateMarker, parseUpdateAttemptRecord, pickHigherReleaseVersion,
  readUpdateAttemptRecord, resetLastVersionProbeFailureForTests, restoreUpdateAttemptRecord,
  stripBusinessUpdateParams, writeUpdateAttemptRecord, writeUpdateTimingHandoff,
  type LiveWebVersion, type UpdateAttemptRecord, type VersionProbeFailure,
} from "./service-worker/business-upgrade"
import {
  isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe,
  releasePushActivationLock, subscribeAutoReloadBlockerChanges,
} from "./service-worker/auto-reload-guard"
import { recordClientErrorBreadcrumb, reportClientError } from "@alook/shared/client-errors/collector"
import { WEB_BUILD_ID } from "./web-build"

const UPDATING_POLL_SCHEDULE_MS = [250, 500, 1_000, 2_000, 5_000] as const
const FAILED_POLL_INTERVAL_MS = 15_000, WORKER_READY_DEADLINE_MS = 300_000, VERSION_FETCH_TIMEOUT_MS = 5_000, VERSION_DISCOVERY_COOLDOWN_MS = 15_000
const OWNER_RETIRE_TIMEOUT_MS = 30_000, EXPLICIT_RELOAD_RETIRE_CAP_MS = 2_000, SW_SCHEMA_UNREGISTER_FAST_TIMEOUT_MS = 1_500, SW_UNREGISTER_TIMEOUT_MS = 4_000, NAVIGATION_WATCHDOG_MS = 15_000
const RESUME_AUTO_UPDATE_WINDOW_MS = 5_000
const INTERACTION_EVENTS = ["pointerdown", "keydown", "wheel", "compositionstart", "input", "beforeinput", "paste", "dragenter", "drop", "touchstart"] as const
const UPDATE_BROADCAST_CHANNEL = "alook:web-update"
const TAB_ID = `tab-${Math.random().toString(36).slice(2)}`

export { isChunkLoadError, isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe }

type UpdateState = { phase: "current" | "updating" | "failed"; expectedVersion: number; availableBuildId?: string; latestDaemonVersion?: string; edgeReady?: true; ready?: true; budgetExhausted?: true }
type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
type SwUnregisterOutcome = "none" | "unregistered" | "failed"
type BroadcastPayload = ({ type: "build"; buildId: string } | { type: "schema"; expectedVersion: number } | { type: "daemon"; version: string }) & { sender?: string }
type AutoUpdateMode = "hidden" | "foreground" | "resume"

export const businessSchemaLifecycle = createStore<UpdateState>({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })

export function resolveLatestDaemonVersion(liveVersion: string | undefined, bundledVersion: string | undefined = process.env.NEXT_PUBLIC_LATEST_DAEMON_VERSION): string | undefined {
  return pickHigherReleaseVersion(liveVersion, bundledVersion)
}

const owners = new Set<Owner>()
const lifecycleSignals = { interaction: new Set<() => void>(), nativeResumed: new Set<() => void>() }
let attempt = 0, pollToken = 0, retiring = false, retiringSchema = false, loopActive = false, applying = false, explicitRetryActive = false, autoUpdateInFlight = false, manualReloadInFlight = false, schemaSwUnregistered = false
let lastAutoRecovery: UpdateAttemptRecord | null = null, resumedAt: number | null = null, interactedSinceResume = false
let lifecycleSeq = 0, hiddenSeq = 0, interactionSeq = 0, lastVersionCheckedAt = Number.NEGATIVE_INFINITY
let lifecycleEpoch = 0, pageFrozen = false, nativeSuspended = false, updatingPollIndex = 0, budgetExhaustedReported = false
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
    super(message)
    this.name = "BusinessSchemaMismatch"
  }
}

const currentWindow = () => (typeof window !== "undefined" ? window : undefined)
const currentDocument = () => (typeof document !== "undefined" ? document : undefined)
const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false
const isActiveEnvironment = () => isVisible() && !pageFrozen && !nativeSuspended
export const getBusinessDocumentReloadEpoch = () =>
  isCurrentBusinessDocument() && !isOffline() && !pageFrozen && !nativeSuspended && !inFlightManualReload
    ? lifecycleEpoch
    : null
const currentOrigin = () => new URL(window.location.href).origin
const isResumeWindowOpen = () => resumedAt !== null && !interactedSinceResume && Date.now() - resumedAt <= RESUME_AUTO_UPDATE_WINDOW_MS
const canAutoUpdateForMode = (mode: AutoUpdateMode) => isCurrentBusinessDocument()
  && !pageFrozen && !nativeSuspended && !isOffline()
  && (mode === "foreground" || (mode === "resume" ? isResumeWindowOpen() : !isVisible()))
  && isDocumentCleanForAutoUpdate()
const emitSignal = (set: Set<() => void>) => { for (const fn of [...set]) { try { fn() } catch {} } }
const subscribeSignal = (set: Set<() => void>, fn: () => void) => { set.add(fn); return () => { set.delete(fn) } }
const noteHiddenOrSuspended = () => { hiddenSeq = ++lifecycleSeq }
const markDocumentResumed = () => {
  if (isVisible() && interactionSeq > hiddenSeq) return
  recordClientErrorBreadcrumb("sw:vis_update")
  resumedAt = Date.now()
  interactedSinceResume = false
}
const markUserInteracted = () => {
  interactionSeq = ++lifecycleSeq
  if (interactedSinceResume) return
  interactedSinceResume = true; emitSignal(lifecycleSignals.interaction)
}

export function noteNativeLifecycleState(state: "suspended" | "resumed"): void {
  if (state === "suspended") {
    nativeSuspended = true
    lifecycleEpoch += 1
    noteHiddenOrSuspended()
    pauseLoop()
    clearSchemaWatchdog()
    return
  }
  nativeSuspended = false
  pageFrozen = false
  markDocumentResumed()
  emitSignal(lifecycleSignals.nativeResumed)
  if (loopActive && isActiveEnvironment() && !isOffline()) {
    updatingPollIndex = 0
    if (businessSchemaLifecycle.get().phase === "updating" && deadlineStartedAt === null) armDeadline(false)
    void pollOnce()
  }
}

export function notePageLifecycleFreeze(): void {
  pageFrozen = true
  lifecycleEpoch += 1
  noteHiddenOrSuspended()
  pauseLoop()
  clearSchemaWatchdog()
}

export function notePageLifecycleResume(): void {
  pageFrozen = false
  nativeSuspended = false
  markDocumentResumed()
  if (loopActive && isActiveEnvironment() && !isOffline()) {
    updatingPollIndex = 0
    if (businessSchemaLifecycle.get().phase === "updating" && deadlineStartedAt === null) armDeadline(false)
    void pollOnce()
  }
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

const readAttemptRecord = () => readUpdateAttemptRecord(window.location.href)
export const evaluateBudget = (marker: string) => evaluateUpdateAttemptBudget(readAttemptRecord(), lastAutoRecovery, marker)
const recordFailedAutoRecovery = (marker: string) => { lastAutoRecovery = computeNextAttemptRecord(lastAutoRecovery, marker) }
const writeAttemptMarker = (marker: string, minTotal = 0) => writeUpdateAttemptRecord(window.location.href, marker, minTotal)
const restoreAttemptMarker = restoreUpdateAttemptRecord
const urlAttemptOf = (href: string, fallback: number) => parseBusinessUpdateMarker(new URL(href).searchParams.get(BUSINESS_UPDATE_MARKER))?.attempt ?? fallback

function clearLocalBudgetForExplicitRetry(clearStorage = false): void {
  lastAutoRecovery = null
  budgetExhaustedReported = false
  if (clearStorage) {
    try { sessionStorage.removeItem(UPDATE_ATTEMPT_STORAGE_KEY) } catch {}
  }
}

function emitBudgetExhaustedOnce(target: "auto_update" | "schema_update", expectedVersion: number, buildId?: string): void {
  if (budgetExhaustedReported) return
  budgetExhaustedReported = true
  trackUpgradeRecovery(target, "error", "budget_exhausted")
  reportLifecycleFailure("budget_exhausted", {
    expectedSchemaVersion: expectedVersion,
    availableBuildId: buildId,
    recoveryAttempt: MAX_CROSS_BUILD_ATTEMPTS,
  })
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
const stopLoop = () => { loopActive = false; deadlineStartedAt = null; schemaSwUnregistered = false; updatingPollIndex = 0; clearPoll(); clearDeadline(); abortFetch(); removeLoopListeners(); removeLoopListeners = () => {} }
const pauseLoop = () => {
  clearPoll(); abortFetch()
  if (deadlineStartedAt !== null) { remainingBudgetMs = Math.max(0, remainingBudgetMs - Math.max(0, Date.now() - deadlineStartedAt)); deadlineStartedAt = null }
  clearDeadline()
}

function createNavigationWatchdog(onStall: () => void, onPageHide?: (event: Event) => void): () => void {
  let active = true
  const startEpoch = lifecycleEpoch
  const cancel = () => { if (!active) return; active = false; clearTimeout(timer); removePageHide() }
  const removePageHide = addListener(typeof window !== "undefined" ? window : undefined, "pagehide", event => { cancel(); onPageHide?.(event) }, { once: true })
  const timer = setTimeout(() => {
    cancel()
    if (lifecycleEpoch !== startEpoch || pageFrozen || nativeSuspended) return
    try { window.stop?.() } catch {}
    onStall()
  }, NAVIGATION_WATCHDOG_MS)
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
    ...rest,
    phase: "failed",
    expectedVersion: resolvedExpected,
    ...(errorCode === "budget_exhausted" ? { budgetExhausted: true as const } : {}),
  }))
  if (isCurrentBusinessDocument() && errorCode !== "budget_exhausted") { ensureLoop(); scheduleNextPoll() }
}

function armDeadline(reset = false): void {
  clearDeadline()
  if (reset) remainingBudgetMs = WORKER_READY_DEADLINE_MS
  if (!loopActive || applying || !isActiveEnvironment() || businessSchemaLifecycle.get().phase !== "updating") return
  deadlineStartedAt = Date.now()
  deadlineTimer = setTimeout(() => {
    deadlineTimer = undefined; deadlineStartedAt = null
    if (!loopActive || applying || !isActiveEnvironment() || businessSchemaLifecycle.get().phase !== "updating") return
    abortFetch(); setFailedState(undefined, "deadline")
  }, remainingBudgetMs)
}

function nextUpdatingPollDelayMs(): number {
  const base = UPDATING_POLL_SCHEDULE_MS[Math.min(updatingPollIndex, UPDATING_POLL_SCHEDULE_MS.length - 1)]!
  if (updatingPollIndex < UPDATING_POLL_SCHEDULE_MS.length - 1) updatingPollIndex += 1
  if (base >= 5_000) return base
  const jitter = Math.floor(Math.random() * Math.min(50, Math.floor(base * 0.2)))
  return Math.min(5_000, base + jitter)
}

function scheduleNextPoll(): void {
  clearPoll()
  if (!loopActive || applying || !isActiveEnvironment() || isOffline()) return
  const phase = businessSchemaLifecycle.get().phase
  if (phase !== "updating" && phase !== "failed") { stopLoop(); return }
  const delay = phase === "failed" ? FAILED_POLL_INTERVAL_MS : nextUpdatingPollDelayMs()
  pollTimer = setTimeout(() => { pollTimer = undefined; void pollOnce() }, delay)
}

function ensureLoop(): void {
  if (loopActive) return
  loopActive = true
  const onResume = () => {
    if (!loopActive || !isActiveEnvironment() || isOffline()) return
    updatingPollIndex = 0
    if (businessSchemaLifecycle.get().phase === "updating" && deadlineStartedAt === null) armDeadline(false)
    void pollOnce()
  }
  const unsubs = [
    addListener(currentDocument(), "visibilitychange", () => { if (loopActive) { if (!isVisible()) pauseLoop(); else onResume() } }),
    addListener(currentWindow(), "focus", onResume),
    addListener(currentWindow(), "online", onResume),
    addListener(currentWindow(), "offline", () => { if (loopActive) clearPoll() }),
    addListener(currentWindow(), "pageshow", onResume),
    addListener(currentWindow(), "pagehide", () => { if (loopActive) pauseLoop() }),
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
  updatingPollIndex = 0
  businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => rest)
  ensureLoop(); armDeadline(true); void pollOnce()
}

async function applyLiveUpdate(live: LiveWebVersion, explicitRetry: boolean, escapeHungRetire = false): Promise<void> {
  if (!isCurrentBusinessDocument() || pageFrozen || nativeSuspended) return
  const currentAttempt = ++attempt
  const startEpoch = lifecycleEpoch
  applying = true; clearPoll(); clearDeadline(); deadlineStartedAt = null; abortFetch(); clearSchemaWatchdog()
  const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
  const budget = evaluateBudget(marker)
  if (!explicitRetry && !budget.allowed) {
    setFailedState(live.schemaVersion, budget.reason === "budget_exhausted" ? "budget_exhausted" : "probe", live.buildId)
    return
  }
  const nextAttempt = explicitRetry ? Math.max(1, budget.nextAttempt) : budget.nextAttempt
  const nextTotal = explicitRetry ? Math.max(1, budget.nextTotal) : budget.nextTotal
  const startHref = window.location.href
  const nextHref = businessUpdateUrl(startHref, live.schemaVersion, live.buildId, nextAttempt, nextTotal)
  if (!nextHref || typeof window.location.replace !== "function") { setFailedState(live.schemaVersion, "probe", live.buildId); return }
  pendingSchemaBuildId = live.buildId
  const readyAt = Date.now()
  businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true }))
  const abortIfSuperseded = () => {
    if (currentAttempt === attempt && startEpoch === lifecycleEpoch && !pageFrozen && !nativeSuspended && isCurrentBusinessDocument()) return false
    if (!applying || !isCurrentBusinessDocument()) restoreSchemaServiceWorker()
    return true
  }
  const swUnregisterTimeoutMs = nextAttempt >= 2 ? SW_UNREGISTER_TIMEOUT_MS : SW_SCHEMA_UNREGISTER_FAST_TIMEOUT_MS
  let swUnregisterFailed = false
  try {
    const swStatus = await unregisterServiceWorker(swUnregisterTimeoutMs)
    if (swStatus === "unregistered") schemaSwUnregistered = true
    if (swStatus === "failed") swUnregisterFailed = true
    if (abortIfSuperseded()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { restoreSchemaServiceWorker(); resumePollingForEscalation(); return }
    if (escapeHungRetire) await withDeadline(retireOwners(currentAttempt, true), EXPLICIT_RELOAD_RETIRE_CAP_MS).catch(() => undefined)
    else await withDeadline(retireOwners(currentAttempt, true), OWNER_RETIRE_TIMEOUT_MS)
    if (abortIfSuperseded()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { restoreSchemaServiceWorker(); resumePollingForEscalation(); return }
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true, ready: true }))
    writeAttemptMarker(marker, nextTotal)
    writeUpdateTimingHandoff({
      startedAt: recoveryStartedAt ?? readyAt,
      readyAt,
      navAt: Date.now(),
      trigger: explicitRetry ? "manual_retry" : "schema_mismatch",
      layer: "runtime_orchestrator",
      fromBuild: WEB_BUILD_ID,
      toBuild: live.buildId,
      attempt: urlAttemptOf(nextHref, nextAttempt),
      usedSwUnregister: true,
    })
    window.location.replace(nextHref)
    cancelSchemaWatchdog = createNavigationWatchdog(
      () => {
        if (currentAttempt === attempt && startEpoch === lifecycleEpoch && isCurrentBusinessDocument()) {
          clearUpdateTimingHandoff(); restoreSchemaServiceWorker()
          recordFailedAutoRecovery(marker)
          setFailedState(live.schemaVersion, "navigation_stall", live.buildId)
        }
      },
      event => {
        if ((event as PageTransitionEvent).persisted) {
          applying = false; businessSchemaLifecycle.setState(({ ready: _r, ...rest }) => rest); clearUpdateTimingHandoff(); restoreSchemaServiceWorker(); pauseLoop(); return
        }
        stopLoop()
      },
    )
  } catch (err) {
    clearUpdateTimingHandoff()
    if (currentAttempt === attempt || !applying || !isCurrentBusinessDocument()) restoreSchemaServiceWorker()
    if (currentAttempt === attempt && startEpoch === lifecycleEpoch && isCurrentBusinessDocument()) {
      recordFailedAutoRecovery(marker)
      setFailedState(live.schemaVersion, swUnregisterFailed ? "sw_unregister" : "probe", live.buildId, err)
    }
  }
}

async function pollOnce(): Promise<void> {
  if (!loopActive || applying || !isActiveEnvironment() || isOffline()) return
  if (!isCurrentBusinessDocument()) { stopLoop(); businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })); return }
  const initialPhase = businessSchemaLifecycle.get().phase
  if (initialPhase !== "updating" && initialPhase !== "failed") { stopLoop(); return }
  clearPoll(); abortFetch()
  const token = ++pollToken
  const startEpoch = lifecycleEpoch
  const controller = typeof AbortController === "function" ? new AbortController() : null
  inFlightController = controller
  const live = await readLiveVersion(controller?.signal)
  if (inFlightController === controller) inFlightController = null
  if (token !== pollToken || startEpoch !== lifecycleEpoch || !loopActive || applying || !isActiveEnvironment()) return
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
    const budget = evaluateBudget(marker)
    if (state.phase === "failed" && !budget.allowed) {
      if (budget.reason === "budget_exhausted") {
        emitBudgetExhaustedOnce("schema_update", live.schemaVersion, live.buildId)
        return
      }
      scheduleNextPoll(); return
    }
    await applyLiveUpdate(live, state.phase === "updating" ? explicitRetryActive : false)
    return
  }
  if (state.phase === "updating" && deadlineStartedAt === null) armDeadline(false)
  scheduleNextPoll()
}

function startSchemaUpdate(expectedVersion: number, explicitRetry: boolean, verifiedLive?: LiveWebVersion): void {
  if (!isCurrentBusinessDocument()) return
  attempt += 1
  recoveryStartedAt ??= Date.now()
  recordClientErrorBreadcrumb("sw:schema_update_start")
  clearSchemaWatchdog(); applying = false; explicitRetryActive = explicitRetry; retiring = false; retiringSchema = false; updatingPollIndex = 0
  remainingBudgetMs = WORKER_READY_DEADLINE_MS; deadlineStartedAt = null
  clearDeadline(); clearPoll(); abortFetch()
  const nextExpected = Math.max(expectedVersion, businessSchemaLifecycle.get().expectedVersion)
  businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, budgetExhausted: _b, ...rest }) => ({
    ...rest, phase: "updating", expectedVersion: nextExpected,
  }))
  if (verifiedLive && verifiedLive.schemaVersion >= nextExpected) {
    ensureLoop()
    void applyLiveUpdate(verifiedLive, explicitRetry)
    return
  }
  ensureLoop(); armDeadline(true); void pollOnce()
}

businessSchemaLifecycle.subscribe(() => {
  const phase = businessSchemaLifecycle.get().phase
  const previous = lastPhase
  lastPhase = phase
  if (phase === "current" && previous !== "current") {
    attempt += 1; retiring = false; retiringSchema = false; applying = false; explicitRetryActive = false; autoUpdateInFlight = false; manualReloadInFlight = false; schemaSwUnregistered = false; lastAutoRecovery = null; recoveryStartedAt = null; pendingSchemaBuildId = undefined; updatingPollIndex = 0; budgetExhaustedReported = false
    for (const owner of owners) if (!owner.registered) owners.delete(owner)
    clearSchemaWatchdog(); stopLoop()
  }
})

export function resetBusinessSchemaLifecycleForTests(): void {
  resumedAt = null; interactedSinceResume = false; hiddenSeq = 0; interactionSeq = 0; lastVersionCheckedAt = Number.NEGATIVE_INFINITY; lastAutoRecovery = null; recoveryStartedAt = null; pendingSchemaBuildId = undefined; lastProbeDiagnostic = null
  lifecycleEpoch = 0; pageFrozen = false; nativeSuspended = false; updatingPollIndex = 0; budgetExhaustedReported = false
  resetLastVersionProbeFailureForTests()
  releasePushActivationLock()
  autoUpdateInFlight = false; manualReloadInFlight = false
  discoverGeneration += 1; discoverController?.abort(); discoverController = null; discoverInFlight = null; discoverInFlightForced = false
  businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
}

export function rememberBusinessUpdateAttempt(): boolean {
  if (!isCurrentBusinessDocument()) return false
  const url = new URL(window.location.href)
  const parsedMarker = parseBusinessUpdateMarker(url.searchParams.get(BUSINESS_UPDATE_MARKER))
  const parsedBudget = parseBusinessUpdateBudget(url.searchParams.get(BUSINESS_UPDATE_BUDGET_PARAM))
  if (!parsedMarker) {
    if (parsedBudget !== null) {
      stripBusinessUpdateParams(url)
      try { window.history?.replaceState?.(window.history.state, "", `${url.pathname}${url.search}${url.hash}`) } catch {}
    }
    return false
  }
  const { marker, attempt: urlAttempt } = parsedMarker
  const versionPart = marker.split(":", 1)[0]
  const parsed = /^\d+$/.test(versionPart) ? Number.parseInt(versionPart, 10) : NaN
  const satisfied = marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    || marker === String(BUSINESS_SCHEMA_VERSION)
    || (Number.isSafeInteger(parsed) && parsed > 0 && parsed < BUSINESS_SCHEMA_VERSION)
  if (satisfied) {
    const timing = consumeUpdateTimingHandoff(Date.now(), { toBuild: WEB_BUILD_ID, attempt: urlAttempt })
    if (timing) {
      recordClientErrorBreadcrumb(`sw:reload_ok:${timing.handoff.layer}:${timing.handoff.trigger}`)
      trackUpgradeRecovery("reload", "ok", undefined, timing.totalMs)
    } else {
      trackUpgradeRecovery("reload", "ok")
    }
    try { sessionStorage.removeItem(UPDATE_ATTEMPT_STORAGE_KEY) } catch {}
    stripBusinessUpdateParams(url)
    try { window.history?.replaceState?.(window.history.state, "", `${url.pathname}${url.search}${url.hash}`) } catch {}
    return true
  }
  clearUpdateTimingHandoff()
  const now = Date.now()
  const totalAttempts = Math.max(urlAttempt, parsedBudget ?? urlAttempt)
  try {
    const existing = parseUpdateAttemptRecord(sessionStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY), now)
    if (!existing || existing.marker !== marker || existing.attempts < urlAttempt || existing.totalAttempts < totalAttempts) {
      sessionStorage.setItem(UPDATE_ATTEMPT_STORAGE_KEY, JSON.stringify({
        marker,
        attempts: Math.max(existing?.marker === marker ? existing.attempts : 0, urlAttempt),
        at: now,
        totalAttempts: Math.max(existing?.totalAttempts ?? 0, totalAttempts),
        windowStartedAt: existing?.windowStartedAt ?? now,
      }))
    }
  } catch {}
  return true
}

export function requestBusinessSchemaUpdate(
  expectedVersion: number = BUSINESS_SCHEMA_VERSION,
  fromBroadcast = false,
  verifiedLive?: LiveWebVersion,
): BusinessSchemaMismatch {
  const expected = Number.isSafeInteger(expectedVersion) && expectedVersion > 0 ? Math.max(BUSINESS_SCHEMA_VERSION, expectedVersion) : BUSINESS_SCHEMA_VERSION
  const error = new BusinessSchemaMismatch(expected)
  if (!isCurrentBusinessDocument()) return error
  const state = businessSchemaLifecycle.get()
  if (state.phase === "current") {
    const wasRetiring = retiring
    startSchemaUpdate(expected, false, verifiedLive)
    if (wasRetiring) { retiring = true; retiringSchema = true; void retireOwners(attempt, true).catch(() => undefined) }
    if (!fromBroadcast && expected > BUSINESS_SCHEMA_VERSION) broadcastUpdate({ type: "schema", expectedVersion: expected })
  } else {
    if (expected > state.expectedVersion) {
      updatingPollIndex = 0
      businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => ({ ...rest, expectedVersion: expected }))
      if (state.phase === "updating") {
        armDeadline(true)
        if (!applying) {
          if (verifiedLive && verifiedLive.schemaVersion >= expected) void applyLiveUpdate(verifiedLive, explicitRetryActive)
          else void pollOnce()
        }
      }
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
    clearLocalBudgetForExplicitRetry(Boolean(state.budgetExhausted))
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
  clearLocalBudgetForExplicitRetry(Boolean(initial.budgetExhausted))
  manualReloadInFlight = true
  void (async () => {
    try {
      const live = await readLiveVersion()
      if (!isCurrentBusinessDocument()) return
      const latest = businessSchemaLifecycle.get()
      if (latest.phase === "current") return
      if (live !== null && live.schemaVersion >= latest.expectedVersion) {
        clearLocalBudgetForExplicitRetry(Boolean(latest.budgetExhausted))
        await applyLiveUpdate(live, true, applying || Boolean(latest.edgeReady))
        return
      }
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
  const budget = evaluateBudget(marker)
  if (!budget.allowed) {
    if (budget.reason === "budget_exhausted") {
      emitBudgetExhaustedOnce("auto_update", BUSINESS_SCHEMA_VERSION, buildId)
      businessSchemaLifecycle.setState(curr => ({ ...curr, budgetExhausted: true }))
    }
    return false
  }
  const startHref = window.location.href
  const nextHref = businessUpdateUrl(startHref, BUSINESS_SCHEMA_VERSION, buildId, budget.nextAttempt, budget.nextTotal)
  if (!nextHref || typeof window.location.replace !== "function") return false
  autoUpdateInFlight = true
  const currentAttempt = attempt
  const startEpoch = lifecycleEpoch
  const startedAt = Date.now()
  const needSwUnregisterFallback = budget.nextAttempt >= 2
  void (async () => {
    let armed = false, cancelled = false, unregistered = false
    const onCancelCheck = () => { if (!canAutoUpdateForMode(mode)) cancelled = true }
    const unsubBlocker = subscribeAutoReloadBlockerChanges(onCancelCheck)
    const unsubMode = mode === "hidden" ? addListener(currentDocument(), "visibilitychange", onCancelCheck)
      : mode === "resume" ? subscribeSignal(lifecycleSignals.interaction, onCancelCheck)
      : () => {}
    try {
      if (needSwUnregisterFallback) {
        const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
        unregistered = swStatus === "unregistered"
        if (swStatus === "failed") {
          reportLifecycleFailure("sw_unregister", {
            expectedSchemaVersion: BUSINESS_SCHEMA_VERSION,
            availableBuildId: buildId,
            recoveryAttempt: budget.nextAttempt,
          })
          if (mode !== "resume") return
        }
      }
      if (cancelled || currentAttempt !== attempt || startEpoch !== lifecycleEpoch || pageFrozen || nativeSuspended || businessSchemaLifecycle.get().phase !== "current" || !canAutoUpdateForMode(mode) || window.location.href !== startHref) {
        if (unregistered) reregisterServiceWorker(); return
      }
      const saved = writeAttemptMarker(marker, budget.nextTotal)
      const enteredUpdating = mode === "foreground"
      const restoreForegroundPhase = () => {
        if (!enteredUpdating) return
        businessSchemaLifecycle.setState(({ ready: _r, ...rest }) => (rest.phase === "updating" && rest.expectedVersion === BUSINESS_SCHEMA_VERSION ? { ...rest, phase: "current" } : rest))
      }
      if (enteredUpdating) businessSchemaLifecycle.setState(curr => ({ ...curr, phase: "updating", ready: true, availableBuildId: buildId }))
      writeUpdateTimingHandoff({
        startedAt,
        readyAt: startedAt,
        navAt: Date.now(),
        trigger: `auto_${mode}`,
        layer: "runtime_orchestrator",
        fromBuild: WEB_BUILD_ID,
        toBuild: buildId,
        attempt: urlAttemptOf(nextHref, budget.nextAttempt),
        usedSwUnregister: needSwUnregisterFallback,
      })
      try { window.location.replace(nextHref) } catch (err) {
        reportLifecycleFailure("probe", {
          expectedSchemaVersion: BUSINESS_SCHEMA_VERSION,
          availableBuildId: buildId,
          recoveryAttempt: budget.nextAttempt,
          error: err,
        })
        restoreForegroundPhase()
        clearUpdateTimingHandoff(); restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker(); return
      }
      armed = true
      createNavigationWatchdog(
        () => {
          reportLifecycleFailure("navigation_stall", {
            expectedSchemaVersion: BUSINESS_SCHEMA_VERSION,
            availableBuildId: buildId,
            recoveryAttempt: budget.nextAttempt,
          })
          restoreForegroundPhase()
          clearUpdateTimingHandoff(); restoreAttemptMarker(saved); autoUpdateInFlight = false; if (unregistered) reregisterServiceWorker()
        },
        (event) => {
          autoUpdateInFlight = false
          restoreForegroundPhase()
          if ((event as PageTransitionEvent).persisted) {
            clearUpdateTimingHandoff(); restoreAttemptMarker(saved)
            if (unregistered) reregisterServiceWorker()
            return
          }
          if (window.location.href === startHref) void retireOwners(currentAttempt, false).catch(() => undefined)
        },
      )
    } finally { unsubBlocker(); unsubMode(); if (!armed) autoUpdateInFlight = false }
  })()
  return true
}

export const maybeAutoUpdateHiddenDocument = (): boolean => maybeAutoUpdateDocument("hidden")

export function attachDocumentUpdateSignals(onFocusCheck: () => void): { dispose: () => void } {
  let disposed = false
  let wasHidden = !isVisible()
  if (isVisible() && isCurrentBusinessDocument()) markDocumentResumed()
  const onFocus = () => { if (!disposed) onFocusCheck() }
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
        }
      }
    } catch { broadcast = null }
  }
  const unsubs = [
    addListener(currentWindow(), "focus", onFocus),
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
      if (isResumeWindowOpen()) maybeAutoUpdateDocument("resume")
    }),
  ]
  return {
    dispose: () => { disposed = true; try { broadcast?.close() } catch {}; for (const unsub of unsubs) unsub() },
  }
}

export function discoverDocumentUpdate(options?: { reloadIfClean?: boolean; force?: boolean }): Promise<void> {
  if (!isCurrentBusinessDocument() || pageFrozen || nativeSuspended) return Promise.resolve()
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
    const startEpoch = lifecycleEpoch
    const controller = typeof AbortController === "function" ? new AbortController() : null
    discoverController = controller
    discoverInFlightForced = forced
    pending = (async () => {
      const live = await readLiveVersion(controller?.signal)
      if (generation !== discoverGeneration || startEpoch !== lifecycleEpoch || pageFrozen || nativeSuspended || !live || !isCurrentBusinessDocument()) return null
      if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) {
        requestBusinessSchemaUpdate(live.schemaVersion, false, live)
        return live
      }
      if (live.schemaVersion === BUSINESS_SCHEMA_VERSION) {
        if (live.buildId !== WEB_BUILD_ID) {
          noteAvailableDocumentBuild(live.buildId)
          if (!maybeAutoUpdateDocument("hidden")) maybeAutoUpdateDocument("resume")
        } else {
          try { if (parseUpdateAttemptRecord(sessionStorage.getItem(UPDATE_ATTEMPT_STORAGE_KEY))?.marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)) sessionStorage.removeItem(UPDATE_ATTEMPT_STORAGE_KEY) } catch {}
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
    const startEpoch = lifecycleEpoch
    const startedAt = Date.now()
    const live = await readLiveVersion()
    if (!isCurrentBusinessDocument() || startEpoch !== lifecycleEpoch || pageFrozen || nativeSuspended || window.location.href !== startHref) return false
    if (!live) {
      reportLifecycleFailure("probe")
      window.location.reload?.()
      return true
    }
    if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) {
      const state = businessSchemaLifecycle.get()
      const expected = Math.max(state.expectedVersion, live.schemaVersion)
      clearLocalBudgetForExplicitRetry(true)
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
      const budget = evaluateBudget(marker)
      const nextHref = businessUpdateUrl(startHref, live.schemaVersion, live.buildId, budget.nextAttempt, budget.nextTotal)
      if (!nextHref) return false
      const needSwUnregisterFallback = budget.nextAttempt >= 2
      let unregistered = false
      if (needSwUnregisterFallback) {
        const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
        unregistered = swStatus === "unregistered"
        if (swStatus === "failed") {
          reportLifecycleFailure("sw_unregister", {
            expectedSchemaVersion: live.schemaVersion,
            availableBuildId: live.buildId,
            recoveryAttempt: budget.nextAttempt,
          })
        }
      }
      if (!isCurrentBusinessDocument() || startEpoch !== lifecycleEpoch || pageFrozen || nativeSuspended || window.location.href !== startHref) {
        if (unregistered) reregisterServiceWorker(); return false
      }
      const saved = writeAttemptMarker(marker, budget.nextTotal), currentAttempt = attempt
      writeUpdateTimingHandoff({
        startedAt,
        readyAt: Date.now(),
        navAt: Date.now(),
        trigger: "manual_reload",
        layer: "runtime_orchestrator",
        fromBuild: WEB_BUILD_ID,
        toBuild: live.buildId,
        attempt: urlAttemptOf(nextHref, budget.nextAttempt),
        usedSwUnregister: needSwUnregisterFallback,
      })
      try { window.location.replace(nextHref) } catch (err) {
        reportLifecycleFailure("probe", {
          expectedSchemaVersion: live.schemaVersion,
          availableBuildId: live.buildId,
          recoveryAttempt: budget.nextAttempt,
          error: err,
        })
        clearUpdateTimingHandoff(); restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker(); return false
      }
      createNavigationWatchdog(
        () => {
          reportLifecycleFailure("navigation_stall", {
            expectedSchemaVersion: live.schemaVersion,
            availableBuildId: live.buildId,
            recoveryAttempt: budget.nextAttempt,
          })
          clearUpdateTimingHandoff(); restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker()
        },
        (event) => {
          if ((event as PageTransitionEvent).persisted) {
            clearUpdateTimingHandoff(); restoreAttemptMarker(saved)
            if (unregistered) reregisterServiceWorker()
            return
          }
          if (window.location.href === startHref) void retireOwners(currentAttempt, false).catch(() => undefined)
        },
      )
      return true
    }
    window.location.reload?.(); return true
  })().finally(() => { if (inFlightManualReload === run) inFlightManualReload = null })
  inFlightManualReload = run
  return run
}
