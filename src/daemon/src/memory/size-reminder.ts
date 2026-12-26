import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics";
import { scrubAuditSecrets } from "../manager/tool-audit-extractor.js";

export const MEMORY_SIZE_REMINDER_THRESHOLD_BYTES = 16 * 1024;
export const DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS = 3;
const MAX_LOG_ERROR_LEN = 160;

export interface MemoryTurnSizeObservation {
  sizeBytes: number | null;
  sessionClosing?: boolean;
}

export interface MemorySizeTelemetryEvent {
  surface: "memory";
  target: "initial" | "repeat";
  outcome: "ok" | "error";
  errorCode?: string;
  durationMs?: number;
  value: number;
}

export interface MemorySizeReminderOptions {
  canDeliver?: (agentId: string) => boolean;
  deliver: (agentId: string, message: { id: string; text: string }) => boolean | Promise<boolean>;
  thresholdBytes?: number;
  maxConsecutiveNoProgress?: number;
  now?: () => number;
  onTelemetry?: (event: MemorySizeTelemetryEvent) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

interface AgentSizeReminderState {
  lastRemindedAtMs: number;
  lastRemindedBytes: number;
  pendingReminderTurn: boolean;
  consecutiveNoProgress: number;
}

const positiveInt = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;

export function formatMemorySizeKiB(
  bytes: number,
  thresholdBytes = MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
): string {
  const safeBytes = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const rounded = Math.round((safeBytes / 1024) * 10) / 10;
  const thresholdKiB = thresholdBytes / 1024;
  const display = safeBytes > thresholdBytes && rounded <= thresholdKiB
    ? thresholdKiB + 0.1
    : rounded;
  return `${display.toFixed(1)} KiB`;
}

export function buildMemorySizeReminderPrompt(
  sizeBytes: number,
  thresholdBytes = MEMORY_SIZE_REMINDER_THRESHOLD_BYTES,
): string {
  const targetKiB = thresholdBytes / 1024;
  return (
    `[Memory Size Reminder] Your \`memory.md\` is now ${formatMemorySizeKiB(sizeBytes, thresholdBytes)} `
    + `(target <= ${targetKiB} KiB); read \`@alook-memory.md\` to deduplicate/trim stale or redundant entries `
    + "and move multi-step detail into `experiences/` (no need to reply)."
  );
}

export class MemorySizeReminder {
  private readonly stateByAgent = new Map<string, AgentSizeReminderState>();
  private readonly inFlightByAgent = new Map<string, symbol>();
  private readonly thresholdBytes: number;
  private readonly maxConsecutiveNoProgress: number;
  private readonly now: () => number;
  private deliverySeq = 0;
  private stopped = false;

  constructor(private readonly options: MemorySizeReminderOptions) {
    this.thresholdBytes = positiveInt(options.thresholdBytes, MEMORY_SIZE_REMINDER_THRESHOLD_BYTES);
    this.maxConsecutiveNoProgress = positiveInt(
      options.maxConsecutiveNoProgress,
      DEFAULT_MEMORY_SIZE_REMINDER_MAX_NO_PROGRESS,
    );
    this.now = options.now ?? Date.now;
  }

  async observeTurnFinish(agentId: string, observation: MemoryTurnSizeObservation): Promise<void> {
    if (this.stopped) return;
    const { sizeBytes, sessionClosing } = observation;
    if (sizeBytes === null || !Number.isFinite(sizeBytes) || sizeBytes <= this.thresholdBytes) {
      this.clearAgent(agentId);
      return;
    }
    if (sessionClosing) {
      const prev = this.stateByAgent.get(agentId);
      if (prev) prev.pendingReminderTurn = false;
      return;
    }
    if (this.inFlightByAgent.has(agentId)) return;

    const nowMs = this.now();
    const prev = this.stateByAgent.get(agentId);
    let target: MemorySizeTelemetryEvent["target"] = "initial";
    let elapsedMs = 0;
    let nextNoProgress = 0;
    if (prev) {
      target = "repeat";
      elapsedMs = Math.max(0, nowMs - prev.lastRemindedAtMs);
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
          return;
        }
      } else {
        prev.consecutiveNoProgress = 0;
      }
    }
    if (this.options.canDeliver && !this.options.canDeliver(agentId)) return;

    const token = Symbol();
    this.inFlightByAgent.set(agentId, token);
    this.deliverySeq += 1;
    const value = Math.min(Math.max(1, Math.ceil(sizeBytes / 1024)), ANALYTICS_PUBLIC_MAX_VALUE);
    let delivered = false;
    let threw = false;
    let errorDetail: string | undefined;
    let stillCurrent = false;
    try {
      delivered = (await this.options.deliver(agentId, {
        id: `${agentId}:memory-size:${nowMs}:${this.deliverySeq}`,
        text: buildMemorySizeReminderPrompt(sizeBytes, this.thresholdBytes),
      })) === true;
    } catch (error) {
      threw = true;
      const raw = error instanceof Error ? error.message : String(error);
      errorDetail = scrubAuditSecrets(raw).replace(/\s+/g, " ").trim().slice(0, MAX_LOG_ERROR_LEN);
    } finally {
      stillCurrent = !this.stopped && this.inFlightByAgent.get(agentId) === token;
      if (stillCurrent) this.inFlightByAgent.delete(agentId);
    }

    const duration = elapsedMs > 0 ? { durationMs: elapsedMs } : {};
    if (delivered) {
      this.emitTelemetry({ surface: "memory", target, outcome: "ok", ...duration, value });
      if (stillCurrent) {
        this.stateByAgent.set(agentId, {
          lastRemindedAtMs: nowMs,
          lastRemindedBytes: sizeBytes,
          pendingReminderTurn: true,
          consecutiveNoProgress: nextNoProgress,
        });
      }
      return;
    }
    if (!stillCurrent) return;
    const errorCode = threw ? "deliver_threw" : "deliver_rejected";
    this.emitTelemetry({ surface: "memory", target, outcome: "error", errorCode, ...duration, value });
    this.options.onLog?.("warn", "memory size reminder delivery failed", {
      agentId,
      target,
      errorCode,
      sizeBytes,
      ...(errorDetail ? { error: errorDetail } : {}),
    });
  }

  cancelPending(agentId: string): void {
    this.inFlightByAgent.delete(agentId);
    const state = this.stateByAgent.get(agentId);
    if (state) state.pendingReminderTurn = false;
  }

  clearAgent(agentId: string): void {
    this.stateByAgent.delete(agentId);
    this.inFlightByAgent.delete(agentId);
  }

  stop(): void {
    this.stopped = true;
    this.stateByAgent.clear();
    this.inFlightByAgent.clear();
  }

  private emitTelemetry(event: MemorySizeTelemetryEvent): void {
    try {
      this.options.onTelemetry?.(event);
    } catch {
      // Fail-open: telemetry errors never disrupt reminder delivery or turn completion.
    }
  }
}
