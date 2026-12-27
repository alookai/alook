import { afterEach, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { PiiStore } from "./store.js";
import { PiiError } from "./evaluator.js";
import {
  checkTextsForPii,
  filterPiiRequest,
  LOCAL_PII_PATH,
  notifyOwnerOnBrokenPiiFilter,
  writePiiError,
  type PiiLogSink,
} from "./proxy.js";
import { createProxyServerApi } from "../cli/proxy-server-api.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(
  withPii = true,
  reply?: { status?: number; body?: string; abort?: boolean },
  proxyOpts?: { resolveOwnerHandle?: (agentId: string) => string | undefined; piiErrorAlertCooldownMs?: number; log?: PiiLogSink },
) {
  const directory = mkdtempSync(join(tmpdir(), "pii-proxy-"));
  cleanup.push(() => rmSync(directory, { force: true, recursive: true }));
  const seen: { body: Record<string, unknown>; headers: Record<string, unknown>; path: string }[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/api/community/channels/resolve/attachments/")) {
      res.writeHead(200, { "content-type": "text/plain", "x-alook-filename": "clean.txt" });
      res.end("clean attachment body");
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen.push({ body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>, headers: req.headers, path: req.url! });
    res.setHeader("content-type", "application/json");
    res.statusCode = reply?.status ?? 200;
    if (reply?.abort) { res.write('{"state":"sent","message":'); setImmediate(() => res.destroy()); return; }
    if (reply?.body !== undefined) { res.end(reply.body); return; }
    res.end(JSON.stringify({ state: "sent", message: { seq: "#1", channel: "/test#1234/general" } }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("missing address");
  const store = new PiiStore(join(directory, "state"));
  cleanup.push(() => store.close());
  const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${address.port}`, voucherDir: join(directory, "vouchers") });
  const a = broker.mint("a", "launch-a", ["send", "read", "attach", "profile"], "synthetic-a");
  const b = broker.mint("b", "launch-b", ["send", "read"], "synthetic-b");
  const proxy = await startCredentialProxy(broker, { ...(withPii ? { pii: store } : {}), ...proxyOpts });
  cleanup.push(() => proxy.close());
  const request = (path: string, body: unknown, voucher = a.voucher) => fetch(`${proxy.url}${path}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${voucher}` }, body: JSON.stringify(body),
  });
  return { store, proxy, a, b, seen, request };
}

it("blocks PII locally on CLI API transport and direct POST without forwarding upstream, while preserving clean sends", async () => {
  const { proxy, a, seen, request } = await fixture();
  const blockedBody = { agentId: "a", channel: "/test#1234/general", content: { text: "Send € to person@company.cn", extra: "keep" }, nonce: "stable", replyToSeq: 4, attachments: ["existing-file"], force: true };
  const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: a.voucher });
  await expect(api.send(blockedBody)).rejects.toMatchObject({
    status: 422,
    code: "PII_BLOCKED",
    hint: expect.stringContaining("owner's 1:1 DM"),
  });
  const directBlocked = await request("/api/community/channels/channel-id/messages", blockedBody);
  expect(directBlocked.status).toBe(422);
  const directJson = await directBlocked.json() as { code: string; hint: string; triggeredFilters: unknown[] };
  expect(directJson.code).toBe("PII_BLOCKED");
  expect(directJson.hint).toContain("suspicion");
  expect(directJson.triggeredFilters).toEqual([{ id: "builtin.emails", name: "Email addresses" }]);
  expect(JSON.stringify(directJson)).not.toContain("person@company.cn");
  expect(seen).toHaveLength(0);

  const cleanBody = { agentId: "a", channel: "/test#1234/general", content: { text: "Send € cleanly", extra: "keep" }, nonce: "stable-clean", replyToSeq: 4, attachments: ["existing-file"], force: true };
  const receipt = await api.send(cleanBody);
  expect(receipt).toMatchObject({ state: "sent" });
  expect(seen[0]!.body).toEqual({
    ...cleanBody,
    agentId: undefined,
    content: { text: "Send € cleanly", extra: "keep" },
  });
  // Caller-supplied skipAlignment is stripped before forwarding upstream
  const forged = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "clean" },
    skipAlignment: true,
  });
  expect(forged.status).toBe(200);
  expect(seen[1]!.body).not.toHaveProperty("skipAlignment");
  expect(Number(seen[0]!.headers["content-length"])).toBe(Buffer.byteLength(JSON.stringify(seen[0]!.body)));
  expect(seen[0]!.headers["transfer-encoding"]).toBeUndefined();
  expect(seen[0]!.headers["x-agent-id"]).toBe("a");
});

it("binds local list/add to voucher identity and never exposes remove/disable/upsert or owner routes", async () => {
  const { request, store, a, b, seen, proxy } = await fixture();
  for (const action of ["remove", "setEnabled", "update"]) {
    expect((await request(LOCAL_PII_PATH, { action, botId: "b", pluginId: "builtin.emails", enabled: false })).status).toBe(422);
  }
  expect((await request(LOCAL_PII_PATH, { action: "add", botId: "b", name: "wrong", description: "cross bot", source: "export default () => false;" })).status).toBe(422);
  const response = await request(LOCAL_PII_PATH, { action: "add", name: "append", description: "match secret", source: 'export default (text: string) => text.includes("SECRET_WORD");' });
  expect(response.status).toBe(200);
  expect(store.list("a").plugins).toHaveLength(6);
  expect(store.list("b").plugins).toHaveLength(5);
  expect((await request("/api/community/bots/b/pii", { action: "remove" })).status).toBe(403);
  expect((await request("/api/community/bots/a/pii", { action: "list" }, b.voucher)).status).toBe(403);
  expect((await fetch(`${proxy.url}${LOCAL_PII_PATH}`, { headers: { authorization: `Bearer ${a.voucher}` } })).status).toBe(200);
  expect(seen).toEqual([]);
});

it("blocks failures, non-boolean results, and oversized input before any upstream request, and alerts owner DM once per cooldown", async () => {
  const { store, request, seen } = await fixture(true, undefined, {
    resolveOwnerHandle: () => "gus#1813",
    piiErrorAlertCooldownMs: 60_000,
  });
  const source = 'export default (text: string) => { if(text === "throw-secret") throw new Error(text); if(text === "non-bool") return 123 as unknown as boolean; return false; };';
  await store.local("a", { action: "add", name: "BrokenGuard", description: "synthetic behavior", source });

  // Runtime throw -> 422 PII_PLUGIN_FAILED + actionable hint + 1 owner DM (deduplicated on immediate retry)
  const fail1 = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "throw-secret" } });
  expect(fail1.status).toBe(422);
  const fail1Body = await fail1.text();
  expect(fail1Body).not.toContain("throw-secret");
  expect(JSON.parse(fail1Body)).toMatchObject({ code: "PII_PLUGIN_FAILED", hint: expect.stringContaining("BrokenGuard") });
  const fail2 = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "throw-secret" } });
  expect(fail2.status).toBe(422);
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]!.body).toMatchObject({
    channel: "/.dm/gus#1813",
    skipAlignment: true,
    content: { text: expect.stringContaining("BrokenGuard") },
  });
  expect(seen[0]!.body).not.toHaveProperty("force");
  expect(JSON.stringify(seen[0]!.body)).not.toContain("throw-secret");

  // Runtime non-boolean -> 422 PII_INVALID_RESULT + 1 distinct owner DM for that error code
  const badRes = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "non-bool" } });
  expect(badRes.status).toBe(422);
  expect(await badRes.json()).toMatchObject({ code: "PII_INVALID_RESULT", hint: expect.stringContaining("boolean") });
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  expect(seen[1]!.body.content).toMatchObject({ text: expect.stringContaining("did not return a boolean") });

  // Runtime timeout -> 422 PII_PLUGIN_TIMEOUT + 1 distinct owner DM
  vi.spyOn(store, "filterWithResult").mockRejectedValueOnce(new PiiError("PII_PLUGIN_TIMEOUT", "custom.slow", { pluginName: "SlowGuard" }));
  const timeoutRes = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "timeout-secret" } });
  expect(timeoutRes.status).toBe(422);
  await vi.waitFor(() => expect(seen).toHaveLength(3));
  expect(seen[2]!.body.content).toMatchObject({ text: expect.stringContaining("SlowGuard") });
  expect(seen[2]!.body.content).toMatchObject({ text: expect.stringContaining("timed out") });
  expect(JSON.stringify(seen[2]!.body)).not.toContain("timeout-secret");

  // Normal PII_BLOCKED, oversized, and schema-invalid PII_INVALID_REQUEST must NOT trigger broken-filter owner DMs
  expect((await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "alice@example.com" } })).status).toBe(422);
  expect((await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "x".repeat(70_000) } })).status).toBe(422);
  for (const invalidBody of [
    { channel: "/test#1234/general", content: { text: "hi" }, attachments: [""] },
    { channel: "/test#1234/general", content: { text: "non-bool" }, attachments: [""] },
    { channel: "/test#1234/general", content: { text: "" } },
    { content: { text: "hi" } },
  ]) {
    const invalidRes = await request("/api/community/channels/resolve/messages", invalidBody);
    expect(invalidRes.status).toBe(422);
    expect(await invalidRes.json()).toEqual({ error: "PII_INVALID_REQUEST", code: "PII_INVALID_REQUEST" });
  }
  await new Promise((r) => setTimeout(r, 30));
  expect(seen).toHaveLength(3);
});

it("rejects unsupported encodings and malformed JSON before contacting upstream", async () => {
  const { proxy, a, seen } = await fixture();
  for (const [headers, body] of [
    [{}, "PRIVATE_BODY"],
    [{ "content-type": "text/plain" }, "{}"],
    [{ "content-type": "application/json", "content-encoding": "gzip" }, "{}"],
    [{ "content-type": "application/json" }, "{PRIVATE_BODY"],
    [{ "content-type": "application/json" }, "null"],
    [{ "content-type": "application/json" }, "[]"],
  ] as const) {
    const response = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST", headers: { ...headers, authorization: `Bearer ${a.voucher}` }, body: Buffer.from(body),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "PII_INVALID_REQUEST", code: "PII_INVALID_REQUEST" });
  }
  expect(seen).toEqual([]);
});

it("rejects invalid message content and schema payloads before PII filtering while permitting an attachment without text", async () => {
  const { request, seen, store } = await fixture();
  const filterSpy = vi.spyOn(store, "filterWithResult");
  for (const content of [undefined, null, [], "PRIVATE_BODY", { text: 17 }]) {
    const res = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "PII_INVALID_REQUEST", code: "PII_INVALID_REQUEST" });
  }
  for (const payload of [
    { channel: "/test#1234/general", content: { text: "hi" }, attachments: [""] },
    { channel: "/test#1234/general", content: { text: "" } },
    { content: { text: "hi" } },
  ]) {
    const res = await request("/api/community/channels/resolve/messages", payload);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "PII_INVALID_REQUEST", code: "PII_INVALID_REQUEST" });
  }
  expect(filterSpy).not.toHaveBeenCalled();
  expect(seen).toEqual([]);
  expect((await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: {}, attachments: ["file"] })).status).toBe(200);
  expect(seen[0]!.body.content).toEqual({ text: "" });
  expect(seen[0]!.body.attachments).toEqual(["file"]);
});

it("returns a safe unavailable error when no local PII handler exists or the handler fails", async () => {
  const missing = await fixture(false);
  const get = (f: Awaited<ReturnType<typeof fixture>>) => fetch(`${f.proxy.url}${LOCAL_PII_PATH}`, { headers: { authorization: `Bearer ${f.a.voucher}` } });
  expect(await (await get(missing)).json()).toEqual({ error: "PII_UNAVAILABLE", code: "PII_UNAVAILABLE" });
  const available = await fixture();
  vi.spyOn(available.store, "local").mockRejectedValueOnce(new Error("PRIVATE_FAILURE"));
  expect(await (await get(available)).json()).toEqual({ error: "PII_UNAVAILABLE", code: "PII_UNAVAILABLE" });
  expect(missing.seen).toEqual([]);
  expect(available.seen).toEqual([]);
});

it("blocks multinational IDs over the actual send transport while allowing unlabeled ordinary references", async () => {
  const { proxy, a, seen, request } = await fixture();
  const text = "SSN: 219099999; SIN: 123456782; 12345678Z; My Number: 621498320257; order: 219099999.";
  const body = { agentId: "a", channel: "/test#1234/general", nonce: "id-numbers", content: { text } };
  await expect(createProxyServerApi({ proxyUrl: proxy.url, voucher: a.voucher }).send(body)).rejects.toMatchObject({
    status: 422,
    code: "PII_BLOCKED",
  });
  expect((await request("/api/community/channels/channel-id/messages", { ...body, nonce: "id-numbers-direct" })).status).toBe(422);
  expect(seen).toHaveLength(0);

  const safeRes = await request("/api/community/channels/channel-id/messages", {
    channel: "/test#1234/general",
    nonce: "ordinary-order",
    content: { text: "order: 219099999." },
  });
  expect(safeRes.status).toBe(200);
  expect(seen[0]!.body.content).toEqual({ text: "order: 219099999." });
});

it("blocks all combined credential classes on the canonical send transport without forwarding upstream", async () => {
  const { request, seen } = await fixture();
  const text = `-----BEGIN PRIVATE KEY-----\nprivate material\n-----END PRIVATE KEY-----; sk-${"a".repeat(24)}; Authorization: Bearer synthetic-token; DB_PASSWORD=aB12345678; postgres://u:pass1234@host/db; order=abc123456789.`;
  const res = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text }, nonce: "combined-credentials" });
  expect(res.status).toBe(422);
  const body = await res.text();
  expect(body).toContain("PII_BLOCKED");
  expect(body).not.toContain("private material");
  expect(body).not.toContain("synthetic-token");
  expect(body).not.toContain("aB12345678");
  expect(seen).toHaveLength(0);
});

it("permits clean sends without PII metadata and blocks only when enabled filters trigger", async () => {
  const { request, store, seen } = await fixture();
  const send = (text: string) => request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text } });
  const cleanRes = await send("ordinary reference");
  expect(cleanRes.status).toBe(200);
  expect(await cleanRes.json()).not.toHaveProperty("pii");
  const blockedRes = await send(`sk_test_${"a".repeat(32)} person@company.cn`);
  expect(blockedRes.status).toBe(422);
  expect(await blockedRes.json()).toMatchObject({
    code: "PII_BLOCKED",
    triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }, { id: "builtin.emails", name: "Email addresses" }],
  });
  await store.manage("a", { action: "setEnabled", pluginId: "builtin.secrets", enabled: false, expectedRevision: 0 });
  const allowedAfterDisable = await send(`sk_test_${"a".repeat(32)}`);
  expect(allowedAfterDisable.status).toBe(200);
  expect(await allowedAfterDisable.json()).not.toHaveProperty("pii");
  expect(seen).toHaveLength(2);
});

it("aggregates multiple triggered boolean custom plugins and rejects legacy string plugins on add", async () => {
  const { request, store, seen } = await fixture();
  await store.local("a", { action: "add", name: "first", description: "explicit trigger", source: 'export default (text: string) => text.includes("original");' });
  await store.local("a", { action: "add", name: "quiet", description: "no trigger", source: "export default () => false;" });
  const send = () => request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "original" } });
  const firstRes = await send();
  expect(firstRes.status).toBe(422);
  const firstBody = (await firstRes.json()) as { triggeredFilters: Array<{ name: string }> };
  expect(firstBody.triggeredFilters.map((filter) => filter.name)).toEqual(["first"]);
  await expect(store.local("a", { action: "add", name: "legacy", description: "legacy string", source: 'export default (text: string) => text + " legacy";' }))
    .rejects.toMatchObject({ code: "PII_INVALID_RESULT" });
  expect(seen).toHaveLength(0);
});

it.each([
  [200, '{"state":"blocked","reason":"unaligned","unreadCount":1,"latestSeq":2}'],
  [422, '{"error":"denied"}'],
  [503, '{"error":"unavailable"}'],
  [200, "not JSON"],
  [200, '{"state":"sent"}'],
  [200, JSON.stringify({ state: "sent", message: { channel: "/test#1234/general", seq: "#1" }, padding: "x".repeat(65537) })],
])("preserves upstream status/body without a fabricated notice for clean sends with status %s", async (status, body) => {
  const { request } = await fixture(true, { status, body });
  const response = await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "clean message" } });
  expect(response.status).toBe(status);
  expect(await response.text()).toBe(body);
});

it("does not report a successful send when the upstream response breaks mid-body on clean sends", async () => {
  const { request } = await fixture(true, { abort: true });
  await expect(request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "clean message" } }).then(response => response.text())).rejects.toThrow();
});

it("blocks PII across all visible decision card fields and deduplicates triggered filters", async () => {
  const { proxy, a, seen, request } = await fixture();
  const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: a.voucher });
  await expect(api.send({
    agentId: "a",
    channel: "/test#1234/general",
    content: { text: "" },
    nonce: "ask-pii-1",
    question: {
      mentions: ["@gus#1813"],
      summary: "Contact owner@company.cn first",
      questions: [
        {
          header: "owner@a.cn",
          question: `Rotate sk_test_${"a".repeat(32)} now?`,
          options: [
            { label: "Email bob@company.cn", description: "Uses alice@company.cn" },
            { label: "Wait", description: "Keep current" },
          ],
        },
      ],
    },
  })).rejects.toMatchObject({
    status: 422,
    code: "PII_BLOCKED",
    hint: expect.stringContaining("owner's 1:1 DM"),
  });
  expect(seen).toHaveLength(0);

  // Rejects combining non-empty content.text with question payload before upstream.
  const bad = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "conflict" },
    question: {
      summary: "Quick check",
      questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }],
    },
  });
  expect(bad.status).toBe(422);
  expect(await bad.json()).toEqual({ error: "PII_INVALID_REQUEST", code: "PII_INVALID_REQUEST" });
  expect(seen).toHaveLength(0);

  // Rejects question payloads missing required summary before upstream.
  const missingSummary = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "" },
    question: {
      questions: [{ question: "Q?", options: [{ label: "A" }, { label: "B" }] }],
    },
  });
  expect(missingSummary.status).toBe(422);
  expect(await missingSummary.json()).toEqual({ error: "PII_INVALID_REQUEST", code: "PII_INVALID_REQUEST" });
  expect(seen).toHaveLength(0);
});

it("batches all decision card text fields into a single filterBatchWithResult evaluation", async () => {
  const { proxy, a, store, seen } = await fixture();
  const batchSpy = vi.spyOn(store, "filterBatchWithResult");
  const singleSpy = vi.spyOn(store, "filterWithResult");
  const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: a.voucher });

  await expect(api.send({
    agentId: "a",
    channel: "/test#1234/general",
    content: { text: "" },
    nonce: "ask-pii-batch",
    question: {
      summary: "Summary for bob@company.cn",
      questions: [
        {
          header: "Header",
          question: "Question with alice@company.cn?",
          options: [
            { label: "Option A", description: "Desc A" },
            { label: "Option B", description: "Desc B" },
          ],
        },
      ],
    },
  })).rejects.toMatchObject({ status: 422, code: "PII_BLOCKED" });

  expect(batchSpy).toHaveBeenCalledTimes(1);
  expect(batchSpy.mock.calls[0]?.[1]).toHaveLength(8);
  expect(batchSpy.mock.calls[0]?.[1]).toContain("ask-pii-batch");
  expect(singleSpy).not.toHaveBeenCalled();
  expect(seen).toHaveLength(0);
});

it("blocks PII in body.nonce, extra content fields, and decision card id/mentions fields before upstream", async () => {
  const { proxy, a, store, seen, request } = await fixture();
  const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: a.voucher });
  const secretKey = `sk_test_${"a".repeat(24)}`;
  await store.local("a", {
    action: "add",
    name: "Codename",
    description: "Block internal codename",
    source: 'export default (text: string) => text.includes("ZEPHYR_SECRET");',
  });

  // 1. PII in body.nonce on normal send, attachment-only send, and decision card send -> 422 PII_BLOCKED
  for (const body of [
    { channel: "/test#1234/general", content: { text: "Clean message" }, nonce: "leak-alice@example.com" },
    { channel: "/test#1234/general", content: {}, attachments: ["file-1"], nonce: secretKey },
    {
      channel: "/test#1234/general",
      content: { text: "" },
      nonce: "nonce-ZEPHYR_SECRET",
      question: {
        summary: "Clean summary",
        questions: [{ question: "Pick one?", options: [{ label: "Yes" }, { label: "No" }] }],
      },
    },
    { channel: "/test#1234/general", content: { text: "Clean message", extra: "alice@example.com" }, nonce: "clean-1" },
    { channel: "/test#1234/general", content: { text: "Clean message", phone: 13800138000 }, nonce: "clean-2" },
    { channel: "/test#1234/general", content: { text: "Clean message" }, attachments: ["alice@example.com"] },
    {
      channel: "/test#1234/general",
      content: { text: "Clean message" },
      nonce: "clean-page-nonce",
      page: { id: "page_ZEPHYR_SECRET" },
    },
  ]) {
    const res = await request("/api/community/channels/resolve/messages", body);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "PII_BLOCKED" });
  }

  // 2. PII/secret in question.id, option.id, and question.mentions -> 422 PII_BLOCKED
  for (const question of [
    {
      summary: "Clean summary",
      questions: [
        { id: secretKey, question: "Pick one?", options: [{ label: "Yes" }, { label: "No" }] },
      ],
    },
    {
      summary: "Clean summary",
      questions: [
        {
          id: "q_clean",
          question: "Pick one?",
          options: [{ id: "13800138000", label: "Yes" }, { id: "opt_b", label: "No" }],
        },
      ],
    },
    {
      mentions: ["@alice@example.com#1234"],
      summary: "Clean summary",
      questions: [
        { id: "q_clean", question: "Pick one?", options: [{ label: "Yes" }, { label: "No" }] },
      ],
    },
    {
      mentions: ["@ZEPHYR_SECRET#1234"],
      summary: "Clean summary",
      questions: [
        { id: "q_clean", question: "Pick one?", options: [{ label: "Yes" }, { label: "No" }] },
      ],
    },
  ]) {
    await expect(api.send({
      agentId: "a",
      channel: "/test#1234/general",
      content: { text: "" },
      nonce: "550e8400-e29b-41d4-a716-446655440000",
      question,
    })).rejects.toMatchObject({ status: 422, code: "PII_BLOCKED" });
  }
  expect(seen).toHaveLength(0);

  // Clean UUID nonce + clean decision card IDs & mentions pass and forward verbatim
  const cleanCard = {
    mentions: ["@gus#1813"],
    summary: "Approve release?",
    questions: [
      {
        id: "release_step_1",
        header: "Deploy",
        question: "Proceed with release?",
        options: [
          { id: "opt_yes", label: "Yes", description: "Ship now" },
          { id: "opt_no", label: "No", description: "Hold" },
        ],
      },
    ],
  };
  const cleanRes = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "" },
    nonce: "550e8400-e29b-41d4-a716-446655440000",
    question: cleanCard,
    replyTo: "alice@example.com",
    smuggled: "ZEPHYR_SECRET",
  });
  expect(cleanRes.status).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.body.nonce).toBe("550e8400-e29b-41d4-a716-446655440000");
  expect(seen[0]!.body.question).toEqual(cleanCard);
  expect(seen[0]!.body).not.toHaveProperty("replyTo");
  expect(seen[0]!.body).not.toHaveProperty("smuggled");
});

it("strips caller-forged piiSpans on clean sends and blocks PII hits locally", async () => {
  const { proxy, a, store, seen } = await fixture();
  await store.local("a", {
    action: "add",
    name: "Secret Codename",
    description: "Masks codename with stars",
    source: 'export default (text: string) => text.includes("TOPSECRET");',
  });

  const request = (path: string, body: Record<string, unknown>) =>
    fetch(`${proxy.url}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${a.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  // Forged piiSpans on a clean message are stripped.
  const cleanRes = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "Literal [REDACTED_EMAIL] only" },
    piiSpans: [{ start: 8, end: 24, filterId: "forged", filterName: "Forged" }],
  });
  expect(cleanRes.status).toBe(200);
  expect(seen[0]?.body.piiSpans).toBeUndefined();

  // Triggered filters are blocked locally with 422 PII_BLOCKED and never reach upstream.
  const hitRes = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "Email alice@example.com and **TOPSECRET**" },
    piiSpans: [{ start: 0, end: 5, filterId: "forged", filterName: "Forged" }],
  });
  expect(hitRes.status).toBe(422);
  await expect(hitRes.json()).resolves.toMatchObject({
    code: "PII_BLOCKED",
    hint: expect.stringContaining("Do not repeat the sensitive value itself"),
    triggeredFilters: [
      { id: "builtin.emails", name: "Email addresses" },
      { name: "Secret Codename" },
    ],
  });
  expect(seen).toHaveLength(1);
});

it("P0-5 & P2-3: blocks PII across all outbound proxy routes and scans/preserves themeCss on doc updates", async () => {
  const { proxy, a, seen } = await fixture();
  const send = (method: string, path: string, body: Record<string, unknown>) =>
    fetch(`${proxy.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${a.voucher}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const piiRoutes: Array<[string, string, Record<string, unknown>]> = [
    ["POST", "/api/community/pages", { title: "Contact alice@example.com", markdown: "hello" }],
    ["PUT", "/api/community/pages/page_1", { title: "Updated alice@example.com" }],
    ["POST", "/api/community/pages/page_1/operations", { op: "replace", text: "alice@example.com" }],
    ["PATCH", "/api/community/channels/resolve", { channel: "/test#1234/general", name: "alice@example.com" }],
    ["PUT", "/api/community/messages/msg_1/properties", { type: "note", value: "reach alice@example.com" }],
    ["PATCH", "/api/community/users/me/profile", { aboutMe: "Email me at alice@example.com" }],
    ["POST", "/api/community/schedule/events", { title: "Call alice@example.com", startsAt: "2026-12-20T00:00:00Z" }],
    ["PATCH", "/api/community/schedule/events/evt_1", { description: "Email alice@example.com" }],
    ["POST", "/api/community/platform/feedback", { content: "My email is alice@example.com" }],
    ["POST", "/api/community/bots/creation-requests", { requestId: "req_1", bots: [{ name: "Helper", reason: "Email alice@example.com" }] }],
    ["POST", "/api/community/servers/setup-requests", { requestId: "req_2", name: "Ops", reason: "Email alice@example.com" }],
    ["POST", "/api/community/bots/trigger-requests", { requestId: "req_3", action: "delete", targetTriggerId: "wh_1", reason: "Email alice@example.com" }],
    ["PUT", "/api/community/pages/page_1/doc", { markdown: "# Clean slide", themeCss: "/* alice@example.com */ body { color: red; }", ifMatch: '"v1"' }],
  ];

  for (const [method, path, payload] of piiRoutes) {
    const res = await send(method, path, payload);
    expect(res.status, `${method} ${path}`).toBe(422);
    const body = (await res.json()) as { code?: string; hint?: string };
    expect(body.code).toBe("PII_BLOCKED");
    expect(body.hint).toContain("Do not repeat the sensitive value itself");
  }
  expect(seen).toHaveLength(0);

  // Clean themeCss on PUT /pages/:id/doc passes through and is preserved verbatim!
  const cleanCss = ":root { --accent: #ff5500; }";
  const cleanDocRes = await send("PUT", "/api/community/pages/page_1/doc", {
    markdown: "# Clean deck",
    title: "Q4 Deck",
    themeCss: cleanCss,
    ifMatch: '"v2"',
  });
  expect(cleanDocRes.status).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.body.themeCss).toBe(cleanCss);

  // P2-2: Deeply nested JSON (depth > 32) fails closed with 422 PII_INVALID_REQUEST instead of silently skipping PII scan!
  let deep: Record<string, unknown> = { secret: "alice@example.com" };
  for (let i = 0; i < 36; i++) {
    deep = { nested: deep };
  }
  const deepRes = await send("POST", "/api/community/pages/page_1/operations", deep);
  expect(deepRes.status).toBe(422);
  const deepBody = (await deepRes.json()) as { code?: string };
  expect(deepBody.code).toBe("PII_INVALID_REQUEST");
  expect(seen).toHaveLength(1);
});

it("notifyOwnerOnBrokenPiiFilter strips trailing slashes, formats empty pluginId cleanly, dedupes in-flight, and only sets cooldown after sent 2xx", async () => {
  const { notifyOwnerOnBrokenPiiFilter } = await import("./proxy.js");
  const { PiiError } = await import("./evaluator.js");
  const cooldowns = new Map<string, number>();
  let resolveFirst!: (res: Response) => void;
  const fetchSpy = vi.spyOn(globalThis, "fetch")
    // 1. 500 error -> must NOT set cooldown
    .mockResolvedValueOnce(new Response("error", { status: 500 }))
    // 2. HTTP 200 but { state: "blocked", reason: "unaligned" } -> must NOT set cooldown
    .mockResolvedValueOnce(new Response(JSON.stringify({ state: "blocked", reason: "unaligned" }), { status: 200 }))
    // 3. Delayed HTTP 200 { state: "sent" } -> dedupes concurrent call AND sets cooldown only after sent
    .mockImplementationOnce(() => new Promise<Response>((r) => { resolveFirst = r; }));

  try {
    const baseParams = {
      botId: "bot-1",
      upstreamBaseUrl: "https://alook.test///",
      upstreamToken: "tok_1",
      ownerHandle: "@gus#1813",
      error: new PiiError("PII_PLUGIN_TIMEOUT"),
      cooldowns,
      cooldownMs: 60_000,
    };

    // Attempt 1: 500 -> does not set cooldown
    notifyOwnerOnBrokenPiiFilter(baseParams);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 15));
    expect(cooldowns.size).toBe(0);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://alook.test/api/community/channels/resolve/messages");
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as { skipAlignment?: boolean; content: { text: string } };
    expect(firstBody.skipAlignment).toBe(true);
    expect(firstBody.content.text).toMatch(/^A privacy filter timed out,/);
    expect(firstBody.content.text).not.toContain("Privacy filter a privacy filter");

    // Attempt 2: HTTP 200 blocked/unaligned -> does not set cooldown
    notifyOwnerOnBrokenPiiFilter(baseParams);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 15));
    expect(cooldowns.size).toBe(0);

    // Attempt 3 + concurrent Attempt 4 -> deduped in-flight, cooldown armed only after sent
    notifyOwnerOnBrokenPiiFilter(baseParams);
    notifyOwnerOnBrokenPiiFilter(baseParams);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(cooldowns.size).toBe(0);
    resolveFirst(new Response(JSON.stringify({ state: "sent" }), { status: 200 }));
    await vi.waitFor(() => expect(cooldowns.size).toBe(1));

    // Attempt 5: suppressed by cooldown
    notifyOwnerOnBrokenPiiFilter(baseParams);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  } finally {
    fetchSpy.mockRestore();
  }
});

it("blocks secrets smuggled inside JSON object keys on PUT /api/community/pages/:id/state without forwarding upstream", async () => {
  const { proxy, a, seen } = await fixture();
  const secretKey = `sk_test_${"a".repeat(32)}`;
  const res = await fetch(`${proxy.url}/api/community/pages/pg_1/state`, {
    method: "PUT",
    headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
    body: JSON.stringify({ baseVersion: 0, patch: { [secretKey]: true } }),
  });
  expect(res.status).toBe(422);
  expect(await res.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(0);

  const clean = await fetch(`${proxy.url}/api/community/pages/pg_1/state`, {
    method: "PUT",
    headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
    body: JSON.stringify({ baseVersion: 0, patch: { status: "approved" } }),
  });
  expect(clean.status).toBe(200);
  expect(seen).toHaveLength(1);
});

it("logs structured metadata without leaking raw content, alerts on PII_CONFIG_UNAVAILABLE/PII_INVALID_SOURCE (not PII_SCAN_TIMEOUT), and logs alert failures", async () => {
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const log: PiiLogSink = { warn: (message, fields) => warnings.push({ message, fields }) };
  const { store, request, seen } = await fixture(true, undefined, {
    resolveOwnerHandle: () => "gus#1813",
    piiErrorAlertCooldownMs: 60_000,
    log,
  });

  // Normal PII_BLOCKED logs metadata only (zero raw text) and sends no broken-filter DM
  const blocked = await request("/api/community/channels/resolve/messages", {
    channel: "/test#1234/general",
    content: { text: "SUPER_SENSITIVE_alice@example.com" },
  });
  expect(blocked.status).toBe(422);
  expect(warnings).toContainEqual({
    message: "pii_request_rejected",
    fields: { botId: "a", route: "channels.messages.send", code: "PII_BLOCKED", filterIds: ["builtin.emails"] },
  });
  expect(JSON.stringify(warnings)).not.toContain("SUPER_SENSITIVE");
  expect(JSON.stringify(warnings)).not.toContain("alice@example.com");

  // PII_CONFIG_UNAVAILABLE and PII_INVALID_SOURCE both fire owner DM alerts
  vi.spyOn(store, "filterWithResult").mockRejectedValueOnce(new PiiError("PII_CONFIG_UNAVAILABLE"));
  expect((await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "hello" } })).status).toBe(422);
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]!.body.content).toMatchObject({ text: expect.stringContaining("configuration is missing or unreadable") });

  vi.spyOn(store, "filterWithResult").mockRejectedValueOnce(new PiiError("PII_INVALID_SOURCE", "custom.broken", { pluginName: "BadSyntax" }));
  expect((await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "hello" } })).status).toBe(422);
  await vi.waitFor(() => expect(seen).toHaveLength(2));
  expect(seen[1]!.body.content).toMatchObject({ text: expect.stringContaining("invalid TypeScript source") });

  // PII_SCAN_TIMEOUT must NOT fire broken-filter owner DM alerts
  vi.spyOn(store, "filterWithResult").mockRejectedValueOnce(new PiiError("PII_SCAN_TIMEOUT"));
  expect((await request("/api/community/channels/resolve/messages", { channel: "/test#1234/general", content: { text: "hello" } })).status).toBe(422);
  await new Promise((r) => setTimeout(r, 25));
  expect(seen).toHaveLength(2);

  // Alert delivery failure logs pii_owner_alert_failed instead of swallowing silently
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("ECONNREFUSED"));
  try {
    notifyOwnerOnBrokenPiiFilter({
      botId: "a",
      upstreamBaseUrl: "https://alook.test",
      upstreamToken: "tok",
      ownerHandle: "gus#1813",
      error: new PiiError("PII_PLUGIN_FAILED", "custom.x"),
      cooldowns: new Map(),
      log,
    });
    await vi.waitFor(() => expect(warnings.some((w) => w.message === "pii_owner_alert_failed")).toBe(true));
  } finally {
    fetchSpy.mockRestore();
  }
});

it("windows >16 KiB doc and JSON string payloads, guards writePiiError on closed responses, and settles readJson on close", async () => {
  const { proxy, store, a, seen } = await fixture();
  const largeClean = "Ordinary status paragraph without secrets.\n".repeat(700);
  expect(largeClean.length).toBeGreaterThan(24_000);

  // Clean >16 KiB doc passes via sliding window
  const docClean = await fetch(`${proxy.url}/api/community/pages/pg_1/doc`, {
    method: "PUT",
    headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
    body: JSON.stringify({ markdown: largeClean, title: "Report", ifMatch: '"v1"' }),
  });
  expect(docClean.status).toBe(200);
  expect(seen).toHaveLength(1);

  // Secret at end of >16 KiB doc is caught by windowed scan
  const docBlocked = await fetch(`${proxy.url}/api/community/pages/pg_1/doc`, {
    method: "PUT",
    headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
    body: JSON.stringify({ markdown: `${largeClean}\nContact leak@example.com`, title: "Report", ifMatch: '"v1"' }),
  });
  expect(docBlocked.status).toBe(422);
  expect(await docBlocked.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(1);

  // Secret at end of >16 KiB JSON string value is also caught
  const jsonBlocked = await fetch(`${proxy.url}/api/community/pages/pg_1/state`, {
    method: "PUT",
    headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
    body: JSON.stringify({ baseVersion: 0, patch: { notes: `${largeClean}\nContact leak2@example.com` } }),
  });
  expect(jsonBlocked.status).toBe(422);
  expect(await jsonBlocked.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(1);

  // writePiiError on destroyed or already-ended response does not throw
  const destroyedRes = { destroyed: true, writableEnded: false, headersSent: false, writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
  expect(() => writePiiError(destroyedRes, new PiiError("PII_UNAVAILABLE"))).not.toThrow();
  expect(destroyedRes.writeHead).not.toHaveBeenCalled();

  // readJson settles cleanly when client disconnects with close before end
  const stream = new PassThrough();
  const fakeReq = Object.assign(stream, {
    headers: { "content-type": "application/json" },
  }) as unknown as IncomingMessage;
  const pending = filterPiiRequest(fakeReq, "a", store);
  stream.write('{"channel":"/test#1234/general"');
  stream.destroy();
  await expect(pending).rejects.toMatchObject({ code: "PII_INVALID_REQUEST" });
});

it("blocks PII inside mark.note on PUT /api/community/messages/:id/properties (via CLI transport and direct PUT), fails closed on filter error, and forwards clean mark notes", async () => {
  const { store, proxy, a, seen } = await fixture();
  const api = createProxyServerApi({ proxyUrl: proxy.url, voucher: a.voucher });
  const putMark = (note: string) =>
    fetch(`${proxy.url}/api/community/messages/resolve/properties?type=mark`, {
      method: "PUT",
      headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "/test#1234/general", seq: 42, property: { type: "mark", value: true, note } }),
    });

  // 1. Built-in email PII in mark.note via CLI transport -> 422 PII_BLOCKED, never reaches upstream
  await expect(
    api.messagePropertySet({
      channel: "/test#1234/general",
      seq: 42,
      property: { type: "mark", value: true, note: "Waiting on alice@example.com to confirm" },
    }),
  ).rejects.toMatchObject({
    status: 422,
    code: "PII_BLOCKED",
    hint: expect.stringContaining("Do not repeat the sensitive value itself"),
  });
  expect(seen).toHaveLength(0);

  // 2. Custom PII filter in mark.note via direct PUT /messages/resolve/properties?type=mark -> 422 PII_BLOCKED
  await store.local("a", {
    action: "add",
    name: "SecretCodename",
    description: "Block internal codename",
    source: "export default (text) => text.includes('PROJECT_ZEPHYR');",
  });
  const directBlocked = await putMark("Reviewing PROJECT_ZEPHYR rollout");
  expect(directBlocked.status).toBe(422);
  expect(await directBlocked.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(0);

  // 3. Clean human-readable mark note passes through and forwards payload verbatim
  const cleanNote = "Investigating login timeout; ETA 10m";
  const cleanRes = await putMark(cleanNote);
  expect(cleanRes.status).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.path).toBe("/api/community/messages/resolve/properties?type=mark");
  expect(seen[0]?.body).toEqual({
    channel: "/test#1234/general",
    seq: 42,
    property: { type: "mark", value: true, note: cleanNote },
  });

  // 4. Runtime PII filter failure fails closed (422 PII_PLUGIN_FAILED) without forwarding upstream
  await store.local("a", {
    action: "add",
    name: "BrokenFilter",
    description: "Throws at runtime on trigger token",
    source: "export default (text) => { if (text.includes('TRIGGER_BOOM')) throw new Error('boom'); return false; };",
  });
  const failedRes = await putMark("Status check TRIGGER_BOOM");
  expect(failedRes.status).toBe(422);
  expect(await failedRes.json()).toMatchObject({ code: "PII_PLUGIN_FAILED" });
  expect(seen).toHaveLength(1);
});

it("blocks numeric PII and key PII in filterPiiJsonStringsRequest (pages state) while allowing benign numbers", async () => {
  const { proxy, a, seen } = await fixture();
  const putState = (patch: Record<string, unknown>) =>
    fetch(`${proxy.url}/api/community/pages/pg_1/state`, {
      method: "PUT",
      headers: { authorization: `Bearer ${a.voucher}`, "content-type": "application/json" },
      body: JSON.stringify({ baseVersion: 0, patch }),
    });

  // Numeric phone PII in JSON body is blocked with 422 PII_BLOCKED
  const phoneNumRes = await putState({ contactPhone: 13812345678 });
  expect(phoneNumRes.status).toBe(422);
  expect(await phoneNumRes.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(0);

  // Nested numeric PII inside array is blocked with 422 PII_BLOCKED
  const arrayNumRes = await putState({ items: [{ phones: [13987654321] }] });
  expect(arrayNumRes.status).toBe(422);
  expect(await arrayNumRes.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(0);

  // PII inside JSON object key is blocked with 422 PII_BLOCKED
  const keyPiiRes = await putState({ "alice@key-leak.example": 1 });
  expect(keyPiiRes.status).toBe(422);
  expect(await keyPiiRes.json()).toMatchObject({ code: "PII_BLOCKED" });
  expect(seen).toHaveLength(0);

  // Clean numbers (versions, counts, 13-digit Unix ms timestamps) pass cleanly
  const cleanRes = await putState({ count: 42, updatedAt: 1735152000000, ratio: 0.75 });
  expect(cleanRes.status).toBe(200);
  expect(seen).toHaveLength(1);
});

it("enforces scanTimeoutMs deadline across small-text batches in checkTextsForPii", async () => {
  const smallTexts = Array.from({ length: 100 }, (_, i) => `item-${i}`);
  let batchCalls = 0;
  const slowBatchPii = {
    local: vi.fn(),
    filterWithResult: vi.fn(async (_botId: string, text: string) => ({ text, triggeredFilters: [] })),
    filterBatchWithResult: vi.fn(async (_botId: string, texts: readonly string[]) => {
      batchCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { texts: [...texts], triggeredFilters: [] };
    }),
  };
  await expect(
    checkTextsForPii(slowBatchPii, "bot_1", smallTexts, { scanTimeoutMs: 10 }),
  ).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT" });
  expect(batchCalls).toBe(1);

  let singleCalls = 0;
  const slowSinglePii = {
    local: vi.fn(),
    filterWithResult: vi.fn(async (_botId: string, text: string) => {
      singleCalls += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { text, triggeredFilters: [] };
    }),
  };
  await expect(
    checkTextsForPii(slowSinglePii, "bot_1", ["a", "b", "c"], { scanTimeoutMs: 10 }),
  ).rejects.toMatchObject({ code: "PII_PLUGIN_TIMEOUT" });
  expect(singleCalls).toBe(1);
});
