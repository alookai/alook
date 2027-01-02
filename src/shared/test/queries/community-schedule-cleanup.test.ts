import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import {
  deleteChannelWithMedia,
  deleteServerWithMedia,
} from "../../src/db/queries/community/delete-media";
import { deleteForumPost } from "../../src/db/queries/community/forum-post-delete";
import { softDeleteMessage } from "../../src/db/queries/community/message-delete";
import { buildDisableScheduleEventBySourceMessageStatement } from "../../src/db/queries/community/schedule-cleanup";
import { createMigratedDb } from "../helpers/migrated-db";

describe("schedule auto-disable on destructive source deletes", () => {
  let sqlite: Sqlite.Database;
  let db: Database;
  const nowIso = "2026-11-01T00:00:00.000Z";
  const armedMs = 1_800_000_000_000;
  const createdMs = 1_799_000_000_000;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb());
    sqlite.prepare(
      `INSERT INTO user (id, email, name, discriminator, isBot, ownerUserId)
       VALUES
         ('owner_1', 'owner1@test.example', 'OwnerOne', '1001', 0, NULL),
         ('owner_2', 'owner2@test.example', 'OwnerTwo', '1002', 0, NULL),
         ('bot_1', 'bot1@bot.test.example', 'BotOne', '2001', 1, 'owner_1'),
         ('bot_2', 'bot2@bot.test.example', 'BotTwo', '2002', 1, 'owner_2')`,
    ).run();
  });

  afterEach(() => sqlite.close());

  function seedServer(id: string, ownerId = "owner_1", memberIds: string[] = [ownerId]) {
    sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(id, `Srv-${id}`, id.slice(-4).padStart(4, "0"), ownerId, nowIso);
    for (const userId of memberIds) {
      sqlite.prepare(
        `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(`sm_${id}_${userId}`, id, userId, userId === ownerId ? "owner" : "member", nowIso);
    }
  }

  function seedChannel(opts: {
    id: string;
    serverId: string | null;
    type?: string;
    name?: string | null;
    parentChannelId?: string | null;
    parentMessageId?: string | null;
    messageCount?: number;
  }) {
    sqlite.prepare(
      `INSERT INTO community_channel
        (id, server_id, name, type, parent_channel_id, parent_message_id, message_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      opts.id,
      opts.serverId,
      opts.name ?? opts.id,
      opts.type ?? "text",
      opts.parentChannelId ?? null,
      opts.parentMessageId ?? null,
      opts.messageCount ?? 1,
      nowIso,
    );
  }

  function seedChannelAccess(channelId: string, userId: string, relation = "access") {
    sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(`cm_${channelId}_${userId}_${relation}`, channelId, userId, relation, nowIso);
  }

  function seedMessage(opts: { id: string; channelId: string; authorId?: string; seq?: number }) {
    sqlite.prepare(
      `INSERT INTO community_message (id, author_id, content, channel_id, seq, created_at)
       VALUES (?, ?, 'anchor', ?, ?, ?)`,
    ).run(opts.id, opts.authorId ?? "owner_1", opts.channelId, opts.seq ?? 1, nowIso);
  }

  function seedSchedule(opts: {
    id: string;
    ownerUserId: string;
    botUserId: string;
    channelId: string;
    messageId: string;
    nextRunAtMs?: number | null;
  }) {
    sqlite.prepare(
      `INSERT INTO community_schedule_event
        (id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes,
         time_zone, recurrence_json, occurrence_count, next_run_at_ms, source_message_id,
         source_channel_id, version, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '', ?, 30, 'UTC', '{"freq":"daily","interval":1}', 0, ?, ?, ?, 1, ?, ?)`,
    ).run(
      opts.id,
      opts.ownerUserId,
      opts.botUserId,
      `Task ${opts.id}`,
      armedMs,
      opts.nextRunAtMs === undefined ? armedMs : opts.nextRunAtMs,
      opts.messageId,
      opts.channelId,
      createdMs,
      createdMs,
    );
  }

  function getSchedule(id: string) {
    return sqlite
      .prepare(
        "SELECT id, next_run_at_ms, version, owner_user_id FROM community_schedule_event WHERE id = ?",
      )
      .get(id) as
      | { id: string; next_run_at_ms: number | null; version: number; owner_user_id: string }
      | undefined;
  }

  it("deleteChannelWithMedia disables schedules on deleted channel and child thread", async () => {
    seedServer("srv_1", "owner_1", ["owner_1", "owner_2", "bot_1", "bot_2"]);
    seedChannel({ id: "ch_del", serverId: "srv_1" });
    seedMessage({ id: "m_del", channelId: "ch_del", seq: 1 });
    seedChannel({
      id: "thr_del",
      serverId: "srv_1",
      type: "thread",
      parentChannelId: "ch_del",
      parentMessageId: "m_del",
    });
    seedMessage({ id: "m_thr", channelId: "thr_del", seq: 1 });
    seedChannel({ id: "ch_keep", serverId: "srv_1" });
    seedMessage({ id: "m_keep", channelId: "ch_keep", seq: 1 });

    seedSchedule({
      id: "ev_ch",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_del",
      messageId: "m_del",
    });
    seedSchedule({
      id: "ev_thr",
      ownerUserId: "owner_2",
      botUserId: "bot_2",
      channelId: "thr_del",
      messageId: "m_thr",
    });
    seedSchedule({
      id: "ev_already_off",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_del",
      messageId: "m_del",
      nextRunAtMs: null,
    });
    seedSchedule({
      id: "ev_keep",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_keep",
      messageId: "m_keep",
    });

    const res = await deleteChannelWithMedia(db, { channelId: "ch_del", serverId: "srv_1" });
    expect(res.deleted).toBe(true);
    expect(res.disabledSchedules?.sort((a, b) => a.eventId.localeCompare(b.eventId))).toEqual([
      { eventId: "ev_ch", ownerUserId: "owner_1" },
      { eventId: "ev_thr", ownerUserId: "owner_2" },
    ]);

    expect(getSchedule("ev_ch")).toMatchObject({ next_run_at_ms: null, version: 2 });
    expect(getSchedule("ev_thr")).toMatchObject({ next_run_at_ms: null, version: 2 });
    expect(getSchedule("ev_already_off")).toMatchObject({ next_run_at_ms: null, version: 1 });
    expect(getSchedule("ev_keep")).toMatchObject({ next_run_at_ms: armedMs, version: 1 });
  });

  it("deleteChannelWithMedia resolves parentChannelId anchor for DM threads and group_dm", async () => {
    seedChannel({ id: "dm_1", serverId: null, type: "dm", name: null });
    seedChannelAccess("dm_1", "owner_1");
    seedChannelAccess("dm_1", "bot_1");
    seedMessage({ id: "m_dm_root", channelId: "dm_1", seq: 1 });
    seedChannel({
      id: "dm_thr",
      serverId: null,
      type: "thread",
      parentChannelId: "dm_1",
      parentMessageId: "m_dm_root",
    });
    seedMessage({ id: "m_dm_thr", channelId: "dm_thr", seq: 1 });
    seedSchedule({
      id: "ev_dm_thr",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "dm_thr",
      messageId: "m_dm_thr",
    });

    const dmThrRes = await deleteChannelWithMedia(db, { channelId: "dm_thr", serverId: null });
    expect(dmThrRes.deleted).toBe(true);
    expect(dmThrRes.disabledSchedules).toEqual([{ eventId: "ev_dm_thr", ownerUserId: "owner_1" }]);
    expect(getSchedule("ev_dm_thr")?.next_run_at_ms).toBeNull();

    seedChannel({ id: "gdm_1", serverId: null, type: "group_dm", name: "Squad" });
    seedChannelAccess("gdm_1", "owner_1");
    seedChannelAccess("gdm_1", "bot_1");
    seedChannelAccess("gdm_1", "bot_2");
    seedMessage({ id: "m_gdm", channelId: "gdm_1", seq: 1 });
    seedSchedule({ id: "ev_gdm", ownerUserId: "owner_2", botUserId: "bot_2", channelId: "gdm_1", messageId: "m_gdm" });

    const gdmRes = await deleteChannelWithMedia(db, { channelId: "gdm_1", serverId: null });
    expect(gdmRes.deleted).toBe(true);
    expect(gdmRes.disabledSchedules).toEqual([{ eventId: "ev_gdm", ownerUserId: "owner_2" }]);
    expect(getSchedule("ev_gdm")?.next_run_at_ms).toBeNull();

    seedChannel({ id: "gdm_humans", serverId: null, type: "group_dm", name: "Humans" });
    seedChannelAccess("gdm_humans", "owner_1");
    seedChannelAccess("gdm_humans", "owner_2");
    const humanRes = await deleteChannelWithMedia(db, { channelId: "gdm_humans", serverId: null });
    expect(humanRes.deleted).toBe(true);
    expect("disabledSchedules" in humanRes).toBe(false);
  });

  it("deleteServerWithMedia disables schedules across deleted server channels", async () => {
    seedServer("srv_del", "owner_1", ["owner_1", "owner_2", "bot_1", "bot_2"]);
    seedChannel({ id: "ch_s1", serverId: "srv_del" });
    seedChannel({ id: "ch_s2", serverId: "srv_del" });
    seedMessage({ id: "m_s1", channelId: "ch_s1", seq: 1 });
    seedMessage({ id: "m_s2", channelId: "ch_s2", seq: 1 });
    seedSchedule({ id: "ev_s1", ownerUserId: "owner_1", botUserId: "bot_1", channelId: "ch_s1", messageId: "m_s1" });
    seedSchedule({ id: "ev_s2", ownerUserId: "owner_2", botUserId: "bot_2", channelId: "ch_s2", messageId: "m_s2" });

    seedServer("srv_keep", "owner_1", ["owner_1", "bot_1"]);
    seedChannel({ id: "ch_keep_s", serverId: "srv_keep" });
    seedMessage({ id: "m_keep_s", channelId: "ch_keep_s", seq: 1 });
    seedSchedule({
      id: "ev_keep_s",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_keep_s",
      messageId: "m_keep_s",
    });

    const res = await deleteServerWithMedia(db, { serverId: "srv_del", ownerId: "owner_1" });
    expect(res.deleted).toBe(true);
    expect(res.disabledSchedules?.sort((a, b) => a.eventId.localeCompare(b.eventId))).toEqual([
      { eventId: "ev_s1", ownerUserId: "owner_1" },
      { eventId: "ev_s2", ownerUserId: "owner_2" },
    ]);
    expect(getSchedule("ev_s1")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_s2")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_keep_s")?.next_run_at_ms).toBe(armedMs);

    seedServer("srv_humans", "owner_1", ["owner_1"]);
    seedChannel({ id: "ch_h1", serverId: "srv_humans" });
    const humanRes = await deleteServerWithMedia(db, { serverId: "srv_humans", ownerId: "owner_1" });
    expect(humanRes.deleted).toBe(true);
    expect("disabledSchedules" in humanRes).toBe(false);
  });

  it("deleteForumPost disables opener and child-thread schedules with explicit or inferred serverId", async () => {
    seedServer("srv_f", "owner_1", ["owner_1", "owner_2", "bot_1", "bot_2"]);
    seedChannel({ id: "ch_forum", serverId: "srv_f", type: "forum", messageCount: 2 });
    seedMessage({ id: "m_post1", channelId: "ch_forum", seq: 1 });
    seedMessage({ id: "m_post2", channelId: "ch_forum", seq: 2 });
    seedChannel({
      id: "ch_post1_child",
      serverId: "srv_f",
      type: "thread",
      parentChannelId: "ch_forum",
      parentMessageId: "m_post1",
    });
    seedMessage({ id: "m_post1_reply", channelId: "ch_post1_child", seq: 1 });
    seedChannel({
      id: "ch_post2_child",
      serverId: "srv_f",
      type: "thread",
      parentChannelId: "ch_forum",
      parentMessageId: "m_post2",
    });

    seedSchedule({
      id: "ev_opener",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_forum",
      messageId: "m_post1",
    });
    seedSchedule({
      id: "ev_reply",
      ownerUserId: "owner_2",
      botUserId: "bot_2",
      channelId: "ch_post1_child",
      messageId: "m_post1_reply",
    });
    seedSchedule({
      id: "ev_other_post",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_forum",
      messageId: "m_post2",
    });

    const res1 = await deleteForumPost(db, {
      openerId: "m_post1",
      openerSeq: 1,
      forumChannelId: "ch_forum",
      childChannelId: "ch_post1_child",
      serverId: "srv_f",
    });
    expect(res1.deleted).toBe(true);
    expect(res1.disabledSchedules?.sort((a, b) => a.eventId.localeCompare(b.eventId))).toEqual([
      { eventId: "ev_opener", ownerUserId: "owner_1" },
      { eventId: "ev_reply", ownerUserId: "owner_2" },
    ]);
    expect(getSchedule("ev_opener")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_reply")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_other_post")?.next_run_at_ms).toBe(armedMs);

    // Omit serverId to exercise the fallback community_channel lookup branch
    const res2 = await deleteForumPost(db, {
      openerId: "m_post2",
      openerSeq: 2,
      forumChannelId: "ch_forum",
      childChannelId: "ch_post2_child",
    });
    expect(res2.deleted).toBe(true);
    expect(res2.disabledSchedules).toEqual([{ eventId: "ev_other_post", ownerUserId: "owner_1" }]);
    expect(getSchedule("ev_other_post")?.next_run_at_ms).toBeNull();
  });

  it("softDeleteMessage disables schedules for plain messages, attached child threads, and DM anchors", async () => {
    seedServer("srv_m", "owner_1", ["owner_1", "owner_2", "bot_1", "bot_2"]);
    seedChannel({ id: "ch_m", serverId: "srv_m", messageCount: 3 });
    seedMessage({ id: "m_plain", channelId: "ch_m", seq: 1 });
    seedMessage({ id: "m_with_thr", channelId: "ch_m", seq: 2 });
    seedMessage({ id: "m_keep", channelId: "ch_m", seq: 3 });
    seedChannel({
      id: "thr_child",
      serverId: "srv_m",
      type: "thread",
      parentChannelId: "ch_m",
      parentMessageId: "m_with_thr",
    });
    seedMessage({ id: "m_in_thr", channelId: "thr_child", seq: 1 });

    seedSchedule({
      id: "ev_plain",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_m",
      messageId: "m_plain",
    });
    seedSchedule({
      id: "ev_parent",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_m",
      messageId: "m_with_thr",
    });
    seedSchedule({
      id: "ev_in_thr",
      ownerUserId: "owner_2",
      botUserId: "bot_2",
      channelId: "thr_child",
      messageId: "m_in_thr",
    });
    seedSchedule({
      id: "ev_keep",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "ch_m",
      messageId: "m_keep",
    });

    // 1. Plain message (no childThreadId)
    const plainRes = await softDeleteMessage(db, { messageId: "m_plain", channelId: "ch_m" });
    expect(plainRes.deleted).toBe(true);
    expect(plainRes.disabledSchedules).toEqual([{ eventId: "ev_plain", ownerUserId: "owner_1" }]);
    expect(getSchedule("ev_plain")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_keep")?.next_run_at_ms).toBe(armedMs);

    // 2. Message with attached child thread
    const thrRes = await softDeleteMessage(db, { messageId: "m_with_thr", channelId: "ch_m" });
    expect(thrRes.deleted).toBe(true);
    expect(thrRes.deletedThreadId).toBe("thr_child");
    expect(thrRes.disabledSchedules?.sort((a, b) => a.eventId.localeCompare(b.eventId))).toEqual([
      { eventId: "ev_in_thr", ownerUserId: "owner_2" },
      { eventId: "ev_parent", ownerUserId: "owner_1" },
    ]);
    expect(getSchedule("ev_parent")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_in_thr")?.next_run_at_ms).toBeNull();
    expect(getSchedule("ev_keep")?.next_run_at_ms).toBe(armedMs);

    // 3. DM message (serverId === null)
    seedChannel({ id: "dm_msg", serverId: null, type: "dm", name: null });
    seedChannelAccess("dm_msg", "owner_1");
    seedChannelAccess("dm_msg", "bot_1");
    seedMessage({ id: "m_dm_del", channelId: "dm_msg", seq: 1 });
    seedSchedule({
      id: "ev_dm_del",
      ownerUserId: "owner_1",
      botUserId: "bot_1",
      channelId: "dm_msg",
      messageId: "m_dm_del",
    });

    const dmRes = await softDeleteMessage(db, { messageId: "m_dm_del", channelId: "dm_msg" });
    expect(dmRes.deleted).toBe(true);
    expect(dmRes.disabledSchedules).toEqual([{ eventId: "ev_dm_del", ownerUserId: "owner_1" }]);
    expect(getSchedule("ev_dm_del")?.next_run_at_ms).toBeNull();

    // 4. Human-only channel omits disabledSchedules
    seedServer("srv_h", "owner_1", ["owner_1"]);
    seedChannel({ id: "ch_h", serverId: "srv_h" });
    seedMessage({ id: "m_h", channelId: "ch_h", seq: 1 });
    const hRes = await softDeleteMessage(db, { messageId: "m_h", channelId: "ch_h" });
    expect(hRes.deleted).toBe(true);
    expect("disabledSchedules" in hRes).toBe(false);
  });

  it("buildDisableScheduleEventBySourceMessageStatement enforces PK and source_message_id guard", async () => {
    seedServer("srv_pk", "owner_1", ["owner_1", "bot_1"]);
    seedChannel({ id: "ch_pk", serverId: "srv_pk" });
    seedMessage({ id: "m_old", channelId: "ch_pk", seq: 1 });
    seedSchedule({ id: "ev_pk", ownerUserId: "owner_1", botUserId: "bot_1", channelId: "ch_pk", messageId: "m_new" });

    const stale = await buildDisableScheduleEventBySourceMessageStatement(db, {
      eventId: "ev_pk",
      ownerUserId: "owner_1",
      sourceMessageId: "m_old",
      nowMs: armedMs + 100,
    });
    expect(stale).toEqual([]);
    expect(getSchedule("ev_pk")).toMatchObject({ next_run_at_ms: armedMs, version: 1 });

    const matched = await buildDisableScheduleEventBySourceMessageStatement(db, {
      eventId: "ev_pk",
      ownerUserId: "owner_1",
      sourceMessageId: "m_new",
      nowMs: armedMs + 200,
    });
    expect(matched).toEqual([{ eventId: "ev_pk", ownerUserId: "owner_1" }]);
    expect(getSchedule("ev_pk")).toMatchObject({ next_run_at_ms: null, version: 2 });
  });
});
