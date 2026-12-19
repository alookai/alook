import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
import {
  BUSINESS_UPDATE_MARKER, businessUpdateMarker, businessUpdateUrl, fetchLiveVersion,
  isChunkLoadError, isChunkResourceErrorEvent, isCurrentBusinessDocument, isValidReleaseVersion, isValidWebBuildId,
  pickHigherReleaseVersion, type LiveWebVersion,
} from "./service-worker/business-upgrade"
import {
  isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged,
  registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe,
  subscribeAutoReloadBlockerChanges,
} from "./service-worker/auto-reload-guard"
import { WEB_BUILD_ID } from "./web-build"

const UPDATING_POLL_INTERVAL_MS = 5_000
const FAILED_POLL_INTERVAL_MS = 15_000
const WORKER_READY_DEADLINE_MS = 300_000
const VERSION_FETCH_TIMEOUT_MS = 5_000
const OWNER_RETIRE_TIMEOUT_MS = 30_000
const EXPLICIT_RELOAD_RETIRE_CAP_MS = 2_000
const SW_UNREGISTER_TIMEOUT_MS = 1_500
const NAVIGATION_WATCHDOG_MS = 15_000
const UNFOCUSED_AUTO_UPDATE_DELAY_MS = 60_000
const RESUME_AUTO_UPDATE_WINDOW_MS = 5_000
const MAX_AUTO_ATTEMPTS = 3
const AUTO_ATTEMPT_BACKOFF_MS = [30_000, 120_000, 600_000] as const
const ATTEMPT_KEY = "alook:business-schema-update-attempt"
const UPDATE_BROADCAST_CHANNEL = "alook:web-update"

export { isChunkLoadError, isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe }

type UpdateState = { phase: "current" | "updating" | "failed"; expectedVersion: number; availableBuildId?: string; latestDaemonVersion?: string; edgeReady?: true; ready?: true }
export const businessSchemaLifecycle = createStore<UpdateState>({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })

export function resolveLatestDaemonVersion(
  liveVersion: string | undefined,
  bundledVersion: string | undefined = process.env.NEXT_PUBLIC_LATEST_DAEMON_VERSION,
): string | undefined {
  return pickHigherReleaseVersion(liveVersion, bundledVersion)
}

async function readLiveVersion(signal?: AbortSignal): Promise<LiveWebVersion | null> {
  const live = await fetchLiveVersion(currentOrigin(), VERSION_FETCH_TIMEOUT_MS, signal)
  if (live?.latestDaemonVersion && isCurrentBusinessDocument()) {
    const current = businessSchemaLifecycle.get().latestDaemonVersion
    const next = pickHigherReleaseVersion(live.latestDaemonVersion, current)
    if (next && next !== current) {
      businessSchemaLifecycle.setState(state => ({ ...state, latestDaemonVersion: next }))
      broadcastUpdate({ type: "daemon", version: next })
    }
  }
  return live
}

type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
type SwUnregisterOutcome = "none" | "unregistered" | "failed"
type BroadcastPayload = ({ type: "build"; buildId: string } | { type: "schema"; expectedVersion: number } | { type: "daemon"; version: string }) & { sender?: string }
type AttemptRecord = { marker: string; attempts: number; at: number }
const TAB_ID = `tab-${Math.random().toString(36).slice(2)}`

const owners = new Set<Owner>()
let attempt = 0, pollToken = 0, retiring = false, retiringSchema = false, loopActive = false, applying = false, explicitRetryActive = false, autoUpdateInFlight = false, manualReloadInFlight = false, schemaSwUnregistered = false
let lastAutoRecovery: AttemptRecord | null = null
let resumedAt: number | null = null
let interactedSinceResume = false
const resumeInteractionListeners = new Set<() => void>()
const nativeResumedListeners = new Set<() => void>()
let discoverInFlight: Promise<LiveWebVersion | null> | null = null
let inFlightManualReload: Promise<void> | null = null
let pollTimer: ReturnType<typeof setTimeout> | undefined
let deadlineTimer: ReturnType<typeof setTimeout> | undefined
let deadlineStartedAt: number | null = null
let remainingBudgetMs = WORKER_READY_DEADLINE_MS
let inFlightController: AbortController | null = null
let cancelSchemaWatchdog = () => {}, removeLoopListeners = () => {}
let lastPhase: UpdateState["phase"] = "current"

export class BusinessSchemaMismatch extends Error {
  constructor(public expectedVersion = BUSINESS_SCHEMA_VERSION as number, message = "This page needs an update") {
    super(message); this.name = "BusinessSchemaMismatch"
  }
}

const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
const hasDocumentFocus = () => typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus()
const currentOrigin = () => new URL(window.location.href).origin
type AutoUpdateMode = "hidden" | "unfocused" | "foreground" | "suspended" | "resume"
const isResumeWindowOpen = () => resumedAt !== null && !interactedSinceResume && Date.now() - resumedAt <= RESUME_AUTO_UPDATE_WINDOW_MS
const canAutoUpdateForMode = (mode: AutoUpdateMode) => isCurrentBusinessDocument()
  && isDocumentCleanForAutoUpdate()
  && (mode === "foreground" || mode === "suspended"
    || (mode === "resume" ? isResumeWindowOpen()
      : mode === "unfocused" ? (!isVisible() || !hasDocumentFocus()) : !isVisible()))

function markDocumentResumed(): void {
  resumedAt = Date.now()
  interactedSinceResume = false
}

function markUserInteracted(): void {
  if (interactedSinceResume) return
  interactedSinceResume = true
  for (const listener of [...resumeInteractionListeners]) {
    try { listener() } catch {}
  }
}

export function noteNativeLifecycleState(state: "suspended" | "resumed"): void {
  if (state !== "resumed") return
  markDocumentResumed()
  for (const listener of [...nativeResumedListeners]) {
    try { listener() } catch {}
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

function broadcastUpdate(payload: BroadcastPayload): void {
  if (typeof BroadcastChannel !== "function") return
  try {
    const channel = new BroadcastChannel(UPDATE_BROADCAST_CHANNEL)
    channel.postMessage({ ...payload, sender: TAB_ID })
    channel.close()
  } catch {}
}

function parseAttemptRecord(raw: string | null): AttemptRecord | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<AttemptRecord> | null
    if (
      parsed && typeof parsed === "object"
      && typeof parsed.marker === "string" && parsed.marker.length > 0
      && typeof parsed.attempts === "number" && Number.isSafeInteger(parsed.attempts) && parsed.attempts > 0
      && typeof parsed.at === "number" && Number.isFinite(parsed.at)
    ) {
      return { marker: parsed.marker, attempts: parsed.attempts, at: parsed.at }
    }
  } catch {}
  return { marker: raw, attempts: 1, at: 0 }
}

function readAttemptRecord(): AttemptRecord | null {
  let urlMarker: string | null = null
  try { urlMarker = new URL(window.location.href).searchParams.get(BUSINESS_UPDATE_MARKER) } catch {}
  try {
    const stored = parseAttemptRecord(sessionStorage.getItem(ATTEMPT_KEY))
    if (stored) return stored
    return urlMarker ? { marker: urlMarker, attempts: 1, at: Date.now() } : null
  } catch {
    return urlMarker ? { marker: urlMarker, attempts: MAX_AUTO_ATTEMPTS, at: Date.now() } : null
  }
}

function isAttemptBackedOff(record: AttemptRecord | null, marker: string, now = Date.now()): boolean {
  if (!record || record.marker !== marker) return false
  if (record.attempts >= MAX_AUTO_ATTEMPTS) return true
  const delay = AUTO_ATTEMPT_BACKOFF_MS[Math.max(0, Math.min(record.attempts - 1, AUTO_ATTEMPT_BACKOFF_MS.length - 1))]!
  return now - record.at < delay
}

function shouldSkipAutoAttempt(marker: string, now = Date.now()): boolean {
  return isAttemptBackedOff(readAttemptRecord(), marker, now) || isAttemptBackedOff(lastAutoRecovery, marker, now)
}

function recordFailedAutoRecovery(marker: string): void {
  const attempts = lastAutoRecovery?.marker === marker ? lastAutoRecovery.attempts + 1 : 1
  lastAutoRecovery = { marker, attempts, at: Date.now() }
}

function writeAttemptMarker(marker: string): { previousRaw: string | null; writtenRaw: string } {
  let previousRaw: string | null = null
  const now = Date.now()
  let writtenRaw = JSON.stringify({ marker, attempts: 1, at: now })
  try {
    previousRaw = sessionStorage.getItem(ATTEMPT_KEY)
    const previous = parseAttemptRecord(previousRaw)
    const attempts = previous?.marker === marker ? previous.attempts + 1 : 1
    writtenRaw = JSON.stringify({ marker, attempts, at: now })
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

function clearAttemptRecordForMarker(marker: string): void {
  try {
    const existing = parseAttemptRecord(sessionStorage.getItem(ATTEMPT_KEY))
    if (existing?.marker === marker) sessionStorage.removeItem(ATTEMPT_KEY)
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
  const cancel = () => {
    if (!active) return
    active = false
    clearTimeout(timer)
    removePageHide()
  }
  const removePageHide = addListener(typeof window !== "undefined" ? window : undefined, "pagehide", event => {
    cancel(); onPageHide?.(event)
  }, { once: true })
  const timer = setTimeout(() => { cancel(); onStall() }, NAVIGATION_WATCHDOG_MS)
  return cancel
}

function setFailedState(expectedVersion?: number): void {
  clearDeadline(); deadlineStartedAt = null; clearSchemaWatchdog(); applying = false; explicitRetryActive = false; retiring = false; retiringSchema = false
  businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => ({
    ...rest, phase: "failed", expectedVersion: Math.max(expectedVersion ?? rest.expectedVersion, rest.expectedVersion),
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
    abortFetch(); setFailedState()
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
  if (!explicitRetry && shouldSkipAutoAttempt(marker)) { setFailedState(live.schemaVersion); return }
  const url = new URL(window.location.href)
  if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
  const nextHref = businessUpdateUrl(url.href, live.schemaVersion, live.buildId)
  if (!nextHref || typeof window.location.replace !== "function") { setFailedState(live.schemaVersion); return }
  businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true }))
  const abortIfSuperseded = () => {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) return false
    if (!applying || !isCurrentBusinessDocument()) restoreSchemaServiceWorker()
    return true
  }
  try {
    const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
    if (swStatus === "unregistered") schemaSwUnregistered = true
    if (abortIfSuperseded()) return
    if (swStatus === "failed") { setFailedState(live.schemaVersion); return }
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { restoreSchemaServiceWorker(); resumePollingForEscalation(); return }
    if (escapeHungRetire) {
      await withDeadline(retireOwners(currentAttempt, true), EXPLICIT_RELOAD_RETIRE_CAP_MS).catch(() => undefined)
    } else {
      await withDeadline(retireOwners(currentAttempt, true), OWNER_RETIRE_TIMEOUT_MS)
    }
    if (abortIfSuperseded()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { restoreSchemaServiceWorker(); resumePollingForEscalation(); return }
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true, ready: true }))
    writeAttemptMarker(marker)
    window.location.replace(nextHref)
    cancelSchemaWatchdog = createNavigationWatchdog(
      () => { if (currentAttempt === attempt && isCurrentBusinessDocument()) { restoreSchemaServiceWorker(); recordFailedAutoRecovery(marker); setFailedState(live.schemaVersion) } },
      event => {
        if ((event as PageTransitionEvent).persisted) {
          applying = false
          businessSchemaLifecycle.setState(({ ready: _r, ...rest }) => rest)
          restoreSchemaServiceWorker()
          pauseLoop()
          return
        }
        stopLoop()
      },
    )
  } catch {
    if (currentAttempt === attempt || !applying || !isCurrentBusinessDocument()) restoreSchemaServiceWorker()
    if (currentAttempt === attempt && isCurrentBusinessDocument()) { recordFailedAutoRecovery(marker); setFailedState(live.schemaVersion) }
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
    if (state.phase === "updating") {
      if (state.edgeReady) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
      if (deadlineStartedAt === null) armDeadline(false)
    }
    scheduleNextPoll(); return
  }
  if (live !== null && live.schemaVersion >= state.expectedVersion) {
    const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
    if (state.phase === "failed" && shouldSkipAutoAttempt(marker)) {
      scheduleNextPoll(); return
    }
    await applyLiveUpdate(live, state.phase === "updating" ? explicitRetryActive : false)
    return
  }
  if (state.phase === "updating" && deadlineStartedAt === null) armDeadline(false)
  scheduleNextPoll()
}

function startSchemaUpdate(expectedVersion: number, explicitRetry: boolean): void {
  if (!isCurrentBusinessDocument()) return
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
    attempt += 1; retiring = false; retiringSchema = false; applying = false; explicitRetryActive = false; autoUpdateInFlight = false; manualReloadInFlight = false; schemaSwUnregistered = false; lastAutoRecovery = null
    for (const owner of owners) if (!owner.registered) owners.delete(owner)
    clearSchemaWatchdog(); stopLoop()
  }
})

export function rememberBusinessUpdateAttempt(): void {
  if (!isCurrentBusinessDocument()) return
  const url = new URL(window.location.href)
  const marker = url.searchParams.get(BUSINESS_UPDATE_MARKER)
  if (!marker) return
  const versionPart = marker.split(":", 1)[0]
  const parsed = /^\d+$/.test(versionPart) ? Number.parseInt(versionPart, 10) : NaN
  const satisfied = marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    || marker === String(BUSINESS_SCHEMA_VERSION)
    || (Number.isSafeInteger(parsed) && parsed > 0 && parsed < BUSINESS_SCHEMA_VERSION)
  if (satisfied) {
    try { sessionStorage.removeItem(ATTEMPT_KEY) } catch {}
    url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    try { window.history?.replaceState?.(window.history.state, "", `${url.pathname}${url.search}${url.hash}`) } catch {}
    return
  }
  try {
    const existing = parseAttemptRecord(sessionStorage.getItem(ATTEMPT_KEY))
    if (!existing || existing.marker !== marker || existing.at === 0) {
      sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({
        marker,
        attempts: existing?.marker === marker ? existing.attempts : 1,
        at: Date.now(),
      }))
    }
  } catch {}
}

export function requestBusinessSchemaUpdate(expectedVersion: number = BUSINESS_SCHEMA_VERSION, fromBroadcast = false): BusinessSchemaMismatch {
  const expected = Number.isSafeInteger(expectedVersion) && expectedVersion > 0 ? Math.max(BUSINESS_SCHEMA_VERSION, expectedVersion) : BUSINESS_SCHEMA_VERSION
  const error = new BusinessSchemaMismatch(expected)
  if (!isCurrentBusinessDocument()) return error
  const state = businessSchemaLifecycle.get()
  const escalated = expected > state.expectedVersion
  if (state.phase === "current") {
    const wasRetiring = retiring
    startSchemaUpdate(expected, false)
    if (wasRetiring) { retiring = true; retiringSchema = true; void retireOwners(attempt, true).catch(() => undefined) }
    if (!fromBroadcast && expected > BUSINESS_SCHEMA_VERSION) broadcastUpdate({ type: "schema", expectedVersion: expected })
  } else {
    if (escalated) {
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
    lastAutoRecovery = null
    startSchemaUpdate(state.expectedVersion, true)
  }
}

export function reloadBusinessSchemaUpdate(): void {
  if (manualReloadInFlight || !isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase === "current") return
  manualReloadInFlight = true
  void (async () => {
    try {
      const live = await readLiveVersion()
      if (!isCurrentBusinessDocument()) return
      const latest = businessSchemaLifecycle.get()
      if (latest.phase === "current") return
      if (live !== null && live.schemaVersion >= latest.expectedVersion) {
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
    } finally {
      manualReloadInFlight = false
    }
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
  const startHref = window.location.href, nextHref = businessUpdateUrl(startHref, BUSINESS_SCHEMA_VERSION, buildId)
  if (!nextHref || typeof window.location.replace !== "function") return false
  autoUpdateInFlight = true
  const currentAttempt = attempt
  void (async () => {
    let armed = false, cancelled = false, unregistered = false
    const onCancelCheck = () => { if (!canAutoUpdateForMode(mode)) cancelled = true }
    const unsubBlocker = subscribeAutoReloadBlockerChanges(onCancelCheck)
    const unsubMode = mode === "hidden"
      ? addListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", onCancelCheck)
      : mode === "unfocused"
        ? addListener(typeof window !== "undefined" ? window : undefined, "focus", onCancelCheck)
        : mode === "resume"
          ? (() => { resumeInteractionListeners.add(onCancelCheck); return () => { resumeInteractionListeners.delete(onCancelCheck) } })()
          : mode === "suspended"
            ? (() => { const onResumed = () => { cancelled = true }; nativeResumedListeners.add(onResumed); return () => { nativeResumedListeners.delete(onResumed) } })()
            : () => {}
    try {
      const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      unregistered = swStatus === "unregistered"
      if (swStatus === "failed" && mode !== "resume") return
      if (cancelled || currentAttempt !== attempt || businessSchemaLifecycle.get().phase !== "current" || !canAutoUpdateForMode(mode) || window.location.href !== startHref) {
        if (unregistered) reregisterServiceWorker(); return
      }
      const saved = writeAttemptMarker(marker)
      try { window.location.replace(nextHref) } catch {
        restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker(); return
      }
      armed = true
      createNavigationWatchdog(
        () => { restoreAttemptMarker(saved); autoUpdateInFlight = false; if (unregistered) reregisterServiceWorker() },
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
  const onChunkError = (error: unknown) => { if (!disposed && isCurrentBusinessDocument() && isChunkLoadError(error)) void discoverDocumentUpdate({ reloadIfClean: true }) }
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
          const current = businessSchemaLifecycle.get().latestDaemonVersion
          const next = pickHigherReleaseVersion(data.version, current)
          if (next && next !== current) businessSchemaLifecycle.setState(state => ({ ...state, latestDaemonVersion: next }))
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
    addListener(typeof window !== "undefined" ? window : undefined, "focus", onFocus),
    addListener(typeof window !== "undefined" ? window : undefined, "blur", onBlur),
    addListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", () => {
      if (disposed) return
      if (!isVisible()) { wasHidden = true; return }
      if (wasHidden) { wasHidden = false; markDocumentResumed() }
    }),
    addListener(typeof window !== "undefined" ? window : undefined, "pageshow", () => {
      if (!disposed && isVisible()) markDocumentResumed()
    }),
    addListener(typeof window !== "undefined" ? window : undefined, "pointerdown", markUserInteracted, { capture: true, passive: true }),
    addListener(typeof window !== "undefined" ? window : undefined, "keydown", markUserInteracted, { capture: true, passive: true }),
    addListener(typeof window !== "undefined" ? window : undefined, "wheel", markUserInteracted, { capture: true, passive: true }),
    addListener(typeof window !== "undefined" ? window : undefined, "compositionstart", markUserInteracted, { capture: true, passive: true }),
    addListener(typeof window !== "undefined" ? window : undefined, "error", event => {
      if (disposed || !isCurrentBusinessDocument()) return
      const e = event as ErrorEvent
      if (isChunkResourceErrorEvent(event) || isChunkLoadError(e.error ?? e)) void discoverDocumentUpdate({ reloadIfClean: true })
    }, { capture: true }),
    addListener(typeof window !== "undefined" ? window : undefined, "unhandledrejection", event => { onChunkError((event as PromiseRejectionEvent).reason) }),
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
    dispose: () => { disposed = true; resumedAt = null; interactedSinceResume = false; clearUnfocusedTimer(); try { broadcast?.close() } catch {}; for (const unsub of unsubs) unsub() },
  }
}

export function discoverDocumentUpdate(options?: { reloadIfClean?: boolean }): Promise<void> {
  if (!isCurrentBusinessDocument()) return Promise.resolve()
  let pending = discoverInFlight
  if (!pending) {
    pending = (async () => {
      const live = await readLiveVersion()
      if (!live || !isCurrentBusinessDocument()) return null
      if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) { requestBusinessSchemaUpdate(live.schemaVersion); return live }
      if (live.schemaVersion === BUSINESS_SCHEMA_VERSION) {
        if (live.buildId !== WEB_BUILD_ID) {
          noteAvailableDocumentBuild(live.buildId)
          if (!maybeAutoUpdateDocument("hidden")) maybeAutoUpdateDocument("resume")
        } else {
          clearAttemptRecordForMarker(businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID))
          if (businessSchemaLifecycle.get().availableBuildId) businessSchemaLifecycle.setState(({ availableBuildId: _a, ...rest }) => rest)
        }
      }
      return live
    })().finally(() => { if (discoverInFlight === pending) discoverInFlight = null })
    discoverInFlight = pending
  }
  return pending.then(live => {
    if (options?.reloadIfClean && live && live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID) maybeAutoUpdateDocument("foreground")
  })
}

export function reloadForLatestDocument(): Promise<void> {
  if (inFlightManualReload) return inFlightManualReload
  const run = (async () => {
    if (!isCurrentBusinessDocument()) { window.location.reload?.(); return }
    const startHref = window.location.href
    const live = await readLiveVersion()
    if (!isCurrentBusinessDocument() || window.location.href !== startHref) return
    if (!live) { window.location.reload?.(); return }
    if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) { requestBusinessSchemaUpdate(live.schemaVersion); return }
    if (live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID && typeof window.location.replace === "function") {
      const url = new URL(startHref); url.searchParams.delete(BUSINESS_UPDATE_MARKER)
      const nextHref = businessUpdateUrl(url.href, live.schemaVersion, live.buildId)
      if (!nextHref) return
      const swStatus = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      const unregistered = swStatus === "unregistered"
      if (!isCurrentBusinessDocument() || window.location.href !== startHref) { if (unregistered) reregisterServiceWorker(); return }
      const marker = businessUpdateMarker(live.schemaVersion, live.buildId), saved = writeAttemptMarker(marker), currentAttempt = attempt
      try { window.location.replace(nextHref) } catch {
        restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker(); return
      }
      createNavigationWatchdog(
        () => { restoreAttemptMarker(saved); if (unregistered) reregisterServiceWorker() },
        () => { if (window.location.href === startHref) void retireOwners(currentAttempt, false).catch(() => undefined) },
      )
      return
    }
    window.location.reload?.()
  })().finally(() => { if (inFlightManualReload === run) inFlightManualReload = null })
  inFlightManualReload = run
  return run
}
