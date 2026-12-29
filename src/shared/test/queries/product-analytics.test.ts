import { describe, expect, it } from "vitest";
import {
  enrichUserAttribution,
  getPendingFirstHumanMessage,
  recordFirstCheckout,
  recordFirstHumanMessage,
  recordSignupBaseline,
} from "../../src/db/queries/product-analytics";
import { transitionMachineSessionEpoch } from "../../src/db/queries/community/machine-session-epoch";
import {
  extractExternalReferrerHost,
  isPublicAnalyticsPath,
  normalizeExternalReferrerHost,
  normalizePublicLandingPage,
} from "../../src/lib/attribution-validation";
import { createMigratedDb } from "../helpers/migrated-db";
// @ts-expect-error -- runtime ESM report script tested directly against migrated SQLite
import { buildFunnelReportQueries, parseCliArgs, runSqliteReport } from "../../../../scripts/analytics/funnel-report.mjs";

function seedUser(sqlite: ReturnType<typeof createMigratedDb>["sqlite"], id: string, createdAt: string, opts?: { isBot?: number; deletedAt?: string | null }) {
  sqlite
    .prepare("INSERT INTO user (id, name, email, isBot, deletedAt, createdAt) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, `User ${id}`, `${id}@test.local`, opts?.isBot ?? 0, opts?.deletedAt ?? null, createdAt);
}

describe("attribution validation helpers", () => {
  it("normalizes trailing slashes, blocks private/invite-token paths, and rejects internal/IP/single-label referrers", () => {
    expect(isPublicAnalyticsPath("/pricing/")).toBe(true);
    expect(isPublicAnalyticsPath("/ai-team-chat")).toBe(true);
    expect(isPublicAnalyticsPath("/slack-alternative/")).toBe(true);
    expect(isPublicAnalyticsPath("/ai-team-chat/extra")).toBe(false);
    expect(isPublicAnalyticsPath("/slack-alternative/extra")).toBe(false);
    expect(isPublicAnalyticsPath("/blog/my-post/")).toBe(true);
    expect(isPublicAnalyticsPath("/pricing/extra")).toBe(false);
    expect(isPublicAnalyticsPath("/c/me")).toBe(false);
    expect(normalizePublicLandingPage("/c/invite/")).toBe("/c/invite");
    expect(normalizePublicLandingPage("/c/invite/secret-token")).toBeNull();
    expect(normalizePublicLandingPage("/pricing/")).toBe("/pricing");
    expect(normalizePublicLandingPage("/ai-team-chat/")).toBe("/ai-team-chat");
    expect(normalizePublicLandingPage("/slack-alternative")).toBe("/slack-alternative");
    expect(normalizePublicLandingPage("/blog/../c/me")).toBeNull();

    expect(normalizeExternalReferrerHost("www.alook.ai")).toBeNull();
    expect(normalizeExternalReferrerHost("alook.ai")).toBeNull();
    expect(normalizeExternalReferrerHost("localhost")).toBeNull();
    expect(normalizeExternalReferrerHost("127.0.0.1")).toBeNull();
    expect(normalizeExternalReferrerHost("ChatGPT.com")).toBe("chatgpt.com");
    expect(extractExternalReferrerHost("https://www.alook.ai/blog", "https://alook.ai")).toBeNull();
    expect(extractExternalReferrerHost("javascript:alert(1)", "https://alook.ai")).toBeNull();
    expect(extractExternalReferrerHost("https://google.com/search?q=alook", "https://alook.ai")).toBe("google.com");
  });
});

describe("product analytics D1 attribution queries", () => {
  it("records signup baseline once, enriches first-touch write-once within 24h, and backfills unknown signupMethod", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true });
    try {
      const createdAt = "2026-04-20T10:00:00.000Z";
      seedUser(sqlite, "u1", createdAt);

      await recordSignupBaseline(db, {
        userId: "u1",
        signupMethod: "unknown",
        appVersion: "0.1.104",
        now: createdAt,
      });
      await recordSignupBaseline(db, {
        userId: "u1",
        signupMethod: "email",
        appVersion: "0.1.105",
        now: "2026-04-20T10:01:00.000Z",
      });

      const enriched = await enrichUserAttribution(db, {
        userId: "u1",
        entrySource: "web_landing",
        clientType: "web",
        signupMethod: "google",
        appVersion: "0.1.104",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
        utmMedium: "referral",
        utmCampaign: "launch",
        firstTouchAt: "2026-04-20T09:50:00.000Z",
        now: "2026-04-20T10:02:00.000Z",
      });
      expect(enriched).toEqual({ updated: true });

      const secondEnrich = await enrichUserAttribution(db, {
        userId: "u1",
        entrySource: "invite",
        clientType: "mobile",
        signupMethod: "github",
        appVersion: "0.1.105",
        firstLandingPage: "/pricing",
        firstReferrerHost: "google.com",
        now: "2026-04-20T10:05:00.000Z",
      });
      expect(secondEnrich).toEqual({ updated: false });

      const row = sqlite.prepare("SELECT * FROM user_attribution WHERE user_id = ?").get("u1");
      expect(row).toMatchObject({
        user_id: "u1",
        entry_source: "web_landing",
        client_type: "web",
        signup_method: "google",
        signup_app_version: "0.1.104",
        first_landing_page: "/blog/openclaw",
        first_referrer_host: "chatgpt.com",
        utm_source: "chatgpt",
        utm_medium: "referral",
        utm_campaign: "launch",
        first_touch_at: "2026-04-20T09:50:00.000Z",
        attributed_at: "2026-04-20T10:02:00.000Z",
        first_human_message_at: null,
        first_checkout_at: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it("supports mobile attribution and rejects late (>24h), bot, or deleted accounts", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true });
    try {
      seedUser(sqlite, "u_mobile", "2026-04-20T10:00:00.000Z");
      seedUser(sqlite, "u_old", "2026-04-10T10:00:00.000Z");
      seedUser(sqlite, "u_bot", "2026-04-20T10:00:00.000Z", { isBot: 1 });
      seedUser(sqlite, "u_del", "2026-04-20T10:00:00.000Z", { deletedAt: "2026-04-20T10:01:00.000Z" });

      // Fresh mobile signin retry (<= 30m) updates an unattributed baseline row.
      seedUser(sqlite, "u_mobile_retry", "2026-04-20T10:00:00.000Z");
      await recordSignupBaseline(db, {
        userId: "u_mobile_retry",
        signupMethod: "google",
        appVersion: "0.1.126",
        now: "2026-04-20T10:00:00.000Z",
      });
      expect(
        await enrichUserAttribution(db, {
          userId: "u_mobile_retry",
          entrySource: "mobile",
          clientType: "mobile",
          signupMethod: "google",
          appVersion: "0.1.126",
          maxAccountAgeMs: 30 * 60 * 1000,
          now: "2026-04-20T10:25:00.000Z",
        }),
      ).toEqual({ updated: true });
      expect(
        sqlite
          .prepare("SELECT entry_source, client_type, signup_method FROM user_attribution WHERE user_id = ?")
          .get("u_mobile_retry"),
      ).toEqual({
        entry_source: "mobile",
        client_type: "mobile",
        signup_method: "google",
      });

      // Tight maxAccountAgeMs rejects accounts older than 30m even within the 24h window.
      seedUser(sqlite, "u_past_30m", "2026-04-20T10:00:00.000Z");
      expect(
        await enrichUserAttribution(db, {
          userId: "u_past_30m",
          entrySource: "mobile",
          clientType: "mobile",
          signupMethod: "google",
          appVersion: "0.1.126",
          maxAccountAgeMs: 30 * 60 * 1000,
          now: "2026-04-20T10:31:00.000Z",
        }),
      ).toEqual({ updated: false });

      // Already-attributed web users are never overwritten by a mobile signin retry.
      seedUser(sqlite, "u_web_fresh", "2026-04-20T10:00:00.000Z");
      expect(
        await enrichUserAttribution(db, {
          userId: "u_web_fresh",
          entrySource: "web_landing",
          clientType: "web",
          signupMethod: "google",
          appVersion: "0.1.126",
          firstLandingPage: "/pricing",
          now: "2026-04-20T10:01:00.000Z",
        }),
      ).toEqual({ updated: true });
      expect(
        await enrichUserAttribution(db, {
          userId: "u_web_fresh",
          entrySource: "mobile",
          clientType: "mobile",
          signupMethod: "google",
          appVersion: "0.1.126",
          maxAccountAgeMs: 30 * 60 * 1000,
          now: "2026-04-20T10:05:00.000Z",
        }),
      ).toEqual({ updated: false });
      expect(
        sqlite
          .prepare("SELECT entry_source, client_type FROM user_attribution WHERE user_id = ?")
          .get("u_web_fresh"),
      ).toEqual({
        entry_source: "web_landing",
        client_type: "web",
      });

      expect(
        await enrichUserAttribution(db, {
          userId: "u_mobile",
          entrySource: "mobile",
          clientType: "mobile",
          signupMethod: "apple",
          appVersion: "0.1.104",
          now: "2026-04-20T10:01:00.000Z",
        }),
      ).toEqual({ updated: true });
      expect(sqlite.prepare("SELECT entry_source, client_type, signup_method FROM user_attribution WHERE user_id = ?").get("u_mobile")).toEqual({
        entry_source: "mobile",
        client_type: "mobile",
        signup_method: "apple",
      });

      for (const userId of ["u_old", "u_bot", "u_del"]) {
        expect(
          await enrichUserAttribution(db, {
            userId,
            entrySource: "web_landing",
            clientType: "web",
            appVersion: "0.1.104",
            firstLandingPage: "/",
            now: "2026-04-20T10:05:00.000Z",
          }),
        ).toEqual({ updated: false });
      }
    } finally {
      sqlite.close();
    }
  });

  it("stamps first_human_message and first_checkout write-once and enforces SQLite CHECK constraints", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true });
    try {
      seedUser(sqlite, "u1", "2026-04-20T10:00:00.000Z");
      seedUser(sqlite, "u_legacy", "2026-04-20T10:00:00.000Z");
      expect(await getPendingFirstHumanMessage(db, "u_legacy")).toBeNull();
      await recordSignupBaseline(db, {
        userId: "u1",
        signupMethod: "email",
        entrySource: "web_landing",
        appVersion: "0.1.104",
        now: "2026-04-20T10:00:00.000Z",
      });
      expect(await getPendingFirstHumanMessage(db, "u1")).toEqual({ entrySource: "web_landing" });

      expect(
        await recordFirstHumanMessage(db, {
          userId: "u1",
          conversationType: "channel",
          appVersion: "0.1.104",
          now: "2026-04-20T10:05:00.000Z",
        }),
      ).toEqual({ recorded: true });
      expect(await getPendingFirstHumanMessage(db, "u1")).toBeNull();
      expect(
        await recordFirstHumanMessage(db, {
          userId: "u1",
          conversationType: "dm",
          appVersion: "0.1.105",
          now: "2026-04-20T10:06:00.000Z",
        }),
      ).toEqual({ recorded: false });

      expect(
        await recordFirstCheckout(db, {
          userId: "u1",
          planId: "studio",
          appVersion: "0.1.104",
          now: "2026-04-20T10:10:00.000Z",
        }),
      ).toEqual({ recorded: true });
      expect(
        await recordFirstCheckout(db, {
          userId: "u1",
          planId: "house",
          appVersion: "0.1.105",
          now: "2026-04-20T10:11:00.000Z",
        }),
      ).toEqual({ recorded: false });

      expect(
        sqlite.prepare("SELECT first_human_message_surface, first_human_message_app_version, first_checkout_plan_id, first_checkout_app_version FROM user_attribution WHERE user_id = ?").get("u1"),
      ).toEqual({
        first_human_message_surface: "channel",
        first_human_message_app_version: "0.1.104",
        first_checkout_plan_id: "studio",
        first_checkout_app_version: "0.1.104",
      });

      expect(() =>
        sqlite.prepare("UPDATE user_attribution SET first_human_message_surface = NULL WHERE user_id = 'u1'").run(),
      ).toThrow();
      expect(() =>
        sqlite.prepare("UPDATE user_attribution SET first_checkout_plan_id = NULL WHERE user_id = 'u1'").run(),
      ).toThrow();
      expect(() =>
        sqlite.prepare("UPDATE user_attribution SET first_landing_page = '/c/me?secret=1' WHERE user_id = 'u1'").run(),
      ).toThrow();
    } finally {
      sqlite.close();
    }
  });

  it("never emits phantom runtime_connected rows on stale_epoch daemon transitions", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true });
    try {
      seedUser(sqlite, "u_owner", "2026-04-20T10:00:00.000Z");
      sqlite
        .prepare("INSERT INTO community_machine (id, user_id, display_name, status, created_at, updated_at) VALUES ('m1', 'u_owner', 'Mac', 'offline', '2026-04-20T10:00:00.000Z', '2026-04-20T10:00:00.000Z')")
        .run();

      const stale = await transitionMachineSessionEpoch(db, {
        type: "ready",
        epoch: { userId: "u_owner", machineId: "m1", credentialHash: "stale-hash" },
        metadata: {},
      });
      expect(stale).toEqual({ type: "stale_epoch" });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS n FROM community_funnel_analytics_event WHERE owner_user_id = 'u_owner'").get(),
      ).toEqual({ n: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("generates all 4 SQL funnel reports with accurate USD-only / multi-currency revenue, --until boundary, and 0-SCAN query plans", async () => {
    const { sqlite, db } = createMigratedDb({ foreignKeys: true });
    try {
      seedUser(sqlite, "u1", "2026-04-20T10:00:00.000Z");
      seedUser(sqlite, "u2", "2026-04-20T11:00:00.000Z");
      seedUser(sqlite, "u3", "2026-04-20T23:59:59.999Z");

      await recordSignupBaseline(db, { userId: "u1", signupMethod: "google", appVersion: "0.1.104", now: "2026-04-20T10:00:00.000Z" });
      await enrichUserAttribution(db, {
        userId: "u1",
        entrySource: "web_landing",
        clientType: "web",
        signupMethod: "google",
        appVersion: "0.1.104",
        firstLandingPage: "/blog/openclaw",
        firstReferrerHost: "chatgpt.com",
        utmSource: "chatgpt",
        utmMedium: "referral",
        utmCampaign: "launch",
        now: "2026-04-20T10:01:00.000Z",
      });
      await recordFirstHumanMessage(db, { userId: "u1", conversationType: "dm", appVersion: "0.1.104", now: "2026-04-20T10:05:00.000Z" });
      await recordFirstCheckout(db, { userId: "u1", planId: "studio", appVersion: "0.1.104", now: "2026-04-20T10:15:00.000Z" });

      sqlite
        .prepare("INSERT INTO community_funnel_analytics_event (id, owner_user_id, event_name, source_id, dedupe_key, created_at) VALUES ('f1', 'u1', 'runtime_connected', 'm1', 'rc:u1', '2026-04-20T10:10:00.000Z'), ('f2', 'u1', 'invited_human_joined', 'inv1', 'ihj:u1', '2026-04-20T10:11:00.000Z')")
        .run();
      sqlite
        .prepare("INSERT INTO billing_purchase_delivery (invoice_id, user_id, status, reason, purchase_type, currency, value_minor, plan_id, claimed_at, finalized_at) VALUES ('in_1', 'u1', 'sent', 'ok', 'initial_subscription', 'usd', 1900, 'studio', '2026-04-20T10:20:00.000Z', '2026-04-20T10:20:01.000Z'), ('in_2', 'u1', 'skipped', 'analytics_consent_denied', 'renewal', 'USD', 1900, 'studio', '2026-04-21T10:20:00.000Z', '2026-04-21T10:20:01.000Z')")
        .run();

      await recordSignupBaseline(db, { userId: "u2", signupMethod: "email", appVersion: "0.1.104", entrySource: "desktop", clientType: "desktop", now: "2026-04-20T11:00:00.000Z" });
      sqlite
        .prepare("INSERT INTO billing_purchase_delivery (invoice_id, user_id, status, reason, purchase_type, currency, value_minor, plan_id, claimed_at, finalized_at) VALUES ('in_jpy', 'u2', 'sent', 'ok', 'initial_subscription', 'jpy', 3000, 'studio', '2026-04-20T11:30:00.000Z', '2026-04-20T11:30:01.000Z')")
        .run();

      await recordSignupBaseline(db, { userId: "u3", signupMethod: "apple", appVersion: "0.1.105", entrySource: "mobile", clientType: "mobile", now: "2026-04-20T23:59:59.999Z" });

      const cliWindow = parseCliArgs(["--since", "2026-04-20", "--until", "2026-04-20"]);
      expect(cliWindow.since).toBe("2026-04-20T00:00:00.000Z");
      expect(cliWindow.until).toBe("2026-04-21T00:00:00.000Z");

      const report = runSqliteReport(sqlite, { since: cliWindow.since, until: cliWindow.until });
      expect(report.byChannel).toEqual([
        {
          entry_source: "desktop",
          client_type: "desktop",
          signups: 1,
          first_human_message: 0,
          activation_pct: 0,
          runtime_connected: 0,
          runtime_pct: 0,
          begin_checkout: 0,
          paid_initial_users: 1,
          paid_pct: 100,
          usd_revenue: 0,
          usd_rpv_signup: 0,
        },
        {
          entry_source: "mobile",
          client_type: "mobile",
          signups: 1,
          first_human_message: 0,
          activation_pct: 0,
          runtime_connected: 0,
          runtime_pct: 0,
          begin_checkout: 0,
          paid_initial_users: 0,
          paid_pct: 0,
          usd_revenue: 0,
          usd_rpv_signup: 0,
        },
        {
          entry_source: "web_landing",
          client_type: "web",
          signups: 1,
          first_human_message: 1,
          activation_pct: 100,
          runtime_connected: 1,
          runtime_pct: 100,
          begin_checkout: 1,
          paid_initial_users: 1,
          paid_pct: 100,
          usd_revenue: 38,
          usd_rpv_signup: 38,
        },
      ]);
      expect(report.byVersion).toHaveLength(2);
      expect(report.topLandingSources[1]).toMatchObject({
        first_landing_page: "/blog/openclaw",
        first_referrer_host: "chatgpt.com",
        utm_source: "chatgpt",
        signups: 1,
        usd_revenue: 38,
      });
      expect(report.revenueByCurrency).toEqual([
        {
          currency: "USD",
          paid_users: 1,
          paid_initial_users: 1,
          paid_invoices: 2,
          revenue_minor: 3800,
          revenue_major: 38,
        },
        {
          currency: "JPY",
          paid_users: 1,
          paid_initial_users: 1,
          paid_invoices: 1,
          revenue_minor: 3000,
          revenue_major: 3000,
        },
      ]);

      const versionFiltered = runSqliteReport(sqlite, { since: cliWindow.since, until: cliWindow.until, version: "0.1.105" });
      expect(versionFiltered.byVersion).toHaveLength(1);
      expect(versionFiltered.byVersion[0]?.app_version).toBe("0.1.105");

      for (const version of [null, "0.1.104"]) {
        const queries = buildFunnelReportQueries({ since: cliWindow.since, until: cliWindow.until, version });
        for (const sqlText of [queries.byChannel, queries.byVersion, queries.topLandingSources, queries.revenueByCurrency]) {
          const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all(...queries.params) as Array<{ detail: string }>;
          const details = plan.map((row) => row.detail);
          expect(details.some((d) => d.includes("SCAN ua") || d.includes("SCAN f") || d.includes("SCAN b"))).toBe(false);
          expect(details.some((d) => d.includes(version ? "idx_user_attribution_version_created" : "idx_user_attribution_created"))).toBe(true);
          expect(details.some((d) => d.includes("idx_billing_purchase_delivery_user_claimed"))).toBe(true);
        }
      }
    } finally {
      sqlite.close();
    }
  });
});
