import type { DatabaseSync } from "node:sqlite"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { app } from "../app"
import { createThreadForUser } from "./create-channels"
import {
  createBudgetedD1,
  createMigratedBudgetSqlite,
  signBetterAuthSessionCookie,
} from "../../../shared/test/helpers/budget-d1"
import { makeApiEnv } from "../routes/route-test-helpers"
import type { ApiEnv } from "../types"

const TEST_SECRET = "thread-create-budget-secret"

function createWaveCountingD1(baseD1: D1Database, rttMs = 0) {
  let completedWaves = 0
  let batchCalls = 0
  const wait = () =>
    rttMs > 0 ? new Promise((resolve) => setTimeout(resolve, rttMs)) : Promise.resolve()

  const wrapStmt = (stmt: ReturnType<D1Database["prepare"]>): ReturnType<D1Database["prepare"]> => {
    const wrapped = {
      bind: (...args: unknown[]) => wrapStmt(stmt.bind(...args)),
      all: async () => {
        const res = await stmt.all()
        await wait()
        completedWaves += 1
        return res
      },
      first: async () => {
        const res = await stmt.first()
        await wait()
        completedWaves += 1
        return res
      },
      run: async () => {
        const res = await stmt.run()
        await wait()
        completedWaves += 1
        return res
      },
      raw: async () => {
        const res = await stmt.raw()
        await wait()
        completedWaves += 1
        return res
      },
      _execBatchSync: (stmt as unknown as { _execBatchSync: () => unknown })._execBatchSync,
    }
    return wrapped as unknown as ReturnType<D1Database["prepare"]>
  }

  const d1 = {
    ...baseD1,
    withSession: () => d1,
    prepare: (sqlText: string) => wrapStmt(baseD1.prepare(sqlText)),
    batch: async (stmts: Parameters<D1Database["batch"]>[0]) => {
      const res = await baseD1.batch(stmts)
      await wait()
      completedWaves += 1
      batchCalls += 1
      return res
    },
  } as unknown as D1Database

  return {
    d1,
    snapshot: () => ({ completedWaves, batchCalls }),
    reset: () => {
      completedWaves = 0
      batchCalls = 0
    },
  }
}

describe("createThreadForUser 3-wave D1 collapse, permission parity, and m.thread enrichment (real migrated SQLite)", () => {
  let sqlite: DatabaseSync
  let budgeted: ReturnType<typeof createBudgetedD1>
  let env: ApiEnv
  const waitUntilPromises: Promise<unknown>[] = []
  let wsBroadcasts: Array<{ url: string; body: string }> = []

  const execCtx = {
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise)
    },
    passThroughOnException: () => {},
  } as unknown as ExecutionContext

  const flushWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      const pending = waitUntilPromises.splice(0, waitUntilPromises.length)
      await Promise.allSettled(pending)
    }
  }

  const nowIso = "2026-10-01T00:00:00.000Z"
  const futureIso = new Date(Date.now() + 30 * 86_400_000).toISOString()

  const humanHeaders = (token: string) => ({
    cookie: signBetterAuthSessionCookie(token, TEST_SECRET),
    origin: "http://localhost:3000",
    "content-type": "application/json",
    [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
  })

  const callApi = (path: string, init?: RequestInit, overrideEnv?: ApiEnv) =>
    app.fetch(new Request(`http://localhost:3000${path}`, init), overrideEnv ?? env, execCtx)

  beforeAll(() => {
    sqlite = createMigratedBudgetSqlite()
    sqlite.exec(`
      INSERT INTO user (id, name, email, emailVerified, image, createdAt, updatedAt, discriminator, isBot, ownerUserId, deletedAt) VALUES
        ('u_owner', 'Owner', 'owner@t.test', 1, NULL, '${nowIso}', '${nowIso}', '0001', 0, NULL, NULL),
        ('u_member', 'Member', 'member@t.test', 1, NULL, '${nowIso}', '${nowIso}', '0002', 0, NULL, NULL),
        ('u_poster', 'Poster', 'poster@t.test', 1, NULL, '${nowIso}', '${nowIso}', '0003', 0, NULL, NULL),
        ('u_removed', 'Removed', 'removed@t.test', 1, NULL, '${nowIso}', '${nowIso}', '0004', 0, NULL, NULL),
        ('u_outsider', 'Outsider', 'outsider@t.test', 1, NULL, '${nowIso}', '${nowIso}', '0005', 0, NULL, NULL);

      INSERT INTO session (id, token, userId, expiresAt, createdAt, updatedAt, ipAddress, userAgent) VALUES
        ('sess_owner', 'tok_owner', 'u_owner', '${futureIso}', '${nowIso}', '${nowIso}', NULL, NULL),
        ('sess_member', 'tok_member', 'u_member', '${futureIso}', '${nowIso}', '${nowIso}', NULL, NULL),
        ('sess_poster', 'tok_poster', 'u_poster', '${futureIso}', '${nowIso}', '${nowIso}', NULL, NULL),
        ('sess_outsider', 'tok_outsider', 'u_outsider', '${futureIso}', '${nowIso}', '${nowIso}', NULL, NULL);

      INSERT INTO community_server (id, name, discriminator, description, owner_id, icon, created_at) VALUES
        ('srv_1', 'lab', '1234', '', 'u_owner', NULL, '${nowIso}');

      INSERT INTO community_server_member (id, server_id, user_id, role, joined_at) VALUES
        ('sm_owner', 'srv_1', 'u_owner', 'owner', '${nowIso}'),
        ('sm_member', 'srv_1', 'u_member', 'member', '${nowIso}'),
        ('sm_poster', 'srv_1', 'u_poster', 'member', '${nowIso}');

      INSERT INTO community_category (id, server_id, name, position, private, creator_id) VALUES
        ('cat_pub', 'srv_1', 'Public', 0, 0, 'u_owner'),
        ('cat_priv', 'srv_1', 'Private', 1, 1, 'u_owner');

      INSERT INTO community_channel (id, server_id, category_id, name, type, topic, position, creator_id, posting_policy, bot_default_permission, created_at) VALUES
        ('ch_pub', 'srv_1', 'cat_pub', 'general', 'text', '', 0, 'u_owner', 'everyone', 'write', '${nowIso}'),
        ('ch_ro', 'srv_1', 'cat_pub', 'announcements', 'text', '', 1, 'u_owner', 'admins_only', 'write', '${nowIso}'),
        ('ch_priv', 'srv_1', 'cat_priv', 'secret', 'text', '', 2, 'u_owner', 'everyone', 'write', '${nowIso}'),
        ('grp_1', NULL, NULL, 'Squad', 'group_dm', '', 0, 'u_owner', 'everyone', 'write', '${nowIso}'),
        ('dm_1', NULL, NULL, NULL, 'dm', '', 0, NULL, 'everyone', 'write', '${nowIso}'),
        ('wt_1', NULL, NULL, 'Work', 'work_thread', '', 0, 'u_owner', 'everyone', 'write', '${nowIso}');

      INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread) VALUES
        ('cm_poster', 'ch_ro', 'u_poster', 'poster', 'added', '${nowIso}', 0),
        ('cm_priv_owner', 'ch_priv', 'u_owner', 'access', 'added', '${nowIso}', 0),
        ('cm_grp_owner', 'grp_1', 'u_owner', 'access', 'added', '${nowIso}', 0),
        ('cm_grp_member', 'grp_1', 'u_member', 'access', 'added', '${nowIso}', 0),
        ('cm_dm_1', 'dm_1', 'u_owner', 'access', 'added', '${nowIso}', 0),
        ('cm_dm_2', 'dm_1', 'u_outsider', 'access', 'added', '${nowIso}', 0);

      INSERT INTO community_message (id, channel_id, author_id, content, type, seq, created_at, deleted_at) VALUES
        ('msg_pub_other', 'ch_pub', 'u_member', 'Start discussion here', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('msg_pub_own', 'ch_pub', 'u_owner', 'My own root message', 'default', 2, '2026-10-01T00:02:00.000Z', NULL),
        ('msg_pub_removed_author', 'ch_pub', 'u_removed', 'Former member msg', 'default', 3, '2026-10-01T00:03:00.000Z', NULL),
        ('msg_pub_deleted', 'ch_pub', 'u_member', 'Deleted', 'default', 4, '2026-10-01T00:04:00.000Z', '2026-10-01T00:05:00.000Z'),
        ('msg_pub_race', 'ch_pub', 'u_member', 'Race message', 'default', 5, '2026-10-01T00:06:00.000Z', NULL),
        ('msg_pub_legacy_zero', 'ch_pub', 'u_member', 'Legacy zero-seq message', 'default', 0, '2026-10-01T00:00:30.000Z', NULL),
        ('msg_ro_1', 'ch_ro', 'u_owner', 'Announcement root', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('msg_priv_1', 'ch_priv', 'u_owner', 'Secret root', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('msg_grp_1', 'grp_1', 'u_member', 'Group root', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('msg_grp_svc', 'grp_1', 'u_member', 'Group service root', 'default', 2, '2026-10-01T00:02:00.000Z', NULL),
        ('msg_dm_1', 'dm_1', 'u_outsider', 'DM root', 'default', 1, '2026-10-01T00:01:00.000Z', NULL),
        ('msg_wt_1', 'wt_1', 'u_owner', 'Work root', 'default', 1, '2026-10-01T00:01:00.000Z', NULL);

      INSERT INTO community_channel (id, server_id, name, type, parent_channel_id, parent_message_id, creator_id, created_at) VALUES
        ('th_race_winner', 'srv_1', 'Winner', 'thread', 'ch_pub', 'msg_pub_race', 'u_member', '${nowIso}');
    `)
    budgeted = createBudgetedD1(sqlite)
    env = makeApiEnv(TEST_SECRET, {
      wsFetch: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        if (url.includes("/rate-limit/check")) return Response.json({ allowed: true })
        wsBroadcasts.push({ url, body: typeof init?.body === "string" ? init.body : "" })
        return Response.json({ ok: true, sent: 1 })
      }),
      overrides: { DB: budgeted.d1 },
    })
  })

  afterAll(async () => {
    await flushWaitUntil()
    sqlite.close()
  })

  beforeEach(() => {
    budgeted.reset()
    wsBroadcasts = []
  })

  it("hard D1 wave gate: <= 2 service waves (<= 3 HTTP incl. Auth) for other-user, own, and group-DM creates; <= 1 service wave (<= 2 HTTP) for existing thread", async () => {
    // Use 5ms RTT so background waitUntil fanout never completes before foreground snapshot
    const tracked = createWaveCountingD1(budgeted.d1, 5)
    const trackedEnv = { ...env, DB: tracked.d1 } as ApiEnv
    const trackedDb = createDb(tracked.d1)

    // 1. HTTP create on another user's message -> <= 3 total waves (Auth + preflight batch + createChannel batch)
    tracked.reset()
    const otherRes = await callApi(
      "/api/community/channels",
      {
        method: "POST",
        headers: humanHeaders("tok_owner"),
        body: JSON.stringify({ type: "thread", messageId: "msg_pub_other" }),
      },
      trackedEnv,
    )
    const otherWaves = tracked.snapshot()
    expect(otherRes.status).toBe(201)
    expect(otherWaves.completedWaves).toBeLessThanOrEqual(3)
    expect(otherWaves.batchCalls).toBe(2)
    const createdOther = (await otherRes.json()) as {
      id: string
      name: string
      creatorId: string | null
      createdAt: string
      archived: boolean
      openerSeq?: number
    }
    expect(createdOther.name).toBe("Start discussion here")
    expect(createdOther.creatorId).toBe("u_owner")
    expect(createdOther.archived).toBe(false)
    expect(createdOther.openerSeq).toBe(1)
    await flushWaitUntil()
    expect(wsBroadcasts.some((entry) => entry.body.includes("community:channel.child_create"))).toBe(true)

    const notifyRows = sqlite
      .prepare(
        "SELECT user_id, source FROM community_channel_member WHERE channel_id = ? AND relation = 'notify' ORDER BY user_id",
      )
      .all(createdOther.id) as Array<{ user_id: string; source: string }>
    expect(notifyRows).toEqual([
      { user_id: "u_member", source: "added" },
      { user_id: "u_owner", source: "spoke" },
    ])

    // 2. Service create on own message -> <= 2 service D1 waves
    tracked.reset()
    const ownResult = await createThreadForUser(
      { db: trackedDb, env: trackedEnv, executionCtx: execCtx },
      { messageId: "msg_pub_own", actorUserId: "u_owner" },
    )
    const ownWaves = tracked.snapshot()
    expect(ownResult.ok).toBe(true)
    if (ownResult.ok) expect(ownResult.value.openerSeq).toBe(2)
    expect(ownWaves.completedWaves).toBeLessThanOrEqual(2)
    expect(ownWaves.batchCalls).toBe(2)
    await flushWaitUntil()

    // 3. Service create in group DM -> <= 2 service D1 waves
    tracked.reset()
    const grpSvcResult = await createThreadForUser(
      { db: trackedDb, env: trackedEnv, executionCtx: execCtx },
      { messageId: "msg_grp_svc", actorUserId: "u_owner" },
    )
    const grpSvcWaves = tracked.snapshot()
    expect(grpSvcResult.ok).toBe(true)
    if (grpSvcResult.ok) expect(grpSvcResult.value.openerSeq).toBe(2)
    expect(grpSvcWaves.completedWaves).toBeLessThanOrEqual(2)
    expect(grpSvcWaves.batchCalls).toBe(2)
    await flushWaitUntil()

    // 4. Idempotent hit on existing thread -> <= 1 service D1 wave (<= 2 HTTP incl. Auth, 0 writes, 0 broadcasts)
    tracked.reset()
    wsBroadcasts = []
    const repeatSvc = await createThreadForUser(
      { db: trackedDb, env: trackedEnv, executionCtx: execCtx },
      { messageId: "msg_pub_other", actorUserId: "u_owner" },
    )
    const repeatSvcWaves = tracked.snapshot()
    expect(repeatSvc.ok).toBe(true)
    if (repeatSvc.ok) expect(repeatSvc.value.openerSeq).toBe(1)
    expect(repeatSvcWaves.completedWaves).toBeLessThanOrEqual(1)
    expect(repeatSvcWaves.batchCalls).toBe(1)

    tracked.reset()
    const repeatHttp = await callApi(
      "/api/community/channels",
      {
        method: "POST",
        headers: humanHeaders("tok_owner"),
        body: JSON.stringify({ type: "thread", messageId: "msg_pub_other" }),
      },
      trackedEnv,
    )
    const repeatHttpWaves = tracked.snapshot()
    expect(repeatHttp.status).toBe(201)
    expect(repeatHttpWaves.completedWaves).toBeLessThanOrEqual(2)
    expect(repeatHttpWaves.batchCalls).toBe(1)
    expect((await repeatHttp.json()) as { id: string; openerSeq?: number }).toMatchObject({
      id: createdOther.id,
      openerSeq: 1,
    })
    await flushWaitUntil()
    expect(wsBroadcasts).toHaveLength(0)

    // 5. GET /messages exposes creatorId, createdAt, archived on m.thread with 0 extra queries
    const listRes = await callApi("/api/community/channels/ch_pub/messages", {
      method: "GET",
      headers: humanHeaders("tok_owner"),
    })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      messages: Array<{
        id: string
        thread?: { id: string; creatorId?: string | null; createdAt?: string; archived?: boolean }
      }>
    }
    expect(listBody.messages.find((m) => m.id === "msg_pub_other")?.thread).toMatchObject({
      id: createdOther.id,
      creatorId: "u_owner",
      createdAt: createdOther.createdAt,
      archived: false,
    })
  })

  it("omits removed root message author from notify participants while keeping actor", async () => {
    const res = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ type: "thread", messageId: "msg_pub_removed_author" }),
    })
    expect(res.status).toBe(201)
    const created = (await res.json()) as { id: string }
    await flushWaitUntil()

    const notifyRows = sqlite
      .prepare(
        "SELECT user_id, source FROM community_channel_member WHERE channel_id = ? AND relation = 'notify'",
      )
      .all(created.id) as Array<{ user_id: string; source: string }>
    expect(notifyRows).toEqual([{ user_id: "u_owner", source: "spoke" }])
  })

  it("recovers idempotently from concurrent unique collision without broadcasting duplicate event", async () => {
    const db = createDb(budgeted.d1)
    const realPreflight = queries.communityThreadCreate.batchReadThreadCreatePreflight
    const preflightSpy = vi
      .spyOn(queries.communityThreadCreate, "batchReadThreadCreatePreflight")
      .mockImplementationOnce(async (innerDb, msgId, actorId) => {
        const result = await realPreflight(innerDb, msgId, actorId)
        return { ...result, existingThread: null }
      })
    try {
      const result = await createThreadForUser(
        { db, env, executionCtx: execCtx },
        { messageId: "msg_pub_race", actorUserId: "u_owner" },
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.value.id).toBe("th_race_winner")
      expect(result.value.openerSeq).toBe(5)
      await flushWaitUntil()
      expect(wsBroadcasts).toHaveLength(0)
    } finally {
      preflightSpy.mockRestore()
    }
  })

  it("omits openerSeq when creating or revisiting a thread on a legacy seq=0 root message", async () => {
    const httpRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ type: "thread", messageId: "msg_pub_legacy_zero" }),
    })
    expect(httpRes.status).toBe(201)
    const httpJson = (await httpRes.json()) as Record<string, unknown>
    expect("openerSeq" in httpJson).toBe(false)
    await flushWaitUntil()

    const svcResult = await createThreadForUser(
      { db: createDb(budgeted.d1), env, executionCtx: execCtx },
      { messageId: "msg_pub_legacy_zero", actorUserId: "u_owner" },
    )
    expect(svcResult.ok).toBe(true)
    if (!svcResult.ok) return
    expect(svcResult.value.id).toBe(httpJson.id)
    expect(svcResult.value.openerSeq).toBeUndefined()
    expect("openerSeq" in svcResult.value).toBe(false)
  })

  it("preserves exact status codes and error messages across non-member, private, read-only, poster, group DM, DM, work thread, and deleted message", async () => {
    const deletedRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ type: "thread", messageId: "msg_pub_deleted" }),
    })
    expect(deletedRes.status).toBe(404)
    expect(budgeted.counters.d1Waves).toBe(2)
    await expect(deletedRes.json()).resolves.toMatchObject({
      error: { code: "not_found", message: "message not found" },
    })

    budgeted.reset()
    const outsiderRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_outsider"),
      body: JSON.stringify({ type: "thread", messageId: "msg_pub_other" }),
    })
    expect(outsiderRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    await expect(outsiderRes.json()).resolves.toMatchObject({
      error: { code: "not_allowed", message: "forbidden" },
    })

    budgeted.reset()
    const privDeniedRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_member"),
      body: JSON.stringify({ type: "thread", messageId: "msg_priv_1" }),
    })
    expect(privDeniedRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    await expect(privDeniedRes.json()).resolves.toMatchObject({
      error: { code: "not_allowed", message: "forbidden" },
    })

    budgeted.reset()
    const roDeniedRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_member"),
      body: JSON.stringify({ type: "thread", messageId: "msg_ro_1" }),
    })
    expect(roDeniedRes.status).toBe(403)
    expect(budgeted.counters.d1Waves).toBe(2)
    await expect(roDeniedRes.json()).resolves.toMatchObject({
      error: { code: "not_allowed", message: "This channel is read-only" },
    })

    budgeted.reset()
    const roPosterRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_poster"),
      body: JSON.stringify({ type: "thread", messageId: "msg_ro_1" }),
    })
    expect(roPosterRes.status).toBe(201)
    await flushWaitUntil()

    budgeted.reset()
    const grpDeniedRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_outsider"),
      body: JSON.stringify({ type: "thread", messageId: "msg_grp_1" }),
    })
    expect(grpDeniedRes.status).toBe(404)
    expect(budgeted.counters.d1Waves).toBe(2)
    await expect(grpDeniedRes.json()).resolves.toMatchObject({
      error: { code: "not_found", message: "message not found" },
    })

    budgeted.reset()
    const grpOkRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ type: "thread", messageId: "msg_grp_1" }),
    })
    expect(grpOkRes.status).toBe(201)
    await flushWaitUntil()

    budgeted.reset()
    const wtRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ type: "thread", messageId: "msg_wt_1" }),
    })
    expect(wtRes.status).toBe(404)
    expect(budgeted.counters.d1Waves).toBe(2)
    await expect(wtRes.json()).resolves.toMatchObject({
      error: { code: "not_found", message: "message not found" },
    })

    budgeted.reset()
    const dmRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ type: "thread", messageId: "msg_dm_1" }),
    })
    expect(dmRes.status).toBe(400)
    expect(budgeted.counters.d1Waves).toBe(2)
  })

  it("proves 2 deterministic serial D1 batch waves (<= 6 concurrent ops, 0 serial prepare waves) with non-blocking waitUntil fanout", async () => {
    const createDeferred = () => {
      let resolve!: () => void
      const promise = new Promise<void>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }

    type WaveGate = { kind: "batch" | "single"; gate: ReturnType<typeof createDeferred> }
    const waves: WaveGate[] = []
    let inFlight = 0
    let maxConcurrent = 0
    let completedWaves = 0
    let batchCalls = 0
    let singlePrepareCalls = 0

    const enterWave = async <T,>(kind: "batch" | "single", exec: () => Promise<T>): Promise<T> => {
      const gate = createDeferred()
      waves.push({ kind, gate })
      inFlight += 1
      if (inFlight > maxConcurrent) maxConcurrent = inFlight
      try {
        const res = await exec()
        await gate.promise
        completedWaves += 1
        if (kind === "batch") batchCalls += 1
        else singlePrepareCalls += 1
        return res
      } finally {
        inFlight -= 1
      }
    }

    const wrapBarrierStmt = (
      stmt: ReturnType<D1Database["prepare"]>,
    ): ReturnType<D1Database["prepare"]> => {
      const wrapped = {
        bind: (...args: unknown[]) => wrapBarrierStmt(stmt.bind(...args)),
        all: () => enterWave("single", () => stmt.all()),
        first: () => enterWave("single", () => stmt.first()),
        run: () => enterWave("single", () => stmt.run()),
        raw: () => enterWave("single", () => stmt.raw()),
        _execBatchSync: (stmt as unknown as { _execBatchSync: () => unknown })._execBatchSync,
      }
      return wrapped as unknown as ReturnType<D1Database["prepare"]>
    }

    const barrierD1 = {
      ...budgeted.d1,
      withSession: () => barrierD1,
      prepare: (sqlText: string) => wrapBarrierStmt(budgeted.d1.prepare(sqlText)),
      batch: (stmts: Parameters<D1Database["batch"]>[0]) =>
        enterWave("batch", () => budgeted.d1.batch(stmts)),
    } as unknown as D1Database

    const flushMicrotasks = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    }

    const db = createDb(barrierD1)
    let settled = false
    const pending = createThreadForUser(
      { db, env: { ...env, DB: barrierD1 } as ApiEnv, executionCtx: execCtx },
      { messageId: "msg_priv_1", actorUserId: "u_owner" },
    ).then((res) => {
      settled = true
      return res
    })

    // Wave 1 (preflight batch) blocks before Wave 2 starts
    await flushMicrotasks()
    expect(settled).toBe(false)
    expect(waves).toHaveLength(1)
    expect(waves[0]?.kind).toBe("batch")
    expect(maxConcurrent).toBeLessThanOrEqual(6)

    // Release Wave 1 -> Wave 2 (createChannel batch) starts and holds foreground
    waves[0]!.gate.resolve()
    await flushMicrotasks()
    expect(settled).toBe(false)
    expect(waves).toHaveLength(2)
    expect(waves[1]?.kind).toBe("batch")
    expect(maxConcurrent).toBeLessThanOrEqual(6)

    // Release Wave 2 -> foreground resolves immediately with exactly 2 batch waves & 0 single prepare calls
    waves[1]!.gate.resolve()
    const result = await pending
    expect(settled).toBe(true)
    expect(result.ok).toBe(true)
    expect(completedWaves).toBe(2)
    expect(batchCalls).toBe(2)
    expect(singlePrepareCalls).toBe(0)
    expect(maxConcurrent).toBeLessThanOrEqual(6)

    // Release any background waitUntil D1 reads (e.g. fanout / following-bots) and confirm clean completion
    let releaseIdx = 2
    const drainBackground = flushWaitUntil()
    for (let spin = 0; spin < 20; spin += 1) {
      await flushMicrotasks()
      while (releaseIdx < waves.length) {
        waves[releaseIdx]!.gate.resolve()
        releaseIdx += 1
      }
    }
    await drainBackground
    expect(maxConcurrent).toBeLessThanOrEqual(6)
  })

  it("allows thread names up to 500 chars while rejecting >500 and capping channels at 100", async () => {
    const db = createDb(budgeted.d1)
    sqlite.exec(
      `INSERT INTO community_message (id, channel_id, seq, author_id, content, created_at)
       VALUES ('msg_long_title', 'ch_pub', 99, 'u_owner', 'Root for long title test', '${new Date().toISOString()}')`,
    )
    const tooLongThread = await createThreadForUser(
      { db, env, executionCtx: execCtx },
      { messageId: "msg_long_title", actorUserId: "u_owner", name: "t".repeat(501) },
    )
    expect(tooLongThread).toEqual({ ok: false, status: 400, error: "name must be 1-500 characters" })

    const longTitle = "Thread purpose ".repeat(12).trim()
    const okThread = await createThreadForUser(
      { db, env, executionCtx: execCtx },
      { messageId: "msg_long_title", actorUserId: "u_owner", name: longTitle },
    )
    expect(okThread.ok).toBe(true)
    if (okThread.ok) expect(okThread.value.name).toBe(longTitle)
    await flushWaitUntil()

    const tooLongChannelRes = await callApi("/api/community/channels", {
      method: "POST",
      headers: humanHeaders("tok_owner"),
      body: JSON.stringify({ serverId: "srv_1", name: "c".repeat(101), type: "text" }),
    })
    expect(tooLongChannelRes.status).toBe(400)
    await expect(tooLongChannelRes.json()).resolves.toMatchObject({
      error: { message: "name must be 1-100 characters" },
    })
  })
})
