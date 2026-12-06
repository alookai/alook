import { describe, expect, it } from "vitest"
import type { ScheduleRunStatus } from "../schedule"
import {
  ALLOWED_BOT_CREATION_TRANSITIONS,
  ALLOWED_FRIENDSHIP_TRANSITIONS,
  ALLOWED_SCHEDULE_RUN_TRANSITIONS,
  ALLOWED_SERVER_SETUP_TRANSITIONS,
  InvalidStateTransitionError,
  assertValidBotCreationTransition,
  assertValidFriendshipTransition,
  assertValidScheduleRunTransition,
  assertValidServerSetupTransition,
  canTransitionBotCreation,
  canTransitionFriendship,
  canTransitionScheduleRun,
  canTransitionServerSetup,
  type BotCreationStatus,
  type ServerSetupStatus,
  type StoredFriendshipStatus,
} from "./state-machines"

function assertMatrix<S extends string>(
  states: readonly S[],
  allowed: Readonly<Record<S, readonly S[]>>,
  can: (from: S, to: S) => boolean,
  assertValid: (from: S, to: S) => void,
) {
  for (const from of states) {
    for (const to of states) {
      const expected = allowed[from].includes(to)
      expect(can(from, to), `${from} -> ${to}`).toBe(expected)
      if (expected) {
        expect(() => assertValid(from, to), `${from} -> ${to}`).not.toThrow()
      } else {
        expect(() => assertValid(from, to), `${from} -> ${to}`).toThrow(InvalidStateTransitionError)
      }
    }
  }
}

describe("community declarative state machines", () => {
  it("enforces the complete FriendshipStatus transition matrix", () => {
    const states: StoredFriendshipStatus[] = [
      "pending",
      "accepted",
      "blocked",
      "denied",
      "superseded",
      "cancelled",
    ]
    assertMatrix(
      states,
      ALLOWED_FRIENDSHIP_TRANSITIONS,
      canTransitionFriendship,
      assertValidFriendshipTransition,
    )
  })

  it("enforces the complete BotCreationStatus transition matrix", () => {
    const states: BotCreationStatus[] = ["pending", "approved", "declined"]
    assertMatrix(
      states,
      ALLOWED_BOT_CREATION_TRANSITIONS,
      canTransitionBotCreation,
      assertValidBotCreationTransition,
    )
  })

  it("enforces the complete ServerSetupStatus transition matrix", () => {
    const states: ServerSetupStatus[] = ["pending", "approved", "declined"]
    assertMatrix(
      states,
      ALLOWED_SERVER_SETUP_TRANSITIONS,
      canTransitionServerSetup,
      assertValidServerSetupTransition,
    )
  })

  it("enforces the complete ScheduleRunStatus transition matrix", () => {
    const states: ScheduleRunStatus[] = [
      "pending",
      "dispatched",
      "blocked_access",
      "completed",
    ]
    assertMatrix(
      states,
      ALLOWED_SCHEDULE_RUN_TRANSITIONS,
      canTransitionScheduleRun,
      assertValidScheduleRunTransition,
    )
  })

  it("exposes structured metadata on InvalidStateTransitionError", () => {
    try {
      assertValidBotCreationTransition("approved", "declined")
      expect.unreachable("should have thrown")
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidStateTransitionError)
      const typed = error as InvalidStateTransitionError
      expect(typed.entity).toBe("bot_creation")
      expect(typed.from).toBe("approved")
      expect(typed.to).toBe("declined")
    }
  })
})
