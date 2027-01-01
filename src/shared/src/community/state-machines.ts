import type { OwnerApprovalStatus } from "./owner-approval"
import type { ScheduleRunStatus } from "./schedule"

export type StoredFriendshipStatus =
  | "pending"
  | "accepted"
  | "blocked"
  | "denied"
  | "superseded"
  | "cancelled"

export type BotCreationStatus = OwnerApprovalStatus
export type ServerSetupStatus = OwnerApprovalStatus

export type TransitionMap<S extends string> = Readonly<Record<S, readonly S[]>>

export class InvalidStateTransitionError<S extends string = string> extends Error {
  readonly entity: string
  readonly from: S
  readonly to: S

  constructor(entity: string, from: S, to: S) {
    super(`Invalid ${entity} state transition: ${from} -> ${to}`)
    this.name = "InvalidStateTransitionError"
    this.entity = entity
    this.from = from
    this.to = to
  }
}

export function canTransition<S extends string>(transitions: TransitionMap<S>, from: S, to: S): boolean {
  const allowed = transitions[from]
  return Array.isArray(allowed) && allowed.includes(to)
}

export function assertValidTransition<S extends string>(
  entity: string,
  transitions: TransitionMap<S>,
  from: S,
  to: S,
): void {
  if (!canTransition(transitions, from, to)) throw new InvalidStateTransitionError(entity, from, to)
}

export const ALLOWED_FRIENDSHIP_TRANSITIONS: TransitionMap<StoredFriendshipStatus> = {
  pending: ["pending", "accepted", "denied", "superseded", "cancelled", "blocked"],
  accepted: ["blocked"],
  blocked: [],
  denied: [],
  superseded: [],
  cancelled: [],
}

export const ALLOWED_OWNER_APPROVAL_TRANSITIONS: TransitionMap<OwnerApprovalStatus> = {
  pending: ["approved", "declined"],
  approved: [],
  declined: [],
}

export const ALLOWED_BOT_CREATION_TRANSITIONS = ALLOWED_OWNER_APPROVAL_TRANSITIONS
export const ALLOWED_SERVER_SETUP_TRANSITIONS = ALLOWED_OWNER_APPROVAL_TRANSITIONS

export const ALLOWED_SCHEDULE_RUN_TRANSITIONS: TransitionMap<ScheduleRunStatus> = {
  pending: ["pending", "dispatched", "blocked_access", "completed"],
  dispatched: ["completed"],
  blocked_access: ["completed"],
  completed: [],
}

export const canTransitionFriendship = (from: StoredFriendshipStatus, to: StoredFriendshipStatus) =>
  canTransition(ALLOWED_FRIENDSHIP_TRANSITIONS, from, to)

export const assertValidFriendshipTransition = (from: StoredFriendshipStatus, to: StoredFriendshipStatus) =>
  assertValidTransition("friendship", ALLOWED_FRIENDSHIP_TRANSITIONS, from, to)

export const canTransitionOwnerApproval = (from: OwnerApprovalStatus, to: OwnerApprovalStatus) =>
  canTransition(ALLOWED_OWNER_APPROVAL_TRANSITIONS, from, to)

export const assertValidOwnerApprovalTransition = (
  entity: string,
  from: OwnerApprovalStatus,
  to: OwnerApprovalStatus,
) => assertValidTransition(entity, ALLOWED_OWNER_APPROVAL_TRANSITIONS, from, to)

export const canTransitionBotCreation = canTransitionOwnerApproval
export const assertValidBotCreationTransition = (from: BotCreationStatus, to: BotCreationStatus) =>
  assertValidOwnerApprovalTransition("bot_creation", from, to)

export const canTransitionServerSetup = canTransitionOwnerApproval
export const assertValidServerSetupTransition = (from: ServerSetupStatus, to: ServerSetupStatus) =>
  assertValidOwnerApprovalTransition("server_setup", from, to)

export const canTransitionScheduleRun = (from: ScheduleRunStatus, to: ScheduleRunStatus) =>
  canTransition(ALLOWED_SCHEDULE_RUN_TRANSITIONS, from, to)

export const assertValidScheduleRunTransition = (from: ScheduleRunStatus, to: ScheduleRunStatus) =>
  assertValidTransition("schedule_run", ALLOWED_SCHEDULE_RUN_TRANSITIONS, from, to)
