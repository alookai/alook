import { useEffect } from "react"
import { WARM_COMMUNITY_ENTRY_ASSETS, WORKER_VERSION_PROBE, probeBusinessIdentity } from "@/lib/service-worker/business-upgrade"
import { WEB_BUILD_ID } from "@/lib/web-build"

type NavigatorWithConnection = Navigator & {
  connection?: {
    saveData?: boolean
  }
}

type IdleHandle = number

type WindowWithIdleCallback = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => IdleHandle
  cancelIdleCallback?: (handle: IdleHandle) => void
}

const warmedWorkers = new WeakSet<ServiceWorker>()

export function isDataSaverEnabled(): boolean {
  try {
    return (navigator as NavigatorWithConnection).connection?.saveData === true
  } catch {
    return false
  }
}

export function scheduleIdleTask(callback: () => void, timeout = 4_000): () => void {
  if (typeof window === "undefined") return () => {}
  const win = window as WindowWithIdleCallback
  if (typeof win.requestIdleCallback === "function") {
    const handle = win.requestIdleCallback(callback, { timeout })
    return () => {
      if (typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(handle)
      }
    }
  }
  const timer = window.setTimeout(callback, Math.min(timeout, 1_500))
  return () => window.clearTimeout(timer)
}

export function useServiceWorkerEntryWarm(): void {
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return
    if (isDataSaverEnabled()) return

    let disposed = false
    let cleanup = () => {}
    const pendingCancels = new Set<() => void>()
    const scheduledWorkers = new WeakSet<ServiceWorker>()

    const warmWorkerOnIdle = (worker: ServiceWorker | null | undefined, requireCurrentBuild = false) => {
      if (disposed || !worker || warmedWorkers.has(worker) || scheduledWorkers.has(worker) || isDataSaverEnabled()) return
      scheduledWorkers.add(worker)
      const cancel = scheduleIdleTask(() => {
        pendingCancels.delete(cancel)
        if (disposed || warmedWorkers.has(worker) || isDataSaverEnabled()) return
        void probeBusinessIdentity(worker, WORKER_VERSION_PROBE)
          .then((identity) => {
            if (disposed || !identity?.buildId || warmedWorkers.has(worker) || isDataSaverEnabled()) return
            if (requireCurrentBuild && identity.buildId !== WEB_BUILD_ID) return
            warmedWorkers.add(worker)
            try {
              const activeLocale = (globalThis as { __ALOOK_LOCALE__?: unknown }).__ALOOK_LOCALE__
              worker.postMessage({
                type: WARM_COMMUNITY_ENTRY_ASSETS,
                buildId: identity.buildId,
                ...(typeof activeLocale === "string" && activeLocale !== "en"
                  ? { locale: activeLocale }
                  : {}),
              })
            } catch {
              // Ignore disconnected worker postMessage errors.
            }
          })
          .catch(() => undefined)
      })
      pendingCancels.add(cancel)
    }

    const setup = async () => {
      const container = navigator.serviceWorker
      if (typeof container.getRegistration !== "function") return
      const registration = await container.getRegistration("/")
      if (disposed || !registration) return

      let installing: ServiceWorker | null = null
      const onInstallingStateChange = () => {
        if (installing?.state === "installed") {
          warmWorkerOnIdle(installing)
        } else if (registration.waiting) {
          warmWorkerOnIdle(registration.waiting)
        }
      }
      const attachInstalling = () => {
        installing?.removeEventListener?.("statechange", onInstallingStateChange)
        installing = registration.installing ?? null
        if (installing?.state === "installed") {
          warmWorkerOnIdle(installing)
        } else {
          installing?.addEventListener?.("statechange", onInstallingStateChange)
        }
      }
      const onUpdateFound = () => {
        attachInstalling()
        if (registration.waiting) warmWorkerOnIdle(registration.waiting)
      }

      attachInstalling()
      if (typeof registration.addEventListener === "function") {
        registration.addEventListener("updatefound", onUpdateFound)
      }
      cleanup = () => {
        if (typeof registration.removeEventListener === "function") {
          registration.removeEventListener("updatefound", onUpdateFound)
        }
        installing?.removeEventListener?.("statechange", onInstallingStateChange)
      }

      if (registration.waiting) {
        warmWorkerOnIdle(registration.waiting)
      }
      if (registration.active) {
        warmWorkerOnIdle(registration.active, true)
      }
    }

    void setup().catch(() => undefined)

    return () => {
      disposed = true
      cleanup()
      for (const cancel of pendingCancels) cancel()
      pendingCancels.clear()
    }
  }, [])
}
