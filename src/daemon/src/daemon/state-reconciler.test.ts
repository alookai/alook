import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStateReconciler,
  DaemonHttpError,
  fetchDaemonJson,
  isRetryableDaemonError,
} from "./state-reconciler.js";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("state-reconciler fetch helpers", () => {
  it("classifies HTTP status codes and errors into retryable vs non-retryable", () => {
    expect(new DaemonHttpError("bots", 408).retryable).toBe(true);
    expect(new DaemonHttpError("bots", 429).retryable).toBe(true);
    expect(new DaemonHttpError("bots", 500).retryable).toBe(true);
    expect(new DaemonHttpError("bots", 503).retryable).toBe(true);
    expect(new DaemonHttpError("bots", 400).retryable).toBe(false);
    expect(new DaemonHttpError("bots", 401).retryable).toBe(false);
    expect(new DaemonHttpError("bots", 403).retryable).toBe(false);
    expect(new DaemonHttpError("bots", 404).retryable).toBe(false);

    expect(isRetryableDaemonError(new DaemonHttpError("bots", 502))).toBe(true);
    expect(isRetryableDaemonError(new DaemonHttpError("bots", 403))).toBe(false);
    expect(isRetryableDaemonError({ retryable: false })).toBe(false);
    expect(isRetryableDaemonError({ status: 404 })).toBe(false);
    expect(isRetryableDaemonError({ status: 429 })).toBe(true);
    expect(isRetryableDaemonError(new TypeError("network down"))).toBe(true);
  });

  it("fetchDaemonJson sends bearer header and method, and throws DaemonHttpError on non-OK", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const stop = new AbortController();

    const ok = await fetchDaemonJson<{ ok: boolean }>({
      serverUrl: "https://alook.test",
      path: "/api/community/daemon/test",
      method: "POST",
      machineKey: "cmk_123",
      signal: stop.signal,
      label: "test",
    });
    expect(ok).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://alook.test/api/community/daemon/test",
      expect.objectContaining({
        method: "POST",
        headers: { authorization: "Bearer cmk_123" },
      }),
    );

    await expect(fetchDaemonJson({
      serverUrl: "https://alook.test",
      path: "/api/community/daemon/test",
      machineKey: "cmk_123",
      signal: stop.signal,
      timeoutMs: 0,
      label: "test",
    })).rejects.toMatchObject({ name: "DaemonHttpError", status: 401, retryable: false });
  });
});

describe("createStateReconciler", () => {
  it("enforces single-flight execution and coalesces concurrent dirty reasons into one follow-up run", async () => {
    const stop = new AbortController();
    const gates = [deferred<void>(), deferred<void>()];
    const seenReasons: string[][] = [];
    let call = 0;

    const reconciler = createStateReconciler({
      stopSignal: stop.signal,
      reconcile: async (ctx) => {
        seenReasons.push([...ctx.reasons].sort());
        await gates[call++]!.promise;
      },
    });

    reconciler.request("ws_open");
    expect(reconciler.isRunning()).toBe(true);
    reconciler.request("bot:added");
    reconciler.request("bot:updated");
    reconciler.request("bot:added");
    expect(seenReasons).toEqual([["ws_open"]]);

    gates[0]!.resolve();
    await vi.waitFor(() => expect(seenReasons).toHaveLength(2));
    expect(seenReasons[1]).toEqual(["bot:added", "bot:updated"]);

    gates[1]!.resolve();
    await vi.waitFor(() => expect(reconciler.isRunning()).toBe(false));
  });

  it("retries retryable failures with +/-20% jittered backoff and halts immediately on 401/403", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    const errors: Array<{ attempt: number; nextDelayMs: number | null }> = [];
    let attempts = 0;

    const reconciler = createStateReconciler({
      stopSignal: stop.signal,
      backoffMs: [100, 300],
      reconcile: async () => {
        attempts += 1;
        if (attempts <= 2) throw new DaemonHttpError("sync", 503);
      },
      onError: (_err, attempt, nextDelayMs) => errors.push({ attempt, nextDelayMs }),
    });

    const p = reconciler.ensureConverged("ws_open");
    await Promise.resolve();
    await Promise.resolve();
    expect(attempts).toBe(1);
    expect(errors).toEqual([{ attempt: 0, nextDelayMs: 120 }]);

    await vi.advanceTimersByTimeAsync(119);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
    expect(errors[1]).toEqual({ attempt: 1, nextDelayMs: 360 });

    await vi.advanceTimersByTimeAsync(360);
    await expect(p).resolves.toBe(true);
    expect(attempts).toBe(3);

    // Non-retryable 401 halts without retry and resolves waiter with false.
    randomSpy.mockReturnValue(0.5);
    const authErrors: Array<number | null> = [];
    let authAttempts = 0;
    const authRec = createStateReconciler({
      stopSignal: stop.signal,
      backoffMs: [50],
      reconcile: async () => {
        authAttempts += 1;
        throw new DaemonHttpError("auth", 401);
      },
      onError: (_e, _a, delay) => authErrors.push(delay),
    });
    await expect(authRec.ensureConverged("ws_open")).resolves.toBe(false);
    expect(authAttempts).toBe(1);
    expect(authErrors).toEqual([null]);
  });

  it(
    "P0-2: fast pause() -> resume() while attempt settles skips stale errors/backoff/waiter resolution",
    async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const onError = vi.fn();

    // Case A: P1 rejects with AbortError AFTER resume({ triggerReason: "ws_open" }) already ran.
    const p1AbortGate = deferred<void>();
    const p2Gate = deferred<void>();
    const seenReasons: string[][] = [];
    let call = 0;
    const recA = createStateReconciler({
      stopSignal: stop.signal,
      backoffMs: [5_000],
      reconcile: async (ctx) => {
        seenReasons.push([...ctx.reasons]);
        const idx = call++;
        if (idx === 0) {
          await p1AbortGate.promise;
          throw new DOMException("Aborted", "AbortError");
        }
        await p2Gate.promise;
      },
      onError,
    });

    const prePauseWaiter = recA.ensureConverged("before_close");
    expect(seenReasons).toEqual([["before_close"]]);
    recA.pause();
    await expect(prePauseWaiter).resolves.toBe(false);

    // Resume BEFORE P1 settles: P2 must launch immediately after P1 settles with ZERO backoff / ZERO onError.
    recA.resume();
    const postResumeWaiter = recA.ensureConverged("ws_open");
    p1AbortGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(onError).not.toHaveBeenCalled();
    expect(seenReasons).toEqual([["before_close"], ["ws_open"]]);
    p2Gate.resolve();
    await expect(postResumeWaiter).resolves.toBe(true);

    // Case B: P1 resolves normally AFTER resume() + ensureConverged("ws_open") -> must NOT resolve post-resume waiter!
    const p1SuccessGate = deferred<void>();
    const p2SuccessGate = deferred<void>();
    let resolvedB = false;
    let callsB = 0;
    const recB = createStateReconciler({
      stopSignal: stop.signal,
      reconcile: async () => {
        const idx = callsB++;
        await (idx === 0 ? p1SuccessGate.promise : p2SuccessGate.promise);
      },
    });
    recB.request("stale_run");
    recB.pause();
    recB.resume();
    const freshWaiter = recB.ensureConverged("ws_open").then((ok) => {
      resolvedB = true;
      return ok;
    });
    p1SuccessGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(callsB).toBe(2);
    expect(resolvedB).toBe(false);

    p2SuccessGate.resolve();
    await expect(freshWaiter).resolves.toBe(true);
  });

  it(
    "P0-3: preserves retry intent across non-retryable failure with queued waiter and across pause/resume",
    async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const stop = new AbortController();

    // Case A: P1 fails with non-retryable 404 while fresh waiter B is queued -> P2 still retries transient 503!
    const p1Gate = deferred<void>();
    let callsA = 0;
    const recA = createStateReconciler({
      stopSignal: stop.signal,
      backoffMs: [100],
      reconcile: async () => {
        callsA += 1;
        if (callsA === 1) {
          await p1Gate.promise;
          throw new DaemonHttpError("sync", 404);
        }
        if (callsA === 2) throw new DaemonHttpError("sync", 503);
      },
    });
    const w1 = recA.ensureConverged("r1");
    const w2 = recA.ensureConverged("r2", { fresh: true });
    p1Gate.resolve();
    await expect(w1).resolves.toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(callsA).toBe(2);

    await vi.advanceTimersByTimeAsync(100);
    await expect(w2).resolves.toBe(true);
    expect(callsA).toBe(3);

    // Case B: dirty mutation queued -> pause() -> resume() (no triggerReason) -> P2 still retries transient 503!
    const p1GateB = deferred<void>();
    let callsB = 0;
    const recB = createStateReconciler({
      stopSignal: stop.signal,
      backoffMs: [100],
      reconcile: async () => {
        callsB += 1;
        if (callsB === 1) {
          await p1GateB.promise;
          throw new DOMException("Aborted", "AbortError");
        }
        if (callsB === 2) throw new DaemonHttpError("sync", 503);
      },
    });
    recB.request("initial");
    recB.request("bot:added");
    recB.pause();
    p1GateB.resolve();
    await Promise.resolve();
    await Promise.resolve();

    recB.resume();
    await Promise.resolve();
    await Promise.resolve();
    expect(callsB).toBe(2);

    await vi.advanceTimersByTimeAsync(100);
    expect(callsB).toBe(3);
  });

  it(
    "P1-2: syncOnce({ requireFresh: true }) propagates rejection when follow-up settles synchronously",
    async () => {
    const stop = new AbortController();
    const p1Gate = deferred<void>();
    let calls = 0;
    const reconciler = createStateReconciler({
      stopSignal: stop.signal,
      reconcile: async () => {
        calls += 1;
        if (calls === 1) {
          await p1Gate.promise;
          return;
        }
        throw new DaemonHttpError("refresh", 500);
      },
    });

    reconciler.request("bot:added");
    const freshSync = reconciler.syncOnce("refresh", { requireFresh: true });
    p1Gate.resolve();
    await expect(freshSync).rejects.toMatchObject({ name: "DaemonHttpError", status: 500 });
    expect(calls).toBe(2);
  });

  it("enforces per-attempt timeout, clamps huge backoff delays, and cancels immediately on stopSignal", async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let timedOut = false;
    const errors: Array<number | null> = [];

    const reconciler = createStateReconciler({
      stopSignal: stop.signal,
      attemptTimeoutMs: 50,
      backoffMs: [3_000_000_000],
      reconcile: (ctx) => new Promise((_res, rej) => {
        ctx.signal.addEventListener("abort", () => {
          timedOut = true;
          rej(ctx.signal.reason ?? new Error("aborted"));
        }, { once: true });
      }),
      onError: (_e, _a, delay) => errors.push(delay),
    });

    const p = reconciler.ensureConverged("ws_open");
    await vi.advanceTimersByTimeAsync(50);
    expect(timedOut).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeGreaterThan(2_147_483_647);

    stop.abort();
    await expect(p).resolves.toBe(false);
    await expect(reconciler.ensureConverged("after_stop")).resolves.toBe(false);
    await reconciler.syncOnce("after_stop");
  });

  it(
    "R2 P1-1 & P2-2: ensureConverged({ fresh, resume }) fires once after pause-backoff and sets active synchronously",
    async () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    let calls = 0;
    let runningInsideReconcile = false;
    const seenReasons: string[][] = [];

    const reconciler = createStateReconciler({
      stopSignal: stop.signal,
      backoffMs: [1_000],
      reconcile: async (ctx) => {
        runningInsideReconcile = reconciler.isRunning();
        calls += 1;
        seenReasons.push([...ctx.reasons].sort());
        if (calls === 1) throw new DaemonHttpError("resync", 503);
      },
    });

    // Attempt #1 fails with 503 and arms backoff timer with pending reason "bot:added".
    reconciler.request("bot:added");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(runningInsideReconcile).toBe(true);

    // Pause while backed off, then resume+converge in one call -> MUST execute exactly 1 attempt (not 2).
    reconciler.pause();
    await expect(reconciler.ensureConverged("ws_open", { fresh: true, resume: true })).resolves.toBe(true);
    expect(calls).toBe(2);
    expect(seenReasons[1]).toEqual(["bot:added", "ws_open"]);
  });
});
