import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { LEGACY_BANK_CARDS_SOURCE, LEGACY_SECRETS_SOURCE, PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiRunner, type PiiEvaluation } from "./evaluator.js";
import { ID_NUMBERS_SOURCE, LEGACY_ID_NUMBERS_SOURCE } from "./id-numbers.js";
import { resolveNativeBuiltin } from "./native-builtins.js";
import { LEGACY_PHONE_NUMBERS_SOURCE, PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";
import { computePiiSpans } from "./span-attribution.js";
import { PiiStore } from "./store.js";

const runner = new PiiRunner();
afterAll(async () => {
  await runner.close();
});

const QJS_PREFIX = "qjs-parity:";

function normalizeEvaluation(evaluation: PiiEvaluation): PiiEvaluation {
  const strip = (id: string) => (id.startsWith(QJS_PREFIX) ? id.slice(QJS_PREFIX.length) : id);
  return {
    text: evaluation.text,
    triggers: evaluation.triggers.map((t) => ({ ...t, pluginId: strip(t.pluginId) })),
    ...(evaluation.steps
      ? { steps: evaluation.steps.map((s) => ({ ...s, pluginId: strip(s.pluginId) })) }
      : {}),
  };
}

async function assertV8QuickJsParity(
  plugins: readonly { id: string; source: string }[],
  input: string,
) {
  const v8Plugins = plugins.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
  const qjsPlugins = plugins.map((p) => ({ id: `${QJS_PREFIX}${p.id}`, code: compilePiiSource(p.source) }));

  for (const plugin of v8Plugins) {
    if (plugin.id.startsWith("builtin.")) {
      expect(resolveNativeBuiltin(plugin)).toBeDefined();
    }
  }
  for (const plugin of qjsPlugins) {
    expect(resolveNativeBuiltin(plugin)).toBeUndefined();
  }

  const [v8Steps, qjsSteps] = await Promise.all([
    runner.evaluateWithSteps(v8Plugins, input),
    runner.evaluateWithSteps(qjsPlugins, input),
  ]);
  expect(v8Steps).toEqual(normalizeEvaluation(qjsSteps));

  const nameMap = new Map(plugins.map((p) => [p.id, p.id]));
  const toSpans = (evaluation: PiiEvaluation) =>
    computePiiSpans(
      input,
      (evaluation.steps ?? []).map((step) => ({
        pluginId: step.pluginId,
        pluginName: nameMap.get(step.pluginId) ?? step.pluginId,
        triggered: step.triggered,
        after: step.after,
      })),
    );
  expect(toSpans(v8Steps)).toEqual(toSpans(normalizeEvaluation(qjsSteps)));

  return v8Steps;
}

describe("Native V8 vs QuickJS WASM byte-for-byte parity", () => {
  const byId = new Map(PII_DEFAULTS.map((plugin) => [plugin.id, plugin]));

  const emailCases = [
    "Contact alice@example.com or bob+tag@sub.company.co.uk.",
    "Ignored files: package.json, icon@2x.png, photo@3x.jpeg, doc@1.md, app@2.tsx, style@1.css, run@0.log, a@b.json",
    "CJK & emoji 📧 中文alice@example.com🚀 和 👨‍👩‍👧‍👦 bob@test.org！",
    "Handles @gus#1813 and plain text without at-sign",
    "Trailing punctuation: lin@example.com... lin@example.com。lin@example.com, lin@example.com!",
  ];

  it.each(emailCases)("builtin.emails parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.emails")!], input);
  });

  const phoneCases = [
    "Call +1 (202) 555-0123, +44 20 7946 0018, +49 (0)30 123456, ＋852 2123 4567",
    'Phone: 020 7946 0018; "phone_number": "03-1234-5678"; Téléphone: 01 42 68 53 00; 電話: 03-1234-5678; 전화: 02-2123-4567; tel=0044 20 7946 0018',
    "NANP (202) 555-0123 and 202.555.0123 and CN 13800138000 / 8613800138000",
    "Negatives: order 2025550123, 2024-10-26, 550e8400-e29b-41d4-a716-138001380000, https://example.test/+12025550123, file/+442079460018.txt",
    "Emoji 📱 手机号：13800138000 👨‍👩‍👧‍👦 +81 3-1234-5678 结束",
  ];

  it.each(phoneCases)("builtin.phones parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.phones")!], input);
  });

  const secretCases = [
    "before -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY----- after",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nopaque material\n-----END PGP PRIVATE KEY BLOCK-----",
    `Keys: sk-proj-${"a".repeat(32)}, ghp_${"b".repeat(36)}, AIza${"c".repeat(35)}, AKIA${"A1".repeat(8)}, whsec_${"d".repeat(24)}, vch_${"e".repeat(24)}`,
    `JWT eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)} and Authorization: Bearer short and Bearer longtoken1234 and Basic YWJjOmRlZg==`,
    'postgres://user:pass1234@host/db DB_PASSWORD="aB12345678" token_id=abc123456789 password=process.env.SECRET password=1234567890',
    "foo=bar_password=abc12345 secret_id=password=b1234567 1http://user:pass@host ..secret=abc12345 a.password=abc12345",
    `CJK 密钥 🔐 sk-ant-${"z".repeat(28)} 和 postgres://admin:s3cr3t99@db.local/app 🚀`,
  ];

  it.each(secretCases)("builtin.secrets parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.secrets")!], input);
  });

  const bankCardCases = [
    "Valid 4111 1111 1111 1111 and 4111-1111-1111-1111 and 4111111111111111",
    "Invalid Luhn 4111 1111 1111 1112 and UUID aaaa4111-1111-1111-9007-123456789012",
    `${"a".repeat(60)}-4111111111111111-${"b".repeat(60)} and 💳 卡号 4111 1111 1111 1111 🎉`,
  ];

  it.each(bankCardCases)("builtin.bank-cards parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.bank-cards")!], input);
  });

  const idCardCases = [
    "11010519491231002X A123456(3) AB123456(9) A123456789 12345678Z X1234567L RSSMRA85T10A562S",
    "SSN: 219-09-9999; SIN: 123-456-782; NINO: AB 12 34 56 C; Steuer-ID: 36574261809; Personalausweis: L01X00T47",
    "NIR: 1 84 12 76 451 089 46; NIR: 180062A12345603; NIR: 180062B12345630; CNI: 990112345678; CNI: A1B2C3D4E; CIE: CA12345AA",
    "Aadhaar: 2345 6789 0124; My Number: 6214 9832 0257; RRN: 850102-1234567; 외국인등록번호: 000229-7123456; NRIC: S1234567D; FIN: M1234567B; TFN: 876 543 210; CPF: 280.012.389-38",
    `Prefix padding > 97 chars: ${"hello world ".repeat(15)} SSN:${" ".repeat(90)}219099999 and SSN:${" ".repeat(93)}219099999 and other_ssn:${" ".repeat(92)}219099999`,
    "CJK & emoji 🪪 国民の個人番号：621498320257 🚀 주민등록번호: 8501021234567 👨‍👩‍👧‍👦 11010519491231002X",
    "Negatives: order: 219099999; SKU AB123456C; other_ssn: 219099999; /files/12345678Z/data; 12345678Z.json; SSN: 219-09-9999-01",
  ];

  it.each(idCardCases)("builtin.id-cards parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.id-cards")!], input);
  });

  it("matches across the full 5-builtin multi-plugin pipeline with CJK, emoji, PEM, and batch evaluation", async () => {
    const complexInputs = [
      `🚀 报告：-----BEGIN PRIVATE KEY-----\nsecret-body\n-----END PRIVATE KEY-----\nEmail alice@example.com (keep config.json), 📞 +86 13800138000, SSN: 219-09-9999, 💳 4111 1111 1111 1111, UUID aaaa4111-1111-1111-9007-123456789012 👨‍👩‍👧‍👦`,
      "No PII here at all — just 中文, emoji 🎉✨, package.json, @gus#1813, order 2025550123.",
      `Overlap test: api_key=sk-${"a".repeat(24)} Authorization: Bearer synthetic-token CPF: 13800138018`,
    ];

    for (const input of complexInputs) {
      await assertV8QuickJsParity(PII_DEFAULTS, input);
    }

    const v8Plugins = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const qjsPlugins = PII_DEFAULTS.map((p) => ({ id: `${QJS_PREFIX}${p.id}`, code: compilePiiSource(p.source) }));
    const [v8Batch, qjsBatch] = await Promise.all([
      runner.evaluateBatchWithResult(v8Plugins, complexInputs),
      runner.evaluateBatchWithResult(qjsPlugins, complexInputs),
    ]);
    expect(v8Batch).toEqual(qjsBatch.map(normalizeEvaluation));
  });

  it("locks legacy pre-O(N^2)-fix official sources by SHA-256 and verifies parity with native V8", async () => {
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    expect(sha(LEGACY_SECRETS_SOURCE)).toBe("2c7b1262e475568353fbd6364faf00e3c660bd77855589958057fed9c05b1286");
    expect(sha(LEGACY_ID_NUMBERS_SOURCE)).toBe("b2d0a0cc632099ebccb06b1794afc727725a95d35762174f76bef4926c376f72");
    expect(sha(LEGACY_PHONE_NUMBERS_SOURCE)).toBe("efb042028093995cc303021c2780973aa16b4906add556cd1507a631ea011e06");
    expect(sha(LEGACY_BANK_CARDS_SOURCE)).toBe("7969fdcbd8cdffa5916eca02b03fa53072c51abc5ea89ddeba07fb5f9cc3a76a");

    await assertV8QuickJsParity(
      [
        { id: "builtin.secrets", source: LEGACY_SECRETS_SOURCE },
        { id: "builtin.id-cards", source: LEGACY_ID_NUMBERS_SOURCE },
        { id: "builtin.phones", source: LEGACY_PHONE_NUMBERS_SOURCE },
        { id: "builtin.bank-cards", source: LEGACY_BANK_CARDS_SOURCE },
      ],
      `${"prefix ".repeat(20)} foo=bar_password=abc12345 secret_id=password=b1234567 1http://user:pass@host SSN: 219-09-9999; other_ssn:${" ".repeat(92)}219099999; +86 13800138000; 4111 1111 1111 1111; aaaa4111-1111-1111-9007-123456789012`,
    );
  });

  it("enforces PII_OUTPUT_TOO_LARGE identically on Native V8 and QuickJS WASM", async () => {
    const emailPlugin = byId.get("builtin.emails")!;
    const overflowing = "a".repeat(65530) + " a@b.co";
    const v8Plugin = [{ id: emailPlugin.id, code: compilePiiSource(emailPlugin.source) }];
    const qjsPlugin = [{ id: `${QJS_PREFIX}${emailPlugin.id}`, code: compilePiiSource(emailPlugin.source) }];
    const isolated = new PiiRunner();
    try {
      await expect(isolated.evaluateWithResult(v8Plugin, overflowing))
        .rejects.toMatchObject({ code: "PII_OUTPUT_TOO_LARGE", pluginId: "builtin.emails" });
      await expect(isolated.evaluateWithResult(qjsPlugin, overflowing))
        .rejects.toMatchObject({ code: "PII_OUTPUT_TOO_LARGE", pluginId: `${QJS_PREFIX}builtin.emails` });
    } finally {
      await isolated.close();
    }
  });

  it("eliminates O(N^2) blowups in linear time on both Native V8 (64 KiB) and QuickJS WASM (4 KiB)", async () => {
    const prose4 = "Project status update: sprint review completed on schedule with 42 items verified across components. ".repeat(42).slice(0, 4050)
      + " SSN: 219-09-9999";
    const spaceAdversarial4 = `ssn${" ".repeat(4000)}x 219099999`;
    const hexAdversarial4 = `${"abcdef1234567890".repeat(250)} 4111 1111 1111 1111 13800138000`;

    for (const input of [prose4, spaceAdversarial4, hexAdversarial4]) {
      await assertV8QuickJsParity(
        [
          { id: "builtin.id-cards", source: ID_NUMBERS_SOURCE },
          { id: "builtin.phones", source: PHONE_NUMBERS_SOURCE },
          byId.get("builtin.bank-cards")!,
        ],
        input,
      );
    }

    const v8All = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const prose64 = "Project status update: sprint review completed on schedule with 42 items verified across components. ".repeat(650).slice(0, 65000)
      + " SSN: 219-09-9999 alice@example.com +86 13800138000 4111 1111 1111 1111";
    const spaceAdversarial64 = `ssn${" ".repeat(60000)}x 219099999`;
    const hexAdversarial64 = `${"abcdef1234567890".repeat(3800)} 4111 1111 1111 1111 13800138000`;

    const resProse = await runner.evaluateWithResult(v8All, prose64);
    expect(resProse.text).toContain("SSN: [REDACTED_ID_CARD] [REDACTED_EMAIL] [REDACTED_PHONE] [REDACTED_BANK_CARD]");
    expect((await runner.evaluateWithResult(v8All, spaceAdversarial64)).text).toBe(spaceAdversarial64);
    expect((await runner.evaluateWithResult(v8All, hexAdversarial64)).text).toContain("[REDACTED_BANK_CARD] [REDACTED_PHONE]");
  });

  it("defeats 64 KiB adversarial ReDoS inputs on the Native V8 fast path in < 50ms each", async () => {
    const v8All = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    await runner.evaluate(v8All, "warmup");

    const adversarialCases: readonly [string, string][] = [
      ["password- x7000", "password-".repeat(7000)],
      ["password- x7000 + =", "password-".repeat(7000) + "=x"],
      ["a- x30000", "a-".repeat(30000)],
      ["a- x30000 + =", "a-".repeat(30000) + "=abc12345"],
      ["phone + 60k spaces + x", "phone" + " ".repeat(60000) + "x"],
      ["phone: + 60k spaces + x", "phone:" + " ".repeat(60000) + "x"],
      ["a x60000 + ://u:p@", "a".repeat(60000) + "://u:p@"],
      ["unmatched BEGIN PRIVATE KEY x2300", "-----BEGIN PRIVATE KEY-----".repeat(2300)],
      ["unmatched BEGIN PRIVATE KEY x2300 + END X", "-----BEGIN PRIVATE KEY-----".repeat(2300) + "-----END X-----"],
      [
        "valid PEM + unmatched BEGIN x2200",
        "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----" + "-----BEGIN PRIVATE KEY-----".repeat(2200),
      ],
    ];

    for (const [label, input] of adversarialCases) {
      const started = performance.now();
      const output = await runner.evaluate(v8All, input);
      const elapsedMs = performance.now() - started;
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(2)}ms`).toBeLessThan(50);
      if (label.startsWith("valid PEM")) {
        expect(output.startsWith("[REDACTED_PRIVATE_KEY]")).toBe(true);
      } else {
        expect(output).toBe(input);
      }
    }
  });

  it("preserves exact mixed-pipeline order for both native -> custom -> native and sandbox -> native -> sandbox", async () => {
    const customSource = 'export default (text: string) => { const next = text.replace("[REDACTED_EMAIL]", "[CUSTOM_EMAIL]").replace("SECRET_CODE", "[CUSTOM_CODE]"); return { text: next, triggered: next !== text }; };';
    const customSecondSource = 'export default (text: string) => { const next = text.replace("[REDACTED_PHONE]", "[MASKED_PHONE]").replace("TAIL_TOKEN", "[TAIL]"); return { text: next, triggered: next !== text }; };';

    const nativeCustomNative = [
      byId.get("builtin.emails")!,
      { id: "custom.rewrite", source: customSource },
      byId.get("builtin.phones")!,
    ];
    const input = "Send alice@example.com with SECRET_CODE to +86 13800138000";
    const result = await assertV8QuickJsParity(nativeCustomNative, input);
    expect(result).toEqual({
      text: "Send [CUSTOM_EMAIL] with [CUSTOM_CODE] to [REDACTED_PHONE]",
      triggers: [
        { pluginId: "builtin.emails", triggered: true },
        { pluginId: "custom.rewrite", triggered: true },
        { pluginId: "builtin.phones", triggered: true },
      ],
      steps: [
        { pluginId: "builtin.emails", triggered: true, after: "Send [REDACTED_EMAIL] with SECRET_CODE to +86 13800138000" },
        { pluginId: "custom.rewrite", triggered: true, after: "Send [CUSTOM_EMAIL] with [CUSTOM_CODE] to +86 13800138000" },
        { pluginId: "builtin.phones", triggered: true, after: "Send [CUSTOM_EMAIL] with [CUSTOM_CODE] to [REDACTED_PHONE]" },
      ],
    });

    const sandboxNativeSandbox = [
      { id: "custom.pre", source: customSource },
      byId.get("builtin.phones")!,
      { id: "custom.post", source: customSecondSource },
    ];
    const snsInput = "SECRET_CODE call +86 13800138000 TAIL_TOKEN";
    const snsResult = await assertV8QuickJsParity(sandboxNativeSandbox, snsInput);
    expect(snsResult).toEqual({
      text: "[CUSTOM_CODE] call [MASKED_PHONE] [TAIL]",
      triggers: [
        { pluginId: "custom.pre", triggered: true },
        { pluginId: "builtin.phones", triggered: true },
        { pluginId: "custom.post", triggered: true },
      ],
      steps: [
        { pluginId: "custom.pre", triggered: true, after: "[CUSTOM_CODE] call +86 13800138000 TAIL_TOKEN" },
        { pluginId: "builtin.phones", triggered: true, after: "[CUSTOM_CODE] call [REDACTED_PHONE] TAIL_TOKEN" },
        { pluginId: "custom.post", triggered: true, after: "[CUSTOM_CODE] call [MASKED_PHONE] [TAIL]" },
      ],
    });

    const v8Sns = sandboxNativeSandbox.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const qjsSns = sandboxNativeSandbox.map((p) => ({ id: `${QJS_PREFIX}${p.id}`, code: compilePiiSource(p.source) }));
    const batchInputs = [snsInput, "ordinary text", "SECRET_CODE only"];
    const [v8Batch, qjsBatch] = await Promise.all([
      runner.evaluateBatchWithResult(v8Sns, batchInputs),
      runner.evaluateBatchWithResult(qjsSns, batchInputs),
    ]);
    expect(v8Batch).toEqual(qjsBatch.map(normalizeEvaluation));
  });

  it("halts mid-pipeline on native PII_OUTPUT_TOO_LARGE after a sandbox segment without running final segment or breaking worker", async () => {
    const isolated = new PiiRunner();
    try {
      const pre = { id: "custom.pre", code: compilePiiSource('export default (text: string) => ({ text: text.replace("MARKER", "OK"), triggered: text.includes("MARKER") });') };
      const email = { id: "builtin.emails", code: compilePiiSource(byId.get("builtin.emails")!.source) };
      const postFail = { id: "custom.post", code: compilePiiSource('export default () => { throw new Error("MUST_NOT_RUN"); };') };
      const overflowing = "MARKER " + "a".repeat(65526) + " a@b.co";
      await expect(isolated.evaluateWithResult([pre, email, postFail], overflowing))
        .rejects.toMatchObject({ code: "PII_OUTPUT_TOO_LARGE", pluginId: "builtin.emails" });
      expect(await isolated.evaluate([pre], "MARKER alive")).toBe("OK alive");
    } finally {
      await isolated.close();
    }
  });
});

describe("Zero-downgrade sandbox security", () => {
  it("runs 1-byte-modified builtins inside QuickJS with zero host globals and 100ms interrupt cap", async () => {
    const probeHost = compilePiiSource(
      'export default () => ({ text: [typeof process, typeof require, typeof fetch].join(","), triggered: false });',
    );
    expect(resolveNativeBuiltin({ id: "builtin.emails", code: probeHost })).toBeUndefined();
    expect(await runner.evaluate([{ id: "builtin.emails", code: probeHost }], "x"))
      .toBe("undefined,undefined,undefined");

    const dir = mkdtempSync(join(tmpdir(), "pii-v8-sec-"));
    const store = new PiiStore(dir);
    try {
      store.list("bot");
      const file = join(dir, "bot", "pii", "pipelines.json");
      const persisted = JSON.parse(readFileSync(file, "utf8")) as {
        version: 1;
        revision: number;
        plugins: Array<{ id: string; name: string; description: string; enabled: boolean; source: string }>;
      };
      const emailPlugin = persisted.plugins.find((p) => p.id === "builtin.emails")!;
      emailPlugin.source = emailPlugin.source.replace("[REDACTED_EMAIL]", "[EDITED_EMAIL]");
      writeFileSync(file, JSON.stringify(persisted));

      const reopened = new PiiStore(dir);
      try {
        expect(await reopened.filter("bot", "alice@example.com +86 13800138000"))
          .toBe("[EDITED_EMAIL] [REDACTED_PHONE]");
      } finally {
        await reopened.close();
      }
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still interrupts custom infinite-loop and ReDoS plugins in QuickJS when mixed with native builtins", async () => {
    const builtins = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const infiniteLoop = { id: "custom.loop", code: compilePiiSource("export default () => { while (true) {} };") };
    const redos = { id: "custom.redos", code: compilePiiSource('export default (text: string) => /^(a+)+$/.test(text) ? "hit" : text;') };

    const t0 = Date.now();
    await expect(runner.evaluate([...builtins, infiniteLoop], "alice@example.com")).rejects.toMatchObject({
      code: "PII_PLUGIN_FAILED",
      pluginId: "custom.loop",
    });
    expect(Date.now() - t0).toBeLessThan(2_000);

    const t1 = Date.now();
    await expect(runner.evaluate([builtins[0]!, redos, builtins[1]!], "a".repeat(80) + "!")).rejects.toMatchObject({
      code: "PII_PLUGIN_FAILED",
      pluginId: "custom.redos",
    });
    expect(Date.now() - t1).toBeLessThan(2_000);

    expect(await runner.evaluate(builtins, "alice@example.com")).toBe("[REDACTED_EMAIL]");
  });
});
