import { afterEach, describe, expect, it, vi } from "vitest"
import { createNativeOauthController, nativeOauthBrowserDeps, type NativeOauthDeps, type NativeOauthSnapshot, type NativeOauthView, type NativeOauthWakeReason } from "./native-oauth-client"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const providers = ["github", "google", "apple"] as const
const ambiguousExchangeCases = providers.flatMap(provider => [true, false].map(signedIn => ({ provider, signedIn })))

function setup(options?: { readSessionId?: () => Promise<string | null> }) {
  let snapshot: NativeOauthSnapshot | null = null
  let pending: { attemptId: string; state: string; verifier: string; candidateId: string; code: string | null; status: string | null; wasDispatched: boolean }[] = []
  let ready: (reason?: NativeOauthWakeReason) => void = () => {}
  let count = 0
  const events: string[] = []
  const views: NativeOauthView[] = []
  const stop = vi.fn()
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    events.push(command)
    if (command === "native_oauth_snapshot") return snapshot && { ...snapshot }
    if (command === "native_oauth_prepare") {
      snapshot = { attemptId: `attempt_${String(++count).padStart(24, "0")}`, provider: args!.provider as NativeOauthSnapshot["provider"], redirectPath: args!.redirectPath as string, expiresAt: Date.now() + 600_000, waiting: false }
      pending = []
      return { attemptId: snapshot.attemptId, provider: snapshot.provider, redirectPath: snapshot.redirectPath, platform: "macos", stateHash: "a".repeat(64), codeChallenge: "b".repeat(43), instanceKeyHash: "c".repeat(64) }
    }
    if (command === "native_oauth_open_start") { snapshot!.waiting = true; return }
    if (command === "native_oauth_pending_exchange") {
      if (!pending.length) return null
      const result = { ...pending[0] }; pending[0].wasDispatched = true; return result
    }
    if (command === "native_oauth_reject_candidate") { pending = pending.filter(c => c.candidateId !== args!.candidateId); return }
    if (command === "native_oauth_finish") { if (snapshot?.attemptId === args!.attemptId) { snapshot = null; pending = [] }; return }
    if (command === "native_oauth_cancel") {
      if (!snapshot || (args?.attemptId && snapshot.attemptId !== args.attemptId)) return null
      const proof = { attemptId: snapshot.attemptId, state: "s".repeat(43), verifier: "v".repeat(43) }
      snapshot = null; pending = []; return proof
    }
    throw new Error("unexpected command")
  })
  const post = vi.fn(
    async (endpoint: string, _body?: unknown): Promise<{ ok: boolean; data: unknown }> => {
      events.push(endpoint)
      if (endpoint === "attempt") {
        return {
          ok: true,
          data: { startUrl: `https://alook.ai/auth/native/start?attempt=${snapshot!.attemptId}` },
        }
      }
      if (endpoint === "exchange") return { ok: true, data: { redirectPath: "/c/me" } }
      if (endpoint === "status") return { ok: true, data: { status: "opened" } }
      return { ok: true, data: { status: "cancelled" } }
    },
  )
  const listen = vi.fn(
    async (callback: (reason?: NativeOauthWakeReason) => void): Promise<() => void> => {
      events.push("listen")
      ready = callback
      return stop
    },
  )
  const hasSession = vi.fn(async () => false)
  const navigate = vi.fn()
  const deps: NativeOauthDeps = {
    invoke: invoke as NativeOauthDeps["invoke"],
    post,
    listen,
    hasSession,
    ...(options?.readSessionId ? { readSessionId: options.readSessionId } : {}),
    navigate,
  }
  const make = () => createNativeOauthController(deps, view => { views.push(view) })
  const controller = make()
  return { controller, make, deps, invoke, post, listen, stop, hasSession, navigate, events, views,
    view: () => views.at(-1)!, wake: (reason?: NativeOauthWakeReason) => ready(reason), snapshot: () => snapshot,
    queue: (code: string | null = "k".repeat(32), status: string | null = null, wasDispatched = false) => {
      pending.push({ attemptId: snapshot!.attemptId, candidateId: `candidate-${pending.length}`, state: "s".repeat(43), verifier: "v".repeat(43), code, status, wasDispatched })
    },
  }
}
const controllers: ReturnType<typeof createNativeOauthController>[] = []
function fixture(options?: { readSessionId?: () => Promise<string | null> }) { const f = setup(options); controllers.push(f.controller); return f }
afterEach(() => { for (const c of controllers.splice(0)) c.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() })

 describe("native OAuth controller", () => {
  it("starts and restores Apple through the existing prepare, snapshot, open, and waiting flow", async () => {
    const f = fixture()
    await f.controller.connect()
    await f.controller.start("apple", "/c/me")

    expect(f.view()).toMatchObject({
      phase: "waiting",
      attempt: { provider: "apple", redirectPath: "/c/me", waiting: true },
    })
    expect(f.events.indexOf("native_oauth_prepare"))
      .toBeLessThan(f.events.indexOf("attempt"))
    expect(f.events.indexOf("attempt"))
      .toBeLessThan(f.events.indexOf("native_oauth_open_start"))

    f.controller.dispose()
    const restored = f.make()
    controllers.push(restored)
    await restored.connect()
    expect(f.view()).toMatchObject({
      phase: "waiting",
      attempt: { provider: "apple", redirectPath: "/c/me", waiting: true },
    })
  })

  it("registers the listener before reading pending, opens only the registered start, and keeps proofs out of view state", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    expect(f.events.indexOf("listen")).toBeLessThan(f.events.indexOf("native_oauth_pending_exchange"))
    expect(f.events.indexOf("attempt")).toBeLessThan(f.events.indexOf("native_oauth_open_start"))
    expect(f.view().phase).toBe("waiting")
    f.queue(); f.wake(); f.wake()
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
    const text = JSON.stringify(f.views)
    expect(text).not.toContain("s".repeat(43)); expect(text).not.toContain("v".repeat(43)); expect(text).not.toContain("k".repeat(32))
    expect(f.invoke).toHaveBeenCalledWith("native_oauth_finish", expect.anything())
  })
  it("rejects only a forged candidate and processes a later real code after durable retirement", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start("google", "/c/me")
    const normal = f.post.getMockImplementation()!
    let exchanges = 0
    f.post.mockImplementation(async endpoint => endpoint === "exchange" && ++exchanges === 1 ? { ok: false, data: { error: "invalid_handoff" } } : normal(endpoint))
    f.queue("x".repeat(32)); f.queue(); f.wake()
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledOnce())
    expect(f.events.indexOf("native_oauth_reject_candidate")).toBeLessThan(f.events.lastIndexOf("exchange"))
    expect(f.invoke.mock.calls.filter(([name]) => name === "native_oauth_reject_candidate")).toHaveLength(1)
  })
  it("retires a known-invalid code even with status offline, then exchanges a genuine callback after reload", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start("google", "/c/me")
    const normal = f.post.getMockImplementation()!
    let exchanges = 0
    f.post.mockImplementation(async endpoint => {
      if (endpoint === "status") {
        f.events.push("status")
        throw new Error("offline")
      }
      if (endpoint === "exchange" && ++exchanges === 1) return { ok: false, data: { error: "invalid_handoff" } }
      return normal(endpoint)
    })
    const attempt = f.snapshot()?.attemptId
    f.queue("x".repeat(32)); f.wake()
    await vi.waitFor(() => expect(f.view().message).toBe("invalid_callback"))
    expect(f.snapshot()?.attemptId).toBe(attempt)
    expect(f.hasSession).not.toHaveBeenCalled()
    expect(f.events.indexOf("native_oauth_reject_candidate")).toBeLessThan(f.events.indexOf("status"))
    f.controller.dispose()
    const restored = f.make(); controllers.push(restored); await restored.connect()
    f.queue(); f.wake()
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledOnce())
    expect(exchanges).toBe(2)
    expect(f.invoke.mock.calls.filter(([command]) => command === "native_oauth_reject_candidate")).toHaveLength(1)
  })
  it("does not claim durable retirement or exchange later codes when native rejection fails", async () => {
    const f = fixture(); await f.controller.connect(); await f.controller.start("github", "/c/me")
    const original = f.invoke.getMockImplementation()!
    f.invoke.mockImplementation((command, args) => command === "native_oauth_reject_candidate" ? Promise.reject("store_unavailable") : original(command, args))
    f.post.mockResolvedValue({ ok: false, data: { error: "invalid_handoff" } })
    f.queue("x".repeat(32)); f.queue(); f.wake()
    await vi.waitFor(() => expect(f.view().message).toBe("retry_required"))
    expect(f.snapshot()).not.toBeNull()
    expect(f.navigate).not.toHaveBeenCalled()
    f.wake(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
  })
  it.each([false, true])("ignores an old rejection completion after cancel (replace=%s)", async replace => {
    const f = fixture(); await f.controller.connect(); await f.controller.start("github", "/c/me")
    const original = f.invoke.getMockImplementation()!
    const retired = deferred<void>()
    f.invoke.mockImplementation(async (command, args) => {
      const result = await original(command, args)
      if (command === "native_oauth_reject_candidate") await retired.promise
      return result
    })
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(endpoint => endpoint === "exchange" ? Promise.resolve({ ok: false, data: { error: "invalid_handoff" } }) : normal(endpoint))
    f.queue(); f.wake()
    await vi.waitFor(() => expect(f.invoke).toHaveBeenCalledWith("native_oauth_reject_candidate", expect.anything()))
    await f.controller.cancel()
    if (replace) await f.controller.start("google", "/c/me")
    retired.resolve(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(f.navigate).not.toHaveBeenCalled()
    expect(f.view().phase).toBe(replace ? "waiting" : "idle")
    expect(f.view().message).toBeUndefined()
    expect(f.snapshot()?.provider ?? null).toBe(replace ? "google" : null)
  })
  it.each(providers)("does not trust a %s status URL that disagrees with the proof-protected server", async provider => {
    const f = fixture(); await f.controller.connect(); await f.controller.start(provider, "/c/me")
    f.queue(null, "access_denied"); f.wake()
    await vi.waitFor(() => expect(f.view().message).toBe("invalid_callback"))
    expect(f.snapshot()).not.toBeNull()
    expect(f.invoke.mock.calls.some(([name]) => name === "native_oauth_finish")).toBe(false)
    f.post.mockResolvedValue({ ok: true, data: { status: "failed", failure: "access_denied" } })
    f.queue(null, "provider_error"); f.wake()
    await vi.waitFor(() => expect(f.view().message).toBe("denied"))
    expect(f.snapshot()).toBeNull()
  })
  it.each(ambiguousExchangeCases)("checks $provider session after ambiguous exchange (session=$signedIn) without replaying the code", async ({ provider, signedIn }) => {
    const f = fixture(); await f.controller.connect(); await f.controller.start(provider, "/c/me")
    f.post.mockRejectedValue(new Error("network")); f.hasSession.mockResolvedValue(signedIn)
    f.queue(); f.wake()
    await vi.waitFor(() => expect(f.hasSession).toHaveBeenCalled())
    if (signedIn) await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledOnce())
    else await vi.waitFor(() => expect(f.view().message).toBe("retry_required"))
    f.wake(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
  })
  it.each(providers)("reconciles a %s session when foregrounding after the callback was finished", async provider => {
    const f = fixture(); f.hasSession.mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start(provider, "/c/me")
    f.queue(); f.wake()
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledOnce())
    f.navigate.mockClear(); f.hasSession.mockClear()

    f.wake()

    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.hasSession).toHaveBeenCalledOnce()
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
  })
  it("stays in waiting on window_resumed when neither callback nor session exists yet", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("github", "/c/me")

    f.wake("window_resumed")

    await vi.waitFor(() => expect(f.hasSession).toHaveBeenCalledOnce())
    expect(f.view()).toMatchObject({ phase: "waiting", attempt: { provider: "github", waiting: true } })
    expect(f.view().message).toBeUndefined()
    expect(f.navigate).not.toHaveBeenCalled()

    f.hasSession.mockResolvedValue(true)
    f.queue(); f.wake("candidate_ready")
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
  })
  it.each(providers)("stays in waiting on window_resumed for %s when session refresh times out", async provider => {
    const f = fixture(); f.hasSession.mockRejectedValue(new Error("timeout"))
    await f.controller.connect(); await f.controller.start(provider, "/c/me")

    f.wake("window_resumed")

    await vi.waitFor(() => expect(f.hasSession).toHaveBeenCalledOnce())
    expect(f.view()).toMatchObject({ phase: "waiting", attempt: { provider, waiting: true } })
    expect(f.view().message).toBeUndefined()
    expect(f.navigate).not.toHaveBeenCalled()
  })
  it("requires a fresh session identity so a pre-existing session never masks a failed exchange", async () => {
    let currentSessionId: string | null = "existing-session-1"
    const readSessionId = vi.fn(async () => currentSessionId)
    const f = fixture({ readSessionId })
    await f.controller.connect()
    await f.controller.start("github", "/c/me")

    const normal = f.post.getMockImplementation()!
    f.post.mockImplementationOnce(() => Promise.reject(new Error("network")))
    f.queue(); f.wake("candidate_ready")
    await vi.waitFor(() => expect(f.view()).toMatchObject({ phase: "error", message: "retry_required" }))
    expect(f.navigate).not.toHaveBeenCalled()
    expect(f.invoke.mock.calls.some(([name]) => name === "native_oauth_finish")).toBe(false)

    currentSessionId = "fresh-session-2"
    f.post.mockImplementation(normal)
    f.wake("window_resumed")
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.invoke.mock.calls.filter(([name]) => name === "native_oauth_finish")).toHaveLength(1)
  })
  it("recovers from an initial store_unavailable connect error when the user retries start", async () => {
    const f = fixture()
    const normalListen = f.listen.getMockImplementation()!
    f.listen.mockRejectedValueOnce("store_unavailable").mockImplementation(normalListen)
    await f.controller.connect()
    expect(f.view()).toMatchObject({ phase: "error", message: "unavailable", attempt: null })

    await f.controller.start("github", "/c/me")
    expect(f.view()).toMatchObject({ phase: "waiting", attempt: { provider: "github", waiting: true } })
    expect(f.invoke).toHaveBeenCalledWith("native_oauth_open_start", expect.anything())
  })
  it("cleans up an orphaned attempt if cancel races with prepare", async () => {
    const f = fixture()
    await f.controller.connect()
    const prepareGate = deferred<unknown>()
    const original = f.invoke.getMockImplementation()!
    let prepared: unknown
    f.invoke.mockImplementation(async (command, args) => {
      if (command === "native_oauth_prepare") {
        prepared = await original(command, args)
        await prepareGate.promise
        return prepared
      }
      return original(command, args)
    })

    const starting = f.controller.start("github", "/c/me")
    await vi.waitFor(() => expect(prepared).toBeDefined())
    await f.controller.cancel()
    prepareGate.resolve(undefined)
    await starting

    expect(f.snapshot()).toBeNull()
    expect(f.post.mock.calls.some(([endpoint]) => endpoint === "attempt")).toBe(false)
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "cancel")).toHaveLength(1)
  })
  it("consumes a callback that arrives while resumed session reconciliation is in flight", async () => {
    const f = fixture(); const session = deferred<boolean>()
    f.hasSession.mockReturnValueOnce(session.promise).mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    f.wake()
    await vi.waitFor(() => expect(f.hasSession).toHaveBeenCalledOnce())

    f.queue(); f.wake(); session.resolve(false)

    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
  })
  it("requires a refreshed session before finishing a successful exchange", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    f.queue(); f.wake()

    await vi.waitFor(() => expect(f.view()).toMatchObject({ phase: "error", message: "retry_required" }))
    expect(f.invoke.mock.calls.some(([name]) => name === "native_oauth_finish")).toBe(false)
    expect(f.navigate).not.toHaveBeenCalled()
  })
  it.each(providers)("finishes %s on a later foreground when the session becomes visible after exchange", async provider => {
    const f = fixture(); f.hasSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await f.controller.connect(); await f.controller.start(provider, "/c/me")
    f.queue(); f.wake()
    await vi.waitFor(() => expect(f.view()).toMatchObject({ phase: "error", message: "retry_required" }))

    f.wake()

    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.hasSession).toHaveBeenCalledTimes(2)
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
    expect(f.invoke.mock.calls.filter(([name]) => name === "native_oauth_finish")).toHaveLength(1)
  })
  it("adopts a replacement attempt discovered during foreground reconciliation", async () => {
    const f = fixture(); await f.controller.connect(); await f.controller.start("github", "/c/me")
    const replacement = {
      ...f.snapshot()!,
      attemptId: `attempt_${"9".repeat(24)}`,
      provider: "google" as const,
    }
    const original = f.invoke.getMockImplementation()!
    f.invoke.mockImplementation((command, args) => command === "native_oauth_snapshot" ? Promise.resolve(replacement) : original(command, args))

    f.wake()

    await vi.waitFor(() => expect(f.view()).toMatchObject({ phase: "waiting", attempt: replacement }))
    expect(f.hasSession).not.toHaveBeenCalled()
    expect(f.navigate).not.toHaveBeenCalled()
    expect(f.invoke.mock.calls.some(([name]) => name === "native_oauth_finish")).toBe(false)
  })
  it.each(["cancel", "retry"] as const)("ignores resumed session reconciliation after %s", async action => {
    const f = fixture(); const session = deferred<boolean>()
    f.hasSession.mockReturnValue(session.promise)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    f.wake(); await vi.waitFor(() => expect(f.hasSession).toHaveBeenCalledOnce())

    if (action === "cancel") await f.controller.cancel()
    else await f.controller.start("google", "/c/me")
    session.resolve(true); await new Promise(resolve => setTimeout(resolve, 0))

    expect(f.navigate).not.toHaveBeenCalled()
    expect(f.view().phase).toBe(action === "cancel" ? "idle" : "waiting")
    expect(f.snapshot()?.provider ?? null).toBe(action === "cancel" ? null : "google")
  })
  it("recovers a cold candidate after listener setup, and never replays an already-dispatched persisted code", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    f.queue("k".repeat(32), null, true); f.controller.dispose()
    const restored = f.make(); controllers.push(restored); await restored.connect()
    expect(f.hasSession).toHaveBeenCalledOnce()
    expect(f.post.mock.calls.some(([endpoint]) => endpoint === "exchange")).toBe(false)
    expect(f.view().message).toBe("retry_required")
  })
  it("clears natively before offline cancel, and prevents an old exchange from navigating a newer attempt", async () => {
    const f = fixture(); await f.controller.connect(); await f.controller.start("github", "/c/me")
    const exchange = deferred<{ ok: boolean; data: unknown }>()
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(endpoint => endpoint === "exchange" ? exchange.promise : endpoint === "cancel" ? Promise.reject(new Error("offline")) : normal(endpoint))
    f.queue(); f.wake(); await vi.waitFor(() => expect(f.view().phase).toBe("exchanging"))
    await f.controller.cancel(); expect(f.snapshot()).toBeNull(); expect(f.view().phase).toBe("idle")
    await f.controller.start("google", "/c/me")
    exchange.resolve({ ok: true, data: { redirectPath: "/c/me" } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(f.navigate).not.toHaveBeenCalled(); expect(f.snapshot()?.provider).toBe("google")
  })
  it("serializes registrations so the newest queued attempt commits last", async () => {
    const f = fixture(); await f.controller.connect()
    const response = deferred<{ ok: boolean; data: unknown }>()
    f.post.mockReturnValueOnce(response.promise)
    const first = f.controller.start("github", "/c/me")
    await vi.waitFor(() => expect(f.post).toHaveBeenCalled())
    const second = f.controller.start("google", "/c/me")
    expect(f.invoke.mock.calls.filter(([command]) => command === "native_oauth_prepare")).toHaveLength(1)
    response.resolve({ ok: true, data: { startUrl: "old" } }); await first; await second
    expect(f.snapshot()?.provider).toBe("google")
    expect(f.invoke.mock.calls.filter(([command]) => command === "native_oauth_open_start")).toHaveLength(1)
  })
  it("fails closed on unavailable native bridge, registration failure and unsafe redirect", async () => {
    const f = fixture(); f.listen.mockRejectedValue(new Error("unknown command")); await f.controller.connect()
    expect(f.view().phase).toBe("unsupported"); await f.controller.start("github", "/c/me"); expect(f.post).not.toHaveBeenCalled()
    const g = fixture(); await g.controller.connect(); await g.controller.start("google", "//evil.test"); expect(g.post).not.toHaveBeenCalled()
    g.post.mockResolvedValue({ ok: false, data: { error: "rate_limited" } }); await g.controller.start("google", "/c/me")
    expect(g.view().message).toBe("start_failed"); expect(g.snapshot()).toBeNull()
    expect(g.invoke.mock.calls.some(([name]) => name === "native_oauth_open_start")).toBe(false)
  })
  it("treats only an old app's Apple rejection as update-required and keeps other providers usable", async () => {
    const f = fixture(); await f.controller.connect()
    const original = f.invoke.getMockImplementation()!
    f.invoke.mockImplementation((command, args) => {
      if (command === "native_oauth_prepare" && args?.provider === "apple") {
        return Promise.reject("invalid_request")
      }
      return original(command, args)
    })

    await f.controller.start("apple", "/c/me")
    expect(f.view()).toMatchObject({
      phase: "error",
      message: "apple_update_required",
      attempt: null,
    })
    expect(f.post).not.toHaveBeenCalled()

    await f.controller.start("github", "/c/me")
    expect(f.view().phase).toBe("waiting")
    expect(f.snapshot()?.provider).toBe("github")
  })
  it("keeps nonstandard Apple prepare failures on the generic retry path", async () => {
    const f = fixture(); await f.controller.connect()
    const original = f.invoke.getMockImplementation()!
    f.invoke.mockImplementation((command, args) => {
      if (command === "native_oauth_prepare" && args?.provider === "apple") {
        return Promise.reject({ code: "invalid_request" })
      }
      return original(command, args)
    })

    await f.controller.start("apple", "/c/me")
    expect(f.view()).toMatchObject({
      phase: "error",
      message: "start_failed",
      attempt: null,
    })
  })
  it("checks an already-dispatched cold callback against a successful session", async () => {
    const f = fixture(); await f.controller.connect(); await f.controller.start("google", "/c/me")
    f.queue("k".repeat(32), null, true); f.controller.dispose(); f.hasSession.mockResolvedValue(true)
    const restored = f.make(); controllers.push(restored); await restored.connect()
    expect(f.navigate).toHaveBeenCalledWith("/c/me")
    expect(f.post.mock.calls.some(([endpoint]) => endpoint === "exchange")).toBe(false)
  })
  it("keeps persistence failure bounded without claiming cancellation or opening a browser", async () => {
    const f = fixture(); f.listen.mockRejectedValue("store_unavailable"); await f.controller.connect()
    expect(f.view().message).toBe("unavailable")
    const g = fixture(); await g.controller.connect(); await g.controller.start("github", "/c/me")
    const original = g.invoke.getMockImplementation()!
    g.invoke.mockImplementation((command, args) => command === "native_oauth_cancel" ? Promise.reject("store_unavailable") : original(command, args))
    await g.controller.cancel(); expect(g.view().message).toBe("unavailable"); expect(g.snapshot()).not.toBeNull()
  })
  it("fails closed on malformed native proof and does not send it to the server", async () => {
    const f = fixture(); await f.controller.connect(); await f.controller.start("google", "/c/me")
    const original = f.invoke.getMockImplementation()!
    f.invoke.mockImplementation((command, args) => command === "native_oauth_pending_exchange" ? Promise.resolve({ state: "malformed" }) : original(command, args))
    f.wake(); await vi.waitFor(() => expect(f.view().message).toBe("unavailable"))
    expect(f.post.mock.calls.some(([endpoint]) => endpoint === "exchange")).toBe(false)
  })
  it.each(providers)("recovers a %s candidate arriving during registration of the new document listener", async provider => {
    const f = fixture(); f.hasSession.mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start(provider, "/c/me"); f.controller.dispose()
    f.listen.mockImplementation(async ready => { f.queue(); ready(); return f.stop })
    const restored = f.make(); controllers.push(restored); await restored.connect()
    expect(f.navigate).toHaveBeenCalledOnce()
    expect(f.post.mock.calls.filter(([endpoint]) => endpoint === "exchange")).toHaveLength(1)
  })
  it("retires a late subscription after disposal and expires waiting UI", async () => {
    const f = fixture(); const listen = deferred<() => void>(); f.listen.mockReturnValue(listen.promise)
    const connected = f.controller.connect(); f.controller.dispose(); listen.resolve(f.stop); await connected
    expect(f.stop).toHaveBeenCalledOnce(); expect(f.invoke).not.toHaveBeenCalled()
    vi.useFakeTimers(); const g = fixture(); await g.controller.connect(); await g.controller.start("github", "/c/me")
    await vi.advanceTimersByTimeAsync(600_000); expect(g.view().message).toBe("expired")
  })
  it.each([
    { status: { status: "failed", failure: "access_denied" }, expectedMessage: "denied" },
    { status: { status: "failed", failure: "oauth_callback_failed" }, expectedMessage: "retry_required" },
    { status: { status: "expired" }, expectedMessage: "expired" },
    { status: { status: "cancelled" }, expectedMessage: "retry_required" },
    { status: { status: "unknown" }, expectedMessage: "retry_required" },
  ])("converges out of waiting on window_resumed when server status is $status.status", async ({ status, expectedMessage }) => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(async (endpoint, body) =>
      endpoint === "status" ? { ok: true, data: status } : normal(endpoint, body),
    )

    f.wake("window_resumed")

    await vi.waitFor(() => expect(f.view()).toMatchObject({ phase: "error", message: expectedMessage, attempt: null }))
    expect(f.snapshot()).toBeNull()
    const statusCall = f.post.mock.calls.find(([endpoint]) => endpoint === "status")
    expect(statusCall?.[1]).toEqual({
      attemptId: expect.any(String),
      stateHash: "a".repeat(64),
      codeChallenge: "b".repeat(43),
    })
    expect(JSON.stringify(f.views)).not.toContain("a".repeat(64))
    expect(JSON.stringify(f.views)).not.toContain("b".repeat(43))
  })
  it("navigates on window_resumed when server status is consumed and session becomes visible", async () => {
    const f = fixture()
    f.hasSession.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    await f.controller.connect(); await f.controller.start("google", "/c/me")
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(async (endpoint, body) =>
      endpoint === "status" ? { ok: true, data: { status: "consumed" } } : normal(endpoint, body),
    )

    f.wake("window_resumed")

    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.snapshot()).toBeNull()
  })
  it("reports handoff_incomplete on window_resumed when browser finished OAuth but did not return", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("google", "/c/me")
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(async (endpoint, body) =>
      endpoint === "status" ? { ok: true, data: { status: "ready" } } : normal(endpoint, body),
    )

    f.wake("window_resumed")

    await vi.waitFor(() =>
      expect(f.view()).toMatchObject({
        phase: "waiting",
        message: "handoff_incomplete",
        attempt: { provider: "google", waiting: true },
      }),
    )
    expect(f.snapshot()).not.toBeNull()

    f.hasSession.mockResolvedValue(true)
    f.queue(); f.wake("candidate_ready")
    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
  })
  it("drains a late callback instead of flashing handoff_incomplete when candidate_ready races status check", async () => {
    const f = fixture(); f.hasSession.mockResolvedValueOnce(false).mockResolvedValue(true)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    const statusGate = deferred<{ ok: boolean; data: unknown }>()
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(async (endpoint, body) =>
      endpoint === "status" ? statusGate.promise : normal(endpoint, body),
    )

    f.wake("window_resumed")
    await vi.waitFor(() => expect(f.post).toHaveBeenCalledWith("status", expect.anything()))

    f.queue(); f.wake("candidate_ready")
    statusGate.resolve({ ok: true, data: { status: "ready" } })

    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me"))
    expect(f.views.some(v => v.message === "handoff_incomplete")).toBe(false)
  })
  it("returns cleanly to idle when native ASWebAuthenticationSession reports user cancellation", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("apple", "/c/me")
    await f.invoke("native_oauth_cancel", { attemptId: f.snapshot()!.attemptId })

    f.wake("session_cancelled")

    await vi.waitFor(() => expect(f.view()).toEqual({ phase: "idle", attempt: null }))
    expect(f.navigate).not.toHaveBeenCalled()
  })
  it("exits waiting immediately when exchange returns invalid_handoff for a terminal server attempt", async () => {
    const f = fixture(); f.hasSession.mockResolvedValue(false)
    await f.controller.connect(); await f.controller.start("github", "/c/me")
    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(async (endpoint, body) => {
      if (endpoint === "exchange") {
        f.events.push("exchange")
        return { ok: false, data: { error: "invalid_handoff" } }
      }
      if (endpoint === "status") {
        f.events.push("status")
        return { ok: true, data: { status: "expired" } }
      }
      return normal(endpoint, body)
    })

    f.queue("k".repeat(32)); f.wake("candidate_ready")

    await vi.waitFor(() => expect(f.view()).toEqual({ phase: "error", message: "expired", attempt: null }))
    expect(f.snapshot()).toBeNull()
    expect(f.events.indexOf("native_oauth_reject_candidate")).toBeLessThan(f.events.indexOf("status"))
  })

  it("strips internal update params on start and exchange navigation", async () => {
    const f = fixture()
    f.hasSession.mockResolvedValue(false)
    await f.controller.connect()
    await f.controller.start("github", "/c?__alook_schema_update=26%3Ab1&__alook_update_budget=1")

    expect(f.snapshot()?.redirectPath).toBe("/c")

    const normal = f.post.getMockImplementation()!
    f.post.mockImplementation(async (endpoint, body) => {
      if (endpoint === "exchange") {
        return {
          ok: true,
          data: {
            redirectPath: "/c/me?tab=bots&__alook_schema_update=26%3Ab1&__alook_update_budget=1",
          },
        }
      }
      return normal(endpoint, body)
    })

    f.hasSession.mockResolvedValue(true)
    f.queue("m".repeat(32))
    f.wake("candidate_ready")

    await vi.waitFor(() => expect(f.navigate).toHaveBeenCalledWith("/c/me?tab=bots"))
  })
})

describe("native browser adapter", () => {
  it("navigates with the verified local destination", () => {
    const assign = vi.fn(); vi.stubGlobal("window", { location: { assign } })
    nativeOauthBrowserDeps.navigate("/c/me"); expect(assign).toHaveBeenCalledWith("/c/me")
  })
  it("uses a typed signal Channel with registration-scoped cleanup, not event/deep-link listeners", async () => {
    const invoke = vi.fn().mockResolvedValue(7)
    class Channel { onmessage: (payload?: unknown) => void = () => {} }
    vi.stubGlobal("window", { __TAURI__: { core: { Channel, invoke } } })
    const ready = vi.fn(); const stop = await nativeOauthBrowserDeps.listen(ready)
    const channel = invoke.mock.calls[0][1].channel as Channel
    channel.onmessage("window_resumed")
    channel.onmessage("session_cancelled")
    channel.onmessage("candidate_ready")
    expect(ready.mock.calls).toEqual([["window_resumed"], ["session_cancelled"], ["candidate_ready"]])
    stop()
    expect(invoke.mock.calls.map(([name]) => name)).toEqual(["native_oauth_listen", "native_oauth_unlisten"])
    expect(invoke.mock.calls[1][1]).toEqual({ registrationId: 7 })
  })
  it("posts proofs only to same-origin JSON and confirms ordinary session without exposing tokens", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ session: { id: "normal-session" } })))
    vi.stubGlobal("fetch", fetcher)
    expect(await nativeOauthBrowserDeps.hasSession()).toBe(true)
    expect(fetcher.mock.calls[0][0]).toBe("/api/auth/get-session?disableCookieCache=true")
    fetcher.mockResolvedValue(new Response(JSON.stringify({ status: "cancelled" })))
    await nativeOauthBrowserDeps.post("cancel", { attemptId: "id", state: "proof", verifier: "pkce" })
    expect(fetcher.mock.calls[1][1]).toMatchObject({ credentials: "same-origin", cache: "no-store", method: "POST", headers: { "Content-Type": "application/json" } })
  })
})
