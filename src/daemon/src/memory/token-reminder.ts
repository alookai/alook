import type { TokenUsageDelta, TokenUsageIdentity } from "@alook/agent-driver";
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics";
import { scrubAuditSecrets } from "../manager/tool-audit-extractor.js";

export const DEFAULT_MEMORY_TOKEN_REMINDER_START = 200_000;
export const DEFAULT_MEMORY_TOKEN_REMINDER_STEP = 100_000;
const MAX_LOG_ERROR_LEN = 160;
const MAX_SEEN_SOURCES = 64;
const MAX_RANGES_PER_SOURCE = 256;

export interface MemoryTokenTelemetryEvent {
  surface: "main" | "clone";
  target: "deliver" | "steer" | "prepend";
  outcome: "ok" | "error";
  errorCode?: string;
  value: number;
}

export interface MemoryTokenReminderOptions {
  canDeliverMain?: (agentId: string) => boolean;
  deliverMain: (agentId: string, message: { id: string; text: string }) => boolean | Promise<boolean>;
  startTokens?: number;
  stepTokens?: number;
  onTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

export interface PendingCloneMemoryReminder {
  readonly milestoneTokens: number;
  readonly text: string;
}

export interface CloneMemoryTokenReminderController {
  observeCloneTokenUsage(
    agentId: string,
    cloneHandle: string,
    usage: TokenUsageDelta,
    identity?: TokenUsageIdentity,
  ): number | null;
  peekCloneReminder(agentId: string, cloneHandle: string): PendingCloneMemoryReminder | null;
  commitCloneReminder(
    agentId: string,
    cloneHandle: string,
    milestoneTokens: number,
    target: "steer" | "prepend",
  ): void;
  revertCloneReminder(agentId: string, cloneHandle: string, milestoneTokens: number): void;
  clearClone(agentId: string, cloneHandle: string): void;
  clearAgentClones(agentId: string): void;
}

interface TokenCounterState {
  totalTokens: number;
  nextThreshold: number;
  seenBySource: Map<string, Array<[number, number]>>;
}

interface MainTokenCounterState extends TokenCounterState {
  sessionId: string | null;
}

interface CloneTokenCounterState extends TokenCounterState {
  pendingMilestone: number | null;
}

const positiveInt = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

function nonCachedDelta(usage: TokenUsageDelta): number {
  const input = typeof usage.input === "number" && Number.isSafeInteger(usage.input) && usage.input > 0
    ? usage.input
    : 0;
  const output = typeof usage.output === "number" && Number.isSafeInteger(usage.output) && usage.output > 0
    ? usage.output
    : 0;
  if (input === 0 && output === 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, input + output);
}

function recordSeenIdentity(
  seenBySource: Map<string, Array<[number, number]>>,
  identity: TokenUsageIdentity | undefined,
): boolean {
  if (!identity || !identity.source.trim() || !Number.isSafeInteger(identity.index) || identity.index < 0) {
    return true;
  }
  const idx = identity.index;
  let ranges = seenBySource.get(identity.source);
  if (!ranges) {
    if (seenBySource.size >= MAX_SEEN_SOURCES) {
      const oldest = seenBySource.keys().next().value;
      if (oldest !== undefined) seenBySource.delete(oldest);
    }
    seenBySource.set(identity.source, [[idx, idx]]);
    return true;
  }
  let pos = 0;
  while (pos < ranges.length && ranges[pos]![1] + 1 < idx) pos += 1;
  if (pos < ranges.length) {
    const cur = ranges[pos]!;
    if (idx >= cur[0] && idx <= cur[1]) return false;
    if (idx === cur[0] - 1) {
      cur[0] = idx;
      return true;
    }
    if (idx === cur[1] + 1) {
      cur[1] = idx;
      const next = ranges[pos + 1];
      if (next && cur[1] + 1 >= next[0]) {
        cur[1] = Math.max(cur[1], next[1]);
        ranges.splice(pos + 1, 1);
      }
      return true;
    }
  }
  ranges.splice(pos, 0, [idx, idx]);
  if (ranges.length > MAX_RANGES_PER_SOURCE) {
    ranges = ranges.slice(ranges.length - MAX_RANGES_PER_SOURCE);
    seenBySource.set(identity.source, ranges);
  }
  return true;
}

function cloneKey(agentId: string, cloneHandle: string): string {
  return `${agentId}\0${cloneHandle.trim().toLowerCase()}`;
}

function telemetryValueForTokens(milestoneTokens: number): number {
  return Math.min(Math.max(1, Math.round(milestoneTokens / 1_000)), ANALYTICS_PUBLIC_MAX_VALUE);
}

export function formatTokenMilestone(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  if (safe >= 1_000 && safe % 1_000 === 0) return `${safe / 1_000}k`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return `${safe}`;
}

export function buildMainMemoryTokenReminderPrompt(milestoneTokens: number): string {
  return (
    `[Memory Reminder] ${formatTokenMilestone(milestoneTokens)} new tokens in this session. `
    + "Re-check `./memory.md` and matching `experiences/` to keep following your memory, "
    + "and clean up stale, duplicate, or useless entries (no need to reply to this reminder)."
  );
}

export function buildCloneMemoryTokenReminderPrompt(milestoneTokens: number): string {
  return (
    `[Memory Compliance Reminder] ${formatTokenMilestone(milestoneTokens)} new tokens in this session. `
    + "Re-check `./memory.md` and matching `experiences/` to keep following your memory. "
    + "Do not edit memory directly—report needed updates to the main bot in `/.local/clones` "
    + "(no need to reply to this reminder)."
  );
}

export class MemoryTokenReminder implements CloneMemoryTokenReminderController {
  private readonly mainByAgent = new Map<string, MainTokenCounterState>();
  private readonly inFlightMain = new Map<string, symbol>();
  private readonly cloneByKey = new Map<string, CloneTokenCounterState>();
  private readonly startTokens: number;
  private readonly stepTokens: number;
  private deliverySeq = 0;
  private stopped = false;

  constructor(private readonly options: MemoryTokenReminderOptions) {
    this.startTokens = positiveInt(options.startTokens, DEFAULT_MEMORY_TOKEN_REMINDER_START);
    this.stepTokens = positiveInt(options.stepTokens, DEFAULT_MEMORY_TOKEN_REMINDER_STEP);
  }

  observeMainSession(agentId: string, sessionId: string): void {
    if (this.stopped) return;
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    const state = this.mainByAgent.get(agentId);
    if (!state || (state.sessionId !== null && state.sessionId !== trimmed)) {
      this.inFlightMain.delete(agentId);
      this.mainByAgent.set(agentId, {
        sessionId: trimmed,
        totalTokens: 0,
        nextThreshold: this.startTokens,
        seenBySource: new Map(),
      });
      return;
    }
    state.sessionId = trimmed;
  }

  async observeMainTokenUsage(
    agentId: string,
    usage: TokenUsageDelta,
    identity?: TokenUsageIdentity,
  ): Promise<void> {
    if (this.stopped) return;
    const delta = nonCachedDelta(usage);
    if (delta <= 0) return;

    let state = this.mainByAgent.get(agentId);
    if (!state) {
      state = { sessionId: null, totalTokens: 0, nextThreshold: this.startTokens, seenBySource: new Map() };
      this.mainByAgent.set(agentId, state);
    }
    if (!recordSeenIdentity(state.seenBySource, identity)) return;

    state.totalTokens = Math.min(Number.MAX_SAFE_INTEGER, state.totalTokens + delta);
    await this.drainMainMilestone(agentId, state);
  }

  private async drainMainMilestone(agentId: string, state: MainTokenCounterState): Promise<void> {
    while (!this.stopped && this.mainByAgent.get(agentId) === state) {
      if (state.totalTokens < state.nextThreshold) return;
      if (this.inFlightMain.has(agentId)) return;
      if (this.options.canDeliverMain && !this.options.canDeliverMain(agentId)) return;

      const milestoneTokens = this.milestoneFor(state.totalTokens);
      const token = Symbol();
      this.inFlightMain.set(agentId, token);
      this.deliverySeq += 1;
      const value = telemetryValueForTokens(milestoneTokens);
      let delivered = false;
      let threw = false;
      let errorDetail: string | undefined;
      let stillCurrent = false;
      try {
        delivered = (await this.options.deliverMain(agentId, {
          id: `${agentId}:memory-token:${milestoneTokens}:${this.deliverySeq}`,
          text: buildMainMemoryTokenReminderPrompt(milestoneTokens),
        })) === true;
      } catch (error) {
        threw = true;
        const raw = error instanceof Error ? error.message : String(error);
        errorDetail = scrubAuditSecrets(raw).replace(/\s+/g, " ").trim().slice(0, MAX_LOG_ERROR_LEN);
      } finally {
        stillCurrent = !this.stopped && this.inFlightMain.get(agentId) === token;
        if (stillCurrent) this.inFlightMain.delete(agentId);
      }

      if (delivered) {
        this.emitTelemetry({ surface: "main", target: "deliver", outcome: "ok", value });
        if (!stillCurrent || this.mainByAgent.get(agentId) !== state) return;
        state.nextThreshold = Math.max(state.nextThreshold, milestoneTokens + this.stepTokens);
        continue;
      }
      if (!stillCurrent) return;
      const errorCode = threw ? "deliver_threw" : "deliver_rejected";
      this.emitTelemetry({ surface: "main", target: "deliver", outcome: "error", errorCode, value });
      this.options.onLog?.("warn", "memory token reminder delivery failed", {
        agentId,
        milestoneTokens,
        errorCode,
        ...(errorDetail ? { error: errorDetail } : {}),
      });
      return;
    }
  }

  observeCloneTokenUsage(
    agentId: string,
    cloneHandle: string,
    usage: TokenUsageDelta,
    identity?: TokenUsageIdentity,
  ): number | null {
    if (this.stopped) return null;
    const delta = nonCachedDelta(usage);
    if (delta <= 0) return null;

    const key = cloneKey(agentId, cloneHandle);
    let state = this.cloneByKey.get(key);
    if (!state) {
      state = {
        totalTokens: 0,
        nextThreshold: this.startTokens,
        seenBySource: new Map(),
        pendingMilestone: null,
      };
      this.cloneByKey.set(key, state);
    }
    if (!recordSeenIdentity(state.seenBySource, identity)) return null;

    state.totalTokens = Math.min(Number.MAX_SAFE_INTEGER, state.totalTokens + delta);
    if (state.totalTokens < state.nextThreshold) return null;

    const milestoneTokens = this.milestoneFor(state.totalTokens);
    const previousPending = state.pendingMilestone;
    state.pendingMilestone = previousPending === null
      ? milestoneTokens
      : Math.max(previousPending, milestoneTokens);
    return previousPending === state.pendingMilestone ? null : state.pendingMilestone;
  }

  peekCloneReminder(agentId: string, cloneHandle: string): PendingCloneMemoryReminder | null {
    if (this.stopped) return null;
    const state = this.cloneByKey.get(cloneKey(agentId, cloneHandle));
    if (!state || state.pendingMilestone === null) return null;
    return {
      milestoneTokens: state.pendingMilestone,
      text: buildCloneMemoryTokenReminderPrompt(state.pendingMilestone),
    };
  }

  commitCloneReminder(
    agentId: string,
    cloneHandle: string,
    milestoneTokens: number,
    target: "steer" | "prepend",
  ): void {
    if (this.stopped) return;
    const state = this.cloneByKey.get(cloneKey(agentId, cloneHandle));
    if (!state) return;
    state.nextThreshold = Math.max(state.nextThreshold, milestoneTokens + this.stepTokens);
    if (state.pendingMilestone !== null && state.pendingMilestone <= milestoneTokens) {
      state.pendingMilestone = state.totalTokens >= state.nextThreshold
        ? this.milestoneFor(state.totalTokens)
        : null;
    }
    this.emitTelemetry({
      surface: "clone",
      target,
      outcome: "ok",
      value: telemetryValueForTokens(milestoneTokens),
    });
  }

  revertCloneReminder(agentId: string, cloneHandle: string, milestoneTokens: number): void {
    if (this.stopped) return;
    const state = this.cloneByKey.get(cloneKey(agentId, cloneHandle));
    if (!state || state.nextThreshold > milestoneTokens + this.stepTokens) return;
    state.nextThreshold = Math.min(state.nextThreshold, milestoneTokens);
    state.pendingMilestone = state.pendingMilestone === null
      ? milestoneTokens
      : Math.max(state.pendingMilestone, milestoneTokens);
  }

  cancelPendingMain(agentId: string): void {
    this.inFlightMain.delete(agentId);
  }

  clearMain(agentId: string): void {
    this.mainByAgent.delete(agentId);
    this.inFlightMain.delete(agentId);
  }

  clearClone(agentId: string, cloneHandle: string): void {
    this.cloneByKey.delete(cloneKey(agentId, cloneHandle));
  }

  clearAgentClones(agentId: string): void {
    const prefix = `${agentId}\0`;
    for (const key of this.cloneByKey.keys()) {
      if (key.startsWith(prefix)) this.cloneByKey.delete(key);
    }
  }

  clearAgent(agentId: string): void {
    this.clearMain(agentId);
    this.clearAgentClones(agentId);
  }

  stop(): void {
    this.stopped = true;
    this.mainByAgent.clear();
    this.inFlightMain.clear();
    this.cloneByKey.clear();
  }

  private milestoneFor(totalTokens: number): number {
    const stepsPastStart = Math.floor((totalTokens - this.startTokens) / this.stepTokens);
    return this.startTokens + Math.max(0, stepsPastStart) * this.stepTokens;
  }

  private emitTelemetry(event: MemoryTokenTelemetryEvent): void {
    try {
      this.options.onTelemetry?.(event);
    } catch {
      // Fail-open: telemetry errors never disrupt token reminder delivery.
    }
  }
}
