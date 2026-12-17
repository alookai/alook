export interface TtlEntry<T> {
  value: T
  expiresAt: number
}

export function setBoundedMapEntry<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  refreshOrder = true,
): void {
  if (refreshOrder && map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function getUnexpiredEntry<K, V>(
  map: Map<K, TtlEntry<V>>,
  key: K,
  nowMs: number,
): { hit: true; value: V } | { hit: false } {
  const entry = map.get(key)
  if (!entry) return { hit: false }
  if (entry.expiresAt <= nowMs) {
    map.delete(key)
    return { hit: false }
  }
  return { hit: true, value: entry.value }
}
