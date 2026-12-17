import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "../../src/db";
import {
  resolveGroupRefTargetForMember,
  resolveServerRefTargetForMember,
} from "../../src/db/queries/community/ref-resolve";
import { seedUsers } from "../helpers/community-fixtures";
import { createMigratedDb } from "../helpers/migrated-db";

describe("single-SQL community ref target resolution", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(async () => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    await seedUsers(db, [
      { id: "owner_1", name: "Owner", discriminator: "0001", isBot: false },
      { id: "human_1", name: "Alice", discriminator: "0002", isBot: false },
      { id: "outsider", name: "Bob", discriminator: "0003", isBot: false },
      { id: "bot_1", name: "Maia", discriminator: "6751", isBot: true, ownerUserId: "owner_1" },
    ]);

    sqlite.exec(`
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
      VALUES ('srv_1', 'Alook', '5620', 'owner_1', '2026-01-01T00:00:00.000Z');

      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at)
      VALUES
        ('sm_owner', 'srv_1', 'owner_1', 'owner', 0, '2026-01-01T00:00:00.000Z'),
        ('sm_human', 'srv_1', 'human_1', 'member', 1, '2026-01-01T00:00:00.000Z'),
        ('sm_bot', 'srv_1', 'bot_1', 'member', 1, '2026-01-01T00:00:00.000Z');

      INSERT INTO community_channel (id, server_id, name, type, creator_id, bot_default_permission, created_at)
      VALUES
        ('ch_gen', 'srv_1', 'general', 'text', 'owner_1', 'write', '2026-01-01T00:00:00.000Z'),
        ('ch_nobot', 'srv_1', 'humans-only', 'text', 'owner_1', 'none', '2026-01-01T00:00:00.000Z'),
        ('gdm_1', NULL, 'Team Group', 'group_dm', 'owner_1', 'write', '2026-01-01T00:00:00.000Z');

      INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at)
      VALUES
        ('msg_5', 'ch_gen', 'owner_1', 'root 5', 5, '2026-01-01T00:01:00.000Z'),
        ('msg_6', 'ch_gen', 'owner_1', 'root 6 no thread', 6, '2026-01-01T00:02:00.000Z'),
        ('gmsg_3', 'gdm_1', 'owner_1', 'group root 3', 3, '2026-01-01T00:03:00.000Z'),
        ('gmsg_4', 'gdm_1', 'owner_1', 'group root 4 no thread', 4, '2026-01-01T00:04:00.000Z');

      INSERT INTO community_channel (id, server_id, name, type, creator_id, parent_channel_id, parent_message_id, created_at)
      VALUES
        ('th_5', 'srv_1', 'thread-5', 'thread', 'owner_1', 'ch_gen', 'msg_5', '2026-01-01T00:01:30.000Z'),
        ('gth_3', NULL, 'gthread-3', 'thread', 'owner_1', 'gdm_1', 'gmsg_3', '2026-01-01T00:03:30.000Z');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES
        ('ccm_g1', 'gdm_1', 'human_1', 'access', '2026-01-01T00:00:00.000Z'),
        ('ccm_m1', 'ch_gen', 'human_1', 'access', '2026-01-01T00:00:00.000Z'),
        ('ccm_m2', 'ch_gen', 'human_1', 'notify', '2026-01-01T00:00:00.000Z');
    `);
  });

  afterEach(() => sqlite.close());

  it("resolves server channel and existing thread in strictly 1 SQL query each", async () => {
    const prepareSpy = vi.spyOn(sqlite, "prepare");

    const ch = await resolveServerRefTargetForMember(db, "human_1", {
      serverRef: "alook#5620",
      channelName: "general",
    });
    expect(ch).toEqual({ kind: "channel", channelId: "ch_gen", canonicalRef: "/Alook#5620/general" });
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    prepareSpy.mockClear();
    const th = await resolveServerRefTargetForMember(db, "human_1", {
      serverRef: "Alook#5620",
      channelName: "general",
      threadRootSeq: 5,
    });
    expect(th).toEqual({ kind: "channel", channelId: "th_5", canonicalRef: "/Alook#5620/general/#5" });
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    prepareSpy.mockClear();
    const missingThread = await resolveServerRefTargetForMember(db, "human_1", {
      serverRef: "Alook#5620",
      channelName: "general",
      threadRootSeq: 6,
    });
    expect(missingThread).toEqual({
      kind: "thread_not_found",
      parentChannelId: "ch_gen",
      rootMessageId: "msg_6",
      canonicalRef: "/Alook#5620/general/#6",
    });
    expect(prepareSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves exact not-found and permission-none semantics for humans, admins, and bots", async () => {
    expect(
      await resolveServerRefTargetForMember(db, "outsider", {
        serverRef: "Alook#5620",
        channelName: "general",
      }),
    ).toEqual({ kind: "server_not_found" });

    expect(
      await resolveServerRefTargetForMember(db, "human_1", {
        serverRef: "Alook#5620",
        channelName: "missing",
      }),
    ).toEqual({ kind: "channel_not_found" });

    expect(
      await resolveServerRefTargetForMember(db, "human_1", {
        serverRef: "Alook#5620",
        channelName: "general",
        threadRootSeq: 0,
      }),
    ).toEqual({ kind: "root_message_not_found" });

    expect(
      await resolveServerRefTargetForMember(db, "human_1", {
        serverRef: "Alook#5620",
        channelName: "general",
        threadRootSeq: 999,
      }),
    ).toEqual({ kind: "root_message_not_found" });

    // perm_none blocks ordinary human member, not human server owner
    sqlite.exec(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES
        ('ccm_pn_h', 'ch_gen', 'human_1', 'perm_none', '2026-01-01T00:00:00.000Z'),
        ('ccm_pn_o', 'ch_gen', 'owner_1', 'perm_none', '2026-01-01T00:00:00.000Z');
    `);
    expect(
      await resolveServerRefTargetForMember(db, "human_1", {
        serverRef: "Alook#5620",
        channelName: "general",
      }),
    ).toEqual({ kind: "channel_not_found" });
    expect(
      await resolveServerRefTargetForMember(db, "owner_1", {
        serverRef: "Alook#5620",
        channelName: "general",
      }),
    ).toEqual({ kind: "channel", channelId: "ch_gen", canonicalRef: "/Alook#5620/general" });

    // bot_default_permission='none' hides channel from bot until explicit perm_read/poster override
    expect(
      await resolveServerRefTargetForMember(db, "bot_1", {
        serverRef: "Alook#5620",
        channelName: "humans-only",
      }),
    ).toEqual({ kind: "channel_not_found" });
    expect(
      await resolveServerRefTargetForMember(db, "human_1", {
        serverRef: "Alook#5620",
        channelName: "humans-only",
      }),
    ).toEqual({ kind: "channel", channelId: "ch_nobot", canonicalRef: "/Alook#5620/humans-only" });

    sqlite.exec(`
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
      VALUES
        ('ccm_b_access', 'ch_nobot', 'bot_1', 'access', '2026-01-01T00:00:00.000Z'),
        ('ccm_b_notify', 'ch_nobot', 'bot_1', 'notify', '2026-01-01T00:00:00.000Z'),
        ('ccm_b_read', 'ch_nobot', 'bot_1', 'perm_read', '2026-01-01T00:00:00.000Z');
    `);
    expect(
      await resolveServerRefTargetForMember(db, "bot_1", {
        serverRef: "Alook#5620",
        channelName: "humans-only",
      }),
    ).toEqual({ kind: "channel", channelId: "ch_nobot", canonicalRef: "/Alook#5620/humans-only" });
  });

  it("resolves group DM and group thread in strictly 1 SQL query and rejects non-members", async () => {
    const prepareSpy = vi.spyOn(sqlite, "prepare");

    expect(
      await resolveGroupRefTargetForMember(db, "human_1", { groupId: "gdm_1" }),
    ).toEqual({ kind: "channel", channelId: "gdm_1", canonicalRef: "/.group/gdm_1" });
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    prepareSpy.mockClear();
    expect(
      await resolveGroupRefTargetForMember(db, "human_1", {
        groupId: "gdm_1",
        threadRootSeq: 3,
      }),
    ).toEqual({ kind: "channel", channelId: "gth_3", canonicalRef: "/.group/gdm_1/#3" });
    expect(prepareSpy).toHaveBeenCalledTimes(1);

    expect(
      await resolveGroupRefTargetForMember(db, "human_1", {
        groupId: "gdm_1",
        threadRootSeq: 4,
      }),
    ).toEqual({
      kind: "thread_not_found",
      parentChannelId: "gdm_1",
      rootMessageId: "gmsg_4",
      canonicalRef: "/.group/gdm_1/#4",
    });

    expect(
      await resolveGroupRefTargetForMember(db, "outsider", { groupId: "gdm_1" }),
    ).toEqual({ kind: "group_not_found" });
  });
});
