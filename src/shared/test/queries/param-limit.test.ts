import { afterEach, describe, it, expect, vi } from "vitest";
import Sqlite from "better-sqlite3";
import { drizzle } from "drizzle-orm/d1";
import {
  communityMention,
  accountChannelCursor,
  communityChannelMember,
  communityServerFolderItem,
} from "../../src/db/community-schema";
import * as attachmentQueries from "../../src/db/queries/community/attachment";
import * as inboxQueries from "../../src/db/queries/community/inbox";
import * as agentInboxQueries from "../../src/db/queries/community/agent-inbox";
import {
  discoverVisibleChannelIdsForUser,
  discoverVisibleTopLevelChannelsForUser,
} from "../../src/community/kernel";
import * as readStateQueries from "../../src/db/queries/community/read-state";
import * as channelQueries from "../../src/db/queries/community/channel";
import * as categoryQueries from "../../src/db/queries/community/category";
import * as memberQueries from "../../src/db/queries/community/member";
import * as reactionQueries from "../../src/db/queries/community/reaction";
import * as dmQueries from "../../src/db/queries/community/dm";
import * as userQueries from "../../src/db/queries/user";
import * as userProfileQueries from "../../src/db/queries/community/user-profile";
import { D1_MAX_BIND_PARAMS } from "../../src/db/queries/chunk";

const fakeDb = drizzle({} as never);

// The REAL number of bind params a multi-row insert emits per row. Drizzle binds
// every non-disabled column of every row (including a $defaultFn primary key and
// literal-default columns), so we count params on the actually-built statement
// rather than trusting the "logical" column count. This locks the caps in
// _chunk usage against schema drift — add a column, this test forces a re-cap.
function paramsPerRow(table: Parameters<typeof fakeDb.insert>[0], row: Record<string, unknown>): number {
  const two = fakeDb
    .insert(table)
    .values([row, row])
    .toSQL();
  return two.params.length / 2;
}

describe("real emitted params per row (pins the insert caps)", () => {
  it("communityMention = 5", () => {
    const p = paramsPerRow(communityMention, {
      messageId: "m1",
      userId: "u1",
      kind: "mention",
    });
    expect(p).toBe(5);
  });

  it("accountChannelCursor = 9", () => {
    const p = paramsPerRow(accountChannelCursor, {
      accountId: "u1",
      channelId: "c1",
      readAt: "2026-01-01T00:00:00.000Z",
      readMessageId: "m1",
    });
    expect(p).toBe(9);
  });

  it("communityChannelMember = 6", () => {
    const p = paramsPerRow(communityChannelMember, {
      channelId: "c1",
      userId: "u1",
      relation: "notify",
      source: "mention",
    });
    expect(p).toBe(6);
  });

  it("communityServerFolderItem = 3", () => {
    const p = paramsPerRow(communityServerFolderItem, {
      folderId: "f1",
      serverId: "s1",
      position: 0,
    });
    expect(p).toBe(3);
  });
});

// Capturing db for a chunked SELECT that ends in .orderBy(). Returns rows by
// call index (chunk order is deterministic: first chunk = ids[0..89], etc.).
function makeSelectCapture(rowsPerCall: unknown[][]) {
  let call = 0;
  const db: any = {
    select: vi.fn(() => {
      const chain: any = {};
      chain.from = vi.fn(() => chain);
      chain.innerJoin = vi.fn(() => chain);
      chain.leftJoin = vi.fn(() => chain);
      chain.crossJoin = vi.fn(() => chain);
      chain.where = vi.fn(() => chain);
      chain.orderBy = vi.fn(() => Promise.resolve(rowsPerCall[call++] ?? []));
      return chain;
    }),
  };
  return { db, callCount: () => call };
}

describe("listByMessageIds chunking + global re-sort", () => {
  it("150 ids → 2 chunks, rows re-sorted globally by (position, createdAt)", async () => {
    // First chunk returns position 2; second chunk returns position 1. A correct
    // global re-sort must put position 1 first even though its chunk ran second
    // (per-chunk order alone would be wrong).
    const { db, callCount } = makeSelectCapture([
      [{ messageId: "m0", position: 2, createdAt: "2026-01-01T00:00:02.000Z" }],
      [{ messageId: "m100", position: 1, createdAt: "2026-01-01T00:00:01.000Z" }],
    ]);
    const ids = Array.from({ length: 150 }, (_, i) => `m${i}`);
    const rows = await attachmentQueries.listByMessageIds(db, ids);
    expect(callCount()).toBe(2); // 150 ids → 2 chunks (90 + 60)
    expect(rows.map((r: any) => r.position)).toEqual([1, 2]);
  });
});

function makeD1SelectCapture() {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          statements.push({ sql, params });
          return { raw: async () => [] };
        },
      };
    },
  };
  return { db: drizzle(client as never), statements };
}

function makeD1Capture(rawResponses: unknown[][][] = []) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const responses = [...rawResponses];
  const client = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          statements.push({ sql, params });
          return {
            raw: async () => responses.shift() ?? [],
            all: async () => ({ results: [] }),
            run: async () => ({ success: true, meta: { changes: 0 } }),
          };
        },
      };
    },
  };
  return { db: drizzle(client as never), statements };
}

describe("getUsersByIds bound parameters and result set", () => {
  function rawUser(id: string) {
    return [id, id, `${id}@example.test`, 0, null, 0,
      "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", "1234"];
  }

  function userReadDb(ids: string[]) {
    const sqlite = new Sqlite(":memory:");
    try {
      sqlite.exec(`CREATE TABLE user (
        id TEXT PRIMARY KEY, name TEXT, email TEXT, emailVerified INTEGER,
        image TEXT, avatarVersion INTEGER, createdAt TEXT, updatedAt TEXT, discriminator TEXT
      )`);
      const insert = sqlite.prepare("INSERT INTO user VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const id of [...ids, "outside-user"]) insert.run(...rawUser(id));
      const statements: Array<{ sql: string; params: unknown[] }> = [];
      const client = {
        prepare(sql: string) {
          return {
            bind(...params: unknown[]) {
              statements.push({ sql, params });
              return { raw: async () => sqlite.prepare(sql).raw(true).all(...params) };
            },
          };
        },
      };
      return { sqlite, db: drizzle(client as never), statements };
    } catch (error) {
      sqlite.close();
      throw error;
    }
  }

  function expectedUsers(ids: string[]) {
    return ids.map(id => ({
      id, name: id, email: `${id}@example.test`, emailVerified: false,
      image: null, avatarVersion: 0, createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z", discriminator: "1234",
    }));
  }

  it.each([
    { count: 100 },
    { count: 101 },
    { count: 201 },
  ])("returns all $count users within each statement's bind budget", async ({ count }) => {
    const ids = Array.from({ length: count }, (_, index) => `user_${index}`);
    const originalIds = [...ids];
    const { sqlite, db, statements } = userReadDb(ids);
    try {
      const rows = await userQueries.getUsersByIds(db as never, ids);
      expect([...rows].sort((a, b) => a.id.localeCompare(b.id)))
        .toEqual(expectedUsers(ids).sort((a, b) => a.id.localeCompare(b.id)));
      expect(statements.flatMap(({ params }) => params).sort()).toEqual([...ids].sort());
      for (const { params } of statements) expect(params.length).toBeLessThanOrEqual(100);
      expect(ids).toEqual(originalIds);
    } finally {
      sqlite.close();
    }
  });

  it("deduplicates IDs across the original batch boundary without mutating input", async () => {
    const uniqueIds = Array.from({ length: 101 }, (_, index) => `user_${index}`);
    const ids = [...uniqueIds.slice(0, 100), uniqueIds[0]!, uniqueIds[100]!, uniqueIds[50]!];
    const originalIds = [...ids];
    const { sqlite, db, statements } = userReadDb(uniqueIds);
    try {
      const rows = await userQueries.getUsersByIds(db as never, ids);
      expect([...rows].sort((a, b) => a.id.localeCompare(b.id)))
        .toEqual(expectedUsers(uniqueIds).sort((a, b) => a.id.localeCompare(b.id)));
      const parameters = statements.flatMap(({ params }) => params);
      expect([...parameters].sort()).toEqual([...uniqueIds].sort());
      expect(new Set(parameters).size).toBe(parameters.length);
      for (const { params } of statements) expect(params.length).toBeLessThanOrEqual(100);
      expect(new Set(rows.map(({ id }) => id)).size).toBe(rows.length);
      expect(ids).toEqual(originalIds);
    } finally {
      sqlite.close();
    }
  });

  it("omits missing IDs across batches and keeps the historical public projection", async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `user_${index}`);
    const { db } = makeD1Capture([
      [rawUser(ids[0]!)], [rawUser(ids[100]!)],
    ]);

    const rows = await userQueries.getUsersByIds(db as never, ids);

    expect(rows.map(({ id }) => id)).toEqual([ids[0], ids[100]]);
    expect(Object.keys(rows[0]!).sort()).toEqual([
      "id", "name", "email", "emailVerified", "image", "avatarVersion",
      "createdAt", "updatedAt", "discriminator",
    ].sort());
  });
});

describe("listEligibleUnreadChannels bound parameters", () => {
  it("95 visible ids stay constant-bind via json_each and within D1's limit", async () => {
    const visibleChannelIds = Array.from({ length: 95 }, (_, index) => `channel_${index}`);
    const channelRows = visibleChannelIds.map((id) => [id, "srv_1", null, "text", 0]);
    const { db, statements } = makeD1Capture([[], channelRows, []]);

    await expect(
      inboxQueries.listEligibleUnreadChannels(db as never, "user_1", visibleChannelIds),
    ).resolves.toEqual([]);

    expect(statements.length).toBeGreaterThanOrEqual(2);
    expect(statements.some(({ sql }) => sql.includes("json_each"))).toBe(true);
    for (const { params } of statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
      expect(params.length).toBeLessThanOrEqual(20);
    }
  });

  it("listPendingQuestionMessages keeps statements within D1's limit", async () => {
    const { db, statements } = makeD1SelectCapture();
    const serverChannelIds = Array.from({ length: 95 }, (_, index) => `channel_${index}`);
    const dmChannelIds = Array.from({ length: 95 }, (_, index) => `dm_${index}`);

    await expect(
      inboxQueries.listPendingQuestionMessages(
        db as never,
        "user_1",
        serverChannelIds,
        dmChannelIds,
        { limit: 51 },
      ),
    ).resolves.toEqual([]);

    expect(statements).toHaveLength(3);
    for (const { params } of statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
    }
  });
});

describe("listUnreadMessagesForAgent bound parameters", () => {
  it("90 allowed channels stay constant-bind via json_each without chunking", async () => {
    const channelIds = Array.from({ length: 90 }, (_, index) => `channel_${index}`);
    const metaRows = channelIds.map((id) => [id, "text", "srv_1", null]);
    const { db, statements } = makeD1Capture([[], [], [], metaRows, []]);

    await expect(
      agentInboxQueries.listUnreadMessagesForAgent(db as never, "user_1", {
        max: 2,
        visibleChannelIds: channelIds,
      }),
    ).resolves.toEqual([]);

    expect(statements.some(({ sql }) => sql.includes("json_each"))).toBe(true);
    for (const { params } of statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
      expect(params.length).toBeLessThanOrEqual(20);
    }
  });
});

describe("getLatestUnreadMessageForAgent bound parameters", () => {
  it("87 allowed channels stay constant-bind via json_each", async () => {
    const channelIds = Array.from({ length: 87 }, (_, index) => `channel_${index}`);
    const metaRows = channelIds.map((id) => [id, "text", "srv_1", null]);
    const { db, statements } = makeD1Capture([[], [], [], metaRows, []]);

    await expect(
      agentInboxQueries.getLatestUnreadMessageForAgent(db as never, "user_1", {
        accessVisibleChannelIds: channelIds,
      }),
    ).resolves.toBeNull();

    expect(statements.some(({ sql }) => sql.includes("json_each"))).toBe(true);
    for (const { params } of statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
      expect(params.length).toBeLessThanOrEqual(20);
    }
  });

  it("88 allowed channels resolve in one constant-bind query instead of chunking", async () => {
    const channelIds = Array.from({ length: 88 }, (_, index) => `channel_${index}`);
    const metaRows = channelIds.map((id) => [id, "text", "srv_1", null]);
    const { db, statements } = makeD1Capture([
      [],
      [],
      [],
      metaRows,
      [["message_newer", "2026-09-06T02:00:00.000Z"]],
    ]);

    await expect(
      agentInboxQueries.getLatestUnreadMessageForAgent(db as never, "user_1", {
        accessVisibleChannelIds: channelIds,
      }),
    ).resolves.toEqual({ messageId: "message_newer" });

    expect(statements.some(({ sql }) => sql.includes("json_each"))).toBe(true);
    for (const { params } of statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
      expect(params.length).toBeLessThanOrEqual(20);
    }
  });
});

describe("mark-all-read revision guard bound parameters", () => {
  function buildGuard(targetCount: number) {
    const messages = Array.from({ length: targetCount }, (_, index) => ({
      id: `m_${index}`,
      channelId: `channel_${index}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      seq: index + 1,
    }));
    const stmts = readStateQueries.buildBumpReadCursorsBatchStatements(
      fakeDb as never,
      "user_1",
      messages,
    );
    return (stmts[0] as unknown as { toSQL: () => { sql: string; params: unknown[] } }).toSQL();
  }

  it("33 and 95 targets keep one constant-size JSON guard below D1's limit", () => {
    const thirtyThree = buildGuard(33);
    const ninetyFive = buildGuard(95);

    expect(thirtyThree.params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
    expect(ninetyFive.params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
    expect(ninetyFive.sql).toContain("json_each");
    const encodedTargets = ninetyFive.params.find(
      (param) => typeof param === "string" && param.startsWith('[["channel_0",'),
    );
    expect(JSON.parse(encodedTargets as string)).toHaveLength(95);
  });
});

describe("high-cardinality query bind matrix", () => {
  const sizes = [33, 90, 100, 125];

  it.each(sizes)("keeps JSON/subquery reads constant at %i ids", async (size) => {
    const ids = Array.from({ length: size }, (_, index) => `id_${index}`);
    const calls: Array<(db: ReturnType<typeof drizzle>) => Promise<unknown>> = [
      (db) => memberQueries.getMemberships(db as never, "user_1", ids),
      (db) => categoryQueries.getCategoriesByIds(db as never, ids),
      (db) => dmQueries.listDMs(db as never, "user_1"),
      (db) => dmQueries.getDMBetween(db as never, "user_1", "user_2"),
    ];

    for (const call of calls) {
      const { db, statements } = makeD1Capture();
      await call(db);
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        expect(statement.params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
      }
      expect(statements.some(({ sql }) => sql.includes("json_each")) || call === calls.at(-2) || call === calls.at(-1)).toBe(true);
    }
  });

  it("uses exact 99-id member chunks and 100-id reaction chunks", async () => {
    const ids = Array.from({ length: 125 }, (_, index) => `id_${index}`);
    const memberCapture = makeD1Capture();
    await memberQueries.getMembersByUserIds(memberCapture.db as never, "server_1", ids);
    expect(memberCapture.statements.map(({ params }) => params.length)).toEqual([100, 27]);

    const reactionCapture = makeD1Capture();
    await reactionQueries.listReactionsByMessageIds(reactionCapture.db as never, ids);
    expect(reactionCapture.statements.map(({ params }) => params.length)).toEqual([100, 25]);
  });

  it("uses a single json_each server lookup and covering access lookup before the visibility merge", async () => {
    const capture = makeD1Capture([[], [], []]);

    await discoverVisibleChannelIdsForUser(capture.db as never, "user_1");

    for (const { params } of capture.statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
    }

    const topCapture = makeD1Capture([[], []]);
    await discoverVisibleTopLevelChannelsForUser(topCapture.db as never, "user_1");
    for (const { params } of topCapture.statements) {
      expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
    }
  });
});


describe("resource reads through the D1 adapter and local SQLite", () => {
  const connections: Sqlite.Database[] = [];
  const cases = [
    { count: 0, sizes: [] },
    { count: 90, sizes: [90] },
    { count: 91, sizes: [90, 1] },
    { count: 181, sizes: [90, 90, 1] },
  ];

  afterEach(() => {
    for (const sqlite of connections) sqlite.close();
    connections.length = 0;
  });

  function resourceDb() {
    const sqlite = new Sqlite(":memory:");
    connections.push(sqlite);
    sqlite.exec(`
      CREATE TABLE community_channel_member (
        channel_id TEXT, user_id TEXT, relation TEXT, source TEXT,
        PRIMARY KEY (channel_id, user_id, relation)
      );
      CREATE TABLE community_user_profile (
        user_id TEXT PRIMARY KEY, about_me TEXT, banner_color TEXT,
        status_emoji TEXT, status_text TEXT,
        notify_bot_memory_updates INTEGER NOT NULL DEFAULT 1
      );
    `);
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            statements.push({ sql, params });
            expect(params.length).toBeLessThanOrEqual(D1_MAX_BIND_PARAMS);
            return { raw: async () => sqlite.prepare(sql).raw(true).all(...params) };
          },
        };
      },
    };
    return { sqlite, db: drizzle(client as never), statements };
  }

  it.each(cases)("reads all $count requested channels for only the original viewer", async ({ count, sizes }) => {
    const { sqlite, db, statements } = resourceDb();
    const ids = Array.from({ length: count }, (_, index) => `channel_${index}`);
    const insert = sqlite.prepare("INSERT INTO community_channel_member VALUES (?, ?, ?, ?)");
    for (const id of ids) {
      insert.run(id, "viewer-a", "access", "added");
      insert.run(id, "viewer-b", "access", "added");
    }
    insert.run("outside-channel", "viewer-a", "access", "added");
    if (ids.length) insert.run(ids[0], "viewer-a", "notify", "mention");

    const rows = await channelQueries.listChannelMembershipsForUserInChannels(db as never, "viewer-a", ids);
    const expected = ids.map(channelId => ({ channelId, userId: "viewer-a", relation: "access", source: "added" }));
    if (ids.length) expected.push({ channelId: ids[0]!, userId: "viewer-a", relation: "notify", source: "mention" });
    const ordered = (values: typeof rows) => [...values].sort((a, b) => `${a.channelId}:${a.relation}`.localeCompare(`${b.channelId}:${b.relation}`));

    expect(ordered(rows)).toEqual(ordered(expected));
    expect(statements.map(({ params }) => params.length)).toEqual(sizes.map(size => size + 1));
    expect(statements.flatMap(({ params }) => params.slice(1))).toEqual(ids);
    for (const statement of statements) {
      expect(statement.sql).toContain('"community_channel_member"."user_id" = ?');
      expect(statement.sql).toContain('"community_channel_member"."channel_id" in');
      expect(statement.params[0]).toBe("viewer-a");
    }
    console.info(JSON.stringify({ case: "resource-memberships-local-sqlite", ids: count, binds: statements.map(row => row.params.length), rows: rows.length }));
  });

  it.each(cases)("reads all $count requested public profiles without unrequested IDs", async ({ count }) => {
    const { sqlite, db, statements } = resourceDb();
    const ids = Array.from({ length: count }, (_, index) => `profile_${index}`);
    const originalIds = [...ids];
    const insert = sqlite.prepare("INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text) VALUES (?, ?, ?, ?, ?)");
    for (const id of ids) insert.run(id, `about-${id}`, null, null, `status-${id}`);
    insert.run("outside-profile", "outside", null, null, "outside");

    const rows = await userProfileQueries.getProfilesByUserIds(db as never, ids);

    expect([...rows].sort((a, b) => a.userId.localeCompare(b.userId))).toEqual(
      ids
        .map(userId => ({
          userId,
          aboutMe: `about-${userId}`,
          bannerColor: null,
          statusEmoji: null,
          statusText: `status-${userId}`,
          notifyBotMemoryUpdates: 1,
        }))
        .sort((a, b) => a.userId.localeCompare(b.userId)),
    );
    if (count === 0) expect(statements).toHaveLength(0);
    expect(statements.flatMap(({ params }) => params).sort()).toEqual([...ids].sort());
    for (const { params } of statements) expect(params.length).toBeLessThanOrEqual(100);
    expect(ids).toEqual(originalIds);
    console.info(JSON.stringify({ case: "resource-profiles-local-sqlite", ids: count, binds: statements.map(row => row.params.length), rows: rows.length }));
  });

  it("deduplicates membership IDs across slices and preserves input and both relations", async () => {
    const { sqlite, db, statements } = resourceDb();
    const ids = Array.from({ length: 91 }, (_, index) => `channel_${index}`);
    const input = [...ids.slice(0, 90), ids[0]!, ids[90]!, ids[50]!];
    const original = [...input];
    const insert = sqlite.prepare("INSERT INTO community_channel_member VALUES (?, ?, ?, ?)");
    for (const id of ids) insert.run(id, "viewer-a", "access", "added");
    insert.run(ids[0], "viewer-a", "notify", "mention");
    insert.run(ids[0], "viewer-b", "access", "added");
    insert.run("outside-channel", "viewer-a", "access", "added");

    const rows = await channelQueries.listChannelMembershipsForUserInChannels(db as never, "viewer-a", input);

    expect(rows).toHaveLength(92);
    expect(new Set(rows.map(row => `${row.channelId}:${row.userId}:${row.relation}`)).size).toBe(92);
    expect(rows.every(row => row.userId === "viewer-a" && ids.includes(row.channelId))).toBe(true);
    expect(rows.filter(row => row.channelId === ids[0]).map(row => row.relation).sort()).toEqual(["access", "notify"]);
    expect(statements.map(({ params }) => params.length)).toEqual([91, 2]);
    expect(statements.flatMap(({ params }) => params.slice(1))).toEqual(ids);
    expect(input).toEqual(original);
  });

  it("deduplicates profile IDs across slices without changing input or nullable facts", async () => {
    const { sqlite, db, statements } = resourceDb();
    const ids = Array.from({ length: 91 }, (_, index) => `profile_${index}`);
    const input = [...ids.slice(0, 90), ids[0]!, ids[90]!, ids[50]!];
    const original = [...input];
    const insert = sqlite.prepare("INSERT INTO community_user_profile (user_id, about_me, banner_color, status_emoji, status_text) VALUES (?, ?, ?, ?, ?)");
    for (const id of ids) insert.run(id, null, null, null, "");
    insert.run("outside-profile", "outside", null, null, "outside");

    const rows = await userProfileQueries.getProfilesByUserIds(db as never, input);

    expect(rows.map(row => row.userId).sort()).toEqual([...ids].sort());
    expect(new Set(rows.map(row => row.userId)).size).toBe(91);
    expect(rows.every(row => row.aboutMe === null && row.bannerColor === null && row.statusEmoji === null && row.statusText === "")).toBe(true);
    const parameters = statements.flatMap(({ params }) => params);
    expect([...parameters].sort()).toEqual([...ids].sort());
    expect(new Set(parameters).size).toBe(parameters.length);
    for (const { params } of statements) expect(params.length).toBeLessThanOrEqual(100);
    expect(input).toEqual(original);
  });
});
