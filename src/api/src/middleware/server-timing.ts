import { AsyncLocalStorage } from "node:async_hooks"
import type { ApiEnv } from "../types"

const ALLOWLISTED_SQL_VERB_RE = /^(SELECT|INSERT|UPDATE|DELETE|WITH|PRAGMA)\b/i
const SQL_IDENT_RE = /^[A-Za-z0-9_]{1,64}$/
const SAFE_SQL_LABEL_RE = /^(?:(?:SELECT|INSERT|UPDATE|DELETE|WITH|PRAGMA)(?: [A-Za-z0-9_]{1,64})?|SQL)$/

const SCHEMA_QUALIFIER_PREFIX = String.raw`(?:(?:"main"|` + "`main`" + String.raw`|\[main\]|main)\s*\.\s*)?`
const IDENT_CAPTURE = String.raw`(?:"([A-Za-z0-9_]{1,64})"|` + "`([A-Za-z0-9_]{1,64})`" + String.raw`|\[([A-Za-z0-9_]{1,64})\]|([A-Za-z0-9_]{1,64}))`

const SELECT_DELETE_TABLE_RE = new RegExp(
  String.raw`\bFROM\s+${SCHEMA_QUALIFIER_PREFIX}${IDENT_CAPTURE}`,
  "i",
)
const INSERT_TABLE_RE = new RegExp(
  String.raw`\bINTO\s+${SCHEMA_QUALIFIER_PREFIX}${IDENT_CAPTURE}`,
  "i",
)
const UPDATE_TABLE_RE = new RegExp(
  String.raw`^UPDATE\s+(?:OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\s+)?${SCHEMA_QUALIFIER_PREFIX}${IDENT_CAPTURE}`,
  "i",
)
const WITH_TABLE_RE = new RegExp(
  String.raw`\b(?:FROM|INTO|UPDATE)\s+${SCHEMA_QUALIFIER_PREFIX}${IDENT_CAPTURE}`,
  "i",
)
const PRAGMA_NAME_RE = new RegExp(
  String.raw`^PRAGMA\s+${SCHEMA_QUALIFIER_PREFIX}${IDENT_CAPTURE}`,
  "i",
)

const SQL_RESERVED_WORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "VALUES",
  "SET",
  "INTO",
  "AS",
  "ON",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "OUTER",
  "CROSS",
  "UNION",
  "ORDER",
  "GROUP",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "NULL",
  "TRUE",
  "FALSE",
  "DEFAULT",
  "RECURSIVE",
  "OR",
  "AND",
  "NOT",
  "BY",
  "IN",
  "IS",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
])

const NULL_BODY_STATUSES = new Set([204, 205, 304])

type CollectorGetter = () => ServerTimingCollector | undefined

const serverTimingStorage = new AsyncLocalStorage<ServerTimingCollector>()
const rawD1Statements = new WeakMap<D1PreparedStatement, D1PreparedStatement>()

function clampDurationMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return value
}

function formatDurationMs(value: number): string {
  return clampDurationMs(value).toFixed(2)
}

function stripSqlCommentsAndLiterals(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .replace(/'(?:''|[^'])*'/g, "''")
    .trim()
}

function extractCapturedIdent(match: RegExpExecArray | null): string | null {
  if (!match) return null
  const ident = match[1] ?? match[2] ?? match[3] ?? match[4] ?? ""
  if (!SQL_IDENT_RE.test(ident)) return null
  if (SQL_RESERVED_WORDS.has(ident.toUpperCase())) return null
  return ident
}

export function summarizeSqlForServerTiming(sql: string): string {
  if (typeof sql !== "string" || !sql) return "SQL"
  const scrubbed = stripSqlCommentsAndLiterals(sql)
  const verbMatch = ALLOWLISTED_SQL_VERB_RE.exec(scrubbed)
  if (!verbMatch) return "SQL"
  const verb = verbMatch[1]!.toUpperCase()

  let tableMatch: RegExpExecArray | null = null
  if (verb === "SELECT" || verb === "DELETE") {
    tableMatch = SELECT_DELETE_TABLE_RE.exec(scrubbed)
  } else if (verb === "INSERT") {
    tableMatch = INSERT_TABLE_RE.exec(scrubbed)
  } else if (verb === "UPDATE") {
    tableMatch = UPDATE_TABLE_RE.exec(scrubbed)
  } else if (verb === "WITH") {
    tableMatch = WITH_TABLE_RE.exec(scrubbed)
  } else if (verb === "PRAGMA") {
    tableMatch = PRAGMA_NAME_RE.exec(scrubbed)
  }

  const table = extractCapturedIdent(tableMatch)
  const candidate = table ? `${verb} ${table}` : verb
  return SAFE_SQL_LABEL_RE.test(candidate) ? candidate : "SQL"
}

export class ServerTimingCollector {
  private readonly startedAt: number
  private sealed = false
  private authDepth = 0
  private authStartedAt = 0
  private authCalls = 0
  private authTotalMs = 0
  private d1Count = 0
  private d1TotalMs = 0
  private d1MaxMs = -1
  private d1MaxDesc: string | null = null
  private wsDoCount = 0
  private wsDoTotalMs = 0

  constructor(startedAt: number = performance.now()) {
    this.startedAt = startedAt
  }

  isSealed(): boolean {
    return this.sealed
  }

  seal(): void {
    this.sealed = true
  }

  beginAuth(): () => void {
    if (this.sealed) return () => undefined
    this.authDepth += 1
    if (this.authDepth === 1) {
      this.authStartedAt = performance.now()
    }
    let ended = false
    return () => {
      if (ended) return
      ended = true
      if (this.authDepth <= 0) return
      this.authDepth -= 1
      if (this.authDepth === 0 && !this.sealed) {
        this.authCalls += 1
        this.authTotalMs += clampDurationMs(performance.now() - this.authStartedAt)
      }
    }
  }

  recordD1(durationMs: number, label: string): void {
    if (this.sealed) return
    const dur = clampDurationMs(durationMs)
    this.d1Count += 1
    this.d1TotalMs += dur
    if (this.d1MaxDesc === null || dur > this.d1MaxMs) {
      this.d1MaxMs = dur
      this.d1MaxDesc = label
    }
  }

  recordWsDo(durationMs: number): void {
    if (this.sealed) return
    this.wsDoCount += 1
    this.wsDoTotalMs += clampDurationMs(durationMs)
  }

  formatHeader(now: number = performance.now()): string {
    const parts: string[] = [`total;dur=${formatDurationMs(now - this.startedAt)}`]
    if (this.authCalls > 0) {
      parts.push(`auth;dur=${formatDurationMs(this.authTotalMs)}`)
    }
    if (this.d1Count > 0) {
      parts.push(`d1;dur=${formatDurationMs(this.d1TotalMs)};desc="n=${this.d1Count}"`)
      const maxDesc = this.d1MaxDesc ?? "SQL"
      parts.push(`d1_max;dur=${formatDurationMs(Math.max(0, this.d1MaxMs))};desc="${maxDesc}"`)
    }
    if (this.wsDoCount > 0) {
      parts.push(`ws_do;dur=${formatDurationMs(this.wsDoTotalMs)};desc="n=${this.wsDoCount}"`)
    }
    return parts.join(", ")
  }
}

export function isServerTimingEnabled(
  env: Pick<ApiEnv, "ENABLE_SERVER_TIMING"> | undefined,
): boolean {
  return env?.ENABLE_SERVER_TIMING === "1"
}

export function shouldInstrumentServerTiming(request: Request, url: URL): boolean {
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return false
  }
  return url.pathname === "/api" || url.pathname.startsWith("/api/")
}

function getActiveCollector(): ServerTimingCollector | undefined {
  return serverTimingStorage.getStore()
}

export function beginAuthTiming(): (() => void) | null {
  const collector = serverTimingStorage.getStore()
  if (!collector || collector.isSealed()) return null
  return collector.beginAuth()
}

async function timeD1Operation<T>(
  getCollector: CollectorGetter,
  label: string,
  operation: () => Promise<T>,
): Promise<T> {
  const collector = getCollector()
  if (!collector || collector.isSealed()) {
    return await operation()
  }
  const startedAt = performance.now()
  try {
    return await operation()
  } finally {
    collector.recordD1(performance.now() - startedAt, label)
  }
}

function unwrapD1Statement(statement: D1PreparedStatement): D1PreparedStatement {
  return rawD1Statements.get(statement) ?? statement
}

function bindNativeMember(target: object, value: unknown): unknown {
  if (typeof value === "function") {
    return (value as (...args: unknown[]) => unknown).bind(target)
  }
  return value
}

function invokeNative<TResult>(
  target: object,
  method: string,
  args: unknown[] = [],
): TResult {
  const fn = Reflect.get(target, method, target) as (...params: unknown[]) => TResult
  return fn.apply(target, args)
}

function wrapD1PreparedStatement(
  nativeStmt: D1PreparedStatement,
  label: string,
  getCollector: CollectorGetter,
): D1PreparedStatement {
  function first<T = unknown>(colName: string): Promise<T | null>
  function first<T = Record<string, unknown>>(): Promise<T | null>
  function first<T = unknown>(colName?: string): Promise<T | null> {
    return timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<T | null>>(
        nativeStmt,
        "first",
        colName !== undefined ? [colName] : [],
      ),
    )
  }

  function raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>
  function raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>
  function raw<T = unknown[]>(
    options?: { columnNames?: boolean },
  ): Promise<[string[], ...T[]] | T[]> {
    if (options?.columnNames === true) {
      return timeD1Operation(getCollector, label, () =>
        invokeNative<Promise<[string[], ...T[]]>>(nativeStmt, "raw", [{ columnNames: true }]),
      )
    }
    if (options !== undefined) {
      return timeD1Operation(getCollector, label, () =>
        invokeNative<Promise<T[]>>(nativeStmt, "raw", [{ columnNames: false }]),
      )
    }
    return timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<T[]>>(nativeStmt, "raw"),
    )
  }

  const bind = (...values: unknown[]): D1PreparedStatement =>
    wrapD1PreparedStatement(
      invokeNative<D1PreparedStatement>(nativeStmt, "bind", values),
      label,
      getCollector,
    )

  const run = <T = Record<string, unknown>>(): Promise<D1Result<T>> =>
    timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<D1Result<T>>>(nativeStmt, "run"),
    )

  const all = <T = Record<string, unknown>>(): Promise<D1Result<T>> =>
    timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<D1Result<T>>>(nativeStmt, "all"),
    )

  const wrapped = new Proxy(Object.create(nativeStmt) as D1PreparedStatement, {
    get(_target, prop) {
      if (prop === "bind") return bind
      if (prop === "first") return first
      if (prop === "run") return run
      if (prop === "all") return all
      if (prop === "raw") return raw
      return bindNativeMember(nativeStmt, Reflect.get(nativeStmt, prop, nativeStmt))
    },
  })

  rawD1Statements.set(wrapped, nativeStmt)
  return wrapped
}

function wrapD1Session(
  nativeSession: D1DatabaseSession,
  getCollector: CollectorGetter,
): D1DatabaseSession {
  const prepare = (query: string): D1PreparedStatement => {
    const label = summarizeSqlForServerTiming(query)
    return wrapD1PreparedStatement(
      invokeNative<D1PreparedStatement>(nativeSession, "prepare", [query]),
      label,
      getCollector,
    )
  }

  const batch = <T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    const nativeStatements = statements.map(unwrapD1Statement)
    const label = `batch(${nativeStatements.length})`
    return timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<D1Result<T>[]>>(nativeSession, "batch", [nativeStatements]),
    )
  }

  const getBookmark = (): D1SessionBookmark | null =>
    invokeNative<D1SessionBookmark | null>(nativeSession, "getBookmark")

  return new Proxy(Object.create(nativeSession) as D1DatabaseSession, {
    get(_target, prop) {
      if (prop === "prepare") return prepare
      if (prop === "batch") return batch
      if (prop === "getBookmark") return getBookmark
      return bindNativeMember(nativeSession, Reflect.get(nativeSession, prop, nativeSession))
    },
  })
}

export function wrapD1ForServerTiming(
  nativeDb: D1Database,
  getCollector: CollectorGetter = getActiveCollector,
): D1Database {
  const prepare = (query: string): D1PreparedStatement => {
    const label = summarizeSqlForServerTiming(query)
    return wrapD1PreparedStatement(
      invokeNative<D1PreparedStatement>(nativeDb, "prepare", [query]),
      label,
      getCollector,
    )
  }

  const batch = <T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
    const nativeStatements = statements.map(unwrapD1Statement)
    const label = `batch(${nativeStatements.length})`
    return timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<D1Result<T>[]>>(nativeDb, "batch", [nativeStatements]),
    )
  }

  const exec = (query: string): Promise<D1ExecResult> => {
    const label = summarizeSqlForServerTiming(query)
    return timeD1Operation(getCollector, label, () =>
      invokeNative<Promise<D1ExecResult>>(nativeDb, "exec", [query]),
    )
  }

  const withSession = (
    constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint,
  ): D1DatabaseSession => {
    const nativeSession = invokeNative<D1DatabaseSession>(
      nativeDb,
      "withSession",
      constraintOrBookmark !== undefined ? [constraintOrBookmark] : [],
    )
    return wrapD1Session(nativeSession, getCollector)
  }

  const dump = (): Promise<ArrayBuffer> =>
    timeD1Operation(getCollector, "SQL", () =>
      invokeNative<Promise<ArrayBuffer>>(nativeDb, "dump"),
    )

  return new Proxy(Object.create(nativeDb) as D1Database, {
    get(_target, prop) {
      if (prop === "prepare") return prepare
      if (prop === "batch") return batch
      if (prop === "exec") return exec
      if (prop === "withSession") return withSession
      if (prop === "dump") return dump
      return bindNativeMember(nativeDb, Reflect.get(nativeDb, prop, nativeDb))
    },
  })
}

export function wrapFetcherForServerTiming(
  nativeFetcher: Fetcher,
  getCollector: CollectorGetter = getActiveCollector,
): Fetcher {
  const boundFetch = nativeFetcher.fetch.bind(nativeFetcher)
  const boundConnect =
    typeof nativeFetcher.connect === "function"
      ? nativeFetcher.connect.bind(nativeFetcher)
      : undefined

  const timedFetch: Fetcher["fetch"] = async (input, init) => {
    const collector = getCollector()
    if (!collector || collector.isSealed()) {
      return init !== undefined ? boundFetch(input, init) : boundFetch(input)
    }
    const startedAt = performance.now()
    try {
      return await (init !== undefined ? boundFetch(input, init) : boundFetch(input))
    } finally {
      collector.recordWsDo(performance.now() - startedAt)
    }
  }

  return new Proxy(Object.create(nativeFetcher) as Fetcher, {
    get(_target, prop) {
      if (prop === "fetch") return timedFetch
      if (prop === "connect" && boundConnect) return boundConnect
      return bindNativeMember(nativeFetcher, Reflect.get(nativeFetcher, prop, nativeFetcher))
    },
  })
}

export function appendServerTimingHeader(response: Response, headerValue: string): Response {
  if (!headerValue || response.status < 200 || response.webSocket) {
    return response
  }
  const headers = new Headers(response.headers)
  headers.append("Server-Timing", headerValue)
  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function createInstrumentedEnv(env: ApiEnv): ApiEnv {
  const proto = Object.getPrototypeOf(env) as object | null
  const cloned = Object.create(proto) as Record<string, unknown>
  for (const key of Object.keys(env)) {
    cloned[key] = Reflect.get(env, key, env)
  }
  if (env.DB) {
    cloned.DB = wrapD1ForServerTiming(env.DB)
  }
  if (env.WS_DO_WORKER) {
    cloned.WS_DO_WORKER = wrapFetcherForServerTiming(env.WS_DO_WORKER)
  }
  return cloned as unknown as ApiEnv
}

export async function runWithServerTiming(
  env: ApiEnv,
  run: (instrumentedEnv: ApiEnv) => Promise<Response> | Response,
): Promise<Response> {
  const collector = new ServerTimingCollector()
  const instrumentedEnv = createInstrumentedEnv(env)
  return await serverTimingStorage.run(collector, async () => {
    let response: Response
    try {
      response = await run(instrumentedEnv)
    } finally {
      collector.seal()
    }
    return appendServerTimingHeader(response, collector.formatHeader())
  })
}
