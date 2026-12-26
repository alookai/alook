import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown
    env: unknown
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx
      this.env = env
    }
  },
}))

import { RateLimitDurableObject } from "./rate-limit-do"

function createMockDoState(initial?: { state?: unknown; automation?: number[]; alarm?: number | null }) {
  const kv = new Map<string, unknown>()
  if (initial?.state !== undefined) kv.set("state", initial.state)
  if (initial?.automation !== undefined) kv.set("automation", initial.automation)
  let alarmMs: number | null = initial?.alarm ?? null
  let getGate: Promise<void> | null = null
  let onGetEntered: ((key: string) => void) | null = null
  let putGate: Promise<void> | null = null
  let putFailNext = false
  let setAlarmGate: Promise<void> | null = null
  let onSetAlarmEntered: (() => void) | null = null
  let txFailAfterBody = false
  let deleteAlarmGate: Promise<void> | null = null
  let onDeleteAlarmEntered: (() => void) | null = null
  const waitUntilPromises: Promise<unknown>[] = []
  const counts = { get: 0, put: 0, delete: 0, deleteAll: 0, setAlarm: 0, deleteAlarm: 0, transaction: 0 }

  const storage: Record<string, any> = {
    async get<T>(key: string): Promise<T | undefined> {
      counts.get += 1
      onGetEntered?.(key)
      if (getGate) await getGate
      const value = kv.get(key)
      return value === undefined ? undefined : (structuredClone(value) as T)
    },
    async put<T>(key: string, value: T): Promise<void> {
      counts.put += 1
      if (putGate) await putGate
      if (putFailNext) {
        putFailNext = false
        throw new Error("transient storage.put failure")
      }
      kv.set(key, structuredClone(value))
    },
    async delete(key: string): Promise<boolean> {
      counts.delete += 1
      return kv.delete(key)
    },
    async deleteAll(): Promise<void> {
      counts.deleteAll += 1
      kv.clear()
    },
    async getAlarm(): Promise<number | null> {
      return alarmMs
    },
    async setAlarm(scheduledTime: number): Promise<void> {
      counts.setAlarm += 1
      onSetAlarmEntered?.()
      if (setAlarmGate) await setAlarmGate
      alarmMs = scheduledTime
    },
    async deleteAlarm(): Promise<void> {
      counts.deleteAlarm += 1
      onDeleteAlarmEntered?.()
      if (deleteAlarmGate) await deleteAlarmGate
      alarmMs = null
    },
    async transaction<T>(fn: (tx: typeof storage) => Promise<T>): Promise<T> {
      counts.transaction += 1
      const snapKv = new Map(Array.from(kv.entries(), ([k, v]) => [k, structuredClone(v)]))
      const snapAlarm = alarmMs
      try {
        const result = await fn(storage)
        if (txFailAfterBody) {
          txFailAfterBody = false
          throw new Error("simulated transaction commit rollback")
        }
        return result
      } catch (err) {
        kv.clear()
        for (const [k, v] of snapKv) kv.set(k, v)
        alarmMs = snapAlarm
        throw err
      }
    },
  }

  const ctx = {
    storage,
    waitUntil(promise: Promise<unknown>) {
      waitUntilPromises.push(promise)
    },
  }

  const flushWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      const next = waitUntilPromises.splice(0, waitUntilPromises.length)
      await Promise.all(next)
    }
  }

  return {
    ctx,
    kv,
    counts,
    getAlarm: () => alarmMs,
    setGetGate: (gate: Promise<void> | null, onEnter?: ((key: string) => void) | null) => {
      getGate = gate
      onGetEntered = onEnter ?? null
    },
    setPutGate: (gate: Promise<void> | null) => { putGate = gate },
    failNextPut: () => { putFailNext = true },
    setSetAlarmGate: (gate: Promise<void> | null, onEnter?: (() => void) | null) => {
      setAlarmGate = gate
      onSetAlarmEntered = onEnter ?? null
    },
    failNextTransactionCommit: () => { txFailAfterBody = true },
    setDeleteAlarmGate: (gate: Promise<void> | null, onEnter?: (() => void) | null) => {
      deleteAlarmGate = gate
      onDeleteAlarmEntered = onEnter ?? null
    },
    waitUntilPromises,
    flushWaitUntil,
  }
}

function createLimiter(initial?: Parameters<typeof createMockDoState>[0]) {
  const mock = createMockDoState(initial)
  const limiter = new RateLimitDurableObject(mock.ctx as never, {} as Env)
  return { mock, limiter }
}

function createGate() {
  let release!: () => void
  let notifyEntered!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const entered = new Promise<void>((r) => { notifyEntered = r })
  return { gate, entered, release, notifyEntered }
}

async function pauseExpiredAlarmAtDeleteAlarm() {
  const { mock, limiter } = createLimiter()
  expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)
  await mock.flushWaitUntil()
  vi.advanceTimersByTime(10_000)

  const deleteGate = createGate()
  mock.setDeleteAlarmGate(deleteGate.gate, deleteGate.notifyEntered)
  const alarmPromise = limiter.alarm()
  await deleteGate.entered

  const releaseDeleteAlarm = () => {
    deleteGate.release()
    mock.setDeleteAlarmGate(null)
  }
  return { mock, limiter, alarmPromise, releaseDeleteAlarm }
}

async function postJson(doObj: RateLimitDurableObject, path: string, body: Record<string, unknown>) {
  const res = await doObj.fetch(new Request(`http://internal${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }))
  const json = res.headers.get("content-type")?.includes("application/json")
    ? ((await res.json()) as { allowed: boolean; retryAfterSec?: number })
    : (undefined as unknown as { allowed: boolean; retryAfterSec?: number })
  return { status: res.status, json }
}

const postCheck = (doObj: RateLimitDurableObject, body: Record<string, unknown>) =>
  postJson(doObj, "/check", body)

const postAutomation = (doObj: RateLimitDurableObject, body: Record<string, unknown>) =>
  postJson(doObj, "/check-automation", body)

describe("RateLimitDurableObject", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-13T12:00:00.000Z"))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("hydrates once on cold start, enforces exact cap under concurrent bursts, and flushes asynchronously via waitUntil", async () => {
    const now = Date.now()
    const { mock, limiter } = createLimiter({
      state: { count: 1, windowStart: now - 5_000, windowEnd: now + 55_000 },
      alarm: now + 55_000,
    })
    const putGate = createGate()
    mock.setPutGate(putGate.gate)

    // 10 concurrent checks against remaining cap of 2 (max=3, hydrated count=1)
    // must resolve BEFORE storage.put completes and allow exact 2 / deny 8.
    const results = await Promise.all(
      Array.from({ length: 10 }, () => postCheck(limiter, { windowMs: 60_000, max: 3 })),
    )

    expect(results.filter((r) => r.json.allowed)).toHaveLength(2)
    expect(results.filter((r) => !r.json.allowed)).toHaveLength(8)
    expect(mock.counts.get).toBe(1)
    expect(mock.counts.transaction).toBe(0)
    expect(mock.waitUntilPromises.length).toBeGreaterThanOrEqual(1)
    // Storage still holds the old count until put gate releases (proves non-blocking hot path).
    expect(mock.kv.get("state")).toEqual({ count: 1, windowStart: now - 5_000, windowEnd: now + 55_000 })

    putGate.release()
    mock.setPutGate(null)
    await mock.flushWaitUntil()

    expect(mock.kv.get("state")).toEqual({ count: 3, windowStart: now - 5_000, windowEnd: now + 55_000 })
  })

  it("rolls over expired fixed windows and cleans up idle DO storage on alarm()", async () => {
    const { mock, limiter } = createLimiter()

    expect((await postCheck(limiter, { windowMs: 10_000, max: 1 })).json.allowed).toBe(true)
    expect((await postCheck(limiter, { windowMs: 10_000, max: 1 })).json.allowed).toBe(false)
    await mock.flushWaitUntil()
    expect(mock.getAlarm()).toBe(Date.now() + 10_000)

    vi.advanceTimersByTime(10_000)
    await limiter.alarm()
    expect(mock.counts.deleteAll).toBe(1)
    expect(mock.kv.has("state")).toBe(false)

    // Fresh window starts cleanly after cleanup.
    expect((await postCheck(limiter, { windowMs: 10_000, max: 1 })).json.allowed).toBe(true)
    await mock.flushWaitUntil()
    expect(mock.kv.get("state")).toMatchObject({ count: 1 })
  })

  it("persists rolling 24h automation quotas durably before returning and survives DO restart", async () => {
    const { mock, limiter: limiter1 } = createLimiter()

    expect((await postAutomation(limiter1, { period: "day", max: 2 })).json.allowed).toBe(true)
    expect((await postAutomation(limiter1, { period: "day", max: 2 })).json.allowed).toBe(true)
    // Already persisted synchronously in transaction before returning (no waitUntil needed).
    expect((mock.kv.get("automation") as number[])).toHaveLength(2)

    // Simulate cold DO restart sharing the same durable storage.
    const limiter2 = new RateLimitDurableObject(mock.ctx as never, {} as Env)
    const third = await postAutomation(limiter2, { period: "day", max: 2 })
    expect(third.json.allowed).toBe(false)
    expect(third.json.retryAfterSec).toBeGreaterThan(0)
  })

  it("aborts alarm() deleteAll() and restores alarm if /check arrives during await deleteAlarm()", async () => {
    const { mock, limiter, alarmPromise, releaseDeleteAlarm } = await pauseExpiredAlarmAtDeleteAlarm()

    // A fresh /check arrives while alarm() is suspended inside await deleteAlarm().
    expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)

    releaseDeleteAlarm()
    await alarmPromise
    await mock.flushWaitUntil()

    // deleteAll() must be aborted and both state + cleanup alarm must survive!
    expect(mock.counts.deleteAll).toBe(0)
    expect(mock.kv.get("state")).toMatchObject({ count: 1 })
    expect(mock.getAlarm()).toBe(Date.now() + 10_000)
  })

  it("aborts alarm() deleteAll() and restores alarm if /check-automation commits during await deleteAlarm()", async () => {
    const { mock, limiter, alarmPromise, releaseDeleteAlarm } = await pauseExpiredAlarmAtDeleteAlarm()

    // A rolling 24h automation quota commits while alarm() is suspended in deleteAlarm().
    expect((await postAutomation(limiter, { period: "day", max: 1 })).json.allowed).toBe(true)

    releaseDeleteAlarm()
    await alarmPromise

    // deleteAll() must be aborted and the 24h automation quota + cleanup alarm must survive!
    expect(mock.counts.deleteAll).toBe(0)
    expect(mock.kv.get("automation") as number[]).toHaveLength(1)
    expect(mock.getAlarm()).toBe(Date.now() + 24 * 3_600_000)
  })

  it("aborts alarm() deleteAll() when /check-automation is suspended inside transaction.get before deleteAlarm resolves", async () => {
    const { mock, limiter, alarmPromise, releaseDeleteAlarm } = await pauseExpiredAlarmAtDeleteAlarm()

    // Gate transaction.get so /check-automation is STILL in-flight (before transaction.put)
    // when alarm() resumes from await deleteAlarm().
    const getGate = createGate()
    mock.setGetGate(getGate.gate, (key) => {
      if (key === "automation") getGate.notifyEntered()
    })

    const autoPromise = postAutomation(limiter, { period: "day", max: 1 })
    await getGate.entered

    // Resume alarm() FIRST while /check-automation is still suspended in transaction.get!
    releaseDeleteAlarm()
    await alarmPromise

    // Now let /check-automation finish committing.
    getGate.release()
    mock.setGetGate(null)
    expect((await autoPromise).json.allowed).toBe(true)

    expect(mock.counts.deleteAll).toBe(0)
    expect(mock.kv.get("automation") as number[]).toHaveLength(1)
    expect(mock.getAlarm()).toBe(Date.now() + 24 * 3_600_000)
  })

  it("drains chained flushes in alarm() without wiping a newly arrived fixed-window state", async () => {
    const { mock, limiter } = createLimiter()

    const putGate = createGate()
    mock.setPutGate(putGate.gate)
    expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)

    // Advance past window 1 while flush 1 is still pending, then start alarm().
    vi.advanceTimersByTime(10_000)
    const alarmPromise = limiter.alarm()

    // While alarm() is awaiting flush 1, a fresh /check arrives (starting window 2).
    expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)

    putGate.release()
    mock.setPutGate(null)
    await alarmPromise
    await mock.flushWaitUntil()

    expect(mock.counts.deleteAll).toBe(0)
    expect(mock.kv.get("state")).toMatchObject({ count: 1, windowStart: Date.now() })
    expect(mock.getAlarm()).toBe(Date.now() + 10_000)
  })

  it("serializes cold ensureStateLoaded() vs alarm() so concurrent checks never clobber cachedState", async () => {
    const now = Date.now()
    const { mock, limiter } = createLimiter({
      state: { count: 1, windowStart: now - 10_000, windowEnd: now },
      alarm: now,
    })

    const getGate = createGate()
    mock.setGetGate(getGate.gate, (key) => {
      if (key === "state") getGate.notifyEntered()
    })

    // Cold /check #1 suspends inside ensureStateLoaded()
    const check1 = postCheck(limiter, { windowMs: 10_000, max: 2 })
    await getGate.entered

    // alarm() fires concurrently while cold hydration is still in flight;
    // alarm() must await hydratePromise instead of flipping stateLoaded=true early.
    const alarmPromise = limiter.alarm()
    const check2 = postCheck(limiter, { windowMs: 10_000, max: 2 })
    const check3 = postCheck(limiter, { windowMs: 10_000, max: 2 })

    getGate.release()
    mock.setGetGate(null)
    const [r1, r2, r3] = await Promise.all([check1, check2, check3])
    await alarmPromise
    await mock.flushWaitUntil()

    expect([r1, r2, r3].filter((r) => r.json.allowed)).toHaveLength(2)
    expect([r1, r2, r3].filter((r) => !r.json.allowed)).toHaveLength(1)
    expect(mock.kv.get("state")).toMatchObject({ count: 2 })
  })

  it("restores cleanup alarm when deleteAlarm() races with scheduleFlush() suspended at setAlarm()", async () => {
    const { mock, limiter, alarmPromise, releaseDeleteAlarm } = await pauseExpiredAlarmAtDeleteAlarm()

    // Gate setAlarm() so scheduleFlush() suspends right before setting T2.
    const setAlarmGate = createGate()
    mock.setSetAlarmGate(setAlarmGate.gate, setAlarmGate.notifyEntered)

    expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)
    await setAlarmGate.entered

    // Let setAlarm(T2) execute, then let deleteAlarm() wipe storage alarm to null!
    setAlarmGate.release()
    mock.setSetAlarmGate(null)
    await Promise.resolve()
    releaseDeleteAlarm()

    await alarmPromise
    await mock.flushWaitUntil()

    expect(mock.counts.deleteAll).toBe(0)
    expect(mock.kv.get("state")).toMatchObject({ count: 1 })
    expect(mock.getAlarm()).toBe(Date.now() + 10_000)
  })

  it("clears expired dirty state on alarm() after a transient storage.put failure and retries on cap-denied check", async () => {
    const { mock, limiter } = createLimiter()

    // Transient put failure on the cap-reaching check leaves dirtyState = true and no storage row.
    mock.failNextPut()
    expect((await postCheck(limiter, { windowMs: 10_000, max: 1 })).json.allowed).toBe(true)
    await mock.flushWaitUntil()
    expect(mock.kv.has("state")).toBe(false)

    // Subsequent cap-denied check retries persistence cleanly!
    expect((await postCheck(limiter, { windowMs: 10_000, max: 1 })).json.allowed).toBe(false)
    await mock.flushWaitUntil()
    expect(mock.kv.get("state")).toMatchObject({ count: 1 })

    // Now test expired dirty state cleanup on alarm() after another transient put failure.
    vi.advanceTimersByTime(10_000)
    mock.failNextPut()
    expect((await postCheck(limiter, { windowMs: 10_000, max: 1 })).json.allowed).toBe(true)
    await mock.flushWaitUntil()

    vi.advanceTimersByTime(10_000)
    await limiter.alarm()
    expect(mock.counts.deleteAll).toBe(1)
    expect(mock.kv.has("state")).toBe(false)
  })

  it("preserves dirtyState and scheduledAlarmMs if a storage.transaction() rolls back", async () => {
    const { mock, limiter } = createLimiter()

    // 1. Rolled-back automation transaction must not poison scheduledAlarmMs for future /check calls.
    mock.failNextTransactionCommit()
    await expect(postAutomation(limiter, { period: "day", max: 1 })).rejects.toThrow("rollback")
    expect(mock.getAlarm()).toBeNull()

    expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)
    await mock.flushWaitUntil()
    expect(mock.getAlarm()).toBe(Date.now() + 10_000)

    // 2. Rolled-back alarm() transaction on a dirty active fixed-window state must keep dirtyState=true
    // so the subsequent alarm retry persists the unflushed count instead of dropping it.
    vi.advanceTimersByTime(10_000)
    await limiter.alarm()
    expect(mock.kv.has("state")).toBe(false)

    mock.failNextPut()
    expect((await postCheck(limiter, { windowMs: 10_000, max: 2 })).json.allowed).toBe(true)
    await mock.flushWaitUntil()
    expect(mock.kv.has("state")).toBe(false)

    mock.failNextTransactionCommit()
    await expect(limiter.alarm()).rejects.toThrow("rollback")
    expect(mock.kv.has("state")).toBe(false)

    await limiter.alarm()
    expect(mock.kv.get("state")).toMatchObject({ count: 1 })
    expect(mock.getAlarm()).toBe(Date.now() + 10_000)
  })

  it("completes cold ensureStateLoaded() cleanly even if /check-automation runs concurrently", async () => {
    const now = Date.now()
    const { mock, limiter } = createLimiter({
      state: { count: 3, windowStart: now - 1_000, windowEnd: now + 59_000 },
      alarm: now + 59_000,
    })

    const stateGetGate = createGate()
    let gatedOnce = false
    mock.setGetGate(null)
    // Suspend only the cold STATE_KEY hydration get, allowing /check-automation to proceed concurrently.
    const origGet = mock.ctx.storage.get.bind(mock.ctx.storage)
    mock.ctx.storage.get = async <T>(key: string): Promise<T | undefined> => {
      if (key === "state" && !gatedOnce) {
        gatedOnce = true
        stateGetGate.notifyEntered()
        await stateGetGate.gate
      }
      return origGet(key) as Promise<T | undefined>
    }

    const checkPromise = postCheck(limiter, { windowMs: 60_000, max: 3 })
    await stateGetGate.entered

    // Concurrent /check-automation bumps mutationEpoch while ensureStateLoaded() is awaiting STATE_KEY.
    expect((await postAutomation(limiter, { period: "day", max: 2 })).json.allowed).toBe(true)

    stateGetGate.release()
    // Persisted cap of 3 must still be enforced (NOT bypassed!)
    expect((await checkPromise).json.allowed).toBe(false)
    expect((await postCheck(limiter, { windowMs: 60_000, max: 3 })).json.allowed).toBe(false)
  })

  it("restores 24h cleanup alarm when alarm() deleteAlarm() finishes after checkAutomation() transaction.setAlarm()", async () => {
    const { mock, limiter, alarmPromise, releaseDeleteAlarm } = await pauseExpiredAlarmAtDeleteAlarm()

    // Gate setAlarm() inside checkAutomation()'s transaction so deleteAlarm() wipes the alarm
    // before checkAutomation() exits its transaction.
    const setAlarmGate = createGate()
    mock.setSetAlarmGate(setAlarmGate.gate, setAlarmGate.notifyEntered)

    const autoPromise = postAutomation(limiter, { period: "day", max: 1 })
    await setAlarmGate.entered

    setAlarmGate.release()
    mock.setSetAlarmGate(null)
    await Promise.resolve()

    releaseDeleteAlarm()
    await alarmPromise
    expect((await autoPromise).json.allowed).toBe(true)

    expect(mock.counts.deleteAll).toBe(0)
    expect(mock.counts.setAlarm).toBe(3)
    expect(mock.kv.get("automation") as number[]).toHaveLength(1)
    expect(mock.getAlarm()).toBe(Date.now() + 24 * 3_600_000)
  })

  it("accepts webhook:coalesce up to 1h on /check-sharded with zero DO storage writes and rejects >1h or non-coalesce >60s", async () => {
    const { mock, limiter } = createLimiter()

    const first = await postJson(limiter, "/check-sharded", { scope: "webhook:coalesce", key: "wh_1:k1", windowMs: 3_600_000, max: 1 })
    expect(first.status).toBe(200)
    expect(first.json).toEqual({ allowed: true })

    const second = await postJson(limiter, "/check-sharded", { scope: "webhook:coalesce", key: "wh_1:k1", windowMs: 3_600_000, max: 1 })
    expect(second.status).toBe(200)
    expect(second.json).toEqual({ allowed: false, retryAfterSec: 3600 })
    expect(mock.counts.put).toBe(0)
    expect(mock.counts.setAlarm).toBe(0)

    const tooLong = await postJson(limiter, "/check-sharded", { scope: "webhook:coalesce", key: "wh_1:k1", windowMs: 3_600_001, max: 1 })
    expect(tooLong.status).toBe(400)

    const otherLong = await postJson(limiter, "/check-sharded", { scope: "webhook:ingest", key: "tok_1", windowMs: 120_000, max: 60 })
    expect(otherLong.status).toBe(400)
  })
})
