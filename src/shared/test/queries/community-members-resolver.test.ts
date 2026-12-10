import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the underlying channel/member primitives the resolver builds on, so we
// test the resolver's split + source-tagging logic in isolation (no real DB).
const mockIsChannelPrivate = vi.fn<() => Promise<boolean>>();
const mockGetChannelScopeDescriptor = vi.fn<() => Promise<{
  id: string;
  type: string;
  serverId: string | null;
  parentChannelId: string | null;
  creatorId: string | null;
  anchorId: string;
  anchorCreatorId: string | null;
  anchorBotDefaultPermission: string;
  isPrivate: boolean;
} | null>>();
const mockListPrivateAnchorAudienceUserIds = vi.fn<() => Promise<string[]>>();
const mockFilterChannelReadableUserIds = vi.fn<(db: unknown, channelId: string, ids: string[]) => Promise<string[]>>();
const mockListReadableServerChannelMemberUserIds = vi.fn<() => Promise<string[]>>();
const mockListChannelMemberUserIds = vi.fn<() => Promise<string[]>>();
const mockGetChannelType = vi.fn<() => Promise<string | null>>();
const mockListThreadParticipantUserIds = vi.fn<() => Promise<string[]>>();

vi.mock("../../src/db/queries/community/channel", () => ({
  isChannelPrivate: (...a: unknown[]) => mockIsChannelPrivate(...(a as [])),
  getChannelScopeDescriptor: (...a: unknown[]) => mockGetChannelScopeDescriptor(...(a as [])),
  listPrivateAnchorAudienceUserIds: (...a: unknown[]) =>
    mockListPrivateAnchorAudienceUserIds(...(a as [])),
  filterChannelReadableUserIds: (db: unknown, channelId: string, ids: string[]) =>
    mockFilterChannelReadableUserIds(db, channelId, ids),
  listReadableServerChannelMemberUserIds: (...a: unknown[]) =>
    mockListReadableServerChannelMemberUserIds(...(a as [])),
  listChannelMemberUserIds: (...a: unknown[]) => mockListChannelMemberUserIds(...(a as [])),
  getChannelType: (...a: unknown[]) => mockGetChannelType(...(a as [])),
}));

vi.mock("../../src/db/queries/community/thread", () => ({
  listThreadParticipantUserIds: (...a: unknown[]) =>
    mockListThreadParticipantUserIds(...(a as [])),
}));

import {
  resolveChannelNotificationRecipientUserIds,
  resolveScopeMemberUserIds,
  resolveScopeMembers,
} from "../../src/db/queries/community/members-resolver";
import type { Database } from "../../src";

/**
 * `makeDb` returns a fake Database whose `.select().from().where().limit()`
 * chain resolves to a queued set of rows. The resolver calls `.select` twice
 * for the id path (channel lookup) and more for the member path; we queue rows
 * per invocation so each `await` gets the intended shape.
 */
function makeDb(rowQueues: Record<string, unknown[][]>): Database {
  const counters: Record<string, number> = {};
  const builder = (rows: unknown[]) => {
    const b: Record<string, unknown> = {};
    b.select = () => b;
    b.from = () => b;
    b.leftJoin = () => b;
    b.where = () => b;
    b.orderBy = () => b;
    b.limit = () => Promise.resolve(rows);
    b.then = (resolve: (v: unknown) => void) => resolve(rows);
    return b;
  };
  // `select` pops the next queued row-set keyed by call order across all
  // `select` invocations. We key queues by a label the tests set up.
  const db = {
    select: () => {
      const key = "select";
      const idx = counters[key] ?? 0;
      counters[key] = idx + 1;
      const q = rowQueues[key] ?? [];
      return builder(q[idx] ?? []);
    },
  } as unknown as Database;
  return db;
}

const CHANNEL = "chan-1";

beforeEach(() => {
  vi.clearAllMocks();
  mockGetChannelType.mockResolvedValue("text");
  mockListThreadParticipantUserIds.mockResolvedValue([]);
  mockListChannelMemberUserIds.mockResolvedValue([]);
  mockIsChannelPrivate.mockResolvedValue(false);
  mockGetChannelScopeDescriptor.mockResolvedValue({
    id: CHANNEL,
    type: "text",
    serverId: "srv-1",
    parentChannelId: null,
    creatorId: null,
    anchorId: CHANNEL,
    anchorCreatorId: null,
    anchorBotDefaultPermission: "write",
    isPrivate: false,
  });
  mockListPrivateAnchorAudienceUserIds.mockResolvedValue([]);
  mockFilterChannelReadableUserIds.mockImplementation(async (_db, _channelId, ids) => ids);
  mockListReadableServerChannelMemberUserIds.mockResolvedValue([]);
});

describe("resolveChannelNotificationRecipientUserIds", () => {
  const runWithPhaseLog = (phases: string[]) =>
    async <T>(phase: string, query: () => Promise<T>): Promise<T> => {
      phases.push(phase);
      return query();
    };

  it("participant-set routes only to thread participants with ordered phases", async () => {
    mockGetChannelType.mockResolvedValue("thread");
    mockListThreadParticipantUserIds.mockResolvedValue(["p1", "p2"]);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds({} as Database, CHANNEL, runWithPhaseLog(phases)),
    ).resolves.toEqual(["p1", "p2"]);

    expect(phases).toEqual(["channel-type", "thread-participants"]);
    expect(mockListChannelMemberUserIds).not.toHaveBeenCalled();
    expect(mockIsChannelPrivate).not.toHaveBeenCalled();
  });

  it("dm-pair routes only to channel access members", async () => {
    mockGetChannelType.mockResolvedValue("dm");
    mockListChannelMemberUserIds.mockResolvedValue(["u1", "u2"]);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds({} as Database, CHANNEL, runWithPhaseLog(phases)),
    ).resolves.toEqual(["u1", "u2"]);

    expect(phases).toEqual(["channel-type", "dm-members"]);
    expect(mockListThreadParticipantUserIds).not.toHaveBeenCalled();
    expect(mockIsChannelPrivate).not.toHaveBeenCalled();
  });

  it("server-or-roster routes only to the existing scope resolver", async () => {
    mockGetChannelType.mockResolvedValue("text");
    mockListReadableServerChannelMemberUserIds.mockResolvedValue(["u1", "u2"]);
    const phases: string[] = [];
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    await expect(resolveChannelNotificationRecipientUserIds(db, CHANNEL, runWithPhaseLog(phases)))
      .resolves.toEqual(["u1", "u2"]);

    expect(phases).toEqual(["channel-type", "scope-members"]);
    expect(mockListThreadParticipantUserIds).not.toHaveBeenCalled();
    expect(mockListChannelMemberUserIds).not.toHaveBeenCalled();
  });

  it.each(["unknown", null])("%s channel type uses the historical scope fallback", async (type) => {
    mockGetChannelType.mockResolvedValue(type);
    mockListReadableServerChannelMemberUserIds.mockResolvedValue(["fallback"]);
    const phases: string[] = [];
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    await expect(resolveChannelNotificationRecipientUserIds(db, CHANNEL, runWithPhaseLog(phases)))
      .resolves.toEqual(["fallback"]);
    expect(phases).toEqual(["channel-type", "scope-members"]);
  });

  it("propagates a selected phase failure unchanged", async () => {
    const failure = new Error("thread lookup failed");
    mockGetChannelType.mockResolvedValue("thread");
    mockListThreadParticipantUserIds.mockRejectedValue(failure);
    const phases: string[] = [];

    await expect(
      resolveChannelNotificationRecipientUserIds({} as Database, CHANNEL, runWithPhaseLog(phases)),
    ).rejects.toBe(failure);
    expect(phases).toEqual(["channel-type", "thread-participants"]);
  });
});

describe("resolveScopeMemberUserIds", () => {
  it("private channel → the private audience (explicit ∪ creator) filtered by readability", async () => {
    mockGetChannelScopeDescriptor.mockResolvedValue({
      id: CHANNEL,
      type: "text",
      serverId: "srv-1",
      parentChannelId: null,
      creatorId: "creator1",
      anchorId: CHANNEL,
      anchorCreatorId: "creator1",
      anchorBotDefaultPermission: "write",
      isPrivate: true,
    });
    mockListPrivateAnchorAudienceUserIds.mockResolvedValue(["u1", "u2", "admin1"]);
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    const ids = await resolveScopeMemberUserIds(db, CHANNEL);

    expect(ids).toEqual(["u1", "u2", "admin1"]);
    expect(mockListPrivateAnchorAudienceUserIds).toHaveBeenCalledTimes(1);
    expect(mockFilterChannelReadableUserIds).toHaveBeenCalledTimes(1);
    expect(mockListReadableServerChannelMemberUserIds).not.toHaveBeenCalled();
  });

  it("public / uncategorized channel → all readable server members", async () => {
    mockListReadableServerChannelMemberUserIds.mockResolvedValue(["u1", "u2", "u3"]);
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    const ids = await resolveScopeMemberUserIds(db, CHANNEL);

    expect(ids).toEqual(["u1", "u2", "u3"]);
    expect(mockListReadableServerChannelMemberUserIds).toHaveBeenCalledTimes(1);
    expect(mockListPrivateAnchorAudienceUserIds).not.toHaveBeenCalled();
  });

  it("forum resolves identically to channel (delegates to the same primitives)", async () => {
    mockGetChannelScopeDescriptor.mockResolvedValue({
      id: CHANNEL,
      type: "forum",
      serverId: "srv-1",
      parentChannelId: null,
      creatorId: "creator1",
      anchorId: CHANNEL,
      anchorCreatorId: "creator1",
      anchorBotDefaultPermission: "write",
      isPrivate: true,
    });
    mockListPrivateAnchorAudienceUserIds.mockResolvedValue(["u1"]);
    const db = makeDb({ select: [[{ serverId: "srv-1" }]] });

    const ids = await resolveScopeMemberUserIds(db, CHANNEL);
    expect(ids).toEqual(["u1"]);
  });

  it("unknown channel → empty (scope isolation — nothing leaks)", async () => {
    mockGetChannelScopeDescriptor.mockResolvedValue(null);
    const db = makeDb({ select: [[]] });
    const ids = await resolveScopeMemberUserIds(db, "nope");
    expect(ids).toEqual([]);
    expect(mockListReadableServerChannelMemberUserIds).not.toHaveBeenCalled();
  });
});

describe("resolveScopeMembers — source tagging", () => {
  it("public channel: owner/admin → admin, plain member → inherited", async () => {
    mockIsChannelPrivate.mockResolvedValue(false);
    const db = makeDb({
      select: [
        [{ id: CHANNEL, serverId: "srv-1", creatorId: null, parentChannelId: null }], // target lookup
        [ // ordered server member role rows
          { userId: "owner1", role: "owner" },
          { userId: "admin1", role: "admin" },
          { userId: "member1", role: "member" },
        ],
      ],
    });

    const members = await resolveScopeMembers(db, CHANNEL);

    expect(members).toEqual([
      { userId: "owner1", role: "owner", source: "admin" },
      { userId: "admin1", role: "admin", source: "admin" },
      { userId: "member1", role: "member", source: "inherited" },
    ]);
  });

  it("private channel: returns explicit members and creator tagged explicit with scoped role lookup", async () => {
    mockIsChannelPrivate.mockResolvedValue(true);
    mockListChannelMemberUserIds.mockResolvedValue(["member1"]);
    const db = makeDb({
      select: [
        // resolveScopeMembers target lookup — top-level channel is its own
        // anchor, so its creatorId is read directly (no separate anchor query).
        [{ id: CHANNEL, serverId: "srv-1", parentChannelId: null, creatorId: "creator1" }],
        [ // scoped role rows for explicit + creator only (evaluated before jsonTextSet subquery)
          { userId: "member1", role: "member" },
          { userId: "creator1", role: "admin" },
        ],
        [], // jsonTextSet subquery builder slot
      ],
    });

    const members = await resolveScopeMembers(db, CHANNEL);

    expect(members).toEqual([
      { userId: "member1", role: "member", source: "explicit" },
      { userId: "creator1", role: "admin", source: "explicit" },
    ]);
  });
});
