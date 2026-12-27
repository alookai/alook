import * as fs from "node:fs";
import { Worker } from "node:worker_threads";
import {
  ComputerError,
  isComputerError,
  isComputerErrorCode,
  isComputerMutationOp,
  isKnownComputerOp,
  type ComputerErrorCode,
} from "@alook/computer-driver";
import { resolveQuickJsAssetPaths } from "../pii/evaluator.js";
import {
  executeHostComputerOp,
  isHostComputerMutationOp,
  isHostComputerOp,
} from "./computer-host-ops.js";
import { sha256Hex } from "./remote-transfer.js";

export const LOCAL_SCRIPT_DEFAULT_TIMEOUT_MS = 30_000;
export const LOCAL_SCRIPT_MAX_TIMEOUT_MS = 90_000;
export const REMOTE_SCRIPT_DEFAULT_TIMEOUT_MS = 20_000;
export const REMOTE_SCRIPT_MAX_TIMEOUT_MS = 25_000;
export const SCRIPT_MAX_CODE_BYTES = 128 * 1024;
export const SCRIPT_MAX_OPS = 60;
const SCRIPT_MAX_SLEEPS = 32;
export const SCRIPT_MAX_RESULT_BYTES = 256 * 1024;
export const SCRIPT_MAX_SCREENSHOTS = 2;
const SCRIPT_MAX_RESULT_DEPTH = 20;
const SCRIPT_MAX_ERROR_DETAILS_BYTES = 32 * 1024;
const SCRIPT_MAX_ERROR_MESSAGE_CHARS = 4_096;
const SCRIPT_MAX_ERROR_HINT_CHARS = 1_024;
const SCRIPT_MAX_LOGS = 64;

const verifiedScreenshotHashesByResult = new WeakMap<object, ReadonlyMap<string, string>>();

export function getVerifiedScreenshotHashes(result: unknown): ReadonlyMap<string, string> | undefined {
  return result && typeof result === "object" ? verifiedScreenshotHashesByResult.get(result) : undefined;
}
const SCRIPT_MAX_LOG_BYTES = 16 * 1024;
const RECOVERY_SNAPSHOT_MAX_CHARS = 4_096;
const RECOVERY_SNAPSHOT_TIMEOUT_MS = 1_500;
const QUICKJS_MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const QUICKJS_MAX_STACK_BYTES = 1024 * 1024;

export interface ComputerScriptTraceEntry {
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
  execute(actorKey: string, command: { op: string; params?: unknown }): Promise<unknown>;
}

export interface ExecuteComputerScriptOptions {
  code: string;
  timeoutMs?: number;
  isRemote?: boolean;
  actorKey: string;
  allowMutations: boolean;
  controller: ComputerScriptExecutor;
  signal?: AbortSignal;
}

const SCRIPT_API_METHODS = [
  "status", "capabilities", "permissions", "listApps", "launchApp", "listWindows",
  "observe", "wait", "click", "setValue", "typeText", "key", "scroll",
  "hover", "drag", "windowAction", "readClipboard", "writeClipboard", "captureDisplay",
  "hostInfo", "shell", "readFile", "writeFile", "listDir", "stat",
] as const;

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function validateComputerScriptInput(
  rawCode: unknown,
  rawTimeoutMs: unknown,
  isRemote: boolean,
): { code: string; timeoutMs: number } {
  if (typeof rawCode !== "string" || !rawCode.trim()) {
    throw new ComputerError("invalid_argument", 'computer run: "params.code" must be a non-empty JavaScript string.');
  }
  if (Buffer.byteLength(rawCode, "utf8") > SCRIPT_MAX_CODE_BYTES) {
    throw new ComputerError("invalid_argument", `computer run: code exceeds ${SCRIPT_MAX_CODE_BYTES} byte limit.`);
  }
  const maxTimeout = isRemote ? REMOTE_SCRIPT_MAX_TIMEOUT_MS : LOCAL_SCRIPT_MAX_TIMEOUT_MS;
  const timeoutMs = rawTimeoutMs ?? (isRemote ? REMOTE_SCRIPT_DEFAULT_TIMEOUT_MS : LOCAL_SCRIPT_DEFAULT_TIMEOUT_MS);
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > maxTimeout) {
    throw new ComputerError(
      "invalid_argument",
      `computer run: timeoutMs must be an integer between 500 and ${maxTimeout}${isRemote ? " (remote tunnel limit)" : ""}.`,
    );
  }
  return { code: rawCode, timeoutMs };
}

function normalizeScriptCall(
  method: string,
  rawArg: unknown,
): { op: string; params?: Record<string, unknown> } {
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

  const op = method === "key"
    ? (typeof params?.key === "string" && params.key.includes("+") ? "hotkey" : "pressKey")
    : method;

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
      "Use `alook computer pull <remote> <local>` or `alook computer push <local> <remote>` for cross-machine file transfer.",
    );
  }
  return params !== undefined ? { op, params } : { op };
}

async function recordDriverScreenshotHashes(value: unknown, allowed: Map<string, string>): Promise<void> {
  if (!isPlainObject(value)) return;
  const recordOne = async (shot: unknown): Promise<void> => {
    if (!isPlainObject(shot) || typeof shot.path !== "string" || !shot.path) return;
    try {
      const st = await fs.promises.lstat(shot.path);
      if (!st.isFile() || st.isSymbolicLink()) return;
      const bytes = await fs.promises.readFile(shot.path);
      allowed.set(shot.path, sha256Hex(bytes));
    } catch {
      // Unreadable or non-existent screenshot file is not whitelisted.
    }
  };
  await recordOne(value.screenshot);
  if (isPlainObject(value.snapshot)) await recordOne(value.snapshot.screenshot);
}

function sanitizeResultAndEnforceCaps(
  value: unknown,
  maxScreenshots: number,
  allowedScreenshotHashes: ReadonlyMap<string, string>,
): void {
  let seen = 0;
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > SCRIPT_MAX_RESULT_DEPTH) {
      throw new ComputerError(
        "invalid_argument",
        `Computer script return value exceeds maximum nesting depth of ${SCRIPT_MAX_RESULT_DEPTH}.`,
        "Flatten deeply nested objects or arrays before returning.",
      );
    }
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }
    const obj = node as Record<string, unknown>;
    if (isPlainObject(obj.screenshot)) {
      const shot = obj.screenshot;
      delete shot.dataBase64;
      delete shot.transferBlob;
      if (typeof shot.path === "string" && shot.path.length > 0) {
        const expectedSha = allowedScreenshotHashes.get(shot.path);
        let intact = false;
        if (expectedSha) {
          try {
            const st = fs.lstatSync(shot.path);
            if (st.isFile() && !st.isSymbolicLink()) {
              intact = sha256Hex(fs.readFileSync(shot.path)) === expectedSha;
            }
          } catch {}
        }
        if (!intact) {
          delete shot.path;
        } else {
          seen += 1;
          if (seen > maxScreenshots) {
            delete shot.path;
            shot.hint = `Omitted screenshot file (max ${maxScreenshots} screenshots per run; keep only needed screenshots in return value).`;
          }
        }
      }
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === "object") {
        stack.push({ node: v, depth: depth + 1 });
      }
    }
  }
}

const GUEST_HELPERS = `
const __TREE_LINE_RE = /^(\\d+)\\s+(\\S+)(.*)$/;
const __DISABLED_RE = /\\[disabled\\]|\\bdisabled=true\\b/i;
function __parseTree(snapOrText) {
  const id = snapOrText && typeof snapOrText === "object" && typeof snapOrText.id === "string" ? snapOrText.id : undefined;
  const text = typeof snapOrText === "string"
    ? snapOrText
    : (snapOrText && typeof snapOrText === "object" ? (snapOrText.treeText ?? snapOrText.treeDiff ?? "") : "");
  if (!text) return [];
  const out = [];
  for (const raw of String(text).replace(/\\r\\n?/g, "\\n").split("\\n")) {
    if (!raw) continue;
    let body = raw;
    if (body.startsWith("+ ") || body.startsWith("~ ")) body = body.slice(2);
    let depth = 0;
    while (depth < body.length && body[depth] === "\\t") depth += 1;
    const m = __TREE_LINE_RE.exec(body.slice(depth));
    if (!m) continue;
    const index = Number.parseInt(m[1], 10);
    out.push({ index, token: id ? id + ":" + index : String(index), role: m[2], raw: body, disabled: __DISABLED_RE.test(body) });
  }
  return out;
}
function __matches(el, q) {
  if (typeof q === "string") return el.raw.toLowerCase().includes(q.toLowerCase());
  if (!q || typeof q !== "object") return false;
  if (q.role && el.role.toLowerCase() !== String(q.role).toLowerCase()) return false;
  if (q.text && !el.raw.toLowerCase().includes(String(q.text).toLowerCase())) return false;
  if (q.enabled === true && el.disabled) return false;
  if (q.enabled === false && !el.disabled) return false;
  return true;
}
c.findAll = (snapOrText, q) => __parseTree(snapOrText).filter((el) => __matches(el, q));
c.find = (snapOrText, q) => __parseTree(snapOrText).find((el) => __matches(el, q)) ?? null;
`;

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { pathToFileURL } = require("node:url");

async function loadMod(p) {
  try { return require(p); } catch { return await import(pathToFileURL(p).href); }
}

(async () => {
  const core = await loadMod(workerData.corePath);
  const variant = await loadMod(workerData.variantPath);
  const QuickJS = await core.newQuickJSWASMModuleFromVariant(variant.default ?? variant);
  const rt = QuickJS.newRuntime();
  rt.setMemoryLimit(workerData.memoryLimit);
  rt.setMaxStackSize(workerData.maxStackBytes);
  const deadline = Date.now() + workerData.timeoutMs;
  rt.setInterruptHandler(() => Date.now() > deadline);
  const vm = rt.newContext();
  const jsonGlobal = vm.getProp(vm.global, "JSON");
  const jsonParse = vm.getProp(jsonGlobal, "parse");

  const pending = new Map();
  let nextCallId = 1;

  function toGuest(val) {
    const strH = vm.newString(JSON.stringify(val === undefined ? null : val));
    try {
      return vm.unwrapResult(vm.callFunction(jsonParse, jsonGlobal, strH));
    } finally {
      strH.dispose();
    }
  }

  function safeDumpError(h) {
    try {
      const raw = vm.dump(h);
      if (raw && typeof raw === "object") {
        const out = {};
        for (const k of ["name", "code", "message", "hint", "details"]) {
          if (raw[k] !== undefined) out[k] = raw[k];
        }
        return JSON.parse(JSON.stringify(out));
      }
      return { message: String(raw) };
    } catch {
      return { message: "Script threw an unserializable error." };
    }
  }

  function drainJobs() {
    while (true) {
      const res = vm.runtime.executePendingJobs();
      if (res.error) {
        const dumped = safeDumpError(res.error);
        res.error.dispose();
        parentPort.postMessage({ kind: "done", ok: false, error: dumped });
        return;
      }
      if (res.value === 0) return;
    }
  }

  parentPort.on("message", (msg) => {
    try {
      if (!msg || msg.kind !== "res") return;
      const entry = pending.get(msg.callId);
      if (!entry) return;
      pending.delete(msg.callId);
      if (msg.ok) {
        const h = toGuest(msg.value);
        entry.resolve(h);
        h.dispose();
      } else {
        const errObj = vm.newError(String(msg.error?.message || "Computer operation failed"));
        for (const k of ["code", "hint"]) {
          if (msg.error?.[k]) {
            const sh = vm.newString(String(msg.error[k]));
            vm.setProp(errObj, k, sh);
            sh.dispose();
          }
        }
        if (msg.error?.details) {
          const dh = toGuest(msg.error.details);
          vm.setProp(errObj, "details", dh);
          dh.dispose();
        }
        entry.reject(errObj);
        errObj.dispose();
      }
      entry.dispose();
      drainJobs();
    } catch (err) {
      parentPort.postMessage({ kind: "done", ok: false, error: { message: err?.message || String(err) } });
    }
  });

  const cObj = vm.newObject();
  const bindHost = (name, kind) => {
    const fn = vm.newFunction(name, (argHandle) => {
      const arg = argHandle ? vm.dump(argHandle) : undefined;
      const deferred = vm.newPromise();
      const callId = nextCallId++;
      pending.set(callId, deferred);
      parentPort.postMessage(kind === "sleep" ? { kind, callId, ms: arg } : { kind, callId, method: name, arg });
      return deferred.handle;
    });
    vm.setProp(cObj, name, fn);
    fn.dispose();
  };
  for (const method of workerData.methods) bindHost(method, "call");
  bindHost("sleep", "sleep");
  vm.setProp(vm.global, "c", cObj);
  cObj.dispose();

  const consoleObj = vm.newObject();
  const logFn = vm.newFunction("log", (...args) => {
    const line = args.map((a) => {
      const v = vm.dump(a);
      return typeof v === "string" ? v : JSON.stringify(v);
    }).join(" ");
    parentPort.postMessage({ kind: "log", line });
  });
  for (const lvl of ["log", "info", "warn", "error"]) vm.setProp(consoleObj, lvl, logFn);
  vm.setProp(vm.global, "console", consoleObj);
  logFn.dispose();
  consoleObj.dispose();

  vm.unwrapResult(vm.evalCode(workerData.guestHelpers, "helpers.js")).dispose();

  const evalRes = vm.evalCode("(async () => {\\n" + workerData.code + "\\n})()", "script.js");
  if (evalRes.error) {
    const dumped = safeDumpError(evalRes.error);
    evalRes.error.dispose();
    parentPort.postMessage({ kind: "done", ok: false, error: dumped });
    return;
  }
  const pHandle = evalRes.value;
  const onOk = vm.newFunction("onOk", (v) => {
    try {
      const dumped = vm.dump(v);
      parentPort.postMessage({ kind: "done", ok: true, value: dumped === undefined ? null : JSON.parse(JSON.stringify(dumped)) });
    } catch (err) {
      parentPort.postMessage({
        kind: "done",
        ok: false,
        error: { code: "invalid_argument", message: "Script return value must be JSON-serializable: " + (err?.message || String(err)) },
      });
    }
  });
  const onErr = vm.newFunction("onErr", (e) => {
    parentPort.postMessage({ kind: "done", ok: false, error: safeDumpError(e) });
  });
  const thenFn = vm.getProp(pHandle, "then");
  vm.unwrapResult(vm.callFunction(thenFn, pHandle, onOk, onErr)).dispose();
  thenFn.dispose(); onOk.dispose(); onErr.dispose(); pHandle.dispose();
  drainJobs();
})().catch((err) => {
  parentPort.postMessage({ kind: "done", ok: false, error: { message: err?.message || String(err) } });
});
`;

async function fetchRecoverySnapshot(
  controller: ComputerScriptExecutor,
  actorKey: string,
  target: { app: string; windowId?: string; windowIndex?: number },
): Promise<Record<string, unknown> | undefined> {
  try {
    const snap = await Promise.race([
      controller.execute(actorKey, {
        op: "observe",
        params: {
          app: target.app,
          ...(target.windowId !== undefined ? { windowId: target.windowId } : {}),
          ...(target.windowIndex !== undefined ? { windowIndex: target.windowIndex } : {}),
          noScreenshot: true,
          fullTree: true,
        },
      }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("recovery_timeout")), RECOVERY_SNAPSHOT_TIMEOUT_MS).unref();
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
  }
}

export async function executeComputerScript(
  options: ExecuteComputerScriptOptions,
): Promise<ComputerScriptRunResult> {
  const { actorKey, allowMutations, controller, signal } = options;
  const { code, timeoutMs } = validateComputerScriptInput(
    options.code,
    options.timeoutMs,
    options.isRemote === true,
  );

  const { corePath, variantPath } = resolveQuickJsAssetPaths();
  const startedAt = Date.now();
  const logs: string[] = [];
  let logBytes = 0;
  const trace: ComputerScriptTraceEntry[] = [];
  let stepsExecuted = 0;
  let sleepCalls = 0;
  let inFlightCalls = 0;
  const allowedScreenshotHashes = new Map<string, string>();
  let lastTarget: { app: string; windowId?: string; windowIndex?: number } | undefined;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const scriptAbort = new AbortController();

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      corePath,
      variantPath,
      guestHelpers: GUEST_HELPERS,
      code,
      timeoutMs,
      memoryLimit: QUICKJS_MEMORY_LIMIT_BYTES,
      maxStackBytes: QUICKJS_MAX_STACK_BYTES,
      methods: [...SCRIPT_API_METHODS],
    },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
  });

  type WorkerOutcome =
    | { ok: true; value: unknown }
    | { ok: false; code: ComputerErrorCode; message: string; hint?: string; rawDetails?: Record<string, unknown>; aborted?: boolean };

  const outcome = await new Promise<WorkerOutcome>((resolve) => {
    let settled = false;
    const finish = (res: WorkerOutcome) => {
      if (settled) return;
      settled = true;
      scriptAbort.abort();
      clearTimeout(hardTimer);
      for (const t of activeTimers) clearTimeout(t);
      activeTimers.clear();
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => undefined);
      resolve(res);
    };

    const onAbort = () => {
      finish({ ok: false, code: "action_timeout", message: "Computer script cancelled because client disconnected.", aborted: true });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const hardTimer = setTimeout(() => {
      finish({
        ok: false,
        code: "action_timeout",
        message: `Computer script timed out after ${timeoutMs}ms.`,
        hint: "Inspect details.trace before retrying mutations so committed or inFlight actions are not replayed.",
      });
    }, timeoutMs + 150);
    hardTimer.unref?.();

    worker.on("error", (err) => {
      const isInterrupted = /interrupted/i.test(err.message);
      finish({
        ok: false,
        code: isInterrupted ? "action_timeout" : "accessibility_error",
        message: isInterrupted ? `Computer script timed out after ${timeoutMs}ms.` : `Script worker crashed: ${err.message}`,
      });
    });
    worker.on("exit", (exitCode) => {
      if (!settled) finish({ ok: false, code: "accessibility_error", message: `Script worker exited unexpectedly (${exitCode}).` });
    });

    worker.on("message", (msg: Record<string, unknown>) => {
      if (settled || !msg) return;
      if (msg.kind === "log" && typeof msg.line === "string") {
        const b = Buffer.byteLength(msg.line, "utf8");
        if (logs.length < SCRIPT_MAX_LOGS && logBytes + b <= SCRIPT_MAX_LOG_BYTES) {
          logs.push(msg.line);
          logBytes += b;
        }
        return;
      }
      if (msg.kind === "sleep") {
        const callId = Number(msg.callId);
        if (sleepCalls >= SCRIPT_MAX_SLEEPS) {
          worker.postMessage({
            kind: "res",
            callId,
            ok: false,
            error: {
              code: "action_timeout",
              message: `Computer script exceeded max ${SCRIPT_MAX_SLEEPS} sleep() calls per run.`,
            },
          });
          return;
        }
        sleepCalls += 1;
        const remainingMs = Math.max(0, startedAt + timeoutMs - Date.now());
        const rawMs = typeof msg.ms === "number" && Number.isFinite(msg.ms) ? Math.max(0, Math.round(msg.ms)) : 0;
        const ms = Math.min(rawMs, 30_000, remainingMs);
        const t = setTimeout(() => {
          activeTimers.delete(t);
          if (!settled) worker.postMessage({ kind: "res", callId, ok: true, value: null });
        }, ms);
        t.unref?.();
        activeTimers.add(t);
        return;
      }
      if (msg.kind === "call") {
        const callId = Number(msg.callId);
        const method = String(msg.method ?? "");
        if (stepsExecuted >= SCRIPT_MAX_OPS) {
          worker.postMessage({
            kind: "res",
            callId,
            ok: false,
            error: {
              code: "action_timeout",
              message: `Computer script exceeded max ${SCRIPT_MAX_OPS} operations per run.`,
            },
          });
          return;
        }
        const stepNum = ++stepsExecuted;
        const callStart = Date.now();
        const traceIndex = trace.length;
        trace.push({ step: stepNum, op: method, ok: false, durationMs: 0, inFlight: true, committed: "unproven" });
        inFlightCalls += 1;

        void (async () => {
          const normalized = normalizeScriptCall(method, msg.arg);
          trace[traceIndex]!.op = normalized.op;
          const isMutation = isComputerMutationOp(normalized.op) || isHostComputerMutationOp(normalized.op);
          if (!allowMutations && isMutation) {
            throw new ComputerError(
              "permission_denied",
              `Voucher lacks write capability required for computer operation "${normalized.op}".`,
            );
          }
          if (GUI_TARGET_OPS.has(method) && typeof normalized.params?.app === "string") {
            lastTarget = {
              app: normalized.params.app,
              ...(typeof normalized.params.windowId === "string" ? { windowId: normalized.params.windowId } : {}),
              ...(typeof normalized.params.windowIndex === "number" ? { windowIndex: normalized.params.windowIndex } : {}),
            };
          }
          const remainingMs = Math.max(100, startedAt + timeoutMs - Date.now());
          const callParams = normalized.params ? { ...normalized.params } : undefined;
          if (normalized.op === "shell" && callParams) {
            const reqT = typeof callParams.timeoutMs === "number" ? callParams.timeoutMs : 15_000;
            callParams.timeoutMs = Math.max(100, Math.min(Math.round(reqT), remainingMs));
          } else if (normalized.op === "wait" && callParams) {
            const reqT = typeof callParams.timeoutMs === "number" ? callParams.timeoutMs : 10_000;
            callParams.timeoutMs = Math.max(100, Math.min(reqT, remainingMs));
            callParams.signal = scriptAbort.signal;
          }
          const val = isHostComputerOp(normalized.op)
            ? await executeHostComputerOp(normalized.op, callParams, { signal: scriptAbort.signal })
            : await controller.execute(actorKey, callParams !== undefined ? { op: normalized.op, params: callParams } : { op: normalized.op });
          if (!isHostComputerOp(normalized.op)) {
            await recordDriverScreenshotHashes(val, allowedScreenshotHashes);
          }
          inFlightCalls -= 1;
          if (settled) return;
          const doneEntry: ComputerScriptTraceEntry = {
            step: stepNum,
            op: normalized.op,
            ok: true,
            durationMs: Math.max(0, Date.now() - callStart),
          };
          if (isPlainObject(val)) {
            if (typeof val.delivery === "string") doneEntry.delivery = val.delivery;
            if (typeof val.effect === "string") doneEntry.effect = val.effect;
            if (typeof val.committed === "string") doneEntry.committed = val.committed;
          }
          trace[traceIndex] = doneEntry;
          worker.postMessage({ kind: "res", callId, ok: true, value: val });
        })().catch((err) => {
          inFlightCalls -= 1;
          if (settled) return;
          const rawCode = (err as { code?: unknown } | undefined)?.code;
          const code: ComputerErrorCode = isComputerError(err)
            ? err.code
            : (isComputerErrorCode(rawCode) ? rawCode : "accessibility_error");
          const message = err instanceof Error && err.message ? err.message : "Computer operation failed.";
          const rawHint = (err as { hint?: unknown } | undefined)?.hint;
          const hint = isComputerError(err) ? err.hint : (typeof rawHint === "string" ? rawHint : undefined);
          const details = isComputerError(err) ? err.details : undefined;
          trace[traceIndex] = {
            step: stepNum,
            op: trace[traceIndex]!.op,
            ok: false,
            durationMs: Math.max(0, Date.now() - callStart),
            errorCode: code,
          };
          worker.postMessage({
            kind: "res",
            callId,
            ok: false,
            error: { code, message, ...(hint ? { hint } : {}), ...(details ? { details } : {}) },
          });
        });
        return;
      }
      if (msg.kind === "done") {
        if (msg.ok === true) {
          if (inFlightCalls > 0) {
            finish({
              ok: false,
              code: "invalid_argument",
              message: `Computer script returned while ${inFlightCalls} c.* call(s) were still in flight; await all c.* calls before returning.`,
              hint: "Await every c.* promise before returning so operations complete deterministically.",
            });
            return;
          }
          finish({ ok: true, value: msg.value });
        } else {
          const e = isPlainObject(msg.error) ? msg.error : { message: String(msg.error ?? "Script failed") };
          const code: ComputerErrorCode = typeof e.code === "string" && isComputerErrorCode(e.code)
            ? e.code
            : "accessibility_error";
          const message = typeof e.message === "string" && e.message.trim()
            ? e.message
            : (typeof e.name === "string" ? e.name : "Computer script failed.");
          const isInterrupted = /interrupted/i.test(message);
          finish({
            ok: false,
            code: isInterrupted ? "action_timeout" : code,
            message: isInterrupted ? `Computer script timed out after ${timeoutMs}ms.` : message,
            hint: typeof e.hint === "string" ? e.hint : undefined,
            rawDetails: isPlainObject(e.details) ? e.details : undefined,
          });
        }
      }
    });
  });

  if (!outcome.ok) {
    const latestSnapshot = lastTarget && !outcome.aborted
      ? await fetchRecoverySnapshot(controller, actorKey, lastTarget)
      : undefined;
    let safeRawDetails: Record<string, unknown> = {};
    if (outcome.rawDetails) {
      try {
        sanitizeResultAndEnforceCaps(outcome.rawDetails, 0, new Map());
        if (Buffer.byteLength(JSON.stringify(outcome.rawDetails), "utf8") <= SCRIPT_MAX_ERROR_DETAILS_BYTES) {
          safeRawDetails = outcome.rawDetails;
        }
      } catch {}
    }
    const safeMessage = outcome.message.length > SCRIPT_MAX_ERROR_MESSAGE_CHARS
      ? `${outcome.message.slice(0, SCRIPT_MAX_ERROR_MESSAGE_CHARS)}...(truncated)`
      : outcome.message;
    const safeHint = outcome.hint && outcome.hint.length > SCRIPT_MAX_ERROR_HINT_CHARS
      ? `${outcome.hint.slice(0, SCRIPT_MAX_ERROR_HINT_CHARS)}...(truncated)`
      : outcome.hint;
    throw new ComputerError(outcome.code, safeMessage, safeHint, {
      ...safeRawDetails,
      stepsExecuted,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      trace,
      ...(logs.length > 0 ? { logs } : {}),
      ...(latestSnapshot ? { latestSnapshot } : {}),
    });
  }

  sanitizeResultAndEnforceCaps(outcome.value, SCRIPT_MAX_SCREENSHOTS, allowedScreenshotHashes);
  const finalPayload: ComputerScriptRunResult = {
    result: outcome.value ?? null,
    logs,
    stepsExecuted,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    trace,
  };
  const serializedBytes = Buffer.byteLength(JSON.stringify(finalPayload), "utf8");
  if (serializedBytes > SCRIPT_MAX_RESULT_BYTES) {
    throw new ComputerError(
      "invalid_argument",
      `Computer script return value (${serializedBytes} bytes) exceeds ${SCRIPT_MAX_RESULT_BYTES} byte limit.`,
      "Return only the concise fields/tokens you need instead of full raw trees or large buffers.",
      { stepsExecuted, trace },
    );
  }
  verifiedScreenshotHashesByResult.set(finalPayload, allowedScreenshotHashes);
  return finalPayload;
}

export function describeComputerCodeActSchema(): {
  version: 2;
  limits: {
    localMaxTimeoutMs: number;
    remoteMaxTimeoutMs: number;
    maxOpsPerRun: number;
    maxResultBytes: number;
    maxReturnedScreenshots: number;
  };
  dts: string;
} {
  const dts = [
    "// Run async JS: alook computer run [--machine <cm_id>] [--timeout <ms>] (--stdin | --code <js>)",
    "// Binary <=25MiB: alook computer pull <remote> <local> | push <local> <remote>",
    "type App = { app: string; windowId?: string; windowIndex?: number };",
    "type Act = App & { restoreWindow?: boolean; fullTree?: boolean; noScreenshot?: boolean; settleMs?: number };",
    "type El = { elementToken?: string; elementIndex?: number; snapshotId?: string };",
    "type XY = { x?: number; y?: number; captureId?: string; coordSpace?: 'screenshot' | 'screen' }; // captureId maps screenshot px -> screen",
    "type Ax = 'press' | 'showMenu' | 'confirm' | 'increment' | 'decrement' | 'pick' | 'cancel' | 'scrollToVisible';",
    "type Match = { index: number; token: string; role: string; raw: string; disabled: boolean };",
    "type Snap = { id: string; app: any; window: any; treeText?: string; treeDiff?: string; elementCount: number; screenshot?: { captureId?: string; path?: string; width?: number; height?: number; scale?: number } };",
    "type Res = { action: string; effect: string; delivery: string; committed?: string; verified?: boolean; snapshot: Snap };",
    "declare const c: {",
    "  // GUI (auto AXScrollToVisible + semantic AX first; errors attach details.trace & details.latestSnapshot)",
    "  status(): Promise<any>; capabilities(): Promise<any>; permissions(): Promise<any[]>; listApps(): Promise<any[]>;",
    "  launchApp(p: string | { app: string; activate?: boolean }): Promise<any>; listWindows(p: string | { app: string }): Promise<any[]>;",
    "  observe(p: string | (Act & { query?: string; maxElements?: number; elementIndex?: number; textOnly?: boolean; screenshotMaxEdge?: number; screenshotFormat?: 'png' | 'jpeg'; annotate?: boolean })): Promise<Snap>;",
    "  wait(p: App & { text?: string; enabled?: number | string; windowTitle?: string; timeoutMs?: number; pollIntervalMs?: number; stableSamples?: number }): Promise<{ matched: true; elapsedMs: number; snapshot: Snap }>;",
    "  captureDisplay(p?: { displayIndex?: number; format?: 'png' | 'jpeg'; maxEdge?: number; scale?: number }): Promise<any>;",
    "  click(p: Act & El & XY & { button?: 'left' | 'right' | 'middle'; clicks?: number; axAction?: Ax }): Promise<Res>;",
    "  setValue(p: Act & El & { value: string }): Promise<Res>; typeText(p: Act & El & { text: string }): Promise<Res>;",
    "  key(p: Act & { key: string; allowSystemShortcut?: boolean }): Promise<Res>; // 'Enter', 'cmd+s'",
    "  scroll(p: Act & El & XY & { direction: 'up' | 'down' | 'left' | 'right'; amount?: number }): Promise<Res>;",
    "  hover(p: Act & El & XY & { waitMs?: number }): Promise<Res>;",
    "  drag(p: Act & { fromElementToken?: string; fromX?: number; fromY?: number; toElementToken?: string; toX?: number; toY?: number; captureId?: string; coordSpace?: 'screenshot' | 'screen'; button?: 'left' | 'right'; steps?: number; durationMs?: number }): Promise<Res>;",
    "  windowAction(p: App & { action: 'move' | 'resize' | 'minimize' | 'maximize' | 'restore' | 'close'; x?: number; y?: number; width?: number; height?: number; allowClose?: boolean }): Promise<Res>;",
    "  readClipboard(p?: { maxChars?: number }): Promise<{ ok: true; text: string; length: number; truncated: boolean; empty: boolean }>;",
    "  writeClipboard(p: string | { text: string }): Promise<{ ok: true; length: number }>;",
    "  // Host (target machine)",
    "  hostInfo(): Promise<any>; shell(p: string | { command: string; cwd?: string; timeoutMs?: number; maxOutputBytes?: number }): Promise<any>;",
    "  readFile(p: string | { path: string; offsetBytes?: number; maxBytes?: number }): Promise<any>;",
    "  writeFile(p: { path: string; content: string; mkdirp?: boolean }): Promise<any>;",
    "  listDir(p?: string | { path?: string; maxEntries?: number }): Promise<any>; stat(p: string | { path: string }): Promise<any>;",
    "  // Helpers (pure JS)",
    "  find(s: Snap | string, q: string | { role?: string; text?: string; enabled?: boolean }): Match | null;",
    "  findAll(s: Snap | string, q: string | { role?: string; text?: string; enabled?: boolean }): Match[];",
    "  sleep(ms: number): Promise<void>;",
    "};",
  ].join("\n");

  return {
    version: 2,
    limits: {
      localMaxTimeoutMs: LOCAL_SCRIPT_MAX_TIMEOUT_MS,
      remoteMaxTimeoutMs: REMOTE_SCRIPT_MAX_TIMEOUT_MS,
      maxOpsPerRun: SCRIPT_MAX_OPS,
      maxResultBytes: SCRIPT_MAX_RESULT_BYTES,
      maxReturnedScreenshots: SCRIPT_MAX_SCREENSHOTS,
    },
    dts,
  };
}
