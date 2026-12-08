import type { AgentActivityState } from "@alook/shared";
import type { ActiveRuntimeAttribution } from "./daily-token-usage.js";

export const DEFAULT_ACTIVE_RUNTIME_CHECKPOINT_MS = 30_000;
export const DEFAULT_SLEEP_JUMP_TOLERANCE_MS = 15_000;

interface ActiveRunEntry {
  wallStartMs: number;
  monoStartMs: number;
  attribution: ActiveRuntimeAttribution;
}

export interface ActiveRuntimeTrackerOptions {
  recordSegment: (
    botId: string,
    startMs: number,
    endMs: number,
    attribution: ActiveRuntimeAttribution,
  ) => Promise<void> | void;
  resolveAttribution?: (botId: string) => ActiveRuntimeAttribution;
  onError?: (botId: string, error: unknown) => void;
  checkpointIntervalMs?: number;
  sleepJumpToleranceMs?: number;
  nowWallMs?: () => number;
  nowMonoMs?: () => number;
}

function mergeAttribution(
  current: ActiveRuntimeAttribution,
  incoming?: ActiveRuntimeAttribution,
): ActiveRuntimeAttribution {
  if (!incoming) return current;
  return {
    backendId: incoming.backendId ?? current.backendId ?? null,
    model: incoming.model ?? current.model ?? null,
  };
}

function didAttributionChange(
  current: ActiveRuntimeAttribution,
  incoming?: ActiveRuntimeAttribution,
): boolean {
  if (!incoming) return false;
  const backendChanged = Boolean(
    current.backendId && incoming.backendId && current.backendId !== incoming.backendId,
  );
  const modelChanged = Boolean(
    current.model && incoming.model && current.model !== incoming.model,
  );
  return backendChanged || modelChanged;
}

export class ActiveRuntimeTracker {
  private readonly active = new Map<string, ActiveRunEntry>();
  private readonly inFlight = new Set<Promise<void>>();
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private readonly checkpointIntervalMs: number;
  private readonly sleepJumpToleranceMs: number;
  private readonly nowWallMs: () => number;
  private readonly nowMonoMs: () => number;

  constructor(private readonly opts: ActiveRuntimeTrackerOptions) {
    this.checkpointIntervalMs = opts.checkpointIntervalMs ?? DEFAULT_ACTIVE_RUNTIME_CHECKPOINT_MS;
    this.sleepJumpToleranceMs = opts.sleepJumpToleranceMs ?? DEFAULT_SLEEP_JUMP_TOLERANCE_MS;
    this.nowWallMs = opts.nowWallMs ?? (() => Date.now());
    this.nowMonoMs = opts.nowMonoMs ?? (() => performance.now());
  }

  observeActivity(
    botId: string,
    state: AgentActivityState,
    attribution?: ActiveRuntimeAttribution,
  ): Promise<void> {
    const resolved = attribution ?? this.opts.resolveAttribution?.(botId);
    if (state === "running") {
      const existing = this.active.get(botId);
      if (existing) {
        if (didAttributionChange(existing.attribution, resolved)) {
          const wallNow = this.nowWallMs();
          const monoNow = this.nowMonoMs();
          const flushPromise = this.flushEntry(botId, existing, wallNow, monoNow);
          existing.wallStartMs = wallNow;
          existing.monoStartMs = monoNow;
          existing.attribution = {
            backendId: resolved?.backendId ?? existing.attribution.backendId ?? null,
            model: resolved?.model ?? null,
          };
          return flushPromise;
        }
        existing.attribution = mergeAttribution(existing.attribution, resolved);
        return Promise.resolve();
      }
      this.active.set(botId, {
        wallStartMs: this.nowWallMs(),
        monoStartMs: this.nowMonoMs(),
        attribution: resolved ?? {},
      });
      this.ensureTimer();
      return Promise.resolve();
    }

    const existing = this.active.get(botId);
    if (!existing) return Promise.resolve();
    this.active.delete(botId);
    if (this.active.size === 0) this.clearTimer();
    existing.attribution = mergeAttribution(existing.attribution, resolved);
    return this.flushEntry(botId, existing, this.nowWallMs(), this.nowMonoMs());
  }

  checkpointAll(): Promise<void> {
    if (this.active.size === 0) return Promise.resolve();
    const wallNow = this.nowWallMs();
    const monoNow = this.nowMonoMs();
    const tasks: Promise<void>[] = [];
    for (const [botId, entry] of this.active) {
      const resolved = this.opts.resolveAttribution?.(botId);
      const attributionForSegment = didAttributionChange(entry.attribution, resolved)
        ? entry.attribution
        : mergeAttribution(entry.attribution, resolved);
      tasks.push(this.flushEntry(botId, { ...entry, attribution: attributionForSegment }, wallNow, monoNow));
      entry.wallStartMs = wallNow;
      entry.monoStartMs = monoNow;
      entry.attribution = resolved
        ? {
            backendId: resolved.backendId ?? entry.attribution.backendId ?? null,
            model: resolved.model ?? entry.attribution.model ?? null,
          }
        : entry.attribution;
    }
    return Promise.all(tasks).then(() => undefined);
  }

  async flushAll(): Promise<void> {
    this.clearTimer();
    const wallNow = this.nowWallMs();
    const monoNow = this.nowMonoMs();
    const entries = [...this.active.entries()];
    this.active.clear();
    for (const [botId, entry] of entries) {
      const resolved = this.opts.resolveAttribution?.(botId);
      entry.attribution = mergeAttribution(entry.attribution, resolved);
      void this.flushEntry(botId, entry, wallNow, monoNow);
    }
    await Promise.allSettled([...this.inFlight]);
  }

  isRunning(botId: string): boolean {
    return this.active.has(botId);
  }

  private computeCreditedWindow(
    entry: ActiveRunEntry,
    wallNow: number,
    monoNow: number,
  ): { startMs: number; endMs: number } | null {
    const monoDelta = Math.max(0, Math.round(monoNow - entry.monoStartMs));
    const wallDelta = Math.round(wallNow - entry.wallStartMs);
    if (wallDelta > 0 && Math.abs(wallDelta - monoDelta) <= this.sleepJumpToleranceMs) {
      return { startMs: entry.wallStartMs, endMs: entry.wallStartMs + wallDelta };
    }
    const capMs = this.checkpointIntervalMs > 0
      ? this.checkpointIntervalMs + this.sleepJumpToleranceMs
      : Number.MAX_SAFE_INTEGER;
    const creditedMs = Math.min(monoDelta, capMs);
    if (creditedMs <= 0) return null;
    if (wallDelta >= creditedMs) {
      return { startMs: entry.wallStartMs, endMs: entry.wallStartMs + creditedMs };
    }
    return { startMs: wallNow - creditedMs, endMs: wallNow };
  }

  private flushEntry(
    botId: string,
    entry: ActiveRunEntry,
    wallNow: number,
    monoNow: number,
  ): Promise<void> {
    const window = this.computeCreditedWindow(entry, wallNow, monoNow);
    if (!window || window.endMs <= window.startMs) return Promise.resolve();
    let result: Promise<void> | void;
    try {
      result = this.opts.recordSegment(botId, window.startMs, window.endMs, entry.attribution);
    } catch (error) {
      this.opts.onError?.(botId, error);
      return Promise.resolve();
    }
    const task = Promise.resolve(result).catch((error) => {
      this.opts.onError?.(botId, error);
    });
    this.inFlight.add(task);
    void task.finally(() => this.inFlight.delete(task));
    return task;
  }

  private ensureTimer(): void {
    if (this.checkpointTimer || this.checkpointIntervalMs <= 0) return;
    this.checkpointTimer = setInterval(() => {
      void this.checkpointAll();
    }, this.checkpointIntervalMs);
    this.checkpointTimer.unref?.();
  }

  private clearTimer(): void {
    if (!this.checkpointTimer) return;
    clearInterval(this.checkpointTimer);
    this.checkpointTimer = null;
  }
}
