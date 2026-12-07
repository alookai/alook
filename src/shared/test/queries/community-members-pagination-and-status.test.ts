import type Sqlite from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMigratedDb } from "../helpers/migrated-db";
import type { Database } from "../../src/db/index";
import { resolveScopeMembers } from "../../src/db/queries/community/members-resolver";
import { listThreadParticipants } from "../../src/db/queries/community/thread";
import { listMembersPaginated, searchMembers } from "../../src/db/queries/community/member";
import { listDMs } from "../../src/db/queries/community/dm";
import { createGroupDM, listGroupDmMembersWithMeta, listGroupDMs } from "../../src/db/queries/community/group-dm";

const NOW = "2026-12-07T12:00:00.000Z";

function insertUser(sqlite: Sqlite.Database, id: string, name: string, discriminator = "0001") {
  sqlite
    .prepare(
      `INSERT INTO user (id, email, name, discriminator, "avatarVersion", "isBot", "createdAt", "updatedAt")
       VALUES (?, ?, ?, ?, 0, 0, ?, ?)`,
    )
    .run(id, `${id}@example.test`, name, discriminator, NOW, NOW);
}

function insertStatus(sqlite: Sqlite.Database, userId: string, emoji: string | null, text: string | null) {
  sqlite
    .prepare(
      `INSERT INTO community_user_profile (user_id, about_me, status_emoji, status_text)
       VALUES (?, '', ?, ?)`,
    )
    .run(userId, emoji, text);
}

describe("community member pagination (>200), scoped search, and DM/group_dm status queries", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    const migrated = createMigratedDb();
    sqlite = migrated.sqlite;
    db = migrated.db;
  });

  afterEach(() => {
    sqlite.close();
  });

  it("paginates and searches public channels, private channels, thread participants, and addable members beyond 200", async () => {
    const serverId = "srv_large";
    const ownerId = "u_000";
    insertUser(sqlite, ownerId, "OwnerUser", "0000");
    sqlite
      .prepare(`INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES (?, 'Large', '0001', ?, ?)`)
      .run(serverId, ownerId, NOW);
    sqlite
      .prepare(`INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'owner', ?)`)
      .run("mem_000", serverId, ownerId, "2026-01-01T00:00:00.000Z");

    sqlite
      .prepare(`INSERT INTO community_category (id, server_id, name, position, private) VALUES ('cat_pub', ?, 'Public', 0, 0)`)
      .run(serverId);
    sqlite
      .prepare(`INSERT INTO community_category (id, server_id, name, position, private) VALUES ('cat_priv', ?, 'Private', 1, 1)`)
      .run(serverId);
    sqlite
      .prepare(`INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, created_at) VALUES ('ch_pub', ?, 'cat_pub', 'general', 'text', 0, ?, ?)`)
      .run(serverId, ownerId, NOW);
    sqlite
      .prepare(`INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, created_at) VALUES ('ch_priv', ?, 'cat_priv', 'secret', 'text', 0, ?, ?)`)
      .run(serverId, ownerId, NOW);
    sqlite
      .prepare(`INSERT INTO community_channel (id, server_id, category_id, parent_channel_id, name, type, position, creator_id, created_at) VALUES ('th_large', ?, 'cat_pub', 'ch_pub', 'large-thread', 'thread', 0, ?, ?)`)
      .run(serverId, ownerId, NOW);
    sqlite
      .prepare(`INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm_priv_owner', 'ch_priv', ?, 'access', 'creator', ?)`)
      .run(ownerId, NOW);
    sqlite
      .prepare(`INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('cm_th_owner', 'th_large', ?, 'notify', 'creator', ?)`)
      .run(ownerId, NOW);

    const insertMemberStmt = sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES (?, ?, ?, 'member', ?)`,
    );
    const insertChannelMemberStmt = sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, ?, 'explicit', ?)`,
    );

    for (let i = 1; i <= 205; i += 1) {
      const padded = String(i).padStart(3, "0");
      const uid = `u_${padded}`;
      const name = i === 205 ? "Target205" : `Member${padded}`;
      insertUser(sqlite, uid, name, String(i).padStart(4, "0"));
      const joinedAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      insertMemberStmt.run(`mem_${padded}`, serverId, uid, joinedAt);
      if (i <= 205) {
        insertChannelMemberStmt.run(`cm_priv_${padded}`, "ch_priv", uid, "access", NOW);
        insertChannelMemberStmt.run(`cm_th_${padded}`, "th_large", uid, "notify", NOW);
      }
    }

    // Add one extra server member #206 who is NOT in ch_priv (for addable member search/pagination).
    insertUser(sqlite, "u_206", "Addable206", "0206");
    insertMemberStmt.run("mem_206", serverId, "u_206", new Date(Date.UTC(2026, 0, 1, 0, 0, 206)).toISOString());

    // 1. Public channel pagination & search
    const pubPage1 = await resolveScopeMembers(db, "ch_pub", { limit: 200 });
    expect(pubPage1).toHaveLength(200);
    const pubPage2 = await resolveScopeMembers(db, "ch_pub", { limit: 200, cursor: pubPage1.at(-1)!.userId });
    expect(pubPage2.some((m) => m.userId === "u_205")).toBe(true);

    const pubSearch = await resolveScopeMembers(db, "ch_pub", { limit: 50, q: "Target205" });
    expect(pubSearch.map((m) => m.userId)).toEqual(["u_205"]);
    const pubSearchCursor = await resolveScopeMembers(db, "ch_pub", { limit: 50, q: "Target", cursor: "u_000" });
    expect(pubSearchCursor.map((m) => m.userId)).toEqual(["u_205"]);

    // 2. Private channel pagination & search
    const privPage1 = await resolveScopeMembers(db, "ch_priv", { limit: 200 });
    expect(privPage1).toHaveLength(200);
    const privPage2 = await resolveScopeMembers(db, "ch_priv", { limit: 200, cursor: privPage1.at(-1)!.userId });
    expect(privPage2.some((m) => m.userId === "u_205")).toBe(true);

    const privSearch = await resolveScopeMembers(db, "ch_priv", { limit: 50, q: "Target205" });
    expect(privSearch.map((m) => m.userId)).toEqual(["u_205"]);
    const privSearchCursor = await resolveScopeMembers(db, "ch_priv", { limit: 50, q: "Target", cursor: "u_000" });
    expect(privSearchCursor.map((m) => m.userId)).toEqual(["u_205"]);

    // 3. Thread participant pagination & search
    const thPage1 = await listThreadParticipants(db, "th_large", { limit: 200 });
    expect(thPage1).toHaveLength(200);
    const thPage2 = await listThreadParticipants(db, "th_large", { limit: 200, cursor: thPage1.at(-1)!.userId });
    expect(thPage2.some((m) => m.userId === "u_205")).toBe(true);

    const thSearch = await listThreadParticipants(db, "th_large", { limit: 50, q: "Target205" });
    expect(thSearch.map((m) => m.userId)).toEqual(["u_205"]);
    const thSearchCursor = await listThreadParticipants(db, "th_large", { limit: 50, q: "Target", cursor: "u_000" });
    expect(thSearchCursor.map((m) => m.userId)).toEqual(["u_205"]);

    // 4. Addable members exclusion (>200) via pagination and server-side search
    const addablePage = await listMembersPaginated(db, serverId, {
      limit: 200,
      excludeChannel: { channelId: "ch_priv", relation: "access", excludeUserId: ownerId },
    });
    expect(addablePage.members.map((m) => m.userId)).toEqual(["u_206"]);
    const addableSearch = await searchMembers(db, serverId, "Addable206", {
      limit: 50,
      excludeChannel: { channelId: "ch_priv", relation: "access", excludeUserId: ownerId },
    });
    expect(addableSearch.members.map((m) => m.userId)).toEqual(["u_206"]);
  });

  it("includes statusEmoji and statusText in listDMs, listGroupDmMembersWithMeta, and listGroupDMs", async () => {
    insertUser(sqlite, "u_viewer", "Viewer", "0001");
    insertUser(sqlite, "u_alice", "Alice", "0002");
    insertUser(sqlite, "u_bob", "Bob", "0003");
    insertStatus(sqlite, "u_alice", "🚀", "Shipping");
    insertStatus(sqlite, "u_bob", "☕", "Coffee break");

    // 1:1 DM between viewer and alice
    sqlite
      .prepare(`INSERT INTO community_channel (id, server_id, name, type, position, created_at) VALUES ('dm_1', NULL, 'dm', 'dm', 0, ?)`)
      .run(NOW);
    sqlite
      .prepare(`INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES ('dm_m1', 'dm_1', 'u_viewer', 'access', 'explicit', ?), ('dm_m2', 'dm_1', 'u_alice', 'access', 'explicit', ?)`)
      .run(NOW, NOW);

    const dms = await listDMs(db, "u_viewer");
    expect(dms).toHaveLength(1);
    expect(dms[0]).toMatchObject({
      otherUserId: "u_alice",
      otherUserStatusEmoji: "🚀",
      otherUserStatusText: "Shipping",
    });

    // group_dm with viewer, alice, and bob
    const group = await createGroupDM(db, {
      creatorId: "u_viewer",
      memberIds: ["u_alice", "u_bob"],
      name: "Squad",
    });
    const groupMembers = await listGroupDmMembersWithMeta(db, group.id);
    const aliceMeta = groupMembers.find((m) => m.userId === "u_alice");
    const bobMeta = groupMembers.find((m) => m.userId === "u_bob");
    expect(aliceMeta).toMatchObject({ statusEmoji: "🚀", statusText: "Shipping" });
    expect(bobMeta).toMatchObject({ statusEmoji: "☕", statusText: "Coffee break" });

    const groupSummaries = await listGroupDMs(db, "u_viewer");
    expect(groupSummaries).toHaveLength(1);
    expect(groupSummaries[0]!.memberPreviews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: "u_alice", statusEmoji: "🚀", statusText: "Shipping" }),
        expect.objectContaining({ userId: "u_bob", statusEmoji: "☕", statusText: "Coffee break" }),
      ]),
    );
  });
});
