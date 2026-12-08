import { describe, expect, it } from "vitest";
import { projectServerRailCommit } from "../../src/community-server-rail";
import { removeMemberAndOwnerBots } from "../../src/db/queries/community/member";
import {
  buildServerRailWriteStatements,
  readServerRailSnapshot,
} from "../../src/db/queries/community/server-rail";
import { createMigratedDb } from "../helpers/migrated-db";

function createDatabase() {
  const { sqlite, db, batch } = createMigratedDb({ foreignKeys: false });
  return {
    sqlite,
    db,
    getLastBatchParamCounts: () =>
      (batch.mock.calls.at(-1)?.[0] ?? []).map((statement) => statement.toSQL().params.length),
  };
}

describe("member removal server rail cleanup", () => {
  it("cleans the provided users and persists the next rail mutation", async () => {
    const { sqlite, db } = createDatabase();
    try {
      sqlite.exec(`
        INSERT INTO community_server (id, name, owner_id, created_at) VALUES ('gone', 'Gone', 'owner', '2026-01-01T00:00:00Z'), ('keep', 'Keep', 'owner', '2026-01-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES
          ('target-gone', 'gone', 'target', 'member', '2026-01-01T00:00:00.000Z'),
          ('target-keep', 'keep', 'target', 'member', '2026-01-01T00:00:01.000Z'),
          ('bot-gone', 'gone', 'bot', 'member', '2026-01-01T00:00:00.000Z'),
          ('other-gone', 'gone', 'other', 'member', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_server_folder (id, user_id, name)
        VALUES
          ('target-folder', 'target', 'Target'),
          ('bot-folder', 'bot', 'Bot'),
          ('other-folder', 'other', 'Other');
        INSERT INTO community_server_folder_item (folder_id, server_id, position)
        VALUES
          ('target-folder', 'gone', 0),
          ('bot-folder', 'gone', 0),
          ('other-folder', 'gone', 0);
        INSERT INTO community_channel (id, server_id, created_at)
        VALUES ('gone-channel', 'gone', '2026-01-01T00:00:00Z'), ('keep-channel', 'keep', '2026-01-01T00:00:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
        VALUES
          ('target-gone-access', 'gone-channel', 'target', 'access', '2026-01-01T00:00:00Z'),
          ('bot-gone-notify', 'gone-channel', 'bot', 'notify', '2026-01-01T00:00:00Z'),
          ('other-gone-access', 'gone-channel', 'other', 'access', '2026-01-01T00:00:00Z'),
          ('target-keep-access', 'keep-channel', 'target', 'access', '2026-01-01T00:00:00Z'),
          ('bot-keep-notify', 'keep-channel', 'bot', 'notify', '2026-01-01T00:00:00Z');
      `);

      await expect(removeMemberAndOwnerBots(
        db,
        "target-gone",
        "gone",
        "target",
        ["bot"],
      )).resolves.toMatchObject({ id: "target-gone" });

      expect(sqlite.prepare(`
        SELECT id FROM community_server_folder ORDER BY id
      `).all()).toEqual([{ id: "other-folder" }]);
      expect(sqlite.prepare(`
        SELECT folder_id AS folderId, server_id AS serverId
        FROM community_server_folder_item
      `).all()).toEqual([{ folderId: "other-folder", serverId: "gone" }]);
      expect(sqlite.prepare(`
        SELECT id, channel_id AS channelId, user_id AS userId, relation
        FROM community_channel_member
        ORDER BY id
      `).all()).toEqual([
        { id: "bot-keep-notify", channelId: "keep-channel", userId: "bot", relation: "notify" },
        { id: "other-gone-access", channelId: "gone-channel", userId: "other", relation: "access" },
        { id: "target-keep-access", channelId: "keep-channel", userId: "target", relation: "access" },
      ]);

      const snapshot = await readServerRailSnapshot(db, "target");
      expect(snapshot).toEqual({ serverIds: ["keep"], folderIds: [], folders: {}, topOrder: [{ kind: "server", id: "keep" }] });
      const next = projectServerRailCommit(snapshot, {
        commands: [{
          kind: "create-folder",
          clientId: "next",
          name: "Next",
          serverIds: ["keep"],
        }],
      }, () => "next-folder");
      expect(next.ok).toBe(true);
      if (!next.ok) throw new Error(next.error);
      const statements = buildServerRailWriteStatements(db, "target", next.value);
      expect(() => sqlite.transaction(() => statements.forEach((statement) => statement.run()))())
        .not.toThrow();
      expect(await readServerRailSnapshot(db, "target")).toEqual({
        serverIds: ["keep"],
        folderIds: ["next-folder"],
        folders: { "next-folder": { id: "next-folder", name: "Next", serverIds: ["keep"] } },
        topOrder: [{ kind: "folder", id: "next-folder" }],
      });
      expect(sqlite.prepare("SELECT id FROM community_server_folder WHERE user_id='other'").all())
        .toEqual([{ id: "other-folder" }]);
      expect(sqlite.prepare(`
        SELECT folder_id AS folderId, server_id AS serverId
        FROM community_server_folder_item WHERE folder_id='other-folder'
      `).all()).toEqual([{ folderId: "other-folder", serverId: "gone" }]);
    } finally {
      sqlite.close();
    }
  });

  it("cleans more than 100 removed users with bounded binds and preserves other scopes", async () => {
    const { sqlite, db, getLastBatchParamCounts } = createDatabase();
    try {
      sqlite.exec(`
        INSERT INTO community_server (id, name, owner_id, created_at) VALUES ('gone', 'Gone', 'owner', '2026-01-01T00:00:00Z'), ('keep', 'Keep', 'owner', '2026-01-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES ('target-gone', 'gone', 'target', 'member', '2026-01-01T00:00:00.000Z');
        INSERT INTO community_channel (id, server_id, created_at)
        VALUES ('gone-channel', 'gone', '2026-01-01T00:00:00Z'), ('keep-channel', 'keep', '2026-01-01T00:00:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
        VALUES ('other-gone', 'gone-channel', 'other', 'access', '2026-01-01T00:00:00Z');
      `);

      const botIds = Array.from({ length: 120 }, (_, index) => `bot-${index}`);
      const insertMember = sqlite.prepare(`
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
        VALUES (?, 'gone', ?, 'member', '2026-01-01T00:00:00.000Z')
      `);
      const insertChannelMember = sqlite.prepare(`
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at)
        VALUES (?, ?, ?, 'access', '2026-01-01T00:00:00Z')
      `);
      sqlite.transaction(() => {
        for (const botId of botIds) {
          insertMember.run(`member-${botId}`, botId);
          insertChannelMember.run(`gone-${botId}`, "gone-channel", botId);
          insertChannelMember.run(`keep-${botId}`, "keep-channel", botId);
        }
      })();

      await expect(removeMemberAndOwnerBots(
        db,
        "target-gone",
        "gone",
        "target",
        botIds,
      )).resolves.toMatchObject({ id: "target-gone" });

      expect(getLastBatchParamCounts().every((count) => count <= 100)).toBe(true);
      expect(sqlite.prepare(`
        SELECT id FROM community_channel_member
        WHERE channel_id = 'gone-channel'
        ORDER BY id
      `).all()).toEqual([{ id: "other-gone" }]);
      expect(sqlite.prepare(`
        SELECT COUNT(*) AS count FROM community_channel_member
        WHERE channel_id = 'keep-channel'
      `).get()).toEqual({ count: 120 });
    } finally {
      sqlite.close();
    }
  });
});
