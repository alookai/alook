import type { MachineUpdateEntry } from "@/lib/community/ws/machine-update-status-events"

export type UserBarExtensionKind = "none" | "inbox" | "update" | "profile"

type UserBarUpdatePhase = "available" | "updating" | "retry"

export type UserBarUpdateState = {
  phase: UserBarUpdatePhase
  targetMachineIds: readonly string[]
  acceptedMachineIds: readonly string[]
  failedMachineIds: readonly string[]
  pendingMachineIds: readonly string[]
  failureReasons?: Readonly<Record<string, string>>
}

export type UserBarExtensionState = {
  active: UserBarExtensionKind
  updateTargetMachineIds: readonly string[]
}

export type UserBarExtensionAction =
  | {
      type: "update.sync"
      collapsed: boolean
      eligibleMachineIds: readonly string[]
      preserveActive?: boolean
    }
  | { type: "update.clear"; preserveActive?: boolean }
  | { type: "update.open"; allowAppUpdate?: boolean }
  | { type: "update.collapse" }
  | { type: "extension.open"; extension: "inbox" | "profile" }
  | { type: "extension.close"; extension?: UserBarExtensionKind }

export const initialUserBarExtensionState: UserBarExtensionState = {
  active: "none",
  updateTargetMachineIds: [],
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function deriveUserBarUpdateState(
  targetMachineIds: readonly string[],
  entries: ReadonlyMap<string, MachineUpdateEntry>,
): UserBarUpdateState | null {
  if (targetMachineIds.length === 0) return null
  const acceptedMachineIds: string[] = []
  const failedMachineIds: string[] = []
  const pendingMachineIds: string[] = []
  const failureReasons: Record<string, string> = {}
  let hasFailureReasons = false
  for (const id of targetMachineIds) {
    const entry = entries.get(id)
    if (!entry) continue
    if (entry.phase === "pending") pendingMachineIds.push(id)
    else if (entry.phase === "accepted") acceptedMachineIds.push(id)
    else {
      failedMachineIds.push(id)
      if (entry.reason) {
        failureReasons[id] = entry.reason
        hasFailureReasons = true
      }
    }
  }
  const phase: UserBarUpdatePhase = failedMachineIds.length > 0
    ? "retry"
    : acceptedMachineIds.length > 0 || pendingMachineIds.length > 0
      ? "updating"
      : "available"
  return {
    phase,
    targetMachineIds,
    acceptedMachineIds,
    failedMachineIds,
    pendingMachineIds,
    ...(hasFailureReasons ? { failureReasons } : {}),
  }
}

export function userBarExtensionReducer(
  state: UserBarExtensionState,
  action: UserBarExtensionAction,
): UserBarExtensionState {
  switch (action.type) {
    case "update.sync": {
      const nextIds = unique(action.eligibleMachineIds)
      if (nextIds.length === 0) {
        if (state.updateTargetMachineIds.length === 0 && (state.active !== "update" || action.preserveActive)) {
          return state
        }
        return {
          active: state.active === "update" && !action.preserveActive ? "none" : state.active,
          updateTargetMachineIds: [],
        }
      }
      if (state.updateTargetMachineIds.length > 0) {
        return sameValues(state.updateTargetMachineIds, nextIds)
          ? state
          : { ...state, updateTargetMachineIds: nextIds }
      }
      const nextActive = state.active === "update"
        ? "update"
        : !action.collapsed && state.active === "none"
          ? "update"
          : state.active
      return { active: nextActive, updateTargetMachineIds: nextIds }
    }
    case "update.clear": {
      const nextActive = state.active === "update" && !action.preserveActive ? "none" : state.active
      if (state.updateTargetMachineIds.length === 0 && nextActive === state.active) return state
      return { active: nextActive, updateTargetMachineIds: [] }
    }
    case "update.open":
      if (state.updateTargetMachineIds.length === 0 && !action.allowAppUpdate) return state
      return state.active === "update" ? state : { ...state, active: "update" }
    case "update.collapse":
      return state.active === "update" ? { ...state, active: "none" } : state
    case "extension.open":
      return state.active === action.extension ? state : { ...state, active: action.extension }
    case "extension.close":
      if (action.extension && state.active !== action.extension) return state
      return state.active === "none" ? state : { ...state, active: "none" }
  }
}
