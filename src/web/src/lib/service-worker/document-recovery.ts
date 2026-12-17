import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { WEB_BUILD_ID } from "../web-build"
import {
  BUSINESS_UPDATE_MARKER,
  WORKER_VERSION_PROBE,
  businessUpdateMarker,
  businessUpdateUrl,
  isCurrentBusinessDocument,
  probeBusinessIdentity,
  type BusinessDocumentIdentity,
} from "./business-upgrade"
import { probeCanonicalDocumentBuild } from "./document-update-probe"

const watchedDiscoveryWorkers = new WeakSet<ServiceWorker>()
let inFlightDiscovery: Promise<void> | null = null
let inFlightManualReload: Promise<void> | null = null

type ExplicitBuildReloadOptions = {
  alreadyRefreshed?: boolean
  boundRoute?: string | null
}

export type RecoveryHooks = {
  attemptKey: string
  swOperationTimeoutMs: number
  manualReloadSwTimeoutMs: number
  canonicalProbeTimeoutMs: number
  refreshRegistration: (registration: ServiceWorkerRegistration, options: { force: true; timeoutMs: number }) => Promise<void>
  onSchemaUpdate: (schemaVersion: number) => void
  onAvailableBuild: (buildId: string) => void
  onExplicitBuildReload: (buildId: string, options?: ExplicitBuildReloadOptions) => void
}

export function captureDocumentRoute(): string | null {
  try {
    if (typeof window === "undefined") return null
    const url = new URL(window.location.href)
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return null
  }
}

function isRouteStillBound(expectedRoute: string | null): boolean {
  if (!expectedRoute || !isCurrentBusinessDocument()) return false
  return captureDocumentRoute() === expectedRoute
}

export function writeAttemptMarker(attemptKey: string, marker: string): string | null | undefined {
  try {
    const previous = sessionStorage.getItem(attemptKey)
    sessionStorage.setItem(attemptKey, marker)
    return previous
  } catch {
    return undefined
  }
}

export function restoreAttemptMarker(attemptKey: string, marker: string | undefined, previous: string | null | undefined): void {
  if (marker === undefined || previous === undefined) return
  try {
    if (sessionStorage.getItem(attemptKey) !== marker) return
    if (previous === null) sessionStorage.removeItem(attemptKey)
    else sessionStorage.setItem(attemptKey, previous)
  } catch { }
}

export function addEventTargetListener(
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

export async function withDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Update unavailable")), milliseconds)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function applyDiscoveredIdentity(identity: BusinessDocumentIdentity, hooks: RecoveryHooks): boolean {
  if (!isCurrentBusinessDocument()) return false
  if (identity.schemaVersion !== BUSINESS_SCHEMA_VERSION) {
    hooks.onSchemaUpdate(identity.schemaVersion)
    return true
  }
  if (identity.buildId && identity.buildId !== WEB_BUILD_ID) {
    hooks.onAvailableBuild(identity.buildId)
    return true
  }
  return false
}

function watchInstallingForDiscovery(registration: ServiceWorkerRegistration, hooks: RecoveryHooks) {
  const installing = registration.installing
  if (!installing || watchedDiscoveryWorkers.has(installing)) return
  watchedDiscoveryWorkers.add(installing)
  let removeStateChange = () => {}
  const onStateChange = () => {
    if (
      installing.state === "redundant"
      || installing.state === "activated"
      || installing.state === "installed"
      || registration.waiting
    ) {
      removeStateChange()
      removeStateChange = () => {}
      const waiting = registration.waiting
      if (waiting && isCurrentBusinessDocument()) {
        void probeBusinessIdentity(waiting, WORKER_VERSION_PROBE).then((identity) => {
          if (identity && waiting === registration.waiting) applyDiscoveredIdentity(identity, hooks)
        }).catch(() => undefined)
      }
    }
  }
  removeStateChange = addEventTargetListener(installing, "statechange", onStateChange)
}

export function runDiscoverDocumentUpdate(hooks: RecoveryHooks): Promise<void> {
  if (!isCurrentBusinessDocument()) return Promise.resolve()
  if (inFlightDiscovery) return inFlightDiscovery
  const run = (async () => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) return
    const container = navigator.serviceWorker
    let registration = typeof container.getRegistration === "function"
      ? await withDeadline(Promise.resolve(container.getRegistration()), hooks.swOperationTimeoutMs).catch(() => undefined)
      : undefined
    if (!registration && process.env.NODE_ENV === "production" && typeof container.register === "function") {
      registration = await withDeadline(
        Promise.resolve(container.register("/sw.js", { scope: "/", updateViaCache: "none" })),
        hooks.swOperationTimeoutMs,
      ).catch(() => undefined)
    }
    if (!registration || !isCurrentBusinessDocument()) return
    await hooks.refreshRegistration(registration, { force: true, timeoutMs: hooks.swOperationTimeoutMs }).catch(() => undefined)
    if (!isCurrentBusinessDocument()) return
    const waiting = registration.waiting
    if (waiting) {
      const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
      if (!isCurrentBusinessDocument()) return
      if (waitingIdentity && waiting === registration.waiting && applyDiscoveredIdentity(waitingIdentity, hooks)) return
    }
    const active = container.controller ?? registration.active
    if (active) {
      const activeIdentity = await probeBusinessIdentity(active, WORKER_VERSION_PROBE)
      if (!isCurrentBusinessDocument()) return
      if (activeIdentity && active === (container.controller ?? registration.active) && applyDiscoveredIdentity(activeIdentity, hooks)) return
    }
    if (registration.installing) watchInstallingForDiscovery(registration, hooks)
  })().finally(() => {
    if (inFlightDiscovery === run) inFlightDiscovery = null
  })
  inFlightDiscovery = run
  return run
}

function waitForInstallingWorker(
  registration: ServiceWorkerRegistration,
  worker: ServiceWorker,
  timeoutMs: number,
): Promise<void> {
  if (worker.state === "installed" || worker.state === "activated" || worker.state === "redundant" || registration.waiting) {
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let settled = false
    let removeState = () => {}
    let removeController = () => {}
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      removeState()
      removeController()
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    const check = () => {
      if (
        !isCurrentBusinessDocument()
        || worker.state === "installed"
        || worker.state === "activated"
        || worker.state === "redundant"
        || registration.waiting
        || registration.installing !== worker
      ) {
        finish()
      }
    }
    removeState = addEventTargetListener(worker, "statechange", check)
    removeController = addEventTargetListener(
      typeof navigator !== "undefined" ? navigator.serviceWorker : undefined,
      "controllerchange",
      finish,
    )
  })
}

async function probeRegistrationForManualReload(
  container: ServiceWorkerContainer,
  registration: ServiceWorkerRegistration,
): Promise<BusinessDocumentIdentity | null> {
  const waiting = registration.waiting
  if (waiting) {
    const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
    if (!isCurrentBusinessDocument()) return null
    if (
      waitingIdentity
      && waiting === registration.waiting
      && (waitingIdentity.schemaVersion !== BUSINESS_SCHEMA_VERSION
        || (Boolean(waitingIdentity.buildId) && waitingIdentity.buildId !== WEB_BUILD_ID))
    ) {
      return waitingIdentity
    }
  }
  const active = container.controller ?? registration.active
  if (active) {
    const activeIdentity = await probeBusinessIdentity(active, WORKER_VERSION_PROBE)
    if (!isCurrentBusinessDocument()) return null
    if (
      activeIdentity
      && active === (container.controller ?? registration.active)
      && (activeIdentity.schemaVersion !== BUSINESS_SCHEMA_VERSION
        || (Boolean(activeIdentity.buildId) && activeIdentity.buildId !== WEB_BUILD_ID))
    ) {
      return activeIdentity
    }
  }
  return null
}

function activateReloadIdentity(
  identity: BusinessDocumentIdentity,
  hooks: RecoveryHooks,
  options?: ExplicitBuildReloadOptions,
): boolean {
  if (identity.schemaVersion !== BUSINESS_SCHEMA_VERSION) {
    hooks.onSchemaUpdate(identity.schemaVersion)
    return true
  }
  if (identity.buildId && identity.buildId !== WEB_BUILD_ID) {
    hooks.onAvailableBuild(identity.buildId)
    hooks.onExplicitBuildReload(identity.buildId, options)
    return true
  }
  return false
}

export type GuardedUnregisterResult =
  | { outcome: "unregistered"; nextHref: string; liveBuild: string }
  | { outcome: "same-build" }
  | { outcome: "escalated" }
  | { outcome: "aborted" }

export async function tryGuardedCanonicalUnregister(input: {
  container: ServiceWorkerContainer
  originalRegistration: ServiceWorkerRegistration
  boundController: ServiceWorker | null
  boundRoute: string | null
  hooks: RecoveryHooks
  allowActivateWaiting?: boolean
  excludeBuildId?: string
}): Promise<GuardedUnregisterResult> {
  const { container, originalRegistration, boundController, boundRoute, hooks, allowActivateWaiting = false, excludeBuildId } = input
  if (!isRouteStillBound(boundRoute)) return { outcome: "aborted" }
  if ((container.controller ?? originalRegistration.active ?? null) !== boundController) return { outcome: "aborted" }
  if (originalRegistration.installing || originalRegistration.waiting) return { outcome: "aborted" }

  const origin = window.location.origin ?? new URL(window.location.href).origin
  const liveBuild = await probeCanonicalDocumentBuild(origin, hooks.canonicalProbeTimeoutMs)
  if (!isRouteStillBound(boundRoute) || !liveBuild) return { outcome: "aborted" }
  if (liveBuild === WEB_BUILD_ID) return { outcome: "same-build" }

  const currentReg = typeof container.getRegistration === "function"
    ? await withDeadline(Promise.resolve(container.getRegistration()), hooks.manualReloadSwTimeoutMs).catch(() => undefined)
    : undefined
  if (!isRouteStillBound(boundRoute) || !currentReg || currentReg !== originalRegistration) return { outcome: "aborted" }
  if ((container.controller ?? currentReg.active ?? null) !== boundController) return { outcome: "aborted" }

  if (currentReg.installing || currentReg.waiting) {
    if (currentReg.waiting && allowActivateWaiting) {
      const waiting = currentReg.waiting
      const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
      if (!isRouteStillBound(boundRoute) || waiting !== currentReg.waiting) return { outcome: "aborted" }
      if (
        waitingIdentity
        && (waitingIdentity.schemaVersion !== BUSINESS_SCHEMA_VERSION
          || (Boolean(waitingIdentity.buildId) && waitingIdentity.buildId !== WEB_BUILD_ID && waitingIdentity.buildId !== excludeBuildId))
      ) {
        activateReloadIdentity(waitingIdentity, hooks, { alreadyRefreshed: true, boundRoute })
        return { outcome: "escalated" }
      }
    }
    return { outcome: "aborted" }
  }

  if (
    !isRouteStillBound(boundRoute)
    || (container.controller ?? currentReg.active ?? null) !== boundController
    || currentReg.installing
    || currentReg.waiting
    || typeof currentReg.unregister !== "function"
  ) {
    return { outcome: "aborted" }
  }
  const unregistered = await withDeadline(Promise.resolve(currentReg.unregister()), hooks.manualReloadSwTimeoutMs).catch(() => false)
  if (!unregistered || !isRouteStillBound(boundRoute)) return { outcome: "aborted" }

  const next = new URL(window.location.href)
  next.searchParams.delete(BUSINESS_UPDATE_MARKER)
  const nextHref = businessUpdateUrl(next.href, BUSINESS_SCHEMA_VERSION, liveBuild)
  if (!nextHref) return { outcome: "aborted" }
  return { outcome: "unregistered", nextHref, liveBuild }
}

export function runReloadForLatestDocument(hooks: RecoveryHooks): Promise<void> {
  if (inFlightManualReload) return inFlightManualReload
  const run = (async () => {
    const boundRoute = captureDocumentRoute()
    if (!boundRoute || !isCurrentBusinessDocument()) {
      globalThis.location?.reload?.()
      return
    }
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !navigator.serviceWorker) {
      globalThis.location?.reload?.()
      return
    }
    const container = navigator.serviceWorker
    const registration = typeof container.getRegistration === "function"
      ? await withDeadline(Promise.resolve(container.getRegistration()), hooks.swOperationTimeoutMs).catch(() => undefined)
      : undefined
    if (!isRouteStillBound(boundRoute)) return
    if (!registration) {
      globalThis.location?.reload?.()
      return
    }
    const boundController = container.controller ?? registration.active ?? null
    await hooks.refreshRegistration(registration, { force: true, timeoutMs: hooks.swOperationTimeoutMs }).catch(() => undefined)
    if (!isRouteStillBound(boundRoute)) return
    if (registration.installing) {
      await waitForInstallingWorker(registration, registration.installing, hooks.swOperationTimeoutMs)
      if (!isRouteStillBound(boundRoute)) return
    }
    const discovered = await probeRegistrationForManualReload(container, registration)
    if (!isRouteStillBound(boundRoute)) return
    if (discovered && activateReloadIdentity(discovered, hooks, { alreadyRefreshed: true, boundRoute })) return
    if (registration.installing || registration.waiting) return

    const result = await tryGuardedCanonicalUnregister({
      container,
      originalRegistration: registration,
      boundController,
      boundRoute,
      hooks,
      allowActivateWaiting: true,
    })
    if (!isRouteStillBound(boundRoute)) return
    if (result.outcome === "same-build") {
      globalThis.location?.reload?.()
      return
    }
    if (result.outcome === "unregistered" && typeof window.location.replace === "function") {
      writeAttemptMarker(hooks.attemptKey, businessUpdateMarker(BUSINESS_SCHEMA_VERSION, result.liveBuild))
      window.location.replace(result.nextHref)
    }
  })().finally(() => {
    if (inFlightManualReload === run) inFlightManualReload = null
  })
  inFlightManualReload = run
  return run
}
