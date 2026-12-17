import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { PII_SOURCE_MAX_BYTES } from "@alook/shared";
import { resolveNativeBuiltin, transpilePiiSource, type NativeBuiltinFn } from "./native-builtins.js";

export class PiiError extends Error {
  readonly hint?: string;
  readonly triggeredFilters?: readonly { id: string; name: string }[];

  constructor(
    readonly code: string,
    readonly pluginId?: string,
    details?: {
      message?: string;
      hint?: string;
      triggeredFilters?: readonly { id: string; name: string }[];
    },
  ) {
    super(details?.message ?? (pluginId ? `${code}: ${pluginId}` : code));
    this.hint = details?.hint;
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
newQuickJSWASMModuleFromVariant(releaseSyncVariant.default || releaseSyncVariant).then(engine => {
  const sandboxes = new Map();
  const disposeSandbox = (code) => {
    const entry = sandboxes.get(code);
    if (!entry) return;
    sandboxes.delete(code);
    try { entry.fn.dispose(); } catch {}
    try { entry.context.dispose(); } catch {}
    try { entry.runtime.dispose(); } catch {}
  };
  const getOrCreateSandbox = (plugin) => {
    const existing = sandboxes.get(plugin.code);
    if (existing) {
      if (existing.calls >= MAX_CALLS_PER_SANDBOX) {
        disposeSandbox(plugin.code);
      } else {
        sandboxes.delete(plugin.code);
        sandboxes.set(plugin.code, existing);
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
    const entry = { runtime, context: null, fn: null, deadline: Date.now() + 100, calls: 0 };
    runtime.setInterruptHandler(() => Date.now() > entry.deadline);
    const context = runtime.newContext();
    entry.context = context;
    let compiled;
    try {
      const program = '(function(){"use strict";' +
        'const _gn=Object.getOwnPropertyNames,_gs=Object.getOwnPropertySymbols,_gd=Object.getOwnPropertyDescriptor,_is=Object.is,_str=JSON.stringify,_isA=Array.isArray,_freeze=Object.freeze;' +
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
        'return function(input){const value=fn(input);const dirty=_initDirty||_dirty();' +
        'if(typeof value==="string")return _str({text:value,triggered:value!==input,legacy:true,dirty});' +
        'if(!value||typeof value!=="object"||_isA(value)||typeof value.then==="function")return "null";' +
        'const output=value.text,triggered=value.triggered;if(typeof output!=="string"||typeof triggered!=="boolean")return "null";' +
        'return _str({text:output,triggered,dirty});};})()';
      compiled = context.evalCode(program);
      if (compiled.error) {
        compiled.error.dispose();
        throw 0;
      }
      if (context.typeof(compiled.value) !== "function") {
        compiled.value.dispose();
        throw 0;
      }
      entry.fn = compiled.value;
      sandboxes.set(plugin.code, entry);
      return entry;
    } catch {
      try { context.dispose(); } catch {}
      try { runtime.dispose(); } catch {}
      throw 0;
    }
  };
  const runOne = (plugins, input, send, includeSteps) => {
    let text = input;
    const triggers = [];
    const steps = includeSteps ? [] : undefined;
    for (const plugin of plugins) {
      send({ active: plugin.id });
      let entry;
      let arg;
      let result;
      try {
        entry = getOrCreateSandbox(plugin);
        entry.deadline = Date.now() + 100;
        entry.calls++;
        arg = entry.context.newString(text);
        result = entry.context.callFunction(entry.fn, entry.context.undefined, arg);
        if (result.error) {
          result.error.dispose();
          result = null;
          disposeSandbox(plugin.code);
          send({ error: "PII_PLUGIN_FAILED", pluginId: plugin.id });
          return null;
        }
        if (entry.context.typeof(result.value) !== "string") {
          result.value.dispose();
          result = null;
          disposeSandbox(plugin.code);
          send({ error: "PII_INVALID_RESULT", pluginId: plugin.id });
          return null;
        }
        const raw = entry.context.getString(result.value);
        result.value.dispose();
        result = null;
        const output = JSON.parse(raw);
        if (!output || typeof output.text !== "string" || typeof output.triggered !== "boolean") {
          disposeSandbox(plugin.code);
          send({ error: "PII_INVALID_RESULT", pluginId: plugin.id });
          return null;
        }
        if (output.dirty) {
          disposeSandbox(plugin.code);
        }
        const prevText = text;
        text = output.text;
        triggers.push({ pluginId: plugin.id, triggered: output.triggered, ...(output.legacy ? { legacy: true } : {}) });
        if (steps && text !== prevText) {
          steps.push({ pluginId: plugin.id, triggered: output.triggered, after: text });
        }
        if (Buffer.byteLength(text, "utf8") > 64 * 1024) {
          disposeSandbox(plugin.code);
          send({ error: "PII_OUTPUT_TOO_LARGE", pluginId: plugin.id });
          return null;
        }
      } catch {
        if (result) {
          try { (result.error || result.value).dispose(); } catch {}
        }
        disposeSandbox(plugin.code);
        send({ error: "PII_PLUGIN_FAILED", pluginId: plugin.id });
        return null;
      } finally {
        if (arg) {
          try { arg.dispose(); } catch {}
        }
      }
    }
    return steps ? { text, triggers, steps } : { text, triggers };
  };
  parentPort.on("message", ({ taskId, plugins, text: input, texts, includeSteps }) => {
    const send = message => parentPort.postMessage({ ...message, taskId });
    if (Array.isArray(texts)) {
      const results = [];
      for (const item of texts) {
        const res = runOne(plugins, item, send, false);
        if (!res) return;
        results.push(res);
      }
      send({ results });
      return;
    }
    const res = runOne(plugins, input, send, Boolean(includeSteps));
    if (!res) return;
    send(res);
  });
  parentPort.postMessage({ ready: true });
}).catch(() => parentPort.postMessage({ error: "PII_UNAVAILABLE" }));
`;

type CompiledPlugin = { id: string; code: string };
type NativePlugin = { id: string; run: NativeBuiltinFn };
type ExecutionSegment =
  | { kind: "native"; plugins: NativePlugin[] }
  | { kind: "sandbox"; plugins: CompiledPlugin[] };

const MAX_PLUGIN_OUTPUT_BYTES = 64 * 1024;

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

function runNativeSegment(
  plugins: readonly NativePlugin[],
  input: string,
  includeSteps: boolean,
): PiiEvaluation {
  let text = input;
  const triggers: PiiEvaluation["triggers"] = [];
  const steps: PiiEvaluationStep[] | undefined = includeSteps ? [] : undefined;
  for (const plugin of plugins) {
    const prevText = text;
    const output = plugin.run(text);
    text = output.text;
    triggers.push({ pluginId: plugin.id, triggered: output.triggered });
    if (steps && text !== prevText) {
      steps.push({ pluginId: plugin.id, triggered: output.triggered, after: text });
    }
    if (Buffer.byteLength(text, "utf8") > MAX_PLUGIN_OUTPUT_BYTES) {
      throw new PiiError("PII_OUTPUT_TOO_LARGE", plugin.id);
    }
  }
  return steps ? { text, triggers, steps } : { text, triggers };
}

export type PiiEvaluationStep = { pluginId: string; triggered: boolean; after: string };
export type PiiEvaluation = {
  text: string;
  triggers: { pluginId: string; triggered: boolean; legacy?: true }[];
  steps?: PiiEvaluationStep[];
};

export class PiiRunner {
  private worker: Worker | undefined;
  private ready = false;
  private closed = false;
  private pending = 0;
  private sequence = 0;
  private tail: Promise<unknown> = Promise.resolve();

  evaluate(plugins: readonly CompiledPlugin[], text: string): Promise<string> {
    return this.evaluateWithResult(plugins, text).then(result => result.text);
  }

  evaluateWithResult(plugins: readonly CompiledPlugin[], text: string): Promise<PiiEvaluation> {
    if (this.closed) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    if (plugins.length === 0) return Promise.resolve({ text, triggers: [] });
    const segments = partitionPlugins(plugins);
    if (segments.length === 1 && segments[0]!.kind === "native") {
      try { return Promise.resolve(runNativeSegment(segments[0]!.plugins, text, false)); }
      catch (err) { return Promise.reject(err); }
    }
    return this.enqueue(() => this.executeSegments(segments, text, false));
  }

  evaluateWithSteps(plugins: readonly CompiledPlugin[], text: string): Promise<PiiEvaluation> {
    if (this.closed) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    if (plugins.length === 0) return Promise.resolve({ text, triggers: [], steps: [] });
    const segments = partitionPlugins(plugins);
    if (segments.length === 1 && segments[0]!.kind === "native") {
      try { return Promise.resolve(runNativeSegment(segments[0]!.plugins, text, true)); }
      catch (err) { return Promise.reject(err); }
    }
    return this.enqueue(() => this.executeSegments(segments, text, true));
  }

  evaluateBatchWithResult(plugins: readonly CompiledPlugin[], texts: readonly string[]): Promise<PiiEvaluation[]> {
    if (this.closed) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    if (plugins.length === 0 || texts.length === 0) {
      return Promise.resolve(texts.map(text => ({ text, triggers: [] })));
    }
    const segments = partitionPlugins(plugins);
    const only = segments.length === 1 ? segments[0] : undefined;
    if (only?.kind === "native") {
      try { return Promise.resolve(texts.map((text) => runNativeSegment(only.plugins, text, false))); }
      catch (err) { return Promise.reject(err); }
    }
    return this.enqueue(() => this.executeBatchSegments(segments, texts));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed || this.pending >= 32) return Promise.reject(new PiiError("PII_UNAVAILABLE"));
    this.pending++;
    return new Promise((resolve, reject) => {
      let waiting = true;
      const timeout = setTimeout(() => {
        if (!waiting) return;
        waiting = false;
        this.pending--;
        reject(new PiiError("PII_UNAVAILABLE"));
      }, 3_000);
      this.tail = this.tail.then(async () => {
        if (!waiting) return;
        waiting = false;
        this.pending--;
        clearTimeout(timeout);
        if (this.closed) { reject(new PiiError("PII_UNAVAILABLE")); return; }
        try { resolve(await task()); }
        catch (error) { reject(error); }
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.worker?.terminate();
    await this.tail;
  }

  private async executeSegments(segments: readonly ExecutionSegment[], text: string, includeSteps: boolean): Promise<PiiEvaluation> {
    if (segments.length === 1) {
      const only = segments[0]!;
      return only.kind === "native"
        ? runNativeSegment(only.plugins, text, includeSteps)
        : this.executeSandbox(only.plugins, text, includeSteps);
    }
    let current = text;
    const triggers: PiiEvaluation["triggers"] = [];
    const steps: PiiEvaluationStep[] | undefined = includeSteps ? [] : undefined;
    for (const segment of segments) {
      if (this.closed) throw new PiiError("PII_UNAVAILABLE");
      const result = segment.kind === "native"
        ? runNativeSegment(segment.plugins, current, includeSteps)
        : await this.executeSandbox(segment.plugins, current, includeSteps);
      current = result.text;
      triggers.push(...result.triggers);
      if (steps && result.steps) steps.push(...result.steps);
    }
    return steps ? { text: current, triggers, steps } : { text: current, triggers };
  }

  private async executeBatchSegments(segments: readonly ExecutionSegment[], texts: readonly string[]): Promise<PiiEvaluation[]> {
    if (segments.length === 1) {
      const only = segments[0]!;
      return only.kind === "native"
        ? texts.map((text) => runNativeSegment(only.plugins, text, false))
        : this.executeBatchSandbox(only.plugins, texts);
    }
    const currentTexts = [...texts];
    const triggersByItem: PiiEvaluation["triggers"][] = texts.map(() => []);
    for (const segment of segments) {
      if (this.closed) throw new PiiError("PII_UNAVAILABLE");
      if (segment.kind === "native") {
        for (let i = 0; i < currentTexts.length; i++) {
          const result = runNativeSegment(segment.plugins, currentTexts[i]!, false);
          currentTexts[i] = result.text;
          triggersByItem[i]!.push(...result.triggers);
        }
      } else {
        const results = await this.executeBatchSandbox(segment.plugins, currentTexts);
        for (let i = 0; i < results.length; i++) {
          currentTexts[i] = results[i]!.text;
          triggersByItem[i]!.push(...results[i]!.triggers);
        }
      }
    }
    return currentTexts.map((text, index) => ({ text, triggers: triggersByItem[index]! }));
  }

  private executeSandbox(plugins: readonly CompiledPlugin[], text: string, includeSteps: boolean): Promise<PiiEvaluation> {
    return this.runWorkerTask(
      (taskId) => ({ taskId, plugins, text, ...(includeSteps ? { includeSteps: true } : {}) }),
      (message) => (typeof message.text === "string" && Array.isArray(message.triggers)
        ? { text: message.text, triggers: message.triggers, ...(includeSteps && Array.isArray(message.steps) ? { steps: message.steps } : {}) }
        : undefined),
    );
  }

  private executeBatchSandbox(plugins: readonly CompiledPlugin[], texts: readonly string[]): Promise<PiiEvaluation[]> {
    return this.runWorkerTask(
      (taskId) => ({ taskId, plugins, texts }),
      (message) => (
        Array.isArray(message.results)
        && message.results.length === texts.length
        && message.results.every((item) => Boolean(item) && typeof item.text === "string" && Array.isArray(item.triggers))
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
      text?: string;
      triggers?: PiiEvaluation["triggers"];
      steps?: PiiEvaluationStep[];
      results?: PiiEvaluation[];
    }) => T | undefined,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      let worker = this.worker;
      if (!worker) {
        try {
          const req = createRequire(import.meta.url);
          worker = new Worker(workerSource, {
            eval: true,
            workerData: {
              corePath: req.resolve("quickjs-emscripten-core"),
              variantPath: req.resolve("@jitl/quickjs-wasmfile-release-sync"),
            },
            resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
          });
          this.worker = worker;
          const clear = () => {
            if (this.worker === worker) { this.worker = undefined; this.ready = false; }
          };
          worker.on("error", clear);
          worker.on("exit", clear);
        } catch { reject(new PiiError("PII_UNAVAILABLE")); return; }
      }
      const current = worker;
      const taskId = ++this.sequence;
      current.ref();
      let finished = false;
      let active: string | undefined;
      let deadline: ReturnType<typeof setTimeout>;
      const finish = (error?: PiiError, output?: T) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        current.off("message", onMessage);
        current.off("error", onError);
        current.off("exit", onError);
        if (error) {
          if (this.worker === current) { this.worker = undefined; this.ready = false; }
          void current.terminate().then(() => reject(error));
        } else {
          current.unref();
          resolve(output!);
        }
      };
      const arm = (milliseconds: number) => {
        clearTimeout(deadline);
        deadline = setTimeout(() => finish(new PiiError("PII_PLUGIN_TIMEOUT", active)), milliseconds);
      };
      const start = () => { arm(250); current.postMessage(buildRequest(taskId)); };
      const onError = () => finish(new PiiError("PII_PLUGIN_FAILED", active));
      const onMessage = (message: {
        taskId?: number;
        ready?: boolean;
        active?: string;
        error?: string;
        pluginId?: string;
        text?: string;
        triggers?: PiiEvaluation["triggers"];
        steps?: PiiEvaluationStep[];
        results?: PiiEvaluation[];
      }) => {
        if (message.ready) { this.ready = true; start(); }
        else if (!this.ready && message.error === "PII_UNAVAILABLE") finish(new PiiError("PII_UNAVAILABLE"));
        else if (message.taskId !== taskId) return;
        else if (message.active !== undefined) { active = message.active; arm(250); }
        else if (message.error !== undefined) finish(new PiiError(message.error, message.pluginId));
        else {
          const output = extractResult(message);
          if (output !== undefined) finish(undefined, output);
          else onError();
        }
      };
      current.on("message", onMessage);
      current.on("error", onError);
      current.on("exit", onError);
      if (this.ready) start();
      else arm(3_000);
    });
  }
}

export async function evaluatePii(plugins: readonly CompiledPlugin[], text: string): Promise<string> {
  const runner = new PiiRunner();
  try { return await runner.evaluate(plugins, text); }
  finally { await runner.close(); }
}
