import { DrizzleQueryError } from "drizzle-orm/errors"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createLogger,
  extractErrorCauseMessage,
  stripDrizzleErrorParams,
} from "../src/logger"

describe("logger Drizzle param redaction and cause extraction", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("strips multiline and spoofed-frame params while preserving SQL with $ replacement sequences and real stack frames", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const secretParam =
      "secret-session-token-xyz\n    at spoofed (evil.js:1:1)\nsecret-after-fake-frame"
    const sqlWithDollarTokens =
      'select "$&", "$\'", "$$" from "session" where "token" = ?'
    const err = new DrizzleQueryError(
      sqlWithDollarTokens,
      [secretParam],
      new Error("D1_ERROR: internal error; reference = e_dollar_1"),
    )

    const log = createLogger({ service: "logger-test" })
    log.warn("query_failed", { err, raw: err.message, asString: String(err) })

    const entry = warnSpy.mock.calls[0]?.[0] as {
      err: { message: string; cause?: string; stack?: string }
      raw: string
      asString: string
    }
    expect(entry.err.message).toBe(`Failed query: ${sqlWithDollarTokens}`)
    expect(entry.err.cause).toBe("D1_ERROR: internal error; reference = e_dollar_1")
    expect(entry.err.stack).toContain(sqlWithDollarTokens)
    expect(entry.err.stack).toContain("logger.test.ts")
    expect(entry.raw).toBe(`Failed query: ${sqlWithDollarTokens}`)

    const serialized = JSON.stringify(entry)
    for (const leaked of [
      "params:",
      "secret-session-token-xyz",
      "spoofed",
      "evil.js",
      "secret-after-fake-frame",
    ]) {
      expect(serialized).not.toContain(leaked)
    }
  })

  it("recursively sanitizes nested objects, arrays, cross-realm Drizzle objects, circular refs, max depth, and throwing getters", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const nestedErr = new DrizzleQueryError(
      'select "id" from "session" where "token" = ?',
      ["nested-secret-1"],
      new Error("SQLITE_BUSY"),
    )
    const crossRealmLike = {
      name: "DrizzleQueryError",
      query: 'select "id" from "user" where "email" = ?',
      params: ["cross-realm-secret-2"],
      message: 'Failed query: select "id" from "user"\nparams: cross-realm-secret-2',
    }
    const circular: Record<string, unknown> = { label: "loop" }
    circular.self = circular
    const shared = { ok: true }
    const deep = { l1: { l2: { l3: { l4: { secret: "too-deep" } } } } }
    const withThrowingGetter: Record<string, unknown> = { safe: "yes" }
    Object.defineProperty(withThrowingGetter, "query", {
      enumerable: true,
      get() {
        throw new Error("getter failed")
      },
    })
    const now = new Date("2026-12-24T00:00:00.000Z")
    const re = /^abc$/
    const url = new URL("https://alook.ai/c/general")

    const log = createLogger({ service: "logger-test" })
    log.error("nested_failure", {
      details: { err: nestedErr },
      errors: [nestedErr, crossRealmLike],
      circular,
      dagA: shared,
      dagB: shared,
      deep,
      withThrowingGetter,
      now,
      re,
      url,
    })

    const entry = errorSpy.mock.calls[0]?.[0] as Record<string, unknown>
    expect(entry.now).toBe(now)
    expect(entry.re).toBe(re)
    expect(entry.url).toBe(url)
    expect(entry.dagA).toEqual({ ok: true })
    expect(entry.dagB).toEqual({ ok: true })
    expect((entry.circular as Record<string, unknown>).self).toBe("[Circular]")
    expect(
      ((((entry.deep as Record<string, unknown>).l1 as Record<string, unknown>).l2 as Record<string, unknown>).l3 as Record<string, unknown>).l4,
    ).toBe("[MaxDepth]")
    expect(entry.withThrowingGetter).toEqual({ safe: "yes" })

    const serialized = JSON.stringify(entry)
    expect(serialized).toContain("SQLITE_BUSY")
    expect(serialized).not.toContain("nested-secret-1")
    expect(serialized).not.toContain("cross-realm-secret-2")
    expect(serialized).not.toContain('"params"')
    expect(serialized).not.toContain("too-deep")
  })

  it("handles self-cycle, multi-hop, string, empty inner, and non-Error causes cleanly", () => {
    const selfCycle = new Error("outer")
    selfCycle.cause = selfCycle
    expect(extractErrorCauseMessage(selfCycle)).toBeUndefined()

    const multiHop = new Error("outer", {
      cause: new Error("middle cause", { cause: new Error("   ") }),
    })
    expect(extractErrorCauseMessage(multiHop)).toBe("middle cause")

    const stringCause = new Error("outer", {
      cause: "Failed query: select 1\nparams: secret-str-cause",
    })
    expect(extractErrorCauseMessage(stringCause)).toBe("Failed query: select 1")

    const nonErrorCause = new Error("outer", { cause: 42 })
    expect(extractErrorCauseMessage(nonErrorCause)).toBeUndefined()
    expect(extractErrorCauseMessage("not-an-error")).toBeUndefined()
    expect(stripDrizzleErrorParams("ordinary log text")).toBe("ordinary log text")
  })

  it("formats sanitized errors cleanly in pretty mode and respects log levels", () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const err = new DrizzleQueryError("select 1", ["pretty-secret"], new Error("D1_BUSY"))
    const log = createLogger({ service: "pretty-svc", pretty: true, level: "info" })
    log.debug("ignored", { err })
    expect(logSpy).not.toHaveBeenCalled()

    log.info("pretty_event", { err })
    expect(logSpy).toHaveBeenCalledOnce()
    const line = String(logSpy.mock.calls[0]?.[0])
    expect(line).toContain("D1_BUSY")
    expect(line).not.toContain("pretty-secret")
    expect(line).not.toContain("params:")
  })
})
