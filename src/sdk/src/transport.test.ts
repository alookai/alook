import { afterEach, describe, expect, it, vi } from "vitest"
import { COMMUNITY_CONTRACT_HEADER as HDR, COMMUNITY_CONTRACT_VERSION as V } from "@alook/shared/community-contract"
import { createAlookClient } from "./client"
import { createMessagesDomain } from "./domains/messages"
import {
  AlookApiError, AlookCommunityError, AlookResourceError, AlookSchemaMismatchError, AlookUnauthorizedError,
} from "./errors"
import {
  assertCommunityContractHeader, bindTransportMethods, cookieAuth, createAlookTransport,
  DEFAULT_REQUEST_TIMEOUT_MS, IDEMPOTENCY_KEY_HEADER, SESSION_ACCOUNT_HEADER,
  SESSION_ACCOUNT_MISMATCH_HEADER, tokenAuth, type AlookTransportOptions,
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
  it("applies tokenAuth with trim/credentials=omit, strips headers, and serializes query params", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ ok: true }, { headers: okHeaders }),
    )
    const bearer = createAlookTransport({
      baseUrl: "https://alook.test/",
      auth: tokenAuth(() => "  aac_1  "),
      fetch: fetchMock as never,
    })
    await bearer.post("/api/community/bots?k=0", { name: "N" }, {
      idempotencyKey: "k1",
      query: { a: "1", b: undefined, c: null, d: true },
      authenticationAccount: "u_leaked",
      headers: { [SESSION_ACCOUNT_HEADER]: "u_stale" },
    })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("https://alook.test/api/community/bots?k=0&a=1&d=true")
    expect(init.credentials).toBe("omit")
    expect(hdr(init, "Authorization")).toBe("Bearer aac_1")
    expect(hdr(init, SESSION_ACCOUNT_HEADER)).toBeNull()
    expect(hdr(init, IDEMPOTENCY_KEY_HEADER)).toBe("k1")

    await bearer.get("/api/x", { query: {} })
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://alook.test/api/x")

    await createAlookClient({ token: "   ", fetch: fetchMock as never }).transport
      .get("/api/community/bots", { headers: { Authorization: "Bearer stale" } })
    const [, blankInit] = fetchMock.mock.calls[2] as unknown as [string, RequestInit]
    expect(blankInit.credentials).toBe("omit")
    expect(hdr(blankInit, "Authorization")).toBeNull()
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
    const stream = new ReadableStream({ start(c) { c.close() } })
    await cookie.post("/api/other", stream)
    for (const i of [1, 2, 3, 4]) {
      expect(hdr(fetchMock.mock.calls[i]?.[1] as RequestInit, "Content-Type")).toBeNull()
    }
    expect((fetchMock.mock.calls[4]?.[1] as RequestInit).body).toBe(stream)
    expect(await cookie.delete("/api/community/delete")).toBeUndefined()
    expect((await cookie.fetchRaw("/api/community/raw", { method: "POST" })).status).toBe(202)
    expect(hdr(fetchMock.mock.calls[6]?.[1] as RequestInit, "Content-Type")).toBeNull()
    await cookie.fetchRaw("/api/community/raw", { method: "POST", body: JSON.stringify({ a: 1 }) })
    expect(hdr(fetchMock.mock.calls[7]?.[1] as RequestInit, "Content-Type")).toBe("application/json")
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
    await bound.get("/api/x", { method: "" })
    expect(reqSpy).toHaveBeenNthCalledWith(1, "/api/x", undefined)
    expect(reqSpy).toHaveBeenNthCalledWith(2, "/api/x", { method: "GET" })
    expect(reqSpy).toHaveBeenNthCalledWith(3, "/api/x", { method: "GET" })
  })

  it("maps async and sync TypeErrors, 409/401/429/500, and structured community errors", async () => {
    const offline = mockT(async () => { throw new TypeError("offline") })
    await expect(offline.get("/api/community/bots", { authenticationAccount: "u1" }))
      .rejects.toMatchObject({ status: 0, isNetworkError: true })
    const syncFetch = (() => { throw new TypeError("bad url") }) as unknown as typeof fetch
    await expect(createAlookTransport({ fetch: syncFetch }).get("/api/community/bots"))
      .rejects.toMatchObject({ status: 0, isNetworkError: true })
    const mismatch = mockT(async () => Response.json({}, {
      status: 409,
      headers: { [SESSION_ACCOUNT_MISMATCH_HEADER]: "1" },
    }))
    await expect(mismatch.get("/api/community/bots")).rejects.toMatchObject({ name: "AbortError" })
    const unauth = mockT(async () => new Response(null, { status: 401 }))
    await expect(unauth.get("/api/other", { onUnauthorized: async () => false }))
      .rejects.toMatchObject({ name: "AbortError" })
    const onUnauthorized = vi.fn()
    await expect(mockT(async () => new Response(null, { status: 401 }), { hooks: { onUnauthorized } })
      .get("/api/other")).rejects.toBeInstanceOf(AlookUnauthorizedError)
    expect(onUnauthorized).toHaveBeenCalledOnce()
    await expect(mockT(async () => new Response("slow", { status: 429 }))
      .get("/api/other")).rejects.toMatchObject({ status: 429 })
    const valErr = mockT(async () =>
      Response.json({ error: "validation error", details: ["name: required"] }, { status: 400 }),
    )
    await expect(valErr.get("/api/other")).rejects.toMatchObject({
      status: 400,
      kind: "validation",
      message: "Name is required",
      isJson: true,
    })
    const serverErr = mockT(async () =>
      Response.json(
        { error: "internal server error" },
        { status: 500, headers: { "X-Request-ID": "req-500-abc" } },
      ),
    )
    await expect(serverErr.get("/api/other")).rejects.toMatchObject({
      status: 500,
      kind: "server",
      retryable: true,
      isJson: true,
      traceId: "req-500-abc",
      message: "Something went wrong.",
    })
    const commErr = (code: string, status: number, cv: number = V) =>
      Response.json(
        { contractVersion: cv, error: { code, message: "E", retryable: status === 429 } },
        { status, headers: okHeaders },
      )
    await expect(mockT(async () => commErr("not_allowed", 403))
      .get("/api/community/bots")).rejects.toBeInstanceOf(AlookCommunityError)
    await expect(mockT(async () => commErr("blocked", 426, V + 2))
      .get("/api/community/bots")).rejects.toBeInstanceOf(AlookSchemaMismatchError)
    const onParseError = vi.fn()
    const badJson = mockT(
      async () => Response.json({ bad: true }, { status: 400, headers: okHeaders }),
      { hooks: { onParseError } },
    )
    await expect(badJson.get("/api/community/bots")).rejects.toBeInstanceOf(AlookResourceError)
    expect(onParseError).toHaveBeenCalledOnce()

    // Non-JSON 403 (WAF HTML) vs JSON 403 (permission), CF-Ray fallback, Retry-After, serverCode, and onRequestError
    const onRequestError = vi.fn()
    const wafRes = mockT(
      async () => new Response("<html>Attention Required!</html>", {
        status: 403,
        headers: { "Content-Type": "text/html", "CF-Ray": "8f1234abcd-SJC" },
      }),
      { hooks: { onRequestError } },
    )
    await expect(wafRes.post("/api/community/machines/pair")).rejects.toMatchObject({
      status: 403,
      kind: "network_blocked",
      code: "network_blocked",
      isJson: false,
      retryable: true,
      isBlocked: true,
      traceId: "8f1234abcd-SJC",
      message: "Couldn't connect. Try another network.",
    })
    expect(onRequestError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "network_blocked", status: 403 }),
      { method: "POST", path: "/api/community/machines/pair" },
    )

    const limitErr = mockT(async () => Response.json(
      { contractVersion: V, error: { code: "not_allowed", message: "MACHINE_LIMIT_REACHED", retryable: false } },
      { status: 403, headers: { ...okHeaders, "X-Request-ID": "req-limit-1" } },
    ))
    await expect(limitErr.post("/api/community/machines/pair")).rejects.toMatchObject({
      status: 403,
      kind: "permission",
      code: "not_allowed",
      serverCode: "MACHINE_LIMIT_REACHED",
      isJson: true,
      retryable: false,
      traceId: "req-limit-1",
      message: "You don't have permission.",
    })

    const rateRes = mockT(async () => new Response("slow", {
      status: 429,
      headers: { "Retry-After": "12", "X-Request-ID": "bad header!" },
    }))
    const rateErr = await rateRes.get("/api/other").catch((e) => e)
    expect(rateErr).toMatchObject({ status: 429, kind: "rate_limited", retryable: true, retryAfterSec: 12 })
    expect((rateErr as AlookApiError).traceId).toBeUndefined()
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
    const readRes = (cv: number = V) => Response.json(
      { contractVersion: cv, channelId: "c1", changed: true, targetSeq: 1, revision: 1 },
      { headers: okHeaders },
    )
    const hooked = mockT(async () => readRes(), {
      hooks: {
        beforeRequest: async ({ options }) => ({ ...options, headers: { "X-Custom": "1" } }),
        getCommunityReadDecoder: () => (_p, _m, _r, v) => ({ custom: v }),
        afterDecoded,
      },
    })
    const decoded = await hooked.put("/api/community/channels/c1/read", { seq: 1 })
    expect(decoded).toMatchObject({ custom: { channelId: "c1" } })
    expect(afterDecoded).toHaveBeenCalledOnce()
    const onMismatch = mockT(
      async () => readRes(V + 3),
      { hooks: { onSchemaMismatch: (v) => new AlookApiError(`u:${v}`, 426) } },
    )
    await expect(onMismatch.put("/api/community/channels/c1/read", {})).rejects.toMatchObject({ message: `u:${V + 3}` })

    const onServerBehind = vi.fn()
    const okRes = new Response(null, { headers: okHeaders })
    expect(() => assertCommunityContractHeader(okRes, "/api/community/bots")).not.toThrow()
    expect(() => assertCommunityContractHeader(new Response(null, { headers: { [HDR]: String(V + 1) } })))
      .toThrow(AlookSchemaMismatchError)
    const behindRes = new Response(null, { headers: { [HDR]: String(V - 1) } })
    expect(() => assertCommunityContractHeader(behindRes, "/api/community/bots", { onServerBehind }))
      .toThrow(AlookResourceError)
    expect(onServerBehind).toHaveBeenCalledOnce()
    expect(() => assertCommunityContractHeader(new Response(), "/api/community/bots")).toThrow(AlookResourceError)
  })

  it("enforces bounded default timeout across fetch and body read, retries safe reads once, and never retries mutations", async () => {
    vi.useFakeTimers()
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(15_000)

    const hangingFetch = (onAttempt?: (attempt: number, signal?: AbortSignal | null) => Promise<Response> | null) => {
      let attempt = 0
      const signals: Array<AbortSignal | null | undefined> = []
      const fn = vi.fn((_url: string, init?: RequestInit) => {
        attempt += 1
        signals.push(init?.signal)
        const custom = onAttempt?.(attempt, init?.signal)
        if (custom) return custom
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"))
          })
        })
      })
      return { fn, signals }
    }

    // 1. Safe community GET retries once on timeout and succeeds on attempt 2.
    const safeRetry = hangingFetch((n) => (
      n === 2 ? Promise.resolve(Response.json({ recovered: true }, { headers: okHeaders })) : null
    ))
    const safeTransport = createAlookTransport({ fetch: safeRetry.fn as unknown as typeof fetch })
    const safePromise = safeTransport.get<{ recovered: boolean }>("/api/community/bots")
    await vi.advanceTimersByTimeAsync(15_000)
    expect(safeRetry.signals[0]?.aborted).toBe(true)
    expect(safeRetry.signals[0]?.reason).toMatchObject({ name: "TimeoutError" })
    await vi.advanceTimersByTimeAsync(250)
    await expect(safePromise).resolves.toEqual({ recovered: true })
    expect(safeRetry.fn).toHaveBeenCalledTimes(2)

    // 2. Safe community GET fails with AlookApiError (status 0, NOT AbortError) after exhausting its 1 retry.
    const alwaysStall = hangingFetch()
    const stallErr = createAlookTransport({ fetch: alwaysStall.fn as unknown as typeof fetch })
      .get("/api/community/bots")
      .catch((e) => e)
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.advanceTimersByTimeAsync(250)
    await vi.advanceTimersByTimeAsync(15_000)
    const resolvedStallErr = await stallErr
    expect(resolvedStallErr).toBeInstanceOf(AlookApiError)
    expect(resolvedStallErr).toMatchObject({ status: 0, isNetworkError: true })
    expect((resolvedStallErr as Error).name).not.toBe("AbortError")
    expect(alwaysStall.fn).toHaveBeenCalledTimes(2)

    // 3. POST mutation times out once and NEVER retries.
    const postStall = hangingFetch()
    const postErr = createAlookTransport({ fetch: postStall.fn as unknown as typeof fetch })
      .post("/api/community/channels/c1/messages", { content: "hi" })
      .catch((e) => e)
    await vi.advanceTimersByTimeAsync(35_000)
    const resolvedPostErr = await postErr
    expect(resolvedPostErr).toBeInstanceOf(AlookApiError)
    expect(resolvedPostErr).toMatchObject({ status: 0, isNetworkError: true })
    expect(postStall.fn).toHaveBeenCalledTimes(1)

    // 4. Mid-body res.text() hang after headers arrive is aborted by the same per-attempt timeout.
    const bodyStallFetch = vi.fn(async (_url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      headers: new Headers({ ...okHeaders, "Content-Type": "application/json" }),
      body: null,
      text: () => new Promise<string>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"))
        })
      }),
    }) as unknown as Response)
    const bodyStallErr = createAlookTransport({ fetch: bodyStallFetch as unknown as typeof fetch })
      .post("/api/community/channels/c1/messages", { content: "hi" })
      .catch((e) => e)
    await vi.advanceTimersByTimeAsync(15_000)
    const resolvedBodyErr = await bodyStallErr
    expect(resolvedBodyErr).toBeInstanceOf(AlookApiError)
    expect(resolvedBodyErr).toMatchObject({ status: 0, isNetworkError: true })
    expect(bodyStallFetch).toHaveBeenCalledTimes(1)

    // 5. Caller signal abort still surfaces as AbortError (never AlookApiError) and does not retry.
    const callerAbort = hangingFetch()
    const callerAc = new AbortController()
    const callerErr = createAlookTransport({ fetch: callerAbort.fn as unknown as typeof fetch })
      .get("/api/community/bots", { signal: callerAc.signal })
      .catch((e) => e)
    await vi.advanceTimersByTimeAsync(1_000)
    callerAc.abort()
    await expect(callerErr).resolves.toMatchObject({ name: "AbortError" })
    expect(callerAbort.fn).toHaveBeenCalledTimes(1)

    // 6. Non-JSON uploads and explicit timeoutMs: null / 0 bypass the 15s default timeout.
    let resolveUpload!: (res: Response) => void
    let resolveNoTimeout!: (res: Response) => void
    const exemptFetch = vi.fn((url: string) => new Promise<Response>((resolve) => {
      if (url.includes("/upload")) resolveUpload = resolve
      else resolveNoTimeout = resolve
    }))
    const exemptTransport = createAlookTransport({ fetch: exemptFetch as unknown as typeof fetch })
    const fd = new FormData()
    fd.append("file", new Blob(["data"]), "a.bin")
    const uploadReq = exemptTransport.post("/api/community/upload", fd)
    const explicitNullReq = exemptTransport.get("/api/community/slow", { timeoutMs: null })
    await vi.advanceTimersByTimeAsync(45_000)
    resolveUpload(Response.json({ uploaded: true }, { headers: okHeaders }))
    resolveNoTimeout(Response.json({ slow: true }, { headers: okHeaders }))
    await expect(uploadReq).resolves.toEqual({ uploaded: true })
    await expect(explicitNullReq).resolves.toEqual({ slow: true })

    // 7. Custom timeoutMs overrides default cleanly.
    const customStall = hangingFetch()
    const customErr = createAlookTransport({ fetch: customStall.fn as unknown as typeof fetch })
      .post("/api/other", { a: 1 }, { timeoutMs: 2_000 })
      .catch((e) => e)
    await vi.advanceTimersByTimeAsync(2_000)
    await expect(customErr).resolves.toBeInstanceOf(AlookApiError)

    // 8. 200 OK body-stream TypeError propagates as TypeError (not wrapped into AlookApiError).
    const bodyTypeErrFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ ...okHeaders, "Content-Type": "application/json" }),
      body: null,
      text: async () => { throw new TypeError("HTTP body transport disconnected") },
    }) as unknown as Response)
    await expect(createAlookTransport({ fetch: bodyTypeErrFetch as unknown as typeof fetch })
      .get("/api/community/bots")).rejects.toBeInstanceOf(TypeError)

    // 9. 401 whose hooks.onUnauthorized retires assertActive still throws AlookUnauthorizedError (not AbortError).
    let active = true
    const retiringUnauth = createAlookTransport({
      fetch: vi.fn(async () => new Response(null, { status: 401 })) as unknown as typeof fetch,
      hooks: {
        onUnauthorized: () => { active = false },
      },
    })
    await expect(retiringUnauth.get("/api/test", {
      assertActive: () => { if (!active) throw new DOMException("Retired owner", "AbortError") },
    })).rejects.toBeInstanceOf(AlookUnauthorizedError)
  })

  it("extracts domainCode and bounded params from both community-wrapped and flat JSON error responses", async () => {
    const wrappedFetch = vi.fn(async () =>
      Response.json(
        {
          contractVersion: V,
          error: {
            code: "idempotency_conflict",
            message: "Limit reached",
            retryable: false,
            domainCode: "machine_limit_reached",
            params: { max: 5 },
          },
        },
        {
          status: 409,
          headers: { [HDR]: String(V) },
        },
      ),
    )
    const wrappedErr: unknown = await createAlookTransport({
      fetch: wrappedFetch as unknown as typeof fetch,
    })
      .post("/api/community/machines/pair", {})
      .catch((e: unknown) => e)
    expect(wrappedErr).toBeInstanceOf(AlookApiError)
    if (wrappedErr instanceof AlookApiError) {
      expect(wrappedErr.domainCode).toBe("machine_limit_reached")
      expect(wrappedErr.serverCode).toBe("machine_limit_reached")
      expect(wrappedErr.params).toEqual({ max: 5 })
    }

    const flatFetch = vi.fn(async () =>
      Response.json(
        {
          error: "Too many bots",
          code: "bot_active_limit_reached",
          params: { max: 10 },
        },
        { status: 409 },
      ),
    )
    const flatErr: unknown = await createAlookTransport({
      fetch: flatFetch as unknown as typeof fetch,
    })
      .post("/api/other/bots", {})
      .catch((e: unknown) => e)
    expect(flatErr).toBeInstanceOf(AlookApiError)
    if (flatErr instanceof AlookApiError) {
      expect(flatErr.domainCode).toBe("bot_active_limit_reached")
      expect(flatErr.params).toEqual({ max: 10 })
    }
  })

  it("retries nonce-bearing messages.send once across timeout and TypeError under one shared budget", async () => {
    vi.useFakeTimers()
    const jsonHeaders = { [HDR]: String(V), "Content-Type": "application/json" }

    // 1. TypeError (iOS Load failed) -> retries once with same beforeRequest-signed body, 0 onRequestError on recovery.
    const onRequestError = vi.fn()
    const beforeRequest = vi.fn(({ options }: { options: { body?: BodyInit | null } }) => ({
      ...options,
      body: JSON.stringify({ ...JSON.parse(String(options.body)), signedOnce: true }),
    }))
    const replayBody = { message: { id: "m1", seq: 1, clientNonce: "n_1" }, deduped: true }
    const typeErrFetch = vi.fn()
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValueOnce(Response.json(replayBody, { status: 200, headers: jsonHeaders }))
    const t1 = createAlookTransport({
      fetch: typeErrFetch as unknown as typeof fetch,
      hooks: {
        beforeRequest,
        onRequestError,
        getCommunityReadDecoder: () => (_p, _m, _r, value) => value,
      },
    })
    const m1 = createMessagesDomain(t1)
    const recovered = m1.send("ch_1", { content: "hello", nonce: "n_1" })
    await vi.advanceTimersByTimeAsync(250)
    await expect(recovered).resolves.toEqual(replayBody)
    expect(typeErrFetch).toHaveBeenCalledTimes(2)
    expect(beforeRequest).toHaveBeenCalledTimes(1)
    expect(typeErrFetch.mock.calls[0]?.[1]?.body).toBe(typeErrFetch.mock.calls[1]?.[1]?.body)
    expect(JSON.parse(String(typeErrFetch.mock.calls[1]?.[1]?.body))).toMatchObject({
      nonce: "n_1",
      signedOnce: true,
    })
    expect(onRequestError).not.toHaveBeenCalled()

    // 2. Shared retry budget: attempt 1 TypeError + attempt 2 timeout -> fails after 2 attempts total (never 3).
    const onSharedErr = vi.fn()
    const sharedFetch = vi.fn((_url: string, init?: RequestInit) => {
      if (sharedFetch.mock.calls.length === 1) return Promise.reject(new TypeError("Load failed"))
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
      })
    })
    const m2 = createMessagesDomain(createAlookTransport({
      fetch: sharedFetch as unknown as typeof fetch,
      hooks: { onRequestError: onSharedErr },
    }))
    const failed = m2.send("ch_1", { content: "hello", nonce: "n_shared" }).catch((e) => e)
    await vi.advanceTimersByTimeAsync(16_000)
    const resolvedErr = await failed
    expect(resolvedErr).toBeInstanceOf(AlookApiError)
    expect(resolvedErr).toMatchObject({ status: 0, kind: "timeout" })
    expect(sharedFetch).toHaveBeenCalledTimes(2)
    expect(onSharedErr).toHaveBeenCalledTimes(1)

    // 3. Missing nonce, srv: nonce, HTTP 4xx/5xx, and caller AbortError NEVER retry.
    for (const nonce of [undefined, "   ", "srv:123"]) {
      const f = vi.fn().mockRejectedValue(new TypeError("Load failed"))
      const m = createMessagesDomain(createAlookTransport({ fetch: f as unknown as typeof fetch }))
      await expect(m.send("ch_1", { content: "hi", ...(nonce !== undefined ? { nonce } : {}) }))
        .rejects.toBeInstanceOf(AlookApiError)
      expect(f).toHaveBeenCalledTimes(1)
    }

    for (const status of [400, 409, 500, 503]) {
      const f = vi.fn().mockResolvedValue(Response.json({ error: "fail" }, { status, headers: jsonHeaders }))
      const m = createMessagesDomain(createAlookTransport({ fetch: f as unknown as typeof fetch }))
      await expect(m.send("ch_1", { content: "hi", nonce: "n_http" })).rejects.toMatchObject({ status })
      expect(f).toHaveBeenCalledTimes(1)
    }

    const abortFetch = vi.fn().mockRejectedValue(new DOMException("Cancelled", "AbortError"))
    const mAbort = createMessagesDomain(createAlookTransport({ fetch: abortFetch as unknown as typeof fetch }))
    await expect(mAbort.send("ch_1", { content: "hi", nonce: "n_abort" }))
      .rejects.toMatchObject({ name: "AbortError" })
    expect(abortFetch).toHaveBeenCalledTimes(1)
  })

  it(
    "uses opt-in XHR FormData adapter for uploadProgress with auth, headers, 409, abort, and fetch fallback",
    async () => {
    const instances: FakeXhr[] = []
    class FakeXhr {
      method = ""
      url = ""
      withCredentials = false
      headers = new Map<string, string>()
      status = 200
      statusText = "OK"
      responseText = ""
      rawResponseHeaders = ""
      aborted = false
      sentBody: unknown = null
      upload: {
        onprogress: ((ev: { loaded: number; total: number; lengthComputable: boolean }) => void) | null
        onload: (() => void) | null
      } = { onprogress: null, onload: null }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      constructor() {
        instances.push(this)
      }
      open(method: string, url: string) {
        this.method = method
        this.url = url
      }
      setRequestHeader(name: string, value: string) {
        this.headers.set(name, value)
      }
      getAllResponseHeaders() {
        return this.rawResponseHeaders
      }
      send(body: unknown) {
        this.sentBody = body
      }
      abort() {
        this.aborted = true
        this.onabort?.()
      }
    }

    const prevXhr = globalThis.XMLHttpRequest
    vi.stubGlobal("XMLHttpRequest", FakeXhr as unknown as typeof XMLHttpRequest)
    try {
      const transport = createAlookTransport({ auth: cookieAuth({ accountId: "acc_1" }) })
      const fd = new FormData()
      fd.append("file", new Blob(["abc"]), "pic.png")
      const progressEvents: Array<[number, number | undefined]> = []
      const onUploadComplete = vi.fn()

      // 1. Happy path: headers, credentials, progress, upload complete, JSON decode.
      const uploadReq = transport.post<{ id: string }>("/api/community/channels/c1/attachments", fd, {
        uploadProgress: {
          onProgress: (loaded, total) => progressEvents.push([loaded, total]),
          onUploadComplete,
        },
      })
      expect(instances).toHaveLength(1)
      const xhr1 = instances[0]!
      expect(xhr1.method).toBe("POST")
      expect(xhr1.url).toBe("/api/community/channels/c1/attachments")
      expect(xhr1.withCredentials).toBe(true)
      expect(xhr1.headers.get(HDR.toLowerCase()) ?? xhr1.headers.get(HDR)).toBe(String(V))
      expect(xhr1.headers.get("x-alook-account-id") ?? xhr1.headers.get("X-Alook-Account-Id")).toBe("acc_1")
      expect(xhr1.headers.has("content-type")).toBe(false)
      xhr1.upload.onprogress?.({ loaded: 512, total: 1024, lengthComputable: true })
      xhr1.upload.onload?.()
      xhr1.status = 201
      xhr1.rawResponseHeaders = `Content-Type: application/json\r\n${HDR}: ${V}\r\n`
      xhr1.responseText = JSON.stringify({ id: "att_xhr" })
      xhr1.onload?.()
      await expect(uploadReq).resolves.toEqual({ id: "att_xhr" })
      expect(progressEvents).toEqual([[512, 1024]])
      expect(onUploadComplete).toHaveBeenCalledTimes(1)

      // 2. 409 account mismatch surfaces as AbortError through shared SSOT pipeline.
      const mismatchReq = transport.post("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })
      const xhr2 = instances[1]!
      xhr2.status = 409
      xhr2.rawResponseHeaders = "X-Alook-Account-Mismatch: 1\r\n"
      xhr2.onload?.()
      await expect(mismatchReq).rejects.toMatchObject({ name: "AbortError" })

      // 3. Network error, status 0 / out-of-range onload, and Response construction errors
      // reject cleanly as AlookApiError(0) instead of hanging; caller abort cancels XHR cleanly.
      const errReq = transport.post("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })
      instances[2]!.onerror?.()
      await expect(errReq).rejects.toMatchObject({ status: 0, kind: "network", isNetworkError: true })

      const zeroStatusReq = transport.post("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })
      instances[3]!.status = 0
      instances[3]!.onload?.()
      await expect(zeroStatusReq).rejects.toMatchObject({ status: 0, kind: "network", isNetworkError: true })

      const badStatusTextReq = transport.post("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })
      instances[4]!.status = 200
      instances[4]!.statusText = "\u2603"
      instances[4]!.onload?.()
      await expect(badStatusTextReq).rejects.toMatchObject({ status: 0, kind: "network", isNetworkError: true })

      const ac = new AbortController()
      const abortReq = transport.post("/api/community/channels/c1/attachments", fd, {
        signal: ac.signal,
        uploadProgress: { onProgress: () => {} },
      })
      ac.abort(new DOMException("Stalled", "TimeoutError"))
      await expect(abortReq).rejects.toMatchObject({ name: "AbortError" })
      expect(instances[5]!.aborted).toBe(true)

      // 4. Custom fetch override bypasses XHR cleanly.
      const customFetch = vi.fn().mockResolvedValue(
        Response.json({ id: "att_fetch" }, { status: 201, headers: { [HDR]: String(V) } }),
      )
      const fetchTransport = createAlookTransport({ fetch: customFetch as unknown as typeof fetch })
      await expect(fetchTransport.post("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })).resolves.toEqual({ id: "att_fetch" })
      expect(customFetch).toHaveBeenCalledTimes(1)
      expect(instances).toHaveLength(6)
    } finally {
      if (prevXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
      } else {
        vi.stubGlobal("XMLHttpRequest", prevXhr)
      }
    }
  })

  it("still routes FormData uploadProgress through XHR when globalThis.fetch is a plain wrapper", async () => {
    const prevXhr = globalThis.XMLHttpRequest
    const prevFetch = globalThis.fetch
    let xhrCount = 0
    let wrapperCalls = 0
    class MinimalXhr {
      status = 201
      statusText = "Created"
      responseText = JSON.stringify({ id: "att_wrapped_xhr" })
      withCredentials = false
      upload: { onprogress: (() => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null }
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return `Content-Type: application/json\r\n${HDR}: ${V}\r\n`
      }
      send() {
        xhrCount += 1
        queueMicrotask(() => this.onload?.())
      }
      abort() {}
    }
    const plainWrapper: typeof fetch = (input, init) => {
      wrapperCalls += 1
      return prevFetch(input, init)
    }
    vi.stubGlobal("XMLHttpRequest", MinimalXhr as unknown as typeof XMLHttpRequest)
    vi.stubGlobal("fetch", plainWrapper)
    try {
      const fd = new FormData()
      fd.append("file", new Blob(["abc"]), "pic.png")
      const transport = createAlookTransport({ auth: cookieAuth() })
      await expect(transport.post<{ id: string }>("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })).resolves.toEqual({ id: "att_wrapped_xhr" })
      expect(xhrCount).toBe(1)
      expect(wrapperCalls).toBe(0)
    } finally {
      vi.stubGlobal("fetch", prevFetch)
      if (prevXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
      } else {
        vi.stubGlobal("XMLHttpRequest", prevXhr)
      }
    }
  })

  it("routes FormData uploadProgress through stubbed vi.fn globalThis.fetch instead of XHR", async () => {
    const prevXhr = globalThis.XMLHttpRequest
    const prevFetch = globalThis.fetch
    let xhrCount = 0
    class UnusedXhr {
      upload = { onprogress: null, onload: null }
      open() {
        xhrCount += 1
      }
      setRequestHeader() {}
      send() {}
      abort() {}
    }
    const stubbedFetch = vi.fn().mockResolvedValue(
      Response.json({ id: "att_stub_fetch" }, { status: 201, headers: { [HDR]: String(V) } }),
    )
    vi.stubGlobal("XMLHttpRequest", UnusedXhr as unknown as typeof XMLHttpRequest)
    vi.stubGlobal("fetch", stubbedFetch)
    try {
      const fd = new FormData()
      fd.append("file", new Blob(["abc"]), "pic.png")
      const transport = createAlookTransport({ auth: cookieAuth() })
      await expect(transport.post<{ id: string }>("/api/community/channels/c1/attachments", fd, {
        uploadProgress: { onProgress: () => {} },
      })).resolves.toEqual({ id: "att_stub_fetch" })
      expect(stubbedFetch).toHaveBeenCalledTimes(1)
      expect(xhrCount).toBe(0)
    } finally {
      vi.stubGlobal("fetch", prevFetch)
      if (prevXhr === undefined) {
        delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest
      } else {
        vi.stubGlobal("XMLHttpRequest", prevXhr)
      }
    }
  })
})
