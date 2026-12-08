import type { ScheduleRunStatus } from "./schedule"

export type StoredFriendshipStatus =
  | "pending"
  | "accepted"
  | "blocked"
  | "denied"
  | "superseded"
  | "cancelled"

export type BotCreationStatus = "pending" | "approved" | "declined"

export type ServerSetupStatus = "pending" | "approved" | "declined"

export type BotTriggerRequestStatus = "pending" | "approved" | "declined"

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

export function canTransition<S extends string>(
  transitions: TransitionMap<S>,
  from: S,
  to: S,
): boolean {
  const allowed = transitions[from]
  return Array.isArray(allowed) && allowed.includes(to)
}

export function assertValidTransition<S extends string>(
  entity: string,
  transitions: TransitionMap<S>,
  from: S,
  to: S,
): void {
  if (!canTransition(transitions, from, to)) {
    throw new InvalidStateTransitionError(entity, from, to)
  }
}

export const ALLOWED_FRIENDSHIP_TRANSITIONS: TransitionMap<StoredFriendshipStatus> = {
  pending: ["pending", "accepted", "denied", "superseded", "cancelled", "blocked"],
  accepted: ["blocked"],
  blocked: [],
  denied: [],
  superseded: [],
  cancelled: [],
}

export const ALLOWED_BOT_CREATION_TRANSITIONS: TransitionMap<BotCreationStatus> = {
  pending: ["approved", "declined"],
  approved: [],
  declined: [],
}

export const ALLOWED_SERVER_SETUP_TRANSITIONS: TransitionMap<ServerSetupStatus> = {
  pending: ["approved", "declined"],
  approved: [],
  declined: [],
}

export const ALLOWED_BOT_TRIGGER_TRANSITIONS: TransitionMap<BotTriggerRequestStatus> = {
  pending: ["approved", "declined"],
  approved: [],
  declined: [],
}

export const ALLOWED_SCHEDULE_RUN_TRANSITIONS: TransitionMap<ScheduleRunStatus> = {
  pending: ["pending", "dispatched", "blocked_access", "completed"],
  dispatched: ["completed"],
  blocked_access: ["completed"],
  completed: [],
}

export function canTransitionFriendship(
  from: StoredFriendshipStatus,
  to: StoredFriendshipStatus,
): boolean {
  return canTransition(ALLOWED_FRIENDSHIP_TRANSITIONS, from, to)
}

export function assertValidFriendshipTransition(
  from: StoredFriendshipStatus,
  to: StoredFriendshipStatus,
): void {
  assertValidTransition("friendship", ALLOWED_FRIENDSHIP_TRANSITIONS, from, to)
}

export function canTransitionBotCreation(
  from: BotCreationStatus,
  to: BotCreationStatus,
): boolean {
  return canTransition(ALLOWED_BOT_CREATION_TRANSITIONS, from, to)
}

export function assertValidBotCreationTransition(
  from: BotCreationStatus,
  to: BotCreationStatus,
): void {
  assertValidTransition("bot_creation", ALLOWED_BOT_CREATION_TRANSITIONS, from, to)
}

export function canTransitionServerSetup(
  from: ServerSetupStatus,
  to: ServerSetupStatus,
): boolean {
  return canTransition(ALLOWED_SERVER_SETUP_TRANSITIONS, from, to)
}

export function assertValidServerSetupTransition(
  from: ServerSetupStatus,
  to: ServerSetupStatus,
): void {
  assertValidTransition("server_setup", ALLOWED_SERVER_SETUP_TRANSITIONS, from, to)
}

export function canTransitionBotTrigger(
  from: BotTriggerRequestStatus,
  to: BotTriggerRequestStatus,
): boolean {
  return canTransition(ALLOWED_BOT_TRIGGER_TRANSITIONS, from, to)
}

export function assertValidBotTriggerTransition(
  from: BotTriggerRequestStatus,
  to: BotTriggerRequestStatus,
): void {
  assertValidTransition("bot_trigger", ALLOWED_BOT_TRIGGER_TRANSITIONS, from, to)
}

export function canTransitionScheduleRun(
  from: ScheduleRunStatus,
  to: ScheduleRunStatus,
): boolean {
  return canTransition(ALLOWED_SCHEDULE_RUN_TRANSITIONS, from, to)
}

export function assertValidScheduleRunTransition(
  from: ScheduleRunStatus,
  to: ScheduleRunStatus,
): void {
  assertValidTransition("schedule_run", ALLOWED_SCHEDULE_RUN_TRANSITIONS, from, to)
}
