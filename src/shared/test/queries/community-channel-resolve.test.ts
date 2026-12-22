import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import type { Database } from "../../src/db";
import { channelRowFromKernelHead, resolveAndAuthorize } from "../../src/community/kernel";
import { createMigratedDb } from "../helpers/migrated-db";

const SRV_HANDLE: Record<string, string> = { srv_1: "Alpha#0001", srv_2: "Beta#0002" };

async function resolveChannelByNameForMember(
  db: Database,
  serverId: string,
  userId: string,
  channelName: string,
) {
  const res = await resolveAndAuthorize(db, {
    kind: "ref",
    ref: `/${SRV_HANDLE[serverId] ?? "Missing#0000"}/${channelName}`,
    accountId: userId,
  });
  return res.ok ? [channelRowFromKernelHead(res.resolved.channel)] : [];
}

describe("resolveChannelByNameForMember — native SQLite scope", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    sqlite.exec(`
      INSERT INTO user (id, email, name, discriminator, isBot) VALUES
        ('u_1', 'u1@t.local', 'U1', '0001', 0),
        ('u_2', 'u2@t.local', 'U2', '0002', 0),
        ('u_peer', 'p@t.local', 'Peer', '0003', 0),
        ('u_none', 'n@t.local', 'None', '0004', 0);
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
        ('srv_1', 'Alpha', '0001', 'u_1', '2025-01-01T00:00:00.000Z'),
        ('srv_2', 'Beta', '0002', 'u_2', '2025-01-01T00:00:00.000Z');
      INSERT INTO community_server_member (id, server_id, user_id, joined_at) VALUES
        ('m_1a', 'srv_1', 'u_1', '2025-01-01T00:00:00.000Z'),
        ('m_1b', 'srv_2', 'u_1', '2025-01-01T00:00:00.000Z'),
        ('m_2', 'srv_2', 'u_2', '2025-01-01T00:00:00.000Z'),
        ('m_peer', 'srv_1', 'u_peer', '2025-01-01T00:00:00.000Z');
      INSERT INTO community_channel (id, server_id, name, creator_id, created_at) VALUES
        ('ch_top', 'srv_1', 'general', 'u_1', '2026-01-01T00:00:00.000Z'),
        ('ch_foreign', 'srv_2', 'general', 'u_2', '2026-01-01T00:00:00.000Z'),
        ('ch_random', 'srv_1', 'random', 'u_1', '2026-01-01T00:00:00.000Z'),
        ('mFUplbfFL7PIzeiaP3Ysg', 'srv_1', 'opaque-name', 'u_1', '2026-01-01T00:00:00.000Z');
      INSERT INTO community_message (id, channel_id, author_id, content, seq, created_at)
        VALUES ('opener', 'ch_top', 'u_1', 'hi', 1, '2026-01-01T00:00:00.000Z');
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, created_at)
        VALUES ('ch_child', 'srv_1', 'general', 'thread', 'ch_top', 'opener', 'u_1', '2026-01-01T00:00:00.000Z');
    `);
  });

  afterEach(() => sqlite.close());

  it("filters by name AND parent_channel_id IS NULL (top-level only)", async () => {
    const rows = await resolveChannelByNameForMember(db, "srv_1", "u_1", "general");
    expect(rows.map(({ id, name, parentChannelId }) => ({ id, name, parentChannelId })))
      .toEqual([{ id: "ch_top", name: "general", parentChannelId: null }]);
  });

  it("does NOT fall back to matching by id (agent surfaces reject raw ids)", async () => {
    expect(await resolveChannelByNameForMember(db, "srv_1", "u_1", "mFUplbfFL7PIzeiaP3Ysg"))
      .toEqual([]);
    expect((await resolveChannelByNameForMember(db, "srv_1", "u_1", "opaque-name")).map((row) => row.id))
      .toEqual(["mFUplbfFL7PIzeiaP3Ysg"]);
  });

  it("scopes lookup to server AND caller's membership (no cross-server leak)", async () => {
    expect((await resolveChannelByNameForMember(db, "srv_1", "u_1", "general")).map((row) => row.id))
      .toEqual(["ch_top"]);
    expect((await resolveChannelByNameForMember(db, "srv_2", "u_1", "general")).map((row) => row.id))
      .toEqual(["ch_foreign"]);
    expect(await resolveChannelByNameForMember(db, "srv_1", "u_2", "general")).toEqual([]);
    expect((await resolveChannelByNameForMember(db, "srv_2", "u_2", "general")).map((row) => row.id))
      .toEqual(["ch_foreign"]);
    expect(await resolveChannelByNameForMember(db, "srv_1", "u_none", "general")).toEqual([]);
  });

  it("returns [] when no top-level row matches", async () => {
    expect(await resolveChannelByNameForMember(db, "srv_1", "u_1", "missing")).toEqual([]);
  });

  it("returns the single matched row", async () => {
    expect(await resolveChannelByNameForMember(db, "srv_1", "u_1", "general")).toEqual([{
      id: "ch_top",
      serverId: "srv_1",
      categoryId: null,
      name: "general",
      type: "text",
      topic: "",
      position: 0,
      parentChannelId: null,
      creatorId: "u_1",
      messageCount: 0,
      archived: 0,
      parentMessageId: null,
      lastMessageAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: null,
    }]);
  });
});
