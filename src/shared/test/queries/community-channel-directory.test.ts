import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import {
  groupChannelRefDirectoryRows,
  listChannelRefDirectoryForUser,
} from "../../src/db/queries/community/channel";
import { createMigratedDb } from "../helpers/migrated-db";
import {
  seedCategories,
  seedChannelMembers,
  seedChannels,
  seedServerMembers,
  seedServers,
  seedUsers,
} from "../helpers/community-fixtures";

describe("groupChannelRefDirectoryRows", () => {
  it("preserves rail order and includes member servers with no visible channels", () => {
    const result = groupChannelRefDirectoryRows(
      [
        { id: "server_2", name: "Second", discriminator: "0002" },
        { id: "server_1", name: "First", discriminator: "0001" },
      ],
      [
        {
          serverId: "server_1",
          channelId: "channel_1",
          channelName: "general",
          channelType: "text",
        },
        {
          serverId: "server_1",
          channelId: "channel_2",
          channelName: "random",
          channelType: "forum",
        },
      ]
    );

    expect(result).toEqual([
      { id: "server_2", name: "Second", discriminator: "0002", channels: [] },
      {
        id: "server_1",
        name: "First",
        discriminator: "0001",
        channels: [
          { id: "channel_1", name: "general", type: "text" },
          { id: "channel_2", name: "random", type: "forum" },
        ],
      },
    ]);
  });
});

describe("listChannelRefDirectoryForUser", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(async () => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    await seedUsers(db, [{ id: "viewer" }, { id: "someone_else" }, { id: "other" }]);
    await seedServers(db, [
      { id: "s1", name: "First", discriminator: "0001", ownerId: "other" },
      { id: "s2", name: "Second", discriminator: "0002", ownerId: "other" },
      { id: "s3", name: "Not joined", discriminator: "0003", ownerId: "other" },
    ]);
    await seedServerMembers(db, [
      { id: "sm2", serverId: "s2", userId: "viewer" },
      { id: "sm1", serverId: "s1", userId: "viewer" },
      { id: "sm3", serverId: "s3", userId: "someone_else" },
    ]);
    sqlite.exec(`INSERT INTO community_server_rail (user_id, entries) VALUES ('viewer', '[{"kind":"server","id":"s2"},{"kind":"server","id":"s1"}]')`);
    await seedCategories(db, [
      { id: "public", serverId: "s1", position: 0, private: 0 },
      { id: "private", serverId: "s1", position: 1, private: 1 },
      { id: "private_s2", serverId: "s2", position: 0, private: 1 },
    ]);
    await seedChannels(db, [
      { id: "uncategorized", serverId: "s1", name: "uncategorized", position: 0, creatorId: "other" },
      { id: "public_channel", serverId: "s1", categoryId: "public", name: "public-channel", position: 1, creatorId: "other" },
      { id: "private_owned", serverId: "s1", categoryId: "private", name: "private-owned", type: "forum", position: 2, creatorId: "viewer" },
      { id: "private_access", serverId: "s1", categoryId: "private", name: "private-access", position: 3, creatorId: "other" },
      { id: "private_hidden", serverId: "s1", categoryId: "private", name: "private-hidden", position: 4, creatorId: "other" },
      { id: "child_thread", serverId: "s1", categoryId: "public", name: "child-thread", type: "thread", position: 5, parentChannelId: "public_channel", creatorId: "viewer" },
      { id: "s2_hidden", serverId: "s2", categoryId: "private_s2", name: "hidden", position: 0, creatorId: "other" },
      { id: "nonmember_public", serverId: "s3", name: "nonmember-public", position: 0, creatorId: "other" },
      { id: "dm", type: "dm", position: 0, creatorId: "viewer" },
    ]);
    await seedChannelMembers(db, [
      { id: "cm_access", channelId: "private_access", userId: "viewer", relation: "access" },
      { id: "cm_notify", channelId: "private_hidden", userId: "viewer", relation: "notify" },
      { id: "cm_dm", channelId: "dm", userId: "viewer", relation: "access" },
    ]);
  });

  afterEach(() => sqlite.close());

  it("can skip UI rail reads while keeping the same scoped channel directory", async () => {
    const railOrdered = await listChannelRefDirectoryForUser(db, "viewer");
    sqlite.exec("DROP TABLE community_server_rail; DROP TABLE community_server_folder; DROP TABLE community_server_folder_item;");
    const directory = await listChannelRefDirectoryForUser(db, "viewer", { railOrder: false });
    expect(directory).toEqual([railOrdered[1], railOrdered[0]]);
  });

  it("returns one rail-ordered directory scoped to member-visible top-level channels", async () => {
    await expect(listChannelRefDirectoryForUser(db, "viewer")).resolves.toEqual([
      { id: "s2", name: "Second", discriminator: "0002", channels: [] },
      {
        id: "s1",
        name: "First",
        discriminator: "0001",
        channels: [
          { id: "public_channel", name: "public-channel", type: "text" },
          { id: "private_owned", name: "private-owned", type: "forum" },
          { id: "private_access", name: "private-access", type: "text" },
          { id: "uncategorized", name: "uncategorized", type: "text" },
        ],
      },
    ]);
  });
});
