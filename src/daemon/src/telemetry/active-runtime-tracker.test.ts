import { afterEach, describe, expect, it, vi } from "vitest";
import { ActiveRuntimeTracker, parentRuntimeWorkerKey } from "./active-runtime-tracker.js";
import type { ActiveRuntimeAttribution, ActiveRuntimeSegment } from "./daily-token-usage.js";

type RecordedSegment = {
  botId: string;
  startMs: number;
  endMs: number;
  attribution: ActiveRuntimeAttribution;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("ActiveRuntimeTracker", () => {
  it("records only active running spans and ignores starting/idle/stopping", async () => {
    let wall = 1_700_000_000_000;
    let mono = 1_000;
    const segments: RecordedSegment[] = [];
    const tracker = new ActiveRuntimeTracker({
      recordSegment: (botId, startMs, endMs, attribution) => {
        segments.push({ botId, startMs, endMs, attribution });
      },
      nowWallMs: () => wall,
      nowMonoMs: () => mono,
      checkpointIntervalMs: 0,
    });

    await tracker.observeActivity("bot-1", "starting", { backendId: "claude", model: "claude-opus-4-6" });
    wall += 8_000;
    mono += 8_000;
    expect(tracker.isRunning("bot-1")).toBe(false);

    await tracker.observeActivity("bot-1", "running", { backendId: "claude", model: "claude-opus-4-6" });
    expect(tracker.isRunning("bot-1")).toBe(true);
    wall += 15_000;
    mono += 15_000;

    await tracker.observeActivity("bot-1", "idle");
    expect(tracker.isRunning("bot-1")).toBe(false);

    wall += 60_000;
    mono += 60_000;
    await tracker.observeActivity("bot-1", "stopping");

    expect(segments).toEqual([{
      botId: "bot-1",
      startMs: 1_700_000_008_000,
      endMs: 1_700_000_023_000,
      attribution: { backendId: "claude", model: "claude-opus-4-6" },
    }]);
  });

  it("flushes incremental checkpoints every interval and resets anchor", async () => {
    vi.useFakeTimers();
    let wall = 1_700_000_000_000;
    let mono = 500;
    const segments: RecordedSegment[] = [];
    const tracker = new ActiveRuntimeTracker({
      recordSegment: (botId, startMs, endMs, attribution) => {
        segments.push({ botId, startMs, endMs, attribution });
      },
      nowWallMs: () => wall,
      nowMonoMs: () => mono,
      checkpointIntervalMs: 30_000,
    });

    await tracker.observeActivity("bot-1", "running", { backendId: "codex-cli", model: "gpt-5.4" });
    wall += 30_000;
    mono += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);

    wall += 12_000;
    mono += 12_000;
    await tracker.observeActivity("bot-1", "idle");

    expect(segments).toEqual([
      {
        botId: "bot-1",
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_030_000,
        attribution: { backendId: "codex-cli", model: "gpt-5.4" },
      },
      {
        botId: "bot-1",
        startMs: 1_700_000_030_000,
        endMs: 1_700_000_042_000,
        attribution: { backendId: "codex-cli", model: "gpt-5.4" },
      },
    ]);
  });

  it("clamps laptop lid-sleep forward jumps and NTP backward jumps using monotonic time", async () => {
    let wall = 1_700_000_000_000;
    let mono = 10_000;
    const segments: RecordedSegment[] = [];
    const tracker = new ActiveRuntimeTracker({
      recordSegment: (botId, startMs, endMs, attribution) => {
        segments.push({ botId, startMs, endMs, attribution });
      },
      nowWallMs: () => wall,
      nowMonoMs: () => mono,
      checkpointIntervalMs: 30_000,
      sleepJumpToleranceMs: 15_000,
    });

    // Forward wall-clock jump (3h lid sleep after 4s of real awake work)
    await tracker.observeActivity("bot-sleep", "running", { backendId: "claude", model: "claude-sonnet-4-6" });
    wall += 3 * 3_600_000 + 4_000;
    mono += 4_000;
    await tracker.observeActivity("bot-sleep", "idle");

    // Backward NTP clock step (-10m after 7s of real awake work)
    await tracker.observeActivity("bot-ntp", "running", { backendId: "cursor", model: null });
    wall -= 600_000;
    mono += 7_000;
    await tracker.observeActivity("bot-ntp", "idle");

    expect(segments[0]).toEqual({
      botId: "bot-sleep",
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_004_000,
      attribution: { backendId: "claude", model: "claude-sonnet-4-6" },
    });
    expect(segments[1]!.endMs - segments[1]!.startMs).toBe(7_000);
    expect(segments[1]!.endMs).toBe(wall);

    // S0ix / VM pause / SIGSTOP where BOTH wall and mono advance together by 4h: must clamp to capMs (45s)
    await tracker.observeActivity("bot-s0ix", "running", { backendId: "codex-cli", model: "gpt-5.4" });
    const s0ixStart = wall;
    wall += 4 * 3_600_000;
    mono += 4 * 3_600_000;
    await tracker.observeActivity("bot-s0ix", "idle");

    expect(segments[2]).toEqual({
      botId: "bot-s0ix",
      startMs: s0ixStart,
      endMs: s0ixStart + 45_000,
      attribution: { backendId: "codex-cli", model: "gpt-5.4" },
    });
  });

  it("splits attribution cleanly on mid-run model change and flushes all active bots on shutdown", async () => {
    let wall = 1_700_000_000_000;
    let mono = 0;
    const segments: RecordedSegment[] = [];
    const tracker = new ActiveRuntimeTracker({
      recordSegment: (botId, startMs, endMs, attribution) => {
        segments.push({ botId, startMs, endMs, attribution });
      },
      nowWallMs: () => wall,
      nowMonoMs: () => mono,
      checkpointIntervalMs: 30_000,
    });

    await tracker.observeActivity("bot-a", "running", { backendId: "claude", model: "claude-sonnet-4-6" });
    wall += 10_000;
    mono += 10_000;
    await tracker.observeActivity("bot-a", "running", { backendId: "claude", model: "claude-opus-4-6" });
    await tracker.observeActivity("bot-b", "running", { backendId: "cursor", model: null });
    wall += 5_000;
    mono += 5_000;

    await tracker.flushAll();
    expect(tracker.isRunning("bot-a")).toBe(false);
    expect(tracker.isRunning("bot-b")).toBe(false);
    expect(segments).toEqual([
      {
        botId: "bot-a",
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_010_000,
        attribution: { backendId: "claude", model: "claude-sonnet-4-6" },
      },
      {
        botId: "bot-a",
        startMs: 1_700_000_010_000,
        endMs: 1_700_000_015_000,
        attribution: { backendId: "claude", model: "claude-opus-4-6" },
      },
      {
        botId: "bot-b",
        startMs: 1_700_000_010_000,
        endMs: 1_700_000_015_000,
        attribution: { backendId: "cursor", model: null },
      },
    ]);
  });

  it("tracks concurrent parent and local clones as independent additive stopwatches with distinct attributions", async () => {
    let wall = 1_700_000_000_000;
    let mono = 0;
    const segments: RecordedSegment[] = [];
    const tracker = new ActiveRuntimeTracker({
      recordSegment: (botId, startMs, endMs, attribution) => {
        segments.push({ botId, startMs, endMs, attribution });
      },
      resolveAttribution: (botId, workerKey) => (
        workerKey === parentRuntimeWorkerKey(botId)
          ? { backendId: "claude", model: "claude-opus-4-6" }
          : undefined
      ),
      nowWallMs: () => wall,
      nowMonoMs: () => mono,
      checkpointIntervalMs: 0,
    });

    const clone1 = "clone:bot-1:Bot#1111";
    const clone2 = "clone:bot-1:Bot#2222";

    await tracker.observeActivity("bot-1", "running", { backendId: "claude", model: "claude-opus-4-6" });
    await tracker.observeActivity("bot-1", "running", { backendId: "codex-cli", model: "gpt-5.4" }, clone1);
    wall += 10_000;
    mono += 10_000;

    await tracker.observeActivity("bot-1", "running", { backendId: "claude", model: "claude-sonnet-4-6" }, clone2);
    wall += 20_000;
    mono += 20_000;

    // Parent checkpoints mid-run without stopping; clone1 stops; clone2 keeps running
    await tracker.checkpointWorker("bot-1");
    await tracker.observeActivity("bot-1", "idle", undefined, clone1);
    expect(tracker.isRunning("bot-1", parentRuntimeWorkerKey("bot-1"))).toBe(true);
    expect(tracker.isRunning("bot-1", clone1)).toBe(false);
    expect(tracker.isRunning("bot-1", clone2)).toBe(true);
    expect(tracker.isRunning("bot-1")).toBe(true);

    wall += 15_000;
    mono += 15_000;
    await tracker.observeActivity("bot-1", "idle");
    await tracker.observeActivity("bot-1", "idle", undefined, clone2);
    expect(tracker.isRunning("bot-1")).toBe(false);

    const totalMs = segments.reduce((sum, seg) => sum + (seg.endMs - seg.startMs), 0);
    // Parent 45s (30s checkpoint + 15s tail) + clone1 30s + clone2 35s = 110s (vs 45s wall clock union)
    expect(totalMs).toBe(110_000);
    expect(segments).toEqual([
      {
        botId: "bot-1",
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_030_000,
        attribution: { backendId: "claude", model: "claude-opus-4-6" },
      },
      {
        botId: "bot-1",
        startMs: 1_700_000_000_000,
        endMs: 1_700_000_030_000,
        attribution: { backendId: "codex-cli", model: "gpt-5.4" },
      },
      {
        botId: "bot-1",
        startMs: 1_700_000_030_000,
        endMs: 1_700_000_045_000,
        attribution: { backendId: "claude", model: "claude-opus-4-6" },
      },
      {
        botId: "bot-1",
        startMs: 1_700_000_010_000,
        endMs: 1_700_000_045_000,
        attribution: { backendId: "claude", model: "claude-sonnet-4-6" },
      },
    ]);
  });

  it("coalesces 32 concurrent workers (parent + 31 clones) into 1 batched recordSegments call per bot on checkpointAll and flushAll", async () => {
    let wall = 1_700_000_000_000;
    let mono = 0;
    const singleCalls = vi.fn();
    const batches: Array<{ botId: string; segments: readonly ActiveRuntimeSegment[] }> = [];
    const tracker = new ActiveRuntimeTracker({
      recordSegment: singleCalls,
      recordSegments: (botId, segments) => {
        batches.push({ botId, segments: [...segments] });
      },
      nowWallMs: () => wall,
      nowMonoMs: () => mono,
      checkpointIntervalMs: 0,
    });

    await tracker.observeActivity("bot-1", "running", { backendId: "claude", model: "claude-opus-4-6" });
    for (let i = 1; i <= 31; i += 1) {
      const attr = i <= 15
        ? { backendId: "codex-cli", model: "gpt-5.4" }
        : { backendId: "claude", model: "claude-sonnet-4-6" };
      await tracker.observeActivity("bot-1", "running", attr, `clone:bot-1:Clone#${String(i).padStart(4, "0")}`);
    }
    await tracker.observeActivity("bot-2", "running", { backendId: "cursor", model: null });

    wall += 30_000;
    mono += 30_000;
    await tracker.checkpointAll();

    expect(singleCalls).not.toHaveBeenCalled();
    expect(batches).toHaveLength(2);
    const bot1Checkpoint = batches.find((b) => b.botId === "bot-1")!;
    const bot2Checkpoint = batches.find((b) => b.botId === "bot-2")!;
    expect(bot1Checkpoint.segments).toHaveLength(32);
    expect(bot1Checkpoint.segments.reduce((sum, s) => sum + (s.endMs - s.startMs), 0)).toBe(32 * 30_000);
    expect(bot2Checkpoint.segments).toHaveLength(1);

    wall += 10_000;
    mono += 10_000;
    await tracker.flushAll();

    expect(singleCalls).not.toHaveBeenCalled();
    expect(batches).toHaveLength(4);
    const bot1Flush = batches.slice(2).find((b) => b.botId === "bot-1")!;
    expect(bot1Flush.segments).toHaveLength(32);
    expect(bot1Flush.segments.reduce((sum, s) => sum + (s.endMs - s.startMs), 0)).toBe(32 * 10_000);
    expect(tracker.isRunning("bot-1")).toBe(false);
    expect(tracker.isRunning("bot-2")).toBe(false);
  });

  it("clearAgent stops parent and clone workers, flushes credited time, and cancels the checkpoint timer", async () => {
    vi.useFakeTimers();
    try {
      let wall = 1_700_000_000_000;
      let mono = 0;
      const batches: Array<{ botId: string; segments: readonly ActiveRuntimeSegment[] }> = [];
      const tracker = new ActiveRuntimeTracker({
        recordSegment: () => {},
        recordSegments: (botId, segments) => {
          batches.push({ botId, segments: [...segments] });
        },
        nowWallMs: () => wall,
        nowMonoMs: () => mono,
        checkpointIntervalMs: 30_000,
      });

      await tracker.observeActivity("bot-1", "running", { backendId: "claude", model: "claude-opus-4-6" });
      await tracker.observeActivity(
        "bot-1",
        "running",
        { backendId: "codex-cli", model: "gpt-5.4" },
        "clone:bot-1:Bot#0001#1001",
      );
      await tracker.observeActivity("bot-2", "running", { backendId: "claude", model: null });

      wall += 10_000;
      mono += 10_000;
      await tracker.clearAgent("bot-1");
      expect(tracker.isRunning("bot-1")).toBe(false);
      expect(tracker.isRunning("bot-2")).toBe(true);
      expect(batches).toHaveLength(1);
      expect(batches[0]!.botId).toBe("bot-1");
      expect(batches[0]!.segments).toHaveLength(2);

      // Clear remaining bot: checkpoint timer must stop so future intervals record nothing.
      await tracker.clearAgent("bot-2");
      expect(tracker.isRunning("bot-2")).toBe(false);
      const countAfterAllCleared = batches.length;
      wall += 90_000;
      mono += 90_000;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(batches).toHaveLength(countAfterAllCleared);
    } finally {
      vi.useRealTimers();
    }
  });
});
