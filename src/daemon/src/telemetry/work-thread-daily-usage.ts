import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TokenUsageDelta, TokenUsageIdentity } from "@alook/agent-driver";
import type { WorkThreadDailyUsageSnapshot } from "@alook/shared";
import {
  DailyTokenUsageStore,
  type ActiveRuntimeAttribution,
  type TokenUsageAttribution,
} from "./daily-token-usage.js";

const WORK_THREAD_USAGE_FILE = "work-thread-daily-token-usage.json";
const WORK_THREAD_USAGE_BUCKET = "work_threads";

export interface WorkThreadUsageWindow {
  usageDay: string;
  usageTimeZone: string;
  snapshots: WorkThreadDailyUsageSnapshot[];
}

export function fingerprintWorkThreadUsageWindow(window: WorkThreadUsageWindow): string {
  return JSON.stringify([window.usageTimeZone, window.usageDay, window.snapshots]);
}

export class WorkThreadDailyUsageStore {
  private readonly store: DailyTokenUsageStore;
  private readonly filePath: string;
  private hasRecorded = false;

  constructor(
    workingDirectoryBase: string,
    now: () => Date = () => new Date(),
    timeZone: string | (() => string) = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {
    this.filePath = join(workingDirectoryBase, ".telemetry", WORK_THREAD_USAGE_FILE);
    this.store = new DailyTokenUsageStore(workingDirectoryBase, now, timeZone, WORK_THREAD_USAGE_FILE);
  }

  get timeZone(): string {
    return this.store.timeZone;
  }

  hasAnyUsage(): boolean {
    return this.hasRecorded || existsSync(this.filePath);
  }

  record(
    delta: TokenUsageDelta,
    identity?: TokenUsageIdentity,
    attribution?: TokenUsageAttribution,
  ): Promise<void> {
    this.hasRecorded = true;
    return this.store.record(WORK_THREAD_USAGE_BUCKET, delta, identity, attribution);
  }

  recordActiveDuration(
    startMs: number,
    endMs: number,
    attribution?: ActiveRuntimeAttribution,
  ): Promise<void> {
    this.hasRecorded = true;
    return this.store.recordActiveDuration(WORK_THREAD_USAGE_BUCKET, startMs, endMs, attribution);
  }

  async usageWindow(): Promise<WorkThreadUsageWindow> {
    const window = await this.store.usageWindow(WORK_THREAD_USAGE_BUCKET);
    return {
      usageDay: window.usageDay,
      usageTimeZone: window.usageTimeZone,
      snapshots: window.snapshots.map((snapshot) => ({
        day: snapshot.day,
        metrics: snapshot.metrics,
        ...(snapshot.breakdowns ? { breakdowns: snapshot.breakdowns } : {}),
      })),
    };
  }

  snapshots(): Promise<WorkThreadDailyUsageSnapshot[]> {
    return this.usageWindow().then((window) => window.snapshots);
  }
}
