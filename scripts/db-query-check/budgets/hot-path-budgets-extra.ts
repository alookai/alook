import type Sqlite from "better-sqlite3"
import type { Database } from "../../../src/shared/src/db"
import { batchEnrichChannelMessages } from "../../../src/shared/src/db/queries/community/batch-reads"
import {
  AUDIT_LOG_PRUNE_BATCH_SIZE,
  pruneBotActivityEvents,
} from "../../../src/shared/src/db/queries/community/bot-audit-log"
import {
  enqueuePrivateInboxEvent,
  MAX_PENDING_ROWS_PER_BOT,
  prunePrivateInboxPendingForBot,
  prunePrivateInboxSourceBucket,
} from "../../../src/shared/src/db/queries/community/bot-private-inbox"
import { listOwnerBotTaskData } from "../../../src/shared/src/db/queries/community/bot-task"
import { createMessage, listMessages } from "../../../src/shared/src/db/queries/community/message"
import { advanceCursor } from "../../../src/shared/src/community/kernel"
import { prepareActivityProfileUpsert } from "../../../src/ws-do/src/ws-durable/provider-telemetry-persistence"
import type { HotPathPreset } from "./fixture"
import {
  assertConstantQueryScaling,
  benchLoop,
  captureSql,
  d1Adapter,
  explainDetails,
  recordMetric,
  runD1Statement,
  type CapturedSql,
  type HotPathBudgetMetric,
} from "./runner"

export async function runExtraHotPathBudgets(ctx: {
  sqlite: Sqlite.Database
  db: Database
  preset: HotPathPreset
  captured: CapturedSql[]
  setCapturing: (on: boolean) => void
  budgets: HotPathBudgetMetric[]
}): Promise<void> {
  const { sqlite, db, preset, captured, setCapturing, budgets } = ctx
  const capture = <T>(fn: () => Promise<T>) => captureSql(captured, setCapturing, fn)

  // 18. bot_task.done_participants
  {
    const failures: string[] = []
    sqlite.exec("BEGIN")
    sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, blocked, created_at, updated_at)
       VALUES ('bt_mk_1', 'bot_1', 'ch_0_0', 'msg_parent_0', 'working', 0, '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z')`,
    ).run()
    const insEvt = sqlite.prepare(
      `INSERT INTO community_bot_task_event (id, owner_user_id, bot_id, channel_id, message_id, kind, note, created_at)
       VALUES (?, 'owner_1', ?, 'ch_0_0', 'msg_parent_0', ?, ?, ?)`,
    )
    for (let i = 0; i < 40; i++) {
      insEvt.run(`bt_ev_p_${i}`, "bot_1", "progress", `step ${i}`, `2026-12-07T00:00:${String(i).padStart(2, "0")}.000Z`)
    }
    insEvt.run("bt_ev_done_1", "bot_2", "done", "finished", "2026-12-07T00:01:00.000Z")
    sqlite.exec("COMMIT")

    const runBotTaskProbe = (channels: readonly string[]) =>
      listOwnerBotTaskData(db, {
        ownerUserId: "owner_1",
        botIds: ["bot_1", "bot_2"],
        visibleAnchorChannelIds: channels,
        doneSinceIso: "2026-12-01T00:00:00.000Z",
      })
    const channels2 = ["ch_0_0", "ch_0_1"]
    const channels20 = Array.from({ length: 20 }, (_, i) => `ch_0_${i}`)

    const small = await capture(() => runBotTaskProbe(channels2))
    const large = await capture(() => runBotTaskProbe(channels20))
    const doneQuery = small.queries.find((q) => q.sql.includes("lbt_done_anchor"))
    const donePlan = doneQuery ? explainDetails(sqlite, doneQuery) : []
    if (small.result.recentDoneEvents.length !== 1) {
      failures.push(`expected 1 recent done event, got ${small.result.recentDoneEvents.length}`)
    }
    if (small.sqlCount > 3) failures.push(`expected <= 3 SQLs for listOwnerBotTaskData, got ${small.sqlCount}`)
    assertConstantQueryScaling("bot_task.done_participants", { n: 2, sqlCount: small.sqlCount }, { n: 20, sqlCount: large.sqlCount }, failures)
    if (!donePlan.some((line) => line.includes("idx_bot_task_event_owner_kind_created"))) {
      failures.push(`recentDoneQuery missed idx_bot_task_event_owner_kind_created: ${donePlan.join(" | ")}`)
    }

    const elapsed = await benchLoop(preset.iterations.botTaskDoneParticipants, () => runBotTaskProbe(channels2))
    budgets.push(
      recordMetric("bot_task.done_participants", preset.iterations.botTaskDoneParticipants, small.sqlCount, 0, "single-wave owned-only listOwnerBotTaskData (idx_bot_task_event_owner_kind_created)", elapsed, failures),
    )
  }

  // 19. message.read_pagination (real page + batchEnrichChannelMessages hydration scaling N=2 vs N=20)
  {
    const failures: string[] = []
    sqlite.exec("BEGIN")
    const insMsg = sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, reply_to_id, created_at, seq)
       VALUES (?, 'ch_0_0', ?, ?, ?, ?, ?)`,
    )
    const insAtt = sqlite.prepare(
      `INSERT INTO community_attachment (id, uploader_id, r2_key, filename, content_type, size, upload_scope, created_at)
       VALUES (?, 'owner_1', ?, 'pic.png', 'image/png', 100, 'human', '2026-12-07T00:00:00.000Z')`,
    )
    const insMsgAtt = sqlite.prepare(
      `INSERT INTO community_message_attachment (message_id, attachment_id, position) VALUES (?, ?, 0)`,
    )
    const insRx = sqlite.prepare(
      `INSERT INTO community_reaction (id, message_id, user_id, emoji, created_at) VALUES (?, ?, 'owner_1', '👍', '2026-12-07T00:00:00.000Z')`,
    )
    const authors = ["owner_1", "bot_1", "bot_2"]
    for (let i = 0; i < 20; i++) {
      const id = `pg_hyd_msg_${i}`
      insMsg.run(id, authors[i % authors.length], `Hydrated msg ${i}`, i === 0 ? "msg_parent_0" : `pg_hyd_msg_${i - 1}`, `2026-12-08T00:00:${String(i).padStart(2, "0")}.000Z`, 500 + i)
      insAtt.run(`pg_hyd_att_${i}`, `att/pg_hyd_${i}.png`)
      insMsgAtt.run(id, `pg_hyd_att_${i}`)
      insRx.run(`pg_hyd_rx_${i}`, id)
    }
    sqlite.exec("COMMIT")

    const runHydratedPage = async (limit: number) => {
      const rows = await listMessages(db, { channelId: "ch_0_0", limit })
      const enriched = await batchEnrichChannelMessages(db, {
        channelId: "ch_0_0",
        viewerId: "owner_1",
        messageIds: rows.map((r) => r.id),
        replyToIds: rows.map((r) => r.replyToId).filter((id): id is string => Boolean(id)),
        includeChildChannels: false,
        childChannelType: null,
        initialProfileIds: rows.map((r) => r.authorId),
        serverId: "srv_0",
        channelType: "text",
      })
      return { rows, enriched }
    }

    const small = await capture(() => runHydratedPage(2))
    const large = await capture(() => runHydratedPage(20))
    const plans = large.queries.flatMap((q) => explainDetails(sqlite, q))
    if (small.result.rows.length !== 2 || large.result.rows.length !== 20) {
      failures.push(`expected 2/20 paginated rows, got ${small.result.rows.length}/${large.result.rows.length}`)
    }
    if (large.result.enriched.attachments.length < 20 || large.result.enriched.replyRows.length < 20) {
      failures.push(`expected >= 20 hydrated attachments/replies, got ${large.result.enriched.attachments.length}/${large.result.enriched.replyRows.length}`)
    }
    if (large.sqlCount > 7) failures.push(`expected <= 7 SQLs for hydrated pagination, got ${large.sqlCount}`)
    assertConstantQueryScaling("message.read_pagination", { n: 2, sqlCount: small.sqlCount }, { n: 20, sqlCount: large.sqlCount }, failures)
    if (!plans.some((line) => line.includes("idx_message_channel_created"))) {
      failures.push(`pagination missed idx_message_channel_created: ${plans.join(" | ")}`)
    }

    const elapsed = await benchLoop(preset.iterations.messageReadPagination, () => runHydratedPage(20))
    budgets.push(
      recordMetric("message.read_pagination", preset.iterations.messageReadPagination, large.sqlCount, 0, "O(1) listMessages (idx_message_channel_created) + batchEnrichChannelMessages hydration", elapsed, failures),
    )
  }

  // 20. message.send_and_cursor_clear
  {
    const failures: string[] = []
    sqlite.exec("BEGIN")
    const insHistMsg = sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, created_at, seq)
       VALUES (?, 'ch_0_0', 'bot_1', 'historical mention message', '2026-12-07T00:00:00.000Z', ?)`,
    )
    const insMention = sqlite.prepare(
      `INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at, channel_id, message_seq)
       VALUES (?, ?, 'owner_1', 'mention', ?, '2026-12-07T00:00:00.000Z', 'ch_0_0', ?)`,
    )
    for (let i = 0; i < 100; i++) {
      const msgId = `mnt_hist_msg_${i}`
      const seq = 200 + i
      insHistMsg.run(msgId, seq)
      insMention.run(`mnt_old_${i}`, msgId, 1, seq)
    }
    insMention.run("mnt_unread_1", "msg_parent_1", 0, 2)
    sqlite.exec("COMMIT")

    const runSendAndClear = async () => {
      const created = await createMessage(db, {
        authorId: "owner_1",
        authorKind: "human",
        content: "hot-path send benchmark",
        channelId: "ch_0_0",
        channelType: "text",
        includeAuthorProfile: true,
      })
      const advanced = await advanceCursor(db, "owner_1", "ch_0_0", created.seq, {
        actorKind: "human",
        expectedMessageId: created.id,
      })
      return { created, advanced }
    }

    const totalChangesBefore = (sqlite.prepare("SELECT total_changes() AS c").get() as { c: number }).c
    const cap = await capture(runSendAndClear)
    const actualChanges = (sqlite.prepare("SELECT total_changes() AS c").get() as { c: number }).c - totalChangesBefore
    const mentionUpdates = cap.queries.filter((q) => /update\s+"community_mention"/i.test(q.sql))
    if (!cap.result.created.id || !cap.result.advanced.found) failures.push("expected committed message and cursor advance")
    if (cap.sqlCount > 12) failures.push(`expected <= 12 SQLs for createMessage + advanceCursor, got ${cap.sqlCount}`)
    if (mentionUpdates.length === 0) failures.push("expected community_mention UPDATE in send/cursor path")
    for (const q of mentionUpdates) {
      const plan = explainDetails(sqlite, q)
      if (!plan.some((line) => line.includes("idx_mention_user_channel_unread_seq"))) {
        failures.push(`mention UPDATE missed partial index idx_mention_user_channel_unread_seq: ${plan.join(" | ")}`)
      }
    }

    const benchIters = Math.min(preset.iterations.messageSendAndCursor, 20)
    const elapsed = await benchLoop(benchIters, runSendAndClear)
    budgets.push(
      recordMetric("message.send_and_cursor_clear", benchIters, cap.sqlCount, actualChanges, "atomic createMessage + advanceCursor covering idx_mention_user_channel_unread_seq", elapsed, failures),
    )
  }

  // 21. bot_audit_log.prune_limit_100 (FIFO LIMIT 100 via covering index + rowid, 0 TEMP B-TREE)
  {
    const failures: string[] = []
    sqlite.exec("BEGIN")
    const insAudit = sqlite.prepare(
      `INSERT INTO community_bot_activity_event (id, bot_id, kind, payload, created_at)
       VALUES (?, 'bot_2', 'tool_call', '{}', ?)`,
    )
    for (let i = 0; i < 650; i++) {
      const mm = String(Math.floor(i / 60)).padStart(2, "0")
      const ss = String(i % 60).padStart(2, "0")
      insAudit.run(`bae_budget_${String(i).padStart(4, "0")}`, `2026-12-07T00:${mm}:${ss}.000Z`)
    }
    sqlite.exec("COMMIT")

    const t0 = performance.now()
    const cap = await capture(() => pruneBotActivityEvents(db, "bot_2"))
    const elapsed = performance.now() - t0
    const remaining = (
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM community_bot_activity_event WHERE bot_id = 'bot_2'")
        .get() as { c: number }
    ).c
    const oldest = sqlite
      .prepare(
        "SELECT id FROM community_bot_activity_event WHERE bot_id = 'bot_2' ORDER BY created_at ASC, id ASC LIMIT 1",
      )
      .get() as { id: string } | undefined
    const delQuery = cap.queries.find((q) => /^delete\s+from\s+"community_bot_activity_event"/i.test(q.sql))
    const delPlan = delQuery ? explainDetails(sqlite, delQuery) : []
    if (AUDIT_LOG_PRUNE_BATCH_SIZE !== 100) {
      failures.push(`expected AUDIT_LOG_PRUNE_BATCH_SIZE=100, got ${AUDIT_LOG_PRUNE_BATCH_SIZE}`)
    }
    if (remaining !== 550) failures.push(`expected 550 rows after LIMIT 100 prune of 650, got ${remaining}`)
    if (oldest?.id !== "bae_budget_0100") failures.push(`expected FIFO oldest bae_budget_0100, got ${oldest?.id}`)
    if (!delPlan.some((l) => l.includes("COVERING INDEX idx_bot_activity_event_bot_created"))) {
      failures.push(`audit prune missed covering idx_bot_activity_event_bot_created: ${delPlan.join(" | ")}`)
    }
    if (delPlan.some((l) => l.includes("TEMP B-TREE"))) {
      failures.push(`audit prune used TEMP B-TREE: ${delPlan.join(" | ")}`)
    }
    budgets.push(
      recordMetric(
        "bot_audit_log.prune_limit_100",
        1,
        cap.sqlCount,
        100,
        "covering idx_bot_activity_event_bot_created + rowid FIFO LIMIT 100 (0 TEMP B-TREE)",
        elapsed,
        failures,
      ),
    )
  }

  // 22. user_profile.activity_noop (prepareActivityProfileUpsert IS NOT excluded.* guard)
  {
    const d1 = d1Adapter(sqlite)
    const failures: string[] = []
    const first = runD1Statement(prepareActivityProfileUpsert(d1, "machine_1", "bot_1", "⚡", "Working")).changes
    if (first !== 1) failures.push(`expected 1 write on initial activity profile upsert, got ${first}`)
    let repeatChanges = 0
    const t0 = performance.now()
    for (let i = 0; i < preset.iterations.usageNoop; i++) {
      repeatChanges += runD1Statement(prepareActivityProfileUpsert(d1, "machine_1", "bot_1", "⚡", "Working")).changes
    }
    const elapsed = performance.now() - t0
    if (repeatChanges !== 0) failures.push(`expected 0 writes on unchanged activity profile, got ${repeatChanges}`)
    const cleared = runD1Statement(prepareActivityProfileUpsert(d1, "machine_1", "bot_1", null, null)).changes
    const repeatClear = runD1Statement(prepareActivityProfileUpsert(d1, "machine_1", "bot_1", null, null)).changes
    if (cleared !== 1 || repeatClear !== 0) {
      failures.push(`expected clear=1 repeatClear=0, got clear=${cleared} repeatClear=${repeatClear}`)
    }
    budgets.push(
      recordMetric(
        "user_profile.activity_noop",
        preset.iterations.usageNoop,
        1,
        repeatChanges / preset.iterations.usageNoop,
        "ON CONFLICT WHERE IS NOT excluded.* skip (0 writes)",
        elapsed,
        failures,
      ),
    )
  }

  // 23. bot_private_inbox.amortized_prune (0 prune SQL on amortized enqueue + 0 TEMP B-TREE bounded prune)
  {
    const failures: string[] = []
    const baseMs = Date.parse("2026-12-07T00:00:00.000Z")
    sqlite.exec("BEGIN")
    const insInbox = sqlite.prepare(
      `INSERT INTO community_bot_private_inbox
       (id, owner_user_id, bot_user_id, source_kind, source_id, event_type, summary, prompt_text, status, created_at_ms)
       VALUES (?, 'owner_1', 'bot_2', 'webhook', 'wh_budget_1', 'generic', 's', 'p', ?, ?)`,
    )
    for (let i = 0; i < 65; i++) {
      insInbox.run(`bpi_src_${String(i).padStart(3, "0")}`, "dispatched", baseMs + i)
    }
    for (let i = 0; i < MAX_PENDING_ROWS_PER_BOT + 10; i++) {
      insInbox.run(`bpi_pend_${String(i).padStart(4, "0")}`, "pending", baseMs + 10_000 + i)
    }
    sqlite.exec("COMMIT")

    const t0 = performance.now()
    const enqCap = await capture(() =>
      enqueuePrivateInboxEvent(
        db,
        {
          ownerUserId: "owner_1",
          botUserId: "bot_2",
          sourceKind: "webhook",
          sourceId: "wh_budget_1",
          eventType: "generic",
          summary: "amortized insert",
          promptText: "p",
          status: "dispatched",
          nowMs: baseMs + 100_000,
          retentionLimit: 50,
        },
        { prune: false },
      ),
    )
    const elapsed = performance.now() - t0
    if (enqCap.sqlCount !== 1) {
      failures.push(`expected 1 SQL on non-prune private inbox enqueue, got ${enqCap.sqlCount}`)
    }

    const srcPruneCap = await capture(() =>
      prunePrivateInboxSourceBucket(db, "webhook", "wh_budget_1", false, 50),
    )
    const pendPruneCap = await capture(() => prunePrivateInboxPendingForBot(db, "bot_2"))
    for (const q of [...srcPruneCap.queries, ...pendPruneCap.queries]) {
      const plan = explainDetails(sqlite, q)
      if (plan.some((l) => l.includes("TEMP B-TREE") || l.includes("MATERIALIZE"))) {
        failures.push(`private_inbox prune used TEMP B-TREE/MATERIALIZE: ${plan.join(" | ")}`)
      }
    }
    const srcRem = (
      sqlite
        .prepare(
          `SELECT COUNT(*) AS c FROM community_bot_private_inbox
           WHERE source_kind='webhook' AND source_id='wh_budget_1' AND status='dispatched'`,
        )
        .get() as { c: number }
    ).c
    const pendRem = (
      sqlite
        .prepare(
          "SELECT COUNT(*) AS c FROM community_bot_private_inbox WHERE bot_user_id='bot_2' AND status='pending'",
        )
        .get() as { c: number }
    ).c
    if (srcRem !== 50) failures.push(`expected 50 dispatched rows after source prune, got ${srcRem}`)
    if (pendRem !== MAX_PENDING_ROWS_PER_BOT) {
      failures.push(`expected ${MAX_PENDING_ROWS_PER_BOT} pending rows after pending prune, got ${pendRem}`)
    }
    budgets.push(
      recordMetric(
        "bot_private_inbox.amortized_prune",
        1,
        enqCap.sqlCount,
        1,
        "1 SQL insert on amortized enqueue + indexed FIFO LIMIT 100 prune (0 TEMP B-TREE)",
        elapsed,
        failures,
      ),
    )
  }
}
