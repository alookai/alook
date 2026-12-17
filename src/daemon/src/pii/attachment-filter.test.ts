import { afterEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PassThrough, Readable } from "node:stream";
import {
  PII_ATTACHMENT_FILTERED_HEADER,
  PII_ATTACHMENT_FILTERS_HEADER,
  PII_ATTACHMENT_MAX_BYTES,
} from "@alook/shared";
import { CredentialBroker, startCredentialProxy } from "../credentials/credential-proxy.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { PiiStore } from "./store.js";
import {
  PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT,
  extractPiiScanTexts,
  filterPiiAttachmentUploadRequest,
  isTextAttachmentFilename,
  isTextAttachmentMime,
} from "./attachment-filter.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MINIMAL_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lqkAAAAASUVORK5CYII=",
  "base64",
);

function encodeUtf16Be(text: string, withBom = false): Buffer {
  const le = Buffer.from(text, "utf16le");
  const be = Buffer.allocUnsafe(le.byteLength);
  for (let i = 0; i < le.byteLength; i += 2) {
    be[i] = le[i + 1]!;
    be[i + 1] = le[i]!;
  }
  return withBom ? Buffer.concat([Buffer.from([0xfe, 0xff]), be]) : be;
}

function deterministicPseudoRandomBytes(length: number, seed = 0x9e3779b9): Buffer {
  const out = Buffer.allocUnsafe(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const value = state >>> 0;
    const rem = length - i;
    if (rem >= 4) out.writeUInt32LE(value, i);
    else {
      for (let j = 0; j < rem; j += 1) out[i + j] = (value >>> (j * 8)) & 0xff;
    }
  }
  return out;
}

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
    rawBody: Buffer;
    fileBytes?: Buffer;
    filename?: string;
    fileType?: string;
    fieldKeys: string[];
  }> = [];
  let uploadCounter = 0;

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks);
    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      seen.push({ headers: { ...req.headers }, rawBody, fieldKeys: [] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `raw_${++uploadCounter}`, size: rawBody.byteLength }));
      return;
    }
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
      rawBody,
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

describe("extractPiiScanTexts and MIME/extension classifiers", () => {
  it("classifies text MIME types and extensions including key/PEM files and extracts NUL/UTF-16/binary text runs", () => {
    expect(isTextAttachmentMime("image/svg+xml")).toBe(true);
    expect(isTextAttachmentMime("application/vnd.api+json; charset=utf-8")).toBe(true);
    expect(isTextAttachmentMime("application/x-pem-file")).toBe(true);
    expect(isTextAttachmentMime("image/png")).toBe(false);
    expect(isTextAttachmentFilename(".env.production")).toBe(true);
    expect(isTextAttachmentFilename("Dockerfile")).toBe(true);
    expect(isTextAttachmentFilename("server.pem")).toBe(true);
    expect(isTextAttachmentFilename("id_rsa")).toBe(true);
    expect(isTextAttachmentFilename("photo.png")).toBe(false);

    // >64 KiB text is still extracted (no 64 KiB cliff)
    expect(extractPiiScanTexts(Buffer.alloc(PII_ATTACHMENT_MAX_BYTES + 1024, 0x61), "big.txt", "text/plain")).toHaveLength(1);
    // NUL byte prepended in .txt is still extracted
    const nulTexts = extractPiiScanTexts(Buffer.from("\x00alice@example.com", "utf8"), "fake.txt", "text/plain");
    expect(nulTexts.some((t) => t.includes("alice@example.com"))).toBe(true);
    // UTF-16LE with and without BOM
    const u16le = Buffer.from("contact alice@example.com", "utf16le");
    expect(extractPiiScanTexts(u16le, "notes.bin", "application/octet-stream").some((t) => t.includes("alice@example.com"))).toBe(true);
    // Clean minimal PNG has no PII triggers
    expect(extractPiiScanTexts(MINIMAL_1X1_PNG, "pixel.png", "image/png").join("\n")).not.toContain("@");
  });
});

describe("credential proxy attachment PII filtering", () => {
  it("blocks text and application/octet-stream UTF-8 attachments containing PII locally without forwarding upstream", async () => {
    const { seen, selfUploads, upload } = await createUploadProxyFixture();

    const mdRes = await upload(
      Buffer.from("Owner email: person@company.cn\nKey: sk_test_" + "a".repeat(32), "utf8"),
      "report.md",
      "text/markdown",
    );
    expect(mdRes.status).toBe(422);
    const mdJson = await mdRes.json() as { error: string; code: string; hint: string; triggeredFilters: { id: string; name: string }[] };
    expect(mdJson.code).toBe("PII_BLOCKED");
    expect(mdJson.hint).toContain("owner's 1:1 DM");
    expect(mdJson.triggeredFilters.map((f) => f.id)).toEqual(["builtin.secrets", "builtin.emails"]);
    expect(JSON.stringify(mdJson)).not.toContain("person@company.cn");
    expect(JSON.stringify(mdJson)).not.toContain("sk_test_");
    expect(seen).toHaveLength(0);
    expect(selfUploads!.get("bot-a", "att_1")).toBeNull();

    const spoofedRes = await upload(
      Buffer.from("reach me at leak@company.cn", "utf8"),
      "payload.bin",
      "application/octet-stream",
    );
    expect(spoofedRes.status).toBe(422);
    await expect(spoofedRes.json()).resolves.toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
    });
    expect(seen).toHaveLength(0);
  });

  it("blocks 0x00 NUL-byte prepended/embedded secrets across .txt/.env/.md/.json/.pem and spoofed image/png & octet-stream", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "Custom Codename",
      description: "Blocks custom secret token",
      source: 'export default (text: string) => ({ text: text.replaceAll("TOPSECRET_CODENAME", "[REDACTED]"), triggered: text.includes("TOPSECRET_CODENAME") });',
    });

    const cases: Array<[string, Buffer, string, string]> = [
      ["NUL-prepended .txt", Buffer.from("\x00Contact alice@example.com", "utf8"), "notes.txt", "text/plain"],
      ["NUL-prepended .env", Buffer.from("\x00DB_PASSWORD=aB12345678\n", "utf8"), ".env", "text/plain"],
      ["NUL-embedded inside .env secret", Buffer.from("email=alice\x00@example.com\n", "utf8"), ".env.local", "application/octet-stream"],
      ["NUL-prepended .md", Buffer.from("\x00# Leak\nKey: sk-proj-" + "a".repeat(32), "utf8"), "doc.md", "text/markdown"],
      ["NUL-prepended .json", Buffer.from('\x00{"token":"TOPSECRET_CODENAME"}', "utf8"), "data.json", "application/json"],
      ["NUL-prepended .pem", Buffer.from("\x00-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\n", "utf8"), "private.pem", "application/octet-stream"],
      [
        "spoofed small image/png with NUL + custom token",
        Buffer.concat([PNG_MAGIC, Buffer.from("\x00\x00\x00\x0dTOPSECRET_CODENAME")]),
        "fake.png",
        "image/png",
      ],
      [
        "spoofed large image/png with binary noise + embedded API key",
        Buffer.concat([
          PNG_MAGIC,
          deterministicPseudoRandomBytes(120 * 1024, 0x1111),
          Buffer.from("\x00sk-proj-1234567890abcdef1234567890ab\x00"),
          deterministicPseudoRandomBytes(32 * 1024, 0x2222),
        ]),
        "stego.png",
        "image/png",
      ],
      [
        "spoofed application/octet-stream with invalid UTF-8 prefix + email",
        Buffer.concat([Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x00]), Buffer.from("leak-owner@example.com")]),
        "opaque.bin",
        "application/octet-stream",
      ],
      [
        "short 11-char mobile phone embedded inside 32 KiB opaque binary PNG",
        Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          deterministicPseudoRandomBytes(16 * 1024, 0x3333),
          Buffer.from([0x00]),
          Buffer.from("13800138000"),
          Buffer.from([0x00]),
          deterministicPseudoRandomBytes(16 * 1024, 0x4444),
        ]),
        "short-phone.png",
        "image/png",
      ],
      [
        "short 14-char email embedded inside 32 KiB opaque binary PNG",
        Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          deterministicPseudoRandomBytes(16 * 1024, 0x5555),
          Buffer.from([0x00]),
          Buffer.from("alice@acme.com"),
          Buffer.from([0x00]),
          deterministicPseudoRandomBytes(16 * 1024, 0x6666),
        ]),
        "short-email.png",
        "image/png",
      ],
    ];

    for (const [label, bytes, filename, contentType] of cases) {
      const res = await upload(bytes, filename, contentType);
      expect(res.status, label).toBe(422);
      await expect(res.json(), label).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect(seen).toHaveLength(0);
  });

  it("blocks UTF-16LE and UTF-16BE encoded files (BOM, BOM-less, fake BOM, and embedded in binary)", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "CJK Secret",
      description: "Blocks CJK custom token",
      source: 'export default (text: string) => ({ text: text.replaceAll("机密代号九号", "[REDACTED]"), triggered: text.includes("机密代号九号") });',
    });

    const cases: Array<[string, Buffer, string, string]> = [
      [
        "UTF-16LE with BOM",
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Owner email: alice@example.com\n", "utf16le")]),
        "utf16le-bom.txt",
        "text/plain",
      ],
      [
        "UTF-16LE without BOM as octet-stream",
        Buffer.from("DB_PASSWORD=aB12345678\n", "utf16le"),
        "utf16le-nobom.bin",
        "application/octet-stream",
      ],
      [
        "UTF-16BE with BOM",
        encodeUtf16Be("Contact alice@example.com please", true),
        "utf16be-bom.txt",
        "text/plain",
      ],
      [
        "UTF-16BE without BOM as octet-stream",
        encodeUtf16Be("Key: sk-proj-" + "b".repeat(32), false),
        "utf16be-nobom.bin",
        "application/octet-stream",
      ],
      [
        "UTF-16LE with BOM and CJK custom token",
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("项目说明：机密代号九号", "utf16le")]),
        "cjk-u16.txt",
        "text/plain",
      ],
      [
        "UTF-16LE with BOM followed by leading NUL char and CJK custom token",
        Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), Buffer.from("项目说明：机密代号九号", "utf16le")]),
        "cjk-u16-nul.bin",
        "application/octet-stream",
      ],
      [
        "Fake UTF-16LE BOM prepended to plain ASCII secret",
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Contact alice@example.com now", "utf8")]),
        "fake-bom.bin",
        "application/octet-stream",
      ],
      [
        "UTF-16LE secret embedded at odd offset inside large random binary",
        Buffer.concat([
          PNG_MAGIC,
          deterministicPseudoRandomBytes(80_001, 0x3333),
          Buffer.from("alice@example.com", "utf16le"),
          deterministicPseudoRandomBytes(20_000, 0x4444),
        ]),
        "embedded-u16.png",
        "image/png",
      ],
    ];

    for (const [label, bytes, filename, contentType] of cases) {
      const res = await upload(bytes, filename, contentType);
      expect(res.status, label).toBe(422);
      await expect(res.json(), label).resolves.toMatchObject({ code: "PII_BLOCKED" });
    }
    expect(seen).toHaveLength(0);
  });

  it("blocks >64 KiB attachments (128 KiB and 512 KiB) with PII near the tail", async () => {
    const { seen, upload } = await createUploadProxyFixture();

    const doc128k = "Safe status line with ordinary words.\n".repeat(3600) + "\nContact: tail-128k@example.com\n";
    expect(Buffer.byteLength(doc128k, "utf8")).toBeGreaterThan(128 * 1024);
    const res128k = await upload(Buffer.from(doc128k, "utf8"), "report-128k.md", "text/markdown");
    expect(res128k.status).toBe(422);
    await expect(res128k.json()).resolves.toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.emails", name: "Email addresses" }],
    });

    const doc512k = "Quarterly metrics summary without secrets.\n".repeat(13_000) + `\nAPI_KEY=sk-proj-${"z".repeat(32)}\n`;
    expect(Buffer.byteLength(doc512k, "utf8")).toBeGreaterThan(512 * 1024);
    const res512k = await upload(Buffer.from(doc512k, "utf8"), "big-512k.log", "text/plain");
    expect(res512k.status).toBe(422);
    await expect(res512k.json()).resolves.toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }],
    });

    expect(seen).toHaveLength(0);
  });

  it("blocks >384 KiB multipart uploads with secret at tail, in a second part, in a text form field, or in a filename", async () => {
    const { proxy, bot, seen } = await createUploadProxyFixture();
    const cleanBin450k = Buffer.concat([PNG_MAGIC, deterministicPseudoRandomBytes(450 * 1024, 0x5555)]);

    const sendRawMultipart = (body: Buffer, contentType: string, chunked = false) =>
      fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bot.voucher}`,
          "content-type": contentType,
        },
        ...(chunked
          ? {
              // @ts-expect-error Node fetch supports duplex readable streams
              duplex: "half",
              body: Readable.from([body.subarray(0, 200 * 1024), body.subarray(200 * 1024)]),
            }
          : { body: new Uint8Array(body) }),
      });

    // 1. 450 KiB binary part with secret appended at tail (chunked, >384 KiB)
    const b1 = "----AlookTailSecretBoundary";
    const tailSecretBody = Buffer.concat([
      Buffer.from(`--${b1}\r\nContent-Disposition: form-data; name="file"; filename="big.png"\r\nContent-Type: image/png\r\n\r\n`),
      cleanBin450k,
      Buffer.from("\x00owner-tail@example.com"),
      Buffer.from(`\r\n--${b1}--\r\n`),
    ]);
    const tailRes = await sendRawMultipart(tailSecretBody, `multipart/form-data; boundary=${b1}`, true);
    expect(tailRes.status).toBe(422);
    await expect(tailRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 2. 450 KiB clean binary part followed by a second text part containing a secret (quoted boundary + uppercase headers)
    const b2 = "----Quoted;Boundary=123";
    const secondPartBody = Buffer.concat([
      Buffer.from(`--${b2}\r\nCONTENT-DISPOSITION: form-data; name="file"; filename="clean.png"\r\nCONTENT-TYPE: image/png\r\n\r\n`),
      cleanBin450k,
      Buffer.from(`\r\n--${b2}\r\nCONTENT-DISPOSITION: form-data; name="thumbnail"; filename="notes.txt"\r\nCONTENT-TYPE: text/plain\r\n\r\nDB_PASSWORD=aB12345678\r\n--${b2}--\r\n`),
    ]);
    const secondRes = await sendRawMultipart(secondPartBody, `Multipart/Form-Data; Boundary="${b2}"`);
    expect(secondRes.status).toBe(422);
    await expect(secondRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 3. 450 KiB clean binary part followed by a plain form field containing PII (LF-only separators)
    const b3 = "----AlookLfFieldBoundary";
    const formFieldBody = Buffer.concat([
      Buffer.from(`--${b3}\nContent-Disposition: form-data; name=file; filename=clean.bin\nContent-Type: application/octet-stream\n\n`),
      cleanBin450k,
      Buffer.from(`\n--${b3}\nContent-Disposition: form-data; name="caption"\n\nEmail me at field-leak@example.com\n--${b3}--\n`),
    ]);
    const fieldRes = await sendRawMultipart(formFieldBody, `multipart/form-data; boundary=${b3}`);
    expect(fieldRes.status).toBe(422);
    await expect(fieldRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 4. Clean file payload but PII hidden in filename / RFC 5987 filename*
    const b4 = "----AlookFilenameBoundary";
    const filenamePiiBody = Buffer.from(
      `--${b4}\r\nContent-Disposition: form-data; name="file"; filename="safe.txt"; filename*=UTF-8''secret-user%40example.com.txt\r\nContent-Type: text/plain\r\n\r\nclean body\r\n--${b4}--\r\n`,
      "utf8",
    );
    const filenameRes = await sendRawMultipart(filenamePiiBody, `multipart/form-data; boundary=${b4}`);
    expect(filenameRes.status).toBe(422);
    await expect(filenameRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 5. Raw non-multipart upload carrying PII to attachment endpoint also blocks locally
    const rawRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        "content-type": "text/plain",
      },
      body: "Direct leak: raw-upload@example.com",
    });
    expect(rawRes.status).toBe(422);
    await expect(rawRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    // 6. Multipart payload containing a near-miss `--boundaryEXTRA` line inside part body is not split prematurely and still blocks secret after it
    const b5 = "AlookNearMiss";
    const nearMissBody = Buffer.from(
      `--${b5}\r\nContent-Disposition: form-data; name="file"; filename="note.txt"\r\nContent-Type: text/plain\r\n\r\nline1\r\n--${b5}EXTRA\r\nsecret@example.com\r\n--${b5}--\r\n`,
      "utf8",
    );
    const nearMissRes = await sendRawMultipart(nearMissBody, `multipart/form-data; boundary=${b5}`);
    expect(nearMissRes.status).toBe(422);
    await expect(nearMissRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

    expect(seen).toHaveLength(0);
  });

  it("blocks secrets straddling 16 KiB window boundaries and >8 KiB / >20 KiB PEM private key blocks while respecting disabled Secrets filter", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();

    // 1. Secret straddling the 16,384-char window seam
    const seamPad = "safe line data.\n".repeat(1023) + "pad ";
    expect(seamPad.length).toBeLessThan(16 * 1024);
    expect(seamPad.length + 32).toBeGreaterThan(16 * 1024);
    const straddlingSecret = `${seamPad}sk-proj-1234567890abcdef1234567890abcdef trailing safe text.\n${"ok\n".repeat(100)}`;
    const seamRes = await upload(Buffer.from(straddlingSecret, "utf8"), "seam16k.txt", "text/plain");
    expect(seamRes.status).toBe(422);
    await expect(seamRes.json()).resolves.toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }],
    });

    // 2. >8 KiB PEM private key block (~10 KiB)
    const pem10k = `${"header line\n".repeat(200)}-----BEGIN RSA PRIVATE KEY-----\n${"MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC1234567890abc\n".repeat(160)}-----END RSA PRIVATE KEY-----\nfooter`;
    expect(pem10k.length).toBeGreaterThan(10 * 1024);
    const pem10kRes = await upload(Buffer.from(pem10k, "utf8"), "rsa-10k.pem", "text/plain");
    expect(pem10kRes.status).toBe(422);
    await expect(pem10kRes.json()).resolves.toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }],
    });

    // 3. >20 KiB PEM private key block (larger than the 16 KiB window itself!)
    const pem24k = `${"intro\n".repeat(500)}-----BEGIN ENCRYPTED PRIVATE KEY-----\n${"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/\n".repeat(380)}-----END ENCRYPTED PRIVATE KEY-----\nend`;
    expect(pem24k.length).toBeGreaterThan(24 * 1024);
    const pem24kRes = await upload(Buffer.from(pem24k, "utf8"), "huge-24k.key", "text/plain");
    expect(pem24kRes.status).toBe(422);
    await expect(pem24kRes.json()).resolves.toMatchObject({
      code: "PII_BLOCKED",
      triggeredFilters: [{ id: "builtin.secrets", name: "Keys" }],
    });
    expect(seen).toHaveLength(0);

    // 4. Disabling builtin.secrets allows the >24 KiB PEM block (synthetic probe respects pipeline config)
    const snap = store.list("bot-a");
    await store.manage("bot-a", {
      action: "setEnabled",
      pluginId: "builtin.secrets",
      enabled: false,
      expectedRevision: snap.revision,
    });
    const allowedRes = await upload(Buffer.from(pem24k, "utf8"), "huge-24k.key", "text/plain");
    expect(allowedRes.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fileBytes!.toString("utf8")).toBe(pem24k);
  });

  it("blocks minified JSON secrets, space-separated cards/phones/Bearer tokens, and does not bisect clean tokens at 16 KiB window edges", async () => {
    const { seen, upload } = await createUploadProxyFixture();

    const emailStraddle = `{"pad":"${"x".repeat(1010)}","email":"alice@example.com","key":"sk-proj-1234567890abcdef1234567890abcdef"}`;
    expect((await upload(Buffer.from(emailStraddle, "utf8"), "minified.json", "application/json")).status).toBe(422);

    const cardDoc = `${"word ".repeat(203)}4532 0151 1283 0366 end`;
    expect((await upload(Buffer.from(cardDoc, "utf8"), "card.txt", "text/plain")).status).toBe(422);

    const phoneDoc = `${"word ".repeat(203)}ab +1 415 555 0199 end`;
    expect((await upload(Buffer.from(phoneDoc, "utf8"), "phone.txt", "text/plain")).status).toBe(422);

    const bearerDoc = `${"word ".repeat(200)}xy Authorization: Bearer opaqueSecretToken987654321 done`;
    expect((await upload(Buffer.from(bearerDoc, "utf8"), "bearer.txt", "text/plain")).status).toBe(422);
    expect(seen).toHaveLength(0);

    // Place clean tokens right across the 16,384-char right edge and 15,360-char left edge of window 1.
    const leftToken = "abc4532015112830366";
    const rightToken = "user@company.json";
    const partA = "s".repeat(15_360 - 4) + " " + leftToken + " ";
    const partB = "r".repeat(16_384 - partA.length - 17) + " " + rightToken + " trailing clean notes.\n";
    const cleanDoc = partA + partB;
    expect(cleanDoc.slice(15_360 - 3, 15_360)).toBe("abc");
    expect(cleanDoc.slice(16_384 - 16, 16_384)).toBe("user@company.jso");
    expect(cleanDoc[16_384]).toBe("n");

    const cleanRes = await upload(Buffer.from(cleanDoc, "utf8"), "clean-edges.txt", "text/plain");
    expect(cleanRes.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fileBytes!.toString("utf8")).toBe(cleanDoc);
  });

  it("strips caller-supplied spoofed PII headers and passes legitimate clean binary uploads (PNG, JPEG, WebP, PDF, ZIP, 5 MiB binary) fast and untouched", async () => {
    const { proxy, bot, seen, upload } = await createUploadProxyFixture();
    const spoofedHeader = "spoofed-pii-filters-header";

    const cleanTextRes = await upload(
      Buffer.from("Quarterly metrics look healthy with zero secrets.", "utf8"),
      "clean.txt",
      "text/plain",
      {
        [PII_ATTACHMENT_FILTERS_HEADER]: spoofedHeader,
        [PII_ATTACHMENT_FILTERED_HEADER]: "true",
      },
    );
    expect(cleanTextRes.status).toBe(200);
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERED_HEADER]).toBeUndefined();

    const binaries: Array<[string, Buffer, string, string]> = [
      ["minimal PNG", MINIMAL_1X1_PNG, "pixel.png", "image/png"],
      ["JPEG header + binary", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), deterministicPseudoRandomBytes(64 * 1024, 0x6001)]), "photo.jpg", "image/jpeg"],
      ["WebP header + binary", Buffer.concat([Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1"), deterministicPseudoRandomBytes(64 * 1024, 0x6002)]), "pic.webp", "image/webp"],
      ["PDF header + binary", Buffer.concat([Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n", "latin1"), deterministicPseudoRandomBytes(64 * 1024, 0x6003)]), "doc.pdf", "application/pdf"],
      ["ZIP header + binary", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), deterministicPseudoRandomBytes(64 * 1024, 0x6004)]), "archive.zip", "application/zip"],
      ["5 MiB random binary", randomBytes(5 * 1024 * 1024), "large-5m.bin", "application/octet-stream"],
    ];

    for (const [label, bytes, filename, contentType] of binaries) {
      const t0 = performance.now();
      const res = await upload(bytes, filename, contentType);
      const elapsedMs = performance.now() - t0;
      expect(res.status, `${label} failed`).toBe(200);
      expect(elapsedMs, `${label} took ${elapsedMs.toFixed(1)}ms`).toBeLessThan(2_000);
      const latest = seen.at(-1)!;
      expect(latest.fileBytes!.byteLength, label).toBe(bytes.byteLength);
      expect(Buffer.compare(latest.fileBytes!, bytes), `${label} bytes mutated`).toBe(0);
    }

    // Chunked >384 KiB clean binary upload still succeeds with spoofed headers stripped
    const boundary = "----AlookCleanChunked";
    const bin420k = Buffer.concat([PNG_MAGIC, deterministicPseudoRandomBytes(420 * 1024, 0x7777)]);
    const bigBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="huge.png"\r\nContent-Type: image/png\r\n\r\n`),
      bin420k,
      Buffer.from(`\r\n--${boundary}--\r\n`),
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
      body: Readable.from([bigBody.subarray(0, 200 * 1024), bigBody.subarray(200 * 1024)]),
    });
    expect(chunkedRes.status).toBe(200);
    expect(seen.at(-1)!.fileBytes!.byteLength).toBe(bin420k.byteLength);
    expect(seen.at(-1)!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
  });

  it("fails closed on non-identity content-encoding, malformed/duplicate-boundary multipart, oversized uploads, and plugin errors", async () => {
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

    const dupBoundaryRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        "content-type": "multipart/form-data; boundary=fake; boundary=real",
      },
      body: Buffer.from("--real\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\nhi\r\n--real--\r\n"),
    });
    expect(dupBoundaryRes.status).toBe(422);

    const missingClosingRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        "content-type": "multipart/form-data; boundary=abc",
      },
      body: Buffer.from("--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\nhi\r\n"),
    });
    expect(missingClosingRes.status).toBe(422);

    // Oversized stream (> PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT) fails closed without unhandled stream errors
    const stream = new PassThrough();
    const fakeReq = Object.assign(stream, {
      headers: { "content-type": "multipart/form-data; boundary=oversized" },
    }) as unknown as IncomingMessage;
    const oversizedPromise = filterPiiAttachmentUploadRequest(fakeReq, "bot-a", store);
    const chunk = Buffer.alloc(1024 * 1024, 0x41);
    const totalChunks = Math.ceil(PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT / chunk.byteLength) + 1;
    for (let i = 0; i < totalChunks; i += 1) stream.write(chunk);
    await expect(oversizedPromise).rejects.toMatchObject({ code: "PII_INVALID_REQUEST" });
    expect(() => stream.emit("error", new Error("ECONNRESET"))).not.toThrow();

    expect(seen).toHaveLength(0);
  });

  it("defeats multi-MiB adversarial repeated BEGIN PRIVATE KEY and 5 MiB text/binary inputs in linear O(N) time", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pii-att-perf-"));
    cleanup.push(() => rmSync(directory, { force: true, recursive: true }));
    const store = new PiiStore(join(directory, "state"));
    cleanup.push(() => store.close());
    await store.filterWithResult("bot-a", "warmup");

    const runMultipartDirect = async (payload: Buffer, filename: string, contentType: string) => {
      const boundary = "----AlookPerfBoundary";
      const raw = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
        payload,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const req = Object.assign(Readable.from([raw]), {
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "content-length": String(raw.byteLength),
        },
      }) as unknown as IncomingMessage;
      const t0 = performance.now();
      const res = await filterPiiAttachmentUploadRequest(req, "bot-a", store);
      const elapsedMs = performance.now() - t0;
      expect(res.kind).toBe("buffered");
      expect(res.body.byteLength).toBe(raw.byteLength);
      return elapsedMs;
    };

    const advPem5m = Buffer.from("-----BEGIN PRIVATE KEY-----\n".repeat(187_000), "utf8");
    const text5m = Buffer.from("Project update: quarterly metrics are healthy and on track for release.\n".repeat(72_800), "utf8");
    const bin10m = deterministicPseudoRandomBytes(10 * 1024 * 1024, 0x9999);

    const advPemMs = await runMultipartDirect(advPem5m, "adversarial-pem.txt", "text/plain");
    const text5mMs = await runMultipartDirect(text5m, "clean-5m.txt", "text/plain");
    const bin10mMs = await runMultipartDirect(bin10m, "random-10m.bin", "application/octet-stream");

    expect(advPemMs, `5 MiB repeated BEGIN PRIVATE KEY took ${advPemMs.toFixed(1)}ms`).toBeLessThan(1_500);
    expect(text5mMs, `5 MiB clean text took ${text5mMs.toFixed(1)}ms`).toBeLessThan(2_000);
    expect(bin10mMs, `10 MiB random binary took ${bin10mMs.toFixed(1)}ms`).toBeLessThan(500);
  });
});
