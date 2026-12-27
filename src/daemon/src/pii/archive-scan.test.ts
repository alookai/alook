import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { crc32, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { createPageZip } from "@alook/shared/page-zip";
import { detectArchiveKinds, scanArchiveBytes } from "./archive-scan.js";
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
  entryComment?: Buffer;
  archiveComment?: Buffer;
  slack?: Buffer;
  preamble?: Buffer;
}): Buffer {
  const method = opts.method ?? 0;
  const localMethod = opts.localMethod ?? method;
  const nameBytes = Buffer.from(opts.name, "utf8");
  const localExtra = opts.localExtra ?? Buffer.alloc(0);
  const cdExtra = opts.cdExtra ?? Buffer.alloc(0);
  const entryComment = opts.entryComment ?? Buffer.alloc(0);
  const archiveComment = opts.archiveComment ?? Buffer.alloc(0);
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
  centralHeader.writeUInt16LE(entryComment.byteLength, 32);
  centralHeader.writeUInt32LE(preamble.byteLength, 42);

  const cdOffset = preamble.byteLength + localHeader.byteLength + nameBytes.byteLength + localExtra.byteLength + compressed.byteLength + slack.byteLength;
  const cdSize = centralHeader.byteLength + nameBytes.byteLength + cdExtra.byteLength + entryComment.byteLength;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(archiveComment.byteLength, 20);
  return Buffer.concat([
    preamble, localHeader, nameBytes, localExtra, compressed, slack,
    centralHeader, nameBytes, cdExtra, entryComment, eocd, archiveComment,
  ]);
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
      "PII_ARCHIVE_UNSCANNABLE",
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

    // (a1) Raw "JUNK" + DEFLATE ZIP uploaded as payload.bin / application/octet-stream is decoded with preamble adjustment and blocked PII_BLOCKED.
    const rawZip = createPageZip([{ path: "index.html", data: secret }], "page");
    const junkPrefixedZip = Buffer.concat([Buffer.from("JUNK"), rawZip]);
    expect(junkPrefixedZip.toString("latin1")).not.toContain("ceo@preamble-secret.example");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("payload.bin", junkPrefixedZip, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );

    // (a1b) 4-byte preamble + valid DEFLATE ZIP + trailing 0x00 garbage byte on .dat is detected, adjusted, and blocked PII_BLOCKED.
    const preambleAndTrailingZip = Buffer.concat([Buffer.from("JUNK"), rawZip, Buffer.from([0x00])]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("payload.dat", preambleAndTrailingZip, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );
    const cleanPreambleAndTrailingZip = Buffer.concat([
      Buffer.from("JUNK"),
      createPageZip([{ path: "index.html", data: Buffer.from("<h1>All clear</h1>".repeat(10)) }], "page"),
      Buffer.from([0x00, 0x01, 0x02]),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("clean.dat", cleanPreambleAndTrailingZip, "application/octet-stream"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // (a1c) Concatenated polyglot ZIPs (PII ZIP/PDF prepended or appended around a clean ZIP) must recursively scan preamble & trailing bytes
    const cleanZip = createPageZip([{ path: "index.html", data: Buffer.from("<h1>Clean</h1>".repeat(10)) }], "page");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("polyglot.zip", Buffer.concat([rawZip, cleanZip]), "application/zip"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    const flatedPdfSecret = deflateSync(Buffer.from("BT (leak@polyglot-pdf.example) Tj ET", "utf8"));
    const polyglotPdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Filter /FlateDecode /Length ${flatedPdfSecret.length} >>\nstream\n`, "latin1"),
      flatedPdfSecret,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("pdf-then-zip.zip", Buffer.concat([polyglotPdf, cleanZip]), "application/zip"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("zip-then-pdf.zip", Buffer.concat([cleanZip, polyglotPdf]), "application/zip"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    // (a1d) 22B empty EOCD appended to PII ZIP (totalEntries === 0, baseOffset === 0) and rebased-offset SFX prefix (baseOffset === 0, minActualLocalOffset > 0)
    const emptyEocd = Buffer.alloc(22);
    emptyEocd.writeUInt32LE(0x06054b50, 0);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("empty-eocd-tail.zip", Buffer.concat([rawZip, emptyEocd]), "application/zip"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    const rebasedSfxWithPiiPrefix = buildSingleEntryZip({
      name: "clean.txt",
      payload: Buffer.from("completely clean outer entry"),
      method: 8,
      preamble: Buffer.from(rawZip),
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("rebased-sfx.zip", rebasedSfxWithPiiPrefix, "application/zip"),
        botId,
        store,
      ),
      "PII_BLOCKED",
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

  it("fails closed on unsupported compressed containers (.bz2, .xz, .zst, .7z, .rar, .lz4) when PII is active", async () => {
    const store = createStore();
    const body = deflateSync(Buffer.from("leak@example.com"));
    const cases: Array<{ name: string; mime: string; payload: Buffer }> = [
      { name: "a.bz2", mime: "application/x-bzip2", payload: Buffer.concat([Buffer.from("BZh91AY&SY", "latin1"), body]) },
      { name: "a.xz", mime: "application/x-xz", payload: Buffer.concat([Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), body]) },
      { name: "a.zst", mime: "application/zstd", payload: Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), body]) },
      { name: "a.7z", mime: "application/x-7z-compressed", payload: Buffer.concat([Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), body]) },
      { name: "a.rar", mime: "application/vnd.rar", payload: Buffer.concat([Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01]), body]) },
      { name: "a.lz4", mime: "application/x-lz4", payload: Buffer.concat([Buffer.from([0x04, 0x22, 0x4d, 0x18]), body]) },
    ];
    for (const c of cases) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("blob.bin", c.payload, "application/octet-stream"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(c.name, Buffer.from("plain"), "application/octet-stream"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }

    await disableAllFilters(store, botId);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("a.zst", cases[2]!.payload, cases[2]!.mime), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
  });

  it("scans PDF FlateDecode streams, blocks PII and encrypted PDFs, and allows benign unencrypted PDFs", async () => {
    const store = createStore();
    const buildPdf = (streamText: string, extraDict = "") => {
      const flated = deflateSync(Buffer.from(streamText, "utf8"));
      return Buffer.concat([
        Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${flated.length} ${extraDict}>>\nstream\n`, "latin1"),
        flated,
        Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]);
    };

    // Benign unencrypted PDF passes cleanly
    const benignPdf = buildPdf("BT /F1 12 Tf (Quarterly architecture overview and release notes.) Tj ET");
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("notes.pdf", benignPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // FlateDecode PDF containing PII is blocked (including split TJ kerning arrays)
    const piiPdf = buildPdf("BT /F1 12 Tf (Contact: alice@secret-corp.example) Tj ET");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("statement.pdf", piiPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    const splitTjPdf = buildPdf("BT /F1 12 Tf [(alice) -10 (@secret-) 5 (corp.example)] TJ ET");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("split.pdf", splitTjPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // Encrypted PDF fails closed with PII_ARCHIVE_UNSCANNABLE
    const encryptedPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Encrypt 2 0 R >>\n%%EOF\n",
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("locked.pdf", encryptedPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // P1-1: % stream\n comment smuggling cannot bypass FlateDecode PII or /Encrypt
    const flatedPii = deflateSync(Buffer.from("BT (alice@smuggled.example) Tj ET", "utf8"));
    const commentSmuggledPii = Buffer.concat([
      Buffer.from(`%PDF-1.4\n% stream\n1 0 obj\n<< /Filter /FlateDecode /Length ${flatedPii.length} >>\nstream \n`, "latin1"),
      flatedPii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("smuggle.pdf", commentSmuggledPii, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    const commentSmuggledEncrypt = Buffer.from(
      "%PDF-1.4\n% stream\ntrailer << /Encrypt 2 0 R >>\n% endstream\n%%EOF\n",
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("smuggle-enc.pdf", commentSmuggledEncrypt, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // P1-1: PDF #XX hex-name encoding cannot bypass /Encrypt or /FlateDecode
    const hexEncryptPdf = Buffer.from("%PDF-1.4\ntrailer << /#45ncrypt 2 0 R >>\n%%EOF\n", "latin1");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("hex-enc.pdf", hexEncryptPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const hexFlatePdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /#46ilter /#46lateDecode /#4cength ${flatedPii.length} >>\nstream\n`, "latin1"),
      flatedPii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("hex-flate.pdf", hexFlatePdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // P1-1: Unsupported non-image compression filters fail closed
    for (const filterExpr of ["/ASCII85Decode", "/LZWDecode", "/RunLengthDecode", "/ASCIIHexDecode", "[/ASCII85Decode /FlateDecode]"]) {
      const unsupportedPdf = Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Filter ${filterExpr} /Length 8 >>\nstream\nABCDEFGH\nendstream\nendobj\n%%EOF\n`,
        "latin1",
      );
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("filter.pdf", unsupportedPdf, "application/pdf"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }

    // P1-1 false-positive guard 1: benign .md/.ts/.diff mentioning %PDF-, stream\n, and /Encrypt passes cleanly
    const benignDoc = Buffer.from(
      "# Notes\nWe inspect %PDF-1.4 files for /Encrypt and stream\nendstream markers.\n",
      "utf8",
    );
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("notes.md", benignDoc, "text/markdown"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // P1-1 false-positive guard 2: benign PDF with /FlateDecode text followed closely by /DCTDecode JPEG image passes cleanly
    const flatedBenign = deflateSync(Buffer.from("BT (Release summary) Tj ET", "utf8"));
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const imagePdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${flatedBenign.length} >>\nstream\n`, "latin1"),
      flatedBenign,
      Buffer.from(`\nendstream\nendobj\n2 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`, "latin1"),
      jpegBytes,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("with-photo.pdf", imagePdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // P2-1: Uncompressed PDF hex strings (<...>), octal escapes (\ddd), and line continuations are decoded and blocked
    const hexEmail = Buffer.from("alice@hex-stream.example", "latin1").toString("hex");
    const uncompressedHexPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Length ${hexEmail.length + 12} >>\nstream\nBT <${hexEmail}> Tj ET\nendstream\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("hex-str.pdf", uncompressedHexPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    const octalContinuePdf = buildPdf("BT (\\141lice@octal-\\\ncont.example) Tj ET");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("octal.pdf", octalContinuePdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // P0-1 + P2-1: Unclosed '<' in FlateDecode stream is strictly O(N) (<100ms for 200 KiB) and '<<' is skipped cleanly
    const dosStream = deflateSync(Buffer.from("< ".repeat(100_000), "latin1"));
    const dosPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${dosStream.length} >>\nstream\n`, "latin1"),
      dosStream,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const t0 = performance.now();
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("unclosed-lt.pdf", dosPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    expect(performance.now() - t0).toBeLessThan(200);

    // P1-1: Dictionary /Filter & /Length shadowing and >64 KiB truncation bypasses cannot fail open
    const flatedShadowPii = deflateSync(Buffer.from("BT (alice@shadow-bypass.example) Tj ET", "utf8"));
    const wrapFlate = (dictBody: string) => Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< ${dictBody} >>\nstream\n`, "latin1"),
      flatedShadowPii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    // 1. Literal string shadowing (/Info (/Filter /DCTDecode))
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("lit-shadow.pdf", wrapFlate(`/Info (/Filter /DCTDecode) /Filter /FlateDecode /Length ${flatedShadowPii.length}`), "application/pdf"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    // 2. Nested dictionary shadowing (/Meta << /Filter /DCTDecode >>)
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("nest-shadow.pdf", wrapFlate(`/Meta << /Filter /DCTDecode >> /Filter /FlateDecode /Length ${flatedShadowPii.length}`), "application/pdf"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    // 3. Name #2f injection (/X#2fFilter /DCTDecode)
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("hex-slash.pdf", wrapFlate(`/X#2fFilter /DCTDecode /Filter /FlateDecode /Length ${flatedShadowPii.length}`), "application/pdf"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );
    // 4. >64 KiB dictionary padding (both literal string and multi-key dict) fails closed
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("pad-lit.pdf", wrapFlate(`/Pad (${"A".repeat(66_000)}) /Filter /FlateDecode /Length ${flatedShadowPii.length}`), "application/pdf"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("pad-keys.pdf", wrapFlate(`${"/K 1 ".repeat(14_000)}/Filter /FlateDecode /Length ${flatedShadowPii.length}`), "application/pdf"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    // 5. /Length shadowing via literal string (/Info (/Length 0) /Length realLen)
    const hexShadowEmail = Buffer.from("alice@len-shadow.example", "latin1").toString("hex");
    const lenShadowBody = `% endstream\nBT <${hexShadowEmail}> Tj ET`;
    const lenShadowPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Info (/Length 0) /Length ${lenShadowBody.length} >>\nstream\n${lenShadowBody}\nendstream\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("len-shadow.pdf", lenShadowPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    // 6. Duplicate /Filter, duplicate /Length, indirect /Filter, or malformed dict fail closed
    for (const badDict of [
      `/Filter /DCTDecode /Filter /FlateDecode /Length ${flatedShadowPii.length}`,
      `/Length 0 /Length ${flatedShadowPii.length} /Filter /FlateDecode`,
      `/Filter 9 0 R /Length ${flatedShadowPii.length}`,
      `/Filter [/FlateDecode 9 0 R] /Length ${flatedShadowPii.length}`,
    ]) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(
          makeMultipartRequest("bad-dict.pdf", wrapFlate(badDict), "application/pdf"),
          botId,
          store,
        ),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }

    // P1-2: Dead-zone unclosed '(' or '<<' (and wrapped closed '(' / '<<') fail closed instead of desyncing
    for (const prefix of ["(\n", "<<\n"]) {
      const desyncFlate = Buffer.concat([
        Buffer.from(`%PDF-1.4\n${prefix}1 0 obj\n<< /Filter /FlateDecode /Length ${flatedShadowPii.length} >>\nstream\n`, "latin1"),
        flatedShadowPii,
        Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]);
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("desync-flate.pdf", desyncFlate, "application/pdf"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
      const desyncEncrypt = Buffer.from(`%PDF-1.4\n${prefix}trailer << /Encrypt 2 0 R >>\n%%EOF\n`, "latin1");
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("desync-enc.pdf", desyncEncrypt, "application/pdf"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }
    const closedParenSmuggle = Buffer.concat([
      Buffer.from(`%PDF-1.4\n(\n1 0 obj\n<< /Filter /FlateDecode /Length ${flatedShadowPii.length} >>\nstream\n`, "latin1"),
      flatedShadowPii,
      Buffer.from("\nendstream\nendobj\n)\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("closed-paren.pdf", closedParenSmuggle, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // P1-1/P1-2 (R3): Benign dictionary metadata strings containing '1 0 obj', 'endstream', or 'trailer' pass cleanly,
    // while dead-zone '(' smuggle payloads (xref/trailer << /Encrypt >>, comment-split 1%\n0%\nobj, and << /X (...) >>) fail closed
    const benignMetaPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.4\n1 0 obj\n<< /Title (Report on 1 0 obj) /Subject (Handling endstream markers) /Note (Hello\ntrailer notes) >>\nendobj\n`
        + `2 0 obj\n<< /Filter /FlateDecode /Length ${flatedBenign.length} >>\nstream\n`,
        "latin1",
      ),
      flatedBenign,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("benign-meta.pdf", benignMetaPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    for (const deadZoneSmuggle of [
      Buffer.from("%PDF-1.4\n(xref 0 1 0000000000 65535 f trailer << /Encrypt 2 0 R >>)\n%%EOF\n", "latin1"),
      Buffer.concat([
        Buffer.from(`%PDF-1.4\n(1%\n0%\nobj\n<< /Filter /FlateDecode /Length ${flatedShadowPii.length} >>\nstream\n`, "latin1"),
        flatedShadowPii,
        Buffer.from(")\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]),
      Buffer.from("%PDF-1.4\n<< /X (xref 0 1 trailer << /Encrypt 2 0 R >>) >>\n%%EOF\n", "latin1"),
    ]) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("deadzone.pdf", deadZoneSmuggle, "application/pdf"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }

    // P1-3 (R3): Indirect /Length 5 0 R and /Length +N do not truncate uncompressed streams at '% endstream'
    const indirectEndstreamPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Length 5 0 R >>\nstream\n${lenShadowBody}\nendstream\nendobj\n5 0 obj\n${lenShadowBody.length}\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("indirect-endstream.pdf", indirectEndstreamPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    const plusLenPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Length +${lenShadowBody.length} >>\nstream\n${lenShadowBody}\nendstream\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("plus-len.pdf", plusLenPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // P2-1 (R3): /DCTDecode and /JPXDecode streams with non-image payloads (e.g. wrapped PDF objects) fail closed
    const fakeDctPayload = Buffer.concat([
      Buffer.from(`2 0 obj << /Filter /FlateDecode /Length ${flatedShadowPii.length} >> stream\n`, "latin1"),
      flatedShadowPii,
      Buffer.from("\nendstream endobj", "latin1"),
    ]);
    const fakeDctPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /DCTDecode /Length ${fakeDctPayload.length} >>\nstream\n`, "latin1"),
      fakeDctPayload,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("fake-dct.pdf", fakeDctPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const fakeJpxPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Filter /JPXDecode /Length 8 >>\nstream\nNOTAJ2K!\nendstream\nendobj\n%%EOF\n",
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("fake-jpx.pdf", fakeJpxPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const validJpxPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\n1 0 obj\n<< /Filter /JPXDecode /Length 8 >>\nstream\n", "latin1"),
      Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20]),
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("valid-jpx.pdf", validJpxPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // R4 closeout (P0-1, P1-1, P1-2, P1-3, P2-1):
    // P0-1: Single-line "endstream %" without newline is strictly O(N) (<100ms for 200 KiB)
    const endstreamDosBody = "endstream % ".repeat(17_000);
    const endstreamDosPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Length 5 0 R >>\nstream\n${endstreamDosBody}\nendstream\nendobj\n5 0 obj\n${endstreamDosBody.length}\nendobj\n%%EOF\n`,
      "latin1",
    );
    const tEndstream = performance.now();
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("endstream-dos.pdf", endstreamDosPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    expect(performance.now() - tEndstream).toBeLessThan(200);

    // P1-1: Single-line '% ' comment smuggling of objects/XRef/Encrypt fails closed
    for (const commentSmuggle of [
      Buffer.concat([
        Buffer.from(`%PDF-1.4\n% 2 0 obj << /Filter /FlateDecode /Length ${flatedShadowPii.length} >> stream\n`, "latin1"),
        flatedShadowPii,
        Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]),
      Buffer.from("%PDF-1.5\n% 9 0 obj << /Type /XRef /Encrypt 2 0 R >>\n%%EOF\n", "latin1"),
    ]) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("comment-smuggle.pdf", commentSmuggle, "application/pdf"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }

    // P1-2: Embedded '% endstream endobj' inside indirect-/Length stream fails closed when orphan endstream hits top-level
    const embeddedEndobjPdf = Buffer.from(
      `%PDF-1.4\n1 0 obj\n<< /Length 5 0 R >>\nstream\n% endstream endobj\nBT <${hexShadowEmail}> Tj ET\nendstream\nendobj\n5 0 obj\n99\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("embedded-endobj.pdf", embeddedEndobjPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // P1-3: Polyglot image streams (FF D8 prefix on /DCTDecode, or /JBIG2Decode / /CCITTFaxDecode) wrapping PDF objects fail closed
    const polyglotDctPayload = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0x0a]),
      fakeDctPayload,
    ]);
    const polyglotDctPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /DCTDecode /Length ${polyglotDctPayload.length} >>\nstream\n`, "latin1"),
      polyglotDctPayload,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("polyglot-dct.pdf", polyglotDctPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const polyglotJbigPayload = Buffer.from("2 0 obj << /Filter /FlateDecode >> stream\nABC", "latin1");
    const polyglotJbigPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /JBIG2Decode /Length ${polyglotJbigPayload.length} >>\nstream\n`, "latin1"),
      polyglotJbigPayload,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("polyglot-jbig2.pdf", polyglotJbigPdf, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // P2-1: Benign top-level indirect string objects with '/' (URLs, dates) pass cleanly
    const benignUrlObjPdf = Buffer.from(
      "%PDF-1.4\n5 0 obj\n(https://example.com/docs/2026/12/23)\nendobj\n%%EOF\n",
      "latin1",
    );
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("url-obj.pdf", benignUrlObjPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // Valid real-world PDF features: indirect /Length 5 0 R, /Resources 4 0 R, hex /ID <4142>, empty hex <>, and << /MCID 0 >>
    const markedBenign = deflateSync(Buffer.from("/P << /MCID 0 >> BDC BT (Benign report) Tj ET EMC", "utf8"));
    const indirectLenPdf = Buffer.concat([
      Buffer.from(
        "%PDF-1.4\n1 0 obj\n<< /Filter [/FlateDecode] /DecodeParms [<< /Predictor 1 /Hex <4142> >>] /Resources 4 0 R /Count 1 /ID <4142> /Length 5 0 R /EmptyHex <>>>\nstream\n",
        "latin1",
      ),
      markedBenign,
      Buffer.from(`\nendstream\nendobj\n5 0 obj\n${markedBenign.length}\nendobj\n%%EOF\n`, "latin1"),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("real-world.pdf", indirectLenPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // Additional PDF parser coverage: UTF-16BE BOM hex string, literal escapes (\r\n, \n, nested parens), raw deflate,
    // BOM-prefixed %PDF-1.7, /Filter /Crypt, corrupt FlateDecode, orphan stream, unclosed dict before endobj & malformed dicts
    const utf16BeEmail = "FEFF" + Array.from("alice@utf16.example").map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("");
    const utf16Pdf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf, 0x20]),
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${utf16BeEmail.length + 12} >>\nstream\nBT <${utf16BeEmail}> Tj ET\nendstream\nendobj\n%%EOF\n`, "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("utf16.bin", utf16Pdf, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );
    const rawDeflatePii = deflateRawSync(Buffer.from("BT % comment\n((note) alice@raw-\\\r\ndeflate.example\\n\n) Tj ET", "latin1"));
    const rawDeflatePdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /Fl /Length ${rawDeflatePii.length} >>\nstream\r\n`, "latin1"),
      rawDeflatePii,
      Buffer.from("\r\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("raw.pdf", rawDeflatePdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    for (const invalidPdf of [
      "%PDF-1.4\n1 0 obj\n<< /Filter /Crypt /Length 4 >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length 4 >>\nstream\nXXXX\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /Filter [] /Length 4 >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< 123 /Filter /FlateDecode >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /A << 123 >> /Filter /FlateDecode >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /A [1 2 >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /A <4142 >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /A <ZZ> >>\nstream\nABCD\nendstream\nendobj\n",
      `%PDF-1.4\n1 0 obj\n<< /A ${"[".repeat(18)}${"]".repeat(18)} >>\nstream\nABCD\nendstream\nendobj\n`,
      "%PDF-1.4\n1 0 obj\n<< /A >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /A ] >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /Filter [/FlateDecode >>\nstream\nABCD\nendstream\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode\nendobj\n",
      "%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode\n%%EOF\n",
      "%PDF-1.4\nstream\nABCD\nendstream\n",
      "%PDF-1.4\n1 0 obj\n<< /Length 4 >>\nstream\nABCD\n",
    ]) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest("bad.pdf", Buffer.from(invalidPdf, "latin1"), "application/pdf"), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }
    // MIME-based detection for unsupported archives and PDFs + non-numeric /Length + empty hex <> + PDF quota limits
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("blob.bin", Buffer.from("plain"), "application/x-bzip2"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const mimePdf = Buffer.from("1 0 obj\n<< /Length null >>\nstream\nBT <> Tj ET\nendstream\nendobj\n", "latin1");
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("blob.bin", mimePdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    const delimLenPdf = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length (0) >>\nstream\nBT (ok) Tj ET\nendstream\nendobj\n", "latin1");
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("delim-len.pdf", delimLenPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    const noopCb = { assertBudget: () => {}, scanText: async () => {}, scanBytes: async () => {} };
    await expectPiiErrorCode(
      scanArchiveBytes(benignPdf, "pdf", "many.pdf", 0, { totalBytes: 0, totalEntries: 512 }, noopCb),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    await expectPiiErrorCode(
      scanArchiveBytes(benignPdf, "pdf", "full.pdf", 0, { totalBytes: 50 * 1024 * 1024, totalEntries: 0 }, noopCb),
      "PII_ARCHIVE_UNSCANNABLE",
    );
  });

  it("blocks PDF /DecodeParms PNG/TIFF predictors, indirect /DecodeParms, and 1024-byte preamble PDFs without breaking .md/.ts prose", async () => {
    const store = createStore();
    const cols = 16;
    const padToRows = (text: string): Buffer => {
      const raw = Buffer.from(text, "latin1");
      const pad = (cols - (raw.length % cols)) % cols;
      return pad === 0 ? raw : Buffer.concat([raw, Buffer.alloc(pad, 0x20)]);
    };
    const encodePngPredictor = (plain: Buffer, rowFilters: readonly number[]): Buffer => {
      const rows = plain.length / cols;
      const out = Buffer.alloc(rows * (cols + 1));
      for (let r = 0; r < rows; r += 1) {
        const f = rowFilters[r % rowFilters.length]!;
        const sOff = r * cols;
        const dOff = r * (cols + 1);
        out[dOff] = f;
        for (let x = 0; x < cols; x += 1) {
          const cur = plain[sOff + x]!;
          const left = x > 0 ? plain[sOff + x - 1]! : 0;
          const up = r > 0 ? plain[sOff - cols + x]! : 0;
          const upLeft = r > 0 && x > 0 ? plain[sOff - cols + x - 1]! : 0;
          let pred = 0;
          if (f === 1) pred = left;
          else if (f === 2) pred = up;
          else if (f === 3) pred = (left + up) >> 1;
          else if (f === 4) {
            const p = left + up - upLeft;
            const pa = Math.abs(p - left);
            const pb = Math.abs(p - up);
            const pc = Math.abs(p - upLeft);
            pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          }
          out[dOff + 1 + x] = (cur - pred) & 0xff;
        }
      }
      return out;
    };
    const encodeTiff2 = (plain: Buffer): Buffer => {
      const out = Buffer.alloc(plain.length);
      for (let off = 0; off < plain.length; off += cols) {
        for (let x = 0; x < cols; x += 1) {
          out[off + x] = (plain[off + x]! - (x > 0 ? plain[off + x - 1]! : 0)) & 0xff;
        }
      }
      return out;
    };
    const buildPredPdf = (dictExtra: string, streamBytes: Buffer): Buffer =>
      Buffer.concat([
        Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Filter /FlateDecode ${dictExtra} /Length ${streamBytes.length} >>\nstream\n`, "latin1"),
        streamBytes,
        Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]);

    const secretPdfText = padToRows("BT (contact secret-pred@example.com for keys) Tj ET");
    const benignPdfText = padToRows("BT (Quarterly summary with no sensitive data) Tj ET");

    // 1. PNG Sub (11), Up (12), Average (13), Paeth (14), Optimum mixed (15), and TIFF Predictor 2 (/DP shorthand) all unfilter and block PII!
    for (const [label, dictExtra, encoded] of [
      ["png-sub", `/DecodeParms << /Predictor 11 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [1])],
      ["png-up", `/DecodeParms << /Predictor 12 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [2])],
      ["png-avg", `/DecodeParms << /Predictor 13 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [3])],
      ["png-paeth", `/DecodeParms << /Predictor 14 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [4])],
      ["png-opt", `/DecodeParms << /Predictor 15 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [0, 1, 2, 3, 4])],
      ["tiff-dp", `/DP << /Predictor 2 /Columns ${cols} >>`, encodeTiff2(secretPdfText)],
    ] as const) {
      const deflated = deflateSync(encoded);
      expect(encoded.toString("latin1"), label).not.toContain("secret-pred@example.com");
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(`${label}.pdf`, buildPredPdf(dictExtra, deflated), "application/pdf"), botId, store),
        "PII_BLOCKED",
      );
    }

    // Benign PNG Sub predicted PDF passes cleanly (no false positives on Chrome/macOS PDFs)
    const benignSub = deflateSync(encodePngPredictor(benignPdfText, [1]));
    await expect(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("chrome-benign.pdf", buildPredPdf(`/DecodeParms << /Predictor 11 /Columns ${cols} >>`, benignSub), "application/pdf"),
        botId,
        store,
      ),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // Indirect /DecodeParms, unsupported /Predictor, out-of-bounds /BitsPerComponent, or duplicate /DecodeParms fail closed PII_ARCHIVE_UNSCANNABLE
    for (const badParms of [
      "/DecodeParms 9 0 R",
      `/DecodeParms << /Predictor 99 /Columns ${cols} >>`,
      `/DecodeParms << /Predictor 11 /BitsPerComponent 4 /Columns ${cols} >>`,
      `/DecodeParms << /Predictor 1 >> /DP << /Predictor 11 /Columns ${cols} >>`,
    ]) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(
          makeMultipartRequest("bad-dp.pdf", buildPredPdf(badParms, benignSub), "application/pdf"),
          botId,
          store,
        ),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }

    // 2. 4-byte non-whitespace preamble before %PDF-1.7 on .dat (binary AND ASCII preamble) catches deflated PII
    const flatedPreamblePii = deflateSync(Buffer.from("BT (owner@preamble-pdf.example) Tj ET", "utf8"));
    const corePdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Filter /FlateDecode /Length ${flatedPreamblePii.length} >>\nstream\n`, "latin1"),
      flatedPreamblePii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    for (const preamble of [Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.from("JUNK", "latin1")]) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(
          makeMultipartRequest("hidden.dat", Buffer.concat([preamble, corePdf]), "application/octet-stream"),
          botId,
          store,
        ),
        "PII_BLOCKED",
      );
    }

    // 2b. Full-buffer PDF preamble detection across text/plain, 4.1 KiB comment, ASCII85 (0 control bytes), and 65.5 KiB comment
    const comment4k = `% ${"A".repeat(4100)}\n`;
    const txtComment4kPdf = Buffer.concat([
      Buffer.from(`JUNK%PDF-1.7\n${comment4k}1 0 obj\n<< /Filter /FlateDecode /Length ${flatedPreamblePii.length} >>\nstream\n`, "latin1"),
      flatedPreamblePii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("notes.txt", txtComment4kPdf, "text/plain"), botId, store),
      "PII_BLOCKED",
    );
    const ascii85Pdf = Buffer.from(
      "JUNK%PDF-1.7\n1 0 obj\n<< /Filter [/ASCII85Decode /FlateDecode] /Length 12 >>\nstream\nGarbAgeAscii\nendstream\nendobj\n%%EOF\n",
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("notes.txt", ascii85Pdf, "text/plain"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const comment65k = `% ${"B".repeat(65_536)}\n`;
    const datComment65kPdf = Buffer.concat([
      Buffer.from(`JUNK%PDF-1.7\n${comment65k}1 0 obj\n<< /Filter /FlateDecode /Length ${flatedPreamblePii.length} >>\nstream\n`, "latin1"),
      flatedPreamblePii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("payload.dat", datComment65kPdf, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );
    // 2c. PDF obj headers using PDF %comments or delimiters before num (`1%c\n0%c\nobj`, `()1 0 obj`) still detect preamble PDFs
    for (const [label, objHeader] of [
      ["comment-obj", "1%c\n0%c\nobj"],
      ["delim-obj", "()1 0 obj"],
    ] as const) {
      const trickyPdf = Buffer.concat([
        Buffer.from(`JUNK%PDF-1.7\n${objHeader}\n<< /Filter /FlateDecode /Length ${flatedPreamblePii.length} >>\nstream\n`, "latin1"),
        flatedPreamblePii,
        Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]);
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(`${label}.dat`, trickyPdf, "application/octet-stream"), botId, store),
        "PII_BLOCKED",
      );
    }

    // Plain-text .md and .ts files mentioning %PDF-1.7 + PDF tokens in prose MUST NOT trigger PDF fail-closed errors
    const tsProse = Buffer.from(
      'const sample = "%PDF-1.7\\n1 0 obj\\n<< /Filter /FlateDecode /Encrypt 2 0 R >>\\nstream\\nendstream\\n%%EOF";\n',
      "utf8",
    );
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("scanner.ts", tsProse, "application/typescript"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("guide.md", tsProse, "text/markdown"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
  });

  it("tightens GZIP magic to RFC 1952 for raw PDF pixels while failing closed on all corrupt/polyglot nested GZIP vectors", async () => {
    const store = createStore();
    const botId = "bot-pdf-gzip-fp";

    const makePdfWithFlateStream = (rawPayload: Buffer): Buffer => {
      const deflated = deflateSync(rawPayload);
      return Buffer.concat([
        Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode /Length ${deflated.length} >>\nstream\n`, "latin1"),
        deflated,
        Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
      ]);
    };

    // 1. Raw RGB image pixels starting with 0x1f 0x8b (non-0x08 CM) must NOT match RFC-1952 GZIP magic
    for (const [label, pixels] of [
      ["rgb-cm-00", Buffer.from([0x1f, 0x8b, 0x00, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])],
      ["rgb-cm-99", Buffer.from([0x1f, 0x8b, 0x99, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])],
    ] as const) {
      await expect(
        filterPiiAttachmentUploadRequest(
          makeMultipartRequest(`${label}.pdf`, makePdfWithFlateStream(pixels), "application/pdf"),
          botId,
          store,
        ),
      ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    }

    // 2. Real GZIP payload containing PII nested inside a PDF FlateDecode stream is decompressed and blocked
    const realGzipPii = gzipSync(Buffer.from("Contact alice@example.com inside nested gzip", "utf8"));
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("real-gz.pdf", makePdfWithFlateStream(realGzipPii), "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // 3. All 5 corrupt/trailing/truncated/polyglot nested GZIP vectors MUST fail closed with PII_ARCHIVE_UNSCANNABLE
    const gzWithTrailingByte = Buffer.concat([realGzipPii, Buffer.from("X")]);
    const gzBadCrc = Buffer.from(realGzipPii);
    gzBadCrc[gzBadCrc.length - 8] = (gzBadCrc[gzBadCrc.length - 8]! ^ 0xff) & 0xff;
    const gzTruncated = realGzipPii.subarray(0, realGzipPii.length - 1);
    const cleanZip = Buffer.from(createPageZip([{ path: "ok.txt", data: new TextEncoder().encode("clean") }]));

    const failClosedVectors: readonly (readonly [string, Buffer, string])[] = [
      ["pdf-stream-gz+X.pdf", makePdfWithFlateStream(gzWithTrailingByte), "application/pdf"],
      ["pdf-stream-gz-badCrc.pdf", makePdfWithFlateStream(gzBadCrc), "application/pdf"],
      ["pdf-stream-gz-trunc.pdf", makePdfWithFlateStream(gzTruncated), "application/pdf"],
      ["zip-slack-gz+X.zip", Buffer.concat([cleanZip, gzWithTrailingByte]), "application/zip"],
      ["tgz-nested-gz+X.tgz", gzipSync(gzWithTrailingByte), "application/gzip"],
    ];
    for (const [filename, payload, contentType] of failClosedVectors) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(filename, payload, contentType), botId, store),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }
  });

  it("blocks dual-EOCD, unreferenced gaps, and overlaps while allowing DD and nested stored ZIPs", async () => {
    const store = createStore();
    const makeLocal = (
      name: string,
      payload: Buffer,
      opts: { method?: 0 | 8; flags?: number; zeroLocalSizes?: boolean } = {},
    ) => {
      const method = opts.method ?? 0;
      const flags = opts.flags ?? 0;
      const nameBytes = Buffer.from(name, "utf8");
      const compressed = method === 8 ? deflateRawSync(payload) : payload;
      const crc = crc32(payload);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt32LE(opts.zeroLocalSizes ? 0 : crc, 14);
      local.writeUInt32LE(opts.zeroLocalSizes ? 0 : compressed.byteLength, 18);
      local.writeUInt32LE(opts.zeroLocalSizes ? 0 : payload.byteLength, 22);
      local.writeUInt16LE(nameBytes.byteLength, 26);
      return {
        record: Buffer.concat([local, nameBytes, compressed]),
        nameBytes,
        method,
        flags,
        crc,
        compressedLen: compressed.byteLength,
        uncompressedLen: payload.byteLength,
      };
    };
    const makeCd = (
      entry: ReturnType<typeof makeLocal>,
      localOffset: number,
    ) => {
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(entry.flags, 8);
      cd.writeUInt16LE(entry.method, 10);
      cd.writeUInt32LE(entry.crc, 16);
      cd.writeUInt32LE(entry.compressedLen, 20);
      cd.writeUInt32LE(entry.uncompressedLen, 24);
      cd.writeUInt16LE(entry.nameBytes.byteLength, 28);
      cd.writeUInt32LE(localOffset, 42);
      return Buffer.concat([cd, entry.nameBytes]);
    };
    const makeEocd = (count: number, cdSize: number, cdOffset: number, comment = Buffer.alloc(0)) => {
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(count, 8);
      eocd.writeUInt16LE(count, 10);
      eocd.writeUInt32LE(cdSize, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      eocd.writeUInt16LE(comment.byteLength, 20);
      return Buffer.concat([eocd, comment]);
    };

    // 1. Exact dual-EOCD differential ZIP: [clean @ 0] + [deflated secret @ A] + [secret CD @ B]
    //    + [clean CD @ C] + [EOCD #1 -> C, commentLen=23] + [EOCD #2 -> B, commentLen=0] + [0x20]
    const cleanEntry = makeLocal("page/index.html", Buffer.from("<h1>Clean page</h1>"), { method: 0 });
    const secretBody = Buffer.from(
      `${"<div>padding for raw deflate compression </div>\n".repeat(16)}<p>ceo@dual-eocd.example</p>`,
    );
    const secretEntry = makeLocal("page/index.html", secretBody, { method: 8 });
    const offsetA = cleanEntry.record.byteLength;
    const offsetB = offsetA + secretEntry.record.byteLength;
    const secretCd = makeCd(secretEntry, offsetA);
    const offsetC = offsetB + secretCd.byteLength;
    const cleanCd = makeCd(cleanEntry, 0);
    const eocd2 = makeEocd(1, secretCd.byteLength, offsetB);
    const eocd1 = makeEocd(1, cleanCd.byteLength, offsetC, Buffer.concat([eocd2, Buffer.from([0x20])]));
    const dualEocdZip = Buffer.concat([cleanEntry.record, secretEntry.record, secretCd, cleanCd, eocd1]);
    expect(dualEocdZip.toString("latin1")).not.toContain("ceo@dual-eocd.example");
    const scanZip = (name: string, bytes: Buffer) =>
      filterPiiAttachmentUploadRequest(makeMultipartRequest(name, bytes, "application/zip"), botId, store);

    await expectPiiErrorCode(scanZip("dual.zip", dualEocdZip), "PII_ARCHIVE_UNSCANNABLE");

    // 2. Single-EOCD ZIP with hidden deflated secret in unreferenced gap between local record and CD
    const gapBeforeCd = Buffer.concat([
      cleanEntry.record,
      secretEntry.record,
      cleanCd,
      makeEocd(1, cleanCd.byteLength, offsetB),
    ]);
    await expectPiiErrorCode(scanZip("gap-cd.zip", gapBeforeCd), "PII_ARCHIVE_UNSCANNABLE");

    // 3. Unreferenced gap between two local records, gap after CD, overlap, and EOCD signature in comment
    const secondClean = makeLocal("page/app.js", Buffer.from("console.log(1);"), { method: 0 });
    const gapBetweenLocals = Buffer.concat([
      cleanEntry.record,
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      secondClean.record,
      makeCd(cleanEntry, 0),
      makeCd(secondClean, cleanEntry.record.byteLength + 4),
      makeEocd(
        2,
        makeCd(cleanEntry, 0).byteLength + makeCd(secondClean, 0).byteLength,
        cleanEntry.record.byteLength + 4 + secondClean.record.byteLength,
      ),
    ]);
    await expectPiiErrorCode(scanZip("gap-mid.zip", gapBetweenLocals), "PII_ARCHIVE_UNSCANNABLE");

    const gapAfterCd = Buffer.concat([
      cleanEntry.record,
      cleanCd,
      Buffer.from("TAIL"),
      makeEocd(1, cleanCd.byteLength, cleanEntry.record.byteLength),
    ]);
    await expectPiiErrorCode(scanZip("gap-eocd.zip", gapAfterCd), "PII_ARCHIVE_UNSCANNABLE");

    const overlapCd = Buffer.concat([makeCd(cleanEntry, 0), makeCd(cleanEntry, 0)]);
    const overlappingZip = Buffer.concat([
      cleanEntry.record,
      overlapCd,
      makeEocd(2, overlapCd.byteLength, cleanEntry.record.byteLength),
    ]);
    await expectPiiErrorCode(scanZip("overlap.zip", overlappingZip), "PII_ARCHIVE_UNSCANNABLE");

    const commentSigZip = Buffer.concat([
      cleanEntry.record,
      cleanCd,
      makeEocd(1, cleanCd.byteLength, cleanEntry.record.byteLength, Buffer.from([0x50, 0x4b, 0x05, 0x06])),
    ]);
    await expectPiiErrorCode(scanZip("comment-sig.zip", commentSigZip), "PII_ARCHIVE_UNSCANNABLE");

    // 4. Legitimate data-descriptor (bit 3) ZIPs: 16B signed, 12B unsigned, 24B ZIP64 signed, 20B ZIP64 unsigned
    const buildDd = (
      kind: "sig16" | "raw12" | "sig24" | "raw20" | "bogus",
      crcVal: number,
      comp: number,
      uncomp: number,
    ) => {
      if (kind === "bogus") return Buffer.from("NOT_A_VALID_DD!!");
      const signed = kind === "sig16" || kind === "sig24";
      const is64 = kind === "sig24" || kind === "raw20";
      const b = Buffer.alloc((signed ? 4 : 0) + (is64 ? 20 : 12));
      const o = signed ? 4 : 0;
      if (signed) b.writeUInt32LE(0x08074b50, 0);
      b.writeUInt32LE(crcVal, o);
      if (is64) {
        b.writeBigUInt64LE(BigInt(comp), o + 4);
        b.writeBigUInt64LE(BigInt(uncomp), o + 12);
      } else {
        b.writeUInt32LE(comp, o + 4);
        b.writeUInt32LE(uncomp, o + 8);
      }
      return b;
    };
    const buildDataDescZip = (ddKind: "sig16" | "raw12" | "sig24" | "raw20" | "bogus") => {
      const dirEntry = makeLocal("page/", Buffer.alloc(0), { method: 0 });
      const fileEntry = makeLocal("page/index.html", Buffer.from("<h1>Streamed report</h1>".repeat(4)), {
        method: 8,
        flags: 0x0008,
        zeroLocalSizes: true,
      });
      const dd = buildDd(ddKind, fileEntry.crc, fileEntry.compressedLen, fileEntry.uncompressedLen);
      const fileOffset = dirEntry.record.byteLength;
      const cdOffset = fileOffset + fileEntry.record.byteLength + dd.byteLength;
      const cd = Buffer.concat([makeCd(dirEntry, 0), makeCd(fileEntry, fileOffset)]);
      return Buffer.concat([dirEntry.record, fileEntry.record, dd, cd, makeEocd(2, cd.byteLength, cdOffset)]);
    };
    for (const kind of ["sig16", "raw12", "sig24", "raw20"] as const) {
      await expect(
        filterPiiAttachmentUploadRequest(
          makeMultipartRequest(`stream-${kind}.zip`, buildDataDescZip(kind), "application/zip"),
          botId,
          store,
        ),
      ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
    }
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("stream-bogus.zip", buildDataDescZip("bogus"), "application/zip"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 5. Benign nested stored .zip inside a ZIP passes cleanly (its inner EOCD is before outer EOCD)
    const cleanInnerZip = Buffer.from(
      createPageZip([{ path: "hello.txt", data: new TextEncoder().encode("clean inner") }], "inner"),
    );
    const outerStoredEntry = makeLocal("assets/nested.zip", cleanInnerZip, { method: 0 });
    const outerStoredCd = makeCd(outerStoredEntry, 0);
    const outerStoredZip = Buffer.concat([
      outerStoredEntry.record,
      outerStoredCd,
      makeEocd(1, outerStoredCd.byteLength, outerStoredEntry.record.byteLength),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("nested-stored.zip", outerStoredZip, "application/zip"),
        botId,
        store,
      ),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });
  });

  it("blocks PDF+ZIP polyglots, unvalidated image filters, JPEG ZIP markers, and non-stream PDF strings", async () => {
    const store = createStore();
    const secretHtml = "<div>padding for deflate compression </div>\n".repeat(20) + "<p>polyglot@secret-zip.example</p>";
    const secretZip = Buffer.from(createPageZip([{ path: "index.html", data: new TextEncoder().encode(secretHtml) }], "page"));
    expect(secretZip.toString("latin1")).not.toContain("polyglot@secret-zip.example");

    const buildPdfStream = (filterExpr: string, streamBytes: Buffer): Buffer => Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Filter ${filterExpr} /Length ${streamBytes.length} >>\nstream\n`, "latin1"),
      streamBytes,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);

    // (a) PDF+ZIP polyglot with /Filter /CCITTFaxDecode + DEFLATE ZIP canary is blocked across .zip, .pdf, and .bin
    const ccittZipPolyglot = buildPdfStream("/CCITTFaxDecode", secretZip);
    for (const [name, mime] of [
      ["archive.zip", "application/zip"],
      ["report.pdf", "application/pdf"],
      ["blob.bin", "application/octet-stream"],
    ] as const) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(name, ccittZipPolyglot, mime), botId, store),
        "PII_BLOCKED",
      );
    }

    // Clean PDF + DEFLATE secret ZIP appended after %%EOF is blocked with PII_BLOCKED
    const cleanFlate = deflateSync(Buffer.from("BT (Quarterly summary) Tj ET", "utf8"));
    const cleanPdf = buildPdfStream("/FlateDecode", cleanFlate);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("report.pdf", Buffer.concat([cleanPdf, secretZip]), "application/pdf"),
        botId,
        store,
      ),
      "PII_BLOCKED",
    );

    // Clean PDF + clean ZIP (and clean PDF + empty EOCD) polyglots fail closed with PII_ARCHIVE_UNSCANNABLE
    const cleanZip = Buffer.from(createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>Clean</h1>") }], "page"));
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("polyglot-clean.pdf", Buffer.concat([cleanPdf, cleanZip]), "application/pdf"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const emptyEocd = Buffer.alloc(22);
    emptyEocd.writeUInt32LE(0x06054b50, 0);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("polyglot-empty-zip.pdf", Buffer.concat([cleanPdf, emptyEocd]), "application/pdf"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // Mismatched container filename/MIME (clean PDF declared as .zip, or clean ZIP declared as .pdf) fails closed
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("fake.zip", cleanPdf, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("fake.pdf", cleanZip, "application/pdf"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // Legitimate normal ZIP containing a stored (method 0) clean PDF still passes
    const zipWithStoredPdf = buildSingleEntryZip({ name: "docs/clean.pdf", payload: cleanPdf, method: 0 });
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("bundle.zip", zipWithStoredPdf, "application/zip"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // (b) /CCITTFaxDecode, /CCF, and /JBIG2Decode streams with raw PII fail closed with a clear image-filter reason
    const rawPiiBytes = Buffer.from("Contact alice@fax-stream.example immediately", "utf8");
    for (const filter of ["/CCITTFaxDecode", "/CCF", "/JBIG2Decode"]) {
      const faxReq = makeMultipartRequest("fax.pdf", buildPdfStream(filter, rawPiiBytes), "application/pdf");
      await expect(filterPiiAttachmentUploadRequest(faxReq, botId, store)).rejects.toMatchObject({
        code: "PII_ARCHIVE_UNSCANNABLE",
        message: expect.stringContaining(`unsupported PDF image filter (${filter})`),
      });
    }

    // /DCTDecode JPEG stream smuggling PK\x03\x04 or PK\x05\x06 fails closed with PII_ARCHIVE_UNSCANNABLE
    for (const sig of [Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from([0x50, 0x4b, 0x05, 0x06])]) {
      const jpegWithPk = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), sig, Buffer.from([0xff, 0xd9])]);
      const jpegPkReq = makeMultipartRequest("jpeg-pk.pdf", buildPdfStream("/DCTDecode", jpegWithPk), "application/pdf");
      await expectPiiErrorCode(filterPiiAttachmentUploadRequest(jpegPkReq, botId, store), "PII_ARCHIVE_UNSCANNABLE");
    }

    // (c) Non-stream PDF hex strings & literal strings in metadata/dicts/objects are decoded and blocked
    const hexCanary = Buffer.from("alice@hex-title.example", "latin1").toString("hex");
    const utf16Canary = "FEFF" + Array.from("alice@utf16-title.example")
      .map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0"))
      .join("");
    const utf8Canary = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("\u624b\u673a: 13812345678", "utf8"),
    ]).toString("hex");
    const utf16LitAuthor = Array.from("alice@utf16.example")
      .map((ch) => `\\000${ch}`)
      .join("");
    for (const [label, infoDict] of [
      ["hex-ascii", `<< /Title <${hexCanary}> >>`],
      ["hex-utf16be", `<< /Title <${utf16Canary}> >>`],
      ["hex-utf8-bom", `<< /Title <${utf8Canary}> >>`],
      ["lit-plain", "<< /Subject (Contact\r\nalice@lit-subject.example) >>"],
      ["lit-octal-cont", "<< /Subject (\\141lice@lit-\\\noctal.example\\n) >>"],
      ["lit-utf16be", `<< /Author (\\376\\377${utf16LitAuthor}) >>`],
    ] as const) {
      const metaPdf = Buffer.from(`%PDF-1.7\n1 0 obj\n${infoDict}\nendobj\n%%EOF\n`, "latin1");
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(`${label}.pdf`, metaPdf, "application/pdf"), botId, store),
        "PII_BLOCKED",
      );
    }
    const topLevelHexPdf = Buffer.from(`%PDF-1.7\n1 0 obj\n<${hexCanary}>\nendobj\n%%EOF\n`, "latin1");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("top-hex.pdf", topLevelHexPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // Bounded O(N) non-stream string flushing across >16 KiB of benign metadata still catches trailing canary quickly
    const buildMetaBlock = (offset: number) =>
      Array.from({ length: 220 }, (_, idx) => `/K${offset + idx} (Benign metadata value number ${offset + idx} for test)`).join("\n");
    const largeMetaPdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Title (Summary) >>\nendobj\n`
      + `2 0 obj\n<< ${buildMetaBlock(0)} >>\nendobj\n`
      + `3 0 obj\n<< ${buildMetaBlock(220)} /Author <${hexCanary}> >>\nendobj\n%%EOF\n`,
      "latin1",
    );
    const tMeta = performance.now();
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("large-meta.pdf", largeMetaPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    expect(performance.now() - tMeta).toBeLessThan(500);

    // Non-stream decoded text exceeding ARCHIVE_MAX_TOTAL_BYTES fails closed with PII_ARCHIVE_UNSCANNABLE
    const noopCb = { assertBudget: () => {}, scanText: async () => {}, scanBytes: async () => {} };
    await expectPiiErrorCode(
      scanArchiveBytes(
        Buffer.from("%PDF-1.7\n1 0 obj\n<< /Title (overflow) >>\nendobj\n%%EOF\n", "latin1"),
        "pdf",
        "overflow.pdf",
        0,
        { totalBytes: 50 * 1024 * 1024, totalEntries: 0 },
        noopCb,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // Chained image-only filters ([/DCTDecode /JPXDecode]) fail closed with PII_ARCHIVE_UNSCANNABLE
    const cleanJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(
        makeMultipartRequest("chained-img.pdf", buildPdfStream("[/DCTDecode /JPXDecode]", cleanJpeg), "application/pdf"),
        botId,
        store,
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // (d) Normal valid JPEG /DCTDecode PDF with realistic metadata (/CreationDate, /ID, /Title) passes cleanly
    const validJpegPdf = Buffer.concat([
      Buffer.from(
        "%PDF-1.7\n1 0 obj\n<< /Title (Quarterly Design Review) /CreationDate (D:20261226023915+08'00') >>\nendobj\n"
        + `2 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${cleanJpeg.length} >>\nstream\n`,
        "latin1",
      ),
      cleanJpeg,
      Buffer.from(
        "\nendstream\nendobj\ntrailer\n<< /ID [<a1b2c3d4e5f678901234567890abcdef> <a1b2c3d4e5f678901234567890abcdef>] >>\n%%EOF\n",
        "latin1",
      ),
    ]);
    await expect(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("photo-report.pdf", validJpegPdf, "application/pdf"), botId, store),
    ).resolves.toMatchObject({ kind: "buffered", triggeredFilters: [] });

    // R2 P0/P1-1: ZIP-first polyglots hiding %PDF-1.7 + /FlateDecode PII in ZIP metadata regions are blocked
    const flatedZipMetaPii = deflateSync(Buffer.from("BT (alice@zip-meta-pdf.example) Tj ET", "utf8"));
    const embeddedSecretPdf = buildPdfStream("/FlateDecode", flatedZipMetaPii);
    for (const [label, zipBytes] of [
      ["local-extra", buildSingleEntryZip({ name: "ok.txt", payload: Buffer.from("clean"), localExtra: embeddedSecretPdf })],
      ["cd-extra", buildSingleEntryZip({ name: "ok.txt", payload: Buffer.from("clean"), cdExtra: embeddedSecretPdf })],
      ["entry-comment", buildSingleEntryZip({ name: "ok.txt", payload: Buffer.from("clean"), entryComment: embeddedSecretPdf })],
      ["archive-comment", buildSingleEntryZip({ name: "ok.txt", payload: Buffer.from("clean"), archiveComment: embeddedSecretPdf })],
    ] as const) {
      await expectPiiErrorCode(
        filterPiiAttachmentUploadRequest(makeMultipartRequest(`${label}.zip`, zipBytes, "application/zip"), botId, store),
        "PII_BLOCKED",
      );
    }
    // Split ZIP-first polyglot: %PDF-1.7 header in localExtra + object body in stored entry fails closed
    const splitPdfBody = Buffer.concat([
      Buffer.from(`\n1 0 obj\n<< /Filter /FlateDecode /Length ${flatedZipMetaPii.length} >>\nstream\n`, "latin1"),
      flatedZipMetaPii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const splitZipMetaPdf = buildSingleEntryZip({
      name: "a.bin",
      payload: splitPdfBody,
      localExtra: Buffer.from("\x00\x00\x0a\x00%PDF-1.7\n%", "latin1"),
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("split-meta.zip", splitZipMetaPdf, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // R3 P0-1: %PDF-1.7 header in ZIP localName/entryName and cross-boundary localExtra+stored split fail closed
    const localNameSplitZip = buildSingleEntryZip({
      name: "%PDF-1.7\n%",
      payload: splitPdfBody,
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("name-pdf.zip", localNameSplitZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const crossBoundarySplitZip = buildSingleEntryZip({
      name: "a.bin",
      localExtra: Buffer.from("ABCD%PDF", "latin1"),
      payload: Buffer.concat([Buffer.from("-1.7\n", "latin1"), splitPdfBody]),
    });
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("cross-split.zip", crossBoundarySplitZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    // Mid-entry %PDF-1.7 in entry1 + PDF object body in entry2 fails closed (only start-of-entry stored PDFs are exempt)
    const makeStoredRec = (name: string, payload: Buffer, localOff: number) => {
      const nb = Buffer.from(name, "utf8");
      const crc = crc32(payload);
      const lfh = Buffer.alloc(30);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(payload.byteLength, 18);
      lfh.writeUInt32LE(payload.byteLength, 22);
      lfh.writeUInt16LE(nb.byteLength, 26);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(payload.byteLength, 20);
      cd.writeUInt32LE(payload.byteLength, 24);
      cd.writeUInt16LE(nb.byteLength, 28);
      cd.writeUInt32LE(localOff, 42);
      return { local: Buffer.concat([lfh, nb, payload]), cd: Buffer.concat([cd, nb]) };
    };
    const e1 = makeStoredRec("p1.bin", Buffer.from("junk%PDF-1.7\n%", "latin1"), 0);
    const e2 = makeStoredRec("p2.bin", splitPdfBody, e1.local.byteLength);
    const twoEntryCd = Buffer.concat([e1.cd, e2.cd]);
    const twoEntryEocd = Buffer.alloc(22);
    twoEntryEocd.writeUInt32LE(0x06054b50, 0);
    twoEntryEocd.writeUInt16LE(2, 8);
    twoEntryEocd.writeUInt16LE(2, 10);
    twoEntryEocd.writeUInt32LE(twoEntryCd.byteLength, 12);
    twoEntryEocd.writeUInt32LE(e1.local.byteLength + e2.local.byteLength, 16);
    const midEntrySplitZip = Buffer.concat([e1.local, e2.local, twoEntryCd, twoEntryEocd]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("mid-entry-split.zip", midEntrySplitZip, "application/zip"), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // R2 P1-2: Uncompressed PDF stream (filters.length === 0) recursively scans embedded GZIP & >64 KiB padded ZIP
    const gzStreamPii = gzipSync(Buffer.from("Contact alice@raw-stream-gz.example", "utf8"));
    const rawGzPdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${gzStreamPii.length} >>\nstream\n`, "latin1"),
      gzStreamPii,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("raw-gz.pdf", rawGzPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    const padOver64k = Buffer.from(`% ${"P".repeat(70_000)}\n`, "latin1");
    const rawPaddedZipPdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${secretZip.length} >>\nstream\n`, "latin1"),
      secretZip,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
      padOver64k,
      Buffer.from("%%EOF\n", "latin1"),
    ]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("raw-padded-zip.pdf", rawPaddedZipPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );

    // R2 P2: UTF-16BE embedded NUL (0000) word-splitting evasion is stripped and blocked in metadata and streams
    const utf16NulEmail = "FEFF" + Array.from("alice@utf16-nul.example")
      .map((ch, idx) => (idx % 3 === 1 ? "0000" : "") + ch.charCodeAt(0).toString(16).padStart(4, "0"))
      .join("");
    const utf16NulMetaPdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Title <${utf16NulEmail}> /Empty () >>\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("utf16-nul-meta.pdf", utf16NulMetaPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
    const utf16NulStreamPdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Length ${utf16NulEmail.length + 12} >>\nstream\nBT <${utf16NulEmail}> Tj ET\nendstream\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("utf16-nul-stream.pdf", utf16NulStreamPdf, "application/pdf"), botId, store),
      "PII_BLOCKED",
    );
  });

  it("scans .tar/.tar.gz/.tgz members, metadata, trailing polyglots, and fails closed on corrupt TAR", async () => {
    const store = createStore();
    const makeTarEntry = (opts: {
      name: string;
      data?: Uint8Array;
      prefix?: string;
      linkname?: string;
      typeflag?: string;
      base256Size?: boolean;
      overrideSize?: number;
      v7?: boolean;
    }): Buffer => {
      const data = opts.data ? Buffer.from(opts.data) : Buffer.alloc(0);
      const header = Buffer.alloc(512, 0);
      header.write(opts.name, 0, Math.min(opts.name.length, 100), "utf8");
      header.write("0000644\0", 100, 8, "ascii");
      header.write("0000000\0", 108, 8, "ascii");
      header.write("0000000\0", 116, 8, "ascii");
      const sizeVal = opts.overrideSize ?? data.byteLength;
      if (opts.base256Size) {
        header[124] = 0x80;
        let rem = sizeVal;
        for (let i = 11; i >= 1; i -= 1) {
          header[124 + i] = rem & 0xff;
          rem = Math.floor(rem / 256);
        }
      } else {
        header.write(`${sizeVal.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
      }
      header.write("00000000000\0", 136, 12, "ascii");
      header.fill(0x20, 148, 156);
      header[156] = (opts.typeflag ?? "0").charCodeAt(0);
      if (opts.linkname) header.write(opts.linkname, 157, Math.min(opts.linkname.length, 100), "utf8");
      if (!opts.v7) {
        header.write("ustar\0", 257, 6, "ascii");
        header.write("00", 263, 2, "ascii");
        if (opts.prefix) header.write(opts.prefix, 345, Math.min(opts.prefix.length, 155), "utf8");
      }
      let sum = 0;
      for (let i = 0; i < 512; i += 1) sum += header[i]!;
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
      const padLen = (512 - (data.byteLength % 512)) % 512;
      return Buffer.concat([header, data, Buffer.alloc(padLen, 0)]);
    };
    const buildTar = (
      entries: Parameters<typeof makeTarEntry>[0][],
      trailing: Buffer = Buffer.alloc(0),
    ): Buffer => Buffer.concat([...entries.map(makeTarEntry), Buffer.alloc(1024, 0), trailing]);
    const uploadTar = (name: string, bytes: Uint8Array, mime = "application/x-tar") =>
      filterPiiAttachmentUploadRequest(makeMultipartRequest(name, bytes, mime), botId, store);

    // 1. Clean .tar (including a clean stored PDF as first entry) and .tgz pass
    const cleanPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Title (Clean) >>\nendobj\n%%EOF\n", "latin1");
    const cleanTar = buildTar([
      { name: "doc.pdf", data: cleanPdf },
      { name: "hello.txt", data: Buffer.from("clean notes", "utf8"), base256Size: true },
      { name: "legacy.txt", data: Buffer.from("v7 clean", "utf8"), v7: true },
    ]);
    await expect(uploadTar("ok.tar", cleanTar)).resolves.toBeDefined();
    await expect(uploadTar("ok.tgz", gzipSync(cleanTar), "application/gzip")).resolves.toBeDefined();

    // 2. .tar, .tar.gz, and .tgz holding compressed .gz / .zip PII -> PII_BLOCKED
    const secretGz = gzipSync(Buffer.from("secret ceo@tar-leak.example\n".repeat(12), "utf8"));
    const tarWithGz = buildTar([{ name: "nested/payload.gz", data: secretGz }]);
    await expectPiiErrorCode(uploadTar("a.tar", tarWithGz), "PII_BLOCKED");
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeRawRequest(tarWithGz, "application/octet-stream"), botId, store),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(uploadTar("a.tgz", gzipSync(tarWithGz), "application/gzip"), "PII_BLOCKED");
    await expectPiiErrorCode(uploadTar("a.tar.gz", gzipSync(tarWithGz), "application/gzip"), "PII_BLOCKED");

    // 3. TAR containing unsupported .xz member -> PII_ARCHIVE_UNSCANNABLE
    const xzBytes = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x01, 0x02]);
    await expectPiiErrorCode(
      uploadTar("u.tar", buildTar([{ name: "inner.xz", data: xzBytes }])),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 4. PII in prefix/linkname, GNU longname ('L'), PAX extended header ('x'), and trailing bytes after EOF
    await expectPiiErrorCode(
      uploadTar("meta.tar", buildTar([{ name: "f.txt", prefix: "owner@prefix.example" }])),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(
      uploadTar("link.tar", buildTar([{ name: "l", typeflag: "2", linkname: "a@link.example" }])),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(
      uploadTar(
        "gnu.tar",
        buildTar([
          { name: "././@LongLink", typeflag: "L", data: Buffer.from("long/alice@gnu.example\0", "utf8") },
          { name: "short", data: Buffer.from("ok", "utf8") },
        ]),
      ),
      "PII_BLOCKED",
    );
    const paxRec = (kv: string) => {
      let len = kv.length + 2;
      len = kv.length + String(len).length + 2;
      if (kv.length + String(len).length + 2 !== len) len += 1;
      return `${len} ${kv}\n`;
    };
    const paxBody = Buffer.from(
      `${paxRec("path=nested/pax.gz")}${paxRec(`size=${secretGz.byteLength}`)}`,
      "utf8",
    );
    await expectPiiErrorCode(
      uploadTar(
        "pax.tar",
        buildTar([
          { name: "PaxHeaders/f", typeflag: "x", data: paxBody },
          { name: "placeholder", data: secretGz, overrideSize: 0 },
        ]),
      ),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(
      uploadTar("tail.tar", buildTar([{ name: "ok.txt", data: Buffer.from("hi") }], secretGz)),
      "PII_BLOCKED",
    );

    // 5. TAR+PDF header polyglot & malformed/truncated/oversize TAR fail closed with PII_ARCHIVE_UNSCANNABLE
    const pdfPolyTar = buildTar([
      {
        name: "a\n%PDF-1.7\n",
        data: Buffer.from("1 0 obj\n<< /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n", "latin1"),
      },
    ]);
    await expectPiiErrorCode(uploadTar("poly.tar", pdfPolyTar), "PII_ARCHIVE_UNSCANNABLE");
    await expectPiiErrorCode(uploadTar("short.tar", Buffer.alloc(100, 0x41)), "PII_ARCHIVE_UNSCANNABLE");
    const badChecksumTar = Buffer.from(cleanTar);
    badChecksumTar[0] ^= 0xff;
    await expectPiiErrorCode(uploadTar("badsum.tar", badChecksumTar), "PII_ARCHIVE_UNSCANNABLE");
    const truncatedTar = makeTarEntry({
      name: "cut.bin",
      data: Buffer.from("abcd"),
      overrideSize: 2000,
    }).subarray(0, 600);
    await expectPiiErrorCode(uploadTar("trunc.tar", truncatedTar), "PII_ARCHIVE_UNSCANNABLE");
    const oversizedTar = makeTarEntry({
      name: "huge.bin",
      data: Buffer.alloc(0),
      base256Size: true,
      overrideSize: ARCHIVE_MAX_ENTRY_BYTES + 1,
    });
    await expectPiiErrorCode(uploadTar("huge.tar", oversizedTar), "PII_ARCHIVE_UNSCANNABLE");
    const negBase256 = makeTarEntry({ name: "neg.bin", data: Buffer.alloc(0) });
    negBase256[124] = 0xc0;
    negBase256.fill(0x20, 148, 156);
    let negSum = 0;
    for (let i = 0; i < 512; i += 1) negSum += negBase256[i]!;
    negBase256.write(`${negSum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    await expectPiiErrorCode(uploadTar("neg.tar", negBase256), "PII_ARCHIVE_UNSCANNABLE");

    // 6. R2 P0-1: TAR+ZIP polyglot (LFH in entry 1, CD+EOCD in entry 2) fails closed; clean stored ZIP in TAR passes
    const cleanInnerZip = createPageZip([{ path: "note.txt", data: Buffer.from("clean zip", "utf8") }], "page");
    await expect(uploadTar("with-zip.tar", buildTar([{ name: "ok.zip", data: cleanInnerZip }]))).resolves.toBeDefined();
    const secretDeflate = deflateRawSync(Buffer.from("leak ceo@tar-zip-poly.example\n".repeat(12), "utf8"));
    const polyZip = buildSingleEntryZip({
      name: "s.txt",
      payload: Buffer.from("leak ceo@tar-zip-poly.example\n".repeat(12), "utf8"),
      method: 8,
    });
    expect(secretDeflate.byteLength).toBeGreaterThan(0);
    // Split ZIP across TAR Entry 1 (4-byte preamble + LFH+data at offset 516) and Entry 2 (CD+EOCD with outer offsets)
    const lfhLen = 30 + 5 + secretDeflate.byteLength;
    const part1 = Buffer.concat([Buffer.from("JUNK", "ascii"), polyZip.subarray(0, lfhLen)]);
    const e1Blocks = makeTarEntry({ name: "p1.bin", data: part1 });
    const cdAbsOffset = e1Blocks.byteLength + 512;
    const cdSlice = Buffer.from(polyZip.subarray(lfhLen, polyZip.byteLength - 22));
    cdSlice.writeUInt32LE(516, 42);
    const eocdSlice = Buffer.from(polyZip.subarray(polyZip.byteLength - 22));
    eocdSlice.writeUInt32LE(cdAbsOffset, 16);
    const tarZipPoly = Buffer.concat([
      e1Blocks,
      makeTarEntry({ name: "p2.bin", data: Buffer.concat([cdSlice, eocdSlice]) }),
      Buffer.alloc(1024, 0),
    ]);
    await expectPiiErrorCode(uploadTar("poly-zip.tar", tarZipPoly), "PII_ARCHIVE_UNSCANNABLE");

    // 7. R2 P0-2: TAR+PDF@512 exploits (non-zero padding, split PDF body in entry 2, size=0 entry1 + entry2 header@512)
    const flateSecret = deflateSync(Buffer.from("BT (ceo@tar-pdf-poly.example) Tj ET", "utf8"));
    const splitPdfTail = Buffer.concat([
      Buffer.from(`1 0 obj\n<< /Filter /FlateDecode /Length ${flateSecret.byteLength} >>\nstream\n`, "latin1"),
      flateSecret,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const paddedPdfTar = makeTarEntry({ name: "a.pdf", data: Buffer.from("%PDF-1.7\n\n", "latin1") });
    splitPdfTail.copy(paddedPdfTar, 522);
    await expectPiiErrorCode(uploadTar("pad-pdf.tar", paddedPdfTar), "PII_ARCHIVE_UNSCANNABLE");
    const splitTwoEntryPdfTar = buildTar([
      { name: "a.pdf", data: Buffer.from("%PDF-1.7\n\n", "latin1") },
      { name: "b.bin", data: splitPdfTail },
    ]);
    await expectPiiErrorCode(uploadTar("split-pdf.tar", splitTwoEntryPdfTar), "PII_ARCHIVE_UNSCANNABLE");
    const zeroFirstPdfTar = buildTar([
      { name: "dir/", typeflag: "5", data: Buffer.alloc(0) },
      { name: "%PDF-1.7\n", data: splitPdfTail },
    ]);
    await expectPiiErrorCode(uploadTar("zero-pdf.tar", zeroFirstPdfTar), "PII_ARCHIVE_UNSCANNABLE");

    // 7b. R3 P1-1: Real FlateDecode PDF + HTML/binary/2nd PDF passes; PDF continuation in Entry 2 fails closed
    const cleanFlate = deflateSync(Buffer.from("BT (clean report) Tj ET", "utf8"));
    const realCleanPdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Filter /FlateDecode /Length ${cleanFlate.byteLength} >>\nstream\n`, "latin1"),
      cleanFlate,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const pdfPlusHtmlTar = buildTar([
      { name: "report.pdf", data: realCleanPdf },
      { name: "index.html", data: Buffer.from("<html><body><p>(unclosed paren</p></body></html>", "utf8") },
      { name: "blob.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x3c, 0x28, 0x00, 0x01]) },
      { name: "appendix.pdf", data: realCleanPdf },
    ]);
    await expect(uploadTar("pdf-html.tar", pdfPlusHtmlTar)).resolves.toBeDefined();
    const pdfPlusContinuationTar = buildTar([
      { name: "report.pdf", data: realCleanPdf },
      { name: "extra.bin", data: splitPdfTail },
      { name: "appendix.pdf", data: realCleanPdf },
    ]);
    await expectPiiErrorCode(uploadTar("pdf-cont.tar", pdfPlusContinuationTar), "PII_ARCHIVE_UNSCANNABLE");
    const pdfPlusTailContTar = buildTar([
      { name: "report.pdf", data: realCleanPdf },
      { name: "extra.bin", data: splitPdfTail },
    ]);
    await expectPiiErrorCode(uploadTar("pdf-tail-cont.tar", pdfPlusTailContTar), "PII_ARCHIVE_UNSCANNABLE");

    // 7c. R3 P0-1: Offset-0 ZIP+TAR polyglot (TAR #1 in ZIP localExtra, secret.gz in TAR #2) -> PII_BLOCKED
    const tarEntry2 = makeTarEntry({ name: "secret.gz", data: secretGz });
    const zipTarData = Buffer.concat([tarEntry2.subarray(4), Buffer.alloc(1024, 0)]);
    const zipTarExtra = Buffer.alloc(485, 0);
    zipTarExtra.write("0000644\0", 100 - 31, 8, "ascii");
    zipTarExtra.write("0000000\0", 108 - 31, 8, "ascii");
    zipTarExtra.write("0000000\0", 116 - 31, 8, "ascii");
    zipTarExtra.write("00000000000\0", 124 - 31, 12, "ascii");
    zipTarExtra.write("00000000000\0", 136 - 31, 12, "ascii");
    zipTarExtra.fill(0x20, 148 - 31, 156 - 31);
    zipTarExtra[156 - 31] = 0x30;
    zipTarExtra.write("ustar\0", 257 - 31, 6, "ascii");
    zipTarExtra.write("00", 263 - 31, 2, "ascii");
    tarEntry2.subarray(0, 4).copy(zipTarExtra, 512 - 31);
    const zipTarPoly = buildSingleEntryZip({ name: "a", localExtra: zipTarExtra, payload: zipTarData });
    let zipTarSum = 0;
    for (let i = 0; i < 512; i += 1) zipTarSum += zipTarPoly[i]!;
    zipTarPoly.write(`${zipTarSum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    await expectPiiErrorCode(uploadTar("poly.zip", zipTarPoly, "application/zip"), "PII_BLOCKED");

    // 7d. R3 P0-2 Bypass A (Dual-CD non-zero baseOffset) & Bypass B (Multiple-EOCD masking) -> PII_ARCHIVE_UNSCANNABLE
    const cleanTinyZip = buildSingleEntryZip({ name: "c.txt", payload: Buffer.from("clean", "utf8") });
    const tinyCdOff = cleanTinyZip.readUInt32LE(cleanTinyZip.byteLength - 6);
    const tinyCdLen = cleanTinyZip.readUInt32LE(cleanTinyZip.byteLength - 10);
    const dualCdPayload = Buffer.concat([
      cdSlice,
      Buffer.alloc(cdAbsOffset - cdSlice.byteLength - tinyCdOff, 0),
      cleanTinyZip.subarray(0, tinyCdOff + tinyCdLen),
      Buffer.from(cleanTinyZip.subarray(cleanTinyZip.byteLength - 22)),
    ]);
    dualCdPayload.writeUInt32LE(cdAbsOffset, dualCdPayload.byteLength - 6);
    dualCdPayload.writeUInt32LE(cdSlice.byteLength, dualCdPayload.byteLength - 10);
    const dualCdTar = Buffer.concat([
      e1Blocks,
      makeTarEntry({ name: "p2.bin", data: dualCdPayload }),
    ]);
    await expectPiiErrorCode(uploadTar("dual-cd.tar", dualCdTar), "PII_ARCHIVE_UNSCANNABLE");
    const multiEocdTar = Buffer.concat([
      e1Blocks,
      makeTarEntry({ name: "p2.bin", data: Buffer.concat([cdSlice, eocdSlice, Buffer.from([0])]) }),
      makeTarEntry({ name: "p3.zip", data: cleanTinyZip }),
      Buffer.alloc(1024, 0),
    ]);
    await expectPiiErrorCode(uploadTar("multi-eocd.tar", multiEocdTar), "PII_ARCHIVE_UNSCANNABLE");

    // 8. R2 P1-1 & P1-2: byte-length PAX, chained 'x'+'L', corrupt/global/sparse, 512B zero-step, .tgz RFC5987
    const paxNewlineVal = "comment=ok\n10 size=0\n";
    const embeddedNlPax = Buffer.from(paxRec(paxNewlineVal), "utf8");
    await expectPiiErrorCode(
      uploadTar(
        "pax-nl.tar",
        buildTar([
          { name: "PaxHeaders/f", typeflag: "x", data: embeddedNlPax },
          { name: "payload.gz", data: secretGz },
        ]),
      ),
      "PII_BLOCKED",
    );
    await expectPiiErrorCode(
      uploadTar(
        "pax-chain.tar",
        buildTar([
          { name: "PaxHeaders/f", typeflag: "x", data: Buffer.from(paxRec(`size=${secretGz.byteLength}`), "utf8") },
          { name: "././@LongLink", typeflag: "L", data: Buffer.from("nested/chained.gz\0", "utf8") },
          { name: "owner@raw-header.example", data: secretGz, overrideSize: 0 },
        ]),
      ),
      "PII_BLOCKED",
    );
    const paxGlobalTar = buildTar([
      { name: "pax_global", typeflag: "g", data: Buffer.from(paxRec("size=0")) },
    ]);
    await expectPiiErrorCode(uploadTar("pax-global.tar", paxGlobalTar), "PII_ARCHIVE_UNSCANNABLE");
    await expectPiiErrorCode(
      uploadTar("gnu-sparse.tar", buildTar([{ name: "sparse.bin", typeflag: "S", data: Buffer.from("x") }])),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    await expectPiiErrorCode(
      uploadTar(
        "pax-sparse.tar",
        buildTar([
          { name: "PaxHeaders/s", typeflag: "x", data: Buffer.from(paxRec("GNU.sparse.major=1"), "utf8") },
          { name: "s.bin", data: Buffer.from("x") },
        ]),
      ),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const badPaxCases = [
      "notlen\n",
      "3 a=b\n",
      "9 a=bX   ",
      "8 noeq!\n",
      "12 size=abc\n",
      "40 size=9999999999999999999999999999999\n",
    ];
    for (const badPax of badPaxCases) {
      const rec = badPax.startsWith("40 ") ? `${badPax.length} ${badPax.slice(3)}` : badPax;
      await expectPiiErrorCode(
        uploadTar(
          "bad-pax.tar",
          buildTar([
            { name: "PaxHeaders/b", typeflag: "x", data: Buffer.from(rec, "utf8") },
            { name: "f.txt", data: Buffer.from("ok") },
          ]),
        ),
        "PII_ARCHIVE_UNSCANNABLE",
      );
    }
    const trailingTarAfterZero = buildTar([{ name: "ok.txt", data: Buffer.from("hi") }], tarWithGz);
    await expectPiiErrorCode(uploadTar("trailing-tar.tar", trailingTarAfterZero), "PII_BLOCKED");
    // Corrupt octal with trailing non-space garbage fails closed
    const badOctal = makeTarEntry({ name: "o.txt", data: Buffer.alloc(0) });
    badOctal.write("0000000000\0X", 124, 12, "ascii");
    badOctal.fill(0x20, 148, 156);
    let octSum = 0;
    for (let i = 0; i < 512; i += 1) octSum += badOctal[i]!;
    badOctal.write(`${octSum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    await expectPiiErrorCode(uploadTar("bad-octal.tar", badOctal), "PII_ARCHIVE_UNSCANNABLE");
    // RFC 5987 filename*=UTF-8''corrupt.tgz propagates .tgz archiveName
    const rfc5987Req = makeMultipartRequest(
      "data.bin",
      gzipSync(Buffer.alloc(100, 0x41)),
      "application/octet-stream",
      "; filename*=UTF-8''corrupt.tgz",
    );
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(rfc5987Req, botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );
  });

  it("scans commented ZIP, trailing-garbage ZIP, ZIP64 locator fail-closed, and preserves TAR short-circuit parity", async () => {
    const store = createStore();
    const botId = "bot-eocd-tar";
    const secretZip = Buffer.from(
      createPageZip([{ path: "note.txt", data: new TextEncoder().encode("leak: alice@example.com") }], "pkg"),
    );

    // 1. Commented ZIP (exercises non-zero commentLen fallback in findEocdOffset)
    const comment = Buffer.from("archive-comment-payload", "utf8");
    const commentedZip = Buffer.concat([secretZip, comment]);
    commentedZip.writeUInt16LE(comment.length, secretZip.length - 2);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("commented.zip", commentedZip), botId, store),
      "PII_BLOCKED",
    );

    // 2. Trailing garbage after EOCD (exercises plausible fallback EOCD scan)
    const trailingZip = Buffer.concat([secretZip, Buffer.from("TRAILING_BYTES_AFTER_EOCD")]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("trailing.bin", trailingZip), botId, store),
      "PII_BLOCKED",
    );

    // 3. ZIP64 EOCD locator before EOCD fails closed as unscannable (exercises ZIP64 locator branch)
    const eocdOff = secretZip.length - 22;
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    const zip64Buf = Buffer.concat([secretZip.subarray(0, eocdOff), locator, secretZip.subarray(eocdOff)]);
    await expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeMultipartRequest("zip64.bin", zip64Buf), botId, store),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // 4. detectArchiveKinds TAR short-circuit parity: plain text -> [], pure TAR -> ["tar"], ZIP+TAR polyglot -> both
    expect(detectArchiveKinds(Buffer.from("plain text file without magic bytes", "utf8"), "notes.txt")).toEqual([]);
    const pureTar = Buffer.alloc(1024);
    pureTar.write("hello.txt", 0, "ascii");
    pureTar.write("0000644\0", 100, "ascii");
    pureTar.write("0000000\0", 124, "ascii");
    pureTar.write("ustar\0", 257, "ascii");
    pureTar.fill(0x20, 148, 156);
    let tarSum = 0;
    for (let i = 0; i < 512; i += 1) tarSum += pureTar[i]!;
    pureTar.write(`${tarSum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    expect(detectArchiveKinds(pureTar, "plain.bin")).toEqual(["tar"]);

    const zipTarPolyglot = Buffer.from(pureTar);
    zipTarPolyglot[0] = 0x50;
    zipTarPolyglot[1] = 0x4b;
    zipTarPolyglot[2] = 0x03;
    zipTarPolyglot[3] = 0x04;
    zipTarPolyglot.fill(0x20, 148, 156);
    let polySum = 0;
    for (let i = 0; i < 512; i += 1) polySum += zipTarPolyglot[i]!;
    zipTarPolyglot.write(`${polySum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    expect(detectArchiveKinds(zipTarPolyglot, "poly.bin")).toEqual(["zip", "tar"]);
  });
});
