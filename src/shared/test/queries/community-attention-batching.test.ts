import type { BatchItem } from "drizzle-orm/batch"
import { describe, expect, it } from "vitest"
import type { Database } from "../../src/db"
import { createBatchPlan } from "../../src/db/batch"
import { buildDecisionCardEmbed, DECISION_CARD_MESSAGE_TYPE, DecisionCardInputSchema } from "../../src/community/decision-card"
import { getAccountAttentionProjectionWithChannels } from "../../src/db/queries/community/attention"
import { listGroupDmSummariesByChannelIds } from "../../src/db/queries/community/group-dm"
import { addUnreadForumOpenersSlots } from "../../src/db/queries/community/inbox"
import { buildChannelsByIdsQuery } from "../../src/db/queries/community/inbox-unread-helpers"
import { listReplierUserIdsByReplyTargets } from "../../src/db/queries/community/message"
import { createMigratedDb, syncSeededKernelState } from "../helpers/migrated-db"

function wrapNativeBatchCounter(
  db: Database,
  sqlite: ReturnType<typeof createMigratedDb>["sqlite"],
  batch: ReturnType<typeof createMigratedDb>["batch"],
) {
  let inBatch = false
  let batchCalls = 0
  let standaloneQueries = 0
  const batchSizes: number[] = []
  const capturedSql: string[] = []
  const trackedBatch = async (statements: BatchItem<"sqlite">[]) => {
    batchCalls += 1
    batchSizes.push(statements.length)
    inBatch = true
    try {
      return await batch(statements as never)
    } finally {
      inBatch = false
    }
  }
  const client = (db as unknown as { $client?: Record<string, unknown> }).$client
  if (client) {
    client.batch = trackedBatch
  }
  const trackedDb = Object.assign(Object.create(Object.getPrototypeOf(db)), db, {
    batch: trackedBatch,
  }) as Database
  return {
    trackedDb,
    onLogQuery(sql: string) {
      capturedSql.push(sql)
      if (!inBatch) standaloneQueries += 1
    },
    reset() {
      batchCalls = 0
      standaloneQueries = 0
      batchSizes.length = 0
      capturedSql.length = 0
    },
    stats() {
      return {
        batchCalls,
        standaloneQueries,
        totalRoundTrips: batchCalls + standaloneQueries,
        batchSizes: [...batchSizes],
        capturedSql: [...capturedSql],
      }
    },
    sqlite,
  }
}

function createTrackedMigratedDb() {
  let onQuery: ((sql: string) => void) | null = null
  const { sqlite, db, batch } = createMigratedDb({
    logQuery(sql) {
      onQuery?.(sql)
    },
  })
  const tracker = wrapNativeBatchCounter(db, sqlite, batch)
  onQuery = tracker.onLogQuery
  return { sqlite, db, ...tracker }
}

describe("Track 4 batching contracts (real migrated SQLite)", () => {
  it("batches multi-channel listReplierUserIdsByReplyTargets into 1 D1 round-trip with strict per-channel scoping and >89 chunking", async () => {
    const { sqlite, db, trackedDb, reset, stats } = createTrackedMigratedDb()
    try {
      const now = "2026-12-20T00:00:00.000Z"
      sqlite.transaction(() => {
        const insUser = sqlite.prepare(
          "INSERT INTO user (id, email, name, discriminator, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
        )
        for (const [id, name, disc] of [
          ["u_author", "Author", "0001"],
          ["u_r1", "Resp1", "0002"],
          ["u_r2", "Resp2", "0003"],
          ["u_r3", "Resp3", "0004"],
        ]) {
          insUser.run(id, `${id}@test.local`, name, disc, now, now)
        }
        sqlite
          .prepare("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('s1', 'Srv', '0001', 'u_author', ?)")
          .run(now)
        const insCh = sqlite.prepare(
          "INSERT INTO community_channel (id, server_id, name, type, position, archived, created_at) VALUES (?, 's1', ?, 'text', ?, 0, ?)",
        )
        const insMsg = sqlite.prepare(
          "INSERT INTO community_message (id, author_id, content, type, channel_id, seq, reply_to_id, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        for (let c = 0; c < 4; c++) {
          const chId = `ch_${c}`
          insCh.run(chId, chId, c, now)
          insMsg.run(`q_${c}`, "u_author", `Question ${c}`, DECISION_CARD_MESSAGE_TYPE, chId, 1, null, null, now)
          insMsg.run(`rep_${c}_live`, c % 2 === 0 ? "u_r1" : "u_r2", "answer", "default", chId, 2, `q_${c}`, null, now)
          insMsg.run(`rep_${c}_del`, "u_r3", "deleted answer", "default", chId, 3, `q_${c}`, now, now)
        }
        // Cross-channel spoof: a reply in ch_1 referencing q_0 must never leak into ch_0's responders.
        insMsg.run("rep_cross_leak", "u_r3", "cross channel", "default", "ch_1", 4, "q_0", null, now)
        // Extra unanswered question in ch_0 + >90 ids to verify D1 100-bind chunking inside 1 batch.
        insMsg.run("q_unanswered", "u_author", "No reply", DECISION_CARD_MESSAGE_TYPE, "ch_0", 5, null, null, now)
      })()

      const targets = new Map<string, string[]>([
        ["ch_0", ["q_0", "q_unanswered", ...Array.from({ length: 95 }, (_, i) => `q_pad_${i}`)]],
        ["ch_1", ["q_1"]],
        ["ch_2", ["q_2"]],
        ["ch_3", ["q_3"]],
      ])

      reset()
      const batched = await listReplierUserIdsByReplyTargets(trackedDb, targets)
      const measured = stats()

      expect(measured.totalRoundTrips).toBe(1)
      expect(measured.batchCalls).toBe(1)
      expect(measured.standaloneQueries).toBe(0)
      expect(measured.batchSizes).toEqual([5])
      expect(batched.get("q_0")).toEqual(["u_r1"])
      expect(batched.get("q_1")).toEqual(["u_r2"])
      expect(batched.get("q_2")).toEqual(["u_r1"])
      expect(batched.get("q_3")).toEqual(["u_r2"])
      expect(batched.has("q_unanswered")).toBe(false)

      // Also verify fallback driver executes assertUniqueBatchSelectColumns cleanly without error.
      const fallback = await listReplierUserIdsByReplyTargets(db, targets)
      expect(fallback).toEqual(batched)
    } finally {
      sqlite.close()
    }
  })

  it("folds Wave 3 truncated-mention rescoping into w3 and collapses Wave 4 into 1 single batch wave", async () => {
    const { sqlite, db, trackedDb, reset, stats } = createTrackedMigratedDb()
    try {
      const t0 = "2026-12-20T00:00:00.000Z"
      const cardEmbeds = JSON.stringify([
        buildDecisionCardEmbed(
          DecisionCardInputSchema.parse({
            summary: "Ship Track 4?",
            questions: [
              {
                id: "q1",
                question: "Approve?",
                multiSelect: false,
                allowOther: false,
                options: [
                  { id: "o1", label: "Yes" },
                  { id: "o2", label: "No" },
                ],
              },
            ],
          }),
          [{ userId: "u_viewer", handle: "Viewer#0001" }],
        ),
      ])

      sqlite.transaction(() => {
        const insUser = sqlite.prepare(
          "INSERT INTO user (id, email, name, discriminator, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
        )
        insUser.run("u_viewer", "viewer@test.local", "Viewer", "0001", t0, t0)
        insUser.run("u_peer", "peer@test.local", "Peer", "0002", t0, t0)
        insUser.run("u_other", "other@test.local", "Other", "0003", t0, t0)

        sqlite
          .prepare("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('s1', 'Srv', '0001', 'u_viewer', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_v', 's1', 'u_viewer', 'owner', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_p', 's1', 'u_peer', 'member', ?)")
          .run(t0)

        const insCh = sqlite.prepare(
          "INSERT INTO community_channel (id, server_id, name, type, position, parent_channel_id, parent_message_id, creator_id, archived, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
        )
        const insMem = sqlite.prepare(
          "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, ?, 'added', ?)",
        )
        const insMsg = sqlite.prepare(
          "INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        const insMention = sqlite.prepare(
          "INSERT INTO community_mention (id, message_id, user_id, kind, read, channel_id, message_seq, created_at) VALUES (?, ?, 'u_viewer', 'mention', 0, ?, ?, ?)",
        )

        // 1. Muted channel with newer mentions so Wave 2 unscoped mentions (limit+1 = 3) are truncated & filtered out,
        // forcing Wave 3 rescopedMentions to run!
        insCh.run("ch_muted", "s1", "muted", "text", 0, null, null, "u_viewer", t0, "2026-12-20T02:00:00.000Z")
        sqlite
          .prepare("INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES ('ns_muted', 'u_viewer', NULL, 'ch_muted', 'nothing')")
          .run()
        for (let i = 1; i <= 3; i++) {
          const ts = `2026-12-20T02:00:0${i}.000Z`
          insMsg.run(`m_muted_${i}`, "u_peer", `muted ping ${i}`, "default", null, "ch_muted", i, ts)
          insMention.run(`mnt_muted_${i}`, `m_muted_${i}`, "ch_muted", i, ts)
        }

        // 2. Normal text channel + non-participating child thread with unread mention -> exercises BOTH
        // Wave 3 rescopedMentions AND Wave 4 missingOpenerChildIds + uncachedChannelIds!
        insCh.run("ch_text", "s1", "general", "text", 1, null, null, "u_viewer", t0, "2026-12-20T01:00:00.000Z")
        insMsg.run("m_text_opener", "u_peer", "Thread opener", "default", null, "ch_text", 1, "2026-12-20T00:10:00.000Z")
        insCh.run("th_unpart", "s1", "Side thread", "thread", 0, "ch_text", "m_text_opener", "u_peer", t0, "2026-12-20T01:00:00.000Z")
        insMsg.run("m_th_ping", "u_peer", "ping in unparticipated thread", "default", null, "th_unpart", 1, "2026-12-20T01:00:00.000Z")
        insMention.run("mnt_th_ping", "m_th_ping", "th_unpart", 1, "2026-12-20T01:00:00.000Z")

        // 3. Forum channel with an unread forum opener -> exercises Wave 4 addUnreadForumOpenersSlots!
        insCh.run("ch_forum", "s1", "ideas", "forum", 2, null, null, "u_viewer", t0, "2026-12-20T01:05:00.000Z")
        insMsg.run("m_forum_opener", "u_peer", "Forum Post Title", "default", null, "ch_forum", 1, "2026-12-20T01:05:00.000Z")
        insCh.run("th_forum_post", "s1", "Forum Post Title", "thread", 0, "ch_forum", "m_forum_opener", "u_peer", t0, "2026-12-20T01:05:00.000Z")

        // 4. Group DM with unread message + assigned question -> exercises Wave 4 group DM summaries (0 channel re-read)!
        insCh.run("gdm_1", null, "Launch Crew", "group_dm", 0, null, null, "u_viewer", t0, "2026-12-20T01:10:00.000Z")
        insMem.run("cm_gdm_v", "gdm_1", "u_viewer", "access", t0)
        insMem.run("cm_gdm_p", "gdm_1", "u_peer", "access", t0)
        insMem.run("cm_gdm_o", "gdm_1", "u_other", "access", t0)
        insMsg.run("m_gdm_q", "u_peer", "Ship Track 4?", DECISION_CARD_MESSAGE_TYPE, cardEmbeds, "gdm_1", 1, "2026-12-20T01:10:00.000Z")
        sqlite
          .prepare("INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES ('u_viewer', 'm_gdm_q', 'gdm_1', '2026-12-20T01:10:00.000Z')")
          .run()
      })()
      syncSeededKernelState(sqlite)

      reset()
      const res = await getAccountAttentionProjectionWithChannels(trackedDb, "u_viewer", 2)
      const measured = stats()

      // Wave 2 (discovery+wt+mentions+questions), Wave 3 (unread+mentionScopes+rescopedMentions), Wave 4 (forum+threadOpeners+gdm+uncachedCh)
      // Total MUST be exactly 3 D1 round-trips (3 batch calls, 0 standalone queries)!
      expect(measured.totalRoundTrips).toBe(3)
      expect(measured.batchCalls).toBe(3)
      expect(measured.standaloneQueries).toBe(0)

      // Zero redundant `SELECT ... FROM community_channel WHERE id IN (...) AND type = 'group_dm'` re-read in Wave 4:
      const redundantGdmChannelReads = measured.capturedSql.filter(
        (sql) => /from "community_channel" where/i.test(sql) && /group_dm/i.test(sql),
      )
      expect(redundantGdmChannelReads).toHaveLength(0)

      // Exact semantic assertions:
      expect(res.projection.items.map((i) => i.id)).toContain("mention:mnt_th_ping")
      expect(res.projection.items.map((i) => i.id)).not.toContain("mention:mnt_muted_1")
      expect(res.projection.items.map((i) => i.id)).toContain("forum_post:th_forum_post")
      expect(res.projection.items.map((i) => i.id)).toContain("question:m_gdm_q")
      expect(res.projection.included.groupDms).toEqual([
        expect.objectContaining({
          id: "gdm_1",
          name: "Launch Crew",
          memberCount: 3,
        }),
      ])
      expect(res.projection.included.channels.map((c) => c.id)).toEqual(
        expect.arrayContaining(["ch_text", "th_unpart", "ch_forum", "th_forum_post"]),
      )

      // Also verify fallback driver (runs assertUniqueBatchSelectColumns on every batched SELECT) returns 100% identical projection!
      const fallbackRes = await getAccountAttentionProjectionWithChannels(db, "u_viewer", 2)
      expect(fallbackRes.projection).toEqual(res.projection)
    } finally {
      sqlite.close()
    }
  })

  it("handles empty inputs, partial group_dm prefetchedChannels fallback, unmuted Wave-3 rescope, and mentions/nothing forum levels", async () => {
    const { sqlite, db, trackedDb, reset, stats } = createTrackedMigratedDb()
    try {
      const t0 = "2026-12-20T00:00:00.000Z"
      sqlite.transaction(() => {
        const insUser = sqlite.prepare(
          "INSERT INTO user (id, email, name, discriminator, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
        )
        insUser.run("u_viewer", "viewer@test.local", "Viewer", "0001", t0, t0)
        insUser.run("u_peer", "peer@test.local", "Peer", "0002", t0, t0)
        sqlite
          .prepare("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('s1', 'Srv', '0001', 'u_viewer', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('s_other', 'OtherSrv', '0002', 'u_peer', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_v', 's1', 'u_viewer', 'owner', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_p', 's1', 'u_peer', 'member', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_po', 's_other', 'u_peer', 'owner', ?)")
          .run(t0)

        const insCh = sqlite.prepare(
          "INSERT INTO community_channel (id, server_id, name, type, position, parent_channel_id, parent_message_id, creator_id, archived, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
        )
        const insMem = sqlite.prepare(
          "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, 'access', 'added', ?)",
        )
        const insMsg = sqlite.prepare(
          "INSERT INTO community_message (id, author_id, content, type, channel_id, seq, created_at) VALUES (?, ?, ?, 'default', ?, ?, ?)",
        )
        const insMention = sqlite.prepare(
          "INSERT INTO community_mention (id, message_id, user_id, kind, read, channel_id, message_seq, created_at) VALUES (?, ?, 'u_viewer', 'mention', 0, ?, ?, ?)",
        )

        // Unvisible server channel (viewer is not a member of s_other) with 2 newer mentions -> triggers Wave 3 rescope WITHOUT muted settings.
        insCh.run("ch_hidden", "s_other", "hidden", "text", 0, null, null, "u_peer", t0, "2026-12-20T03:00:00.000Z")
        insMsg.run("m_h1", "u_peer", "hidden 1", "ch_hidden", 1, "2026-12-20T03:00:01.000Z")
        insMsg.run("m_h2", "u_peer", "hidden 2", "ch_hidden", 2, "2026-12-20T03:00:02.000Z")
        insMention.run("mnt_h1", "m_h1", "ch_hidden", 1, "2026-12-20T03:00:01.000Z")
        insMention.run("mnt_h2", "m_h2", "ch_hidden", 2, "2026-12-20T03:00:02.000Z")

        // Visible text channel with older mention
        insCh.run("ch_vis", "s1", "vis", "text", 0, null, null, "u_viewer", t0, "2026-12-20T01:00:00.000Z")
        insMsg.run("m_v1", "u_peer", "visible ping", "ch_vis", 1, "2026-12-20T01:00:00.000Z")
        insMention.run("mnt_v1", "m_v1", "ch_vis", 1, "2026-12-20T01:00:00.000Z")

        // Mentions-only forum channel + unread opener with mention
        insCh.run("ch_f_mentions", "s1", "f-mentions", "forum", 1, null, null, "u_viewer", t0, "2026-12-20T01:05:00.000Z")
        sqlite
          .prepare("INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES ('ns_fm', 'u_viewer', NULL, 'ch_f_mentions', 'mentions')")
          .run()
        insMsg.run("m_fm_op", "u_peer", "Mentioned Post", "ch_f_mentions", 1, "2026-12-20T01:05:00.000Z")
        insCh.run("th_fm_post", "s1", "Mentioned Post", "thread", 0, "ch_f_mentions", "m_fm_op", "u_peer", t0, "2026-12-20T01:05:00.000Z")
        insMention.run("mnt_fm", "m_fm_op", "ch_f_mentions", 1, "2026-12-20T01:05:00.000Z")

        // Two group DMs for partial prefetchedChannels fallback coverage
        insCh.run("gdm_a", null, "Group A", "group_dm", 0, null, null, "u_viewer", t0, "2026-12-20T01:00:00.000Z")
        insCh.run("gdm_b", null, "Group B", "group_dm", 0, null, null, "u_viewer", t0, "2026-12-20T02:00:00.000Z")
        insMem.run("cm_ga_v", "gdm_a", "u_viewer", t0)
        insMem.run("cm_ga_p", "gdm_a", "u_peer", t0)
        insMem.run("cm_gb_v", "gdm_b", "u_viewer", t0)
        insMem.run("cm_gb_p", "gdm_b", "u_peer", t0)
      })()
      syncSeededKernelState(sqlite)

      // 1. Empty inputs for listReplierUserIdsByReplyTargets & listGroupDmSummariesByChannelIds(plan)
      expect((await listReplierUserIdsByReplyTargets(trackedDb, new Map())).size).toBe(0)
      expect((await listReplierUserIdsByReplyTargets(trackedDb, "ch_vis", [])).size).toBe(0)
      const emptyPlan = createBatchPlan()
      const readEmptyGdm = listGroupDmSummariesByChannelIds(trackedDb, [], { plan: emptyPlan })
      expect(emptyPlan.size).toBe(0)
      expect(readEmptyGdm(await emptyPlan.execute(trackedDb))).toEqual([])

      // 2. Partial prefetchedChannels in plan mode falls back cleanly to fetching channelsQuery inside plan
      const partialPlan = createBatchPlan()
      const readPartial = listGroupDmSummariesByChannelIds(trackedDb, ["gdm_a", "gdm_b"], {
        plan: partialPlan,
        prefetchedChannels: new Map(),
      })
      expect(partialPlan.size).toBe(2)
      const partialRes = readPartial(await partialPlan.execute(trackedDb))
      expect(partialRes.map((s) => s.id)).toEqual(["gdm_b", "gdm_a"])

      // 3. Attention projection with unmuted Wave-3 rescope (limit=1, hidden mentions force rescope) + mentions-level forum
      reset()
      const res = await getAccountAttentionProjectionWithChannels(trackedDb, "u_viewer", 1)
      const measured = stats()
      expect(measured.totalRoundTrips).toBe(3)
      expect(res.projection.items.map((i) => i.id)).toContain("forum_post:th_fm_post")
      expect(res.projection.items.map((i) => i.id)).not.toContain("mention:mnt_h1")
      expect(res.projection.items.map((i) => i.id)).not.toContain("mention:mnt_h2")
      expect(res.projection.items.some((i) => i.kind === "mention")).toBe(true)

      // 4. Duplicate-safe exported CROSS JOIN builders (buildChannelsByIdsQuery & addUnreadForumOpenersSlots)
      const dedupChRows = await buildChannelsByIdsQuery(trackedDb, ["ch_vis", "ch_vis", "ch_f_mentions"])
      expect(dedupChRows.map((c) => c.id).sort()).toEqual(["ch_f_mentions", "ch_vis"])
      const dedupForumPlan = createBatchPlan()
      const forumEntry = {
        id: "ch_f_mentions",
        serverId: "s1",
        parentChannelId: null,
        type: "forum",
        archived: 0,
      }
      const readDedupForum = addUnreadForumOpenersSlots(
        dedupForumPlan,
        trackedDb,
        "u_viewer",
        [forumEntry, forumEntry],
        { byChannelId: new Map([["ch_f_mentions", "mentions"]]), byServerId: new Map() },
      )
      const dedupOpeners = readDedupForum(await dedupForumPlan.execute(trackedDb))
      expect(dedupOpeners.map((o) => o.childChannelId)).toEqual(["th_fm_post"])

      // 5. Verify listReplierUserIdsByReplyTargets SQL uses partial index idx_community_message_channel_reply_author
      reset()
      await listReplierUserIdsByReplyTargets(trackedDb, "ch_vis", ["m_v1"])
      const replierSql = stats().capturedSql[0]
      expect(replierSql).toBeTruthy()
      const plan = sqlite
        .prepare(`EXPLAIN QUERY PLAN ${replierSql}`)
        .all("ch_vis", "m_v1") as Array<{ detail: string }>
      expect(plan.some((p) => p.detail.includes("idx_community_message_channel_reply_author"))).toBe(true)
    } finally {
      sqlite.close()
    }
  })

  it("preserves exact Wave 2-4 batch round-trips across text, forum, dm, and group_dm with decision cards and truncated mentions", async () => {
    const { sqlite, db, trackedDb, reset, stats } = createTrackedMigratedDb()
    try {
      const t0 = "2026-12-20T00:00:00.000Z"
      const cardEmbeds = JSON.stringify([
        buildDecisionCardEmbed(
          DecisionCardInputSchema.parse({
            summary: "Approve release checklist?",
            questions: [
              {
                id: "q_rel",
                question: "Proceed?",
                multiSelect: false,
                allowOther: false,
                options: [
                  { id: "o_yes", label: "Yes" },
                  { id: "o_no", label: "No" },
                ],
              },
            ],
          }),
          [{ userId: "u_viewer", handle: "Viewer#0001" }],
        ),
      ])

      sqlite.transaction(() => {
        const insUser = sqlite.prepare(
          "INSERT INTO user (id, email, name, discriminator, isBot, createdAt, updatedAt) VALUES (?, ?, ?, ?, 0, ?, ?)",
        )
        insUser.run("u_viewer", "viewer@test.local", "Viewer", "0001", t0, t0)
        insUser.run("u_peer", "peer@test.local", "Peer", "0002", t0, t0)
        insUser.run("u_third", "third@test.local", "Third", "0003", t0, t0)

        sqlite
          .prepare("INSERT INTO community_server (id, name, discriminator, owner_id, created_at) VALUES ('s_std', 'StdSrv', '0001', 'u_viewer', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_std_v', 's_std', 'u_viewer', 'owner', ?)")
          .run(t0)
        sqlite
          .prepare("INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES ('sm_std_p', 's_std', 'u_peer', 'member', ?)")
          .run(t0)

        const insCh = sqlite.prepare(
          "INSERT INTO community_channel (id, server_id, name, type, position, parent_channel_id, parent_message_id, creator_id, archived, created_at, last_message_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
        )
        const insMem = sqlite.prepare(
          "INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, 'access', 'added', ?)",
        )
        const insMsg = sqlite.prepare(
          "INSERT INTO community_message (id, author_id, content, type, embeds, channel_id, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        const insMention = sqlite.prepare(
          "INSERT INTO community_mention (id, message_id, user_id, kind, read, channel_id, message_seq, created_at) VALUES (?, ?, 'u_viewer', 'mention', 0, ?, ?, ?)",
        )

        // Muted text channel with newer mentions forces Wave 3 mention rescoping.
        insCh.run("ch_std_muted", "s_std", "noisy", "text", 0, null, null, "u_viewer", t0, "2026-12-20T03:00:00.000Z")
        sqlite
          .prepare("INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level) VALUES ('ns_std_muted', 'u_viewer', NULL, 'ch_std_muted', 'nothing')")
          .run()
        for (let i = 1; i <= 3; i++) {
          const ts = `2026-12-20T03:00:0${i}.000Z`
          insMsg.run(`m_std_muted_${i}`, "u_peer", `muted ${i}`, "default", null, "ch_std_muted", i, ts)
          insMention.run(`mnt_std_muted_${i}`, `m_std_muted_${i}`, "ch_std_muted", i, ts)
        }

        // Standard text channel with mention.
        insCh.run("ch_std_text", "s_std", "general", "text", 1, null, null, "u_viewer", t0, "2026-12-20T01:00:00.000Z")
        insMsg.run("m_std_text", "u_peer", "Check text", "default", null, "ch_std_text", 1, "2026-12-20T01:00:00.000Z")
        insMention.run("mnt_std_text", "m_std_text", "ch_std_text", 1, "2026-12-20T01:00:00.000Z")

        // Forum channel with unread opener thread.
        insCh.run("ch_std_forum", "s_std", "rfcs", "forum", 2, null, null, "u_viewer", t0, "2026-12-20T01:05:00.000Z")
        insMsg.run("m_std_forum", "u_peer", "Proposal", "default", null, "ch_std_forum", 1, "2026-12-20T01:05:00.000Z")
        insCh.run("th_std_forum", "s_std", "Proposal", "thread", 0, "ch_std_forum", "m_std_forum", "u_peer", t0, "2026-12-20T01:05:00.000Z")

        // Direct message channel with unread message.
        insCh.run("dm_std_1", null, null, "dm", 0, null, null, "u_viewer", t0, "2026-12-20T01:10:00.000Z")
        insMem.run("cm_dm_v", "dm_std_1", "u_viewer", t0)
        insMem.run("cm_dm_p", "dm_std_1", "u_peer", t0)
        insMsg.run("m_std_dm", "u_peer", "Direct hello", "default", null, "dm_std_1", 1, "2026-12-20T01:10:00.000Z")

        // Group DM channel with assigned decision card question.
        insCh.run("gdm_std_1", null, "Core Group", "group_dm", 0, null, null, "u_viewer", t0, "2026-12-20T01:15:00.000Z")
        insMem.run("cm_gdm_std_v", "gdm_std_1", "u_viewer", t0)
        insMem.run("cm_gdm_std_p", "gdm_std_1", "u_peer", t0)
        insMem.run("cm_gdm_std_t", "gdm_std_1", "u_third", t0)
        insMsg.run("m_std_gdm_q", "u_peer", "Approve release checklist?", DECISION_CARD_MESSAGE_TYPE, cardEmbeds, "gdm_std_1", 1, "2026-12-20T01:15:00.000Z")
        sqlite
          .prepare("INSERT INTO community_question_todo (user_id, message_id, channel_id, created_at) VALUES ('u_viewer', 'm_std_gdm_q', 'gdm_std_1', '2026-12-20T01:15:00.000Z')")
          .run()
      })()
      syncSeededKernelState(sqlite)

      reset()
      const res = await getAccountAttentionProjectionWithChannels(trackedDb, "u_viewer", 2)
      const measured = stats()

      expect(measured.totalRoundTrips).toBe(3)
      expect(measured.batchCalls).toBe(3)
      expect(measured.standaloneQueries).toBe(0)
      const itemIds = res.projection.items.map((item) => item.id)
      expect(itemIds).toContain("mention:mnt_std_text")
      expect(itemIds).toContain("forum_post:th_std_forum")
      expect(itemIds).toContain("question:m_std_gdm_q")
      expect(itemIds.some((id) => id.startsWith("mention:mnt_std_muted_"))).toBe(false)
      expect(res.projection.included.dms.map((d) => d.id)).toContain("dm_std_1")
      expect(res.projection.included.groupDms).toEqual([
        expect.objectContaining({ id: "gdm_std_1", name: "Core Group", memberCount: 3 }),
      ])

      const fallbackRes = await getAccountAttentionProjectionWithChannels(db, "u_viewer", 2)
      expect(fallbackRes.projection).toEqual(res.projection)
    } finally {
      sqlite.close()
    }
  })
})
