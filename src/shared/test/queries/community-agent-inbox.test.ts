import { describe, it, expect, vi } from "vitest";
import { createDb } from "../../src/db";
import { communityChannel, communityChannelMember, communityMessage, communityServer } from "../../src/db/community-schema";
import { user } from "../../src/db/schema";
import * as agentInbox from "../../src/db/queries/community/agent-inbox";
import * as marks from "../../src/db/queries/community/mark";
import { loadNotificationSettingLookupsForUsers } from "../../src/db/queries/community/notification-eligibility";
import { createMessage } from "../../src/db/queries/community/message";
import { buildBotErrorEmbed, formatBotErrorFallbackContent } from "../../src/community/bot-error-card";
import { formatRef, formatSeq, DM_SERVER } from "../../src/community/cli-contract";
import { buildDecisionCardEmbed, DecisionCardInputSchema } from "../../src/community/decision-card";
import { createMigratedDb } from "../helpers/migrated-db";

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
  it("returns the counter's nextSeq when a row exists", async () => {
    const db = createSequentialDb([[{ nextSeq: 42 }]]);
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

describe("toAgentMessages", () => {
  it("returns [] and never touches the db for an empty row list", async () => {
    const db = createSequentialDb([]);
    const result = await agentInbox.toAgentMessages(db, [], "viewer_1");
    expect(result).toEqual([]);
    expect(db.select).not.toHaveBeenCalled();
  });

  it("returns validated Page identifiers for agent reads and update commands", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
    const page = { kind: "alook_page", id: "page_1", type: "page", title: "Review" };
    const [message] = await agentInbox.toAgentMessages(db, [rawMsg({ embeds: JSON.stringify([page, { ...page, id: "forged/path" }]) })], "viewer_1");
    expect(message.content.pages).toEqual([page]);
  });

  it("surfaces deduplicated Alook Pages from forwarded card items in content.pages", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
      [{ id: "thread_1", name: "thread-x", serverId: "srv_1", parentChannelId: "ch_parent", parentMessageId: "m_root" }],
      [{ id: "u_1", name: "Alice" }],
      [{ id: "ch_parent", name: "general", type: "text" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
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
    const db = createSequentialDb([
      [{ id: "forum_1", name: "ideas", type: "forum", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
      [{ id: "post_1", name: "post-x", type: "thread", serverId: "srv_1", parentChannelId: "forum_1", parentMessageId: "m_root" }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "forum_1", name: "ideas", type: "forum" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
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
      [{ id: "dm_ch_1", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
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
    const db = createSequentialDb([
      [], // channels query returns nothing for a stale/deleted channelId
      [{ id: "u_1", name: "Alice" }],
      [], // serverIds ends up empty since no channel row was found
    ]);
    await expect(agentInbox.toAgentMessages(db, [rawMsg({ channelId: "ch_gone" })], "viewer_1"))
      .rejects.toThrow("Channel identity unavailable");
  });

  it("fails the whole batch when a DM peer identity cannot hydrate", async () => {
    const db = createSequentialDb([
      [{ id: "dm_ch_1", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [], // DM peer INNER JOIN user lookup misses
    ]);
    const delivery = agentInbox.toAgentMessages(db, [rawMsg({ channelId: "dm_ch_1" })], "viewer_1");
    await expect(delivery).rejects.toThrow("DM peer identity unavailable");
    await expect(delivery).rejects.not.toThrow(/peer_internal_1|dm_ch_1/);
  });

  it("fails a mixed valid+orphan DM batch atomically", async () => {
    const rows = [rawMsg({ id: "m_valid", channelId: "ch_valid" }), rawMsg({ id: "m_orphan", channelId: "dm_orphan", seq: 2 })];
    const db = createSequentialDb([
      [
        { id: "ch_valid", name: "general", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
        { id: "dm_orphan", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null },
      ],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [], // DM peer INNER JOIN user misses for dm_orphan
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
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
      [{ id: "thread_1", name: "thread-x", type: "thread", serverId: "srv_1", parentChannelId: "ch_gone_parent", parentMessageId: "m_gone_root" }],
      [{ id: "u_1", name: "Alice" }],
      [], // parentChannels: parent didn't hydrate
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
      [], // parentMessages: root seq didn't hydrate
    ]);
    await expect(agentInbox.toAgentMessages(db, [rawMsg({ channelId: "thread_1" })], "viewer_1"))
      .rejects.toThrow("Channel identity unavailable");
  });

  it("uses a non-routable sentinel when the author identity is missing", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [], // author lookup misses
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
      [{ id: "ch_1", name: "general", type: "text", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      users0to99,
      [], // second (>100) author chunk: u_100 is deleted
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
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
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "m_target", channelId: "ch_1", seq: 37, authorName: "Ana", discriminator: "0012" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
      [{ id: "dm_ch_1", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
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
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [], // target row deleted / not returned
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_gone" })],
      "viewer_1"
    );
    expect(msg!.content).not.toHaveProperty("replyTo");
  });

  it("read/out-of-scope target: scope-first query returns nothing → replyTo absent", async () => {
    // getMessagesByIdsInScope scopes on the ROW's own channel; a target that
    // lives in another channel simply doesn't come back in the batch.
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [], // target is in a different channel → not returned by the scoped query
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(
      db,
      [rawMsg({ replyToId: "m_elsewhere" })],
      "viewer_1"
    );
    expect(msg!.content).not.toHaveProperty("replyTo");
  });

  it("read/seq-0 target: replyToId → a legacy seq 0 row → replyTo absent", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "m_legacy", seq: 0, authorName: "Ana", discriminator: "0012" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
    const [msg] = await agentInbox.toAgentMessages(db, [rawMsg()], "viewer_1");
    expect(msg!.content).not.toHaveProperty("replyTo");
    expect(db.select).toHaveBeenCalledTimes(3);
  });

  it("read/cited-author-not-in-batch: sender comes from the scoped target row, not the batch", async () => {
    // The only row's author is u_1/Alice; the cited target's author is Ana,
    // who authored no row in this batch. replyTo.sender must still resolve to
    // Ana's handle — proving it's read off getMessagesByIdsInChannels, not the
    // `users` batch lookup.
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "m_target", channelId: "ch_1", seq: 4, authorName: "Ana", discriminator: "0012" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
    const db = createSequentialDb([
      [
        { id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
        { id: "ch_2", name: "random", serverId: "srv_1", parentChannelId: null, parentMessageId: null },
      ],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [
        { id: "t_1", channelId: "ch_1", seq: 11, authorName: "Ana", discriminator: "0012" },
        { id: "t_2", channelId: "ch_2", seq: 22, authorName: "Ben", discriminator: "3456" },
      ],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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

    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "m_prev", channelId: "ch_1", seq: 4, authorName: "Gus", discriminator: "1813" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);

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
});

describe("toAgentMessage", () => {
  it("returns the single hydrated message (convenience wrapper)", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", name: "general", serverId: "srv_1", parentChannelId: null, parentMessageId: null }],
      [{ id: "u_1", name: "Alice", discriminator: "1234" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
    ]);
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
  it("strips the internal lastReadSeq column before returning rows", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [{ ...rawMsg(), lastReadSeq: 0 }],
    ]);
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result).toEqual([rawMsg()]);
    expect(result[0]).not.toHaveProperty("lastReadSeq");
  });

  it("passes opts.max through to .limit()", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
    ]);
    await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 17 });
    const messageChain = db.select.mock.results
      .map((r: { value: any }) => r.value)
      .find((value: any) => value?.limit?.mock?.calls?.length > 0);
    expect(messageChain.limit).toHaveBeenCalledWith(17);
  });

  it("joins read-state + channel + channel-member + server-member on the messages SQL (visibility & participation are pre-narrowed)", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
    ]);
    await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });

    const chainResult = db.select.mock.results
      .map((r: { value: any }) => r.value)
      .find((value: any) => value?.limit?.mock?.calls?.length > 0);
    expect(chainResult.crossJoin).toHaveBeenCalledTimes(1);
    expect(chainResult.leftJoin).toHaveBeenCalledTimes(3);
    expect(chainResult.leftJoin.mock.invocationCallOrder[2]).toBeLessThan(
      chainResult.crossJoin.mock.invocationCallOrder[0]
    );
    expect(chainResult.crossJoin.mock.invocationCallOrder[0]).toBeLessThan(
      chainResult.where.mock.invocationCallOrder[0]
    );
  });

  it("excludes thread channels the bot isn't a participant of from the allowed set", async () => {
    const db = createSequentialDb([
      [{ id: "ch_a", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_a" }],
      [], // bot is not a participant of any thread
      [{ ...rawMsg({ id: "m_a", channelId: "ch_a" }), lastReadSeq: 0 }],
    ]);
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result.map((r) => r.id)).toEqual(["m_a"]);
  });

  it("counts an access-visible unnotified thread as marked while excluding it from unread delivery", async () => {
    const visibleChannelIds = ["thread_visible_unnotified"];
    const markDb = createSequentialDb([[{ count: 1 }]]);
    await expect(marks.countMarksForUser(markDb, "bot_1", { visibleChannelIds }))
      .resolves.toBe(1);

    const unreadDb = createSequentialDb([
      [{ id: "thread_visible_unnotified", type: "thread", serverId: "srv_1", parentChannelId: "ch_parent" }],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [], // listParticipatingThreadIds: not participating → returns early without querying messages
    ]);
    await expect(agentInbox.listUnreadMessagesForAgent(unreadDb, "bot_1", {
      max: 50,
      visibleChannelIds,
    })).resolves.toEqual([]);
    // 1 channel metadata + 1 jsonTextSet subquery + 3 settings/defaults + 1 participant check = 6 select calls, 0 message queries
    expect(unreadDb.select).toHaveBeenCalledTimes(6);
  });

  it("keeps thread channels when the bot IS a participant", async () => {
    const db = createSequentialDb([
      [{ id: "ch_a", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_a" }],
      [{ id: "ch_b_thread", type: "thread", serverId: "srv_1", parentChannelId: "ch_a", archived: 0 }],
      [{ ...rawMsg({ id: "m_b", channelId: "ch_b_thread" }), lastReadSeq: 0 }],
    ]);
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result.map((r) => r.id)).toEqual(["m_b"]);
  });

  it("returns [] without hitting the channel messages SQL when the bot has no server memberships or DM channels", async () => {
    const db = createSequentialDb([
      [],
      [],
      [],
      [],
      [],
      [],
      [],
    ]);
    const result = await agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 50 });
    expect(result).toEqual([]);
  });
});

describe("getLatestUnreadMessageForAgent", () => {
  it("returns null when there's no unread anywhere", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
    ]);
    const result = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    expect(result).toBeNull();
  });

  it("returns the single most-recent unread message id", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [{ id: "m_latest", createdAt: "2026-07-01T00:00:00.000Z" }],
    ]);
    const result = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    expect(result).toEqual({ messageId: "m_latest" });
  });

  it("excludes thread channels the bot isn't a participant of from the messages SQL entirely", async () => {
    const db = createSequentialDb([
      [{ id: "ch_text", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_text" }],
      [], // bot isn't a participant of ch_thread
      [{ id: "m_text", createdAt: "2026-07-01T00:00:00.000Z" }],
    ]);
    const result = await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    expect(result).toEqual({ messageId: "m_text" });
  });

  it("orders by createdAt desc and asks for a single row (allowed-set is pre-narrowed, no post-filter window needed)", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
    ]);
    await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    const chainResult = db.select.mock.results
      .map((r: { value: any }) => r.value)
      .find((value: any) => value?.limit?.mock?.calls?.length > 0);
    expect(chainResult.orderBy).toHaveBeenCalledTimes(1);
    expect(chainResult.limit).toHaveBeenCalledWith(1);
  });

  it("joins read-state + channel + channel-member + server-member on the messages SQL (visibility & participation are pre-narrowed)", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
    ]);
    await agentInbox.getLatestUnreadMessageForAgent(db, "bot_1");
    const chainResult = db.select.mock.results
      .map((r: { value: any }) => r.value)
      .find((value: any) => value?.limit?.mock?.calls?.length > 0);
    expect(chainResult.crossJoin).toHaveBeenCalledTimes(1);
    expect(chainResult.leftJoin).toHaveBeenCalledTimes(3);
    expect(chainResult.leftJoin.mock.invocationCallOrder[2]).toBeLessThan(
      chainResult.crossJoin.mock.invocationCallOrder[0]
    );
    expect(chainResult.crossJoin.mock.invocationCallOrder[0]).toBeLessThan(
      chainResult.where.mock.invocationCallOrder[0]
    );
  });
});

describe("resolveUnreadNoticeChannel", () => {
  it("DM scope: produces a handle-based ref (/.dm/name#0042), not a raw peerId", async () => {
    // A DM is a type=dm channel. Call order: 1. the channel row (type=dm),
    // 2. the OTHER relation='access' member joined to `user` for name+discriminator.
    const db = createSequentialDb([
      [{ id: "dm_ch_1", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null }],
      [{ name: "Bob", discriminator: "9999" }],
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
      [{ id: "dm_ch_1", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null }],
      [], // peer access-member row missing (e.g. hard-deleted)
    ]);
    const result = await agentInbox.resolveUnreadNoticeChannel(db, { channelId: "dm_ch_1" }, "bot_1");
    expect(result).toBeNull();
  });

  it("reuses preloaded channel metadata without re-reading community_channel across text, thread, and DM scopes", async () => {
    // Text channel with preloaded hint: only 1 query (community_server)
    const textDb = createSequentialDb([[{ name: "Studio", discriminator: "0042" }]]);
    await expect(agentInbox.resolveUnreadNoticeChannel(textDb, {
      channelId: "ch_1",
      channel: {
        id: "ch_1",
        name: "general",
        type: "text",
        serverId: "srv_1",
        parentChannelId: null,
        parentMessageId: null,
      },
    })).resolves.toBe("/Studio#0042/general");

    // Thread with preloaded hint: parent channel, parent message, and server handle resolved in parallel
    const threadDb = createSequentialDb([
      [{ name: "general", serverId: "srv_1" }],
      [{ seq: 7 }],
      [{ name: "Studio", discriminator: "0042" }],
    ]);
    await expect(agentInbox.resolveUnreadNoticeChannel(threadDb, {
      channelId: "th_1",
      channel: {
        id: "th_1",
        name: "post",
        type: "thread",
        serverId: "srv_1",
        parentChannelId: "ch_1",
        parentMessageId: "msg_root",
      },
    })).resolves.toBe("/Studio#0042/general/#7");

    // DM with preloaded hint: only 1 query (peer access member join user)
    const dmDb = createSequentialDb([[{ name: "Bob", discriminator: "9999" }]]);
    await expect(agentInbox.resolveUnreadNoticeChannel(dmDb, {
      channelId: "dm_ch_1",
      channel: {
        id: "dm_ch_1",
        name: null,
        type: "dm",
        serverId: null,
        parentChannelId: null,
        parentMessageId: null,
      },
    }, "bot_1")).resolves.toBe(formatRef({ server: DM_SERVER, channel: "Bob#9999" }));
  });
});

describe("getInboxSnapshotForAgent", () => {
  it("returns [] when the joined snapshot has no pending unread", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
    ]);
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
          mentionCount: 1, sender: { id: "u_1", name: "Alice", discriminator: "1234" } },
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
    const db = createSequentialDb([
      [{ id: "ch_thread", type: "thread", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [], // no non-thread candidates
      [], // no participating thread candidates
    ]);
    const result = await agentInbox.getInboxSnapshotForAgent(db, "bot_1");
    expect(result).toEqual([]);
  });

  it("joins read-state + channel + channel-member + server-member on the aggregation SQL (visibility & participation are pre-narrowed)", async () => {
    const db = createSequentialDb([
      [{ id: "ch_1", type: "text", serverId: "srv_1", categoryId: null, categoryPrivate: null, creatorId: "u_other", parentChannelId: null, archived: 0 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ channelId: "ch_1" }],
      [],
      [],
      [],
    ]);
    await agentInbox.getInboxSnapshotForAgent(db, "bot_1");

    const chainResult = db.select.mock.results
      .map((r: { value: any }) => r.value)
      .find((value: any) => value?.groupBy?.mock?.calls?.length > 0);
    expect(chainResult.crossJoin).toHaveBeenCalledTimes(1);
    expect(chainResult.leftJoin).toHaveBeenCalledTimes(3);
    expect(chainResult.leftJoin.mock.invocationCallOrder[2]).toBeLessThan(
      chainResult.crossJoin.mock.invocationCallOrder[0]
    );
    expect(chainResult.crossJoin.mock.invocationCallOrder[0]).toBeLessThan(
      chainResult.where.mock.invocationCallOrder[0]
    );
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
        { id: "dm_ch_1", name: null, type: "dm", serverId: null, parentChannelId: null, parentMessageId: null },
        { id: "thread_1", name: "thread-x", type: "thread", serverId: "srv_1", parentChannelId: "ch_parent", parentMessageId: "m_root" },
      ],
      [{ channelId: "dm_ch_1", id: "peer_1", name: "Bob", discriminator: "9999" }],
      [{ id: "ch_parent", name: "general" }],
      [{ id: "srv_1", name: "studio", discriminator: "0042" }],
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
  it("returns true when a deliverable message beyond `seen` exists", async () => {
    const db = createSequentialDb([
      [{ id: "c1", type: "text", serverId: "srv_1", parentChannelId: null }],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [{ seq: 7 }],
    ]);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "c1", 3);
    expect(result).toBe(true);
  });

  it("returns false when nothing is deliverable beyond `seen` (pre-join backlog / own / already read)", async () => {
    const db = createSequentialDb([
      [{ id: "c1", type: "text", serverId: "srv_1", parentChannelId: null }],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [],
    ]);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "c1", 0);
    expect(result).toBe(false);
  });

  it("probes with limit(1) — existence check, not a full scan", async () => {
    const db = createSequentialDb([
      [{ id: "c1", type: "text", serverId: "srv_1", parentChannelId: null }],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [],
    ]);
    await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "c1", 0);
    // The existence scan is the 5th select (metadata, settings, server defaults, channel defaults, scan).
    const chainResult = db.select.mock.results[4]!.value;
    expect(chainResult.limit).toHaveBeenCalledWith(1);
  });

  it("returns false for a non-participated thread even with unread beyond `seen` (never-drop deadlock fix)", async () => {
    const db = createSequentialDb([
      [{ id: "thread_x", type: "thread", serverId: "srv_1", parentChannelId: "c1" }],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [], // listParticipatingThreadIds returns [] (not a participant)
    ]);
    const result = await agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "thread_x", 0);
    expect(result).toBe(false);
    expect(db.select).toHaveBeenCalledTimes(5);
  });

  it("returns true for a participated thread with a deliverable message (mention isn't dropped)", async () => {
    const db = createSequentialDb([
      [{ id: "thread_x", type: "thread", serverId: "srv_1", parentChannelId: "c1" }],
      [], // preloaded notification settings
      [], // server default notification levels
      [], // channel default notification levels
      [{ channelId: "thread_x" }], // participation row exists
      [{ seq: 4 }],
    ]);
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

      // Batched lookup used by daemon resync-wakes respects server default for bots.
      const batched = await loadNotificationSettingLookupsForUsers(db, ["bot_1"], {
        includeServerDefaults: true,
      });
      await expect(
        agentInbox.getLatestUnreadMessageForAgent(db, "bot_1", { settings: batched.get("bot_1") }),
      ).resolves.toEqual({ messageId: "m_firehose" });
      sqlite.exec("DELETE FROM community_message WHERE id = 'm_firehose'");
      await expect(
        agentInbox.getLatestUnreadMessageForAgent(db, "bot_1", { settings: batched.get("bot_1") }),
      ).resolves.toEqual({ messageId: "m_ping" });
      sqlite.exec("INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_seq) VALUES ('rs_1', 'bot_1', 'ch_default', '2026-09-02T00:02:30Z', 2)");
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
        INSERT INTO community_message_seq (channel_id, next_seq) VALUES
          ('dm_1', 4);
        INSERT INTO community_read_state (id, user_id, channel_id, last_read_at, last_read_seq) VALUES
          ('rs_b', 'bot_1', 'dm_1', '2026-09-01T00:00:00Z', 4);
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
        .prepare("SELECT last_read_seq FROM community_read_state WHERE user_id = ? AND channel_id = ?")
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
        .prepare("UPDATE community_read_state SET last_read_seq = 5 WHERE user_id = ? AND channel_id = ?")
        .run("bot_1", "dm_1");
      await expect(agentInbox.listUnreadMessagesForAgent(db, "bot_1", { max: 20 })).resolves.toEqual([]);
      await expect(agentInbox.hasDeliverableUnreadForAgentScope(db, "bot_1", "dm_1", 5)).resolves.toBe(false);
      await expect(agentInbox.getInboxSnapshotForAgent(db, "bot_1")).resolves.toEqual([]);
      await expect(agentInbox.getLatestUnreadMessageForAgent(db, "bot_1")).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
