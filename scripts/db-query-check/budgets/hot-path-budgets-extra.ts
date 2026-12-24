import type Sqlite from "better-sqlite3"
import type { Database } from "../../../src/shared/src/db"
import { listMessagesBySeq } from "../../../src/shared/src/db/queries/community/agent-inbox"
import { listOwnerBotTaskData } from "../../../src/shared/src/db/queries/community/bot-task"
import {
  batchPrefetchChannelAuthAndMessages,
  createMessage,
} from "../../../src/shared/src/db/queries/community/message"
import {
  listExpiredArchivedWorkThreads,
  listInactiveWorkThreadsForAutoArchive,
  listWorkThreadsForOwner,
} from "../../../src/shared/src/db/queries/community/work-thread"
import { advanceCursor } from "../../../src/shared/src/community/kernel"
import type { HotPathPreset } from "./fixture"
import {
  assertConstantQueryScaling,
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

  // 18. work_thread.list_and_archive (Workbench)
  {
    const failures: string[] = []
    sqlite.exec("BEGIN")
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
    for (let i = 0; i < 15; i++) {
      const id = `wt_act_${i}`
      insWtCh.run(id, `Work ${i}`, 0)
      insWtMem.run(`wt_cm_${i}`, id)
      insWtMeta.run(id, null, `2026-06-0${i < 5 ? 1 : 2}T00:00:0${i % 10}.000Z`)
    }
    for (let i = 0; i < 5; i++) {
      const id = `wt_arc_${i}`
      insWtCh.run(id, `Archived ${i}`, 1)
      insWtMem.run(`wt_cm_a_${i}`, id)
      insWtMeta.run(id, "2026-05-02T00:00:00.000Z", "2026-05-01T00:00:00.000Z")
    }
    sqlite.exec("COMMIT")

    captured.length = 0
    setCapturing(true)
    await Promise.all([
      listWorkThreadsForOwner(db, "owner_1", { limit: 2 }),
      listInactiveWorkThreadsForAutoArchive(db, "2026-06-01T12:00:00.000Z", 2),
      listExpiredArchivedWorkThreads(db, "2026-06-01T00:00:00.000Z", 2),
    ])
    setCapturing(false)
    const sqlCountSmall = captured.length

    captured.length = 0
    setCapturing(true)
    const [listed, inactive, expired] = await Promise.all([
      listWorkThreadsForOwner(db, "owner_1", { limit: 20 }),
      listInactiveWorkThreadsForAutoArchive(db, "2026-06-01T12:00:00.000Z", 20),
      listExpiredArchivedWorkThreads(db, "2026-06-01T00:00:00.000Z", 20),
    ])
    setCapturing(false)

    const sqlCount = captured.length
    const plans = captured.flatMap((q) => explainDetails(sqlite, q))
    if (listed.length !== 15) failures.push(`expected 15 active work threads, got ${listed.length}`)
    if (inactive.length !== 5) failures.push(`expected 5 inactive work threads, got ${inactive.length}`)
    if (expired.length !== 5) failures.push(`expected 5 expired archived work threads, got ${expired.length}`)
    if (sqlCount > 3) failures.push(`expected <= 3 SQLs for workbench list+archive probes, got ${sqlCount}`)
    assertConstantQueryScaling(
      "work_thread.list_and_archive",
      { n: 2, sqlCount: sqlCountSmall },
      { n: 20, sqlCount },
      failures,
    )
    if (plans.some((line) => /\bSCAN\s+work_thread_meta\b/.test(line))) {
      failures.push(`unexpected full table SCAN on work_thread_meta: ${plans.join(" | ")}`)
    }

    const t0 = performance.now()
    for (let i = 0; i < preset.iterations.workThreadListAndArchive; i++) {
      await listWorkThreadsForOwner(db, "owner_1", { limit: 20 })
    }
    const elapsed = performance.now() - t0
    budgets.push(
      recordMetric("work_thread.list_and_archive", preset.iterations.workThreadListAndArchive, sqlCount, 0, "idx_work_thread_meta_owner_state_activity + archived_at/auto_archive idx", elapsed, failures),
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

    captured.length = 0
    setCapturing(true)
    const taskData = await listOwnerBotTaskData(db, {
      ownerUserId: "owner_1",
      botIds: ["bot_1", "bot_2"],
      visibleAnchorChannelIds: ["ch_0_0", "ch_0_1"],
      doneSinceIso: "2026-12-01T00:00:00.000Z",
    })
    setCapturing(false)

    const sqlCount = captured.length
    const donePartQuery = captured.find((q) => q.sql.includes("lbt_dp_anchor"))
    const donePartPlan = donePartQuery ? explainDetails(sqlite, donePartQuery) : []

    captured.length = 0
    setCapturing(true)
    await listOwnerBotTaskData(db, {
      ownerUserId: "owner_1",
      botIds: ["bot_1", "bot_2"],
      visibleAnchorChannelIds: Array.from({ length: 20 }, (_, i) => `ch_0_${i}`),
      doneSinceIso: "2026-12-01T00:00:00.000Z",
    })
    setCapturing(false)
    const sqlCount20 = captured.length

    if (taskData.activeDoneParticipants.length !== 1) {
      failures.push(`expected 1 done participant, got ${taskData.activeDoneParticipants.length}`)
    }
    if (sqlCount > 5) failures.push(`expected <= 5 SQLs for listOwnerBotTaskData, got ${sqlCount}`)
    assertConstantQueryScaling(
      "bot_task.done_participants",
      { n: 2, sqlCount },
      { n: 20, sqlCount: sqlCount20 },
      failures,
    )
    if (!donePartPlan.some((line) => line.includes("idx_bot_task_event_done_message_created"))) {
      failures.push(`doneParticipantsRead missed partial index idx_bot_task_event_done_message_created: ${donePartPlan.join(" | ")}`)
    }

    const t0 = performance.now()
    for (let i = 0; i < preset.iterations.botTaskDoneParticipants; i++) {
      await listOwnerBotTaskData(db, {
        ownerUserId: "owner_1",
        botIds: ["bot_1", "bot_2"],
        visibleAnchorChannelIds: ["ch_0_0"],
        doneSinceIso: "2026-12-01T00:00:00.000Z",
      })
    }
    const elapsed = performance.now() - t0
    budgets.push(
      recordMetric("bot_task.done_participants", preset.iterations.botTaskDoneParticipants, sqlCount, 0, "idx_bot_task_event_done_message_created partial idx (WHERE kind='done')", elapsed, failures),
    )
  }

  // 20. message.read_pagination
  {
    const failures: string[] = []
    captured.length = 0
    setCapturing(true)
    await batchPrefetchChannelAuthAndMessages(db, {
      accountId: "owner_1",
      channelId: "ch_0_0",
      pageSize: 2,
    })
    await listMessagesBySeq(db, { channelId: "ch_0_0" }, { limit: 2 })
    setCapturing(false)
    const sqlCountSmall = captured.length

    captured.length = 0
    setCapturing(true)
    const prefetched = await batchPrefetchChannelAuthAndMessages(db, {
      accountId: "owner_1",
      channelId: "ch_0_0",
      pageSize: 20,
    })
    const bySeq = await listMessagesBySeq(db, { channelId: "ch_0_0" }, { limit: 20 })
    setCapturing(false)

    const sqlCount = captured.length
    const plans = captured.flatMap((q) => explainDetails(sqlite, q))
    if (!prefetched.kernelRes.ok || !prefetched.rows?.length) {
      failures.push("expected authorized prefetched pagination rows for ch_0_0")
    }
    if (!bySeq.items.length) failures.push("expected listMessagesBySeq rows for ch_0_0")
    if (sqlCount !== 3) failures.push(`expected 3 SQLs (2 in 1 auth+page batch + 1 seq read), got ${sqlCount}`)
    assertConstantQueryScaling(
      "message.read_pagination",
      { n: 2, sqlCount: sqlCountSmall },
      { n: 20, sqlCount },
      failures,
    )
    if (!plans.some((line) => line.includes("idx_message_channel_created"))) {
      failures.push(`pagination missed idx_message_channel_created: ${plans.join(" | ")}`)
    }
    if (!plans.some((line) => line.includes("idx_message_channel_seq"))) {
      failures.push(`listMessagesBySeq missed idx_message_channel_seq: ${plans.join(" | ")}`)
    }

    const t0 = performance.now()
    for (let i = 0; i < preset.iterations.messageReadPagination; i++) {
      await batchPrefetchChannelAuthAndMessages(db, {
        accountId: "owner_1",
        channelId: "ch_0_0",
        pageSize: 30,
      })
    }
    const elapsed = performance.now() - t0
    budgets.push(
      recordMetric("message.read_pagination", preset.iterations.messageReadPagination, sqlCount, 0, "1-wave auth+page batch (idx_message_channel_created) + idx_message_channel_seq", elapsed, failures),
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

    captured.length = 0
    setCapturing(true)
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
    setCapturing(false)

    const sqlCount = captured.length
    const mentionUpdates = captured.filter((q) => /update\s+"community_mention"/i.test(q.sql))
    if (!created.id || !advanced.found) failures.push("expected committed message and cursor advance")
    if (mentionUpdates.length === 0) failures.push("expected community_mention UPDATE in send/cursor path")
    for (const q of mentionUpdates) {
      const plan = explainDetails(sqlite, q)
      if (!plan.some((line) => line.includes("idx_mention_user_channel_unread_seq"))) {
        failures.push(`mention UPDATE missed partial index idx_mention_user_channel_unread_seq: ${plan.join(" | ")}`)
      }
    }

    const t0 = performance.now()
    for (let i = 0; i < preset.iterations.messageSendAndCursor; i++) {
      await advanceCursor(db, "owner_1", "ch_0_0", created.seq, {
        actorKind: "human",
        expectedMessageId: created.id,
      })
    }
    const elapsed = performance.now() - t0
    budgets.push(
      recordMetric("message.send_and_cursor_clear", preset.iterations.messageSendAndCursor, sqlCount, 4, "atomic createMessage + advanceCursor covering idx_mention_user_channel_unread_seq", elapsed, failures),
    )
  }
}
