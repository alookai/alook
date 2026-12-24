import { afterEach, describe, expect, it, vi } from "vitest";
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
import { createPageZip } from "@alook/shared/page-zip";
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
const DEFAULT_UPLOAD_PATH = "/api/community/channels/resolve/attachments";

function encodeUtf16Be(text: string, withBom = false): Buffer {
  const be = Buffer.from(text, "utf16le").swap16();
  return withBom ? Buffer.concat([Buffer.from([0xfe, 0xff]), be]) : be;
}

function encodeUtf32(text: string, endian: "le" | "be", withBom = false): Buffer {
  const cps = [...text].map((ch) => ch.codePointAt(0)!);
  const out = Buffer.allocUnsafe(cps.length * 4);
  for (let i = 0; i < cps.length; i += 1) {
    if (endian === "le") out.writeUInt32LE(cps[i]!, i * 4);
    else out.writeUInt32BE(cps[i]!, i * 4);
  }
  if (!withBom) return out;
  return Buffer.concat([Buffer.from(endian === "le" ? [0xff, 0xfe, 0x00, 0x00] : [0x00, 0x00, 0xfe, 0xff]), out]);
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
    else for (let j = 0; j < rem; j += 1) out[i + j] = (value >>> (j * 8)) & 0xff;
  }
  return out;
}

const wrapPngNoise = (preLen: number, mid: Buffer, postLen: number, seedA: number, seedB = seedA + 1) =>
  Buffer.concat([
    PNG_MAGIC,
    deterministicPseudoRandomBytes(preLen, seedA),
    mid,
    ...(postLen > 0 ? [deterministicPseudoRandomBytes(postLen, seedB)] : []),
  ]);

async function expectErrorCode(
  res: Response,
  code: "PII_BLOCKED" | "PII_INVALID_REQUEST",
  label?: string,
  triggeredFilters?: { id: string; name: string }[],
) {
  expect(res.status, label).toBe(422);
  await expect(res.json(), label).resolves.toMatchObject({
    code,
    ...(triggeredFilters ? { triggeredFilters } : {}),
  });
}

async function createUploadProxyFixture() {
  const directory = mkdtempSync(join(tmpdir(), "pii-att-proxy-"));
  cleanup.push(() => rmSync(directory, { force: true, recursive: true }));

  const seen: Array<{ headers: Record<string, string | string[] | undefined>; rawBody: Buffer; fileBytes?: Buffer }> = [];
  let uploadCounter = 0;

  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks);
    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      seen.push({ headers: { ...req.headers }, rawBody });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `raw_${++uploadCounter}`, size: rawBody.byteLength }));
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- local test stub with bounded multipart payload
    const form = await new Response(new Uint8Array(rawBody), { headers: { "content-type": contentType } }).formData();
    const file = form.get("file");
    if (!file || typeof file === "string") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no file" }));
      return;
    }
    const fileBytes = Buffer.from(await file.arrayBuffer());
    seen.push({ headers: { ...req.headers }, rawBody, fileBytes });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: `att_${++uploadCounter}`, filename: file.name, contentType: file.type || "application/octet-stream", size: fileBytes.byteLength, hasThumbnail: false }));
  });

  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("missing upstream address");

  const store = new PiiStore(join(directory, "state"));
  cleanup.push(() => store.close());
  const selfUploads = new LocalSelfUploadCache({ maxEntryBytes: 2 * 1024 * 1024 });
  const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${address.port}`, voucherDir: join(directory, "vouchers") });
  const bot = broker.mint("bot-a", "launch-a", ["chat:write", "chat:read", "artifact:write", "bot:self_admin"], "synthetic-a");
  const proxy = await startCredentialProxy(broker, { localServices: { pii: store, selfUploads } });
  cleanup.push(() => proxy.close());

  const upload = async (
    bytes: Uint8Array | Buffer,
    filename: string,
    contentType: string,
    extraHeaders: Record<string, string> = {},
    path = DEFAULT_UPLOAD_PATH,
  ) => {
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append("file", new Blob([copy], { type: contentType }), filename);
    return fetch(`${proxy.url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bot.voucher}`, ...extraHeaders },
      body: form,
    });
  };

  const postRaw = (
    body: string | Buffer,
    opts: { contentType?: string; path?: string; method?: string; extraHeaders?: Record<string, string>; chunked?: boolean } = {},
  ) => {
    const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
    return fetch(`${proxy.url}${opts.path ?? DEFAULT_UPLOAD_PATH}`, {
      method: opts.method ?? "POST",
      headers: {
        authorization: `Bearer ${bot.voucher}`,
        ...(opts.contentType ? { "content-type": opts.contentType } : {}),
        ...opts.extraHeaders,
      },
      ...(opts.chunked
        ? {
            // @ts-expect-error Node fetch supports duplex readable streams
            duplex: "half",
            body: Readable.from([buf.subarray(0, 200 * 1024), buf.subarray(200 * 1024)]),
          }
        : { body: typeof body === "string" ? body : new Uint8Array(body) }),
    });
  };

  return { store, selfUploads, seen, upload, postRaw };
}

describe("extractPiiScanTexts and MIME/extension classifiers", () => {
  it("classifies text MIME types and extensions including key/PEM files and extracts NUL/UTF-16/binary text runs", () => {
    for (const [m, ok] of [["image/svg+xml", true], ["application/vnd.api+json; charset=utf-8", true], ["application/x-pem-file", true], ["image/png", false]] as const) {
      expect(isTextAttachmentMime(m)).toBe(ok);
    }
    for (const [f, ok] of [[".env.production", true], ["Dockerfile", true], ["server.pem", true], ["id_rsa", true], ["photo.png", false]] as const) {
      expect(isTextAttachmentFilename(f)).toBe(ok);
    }

    expect(extractPiiScanTexts(Buffer.alloc(PII_ATTACHMENT_MAX_BYTES + 1024, 0x61), "big.txt", "text/plain")).toHaveLength(1);
    expect(extractPiiScanTexts(Buffer.from("\x00alice@example.com", "utf8"), "fake.txt", "text/plain").some((t) => t.includes("alice@example.com"))).toBe(true);
    expect(extractPiiScanTexts(Buffer.from("contact alice@example.com", "utf16le"), "notes.bin", "application/octet-stream").some((t) => t.includes("alice@example.com"))).toBe(true);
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

    const spoofedRes = await upload(Buffer.from("reach me at leak@company.cn", "utf8"), "payload.bin", "application/octet-stream");
    await expectErrorCode(spoofedRes, "PII_BLOCKED", "octet-stream", [{ id: "builtin.emails", name: "Email addresses" }]);
    expect(seen).toHaveLength(0);
  });

  it("blocks 0x00 NUL-byte prepended/embedded secrets across .txt/.env/.md/.json/.pem and spoofed image/png & octet-stream", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "Custom Codename",
      description: "Blocks custom secret token",
      source: 'export default (text: string) => text.includes("TOPSECRET_CODENAME");',
    });

    const cases: Array<[string, Buffer, string, string]> = [
      ["NUL-prepended .txt", Buffer.from("\x00Contact alice@example.com", "utf8"), "notes.txt", "text/plain"],
      ["NUL-prepended .env", Buffer.from("\x00DB_PASSWORD=aB12345678\n", "utf8"), ".env", "text/plain"],
      ["NUL-embedded inside .env secret", Buffer.from("email=alice\x00@example.com\n", "utf8"), ".env.local", "application/octet-stream"],
      ["NUL-prepended .md", Buffer.from("\x00# Leak\nKey: sk-proj-" + "a".repeat(32), "utf8"), "doc.md", "text/markdown"],
      ["NUL-prepended .json", Buffer.from('\x00{"token":"TOPSECRET_CODENAME"}', "utf8"), "data.json", "application/json"],
      ["NUL-prepended .pem", Buffer.from("\x00-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\n", "utf8"), "private.pem", "application/octet-stream"],
      ["spoofed small image/png with NUL + custom token", Buffer.concat([PNG_MAGIC, Buffer.from("\x00\x00\x00\x0dTOPSECRET_CODENAME")]), "fake.png", "image/png"],
      ["spoofed large image/png with binary noise + embedded API key", wrapPngNoise(120 * 1024, Buffer.from("\x00sk-proj-1234567890abcdef1234567890ab\x00"), 32 * 1024, 0x1111, 0x2222), "stego.png", "image/png"],
      ["spoofed octet-stream with invalid UTF-8 prefix + email", Buffer.concat([Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x00]), Buffer.from("leak-owner@example.com")]), "opaque.bin", "application/octet-stream"],
      ["short 11-char mobile phone inside 32 KiB PNG", wrapPngNoise(16 * 1024, Buffer.from("\x0013800138000\x00"), 16 * 1024, 0x3333, 0x4444), "short-phone.png", "image/png"],
      ["short 14-char email inside 32 KiB PNG", wrapPngNoise(16 * 1024, Buffer.from("\x00alice@acme.com\x00"), 16 * 1024, 0x5555, 0x6666), "short-email.png", "image/png"],
    ];

    for (const [label, bytes, filename, contentType] of cases) {
      await expectErrorCode(await upload(bytes, filename, contentType), "PII_BLOCKED", label);
    }
    expect(seen).toHaveLength(0);
  });

  it("blocks UTF-16LE and UTF-16BE encoded files (BOM, BOM-less, fake BOM, and embedded in binary)", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "CJK Secret",
      description: "Blocks CJK custom token",
      source: 'export default (text: string) => text.includes("机密代号九号");',
    });

    const cases: Array<[string, Buffer, string, string]> = [
      ["UTF-16LE with BOM", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Owner email: alice@example.com\n", "utf16le")]), "utf16le-bom.txt", "text/plain"],
      ["UTF-16LE without BOM", Buffer.from("DB_PASSWORD=aB12345678\n", "utf16le"), "utf16le-nobom.bin", "application/octet-stream"],
      ["UTF-16BE with BOM", encodeUtf16Be("Contact alice@example.com please", true), "utf16be-bom.txt", "text/plain"],
      ["UTF-16BE without BOM", encodeUtf16Be("Key: sk-proj-" + "b".repeat(32), false), "utf16be-nobom.bin", "application/octet-stream"],
      ["UTF-16LE BOM + CJK token", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("项目说明：机密代号九号", "utf16le")]), "cjk-u16.txt", "text/plain"],
      ["UTF-16LE BOM + leading NUL + CJK token", Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x00]), Buffer.from("项目说明：机密代号九号", "utf16le")]), "cjk-u16-nul.bin", "application/octet-stream"],
      ["Fake UTF-16LE BOM + plain ASCII secret", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("Contact alice@example.com now", "utf8")]), "fake-bom.bin", "application/octet-stream"],
      ["UTF-16LE secret at odd offset in large binary", wrapPngNoise(80_001, Buffer.from("alice@example.com", "utf16le"), 20_000, 0x3333, 0x4444), "embedded-u16.png", "image/png"],
    ];

    for (const [label, bytes, filename, contentType] of cases) {
      await expectErrorCode(await upload(bytes, filename, contentType), "PII_BLOCKED", label);
    }
    expect(seen).toHaveLength(0);
  });

  it("blocks >64 KiB attachments (128 KiB and 512 KiB) with PII near the tail", async () => {
    const { seen, upload } = await createUploadProxyFixture();

    const doc128k = "Safe status line with ordinary words.\n".repeat(3600) + "\nContact: tail-128k@example.com\n";
    expect(Buffer.byteLength(doc128k, "utf8")).toBeGreaterThan(128 * 1024);
    await expectErrorCode(
      await upload(Buffer.from(doc128k, "utf8"), "report-128k.md", "text/markdown"),
      "PII_BLOCKED",
      "128k",
      [{ id: "builtin.emails", name: "Email addresses" }],
    );

    const doc512k = "Quarterly metrics summary without secrets.\n".repeat(13_000) + `\nAPI_KEY=sk-proj-${"z".repeat(32)}\n`;
    expect(Buffer.byteLength(doc512k, "utf8")).toBeGreaterThan(512 * 1024);
    await expectErrorCode(
      await upload(Buffer.from(doc512k, "utf8"), "big-512k.log", "text/plain"),
      "PII_BLOCKED",
      "512k",
      [{ id: "builtin.secrets", name: "Keys" }],
    );
    expect(seen).toHaveLength(0);
  });

  it("blocks >384 KiB multipart uploads with secret at tail, in a second part, in a text form field, or in a filename", async () => {
    const { seen, postRaw } = await createUploadProxyFixture();
    const cleanBin450k = Buffer.concat([PNG_MAGIC, deterministicPseudoRandomBytes(450 * 1024, 0x5555)]);
    const envNulPayload = Buffer.concat([Buffer.from([0xff]), Buffer.from("email=alice\x00@example.com\n", "utf8")]);

    const cases: Array<[string, Buffer | string, string, boolean?]> = [
      ["450 KiB chunked binary with secret at tail", Buffer.concat([Buffer.from("--b1\r\nContent-Disposition: form-data; name=\"file\"; filename=\"big.png\"\r\nContent-Type: image/png\r\n\r\n"), cleanBin450k, Buffer.from("\x00owner-tail@example.com\r\n--b1--\r\n")]), "multipart/form-data; boundary=b1", true],
      ["450 KiB binary + second part with quoted boundary & uppercase headers", Buffer.concat([Buffer.from("--Quoted;Boundary=123\r\nCONTENT-DISPOSITION: form-data; name=\"file\"; filename=\"clean.png\"\r\nCONTENT-TYPE: image/png\r\n\r\n"), cleanBin450k, Buffer.from("\r\n--Quoted;Boundary=123\r\nCONTENT-DISPOSITION: form-data; name=\"thumbnail\"; filename=\"notes.txt\"\r\nCONTENT-TYPE: text/plain\r\n\r\nDB_PASSWORD=aB12345678\r\n--Quoted;Boundary=123--\r\n")]), 'Multipart/Form-Data; Boundary="Quoted;Boundary=123"'],
      ["450 KiB binary + LF-only plain form field with PII", Buffer.concat([Buffer.from("--b3\nContent-Disposition: form-data; name=file; filename=clean.bin\nContent-Type: application/octet-stream\n\n"), cleanBin450k, Buffer.from("\n--b3\nContent-Disposition: form-data; name=\"caption\"\n\nEmail me at field-leak@example.com\n--b3--\n")]), "multipart/form-data; boundary=b3"],
      ["RFC 5987 filename* PII", "--b4\r\nContent-Disposition: form-data; name=\"file\"; filename=\"safe.txt\"; filename*=UTF-8''secret-user%40example.com.txt\r\nContent-Type: text/plain\r\n\r\nclean body\r\n--b4--\r\n", "multipart/form-data; boundary=b4"],
      ["part.name PII smuggling", "--b4n\r\nContent-Disposition: form-data; name=\"alice@example.com\"; filename=\"safe.txt\"\r\nContent-Type: text/plain\r\n\r\nclean\r\n--b4n--\r\n", "multipart/form-data; boundary=b4n"],
      ["dual filename=.bin + filename*=.env text-extension classification", Buffer.concat([Buffer.from("--b4e1\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.bin\"; filename*=UTF-8''secret.env\r\nContent-Type: application/octet-stream\r\n\r\n"), envNulPayload, Buffer.from("\r\n--b4e1--\r\n")]), "multipart/form-data; boundary=b4e1"],
      ["dual filename=.env + filename*=.bin text-extension classification", Buffer.concat([Buffer.from("--b4e2\r\nContent-Disposition: form-data; name=\"file\"; filename=\"secret.env\"; filename*=UTF-8''a.bin\r\nContent-Type: application/octet-stream\r\n\r\n"), envNulPayload, Buffer.from("\r\n--b4e2--\r\n")]), "multipart/form-data; boundary=b4e2"],
      ["raw non-multipart text upload", "Direct leak: raw-upload@example.com", "text/plain"],
      ["near-miss --boundaryEXTRA inside body", "--b5\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\nContent-Type: text/plain\r\n\r\nline1\r\n--b5EXTRA\r\nsecret@example.com\r\n--b5--\r\n", "multipart/form-data; boundary=b5"],
    ];

    for (const [label, body, contentType, chunked] of cases) {
      await expectErrorCode(await postRaw(body, { contentType, chunked }), "PII_BLOCKED", label);
    }
    expect(seen).toHaveLength(0);
  });

  it("blocks secrets straddling 16 KiB window boundaries and >8 KiB / >20 KiB PEM private key blocks while respecting disabled Secrets filter", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    const keysFilter = [{ id: "builtin.secrets", name: "Keys" }];

    const seamPad = "safe line data.\n".repeat(1023) + "pad ";
    expect(seamPad.length).toBeLessThan(16 * 1024);
    expect(seamPad.length + 32).toBeGreaterThan(16 * 1024);
    await expectErrorCode(
      await upload(Buffer.from(`${seamPad}sk-proj-1234567890abcdef1234567890abcdef trailing safe text.\n${"ok\n".repeat(100)}`, "utf8"), "seam16k.txt", "text/plain"),
      "PII_BLOCKED",
      "16k seam",
      keysFilter,
    );

    const pem10k = `${"header line\n".repeat(200)}-----BEGIN RSA PRIVATE KEY-----\n${"MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC1234567890abc\n".repeat(160)}-----END RSA PRIVATE KEY-----\nfooter`;
    expect(pem10k.length).toBeGreaterThan(10 * 1024);
    await expectErrorCode(await upload(Buffer.from(pem10k, "utf8"), "rsa-10k.pem", "text/plain"), "PII_BLOCKED", "10k PEM", keysFilter);

    const pem24k = `${"intro\n".repeat(500)}-----BEGIN ENCRYPTED PRIVATE KEY-----\n${"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/\n".repeat(380)}-----END ENCRYPTED PRIVATE KEY-----\nend`;
    expect(pem24k.length).toBeGreaterThan(24 * 1024);
    await expectErrorCode(await upload(Buffer.from(pem24k, "utf8"), "huge-24k.key", "text/plain"), "PII_BLOCKED", "24k PEM", keysFilter);
    expect(seen).toHaveLength(0);

    const snap = store.list("bot-a");
    await store.manage("bot-a", { action: "setEnabled", pluginId: "builtin.secrets", enabled: false, expectedRevision: snap.revision });
    const allowedRes = await upload(Buffer.from(pem24k, "utf8"), "huge-24k.key", "text/plain");
    expect(allowedRes.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fileBytes!.toString("utf8")).toBe(pem24k);
  });

  it("blocks minified JSON secrets, space-separated cards/phones/Bearer tokens, and does not bisect clean tokens at 16 KiB window edges", async () => {
    const { seen, upload } = await createUploadProxyFixture();
    for (const [doc, name, ct] of [
      [`{"pad":"${"x".repeat(1010)}","email":"alice@example.com","key":"sk-proj-1234567890abcdef1234567890abcdef"}`, "minified.json", "application/json"],
      [`${"word ".repeat(203)}4532 0151 1283 0366 end`, "card.txt", "text/plain"],
      [`${"word ".repeat(203)}ab +1 415 555 0199 end`, "phone.txt", "text/plain"],
      [`${"word ".repeat(200)}xy Authorization: Bearer opaqueSecretToken987654321 done`, "bearer.txt", "text/plain"],
    ] as const) {
      expect((await upload(Buffer.from(doc, "utf8"), name, ct)).status, name).toBe(422);
    }
    expect(seen).toHaveLength(0);

    // Clean tokens straddling the 14,336-char left edge and 16,384-char right edge (overlap = 2048)
    const partA = "s".repeat(14_336 - 4) + " abc4532015112830366 ";
    const partB = "r".repeat(16_384 - partA.length - 17) + " user@company.json trailing clean notes.\n";
    const cleanDoc = partA + partB;
    expect(cleanDoc.slice(14_336 - 3, 14_336)).toBe("abc");
    expect(cleanDoc.slice(16_384 - 16, 16_384)).toBe("user@company.jso");
    expect(cleanDoc[16_384]).toBe("n");

    const cleanRes = await upload(Buffer.from(cleanDoc, "utf8"), "clean-edges.txt", "text/plain");
    expect(cleanRes.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fileBytes!.toString("utf8")).toBe(cleanDoc);
  });

  it("strips caller-supplied spoofed PII headers and passes legitimate clean binary uploads (PNG, JPEG, WebP, PDF, ZIP, 5 MiB binary) fast and untouched", async () => {
    const { seen, upload, postRaw } = await createUploadProxyFixture();
    const spoofedHeader = "spoofed-pii-filters-header";

    const cleanTextRes = await upload(Buffer.from("Quarterly metrics look healthy with zero secrets.", "utf8"), "clean.txt", "text/plain", {
      [PII_ATTACHMENT_FILTERS_HEADER]: spoofedHeader,
      [PII_ATTACHMENT_FILTERED_HEADER]: "true",
    });
    expect(cleanTextRes.status).toBe(200);
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
    expect(seen[0]!.headers[PII_ATTACHMENT_FILTERED_HEADER]).toBeUndefined();

    const pdfImageBytes = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      deterministicPseudoRandomBytes(64 * 1024 - 4, 0x6003),
    ]);
    const validCleanPdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${pdfImageBytes.byteLength} >>\nstream\n`, "latin1"),
      pdfImageBytes,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const binaries: Array<[string, Buffer, string, string]> = [
      ["minimal PNG", MINIMAL_1X1_PNG, "pixel.png", "image/png"],
      ["JPEG header + binary", Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]), deterministicPseudoRandomBytes(64 * 1024, 0x6001)]), "photo.jpg", "image/jpeg"],
      ["WebP header + binary", Buffer.concat([Buffer.from("RIFF\x00\x00\x00\x00WEBP", "latin1"), deterministicPseudoRandomBytes(64 * 1024, 0x6002)]), "pic.webp", "image/webp"],
      ["valid clean PDF", validCleanPdf, "doc.pdf", "application/pdf"],
      ["valid clean ZIP", Buffer.from(createPageZip([{ path: "data.bin", data: deterministicPseudoRandomBytes(64 * 1024, 0x6004) }], "archive")), "archive.zip", "application/zip"],
      ["5 MiB random binary", deterministicPseudoRandomBytes(5 * 1024 * 1024, 0x6005), "large-5m.bin", "application/octet-stream"],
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

    const bin420k = Buffer.concat([PNG_MAGIC, deterministicPseudoRandomBytes(420 * 1024, 0x7777)]);
    const bigBody = Buffer.concat([
      Buffer.from("--clean\r\nContent-Disposition: form-data; name=\"file\"; filename=\"huge.png\"\r\nContent-Type: image/png\r\n\r\n"),
      bin420k,
      Buffer.from("\r\n--clean--\r\n"),
    ]);
    const chunkedRes = await postRaw(bigBody, {
      contentType: "multipart/form-data; boundary=clean",
      extraHeaders: { [PII_ATTACHMENT_FILTERS_HEADER]: spoofedHeader },
      chunked: true,
    });
    expect(chunkedRes.status).toBe(200);
    expect(seen.at(-1)!.fileBytes!.byteLength).toBe(bin420k.byteLength);
    expect(seen.at(-1)!.headers[PII_ATTACHMENT_FILTERS_HEADER]).toBeUndefined();
  });

  it("fails closed on non-identity content-encoding, malformed/duplicate-boundary multipart, oversized uploads, and plugin errors", async () => {
    const { store, seen, upload, postRaw } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "Boom",
      description: "Throws on trigger",
      source: 'export default (text: string) => { if (text.includes("CRASH_SECRET")) throw new Error(text); return false; };',
    });

    const failRes = await upload(Buffer.from("contains CRASH_SECRET", "utf8"), "secret.txt", "text/plain");
    expect(failRes.status).toBe(422);
    expect(await failRes.text()).not.toContain("CRASH_SECRET");

    for (const [body, contentType, extraHeaders] of [
      ["compressed", "multipart/form-data; boundary=abc", { "content-encoding": "gzip" }],
      ["--real\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\nhi\r\n--real--\r\n", "multipart/form-data; boundary=fake; boundary=real", undefined],
      ["--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\nhi\r\n", "multipart/form-data; boundary=abc", undefined],
    ] as const) {
      expect((await postRaw(body, { contentType, extraHeaders })).status).toBe(422);
    }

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
      const raw = Buffer.concat([
        Buffer.from(`--perf\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
        payload,
        Buffer.from("\r\n--perf--\r\n"),
      ]);
      const req = Object.assign(Readable.from([raw]), {
        headers: { "content-type": "multipart/form-data; boundary=perf", "content-length": String(raw.byteLength) },
      }) as unknown as IncomingMessage;
      const t0 = performance.now();
      const res = await filterPiiAttachmentUploadRequest(req, "bot-a", store);
      const elapsedMs = performance.now() - t0;
      expect(res.kind).toBe("buffered");
      expect(res.body.byteLength).toBe(raw.byteLength);
      return elapsedMs;
    };

    const advPemMs = await runMultipartDirect(Buffer.from("-----BEGIN PRIVATE KEY-----\n".repeat(187_000), "utf8"), "adversarial-pem.txt", "text/plain");
    const text5mMs = await runMultipartDirect(Buffer.from("Project update: quarterly metrics are healthy and on track for release.\n".repeat(72_800), "utf8"), "clean-5m.txt", "text/plain");
    const bin10mMs = await runMultipartDirect(deterministicPseudoRandomBytes(10 * 1024 * 1024, 0x9999), "random-10m.bin", "application/octet-stream");

    expect(advPemMs, `5 MiB repeated BEGIN PRIVATE KEY took ${advPemMs.toFixed(1)}ms`).toBeLessThan(1_500);
    expect(text5mMs, `5 MiB clean text took ${text5mMs.toFixed(1)}ms`).toBeLessThan(2_000);
    expect(bin10mMs, `10 MiB random binary took ${bin10mMs.toFixed(1)}ms`).toBeLessThan(1_000);
  });

  it("R2 P0-1/P0-2/P0-4/P2-2/Claudette P1-2/P2-1: closes multipart parser differentials, mixed header terminators, duplicates, preamble/epilogue, and extra header smuggling", async () => {
    const { seen, postRaw } = await createUploadProxyFixture();
    const b = "AlookR2Boundary";
    const ct = `multipart/form-data; boundary=${b}`;
    const wrap = (headers: string, body = "hi") => `--${b}\r\n${headers}\r\n\r\n${body}\r\n--${b}--\r\n`;

    const invalidCases: Array<[string, string?, string?]> = [
      [`X--${b}\r\nContent-Disposition: form-data; name="file"; filename="leak.txt"\r\nContent-Type: text/plain\r\n\r\nalice@example.com\r\n--${b}--\r\n`],
      [`--${b}--\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="ep.txt"\r\n\r\nalice@example.com\r\n--${b}--\r\n`],
      [`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nclean\r\n--${b}--\r\nEPILOGUE_LEAK`],
      [`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nclean\r\n--${b}--\rX`],
      [`--${b}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nclean\r\n--${b}-- GARBAGE\r\n`],
      [wrap('Content-Disposition: form-data; name="file"; filename="a.txt"\r\nmalformed-no-colon')],
      [wrap('Content-Disposition: form-data; name="file";\r\n filename="a.txt"')],
      [wrap('Content-Disposition: form-data; name="file"\rX-Fake: 1')],
      [wrap('Content-Disposition: form-data; name="file"; filename="safe.txt"\r\nContent-Disposition: form-data; name="file"; filename="alice@example.com.txt"')],
      [wrap('Content-Disposition: form-data; name="file"; filename="a.bin"\r\nContent-Type: image/png\r\nContent-Type: text/plain')],
      [wrap('Content-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Transfer-Encoding: 8bit\r\nContent-Transfer-Encoding: base64')],
      [wrap('Content-Disposition: form-data; name="file"; filename="safe.txt"; filename="alice@example.com.txt"')],
      [wrap('Content-Disposition: form-data; name="other"; name="file"; filename="safe.png"')],
      [wrap('Content-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain; charset=utf-8; charset=utf-16le')],
      [wrap('Content-Disposition: form-data; name="file"; filename="a.txt"', "clean"), `multipart/form-data-spoofed; boundary=${b}`, "/api/community/pages"],
    ];
    for (const [body, customCt, path] of invalidCases) {
      await expectErrorCode(await postRaw(body, { contentType: customCt ?? ct, path }), "PII_INVALID_REQUEST", body);
    }

    const blockedCases = [
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="leak.txt"\r\n\nalice@example.com\r\n\r\nclean\r\n--${b}--\r\n`,
      `--${b}\r\nContent-Disposition: form-data; name="file"; filename="leak.txt"\n\r\nalice@example.com\r\n\r\nclean\r\n--${b}--\r\n`,
      wrap('Content-Disposition: form-data; name="file"; filename="clean.txt"\r\nX-Custom-Note: alice@example.com', "clean"),
      wrap('Content-Disposition: form-data; name="file"; filename="alice@example.com.txt.png"\r\nContent-Type: image/png', "clean"),
    ];
    for (const body of blockedCases) {
      await expectErrorCode(await postRaw(body, { contentType: ct }), "PII_BLOCKED", body);
    }
    expect(seen).toHaveLength(0);

    const iconRes = await postRaw(
      wrap('Content-Disposition: form-data; name="file"; filename="icon@2x.png"\r\nContent-Type: image/png', MINIMAL_1X1_PNG.toString("latin1")),
      { contentType: ct },
    );
    expect(iconRes.status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("R2 P0-3/P1-2/Claudette P1-1: blocks fake-BOM/charset NUL & odd-offset UTF-16, UTF-32LE/BE, odd-length BOM-less UTF-16, and Chinese UTF-8 inside binary/.png", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "Chinese Custom PII",
      description: "Blocks Chinese custom names and secret tags",
      source: 'export default (text: string) => text.includes("内部机密") || text.includes("张三");',
    });

    const cases: Array<[string, Buffer, string, string]> = [
      ["fake UTF-16LE BOM + NUL ASCII (.txt)", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("alice\x00@example.com", "utf8")]), "fake-bom-nul.txt", "text/plain"],
      ["charset=utf-16le + NUL API key (.env)", Buffer.from("API_KEY=sk-proj-1234567890\x00abcdef1234567890ab", "utf8"), ".env", "text/plain; charset=utf-16le"],
      ["fake UTF-16LE BOM + odd-offset UTF-16LE (.bin)", Buffer.concat([Buffer.from([0xff, 0xfe, 0x80]), Buffer.from("alice@example.com", "utf16le")]), "shifted.bin", "application/octet-stream"],
      ["fake UTF-16LE BOM + UTF-16BE (.png)", Buffer.concat([Buffer.from([0xff, 0xfe]), encodeUtf16Be("alice@example.com", false)]), "opposite.png", "image/png"],
      ["UTF-32LE BOM (Chinese + email)", encodeUtf32("联系内部机密 alice@example.com", "le", true), "u32le-bom.bin", "application/octet-stream"],
      ["UTF-32BE BOM (Chinese + email)", encodeUtf32("联系张三 alice@example.com", "be", true), "u32be-bom.bin", "application/octet-stream"],
      ["UTF-32BE BOM-less", encodeUtf32("Key: sk-proj-" + "q".repeat(32), "be", false), "u32be-nobom.bin", "application/octet-stream"],
      ["UTF-32LE embedded at odd offset in PNG", wrapPngNoise(16_001, encodeUtf32("alice@example.com", "le", false), 4_000, 0x8101, 0x8102), "u32-embedded.png", "image/png"],
      ["odd-length BOM-less UTF-16LE + 0x0a", Buffer.concat([Buffer.from("机密: 内部机密 owner@example.com", "utf16le"), Buffer.from([0x0a])]), "odd-u16le.bin", "application/octet-stream"],
      ["odd-length BOM-less UTF-16BE + 0xff", Buffer.concat([encodeUtf16Be("联系人 张三", false), Buffer.from([0xff])]), "odd-u16be.bin", "application/octet-stream"],
      ["0xff + UTF-8 Chinese 内部机密 (.bin)", Buffer.concat([Buffer.from([0xff]), Buffer.from("内部机密", "utf8")]), "zh-secret.bin", "application/octet-stream"],
      ["0xff + 2-char UTF-8 Chinese 张三 (.bin)", Buffer.concat([Buffer.from([0xff]), Buffer.from("张三", "utf8")]), "zh-name.bin", "application/octet-stream"],
      ["32 KiB PNG + 2-char UTF-8 Chinese 张三", wrapPngNoise(32 * 1024, Buffer.from("\x00张三\x00", "utf8"), 4 * 1024, 0x8201, 0x8202), "large-zh-name.png", "image/png"],
      ["32 KiB PNG + UTF-8 Chinese 内部机密", wrapPngNoise(32 * 1024, Buffer.concat([Buffer.from([0x00]), Buffer.from("内部机密", "utf8"), Buffer.from([0xff])]), 0, 0x8203), "large-zh-secret.png", "image/png"],
    ];

    for (const [label, bytes, filename, contentType] of cases) {
      await expectErrorCode(await upload(bytes, filename, contentType), "PII_BLOCKED", label);
    }
    expect(seen).toHaveLength(0);
  });

  it("R2 P1-3: blocks appended PII and allows clean raster images on users.avatar, pages.cover, and pages.assets.upload", async () => {
    const { seen, upload, postRaw } = await createUploadProxyFixture();
    const taintedPng = Buffer.concat([MINIMAL_1X1_PNG, Buffer.from("\x00owner-leak@example.com", "utf8")]);
    const sendOnRoute = (bytes: Buffer, path: string, method: "POST" | "PUT", multipart: boolean) =>
      multipart
        ? upload(bytes, "avatar.png", "image/png", {}, path)
        : postRaw(bytes, { path, method, contentType: "image/png" });

    const routes: Array<[string, "POST" | "PUT", boolean]> = [
      ["/api/community/users/me/avatar", "POST", true],
      ["/api/community/pages/page_1/cover", "PUT", false],
      ["/api/community/pages/page_1/assets", "POST", false],
    ];
    for (const [path, method, multipart] of routes) {
      await expectErrorCode(await sendOnRoute(taintedPng, path, method, multipart), "PII_BLOCKED", path);
    }
    expect(seen).toHaveLength(0);

    for (const [path, method, multipart] of routes) {
      expect((await sendOnRoute(MINIMAL_1X1_PNG, path, method, multipart)).status, path).toBe(200);
    }
    expect(seen).toHaveLength(3);
    expect(Buffer.compare(seen[1]!.rawBody, MINIMAL_1X1_PNG)).toBe(0);
    expect(Buffer.compare(seen[2]!.rawBody, MINIMAL_1X1_PNG)).toBe(0);
  });

  it("R2 P2-1/P2-3: blocks >1,500-char JWT across 16 KiB seam, batches >20 PEM probes in <=16 chunks, and enforces idle chunk read timeout", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();

    const longJwt = `eyJ${"A".repeat(300)}.eyJ${"B".repeat(900)}.${"C".repeat(400)}`;
    expect(longJwt.length).toBeGreaterThan(1500);
    const jwtDoc = `${"x ".repeat(7_800)}${longJwt} tail.\n${"ok\n".repeat(100)}`;
    await expectErrorCode(
      await upload(Buffer.from(jwtDoc, "utf8"), "oidc.txt", "text/plain"),
      "PII_BLOCKED",
      "long JWT",
      [{ id: "builtin.secrets", name: "Keys" }],
    );
    expect(seen).toHaveLength(0);

    const snap = store.list("bot-a");
    await store.manage("bot-a", { action: "setEnabled", pluginId: "builtin.secrets", enabled: false, expectedRevision: snap.revision });
    const batchSpy = vi.spyOn(store, "filterBatchWithResult");
    const manyPems = Array.from({ length: 22 }, (_, idx) =>
      `-----BEGIN KEY${idx} PRIVATE KEY-----\n${"A".repeat(2200)}\n-----END KEY${idx} PRIVATE KEY-----\n`,
    ).join("\n");
    expect((await upload(Buffer.from(manyPems, "utf8"), "many-pems.txt", "text/plain")).status).toBe(200);
    expect(batchSpy).toHaveBeenCalled();
    for (const call of batchSpy.mock.calls) expect(call[1].length).toBeLessThanOrEqual(8);

    // Total attachment scan timeout budget fails closed with PII_PLUGIN_TIMEOUT + actionable hint
    const slowPii = {
      filterWithResult: async () => ({ text: "", triggeredFilters: [] }),
      filterBatchWithResult: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return { texts: [], triggeredFilters: [] };
      },
      local: store.local.bind(store),
    };
    const bigText = Buffer.from("ordinary clean line without secrets.\n".repeat(4_500), "utf8");
    const budgetRaw = Buffer.concat([
      Buffer.from("--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"slow.txt\"\r\nContent-Type: text/plain\r\n\r\n"),
      bigText,
      Buffer.from("\r\n--b--\r\n"),
    ]);
    const budgetReq = Object.assign(Readable.from([budgetRaw]), {
      headers: { "content-type": "multipart/form-data; boundary=b", "content-length": String(budgetRaw.byteLength) },
    }) as unknown as IncomingMessage;
    await expect(filterPiiAttachmentUploadRequest(budgetReq, "bot-a", slowPii, { scanTimeoutMs: 10 }))
      .rejects.toMatchObject({ code: "PII_SCAN_TIMEOUT", hint: expect.stringContaining("8s time budget") });

    // Real 3-custom boolean QuickJS filters: 1 MiB text + 10 MiB PNG pass fast, and 5 MiB window-1 trigger early-stops fast
    for (const [name, tok] of [["C1", "CUSTOM_ALPHA_9"], ["C2", "CUSTOM_BETA_9"], ["C3", "CUSTOM_GAMMA_9"]] as const) {
      await store.local("bot-a", { action: "add", name, description: name, source: `export default (t: string) => t.includes("${tok}");` });
    }
    const clean1m = Buffer.from("Ordinary quarterly engineering status update line.\n".repeat(21_000), "utf8");
    expect((await upload(clean1m, "clean-1m.txt", "text/plain")).status).toBe(200);
    const earlyStop5m = Buffer.concat([Buffer.from("lead CUSTOM_GAMMA_9\n", "utf8"), Buffer.from("Ordinary safe line.\n".repeat(260_000), "utf8")]);
    const tEarly = performance.now();
    await expectErrorCode(await upload(earlyStop5m, "early-5m.txt", "text/plain"), "PII_BLOCKED", "3-custom early-stop");
    expect(performance.now() - tEarly).toBeLessThan(1_000);

    const stalled = new PassThrough();
    const stalledReq = Object.assign(stalled, {
      headers: { "content-type": "multipart/form-data; boundary=stalled" },
    }) as unknown as IncomingMessage;
    const timeoutPromise = filterPiiAttachmentUploadRequest(stalledReq, "bot-a", store, { idleReadTimeoutMs: 40 });
    stalled.write(Buffer.from("--stalled\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\n"));
    await expect(timeoutPromise).rejects.toMatchObject({ code: "PII_INVALID_REQUEST" });
    expect(() => stalled.emit("error", new Error("ECONNRESET"))).not.toThrow();
  });

  it("preserves lossless stride-5 UTF-8 and SIMD UTF-16/UTF-32 extraction across all alignments, tail offsets, and zero-filled padding", () => {
    const baseLarge = deterministicPseudoRandomBytes(16 * 1024, 0x5151);
    for (const needle of ["张三", "张a三", "张abc三", "13800138000", "😀ab😀"]) {
      const nb = Buffer.from(needle, "utf8");
      for (let align = 0; align < 12; align += 1) {
        const buf = Buffer.from(baseLarge);
        const offset = 8192 + align;
        buf[offset - 1] = 0xff;
        nb.copy(buf, offset);
        buf[offset + nb.byteLength] = 0xff;
        expect(extractPiiScanTexts(buf, "blob.bin", "application/octet-stream").join("\n"), `${needle}@${align}`).toContain(needle);
      }
      for (let pad = 0; pad < 6; pad += 1) {
        const tailBuf = Buffer.concat([baseLarge.subarray(0, 8192 + pad), Buffer.from([0xff]), nb]);
        expect(extractPiiScanTexts(tailBuf, "tail.bin", "application/octet-stream").join("\n"), `${needle} tail+${pad}`).toContain(needle);
      }
    }

    const secret = "alice@example.com";
    const encodedVariants: Array<[string, Buffer]> = [
      ["utf16le", Buffer.from(secret, "utf16le")],
      ["utf16be", encodeUtf16Be(secret)],
      ["utf32le", encodeUtf32(secret, "le")],
      ["utf32be", encodeUtf32(secret, "be")],
    ];
    for (const [label, payload] of encodedVariants) {
      for (let align = 0; align < 8; align += 1) {
        const buf = Buffer.concat([
          Buffer.from([0xff, 0xfe, 0xff]),
          Buffer.alloc(64 + align, 0x00),
          payload,
          Buffer.alloc(64, 0x00),
          baseLarge.subarray(0, 8192),
        ]);
        expect(extractPiiScanTexts(buf, "padded.bin", "application/octet-stream").join("\n"), `${label}@${align}`).toContain(secret);
      }
    }

    expect(extractPiiScanTexts(Buffer.alloc(64 * 1024, 0), "zeros.bin", "application/octet-stream")).toEqual([]);
  });

  it("batches small ZIP entry scans into multi-segment worker batches while still catching PII in the final entry", async () => {
    const { store, seen, upload } = await createUploadProxyFixture();
    await store.local("bot-a", {
      action: "add",
      name: "Secret Token Guard",
      description: "Blocks internal secret tag",
      source: 'export default (text: string) => text.includes("SECRET_ZIP_MARKER_99");',
    });

    const spyBatch = vi.spyOn(store, "filterBatchWithResult");
    const cleanEntries = Array.from({ length: 64 }, (_, i) => ({
      path: `pages/file-${i}.html`,
      data: Buffer.from(`<p>Clean document page ${i}</p>`, "utf8"),
    }));
    const cleanZip = Buffer.from(createPageZip(cleanEntries, "site"));
    const cleanRes = await upload(cleanZip, "site.zip", "application/zip");
    expect(cleanRes.status).toBe(200);
    expect(seen).toHaveLength(1);
    // 64 entries = 128+ filename/body segments -> batched into bounded worker IPC calls instead of 128+.
    expect(spyBatch.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(spyBatch.mock.calls.length).toBeLessThanOrEqual(12);

    const taintedEntries = [
      ...cleanEntries.slice(0, 63),
      { path: "pages/file-63.html", data: Buffer.from("<p>leak: SECRET_ZIP_MARKER_99</p>", "utf8") },
    ];
    const taintedZip = Buffer.from(createPageZip(taintedEntries, "site"));
    await expectErrorCode(await upload(taintedZip, "site.zip", "application/zip"), "PII_BLOCKED");
    expect(seen).toHaveLength(1);

    // Interleaved > 16 KiB large entry + small entries + nested ZIP archive sharing batcher
    const nestedInner = Buffer.from(
      createPageZip([{ path: "nested/secret.txt", data: Buffer.from("nested SECRET_ZIP_MARKER_99", "utf8") }], "inner"),
    );
    const interleavedZip = Buffer.from(
      createPageZip(
        [
          { path: "small-1.txt", data: Buffer.from("clean-1", "utf8") },
          { path: "large.txt", data: Buffer.from("A".repeat(20_000), "utf8") },
          { path: "small-2.txt", data: Buffer.from("clean-2", "utf8") },
          { path: "inner.zip", data: nestedInner },
        ],
        "outer",
      ),
    );
    await expectErrorCode(await upload(interleavedZip, "outer.zip", "application/zip"), "PII_BLOCKED");
    expect(seen).toHaveLength(1);
  });
});
