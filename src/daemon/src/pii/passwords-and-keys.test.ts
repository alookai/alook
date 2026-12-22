import { afterAll, afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PII_SOURCE_MAX_BYTES } from "@alook/shared";
import { PII_DEFAULTS } from "./defaults.js";
import { compilePiiSource, PiiRunner } from "./evaluator.js";
import { PiiStore } from "./store.js";

const definition = PII_DEFAULTS[0];
const runner = new PiiRunner();
const directories: string[] = [];
const stores: PiiStore[] = [];
afterEach(async () => {
  await Promise.all(stores.splice(0).map(store => store.close()));
  directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});

const basicAuth = (cred: string) => `Basic ${Buffer.from(cred).toString("base64")}`;

const cases: [string, string][] = [
  ["PEM", "before -----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY----- after"],
  ["encrypted PEM", "-----BEGIN ENCRYPTED PRIVATE KEY-----\nopaque material\n-----END ENCRYPTED PRIVATE KEY-----"],
  ["PGP", "-----BEGIN PGP PRIVATE KEY BLOCK-----\nopaque material\n-----END PGP PRIVATE KEY BLOCK-----"],
  ["API key", `key sk-${"a".repeat(24)}.`],
  ["Alook credential", `credential vch_${"a".repeat(24)}`],
  ["JWT", `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)}`],
  ["Bearer", "Authorization: Bearer synthetic-token"],
  ["Bearer short with header", "Authorization: Bearer short"],
  ["Bearer JSON header", '{"Authorization": "Bearer opaque-token"}'],
  ["Bearer standalone alphanumeric", "Bearer longtoken1234"],
  ["Bearer standalone hex", "Bearer 9f86d081884c7d65"],
  ["Bearer standalone mixed-case", "Bearer aBcDeFgHiJkL"],
  ["Bearer standalone underscore", "Bearer my_secret_token"],
  ["Bearer standalone kebab", "Bearer my-secret-api-token"],
  ["Bearer standalone all-upper", `Bearer ${"A".repeat(16)}`],
  ["Bearer standalone long opaque", `Bearer ${"a".repeat(24)}`],
  ["Bearer standalone base64", `Bearer ${Buffer.from("tokenvalue").toString("base64")}`],
  ["Basic", `Authorization: ${basicAuth("abc:def")}`],
  ["Basic standalone padded", basicAuth("abc:def")],
  ["Basic standalone unpadded", basicAuth("user:pass")],
  ["Basic standalone empty pass", basicAuth("api_key:")],
  ["Basic standalone empty user", basicAuth(":secret")],
  ["Basic standalone UTF-8 CJK", basicAuth("用户:密码")],
  ["Basic standalone UTF-8 accented", basicAuth("josé:café123")],
  ["password", 'DB_PASSWORD="aB12345678"'],
  ["secret", "client_secret=aB12345678"],
  ["ignored-field RHS secret_id", "secret_id=password=b1234567"],
  ["ignored-field RHS token_type", "token_type=password=aB12345678"],
  ["ignored-field RHS token_path", "token_path=/var/secret=aB12345678"],
  ["ignored-field RHS credential_format", 'credential_format="token=aB12345678"'],
  ["playground demo token", "Demo token: DEMO_API_TOKEN_PLACEHOLDER_0000."],
  ["connection password", "postgres://user:pass1234@host/db"],
  ["connection password leading dollar", "postgres://user:$ecret123@host/db"],
  ["API assignment overlap", `api_key=sk-${"a".repeat(24)}`],
  ["Bearer API overlap", `Bearer sk-${"a".repeat(24)}`],
  ["private block overlap", `-----BEGIN RSA PRIVATE KEY-----\nBearer sk-${"a".repeat(24)}\n-----END RSA PRIVATE KEY-----`],
];

const run = (source: string, text: string) => runner.evaluate([{ id: "fixture", code: compilePiiSource(source) }], text);

it("initializes five real filters with one bounded credential source at the original first position", () => {
  expect(PII_DEFAULTS.map(plugin => plugin.id)).toEqual(["builtin.secrets", "builtin.emails", "builtin.id-cards", "builtin.phones", "builtin.bank-cards"]);
  expect(definition.name).toBe("Keys");
  expect(Buffer.byteLength(definition.source)).toBeLessThanOrEqual(PII_SOURCE_MAX_BYTES);
});

it.each(cases)("detects %s cleanly", async (_label, input) => {
  expect(await run(definition.source, input)).toBe(true);
});

it("allows ordinary non-secret text and handles maximum-size input", async () => {
  const merged = [{ id: definition.id, code: compilePiiSource(definition.source) }];
  const negatives = [
    "a public key", "sk-short", "a bearer of news", "token_id=abc123456789",
    "process.env.ACCESS_TOKEN", "password=process.env.DATABASE_PASSWORD", "secret=os.environ",
    "password=import.meta.env.VITE_SECRET_1", "token=Bun.env.API_TOKEN_1",
    "password=1234567890", "order=abc123456789",
    "[REDACTED_PRIVATE_KEY] [REDACTED_API_KEY] [REDACTED_TOKEN] [REDACTED_PASSWORD] [REDACTED_SECRET]",
    "This describes the basic framework. More details follow.",
    "We follow basic principles of software engineering.",
    "In Slack App -> Basic Information, review the settings.",
    "Our guide enforces basic multi-agent git hygiene.",
    "Basic\nframework",
    "Municipal bearer instruments are regulated.",
    "Bearer authentication is used for API requests.",
    "Stored bearer matches. Used when retrying.",
    "Long-lived daemon Bearer credential.",
    "Community daemon (Bearer machineKey) and Bearer AuthToken.",
    "Bearer 2024-01-15",
    '{"password_updated_at": "2026-12-22T14:30:00Z", "token_expires_at": "2026-12-31T23:59:59Z"}',
    "tokenizer: cl100k_base",
    "secretary: room204_floor3",
    "passwordless: webauthn_v2",
    "credential_path: /etc/ssl/certs/v2/ca.pem",
    "token_url: /oauth2/token",
    "### Password:\nRFC8018-compliant hashing is used.",
    "Token:\ngpt-4o-mini supports 128k context.",
    "postgres://user:${DB_PASSWORD}@localhost:5432/app",
    "postgres://user:$DB_PASSWORD@localhost:5432/app",
  ];
  for (const input of negatives) expect(await runner.evaluate(merged, input)).toBe(false);
  const mixed = cases.map(([, input]) => input).join("; ");
  expect(await runner.evaluate(merged, mixed)).toBe(true);
  expect(await runner.evaluate(merged, " ".repeat(65536 - mixed.length - 1) + " " + mixed)).toBe(true);
});

it("disables or removes all credential classes together while preserving other and custom rules", async () => {
  const path = mkdtempSync(join(tmpdir(), "pii-merged-controls-")); directories.push(path);
  const store = new PiiStore(path); stores.push(store);
  const input = cases.slice(0, 11).map(([, value]) => value).join("; ");
  const snapshot = await store.local("a", { action: "add", name: "project", description: "custom", source: 'export default (text: string) => text.includes("Project Wren");' });
  expect(await store.filter("a", input)).toBe(true);
  const disabled = await store.manage("a", { action: "setEnabled", pluginId: definition.id, enabled: false, expectedRevision: snapshot.revision });
  expect(disabled.status).toBe("complete");
  expect(await store.filter("a", input)).toBe(false);
  expect((await store.filterWithResult("a", "person@company.cn Project Wren")).triggeredFilters.map((f) => f.name)).toEqual(["Email addresses", "project"]);
  const removed = await store.manage("a", { action: "remove", pluginId: definition.id, expectedRevision: snapshot.revision + 1 });
  expect(removed.status).toBe("complete");
  const restarted = new PiiStore(path); stores.push(restarted);
  expect(restarted.list("a").plugins.some(plugin => plugin.id === definition.id)).toBe(false);
  expect(await restarted.filter("a", input)).toBe(false);
  expect((await restarted.filterWithResult("a", "person@company.cn Project Wren")).triggeredFilters.map((f) => f.name)).toEqual(["Email addresses", "project"]);
});

afterAll(async () => { await runner.close(); });
