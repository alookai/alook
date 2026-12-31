import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActiveRuntimeTracker } from "./active-runtime-tracker.js";
import { DailyTokenUsageStore, splitIntervalByLocalDay } from "./daily-token-usage.js";

const roots: string[] = [];
const delta = (input: number, output: number, cache: number) => ({ input, output, cache });

function mkRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function usageFilePath(root: string): string {
  return join(root, ".telemetry", "daily-token-usage.json");
}

function writeUsageFile(root: string, content: unknown): string {
  const dir = join(root, ".telemetry");
  mkdirSync(dir, { recursive: true });
  const filePath = usageFilePath(root);
  writeFileSync(filePath, typeof content === "string" ? content : JSON.stringify(content), "utf8");
  return filePath;
}

function readUsageFile<T = { bots: Record<string, Array<{ day: string }>>; sources?: Record<string, unknown> }>(root: string): T {
  return JSON.parse(readFileSync(usageFilePath(root), "utf8")) as T;
}

function makeBlockDir(root: string): string {
  const dir = join(root, ".telemetry");
  mkdirSync(dir, { recursive: true });
  const filePath = usageFilePath(root);
  mkdirSync(filePath);
  return filePath;
}

function makeTracker(store: DailyTokenUsageStore, getWall: () => number, getMono: () => number) {
  return new ActiveRuntimeTracker({
    recordSegment: (botId, startMs, endMs, attribution) => store.recordActiveDuration(botId, startMs, endMs, attribution),
    recordSegments: (botId, segments) => store.recordActiveDurations(botId, segments),
    checkpointIntervalMs: 0,
    nowWallMs: getWall,
    nowMonoMs: getMono,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DailyTokenUsageStore", () => {
  it("serializes concurrent bot updates into one atomic file", async () => {
    const root = mkRoot("alook-token-usage-");
    const now = new Date("2026-08-29T01:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    await Promise.all([
      store.record("bot-a", delta(10, 3, 2)),
      store.record("bot-b", delta(20, 4, 5)),
      store.record("bot-a", delta(7, 6, 1)),
    ]);
    expect(await store.snapshots("bot-a")).toEqual([{
      botId: "bot-a",
      day: "2026-08-29",
      metrics: delta(17, 9, 3),
    }]);
    expect(readdirSync(join(root, ".telemetry"))).toEqual(["daily-token-usage.json"]);
  });

  it.skipIf(process.platform === "win32")("writes the atomic file with 0600 permissions", async () => {
    const root = mkRoot("alook-token-usage-mode-");
    const store = new DailyTokenUsageStore(root, () => new Date("2026-08-29T01:00:00Z"), "UTC");
    await store.record("bot", delta(1, 2, 3));
    expect(statSync(usageFilePath(root)).mode & 0o777).toBe(0o600);
  });

  it("persists cleanly on win32 without POSIX chmod/dir-sync overhead", async () => {
    const root = mkRoot("alook-token-usage-win32-");
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const store = new DailyTokenUsageStore(root, () => new Date("2026-08-29T01:00:00Z"), "UTC");
      await store.record("bot", delta(4, 5, 6));
      expect(await store.snapshots("bot")).toEqual([{
        botId: "bot",
        day: "2026-08-29",
        metrics: delta(4, 5, 6),
      }]);
    } finally {
      platformSpy.mockRestore();
    }
  });

  it("retains complete snapshots across restart and UTC rollover", async () => {
    const root = mkRoot("alook-token-rollover-");
    let now = new Date("2026-08-29T23:59:59Z");
    const first = new DailyTokenUsageStore(root, () => now, "UTC");
    await first.record("bot", delta(10, 0, 0));

    const restarted = new DailyTokenUsageStore(root, () => now, "UTC");
    await restarted.record("bot", { input: 2, output: null, cache: 0 });
    await restarted.record("bot", { input: 0, output: 5, cache: 0 });
    now = new Date("2026-08-30T00:00:01Z");
    await restarted.record("bot", delta(5, 1, 0));
    expect(await restarted.snapshots("bot")).toEqual([
      { botId: "bot", day: "2026-08-29", metrics: { input: 12, output: null, cache: 0 } },
      { botId: "bot", day: "2026-08-30", metrics: delta(5, 1, 0) },
    ]);
  });

  it("exposes 30 UTC days while retaining two recovery days", async () => {
    const root = mkRoot("alook-token-retention-");
    const history = Array.from({ length: 32 }, (_, index) => ({
      botId: "bot",
      day: new Date(Date.UTC(2026, 6, 27 + index)).toISOString().slice(0, 10),
      metrics: delta(index, index, index),
    }));
    writeUsageFile(root, { version: 1, bots: { bot: history } });
    const store = new DailyTokenUsageStore(root, () => new Date("2026-08-28T12:00:00Z"), "UTC");
    await store.record("bot", delta(32, 32, 32));
    const snapshots = await store.snapshots("bot");
    expect(snapshots).toHaveLength(30);
    expect(snapshots.at(0)?.day).toBe("2026-07-30");
    expect(snapshots.at(-1)).toEqual({ botId: "bot", day: "2026-08-28", metrics: delta(32, 32, 32) });

    const persisted = readUsageFile(root);
    expect(persisted.bots.bot).toHaveLength(32);
    expect(persisted.bots.bot?.at(0)?.day).toBe("2026-07-28");
    expect(persisted.bots.bot?.at(-1)?.day).toBe("2026-08-28");
  });

  it("persists retention pruning even when a quiet bot only reconnects", async () => {
    const root = mkRoot("alook-token-quiet-prune-");
    let now = new Date("2026-08-20T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    await store.record("bot", delta(1, 1, 1));

    now = new Date("2026-09-21T12:00:00Z");
    expect(await store.snapshots("bot")).toEqual([]);
    expect(readUsageFile(root)).toEqual({ version: 1, bots: {} });
  });

  it("does not replace malformed authoritative history", async () => {
    const root = mkRoot("alook-token-malformed-");
    const filePath = writeUsageFile(root, "{not-json");

    const store = new DailyTokenUsageStore(root, () => new Date(), "UTC");
    await expect(store.record("bot", delta(1, 2, 3))).rejects.toThrow();

    expect(readFileSync(filePath, "utf8")).toBe("{not-json");
    expect(readdirSync(join(root, ".telemetry"))).toEqual(["daily-token-usage.json"]);
  });

  it("rolls over at the daemon computer's local midnight", async () => {
    const root = mkRoot("alook-token-local-rollover-");
    let now = new Date("2026-08-29T15:59:59Z");
    const store = new DailyTokenUsageStore(root, () => now, "Asia/Shanghai");
    await store.record("bot", delta(10, 2, 3));
    now = new Date("2026-08-29T16:00:01Z");
    await store.record("bot", delta(5, 1, 4));

    const expected = [
      { botId: "bot", day: "2026-08-29", metrics: delta(10, 2, 3) },
      { botId: "bot", day: "2026-08-30", metrics: delta(5, 1, 4) },
    ];
    expect(await store.snapshots("bot")).toEqual(expected);
    expect(await store.usageWindow("bot")).toEqual({
      usageDay: "2026-08-30",
      usageTimeZone: "Asia/Shanghai",
      snapshots: expected,
    });
  });

  it("reports the local day even when that day has no completed usage", async () => {
    const root = mkRoot("alook-token-empty-local-day-");
    let now = new Date("2026-08-29T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "Asia/Shanghai");
    await store.record("bot", delta(7, 3, 2));
    now = new Date("2026-08-29T16:00:01Z");

    expect(await store.usageWindow("bot")).toEqual({
      usageDay: "2026-08-30",
      usageTimeZone: "Asia/Shanghai",
      snapshots: [{ botId: "bot", day: "2026-08-29", metrics: delta(7, 3, 2) }],
    });
  });

  it("follows a live computer-timezone change without deleting the prior day's totals", async () => {
    const root = mkRoot("alook-token-timezone-change-");
    const history = Array.from({ length: 29 }, (_, index) => ({
      botId: "bot",
      day: new Date(Date.UTC(2026, 7, 1 + index)).toISOString().slice(0, 10),
      metrics: delta(index + 1, 2, 3),
    }));
    writeUsageFile(root, { version: 1, bots: { bot: history } });
    let now = new Date("2026-08-29T16:00:01Z");
    let timeZone = "Asia/Shanghai";
    const store = new DailyTokenUsageStore(root, () => now, () => timeZone);
    await store.record("bot", delta(30, 2, 3));

    now = new Date("2026-08-29T16:00:01Z");
    timeZone = "America/Los_Angeles";
    await store.record("bot", delta(5, 1, 4));

    const window = await store.usageWindow("bot");
    expect(window.usageDay).toBe("2026-08-29");
    expect(window.usageTimeZone).toBe("America/Los_Angeles");
    expect(window.snapshots).toHaveLength(29);
    expect(window.snapshots.at(0)?.day).toBe("2026-08-01");
    expect(window.snapshots.at(-1)?.day).toBe("2026-08-29");
    expect(window.snapshots.at(-1)?.metrics).toEqual(delta(34, 3, 7));
    expect(readUsageFile(root).bots.bot?.map((snapshot) => snapshot.day)).toContain("2026-08-30");
  });

  it("retains two recovery days across an exact UTC+14 to UTC-12 switch", async () => {
    const root = mkRoot("alook-token-extreme-timezone-change-");
    const history = Array.from({ length: 31 }, (_, index) => ({
      botId: "bot",
      day: new Date(Date.UTC(2026, 6, 30 + index)).toISOString().slice(0, 10),
      metrics: delta(index, 2, 3),
    }));
    writeUsageFile(root, { version: 1, bots: { bot: history } });
    let now = new Date("2026-08-29T10:30:00Z");
    let timeZone = "Pacific/Kiritimati";
    const store = new DailyTokenUsageStore(root, () => now, () => timeZone);
    await store.record("bot", delta(31, 2, 3));

    now = new Date("2026-08-29T10:30:00Z");
    timeZone = "Etc/GMT+12";

    const window = await store.usageWindow("bot");
    expect(window.usageDay).toBe("2026-08-28");
    expect(window.usageTimeZone).toBe("Etc/GMT+12");
    expect(window.snapshots).toHaveLength(30);
    expect(window.snapshots.at(0)?.day).toBe("2026-07-30");
    expect(window.snapshots.at(-1)?.day).toBe("2026-08-28");
    const persisted = readUsageFile(root);
    expect(persisted.bots.bot).toHaveLength(32);
    expect(persisted.bots.bot?.at(0)?.day).toBe("2026-07-30");
    expect(persisted.bots.bot?.at(-1)?.day).toBe("2026-08-30");
  });
});

describe("native generation recovery", () => {
  const sample = (index: number, occurredAt = "2026-10-03T23:59:59Z", source = "provider:session") => ({ source, index, occurredAt });
  function setupRecovery() {
    const root = mkRoot("alook-native-recovery-");
    const now = () => new Date("2026-10-04T10:00:00Z");
    return { root, store: new DailyTokenUsageStore(root, now, "UTC"), restart: () => new DailyTokenUsageStore(root, now, "UTC") };
  }
  it("recovers native writes before accounting and suppresses replay after accounting across midnight", async () => {
    const h = setupRecovery();
    await h.store.record("bot", delta(90, 24, 23), sample(0));
    const recovered = h.restart();
    await recovered.record("bot", delta(90, 24, 23), sample(0));
    await recovered.record("bot", delta(90, 24, 23), sample(1, "2026-10-04T00:00:00Z"));
    expect(await recovered.snapshots("bot")).toMatchObject([
      { day: "2026-10-03", metrics: delta(90, 24, 23) },
      { day: "2026-10-04", metrics: delta(90, 24, 23) },
    ]);
    await recovered.record("other", delta(90, 24, 23), sample(0));
    expect((await recovered.snapshots("other"))[0].metrics.input).toBe(90);
  });
  it("recovers a failed lower generation after a higher generation commits", async () => {
    const h = setupRecovery();
    await h.store.record("bot", delta(1, 2, 3), sample(0));
    const filePath = usageFilePath(h.root);
    rmSync(filePath);
    mkdirSync(filePath);
    await expect(h.store.record("bot", delta(10, 20, 30), sample(1))).rejects.toThrow();
    rmSync(filePath, { recursive: true });
    await h.store.record("bot", delta(100, 200, 300), sample(2));
    expect((await h.store.snapshots("bot"))[0].metrics).toEqual(delta(111, 222, 333));
    const recovered = h.restart();
    await recovered.record("bot", delta(10, 20, 30), sample(1));
    await recovered.record("bot", delta(100, 200, 300), sample(2));
    expect((await recovered.snapshots("bot"))[0].metrics).toEqual(delta(111, 222, 333));
    const usage = readUsageFile<{ sources: { bot: Record<string, { ranges: number[][] }> } }>(h.root);
    expect(usage.sources.bot["provider:session"].ranges).toEqual([[0, 2]]);
  });
  it("does not assign old or undated native records to today", async () => {
    const h = setupRecovery();
    await h.store.record("bot", delta(1, 2, 3), sample(0, "2026-01-01T00:00:00Z"));
    expect(await h.store.snapshots("bot")).toEqual([]);
    await expect(h.store.record("bot", delta(1, 2, 3), sample(1, "unknown"))).rejects.toThrow("identity");
    await expect(h.store.record("bot", delta(1, 2, 3), sample(-1))).rejects.toThrow("identity");
  });
  it("keeps sources isolated and missing metrics unknown on replay", async () => {
    const h = setupRecovery();
    await h.store.record("bot", delta(1, 2, 3), sample(0));
    await h.store.record("bot", { input: 90, output: 24, cache: null }, sample(0, undefined, "provider:other"));
    await h.restart().record("bot", delta(90, 24, 23), sample(0, undefined, "provider:other"));
    expect((await h.restart().snapshots("bot"))[0].metrics).toEqual({ input: 91, output: 26, cache: null });
  });
});

it("retries a failed native sample on the next telemetry read without restart or new generation", async () => {
  const root = mkRoot("alook-native-retry-");
  const now = () => new Date("2026-10-04T10:00:00Z");
  const store = new DailyTokenUsageStore(root, now, "UTC");
  await store.snapshots("bot");
  const filePath = makeBlockDir(root);
  await expect(store.record("bot", delta(90, 24, 23), { source: "native:session", index: 0, occurredAt: "2026-10-04T09:00:00Z" })).rejects.toThrow();
  rmSync(filePath, { recursive: true });
  expect((await store.snapshots("bot"))[0].metrics).toEqual(delta(90, 24, 23));
  expect((await new DailyTokenUsageStore(root, now, "UTC").snapshots("bot"))[0].metrics.input).toBe(90);
});

it.each([
  { version: 2, bots: {} },
  { version: 1, bots: [] },
  { version: 1, bots: { bot: [{}] } },
  { version: 1, bots: {}, sources: [] },
  { version: 1, bots: {}, sources: { bot: [] } },
  { version: 1, bots: {}, sources: { bot: { source: { ranges: [[2, 1]], day: "2026-10-04" } } } },
])("rejects corrupt accounting rather than silently losing deduplication metadata: %j", async (contents) => {
  const root = mkRoot("alook-usage-corrupt-");
  writeUsageFile(root, contents);
  await expect(new DailyTokenUsageStore(root).snapshots("bot")).rejects.toThrow();
});

it("expires old source ranges together with retained daily counts", async () => {
  const root = mkRoot("alook-source-retention-");
  let now = new Date("2026-10-04T10:00:00Z");
  const store = new DailyTokenUsageStore(root, () => now, "UTC");
  await store.record("bot", delta(90, 24, 23), { source: "native:session", index: 0, occurredAt: now.toISOString() });
  now = new Date("2026-11-20T10:00:00Z");
  expect(await store.snapshots("bot")).toEqual([]);
  expect(readUsageFile(root).sources).toEqual({});
});

describe("DailyTokenUsageStore backend and model breakdowns", () => {
  it("accumulates separate (backendId, model) buckets on the same day and preserves legacy snapshots", async () => {
    const root = mkRoot("alook-usage-breakdowns-");
    const now = new Date("2026-11-30T08:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");

    await store.record("bot-1", delta(100, 20, 30), undefined, { backendId: "claude", model: "claude-opus-4-6" });
    await store.record("bot-1", delta(50, 10, 5), undefined, { backendId: "claude", model: "claude-opus-4-6" });
    await store.record("bot-1", delta(40, 15, 0), undefined, { backendId: "codex", model: "gpt-5.3-codex" });
    await store.record("bot-1", { input: 10, output: 5, cache: null }, undefined, { backendId: "codex", model: "invalid whitespace" });

    const restarted = new DailyTokenUsageStore(root, () => now, "UTC");
    expect(await restarted.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: { input: 200, output: 50, cache: null },
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: delta(150, 30, 35) },
        { backendId: "codex", model: null, metrics: { input: 10, output: 5, cache: null } },
        { backendId: "codex", model: "gpt-5.3-codex", metrics: delta(40, 15, 0) },
      ],
    }]);
  });

  it("splits multi-model byModel deltas (Claude result.modelUsage) into separate buckets", async () => {
    const root = mkRoot("alook-usage-bymodel-");
    const now = new Date("2026-11-30T09:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");

    await store.record("bot-1", delta(14, 5, 24), undefined, {
      backendId: "claude",
      model: "claude-opus-4-6",
      byModel: [
        { model: "claude-opus-4-6", usage: delta(10, 4, 20) },
        { model: "claude-haiku-4-5", usage: delta(4, 1, 4) },
      ],
    });

    expect(await store.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: delta(14, 5, 24),
      breakdowns: [
        { backendId: "claude", model: "claude-haiku-4-5", metrics: delta(4, 1, 4) },
        { backendId: "claude", model: "claude-opus-4-6", metrics: delta(10, 4, 20) },
      ],
    }]);
  });

  it("preserves attribution when native identity samples retry after persistence failure", async () => {
    const root = mkRoot("alook-usage-attr-retry-");
    const now = new Date("2026-11-30T10:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    await store.snapshots("bot-1");
    const filePath = makeBlockDir(root);

    await expect(store.record(
      "bot-1",
      delta(30, 12, 6),
      { source: "native:session", index: 0, occurredAt: "2026-11-30T09:30:00Z" },
      { backendId: "codex-cli", model: "gpt-5.3-codex" },
    )).rejects.toThrow();

    rmSync(filePath, { recursive: true });
    expect(await store.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: delta(30, 12, 6),
      breakdowns: [{ backendId: "codex-cli", model: "gpt-5.3-codex", metrics: delta(30, 12, 6) }],
    }]);
  });

  it("accumulates cacheRead and cacheWrite on breakdown entries and drops split safely when merged with unsplit cache", async () => {
    const root = mkRoot("alook-usage-cache-split-");
    const now = new Date("2026-11-30T11:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    const attr = { backendId: "claude", model: "claude-sonnet-4-6" };

    await store.record("bot-1", { input: 100, output: 40, cache: 500, cacheRead: 400, cacheWrite: 100 }, undefined, attr);
    await store.record("bot-1", { input: 50, output: 20, cache: 250, cacheRead: 200, cacheWrite: 50 }, undefined, attr);
    expect(await store.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: delta(150, 60, 750),
      breakdowns: [{ ...attr, metrics: { ...delta(150, 60, 750), cacheRead: 600, cacheWrite: 150 } }],
    }]);

    // Merging a sample with unsplit positive cache drops cacheRead/cacheWrite rather than fabricating values.
    await store.record("bot-1", delta(10, 5, 30), undefined, attr);
    expect(await store.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: delta(160, 65, 780),
      breakdowns: [{ ...attr, metrics: delta(160, 65, 780) }],
    }]);
  });
});

describe("DailyTokenUsageStore active runtime tracking", () => {
  it("records activeMs before tokens without null-poisoning later token samples", async () => {
    const root = mkRoot("alook-usage-active-first-");
    const now = new Date("2026-11-30T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    const attr = { backendId: "codex-cli", model: "gpt-5.4" };

    await store.recordActiveDuration("bot-1", Date.parse("2026-11-30T11:58:00Z"), Date.parse("2026-11-30T12:00:00Z"), attr);
    expect(await store.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: { input: null, output: null, cache: null, activeMs: 120_000 },
      breakdowns: [{ ...attr, metrics: { input: null, output: null, cache: null, activeMs: 120_000 } }],
    }]);

    await store.record("bot-1", { input: 500, output: 120, cache: 300, cacheRead: 250, cacheWrite: 50 }, undefined, attr);
    await store.recordActiveDuration("bot-1", Date.parse("2026-11-30T12:05:00Z"), Date.parse("2026-11-30T12:06:00Z"), attr);

    const restarted = new DailyTokenUsageStore(root, () => now, "UTC");
    expect(await restarted.snapshots("bot-1")).toEqual([{
      botId: "bot-1",
      day: "2026-11-30",
      metrics: { ...delta(500, 120, 300), activeMs: 180_000 },
      breakdowns: [{ ...attr, metrics: { ...delta(500, 120, 300), cacheRead: 250, cacheWrite: 50, activeMs: 180_000 } }],
    }]);
  });

  it("splits active intervals across local midnight in non-UTC timezones and accumulates >25h without clamping", async () => {
    const root = mkRoot("alook-usage-active-midnight-");
    const now = new Date("2026-08-30T01:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "Asia/Shanghai");

    // 2026-08-29 23:55:00 -> 2026-08-30 00:10:00 in Asia/Shanghai (UTC+8)
    const startMs = Date.parse("2026-08-29T15:55:00.000Z");
    const endMs = Date.parse("2026-08-29T16:10:00.000Z");
    expect(splitIntervalByLocalDay(startMs, endMs, "Asia/Shanghai")).toEqual([
      { day: "2026-08-29", durationMs: 5 * 60_000 },
      { day: "2026-08-30", durationMs: 10 * 60_000 },
    ]);

    const attr = { backendId: "cursor", model: null };
    await store.recordActiveDuration("bot-1", startMs, endMs, attr);
    expect(await store.snapshots("bot-1")).toEqual([
      {
        botId: "bot-1",
        day: "2026-08-29",
        metrics: { input: null, output: null, cache: null, activeMs: 300_000 },
        breakdowns: [{ ...attr, metrics: { input: null, output: null, cache: null, activeMs: 300_000 } }],
      },
      {
        botId: "bot-1",
        day: "2026-08-30",
        metrics: { input: null, output: null, cache: null, activeMs: 600_000 },
        breakdowns: [{ ...attr, metrics: { input: null, output: null, cache: null, activeMs: 600_000 } }],
      },
    ]);

    // Accumulates >25h cumulative activeMs on a single local day (parallel bot + clones) without 25h cap
    const fifteenHoursMs = 15 * 60 * 60 * 1000;
    const dayStartMs = Date.parse("2026-08-29T16:00:00.000Z"); // 2026-08-30 00:00:00 Asia/Shanghai
    await store.recordActiveDuration("bot-1", dayStartMs, dayStartMs + fifteenHoursMs, attr);
    await store.recordActiveDuration("bot-1", dayStartMs, dayStartMs + fifteenHoursMs, attr);

    const reloaded = new DailyTokenUsageStore(root, () => now, "Asia/Shanghai");
    const todaySnap = (await reloaded.snapshots("bot-1")).find((s) => s.day === "2026-08-30");
    expect(todaySnap?.metrics.activeMs).toBe(600_000 + 2 * fifteenHoursMs);
    expect(todaySnap?.breakdowns?.[0]?.metrics.activeMs).toBe(600_000 + 2 * fifteenHoursMs);
    expect(await reloaded.trackedBotIds()).toEqual(["bot-1"]);
  });

  it("persists 32 concurrent workers (parent + 31 clones) with 1 atomic disk write per checkpointAll and flushAll", async () => {
    const root = mkRoot("alook-usage-batched-32-");
    const now = new Date("2026-11-30T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    const persistSpy = vi.spyOn(store as unknown as { persist: () => Promise<void> }, "persist");

    let wall = Date.parse("2026-11-30T11:00:00Z");
    let mono = 0;
    const tracker = makeTracker(store, () => wall, () => mono);

    await tracker.observeActivity("bot-1", "running", { backendId: "claude", model: "claude-opus-4-6" });
    for (let i = 1; i <= 31; i += 1) {
      const attr = i <= 15
        ? { backendId: "codex-cli", model: "gpt-5.4" }
        : { backendId: "claude", model: "claude-sonnet-4-6" };
      await tracker.observeActivity("bot-1", "running", attr, `clone:bot-1:Clone#${String(i).padStart(4, "0")}`);
    }

    wall += 30_000;
    mono += 30_000;
    await tracker.checkpointAll();
    expect(persistSpy).toHaveBeenCalledTimes(1);

    wall += 15_000;
    mono += 15_000;
    await tracker.flushAll();
    expect(persistSpy).toHaveBeenCalledTimes(2);

    const reloaded = new DailyTokenUsageStore(root, () => now, "UTC");
    const snap = (await reloaded.snapshots("bot-1"))[0];
    expect(snap?.metrics.activeMs).toBe(32 * 45_000);
    expect(snap?.breakdowns).toEqual([
      { backendId: "claude", model: "claude-opus-4-6", metrics: { input: null, output: null, cache: null, activeMs: 45_000 } },
      { backendId: "claude", model: "claude-sonnet-4-6", metrics: { input: null, output: null, cache: null, activeMs: 16 * 45_000 } },
      { backendId: "codex-cli", model: "gpt-5.4", metrics: { input: null, output: null, cache: null, activeMs: 15 * 45_000 } },
    ]);
  });

  it("coalesces concurrent multi-bot checkpoints and usage bursts into one persist while isolating invalid deltas", async () => {
    const root = mkRoot("alook-daily-usage-coalesce-");
    let wall = Date.parse("2026-08-29T12:00:00Z");
    let mono = 1_000;
    const store = new DailyTokenUsageStore(root, () => new Date(wall), "UTC");
    const persistSpy = vi.spyOn(store as unknown as { persist: () => Promise<void> }, "persist");
    const tracker = makeTracker(store, () => wall, () => mono);

    for (let i = 0; i < 10; i += 1) {
      await tracker.observeActivity(`bot-${i}`, "running", { backendId: "codex-cli", model: "gpt-5.4" });
    }
    wall += 30_000;
    mono += 30_000;
    await tracker.checkpointAll();
    expect(persistSpy).toHaveBeenCalledTimes(1);

    persistSpy.mockClear();
    const outcomes = await Promise.allSettled([
      store.record("bot-0", delta(10, 5, 2), { source: "s1", index: 0, occurredAt: new Date(wall).toISOString() }),
      store.record("bot-1", delta(-1, 0, 0)),
      store.record("bot-2", delta(20, 10, 4), { source: "s2", index: 0, occurredAt: new Date(wall).toISOString() }),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect((await store.snapshots("bot-0"))[0]?.metrics).toEqual({ ...delta(10, 5, 2), activeMs: 30_000 });
    expect((await store.snapshots("bot-2"))[0]?.metrics).toEqual({ ...delta(20, 10, 4), activeMs: 30_000 });

    await store.record("bot-overflow", delta(10, 5, 0), undefined, {
      backendId: "codex-cli",
      byModel: [{ model: "gpt-5.4", usage: delta(Number.MAX_SAFE_INTEGER - 1, 0, 0) }],
    });
    persistSpy.mockClear();
    const mixed = await Promise.allSettled([
      store.record("bot-0", delta(7, 3, 1)),
      store.record("bot-overflow", delta(5, 2, 0), undefined, {
        backendId: "codex-cli",
        byModel: [{ model: "gpt-5.4", usage: delta(5, 0, 0) }],
      }),
      store.record("bot-2", delta(8, 4, 2)),
    ]);
    expect(mixed.map((o) => o.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect((await store.snapshots("bot-overflow"))[0]?.metrics).toEqual(delta(10, 5, 0));
    expect((await store.snapshots("bot-0"))[0]?.metrics).toEqual({ ...delta(17, 8, 3), activeMs: 30_000 });
    expect((await store.snapshots("bot-2"))[0]?.metrics).toEqual({ ...delta(28, 14, 6), activeMs: 30_000 });
  });

  it("never poisons pending replay or hangs callers when load fails with a bad-delta identity sample", async () => {
    const root = mkRoot("alook-daily-usage-load-poison-");
    const filePath = writeUsageFile(root, "{corrupt");

    const now = new Date("2026-08-29T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    const first = await Promise.allSettled([
      store.record("bot-bad", delta(-5, 0, 0), { source: "s-bad", index: 0, occurredAt: now.toISOString() }),
      store.record("bot-ok", delta(10, 4, 2), { source: "s-ok", index: 0, occurredAt: now.toISOString() }),
    ]);
    expect(first.map((o) => o.status)).toEqual(["rejected", "rejected"]);

    rmSync(filePath);
    await store.record("bot-next", delta(3, 2, 1));
    expect((await store.snapshots("bot-ok"))[0]?.metrics).toEqual(delta(10, 4, 2));
    expect((await store.snapshots("bot-next"))[0]?.metrics).toEqual(delta(3, 2, 1));
    expect(await store.snapshots("bot-bad")).toEqual([]);
  });

  it("replays accepted identity samples from a coalesced batch after persist failure", async () => {
    const root = mkRoot("alook-daily-usage-persist-fail-");
    const now = new Date("2026-08-29T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");
    await store.snapshots("bot-a");
    const filePath = makeBlockDir(root);

    const outcomes = await Promise.allSettled([
      store.record("bot-a", delta(11, 5, 2), { source: "native:a", index: 0, occurredAt: now.toISOString() }),
      store.record("bot-b", delta(22, 7, 3), { source: "native:b", index: 0, occurredAt: now.toISOString() }),
    ]);
    expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true);

    rmSync(filePath, { recursive: true });
    expect((await store.snapshots("bot-a"))[0]?.metrics).toEqual(delta(11, 5, 2));
    expect((await store.snapshots("bot-b"))[0]?.metrics).toEqual(delta(22, 7, 3));
  });

  it("preserves strict FIFO ordering across interleaved record -> snapshots -> record calls", async () => {
    const root = mkRoot("alook-daily-usage-fifo-");
    const now = new Date("2026-08-29T12:00:00Z");
    const store = new DailyTokenUsageStore(root, () => now, "UTC");

    const [, midSnapshots] = await Promise.all([
      store.record("bot-fifo", delta(10, 1, 0)),
      store.snapshots("bot-fifo"),
      store.record("bot-fifo", delta(20, 2, 0)),
    ]);

    expect(midSnapshots).toEqual([{ botId: "bot-fifo", day: "2026-08-29", metrics: delta(10, 1, 0) }]);
    expect((await store.snapshots("bot-fifo"))[0]?.metrics).toEqual(delta(30, 3, 0));
  });

  it("seeds only matching bots and source cursors from legacyDir, insulates on disk immediately, and handles empty or corrupt legacy files", async () => {
    const base = mkRoot("alook-daily-usage-legacy-");
    const machineA = join(base, "daemons", "machine-a");
    const machineB = join(base, "daemons", "machine-b");
    const machineCorrupt = join(base, "daemons", "machine-corrupt");
    const now = new Date("2026-12-19T12:00:00Z");

    const legacy = new DailyTokenUsageStore(base, () => now, "UTC");
    await legacy.record("bot-a", delta(100, 20, 5), { source: "src-a", index: 0, occurredAt: now.toISOString() });
    await legacy.record("bot-b", delta(400, 80, 10), { source: "src-b", index: 0, occurredAt: now.toISOString() });
    const legacyFile = usageFilePath(base);
    const legacyBefore = readFileSync(legacyFile, "utf8");

    const storeA = new DailyTokenUsageStore(machineA, () => now, "UTC", undefined, {
      legacyDir: base,
      includeLegacyBot: (botId) => botId === "bot-a",
    });
    expect(await storeA.trackedBotIds()).toEqual(["bot-a"]);
    expect((await storeA.snapshots("bot-a"))[0]?.metrics).toEqual(delta(100, 20, 5));
    expect(await storeA.snapshots("bot-b")).toEqual([]);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyBefore);

    expect(existsSync(usageFilePath(machineA))).toBe(true);
    await storeA.record("bot-a", delta(100, 20, 5), { source: "src-a", index: 0, occurredAt: now.toISOString() });
    expect((await storeA.snapshots("bot-a"))[0]?.metrics).toEqual(delta(100, 20, 5));

    const storeB = new DailyTokenUsageStore(machineB, () => now, "UTC", undefined, {
      legacyDir: base,
      includeLegacyBot: () => false,
    });
    expect(await storeB.trackedBotIds()).toEqual([]);
    expect(existsSync(join(machineB, ".telemetry"))).toBe(false);

    writeFileSync(legacyFile, "{corrupt-legacy", "utf8");

    const restartedA = new DailyTokenUsageStore(machineA, () => now, "UTC", undefined, {
      legacyDir: base,
      includeLegacyBot: (botId) => botId === "bot-a",
    });
    expect((await restartedA.snapshots("bot-a"))[0]?.metrics).toEqual(delta(100, 20, 5));

    const storeCorrupt = new DailyTokenUsageStore(machineCorrupt, () => now, "UTC", undefined, {
      legacyDir: base,
      includeLegacyBot: () => true,
    });
    expect(await storeCorrupt.trackedBotIds()).toEqual([]);
    await storeCorrupt.record("bot-c", delta(7, 3, 1));
    expect((await storeCorrupt.snapshots("bot-c"))[0]?.metrics).toEqual(delta(7, 3, 1));
  });
});
