import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isReservedMachinePiiId, isValidBotPiiId, MACHINE_INHERITED_PII_ID, PiiStore } from "./store.js";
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
    for (const [text, code] of [["number", "PII_INVALID_RESULT"], ["loop", "PII_PLUGIN_TIMEOUT"], ["private-error-text", "PII_PLUGIN_FAILED"]] as const) {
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

    // v3 builtin.secrets (#2265) with the old Basic false positive auto-upgrades to v4 seamlessly.
    const v3SecretsSource = String.raw`export default (text: string): boolean => {
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/.test(text)) return true;
  if (/(?<![A-Za-z0-9_-])(?:sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}|[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abposr]-[0-9A-Za-z-]{10,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9_+\/-]{20,}={0,2}|sb_(?:publishable|secret)_[A-Za-z0-9_-]{20,}|whsec_[A-Za-z0-9_-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}|(?:cmk|cmt|crk|vch)_[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/.test(text)) return true;
  if (text.includes("eyJ") && /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/.test(text)) return true;
  const authRe = /(\b(?:Authorization\s*:\s*)?(?:Bearer|Basic)\s+)[A-Za-z0-9._~+\/-]+={0,2}/gi;
  let m: RegExpExecArray | null;
  while ((m = authRe.exec(text)) !== null) if (/Authorization/i.test(m[1]) || m[0].length - m[1].length >= 8) return true;
  if (text.includes("://") && text.includes("@") && /(?<![A-Za-z0-9+.-])[0-9+.-]*[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:[^\s@/?#"'<>]{3,}@/.test(text)) return true;
  if (text.includes(":") || text.includes("=")) {
    const runRe = /[A-Za-z0-9_.-]+/g, keyRe = /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|credential)/i, suffixRe = /(["']?\s*[:=]\s*["']?)([A-Za-z0-9_\-./+=~!@#%^&*]{8,})/y;
    while ((m = runRe.exec(text)) !== null) {
      const runEnd = m.index + m[0].length, field = m[0].replace(/^[.-]+/, "");
      if (!field || !keyRe.test(field)) continue;
      suffixRe.lastIndex = runEnd;
      const suffixMatch = suffixRe.exec(text);
      if (!suffixMatch) continue;
      const value = suffixMatch[2];
      runRe.lastIndex = runEnd + suffixMatch[0].length;
      if (!/(?:id|ids|uuid|guid|hash|digest|checksum|cursor)$/i.test(field) && !/^(?:process\.env|os\.)/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value)) return true;
    }
  }
  return false;
};`;
    expect(createHash("sha256").update(v3SecretsSource).digest("hex"))
      .toBe("bd1a3b6a55a79868473c8e583f2c175d8cf21f6cba114d41fe0f32a6435396e5");
    const v3EmailsSource = String.raw`export default (text: string): boolean => {
  if (!text.includes("@")) return false;
  const re = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9_%+-]|\.[A-Za-z0-9-])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) if (!/\.(?:png|jpe?g|gif|webp|svg|txt|md|tsx?|jsx?|json|css|log)$/i.test(m[0])) return true;
  return false;
};`;
    expect(createHash("sha256").update(v3EmailsSource).digest("hex"))
      .toBe("10cbb65a22a1a48ed3a80ccfbd2cbfcadb92c71d2a172f1ad6234ca5394fd2f1");
    const customEditedPhones = 'export default (text: string): boolean => text.includes("CUSTOM_PHONE_MARKER");';
    const v3Dir = join(path, "v3-bot", "pii");
    mkdirSync(v3Dir, { recursive: true });
    const v3File = join(v3Dir, "pipelines.json");
    writeFileSync(v3File, JSON.stringify({
      version: 1,
      revision: 2,
      plugins: [
        { id: "builtin.secrets", name: "Keys", description: "Blocks keys, tokens and passwords.", enabled: true, source: v3SecretsSource },
        { id: "builtin.emails", name: "Email addresses", description: "Blocks email addresses.", enabled: false, source: v3EmailsSource },
        { id: "builtin.phones", name: "Phone numbers", description: "User edited", enabled: true, source: customEditedPhones },
      ],
    }));
    const v3Store = storeAt(path);
    expect(await v3Store.filter("v3-bot", "This describes the basic framework.")).toBe(false);
    expect(await v3Store.filter("v3-bot", `Basic ${Buffer.from("abc:def").toString("base64")}`)).toBe(true);
    expect(await v3Store.filter("v3-bot", "alice@example.com")).toBe(false);
    expect(await v3Store.filter("v3-bot", "CUSTOM_PHONE_MARKER")).toBe(true);
    const savedV3 = JSON.parse(readFileSync(v3File, "utf8")) as { plugins: Array<{ id: string; enabled: boolean; source: string }> };
    expect(savedV3.plugins[0]!.source).toBe(PII_DEFAULTS[0].source);
    expect(savedV3.plugins[1]!.enabled).toBe(false);
    expect(savedV3.plugins[1]!.source).toBe(PII_DEFAULTS[1].source);
    expect(savedV3.plugins[2]!.source).toBe(customEditedPhones);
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
    const runner = new PiiRunner({ queueTimeoutMs: 1_500 });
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
    for (const clean of ["hero@2x.avif", "banner@3x.heic", "favicon@2x.ico", "report@2.pdf", "draft@2.docx", "sheet@1.xlsx", "spec@1.yaml", "inter@2.woff", "pkg@v1.0.beta", "pkg@1.0.beta", "typescript@5.8.beta", "pkg@5.8.rc"]) {
      expect(await store.filter("a", clean), clean).toBe(false);
    }
    for (const email of ["alice@company.dev", "alice@123.dev", "user@v0.dev", "dev@v8.dev", "user@v1.dev", "user@1.0.dev", "user@v2.next", "user@163.com"]) {
      expect(await store.filter("a", email), email).toBe(true);
    }
  });
  it("validates bank card groupings, BINs, and boundaries without matching floats, SVGs, or table rows", async () => {
    const { store } = create();
    for (const card of [
      "4111 1111 1111 1111", "4111-1111-1111-1111", "4111111111119", "4111111111111111110",
      "5105 1051 0510 5100", "2221 0000 0000 0009", "2720-9900-0000-0007",
      "3782 822463 10005", "3782-822463-10005",
      "6221 2600 0000 0000", "6221 2600 0000 0000 001", "6011-1111-1111-1117",
      "3566002020360505", "3056 930902 5904",
      "5018000000007", "50200000000005", "503800000000005", "6706000000000004", "5067000000000009",
    ]) {
      expect(await store.filter("a", `Card ${card}.`), card).toBe(true);
    }
    for (const nonCard of [
      "<v>0.4111111111111111</v>", "Value 4111111111111111.5",
      "123-4111-1111-1111-1111", "4111-1111-1111-1111-9999",
      'd="M9 8 34 7.5 62 8.2 91 7.6 117 8.3 135 8 135.5 21 135 39.5 110 39 83 40 57 39.4 31 40 9 39.5 8.5 25Z"',
      "Row 3 14 15 92 65 35 89 2", "Item 42 2024-01-15 2022",
      "Tracking 312345678901234", "Order 411111111111116", "ID 6212345678903", "Invoice 5912345678901237",
      "Order 2220000000000000", "Order 2721000000000004", "Date 2024010100000006",
    ]) {
      expect(await store.filter("a", nonCard), nonCard).toBe(false);
    }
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

describe("machine local-machine custom PII inheritance", () => {
  it("inherits enabled custom PII rules from owned bots, ignores disabled rules, and attributes broken filters", async () => {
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

    expect(await store.filterWithResult(MACHINE_INHERITED_PII_ID, "send ALPHA_TOKEN now")).toMatchObject({
      triggeredFilters: [{ name: "AlphaSecret" }],
    });
    expect(await store.filterWithResult(MACHINE_INHERITED_PII_ID, "send BETA_TOKEN now")).toMatchObject({
      triggeredFilters: [{ name: "BetaSecret" }],
    });
    expect(await store.filterWithResult(MACHINE_INHERITED_PII_ID, "contact alice@example.com")).toMatchObject({
      triggeredFilters: [{ id: "builtin.emails" }],
    });
    expect(await store.filter(MACHINE_INHERITED_PII_ID, "send DISABLED_TOKEN now")).toBe(false);

    const betaPlugin = betaSnap.plugins.find((p) => p.name === "BetaSecret")!;
    await store.manage("bot_beta", {
      action: "setEnabled",
      pluginId: betaPlugin.id,
      enabled: false,
      expectedRevision: store.list("bot_beta").revision,
    });
    expect(await store.filter(MACHINE_INHERITED_PII_ID, "send BETA_TOKEN now")).toBe(false);

    await store.local(MACHINE_INHERITED_PII_ID, {
      action: "add",
      name: "MachineLocal",
      description: "Blocks MACHINE_LOCAL_SECRET",
      source: 'export default (text: string): boolean => text.includes("MACHINE_LOCAL_SECRET");',
    });
    expect(await storeAt(path).filter(MACHINE_INHERITED_PII_ID, "ALPHA_TOKEN")).toBe(true);
    expect(await storeAt(path).filter(MACHINE_INHERITED_PII_ID, "MACHINE_LOCAL_SECRET")).toBe(true);

    await store.local("bot_alpha", {
      action: "add",
      name: "FlakyFilter",
      description: "Throws on CRASH_ME",
      source: 'export default (text: string): boolean => { if (text.includes("CRASH_ME")) throw new Error("boom"); return false; };',
    });
    await expect(store.filterWithResult(MACHINE_INHERITED_PII_ID, "please CRASH_ME")).rejects.toMatchObject({
      code: "PII_PLUGIN_FAILED",
      pluginName: "FlakyFilter",
      hint: expect.stringContaining("Home -> Privacy"),
    });
  });

  it("merges only active host-owned bots into machine PII and ignores stale/deleted bot dirs on disk", async () => {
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

    const revWithBot = scoped.policyRevision(MACHINE_INHERITED_PII_ID);
    expect(scoped.policyRevision("bot_active")).toBe("1");
    expect(await scoped.filter(MACHINE_INHERITED_PII_ID, "ACTIVE_SECRET")).toBe(true);
    expect(await scoped.filter(MACHINE_INHERITED_PII_ID, "DELETED_SECRET")).toBe(false);
    writeFileSync(fileFor(path, "bot_deleted"), "corrupt-stale-dir");
    expect(await scoped.filter(MACHINE_INHERITED_PII_ID, "ACTIVE_SECRET")).toBe(true);
    activeIds = [];
    expect(scoped.policyRevision(MACHINE_INHERITED_PII_ID)).not.toBe(revWithBot);
    expect(await scoped.filter(MACHINE_INHERITED_PII_ID, "ACTIVE_SECRET")).toBe(false);
  });

  it("fails closed on corrupt inherited active bot configs with warn log while isolating inactive/deleted dirs", async () => {
    const { store, path } = create();
    await store.local("bot_good", {
      action: "add",
      name: "GoodRule",
      description: "Blocks GOOD_SECRET",
      source: 'export default (text: string): boolean => text.includes("GOOD_SECRET");',
    });
    await store.local("bot_stale", {
      action: "add",
      name: "StaleRule",
      description: "Blocks STALE_SECRET",
      source: 'export default (text: string): boolean => text.includes("STALE_SECRET");',
    });
    store.list("bot_corrupt");
    writeFileSync(fileFor(path, "bot_corrupt"), "{not-valid-json");

    let activeIds: string[] | undefined;
    const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
    const scoped = new PiiStore(path, {
      getActiveBotIds: () => activeIds,
      log: { warn: (message, fields) => warnings.push({ message, fields }) },
    });
    stores.push(scoped);

    // Before botSync is ready (undefined), corrupt on-disk bot config fails closed instead of silently dropping rules
    const unreadyRev = scoped.policyRevision(MACHINE_INHERITED_PII_ID);
    await expect(scoped.filter(MACHINE_INHERITED_PII_ID, "GOOD_SECRET")).rejects.toMatchObject({
      code: "PII_CONFIG_UNAVAILABLE",
    });
    expect(warnings).toContainEqual({
      message: "pii_inherited_bot_config_unavailable",
      fields: { botId: "bot_corrupt", code: "PII_CONFIG_UNAVAILABLE" },
    });

    // Once active bots include bot_corrupt, machine PII still fails closed (never silently drops bot_corrupt rules)
    activeIds = ["bot_good", "bot_corrupt"];
    expect(scoped.policyRevision(MACHINE_INHERITED_PII_ID)).not.toBe(unreadyRev);
    await expect(scoped.filter(MACHINE_INHERITED_PII_ID, "GOOD_SECRET")).rejects.toMatchObject({
      code: "PII_CONFIG_UNAVAILABLE",
    });
    // Independent per-bot evaluation for bot_good remains unaffected
    expect(await scoped.filter("bot_good", "GOOD_SECRET")).toBe(true);

    // Once active bots exclude corrupt/stale dirs, machine PII narrows cleanly to active bots
    activeIds = ["bot_good"];
    expect(await scoped.filter(MACHINE_INHERITED_PII_ID, "GOOD_SECRET")).toBe(true);
    expect(await scoped.filter(MACHINE_INHERITED_PII_ID, "STALE_SECRET")).toBe(false);
  });

  it("uses machine/pii on fresh stores, reads legacy work_threads/pii, and makes machine/pii authoritative on write", async () => {
    // a. Fresh store only creates <dir>/machine/pii and never creates <dir>/work_threads
    const fresh = create();
    expect(fresh.store.hasConfiguredPipeline(MACHINE_INHERITED_PII_ID)).toBe(false);
    expect(await fresh.store.filter(MACHINE_INHERITED_PII_ID, "alice@example.com")).toBe(true);
    expect(existsSync(join(fresh.path, "work_threads"))).toBe(false);
    await fresh.store.local(MACHINE_INHERITED_PII_ID, {
      action: "add",
      name: "FreshRule",
      description: "Blocks FRESH_SECRET",
      source: 'export default (text: string): boolean => text.includes("FRESH_SECRET");',
    });
    expect(existsSync(fileFor(fresh.path, MACHINE_INHERITED_PII_ID))).toBe(true);
    expect(existsSync(join(fresh.path, "work_threads"))).toBe(false);
    expect(fresh.store.hasConfiguredPipeline(MACHINE_INHERITED_PII_ID)).toBe(true);

    // b. Upgrade with pre-existing legacy <dir>/work_threads/pii/pipelines.json reads transparently without mutating legacy dir
    const upgraded = create();
    const legacyDir = join(upgraded.path, "work_threads", "pii");
    const legacyFile = join(legacyDir, "pipelines.json");
    mkdirSync(legacyDir, { recursive: true });
    const legacyPayload = JSON.stringify({
      version: 1,
      revision: 4,
      plugins: [
        ...PII_DEFAULTS.map((plugin) => ({ ...plugin, enabled: true })),
        {
          id: "legacy-custom-1",
          name: "LegacyRule",
          description: "Blocks LEGACY_WT_SECRET",
          enabled: true,
          source: 'export default (text: string): boolean => text.includes("LEGACY_WT_SECRET");',
        },
      ],
    });
    writeFileSync(legacyFile, legacyPayload);

    expect(upgraded.store.hasConfiguredPipeline(MACHINE_INHERITED_PII_ID)).toBe(true);
    expect(upgraded.store.policyRevision(MACHINE_INHERITED_PII_ID)).toContain("|4|");
    expect(await upgraded.store.filterWithResult(MACHINE_INHERITED_PII_ID, "send LEGACY_WT_SECRET")).toMatchObject({
      triggeredFilters: [{ id: "legacy-custom-1", name: "LegacyRule" }],
    });
    expect(existsSync(join(upgraded.path, MACHINE_INHERITED_PII_ID, "pii"))).toBe(false);
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyPayload);

    // Corrupt legacy pipelines.json fails closed when machine/pii does not exist yet
    const corruptLegacy = create();
    const corruptLegacyDir = join(corruptLegacy.path, "work_threads", "pii");
    mkdirSync(corruptLegacyDir, { recursive: true });
    writeFileSync(join(corruptLegacyDir, "pipelines.json"), "{corrupt-legacy");
    expect(corruptLegacy.store.hasConfiguredPipeline(MACHINE_INHERITED_PII_ID)).toBe(true);
    expect(() => corruptLegacy.store.policyRevision(MACHINE_INHERITED_PII_ID)).toThrow("PII_CONFIG_UNAVAILABLE");
    await expect(corruptLegacy.store.filter(MACHINE_INHERITED_PII_ID, "anything")).rejects.toMatchObject({
      code: "PII_CONFIG_UNAVAILABLE",
    });

    // c. Mutating MACHINE_INHERITED_PII_ID writes to machine/pii preserving legacy rules; machine/pii becomes strictly authoritative
    const added = await upgraded.store.local(MACHINE_INHERITED_PII_ID, {
      action: "add",
      name: "NewMachineRule",
      description: "Blocks NEW_MACHINE_SECRET",
      source: 'export default (text: string): boolean => text.includes("NEW_MACHINE_SECRET");',
    });
    expect(added.revision).toBe(5);
    expect(existsSync(fileFor(upgraded.path, MACHINE_INHERITED_PII_ID))).toBe(true);
    // Legacy file stays intact for rollback safety
    expect(readFileSync(legacyFile, "utf8")).toBe(legacyPayload);

    // Even if leftover work_threads/pii is corrupted later, machine/pii stays authoritative
    // and work_threads is never scanned as a bot directory
    writeFileSync(legacyFile, "{stale-corrupt-legacy-after-migration");
    const restarted = storeAt(upgraded.path);
    expect(await restarted.filter(MACHINE_INHERITED_PII_ID, "LEGACY_WT_SECRET")).toBe(true);
    expect(await restarted.filter(MACHINE_INHERITED_PII_ID, "NEW_MACHINE_SECRET")).toBe(true);
    expect(await restarted.filter(MACHINE_INHERITED_PII_ID, "clean text")).toBe(false);
  });

  it("leaves no empty pii directory on failed save (incl. 0o000 EACCES), isolates sandbox cache & interrupt flag, and supports excludePluginIds", async () => {
    const { store, path } = create();
    // Simulate failed initial save via read-only (0o500) and inaccessible (0o000) bot dirs on POSIX
    if (process.platform !== "win32") {
      const botDir = join(path, "failed-init-bot");
      mkdirSync(botDir, { recursive: true, mode: 0o700 });
      chmodSync(botDir, 0o500);
      try {
        expect(() => store.list("failed-init-bot")).toThrow("PII_CONFIG_UNAVAILABLE");
        expect(existsSync(join(botDir, "pii"))).toBe(false);
        expect(readdirSync(botDir)).toEqual([]);
      } finally {
        chmodSync(botDir, 0o700);
      }
      expect(store.list("failed-init-bot").revision).toBe(0);

      // 0o000 dir: finally rmSync EACCES must NOT clobber PiiError("PII_CONFIG_UNAVAILABLE")
      const lockedDir = join(path, "locked-init-bot");
      mkdirSync(lockedDir, { recursive: true, mode: 0o700 });
      chmodSync(lockedDir, 0o000);
      try {
        let caught: unknown;
        try { store.list("locked-init-bot"); } catch (err) { caught = err; }
        expect(caught).toMatchObject({ code: "PII_CONFIG_UNAVAILABLE" });
      } finally {
        chmodSync(lockedDir, 0o700);
      }
    }

    // excludePluginIds skips targeted builtin on native path and custom plugin on QuickJS path
    await store.local("excl-bot", {
      action: "add",
      name: "CustomMarker",
      description: "Blocks CUSTOM_X",
      source: 'export default (t: string) => t.includes("CUSTOM_X");',
    });
    const customId = store.list("excl-bot").plugins.at(-1)!.id;
    expect((await store.filterWithResult("excl-bot", "alice@example.com", { excludePluginIds: new Set(["builtin.emails"]) })).triggeredFilters).toEqual([]);
    expect((await store.filterWithResult("excl-bot", "alice@example.com sk-1234567890abcdefghijklmno", { excludePluginIds: new Set(["builtin.emails"]) })).triggeredFilters.map((f) => f.id)).toEqual(["builtin.secrets"]);
    expect((await store.filterBatchWithResult("excl-bot", ["alice@example.com", "CUSTOM_X"], { excludePluginIds: new Set(["builtin.emails", customId]) })).triggeredFilters).toEqual([]);

    // Cross-plugin sandbox cache key isolates identical stateful /g code under different plugin IDs
    const runner = new PiiRunner();
    try {
      const statefulCode = compilePiiSource('const re = /FOO/g; export default (t: string) => re.test(t);');
      const r1 = await runner.evaluateWithResult([
        { id: "plugin-a", code: statefulCode },
        { id: "plugin-b", code: statefulCode },
      ], "FOO");
      expect(r1.triggers).toEqual([
        { pluginId: "plugin-a", triggered: true },
        { pluginId: "plugin-b", triggered: true },
      ]);
      // Throwing string containing "interrupted" MUST map to PII_PLUGIN_FAILED (not PII_PLUGIN_TIMEOUT)
      const spoofedInterrupt = compilePiiSource('export default () => { throw "stream interrupted"; };');
      await expect(runner.evaluate([{ id: "spoof-int", code: spoofedInterrupt }], "x")).rejects.toMatchObject({
        code: "PII_PLUGIN_FAILED",
        pluginId: "spoof-int",
      });
      // Real QuickJS infinite loop maps to PII_PLUGIN_TIMEOUT and keeps worker warm for next call
      const loopCode = compilePiiSource("export default () => { while (true) {} };");
      await expect(runner.evaluate([{ id: "loop-real", code: loopCode }], "x")).rejects.toMatchObject({
        code: "PII_PLUGIN_TIMEOUT",
        pluginId: "loop-real",
      });
      const okCode = compilePiiSource('export default (t: string) => t === "hit";');
      expect(await runner.evaluate([{ id: "after-loop", code: okCode }], "hit")).toBe(true);
      // Unexpected non-coded worker exception (e.g. WASM/host TypeError) terminates worker and recovers cleanly
      const workerBefore = (runner as unknown as { worker?: unknown }).worker;
      expect(workerBefore).toBeDefined();
      await expect(runner.evaluate([{ id: "host-err", code: okCode }], null as unknown as string)).rejects.toMatchObject({
        code: "PII_PLUGIN_FAILED",
        pluginId: "host-err",
      });
      expect((runner as unknown as { worker?: unknown }).worker).toBeUndefined();
      expect(await runner.evaluate([{ id: "after-host-err", code: okCode }], "hit")).toBe(true);
      expect((runner as unknown as { worker?: unknown }).worker).not.toBe(workerBefore);
    } finally {
      await runner.close();
    }
  });

  it("rejects remote manage() on reserved machine PII IDs without mutating machine pipeline", async () => {
    expect(isReservedMachinePiiId(MACHINE_INHERITED_PII_ID)).toBe(true);
    expect(isReservedMachinePiiId("Machine")).toBe(true);
    expect(isReservedMachinePiiId("work_threads")).toBe(true);
    expect(isReservedMachinePiiId("WORK_THREADS")).toBe(true);
    expect(isReservedMachinePiiId("bot_1")).toBe(false);
    expect(isValidBotPiiId("bot_1")).toBe(true);
    for (const invalidId of [MACHINE_INHERITED_PII_ID, "Machine", "work_threads", "WORK_THREADS", "../escape"]) {
      expect(isValidBotPiiId(invalidId), invalidId).toBe(false);
    }

    // Fresh store: manage() on reserved/case-variant/invalid IDs fails closed without touching disk.
    const fresh = create();
    for (const reservedId of [MACHINE_INHERITED_PII_ID, "Machine", "work_threads", "WORK_THREADS", "../escape"]) {
      expect(await fresh.store.manage(reservedId, { action: "list" }))
        .toEqual({ status: "error", code: "PII_INVALID_REQUEST" });
    }
    expect(existsSync(fresh.path)).toBe(false);

    // Configured machine pipeline: manage() rejects all operations without mutating disk or filters.
    const { store, path } = create();
    const added = await store.local(MACHINE_INHERITED_PII_ID, {
      action: "add",
      name: "MachineGuardRule",
      description: "Blocks MACHINE_GUARD_SECRET",
      source: 'export default (text: string): boolean => text.includes("MACHINE_GUARD_SECRET");',
    });
    const customId = added.plugins.find((plugin) => plugin.name === "MachineGuardRule")!.id;
    const machineFile = fileFor(path, MACHINE_INHERITED_PII_ID);
    const beforeBytes = readFileSync(machineFile, "utf8");

    const operations = [
      { action: "list" as const },
      { action: "preview" as const, text: "MACHINE_GUARD_SECRET", expectedRevision: added.revision },
      {
        action: "setEnabled" as const,
        pluginId: "builtin.emails",
        enabled: false,
        expectedRevision: added.revision,
      },
      { action: "remove" as const, pluginId: customId, expectedRevision: added.revision },
    ];
    for (const reservedId of [MACHINE_INHERITED_PII_ID, "Machine", "work_threads", "WORK_THREADS"]) {
      for (const operation of operations) {
        expect(await store.manage(reservedId, operation))
          .toEqual({ status: "error", code: "PII_INVALID_REQUEST" });
      }
    }

    expect(existsSync(join(path, "work_threads"))).toBe(false);
    expect(readFileSync(machineFile, "utf8")).toBe(beforeBytes);
    expect(store.list(MACHINE_INHERITED_PII_ID)).toEqual(added);
    expect(await store.filter(MACHINE_INHERITED_PII_ID, "MACHINE_GUARD_SECRET")).toBe(true);
    expect(await store.filter(MACHINE_INHERITED_PII_ID, "alice@example.com")).toBe(true);
  });
});
