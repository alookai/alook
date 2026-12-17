import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
import { BUSINESS_UPDATE_MARKER, CURRENT_DOCUMENT_REQUEST, WORKER_VERSION_PROBE, businessUpdateMarker, businessUpdateUrl, isCurrentBusinessDocument, probeBusinessIdentity, type BusinessDocumentIdentity } from "./service-worker/business-upgrade"
import { WEB_BUILD_ID } from "./web-build"

const WORKER_READY_DEADLINE_MS = 300_000
const UPDATING_POLL_INTERVAL_MS = 5_000
const FAILED_RECOVERY_POLL_INTERVAL_MS = 15_000
const PASSIVE_RECHECK_COOLDOWN_MS = 1_000
const VISIBILITY_RESUME_GRACE_MS = 5_000
const SW_OPERATION_TIMEOUT_MS = 10_000
const OWNER_RETIRE_TIMEOUT_MS = 30_000
const NAVIGATION_WATCHDOG_MS = 4_500
const LOCATION_REPLACE_WATCHDOG_MS = 4_500
const MANUAL_RELOAD_SW_TIMEOUT_MS = 1_500
const CHUNK_SW_PROBE_TIMEOUT_MS = 2_500
const CHUNK_LOAD_ERROR_PATTERN =
  /\bChunkLoadError\b|Loading (?:CSS )?chunk\b|Failed to load chunk\b|Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b/i

type UpdateState = {
  phase: "current" | "updating" | "failed"
  expectedVersion: number
  expectedBuildId?: string
  preparing?: true
  ready?: true
}

export const businessSchemaLifecycle = createStore<UpdateState>({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
const owners = new Set<Owner>()
const registrationRefreshes = new WeakMap<ServiceWorkerRegistration, { inFlight?: Promise<void>; lastAt: number }>()
let attempt = 0
let schemaRetirement = true
let retiring = false
let lastAutoRecoveredMarker: string | null = null
let cancelWatchdog = () => {}
let cancelActiveWait = () => {}
let stopFailedRecoveryPoller: (() => void) | null = null
const attemptKey = "alook:business-schema-update-attempt"

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden"
}

function addEventTargetListener(
  target: { addEventListener?: EventTarget["addEventListener"]; removeEventListener?: EventTarget["removeEventListener"] } | undefined,
  type: string,
  listener: EventListener,
  options?: AddEventListenerOptions,
): () => void {
  if (!target || typeof target.addEventListener !== "function" || typeof target.removeEventListener !== "function") {
    return () => {}
  }
  target.addEventListener(type, listener, options)
  return () => {
    target.removeEventListener?.(type, listener, options)
  }
}

export function refreshServiceWorkerRegistration(
  registration: ServiceWorkerRegistration,
  options?: { force?: boolean; timeoutMs?: number },
): Promise<void> {
  if (typeof registration.update !== "function") return Promise.resolve()
  const entry = registrationRefreshes.get(registration) ?? { lastAt: Number.NEGATIVE_INFINITY }
  registrationRefreshes.set(registration, entry)
  if (entry.inFlight) return entry.inFlight
  const now = Date.now()
  if (!options?.force && now >= entry.lastAt && now - entry.lastAt < PASSIVE_RECHECK_COOLDOWN_MS) {
    return Promise.resolve()
  }
  entry.lastAt = now
  const call = withDeadline(
    Promise.resolve(registration.update()).then(() => undefined),
    options?.timeoutMs ?? SW_OPERATION_TIMEOUT_MS,
  ).finally(() => {
    if (entry.inFlight === call) entry.inFlight = undefined
  })
  entry.inFlight = call
  return call
}

function clearNavigationWatchdog() {
  cancelWatchdog()
  cancelWatchdog = () => {}
}

function clearActiveWait() {
  cancelActiveWait()
  cancelActiveWait = () => {}
}

function clearFailedRecoveryPoller() {
  stopFailedRecoveryPoller?.()
  stopFailedRecoveryPoller = null
}

function startFailedRecoveryPoller() {
  if (stopFailedRecoveryPoller) return
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !isCurrentBusinessDocument()) return
  const container = navigator.serviceWorker
  if (!container) return

  let disposed = false
  let polling = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let watchedRegistration: ServiceWorkerRegistration | null = null
  let watchedInstalling: ServiceWorker | null = null
  let removeUpdateFound = () => {}
  let removeInstallingState = () => {}

  const clearPoll = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  const detachRegistration = () => {
    removeUpdateFound()
    removeUpdateFound = () => {}
    removeInstallingState()
    removeInstallingState = () => {}
    watchedInstalling = null
    watchedRegistration = null
  }

  const schedulePoll = () => {
    clearPoll()
    if (disposed || !isDocumentVisible() || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      void runPoll(true)
    }, FAILED_RECOVERY_POLL_INTERVAL_MS)
  }

  const probeAndRecover = async (registration: ServiceWorkerRegistration): Promise<boolean> => {
    if (disposed || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return false
    const waiting = registration.waiting
    if (waiting) {
      const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
      if (disposed || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return false
      if (waitingIdentity && waiting === registration.waiting && recoverBusinessSchemaUpdate(waitingIdentity)) {
        return true
      }
    }
    const worker = container.controller ?? registration.active
    if (!worker) return false
    const identity = await probeBusinessIdentity(worker, WORKER_VERSION_PROBE)
    if (disposed || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return false
    if (identity && worker === (container.controller ?? registration.active) && recoverBusinessSchemaUpdate(identity)) {
      return true
    }
    return false
  }

  const onRegistrationState = () => {
    void runPoll(false)
  }

  const attachInstalling = (registration: ServiceWorkerRegistration) => {
    if (watchedInstalling === (registration.installing ?? null)) return
    removeInstallingState()
    watchedInstalling = registration.installing ?? null
    removeInstallingState = addEventTargetListener(watchedInstalling ?? undefined, "statechange", onRegistrationState)
  }

  const attachRegistration = (registration: ServiceWorkerRegistration) => {
    if (watchedRegistration === registration) {
      attachInstalling(registration)
      return
    }
    detachRegistration()
    watchedRegistration = registration
    removeUpdateFound = addEventTargetListener(registration, "updatefound", () => {
      attachInstalling(registration)
      if (registration.waiting) onRegistrationState()
    })
    attachInstalling(registration)
  }

  const runPoll = async (refresh: boolean) => {
    if (disposed || polling || !isDocumentVisible() || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return
    clearPoll()
    polling = true
    try {
      const getRegistration = container.getRegistration
      if (typeof getRegistration !== "function") return
      const registration = await withDeadline(
        Promise.resolve(getRegistration.call(container)),
        SW_OPERATION_TIMEOUT_MS,
      ).catch(() => undefined)
      if (disposed || !registration || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return
      attachRegistration(registration)
      if (refresh) {
        await refreshServiceWorkerRegistration(registration).catch(() => undefined)
      }
      if (disposed || businessSchemaLifecycle.get().phase !== "failed" || !isCurrentBusinessDocument()) return
      await probeAndRecover(registration)
    } finally {
      polling = false
      if (!disposed && businessSchemaLifecycle.get().phase === "failed" && isDocumentVisible() && isCurrentBusinessDocument()) {
        schedulePoll()
      }
    }
  }

  const onVisibilityChange = () => {
    if (disposed) return
    if (!isDocumentVisible()) {
      clearPoll()
      return
    }
    void runPoll(true)
  }

  const onFocus = () => {
    if (disposed || !isDocumentVisible()) return
    void runPoll(true)
  }

  const onPageHide = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) {
      clearPoll()
      return
    }
    clearFailedRecoveryPoller()
  }

  const onPageShow = () => {
    if (disposed || !isDocumentVisible()) return
    void runPoll(true)
  }

  const removeControllerChange = addEventTargetListener(container, "controllerchange", onRegistrationState)
  const removeVisibilityChange = addEventTargetListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", onVisibilityChange)
  const removeFocus = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "focus", onFocus)
  const removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", onPageHide)
  const removePageShow = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pageshow", onPageShow)

  stopFailedRecoveryPoller = () => {
    disposed = true
    clearPoll()
    detachRegistration()
    removeControllerChange()
    removeVisibilityChange()
    removeFocus()
    removePageHide()
    removePageShow()
  }

  if (isDocumentVisible()) schedulePoll()
}

function failStalledNavigation(currentAttempt: number, expectedVersion: number) {
  if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
  const state = businessSchemaLifecycle.get()
  if (state.phase !== "updating") return
  businessSchemaLifecycle.setState(current => {
    const { ready: _ready, ...rest } = current
    return { ...rest, phase: "failed", expectedVersion: Math.max(expectedVersion, current.expectedVersion) }
  })
}

function armLocationReplaceWatchdog(currentAttempt: number, expectedVersion: number) {
  clearNavigationWatchdog()
  const onPageHide = () => { clearNavigationWatchdog() }
  const removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", onPageHide, { once: true })
  const timer = setTimeout(() => {
    clearNavigationWatchdog()
    failStalledNavigation(currentAttempt, expectedVersion)
  }, LOCATION_REPLACE_WATCHDOG_MS)
  cancelWatchdog = () => {
    clearTimeout(timer)
    removePageHide()
  }
}

function armNavigationWatchdog(currentAttempt: number, nextHref: string, expectedVersion: number) {
  clearNavigationWatchdog()
  const onPageHide = () => { clearNavigationWatchdog() }
  const removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", onPageHide, { once: true })
  const timer = setTimeout(() => {
    clearNavigationWatchdog()
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    const state = businessSchemaLifecycle.get()
    if (state.phase !== "updating") return
    try {
      if (typeof window.location.replace === "function") {
        window.location.replace(nextHref)
        armLocationReplaceWatchdog(currentAttempt, expectedVersion)
        return
      }
    } catch { }
    failStalledNavigation(currentAttempt, expectedVersion)
  }, NAVIGATION_WATCHDOG_MS)
  cancelWatchdog = () => {
    clearTimeout(timer)
    removePageHide()
  }
}

businessSchemaLifecycle.subscribe(() => {
  const phase = businessSchemaLifecycle.get().phase
  if (phase === "current") {
    attempt += 1
    retiring = false
    lastAutoRecoveredMarker = null
    for (const owner of owners) {
      if (!owner.registered) owners.delete(owner)
    }
    clearNavigationWatchdog()
    clearActiveWait()
    clearFailedRecoveryPoller()
    return
  }
  if (phase === "failed") {
    startFailedRecoveryPoller()
    return
  }
  clearFailedRecoveryPoller()
})

export class BusinessSchemaMismatch extends Error {
  constructor(public expectedVersion = BUSINESS_SCHEMA_VERSION as number, message = "This page needs an update") {
    super(message)
    this.name = "BusinessSchemaMismatch"
  }
}

function retireOwner(owner: Owner, currentAttempt: number): Promise<void> {
  if (!isCurrentBusinessDocument()) return Promise.resolve()
  const purpose = schemaRetirement ? "schema" : "build"
  if (owner.retired === "schema" || owner.retired === purpose) return Promise.resolve()
  if (owner.pending) return owner.pending
  if (owner.failure?.attempt === currentAttempt && owner.failure.purpose === purpose) return Promise.reject(owner.failure.error)
  let retirement: Promise<void>
  try { retirement = owner.retire(schemaRetirement) } catch (error) { retirement = Promise.reject(error) }
  owner.pending = Promise.resolve(retirement).then(() => {
    owner.retired = purpose
    if (!owner.registered && owner.retired === "schema") owners.delete(owner)
  }, error => {
    owner.failure = { attempt: currentAttempt, purpose, error }
    throw error
  }).finally(() => { owner.pending = undefined })
  return owner.pending
}

export function registerBusinessSchemaOwner(retire: (invalidatePersisted: boolean) => Promise<void>) {
  const owner: Owner = { retire, registered: true, retired: false }
  owners.add(owner)
  const state = businessSchemaLifecycle.get()
  if (isCurrentBusinessDocument() && state.phase !== "current" && retiring) void retireOwner(owner, attempt).catch(() => undefined)
  return () => {
    owner.registered = false
    if (owner.retired === "schema" || businessSchemaLifecycle.get().phase === "current") owners.delete(owner)
  }
}

async function retireOwners(currentAttempt: number) {
  retiring = true
  const state = businessSchemaLifecycle.get()
  if (state.preparing) {
    const { preparing: _preparing, ...retiringState } = state
    businessSchemaLifecycle.setState(() => retiringState)
  }
  while (isCurrentBusinessDocument() && [...owners].some(owner => !owner.retired || schemaRetirement && owner.retired !== "schema")) {
    await Promise.all([...owners].map(owner => retireOwner(owner, currentAttempt)))
  }
}

function isSatisfiedBusinessUpdateMarker(marker: string): boolean {
  if (marker === businessUpdateMarker(BUSINESS_SCHEMA_VERSION, WEB_BUILD_ID) || marker === String(BUSINESS_SCHEMA_VERSION)) {
    return true
  }
  const versionPart = marker.split(":", 1)[0]
  if (!/^\d+$/.test(versionPart)) return false
  const parsed = Number.parseInt(versionPart, 10)
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed < BUSINESS_SCHEMA_VERSION
}

export function rememberBusinessUpdateAttempt() {
  if (!isCurrentBusinessDocument()) return
  const url = new URL(window.location.href)
  const marker = url.searchParams.get(BUSINESS_UPDATE_MARKER)
  if (!marker) return
  try { sessionStorage.setItem(attemptKey, marker) } catch { }
  if (isSatisfiedBusinessUpdateMarker(marker)) {
    url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    try {
      window.history?.replaceState?.(window.history.state, "", `${url.pathname}${url.search}${url.hash}`)
    } catch { }
  }
}

export function requestBusinessSchemaUpdate(expectedVersion: number = BUSINESS_SCHEMA_VERSION) {
  const expected = Number.isSafeInteger(expectedVersion) && expectedVersion > 0 ? Math.max(BUSINESS_SCHEMA_VERSION, expectedVersion) : BUSINESS_SCHEMA_VERSION
  const error = new BusinessSchemaMismatch(expected)
  if (isCurrentBusinessDocument()) {
    schemaRetirement = true
    const state = businessSchemaLifecycle.get()
    if (state.phase === "current") void updateDocument(expected, false)
    else {
      if (expected > state.expectedVersion || state.preparing) {
        const { preparing: _preparing, ...retiringState } = state
        businessSchemaLifecycle.setState(() => ({ ...retiringState, expectedVersion: Math.max(expected, state.expectedVersion) }))
      }
      if (retiring) void retireOwners(attempt).catch(() => undefined)
    }
  }
  return error
}

export function requestDocumentBuildUpdate(buildId: string) {
  if (!isCurrentBusinessDocument() || buildId === WEB_BUILD_ID || !/^[a-zA-Z0-9_-]{1,128}$/.test(buildId)) return
  const state = businessSchemaLifecycle.get()
  if (state.phase === "current") void updateDocument(BUSINESS_SCHEMA_VERSION, false, buildId, false)
  else if (!schemaRetirement && state.expectedBuildId !== buildId) businessSchemaLifecycle.setState(() => ({ ...state, expectedBuildId: buildId }))
}

export function recoverBusinessSchemaUpdate(identity: BusinessDocumentIdentity): boolean {
  if (!isCurrentBusinessDocument()) return false
  const state = businessSchemaLifecycle.get()
  if (state.phase !== "failed") return false
  if (schemaRetirement) {
    if (identity.schemaVersion < state.expectedVersion) return false
  } else {
    if (identity.schemaVersion < state.expectedVersion || !identity.buildId || identity.buildId === WEB_BUILD_ID) return false
  }
  const marker = businessUpdateMarker(identity.schemaVersion, identity.buildId)
  if (lastAutoRecoveredMarker === marker) return false
  lastAutoRecoveredMarker = marker
  void updateDocument(
    Math.max(state.expectedVersion, identity.schemaVersion),
    false,
    identity.buildId ?? state.expectedBuildId,
    schemaRetirement,
  )
  return true
}

export function retryBusinessSchemaUpdate() {
  const state = businessSchemaLifecycle.get()
  if (isCurrentBusinessDocument() && state.phase === "failed") {
    lastAutoRecoveredMarker = null
    void updateDocument(state.expectedVersion, true, state.expectedBuildId, schemaRetirement)
  }
}

export function reloadBusinessSchemaUpdate() {
  const state = businessSchemaLifecycle.get()
  if (!isCurrentBusinessDocument() || state.phase === "current") return
  void forceReloadDocument(state.expectedVersion, state.expectedBuildId)
}

export function isChunkLoadError(error: unknown, depth = 0): boolean {
  if (depth > 3 || !error || typeof error !== "object") return false
  const { name, message, cause } = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (name === "ChunkLoadError") return true
  if (typeof message === "string" && CHUNK_LOAD_ERROR_PATTERN.test(message)) return true
  return cause !== undefined && cause !== error && isChunkLoadError(cause, depth + 1)
}

function isNewerWorkerIdentity(identity: BusinessDocumentIdentity): boolean {
  return identity.schemaVersion !== BUSINESS_SCHEMA_VERSION
    || (Boolean(identity.buildId) && identity.buildId !== WEB_BUILD_ID)
}

function hasAttemptedBusinessUpdate(marker: string): boolean {
  if (!isCurrentBusinessDocument()) return false
  try {
    if (sessionStorage.getItem(attemptKey) === marker) return true
  } catch { }
  try {
    return new URL(window.location.href).searchParams.get(BUSINESS_UPDATE_MARKER) === marker
  } catch {
    return false
  }
}

async function waitForInstallingWorker(registration: ServiceWorkerRegistration, timeoutMs: number): Promise<void> {
  if (registration.waiting) return
  const installing = registration.installing
  if (!installing || typeof installing.addEventListener !== "function") return
  await withDeadline(new Promise<void>(resolve => {
    const finish = () => {
      remove()
      resolve()
    }
    const onStateChange = () => {
      if (registration.waiting || installing.state === "installed" || installing.state === "activated" || installing.state === "redundant") {
        finish()
      }
    }
    const remove = addEventTargetListener(installing, "statechange", onStateChange)
    onStateChange()
  }), timeoutMs).catch(() => undefined)
}

async function probeRegistrationNewerIdentity(
  container: ServiceWorkerContainer,
  registration: ServiceWorkerRegistration,
): Promise<BusinessDocumentIdentity | null> {
  const waiting = registration.waiting
  if (waiting) {
    const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE, 1_500)
    if (waitingIdentity && waiting === registration.waiting && isNewerWorkerIdentity(waitingIdentity)) {
      return waitingIdentity
    }
  }
  const worker = container.controller ?? registration.active
  if (!worker) return null
  const identity = await probeBusinessIdentity(worker, WORKER_VERSION_PROBE, 1_500)
  if (identity && worker === (container.controller ?? registration.active) && isNewerWorkerIdentity(identity)) {
    return identity
  }
  return null
}

async function probeLatestWorkerIdentity(forceRefresh: boolean): Promise<BusinessDocumentIdentity | null> {
  if (!isCurrentBusinessDocument() || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null
  const container = navigator.serviceWorker
  if (!container || typeof container.getRegistration !== "function") return null
  const registration = await withDeadline(
    Promise.resolve(container.getRegistration()),
    CHUNK_SW_PROBE_TIMEOUT_MS,
  ).catch(() => undefined)
  if (!registration || !isCurrentBusinessDocument()) return null
  if (!forceRefresh) {
    const existing = await probeRegistrationNewerIdentity(container, registration)
    if (existing) return existing
  }
  await refreshServiceWorkerRegistration(registration, { force: true, timeoutMs: CHUNK_SW_PROBE_TIMEOUT_MS }).catch(() => undefined)
  if (!isCurrentBusinessDocument()) return null
  await waitForInstallingWorker(registration, CHUNK_SW_PROBE_TIMEOUT_MS)
  if (!isCurrentBusinessDocument()) return null
  return probeRegistrationNewerIdentity(container, registration)
}

export async function recoverChunkLoadErrorFromServiceWorker(): Promise<boolean> {
  if (!isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase !== "current") return false
  const identity = await probeLatestWorkerIdentity(false)
  if (!identity || !isCurrentBusinessDocument() || businessSchemaLifecycle.get().phase !== "current") return false
  if (identity.schemaVersion !== BUSINESS_SCHEMA_VERSION) {
    const expected = Math.max(BUSINESS_SCHEMA_VERSION, identity.schemaVersion)
    if (
      hasAttemptedBusinessUpdate(businessUpdateMarker(expected))
      || (identity.buildId ? hasAttemptedBusinessUpdate(businessUpdateMarker(expected, identity.buildId)) : false)
    ) {
      return false
    }
    requestBusinessSchemaUpdate(expected)
    return true
  }
  if (identity.buildId && identity.buildId !== WEB_BUILD_ID) {
    if (hasAttemptedBusinessUpdate(businessUpdateMarker(BUSINESS_SCHEMA_VERSION, identity.buildId))) return false
    requestDocumentBuildUpdate(identity.buildId)
    return true
  }
  return false
}

export async function reloadBusinessDocumentForLatestBuild(): Promise<void> {
  if (isCurrentBusinessDocument()) {
    const state = businessSchemaLifecycle.get()
    if (state.phase !== "current") {
      reloadBusinessSchemaUpdate()
      return
    }
    const identity = await probeLatestWorkerIdentity(true)
    if (identity && isCurrentBusinessDocument()) {
      if (identity.schemaVersion !== BUSINESS_SCHEMA_VERSION) {
        const expected = Math.max(BUSINESS_SCHEMA_VERSION, identity.schemaVersion)
        void updateDocument(expected, true, identity.buildId, true)
        return
      }
      if (identity.buildId && identity.buildId !== WEB_BUILD_ID) {
        void updateDocument(BUSINESS_SCHEMA_VERSION, true, identity.buildId, false)
        return
      }
    }
  }
  globalThis.location?.reload?.()
}

async function forceReloadDocument(expectedVersion: number, expectedBuildId?: string) {
  if (!isCurrentBusinessDocument()) return
  clearNavigationWatchdog()
  clearActiveWait()
  clearFailedRecoveryPoller()
  const currentAttempt = ++attempt
  businessSchemaLifecycle.setState(() => ({
    phase: "updating",
    expectedVersion,
    ...(expectedBuildId ? { expectedBuildId } : {}),
    ready: true as const,
  }))
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator && typeof navigator.serviceWorker?.getRegistration === "function") {
      const registration = await withDeadline(navigator.serviceWorker.getRegistration(), MANUAL_RELOAD_SW_TIMEOUT_MS).catch(() => undefined)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      if (registration && typeof registration.unregister === "function") {
        const worker = navigator.serviceWorker.controller ?? registration.active
        const identity = worker ? await probeBusinessIdentity(worker, WORKER_VERSION_PROBE, 500) : null
        if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
        if (!identity || identity.schemaVersion < expectedVersion || (Boolean(expectedBuildId) && identity.buildId !== expectedBuildId)) {
          await withDeadline(registration.unregister(), MANUAL_RELOAD_SW_TIMEOUT_MS).catch(() => undefined)
        }
      }
    }
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    const next = new URL(window.location.href)
    next.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(next.href, expectedVersion, expectedBuildId)
    if (nextHref && typeof window.location.replace === "function") {
      try { sessionStorage.setItem(attemptKey, businessUpdateMarker(expectedVersion, expectedBuildId)) } catch { }
      window.location.replace(nextHref)
      armLocationReplaceWatchdog(currentAttempt, expectedVersion)
      return
    }
    if (typeof window.location.reload === "function") {
      window.location.reload()
      armLocationReplaceWatchdog(currentAttempt, expectedVersion)
      return
    }
    failStalledNavigation(currentAttempt, expectedVersion)
  } catch {
    failStalledNavigation(currentAttempt, expectedVersion)
  }
}

async function updateDocument(expectedVersion: number, explicitRetry: boolean, expectedBuildId?: string, invalidatePersisted = true) {
  if (!isCurrentBusinessDocument()) return
  clearNavigationWatchdog()
  clearActiveWait()
  clearFailedRecoveryPoller()
  const currentAttempt = ++attempt
  schemaRetirement = invalidatePersisted
  retiring = false
  let failedMarker: string | null = null
  businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion, ...(expectedBuildId ? { expectedBuildId } : {}), ...(!invalidatePersisted ? { preparing: true as const } : {}) }))
  try {
    const marker = new URL(window.location.href).searchParams.get(BUSINESS_UPDATE_MARKER)
    let previous: string | null = marker
    try { previous = sessionStorage.getItem(attemptKey) ?? marker } catch { }
    expectedVersion = businessSchemaLifecycle.get().expectedVersion
    expectedBuildId = businessSchemaLifecycle.get().expectedBuildId
    const targetMarker = businessUpdateMarker(expectedVersion, expectedBuildId)
    if (!explicitRetry && previous === targetMarker) {
      failedMarker = targetMarker
      throw new BusinessSchemaMismatch(expectedVersion)
    }
    if (!("serviceWorker" in navigator)) {
      await withDeadline(retireOwners(currentAttempt), OWNER_RETIRE_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion, ...(expectedBuildId ? { expectedBuildId } : {}), ready: true as const }))
      const url = new URL(window.location.href)
      if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
      const next = businessUpdateUrl(url.href, expectedVersion, expectedBuildId)
      if (!next) throw new BusinessSchemaMismatch(expectedVersion)
      try { sessionStorage.setItem(attemptKey, businessUpdateMarker(expectedVersion, expectedBuildId)) } catch { }
      window.location.replace(next)
      armLocationReplaceWatchdog(currentAttempt, expectedVersion)
      return
    }
    let registration = await withDeadline(navigator.serviceWorker.getRegistration(), SW_OPERATION_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    registration ??= await withDeadline(navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }), SW_OPERATION_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    await refreshServiceWorkerRegistration(registration, { force: true, timeoutMs: SW_OPERATION_TIMEOUT_MS })
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    registration.waiting?.postMessage({ type: "SKIP_WAITING" })
    let current = await currentWorker(registration)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    failedMarker = businessUpdateMarker(current.version, current.buildId)
    await withDeadline(retireOwners(currentAttempt), OWNER_RETIRE_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    while (current.version < businessSchemaLifecycle.get().expectedVersion
      || current.worker !== (navigator.serviceWorker.controller ?? registration.active)) {
      failedMarker = null
      current = await currentWorker(registration)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      failedMarker = businessUpdateMarker(current.version, current.buildId)
      await withDeadline(retireOwners(currentAttempt), OWNER_RETIRE_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    }
    expectedVersion = current.version
    expectedBuildId = current.buildId
    businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion, ...(expectedBuildId ? { expectedBuildId } : {}), ready: true as const }))
    const next = new URL(window.location.href)
    if (explicitRetry) next.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(next.href, expectedVersion, expectedBuildId)
    if (!nextHref) throw new BusinessSchemaMismatch(expectedVersion)
    try { sessionStorage.setItem(attemptKey, businessUpdateMarker(expectedVersion, expectedBuildId)) } catch { }
    const channel = new MessageChannel()
    const navigated = await withDeadline(new Promise<boolean>((resolve) => {
      channel.port1.onmessage = event => {
        channel.port1.close()
        channel.port2.close()
        resolve(event.data?.navigating === true)
      }
      current.worker.postMessage({ type: CURRENT_DOCUMENT_REQUEST, schemaVersion: expectedVersion, ...(expectedBuildId ? { buildId: expectedBuildId } : {}), explicitRetry }, [channel.port2])
    }), SW_OPERATION_TIMEOUT_MS).catch(() => false).finally(() => { channel.port1.close(); channel.port2.close() })
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    if (navigated) {
      armNavigationWatchdog(currentAttempt, nextHref, expectedVersion)
      return
    }
    if (typeof registration.unregister === "function") {
      await withDeadline(registration.unregister(), 5_000).catch(() => undefined)
    }
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    if (typeof window.location.replace === "function") {
      window.location.replace(nextHref)
      armLocationReplaceWatchdog(currentAttempt, expectedVersion)
      return
    }
    throw new BusinessSchemaMismatch(expectedVersion)
  } catch {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) {
      if (failedMarker) lastAutoRecoveredMarker = failedMarker
      businessSchemaLifecycle.setState(state => {
        const { ready: _ready, ...rest } = state
        return { ...rest, phase: "failed", expectedVersion: Math.max(expectedVersion, state.expectedVersion) }
      })
    }
  } finally {
    if (currentAttempt === attempt && !isCurrentBusinessDocument()) businessSchemaLifecycle.setState(() => ({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION }))
  }
}

async function currentWorker(registration: ServiceWorkerRegistration): Promise<{ worker: ServiceWorker; version: number; buildId?: string }> {
  return new Promise((resolve, reject) => {
    let checking = false
    let pending = false
    let finished = false
    let installing: ServiceWorker | null = null
    let remainingDeadlineMs = WORKER_READY_DEADLINE_MS
    let deadlineStartedAt: number | null = null
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    let removeInstallingState = () => {}

    const clearDeadline = () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer)
        deadlineTimer = undefined
      }
    }

    const clearPoll = () => {
      if (pollTimer !== undefined) {
        clearTimeout(pollTimer)
        pollTimer = undefined
      }
    }

    const pauseTimers = () => {
      clearPoll()
      if (deadlineStartedAt !== null) {
        remainingDeadlineMs = Math.max(0, remainingDeadlineMs - Math.max(0, Date.now() - deadlineStartedAt))
        deadlineStartedAt = null
      }
      clearDeadline()
    }

    let removeControllerChange = () => {}
    let removeUpdateFound = () => {}
    let removeVisibilityChange = () => {}
    let removeFocus = () => {}
    let removePageHide = () => {}

    const cleanup = () => {
      if (finished) return
      finished = true
      clearPoll()
      clearDeadline()
      deadlineStartedAt = null
      removeControllerChange()
      removeUpdateFound()
      removeInstallingState()
      removeVisibilityChange()
      removeFocus()
      removePageHide()
      cancelActiveWait = () => {}
    }

    const armDeadline = (minGraceMs = 0) => {
      clearDeadline()
      if (finished || !isDocumentVisible()) return
      const delay = Math.max(remainingDeadlineMs, minGraceMs)
      remainingDeadlineMs = delay
      deadlineStartedAt = Date.now()
      deadlineTimer = setTimeout(() => {
        cleanup()
        reject(new Error("Update unavailable"))
      }, delay)
    }

    const schedulePoll = () => {
      clearPoll()
      if (finished || !isDocumentVisible()) return
      pollTimer = setTimeout(() => {
        pollTimer = undefined
        void pollUpdate()
      }, UPDATING_POLL_INTERVAL_MS)
    }

    const check = async () => {
      if (finished) return
      if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
      if (checking) { pending = true; return }
      checking = true
      do {
        pending = false
        registration.waiting?.postMessage({ type: "SKIP_WAITING" })
        const worker = navigator.serviceWorker.controller ?? registration.active
        const identity = worker ? await probeBusinessIdentity(worker, WORKER_VERSION_PROBE) : null
        if (finished) return
        if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
        if (worker && identity !== null && identity.schemaVersion >= businessSchemaLifecycle.get().expectedVersion
          && (schemaRetirement || !!identity.buildId && identity.buildId !== WEB_BUILD_ID)
          && worker === (navigator.serviceWorker.controller ?? registration.active)) {
          cleanup(); resolve({ worker, version: identity.schemaVersion, ...(identity.buildId ? { buildId: identity.buildId } : {}) }); return
        }
      } while (pending)
      checking = false
    }

    const pollUpdate = async () => {
      if (finished || !isDocumentVisible()) return
      if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
      clearPoll()
      await refreshServiceWorkerRegistration(registration).catch(() => undefined)
      if (finished) return
      await check()
      if (!finished && isDocumentVisible()) schedulePoll()
    }

    const handleCheck = () => { void check() }
    const watchInstalling = () => {
      removeInstallingState()
      installing = registration.installing
      removeInstallingState = addEventTargetListener(installing ?? undefined, "statechange", handleCheck)
      void check()
    }

    const onVisibilityChange = () => {
      if (finished) return
      if (!isDocumentVisible()) {
        pauseTimers()
        return
      }
      if (deadlineStartedAt === null) armDeadline(VISIBILITY_RESUME_GRACE_MS)
      void pollUpdate()
    }

    const onFocus = () => {
      if (finished || !isDocumentVisible()) return
      if (deadlineStartedAt === null) armDeadline(VISIBILITY_RESUME_GRACE_MS)
      void pollUpdate()
    }

    cancelActiveWait = () => {
      cleanup()
      reject(new Error("Update superseded"))
    }

    removeControllerChange = addEventTargetListener(navigator.serviceWorker, "controllerchange", handleCheck)
    removeUpdateFound = addEventTargetListener(registration, "updatefound", watchInstalling)
    removeVisibilityChange = addEventTargetListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", onVisibilityChange)
    removeFocus = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "focus", onFocus)
    removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", pauseTimers)

    watchInstalling()
    if (!finished && isDocumentVisible()) {
      armDeadline()
      schedulePoll()
    }
  })
}

async function withDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Update unavailable")), milliseconds) })]) }
  finally { clearTimeout(timer) }
}
