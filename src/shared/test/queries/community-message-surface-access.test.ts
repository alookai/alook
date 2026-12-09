import type Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "../../src/db";
import { getMessageSurfaceAccessContext } from "../../src/db/queries/community/channel";
import { getDM, getDMPeer } from "../../src/db/queries/community/dm";
import { createMessage, getIssuedSeq } from "../../src/db/queries/community/message";
import { createMigratedDb } from "../helpers/migrated-db";

describe("getMessageSurfaceAccessContext & createMessage hot-path optimizations (real SQLite)", () => {
  let sqlite: Sqlite.Database;
  let db: Database;

  beforeEach(() => {
    ({ sqlite, db } = createMigratedDb({ foreignKeys: false }));
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId, avatarVersion) VALUES
        ('u_owner', 'Owner', 'owner@t.test', '0001', 0, NULL, 2),
        ('u_member', 'Member', 'member@t.test', '0002', 0, NULL, 0),
        ('u_peer', 'Peer', 'peer@t.test', '0003', 0, NULL, 0),
        ('u_outsider', 'Outsider', 'outsider@t.test', '0004', 0, NULL, 0),
        ('b_own', 'OwnBot', 'bot@t.test', '9001', 1, 'u_owner', 1);

      INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text) VALUES
        ('u_owner', 'Builder', '#112233', '⚡', 'Shipping');

      INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at) VALUES
        ('s1', 'alook', '5620', '', 'u_owner', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_owner', 's1', 'u_owner', 'owner', '2026-10-01T00:00:00.000Z'),
        ('sm_member', 's1', 'u_member', 'member', '2026-10-01T00:00:01.000Z');

      INSERT INTO community_category (id, server_id, name, position, private, creator_id) VALUES
        ('cat_pub', 's1', 'Public', 0, 0, 'u_owner'),
        ('cat_priv', 's1', 'Private', 1, 1, 'u_owner');

      INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, posting_policy, created_at) VALUES
        ('ch_pub', 's1', 'cat_pub', 'general', 'text', 0, 'u_owner', 'everyone', '2026-10-01T00:00:00.000Z'),
        ('ch_ro', 's1', 'cat_pub', 'announcements', 'text', 1, 'u_owner', 'admins_only', '2026-10-01T00:00:00.000Z'),
        ('ch_priv', 's1', 'cat_priv', 'secret', 'text', 2, 'u_member', 'everyone', '2026-10-01T00:00:00.000Z'),
        ('grp_1', NULL, NULL, 'Squad', 'group_dm', 0, 'u_owner', 'everyone', '2026-10-01T00:00:00.000Z'),
        ('dm_friends', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', '2026-10-01T00:00:00.000Z'),
        ('dm_blocked', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', '2026-10-01T00:00:00.000Z'),
        ('dm_ownbot', NULL, NULL, NULL, 'dm', 0, NULL, 'everyone', '2026-10-01T00:00:00.000Z');

      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, creator_id, posting_policy, created_at) VALUES
        ('th_ro', 's1', 'Announcement thread', 'thread', 'ch_ro', 'u_owner', 'everyone', '2026-10-01T00:01:00.000Z'),
        ('th_priv', 's1', 'Secret thread', 'thread', 'ch_priv', 'u_member', 'everyone', '2026-10-01T00:01:00.000Z'),
        ('th_grp', NULL, 'Squad thread', 'thread', 'grp_1', 'u_owner', 'everyone', '2026-10-01T00:01:00.000Z');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_priv_member', 'ch_priv', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_grp_owner', 'grp_1', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_f1', 'dm_friends', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_f2', 'dm_friends', 'u_peer', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_b1', 'dm_blocked', 'u_member', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_b2', 'dm_blocked', 'u_peer', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_o1', 'dm_ownbot', 'u_owner', 'access', 'added', '2026-10-01T00:00:00.000Z', 0),
        ('cm_dm_o2', 'dm_ownbot', 'b_own', 'access', 'added', '2026-10-01T00:00:00.000Z', 0);

      INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
        ('fr_acc', 'u_owner', 'u_peer', 'accepted', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z'),
        ('fr_blk', 'u_peer', 'u_member', 'blocked', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
    `);
  });

  afterEach(() => sqlite.close());

  function countQueries() {
    const queries: string[] = [];
    const loggedDb = drizzle(sqlite, {
      logger: { logQuery(query) { queries.push(query); } },
    }) as unknown as Database;
    return { loggedDb, queries };
  }

  it("resolves every surface in exactly 1 SQL query for both read and communication checks", async () => {
    const { loggedDb, queries } = countQueries();

    // Unknown channel
    expect(await getMessageSurfaceAccessContext(loggedDb, "ch_missing", "u_owner")).toBeNull();
    expect(queries).toHaveLength(1);

    // Public channel & read-only parent thread
    queries.length = 0;
    const roThread = await getMessageSurfaceAccessContext(loggedDb, "th_ro", "u_member", { includeCommunicationChecks: true });
    expect(queries).toHaveLength(1);
    expect(roThread).toMatchObject({
      serverMemberRole: "member",
      parentExists: true,
      parentPostingPolicy: "admins_only",
      anchorCategoryPrivate: false,
    });

    // Private channel & private thread (owner not added has no access)
    queries.length = 0;
    const privOwner = await getMessageSurfaceAccessContext(loggedDb, "th_priv", "u_owner", { includeCommunicationChecks: false });
    expect(queries).toHaveLength(1);
    expect(privOwner).toMatchObject({
      serverMemberRole: "owner",
      parentExists: true,
      parentCreatorId: "u_member",
      anchorCategoryPrivate: true,
      hasAnchorAccess: false,
    });

    // Group DM & group DM side thread
    queries.length = 0;
    const grpThread = await getMessageSurfaceAccessContext(loggedDb, "th_grp", "u_owner", { includeCommunicationChecks: true });
    expect(queries).toHaveLength(1);
    expect(grpThread).toMatchObject({
      parentExists: true,
      parentServerId: null,
      hasAnchorAccess: true,
    });

    // DM accepted friend (read & communicate)
    queries.length = 0;
    const dmRead = await getMessageSurfaceAccessContext(loggedDb, "dm_friends", "u_owner", { includeCommunicationChecks: false });
    expect(queries).toHaveLength(1);
    expect(dmRead).toMatchObject({
      hasAnchorAccess: true,
      dmOtherUserId: "u_peer",
      dmBlocked: false,
    });

    queries.length = 0;
    const dmComm = await getMessageSurfaceAccessContext(loggedDb, "dm_friends", "u_owner", { includeCommunicationChecks: true });
    expect(queries).toHaveLength(1);
    expect(dmComm).toMatchObject({
      hasAnchorAccess: true,
      dmOtherUserId: "u_peer",
      dmBlocked: false,
      dmAreFriends: true,
    });

    // DM blocked peer
    queries.length = 0;
    const dmBlocked = await getMessageSurfaceAccessContext(loggedDb, "dm_blocked", "u_member", { includeCommunicationChecks: true });
    expect(queries).toHaveLength(1);
    expect(dmBlocked).toMatchObject({
      hasAnchorAccess: true,
      dmOtherUserId: "u_peer",
      dmBlocked: true,
      dmAreFriends: false,
    });

    // DM owner <-> own-bot implicit friendship (both directions)
    queries.length = 0;
    const dmOwnerToBot = await getMessageSurfaceAccessContext(loggedDb, "dm_ownbot", "u_owner", { includeCommunicationChecks: true });
    const dmBotToOwner = await getMessageSurfaceAccessContext(loggedDb, "dm_ownbot", "b_own", { includeCommunicationChecks: true });
    expect(queries).toHaveLength(2);
    expect(dmOwnerToBot).toMatchObject({ hasAnchorAccess: true, dmOtherUserId: "b_own", dmBlocked: false, dmAreFriends: true });
    expect(dmBotToOwner).toMatchObject({ hasAnchorAccess: true, dmOtherUserId: "u_owner", dmBlocked: false, dmAreFriends: true });

    // DM outsider
    queries.length = 0;
    const dmStranger = await getMessageSurfaceAccessContext(loggedDb, "dm_friends", "u_outsider", { includeCommunicationChecks: true });
    expect(queries).toHaveLength(1);
    expect(dmStranger?.hasAnchorAccess).toBe(false);

    // Legacy DM helpers remain consistent with the consolidated context
    expect(await getDM(db, "dm_friends")).toMatchObject({ id: "dm_friends", type: "dm" });
    expect(await getDMPeer(db, "dm_friends", "u_owner")).toEqual({ otherUserId: "u_peer" });
  });

  it("uses initialSeq to skip pre-insert getIssuedSeq, retries CAS when stale, and returns authorProfile from batch", async () => {
    expect(await getIssuedSeq(db, "ch_pub")).toBe(0);

    const first = await createMessage(db, {
      authorId: "u_owner",
      authorKind: "human",
      channelId: "ch_pub",
      content: "hello fast path",
      initialSeq: 0,
      includeAuthorProfile: true,
    });
    expect(first.seq).toBe(1);
    expect(first.readStateRevision).toBe(1);
    expect(first.authorProfile).toEqual({
      name: "Owner",
      email: "owner@t.test",
      image: null,
      avatarVersion: 2,
      resourceProfile: {
        id: "u_owner",
        name: "Owner",
        discriminator: "0001",
        aboutMe: "Builder",
        bannerColor: "#112233",
        statusEmoji: "⚡",
        statusText: "Shipping",
        avatar: null,
        avatarVersion: 2,
      },
    });

    // Passing stale initialSeq: 0 triggers CAS conflict and retries cleanly to seq 2
    const second = await createMessage(db, {
      authorId: "u_member",
      authorKind: "human",
      channelId: "ch_pub",
      content: "stale hint retry",
      initialSeq: 0,
      includeAuthorProfile: true,
    });
    expect(second.seq).toBe(2);
    expect(second.authorProfile).toEqual({
      name: "Member",
      email: "member@t.test",
      image: null,
      avatarVersion: 0,
      resourceProfile: {
        id: "u_member",
        name: "Member",
        discriminator: "0002",
        avatar: null,
        avatarVersion: 0,
      },
    });
  });
});
