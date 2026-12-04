import type { DaemonFocusedChannelEntry } from "@alook/shared";

export const FOCUS_BACKOFF_SCHEDULE_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
] as const;

export const DEFAULT_MAX_CONSECUTIVE_FOCUS_ERRORS = 3;

export interface ChannelFocusMutation {
  agentId: string;
  state: "focused" | "unfocused";
  channel: string;
  channelId?: string;
}

export interface ChannelFocusWatchdogOptions {
  deliver(agentId: string, message: { id: string; text: string }): unknown;
  syncAgentFocus?: (agentId: string) => Promise<readonly DaemonFocusedChannelEntry[] | null>;
  scheduleMs?: readonly number[];
  maxConsecutiveErrors?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

interface AgentFocusState {
  channels: Map<string, DaemonFocusedChannelEntry>;
  backoffStep: number;
  busy: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  generation: number;
  syncing: boolean;
  consecutiveErrors: number;
  pausedByError: boolean;
  awaitingFocusTurnOutcome: boolean;
}

function normalizeChannelRef(channel: string): string {
  return channel.trim().toLowerCase();
}

function entryKey(entry: { channelId?: string; channel: string }): string {
  const id = entry.channelId?.trim();
  return id ? `id:${id}` : `ref:${normalizeChannelRef(entry.channel)}`;
}

function findMatchingKey(
  channels: ReadonlyMap<string, DaemonFocusedChannelEntry>,
  target: { channelId?: string; channel: string },
): string | undefined {
  const id = target.channelId?.trim();
  if (id) {
    const direct = `id:${id}`;
    if (channels.has(direct)) return direct;
  }
  const normalized = normalizeChannelRef(target.channel);
  if (!normalized) return undefined;
  for (const [key, entry] of channels) {
    if (id && entry.channelId && entry.channelId === id) return key;
    if (normalizeChannelRef(entry.channel) === normalized) return key;
  }
  return undefined;
}

function formatIdleDuration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

function buildFocusPrompt(channels: readonly DaemonFocusedChannelEntry[], idleMs: number): string {
  const list = channels.map((entry) => `- ${entry.channel}`).join("\n");
  return [
    `Focus reminder: You have been idle for ${formatIdleDuration(idleMs)} while still focused on:`,
    list,
    "",
    "Continue driving or waiting on these channels as needed. If a channel's work is finished, send your final reply with `--end-focus`. If you are still waiting on someone or an external check with no new update, stay silent and end your turn.",
  ].join("\n");
}

export class ChannelFocusWatchdog {
  private readonly agents = new Map<string, AgentFocusState>();
  private readonly scheduleMs: readonly number[];
  private readonly maxConsecutiveErrors: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<ChannelFocusWatchdogOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<ChannelFocusWatchdogOptions["clearTimer"]>;
  private stopped = false;

  constructor(private readonly options: ChannelFocusWatchdogOptions) {
    const schedule = options.scheduleMs && options.scheduleMs.length > 0
      ? options.scheduleMs
      : FOCUS_BACKOFF_SCHEDULE_MS;
    this.scheduleMs = schedule;
    this.maxConsecutiveErrors = Math.max(1, options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_FOCUS_ERRORS);
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  private getOrCreate(agentId: string): AgentFocusState {
    let state = this.agents.get(agentId);
    if (!state) {
      state = {
        channels: new Map(),
        backoffStep: 0,
        busy: false,
        timer: null,
        generation: 0,
        syncing: false,
        consecutiveErrors: 0,
        pausedByError: false,
        awaitingFocusTurnOutcome: false,
      };
      this.agents.set(agentId, state);
    }
    return state;
  }

  private delayForStep(step: number): number {
    const clamped = Math.min(Math.max(0, step), this.scheduleMs.length - 1);
    return this.scheduleMs[clamped]!;
  }

  private cancelTimer(state: AgentFocusState): void {
    state.generation += 1;
    if (state.timer !== null) {
      this.clearTimer(state.timer);
      state.timer = null;
    }
  }

  private recordFocusError(state: AgentFocusState): void {
    state.consecutiveErrors += 1;
    state.awaitingFocusTurnOutcome = false;
    if (state.consecutiveErrors >= this.maxConsecutiveErrors) {
      state.pausedByError = true;
      this.cancelTimer(state);
    }
  }

  private clearErrorPause(state: AgentFocusState): void {
    state.consecutiveErrors = 0;
    state.pausedByError = false;
    state.awaitingFocusTurnOutcome = false;
  }

  private armTimer(agentId: string, state: AgentFocusState): void {
    if (this.stopped || state.busy || state.syncing || state.pausedByError || state.channels.size === 0) return;
    this.cancelTimer(state);
    const generation = state.generation;
    const firedStep = state.backoffStep;
    const delayMs = this.delayForStep(firedStep);
    state.timer = this.setTimer(() => {
      void this.handleTimerFired(agentId, state, generation, firedStep, delayMs);
    }, delayMs);
    state.timer.unref?.();
  }

  private async handleTimerFired(
    agentId: string,
    state: AgentFocusState,
    generation: number,
    firedStep: number,
    idleMs: number,
  ): Promise<void> {
    if (
      this.stopped
      || this.agents.get(agentId) !== state
      || state.generation !== generation
      || state.busy
      || state.syncing
      || state.pausedByError
      || state.channels.size === 0
    ) {
      return;
    }
    state.timer = null;
    state.syncing = true;

    if (this.options.syncAgentFocus) {
      let synced: readonly DaemonFocusedChannelEntry[] | null = null;
      try {
        synced = await this.options.syncAgentFocus(agentId);
      } catch {
        synced = null;
      }
      if (
        this.stopped
        || this.agents.get(agentId) !== state
        || state.generation !== generation
        || state.busy
        || state.pausedByError
      ) {
        state.syncing = false;
        return;
      }
      if (synced !== null) {
        state.channels.clear();
        for (const entry of synced) {
          if (!entry.channel.trim()) continue;
          state.channels.set(entryKey(entry), entry);
        }
        if (state.channels.size === 0) {
          state.backoffStep = 0;
          this.clearErrorPause(state);
          state.syncing = false;
          return;
        }
      }
    }

    state.syncing = false;
    if (
      this.stopped
      || this.agents.get(agentId) !== state
      || state.generation !== generation
      || state.busy
      || state.pausedByError
      || state.channels.size === 0
    ) {
      return;
    }

    const focusedList = [...state.channels.values()];
    state.backoffStep = Math.min(firedStep + 1, this.scheduleMs.length - 1);
    state.awaitingFocusTurnOutcome = true;

    let deliveryFailed = false;
    try {
      const delivery = this.options.deliver(agentId, {
        id: `${agentId}:focus:${this.now()}:${firedStep}`,
        text: buildFocusPrompt(focusedList, idleMs),
      });
      const resolved = await Promise.resolve(delivery);
      if (resolved === false) deliveryFailed = true;
    } catch {
      deliveryFailed = true;
    }

    if (deliveryFailed && this.agents.get(agentId) === state) {
      this.recordFocusError(state);
    }

    if (
      !this.stopped
      && this.agents.get(agentId) === state
      && state.generation === generation
      && !state.busy
      && !state.syncing
      && !state.pausedByError
      && state.timer === null
      && state.channels.size > 0
    ) {
      this.armTimer(agentId, state);
    }
  }

  hydrateAll(snapshot: Readonly<Record<string, readonly DaemonFocusedChannelEntry[]>>): void {
    if (this.stopped) return;
    const present = new Set(Object.keys(snapshot));
    for (const [agentId, state] of this.agents) {
      if (!present.has(agentId)) {
        this.cancelTimer(state);
        state.channels.clear();
        state.backoffStep = 0;
        this.clearErrorPause(state);
      }
    }
    for (const [agentId, entries] of Object.entries(snapshot)) {
      const state = this.getOrCreate(agentId);
      const valid = entries.filter((entry) => entry.channel.trim().length > 0);
      if (valid.length === 0) {
        this.cancelTimer(state);
        state.channels.clear();
        state.backoffStep = 0;
        this.clearErrorPause(state);
        continue;
      }
      const hadNewChannel = valid.some(
        (entry) => findMatchingKey(state.channels, entry) === undefined,
      );
      state.channels.clear();
      for (const entry of valid) {
        state.channels.set(entryKey(entry), entry);
      }
      if (hadNewChannel) {
        this.clearErrorPause(state);
        state.backoffStep = 0;
        if (!state.busy && !state.syncing) this.armTimer(agentId, state);
      } else if (!state.busy && !state.syncing && !state.pausedByError && state.timer === null) {
        this.armTimer(agentId, state);
      }
    }
  }

  applyMutation(input: ChannelFocusMutation): void {
    if (this.stopped) return;
    const channel = input.channel.trim();
    if (!channel) return;
    const state = this.getOrCreate(input.agentId);

    if (input.state === "focused") {
      const existingKey = findMatchingKey(state.channels, {
        channelId: input.channelId,
        channel,
      });
      const wasFocused = existingKey !== undefined;
      if (existingKey) state.channels.delete(existingKey);
      const entry: DaemonFocusedChannelEntry = {
        channelId: input.channelId ?? "",
        channel,
        updatedAt: new Date(this.now()).toISOString(),
      };
      state.channels.set(entryKey(entry), entry);
      if (!wasFocused) {
        state.backoffStep = 0;
        this.clearErrorPause(state);
        state.syncing = false;
        if (!state.busy) {
          this.armTimer(input.agentId, state);
        } else {
          this.cancelTimer(state);
        }
      } else if (!state.busy && !state.syncing && !state.pausedByError && state.timer === null) {
        this.armTimer(input.agentId, state);
      }
      return;
    }

    const existingKey = findMatchingKey(state.channels, {
      channelId: input.channelId,
      channel,
    });
    if (existingKey) state.channels.delete(existingKey);
    if (state.channels.size === 0) {
      this.cancelTimer(state);
      state.syncing = false;
      state.backoffStep = 0;
      this.clearErrorPause(state);
    }
  }

  observeAgentActivity(agentId: string, busy: boolean): void {
    if (this.stopped) return;
    const state = this.getOrCreate(agentId);
    state.busy = busy;
    if (busy) {
      this.cancelTimer(state);
      return;
    }
    if (state.channels.size > 0 && !state.syncing && !state.pausedByError && state.timer === null) {
      this.armTimer(agentId, state);
    }
  }

  observeTurnOutcome(agentId: string, ok: boolean): void {
    if (this.stopped) return;
    const state = this.agents.get(agentId);
    if (!state) return;
    if (ok) {
      const wasPaused = state.pausedByError;
      this.clearErrorPause(state);
      if (wasPaused && !state.busy && !state.syncing && state.channels.size > 0 && state.timer === null) {
        this.armTimer(agentId, state);
      }
      return;
    }
    if (!state.awaitingFocusTurnOutcome) return;
    this.recordFocusError(state);
  }

  observeIncomingChannelMessage(agentId: string, channel: string, channelId?: string): void {
    if (this.stopped) return;
    const state = this.agents.get(agentId);
    if (!state || state.channels.size === 0) return;
    const matched = findMatchingKey(state.channels, { channel, channelId });
    if (!matched) {
      if (state.pausedByError) {
        this.clearErrorPause(state);
        if (!state.busy && !state.syncing && state.timer === null) this.armTimer(agentId, state);
      }
      return;
    }
    state.backoffStep = 0;
    this.clearErrorPause(state);
    if (!state.busy && !state.syncing) {
      this.armTimer(agentId, state);
    }
  }

  isPausedByError(agentId: string): boolean {
    return this.agents.get(agentId)?.pausedByError ?? false;
  }

  clearAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    this.cancelTimer(state);
    state.syncing = false;
    state.channels.clear();
    state.backoffStep = 0;
    this.agents.delete(agentId);
  }

  hasFocusedChannels(agentId: string): boolean {
    const state = this.agents.get(agentId);
    return Boolean(state && state.channels.size > 0);
  }

  getFocusedChannels(agentId: string): DaemonFocusedChannelEntry[] {
    const state = this.agents.get(agentId);
    return state ? [...state.channels.values()] : [];
  }

  getBackoffStep(agentId: string): number {
    return this.agents.get(agentId)?.backoffStep ?? 0;
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.agents.values()) {
      this.cancelTimer(state);
      state.syncing = false;
      state.channels.clear();
    }
    this.agents.clear();
  }
}
