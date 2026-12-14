import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest, NextResponse } from "next/server"
import { createCommunitySqliteDb } from "@/test/community-sqlite-db"
import { IDEMPOTENCY_REPLAYED_HEADER, withIdempotency } from "./idempotency"

function makeRequest(body: unknown, key?: string, url = "http://localhost/api/community/servers") {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (key !== undefined) headers["Idempotency-Key"] = key
  return new NextRequest(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
}

describe("withIdempotency middleware (real SQLite)", () => {
  let ctx: ReturnType<typeof createCommunitySqliteDb>

  beforeEach(() => {
    ctx = createCommunitySqliteDb()
  })

  it("executes zero DB queries and skips hashing when Idempotency-Key header is absent", async () => {
    const resolveDb = vi.fn(() => ctx.db)
    const execute = vi.fn(async () => NextResponse.json({ id: "s1" }, { status: 201 }))

    const res = await withIdempotency(
      makeRequest({ name: "alpha" }),
      { resolveDb, userId: "u1", routeScope: "/api/community/servers" },
      execute,
    )

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ id: "s1" })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(resolveDb).not.toHaveBeenCalled()
    expect(ctx.record.statements).toHaveLength(0)
  })

  it("rejects empty, whitespace, non-ASCII, or >128-char Idempotency-Key headers with 400", async () => {
    const execute = vi.fn(async () => NextResponse.json({ ok: true }))
    for (const badKey of ["", "   ", "has space", "k".repeat(129), "key\t1"]) {
      const res = await withIdempotency(
        makeRequest({ name: "alpha" }, badKey),
        { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
        execute,
      )
      expect(res.status, `key=${JSON.stringify(badKey)}`).toBe(400)
    }
    expect(execute).not.toHaveBeenCalled()
  })

  it("replays identical key + payload without re-executing and returns 409 on payload mismatch", async () => {
    const execute = vi.fn(async () => NextResponse.json({ id: "srv-1" }, { status: 201 }))

    const first = await withIdempotency(
      makeRequest({ name: "alpha" }, "req-1"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      execute,
    )
    expect(first.status).toBe(201)
    expect(first.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBeNull()
    expect(await first.json()).toEqual({ id: "srv-1" })

    const replay = await withIdempotency(
      makeRequest({ name: "alpha" }, "req-1"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      execute,
    )
    expect(replay.status).toBe(201)
    expect(replay.headers.get(IDEMPOTENCY_REPLAYED_HEADER)).toBe("true")
    expect(await replay.json()).toEqual({ id: "srv-1" })
    expect(execute).toHaveBeenCalledTimes(1)

    const mismatch = await withIdempotency(
      makeRequest({ name: "beta" }, "req-1"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      execute,
    )
    expect(mismatch.status).toBe(409)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it("isolates keys by userId and routeScope (including dynamic params)", async () => {
    let seq = 0
    const execute = vi.fn(async () => NextResponse.json({ seq: ++seq }, { status: 201 }))

    const r1 = await withIdempotency(
      makeRequest({ maxUses: 5 }, "shared-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers/s1/invites" },
      execute,
    )
    const r2 = await withIdempotency(
      makeRequest({ maxUses: 5 }, "shared-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers/s2/invites" },
      execute,
    )
    const r3 = await withIdempotency(
      makeRequest({ maxUses: 5 }, "shared-key"),
      { resolveDb: () => ctx.db, userId: "u2", routeScope: "/api/community/servers/s1/invites" },
      execute,
    )

    expect(await r1.json()).toEqual({ seq: 1 })
    expect(await r2.json()).toEqual({ seq: 2 })
    expect(await r3.json()).toEqual({ seq: 3 })
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it("returns 409 Retry-After:1 for concurrent in-flight duplicate and reclaims expired 60s leases", async () => {
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })

    const firstPromise = withIdempotency(
      makeRequest({ name: "race" }, "race-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      async () => {
        await firstGate
        return NextResponse.json({ id: "winner" }, { status: 201 })
      },
    )

    await vi.waitFor(() => {
      const row = ctx.sqlite.prepare("SELECT status_code FROM api_idempotency_key").get() as { status_code: number } | undefined
      expect(row?.status_code).toBe(0)
    })

    const concurrent = await withIdempotency(
      makeRequest({ name: "race" }, "race-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      async () => NextResponse.json({ id: "loser" }, { status: 201 }),
    )
    expect(concurrent.status).toBe(409)
    expect(concurrent.headers.get("Retry-After")).toBe("1")

    releaseFirst()
    const first = await firstPromise
    expect(first.status).toBe(201)

    // Simulate an abandoned crashed-worker lease whose expires_at is in the past
    ctx.sqlite.prepare(
      "INSERT INTO api_idempotency_key (scope_key, request_hash, status_code, response_json, expires_at) VALUES (?, ?, 0, '', ?)",
    ).run("u1:POST:/api/community/servers:stale-lease", "old-hash", "2000-01-01T00:00:00.000Z")

    const reclaimed = await withIdempotency(
      makeRequest({ name: "fresh" }, "stale-lease"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      async () => NextResponse.json({ id: "reclaimed" }, { status: 201 }),
    )
    expect(reclaimed.status).toBe(201)
    expect(await reclaimed.json()).toEqual({ id: "reclaimed" })
  })

  it("releases placeholder without caching on 5xx, 429, or thrown errors", async () => {
    const r500 = await withIdempotency(
      makeRequest({ name: "err" }, "retry-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      async () => NextResponse.json({ error: "boom" }, { status: 500 }),
    )
    expect(r500.status).toBe(500)
    expect(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM api_idempotency_key").get()).toEqual({ n: 0 })

    const r429 = await withIdempotency(
      makeRequest({ name: "err" }, "retry-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      async () => NextResponse.json({ error: "rate limited" }, { status: 429 }),
    )
    expect(r429.status).toBe(429)
    expect(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM api_idempotency_key").get()).toEqual({ n: 0 })

    await expect(
      withIdempotency(
        makeRequest({ name: "err" }, "retry-key"),
        { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
        async () => { throw new Error("network crash") },
      ),
    ).rejects.toThrow("network crash")
    expect(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM api_idempotency_key").get()).toEqual({ n: 0 })

    const rOk = await withIdempotency(
      makeRequest({ name: "err" }, "retry-key"),
      { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
      async () => NextResponse.json({ id: "recovered" }, { status: 201 }),
    )
    expect(rOk.status).toBe(201)
    expect(await rOk.json()).toEqual({ id: "recovered" })
  })

  it("prevents a timed-out old request from clobbering or releasing a reclaimed lease", async () => {
    let nowMs = Date.parse("2026-01-01T00:00:00.000Z")
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs)
    try {
      let releaseStale!: () => void
      const staleGate = new Promise<void>((resolve) => { releaseStale = resolve })

      const stalePromise = withIdempotency(
        makeRequest({ name: "old" }, "lease-key"),
        { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
        async () => {
          await staleGate
          return NextResponse.json({ error: "stale fail" }, { status: 500 })
        },
      )

      await vi.waitFor(() => {
        const row = ctx.sqlite.prepare("SELECT status_code FROM api_idempotency_key").get() as { status_code: number } | undefined
        expect(row?.status_code).toBe(0)
      })

      // Advance past the 60s lease so a new request takes over the key
      nowMs = Date.parse("2026-01-01T00:01:01.000Z")

      let releaseNew!: () => void
      const newGate = new Promise<void>((resolve) => { releaseNew = resolve })
      const newPromise = withIdempotency(
        makeRequest({ name: "new" }, "lease-key"),
        { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
        async () => {
          await newGate
          return NextResponse.json({ id: "new-winner" }, { status: 201 })
        },
      )

      await vi.waitFor(() => {
        const row = ctx.sqlite.prepare("SELECT expires_at FROM api_idempotency_key").get() as { expires_at: string } | undefined
        expect(row?.expires_at).toBe("2026-01-01T00:02:01.000Z")
      })

      // Stale request finishes with 500 and attempts release — must NOT delete the new lease
      releaseStale()
      const staleRes = await stalePromise
      expect(staleRes.status).toBe(500)

      const rowStillOwnedByNew = ctx.sqlite
        .prepare("SELECT status_code, expires_at FROM api_idempotency_key")
        .get() as { status_code: number; expires_at: string } | undefined
      expect(rowStillOwnedByNew).toEqual({ status_code: 0, expires_at: "2026-01-01T00:02:01.000Z" })

      // New request completes cleanly
      releaseNew()
      const newRes = await newPromise
      expect(newRes.status).toBe(201)
      expect(await newRes.json()).toEqual({ id: "new-winner" })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("still returns committed 201 without releasing placeholder when completeIdempotencyKey throws", async () => {
    const shared = await import("@alook/shared/db")
    const completeSpy = vi
      .spyOn(shared.queries.reliability, "completeIdempotencyKey")
      .mockRejectedValueOnce(new Error("transient D1 write error"))

    try {
      const res = await withIdempotency(
        makeRequest({ name: "committed" }, "post-commit-err"),
        { resolveDb: () => ctx.db, userId: "u1", routeScope: "/api/community/servers" },
        async () => NextResponse.json({ id: "srv-committed" }, { status: 201 }),
      )
      expect(res.status).toBe(201)
      expect(await res.json()).toEqual({ id: "srv-committed" })
      // Placeholder stays intact until 60s lease expires rather than being deleted immediately
      const row = ctx.sqlite
        .prepare("SELECT status_code FROM api_idempotency_key")
        .get() as { status_code: number } | undefined
      expect(row?.status_code).toBe(0)
    } finally {
      completeSpy.mockRestore()
    }
  })
})
