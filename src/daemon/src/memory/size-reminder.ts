import type { TokenUsageDelta, TokenUsageIdentity } from "@alook/agent-driver";
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics";
import { scrubAuditSecrets } from "../manager/tool-audit-extractor.js";

export const MEMORY_SIZE_REMINDER_THRESHOLD_BYTES = 16 * 1024;
export const DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS = 3;
export const DEFAULT_MEMORY_TOKEN_REMINDER_START = 200_000;
export const DEFAULT_MEMORY_TOKEN_REMINDER_STEP = 200_000;
const MAX_LOG_ERROR_LEN = 160;
const MAX_SEEN_IDENTITIES = 4_096;

export interface MemoryTurnSizeObservation {
  sizeBytes: number | null;
  sessionClosing?: boolean;
}

export interface MemorySizeTelemetryEvent {
  surface: "memory";
  target: "initial" | "repeat";
  outcome: "ok" | "error";
  errorCode?: string;
  value: number;
}

export interface MemoryTokenTelemetryEvent {
  surface: "main" | "clone";
  target: "deliver" | "steer" | "prepend";
  outcome: "ok" | "error";
  errorCode?: string;
  value: number;
}

export interface MemoryReminderOptions {
  canDeliver?: (agentId: string) => boolean;
  deliver: (agentId: string, message: { id: string; text: string }) => boolean;
  thresholdBytes?: number;
  maxConsecutiveNoProgress?: number;
  startTokens?: number;
  stepTokens?: number;
  onSizeTelemetry?: (event: MemorySizeTelemetryEvent) => void;
  onTokenTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

interface AgentSizeState {
  lastRemindedBytes: number;
  pendingReminderTurn: boolean;
  consecutiveNoProgress: number;
}

const positiveInt = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

const clampMetric = (value: number): number =>
  Math.min(Math.max(1, Math.round(value)), ANALYTICS_PUBLIC_MAX_VALUE);

const safePosInt = (n: unknown): number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;

export function formatMemorySizeKiB(
  bytes: number,
  thresholdBytes = MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const rounded = Math.round((safeBytes / 1024) * 10) / 10;
  const thresholdKiB = thresholdBytes / 1024;
  const display = safeBytes > thresholdBytes && rounded <= thresholdKiB ? thresholdKiB + 0.1 : rounded;
  return `${display.toFixed(1)} KiB`;
}

export function formatTokenMilestone(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  if (safe >= 1_000 && safe % 1_000 === 0) return `${safe / 1_000}k`;
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return `${safe}`;
}

export function buildMemorySizeReminderPrompt(
  sizeBytes: number,
  thresholdBytes = MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
): string {
  const targetKiB = thresholdBytes / 1024;
  return (
    `[Memory Size Reminder] Your \`./memory.md\` is now ${formatMemorySizeKiB(sizeBytes, thresholdBytes)} `
    + `(target <= ${targetKiB} KiB); read \`@alook-memory.md\` to deduplicate/trim stale or redundant entries `
    + "and move multi-step detail into `experiences/` (no need to reply)."
  );
}

export function buildMainMemoryTokenReminderPrompt(milestoneTokens: number): string {
  return (
    `[Memory Reminder] ${formatTokenMilestone(milestoneTokens)} new tokens in this session. `
    + "You MUST re-read `./memory.md` (and matching `experiences/`) now so you do not forget "
    + "rules or preferences. Re-reading memory takes only a moment; skipping it and building "
    + "something nobody wants defeats the whole purpose. Clean up stale, duplicate, or useless "
    + "entries (no need to reply to this reminder)."
  );
}

export function buildCloneMemoryTokenReminderPrompt(milestoneTokens: number): string {
  return (
    `[Memory Compliance Reminder] ${formatTokenMilestone(milestoneTokens)} new tokens in this session. `
    + "You MUST re-read `./memory.md` (and matching `experiences/`) now so you do not forget "
    + "rules or preferences. Re-reading memory takes only a moment; skipping it and building "
    + "something nobody wants defeats the whole purpose. Do not edit memory directly—report "
    + "needed updates to the main bot in `/.local/clones` (no need to reply to this reminder)."
  );
}

export class TokenMilestoneCounter {
  private readonly startTokens: number;
  private readonly stepTokens: number;
  private readonly seen = new Set<string>();
  private totalTokens = 0;
  private nextThreshold: number;
  private pendingMilestone: number | null = null;
  private sessionId: string | null = null;

  constructor(startTokens?: number, stepTokens?: number) {
    this.startTokens = positiveInt(startTokens, DEFAULT_MEMORY_TOKEN_REMINDER_START);
    this.stepTokens = positiveInt(stepTokens, DEFAULT_MEMORY_TOKEN_REMINDER_STEP);
    this.nextThreshold = this.startTokens;
  }

  observeSession(sessionId: string): void {
    const trimmed = sessionId.trim();
    if (!trimmed) return;
    if (this.sessionId !== null && this.sessionId !== trimmed) this.reset();
    this.sessionId = trimmed;
  }

  observe(usage: TokenUsageDelta, identity?: TokenUsageIdentity): number | null {
    const delta = Math.min(Number.MAX_SAFE_INTEGER, safePosInt(usage.input) + safePosInt(usage.output));
    if (delta <= 0) return null;
    if (identity && identity.source.trim() && Number.isSafeInteger(identity.index) && identity.index >= 0) {
      const key = `${identity.source}\0${identity.index}`;
      if (this.seen.has(key)) return null;
      if (this.seen.size >= MAX_SEEN_IDENTITIES) this.seen.delete(this.seen.values().next().value!);
      this.seen.add(key);
    }
    this.totalTokens = Math.min(Number.MAX_SAFE_INTEGER, this.totalTokens + delta);
    if (this.totalTokens < this.nextThreshold) return null;
    const prev = this.pendingMilestone;
    this.pendingMilestone = Math.max(prev ?? 0, this.milestoneFor(this.totalTokens));
    return prev === this.pendingMilestone ? null : this.pendingMilestone;
  }

  peek(): number | null {
    return this.pendingMilestone;
  }

  commit(milestoneTokens: number): void {
    this.nextThreshold = Math.max(this.nextThreshold, milestoneTokens + this.stepTokens);
    if (this.pendingMilestone !== null && this.pendingMilestone <= milestoneTokens) {
      this.pendingMilestone = this.totalTokens >= this.nextThreshold ? this.milestoneFor(this.totalTokens) : null;
    }
  }

  revert(milestoneTokens: number): void {
    if (this.nextThreshold > milestoneTokens + this.stepTokens) return;
    this.nextThreshold = Math.min(this.nextThreshold, milestoneTokens);
    this.pendingMilestone = Math.max(this.pendingMilestone ?? 0, milestoneTokens);
  }

  reset(): void {
    this.totalTokens = 0;
    this.nextThreshold = this.startTokens;
    this.pendingMilestone = null;
    this.sessionId = null;
    this.seen.clear();
  }

  private milestoneFor(totalTokens: number): number {
    return this.startTokens + Math.max(0, Math.floor((totalTokens - this.startTokens) / this.stepTokens)) * this.stepTokens;
  }
}

export class MemoryReminder {
  private readonly sizeByAgent = new Map<string, AgentSizeState>();
  private readonly tokenByAgent = new Map<string, TokenMilestoneCounter>();
  private readonly suppressIdleTokenFlush = new Set<string>();
  private readonly thresholdBytes: number;
  private readonly maxConsecutiveNoProgress: number;
  private readonly startTokens: number;
  private readonly stepTokens: number;
  private deliverySeq = 0;
  private stopped = false;

  constructor(private readonly options: MemoryReminderOptions) {
    this.thresholdBytes = positiveInt(options.thresholdBytes, MEMORY_SIZE_REMINDER_THRESHOLD_BYTES);
    this.maxConsecutiveNoProgress = positiveInt(
      options.maxConsecutiveNoProgress,
      DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS,
    );
    this.startTokens = positiveInt(options.startTokens, DEFAULT_MEMORY_TOKEN_REMINDER_START);
    this.stepTokens = positiveInt(options.stepTokens, DEFAULT_MEMORY_TOKEN_REMINDER_STEP);
  }

  observeMainSession(agentId: string, sessionId: string): void {
    if (this.stopped) return;
    this.counterFor(agentId).observeSession(sessionId);
  }

  observeTurnStart(agentId: string): void {
    if (!this.stopped) this.suppressIdleTokenFlush.add(agentId);
  }

  observeTokenUsage(agentId: string, usage: TokenUsageDelta, identity?: TokenUsageIdentity): void {
    if (this.stopped) return;
    this.counterFor(agentId).observe(usage, identity);
    if (!this.suppressIdleTokenFlush.has(agentId)) this.flushTokenReminder(agentId);
  }

  observeTurnFinish(agentId: string, observation: MemoryTurnSizeObservation): void {
    if (this.stopped) return;
    const { sizeBytes, sessionClosing } = observation;
    const overLimit = sizeBytes !== null && Number.isFinite(sizeBytes) && sizeBytes > this.thresholdBytes;
    if (!overLimit) this.sizeByAgent.delete(agentId);
    if (sessionClosing) {
      this.cancelPending(agentId);
      return;
    }
    this.suppressIdleTokenFlush.delete(agentId);
    if (overLimit && this.tryDeliverSizeReminder(agentId, sizeBytes)) return;
    this.flushTokenReminder(agentId);
  }

  cancelPending(agentId: string): void {
    const state = this.sizeByAgent.get(agentId);
    if (state) state.pendingReminderTurn = false;
    this.suppressIdleTokenFlush.add(agentId);
  }

  clearSession(agentId: string): void {
    this.tokenByAgent.delete(agentId);
    this.cancelPending(agentId);
  }

  clearAgent(agentId: string): void {
    this.sizeByAgent.delete(agentId);
    this.tokenByAgent.delete(agentId);
    this.suppressIdleTokenFlush.delete(agentId);
  }

  stop(): void {
    this.stopped = true;
    this.sizeByAgent.clear();
    this.tokenByAgent.clear();
    this.suppressIdleTokenFlush.clear();
  }

  private counterFor(agentId: string): TokenMilestoneCounter {
    let counter = this.tokenByAgent.get(agentId);
    if (!counter) {
      counter = new TokenMilestoneCounter(this.startTokens, this.stepTokens);
      this.tokenByAgent.set(agentId, counter);
    }
    return counter;
  }

  private tryDeliverSizeReminder(agentId: string, sizeBytes: number): boolean {
    const prev = this.sizeByAgent.get(agentId);
    const target: MemorySizeTelemetryEvent["target"] = prev ? "repeat" : "initial";
    let nextNoProgress = 0;
    if (prev) {
      if (prev.pendingReminderTurn) {
        prev.pendingReminderTurn = false;
        nextNoProgress = sizeBytes < prev.lastRemindedBytes ? 0 : prev.consecutiveNoProgress + 1;
        prev.consecutiveNoProgress = nextNoProgress;
        if (nextNoProgress >= this.maxConsecutiveNoProgress) {
          this.options.onLog?.("warn", "memory size reminder paused after consecutive zero-progress turns", {
            agentId,
            sizeBytes,
            consecutiveNoProgress: nextNoProgress,
          });
          return false;
        }
      } else {
        prev.consecutiveNoProgress = 0;
      }
    }
    if (this.options.canDeliver && !this.options.canDeliver(agentId)) return false;

    const value = clampMetric(Math.ceil(sizeBytes / 1024));
    const ok = this.deliverWithTelemetry(
      agentId,
      `${agentId}:memory-size:${++this.deliverySeq}`,
      buildMemorySizeReminderPrompt(sizeBytes, this.thresholdBytes),
      (outcome, errorCode) => this.options.onSizeTelemetry?.({
        surface: "memory",
        target,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        value,
      }),
      "memory size reminder delivery failed",
      { agentId, target, sizeBytes },
    );
    if (ok) {
      this.sizeByAgent.set(agentId, {
        lastRemindedBytes: sizeBytes,
        pendingReminderTurn: true,
        consecutiveNoProgress: nextNoProgress,
      });
    }
    return ok;
  }

  private flushTokenReminder(agentId: string): void {
    const counter = this.tokenByAgent.get(agentId);
    const milestone = counter?.peek() ?? null;
    if (!counter || milestone === null) return;
    if (this.options.canDeliver && !this.options.canDeliver(agentId)) return;

    const value = clampMetric(milestone / 1_000);
    const ok = this.deliverWithTelemetry(
      agentId,
      `${agentId}:memory-token:${milestone}:${++this.deliverySeq}`,
      buildMainMemoryTokenReminderPrompt(milestone),
      (outcome, errorCode) => this.options.onTokenTelemetry?.({
        surface: "main",
        target: "deliver",
        outcome,
        ...(errorCode ? { errorCode } : {}),
        value,
      }),
      "memory token reminder delivery failed",
      { agentId, milestoneTokens: milestone },
    );
    if (ok) counter.commit(milestone);
  }

  private deliverWithTelemetry(
    agentId: string,
    id: string,
    text: string,
    emitTelemetry: (outcome: "ok" | "error", errorCode?: string) => void,
    warnMsg: string,
    warnFields: Record<string, unknown>,
  ): boolean {
    let delivered = false;
    let errorCode: string | undefined;
    let errorDetail: string | undefined;
    try {
      delivered = this.options.deliver(agentId, { id, text }) === true;
      if (!delivered) errorCode = "deliver_rejected";
    } catch (error) {
      errorCode = "deliver_threw";
      const raw = error instanceof Error ? error.message : String(error);
      errorDetail = scrubAuditSecrets(raw).replace(/\s+/g, " ").trim().slice(0, MAX_LOG_ERROR_LEN);
    }
    try {
      emitTelemetry(delivered ? "ok" : "error", errorCode);
    } catch {
      // Fail-open: telemetry errors never disrupt reminder delivery or turn completion.
    }
    if (!delivered) {
      this.options.onLog?.("warn", warnMsg, {
        ...warnFields,
        errorCode,
        ...(errorDetail ? { error: errorDetail } : {}),
      });
    }
    return delivered;
  }
}
