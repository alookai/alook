import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseAnalyticsEvent, toAnalyticsEngineDataPoint } from "../../src/analytics/events";
import { enrichUserAttribution, recordSignupBaseline } from "../../src/db/queries/product-analytics";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  buildWaeReportQueries,
  computeRetentionFromDailyActivity,
  formatWaeReportMarkdown,
  joinD1AttributionRetention,
  parseCliArgs,
  queryWaeSql,
  runWaeReport,
  // @ts-expect-error -- runtime ESM report script tested directly offline
} from "../../../../scripts/analytics/wae-report.mjs";

describe("wae-report.mjs CLI & SQL builder", () => {
  it("builds _sample_interval-weighted ClickHouse SQL queries with quantileExactWeighted and zero CASE WHEN", () => {
    const queries = buildWaeReportQueries({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-21T00:00:00.000Z",
      version: "0.1.109",
      compare: ["0.1.108", "0.1.109"],
      dataset: "alook_analytics",
    });

    const uniq = "(COUNT(DISTINCT blob3) - MAX(if(blob3 = '', 1, 0)))";
    const uniqReg = "(COUNT(DISTINCT if(blob3 != '' AND blob3 NOT LIKE 'anon_%', blob3, '')) - MAX(if(blob3 = '' OR blob3 LIKE 'anon_%', 1, 0)))";
    const uniqAnon = "(COUNT(DISTINCT if(blob3 LIKE 'anon_%', blob3, '')) - MAX(if(blob3 NOT LIKE 'anon_%', 1, 0)))";
    const uniqFail = "(COUNT(DISTINCT if(blob9 IN ('error', 'timeout') AND blob3 != '', blob3, '')) - MAX(if(blob9 NOT IN ('error', 'timeout') OR blob3 = '', 1, 0)))";

    for (const sql of Object.values(queries) as string[]) {
      expect(sql).toContain("FORMAT JSON");
      expect(sql).not.toMatch(/\bCASE\s+WHEN\b/i);
      expect(sql).not.toMatch(/\bif\([^)]*,\s*NULL\s*\)/i);
      expect(sql).not.toMatch(/\b(?:nullIf|uniqExactIf)\b/i);
      expect(sql).toContain("toDateTime('2026-12-01 00:00:00')");
      expect(sql).toContain("toDateTime('2026-12-21 00:00:00')");
    }
    expect(queries.dauByClientVersion).toContain("INTERVAL '1' DAY, 'Asia/Shanghai'");
    expect(queries.dauByClientVersion).toContain("blob3 NOT LIKE 'anon_%'");
    expect(queries.dauByClientVersion).toContain("SUM(_sample_interval)");
    expect(queries.dauByClientVersion).toContain("MAX(_sample_interval) AS max_sample_interval");
    expect(queries.dauByClientVersion).toContain("blob6 = '0.1.109'");
    expect(queries.dailyUserActivity).toContain("ORDER BY day_utc8 ASC, client_type ASC, app_version ASC LIMIT 100000");
    expect(queries.interactions).toContain("SUM(_sample_interval)");
    expect(queries.interactions).toContain(`${uniq} AS unique_actors`);
    expect(queries.interactions).toContain(`${uniqReg} AS registered_users`);
    expect(queries.interactions).toContain(`${uniqAnon} AS anon_actors`);
    expect(queries.operations).toContain("blob2 AS op_name, blob7 AS surface, blob4 AS client_type, blob5 AS platform, blob6 AS app_version");
    expect(queries.operations).toContain("GROUP BY op_name, surface, client_type, platform, app_version");
    expect(queries.operations).toContain(`${uniqReg} AS registered_users`);
    expect(queries.operations).toContain(`${uniqFail} AS affected_actors`);
    expect(queries.operations).toContain("quantileExactWeighted(0.5)(double1, _sample_interval)");
    expect(queries.operations).toContain("quantileExactWeighted(0.9)(double1, _sample_interval)");
    expect(queries.operations).toContain("quantileExactWeighted(0.95)(double1, _sample_interval)");
    expect(queries.operations).toContain("quantileExactWeighted(0.99)(double1, _sample_interval)");
    expect(queries.operations).toContain(
      "ROUND(quantileExactWeighted(0.9)(double2, _sample_interval), 1) AS worst_frame_p90_ms",
    );
    expect(queries.operations).toContain(
      "ROUND(quantileExactWeighted(0.99)(double2, _sample_interval), 1) AS worst_frame_p99_ms",
    );
    expect(queries.operations).toContain("ROUND(MAX(double2), 1) AS worst_frame_max_ms");
    expect(queries.operations).toContain("SUM(if(blob9 IN ('error', 'timeout'), _sample_interval, 0)) AS failures");
    expect(queries.operations).toContain("SUM(if(blob9 = 'cancelled', _sample_interval, 0)) AS cancelled");
    expect(queries.uiSpans).toContain("blob1 = 'operation' AND blob2 LIKE 'ui.span.%'");
    expect(queries.uiSpans).toContain("blob7 AS parent_op, blob2 AS span_name, blob8 AS phase");
    expect(queries.uiSpans).toContain(
      "ROUND(quantileExactWeighted(0.9)(double1, _sample_interval), 1) AS p90_ms",
    );
    expect(queries.uiSpans).toContain(
      "ROUND(quantileExactWeighted(0.9)(double2, _sample_interval), 1) AS worst_frame_p90_ms",
    );
    expect(queries.uiSpans).toContain(
      "ROUND(quantileExactWeighted(0.99)(double2, _sample_interval), 1) AS worst_frame_p99_ms",
    );
    expect(queries.uiSpans).toContain("ROUND(MAX(double2), 1) AS worst_frame_max_ms");
    expect(queries.topOperationErrors).toContain("blob2 AS op_name, blob7 AS surface, blob8 AS target, blob10 AS error_code");
    expect(queries.topOperationErrors).toContain("blob12 AS end_reason, blob4 AS client_type, blob5 AS platform, blob6 AS app_version");
    expect(queries.topOperationErrors).toContain("blob9 IN ('error', 'timeout')");
    expect(queries.topOperationErrors).toContain(
      "GROUP BY op_name, surface, target, error_code, end_reason, client_type, platform, app_version",
    );
    expect(queries.topOperationErrors).toContain(`${uniq} AS affected_actors`);
    expect(queries.topOperationErrors).toContain(`${uniqReg} AS affected_registered_users`);
    expect(queries.daemonDesktopAnomalies).toContain(
      "SELECT blob1 AS kind, blob4 AS client_type, blob5 AS platform, blob2 AS event_name",
    );
    expect(queries.daemonDesktopAnomalies).toContain(
      "blob7 AS surface, blob8 AS target, blob9 AS outcome, blob10 AS error_code, blob12 AS end_reason",
    );
    expect(queries.daemonDesktopAnomalies).toContain("blob1 IN ('operation', 'lifecycle')");
    expect(queries.daemonDesktopAnomalies).toContain("blob4 IN ('daemon', 'desktop')");
    expect(queries.daemonDesktopAnomalies).toContain("blob9 IN ('error', 'timeout')");
    expect(queries.daemonDesktopAnomalies).toContain(
      "GROUP BY kind, client_type, platform, event_name, surface, target, outcome, error_code, end_reason, app_version",
    );
    expect(queries.daemonDesktopAnomalies).toContain("ORDER BY failures DESC LIMIT 50 FORMAT JSON");
    expect(queries.daemonDesktopAnomalies).not.toMatch(/blob3\s+AS\s+actor_id/i);
    expect(queries.upgradeRecovery).toContain("blob1 = 'lifecycle' AND blob2 = 'upgrade.recovery'");
    expect(queries.upgradeRecovery).toContain(`${uniq} AS unique_actors`);
    expect(queries.desktopOnboarding).toContain("blob1 = 'lifecycle' AND blob2 = 'desktop.onboarding'");
    expect(queries.desktopOnboarding).toContain(`${uniq} AS unique_actors`);
    expect(queries.desktopOnboarding).toContain("blob7 AS stage");
    expect(queries.lifecycleEvents).toContain("blob1 = 'lifecycle'");
    expect(queries.lifecycleEvents).not.toContain("blob2 = 'upgrade.recovery'");
    expect(queries.lifecycleEvents).not.toContain("blob2 = 'desktop.onboarding'");
    expect(queries.lifecycleEvents).toContain("blob2 AS event_name, blob7 AS surface, blob8 AS target, blob9 AS outcome, blob10 AS error_code, blob4 AS client_type, blob5 AS platform, blob6 AS app_version");
    expect(queries.lifecycleEvents).toContain(
      "outcome, error_code, client_type, platform, app_version ORDER BY events DESC",
    );
    expect(queries.lifecycleEvents).toContain(`${uniq} AS unique_actors`);
    expect(queries.lifecycleEvents).toContain(
      "ROUND(quantileExactWeighted(0.5)(double1, _sample_interval), 1) AS p50_ms",
    );
    expect(queries.lifecycleEvents).toContain(
      "ROUND(quantileExactWeighted(0.9)(double1, _sample_interval), 1) AS p90_ms",
    );
    expect(queries.lifecycleEvents).toContain(
      "ROUND(quantileExactWeighted(0.95)(double1, _sample_interval), 1) AS p95_ms",
    );
    expect(queries.upgradeRecovery).toContain(
      "ROUND(quantileExactWeighted(0.9)(double1, _sample_interval), 1) AS p90_ms",
    );
    expect(queries.desktopOnboarding).toContain(
      "ROUND(quantileExactWeighted(0.9)(double1, _sample_interval), 1) AS p90_ms",
    );
    expect(queries.versionCompare).toContain(
      "ROUND(quantileExactWeighted(0.9)(double1, _sample_interval), 1) AS p90_ms",
    );
    expect(queries.versionCompare).toContain(
      "ROUND(quantileExactWeighted(0.9)(double2, _sample_interval), 1) AS worst_frame_p90_ms",
    );
    expect(queries.featureAdoption).toContain("blob1 = 'feature'");
    expect(queries.featureAdoption).not.toContain("blob2 = 'feature.use'");
    expect(queries.featureAdoption).toContain("blob2 AS event_name, blob8 AS feature, blob7 AS surface, blob4 AS client_type, blob6 AS app_version");
    expect(queries.featureAdoption).toContain("GROUP BY event_name, feature, surface, client_type, app_version");
    expect(queries.featureAdoption).toContain(`${uniq} AS unique_actors`);
    expect(queries.versionCompare).toContain("blob6 IN ('0.1.108', '0.1.109')");
    expect(queries.versionCompare).toContain("SUM(if(blob1 = 'operation' AND blob9 IN ('error', 'timeout'), _sample_interval, 0)) AS failures");
    expect(queries.versionCompare).toContain("SUM(if(blob1 = 'operation' AND blob9 = 'cancelled', _sample_interval, 0)) AS cancelled");
    expect(queries.versionCompare).toContain(`${uniq} AS unique_actors`);

    for (const opName of ["page.open", "channel.switch", "thread.open", "inbox.jump", "bot.create", "machine.enroll", "auth.sign_in"]) {
      expect(queries.operations).not.toContain(opName);
    }
    expect(queries.interactions).not.toContain("paywall.");
  });

  it("matches exact toAnalyticsEngineDataPoint blob column slots for daemon/desktop anomaly fields", () => {
    const parsed = parseAnalyticsEvent({
      kind: "operation",
      name: "daemon.agent_turn",
      actorId: "u_actor_1",
      clientType: "daemon",
      platform: "windows",
      appVersion: "26.12.2903",
      surface: "claude",
      target: "spawn",
      outcome: "error",
      errorCode: "failed_to_start",
      endReason: "errored",
      durationMs: 150,
    });
    expect(parsed).not.toBeNull();
    const dp = toAnalyticsEngineDataPoint(parsed!);
    const blobOf = (val: string) => `blob${dp.blobs.indexOf(val) + 1}`;

    const queries = buildWaeReportQueries({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
    });

    expect(queries.operations).toContain(`${blobOf("windows")} AS platform`);
    expect(queries.lifecycleEvents).toContain(`${blobOf("windows")} AS platform`);
    expect(queries.topOperationErrors).toContain(`${blobOf("claude")} AS surface`);
    expect(queries.topOperationErrors).toContain(`${blobOf("spawn")} AS target`);
    expect(queries.topOperationErrors).toContain(`${blobOf("failed_to_start")} AS error_code`);
    expect(queries.topOperationErrors).toContain(`${blobOf("errored")} AS end_reason`);
    expect(queries.topOperationErrors).toContain(`${blobOf("windows")} AS platform`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("operation")} AS kind`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("daemon")} AS client_type`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("windows")} AS platform`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("daemon.agent_turn")} AS event_name`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("claude")} AS surface`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("spawn")} AS target`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("error")} AS outcome`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("failed_to_start")} AS error_code`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("errored")} AS end_reason`);
    expect(queries.daemonDesktopAnomalies).toContain(`${blobOf("26.12.2903")} AS app_version`);
  });

  it("rejects SQL injection, invalid versions/datasets, and >90-day windows", () => {
    const base = { since: "2026-12-01T00:00:00.000Z", until: "2026-12-08T00:00:00.000Z" };
    expect(() => buildWaeReportQueries({ ...base, dataset: "alook; DROP TABLE x" })).toThrow(/dataset/i);
    expect(() => buildWaeReportQueries({ ...base, version: "0.1.1' OR '1'='1" })).toThrow(/version/i);
    expect(() => buildWaeReportQueries({ ...base, compare: ["0.1.1", "bad;ver"] })).toThrow(/compare/i);
    expect(() => buildWaeReportQueries({ since: "2026-09-01T00:00:00.000Z", until: "2026-12-21T00:00:00.000Z" })).toThrow(/90-day/);
    expect(() => buildWaeReportQueries({ since: "2026-12-10T00:00:00.000Z", until: "2026-12-01T00:00:00.000Z" })).toThrow(/90-day/);

    const parsed = parseCliArgs(["--since", "2026-12-01", "--until", "2026-12-07", "--version", "0.1.109", "--compare", "0.1.108", "0.1.109", "--with-d1", "--sql-only"]);
    expect(parsed).toMatchObject({
      since: "2026-12-01T00:00:00.000Z",
      until: "2026-12-08T00:00:00.000Z",
      version: "0.1.109",
      compare: ["0.1.108", "0.1.109"],
      withD1: true,
      sqlOnly: true,
    });
    expect(() => parseCliArgs(["--days", "91"])).toThrow(/1 and 90/);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown flag/);
  });

  it("computes WAU/MAU and D1/D3/D7/D14/D30 cohort retention and joins D1 user_attribution via SQLite", async () => {
    const dailyRows = [
      { day_utc8: "2026-12-01 00:00:00", actor_id: "u1", client_type: "web", app_version: "0.1.109" },
      { day_utc8: "2026-12-02 00:00:00", actor_id: "u1", client_type: "web", app_version: "0.1.109" },
      { day_utc8: "2026-12-08 00:00:00", actor_id: "u1", client_type: "web", app_version: "0.1.109" },
      { day_utc8: "2026-12-01 00:00:00", actor_id: "u2", client_type: "web", app_version: "0.1.109" },
      { day_utc8: "2026-12-08 00:00:00", actor_id: "u3", client_type: "desktop", app_version: "0.1.109" },
    ];

    const summary = computeRetentionFromDailyActivity(dailyRows);
    expect(summary.latestDayUtc8).toBe("2026-12-08");
    expect(summary.wau).toBe(2);
    expect(summary.mau).toBe(3);
    expect(summary.retention).toEqual([
      { client_type: "web", app_version: "0.1.109", cohort_users: 2, d1_pct: 50, d3_pct: 0, d7_pct: 50, d14_pct: null, d30_pct: null },
      { client_type: "desktop", app_version: "0.1.109", cohort_users: 1, d1_pct: null, d3_pct: null, d7_pct: null, d14_pct: null, d30_pct: null },
    ]);

    const joined = joinD1AttributionRetention(dailyRows, [
      { user_id: "u1", created_at: "2026-12-01T02:00:00.000Z", entry_source: "web_landing", first_landing_page: "/pricing" },
      { user_id: "u2", created_at: "2026-12-01T03:00:00.000Z", entry_source: "web_landing", first_landing_page: "/pricing" },
    ]);
    expect(joined).toEqual([
      { entry_source: "web_landing", first_landing_page: "/pricing", signups: 2, d1_pct: 50, d3_pct: 0, d7_pct: 50, d14_pct: null, d30_pct: null },
    ]);

    const dir = mkdtempSync(join(tmpdir(), "alook-wae-report-"));
    const dbFile = join(dir, "d1.sqlite");
    const { sqlite, db } = createMigratedDb({ foreignKeys: true });
    try {
      sqlite.prepare("INSERT INTO user (id, name, email, isBot, createdAt) VALUES (?, ?, ?, 0, ?)").run("u1", "U1", "u1@test.local", "2026-12-01T02:00:00.000Z");
      sqlite.prepare("INSERT INTO user (id, name, email, isBot, createdAt) VALUES (?, ?, ?, 0, ?)").run("u_old", "UOld", "uold@test.local", "2026-12-01T02:00:00.000Z");
      await recordSignupBaseline(db, { userId: "u1", signupMethod: "google", entrySource: "invite", appVersion: "0.1.109", now: "2026-12-01T02:00:00.000Z" });
      await enrichUserAttribution(db, { userId: "u1", entrySource: "invite", clientType: "web", appVersion: "0.1.109", firstLandingPage: "/c/invite", now: "2026-12-01T02:01:00.000Z" });
      await recordSignupBaseline(db, { userId: "u_old", signupMethod: "google", entrySource: "invite", appVersion: "0.1.108", now: "2026-12-01T02:00:00.000Z" });
      await enrichUserAttribution(db, { userId: "u_old", entrySource: "invite", clientType: "web", appVersion: "0.1.108", firstLandingPage: "/c/invite", now: "2026-12-01T02:01:00.000Z" });
      await sqlite.backup(dbFile);

      const runner = vi.fn(async (sql: string) => (
        sql.includes("GROUP BY day_utc8, actor_id")
          ? dailyRows
          : sql.includes("max_sample_interval")
            ? [{ day_utc8: "2026-12-08", client_type: "web", app_version: "0.1.109", dau: 2, pings: 4, max_sample_interval: 2 }]
            : sql.includes("blob2 LIKE 'ui.span.%'")
              ? [{
                  parent_op: "page.open",
                  span_name: "ui.span.ui_paint",
                  phase: "ui_paint",
                  client_type: "web",
                  app_version: "0.1.109",
                  spans: 4,
                  registered_users: 2,
                  p50_ms: 18,
                  p90_ms: 34,
                  p95_ms: 41,
                  p99_ms: 52,
                  worst_frame_p90_ms: 28,
                  worst_frame_p99_ms: 44,
                  worst_frame_max_ms: 48,
                }]
              : sql.includes("blob4 IN ('daemon', 'desktop')")
                ? [{
                    kind: "operation",
                    client_type: "daemon",
                    platform: "windows",
                    event_name: "daemon.agent_turn",
                    surface: "claude",
                    target: "spawn",
                    outcome: "error",
                    error_code: "failed_to_start",
                    end_reason: "errored",
                    app_version: "0.1.109",
                    failures: 7,
                    affected_actors: 2,
                    p50_ms: 120,
                    p90_ms: 340,
                    p95_ms: 410,
                  }]
                : sql.includes("blob1 = 'lifecycle' GROUP BY event_name")
                  ? [{
                      event_name: "native.startup",
                      surface: "desktop",
                      target: "cold",
                      outcome: "ok",
                      error_code: "",
                      client_type: "desktop",
                      platform: "macos",
                      app_version: "0.1.109",
                      events: 3,
                      unique_actors: 2,
                      p50_ms: 42,
                      p95_ms: 85,
                    }]
                  : sql.includes("blob1 = 'feature' GROUP BY event_name")
                    ? [{
                        event_name: "tasks_overview.toggle_group",
                        feature: "done",
                        surface: "tasks",
                        client_type: "web",
                        app_version: "0.1.109",
                        uses: 5,
                        unique_actors: 2,
                      }]
                    : []
      ));
      const report = await runWaeReport({
        dataset: "alook_analytics",
        since: "2026-12-01T00:00:00.000Z",
        until: "2026-12-09T00:00:00.000Z",
        version: "0.1.109",
        compare: null,
        withD1: false,
        sqlitePath: dbFile,
      }, runner);
      expect(runner).toHaveBeenCalledTimes(11);
      expect(report.daemonDesktopAnomalies).toEqual([
        {
          kind: "operation",
          client_type: "daemon",
          platform: "windows",
          event_name: "daemon.agent_turn",
          surface: "claude",
          target: "spawn",
          outcome: "error",
          error_code: "failed_to_start",
          end_reason: "errored",
          app_version: "0.1.109",
          failures: 7,
          affected_actors: 2,
          p50_ms: 120,
          p90_ms: 340,
          p95_ms: 410,
        },
      ]);
      expect(report.uiSpans).toEqual([
        {
          parent_op: "page.open",
          span_name: "ui.span.ui_paint",
          phase: "ui_paint",
          client_type: "web",
          app_version: "0.1.109",
          spans: 4,
          registered_users: 2,
          p50_ms: 18,
          p90_ms: 34,
          p95_ms: 41,
          p99_ms: 52,
          worst_frame_p90_ms: 28,
          worst_frame_p99_ms: 44,
          worst_frame_max_ms: 48,
        },
      ]);
      expect(report.desktopOnboarding).toEqual([]);
      expect(report.lifecycleEvents).toEqual([
        {
          event_name: "native.startup",
          surface: "desktop",
          target: "cold",
          outcome: "ok",
          error_code: "",
          client_type: "desktop",
          platform: "macos",
          app_version: "0.1.109",
          events: 3,
          unique_actors: 2,
          p50_ms: 42,
          p95_ms: 85,
        },
      ]);
      expect(report.featureAdoption).toEqual([
        { event_name: "tasks_overview.toggle_group", feature: "done", surface: "tasks", client_type: "web", app_version: "0.1.109", uses: 5, unique_actors: 2 },
      ]);
      const md = formatWaeReportMarkdown(report);
      expect(md).toContain("## 4. Operation Latency (p50/p90/p95/p99, worstFrameMs) & Failure Rate");
      expect(md).toContain("## 4c. UI Breakdown Spans (ui.span.*, p50/p90/p95/p99 & worstFrameMs)");
      expect(md).toContain(
        "| page.open | ui.span.ui_paint | ui_paint | web | 0.1.109 | 4 | 2 | 18 | 34 | 41 | 52 | 28 | 44 | 48 |",
      );
      expect(md).toContain("## 4d. Daemon & Desktop Anomalies (operation + lifecycle error/timeout)");
      expect(md).toContain(
        "| operation | daemon | windows | daemon.agent_turn | claude | spawn | error | failed_to_start | errored | 0.1.109 | 7 | 2 | 120 | 340 | 410 |",
      );
      expect(md).toContain("worstFrameMs (`double2`)");
      expect(md).toContain("## 5c. All Lifecycle Events");
      expect(md).toContain("| native.startup | desktop | cold | ok |  | desktop | macos | 0.1.109 | 3 | 2 | 42 | 85 |");
      expect(md).toContain("## 6. Feature Adoption");
      expect(md).toContain("| tasks_overview.toggle_group | done | tasks | web | 0.1.109 | 5 | 2 |");
      const mdCompare = formatWaeReportMarkdown({
        ...report,
        window: { ...report.window, version: null },
        channelRetention: null,
        retentionSummary: { ...report.retentionSummary, latestDayUtc8: null, truncated: true },
        versionCompare: [{ app_version: "0.1.109", kind: "operation", name: "api.request", client_type: "api", events: 10, unique_actors: 2, failures: 0, cancelled: 0, p50_ms: 5, p95_ms: 12 }],
      });
      expect(mdCompare).toContain("## 7. Version Release Diff");
      expect(mdCompare).toContain("WARNING: daily activity hit 100k row cap");
      expect(report.maxSampleInterval).toBe(2);
      expect(report.retentionSummary.truncated).toBe(false);
      expect(report.channelRetention).toEqual([
        { entry_source: "invite", first_landing_page: "/c/invite", signups: 1, d1_pct: 100, d3_pct: 0, d7_pct: 100, d14_pct: null, d30_pct: null },
      ]);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("queries Cloudflare WAE SQL endpoint with Bearer token and surfaces HTTP errors", async () => {
    await expect(queryWaeSql("SELECT 1", { accountId: "", apiToken: "" })).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    const okFetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ total: 42 }] }), { status: 200 }));
    const rows = await queryWaeSql("SELECT 1", { accountId: "acc_1", apiToken: "tok_1", fetchImpl: okFetch as unknown as typeof fetch });
    expect(rows).toEqual([{ total: 42 }]);
    expect(okFetch).toHaveBeenCalledWith(
      "https://api.cloudflare.com/client/v4/accounts/acc_1/analytics_engine/sql",
      expect.objectContaining({ method: "POST", headers: { Authorization: "Bearer tok_1", "Content-Type": "text/plain" }, signal: expect.any(AbortSignal) }),
    );
    const errFetch = vi.fn(async () => new Response("bad sql", { status: 400 }));
    await expect(queryWaeSql("BAD", { accountId: "acc_1", apiToken: "tok_1", fetchImpl: errFetch as unknown as typeof fetch })).rejects.toThrow(/400/);
  });
});
