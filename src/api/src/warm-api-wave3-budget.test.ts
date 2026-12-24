import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER, LOCAL_MACHINE_ID_HEADER, WS_EVENTS } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { app } from "./app"
import { hashBotWebhookToken } from "./services/bot-webhook-crypto"
import { buildLocalMachineWakeCommands, scheduleDeferredBroadcast } from "./services/message-dispatcher"
import { requireMessageSurfaceAccess } from "./services/permissions"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../shared/test/helpers/budget-d1"
import type { ApiEnv } from "./types"

const TEST_SECRET = "wave3-budget-gate-secret-364"

function createDeferred() {
  let resolveFn!: () => void
  const promise = new Promise<void>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

describe("Issue #364 Wave 3 hard D1-wave, non-blocking TTFB, and O(1) scaling budget gates (alook-api)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  let botBearer: string
  let machine1Bearer: string
  let machine10Bearer: string
  let machineCovBearer: string
  let webhookToken: string

  const waitUntilPromises: Promise<unknown>[] = []
  const waitUntilMock = vi.fn((promise: Promise<unknown>) => {
    waitUntilPromises.push(promise)
  })
  const execCtx = {
    waitUntil: waitUntilMock,
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  let slowDoGate: ReturnType<typeof createDeferred> | null = null
  let wsDoCalls: string[] = []
  let wsDoPayloads: Array<{ url: string; body: string }> = []
  let wsDoCompleted = 0
  let queueBatches: unknown[][] = []

  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const signCookie = (token: string) => signBetterAuthSessionCookie(token, TEST_SECRET)

  const humanHeaders = (token = "tok-alice", extra?: Record<string, string>) => ({
    cookie: signCookie(token),
    origin: "http://localhost:3000",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
    ...extra,
  })

  const callApi = (path: string, init?: RequestInit) =>
    app.fetch(new Request(`http://localhost:3000${path}`, init), env, execCtx)

  const defaultWsDoFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === "string" ? init.body : ""
    wsDoCalls.push(url)
    wsDoPayloads.push({ url, body })
    if (slowDoGate) {
      await slowDoGate.promise
    }
    wsDoCompleted += 1
    if (url.includes("/broadcast/community/message-delivery")) {
      return new Response(JSON.stringify({ failedUserIds: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return new Response(
      JSON.stringify({ delivered: true, attempted: 1, sent: 1, allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }

  beforeAll(async () => {
    sqlite = createMigratedBudgetSqlite()

    const insertUser = sqlite.prepare(
      `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
       VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
    )
    const insertSession = sqlite.prepare(
      `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
    )
    const insertServer = sqlite.prepare(
      `INSERT INTO community_server (id, name, discriminator, description, owner_id, icon, official, created_at)
       VALUES (?, ?, ?, '', ?, NULL, 0, ?)`,
    )
    const insertServerMember = sqlite.prepare(
      `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    const insertCategory = sqlite.prepare(
      `INSERT INTO community_category (id, server_id, name, position, private)
       VALUES (?, ?, ?, ?, ?)`,
    )
    const insertChannel = sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
       VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, 0, ?, ?, ?, 'everyone', 'write')`,
    )
    const insertChannelMember = sqlite.prepare(
      `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES (?, ?, ?, ?, 'added', ?, 1)`,
    )
    const insertMessage = sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
       VALUES (?, ?, ?, ?, 'default', NULL, ?, NULL, ?, ?)`,
    )
    const insertSeq = sqlite.prepare(
      `UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = ?`,
    )
    const setSeq = (channelId: string, seq: number) => insertSeq.run(seq, seq, channelId)

    insertUser.run("u-alice", "alice", "alice@example.com", oldIso, oldIso, "1001", 0, null)
    insertUser.run("u-bob", "bob", "bob@example.com", oldIso, oldIso, "1002", 0, null)
    insertUser.run("u-outsider", "outsider", "outsider@example.com", oldIso, oldIso, "1003", 0, null)
    insertUser.run("u-sched1", "sched1", "sched1@example.com", oldIso, oldIso, "1004", 0, null)
    insertUser.run("u-sched10", "sched10", "sched10@example.com", oldIso, oldIso, "1005", 0, null)
    insertUser.run("u-resync-cov", "resynccov", "resynccov@example.com", oldIso, oldIso, "1006", 0, null)
    insertUser.run("u-sched-refs", "schedrefs", "schedrefs@example.com", oldIso, oldIso, "1007", 0, null)
    insertUser.run("b-main", "mainbot", "mainbot@bots.local", oldIso, oldIso, "2001", 1, "u-alice")
    insertUser.run("b-peer", "peerbot", "peerbot@bots.local", oldIso, oldIso, "2002", 1, "u-alice")

    insertSession.run("sess-alice", "tok-alice", "u-alice", futureIso, oldIso, oldIso)
    insertSession.run("sess-bob", "tok-bob", "u-bob", futureIso, oldIso, oldIso)
    insertSession.run("sess-outsider", "tok-outsider", "u-outsider", futureIso, oldIso, oldIso)
    insertSession.run("sess-sched1", "tok-sched1", "u-sched1", futureIso, oldIso, oldIso)
    insertSession.run("sess-sched10", "tok-sched10", "u-sched10", futureIso, oldIso, oldIso)
    insertSession.run("sess-sched-refs", "tok-schedrefs", "u-sched-refs", futureIso, oldIso, oldIso)

    insertServer.run("srv-1", "studio", "0042", "u-alice", oldIso)
    insertServerMember.run("sm-alice", "srv-1", "u-alice", "owner", oldIso)
    insertServerMember.run("sm-bob", "srv-1", "u-bob", "member", oldIso)
    insertServerMember.run("sm-main", "srv-1", "b-main", "member", oldIso)
    insertServerMember.run("sm-peer", "srv-1", "b-peer", "member", oldIso)
    insertServerMember.run("sm-sched1", "srv-1", "u-sched1", "member", oldIso)
    insertServerMember.run("sm-sched10", "srv-1", "u-sched10", "member", oldIso)
    insertServerMember.run("sm-sched-refs", "srv-1", "u-sched-refs", "member", oldIso)

    insertCategory.run("cat-pub", "srv-1", "General", 0, 0)
    insertCategory.run("cat-priv", "srv-1", "Secret", 1, 1)

    insertChannel.run("ch-gen", "srv-1", "cat-pub", "general", "text", 0, null, "u-alice", 5, null, nowIso, oldIso)
    insertChannel.run("ch-priv", "srv-1", "cat-priv", "secret", "text", 1, null, "u-alice", 1, null, nowIso, oldIso)
    insertChannel.run("ch-priv-add", "srv-1", "cat-priv", "invite-only", "text", 2, null, "u-alice", 0, null, null, oldIso)

    insertChannelMember.run("cm-priv-alice", "ch-priv", "u-alice", "access", oldIso)
    insertChannelMember.run("cm-priv-add-alice", "ch-priv-add", "u-alice", "access", oldIso)

    insertMessage.run("msg-1", "ch-gen", "u-alice", "Root message 1", null, new Date(nowMs - 5000).toISOString(), 1)
    insertMessage.run("msg-2", "ch-gen", "u-bob", "Reply message 2", "msg-1", new Date(nowMs - 4000).toISOString(), 2)
    insertMessage.run("msg-3", "ch-gen", "u-alice", "Delete target message", null, new Date(nowMs - 3000).toISOString(), 3)
    insertMessage.run("msg-4", "ch-gen", "u-alice", "Latest message 4", null, new Date(nowMs - 2000).toISOString(), 4)
    setSeq("ch-gen", 4)

    insertChannel.run("ch-thread-1", "srv-1", "cat-pub", "thread-1", "thread", 0, "ch-gen", "u-alice", 1, "msg-1", nowIso, oldIso)
    insertMessage.run("msg-t1", "ch-thread-1", "u-alice", "Inside thread", null, nowIso, 1)
    setSeq("ch-thread-1", 1)

    for (let i = 1; i <= 10; i++) {
      const chId = `ch-sched-${i}`
      const msgId = `msg-sched-${i}`
      const isPrivate = i === 10
      insertChannel.run(
        chId,
        "srv-1",
        isPrivate ? "cat-priv" : "cat-pub",
        `sched-ch-${i}`,
        "text",
        10 + i,
        null,
        "u-alice",
        1,
        null,
        nowIso,
        oldIso,
      )
      insertMessage.run(msgId, chId, "u-alice", `Schedule source ${i}`, null, nowIso, 1)
      setSeq(chId, 1)
    }

    const insertScheduleEvent = sqlite.prepare(
      `INSERT INTO community_schedule_event (id, owner_user_id, created_by_user_id, title, description, start_at_ms, duration_minutes, time_zone, recurrence_json, occurrence_count, next_run_at_ms, source_message_id, source_channel_id, version, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, '', ?, 30, 'UTC', NULL, 0, ?, ?, ?, 1, ?, ?)`,
    )
    insertScheduleEvent.run("ev-s1-1", "u-sched1", "u-sched1", "Event 1", nowMs + 60_000, nowMs + 60_000, "msg-sched-1", "ch-sched-1", nowMs, nowMs)
    for (let i = 1; i <= 10; i++) {
      insertScheduleEvent.run(
        `ev-s10-${i}`,
        "u-sched10",
        "u-sched10",
        `Event ${i}`,
        nowMs + i * 60_000,
        nowMs + i * 60_000,
        `msg-sched-${i}`,
        `ch-sched-${i}`,
        nowMs,
        nowMs,
      )
    }

    insertChannel.run("ch-dm-sched-ok", null, null, null, "dm", 0, null, "u-sched-refs", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-sched-ok-1", "ch-dm-sched-ok", "u-sched-refs", "access", oldIso)
    insertChannelMember.run("cm-dm-sched-ok-2", "ch-dm-sched-ok", "u-alice", "access", oldIso)
    insertMessage.run("msg-dm-sched-ok", "ch-dm-sched-ok", "u-alice", "DM schedule source", null, nowIso, 1)
    setSeq("ch-dm-sched-ok", 1)

    insertChannel.run("ch-dm-sched-blocked", null, null, null, "dm", 0, null, "u-sched-refs", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-sched-blk-1", "ch-dm-sched-blocked", "u-sched-refs", "access", oldIso)
    insertChannelMember.run("cm-dm-sched-blk-2", "ch-dm-sched-blocked", "u-bob", "access", oldIso)
    insertMessage.run("msg-dm-sched-blocked", "ch-dm-sched-blocked", "u-bob", "Blocked DM source", null, nowIso, 1)
    setSeq("ch-dm-sched-blocked", 1)
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'blocked', NULL, ?, ?, ?, ?)`,
    ).run("fr-sched-blk", "u-bob", "u-sched-refs", "u-bob", oldIso, oldIso, oldIso)

    insertChannel.run("ch-gdm-sched", null, null, "Sched Group", "group_dm", 0, null, "u-sched-refs", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-gdm-sched-1", "ch-gdm-sched", "u-sched-refs", "access", oldIso)
    insertChannelMember.run("cm-gdm-sched-2", "ch-gdm-sched", "u-alice", "access", oldIso)
    insertMessage.run("msg-gdm-root", "ch-gdm-sched", "u-alice", "Group root", null, oldIso, 1)
    setSeq("ch-gdm-sched", 1)
    insertChannel.run("ch-gdm-thread", null, null, "Group thread", "thread", 0, "ch-gdm-sched", "u-sched-refs", 1, "msg-gdm-root", nowIso, oldIso)
    insertChannelMember.run("cm-gdm-th-1", "ch-gdm-thread", "u-sched-refs", "participant", oldIso)
    insertMessage.run("msg-gdm-t1", "ch-gdm-thread", "u-alice", "Inside group thread", null, nowIso, 1)
    setSeq("ch-gdm-thread", 1)

    insertScheduleEvent.run("ev-ref-dm-ok", "u-sched-refs", "u-sched-refs", "DM Event", nowMs + 60_000, nowMs + 60_000, "msg-dm-sched-ok", "ch-dm-sched-ok", nowMs, nowMs)
    insertScheduleEvent.run("ev-ref-dm-blocked", "u-sched-refs", "u-sched-refs", "Blocked DM Event", nowMs + 120_000, nowMs + 120_000, "msg-dm-sched-blocked", "ch-dm-sched-blocked", nowMs, nowMs)
    insertScheduleEvent.run("ev-ref-srv-thread", "u-sched-refs", "u-sched-refs", "Server Thread Event", nowMs + 180_000, nowMs + 180_000, "msg-t1", "ch-thread-1", nowMs, nowMs)
    insertScheduleEvent.run("ev-ref-gdm-thread", "u-sched-refs", "u-sched-refs", "Group Thread Event", nowMs + 240_000, nowMs + 240_000, "msg-gdm-t1", "ch-gdm-thread", nowMs, nowMs)

    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'host', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    ).run("mach-1", "u-alice", "Mac 1", oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'host10', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    ).run("mach-10", "u-bob", "Mac 10", oldIso, oldIso)

    const insertBinding = sqlite.prepare(
      `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES (?, ?, 'claude', 1, ?)`,
    )
    insertBinding.run("b-main", "mach-1", oldIso)
    sqlite.prepare(
      `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'note', 1, ?, ?)`,
    ).run("mk-main-1", "b-main", "ch-gen", "msg-1", oldIso, oldIso)
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES (?, ?, 0, 0, ?, 'msg-4', ?, 0, 0)`,
    ).run("b-main", "ch-gen", 4, nowIso)
    for (let i = 1; i <= 10; i++) {
      sqlite.prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)`,
      ).run("b-main", `ch-sched-${i}`, 1, `msg-sched-${i}`, nowIso)
    }

    sqlite.exec(`UPDATE product_plan_entitlement SET value_json = '20' WHERE entitlement_key = 'bots.max'`)

    for (let i = 1; i <= 10; i++) {
      const botId = `b-scale-${i}`
      insertUser.run(botId, `scalebot${i}`, `scalebot${i}@bots.local`, oldIso, oldIso, String(3000 + i), 1, "u-bob")
      insertBinding.run(botId, "mach-10", oldIso)
      insertServerMember.run(`sm-scale-${i}`, "srv-1", botId, "member", oldIso)
      sqlite.prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES (?, ?, 0, 0, ?, 'msg-4', ?, 0, 0)`,
      ).run(botId, "ch-gen", 4, nowIso)
      for (let c = 1; c <= 10; c++) {
        sqlite.prepare(
          `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
           VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)`,
        ).run(botId, `ch-sched-${c}`, 1, `msg-sched-${c}`, nowIso)
      }
      if (i % 2 === 1) {
        sqlite.prepare(
          `INSERT INTO community_message_mark (id, user_id, channel_id, message_id, note, following, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', 1, ?, ?)`,
        ).run(`mk-scale-${i}`, botId, "ch-gen", "msg-1", oldIso, oldIso)
      }
    }

    sqlite.prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
       VALUES (?, ?, ?, 'hostcov', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
    ).run("mach-cov", "u-resync-cov", "Mac Cov", oldIso, oldIso)

    insertServer.run("srv-cov", "cov", "0099", "u-resync-cov", oldIso)
    insertServerMember.run("sm-cov-owner", "srv-cov", "u-resync-cov", "owner", oldIso)
    insertServerMember.run("sm-cov-alice", "srv-cov", "u-alice", "member", oldIso)
    insertCategory.run("cat-cov-pub", "srv-cov", "CovGeneral", 0, 0)
    insertChannel.run("ch-cov-all", "srv-cov", "cat-cov-pub", "cov-all", "text", 0, null, "u-resync-cov", 1, null, nowIso, oldIso)
    insertChannel.run("ch-cov-mentions", "srv-cov", "cat-cov-pub", "cov-mentions", "text", 1, null, "u-resync-cov", 1, null, nowIso, oldIso)
    insertMessage.run("msg-cov-all", "ch-cov-all", "u-alice", "Unread all-policy msg", null, new Date(nowMs - 1500).toISOString(), 1)
    insertSeq.run("ch-cov-all", 1)
    insertMessage.run("msg-cov-mention", "ch-cov-mentions", "u-alice", "Unread @mention msg", null, new Date(nowMs - 1000).toISOString(), 1)
    insertSeq.run("ch-cov-mentions", 1)

    insertUser.run("b-cov-policy", "covpolicy", "covpolicy@bots.local", oldIso, oldIso, "4001", 1, "u-resync-cov")
    insertUser.run("b-cov-dm-ok", "covdmok", "covdmok@bots.local", oldIso, oldIso, "4002", 1, "u-resync-cov")
    insertUser.run("b-cov-dm-blk-addr", "covdmblka", "covdmblka@bots.local", oldIso, oldIso, "4003", 1, "u-resync-cov")
    insertUser.run("b-cov-dm-blk-req", "covdmblkr", "covdmblkr@bots.local", oldIso, oldIso, "4004", 1, "u-resync-cov")
    insertBinding.run("b-cov-policy", "mach-cov", oldIso)
    insertBinding.run("b-cov-dm-ok", "mach-cov", oldIso)
    insertBinding.run("b-cov-dm-blk-addr", "mach-cov", oldIso)
    insertBinding.run("b-cov-dm-blk-req", "mach-cov", oldIso)

    insertServerMember.run("sm-cov-policy", "srv-cov", "b-cov-policy", "member", oldIso)
    sqlite.prepare(
      `INSERT INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES (?, ?, NULL, ?, 'mentions')`,
    ).run("ns-cov-mentions", "b-cov-policy", "ch-cov-mentions")
    sqlite.prepare(
      `INSERT INTO community_mention (id, message_id, user_id, kind, read, created_at)
       VALUES (?, ?, ?, 'mention', 0, ?)`,
    ).run("mn-cov-policy", "msg-cov-mention", "b-cov-policy", new Date(nowMs - 1000).toISOString())

    insertChannel.run("ch-dm-cov-ok", null, null, null, "dm", 0, null, "u-alice", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-cov-ok-1", "ch-dm-cov-ok", "b-cov-dm-ok", "access", oldIso)
    insertChannelMember.run("cm-dm-cov-ok-2", "ch-dm-cov-ok", "u-alice", "access", oldIso)
    insertMessage.run("msg-dm-cov-ok", "ch-dm-cov-ok", "u-alice", "Allowed DM unread", null, nowIso, 1)
    insertSeq.run("ch-dm-cov-ok", 1)

    insertChannel.run("ch-dm-cov-blk-addr", null, null, null, "dm", 0, null, "u-bob", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-cov-blka-1", "ch-dm-cov-blk-addr", "b-cov-dm-blk-addr", "access", oldIso)
    insertChannelMember.run("cm-dm-cov-blka-2", "ch-dm-cov-blk-addr", "u-bob", "access", oldIso)
    insertMessage.run("msg-dm-cov-blka", "ch-dm-cov-blk-addr", "u-bob", "Blocked DM unread (addr)", null, nowIso, 1)
    insertSeq.run("ch-dm-cov-blk-addr", 1)
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'blocked', NULL, ?, ?, ?, ?)`,
    ).run("fr-cov-blk-addr", "u-bob", "b-cov-dm-blk-addr", "u-bob", oldIso, oldIso, oldIso)

    insertChannel.run("ch-dm-cov-blk-req", null, null, null, "dm", 0, null, "u-outsider", 1, null, nowIso, oldIso)
    insertChannelMember.run("cm-dm-cov-blkr-1", "ch-dm-cov-blk-req", "b-cov-dm-blk-req", "access", oldIso)
    insertChannelMember.run("cm-dm-cov-blkr-2", "ch-dm-cov-blk-req", "u-outsider", "access", oldIso)
    insertMessage.run("msg-dm-cov-blkr", "ch-dm-cov-blk-req", "u-outsider", "Blocked DM unread (req)", null, nowIso, 1)
    insertSeq.run("ch-dm-cov-blk-req", 1)
    sqlite.prepare(
      `INSERT INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
       VALUES (?, ?, ?, 'blocked', NULL, ?, ?, ?, ?)`,
    ).run("fr-cov-blk-req", "b-cov-dm-blk-req", "u-outsider", "b-cov-dm-blk-req", oldIso, oldIso, oldIso)

    budgeted = createBudgetedD1(sqlite)
    const sharedDb = createDb(budgeted.d1)

    const minted = await queries.communityMachine.mintAgentRunnerKey(sharedDb, {
      userId: "u-alice",
      machineId: "mach-1",
      agentId: "b-main",
    })
    botBearer = minted.runnerKey

    machine1Bearer = "cmk_wave3_machine_1_secret_token_001"
    machine10Bearer = "cmk_wave3_machine_10_secret_token_010"
    machineCovBearer = "cmk_wave3_machine_cov_secret_token_099"
    const [hash1, hash10, hashCov] = await Promise.all([
      queries.communityMachine.hashCredential(machine1Bearer),
      queries.communityMachine.hashCredential(machine10Bearer),
      queries.communityMachine.hashCredential(machineCovBearer),
    ])
    sqlite.prepare(
      `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("cmkid-1", "u-alice", "mach-1", hash1, "do-mach-1", oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("cmkid-10", "u-bob", "mach-10", hash10, "do-mach-10", oldIso, nowIso)
    sqlite.prepare(
      `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run("cmkid-cov", "u-resync-cov", "mach-cov", hashCov, "do-mach-cov", oldIso, nowIso)

    webhookToken = "bwh_wave3_test_token_1234567890"
    const webhookHash = await hashBotWebhookToken(webhookToken)
    await queries.communityBotWebhook.createBotWebhook(sharedDb, {
      ownerUserId: "u-alice",
      botUserId: "b-main",
      name: "Wave3 Test Hook",
      provider: "generic",
      tokenHash: webhookHash,
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
      nowMs,
    })

    env = {
      DB: budgeted.d1,
      BETTER_AUTH_SECRET: TEST_SECRET,
      BETTER_AUTH_URL: "http://localhost:3000",
      WS_INTERNAL_SECRET: "ws-secret",
      WS_DO_WORKER: {
        fetch: vi.fn(defaultWsDoFetch),
      },
      TASK_QUEUE: {
        sendBatch: vi.fn(async (batch: Array<{ body: unknown }>) => {
          if (slowDoGate) await slowDoGate.promise
          queueBatches.push(batch.map((item) => item.body))
        }),
      },
    } as unknown as ApiEnv
  })

  afterAll(() => {
    sqlite.close()
  })

  const flushWaitUntil = async () => {
    const pending = waitUntilPromises.splice(0, waitUntilPromises.length)
    await Promise.allSettled(pending)
  }

  beforeEach(() => {
    slowDoGate = null
    wsDoCalls = []
    wsDoPayloads = []
    wsDoCompleted = 0
    queueBatches = []
    waitUntilPromises.length = 0
    waitUntilMock.mockClear()
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(defaultWsDoFetch)
    budgeted.reset()
  })

  it("3B: PUT /channels/:id/read returns 200 before slow DO resolves, completes via waitUntil, and obeys wave budget", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/channels/ch-gen/read", {
      method: "PUT",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ lastReadMessageId: "msg-4" }),
    })
    expect(res.status).toBe(200)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: PUT /channels/:id/read preserves 403-before-400 precedence for non-member with invalid JSON", async () => {
    const res = await callApi("/api/community/channels/ch-gen/read", {
      method: "PUT",
      headers: humanHeaders("tok-outsider", { "content-type": "application/json" }),
      body: "{not-json",
    })
    expect(res.status).toBe(403)
  })

  it("3B: POST /servers/:id/categories returns 201 before slow DO resolves and completes via waitUntil", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/servers/srv-1/categories", {
      method: "POST",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ name: "Wave3 Cat" }),
    })
    expect(res.status).toBe(201)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: DELETE /messages/:id returns 204 before slow DO resolves and completes via waitUntil", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/messages/msg-3", {
      method: "DELETE",
      headers: humanHeaders("tok-alice"),
    })
    expect(res.status).toBe(204)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B: POST /channels/:id/members returns 201 before slow DO resolves and completes via waitUntil", async () => {
    slowDoGate = createDeferred()
    const res = await callApi("/api/community/channels/ch-priv-add/members", {
      method: "POST",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ userId: "u-bob" }),
    })
    expect(res.status).toBe(201)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()

    slowDoGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3B+3C: POST /webhooks/bot/:token returns 202 queued after durable pending insert before slow DO resolves", async () => {
    let rateLimitDone = false
    const dispatchGate = createDeferred()
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      wsDoCalls.push(url)
      if (url.includes("/rate-limit/")) {
        rateLimitDone = true
        return new Response(JSON.stringify({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      await dispatchGate.promise
      wsDoCompleted += 1
      return new Response(JSON.stringify({ delivered: true, attempted: 1, sent: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })

    const res = await callApi(`/api/webhooks/bot/${webhookToken}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alook-delivery": "ext-w3-1" },
      body: JSON.stringify({ event: "deploy", status: "ok" }),
    })
    expect(rateLimitDone).toBe(true)
    expect(res.status).toBe(202)
    const body = (await res.json()) as { ok: boolean; queued: boolean; deliveryId: string }
    expect(body.ok).toBe(true)
    expect(body.queued).toBe(true)
    expect(body.deliveryId).toMatch(/^whd_/)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)

    const beforeRow = sqlite
      .prepare(`SELECT id, status FROM community_bot_private_inbox WHERE id = ?`)
      .get(body.deliveryId) as { id: string; status: string } | undefined
    expect(beforeRow).toEqual({ id: body.deliveryId, status: "pending" })

    const waitUntilCountBeforeRetry = waitUntilMock.mock.calls.length
    const retryRes = await callApi(`/api/webhooks/bot/${webhookToken}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alook-delivery": "ext-w3-1" },
      body: JSON.stringify({ event: "deploy", status: "ok" }),
    })
    expect(retryRes.status).toBe(202)
    expect(await retryRes.json()).toEqual({ ok: true, queued: true, deliveryId: body.deliveryId })
    expect(waitUntilMock.mock.calls.length).toBe(waitUntilCountBeforeRetry)

    dispatchGate.resolve()
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
    const afterRow = sqlite
      .prepare(`SELECT id, status FROM community_bot_private_inbox WHERE id = ?`)
      .get(body.deliveryId) as { id: string; status: string } | undefined
    expect(afterRow?.status).toBe("dispatched")
  })

  it("3C: POST /daemon/enroll-agent collapses user + binding into 1 LEFT JOIN", async () => {
    const res = await callApi("/api/community/daemon/enroll-agent", {
      method: "POST",
      headers: { authorization: `Bearer ${machine1Bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ agentId: "b-main" }),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { runnerKey: string }
    expect(body.runnerKey).toMatch(/^crk_/)
    botBearer = body.runnerKey
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C: PUT & DELETE /messages/resolve/properties drop redundant channel reads & post-write getMessageMark", async () => {
    slowDoGate = createDeferred()

    const putRes = await callApi("/api/community/messages/resolve/properties", {
      method: "PUT",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        seq: 2,
        property: { type: "mark", value: true, note: "wave3-check", follow: true },
      }),
    })
    expect(putRes.status).toBe(200)
    expect(wsDoCompleted).toBe(0)
    expect(waitUntilMock).toHaveBeenCalled()
    const putBody = (await putRes.json()) as { type: string; following: boolean; changed: boolean; updatedAt: string | null }
    expect(putBody.type).toBe("mark")
    expect(putBody.following).toBe(true)
    expect(putBody.changed).toBe(true)
    expect(putBody.updatedAt).toBeTruthy()
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(10)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    slowDoGate.resolve()
    slowDoGate = null
    await flushWaitUntil()
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)

    budgeted.reset()
    const delRes = await callApi("/api/community/messages/resolve/properties", {
      method: "DELETE",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        seq: 2,
        property: { type: "mark", value: true },
      }),
    })
    expect(delRes.status).toBe(200)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(7)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    await flushWaitUntil()
  })

  it("3C: GET /channel-ref reuses batched resolver (2 waves after auth) and preserves 400/403/404 parity", async () => {
    const okRes = await callApi("/api/community/channel-ref?ref=%2Fstudio%230042%2Fgeneral", {
      headers: humanHeaders("tok-alice"),
    })
    expect(okRes.status).toBe(200)
    const okBody = (await okRes.json()) as { target: { server: { id: string }; channel: { id: string } } }
    expect(okBody.target.server.id).toBe("srv-1")
    expect(okBody.target.channel.id).toBe("ch-gen")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(3)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    const forbiddenRes = await callApi("/api/community/channel-ref?ref=%2Fstudio%230042%2Fsecret", {
      headers: humanHeaders("tok-bob"),
    })
    expect(forbiddenRes.status).toBe(404)

    for (const probeRef of [
      "/studio#0042/secret",
      "/studio#0042/secret/#5",
      "/studio#0042/secret/#7",
      "/studio#0042/secret/#99",
      "/studio#0042/no-such-channel",
    ]) {
      const notifRes = await callApi(
        `/api/community/users/me/notifications?ref=${encodeURIComponent(probeRef)}`,
        { headers: humanHeaders("tok-bob") },
      )
      expect(notifRes.status, probeRef).toBe(404)
    }

    const missingRes = await callApi("/api/community/channel-ref?ref=%2Fstudio%230042%2Fno-such-channel", {
      headers: humanHeaders("tok-alice"),
    })
    expect(missingRes.status).toBe(404)

    const badRes = await callApi("/api/community/channel-ref?ref=bad-ref", {
      headers: humanHeaders("tok-alice"),
    })
    expect(badRes.status).toBe(400)
  })

  it("3C: GET /messages/:id (human) flattens access + batched context incl. author profile", async () => {
    const res = await callApi("/api/community/messages/msg-1", {
      headers: humanHeaders("tok-alice"),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { message: { id: string }; profiles: Array<{ id: string }> }
    expect(body.message.id).toBe("msg-1")
    expect(body.profiles.some((p) => p.id === "u-alice")).toBe(true)
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C: GET /messages/resolve (bot) parallelizes access+message and attachments+toAgentMessage with prefetched channel", async () => {
    const res = await callApi("/api/community/messages/resolve?ref=%2Fstudio%230042%2Fgeneral&seq=1", {
      headers: { authorization: `Bearer ${botBearer}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { message: { seq: string; channel: string; content: { text: string } } }
    expect(body.message.seq).toBe("#1")
    expect(body.message.channel).toBe("/studio#0042/general")
    expect(body.message.content.text).toBe("Root message 1")
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  const isStandaloneSelectFrom = (sql: string, table: string) =>
    new RegExp(`^select\\s+[\\w\\s,".\\*()]+\\s+from\\s+"${table}"`, "i").test(sql.trim())

  it("3C: POST /channels/resolve/messages (bot reply) batches preflight, skips post-write re-reads, and defers fanout to waitUntil", async () => {
    sqlite
      .prepare(
        `INSERT INTO community_push_device (id, user_id, installation_id, platform, provider_environment, provider_token_encrypted, provider_token_hash, last_seen_at, created_at, updated_at)
         VALUES ('cpd-alice-1', 'u-alice', 'inst-alice-1', 'ios', 'production', 'enc-tok', ?, ?, ?, ?)`,
      )
      .run("a".repeat(64), oldIso, oldIso, oldIso)
    slowDoGate = createDeferred()
    try {
      const res = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/studio#0042/general",
          content: { text: "Wave 3 bot reply" },
          replyToSeq: 1,
          seenUpToSeq: 4,
          ackCursors: [{ channel: "/studio#0042/general", seq: 4 }],
          nonce: "w3-bot-reply-nonce-1",
        }),
      })
      expect(res.status).toBe(200)
      expect(wsDoCompleted).toBe(0)
      expect(queueBatches).toHaveLength(0)
      expect(waitUntilMock).toHaveBeenCalled()
      const syncWaves = budgeted.counters.d1Waves
      const syncRpcs = budgeted.counters.d1Rpcs
      const syncBatches = budgeted.counters.d1Batches
      const body = (await res.json()) as {
        state: string
        deduped?: boolean
        ackApplied?: Array<{ channel: string; seq: number }>
        message: { channel: string; sender: string; content: { replyTo?: { seq: string; sender: string } } }
      }
      expect(body.state).toBe("sent")
      expect(body.message.channel).toBe("/studio#0042/general")
      expect(body.message.sender).toBe("@mainbot#2001")
      expect(body.message.content.replyTo).toEqual({ seq: "#1", sender: "@alice#1001" })
      expect(body.ackApplied).toEqual([expect.objectContaining({ channel: "/studio#0042/general", seq: 4 })])
      expect(syncBatches).toBeGreaterThanOrEqual(2)
      expect(syncWaves).toBeLessThanOrEqual(9)
      expect(syncRpcs).toBeLessThanOrEqual(11)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
      expect(budgeted.counters.sqlLog.filter((s) => isStandaloneSelectFrom(s, "community_server"))).toHaveLength(1)
      expect(budgeted.counters.sqlLog.some((s) => isStandaloneSelectFrom(s, "community_mention"))).toBe(false)
      expect(budgeted.counters.sqlLog.some((s) => isStandaloneSelectFrom(s, "community_category"))).toBe(false)
    } finally {
      slowDoGate?.resolve()
      slowDoGate = null
      await flushWaitUntil()
      sqlite.prepare(`DELETE FROM community_push_device WHERE id = 'cpd-alice-1'`).run()
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
    expect(wsDoCalls.some((u) => u.includes("/broadcast/community/message-delivery"))).toBe(true)
    expect(queueBatches.flat().some((task) => (task as { kind?: string }).kind === "mobile-push")).toBe(true)

    const replayRes = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        content: { text: "Wave 3 bot reply" },
        replyToSeq: 1,
        seenUpToSeq: 4,
        nonce: "w3-bot-reply-nonce-1",
      }),
    })
    expect(replayRes.status).toBe(200)
    const replayBody = (await replayRes.json()) as { state: string; deduped?: boolean }
    expect(replayBody.state).toBe("sent")
    expect(replayBody.deduped).toBe(true)
  })

  it("3C: POST /channels/resolve/messages with localMachineId + mention returns localWakes synchronously and defers WS/wake fanout", async () => {
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
         VALUES ('b-peer', 'mach-1', 'claude', 1, ?)`,
      )
      .run(oldIso)
    const latestSeq = (
      sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-gen'`).get() as { s: number }
    ).s
    slowDoGate = createDeferred()

    try {
      const res = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${botBearer}`,
          "content-type": "application/json",
          [LOCAL_MACHINE_ID_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          channel: "/studio#0042/general",
          content: { text: "Hey @peerbot#2002 please check" },
          seenUpToSeq: latestSeq,
          nonce: "w3-bot-local-wake-1",
        }),
      })
      expect(res.status).toBe(200)
      expect(wsDoCompleted).toBe(0)
      const body = (await res.json()) as {
        state: string
        localWakes?: Array<{ type: string; agentId: string }>
      }
      expect(body.state).toBe("sent")
      expect(body.localWakes?.some((w) => w.type === "agent:wake" && w.agentId === "b-peer")).toBe(true)
      expect(budgeted.counters.d1Batches).toBeGreaterThanOrEqual(2)
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(8)
      expect(budgeted.counters.sqlLog.some((s) => isStandaloneSelectFrom(s, "community_mention"))).toBe(false)
      expect(budgeted.counters.sqlLog.some((s) => isStandaloneSelectFrom(s, "community_category"))).toBe(false)
      expect(budgeted.counters.sqlLog.filter((s) => isStandaloneSelectFrom(s, "community_server"))).toHaveLength(1)
    } finally {
      slowDoGate?.resolve()
      slowDoGate = null
      await flushWaitUntil()
      sqlite.prepare(`DELETE FROM community_bot_binding WHERE user_id = 'b-peer'`).run()
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3C: POST /channels/resolve/messages thread reply defers auto-join CHANNEL_MEMBERSHIP_CHANGE & dispatch fanout to waitUntil and preserves private-category visibility", async () => {
    slowDoGate = createDeferred()
    try {
      const res = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/studio#0042/general/#1",
          content: { text: "Wave 3 thread reply" },
          seenUpToSeq: 1,
          nonce: "w3-bot-thread-1",
        }),
      })
      expect(res.status).toBe(200)
      expect(wsDoCompleted).toBe(0)
      expect(waitUntilMock).toHaveBeenCalled()
      const body = (await res.json()) as { state: string; message: { channel: string } }
      expect(body.state).toBe("sent")
      expect(body.message.channel).toBe("/studio#0042/general/#1")
      expect(budgeted.counters.d1Batches).toBeGreaterThanOrEqual(1)
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(4)
    } finally {
      slowDoGate?.resolve()
      slowDoGate = null
      await flushWaitUntil()
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
    const membershipEvents = wsDoPayloads
      .filter((p) => p.body.includes(WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE))
      .map((p) => JSON.parse(p.body) as { message?: Record<string, unknown>; event?: Record<string, unknown>; type?: string })
    expect(membershipEvents.length).toBeGreaterThanOrEqual(1)
    expect(
      membershipEvents.some((payload) => {
        const evt = (payload.message ?? payload.event ?? payload) as Record<string, unknown>
        return (
          evt.type === WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE
          && evt.relation === "notify"
          && evt.present === true
          && evt.serverId === "srv-1"
          && evt.channelId === "ch-thread-1"
          && evt.userId === "b-main"
        )
      }),
    ).toBe(true)

    // Private-category channel + thread visibility: u-alice & b-main have access on ch-priv,
    // while server member u-bob does NOT — verify mention + delivery never leak to u-bob,
    // and group DM side threads report isPrivate: true.
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-priv-bmain', 'ch-priv', 'b-main', 'access', 'added', ?, 0)`,
      )
      .run(oldIso)
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
         VALUES ('msg-priv-1', 'ch-priv', 'u-alice', 'Secret opener', 'default', NULL, NULL, NULL, ?, 1)`,
      )
      .run(oldIso)
    sqlite.prepare(`UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id = 'ch-priv'`).run()
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
         VALUES ('ch-priv-thread', 'srv-1', 'cat-priv', 'priv-thread', 'thread', '', 0, 'ch-priv', 'u-alice', 1, 0, 'msg-priv-1', ?, ?, 'everyone', 'write')`,
      )
      .run(oldIso, oldIso)
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
         VALUES ('msg-priv-t1', 'ch-priv-thread', 'u-alice', 'Inside secret thread', 'default', NULL, NULL, NULL, ?, 1)`,
      )
      .run(oldIso)
    sqlite.prepare(`UPDATE community_channel SET last_seq = 1, last_visible_seq = 1 WHERE id = 'ch-priv-thread'`).run()

    try {
      budgeted.reset()
      wsDoCalls = []
      wsDoPayloads = []
      wsDoCompleted = 0
      waitUntilPromises.length = 0
      const privRes = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/studio#0042/secret",
          content: { text: "Private ping @alice#1001 and @bob#1002" },
          seenUpToSeq: 1,
          nonce: "w3-priv-channel-vis-1",
        }),
      })
      expect(privRes.status).toBe(200)
      const privSyncSql = [...budgeted.counters.sqlLog]
      await flushWaitUntil()

      expect(privSyncSql.some((s) => isStandaloneSelectFrom(s, "community_category"))).toBe(false)
      const privMentions = sqlite
        .prepare(
          `SELECT m.user_id FROM community_mention m
           INNER JOIN community_message msg ON msg.id = m.message_id
           WHERE msg.client_nonce = 'w3-priv-channel-vis-1'`,
        )
        .all() as Array<{ user_id: string }>
      expect(privMentions.map((r) => r.user_id)).toEqual(["u-alice"])

      const privDeliveryPayloads = wsDoPayloads
        .filter((p) => p.url.includes("/broadcast/community/message-delivery"))
        .map(
          (p) =>
            JSON.parse(p.body) as {
              contentUserIds?: string[]
              mentionUserIds?: string[]
              unreadMentionUserIds?: string[]
            },
        )
      const privRecipients = privDeliveryPayloads.flatMap((p) => [
        ...(p.contentUserIds ?? []),
        ...(p.mentionUserIds ?? []),
        ...(p.unreadMentionUserIds ?? []),
      ])
      expect(privRecipients).toContain("u-alice")
      expect(privRecipients).not.toContain("u-bob")

      // Private-category thread reply: auto-join CHANNEL_MEMBERSHIP_CHANGE + private delivery boundary.
      wsDoPayloads = []
      waitUntilPromises.length = 0
      const privThreadRes = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/studio#0042/secret/#1",
          content: { text: "Secret thread reply @alice#1001 @bob#1002" },
          seenUpToSeq: 1,
          nonce: "w3-priv-thread-vis-1",
        }),
      })
      expect(privThreadRes.status).toBe(200)
      await flushWaitUntil()

      const privThreadDeliveryRecipients = wsDoPayloads
        .filter((p) => p.url.includes("/broadcast/community/message-delivery"))
        .map(
          (p) =>
            JSON.parse(p.body) as {
              contentUserIds?: string[]
              mentionUserIds?: string[]
              unreadMentionUserIds?: string[]
            },
        )
        .flatMap((p) => [
          ...(p.contentUserIds ?? []),
          ...(p.mentionUserIds ?? []),
          ...(p.unreadMentionUserIds ?? []),
        ])
      expect(privThreadDeliveryRecipients).toContain("u-alice")
      expect(privThreadDeliveryRecipients).not.toContain("u-bob")
      expect(
        wsDoPayloads.some(
          (p) => p.body.includes(WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE) && p.body.includes("ch-priv-thread"),
        ),
      ).toBe(true)

      // P2 #1: group DM side thread reports isPrivate: true.
      const gdmThreadAccess = await requireMessageSurfaceAccess(createDb(budgeted.d1), "ch-gdm-thread", "u-alice")
      expect(gdmThreadAccess.ok).toBe(true)
      if (gdmThreadAccess.ok && gdmThreadAccess.value.surface === "channel") {
        expect(gdmThreadAccess.value.isPrivate).toBe(true)
      } else {
        throw new Error("expected channel surface for group DM side thread")
      }
    } finally {
      sqlite.prepare(`DELETE FROM community_channel WHERE id = 'ch-priv-thread'`).run()
      sqlite.prepare(`DELETE FROM community_message WHERE id = 'msg-priv-1' OR client_nonce = 'w3-priv-channel-vis-1'`).run()
      sqlite.prepare(`DELETE FROM community_channel_member WHERE id = 'cm-priv-bmain'`).run()
    }
  })

  it("3C: DM send does not leak sender canonicalRef into recipient wakes", async () => {
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_friendship (id, requester_id, addressee_id, status, needs_owner_approval, blocker_id, created_at, updated_at, resolved_at)
         VALUES ('fr-bots-dm', 'b-main', 'b-peer', 'accepted', NULL, NULL, ?, ?, ?)`,
      )
      .run(oldIso, oldIso, oldIso)
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
         VALUES ('b-peer', 'mach-1', 'claude', 1, ?)`,
      )
      .run(oldIso)
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
         VALUES ('ch-dm-bots', NULL, NULL, NULL, 'dm', '', 0, NULL, 'b-main', 0, 0, NULL, NULL, ?, 'everyone', 'write')`,
      )
      .run(oldIso)
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-dm-b1', 'ch-dm-bots', 'b-main', 'access', 'added', ?, 0),
                ('cm-dm-b2', 'ch-dm-bots', 'b-peer', 'access', 'added', ?, 0)`,
      )
      .run(oldIso, oldIso)
    const existingDmIds = new Set(
      (sqlite.prepare(`SELECT id FROM community_channel WHERE type = 'dm'`).all() as Array<{ id: string }>).map((r) => r.id),
    )
    sqlite.prepare(`UPDATE community_channel SET last_seq = 0, last_visible_seq = 0 WHERE id = 'ch-dm-bots'`).run()
    try {
      const res = await callApi("/api/community/channels/resolve/messages", {
        method: "POST",
        headers: {
          authorization: `Bearer ${botBearer}`,
          "content-type": "application/json",
          [LOCAL_MACHINE_ID_HEADER]: "mach-1",
        },
        body: JSON.stringify({
          channel: "/.dm/peerbot#2002",
          content: { text: "Direct ping to peerbot" },
          seenUpToSeq: 0,
          nonce: "w3-dm-ref-perspective-1",
        }),
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        state: string
        message: { channel: string }
        localWakes?: Array<{ type: string; agentId: string; unreadNotice?: { channel?: string } }>
      }
      expect(body.state).toBe("sent")
      expect(body.message.channel).toBe("/.dm/peerbot#2002")
      const peerWake = body.localWakes?.find((w) => w.type === "agent:wake" && w.agentId === "b-peer")
      expect(peerWake?.unreadNotice?.channel).toBe("/.dm/mainbot#2001")
      await flushWaitUntil()
    } finally {
      const currentDmIds = (sqlite.prepare(`SELECT id FROM community_channel WHERE type = 'dm'`).all() as Array<{ id: string }>).map((r) => r.id)
      for (const dmId of currentDmIds) {
        if (!existingDmIds.has(dmId)) {
          sqlite.prepare(`DELETE FROM community_channel WHERE id = ?`).run(dmId)
        }
      }
      sqlite.prepare(`DELETE FROM community_channel WHERE id = 'ch-dm-bots'`).run()
      sqlite.prepare(`DELETE FROM community_bot_binding WHERE user_id = 'b-peer'`).run()
      sqlite.prepare(`DELETE FROM community_friendship WHERE id = 'fr-bots-dm'`).run()
    }
  })

  it("3C: POST /channels/:id/messages gives 429 priority on early exits and short-circuits heavy reads when already rate-limited", async () => {
    // Seed a replay message so we can test replay-vs-429 priority cleanly.
    sqlite
      .prepare(
        `INSERT OR IGNORE INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq, client_nonce)
         VALUES ('msg-rl-replay', 'ch-gen', 'u-alice', 'Already sent', 'default', NULL, NULL, NULL, ?, 99, 'w3-rl-replay-nonce')`,
      )
      .run(oldIso)

    let retryAfter = 19
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes("/rate-limit/check")) {
          return new Response(
            JSON.stringify({ allowed: false, retryAfterSec: retryAfter }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return defaultWsDoFetch(input, init)
      },
    )

    try {
      // 1) Nonexistent channel -> 429 (not 404)
      const missingRes = await callApi("/api/community/channels/ch-nonexistent/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Hello" }),
      })
      expect(missingRes.status).toBe(429)
      expect(missingRes.headers.get("Retry-After")).toBe("19")

      // 2) Forbidden private channel -> 429 (not 403)
      const forbiddenRes = await callApi("/api/community/channels/ch-priv/messages", {
        method: "POST",
        headers: humanHeaders("tok-bob", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Hello" }),
      })
      expect(forbiddenRes.status).toBe(429)
      expect(forbiddenRes.headers.get("Retry-After")).toBe("19")

      // 3) Replay nonce -> 429 (not 200 replay)
      const replayRes = await callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Already sent", nonce: "w3-rl-replay-nonce" }),
      })
      expect(replayRes.status).toBe(429)
      expect(replayRes.headers.get("Retry-After")).toBe("19")

      // 4) preserveReadState missing reply target -> 429 (not 404)
      const preserveRes = await callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Answer", replyToId: "msg-missing", preserveReadState: true }),
      })
      expect(preserveRes.status).toBe(429)
      expect(preserveRes.headers.get("Retry-After")).toBe("19")

      // 5) Validation error (empty content) -> 429 (not 400)
      const emptyRes = await callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "   " }),
      })
      expect(emptyRes.status).toBe(429)
      expect(emptyRes.headers.get("Retry-After")).toBe("19")

      // 6) Short-circuit Wave 1 (@everyone listMemberUserIds) + Wave 2 filters when rate limit already rejected
      retryAfter = 23
      budgeted.reset()
      const listMembersSpy = vi.spyOn(queries.communityMember, "listMemberUserIds")
      const filterVisibleSpy = vi.spyOn(queries.communityChannel, "filterChannelVisibleUserIds")
      try {
        const everyoneRes = await callApi("/api/community/channels/ch-gen/messages", {
          method: "POST",
          headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
          body: JSON.stringify({
            content: "@everyone @bob#1002",
            mentionType: "everyone",
            replyToId: "msg-1",
            nonce: "w3-rl-shortcircuit-wave1",
          }),
        })
        expect(everyoneRes.status).toBe(429)
        expect(everyoneRes.headers.get("Retry-After")).toBe("23")
        expect(listMembersSpy).not.toHaveBeenCalled()
        expect(filterVisibleSpy).not.toHaveBeenCalled()
        expect(budgeted.counters.sqlLog.some((s) => s.toUpperCase().includes('INSERT INTO "COMMUNITY_MESSAGE"'))).toBe(false)
      } finally {
        listMembersSpy.mockRestore()
        filterVisibleSpy.mockRestore()
      }

      // 7) Short-circuit Wave 2 filters when rate limit rejects during Wave 1
      retryAfter = 29
      budgeted.reset()
      const rateGate = createDeferred()
      const wave1Started = createDeferred()
      const wave1Resume = createDeferred()
      const origFindByHandles = queries.communityMember.findServerMembersByHandles
      const findHandlesSpy = vi
        .spyOn(queries.communityMember, "findServerMembersByHandles")
        .mockImplementation(async (...args) => {
          wave1Started.resolve()
          await wave1Resume.promise
          return origFindByHandles(...args)
        })
      const filterVisibleSpy2 = vi.spyOn(queries.communityChannel, "filterChannelVisibleUserIds")
      ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
          if (url.includes("/rate-limit/check")) {
            await rateGate.promise
            return new Response(
              JSON.stringify({ allowed: false, retryAfterSec: 29 }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          return defaultWsDoFetch(input, init)
        },
      )
      try {
        const wave2Promise = callApi("/api/community/channels/ch-gen/messages", {
          method: "POST",
          headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
          body: JSON.stringify({
            content: "Wave 2 skip @bob#1002",
            replyToId: "msg-1",
            nonce: "w3-rl-shortcircuit-wave2",
          }),
        })
        await wave1Started.promise
        rateGate.resolve()
        await new Promise((resolve) => setTimeout(resolve, 10))
        wave1Resume.resolve()
        const wave2Res = await wave2Promise
        expect(wave2Res.status).toBe(429)
        expect(wave2Res.headers.get("Retry-After")).toBe("29")
        expect(findHandlesSpy).toHaveBeenCalledTimes(1)
        expect(filterVisibleSpy2).not.toHaveBeenCalled()
        expect(budgeted.counters.sqlLog.some((s) => s.toUpperCase().includes('INSERT INTO "COMMUNITY_MESSAGE"'))).toBe(false)
      } finally {
        rateGate.resolve()
        wave1Resume.resolve()
        findHandlesSpy.mockRestore()
        filterVisibleSpy2.mockRestore()
      }
    } finally {
      sqlite.prepare(`DELETE FROM community_message WHERE id = 'msg-rl-replay'`).run()
    }
  })

  it("3C: POST /channels/:id/messages overlaps /rate-limit/check with read-only prechecks and enforces 429 before any D1 write", async () => {
    const rateCalled = createDeferred()
    const rateGate = createDeferred()
    let rateAllowed = false
    let rateCallCount = 0
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        wsDoCalls.push(url)
        wsDoPayloads.push({ url, body: typeof init?.body === "string" ? init.body : "" })
        if (url.includes("/rate-limit/check")) {
          rateCallCount += 1
          rateCalled.resolve()
          await rateGate.promise
          return new Response(
            JSON.stringify(
              rateAllowed
                ? { allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }
                : { allowed: false, retryAfterSec: 17 },
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return defaultWsDoFetch(input, init)
      },
    )

    const countBefore = (
      sqlite.prepare(`SELECT COUNT(*) AS c FROM community_message WHERE channel_id = 'ch-gen'`).get() as { c: number }
    ).c

    try {
      const limitedPromise = callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({
          content: "Rate-limited reply to @bob#1002",
          replyToId: "msg-1",
          nonce: "w3-human-rl-429",
        }),
      })

      await rateCalled.promise
      // Let all read-only prechecks (target access + replay + seq + reply lookup + mention lookup + filter)
      // complete while /rate-limit/check is still pending.
      await new Promise((resolve) => setTimeout(resolve, 15))
      expect(rateCallCount).toBe(1)
      expect(budgeted.counters.d1Queries).toBeGreaterThanOrEqual(5)
      expect(budgeted.counters.sqlLog.some((s) => s.toUpperCase().includes('INSERT INTO "COMMUNITY_MESSAGE"'))).toBe(false)

      rateGate.resolve()
      const limitedRes = await limitedPromise
      expect(limitedRes.status).toBe(429)
      expect(limitedRes.headers.get("Retry-After")).toBe("17")
      const countAfter429 = (
        sqlite.prepare(`SELECT COUNT(*) AS c FROM community_message WHERE channel_id = 'ch-gen'`).get() as { c: number }
      ).c
      expect(countAfter429).toBe(countBefore)
    } finally {
      rateGate.resolve()
    }

    // Happy path with slow WS-DO: 201 returns before slow DO/queue fanout resolves.
    budgeted.reset()
    wsDoCompleted = 0
    waitUntilPromises.length = 0
    waitUntilMock.mockClear()
    rateAllowed = true
    slowDoGate = createDeferred()

    try {
      const okRes = await callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({
          content: "Wave 3 human reply @bob#1002",
          replyToId: "msg-1",
          nonce: "w3-human-ok-201",
        }),
      })
      expect(okRes.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      expect(waitUntilMock).toHaveBeenCalled()
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(10)
      expect(budgeted.counters.sqlLog.some((s) => isStandaloneSelectFrom(s, "community_mention"))).toBe(false)
      expect(budgeted.counters.sqlLog.some((s) => isStandaloneSelectFrom(s, "community_category"))).toBe(false)
      expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
    } finally {
      slowDoGate?.resolve()
      slowDoGate = null
      await flushWaitUntil()
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("3C O(1) scaling: GET /schedule/events uses identical O(1) D1 waves & RPCs for N=1 vs N=10 distinct channels", async () => {
    budgeted.reset()
    const res1 = await callApi("/api/community/schedule/events", {
      headers: humanHeaders("tok-sched1"),
    })
    expect(res1.status).toBe(200)
    const body1 = (await res1.json()) as { events: Array<{ sourceMessage: { status: string; ref: string | null } }> }
    expect(body1.events).toHaveLength(1)
    expect(body1.events[0]?.sourceMessage.status).toBe("accessible")
    expect(body1.events[0]?.sourceMessage.ref).toBe("/studio#0042/sched-ch-1#1")
    const waves1 = budgeted.counters.d1Waves
    const rpcs1 = budgeted.counters.d1Rpcs

    budgeted.reset()
    const res10 = await callApi("/api/community/schedule/events", {
      headers: humanHeaders("tok-sched10"),
    })
    expect(res10.status).toBe(200)
    const body10 = (await res10.json()) as { events: Array<{ id: string; sourceMessage: { status: string; ref: string | null } }> }
    expect(body10.events).toHaveLength(10)
    const accessible = body10.events.filter((e) => e.sourceMessage.status === "accessible")
    const inaccessible = body10.events.filter((e) => e.sourceMessage.status === "inaccessible")
    expect(accessible).toHaveLength(9)
    expect(inaccessible).toHaveLength(1)
    expect(inaccessible[0]?.id).toBe("ev-s10-10")
    expect(accessible.some((e) => e.sourceMessage.ref === "/studio#0042/sched-ch-9#1")).toBe(true)

    const waves10 = budgeted.counters.d1Waves
    const rpcs10 = budgeted.counters.d1Rpcs

    expect(waves10).toBe(waves1)
    expect(rpcs10).toBe(rpcs1)
    expect(waves10).toBeLessThanOrEqual(5)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C O(1) scaling: POST /daemon/resync-wakes uses identical O(1) D1 waves for N=1 vs N=10 bots", async () => {
    const latestGenSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-gen'`).get() as { s: number }).s
    sqlite.prepare(`UPDATE account_channel_cursor SET read_seq = ? WHERE channel_id = 'ch-gen'`).run(latestGenSeq)

    budgeted.reset()
    const res1 = await callApi("/api/community/daemon/resync-wakes", {
      method: "POST",
      headers: { authorization: `Bearer ${machine1Bearer}` },
    })
    expect(res1.status).toBe(200)
    const body1 = (await res1.json()) as { attempted: number; markedBotIds: string[] }
    expect(body1.markedBotIds).toEqual(["b-main"])
    const waves1 = budgeted.counters.d1Waves
    const rpcs1 = budgeted.counters.d1Rpcs

    budgeted.reset()
    const res10 = await callApi("/api/community/daemon/resync-wakes", {
      method: "POST",
      headers: { authorization: `Bearer ${machine10Bearer}` },
    })
    expect(res10.status).toBe(200)
    const body10 = (await res10.json()) as { attempted: number; markedBotIds: string[] }
    expect(body10.markedBotIds).toHaveLength(5)
    expect(body10.markedBotIds).toEqual(["b-scale-1", "b-scale-3", "b-scale-5", "b-scale-7", "b-scale-9"])
    const waves10 = budgeted.counters.d1Waves
    const rpcs10 = budgeted.counters.d1Rpcs

    expect(waves10).toBe(waves1)
    expect(rpcs10).toBe(rpcs1)
    expect(waves10).toBeLessThanOrEqual(7)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C coverage: POST /daemon/resync-wakes wakes all+mentions & allowed 1:1 DM unread while suppressing blocked 1:1 DMs", async () => {
    budgeted.reset()
    wsDoCalls = []
    wsDoPayloads = []
    const res = await callApi("/api/community/daemon/resync-wakes", {
      method: "POST",
      headers: { authorization: `Bearer ${machineCovBearer}` },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { attempted: number; markedBotIds: string[] }
    expect(body.attempted).toBe(2)
    expect(body.markedBotIds).toEqual([])
    const wakeForwards = wsDoPayloads.filter((p) => p.url.includes("/forward-agent-wake"))
    expect(wakeForwards).toHaveLength(1)
    expect(wakeForwards[0]!.url).toContain("/forward-agent-wake-batch")
    const wokenBots = wakeForwards
      .flatMap((p) => {
        const parsed = JSON.parse(p.body) as {
          commands?: Array<{ botUserId?: string; agentId?: string }>
          botUserId?: string
          agentId?: string
        }
        const items = Array.isArray(parsed.commands) ? parsed.commands : [parsed]
        return items.map((item) => item.agentId ?? item.botUserId ?? "")
      })
      .sort()
    expect(wokenBots).toEqual(["b-cov-dm-ok", "b-cov-policy"])
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)
  })

  it("3C coverage: GET /schedule/events resolves DM, blocked-DM, server-thread, group-DM-thread, and extra-server fallback refs", async () => {
    budgeted.reset()
    const res = await callApi("/api/community/schedule/events", {
      headers: humanHeaders("tok-schedrefs"),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      events: Array<{ id: string; sourceMessage: { status: string; ref: string | null } }>
    }
    const byId = new Map(body.events.map((e) => [e.id, e.sourceMessage]))
    expect(byId.get("ev-ref-dm-ok")).toEqual(
      expect.objectContaining({ status: "accessible", ref: "/.dm/alice#1001#1" }),
    )
    expect(byId.get("ev-ref-dm-blocked")).toEqual(
      expect.objectContaining({ status: "inaccessible", ref: null }),
    )
    expect(byId.get("ev-ref-srv-thread")).toEqual(
      expect.objectContaining({ status: "accessible", ref: "/studio#0042/general/#1#1" }),
    )
    expect(byId.get("ev-ref-gdm-thread")).toEqual(
      expect.objectContaining({ status: "accessible", ref: "/.group/ch-gdm-sched/#1#1" }),
    )
    expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(6)
    expect(budgeted.counters.maxParallelD1Burst).toBeLessThanOrEqual(6)

    const db = createDb(budgeted.d1)
    const fallbackRefs = await queries.communityBatchReads.resolveChannelRefsBatch(db, "u-alice", [
      {
        id: "ch-thread-null-srv",
        name: null,
        type: "thread",
        serverId: null,
        parentChannelId: "ch-gen",
        parentMessageId: "msg-1",
      },
    ])
    expect(fallbackRefs.get("ch-thread-null-srv")).toBe("/studio#0042/general/#1")

    const dmPeers = await queries.communityDm.listOtherDmAccessMembers(db, "u-sched-refs", ["ch-dm-sched-ok"])
    expect(dmPeers).toEqual([{ channelId: "ch-dm-sched-ok", userId: "u-alice" }])
  })

  it("WAE Wave 2: Desktop human send with localMachineId scopes localWakes via SSOT (0-bot fast path, private/override/unattended exclusions) and defers broadcast", async () => {
    let broadcastGate = createDeferred()
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      wsDoCalls.push(url)
      if (url.includes("/rate-limit/")) {
        return new Response(JSON.stringify({ allowed: true, remaining: 99, resetAt: Date.now() + 60_000 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      await broadcastGate.promise
      wsDoCompleted += 1
      return new Response(JSON.stringify({ delivered: true, attempted: 1, sent: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    // 1) 0-local-bot fast path: machine owned by u-alice with all bots temporarily inactive
    sqlite.prepare(`UPDATE community_bot_binding SET is_active = 0 WHERE machine_id = 'mach-1'`).run()
    try {
      budgeted.reset()
      const emptyRes = await callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", {
          "content-type": "application/json",
          [LOCAL_MACHINE_ID_HEADER]: "mach-1",
        }),
        body: JSON.stringify({ content: "Desktop send with 0 local bots", nonce: "w2-desktop-empty-1" }),
      })
      const emptySyncRpcs = budgeted.counters.d1Rpcs
      const emptySyncWaves = budgeted.counters.d1Waves
      expect(emptyRes.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      const emptyBody = (await emptyRes.json()) as { localWakes?: unknown[] }
      expect(emptyBody.localWakes).toBeUndefined()
      expect(emptySyncRpcs).toBeLessThanOrEqual(7)
      expect(emptySyncWaves).toBeLessThanOrEqual(5)
    } finally {
      sqlite.prepare(`UPDATE community_bot_binding SET is_active = 1 WHERE machine_id = 'mach-1'`).run()
    }

    // 2) Co-located local bots: notification override ('nothing') & private non-member / unattended exclusion
    sqlite.prepare(
      `INSERT OR IGNORE INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
       VALUES ('b-peer', 'mach-1', 'claude', 1, ?)`,
    ).run(oldIso)
    sqlite.prepare(
      `INSERT OR REPLACE INTO community_notification_setting (id, user_id, server_id, channel_id, level)
       VALUES ('ns-w2-mute-bpeer', 'b-peer', NULL, 'ch-gen', 'nothing')`,
    ).run()
    const latestGenSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-gen'`).get() as { s: number }).s
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES ('b-main', 'ch-gen', 0, 0, ?, NULL, ?, 0, 0),
              ('b-peer', 'ch-gen', 0, 0, ?, NULL, ?, 0, 0)`,
    ).run(latestGenSeq, oldIso, latestGenSeq, oldIso)
    try {
      budgeted.reset()
      wsDoCompleted = 0
      const wakeRes = await callApi("/api/community/channels/ch-gen/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", {
          "content-type": "application/json",
          [LOCAL_MACHINE_ID_HEADER]: "mach-1",
        }),
        body: JSON.stringify({ content: "Desktop send with local bots", nonce: "w2-desktop-local-1" }),
      })
      const wakeSyncRpcs = budgeted.counters.d1Rpcs
      const wakeSyncWaves = budgeted.counters.d1Waves
      expect(wakeRes.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      const wakeBody = (await wakeRes.json()) as { localWakes?: Array<{ agentId: string }> }
      const wokenIds = (wakeBody.localWakes ?? []).map((w) => w.agentId)
      expect(wokenIds).toContain("b-main")
      expect(wokenIds).not.toContain("b-peer")
      expect(wakeSyncRpcs).toBeLessThanOrEqual(8)
      expect(wakeSyncWaves).toBeLessThanOrEqual(6)

      // 3) Private channel: b-peer has NO access -> excluded from localWakes; b-main has access -> included
      sqlite.prepare(
        `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-w2-priv-bmain', 'ch-priv', 'b-main', 'access', 'added', ?, 0)`,
      ).run(oldIso)
      const latestPrivSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-priv'`).get() as { s: number }).s
      sqlite.prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES ('b-main', 'ch-priv', 0, 0, ?, NULL, ?, 0, 0),
                ('b-peer', 'ch-priv', 0, 0, ?, NULL, ?, 0, 0)`,
      ).run(latestPrivSeq, oldIso, latestPrivSeq, oldIso)
      budgeted.reset()
      wsDoCompleted = 0
      const privRes = await callApi("/api/community/channels/ch-priv/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", {
          "content-type": "application/json",
          [LOCAL_MACHINE_ID_HEADER]: "mach-1",
        }),
        body: JSON.stringify({ content: "Private desktop ping", nonce: "w2-desktop-priv-1" }),
      })
      const privSyncRpcs = budgeted.counters.d1Rpcs
      const privSyncWaves = budgeted.counters.d1Waves
      expect(privRes.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      const privBody = (await privRes.json()) as { localWakes?: Array<{ agentId: string }> }
      const privWokenIds = (privBody.localWakes ?? []).map((w) => w.agentId)
      expect(privWokenIds).toEqual(["b-main"])
      expect(privSyncRpcs).toBeLessThanOrEqual(8)
      expect(privSyncWaves).toBeLessThanOrEqual(6)

      // 4) Side thread: only participating ('notify') local bot is woken; non-participating b-peer is excluded
      broadcastGate.resolve()
      await flushWaitUntil()
      const threadGate = createDeferred()
      broadcastGate = threadGate
      sqlite.prepare(
        `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
         VALUES ('cm-w2-th-bmain', 'ch-thread-1', 'b-main', 'notify', 'spoke', ?, 0)`,
      ).run(oldIso)
      const latestThreadSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-thread-1'`).get() as { s: number }).s
      sqlite.prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES ('b-main', 'ch-thread-1', 1, 0, ?, NULL, ?, 0, 0),
                ('b-peer', 'ch-thread-1', 0, 0, ?, NULL, ?, 0, 0)`,
      ).run(latestThreadSeq, oldIso, latestThreadSeq, oldIso)
      budgeted.reset()
      wsDoCompleted = 0
      const threadRes = await callApi("/api/community/channels/ch-thread-1/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", {
          "content-type": "application/json",
          [LOCAL_MACHINE_ID_HEADER]: "mach-1",
        }),
        body: JSON.stringify({ content: "Thread desktop ping", nonce: "w2-desktop-thread-1" }),
      })
      const threadSyncRpcs = budgeted.counters.d1Rpcs
      const threadSyncWaves = budgeted.counters.d1Waves
      expect(threadRes.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      const threadBody = (await threadRes.json()) as { localWakes?: Array<{ agentId: string }> }
      expect((threadBody.localWakes ?? []).map((w) => w.agentId)).toEqual(["b-main"])
      expect(threadSyncRpcs).toBeLessThanOrEqual(16)
      expect(threadSyncWaves).toBeLessThanOrEqual(10)
    } finally {
      broadcastGate.resolve()
      await flushWaitUntil()
      sqlite.prepare(`DELETE FROM community_notification_setting WHERE id = 'ns-w2-mute-bpeer'`).run()
      sqlite.prepare(`DELETE FROM community_channel_member WHERE id IN ('cm-w2-priv-bmain', 'cm-w2-th-bmain')`).run()
      sqlite.prepare(`DELETE FROM community_bot_binding WHERE user_id = 'b-peer'`).run()
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("WAE Wave 2: handleBotSend preserves idempotent nonce replay even when hasUnread === true while skipping preflight on aligned non-reply sends", async () => {
    const startSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-gen'`).get() as { s: number }).s
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES ('b-main', 'ch-gen', 0, 0, ?, NULL, ?, 0, 0)`,
    ).run(startSeq, oldIso)

    budgeted.reset()
    const first = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        content: { text: "Aligned bot message without preflight" },
        seenUpToSeq: startSeq,
        nonce: "w2-bot-replay-unread-nonce",
      }),
    })
    const firstSyncWaves = budgeted.counters.d1Waves
    const firstSyncRpcs = budgeted.counters.d1Rpcs
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as { state: string; message: { id: string; seq: string } }
    expect(firstBody.state).toBe("sent")
    expect(firstSyncRpcs).toBeLessThanOrEqual(5)
    expect(firstSyncWaves).toBeLessThanOrEqual(5)
    await flushWaitUntil()

    // Another user posts a newer message so b-main now has hasUnread === true
    const humanFollowup = await callApi("/api/community/channels/ch-gen/messages", {
      method: "POST",
      headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
      body: JSON.stringify({ content: "Newer human message creating unread", nonce: "w2-human-unread-1" }),
    })
    expect(humanFollowup.status).toBe(201)
    await flushWaitUntil()

    // Retrying the exact same nonce MUST return idempotent replay (state: "sent", deduped: true), NOT blocked: unaligned
    const retry = await callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${botBearer}`, "content-type": "application/json" },
      body: JSON.stringify({
        channel: "/studio#0042/general",
        content: { text: "Aligned bot message without preflight" },
        seenUpToSeq: startSeq,
        nonce: "w2-bot-replay-unread-nonce",
      }),
    })
    expect(retry.status).toBe(200)
    const retryBody = (await retry.json()) as { state: string; deduped?: boolean; message?: { seq: string } }
    expect(retryBody.state).toBe("sent")
    expect(retryBody.deduped).toBe(true)
    expect(retryBody.message?.seq).toBe(firstBody.message.seq)
  })

  it("WAE Wave 2: conversation.load & entry=1 collapse reply-target profiles (preserving Hide My Bots), thread refs, and read_pointer anchor (including missing fallback)", async () => {
    // Seed a hidden bot (owner u-bob has hide_my_bots=1 in srv-1) who authored an older reply target,
    // plus a newer message linking a thread ref (/studio#0042/general/#1) and replying to that hidden bot.
    sqlite.prepare(
      `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-1' AND user_id = 'u-bob'`,
    ).run()
    const replyTargetSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-gen'`).get() as { s: number }).s + 1
    const baseMs = Date.now() + 60_000
    sqlite.prepare(
      `INSERT INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
       VALUES ('msg-w2-hidden-bot', 'ch-gen', 'b-scale-1', 'Old hidden bot message', 'default', NULL, NULL, NULL, ?, ?),
              ('msg-w2-reply-ref', 'ch-gen', 'u-alice', 'See /studio#0042/general/#1', 'default', NULL, 'msg-w2-hidden-bot', NULL, ?, ?)`,
    ).run(new Date(baseMs).toISOString(), replyTargetSeq, new Date(baseMs + 1000).toISOString(), replyTargetSeq + 1)
    sqlite.prepare(`UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = 'ch-gen'`).run(
      replyTargetSeq + 1,
      replyTargetSeq + 1,
    )

    const threadRefSpy = vi.spyOn(queries.communityBatchRefReads, "batchResolveThreadChannelsByRootSeqs")
    try {
      // 1) conversation.load (limit=1 so msg-w2-hidden-bot is ONLY a reply target, not in page items!)
      budgeted.reset()
      const loadRes = await callApi("/api/community/channels/ch-gen/messages?limit=1&includeRefs=1", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }),
      })
      expect(loadRes.status).toBe(200)
      const loadBody = (await loadRes.json()) as {
        messages: Array<{ id: string; replyToId: string | null }>
        profiles: Array<{ id: string; kind: string }>
        refs?: { resolvedRefs: Array<{ ref: string; status: string; channelId?: string }> }
      }
      expect(loadBody.messages.map((m) => m.id)).toEqual(["msg-w2-reply-ref"])
      const replyAuthorProfile = loadBody.profiles.find((p) => p.id === "b-scale-1")
      expect(replyAuthorProfile).toBeDefined()
      expect(replyAuthorProfile?.kind).toBe("human")
      expect(loadBody.refs?.resolvedRefs).toContainEqual(
        expect.objectContaining({ ref: "/studio#0042/general/#1", status: "ready", channelId: "ch-thread-1" }),
      )
      expect(threadRefSpy).not.toHaveBeenCalled()
      expect(budgeted.counters.d1Rpcs).toBe(5)
      expect(budgeted.counters.d1Batches).toBe(2)
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)

      // 1a) POST /messages replying to a hidden bot collapses reply media + reply author profile into 1 post-write batch wave while preserving Hide My Bots
      const replyProfilesSpy = vi.spyOn(queries.communityUserProfile, "getResourceProfiles")
      budgeted.reset()
      try {
        const replySendRes = await callApi("/api/community/channels/ch-gen/messages", {
          method: "POST",
          headers: humanHeaders("tok-alice", { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }),
          body: JSON.stringify({ content: "Reply to hidden bot", replyToId: "msg-w2-hidden-bot", nonce: "nonce-w2-reply-collapse" }),
        })
        expect(replySendRes.status).toBe(201)
        const replySendBody = (await replySendRes.json()) as {
          message: { id: string; replyToId: string | null }
          relatedMessages: Array<{ id: string }>
          profiles: Array<{ id: string; kind: string }>
        }
        expect(replySendBody.message.replyToId).toBe("msg-w2-hidden-bot")
        expect(replySendBody.relatedMessages.map((m) => m.id)).toEqual(["msg-w2-hidden-bot"])
        expect(replySendBody.profiles.find((p) => p.id === "b-scale-1")?.kind).toBe("human")
        expect(replyProfilesSpy).not.toHaveBeenCalled()
        expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(8)
        sqlite.prepare(`DELETE FROM community_message WHERE id = ?`).run(replySendBody.message.id)
      } finally {
        replyProfilesSpy.mockRestore()
      }

      // 1b) Visible server bot (hide_my_bots = 0) appearing ONLY as a reply target MUST remain kind === "bot" (P1-1)
      sqlite.prepare(
        `UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv-1' AND user_id = 'u-bob'`,
      ).run()
      const visibleBotRes = await callApi("/api/community/channels/ch-gen/messages?limit=1", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }),
      })
      expect(visibleBotRes.status).toBe(200)
      const visibleBotBody = (await visibleBotRes.json()) as {
        profiles: Array<{ id: string; kind: string; ownerUserId?: string | null }>
      }
      expect(visibleBotBody.profiles.find((p) => p.id === "b-scale-1")).toMatchObject({
        id: "b-scale-1",
        kind: "bot",
        ownerUserId: "u-bob",
      })
      sqlite.prepare(
        `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-1' AND user_id = 'u-bob'`,
      ).run()

      // 1c) Non-server channel (serverId == null, group_dm) reply target folds reply author profile cleanly
      const gdmSeq = (sqlite.prepare(`SELECT COALESCE(last_seq, 0) AS s FROM community_channel WHERE id = 'ch-gdm-sched'`).get() as { s: number }).s + 1
      sqlite.prepare(
        `INSERT INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
         VALUES ('msg-w2-gdm-root', 'ch-gdm-sched', 'b-main', 'Group root', 'default', NULL, NULL, NULL, ?, ?),
                ('msg-w2-gdm-reply', 'ch-gdm-sched', 'u-alice', 'Group reply', 'default', NULL, 'msg-w2-gdm-root', NULL, ?, ?)`,
      ).run(new Date(baseMs).toISOString(), gdmSeq, new Date(baseMs + 1000).toISOString(), gdmSeq + 1)
      sqlite.prepare(`UPDATE community_channel SET last_seq = ?, last_visible_seq = ? WHERE id = 'ch-gdm-sched'`).run(gdmSeq + 1, gdmSeq + 1)
      const gdmLoadRes = await callApi("/api/community/channels/ch-gdm-sched/messages?limit=1", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }),
      })
      expect(gdmLoadRes.status).toBe(200)
      const gdmLoadBody = (await gdmLoadRes.json()) as { profiles: Array<{ id: string }> }
      expect(gdmLoadBody.profiles.some((p) => p.id === "b-main")).toBe(true)
      sqlite.prepare(`DELETE FROM community_message WHERE id IN ('msg-w2-gdm-root', 'msg-w2-gdm-reply')`).run()

      // 2) entry=1 read_pointer mode with valid readMessageId -> skips getMessageInScope & overlaps refs
      sqlite.prepare(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES ('u-alice', 'ch-gen', 0, 0, ?, 'msg-w2-reply-ref', ?, 0, 1)`,
      ).run(replyTargetSeq + 1, oldIso)
      budgeted.reset()
      const entryValidRes = await callApi("/api/community/channels/ch-gen/messages?entry=1&includeRefs=1&limit=10", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }),
      })
      expect(entryValidRes.status).toBe(200)
      const entryValidBody = (await entryValidRes.json()) as {
        selection: { reason: string; anchorMessageId: string | null }
        refs?: { resolvedRefs: Array<{ ref: string; status: string }> }
      }
      expect(entryValidBody.selection).toEqual({ reason: "read_pointer", anchorMessageId: "msg-w2-reply-ref" })
      expect(entryValidBody.refs?.resolvedRefs).toContainEqual(
        expect.objectContaining({ ref: "/studio#0042/general/#1", status: "ready" }),
      )
      expect(threadRefSpy).not.toHaveBeenCalled()
      expect(budgeted.counters.d1Waves).toBeLessThanOrEqual(5)

      // 3) entry=1 read_pointer mode with deleted/missing readMessageId -> falls back gracefully
      sqlite.prepare(
        `UPDATE account_channel_cursor SET read_message_id = 'msg-does-not-exist' WHERE account_id = 'u-alice' AND channel_id = 'ch-gen'`,
      ).run()
      budgeted.reset()
      const entryMissingRes = await callApi("/api/community/channels/ch-gen/messages?entry=1&limit=10", {
        headers: humanHeaders("tok-alice", { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) }),
      })
      expect(entryMissingRes.status).toBe(200)
      const entryMissingBody = (await entryMissingRes.json()) as {
        selection: { reason: string; anchorMessageId: string | null }
        messages: Array<{ id: string }>
      }
      expect(entryMissingBody.selection).toEqual({ reason: "read_pointer_missing", anchorMessageId: null })
      expect(entryMissingBody.messages.some((m) => m.id === "msg-w2-reply-ref")).toBe(true)
    } finally {
      threadRefSpy.mockRestore()
      sqlite.prepare(`DELETE FROM community_message WHERE id IN ('msg-w2-hidden-bot', 'msg-w2-reply-ref')`).run()
      sqlite.prepare(`UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv-1' AND user_id = 'u-bob'`).run()
    }
  })

  it("WAE Wave 2: POST /api/work/threads/:id/send joins machine status, reuses authorProfile, and defers broadcastWorkThreadUpdated to waitUntil", async () => {
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
       VALUES ('wt-w2-1', NULL, NULL, 'W2 Work Thread', 'work_thread', '', 0, NULL, 'u-alice', 0, 0, NULL, NULL, ?, 'everyone', 'write')`,
    ).run(oldIso)
    sqlite.prepare(
      `INSERT INTO work_project (id, owner_user_id, name, machine_id, cwd, created_at, updated_at)
       VALUES ('wp-w2-1', 'u-alice', 'W2 Project', 'mach-1', '/tmp/w2', ?, ?)`,
    ).run(oldIso, oldIso)
    sqlite.prepare(
      `INSERT INTO work_thread_meta (channel_id, project_id, owner_user_id, machine_id, cwd, runtime, status, created_at, updated_at)
       VALUES ('wt-w2-1', 'wp-w2-1', 'u-alice', 'mach-1', '/tmp/w2', 'claude', 'idle', ?, ?)`,
    ).run(oldIso, oldIso)

    const getUserSelfSpy = vi.spyOn(queries.user, "getUserSelf")
    let broadcastGate = createDeferred()
    let failNextDispatch = false
    const workBroadcastStatuses: string[] = []
    ;(env.WS_DO_WORKER.fetch as ReturnType<typeof vi.fn>).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      wsDoCalls.push(url)
      const bodyStr = typeof init?.body === "string" ? init.body : ""
      if (url.includes("/work/command")) {
        if (failNextDispatch) {
          return new Response(JSON.stringify({ ok: true, sent: 0 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        return new Response(JSON.stringify({ ok: true, sent: 1 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (bodyStr.includes(WS_EVENTS.WORK_THREAD_UPDATED)) {
        try {
          const parsed = JSON.parse(bodyStr) as {
            thread?: { status?: string }
            message?: { thread?: { status?: string } }
            event?: { thread?: { status?: string } }
            payload?: { thread?: { status?: string } }
          }
          const st = parsed.thread?.status ?? parsed.message?.thread?.status ?? parsed.event?.thread?.status ?? parsed.payload?.thread?.status
          if (st) workBroadcastStatuses.push(st)
        } catch {
          // ignore
        }
      }
      await broadcastGate.promise
      wsDoCompleted += 1
      return new Response(JSON.stringify({ ok: true, delivered: true, sent: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })

    try {
      // 1) Offline machine -> 409 via joined machine status
      sqlite.prepare(`UPDATE community_machine SET status = 'offline' WHERE id = 'mach-1'`).run()
      const offlineRes = await callApi("/api/work/threads/wt-w2-1/send", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Run check" }),
      })
      expect(offlineRes.status).toBe(409)

      // 2) Dispatch failure (sent: 0) -> MUST NOT broadcast "running", ONLY broadcasts "failed" (P1-3)
      sqlite.prepare(`UPDATE community_machine SET status = 'online' WHERE id = 'mach-1'`).run()
      failNextDispatch = true
      workBroadcastStatuses.length = 0
      broadcastGate.resolve()
      const failRes = await callApi("/api/work/threads/wt-w2-1/send", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Trigger dispatch failure" }),
      })
      await flushWaitUntil()
      expect(failRes.status).toBe(409)
      expect(workBroadcastStatuses).not.toContain("running")
      expect(workBroadcastStatuses).toContain("failed")
      failNextDispatch = false

      // 3) Online machine -> 201 before slow broadcast resolves, 0 getUserSelf calls, tightened D1 wave count
      broadcastGate = createDeferred()
      budgeted.reset()
      wsDoCompleted = 0
      const okRes = await callApi("/api/work/threads/wt-w2-1/send", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Run work turn" }),
      })
      const okSyncWaves = budgeted.counters.d1Waves
      expect(okRes.status).toBe(201)
      expect(wsDoCompleted).toBe(0)
      expect(getUserSelfSpy).not.toHaveBeenCalled()
      expect(okSyncWaves).toBeLessThanOrEqual(7)
      broadcastGate.resolve()
      await flushWaitUntil()

      // 4) Steer while running + queue fallback when idle (not_busy)
      const steerRes = await callApi("/api/work/threads/wt-w2-1/send", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Steer mid-turn", mode: "steer" }),
      })
      expect(steerRes.status).toBe(201)
      sqlite.prepare(`UPDATE work_thread_meta SET status = 'idle', active_turn_id = NULL WHERE channel_id = 'wt-w2-1'`).run()
      const queueNotBusyRes = await callApi("/api/work/threads/wt-w2-1/send", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({ content: "Queue after idle", mode: "queue" }),
      })
      expect(queueNotBusyRes.status).toBe(201)
      await flushWaitUntil()
    } finally {
      broadcastGate.resolve()
      await flushWaitUntil()
      getUserSelfSpy.mockRestore()
      sqlite.prepare(`UPDATE community_machine SET status = 'online' WHERE id = 'mach-1'`).run()
      sqlite.prepare(`DELETE FROM work_thread_meta WHERE channel_id = 'wt-w2-1'`).run()
      sqlite.prepare(`DELETE FROM work_project WHERE id = 'wp-w2-1'`).run()
      sqlite.prepare(`DELETE FROM community_channel WHERE id = 'wt-w2-1'`).run()
    }
    expect(wsDoCompleted).toBeGreaterThanOrEqual(1)
  })

  it("WAE Wave 2: scheduleDeferredBroadcast runs directly when executionCtx is undefined, and buildLocalMachineWakeCommands handles system/dm/group_dm fast paths", async () => {
    // 1) scheduleDeferredBroadcast without executionCtx awaits broadcast directly (P1-4)
    let directRan = false
    await scheduleDeferredBroadcast(undefined, "msg-no-ctx", async () => {
      directRan = true
    })
    expect(directRan).toBe(true)

    const db = createDb(budgeted.d1)
    const baseMsg = {
      id: "msg-fast-1",
      channelId: "ch-gdm-sched",
      authorId: "u-alice",
      content: "hello",
      type: "system",
      mentionType: null,
      replyToId: null,
      embeds: undefined,
      createdAt: nowIso,
      deletedAt: null,
      seq: 1,
      clientNonce: null,
      authorName: "Alice",
      authorImage: null,
      authorAvatarVersion: 0,
      authorOwnerUserId: null,
      authorEmail: "alice@example.com",
    }
    const baseChannel = {
      id: "ch-gdm-sched",
      serverId: null,
      categoryId: null,
      name: "Sched Group",
      type: "group_dm",
      topic: "",
      position: 0,
      parentChannelId: null,
      creatorId: "u-alice",
      messageCount: 1,
      archived: false,
      parentMessageId: null,
      lastMessageAt: nowIso,
      createdAt: oldIso,
      postingPolicy: "everyone",
      botDefaultPermission: "write",
      defaultNotificationLevel: "all",
      lastSeq: 1,
      lastVisibleSeq: 1,
      defaultThreadAutoArchiveMinutes: null,
      isSystem: false,
    }
    // 2) System message short-circuits immediately with 0 queries
    expect(
      await buildLocalMachineWakeCommands(db, "msg-fast-1", "mach-1", {
        candidateBotIds: ["b-main"],
        message: baseMsg,
        channel: baseChannel,
        attentionIds: [],
      }),
    ).toEqual([])

    // 3) DM fast path filters out non-dmOtherUserId bots with 0 queries
    expect(
      await buildLocalMachineWakeCommands(db, "msg-fast-1", "mach-1", {
        candidateBotIds: ["b-main"],
        message: { ...baseMsg, type: "default", channelId: "ch-dm-1" },
        channel: { ...baseChannel, id: "ch-dm-1", type: "dm" },
        dmOtherUserId: "u-bob",
        attentionIds: [],
      }),
    ).toEqual([])

    // 4) group_dm auto-formats canonical ref without channelRef passed
    sqlite.prepare(
      `INSERT OR IGNORE INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
       VALUES ('cm-gdm-bmain', 'ch-gdm-sched', 'b-main', 'access', 'added', ?, 0)`,
    ).run(oldIso)
    sqlite.prepare(
      `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
       VALUES ('b-main', 'ch-gdm-sched', 0, 0, 0, NULL, ?, 1, 0)`,
    ).run(oldIso)
    try {
      const gdmWakes = await buildLocalMachineWakeCommands(db, "msg-gdm-root", "mach-1", {
        candidateBotIds: ["b-main"],
        message: { ...baseMsg, id: "msg-gdm-root", type: "default", channelId: "ch-gdm-sched", seq: 1 },
        channel: baseChannel,
        attentionIds: [],
      })
      expect(gdmWakes).toHaveLength(1)
      expect(JSON.stringify(gdmWakes[0])).toContain("/.group/ch-gdm-sched")
    } finally {
      sqlite.prepare(`DELETE FROM community_channel_member WHERE id = 'cm-gdm-bmain'`).run()
    }
  })

  it("WAE Wave 3: forum single-RTT create returns thread + initialReply with 0 getThreadChannelByParentMessage read-backs, idempotent replay, and partial-failure fallback", async () => {
    sqlite.prepare(
      `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
       VALUES ('ch-forum-w3', 'srv-1', NULL, 'ideas', 'forum', '', 9, NULL, 'u-alice', 0, 0, NULL, NULL, ?, 'everyone', 'write')`,
    ).run(oldIso)

    const threadLookupSpy = vi.spyOn(queries.communityChannel, "getThreadChannelByParentMessage")
    const createdThreadIds: string[] = []
    try {
      // 1) Fresh single-RTT forum post create (opener + thread + initialReply in 1 HTTP POST, 0 thread read-backs!)
      budgeted.reset()
      const res = await callApi("/api/community/channels/ch-forum-w3/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({
          content: "Launch checklist",
          nonce: "w3-forum-1:opener",
          initialReply: {
            content: "First post body",
            nonce: "w3-forum-1:reply",
          },
        }),
      })
      const createSyncWaves = budgeted.counters.d1Waves
      const createSyncRpcs = budgeted.counters.d1Rpcs
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        message: { id: string; content: string }
        threadId: string
        thread?: { id: string; parentChannelId: string; parentMessageId: string; messageCount: number; lastMessageAt: string | null }
        initialReply?: { message: { id: string; channelId: string; seq: number; content: string; createdAt: string }; profiles: Array<{ id: string }>; deduped: boolean }
      }
      createdThreadIds.push(body.threadId)
      expect(body.thread).toMatchObject({
        id: body.threadId,
        parentChannelId: "ch-forum-w3",
        parentMessageId: body.message.id,
        messageCount: 1,
      })
      expect(body.initialReply?.message).toMatchObject({
        channelId: body.threadId,
        seq: 1,
        content: "First post body",
      })
      expect(body.initialReply?.deduped).toBe(false)
      expect(body.initialReply?.profiles.some((p) => p.id === "u-alice")).toBe(true)
      expect(body.thread?.lastMessageAt).toBe(body.initialReply?.message.createdAt)
      expect(threadLookupSpy).not.toHaveBeenCalled()
      expect(createSyncWaves).toBeLessThanOrEqual(7)
      expect(createSyncRpcs).toBeLessThanOrEqual(10)
      await flushWaitUntil()

      // 2) Idempotent retry deduplicates both opener and initialReply cleanly without regressing newer thread.lastMessageAt
      const newerActivityAt = "2099-01-01T00:00:00.000Z"
      sqlite.prepare(`UPDATE community_channel SET last_message_at = ? WHERE id = ?`).run(newerActivityAt, body.threadId)
      const replayRes = await callApi("/api/community/channels/ch-forum-w3/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({
          content: "Launch checklist",
          nonce: "w3-forum-1:opener",
          initialReply: {
            content: "First post body",
            nonce: "w3-forum-1:reply",
          },
        }),
      })
      expect(replayRes.status).toBe(200)
      const replayBody = (await replayRes.json()) as typeof body & { deduped: boolean }
      expect(replayBody.deduped).toBe(true)
      expect(replayBody.threadId).toBe(body.threadId)
      expect(replayBody.thread?.lastMessageAt).toBe(newerActivityAt)
      expect(replayBody.initialReply?.deduped).toBe(true)
      expect(replayBody.initialReply?.message.id).toBe(body.initialReply?.message.id)

      // 3) Partial initialReply failure (missing attachment) still returns 201 + thread without initialReply so client falls back
      const partialRes = await callApi("/api/community/channels/ch-forum-w3/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({
          content: "Partial post",
          nonce: "w3-forum-partial:opener",
          initialReply: {
            content: "Body with bad attachment",
            attachments: ["att-does-not-exist"],
            nonce: "w3-forum-partial:reply",
          },
        }),
      })
      expect(partialRes.status).toBe(201)
      const partialBody = (await partialRes.json()) as typeof body
      createdThreadIds.push(partialBody.threadId)
      expect(partialBody.thread).toMatchObject({
        id: partialBody.threadId,
        parentChannelId: "ch-forum-w3",
        messageCount: 0,
      })
      expect(partialBody.initialReply).toBeUndefined()
      await flushWaitUntil()

      // 4) Invalid srv: nonce on initialReply rejected with 400 before creating opener
      const badNonceRes = await callApi("/api/community/channels/ch-forum-w3/messages", {
        method: "POST",
        headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
        body: JSON.stringify({
          content: "Bad reply nonce",
          nonce: "w3-forum-bad:opener",
          initialReply: { content: "body", nonce: "srv:reserved" },
        }),
      })
      expect(badNonceRes.status).toBe(400)

      // 5) Desktop local bot @mentioned in initialReply surfaces in top-level body.localWakes (with canonical thread ref)
      const noticeChannelSpy = vi.spyOn(queries.communityAgentInbox, "resolveUnreadNoticeChannel")
      try {
        const wakeRes = await callApi("/api/community/channels/ch-forum-w3/messages", {
          method: "POST",
          headers: humanHeaders("tok-alice", {
            "content-type": "application/json",
            [LOCAL_MACHINE_ID_HEADER]: "mach-1",
          }),
          body: JSON.stringify({
            content: "Review request",
            nonce: "w3-forum-wake:opener",
            initialReply: {
              content: "Please check this @mainbot#2001",
              nonce: "w3-forum-wake:reply",
            },
          }),
        })
        expect(wakeRes.status).toBe(201)
        const wakeBody = (await wakeRes.json()) as typeof body & {
          message: { id: string; seq: number }
          localWakes?: Array<{ agentId: string; unreadNotice: { channel: string; channelId?: string; latestSeq: number } }>
          initialReply?: Record<string, unknown>
        }
        createdThreadIds.push(wakeBody.threadId)
        expect(wakeBody.initialReply).toBeDefined()
        expect("localWakes" in (wakeBody.initialReply ?? {})).toBe(false)
        const replyWake = (wakeBody.localWakes ?? []).find(
          (w) => w.agentId === "b-main" && w.unreadNotice.channelId === wakeBody.threadId,
        )
        expect(replyWake).toBeDefined()
        expect(replyWake?.unreadNotice.channel).toBe(`/studio#0042/ideas/#${wakeBody.message.seq}`)
        expect(replyWake?.unreadNotice.latestSeq).toBe(1)
        expect(
          noticeChannelSpy.mock.calls.filter((call) => call[1]?.channelId === wakeBody.threadId),
        ).toHaveLength(0)
        await flushWaitUntil()
      } finally {
        noticeChannelSpy.mockRestore()
      }

      // 6) Thrown error during initialReply degrades to 201 + thread (omitting initialReply) AND still broadcasts opener
      const origCreateMessage = queries.communityMessage.createMessage
      let createMessageCallCount = 0
      const createMsgSpy = vi.spyOn(queries.communityMessage, "createMessage").mockImplementation((...args) => {
        createMessageCallCount += 1
        if (createMessageCallCount === 2) {
          return Promise.reject(new Error("simulated D1 timeout during initialReply"))
        }
        return origCreateMessage(...args)
      })
      const broadcastCallsBefore = wsDoCompleted
      try {
        const thrownRes = await callApi("/api/community/channels/ch-forum-w3/messages", {
          method: "POST",
          headers: humanHeaders("tok-alice", { "content-type": "application/json" }),
          body: JSON.stringify({
            content: "Opener survives reply throw",
            nonce: "w3-forum-throw:opener",
            initialReply: {
              content: "Will throw on insert",
              nonce: "w3-forum-throw:reply",
            },
          }),
        })
        expect(thrownRes.status).toBe(201)
        const thrownBody = (await thrownRes.json()) as typeof body
        createdThreadIds.push(thrownBody.threadId)
        expect(thrownBody.thread).toMatchObject({
          id: thrownBody.threadId,
          parentChannelId: "ch-forum-w3",
          messageCount: 0,
        })
        expect(thrownBody.initialReply).toBeUndefined()
        await flushWaitUntil()
        expect(wsDoCompleted).toBeGreaterThan(broadcastCallsBefore)
      } finally {
        createMsgSpy.mockRestore()
      }
    } finally {
      threadLookupSpy.mockRestore()
      for (const tid of createdThreadIds) {
        sqlite.prepare(`DELETE FROM community_message WHERE channel_id = ?`).run(tid)
        sqlite.prepare(`DELETE FROM community_channel_member WHERE channel_id = ?`).run(tid)
        sqlite.prepare(`DELETE FROM account_channel_cursor WHERE channel_id = ?`).run(tid)
        sqlite.prepare(`DELETE FROM community_channel WHERE id = ?`).run(tid)
      }
      sqlite.prepare(`DELETE FROM community_message WHERE channel_id = 'ch-forum-w3'`).run()
      sqlite.prepare(`DELETE FROM community_channel WHERE id = 'ch-forum-w3'`).run()
    }
  })

  it("WAE Wave 3: bot POST /channels/resolve/attachments?target=... collapses target authz to single resolveMessageTarget wave while preserving 403/404", async () => {
    const prevBucket = env.COMMUNITY_MEDIA
    const storedObjects = new Map<string, { size: number; sha256: Uint8Array }>()
    env.COMMUNITY_MEDIA = {
      put: vi.fn(async (key: string, body: unknown, opts?: { sha256?: string }) => {
        const size = body instanceof Blob ? body.size : body instanceof Uint8Array ? body.byteLength : 0
        const sha256 = Buffer.from(opts?.sha256 ?? "", "hex")
        storedObjects.set(key, { size, sha256 })
        return { key, size, checksums: { sha256 } }
      }),
      head: vi.fn(async (key: string) => {
        const item = storedObjects.get(key)
        return item ? { key, size: item.size, checksums: { sha256: item.sha256 } } : null
      }),
    } as unknown as R2Bucket

    try {
      const form = new FormData()
      form.append("file", new File(["hello attachment"], "note.txt", { type: "text/plain" }))
      budgeted.reset()
      const res = await callApi("/api/community/channels/resolve/attachments?target=%2Fstudio%230042%2Fgeneral", {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}` },
        body: form,
      })
      const uploadWaves = budgeted.counters.d1Waves
      const uploadRpcs = budgeted.counters.d1Rpcs
      expect(res.status).toBe(200)
      const body = (await res.json()) as { id: string; filename: string }
      expect(body.id).toBeTruthy()
      expect(body.filename).toBe("note.txt")
      expect(uploadWaves).toBeLessThanOrEqual(4)
      expect(uploadRpcs).toBeLessThanOrEqual(4)
      sqlite.prepare(`DELETE FROM community_attachment WHERE id = ?`).run(body.id)

      // Forbidden private channel target returns 404 (not leaked)
      const formDenied = new FormData()
      formDenied.append("file", new File(["nope"], "nope.txt", { type: "text/plain" }))
      const deniedRes = await callApi("/api/community/channels/resolve/attachments?target=%2Fstudio%230042%2Fsecret", {
        method: "POST",
        headers: { authorization: `Bearer ${botBearer}` },
        body: formDenied,
      })
      expect(deniedRes.status).toBe(404)

      // Read-only bot channel target returns 403 "This channel is read-only"
      sqlite.prepare(
        `UPDATE community_server_member SET hide_my_bots = 0 WHERE server_id = 'srv-1' AND user_id = 'u-alice'`,
      ).run()
      sqlite.prepare(
        `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission)
         VALUES ('ch-readonly-bot', 'srv-1', 'cat-pub', 'announcements-ro', 'text', '', 99, NULL, 'u-alice', 0, 0, NULL, NULL, ?, 'everyone', 'read')`,
      ).run(oldIso)
      try {
        const formRo = new FormData()
        formRo.append("file", new File(["nope"], "ro.txt", { type: "text/plain" }))
        const roRes = await callApi("/api/community/channels/resolve/attachments?target=%2Fstudio%230042%2Fannouncements-ro", {
          method: "POST",
          headers: { authorization: `Bearer ${botBearer}` },
          body: formRo,
        })
        expect(roRes.status).toBe(403)
        expect(await roRes.json()).toEqual({ error: "This channel is read-only" })
      } finally {
        sqlite.prepare(`DELETE FROM community_channel WHERE id = 'ch-readonly-bot'`).run()
        sqlite.prepare(
          `UPDATE community_server_member SET hide_my_bots = 1 WHERE server_id = 'srv-1' AND user_id = 'u-alice'`,
        ).run()
      }
    } finally {
      env.COMMUNITY_MEDIA = prevBucket
    }
  })
})
