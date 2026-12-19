import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
import {
  BUSINESS_UPDATE_MARKER, businessUpdateMarker, businessUpdateUrl, fetchLiveVersion,
  isChunkLoadError, isCurrentBusinessDocument, isValidWebBuildId,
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
const SW_UNREGISTER_TIMEOUT_MS = 1_500
const NAVIGATION_WATCHDOG_MS = 4_500
const UNFOCUSED_AUTO_UPDATE_DELAY_MS = 60_000
const ATTEMPT_KEY = "alook:business-schema-update-attempt"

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
    if (next && next !== current) businessSchemaLifecycle.setState(state => ({ ...state, latestDaemonVersion: next }))
  }
  return live
}

type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
const owners = new Set<Owner>()
let attempt = 0, pollToken = 0, retiring = false, retiringSchema = false, loopActive = false, applying = false, explicitRetryActive = false, autoUpdateInFlight = false, manualReloadInFlight = false
let lastAutoRecoveredMarker: string | null = null
let discoverInFlight: Promise<LiveWebVersion | null> | null = null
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
const hasDocumentFocus = () => typeof document === "undefined" || typeof document.hasFocus !== "function" || document.hasFocus()
const currentOrigin = () => new URL(window.location.href).origin
type AutoUpdateMode = "hidden" | "unfocused" | "foreground"
const canAutoUpdateForMode = (mode: AutoUpdateMode) => isCurrentBusinessDocument()
  && isDocumentCleanForAutoUpdate()
  && (mode === "foreground" || (mode === "unfocused" ? (!isVisible() || !hasDocumentFocus()) : !isVisible()))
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

async function unregisterServiceWorker(timeoutMs = SW_UNREGISTER_TIMEOUT_MS): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return false
    const sw = navigator.serviceWorker
    if (!sw || typeof sw.getRegistration !== "function") return false
    const registration = await withDeadline(Promise.resolve(sw.getRegistration()), timeoutMs).catch(() => undefined)
    if (registration && typeof registration.unregister === "function") {
      return Boolean(await withDeadline(Promise.resolve(registration.unregister()), timeoutMs).catch(() => false))
    }
  } catch {}
  return false
}

function reregisterServiceWorker(): void {
  try {
    const sw = typeof navigator !== "undefined" && "serviceWorker" in navigator ? navigator.serviceWorker : undefined
    if (sw && typeof sw.register === "function") void Promise.resolve(sw.register("/sw.js", { scope: "/", updateViaCache: "none" })).catch(() => undefined)
  } catch {}
}

const clearPoll = () => { if (pollTimer !== undefined) { clearTimeout(pollTimer); pollTimer = undefined } }
const clearDeadline = () => { if (deadlineTimer !== undefined) { clearTimeout(deadlineTimer); deadlineTimer = undefined } }
const abortFetch = () => { pollToken += 1; inFlightController?.abort(); inFlightController = null }
const clearWatchdog = () => { cancelWatchdog(); cancelWatchdog = () => {} }
const stopLoop = () => { loopActive = false; deadlineStartedAt = null; clearPoll(); clearDeadline(); abortFetch(); removeLoopListeners(); removeLoopListeners = () => {} }
const pauseLoop = () => {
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
    const unregistered = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) { if (unregistered) reregisterServiceWorker(); return }
    if (live.schemaVersion < businessSchemaLifecycle.get().expectedVersion) { if (unregistered) reregisterServiceWorker(); resumePollingForEscalation(); return }
    const url = new URL(window.location.href)
    if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(url.href, live.schemaVersion, live.buildId)
    if (!nextHref || typeof window.location.replace !== "function") { if (unregistered) reregisterServiceWorker(); setFailedState(live.schemaVersion); return }
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "updating", expectedVersion: Math.max(current.expectedVersion, live.schemaVersion), edgeReady: true, ready: true }))
    writeAttemptMarker(marker)
    window.location.replace(nextHref)
    armWatchdog(() => { if (currentAttempt === attempt && isCurrentBusinessDocument()) { if (unregistered) reregisterServiceWorker(); lastAutoRecoveredMarker = marker; setFailedState(live.schemaVersion) } }, stopLoop)
  } catch {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) { lastAutoRecoveredMarker = marker; setFailedState(live.schemaVersion) }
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
    attempt += 1; retiring = false; retiringSchema = false; applying = false; explicitRetryActive = false; autoUpdateInFlight = false; manualReloadInFlight = false; lastAutoRecoveredMarker = null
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
      if (state.phase === "updating") { armDeadline(true); if (!applying) void pollOnce() }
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
  if (manualReloadInFlight || !isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase === "current") return
  manualReloadInFlight = true
  void (async () => {
    try {
      const live = await readLiveVersion()
      if (!isCurrentBusinessDocument()) return
      const latest = businessSchemaLifecycle.get()
      if (latest.phase === "current") return
      if (live !== null && live.schemaVersion >= latest.expectedVersion) { await applyLiveUpdate(live, true); return }
      if (live !== null && live.schemaVersion < latest.expectedVersion) {
        attempt += 1; applying = false
        if (latest.edgeReady) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
        if (latest.phase === "updating") { ensureLoop(); armDeadline(true); scheduleNextPoll() }
        return
      }
      if (latest.edgeReady && !applying) businessSchemaLifecycle.setState(({ edgeReady: _e, ...rest }) => rest)
      if (latest.phase === "updating" && !applying) { ensureLoop(); armDeadline(false); scheduleNextPoll() }
    } finally {
      manualReloadInFlight = false
    }
  })()
}

export function noteAvailableDocumentBuild(buildId: string): void {
  if (!isCurrentBusinessDocument() || !isValidWebBuildId(buildId) || buildId === WEB_BUILD_ID) return
  if (businessSchemaLifecycle.get().availableBuildId !== buildId) businessSchemaLifecycle.setState(state => ({ ...state, availableBuildId: buildId }))
}

function maybeAutoUpdateDocument(mode: AutoUpdateMode): boolean {
  const state = businessSchemaLifecycle.get()
  if (autoUpdateInFlight || state.phase !== "current" || !state.availableBuildId || state.availableBuildId === WEB_BUILD_ID || !canAutoUpdateForMode(mode)) return false
  const buildId = state.availableBuildId, marker = businessUpdateMarker(BUSINESS_SCHEMA_VERSION, buildId)
  if (readPreviousAttempt() === marker) return false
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
      : mode === "unfocused" ? addListener(typeof window !== "undefined" ? window : undefined, "focus", onCancelCheck) : () => {}
    try {
      unregistered = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      if (cancelled || currentAttempt !== attempt || businessSchemaLifecycle.get().phase !== "current" || !canAutoUpdateForMode(mode) || window.location.href !== startHref) {
        if (unregistered) reregisterServiceWorker(); return
      }
      const previous = writeAttemptMarker(marker)
      try { window.location.replace(nextHref) } catch {
        restoreAttemptMarker(marker, previous); if (unregistered) reregisterServiceWorker(); return
      }
      armed = true
      armWatchdog(
        () => { restoreAttemptMarker(marker, previous); autoUpdateInFlight = false; if (unregistered) reregisterServiceWorker() },
        () => { autoUpdateInFlight = false; void retireOwners(currentAttempt, false).catch(() => undefined) },
      )
    } finally { unsubBlocker(); unsubMode(); if (!armed) autoUpdateInFlight = false }
  })()
  return true
}

export const maybeAutoUpdateHiddenDocument = (): boolean => maybeAutoUpdateDocument("hidden")

export function attachDocumentUpdateSignals(onFocusCheck: () => void): { scheduleUnfocusedUpdate: () => void; clearUnfocusedTimer: () => void; dispose: () => void } {
  let disposed = false, blurredAt: number | null = isVisible() && !hasDocumentFocus() ? Date.now() : null, blurTimer: ReturnType<typeof setTimeout> | undefined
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
  const unsubs = [
    addListener(typeof window !== "undefined" ? window : undefined, "focus", onFocus),
    addListener(typeof window !== "undefined" ? window : undefined, "blur", onBlur),
    addListener(typeof window !== "undefined" ? window : undefined, "error", event => { const e = event as ErrorEvent; onChunkError(e.error ?? e) }),
    addListener(typeof window !== "undefined" ? window : undefined, "unhandledrejection", event => { onChunkError((event as PromiseRejectionEvent).reason) }),
  ]
  return {
    scheduleUnfocusedUpdate,
    clearUnfocusedTimer: () => { blurredAt = null; clearUnfocusedTimer() },
    dispose: () => { disposed = true; clearUnfocusedTimer(); for (const unsub of unsubs) unsub() },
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
        if (live.buildId !== WEB_BUILD_ID) { noteAvailableDocumentBuild(live.buildId); maybeAutoUpdateDocument("hidden") }
        else if (businessSchemaLifecycle.get().availableBuildId) businessSchemaLifecycle.setState(({ availableBuildId: _a, ...rest }) => rest)
      }
      return live
    })().finally(() => { if (discoverInFlight === pending) discoverInFlight = null })
    discoverInFlight = pending
  }
  return pending.then(live => {
    if (options?.reloadIfClean && live && live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID) maybeAutoUpdateDocument("foreground")
  })
}

export async function reloadForLatestDocument(): Promise<void> {
  if (!isCurrentBusinessDocument()) { window.location.reload?.(); return }
  const startHref = window.location.href
  const live = await readLiveVersion()
  if (!isCurrentBusinessDocument() || window.location.href !== startHref) return
  if (live && live.schemaVersion > BUSINESS_SCHEMA_VERSION) { requestBusinessSchemaUpdate(live.schemaVersion); return }
  if (live && live.schemaVersion === BUSINESS_SCHEMA_VERSION && live.buildId !== WEB_BUILD_ID && typeof window.location.replace === "function") {
    const url = new URL(startHref); url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(url.href, live.schemaVersion, live.buildId)
    if (nextHref) {
      const unregistered = await unregisterServiceWorker(SW_UNREGISTER_TIMEOUT_MS)
      if (!isCurrentBusinessDocument() || window.location.href !== startHref) { if (unregistered) reregisterServiceWorker(); return }
      const marker = businessUpdateMarker(live.schemaVersion, live.buildId), previous = writeAttemptMarker(marker), currentAttempt = attempt
      try { window.location.replace(nextHref) } catch {
        restoreAttemptMarker(marker, previous); if (unregistered) reregisterServiceWorker(); window.location.reload?.(); return
      }
      armWatchdog(
        () => { restoreAttemptMarker(marker, previous); if (unregistered) reregisterServiceWorker() },
        () => { void retireOwners(currentAttempt, false).catch(() => undefined) },
      )
      return
    }
  }
  window.location.reload?.()
}
