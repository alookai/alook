import { afterAll, expect, it } from "vitest";
import { compilePiiSource, PiiRunner } from "./evaluator.js";
import { PII_DEFAULTS } from "./defaults.js";

const runner = new PiiRunner();
afterAll(async () => { await runner.close(); });
const node = (id: string, source: string) => ({ id, code: compilePiiSource(source) });

it("evaluates pure boolean plugins in order without mutating input", async () => {
  const result = await runner.evaluateWithResult([
    node("first", 'export default (text: string) => text.includes("secret");'),
    node("second", 'export default () => false;'),
    node("third", 'export default (text: string) => text.length > 0;'),
  ], "secret");
  expect(result).toEqual({
    triggers: [
      { pluginId: "first", triggered: true },
      { pluginId: "second", triggered: false },
      { pluginId: "third", triggered: true },
    ],
  });
});

it.each([
  "null",
  "undefined",
  "[]",
  "{}",
  "1",
  "0",
  "Promise.resolve(true)",
  "Promise.resolve(false)",
  '({ foo: 1 })',
  '({ text: "x" })',
  '({ triggered: true })',
  '({ text: 123, triggered: false })',
  '({ text: "x", triggered: "yes" })',
  '({ text: "x", triggered: false, then() {} })',
])("rejects invalid runtime result %s with PII_INVALID_RESULT without exposing raw text", async (value) => {
  const result = runner.evaluateWithResult([node("bad", `export default () => ${value};`)], "PRIVATE_INPUT");
  await expect(result).rejects.toMatchObject({ code: "PII_INVALID_RESULT", pluginId: "bad" });
  await expect(result).rejects.not.toThrow("PRIVATE_INPUT");
});

it("supports legacy string and { text, triggered } filters at runtime while rejecting them under strictBoolean", async () => {
  const legacyString = node("legacy-str", 'export default (text: string) => text.replace(/secret/gi, "[REDACTED]");');
  const legacyEmpty = node("legacy-empty", 'export default () => "";');
  const legacyObj = node("legacy-obj", 'export default (text: string) => ({ text, triggered: text.includes("secret") });');
  const legacyObjRewrite = node("legacy-obj-rw", 'export default (text: string) => ({ text: text.replace(/secret/gi, "X"), triggered: false });');

  expect(await runner.evaluateWithResult([legacyString, legacyEmpty, legacyObj, legacyObjRewrite], "contains SECRET value")).toEqual({
    triggers: [
      { pluginId: "legacy-str", triggered: true },
      { pluginId: "legacy-empty", triggered: true },
      { pluginId: "legacy-obj", triggered: false },
      { pluginId: "legacy-obj-rw", triggered: true },
    ],
  });
  expect(await runner.evaluateWithResult([legacyEmpty], "")).toEqual({
    triggers: [{ pluginId: "legacy-empty", triggered: false }],
  });
  expect(await runner.evaluateWithResult([legacyString, legacyObj], "contains secret value")).toEqual({
    triggers: [
      { pluginId: "legacy-str", triggered: true },
      { pluginId: "legacy-obj", triggered: true },
    ],
  });
  expect(await runner.evaluateWithResult([legacyString, legacyObj, legacyObjRewrite], "clean text")).toEqual({
    triggers: [
      { pluginId: "legacy-str", triggered: false },
      { pluginId: "legacy-obj", triggered: false },
      { pluginId: "legacy-obj-rw", triggered: false },
    ],
  });

  for (const plugin of [legacyString, legacyEmpty, legacyObj]) {
    await expect(runner.evaluateBatchWithResult([plugin], ["clean text"], { strictBoolean: true }))
      .rejects.toMatchObject({ code: "PII_INVALID_RESULT", pluginId: plugin.id });
  }
});

it("does not expose partial trigger results or text when a later plugin throws", async () => {
  await expect(runner.evaluateWithResult([
    node("hit", "export default () => true;"),
    node("fail", "export default (text: string) => { throw new Error(text); };"),
  ], "PRIVATE_INPUT")).rejects.toMatchObject({ code: "PII_PLUGIN_FAILED", pluginId: "fail", message: "PII_PLUGIN_FAILED: fail" });
});

it.each(PII_DEFAULTS)("builtin $id reports false for ordinary text", async (plugin) => {
  expect(await runner.evaluateWithResult([node(plugin.id, plugin.source)], "ordinary reference"))
    .toEqual({ triggers: [{ pluginId: plugin.id, triggered: false }] });
});

it.each(["pk_live_", "pk_test_", "sk_live_", "sk_test_", "rk_live_", "rk_test_", "sb_publishable_", "sb_secret_", "whsec_"])
  ("blocks synthetic %s values and allows short/embedded references", async (prefix) => {
    const key = prefix + "Ab9x".repeat(25), plugin = PII_DEFAULTS[0];
    const nodes = [node(plugin.id, plugin.source)];
    expect(await runner.evaluateWithResult(nodes, `key: "${key}".`)).toEqual({ triggers: [{ pluginId: plugin.id, triggered: true }] });
    for (const text of [prefix + "short", "reference_" + key]) {
      expect(await runner.evaluateWithResult(nodes, text)).toEqual({ triggers: [{ pluginId: plugin.id, triggered: false }] });
    }
  });

it("retains recognized provider families alongside the expanded publishable/secret formats", async () => {
  const keys = [
    "sk-proj-" + "a".repeat(32), "sk-ant-" + "a".repeat(32), "sk-or-" + "a".repeat(32),
    "ghp_" + "a".repeat(36), "github_pat_" + "a".repeat(48), "glpat-" + "a".repeat(24),
    "AIza" + "a".repeat(35), "xoxb-" + "a".repeat(24), "AKIA" + "A1".repeat(8),
    "hf_" + "a".repeat(32), "gsk_" + "a".repeat(48), "xai-" + "a".repeat(48),
    "npm_" + "a".repeat(36), "pypi-" + "a".repeat(54), "dop_v1_" + "a".repeat(64),
    "SG." + "a".repeat(22) + "." + "b".repeat(43), "cmk_" + "a".repeat(24),
    "pk_test_" + "ZXhhbXBsZS5hY2NvdW50cy5kZXYk", "pk_live_" + "aB1+/".repeat(8) + "==",
  ];
  const plugin = PII_DEFAULTS[0];
  for (const key of keys) {
    expect(await runner.evaluateWithResult([node(plugin.id, plugin.source)], key)).toEqual({ triggers: [{ pluginId: plugin.id, triggered: true }] });
  }
});

it("isolates plugins across reused sandboxes, blocks prototype pollution, and evaluates multi-field batches", async () => {
  const writer = node("writer", 'export default () => { (globalThis as Record<string, unknown>).leaked = "secret"; return true; };');
  const reader = node("reader", 'export default () => Boolean((globalThis as Record<string, unknown>).leaked);');
  const polluter = node("polluter", 'export default () => { (Object.prototype as Record<string, unknown>).polluted = "yes"; return false; };');

  expect(await runner.evaluateWithResult([writer, reader], "one")).toEqual({
    triggers: [{ pluginId: "writer", triggered: true }, { pluginId: "reader", triggered: false }],
  });
  expect(await runner.evaluateWithResult([writer, reader], "two")).toEqual({
    triggers: [{ pluginId: "writer", triggered: true }, { pluginId: "reader", triggered: false }],
  });

  await expect(runner.evaluateWithResult([polluter], "check")).rejects.toMatchObject({ code: "PII_PLUGIN_FAILED", pluginId: "polluter" });
  expect(await runner.evaluateWithResult([reader], "after-pollute")).toEqual({
    triggers: [{ pluginId: "reader", triggered: false }],
  });

  const builtins = PII_DEFAULTS.map((plugin) => node(plugin.id, plugin.source));
  const batch = await runner.evaluateBatchWithResult(builtins, [
    "Contact owner@company.cn",
    "Ordinary option label",
    `Rotate sk_test_${"a".repeat(32)}`,
  ]);
  expect(batch[0]!.triggers.filter((t) => t.triggered).map((t) => t.pluginId)).toEqual(["builtin.emails"]);
  expect(batch[1]!.triggers.filter((t) => t.triggered)).toEqual([]);
  expect(batch[2]!.triggers.filter((t) => t.triggered).map((t) => t.pluginId)).toEqual(["builtin.secrets"]);
});
