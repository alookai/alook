import { describe, expect, it } from "vitest";
import { createMigratedDb } from "../../../src/shared/test/helpers/migrated-db";
// @ts-expect-error ESM script module without .d.ts
import { buildFunnelReportQueries, runSqliteReport } from "../../analytics/funnel-report.mjs";

describe("scripts/analytics/funnel-report.mjs", () => {
  it("computes per-channel, per-version, and top-landing funnel reports with zero table/index scans", () => {
    const { sqlite } = createMigratedDb({ foreignKeys: true });
    try {
      const insertUser = sqlite.prepare(
        "INSERT INTO user (id, name, email, isBot, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)",
      );
      const insertAttr = sqlite.prepare(
        `INSERT INTO user_attribution (
          user_id, entry_source, client_type, signup_method, signup_app_version,
          first_landing_page, first_referrer_host, utm_source, utm_medium, utm_campaign,
          first_touch_at, attributed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertEvent = sqlite.prepare(
        `INSERT INTO product_funnel_event (
          id, user_id, event_name, app_version, conversation_type, plan_id, purchase_type,
          currency, value_minor, source_id, dedupe_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      insertUser.run("u1", "A", "a@test.local", "2026-12-18T10:00:00.000Z", "2026-12-18T10:00:00.000Z");
      insertUser.run("u2", "B", "b@test.local", "2026-12-19T10:00:00.000Z", "2026-12-19T10:00:00.000Z");
      insertUser.run("u3", "C", "c@test.local", "2026-12-19T11:00:00.000Z", "2026-12-19T11:00:00.000Z");

      insertAttr.run("u1", "web_landing", "web", "google", "0.1.103", "/blog/openclaw", "google.com", "google", "organic", null, "2026-12-17T09:00:00.000Z", "2026-12-18T10:00:05.000Z", "2026-12-18T10:00:00.000Z");
      insertAttr.run("u2", "desktop", "desktop", "github", "0.1.104", null, null, null, null, null, null, "2026-12-19T10:00:05.000Z", "2026-12-19T10:00:00.000Z");
      insertAttr.run("u3", "invite", "web", "email", "0.1.104", "/c/invite", "x.com", null, null, null, "2026-12-19T10:55:00.000Z", "2026-12-19T11:00:05.000Z", "2026-12-19T11:00:00.000Z");

      insertEvent.run("e1", "u1", "first_human_message", "0.1.103", "dm", null, null, null, null, "m1", "first_human_message:u1", "2026-12-18T10:05:00.000Z");
      insertEvent.run("e2", "u1", "runtime_connected", "0.1.103", null, null, null, null, null, "mach1", "runtime_connected:u1", "2026-12-18T10:10:00.000Z");
      insertEvent.run("e3", "u1", "begin_checkout", "0.1.103", null, "studio", null, "USD", 1900, "cs1", "begin_checkout:cs1", "2026-12-18T10:15:00.000Z");
      insertEvent.run("e4", "u1", "purchase", "0.1.103", null, "studio", "initial_subscription", "USD", 1900, "in1", "purchase:in1", "2026-12-18T10:16:00.000Z");
      insertEvent.run("e5", "u2", "first_human_message", "0.1.104", "workbench", null, null, null, null, "m2", "first_human_message:u2", "2026-12-19T10:05:00.000Z");

      const windowOpts = {
        since: "2026-12-18T00:00:00.000Z",
        until: "2026-12-20T00:00:00.000Z",
      };

      for (const opts of [windowOpts, { ...windowOpts, version: "0.1.104" }]) {
        const queries = buildFunnelReportQueries(opts) as {
          params: string[];
          byChannel: string;
          byVersion: string;
          topLandingSources: string;
        };
        const expectedUaIdx = "version" in opts
          ? "idx_user_attribution_version_created"
          : "idx_user_attribution_created";
        for (const sqlText of [queries.byChannel, queries.byVersion, queries.topLandingSources]) {
          const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...queries.params) as Array<{ detail: string }>;
          const details = plan.map((row) => String(row.detail));
          expect(details.some((line) => line.includes(`SEARCH ua USING INDEX ${expectedUaIdx}`))).toBe(true);
          expect(details.some((line) => line.includes("SEARCH e USING INDEX idx_product_funnel_event_user_name"))).toBe(true);
          expect(details.some((line) => /\bSCAN\s+(?:ua|e|user_attribution|product_funnel_event)\b/i.test(line))).toBe(false);
        }
      }

      const report = runSqliteReport(sqlite, windowOpts) as {
        byChannel: unknown[];
        byVersion: unknown[];
        topLandingSources: unknown[];
      };
      expect(report.byChannel).toEqual([
        expect.objectContaining({ entry_source: "desktop", client_type: "desktop", signups: 1, first_human_message: 1, paid_initial_users: 0, revenue_usd: 0 }),
        expect.objectContaining({ entry_source: "invite", client_type: "web", signups: 1, first_human_message: 0, paid_initial_users: 0, revenue_usd: 0 }),
        expect.objectContaining({ entry_source: "web_landing", client_type: "web", signups: 1, first_human_message: 1, runtime_connected: 1, begin_checkout: 1, paid_initial_users: 1, revenue_usd: 19, rpv_signup_usd: 19 }),
      ]);
      expect(report.byVersion).toEqual([
        expect.objectContaining({ app_version: "0.1.104", signups: 2, first_human_message: 1, activation_pct: 50, revenue_usd: 0 }),
        expect.objectContaining({ app_version: "0.1.103", signups: 1, first_human_message: 1, activation_pct: 100, paid_initial_users: 1, revenue_usd: 19, rpv_signup_usd: 19 }),
      ]);
      expect(report.topLandingSources).toContainEqual(
        expect.objectContaining({
          first_landing_page: "/blog/openclaw",
          first_referrer_host: "google.com",
          utm_source: "google",
          utm_medium: "organic",
          signups: 1,
          paid_initial_users: 1,
          revenue_usd: 19,
        }),
      );
    } finally {
      sqlite.close();
    }
  });
});
