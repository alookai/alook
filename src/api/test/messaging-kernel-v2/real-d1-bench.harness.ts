import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { signBetterAuthSessionCookie } from "../../../shared/test/helpers/budget-d1"
import { app } from "../../src/app"
import type { ApiEnv } from "../../src/types"

const BENCH_SECRET = "messaging-kernel-v2-real-d1-secret"
const ORIGIN = "http://localhost:3000"
const BASE_ISO = "2026-06-01T00:00:00.000Z"
const FUTURE_ISO = "2027-06-01T00:00:00.000Z"
const READ_ONLY_RAW_RE = /^\s*(?:SELECT|WITH\b)/i
const MUTATION_WORD_RE = /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i

export interface RealD1Meta {
  runtime: "miniflare-workerd"
  migrationCount: number
  latestMigration: string | null
  triggerCount: number
  hasStatTables: boolean
}

export interface RealD1QueryHotspot {
  phase: "sync" | "bg"
  count: number
  rowsRead: number
  rowsWritten: number
  sql: string
}

export interface RealD1SampleMetrics {
  status: number
  payloadBytes: number
  syncWallMs: number
  totalWallMs: number
  syncWaves: number
  bgWaves: number
  totalWaves: number
  syncSql: number
  bgSql: number
  totalSql: number
  syncBatches: number
  totalBatches: number
  syncRowsRead: number
  bgRowsRead: number
  totalRowsRead: number
  syncRowsWritten: number
  totalRowsWritten: number
  syncDoRpcs: number
  totalDoRpcs: number
  queryCosts: Array<{ phase: "sync" | "bg"; rowsRead: number; rowsWritten: number; sql: string }>
}

interface RealD1SeedConfig {
  busyMessages: number
  smallChannelMembers: number
  largeChannelMembers: number
  extraServers: number
  channelsPerExtraServer: number
  dms: number
  threads: number
}

interface RealD1SeededFixture {
  viewerId: string
  viewerCookie: string
  singleBotId: string
  singleBotBearer: string
  multiBotId: string
  multiBotBearer: string
  ch30Id: string
  chBusyId: string
  busyMessages: number
  smallChannelMembers: number
  largeChannelMembers: number
  smallOnlineUserIds: string[]
  largeOnlineUserIds: string[]
  multiChannelCount: number
  extraServerMsg1Id: string
  extraServerCh1Id: string
  extraServerMsg1Iso: string
}

export interface RealD1BenchHarness {
  rawD1: D1Database
  meta: RealD1Meta
  seedDataset: (config: RealD1SeedConfig) => Promise<RealD1SeededFixture>
  resetBotTail: (fixture: RealD1SeededFixture, botId: string, includeExtraChannel: boolean) => Promise<void>
  executeSample: (
    requestFactory: () => Request,
    opts?: { onlineUserIds?: readonly string[]; captureMetrics?: boolean },
  ) => Promise<RealD1SampleMetrics>
  humanHeaders: (cookie: string, extra?: Record<string, string>) => Record<string, string>
  botHeaders: (bearer: string, extra?: Record<string, string>) => Record<string, string>
  close: () => Promise<void>
}

interface D1MetaLike {
  rows_read?: number
  rows_written?: number
}

interface RawPreparedStmtLike {
  bind: (...args: unknown[]) => RawPreparedStmtLike
  all: (...args: unknown[]) => Promise<{ results?: Array<Record<string, unknown>>; meta?: D1MetaLike }>
  run: (...args: unknown[]) => Promise<{ meta?: D1MetaLike }>
  first: (...args: unknown[]) => Promise<unknown>
  raw: (...args: unknown[]) => Promise<unknown[]>
}

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex")
}

async function insertBusyMessages(
  d1: D1Database,
  opts: { channelId: string; count: number; authorIds: readonly string[]; startEpochSec: number; idPrefix: string },
) {
  const chunkSize = 5000
  const authorCases = opts.authorIds.map((id, i) => `WHEN ${i} THEN '${id}'`).join(" ")
  for (let offset = 0; offset < opts.count; offset += chunkSize) {
    const start = offset + 1
    const end = Math.min(opts.count, offset + chunkSize)
    await d1
      .prepare(`
        WITH RECURSIVE seqs(n) AS (
          VALUES(${start})
          UNION ALL
          SELECT n + 1 FROM seqs WHERE n < ${end}
        )
        INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
        SELECT
          '${opts.idPrefix}' || printf('%06d', n),
          CASE (n % ${opts.authorIds.length}) ${authorCases} END,
          'member',
          'Benchmark history message #' || n || ' in busy channel',
          '${opts.channelId}',
          'default',
          strftime('%Y-%m-%dT%H:%M:%S.000Z', ${opts.startEpochSec} + n, 'unixepoch'),
          n
        FROM seqs
      `)
      .run()
  }
  const lastIso = new Date((opts.startEpochSec + opts.count) * 1000).toISOString()
  await d1
    .prepare(
      `UPDATE community_channel
       SET last_seq = ?, last_visible_seq = ?, message_count = ?, last_message_at = ?
       WHERE id = ?`,
    )
    .bind(opts.count, opts.count, opts.count, lastIso, opts.channelId)
    .run()
}

export async function createRealD1BenchHarness(): Promise<RealD1BenchHarness> {
  const repoRoot = resolve(import.meta.dirname, "../../../..")
  const { getPlatformProxy } = await import("wrangler")
  const { readD1Migrations } = await import("@cloudflare/vitest-plugin")
  const persistDir = mkdtempSync(resolve(tmpdir(), "alook-kernel-real-d1-"))
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: resolve(repoRoot, "src/api/wrangler.toml"),
    persist: { path: persistDir },
  })

  try {
    const rawD1 = proxy.env.DB
    const migrations = await readD1Migrations(resolve(repoRoot, "src/web/migrations"))
    await rawD1.prepare("PRAGMA foreign_keys = OFF").run()
    for (const migration of migrations) {
      for (const query of migration.queries) {
        await rawD1.prepare(query).run()
      }
    }
    await rawD1.prepare("PRAGMA foreign_keys = ON").run()

    const statRows = await rawD1
      .prepare("SELECT name FROM sqlite_master WHERE name IN ('sqlite_stat1', 'sqlite_stat4')")
      .all()
    if ((statRows.results?.length ?? 0) > 0) {
      throw new Error(`Unexpected SQLite stat tables present: ${JSON.stringify(statRows.results)}`)
    }
    const trigRows = await rawD1
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'trigger'")
      .all<{ cnt: number }>()
    const meta: RealD1Meta = {
      runtime: "miniflare-workerd",
      migrationCount: migrations.length,
      latestMigration: migrations.at(-1)?.name ?? null,
      triggerCount: Number(trigRows.results?.[0]?.cnt ?? 0),
      hasStatTables: false,
    }

    const seedDataset = async (config: RealD1SeedConfig): Promise<RealD1SeededFixture> => {
      const viewerId = "rb_u_viewer"
      const viewerToken = "rb-session-token-viewer"
      const singleBotId = "rb_b_single"
      const singleBotKey = "crk_rb_single_0001"
      const multiBotId = "rb_b_multi"
      const multiBotKey = "crk_rb_multi_0001"
      const machineId = "rb_mach_1"
      const srv30Id = "rb_srv_30"
      const ch30Id = "rb_ch_30"
      const srv80Id = "rb_srv_80"
      const chBusyId = "rb_ch_busy"
      const botCountLarge = Math.max(4, Math.min(12, Math.floor(config.largeChannelMembers / 8)))
      const botCountSmall = Math.max(2, Math.min(botCountLarge, Math.floor(config.smallChannelMembers / 6)))
      const humanCountLarge = Math.max(2, config.largeChannelMembers - botCountLarge)
      const totalExtraHumans = Math.max(humanCountLarge - 1, config.dms)

      const stmts: D1PreparedStatement[] = []
      const push = (sql: string, ...args: unknown[]) => {
        stmts.push(rawD1.prepare(sql).bind(...args))
      }

      push("UPDATE product_plan_entitlement SET value_json = '50' WHERE entitlement_key = 'bots.max'")
      push(
        `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
         VALUES (?, 'BenchViewer', 'viewer@bench.invalid', 1, NULL, ?, ?, '1001', 0, NULL, NULL)`,
        viewerId, BASE_ISO, BASE_ISO,
      )
      push(
        `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
         VALUES ('rb_sess_viewer', ?, ?, ?, ?, ?, NULL, NULL)`,
        viewerToken, viewerId, FUTURE_ISO, BASE_ISO, BASE_ISO,
      )
      push(
        `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, os_release, daemon_version, available_runtimes, status, created_at, updated_at)
         VALUES (?, ?, 'Bench Mac', 'bench-host', 'darwin', 'arm64', '24.0', '1.0.0', '[]', 'online', ?, ?)`,
        machineId, viewerId, BASE_ISO, BASE_ISO,
      )

      const peerHumanIds: string[] = []
      for (let i = 1; i <= totalExtraHumans; i += 1) {
        const uid = `rb_u_h_${String(i).padStart(3, "0")}`
        peerHumanIds.push(uid)
        push(
          `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
           VALUES (?, ?, ?, 1, NULL, ?, ?, ?, 0, NULL, NULL)`,
          uid, `Human${i}`, `h${i}@bench.invalid`, BASE_ISO, BASE_ISO, String(2000 + i),
        )
      }

      const botIds = [singleBotId, multiBotId]
      for (let i = 3; i <= botCountLarge; i += 1) {
        botIds.push(`rb_b_extra_${String(i).padStart(2, "0")}`)
      }
      for (let i = 0; i < botIds.length; i += 1) {
        const bid = botIds[i]!
        push(
          `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
           VALUES (?, ?, ?, 1, NULL, ?, ?, ?, 1, ?, NULL)`,
          bid, `BenchBot${i + 1}`, `b${i + 1}@bench.invalid`, BASE_ISO, BASE_ISO, String(5000 + i), viewerId,
        )
        push(
          `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
           VALUES (?, ?, 'claude', 1, ?)`,
          bid, machineId, BASE_ISO,
        )
      }

      for (const [keyId, agentId, rawKey, doName] of [
        ["rb_rk_single", singleBotId, singleBotKey, "rb-do-single"],
        ["rb_rk_multi", multiBotId, multiBotKey, "rb-do-multi"],
      ] as const) {
        push(
          `INSERT INTO community_agent_runner_key (id, user_id, machine_id, agent_id, runner_key_hash, do_name, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          keyId, viewerId, machineId, agentId, sha256Hex(rawKey), doName, BASE_ISO,
        )
      }

      // 30-member server
      push(
        `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
         VALUES (?, 'bench-30', '3030', ?, ?)`,
        srv30Id, viewerId, BASE_ISO,
      )
      push("INSERT INTO community_category (id, server_id, name, position, private) VALUES ('rb_cat_30', ?, 'General', 0, 0)", srv30Id)
      push(
        `INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, created_at)
         VALUES (?, ?, 'rb_cat_30', 'room-30', 'text', 0, ?, ?)`,
        ch30Id, srv30Id, viewerId, BASE_ISO,
      )
      const smallHumanIds = [viewerId, ...peerHumanIds.slice(0, Math.max(1, config.smallChannelMembers - botCountSmall - 1))]
      const smallBotIds = [multiBotId, ...botIds.slice(2, 2 + Math.max(0, botCountSmall - 1))]
      for (const [idx, uid] of [...smallHumanIds, ...smallBotIds].entries()) {
        push(
          `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
           VALUES (?, ?, ?, ?, ?)`,
          `rb_sm30_${idx}`, srv30Id, uid, uid === viewerId ? "owner" : "member", BASE_ISO,
        )
      }

      // 80-member server with 1 busy channel; singleBotId is a member ONLY of this server (exact single-channel inbox pull!)
      push(
        `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
         VALUES (?, 'bench-80', '8080', ?, ?)`,
        srv80Id, viewerId, BASE_ISO,
      )
      push("INSERT INTO community_category (id, server_id, name, position, private) VALUES ('rb_cat_80', ?, 'General', 0, 0)", srv80Id)
      push(
        `INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, created_at)
         VALUES (?, ?, 'rb_cat_80', 'busy-50k', 'text', 0, ?, ?)`,
        chBusyId, srv80Id, viewerId, BASE_ISO,
      )
      const largeHumanIds = [viewerId, ...peerHumanIds.slice(0, humanCountLarge - 1)]
      for (const [idx, uid] of [...largeHumanIds, ...botIds].entries()) {
        push(
          `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
           VALUES (?, ?, ?, ?, ?)`,
          `rb_sm80_${idx}`, srv80Id, uid, uid === viewerId ? "owner" : "member", BASE_ISO,
        )
      }

      const multiChannelIds = [chBusyId, ch30Id]
      const extraMsgBaseEpoch = Date.parse("2026-06-05T00:00:00.000Z") / 1000
      let extraMsgOrdinal = 0
      for (let s = 1; s <= config.extraServers; s += 1) {
        const srvId = `rb_srv_ex_${s}`
        const catId = `rb_cat_ex_${s}`
        push(
          `INSERT INTO community_server (id, name, discriminator, owner_id, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          srvId, `bench-ex-${s}`, String(6000 + s), viewerId, BASE_ISO,
        )
        push("INSERT INTO community_category (id, server_id, name, position, private) VALUES (?, ?, 'Public', 0, 0)", catId, srvId)
        for (const [uIdx, uid] of [viewerId, peerHumanIds[0]!, multiBotId].entries()) {
          push(
            `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at)
             VALUES (?, ?, ?, ?, ?)`,
            `rb_smex_${s}_${uIdx}`, srvId, uid, uid === viewerId ? "owner" : "member", BASE_ISO,
          )
        }
        for (let c = 1; c <= config.channelsPerExtraServer; c += 1) {
          const chId = `rb_ch_ex_${s}_${c}`
          multiChannelIds.push(chId)
          const msg1Iso = new Date((extraMsgBaseEpoch + (++extraMsgOrdinal) * 10) * 1000).toISOString()
          const msg2Iso = new Date((extraMsgBaseEpoch + (++extraMsgOrdinal) * 10) * 1000).toISOString()
          push(
            `INSERT INTO community_channel (id, server_id, category_id, name, type, position, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at)
             VALUES (?, ?, ?, ?, 'text', ?, ?, 2, 2, 2, ?, ?)`,
            chId, srvId, catId, `chan-${c}`, c - 1, viewerId, msg2Iso, BASE_ISO,
          )
          const m1 = `rb_mex_${s}_${c}_1`
          const m2 = `rb_mex_${s}_${c}_2`
          push(
            `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
             VALUES (?, ?, 'member', 'Read baseline message', ?, 'default', ?, 1)`,
            m1, peerHumanIds[0]!, chId, msg1Iso,
          )
          push(
            `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
             VALUES (?, ?, 'member', 'Unread ping @BenchViewer#1001 @BenchBot2#5001', ?, 'default', ?, 2)`,
            m2, peerHumanIds[0]!, chId, msg2Iso,
          )
          push(
            `INSERT INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
             VALUES (?, ?, 0, 0, 1, ?, ?, 0, 0)`,
            viewerId, chId, m1, msg1Iso,
          )
          const multiReadSeq = s === 1 && c <= 2 ? 1 : 2
          push(
            `INSERT INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
             VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)`,
            multiBotId, chId, multiReadSeq, multiReadSeq === 1 ? m1 : m2, msg1Iso,
          )
          if (c === 1) {
            push(
              `INSERT INTO community_mention (id, message_id, channel_id, user_id, kind, read, created_at, message_seq)
               VALUES (?, ?, ?, ?, 'mention', 0, ?, 2)`,
              `rb_mn_v_${s}_${c}`, m2, chId, viewerId, msg2Iso,
            )
          }
        }
      }

      for (let d = 1; d <= config.dms; d += 1) {
        const dmId = `rb_dm_${d}`
        const peerId = peerHumanIds[d - 1]!
        const msgIso = new Date((extraMsgBaseEpoch + (++extraMsgOrdinal) * 10) * 1000).toISOString()
        push(
          `INSERT INTO community_channel (id, name, type, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at)
           VALUES (?, NULL, 'dm', ?, 1, 1, 1, ?, ?)`,
          dmId, viewerId, msgIso, BASE_ISO,
        )
        push("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)", `rb_dmm_v_${d}`, dmId, viewerId, BASE_ISO)
        push("INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, ?, ?, 'access', ?)", `rb_dmm_p_${d}`, dmId, peerId, BASE_ISO)
        push(
          `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at, resolved_at)
           VALUES (?, ?, ?, 'accepted', ?, ?, ?)`,
          `rb_fr_${d}`, viewerId, peerId, BASE_ISO, BASE_ISO, BASE_ISO,
        )
        push(
          `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
           VALUES (?, ?, 'member', 'Unread DM hello', ?, 'default', ?, 1)`,
          `rb_mdm_${d}`, peerId, dmId, msgIso,
        )
        push(
          `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev)
           VALUES (?, ?, 1, 0, 0, ?, 0)`,
          viewerId, dmId, d <= 3 ? 1 : 0,
        )
        if (d > 3) {
          push(
            `UPDATE account_channel_cursor SET read_seq = 1, read_message_id = ?, read_at = ?, has_unread = 0 WHERE account_id = ? AND channel_id = ?`,
            `rb_mdm_${d}`, msgIso, viewerId, dmId,
          )
        }
      }

      const ch30StartEpoch = Date.parse("2026-06-02T00:00:00.000Z") / 1000
      const ch30Count = Math.max(10, config.threads + 2)
      for (let i = 1; i <= ch30Count; i += 1) {
        const iso = new Date((ch30StartEpoch + i * 5) * 1000).toISOString()
        push(
          `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
           VALUES (?, ?, 'member', ?, ?, 'default', ?, ?)`,
          `rb_m30_${i}`, peerHumanIds[i % peerHumanIds.length]!, `Room-30 message #${i}`, ch30Id, iso, i,
        )
      }
      const ch30LastIso = new Date((ch30StartEpoch + ch30Count * 5) * 1000).toISOString()
      push(
        "UPDATE community_channel SET last_seq = ?, last_visible_seq = ?, message_count = ?, last_message_at = ? WHERE id = ?",
        ch30Count, ch30Count, ch30Count, ch30LastIso, ch30Id,
      )
      push(
        `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
         VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)`,
        multiBotId, ch30Id, ch30Count, `rb_m30_${ch30Count}`, ch30LastIso,
      )

      for (let th = 1; th <= config.threads; th += 1) {
        const thId = `rb_th_${th}`
        const thMsgIso = new Date((extraMsgBaseEpoch + (++extraMsgOrdinal) * 10) * 1000).toISOString()
        push(
          `INSERT INTO community_channel (id, server_id, category_id, name, type, parent_channel_id, parent_message_id, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at)
           VALUES (?, ?, 'rb_cat_30', ?, 'thread', ?, ?, ?, 1, 1, 1, ?, ?)`,
          thId, srv30Id, `Bench Thread ${th}`, ch30Id, `rb_m30_${th}`, viewerId, thMsgIso, BASE_ISO,
        )
        push(
          `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
           VALUES (?, ?, 'member', 'Unread thread reply', ?, 'default', ?, 1)`,
          `rb_mth_${th}`, peerHumanIds[0]!, thId, thMsgIso,
        )
        for (const uid of [viewerId, multiBotId]) {
          push("INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at) VALUES (?, ?, ?, 'notify', 'spoke', ?)", `rb_thm_${th}_${uid}`, thId, uid, BASE_ISO)
          push(
            `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, has_unread, updated_rev)
             VALUES (?, ?, 1, 0, 0, ?, 0)`,
            uid, thId, th <= 2 ? 1 : 0,
          )
          if (th > 2) {
            push(
              `UPDATE account_channel_cursor SET read_seq = 1, read_message_id = ?, read_at = ?, has_unread = 0 WHERE account_id = ? AND channel_id = ?`,
              `rb_mth_${th}`, thMsgIso, uid, thId,
            )
          }
        }
      }

      // Seed 1 group DM and 1 work thread accessible to multiBotId so GET /servers/channels?view=recent exercises every channel type.
      const gdmIso = new Date((extraMsgBaseEpoch + (++extraMsgOrdinal) * 10) * 1000).toISOString()
      push(
        `INSERT INTO community_channel (id, name, type, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at)
         VALUES ('rb_gdm_1', 'Bench Group', 'group_dm', ?, 1, 1, 1, ?, ?)`,
        viewerId, gdmIso, BASE_ISO,
      )
      for (const uid of [viewerId, multiBotId, peerHumanIds[0]!]) {
        push(
          "INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, 'rb_gdm_1', ?, 'access', ?)",
          `rb_gdmm_${uid}`, uid, BASE_ISO,
        )
      }
      push(
        `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
         VALUES ('rb_mgdm_1', ?, 'member', 'Group hello', 'rb_gdm_1', 'default', ?, 1)`,
        peerHumanIds[0]!, gdmIso,
      )
      for (const uid of [viewerId, multiBotId]) {
        push(
          `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
           VALUES (?, 'rb_gdm_1', 1, 0, 1, 'rb_mgdm_1', ?, 0, 0)`,
          uid, gdmIso,
        )
      }

      const wtIso = new Date((extraMsgBaseEpoch + (++extraMsgOrdinal) * 10) * 1000).toISOString()
      push(
        `INSERT INTO community_channel (id, name, type, creator_id, message_count, last_seq, last_visible_seq, last_message_at, created_at)
         VALUES ('rb_wt_1', 'Bench Work', 'work_thread', ?, 1, 1, 1, ?, ?)`,
        viewerId, wtIso, BASE_ISO,
      )
      push(
        `INSERT INTO work_thread_meta (channel_id, owner_user_id, machine_id, runtime, status, created_at, updated_at)
         VALUES ('rb_wt_1', ?, 'rb_mach_1', 'claude', 'idle', ?, ?)`,
        viewerId, BASE_ISO, wtIso,
      )
      for (const uid of [viewerId, multiBotId]) {
        push(
          "INSERT INTO community_channel_member (id, channel_id, user_id, relation, added_at) VALUES (?, 'rb_wt_1', ?, 'access', ?)",
          `rb_wtm_${uid}`, uid, BASE_ISO,
        )
        push(
          `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
           VALUES (?, 'rb_wt_1', 1, 0, 1, 'rb_mwt_1', ?, 0, 0)`,
          uid, wtIso,
        )
      }
      push(
        `INSERT INTO community_message (id, author_id, author_role, content, channel_id, type, created_at, seq)
         VALUES ('rb_mwt_1', ?, 'member', 'Work update', 'rb_wt_1', 'default', ?, 1)`,
        viewerId, wtIso,
      )

      for (let i = 0; i < stmts.length; i += 100) {
        await rawD1.batch(stmts.slice(i, i + 100))
      }

      const busyStartEpoch = Date.parse("2026-06-03T00:00:00.000Z") / 1000
      await insertBusyMessages(rawD1, {
        channelId: chBusyId,
        count: config.busyMessages,
        authorIds: peerHumanIds.slice(0, Math.min(8, peerHumanIds.length)),
        startEpochSec: busyStartEpoch,
        idPrefix: "rb_mbusy_",
      })

      const tailSeq = config.busyMessages - 1
      const tailMsgId = `rb_mbusy_${String(tailSeq).padStart(6, "0")}`
      const tailIso = new Date((busyStartEpoch + tailSeq) * 1000).toISOString()
      for (const uid of [viewerId, singleBotId, multiBotId]) {
        await rawD1
          .prepare(
            `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
             VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)`,
          )
          .bind(uid, chBusyId, tailSeq, tailMsgId, tailIso)
          .run()
      }

      return {
        viewerId,
        viewerCookie: signBetterAuthSessionCookie(viewerToken, BENCH_SECRET),
        singleBotId,
        singleBotBearer: singleBotKey,
        multiBotId,
        multiBotBearer: multiBotKey,
        ch30Id,
        chBusyId,
        busyMessages: config.busyMessages,
        smallChannelMembers: smallHumanIds.length + smallBotIds.length,
        largeChannelMembers: largeHumanIds.length + botIds.length,
        smallOnlineUserIds: smallHumanIds.slice(0, Math.max(2, Math.floor(smallHumanIds.length / 2))),
        largeOnlineUserIds: largeHumanIds.slice(0, Math.max(4, Math.floor(largeHumanIds.length / 2))),
        multiChannelCount: multiChannelIds.length,
        extraServerMsg1Id: "rb_mex_1_1_1",
        extraServerCh1Id: "rb_ch_ex_1_1",
        extraServerMsg1Iso: new Date((extraMsgBaseEpoch + 10) * 1000).toISOString(),
      }
    }

    const resetBotTail = async (fixture: RealD1SeededFixture, botId: string, includeExtraChannel: boolean) => {
      const head = await rawD1
        .prepare("SELECT last_seq FROM community_channel WHERE id = ?")
        .bind(fixture.chBusyId)
        .first<{ last_seq: number }>()
      const targetReadSeq = Math.max(1, Number(head?.last_seq ?? fixture.busyMessages) - 1)
      const msgRow = await rawD1
        .prepare("SELECT id, created_at FROM community_message WHERE channel_id = ? AND seq = ? LIMIT 1")
        .bind(fixture.chBusyId, targetReadSeq)
        .first<{ id: string; created_at: string }>()
      await rawD1
        .prepare(
          `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
           VALUES (?, ?, 0, 0, ?, ?, ?, 0, 0)`,
        )
        .bind(botId, fixture.chBusyId, targetReadSeq, msgRow?.id ?? null, msgRow?.created_at ?? BASE_ISO)
        .run()
      if (includeExtraChannel) {
        await rawD1.batch([
          rawD1
            .prepare(
              `UPDATE account_channel_cursor SET read_seq = 1, read_message_id = ?, read_at = ?, has_unread = 0
               WHERE account_id = ? AND channel_id = ?`,
            )
            .bind(fixture.extraServerMsg1Id, fixture.extraServerMsg1Iso, botId, fixture.extraServerCh1Id),
          rawD1
            .prepare(
              `UPDATE account_channel_cursor SET read_seq = 0, read_message_id = NULL, read_at = NULL, has_unread = 1
               WHERE account_id = ? AND channel_id IN ('rb_th_1', 'rb_th_2')`,
            )
            .bind(botId),
        ])
      }
    }

    const executeSample = async (
      requestFactory: () => Request,
      opts?: { onlineUserIds?: readonly string[]; captureMetrics?: boolean },
    ): Promise<RealD1SampleMetrics> => {
      const onlineIds = [...(opts?.onlineUserIds ?? [])]
      const captureMetrics = opts?.captureMetrics === true
      const phaseStore = new AsyncLocalStorage<{ isBg: boolean }>()
      const requestPhase = { isBg: false }
      let activeSync = 0
      let activeBg = 0
      let syncWaves = 0
      let bgWaves = 0
      let syncSql = 0
      let bgSql = 0
      let syncBatches = 0
      let totalBatches = 0
      let syncRowsRead = 0
      let bgRowsRead = 0
      let syncRowsWritten = 0
      let bgRowsWritten = 0
      let syncDoRpcs = 0
      let totalDoRpcs = 0
      const queryCosts: RealD1SampleMetrics["queryCosts"] = []
      const metaByStmt = new WeakMap<object, { sql: string; rawStmt: RawPreparedStmtLike }>()
      const bgTasks: Promise<unknown>[] = []

      const isBgNow = () => phaseStore.getStore()?.isBg === true

      const recordMeta = (bg: boolean, sql: string, d1Meta: D1MetaLike | undefined) => {
        const rr = typeof d1Meta?.rows_read === "number" ? d1Meta.rows_read : 0
        const rw = typeof d1Meta?.rows_written === "number" ? d1Meta.rows_written : 0
        if (bg) {
          bgRowsRead += rr
          bgRowsWritten += rw
        } else {
          syncRowsRead += rr
          syncRowsWritten += rw
        }
        queryCosts.push({
          phase: bg ? "bg" : "sync",
          rowsRead: rr,
          rowsWritten: rw,
          sql: sql.replace(/\s+/g, " ").trim().slice(0, 140),
        })
      }

      const wrapD1 = (targetDb: D1Database): D1Database =>
        new Proxy(targetDb, {
          get(target, key) {
            if (key === "withSession") return () => wrapD1(targetDb)
            if (key === "prepare") {
              return (sqlText: string) => {
                const orig = target.prepare(sqlText) as unknown as RawPreparedStmtLike
                const wrapStmt = (st: RawPreparedStmtLike): RawPreparedStmtLike => {
                  const proxyStmt = new Proxy(st, {
                    get(obj, prop) {
                      if (prop === "bind") return (...args: unknown[]) => wrapStmt(obj.bind(...args))
                      if (prop === "raw" || prop === "all" || prop === "run" || prop === "first") {
                        return async (...args: unknown[]) => {
                          if (!captureMetrics) return obj[prop](...args)
                          const bg = isBgNow()
                          if (bg) {
                            if (activeBg === 0) bgWaves += 1
                            activeBg += 1
                            bgSql += 1
                          } else {
                            if (activeSync === 0) syncWaves += 1
                            activeSync += 1
                            syncSql += 1
                          }
                          try {
                            if (prop === "first") {
                              const allOut = await obj.all()
                              recordMeta(bg, sqlText, allOut.meta)
                              const firstRow = allOut.results?.[0]
                              const colName = typeof args[0] === "string" ? args[0] : undefined
                              return colName !== undefined ? (firstRow?.[colName] ?? null) : (firstRow ?? null)
                            }
                            if (prop === "raw") {
                              const isReadOnly = READ_ONLY_RAW_RE.test(sqlText) && !MUTATION_WORD_RE.test(sqlText)
                              if (isReadOnly) {
                                // Execute raw() for exact positional arrays (preserves duplicate column names)
                                // and all() inline on the exact pre-mutation state for exact D1 meta.rows_read.
                                const rawOut = await obj.raw(...args)
                                const metaOut = await obj.all()
                                recordMeta(bg, sqlText, metaOut.meta)
                                return rawOut
                              }
                              const allOut = await obj.all()
                              recordMeta(bg, sqlText, allOut.meta)
                              const rows = allOut.results ?? []
                              const rawOpts = args[0] as { columnNames?: boolean } | undefined
                              const mapped = rows.map((row) => Object.values(row))
                              if (rawOpts?.columnNames === true && rows.length > 0) {
                                return [Object.keys(rows[0]!), ...mapped]
                              }
                              return mapped
                            }
                            const out = await obj[prop](...args)
                            recordMeta(bg, sqlText, (out as { meta?: D1MetaLike } | undefined)?.meta)
                            return out
                          } finally {
                            if (bg) activeBg -= 1
                            else activeSync -= 1
                          }
                        }
                      }
                      const val = Reflect.get(obj, prop, obj)
                      return typeof val === "function" ? val.bind(obj) : val
                    },
                  })
                  metaByStmt.set(proxyStmt, { sql: sqlText, rawStmt: st })
                  return proxyStmt
                }
                return wrapStmt(orig)
              }
            }
            if (key === "batch") {
              return async (stmts: readonly object[]) => {
                const infos = stmts.map((s) => metaByStmt.get(s))
                const rawStmts = infos.map((info, i) => (info?.rawStmt ?? stmts[i]) as unknown as D1PreparedStatement)
                if (!captureMetrics) return target.batch(rawStmts)
                const bg = isBgNow()
                totalBatches += 1
                if (bg) {
                  if (activeBg === 0) bgWaves += 1
                  activeBg += 1
                  bgSql += stmts.length
                } else {
                  syncBatches += 1
                  if (activeSync === 0) syncWaves += 1
                  activeSync += 1
                  syncSql += stmts.length
                }
                try {
                  const res = await target.batch(rawStmts)
                  for (let i = 0; i < res.length; i += 1) {
                    recordMeta(bg, infos[i]?.sql ?? "", res[i]?.meta as D1MetaLike | undefined)
                  }
                  return res
                } finally {
                  if (bg) activeBg -= 1
                  else activeSync -= 1
                }
              }
            }
            const val = Reflect.get(target, key, target)
            return typeof val === "function" ? val.bind(target) : val
          },
        })

      const wsFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        if (captureMetrics) {
          totalDoRpcs += 1
          if (!isBgNow()) syncDoRpcs += 1
        }
        const req = input instanceof Request ? input : new Request(input, init)
        const path = new URL(req.url).pathname
        if (path.includes("rate-limit")) return Response.json({ allowed: true, remaining: 1000, retryAfterSec: 0 })
        if (path.includes("message-delivery")) return Response.json({ failedUserIds: [] })
        if (path.endsWith("/presence/users")) {
          const body = (await req.json().catch(() => ({}))) as { ids?: string[]; userIds?: string[] }
          return Response.json({ online: [], offline: body.ids ?? body.userIds ?? [] })
        }
        if (path.includes("presence")) return Response.json({ onlineUserIds: onlineIds })
        return Response.json({ ok: true, attempted: 1, delivered: 1, failedUserIds: [] })
      }

      const env = {
        DB: wrapD1(rawD1),
        BETTER_AUTH_SECRET: BENCH_SECRET,
        BETTER_AUTH_URL: ORIGIN,
        WS_INTERNAL_SECRET: "kernel-ws-secret",
        COMMUNITY_MEDIA: { async get() { return null }, async put() {} },
        WS_DO_WORKER: { fetch: wsFetch },
        TASK_QUEUE: { async send() {}, async sendBatch() {} },
      } as unknown as ApiEnv

      const ctx = {
        waitUntil(promise: Promise<unknown>) {
          bgTasks.push(Promise.resolve(promise))
        },
        passThroughOnException() {},
      } as unknown as ExecutionContext

      return phaseStore.run(requestPhase, async () => {
        const t0 = performance.now()
        const response = await app.fetch(requestFactory(), env, ctx)
        const bodyBuf = await response.arrayBuffer()
        const syncWallMs = performance.now() - t0
        requestPhase.isBg = true

        await phaseStore.run({ isBg: true }, async () => {
          let consumed = 0
          while (consumed < bgTasks.length) {
            const batch = bgTasks.slice(consumed)
            consumed += batch.length
            await Promise.allSettled(batch)
          }
        })
        const totalWallMs = performance.now() - t0

        return {
          status: response.status,
          payloadBytes: bodyBuf.byteLength,
          syncWallMs,
          totalWallMs,
          syncWaves,
          bgWaves,
          totalWaves: syncWaves + bgWaves,
          syncSql,
          bgSql,
          totalSql: syncSql + bgSql,
          syncBatches,
          totalBatches,
          syncRowsRead,
          bgRowsRead,
          totalRowsRead: syncRowsRead + bgRowsRead,
          syncRowsWritten,
          totalRowsWritten: syncRowsWritten + bgRowsWritten,
          syncDoRpcs,
          totalDoRpcs,
          queryCosts,
        }
      })
    }

    return {
      rawD1,
      meta,
      seedDataset,
      resetBotTail,
      executeSample,
      humanHeaders: (cookie, extra) => ({
        cookie,
        origin: ORIGIN,
        "content-type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
        ...extra,
      }),
      botHeaders: (bearer, extra) => ({
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        ...extra,
      }),
      close: async () => {
        await proxy.dispose()
        rmSync(persistDir, { recursive: true, force: true })
      },
    }
  } catch (err) {
    await proxy.dispose()
    rmSync(persistDir, { recursive: true, force: true })
    throw err
  }
}
