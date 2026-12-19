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
  return () => {
    autoReloadCleanlinessProbes.delete(isClean)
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
  let released = false
  const release = () => {
    if (released) return
    released = true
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
