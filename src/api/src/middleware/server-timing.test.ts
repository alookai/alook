import { Hono } from "hono"
import { describe, expect, it, vi } from "vitest"
import { app } from "../app"
import worker from "../index"
import type { ApiEnv, AppEnv } from "../types"
import {
  requireAutomationManagementAuth,
  requireHumanAuth,
} from "./auth"
import {
  appendServerTimingHeader,
  isServerTimingEnabled,
  runWithServerTiming,
  ServerTimingCollector,
  shouldInstrumentServerTiming,
  summarizeSqlForServerTiming,
  wrapD1ForServerTiming,
  wrapFetcherForServerTiming,
} from "./server-timing"

type WorkerRequest = Parameters<NonNullable<ExportedHandler<ApiEnv>["fetch"]>>[0]

function createStrictReceiverD1Mock(options?: {
  delayMsBySql?: (sql: string) => number
  failSql?: (sql: string) => boolean
}) {
  const nativeStmts = new WeakSet<object>()
  const batchReceivedNativeChecks: boolean[] = []
  let lastBookmark: string | null = null

  const makeStmt = (sql: string, boundValues: unknown[] = []): D1PreparedStatement => {
    const stmt: D1PreparedStatement = {
      bind(...values: unknown[]) {
        if (this !== stmt) throw new TypeError("Illegal invocation")
        return makeStmt(sql, values)
      },
      async first<T = unknown>(colName?: string): Promise<T | null> {
        if (this !== stmt) throw new TypeError("Illegal invocation")
        const delay = options?.delayMsBySql?.(sql) ?? 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        if (options?.failSql?.(sql)) throw new Error("D1 first failed")
        return (colName ? `${colName}:${boundValues.join(",")}` : { ok: true, bound: boundValues }) as T
      },
      async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        if (this !== stmt) throw new TypeError("Illegal invocation")
        const delay = options?.delayMsBySql?.(sql) ?? 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        if (options?.failSql?.(sql)) throw new Error("D1 run failed")
        return { success: true, results: [], meta: {} } as unknown as D1Result<T>
      },
      async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
        if (this !== stmt) throw new TypeError("Illegal invocation")
        const delay = options?.delayMsBySql?.(sql) ?? 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        if (options?.failSql?.(sql)) throw new Error("D1 all failed")
        return { success: true, results: [], meta: {} } as unknown as D1Result<T>
      },
      async raw<T = unknown[]>(rawOpts?: { columnNames?: boolean }): Promise<any> {
        if (this !== stmt) throw new TypeError("Illegal invocation")
        const delay = options?.delayMsBySql?.(sql) ?? 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        if (options?.failSql?.(sql)) throw new Error("D1 raw failed")
        if (rawOpts?.columnNames) return [["col"], [1]] as unknown as [string[], ...T[]]
        return [[1]] as unknown as T[]
      },
    }
    nativeStmts.add(stmt)
    return stmt
  }

  const makeSession = (constraint?: string): D1DatabaseSession => {
    const session: D1DatabaseSession = {
      prepare(query: string) {
        if (this !== session) throw new TypeError("Illegal invocation")
        lastBookmark = `bm:${constraint ?? "default"}`
        return makeStmt(query)
      },
      async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        if (this !== session) throw new TypeError("Illegal invocation")
        const allNative = statements.every((stmt) => nativeStmts.has(stmt))
        batchReceivedNativeChecks.push(allNative)
        if (!allNative) {
          throw new TypeError("Failed to execute 'batch': parameter is not native D1PreparedStatement")
        }
        const delay = options?.delayMsBySql?.("BATCH") ?? 0
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
        lastBookmark = `bm:batch:${statements.length}`
        return statements.map(() => ({ success: true, results: [], meta: {} }) as unknown as D1Result<T>)
      },
      getBookmark() {
        if (this !== session) throw new TypeError("Illegal invocation")
        return lastBookmark
      },
    }
    return session
  }

  const db = {
    prepare(query: string) {
      if (this !== db) throw new TypeError("Illegal invocation")
      return makeStmt(query)
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      if (this !== db) throw new TypeError("Illegal invocation")
      const allNative = statements.every((stmt) => nativeStmts.has(stmt))
      batchReceivedNativeChecks.push(allNative)
      if (!allNative) {
        throw new TypeError("Failed to execute 'batch': parameter is not native D1PreparedStatement")
      }
      const delay = options?.delayMsBySql?.("BATCH") ?? 0
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      return statements.map(() => ({ success: true, results: [], meta: {} }) as unknown as D1Result<T>)
    },
    async exec(query: string): Promise<D1ExecResult> {
      if (this !== db) throw new TypeError("Illegal invocation")
      const delay = options?.delayMsBySql?.(query) ?? 0
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      return { count: 1, duration: 1 }
    },
    withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint) {
      if (this !== db) throw new TypeError("Illegal invocation")
      return makeSession(constraintOrBookmark)
    },
    async dump(): Promise<ArrayBuffer> {
      if (this !== db) throw new TypeError("Illegal invocation")
      return new ArrayBuffer(8)
    },
  }

  return {
    db: Object.freeze(db) as unknown as D1Database,
    batchReceivedNativeChecks,
  }
}

function createStrictReceiverFetcherMock(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const fetcher = {
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (this !== fetcher) throw new TypeError("Illegal invocation")
      return await handler(input, init)
    },
    connect() {
      if (this !== fetcher) throw new TypeError("Illegal invocation")
      return {} as Socket
    },
  }
  return Object.freeze(fetcher) as unknown as Fetcher
}

describe("Server-Timing staging-only instrumentation", () => {
  describe("staging gate and request eligibility", () => {
    it("enables instrumentation strictly when ENABLE_SERVER_TIMING === '1'", () => {
      expect(isServerTimingEnabled(undefined)).toBe(false)
      expect(isServerTimingEnabled({})).toBe(false)
      expect(isServerTimingEnabled({ ENABLE_SERVER_TIMING: "" })).toBe(false)
      expect(isServerTimingEnabled({ ENABLE_SERVER_TIMING: "0" })).toBe(false)
      expect(isServerTimingEnabled({ ENABLE_SERVER_TIMING: "true" })).toBe(false)
      expect(isServerTimingEnabled({ ENABLE_SERVER_TIMING: "1" })).toBe(true)
    })

    it("instruments only HTTP /api/* requests and skips WebSocket upgrades and non-/api/* paths", () => {
      const apiReq = new Request("https://staging.alook.ai/api/community/users/me")
      expect(shouldInstrumentServerTiming(apiReq, new URL(apiReq.url))).toBe(true)

      const publicApiReq = new Request("https://alook.page/api/public/pages/abc")
      expect(shouldInstrumentServerTiming(publicApiReq, new URL(publicApiReq.url))).toBe(true)

      for (const upgradeValue of ["websocket", "WebSocket", "WEBSOCKET"]) {
        const wsReq = new Request("https://staging.alook.ai/api/ws/user?userId=u1", {
          headers: { Upgrade: upgradeValue },
        })
        expect(shouldInstrumentServerTiming(wsReq, new URL(wsReq.url)), upgradeValue).toBe(false)

        const wsOnApiReq = new Request("https://staging.alook.ai/api/health", {
          headers: { Upgrade: upgradeValue },
        })
        expect(shouldInstrumentServerTiming(wsOnApiReq, new URL(wsOnApiReq.url))).toBe(false)
      }

      for (const url of [
        "https://alook.page/robots.txt",
        "https://alook.page/alook.svg",
        "https://alook.page/favicon.ico",
        `https://alook.page/${"A".repeat(43)}`,
        `https://staging.alook.ai/p/${"A".repeat(43)}`,
        "https://staging.alook.ai/auth/native/callback",
        "https://staging.alook.ai/c/preview/att-1",
      ]) {
        const req = new Request(url)
        expect(shouldInstrumentServerTiming(req, new URL(url)), url).toBe(false)
      }
    })

    it("bypasses binding wrapping and emits zero Server-Timing header when disabled", async () => {
      const { db } = createStrictReceiverD1Mock()
      const wsDo = createStrictReceiverFetcherMock(async () => Response.json({ ok: true }))
      const observedEnvs: ApiEnv[] = []

      const fetchSpy = vi.spyOn(app, "fetch").mockImplementation(async (_req, env) => {
        observedEnvs.push(env as ApiEnv)
        return Response.json({ status: "ok" })
      })

      try {
        for (const flag of [undefined, "0", "false", "true"]) {
          observedEnvs.length = 0
          const inputEnv = {
            DB: db,
            WS_DO_WORKER: wsDo,
            ...(flag !== undefined ? { ENABLE_SERVER_TIMING: flag } : {}),
          } as unknown as ApiEnv

          const res = await worker.fetch!(
            new Request("https://alook.ai/api/health") as WorkerRequest,
            inputEnv,
            {} as ExecutionContext,
          )
          expect(res.status).toBe(200)
          expect(res.headers.get("Server-Timing")).toBeNull()
          const observedEnv = observedEnvs[0]
          expect(observedEnv).toBe(inputEnv)
          expect(observedEnv?.DB).toBe(db)
          expect(observedEnv?.WS_DO_WORKER).toBe(wsDo)
        }
      } finally {
        fetchSpy.mockRestore()
      }
    })

    it("skips WebSocket upgrades and static public share assets even when ENABLE_SERVER_TIMING='1'", async () => {
      const wsFetch = vi.fn(async (input: string | Request) => {
        if (typeof input === "string" && input.endsWith("/rate-limit/check")) {
          return Response.json({ allowed: true })
        }
        return new Response(null, { status: 200 })
      })
      const env = {
        ENABLE_SERVER_TIMING: "1",
        WS_DO_WORKER: { fetch: wsFetch },
      } as unknown as ApiEnv

      const wsRes = await worker.fetch!(
        new Request("https://staging.alook.ai/api/ws/user?userId=u1", {
          headers: { Upgrade: "WebSocket" },
        }) as WorkerRequest,
        env,
        {} as ExecutionContext,
      )
      expect(wsRes.headers.get("Server-Timing")).toBeNull()
      expect(wsFetch.mock.calls.filter(([arg]) => arg instanceof Request)).toHaveLength(1)

      for (const assetUrl of [
        "https://alook.page/robots.txt",
        "https://alook.page/alook.svg",
        "https://alook.page/favicon.ico",
      ]) {
        const res = await worker.fetch!(
          new Request(assetUrl) as WorkerRequest,
          env,
          {} as ExecutionContext,
        )
        expect(res.headers.get("Server-Timing"), assetUrl).toBeNull()
      }
    })
  })

  describe("strict allowlist SQL verb + table summarizer (zero PII)", () => {
    it("extracts allowlisted SQL verbs and primary table identifiers across identifier quote styles", () => {
      expect(summarizeSqlForServerTiming('SELECT "id" FROM "community_message" WHERE id = ?')).toBe(
        "SELECT community_message",
      )
      expect(summarizeSqlForServerTiming("select * from `user` where email = ?")).toBe("SELECT user")
      expect(summarizeSqlForServerTiming("SELECT id FROM [session] WHERE token = ?")).toBe(
        "SELECT session",
      )
      expect(summarizeSqlForServerTiming('SELECT id FROM main."community_channel" LIMIT 10')).toBe(
        "SELECT community_channel",
      )
      expect(summarizeSqlForServerTiming("SELECT 1")).toBe("SELECT")
      expect(
        summarizeSqlForServerTiming(
          'INSERT INTO "community_message" ("id", "content") VALUES (?, ?)',
        ),
      ).toBe("INSERT community_message")
      expect(
        summarizeSqlForServerTiming(
          'INSERT OR IGNORE INTO "community_channel_member" (channel_id, user_id) VALUES (?, ?)',
        ),
      ).toBe("INSERT community_channel_member")
      expect(
        summarizeSqlForServerTiming('UPDATE "community_channel" SET name = ? WHERE id = ?'),
      ).toBe("UPDATE community_channel")
      expect(
        summarizeSqlForServerTiming('UPDATE OR REPLACE main."community_read_state" SET seq = ?'),
      ).toBe("UPDATE community_read_state")
      expect(summarizeSqlForServerTiming('DELETE FROM "session" WHERE token = ?')).toBe(
        "DELETE session",
      )
      expect(
        summarizeSqlForServerTiming(
          'WITH latest AS (SELECT id FROM "community_message" WHERE channel_id = ?) SELECT * FROM latest',
        ),
      ).toBe("WITH community_message")
      expect(summarizeSqlForServerTiming('PRAGMA table_info("user")')).toBe("PRAGMA table_info")
      expect(summarizeSqlForServerTiming("CREATE TABLE secret_tbl (id TEXT)")).toBe("SQL")
      expect(summarizeSqlForServerTiming("BEGIN IMMEDIATE")).toBe("SQL")
      expect(summarizeSqlForServerTiming("")).toBe("SQL")
    })

    it("never leaks string literals, comments, bind values, tokens, emails, cookies, or invalid characters", () => {
      const sensitiveQueries = [
        `SELECT 'FROM leaked_secret_table Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb' AS x FROM "community_message" WHERE email = 'alice@example.com'`,
        `/* FROM fake_comment_table secret=hunter2 */ SELECT id FROM "user" WHERE token = 'cmk_supersecret123'`,
        `-- FROM line_comment_table\nDELETE FROM "session" WHERE cookie = '__Secure-better-auth.session_token=secret'`,
        `SELECT * FROM "bad;table\"name" WHERE id = 'user-uuid-1234'`,
        `SELECT * FROM "${"a".repeat(80)}" WHERE id = ?`,
        `SELECT FROM WHERE`,
      ]

      for (const query of sensitiveQueries) {
        const summary = summarizeSqlForServerTiming(query)
        expect(summary).toMatch(
          /^(?:(?:SELECT|INSERT|UPDATE|DELETE|WITH|PRAGMA)(?: [A-Za-z0-9_]{1,64})?|SQL)$/,
        )
        expect(summary).not.toContain("leaked_secret_table")
        expect(summary).not.toContain("fake_comment_table")
        expect(summary).not.toContain("line_comment_table")
        expect(summary).not.toContain("alice@example.com")
        expect(summary).not.toContain("hunter2")
        expect(summary).not.toContain("cmk_supersecret123")
        expect(summary).not.toContain("session_token")
        expect(summary).not.toContain("eyJ")
        expect(summary).not.toContain("user-uuid-1234")
      }

      expect(summarizeSqlForServerTiming(sensitiveQueries[0]!)).toBe("SELECT community_message")
      expect(summarizeSqlForServerTiming(sensitiveQueries[1]!)).toBe("SELECT user")
      expect(summarizeSqlForServerTiming(sensitiveQueries[2]!)).toBe("DELETE session")
      expect(summarizeSqlForServerTiming(sensitiveQueries[3]!)).toBe("SELECT")
      expect(summarizeSqlForServerTiming(sensitiveQueries[4]!)).toBe("SELECT")
      expect(summarizeSqlForServerTiming(sensitiveQueries[5]!)).toBe("SELECT")
    })
  })

  describe("workerd-safe D1 and Fetcher wrappers", () => {
    it("binds native D1Database and D1DatabaseSession methods, unwraps batch statements, and tracks d1 + d1_max", async () => {
      const { db, batchReceivedNativeChecks } = createStrictReceiverD1Mock({
        delayMsBySql: (sql) => {
          if (sql.includes("slow_table")) return 15
          return 0
        },
        failSql: (sql) => sql.includes("failing_table"),
      })

      const collector = new ServerTimingCollector()
      const wrappedDb = wrapD1ForServerTiming(db, () => collector)

      await wrappedDb.prepare('SELECT id FROM "user" WHERE id = ?').bind("u-1").first()
      await wrappedDb.prepare('SELECT id FROM "slow_table" WHERE id = ?').bind("s-1").all()
      await wrappedDb.prepare('INSERT INTO "audit_log" (id) VALUES (?)').bind("a-1").run()
      await wrappedDb.prepare('SELECT id FROM "community_channel"').raw()
      await wrappedDb.prepare('SELECT id FROM "community_channel"').raw({ columnNames: true })
      await wrappedDb.exec('PRAGMA foreign_keys = ON')

      const s1 = wrappedDb.prepare('INSERT INTO "community_message" (id) VALUES (?)').bind("m-1")
      const s2 = wrappedDb.prepare('UPDATE "community_channel" SET seq = ?').bind(2)
      await wrappedDb.batch([s1, s2])

      const session = wrappedDb.withSession("first-primary")
      const ss1 = session.prepare('SELECT id FROM "session" WHERE token = ?').bind("tok-secret")
      await ss1.first("id")
      const ss2 = session.prepare('UPDATE "session" SET updated_at = ?').bind("now")
      await session.batch([ss1, ss2])
      expect(session.getBookmark()).toBe("bm:batch:2")

      const dumpMethod = Reflect.get(wrappedDb, "dump") as () => Promise<ArrayBuffer>
      const dumped = await dumpMethod()
      expect(dumped.byteLength).toBe(8)

      await expect(
        wrappedDb.prepare('SELECT id FROM "failing_table"').first(),
      ).rejects.toThrow("D1 first failed")

      expect(batchReceivedNativeChecks).toEqual([true, true])

      const header = collector.formatHeader()
      expect(header).toMatch(/d1;dur=\d+\.\d{2};desc="n=11"/)
      expect(header).toMatch(/d1_max;dur=\d+\.\d{2};desc="SELECT slow_table"/)
      expect(header).not.toContain("tok-secret")
      expect(header).not.toContain("u-1")
    })

    it("records batch(<k>) as d1_max when batch is the slowest D1 call", async () => {
      const { db } = createStrictReceiverD1Mock({
        delayMsBySql: (sql) => (sql === "BATCH" ? 12 : 0),
      })
      const collector = new ServerTimingCollector()
      const wrappedDb = wrapD1ForServerTiming(db, () => collector)
      const session = wrappedDb.withSession("first-unconstrained")

      const stmts = [
        session.prepare('SELECT id FROM "user"').bind(),
        session.prepare('SELECT id FROM "community_channel"').bind(),
        session.prepare('SELECT id FROM "community_message"').bind(),
      ]
      await session.batch(stmts)

      const header = collector.formatHeader()
      expect(header).toMatch(/d1;dur=\d+\.\d{2};desc="n=1"/)
      expect(header).toMatch(/d1_max;dur=\d+\.\d{2};desc="batch\(3\)"/)
    })

    it("binds Fetcher methods without consuming request or response bodies and records rejected fetches", async () => {
      const receivedBodies: string[] = []
      let callCount = 0
      const nativeFetcher = createStrictReceiverFetcherMock(async (input) => {
        callCount += 1
        if (callCount === 2) throw new Error("ws-do upstream timeout")
        if (input instanceof Request) {
          expect(input.bodyUsed).toBe(false)
          receivedBodies.push(await input.text())
        }
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"ok":true}'))
              controller.close()
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      })

      const collector = new ServerTimingCollector()
      const wrappedFetcher = wrapFetcherForServerTiming(nativeFetcher, () => collector)

      const req = new Request("http://internal/broadcast/community/message-delivery", {
        method: "POST",
        body: JSON.stringify({ hello: "world" }),
      })
      const res = await wrappedFetcher.fetch(req)
      expect(res.bodyUsed).toBe(false)
      await expect(res.json()).resolves.toEqual({ ok: true })
      expect(receivedBodies).toEqual(['{"hello":"world"}'])

      await expect(wrappedFetcher.fetch("http://internal/presence/users")).rejects.toThrow(
        "ws-do upstream timeout",
      )
      expect(wrappedFetcher.connect("example.com:443")).toEqual({})

      const header = collector.formatHeader()
      expect(header).toMatch(/ws_do;dur=\d+\.\d{2};desc="n=2"/)
    })
  })

  describe("safe Response header attachment", () => {
    it("handles immutable headers, 204/304 empty bodies, streaming bodies, multiple Set-Cookie, and existing Server-Timing", async () => {
      const immutableHeaders = new Headers({
        "Cache-Control": "private, no-store",
        Vary: "Cookie, Authorization",
        "Server-Timing": "edge;dur=1.20",
      })
      immutableHeaders.append("Set-Cookie", "a=1; Path=/; HttpOnly")
      immutableHeaders.append("Set-Cookie", "b=2; Path=/; Secure")
      const throwingHeaders = new Proxy(immutableHeaders, {
        get(target, prop) {
          if (prop === "set" || prop === "append" || prop === "delete") {
            return () => {
              throw new TypeError("Can't modify immutable headers")
            }
          }
          const val = Reflect.get(target, prop, target)
          return typeof val === "function" ? val.bind(target) : val
        },
      })

      const streamRes = new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("chunk-1"))
            controller.enqueue(new TextEncoder().encode("-chunk-2"))
            controller.close()
          },
        }),
        { status: 200 },
      )
      Object.defineProperty(streamRes, "headers", { value: throwingHeaders })

      const out = appendServerTimingHeader(streamRes, 'total;dur=10.50, d1;dur=4.00;desc="n=2"')
      expect(out.status).toBe(200)
      expect(out.headers.get("Cache-Control")).toBe("private, no-store")
      expect(out.headers.get("Vary")).toBe("Cookie, Authorization")
      expect(out.headers.getSetCookie()).toEqual([
        "a=1; Path=/; HttpOnly",
        "b=2; Path=/; Secure",
      ])
      expect(out.headers.get("Server-Timing")).toBe(
        'edge;dur=1.20, total;dur=10.50, d1;dur=4.00;desc="n=2"',
      )
      await expect(out.text()).resolves.toBe("chunk-1-chunk-2")

      for (const status of [204, 205, 304]) {
        const empty = new Response(null, {
          status,
          headers: { ETag: '"etag-123"', "Cache-Control": "private, max-age=60" },
        })
        const timedEmpty = appendServerTimingHeader(empty, "total;dur=1.00")
        expect(timedEmpty.status).toBe(status)
        expect(timedEmpty.body).toBeNull()
        expect(timedEmpty.headers.get("ETag")).toBe('"etag-123"')
        expect(timedEmpty.headers.get("Server-Timing")).toBe("total;dur=1.00")
      }

      for (const status of [401, 403, 404, 500]) {
        const errRes = Response.json({ error: "fail" }, { status })
        const timedErr = appendServerTimingHeader(errRes, "total;dur=2.50")
        expect(timedErr.status).toBe(status)
        expect(timedErr.headers.get("Server-Timing")).toBe("total;dur=2.50")
        await expect(timedErr.json()).resolves.toEqual({ error: "fail" })
      }
    })
  })

  describe("auth timing hooks, isolation, and end-to-end worker flow", () => {
    it("measures pre-next auth duration (including early rejections) without double-counting nested wrappers", async () => {
      const testApp = new Hono<AppEnv>()
        .get("/api/human", requireHumanAuth(), async (c) => {
          await new Promise((resolve) => setTimeout(resolve, 15))
          return c.json({ ok: true })
        })
        .get("/api/mgmt", requireAutomationManagementAuth(), (c) => c.json({ ok: true }))

      const { db } = createStrictReceiverD1Mock()
      const env = {
        DB: db,
        ENABLE_SERVER_TIMING: "1",
        BETTER_AUTH_SECRET: "unit-test-secret",
      } as unknown as ApiEnv

      const unauthRes = await runWithServerTiming(env, (instEnv) =>
        Promise.resolve(testApp.fetch(new Request("https://staging.alook.ai/api/human"), instEnv)),
      )
      expect(unauthRes.status).toBe(401)
      const unauthHeader = unauthRes.headers.get("Server-Timing") ?? ""
      expect(unauthHeader).toMatch(/^total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}$/)

      const forbiddenRes = await runWithServerTiming(env, (instEnv) =>
        Promise.resolve(
          testApp.fetch(
            new Request("https://staging.alook.ai/api/mgmt", {
              headers: { "X-Alook-Bot-Id": "bot-1" },
            }),
            instEnv,
          ),
        ),
      )
      expect(forbiddenRes.status).toBe(403)
      const forbiddenHeader = forbiddenRes.headers.get("Server-Timing") ?? ""
      expect(forbiddenHeader).toMatch(/^total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}$/)
    })

    it("isolates concurrent requests via AsyncLocalStorage and seals collectors after response", async () => {
      const { db } = createStrictReceiverD1Mock()
      const wsDo = createStrictReceiverFetcherMock(async () => Response.json({ ok: true }))
      const env = { DB: db, WS_DO_WORKER: wsDo, ENABLE_SERVER_TIMING: "1" } as unknown as ApiEnv

      let capturedDbA: D1Database | undefined
      const [resA, resB] = await Promise.all([
        runWithServerTiming(env, async (instEnv) => {
          capturedDbA = instEnv.DB
          await instEnv.DB.prepare('SELECT id FROM "user"').first()
          await new Promise((resolve) => setTimeout(resolve, 10))
          await instEnv.WS_DO_WORKER.fetch("http://internal/presence/users")
          return Response.json({ req: "A" })
        }),
        runWithServerTiming(env, async (instEnv) => {
          await instEnv.DB.prepare('SELECT id FROM "community_message"').all()
          await instEnv.DB.prepare('INSERT INTO "community_message" (id) VALUES (?)').bind("m1").run()
          return Response.json({ req: "B" })
        }),
      ])

      const headerA = resA.headers.get("Server-Timing") ?? ""
      const headerB = resB.headers.get("Server-Timing") ?? ""
      expect(headerA).toContain('d1;dur=')
      expect(headerA).toContain('desc="n=1"')
      expect(headerA).toContain('desc="SELECT user"')
      expect(headerA).toContain('ws_do;dur=')
      expect(headerA).toContain('desc="n=1"')

      expect(headerB).toContain('desc="n=2"')
      expect(headerB).toContain("community_message")
      expect(headerB).not.toContain("ws_do")

      await expect(capturedDbA!.prepare('SELECT id FROM "user"').first()).resolves.toBeTruthy()
    })

    it("emits Server-Timing on worker.fetch HTTP /api/* error and success responses when enabled", async () => {
      const { db } = createStrictReceiverD1Mock()
      const wsDo = createStrictReceiverFetcherMock(async () => Response.json({ ok: true }))
      const env = {
        DB: db,
        WS_DO_WORKER: wsDo,
        ENABLE_SERVER_TIMING: "1",
        BETTER_AUTH_SECRET: "unit-secret",
      } as unknown as ApiEnv

      const healthRes = await worker.fetch!(
        new Request("https://staging.alook.ai/api/health") as WorkerRequest,
        env,
        {} as ExecutionContext,
      )
      expect(healthRes.status).toBe(200)
      expect(healthRes.headers.get("Server-Timing")).toMatch(/^total;dur=\d+\.\d{2}$/)

      const notFoundRes = await worker.fetch!(
        new Request("https://staging.alook.ai/api/nonexistent-route") as WorkerRequest,
        env,
        {} as ExecutionContext,
      )
      expect(notFoundRes.status).toBe(404)
      expect(notFoundRes.headers.get("Server-Timing")).toMatch(/^total;dur=\d+\.\d{2}$/)

      const unauthRes = await worker.fetch!(
        new Request("https://staging.alook.ai/api/community/users/me/read-state") as WorkerRequest,
        env,
        {} as ExecutionContext,
      )
      expect(unauthRes.status).toBe(400)
      expect(unauthRes.headers.get("Server-Timing")).toMatch(
        /^total;dur=\d+\.\d{2}, auth;dur=\d+\.\d{2}$/,
      )
    })
  })
})
