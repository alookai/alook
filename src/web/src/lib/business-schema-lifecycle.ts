import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { createStore } from "@tanstack/store"
import { BUSINESS_UPDATE_MARKER, CURRENT_DOCUMENT_REQUEST, WORKER_VERSION_PROBE, businessUpdateMarker, businessUpdateUrl, isCurrentBusinessDocument, probeBusinessIdentity, type BusinessDocumentIdentity } from "./service-worker/business-upgrade"
import { WEB_BUILD_ID } from "./web-build"

const WORKER_READY_DEADLINE_MS = 30_000
const NAVIGATION_WATCHDOG_MS = 4_500

type UpdateState = { phase: "current" | "updating" | "failed"; expectedVersion: number; expectedBuildId?: string; preparing?: true }
export const businessSchemaLifecycle = createStore<UpdateState>({ phase: "current", expectedVersion: BUSINESS_SCHEMA_VERSION })
type Owner = { retire: (invalidatePersisted: boolean) => Promise<void>; registered: boolean; retired: false | "build" | "schema"; pending?: Promise<void>; failure?: { attempt: number; purpose: "build" | "schema"; error: unknown } }
const owners = new Set<Owner>()
let attempt = 0
let schemaRetirement = true
let retiring = false
let lastAutoRecoveredMarker: string | null = null
let cancelWatchdog = () => {}
const attemptKey = "alook:business-schema-update-attempt"

function clearNavigationWatchdog() {
  cancelWatchdog()
  cancelWatchdog = () => {}
}

function armNavigationWatchdog(currentAttempt: number, nextHref: string, expectedVersion: number) {
  clearNavigationWatchdog()
  const onPageHide = () => { clearNavigationWatchdog() }
  const targetWindow = typeof window !== "undefined" ? window : undefined
  const removePageHide = targetWindow && typeof targetWindow.addEventListener === "function"
    ? (() => {
        targetWindow.addEventListener("pagehide", onPageHide, { once: true })
        return () => targetWindow.removeEventListener("pagehide", onPageHide)
      })()
    : () => {}
  const timer = setTimeout(() => {
    clearNavigationWatchdog()
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    const state = businessSchemaLifecycle.get()
    if (state.phase !== "updating") return
    try {
      if (typeof window.location.replace === "function") {
        window.location.replace(nextHref)
        return
      }
    } catch { }
    businessSchemaLifecycle.setState(current => ({ ...current, phase: "failed", expectedVersion: Math.max(expectedVersion, current.expectedVersion) }))
  }, NAVIGATION_WATCHDOG_MS)
  cancelWatchdog = () => {
    clearTimeout(timer)
    removePageHide()
  }
}

businessSchemaLifecycle.subscribe(() => {
  if (businessSchemaLifecycle.get().phase === "current") {
    retiring = false
    lastAutoRecoveredMarker = null
    clearNavigationWatchdog()
  }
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
  if (isCurrentBusinessDocument() && state.phase === "failed") void updateDocument(state.expectedVersion, true, state.expectedBuildId, schemaRetirement)
}

async function updateDocument(expectedVersion: number, explicitRetry: boolean, expectedBuildId?: string, invalidatePersisted = true) {
  if (!isCurrentBusinessDocument()) return
  clearNavigationWatchdog()
  const currentAttempt = ++attempt
  schemaRetirement = invalidatePersisted
  retiring = false
  businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion, ...(expectedBuildId ? { expectedBuildId } : {}), ...(!invalidatePersisted ? { preparing: true as const } : {}) }))
  try {
    const marker = new URL(window.location.href).searchParams.get(BUSINESS_UPDATE_MARKER)
    let previous: string | null = marker
    try { previous = sessionStorage.getItem(attemptKey) ?? marker } catch { }
    expectedVersion = businessSchemaLifecycle.get().expectedVersion
    expectedBuildId = businessSchemaLifecycle.get().expectedBuildId
    if (!explicitRetry && previous === businessUpdateMarker(expectedVersion, expectedBuildId)) throw new BusinessSchemaMismatch(expectedVersion)
    if (!("serviceWorker" in navigator)) {
      await retireOwners(currentAttempt)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      const url = new URL(window.location.href)
      if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
      const next = businessUpdateUrl(url.href, expectedVersion, expectedBuildId)
      if (!next) throw new BusinessSchemaMismatch(expectedVersion)
      try { sessionStorage.setItem(attemptKey, businessUpdateMarker(expectedVersion, expectedBuildId)) } catch { }
      window.location.replace(next)
      return
    }
    let registration = await withDeadline(navigator.serviceWorker.getRegistration(), 10_000)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    registration ??= await withDeadline(navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }), 10_000)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    await withDeadline(registration.update(), 10_000)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    registration.waiting?.postMessage({ type: "SKIP_WAITING" })
    let current = await currentWorker(registration)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    await retireOwners(currentAttempt)
    if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    while (current.version < businessSchemaLifecycle.get().expectedVersion
      || current.worker !== (navigator.serviceWorker.controller ?? registration.active)) {
      current = await currentWorker(registration)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
      await retireOwners(currentAttempt)
      if (currentAttempt !== attempt || !isCurrentBusinessDocument()) return
    }
    expectedVersion = current.version
    expectedBuildId = current.buildId
    businessSchemaLifecycle.setState(() => ({ phase: "updating", expectedVersion, ...(expectedBuildId ? { expectedBuildId } : {}) }))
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
    }), 10_000).catch(() => false).finally(() => { channel.port1.close(); channel.port2.close() })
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
      return
    }
    throw new BusinessSchemaMismatch(expectedVersion)
  } catch {
    if (currentAttempt === attempt && isCurrentBusinessDocument()) businessSchemaLifecycle.setState(state => ({ ...state, phase: "failed", expectedVersion: Math.max(expectedVersion, state.expectedVersion) }))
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
    const cleanup = () => {
      finished = true
      clearTimeout(timer)
      navigator.serviceWorker.removeEventListener("controllerchange", handleCheck)
      registration.removeEventListener("updatefound", watchInstalling)
      installing?.removeEventListener("statechange", handleCheck)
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
    const handleCheck = () => { void check() }
    const watchInstalling = () => {
      installing?.removeEventListener("statechange", handleCheck)
      installing = registration.installing
      installing?.addEventListener("statechange", handleCheck)
      void check()
    }
    const timer = setTimeout(() => { cleanup(); reject(new Error("Update unavailable")) }, WORKER_READY_DEADLINE_MS)
    navigator.serviceWorker.addEventListener("controllerchange", handleCheck)
    registration.addEventListener("updatefound", watchInstalling)
    watchInstalling()
  })
}

async function withDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Update unavailable")), milliseconds) })]) }
  finally { clearTimeout(timer) }
}
