import { scrubAuditSecrets } from "../manager/tool-audit-extractor.js";
import { clampTimeoutMs } from "../util/security.js";

export const DEFAULT_LIVENESS_REMINDER_INTERVAL_MS = 30 * 60_000;
const DEFAULT_MAX_CONSECUTIVE_LIVENESS_ERRORS = 3;
const MAX_LOG_ERROR_LEN = 160;

export interface RunningLivenessActivity {
  parentRunning: boolean;
  hasWorkingClones: boolean;
}

export interface RunningLivenessTelemetryEvent {
  surface: "bot" | "clone" | "bot_and_clone";
  target: "next_turn" | "wake";
  outcome: "ok" | "error";
  errorCode?: string;
  durationMs: number;
  value?: number;
}

export interface RunningLivenessReminderOptions {
  getActivity: (agentId: string) => RunningLivenessActivity;
  canDeliver?: (agentId: string) => boolean;
  deliver: (agentId: string, message: { id: string; text: string }) => boolean | Promise<boolean>;
  intervalMs?: number;
  maxConsecutiveErrors?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  onTelemetry?: (event: RunningLivenessTelemetryEvent) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

interface AgentLivenessState {
  silentSinceMs: number;
  reminderCount: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  pendingSurface: RunningLivenessTelemetryEvent["surface"] | null;
  consecutiveErrors: number;
  generation: number;
}

function classifySurface(activity: RunningLivenessActivity): RunningLivenessTelemetryEvent["surface"] {
  if (activity.parentRunning && activity.hasWorkingClones) return "bot_and_clone";
  return activity.hasWorkingClones ? "clone" : "bot";
}

function sanitizeErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return scrubAuditSecrets(raw).replace(/\s+/g, " ").trim().slice(0, MAX_LOG_ERROR_LEN);
}

export function formatSilentDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.round(Math.max(0, ms) / 60_000));
  if (totalMinutes < 60) return `${totalMinutes} minute${totalMinutes === 1 ? "" : "s"}`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${hours}h ${minutes}m`;
}

export function buildLivenessReminderPrompt(elapsedMs: number): string {
  return `[Liveness Reminder] You have been running continuously for ${formatSilentDuration(elapsedMs)} without sending a message update. Consider sending a brief progress update to sync if appropriate (no need to reply to this reminder).`;
}

export class RunningLivenessReminder {
  private readonly agents = new Map<string, AgentLivenessState>();
  private readonly intervalMs: number;
  private readonly maxConsecutiveErrors: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<RunningLivenessReminderOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<RunningLivenessReminderOptions["clearTimer"]>;
  private stopped = false;

  constructor(private readonly options: RunningLivenessReminderOptions) {
    this.intervalMs = options.intervalMs !== undefined && Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? Math.floor(options.intervalMs)
      : DEFAULT_LIVENESS_REMINDER_INTERVAL_MS;
    this.maxConsecutiveErrors = Math.max(1, Math.floor(options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_LIVENESS_ERRORS));
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((cb, delayMs) => setTimeout(cb, clampTimeoutMs(delayMs)));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  observeActivity(agentId: string, running: boolean): void {
    if (this.stopped) return;
    if (!running) { this.clearAgent(agentId); return; }
    if (this.agents.has(agentId)) return;
    const state: AgentLivenessState = {
      silentSinceMs: this.now(), reminderCount: 0, timer: null, inFlight: false,
      pendingSurface: null, consecutiveErrors: 0, generation: 1,
    };
    this.agents.set(agentId, state);
    this.armTimer(agentId, state, this.intervalMs);
  }

  observeOutboundMessage(agentId: string): void {
    if (this.stopped) return;
    const state = this.agents.get(agentId);
    if (!state) return;
    state.silentSinceMs = this.now();
    state.reminderCount = 0;
    state.consecutiveErrors = 0;
    state.pendingSurface = null;
    state.generation += 1;
    this.cancelTimer(state);
    if (!state.inFlight) this.armTimer(agentId, state, this.intervalMs);
  }

  observeMainIdle(agentId: string, stillRunning = false): void {
    if (this.stopped) return;
    const state = this.agents.get(agentId);
    if (!state) {
      if (stillRunning) this.observeActivity(agentId, true);
      return;
    }
    if (!state.pendingSurface) {
      if (!stillRunning) this.clearAgent(agentId);
      return;
    }
    const idleGen = state.generation;
    queueMicrotask(() => {
      if (this.stopped || this.agents.get(agentId) !== state || state.generation !== idleGen) return;
      const pendingSurface = state.pendingSurface;
      if (!pendingSurface) return;
      const activity = this.options.getActivity(agentId);
      if (activity.parentRunning) return;
      state.pendingSurface = null;
      void this.fire(agentId, { pendingSurface, stillRunning: stillRunning || activity.hasWorkingClones });
    });
  }

  cancelPending(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state?.pendingSurface) return;
    state.pendingSurface = null;
    if (!state.inFlight && state.timer === null) {
      const activity = this.options.getActivity(agentId);
      if (activity.parentRunning || activity.hasWorkingClones) this.armTimer(agentId, state, this.intervalMs);
      else this.clearAgent(agentId);
    }
  }

  clearAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    this.cancelTimer(state);
    this.agents.delete(agentId);
  }

  isTracking(agentId: string): boolean { return this.agents.has(agentId); }

  stop(): void {
    this.stopped = true;
    for (const state of this.agents.values()) this.cancelTimer(state);
    this.agents.clear();
  }

  private cancelTimer(state: AgentLivenessState): void {
    if (state.timer === null) return;
    this.clearTimer(state.timer);
    state.timer = null;
  }

  private armTimer(agentId: string, state: AgentLivenessState, delayMs: number): void {
    this.cancelTimer(state);
    const timer = this.setTimer(() => {
      state.timer = null;
      void this.fire(agentId);
    }, Math.max(1, Math.floor(delayMs)));
    (timer as { unref?: () => void } | null)?.unref?.();
    state.timer = timer;
  }

  private emitTelemetry(event: RunningLivenessTelemetryEvent): void { try { this.options.onTelemetry?.(event); } catch {} }

  private async fire(
    agentId: string,
    flush?: { pendingSurface: RunningLivenessTelemetryEvent["surface"]; stillRunning: boolean },
  ): Promise<void> {
    const state = this.agents.get(agentId);
    if (!state || state.inFlight) return;
    const activity = this.options.getActivity(agentId);
    if (flush && activity.parentRunning) {
      state.pendingSurface = flush.pendingSurface;
      return;
    }
    if (!flush) {
      if (!activity.parentRunning && !activity.hasWorkingClones) {
        this.clearAgent(agentId);
        return;
      }
      if (activity.parentRunning) {
        state.pendingSurface = classifySurface(activity);
        return;
      }
    }
    if (this.options.canDeliver && !this.options.canDeliver(agentId)) {
      if (activity.parentRunning || activity.hasWorkingClones || flush?.stillRunning) {
        this.armTimer(agentId, state, this.intervalMs);
      } else {
        this.clearAgent(agentId);
      }
      return;
    }
    const nowMs = this.now();
    const elapsedMs = Math.max(this.intervalMs, nowMs - state.silentSinceMs);
    const nextCount = state.reminderCount + 1;
    const surface = flush ? flush.pendingSurface : classifySurface(activity);
    const target: RunningLivenessTelemetryEvent["target"] = flush ? "next_turn" : "wake";
    state.inFlight = true;
    const fireGen = state.generation;
    let delivered = false;
    let errorDetail: string | undefined;
    let threw = false;
    try {
      delivered = (await this.options.deliver(agentId, {
        id: `${agentId}:liveness:${nowMs}:${nextCount}`,
        text: buildLivenessReminderPrompt(elapsedMs),
      })) === true;
    } catch (error) {
      threw = true;
      errorDetail = sanitizeErrorDetail(error);
    } finally {
      state.inFlight = false;
    }
    if (delivered) this.emitTelemetry({ surface, target, outcome: "ok", durationMs: elapsedMs, value: nextCount });
    if (this.stopped || this.agents.get(agentId) !== state) return;
    if (!delivered) {
      const errorCode = threw ? "deliver_threw" : "deliver_rejected";
      this.emitTelemetry({ surface, target, outcome: "error", errorCode, durationMs: elapsedMs });
      this.options.onLog?.("warn", "running liveness reminder delivery failed", {
        agentId, surface, target, errorCode, ...(errorDetail ? { error: errorDetail } : {}),
      });
    }
    if (state.generation !== fireGen) {
      this.armTimer(agentId, state, state.silentSinceMs + this.intervalMs - this.now());
      return;
    }
    if (delivered) {
      state.reminderCount = nextCount;
      state.consecutiveErrors = 0;
      this.armTimer(agentId, state, this.intervalMs);
      return;
    }
    if (flush && !activity.parentRunning && !activity.hasWorkingClones && !flush.stillRunning) {
      this.clearAgent(agentId);
      return;
    }
    state.consecutiveErrors += 1;
    if (state.consecutiveErrors >= this.maxConsecutiveErrors) {
      this.options.onLog?.("warn", "running liveness reminder paused after consecutive delivery failures", {
        agentId, consecutiveErrors: state.consecutiveErrors,
      });
      return;
    }
    this.armTimer(agentId, state, this.intervalMs);
  }
}
