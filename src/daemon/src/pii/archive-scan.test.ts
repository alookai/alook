import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import { createPageZip } from "@alook/shared/page-zip";
import { scanArchiveBytes } from "./archive-scan.js";
import { PiiError } from "./evaluator.js";
import { PiiStore } from "./store.js";
import { filterPiiAttachmentUploadRequest } from "./attachment-filter.js";

const ARCHIVE_MAX_ENTRY_BYTES = 20 * 1024 * 1024;

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function createStore(): PiiStore {
  const dir = mkdtempSync(join(tmpdir(), "pii-archive-scan-"));
  const store = new PiiStore(dir);
  cleanup.push(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function makeMultipartRequest(
  filename: string,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
  extraDispositionParams = "",
): IncomingMessage {
  const boundary = "----AlookArchiveBoundary";
  const head = Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="file"; filename="${filename}"${extraDispositionParams}\r\n`
    + `Content-Type: ${contentType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  const body = Buffer.concat([head, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), tail]);
  const stream = Readable.from([body]) as unknown as IncomingMessage;
  stream.method = "POST";
  stream.headers = {
    "content-type": `multipart/form-data; boundary=${boundary}`,
    "content-length": String(body.byteLength),
  };
  return stream;
}

function makeRawRequest(bytes: Uint8Array, contentType: string): IncomingMessage {
  const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const stream = Readable.from([body]) as unknown as IncomingMessage;
  stream.method = "POST";
  stream.headers = {
    "content-type": contentType,
    "content-length": String(body.byteLength),
  };
  return stream;
}

async function expectPiiErrorCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
    expect.unreachable(`Expected PiiError(${code})`);
  } catch (err) {
    expect(err).toBeInstanceOf(PiiError);
    expect((err as PiiError).code).toBe(code);
  }
}

async function disableAllFilters(store: PiiStore, botId: string): Promise<void> {
  let snapshot = store.list(botId);
  for (const plugin of snapshot.plugins) {
    if (!plugin.enabled) continue;
    const res = await store.manage(botId, {
      action: "setEnabled",
      pluginId: plugin.id,
      enabled: false,
      expectedRevision: snapshot.revision,
    });
    expect(res.status).toBe("complete");
    if (res.status === "complete") snapshot = res.snapshot;
  }
}

function buildSingleEntryZip(opts: {
  name: string;
  payload: Buffer;
  method?: 0 | 8;
  localMethod?: number;
  localExtra?: Buffer;
  cdExtra?: Buffer;
  slack?: Buffer;
  preamble?: Buffer;
}): Buffer {
  const method = opts.method ?? 0;
  const localMethod = opts.localMethod ?? method;
  const nameBytes = Buffer.from(opts.name, "utf8");
  const localExtra = opts.localExtra ?? Buffer.alloc(0);
  const cdExtra = opts.cdExtra ?? Buffer.alloc(0);
  const slack = opts.slack ?? Buffer.alloc(0);
  const preamble = opts.preamble ?? Buffer.alloc(0);
  const compressed = method === 8 ? deflateRawSync(opts.payload) : opts.payload;
  const crc = crc32(opts.payload);

  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(localMethod, 8);
  localHeader.writeUInt32LE(crc, 14);
  localHeader.writeUInt32LE(compressed.byteLength, 18);
  localHeader.writeUInt32LE(opts.payload.byteLength, 22);
  localHeader.writeUInt16LE(nameBytes.byteLength, 26);
  localHeader.writeUInt16LE(localExtra.byteLength, 28);

  const centralHeader = Buffer.alloc(46);
  centralHeader.writeUInt32LE(0x02014b50, 0);
  centralHeader.writeUInt16LE(20, 4);
  centralHeader.writeUInt16LE(20, 6);
  centralHeader.writeUInt16LE(method, 10);
  centralHeader.writeUInt32LE(crc, 16);
  centralHeader.writeUInt32LE(compressed.byteLength, 20);
  centralHeader.writeUInt32LE(opts.payload.byteLength, 24);
  centralHeader.writeUInt16LE(nameBytes.byteLength, 28);
  centralHeader.writeUInt16LE(cdExtra.byteLength, 30);
  centralHeader.writeUInt32LE(preamble.byteLength, 42);

  const cdOffset = preamble.byteLength + localHeader.byteLength + nameBytes.byteLength + localExtra.byteLength + compressed.byteLength + slack.byteLength;
  const cdSize = centralHeader.byteLength + nameBytes.byteLength + cdExtra.byteLength;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  return Buffer.concat([preamble, localHeader, nameBytes, localExtra, compressed, slack, centralHeader, nameBytes, cdExtra, eocd]);
}

function buildGzipWithHeaderFields(payload: Buffer, fields: { fname?: string; fcomment?: string }): Buffer {
  const base = gzipSync(payload);
  // RFC 1952: bytes 0..9 are the fixed 10-byte header; byte 3 is FLG (FNAME=0x08, FCOMMENT=0x10).
  let flg = base[3]!;
  const extraParts: Buffer[] = [];
  if (fields.fname !== undefined) {
    flg |= 0x08;
    extraParts.push(Buffer.from(`${fields.fname}\0`, "latin1"));
  }
  if (fields.fcomment !== undefined) {
    flg |= 0x10;
    extraParts.push(Buffer.from(`${fields.fcomment}\0`, "latin1"));
  }
  const header = Buffer.from(base.subarray(0, 10));
  header[3] = flg;
  return Buffer.concat([header, ...extraParts, base.subarray(10)]);
}

describe("PII archive attachment scanning (RedTeam P1-2)", () => {
  const botId = "bot_archive_1";

  it("blocks DEFLATE-compressed createPageZip containing sensitive email or API key with PII_BLOCKED", async () => {
    const store = createStore();
    const padding = "<div>clean report content repeated for deflate compression </div>\n".repeat(40);
    const html = `<!doctype html><html><body>${padding}<p>contact ceo@secret-corp.example</p></body></html>`;
    const zipBytes = createPageZip([{ path: "index.html", data: new TextEncoder().encode(html) }], "page");
    // Verify createPageZip genuinely compressed via DEFLATE (method 8) at local header offset 8.
    expect(Buffer.from(zipBytes).readUInt16LE(8)).toBe(8);
    expect(Buffer.from(zipBytes).toString("latin1")).not.toContain("ceo@secret-corp.example");

    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("page.zip", zipBytes, "application/zip"), botId, store),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeRawRequest(zipBytes, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );
  });

  it("blocks .gz files, nested .gz/.zip inside ZIP, and PII in ZIP entry filenames with PII_BLOCKED", async () => {
    const store = createStore();
    const secretPayload = new TextEncoder().encode("owner email is leak@example.com\n".repeat(12));
    const gzBytes = gzipSync(secretPayload);

    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("notes.txt.gz", gzBytes, "application/gzip"), botId, store),
      "PII_BLOCKED",
    );

    const zipWithNestedGz = createPageZip([{ path: "data/dump.txt.gz", data: gzBytes }], "page");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("bundle.zip", zipWithNestedGz, "application/zip"), botId, store),
      "PII_BLOCKED",
    );

    const innerZip = createPageZip([{ path: "secret.txt", data: secretPayload }], "inner");
    const outerZip = createPageZip([{ path: "nested/inner.zip", data: innerZip }], "outer");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("outer.zip", outerZip, "application/zip"), botId, store),
      "PII_BLOCKED",
    );

    const zipWithSecretFilename = createPageZip(
      [{ path: "users/alice@example.com/readme.txt", data: new TextEncoder().encode("hello") }],
      "page",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("names.zip", zipWithSecretFilename, "application/zip"), botId, store),
      "PII_BLOCKED",
    );
  });

  it("fails closed with PII_ARCHIVE_UNSCANNABLE on encrypted, corrupt, over-nested, or zip-bomb archives", async () => {
    const store = createStore();

    // 1. Encrypted ZIP (general purpose bit 0 = 0x0001 in CD and local header).
    const encryptedZip = Buffer.from(createPageZip([{ path: "index.html", data: new TextEncoder().encode("hello") }], "page"));
    encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(6) | 0x0001, 6);
    const cdSigPos = encryptedZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(cdSigPos + 8) | 0x0001, cdSigPos + 8);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("locked.zip", encryptedZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 2. Corrupt ZIP (valid magic, truncated/garbage body).
    const corruptZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xff, 0xff]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("corrupt.zip", corruptZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 3. Zip bomb exceeding ARCHIVE_MAX_ENTRY_BYTES (20 MiB) from a tiny compressed payload.
    const bombZip = createPageZip([{ path: "bomb.txt", data: Buffer.alloc(ARCHIVE_MAX_ENTRY_BYTES + 1024, 0x41) }], "bomb");
    expect(bombZip.byteLength).toBeLessThan(100_000);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("bomb.zip", bombZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 4. Nesting depth > 2 (outer zip -> zip 1 -> zip 2 -> gz 3).
    const level3 = gzipSync(Buffer.from("clean text"));
    const level2 = createPageZip([{ path: "l3.txt.gz", data: level3 }], "l2");
    const level1 = createPageZip([{ path: "l2.zip", data: level2 }], "l1");
    const level0 = createPageZip([{ path: "l1.zip", data: level1 }], "l0");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("deep.zip", level0, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 5. Cumulative entry count across nested ZIPs exceeding 512 (each layer individually < 512).
    const innerFiles = Array.from({ length: 60 }, (_, idx) => ({
      path: `f_${idx}.txt`,
      data: new TextEncoder().encode("ok"),
    }));
    const inner60 = createPageZip(innerFiles, "inner");
    const outerNestedEntries = createPageZip(
      Array.from({ length: 10 }, (_, idx) => ({ path: `part_${idx}.zip`, data: inner60 })),
      "outer",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("many-nested.zip", outerNestedEntries, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 6. Local vs Central Directory compression method mismatch fails closed.
    const mismatchedMethodZip = buildSingleEntryZip({
      name: "clean.txt",
      payload: Buffer.from("clean"),
      method: 0,
      localMethod: 8,
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("mismatch.zip", mismatchedMethodZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
  });

  it("scans raw archive container headers and slack bytes (ZIP extra/slack, GZIP FNAME/FCOMMENT) with PII_BLOCKED", async () => {
    const store = createStore();
    const cleanPayload = Buffer.from("clean content");

    const zipWithExtra = buildSingleEntryZip({
      name: "clean.txt",
      payload: cleanPayload,
      localExtra: Buffer.from("owner ceo@secret-extra.example", "utf8"),
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("extra.zip", zipWithExtra, "application/zip"), botId, store),
      "PII_BLOCKED",
    );

    const zipWithSlack = buildSingleEntryZip({
      name: "clean.txt",
      payload: cleanPayload,
      slack: Buffer.from("hidden slack@secret-gap.example bytes", "utf8"),
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("slack.zip", zipWithSlack, "application/zip"), botId, store),
      "PII_BLOCKED",
    );

    const gzWithFname = buildGzipWithHeaderFields(cleanPayload, { fname: "fname@secret-gz.example" });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("hdr-name.gz", gzWithFname, "application/gzip"), botId, store),
      "PII_BLOCKED",
    );

    const gzWithComment = buildGzipWithHeaderFields(cleanPayload, { fcomment: "contact comment@secret-gz.example" });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("hdr-comment.gz", gzWithComment, "application/gzip"), botId, store),
      "PII_BLOCKED",
    );
  });

  it("allows valid 0-byte archive entries when byte quota is exactly exhausted without Node 22 ERR_OUT_OF_RANGE, while rejecting 1-byte overflow", async () => {
    const noopCallbacks = {
      assertBudget: () => {},
      scanText: async () => {},
      scanBytes: async () => {},
    };
    const exactQuota = 50 * 1024 * 1024;
    const emptyDeflateZip = buildSingleEntryZip({ name: "empty.txt", payload: Buffer.alloc(0), method: 8 });
    const emptyGz = gzipSync(Buffer.alloc(0));
    const oneByteGz = gzipSync(Buffer.from("x"));

    await expect(
      scanArchiveBytes(emptyDeflateZip, "zip", "empty.zip", 0, { totalBytes: exactQuota, totalEntries: 0 }, noopCallbacks),
    ).resolves.toBeUndefined();
    await expect(
      scanArchiveBytes(emptyGz, "gzip", "empty.gz", 0, { totalBytes: exactQuota, totalEntries: 0 }, noopCallbacks),
    ).resolves.toBeUndefined();
    await expectPiiErrorCode(
      scanArchiveBytes(oneByteGz, "gzip", "one.gz", 0, { totalBytes: exactQuota, totalEntries: 0 }, noopCallbacks),
      "PII_ARCHIVE_UNSCANNABLE",
    );
  });

  it("allows clean createPageZip and clean .gz, and does not block encrypted/corrupt archives when all PII rules are disabled", async () => {
    const store = createStore();
    const cleanHtml = "<!doctype html><html><body><h1>Quarterly Release Notes</h1><p>All green.</p></body></html>".repeat(10);
    const cleanZip = createPageZip([{ path: "index.html", data: new TextEncoder().encode(cleanHtml) }], "page");
    const cleanGz = gzipSync(Buffer.from("clean summary text\n".repeat(10)));

    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("page.zip", cleanZip, "application/zip"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("summary.txt.gz", cleanGz, "application/gzip"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    await disableAllFilters(store, botId);
    const corruptZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xff, 0xff]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("corrupt.zip", corruptZip, "application/zip"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
  });

  it("blocks non-PK-prefixed preamble ZIPs and filename* archive uploads even when filename has a text extension", async () => {
    const store = createStore();
    const secret = Buffer.from("repeated padding for deflate compression ".repeat(20) + "ceo@preamble-secret.example");

    // (a1) Raw "JUNK" + DEFLATE ZIP uploaded as payload.bin / application/octet-stream fails closed locally.
    const rawZip = createPageZip([{ path: "index.html", data: secret }], "page");
    const junkPrefixedZip = Buffer.concat([Buffer.from("JUNK"), rawZip]);
    expect(junkPrefixedZip.toString("latin1")).not.toContain("ceo@preamble-secret.example");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("payload.bin", junkPrefixedZip, "application/octet-stream"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // (a2) Offset-adjusted preamble DEFLATE ZIP uploaded as payload.bin / application/octet-stream is scanned and blocked with PII_BLOCKED.
    const sfxPiiZip = buildSingleEntryZip({
      name: "secret.txt",
      payload: secret,
      method: 8,
      preamble: Buffer.from("JUNK"),
    });
    expect(sfxPiiZip.toString("latin1")).not.toContain("ceo@preamble-secret.example");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("payload.bin", sfxPiiZip, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );

    // (b) Multipart with filename="note.txt"; filename*=UTF-8''secret.zip must NOT drop the archive extension on filename*.
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("note.txt", sfxPiiZip, "application/octet-stream", "; filename*=UTF-8''secret.zip"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    // Corrupt non-PK bytes declared as .zip ONLY via filename* still trigger archive fail-closed instead of being bypassed by filename="note.txt".
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("note.txt", Buffer.from("not-a-valid-zip-payload"), "application/octet-stream", "; filename*=UTF-8''secret.zip"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    // GZIP with filename="note.txt"; filename*=UTF-8''secret.txt.gz extracts inner text name and blocks PII.
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("note.txt", gzipSync(Buffer.concat([Buffer.from([0xff]), Buffer.from("leak@gz-star.example")])), "application/octet-stream", "; filename*=UTF-8''secret.txt.gz"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    // Raw text secret when filename="note.txt"; filename*=UTF-8''blob.bin is still decoded as text and blocked.
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("note.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("leak@text-fallback.example")]), "application/octet-stream", "; filename*=UTF-8''blob.bin"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
  });

  it("allows clean English/Chinese .docx archives with Word XML RSIDs, floats, and prose while blocking embedded secrets", async () => {
    const store = createStore();
    const contentTypes = '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>';
    const docXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">',
      '  <w:body>',
      '    <w:p w14:paraId="A1234563" w:rsidR="00A12345"><w:r><w:t>This describes the basic framework. We follow basic principles and Basic Information guidelines.</w:t></w:r></w:p>',
      '    <w:p w14:paraId="B2345678" w:rsidR="D0123456"><w:r><w:t>Bearer authentication overview, municipal bearer instruments, and Kubernetes CNI container networking.</w:t></w:r></w:p>',
      '    <w:p><w:r><w:t>In 20240118 a release shipped with hero@2x.avif, draft@2.docx, pi 3.14159265358, metric 0.4111111111111111, delta +49.1234%, and SVG 313.597 1133.</w:t></w:r></w:p>',
      '    <w:p><w:r><w:t>中文说明：系统架构遵循基础原则，表格单元格 cell 2024-01-15 数值 0.15839201948，tokenizer: cl100k_base。</w:t></w:r></w:p>',
      '  </w:body>',
      '</w:document>',
    ].join("\n");
    const cleanDocx = createPageZip([
      { path: "[Content_Types].xml", data: new TextEncoder().encode(contentTypes) },
      { path: "word/document.xml", data: new TextEncoder().encode(docXml) },
    ], "docx");
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("architecture-notes.docx", cleanDocx, docxMime), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    const leakyDocXml = docXml.replace("basic principles", `Basic ${Buffer.from("abc:def").toString("base64")}`);
    const leakyDocx = createPageZip([
      { path: "[Content_Types].xml", data: new TextEncoder().encode(contentTypes) },
      { path: "word/document.xml", data: new TextEncoder().encode(leakyDocXml) },
    ], "docx");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("architecture-notes.docx", leakyDocx, docxMime), botId, store),
      "PII_BLOCKED",
    );
  });
});
