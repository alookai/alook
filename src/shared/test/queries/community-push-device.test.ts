import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as coreSchema from "../../src/db/schema";
import * as communitySchema from "../../src/db/community-schema";
import type { Database } from "../../src/db";
import {
  DIRECT_REPLY_TOKEN_TTL_MS,
  PUSH_CAPABILITY_DIRECT_REPLY_ANDROID,
  PUSH_CAPABILITY_LIVE_ACTIVITY_IOS,
  PUSH_CAPABILITY_LIVE_UPDATES_ANDROID,
  PUSH_CAPABILITY_RICH_IOS,
  authenticateDirectReplyDevice,
  clearPushDeviceDirectReplyTokenHash,
  clearPushDeviceLiveActivityPushToken,
  clearUserDirectReplyTokenHashes,
  decodePushDeviceCapabilities,
  disablePushDevice,
  encodePushDeviceCapabilities,
  hasPushDeviceCapability,
  listActivePushDevices,
  listActivePushTargetsForUsers,
  registerPushDevice,
  setPushDeviceDirectReplyTokenHash,
  updatePushDeviceLiveActivityTokens,
  type RegisterPushDeviceInput,
} from "../../src/db/queries/community/push-device";
import { createMigratedDb } from "../helpers/migrated-db";

const schema = { ...coreSchema, ...communitySchema };

describe("community push device queries", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    sqlite = new Sqlite(":memory:");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec("CREATE TABLE user (id TEXT PRIMARY KEY NOT NULL)");
    sqlite.exec(`
      CREATE TABLE community_push_device (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
        installation_id TEXT NOT NULL UNIQUE,
        platform TEXT NOT NULL,
        provider_environment TEXT NOT NULL,
        provider_token_encrypted TEXT NOT NULL,
        provider_token_hash TEXT NOT NULL,
        app_version TEXT,
        capabilities INTEGER NOT NULL DEFAULT 0,
        live_activity_start_token_encrypted TEXT,
        live_activity_push_token_encrypted TEXT,
        live_activity_updated_at TEXT,
        direct_reply_token_hash TEXT,
        direct_reply_token_issued_at TEXT,
        last_seen_at TEXT NOT NULL,
        disabled_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    sqlite.prepare("INSERT INTO user (id) VALUES (?), (?)").run("user-a", "user-b");
    db = drizzle(sqlite, { schema }) as unknown as Database;
  });

  afterEach(() => {
    vi.useRealTimers();
    sqlite.close();
  });

  function registration(
    overrides: Partial<RegisterPushDeviceInput> = {},
  ): RegisterPushDeviceInput {
    return {
      userId: "user-a",
      installationId: "installation-1",
      platform: "ios",
      providerEnvironment: "sandbox",
      providerTokenEncrypted: "fake-ciphertext-1",
      providerTokenHash: "a".repeat(64),
      appVersion: "1.0.0",
      now: "2026-09-12T00:00:00.000Z",
      ...overrides,
    };
  }

  function storedRow(): Record<string, unknown> {
    return sqlite.prepare(
      "SELECT * FROM community_push_device WHERE installation_id = ?",
    ).get("installation-1") as Record<string, unknown>;
  }

  it("declares the user cascade and applies timestamp defaults", async () => {
    const userForeignKey = getTableConfig(communitySchema.communityPushDevice)
      .foreignKeys[0]!;
    expect(userForeignKey.reference()).toMatchObject({
      columns: [{ name: "user_id" }],
      foreignColumns: [{ name: "id" }],
    });
    expect(userForeignKey.onDelete).toBe("cascade");

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T04:05:06.000Z"));
    await db.insert(communitySchema.communityPushDevice).values({
      userId: "user-a",
      installationId: "installation-1",
      platform: "ios",
      providerEnvironment: "sandbox",
      providerTokenEncrypted: "fake-ciphertext-1",
      providerTokenHash: "a".repeat(64),
    });

    expect(storedRow()).toMatchObject({
      last_seen_at: "2026-09-12T04:05:06.000Z",
      created_at: "2026-09-12T04:05:06.000Z",
      updated_at: "2026-09-12T04:05:06.000Z",
    });
  });

  it("inserts, replays idempotently, and refreshes same-account metadata", async () => {
    const first = await registerPushDevice(db, registration());
    expect(first).toEqual({
      ok: true,
      device: {
        installationId: "installation-1",
        platform: "ios",
        providerEnvironment: "sandbox",
        appVersion: "1.0.0",
        capabilities: 0,
        lastSeenAt: "2026-09-12T00:00:00.000Z",
        disabledAt: null,
      },
    });
    expect(Object.keys(first.ok ? first.device : {})).not.toEqual(expect.arrayContaining([
      "userId",
      "providerTokenEncrypted",
      "providerTokenHash",
    ]));

    const originalId = storedRow().id;
    await registerPushDevice(db, registration({
      platform: "android",
      providerEnvironment: "production",
      providerTokenEncrypted: "fake-ciphertext-2",
      providerTokenHash: "b".repeat(64),
      appVersion: "2.0.0",
      now: "2026-09-12T01:00:00.000Z",
    }));

    expect(storedRow()).toMatchObject({
      id: originalId,
      user_id: "user-a",
      platform: "android",
      provider_environment: "production",
      provider_token_encrypted: "fake-ciphertext-2",
      provider_token_hash: "b".repeat(64),
      app_version: "2.0.0",
      last_seen_at: "2026-09-12T01:00:00.000Z",
      created_at: "2026-09-12T00:00:00.000Z",
      updated_at: "2026-09-12T01:00:00.000Z",
    });
    expect(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM community_push_device",
    ).get()).toEqual({ count: 1 });
  });

  it("permits cross-account transfer only with current or previous token proof", async () => {
    await registerPushDevice(db, registration());

    await expect(registerPushDevice(db, registration({
      userId: "user-b",
      providerTokenEncrypted: "fake-current-proof-ciphertext",
    }))).resolves.toMatchObject({ ok: true });
    expect(storedRow()).toMatchObject({ user_id: "user-b" });

    await registerPushDevice(db, registration({
      userId: "user-b",
      providerTokenEncrypted: "fake-rotated-ciphertext",
      providerTokenHash: "b".repeat(64),
    }));
    await expect(registerPushDevice(db, registration({
      userId: "user-a",
      providerTokenEncrypted: "fake-new-account-ciphertext",
      providerTokenHash: "c".repeat(64),
      previousProviderTokenHash: "b".repeat(64),
    }))).resolves.toMatchObject({ ok: true });
    expect(storedRow()).toMatchObject({
      user_id: "user-a",
      provider_token_hash: "c".repeat(64),
    });
  });

  it("rejects an installation-id-only hijack without changing the row", async () => {
    await registerPushDevice(db, registration());
    const before = storedRow();

    await expect(registerPushDevice(db, registration({
      userId: "user-b",
      providerTokenEncrypted: "fake-attacker-ciphertext",
      providerTokenHash: "d".repeat(64),
      appVersion: "9.9.9",
      now: "2026-09-12T02:00:00.000Z",
    }))).resolves.toEqual({ ok: false, reason: "ownership-conflict" });

    expect(storedRow()).toEqual(before);
  });

  it("soft-disables only the owner and reactivates on registration", async () => {
    await registerPushDevice(db, registration());

    await expect(disablePushDevice(db, {
      userId: "user-b",
      installationId: "installation-1",
      now: "2026-09-12T01:00:00.000Z",
    })).resolves.toBe(false);
    await expect(disablePushDevice(db, {
      userId: "user-a",
      installationId: "missing-installation",
      now: "2026-09-12T01:00:00.000Z",
    })).resolves.toBe(false);
    await expect(disablePushDevice(db, {
      userId: "user-a",
      installationId: "installation-1",
      now: "2026-09-12T01:00:00.000Z",
    })).resolves.toBe(true);
    await expect(disablePushDevice(db, {
      userId: "user-a",
      installationId: "installation-1",
      now: "2026-09-12T02:00:00.000Z",
    })).resolves.toBe(false);
    expect(storedRow()).toMatchObject({
      disabled_at: "2026-09-12T01:00:00.000Z",
      updated_at: "2026-09-12T01:00:00.000Z",
    });

    await expect(registerPushDevice(db, registration({
      now: "2026-09-12T03:00:00.000Z",
    }))).resolves.toMatchObject({
      ok: true,
      device: { disabledAt: null },
    });
    expect(storedRow()).toMatchObject({ disabled_at: null });
  });

  it("allows cross-account soft-disable only with matching current or previous token hash proof", async () => {
    await registerPushDevice(db, registration());

    // Wrong token proof from another user must not disable
    await expect(disablePushDevice(db, {
      userId: "user-b",
      installationId: "installation-1",
      providerTokenHash: "f".repeat(64),
      now: "2026-09-12T01:00:00.000Z",
    })).resolves.toBe(false);
    expect(storedRow().disabled_at).toBeNull();

    // Matching current token proof disables user-a's abandoned row
    await expect(disablePushDevice(db, {
      userId: "user-b",
      installationId: "installation-1",
      providerTokenHash: "a".repeat(64),
      now: "2026-09-12T01:05:00.000Z",
    })).resolves.toBe(true);
    expect(storedRow().disabled_at).toBe("2026-09-12T01:05:00.000Z");

    // Re-register under user-a, then disable via previousProviderTokenHash proof from user-b
    await registerPushDevice(db, registration({ now: "2026-09-12T02:00:00.000Z" }));
    expect(storedRow().disabled_at).toBeNull();
    await expect(disablePushDevice(db, {
      userId: "user-b",
      installationId: "installation-1",
      providerTokenHash: "e".repeat(64),
      previousProviderTokenHash: "a".repeat(64),
      now: "2026-09-12T02:05:00.000Z",
    })).resolves.toBe(true);
    expect(storedRow().disabled_at).toBe("2026-09-12T02:05:00.000Z");
  });

  it("returns every active device for one user without plaintext token fields", async () => {
    await registerPushDevice(db, registration());
    await registerPushDevice(db, registration({
      installationId: "installation-2",
      platform: "android",
      providerEnvironment: "production",
      providerTokenEncrypted: "fake-ciphertext-2",
      providerTokenHash: "b".repeat(64),
      now: "2026-09-12T01:00:00.000Z",
    }));
    await registerPushDevice(db, registration({
      userId: "user-b",
      installationId: "installation-3",
      providerTokenEncrypted: "fake-ciphertext-3",
      providerTokenHash: "c".repeat(64),
    }));
    await disablePushDevice(db, {
      userId: "user-a",
      installationId: "installation-2",
      now: "2026-09-12T02:00:00.000Z",
    });

    const devices = await listActivePushDevices(db, "user-a");

    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({
      installationId: "installation-1",
      platform: "ios",
      providerEnvironment: "sandbox",
      providerTokenEncrypted: "fake-ciphertext-1",
    });
    expect(devices[0]).not.toHaveProperty("providerTokenHash");
    expect(devices[0]).not.toHaveProperty("userId");
  });

  it("pre-filters active human push targets across users while excluding bots, deleted users, and disabled devices", async () => {
    const migrated = createMigratedDb();
    try {
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, deletedAt) VALUES
          ('human_active', 'HumanActive', 'ha@push.test', '0001', 0, NULL),
          ('human_disabled', 'HumanDisabled', 'hd@push.test', '0002', 0, NULL),
          ('human_nodevice', 'HumanNoDev', 'hn@push.test', '0003', 0, NULL),
          ('human_deleted', 'HumanDeleted', 'hdel@push.test', '0004', 0, '2026-09-01T00:00:00Z'),
          ('bot_active', 'BotActive', 'bot@push.test', '0005', 1, NULL);
        INSERT INTO community_push_device (id, user_id, installation_id, platform, provider_environment, provider_token_encrypted, provider_token_hash, last_seen_at, disabled_at, created_at, updated_at) VALUES
          ('d1', 'human_active', 'inst_1', 'ios', 'production', 'enc1', '1111111111111111111111111111111111111111111111111111111111111111', '2026-09-01T00:00:00Z', NULL, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          ('d2', 'human_active', 'inst_2', 'android', 'production', 'enc2', '2222222222222222222222222222222222222222222222222222222222222222', '2026-09-01T00:00:00Z', NULL, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          ('d3', 'human_disabled', 'inst_3', 'ios', 'production', 'enc3', '3333333333333333333333333333333333333333333333333333333333333333', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z', '2026-09-01T00:00:00Z', '2026-09-02T00:00:00Z'),
          ('d4', 'human_deleted', 'inst_4', 'ios', 'production', 'enc4', '4444444444444444444444444444444444444444444444444444444444444444', '2026-09-01T00:00:00Z', NULL, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          ('d5', 'bot_active', 'inst_5', 'ios', 'production', 'enc5', '5555555555555555555555555555555555555555555555555555555555555555', '2026-09-01T00:00:00Z', NULL, '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z');
      `);

      const targets = await listActivePushTargetsForUsers(migrated.db, [
        "human_active",
        "human_disabled",
        "human_nodevice",
        "human_deleted",
        "bot_active",
      ]);
      expect(targets.sort((a, b) => a.installationId.localeCompare(b.installationId))).toEqual([
        { userId: "human_active", installationId: "inst_1" },
        { userId: "human_active", installationId: "inst_2" },
      ]);
    } finally {
      migrated.sqlite.close();
    }
  });

  it("deduplicates identical providerTokenHash for the same user and caps active devices at 16 LRU", async () => {
    const migrated = createMigratedDb();
    try {
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, deletedAt) VALUES
          ('user_cap', 'CapUser', 'cap@push.test', '0010', 0, NULL);
      `);
      const sharedHash = "f".repeat(64);
      await registerPushDevice(migrated.db, registration({
        userId: "user_cap",
        installationId: "inst-dup-old",
        providerTokenHash: sharedHash,
        now: "2026-09-12T00:00:00.000Z",
      }));
      await registerPushDevice(migrated.db, registration({
        userId: "user_cap",
        installationId: "inst-dup-new",
        providerTokenHash: sharedHash,
        now: "2026-09-12T00:01:00.000Z",
      }));
      expect((await listActivePushDevices(migrated.db, "user_cap")).map((d) => d.installationId)).toEqual([
        "inst-dup-new",
      ]);

      for (let i = 0; i < 20; i += 1) {
        const res = await registerPushDevice(migrated.db, registration({
          userId: "user_cap",
          installationId: `inst-cap-${String(i).padStart(2, "0")}`,
          providerTokenHash: `${i.toString(16).padStart(2, "0")}`.repeat(32),
          now: `2026-09-12T01:${String(i).padStart(2, "0")}:00.000Z`,
        }));
        expect(res.ok).toBe(true);
      }

      const active = await listActivePushDevices(migrated.db, "user_cap");
      expect(active).toHaveLength(16);
      const ids = active.map((d) => d.installationId).sort();
      expect(ids[0]).toBe("inst-cap-04");
      expect(ids[ids.length - 1]).toBe("inst-cap-19");
    } finally {
      migrated.sqlite.close();
    }
  });

  it("encodes/decodes capability bitmasks and manages Live Activity & Direct Reply tokens fail-closed", async () => {
    const mask = encodePushDeviceCapabilities([
      "rich_ios",
      "live_activity_ios",
      "direct_reply_android",
      "live_updates_android",
    ]);
    expect(mask).toBe(
      PUSH_CAPABILITY_RICH_IOS
      | PUSH_CAPABILITY_LIVE_ACTIVITY_IOS
      | PUSH_CAPABILITY_DIRECT_REPLY_ANDROID
      | PUSH_CAPABILITY_LIVE_UPDATES_ANDROID,
    );
    expect(decodePushDeviceCapabilities(mask)).toEqual([
      "rich_ios",
      "direct_reply_android",
      "live_activity_ios",
      "live_updates_android",
    ]);
    expect(encodePushDeviceCapabilities([])).toBe(0);
    expect(decodePushDeviceCapabilities(-5)).toEqual([]);
    expect(hasPushDeviceCapability(mask, PUSH_CAPABILITY_RICH_IOS)).toBe(true);
    expect(hasPushDeviceCapability(0, PUSH_CAPABILITY_RICH_IOS)).toBe(false);

    const migrated = createMigratedDb();
    try {
      migrated.sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, deletedAt) VALUES
          ('u_human', 'Human', 'h@test', '0001', 0, NULL),
          ('u_other', 'Other', 'o@test', '0002', 0, NULL),
          ('u_deleted', 'Deleted', 'd@test', '0003', 0, '2026-09-01T00:00:00Z'),
          ('u_bot', 'Bot', 'b@test', '0004', 1, NULL);
      `);
      const iosCaps = encodePushDeviceCapabilities(["rich_ios", "live_activity_ios"]);
      const reg = await registerPushDevice(migrated.db, registration({
        userId: "u_human",
        installationId: "inst-ios",
        capabilities: iosCaps,
      }));
      expect(reg).toMatchObject({ ok: true, device: { capabilities: iosCaps } });

      expect(await updatePushDeviceLiveActivityTokens(migrated.db, {
        userId: "u_human",
        installationId: "inst-ios",
        now: "2026-09-12T00:05:00.000Z",
      })).toBe(false);
      expect(await updatePushDeviceLiveActivityTokens(migrated.db, {
        userId: "u_other",
        installationId: "inst-ios",
        startTokenEncrypted: "enc-start",
        now: "2026-09-12T00:05:00.000Z",
      })).toBe(false);
      expect(await updatePushDeviceLiveActivityTokens(migrated.db, {
        userId: "u_human",
        installationId: "inst-ios",
        startTokenEncrypted: "enc-start",
        pushTokenEncrypted: "enc-live-push",
        now: "2026-09-12T00:05:00.000Z",
      })).toBe(true);

      const replyHash = "e".repeat(64);
      expect(await setPushDeviceDirectReplyTokenHash(migrated.db, {
        userId: "u_human",
        installationId: "inst-ios",
        tokenHash: "not-a-sha256",
        now: "2026-09-12T00:06:00.000Z",
      })).toBe(false);
      expect(await setPushDeviceDirectReplyTokenHash(migrated.db, {
        userId: "u_human",
        installationId: "inst-ios",
        tokenHash: replyHash,
        now: "2026-09-12T00:06:00.000Z",
      })).toBe(true);

      // Same-owner re-registration preserves aux tokens.
      await registerPushDevice(migrated.db, registration({
        userId: "u_human",
        installationId: "inst-ios",
        capabilities: iosCaps,
        now: "2026-09-12T00:07:00.000Z",
      }));
      const activeSameOwner = await listActivePushDevices(migrated.db, "u_human");
      expect(activeSameOwner[0]).toMatchObject({
        capabilities: iosCaps,
        liveActivityStartTokenEncrypted: "enc-start",
        liveActivityPushTokenEncrypted: "enc-live-push",
      });

      // Authenticate Direct Reply succeeds within TTL and fails closed on expired/invalid cases.
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: replyHash,
        now: "2026-09-12T00:07:00.000Z",
      })).resolves.toEqual({ userId: "u_human", installationId: "inst-ios", platform: "ios" });
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: replyHash,
        now: new Date(Date.parse("2026-09-12T00:06:00.000Z") + DIRECT_REPLY_TOKEN_TTL_MS).toISOString(),
      })).resolves.toEqual({ userId: "u_human", installationId: "inst-ios", platform: "ios" });
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: replyHash,
        now: new Date(Date.parse("2026-09-12T00:06:00.000Z") + DIRECT_REPLY_TOKEN_TTL_MS + 1).toISOString(),
      })).resolves.toBeNull();
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: replyHash,
        now: "not-a-date",
      })).resolves.toBeNull();
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: "f".repeat(64),
        now: "2026-09-12T00:07:00.000Z",
      })).resolves.toBeNull();
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "",
        tokenHash: replyHash,
        now: "2026-09-12T00:07:00.000Z",
      })).resolves.toBeNull();

      // Clear active Live Activity push token while keeping push-to-start token.
      expect(await clearPushDeviceLiveActivityPushToken(migrated.db, {
        userId: "u_human",
        installationId: "inst-ios",
        now: "2026-09-12T00:08:00.000Z",
      })).toBe(true);
      expect((await listActivePushDevices(migrated.db, "u_human"))[0]).toMatchObject({
        liveActivityStartTokenEncrypted: "enc-start",
        liveActivityPushTokenEncrypted: null,
      });

      // Cross-account transfer with token proof atomically wipes aux tokens.
      await registerPushDevice(migrated.db, registration({
        userId: "u_other",
        installationId: "inst-ios",
        now: "2026-09-12T00:09:00.000Z",
      }));
      expect((await listActivePushDevices(migrated.db, "u_other"))[0]).toMatchObject({
        liveActivityStartTokenEncrypted: null,
        liveActivityPushTokenEncrypted: null,
      });
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: replyHash,
        now: "2026-09-12T00:10:00.000Z",
      })).resolves.toBeNull();

      // Direct Reply auth rejects bots, soft-deleted users, and disabled devices.
      for (const [uid, inst, h] of [
        ["u_deleted", "inst-del", "1".repeat(64)],
        ["u_bot", "inst-bot", "2".repeat(64)],
      ] as const) {
        await registerPushDevice(migrated.db, registration({
          userId: uid,
          installationId: inst,
          providerTokenHash: h,
        }));
        await setPushDeviceDirectReplyTokenHash(migrated.db, {
          userId: uid,
          installationId: inst,
          tokenHash: h,
          now: "2026-09-12T00:10:00.000Z",
        });
        await expect(authenticateDirectReplyDevice(migrated.db, {
          installationId: inst,
          tokenHash: h,
          now: "2026-09-12T00:11:00.000Z",
        })).resolves.toBeNull();
      }

      // Clear & disable wipe Direct Reply token cleanly.
      const otherHash = "9".repeat(64);
      await setPushDeviceDirectReplyTokenHash(migrated.db, {
        userId: "u_other",
        installationId: "inst-ios",
        tokenHash: otherHash,
        now: "2026-09-12T00:11:00.000Z",
      });
      expect(await clearPushDeviceDirectReplyTokenHash(migrated.db, {
        userId: "u_other",
        installationId: "inst-ios",
        now: "2026-09-12T00:12:00.000Z",
      })).toBe(true);
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-ios",
        tokenHash: otherHash,
        now: "2026-09-12T00:13:00.000Z",
      })).resolves.toBeNull();

      await setPushDeviceDirectReplyTokenHash(migrated.db, {
        userId: "u_other",
        installationId: "inst-ios",
        tokenHash: otherHash,
        now: "2026-09-12T00:13:00.000Z",
      });
      await disablePushDevice(migrated.db, {
        userId: "u_other",
        installationId: "inst-ios",
        now: "2026-09-12T00:14:00.000Z",
      });
      const disabledRow = migrated.sqlite.prepare(
        "SELECT direct_reply_token_hash, live_activity_start_token_encrypted, disabled_at FROM community_push_device WHERE installation_id = 'inst-ios'",
      ).get();
      expect(disabledRow).toEqual({
        direct_reply_token_hash: null,
        live_activity_start_token_encrypted: null,
        disabled_at: "2026-09-12T00:14:00.000Z",
      });

      // clearUserDirectReplyTokenHashes wipes active user tokens (with optional self-exclusion)
      const h1 = "3".repeat(64);
      const h2 = "4".repeat(64);
      const hOther = "5".repeat(64);
      for (const [uid, inst, h] of [
        ["u_human", "inst-and-1", h1],
        ["u_human", "inst-and-2", h2],
        ["u_other", "inst-and-other", hOther],
      ] as const) {
        await registerPushDevice(migrated.db, registration({
          userId: uid,
          installationId: inst,
          platform: "android",
          providerEnvironment: "production",
          providerTokenHash: h,
          now: "2026-09-12T01:00:00.000Z",
        }));
        await setPushDeviceDirectReplyTokenHash(migrated.db, {
          userId: uid,
          installationId: inst,
          tokenHash: h,
          now: "2026-09-12T01:00:00.000Z",
        });
      }
      expect(await clearUserDirectReplyTokenHashes(migrated.db, {
        userId: "u_human",
        excludeInstallationId: "inst-and-1",
        now: "2026-09-12T01:05:00.000Z",
      })).toBe(1);
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-and-1",
        tokenHash: h1,
        now: "2026-09-12T01:06:00.000Z",
      })).resolves.toEqual({ userId: "u_human", installationId: "inst-and-1", platform: "android" });
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-and-2",
        tokenHash: h2,
        now: "2026-09-12T01:06:00.000Z",
      })).resolves.toBeNull();
      expect(await clearUserDirectReplyTokenHashes(migrated.db, {
        userId: "u_human",
        now: "2026-09-12T01:07:00.000Z",
      })).toBe(1);
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-and-1",
        tokenHash: h1,
        now: "2026-09-12T01:08:00.000Z",
      })).resolves.toBeNull();
      // Other user's token remains intact.
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-and-other",
        tokenHash: hOther,
        now: "2026-09-12T01:08:00.000Z",
      })).resolves.toEqual({ userId: "u_other", installationId: "inst-and-other", platform: "android" });
      // NULL issued_at fails closed.
      migrated.sqlite.prepare(
        "UPDATE community_push_device SET direct_reply_token_issued_at = NULL WHERE installation_id = 'inst-and-other'",
      ).run();
      await expect(authenticateDirectReplyDevice(migrated.db, {
        installationId: "inst-and-other",
        tokenHash: hOther,
        now: "2026-09-12T01:08:00.000Z",
      })).resolves.toBeNull();
    } finally {
      migrated.sqlite.close();
    }
  });
});
