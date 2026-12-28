import type { AgentActivityState } from "@alook/shared";
import type { ActiveRuntimeAttribution, ActiveRuntimeSegment } from "./daily-token-usage.js";

const DEFAULT_ACTIVE_RUNTIME_CHECKPOINT_MS = 30_000;
const DEFAULT_SLEEP_JUMP_TOLERANCE_MS = 15_000;

export function parentRuntimeWorkerKey(botId: string): string {
  return `parent:${botId}`;
}

interface ActiveRunEntry {
  botId: string;
  workerKey: string;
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
  recordSegments?: (
    botId: string,
    segments: readonly ActiveRuntimeSegment[],
  ) => Promise<void> | void;
  resolveAttribution?: (botId: string, workerKey: string) => ActiveRuntimeAttribution | undefined;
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
    workerKey: string = parentRuntimeWorkerKey(botId),
  ): Promise<void> {
    const resolved = attribution ?? this.opts.resolveAttribution?.(botId, workerKey);
    if (state === "running") {
      const existing = this.active.get(workerKey);
      if (existing) {
        if (didAttributionChange(existing.attribution, resolved)) {
          const wallNow = this.nowWallMs();
          const monoNow = this.nowMonoMs();
          const flushPromise = this.flushEntry(existing.botId, existing, wallNow, monoNow);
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
      this.active.set(workerKey, {
        botId,
        workerKey,
        wallStartMs: this.nowWallMs(),
        monoStartMs: this.nowMonoMs(),
        attribution: resolved ?? {},
      });
      this.ensureTimer();
      return Promise.resolve();
    }

    const existing = this.active.get(workerKey);
    if (!existing) return Promise.resolve();
    this.active.delete(workerKey);
    if (this.active.size === 0) this.clearTimer();
    existing.attribution = mergeAttribution(existing.attribution, resolved);
    return this.flushEntry(existing.botId, existing, this.nowWallMs(), this.nowMonoMs());
  }

  checkpointWorker(
    botId: string,
    workerKey: string = parentRuntimeWorkerKey(botId),
  ): Promise<void> {
    const entry = this.active.get(workerKey);
    if (!entry || entry.botId !== botId) return Promise.resolve();
    const segment = this.advanceEntryForCheckpoint(entry, this.nowWallMs(), this.nowMonoMs());
    return segment ? this.flushSegment(entry.botId, segment) : Promise.resolve();
  }

  checkpointAll(): Promise<void> {
    if (this.active.size === 0) return Promise.resolve();
    const wallNow = this.nowWallMs();
    const monoNow = this.nowMonoMs();
    const byBot = new Map<string, ActiveRuntimeSegment[]>();
    for (const entry of this.active.values()) {
      const segment = this.advanceEntryForCheckpoint(entry, wallNow, monoNow);
      if (!segment) continue;
      const list = byBot.get(entry.botId);
      if (list) list.push(segment);
      else byBot.set(entry.botId, [segment]);
    }
    const tasks: Promise<void>[] = [];
    for (const [botId, segments] of byBot) {
      tasks.push(this.flushBotSegments(botId, segments));
    }
    return Promise.all(tasks).then(() => undefined);
  }

  async flushAll(): Promise<void> {
    this.clearTimer();
    const wallNow = this.nowWallMs();
    const monoNow = this.nowMonoMs();
    const entries = [...this.active.values()];
    this.active.clear();
    const byBot = new Map<string, ActiveRuntimeSegment[]>();
    for (const entry of entries) {
      const resolved = this.opts.resolveAttribution?.(entry.botId, entry.workerKey);
      entry.attribution = mergeAttribution(entry.attribution, resolved);
      const window = this.computeCreditedWindow(entry, wallNow, monoNow);
      if (!window || window.endMs <= window.startMs) continue;
      const segment: ActiveRuntimeSegment = {
        startMs: window.startMs,
        endMs: window.endMs,
        attribution: { ...entry.attribution },
      };
      const list = byBot.get(entry.botId);
      if (list) list.push(segment);
      else byBot.set(entry.botId, [segment]);
    }
    for (const [botId, segments] of byBot) {
      void this.flushBotSegments(botId, segments);
    }
    await Promise.allSettled([...this.inFlight]);
  }

  clearAgent(botId: string): Promise<void> {
    const wallNow = this.nowWallMs();
    const monoNow = this.nowMonoMs();
    const segments: ActiveRuntimeSegment[] = [];
    for (const [workerKey, entry] of this.active) {
      if (entry.botId !== botId) continue;
      this.active.delete(workerKey);
      const resolved = this.opts.resolveAttribution?.(entry.botId, entry.workerKey);
      entry.attribution = mergeAttribution(entry.attribution, resolved);
      const window = this.computeCreditedWindow(entry, wallNow, monoNow);
      if (!window || window.endMs <= window.startMs) continue;
      segments.push({
        startMs: window.startMs,
        endMs: window.endMs,
        attribution: { ...entry.attribution },
      });
    }
    if (this.active.size === 0) this.clearTimer();
    return this.flushBotSegments(botId, segments);
  }

  isRunning(botId: string, workerKey?: string): boolean {
    if (workerKey !== undefined) {
      const entry = this.active.get(workerKey);
      return entry !== undefined && entry.botId === botId;
    }
    for (const entry of this.active.values()) {
      if (entry.botId === botId) return true;
    }
    return false;
  }

  private advanceEntryForCheckpoint(
    entry: ActiveRunEntry,
    wallNow: number,
    monoNow: number,
  ): ActiveRuntimeSegment | null {
    const resolved = this.opts.resolveAttribution?.(entry.botId, entry.workerKey);
    const attributionForSegment = didAttributionChange(entry.attribution, resolved)
      ? { ...entry.attribution }
      : mergeAttribution(entry.attribution, resolved);
    const window = this.computeCreditedWindow(entry, wallNow, monoNow);
    entry.wallStartMs = wallNow;
    entry.monoStartMs = monoNow;
    if (resolved) {
      entry.attribution = {
        backendId: resolved.backendId ?? entry.attribution.backendId ?? null,
        model: resolved.model ?? entry.attribution.model ?? null,
      };
    }
    if (!window || window.endMs <= window.startMs) return null;
    return {
      startMs: window.startMs,
      endMs: window.endMs,
      attribution: attributionForSegment,
    };
  }

  private computeCreditedWindow(
    entry: ActiveRunEntry,
    wallNow: number,
    monoNow: number,
  ): { startMs: number; endMs: number } | null {
    const monoDelta = Math.max(0, Math.round(monoNow - entry.monoStartMs));
    const wallDelta = Math.round(wallNow - entry.wallStartMs);
    const capMs = this.checkpointIntervalMs > 0
      ? this.checkpointIntervalMs + this.sleepJumpToleranceMs
      : Number.MAX_SAFE_INTEGER;
    if (wallDelta > 0 && Math.abs(wallDelta - monoDelta) <= this.sleepJumpToleranceMs) {
      const creditedMs = Math.min(wallDelta, capMs);
      return creditedMs > 0
        ? { startMs: entry.wallStartMs, endMs: entry.wallStartMs + creditedMs }
        : null;
    }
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
    return this.flushSegment(botId, {
      startMs: window.startMs,
      endMs: window.endMs,
      attribution: entry.attribution,
    });
  }

  private flushSegment(botId: string, segment: ActiveRuntimeSegment): Promise<void> {
    return this.trackWrite(botId, () => this.opts.recordSegment(
      botId,
      segment.startMs,
      segment.endMs,
      segment.attribution ?? {},
    ));
  }

  private flushBotSegments(botId: string, segments: readonly ActiveRuntimeSegment[]): Promise<void> {
    if (segments.length === 0) return Promise.resolve();
    if (this.opts.recordSegments) {
      return this.trackWrite(botId, () => this.opts.recordSegments!(botId, segments));
    }
    return Promise.all(segments.map((segment) => this.flushSegment(botId, segment))).then(() => undefined);
  }

  private trackWrite(botId: string, run: () => Promise<void> | void): Promise<void> {
    let result: Promise<void> | void;
    try {
      result = run();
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
