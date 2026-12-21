import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAttachment, getOwnedAttachmentById, getReadableAttachmentById, listByMessageIds, listMessageAttachments } from "../../src/db/queries/community/attachment";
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
    expect(fixture.sqlite.prepare("SELECT * FROM community_message_seq WHERE channel_id = 'destination'").all()).toEqual([]);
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

  it("enforces upload_scope provenance and self-ownership for bots, work_thread, and remote_clone while preserving human forwarding", async () => {
    fixture.sqlite.exec(`
      INSERT INTO user(id, isBot, ownerUserId) VALUES
        ('owner-u', 0, NULL),
        ('bot-a', 1, 'owner-u'),
        ('bot-b', 1, 'owner-u');
      INSERT INTO community_channel(id, type, created_at) VALUES ('owner-dm', 'dm', 'now');
      INSERT INTO community_channel_member(id, channel_id, user_id, relation, added_at) VALUES
        ('dm-o', 'owner-dm', 'owner-u', 'access', 'now'),
        ('dm-b', 'owner-dm', 'bot-a', 'access', 'now');
      INSERT INTO community_server_member(id, server_id, user_id) VALUES
        ('m-o', 's1', 'owner-u'),
        ('m-ba', 's1', 'bot-a'),
        ('m-bb', 's1', 'bot-b'),
        ('m-ba2', 's2', 'bot-a');
    `);

    const humanPrivate = await upload("att-human-dm", { uploaderId: "owner-u", uploadScope: "human" });
    await send("owner-u", "owner-dm", [humanPrivate.id], { authorKind: "human" });
    // bot-a can READ owner-u's DM file, but MUST NOT attach it to any channel!
    expect(await read(humanPrivate.id, "bot-a")).toMatchObject({ id: humanPrivate.id });

    const botAOwn = await upload("att-bot-a", { uploaderId: "bot-a", uploadScope: "bot" });
    const botAInboundHuman = await upload("att-bot-a-inbound", { uploaderId: "bot-a", uploadScope: "human" });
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
    const ownerWorkThread = await upload("att-wt", { uploaderId: "owner-u", uploadScope: "work_thread" });

    // 1A: Bot send rejects human DM file, other bot's file, inbound 'human' file, 'work_thread' file, and 'remote_clone' file
    for (const forbiddenId of [humanPrivate.id, botBOwn.id, botAInboundHuman.id, ownerWorkThread.id, botARemoteB.id]) {
      const err = await send("bot-a", "destination", [forbiddenId], { authorKind: "bot" }).catch((e) => e);
      expect(isMessageAttachmentConflict(err)).toBe(true);
    }
    expect(fixture.sqlite.prepare("SELECT count(*) AS n FROM community_message WHERE channel_id = 'destination'").get()).toEqual({ n: 0 });

    // Bot send succeeds for its own 'bot'-scoped upload
    const botOk = await send("bot-a", "destination", [botAOwn.id], { authorKind: "bot" });
    expect((await listMessageAttachments(fixture.db, botOk!.id)).map((r) => r.id)).toEqual([botAOwn.id]);

    // 1D: work_thread scope rejects owner's 'human' browser upload and allows owner's 'work_thread' upload
    const wtHumanErr = await send("owner-u", "channel", [humanPrivate.id], {
      authorKind: "human",
      attachmentUploadScope: "work_thread",
    }).catch((e) => e);
    expect(isMessageAttachmentConflict(wtHumanErr)).toBe(true);
    const wtOk = await send("owner-u", "channel", [ownerWorkThread.id], {
      authorKind: "human",
      attachmentUploadScope: "work_thread",
    });
    expect((await listMessageAttachments(fixture.db, wtOk!.id)).map((r) => r.id)).toEqual([ownerWorkThread.id]);

    // Human forwarding still succeeds for readable human & bot attachments, and rejects remote_clone
    const fwdOk = await send("owner-u", "channel", [humanPrivate.id, botBOwn.id], { authorKind: "human" });
    expect((await listMessageAttachments(fixture.db, fwdOk!.id)).map((r) => r.id)).toEqual([humanPrivate.id, botBOwn.id]);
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
      await getOwnedAttachmentById(fixture.db, botAInboundHuman.id, "bot-a", {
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
  });
});
