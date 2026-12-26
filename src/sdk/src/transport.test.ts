import { afterEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import {
  AlookApiError,
  AlookCommunityError,
  AlookResourceError,
  AlookSchemaMismatchError,
  AlookUnauthorizedError,
} from "./errors"
import {
  assertCommunityContractHeader,
  buildQueryString,
  cookieAuth,
  createAlookTransport,
  IDEMPOTENCY_KEY_HEADER,
  SESSION_ACCOUNT_HEADER,
  SESSION_ACCOUNT_MISMATCH_HEADER,
  tokenAuth,
  withQuery,
} from "./transport"

const okHeaders = { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION) }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe("@alook/sdk transport", () => {
  it("builds query strings and attaches auth, contract, and idempotency headers", async () => {
    expect(buildQueryString(undefined)).toBe("")
    expect(buildQueryString({ a: 1, b: undefined, c: null, d: true })).toBe("a=1&d=true")
    expect(withQuery("/api/x", { a: "1" })).toBe("/api/x?a=1")
    expect(withQuery("/api/x?k=0", { a: "1" })).toBe("/api/x?k=0&a=1")
    expect(withQuery("/api/x", {})).toBe("/api/x")

    const fetchMock = vi.fn(async () => Response.json({ ok: true }, { headers: okHeaders }))
    const transport = createAlookTransport({
      baseUrl: "https://alook.test/",
      auth: tokenAuth(() => "aac_secret"),
      fetch: fetchMock as unknown as typeof fetch,
    })

    const res = await transport.post<{ ok: boolean }>(
      "/api/community/bots",
      { name: "Nova" },
      { idempotencyKey: "idem-1", query: { dryRun: true } },
    )
    expect(res).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://alook.test/api/community/bots?dryRun=true")
    const headers = new Headers(init.headers)
    expect(headers.get("Authorization")).toBe("Bearer aac_secret")
    expect(headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(COMMUNITY_CONTRACT_VERSION))
    expect(headers.get(IDEMPOTENCY_KEY_HEADER)).toBe("idem-1")
    expect(headers.get("Content-Type")).toBe("application/json")
    expect(init.cache).toBe("no-store")
    expect(init.body).toBe(JSON.stringify({ name: "Nova" }))
  })

  it("supports cookieAuth, FormData, string/URLSearchParams bodies, 204, and raw fetches", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/delete")) return new Response(null, { status: 204, headers: okHeaders })
      if (url.endsWith("/raw")) return new Response("raw-body", { status: 202, headers: okHeaders })
      return Response.json({ bodyType: typeof init?.body }, { headers: okHeaders })
    })
    const transport = createAlookTransport({
      auth: cookieAuth({ accountId: () => "acc_default" }),
      fetch: fetchMock as unknown as typeof fetch,
    })

    const form = new FormData()
    form.append("file", new Blob(["abc"]), "a.txt")
    await transport.post("/api/community/users/me/avatar", form)
    const avatarInit = fetchMock.mock.calls[0]?.[1] as RequestInit
    expect(avatarInit.credentials).toBe("include")
    expect(new Headers(avatarInit.headers).get("Content-Type")).toBeNull()
    expect(new Headers(avatarInit.headers).get(SESSION_ACCOUNT_HEADER)).toBe("acc_default")

    await transport.put("/api/community/non-empty", "raw-str", { authenticationAccount: "acc_override" })
    expect(new Headers((fetchMock.mock.calls[1]?.[1] as RequestInit).headers).get(SESSION_ACCOUNT_HEADER)).toBe("acc_override")

    await transport.patch("/api/other", new URLSearchParams({ a: "1" }))
    expect(new Headers((fetchMock.mock.calls[2]?.[1] as RequestInit).headers).get(SESSION_ACCOUNT_HEADER)).toBeNull()

    const deleted = await transport.delete<void>("/api/community/delete")
    expect(deleted).toBeUndefined()

    const rawRes = await transport.fetchRaw("/api/community/raw", { method: "POST" })
    expect(rawRes.status).toBe(202)
    expect(await rawRes.text()).toBe("raw-body")

    const inFlightController = new AbortController()
    const deferredTransport = createAlookTransport({
      auth: cookieAuth(),
      fetch: vi.fn(async () => {
        inFlightController.abort()
        return new Response("settled", { status: 200, headers: okHeaders })
      }) as unknown as typeof fetch,
    })
    const settledRaw = await deferredTransport.fetchRaw("/api/community/raw", {
      method: "POST",
      signal: inFlightController.signal,
    })
    expect(settledRaw.status).toBe(200)
    expect(await settledRaw.text()).toBe("settled")
  })

  it("handles auth-free transport account header, network errors, 409 mismatch, 401, 429, 500, and structured errors", async () => {
    const transportNoAuth = createAlookTransport({
      fetch: vi.fn(async () => {
        throw new TypeError("Failed to fetch")
      }) as unknown as typeof fetch,
    })
    await expect(transportNoAuth.get("/api/community/bots", { authenticationAccount: "u1" })).rejects.toMatchObject({
      status: 0,
      isNetworkError: true,
    })

    const mismatchTransport = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json({}, { status: 409, headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" } }),
      ) as unknown as typeof fetch,
    })
    await expect(mismatchTransport.get("/api/community/bots")).rejects.toMatchObject({ name: "AbortError" })

    const unauthTransport = createAlookTransport({
      fetch: vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch,
    })
    await expect(
      unauthTransport.get("/api/other", { onUnauthorized: async () => false }),
    ).rejects.toMatchObject({ name: "AbortError" })
    await expect(
      unauthTransport.get("/api/other", { onUnauthorized: async () => true }),
    ).rejects.toBeInstanceOf(AlookUnauthorizedError)

    const onUnauthorizedHook = vi.fn()
    const hookedUnauth = createAlookTransport({
      fetch: vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch,
      hooks: { onUnauthorized: onUnauthorizedHook },
    })
    await expect(hookedUnauth.get("/api/other")).rejects.toBeInstanceOf(AlookUnauthorizedError)
    expect(onUnauthorizedHook).toHaveBeenCalledOnce()

    const rateTransport = createAlookTransport({
      fetch: vi.fn(async () => new Response("slow", { status: 429 })) as unknown as typeof fetch,
    })
    await expect(rateTransport.get("/api/other")).rejects.toMatchObject({
      status: 429,
      message: "Please wait a moment before trying again",
    })

    const serverErrTransport = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json({ error: "validation error", details: ["name: required"] }, { status: 500 }),
      ) as unknown as typeof fetch,
    })
    await expect(serverErrTransport.get("/api/other")).rejects.toMatchObject({
      status: 500,
      message: "Name is required",
      details: ["name: required"],
    })

    const emptyErrTransport = createAlookTransport({
      fetch: vi.fn(async () => new Response("", { status: 400 })) as unknown as typeof fetch,
    })
    await expect(emptyErrTransport.get("/api/other")).rejects.toMatchObject({
      status: 400,
      message: "Something went wrong",
    })

    const communityErrTransport = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json(
          {
            contractVersion: COMMUNITY_CONTRACT_VERSION,
            error: { code: "not_allowed", message: "Forbidden", retryable: false },
          },
          { status: 403, headers: okHeaders },
        ),
      ) as unknown as typeof fetch,
    })
    const err = await communityErrTransport.get("/api/community/bots").catch((e) => e)
    expect(err).toBeInstanceOf(AlookCommunityError)
    expect(err).toMatchObject({ code: "not_allowed", status: 403, message: "Forbidden" })

    const schemaErrTransport = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json(
          { contractVersion: COMMUNITY_CONTRACT_VERSION + 2, error: { code: "blocked", message: "x", retryable: false } },
          { status: 426, headers: okHeaders },
        ),
      ) as unknown as typeof fetch,
    })
    await expect(schemaErrTransport.get("/api/community/bots")).rejects.toBeInstanceOf(AlookSchemaMismatchError)

    const onParseError = vi.fn()
    const badCommunityErr = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json({ bad: true }, { status: 400, headers: okHeaders }),
      ) as unknown as typeof fetch,
      hooks: { onParseError },
    })
    await expect(badCommunityErr.get("/api/community/bots")).rejects.toBeInstanceOf(AlookResourceError)
    expect(onParseError).toHaveBeenCalledOnce()
  })

  it("retries lagging GET/HEAD reads, respects abort, and runs beforeRequest/afterDecoded/decoder hooks", async () => {
    vi.useFakeTimers()
    let calls = 0
    const retryFetch = vi.fn(async () => {
      calls += 1
      return Response.json(
        { ok: true },
        {
          headers: {
            [COMMUNITY_CONTRACT_HEADER]: String(calls < 2 ? COMMUNITY_CONTRACT_VERSION - 1 : COMMUNITY_CONTRACT_VERSION),
          },
        },
      )
    })
    const transport = createAlookTransport({ fetch: retryFetch as unknown as typeof fetch })
    const pending = transport.get<{ ok: boolean }>("/api/community/bots")
    await vi.advanceTimersByTimeAsync(300)
    await expect(pending).resolves.toEqual({ ok: true })
    expect(calls).toBe(2)

    const abortController = new AbortController()
    const laggingAlways = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json({}, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION - 1) } }),
      ) as unknown as typeof fetch,
    })
    const abortedPending = laggingAlways.get("/api/community/bots", { signal: abortController.signal }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(50)
    abortController.abort()
    await expect(abortedPending).resolves.toMatchObject({ name: "AbortError" })

    const afterDecoded = vi.fn()
    const decoder = vi.fn((_p, _m, _r, v) => ({ custom: v }))
    const hooked = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json(
          { contractVersion: COMMUNITY_CONTRACT_VERSION, channelId: "c1", changed: true, targetSeq: 1, revision: 1 },
          { headers: okHeaders },
        ),
      ) as unknown as typeof fetch,
      hooks: {
        beforeRequest: async ({ options }) => ({ ...options, headers: { "X-Custom": "1" } }),
        getCommunityReadDecoder: () => decoder,
        afterDecoded,
      },
    })
    const decoded = await hooked.put("/api/community/channels/c1/read", { seq: 1 })
    expect(decoded).toMatchObject({ custom: { channelId: "c1" } })
    expect(decoder).toHaveBeenCalledOnce()
    expect(afterDecoded).toHaveBeenCalledOnce()

    const fallbackDynamic = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json(
          { contractVersion: COMMUNITY_CONTRACT_VERSION + 3, channelId: "c1", changed: true, targetSeq: 1, revision: 1 },
          { headers: okHeaders },
        ),
      ) as unknown as typeof fetch,
      hooks: {
        onSchemaMismatch: (version) => new AlookApiError(`upgrade:${version}`, 426),
      },
    })
    await expect(fallbackDynamic.put("/api/community/channels/c1/read", {})).rejects.toMatchObject({
      message: `upgrade:${COMMUNITY_CONTRACT_VERSION + 3}`,
    })
  })

  it("validates community contract headers directly", () => {
    const onServerBehind = vi.fn()
    expect(() =>
      assertCommunityContractHeader(new Response(null, { headers: okHeaders }), "/api/community/bots"),
    ).not.toThrow()
    expect(() =>
      assertCommunityContractHeader(
        new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION + 1) } }),
        "/api/community/bots",
      ),
    ).toThrow(AlookSchemaMismatchError)
    expect(() =>
      assertCommunityContractHeader(
        new Response(null, { headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION - 1) } }),
        "/api/community/bots",
        { onServerBehind },
      ),
    ).toThrow(AlookResourceError)
    expect(onServerBehind).toHaveBeenCalledOnce()
    expect(() => assertCommunityContractHeader(new Response(), "/api/community/bots")).toThrow(AlookResourceError)
  })

  it("handles non-TypeError fetch throws, error-body read failures, non-community parse errors, and 429 community errors", async () => {
    const customErr = new Error("custom failure")
    const throwingTransport = createAlookTransport({
      fetch: vi.fn(async () => {
        throw customErr
      }) as unknown as typeof fetch,
    })
    await expect(throwingTransport.get("/api/other")).rejects.toBe(customErr)

    const bodyErrResponse = new Response("x", { status: 500 })
    vi.spyOn(bodyErrResponse, "text").mockRejectedValueOnce(new Error("stream broken"))
    const bodyErrTransport = createAlookTransport({
      fetch: vi.fn(async () => bodyErrResponse) as unknown as typeof fetch,
    })
    await expect(bodyErrTransport.get("/api/other")).rejects.toMatchObject({ status: 500 })

    const bodyAbortResponse = new Response("x", { status: 500 })
    vi.spyOn(bodyAbortResponse, "text").mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    const bodyAbortTransport = createAlookTransport({
      fetch: vi.fn(async () => bodyAbortResponse) as unknown as typeof fetch,
    })
    await expect(bodyAbortTransport.get("/api/other")).rejects.toMatchObject({ name: "AbortError" })

    const badJsonTransport = createAlookTransport({
      fetch: vi.fn(async () => new Response("{bad", { status: 200 })) as unknown as typeof fetch,
    })
    await expect(badJsonTransport.get("/api/other")).rejects.toBeInstanceOf(SyntaxError)

    const communityRateLimit = createAlookTransport({
      fetch: vi.fn(async () =>
        Response.json(
          {
            contractVersion: COMMUNITY_CONTRACT_VERSION,
            error: { code: "rate_limited", message: "Slow down", retryable: true },
          },
          { status: 429, headers: okHeaders },
        ),
      ) as unknown as typeof fetch,
    })
    await expect(communityRateLimit.get("/api/community/bots")).rejects.toBeInstanceOf(AlookCommunityError)

    const abortDuringSuccessRead = new Response("ok", { status: 200 })
    vi.spyOn(abortDuringSuccessRead, "text").mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
    const abortReadTransport = createAlookTransport({
      fetch: vi.fn(async () => abortDuringSuccessRead) as unknown as typeof fetch,
    })
    await expect(abortReadTransport.get("/api/other")).rejects.toMatchObject({ name: "AbortError" })
  })
})
