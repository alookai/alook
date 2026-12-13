import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PII_SOURCE_MAX_BYTES } from "@alook/shared";

const state = vi.hoisted(() => ({
  fail: false,
  stall: false,
  malformed: false,
  workers: [] as Array<{ terminate: () => Promise<number> }>,
  messages: [] as Array<{ taskId: number; text?: string; texts?: string[]; includeSteps?: boolean; plugins: Array<{ id: string; code: string }> }>,
}));
vi.mock("node:worker_threads", async () => {
  const { EventEmitter } = await import("node:events");
  return { Worker: class extends EventEmitter {
    constructor() {
      super();
      if (state.fail) throw new Error("PRIVATE_WORKER_FAILURE");
      state.workers.push(this);
      queueMicrotask(() => this.emit("message", { ready: true }));
    }
    ref() { return this; }
    unref() { return this; }
    terminate = vi.fn(async () => 0);
    postMessage(message: { taskId: number; text?: string; texts?: string[]; includeSteps?: boolean; plugins: Array<{ id: string; code: string }> }) {
      state.messages.push(message);
      queueMicrotask(() => {
        if (state.malformed) {
          this.emit("message", { taskId: message.taskId });
          return;
        }
        if (state.stall) {
          this.emit("message", { taskId: message.taskId, active: message.plugins[0]!.id });
          return;
        }
        if (Array.isArray(message.texts)) {
          this.emit("message", {
            taskId: message.taskId,
            results: message.texts.map((item) => ({
              text: item.replace("CUSTOM_TAG", "[CUSTOM]"),
              triggers: message.plugins.map((plugin) => ({ pluginId: plugin.id, triggered: item.includes("CUSTOM_TAG") })),
            })),
          });
          return;
        }
        const text = message.text ?? "";
        const next = text.replace("CUSTOM_TAG", "[CUSTOM]");
        const triggered = next !== text;
        this.emit("message", {
          taskId: message.taskId,
          text: next,
          triggers: message.plugins.map((plugin) => ({ pluginId: plugin.id, triggered })),
          ...(message.includeSteps
            ? { steps: triggered ? message.plugins.map((plugin) => ({ pluginId: plugin.id, triggered: true, after: next })) : [] }
            : {}),
        });
      });
    }
  } };
});
import { LEGACY_BANK_CARDS_SOURCE, LEGACY_SECRETS_SOURCE, PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiRunner } from "./evaluator.js";
import { LEGACY_ID_NUMBERS_SOURCE } from "./id-numbers.js";
import { LEGACY_PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";
const runners: PiiRunner[] = [];
const plugins = [{ id: "fixture", code: "fixture" }];
beforeEach(() => { state.fail = false; state.stall = false; state.malformed = false; state.workers.splice(0); state.messages.splice(0); });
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
  expect(await runner.evaluate(plugins, "recovered")).toBe("recovered");
});

it("terminates an unresponsive worker at the parent deadline and recovers the next evaluation", async () => {
  vi.useFakeTimers();
  state.stall = true;
  const runner = new PiiRunner(); runners.push(runner);
  const pending = runner.evaluate(plugins, "PRIVATE_SAMPLE");
  const rejected = expect(pending).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT", pluginId: "fixture" });
  await vi.advanceTimersByTimeAsync(251);
  await rejected;
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();
  state.stall = false;
  const recovered = runner.evaluate(plugins, "recovered");
  await vi.advanceTimersByTimeAsync(0);
  expect(await recovered).toBe("recovered");
  expect(state.workers).toHaveLength(2);
});

it("rejects a malformed worker reply instead of returning an unverified output", async () => {
  state.malformed = true;
  const runner = new PiiRunner(); runners.push(runner);
  await expect(runner.evaluate(plugins, "PRIVATE_SAMPLE")).rejects.toMatchObject({ code: "PII_PLUGIN_FAILED" });
  expect(state.workers[0]!.terminate).toHaveBeenCalledOnce();
  state.malformed = false;
  expect(await runner.evaluate(plugins, "recovered")).toBe("recovered");
});

it("never spawns the QuickJS worker for unmodified official builtins or exact legacy official sources", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  const defaults = PII_DEFAULTS.map((plugin) => ({ id: plugin.id, code: compilePiiSource(plugin.source) }));
  const sample = "Email alice@example.com, call +86 13800138000, SSN: 219-09-9999, card 4111 1111 1111 1111";

  const stepped = await runner.evaluateWithSteps(defaults, sample);
  expect(stepped.text).toBe("Email [REDACTED_EMAIL], call [REDACTED_PHONE], SSN: [REDACTED_ID_CARD], card [REDACTED_BANK_CARD]");
  expect(stepped.triggers.map((t) => [t.pluginId, t.triggered])).toEqual([
    ["builtin.secrets", false],
    ["builtin.emails", true],
    ["builtin.id-cards", true],
    ["builtin.phones", true],
    ["builtin.bank-cards", true],
  ]);
  expect(stepped.steps?.map((s) => s.pluginId)).toEqual([
    "builtin.emails",
    "builtin.id-cards",
    "builtin.phones",
    "builtin.bank-cards",
  ]);

  const batch = await runner.evaluateBatchWithResult(defaults, [sample, "plain text"]);
  expect(batch.map((item) => item.text)).toEqual([stepped.text, "plain text"]);

  const legacyBuiltins = [
    { id: "builtin.secrets", code: compilePiiSource(LEGACY_SECRETS_SOURCE) },
    { id: "builtin.id-cards", code: compilePiiSource(LEGACY_ID_NUMBERS_SOURCE) },
    { id: "builtin.phones", code: compilePiiSource(LEGACY_PHONE_NUMBERS_SOURCE) },
    { id: "builtin.bank-cards", code: compilePiiSource(LEGACY_BANK_CARDS_SOURCE) },
  ];
  expect(await runner.evaluate(legacyBuiltins, 'DB_PASSWORD="aB12345678" SSN: 219-09-9999 +86 13800138000 4111 1111 1111 1111'))
    .toBe('DB_PASSWORD="[REDACTED_SECRET]" SSN: [REDACTED_ID_CARD] [REDACTED_PHONE] [REDACTED_BANK_CARD]');

  expect(state.workers).toHaveLength(0);
  expect(state.messages).toHaveLength(0);
});

it("routes any 1-byte-modified builtin, mismatched builtin id, or custom id through the QuickJS worker", async () => {
  for (const builtin of PII_DEFAULTS) {
    state.workers.splice(0);
    state.messages.splice(0);
    const runner = new PiiRunner(); runners.push(runner);
    const modifiedCode = compilePiiSource(builtin.source) + " ";
    await runner.evaluateWithResult([{ id: builtin.id, code: modifiedCode }], "hello");
    expect(state.workers).toHaveLength(1);
    expect(state.messages).toHaveLength(1);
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

it("preserves exact native -> sandbox -> native order and sends only sandbox plugins to the worker", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  const secrets = { id: "builtin.secrets", code: compilePiiSource(PII_DEFAULTS[0].source) };
  const custom = { id: "custom.tag", code: "custom-code" };
  const emails = { id: "builtin.emails", code: compilePiiSource(PII_DEFAULTS[1].source) };
  const input = `sk-${"a".repeat(24)} CUSTOM_TAG alice@example.com`;

  const res = await runner.evaluateWithSteps([secrets, custom, emails], input);
  expect(res).toEqual({
    text: "[REDACTED_API_KEY] [CUSTOM] [REDACTED_EMAIL]",
    triggers: [
      { pluginId: "builtin.secrets", triggered: true },
      { pluginId: "custom.tag", triggered: true },
      { pluginId: "builtin.emails", triggered: true },
    ],
    steps: [
      { pluginId: "builtin.secrets", triggered: true, after: "[REDACTED_API_KEY] CUSTOM_TAG alice@example.com" },
      { pluginId: "custom.tag", triggered: true, after: "[REDACTED_API_KEY] [CUSTOM] alice@example.com" },
      { pluginId: "builtin.emails", triggered: true, after: "[REDACTED_API_KEY] [CUSTOM] [REDACTED_EMAIL]" },
    ],
  });
  expect(state.workers).toHaveLength(1);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]!.plugins).toEqual([custom]);

  const batch = await runner.evaluateBatchWithResult([secrets, custom, emails], [input, "clean"]);
  expect(batch.map((item) => item.text)).toEqual([
    "[REDACTED_API_KEY] [CUSTOM] [REDACTED_EMAIL]",
    "clean",
  ]);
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
  expect(state.messages).toHaveLength(2);
  expect(state.messages[1]!.plugins).toEqual([custom]);
});

it("handles sandbox -> native -> sandbox pipelines and stops cleanly on mid-pipeline native PII_OUTPUT_TOO_LARGE", async () => {
  const runner = new PiiRunner(); runners.push(runner);
  const customA = { id: "custom.a", code: "custom-a" };
  const emails = { id: "builtin.emails", code: compilePiiSource(PII_DEFAULTS[1].source) };
  const customB = { id: "custom.b", code: "custom-b" };

  const ok = await runner.evaluateWithSteps([customA, emails, customB], "CUSTOM_TAG alice@example.com");
  expect(ok.text).toBe("[CUSTOM] [REDACTED_EMAIL]");
  expect(ok.triggers.map((t) => [t.pluginId, t.triggered])).toEqual([
    ["custom.a", true],
    ["builtin.emails", true],
    ["custom.b", false],
  ]);
  expect(state.workers).toHaveLength(1);
  expect(state.messages).toHaveLength(2);
  expect(state.messages[0]!.plugins).toEqual([customA]);
  expect(state.messages[1]!.plugins).toEqual([customB]);

  state.messages.splice(0);
  const overflowing = "a".repeat(65530) + " a@b.co";
  await expect(runner.evaluateWithResult([customA, emails, customB], overflowing))
    .rejects.toMatchObject({ code: "PII_OUTPUT_TOO_LARGE", pluginId: "builtin.emails" });
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]!.plugins).toEqual([customA]);
  expect(state.workers[0]!.terminate).not.toHaveBeenCalled();

  expect(await runner.evaluate([customB], "CUSTOM_TAG")).toBe("[CUSTOM]");
  expect(state.workers).toHaveLength(1);
});
