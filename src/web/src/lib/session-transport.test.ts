import { afterEach, describe, expect, it, vi } from "vitest"
import { createSessionTransport, GET_SESSION_TIMEOUT_MS } from "./session-transport"

afterEach(() => vi.useRealTimers())
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
const origin = "https://alook.test"
describe("session transport sign-out ordering", () => {
  it("drains actual headers even when a query consumer has already cancelled", async () => {
    const response = deferred<Response>()
    const native = vi.fn<typeof fetch>().mockReturnValue(response.promise)
    const transport = createSessionTransport(native, origin)
    const controller = new AbortController()
    const consumer = transport.fetch("/api/community/friends/pending", { signal: controller.signal })
    controller.abort()
    await expect(consumer).rejects.toMatchObject({ name: "AbortError" })
    expect(native.mock.calls[0][1]?.signal?.aborted).toBe(false)
    const lease = transport.beginSignOut(() => {})
    let drained = false
    const drain = lease.drain().then(() => { drained = true })
    await Promise.resolve()
    expect(drained).toBe(false)
    response.resolve(new Response("{}"))
    await drain
    expect(drained).toBe(true)
    lease.release()
  })
  it("blocks business, SDK, WS and raw requests but admits only the owner's cleanup", async () => {
    const native = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"))
    const transport = createSessionTransport(native, origin)
    const lease = transport.beginSignOut(() => {})
    for (const path of ["/api/community/friends/pending", "/api/auth/get-session", "/api/ws/token", "/api/community/notifications/devices"]) {
      await expect(transport.fetch(path)).rejects.toMatchObject({ name: "AbortError" })
    }
    expect(native).not.toHaveBeenCalled()
    await lease.drain()
    await lease.fetch("/api/auth/sign-out", { method: "POST" })
    expect(native).toHaveBeenCalledTimes(1)
    lease.release()
    await transport.fetch("/api/auth/get-session")
    expect(native).toHaveBeenCalledTimes(2)
  })
  it("does not cancel accepted mutations when sign-out begins", async () => {
    const response = deferred<Response>()
    const transport = createSessionTransport(() => response.promise, origin)
    const mutation = transport.fetch("/api/community/messages", { method: "POST", body: "accepted" })
    const lease = transport.beginSignOut(() => {})
    const drain = lease.drain()
    response.resolve(new Response("accepted"))
    expect(await (await mutation).text()).toBe("accepted")
    await drain
    lease.release()
  })
  it("keeps cancellation after headers connected to the response body", async () => {
    const native = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"))
    const transport = createSessionTransport(native, origin)
    const controller = new AbortController()
    await transport.fetch("/api/auth/get-session", { signal: controller.signal })
    controller.abort()
    expect(native.mock.calls[0][1]?.signal?.aborted).toBe(true)
  })
  it("does not admit stale cleanup or let an old release unlock another logout", async () => {
    let current = true
    const native = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"))
    const transport = createSessionTransport(native, origin)
    const lease = transport.beginSignOut(() => { if (!current) throw new DOMException("Old account", "AbortError") })
    expect(() => transport.beginSignOut(() => {})).toThrow()
    current = false
    await expect(lease.drain()).rejects.toMatchObject({ name: "AbortError" })
    expect(() => lease.fetch("/api/auth/sign-out")).toThrow()
    lease.release()
    const replacement = transport.beginSignOut(() => {})
    lease.release()
    await expect(transport.fetch("/api/auth/get-session")).rejects.toMatchObject({ name: "AbortError" })
    replacement.release()
  })
  it("leaves external and credential-omitting requests alone", async () => {
    const native = vi.fn<typeof fetch>().mockResolvedValue(new Response("{}"))
    const transport = createSessionTransport(native, origin)
    const lease = transport.beginSignOut(() => {})
    const controller = new AbortController()
    await transport.fetch("https://other.test/image", { signal: controller.signal })
    await transport.fetch("/public", { credentials: "omit", signal: controller.signal })
    expect(native.mock.calls.map(call => call[1]?.signal)).toEqual([controller.signal, controller.signal])
    lease.release()
  })
  it("a failed drain does not pretend that the pending transport finished", async () => {
    const response = deferred<Response>()
    const transport = createSessionTransport(() => response.promise, origin)
    const consumer = transport.fetch("/api/auth/get-session")
    const lease = transport.beginSignOut(() => {})
    const controller = new AbortController()
    const drain = lease.drain(controller.signal)
    const rejection = expect(drain).rejects.toMatchObject({ name: "AbortError" })
    controller.abort()
    await rejection
    lease.release()
    const retry = transport.beginSignOut(() => {})
    let drained = false
    const retryDrain = retry.drain().then(() => { drained = true })
    await Promise.resolve()
    expect(drained).toBe(false)
    response.resolve(new Response("{}"))
    await Promise.all([consumer, retryDrain])
    retry.release()
  })
  it("preserves a login intent until logout headers have settled", async () => {
    const logout = deferred<Response>()
    const native = vi.fn<typeof fetch>().mockImplementation(input =>
      String(input).endsWith("sign-out") ? logout.promise : Promise.resolve(Response.json({ user: "B" })))
    const transport = createSessionTransport(native, origin)
    const lease = transport.beginSignOut(() => {})
    const exiting = lease.fetch("/api/auth/sign-out", { method: "POST" })
    const login = transport.fetch("/api/auth/sign-in/email", { method: "POST", body: "B intent" })
    expect(transport.identityGeneration()).toBe(1)
    expect(native).toHaveBeenCalledTimes(1)
    lease.release()
    await Promise.resolve()
    expect(native).toHaveBeenCalledTimes(1)
    logout.resolve(Response.json({ success: true }))
    await exiting
    expect(await (await login).json()).toEqual({ user: "B" })
    expect(native.mock.calls[1][1]?.body).toBe("B intent")
  })

  it("honors cancellation of a queued login without sending it later", async () => {
    const native = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}))
    const transport = createSessionTransport(native, origin)
    const lease = transport.beginSignOut(() => {})
    const controller = new AbortController()
    const login = transport.fetch("/api/auth/sign-in/email-otp", { method: "POST", signal: controller.signal })
    controller.abort()
    await expect(login).rejects.toMatchObject({ name: "AbortError" })
    lease.release()
    await Promise.resolve()
    expect(native).not.toHaveBeenCalled()
  })

  it("does not pause public same-origin resources", async () => {
    const native = vi.fn<typeof fetch>().mockResolvedValue(new Response("public"))
    const transport = createSessionTransport(native, origin)
    const lease = transport.beginSignOut(() => {})
    const controller = new AbortController()
    await transport.fetch("/images/logo.svg", { signal: controller.signal })
    expect(native.mock.calls[0][1]?.signal).toBe(controller.signal)
    lease.release()
  })

  it("a cancelled login still fences session checks until its real cookie response arrives", async () => {
    const response = deferred<Response>()
    const native = vi.fn<typeof fetch>().mockImplementation(input =>
      String(input).endsWith("sign-in/email") ? response.promise : Promise.resolve(Response.json({ user: "B" })))
    const transport = createSessionTransport(native, origin)
    const controller = new AbortController()
    const login = transport.fetch("/api/auth/sign-in/email", { method: "POST", signal: controller.signal })
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(1))
    controller.abort()
    await expect(login).rejects.toMatchObject({ name: "AbortError" })
    const session = transport.fetch("/api/auth/get-session")
    await Promise.resolve()
    expect(native).toHaveBeenCalledTimes(1)
    response.resolve(Response.json({ success: true }))
    expect(await (await session).json()).toEqual({ user: "B" })
    expect(native).toHaveBeenCalledTimes(2)
  })

  it("does not start an old-account logout over an already accepted identity request", async () => {
    const response = deferred<Response>()
    const transport = createSessionTransport(() => response.promise, origin)
    const login = transport.fetch("/api/auth/sign-in/email", { method: "POST" })
    expect(() => transport.beginSignOut(() => {})).toThrow()
    response.resolve(Response.json({ user: "B" }))
    await login
    transport.beginSignOut(() => {}).release()
  })

  it("drains a recovery response before a later login and fences new reads and writes", async () => {
    const old = deferred<Response>(), loginResponse = deferred<Response>()
    const native = vi.fn<typeof fetch>().mockImplementation(input => String(input).includes("get-session") ? old.promise : String(input).includes("sign-in") ? loginResponse.promise : Promise.resolve(Response.json({ fresh: true })))
    const transport = createSessionTransport(native, origin)
    const recovery = transport.fetch("/api/auth/get-session")
    const login = transport.fetch("/api/auth/sign-in/email", { method: "POST" })
    const pageRead = transport.fetch("/api/community/users/me/read-state")
    await expect(transport.fetch("/api/community/messages", { method: "POST", body: "A intent" })).rejects.toMatchObject({ name: "AbortError" })
    expect(native).toHaveBeenCalledTimes(1)
    old.resolve(Response.json({ user: "A" }))
    await recovery
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(2))
    expect(native.mock.calls[1][0]).toBe("/api/auth/sign-in/email")
    loginResponse.resolve(Response.json({ user: "B" }))
    await login
    expect(await (await pageRead).json()).toEqual({ fresh: true })
    expect(native.mock.calls[2][0]).toBe("/api/community/users/me/read-state")
  })

  it("resumes waiting reads after a failed identity and cancels a waiting read promptly", async () => {
    const response = deferred<Response>()
    const native = vi.fn<typeof fetch>().mockImplementation(input => String(input).includes("sign-in") ? response.promise : Promise.resolve(Response.json({ user: "A" })))
    const transport = createSessionTransport(native, origin), controller = new AbortController()
    const login = transport.fetch("/api/auth/sign-in/email", { method: "POST" })
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(1))
    const canceled = transport.fetch("/api/community/servers", { signal: controller.signal })
    controller.abort()
    await expect(canceled).rejects.toMatchObject({ name: "AbortError" })
    const reader = transport.fetch("/api/community/users/me/attention")
    response.resolve(Response.json({ error: "bad credentials" }, { status: 401 }))
    await login
    expect(await (await reader).json()).toEqual({ user: "A" })
    expect(native).toHaveBeenCalledTimes(2)
  })

  it("aborts a stalled GET /api/auth/get-session after the bounded timeout and clears timers on fast responses", async () => {
    vi.useFakeTimers()
    const native = vi.fn<typeof fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    }))
    const transport = createSessionTransport(native, origin)
    const stalled = transport.fetch("/api/auth/get-session")
    const assertion = expect(stalled).rejects.toMatchObject({ name: "TimeoutError" })
    await vi.advanceTimersByTimeAsync(GET_SESSION_TIMEOUT_MS)
    await assertion
    expect(native.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    const fastNative = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ user: "A" }))
    const fastTransport = createSessionTransport(fastNative, origin)
    expect(await (await fastTransport.fetch("/api/auth/get-session")).json()).toEqual({ user: "A" })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("removes abort listeners once response bodies settle or cancel across 50 sequential fetches", async () => {
    const native = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith("/empty")) return new Response(null, { status: 204 })
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      })
    })
    const transport = createSessionTransport(native, origin)
    const controller = new AbortController()
    const addSpy = vi.spyOn(controller.signal, "addEventListener")
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")

    for (let i = 0; i < 50; i += 1) {
      if (i % 5 === 0) {
        const res = await transport.fetch("/api/community/empty", { signal: controller.signal })
        expect(res.status).toBe(204)
      } else if (i % 5 === 1) {
        const res = await transport.fetch("/api/community/json", { signal: controller.signal })
        expect(await res.json()).toEqual({ ok: true })
      } else if (i % 5 === 2) {
        const res = await transport.fetch("/api/community/cancel", { signal: controller.signal })
        await res.body?.cancel()
      } else {
        const res = await transport.fetch("/api/community/text", { signal: controller.signal })
        expect(await res.text()).toBe('{"ok":true}')
      }
    }

    expect(addSpy).toHaveBeenCalledTimes(50)
    expect(removeSpy).toHaveBeenCalledTimes(50)
  })

  it(
    "aborts wire signal before headers for FormData uploads and non-auth TimeoutError without relaxing auth drains",
    async () => {
    const abortable = () => (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
      })
    const authDeferred = deferred<Response>()
    const native = vi.fn<typeof fetch>()
      .mockImplementationOnce(abortable())
      .mockImplementationOnce(abortable())
      .mockImplementationOnce(abortable())
      .mockReturnValueOnce(authDeferred.promise)
    const transport = createSessionTransport(native, origin)

    // Multipart FormData upload abort tears down underlying fetch before headers
    const uploadCtrl = new AbortController()
    const body = new FormData()
    body.append("file", new Blob(["img"]), "photo.png")
    const uploadReq = transport.fetch("/api/community/channels/ch_1/attachments", {
      method: "POST",
      body,
      signal: uploadCtrl.signal,
    })
    uploadCtrl.abort(new DOMException("Attachment upload timed out", "TimeoutError"))
    await expect(uploadReq).rejects.toMatchObject({ name: "TimeoutError" })
    expect(native.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)

    // Binary Uint8Array upload body abort also tears down wire before headers
    const binCtrl = new AbortController()
    const binReq = transport.fetch("/api/community/channels/ch_1/attachments", {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
      signal: binCtrl.signal,
    })
    binCtrl.abort(new DOMException("Cancelled", "AbortError"))
    await expect(binReq).rejects.toMatchObject({ name: "AbortError" })
    expect(native.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)

    // Non-auth TimeoutError aborts wire before headers
    const timeoutCtrl = new AbortController()
    const msgReq = transport.fetch("/api/community/channels/ch_1/messages", {
      method: "POST",
      body: JSON.stringify({ content: "hi" }),
      signal: timeoutCtrl.signal,
    })
    timeoutCtrl.abort(new DOMException("Timed out", "TimeoutError"))
    await expect(msgReq).rejects.toMatchObject({ name: "TimeoutError" })
    expect(native.mock.calls[2]?.[1]?.signal?.aborted).toBe(true)

    // Auth route with TimeoutError still drains headers to preserve cookie fence
    const authCtrl = new AbortController()
    const authReq = transport.fetch("/api/auth/sign-in/email", {
      method: "POST",
      body: "{}",
      signal: authCtrl.signal,
    })
    await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(4))
    authCtrl.abort(new DOMException("Timed out", "TimeoutError"))
    await expect(authReq).rejects.toMatchObject({ name: "TimeoutError" })
    expect(native.mock.calls[3]?.[1]?.signal?.aborted).toBe(false)
    authDeferred.resolve(new Response("{}"))
  })

})

async function openBody(rejectFormImmediately = false) {
  const caller = new AbortController()
  const removed = vi.spyOn(caller.signal, "removeEventListener")
  let source!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller } })
  const original = new Response(body, { status: 202, statusText: "Accepted", headers: { "content-type": "text/plain" } })
  if (rejectFormImmediately) original.formData = () => Promise.reject(new TypeError("Invalid MIME type"))
  const native = vi.fn<typeof fetch>().mockImplementation(async (_, init) => {
    const signal = init!.signal!
    signal.addEventListener("abort", () => source.error(signal.reason), { once: true })
    return original
  })
  const response = await createSessionTransport(native, origin).fetch("/api/community/messages", { signal: caller.signal })
  expect(response).toBe(original)
  expect(response.body).toBe(body)
  expect(response.status).toBe(202)
  expect(response.statusText).toBe("Accepted")
  expect(response.headers.get("content-type")).toBe("text/plain")
  return { caller, response, source, body, removed }
}

describe("session body lifetime", () => {
  it.each(["release", "immediate reacquire", "locked cancel", "locked text", "locked pipe", "invalid form", "prevent cancel", "second consumer"])(
    "forwards a late abort after %s", async scenario => {
      const { caller, body, source, response, removed } = await openBody(scenario === "invalid form")
      let pending: Promise<unknown>
      if (scenario === "second consumer") {
        pending = response.text()
        await expect(response.json()).rejects.toThrow()
      } else {
        if (scenario === "invalid form") {
          await expect(response.formData()).rejects.toThrow()
          expect(response.bodyUsed).toBe(false)
        }
        if (scenario === "prevent cancel") {
          const stopped = AbortSignal.abort()
          await expect(body.pipeTo(new WritableStream(), { signal: stopped, preventCancel: true })).rejects.toThrow()
        }
        let reader = body.getReader()
        if (scenario === "release" || scenario === "immediate reacquire") {
          reader.releaseLock()
          if (scenario === "release") await Promise.resolve()
          reader = body.getReader()
        }
        if (scenario === "locked cancel") await expect(body.cancel()).rejects.toThrow()
        if (scenario === "locked text") await expect(response.text()).rejects.toThrow()
        if (scenario === "locked pipe") await expect(body.pipeTo(new WritableStream())).rejects.toThrow()
        pending = reader.read()
      }
      await Promise.resolve()
      expect(removed).not.toHaveBeenCalled()
      const reason = new DOMException("caller stopped", "AbortError")
      caller.abort(reason)
      if (source.desiredSize !== null) {
        source.enqueue(new Uint8Array([42]))
        source.close()
      }
      await expect(pending).rejects.toBe(reason)
    },
  )

  it.each(["close", "error", "reader cancel", "pipe", "pipe abort", "invalid json", "invalid MIME"])("detaches at real completion via %s", async scenario => {
    const { response, body, source, removed } = await openBody()
    if (scenario === "pipe") {
      const done = body.pipeTo(new WritableStream())
      source.close()
      await done
    } else if (scenario === "pipe abort") {
      await expect(body.pipeTo(new WritableStream(), { signal: AbortSignal.abort() })).rejects.toThrow()
    } else if (scenario === "invalid json" || scenario === "invalid MIME") {
      const parsing = scenario === "invalid json" ? response.json() : response.formData()
      source.close()
      await expect(parsing).rejects.toThrow()
      expect(response.bodyUsed).toBe(true)
    } else {
      const reader = body.getReader()
      if (scenario === "reader cancel") await reader.cancel()
      if (scenario === "close") source.close()
      if (scenario === "error") source.error(new Error("connection dropped"))
      if (scenario === "error") await expect(reader.closed).rejects.toThrow("connection dropped")
      else await reader.closed
    }
    expect(removed).toHaveBeenCalledTimes(1)
  })

  it("keeps a live clone cancellable after the original branch is cancelled", async () => {
    const { response, caller, removed } = await openBody()
    const clone = response.clone()
    const cancelled = response.body!.cancel()
    const reading = clone.text()
    await Promise.resolve()
    expect(removed).not.toHaveBeenCalled()
    caller.abort()
    await expect(reading).rejects.toMatchObject({ name: "AbortError" })
    await cancelled
    expect(removed).toHaveBeenCalledTimes(1)
  })

  it("keeps native receiver checks, body state and independent consumption", async () => {
    const { response, source, removed } = await openBody()
    expect(response.bodyUsed).toBe(false)
    expect(await response.text.call(new Response("other"))).toBe("other")
    expect(removed).not.toHaveBeenCalled()
    const reading = response.text()
    expect(response.bodyUsed).toBe(true)
    expect(() => response.clone()).toThrow()
    source.enqueue(new TextEncoder().encode("original"))
    source.close()
    expect(await reading).toBe("original")
    expect(removed).toHaveBeenCalledTimes(1)
  })

  it("tracks both replacement streams after cloning and detaches once", async () => {
    const { response, source, removed } = await openBody()
    const clone = response.clone()
    const reader = response.body!.getReader()
    const cancelled = clone.body!.cancel()
    expect(removed).not.toHaveBeenCalled()
    source.enqueue(new Uint8Array([42]))
    source.close()
    expect((await reader.read()).value).toEqual(new Uint8Array([42]))
    await reader.closed
    await cancelled
    expect(removed).toHaveBeenCalledTimes(1)
  })
})
