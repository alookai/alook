import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
import {
  BUSINESS_UPDATE_MARKER, businessUpdateMarker, businessUpdateUrl, fetchLiveVersion,
  isChunkLoadError, isCurrentBusinessDocument, isValidWebBuildId, type LiveWebVersion,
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
const SW_UNREGISTER_TIMEOUT_MS = 1_500
const NAVIGATION_WATCHDOG_MS = 4_500
const ATTEMPT_KEY = "alook:business-schema-update-attempt"

export { isChunkLoadError, isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe }

type UpdateState = { phase: "current" | "updating" | "failed"; expectedVersion: number; availableBuildId?: string; edgeReady?: true; ready?: true }
export const businessSchemaLifecycle = createStore<UpdateState>({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })

type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
const owners = new Set<Owner>()
let attempt = 0, retiring = false, retiringSchema = false, loopActive = false, checking = false, applying = false, explicitRetryActive = false, hiddenUpdateInFlight = false
let lastAutoRecoveredMarker: string | null = null
let discoverInFlight: Promise<void> | null = null
let pollTimer: ReturnType<typeof setTimeout> | undefined
let deadlineTimer: ReturnType<typeof setTimeout> | undefined
let deadlineStartedAt: number | null = null
let remainingBudgetMs = WORKER_READY_DEADLINE_MS
let inFlightController: AbortController | null = null
let cancelWatchdog = () => {}, removeLoopListeners = () => {}
let lastPhase: UpdateState["phase"] = "current"

export class BusinessSchemaMismatch extends Error {
  constructor(public expectedVersion = BUSINESS_SCHEMA_VERSION as number, message = "This page needs an update") {
    super(message); this.name = "BusinessSchemaMismatch"
  }
}

const isVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
const currentOrigin = () => new URL(window.location.href).origin
const canAutoUpdateHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden" && isCurrentBusinessDocument() && isDocumentCleanForAutoUpdate()
const withDeadline = <T>(promise: Promise<T>, timeoutMs: number) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Operation timed out")), timeoutMs)
  promise.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
})
const addListener = (target: EventTarget | undefined, type: string, listener: EventListener, options?: AddEventListenerOptions) => {
  if (!target || typeof target.addEventListener !== "function") return () => {}
  target.addEventListener(type, listener, options)
  return () => { if (typeof target.removeEventListener === "function") target.removeEventListener(type, listener, options) }
}

function readPreviousAttempt(): string | null {
  let urlMarker: string | null = null
  try { urlMarker = new URL(window.location.href).searchParams.get(BUSINESS_UPDATE_MARKER) } catch {}
  try { return sessionStorage.getItem(ATTEMPT_KEY) ?? urlMarker } catch { return urlMarker }
}

function writeAttemptMarker(marker: string): string | null {
  let previous: string | null = null
  try { previous = sessionStorage.getItem(ATTEMPT_KEY); sessionStorage.setItem(ATTEMPT_KEY, marker) } catch {}
  return previous
}

function restoreAttemptMarker(marker: string, previous: string | null): void {
  try {
    if (sessionStorage.getItem(ATTEMPT_KEY) !== marker) return
    if (previous === null) sessionStorage.removeItem(ATTEMPT_KEY)
    else sessionStorage.setItem(ATTEMPT_KEY, previous)
  } catch {}
}

async function unregisterServiceWorker(timeoutMs = SW_UNREGISTER_TIMEOUT_MS): Promise<void> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return
    const sw = navigator.serviceWorker
    if (!sw || typeof sw.getRegistration !== "function") return
    const registration = await withDeadline(Promise.resolve(sw.getRegistration()), timeoutMs).catch(() => undefined)
    if (registration && typeof registration.unregister === "function") {
      await withDeadline(Promise.resolve(registration.unregister()), timeoutMs).catch(() => undefined)
    }
  } catch {}
}

const clearPoll = () => { if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined } }
const clearDeadline = () => { if (deadlineTimer !== undefined) { clearTimeout(deadlineTimer); deadlineTimer = undefined } }
const abortFetch = () => { inFlightController?.abort(); inFlightController = null }
const clearWatchdog = () => { cancelWatchdog(); cancelWatchdog = () => {} }

function stopLoop(): void {
  loopActive = false; checking = false; deadlineStartedAt = null
  clearPoll(); clearDeadline(); abortFetch()
  removeLoopListeners(); removeLoopListeners = () => {}
}

function pauseLoop(): void {
  clearPoll(); abortFetch()
  if (deadlineStartedAt !== null) { remainingBudgetMs = Math.max(0, remainingBudgetMs - Math.max(0, Date.now() - deadlineStartedAt)); deadlineStartedAt = null }
  clearDeadline()
}

function setFailedState(expectedVersion?: number): void {
  clearDeadline(); deadlineStartedAt = null; clearWatchdog(); applying = false; explicitRetryActive = false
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

function armWatchdog(onStall: () => void, onPageHide?: () => void): void {
  clearWatchdog()
  const removePageHide = addListener(typeof window !== "undefined" ? window : undefined, "pagehide", () => { clearWatchdog(); onPageHide?.() }, { once: true })
  const timer = setTimeout(() => { clearWatchdog(); onStall() }, NAVIGATION_WATCHDOG_MS)
  cancelWatchdog = () => { clearTimeout(timer); removePageHide() }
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
  while (isCurrentBusinessDocument() && [...owners].some(owner => !owner.retired || (retiringSchema && owner.retired !== "schema"))) {
    await Promise.all([...owners].map(owner => retireOwner(owner, currentAttempt, retiringSchema)))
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

async function applyLiveUpdate(live: LiveWebVersion, explicitRetry: boolean): Promise<void> {
  if (!isCurrentBusinessDocument()) return
  const currentAttempt = ++attempt
  applying = true; clearPoll(); clearDeadline(); deadlineStartedAt = null; abortFetch()
  const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
  if (!explicitRetry && readPreviousAttempt() === marker) { setFailedState(live.schemaVersion); return }
  businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true }))
  try {
    await withDeadline(retireOwners(currentAttempt, true), OWNER_RETIRE_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { resumePollingForEscalation(); return }
    await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { resumePollingForEscalation(); return }
    const url = new URL(window.location.href)
    if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(url.href, live.schemaVersion, live.buildId)
    if (!nextHref || typeof window.location.replace !== "function") { setFailedState(live.schemaVersion); return }
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true, ready: true }))
    writeAttemptMarker(marker)
    window.location.replace(nextHref)
    armWatchdog(() => { if (currentAttempt === attempt && isCurrentBusinessDocument()) setFailedState(live.schemaVersion) }, stopLoop)
  } catch {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) setFailedState(live.schemaVersion)
  }
}

async function pollOnce(): Promise<void> {
  if (!loopActive || applying || checking || !isVisible()) return
  if (!isCurrentBusinessDocument()) { stopLoop(); businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })); return }
  const initialPhase = businessSchemaLifecycle.get().phase
  if (initialPhase !== "updating" && initialPhase !== "failed") { stopLoop(); return }
  checking = true; clearPoll()
  const controller = typeof AbortController === "function" ? new AbortController() : null
  inFlightController = controller
  const live = await fetchLiveVersion(currentOrigin(), VERSION_FETCH_TIMEOUT_MS, controller?.signal)
  if (inFlightController === controller) inFlightController = null
  checking = false
  if (!loopActive || applying || !isVisible()) return
  if (!isCurrentBusinessDocument()) { stopLoop(); businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })); return }
  const state = businessSchemaLifecycle.get()
  if (state.phase !== "updating" && state.phase !== "failed") { stopLoop(); return }
  if (live !== null && live.schemaVersion < state.expectedVersion) {
    if (state.phase === "updating") {
      if (state.edgeReady) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
      armDeadline(true)
    }
    scheduleNextPoll(); return
  }
  if (live !== null && live.schemaVersion >= state.expectedVersion) {
    const marker = businessUpdateMarker(live.schemaVersion, live.buildId)
    if (state.phase === "failed") {
      if (readPreviousAttempt() === marker || lastAutoRecoveredMarker === marker) { scheduleNextPoll(); return }
      lastAutoRecoveredMarker = marker
    }
    await applyLiveUpdate(live, state.phase === "updating" ? explicitRetryActive : false)
    return
  }
  if (state.phase === "updating" && deadlineStartedAt === null) armDeadline(false)
  scheduleNextPoll()
}

function startSchemaUpdate(expectedVersion: number, explicitRetry: boolean): void {
  if (!isCurrentBusinessDocument()) return
  clearWatchdog(); applying = false; explicitRetryActive = explicitRetry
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
    attempt += 1; retiring = false; retiringSchema = false; applying = false; explicitRetryActive = false; hiddenUpdateInFlight = false; lastAutoRecoveredMarker = null
    for (const owner of owners) if (!owner.registered) owners.delete(owner)
    clearWatchdog(); stopLoop()
  }
})

export function rememberBusinessUpdateAttempt(): void {
  if (!isCurrentBusinessDocument()) return
  const url = new URL(window.location.href)
  const marker = url.searchParams.get(BUSINESS_UPDATE_MARKER)
  if (!marker) return
  try { sessionStorage.setItem(ATTEMPT_KEY, marker) } catch {}
  const versionPart = marker.split(":", 1)[0]
  const parsed = /^\d+$/.test(versionPart) ? Number.parseInt(versionPart, 10) : NaN
  const satisfied = marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID)
    || marker === String(BUSINESS_SCHEMA_VERSION)
    || (Number.isSafeInteger(parsed) && parsed > 0 && parsed < BUSINESS_SCHEMA_VERSION)
  if (satisfied) {
    url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    try { window.history?.replaceState?.(window.history.state, "", `${url.pathname}${url.search}${url.hash}`) } catch {}
  }
}

export function requestBusinessSchemaUpdate(expectedVersion: number = BUSINESS_SCHEMA_VERSION): BusinessSchemaMismatch {
  const expected = Number.isSafeInteger(expectedVersion) && expectedVersion > 0 ? Math.max(BUSINESS_SCHEMA_VERSION, expectedVersion) : BUSINESS_SCHEMA_VERSION
  const error = new BusinessSchemaMismatch(expected)
  if (!isCurrentBusinessDocument()) return error
  const state = businessSchemaLifecycle.get()
  if (state.phase === "current") {
    if (retiring) { retiringSchema = true; void retireOwners(attempt, true).catch(() => undefined) }
    startSchemaUpdate(expected, false)
  } else {
    if (expected > state.expectedVersion) {
      businessSchemaLifecycle.setState(({ edgeReady: _e, ready: _r, ...rest }) => ({ ...rest, expectedVersion: expected }))
      if (state.phase === "updating") { armDeadline(true); if (!applying) { abortFetch(); void pollOnce() } }
    }
    if (retiring) { retiringSchema = true; void retireOwners(attempt, true).catch(() => undefined) }
  }
  return error
}

export function retryBusinessSchemaUpdate(): void {
  const state = businessSchemaLifecycle.get()
  if (isCurrentBusinessDocument() && state.phase === "failed") {
    lastAutoRecoveredMarker = null
    startSchemaUpdate(state.expectedVersion, true)
  }
}

export function reloadBusinessSchemaUpdate(): void {
  if (!isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase === "current") return
  void (async () => {
    const live = await fetchLiveVersion(currentOrigin(), VERSION_FETCH_TIMEOUT_MS)
    if (!isCurrentBusinessDocument()) return
    const latest = businessSchemaLifecycle.get()
    if (latest.phase === "current") return
    if (live !== null && live.schemaVersion < latest.expectedVersion) {
      attempt += 1; applying = false
      if (latest.edgeReady) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
      if (latest.phase === "updating") { ensureLoop(); armDeadline(true); scheduleNextPoll() }
      return
    }
    if (live === null && typeof navigator !== "undefined" && navigator.onLine === false) return
    if (live !== null && live.schemaVersion >= latest.expectedVersion) { await applyLiveUpdate(live, true); return }
    const currentAttempt = ++attempt
    applying = true; clearPoll(); clearDeadline(); deadlineStartedAt = null
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", edgeReady: true, ready: true }))
    try {
      await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      const url = new URL(window.location.href); url.searchParams.delete(BUSINESS_UPDATE_MARKER)
      const nextHref = businessUpdateUrl(url.href, latest.expectedVersion)
      const onStall = () => { if (currentAttempt === attempt && isCurrentBusinessDocument()) setFailedState(latest.expectedVersion) }
      if (nextHref && typeof window.location.replace === "function") {
        writeAttemptMarker(businessUpdateMarker(latest.expectedVersion)); window.location.replace(nextHref); armWatchdog(onStall, stopLoop); return
      }
      if (typeof window.location.reload === "function") { window.location.reload(); armWatchdog(onStall, stopLoop); return }
      setFailedState(latest.expectedVersion)
    } catch {
      if (currentAttempt === attempt && isCurrentBusinessDocument()) setFailedState(latest.expectedVersion)
    }
  })()
}

export function noteAvailableDocumentBuild(buildId: string): void {
  if (!isCurrentBusinessDocument() || !isValidWebBuildId(buildId) || buildId === WEB_BUILD_ID) return
  if (businessSchemaLifecycle.get().availableBuildId !== buildId) businessSchemaLifecycle.setState(state => ({ ...state, availableBuildId: buildId }))
}

export function maybeAutoUpdateHiddenDocument(): boolean {
  const state = businessSchemaLifecycle.get()
  if (hiddenUpdateInFlight || state.phase !== "current" || !state.availableBuildId || state.availableBuildId === WEB_BUILD_ID || !canAutoUpdateHidden()) return false
  const buildId = state.availableBuildId, marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, buildId)
  if (readPreviousAttempt() === marker) return false
  hiddenUpdateInFlight = true
  const currentAttempt = attempt
  void (async () => {
    let armed = false
    let cancelled = false
    const unsubscribeBlocker = subscribeAutoReloadBlockerChanges(() => { if (!canAutoUpdateHidden()) cancelled = true })
    try {
      await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      if (cancelled || currentAttempt !== attempt || businessSchemaLifecycle.get().phase !== "current" || !canAutoUpdateHidden()) return
      const nextHref = businessUpdateUrl(window.location.href, BUSINESS_SCHEMA_VERSION, buildId)
      if (!nextHref || typeof window.location.replace !== "function") return
      const previous = writeAttemptMarker(marker)
      try { window.location.replace(nextHref) } catch { restoreAttemptMarker(marker, previous); return }
      armed = true
      armWatchdog(
        () => { restoreAttemptMarker(marker, previous); hiddenUpdateInFlight = false },
        () => { hiddenUpdateInFlight = false; void retireOwners(currentAttempt, false).catch(() => undefined) },
      )
    } finally {
      unsubscribeBlocker()
      if (!armed) hiddenUpdateInFlight = false
    }
  })()
  return true
}

export function requestDocumentBuildUpdate(buildId: string): void {
  if (!isCurrentBusinessDocument() || !isValidWebBuildId(buildId) || buildId === WEB_BUILD_ID || businessSchemaLifecycle.get().phase !== "current") return
  const currentAttempt = ++attempt
  void (async () => {
    try {
      await withDeadline(retireOwners(currentAttempt, false), OWNER_RETIRE_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase !== "current") return
      await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase !== "current") return
      const nextHref = businessUpdateUrl(window.location.href, BUSINESS_SCHEMA_VERSION, buildId)
      if (!nextHref || typeof window.location.replace !== "function") return
      writeAttemptMarker(businessUpdateMarker(BUSINESS_SCHEMA_VERSION, buildId))
      window.location.replace(nextHref)
    } catch {}
  })()
}

export function discoverDocumentUpdate(): Promise<void> {
  if (!isCurrentBusinessDocument()) return Promise.resolve()
  if (discoverInFlight) return discoverInFlight
  const pending = (async () => {
    const live = await fetchLiveVersion(currentOrigin(), VERSION_FETCH_TIMEOUT_MS)
    if (!live || !isCurrentBusinessDocument()) return
    if (live.schemaVersion > BUSINESS_SCHEMA_VERSION) { requestBusinessSchemaUpdate(live.schemaVersion); return }
    if (live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID) {
      noteAvailableDocumentBuild(live.buildId); maybeAutoUpdateHiddenDocument()
    }
  })().finally(() => { if (discoverInFlight === pending) discoverInFlight = null })
  discoverInFlight = pending
  return pending
}

export async function reloadForLatestDocument(): Promise<void> {
  if (!isCurrentBusinessDocument()) { window.location.reload?.(); return }
  const startHref = window.location.href
  const live = await fetchLiveVersion(currentOrigin(), VERSION_FETCH_TIMEOUT_MS)
  if (!isCurrentBusinessDocument() || window.location.href !== startHref) return
  if (live && live.schemaVersion > BUSINESS_SCHEMA_VERSION) { requestBusinessSchemaUpdate(live.schemaVersion); return }
  if (live && live.buildId !== WEB_BUILD_ID && typeof window.location.replace === "function") {
    await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
    if (!isCurrentBusinessDocument() || window.location.href !== startHref) return
    const url = new URL(window.location.href); url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(url.href, live.schemaVersion, live.buildId)
    if (nextHref) {
      const marker = businessUpdateMarker(live.schemaVersion, live.buildId), previous = writeAttemptMarker(marker), currentAttempt = attempt
      try { window.location.replace(nextHref) } catch { restoreAttemptMarker(marker, previous); window.location.reload?.(); return }
      armWatchdog(() => restoreAttemptMarker(marker, previous), () => { void retireOwners(currentAttempt, false).catch(() => undefined) })
      return
    }
  }
  window.location.reload?.()
}
