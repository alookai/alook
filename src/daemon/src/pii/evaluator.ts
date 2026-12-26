import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { PII_SOURCE_MAX_BYTES } from "@alook/shared";
import { resolveNativeBuiltin, transpilePiiSource, type NativeBuiltinFn } from "./native-builtins.js";

export class PiiError extends Error {
  readonly hint?: string;
  readonly pluginName?: string;
  readonly triggeredFilters?: readonly { id: string; name: string }[];

  constructor(
    readonly code: string,
    readonly pluginId?: string,
    details?: {
      message?: string;
      hint?: string;
      pluginName?: string;
      triggeredFilters?: readonly { id: string; name: string }[];
    },
  ) {
    super(details?.message ?? (pluginId ? `${code}: ${pluginId}` : code));
    this.hint = details?.hint;
    this.pluginName = details?.pluginName;
    this.triggeredFilters = details?.triggeredFilters;
  }
}

export function compilePiiSource(source: string): string {
  if (Buffer.byteLength(source, "utf8") > PII_SOURCE_MAX_BYTES) throw new PiiError("PII_SOURCE_TOO_LARGE");
  try {
    return transpilePiiSource(source);
  } catch {
    throw new PiiError("PII_INVALID_SOURCE");
  }
}

const workerSource = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { newQuickJSWASMModuleFromVariant } = require(workerData.corePath);
const releaseSyncVariant = require(workerData.variantPath);
const MAX_CACHED_SANDBOXES = 32;
const MAX_CALLS_PER_SANDBOX = 500;
const INIT_TIMEOUT_MS = 500;
const CALL_TIMEOUT_MS = 250;
const sandboxKey = (plugin) => plugin.id + "\0" + plugin.code;
newQuickJSWASMModuleFromVariant(releaseSyncVariant.default || releaseSyncVariant).then(engine => {
  const sandboxes = new Map();
  const disposeSandbox = (key) => {
    const entry = sandboxes.get(key);
    if (!entry) return;
    sandboxes.delete(key);
    try { entry.fn.dispose(); } catch {}
    try { entry.context.dispose(); } catch {}
    try { entry.runtime.dispose(); } catch {}
  };
  const getOrCreateSandbox = (plugin) => {
    const key = sandboxKey(plugin);
    const existing = sandboxes.get(key);
    if (existing) {
      if (existing.calls >= MAX_CALLS_PER_SANDBOX) {
        disposeSandbox(key);
      } else {
        sandboxes.delete(key);
        sandboxes.set(key, existing);
        return existing;
      }
    }
    while (sandboxes.size >= MAX_CACHED_SANDBOXES) {
      const oldest = sandboxes.keys().next().value;
      if (oldest === undefined) break;
      disposeSandbox(oldest);
    }
    const runtime = engine.newRuntime();
    runtime.setMemoryLimit(8 * 1024 * 1024);
    runtime.setMaxStackSize(256 * 1024);
    const entry = { runtime, context: null, fn: null, deadline: Infinity, interrupted: false, calls: 0 };
    runtime.setInterruptHandler(() => {
      if (Date.now() > entry.deadline) {
        entry.interrupted = true;
        return true;
      }
      return false;
    });
    const context = runtime.newContext();
    entry.context = context;
    let compiled;
    try {
      const program = '(function(){"use strict";' +
        'const _gn=Object.getOwnPropertyNames,_gs=Object.getOwnPropertySymbols,_gd=Object.getOwnPropertyDescriptor,_is=Object.is,_freeze=Object.freeze;' +
        'const _intrinsics=[Object,Object.prototype,Array,Array.prototype,String,String.prototype,RegExp,RegExp.prototype,Number,Number.prototype,Boolean,Boolean.prototype,Function,Function.prototype,Date,Date.prototype,Error,Error.prototype,Map,Map.prototype,Set,Set.prototype,JSON,Math];' +
        'for(let i=0;i<_intrinsics.length;i++)_freeze(_intrinsics[i]);' +
        'const _gNames=_gn(globalThis),_gSyms=_gs(globalThis),_gVals=[],_gSymVals=[];' +
        'for(let i=0;i<_gNames.length;i++){const d=_gd(globalThis,_gNames[i]);_gVals.push(d?d.value:void 0);}' +
        'for(let i=0;i<_gSyms.length;i++){const d=_gd(globalThis,_gSyms[i]);_gSymVals.push(d?d.value:void 0);}' +
        'const _dirty=function(){const names=_gn(globalThis),syms=_gs(globalThis);' +
        'if(names.length!==_gNames.length||syms.length!==_gSyms.length)return true;' +
        'for(let i=0;i<names.length;i++){const k=names[i];if(k!==_gNames[i])return true;const d=_gd(globalThis,k);if(!d||d.get||d.set||!_is(d.value,_gVals[i]))return true;}' +
        'for(let i=0;i<syms.length;i++){const k=syms[i];if(k!==_gSyms[i])return true;const d=_gd(globalThis,k);if(!d||d.get||d.set||!_is(d.value,_gSymVals[i]))return true;}' +
        'return false;};' +
        'const exports={};\n' + plugin.code +
        '\nif(typeof exports.default!=="function")throw 0;const fn=exports.default;const _initDirty=_dirty();' +
        'return function(input,strict){const value=fn(input);const dirty=_initDirty||_dirty();' +
        'let triggered;' +
        'if(typeof value==="boolean"){triggered=value;}' +
        'else if(!strict&&typeof value==="string"){triggered=value!==input;}' +
        'else if(!strict&&value&&typeof value==="object"&&!Array.isArray(value)&&typeof value.then!=="function"&&typeof value.text==="string"&&typeof value.triggered==="boolean"){triggered=value.triggered||value.text!==input;}' +
        'else{return -1;}' +
        'return (triggered?1:0)|(dirty?2:0);};})()';
      entry.interrupted = false;
      entry.deadline = Date.now() + INIT_TIMEOUT_MS;
      compiled = context.evalCode(program);
      entry.deadline = Infinity;
      if (compiled.error) {
        const interrupted = entry.interrupted;
        compiled.error.dispose();
        throw { code: interrupted ? "PII_PLUGIN_TIMEOUT" : "PII_PLUGIN_FAILED" };
      }
      if (context.typeof(compiled.value) !== "function") {
        compiled.value.dispose();
        throw { code: "PII_PLUGIN_FAILED" };
      }
      entry.fn = compiled.value;
      sandboxes.set(key, entry);
      return entry;
    } catch (err) {
      try { context.dispose(); } catch {}
      try { runtime.dispose(); } catch {}
      throw err;
    }
  };
  const runOne = (plugins, input, send, strictBoolean, activeState) => {
    const triggers = [];
    for (const plugin of plugins) {
      const key = sandboxKey(plugin);
      const now = Date.now();
      if (!activeState || activeState.id !== plugin.id || now - activeState.sentAt >= 50) {
        send({ active: plugin.id });
        if (activeState) {
          activeState.id = plugin.id;
          activeState.sentAt = now;
        }
      }
      let entry;
      let arg;
      let result;
      const disposeArg = () => {
        if (!arg) return;
        const handle = arg;
        arg = null;
        try { handle.dispose(); } catch {}
      };
      try {
        entry = getOrCreateSandbox(plugin);
        entry.interrupted = false;
        entry.deadline = Date.now() + CALL_TIMEOUT_MS;
        entry.calls++;
        arg = entry.context.newString(input);
        result = entry.context.callFunction(
          entry.fn,
          entry.context.undefined,
          arg,
          strictBoolean ? entry.context.true : entry.context.false,
        );
        entry.deadline = Infinity;
        if (result.error) {
          const interrupted = entry.interrupted;
          result.error.dispose();
          result = null;
          disposeArg();
          disposeSandbox(key);
          send({ error: interrupted ? "PII_PLUGIN_TIMEOUT" : "PII_PLUGIN_FAILED", pluginId: plugin.id, handled: true });
          return null;
        }
        if (entry.context.typeof(result.value) !== "number") {
          result.value.dispose();
          result = null;
          disposeArg();
          disposeSandbox(key);
          send({ error: "PII_INVALID_RESULT", pluginId: plugin.id, handled: true });
          return null;
        }
        const code = entry.context.getNumber(result.value);
        result.value.dispose();
        result = null;
        disposeArg();
        if (code < 0 || code > 3) {
          disposeSandbox(key);
          send({ error: "PII_INVALID_RESULT", pluginId: plugin.id, handled: true });
          return null;
        }
        if ((code & 2) !== 0) disposeSandbox(key);
        triggers.push({ pluginId: plugin.id, triggered: (code & 1) === 1 });
      } catch (err) {
        if (result) {
          try { (result.error || result.value).dispose(); } catch {}
          result = null;
        }
        disposeArg();
        disposeSandbox(key);
        const hasCode = Boolean(err && typeof err === "object" && typeof err.code === "string");
        send({
          error: hasCode ? err.code : "PII_PLUGIN_FAILED",
          pluginId: plugin.id,
          ...(hasCode ? { handled: true } : {}),
        });
        return null;
      } finally {
        if (entry) entry.deadline = Infinity;
        disposeArg();
      }
    }
    return { triggers };
  };
  parentPort.on("message", ({ taskId, plugins, text: input, texts, stopOnTrigger, strictBoolean }) => {
    const send = message => parentPort.postMessage({ ...message, taskId });
    const strict = Boolean(strictBoolean);
    if (Array.isArray(texts)) {
      const results = [];
      const activeState = { id: undefined, sentAt: 0 };
      for (const item of texts) {
        const res = runOne(plugins, item, send, strict, activeState);
        if (!res) return;
        results.push(res);
        if (stopOnTrigger && res.triggers.some(t => t.triggered)) break;
      }
      send({ results });
      return;
    }
    const res = runOne(plugins, input, send, strict, null);
    if (!res) return;
    send(res);
  });
  parentPort.postMessage({ ready: true });
}).catch((err) => {
  const code = err && typeof err === "object" && typeof err.code === "string" ? err.code : "";
  const name = err && typeof err === "object" && typeof err.name === "string" ? err.name : "";
  const msg = err && typeof err === "object" && typeof err.message === "string" ? err.message : "";
  const safe = /^[A-Za-z0-9_.-]{1,64}$/;
  const embedded = msg.match(/\b(ERR_[A-Z0-9_]{2,48}|E(?:NOENT|ACCES|PERM|ISDIR|NOTDIR|IO|NOMEM|AGAIN|BUSY))\b/);
  const reason = safe.test(code) ? code : (embedded ? embedded[1] : (safe.test(name) ? name : "UNKNOWN"));
  parentPort.postMessage({ error: "PII_UNAVAILABLE", reason });
});
`;

type CompiledPlugin = { id: string; code: string };
type NativePlugin = { id: string; run: NativeBuiltinFn };
type ExecutionSegment =
  | { kind: "native"; plugins: NativePlugin[] }
  | { kind: "sandbox"; plugins: CompiledPlugin[] };

function partitionPlugins(plugins: readonly CompiledPlugin[]): ExecutionSegment[] {
  const segments: ExecutionSegment[] = [];
  for (const plugin of plugins) {
    const nativeRun = resolveNativeBuiltin(plugin);
    if (nativeRun) {
      const last = segments.at(-1);
      if (last?.kind === "native") last.plugins.push({ id: plugin.id, run: nativeRun });
      else segments.push({ kind: "native", plugins: [{ id: plugin.id, run: nativeRun }] });
    } else {
      const last = segments.at(-1);
      if (last?.kind === "sandbox") last.plugins.push(plugin);
      else segments.push({ kind: "sandbox", plugins: [plugin] });
    }
  }
  return segments;
}

function runNativeSegment(plugins: readonly NativePlugin[], input: string): PiiEvaluation {
  const triggers: PiiEvaluation["triggers"] = [];
  for (const plugin of plugins) {
    triggers.push({ pluginId: plugin.id, triggered: plugin.run(input) });
  }
  return { triggers };
}

export type PiiBatchOptions = {
  stopOnTrigger?: boolean;
  priority?: "high" | "low";
  strictBoolean?: boolean;
  excludePluginIds?: ReadonlySet<string>;
};
export type PiiEvaluation = { triggers: { pluginId: string; triggered: boolean }[] };

interface PiiRunnerLogger {
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface PiiRunnerOptions {
  watchdogMs?: number;
  bootTimeoutMs?: number;
  queueTimeoutMs?: number;
  maxLowPriorityBatchSlice?: number;
  log?: PiiRunnerLogger;
}

const SAFE_INIT_REASON_RE = /^[A-Za-z0-9_.-]{1,64}$/;

function extractSafeErrorReason(error: unknown): string {
  if (typeof error === "string") return SAFE_INIT_REASON_RE.test(error) ? error : "UNKNOWN";
  if (!error || typeof error !== "object") return "UNKNOWN";
  const record = error as { code?: unknown; name?: unknown };
  if (typeof record.code === "string" && SAFE_INIT_REASON_RE.test(record.code)) return record.code;
  if (typeof record.name === "string" && SAFE_INIT_REASON_RE.test(record.name)) return record.name;
  return "UNKNOWN";
}

const DEFAULT_WATCHDOG_MS = 2_000;
const DEFAULT_BOOT_TIMEOUT_MS = 10_000;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;
const DEFAULT_LOW_PRIORITY_BATCH_SLICE = 4;

function runNativeBatch(plugins: readonly NativePlugin[], texts: readonly string[], stopOnTrigger: boolean): PiiEvaluation[] {
  const results: PiiEvaluation[] = [];
  for (const text of texts) {
    const res = runNativeSegment(plugins, text);
    results.push(res);
    if (stopOnTrigger && res.triggers.some((t) => t.triggered)) break;
  }
  return results;
}

export class PiiRunner {
  private worker: Worker | undefined;
  private ready = false;
  private closed = false;
  private pending = 0;
  private sequence = 0;
  private running = false;
  private readonly watchdogMs: number;
  private readonly bootTimeoutMs: number;
  private readonly queueTimeoutMs: number;
  private readonly maxLowPriorityBatchSlice: number;
  private readonly log?: PiiRunnerLogger;
  private readonly highQueue: Array<() => Promise<void>> = [];
  private readonly lowQueue: Array<() => Promise<void>> = [];
  private idleResolvers: Array<() => void> = [];

  constructor(options?: PiiRunnerOptions) {
    this.watchdogMs = options?.watchdogMs ?? DEFAULT_WATCHDOG_MS;
    this.bootTimeoutMs = options?.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
    this.queueTimeoutMs = options?.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
    this.maxLowPriorityBatchSlice = Math.max(1, options?.maxLowPriorityBatchSlice ?? DEFAULT_LOW_PRIORITY_BATCH_SLICE);
    this.log = options?.log;
  }

  evaluate(plugins: readonly CompiledPlugin[], text: string): Promise<boolean> {
    return this.evaluateWithResult(plugins, text).then((result) => result.triggers.some((t) => t.triggered));
  }

  evaluateWithResult(plugins: readonly CompiledPlugin[], text: string): Promise<PiiEvaluation> {
    if (this.closed) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    if (plugins.length === 0) return Promise.resolve({ triggers: [] });
    const segments = partitionPlugins(plugins);
    if (segments.length === 1 && segments[0]!.kind === "native") {
      try { return Promise.resolve(runNativeSegment(segments[0]!.plugins, text)); }
      catch (err) { return Promise.reject(err); }
    }
    return this.enqueue(() => this.executeSegments(segments, text), "high");
  }

  evaluateBatchWithResult(
    plugins: readonly CompiledPlugin[],
    texts: readonly string[],
    options?: PiiBatchOptions,
  ): Promise<PiiEvaluation[]> {
    if (this.closed) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    if (plugins.length === 0 || texts.length === 0) {
      return Promise.resolve(texts.map(() => ({ triggers: [] })));
    }
    const stopOnTrigger = Boolean(options?.stopOnTrigger);
    const strictBoolean = Boolean(options?.strictBoolean);
    const priority = options?.priority ?? "high";
    const segments = partitionPlugins(plugins);
    const only = segments.length === 1 ? segments[0] : undefined;
    if (only?.kind === "native") {
      try { return Promise.resolve(runNativeBatch(only.plugins, texts, stopOnTrigger)); }
      catch (err) { return Promise.reject(err); }
    }
    if (priority === "low" && texts.length > this.maxLowPriorityBatchSlice) {
      return this.evaluateSlicedLowPriorityBatch(segments, texts, stopOnTrigger, strictBoolean);
    }
    return this.enqueue(() => this.executeBatchSegments(segments, texts, stopOnTrigger, strictBoolean), priority);
  }

  private async evaluateSlicedLowPriorityBatch(
    segments: readonly ExecutionSegment[],
    texts: readonly string[],
    stopOnTrigger: boolean,
    strictBoolean: boolean,
  ): Promise<PiiEvaluation[]> {
    const results: PiiEvaluation[] = [];
    for (let i = 0; i < texts.length; i += this.maxLowPriorityBatchSlice) {
      const slice = texts.slice(i, i + this.maxLowPriorityBatchSlice);
      const sliceResults = await this.enqueue(
        () => this.executeBatchSegments(segments, slice, stopOnTrigger, strictBoolean),
        "low",
      );
      results.push(...sliceResults);
      if (stopOnTrigger && sliceResults.some((item) => item.triggers.some((t) => t.triggered))) {
        break;
      }
    }
    return results;
  }

  private enqueue<T>(task: () => Promise<T>, priority: "high" | "low"): Promise<T> {
    if (this.closed) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    if (this.pending >= 32) {
      return Promise.reject(new PiiError("PII_UNAVAILABLE", undefined, {
        hint: "Local privacy filter queue is saturated; retry in a moment.",
      }));
    }
    this.pending++;
    return new Promise((resolve, reject) => {
      let waiting = true;
      const timeout = setTimeout(() => {
        if (!waiting) return;
        waiting = false;
        this.pending--;
        reject(new PiiError("PII_UNAVAILABLE", undefined, {
          hint: "Timed out waiting for local privacy filter queue; retry in a moment.",
        }));
      }, this.queueTimeoutMs);
      const run = async () => {
        if (!waiting) return;
        waiting = false;
        this.pending--;
        clearTimeout(timeout);
        if (this.closed) { reject(new PiiError("PII_UNAVAILABLE")); return; }
        try { resolve(await task()); }
        catch (error) { reject(error); }
      };
      (priority === "low" ? this.lowQueue : this.highQueue).push(run);
      this.drain();
    });
  }

  private drain(): void {
    if (this.running) return;
    this.running = true;
    void (async () => {
      try {
        while (this.highQueue.length > 0 || this.lowQueue.length > 0) {
          const next = this.highQueue.shift() ?? this.lowQueue.shift();
          if (next) await next();
        }
      } finally {
        this.running = false;
        if (this.highQueue.length > 0 || this.lowQueue.length > 0) this.drain();
        else for (const resolve of this.idleResolvers.splice(0)) resolve();
      }
    })();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.worker?.terminate().catch(() => {});
    if (this.running) await new Promise<void>((resolve) => this.idleResolvers.push(resolve));
  }

  private async executeSegments(segments: readonly ExecutionSegment[], text: string): Promise<PiiEvaluation> {
    if (segments.length === 1) {
      const only = segments[0]!;
      return only.kind === "native"
        ? runNativeSegment(only.plugins, text)
        : this.executeSandbox(only.plugins, text);
    }
    const triggers: PiiEvaluation["triggers"] = [];
    for (const segment of segments) {
      if (this.closed) throw new PiiError("PII_UNAVAILABLE");
      const result = segment.kind === "native"
        ? runNativeSegment(segment.plugins, text)
        : await this.executeSandbox(segment.plugins, text);
      triggers.push(...result.triggers);
    }
    return { triggers };
  }

  private async executeBatchSegments(
    segments: readonly ExecutionSegment[],
    texts: readonly string[],
    stopOnTrigger: boolean,
    strictBoolean: boolean,
  ): Promise<PiiEvaluation[]> {
    if (segments.length === 1) {
      const only = segments[0]!;
      return only.kind === "native"
        ? runNativeBatch(only.plugins, texts, stopOnTrigger)
        : this.executeBatchSandbox(only.plugins, texts, stopOnTrigger, strictBoolean);
    }
    const activeTexts = [...texts];
    const triggersByItem: PiiEvaluation["triggers"][] = texts.map(() => []);
    for (const segment of segments) {
      if (this.closed) throw new PiiError("PII_UNAVAILABLE");
      if (segment.kind === "native") {
        for (let i = 0; i < activeTexts.length; i++) {
          const result = runNativeSegment(segment.plugins, activeTexts[i]!);
          triggersByItem[i]!.push(...result.triggers);
          if (stopOnTrigger && result.triggers.some((t) => t.triggered)) {
            activeTexts.length = i + 1;
            triggersByItem.length = i + 1;
            break;
          }
        }
      } else {
        const results = await this.executeBatchSandbox(segment.plugins, activeTexts, stopOnTrigger, strictBoolean);
        for (let i = 0; i < results.length; i++) triggersByItem[i]!.push(...results[i]!.triggers);
        if (stopOnTrigger && results.length < activeTexts.length) {
          activeTexts.length = results.length;
          triggersByItem.length = results.length;
        }
      }
    }
    return triggersByItem.map((triggers) => ({ triggers }));
  }

  private executeSandbox(plugins: readonly CompiledPlugin[], text: string): Promise<PiiEvaluation> {
    return this.runWorkerTask(
      (taskId) => ({ taskId, plugins, text }),
      (message) => (Array.isArray(message.triggers) ? { triggers: message.triggers } : undefined),
    );
  }

  private executeBatchSandbox(
    plugins: readonly CompiledPlugin[],
    texts: readonly string[],
    stopOnTrigger: boolean,
    strictBoolean: boolean,
  ): Promise<PiiEvaluation[]> {
    return this.runWorkerTask(
      (taskId) => ({
        taskId,
        plugins,
        texts,
        ...(stopOnTrigger ? { stopOnTrigger: true } : {}),
        ...(strictBoolean ? { strictBoolean: true } : {}),
      }),
      (message) => (
        Array.isArray(message.results)
        && (stopOnTrigger
          ? message.results.length >= 1 && message.results.length <= texts.length
          : message.results.length === texts.length)
        && message.results.every((item) => Boolean(item) && Array.isArray(item.triggers))
          ? message.results
          : undefined
      ),
    );
  }

  private runWorkerTask<T>(
    buildRequest: (taskId: number) => Record<string, unknown>,
    extractResult: (message: {
      taskId?: number;
      ready?: boolean;
      active?: string;
      error?: string;
      pluginId?: string;
      triggers?: PiiEvaluation["triggers"];
      results?: PiiEvaluation[];
    }) => T | undefined,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      let worker = this.worker;
      if (!worker) {
        try {
          const stagedCoreCandidates = [
            new URL("../assets/quickjs/core/index.js", import.meta.url),
            new URL("./assets/quickjs/core/index.js", import.meta.url),
          ];
          const stagedVariantCandidates = [
            new URL("../assets/quickjs/variant/index.js", import.meta.url),
            new URL("./assets/quickjs/variant/index.js", import.meta.url),
          ];
          let corePath: string | undefined;
          let variantPath: string | undefined;
          for (let i = 0; i < stagedCoreCandidates.length; i += 1) {
            const candidateCore = fileURLToPath(stagedCoreCandidates[i]!);
            const candidateVariant = fileURLToPath(stagedVariantCandidates[i]!);
            if (existsSync(candidateCore) && existsSync(candidateVariant)) {
              corePath = candidateCore;
              variantPath = candidateVariant;
              break;
            }
          }
          if (!corePath || !variantPath) {
            const req = createRequire(import.meta.url);
            corePath = req.resolve("quickjs-emscripten-core");
            variantPath = req.resolve("@jitl/quickjs-wasmfile-release-sync");
          }
          worker = new Worker(workerSource, {
            eval: true,
            workerData: {
              corePath,
              variantPath,
            },
            resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
          });
          this.worker = worker;
          const clear = () => {
            if (this.worker === worker) { this.worker = undefined; this.ready = false; }
          };
          worker.on("error", clear);
          worker.on("exit", clear);
        } catch (err) {
          this.log?.warn("pii sandbox initialization failed", { reason: extractSafeErrorReason(err) });
          reject(new PiiError("PII_UNAVAILABLE"));
          return;
        }
      }
      const current = worker;
      const taskId = ++this.sequence;
      current.ref();
      let finished = false;
      let active: string | undefined;
      let deadline: ReturnType<typeof setTimeout>;
      const finish = (error?: PiiError, output?: T, keepWorker = false) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        current.off("message", onMessage);
        current.off("error", onError);
        current.off("exit", onError);
        if (error) {
          if (keepWorker) {
            current.unref();
            reject(error);
            return;
          }
          if (this.worker === current) { this.worker = undefined; this.ready = false; }
          void current.terminate().catch(() => {}).finally(() => reject(error));
        } else {
          current.unref();
          resolve(output!);
        }
      };
      const arm = (milliseconds: number, code = "PII_PLUGIN_TIMEOUT", hint?: string) => {
        clearTimeout(deadline);
        deadline = setTimeout(() => {
          const pluginId = code === "PII_UNAVAILABLE" ? undefined : active;
          finish(new PiiError(code, pluginId, hint ? { hint } : undefined));
        }, milliseconds);
      };
      const start = () => { arm(this.watchdogMs); current.postMessage(buildRequest(taskId)); };
      const onError = (detail?: unknown) => {
        if (!this.ready) {
          const reason = typeof detail === "number" ? `EXIT_${detail}` : extractSafeErrorReason(detail);
          this.log?.warn("pii sandbox initialization failed", { reason });
          finish(new PiiError("PII_UNAVAILABLE", undefined, {
            hint: "Local privacy filter sandbox exited before ready; retry in a moment.",
          }));
          return;
        }
        finish(new PiiError("PII_PLUGIN_FAILED", active));
      };
      const onMessage = (message: {
        taskId?: number;
        ready?: boolean;
        active?: string;
        error?: string;
        reason?: unknown;
        pluginId?: string;
        handled?: boolean;
        triggers?: PiiEvaluation["triggers"];
        results?: PiiEvaluation[];
      }) => {
        if (message.ready) { this.ready = true; start(); }
        else if (!this.ready && message.error === "PII_UNAVAILABLE") {
          this.log?.warn("pii sandbox initialization failed", { reason: extractSafeErrorReason(message.reason) });
          finish(new PiiError("PII_UNAVAILABLE", undefined, {
            hint: "Local privacy filter sandbox failed to initialize; retry in a moment.",
          }));
        } else if (message.taskId !== taskId) return;
        else if (message.active !== undefined) { active = message.active; arm(this.watchdogMs); }
        else if (message.error !== undefined) {
          finish(new PiiError(message.error, message.pluginId), undefined, Boolean(message.handled));
        } else {
          const output = extractResult(message);
          if (output !== undefined) finish(undefined, output);
          else onError();
        }
      };
      current.on("message", onMessage);
      current.on("error", onError);
      current.on("exit", onError);
      if (this.ready) start();
      else {
        arm(
          this.bootTimeoutMs,
          "PII_UNAVAILABLE",
          "Local privacy filter sandbox timed out during startup; retry in a moment.",
        );
      }
    });
  }
}

export async function evaluatePii(plugins: readonly CompiledPlugin[], text: string): Promise<boolean> {
  const runner = new PiiRunner();
  try { return await runner.evaluate(plugins, text); }
  finally { await runner.close(); }
}
