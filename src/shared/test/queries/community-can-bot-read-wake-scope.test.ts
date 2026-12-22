import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  communityChannel,
  communityChannelMember,
  communityFriendship,
} from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import { createMigratedDb } from "../helpers/migrated-db";

const mockResolveChannelAccessContext = vi.fn();
vi.mock("../../src/community/kernel/authorize", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/community/kernel/authorize")>();
  return {
    ...actual,
    resolveAndAuthorize: async (db: unknown, input: { kind: string; channelId?: string; accountId: string }) => {
      if (typeof (db as { select?: unknown })?.select === "function") {
        return actual.resolveAndAuthorize(db as never, input as never);
      }
      const c = await mockResolveChannelAccessContext(db, input.channelId, input.accountId);
      if (!c) return { ok: false, status: 404, code: "not_found", error: "not found" };
      if (c.isPrivate && !c.isChannelMember && !c.isCreator) {
        return { ok: false, status: 403, code: "forbidden", error: "forbidden" };
      }
      return {
        ok: true,
        resolved: {
          channel: { id: input.channelId ?? "ch", type: c.channel.type },
          caps: { isPrivate: Boolean(c.isPrivate) },
          canRead: true,
          canWrite: true,
          canManage: false,
        },
      };
    },
  };
});

const mockIsThreadParticipant = vi.fn();
vi.mock("../../src/db/queries/community/thread", () => ({
  isThreadParticipant: (...a: unknown[]) => mockIsThreadParticipant(...a),
}));

import { canBotReadWakeScope } from "../../src/db/queries/community/member";
import type { Database } from "../../src/db";

const fakeDb = {} as Database;

// The `channel` object the real `resolveChannelAccessContext` returns is a
// full ChannelRow; here we only need the `type` field, so a minimal stub is
// enough for the gate to branch correctly.
function ctx(overrides: {
  type: string;
  isPrivate?: boolean;
  role?: string;
  isCreator?: boolean;
  isChannelMember?: boolean;
}) {
  return {
    channel: { type: overrides.type },
    anchor: {},
    role: overrides.role ?? "member",
    isPrivate: overrides.isPrivate ?? false,
    isChannelMember: overrides.isChannelMember ?? false,
    isCreator: overrides.isCreator ?? false,
  };
}

describe("canBotReadWakeScope — visibility gate", () => {
  beforeEach(() => vi.clearAllMocks());

  it("public top-level channel + bot IS a server member → true", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(ctx({ type: "text", isPrivate: false }));
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "ch_public" })).toBe(true);
  });

  it("public top-level channel + bot NOT a server member (ctx null) → false", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(null);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "ch_public" })).toBe(false);
  });

  it("private channel + bot IS on the roster → true", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      ctx({ type: "text", isPrivate: true, isChannelMember: true }),
    );
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "ch_secret" })).toBe(true);
  });

  it("private channel + bot NOT on the roster → false", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      ctx({ type: "text", isPrivate: true, isChannelMember: false }),
    );
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "ch_secret" })).toBe(false);
  });
});

describe("canBotReadWakeScope — notification-set narrowing (thread)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("thread under public channel + bot NOT a participant → false", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(ctx({ type: "thread", isPrivate: false }));
    mockIsThreadParticipant.mockResolvedValue(false);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "thread_1" })).toBe(false);
  });

  it("thread + bot IS a participant → true", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(ctx({ type: "thread", isPrivate: false }));
    mockIsThreadParticipant.mockResolvedValue(true);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "thread_1" })).toBe(true);
  });

  it("private thread + bot on roster + IS a participant → true", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      ctx({ type: "thread", isPrivate: true, isChannelMember: true }),
    );
    mockIsThreadParticipant.mockResolvedValue(true);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "thread_priv" })).toBe(true);
  });

  it("private thread + bot on roster but NOT a participant → false (both gates enforced)", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(
      ctx({ type: "thread", isPrivate: true, isChannelMember: true }),
    );
    mockIsThreadParticipant.mockResolvedValue(false);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "thread_priv" })).toBe(false);
  });
});

describe("canBotReadWakeScope — DM scope", () => {
  beforeEach(() => vi.clearAllMocks());

  it("DM + bot is an unblocked participant → true; blocked in either direction or deleted → false", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      const seedDm = async (channelId: string, users: [string, string]) => {
        await db.insert(communityChannel).values({ id: channelId, type: "dm" }).run();
        await db.insert(communityChannelMember).values(
          users.map((userId, idx) => ({ id: `${channelId}_m${idx}`, channelId, userId, relation: "access" as const })),
        ).run();
      };
      await db.insert(user).values([
        { id: "human", name: "Human", email: "human@example.test" },
        { id: "blocker", name: "Blocker", email: "blocker@example.test" },
        { id: "blocked_peer", name: "Blocked", email: "blocked@example.test" },
        { id: "bot", name: "Bot", email: "bot@example.test", isBot: true, ownerUserId: "human" },
        { id: "deleted_bot", name: "DeletedBot", email: "delbot@example.test", isBot: true, ownerUserId: "human", deletedAt: "2026-12-01T00:00:00.000Z" },
      ]).run();
      await seedDm("dm_1", ["bot", "human"]);
      await seedDm("dm_blocked_by_peer", ["bot", "blocker"]);
      await seedDm("dm_blocked_by_bot", ["bot", "blocked_peer"]);
      await seedDm("dm_deleted_bot", ["deleted_bot", "human"]);
      await db.insert(communityFriendship).values([
        { id: "f1", requesterId: "blocker", addresseeId: "bot", status: "blocked" },
        { id: "f2", requesterId: "bot", addresseeId: "blocked_peer", status: "blocked" },
      ]).run();

      mockResolveChannelAccessContext.mockResolvedValue(ctx({ type: "dm", isChannelMember: true }));
      expect(await canBotReadWakeScope(db, "bot", { channelId: "dm_1" })).toBe(true);
      expect(await canBotReadWakeScope(db, "bot", { channelId: "dm_blocked_by_peer" })).toBe(false);
      expect(await canBotReadWakeScope(db, "bot", { channelId: "dm_blocked_by_bot" })).toBe(false);
      expect(await canBotReadWakeScope(db, "deleted_bot", { channelId: "dm_deleted_bot" })).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("DM + bot is NOT a participant (ctx null) → false", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(null);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "dm_1" })).toBe(false);
  });

  it("channel not found (ctx null) → false", async () => {
    mockResolveChannelAccessContext.mockResolvedValue(null);
    expect(await canBotReadWakeScope(fakeDb, "bot", { channelId: "nope" })).toBe(false);
  });
});
