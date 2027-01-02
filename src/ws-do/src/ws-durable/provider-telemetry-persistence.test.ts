import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { DailyUsageSnapshot, ProviderQuotaSnapshot } from "@alook/shared";
import {
  prepareActivityProfileUpsert,
  prepareQuotaReplace,
  prepareTurnEndReasonsUpsert,
  prepareUsagePrune,
  prepareMachineTimeZoneUpdate,
  prepareUsageUpsert,
} from "./provider-telemetry-persistence.js";

function d1Adapter(sqlite: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      return {
        bind(...values: unknown[]) {
          return {
            run: () => statement.run(...values as never[]),
          };
        },
      };
    },
  } as unknown as D1Database;
}

function run(statement: D1PreparedStatement): { changes: number } {
  return (statement as unknown as { run(): { changes: number } }).run();
}

function usage(
  botId: string,
  input: DailyUsageSnapshot["metrics"]["input"],
  output: DailyUsageSnapshot["metrics"]["output"],
  cache: DailyUsageSnapshot["metrics"]["cache"],
): DailyUsageSnapshot {
  return { botId, day: "2026-08-28", metrics: { input, output, cache } };
}

type ObservationWithoutEpoch =
  | Omit<Extract<ProviderQuotaSnapshot["observation"], { status: "available" }>, "sourceEpoch">
  | Omit<Extract<ProviderQuotaSnapshot["observation"], { status: "error" }>, "sourceEpoch">;

function quota(
  sourceEpoch: string,
  observation: ObservationWithoutEpoch,
): ProviderQuotaSnapshot {
  return {
    agentBackendId: "codex-cli",
    observation: { ...observation, sourceEpoch },
  };
}

describe("provider telemetry persistence SQL", () => {
  let sqlite: DatabaseSync;
  let db: D1Database;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    db = d1Adapter(sqlite);
    sqlite.exec(`
      CREATE TABLE community_bot_binding (
        user_id TEXT PRIMARY KEY NOT NULL,
        machine_id TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE community_user_profile (
        user_id TEXT PRIMARY KEY NOT NULL,
        about_me TEXT NOT NULL DEFAULT '',
        banner_color TEXT,
        status_emoji TEXT,
        status_text TEXT DEFAULT ''
      );
      CREATE TABLE community_bot_daily_token_usage (
        bot_id TEXT NOT NULL,
        day TEXT NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cache_tokens INTEGER,
        active_ms INTEGER,
        breakdowns TEXT CHECK (
          breakdowns IS NULL
          OR (json_valid(breakdowns) AND json_type(breakdowns) = 'array' AND json_array_length(breakdowns) BETWEEN 1 AND 32)
        ),
        end_reasons TEXT CHECK (
          end_reasons IS NULL
          OR (json_valid(end_reasons) AND json_type(end_reasons) = 'object')
        ),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bot_id, day)
      );
      CREATE TABLE community_machine (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'online',
        time_zone TEXT
      );
      CREATE TABLE community_machine_backend_quota (
        machine_id TEXT NOT NULL,
        agent_backend_id TEXT NOT NULL,
        source_epoch TEXT NOT NULL,
        status TEXT NOT NULL,
        plan_name TEXT,
        fresh_for_seconds INTEGER,
        limits TEXT,
        daily_history TEXT CHECK (
          daily_history IS NULL
          OR (json_valid(daily_history) AND json_type(daily_history) = 'array' AND json_array_length(daily_history) BETWEEN 1 AND 30)
        ),
        error_code TEXT,
        retryable INTEGER,
        observed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (machine_id, agent_backend_id)
      );
    `);
    sqlite.prepare("INSERT INTO community_bot_binding (user_id, machine_id) VALUES (?, ?)").run("bot_1", "machine_1");
    sqlite.prepare("INSERT INTO community_machine (id, user_id) VALUES (?, ?)").run("machine_1", "owner_1");
  });

  afterEach(() => sqlite.close());

  it("updates only the bound bot activity and preserves other profile fields", () => {
    const profile = sqlite.prepare("SELECT * FROM community_user_profile WHERE user_id = ?");
    run(prepareActivityProfileUpsert(db, "foreign_machine", "bot_1", "💬", "wrong"));
    expect(profile.get("bot_1")).toBeUndefined();

    run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", "💬", "Working"));
    expect(profile.get("bot_1")).toMatchObject({
      about_me: "", banner_color: null, status_emoji: "💬", status_text: "Working",
    });
    expect(run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", "💬", "Working")).changes).toBe(0);
    sqlite.prepare("UPDATE community_user_profile SET about_me = ?, banner_color = ? WHERE user_id = ?")
      .run("Profile description", "#71846c", "bot_1");
    expect(run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", null, null)).changes).toBe(1);
    expect(run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", null, null)).changes).toBe(0);
    run(prepareActivityProfileUpsert(db, "foreign_machine", "bot_1", "💬", "wrong"));
    expect(profile.get("bot_1")).toMatchObject({
      about_me: "Profile description", banner_color: "#71846c", status_emoji: null, status_text: "",
    });
  });

  it("replaces the whole daily row with the daemon's latest snapshot", () => {
    const first: DailyUsageSnapshot = {
      ...usage("bot_1", 10, null, 5),
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 10, output: null, cache: 5 } },
      ],
    };
    const replacement: DailyUsageSnapshot = {
      ...usage("bot_1", 7, 4, null),
      breakdowns: [
        { backendId: "claude", model: "claude-opus-4-6", metrics: { input: 5, output: 2, cache: null } },
        { backendId: "codex", model: "gpt-5.3-codex", metrics: { input: 2, output: 2, cache: 0 } },
      ],
    };

    run(prepareUsageUpsert(db, "machine_1", first, "2026-08-28T10:00:00.000Z"));
    const duplicateFirst = run(prepareUsageUpsert(db, "machine_1", first, "2026-08-28T10:05:00.000Z"));
    expect(duplicateFirst.changes).toBe(0);
    const changed = run(prepareUsageUpsert(db, "machine_1", replacement, "2026-08-28T11:00:00.000Z"));
    expect(changed.changes).toBe(1);

    expect(sqlite.prepare(`
      SELECT input_tokens, output_tokens, cache_tokens, active_ms, breakdowns
      FROM community_bot_daily_token_usage
      WHERE bot_id = 'bot_1' AND day = '2026-08-28'
    `).get()).toEqual({
      input_tokens: 7,
      output_tokens: 4,
      cache_tokens: null,
      active_ms: null,
      breakdowns: JSON.stringify(replacement.breakdowns),
    });

    // Persists active_ms and preserves existing active_ms when an older daemon omits it.
    run(prepareUsageUpsert(db, "machine_1", {
      botId: "bot_1",
      day: "2026-08-28",
      metrics: { input: 7, output: 4, cache: null, activeMs: 95_000 },
    }, "2026-08-28T11:30:00.000Z"));
    expect(sqlite.prepare(`
      SELECT active_ms FROM community_bot_daily_token_usage
      WHERE bot_id = 'bot_1' AND day = '2026-08-28'
    `).get()).toEqual({ active_ms: 95_000 });

    run(prepareUsageUpsert(db, "machine_1", usage("bot_1", 8, 5, null), "2026-08-28T11:45:00.000Z"));
    expect(sqlite.prepare(`
      SELECT input_tokens, active_ms FROM community_bot_daily_token_usage
      WHERE bot_id = 'bot_1' AND day = '2026-08-28'
    `).get()).toEqual({ input_tokens: 8, active_ms: 95_000 });

    run(prepareUsageUpsert(db, "machine_1", usage("bot_1", 7, 4, null), "2026-08-28T12:00:00.000Z"));
    expect(sqlite.prepare(`
      SELECT breakdowns
      FROM community_bot_daily_token_usage
      WHERE bot_id = 'bot_1' AND day = '2026-08-28'
    `).get()).toEqual({ breakdowns: null });
  });

  it("preserves active_ms monotonically with MAX across stale resyncs, reinstalls, and null updates", () => {
    const readActive = () => sqlite.prepare(`
      SELECT input_tokens, active_ms
      FROM community_bot_daily_token_usage
      WHERE bot_id = 'bot_1' AND day = '2026-08-28'
    `).get();

    // Initial row with null active_ms
    expect(run(prepareUsageUpsert(db, "machine_1", usage("bot_1", 10, 5, 0), "2026-08-28T10:00:00.000Z")).changes).toBe(1);
    expect(readActive()).toEqual({ input_tokens: 10, active_ms: null });

    // Null -> non-null (0 then 95_000)
    expect(run(prepareUsageUpsert(db, "machine_1", {
      botId: "bot_1",
      day: "2026-08-28",
      metrics: { input: 10, output: 5, cache: 0, activeMs: 0 },
    }, "2026-08-28T10:01:00.000Z")).changes).toBe(1);
    expect(readActive()).toEqual({ input_tokens: 10, active_ms: 0 });

    expect(run(prepareUsageUpsert(db, "machine_1", {
      botId: "bot_1",
      day: "2026-08-28",
      metrics: { input: 10, output: 5, cache: 0, activeMs: 95_000 },
    }, "2026-08-28T10:05:00.000Z")).changes).toBe(1);
    expect(readActive()).toEqual({ input_tokens: 10, active_ms: 95_000 });

    // Stale lower active_ms with unchanged tokens -> no regression AND 0 row writes
    expect(run(prepareUsageUpsert(db, "machine_1", {
      botId: "bot_1",
      day: "2026-08-28",
      metrics: { input: 10, output: 5, cache: 0, activeMs: 40_000 },
    }, "2026-08-28T10:06:00.000Z")).changes).toBe(0);
    expect(readActive()).toEqual({ input_tokens: 10, active_ms: 95_000 });

    // Stale lower active_ms with newer token counts -> updates tokens, still preserves higher active_ms
    expect(run(prepareUsageUpsert(db, "machine_1", {
      botId: "bot_1",
      day: "2026-08-28",
      metrics: { input: 20, output: 5, cache: 0, activeMs: 12_000 },
    }, "2026-08-28T10:07:00.000Z")).changes).toBe(1);
    expect(readActive()).toEqual({ input_tokens: 20, active_ms: 95_000 });

    // Non-null -> null preserves existing active_ms with 0 row writes when tokens unchanged
    expect(run(prepareUsageUpsert(db, "machine_1", usage("bot_1", 20, 5, 0), "2026-08-28T10:08:00.000Z")).changes).toBe(0);
    expect(readActive()).toEqual({ input_tokens: 20, active_ms: 95_000 });

    // Larger active_ms (>25h multi-clone total) advances monotonically
    const thirtyHoursMs = 30 * 60 * 60 * 1000;
    expect(run(prepareUsageUpsert(db, "machine_1", {
      botId: "bot_1",
      day: "2026-08-28",
      metrics: { input: 20, output: 5, cache: 0, activeMs: thirtyHoursMs },
    }, "2026-08-28T10:15:00.000Z")).changes).toBe(1);
    expect(readActive()).toEqual({ input_tokens: 20, active_ms: thirtyHoursMs });
  });

  it("checks the current binding inside the usage statement", () => {
    sqlite.prepare("UPDATE community_bot_binding SET machine_id = ? WHERE user_id = ?").run("machine_2", "bot_1");

    run(prepareUsageUpsert(db, "machine_1", usage(
      "bot_1",
      9,
      3,
      1,
    ), "2026-08-28T10:00:00.000Z"));

    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_bot_daily_token_usage").get()).toEqual({ count: 0 });
  });

  it("updates the authenticated computer timezone and keeps the two-day recovery margin", () => {
    for (const day of ["2026-08-21", "2026-08-22", "2026-08-23", "2026-08-29", "2026-08-30"]) {
      const snapshot = { ...usage("bot_1", 1, 2, 3), day };
      run(prepareUsageUpsert(db, "machine_1", snapshot, "2026-08-29T16:00:01.000Z"));
    }

    const firstTz = run(prepareMachineTimeZoneUpdate(db, {
      machineId: "machine_1",
      userId: "owner_1",
    }, "Asia/Shanghai"));
    expect(firstTz.changes).toBe(1);
    const duplicateTz = run(prepareMachineTimeZoneUpdate(db, {
      machineId: "machine_1",
      userId: "owner_1",
    }, "Asia/Shanghai"));
    expect(duplicateTz.changes).toBe(0);
    run(prepareUsagePrune(db, "machine_1", "bot_1", "2026-08-22"));

    expect(sqlite.prepare(`
      SELECT time_zone
      FROM community_machine
      WHERE id = 'machine_1'
    `).get()).toEqual({ time_zone: "Asia/Shanghai" });
    expect(sqlite.prepare(`
      SELECT day
      FROM community_bot_daily_token_usage
      ORDER BY day
    `).all()).toEqual([
      { day: "2026-08-22" },
      { day: "2026-08-23" },
      { day: "2026-08-29" },
      { day: "2026-08-30" },
    ]);
  });

  it("cannot update timezone or prune through a stale machine binding", () => {
    run(prepareUsageUpsert(db, "machine_1", usage("bot_1", 1, 2, 3), "2026-08-28T10:00:00.000Z"));
    sqlite.prepare("UPDATE community_bot_binding SET machine_id = ? WHERE user_id = ?").run("machine_2", "bot_1");

    run(prepareMachineTimeZoneUpdate(db, {
      machineId: "machine_1",
      userId: "wrong_owner",
    }, "Asia/Shanghai"));
    run(prepareUsagePrune(db, "machine_1", "bot_1", "2026-08-29"));

    expect(sqlite.prepare(`
      SELECT time_zone
      FROM community_machine
      WHERE id = 'machine_1'
    `).get()).toEqual({ time_zone: null });
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM community_bot_daily_token_usage").get()).toEqual({ count: 1 });
  });

  it("retains a same-source success on transient error and replaces it for a new source", () => {
    const available = quota("A".repeat(22), {
      status: "available",
      planName: "Plus",
      freshForSeconds: 300,
      limits: [{
        bucket: {
          limitId: "primary",
          product: { kind: "reported", id: "codex", displayName: "Codex" },
          model: { kind: "not_applicable" },
          window: { kind: "rolling", durationSeconds: 18_000, displayName: "5 hours" },
        },
        usedPercent: 25,
      }],
    });
    const sameSourceError = quota("A".repeat(22), { status: "error", code: "network", retryable: true });
    const newSourceError = quota("B".repeat(22), { status: "error", code: "unauthorized", retryable: false });

    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, available, "2026-08-28T10:00:00.000Z"));
    const sameEpochRes = run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, sameSourceError, "2026-08-28T10:01:00.000Z"));
    expect(sameEpochRes.changes).toBe(0);
    expect(sqlite.prepare(`
      SELECT source_epoch, status, plan_name, error_code, observed_at, updated_at
      FROM community_machine_backend_quota
    `).get()).toEqual({
      source_epoch: "A".repeat(22),
      status: "available",
      plan_name: "Plus",
      error_code: null,
      observed_at: "2026-08-28T10:00:00.000Z",
      updated_at: "2026-08-28T10:00:00.000Z",
    });

    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, newSourceError, "2026-08-28T10:02:00.000Z"));
    expect(sqlite.prepare(`
      SELECT source_epoch, status, plan_name, error_code, daily_history
      FROM community_machine_backend_quota
    `).get()).toEqual({
      source_epoch: "B".repeat(22),
      status: "error",
      plan_name: null,
      error_code: "unauthorized",
      daily_history: JSON.stringify([{
        day: "2026-08-28",
        planName: "Plus",
        limits: available.observation.status === "available" ? available.observation.limits : [],
        observedAt: "2026-08-28T10:00:00.000Z",
      }]),
    });
  });

  it("maintains a bounded 30-day ascending daily_history with latest-per-day overwrite and null on initial error", () => {
    const makeAvailable = (usedPercent: number) => quota("A".repeat(22), {
      status: "available",
      planName: "Max",
      freshForSeconds: 300,
      limits: [{
        bucket: {
          limitId: "weekly",
          product: { kind: "reported", id: "claude", displayName: "Claude" },
          model: { kind: "not_applicable" },
          window: { kind: "rolling", durationSeconds: 604_800, displayName: "Weekly" },
        },
        usedPercent,
      }],
    });
    const firstError = quota("A".repeat(22), { status: "error", code: "unavailable", retryable: false });

    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, firstError, "2026-10-31T08:00:00.000Z", "2026-10-31"));
    expect(sqlite.prepare("SELECT daily_history FROM community_machine_backend_quota").get()).toEqual({ daily_history: null });

    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, makeAvailable(10), "2026-11-01T09:00:00.000Z", "2026-11-01"));
    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, makeAvailable(22), "2026-11-01T18:00:00.000Z", "2026-11-01"));
    for (let dayNum = 2; dayNum <= 30; dayNum++) {
      const day = `2026-11-${String(dayNum).padStart(2, "0")}`;
      run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, makeAvailable(dayNum), `${day}T12:00:00.000Z`, day));
    }
    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, makeAvailable(45), "2026-12-01T15:00:00.000Z", "2026-12-01"));

    const row = sqlite.prepare("SELECT daily_history FROM community_machine_backend_quota").get() as { daily_history: string };
    const history = JSON.parse(row.daily_history) as Array<{ day: string; observedAt: string; limits: Array<{ usedPercent: number }> }>;
    expect(history).toHaveLength(30);
    expect(history[0]?.day).toBe("2026-11-02");
    expect(history[history.length - 1]).toMatchObject({
      day: "2026-12-01",
      observedAt: "2026-12-01T15:00:00.000Z",
    });
    expect(history[history.length - 1]?.limits[0]?.usedPercent).toBe(45);

    // Same-day fast path updates the last entry in place without dropping prior 29 days.
    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, makeAvailable(58), "2026-12-01T18:30:00.000Z", "2026-12-01"));
    const afterSameDay = JSON.parse(
      (sqlite.prepare("SELECT daily_history FROM community_machine_backend_quota").get() as { daily_history: string }).daily_history,
    ) as Array<{ day: string; observedAt: string; limits: Array<{ usedPercent: number }> }>;
    expect(afterSameDay).toHaveLength(30);
    expect(afterSameDay.slice(0, 29)).toEqual(history.slice(0, 29));
    expect(afterSameDay[29]).toMatchObject({
      day: "2026-12-01",
      observedAt: "2026-12-01T18:30:00.000Z",
    });
    expect(afterSameDay[29]?.limits[0]?.usedPercent).toBe(58);

    // Backward timezone shift falls back to the 30-day rollover path and preserves ascending day order.
    run(prepareQuotaReplace(db, { machineId: "machine_1", userId: "owner_1" }, makeAvailable(77), "2026-12-01T19:00:00.000Z", "2026-11-30"));
    const afterBackward = JSON.parse(
      (sqlite.prepare("SELECT daily_history FROM community_machine_backend_quota").get() as { daily_history: string }).daily_history,
    ) as Array<{ day: string; observedAt: string; limits: Array<{ usedPercent: number }> }>;
    expect(afterBackward).toHaveLength(30);
    expect(afterBackward.map((e) => e.day)).toEqual(afterSameDay.map((e) => e.day));
    expect(afterBackward[28]).toMatchObject({
      day: "2026-11-30",
      observedAt: "2026-12-01T19:00:00.000Z",
    });
    expect(afterBackward[28]?.limits[0]?.usedPercent).toBe(77);
    expect(afterBackward[29]).toEqual(afterSameDay[29]);
  });

  it("guards prepareActivityProfileUpsert with is_active = 1 and machine status = online", () => {
    const activeRes = run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", "⚡", "Working"));
    expect(activeRes.changes).toBe(1);
    expect(sqlite.prepare(
      "SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = 'bot_1'",
    ).get()).toEqual({ status_emoji: "⚡", status_text: "Working" });

    sqlite.prepare("UPDATE community_machine SET status = 'offline' WHERE id = ?").run("machine_1");
    sqlite.prepare(
      "UPDATE community_user_profile SET status_emoji = NULL, status_text = '' WHERE user_id = ?",
    ).run("bot_1");
    const offlineRes = run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", "⚡", "Working"));
    expect(offlineRes.changes).toBe(0);
    expect(sqlite.prepare(
      "SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = 'bot_1'",
    ).get()).toEqual({ status_emoji: null, status_text: "" });

    sqlite.prepare("UPDATE community_machine SET status = 'online' WHERE id = ?").run("machine_1");
    sqlite.prepare("UPDATE community_bot_binding SET is_active = 0 WHERE user_id = ?").run("bot_1");

    const inactiveRes = run(prepareActivityProfileUpsert(db, "machine_1", "bot_1", "⚡", "Working"));
    expect(inactiveRes.changes).toBe(0);
    expect(sqlite.prepare(
      "SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = 'bot_1'",
    ).get()).toEqual({ status_emoji: null, status_text: "" });
  });

  it("monotonically merges per-key end_reasons without losing counts or writing on duplicate frames", () => {
    run(prepareUsageUpsert(
      db,
      "machine_1",
      { botId: "bot_1", day: "2026-12-29", metrics: { input: null, output: null, cache: null, activeMs: 42_000 } },
      "2026-12-29T10:00:00.000Z",
      { interrupted: 2, completed: 5 },
    ));
    const row1 = sqlite.prepare(
      "SELECT active_ms, end_reasons FROM community_bot_daily_token_usage WHERE bot_id = 'bot_1' AND day = '2026-12-29'",
    ).get() as { active_ms: number; end_reasons: string };
    expect(row1).toEqual({
      active_ms: 42_000,
      end_reasons: JSON.stringify({ completed: 5, interrupted: 2 }),
    });

    // Duplicate replay must be a zero-write no-op.
    const dup = run(prepareTurnEndReasonsUpsert(
      db,
      "machine_1",
      { botId: "bot_1", day: "2026-12-29", reasons: { completed: 5, interrupted: 2 } },
      "2026-12-29T10:05:00.000Z",
    ));
    expect(dup.changes).toBe(0);

    // Out-of-order smaller count for completed (3 < 5) must keep 5 while advancing interrupted (4 > 2) and adding day_split.
    const merged = run(prepareTurnEndReasonsUpsert(
      db,
      "machine_1",
      { botId: "bot_1", day: "2026-12-29", reasons: { completed: 3, interrupted: 4, day_split: 1 } },
      "2026-12-29T10:10:00.000Z",
    ));
    expect(merged.changes).toBe(1);
    expect(sqlite.prepare(
      "SELECT active_ms, end_reasons FROM community_bot_daily_token_usage WHERE bot_id = 'bot_1' AND day = '2026-12-29'",
    ).get()).toEqual({
      active_ms: 42_000,
      end_reasons: JSON.stringify({ completed: 5, day_split: 1, interrupted: 4 }),
    });

    // N-1 daemon omitting end_reasons on usage upsert must preserve existing end_reasons.
    run(prepareUsageUpsert(
      db,
      "machine_1",
      { botId: "bot_1", day: "2026-12-29", metrics: { input: 100, output: 20, cache: 5, activeMs: 55_000 } },
      "2026-12-29T10:15:00.000Z",
    ));
    expect(sqlite.prepare(
      "SELECT input_tokens, active_ms, end_reasons FROM community_bot_daily_token_usage WHERE bot_id = 'bot_1' AND day = '2026-12-29'",
    ).get()).toEqual({
      input_tokens: 100,
      active_ms: 55_000,
      end_reasons: JSON.stringify({ completed: 5, day_split: 1, interrupted: 4 }),
    });

    // Standalone end_reasons insert for a day with no usage row yet.
    const standalone = run(prepareTurnEndReasonsUpsert(
      db,
      "machine_1",
      { botId: "bot_1", day: "2026-12-30", reasons: { admission_timeout: 1 } },
      "2026-12-30T01:00:00.000Z",
    ));
    expect(standalone.changes).toBe(1);
    expect(sqlite.prepare(
      "SELECT input_tokens, active_ms, end_reasons FROM community_bot_daily_token_usage WHERE bot_id = 'bot_1' AND day = '2026-12-30'",
    ).get()).toEqual({
      input_tokens: null,
      active_ms: null,
      end_reasons: JSON.stringify({ admission_timeout: 1 }),
    });
  });
});
