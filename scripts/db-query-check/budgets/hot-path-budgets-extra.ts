import type Sqlite from "better-sqlite3"
import type { Database } from "../../../src/shared/src/db"
import { batchEnrichChannelMessages } from "../../../src/shared/src/db/queries/community/batch-reads"
import { listOwnerBotTaskData } from "../../../src/shared/src/db/queries/community/bot-task"
import { createMessage, listMessages } from "../../../src/shared/src/db/queries/community/message"
import {
  listExpiredArchivedWorkThreads,
  listInactiveWorkThreadsForAutoArchive,
  listWorkThreadsForOwner,
} from "../../../src/shared/src/db/queries/community/work-thread"
import { advanceCursor } from "../../../src/shared/src/community/kernel"
import type { HotPathPreset } from "./fixture"
import {
  assertConstantQueryScaling,
  benchLoop,
  captureSql,
  explainDetails,
  recordMetric,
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

  // 18. work_thread.list_and_archive (Workbench)
  {
    const failures: string[] = []
    const insWtCh = sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, name, type, position, parent_channel_id, creator_id, archived, created_at)
       VALUES (?, NULL, ?, 'work_thread', 0, NULL, 'owner_1', ?, '2026-06-01T00:00:00.000Z')`,
    )
    const insWtMem = sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at)
       VALUES (?, ?, 'owner_1', 'access', 'creator', '2026-06-01T00:00:00.000Z')`,
    )
    const insWtMeta = sqlite.prepare(
      `INSERT INTO work_thread_meta (channel_id, owner_user_id, machine_id, runtime, status, archived_at, created_at, updated_at)
       VALUES (?, 'owner_1', 'machine_1', 'claude', 'idle', ?, '2026-06-01T00:00:00.000Z', ?)`,
    )
    const seedWorkThreads = (start: number, end: number) => {
      sqlite.exec("BEGIN")
      for (let i = start; i < end; i++) {
        const id = `wt_act_${i}`
        insWtCh.run(id, `Work ${i}`, 0)
        insWtMem.run(`wt_cm_${i}`, id)
        insWtMeta.run(id, null, `2026-06-01T00:00:${String(i).padStart(2, "0")}.000Z`)
        const arcId = `wt_arc_${i}`
        insWtCh.run(arcId, `Archived ${i}`, 1)
        insWtMem.run(`wt_cm_a_${i}`, arcId)
        insWtMeta.run(arcId, `2026-05-02T00:00:${String(i).padStart(2, "0")}.000Z`, "2026-05-01T00:00:00.000Z")
      }
      sqlite.exec("COMMIT")
    }
    const runWorkbenchProbe = () =>
      Promise.all([
        listWorkThreadsForOwner(db, "owner_1", { limit: 50 }),
        listInactiveWorkThreadsForAutoArchive(db, "2026-06-01T12:00:00.000Z", 50),
        listExpiredArchivedWorkThreads(db, "2026-06-01T00:00:00.000Z", 50),
      ])

    seedWorkThreads(0, 2)
    const small = await capture(runWorkbenchProbe)
    seedWorkThreads(2, 20)
    const large = await capture(runWorkbenchProbe)
    const [listed, inactive, expired] = large.result
    const plans = large.queries.flatMap((q) => explainDetails(sqlite, q))
    if (small.result[0].length !== 2 || listed.length !== 20) failures.push(`expected 2/20 active work threads, got ${small.result[0].length}/${listed.length}`)
    if (small.result[1].length !== 2 || inactive.length !== 20) failures.push(`expected 2/20 inactive work threads, got ${small.result[1].length}/${inactive.length}`)
    if (small.result[2].length !== 2 || expired.length !== 20) failures.push(`expected 2/20 expired archived work threads, got ${small.result[2].length}/${expired.length}`)
    if (large.sqlCount > 3) failures.push(`expected <= 3 SQLs for workbench list+archive probes, got ${large.sqlCount}`)
    assertConstantQueryScaling("work_thread.list_and_archive", { n: 2, sqlCount: small.sqlCount }, { n: 20, sqlCount: large.sqlCount }, failures)
    if (plans.some((line) => /\bSCAN\s+work_thread_meta\b/.test(line))) {
      failures.push(`unexpected full table SCAN on work_thread_meta: ${plans.join(" | ")}`)
    }

    const elapsed = await benchLoop(preset.iterations.workThreadListAndArchive, runWorkbenchProbe)
    budgets.push(
      recordMetric("work_thread.list_and_archive", preset.iterations.workThreadListAndArchive, large.sqlCount, 0, "idx_work_thread_meta_owner_state_activity + archived_at/auto_archive idx", elapsed, failures),
    )
  }

  // 19. bot_task.done_participants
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
    const donePartQuery = small.queries.find((q) => q.sql.includes("lbt_dp_anchor"))
    const donePartPlan = donePartQuery ? explainDetails(sqlite, donePartQuery) : []
    if (small.result.activeDoneParticipants.length !== 1) {
      failures.push(`expected 1 done participant, got ${small.result.activeDoneParticipants.length}`)
    }
    if (small.sqlCount > 5) failures.push(`expected <= 5 SQLs for listOwnerBotTaskData, got ${small.sqlCount}`)
    assertConstantQueryScaling("bot_task.done_participants", { n: 2, sqlCount: small.sqlCount }, { n: 20, sqlCount: large.sqlCount }, failures)
    if (!donePartPlan.some((line) => line.includes("idx_bot_task_event_done_message_created"))) {
      failures.push(`doneParticipantsRead missed partial index idx_bot_task_event_done_message_created: ${donePartPlan.join(" | ")}`)
    }

    const elapsed = await benchLoop(preset.iterations.botTaskDoneParticipants, () => runBotTaskProbe(channels2))
    budgets.push(
      recordMetric("bot_task.done_participants", preset.iterations.botTaskDoneParticipants, small.sqlCount, 0, "idx_bot_task_event_done_message_created partial idx (WHERE kind='done')", elapsed, failures),
    )
  }

  // 20. message.read_pagination (real page + batchEnrichChannelMessages hydration scaling N=2 vs N=20)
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

  // 21. message.send_and_cursor_clear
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
}
