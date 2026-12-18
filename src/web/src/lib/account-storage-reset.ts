const listeners = new Set<() => void>()

export function registerAccountStorageResetListener(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyAccountStorageReset(): void {
  for (const listener of listeners) listener()
}
