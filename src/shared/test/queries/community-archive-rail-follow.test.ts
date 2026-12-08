import { describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import * as botQueries from "../../src/db/queries/community/bot";
import * as botFollowQueries from "../../src/db/queries/community/bot-follow";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as deleteMediaQueries from "../../src/db/queries/community/delete-media";
import * as memberQueries from "../../src/db/queries/community/member";
import * as messageQueries from "../../src/db/queries/community/message";
import * as messageTagQueries from "../../src/db/queries/community/message-tag";
import * as serverQueries from "../../src/db/queries/community/server";
import * as serverRailQueries from "../../src/db/queries/community/server-rail";
import { projectServerRailCommit } from "../../src/community/server-rail";

describe("PR C query plans & invariants (F3 archive, F4 rail cleanup, F6 bot follow cleanup)", () => {
  it("exercises archive tag sync, rail pruning, empty folder cleanup, follow upsert/cleanup, and bot soft-delete cleanly", async () => {
    const { sqlite, db } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt, isBot, discriminator) VALUES
          ('u_owner', 'Owner', 'owner@example.test', 1, '2026-01-01', '2026-01-01', 0, '1001'),
          ('u_member', 'Member', 'member@example.test', 1, '2026-01-01', '2026-01-01', 0, '1002');
        INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at)
        VALUES ('m1', 'u_owner', 'Mac', 'mac.local', 'darwin', 'arm64', '["codex"]', 'online', '2026-01-01', '2026-01-01');
      `);

      const { botId } = await botQueries.createBot(db, {
        ownerId: "u_owner",
        name: "HelperBot",
        machineId: "m1",
        runtime: "codex",
      });
      const { server: s1 } = await serverQueries.createServer(db, { name: "S1", ownerId: "u_owner" });
      const { server: s2 } = await serverQueries.createServer(db, { name: "S2", ownerId: "u_owner" });
      const memberS1 = await memberQueries.addMember(db, { serverId: s1.id, userId: "u_member" });
      await memberQueries.addMember(db, { serverId: s2.id, userId: "u_member" });
      await memberQueries.addMember(db, { serverId: s1.id, userId: botId });
      await memberQueries.addMember(db, { serverId: s2.id, userId: botId });

      // F3: addMessageTag, removeMessageTag, replaceMessageTags with threadId
      const forum = await channelQueries.createChannel(db, { serverId: s1.id, name: "forum", type: "forum" });
      const threadId = "th_f3_unit";
      const opener = await messageQueries.createMessage(db, {
        channelId: forum.id,
        authorId: "u_owner",
        content: "Opener",
        forumThread: { id: threadId, serverId: s1.id, name: "Opener" },
      });
      await messageTagQueries.addMessageTag(db, { messageId: opener.id, channelId: forum.id, threadId, tag: "archived" });
      expect((sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(threadId) as { archived: number }).archived).toBe(1);
      await messageTagQueries.removeMessageTag(db, { messageId: opener.id, threadId, tag: "archived" });
      expect((sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(threadId) as { archived: number }).archived).toBe(0);
      await messageTagQueries.replaceMessageTags(db, { messageId: opener.id, channelId: forum.id, threadId, tags: ["archived"] });
      expect((sqlite.prepare("SELECT archived FROM community_channel WHERE id = ?").get(threadId) as { archived: number }).archived).toBe(1);

      // F6: concurrent onConflictDoUpdate follow upsert
      await botFollowQueries.buildSetBotChannelFollowStatement(db, {
        botId,
        channelId: threadId,
        serverId: s1.id,
        now: "2026-01-01T00:00:00.000Z",
      });
      await botFollowQueries.buildSetBotChannelFollowStatement(db, {
        botId,
        channelId: threadId,
        serverId: s1.id,
        now: "2026-01-01T00:05:00.000Z",
      });
      expect(await botQueries.listBotChannelFollowTargets(db, botId, "u_owner")).toEqual([
        { channelId: threadId, serverId: s1.id },
      ]);

      // F4 + F6: removeMemberAndOwnerBots prunes rail + folders + bot follows
      const snap = await serverRailQueries.readServerRailSnapshot(db, "u_member");
      const created = projectServerRailCommit(
        snap,
        { commands: [{ kind: "create-folder", clientId: "c1", name: "F", serverIds: [s1.id] }] },
        () => "fld_1",
      );
      if (!created.ok) throw new Error(created.error);
      await serverRailQueries.applyServerRailProjection(db, "u_member", created.value);
      const snap2 = await serverRailQueries.readServerRailSnapshot(db, "u_member");
      const reordered = projectServerRailCommit(
        snap2,
        { commands: [{ kind: "reorder-top-level", entries: [{ kind: "folder", id: "fld_1" }, { kind: "server", id: s2.id }] }] },
        () => "unused",
      );
      if (!reordered.ok) throw new Error(reordered.error);
      await serverRailQueries.applyServerRailProjection(db, "u_member", reordered.value);

      const removed = await memberQueries.removeMemberAndOwnerBots(db, memberS1.id, s1.id, "u_member", [botId]);
      expect(removed?.removedBotFollows).toEqual([{ botId, channelId: threadId, serverId: s1.id }]);
      expect(
        JSON.parse((sqlite.prepare("SELECT entries FROM community_server_rail WHERE user_id = 'u_member'").get() as { entries: string }).entries),
      ).toEqual([{ kind: "server", id: s2.id }]);

      // F6: private channel follow removal via deleteChannelMemberAndChildParticipants
      const priv = await channelQueries.createChannel(db, {
        serverId: s2.id,
        name: "priv",
        type: "text",
        creatorId: "u_owner",
      });
      await channelQueries.createChannelMember(db, { channelId: priv.id, userId: botId, relation: "access" });
      await botFollowQueries.buildSetBotChannelFollowStatement(db, { botId, channelId: priv.id, serverId: s2.id });
      const privRemoval = await channelQueries.deleteChannelMemberAndChildParticipants(db, priv.id, botId);
      expect(privRemoval).toMatchObject({
        status: "removed",
        removedFollows: [{ botId, channelId: priv.id, serverId: s2.id }],
      });

      // F6: softDeleteBot deletes remaining follows
      const pub2 = await channelQueries.createChannel(db, { serverId: s2.id, name: "pub2", type: "text" });
      await botFollowQueries.buildSetBotChannelFollowStatement(db, { botId, channelId: pub2.id, serverId: s2.id });
      expect(await botQueries.softDeleteBot(db, botId, "u_owner")).toBe(true);
      expect(sqlite.prepare("SELECT * FROM community_bot_channel_follow WHERE bot_id = ?").all(botId)).toEqual([]);

      // F4: deleteServerWithMedia cleans empty folders + prunes rail JSON
      const ownerSnap = await serverRailQueries.readServerRailSnapshot(db, "u_owner");
      const ownerFolder = projectServerRailCommit(
        ownerSnap,
        { commands: [{ kind: "create-folder", clientId: "c2", name: "OF", serverIds: [s1.id] }] },
        () => "fld_owner",
      );
      if (!ownerFolder.ok) throw new Error(ownerFolder.error);
      await serverRailQueries.applyServerRailProjection(db, "u_owner", ownerFolder.value);
      const ownerSnap2 = await serverRailQueries.readServerRailSnapshot(db, "u_owner");
      const ownerReordered = projectServerRailCommit(
        ownerSnap2,
        { commands: [{ kind: "reorder-top-level", entries: [{ kind: "folder", id: "fld_owner" }, { kind: "server", id: s2.id }] }] },
        () => "unused",
      );
      if (!ownerReordered.ok) throw new Error(ownerReordered.error);
      await serverRailQueries.applyServerRailProjection(db, "u_owner", ownerReordered.value);

      const deletedServer = await deleteMediaQueries.deleteServerWithMedia(db, { serverId: s1.id, ownerId: "u_owner" });
      expect(deletedServer.deleted).toBe(true);
      expect(sqlite.prepare("SELECT id FROM community_server_folder WHERE id = 'fld_owner'").all()).toEqual([]);
      expect(
        JSON.parse((sqlite.prepare("SELECT entries FROM community_server_rail WHERE user_id = 'u_owner'").get() as { entries: string }).entries),
      ).toEqual([{ kind: "server", id: s2.id }]);

      expect(sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
