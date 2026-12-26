import { afterEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER as HDR, COMMUNITY_CONTRACT_VERSION as V } from "@alook/shared/community-contract"
import {
  AlookApiError, AlookCommunityError, AlookResourceError, AlookSchemaMismatchError, AlookUnauthorizedError,
} from "./errors"
import {
  assertCommunityContractHeader, bindTransportMethods, cookieAuth, createAlookTransport, IDEMPOTENCY_KEY_HEADER,
  SESSION_ACCOUNT_HEADER, SESSION_ACCOUNT_MISMATCH_HEADER, tokenAuth, withQuery, type AlookTransportOptions,
} from "./transport"

const okHeaders = { [HDR]: String(V) }
const hdr = (init: RequestInit | undefined, key: string) => new Headers(init?.headers).get(key)
const mockT = (fn: (...args: never[]) => Promise<Response>, opts: AlookTransportOptions = {}) =>
  createAlookTransport({ ...opts, fetch: vi.fn(fn) as unknown as typeof fetch })

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("@alook/sdk transport", () => {
  it("applies tokenAuth with credentials=omit and strips conflicting headers", async () => {
    expect(withQuery("/api/x?k=0", { a: "1", b: undefined, c: null, d: true })).toBe("/api/x?k=0&a=1&d=true")
    expect(withQuery("/api/x", {})).toBe("/api/x")
    const fetchMock = vi.fn(async () => Response.json({ ok: true }, { headers: okHeaders }))
    const bearer = createAlookTransport({
      baseUrl: "https://alook.test/",
      auth: tokenAuth(() => "aac_1"),
      fetch: fetchMock as never,
    })
    await bearer.post("/api/community/bots", { name: "N" }, {
      idempotencyKey: "k1",
      query: { dryRun: true },
      authenticationAccount: "u_leaked",
      headers: { [SESSION_ACCOUNT_HEADER]: "u_stale" },
    })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://alook.test/api/community/bots?dryRun=true")
    expect(init.credentials).toBe("omit")
    expect(hdr(init, "Authorization")).toBe("Bearer aac_1")
    expect(hdr(init, SESSION_ACCOUNT_HEADER)).toBeNull()
    expect(hdr(init, IDEMPOTENCY_KEY_HEADER)).toBe("k1")

    await createAlookTransport({ auth: tokenAuth(""), fetch: fetchMock as never })
      .get("/api/community/bots", { headers: { Authorization: "Bearer stale" } })
    const [, emptyInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(emptyInit.credentials).toBe("omit")
    expect(hdr(emptyInit, "Authorization")).toBeNull()
  })

  it("applies cookieAuth, strips Authorization, preserves non-JSON bodies, and handles 204/fetchRaw", async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith("/delete")) return new Response(null, { status: 204, headers: okHeaders })
      if (url.endsWith("/raw")) return new Response("raw", { status: 202, headers: okHeaders })
      return Response.json({ ok: true }, { headers: okHeaders })
    })
    const cookie = createAlookTransport({ auth: cookieAuth({ accountId: () => "u1" }), fetch: fetchMock as never })
    const fd = new FormData()
    fd.append("file", new Blob(["a"]), "a.txt")
    await cookie.post("/api/community/users/me/avatar", fd, { headers: { Authorization: "Bearer stale" } })
    const fdInit = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(fdInit.credentials).toBe("include")
    expect(hdr(fdInit, "Authorization")).toBeNull()
    expect(hdr(fdInit, "Content-Type")).toBeNull()
    expect(hdr(fdInit, SESSION_ACCOUNT_HEADER)).toBe("u1")

    await cookie.put("/api/community/blob", new Blob(["hi"], { type: "text/plain" }))
    await cookie.put("/api/community/bytes", new Uint8Array([1, 2, 3]))
    await cookie.patch("/api/other", new URLSearchParams({ a: "1" }))
    for (const i of [1, 2, 3]) expect(hdr(fetchMock.mock.calls[i]?.[1] as RequestInit, "Content-Type")).toBeNull()
    expect(await cookie.delete("/api/community/delete")).toBeUndefined()
    expect((await cookie.fetchRaw("/api/community/raw", { method: "POST" })).status).toBe(202)
  })

  it("keeps fetchRaw settled on mid-flight abort and guards GET in bindTransportMethods", async () => {
    const ac = new AbortController()
    const settled = await mockT(async () => {
      ac.abort()
      return new Response("ok", { status: 200, headers: okHeaders })
    }).fetchRaw("/api/community/raw", { method: "POST", signal: ac.signal })
    expect(settled.status).toBe(200)

    const reqSpy = vi.fn(async () => ({ ok: true }))
    const bound = bindTransportMethods(reqSpy as never, vi.fn(), { omitDefaultGetMethod: true })
    await bound.get("/api/x")
    await bound.get("/api/x", { method: "POST" })
    expect(reqSpy).toHaveBeenNthCalledWith(1, "/api/x", undefined)
    expect(reqSpy).toHaveBeenNthCalledWith(2, "/api/x", { method: "GET" })
  })

  it("maps async and sync TypeErrors, 409/401/429/500, and structured community errors", async () => {
    await expect(mockT(async () => { throw new TypeError("offline") }).get("/api/community/bots", { authenticationAccount: "u1" }))
      .rejects.toMatchObject({ status: 0, isNetworkError: true })
    const syncFetch = (() => { throw new TypeError("bad url") }) as unknown as typeof fetch
    await expect(createAlookTransport({ fetch: syncFetch }).get("/api/community/bots"))
      .rejects.toMatchObject({ status: 0, isNetworkError: true })
    await expect(mockT(async () => Response.json({}, { status: 409, headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" } }))
      .get("/api/community/bots")).rejects.toMatchObject({ name: "AbortError" })
    await expect(mockT(async () => new Response(null, { status: 401 })).get("/api/other", { onUnauthorized: async () => false }))
      .rejects.toMatchObject({ name: "AbortError" })
    const onUnauthorized = vi.fn()
    await expect(mockT(async () => new Response(null, { status: 401 }), { hooks: { onUnauthorized } }).get("/api/other"))
      .rejects.toBeInstanceOf(AlookUnauthorizedError)
    expect(onUnauthorized).toHaveBeenCalledOnce()
    await expect(mockT(async () => new Response("slow", { status: 429 })).get("/api/other")).rejects.toMatchObject({ status: 429 })
    await expect(mockT(async () => Response.json({ error: "validation error", details: ["name: required"] }, { status: 500 }))
      .get("/api/other")).rejects.toMatchObject({ status: 500, message: "Name is required" })
    const commErr = (code: string, status: number, cv: number = V) =>
      Response.json({ contractVersion: cv, error: { code, message: "E", retryable: status === 429 } }, { status, headers: okHeaders })
    await expect(mockT(async () => commErr("not_allowed", 403)).get("/api/community/bots")).rejects.toBeInstanceOf(AlookCommunityError)
    await expect(mockT(async () => commErr("blocked", 426, V + 2)).get("/api/community/bots"))
      .rejects.toBeInstanceOf(AlookSchemaMismatchError)
    const onParseError = vi.fn()
    await expect(mockT(async () => Response.json({ bad: true }, { status: 400, headers: okHeaders }), { hooks: { onParseError } })
      .get("/api/community/bots")).rejects.toBeInstanceOf(AlookResourceError)
    expect(onParseError).toHaveBeenCalledOnce()
  })

  it("retries lagging reads, runs hooks/decoders, and validates contract headers", async () => {
    vi.useFakeTimers()
    let calls = 0
    const pending = mockT(async () => {
      calls += 1
      return Response.json({ ok: true }, { headers: { [HDR]: String(calls < 2 ? V - 1 : V) } })
    }).get<{ ok: boolean }>("/api/community/bots")
    await vi.advanceTimersByTimeAsync(300)
    await expect(pending).resolves.toEqual({ ok: true })

    const ac = new AbortController()
    const aborted = mockT(async () => Response.json({}, { headers: { [HDR]: String(V - 1) } }))
      .get("/api/community/bots", { signal: ac.signal }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(50)
    ac.abort()
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" })

    const afterDecoded = vi.fn()
    const readRes = (cv: number = V) =>
      Response.json({ contractVersion: cv, channelId: "c1", changed: true, targetSeq: 1, revision: 1 }, { headers: okHeaders })
    const hooked = mockT(async () => readRes(), {
      hooks: {
        beforeRequest: async ({ options }) => ({ ...options, headers: { "X-Custom": "1" } }),
        getCommunityReadDecoder: () => (_p, _m, _r, v) => ({ custom: v }),
        afterDecoded,
      },
    })
    expect(await hooked.put("/api/community/channels/c1/read", { seq: 1 })).toMatchObject({ custom: { channelId: "c1" } })
    expect(afterDecoded).toHaveBeenCalledOnce()
    await expect(mockT(async () => readRes(V + 3), { hooks: { onSchemaMismatch: (v) => new AlookApiError(`u:${v}`, 426) } })
      .put("/api/community/channels/c1/read", {})).rejects.toMatchObject({ message: `u:${V + 3}` })

    const onServerBehind = vi.fn()
    expect(() => assertCommunityContractHeader(new Response(null, { headers: okHeaders }), "/api/community/bots")).not.toThrow()
    expect(() => assertCommunityContractHeader(new Response(null, { headers: { [HDR]: String(V + 1) } })))
      .toThrow(AlookSchemaMismatchError)
    const behindRes = new Response(null, { headers: { [HDR]: String(V - 1) } })
    expect(() => assertCommunityContractHeader(behindRes, "/api/community/bots", { onServerBehind })).toThrow(AlookResourceError)
    expect(onServerBehind).toHaveBeenCalledOnce()
    expect(() => assertCommunityContractHeader(new Response(), "/api/community/bots")).toThrow(AlookResourceError)
  })
})
