import { describe, expect, it } from "vitest";
import * as machineQueries from "../../src/db/queries/community/machine";
import * as botQueries from "../../src/db/queries/community/bot";
import { BOT_ACTIVITY_PRESETS, RUNNING_PRESETS } from "../../src/community/bot-activity-presets";
import { createMigratedDb } from "../helpers/migrated-db";

const openMigratedSqlite = () => createMigratedDb();

describe("bot typing & running SSOT SQLite queries (real migrations)", () => {
  it("clearBotActivityPresetsOnDisconnect clears system presets to null/null and preserves custom owner statuses", async () => {
    const { sqlite, db } = openMigratedSqlite();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, discriminator, email, emailVerified, isBot, createdAt, updatedAt) VALUES
          ('owner_1', 'Owner', '0001', 'owner@test.local', 1, 0, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_run', 'Run', '1001', 'run@test.local', 1, 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_idle', 'Idle', '1002', 'idle@test.local', 1, 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_custom', 'Custom', '1003', 'custom@test.local', 1, 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_null', 'Null', '1004', 'null@test.local', 1, 1, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z');
        INSERT INTO community_machine (id, user_id, hostname, display_name, status, created_at, updated_at) VALUES
          ('mach_1', 'owner_1', 'host', 'host', 'offline', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z');
        INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
          ('bot_run', 'mach_1', 'codex', 1, '2026-12-11T00:00:00Z'),
          ('bot_idle', 'mach_1', 'codex', 1, '2026-12-11T00:00:00Z'),
          ('bot_custom', 'mach_1', 'codex', 1, '2026-12-11T00:00:00Z'),
          ('bot_null', 'mach_1', 'codex', 1, '2026-12-11T00:00:00Z');
        INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
          ('bot_run', '', '${RUNNING_PRESETS[0]!.emoji}', '${RUNNING_PRESETS[0]!.text}'),
          ('bot_idle', '', '${BOT_ACTIVITY_PRESETS.idle.emoji}', '${BOT_ACTIVITY_PRESETS.idle.text}'),
          ('bot_custom', '', '🎧', 'Vibing'),
          ('bot_null', '', NULL, NULL);
      `);

      const cleared = await machineQueries.clearBotActivityPresetsOnDisconnect(db, "mach_1");
      expect(cleared.map((r) => r.botUserId).sort()).toEqual(["bot_idle", "bot_run"]);
      expect(cleared.every((r) => r.statusEmoji === null && r.statusText === null)).toBe(true);

      const rows = sqlite
        .prepare("SELECT user_id, status_emoji, status_text FROM community_user_profile ORDER BY user_id")
        .all() as Array<{ user_id: string; status_emoji: string | null; status_text: string | null }>;
      expect(rows).toEqual([
        { user_id: "bot_custom", status_emoji: "🎧", status_text: "Vibing" },
        { user_id: "bot_idle", status_emoji: null, status_text: null },
        { user_id: "bot_null", status_emoji: null, status_text: null },
        { user_id: "bot_run", status_emoji: null, status_text: null },
      ]);

      // Repeating disconnect cleanup is a strict no-op.
      expect(await machineQueries.clearBotActivityPresetsOnDisconnect(db, "mach_1")).toEqual([]);

      // If the machine flipped back to 'online' (fast reconnect / credential rotation), disconnect cleanup refuses to wipe running presets.
      sqlite.exec(`
        UPDATE community_machine SET status = 'online' WHERE id = 'mach_1';
        UPDATE community_user_profile
        SET status_emoji = '${RUNNING_PRESETS[0]!.emoji}', status_text = '${RUNNING_PRESETS[0]!.text}'
        WHERE user_id = 'bot_run';
      `);
      expect(await machineQueries.clearBotActivityPresetsOnDisconnect(db, "mach_1")).toEqual([]);
      const stillRunning = sqlite
        .prepare("SELECT status_emoji, status_text FROM community_user_profile WHERE user_id = 'bot_run'")
        .get() as { status_emoji: string | null; status_text: string | null };
      expect(stillRunning).toEqual({
        status_emoji: RUNNING_PRESETS[0]!.emoji,
        status_text: RUNNING_PRESETS[0]!.text,
      });
    } finally {
      sqlite.close();
    }
  });

  it("listServerBotPresenceAndStatuses and getBotPresenceStates return online presence and active presets only", async () => {
    const { sqlite, db } = openMigratedSqlite();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, discriminator, email, emailVerified, isBot, ownerUserId, createdAt, updatedAt) VALUES
          ('owner_1', 'Owner', '0001', 'owner@test.local', 1, 0, NULL, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('owner_2', 'Owner2', '0002', 'owner2@test.local', 1, 0, NULL, '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_on_run', 'OnRun', '2001', 'onrun@test.local', 1, 1, 'owner_1', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_on_idle', 'OnIdle', '2002', 'onidle@test.local', 1, 1, 'owner_1', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('bot_off_run', 'OffRun', '2003', 'offrun@test.local', 1, 1, 'owner_2', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z');
        INSERT INTO community_machine (id, user_id, hostname, display_name, status, created_at, updated_at) VALUES
          ('m_on', 'owner_1', 'h1', 'h1', 'online', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z'),
          ('m_off', 'owner_2', 'h2', 'h2', 'offline', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z');
        INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
          ('bot_on_run', 'm_on', 'codex', 1, '2026-12-11T00:00:00Z'),
          ('bot_on_idle', 'm_on', 'codex', 1, '2026-12-11T00:00:00Z'),
          ('bot_off_run', 'm_off', 'codex', 1, '2026-12-11T00:00:00Z');
        INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
          ('bot_on_run', '', '${RUNNING_PRESETS[0]!.emoji}', '${RUNNING_PRESETS[0]!.text}'),
          ('bot_on_idle', '', '${BOT_ACTIVITY_PRESETS.idle.emoji}', '${BOT_ACTIVITY_PRESETS.idle.text}'),
          ('bot_off_run', '', '${RUNNING_PRESETS[0]!.emoji}', '${RUNNING_PRESETS[0]!.text}');
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_1', 'Demo', '0001', 'owner_1', '2026-12-11T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_0', 'srv_1', 'owner_1', 'owner', '2026-12-11T00:00:00Z'),
          ('sm_1', 'srv_1', 'bot_on_run', 'member', '2026-12-11T00:00:00Z'),
          ('sm_2', 'srv_1', 'bot_on_idle', 'member', '2026-12-11T00:00:00Z'),
          ('sm_3', 'srv_1', 'bot_off_run', 'member', '2026-12-11T00:00:00Z');
      `);

      const hiddenServerState = await machineQueries.listServerBotPresenceAndStatuses(db, "srv_1");
      expect(hiddenServerState.botUserIds.sort()).toEqual(["bot_off_run", "bot_on_idle", "bot_on_run"]);
      expect(hiddenServerState.visibleBotUserIds).toEqual([]);
      expect(hiddenServerState.onlineBotUserIds.sort()).toEqual(["bot_on_idle", "bot_on_run"]);
      expect(hiddenServerState.botStatuses).toEqual([]);

      sqlite.exec(
        `UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv_1' AND user_id IN ('owner_1', 'bot_on_run', 'bot_on_idle');`,
      );
      const serverState = await machineQueries.listServerBotPresenceAndStatuses(db, "srv_1");
      expect(serverState.botUserIds.sort()).toEqual(["bot_off_run", "bot_on_idle", "bot_on_run"]);
      expect(serverState.visibleBotUserIds.sort()).toEqual(["bot_on_idle", "bot_on_run"]);
      expect(serverState.onlineBotUserIds.sort()).toEqual(["bot_on_idle", "bot_on_run"]);
      expect(serverState.botStatuses).toEqual([
        { userId: "bot_on_run", statusEmoji: RUNNING_PRESETS[0]!.emoji, statusText: RUNNING_PRESETS[0]!.text },
      ]);

      const directState = await machineQueries.getBotPresenceStates(db, [
        "owner_1", "bot_on_run", "bot_on_idle", "bot_off_run",
      ]);
      expect([...directState.botUserIds].sort()).toEqual(["bot_off_run", "bot_on_idle", "bot_on_run"]);
      expect([...directState.onlineBotUserIds].sort()).toEqual(["bot_on_idle", "bot_on_run"]);
      expect(directState.botStatuses).toEqual([
        { userId: "bot_on_run", statusEmoji: RUNNING_PRESETS[0]!.emoji, statusText: RUNNING_PRESETS[0]!.text },
      ]);

      const ownedBots = await botQueries.listBotsForOwner(db, "owner_1");
      const runBot = ownedBots.find((b) => b.id === "bot_on_run");
      expect(runBot?.statusEmoji).toBe(RUNNING_PRESETS[0]!.emoji);
      expect(runBot?.statusText).toBe(RUNNING_PRESETS[0]!.text);

      // Deactivated owned bot still appears in listOwnedBotIds so direct snapshots can clear stale status.
      sqlite.exec(`
        INSERT INTO user (id, name, discriminator, email, emailVerified, isBot, ownerUserId, createdAt, updatedAt) VALUES
          ('bot_inactive', 'Inactive', '2004', 'inactive@test.local', 1, 1, 'owner_1', '2026-12-11T00:00:00Z', '2026-12-11T00:00:00Z');
        INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
          ('bot_inactive', 'm_on', 'codex', 0, '2026-12-11T00:00:00Z');
      `);
      const ownedIds = await machineQueries.listOwnedBotIds(db, "owner_1");
      expect(ownedIds.sort()).toEqual(["bot_inactive", "bot_on_idle", "bot_on_run"]);
    } finally {
      sqlite.close();
    }
  });

  it("setBotActive(false) clears bot activity presets while preserving custom statuses", async () => {
    const { sqlite, db } = openMigratedSqlite();
    try {
      const ts = "2026-12-28T00:00:00Z";
      sqlite.exec(`
        INSERT INTO user (
          id, name, discriminator, email, emailVerified, isBot, ownerUserId, createdAt, updatedAt
        ) VALUES
          ('owner_1', 'Owner', '0001', 'owner@test.local', 1, 0, NULL, '${ts}', '${ts}'),
          ('bot_preset', 'Preset', '3001', 'preset@test.local', 1, 1, 'owner_1', '${ts}', '${ts}'),
          ('bot_custom', 'Custom', '3002', 'custom@test.local', 1, 1, 'owner_1', '${ts}', '${ts}'),
          ('bot_still_on', 'StillOn', '3003', 'stillon@test.local', 1, 1, 'owner_1', '${ts}', '${ts}');
        INSERT INTO community_machine (id, user_id, hostname, display_name, status, created_at, updated_at) VALUES
          ('mach_1', 'owner_1', 'host', 'host', 'online', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
        INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
          ('bot_preset', 'mach_1', 'codex', 1, '2026-12-28T00:00:00Z'),
          ('bot_custom', 'mach_1', 'codex', 1, '2026-12-28T00:00:00Z'),
          ('bot_still_on', 'mach_1', 'codex', 1, '2026-12-28T00:00:00Z');
        INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text) VALUES
          ('bot_preset', '', '${RUNNING_PRESETS[0]!.emoji}', '${RUNNING_PRESETS[0]!.text}'),
          ('bot_custom', '', '🎧', 'Vibing'),
          ('bot_still_on', '', '${RUNNING_PRESETS[0]!.emoji}', '${RUNNING_PRESETS[0]!.text}');
      `);

      const presetRes = await botQueries.setBotActive(db, "bot_preset", "owner_1", false);
      expect(presetRes).toMatchObject({
        state: "updated",
        bot: { id: "bot_preset", isActive: false },
      });
      const clearedPreset = await machineQueries.clearBotActivityPresetOnDeactivate(db, "bot_preset");
      expect(clearedPreset).toEqual([{ botUserId: "bot_preset", statusEmoji: null, statusText: null }]);

      const customRes = await botQueries.setBotActive(db, "bot_custom", "owner_1", false);
      expect(customRes).toMatchObject({
        state: "updated",
        bot: { id: "bot_custom", isActive: false },
      });
      const clearedCustom = await machineQueries.clearBotActivityPresetOnDeactivate(db, "bot_custom");
      expect(clearedCustom).toEqual([]);

      // Active bot cannot be cleared by clearBotActivityPresetOnDeactivate (is_active = 0 guard).
      expect(await machineQueries.clearBotActivityPresetOnDeactivate(db, "bot_still_on")).toEqual([]);

      const rows = sqlite
        .prepare("SELECT user_id, status_emoji, status_text FROM community_user_profile ORDER BY user_id")
        .all() as Array<{ user_id: string; status_emoji: string | null; status_text: string | null }>;
      expect(rows).toEqual([
        { user_id: "bot_custom", status_emoji: "🎧", status_text: "Vibing" },
        { user_id: "bot_preset", status_emoji: null, status_text: null },
        {
          user_id: "bot_still_on",
          status_emoji: RUNNING_PRESETS[0]!.emoji,
          status_text: RUNNING_PRESETS[0]!.text,
        },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
