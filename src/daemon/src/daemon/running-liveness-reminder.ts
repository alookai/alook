export const DEFAULT_LIVENESS_REMINDER_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_MAX_CONSECUTIVE_LIVENESS_ERRORS = 3;

export interface RunningLivenessActivity {
  parentRunning: boolean;
  hasWorkingClones: boolean;
}

export interface RunningLivenessTelemetryEvent {
  surface: "bot" | "clone" | "bot_and_clone";
  target: "steer" | "wake";
  outcome: "ok" | "error";
  errorCode?: string;
  durationMs: number;
  value?: number;
}

export interface RunningLivenessReminderOptions {
  getActivity: (agentId: string) => RunningLivenessActivity;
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
  consecutiveErrors: number;
  pausedByError: boolean;
  generation: number;
}

function classifySurface(activity: RunningLivenessActivity): RunningLivenessTelemetryEvent["surface"] {
  if (activity.parentRunning && activity.hasWorkingClones) return "bot_and_clone";
  return activity.hasWorkingClones ? "clone" : "bot";
}

export function formatSilentDuration(ms: number): string {
  const safeMs = Math.max(0, Math.round(ms));
  if (safeMs < 1_000) return `${safeMs}ms`;
  const totalSeconds = Math.round(safeMs / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.round(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} minute${totalMinutes === 1 ? "" : "s"}`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} hour${hours === 1 ? "" : "s"}` : `${hours}h ${minutes}m`;
}

export function buildLivenessReminderPrompt(
  elapsedMs: number,
  activity: RunningLivenessActivity,
): string {
  const surface = classifySurface(activity);
  const subject = surface === "bot_and_clone"
    ? "You and your local clone(s) have been running"
    : surface === "clone"
      ? "Your local clone(s) have been running"
      : "You have been running";
  const action = surface === "bot"
    ? "Consider sending a brief progress update to sync with the user or channel if appropriate"
    : "Check your active local clone(s) if needed and consider sending a brief progress update to sync with the user or channel if appropriate";
  return `[Liveness Reminder] ${subject} continuously for ${formatSilentDuration(elapsedMs)} without sending an outbound message update. ${action} (no need to reply to this reminder itself).`;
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
    this.maxConsecutiveErrors = Math.max(
      1,
      Math.floor(options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_LIVENESS_ERRORS),
    );
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((cb, delayMs) => setTimeout(cb, delayMs));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  observeActivity(agentId: string, running: boolean): void {
    if (this.stopped) return;
    if (!running) {
      this.clearAgent(agentId);
      return;
    }
    if (this.agents.has(agentId)) return;
    const state: AgentLivenessState = {
      silentSinceMs: this.now(),
      reminderCount: 0,
      timer: null,
      inFlight: false,
      consecutiveErrors: 0,
      pausedByError: false,
      generation: 1,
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
    state.pausedByError = false;
    state.generation += 1;
    this.cancelTimer(state);
    if (!state.inFlight) this.armTimer(agentId, state, this.intervalMs);
  }

  clearAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    this.cancelTimer(state);
    this.agents.delete(agentId);
  }

  isTracking(agentId: string): boolean {
    return this.agents.has(agentId);
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.agents.values()) this.cancelTimer(state);
    this.agents.clear();
  }

  private cancelTimer(state: AgentLivenessState): void {
    if (state.timer !== null) {
      this.clearTimer(state.timer);
      state.timer = null;
    }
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

  private emitTelemetry(event: RunningLivenessTelemetryEvent): void {
    try {
      this.options.onTelemetry?.(event);
    } catch {}
  }

  private async fire(agentId: string): Promise<void> {
    const state = this.agents.get(agentId);
    if (!state || state.inFlight) return;

    const activity = this.options.getActivity(agentId);
    if (!activity.parentRunning && !activity.hasWorkingClones) {
      this.clearAgent(agentId);
      return;
    }

    const nowMs = this.now();
    const elapsedMs = Math.max(this.intervalMs, nowMs - state.silentSinceMs);
    const nextCount = state.reminderCount + 1;
    const surface = classifySurface(activity);
    const target: RunningLivenessTelemetryEvent["target"] = activity.parentRunning ? "steer" : "wake";
    const message = {
      id: `${agentId}:liveness:${nowMs}:${nextCount}`,
      text: buildLivenessReminderPrompt(elapsedMs, activity),
    };

    state.inFlight = true;
    const fireGen = state.generation;
    let delivered = false;
    let threw = false;
    let errorDetail: string | undefined;

    try {
      delivered = (await this.options.deliver(agentId, message)) === true;
    } catch (error) {
      threw = true;
      errorDetail = error instanceof Error ? error.message : String(error);
    } finally {
      state.inFlight = false;
    }

    if (delivered) {
      this.emitTelemetry({ surface, target, outcome: "ok", durationMs: elapsedMs, value: nextCount });
    } else {
      const errorCode = threw ? "deliver_threw" : "deliver_rejected";
      this.emitTelemetry({ surface, target, outcome: "error", errorCode, durationMs: elapsedMs });
      this.options.onLog?.("warn", "running liveness reminder delivery failed", {
        agentId,
        surface,
        target,
        errorCode,
        ...(errorDetail ? { error: errorDetail } : {}),
      });
    }

    if (this.stopped || this.agents.get(agentId) !== state) return;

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

    state.consecutiveErrors += 1;
    if (state.consecutiveErrors >= this.maxConsecutiveErrors) {
      state.pausedByError = true;
      this.options.onLog?.("warn", "running liveness reminder paused after consecutive delivery failures", {
        agentId,
        consecutiveErrors: state.consecutiveErrors,
      });
      return;
    }
    this.armTimer(agentId, state, this.intervalMs);
  }
}
