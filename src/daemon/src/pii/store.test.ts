import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiiStore } from "./store.js";
import { compilePiiSource, evaluatePii, PiiRunner } from "./evaluator.js";
import { LEGACY_BUILTIN_SOURCE_SHA256, PII_DEFAULTS } from "./defaults.js";
import { PHONE_NUMBER_PLANS } from "./phone-number-plans.js";

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, readFileSync: vi.fn(original.readFileSync) };
});
vi.mock("./evaluator.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./evaluator.js")>();
  return { ...original, compilePiiSource: vi.fn(original.compilePiiSource) };
});

const directories: string[] = [];
const stores: PiiStore[] = [];
const storeAt = (path: string) => { const store = new PiiStore(path); stores.push(store); return store; };
const create = () => {
  const directory = mkdtempSync(join(tmpdir(), "pii-test-"));
  directories.push(directory);
  const path = join(directory, "machine");
  return { store: storeAt(path), path };
};
const fileFor = (path: string, botId = "a") => join(path, botId, "pii", "pipelines.json");
afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
  directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true }));
});

describe("PII pipeline", () => {
  it("composes TS boolean modules in order, isolates bots, skips disabled nodes and retains explicit deletion", async () => {
    const { store, path } = create();
    let snapshot = store.list("a");
    for (const plugin of snapshot.plugins) {
      const result = await store.manage("a", { action: "remove", pluginId: plugin.id, expectedRevision: snapshot.revision });
      if (result.status !== "complete") throw new Error("remove failed");
      snapshot = result.snapshot;
    }
    expect(storeAt(path).list("a").plugins).toEqual([]);
    expect(store.list("b").plugins).toHaveLength(5);
    snapshot = await store.local("a", { action: "add", name: "first", description: "block seed", source: 'export default (text: string): boolean => text.includes("seed");' });
    snapshot = await store.local("a", { action: "add", name: "second", description: "block second", source: 'export default function(text: string): boolean { return text.includes("other"); }' });
    expect(await store.filter("a", "seed")).toBe(true);
    expect(await store.filter("b", "seed")).toBe(false);
    expect(await store.manage("a", { action: "setEnabled", pluginId: snapshot.plugins[0]!.id, enabled: false, expectedRevision: snapshot.revision - 1 })).toMatchObject({ status: "error", code: "PII_CONFLICT", snapshot });
    expect(await store.manage("a", { action: "setEnabled", pluginId: snapshot.plugins[0]!.id, enabled: false, expectedRevision: snapshot.revision })).toMatchObject({ status: "complete" });
    expect(await storeAt(path).filter("a", "seed")).toBe(false);
    expect(readFileSync(fileFor(path), "utf8")).toContain("export default");
    expect(snapshot.plugins[0]).not.toHaveProperty("source");
  });

  it("does not lose concurrent additions and rejects non-boolean, legacy, multiline-crashing, or host-accessing plugins at save time", async () => {
    const { store } = create();
    const input = { action: "add" as const, name: "extra", description: "allow all", source: "export default () => false;" };
    await Promise.all([store.local("a", input), store.local("a", input)]);
    const snapshot = store.list("a");
    expect(snapshot.plugins).toHaveLength(7);
    expect(new Set(snapshot.plugins.map((plugin) => plugin.id)).size).toBe(7);

    // Rejects legacy string, legacy { text, triggered }, non-boolean, async, host-access, and multiline-crashing filters
    for (const source of [
      'export default (text: string) => text;',
      'export default (text: string) => ({ text, triggered: false });',
      "export default () => 1;",
      "export default async () => true;",
      "export default () => process.env;",
      'import fs from "node:fs"; export default () => fs.readFileSync("x");',
      'export default (text: string) => { if (text.includes("\\n")) throw new Error("multiline crash"); return false; };',
    ]) {
      await expect(store.local("a", { ...input, source })).rejects.toMatchObject({ code: expect.stringMatching(/^PII_/) });
    }
    await expect(store.local("a", { ...input, source: 'export default (text: string) => ({ text, triggered: false });' }))
      .rejects.toMatchObject({
        code: "PII_INVALID_RESULT",
        message: expect.stringContaining("boolean"),
        hint: expect.stringContaining("(text: string) => boolean"),
      });
    expect(store.list("a")).toEqual(snapshot);
  });

  it("previews at a captured revision returning unchanged text + triggeredFilters without persisting input or defaults", async () => {
    const { store, path } = create();
    const file = fileFor(path);
    expect(existsSync(path)).toBe(false);
    expect(await store.manage("a", { action: "preview", text: "person@company.cn", expectedRevision: 0 }))
      .toMatchObject({ status: "complete", output: "person@company.cn", snapshot: { revision: 0 }, triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }] });
    expect(existsSync(path)).toBe(false);
    const snapshot = await store.local("a", { action: "add", name: "last", description: "match company", source: 'export default (text: string) => text.includes("company.cn");' });
    const before = readFileSync(file, "utf8");
    const pending = store.manage("a", { action: "preview", text: "person@company.cn", expectedRevision: snapshot.revision });
    const changed = await store.manage("a", { action: "setEnabled", pluginId: "builtin.emails", enabled: false, expectedRevision: snapshot.revision });
    expect(changed.status).toBe("complete");
    expect(await pending).toEqual({
      status: "complete",
      output: "person@company.cn",
      snapshot,
      triggeredFilters: snapshot.plugins.filter(p => p.id === "builtin.emails" || p.name === "last").map(({ id, name }) => ({ id, name })),
    });
    expect(await store.manage("a", { action: "preview", text: "person@company.cn", expectedRevision: snapshot.revision }))
      .toMatchObject({ status: "error", code: "PII_CONFLICT", snapshot: { revision: snapshot.revision + 1 } });
    const after = readFileSync(file, "utf8");
    expect(after).not.toBe(before);
    expect(after).not.toContain("person@company.cn");
    expect(await store.manage("a", { action: "preview", text: "ordinary text", expectedRevision: snapshot.revision + 1 }))
      .toMatchObject({ status: "complete", output: "ordinary text", triggeredFilters: [] });
    expect(readFileSync(file, "utf8")).toBe(after);
  });

  it("previews empty chains and returns bounded safe failures with actionable hints and no state writes", async () => {
    const { store, path } = create();
    let snapshot = store.list("a");
    for (const plugin of snapshot.plugins) {
      const result = await store.manage("a", { action: "remove", pluginId: plugin.id, expectedRevision: snapshot.revision });
      if (result.status !== "complete") throw new Error("remove failed");
      snapshot = result.snapshot;
    }
    expect(await store.manage("a", { action: "preview", text: "unchanged", expectedRevision: snapshot.revision }))
      .toEqual({ status: "complete", output: "unchanged", snapshot, triggeredFilters: [] });
    snapshot = await store.local("a", {
      action: "add",
      name: "fixture",
      description: "safe error fixtures",
      source: 'export default (text: string) => { if(text==="loop"){while(true){}} if(text==="number")return 1 as unknown as boolean; if(text==="private-error-text")throw new Error(text); return false; };',
    });
    const before = readFileSync(fileFor(path), "utf8");
    for (const [text, code] of [["number", "PII_INVALID_RESULT"], ["loop", "PII_PLUGIN_FAILED"], ["private-error-text", "PII_PLUGIN_FAILED"]] as const) {
      const result = await store.manage("a", { action: "preview", text, expectedRevision: snapshot.revision });
      expect(result).toMatchObject({ status: "error", code });
      expect(result).not.toHaveProperty("output");
      expect(JSON.stringify(result)).not.toContain(text);
    }
    await expect(store.filter("a", "number")).rejects.toMatchObject({
      code: "PII_INVALID_RESULT",
      pluginName: "fixture",
      hint: expect.stringContaining("Home -> Privacy"),
    });
    expect(await store.manage("a", { action: "preview", text: "€".repeat(400), expectedRevision: snapshot.revision }))
      .toEqual({ status: "error", code: "PII_INVALID_REQUEST" });
    expect(readFileSync(fileFor(path), "utf8")).toBe(before);
  });

  it("keeps existing on-disk legacy string and { text, triggered } custom filters working at runtime without rewriting text", async () => {
    const { store, path } = create();
    const dir = join(path, "moose-bot", "pii");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pipelines.json"), JSON.stringify({
      version: 1,
      revision: 3,
      plugins: [
        { id: "legacy-str", name: "Legacy String", description: "Redacts secret", enabled: true, source: 'export default (text: string) => text.replace(/secret/gi, "[REDACTED]");' },
        { id: "legacy-obj", name: "Legacy Obj", description: "Detects token", enabled: true, source: 'export default (text: string) => ({ text, triggered: text.includes("token_xyz") });' },
      ],
    }));

    expect(await store.filterWithResult("moose-bot", "my secret value")).toEqual({
      text: "my secret value",
      triggeredFilters: [{ id: "legacy-str", name: "Legacy String" }],
    });
    expect(await store.filterWithResult("moose-bot", "use token_xyz here")).toEqual({
      text: "use token_xyz here",
      triggeredFilters: [{ id: "legacy-obj", name: "Legacy Obj" }],
    });
    expect(await store.filterWithResult("moose-bot", "totally clean")).toEqual({
      text: "totally clean",
      triggeredFilters: [],
    });
    expect(await store.filterBatchWithResult("moose-bot", ["clean", "my secret"])).toEqual({
      texts: ["clean", "my secret"],
      triggeredFilters: [{ id: "legacy-str", name: "Legacy String" }],
    });
    expect(await store.manage("moose-bot", { action: "preview", text: "my secret", expectedRevision: 3 }))
      .toMatchObject({ status: "complete", output: "my secret", triggeredFilters: [{ id: "legacy-str", name: "Legacy String" }] });

    // New registrations via store.local still strictly reject legacy string / object shapes.
    await expect(store.local("moose-bot", {
      action: "add",
      name: "New Legacy Str",
      description: "rejected",
      source: 'export default (text: string) => text.replace(/secret/gi, "[X]");',
    })).rejects.toMatchObject({ code: "PII_INVALID_RESULT" });
    await expect(store.local("moose-bot", {
      action: "add",
      name: "New Legacy Obj",
      description: "rejected",
      source: 'export default (text: string) => ({ text, triggered: text.includes("secret") });',
    })).rejects.toMatchObject({ code: "PII_INVALID_RESULT" });
  });

  it("auto-upgrades unmodified legacy on-disk builtin.* pipelines.json seamlessly while preserving enabled toggles and order", async () => {
    const { path } = create();
    const dir = join(path, "legacy-bot", "pii");
    mkdirSync(dir, { recursive: true });
    // Exact unmodified v2 builtin.emails source (SHA-256 8cc97e8d...) returning legacy { text, triggered }
    const oldEmailSource = String.raw`export default (text: string) => { let triggered = false; const output = text.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9-])/g, value => /\.(?:png|jpe?g|gif|webp|svg|txt|md|tsx?|jsx?|json|css|log)$/i.test(value) ? value : (triggered = true, "[REDACTED_EMAIL]")); return { text: output, triggered }; };`;
    const file = join(dir, "pipelines.json");
    writeFileSync(file, JSON.stringify({
      version: 1,
      revision: 7,
      plugins: [
        { id: "builtin.emails", name: "Email addresses", description: "Redacts email addresses.", enabled: true, source: oldEmailSource },
        { id: "builtin.bank-cards", name: "Bank cards", description: "Redacts bank card numbers.", enabled: false, source: PII_DEFAULTS[4].source },
        { id: "custom-1", name: "Custom", description: "Blocks token", enabled: true, source: 'export default (text: string) => text.includes("SECRET_X");' },
      ],
    }));

    const store = storeAt(path);
    const snap = store.list("legacy-bot");
    expect(snap.revision).toBe(7);
    expect(snap.plugins.map((p) => [p.id, p.enabled])).toEqual([
      ["builtin.emails", true],
      ["builtin.bank-cards", false],
      ["custom-1", true],
    ]);
    expect(snap.plugins[0]!.description).toBe("Blocks email addresses.");
    expect(await store.filter("legacy-bot", "alice@example.com")).toBe(true);
    expect(await store.filter("legacy-bot", "clean ordinary text")).toBe(false);
    expect(await store.filter("legacy-bot", "4111 1111 1111 1111")).toBe(false);
    expect(await store.filter("legacy-bot", "SECRET_X")).toBe(true);
    // Persisted file was upgraded to the new boolean built-in source
    const saved = JSON.parse(readFileSync(file, "utf8")) as { plugins: Array<{ id: string; source: string }> };
    expect(saved.plugins[0]!.source).toBe(PII_DEFAULTS[1].source);

    // Pre-Dec-8 #1068 v1 builtin.phones hash is registered in LEGACY_BUILTIN_SOURCE_SHA256, and legacy builtin.phones auto-upgrades AND persists even when preview() is the very first load!
    expect(LEGACY_BUILTIN_SOURCE_SHA256.get("builtin.phones")?.has("7103e999a195b5703dc9d3e1d747caaf04afad819c9d96952b1ca57c97069265")).toBe(true);
    const v1PhonesSource = "const plans=" + JSON.stringify(PHONE_NUMBER_PLANS) + ";\n" + String.raw`
export default (text: string) => {
  let triggered = false;
  const patterns = new Map();
  const valid = (digits, plan) => {
    if (!patterns.has(plan)) patterns.set(plan, new RegExp("^(?:" + plan[1] + ")$"));
    return patterns.get(plan).test(digits);
  };
  const international = value => {
    const digits = value.replace(/\(0\)/g, "").replace(/\D/g, "");
    return digits.length <= 15 && plans.some(plan => digits.startsWith(plan[0]) && valid(digits.slice(plan[0].length), plan));
  };
  const national = value => {
    if (/^[+＋]/.test(value)) return international(value);
    const digits = value.replace(/\D/g, "");
    if (digits.startsWith("00")) return international(digits.slice(2));
    if (digits.length < 6 || digits.length > 15) return false;
    return plans.some(plan => valid(digits, plan) || (plan[2] && valid(digits.replace(new RegExp("^(?:" + plan[2] + ")"), ""), plan)));
  };
  const redact = () => { triggered = true; return "[REDACTED_PHONE]"; };
  let output = text.replace(/(?<![\p{L}\p{N}_@/.-])[+＋]\d[\d ().-]{3,48}\d(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/gu, value => international(value) ? redact() : value);
  output = output.replace(/(?<![\p{L}\p{N}_])((?:phone(?:[ _-]?(?:number|no))?|telephone|tel|mobile(?:[ _-]?(?:number|no))?|cell(?:[ _-]?(?:phone|number|no))?|telefon|téléphone|teléfono|telefone|celular|телефон|手机号?|电话|電話|携帯|휴대폰|전화)["']?[ \t]*(?:[:=：][ \t]*["']?[ \t]*|[ \t]+))((?:[+＋]?\d|\(\d{1,5}\))[\d ().-]{3,48}\d)(?![\p{L}\p{N}_@/-]|[ ().-]*\d)/giu, (all, prefix, value) => national(value) ? prefix + redact() : all);
  output = output.replace(/(?<![A-Za-z0-9_./-])(?:1[ .-]?)?(?:\([2-9]\d{2}\)[ .-]?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}(?![A-Za-z0-9_/-])/g, redact);
  output = output.replace(/(?<![A-Za-z0-9])(?:\+?86[- ]?)?1[3-9]\d{9}(?![A-Za-z0-9])/g, (value, offset) => {
    const before=output.slice(0,offset).match(/[a-fA-F0-9-]+$/)?.[0]||"", after=output.slice(offset+value.length).match(/^[a-fA-F0-9-]+/)?.[0]||"";
    const whole=before+value+after;
    return /^[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}$/.test(whole)||/^[a-fA-F0-9]{32,}$/.test(whole)?value:redact();
  });
  return { text: output, triggered };
};`;
    expect(createHash("sha256").update(v1PhonesSource).digest("hex"))
      .toBe("efb042028093995cc303021c2780973aa16b4906add556cd1507a631ea011e06");
    const previewDir = join(path, "legacy-preview-bot", "pii");
    mkdirSync(previewDir, { recursive: true });
    const previewFile = join(previewDir, "pipelines.json");
    writeFileSync(previewFile, JSON.stringify({
      version: 1,
      revision: 4,
      plugins: [
        { id: "builtin.phones", name: "Phone numbers", description: "Redacts phone numbers.", enabled: true, source: v1PhonesSource },
      ],
    }));
    const previewStore = storeAt(path);
    const previewRes = await previewStore.manage("legacy-preview-bot", {
      action: "preview",
      text: "Call +1 (202) 555-0123",
      expectedRevision: 4,
    });
    expect(previewRes).toMatchObject({
      status: "complete",
      output: "Call +1 (202) 555-0123",
      triggeredFilters: [{ id: "builtin.phones", name: "Phone numbers" }],
    });
    const persistedPreview = JSON.parse(readFileSync(previewFile, "utf8")) as { plugins: Array<{ id: string; description: string; source: string }> };
    expect(persistedPreview.plugins[0]!.source).toBe(PII_DEFAULTS[3].source);
    expect(persistedPreview.plugins[0]!.description).toBe("Blocks phone numbers.");
  });

  it("fails closed on corrupt and missing established config", async () => {
    const { store, path } = create();
    store.list("a");
    writeFileSync(fileFor(path), "invalid");
    await expect(storeAt(path).filter("a", "private input")).rejects.toThrow("PII_CONFIG_UNAVAILABLE");
    expect(await storeAt(path).manage("a", { action: "list" })).toEqual({ status: "error", code: "PII_UNAVAILABLE" });
    rmSync(fileFor(path));
    expect(() => storeAt(path).list("a")).toThrow("PII_CONFIG_UNAVAILABLE");
  });

  it("reads and writes only the selected bot file, even when another bot file is corrupt or missing", async () => {
    const { store, path } = create();
    const a = store.list("a");
    const b = store.list("b");
    const bFile = fileFor(path, "b");
    const bBytes = readFileSync(bFile, "utf8");
    const added = await store.local("a", { action: "add", name: "a-only", description: "only A", source: 'export default (text: string) => text.includes("ALPHA_ONLY");' });
    expect(added.revision).toBe(a.revision + 1);
    expect(readFileSync(bFile, "utf8")).toBe(bBytes);
    expect(store.list("b")).toEqual(b);
    expect(JSON.parse(readFileSync(fileFor(path), "utf8"))).toMatchObject({ version: 1, revision: 1 });
    expect(existsSync(join(path, "pii", "pipelines.json"))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(fileFor(path)).mode & 0o777).toBe(0o600);
      expect(statSync(join(path, "a", "pii")).mode & 0o777).toBe(0o700);
    }
    writeFileSync(bFile, "corrupt B");
    expect(await storeAt(path).filter("a", "ALPHA_ONLY")).toBe(true);
    await expect(storeAt(path).filter("b", "ALPHA_ONLY")).rejects.toThrow("PII_CONFIG_UNAVAILABLE");
    rmSync(bFile);
    expect(await storeAt(path).filter("a", "ALPHA_ONLY")).toBe(true);
    expect(() => storeAt(path).list("b")).toThrow("PII_CONFIG_UNAVAILABLE");
    writeFileSync(bFile, bBytes);
    writeFileSync(fileFor(path), "corrupt A");
    expect(await storeAt(path).filter("b", "ALPHA_ONLY")).toBe(false);
  });

  it("keeps the same bot isolated across daemon roots and rejects unsafe path segments before touching disk", async () => {
    const first = create();
    const second = create();
    const defaults = second.store.list("a");
    await first.store.local("a", { action: "add", name: "first", description: "first daemon only", source: 'export default (text: string) => text.includes("seed");' });
    expect(await first.store.filter("a", "seed")).toBe(true);
    expect(await second.store.filter("a", "seed")).toBe(false);
    expect(second.store.list("a")).toEqual(defaults);
    const fresh = create();
    const parentBefore = readdirSync(join(fresh.path, ".."));
    for (const id of ["", ".", "..", "../a", "a/b", "a\\b", "/tmp/a", "a".repeat(129), "a\0b"]) {
      expect(() => fresh.store.list(id)).toThrow("PII_INVALID_REQUEST");
      await expect(fresh.store.local(id, { action: "add", name: "safe", description: "allow", source: "export default () => false;" })).rejects.toThrow("PII_INVALID_REQUEST");
    }
    expect(existsSync(fresh.path)).toBe(false);
    expect(readdirSync(join(fresh.path, ".."))).toEqual(parentBefore);
  });

  it("reuses loaded configuration and compiled filters without disk reads or compilation on repeated sends", async () => {
    const { store, path } = create();
    store.list("a");
    const restarted = storeAt(path);
    expect(await restarted.filter("a", "person@company.cn")).toBe(true);
    const reads = vi.mocked(readFileSync).mock.calls.length;
    const compilations = vi.mocked(compilePiiSource).mock.calls.length;
    for (let i = 0; i < 3; i++) expect(await restarted.filter("a", "person@company.cn")).toBe(true);
    expect(vi.mocked(readFileSync).mock.calls).toHaveLength(reads);
    expect(vi.mocked(compilePiiSource).mock.calls).toHaveLength(compilations);
    const changed = await restarted.manage("a", { action: "setEnabled", pluginId: "builtin.emails", enabled: false, expectedRevision: 0 });
    expect(changed.status).toBe("complete");
    expect(await restarted.filter("a", "person@company.cn")).toBe(false);
    const afterChange = vi.mocked(compilePiiSource).mock.calls.length;
    expect(await restarted.filter("a", "person@company.cn")).toBe(false);
    expect(vi.mocked(compilePiiSource).mock.calls).toHaveLength(afterChange);
    expect(vi.mocked(readFileSync).mock.calls).toHaveLength(reads);
    expect(await storeAt(path).filter("a", "person@company.cn")).toBe(false);
  });

  it("publishes a new memory snapshot only after persistence succeeds", async () => {
    const { store, path } = create();
    const before = store.list("a");
    const file = fileFor(path);
    const persisted = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file);
    expect(await store.manage("a", { action: "setEnabled", pluginId: "builtin.emails", enabled: false, expectedRevision: before.revision }))
      .toEqual({ status: "error", code: "PII_UNAVAILABLE" });
    await expect(store.local("a", { action: "add", name: "unpersisted", description: "must not apply", source: "export default () => true;" })).rejects.toThrow("PII_CONFIG_UNAVAILABLE");
    expect(store.list("a")).toEqual(before);
    expect(await store.filter("a", "person@company.cn")).toBe(true);
    await expect(storeAt(path).filter("a", "person@company.cn")).rejects.toThrow("PII_CONFIG_UNAVAILABLE");
    rmSync(file, { recursive: true });
    writeFileSync(file, persisted);
    expect(storeAt(path).list("a")).toEqual(before);
  });

  it("reuses only the engine, isolates globals, serializes jobs and recovers queued work after failure", async () => {
    const runner = new PiiRunner();
    const node = (source: string) => [{ id: "fixture", code: compilePiiSource(source) }];
    const isolated = node("export default () => { const prev = Boolean((globalThis as Record<string, unknown>).marker); (globalThis as Record<string, unknown>).marker = 1; return prev; };");
    try {
      expect(await runner.evaluate(isolated, "a")).toBe(false);
      expect(await runner.evaluate(isolated, "b")).toBe(false);
      const failed = runner.evaluate(node("export default (text: string) => /^(a+)+$/.test(text);"), "a".repeat(100) + "!");
      const queued = runner.evaluate(isolated, "queued");
      await expect(failed).rejects.toThrow(/^PII_/);
      expect(await queued).toBe(false);
      expect(await Promise.all([runner.evaluate(isolated, "first"), runner.evaluate(isolated, "second")])).toEqual([false, false]);
    } finally { await runner.close(); }
    await expect(runner.evaluate(isolated, "stopped")).rejects.toThrow("PII_UNAVAILABLE");
  });

  it("bounds waiting jobs and queue time when slow plugins contend", async () => {
    const runner = new PiiRunner();
    const plugins = [{ id: "slow", code: compilePiiSource("export default () => { while(true) {} };") }];
    const started = Date.now();
    try {
      const results = await Promise.allSettled(Array.from({ length: 34 }, () => runner.evaluate(plugins, "PRIVATE_QUEUE")));
      expect(results[0]).toMatchObject({ status: "rejected", reason: { code: expect.stringMatching(/^PII_PLUGIN_(?:FAILED|TIMEOUT)$/) } });
      expect(results[31]).toMatchObject({ status: "rejected", reason: { code: "PII_UNAVAILABLE" } });
      expect(results[33]).toMatchObject({ status: "rejected", reason: { code: "PII_UNAVAILABLE" } });
      expect(Date.now() - started).toBeLessThan(4_500);
      expect(JSON.stringify(results)).not.toContain("PRIVATE_QUEUE");
      expect(await runner.evaluate([{ id: "ok", code: compilePiiSource("export default () => false;") }], "recovered")).toBe(false);
    } finally { await runner.close(); }
  });

  it("closes active and queued evaluations without leaving worker work running", async () => {
    const runner = new PiiRunner();
    const plugins = [{ id: "loop", code: compilePiiSource("export default () => { while(true) {} };") }];
    const active = runner.evaluate(plugins, "");
    const queued = runner.evaluate(plugins, "");
    const results = Promise.allSettled([active, queued]);
    await new Promise(resolve => setTimeout(resolve, 20));
    await runner.close();
    expect((await results).map(result => result.status)).toEqual(["rejected", "rejected"]);
  });

  it("bounds infinite loops, complex regular expressions and allocations without exposing raw exceptions", async () => {
    const sources = [
      "export default () => { while(true) {} };",
      "export default (text: string) => /^(a+)+$/.test(text);",
      'export default () => { "x".repeat(100000000); return false; };',
      "export default (text: string) => { throw new Error(text); };",
    ];
    for (const source of sources) {
      const started = Date.now();
      await expect(evaluatePii([{ id: "bounded", code: compilePiiSource(source) }], "a".repeat(100) + "!PRIVATE")).rejects.toThrow(/^PII_/);
      expect(Date.now() - started).toBeLessThan(4_000);
    }
    expect(await evaluatePii([{ id: "host", code: compilePiiSource('export default () => typeof process !== "undefined" || typeof require !== "undefined" || typeof fetch !== "undefined" || typeof Bun !== "undefined" || typeof console !== "undefined";') }], "")).toBe(false);
  });
});

describe("PII configuration recovery", () => {
  it("keeps missing-filter removal idempotent and refuses to enable a missing filter", async () => {
    const { store, path } = create();
    const snapshot = store.list("a");
    const before = readFileSync(fileFor(path), "utf8");
    expect(await store.manage("a", { action: "remove", pluginId: "missing", expectedRevision: snapshot.revision }))
      .toEqual({ status: "complete", snapshot });
    expect(await store.manage("a", { action: "setEnabled", pluginId: "missing", enabled: true, expectedRevision: snapshot.revision }))
      .toEqual({ status: "error", code: "PII_PLUGIN_NOT_FOUND" });
    expect(readFileSync(fileFor(path), "utf8")).toBe(before);
  });

  it("blocks installed source corruption without leaking the sample or replacing the stored rules", async () => {
    const { store, path } = create();
    const snapshot = store.list("a");
    const file = fileFor(path);
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    persisted.plugins[0].source = "export default (";
    const bytes = JSON.stringify(persisted);
    writeFileSync(file, bytes);
    const restarted = storeAt(path);
    await expect(restarted.filter("a", "PRIVATE_SAMPLE")).rejects.toMatchObject({ code: "PII_INVALID_SOURCE", pluginId: snapshot.plugins[0]!.id });
    const result = await restarted.manage("a", { action: "preview", text: "PRIVATE_SAMPLE", expectedRevision: snapshot.revision });
    expect(result).toEqual({ status: "error", code: "PII_INVALID_SOURCE", pluginId: snapshot.plugins[0]!.id });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_SAMPLE");
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });
});

describe("default filter categories", () => {
  it("blocks email before sentence punctuation without matching filenames", async () => {
    const { store } = create();
    for (const punctuation of [".", "...", ".\nNext sentence", ",", "。", "，", ";", "!", "?"]) {
      expect(await store.filter("a", `Email me at lin@example.com${punctuation}`)).toBe(true);
    }
    expect(await store.filter("a", "image@2x.png. Notes follow.")).toBe(false);
  });
  const fixtures = [
    ["builtin.secrets", "before -----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY----- after", "a public key"],
    ["builtin.secrets", `key sk-${"a".repeat(24)}`, "sk-short"],
    ["builtin.secrets", "Authorization: Bearer synthetic-token", "a bearer of news"],
    ["builtin.secrets", 'DB_PASSWORD="aB12345678" postgres://u:pass1234@host/db', "token_id=abc123456789 process.env.ACCESS_TOKEN"],
    ["builtin.emails", "mail person@company.cn please", "@gus#1813 image@2x.png"],
    ["builtin.id-cards", "id 11010519491231002X", "id 110105194912310021"],
    ["builtin.phones", "call +86 13800138000", "prefix13800138000suffix"],
    ["builtin.bank-cards", "card 4111 1111 1111 1111", "4111 1111 1111 1112"],
  ];
  it.each(fixtures)("%s blocks positive fixture and allows negative fixture", async (id, input, negative) => {
    const definition = PII_DEFAULTS.find((plugin) => plugin.id === id)!;
    const plugins = [{ id: definition.id, code: compilePiiSource(definition.source) }];
    expect(await evaluatePii(plugins, input!)).toBe(true);
    expect(await evaluatePii(plugins, negative!)).toBe(false);
  });
  it("allows UUIDs across all default nodes", async () => {
    const { store } = create();
    expect(await store.filter("a", "aaaa4111-1111-1111-9007-123456789012")).toBe(false);
  });
});

describe("work_threads custom PII inheritance and remote sync", () => {
  it("inherits the union of enabled custom PII rules from owned bots, ignores disabled and remote-synced rules, and attributes broken filters", async () => {
    const { store, path } = create();
    await store.local("bot_alpha", {
      action: "add",
      name: "AlphaSecret",
      description: "Blocks ALPHA_TOKEN",
      source: 'export default (text: string): boolean => text.includes("ALPHA_TOKEN");',
    });
    const betaSnap = await store.local("bot_beta", {
      action: "add",
      name: "BetaSecret",
      description: "Blocks BETA_TOKEN",
      source: 'export default (text: string): boolean => text.includes("BETA_TOKEN");',
    });
    const betaDisabledSnap = await store.local("bot_beta", {
      action: "add",
      name: "BetaDisabled",
      description: "Blocks DISABLED_TOKEN",
      source: 'export default (text: string): boolean => text.includes("DISABLED_TOKEN");',
    });
    const disabledPlugin = betaDisabledSnap.plugins.find((p) => p.name === "BetaDisabled")!;
    await store.manage("bot_beta", {
      action: "setEnabled",
      pluginId: disabledPlugin.id,
      enabled: false,
      expectedRevision: betaDisabledSnap.revision,
    });
    // Remote-synced bot pipeline on this host must NOT be merged into work_threads
    store.applySyncedPipeline("bot_remote", {
      version: 1,
      revision: 1,
      plugins: [
        { id: "remote-only", name: "RemoteOnly", description: "Remote rule", enabled: true, source: 'export default (text: string): boolean => text.includes("REMOTE_ONLY_TOKEN");' },
      ],
    });
    expect(store.hasSyncedPipeline("bot_remote")).toBe(true);
    expect(store.hasSyncedPipeline("bot_alpha")).toBe(false);

    // work_threads enforces defaults + bot_alpha + bot_beta enabled custom rules
    expect(await store.filterWithResult("work_threads", "send ALPHA_TOKEN now")).toMatchObject({
      triggeredFilters: [{ name: "AlphaSecret" }],
    });
    expect(await store.filterWithResult("work_threads", "send BETA_TOKEN now")).toMatchObject({
      triggeredFilters: [{ name: "BetaSecret" }],
    });
    expect(await store.filterWithResult("work_threads", "contact alice@example.com")).toMatchObject({
      triggeredFilters: [{ id: "builtin.emails" }],
    });
    expect(await store.filter("work_threads", "send DISABLED_TOKEN now")).toBe(false);
    expect(await store.filter("work_threads", "send REMOTE_ONLY_TOKEN now")).toBe(false);

    // Disabling BetaSecret on bot_beta immediately updates work_threads
    const betaPlugin = betaSnap.plugins.find((p) => p.name === "BetaSecret")!;
    const currentBeta = store.list("bot_beta");
    await store.manage("bot_beta", {
      action: "setEnabled",
      pluginId: betaPlugin.id,
      enabled: false,
      expectedRevision: currentBeta.revision,
    });
    expect(await store.filter("work_threads", "send BETA_TOKEN now")).toBe(false);

    // Local work_threads custom rules are preserved alongside inherited owned-bot rules
    await store.local("work_threads", {
      action: "add",
      name: "WtLocal",
      description: "Blocks WT_LOCAL_SECRET",
      source: 'export default (text: string): boolean => text.includes("WT_LOCAL_SECRET");',
    });
    expect(await store.filter("work_threads", "WT_LOCAL_SECRET")).toBe(true);
    expect(await store.filter("work_threads", "ALPHA_TOKEN")).toBe(true);

    // Fresh store instance on same disk inherits identically
    const restarted = storeAt(path);
    expect(await restarted.filter("work_threads", "ALPHA_TOKEN")).toBe(true);
    expect(await restarted.filter("work_threads", "WT_LOCAL_SECRET")).toBe(true);

    // Broken inherited custom filter annotates sourceBotId for owner alerting
    await store.local("bot_alpha", {
      action: "add",
      name: "FlakyFilter",
      description: "Throws on CRASH_ME",
      source: 'export default (text: string): boolean => { if (text.includes("CRASH_ME")) throw new Error("boom"); return false; };',
    });
    await expect(store.filterWithResult("work_threads", "please CRASH_ME")).rejects.toMatchObject({
      code: "PII_PLUGIN_FAILED",
      pluginName: "FlakyFilter",
      sourceBotId: "bot_alpha",
      hint: expect.stringContaining("bot_alpha"),
    });
  });

  it("exports compact synced pipelines (builtin refs + custom source), applies/restarts cleanly, and clears remote sync without touching local bots", async () => {
    const src = create();
    const dst = create();
    await src.store.local("bot_1", {
      action: "add",
      name: "CorpSecret",
      description: "Blocks CORP_KEY",
      source: 'export default (text: string): boolean => text.includes("CORP_KEY");',
    });
    const exported = src.store.exportForSync("bot_1");
    expect(exported.plugins.some((p) => "builtin" in p && p.id === "builtin.emails")).toBe(true);
    expect(exported.plugins.some((p) => !("builtin" in p) && p.name === "CorpSecret")).toBe(true);

    expect(dst.store.hasSyncedPipeline("bot_1")).toBe(false);
    dst.store.applySyncedPipeline("bot_1", exported);
    expect(dst.store.hasSyncedPipeline("bot_1")).toBe(true);
    expect(await dst.store.filter("bot_1", "CORP_KEY")).toBe(true);
    expect(await storeAt(dst.path).hasSyncedPipeline("bot_1")).toBe(true);
    expect(await storeAt(dst.path).filter("bot_1", "CORP_KEY")).toBe(true);

    // clearSyncedPipeline removes remote-synced config, never local config
    dst.store.clearSyncedPipeline("bot_1");
    expect(dst.store.hasSyncedPipeline("bot_1")).toBe(false);
    src.store.clearSyncedPipeline("bot_1");
    expect(await src.store.filter("bot_1", "CORP_KEY")).toBe(true);
  });

  it("blocks out-of-order piiSync revision rollback and refuses overwriting an existing local bot pipeline", async () => {
    const src = create();
    const dst = create();
    await src.store.local("bot_remote", {
      action: "add",
      name: "Rev1Rule",
      description: "Blocks REV1_SECRET",
      source: 'export default (text: string): boolean => text.includes("REV1_SECRET");',
    });
    const rev1 = src.store.exportForSync("bot_remote");
    await src.store.local("bot_remote", {
      action: "add",
      name: "Rev2Rule",
      description: "Blocks REV2_SECRET",
      source: 'export default (text: string): boolean => text.includes("REV2_SECRET");',
    });
    const rev2 = src.store.exportForSync("bot_remote");
    expect(rev2.revision).toBeGreaterThan(rev1.revision);

    // Apply rev2 first, then out-of-order rev1 -> rev2 MUST be preserved (no rollback!)
    dst.store.applySyncedPipeline("bot_remote", rev2);
    dst.store.applySyncedPipeline("bot_remote", rev1);
    expect(dst.store.getSyncedRevision("bot_remote")).toBe(rev2.revision);
    expect(await dst.store.filter("bot_remote", "REV2_SECRET")).toBe(true);
    // Also preserved after restart from disk
    const restartedDst = storeAt(dst.path);
    restartedDst.applySyncedPipeline("bot_remote", rev1);
    expect(restartedDst.getSyncedRevision("bot_remote")).toBe(rev2.revision);
    expect(await restartedDst.filter("bot_remote", "REV2_SECRET")).toBe(true);

    // Local bot (remoteSynced !== true) MUST NOT be overwritten by remote piiSync (in-memory or from disk)
    await dst.store.local("bot_local", {
      action: "add",
      name: "LocalOnlyRule",
      description: "Blocks LOCAL_SECRET",
      source: 'export default (text: string): boolean => text.includes("LOCAL_SECRET");',
    });
    expect(() => dst.store.applySyncedPipeline("bot_local", rev2)).toThrow("Refusing to overwrite local bot PII");
    expect(() => storeAt(dst.path).applySyncedPipeline("bot_local", rev2)).toThrow("Refusing to overwrite local bot PII");
    expect(await dst.store.filter("bot_local", "LOCAL_SECRET")).toBe(true);
    expect(dst.store.hasSyncedPipeline("bot_local")).toBe(false);
  });

  it("merges only active host-owned bots into work_threads and ignores stale/deleted bot dirs on disk", async () => {
    const { store, path } = create();
    await store.local("bot_active", {
      action: "add",
      name: "ActiveRule",
      description: "Blocks ACTIVE_SECRET",
      source: 'export default (text: string): boolean => text.includes("ACTIVE_SECRET");',
    });
    await store.local("bot_deleted", {
      action: "add",
      name: "DeletedRule",
      description: "Blocks DELETED_SECRET",
      source: 'export default (text: string): boolean => text.includes("DELETED_SECRET");',
    });

    let activeIds = ["bot_active"];
    const scoped = new PiiStore(path, { getActiveBotIds: () => activeIds });
    stores.push(scoped);

    // Only bot_active is merged; stale bot_deleted dir on disk is ignored
    expect(await scoped.filter("work_threads", "ACTIVE_SECRET")).toBe(true);
    expect(await scoped.filter("work_threads", "DELETED_SECRET")).toBe(false);

    // Corrupting the stale deleted bot dir does NOT break work_threads
    writeFileSync(fileFor(path, "bot_deleted"), "corrupt-stale-dir");
    expect(await scoped.filter("work_threads", "ACTIVE_SECRET")).toBe(true);

    // Deactivating bot_active immediately drops its custom rule from work_threads
    activeIds = [];
    expect(await scoped.filter("work_threads", "ACTIVE_SECRET")).toBe(false);
  });
});
