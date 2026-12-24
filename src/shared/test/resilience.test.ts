import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { DrizzleQueryError } from "drizzle-orm/errors"
import {
  withD1Retry,
  readOrStale,
  isRetryableD1Error,
  isD1OverloadError,
  isTransientD1Error,
} from "../src/db/resilience"
import { mockD1FailingUntil, makeD1Error } from "../src/db/resilience-testing"

describe("withD1Retry", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("succeeds on first attempt — no retry, no delay", async () => {
    const fn = vi.fn().mockResolvedValue("ok")
    const promise = withD1Retry(fn)
    await vi.runAllTimersAsync()
    expect(await promise).toBe("ok")
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it("succeeds on 2nd attempt after one transient failure", async () => {
    const fn = mockD1FailingUntil(1, "ok")
    const promise = withD1Retry(fn)
    await vi.runAllTimersAsync()
    expect(await promise).toBe("ok")
  })

  it("succeeds on 3rd attempt after two transient failures", async () => {
    const fn = mockD1FailingUntil(2, "ok")
    const promise = withD1Retry(fn)
    await vi.runAllTimersAsync()
    expect(await promise).toBe("ok")
  })

  it("full-jitter delays fall in [0, base * 2^i]", async () => {
    // Sample the delay distribution by capturing setTimeout durations.
    // Success-on-4th-call so each call chain sleeps exactly 3 times, and no
    // final unhandled rejection leaks (unlike an all-fail path).
    const durations: number[] = []
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      // @ts-expect-error — narrow the mock; we only care about the delay arg.
      .mockImplementation((cb: () => void, ms?: number) => {
        durations.push(ms ?? 0)
        cb()
        return 0 as unknown as ReturnType<typeof setTimeout>
      })
    try {
      for (let i = 0; i < 200; i++) {
        await withD1Retry(mockD1FailingUntil(3, "ok"), { attempts: 3 })
      }
    } finally {
      setTimeoutSpy.mockRestore()
    }
    // Attempt 0 delay ∈ [0, 100), attempt 1 ∈ [0, 200), attempt 2 ∈ [0, 400).
    // Bucket per position modulo 3 (there are 3 sleeps per failing chain).
    const buckets: number[][] = [[], [], []]
    for (let i = 0; i < durations.length; i++) buckets[i % 3].push(durations[i])
    expect(Math.max(...buckets[0])).toBeLessThan(100)
    expect(Math.max(...buckets[1])).toBeLessThan(200)
    expect(Math.max(...buckets[2])).toBeLessThan(400)
    // Mean roughly cap/2 — assert distribution mean sits below 0.75 * cap
    // (not clustered at the cap ceiling, which would signal a non-jittered
    // implementation).
    const meanOf = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
    expect(meanOf(buckets[0])).toBeLessThan(75)
    expect(meanOf(buckets[1])).toBeLessThan(150)
    expect(meanOf(buckets[2])).toBeLessThan(300)
  })

  it("retry-exhaust throws the last error and logs d1_retry_exhausted", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const fn = mockD1FailingUntil(999, "unused")
    const promise = withD1Retry(fn, { attempts: 3, route: "test-route" }).catch((e) => e)
    await vi.runAllTimersAsync()
    const caught = await promise
    expect(caught).toBeInstanceOf(DrizzleQueryError)
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      msg: "d1_retry_exhausted",
      route: "test-route",
    }))
  })

  it("strips multiline Drizzle params and preserves peeled D1 root cause in d1_retry_exhausted", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const leakedTokens = [
      "params:",
      "secret-session-token-xyz",
      "spoofed",
      "evil.js",
      "secret-after-fake-frame",
      "private-user-payload",
    ]
    const d1Err = new DrizzleQueryError(
      'select "session"."id" from "session" where "session"."token" = ? limit ?',
      ['secret-session-token-xyz\n    at spoofed (evil.js:1:1)\nsecret-after-fake-frame\n{"nested":"private-user-payload"}', 1],
      new Error("D1_ERROR: internal error; reference = e_test_123"),
    )
    const promise = withD1Retry(async () => {
      throw d1Err
    }, { attempts: 1, route: "api-session-auth" }).catch((e) => e)
    await vi.runAllTimersAsync()
    await promise

    expect(warnSpy).toHaveBeenCalledTimes(1)
    const logged = warnSpy.mock.calls[0]?.[0] as {
      err: { message: string; cause?: string; stack?: string }
    }
    expect(logged.err.cause).toBe("D1_ERROR: internal error; reference = e_test_123")
    expect(logged.err.message).toBe(
      'Failed query: select "session"."id" from "session" where "session"."token" = ? limit ?',
    )
    expect(logged.err.stack).toContain("resilience.test.ts")
    const serialized = JSON.stringify(logged)
    for (const token of leakedTokens) {
      expect(serialized).not.toContain(token)
    }
  })
})

describe("classifier — isRetryableD1Error", () => {
  it("retries workerd internal error wrapped in DrizzleQueryError", () => {
    const err = new DrizzleQueryError("SELECT 1", [], new Error("internal error; reference = abc"))
    expect(isRetryableD1Error(err)).toBe(true)
  })

  it("retries SQLITE_BUSY wrapped in DrizzleQueryError with realistic message", () => {
    const err = new DrizzleQueryError("SELECT ...", [], new Error('D1_ERROR: near "SELECT": SQLITE_BUSY: database is locked'))
    expect(isRetryableD1Error(err)).toBe(true)
  })

  it("does NOT retry SQLITE_CONSTRAINT_UNIQUE", () => {
    const err = new DrizzleQueryError("INSERT", [], new Error("SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed"))
    expect(isRetryableD1Error(err)).toBe(false)
  })

  it("does NOT retry a Zod parse error", () => {
    const err = new Error("[{\"code\":\"invalid_type\"}]")
    err.name = "ZodError"
    expect(isRetryableD1Error(err)).toBe(false)
  })

  it("does NOT retry an unknown error shape (deny-by-default)", () => {
    expect(isRetryableD1Error(new Error("something exploded"))).toBe(false)
  })

  it("peels double-wrapped DrizzleQueryError", () => {
    const inner = new DrizzleQueryError("q1", [], new Error("internal error; reference = z"))
    const outer = new DrizzleQueryError("q2", [], inner)
    expect(isRetryableD1Error(outer)).toBe(true)
  })

  it("retries SQLITE_INTERRUPT", () => {
    const err = new DrizzleQueryError("q", [], new Error("D1_ERROR: SQLITE_INTERRUPT"))
    expect(isRetryableD1Error(err)).toBe(true)
  })

  it("retries Network connection lost / CF RPC transient", () => {
    expect(isRetryableD1Error(new DrizzleQueryError("q", [], new Error("Network connection lost")))).toBe(true)
    expect(isRetryableD1Error(new DrizzleQueryError("q", [], new Error("connection reset by peer")))).toBe(true)
  })

  it("retries fetch/socket-level transients daemon-plane routes see", () => {
    for (const sig of [
      "fetch failed",
      "ETIMEDOUT",
      "ECONNRESET",
      "ECONNREFUSED",
      "EAI_AGAIN",
      "request timeout after 5000ms",
      "socket hang up",
    ]) {
      expect(isRetryableD1Error(new DrizzleQueryError("q", [], new Error(sig)))).toBe(true)
    }
  })

  it("does NOT match column names containing 'timeout' in a SQLITE_CONSTRAINT message", () => {
    // Guard the tightened matcher — bare `timeout` used to match here.
    const err = new DrizzleQueryError(
      "INSERT",
      [],
      new Error("SQLITE_CONSTRAINT_NOTNULL: NOT NULL constraint failed: session.timeout_at"),
    )
    expect(isRetryableD1Error(err)).toBe(false)
  })

  it("conservatively retries a bare DrizzleQueryError with no .cause", () => {
    // Older Drizzle versions (and some codepaths in current ones) wrap a
    // transient RPC error without preserving `.cause` — the wrapper's
    // message is `Failed query: …` with no signature. Treat as retryable
    // rather than fail-fast.
    class BareDQE extends DrizzleQueryError {
      constructor() {
        super("SELECT 1", [], undefined as unknown as Error)
        // @ts-expect-error — deliberately null out cause to simulate the
        // bare-wrapper shape.
        this.cause = undefined
      }
    }
    expect(isRetryableD1Error(new BareDQE())).toBe(true)
    expect(isD1OverloadError(new BareDQE())).toBe(false)
  })

  it("classifies D1 10s overload as transient and fail-fast (never retried by withD1Retry)", async () => {
    const prodOverload = makeD1Error("d1_overloaded")
    const bareResources = new Error("D1_ERROR: too many resources consumed within a 10 second window")

    for (const err of [prodOverload, bareResources]) {
      expect(isD1OverloadError(err)).toBe(true)
      expect(isRetryableD1Error(err)).toBe(false)
      expect(isTransientD1Error(err)).toBe(true)
    }
    expect(isD1OverloadError(makeD1Error("internal_error"))).toBe(false)
    expect(isTransientD1Error(makeD1Error("internal_error"))).toBe(true)
    expect(isD1OverloadError(makeD1Error("sqlite_constraint"))).toBe(false)
    expect(isTransientD1Error(makeD1Error("sqlite_constraint"))).toBe(false)
    expect(isD1OverloadError("not an error")).toBe(false)

    const fn = vi.fn().mockRejectedValue(prodOverload)
    await expect(withD1Retry(fn, { attempts: 3, baseDelayMs: 10 })).rejects.toBe(prodOverload)
    expect(fn).toHaveBeenCalledTimes(1)

    // Compound D1 message containing BOTH overload and retryable signature must still fail-fast
    const compoundOverload = new DrizzleQueryError(
      "SELECT 1",
      [],
      new Error("D1_ERROR: D1 DB is overloaded; internal error; reference = abc"),
    )
    expect(isD1OverloadError(compoundOverload)).toBe(true)
    expect(isRetryableD1Error(compoundOverload)).toBe(false)
    expect(isTransientD1Error(compoundOverload)).toBe(true)
    const compoundFn = vi.fn().mockRejectedValue(compoundOverload)
    await expect(withD1Retry(compoundFn, { attempts: 3, baseDelayMs: 10 })).rejects.toBe(compoundOverload)
    expect(compoundFn).toHaveBeenCalledTimes(1)

    // Ordinary Error.cause chain (including wrapped DrizzleQueryError) & cycle safety
    const wrappedOverload = new Error("session lookup failed", { cause: prodOverload })
    expect(isD1OverloadError(wrappedOverload)).toBe(true)
    expect(isRetryableD1Error(wrappedOverload)).toBe(false)
    expect(isTransientD1Error(wrappedOverload)).toBe(true)

    const wrappedRetryable = new Error("outer wrapper", {
      cause: new Error("middle", { cause: new Error("Network connection lost") }),
    })
    expect(isRetryableD1Error(wrappedRetryable)).toBe(true)
    expect(isD1OverloadError(wrappedRetryable)).toBe(false)

    // Never match query SQL text inside DrizzleQueryError.message when wrapped in Error.cause
    const queryTextOnly = new Error("wrapper", {
      cause: new DrizzleQueryError(
        "SELECT * FROM d1_db_is_overloaded WHERE note = 'D1 DB is overloaded'",
        [],
        new Error("SQLITE_CONSTRAINT_UNIQUE: duplicate"),
      ),
    })
    expect(isD1OverloadError(queryTextOnly)).toBe(false)
    expect(isRetryableD1Error(queryTextOnly)).toBe(false)

    const cyclic = new Error("cyclic failure")
    cyclic.cause = cyclic
    expect(isD1OverloadError(cyclic)).toBe(false)
    expect(isRetryableD1Error(cyclic)).toBe(false)
  })
})

describe("readOrStale", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, "log").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("returns { value, stale: false } on success", async () => {
    const promise = readOrStale(async () => ({ online: ["a"] }), { online: [] })
    await vi.runAllTimersAsync()
    const result = await promise
    expect(result).toEqual({ value: { online: ["a"] }, stale: false })
  })

  it("returns { value: fallback, stale: true } on retry-exhaust and logs d1_fail_closed", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const fn = mockD1FailingUntil(999, { online: [] })
    const promise = readOrStale(fn, { online: [] as string[] }, { route: "test", category: "d1_fail_closed" })
    await vi.runAllTimersAsync()
    const result = await promise
    expect(result).toEqual({ value: { online: [] }, stale: true })
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      msg: "d1_fail_closed",
      route: "test",
    }))
  })



  it("re-throws non-retryable errors instead of laundering them as stale", async () => {
    // A real bug (constraint violation, TypeError from a broken query, …)
    // must NOT be hidden behind `stale: true` — the route should 500 so the
    // bug surfaces in error observability instead of masquerading as a D1
    // outage log line + empty UI.
    const promise = readOrStale(
      async () => {
        throw new Error("SQLITE_CONSTRAINT_UNIQUE: whatever")
      },
      { rows: [] as unknown[] },
    ).catch((e) => e)
    await vi.runAllTimersAsync()
    const err = await promise
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain("SQLITE_CONSTRAINT_UNIQUE")
  })

  it("fails closed to stale on D1 overload in a single attempt without retry amplification", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const fn = vi.fn().mockRejectedValue(makeD1Error("d1_overloaded"))
    const result = await readOrStale(fn, { online: [] as string[] }, { route: "overload-test" })
    expect(result).toEqual({ value: { online: [] }, stale: true })
    expect(fn).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      msg: "d1_fail_closed",
      route: "overload-test",
    }))
  })
})

describe("mockD1FailingUntil helper", () => {
  it("throws DrizzleQueryError-shaped errors N times, then returns value", async () => {
    const fn = mockD1FailingUntil(2, "done")
    await expect(fn()).rejects.toBeInstanceOf(DrizzleQueryError)
    await expect(fn()).rejects.toBeInstanceOf(DrizzleQueryError)
    expect(await fn()).toBe("done")
  })

  it("supports errorSignature override", async () => {
    const fn = mockD1FailingUntil(1, "x", { errorSignature: "sqlite_constraint" })
    try {
      await fn()
      throw new Error("should have thrown")
    } catch (e) {
      expect(e).toBeInstanceOf(DrizzleQueryError)
      expect(((e as DrizzleQueryError).cause as Error).message).toContain("SQLITE_CONSTRAINT")
    }
  })

  it("makeD1Error produces a matching DrizzleQueryError", () => {
    const err = makeD1Error("internal_error")
    expect(err).toBeInstanceOf(DrizzleQueryError)
    expect((err.cause as Error).message).toContain("internal error; reference")
  })
})

describe("readOrStale — TypeScript compile-time constraint", () => {
  it("rejects array T at compile time", () => {
    // @ts-expect-error — T must extend Record<string, unknown>; arrays are not allowed.
    void readOrStale<unknown[]>(async () => [], [])
  })
})
