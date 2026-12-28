import { hashKey } from "@tanstack/react-query"
import { hasVirtualProps } from "@tanstack/react-db"
import { communityKeys } from "@/lib/query-keys"
import type { CommunityDbRegistry } from "./collections"
import { communityCollectionSchemas, type CommunityCollectionName, type CommunityCollectionRows } from "@alook/shared/community-cache"

const acceptedViews = new WeakMap<CommunityDbRegistry, {
  collectionQueryHashes: Map<CommunityCollectionName, string>
  liveIndexes: Map<CommunityCollectionName, { rows: readonly unknown[]; map: Map<string, unknown> }>
  rows: WeakMap<object, Map<CommunityCollectionName, object | null>>
  snapshots: WeakMap<readonly unknown[], Map<CommunityCollectionName, readonly object[]>>
}>()

function getAcceptedView(registry: CommunityDbRegistry) {
  let view = acceptedViews.get(registry)
  if (!view) {
    view = {
      collectionQueryHashes: new Map(),
      liveIndexes: new Map(),
      rows: new WeakMap(),
      snapshots: new WeakMap(),
    }
    acceptedViews.set(registry, view)
  }
  return view
}

function getCollectionQueryData<T>(
  registry: CommunityDbRegistry,
  name: CommunityCollectionName,
): T | undefined {
  const view = getAcceptedView(registry)
  let queryHash = view.collectionQueryHashes.get(name)
  if (queryHash === undefined) {
    const queryKey = communityKeys.communityDbCollection(registry.scopeId, name)
    queryHash = registry.queryClient.defaultQueryOptions({ queryKey }).queryHash ?? hashKey(queryKey)
    view.collectionQueryHashes.set(name, queryHash)
  }
  return registry.queryClient.getQueryCache().get(queryHash)?.state.data as T | undefined
}

function patchLiveIndex<N extends CommunityCollectionName>(
  registry: CommunityDbRegistry,
  name: N,
  prevRows: readonly unknown[] | undefined,
  deletes: readonly string[],
  changed: readonly CommunityCollectionRows[N][],
  getKey: (row: CommunityCollectionRows[N]) => string,
) {
  const afterRows = getCollectionQueryData<readonly unknown[]>(registry, name)
  if (!afterRows || afterRows === prevRows) return
  const view = getAcceptedView(registry)
  const live = view.liveIndexes.get(name)
  if (!live || live.rows !== prevRows) return
  for (const key of deletes) live.map.delete(key)
  for (const row of changed) live.map.set(getKey(row), row)
  if (live.map.size === afterRows.length) {
    live.rows = afterRows
  } else {
    view.liveIndexes.delete(name)
  }
}

function invalidateStaleLiveIndex(registry: CommunityDbRegistry, name: CommunityCollectionName) {
  const view = acceptedViews.get(registry)
  const live = view?.liveIndexes.get(name)
  if (!live) return
  const afterRows = getCollectionQueryData<readonly unknown[]>(registry, name)
  if (afterRows !== live.rows) view!.liveIndexes.delete(name)
}

function validateAcceptedRow<N extends CommunityCollectionName>(
  view: ReturnType<typeof getAcceptedView>,
  name: N,
  row: unknown,
): CommunityCollectionRows[N] | undefined {
  if (row === null || typeof row !== "object") return
  let verified = view.rows.get(row)
  if (!verified) { verified = new Map(); view.rows.set(row, verified) }
  if (!verified.has(name)) {
    const parsed = communityCollectionSchemas[name].safeParse(communityRowData(row))
    verified.set(name, parsed.success ? parsed.data : null)
  }
  return (verified.get(name) ?? undefined) as CommunityCollectionRows[N] | undefined
}
type AfterWrite = () => void | Promise<unknown>
type WriteScope = { completions: Promise<void>[]; after: Map<object | string, AfterWrite>; validated: Map<CommunityCollectionName, WeakSet<object>> }
const writeScopes = new WeakMap<CommunityDbRegistry, WriteScope>()

export function withCommunityCollectionWrites<T>(registry: CommunityDbRegistry, publish: () => T, assertCurrent?: () => void): T | Promise<T> {
  if (writeScopes.has(registry)) return publish()
  const generation = registry.runtime.lifecycle.get().generation
  const accountEpoch = registry.runtime.ws.get().profileAccountEpoch
  const guard = assertCurrent ?? (() => {
    if (!registry.runtime.lifecycle.get().active || registry.runtime.lifecycle.get().generation !== generation
      || registry.runtime.ws.get().profileAccountEpoch !== accountEpoch) throw new DOMException("Retired community owner", "AbortError")
  })
  const scope: WriteScope = { completions: [], after: new Map(), validated: new Map() }
  writeScopes.set(registry, scope)
  let result: T
  try { result = publish() }
  catch (error) { void Promise.allSettled(scope.completions); throw error }
  finally { writeScopes.delete(registry) }
  const finish = () => {
    guard()
    let completion: Promise<unknown> | undefined
    for (const after of scope.after.values()) {
      const publish = () => { guard(); return after() }
      if (completion) completion = completion.then(publish)
      else {
        const next = publish()
        if (next instanceof Promise) completion = next
      }
    }
    return completion ? completion.then(() => { guard(); return result }) : result
  }
  return scope.completions.length ? Promise.all(scope.completions).then(finish) : finish()
}

export function afterCommunityCollectionWrites(registry: CommunityDbRegistry, publish: AfterWrite, key: object | string = publish) {
  const scope = writeScopes.get(registry)
  if (scope) scope.after.set(key, () => withCommunityCollectionWrites(registry, publish))
  else return publish()
}

function trackWrite(registry: CommunityDbRegistry, completion: Promise<void>) {
  const scope = writeScopes.get(registry)
  if (scope) { scope.completions.push(completion); void completion.catch(() => undefined) }
  return completion
}

function recoverCommunityCollection(registry: CommunityDbRegistry, name: CommunityCollectionName) {
  const collection = registry.collections[name]
  if (collection.status !== "error") return
  const queryKey = communityKeys.communityDbCollection(registry.scopeId, name)
  const cache = registry.queryClient.getQueryCache()
  const query = cache.find({ queryKey, exact: true })
  if (!query || query.state.data === undefined) return
  const snapshot = query.state.data, updatedAt = query.state.dataUpdatedAt
  const generation = registry.runtime.lifecycle.get().generation
  const accountEpoch = registry.runtime.ws.get().profileAccountEpoch
  const release = cache.subscribe(event => {
    if (event.type === "removed" && event.query === query && registry.runtime.lifecycle.get().active
      && registry.runtime.lifecycle.get().generation === generation && registry.runtime.ws.get().profileAccountEpoch === accountEpoch) {
      registry.queryClient.setQueryData(queryKey, snapshot, { updatedAt })
    }
  })
  try { return trackWrite(registry, collection.reload()) }
  finally { release() }
}

export function parseCommunityCollectionRows<N extends CommunityCollectionName>(registry: CommunityDbRegistry, name: N, rows: readonly unknown[]): CommunityCollectionRows[N][] {
  const scope = writeScopes.get(registry)
  let validated = scope?.validated.get(name)
  if (scope && !validated) { validated = new WeakSet(); scope.validated.set(name, validated) }
  const view = getAcceptedView(registry)
  return rows.map(row => {
    if (
      registry.collections[name].status === "ready"
      && row !== null
      && typeof row === "object"
      && (validated?.has(row) || view.rows.get(row)?.get(name) === row)
    ) {
      return row as CommunityCollectionRows[N]
    }
    const parsed = communityCollectionSchemas[name].parse(communityRowData(row)) as CommunityCollectionRows[N]
    validated?.add(parsed)
    let verified = view.rows.get(parsed)
    if (!verified) { verified = new Map(); view.rows.set(parsed, verified) }
    verified.set(name, parsed)
    return parsed
  })
}

export function readCommunityCollectionRows<N extends CommunityCollectionName>(registry: CommunityDbRegistry, name: N): CommunityCollectionRows[N][] {
  const view = getAcceptedView(registry)
  const values = getCollectionQueryData<readonly unknown[]>(registry, name)
  if (values) {
    let byName = view.snapshots.get(values)
    const cached = byName?.get(name)
    if (cached) return cached.slice() as CommunityCollectionRows[N][]
    const parsedRows: CommunityCollectionRows[N][] = []
    for (const row of values) {
      const parsed = validateAcceptedRow(view, name, row)
      if (parsed !== undefined) parsedRows.push(parsed)
    }
    if (!byName) { byName = new Map(); view.snapshots.set(values, byName) }
    byName.set(name, parsedRows)
    return parsedRows.slice()
  }
  const parsedRows: CommunityCollectionRows[N][] = []
  for (const row of registry.collections[name].values()) {
    const parsed = validateAcceptedRow(view, name, row)
    if (parsed !== undefined) parsedRows.push(parsed)
  }
  return parsedRows
}

export function readCommunityCollectionRow<N extends CommunityCollectionName>(registry: CommunityDbRegistry, name: N, key: string): CommunityCollectionRows[N] | undefined {
  if (!registry.runtime.lifecycle.get().active) return
  const view = getAcceptedView(registry)
  const rows = getCollectionQueryData<readonly unknown[]>(registry, name)
  const collection = registry.collections[name]
  let row: unknown
  if (rows) {
    let live = view.liveIndexes.get(name)
    if (!live || live.rows !== rows) {
      const getKey = (item: unknown) => (collection.getKeyFromItem as (item: unknown) => string).call(collection, item)
      const map = new Map<string, unknown>()
      for (const value of rows) {
        if (value !== null && typeof value === "object") map.set(getKey(value), value)
      }
      live = { rows, map }
      view.liveIndexes.set(name, live)
    }
    row = live.map.get(key)
  } else row = collection.get(key)
  return validateAcceptedRow(view, name, row)
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isRowValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let i = 0; i < left.length; i += 1) {
      if (!isRowValueEqual(left[i], right[i])) return false
    }
    return true
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false
  const leftRec = left as Record<string, unknown>
  const rightRec = right as Record<string, unknown>
  for (const key in rightRec) {
    if (!Object.prototype.hasOwnProperty.call(rightRec, key)) continue
    const rv = rightRec[key]
    if (rv === undefined) continue
    if (!isRowValueEqual(leftRec[key], rv)) return false
  }
  for (const key in leftRec) {
    if (!Object.prototype.hasOwnProperty.call(leftRec, key)) continue
    if (leftRec[key] !== undefined && rightRec[key] === undefined) return false
  }
  return true
}

function changedRow<T extends object>(previous: unknown, next: T): T | undefined {
  if (previous === undefined) return next
  if (previous === next) return
  const previousData = communityRowData(previous)
  if (previousData === null || typeof previousData !== "object") return next
  if (isRowValueEqual(previousData, next)) return
  const prevRec = previousData as Record<string, unknown>
  const nextRec = next as Record<string, unknown>
  let cleared: Record<string, unknown> | undefined
  for (const key in prevRec) {
    if (!Object.prototype.hasOwnProperty.call(prevRec, key) || key in nextRec) continue
    cleared ??= {}
    cleared[key] = undefined
  }
  return cleared ? ({ ...cleared, ...next } as T) : next
}

export function writeCommunityCollectionChanges<N extends CommunityCollectionName>(registry: CommunityDbRegistry, name: N, incoming: readonly unknown[], removed: readonly string[] = []) {
  if (!registry.runtime.lifecycle.get().active) throw new DOMException("Retired community owner", "AbortError")
  type Row = CommunityCollectionRows[N]
  const verified = parseCommunityCollectionRows(registry, name, incoming)
  const collection = registry.collections[name] as {
    status: string
    getKeyFromItem: (row: Row) => string
    utils: { writeBatch: (callback: () => void) => Promise<void>; writeDelete: (keys: string[]) => void; writeUpsert: (rows: Row[]) => void }
  }
  const getKey = (row: Row) => collection.getKeyFromItem(row)
  const keys = verified.map(getKey)
  const keySet = new Set(keys)
  if ([...keys, ...removed].some(key => typeof key !== "string" || key.length === 0) || keySet.size !== keys.length
    || removed.some(key => keySet.has(key))) throw new Error("Invalid canonical row identity")
  const changed = verified.flatMap(row => {
    const next = changedRow(readCommunityCollectionRow(registry, name, getKey(row)), row)
    return next ? [next] : []
  })
  const deletes = [...new Set(removed)].filter(key => readCommunityCollectionRow(registry, name, key) !== undefined)
  if (!changed.length && !deletes.length) return verified.length ? recoverCommunityCollection(registry, name) : undefined
  if (collection.status !== "ready") {
    const queryKey = communityKeys.communityDbCollection(registry.scopeId, name)
    const previous = getCollectionQueryData<Row[]>(registry, name) ?? []
    const replacements = new Map(changed.map(row => [getKey(row), row]))
    const deleted = new Set(deletes)
    const next = previous.flatMap(row => {
      const key = getKey(row)
      const replacement = replacements.get(key)
      replacements.delete(key)
      return deleted.has(key) ? [] : [replacement ?? row]
    })
    registry.queryClient.setQueryData(queryKey, [...next, ...replacements.values()])
    return recoverCommunityCollection(registry, name)
  }
  const prevRows = getCollectionQueryData<readonly unknown[]>(registry, name)
  const completion = collection.utils.writeBatch(() => {
    if (deletes.length) collection.utils.writeDelete(deletes)
    if (changed.length) collection.utils.writeUpsert(changed)
  })
  patchLiveIndex(registry, name, prevRows, deletes, changed, getKey)
  return trackWrite(registry, completion.then(() => {
    invalidateStaleLiveIndex(registry, name)
  }))
}

export function communityRowData(row: unknown) {
  return row !== null && typeof row === "object" && hasVirtualProps(row)
    ? Object.fromEntries(Object.entries(row).filter(([key]) => !["$hasPendingWrites", "$synced", "$origin", "$key", "$collectionId"].includes(key)))
    : row
}

export function writeCommunityCollectionRows<N extends CommunityCollectionName>(
  registry: CommunityDbRegistry,
  name: N,
  rows: readonly unknown[],
  getKey: (row: CommunityCollectionRows[N]) => string,
  options?: { updatedAt: number },
) {
  if (!registry.runtime.lifecycle.get().active) throw new DOMException("Retired community owner", "AbortError")
  type Row = CommunityCollectionRows[N]
  const verified = parseCommunityCollectionRows(registry, name, rows)
  const keys = verified.map(getKey)
  if (keys.some(key => typeof key !== "string" || key.length === 0) || new Set(keys).size !== keys.length) throw new Error("Invalid canonical row identity")
  const collection = registry.collections[name] as {
    status: string
    keys: () => IterableIterator<string>
    getKeyFromItem: (row: Row) => string
    get: (key: string) => Row | undefined
    utils: {
      writeBatch: (callback: () => void) => Promise<void>
      writeDelete: (keys: string[]) => void
      writeUpsert: (rows: Row[]) => void
    }
  }
  const committed = getCollectionQueryData<Row[]>(registry, name)
  if (collection.status !== "ready") {
    const next = verified
    registry.queryClient.setQueryData(
      communityKeys.communityDbCollection(registry.scopeId, name),
      next,
      options,
    )
    return recoverCommunityCollection(registry, name)
  }
  const previousByKey = committed === undefined ? undefined : new Map(committed.map((row) => [collection.getKeyFromItem(row), row]))
  const nextKeys = new Set(keys)
  const removed = Array.from(previousByKey?.keys() ?? collection.keys()).filter((key) => !nextKeys.has(key))
  const changed = verified.flatMap((row) => {
    const previous = previousByKey === undefined ? collection.get(getKey(row)) : previousByKey.get(getKey(row))
    const changed = changedRow(previous, row)
    return changed ? [changed] : []
  })
  if (removed.length === 0 && changed.length === 0) {
    return
  }
  const completion = collection.utils.writeBatch(() => {
    if (removed.length > 0) collection.utils.writeDelete(removed)
    if (changed.length > 0) collection.utils.writeUpsert(changed)
  })
  patchLiveIndex(registry, name, committed, removed, changed, getKey)
  return trackWrite(registry, completion.then(() => {
    invalidateStaleLiveIndex(registry, name)
  }))
}
