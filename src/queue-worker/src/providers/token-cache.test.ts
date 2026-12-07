import { describe, expect, it, vi } from "vitest"
import { createSingleFlightTokenCache } from "./token-cache"

const REFRESH_MS = 50 * 60 * 1000
const EXPIRATION_MS = 60 * 60 * 1000

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

function makeCache(overrides: {
  createToken: (config: { id: string }, issuedAt: number) => Promise<string>
  now?: () => number
}) {
  return createSingleFlightTokenCache({
    createToken: overrides.createToken,
    createFingerprint: async (config) => config.id,
    now: overrides.now,
    resolveGrant: (token) => ({
      token,
      refreshIntervalMs: REFRESH_MS,
      expirationIntervalMs: EXPIRATION_MS,
    }),
  })
}

describe("createSingleFlightTokenCache", () => {
  it("single-flights concurrent requests per authority and isolates distinct authorities", async () => {
    const flights = new Map<string, ReturnType<typeof deferred<string>>>()
    const createToken = vi.fn((config: { id: string }) => {
      const flight = deferred<string>()
      flights.set(config.id, flight)
      return flight.promise
    })
    const getToken = makeCache({ createToken })

    const calls = Promise.all([
      getToken({ id: "a" }),
      getToken({ id: "b" }),
      getToken({ id: "a" }),
    ])
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledTimes(2))
    flights.get("a")!.resolve("token-a")
    flights.get("b")!.resolve("token-b")

    await expect(calls).resolves.toEqual(["token-a", "token-b", "token-a"])
    expect(createToken).toHaveBeenCalledTimes(2)
  })

  it("clears failed flights so subsequent callers recover and isolates sibling authorities", async () => {
    const signingA = deferred<string>()
    const signingB = deferred<string>()
    let aAttempts = 0
    const createToken = vi.fn((config: { id: string }) => {
      if (config.id === "a") {
        aAttempts += 1
        return aAttempts === 1 ? signingA.promise : Promise.resolve("token-a-recovered")
      }
      return signingB.promise
    })
    const getToken = makeCache({ createToken })

    const firstA = getToken({ id: "a" })
    const secondA = getToken({ id: "a" })
    const firstB = getToken({ id: "b" })
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledTimes(2))
    signingA.reject(new Error("A failed"))
    signingB.resolve("token-b")

    await expect(firstA).rejects.toThrow("A failed")
    await expect(secondA).rejects.toThrow("A failed")
    await expect(firstB).resolves.toBe("token-b")
    await expect(getToken({ id: "b" })).resolves.toBe("token-b")
    await expect(getToken({ id: "a" })).resolves.toBe("token-a-recovered")
    expect(createToken).toHaveBeenCalledTimes(3)
  })

  it("refreshes at the refresh boundary with one shared flight", async () => {
    const issuedAt = 1_700_000_000_000
    let now = issuedAt
    const refresh = deferred<string>()
    const createToken = vi.fn()
      .mockResolvedValueOnce("initial-token")
      .mockImplementationOnce(() => refresh.promise)
    const getToken = makeCache({ createToken, now: () => now })

    await expect(getToken({ id: "a" })).resolves.toBe("initial-token")
    now = issuedAt + REFRESH_MS - 1
    await expect(getToken({ id: "a" })).resolves.toBe("initial-token")
    expect(createToken).toHaveBeenCalledTimes(1)

    now += 1
    const refreshes = Promise.all([getToken({ id: "a" }), getToken({ id: "a" }), getToken({ id: "a" })])
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledTimes(2))
    refresh.resolve("refreshed-token")
    await expect(refreshes).resolves.toEqual(["refreshed-token", "refreshed-token", "refreshed-token"])
    expect(createToken).toHaveBeenCalledTimes(2)
  })

  it("falls back after refresh failure only while prior token is unexpired, including across expiry boundary", async () => {
    const issuedAt = 1_700_000_000_000
    let now = issuedAt
    const lateRefresh = deferred<string>()
    const createToken = vi.fn()
      .mockResolvedValueOnce("initial-token")
      .mockRejectedValueOnce(new Error("refresh failed before expiry"))
      .mockImplementationOnce(() => lateRefresh.promise)
    const getToken = makeCache({ createToken, now: () => now })

    await expect(getToken({ id: "a" })).resolves.toBe("initial-token")
    now = issuedAt + EXPIRATION_MS - 1
    await expect(Promise.all([getToken({ id: "a" }), getToken({ id: "a" })]))
      .resolves.toEqual(["initial-token", "initial-token"])

    const crossing = getToken({ id: "a" })
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledTimes(3))
    now += 1
    lateRefresh.reject(new Error("late refresh failure"))
    await expect(crossing).rejects.toThrow("late refresh failure")
  })

  it("never evicts valid or in-flight authorities under capacity pressure and treats clock rollback as zero age", async () => {
    const issuedAt = 1_700_000_000_000
    let now = issuedAt
    const flights = new Map<string, ReturnType<typeof deferred<string>>>()
    const createToken = vi.fn((config: { id: string }) => {
      const flight = deferred<string>()
      flights.set(config.id, flight)
      return flight.promise
    })
    const getToken = makeCache({ createToken, now: () => now })
    const configs = Array.from({ length: 8 }, (_, index) => ({ id: `key-${index}` }))

    const pending = Promise.all([...configs.map(getToken), ...configs.map(getToken)])
    await vi.waitFor(() => expect(createToken).toHaveBeenCalledTimes(configs.length))
    for (const config of configs) flights.get(config.id)!.resolve(`token-${config.id}`)
    await expect(pending).resolves.toEqual([
      ...configs.map((config) => `token-${config.id}`),
      ...configs.map((config) => `token-${config.id}`),
    ])

    now -= 5 * 60 * 1000
    await expect(getToken(configs[0]!)).resolves.toBe("token-key-0")

    now = issuedAt + REFRESH_MS - 1
    await expect(Promise.all(configs.map(getToken))).resolves.toEqual(
      configs.map((config) => `token-${config.id}`),
    )
    expect(createToken).toHaveBeenCalledTimes(configs.length)
  })

  it("preserves authority ownership across bounded A-B settlement permutations", async () => {
    const settlementOrders = [["a", "b"], ["b", "a"]] as const
    const failureSets: readonly (readonly string[])[] = [[], ["a"], ["b"], ["a", "b"]]

    for (const settlementOrder of settlementOrders) {
      for (const failureKeys of failureSets) {
        const signingByKey = new Map([["a", deferred<string>()], ["b", deferred<string>()]])
        const createToken = vi.fn((config: { id: string }) => signingByKey.get(config.id)!.promise)
        const getToken = makeCache({ createToken })
        const requestedKeys = ["a", "b", "a", "b"] as const
        const settled = Promise.allSettled(requestedKeys.map((id) => getToken({ id })))
        await vi.waitFor(() => expect(createToken).toHaveBeenCalledTimes(2))

        for (const key of settlementOrder) {
          const signing = signingByKey.get(key)!
          if (failureKeys.includes(key)) signing.reject(new Error(`${key} failed`))
          else signing.resolve(`token-${key}`)
        }

        const results = await settled
        for (const [index, result] of results.entries()) {
          const key = requestedKeys[index]!
          if (failureKeys.includes(key)) expect(result.status).toBe("rejected")
          else expect(result).toEqual({ status: "fulfilled", value: `token-${key}` })
        }
        expect(createToken.mock.calls.map(([config]) => config.id).sort()).toEqual(["a", "b"])
      }
    }
  })
})
