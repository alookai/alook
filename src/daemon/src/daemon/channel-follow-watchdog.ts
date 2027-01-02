import { parseFullMessageRef, parseRef, type DaemonFollowedChannelEntry } from "@alook/shared";
import { isSafeAlookHandle, isSafeRefSegment } from "../auth/owner-message-trust.js";
import { clampTimeoutMs } from "../util/security.js";

export const FOLLOW_BACKOFF_SCHEDULE_MS = [
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  45 * 60_000,
  60 * 60_000,
] as const;

const DEFAULT_MAX_CONSECUTIVE_FOLLOW_ERRORS = 3;
const MAX_FOLLOW_MARK_REFS_PER_CHANNEL = 10;

export interface ChannelFollowMutation {
  agentId: string;
  state: "following" | "unfollowed";
  channel: string;
  channelId?: string;
  updatedAt?: string;
  resetBackoff?: boolean;
  markRefs?: string[];
  blockedByRef?: Record<string, string[]>;
}

export interface ChannelFollowWatchdogOptions {
  canDeliver?: (agentId: string) => boolean;
  deliver(
    agentId: string,
    message: { id: string; text: string },
  ): unknown;
  syncAgentFollow?: (agentId: string) => Promise<readonly DaemonFollowedChannelEntry[] | null>;
  scheduleMs?: readonly number[];
  maxConsecutiveErrors?: number;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

interface ChannelFollowSlot {
  entry: DaemonFollowedChannelEntry;
  backoffStep: number;
  nextDueAtMs: number | null;
  remainingMs: number | null;
}

interface AgentFollowState {
  channels: Map<string, ChannelFollowSlot>;
  busy: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  scheduledFireAtMs: number | null;
  syncing: boolean;
  mutationGen: number;
  consecutiveErrors: number;
  pausedByError: boolean;
  awaitingFollowTurnOutcome: boolean;
}

interface DueFollowReminderItem {
  key: string;
  slot: ChannelFollowSlot;
  entry: DaemonFollowedChannelEntry;
  firedStep: number;
  idleMs: number;
}

function normalizeChannelRef(channel: string): string {
  return channel.trim().toLowerCase();
}

function entryKey(entry: { channelId?: string; channel: string }): string {
  const id = entry.channelId?.trim();
  return id ? `id:${id}` : `ref:${normalizeChannelRef(entry.channel)}`;
}

function findMatchingKey(
  channels: ReadonlyMap<string, ChannelFollowSlot>,
  target: { channelId?: string; channel?: string },
): string | undefined {
  const id = target.channelId?.trim();
  if (id) {
    const direct = `id:${id}`;
    if (channels.has(direct)) return direct;
  }
  const normalized = target.channel ? normalizeChannelRef(target.channel) : "";
  for (const [key, slot] of channels) {
    if (id && slot.entry.channelId && slot.entry.channelId === id) return key;
    if (normalized && normalizeChannelRef(slot.entry.channel) === normalized) return key;
  }
  return undefined;
}

function normalizeMarkRefs(markRefs: readonly string[] | undefined): string[] {
  if (!markRefs || markRefs.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of markRefs) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.slice(-MAX_FOLLOW_MARK_REFS_PER_CHANNEL);
}

function normalizeBlockedByRef(
  raw: Record<string, readonly string[]> | undefined,
  allowedRefs: readonly string[],
): Record<string, string[]> | undefined {
  if (!raw) return undefined;
  const allowed = new Set(allowedRefs);
  const out: Record<string, string[]> = {};
  for (const [ref, handles] of Object.entries(raw)) {
    const trimmedRef = ref.trim();
    if (!trimmedRef || (allowed.size > 0 && !allowed.has(trimmedRef)) || !Array.isArray(handles)) continue;
    const clean: string[] = [];
    const seen = new Set<string>();
    for (const h of handles) {
      if (typeof h !== "string") continue;
      const trimmed = h.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      clean.push(trimmed);
    }
    out[trimmedRef] = clean;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatIdleDuration(ms: number): string {
  if (ms > 60 * 60_000 && ms % (60 * 60_000) === 0) return `${ms / (60 * 60_000)}h`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms >= 1_000 && ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

const FOLLOW_CTRL_CHAR_RE = /[\r\n\t\x00-\x1f\x7f]/;

export function isSafeFollowChannelRef(raw: string): boolean {
  if (!raw || raw.length > 160 || raw !== raw.trim() || FOLLOW_CTRL_CHAR_RE.test(raw)) return false;
  try {
    const p = parseRef(raw);
    if (p.server === ".local" || p.seq !== undefined) return false;
    const serverOk = p.server === ".dm" || p.server === ".group" || isSafeRefSegment(p.server);
    const channelOk = p.server === ".dm"
      ? isSafeAlookHandle(p.channel)
      : isSafeRefSegment(p.channel);
    const threadOk = p.threadRootSeq === undefined
      || (Number.isSafeInteger(p.threadRootSeq) && p.threadRootSeq >= 1);
    return serverOk && channelOk && threadOk;
  } catch {
    return false;
  }
}

function isSafeFollowMarkRef(raw: string): boolean {
  if (!raw || raw.length > 180 || raw !== raw.trim() || FOLLOW_CTRL_CHAR_RE.test(raw)) return false;
  const full = parseFullMessageRef(raw);
  return full !== null && isSafeFollowChannelRef(full.channelRef);
}

function buildFollowPrompt(items: readonly DueFollowReminderItem[]): string {
  const lines: string[] = [];
  for (const item of items) {
    const channel = isSafeFollowChannelRef(item.entry.channel) ? item.entry.channel : "[invalid-channel]";
    lines.push(`- ${channel} (idle ${formatIdleDuration(item.idleMs)})`);
    for (const msgRef of item.entry.markRefs ?? []) {
      if (!isSafeFollowMarkRef(msgRef)) continue;
      const rawBlockers = item.entry.blockedByRef?.[msgRef];
      if (rawBlockers !== undefined) {
        const blockers = rawBlockers.filter((h) => isSafeAlookHandle(h));
        const suffix = blockers.length > 0 ? ` (blocked: ${blockers.join(", ")})` : " (blocked)";
        lines.push(`  • ${msgRef}${suffix}`);
      } else {
        lines.push(`  • ${msgRef}`);
      }
    }
  }
  const header = items.length === 1
    ? `Follow-up reminder: You have been idle for ${formatIdleDuration(items[0]!.idleMs)} while still following:`
    : "Follow-up reminder: You have been idle while still following:";
  return [
    header,
    lines.join("\n"),
    "",
    "If marked work is still progressing, follow up to ask for results or move it forward — keep the mark open and running.",
    "If a mark is `blocked` (waiting on `blockedBy`), reminders stay active — check whether they replied or send a brief gentle nudge if enough time has passed.",
    "Only set `\"hold\": true` with `\"holdBy\": [\"@handle#NNNN\"]` (`alook message property set -h`) when explicitly asked to defer for later (pauses reminders automatically).",
    "If finished, remove the mark (`alook message property remove -h`).",
  ].join("\n");
}

export class ChannelFollowWatchdog {
  private readonly agents = new Map<string, AgentFollowState>();
  private readonly scheduleMs: readonly number[];
  private readonly maxConsecutiveErrors: number;
  private readonly now: () => number;
  private readonly setTimer: NonNullable<ChannelFollowWatchdogOptions["setTimer"]>;
  private readonly clearTimer: NonNullable<ChannelFollowWatchdogOptions["clearTimer"]>;
  private stopped = false;

  constructor(private readonly options: ChannelFollowWatchdogOptions) {
    const schedule = options.scheduleMs && options.scheduleMs.length > 0
      ? options.scheduleMs
      : FOLLOW_BACKOFF_SCHEDULE_MS;
    this.scheduleMs = schedule;
    this.maxConsecutiveErrors = Math.max(1, options.maxConsecutiveErrors ?? DEFAULT_MAX_CONSECUTIVE_FOLLOW_ERRORS);
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, clampTimeoutMs(delayMs)));
    this.clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer));
  }

  private getOrCreate(agentId: string): AgentFollowState {
    let state = this.agents.get(agentId);
    if (!state) {
      state = {
        channels: new Map(),
        busy: false,
        timer: null,
        scheduledFireAtMs: null,
        syncing: false,
        mutationGen: 0,
        consecutiveErrors: 0,
        pausedByError: false,
        awaitingFollowTurnOutcome: false,
      };
      this.agents.set(agentId, state);
    }
    return state;
  }

  private stepDelayMs(step: number): number {
    const clamped = Math.max(0, Math.min(step, this.scheduleMs.length - 1));
    return this.scheduleMs[clamped]!;
  }

  private isPaused(state: AgentFollowState): boolean {
    return state.busy || state.pausedByError;
  }

  private makeSlot(
    entry: DaemonFollowedChannelEntry,
    paused: boolean,
    nowMs: number,
    backoffStep = 0,
  ): ChannelFollowSlot {
    const delayMs = this.stepDelayMs(backoffStep);
    const markRefs = normalizeMarkRefs(entry.markRefs);
    const blockedByRef = normalizeBlockedByRef(entry.blockedByRef, markRefs);
    const normalized: DaemonFollowedChannelEntry = {
      channelId: entry.channelId,
      channel: entry.channel,
      updatedAt: entry.updatedAt,
      ...(entry.lastActivityAt ? { lastActivityAt: entry.lastActivityAt } : {}),
      ...(markRefs.length > 0 ? { markRefs } : {}),
      ...(blockedByRef ? { blockedByRef } : {}),
    };
    return {
      entry: normalized,
      backoffStep,
      nextDueAtMs: paused ? null : nowMs + delayMs,
      remainingMs: paused ? delayMs : null,
    };
  }

  private resetSlot(slot: ChannelFollowSlot, paused: boolean, nowMs: number): void {
    const delayMs = this.stepDelayMs(0);
    slot.backoffStep = 0;
    if (paused) {
      slot.remainingMs = delayMs;
      slot.nextDueAtMs = null;
    } else {
      slot.nextDueAtMs = nowMs + delayMs;
      slot.remainingMs = null;
    }
  }

  private pauseSlots(state: AgentFollowState, nowMs: number): void {
    for (const slot of state.channels.values()) {
      if (slot.nextDueAtMs !== null) {
        slot.remainingMs = Math.max(0, slot.nextDueAtMs - nowMs);
        slot.nextDueAtMs = null;
      } else if (slot.remainingMs === null) {
        slot.remainingMs = this.stepDelayMs(slot.backoffStep);
      }
    }
  }

  private resumeSlots(state: AgentFollowState, nowMs: number): void {
    for (const slot of state.channels.values()) {
      if (slot.nextDueAtMs === null) {
        const delayMs = slot.remainingMs ?? this.stepDelayMs(slot.backoffStep);
        slot.nextDueAtMs = nowMs + Math.max(0, delayMs);
        slot.remainingMs = null;
      }
    }
  }

  private cancelTimer(state: AgentFollowState): void {
    if (state.timer !== null) {
      this.clearTimer(state.timer);
      state.timer = null;
    }
    state.scheduledFireAtMs = null;
  }

  private clearErrorPause(state: AgentFollowState): void {
    const wasPausedByError = state.pausedByError;
    state.consecutiveErrors = 0;
    state.pausedByError = false;
    state.awaitingFollowTurnOutcome = false;
    if (wasPausedByError && !state.busy) {
      this.resumeSlots(state, this.now());
    }
  }

  private armTimer(agentId: string, state: AgentFollowState): void {
    this.cancelTimer(state);
    if (this.stopped || state.busy || state.syncing || state.pausedByError || state.channels.size === 0) {
      return;
    }
    const nowMs = this.now();
    let earliestDueAtMs = Number.POSITIVE_INFINITY;
    for (const slot of state.channels.values()) {
      if (slot.nextDueAtMs === null) {
        const delayMs = slot.remainingMs ?? this.stepDelayMs(slot.backoffStep);
        slot.nextDueAtMs = nowMs + Math.max(0, delayMs);
        slot.remainingMs = null;
      }
      if (slot.nextDueAtMs < earliestDueAtMs) {
        earliestDueAtMs = slot.nextDueAtMs;
      }
    }
    if (!Number.isFinite(earliestDueAtMs)) return;
    const delayMs = Math.max(0, earliestDueAtMs - nowMs);
    state.scheduledFireAtMs = earliestDueAtMs;
    const timer = this.setTimer(() => {
      const firedTargetMs = state.scheduledFireAtMs ?? this.now();
      state.timer = null;
      state.scheduledFireAtMs = null;
      void this.handleTimerFired(agentId, firedTargetMs);
    }, delayMs);
    timer.unref?.();
    state.timer = timer;
  }

  private applyServerSnapshotToAgent(
    agentId: string,
    state: AgentFollowState,
    entries: readonly DaemonFollowedChannelEntry[],
    nowMs: number,
  ): void {
    const previous = new Map(state.channels);
    const next = new Map<string, ChannelFollowSlot>();
    let addedNewChannel = false;
    const paused = this.isPaused(state);

    for (const raw of entries) {
      const channel = raw.channel?.trim();
      if (!channel) continue;
      const markRefs = raw.markRefs?.length ? normalizeMarkRefs(raw.markRefs) : undefined;
      const blockedByRef = markRefs ? normalizeBlockedByRef(raw.blockedByRef, markRefs) : undefined;
      const entry: DaemonFollowedChannelEntry = {
        channelId: raw.channelId,
        channel,
        updatedAt: raw.updatedAt,
        ...(raw.lastActivityAt ? { lastActivityAt: raw.lastActivityAt } : {}),
        ...(markRefs?.length ? { markRefs } : {}),
        ...(blockedByRef ? { blockedByRef } : {}),
      };
      const key = entryKey(entry);
      const prevKey = findMatchingKey(previous, entry);
      const prevSlot = prevKey ? previous.get(prevKey) : undefined;
      if (prevSlot) {
        const mergedMarkRefs = entry.markRefs ?? prevSlot.entry.markRefs;
        const mergedBlockedByRef = raw.markRefs !== undefined
          ? entry.blockedByRef
          : prevSlot.entry.blockedByRef;
        prevSlot.entry = {
          channelId: entry.channelId || prevSlot.entry.channelId,
          channel: entry.channel,
          updatedAt: entry.updatedAt || prevSlot.entry.updatedAt,
          ...(entry.lastActivityAt ?? prevSlot.entry.lastActivityAt
            ? { lastActivityAt: entry.lastActivityAt ?? prevSlot.entry.lastActivityAt }
            : {}),
          ...(mergedMarkRefs?.length ? { markRefs: mergedMarkRefs } : {}),
          ...(mergedBlockedByRef ? { blockedByRef: mergedBlockedByRef } : {}),
        };
        next.set(key, prevSlot);
      } else {
        addedNewChannel = true;
        next.set(key, this.makeSlot(entry, paused, nowMs, 0));
      }
    }

    state.channels = next;
    if (state.channels.size === 0) {
      this.cancelTimer(state);
      this.clearErrorPause(state);
    } else {
      if (addedNewChannel && state.pausedByError) {
        this.clearErrorPause(state);
      }
      if (!state.busy && !state.syncing && !state.pausedByError) {
        this.armTimer(agentId, state);
      }
    }
  }

  private rollbackDueItems(dueItems: readonly DueFollowReminderItem[], nowMs: number): void {
    for (const item of dueItems) {
      item.slot.backoffStep = item.firedStep;
      item.slot.nextDueAtMs = nowMs + this.stepDelayMs(item.firedStep);
      item.slot.remainingMs = null;
    }
  }

  private async handleTimerFired(agentId: string, scheduledFireAtMs: number): Promise<void> {
    if (this.stopped) return;
    const state = this.agents.get(agentId);
    if (!state || state.busy || state.syncing || state.pausedByError || state.channels.size === 0) {
      return;
    }

    state.syncing = true;
    try {
      if (this.options.syncAgentFollow) {
        const genBeforeSync = state.mutationGen;
        let refreshed: readonly DaemonFollowedChannelEntry[] | null = null;
        try {
          refreshed = await this.options.syncAgentFollow(agentId);
        } catch (err) {
          this.options.onLog?.("warn", "follow state refresh failed; falling back to cached channels", {
            agentId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        if (this.stopped || this.agents.get(agentId) !== state) return;
        if (refreshed !== null && state.mutationGen === genBeforeSync) {
          this.applyServerSnapshotToAgent(agentId, state, refreshed, this.now());
        }
      }
      if (this.stopped || state.busy || state.pausedByError || state.channels.size === 0) {
        return;
      }

      const nowMs = this.now();
      const dueCutoffMs = Math.max(nowMs, scheduledFireAtMs);
      const dueItems: DueFollowReminderItem[] = [];
      for (const [key, slot] of state.channels) {
        if (slot.nextDueAtMs !== null && slot.nextDueAtMs <= dueCutoffMs) {
          const firedStep = slot.backoffStep;
          const idleMs = this.stepDelayMs(firedStep);
          dueItems.push({
            key,
            slot,
            entry: slot.entry,
            firedStep,
            idleMs,
          });
        }
      }

      if (dueItems.length === 0) {
        return;
      }

      const maxStep = this.scheduleMs.length - 1;
      for (const item of dueItems) {
        item.slot.backoffStep = Math.min(item.firedStep + 1, maxStep);
        const nextDelayMs = this.stepDelayMs(item.slot.backoffStep);
        item.slot.nextDueAtMs = nowMs + nextDelayMs;
        item.slot.remainingMs = null;
      }

      if (this.options.canDeliver && !this.options.canDeliver(agentId)) {
        this.rollbackDueItems(dueItems, nowMs);
        return;
      }

      const prompt = buildFollowPrompt(dueItems);
      state.awaitingFollowTurnOutcome = true;
      let delivered: unknown;
      try {
        delivered = await this.options.deliver(agentId, {
          id: `${agentId}:follow:${nowMs}`,
          text: prompt,
        });
      } catch (err) {
        if (this.agents.get(agentId) === state) {
          state.awaitingFollowTurnOutcome = false;
          this.rollbackDueItems(dueItems, nowMs);
        }
        throw err;
      }
      if (this.stopped || this.agents.get(agentId) !== state) return;
      if (delivered === false) {
        state.awaitingFollowTurnOutcome = false;
        this.rollbackDueItems(dueItems, nowMs);
        this.options.onLog?.("info", "follow reminder delivery deferred", {
          agentId,
          channels: dueItems.map((i) => i.entry.channel),
        });
        return;
      }

      this.options.onLog?.("info", "follow reminder delivered", {
        agentId,
        channels: dueItems.map((i) => ({
          channel: i.entry.channel,
          step: i.firedStep,
        })),
      });
    } catch (err) {
      this.options.onLog?.("warn", "follow reminder check failed", {
        agentId,
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      state.syncing = false;
      if (
        !this.stopped
        && this.agents.get(agentId) === state
        && !state.busy
        && !state.pausedByError
        && state.channels.size > 0
        && state.timer === null
      ) {
        this.armTimer(agentId, state);
      }
    }
  }

  hydrateAll(snapshot: Record<string, DaemonFollowedChannelEntry[]>): void {
    if (this.stopped) return;
    const nowMs = this.now();
    const seenAgents = new Set<string>();
    for (const [agentId, entries] of Object.entries(snapshot)) {
      seenAgents.add(agentId);
      const state = this.getOrCreate(agentId);
      state.mutationGen += 1;
      this.applyServerSnapshotToAgent(agentId, state, entries, nowMs);
    }
    for (const [agentId, state] of this.agents) {
      if (seenAgents.has(agentId)) continue;
      state.mutationGen += 1;
      state.channels.clear();
      this.cancelTimer(state);
      this.clearErrorPause(state);
    }
  }

  applyMutation(mutation: ChannelFollowMutation): void {
    if (this.stopped) return;
    const channel = mutation.channel.trim();
    if (!channel) return;
    const state = this.getOrCreate(mutation.agentId);
    state.mutationGen += 1;
    const nowMs = this.now();
    const existingKey = findMatchingKey(state.channels, {
      channelId: mutation.channelId,
      channel,
    });

    if (mutation.state === "following") {
      const updatedAt = mutation.updatedAt ?? new Date(nowMs).toISOString();
      const paused = this.isPaused(state);
      const normalizedMarkRefs = mutation.markRefs !== undefined
        ? normalizeMarkRefs(mutation.markRefs)
        : undefined;
      const normalizedBlockedByRef = normalizedMarkRefs !== undefined
        ? normalizeBlockedByRef(mutation.blockedByRef, normalizedMarkRefs)
        : undefined;

      if (existingKey) {
        const existingSlot = state.channels.get(existingKey)!;
        const resolvedChannelId = mutation.channelId || existingSlot.entry.channelId;
        const nextMarkRefs = normalizedMarkRefs ?? existingSlot.entry.markRefs;
        const nextBlockedByRef = normalizedMarkRefs !== undefined
          ? normalizedBlockedByRef
          : existingSlot.entry.blockedByRef;
        const nextEntry: DaemonFollowedChannelEntry = {
          channelId: resolvedChannelId,
          channel,
          updatedAt,
          lastActivityAt: updatedAt,
          ...(nextMarkRefs?.length ? { markRefs: nextMarkRefs } : {}),
          ...(nextBlockedByRef ? { blockedByRef: nextBlockedByRef } : {}),
        };
        const nextKey = entryKey(nextEntry);
        existingSlot.entry = nextEntry;
        if (nextKey !== existingKey) {
          state.channels.delete(existingKey);
          state.channels.set(nextKey, existingSlot);
        }
        if (mutation.resetBackoff) {
          this.resetSlot(existingSlot, paused, nowMs);
        }
      } else {
        const entry: DaemonFollowedChannelEntry = {
          channelId: mutation.channelId ?? "",
          channel,
          updatedAt,
          lastActivityAt: updatedAt,
          ...(normalizedMarkRefs?.length ? { markRefs: normalizedMarkRefs } : {}),
          ...(normalizedBlockedByRef ? { blockedByRef: normalizedBlockedByRef } : {}),
        };
        state.channels.set(entryKey(entry), this.makeSlot(entry, paused, nowMs, 0));
      }

      this.clearErrorPause(state);
      if (!state.busy && !state.syncing) {
        this.armTimer(mutation.agentId, state);
      }
      return;
    }

    if (existingKey) {
      state.channels.delete(existingKey);
    }
    if (state.channels.size === 0) {
      this.cancelTimer(state);
      this.clearErrorPause(state);
    } else if (!state.busy && !state.syncing && !state.pausedByError) {
      this.armTimer(mutation.agentId, state);
    }
  }

  observeAgentActivity(agentId: string, busy: boolean): void {
    if (this.stopped) return;
    const state = this.getOrCreate(agentId);
    const wasBusy = state.busy;
    state.busy = busy;
    const nowMs = this.now();
    if (busy) {
      if (!wasBusy) {
        this.pauseSlots(state, nowMs);
      }
      this.cancelTimer(state);
      return;
    }
    if (wasBusy && !state.pausedByError) {
      this.resumeSlots(state, nowMs);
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
      this.clearErrorPause(state);
      if (!state.busy && !state.syncing && state.channels.size > 0 && state.timer === null) {
        this.armTimer(agentId, state);
      }
      return;
    }
    if (!state.awaitingFollowTurnOutcome) return;
    state.awaitingFollowTurnOutcome = false;
    state.consecutiveErrors += 1;
    if (state.consecutiveErrors >= this.maxConsecutiveErrors) {
      state.pausedByError = true;
      this.pauseSlots(state, this.now());
      this.cancelTimer(state);
      this.options.onLog?.("warn", "follow reminder paused after consecutive turn errors", {
        agentId,
        consecutiveErrors: state.consecutiveErrors,
      });
    }
  }

  observeIncomingChannelMessage(agentId: string, channel: string, channelId?: string): void {
    if (this.stopped) return;
    const state = this.agents.get(agentId);
    if (!state || state.channels.size === 0) return;
    const matchedKey = findMatchingKey(state.channels, { channel, channelId });
    if (!matchedKey) {
      if (state.pausedByError) {
        this.clearErrorPause(state);
        if (!state.busy && !state.syncing && state.timer === null) this.armTimer(agentId, state);
      }
      return;
    }
    const slot = state.channels.get(matchedKey)!;
    state.mutationGen += 1;
    this.resetSlot(slot, state.busy, this.now());
    this.clearErrorPause(state);
    if (!state.busy && !state.syncing) {
      this.armTimer(agentId, state);
    }
  }

  clearAgent(agentId: string): void {
    const state = this.agents.get(agentId);
    if (!state) return;
    this.cancelTimer(state);
    state.syncing = false;
    state.channels.clear();
    this.agents.delete(agentId);
  }

  hasFollowedChannels(agentId: string): boolean {
    return (this.agents.get(agentId)?.channels.size ?? 0) > 0;
  }

  isPausedByError(agentId: string): boolean {
    return this.agents.get(agentId)?.pausedByError === true;
  }

  getBackoffStep(agentId: string, target?: { channelId?: string; channel?: string }): number {
    const state = this.agents.get(agentId);
    if (!state || state.channels.size === 0) return 0;
    if (target) {
      const key = findMatchingKey(state.channels, target);
      return key ? (state.channels.get(key)?.backoffStep ?? 0) : 0;
    }
    const first = state.channels.values().next().value;
    return first?.backoffStep ?? 0;
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.agents.values()) {
      this.cancelTimer(state);
      state.syncing = false;
    }
    this.agents.clear();
  }
}
