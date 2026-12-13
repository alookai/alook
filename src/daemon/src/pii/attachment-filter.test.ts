import { afterEach, describe, expect, it } from "vitest";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
  PII_ATTACHMENT_FILTERED_HEADER,
  PII_ATTACHMENT_FILTERS_HEADER,
  PII_ATTACHMENT_MAX_BYTES,
  decodePiiAttachmentFiltersHeader,
  encodePiiAttachmentFiltersHeader,
} from "@alook/shared";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { PiiStore } from "./store.js";
import {
  PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT,
  detectTextAttachmentForPii,
  filterPiiAttachmentUploadRequest,
  isTextAttachmentFilename,
  isTextAttachmentMime,
  normalizePiiAttachmentFilters,
  splitTextForPiiAttachment,
} from "./attachment-filter.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function createUploadProxyFixture(
  options: {
    withPii?: boolean;
    withSelfUploads?: boolean;
    beforeForwardRequest?: (agentId: string, method: string, pathname: string) => Promise<void>;
  } = {},
) {
  const { withPii = true, withSelfUploads = true, beforeForwardRequest } = options;
  const directory = mkdtempSync(join(tmpdir(), "pii-att-proxy-"));
  cleanup.push(() => rmSync(directory, { force: true, recursive: true }));

  const seen: Array<{
    headers: Record<string, string | string[] | undefined>;
    fileBytes: Buffer;
    filename: string;
    fileType: string;
    fieldKeys: string[];
  }> = [];
  let uploadCounter = 0;

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks);
    const contentType = req.headers["content-type"] ?? "";
    const response = new Response(new Uint8Array(rawBody), {
      headers: { "content-type": contentType },
    });
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- local test stub with bounded multipart payload
    const form = await response.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no file" }));
      return;
    }
    const fileBytes = Buffer.from(await file.arrayBuffer());
    seen.push({
      headers: { ...req.headers },
      fileBytes,
      filename: file.name,
      fileType: file.type,
      fieldKeys: [...form.keys()],
    });
    const id = `att_${++uploadCounter}`;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id,
      filename: file.name,
      contentType: file.type || "application/octet-stream",
      size: fileBytes.byteLength,
      hasThumbnail: false,
    }));
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("missing upstream address");

  const store = new PiiStore(join(directory, "state"));
  cleanup.push(() => store.close());
  const selfUploads = withSelfUploads ? new LocalSelfUploadCache({ maxEntryBytes: 2 * 1024 * 1024 }) : undefined;
  const broker = new CredentialBroker({
    upstreamBaseUrl: `http://127.0.0.1:${address.port}`,
    voucherDir: join(directory, "vouchers"),
  });
  const bot = broker.mint("bot-a", "launch-a", ["send", "read", "attach"], "synthetic-a");
  const proxy = await startCredentialProxy(broker, {
    ...(beforeForwardRequest ? { beforeForwardRequest } : {}),
    localServices: {
      ...(withPii ? { pii: store } : {}),
      ...(selfUploads ? { selfUploads } : {}),
    },
  });
  cleanup.push(() => proxy.close());

  const upload = async (
    bytes: Uint8Array | Buffer,
    filename: string,
    contentType: string,
    extraHeaders: Record<string, string> = {},
    extraFields: Record<string, string> = {},
  ) => {
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append("file", new Blob([copy], { type: contentType }), filename);
    for (const [k, v] of Object.entries(extraFields)) {
      form.append(k, v);
    }
    return fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        ...extraHeaders,
      },
      body: form,
    });
  };

  return { store, selfUploads, proxy, bot, seen, upload };
}

describe("detectTextAttachmentForPii", () => {
  it("detects text by MIME, extension, and strict UTF-8 sniffing while rejecting >64 KiB and binary bytes", () => {
    const utf8 = Buffer.from("contact alice@example.com", "utf8");
    expect(detectTextAttachmentForPii(utf8, "report.md", "text/markdown")).toMatchObject({ matchedBy: "mime" });
    expect(detectTextAttachmentForPii(utf8, "config.yaml", "application/octet-stream")).toMatchObject({ matchedBy: "extension" });
    expect(detectTextAttachmentForPii(utf8, "opaque.bin", "application/octet-stream")).toMatchObject({ matchedBy: "utf8" });

    expect(isTextAttachmentMime("image/svg+xml")).toBe(true);
    expect(isTextAttachmentMime("application/vnd.api+json; charset=utf-8")).toBe(true);
    expect(isTextAttachmentMime("image/png")).toBe(false);
    expect(isTextAttachmentFilename(".env.production")).toBe(true);
    expect(isTextAttachmentFilename("Dockerfile")).toBe(true);
    expect(isTextAttachmentFilename("photo.png")).toBe(false);

    // > 64 KiB passes through
    expect(detectTextAttachmentForPii(Buffer.alloc(PII_ATTACHMENT_MAX_BYTES + 1, 0x61), "big.txt", "text/plain")).toBeNull();
    // Exactly 64 KiB is checked
    expect(detectTextAttachmentForPii(Buffer.alloc(PII_ATTACHMENT_MAX_BYTES, 0x61), "exact.txt", "text/plain")).not.toBeNull();
    // NUL byte rejected even with .txt / text/plain
    expect(detectTextAttachmentForPii(Buffer.from([0x61, 0x00, 0x62]), "fake.txt", "text/plain")).toBeNull();
    // PNG magic bytes rejected
    expect(detectTextAttachmentForPii(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), "pic.png", "image/png")).toBeNull();
    // Invalid UTF-8 with octet-stream rejected
    expect(detectTextAttachmentForPii(Buffer.from([0xff, 0xfe, 0x80, 0x81]), "data.bin", "application/octet-stream")).toBeNull();
  });

  it("deduplicates and truncates normalized attachment filter metadata safely", () => {
    const out = normalizePiiAttachmentFilters([
      { id: "f1", name: "Email addresses" },
      { id: "f1", name: "Duplicate" },
      { id: "f2", name: "x".repeat(80) },
    ]);
    expect(out).toEqual([
      { filterId: "f1", filterName: "Email addresses" },
      { filterId: "f2", filterName: "x".repeat(64) },
    ]);
  });
});

describe("credential proxy attachment PII filtering", () => {
  it("filters <=64 KiB text and application/octet-stream UTF-8 attachments, sends metadata header, and caches redacted bytes", async () => {
    const { seen, selfUploads, upload } = await createUploadProxyFixture();

    const mdRes = await upload(
      Buffer.from("Owner email: person@company.cn\nKey: sk_test_" + "a".repeat(32), "utf8"),
      "report.md",
      "text/markdown",
    );
    expect(mdRes.status).toBe(200);
    const mdJson = await mdRes.json() as { id: string; pii?: { triggeredFilters: { id: string; name: string }[] } };
    expect(mdJson.pii?.triggeredFilters.map((f) => f.id)).toEqual(["builtin.secrets", "builtin.emails"]);

    expect(seen).toHaveLength(1);
    const uploadedText = seen[0]!.fileBytes.toString("utf8");
    expect(uploadedText).toBe("Owner email: [REDACTED_EMAIL]\nKey: [REDACTED_API_KEY]");
    expect(uploadedText).not.toContain("person@company.cn");
    const decoded = decodePiiAttachmentFiltersHeader(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER] as string);
    expect(decoded).toEqual({
      ok: true,
      filters: [
        { filterId: "builtin.secrets", filterName: "Keys" },
        { filterId: "builtin.emails", filterName: "Email addresses" },
      ],
    });

    // selfUploads cache must hold redacted bytes, never the raw secret.
    const cached = selfUploads!.get("bot-a", mdJson.id);
    expect(cached).toBeDefined();
    expect(Buffer.from(cached!.bytes).toString("utf8")).toBe(uploadedText);

    // Spoofed application/octet-stream with valid UTF-8 and unknown extension still gets filtered.
    const spoofedRes = await upload(
      Buffer.from("reach me at leak@company.cn", "utf8"),
      "payload.bin",
      "application/octet-stream",
    );
    expect(spoofedRes.status).toBe(200);
    expect(seen[1]!.fileBytes.toString("utf8")).toBe("reach me at [REDACTED_EMAIL]");
    expect(decodePiiAttachmentFiltersHeader(seen[1]!.headers[PII_ATTACHMENT_FILTERS_HEADER] as string)).toEqual({
      ok: true,
      filters: [{ filterId: "builtin.emails", filterName: "Email addresses" }],
    });
  });

  it("handles an exact 64 KiB text file whose redaction expands slightly above 64 KiB and preserves multi-line PEM blocks", async () => {
    const { seen, upload } = await createUploadProxyFixture();
    const email = " a@b.cn";
    const body = ("# Report section\nSafe metrics line 12345.\n".repeat(2000)).slice(0, PII_ATTACHMENT_MAX_BYTES - email.length) + email;
    expect(Buffer.byteLength(body, "utf8")).toBe(PII_ATTACHMENT_MAX_BYTES);

    const res = await upload(Buffer.from(body, "utf8"), "exact64k.md", "text/markdown");
    expect(res.status).toBe(200);
    expect(seen[0]!.fileBytes.byteLength).toBeGreaterThan(PII_ATTACHMENT_MAX_BYTES);
    expect(seen[0]!.fileBytes.toString("utf8")).toContain("[REDACTED_EMAIL]");
    expect(seen[0]!.fileBytes.toString("utf8")).not.toContain("a@b.cn");
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeDefined();

    // Multi-line PEM private key crossing the 1 KiB chunk boundary stays intact and gets redacted.
    const pemDoc = `${"line\n".repeat(200)}-----BEGIN PRIVATE KEY-----\n${"MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC\n".repeat(12)}-----END PRIVATE KEY-----\nfooter`;
    const pemRes = await upload(Buffer.from(pemDoc, "utf8"), "key.pem.txt", "text/plain");
    expect(pemRes.status).toBe(200);
    expect(seen[1]!.fileBytes.toString("utf8")).toContain("[REDACTED_PRIVATE_KEY]");
    expect(seen[1]!.fileBytes.toString("utf8")).not.toContain("MIIEvgIBADAN");
  });

  it("passes through >64 KiB text, binary files, and 0-trigger clean text untouched without PII headers", async () => {
    const { seen, upload } = await createUploadProxyFixture();

    // > 64 KiB text passes through untouched per owner decision
    const bigPayload = "a".repeat(PII_ATTACHMENT_MAX_BYTES) + " leak@company.cn";
    const bigRes = await upload(Buffer.from(bigPayload, "utf8"), "big.md", "text/markdown");
    expect(bigRes.status).toBe(200);
    expect(await bigRes.json()).not.toHaveProperty("pii");
    expect(seen[0]!.fileBytes.toString("utf8")).toBe(bigPayload);
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();

    // Binary PNG with NUL bytes passes through untouched
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const pngRes = await upload(pngBytes, "shot.png", "image/png");
    expect(pngRes.status).toBe(200);
    expect(seen[1]!.fileBytes).toEqual(pngBytes);
    expect(seen[1]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();

    // Clean <=64 KiB text (0 triggers) passes through untouched with no header and no badge
    const cleanText = "Quarterly metrics look healthy with zero secrets.";
    const cleanRes = await upload(Buffer.from(cleanText, "utf8"), "clean.txt", "text/plain");
    expect(cleanRes.status).toBe(200);
    expect(await cleanRes.json()).not.toHaveProperty("pii");
    expect(seen[2]!.fileBytes.toString("utf8")).toBe(cleanText);
    expect(seen[2]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
  });

  it("strips caller-supplied spoofed PII headers unconditionally and streams >384 KiB chunked uploads cleanly", async () => {
    const { proxy, bot, seen, upload } = await createUploadProxyFixture();
    const spoofedHeader = encodePiiAttachmentFiltersHeader([{ filterId: "spoof", filterName: "Spoofed" }]);

    // Clean small upload with spoofed headers -> stripped!
    const cleanRes = await upload(
      Buffer.from("plain safe text", "utf8"),
      "safe.txt",
      "text/plain",
      {
        [PII_ATTACHMENT_FILTERS_HEADER]: spoofedHeader,
        [PII_ATTACHMENT_FILTERED_HEADER]: "true",
      },
    );
    expect(cleanRes.status).toBe(200);
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERED_HEADER]).toBeUndefined();

    // Chunked > 384 KiB upload without Content-Length and with spoofed header -> streams cleanly, header stripped!
    const boundary = "----AlookChunkedBoundary";
    const bigBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.alloc(420 * 1024, 0x42),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const chunkedStream = Readable.from([
      bigBody.subarray(0, 200 * 1024),
      bigBody.subarray(200 * 1024),
    ]);
    const chunkedRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        [PII_ATTACHMENT_FILTERS_HEADER]: spoofedHeader,
      },
      // @ts-expect-error Node fetch supports duplex readable streams
      duplex: "half",
      body: chunkedStream,
    });
    expect(chunkedRes.status).toBe(200);
    expect(seen[1]!.fileBytes.byteLength).toBe(420 * 1024);
    expect(seen[1]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();

    // Even when proxy has NO pii store, spoofed headers are still stripped.
    const noPii = await createUploadProxyFixture({ withPii: false });
    const noPiiRes = await noPii.upload(
      Buffer.from("hello", "utf8"),
      "hello.txt",
      "text/plain",
      { [PII_ATTACHMENT_FILTERS_HEADER]: spoofedHeader },
    );
    expect(noPiiRes.status).toBe(200);
    expect(noPii.seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
  });

  it("fails closed on non-identity content-encoding and plugin errors before contacting upstream", async () => {
    const { store, proxy, bot, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "Boom",
      description: "Throws on trigger",
      source: 'export default (text: string) => { if (text.includes("CRASH_SECRET")) throw new Error(text); return { text, triggered: false }; };',
    });

    const failRes = await upload(Buffer.from("contains CRASH_SECRET", "utf8"), "secret.txt", "text/plain");
    expect(failRes.status).toBe(422);
    expect(await failRes.text()).not.toContain("CRASH_SECRET");
    expect(seen).toHaveLength(0);

    const gzipRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        "content-type": "multipart/form-data; boundary=abc",
        "content-encoding": "gzip",
      },
      body: Buffer.from("compressed"),
    });
    expect(gzipRes.status).toBe(422);
    expect(seen).toHaveLength(0);
  });

  it("redacts minified JSON emails/API keys, space-separated cards/phones/Bearer tokens, and PEM headers straddling offset 1024", async () => {
    const { seen, upload } = await createUploadProxyFixture();

    // (a) Minified single-line JSON email & API key straddling offset 1024
    const emailPrefix = '{"pad":"' + "x".repeat(1010) + '","email":"';
    const emailStraddle = `${emailPrefix}alice@example.com","key":"sk-proj-1234567890abcdef1234567890abcdef"}`;
    const keyOffsetPrefix = '{"blob":"' + "x".repeat(1008) + '","api":"';
    const keyStraddle = `${keyOffsetPrefix}sk-proj-abcdef1234567890abcdef1234567890","tail":"ok"}`;
    const emailRes = await upload(Buffer.from(emailStraddle, "utf8"), "minified-email.json", "application/json");
    expect(emailRes.status).toBe(200);
    const emailOut = seen[0]!.fileBytes.toString("utf8");
    expect(emailOut).toContain("[REDACTED_EMAIL]");
    expect(emailOut).toContain("[REDACTED_API_KEY]");
    expect(emailOut).not.toContain("alice@example.com");
    expect(emailOut).not.toContain("sk-proj-1234567890abcdef1234567890abcdef");

    const keyRes = await upload(Buffer.from(keyStraddle, "utf8"), "minified-key.json", "application/json");
    expect(keyRes.status).toBe(200);
    const keyOut = seen[1]!.fileBytes.toString("utf8");
    expect(keyOut).toContain("[REDACTED_API_KEY]");
    expect(keyOut).not.toContain("sk-proj-abcdef1234567890abcdef1234567890");
    expect(keyOut).not.toContain("abcdef1234567890");

    // (b) Space-separated bank card, phone, and Authorization: Bearer token straddling offset 1024
    const cardPad = "word ".repeat(203); // 1015 chars -> "4532 0151 " | "1283 0366" crosses 1024
    const cardDoc = `${cardPad}4532 0151 1283 0366 end`;
    expect(cardPad.length + "4532 0151".length).toBe(1024);
    const cardRes = await upload(Buffer.from(cardDoc, "utf8"), "card.txt", "text/plain");
    expect(cardRes.status).toBe(200);
    const cardOut = seen[2]!.fileBytes.toString("utf8");
    expect(cardOut).toContain("[REDACTED_BANK_CARD]");
    expect(cardOut).not.toContain("4532 0151");
    expect(cardOut).not.toContain("1283 0366");

    const phonePad = "word ".repeat(203) + "ab "; // 1018 chars -> "+1 415 " | "555 0199" crosses 1024
    const phoneDoc = `${phonePad}+1 415 555 0199 end`;
    const phoneRes = await upload(Buffer.from(phoneDoc, "utf8"), "phone.txt", "text/plain");
    expect(phoneRes.status).toBe(200);
    const phoneOut = seen[3]!.fileBytes.toString("utf8");
    expect(phoneOut).toContain("[REDACTED_PHONE]");
    expect(phoneOut).not.toContain("415 555 0199");

    const bearerPad = "word ".repeat(200) + "xy "; // 1003 chars -> "Authorization: Bearer " | "<token>" crosses 1024
    const bearerDoc = `${bearerPad}Authorization: Bearer opaqueSecretToken987654321 done`;
    expect(bearerPad.length + "Authorization: Bearer".length).toBe(1024);
    const bearerRes = await upload(Buffer.from(bearerDoc, "utf8"), "bearer.txt", "text/plain");
    expect(bearerRes.status).toBe(200);
    const bearerOut = seen[4]!.fileBytes.toString("utf8");
    expect(bearerOut).toContain("Authorization: Bearer [REDACTED_TOKEN]");
    expect(bearerOut).not.toContain("opaqueSecretToken987654321");

    // (c) -----BEGIN PRIVATE KEY----- header split right across offset 1024 ("-----BEGIN PRI" | "VATE KEY-----")
    const pemPad = "word ".repeat(202); // 1010 chars -> 1010 + 14 ("-----BEGIN PRI") = 1024
    const pemHeaderStraddle =
      `${pemPad}-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC\n-----END PRIVATE KEY-----\ntail`;
    expect(pemPad.length + "-----BEGIN PRI".length).toBe(1024);
    const pemRes = await upload(Buffer.from(pemHeaderStraddle, "utf8"), "pem-seam.txt", "text/plain");
    expect(pemRes.status).toBe(200);
    const pemOut = seen[5]!.fileBytes.toString("utf8");
    expect(pemOut).toContain("[REDACTED_PRIVATE_KEY]");
    expect(pemOut).not.toContain("BEGIN PRIVATE KEY");
    expect(pemOut).not.toContain("MIIEvgIBADAN");
  });

  it("does not bisect clean tokens at seam-window outer edges (pos - 256 and pos + 256)", async () => {
    const { seen, upload } = await createUploadProxyFixture();

    // Chunk 0 ends cleanly at newline offset 1020.
    // Left outer edge (1020 - 256 = 764) falls directly between "abc" and "4532015112830366".
    // Right outer edge (1020 + 256 = 1276) falls directly between "user@company.jso" and "n".
    const leftLead = "safe ".repeat(152) + " "; // 761 chars
    const leftToken = "abc4532015112830366"; // 19 chars -> ends at 780
    const chunk0 = leftLead + leftToken + " " + "s".repeat(1020 - (leftLead.length + leftToken.length + 2)) + "\n";
    const rightLead = " " + "r".repeat(238) + " "; // 240 chars -> 1020 + 240 = 1260
    const rightToken = "user@company.json"; // 17 chars -> "user@company.jso" ends at 1276, "n" at 1276
    const chunk1 = `${rightLead}${rightToken} trailing safe notes.\n`;
    const cleanDoc = chunk0 + chunk1;

    expect(splitTextForPiiAttachment(cleanDoc)[0]!.length).toBe(1020);
    expect(cleanDoc.slice(1020 - 259, 1020 - 256)).toBe("abc");
    expect(cleanDoc.slice(1020 - 256, 1020 - 256 + 16)).toBe("4532015112830366");
    expect(cleanDoc.slice(1020 + 240, 1020 + 256)).toBe("user@company.jso");
    expect(cleanDoc[1020 + 256]).toBe("n");

    const res = await upload(Buffer.from(cleanDoc, "utf8"), "clean-edges.txt", "text/plain");
    expect(res.status).toBe(200);
    const json = await res.json() as { pii?: unknown };
    expect(json.pii).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fileBytes.toString("utf8")).toBe(cleanDoc);
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
  });

  it("guards a paused >384 KiB chunked request against mid-handoff errors and aborts cleanly before upstream forwarding", async () => {
    // 1. Direct unit check on paused stream error listener handoff
    const directory = mkdtempSync(join(tmpdir(), "pii-paused-err-"));
    cleanup.push(() => rmSync(directory, { force: true, recursive: true }));
    const store = new PiiStore(join(directory, "state"));
    cleanup.push(() => store.close());

    const stream = new PassThrough();
    const fakeReq = Object.assign(stream, {
      headers: { "content-type": "multipart/form-data; boundary=paused" },
      aborted: false,
    }) as unknown as IncomingMessage;

    const filterPromise = filterPiiAttachmentUploadRequest(fakeReq, "bot-a", store);
    stream.write(Buffer.alloc(PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT + 1024, 0x41));
    const result = await filterPromise;
    expect(result.kind).toBe("passthrough_stream");
    if (result.kind !== "passthrough_stream") throw new Error("expected passthrough_stream");
    expect(result.pausedRequestGuard).toBeDefined();
    expect(result.pausedRequestGuard!.hasError()).toBe(false);
    // Emitting 'error' while paused must NOT throw unhandled EventEmitter error.
    expect(() => stream.emit("error", new Error("ECONNRESET"))).not.toThrow();
    expect(result.pausedRequestGuard!.hasError()).toBe(true);
    result.pausedRequestGuard!.release();

    // 2. End-to-end proxy check: client aborts during async beforeForwardRequest after >384 KiB prefix pauses req
    let releaseHook!: () => void;
    let hookEntered!: () => void;
    const hookEnteredPromise = new Promise<void>((resolve) => {
      hookEntered = resolve;
    });
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    const { proxy, bot, seen } = await createUploadProxyFixture({
      beforeForwardRequest: async () => {
        hookEntered();
        await hookGate;
      },
    });

    const boundary = "----AlookAbortBoundary";
    const clientReq = httpRequest({
      hostname: "127.0.0.1",
      port: proxy.port,
      method: "POST",
      path: "/api/community/channels/resolve/attachments",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "transfer-encoding": "chunked",
      },
    });
    clientReq.on("error", () => {});
    clientReq.write(
      Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        Buffer.alloc(PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT + 16 * 1024, 0x43),
      ]),
    );

    await hookEnteredPromise;
    clientReq.destroy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseHook();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(seen).toHaveLength(0);
  });
});
