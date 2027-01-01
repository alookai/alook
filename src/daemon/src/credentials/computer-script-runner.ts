import { Worker } from "node:worker_threads";
import { isRecord as isPlainObject } from "@alook/shared";
import { scrubStrictChildEnv } from "../util/security.js";
import {
  COMPUTER_COMMAND_OPS,
  ComputerError,
  isComputerError,
  isComputerErrorCode,
  isComputerMutationOp,
  isKnownComputerOp,
  type ComputerErrorCode,
} from "@alook/computer-driver";
import { resolveQuickJsAssetPaths } from "../pii/evaluator.js";
import { REMOTE_TRANSFER_MAX_BYTES } from "../server/contract.js";
import {
  HOST_COMPUTER_OPS,
  executeHostComputerOp,
  isHostComputerMutationOp,
  isHostComputerOp,
  readVerifiedScreenshotFile,
  visitScreenshotObjects,
  type VerifiedScreenshotDigest,
} from "./computer-host-ops.js";
import * as L from "./computer-codeact-schema.js";
import { COMPUTER_SCRIPT_WORKER_SOURCE, GUEST_HELPERS } from "./computer-script-worker.js";
import type { TransferProtectedDirs } from "./remote-transfer.js";

export { REMOTE_SCRIPT_MAX_TIMEOUT_MS, SCRIPT_MAX_SCREENSHOTS, describeComputerCodeActSchema } from "./computer-codeact-schema.js";

const RECOVERY_SNAPSHOT_MAX_CHARS = 4_096;
const RECOVERY_SNAPSHOT_TIMEOUT_MS = 1_500;
const QUICKJS_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const QUICKJS_MAX_STACK_BYTES = 1024 * 1024;
const MAX_CONCURRENT_SCRIPT_WORKERS = 6;
const MAX_IDLE_SCRIPT_WORKERS = 2;
const MAX_RUNS_PER_SCRIPT_WORKER = 100;
const IDLE_SCRIPT_WORKER_TTL_MS = 120_000;

interface PooledScriptWorker {
  worker: Worker;
  runs: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  onIdleDropped: () => void;
}

let activeScriptWorkers = 0;
let nextScriptRunId = 1;
let poolEpoch = 0;
const idleScriptWorkers: PooledScriptWorker[] = [];

const ignoreWorkerError = () => undefined;

function terminateScriptWorker(worker: Worker): Promise<number> {
  worker.on("error", ignoreWorkerError);
  return worker.terminate().catch(() => 0);
}

function detachIdleWorker(slot: PooledScriptWorker): void {
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
  slot.worker.off("error", slot.onIdleDropped);
  slot.worker.off("exit", slot.onIdleDropped);
}

function removeIdleWorker(slot: PooledScriptWorker): void {
  const idx = idleScriptWorkers.indexOf(slot);
  if (idx >= 0) idleScriptWorkers.splice(idx, 1);
  detachIdleWorker(slot);
  void terminateScriptWorker(slot.worker);
}

export async function disposeComputerScriptWorkerPool(): Promise<number> {
  poolEpoch += 1;
  const slots = idleScriptWorkers.splice(0, idleScriptWorkers.length);
  await Promise.all(
    slots.map(async (slot) => {
      detachIdleWorker(slot);
      await terminateScriptWorker(slot.worker);
    }),
  );
  return slots.length;
}

function spawnScriptWorker(): PooledScriptWorker {
  const { corePath, variantPath } = resolveQuickJsAssetPaths();
  const worker = new Worker(COMPUTER_SCRIPT_WORKER_SOURCE, {
    eval: true,
    env: scrubStrictChildEnv(),
    workerData: {
      corePath,
      variantPath,
      guestHelpers: GUEST_HELPERS,
      memoryLimit: QUICKJS_MEMORY_LIMIT_BYTES,
      maxStackBytes: QUICKJS_MAX_STACK_BYTES,
      maxOps: L.SCRIPT_MAX_OPS,
      maxSleeps: L.SCRIPT_MAX_SLEEPS,
      maxArgBytes: L.SCRIPT_MAX_ARG_BYTES,
      maxResultBytes: L.SCRIPT_MAX_RESULT_BYTES,
      maxErrorDetailsBytes: L.SCRIPT_MAX_ERROR_DETAILS_BYTES,
      maxErrorMessageChars: L.SCRIPT_MAX_ERROR_MESSAGE_CHARS,
      maxErrorHintChars: L.SCRIPT_MAX_ERROR_HINT_CHARS,
      maxLogs: L.SCRIPT_MAX_LOGS,
      maxLogBytes: L.SCRIPT_MAX_LOG_BYTES,
      methods: [...SCRIPT_API_METHODS],
    },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
  });
  const slot: PooledScriptWorker = {
    worker,
    runs: 0,
    idleTimer: null,
    onIdleDropped: () => { removeIdleWorker(slot); },
  };
  return slot;
}

function acquireScriptWorker(): PooledScriptWorker {
  const slot = idleScriptWorkers.pop();
  if (!slot) return spawnScriptWorker();
  detachIdleWorker(slot);
  slot.worker.ref();
  return slot;
}

function releaseScriptWorker(slot: PooledScriptWorker, reusable: boolean): void {
  if (!reusable || slot.runs >= MAX_RUNS_PER_SCRIPT_WORKER || idleScriptWorkers.length >= MAX_IDLE_SCRIPT_WORKERS) {
    void terminateScriptWorker(slot.worker);
    return;
  }
  slot.worker.on("error", slot.onIdleDropped);
  slot.worker.on("exit", slot.onIdleDropped);
  slot.worker.unref();
  slot.idleTimer = setTimeout(slot.onIdleDropped, IDLE_SCRIPT_WORKER_TTL_MS);
  slot.idleTimer.unref?.();
  idleScriptWorkers.push(slot);
}

const verifiedScreenshotHashesByResult = new WeakMap<object, ReadonlyMap<string, VerifiedScreenshotDigest>>();

export function getVerifiedScreenshotHashes(
  result: unknown,
): ReadonlyMap<string, VerifiedScreenshotDigest> | undefined {
  return result && typeof result === "object" ? verifiedScreenshotHashesByResult.get(result) : undefined;
}

interface ComputerScriptTraceEntry {
  step: number;
  op: string;
  ok: boolean;
  durationMs: number;
  inFlight?: boolean;
  delivery?: string;
  effect?: string;
  committed?: string;
  errorCode?: string;
}

export interface ComputerScriptRunResult {
  result: unknown;
  logs: string[];
  stepsExecuted: number;
  elapsedMs: number;
  trace: ComputerScriptTraceEntry[];
}

export interface ComputerScriptExecutor {
  execute(
    actorKey: string,
    command: { op: string; params?: unknown },
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

export interface ExecuteComputerScriptOptions {
  code: string;
  timeoutMs?: number;
  isRemote?: boolean;
  actorKey: string;
  allowMutations: boolean;
  controller: ComputerScriptExecutor;
  signal?: AbortSignal;
  protectedDirs?: TransferProtectedDirs;
}

const SCRIPT_API_METHODS: readonly string[] = [
  ...COMPUTER_COMMAND_OPS.filter((op) => op !== "pressKey" && op !== "hotkey"),
  "key",
  ...HOST_COMPUTER_OPS,
];

const STRING_ARG_FIELD: Readonly<Record<string, string>> = {
  launchApp: "app",
  listWindows: "app",
  observe: "app",
  writeClipboard: "text",
  shell: "command",
  readFile: "path",
  listDir: "path",
  stat: "path",
};

const GUI_TARGET_OPS = new Set([
  "observe", "wait", "click", "setValue", "typeText", "key", "scroll", "hover", "drag", "windowAction",
]);
const WINDOW_ACTION_METHODS = new Set([
  "click", "setValue", "typeText", "key", "scroll", "hover", "drag", "windowAction",
]);

export function validateComputerScriptInput(
  rawCode: unknown,
  rawTimeoutMs: unknown,
  isRemote: boolean,
): { code: string; timeoutMs: number } {
  if (typeof rawCode !== "string" || !rawCode.trim()) {
    throw new ComputerError("invalid_argument", 'computer run: "params.code" must be a non-empty JavaScript string.');
  }
  if (Buffer.byteLength(rawCode, "utf8") > L.SCRIPT_MAX_CODE_BYTES) {
    throw new ComputerError("invalid_argument", `computer run: code exceeds ${L.SCRIPT_MAX_CODE_BYTES} byte limit.`);
  }
  const maxTimeout = isRemote ? L.REMOTE_SCRIPT_MAX_TIMEOUT_MS : L.LOCAL_SCRIPT_MAX_TIMEOUT_MS;
  const fallback = isRemote ? L.REMOTE_SCRIPT_DEFAULT_TIMEOUT_MS : L.LOCAL_SCRIPT_DEFAULT_TIMEOUT_MS;
  const timeoutMs = rawTimeoutMs ?? fallback;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > maxTimeout) {
    const suffix = isRemote ? " (remote tunnel limit)" : "";
    throw new ComputerError(
      "invalid_argument",
      `computer run: timeoutMs must be an integer between 500 and ${maxTimeout}${suffix}.`,
    );
  }
  return { code: rawCode, timeoutMs };
}

function normalizeScriptCall(method: string, rawArg: unknown): { op: string; params?: Record<string, unknown> } {
  let params: Record<string, unknown> | undefined;
  if (rawArg === undefined || rawArg === null) {
    params = undefined;
  } else if (typeof rawArg === "string" && STRING_ARG_FIELD[method]) {
    params = { [STRING_ARG_FIELD[method]!]: rawArg };
  } else if (isPlainObject(rawArg)) {
    params = rawArg;
  } else {
    throw new ComputerError("invalid_argument", `c.${method}() expects a params object.`);
  }

  const isChord = typeof params?.key === "string" && params.key.length > 1 && params.key.includes("+");
  const op = method === "key" ? (isChord ? "hotkey" : "pressKey") : method;
  if (!isKnownComputerOp(op) && !isHostComputerOp(op)) {
    throw new ComputerError("unsupported_operation", `Unknown computer method "c.${method}".`);
  }
  if (
    (op === "readFile" && params?.saveTo !== undefined)
    || (op === "writeFile" && params?.fromPath !== undefined)
    || (op === "captureDisplay" && (params?.saveTo !== undefined || params?.mkdirp !== undefined))
  ) {
    throw new ComputerError(
      "invalid_argument",
      'Binary local file transfer ("saveTo"/"fromPath") is not allowed inside `computer run`.',
      "Use `alook computer pull <remote> <local>` or `alook computer push <local> <remote>`.",
    );
  }
  if (WINDOW_ACTION_METHODS.has(method) && params) {
    const { screenshot, ...rest } = params;
    if (screenshot !== undefined && typeof screenshot !== "boolean") {
      throw new ComputerError("invalid_argument", `c.${method}(): "screenshot" must be a boolean.`);
    }
    if (screenshot === true && rest.noScreenshot === true) {
      throw new ComputerError(
        "invalid_argument",
        `c.${method}(): "screenshot: true" conflicts with "noScreenshot: true".`,
      );
    }
    if (screenshot === false && rest.noScreenshot === false) {
      throw new ComputerError(
        "invalid_argument",
        `c.${method}(): "screenshot: false" conflicts with "noScreenshot: false".`,
      );
    }
    if (screenshot === true && rest.textOnly === true) {
      throw new ComputerError(
        "invalid_argument",
        `c.${method}(): "screenshot: true" conflicts with "textOnly: true".`,
      );
    }
    const wantShot = screenshot === true || (screenshot === undefined && rest.noScreenshot === false);
    params = { ...rest, noScreenshot: !wantShot };
  }
  return params !== undefined ? { op, params } : { op };
}

async function recordDriverScreenshotHashes(
  value: unknown,
  allowed: Map<string, VerifiedScreenshotDigest>,
): Promise<void> {
  if (!isPlainObject(value)) return;
  const candidates = [value.screenshot, isPlainObject(value.snapshot) ? value.snapshot.screenshot : undefined];
  for (const shot of candidates) {
    if (!isPlainObject(shot) || typeof shot.path !== "string" || !shot.path) continue;
    const verified = await readVerifiedScreenshotFile(shot.path, { maxBytes: REMOTE_TRANSFER_MAX_BYTES });
    if (verified.ok) allowed.set(shot.path, { sha256: verified.sha256, size: verified.size });
  }
}

async function sanitizeResultAndEnforceCaps(
  value: unknown,
  maxScreenshots: number,
  allowedScreenshotHashes: ReadonlyMap<string, VerifiedScreenshotDigest>,
): Promise<void> {
  const shotsToCheck: Record<string, unknown>[] = [];
  visitScreenshotObjects(
    value,
    (shot) => {
      delete shot.dataBase64;
      delete shot.transferBlob;
      shotsToCheck.push(shot);
    },
    {
      maxDepth: L.SCRIPT_MAX_RESULT_DEPTH,
      onDepthExceeded: () => {
        throw new ComputerError(
          "invalid_argument",
          `Computer script return value exceeds maximum nesting depth of ${L.SCRIPT_MAX_RESULT_DEPTH}.`,
          "Flatten deeply nested objects or arrays before returning.",
        );
      },
    },
  );

  let kept = 0;
  const verifiedCache = new Map<string, boolean>();
  for (const shot of shotsToCheck) {
    if (typeof shot.path !== "string" || shot.path.length === 0) continue;
    if (kept >= maxScreenshots) {
      delete shot.path;
      shot.hint = `Omitted screenshot file (max ${maxScreenshots} screenshots per run; keep only needed screenshots).`;
      continue;
    }
    const targetPath = shot.path;
    let intact = verifiedCache.get(targetPath);
    if (intact === undefined) {
      const expected = allowedScreenshotHashes.get(targetPath);
      const res = expected
        ? await readVerifiedScreenshotFile(targetPath, { maxBytes: REMOTE_TRANSFER_MAX_BYTES, expected })
        : { ok: false as const };
      intact = res.ok;
      verifiedCache.set(targetPath, intact);
    }
    if (!intact) delete shot.path;
    else kept += 1;
  }
}

async function fetchRecoverySnapshot(
  controller: ComputerScriptExecutor,
  actorKey: string,
  target: { app: string; windowId?: string; windowIndex?: number },
): Promise<Record<string, unknown> | undefined> {
  const snapAc = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const snap = await Promise.race([
      controller.execute(
        actorKey,
        {
          op: "observe",
          params: {
            app: target.app,
            ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
            ...(target.windowIndex !== undefined ? { windowIndex: target.windowIndex } : {}),
            noScreenshot: true,
            fullTree: true,
          },
        },
        { signal: snapAc.signal },
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          snapAc.abort();
          reject(new Error("recovery_timeout"));
        }, RECOVERY_SNAPSHOT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    if (!isPlainObject(snap)) return undefined;
    const tree = typeof snap.treeText === "string" ? snap.treeText : "";
    return {
      id: snap.id,
      window: snap.window,
      elementCount: snap.elementCount,
      treeText: tree.length > RECOVERY_SNAPSHOT_MAX_CHARS
        ? `${tree.slice(0, RECOVERY_SNAPSHOT_MAX_CHARS)}\n...(truncated)`
        : tree,
    };
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function normalizeHostError(err: unknown) {
  const rawCode = (err as { code?: unknown } | undefined)?.code;
  const code: ComputerErrorCode = isComputerError(err)
    ? err.code
    : (isComputerErrorCode(rawCode) ? rawCode : "accessibility_error");
  const message = err instanceof Error && err.message ? err.message : "Computer operation failed.";
  const rawHint = (err as { hint?: unknown } | undefined)?.hint;
  const hint = isComputerError(err) ? err.hint : (typeof rawHint === "string" ? rawHint : undefined);
  const details = isComputerError(err) ? err.details : undefined;
  return { code, message, ...(hint ? { hint } : {}), ...(details ? { details } : {}) };
}

type WorkerOutcome =
  | { ok: true; value: unknown }
  | {
      ok: false;
      code: ComputerErrorCode;
      message: string;
      hint?: string;
      rawDetails?: Record<string, unknown>;
      aborted?: boolean;
    };

interface ScriptRunState {
  startedAt: number;
  timeoutMs: number;
  actorKey: string;
  allowMutations: boolean;
  controller: ComputerScriptExecutor;
  protectedDirs?: TransferProtectedDirs;
  scriptAbort: AbortController;
  logs: string[];
  logBytes: number;
  trace: ComputerScriptTraceEntry[];
  stepsExecuted: number;
  sleepCalls: number;
  inFlightCalls: number;
  allowedScreenshotHashes: Map<string, VerifiedScreenshotDigest>;
  lastTarget?: { app: string; windowId?: string; windowIndex?: number };
}

async function runHostBridgeCall(
  state: ScriptRunState,
  method: string,
  arg: unknown,
  traceIndex: number,
): Promise<unknown> {
  const normalized = normalizeScriptCall(method, arg);
  state.trace[traceIndex]!.op = normalized.op;
  const isMutation = isComputerMutationOp(normalized.op) || isHostComputerMutationOp(normalized.op);
  if (!state.allowMutations && isMutation) {
    throw new ComputerError(
      "permission_denied",
      `Voucher lacks write capability required for computer operation "${normalized.op}".`,
    );
  }
  if (GUI_TARGET_OPS.has(method) && typeof normalized.params?.app === "string") {
    state.lastTarget = {
      app: normalized.params.app,
      ...(typeof normalized.params.windowId === "string" ? { windowId: normalized.params.windowId } : {}),
      ...(typeof normalized.params.windowIndex === "number" ? { windowIndex: normalized.params.windowIndex } : {}),
    };
  }
  const remainingMs = Math.max(100, state.startedAt + state.timeoutMs - Date.now());
  const callParams = normalized.params ? { ...normalized.params } : undefined;
  if (normalized.op === "shell" && callParams) {
    const reqT = typeof callParams.timeoutMs === "number" ? callParams.timeoutMs : 15_000;
    callParams.timeoutMs = Math.max(100, Math.min(Math.round(reqT), remainingMs));
  } else if (normalized.op === "wait" && callParams) {
    const reqT = typeof callParams.timeoutMs === "number" ? callParams.timeoutMs : 10_000;
    callParams.timeoutMs = Math.max(100, Math.min(reqT, remainingMs));
    callParams.signal = state.scriptAbort.signal;
  }
  const val = isHostComputerOp(normalized.op)
    ? await executeHostComputerOp(normalized.op, callParams, {
        signal: state.scriptAbort.signal,
        protectedDirs: state.protectedDirs,
      })
    : await state.controller.execute(
        state.actorKey,
        callParams !== undefined ? { op: normalized.op, params: callParams } : { op: normalized.op },
        { signal: state.scriptAbort.signal },
      );
  if (!isHostComputerOp(normalized.op)) await recordDriverScreenshotHashes(val, state.allowedScreenshotHashes);
  return val;
}

function runWorkerSession(code: string, state: ScriptRunState, signal?: AbortSignal): Promise<WorkerOutcome> {
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const slot = acquireScriptWorker();
  const runEpoch = poolEpoch;
  slot.runs += 1;
  const { worker } = slot;
  const runId = nextScriptRunId++;

  return new Promise<WorkerOutcome>((resolve) => {
    let settled = false;
    const replyErr = (callId: number, code: ComputerErrorCode, message: string) =>
      worker.postMessage({ kind: "res", runId, callId, ok: false, error: { code, message } });
    const finish = (res: WorkerOutcome, reusable: boolean) => {
      if (settled) return;
      settled = true;
      state.scriptAbort.abort();
      clearTimeout(hardTimer);
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      signal?.removeEventListener("abort", onAbort);
      worker.off("error", onError);
      worker.off("exit", onExit);
      worker.off("message", onMessage);
      releaseScriptWorker(slot, reusable && runEpoch === poolEpoch);
      resolve(res);
    };
    const onAbort = () =>
      finish({
        ok: false,
        code: "action_timeout",
        message: "Computer script cancelled because client disconnected.",
        aborted: true,
      }, false);
    signal?.addEventListener("abort", onAbort, { once: true });

    const hardTimer = setTimeout(() => {
      finish({
        ok: false,
        code: "action_timeout",
        message: `Computer script timed out after ${state.timeoutMs}ms.`,
        hint: "Inspect details.trace before retrying mutations so committed or inFlight actions are not replayed.",
      }, false);
    }, state.timeoutMs + 150);
    hardTimer.unref?.();

    const onError = (err: Error) =>
      finish({ ok: false, code: "accessibility_error", message: `Script worker crashed: ${err.message}` }, false);
    const onExit = (exitCode: number) =>
      finish(
        { ok: false, code: "accessibility_error", message: `Script worker exited unexpectedly (${exitCode}).` },
        false,
      );
    const onMessage = (msg: Record<string, unknown>) => {
      if (settled || !msg || msg.runId !== runId) return;
      if (msg.kind === "log" && typeof msg.line === "string") {
        const byteLen = Buffer.byteLength(msg.line, "utf8");
        if (state.logs.length < L.SCRIPT_MAX_LOGS && state.logBytes + byteLen <= L.SCRIPT_MAX_LOG_BYTES) {
          state.logs.push(msg.line);
          state.logBytes += byteLen;
        }
        return;
      }
      if (msg.kind === "sleep") {
        const callId = Number(msg.callId);
        if (state.sleepCalls >= L.SCRIPT_MAX_SLEEPS) {
          replyErr(callId, "action_timeout", `Max ${L.SCRIPT_MAX_SLEEPS} sleeps exceeded.`);
          return;
        }
        state.sleepCalls += 1;
        const remainingMs = Math.max(0, state.startedAt + state.timeoutMs - Date.now());
        const rawMs = typeof msg.ms === "number" && Number.isFinite(msg.ms) ? Math.max(0, Math.round(msg.ms)) : 0;
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          if (!settled) worker.postMessage({ kind: "res", runId, callId, ok: true, value: null });
        }, Math.min(rawMs, 30_000, remainingMs));
        timer.unref?.();
        activeTimers.add(timer);
        return;
      }
      if (msg.kind === "call") {
        const callId = Number(msg.callId);
        const method = String(msg.method ?? "");
        if (state.stepsExecuted >= L.SCRIPT_MAX_OPS) {
          replyErr(callId, "action_timeout", `Max ${L.SCRIPT_MAX_OPS} operations exceeded.`);
          return;
        }
        const stepNum = ++state.stepsExecuted;
        const callStart = Date.now();
        const traceIndex = state.trace.length;
        state.trace.push({ step: stepNum, op: method, ok: false, durationMs: 0, inFlight: true, committed: "unproven" });
        state.inFlightCalls += 1;
        void runHostBridgeCall(state, method, msg.arg, traceIndex).then(
          (val) => {
            state.inFlightCalls -= 1;
            if (settled) return;
            const entry: ComputerScriptTraceEntry = {
              step: stepNum,
              op: state.trace[traceIndex]!.op,
              ok: true,
              durationMs: Math.max(0, Date.now() - callStart),
              ...(isPlainObject(val) && typeof val.delivery === "string" ? { delivery: val.delivery } : {}),
              ...(isPlainObject(val) && typeof val.effect === "string" ? { effect: val.effect } : {}),
              ...(isPlainObject(val) && typeof val.committed === "string" ? { committed: val.committed } : {}),
            };
            state.trace[traceIndex] = entry;
            worker.postMessage({ kind: "res", runId, callId, ok: true, value: val });
          },
          (err) => {
            state.inFlightCalls -= 1;
            if (settled) return;
            const norm = normalizeHostError(err);
            state.trace[traceIndex] = {
              step: stepNum,
              op: state.trace[traceIndex]!.op,
              ok: false,
              durationMs: Math.max(0, Date.now() - callStart),
              errorCode: norm.code,
            };
            worker.postMessage({ kind: "res", runId, callId, ok: false, error: norm });
          },
        );
        return;
      }
      if (msg.kind === "done") {
        if (msg.ok === true) {
          if (state.inFlightCalls > 0) {
            finish({
              ok: false,
              code: "invalid_argument",
              message:
                `Computer script returned with ${state.inFlightCalls} in-flight c.* call(s); `
                + "await all c.* calls before returning.",
              hint: "Await every c.* promise before returning so operations complete deterministically.",
            }, false);
            return;
          }
          finish({ ok: true, value: msg.value }, msg.fatal !== true && msg.interrupted !== true);
          return;
        }
        const errPayload = isPlainObject(msg.error) ? msg.error : { message: String(msg.error ?? "Script failed") };
        const code: ComputerErrorCode = typeof errPayload.code === "string" && isComputerErrorCode(errPayload.code)
          ? errPayload.code
          : "invalid_argument";
        const message = typeof errPayload.message === "string" && errPayload.message.trim()
          ? errPayload.message
          : (typeof errPayload.name === "string" ? errPayload.name : "Computer script failed.");
        const isInterrupted = msg.interrupted === true;
        finish({
          ok: false,
          code: isInterrupted ? "action_timeout" : code,
          message: isInterrupted ? `Computer script timed out after ${state.timeoutMs}ms.` : message,
          hint: typeof errPayload.hint === "string" ? errPayload.hint : undefined,
          rawDetails: isPlainObject(errPayload.details) ? errPayload.details : undefined,
        }, false);
      }
    };

    worker.on("error", onError);
    worker.on("exit", onExit);
    worker.on("message", onMessage);
    worker.postMessage({ kind: "run", runId, code, timeoutMs: state.timeoutMs });
  });
}

export async function executeComputerScript(
  options: ExecuteComputerScriptOptions,
): Promise<ComputerScriptRunResult> {
  const isRemote = options.isRemote === true;
  const { code, timeoutMs } = validateComputerScriptInput(options.code, options.timeoutMs, isRemote);
  if (options.signal?.aborted) {
    throw new ComputerError("action_timeout", "Computer script cancelled because client disconnected.");
  }
  if (activeScriptWorkers >= MAX_CONCURRENT_SCRIPT_WORKERS) {
    throw new ComputerError(
      "helper_unavailable",
      `Too many concurrent computer scripts running (max ${MAX_CONCURRENT_SCRIPT_WORKERS}); retry shortly.`,
    );
  }

  activeScriptWorkers += 1;
  try {
    const state: ScriptRunState = {
      startedAt: Date.now(),
      timeoutMs,
      actorKey: options.actorKey,
      allowMutations: options.allowMutations,
      controller: options.controller,
      protectedDirs: options.protectedDirs,
      scriptAbort: new AbortController(),
      logs: [],
      logBytes: 0,
      trace: [],
      stepsExecuted: 0,
      sleepCalls: 0,
      inFlightCalls: 0,
      allowedScreenshotHashes: new Map(),
    };
    const outcome = await runWorkerSession(code, state, options.signal);

    if (!outcome.ok) {
      const skipRecovery = outcome.aborted === true
        || outcome.code === "screen_locked"
        || (isRemote && outcome.code === "action_timeout");
      const latestSnapshot = state.lastTarget && !skipRecovery
        ? await fetchRecoverySnapshot(options.controller, options.actorKey, state.lastTarget)
        : undefined;
      let safeRawDetails: Record<string, unknown> = {};
      if (outcome.rawDetails) {
        try {
          await sanitizeResultAndEnforceCaps(outcome.rawDetails, 0, new Map());
          if (Buffer.byteLength(JSON.stringify(outcome.rawDetails), "utf8") <= L.SCRIPT_MAX_ERROR_DETAILS_BYTES) {
            safeRawDetails = outcome.rawDetails;
          }
        } catch {}
      }
      const safeMessage = outcome.message.length > L.SCRIPT_MAX_ERROR_MESSAGE_CHARS
        ? `${outcome.message.slice(0, L.SCRIPT_MAX_ERROR_MESSAGE_CHARS)}...(truncated)`
        : outcome.message;
      const safeHint = outcome.hint && outcome.hint.length > L.SCRIPT_MAX_ERROR_HINT_CHARS
        ? `${outcome.hint.slice(0, L.SCRIPT_MAX_ERROR_HINT_CHARS)}...(truncated)`
        : outcome.hint;
      throw new ComputerError(outcome.code, safeMessage, safeHint, {
        ...safeRawDetails,
        stepsExecuted: state.stepsExecuted,
        elapsedMs: Math.max(0, Date.now() - state.startedAt),
        trace: state.trace,
        ...(state.logs.length > 0 ? { logs: state.logs } : {}),
        ...(latestSnapshot ? { latestSnapshot } : {}),
      });
    }

    await sanitizeResultAndEnforceCaps(outcome.value, L.SCRIPT_MAX_SCREENSHOTS, state.allowedScreenshotHashes);
    const finalPayload: ComputerScriptRunResult = {
      result: outcome.value ?? null,
      logs: state.logs,
      stepsExecuted: state.stepsExecuted,
      elapsedMs: Math.max(0, Date.now() - state.startedAt),
      trace: state.trace,
    };
    const serializedBytes = Buffer.byteLength(JSON.stringify(finalPayload), "utf8");
    if (serializedBytes > L.SCRIPT_MAX_RESULT_BYTES) {
      throw new ComputerError(
        "invalid_argument",
        `Computer script return value (${serializedBytes} bytes) exceeds ${L.SCRIPT_MAX_RESULT_BYTES} byte limit.`,
        "Return only the concise fields/tokens you need instead of full raw trees or large buffers.",
        { stepsExecuted: state.stepsExecuted, trace: state.trace },
      );
    }
    verifiedScreenshotHashesByResult.set(finalPayload, state.allowedScreenshotHashes);
    return finalPayload;
  } finally {
    activeScriptWorkers -= 1;
  }
}
