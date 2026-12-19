import { Store, useSelector } from "@tanstack/react-store"
import { registerWorkLifecycleHooks } from "@/lib/community/work/work-lifecycle-hooks"
import { notifyAutoReloadBlockerChanged, registerAutoReloadBlocker } from "@/lib/service-worker/auto-reload-guard"
import { clearWorkThreadPromptRestores } from "@/stores/community/work-prompt-restore"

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
let unregisterDraftOptionsFailureBlocker: (() => void) | null = null

function setDraftOptionsWriteFailed(failed: boolean): void {
  if (failed) {
    unregisterDraftOptionsFailureBlocker ??= registerAutoReloadBlocker(() => true)
    notifyAutoReloadBlockerChanged()
    return
  }
  if (!unregisterDraftOptionsFailureBlocker) return
  unregisterDraftOptionsFailureBlocker()
  unregisterDraftOptionsFailureBlocker = null
  notifyAutoReloadBlockerChanged()
}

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
  setDraftOptionsWriteFailed(false)
  clearWorkThreadPromptRestores()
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
      setDraftOptionsWriteFailed(false)
    } catch {
      setDraftOptionsWriteFailed(true)
      return
    }
  }
}

export function extractAvailableWorkRuntimeIds(
  machine: { availableRuntimes?: ReadonlyArray<string | { id: string; status?: string }> } | undefined,
): string[] {
  const raw = machine?.availableRuntimes
  if (!raw || raw.length === 0) return []
  const healthy: string[] = []
  const all: string[] = []
  for (const entry of raw) {
    const id = typeof entry === "string" ? entry : entry.id
    if (!id) continue
    all.push(id)
    if (typeof entry === "string" || entry.status !== "unhealthy") healthy.push(id)
  }
  return healthy.length > 0 ? healthy : all
}

function isRuntimeAllowed(
  runtime: string | null | undefined,
  availableRuntimes?: readonly string[],
): runtime is string {
  if (!runtime) return false
  if (!availableRuntimes || availableRuntimes.length === 0) return true
  return availableRuntimes.includes(runtime)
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

function readCachedWorkDraftOptions(
  projectId: string | null | undefined,
  options?: {
    allowGlobalFallback?: boolean
    availableRuntimes?: readonly string[]
  },
): WorkDraftScopeOptions | null {
  const availableRuntimes = options?.availableRuntimes
  const exact = readExactCachedWorkDraftOptions(projectId)
  if (exact && isRuntimeAllowed(exact.runtime, availableRuntimes)) {
    return exact
  }
  if (options?.allowGlobalFallback === false) {
    return null
  }
  const global = readGlobalCachedWorkDraftOptions()
  if (global && isRuntimeAllowed(global.runtime, availableRuntimes)) {
    return global
  }
  return null
}

export function pickRecentWorkThreadOptions(
  threads: ReadonlyArray<{
    projectId: string | null
    runtime: string
    model: string | null
    effort: string | null
    archivedAt?: string | null
  }> | undefined,
  projectId: string | null | undefined,
  availableRuntimes?: readonly string[],
): WorkDraftScopeOptions | null {
  if (!threads || threads.length === 0) return null
  let anyScope: WorkDraftScopeOptions | null = null
  const normalizedProjectId = projectId ?? null
  for (const thread of threads) {
    if (thread.archivedAt || !isRuntimeAllowed(thread.runtime, availableRuntimes)) continue
    const candidate: WorkDraftScopeOptions = {
      runtime: thread.runtime,
      model: thread.model ?? null,
      effort: thread.effort ?? null,
    }
    if ((thread.projectId ?? null) === normalizedProjectId) return candidate
    if (!anyScope) anyScope = candidate
  }
  return anyScope
}

export function resolveWorkDraftOptions(input: {
  projectId: string | null | undefined
  draftRuntime: string | null
  draftModel: string | null
  draftEffort: string | null
  defaultRuntime?: string | null
  defaultModel?: string | null
  defaultEffort?: string | null
  recentFallback?: WorkDraftScopeOptions | null
  fallbackRuntime: string
  availableRuntimes?: readonly string[]
}): { runtime: string; model: string | null; effort: string | null } {
  const { availableRuntimes, fallbackRuntime } = input
  const hasExplicitDefaults = Boolean(
    input.defaultRuntime || input.defaultModel || input.defaultEffort,
  )

  if (input.draftRuntime !== null) {
    if (isRuntimeAllowed(input.draftRuntime, availableRuntimes)) {
      return {
        runtime: input.draftRuntime,
        model: input.draftModel,
        effort: input.draftEffort,
      }
    }
    const runtimeFallback = !hasExplicitDefaults ? readCachedWorkRuntimeModel(fallbackRuntime) : null
    return {
      runtime: fallbackRuntime,
      model: runtimeFallback?.model ?? null,
      effort: runtimeFallback?.effort ?? null,
    }
  }

  if (hasExplicitDefaults) {
    if (input.defaultRuntime && !isRuntimeAllowed(input.defaultRuntime, availableRuntimes)) {
      return {
        runtime: fallbackRuntime,
        model: null,
        effort: null,
      }
    }
    return {
      runtime: input.defaultRuntime ?? fallbackRuntime,
      model: input.defaultModel ?? null,
      effort: input.defaultEffort ?? null,
    }
  }

  const cached = readCachedWorkDraftOptions(input.projectId, { availableRuntimes })
  if (cached && cached.runtime) {
    return {
      runtime: cached.runtime,
      model: cached.model,
      effort: cached.effort,
    }
  }

  if (input.recentFallback?.runtime && isRuntimeAllowed(input.recentFallback.runtime, availableRuntimes)) {
    return {
      runtime: input.recentFallback.runtime,
      model: input.recentFallback.model,
      effort: input.recentFallback.effort,
    }
  }

  const runtimeFallback = readCachedWorkRuntimeModel(fallbackRuntime)
  return {
    runtime: fallbackRuntime,
    model: runtimeFallback?.model ?? null,
    effort: runtimeFallback?.effort ?? null,
  }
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
  input: Omit<WorkDraftTarget, "revision"> & {
    hasExplicitDefaults?: boolean
    availableRuntimes?: readonly string[]
    recentFallback?: WorkDraftScopeOptions | null
  },
): void {
  const { hasExplicitDefaults, availableRuntimes, recentFallback, ...target } = input
  const targetRuntimeValid = isRuntimeAllowed(target.runtime, availableRuntimes)
  const fallbackMachineRuntime =
    availableRuntimes && availableRuntimes.length > 0 ? availableRuntimes[0]! : null

  if (hasExplicitDefaults) {
    const runtime = targetRuntimeValid
      ? target.runtime
      : (target.runtime ? fallbackMachineRuntime : null)
    const runtimeChanged = Boolean(target.runtime && runtime !== target.runtime)
    workDraftStore.setState((prev) => ({
      ...target,
      runtime,
      model: runtimeChanged ? null : target.model,
      effort: runtimeChanged ? null : target.effort,
      revision: prev.revision + 1,
    }))
    return
  }

  const cached = readCachedWorkDraftOptions(target.projectId, { availableRuntimes })
  const inherited = cached ?? (
    recentFallback?.runtime && isRuntimeAllowed(recentFallback.runtime, availableRuntimes)
      ? recentFallback
      : null
  )
  const runtime = inherited?.runtime
    ?? (targetRuntimeValid ? target.runtime : (target.runtime ? fallbackMachineRuntime : null))
  const runtimeChangedFromTarget = Boolean(target.runtime && runtime && runtime !== target.runtime)
  const runtimeFallback = !inherited && runtime ? readCachedWorkRuntimeModel(runtime) : null
  const model = inherited
    ? inherited.model
    : runtimeChangedFromTarget
      ? (runtimeFallback?.model ?? null)
      : (target.model ?? runtimeFallback?.model ?? null)
  const effort = inherited
    ? inherited.effort
    : runtimeChangedFromTarget
      ? (runtimeFallback?.effort ?? null)
      : (target.effort ?? runtimeFallback?.effort ?? null)
  workDraftStore.setState((prev) => ({
    ...target,
    runtime,
    model,
    effort,
    revision: prev.revision + 1,
  }))
}

export function openWorkDraftForTarget(input: {
  projectId: string | null
  machineId: string | null
  cwd: string | null
  gitBranch?: string | null
  runtime?: string | null
  model?: string | null
  effort?: string | null
  targetMachine?: { id: string; availableRuntimes?: ReadonlyArray<string | { id: string; status?: string }> }
  recentThreads?: ReadonlyArray<{
    projectId: string | null
    runtime: string
    model: string | null
    effort: string | null
    archivedAt?: string | null
  }>
}): void {
  const availableRuntimes = extractAvailableWorkRuntimeIds(input.targetMachine)
  const hasExplicitDefaults = Boolean(input.runtime || input.model || input.effort)
  openWorkDraft({
    projectId: input.projectId,
    machineId: input.machineId ?? input.targetMachine?.id ?? null,
    cwd: input.cwd,
    gitBranch: input.gitBranch ?? null,
    runtime: input.runtime ?? null,
    model: input.model ?? null,
    effort: input.effort ?? null,
    hasExplicitDefaults,
    availableRuntimes,
    recentFallback: hasExplicitDefaults
      ? null
      : pickRecentWorkThreadOptions(input.recentThreads, input.projectId, availableRuntimes),
  })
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
