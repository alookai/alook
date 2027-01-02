import { describe, it, expect, vi } from "vitest";
import { createDb } from "../../src/db";
import { communityChannel, communityChannelMember, communityMessage, communityServer } from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import * as agentInbox from "../../src/db/queries/community/agent-inbox";
import * as marks from "../../src/db/queries/community/mark";
import { loadNotificationSettingLookupsForUsers } from "../../src/db/queries/community/notification-eligibility";
import { createMessage } from "../../src/db/queries/community/message";
import { buildBotErrorEmbed, formatBotErrorFallbackContent } from "../../src/community/bot-error-card";
import { buildBotMemoryUpdateEmbed } from "../../src/community/bot-memory-update";
import { formatRef, formatSeq, DM_SERVER } from "../../src/community/cli-contract";
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "../../src/community/decision-card";
import { createMigratedDb, syncSeededKernelState } from "../helpers/migrated-db";

/**
 * Generic chainable + thenable mock. Every builder method (`select`, `from`,
 * `where`, `leftJoin`, `orderBy`, `limit`, `groupBy`, ...) returns the same
 * chain object, and the chain itself is a thenable — `await`/`Promise.all`
 * calls `.then()` on it regardless of which method was "last" in the chain,
 * so this one mock covers every shape `agent-inbox.ts` builds (`.where()`
 * terminal, `.limit()` terminal, `.groupBy()` terminal, ...).
 *
 * `db.select()` builder calls consume `responses` in FIFO construction order.
 * An embedded correlated-subquery builder therefore needs its own unused slot
 * even though it executes as part of the outer SQL statement, not as another
 * database round trip. See the per-test call-shape notes below.
 */
function createSequentialDb(responses: unknown[][]) {
  let call = 0;
  const methods = ["from", "where", "leftJoin", "innerJoin", "crossJoin", "orderBy", "limit", "groupBy", "as"];
  const select = vi.fn((fields: any) => {
    if (fields?.value) return createDb({} as any).select(fields);
    const idx = call++;
    const chain: any = {};
    for (const m of methods) chain[m] = vi.fn(() => chain);
    chain.as = vi.fn(() => fields);
    chain.then = (resolve: any, reject: any) =>
      Promise.resolve(responses[idx] ?? []).then(resolve, reject);
    return chain;
  });
  return { select } as any;
}

describe("getLatestSeqForScope", () => {
  it("returns the channel's lastSeq when a row exists", async () => {
    const db = createSequentialDb([[{ lastSeq: 42 }]]);
    const result = await agentInbox.getLatestSeqForScope(db, "c1");
    expect(result).toBe(42);
  });

  it("returns 0 when no counter row exists yet (scope never messaged in)", async () => {
    const db = createSequentialDb([[]]);
    const result = await agentInbox.getLatestSeqForScope(db, "new");
    expect(result).toBe(0);
  });
});

it("hydrates migrated thread and DM scopes for messages and notices", async () => {
  const { db, sqlite } = createMigratedDb();
  try {
    const viewer = "viewer";
    const peer = "peer";
    const createdAt = "2026-07-01T00:00:00.000Z";
    await db.insert(user).values([
      { id: viewer, name: "Viewer", email: "viewer@example.test", discriminator: "0001" },
      { id: peer, name: "Peer", email: "peer@example.test", discriminator: "9999" },
      { id: "a-notify", name: "Notify", email: "notify@example.test", discriminator: "0002" },
    ]).run();
    await db.insert(communityServer).values({ id: "studio", name: "studio", discriminator: "0042", ownerId: viewer }).run();
    await db.insert(communityChannel).values([
      { id: "general", name: "general", type: "text", serverId: "studio" },
      { id: "dm", type: "dm" },
      { id: "no-peer", type: "dm" },
    ]).run();
    await db.insert(communityMessage).values({ id: "root", authorId: viewer, channelId: "general", seq: 7, createdAt }).run();
    await db.insert(communityChannel).values({
      id: "thread", type: "thread", serverId: "studio", parentChannelId: "general", parentMessageId: "root",
    }).run();
    await db.insert(communityChannelMember).values([
      { channelId: "dm", userId: "a-notify", relation: "notify" },
      { channelId: "dm", userId: viewer, relation: "access" },
      { channelId: "dm", userId: peer, relation: "access" },
      { channelId: "no-peer", userId: viewer, relation: "access" },
    ]).run();
    const message = { authorId: peer, content: "hello", createdAt, seq: 2, replyToId: null };
    const deliveries = [
      { ...message, id: "thread-reply", channelId: "thread" },
      { ...message, id: "dm-message", channelId: "dm" },
    ];
    await db.insert(communityMessage).values(deliveries).run();
    await expect(agentInbox.toAgentMessages(db, deliveries, viewer)).resolves.toMatchObject([
      { channel: "/studio#0042/general/#7", sender: "@Peer#9999", seq: "#2" },
      { channel: "/.dm/Peer#9999", sender: "@Peer#9999", seq: "#2" },
    ]);
    await expect(agentInbox.resolveUnreadNoticeChannel(db, { channelId: "thread" }, viewer)).resolves.toBe("/studio#0042/general/#7");
    await expect(agentInbox.resolveUnreadNoticeChannel(db, { channelId: "dm" }, viewer)).resolves.toBe("/.dm/Peer#9999");
    await expect(agentInbox.resolveUnreadNoticeChannel(db, { channelId: "no-peer" }, viewer)).resolves.toBeNull();
    await expect(agentInbox.resolveUnreadNoticeChannel(db, { channelId: "missing" }, viewer)).resolves.toBeNull();
    await expect(agentInbox.resolveUnreadNoticeChannel(db, { channelId: "general" })).resolves.toBe("/studio#0042/general");
    await expect(agentInbox.resolveUnreadNoticeChannel(db, { channelId: "dm" })).resolves.toBeNull();
    await expect(agentInbox.resolveUnreadNoticeChannel(db, {
      channelId: "general",
      channel: { id: "general", name: "general", type: "text", serverId: "studio", parentChannelId: null, parentMessageId: null },
    })).resolves.toBe("/studio#0042/general");
    await expect(agentInbox.resolveUnreadNoticeChannel(db, {
      channelId: "thread",
      channel: { id: "thread", name: "t", type: "thread", serverId: "studio", parentChannelId: "general", parentMessageId: "root" },
    })).resolves.toBe("/studio#0042/general/#7");
    await expect(agentInbox.resolveUnreadNoticeChannel(db, {
      channelId: "dm",
      channel: { id: "dm", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null },
    }, viewer)).resolves.toBe("/.dm/Peer#9999");

    const batchNotice = await agentInbox.resolveUnreadNoticeChannelsBatch(db, [
      { channelId: "general", botUserId: viewer }, { channelId: "thread", botUserId: viewer },
      { channelId: "dm", botUserId: viewer }, { channelId: "dm", botUserId: peer },
      { channelId: "no-peer", botUserId: viewer }, { channelId: "missing", botUserId: viewer },
    ]);
    for (const [ch, botId, expected] of [
      ["general", viewer, "/studio#0042/general"], ["thread", viewer, "/studio#0042/general/#7"],
      ["dm", viewer, "/.dm/Peer#9999"], ["dm", peer, "/.dm/Viewer#0001"],
      ["no-peer", viewer, null], ["missing", viewer, null],
    ] as const) {
      expect(batchNotice.get(agentInbox.unreadNoticeChannelKey(ch, botId))).toBe(expected);
    }
  } finally {
    sqlite.close();
  }
});

it("batches multi-channel wake dispatch, mention audits, and notice refs end-to-end on real migrated SQLite", async () => {
  const { createUnreadWakeBatchContext, dispatchOneUnreadWake } = await import("../../src/community/wake-dispatch");
  const { db, sqlite } = createMigratedDb();
  try {
    const now = "2026-12-24T00:00:00.000Z";
    sqlite.exec(`
      INSERT INTO user (id, name, email, discriminator, "createdAt", "updatedAt", "isBot", "ownerUserId") VALUES
        ('owner_1','Owner','o@t','0001','${now}','${now}',0,NULL),('human_1','Alice','a@t','0042','${now}','${now}',0,NULL),
        ('bot_1','Maia','b1@t','6751','${now}','${now}',1,'owner_1'),('bot_2','Claudette','b2@t','5211','${now}','${now}',1,'owner_1');
      INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, available_runtimes, status, created_at, updated_at) VALUES
        ('m_1','owner_1','Mac','host','darwin','arm64','[]','online','${now}','${now}');
      INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at) VALUES
        ('bot_1','m_1','claude',1,'${now}'),('bot_2','m_1','claude',1,'${now}');
      INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('srv_1','Alook','5620','owner_1','${now}');
      INSERT INTO community_server_member (id, server_id, user_id, role, hide_my_bots, joined_at) VALUES
        ('sm_o','srv_1','owner_1','owner',0,'${now}'),('sm_h','srv_1','human_1','member',0,'${now}'),
        ('sm_b1','srv_1','bot_1','member',0,'${now}'),('sm_b2','srv_1','bot_2','member',0,'${now}');
      INSERT INTO community_channel (id, server_id, name, type, created_at, last_seq, last_visible_seq) VALUES
        ('ch_gen','srv_1','general','text','${now}',5,5),('dm_b1',NULL,NULL,'dm','${now}',2,2),('gdm_1',NULL,'Team','group_dm','${now}',2,2);
      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
        ('root_1','ch_gen','human_1','root','default',1,'${now}'),('g_root','gdm_1','human_1','groot','default',1,'${now}');
      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, created_at, last_seq, last_visible_seq) VALUES
        ('th_1','srv_1','t1','thread','ch_gen','root_1','${now}',2,2),('g_th_1',NULL,'gt1','thread','gdm_1','g_root','${now}',2,2);
      INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
        ('dm_a','dm_b1','human_1','access','${now}'),('dm_b','dm_b1','bot_1','access','${now}'),
        ('gdm_h','gdm_1','human_1','access','${now}'),('gdm_b1','gdm_1','bot_1','access','${now}'),
        ('th_n1','th_1','bot_1','notify','${now}'),('gth_n1','g_th_1','bot_1','notify','${now}');
      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
        ('msg_gen','ch_gen','human_1','@Maia hi','default',2,'${now}'),('msg_th','th_1','human_1','thread ping','default',1,'${now}'),
        ('msg_dm','dm_b1','human_1','dm ping','default',1,'${now}'),('msg_gth','g_th_1','human_1','group thread ping','default',1,'${now}');
      INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
        ('mn_1','msg_gen','bot_1','mention',0,'${now}','ch_gen',2);
    `);

    const sentCommands: Array<{ agentId: string; channel: string; latestSeq: number }> = [];
    const env = {
      WS_DO_WORKER: {
        fetch: async (url: string, init?: RequestInit) => {
          if (!url.includes("/forward-agent-wake-batch")) return new Response(null, { status: 204 });
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            commands: Array<{ agentId: string; unreadNotice: { channel: string; latestSeq: number } }>;
          };
          for (const c of body.commands) sentCommands.push({ agentId: c.agentId, channel: c.unreadNotice.channel, latestSeq: c.unreadNotice.latestSeq });
          return new Response(JSON.stringify({ attempted: body.commands.length }), { status: 200 });
        },
      },
    };

    const inputs = [
      { messageId: "msg_gen", botUserId: "bot_1" }, { messageId: "msg_gen", botUserId: "bot_2" },
      { messageId: "msg_th", botUserId: "bot_1" }, { messageId: "msg_th", botUserId: "bot_2" },
      { messageId: "msg_dm", botUserId: "bot_1" }, { messageId: "msg_gth", botUserId: "bot_1" },
    ];
    const ctx = createUnreadWakeBatchContext(db, env, inputs, { coalesceByMachine: true });
    const results = await Promise.all(inputs.map((i) => dispatchOneUnreadWake(db, env, i, { batchContext: ctx })));
    expect(results).toEqual([
      { outcome: "attempted" }, { outcome: "attempted" }, { outcome: "attempted" },
      { outcome: "skip", reason: "forbidden" }, { outcome: "attempted" }, { outcome: "attempted" },
    ]);
    expect(sentCommands).toEqual(expect.arrayContaining([
      { agentId: "bot_1", channel: "/Alook#5620/general", latestSeq: 2 },
      { agentId: "bot_2", channel: "/Alook#5620/general", latestSeq: 2 },
      { agentId: "bot_1", channel: "/Alook#5620/general/#1", latestSeq: 1 },
      { agentId: "bot_1", channel: "/.dm/Alice#0042", latestSeq: 1 },
      { agentId: "bot_1", channel: "/.group/gdm_1/#1", latestSeq: 1 },
    ]));
    const audits = sqlite
      .prepare("SELECT bot_id, payload FROM community_bot_activity_event WHERE kind = 'wake_trigger'")
      .all() as Array<{ bot_id: string; payload: string }>;
    expect(audits).toHaveLength(5);
    const byMsgBot = new Map(
      audits.map((a) => {
        const p = JSON.parse(a.payload) as { messageId: string; reason: string; channel: string };
        return [`${p.messageId}:${a.bot_id}`, p];
      }),
    );
    expect(byMsgBot.get("msg_gen:bot_1")?.reason).toBe("mention");
    expect(byMsgBot.get("msg_gen:bot_2")?.reason).toBe("unread");
    expect(byMsgBot.get("msg_dm:bot_1")?.channel).toBe("/.dm/Alice#0042");
  } finally {
    sqlite.close();
  }
});

function rawMsg(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: "m_1",
    authorId: "u_1",
    content: "hello",
    createdAt: "2026-07-01T00:00:00.000Z",
    channelId: "ch_1",
    seq: 1,
    replyToId: null,
    ...overrides,
  };
}

const STUDIO_SERVER = { id: "srv_1", name: "studio", discriminator: "0042" };
const ALICE_AUTHOR = { id: "u_1", name: "Alice", discriminator: "1234" };

function textChannelRow(overrides: Record<string, unknown> = {}) {
  return { id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null, ...overrides };
}

function dmChannelRow(id = "dm_ch_1") {
  return { id, name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null };
}

function visibleTopLevelChannel(id = "ch_1", overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    type: "text",
    serverId: "srv_1",
    srvId: "srv_1",
    srvName: "studio",
    srvDiscriminator: "0042",
    srvDefaultNotificationLevel: "all",
    categoryId: null,
    categoryPrivate: null,
    creatorId: "u_other",
    parentChannelId: null,
    parentMessageId: null,
    archived: 0,
    lastSeq: 5,
    lastVisibleSeq: 5,
    cursorReadSeq: 0,
    cursorReadMessageId: null,
    memberRole: "member",
    ...overrides,
  };
}

function createMessageHydrationDb(options: {
  channels?: unknown[];
  authors?: unknown[];
  replies?: unknown[];
  servers?: unknown[];
} = {}) {
  const responses: unknown[][] = [
    options.channels ?? [textChannelRow()],
    options.authors ?? [ALICE_AUTHOR],
  ];
  if (options.replies !== undefined) responses.push(options.replies);
  responses.push(options.servers ?? [STUDIO_SERVER]);
  return createSequentialDb(responses);
}

function createUnreadScopeDb(options: {
  topLevel?: unknown[];
  candidates?: unknown[];
  threads?: unknown[];
  tail?: unknown[][];
} = {}) {
  // discoverAgentInboxPull batch: [topLevel, memOverrides, homeChannels, blockedPeers, unreadThreads, notifSettings, marks]
  return createSequentialDb([
    options.topLevel ?? [visibleTopLevelChannel()],
    [],
    [],
    [],
    options.threads ?? [],
    [],
    [],
    ...(options.tail ?? [[]]),
  ]);
}

function createScopeDeliverableDb(channel: Record<string, unknown>, ...tail: unknown[][]) {
  return createSequentialDb([[channel], [], [], [], ...tail]);
}

function findQueryChain(db: any, terminal: "limit" | "groupBy") {
  return db.select.mock.results
    .map((r: { value: any }) => r.value)
    .find((value: any) => value?.[terminal]?.mock?.calls?.length > 0);
}

function expectPreNarrowedJoins(chainResult: any) {
  expect(chainResult.crossJoin).toHaveBeenCalledTimes(1);
  expect(chainResult.leftJoin).toHaveBeenCalledTimes(3);
  expect(chainResult.leftJoin.mock.invocationCallOrder[2]).toBeLessThan(
    chainResult.crossJoin.mock.invocationCallOrder[0],
  );
  expect(chainResult.crossJoin.mock.invocationCallOrder[0]).toBeLessThan(
    chainResult.where.mock.invocationCallOrder[0],
  );
}

describe("toAgentMessages", () => {
  it("returns [] and never touches the db for an empty row list", async () => {
    const db = createSequentialDb([]);
    const result = await agentInbox.toAgentMessages(db, [], "viewer_1");
    expect(result).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns validated Page identifiers for agent reads and update commands", async () => {
    const db = createMessageHydrationDb();
    const page = { kind: "alook_page", id: "page_1", type: "page", title: "Review" };
    const [message] = await agentInbox.toAgentMessages(db, [rawMsg({ embeds: JSON.stringify([page, { ...page, id: "forged/path" }]) })], "viewer_1");
    expect(message.content.pages).toEqual([page]);
  });

  it("surfaces deduplicated Alook Pages from forwarded card items in content.pages", async () => {
    const db = createMessageHydrationDb();
    const doc = { kind: "alook_page", id: "page_doc_1", type: "docs", title: "Spec", excerpt: "Key summary" };
    const slides = { kind: "alook_page", id: "page_slides_1", type: "slides", title: "Deck" };
    const forwardEmbed = {
      kind: "forwarded_message",
      sourceKind: "channel",
      sourceLabel: "#general",
      items: [
        { authorName: "Alice", content: "See spec", createdAt: "2026-07-01T00:00:00.000Z", pages: [doc] },
        { authorName: "Bob", content: "", createdAt: "2026-07-01T00:01:00.000Z", pages: [doc, slides] },
      ],
    };
    const [message] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ content: "", embeds: JSON.stringify([forwardEmbed]) })],
      "viewer_1",
    );
    expect(message.content.pages).toEqual([doc, slides]);
    expect(message.content.text).toContain("Spec");
    expect(message.content.text).toContain("Deck");
  });

  it("hydrates a plain channel message: ref, sender, content, seq, time", async () => {
    // Call order (all non-empty-guarded selects, in construction order):
    //  1. resolveScopeRefs' `channels` query (channelIds=[ch_1])
    //  2. toAgentMessages' own author-name query (outer Promise.all's 2nd slot)
    //  3. resolveScopeRefs' `servers` query (serverIds=[srv_1]; parentChannelIds/
    //     parentMessageIds/dmIds are all empty here, so those selects — including
    //     the DM-peer lookup — are skipped)
    const db = createMessageHydrationDb();
    const [msg] = await agentInbox.toAgentMessages(db, [rawMsg()], "viewer_1");
    expect(msg).toEqual({
      seq: formatSeq(1),
      channel: formatRef({ server: "studio#0042", channel: "general" }),
      sender: "@Alice#1234",
      content: { text: "hello" },
      time: "2026-07-01T00:00:00.000Z",
    });
  });

  it("hydrates a thread message with the thread-form ref (/server/parent/#rootSeq)", async () => {
    // Call order: 1. channels (thread channel itself), 2. author names,
    // 3. parentChannels, 4. servers, 5. parentMessages (root seq lookup).
    // dmIds empty throughout → dm query + dmPeer users query both skipped.
    const db = createSequentialDb([
      [textChannelRow({ id: "thread_1", name: "thread-x", parentChannelId: "ch_parent", parentMessageId: "m_root" })],
      [{ id: "u_1", name: "Alice" }],
      [{ id: "ch_parent", name: "general", type: "text" }],
      [STUDIO_SERVER],
      [{ id: "m_root", seq: 7 }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ channelId: "thread_1" })],
      "viewer_1"
    );
    expect(msg!.channel).toBe(formatRef({ server: "studio#0042", channel: "general", threadRootSeq: 7 }));
    expect(msg!.hint).toBeUndefined();
  });

  it("marks each top-level forum message with its lazy-created thread reply target", async () => {
    const db = createMessageHydrationDb({
      channels: [textChannelRow({ id: "forum_1", name: "ideas", type: "forum" })],
    });
    const [first, second] = await agentInbox.toAgentMessages(
      db,
      [
        rawMsg({ id: "m_first", channelId: "forum_1", seq: 12 }),
        rawMsg({ id: "m_second", channelId: "forum_1", seq: 13 }),
      ],
      "viewer_1"
    );
    expect(first).toMatchObject({
      channel: "/studio#0042/ideas",
      hint: "This is a forum post, please reply in /studio#0042/ideas/#12.",
    });
    expect(second).toMatchObject({
      channel: "/studio#0042/ideas",
      seq: "#13",
      hint: "This is a forum post, please reply in /studio#0042/ideas/#13.",
    });
  });

  it("treats a forum post thread as an ordinary thread with no extra hint", async () => {
    const db = createSequentialDb([
      [textChannelRow({ id: "post_1", name: "post-x", type: "thread", parentChannelId: "forum_1", parentMessageId: "m_root" })],
      [ALICE_AUTHOR],
      [{ id: "forum_1", name: "ideas", type: "forum" }],
      [STUDIO_SERVER],
      [{ id: "m_root", seq: 12 }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(db, [rawMsg({ channelId: "post_1" })], "viewer_1");
    expect(msg!.channel).toBe("/studio#0042/ideas/#12");
    expect(msg!.hint).toBeUndefined();
  });

  it("hydrates a DM message, addressing the OTHER party (as a name#0042 handle) relative to viewerId", async () => {
    // Call order: 1. channels query (returns the type=dm channel), 2. author
    // names, 3. single-query DM-peer access-member INNER JOIN user lookup.
    const db = createSequentialDb([
      [dmChannelRow()],
      [ALICE_AUTHOR],
      [{ channelId: "dm_ch_1", id: "peer_1", name: "Bob", discriminator: "9999" }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ channelId: "dm_ch_1" })],
      "viewer_1"
    );
    expect(msg!.channel).toBe(formatRef({ server: DM_SERVER, channel: "Bob#9999" }));
    expect(msg!.hint).toBeUndefined();
  });

  it("fails the whole delivery without leaking an id when the scope can't be resolved", async () => {
    const db = createMessageHydrationDb({ channels: [], authors: [{ id: "u_1", name: "Alice" }], servers: [] });
    await expect(agentInbox.toAgentMessages(db, [rawMsg({ channelId: "ch_gone" })], "viewer_1"))
      .rejects.toThrow("Channel identity unavailable");
  });

  it("fails the whole batch when a DM peer identity cannot hydrate", async () => {
    const db = createSequentialDb([
      [dmChannelRow()],
      [ALICE_AUTHOR],
      [], // DM peer INNER JOIN user lookup misses
    ]);
    const delivery = agentInbox.toAgentMessages(db, [rawMsg({ channelId: "dm_ch_1" })], "viewer_1");
    await expect(delivery).rejects.toThrow("DM peer identity unavailable");
    await expect(delivery).rejects.not.toThrow(/peer_internal_1|dm_ch_1/);
  });

  it("fails a mixed valid+orphan DM batch atomically", async () => {
    const rows = [rawMsg({ id: "m_valid", channelId: "ch_valid" }), rawMsg({ id: "m_orphan", channelId: "dm_orphan", seq: 2 })];
    const db = createSequentialDb([
      [textChannelRow({ id: "ch_valid", type: "text" }), dmChannelRow("dm_orphan")],
      [ALICE_AUTHOR],
      [], // DM peer INNER JOIN user misses for dm_orphan
      [STUDIO_SERVER],
    ]);
    await expect(agentInbox.toAgentMessages(db, rows, "viewer_1"))
      .rejects.toThrow("DM peer identity unavailable");
  });

  // A thread channel row exists but its parent/root no longer hydrates. The
  // entire delivery must fail so the cursor stays put until data repair.
  it("degraded thread fails the whole delivery instead of emitting a bogus ref", async () => {
    // Call order: 1. channels (the thread row itself), 2. author names,
    // 3. parentChannels (EMPTY — parent didn't resolve), 4. servers,
    // 5. parentMessages (EMPTY — root seq didn't resolve).
    const db = createSequentialDb([
      [textChannelRow({ id: "thread_1", name: "thread-x", type: "thread", parentChannelId: "ch_gone_parent", parentMessageId: "m_gone_root" })],
      [{ id: "u_1", name: "Alice" }],
      [], // parentChannels: parent didn't hydrate
      [STUDIO_SERVER],
      [], // parentMessages: root seq didn't hydrate
    ]);
    await expect(agentInbox.toAgentMessages(db, [rawMsg({ channelId: "thread_1" })], "viewer_1"))
      .rejects.toThrow("Channel identity unavailable");
  });

  it("uses a non-routable sentinel when the author identity is missing", async () => {
    const db = createMessageHydrationDb({ authors: [] });
    const [msg] = await agentInbox.toAgentMessages(db, [rawMsg({ authorId: "u_ghost" })], "viewer_1");
    expect(msg!.sender).toBe("Deleted user");
    expect(JSON.stringify(msg)).not.toContain("u_ghost");
  });

  it("preserves 101 mixed-author rows across hydration chunks, changing only the missing display identity", async () => {
    const rows = Array.from({ length: 101 }, (_, i) => rawMsg({
      id: `m_${i}`,
      authorId: `u_${i}`,
      seq: i + 1,
      content: `body_${i}`,
    }));
    const users0to99 = Array.from({ length: 100 }, (_, i) => ({
      id: `u_${i}`,
      name: `User${i}`,
      discriminator: String(i).padStart(4, "0"),
    }));
    const attachments = new Map([["m_100", [{ id: "att_1", filename: "proof.txt", contentType: "text/plain", size: 5 }]]]);
    const db = createSequentialDb([
      [textChannelRow({ type: "text" })],
      users0to99,
      [], // second (>100) author chunk: u_100 is deleted
      [STUDIO_SERVER],
    ]);
    const out = await agentInbox.toAgentMessages(db, rows, "viewer_1", attachments);
    expect(out).toHaveLength(101);
    expect(out.map((m) => m.seq)).toEqual(Array.from({ length: 101 }, (_, i) => `#${i + 1}`));
    expect(out[0]).toMatchObject({ sender: "@User0#0000", content: { text: "body_0" } });
    expect(out[100]).toMatchObject({
      sender: "Deleted user",
      content: { text: "body_100", attachments: [{ id: "att_1", filename: "proof.txt" }] },
    });
    expect(JSON.stringify(out)).not.toContain("u_100");
  });

  it("read/resolvable: a channel reply gets content.replyTo = { seq, sender } from the in-scope target", async () => {
    // Call order (synchronous phase): 0 channels, 1 author names, 2 batched
    // reply-scope query; then (post-await) 3 servers.
    const db = createMessageHydrationDb({
      replies: [{ id: "m_target", channelId: "ch_1", seq: 37, authorName: "Ana", discriminator: "0012" }],
    });
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_target" })],
      "viewer_1"
    );
    expect(msg!.content.replyTo).toEqual({ seq: formatSeq(37), sender: "@Ana#0012" });
  });

  it("read/DM scope: a DM reply resolves the peer's seq + handle correctly", async () => {
    // Call order: 0 channels, 1 author names, 2 batched reply-scope query,
    // 3 single-query DM-peer INNER JOIN user lookup.
    const db = createSequentialDb([
      [dmChannelRow()],
      [ALICE_AUTHOR],
      [{ id: "m_target", channelId: "dm_ch_1", seq: 8, authorName: "Bob", discriminator: "9999" }],
      [{ channelId: "dm_ch_1", id: "peer_1", name: "Bob", discriminator: "9999" }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ channelId: "dm_ch_1", replyToId: "m_target" })],
      "viewer_1"
    );
    expect(msg!.content.replyTo).toEqual({ seq: formatSeq(8), sender: "@Bob#9999" });
  });

  it("read/deleted target: replyToId with no in-scope target → replyTo absent (no sentinel)", async () => {
    const db = createMessageHydrationDb({ replies: [] });
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_gone" })],
      "viewer_1"
    );
    expect(msg!.content).not.toHaveProperty("replyTo");
  });

  it("read/soft-deleted target: preserves seq with blank sender so signed replyToRef verifies", async () => {
    const db = createMessageHydrationDb({
      replies: [{
        id: "m_soft_del",
        channelId: "ch_1",
        seq: 37,
        authorName: "Ana",
        discriminator: "0012",
        deletedAt: "2026-10-28T01:00:00Z",
      }],
    });
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_soft_del" })],
      "viewer_1"
    );
    expect(msg!.content.replyTo).toEqual({ seq: formatSeq(37), sender: "" });
  });

  it("read/out-of-scope target: scope-first query returns nothing → replyTo absent", async () => {
    // getMessagesByIdsInScope scopes on the ROW's own channel; a target that
    // lives in another channel simply doesn't come back in the batch.
    const db = createMessageHydrationDb({ replies: [] });
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_elsewhere" })],
      "viewer_1"
    );
    expect(msg!.content).not.toHaveProperty("replyTo");
  });

  it("read/seq-0 target: replyToId → a legacy seq 0 row → replyTo absent", async () => {
    const db = createMessageHydrationDb({
      replies: [{ id: "m_legacy", seq: 0, authorName: "Ana", discriminator: "0012" }],
    });
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_legacy" })],
      "viewer_1"
    );
    expect(msg!.content).not.toHaveProperty("replyTo");
  });

  it("read/non-reply: replyToId null → no replyTo key and no extra reply query", async () => {
    // Only 3 selects (channels, authors, servers) — resolveReplyRefs returns
    // early with no db call when no row carries a replyToId.
    const db = createMessageHydrationDb();
    const [msg] = await agentInbox.toAgentMessages(db, [rawMsg()], "viewer_1");
    expect(msg!.content).not.toHaveProperty("replyTo");
    expect(db.select).toHaveBeenCalledTimes(3);
  });

  it("read/cited-author-not-in-batch: sender comes from the scoped target row, not the batch", async () => {
    // The only row's author is u_1/Alice; the cited target's author is Ana,
    // who authored no row in this batch. replyTo.sender must still resolve to
    // Ana's handle — proving it's read off getMessagesByIdsInChannels, not the
    // `users` batch lookup.
    const db = createMessageHydrationDb({
      replies: [{ id: "m_target", channelId: "ch_1", seq: 4, authorName: "Ana", discriminator: "0012" }],
    });
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_target" })],
      "viewer_1"
    );
    expect(msg!.content.replyTo?.sender).toBe("@Ana#0012");
  });

  it("read/cross-scope batch: two channels each with a reply resolve within their own scope", async () => {
    // Two rows in two channels, each replying to a target in its OWN channel.
    // resolveReplyRefs issues a single multi-channel query keyed by (channelId, id).
    // Sync call phase: 0 channels, 1 authors, 2 batched reply targets; then 3 servers.
    const db = createMessageHydrationDb({
      channels: [textChannelRow(), textChannelRow({ id: "ch_2", name: "random" })],
      replies: [
        { id: "t_1", channelId: "ch_1", seq: 11, authorName: "Ana", discriminator: "0012" },
        { id: "t_2", channelId: "ch_2", seq: 22, authorName: "Ben", discriminator: "3456" },
      ],
    });
    const msgs = await agentInbox.toAgentMessages(
      db,
      [
        rawMsg({ id: "m_a", channelId: "ch_1", replyToId: "t_1" }),
        rawMsg({ id: "m_b", channelId: "ch_2", replyToId: "t_2" }),
      ],
      "viewer_1"
    );
    const byChannel = new Map(msgs.map((m) => [m.channel, m]));
    expect(byChannel.get(formatRef({ server: "studio#0042", channel: "general" }))!.content.replyTo)
      .toEqual({ seq: formatSeq(11), sender: "@Ana#0012" });
    expect(byChannel.get(formatRef({ server: "studio#0042", channel: "random" }))!.content.replyTo)
      .toEqual({ seq: formatSeq(22), sender: "@Ben#3456" });
  });

  it("read/question: returns structured content.question JSON (no text, no internal userId) for string or array embeds, and falls back to text when malformed", async () => {
    const card = buildDecisionCardEmbed(
      DecisionCardInputSchema.parse({
        summary: "定一下时间",
        questions: [
          {
            id: "day",
            header: "日期",
            question: "哪天开会？",
            options: [
              { id: "thu", label: "周四", recommended: true },
              { id: "fri", label: "周五" },
            ],
          },
        ],
      }),
      [{ userId: "u_internal_gus", handle: "gus#1813" }],
    );

    const db = createMessageHydrationDb({
      replies: [{ id: "m_prev", channelId: "ch_1", seq: 4, authorName: "Gus", discriminator: "1813" }],
    });

    const [fromJsonString, fromParsedArray, malformedFallback] = await agentInbox.toAgentMessages(
      db,
      [
        rawMsg({
          id: "m_q1",
          seq: 5,
          content: "定一下时间\n哪天开会？",
          replyToId: "m_prev",
          type: "question",
          embeds: JSON.stringify([{ ...card, respondedUserIds: ["u_internal_gus"] }]),
        }),
        rawMsg({
          id: "m_q2",
          seq: 6,
          content: "定一下时间\n哪天开会？",
          type: "question",
          embeds: [card],
        }),
        rawMsg({
          id: "m_q_bad",
          seq: 7,
          content: "fallback summary",
          type: "question",
          embeds: "{invalid-json",
        }),
      ],
      "viewer_1",
    );

    const expectedQuestion = {
      mentions: ["@gus#1813"],
      summary: "定一下时间",
      questions: [
        {
          id: "day",
          header: "日期",
          question: "哪天开会？",
          multiSelect: false,
          allowOther: true,
          options: [
            { id: "thu", label: "周四", recommended: true },
            { id: "fri", label: "周五" },
          ],
        },
      ],
    };

    expect(fromJsonString!.content).toEqual({
      question: expectedQuestion,
      replyTo: { seq: "#4", sender: "@Gus#1813" },
    });
    expect(fromJsonString!.content).not.toHaveProperty("text");
    expect(JSON.stringify(fromJsonString!.content)).not.toContain("u_internal_gus");

    expect(fromParsedArray!.content).toEqual({ question: expectedQuestion });
    expect(fromParsedArray!.content).not.toHaveProperty("text");

    expect(malformedFallback!.content).toEqual({ text: "fallback summary" });
  });

  it("read/memoryUpdate: unwraps bot_memory_updated embeds into content.memoryUpdate (no text, no internal IDs), handles piiFiltered/legacy rows, and falls back to text when malformed", async () => {
    const sections = [{ section: "Red Lines", changes: [{ op: "removed" as const, text: "- Old rule." }, { op: "added" as const, text: "- Keep PRs minimal." }] }];
    const fullEmbed = buildBotMemoryUpdateEmbed({
      botId: "u_internal_bot_9",
      eventId: "ev_mem_9",
      occurredAt: "2026-12-20T07:38:00.000Z",
      memoryChanged: true,
      addedLines: 2,
      removedLines: 1,
      truncated: true,
      sections,
      experiences: [{ path: "experiences/pr-delivery.md", op: "modified" }],
    });
    const piiEmbed = buildBotMemoryUpdateEmbed({
      botId: "u_internal_bot_9",
      occurredAt: "2026-12-20T07:40:00.000Z",
      memoryChanged: true,
      addedLines: 1,
      removedLines: 0,
      piiFiltered: true,
      experiences: [{ path: "experiences/owner-prefs.md", op: "added" }],
    });
    const legacyEmbed = buildBotMemoryUpdateEmbed({
      botId: "u_internal_bot_9",
      occurredAt: "2026-12-19T12:00:00.000Z",
      memoryChanged: false,
      addedLines: 0,
      removedLines: 0,
      experiences: [{ path: "experiences/ci.md", op: "modified" }],
    });

    const db = createMessageHydrationDb({
      replies: [{ id: "m_prev", channelId: "ch_1", seq: 9, authorName: "Gus", discriminator: "1813" }],
    });

    const [fromJsonString, fromPiiArray, fromLegacyRow, malformedEmbed, missingEmbed] = await agentInbox.toAgentMessages(
      db,
      [
        rawMsg({ id: "m_mem_1", seq: 10, type: "chat", content: "Updated memory (3 lines, 1 note)", replyToId: "m_prev", embeds: JSON.stringify([fullEmbed]) }),
        rawMsg({ id: "m_mem_2", seq: 11, type: "chat", content: "Updated memory (1 line, 1 note, hidden by privacy filter)", embeds: [piiEmbed] }),
        rawMsg({ id: "m_mem_3", seq: 12, type: "chat", content: "Updated memory (1 note)", embeds: JSON.stringify([legacyEmbed]) }),
        rawMsg({ id: "m_mem_bad", seq: 13, type: "chat", content: "Updated memory (2 lines)", embeds: JSON.stringify([{ kind: "bot_memory_updated", version: 1, botId: "" }]) }),
        rawMsg({ id: "m_mem_none", seq: 14, type: "chat", content: "Updated memory (1 line)", embeds: null }),
      ],
      "viewer_1",
    );

    expect(fromJsonString!.content).toEqual({
      memoryUpdate: {
        occurredAt: "2026-12-20T07:38:00.000Z",
        memoryChanged: true,
        addedLines: 2,
        removedLines: 1,
        truncated: true,
        sections,
        experiences: [{ path: "experiences/pr-delivery.md", op: "modified" }],
      },
      replyTo: { seq: "#9", sender: "@Gus#1813" },
    });
    expect(fromJsonString!.content).not.toHaveProperty("text");
    expect(JSON.stringify(fromJsonString!.content)).not.toContain("u_internal_bot_9");
    expect(JSON.stringify(fromJsonString!.content)).not.toContain("ev_mem_9");

    expect(fromPiiArray!.content).toEqual({
      memoryUpdate: {
        occurredAt: "2026-12-20T07:40:00.000Z",
        memoryChanged: true,
        addedLines: 1,
        removedLines: 0,
        piiFiltered: true,
        experiences: [{ path: "experiences/owner-prefs.md", op: "added" }],
      },
    });
    expect(fromPiiArray!.content).not.toHaveProperty("text");

    expect(fromLegacyRow!.content).toEqual({
      memoryUpdate: {
        occurredAt: "2026-12-19T12:00:00.000Z",
        memoryChanged: false,
        addedLines: 0,
        removedLines: 0,
        experiences: [{ path: "experiences/ci.md", op: "modified" }],
      },
    });

    expect(malformedEmbed!.content).toEqual({ text: "Updated memory (2 lines)" });
    expect(missingEmbed!.content).toEqual({ text: "Updated memory (1 line)" });
  });
});

describe("toAgentMessage", () => {
  it("returns the single hydrated message (convenience wrapper)", async () => {
    const db = createMessageHydrationDb();
    const msg = await agentInbox.toAgentMessage(db, rawMsg(), "viewer_1");
    expect(msg.sender).toBe("@Alice#1234");
  });
});

describe("listUnreadMessagesForAgent", () => {
  // Call order (top-level anchor scope + unread candidate pruning BEFORE the
  // messages SQL so `.limit(max)` operates on already-allowed unread candidates):
  //  1. `listVisibleTopLevelChannelsForUser` → top-level channels joined with server membership + category
  //  2. `listVisibleTopLevelChannelsForUser` → viewer access channel-member rows
  //  3. `listReadableDmAndGroupAnchorChannelsForUser` → blocked-DM anti-join inner builder
  //  4. `listReadableDmAndGroupAnchorChannelsForUser` → DM/group_dm access channels
  //  5. `loadUserNotificationSettingLookup` → preloaded notification settings
  //  6. `loadUserNotificationSettingLookup` → server default notification levels
  //  7. `loadUserNotificationSettingLookup` → channel default notification levels
  //  8. `filterChannelIdsWithPotentialUnread` → non-thread unread candidate IDs
  //  9. `listParticipatingUnreadCandidateThreads` → participating unread thread metadata
  // 10. The messages SQL itself
  it("strips internal author join columns before returning rows", async () => {
    const db = createUnreadScopeDb({
      tail: [[{ ...rawMsg(), authorName: "Alice", authorDiscriminator: "0001" }]],
    });
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result).toEqual([rawMsg()]);
    expect(result[0]).not.toHaveProperty("authorName");
    expect(result[0]).not.toHaveProperty("authorDiscriminator");
  });

  it("passes opts.max through to .limit()", async () => {
    const db = createUnreadScopeDb();
    await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 17 });
    expect(findQueryChain(db, "limit").limit).toHaveBeenCalledWith(17);
  });

  it("joins read-state + channel + channel-member + server-member on the messages SQL (visibility & participation are pre-narrowed)", async () => {
    const db = createUnreadScopeDb();
    await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expectPreNarrowedJoins(findQueryChain(db, "limit"));
  });

  it("excludes thread channels the bot isn't a participant of from the allowed set", async () => {
    const db = createUnreadScopeDb({
      topLevel: [visibleTopLevelChannel("ch_a")],
      candidates: [{ channelId: "ch_a" }],
      tail: [[{ ...rawMsg({ id: "m_a", channelId: "ch_a" }), lastReadSeq: 0 }]],
    });
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result.map((r) => r.id)).toEqual(["m_a"]);
  });

  it("counts an access-visible unnotified thread as marked while excluding it from unread delivery", async () => {
    const visibleChannelIds = ["thread_visible_unnotified"];
    const markDb = createSequentialDb([[{ count: 1 }]]);
    await expect(marks.countMarksForUser(markDb, "bot_1", { visibleChannelIds }))
      .resolves.toBe(1);

    const unreadDb = createScopeDeliverableDb(
      { id: "thread_visible_unnotified", type: "thread", serverId: "srv_1", parentChannelId: "ch_parent" },
      [], // listParticipatingThreadIds: not participating → returns early without querying messages
    );
    await expect(agentInbox.listUnreadMessagesForAgent(unreadDb, "bot_1", {
      max: 50,
      visibleChannelIds,
    })).resolves.toEqual([]);
    // 1 channel metadata + 1 jsonTextSet subquery + 3 settings/defaults + 1 participant check = 6 select calls, 0 message queries
    expect(unreadDb.select).toHaveBeenCalledTimes(6);
  });

  it("keeps thread channels when the bot IS a participant", async () => {
    const db = createUnreadScopeDb({
      topLevel: [visibleTopLevelChannel("ch_a")],
      candidates: [{ channelId: "ch_a" }],
      threads: [{ id: "ch_b_thread", type: "thread", serverId: "srv_1", parentChannelId: "ch_a", archived: 0 }],
      tail: [[{ ...rawMsg({ id: "m_b", channelId: "ch_b_thread" }), lastReadSeq: 0 }]],
    });
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result.map((r) => r.id)).toEqual(["m_b"]);
  });

  it("returns [] without hitting the channel messages SQL when the bot has no server memberships or DM channels", async () => {
    const db = createSequentialDb([[], [], [], [], [], [], []]);
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result).toEqual([]);
  });
});

describe("getLatestUnreadMessageForAgent", () => {
  it("returns null when there's no unread anywhere", async () => {
    const db = createUnreadScopeDb();
    const result = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    expect(result).toBeNull();
  });

  it("returns the single most-recent unread message id", async () => {
    const db = createUnreadScopeDb({
      tail: [[{ id: "m_latest", createdAt: "2026-07-01T00:00:00.000Z" }]],
    });
    const result = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    expect(result).toEqual({ messageId: "m_latest" });
  });

  it("excludes thread channels the bot isn't a participant of from the messages SQL entirely", async () => {
    const db = createUnreadScopeDb({
      topLevel: [visibleTopLevelChannel("ch_text")],
      candidates: [{ channelId: "ch_text" }],
      tail: [[{ id: "m_text", createdAt: "2026-07-01T00:00:00.000Z" }]],
    });
    const result = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    expect(result).toEqual({ messageId: "m_text" });
  });

  it("orders by createdAt desc and asks for a single row (allowed-set is pre-narrowed, no post-filter window needed)", async () => {
    const db = createUnreadScopeDb();
    await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    const chainResult = findQueryChain(db, "limit");
    expect(chainResult.orderBy).toHaveBeenCalledTimes(1);
    expect(chainResult.limit).toHaveBeenCalledWith(1);
  });

  it("joins read-state + channel + channel-member + server-member before crossJoin, plus mention priority leftJoin", async () => {
    const db = createUnreadScopeDb();
    await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    const chain = findQueryChain(db, "limit");
    expect(chain.crossJoin).toHaveBeenCalledTimes(1);
    expect(chain.leftJoin).toHaveBeenCalledTimes(4);
    expect(chain.leftJoin.mock.invocationCallOrder[2]).toBeLessThan(chain.crossJoin.mock.invocationCallOrder[0]!);
    expect(chain.leftJoin.mock.invocationCallOrder[3]).toBeGreaterThan(chain.crossJoin.mock.invocationCallOrder[0]!);
  });
});

describe("resolveUnreadNoticeChannel", () => {
  it("DM scope: produces a handle-based ref (/.dm/name#0042) via unified batch resolver, not a raw peerId", async () => {
    const db = createSequentialDb([
      [dmChannelRow()],
      [{ channelId: "dm_ch_1", userId: "u_bob", name: "Bob", discriminator: "9999" }],
    ]);
    const result = await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "dm_ch_1" }, "bot_1");
    expect(result).toBe(formatRef({ server: DM_SERVER, channel: "Bob#9999" }));
  });

  it("DM scope: null when the channel itself doesn't resolve", async () => {
    const db = createSequentialDb([[]]);
    const result = await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "dm_gone" }, "bot_1");
    expect(result).toBeNull();
  });

  it("DM scope: null (never a bare-peerId placeholder) when the peer no longer resolves to a name+discriminator", async () => {
    const db = createSequentialDb([
      [dmChannelRow()],
      [{ channelId: "dm_ch_1", userId: "u_bob", name: null, discriminator: null }],
    ]);
    const result = await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "dm_ch_1" }, "bot_1");
    expect(result).toBeNull();
  });

  it("reuses preloaded channel metadata without re-reading community_channel across text, thread, and DM scopes", async () => {
    // Text channel with preloaded hint: only 1 query (community_server)
    const textDb = createSequentialDb([[{ name: "Studio", discriminator: "0042" }]]);
    await expect(agentInbox.resolveUnreadNoticeChannel(textDb, {
      channelId: "ch_1",
      channel: textChannelRow({ type: "text" }) as any,
    })).resolves.toBe("/Studio#0042/general");

    // Thread with preloaded hint: parent channel, root message, and server handle resolved in 1 joined query
    const threadDb = createSequentialDb([
      [{
        parentId: "ch_1",
        parentType: "text",
        parentName: "general",
        parentServerId: "srv_1",
        rootSeq: 7,
        serverName: "Studio",
        serverDiscriminator: "0042",
      }],
    ]);
    await expect(agentInbox.resolveUnreadNoticeChannel(threadDb, {
      channelId: "th_1",
      channel: textChannelRow({ id: "th_1", name: "post", type: "thread", parentChannelId: "ch_1", parentMessageId: "msg_root" }) as any,
    })).resolves.toBe("/Studio#0042/general/#7");

    // DM with preloaded hint: only 1 query (peer access member join user)
    const dmDb = createSequentialDb([[{ name: "Bob", discriminator: "9999" }]]);
    await expect(agentInbox.resolveUnreadNoticeChannel(dmDb, {
      channelId: "dm_ch_1",
      channel: dmChannelRow() as any,
    }, "bot_1")).resolves.toBe(formatRef({ server: DM_SERVER, channel: "Bob#9999" }));
  });
});

describe("getInboxSnapshotForAgent", () => {
  it("returns [] when the joined snapshot has no pending unread", async () => {
    const db = createUnreadScopeDb();
    const result = await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
    expect(result).toEqual([]);
  });

  it("preserves 101 snapshot rows with a missing boundary identity", async () => {
    const channelTypes = Array.from({ length: 101 }, (_, i) => ({ id: `ch_${i}`, type: "text", serverId: "srv_1", parentChannelId: null }));
    const joined = channelTypes.map(({ id }, i) => ({
      channelId: id, pendingCount: i + 1, firstPendingSeq: i + 2,
      latestSeq: i + 3, mentionCount: i % 2,
      sender: i === 100 ? null : {
        id: `sender_${i}`, name: `Sender${i}`, discriminator: String(i).padStart(4, "0"),
      },
    }));
    const db = createSequentialDb([channelTypes, [], [], [], [], joined]);
    const out = await agentInbox.getInboxSnapshotForAgent(db, "bot_1", {
      accessVisibleChannelIds: channelTypes.map(({ id }) => id),
    });
    expect(out).toHaveLength(101);
    expect(out.map((r) => r.channelId)).toEqual(channelTypes.map((c) => c.id));
    expect(out[0]).toMatchObject({ latestSender: "@Sender0#0000", pendingCount: 1, latestSeq: 3 });
    expect(out[100]).toMatchObject({
      latestSender: "Deleted user", pendingCount: 101, firstPendingSeq: 102, latestSeq: 103,
    });
    expect(JSON.stringify(out)).not.toContain("sender_100");
  });

  it("projects latestSender and hasMention from the joined snapshot", async () => {
    const db = createSequentialDb([
      [
        { id: "ch_1", type: "text", serverId: "srv_1", parentChannelId: null },
        { id: "ch_2", type: "text", serverId: "srv_1", parentChannelId: null },
      ],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [], // grouped subquery slot
      [
        { channelId: "ch_1", pendingCount: 3, firstPendingSeq: 5, latestSeq: 7,
          mentionCount: 1, sender: ALICE_AUTHOR },
        { channelId: "ch_2", pendingCount: 1, firstPendingSeq: 9, latestSeq: 9,
          mentionCount: 0, sender: null },
      ],
    ]);
    const result = await agentInbox.getInboxSnapshotForAgent(db, "bot_1", {
      accessVisibleChannelIds: ["ch_1", "ch_2"],
    });
    expect(result).toEqual([
      { channelId: "ch_1", pendingCount: 3, firstPendingSeq: 5, latestSeq: 7,
        latestSender: "@Alice#1234", hasMention: true },
      { channelId: "ch_2", pendingCount: 1, firstPendingSeq: 9, latestSeq: 9,
        latestSender: "Deleted user", hasMention: false },
    ]);
  });

  it("excludes thread channels the bot isn't a participant of from the allowed set", async () => {
    const db = createUnreadScopeDb({
      topLevel: [visibleTopLevelChannel("ch_thread", { type: "thread" })],
      candidates: [],
      threads: [],
      tail: [],
    });
    const result = await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
    expect(result).toEqual([]);
  });

  it("joins read-state + channel + channel-member + server-member on the aggregation SQL (visibility & participation are pre-narrowed)", async () => {
    const db = createUnreadScopeDb({ tail: [[], []] });
    await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
    expectPreNarrowedJoins(findQueryChain(db, "groupBy"));
  });
});

describe("toInboxRows", () => {
  it("returns [] and never touches the db for an empty row list", async () => {
    const db = createSequentialDb([]);
    const result = await agentInbox.toInboxRows(db, [], "viewer_1");
    expect(result).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("sets dm/thread/mention flags based on the row shape", async () => {
    // Row 1: a DM channel (type=dm) with a mention. Row 2: a thread-channel
    // row, no mention. DMs are channels now, so BOTH rows resolve through
    // `resolveScopeRefs`'s single `channels` query — there is no separate dms
    // query, and the `dm` flag comes from `scope.isDm` (channel type=dm).
    const rows: agentInbox.InboxSnapshotRow[] = [
      {
        channelId: "dm_ch_1",
        pendingCount: 2,
        firstPendingSeq: 1,
        latestSeq: 2,
        latestSender: "@Bob",
        hasMention: true,
      },
      {
        channelId: "thread_1",
        pendingCount: 1,
        firstPendingSeq: 10,
        latestSeq: 10,
        latestSender: "@Alice",
        hasMention: false,
      },
    ];
    const db = createSequentialDb([
      [
        dmChannelRow(),
        textChannelRow({ id: "thread_1", name: "thread-x", type: "thread", parentChannelId: "ch_parent", parentMessageId: "m_root" }),
      ],
      [{ channelId: "dm_ch_1", id: "peer_1", name: "Bob", discriminator: "9999" }],
      [{ id: "ch_parent", name: "general" }],
      [STUDIO_SERVER],
      [{ id: "m_root", seq: 3 }],
    ]);
    const result = await agentInbox.toInboxRows(db, rows, "viewer_1");
    expect(result[0]).toMatchObject({
      channel: formatRef({ server: DM_SERVER, channel: "Bob#9999" }),
      flags: ["dm", "mention"],
    });
    expect(result[1]).toMatchObject({
      channel: formatRef({ server: "studio#0042", channel: "general", threadRootSeq: 3 }),
      flags: ["thread"],
    });
  });
});

describe("listMessagesBySeq", () => {
  it("paginates real channel sequences without reading another scope or seq zero", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      await db.insert(user).values({ id: "author", name: "Author", email: "author@example.test" }).run();
      await db.insert(communityChannel).values([{ id: "target", type: "dm" }, { id: "other", type: "dm" }]).run();
      await db.insert(communityMessage).values([
        ...[0, 1, 3, 5, 7, 9].map(seq => ({ id: `target-${seq}`, seq, authorId: "author", channelId: "target" })),
        { id: "target-sys-6", seq: 6, authorId: "author", channelId: "target", type: "system", content: "Received DM from @Alice#1234: hi" },
        { id: "other-5", seq: 5, authorId: "author", channelId: "other" },
      ]).run();
      const scope = { channelId: "target" };
      const cases = [
        { opts: { limit: 2 }, expected: [7, 9], hasMore: true },
        { opts: { after: 3, limit: 2 }, expected: [5, 7], hasMore: true },
        { opts: { after: 0, limit: 2 }, expected: [1, 3], hasMore: true },
        { opts: { after: -1, limit: 2 }, expected: [1, 3], hasMore: true },
        { opts: { before: 9, limit: 2 }, expected: [5, 7], hasMore: true },
        { opts: { around: 5, limit: 3 }, expected: [3, 5, 7], hasMore: true },
        { opts: { around: 0, limit: 10 }, expected: [1, 3, 5, 7, 9], hasMore: false },
        { opts: { around: -1, limit: 10 }, expected: [1, 3, 5, 7, 9], hasMore: false },
      ];
      for (const { opts, expected, hasMore } of cases) {
        const page = await agentInbox.listMessagesBySeq(db, scope, opts);
        expect(page.items.map(item => item.id)).toEqual(expected.map(seq => `target-${seq}`));
        expect(page.hasMore).toBe(hasMore);
        expect(page.latestSeq).toBe(expected.at(-1));
      }
    } finally {
      sqlite.close();
    }
  });

  it("default (no cursor): fetches latest page desc then reverses to ascending", async () => {
    const db = createSequentialDb([
      [rawMsg({ id: "m_3", seq: 3 }), rawMsg({ id: "m_2", seq: 2 }), rawMsg({ id: "m_1", seq: 1 })],
    ]);
    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { limit: 50 });
    expect(result.items.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(result.hasMore).toBe(false);
    expect(result.latestSeq).toBe(3);
  });

  it("after cursor: ascending order, trims the probe row and reports hasMore", async () => {
    // limit=2 → fetches limit+1=3 rows to probe for more.
    const db = createSequentialDb([
      [rawMsg({ id: "m_2", seq: 2 }), rawMsg({ id: "m_3", seq: 3 }), rawMsg({ id: "m_4", seq: 4 })],
    ]);
    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { after: 1, limit: 2 });
    expect(result.items.map((m) => m.seq)).toEqual([2, 3]);
    expect(result.hasMore).toBe(true);
    expect(result.latestSeq).toBe(3);
  });

  it("before cursor: fetched desc, reversed to ascending, probe row trimmed off the OLD end", async () => {
    const db = createSequentialDb([
      [rawMsg({ id: "m_9", seq: 9 }), rawMsg({ id: "m_8", seq: 8 }), rawMsg({ id: "m_7", seq: 7 })],
    ]);
    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { before: 10, limit: 2 });
    expect(result.items.map((m) => m.seq)).toEqual([8, 9]);
    expect(result.hasMore).toBe(true);
  });

  it("around cursor: merges before/at/after into one ascending window", async () => {
    // 3 selects: at (exact match), before (desc, reversed), after (asc).
    const db = createSequentialDb([
      [rawMsg({ id: "m_5", seq: 5 })],
      [rawMsg({ id: "m_4", seq: 4 })],
      [rawMsg({ id: "m_6", seq: 6 })],
    ]);
    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { around: 5, limit: 10 });
    expect(result.items.map((m) => m.seq)).toEqual([4, 5, 6]);
  });

  it("around cursor: probes both sides for hasMore and trims back to limit", async () => {
    const db = createSequentialDb([
      [rawMsg({ id: "m_5", seq: 5 })],
      [rawMsg({ id: "m_4", seq: 4 }), rawMsg({ id: "m_3", seq: 3 })],
      [rawMsg({ id: "m_6", seq: 6 }), rawMsg({ id: "m_7", seq: 7 })],
    ]);

    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { around: 5, limit: 3 });

    expect(result.items.map((m) => m.seq)).toEqual([4, 5, 6]);
    expect(result.hasMore).toBe(true);
    expect(result.latestSeq).toBe(6);
  });

  it("around cursor: excludes legacy seq 0 from the anchor query", async () => {
    const db = createSequentialDb([
      [], // at seq 0 is intentionally filtered out by excludeSentinel
      [],
      [rawMsg({ id: "m_1", seq: 1 })],
    ]);

    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { around: 0, limit: 10 });

    expect(result.items.map((m) => m.seq)).toEqual([1]);
    expect(result.hasMore).toBe(false);
  });

  it("returns latestSeq undefined for an empty page", async () => {
    const db = createSequentialDb([[]]);
    const result = await agentInbox.listMessagesBySeq(db, { channelId: "ch_empty" }, {});
    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.latestSeq).toBeUndefined();
  });

  it("caps limit at 200 even when a larger value is requested", async () => {
    const db = createSequentialDb([[]]);
    await agentInbox.listMessagesBySeq(db, { channelId: "ch_1" }, { limit: 9999 });
    const chainResult = db.select.mock.results[0]!.value;
    expect(chainResult.limit).toHaveBeenCalledWith(201);
  });
});

describe("hasDeliverableUnreadForAgentScope", () => {
  const TEXT_SCOPE = { id: "c1", type: "text", serverId: "srv_1", parentChannelId: null };
  const THREAD_SCOPE = { id: "thread_x", type: "thread", serverId: "srv_1", parentChannelId: "c1" };

  it("returns true when a deliverable message beyond `seen` exists", async () => {
    const db = createScopeDeliverableDb(TEXT_SCOPE, [{ seq: 7 }]);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "c1", 3);
    expect(result).toBe(true);
  });

  it("returns false when nothing is deliverable beyond `seen` (pre-join backlog / own / already read)", async () => {
    const db = createScopeDeliverableDb(TEXT_SCOPE, []);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "c1", 0);
    expect(result).toBe(false);
  });

  it("probes with limit(1) — existence check, not a full scan", async () => {
    const db = createScopeDeliverableDb(TEXT_SCOPE, []);
    await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "c1", 0);
    // The existence scan is the 5th select (metadata, settings, server defaults, channel defaults, scan).
    const chainResult = db.select.mock.results[4]!.value;
    expect(chainResult.limit).toHaveBeenCalledWith(1);
  });

  it("returns false for a non-participated thread even with unread beyond `seen` (never-drop deadlock fix)", async () => {
    const db = createScopeDeliverableDb(THREAD_SCOPE, []);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "thread_x", 0);
    expect(result).toBe(false);
    expect(db.select).toHaveBeenCalledTimes(6);
  });

  it("returns true for a participated thread with a deliverable message (mention isn't dropped)", async () => {
    const db = createScopeDeliverableDb(THREAD_SCOPE, [{ channelId: "thread_x" }], [{ seq: 4 }]);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "thread_x", 0);
    expect(result).toBe(true);
    expect(db.select).toHaveBeenCalledTimes(6);
  });

  it("applies server default_notification_level='mentions' to bots across pull, snapshot, latest, alignment, and batched resync lookup", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('bot_1', 'BotOne', 'bot1@bot.test', '0002', 1),
          ('human_1', 'Alice', 'alice@user.test', '0001', 0);
        INSERT INTO community_server (id, name, discriminator, owner_id, default_notification_level, created_at) VALUES
          ('srv_1', 'Studio', '0001', 'human_1', 'mentions', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_bot', 'srv_1', 'bot_1', 'member', '2026-09-01T00:00:00Z'),
          ('sm_human', 'srv_1', 'human_1', 'owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('ch_default', 'srv_1', 'general', 'text', '2026-09-01T00:00:00Z'),
          ('ch_override_all', 'srv_1', 'firehose', 'text', '2026-09-01T00:00:00Z');
        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('ns_all', 'bot_1', NULL, 'ch_override_all', 'all');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('m_plain', 'human_1', 'ch_default', 1, 'ambient chatter', '2026-09-02T00:01:00Z'),
          ('m_ping', 'human_1', 'ch_default', 2, '@BotOne#0002 please check', '2026-09-02T00:02:00Z'),
          ('m_after_ping', 'human_1', 'ch_default', 3, 'more ambient chatter', '2026-09-02T00:03:00Z'),
          ('m_firehose', 'human_1', 'ch_override_all', 1, 'always delivered', '2026-09-02T00:04:00Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('men_ping', 'm_ping', 'bot_1', 'mention', 0);
      `);
      syncSeededKernelState(sqlite);

      const unread = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 20 });
      expect(unread.map((m) => m.id)).toEqual(["m_ping", "m_firehose"]);

      const snapshot = await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
      expect(snapshot.map((s) => ({ channelId: s.channelId, pendingCount: s.pendingCount, hasMention: s.hasMention }))
        .sort((a, b) => a.channelId.localeCompare(b.channelId)))
        .toEqual([
          { channelId: "ch_default", pendingCount: 1, hasMention: true },
          { channelId: "ch_override_all", pendingCount: 1, hasMention: false },
        ]);

      // Alignment on ch_default: unseen mention at seq 2 blocks send (seen=0),
      // while plain chatter at seq 3 after seq 2 does NOT block send (seen=2).
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_default", 0)).resolves.toBe(true);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_default", 2)).resolves.toBe(false);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_override_all", 0)).resolves.toBe(true);

      // Batched lookup used by daemon resync-wakes respects server default for bots
      // and prioritizes unread @mentions (direct) over newer non-@ all-channel chatter.
      const batched = await loadNotificationSettingLookupsForUsers(db, ["bot_1"], {
        includeServerDefaults: true,
      });
      await expect(
        agentInbox.getLatestUnreadMessageForAgent(db, "bot_1", { settings: batched.get("bot_1") }),
      ).resolves.toEqual({ messageId: "m_ping" });
      sqlite.exec("INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES ('bot_1', 'ch_default', 0, 0, 2, 'm_ping', '2026-09-02T00:02:30Z', 0, 0)");
      syncSeededKernelState(sqlite);
      await expect(
        agentInbox.getLatestUnreadMessageForAgent(db, "bot_1", { settings: batched.get("bot_1") }),
      ).resolves.toEqual({ messageId: "m_firehose" });
      sqlite.exec("DELETE FROM community_message WHERE id = 'm_firehose'");
      syncSeededKernelState(sqlite);
      await expect(
        agentInbox.getLatestUnreadMessageForAgent(db, "bot_1", { settings: batched.get("bot_1") }),
      ).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("enforces preloaded notification settings across unread pull, snapshot, latest, and scope alignment on migrated SQLite", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('bot_1', 'BotOne', 'bot1@bot.test', '0002', 1),
          ('human_1', 'Alice', 'alice@user.test', '0001', 0);
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_1', 'Studio', '0001', 'human_1', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
          ('sm_bot', 'srv_1', 'bot_1', 'member', '2026-09-01T00:00:00Z'),
          ('sm_human', 'srv_1', 'human_1', 'owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('ch_all', 'srv_1', 'general', 'text', '2026-09-01T00:00:00Z'),
          ('ch_mentions', 'srv_1', 'alerts', 'text', '2026-09-01T00:00:00Z'),
          ('ch_muted', 'srv_1', 'muted', 'text', '2026-09-01T00:00:00Z'),
          ('ch_legacy_none', 'srv_1', 'legacy-muted', 'text', '2026-09-01T00:00:00Z');
        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('ns_m', 'bot_1', NULL, 'ch_mentions', 'mentions'),
          ('ns_n', 'bot_1', NULL, 'ch_muted', 'nothing'),
          ('ns_legacy', 'bot_1', NULL, 'ch_legacy_none', 'none');
        INSERT INTO community_message (id, author_id, channel_id, seq, content, created_at) VALUES
          ('m_all', 'human_1', 'ch_all', 1, 'hello', '2026-09-02T00:01:00Z'),
          ('m_men_plain', 'human_1', 'ch_mentions', 1, 'noise', '2026-09-02T00:02:00Z'),
          ('m_men_ping', 'human_1', 'ch_mentions', 2, '@BotOne#0002 check', '2026-09-02T00:03:00Z'),
          ('m_muted', 'human_1', 'ch_muted', 1, 'ignored', '2026-09-02T00:04:00Z'),
          ('m_legacy_none', 'human_1', 'ch_legacy_none', 1, 'legacy ignored', '2026-09-02T00:04:30Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read) VALUES
          ('men_ping', 'm_men_ping', 'bot_1', 'mention', 0),
          ('men_muted', 'm_muted', 'bot_1', 'mention', 0),
          ('men_legacy', 'm_legacy_none', 'bot_1', 'mention', 0);
      `);
      syncSeededKernelState(sqlite);

      const unread = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 20 });
      expect(unread.map((m) => m.id)).toEqual(["m_all", "m_men_ping"]);

      const snapshot = await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
      expect(snapshot.map((s) => ({ channelId: s.channelId, pendingCount: s.pendingCount, hasMention: s.hasMention }))
        .sort((a, b) => a.channelId.localeCompare(b.channelId)))
        .toEqual([
          { channelId: "ch_all", pendingCount: 1, hasMention: false },
          { channelId: "ch_mentions", pendingCount: 1, hasMention: true },
        ]);

      await expect(agentInbox.getLatestUnreadMessageForAgent(db, "bot_1"))
        .resolves.toEqual({ messageId: "m_men_ping" });

      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_all", 0)).resolves.toBe(true);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_mentions", 0)).resolves.toBe(true);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_muted", 0)).resolves.toBe(false);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "ch_legacy_none", 0)).resolves.toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("preserves unread owner DM messages while excluding self-authored bot_error cards written with skipAuthorWatermark", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId) VALUES
          ('human_1', 'Owner', 'owner@user.test', '0001', 0, NULL),
          ('bot_1', 'HelperBot', 'bot1@bot.test', '0002', 1, 'human_1');
        INSERT INTO community_channel (id, type, created_at) VALUES
          ('dm_1', 'dm', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_h', 'dm_1', 'human_1', 'access', '2026-09-01T00:00:00Z'),
          ('cm_b', 'dm_1', 'bot_1', 'access', '2026-09-01T00:00:00Z');
        UPDATE community_channel SET last_seq = 4, last_visible_seq = 4 WHERE id = 'dm_1';
        INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev) VALUES
          ('bot_1', 'dm_1', 1, 0, 4, 'm_dm_4', '2026-09-01T00:00:00Z', 0, 0);
      `);

      // Owner sends DM #5 while the bot is failing to start.
      const ownerMsg = await createMessage(db, {
        authorId: "human_1",
        authorKind: "human",
        channelId: "dm_1",
        content: "please inspect prod",
      });
      expect(ownerMsg.seq).toBe(5);

      // System emits bot_error card #6 authored as bot_1 without advancing bot_1's watermark.
      const embed = buildBotErrorEmbed({
        botId: "bot_1",
        eventId: "ev_err_1",
        scope: "spawn",
        code: "runtime_not_available",
        message: 'Runtime "codex" is not available on this machine.',
        model: null,
        occurredAt: "2026-09-02T00:01:00Z",
      });
      const errorCardMsg = await createMessage(db, {
        authorId: "bot_1",
        authorKind: "bot",
        channelId: "dm_1",
        content: formatBotErrorFallbackContent(embed),
        embeds: JSON.stringify([embed]),
        skipAuthorWatermark: true,
      });
      expect(errorCardMsg.seq).toBe(6);

      // Bot watermark remains at seq 4 so owner message #5 is NOT swallowed.
      const readState = sqlite
        .prepare("SELECT read_seq AS last_read_seq FROM account_channel_cursor WHERE account_id = ? AND channel_id = ?")
        .get("bot_1", "dm_1") as { last_read_seq: number } | undefined;
      expect(readState?.last_read_seq).toBe(4);

      // #5 stays unread and #6 is excluded across all bot unread/alignment queries.
      const unread = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 20 });
      expect(unread.map((m) => ({ id: m.id, seq: m.seq }))).toEqual([{ id: ownerMsg.id, seq: 5 }]);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "dm_1", 4)).resolves.toBe(true);
      await expect(agentInbox.getInboxSnapshotForAgent(db, "bot_1")).resolves.toEqual([
        expect.objectContaining({ channelId: "dm_1", pendingCount: 1 }),
      ]);

      // Once bot reads #5, self-authored #6 still produces zero unread/alignment drift.
      sqlite
        .prepare("UPDATE account_channel_cursor SET read_seq = 5, has_unread = 0 WHERE account_id = ? AND channel_id = ?")
        .run("bot_1", "dm_1");
      await expect(agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 20 })).resolves.toEqual([]);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "dm_1", 5)).resolves.toBe(false);
      await expect(agentInbox.getInboxSnapshotForAgent(db, "bot_1")).resolves.toEqual([]);
      await expect(agentInbox.getLatestUnreadMessageForAgent(db, "bot_1")).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("classifies 5-tier relation (owner/household_bot/owner_friend/bot_friend/stranger)", async () => {
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot, ownerUserId) VALUES
          ('u_owner', 'Gus', 'gus@user.test', '1813', 0, NULL),
          ('b_self', 'Maia', 'maia@bot.test', '6751', 1, 'u_owner'),
          ('b_sib', 'Cecilia', 'cecilia@bot.test', '7971', 1, 'u_owner'),
          ('u_friend_a', 'Alice', 'alice@user.test', '1001', 0, NULL),
          ('u_friend_b', 'Bob', 'bob@user.test', '1002', 0, NULL),
          ('u_bot_friend', 'Carol', 'carol@user.test', '1004', 0, NULL),
          ('u_pending', 'Pending', 'pend@user.test', '1003', 0, NULL),
          ('u_stranger', 'Eve', 'eve@user.test', '9999', 0, NULL);
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_rel', 'Studio', '0042', 'u_owner', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('ch_rel', 'srv_rel', 'general', 'text', '2026-09-01T00:00:00Z');
        INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at) VALUES
          ('fr_1', 'u_owner', 'u_friend_a', 'accepted', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          ('fr_2', 'u_friend_b', 'u_owner', 'accepted', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          ('fr_3', 'u_owner', 'u_pending', 'pending', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z'),
          ('fr_4', 'b_self', 'u_bot_friend', 'accepted', '2026-09-01T00:00:00Z', '2026-09-01T00:00:00Z');
      `);
      const rows = [
        rawMsg({ id: "m1", channelId: "ch_rel", authorId: "u_owner", seq: 1, content: "hi" }),
        rawMsg({ id: "m2", channelId: "ch_rel", authorId: "b_sib", seq: 2, content: "hi" }),
        rawMsg({ id: "m3", channelId: "ch_rel", authorId: "u_friend_a", seq: 3, content: "hi" }),
        rawMsg({ id: "m4", channelId: "ch_rel", authorId: "u_friend_b", seq: 4, content: "hi" }),
        rawMsg({ id: "m5", channelId: "ch_rel", authorId: "u_bot_friend", seq: 5, content: "hi" }),
        rawMsg({ id: "m6", channelId: "ch_rel", authorId: "u_pending", seq: 6, content: "hi" }),
        rawMsg({ id: "m7", channelId: "ch_rel", authorId: "u_stranger", seq: 7, content: "hi" }),
      ];
      const out = await agentInbox.toAgentMessages(db, rows, "b_self", undefined, { botOwnerId: "u_owner" });
      expect(out.map((m) => m.relation)).toEqual([
        "owner",
        "household_bot",
        "owner_friend",
        "owner_friend",
        "bot_friend",
        "stranger",
        "stranger",
      ]);
      // Owner-only batch skips friendship queries cleanly (still classifies "owner").
      const ownerOnly = await agentInbox.toAgentMessages(db, [rows[0]!], "b_self", undefined, {
        botOwnerId: "u_owner",
      });
      expect(ownerOnly[0]?.relation).toBe("owner");
    } finally {
      sqlite.close();
    }
  });

  it("Layer 5 P1: resync-wakes prioritizes 1:1 root DM and unread @mention (in all or mentions channel) over newer non-@ all-channel chatter", async () => {
    const batchResync = await import("../../src/db/queries/community/batch-resync");
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('owner_1', 'Gus', 'gus@test', '1813', 0),
          ('other_1', 'Alice', 'alice@test', '0003', 0),
          ('bot_r', 'Elwira', 'elwira@bot.test', '8700', 1);
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_r', 'Alook', '5620', 'owner_1', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (server_id, user_id, role, joined_at) VALUES
          ('srv_r', 'owner_1', 'owner', '2026-09-01T00:00:00Z'),
          ('srv_r', 'other_1', 'member', '2026-09-01T00:00:00Z'),
          ('srv_r', 'bot_r', 'member', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('ch_all', 'srv_r', 'gus-infra', 'text', '2026-09-01T00:00:00Z'),
          ('ch_noise', 'srv_r', 'random', 'text', '2026-09-01T00:00:00Z'),
          ('ch_dm', NULL, NULL, 'dm', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES
          ('cm_dm_1', 'ch_dm', 'owner_1', 'access', '2026-09-01T00:00:00Z'),
          ('cm_dm_2', 'ch_dm', 'bot_r', 'access', '2026-09-01T00:00:00Z');
        INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
          ('m_dm', 'ch_dm', 'owner_1', 'urgent root dm', 'text', 1, '2026-09-02T00:01:00Z'),
          ('m_mention_all', 'ch_all', 'owner_1', '@Elwira#8700 stop now', 'text', 1, '2026-09-02T00:02:00Z'),
          ('m_chatter', 'ch_noise', 'other_1', 'casual chatter', 'text', 1, '2026-09-02T00:03:00Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
          ('mn_1', 'm_mention_all', 'bot_r', 'mention', 0, '2026-09-02T00:02:00Z', 'ch_all', 1);
      `);
      syncSeededKernelState(sqlite);
      const settings = await loadNotificationSettingLookupsForUsers(db, ["bot_r"], {
        includeServerDefaults: true,
      });
      const scopes = await batchResync.listAccessVisibleAnchorScopesForUsers(db, ["bot_r"]);

      // 1. Both @mention in all-channel (t=02) and 1:1 root DM (t=01) beat newer non-@ chatter (t=03);
      //    among direct messages, newest direct (m_mention_all) wins.
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_r"], scopes, settings)).get("bot_r"))
        .toEqual({ messageId: "m_mention_all" });
      expect(await agentInbox.getLatestUnreadMessageForAgent(db, "bot_r", {
        anchorScope: scopes.get("bot_r"),
        settings: settings.get("bot_r"),
      })).toEqual({ messageId: "m_mention_all" });

      // 2. After reading m_mention_all, older 1:1 root DM (t=01) STILL beats newer non-@ chatter (t=03)!
      sqlite.exec(`
        INSERT OR REPLACE INTO account_channel_cursor
          (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
        VALUES ('bot_r', 'ch_all', 0, 0, 1, 'm_mention_all', '2026-09-02T00:02:30Z', 0, 0);
        UPDATE community_mention SET read = 1 WHERE id = 'mn_1';
      `);
      syncSeededKernelState(sqlite);
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_r"], scopes, settings)).get("bot_r"))
        .toEqual({ messageId: "m_dm" });
      expect(await agentInbox.getLatestUnreadMessageForAgent(db, "bot_r", {
        anchorScope: scopes.get("bot_r"),
        settings: settings.get("bot_r"),
      })).toEqual({ messageId: "m_dm" });

      // 3. After reading m_dm, falls back cleanly to non-@ chatter (m_chatter).
      sqlite.exec(`
        INSERT OR REPLACE INTO account_channel_cursor
          (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
        VALUES ('bot_r', 'ch_dm', 0, 0, 1, 'm_dm', '2026-09-02T00:02:40Z', 0, 0);
      `);
      syncSeededKernelState(sqlite);
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_r"], scopes, settings)).get("bot_r"))
        .toEqual({ messageId: "m_chatter" });

      // 4. R1 P2-3: kind='reply' in community_mention ALSO prioritizes over newer non-@ chatter,
      //    and EXPLAIN QUERY PLAN confirms SQLite uses COVERING INDEX idx_mention_user_channel_unread_seq!
      sqlite.exec(`
        INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
          ('m_reply_all', 'ch_all', 'owner_1', 'direct reply to bot', 'text', 2, '2026-09-02T00:04:00Z'),
          ('m_chatter_2', 'ch_noise', 'other_1', 'newer chatter', 'text', 2, '2026-09-02T00:05:00Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
          ('mn_reply', 'm_reply_all', 'bot_r', 'reply', 0, '2026-09-02T00:04:00Z', 'ch_all', 2);
      `);
      syncSeededKernelState(sqlite);
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_r"], scopes, settings)).get("bot_r"))
        .toEqual({ messageId: "m_reply_all" });
      expect(await agentInbox.getLatestUnreadMessageForAgent(db, "bot_r", {
        anchorScope: scopes.get("bot_r"),
        settings: settings.get("bot_r"),
      })).toEqual({ messageId: "m_reply_all" });

      const builtSql = agentInbox.buildAgentLatestUnreadPolicyQuery(db, "bot_r", ["ch_all", "ch_noise"], false).toSQL();
      const planRows = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${builtSql.sql}`)
        .all(...builtSql.params) as Array<{ detail: string }>;
      expect(planRows.some((r) => r.detail.includes("COVERING INDEX idx_mention_user_channel_unread_seq"))).toBe(true);

      // 5. R1 P2-3: BOTH allSlot (ch_all reply at t=04) and mentionsSlot (ch_m_only mention at t=06)
      //    return direct rows (isDirect=1) -> newer direct row in mentionsSlot wins!
      sqlite.exec(`
        INSERT INTO community_channel (id, server_id, name, type, created_at) VALUES
          ('ch_m_only', 'srv_r', 'mentions-only', 'text', '2026-09-01T00:00:00Z');
        INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES
          ('ns_m_only', 'bot_r', NULL, 'ch_m_only', 'mentions');
        INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
          ('m_mentions_newer', 'ch_m_only', 'owner_1', '@Elwira#8700 urgent', 'text', 1, '2026-09-02T00:06:00Z');
        INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
          ('mn_m_only', 'm_mentions_newer', 'bot_r', 'mention', 0, '2026-09-02T00:06:00Z', 'ch_m_only', 1);
      `);
      syncSeededKernelState(sqlite);
      const settings2 = await loadNotificationSettingLookupsForUsers(db, ["bot_r"], {
        includeServerDefaults: true,
      });
      const scopes2 = await batchResync.listAccessVisibleAnchorScopesForUsers(db, ["bot_r"]);
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_r"], scopes2, settings2)).get("bot_r"))
        .toEqual({ messageId: "m_mentions_newer" });
      expect(await agentInbox.getLatestUnreadMessageForAgent(db, "bot_r", {
        anchorScope: scopes2.get("bot_r"),
        settings: settings2.get("bot_r"),
      })).toEqual({ messageId: "m_mentions_newer" });
    } finally {
      sqlite.close();
    }
  });

  it("Round 1.5 A-P0-2: resync-wakes and notification-eligibility exclude archived channels and archived threads so active unreads survive", async () => {
    const batchResync = await import("../../src/db/queries/community/batch-resync");
    const notifElig = await import("../../src/db/queries/community/notification-eligibility");
    const { db, sqlite } = createMigratedDb();
    try {
      sqlite.exec(`
        INSERT INTO user (id, name, email, discriminator, isBot) VALUES
          ('owner_a', 'Gus', 'gusa@test', '1813', 0),
          ('bot_a', 'Elwira', 'elwiraa@bot.test', '8700', 1);
        INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES
          ('srv_a', 'Alook', '5620', 'owner_a', '2026-09-01T00:00:00Z');
        INSERT INTO community_server_member (server_id, user_id, role, joined_at) VALUES
          ('srv_a', 'owner_a', 'owner', '2026-09-01T00:00:00Z'),
          ('srv_a', 'bot_a', 'member', '2026-09-01T00:00:00Z');
        INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, archived, created_at) VALUES
          ('ch_active', 'srv_a', 'active', 'text', NULL, 0, '2026-09-01T00:00:00Z'),
          ('ch_arch', 'srv_a', 'old-channel', 'text', NULL, 1, '2026-09-01T00:00:00Z'),
          ('th_arch', 'srv_a', 'old-thread', 'thread', 'ch_active', 1, '2026-09-01T00:00:00Z'),
          ('th_under_arch', 'srv_a', 'child-of-archived', 'thread', 'ch_arch', 0, '2026-09-01T00:00:00Z');
        INSERT INTO account_channel_cursor
          (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev) VALUES
          ('bot_a', 'th_arch', 1, 0, 0, 1, 0),
          ('bot_a', 'th_under_arch', 1, 0, 0, 1, 0);
        INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at) VALUES
          ('m_active', 'ch_active', 'owner_a', 'active msg', 'text', 1, '2026-09-02T00:01:00Z'),
          ('m_arch_ch', 'ch_arch', 'owner_a', 'archived channel msg', 'text', 1, '2026-09-02T00:05:00Z'),
          ('m_arch_th', 'th_arch', 'owner_a', 'archived thread msg', 'text', 1, '2026-09-02T00:06:00Z'),
          ('m_child_under_arch', 'th_under_arch', 'owner_a', '@Elwira#8700 orphan', 'text', 1, '2026-09-02T00:07:00Z');
        INSERT INTO community_mention
          (id, message_id, user_id, kind, read, created_at, channel_id, message_seq) VALUES
          ('mn_child_arch', 'm_child_under_arch', 'bot_a', 'mention', 0, '2026-09-02T00:07:00Z', 'th_under_arch', 1);
      `);
      syncSeededKernelState(sqlite);
      const settings = await loadNotificationSettingLookupsForUsers(db, ["bot_a"], {
        includeServerDefaults: true,
      });
      const scopes = await batchResync.listAccessVisibleAnchorScopesForUsers(db, ["bot_a"]);

      // Both resync paths AND discoverAgentInboxPull / listUnreadMessagesForAgent (R2-P2-1)
      // must ignore archived channels, archived threads, and child threads under archived parents!
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_a"], scopes, settings)).get("bot_a"))
        .toEqual({ messageId: "m_active" });
      expect(await agentInbox.getLatestUnreadMessageForAgent(db, "bot_a", {
        anchorScope: scopes.get("bot_a"),
        settings: settings.get("bot_a"),
      })).toEqual({ messageId: "m_active" });
      const pullDiscovery = await agentInbox.discoverAgentInboxPull(db, "bot_a");
      expect([...pullDiscovery.allIds, ...pullDiscovery.mentionsIds]).toEqual(["ch_active"]);
      const pulled = await agentInbox.listUnreadMessagesForAgent(db, "bot_a", { max: 20 });
      expect(pulled.map((m) => m.id)).toEqual(["m_active"]);

      // Notification eligibility must report isUnread:false for archived channel, archived thread,
      // AND unarchived child thread under an archived parent channel (R1 P1-2)!
      const eligArchCh = await notifElig.resolveNotificationEligibilityForUsers(db, ["bot_a"], "m_arch_ch");
      expect(eligArchCh.get("bot_a")?.isUnread).toBe(false);
      const eligArchTh = await notifElig.resolveNotificationEligibilityForUsers(db, ["bot_a"], "m_arch_th");
      expect(eligArchTh.get("bot_a")?.isUnread).toBe(false);
      const eligChildArch = await notifElig.resolveNotificationEligibilityForUsers(db, ["bot_a"], "m_child_under_arch");
      expect(eligChildArch.get("bot_a")?.isUnread).toBe(false);
      const eligActive = await notifElig.resolveNotificationEligibilityForUsers(db, ["bot_a"], "m_active");
      expect(eligActive.get("bot_a")?.isUnread).toBe(true);

      // Once active unread is read, archived unreads must NOT produce zombie wakes (must return null)!
      sqlite.exec(`
        INSERT OR REPLACE INTO account_channel_cursor
          (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
        VALUES ('bot_a', 'ch_active', 0, 0, 1, 'm_active', '2026-09-02T00:02:00Z', 0, 0);
      `);
      syncSeededKernelState(sqlite);
      expect((await batchResync.getLatestUnreadMessagesForAgents(db, ["bot_a"], scopes, settings)).get("bot_a"))
        .toBeNull();
      expect(await agentInbox.getLatestUnreadMessageForAgent(db, "bot_a", {
        anchorScope: scopes.get("bot_a"),
        settings: settings.get("bot_a"),
      })).toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
