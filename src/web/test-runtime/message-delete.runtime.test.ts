/// <reference types="@cloudflare/vitest-plugin/types" />

import type { WebDbRuntimeEnv } from "./runtime-env"
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { createDb, queries } from "@alook/shared/db";

const runtimeEnv = env as unknown as WebDbRuntimeEnv;
const createdServers: string[] = [];
const createdUsers: string[] = [];

async function run(statement: string, ...bindings: unknown[]): Promise<void> {
  await runtimeEnv.DB.prepare(statement).bind(...bindings).run();
}

async function first<T>(statement: string, ...bindings: unknown[]): Promise<T | null> {
  return runtimeEnv.DB.prepare(statement).bind(...bindings).first<T>();
}

function stamp4(value: string): string {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) % 10_000;
  return String(hash).padStart(4, "0");
}

function makeIds() {
  const stamp = crypto.randomUUID().replaceAll("-", "");
  return {
    author: `md_author_${stamp}`,
    reader: `md_reader_${stamp}`,
    bot: `md_bot_${stamp}`,
    server: `md_server_${stamp}`,
    channel: `md_chan_${stamp}`,
    thread: `md_thread_${stamp}`,
    msg1: `md_m1_${stamp}`,
    msg2: `md_m2_${stamp}`,
    msg3: `md_m3_${stamp}`,
    threadMsg: `md_tm1_${stamp}`,
  };
}

async function seedChannel() {
  const id = makeIds();
  createdServers.push(id.server);
  createdUsers.push(id.author, id.reader, id.bot);
  const t1 = "2026-08-24T01:00:00.000Z";
  const t2 = "2026-08-24T01:01:00.000Z";
  const t3 = "2026-08-24T01:02:00.000Z";

  await run(
    "INSERT INTO user (id, email, name, discriminator, isBot) VALUES (?, ?, 'Author', ?, 0), (?, ?, 'Reader', ?, 0), (?, ?, 'Bot', ?, 1)",
    id.author, `${id.author}@example.com`, stamp4(id.author),
    id.reader, `${id.reader}@example.com`, stamp4(id.reader),
    id.bot, `${id.bot}@example.com`, stamp4(id.bot),
  );
  await run(
    "INSERT INTO community_server (id, name, description, owner_id, created_at, discriminator) VALUES (?, ?, '', ?, ?, ?)",
    id.server, id.server, id.author, t1, stamp4(id.server),
  );
  await run(
    "INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'owner', ?), (?, ?, ?, 'member', ?), (?, ?, ?, 'member', ?)",
    `sm_a_${id.server}`, id.server, id.author, t1,
    `sm_r_${id.server}`, id.server, id.reader, t1,
    `sm_b_${id.server}`, id.server, id.bot, t1,
  );
  await run(
    `INSERT INTO community_channel (id, server_id, name, type, message_count, last_seq, last_visible_seq, last_message_at, created_at)
     VALUES (?, ?, 'general', 'text', 3, 3, 3, ?, ?)`,
    id.channel, id.server, t3, t1,
  );
  await run(
    `INSERT INTO community_message (id, author_id, content, type, mention_type, embeds, created_at, channel_id, seq)
     VALUES (?, ?, 'first', 'default', NULL, NULL, ?, ?, 1),
            (?, ?, 'second', 'default', NULL, NULL, ?, ?, 2),
            (?, ?, 'third secret', 'default', 'user', '[{"title":"card"}]', ?, ?, 3)`,
    id.msg1, id.author, t1, id.channel,
    id.msg2, id.author, t2, id.channel,
    id.msg3, id.author, t3, id.channel,
  );
  return { id, t1, t2, t3 };
}

afterEach(async () => {
  for (const serverId of createdServers.splice(0)) {
    await runtimeEnv.DB.prepare("DELETE FROM community_server WHERE id = ?").bind(serverId).run();
  }
  for (const userId of createdUsers.splice(0)) {
    await runtimeEnv.DB.prepare("DELETE FROM user WHERE id = ?").bind(userId).run();
  }
});

describe("softDeleteMessage real D1 batch & triggers", () => {
  it("wipes payload, deletes side rows, preserves shared attachments, deletes unreferenced ones, and updates read-state revision only for impacted humans", async () => {
    const { id, t2, t3 } = await seedChannel();
    const sharedAtt = `att_shared_${id.msg3}`;
    const orphanAtt = `att_orphan_${id.msg3}`;

    await run(
      "INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at) VALUES (?, ?, ?, ?, 'shared.png', ?), (?, ?, ?, ?, 'orphan.png', ?)",
      sharedAtt, id.author, `${id.msg3}/shared.png`, `${id.msg3}/shared-thumb.png`, t3,
      orphanAtt, id.author, `${id.msg3}/orphan.png`, `${id.msg3}/orphan-thumb.png`, t3,
    );
    await run(
      "INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0), (?, ?, 0), (?, ?, 1)",
      id.msg1, sharedAtt,
      id.msg3, sharedAtt,
      id.msg3, orphanAtt,
    );
    await run(
      "INSERT INTO community_pin (id, channel_id, message_id, pinned_by, created_at) VALUES (?, ?, ?, ?, ?)",
      `pin_${id.msg3}`, id.channel, id.msg3, id.author, t3,
    );
    await run(
      "INSERT INTO community_reaction (id, message_id, user_id, emoji, created_at) VALUES (?, ?, ?, '👍', ?)",
      `rx_${id.msg3}`, id.msg3, id.reader, t3,
    );
    await run(
      "INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES (?, ?, ?, 'mention', 0), (?, ?, ?, 'mention', 0)",
      `mn_r_${id.msg3}`, id.msg3, id.reader,
      `mn_b_${id.msg3}`, id.msg3, id.bot,
    );
    await run(
      "INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES (?, ?, ?, ?)",
      id.reader, id.msg3, id.channel, t3,
    );
    await run(
      "INSERT INTO community_message_mark (id, user_id, channel_id, message_id, created_at) VALUES (?, ?, ?, ?, ?)",
      `mk_${id.msg3}`, id.bot, id.channel, id.msg3, t3,
    );

    const db = createDb(runtimeEnv.DB);
    const res = await queries.communityMessageDelete.softDeleteMessage(db, {
      messageId: id.msg3,
      channelId: id.channel,
    });

    expect(res.deleted).toBe(true);
    expect(res.wasPinned).toBe(true);
    expect(res.lastMessageAt).toBe(t2);
    expect(res.deletedAt).toBeTruthy();
    expect(res.orphanedR2Keys.sort()).toEqual([
      `${id.msg3}/orphan-thumb.png`,
      `${id.msg3}/orphan.png`,
    ]);
    // Revision bumped for impacted human (reader) only — never for bot.
    expect(res.readStateRevisions).toEqual([{ userId: id.reader, revision: 1 }]);

    const row = await first<{ content: string; embeds: string | null; mention_type: string | null; deleted_at: string | null; seq: number }>(
      "SELECT content, embeds, mention_type, deleted_at, seq FROM community_message WHERE id = ?",
      id.msg3,
    );
    expect(row).toEqual({
      content: "",
      embeds: null,
      mention_type: null,
      deleted_at: res.deletedAt,
      seq: 3,
    });

    const chan = await first<{ message_count: number; last_message_at: string | null }>(
      "SELECT message_count, last_message_at FROM community_channel WHERE id = ?",
      id.channel,
    );
    expect(chan).toEqual({ message_count: 2, last_message_at: t2 });

    expect(await first("SELECT id FROM community_pin WHERE message_id = ?", id.msg3)).toBeNull();
    expect(await first("SELECT id FROM community_reaction WHERE message_id = ?", id.msg3)).toBeNull();
    expect(await first("SELECT id FROM community_mention WHERE message_id = ?", id.msg3)).toBeNull();
    expect(await first("SELECT message_id FROM community_question_todo WHERE message_id = ?", id.msg3)).toBeNull();
    expect(await first("SELECT id FROM community_message_mark WHERE message_id = ?", id.msg3)).toBeNull();
    // Shared attachment survives; unreferenced attachment was deleted by 0106 trigger.
    expect(await first("SELECT id FROM community_attachment WHERE id = ?", sharedAtt)).not.toBeNull();
    expect(await first("SELECT id FROM community_attachment WHERE id = ?", orphanAtt)).toBeNull();

    // Repeat call is idempotent and does NOT double-decrement message_count.
    const repeat = await queries.communityMessageDelete.softDeleteMessage(db, {
      messageId: id.msg3,
      channelId: id.channel,
    });
    expect(repeat.deleted).toBe(false);
    expect(repeat.orphanedR2Keys).toEqual([]);
    expect(repeat.readStateRevisions).toEqual([]);
    const chanAfterRepeat = await first<{ message_count: number }>(
      "SELECT message_count FROM community_channel WHERE id = ?",
      id.channel,
    );
    expect(chanAfterRepeat?.message_count).toBe(2);
  });

  it("0152 trigger clears community_channel_member.has_unread when tail unread message is soft-deleted and cascades attached side thread deletion", async () => {
    const { id, t2, t3 } = await seedChannel();
    await run(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES (?, ?, ?, 'notify', 'joined', ?, 1), (?, ?, ?, 'notify', 'joined', ?, 1)`,
      `cm_r_${id.channel}`, id.channel, id.reader, t2,
      `cm_b_${id.channel}`, id.channel, id.bot, t2,
    );
    await run(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, read_at, read_message_id, read_seq, has_unread)
       VALUES (?, ?, 1, ?, ?, 2, 1), (?, ?, 1, ?, ?, 1, 1)`,
      id.reader, id.channel, t2, id.msg2,
      id.bot, id.channel, t2, id.msg1,
    );
    // Attach a side thread to msg3 so we verify atomic cascade deletion.
    await run(
      `INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, last_message_at, created_at)
       VALUES (?, ?, 'side-thread', 'thread', ?, ?, ?, 1, ?, ?)`,
      id.thread, id.server, id.channel, id.msg3, id.author, t3, t3,
    );
    await run(
      "INSERT INTO community_message (id, author_id, content, created_at, channel_id, seq) VALUES (?, ?, 'inside thread', ?, ?, 1)",
      id.threadMsg, id.reader, t3, id.thread,
    );
    await run(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, has_unread)
       VALUES (?, ?, 1, 1)`,
      id.reader, id.thread,
    );
    await run(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES (?, ?, ?, 'notify', 'spoke', ?, 1)`,
      `cm_r_${id.thread}`, id.thread, id.reader, t3,
    );
    // Two distinct attachment rows sharing content-addressed SHA-256 keys (one on thread reply, one on surviving msg1)
    // plus one thread-only unreferenced attachment.
    const dupThreadAtt = `att_dup_th_${id.thread}`;
    const dupSurvivingAtt = `att_dup_keep_${id.msg1}`;
    const uniqThreadAtt = `att_uniq_th_${id.thread}`;
    const sharedKey = `attachments/sha256/shared_${id.thread}`;
    const sharedThumb = `attachments/sha256/shared_thumb_${id.thread}`;
    await run(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, thumbnail_r2_key, filename, created_at)
       VALUES (?, ?, ?, ?, 'dup.png', ?), (?, ?, ?, ?, 'dup2.png', ?), (?, ?, ?, ?, 'uniq.png', ?)`,
      dupThreadAtt, id.author, sharedKey, sharedThumb, t3,
      dupSurvivingAtt, id.author, sharedKey, sharedThumb, t3,
      uniqThreadAtt, id.author, `${id.thread}/uniq.png`, `${id.thread}/uniq-thumb.png`, t3,
    );
    await run(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position)
       VALUES (?, ?, 0), (?, ?, 0), (?, ?, 1)`,
      id.msg1, dupSurvivingAtt,
      id.threadMsg, dupThreadAtt,
      id.threadMsg, uniqThreadAtt,
    );

    const db = createDb(runtimeEnv.DB);
    const res = await queries.communityMessageDelete.softDeleteMessage(db, {
      messageId: id.msg3,
      channelId: id.channel,
    });
    expect(res.deleted).toBe(true);
    expect(res.deletedThreadId).toBe(id.thread);
    expect(res.readStateRevisions).toEqual([{ userId: id.reader, revision: 1 }]);
    expect(res.orphanedR2Keys.sort()).toEqual([
      `${id.thread}/uniq-thumb.png`,
      `${id.thread}/uniq.png`,
    ]);

    // Reader was at seq 2 -> only seq 3 was unread -> kernel clears has_unread to 0.
    const readerCursor = await first<{ has_unread: number }>(
      "SELECT has_unread FROM account_channel_cursor WHERE channel_id = ? AND account_id = ?",
      id.channel, id.reader,
    );
    expect(readerCursor?.has_unread).toBe(0);

    // Bot was at seq 1 -> seq 2 is still unread -> has_unread stays 1.
    const botCursor = await first<{ has_unread: number }>(
      "SELECT has_unread FROM account_channel_cursor WHERE channel_id = ? AND account_id = ?",
      id.channel, id.bot,
    );
    expect(botCursor?.has_unread).toBe(1);

    // Attached side thread, its replies, and its notify rows are cascade-deleted.
    expect(await first("SELECT id FROM community_channel WHERE id = ?", id.thread)).toBeNull();
    expect(await first("SELECT id FROM community_message WHERE id = ?", id.threadMsg)).toBeNull();
    expect(await first("SELECT id FROM community_channel_member WHERE channel_id = ?", id.thread)).toBeNull();
    // Content-addressed duplicate row on deleted thread is removed, while surviving sibling row remains intact.
    expect(await first("SELECT id FROM community_attachment WHERE id = ?", dupThreadAtt)).toBeNull();
    expect(await first("SELECT id FROM community_attachment WHERE id = ?", uniqThreadAtt)).toBeNull();
    expect(await first("SELECT id FROM community_attachment WHERE id = ?", dupSurvivingAtt)).not.toBeNull();
  });

  it("excludes soft-deleted tail messages from bot inbox alignment and human unread queries", async () => {
    const { id, t2 } = await seedChannel();
    await run(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES (?, ?, ?, 'notify', 'joined', ?, 1)`,
      `cm_bot_${id.channel}`, id.channel, id.bot, t2,
    );
    // Bot has read through seq 2; only seq 3 (author's message) is above cursor.
    await run(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, read_at, read_message_id, read_seq, has_unread)
       VALUES (?, ?, 1, ?, ?, 2, 1)`,
      id.bot, id.channel, t2, id.msg2,
    );

    const db = createDb(runtimeEnv.DB);
    expect(await queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(db, id.bot, id.channel, 2)).toBe(true);

    await queries.communityMessageDelete.softDeleteMessage(db, {
      messageId: id.msg3,
      channelId: id.channel,
    });

    // Bot sees zero unread/alignment block after seq 3 is soft-deleted.
    expect(await queries.communityAgentInbox.hasDeliverableUnreadForAgentScope(db, id.bot, id.channel, 2)).toBe(false);
    expect(await queries.communityAgentInbox.getLatestUnreadMessageForAgent(db, id.bot)).toBeNull();
    const unread = await queries.communityAgentInbox.listUnreadMessagesForAgent(db, id.bot, { max: 10 });
    expect(unread.filter((m) => m.channelId === id.channel)).toEqual([]);
    const history = await queries.communityAgentInbox.listMessagesBySeq(db, { channelId: id.channel }, { limit: 10 });
    expect(history.items.map((m) => m.seq)).toEqual([1, 2]);
    // Human first-peer-after-seq also skips soft-deleted seq 3.
    expect(
      await queries.communityMessage.getFirstPeerMessageAfterSeq(db, {
        channelId: id.channel,
        viewerId: id.reader,
        afterSeq: 2,
        throughSeq: 3,
      }),
    ).toBeNull();
  });
});
