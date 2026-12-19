export type UserBarExtensionKind = "none" | "inbox" | "update" | "profile"

type UserBarUpdatePhase =
  | "expanded"
  | "collapsedBadge"
  | "updating"
  | "retry"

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
  update: UserBarUpdateState | null
}

export type UserBarExtensionAction =
  | {
      type: "update.sync"
      collapsed: boolean
      eligibleMachineIds: readonly string[]
      preserveActive?: boolean
    }
  | { type: "update.eligibility"; eligibleMachineIds: readonly string[]; preserveActive?: boolean }
  | { type: "update.clear"; preserveActive?: boolean }
  | { type: "update.open"; allowAppUpdate?: boolean }
  | { type: "update.collapse" }
  | { type: "update.dispatch"; machineIds: readonly string[] }
  | {
      type: "update.settle"
      acceptedMachineIds: readonly string[]
      failedMachineIds: readonly string[]
      failureReasons?: Readonly<Record<string, string>>
    }
  | { type: "update.failed"; machineIds: readonly string[]; reason?: string }
  | { type: "update.timeout"; machineIds: readonly string[] }
  | { type: "extension.open"; extension: "inbox" | "profile" }
  | { type: "extension.close"; extension?: UserBarExtensionKind }

export const initialUserBarExtensionState: UserBarExtensionState = {
  active: "none",
  update: null,
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function without(values: readonly string[], removed: ReadonlySet<string>): string[] {
  return values.filter((value) => !removed.has(value))
}

function intersect(values: readonly string[], allowed: ReadonlySet<string>): string[] {
  return values.filter((value) => allowed.has(value))
}

function sameValues(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function pruneFailureReasons(
  reasons: Readonly<Record<string, string>> | undefined,
  allowedIds: readonly string[],
): Record<string, string> | undefined {
  if (!reasons) return undefined
  const allowed = new Set(allowedIds)
  const next: Record<string, string> = {}
  let count = 0
  for (const [id, reason] of Object.entries(reasons)) {
    if (allowed.has(id) && reason) {
      next[id] = reason
      count += 1
    }
  }
  return count > 0 ? next : undefined
}

function sameReasons(
  left: Readonly<Record<string, string>> | undefined,
  right: Readonly<Record<string, string>> | undefined,
): boolean {
  if (left === right) return true
  if (!left || !right) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => left[key] === right[key])
}

function resolveUpdatePhase(
  active: UserBarExtensionKind,
  acceptedMachineIds: readonly string[],
  failedMachineIds: readonly string[],
  pendingMachineIds: readonly string[],
): UserBarUpdatePhase {
  if (failedMachineIds.length > 0) return "retry"
  if (acceptedMachineIds.length > 0 || pendingMachineIds.length > 0) return "updating"
  return active === "update" ? "expanded" : "collapsedBadge"
}

function buildUpdateState(
  active: UserBarExtensionKind,
  fields: {
    targetMachineIds: readonly string[]
    acceptedMachineIds: readonly string[]
    failedMachineIds: readonly string[]
    pendingMachineIds: readonly string[]
    failureReasons?: Readonly<Record<string, string>>
    phase?: UserBarUpdatePhase
  },
): UserBarUpdateState {
  const failureReasons = pruneFailureReasons(fields.failureReasons, fields.failedMachineIds)
  return {
    phase: fields.phase ?? resolveUpdatePhase(active, fields.acceptedMachineIds, fields.failedMachineIds, fields.pendingMachineIds),
    targetMachineIds: fields.targetMachineIds,
    acceptedMachineIds: fields.acceptedMachineIds,
    failedMachineIds: fields.failedMachineIds,
    pendingMachineIds: fields.pendingMachineIds,
    ...(failureReasons ? { failureReasons } : {}),
  }
}

function withEligibleMachines(
  state: UserBarExtensionState,
  eligibleMachineIds: readonly string[],
  preserveActive = false,
): UserBarExtensionState {
  if (!state.update) return state
  const eligible = new Set(eligibleMachineIds)
  const targetMachineIds = unique(eligibleMachineIds)
  if (targetMachineIds.length === 0) {
    return { active: state.active === "update" && !preserveActive ? "none" : state.active, update: null }
  }
  const next = buildUpdateState(state.active, {
    targetMachineIds,
    acceptedMachineIds: intersect(state.update.acceptedMachineIds, eligible),
    failedMachineIds: intersect(state.update.failedMachineIds, eligible),
    pendingMachineIds: intersect(state.update.pendingMachineIds, eligible),
    failureReasons: state.update.failureReasons,
  })
  if (
    next.phase === state.update.phase
    && sameValues(next.targetMachineIds, state.update.targetMachineIds)
    && sameValues(next.acceptedMachineIds, state.update.acceptedMachineIds)
    && sameValues(next.failedMachineIds, state.update.failedMachineIds)
    && sameValues(next.pendingMachineIds, state.update.pendingMachineIds)
    && sameReasons(next.failureReasons, state.update.failureReasons)
  ) return state
  return { ...state, update: next }
}

export function userBarExtensionReducer(
  state: UserBarExtensionState,
  action: UserBarExtensionAction,
): UserBarExtensionState {
  switch (action.type) {
    case "update.sync": {
      if (state.update) return withEligibleMachines(state, action.eligibleMachineIds, action.preserveActive)
      if (action.eligibleMachineIds.length === 0) return state
      const keepOpen = state.active === "update"
      const preserveActiveExtension = !keepOpen && (action.collapsed || state.active !== "none")
      const nextActive = keepOpen ? "update" : preserveActiveExtension ? state.active : "update"
      return {
        active: nextActive,
        update: buildUpdateState(nextActive, {
          phase: preserveActiveExtension ? "collapsedBadge" : "expanded",
          targetMachineIds: unique(action.eligibleMachineIds),
          acceptedMachineIds: [],
          failedMachineIds: [],
          pendingMachineIds: [],
        }),
      }
    }
    case "update.eligibility":
      return withEligibleMachines(state, action.eligibleMachineIds, action.preserveActive)
    case "update.clear":
      return {
        active: state.active === "update" && !action.preserveActive ? "none" : state.active,
        update: null,
      }
    case "update.open":
      if (!state.update) {
        return action.allowAppUpdate ? { ...state, active: "update" } : state
      }
      return {
        active: "update",
        update: {
          ...state.update,
          phase: state.update.phase === "collapsedBadge" ? "expanded" : state.update.phase,
        },
      }
    case "update.collapse":
      if (!state.update) {
        return state.active === "update" ? { ...state, active: "none" } : state
      }
      return {
        active: state.active === "update" ? "none" : state.active,
        update: {
          ...state.update,
          phase: state.update.phase === "expanded" ? "collapsedBadge" : state.update.phase,
        },
      }
    case "update.dispatch": {
      if (!state.update) return state
      const requested = new Set(action.machineIds)
      return {
        active: "update",
        update: buildUpdateState("update", {
          phase: "updating",
          targetMachineIds: state.update.targetMachineIds,
          acceptedMachineIds: state.update.acceptedMachineIds,
          failedMachineIds: without(state.update.failedMachineIds, requested),
          pendingMachineIds: unique([...state.update.pendingMachineIds, ...action.machineIds]),
          failureReasons: state.update.failureReasons,
        }),
      }
    }
    case "update.settle": {
      if (!state.update) return state
      const target = new Set(state.update.targetMachineIds)
      const acceptedAction = action.acceptedMachineIds.filter((id) => target.has(id))
      const failedAction = action.failedMachineIds.filter((id) => target.has(id))
      const accepted = new Set(acceptedAction)
      const failed = new Set(failedAction)
      return {
        active: state.active,
        update: buildUpdateState(state.active, {
          targetMachineIds: state.update.targetMachineIds,
          acceptedMachineIds: unique([...without(state.update.acceptedMachineIds, failed), ...acceptedAction]),
          failedMachineIds: unique([...without(state.update.failedMachineIds, accepted), ...failedAction]),
          pendingMachineIds: without(state.update.pendingMachineIds, new Set([...accepted, ...failed])),
          failureReasons: action.failureReasons
            ? { ...state.update.failureReasons, ...action.failureReasons }
            : state.update.failureReasons,
        }),
      }
    }
    case "update.failed": {
      if (!state.update || action.machineIds.length === 0) return state
      const target = new Set(state.update.targetMachineIds)
      const matched = unique(action.machineIds.filter((id) => target.has(id)))
      if (matched.length === 0) return state
      const failedSet = new Set(matched)
      const nextReasons: Record<string, string> = { ...(state.update.failureReasons ?? {}) }
      if (action.reason) for (const id of matched) nextReasons[id] = action.reason
      return {
        active: state.active,
        update: buildUpdateState(state.active, {
          targetMachineIds: state.update.targetMachineIds,
          acceptedMachineIds: without(state.update.acceptedMachineIds, failedSet),
          failedMachineIds: unique([...state.update.failedMachineIds, ...matched]),
          pendingMachineIds: without(state.update.pendingMachineIds, failedSet),
          failureReasons: nextReasons,
        }),
      }
    }
    case "update.timeout": {
      if (!state.update || action.machineIds.length === 0) return state
      const requested = new Set(action.machineIds)
      const timedOut = state.update.acceptedMachineIds.filter((id) => requested.has(id))
      if (timedOut.length === 0) return state
      const nextReasons: Record<string, string> = { ...(state.update.failureReasons ?? {}) }
      for (const id of timedOut) nextReasons[id] = "Update didn’t finish."
      return {
        active: state.active,
        update: buildUpdateState(state.active, {
          targetMachineIds: state.update.targetMachineIds,
          acceptedMachineIds: without(state.update.acceptedMachineIds, requested),
          failedMachineIds: unique([...state.update.failedMachineIds, ...timedOut]),
          pendingMachineIds: state.update.pendingMachineIds,
          failureReasons: nextReasons,
        }),
      }
    }
    case "extension.open":
      return {
        active: action.extension,
        update: state.update?.phase === "expanded" ? { ...state.update, phase: "collapsedBadge" } : state.update,
      }
    case "extension.close":
      if (action.extension && state.active !== action.extension) return state
      return {
        active: "none",
        update: state.update?.phase === "expanded" ? { ...state.update, phase: "collapsedBadge" } : state.update,
      }
  }
}
