import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DailyTokenUsageStore } from "./daily-token-usage.js";
import { WorkThreadDailyUsageStore, fingerprintWorkThreadUsageWindow } from "./work-thread-daily-usage.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("WorkThreadDailyUsageStore", () => {
  it("stores Work Threads usage strictly isolated from Bot daily usage", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-wt-usage-iso-"));
    roots.push(root);
    const now = new Date("2026-12-13T10:00:00Z");

    const botStore = new DailyTokenUsageStore(root, () => now, "UTC");
    const wtStore = new WorkThreadDailyUsageStore(root, () => now, "UTC");

    await botStore.record("bot-1", { input: 100, output: 20, cache: 5 }, undefined, {
      backendId: "claude",
      model: "claude-opus-4-6",
    });
    await wtStore.record({ input: 500, output: 120, cache: 40, cacheRead: 30, cacheWrite: 10 }, undefined, {
      backendId: "codex-app",
      model: "gpt-5.4",
    });

    expect(await botStore.snapshots("bot-1")).toEqual([
      {
        botId: "bot-1",
        day: "2026-12-13",
        metrics: { input: 100, output: 20, cache: 5 },
        breakdowns: [
          { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 100, output: 20, cache: 5 } },
        ],
      },
    ]);
    expect(await botStore.snapshots("work_threads")).toEqual([]);
    expect(await wtStore.snapshots()).toEqual([
      {
        day: "2026-12-13",
        metrics: { input: 500, output: 120, cache: 40 },
        breakdowns: [
          {
            backendId: "codex-app",
            model: "gpt-5.4",
            metrics: { input: 500, output: 120, cache: 40, cacheRead: 30, cacheWrite: 10 },
          },
        ],
      },
    ]);
    expect(readdirSync(join(root, ".telemetry")).sort()).toEqual([
      "daily-token-usage.json",
      "work-thread-daily-token-usage.json",
    ]);
  });

  it("deduplicates repeated token usage identities across restarts and tracks activeMs across midnight", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-wt-usage-dedup-"));
    roots.push(root);
    const now = new Date("2026-12-13T00:05:00Z");

    const first = new WorkThreadDailyUsageStore(root, () => now, "UTC");
    const identity = { source: "claude:/tmp/session-1.jsonl", index: 0, occurredAt: "2026-12-13T00:01:00Z" };
    await first.record({ input: 200, output: 50, cache: 10 }, identity, {
      backendId: "claude",
      model: "claude-sonnet-4-6",
    });
    // Duplicate identity MUST be ignored
    await first.record({ input: 200, output: 50, cache: 10 }, identity, {
      backendId: "claude",
      model: "claude-sonnet-4-6",
    });

    const restarted = new WorkThreadDailyUsageStore(root, () => now, "UTC");
    // Duplicate after restart MUST still be ignored
    await restarted.record({ input: 200, output: 50, cache: 10 }, identity, {
      backendId: "claude",
      model: "claude-sonnet-4-6",
    });
    // Active duration spanning midnight splits cleanly across 12-12 and 12-13
    const startMs = Date.parse("2026-12-12T23:59:50.000Z");
    const endMs = Date.parse("2026-12-13T00:00:20.000Z");
    await restarted.recordActiveDuration(startMs, endMs, {
      backendId: "claude",
      model: "claude-sonnet-4-6",
    });

    const window = await restarted.usageWindow();
    expect(window.usageDay).toBe("2026-12-13");
    expect(window.snapshots).toEqual([
      {
        day: "2026-12-12",
        metrics: { input: null, output: null, cache: null, activeMs: 10_000 },
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: null, output: null, cache: null, activeMs: 10_000 },
          },
        ],
      },
      {
        day: "2026-12-13",
        metrics: { input: 200, output: 50, cache: 10, activeMs: 20_000 },
        breakdowns: [
          {
            backendId: "claude",
            model: "claude-sonnet-4-6",
            metrics: { input: 200, output: 50, cache: 10, activeMs: 20_000 },
          },
        ],
      },
    ]);

    const fp1 = fingerprintWorkThreadUsageWindow(window);
    const fp2 = fingerprintWorkThreadUsageWindow(await restarted.usageWindow());
    expect(fp1).toBe(fp2);
  });

  it.skipIf(process.platform === "win32")("writes work-thread ledger file with 0600 permissions", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-wt-usage-mode-"));
    roots.push(root);
    const store = new WorkThreadDailyUsageStore(root, () => new Date("2026-12-13T01:00:00Z"), "UTC");
    await store.record({ input: 1, output: 2, cache: 3 });
    expect(statSync(join(root, ".telemetry", "work-thread-daily-token-usage.json")).mode & 0o777).toBe(0o600);
  });
});
