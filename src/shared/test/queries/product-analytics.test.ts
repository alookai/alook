import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { transitionMachineSessionEpoch } from "../../src/db/queries/community/machine-session-epoch";
import {
  enrichUserAttribution,
  recordProductFunnelEventStatement,
  recordSignupBaseline,
} from "../../src/db/queries/product-analytics";
import { createMigratedDb } from "../helpers/migrated-db";

describe("Product funnel & first-touch attribution D1 ledger", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: true }));
    sqlite
      .prepare("INSERT INTO user (id, name, email, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
      .run("u1", "Alice", "alice@test.local", 0, "2026-12-19T00:00:00.000Z", "2026-12-19T00:00:00.000Z");
    sqlite
      .prepare("INSERT INTO user (id, name, email, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)")
      .run("u_old", "OldUser", "old@test.local", 0, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
    sqlite
      .prepare("INSERT INTO user (id, name, email, isBot, ownerUserId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("bot1", "Helper", "bot1@bot.alook.internal", 1, "u1", "2026-12-19T00:00:00.000Z", "2026-12-19T00:00:00.000Z");
  });

  afterEach(() => sqlite.close());

  it("records signup baseline idempotently and enriches attribution strictly write-once", async () => {
    await recordSignupBaseline(db, {
      userId: "u1",
      signupMethod: "unknown",
      appVersion: "0.1.104",
      now: "2026-12-19T00:00:01.000Z",
    });
    await recordSignupBaseline(db, {
      userId: "u1",
      signupMethod: "google",
      appVersion: "0.1.104",
      now: "2026-12-19T00:00:02.000Z",
    });

    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM user_attribution WHERE user_id = 'u1'").get()).toEqual({ n: 1 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM product_funnel_event WHERE user_id = 'u1' AND event_name = 'sign_up'").get()).toEqual({ n: 1 });

    const enriched = await enrichUserAttribution(db, {
      userId: "u1",
      entrySource: "web_landing",
      clientType: "web",
      signupMethod: "google",
      appVersion: "0.1.104",
      firstLandingPage: "/blog/openclaw-alook",
      firstReferrerHost: "chatgpt.com",
      utmSource: "chatgpt",
      utmMedium: "referral",
      utmCampaign: "organic",
      firstTouchAt: "2026-12-18T12:00:00.000Z",
      now: "2026-12-19T00:01:00.000Z",
    });
    expect(enriched).toEqual({ updated: true });

    const secondAttempt = await enrichUserAttribution(db, {
      userId: "u1",
      entrySource: "web_direct",
      clientType: "desktop",
      signupMethod: "email",
      appVersion: "0.1.105",
      firstLandingPage: "/pricing",
      now: "2026-12-19T00:02:00.000Z",
    });
    expect(secondAttempt).toEqual({ updated: false });

    expect(sqlite.prepare("SELECT entry_source, client_type, signup_method, signup_app_version, first_landing_page, first_referrer_host, utm_source FROM user_attribution WHERE user_id = 'u1'").get()).toEqual({
      entry_source: "web_landing",
      client_type: "web",
      signup_method: "google",
      signup_app_version: "0.1.104",
      first_landing_page: "/blog/openclaw-alook",
      first_referrer_host: "chatgpt.com",
      utm_source: "chatgpt",
    });
  });

  it("rejects attribution enrichment for bots and accounts older than 24h", async () => {
    const botRes = await enrichUserAttribution(db, {
      userId: "bot1",
      entrySource: "web_direct",
      clientType: "web",
      appVersion: "0.1.104",
      now: "2026-12-19T00:05:00.000Z",
    });
    expect(botRes).toEqual({ updated: false });

    const oldRes = await enrichUserAttribution(db, {
      userId: "u_old",
      entrySource: "web_landing",
      clientType: "web",
      appVersion: "0.1.104",
      firstLandingPage: "/",
      now: "2026-12-19T00:05:00.000Z",
    });
    expect(oldRes).toEqual({ updated: false });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM user_attribution").get()).toEqual({ n: 0 });
  });

  it("dedupes funnel events cleanly across all 5 event types and enforces CHECK constraints", async () => {
    await recordProductFunnelEventStatement(db, {
      eventName: "first_human_message",
      userId: "u1",
      appVersion: "0.1.104",
      conversationType: "workbench",
      sourceId: "msg_1",
      dedupeKey: "first_human_message:u1",
      now: "2026-12-19T00:10:00.000Z",
    });
    await recordProductFunnelEventStatement(db, {
      eventName: "first_human_message",
      userId: "u1",
      appVersion: "0.1.105",
      conversationType: "dm",
      sourceId: "msg_2",
      dedupeKey: "first_human_message:u1",
      now: "2026-12-19T00:11:00.000Z",
    });
    await recordProductFunnelEventStatement(db, {
      eventName: "begin_checkout",
      userId: "u1",
      appVersion: "0.1.104",
      planId: "studio",
      currency: "usd",
      valueMinor: 1900,
      sourceId: "cs_1",
      dedupeKey: "begin_checkout:cs_1",
      now: "2026-12-19T00:12:00.000Z",
    });
    await recordProductFunnelEventStatement(db, {
      eventName: "purchase",
      userId: "u1",
      appVersion: "0.1.104",
      planId: "studio",
      purchaseType: "initial_subscription",
      currency: "usd",
      valueMinor: 1900,
      sourceId: "in_1",
      dedupeKey: "purchase:in_1",
      now: "2026-12-19T00:13:00.000Z",
    });
    await recordProductFunnelEventStatement(db, {
      eventName: "purchase",
      userId: "u1",
      appVersion: "0.1.104",
      planId: "studio",
      purchaseType: "initial_subscription",
      currency: "usd",
      valueMinor: 1900,
      sourceId: "in_1",
      dedupeKey: "purchase:in_1",
      now: "2026-12-19T00:14:00.000Z",
    });

    const rows = sqlite
      .prepare("SELECT event_name, conversation_type, plan_id, purchase_type, currency, value_minor, source_id FROM product_funnel_event WHERE user_id = 'u1' ORDER BY created_at")
      .all();
    expect(rows).toEqual([
      { event_name: "first_human_message", conversation_type: "workbench", plan_id: null, purchase_type: null, currency: null, value_minor: null, source_id: "msg_1" },
      { event_name: "begin_checkout", conversation_type: null, plan_id: "studio", purchase_type: null, currency: "USD", value_minor: 1900, source_id: "cs_1" },
      { event_name: "purchase", conversation_type: null, plan_id: "studio", purchase_type: "initial_subscription", currency: "USD", value_minor: 1900, source_id: "in_1" },
    ]);

    expect(() => sqlite.prepare(
      "INSERT INTO user_attribution (user_id, entry_source, client_type, signup_method, signup_app_version, first_landing_page, created_at) VALUES ('u_old', 'web_landing', 'web', 'email', '0.1.104', '/blog?secret=1', '2026-12-19T00:00:00.000Z')",
    ).run()).toThrow();

    expect(() => sqlite.prepare(
      "INSERT INTO product_funnel_event (id, user_id, event_name, app_version, conversation_type, source_id, dedupe_key, created_at) VALUES ('bad1', 'u1', 'sign_up', '0.1.104', 'dm', 'u1', 'bad:1', '2026-12-19T00:00:00.000Z')",
    ).run()).toThrow();

    expect(() => sqlite.prepare(
      "INSERT INTO product_funnel_event (id, user_id, event_name, app_version, plan_id, currency, value_minor, source_id, dedupe_key, created_at) VALUES ('bad2', 'u1', 'purchase', '0.1.104', 'studio', 'USD', 1900, 'in_x', 'bad:2', '2026-12-19T00:00:00.000Z')",
    ).run()).toThrow();
  });

  it("records runtime_connected in product_funnel_event only on first machine ready and cascades on user delete", async () => {
    sqlite.prepare("INSERT INTO community_machine (id, user_id, status, created_at, updated_at) VALUES ('m1', 'u1', 'offline', '2026-12-19T00:00:00.000Z', '2026-12-19T00:00:00.000Z')").run();
    sqlite.prepare("INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at) VALUES ('c1', 'u1', 'm1', 'hash1', 'do-1', '2026-12-19T00:00:00.000Z')").run();

    const epoch = { userId: "u1", machineId: "m1", credentialHash: "hash1" };
    const metadata = { hostname: "mac", platform: "darwin", arch: "arm64", osRelease: "24.0", daemonVersion: "0.1.104", availableRuntimes: [] };

    await transitionMachineSessionEpoch(db, { type: "ready", epoch, metadata, appVersion: "0.1.104" });
    await transitionMachineSessionEpoch(db, { type: "ready", epoch, metadata, appVersion: "0.1.105" });

    expect(sqlite.prepare("SELECT app_version, source_id, dedupe_key FROM product_funnel_event WHERE user_id = 'u1' AND event_name = 'runtime_connected'").all()).toEqual([
      { app_version: "0.1.104", source_id: "m1", dedupe_key: "runtime_connected:u1" },
    ]);

    await recordSignupBaseline(db, { userId: "u1", signupMethod: "email", appVersion: "0.1.104" });
    sqlite.prepare("DELETE FROM user WHERE id = 'bot1'").run();
    sqlite.prepare("DELETE FROM user WHERE id = 'u1'").run();

    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM user_attribution WHERE user_id = 'u1'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM product_funnel_event WHERE user_id = 'u1'").get()).toEqual({ n: 0 });
  });
});
