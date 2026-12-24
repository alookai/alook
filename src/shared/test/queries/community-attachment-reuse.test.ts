import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAttachment, getBotAttachableAttachmentById, getOwnedAttachmentById, getReadableAttachmentById, listByMessageIds, listMessageAttachments } from "../../src/db/queries/community/attachment";
import { createMessage, isMessageAttachmentConflict } from "../../src/db/queries/community/message";
import { communityWriteDb } from "../helpers/community-write-db";

describe("reusable files with real SQLite authorization and transactions", () => {
  let fixture: ReturnType<typeof communityWriteDb>;
  beforeEach(() => {
    fixture = communityWriteDb();
    fixture.sqlite.exec(`
      INSERT INTO user(id) VALUES ('recipient'), ('stranger');
      UPDATE community_channel SET server_id = 's1' WHERE id = 'channel';
      INSERT INTO community_channel(id, server_id, type, created_at) VALUES ('destination', 's2', 'text', 'now');
      INSERT INTO community_server_member (id, server_id, user_id) VALUES ('1','s1','author'), ('2','s1','peer'), ('3','s2','peer'), ('4','s2','recipient');
    `);
  });
  afterEach(() => fixture.sqlite.close());
  const upload = (id: string, overrides = {}) => createAttachment(fixture.db, {
    id, uploaderId: "author", filename: `${id}.pdf`, r2Key: "attachments/sha256/shared", size: 3, ...overrides,
  });
  const send = (authorId: string, channelId: string, attachmentIds: string[], overrides = {}) =>
    createMessage(fixture.db, { authorId, content: "file", channelId, attachmentIds, ...overrides });
  const read = (id: string, userId: string) => getReadableAttachmentById(fixture.db, id, userId);

  it("only the uploader can read or use an unsent file", async () => {
    await upload("a");
    expect(await read("a", "author")).toMatchObject({ id: "a" });
    expect(await read("a", "peer")).toBeNull();
    expect(await read("missing", "author")).toBeNull();
    const error = await send("peer", "destination", ["a"]).catch(e => e);
    expect(isMessageAttachmentConflict(error)).toBe(true);
    expect(fixture.sqlite.prepare("SELECT * FROM community_message").all()).toEqual([]);
  });

  it("an upload finishing after uploader deletion cannot create a dead-owner file", async () => {
    fixture.sqlite.exec("UPDATE user SET deletedAt = 'now' WHERE id = 'author'");
    await expect(upload("deleted")).rejects.toThrow("uploader no longer exists");
    fixture.sqlite.exec("DELETE FROM user WHERE id = 'author'");
    await expect(upload("missing")).rejects.toThrow("uploader no longer exists");
    expect(fixture.sqlite.prepare("SELECT * FROM community_attachment").all()).toEqual([]);
  });

  it("forwards the same ID across servers and preserves each message's order", async () => {
    await upload("a"); await upload("b", { filename: "other.pdf" });
    const source = await send("author", "channel", ["a", "b"]);
    const copies = await Promise.all([send("peer", "destination", ["b", "a"]), send("peer", "destination", ["a"])]);
    expect((await listMessageAttachments(fixture.db, source!.id)).map(r => r.id)).toEqual(["a", "b"]);
    expect((await listMessageAttachments(fixture.db, copies[0]!.id)).map(r => r.id)).toEqual(["b", "a"]);
    expect(await read("a", "recipient")).toMatchObject({ filename: "a.pdf" });
    expect(await read("a", "stranger")).toBeNull();
    fixture.sqlite.prepare("DELETE FROM community_message WHERE id = ?").run(source!.id);
    expect(await read("a", "recipient")).not.toBeNull();
    fixture.sqlite.prepare("DELETE FROM community_message WHERE channel_id = 'destination'").run();
    expect(await read("a", "author")).toBeNull();
    expect(await read("b", "author")).toBeNull();
  });

  it("rechecks source revocation at the message commit boundary", async () => {
    await upload("a"); await send("author", "channel", ["a"]);
    expect(await read("a", "peer")).not.toBeNull();
    const batch = fixture.db.batch.bind(fixture.db);
    fixture.db.batch = ((statements: any[]) => {
      fixture.sqlite.prepare("DELETE FROM community_server_member WHERE server_id = 's1' AND user_id = 'peer'").run();
      return batch(statements as any);
    }) as any;
    const error = await send("peer", "destination", ["a"]).catch(e => e);
    expect(isMessageAttachmentConflict(error)).toBe(true);
    expect(fixture.sqlite.prepare("SELECT * FROM community_message WHERE channel_id = 'destination'").all()).toEqual([]);
    expect(fixture.sqlite.prepare("SELECT last_seq FROM community_channel WHERE id = 'destination'").get()).toEqual({ last_seq: 0 });
  });

  it("last-reference deletion cannot race a stale forwarding permission proof", async () => {
    await upload("a"); const source = await send("author", "channel", ["a"]);
    expect(await read("a", "peer")).not.toBeNull();
    fixture.sqlite.prepare("DELETE FROM community_message WHERE id = ?").run(source!.id);
    const error = await send("peer", "destination", ["a"]).catch(e => e);
    expect(isMessageAttachmentConflict(error)).toBe(true);
    expect(fixture.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    await upload("draft");
    fixture.sqlite.exec("DELETE FROM community_channel WHERE id = 'destination'");
    expect(await read("draft", "author")).not.toBeNull();
  });

  it("a deleted actor cannot retain uploader or source access while another reader can use the file", async () => {
    await upload("a"); await send("author", "channel", ["a"]);
    await send("peer", "destination", ["a"]);
    fixture.sqlite.exec("UPDATE user SET deletedAt = 'now' WHERE id = 'author'");
    expect(await read("a", "author")).toBeNull();
    expect(await read("a", "recipient")).not.toBeNull();
    fixture.sqlite.exec("UPDATE user SET deletedAt = 'now' WHERE id = 'peer'");
    expect(await read("a", "peer")).toBeNull();
    const error = await send("peer", "destination", ["a"]).catch(e => e);
    expect(isMessageAttachmentConflict(error)).toBe(true);
    expect(fixture.sqlite.prepare("SELECT count(*) AS count FROM community_message WHERE channel_id = 'destination'").get()).toEqual({ count: 1 });
  });

  it("private forum children inherit the parent access roster; removal takes effect", async () => {
    await upload("a");
    fixture.sqlite.exec(`
      INSERT INTO community_category VALUES ('private', 1);
      UPDATE community_channel SET category_id = 'private', type = 'forum', creator_id = 'author' WHERE id = 'channel';
      INSERT INTO community_channel(id, server_id, type, parent_channel_id, created_at) VALUES ('thread','s1','thread','channel','now');
    `);
    await send("author", "thread", ["a"]);
    expect(await read("a", "peer")).toBeNull();
    fixture.sqlite.exec("INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('private-access','channel','peer','access','now')");
    expect(await read("a", "peer")).not.toBeNull();
    fixture.sqlite.exec("DELETE FROM community_channel_member WHERE id = 'private-access'");
    expect(await read("a", "peer")).toBeNull();
  });

  it("DM participant access and either direction of blocking apply to file readers", async () => {
    await upload("a");
    fixture.sqlite.exec(`
      INSERT INTO community_channel(id,type,created_at) VALUES ('dm','dm','now');
      INSERT INTO community_channel_member(id,channel_id,user_id,relation,added_at) VALUES ('dm-a','dm','author','access','now'), ('dm-p','dm','peer','access','now');
    `);
    await send("author", "dm", ["a"]);
    expect(await read("a", "peer")).not.toBeNull();
    fixture.sqlite.exec("INSERT INTO community_friendship VALUES ('block','author','peer','blocked')");
    expect(await read("a", "peer")).toBeNull();
    fixture.sqlite.exec("UPDATE community_friendship SET requester_id = 'peer', addressee_id = 'author'");
    expect(await read("a", "peer")).toBeNull();
    expect(await read("a", "author")).not.toBeNull();
  });

  it("file metadata and shared keys are independent, and unreferenced drafts survive other deletion", async () => {
    const a = await upload("a", { thumbnailR2Key: "attachment-thumbnails/sha256/first" });
    const b = await upload("b", { filename: "renamed.pdf", thumbnailR2Key: "attachment-thumbnails/sha256/second" });
    expect(a.id).not.toBe(b.id); expect(a.r2Key).toBe(b.r2Key);
    const source = await send("author", "channel", ["a"]);
    fixture.sqlite.prepare("DELETE FROM community_message WHERE id = ?").run(source!.id);
    expect(await read("a", "author")).toBeNull();
    expect(await read("b", "author")).toMatchObject({ filename: "renamed.pdf", r2Key: a.r2Key });
  });

  it("populates uploaderOwnerUserId for active bots and returns null for human or deleted uploaders", async () => {
    fixture.sqlite.exec(`
      INSERT INTO user(id, isBot, ownerUserId, deletedAt) VALUES
        ('owner-1', 0, NULL, NULL),
        ('bot-active', 1, 'owner-1', NULL),
        ('bot-soft-deleted', 1, 'owner-1', NULL),
        ('bot-hard-deleted', 1, 'owner-1', NULL);
      INSERT INTO community_server_member (id, server_id, user_id) VALUES
        ('5', 's1', 'bot-active'),
        ('6', 's1', 'bot-soft-deleted'),
        ('7', 's1', 'bot-hard-deleted');
    `);

    await upload("att-bot", { uploaderId: "bot-active", piiFilters: '[{"filterId":"f1","filterName":"Keys"}]' });
    await upload("att-human", { uploaderId: "author" });
    await upload("att-soft", { uploaderId: "bot-soft-deleted", piiFilters: '[{"filterId":"f1","filterName":"Keys"}]' });
    await upload("att-hard", { uploaderId: "bot-hard-deleted", piiFilters: '[{"filterId":"f1","filterName":"Keys"}]' });

    const m1 = await send("bot-active", "channel", ["att-bot"]);
    const m2 = await send("author", "channel", ["att-human"]);
    const m3 = await send("bot-soft-deleted", "channel", ["att-soft"]);
    const m4 = await send("bot-hard-deleted", "channel", ["att-hard"]);

    fixture.sqlite.exec("UPDATE user SET deletedAt = '2026-12-13T00:00:00Z' WHERE id = 'bot-soft-deleted'");
    fixture.sqlite.exec("DELETE FROM community_message WHERE id = '" + m4!.id + "'");
    // Re-attach att-hard via a new message? Keep m4 referencing att-hard by removing only the user row with foreign keys checked:
    // Actually test both: soft-deleted uploader on active message, and missing user row via unlinked uploader_id.
    fixture.sqlite.exec(`
      INSERT INTO community_attachment(id, uploader_id, r2_key, filename, size, pii_filters, created_at)
        VALUES ('att-orphan', 'bot-missing-user', 'attachments/sha256/orphan', 'orphan.txt', 10, '[{"filterId":"f1","filterName":"Keys"}]', 'now');
      INSERT INTO community_message_attachment(message_id, attachment_id, position)
        VALUES ('${m2!.id}', 'att-orphan', 1);
    `);

    const singleRows = await listMessageAttachments(fixture.db, m1!.id);
    expect(singleRows).toHaveLength(1);
    expect(singleRows[0]).toMatchObject({
      id: "att-bot",
      uploaderId: "bot-active",
      uploaderOwnerUserId: "owner-1",
      piiFilters: '[{"filterId":"f1","filterName":"Keys"}]',
    });

    const batchRows = await listByMessageIds(fixture.db, [m1!.id, m2!.id, m3!.id]);
    const byId = new Map(batchRows.map((row) => [row.id, row]));
    expect(byId.get("att-bot")?.uploaderOwnerUserId).toBe("owner-1");
    expect(byId.get("att-human")?.uploaderOwnerUserId).toBeNull();
    expect(byId.get("att-soft")?.uploaderOwnerUserId).toBeNull();
    expect(byId.get("att-orphan")?.uploaderOwnerUserId).toBeNull();
  });

  it("enforces channelId scoping and requireHuman on getReadableAttachmentById", async () => {
    fixture.sqlite.exec(`
      INSERT INTO user(id, isBot) VALUES ('bot-reader', 1);
      INSERT INTO community_server_member (id, server_id, user_id) VALUES ('8', 's1', 'bot-reader');
    `);
    await upload("html-draft", { filename: "draft.html", contentType: "text/html" });
    await upload("html-sent", { filename: "report.html", contentType: "text/html" });
    await send("author", "channel", ["html-sent"]);

    expect(
      await getReadableAttachmentById(fixture.db, "html-sent", "peer", {
        requireHuman: true,
        channelId: "channel",
      }),
    ).toMatchObject({ id: "html-sent" });

    // Wrong channelId is denied for both member and original uploader once attached
    expect(
      await getReadableAttachmentById(fixture.db, "html-sent", "peer", {
        requireHuman: true,
        channelId: "destination",
      }),
    ).toBeNull();
    expect(
      await getReadableAttachmentById(fixture.db, "html-sent", "author", {
        requireHuman: true,
        channelId: "destination",
      }),
    ).toBeNull();

    // Unattached draft remains readable by its human uploader
    expect(
      await getReadableAttachmentById(fixture.db, "html-draft", "author", {
        requireHuman: true,
        channelId: "channel",
      }),
    ).toMatchObject({ id: "html-draft" });
    expect(
      await getReadableAttachmentById(fixture.db, "html-draft", "peer", {
        requireHuman: true,
        channelId: "channel",
      }),
    ).toBeNull();

    // Bots can read attachments normally, but requireHuman rejects them
    expect(await read("html-sent", "bot-reader")).toMatchObject({ id: "html-sent" });
    expect(
      await getReadableAttachmentById(fixture.db, "html-sent", "bot-reader", {
        requireHuman: true,
        channelId: "channel",
      }),
    ).toBeNull();
  });

  it("strictly blocks bots from forwarding 1:1 DM, group_dm, group_dm thread, and work_thread human attachments outward while allowing shared server reuse, same-channel reuse, and remote_clone isolation", async () => {
    fixture.sqlite.exec(`
      INSERT INTO user(id, isBot, ownerUserId) VALUES
        ('owner-u', 0, NULL),
        ('other-u', 0, NULL),
        ('bot-a', 1, 'owner-u'),
        ('bot-b', 1, 'owner-u');
      INSERT INTO community_bot_binding(user_id, is_active) VALUES
        ('bot-a', 1),
        ('bot-b', 1);
      INSERT INTO community_channel(id, type, creator_id, created_at) VALUES
        ('owner-dm', 'dm', NULL, 'now'),
        ('other-dm', 'dm', NULL, 'now'),
        ('gdm-1', 'group_dm', 'owner-u', 'now'),
        ('wt-1', 'work_thread', 'owner-u', 'now');
      INSERT INTO community_channel_member(id, channel_id, user_id, relation, added_at) VALUES
        ('dm-o', 'owner-dm', 'owner-u', 'access', 'now'),
        ('dm-b', 'owner-dm', 'bot-a', 'access', 'now'),
        ('dm2-o', 'other-dm', 'other-u', 'access', 'now'),
        ('dm2-b', 'other-dm', 'bot-a', 'access', 'now'),
        ('gdm-o', 'gdm-1', 'owner-u', 'access', 'now'),
        ('gdm-b', 'gdm-1', 'bot-a', 'access', 'now'),
        ('wt-o', 'wt-1', 'owner-u', 'access', 'now'),
        ('wt-b', 'wt-1', 'bot-a', 'access', 'now');
      INSERT INTO community_server_member(id, server_id, user_id) VALUES
        ('m-o', 's1', 'owner-u'),
        ('m-ba', 's1', 'bot-a'),
        ('m-bb', 's1', 'bot-b'),
        ('m-ba2', 's2', 'bot-a');
    `);

    const humanDmFile = await upload("att-human-dm", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "owner-dm", [humanDmFile.id], { authorKind: "human" });
    const humanServerFile = await upload("att-human-server", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "channel", [humanServerFile.id], { authorKind: "human" });
    const humanGroupDmFile = await upload("att-human-gdm", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "gdm-1", [humanGroupDmFile.id], { authorKind: "human" });
    const humanWorkThreadFile = await upload("att-human-wt", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "wt-1", [humanWorkThreadFile.id], { authorKind: "human" });
    const humanUnsentDraft = await upload("att-human-unsent", { uploaderId: "owner-u", uploadScope: "human" });

    // bot-a can READ owner-u's 1:1 DM file, and CAN reuse it within the SAME 1:1 DM
    expect(await read(humanDmFile.id, "bot-a")).toMatchObject({ id: humanDmFile.id });
    const sameDmOk = await send("bot-a", "owner-dm", [humanDmFile.id], { authorKind: "bot" });
    expect((await listMessageAttachments(fixture.db, sameDmOk!.id)).map((r) => r.id)).toEqual([humanDmFile.id]);

    const botAOwn = await upload("att-bot-a", { uploaderId: "bot-a", uploadScope: "bot" });
    const botAInboundDm = await upload("att-bot-a-inbound", { uploaderId: "bot-a", uploadScope: "human" });
    await send("bot-a", "owner-dm", [botAInboundDm.id], { authorKind: "human" });
    const botARemoteB = await upload("att-bot-a-remote-b", {
      uploaderId: "bot-a",
      uploadScope: "remote_clone",
      remoteMachineId: "cm_B",
    });
    const botARemoteC = await upload("att-bot-a-remote-c", {
      uploaderId: "bot-a",
      uploadScope: "remote_clone",
      remoteMachineId: "cm_C",
    });
    const botBOwn = await upload("att-bot-b", { uploaderId: "bot-b", uploadScope: "bot" });
    await send("bot-b", "channel", [botBOwn.id], { authorKind: "bot" });
    const ownerWorkThreadUpload = await upload("att-wt", { uploaderId: "owner-u", uploadScope: "work_thread" });

    // Add a group_dm side thread (type='thread', server_id IS NULL) to verify private side-thread isolation
    fixture.sqlite.exec(`
      INSERT INTO community_channel(id, type, parent_channel_id, created_at) VALUES ('gdm-thread-1', 'thread', 'gdm-1', 'now');
    `);
    const humanGroupDmThreadFile = await upload("att-human-gdm-thread", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "gdm-thread-1", [humanGroupDmThreadFile.id], { authorKind: "human" });

    // 1A: Bot MUST NOT forward 1:1 DM, group_dm, group_dm side-thread, work_thread human attachments,
    // unsent human drafts, or remote_clone attachments outward
    for (const forbiddenId of [
      humanDmFile.id,
      botAInboundDm.id,
      humanGroupDmFile.id,
      humanGroupDmThreadFile.id,
      humanWorkThreadFile.id,
      humanUnsentDraft.id,
      botARemoteB.id,
    ]) {
      const err = await send("bot-a", "destination", [forbiddenId], { authorKind: "bot" }).catch((e) => e);
      expect(isMessageAttachmentConflict(err), `${forbiddenId} -> destination`).toBe(true);
      expect(await getBotAttachableAttachmentById(fixture.db, forbiddenId, "bot-a")).toBeNull();
    }
    expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM community_message WHERE channel_id = 'destination'").get()).toEqual({ n: 0 });
    // Same-channel reuse inside group_dm / work_thread / group_dm side-thread remains permitted
    expect(await getBotAttachableAttachmentById(fixture.db, humanGroupDmFile.id, "bot-a", { targetChannelId: "gdm-1" })).toMatchObject({ id: humanGroupDmFile.id });
    expect(await getBotAttachableAttachmentById(fixture.db, humanWorkThreadFile.id, "bot-a", { targetChannelId: "wt-1" })).toMatchObject({ id: humanWorkThreadFile.id });
    expect(await getBotAttachableAttachmentById(fixture.db, humanGroupDmThreadFile.id, "bot-a", { targetChannelId: "gdm-thread-1" })).toMatchObject({ id: humanGroupDmThreadFile.id });

    // 1B: Bot CAN freely reuse/forward shared server-channel, sibling-bot channel, and its own 'bot' uploads!
    for (const allowedId of [humanServerFile.id, botBOwn.id, botAOwn.id]) {
      expect(await getBotAttachableAttachmentById(fixture.db, allowedId, "bot-a")).toMatchObject({ id: allowedId });
    }
    const botFwdOk = await send(
      "bot-a",
      "destination",
      [humanServerFile.id, botBOwn.id, botAOwn.id],
      { authorKind: "bot" },
    );
    expect((await listMessageAttachments(fixture.db, botFwdOk!.id)).map((r) => r.id)).toEqual([
      humanServerFile.id,
      botBOwn.id,
      botAOwn.id,
    ]);

    // 1D: work_thread scope blocks owner's 1:1 DM & cross-thread work_thread files outward,
    // allows owner's 'work_thread' upload & shared server files, and scopes work_thread_machine reads strictly to wt-1
    const wtDmErr = await send("owner-u", "destination", [humanDmFile.id], {
      authorKind: "human",
      attachmentUploadScope: "work_thread",
    }).catch((e) => e);
    expect(isMessageAttachmentConflict(wtDmErr)).toBe(true);
    const wtPrivateOutErr = await send("owner-u", "destination", [humanWorkThreadFile.id], {
      authorKind: "human",
      attachmentUploadScope: "work_thread",
    }).catch((e) => e);
    expect(isMessageAttachmentConflict(wtPrivateOutErr)).toBe(true);
    const wtOk = await send("owner-u", "channel", [ownerWorkThreadUpload.id, humanServerFile.id], {
      authorKind: "human",
      attachmentUploadScope: "work_thread",
    });
    expect((await listMessageAttachments(fixture.db, wtOk!.id)).map((r) => r.id)).toEqual([
      ownerWorkThreadUpload.id,
      humanServerFile.id,
    ]);
    // Scoped work_thread_machine read allows wt-1 attachment and unattached work_thread upload, blocks DM/group_dm/remote_clone
    const ownerWorkThreadDraft = await upload("att-wt-draft", { uploaderId: "owner-u", uploadScope: "work_thread" });
    const ownerRemoteClone = await upload("att-owner-rc", { uploaderId: "owner-u", uploadScope: "remote_clone" });
    const wtReadOpts = { channelId: "wt-1", ownUploadScope: "work_thread" as const, excludeRemoteClone: true };
    expect(await getReadableAttachmentById(fixture.db, humanWorkThreadFile.id, "owner-u", wtReadOpts)).toMatchObject({ id: humanWorkThreadFile.id });
    expect(await getReadableAttachmentById(fixture.db, ownerWorkThreadDraft.id, "owner-u", wtReadOpts)).toMatchObject({ id: ownerWorkThreadDraft.id });
    expect(await getReadableAttachmentById(fixture.db, humanDmFile.id, "owner-u", wtReadOpts)).toBeNull();
    expect(await getReadableAttachmentById(fixture.db, humanGroupDmFile.id, "owner-u", wtReadOpts)).toBeNull();
    expect(await getReadableAttachmentById(fixture.db, ownerRemoteClone.id, "owner-u", wtReadOpts)).toBeNull();

    // Human forwarding still succeeds for readable 1:1 DM & server attachments, and rejects remote_clone
    const fwdOk = await send("owner-u", "channel", [humanDmFile.id, botBOwn.id], { authorKind: "human" });
    expect((await listMessageAttachments(fixture.db, fwdOk!.id)).map((r) => r.id)).toEqual([humanDmFile.id, botBOwn.id]);
    const humanRemoteErr = await send("owner-u", "channel", [botARemoteB.id], { authorKind: "human" }).catch((e) => e);
    expect(isMessageAttachmentConflict(humanRemoteErr)).toBe(true);

    // 2: Remote clone scoped lookup isolates cloud ('bot'/'human') and cross-machine ('cm_C') attachments
    expect(
      await getOwnedAttachmentById(fixture.db, botARemoteB.id, "bot-a", {
        uploadScope: "remote_clone",
        remoteMachineId: "cm_B",
      }),
    ).toMatchObject({ id: botARemoteB.id, uploadScope: "remote_clone", remoteMachineId: "cm_B" });
    expect(
      await getOwnedAttachmentById(fixture.db, botAOwn.id, "bot-a", {
        uploadScope: "remote_clone",
        remoteMachineId: "cm_B",
      }),
    ).toBeNull();
    expect(
      await getOwnedAttachmentById(fixture.db, botAInboundDm.id, "bot-a", {
        uploadScope: "remote_clone",
        remoteMachineId: "cm_B",
      }),
    ).toBeNull();
    expect(
      await getOwnedAttachmentById(fixture.db, botARemoteC.id, "bot-a", {
        uploadScope: "remote_clone",
        remoteMachineId: "cm_B",
      }),
    ).toBeNull();
    expect(
      await getOwnedAttachmentById(fixture.db, botARemoteB.id, "bot-b", {
        uploadScope: "remote_clone",
        remoteMachineId: "cm_B",
      }),
    ).toBeNull();
    // Main bot on Machine A can still read Machine B's remote_clone attachment for download
    expect(await read(botARemoteB.id, "bot-a")).toMatchObject({ id: botARemoteB.id });

    // 3: Private-category (community_category.private = 1) channels & their side threads cannot be exfiltrated outward by bots
    fixture.sqlite.exec(`
      INSERT INTO community_category(id, private) VALUES ('cat-priv', 1), ('cat-pub', 0);
      INSERT INTO community_channel(id, server_id, category_id, type, creator_id, created_at) VALUES
        ('priv-ch', 's1', 'cat-priv', 'text', 'owner-u', 'now'),
        ('pub-cat-ch', 's1', 'cat-pub', 'text', 'owner-u', 'now');
      INSERT INTO community_channel(id, server_id, parent_channel_id, type, creator_id, created_at) VALUES
        ('priv-thread', 's1', 'priv-ch', 'thread', 'owner-u', 'now');
      INSERT INTO community_channel_member(id, channel_id, user_id, relation, added_at) VALUES
        ('priv-o', 'priv-ch', 'owner-u', 'access', 'now'),
        ('priv-ba', 'priv-ch', 'bot-a', 'access', 'now');
    `);
    const privChFile = await upload("att-priv-ch", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "priv-ch", [privChFile.id], { authorKind: "human" });
    const privThreadFile = await upload("att-priv-thread", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "priv-thread", [privThreadFile.id], { authorKind: "human" });
    const pubCatFile = await upload("att-pub-cat", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "pub-cat-ch", [pubCatFile.id], { authorKind: "human" });

    // Bot can still read private-category attachments and reuse them inside the SAME channel/thread
    expect(await read(privChFile.id, "bot-a")).toMatchObject({ id: privChFile.id });
    expect(await read(privThreadFile.id, "bot-a")).toMatchObject({ id: privThreadFile.id });
    expect(await getBotAttachableAttachmentById(fixture.db, privChFile.id, "bot-a", { targetChannelId: "priv-ch" })).toMatchObject({ id: privChFile.id });
    expect(await getBotAttachableAttachmentById(fixture.db, privThreadFile.id, "bot-a", { targetChannelId: "priv-thread" })).toMatchObject({ id: privThreadFile.id });
    const samePrivOk = await send("bot-a", "priv-ch", [privChFile.id], { authorKind: "bot" });
    expect((await listMessageAttachments(fixture.db, samePrivOk!.id)).map((r) => r.id)).toEqual([privChFile.id]);

    // Bot CANNOT exfiltrate private-category or side-thread attachments to another channel, stranger DM, Page, or external-send
    for (const privId of [privChFile.id, privThreadFile.id]) {
      expect(await getBotAttachableAttachmentById(fixture.db, privId, "bot-a")).toBeNull();
      const crossChErr = await send("bot-a", "destination", [privId], { authorKind: "bot" }).catch((e) => e);
      expect(isMessageAttachmentConflict(crossChErr), `${privId} -> destination`).toBe(true);
      const dmErr = await send("bot-a", "other-dm", [privId], { authorKind: "bot" }).catch((e) => e);
      expect(isMessageAttachmentConflict(dmErr), `${privId} -> other-dm`).toBe(true);
    }
    expect(await getBotAttachableAttachmentById(fixture.db, privThreadFile.id, "bot-a", { targetChannelId: "priv-ch" })).toBeNull();

    // Non-private category (private = 0) shared server channel attachment remains reusable across channels
    expect(await getBotAttachableAttachmentById(fixture.db, pubCatFile.id, "bot-a")).toMatchObject({ id: pubCatFile.id });
    const pubCatFwd = await send("bot-a", "destination", [pubCatFile.id], { authorKind: "bot" });
    expect((await listMessageAttachments(fixture.db, pubCatFwd!.id)).map((r) => r.id)).toEqual([pubCatFile.id]);

    // 4: Bot's OWN uploadScope='bot' attachments posted in private scopes
    // MUST NOT short-circuit uploaderReadable outward, while unattached & public-channel bot uploads work.
    const botOwnDm = await upload("att-bot-own-dm", { uploaderId: "bot-a", uploadScope: "bot" });
    await send("bot-a", "owner-dm", [botOwnDm.id], { authorKind: "bot" });
    const botOwnPrivCh = await upload("att-bot-own-priv", { uploaderId: "bot-a", uploadScope: "bot" });
    await send("bot-a", "priv-ch", [botOwnPrivCh.id], { authorKind: "bot" });
    const botOwnGdm = await upload("att-bot-own-gdm", { uploaderId: "bot-a", uploadScope: "bot" });
    await send("bot-a", "gdm-1", [botOwnGdm.id], { authorKind: "bot" });
    const botOwnPubCh = await upload("att-bot-own-pub", { uploaderId: "bot-a", uploadScope: "bot" });
    await send("bot-a", "channel", [botOwnPubCh.id], { authorKind: "bot" });
    const botOwnFresh = await upload("att-bot-own-fresh", { uploaderId: "bot-a", uploadScope: "bot" });

    // Same-channel reuse of bot's own private attachment still succeeds
    expect(
      await getBotAttachableAttachmentById(fixture.db, botOwnDm.id, "bot-a", { targetChannelId: "owner-dm" }),
    ).toMatchObject({ id: botOwnDm.id });
    expect(
      await getBotAttachableAttachmentById(fixture.db, botOwnPrivCh.id, "bot-a", { targetChannelId: "priv-ch" }),
    ).toMatchObject({ id: botOwnPrivCh.id });
    // Outward forwarding of bot's own private attachment to public channel, other DM, Page, or external-send MUST fail
    for (const privOwnId of [botOwnDm.id, botOwnPrivCh.id, botOwnGdm.id]) {
      expect(await getBotAttachableAttachmentById(fixture.db, privOwnId, "bot-a"), `${privOwnId} external`).toBeNull();
      const errPub = await send("bot-a", "destination", [privOwnId], { authorKind: "bot" }).catch((e) => e);
      expect(isMessageAttachmentConflict(errPub), `${privOwnId} -> destination`).toBe(true);
      const errOtherDm = await send("bot-a", "other-dm", [privOwnId], { authorKind: "bot" }).catch((e) => e);
      expect(isMessageAttachmentConflict(errOtherDm), `${privOwnId} -> other-dm`).toBe(true);
    }
    // Unattached fresh bot upload and bot upload posted in normal public server channel remain attachable/forwardable
    expect(await getBotAttachableAttachmentById(fixture.db, botOwnFresh.id, "bot-a")).toMatchObject({
      id: botOwnFresh.id,
    });
    expect(await getBotAttachableAttachmentById(fixture.db, botOwnPubCh.id, "bot-a")).toMatchObject({
      id: botOwnPubCh.id,
    });
    const pubOwnFwd = await send("bot-a", "destination", [botOwnPubCh.id, botOwnFresh.id], { authorKind: "bot" });
    expect((await listMessageAttachments(fixture.db, pubOwnFwd!.id)).map((r) => r.id)).toEqual([
      botOwnPubCh.id,
      botOwnFresh.id,
    ]);

    // 5: Owner's work_thread upload posted inside wt-1 cannot leak outward via work_thread or bot scope
    const wtPosted = await upload("att-wt-posted", { uploaderId: "owner-u", uploadScope: "work_thread" });
    await send("owner-u", "wt-1", [wtPosted.id], { authorKind: "human", attachmentUploadScope: "work_thread" });
    expect(
      await getBotAttachableAttachmentById(fixture.db, wtPosted.id, "owner-u", { ownUploadScope: "work_thread" }),
    ).toBeNull();
    const wtLeakErr = await send("owner-u", "destination", [wtPosted.id], {
      authorKind: "human",
      attachmentUploadScope: "work_thread",
    }).catch((e) => e);
    expect(isMessageAttachmentConflict(wtLeakErr)).toBe(true);
    expect(await getBotAttachableAttachmentById(fixture.db, ownerWorkThreadUpload.id, "bot-a")).toBeNull();

    // 6: Unscanned inbound IM attachment (uploadScope='im_inbound') is readable by the bot for local download,
    // but NEVER directly attachable/forwardable to any channel, DM, Page, or external-send
    const imInbound = await upload("att-im-inbound", {
      uploaderId: "bot-a",
      uploadScope: "im_inbound",
    });
    expect(await read(imInbound.id, "bot-a")).toMatchObject({ id: imInbound.id });
    expect(await getBotAttachableAttachmentById(fixture.db, imInbound.id, "bot-a")).toBeNull();
    expect(
      await getBotAttachableAttachmentById(fixture.db, imInbound.id, "bot-a", { targetChannelId: "owner-dm" }),
    ).toBeNull();
    const imPubErr = await send("bot-a", "destination", [imInbound.id], { authorKind: "bot" }).catch((e) => e);
    expect(isMessageAttachmentConflict(imPubErr)).toBe(true);
    const imDmErr = await send("bot-a", "owner-dm", [imInbound.id], { authorKind: "bot" }).catch((e) => e);
    expect(isMessageAttachmentConflict(imDmErr)).toBe(true);
  });
});
