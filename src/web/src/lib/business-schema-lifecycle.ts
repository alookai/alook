import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
import { BUSINESS_UPDATE_MARKER, CURRENT_DOCUMENT_REQUEST, WORKER_VERSION_PROBE, businessUpdateMarker, businessUpdateUrl, isCurrentBusinessDocument, probeBusinessIdentity, type BusinessDocumentIdentity } from "./service-worker/business-upgrade"
import { isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe, subscribeAutoReloadBlockerChanges } from "./service-worker/auto-reload-guard"
import { addEventTargetListener, captureDocumentRoute, restoreAttemptMarker, runDiscoverDocumentUpdate, runReloadForLatestDocument, tryGuardedCanonicalUnregister, withDeadline, writeAttemptMarker, type RecoveryHooks } from "./service-worker/document-recovery"
import { isChunkLoadError, isValidWebBuildId } from "./service-worker/document-update-probe"
import { createFailedRecoveryPoller } from "./service-worker/failed-recovery-poller"
import { WEB_BUILD_ID } from "./web-build"

const WORKER_READY_DEADLINE_MS = 300_000
const PASSIVE_HIDDEN_READY_DEADLINE_MS = 10_000
const UPDATING_POLL_INTERVAL_MS = 5_000
const FAILED_RECOVERY_POLL_INTERVAL_MS = 15_000
const PASSIVE_RECHECK_COOLDOWN_MS = 1_000
const VISIBILITY_RESUME_GRACE_MS = 5_000
const SW_OPERATION_TIMEOUT_MS = 10_000
const CANONICAL_DOCUMENT_PROBE_TIMEOUT_MS = 5_000
const OWNER_RETIRE_TIMEOUT_MS = 30_000
const NAVIGATION_WATCHDOG_MS = 4_500
const LOCATION_REPLACE_WATCHDOG_MS = 4_500
const MANUAL_RELOAD_SW_TIMEOUT_MS = 1_500

export { isChunkLoadError, isDocumentCleanForAutoUpdate, notifyAutoReloadBlockerChanged, registerAutoReloadBlocker, registerAutoReloadCleanlinessProbe }

type UpdateState = {
  phase: "current" | "updating" | "failed"
  expectedVersion: number
  expectedBuildId?: string
  availableBuildId?: string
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
let lastLifecyclePhase: UpdateState["phase"] = "current"
const attemptKey = "alook:business-schema-update-attempt"

class PassiveUpdateCancelledError extends Error {
  constructor(public readonly escalatedSchemaVersion: number | null = null) {
    super("Passive hidden document update cancelled")
    this.name = "PassiveUpdateCancelledError"
  }
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden"
}

function canAutoUpdateHiddenDocument(): boolean {
  return typeof document !== "undefined"
    && document.visibilityState === "hidden"
    && isCurrentBusinessDocument()
    && isDocumentCleanForAutoUpdate()
}

function restoreCurrentPhasePreservingAvailable() {
  businessSchemaLifecycle.setState((current) => ({
    phase: "current",
    expectedVersion: BUSINESS_SCHEMA_VERSION,
    ...(current.availableBuildId && current.availableBuildId !== WEB_BUILD_ID
      ? { availableBuildId: current.availableBuildId }
      : {}),
  }))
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
  stopFailedRecoveryPoller = createFailedRecoveryPoller({
    pollIntervalMs: FAILED_RECOVERY_POLL_INTERVAL_MS,
    swOperationTimeoutMs: SW_OPERATION_TIMEOUT_MS,
    isDocumentVisible,
    isFailedPhase: () => businessSchemaLifecycle.get().phase === "failed",
    refreshRegistration: (registration) => refreshServiceWorkerRegistration(registration),
    recover: recoverBusinessSchemaUpdate,
    onStop: clearFailedRecoveryPoller,
  })
}

type WatchdogOptions = {
  deferred?: boolean
  marker?: string
  previousMarker?: string | null
  restoreCurrentOnFail?: boolean
  boundRoute?: string | null
}

function failStalledNavigation(currentAttempt: number, expectedVersion: number, passiveHiddenOnly = false, options?: WatchdogOptions) {
  if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
  const state = businessSchemaLifecycle.get()
  if (state.phase !== "updating") return
  if ((passiveHiddenOnly || options?.restoreCurrentOnFail) && !schemaRetirement) {
    restoreAttemptMarker(attemptKey, options?.marker, options?.previousMarker)
    restoreCurrentPhasePreservingAvailable()
    return
  }
  businessSchemaLifecycle.setState(current => {
    const { ready: _ready, ...rest } = current
    return { ...rest, phase: "failed", expectedVersion: Math.max(expectedVersion, current.expectedVersion) }
  })
}

function armLocationReplaceWatchdog(currentAttempt: number, expectedVersion: number, passiveHiddenOnly = false, options?: WatchdogOptions) {
  clearNavigationWatchdog()
  const onPageHide = () => {
    clearNavigationWatchdog()
    if (options?.deferred && currentAttempt === attempt && (!options.boundRoute || schemaRetirement || captureDocumentRoute() === options.boundRoute)) {
      void retireOwners(currentAttempt).catch(() => undefined)
    }
  }
  const removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", onPageHide, { once: true })
  const timer = setTimeout(() => {
    clearNavigationWatchdog()
    failStalledNavigation(currentAttempt, expectedVersion, passiveHiddenOnly, options)
  }, LOCATION_REPLACE_WATCHDOG_MS)
  cancelWatchdog = () => { clearTimeout(timer); removePageHide() }
}

function armNavigationWatchdog(currentAttempt: number, nextHref: string, expectedVersion: number, passiveHiddenOnly = false, options?: WatchdogOptions) {
  clearNavigationWatchdog()
  const onPageHide = () => {
    clearNavigationWatchdog()
    if (options?.deferred && currentAttempt === attempt && (!options.boundRoute || schemaRetirement || captureDocumentRoute() === options.boundRoute)) {
      void retireOwners(currentAttempt).catch(() => undefined)
    }
  }
  const removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", onPageHide, { once: true })
  const timer = setTimeout(() => {
    clearNavigationWatchdog()
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    const state = businessSchemaLifecycle.get()
    if (state.phase !== "updating") return
    if (options?.boundRoute && !schemaRetirement && captureDocumentRoute() !== options.boundRoute) {
      restoreAttemptMarker(attemptKey, options.marker, options.previousMarker)
      restoreCurrentPhasePreservingAvailable()
      return
    }
    if (passiveHiddenOnly && !schemaRetirement && !canAutoUpdateHiddenDocument()) {
      restoreAttemptMarker(attemptKey, options?.marker, options?.previousMarker)
      restoreCurrentPhasePreservingAvailable()
      return
    }
    try {
      if (typeof window.location.replace === "function") {
        window.location.replace(nextHref)
        armLocationReplaceWatchdog(currentAttempt, expectedVersion, passiveHiddenOnly, options)
        return
      }
    } catch { }
    failStalledNavigation(currentAttempt, expectedVersion, passiveHiddenOnly, options)
  }, NAVIGATION_WATCHDOG_MS)
  cancelWatchdog = () => { clearTimeout(timer); removePageHide() }
}

businessSchemaLifecycle.subscribe(() => {
  const phase = businessSchemaLifecycle.get().phase
  const previousPhase = lastLifecyclePhase
  lastLifecyclePhase = phase
  if (phase === "current") {
    if (previousPhase !== "current") {
      attempt += 1
      schemaRetirement = true
      retiring = false
      lastAutoRecoveredMarker = null
      for (const owner of owners) {
        if (!owner.registered) owners.delete(owner)
      }
      clearNavigationWatchdog()
      clearActiveWait()
      clearFailedRecoveryPoller()
    }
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

export function noteAvailableDocumentBuild(buildId: string) {
  if (!isCurrentBusinessDocument() || !isValidWebBuildId(buildId) || buildId === WEB_BUILD_ID) return
  if (businessSchemaLifecycle.get().availableBuildId === buildId) return
  businessSchemaLifecycle.setState(state => ({ ...state, availableBuildId: buildId }))
}

export function maybeAutoUpdateHiddenDocument(): boolean {
  const state = businessSchemaLifecycle.get()
  if (state.phase !== "current" || !state.availableBuildId || state.availableBuildId === WEB_BUILD_ID) return false
  if (!canAutoUpdateHiddenDocument()) return false
  requestDocumentBuildUpdate(state.availableBuildId, { passiveHiddenOnly: true })
  return true
}

const recoveryHooks: RecoveryHooks = {
  attemptKey,
  swOperationTimeoutMs: SW_OPERATION_TIMEOUT_MS,
  manualReloadSwTimeoutMs: MANUAL_RELOAD_SW_TIMEOUT_MS,
  canonicalProbeTimeoutMs: CANONICAL_DOCUMENT_PROBE_TIMEOUT_MS,
  refreshRegistration: (registration, options) => refreshServiceWorkerRegistration(registration, options),
  onSchemaUpdate: (schemaVersion) => { requestBusinessSchemaUpdate(schemaVersion) },
  onAvailableBuild: noteAvailableDocumentBuild,
  onExplicitBuildReload: (buildId, options) => {
    requestDocumentBuildUpdate(buildId, {
      explicitRetry: true,
      alreadyRefreshed: options?.alreadyRefreshed,
      boundRoute: options?.boundRoute,
    })
  },
}

export function discoverDocumentUpdate(): Promise<void> {
  return runDiscoverDocumentUpdate(recoveryHooks)
}

export function reloadForLatestDocument(): Promise<void> {
  return runReloadForLatestDocument(recoveryHooks)
}

export function requestDocumentBuildUpdate(
  buildId: string,
  options?: { explicitRetry?: boolean; passiveHiddenOnly?: boolean; alreadyRefreshed?: boolean; boundRoute?: string | null },
) {
  if (!isCurrentBusinessDocument() || buildId === WEB_BUILD_ID || !isValidWebBuildId(buildId)) return
  const passiveHiddenOnly = Boolean(options?.passiveHiddenOnly)
  if (passiveHiddenOnly && !canAutoUpdateHiddenDocument()) return
  const explicitRetry = Boolean(options?.explicitRetry) && !passiveHiddenOnly
  const mode = passiveHiddenOnly
    ? { passiveHiddenOnly: true, deferRetirement: true, requireProbe: false, alreadyRefreshed: false, boundRoute: null }
    : explicitRetry
      ? {
          passiveHiddenOnly: false,
          deferRetirement: true,
          requireProbe: true,
          alreadyRefreshed: Boolean(options?.alreadyRefreshed),
          boundRoute: options?.boundRoute ?? captureDocumentRoute(),
        }
      : undefined
  const state = businessSchemaLifecycle.get()
  if (state.phase === "current") void updateDocument(BUSINESS_SCHEMA_VERSION, explicitRetry, buildId, false, mode)
  else if (explicitRetry && !schemaRetirement) void updateDocument(BUSINESS_SCHEMA_VERSION, true, buildId, false, mode)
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
  if (!schemaRetirement && state.expectedVersion <= BUSINESS_SCHEMA_VERSION) {
    void reloadForLatestDocument()
    return
  }
  void forceReloadDocument(state.expectedVersion, state.expectedBuildId)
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

type SameSchemaUpdateMode = {
  passiveHiddenOnly: boolean
  deferRetirement: boolean
  requireProbe: boolean
  alreadyRefreshed: boolean
  boundRoute: string | null
}

async function updateDocument(expectedVersion: number, explicitRetry: boolean, expectedBuildId?: string, invalidatePersisted = true, mode?: SameSchemaUpdateMode) {
  const passiveHiddenOnly = Boolean(mode?.passiveHiddenOnly)
  const deferRetirement = Boolean(mode?.deferRetirement)
  const requireProbe = Boolean(mode?.requireProbe)
  const alreadyRefreshed = Boolean(mode?.alreadyRefreshed)
  if (!isCurrentBusinessDocument()) return
  if (passiveHiddenOnly && !canAutoUpdateHiddenDocument()) return
  const boundRoute = mode?.boundRoute !== undefined ? mode.boundRoute : captureDocumentRoute()
  const assertRouteBound = () => {
    if (requireProbe && !schemaRetirement && (!boundRoute || captureDocumentRoute() !== boundRoute || !isCurrentBusinessDocument())) {
      throw new PassiveUpdateCancelledError()
    }
  }
  const assertPassiveClean = () => {
    assertRouteBound()
    if (passiveHiddenOnly && !schemaRetirement && !canAutoUpdateHiddenDocument()) throw new PassiveUpdateCancelledError()
  }
  clearNavigationWatchdog()
  clearActiveWait()
  clearFailedRecoveryPoller()
  const currentAttempt = ++attempt
  schemaRetirement = invalidatePersisted
  retiring = false
  let failedMarker: string | null = null
  const preservedAvailable = businessSchemaLifecycle.get().availableBuildId
  businessSchemaLifecycle.setState(() => ({
    phase: "updating",
    expectedVersion,
    ...(expectedBuildId ? { expectedBuildId } : {}),
    ...(preservedAvailable && preservedAvailable !== WEB_BUILD_ID ? { availableBuildId: preservedAvailable } : {}),
    ...(!invalidatePersisted ? { preparing: true as const } : {}),
  }))
  try {
    assertPassiveClean()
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
      assertPassiveClean()
      if (!(deferRetirement && !schemaRetirement)) await withDeadline(retireOwners(currentAttempt), OWNER_RETIRE_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      assertPassiveClean()
      const currentAvailable = businessSchemaLifecycle.get().availableBuildId
      businessSchemaLifecycle.setState(() => ({
        phase: "updating", expectedVersion,
        ...(expectedBuildId ? { expectedBuildId } : {}),
        ...(currentAvailable && currentAvailable !== WEB_BUILD_ID ? { availableBuildId: currentAvailable } : {}),
        ...(passiveHiddenOnly && !schemaRetirement ? { preparing: true as const } : {}),
        ready: true as const,
      }))
      const url = new URL(window.location.href)
      if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
      const next = businessUpdateUrl(url.href, expectedVersion, expectedBuildId)
      if (!next) throw new BusinessSchemaMismatch(expectedVersion)
      assertPassiveClean()
      const nextMarker = businessUpdateMarker(expectedVersion, expectedBuildId)
      const prevMarker = writeAttemptMarker(attemptKey, nextMarker)
      try {
        window.location.replace(next)
      } catch (replaceError) {
        if (deferRetirement && !schemaRetirement) restoreAttemptMarker(attemptKey, nextMarker, prevMarker)
        throw replaceError
      }
      armLocationReplaceWatchdog(currentAttempt, expectedVersion, passiveHiddenOnly, deferRetirement && !schemaRetirement ? { deferred: true, marker: nextMarker, previousMarker: prevMarker, restoreCurrentOnFail: true, boundRoute: requireProbe ? boundRoute : null } : undefined)
      return
    }
    let registration = await withDeadline(navigator.serviceWorker.getRegistration(), SW_OPERATION_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    assertPassiveClean()
    if (!registration) {
      if (passiveHiddenOnly && !schemaRetirement) throw new PassiveUpdateCancelledError()
      registration = await withDeadline(navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }), SW_OPERATION_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    }
    const shouldRefresh = (!alreadyRefreshed || schemaRetirement)
      && (!passiveHiddenOnly || schemaRetirement || (!registration.waiting && !(navigator.serviceWorker.controller ?? registration.active)))
    if (shouldRefresh) {
      await refreshServiceWorkerRegistration(registration, { force: true, timeoutMs: SW_OPERATION_TIMEOUT_MS }).catch(async (error) => {
        if (registration.waiting) return
        if ((passiveHiddenOnly || (deferRetirement && requireProbe)) && !schemaRetirement) {
          const activeWorker = navigator.serviceWorker.controller ?? registration.active
          if (activeWorker) {
            if (passiveHiddenOnly) return
            const activeIdentity = await probeBusinessIdentity(activeWorker, WORKER_VERSION_PROBE)
            if (activeIdentity && activeWorker === (navigator.serviceWorker.controller ?? registration.active)) {
              const target = businessSchemaLifecycle.get()
              const matchesSchema = activeIdentity.schemaVersion >= target.expectedVersion
              const matchesBuild = Boolean(activeIdentity.buildId)
                && activeIdentity.buildId !== WEB_BUILD_ID
                && (!target.expectedBuildId || activeIdentity.buildId === target.expectedBuildId)
              if (matchesSchema && matchesBuild) return
            }
          }
        }
        throw error
      })
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      assertPassiveClean()
    }
    if (schemaRetirement) registration.waiting?.postMessage({ type: "SKIP_WAITING" })
    const expectedRoute = requireProbe && !schemaRetirement ? boundRoute : null
    let current = await currentWorker(registration, passiveHiddenOnly && !schemaRetirement, expectedRoute)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    assertPassiveClean()
    failedMarker = businessUpdateMarker(current.version, current.buildId)
    const shouldDeferRetire = deferRetirement && !schemaRetirement
    if (!shouldDeferRetire) await withDeadline(retireOwners(currentAttempt), OWNER_RETIRE_TIMEOUT_MS)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    assertPassiveClean()
    while (current.version < businessSchemaLifecycle.get().expectedVersion
      || (!schemaRetirement && businessSchemaLifecycle.get().expectedBuildId && current.buildId !== businessSchemaLifecycle.get().expectedBuildId)
      || current.worker !== (navigator.serviceWorker.controller ?? registration.active)) {
      failedMarker = null
      assertPassiveClean()
      current = await currentWorker(registration, passiveHiddenOnly && !schemaRetirement, requireProbe && !schemaRetirement ? boundRoute : null)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      assertPassiveClean()
      failedMarker = businessUpdateMarker(current.version, current.buildId)
      if (!(deferRetirement && !schemaRetirement)) await withDeadline(retireOwners(currentAttempt), OWNER_RETIRE_TIMEOUT_MS)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      assertPassiveClean()
    }
    assertPassiveClean()
    expectedVersion = current.version
    expectedBuildId = current.buildId
    const latestAvailable = businessSchemaLifecycle.get().availableBuildId
    businessSchemaLifecycle.setState(() => ({
      phase: "updating", expectedVersion,
      ...(expectedBuildId ? { expectedBuildId } : {}),
      ...(latestAvailable && latestAvailable !== WEB_BUILD_ID ? { availableBuildId: latestAvailable } : {}),
      ...(passiveHiddenOnly && !schemaRetirement ? { preparing: true as const } : {}),
      ready: true as const,
    }))
    const next = new URL(window.location.href)
    if (explicitRetry) next.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const nextHref = businessUpdateUrl(next.href, expectedVersion, expectedBuildId)
    if (!nextHref) throw new BusinessSchemaMismatch(expectedVersion)
    assertPassiveClean()
    const requestMarker = businessUpdateMarker(expectedVersion, expectedBuildId)
    const deferNow = deferRetirement && !schemaRetirement
    if (!deferNow) writeAttemptMarker(attemptKey, requestMarker)
    const channel = new MessageChannel()
    const navigated = await withDeadline(new Promise<boolean>((resolve) => {
      channel.port1.onmessage = event => { channel.port1.close(); channel.port2.close(); resolve(event.data?.navigating === true) }
      current.worker.postMessage({ type: CURRENT_DOCUMENT_REQUEST, schemaVersion: expectedVersion, ...(expectedBuildId ? { buildId: expectedBuildId } : {}), explicitRetry }, [channel.port2])
    }), SW_OPERATION_TIMEOUT_MS).catch(() => false).finally(() => { channel.port1.close(); channel.port2.close() })
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    assertRouteBound()
    if (navigated) {
      const prevMarker = deferNow ? writeAttemptMarker(attemptKey, requestMarker) : undefined
      armNavigationWatchdog(currentAttempt, nextHref, expectedVersion, passiveHiddenOnly, deferNow ? { deferred: true, marker: requestMarker, previousMarker: prevMarker, restoreCurrentOnFail: true, boundRoute: requireProbe ? boundRoute : null } : undefined)
      return
    }
    if (passiveHiddenOnly && !schemaRetirement) throw new PassiveUpdateCancelledError()
    if (requireProbe && !schemaRetirement) {
      const fallback = await tryGuardedCanonicalUnregister({
        container: navigator.serviceWorker,
        originalRegistration: registration,
        boundController: current.worker,
        boundRoute,
        hooks: recoveryHooks,
        allowActivateWaiting: false,
        excludeBuildId: expectedBuildId,
      })
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      assertRouteBound()
      if (fallback.outcome === "unregistered" && typeof window.location.replace === "function") {
        const liveMarker = businessUpdateMarker(expectedVersion, fallback.liveBuild)
        const prevMarker = writeAttemptMarker(attemptKey, liveMarker)
        try {
          window.location.replace(fallback.nextHref)
        } catch {
          restoreAttemptMarker(attemptKey, liveMarker, prevMarker)
          restoreCurrentPhasePreservingAvailable()
          return
        }
        armLocationReplaceWatchdog(currentAttempt, expectedVersion, false, { deferred: true, marker: liveMarker, previousMarker: prevMarker, restoreCurrentOnFail: true, boundRoute })
        return
      }
      if (fallback.outcome === "same-build" && typeof globalThis.location?.reload === "function") {
        globalThis.location.reload()
        armLocationReplaceWatchdog(currentAttempt, expectedVersion, false, { deferred: true, restoreCurrentOnFail: true, boundRoute })
        return
      }
      if (fallback.outcome !== "escalated") restoreCurrentPhasePreservingAvailable()
      return
    }
    if (typeof registration.unregister === "function") await withDeadline(registration.unregister(), 5_000).catch(() => undefined)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    if (typeof window.location.replace === "function") {
      window.location.replace(nextHref)
      armLocationReplaceWatchdog(currentAttempt, expectedVersion, passiveHiddenOnly)
      return
    }
    throw new BusinessSchemaMismatch(expectedVersion)
  } catch (error) {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) {
      if ((passiveHiddenOnly || (deferRetirement && requireProbe)) && !schemaRetirement) {
        const escalated = error instanceof PassiveUpdateCancelledError ? error.escalatedSchemaVersion : null
        restoreCurrentPhasePreservingAvailable()
        if (escalated !== null) requestBusinessSchemaUpdate(escalated)
        return
      }
      if (error instanceof PassiveUpdateCancelledError && error.escalatedSchemaVersion !== null) {
        restoreCurrentPhasePreservingAvailable()
        requestBusinessSchemaUpdate(error.escalatedSchemaVersion)
        return
      }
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

async function currentWorker(registration: ServiceWorkerRegistration, passiveHiddenOnly = false, expectedRoute: string | null = null): Promise<{ worker: ServiceWorker; version: number; buildId?: string }> {
  return new Promise((resolve, reject) => {
    let checking = false
    let pending = false
    let finished = false
    let installing: ServiceWorker | null = null
    let remainingDeadlineMs = passiveHiddenOnly ? PASSIVE_HIDDEN_READY_DEADLINE_MS : WORKER_READY_DEADLINE_MS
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
      if (passiveHiddenOnly && !schemaRetirement) return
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
    let removeBlockerChange = () => {}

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
      removeBlockerChange()
      cancelActiveWait = () => {}
    }

    const abortPassiveIfNeeded = (): boolean => {
      if (expectedRoute && !schemaRetirement && captureDocumentRoute() !== expectedRoute) {
        cleanup()
        reject(new PassiveUpdateCancelledError())
        return true
      }
      if (passiveHiddenOnly && !schemaRetirement && !canAutoUpdateHiddenDocument()) {
        cleanup()
        reject(new PassiveUpdateCancelledError())
        return true
      }
      return false
    }

    const armDeadline = (minGraceMs = 0) => {
      clearDeadline()
      if (finished) return
      if (!(passiveHiddenOnly && !schemaRetirement) && !isDocumentVisible()) return
      const delay = Math.max(remainingDeadlineMs, minGraceMs)
      remainingDeadlineMs = delay
      deadlineStartedAt = Date.now()
      deadlineTimer = setTimeout(() => {
        cleanup()
        reject(passiveHiddenOnly && !schemaRetirement ? new PassiveUpdateCancelledError() : new Error("Update unavailable"))
      }, delay)
    }

    const schedulePoll = () => {
      clearPoll()
      if (finished || (passiveHiddenOnly && !schemaRetirement) || !isDocumentVisible()) return
      pollTimer = setTimeout(() => {
        pollTimer = undefined
        void pollUpdate()
      }, UPDATING_POLL_INTERVAL_MS)
    }

    const escalateSchema = (version: number): boolean => {
      schemaRetirement = true
      businessSchemaLifecycle.setState(current => {
        const { preparing: _preparing, ...rest } = current
        return { ...rest, expectedVersion: Math.max(version, current.expectedVersion) }
      })
      if (passiveHiddenOnly) {
        cleanup()
        reject(new PassiveUpdateCancelledError(version))
        return true
      }
      return false
    }

    const check = async () => {
      if (finished) return
      if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
      if (abortPassiveIfNeeded()) return
      if (checking) { pending = true; return }
      checking = true
      do {
        pending = false
        const waiting = registration.waiting
        if (waiting) {
          if (schemaRetirement) {
            waiting.postMessage({ type: "SKIP_WAITING" })
          } else {
            const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
            if (finished) return
            if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
            if (abortPassiveIfNeeded()) return
            if (waitingIdentity && waiting === registration.waiting) {
              if (waitingIdentity.schemaVersion > BUSINESS_SCHEMA_VERSION) {
                if (escalateSchema(waitingIdentity.schemaVersion)) return
                waiting.postMessage({ type: "SKIP_WAITING" })
              } else {
                const state = businessSchemaLifecycle.get()
                if (waitingIdentity.schemaVersion >= state.expectedVersion
                  && waitingIdentity.buildId && waitingIdentity.buildId !== WEB_BUILD_ID) {
                  if (waitingIdentity.buildId !== state.expectedBuildId) {
                    businessSchemaLifecycle.setState(current => ({
                      ...current,
                      expectedBuildId: waitingIdentity.buildId,
                      availableBuildId: waitingIdentity.buildId,
                    }))
                  }
                  waiting.postMessage({ type: "SKIP_WAITING" })
                }
              }
            }
          }
        }
        const worker = navigator.serviceWorker.controller ?? registration.active
        const identity = worker ? await probeBusinessIdentity(worker, WORKER_VERSION_PROBE) : null
        if (finished) return
        if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
        if (abortPassiveIfNeeded()) return
        if (worker && identity !== null && worker === (navigator.serviceWorker.controller ?? registration.active)) {
          if (identity.schemaVersion > BUSINESS_SCHEMA_VERSION && !schemaRetirement) {
            if (escalateSchema(identity.schemaVersion)) return
          }
          const latest = businessSchemaLifecycle.get()
          const matchesSchema = identity.schemaVersion >= latest.expectedVersion
          const matchesBuild = schemaRetirement
            || (Boolean(identity.buildId)
              && identity.buildId !== WEB_BUILD_ID
              && (!latest.expectedBuildId || identity.buildId === latest.expectedBuildId))
          if (matchesSchema && matchesBuild) {
            cleanup(); resolve({ worker, version: identity.schemaVersion, ...(identity.buildId ? { buildId: identity.buildId } : {}) }); return
          }
        }
      } while (pending)
      checking = false
    }

    const pollUpdate = async () => {
      if (finished || (passiveHiddenOnly && !schemaRetirement) || !isDocumentVisible()) return
      if (!isCurrentBusinessDocument()) { cleanup(); reject(new Error("Document left business routes")); return }
      if (abortPassiveIfNeeded()) return
      clearPoll()
      await refreshServiceWorkerRegistration(registration).catch(() => undefined)
      if (finished) return
      if (abortPassiveIfNeeded()) return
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
      if (passiveHiddenOnly && !schemaRetirement) {
        if (isDocumentVisible()) {
          cleanup()
          reject(new PassiveUpdateCancelledError())
        }
        return
      }
      if (!isDocumentVisible()) {
        pauseTimers()
        return
      }
      if (deadlineStartedAt === null) armDeadline(VISIBILITY_RESUME_GRACE_MS)
      void pollUpdate()
    }

    const onFocus = () => {
      if (finished || (passiveHiddenOnly && !schemaRetirement) || !isDocumentVisible()) return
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
    if (passiveHiddenOnly) {
      removeBlockerChange = subscribeAutoReloadBlockerChanges(() => {
        if (!finished) abortPassiveIfNeeded()
      })
    }

    watchInstalling()
    if (!finished && ((passiveHiddenOnly && !schemaRetirement) || isDocumentVisible())) {
      armDeadline()
      schedulePoll()
    }
  })
}
