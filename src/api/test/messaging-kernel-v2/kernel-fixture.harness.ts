import { createHash } from "node:crypto"
import type { DatabaseSync, SQLInputValue } from "node:sqlite"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
} from "@alook/shared"

const WORK_THREAD_HEADER = "X-Work-Thread-Id"
import { createDb, queries, type Database } from "@alook/shared/db"
import {
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../../shared/test/helpers/budget-d1"
import { prepareNativeD1BatchStatement } from "../../../shared/test/helpers/native-batch-prepare"
import { app } from "../../src/app"
import type { ApiEnv } from "../../src/types"

const KERNEL_TEST_SECRET = "messaging-kernel-v2-baseline-secret-457"

export interface ExecutedStatement {
  sql: string
  params: SQLInputValue[]
  inBatch: boolean
  changes: number
  failed?: boolean
}

interface WsDoRpcCall {
  path: string
  method: string
  body: unknown
}

interface InstrumentedCounters {
  d1Waves: number
  d1Rpcs: number
  d1Batches: number
  d1Queries: number
  d1FailedQueries: number
  maxParallelD1Burst: number
  rowsWritten: number
  statements: ExecutedStatement[]
  wsDoRpcs: WsDoRpcCall[]
  queueBatches: unknown[][]
}

export interface QueryPlanAudit {
  uniqueStatements: number
  businessTableScans: Array<{ table: string; detail: string; sql: string }>
  tempBTrees: Array<{ detail: string; sql: string }>
}

interface InstrumentedPreparedStatement {
  bind(...args: unknown[]): InstrumentedPreparedStatement
  all(): Promise<{ success: boolean; results: unknown[]; meta: { changes: number; last_row_id: number } }>
  first(): Promise<unknown>
  run(): Promise<{ success: boolean; results: never[]; meta: { changes: number | bigint; last_row_id: number | bigint } }>
  raw(): Promise<unknown[]>
  _execBatchSync(): { success: boolean; results: unknown[]; meta: { changes: number | bigint; last_row_id: number | bigint } }
}

function createInstrumentedD1(sqlite: DatabaseSync, options?: { simulatedRttMs?: number }) {
  const counters: InstrumentedCounters = {
    d1Waves: 0,
    d1Rpcs: 0,
    d1Batches: 0,
    d1Queries: 0,
    d1FailedQueries: 0,
    maxParallelD1Burst: 0,
    rowsWritten: 0,
    statements: [],
    wsDoRpcs: [],
    queueBatches: [],
  }
  let inFlight = 0
  let waveOpen = false
  let savepointSeq = 0

  const enterRpc = async <T>(fn: () => T): Promise<T> => {
    if (!waveOpen) {
      counters.d1Waves += 1
      waveOpen = true
    }
    inFlight += 1
    if (inFlight > counters.maxParallelD1Burst) {
      counters.maxParallelD1Burst = inFlight
    }
    counters.d1Rpcs += 1
    if (options?.simulatedRttMs && options.simulatedRttMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, options.simulatedRttMs))
    } else {
      await Promise.resolve()
    }
    try {
      return fn()
    } finally {
      inFlight -= 1
      if (inFlight === 0) waveOpen = false
    }
  }

  const recordStatement = (
    sql: string,
    params: SQLInputValue[],
    inBatch: boolean,
    changes: number,
    failed = false,
  ) => {
    counters.d1Queries += 1
    if (failed) counters.d1FailedQueries += 1
    counters.rowsWritten += changes
    counters.statements.push({ sql, params: [...params], inBatch, changes, ...(failed ? { failed: true } : {}) })
  }

  const normalizeBindings = (args: unknown[]): SQLInputValue[] =>
    args.map((v) => (typeof v === "boolean" ? Number(v) : (v as SQLInputValue)))

  const d1: D1Database = {
    withSession(): D1Database {
      return d1
    },
    prepare(sqlText: string): InstrumentedPreparedStatement {
      let params: SQLInputValue[] = []
      const execSync = (arrays: boolean, batched: boolean): unknown[] => {
        try {
          const compiled = batched ? prepareNativeD1BatchStatement(sqlite, stmt, sqlText) : sqlite.prepare(sqlText)
          compiled.setReturnArrays(arrays)
          const rows = compiled.all(...params)
          const trimmed = sqlText.trimStart().toUpperCase()
          const isMutation =
            trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE")
          recordStatement(sqlText, params, batched, isMutation ? rows.length : 0)
          return rows
        } catch (err) {
          recordStatement(sqlText, params, batched, 0, true)
          throw err
        }
      }
      const runSync = (batched: boolean) => {
        try {
          const compiled = batched ? prepareNativeD1BatchStatement(sqlite, stmt, sqlText) : sqlite.prepare(sqlText)
          const r = compiled.run(...params)
          const changes = Number(r.changes)
          recordStatement(sqlText, params, batched, changes)
          return { success: true as const, results: [] as never[], meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }
        } catch (err) {
          recordStatement(sqlText, params, batched, 0, true)
          throw err
        }
      }
      const stmt: InstrumentedPreparedStatement = {
        bind(...args: unknown[]) {
          params = normalizeBindings(args)
          return stmt
        },
        all: () => enterRpc(() => ({ success: true, results: execSync(false, false), meta: { changes: 0, last_row_id: 0 } })),
        first: () =>
          enterRpc(() => {
            const compiled = sqlite.prepare(sqlText)
            compiled.setReturnArrays(false)
            const row = compiled.get(...params) ?? null
            recordStatement(sqlText, params, false, 0)
            return row
          }),
        run: () => enterRpc(() => runSync(false)),
        raw: () => enterRpc(() => execSync(true, false)),
        _execBatchSync() {
          const trimmed = sqlText.trimStart().toUpperCase()
          if (
            (trimmed.startsWith("INSERT") || trimmed.startsWith("UPDATE") || trimmed.startsWith("DELETE"))
            && !trimmed.includes("RETURNING")
          ) {
            return runSync(true)
          }
          return { success: true, results: execSync(false, true), meta: { changes: 0, last_row_id: 0 } }
        },
      }
      return stmt
    },
    batch(stmts: Array<{ _execBatchSync: () => unknown }>) {
      counters.d1Batches += 1
      return enterRpc(() => {
        const sp = `d1_batch_${++savepointSeq}`
        sqlite.exec(`SAVEPOINT ${sp}`)
        try {
          const out = stmts.map((s) => s._execBatchSync())
          sqlite.exec(`RELEASE SAVEPOINT ${sp}`)
          return out
        } catch (err) {
          sqlite.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}`)
          throw err
        }
      })
    },
    exec(sqlText: string) {
      return enterRpc(() => {
        sqlite.exec(sqlText)
        recordStatement(sqlText, [], false, 0)
        return { count: 1, duration: 0 }
      })
    },
  } as unknown as D1Database

  const reset = () => {
    counters.d1Waves = 0
    counters.d1Rpcs = 0
    counters.d1Batches = 0
    counters.d1Queries = 0
    counters.d1FailedQueries = 0
    counters.maxParallelD1Burst = 0
    counters.rowsWritten = 0
    counters.statements.length = 0
    counters.wsDoRpcs.length = 0
    counters.queueBatches.length = 0
    inFlight = 0
    waveOpen = false
  }

  return { d1, counters, reset }
}

const SQL_SOURCE_RE =
  /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:"([^"\n]+)"|([a-zA-Z_][a-zA-Z_0-9]*))(?:\s+(?:AS\s+)?(?:"([^"\n]+)"|([a-zA-Z_][a-zA-Z_0-9]*)))?/gi
const SQL_KEYWORDS_RE = /^(?:where|set|on|left|inner|outer|cross|join|order|group|union|limit|returning|values)$/i

export function analyzeQueryPlans(sqlite: DatabaseSync, statements: readonly ExecutedStatement[]): QueryPlanAudit {
  const tables = new Set(
    (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>)
      .map((row) => row.name),
  )
  const seen = new Set<string>()
  const businessTableScans: QueryPlanAudit["businessTableScans"] = []
  const tempBTrees: QueryPlanAudit["tempBTrees"] = []

  for (const entry of statements) {
    const trimmed = entry.sql.trim()
    if (!trimmed || /^(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)/i.test(trimmed)) continue
    const dedupeKey = `${trimmed}::${entry.params.length}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)

    const aliases = new Map<string, string>()
    const explicitTables = new Set<string>()
    for (const match of trimmed.matchAll(SQL_SOURCE_RE)) {
      const table = match[1] ?? match[2] ?? ""
      const alias = match[3] ?? match[4]
      if (tables.has(table)) {
        explicitTables.add(table)
        if (alias && !SQL_KEYWORDS_RE.test(alias)) aliases.set(alias, table)
      }
    }

    let planRows: Array<{ detail?: string }>
    try {
      planRows = sqlite.prepare(`EXPLAIN QUERY PLAN ${trimmed}`).all(...entry.params) as Array<{ detail?: string }>
    } catch {
      continue
    }

    for (const row of planRows) {
      const detail = String(row.detail ?? "")
      const scanMatch = /^SCAN (?:TABLE )?["`]?([a-zA-Z_][a-zA-Z_0-9]*)/.exec(detail)
      if (scanMatch) {
        const target = aliases.get(scanMatch[1]!) ?? scanMatch[1]!
        if (explicitTables.has(target)) {
          businessTableScans.push({ table: target, detail, sql: trimmed })
        }
      }
      if (detail.includes("USE TEMP B-TREE")) {
        tempBTrees.push({ detail, sql: trimmed })
      }
    }
  }

  return {
    uniqueStatements: seen.size,
    businessTableScans,
    tempBTrees,
  }
}

function createMemoryR2Bucket(): R2Bucket {
  const store = new Map<string, { bytes: Uint8Array; sha256: ArrayBuffer }>()
  return {
    put: async (key: string, value: ArrayBuffer | ArrayBufferView | string) => {
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : ArrayBuffer.isView(value)
              ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
              : new Uint8Array(value)
      const hashBuf = createHash("sha256").update(bytes).digest()
      const sha256 = hashBuf.buffer.slice(hashBuf.byteOffset, hashBuf.byteOffset + hashBuf.byteLength)
      store.set(key, { bytes, sha256 })
      return { key, size: bytes.byteLength, checksums: { sha256 } }
    },
    head: async (key: string) => {
      const entry = store.get(key)
      if (!entry) return null
      return { key, size: entry.bytes.byteLength, checksums: { sha256: entry.sha256 } }
    },
    get: async (key: string) => {
      const entry = store.get(key)
      if (!entry) return null
      return {
        key,
        size: entry.bytes.byteLength,
        checksums: { sha256: entry.sha256 },
        arrayBuffer: async () => entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength),
      }
    },
    delete: async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) store.delete(k)
    },
  } as unknown as R2Bucket
}

export interface KernelHarness {
  sqlite: DatabaseSync
  db: Database
  d1: D1Database
  counters: InstrumentedCounters
  env: ApiEnv
  execCtx: ExecutionContext
  tokens: {
    aliceCookie: string
    bobCookie: string
    carolCookie: string
    outsiderCookie: string
    botRwBearer: string
    botRoBearer: string
    botCoBearer: string
    botHiddenBearer: string
    aliceMachineBearer: string
  }
  ids: {
    serverId: string
    pubChannelId: string
    privChannelId: string
    roChannelId: string
    forumChannelId: string
    forumPostId: string
    forumArchivedPostId: string
    sideThreadId: string
    dmAbId: string
    dmAliceBotId: string
    groupDmId: string
    groupDmThreadId: string
    workThreadId: string
    workProjectId: string
    pubRootMessageId: string
    gdmRootMessageId: string
  }
  callApi: (path: string, init?: RequestInit) => Promise<Response>
  humanHeaders: (cookie: string, extra?: Record<string, string>) => Record<string, string>
  botHeaders: (bearer: string, extra?: Record<string, string>) => Record<string, string>
  workMachineHeaders: (workThreadId?: string, extra?: Record<string, string>) => Record<string, string>
  flushWaitUntil: () => Promise<void>
  resetCounters: () => void
  setWsDoHandler: (fn: ((path: string, method: string, body: unknown) => Response | Promise<Response>) | null) => void
  setOnlineServerUsers: (userIds: string[]) => void
  close: () => Promise<void>
}

export async function createKernelHarness(options?: { simulatedRttMs?: number }): Promise<KernelHarness> {
  const sqlite = createMigratedBudgetSqlite()
  const nowMs = Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const oldIso = new Date(nowMs - 3_600_000).toISOString()
  const futureIso = new Date(nowMs + 30 * 86_400_000).toISOString()

  const insertUser = sqlite.prepare(
    `INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt)
     VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?, ?, NULL)`,
  )
  const insertSession = sqlite.prepare(
    `INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
  )
  const insertChannel = sqlite.prepare(
    `INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, parent_channel_id, creator_id, message_count, archived, parent_message_id, last_message_at, created_at, posting_policy, bot_default_permission, last_seq, last_visible_seq)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, 'everyone', ?, ?, ?)`,
  )
  const insertMsg = sqlite.prepare(
    `INSERT INTO community_message (id, channel_id, author_id, content, type, mention_type, reply_to_id, embeds, created_at, seq)
     VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, ?, ?)`,
  )

  sqlite.exec("BEGIN")
  insertUser.run("alice", "Alice", "alice@kernel.test", oldIso, oldIso, "0001", 0, null)
  insertUser.run("bob", "Bob", "bob@kernel.test", oldIso, oldIso, "0002", 0, null)
  insertUser.run("carol", "Carol", "carol@kernel.test", oldIso, oldIso, "0003", 0, null)
  insertUser.run("outsider", "Outsider", "outsider@kernel.test", oldIso, oldIso, "0099", 0, null)
  insertUser.run("bot-rw", "BotRW", "bot-rw@bots.kernel.test", oldIso, oldIso, "1001", 1, "alice")
  insertUser.run("bot-ro", "BotRO", "bot-ro@bots.kernel.test", oldIso, oldIso, "1002", 1, "alice")
  insertUser.run("bot-co", "BotCo", "bot-co@bots.kernel.test", oldIso, oldIso, "1003", 1, "alice")
  insertUser.run("bot-hidden", "BotHidden", "bot-hidden@bots.kernel.test", oldIso, oldIso, "1004", 1, "bob")

  insertSession.run("s-alice", "tok-alice", "alice", futureIso, oldIso, oldIso)
  insertSession.run("s-bob", "tok-bob", "bob", futureIso, oldIso, oldIso)
  insertSession.run("s-carol", "tok-carol", "carol", futureIso, oldIso, oldIso)
  insertSession.run("s-outsider", "tok-outsider", "outsider", futureIso, oldIso, oldIso)

  sqlite.prepare(
    `INSERT INTO community_machine (id, user_id, display_name, hostname, platform, arch, status, available_runtimes, last_seen_at, created_at, updated_at)
     VALUES ('mach-alice', 'alice', 'Alice Mac', 'alice.local', 'darwin', 'arm64', 'online', '[{"id":"claude","status":"healthy"}]', ?, ?, ?),
            ('mach-bob', 'bob', 'Bob Mac', 'bob.local', 'darwin', 'arm64', 'online', '[{"id":"claude","status":"healthy"}]', ?, ?, ?)`,
  ).run(nowIso, oldIso, nowIso, nowIso, oldIso, nowIso)

  sqlite.prepare(
    `INSERT INTO community_bot_binding (user_id, machine_id, runtime, is_active, created_at)
     VALUES ('bot-rw', 'mach-alice', 'claude', 1, ?),
            ('bot-ro', 'mach-alice', 'claude', 1, ?),
            ('bot-co', 'mach-alice', 'claude', 1, ?),
            ('bot-hidden', 'mach-bob', 'claude', 1, ?)`,
  ).run(oldIso, oldIso, oldIso, oldIso)

  sqlite.prepare(
    `INSERT INTO community_server (id, name, discriminator, description, owner_id, created_at)
     VALUES ('srv-kernel', 'Kernel', '0001', 'Kernel test server', 'alice', ?)`,
  ).run(oldIso)

  sqlite.prepare(
    `INSERT INTO community_server_member (id, server_id, user_id, role, joined_at, hide_my_bots)
     VALUES ('sm-alice', 'srv-kernel', 'alice', 'owner', ?, 0),
            ('sm-bob', 'srv-kernel', 'bob', 'member', ?, 1),
            ('sm-bot-rw', 'srv-kernel', 'bot-rw', 'member', ?, 0),
            ('sm-bot-ro', 'srv-kernel', 'bot-ro', 'member', ?, 0),
            ('sm-bot-co', 'srv-kernel', 'bot-co', 'member', ?, 0),
            ('sm-bot-hidden', 'srv-kernel', 'bot-hidden', 'member', ?, 0)`,
  ).run(oldIso, oldIso, oldIso, oldIso, oldIso, oldIso)

  sqlite.prepare(
    `INSERT INTO community_category (id, server_id, name, position, private)
     VALUES ('cat-pub', 'srv-kernel', 'Public', 0, 0),
            ('cat-priv', 'srv-kernel', 'Private', 1, 1)`,
  ).run()

  // 1. Public server text channel
  insertChannel.run("ch-pub", "srv-kernel", "cat-pub", "general", "text", 0, null, "alice", 1, 0, null, oldIso, oldIso, "write", 1, 1)
  insertMsg.run("msg-pub-root", "ch-pub", "alice", "Welcome to general", "default", null, oldIso, 1)

  // 2. Private server text channel
  insertChannel.run("ch-priv", "srv-kernel", "cat-priv", "secret", "text", 1, null, "alice", 1, 0, null, oldIso, oldIso, "write", 1, 1)
  sqlite.prepare(
    `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
     VALUES ('cm-priv-alice', 'ch-priv', 'alice', 'access', 'added', ?, 0),
            ('cm-priv-bob', 'ch-priv', 'bob', 'access', 'added', ?, 0),
            ('cm-priv-bot-rw', 'ch-priv', 'bot-rw', 'access', 'added', ?, 0)`,
  ).run(oldIso, oldIso, oldIso)
  insertMsg.run("msg-priv-1", "ch-priv", "alice", "Secret root", "default", null, oldIso, 1)

  // 3. Read-only bot server channel
  insertChannel.run("ch-ro", "srv-kernel", "cat-pub", "announcements", "text", 2, null, "alice", 1, 0, null, oldIso, oldIso, "read", 1, 1)
  insertMsg.run("msg-ro-1", "ch-ro", "alice", "Announcement 1", "default", null, oldIso, 1)

  // 4. Forum channel + active post + archived post
  insertChannel.run("ch-forum", "srv-kernel", "cat-pub", "ideas", "forum", 3, null, "alice", 2, 0, null, oldIso, oldIso, "write", 2, 2)
  insertMsg.run("msg-fpost-1", "ch-forum", "alice", "Active post", "default", null, oldIso, 1)
  insertMsg.run("msg-fpost-2", "ch-forum", "alice", "Archived post", "default", null, oldIso, 2)

  insertChannel.run("ch-forum-post", "srv-kernel", "cat-pub", "Active post", "thread", 0, "ch-forum", "alice", 1, 0, "msg-fpost-1", oldIso, oldIso, "write", 1, 1)
  insertMsg.run("msg-fpost-reply-1", "ch-forum-post", "alice", "Post body", "default", null, oldIso, 1)

  insertChannel.run("ch-forum-archived", "srv-kernel", "cat-pub", "Archived post", "thread", 1, "ch-forum", "alice", 1, 1, "msg-fpost-2", oldIso, oldIso, "write", 1, 1)
  insertMsg.run("msg-farch-reply-1", "ch-forum-archived", "alice", "Archived body", "default", null, oldIso, 1)

  // 5. Side thread on public text channel
  insertChannel.run("ch-side-thread", "srv-kernel", "cat-pub", "General thread", "thread", 0, "ch-pub", "alice", 1, 0, "msg-pub-root", oldIso, oldIso, "write", 1, 1)
  insertMsg.run("msg-side-1", "ch-side-thread", "alice", "Thread start", "default", null, oldIso, 1)

  // 6. 1:1 DM (alice <-> bob) & 1:1 DM (alice <-> bot-rw)
  insertChannel.run("ch-dm-ab", null, null, null, "dm", 0, null, "alice", 1, 0, null, oldIso, oldIso, "write", 1, 1)
  sqlite.prepare(
    `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
     VALUES ('cm-dm-ab-a', 'ch-dm-ab', 'alice', 'access', 'added', ?, 0),
            ('cm-dm-ab-b', 'ch-dm-ab', 'bob', 'access', 'added', ?, 0)`,
  ).run(oldIso, oldIso)
  insertMsg.run("msg-dm-ab-1", "ch-dm-ab", "alice", "DM hello", "default", null, oldIso, 1)

  insertChannel.run("ch-dm-abot", null, null, null, "dm", 0, null, "alice", 1, 0, null, oldIso, oldIso, "write", 1, 1)
  sqlite.prepare(
    `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
     VALUES ('cm-dm-abot-a', 'ch-dm-abot', 'alice', 'access', 'added', ?, 0),
            ('cm-dm-abot-b', 'ch-dm-abot', 'bot-rw', 'access', 'added', ?, 0)`,
  ).run(oldIso, oldIso)
  insertMsg.run("msg-dm-abot-1", "ch-dm-abot", "alice", "Hello bot", "default", null, oldIso, 1)

  // 7. Group DM + Group DM side thread
  insertChannel.run("gdm00001", null, null, "Squad", "group_dm", 0, null, "alice", 1, 0, null, oldIso, oldIso, "write", 1, 1)
  sqlite.prepare(
    `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
     VALUES ('cm-gdm-a', 'gdm00001', 'alice', 'access', 'added', ?, 0),
            ('cm-gdm-b', 'gdm00001', 'bob', 'access', 'added', ?, 0),
            ('cm-gdm-bot', 'gdm00001', 'bot-rw', 'access', 'added', ?, 0)`,
  ).run(oldIso, oldIso, oldIso)
  insertMsg.run("msg-gdm-root", "gdm00001", "alice", "Squad root", "default", null, oldIso, 1)

  insertChannel.run("ch-gdm-thread", null, null, "Subthread", "thread", 0, "gdm00001", "alice", 1, 0, "msg-gdm-root", oldIso, oldIso, "write", 1, 1)
  insertMsg.run("msg-gdm-th-1", "ch-gdm-thread", "alice", "Group subthread opener", "default", null, oldIso, 1)

  // 8. WorkThread
  insertChannel.run("ch-work", null, null, "Kernel Work", "work_thread", 0, null, "alice", 0, 0, null, null, oldIso, "write", 0, 0)
  sqlite.prepare(
    `INSERT INTO work_project (id, owner_user_id, machine_id, name, cwd, created_at, updated_at)
     VALUES ('wp-1', 'alice', 'mach-alice', 'alook', '/tmp/alook', ?, ?)`,
  ).run(oldIso, oldIso)
  sqlite.prepare(
    `INSERT INTO work_thread_meta (channel_id, project_id, owner_user_id, machine_id, cwd, runtime, status, created_at, updated_at)
     VALUES ('ch-work', 'wp-1', 'alice', 'mach-alice', '/tmp/alook', 'claude', 'idle', ?, ?)`,
  ).run(oldIso, oldIso)

  // Mark initial seeded messages as read for baseline bots & humans so tests start clean
  const initialReadPairs: Array<[string, string, string, number]> = [
    ["alice", "ch-pub", "msg-pub-root", 1],
    ["alice", "ch-priv", "msg-priv-1", 1],
    ["alice", "ch-ro", "msg-ro-1", 1],
    ["alice", "ch-forum", "msg-fpost-2", 2],
    ["alice", "ch-forum-post", "msg-fpost-reply-1", 1],
    ["alice", "ch-side-thread", "msg-side-1", 1],
    ["alice", "ch-dm-ab", "msg-dm-ab-1", 1],
    ["alice", "ch-dm-abot", "msg-dm-abot-1", 1],
    ["alice", "gdm00001", "msg-gdm-root", 1],
    ["alice", "ch-gdm-thread", "msg-gdm-th-1", 1],
    ["bob", "ch-pub", "msg-pub-root", 1],
    ["bob", "ch-priv", "msg-priv-1", 1],
    ["bob", "ch-ro", "msg-ro-1", 1],
    ["bob", "ch-dm-ab", "msg-dm-ab-1", 1],
    ["bob", "gdm00001", "msg-gdm-root", 1],
    ["bob", "ch-gdm-thread", "msg-gdm-th-1", 1],
    ["bot-rw", "ch-pub", "msg-pub-root", 1],
    ["bot-rw", "ch-priv", "msg-priv-1", 1],
    ["bot-rw", "ch-ro", "msg-ro-1", 1],
    ["bot-rw", "ch-forum", "msg-fpost-2", 2],
    ["bot-rw", "ch-forum-post", "msg-fpost-reply-1", 1],
    ["bot-rw", "ch-side-thread", "msg-side-1", 1],
    ["bot-rw", "ch-dm-abot", "msg-dm-abot-1", 1],
    ["bot-rw", "gdm00001", "msg-gdm-root", 1],
    ["bot-rw", "ch-gdm-thread", "msg-gdm-th-1", 1],
    ["bot-ro", "ch-pub", "msg-pub-root", 1],
    ["bot-ro", "ch-ro", "msg-ro-1", 1],
    ["bot-co", "ch-pub", "msg-pub-root", 1],
    ["bot-co", "ch-ro", "msg-ro-1", 1],
  ]
  const participatingChannels = new Set(["ch-forum-post", "ch-forum-archived", "ch-side-thread", "ch-dm-ab", "ch-dm-abot", "gdm00001", "ch-gdm-thread", "ch-work"])
  const insertCursor = sqlite.prepare(
    `INSERT OR REPLACE INTO account_channel_cursor (account_id, channel_id, participating, floor_seq, read_seq, read_message_id, read_at, has_unread, updated_rev)
     VALUES (?, ?, ?, 0, ?, ?, ?, 0, 0)`,
  )
  for (let i = 0; i < initialReadPairs.length; i += 1) {
    const [u, ch, mid, seq] = initialReadPairs[i]!
    insertCursor.run(u, ch, participatingChannels.has(ch) ? 1 : 0, seq, mid, oldIso)
  }
  insertCursor.run("alice", "ch-work", 1, 0, null, null)

  // Accepted friendship between alice and bob so DMs/groups are authorized cleanly
  sqlite.prepare(
    `INSERT INTO community_friendship (id, requester_id, addressee_id, status, created_at, updated_at)
     VALUES ('fr-ab', 'alice', 'bob', 'accepted', ?, ?)`,
  ).run(oldIso, oldIso)

  sqlite.exec(`UPDATE product_plan_entitlement SET value_json = '20' WHERE entitlement_key = 'bots.max'`)

  sqlite.exec("COMMIT")

  const instrumented = createInstrumentedD1(sqlite, options)
  const db = createDb(instrumented.d1)
  const memoryR2 = createMemoryR2Bucket()

  let customWsDoHandler: ((path: string, method: string, body: unknown) => Response | Promise<Response>) | null = null
  let onlineServerUserIds: string[] = ["alice", "bob"]

  const waitUntilPromises: Promise<unknown>[] = []
  const execCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise)
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  const env = {
    DB: instrumented.d1,
    BETTER_AUTH_SECRET: KERNEL_TEST_SECRET,
    BETTER_AUTH_URL: "http://localhost:3000",
    WS_INTERNAL_SECRET: "kernel-ws-secret",
    COMMUNITY_MEDIA: memoryR2,
    WS_DO_WORKER: {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const path = new URL(url).pathname
        const method = init?.method ?? "GET"
        let parsedBody: unknown = null
        if (typeof init?.body === "string" && init.body.length > 0) {
          try {
            parsedBody = JSON.parse(init.body)
          } catch {
            parsedBody = init.body
          }
        }
        instrumented.counters.wsDoRpcs.push({ path, method, body: parsedBody })
        if (customWsDoHandler) {
          return customWsDoHandler(path, method, parsedBody)
        }
        if (path === "/presence/server") {
          return Response.json({ onlineUserIds: [...onlineServerUserIds] }, { status: 200 })
        }
        if (path.includes("/broadcast/community/message-delivery")) {
          return Response.json({ failedUserIds: [] }, { status: 200 })
        }
        return Response.json(
          {
            delivered: true,
            attempted: 1,
            sent: 1,
            allowed: true,
            remaining: 99,
            resetAt: Date.now() + 60_000,
          },
          { status: 200 },
        )
      },
    },
    TASK_QUEUE: {
      sendBatch: async (messages: unknown[]) => {
        instrumented.counters.queueBatches.push(messages)
      },
    },
  } as unknown as ApiEnv

  const [rwKey, roKey, coKey, hiddenKey] = await Promise.all([
    queries.communityMachine.mintAgentRunnerKey(db, { userId: "alice", machineId: "mach-alice", agentId: "bot-rw" }),
    queries.communityMachine.mintAgentRunnerKey(db, { userId: "alice", machineId: "mach-alice", agentId: "bot-ro" }),
    queries.communityMachine.mintAgentRunnerKey(db, { userId: "alice", machineId: "mach-alice", agentId: "bot-co" }),
    queries.communityMachine.mintAgentRunnerKey(db, { userId: "bob", machineId: "mach-bob", agentId: "bot-hidden" }),
  ])

  const aliceMachineBearer = "cmk_kernel_v2_alice_machine_secret_0001"
  const machineHash = await queries.communityMachine.hashCredential(aliceMachineBearer)
  sqlite.prepare(
    `INSERT INTO community_machine_credential (id, user_id, machine_id, credential_hash, do_name, created_at, last_used_at)
     VALUES ('cmk-alice-1', 'alice', 'mach-alice', ?, 'do-mach-alice', ?, ?)`,
  ).run(machineHash, oldIso, nowIso)

  instrumented.reset()

  const flushWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      const batch = waitUntilPromises.splice(0, waitUntilPromises.length)
      await Promise.allSettled(batch)
    }
  }

  return {
    sqlite,
    db,
    d1: instrumented.d1,
    counters: instrumented.counters,
    env,
    execCtx,
    tokens: {
      aliceCookie: signBetterAuthSessionCookie("tok-alice", KERNEL_TEST_SECRET),
      bobCookie: signBetterAuthSessionCookie("tok-bob", KERNEL_TEST_SECRET),
      carolCookie: signBetterAuthSessionCookie("tok-carol", KERNEL_TEST_SECRET),
      outsiderCookie: signBetterAuthSessionCookie("tok-outsider", KERNEL_TEST_SECRET),
      botRwBearer: rwKey.runnerKey,
      botRoBearer: roKey.runnerKey,
      botCoBearer: coKey.runnerKey,
      botHiddenBearer: hiddenKey.runnerKey,
      aliceMachineBearer,
    },
    ids: {
      serverId: "srv-kernel",
      pubChannelId: "ch-pub",
      privChannelId: "ch-priv",
      roChannelId: "ch-ro",
      forumChannelId: "ch-forum",
      forumPostId: "ch-forum-post",
      forumArchivedPostId: "ch-forum-archived",
      sideThreadId: "ch-side-thread",
      dmAbId: "ch-dm-ab",
      dmAliceBotId: "ch-dm-abot",
      groupDmId: "gdm00001",
      groupDmThreadId: "ch-gdm-thread",
      workThreadId: "ch-work",
      workProjectId: "wp-1",
      pubRootMessageId: "msg-pub-root",
      gdmRootMessageId: "msg-gdm-root",
    },
    callApi: (path, init) => Promise.resolve(app.fetch(new Request(`http://localhost:3000${path}`, init), env, execCtx)),
    humanHeaders: (cookie, extra) => ({
      cookie,
      origin: "http://localhost:3000",
      "content-type": "application/json",
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      ...extra,
    }),
    botHeaders: (bearer, extra) => ({
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      ...extra,
    }),
    workMachineHeaders: (workThreadId = "ch-work", extra) => ({
      authorization: `Bearer ${aliceMachineBearer}`,
      [WORK_THREAD_HEADER]: workThreadId,
      "content-type": "application/json",
      ...extra,
    }),
    flushWaitUntil,
    resetCounters: instrumented.reset,
    setWsDoHandler: (fn) => {
      customWsDoHandler = fn
    },
    setOnlineServerUsers: (userIds) => {
      onlineServerUserIds = [...userIds]
    },
    close: async () => {
      await flushWaitUntil()
      sqlite.close()
    },
  }
}
