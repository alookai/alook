type AutoReloadBlocker = () => boolean
type AutoReloadCleanlinessProbe = () => boolean
type AutoReloadBlockerListener = () => void

const autoReloadBlockers = new Set<AutoReloadBlocker>()
const autoReloadCleanlinessProbes = new Set<AutoReloadCleanlinessProbe>()
const autoReloadBlockerListeners = new Set<AutoReloadBlockerListener>()

export function registerAutoReloadBlocker(isBlocked: AutoReloadBlocker): () => void {
  autoReloadBlockers.add(isBlocked)
  return () => {
    autoReloadBlockers.delete(isBlocked)
  }
}

export function registerAutoReloadCleanlinessProbe(isClean: AutoReloadCleanlinessProbe): () => void {
  autoReloadCleanlinessProbes.add(isClean)
  notifyAutoReloadBlockerChanged()
  return () => {
    autoReloadCleanlinessProbes.delete(isClean)
    notifyAutoReloadBlockerChanged()
  }
}

export function notifyAutoReloadBlockerChanged(): void {
  for (const listener of [...autoReloadBlockerListeners]) {
    try {
      listener()
    } catch { }
  }
}

export function subscribeAutoReloadBlockerChanges(listener: AutoReloadBlockerListener): () => void {
  autoReloadBlockerListeners.add(listener)
  return () => {
    autoReloadBlockerListeners.delete(listener)
  }
}

export function runWithAutoReloadBlocker<T>(work: () => Promise<T> | T): Promise<T> {
  const unregister = registerAutoReloadBlocker(() => true)
  notifyAutoReloadBlockerChanged()
  const release = () => {
    unregister()
    notifyAutoReloadBlockerChanged()
  }
  try {
    return Promise.resolve(work()).finally(release)
  } catch (error) {
    release()
    return Promise.reject(error)
  }
}

export function isDocumentCleanForAutoUpdate(): boolean {
  if (autoReloadCleanlinessProbes.size === 0) return false
  for (const probe of autoReloadCleanlinessProbes) {
    try {
      if (probe() !== true) return false
    } catch {
      return false
    }
  }
  for (const blocker of autoReloadBlockers) {
    try {
      if (blocker() !== false) return false
    } catch {
      return false
    }
  }
  return true
}

const PUSH_ACTIVATION_LOCK_MAX_MS = 1_500

let activePushActivationRelease: (() => void) | null = null
let activePushActivationTimer: ReturnType<typeof setTimeout> | undefined

export function releasePushActivationLock(): void {
  activePushActivationRelease?.()
}

export function armPushActivationLock(timeoutMs = PUSH_ACTIVATION_LOCK_MAX_MS): () => void {
  releasePushActivationLock()
  const unregister = registerAutoReloadBlocker(() => true)
  notifyAutoReloadBlockerChanged()
  const release = () => {
    if (activePushActivationRelease !== release) return
    activePushActivationRelease = null
    if (activePushActivationTimer !== undefined) {
      clearTimeout(activePushActivationTimer)
      activePushActivationTimer = undefined
    }
    unregister()
    notifyAutoReloadBlockerChanged()
  }
  activePushActivationRelease = release
  activePushActivationTimer = setTimeout(release, Math.max(0, timeoutMs))
  return release
}

const SHARE_IN_LOCK_MAX_MS = 1_500

let activeShareInRelease: (() => void) | null = null
let activeShareInTimer: ReturnType<typeof setTimeout> | undefined

export function releaseShareInLock(): void {
  activeShareInRelease?.()
}

export function armShareInLock(timeoutMs = SHARE_IN_LOCK_MAX_MS): () => void {
  releaseShareInLock()
  const unregister = registerAutoReloadBlocker(() => true)
  notifyAutoReloadBlockerChanged()
  const release = () => {
    if (activeShareInRelease !== release) return
    activeShareInRelease = null
    if (activeShareInTimer !== undefined) {
      clearTimeout(activeShareInTimer)
      activeShareInTimer = undefined
    }
    unregister()
    notifyAutoReloadBlockerChanged()
  }
  activeShareInRelease = release
  activeShareInTimer = setTimeout(release, Math.max(0, timeoutMs))
  return release
}
