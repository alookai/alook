import { clampTimeoutMs } from "../util/security.js";

const DEFAULT_BACKOFF_MS = [500, 1_000, 2_000, 5_000, 15_000, 30_000, 60_000] as const;
const isRetryableStatus = (s: number): boolean => s === 408 || s === 429 || s >= 500;

export class DaemonHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(label: string, status: number, message?: string) {
    super(message ?? `${label} ${status}`);
    this.name = "DaemonHttpError";
    this.status = status;
    this.retryable = isRetryableStatus(status);
  }
}

export function isRetryableDaemonError(err: unknown): boolean {
  if (err instanceof DaemonHttpError) return err.retryable;
  if (err && typeof err === "object") {
    if ("retryable" in err && typeof err.retryable === "boolean") return err.retryable;
    if ("status" in err && typeof err.status === "number") return isRetryableStatus(err.status);
  }
  return true;
}

export async function fetchDaemonJson<T>(opts: {
  serverUrl: string;
  path: string;
  machineKey: string;
  signal: AbortSignal;
  label: string;
  method?: "GET" | "POST";
  timeoutMs?: number;
}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const signal = timeoutMs > 0
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(clampTimeoutMs(timeoutMs))])
    : opts.signal;
  const res = await fetch(`${opts.serverUrl}${opts.path}`, {
    method: opts.method ?? "GET",
    headers: { authorization: `Bearer ${opts.machineKey}` },
    signal,
  });
  if (!res.ok) throw new DaemonHttpError(opts.label, res.status);
  return (await res.json()) as T;
}

interface ReconcileContext {
  readonly signal: AbortSignal;
  readonly attempt: number;
  readonly reasons: ReadonlySet<string>;
}

export interface StateReconcilerOptions {
  readonly stopSignal: AbortSignal;
  readonly reconcile: (ctx: ReconcileContext) => Promise<void>;
  readonly backoffMs?: readonly number[];
  readonly attemptTimeoutMs?: number;
  readonly onError?: (err: unknown, attempt: number, nextDelayMs: number | null) => void;
}

export interface StateReconciler {
  request(reason: string): void;
  ensureConverged(reason: string, opts?: { fresh?: boolean; resume?: boolean }): Promise<boolean>;
  syncOnce(reason: string, opts?: { requireFresh?: boolean }): Promise<void>;
  pause(): void;
  resume(opts?: { triggerReason?: string }): void;
  stop(): void;
  isRunning(): boolean;
}

export function createStateReconciler(opts: StateReconcilerOptions): StateReconciler {
  const backoff = opts.backoffMs?.length ? opts.backoffMs : DEFAULT_BACKOFF_MS;
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? 10_000;

  let stopped = opts.stopSignal.aborted;
  let paused = false;
  let wantRetry = false;
  let dirtyWantRetry = false;
  let haltEpoch = 0;
  let runSeq = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let active: { seq: number; haltEpoch: number; promise: Promise<void>; abort: AbortController } | null = null;
  let lastRun: { seq: number; promise: Promise<void> } | null = null;
  const pendingReasons = new Set<string>();
  const waiters: Array<{ targetRun: number; resolve: (ok: boolean) => void }> = [];

  const isStopped = () => stopped || opts.stopSignal.aborted;
  const isHalted = () => isStopped() || paused;
  const scheduleTimer = (cb: () => void, ms: number) => {
    const t = setTimeout(cb, clampTimeoutMs(ms));
    t.unref?.();
    return t;
  };
  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const resolveWaiters = (ok: boolean, upToRun = Infinity) => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!.targetRun <= upToRun) waiters.splice(i, 1)[0]!.resolve(ok);
    }
  };
  const markDirty = (reason: string, retry = false) => {
    pendingReasons.add(reason);
    if (retry) dirtyWantRetry = true;
  };
  const finishIdle = () => {
    if (!isHalted() && active === null && timer === null && pendingReasons.size > 0) void startAttempt();
  };

  const startAttempt = (): Promise<void> => {
    clearTimer();
    wantRetry = dirtyWantRetry;
    dirtyWantRetry = false;
    const myRun = ++runSeq;
    const myHaltEpoch = haltEpoch;
    const reasons = new Set(pendingReasons);
    pendingReasons.clear();
    const abort = new AbortController();
    const timeoutTimer = attemptTimeoutMs > 0
      ? scheduleTimer(() => abort.abort(new DOMException("Timeout", "TimeoutError")), attemptTimeoutMs)
      : null;
    const attemptNum = failures;
    const entry = { seq: myRun, haltEpoch: myHaltEpoch, abort, promise: null as unknown as Promise<void> };
    active = entry;
    const runPromise: Promise<void> = (async () => {
      try {
        const signal = AbortSignal.any([opts.stopSignal, abort.signal]);
        await opts.reconcile({ signal, attempt: attemptNum, reasons });
        if (isHalted() || haltEpoch !== myHaltEpoch) {
          resolveWaiters(false, myRun);
          return;
        }
        failures = 0;
        resolveWaiters(true, myRun);
      } catch (err) {
        if (isHalted() || haltEpoch !== myHaltEpoch) {
          resolveWaiters(false, myRun);
          throw err;
        }
        const canRetry = wantRetry && isRetryableDaemonError(err);
        const base = backoff[Math.min(failures, backoff.length - 1)]!;
        const delayMs = canRetry
          ? Math.max(0, Math.round(base * (1 + (Math.random() * 2 - 1) * 0.2)))
          : null;
        opts.onError?.(err, attemptNum, delayMs);
        if (delayMs !== null) {
          failures += 1;
          for (const r of reasons) pendingReasons.add(r);
          dirtyWantRetry = true;
          timer = scheduleTimer(() => {
            timer = null;
            if (!isHalted()) void startAttempt();
          }, delayMs);
        } else {
          failures = 0;
          resolveWaiters(false, myRun);
        }
        throw err;
      } finally {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (active?.seq === myRun) active = null;
        if (timer === null) finishIdle();
      }
    })();
    entry.promise = runPromise;
    lastRun = { seq: myRun, promise: runPromise };
    runPromise.catch(() => {});
    return runPromise;
  };

  const pause = () => {
    paused = true;
    haltEpoch += 1;
    clearTimer();
    active?.abort.abort();
    resolveWaiters(false);
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    opts.stopSignal.removeEventListener("abort", stop);
    pause();
    pendingReasons.clear();
    dirtyWantRetry = false;
  };
  const request: StateReconciler["request"] = (reason) => {
    if (isStopped()) return;
    markDirty(reason, true);
    failures = 0;
    if (!paused && active === null) void startAttempt();
  };
  if (!stopped) opts.stopSignal.addEventListener("abort", stop, { once: true });

  return {
    request,
    ensureConverged(reason, ensureOpts) {
      if (isStopped()) return Promise.resolve(false);
      if (ensureOpts?.resume) {
        paused = false;
        failures = 0;
      }
      if (isHalted()) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        if (active !== null && active.haltEpoch === haltEpoch && !ensureOpts?.fresh) {
          wantRetry = true;
          waiters.push({ targetRun: runSeq, resolve });
          return;
        }
        markDirty(reason, true);
        waiters.push({ targetRun: runSeq + 1, resolve });
        if (active === null) void startAttempt();
      });
    },
    async syncOnce(reason, syncOpts) {
      if (isStopped()) return;
      if (active !== null) {
        if (active.haltEpoch === haltEpoch && !syncOpts?.requireFresh) return active.promise;
        const startSeq = runSeq;
        markDirty(reason);
        await active.promise.catch(() => {});
        if (isStopped()) return;
        if (lastRun && lastRun.seq > startSeq) return lastRun.promise;
      }
      markDirty(reason);
      return startAttempt();
    },
    pause,
    resume(resOpts) {
      if (isStopped()) return;
      paused = false;
      failures = 0;
      if (pendingReasons.size > 0) dirtyWantRetry = true;
      if (resOpts?.triggerReason) request(resOpts.triggerReason);
      else finishIdle();
    },
    stop,
    isRunning: () => active !== null,
  };
}
