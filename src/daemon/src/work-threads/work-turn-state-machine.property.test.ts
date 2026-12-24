import * as fc from "fast-check"
import { describe, expect, it, vi } from "vitest"
import type { AgentEvent, BuiltinBackendId, BuiltinBackendSpecs } from "@alook/agent-driver"
import type { WorkTurnTerminalStatus } from "@alook/shared/community-cli-contract"
import {
  dispatchWorkSteer,
  drainWorkPendingSteers,
  handleWorkSessionEvent,
  handleWorkStop,
  type ManagedThread,
  type ManagedWorkTurn,
  type WorkSession,
  type WorkTurnControlHost,
} from "./manager-turn-control.js"
import type { LocalWinCoordinator } from "./local-win-coordinator.js"
import type { TurnStreamBridge } from "./turn-bridge.js"
import { SubagentTracker } from "./turn-telemetry.js"

const SEED = 20261224
const MAX_PENDING_STEERS = 16

type Op =
  | { kind: "steer"; steerId: string; text: string }
  | { kind: "finish_admitting" }
  | { kind: "stop" }
  | { kind: "turn_completed"; outcome: "completed" | "failed" | "interrupted" }
  | { kind: "session_closed"; requested: boolean }

describe("Work-thread turn & steer queue state machine property invariants", () => {
  it("enforces steer dedup/cap (<=16), FIFO delivery, stop fencing, and single terminal settlement under arbitrary interleavings", async () => {
    const steerOpArb: fc.Arbitrary<Op> = fc.record({
      kind: fc.constant("steer" as const),
      steerId: fc.integer({ min: 1, max: 30 }).map((n) => `st_${n}`),
      text: fc.stringMatching(/^[a-z0-9 ]{1,12}$/).filter((s) => s.trim().length > 0),
    })
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      { weight: 12, arbitrary: steerOpArb },
      { weight: 1, arbitrary: fc.constant({ kind: "finish_admitting" as const }) },
      { weight: 1, arbitrary: fc.constant({ kind: "stop" as const }) },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("turn_completed" as const),
          outcome: fc.constantFrom("completed" as const, "failed" as const, "interrupted" as const),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("session_closed" as const),
          requested: fc.boolean(),
        }),
      },
    )
    const opsArb = fc.oneof(
      fc.array(opArb, { minLength: 1, maxLength: 40 }),
      fc.tuple(
        fc.array(steerOpArb, { minLength: 18, maxLength: 26 }),
        fc.array(opArb, { minLength: 1, maxLength: 8 }),
      ).map(([burst, tail]) => [...burst, ...tail]),
    )

    await fc.assert(
      fc.property(opsArb, async (ops) => {
        const sentSteerIds: string[] = []
        const settlements: WorkTurnTerminalStatus[] = []
        let nowMs = 1_000

        const session = {
          send: vi.fn(async (msg: { id: string }) => {
            sentSteerIds.push(msg.id)
            return { status: "accepted" as const }
          }),
          interrupt: vi.fn(async () => ({ status: "accepted" as const })),
          stop: vi.fn(async () => ({ status: "stopped" as const })),
        } as unknown as WorkSession

        const turn: ManagedWorkTurn = {
          turnId: "turn_1",
          startedAt: "2026-01-01T00:00:00Z",
          startedAtMs: nowMs,
          firstOutputAtMs: null,
          bridge: {
            onReasoningDelta: vi.fn(),
            onReasoningCompleted: vi.fn(),
            onMessageDelta: vi.fn(),
            onMessageCompleted: vi.fn(),
            onToolStarted: vi.fn(),
            onToolFinished: vi.fn(),
          } as unknown as TurnStreamBridge,
          admitting: true,
          drainingSteers: false,
          stopRequested: false,
          settled: false,
          pendingSettlement: null,
          stopTimer: null,
          sessionPhase: "starting",
          compacting: false,
          pendingInputs: [],
          usage: null,
          attachmentIds: [],
          subagents: new SubagentTracker(),
          subagentTimer: null,
        }

        const entry: ManagedThread = {
          channelId: "ch_work",
          session,
          spec: { runtime: "codex-cli", cwd: "/tmp", model: "gpt-5" } as ManagedThread["spec"],
          accountId: null,
          started: true,
          closing: false,
          externalSessionId: null,
          resolvedModel: null,
          gitBranch: null,
          activeTurn: turn,
          lastActivityAt: nowMs,
          idleTimer: null,
        }

        const settle = (t: ManagedWorkTurn, status: WorkTurnTerminalStatus) => {
          if (t.settled) return
          t.settled = true
          if (t.stopTimer) {
            clearTimeout(t.stopTimer)
            t.stopTimer = null
          }
          settlements.push(status)
        }

        const host: WorkTurnControlHost = {
          sessions: new Map([["ch_work", entry]]),
          pendingStartTurns: new Map(),
          pendingStops: new Map(),
          pendingSteers: new Map(),
          localWin: {
            markRespondFirstSeen: vi.fn(),
            hasSettledTurn: vi.fn(() => turn.settled),
            rememberExternalSession: vi.fn(),
          } as unknown as LocalWinCoordinator,
          stopGraceMs: 60_000,
          isClosing: () => false,
          now: () => ++nowMs,
          sendEmptyDone: vi.fn(),
          enqueuePendingInput: vi.fn(),
          removePendingInput: vi.fn(() => null),
          cancelAllPendingInputs: vi.fn(),
          emitSubagents: vi.fn(),
          emitSessionMeta: vi.fn(),
          settleOrDefer: (_e, t, status) => settle(t, status),
          settleTurn: (_e, t, status) => settle(t, status),
          scheduleIdleClose: vi.fn(),
          clearIdleTimer: vi.fn(),
          trackStopping: vi.fn(),
        }

        const expectedAcceptedOrder: string[] = []
        const seenSteerWhileBuffered = new Set<string>()
        let stoppedOrSettled = false

        for (const op of ops) {
          switch (op.kind) {
            case "steer": {
              const beforeLen = host.pendingSteers.get("ch_work:turn_1")?.length ?? 0
              await dispatchWorkSteer(host, {
                type: "work:steer",
                channelId: "ch_work",
                turnId: "turn_1",
                steerId: op.steerId,
                prompt: op.text,
              })
              if (!stoppedOrSettled) {
                if (turn.admitting) {
                  if (!seenSteerWhileBuffered.has(op.steerId) && beforeLen < MAX_PENDING_STEERS) {
                    seenSteerWhileBuffered.add(op.steerId)
                    expectedAcceptedOrder.push(op.steerId)
                  }
                } else {
                  expectedAcceptedOrder.push(op.steerId)
                }
              }
              break
            }
            case "finish_admitting": {
              if (turn.admitting) {
                turn.admitting = false
                if (!turn.stopRequested && !turn.settled) {
                  await drainWorkPendingSteers(host, entry, turn)
                }
              }
              break
            }
            case "stop": {
              await handleWorkStop(host, "ch_work", "turn_1")
              stoppedOrSettled = true
              break
            }
            case "turn_completed": {
              const ev = (
                op.outcome === "failed"
                  ? { type: "turn_completed", result: { outcome: "failed", error: { code: "E", message: "boom" } } }
                  : { type: "turn_completed", result: { outcome: op.outcome } }
              ) as AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>
              handleWorkSessionEvent(host, entry, ev)
              stoppedOrSettled = true
              break
            }
            case "session_closed": {
              const ev = {
                type: "session_closed",
                result: { requested: op.requested, outcome: "stopped" },
              } as AgentEvent<BuiltinBackendSpecs, BuiltinBackendId>
              handleWorkSessionEvent(host, entry, ev)
              stoppedOrSettled = true
              break
            }
          }

          // Invariant 1: pending steer queue NEVER exceeds 16 and NEVER has duplicates
          const queued = host.pendingSteers.get("ch_work:turn_1") ?? []
          expect(queued.length).toBeLessThanOrEqual(MAX_PENDING_STEERS)
          expect(new Set(queued.map((q) => q.steerId)).size).toBe(queued.length)

          // Invariant 2: once stopRequested, pending steers are cleared and never delivered
          if (turn.stopRequested) {
            expect(queued.length).toBe(0)
          }

          // Invariant 3: terminal settlement happens AT MOST ONCE
          expect(settlements.length).toBeLessThanOrEqual(1)
        }

        // Cleanup any armed stopTimer
        if (turn.stopTimer) {
          clearTimeout(turn.stopTimer)
          turn.stopTimer = null
        }

        // Invariant 4: every delivered steer was accepted in strict FIFO prefix order (0 out-of-order, 0 post-stop leak)
        expect(sentSteerIds).toEqual(expectedAcceptedOrder.slice(0, sentSteerIds.length))
        // Invariant 4b: once admission completes without stop/settlement, all accepted steers must have drained (no silent drop)
        if (!turn.admitting && !turn.stopRequested && !turn.settled) {
          expect(sentSteerIds).toEqual(expectedAcceptedOrder)
        }
        // Invariant 5: if stop was requested and turn settled, terminal status MUST be "interrupted"
        if (turn.stopRequested && settlements.length === 1) {
          expect(settlements[0]).toBe("interrupted")
        }
      }),
      { seed: SEED, numRuns: 100 },
    )
  })
})
