import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PII_SOURCE_MAX_BYTES } from "@alook/shared";

const state = vi.hoisted(() => ({
  fail: false,
  failError: null as unknown,
  stall: false,
  malformed: false,
  holdFirst: false,
  noReady: false,
  exitBeforeReady: false,
  initUnavailableReason: null as unknown,
  handledError: null as { error: string; pluginId: string } | null,
  unhandledError: null as { error: string; pluginId: string } | null,
  releaseHeld: null as (() => void) | null,
  workers: [] as Array<{ terminate: () => Promise<number> }>,
  messages: [] as Array<{ taskId: number; text?: string; texts?: string[]; stopOnTrigger?: boolean; plugins: Array<{ id: string; code: string }> }>,
}));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return { Worker: class extends EventEmitter {
    constructor() {
      super();
      if (state.fail) throw (state.failError ?? new Error("PRIVATE_WORKER_FAILURE"));
      state.workers.push(this);
      if (state.exitBeforeReady) {
        queueMicrotask(() => this.emit("exit", 1));
      } else if (state.initUnavailableReason !== null) {
        const reason = state.initUnavailableReason;
        queueMicrotask(() => this.emit("message", { error: "PII_UNAVAILABLE", reason }));
      } else if (!state.noReady) {
        queueMicrotask(() => this.emit("message", { ready: true }));
      }
    }
    ref() { return this; }
    unref() { return this; }
    terminate = vi.fn(async () => 0);
    postMessage(message: { taskId: number; text?: string; texts?: string[]; stopOnTrigger?: boolean; plugins: Array<{ id: string; code: string }> }) {
      state.messages.push(message);
      const reply = () => {
        if (state.handledError) {
          this.emit("message", { taskId: message.taskId, ...state.handledError, handled: true });
          return;
        }
        if (state.unhandledError) {
          this.emit("message", { taskId: message.taskId, ...state.unhandledError });
          return;
        }
        if (state.malformed) {
          this.emit("message", { taskId: message.taskId });
          return;
        }
        if (state.stall) {
          this.emit("message", { taskId: message.taskId, active: message.plugins[0]!.id });
          return;
        }
        if (Array.isArray(message.texts)) {
          const results: Array<{ triggers: Array<{ pluginId: string; triggered: boolean }> }> = [];
          for (const item of message.texts) {
            const triggered = item.includes("CUSTOM_TAG");
            results.push({ triggers: message.plugins.map((plugin) => ({ pluginId: plugin.id, triggered })) });
            if (message.stopOnTrigger && triggered) break;
          }
          this.emit("message", { taskId: message.taskId, results });
          return;
        }
        const triggered = (message.text ?? "").includes("CUSTOM_TAG");
        this.emit("message", {
          taskId: message.taskId,
          triggers: message.plugins.map((plugin) => ({ pluginId: plugin.id, triggered })),
        });
      };
      if (state.holdFirst) {
        state.holdFirst = false;
        state.releaseHeld = reply;
        return;
      }
      queueMicrotask(reply);
    }
  } };
});
import { PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiRunner } from "./evaluator.js";
const runners: PiiRunner[] = [];
const plugins = [{ id: "fixture", code: "fixture" }];
beforeEach(() => {
  state.fail = false;
  state.failError = null;
  state.stall = false;
  state.malformed = false;
  state.holdFirst = false;
  state.noReady = false;
  state.exitBeforeReady = false;
  state.initUnavailableReason = null;
  state.handledError = null;
  state.unhandledError = null;
  state.releaseHeld = null;
  state.workers.splice(0);
  state.messages.splice(0);
});
afterEach(async () => { await Promise.all(runners.splice(0).map(runner => runner.close())); vi.useRealTimers(); });

it("rejects oversized and invalid source before execution", () => {
  expect(() => compilePiiSource("x".repeat(PII_SOURCE_MAX_BYTES + 1))).toThrow("PII_SOURCE_TOO_LARGE");
  expect(() => compilePiiSource("export default (")).toThrow("PII_INVALID_SOURCE");
});

it("fails safely when a worker cannot start and permits a subsequent retry", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  state.fail = true;
  await expect(runner.evaluate(plugins, "PRIVATE_SAMPLE")).rejects.toMatchObject({ message: "PII_UNAVAILABLE", code: "PII_UNAVAILABLE" });
  state.fail = false;
  expect(await runner.evaluate(plugins, "recovered")).toBe(false);
});

it("terminates an unresponsive worker at the 2s parent deadline (not 250ms) and recovers the next evaluation", async () => {
  vi.useFakeTimers();
  state.stall = true;
  const runner = new PiiRunner(); runners.push(runner);
  let settled = false;
  const pending = runner.evaluate(plugins, "PRIVATE_SAMPLE");
  pending.then(() => { settled = true; }, () => { settled = true; });
  const rejected = expect(pending).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT", pluginId: "fixture" });
  await vi.advanceTimersByTimeAsync(251);
  expect(settled).toBe(false);
  expect(state.workers[0]!.terminate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_750);
  await rejected;
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();
  state.stall = false;
  const recovered = runner.evaluate(plugins, "CUSTOM_TAG");
  await vi.advanceTimersByTimeAsync(0);
  expect(await recovered).toBe(true);
  expect(state.workers).toHaveLength(2);
});

it("maps cold-boot timeout and pre-ready exit to PII_UNAVAILABLE and keeps warm worker on handled errors", async () => {
  vi.useFakeTimers();
  const runner = new PiiRunner({ bootTimeoutMs: 500 }); runners.push(runner);
  state.noReady = true;
  const bootPending = runner.evaluate(plugins, "hello");
  const bootRejected = expect(bootPending).rejects.toMatchObject({ code: "PII_UNAVAILABLE", hint: expect.stringContaining("startup") });
  await vi.advanceTimersByTimeAsync(501);
  await bootRejected;
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();

  state.noReady = false;
  state.exitBeforeReady = true;
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE", hint: expect.stringContaining("before ready") });

  state.exitBeforeReady = false;
  state.handledError = { error: "PII_PLUGIN_TIMEOUT", pluginId: "fixture" };
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT", pluginId: "fixture" });
  const warmWorker = state.workers.at(-1)!;
  expect(warmWorker.terminate).not.toHaveBeenCalled();

  state.handledError = null;
  expect(await runner.evaluate(plugins, "CUSTOM_TAG")).toBe(true);
  expect(state.workers.at(-1)).toBe(warmWorker);

  // Unhandled (non-coded WASM/OOM) worker error MUST terminate the worker and respawn cleanly
  state.unhandledError = { error: "PII_PLUGIN_FAILED", pluginId: "fixture" };
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_PLUGIN_FAILED", pluginId: "fixture" });
  expect(warmWorker.terminate).toHaveBeenCalledOnce();

  state.unhandledError = null;
  expect(await runner.evaluate(plugins, "CUSTOM_TAG")).toBe(true);
  expect(state.workers.at(-1)).not.toBe(warmWorker);
});

it("slices low-priority sandbox batches so high-priority chat preempts between slices", async () => {
  const runner = new PiiRunner({ maxLowPriorityBatchSlice: 2 }); runners.push(runner);
  state.holdFirst = true;
  const lowBatch = runner.evaluateBatchWithResult(plugins, ["low-1", "low-2", "low-3", "low-4"], { priority: "low" });
  await vi.waitFor(() => expect(state.releaseHeld).not.toBeNull());
  const highChat = runner.evaluateWithResult(plugins, "high-chat");
  state.releaseHeld?.();
  await Promise.all([lowBatch, highChat]);
  expect(state.messages.map((m) => m.texts ?? [m.text])).toEqual([
    ["low-1", "low-2"],
    ["high-chat"],
    ["low-3", "low-4"],
  ]);
});

it("rejects a malformed worker reply instead of returning an unverified output", async () => {
  state.malformed = true;
  const runner = new PiiRunner(); runners.push(runner);
  await expect(runner.evaluate(plugins, "PRIVATE_SAMPLE")).rejects.toMatchObject({ code: "PII_PLUGIN_FAILED" });
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();
  state.malformed = false;
  expect(await runner.evaluate(plugins, "recovered")).toBe(false);
});

it("never spawns the QuickJS worker for unmodified official builtins", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  const defaults = PII_DEFAULTS.map((plugin) => ({ id: plugin.id, code: compilePiiSource(plugin.source) }));
  const sample = "Email alice@example.com, call +86 13800138000, SSN: 219-09-9999, card 4111 1111 1111 1111";

  const result = await runner.evaluateWithResult(defaults, sample);
  expect(result.triggers.map((t) => [t.pluginId, t.triggered])).toEqual([
    ["builtin.secrets", false],
    ["builtin.emails", true],
    ["builtin.id-cards", true],
    ["builtin.phones", true],
    ["builtin.bank-cards", true],
  ]);

  const batch = await runner.evaluateBatchWithResult(defaults, [sample, "plain text"]);
  expect(batch.map((item) => item.triggers.some((t) => t.triggered))).toEqual([true, false]);
  expect(state.workers).toHaveLength(0);
  expect(state.messages).toHaveLength(0);
});

it("routes any 1-byte-modified builtin, mismatched builtin id, or custom id through the QuickJS worker", async () => {
  for (const builtin of PII_DEFAULTS) {
    state.workers.splice(0);
    state.messages.splice(0);
    const runner = new PiiRunner(); runners.push(runner);
    await runner.evaluateWithResult([{ id: builtin.id, code: compilePiiSource(builtin.source) + " " }], "hello");
    expect(state.workers).toHaveLength(1);
    expect(state.messages[0]!.plugins.map((p) => p.id)).toEqual([builtin.id]);
  }
  state.workers.splice(0);
  state.messages.splice(0);
  const runner = new PiiRunner(); runners.push(runner);
  const emailCode = compilePiiSource(PII_DEFAULTS[1].source);
  await runner.evaluateWithResult([
    { id: "custom.email-clone", code: emailCode },
    { id: "builtin.phones", code: emailCode },
  ], "alice@example.com");
  expect(state.workers).toHaveLength(1);
  expect(state.messages[0]!.plugins.map((p) => p.id)).toEqual(["custom.email-clone", "builtin.phones"]);
});

it("preserves native -> sandbox -> native and sandbox -> native -> sandbox order and sends only sandbox plugins to the worker", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  const secrets = { id: "builtin.secrets", code: compilePiiSource(PII_DEFAULTS[0].source) };
  const custom = { id: "custom.tag", code: "custom-code" };
  const emails = { id: "builtin.emails", code: compilePiiSource(PII_DEFAULTS[1].source) };
  const input = `sk-${"a".repeat(24)} CUSTOM_TAG alice@example.com`;

  expect(await runner.evaluateWithResult([secrets, custom, emails], input)).toEqual({
    triggers: [
      { pluginId: "builtin.secrets", triggered: true },
      { pluginId: "custom.tag", triggered: true },
      { pluginId: "builtin.emails", triggered: true },
    ],
  });
  expect(state.workers).toHaveLength(1);
  expect(state.messages[0]!.plugins).toEqual([custom]);

  const batch = await runner.evaluateBatchWithResult([secrets, custom, emails], [input, "clean"]);
  expect(batch[0]!.triggers.map((t) => [t.pluginId, t.triggered])).toEqual([
    ["builtin.secrets", true],
    ["custom.tag", true],
    ["builtin.emails", true],
  ]);
  expect(batch[1]!.triggers.map((t) => [t.pluginId, t.triggered])).toEqual([
    ["builtin.secrets", false],
    ["custom.tag", false],
    ["builtin.emails", false],
  ]);
  expect(state.messages[1]!.plugins).toEqual([custom]);
});

it("stops batch evaluation on first triggering window and preempts low-priority batches for interactive chat", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  const emails = { id: "builtin.emails", code: compilePiiSource(PII_DEFAULTS[1].source) };
  const nativeStop = await runner.evaluateBatchWithResult([emails], ["clean", "a@b.co", "c@d.co"], { stopOnTrigger: true });
  expect(nativeStop).toHaveLength(2);
  expect(nativeStop[1]!.triggers[0]!.triggered).toBe(true);

  const customStop = await runner.evaluateBatchWithResult(plugins, ["clean", "CUSTOM_TAG", "CUSTOM_TAG"], { stopOnTrigger: true });
  expect(customStop).toHaveLength(2);
  expect(state.messages[0]!.stopOnTrigger).toBe(true);

  const mixedStop = await runner.evaluateBatchWithResult([emails, ...plugins], ["clean", "a@b.co CUSTOM_TAG", "third@b.co CUSTOM_TAG"], { stopOnTrigger: true });
  expect(mixedStop).toHaveLength(2);
  expect(mixedStop[1]!.triggers).toEqual([{ pluginId: "builtin.emails", triggered: true }, { pluginId: "fixture", triggered: true }]);

  state.messages.splice(0);
  state.holdFirst = true;
  const p1 = runner.evaluateBatchWithResult(plugins, ["low-1"], { priority: "low" });
  await vi.waitFor(() => expect(state.releaseHeld).not.toBeNull());
  const p2 = runner.evaluateBatchWithResult(plugins, ["low-2"], { priority: "low" });
  const p3 = runner.evaluateWithResult(plugins, "high-chat");
  state.releaseHeld?.();
  await Promise.all([p1, p2, p3]);
  expect(state.messages.map((m) => m.texts?.[0] ?? m.text)).toEqual(["low-1", "high-chat", "low-2"]);
});

it("logs redacted error codes without leaking paths or secrets on sandbox init failure", async () => {
  const warn = vi.fn();
  const runner = new PiiRunner({ log: { warn } });
  runners.push(runner);

  state.initUnavailableReason = "ERR_INVALID_FILE_URL_PATH";
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", {
    reason: "ERR_INVALID_FILE_URL_PATH",
  });

  state.initUnavailableReason = "ENOENT: /Users/alice/secret.wasm";
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "UNKNOWN" });

  state.initUnavailableReason = null;
  state.exitBeforeReady = true;
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "EXIT_1" });

  state.exitBeforeReady = false;
  state.fail = true;
  state.failError = Object.assign(new TypeError("secret path /Users/alice"), { code: "ERR_WORKER_PATH" });
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "ERR_WORKER_PATH" });

  state.failError = new TypeError("secret path /Users/alice");
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "TypeError" });

  state.failError = "non-object-throw";
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "non-object-throw" });

  state.failError = { code: "bad space", name: "also bad" };
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "UNKNOWN" });

  state.failError = 42;
  await expect(runner.evaluate(plugins, "hello")).rejects.toMatchObject({ code: "PII_UNAVAILABLE" });
  expect(warn).toHaveBeenLastCalledWith("pii sandbox initialization failed", { reason: "UNKNOWN" });
});
