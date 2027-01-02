const fetchReadyListeners = new Map<string, Set<() => void>>()
const fetchReadyVersions = new Map<string, number>()

export function getAnalyticsTimerFetchReadyVersion(key: string): number {
  return fetchReadyVersions.get(key) ?? 0
}

export function subscribeAnalyticsTimerFetchReady(key: string, listener: () => void): () => void {
  let set = fetchReadyListeners.get(key)
  if (!set) {
    set = new Set()
    fetchReadyListeners.set(key, set)
  }
  set.add(listener)
  return () => {
    const current = fetchReadyListeners.get(key)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) fetchReadyListeners.delete(key)
  }
}

export function notifyAnalyticsTimerFetchReady(key: string): void {
  fetchReadyVersions.set(key, (fetchReadyVersions.get(key) ?? 0) + 1)
  const listeners = fetchReadyListeners.get(key)
  if (!listeners) return
  for (const listener of [...listeners]) {
    try { listener() } catch {}
  }
}

export function resetAnalyticsTimerFetchReadySignals(): void {
  fetchReadyListeners.clear()
  fetchReadyVersions.clear()
}
