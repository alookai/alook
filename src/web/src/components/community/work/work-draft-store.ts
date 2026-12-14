import { Store, useSelector } from "@tanstack/react-store"
import { registerWorkLifecycleHooks } from "@/lib/community/work/work-lifecycle-hooks"

export const WORK_DRAFT_CHANNEL_ID = "new"

const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"
const DRAFT_OPTIONS_STORAGE_PREFIX = "alook:work-threads:draft-options:"
const GLOBAL_DEFAULT_SCOPE_KEY = "__default__"
const RUNTIME_MODEL_SCOPE_PREFIX = "__runtime__:"
const MAX_CACHED_DRAFT_SCOPES = 64

export type WorkDraftScopeOptions = {
  runtime: string | null
  model: string | null
  effort: string | null
}

export type WorkDraftTarget = {
  projectId: string | null
  machineId: string | null
  cwd: string | null
  gitBranch: string | null
  runtime: string | null
  model: string | null
  effort: string | null
  revision: number
}

const INITIAL_WORK_DRAFT: WorkDraftTarget = {
  projectId: null,
  machineId: null,
  cwd: null,
  gitBranch: null,
  runtime: null,
  model: null,
  effort: null,
  revision: 0,
}

const workDraftStore = new Store<WorkDraftTarget>(INITIAL_WORK_DRAFT)

let cachedOwner: string | null = null
let optionsCache: { key: string; raw: string | null; map: Record<string, WorkDraftScopeOptions> } | null = null

function workDraftScopeKey(projectId: string | null | undefined): string {
  return projectId ? `project:${projectId}` : "scratch"
}

function workRuntimeModelScopeKey(runtime: string): string {
  return `${RUNTIME_MODEL_SCOPE_PREFIX}${runtime}`
}

export function workDraftComposerKey(projectId: string | null | undefined): string {
  return `work-draft:${workDraftScopeKey(projectId)}`
}

function invalidateDraftOptionsMemoryCache(): void {
  cachedOwner = null
  optionsCache = null
}

function resetDraftStateForAccountSwitch(): void {
  invalidateDraftOptionsMemoryCache()
  workDraftStore.setState((prev) => ({
    ...INITIAL_WORK_DRAFT,
    revision: prev.revision + 1,
  }))
}

registerWorkLifecycleHooks("work-draft", {
  onResetAccount: resetDraftStateForAccountSwitch,
  onInvalidatePrefs: invalidateDraftOptionsMemoryCache,
})

function resolveStorageScope(): string {
  if (typeof window === "undefined") return "default"
  if (cachedOwner !== null && cachedOwner !== "default") return cachedOwner
  try {
    const owner = window.localStorage.getItem(LOCAL_STORAGE_OWNER_KEY)
    if (owner) {
      cachedOwner = owner
      return owner
    }
  } catch {
    return "default"
  }
  return "default"
}

function parseDraftOptionsMap(raw: string | null): Record<string, WorkDraftScopeOptions> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, WorkDraftScopeOptions> = {}
    for (const [scopeKey, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!scopeKey || !entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const obj = entry as Record<string, unknown>
      const runtime = typeof obj.runtime === "string" && obj.runtime.length > 0 ? obj.runtime : null
      const model = typeof obj.model === "string" && obj.model.length > 0 ? obj.model : null
      const effort = typeof obj.effort === "string" && obj.effort.length > 0 ? obj.effort : null
      out[scopeKey] = { runtime, model, effort }
    }
    return out
  } catch {
    return {}
  }
}

function readDraftOptionsMap(): { key: string; map: Record<string, WorkDraftScopeOptions> } {
  const key = `${DRAFT_OPTIONS_STORAGE_PREFIX}${resolveStorageScope()}`
  let raw: string | null = null
  if (typeof window !== "undefined") {
    try {
      raw = window.localStorage.getItem(key)
    } catch {
      raw = null
    }
  }
  if (optionsCache && optionsCache.key === key && optionsCache.raw === raw) {
    return optionsCache
  }
  const map = parseDraftOptionsMap(raw)
  optionsCache = { key, raw, map }
  return optionsCache
}

function writeDraftScopeEntries(entries: ReadonlyArray<readonly [string, WorkDraftScopeOptions]>): void {
  if (entries.length === 0) return
  const { key, map } = readDraftOptionsMap()
  const incomingKeys = new Set(entries.map(([scopeKey]) => scopeKey))
  const updated: Record<string, WorkDraftScopeOptions> = {}
  const existingKeys = Object.keys(map).filter((k) => !incomingKeys.has(k))
  const maxExisting = Math.max(0, MAX_CACHED_DRAFT_SCOPES - entries.length)
  const trimStart = Math.max(0, existingKeys.length - maxExisting)
  for (let i = trimStart; i < existingKeys.length; i += 1) {
    const existingKey = existingKeys[i]!
    const entry = map[existingKey]
    if (entry) updated[existingKey] = entry
  }
  for (const [scopeKey, value] of entries) {
    updated[scopeKey] = value
  }
  const serialized = JSON.stringify(updated)
  optionsCache = { key, raw: serialized, map: updated }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(key, serialized)
    } catch {
      return
    }
  }
}

function readExactCachedWorkDraftOptions(
  projectId: string | null | undefined,
): WorkDraftScopeOptions | null {
  const scopeKey = workDraftScopeKey(projectId)
  return readDraftOptionsMap().map[scopeKey] ?? null
}

function readGlobalCachedWorkDraftOptions(): WorkDraftScopeOptions | null {
  return readDraftOptionsMap().map[GLOBAL_DEFAULT_SCOPE_KEY] ?? null
}

export function readCachedWorkRuntimeModel(
  runtime: string | null | undefined,
): { model: string | null; effort: string | null } | null {
  if (!runtime) return null
  const entry = readDraftOptionsMap().map[workRuntimeModelScopeKey(runtime)]
  if (!entry) return null
  return { model: entry.model, effort: entry.effort }
}

export function readCachedWorkDraftOptions(
  projectId: string | null | undefined,
): WorkDraftScopeOptions | null {
  return readExactCachedWorkDraftOptions(projectId) ?? readGlobalCachedWorkDraftOptions()
}

export function rememberWorkRuntimeDefaults(
  scopeProjectId: string | null | undefined,
  options: WorkDraftScopeOptions,
): void {
  const scopeKey = workDraftScopeKey(scopeProjectId)
  const entries: Array<readonly [string, WorkDraftScopeOptions]> = [
    [scopeKey, options],
    [GLOBAL_DEFAULT_SCOPE_KEY, options],
  ]
  if (options.runtime) {
    entries.push([workRuntimeModelScopeKey(options.runtime), options])
  }
  writeDraftScopeEntries(entries)
}

export function openWorkDraft(
  input: Omit<WorkDraftTarget, "revision"> & { hasExplicitDefaults?: boolean },
): void {
  const { hasExplicitDefaults, ...target } = input
  const exactCached = readExactCachedWorkDraftOptions(target.projectId)
  const globalCached = readGlobalCachedWorkDraftOptions()
  const cached = exactCached ?? (hasExplicitDefaults ? null : globalCached)
  const runtime = cached?.runtime ?? target.runtime
  const runtimeFallback = !cached && !hasExplicitDefaults && runtime ? readCachedWorkRuntimeModel(runtime) : null
  const model = cached
    ? cached.model
    : hasExplicitDefaults
      ? target.model
      : (target.model ?? runtimeFallback?.model ?? null)
  const effort = cached
    ? cached.effort
    : hasExplicitDefaults
      ? target.effort
      : (target.effort ?? runtimeFallback?.effort ?? null)
  workDraftStore.setState((prev) => ({
    ...target,
    runtime,
    model,
    effort,
    revision: prev.revision + 1,
  }))
}

export function patchWorkDraft(
  patch: Partial<Pick<WorkDraftTarget, "runtime" | "model" | "effort">>,
  scopeProjectId?: string | null,
): void {
  let savedProjectId: string | null = null
  let savedOptions: WorkDraftScopeOptions | null = null
  workDraftStore.setState((prev) => {
    const targetProjectId = scopeProjectId !== undefined ? scopeProjectId : prev.projectId
    const fallback = prev.runtime === null ? readCachedWorkDraftOptions(targetProjectId) : null
    const runtimeChanged = patch.runtime !== undefined && patch.runtime !== (prev.runtime ?? fallback?.runtime ?? null)
    const runtime = patch.runtime !== undefined ? patch.runtime : (prev.runtime ?? fallback?.runtime ?? null)
    const savedForRuntime = runtimeChanged && runtime ? readCachedWorkRuntimeModel(runtime) : null
    const model = patch.model !== undefined
      ? patch.model
      : runtimeChanged
        ? (savedForRuntime?.model ?? null)
        : (prev.runtime === null && fallback ? fallback.model : prev.model)
    const effort = patch.effort !== undefined
      ? patch.effort
      : runtimeChanged
        ? (savedForRuntime?.effort ?? null)
        : (prev.runtime === null && fallback ? fallback.effort : prev.effort)
    savedProjectId = targetProjectId
    savedOptions = { runtime, model, effort }
    return {
      ...prev,
      runtime,
      model,
      effort,
    }
  })
  if (savedOptions) {
    rememberWorkRuntimeDefaults(savedProjectId, savedOptions)
  }
}

export function resetWorkDraft(): void {
  workDraftStore.setState((prev) => ({
    ...INITIAL_WORK_DRAFT,
    revision: prev.revision + 1,
  }))
}

export function getWorkDraftRevision(): number {
  return workDraftStore.state.revision
}

export function useWorkDraft(): WorkDraftTarget {
  return useSelector(workDraftStore, (state) => state)
}

export function useWorkDraftProjectId(): string | null {
  return useSelector(workDraftStore, (state) => state.projectId)
}
