import { Store, useSelector } from "@tanstack/react-store"
import { registerWorkLifecycleHooks } from "@/lib/community/work/work-lifecycle-hooks"

export const WORK_DRAFT_CHANNEL_ID = "new"

const LOCAL_STORAGE_OWNER_KEY = "community:localStorageOwner"
const DRAFT_OPTIONS_STORAGE_PREFIX = "alook:work-threads:draft-options:"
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
let optionsCache: { key: string; map: Record<string, WorkDraftScopeOptions> } | null = null

function workDraftScopeKey(projectId: string | null | undefined): string {
  return projectId ? `project:${projectId}` : "scratch"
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
  if (cachedOwner !== null) return cachedOwner
  try {
    cachedOwner = window.localStorage.getItem(LOCAL_STORAGE_OWNER_KEY) || "default"
  } catch {
    cachedOwner = "default"
  }
  return cachedOwner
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
  if (optionsCache && optionsCache.key === key) {
    return optionsCache
  }
  let raw: string | null = null
  if (typeof window !== "undefined") {
    try {
      raw = window.localStorage.getItem(key)
    } catch {
      raw = null
    }
  }
  const map = parseDraftOptionsMap(raw)
  optionsCache = { key, map }
  return optionsCache
}

function writeDraftScopeOptions(scopeKey: string, next: WorkDraftScopeOptions): void {
  const { key, map } = readDraftOptionsMap()
  const updated: Record<string, WorkDraftScopeOptions> = {}
  const keys = Object.keys(map).filter((k) => k !== scopeKey)
  const trimStart = Math.max(0, keys.length - (MAX_CACHED_DRAFT_SCOPES - 1))
  for (let i = trimStart; i < keys.length; i += 1) {
    const existingKey = keys[i]!
    const entry = map[existingKey]
    if (entry) updated[existingKey] = entry
  }
  updated[scopeKey] = next
  optionsCache = { key, map: updated }
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(key, JSON.stringify(updated))
    } catch {
      return
    }
  }
}

export function readCachedWorkDraftOptions(
  projectId: string | null | undefined,
): WorkDraftScopeOptions | null {
  const scopeKey = workDraftScopeKey(projectId)
  return readDraftOptionsMap().map[scopeKey] ?? null
}

export function openWorkDraft(input: Omit<WorkDraftTarget, "revision">): void {
  const cached = readCachedWorkDraftOptions(input.projectId)
  workDraftStore.setState((prev) => ({
    ...input,
    runtime: cached?.runtime ?? input.runtime,
    model: cached ? cached.model : input.model,
    effort: cached ? cached.effort : input.effort,
    revision: prev.revision + 1,
  }))
}

export function patchWorkDraft(
  patch: Partial<Pick<WorkDraftTarget, "runtime" | "model" | "effort">>,
  scopeProjectId?: string | null,
): void {
  let savedScopeKey: string | null = null
  let savedOptions: WorkDraftScopeOptions | null = null
  workDraftStore.setState((prev) => {
    const targetProjectId = scopeProjectId !== undefined ? scopeProjectId : prev.projectId
    const scopeKey = workDraftScopeKey(targetProjectId)
    const fallback = prev.revision === 0 ? readCachedWorkDraftOptions(targetProjectId) : null
    const runtime = patch.runtime !== undefined ? patch.runtime : (prev.runtime ?? fallback?.runtime ?? null)
    const model = patch.model !== undefined ? patch.model : (prev.revision === 0 && fallback ? fallback.model : prev.model)
    const effort = patch.effort !== undefined ? patch.effort : (prev.revision === 0 && fallback ? fallback.effort : prev.effort)
    savedScopeKey = scopeKey
    savedOptions = { runtime, model, effort }
    return {
      ...prev,
      runtime,
      model,
      effort,
    }
  })
  if (savedScopeKey && savedOptions) {
    writeDraftScopeOptions(savedScopeKey, savedOptions)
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
