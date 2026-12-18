/**
 * Routine heartbeats can evict useful history from the bounded local trace.
 * Sample only rows reconstructable from retained neighbors. Keep transitions,
 * effect-bearing rows and terminal peak durations so a stuck run can still be
 * reconstructed through termination. Flush the last held heartbeat before
 * the next emitted row to preserve the run's duration.
 */

interface TraceRec {
  recordKind: "fsm" | "turn_span";
  agentId: string;
  event: string;
  effects: string[];
  nowMs: number;
  status?: unknown;
  turnActive?: unknown;
  inbox?: unknown;
  resetting?: unknown;
  stoppingSince?: unknown;
  deliveryPhase?: unknown;
}

export interface TraceSampler {

  offer(rec: TraceRec): void;
}

const SAMPLEABLE_EVENTS = new Set(["tick", "root_work", "runtime_signal"]);
const SACRED_TURN_SPAN_EVENTS = new Set(["turn_begin", "turn_end", "turn_abort"]);

/** Default heartbeat throttle: at most one folded-stream row per agent per this. */
export const DEFAULT_TRACE_SAMPLE_MS = 60_000;
/** Cap for each generation of the default-on local FSM trace (active and `.1`). */
export const DEFAULT_TRACE_FILE_MAX_BYTES = 16 * 1024 * 1024;

interface AgentSamplerState {

  lastTickKey: string | null;

  lastTickEmitAt: number;

  pendingTick: TraceRec | null;

  lastProgressEmitAt: number;

  lastSignalPhase: string | null;
  lastSignalEmitAt: number;
}

function newAgentState(): AgentSamplerState {
  return {
    lastTickKey: null,
    lastTickEmitAt: Number.NEGATIVE_INFINITY,
    pendingTick: null,
    lastProgressEmitAt: Number.NEGATIVE_INFINITY,
    lastSignalPhase: null,
    lastSignalEmitAt: Number.NEGATIVE_INFINITY,
  };
}

/** The reconstruct-key: two ticks with the same key are informationally identical. */
function tickKey(rec: TraceRec): string {
  return [
    rec.status,
    rec.turnActive,
    rec.inbox,
    rec.resetting,
    rec.stoppingSince == null ? "s0" : "s1",
  ].join("|");
}

function hasEffects(rec: TraceRec): boolean {
  const e = rec.effects;
  return Array.isArray(e) && e.length > 0;
}

function nowOf(rec: TraceRec): number {
  return typeof rec.nowMs === "number" ? rec.nowMs : 0;
}

/**
 * @param emit       called for each row that survives sampling (in order).
 * @param throttleMs min gap between folded-stream rows per agent (default 60s).
 */
export function createTraceSampler(
  emit: (rec: TraceRec) => void,
  throttleMs: number = DEFAULT_TRACE_SAMPLE_MS,
): TraceSampler {
  const perAgent = new Map<string, AgentSamplerState>();

  const stateFor = (agentId: string): AgentSamplerState => {
    let s = perAgent.get(agentId);
    if (!s) {
      s = newAgentState();
      perAgent.set(agentId, s);
    }
    return s;
  };

  const flushPending = (s: AgentSamplerState): void => {
    if (s.pendingTick) {
      const p = s.pendingTick;
      s.pendingTick = null;
      s.lastTickEmitAt = nowOf(p);
      emit(p);
    }
  };

  return {
    offer(rec: TraceRec): void {
      const agentId = typeof rec.agentId === "string" ? rec.agentId : null;

      if (!agentId) {
        emit(rec);
        return;
      }
      const s = stateFor(agentId);
      const event = rec.event;

      // Lifecycle rows are explicitly sacred rather than relying on their
      // current absence from SAMPLEABLE_EVENTS. This survives future sampler
      // expansion and preserves the pending tick tail before the boundary.
      if (rec.recordKind === "turn_span" && SACRED_TURN_SPAN_EVENTS.has(String(event))) {
        flushPending(s);
        emit(rec);
        return;
      }

      // Sacrosanct: any non-sampleable event, or ANY row carrying effects (the
      // watchdog-fired frame). Flush the pending tail first so run order + the
      // last unchanged tick are preserved ahead of the terminating frame.
      if (!SAMPLEABLE_EVENTS.has(event as string) || hasEffects(rec)) {
        flushPending(s);

        if (event === "tick" || (rec.recordKind === "fsm" && rec.status !== undefined)) {
          s.lastTickKey = tickKey(rec);
          s.lastTickEmitAt = nowOf(rec);
        }
        emit(rec);
        return;
      }

      if (event === "tick") {
        const key = tickKey(rec);
        const now = nowOf(rec);

        if (key !== s.lastTickKey) {
          flushPending(s);
          s.lastTickKey = key;
          s.lastTickEmitAt = now;
          emit(rec);
          return;
        }

        if (now - s.lastTickEmitAt >= throttleMs) {
          s.pendingTick = null;
          s.lastTickEmitAt = now;
          emit(rec);
        } else {
          s.pendingTick = rec;
        }
        return;
      }

      if (event === "root_work") {
        // Redundant with the next tick's sinceProgressMs; keep a sparse sample
        // for a coarse liveness pulse, fold the rest.
        const now = nowOf(rec);
        if (now - s.lastProgressEmitAt >= throttleMs) {
          s.lastProgressEmitAt = now;
          emit(rec);
        }
        return;
      }

      if (event === "runtime_signal") {
        const phase = typeof rec.deliveryPhase === "string" ? rec.deliveryPhase : "";
        const now = nowOf(rec);
        if (phase !== s.lastSignalPhase || now - s.lastSignalEmitAt >= throttleMs) {
          s.lastSignalPhase = phase;
          s.lastSignalEmitAt = now;
          emit(rec);
        }
        return;
      }

      emit(rec);
    },
  };
}
