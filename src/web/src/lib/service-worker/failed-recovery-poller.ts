import { WORKER_VERSION_PROBE, isCurrentBusinessDocument, probeBusinessIdentity, type BusinessDocumentIdentity } from "./business-upgrade"
import { addEventTargetListener, withDeadline } from "./document-recovery"

export function createFailedRecoveryPoller(options: {
  pollIntervalMs: number
  swOperationTimeoutMs: number
  isDocumentVisible: () => boolean
  isFailedPhase: () => boolean
  refreshRegistration: (registration: ServiceWorkerRegistration) => Promise<void>
  recover: (identity: BusinessDocumentIdentity) => boolean
  onStop: () => void
}): (() => void) | null {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator) || !isCurrentBusinessDocument()) return null
  const container = navigator.serviceWorker
  if (!container) return null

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
    if (disposed || !options.isDocumentVisible() || !options.isFailedPhase() || !isCurrentBusinessDocument()) return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      void runPoll(true)
    }, options.pollIntervalMs)
  }

  const probeAndRecover = async (registration: ServiceWorkerRegistration): Promise<boolean> => {
    if (disposed || !options.isFailedPhase() || !isCurrentBusinessDocument()) return false
    const waiting = registration.waiting
    if (waiting) {
      const waitingIdentity = await probeBusinessIdentity(waiting, WORKER_VERSION_PROBE)
      if (disposed || !options.isFailedPhase() || !isCurrentBusinessDocument()) return false
      if (waitingIdentity && waiting === registration.waiting && options.recover(waitingIdentity)) {
        return true
      }
    }
    const worker = container.controller ?? registration.active
    if (!worker) return false
    const identity = await probeBusinessIdentity(worker, WORKER_VERSION_PROBE)
    if (disposed || !options.isFailedPhase() || !isCurrentBusinessDocument()) return false
    if (identity && worker === (container.controller ?? registration.active) && options.recover(identity)) {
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
    if (disposed || polling || !options.isDocumentVisible() || !options.isFailedPhase() || !isCurrentBusinessDocument()) return
    clearPoll()
    polling = true
    try {
      const getRegistration = container.getRegistration
      if (typeof getRegistration !== "function") return
      const registration = await withDeadline(
        Promise.resolve(getRegistration.call(container)),
        options.swOperationTimeoutMs,
      ).catch(() => undefined)
      if (disposed || !registration || !options.isFailedPhase() || !isCurrentBusinessDocument()) return
      attachRegistration(registration)
      if (refresh) {
        await options.refreshRegistration(registration).catch(() => undefined)
      }
      if (disposed || !options.isFailedPhase() || !isCurrentBusinessDocument()) return
      await probeAndRecover(registration)
    } finally {
      polling = false
      if (!disposed && options.isFailedPhase() && options.isDocumentVisible() && isCurrentBusinessDocument()) {
        schedulePoll()
      }
    }
  }

  const onVisibilityChange = () => {
    if (disposed) return
    if (!options.isDocumentVisible()) {
      clearPoll()
      return
    }
    void runPoll(true)
  }

  const onFocus = () => {
    if (disposed || !options.isDocumentVisible()) return
    void runPoll(true)
  }

  const onPageHide = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) {
      clearPoll()
      return
    }
    options.onStop()
  }

  const onPageShow = () => {
    if (disposed || !options.isDocumentVisible()) return
    void runPoll(true)
  }

  const removeControllerChange = addEventTargetListener(container, "controllerchange", onRegistrationState)
  const removeVisibilityChange = addEventTargetListener(typeof document !== "undefined" ? document : undefined, "visibilitychange", onVisibilityChange)
  const removeFocus = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "focus", onFocus)
  const removePageHide = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pagehide", onPageHide)
  const removePageShow = addEventTargetListener(typeof window !== "undefined" ? window : undefined, "pageshow", onPageShow)

  if (options.isDocumentVisible()) schedulePoll()

  return () => {
    disposed = true
    clearPoll()
    detachRegistration()
    removeControllerChange()
    removeVisibilityChange()
    removeFocus()
    removePageHide()
    removePageShow()
  }
}
