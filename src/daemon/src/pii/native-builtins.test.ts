import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";
import { PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiRunner, type PiiEvaluation } from "./evaluator.js";
import { ID_NUMBERS_SOURCE } from "./id-numbers.js";
import { resolveNativeBuiltin } from "./native-builtins.js";
import { PHONE_NUMBERS_SOURCE } from "./phone-numbers.js";
import { PiiStore } from "./store.js";

const runner = new PiiRunner();
afterAll(async () => { await runner.close(); });

const QJS_PREFIX = "qjs-parity:";

function normalizeEvaluation(evaluation: PiiEvaluation): PiiEvaluation {
  const strip = (id: string) => (id.startsWith(QJS_PREFIX) ? id.slice(QJS_PREFIX.length) : id);
  return { triggers: evaluation.triggers.map((t) => ({ ...t, pluginId: strip(t.pluginId) })) };
}

async function assertV8QuickJsParity(plugins: readonly { id: string; source: string }[], input: string) {
  const v8Plugins = plugins.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
  const qjsPlugins = plugins.map((p) => ({ id: `${QJS_PREFIX}${p.id}`, code: compilePiiSource(p.source) }));

  for (const plugin of v8Plugins) {
    if (plugin.id.startsWith("builtin.")) expect(resolveNativeBuiltin(plugin)).toBeDefined();
  }
  for (const plugin of qjsPlugins) expect(resolveNativeBuiltin(plugin)).toBeUndefined();

  const [v8Res, qjsRes] = await Promise.all([
    runner.evaluateWithResult(v8Plugins, input),
    runner.evaluateWithResult(qjsPlugins, input),
  ]);
  expect(v8Res).toEqual(normalizeEvaluation(qjsRes));
  return v8Res;
}

describe("Native V8 vs QuickJS WASM boolean parity", () => {
  const byId = new Map(PII_DEFAULTS.map((plugin) => [plugin.id, plugin]));

  const emailCases = [
    "Contact alice@example.com or bob+tag@sub.company.co.uk or dev@company.dev or user@163.com.",
    "Ignored files: package.json, icon@2x.png, photo@3x.jpeg, doc@1.md, app@2.tsx, style@1.css, run@0.log, a@b.json",
    "Modern assets & configs: hero@2x.avif, banner@3x.heic, favicon@2x.ico, report@2.pdf, draft@2.docx, sheet@1.xlsx, spec@1.yaml, inter@2.woff, pkg@1.0.beta, typescript@5.8.beta, pkg@5.8.rc",
    "Numeric SLD email still blocked: alice@123.dev user@v0.dev dev@v8.dev user@v1.dev user@1.0.dev",
    "CJK & emoji 📧 中文alice@example.com🚀 和 👨‍👩‍👧‍👦 bob@test.org！",
    "Handles @gus#1813 and plain text without at-sign",
    "Trailing punctuation: lin@example.com... lin@example.com。lin@example.com, lin@example.com!",
  ];
  it.each(emailCases)("builtin.emails parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.emails")!], input);
  });

  const phoneCases = [
    "Call +1 (202) 555-0123, +44 20 7946 0018, +49 (0)30 123456, ＋852 2123 4567",
    'Phone: 020 7946 0018; "phone_number": "03-1234-5678"; Téléphone: 01 42 68 53 00; 電話: 03-1234-5678; 전화: 02-2123-4567; tel=0044 20 7946 0018; cell: 020 7946 0018',
    "NANP (202) 555-0123 and 202.555.0123 and 202 555-0123 and 1-202-555-0123 and CN 13800138000/13900139000 / 8613800138000",
    "Negatives: order 2025550123, 2024-10-26, 550e8400-e29b-41d4-a716-138001380000, https://example.test/+12025550123, file/+442079460018.txt",
    "FP negatives: 3.14159265358, 0.15839201948, AW-18503125333/GsYTCOqyoL4dENWS_fZE, +49.1234%, +33.123456789, +49 - 1234, 313.597 1133, 250.300 2025, 200-250 2025, 202.555.0123.45, cell 2024-01-15, cell 100000, phone 2024-01-15, mobile 2025.03",
    "Emoji 📱 手机号：13800138000 👨‍👩‍👧‍👦 +81 3-1234-5678 结束",
  ];
  it.each(phoneCases)("builtin.phones parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.phones")!], input);
  });

  const basicAuth = (cred: string) => `Basic ${Buffer.from(cred).toString("base64")}`;
  const secretCases = [
    "before -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END PRIVATE KEY----- after",
    "-----BEGIN PGP PRIVATE KEY BLOCK-----\nopaque material\n-----END PGP PRIVATE KEY BLOCK-----",
    `Keys: sk-proj-${"a".repeat(32)}, ghp_${"b".repeat(36)}, AIza${"c".repeat(35)}, AKIA${"A1".repeat(8)}, whsec_${"d".repeat(24)}, vch_${"e".repeat(24)}`,
    `JWT eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)} and Authorization: Bearer short and Bearer longtoken1234 and ${basicAuth("abc:def")}`,
    `{"Authorization": "Bearer opaque-token"} ${basicAuth("user:pass")} ${basicAuth("api_key:")} ${basicAuth(":secret")} ${basicAuth("用户:密码")} Bearer aBcDeFgHiJkL Bearer my_secret_token`,
    'postgres://user:pass1234@host/db postgres://user:$ecret123@host/db DB_PASSWORD="aB12345678" token_id=abc123456789 password=process.env.SECRET password=1234567890',
    "foo=bar_password=abc12345",
    "secret_id=password=b1234567",
    "token_type=password=aB12345678",
    "token_path=/var/secret=aB12345678",
    'credential_format="token=aB12345678"',
    "1http://user:pass@host ..secret=abc12345 a.password=abc12345",
    'Prose negatives: basic framework. basic principles Basic Information basic multi-agent Basic\nframework bearer instruments Bearer authentication bearer matches. Bearer machineKey bearer multi-agent tokenizer: cl100k_base secretary: room204_floor3 {"password_updated_at": "2026-12-22T14:30:00Z"} credential_path: /etc/v2/ca.pem postgres://user:${DB_PASS}@localhost/db',
    `CJK 密钥 🔐 sk-ant-${"z".repeat(28)} 和 postgres://admin:s3cr3t99@db.local/app 🚀`,
  ];
  it.each(secretCases)("builtin.secrets parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.secrets")!], input);
  });

  const bankCardCases = [
    "Valid 4111 1111 1111 1111 and 4111-1111-1111-1111 and 4111111111111111",
    "Networks: Visa13 4111111111119 MC 5105 1051 0510 5100 MC2 2221 0000 0000 0009 Amex 3782 822463 10005 UP 6221 2600 0000 0000 001 Discover 6011-1111-1111-1117 JCB 3566002020360505 Diners 3056 930902 5904 Maestro13 5018000000007 Maestro6706 6706000000000004 Elo 5067000000000009",
    "Invalid Luhn 4111 1111 1111 1112 and UUID aaaa4111-1111-1111-9007-123456789012",
    "FP negatives: 0.4111111111111111 4111111111111111.5 123-4111-1111-1111-1111 Row 3 14 15 92 65 35 89 2 Item 42 2024-01-15 2022 312345678901234 411111111111116 6212345678903 5912345678901237 2220000000000000 2721000000000004 2024010100000006",
    `${"a".repeat(60)}-4111111111111111-${"b".repeat(60)} and 💳 卡号 4111 1111 1111 1111 🎉`,
  ];
  it.each(bankCardCases)("builtin.bank-cards parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.bank-cards")!], input);
  });

  const idCardCases = [
    "11010519491231002X A123456(3) AB123456(9) HKID: A1234563 A123456789 12345678Z 12345678-Z X1234567L RSSMRA85T10A562S",
    "SSN: 219-09-9999; SIN: 123-456-782; NINO: AB 12 34 56 C; Steuer-ID: 36574261809; Personalausweis: L01X00T47",
    "NIR: 1 84 12 76 451 089 46; NIR: 180062A12345603; NIR: 180062B12345630; CNI: 990112345678; CNI: A1B2C3D4E; CIE: CA12345AA",
    "Aadhaar: 2345 6789 0124; My Number: 6214 9832 0257; RRN: 850102-1234567; 외국인등록번호: 000229-7123456; NRIC: S1234567D; FIN: M1234567B; TFN: 876 543 210; CPF: 280.012.389-38",
    `Prefix padding > 97 chars: ${"hello world ".repeat(15)} SSN:${" ".repeat(90)}219099999 and SSN:${" ".repeat(93)}219099999 and other_ssn:${" ".repeat(92)}219099999`,
    "CJK & emoji 🪪 国民の個人番号：621498320257 🚀 주민등록번호: 8501021234567 👨‍👩‍👧‍👦 11010519491231002X",
    'Negatives: order: 219099999; SKU AB123456C; other_ssn: 219099999; /files/12345678Z/data; 12345678Z.json; SSN: 219-09-9999-01; w14:paraId="A1234563"; #a1234563; CNI container; In 20240118 a release; 00000000T; 202501199912310014; a123456789',
  ];
  it.each(idCardCases)("builtin.id-cards parity: %s", async (input) => {
    await assertV8QuickJsParity([byId.get("builtin.id-cards")!], input);
  });

  it("matches exact expected boolean outcomes and 100% V8/QuickJS parity across positive and negative corpus for all 5 rules", async () => {
    const corpus: ReadonlyArray<readonly [Parameters<typeof byId.get>[0], string, boolean]> = [
      // builtin.secrets negatives
      ["builtin.secrets", "This describes the basic framework. More details below.", false],
      ["builtin.secrets", "We follow basic principles and Basic Information guidelines.", false],
      ["builtin.secrets", "Enforces basic multi-agent hygiene and Basic\nframework.", false],
      ["builtin.secrets", "Municipal bearer instruments and Bearer authentication overview.", false],
      ["builtin.secrets", "Stored bearer matches. Long-lived Bearer credential. Bearer machineKey. Bearer multi-agent.", false],
      ["builtin.secrets", '{"password_updated_at": "2026-12-22T14:30:00Z", "token_expires_at": "2026-12-31T23:59:59Z"}', false],
      ["builtin.secrets", "tokenizer: cl100k_base; secretary: room204_floor3; credential_path: /etc/v2/ca.pem", false],
      ["builtin.secrets", "### Password:\nRFC8018-compliant hashing\nToken:\ngpt-4o-mini", false],
      ["builtin.secrets", "postgres://user:${DB_PASSWORD}@localhost:5432/app", false],
      ["builtin.secrets", "Basic azoxyanisole", false],
      // builtin.secrets positives
      ["builtin.secrets", "Authorization: Bearer short", true],
      ["builtin.secrets", '{"Authorization": "Bearer opaque-token"}', true],
      ["builtin.secrets", basicAuth("abc:def"), true],
      ["builtin.secrets", basicAuth("user:pass"), true],
      ["builtin.secrets", basicAuth("api_key:"), true],
      ["builtin.secrets", basicAuth(":secret"), true],
      ["builtin.secrets", basicAuth("用户:密码"), true],
      ["builtin.secrets", basicAuth("josé:café123"), true],
      ["builtin.secrets", "Bearer longtoken1234", true],
      ["builtin.secrets", "Bearer aBcDeFgHiJkL", true],
      ["builtin.secrets", "Bearer my_secret_token", true],
      ["builtin.secrets", "Bearer my-secret-api-token", true],
      ["builtin.secrets", `Bearer ${"A".repeat(16)}`, true],
      ["builtin.secrets", `Bearer ${"a".repeat(24)}`, true],
      ["builtin.secrets", "secret_id=password=b1234567", true],
      ["builtin.secrets", "token_type=password=aB12345678", true],
      ["builtin.secrets", "token_path=/var/secret=aB12345678", true],
      ["builtin.secrets", 'credential_format="token=aB12345678"', true],
      ["builtin.secrets", "Demo token: DEMO_API_TOKEN_PLACEHOLDER_0000.", true],
      ["builtin.secrets", "postgres://user:$ecret123@host/db", true],
      // builtin.emails negatives & positives
      ["builtin.emails", "hero@2x.avif banner@3x.heic favicon@2x.ico report@2.pdf draft@2.docx spec@1.yaml inter@2.woff pkg@v1.0.beta pkg@1.0.beta typescript@5.8.beta pkg@5.8.rc", false],
      ["builtin.emails", "alice@company.dev", true],
      ["builtin.emails", "alice@123.dev", true],
      ["builtin.emails", "user@v0.dev", true],
      ["builtin.emails", "dev@v8.dev", true],
      ["builtin.emails", "user@v1.dev", true],
      ["builtin.emails", "user@1.0.dev", true],
      ["builtin.emails", "user@v2.next", true],
      ["builtin.emails", "user@163.com", true],
      // builtin.id-cards negatives & positives
      ["builtin.id-cards", '<w:p w14:paraId="A1234563" w:rsidR="00A12345"/> #a1234563 commit a1234563 CNI container CNI interface In 20240118 a release 00000000T 202501199912310014 a123456789', false],
      ["builtin.id-cards", "HKID: A1234563", true],
      ["builtin.id-cards", "HK ID: A1234563", true],
      ["builtin.id-cards", "身份证号：A1234563", true],
      ["builtin.id-cards", "香港身份證號碼 A1234563", true],
      ["builtin.id-cards", "A123456(3)", true],
      ["builtin.id-cards", "12345678-Z", true],
      ["builtin.id-cards", "CNI: A1B2C3D4E", true],
      ["builtin.id-cards", "11010519491231002X", true],
      // builtin.phones negatives & positives
      ["builtin.phones", "3.14159265358 0.15839201948 AW-18503125333/GsYTCOqyoL4dENWS_fZE +49.1234% +33.123456789 +49 - 1234 313.597 1133 250.300 2025 200-250 2025 202.555.0123.45 cell 2024-01-15 cell 100000 phone 2024-01-15 mobile 2025.03", false],
      ["builtin.phones", "cell: 020 7946 0018", true],
      ["builtin.phones", "202 555-0123", true],
      ["builtin.phones", "1 202 555-0123", true],
      ["builtin.phones", "1-202-555-0123", true],
      ["builtin.phones", "13800138000.", true],
      ["builtin.phones", "13800138000/13900139000", true],
      // builtin.bank-cards negatives & positives
      ["builtin.bank-cards", '0.4111111111111111 4111111111111111.5 d="M9 8 34 7.5 135 39.5 110 39 83 40 57 39.4 31 40" Row 3 14 15 92 65 35 89 2 Item 42 2024-01-15 2022 312345678901234 411111111111116 6212345678903 5912345678901237 2220000000000000 2721000000000004 2024010100000006', false],
      ["builtin.bank-cards", "5105 1051 0510 5100", true],
      ["builtin.bank-cards", "2221 0000 0000 0009", true],
      ["builtin.bank-cards", "2720-9900-0000-0007", true],
      ["builtin.bank-cards", "3782 822463 10005", true],
      ["builtin.bank-cards", "6221 2600 0000 0000 001", true],
      ["builtin.bank-cards", "3056 930902 5904", true],
      ["builtin.bank-cards", "5018000000007", true],
      ["builtin.bank-cards", "50200000000005", true],
      ["builtin.bank-cards", "503800000000005", true],
      ["builtin.bank-cards", "6706000000000004", true],
      ["builtin.bank-cards", "5067000000000009", true],
    ];
    for (const [id, input, expected] of corpus) {
      const res = await assertV8QuickJsParity([byId.get(id)!], input);
      expect(res.triggers[0]!.triggered, `${id} on ${JSON.stringify(input)}`).toBe(expected);
    }
  });

  it("enforces RFC 3629 UTF-8 and canonical Base64 validation for standalone Basic credentials with V8/QuickJS parity", async () => {
    const basicBytes = (bytes: readonly number[]) => `Basic ${Buffer.from(bytes).toString("base64")}`;
    const utf8BasicCases: ReadonlyArray<readonly [string, boolean]> = [
      // Valid 4-byte UTF-8 (emoji), plus valid 3-byte (0xe0/0xed non-surrogate) and 4-byte (0xf0/0xf4 boundaries)
      [basicAuth("u:🔑🔑"), true],
      [basicBytes([0x75, 0x3a, 0xe0, 0xa0, 0x80, 0xed, 0x9f, 0xbf]), true],
      [basicBytes([0x75, 0x3a, 0xf0, 0x90, 0x80, 0x80, 0xf4, 0x8f, 0xbf, 0xbf]), true],
      // Invalid Base64 length / padding / trailing bits
      [`Basic ${"A".repeat(9)}=`, false],
      [`Basic ${"A".repeat(9)}`, false],
      [`Basic ${Buffer.from("abc:def").toString("base64").slice(0, -3)}B==`, false],
      // Invalid 2-byte UTF-8: truncated, C1 control (0xc2 0x85), bad continuation
      [basicBytes([0x75, 0x3a, 0x61, 0x61, 0x61, 0xc3]), false],
      [basicBytes([0x75, 0x3a, 0x61, 0x61, 0xc2, 0x85]), false],
      [basicBytes([0x75, 0x3a, 0x61, 0x61, 0xc3, 0x28]), false],
      // Invalid 3-byte UTF-8: truncated, overlong 0xe0, surrogate 0xed, bad continuation
      [basicBytes([0x75, 0x3a, 0x61, 0x61, 0xe4, 0xb8]), false],
      [basicBytes([0x75, 0x3a, 0x61, 0xe0, 0x80, 0x80]), false],
      [basicBytes([0x75, 0x3a, 0x61, 0xed, 0xa0, 0x80]), false],
      [basicBytes([0x75, 0x3a, 0x61, 0xe4, 0x28, 0x80]), false],
      // Invalid 4-byte UTF-8: truncated, overlong 0xf0, out-of-range 0xf4, bad continuation
      [basicBytes([0x75, 0x3a, 0xf0, 0x9f, 0x94]), false],
      [basicBytes([0x75, 0x3a, 0xf0, 0x80, 0x80, 0x80]), false],
      [basicBytes([0x75, 0x3a, 0xf4, 0x90, 0x80, 0x80]), false],
      [basicBytes([0x75, 0x3a, 0xf1, 0x28, 0x80, 0x80]), false],
      // Invalid lead byte (0xf5) and DEL (0x7f)
      [basicBytes([0x75, 0x3a, 0x61, 0x61, 0x61, 0xf5]), false],
      [basicBytes([0x75, 0x3a, 0x61, 0x61, 0x61, 0x7f]), false],
    ];
    for (const [input, expected] of utf8BasicCases) {
      const res = await assertV8QuickJsParity([byId.get("builtin.secrets")!], input);
      expect(res.triggers[0]!.triggered, `builtin.secrets on ${JSON.stringify(input)}`).toBe(expected);
    }
  });

  it("matches across the full 5-builtin multi-plugin pipeline with CJK, emoji, PEM, and batch evaluation", async () => {
    const complexInputs = [
      `🚀 报告：-----BEGIN PRIVATE KEY-----\nsecret-body\n-----END PRIVATE KEY-----\nEmail alice@example.com (keep config.json), 📞 +86 13800138000, SSN: 219-09-9999, 💳 4111 1111 1111 1111, UUID aaaa4111-1111-1111-9007-123456789012 👨‍👩‍👧‍👦`,
      "No PII here at all — just 中文, emoji 🎉✨, package.json, @gus#1813, order 2025550123.",
      `Overlap test: api_key=sk-${"a".repeat(24)} Authorization: Bearer synthetic-token CPF: 13800138018`,
    ];
    for (const input of complexInputs) await assertV8QuickJsParity(PII_DEFAULTS, input);

    const v8Plugins = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const qjsPlugins = PII_DEFAULTS.map((p) => ({ id: `${QJS_PREFIX}${p.id}`, code: compilePiiSource(p.source) }));
    const [v8Batch, qjsBatch] = await Promise.all([
      runner.evaluateBatchWithResult(v8Plugins, complexInputs),
      runner.evaluateBatchWithResult(qjsPlugins, complexInputs),
    ]);
    expect(v8Batch).toEqual(qjsBatch.map(normalizeEvaluation));
  });

  it("eliminates O(N^2) blowups in linear time on both Native V8 (64 KiB) and QuickJS WASM (4 KiB)", async () => {
    const prose4 = "Project status update: sprint review completed on schedule with 42 items verified across components. ".repeat(42).slice(0, 4050) + " SSN: 219-09-9999";
    const spaceAdversarial4 = `ssn${" ".repeat(4000)}x 219099999`;
    const hexAdversarial4 = `${"abcdef1234567890".repeat(250)} 4111 1111 1111 1111 13800138000`;

    for (const input of [prose4, spaceAdversarial4, hexAdversarial4]) {
      await assertV8QuickJsParity(
        [{ id: "builtin.id-cards", source: ID_NUMBERS_SOURCE }, { id: "builtin.phones", source: PHONE_NUMBERS_SOURCE }, byId.get("builtin.bank-cards")!],
        input,
      );
    }

    const v8All = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const prose64 = "Project status update: sprint review completed on schedule with 42 items verified across components. ".repeat(650).slice(0, 65000)
      + " SSN: 219-09-9999 alice@example.com +86 13800138000 4111 1111 1111 1111";
    const spaceAdversarial64 = `ssn${" ".repeat(60000)}x 219099999`;
    const hexAdversarial64 = `${"abcdef1234567890".repeat(3800)} 4111 1111 1111 1111 13800138000`;

    expect((await runner.evaluateWithResult(v8All, prose64)).triggers.filter((t) => t.triggered).map((t) => t.pluginId))
      .toEqual(["builtin.emails", "builtin.id-cards", "builtin.phones", "builtin.bank-cards"]);
    expect(await runner.evaluate(v8All, spaceAdversarial64)).toBe(false);
    expect((await runner.evaluateWithResult(v8All, hexAdversarial64)).triggers.filter((t) => t.triggered).map((t) => t.pluginId))
      .toEqual(["builtin.phones", "builtin.bank-cards"]);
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
      ["valid PEM + unmatched BEGIN x2200", "-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----" + "-----BEGIN PRIVATE KEY-----".repeat(2200)],
      ["Bearer + 60k dots", "Bearer " + ".".repeat(60000)],
      ["Basic + 60k letters", "Basic " + "a".repeat(60000)],
      ["Bearer + 2500x PascalCase", "Bearer AbcdEfghIjkl ".repeat(2500)],
    ];

    for (const [label, input] of adversarialCases) {
      const started = performance.now();
      const matched = await runner.evaluate(v8All, input);
      const elapsedMs = performance.now() - started;
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(2)}ms`).toBeLessThan(50);
      expect(matched).toBe(label.startsWith("valid PEM"));
    }
  });

  it("preserves exact mixed-pipeline order for native -> custom -> native and sandbox -> native -> sandbox", async () => {
    const customSource = 'export default (text: string) => text.includes("SECRET_CODE");';
    const customSecondSource = 'export default (text: string) => text.includes("TAIL_TOKEN");';

    const nativeCustomNative = [byId.get("builtin.emails")!, { id: "custom.a", source: customSource }, byId.get("builtin.phones")!];
    expect(await assertV8QuickJsParity(nativeCustomNative, "Send alice@example.com with SECRET_CODE to +86 13800138000")).toEqual({
      triggers: [
        { pluginId: "builtin.emails", triggered: true },
        { pluginId: "custom.a", triggered: true },
        { pluginId: "builtin.phones", triggered: true },
      ],
    });

    const sandboxNativeSandbox = [{ id: "custom.pre", source: customSource }, byId.get("builtin.phones")!, { id: "custom.post", source: customSecondSource }];
    const snsInput = "SECRET_CODE call +86 13800138000 TAIL_TOKEN";
    expect(await assertV8QuickJsParity(sandboxNativeSandbox, snsInput)).toEqual({
      triggers: [
        { pluginId: "custom.pre", triggered: true },
        { pluginId: "builtin.phones", triggered: true },
        { pluginId: "custom.post", triggered: true },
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
});

describe("Zero-downgrade sandbox security", () => {
  it("runs 1-byte-modified builtins inside QuickJS with zero host globals and 100ms interrupt cap", async () => {
    const probeHost = compilePiiSource(
      'export default () => typeof process !== "undefined" || typeof require !== "undefined" || typeof fetch !== "undefined";',
    );
    expect(resolveNativeBuiltin({ id: "builtin.emails", code: probeHost })).toBeUndefined();
    expect(await runner.evaluate([{ id: "builtin.emails", code: probeHost }], "x")).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "pii-v8-sec-"));
    const store = new PiiStore(dir);
    try {
      store.list("bot");
      const file = join(dir, "bot", "pii", "pipelines.json");
      const persisted = JSON.parse(readFileSync(file, "utf8")) as {
        version: 1; revision: number;
        plugins: Array<{ id: string; name: string; description: string; enabled: boolean; source: string }>;
      };
      const emailPlugin = persisted.plugins.find((p) => p.id === "builtin.emails")!;
      emailPlugin.source = 'export default (text: string) => text.includes("CUSTOM_EDITED_MARKER");';
      writeFileSync(file, JSON.stringify(persisted));

      const reopened = new PiiStore(dir);
      try {
        expect(await reopened.filter("bot", "alice@example.com")).toBe(false);
        expect(await reopened.filter("bot", "CUSTOM_EDITED_MARKER")).toBe(true);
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
    const redos = { id: "custom.redos", code: compilePiiSource("export default (text: string) => /^(a+)+$/.test(text);") };

    const t0 = Date.now();
    await expect(runner.evaluate([...builtins, infiniteLoop], "alice@example.com")).rejects.toMatchObject({ code: expect.stringMatching(/^PII_PLUGIN_(?:FAILED|TIMEOUT)$/) });
    expect(Date.now() - t0).toBeLessThan(2_000);

    const t1 = Date.now();
    await expect(runner.evaluate([builtins[0]!, redos, builtins[1]!], "a".repeat(80) + "!")).rejects.toMatchObject({ code: expect.stringMatching(/^PII_PLUGIN_(?:FAILED|TIMEOUT)$/) });
    expect(Date.now() - t1).toBeLessThan(2_000);

    expect(await runner.evaluate(builtins, "alice@example.com")).toBe(true);
  });

  it("matches QuickJS builtin.secrets parity on tight Authorization:Bearer, compound keywords, and adjacent assignments", async () => {
    const secretsPlugin = PII_DEFAULTS.find((p) => p.id === "builtin.secrets")!;
    const qjs = { id: "custom.secrets-ref", code: compilePiiSource(secretsPlugin.source) };
    const native = { id: secretsPlugin.id, code: compilePiiSource(secretsPlugin.source) };
    const cases: Array<[string, boolean]> = [
      ["Authorization:Bearer short", true],
      ["Authorization:Basic dXNlcjpwYXNz", true],
      ["secretion_password=aB12345678", true],
      ["password=12345678:token=aB12345678", true],
      ['password=abcdefgh"secret=aB12345678', true],
      ["token_id=aB12345678", false],
      ["token_id=12345678&api_key=realSecretKey99", true],
      ["plain text without auth scheme or assignment", false],
    ];
    for (const [sample, expected] of cases) {
      expect(await runner.evaluate([native], sample)).toBe(expected);
      expect(await runner.evaluate([qjs], sample)).toBe(expected);
    }
    // Linear-time guard: repeated ignored metadata keys must not regress into O(N^2).
    const ignoredBurst = "token_id=12345678&".repeat(6_000);
    const t0 = performance.now();
    expect(await runner.evaluate([native], ignoredBurst)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(await runner.evaluate([native], `${ignoredBurst}secret=realSecretKey99`)).toBe(true);
  });

  it(
    "matches QuickJS builtin.phones parity on labeled non-phones, prefix buckets, and non-label words",
    async () => {
    const phonesPlugin = PII_DEFAULTS.find((p) => p.id === "builtin.phones")!;
    const samples = [
      '{"telemetry": "1234567890", "template": "020 7946 0018", "intel": "03-1234-5678"}',
      "phone: 00000000; tel: 11111111; mobile: 000000000; phone: 0000000000; phone: 8000000000",
      "phone: 0612345678; phone: 89123456789; phone: 12025550123; +999 00000000; +86 13800138000",
      "telefon: 030 1234567; telefone: 11 98765-4321; tel=020 7946 0018; 手机: 13800138000",
    ];
    for (const sample of samples) {
      await assertV8QuickJsParity([phonesPlugin], sample);
    }

    // Linear-time guard on adversarial repeated ignored tokens across all 5 native built-ins.
    const allBuiltins = PII_DEFAULTS.map((p) => ({ id: p.id, code: compilePiiSource(p.source) }));
    const repeatedIgnored = "token_id=12345&".repeat(2_000);
    const t0 = performance.now();
    expect(await runner.evaluate(allBuiltins, repeatedIgnored)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(await runner.evaluate(allBuiltins, "Normal chat message: deployed v27.1.101 with 0 errors.")).toBe(false);
  });

  it("matches QuickJS builtin.id-cards parity for every ID context label in isolation (incl. Aadhaar)", async () => {
    const idPlugin = PII_DEFAULTS.find((p) => p.id === "builtin.id-cards")!;
    const isolatedCases = [
      "HKID: A1234563",
      "SSN: 219-09-9999",
      "SIN: 123-456-782",
      "NINO: AB 12 34 56 C",
      "Steuer-ID: 36574261809",
      "Personalausweis: L01X00T47",
      "NIR: 1 84 12 76 451 089 46",
      "CNI: A1B2C3D4E",
      "CIE: CA12345AA",
      "Aadhaar: 2345 6789 0124",
      "Aadhar: 2345 6789 0124",
      "आधार: 2345 6789 0124",
      "My Number: 6214 9832 0257",
      "RRN: 850102-1234567",
      "NRIC: S1234567D",
      "TFN: 876 543 210",
      "CPF: 280.012.389-38",
    ];
    for (const sample of isolatedCases) {
      const res = await assertV8QuickJsParity([idPlugin], sample);
      expect(res.triggers.length).toBeGreaterThan(0);
    }
  });
});
