import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { checkRateLimit, resolveRateLimitMaxMultiplier } from "./rate-limit"

const mockWsDoFetch = vi.fn()
vi.mock("@/lib/broadcast", () => ({
  wsDoFetch: (...a: unknown[]) => mockWsDoFetch(...a),
}))

describe("checkRateLimit — unified rate-limit entry", () => {
  beforeEach(() => {
    mockWsDoFetch.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("looks up the registered policy and forwards it to the DO", async () => {
    mockWsDoFetch.mockResolvedValue(
      new Response(JSON.stringify({ allowed: true }), { status: 200 }),
    )
    await checkRateLimit({} as Env, "community:msgSend", "u_1")
    const [, path, init] = mockWsDoFetch.mock.calls[0]!
    expect(path).toBe("/rate-limit/check")
    const body = JSON.parse((init as RequestInit).body as string)
    expect(body).toEqual({
      name: "community:msgSend",
      key: "u_1",
      windowMs: 10_000,
      max: 30,
    })
  })

  it("supports per-call overrides for policies whose limits are configurable", async () => {
    mockWsDoFetch.mockResolvedValue(
      new Response(JSON.stringify({ allowed: true }), { status: 200 }),
    )
    await checkRateLimit({} as Env, "auth:otpSend", "a@b.com", {
      windowMs: 120_000,
      max: 3,
    })
    const [, , init] = mockWsDoFetch.mock.calls[0]!
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      name: "auth:otpSend",
      key: "a@b.com",
      windowMs: 120_000,
      max: 3,
    })
  })

  it("returns the DO response verbatim on success", async () => {
    mockWsDoFetch.mockResolvedValue(
      new Response(JSON.stringify({ allowed: false, retryAfterSec: 7 }), { status: 200 }),
    )
    const r = await checkRateLimit({} as Env, "community:msgSend", "u_1")
    expect(r).toEqual({ allowed: false, retryAfterSec: 7 })
  })

  it("fails open on non-2xx transport failure", async () => {
    mockWsDoFetch.mockResolvedValue(new Response("boom", { status: 503 }))
    const r = await checkRateLimit({} as Env, "community:msgSend", "u_1")
    expect(r).toEqual({ allowed: true })
  })

  it("fails open when wsDoFetch throws", async () => {
    mockWsDoFetch.mockRejectedValue(new Error("network"))
    const r = await checkRateLimit({} as Env, "community:msgSend", "u_1")
    expect(r).toEqual({ allowed: true })
  })
})

it("fails closed only for upload admission when the rate limiter is unavailable", async () => {
  mockWsDoFetch.mockRejectedValue(new Error("DO unavailable"))
  expect(await checkRateLimit({} as Env, "community:upload", "owner")).toEqual({ allowed: false, retryAfterSec: 60 })
  expect(await checkRateLimit({} as Env, "community:msgSend", "owner")).toEqual({ allowed: true })
})


it("uses the feedback owner policy and fails closed when quota cannot be checked", async () => {
  mockWsDoFetch.mockResolvedValueOnce(Response.json({ allowed: true }));
  expect(await checkRateLimit({} as Env, "community:feedback", "owner")).toEqual({ allowed: true });
  const [, path, init] = mockWsDoFetch.mock.calls.at(-1)!;
  expect(path).toBe("/rate-limit/check");
  expect(JSON.parse(init.body)).toEqual({ name: "community:feedback", key: "owner", windowMs: 3_600_000, max: 10 });
  mockWsDoFetch.mockRejectedValueOnce(new Error("unavailable"));
  expect(await checkRateLimit({} as Env, "community:feedback", "owner")).toEqual({ allowed: false, retryAfterSec: 60 });
  mockWsDoFetch.mockResolvedValueOnce(new Response("unavailable", { status: 503 }));
  expect(await checkRateLimit({} as Env, "community:feedback", "owner")).toEqual({ allowed: false, retryAfterSec: 60 });
});

describe("RATE_LIMIT_MAX_MULTIPLIER", () => {
  beforeEach(() => {
    mockWsDoFetch.mockReset()
  })

  it.each([
    [undefined, 1],
    ["", 1],
    ["   ", 1],
    ["1", 1],
    ["25", 25],
    [" 100 ", 100],
    ["1000", 1000],
    ["0", 1],
    ["-1", 1],
    ["-100", 1],
    ["1001", 1],
    ["999999", 1],
    ["1.5", 1],
    ["1e2", 1],
    ["10x", 1],
    ["abc", 1],
    ["Infinity", 1],
    ["NaN", 1],
  ])("parses %j as %d", (raw, expected) => {
    expect(resolveRateLimitMaxMultiplier(raw)).toBe(expected)
  })

  it("scales policy and override ceilings without changing windowMs or failClosed", async () => {
    mockWsDoFetch.mockResolvedValueOnce(Response.json({ allowed: true }))
    await checkRateLimit({ RATE_LIMIT_MAX_MULTIPLIER: "100" } as Env, "community:msgSend", "u_1")
    expect(JSON.parse((mockWsDoFetch.mock.calls[0]![2] as RequestInit).body as string)).toEqual({
      name: "community:msgSend",
      key: "u_1",
      windowMs: 10_000,
      max: 3000,
    })

    mockWsDoFetch.mockResolvedValueOnce(Response.json({ allowed: true }))
    await checkRateLimit(
      { RATE_LIMIT_MAX_MULTIPLIER: "100" } as Env,
      "auth:otpSend",
      "a@b.com",
      { windowMs: 120_000, max: 3 },
    )
    expect(JSON.parse((mockWsDoFetch.mock.calls[1]![2] as RequestInit).body as string)).toEqual({
      name: "auth:otpSend",
      key: "a@b.com",
      windowMs: 120_000,
      max: 300,
    })

    mockWsDoFetch.mockRejectedValueOnce(new Error("DO unavailable"))
    expect(
      await checkRateLimit({ RATE_LIMIT_MAX_MULTIPLIER: "100" } as Env, "community:upload", "u_1"),
    ).toEqual({ allowed: false, retryAfterSec: 60 })
  })

  it.each(["0", "1001", "1.5", "abc"])(
    "falls back to multiplier 1 for invalid RATE_LIMIT_MAX_MULTIPLIER=%j",
    async (invalid) => {
      mockWsDoFetch.mockResolvedValueOnce(Response.json({ allowed: true }))
      await checkRateLimit({ RATE_LIMIT_MAX_MULTIPLIER: invalid } as Env, "community:msgSend", "u_1")
      expect(JSON.parse((mockWsDoFetch.mock.calls[0]![2] as RequestInit).body as string)).toEqual({
        name: "community:msgSend",
        key: "u_1",
        windowMs: 10_000,
        max: 30,
      })
    },
  )
})
