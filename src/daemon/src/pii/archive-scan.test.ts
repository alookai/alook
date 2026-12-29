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
const PDF_MIME = "application/pdf";
const ZIP_MIME = "application/zip";
const GZIP_MIME = "application/gzip";
const OCTET_MIME = "application/octet-stream";
const NOOP_SCAN_CALLBACKS = {
  assertBudget: () => {},
  scanText: async () => {},
  scanBytes: async () => {},
};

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
  contentType = OCTET_MIME,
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

function createUploadHarness(botId = "bot_archive_1") {
  const store = createStore();
  const upload = (
    filename: string,
    bytes: Uint8Array,
    contentType = OCTET_MIME,
    extraDispositionParams = "",
  ) =>
    filterPiiAttachmentUploadRequest(
      makeMultipartRequest(filename, bytes, contentType, extraDispositionParams),
      botId,
      store,
    );
  const expectBlocked = (
    filename: string,
    bytes: Uint8Array,
    contentType = OCTET_MIME,
    extraDispositionParams = "",
  ) => expectPiiErrorCode(upload(filename, bytes, contentType, extraDispositionParams), "PII_BLOCKED");
  const expectUnscannable = (
    filename: string,
    bytes: Uint8Array,
    contentType = OCTET_MIME,
    extraDispositionParams = "",
  ) => expectPiiErrorCode(upload(filename, bytes, contentType, extraDispositionParams), "PII_ARCHIVE_UNSCANNABLE");
  const expectAllowed = (
    filename: string,
    bytes: Uint8Array,
    contentType = OCTET_MIME,
    extraDispositionParams = "",
  ) =>
    expect(upload(filename, bytes, contentType, extraDispositionParams)).resolves.toMatchObject({
      kind: "buffered",
      triggeredFilters: [],
    });
  const expectRawBlocked = (bytes: Uint8Array, contentType = OCTET_MIME) =>
    expectPiiErrorCode(
      filterPiiAttachmentUploadRequest(makeRawRequest(bytes, contentType), botId, store),
      "PII_BLOCKED",
    );
  return { store, upload, expectBlocked, expectUnscannable, expectAllowed, expectRawBlocked };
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

function makeZipLocal(
  name: string,
  payload: Buffer,
  opts: {
    method?: 0 | 8;
    localMethod?: number;
    flags?: number;
    zeroLocalSizes?: boolean;
    localExtra?: Buffer;
  } = {},
) {
  const method = opts.method ?? 0;
  const localMethod = opts.localMethod ?? method;
  const flags = opts.flags ?? 0;
  const nameBytes = Buffer.from(name, "utf8");
  const localExtra = opts.localExtra ?? Buffer.alloc(0);
  const compressed = method === 8 ? deflateRawSync(payload) : payload;
  const crc = crc32(payload);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(localMethod, 8);
  local.writeUInt32LE(opts.zeroLocalSizes ? 0 : crc, 14);
  local.writeUInt32LE(opts.zeroLocalSizes ? 0 : compressed.byteLength, 18);
  local.writeUInt32LE(opts.zeroLocalSizes ? 0 : payload.byteLength, 22);
  local.writeUInt16LE(nameBytes.byteLength, 26);
  local.writeUInt16LE(localExtra.byteLength, 28);
  return {
    record: Buffer.concat([local, nameBytes, localExtra, compressed]),
    nameBytes,
    method,
    flags,
    crc,
    compressedLen: compressed.byteLength,
    uncompressedLen: payload.byteLength,
  };
}

function makeZipCd(
  entry: ReturnType<typeof makeZipLocal>,
  localOffset: number,
  opts: { cdExtra?: Buffer; entryComment?: Buffer } = {},
): Buffer {
  const cdExtra = opts.cdExtra ?? Buffer.alloc(0);
  const entryComment = opts.entryComment ?? Buffer.alloc(0);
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
  cd.writeUInt16LE(cdExtra.byteLength, 30);
  cd.writeUInt16LE(entryComment.byteLength, 32);
  cd.writeUInt32LE(localOffset, 42);
  return Buffer.concat([cd, entry.nameBytes, cdExtra, entryComment]);
}

function makeZipEocd(count: number, cdSize: number, cdOffset: number, comment: Buffer = Buffer.alloc(0)): Buffer {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(comment.byteLength, 20);
  return Buffer.concat([eocd, comment]);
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
  const preamble = opts.preamble ?? Buffer.alloc(0);
  const slack = opts.slack ?? Buffer.alloc(0);
  const entry = makeZipLocal(opts.name, opts.payload, {
    method: opts.method,
    localMethod: opts.localMethod,
    localExtra: opts.localExtra,
  });
  const cd = makeZipCd(entry, preamble.byteLength, {
    cdExtra: opts.cdExtra,
    entryComment: opts.entryComment,
  });
  const cdOffset = preamble.byteLength + entry.record.byteLength + slack.byteLength;
  const eocd = makeZipEocd(1, cd.byteLength, cdOffset, opts.archiveComment);
  return Buffer.concat([preamble, entry.record, slack, cd, eocd]);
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

function buildPdfStream(
  dictBody: string,
  streamBytes: Buffer,
  opts: {
    version?: string;
    preamble?: string;
    beforeObj?: string;
    objHeader?: string;
    streamEol?: string;
    endStreamPrefix?: string;
    suffix?: string;
  } = {},
): Buffer {
  const head = `${opts.preamble ?? ""}%PDF-${opts.version ?? "1.7"}\n${opts.beforeObj ?? ""}`
    + `${opts.objHeader ?? "1 0 obj"}\n<< ${dictBody} >>\nstream${opts.streamEol ?? "\n"}`;
  const tail = `${opts.endStreamPrefix ?? "\n"}endstream\nendobj\n${opts.suffix ?? "%%EOF\n"}`;
  return Buffer.concat([Buffer.from(head, "latin1"), streamBytes, Buffer.from(tail, "latin1")]);
}

function buildFilterPdf(
  filterExpr: string,
  streamBytes: Buffer,
  opts: Parameters<typeof buildPdfStream>[2] & { extraDict?: string } = {},
): Buffer {
  const extra = opts.extraDict ? ` ${opts.extraDict}` : "";
  return buildPdfStream(`/Filter ${filterExpr} /Length ${streamBytes.length}${extra}`, streamBytes, opts);
}

function buildFlatePdf(
  payload: string | Buffer,
  opts: Parameters<typeof buildPdfStream>[2] & { extraDict?: string } = {},
): Buffer {
  const raw = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return buildFilterPdf("/FlateDecode", deflateSync(raw), opts);
}

function encodeUtf16BeHex(text: string): string {
  return "FEFF" + Array.from(text).map((ch) => ch.charCodeAt(0).toString(16).padStart(4, "0")).join("");
}

function stampTarChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
}

function makeTarEntry(opts: {
  name: string;
  data?: Uint8Array;
  prefix?: string;
  linkname?: string;
  typeflag?: string;
  base256Size?: boolean;
  overrideSize?: number;
  v7?: boolean;
}): Buffer {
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
  header[156] = (opts.typeflag ?? "0").charCodeAt(0);
  if (opts.linkname) header.write(opts.linkname, 157, Math.min(opts.linkname.length, 100), "utf8");
  if (!opts.v7) {
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    if (opts.prefix) header.write(opts.prefix, 345, Math.min(opts.prefix.length, 155), "utf8");
  }
  stampTarChecksum(header);
  const padLen = (512 - (data.byteLength % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padLen, 0)]);
}

function buildTar(entries: Parameters<typeof makeTarEntry>[0][], trailing: Buffer = Buffer.alloc(0)): Buffer {
  return Buffer.concat([...entries.map(makeTarEntry), Buffer.alloc(1024, 0), trailing]);
}

function zipSingleText(entryPath: string, text: string, root = "page"): Uint8Array {
  return createPageZip([{ path: entryPath, data: new TextEncoder().encode(text) }], root);
}

describe("PII archive attachment scanning (RedTeam P1-2)", () => {
  const botId = "bot_archive_1";

  it("blocks DEFLATE-compressed createPageZip containing sensitive email or API key with PII_BLOCKED", async () => {
    const { expectBlocked, expectRawBlocked } = createUploadHarness(botId);
    const padding = "<div>clean report content repeated for deflate compression </div>\n".repeat(40);
    const html = `<!doctype html><html><body>${padding}<p>contact ceo@secret-corp.example</p></body></html>`;
    const zipBytes = zipSingleText("index.html", html);
    // Verify createPageZip genuinely compressed via DEFLATE (method 8) at local header offset 8.
    expect(Buffer.from(zipBytes).readUInt16LE(8)).toBe(8);
    expect(Buffer.from(zipBytes).toString("latin1")).not.toContain("ceo@secret-corp.example");

    await expectBlocked("page.zip", zipBytes, ZIP_MIME);
    await expectRawBlocked(zipBytes, OCTET_MIME);
  });

  it("blocks .gz files, nested .gz/.zip inside ZIP, and PII in ZIP entry filenames with PII_BLOCKED", async () => {
    const { expectBlocked } = createUploadHarness(botId);
    const secretPayload = new TextEncoder().encode("owner email is leak@example.com\n".repeat(12));
    const gzBytes = gzipSync(secretPayload);

    await expectBlocked("notes.txt.gz", gzBytes, GZIP_MIME);

    const zipWithNestedGz = createPageZip([{ path: "data/dump.txt.gz", data: gzBytes }], "page");
    await expectBlocked("bundle.zip", zipWithNestedGz, ZIP_MIME);

    const innerZip = createPageZip([{ path: "secret.txt", data: secretPayload }], "inner");
    const outerZip = createPageZip([{ path: "nested/inner.zip", data: innerZip }], "outer");
    await expectBlocked("outer.zip", outerZip, ZIP_MIME);

    const zipWithSecretFilename = zipSingleText("users/alice@example.com/readme.txt", "hello");
    await expectBlocked("names.zip", zipWithSecretFilename, ZIP_MIME);
  });

  it("fails closed with PII_ARCHIVE_UNSCANNABLE on encrypted, corrupt, over-nested, or zip-bomb archives", async () => {
    const { expectUnscannable } = createUploadHarness(botId);

    // 1. Encrypted ZIP (general purpose bit 0 = 0x0001 in CD and local header).
    const encryptedZip = Buffer.from(zipSingleText("index.html", "hello"));
    encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(6) | 0x0001, 6);
    const cdSigPos = encryptedZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encryptedZip.writeUInt16LE(encryptedZip.readUInt16LE(cdSigPos + 8) | 0x0001, cdSigPos + 8);
    await expectUnscannable("locked.zip", encryptedZip, ZIP_MIME);

    // 2. Corrupt ZIP (valid magic, truncated/garbage body).
    const corruptZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xff, 0xff]);
    await expectUnscannable("corrupt.zip", corruptZip, ZIP_MIME);

    // 3. Zip bomb exceeding ARCHIVE_MAX_ENTRY_BYTES (20 MiB) from a tiny compressed payload.
    const bombZip = createPageZip(
      [{ path: "bomb.txt", data: Buffer.alloc(ARCHIVE_MAX_ENTRY_BYTES + 1024, 0x41) }],
      "bomb",
    );
    expect(bombZip.byteLength).toBeLessThan(100_000);
    await expectUnscannable("bomb.zip", bombZip, ZIP_MIME);

    // 4. Nesting depth > 2 (outer zip -> zip 1 -> zip 2 -> gz 3).
    const level3 = gzipSync(Buffer.from("clean text"));
    const level2 = createPageZip([{ path: "l3.txt.gz", data: level3 }], "l2");
    const level1 = createPageZip([{ path: "l2.zip", data: level2 }], "l1");
    const level0 = createPageZip([{ path: "l1.zip", data: level1 }], "l0");
    await expectUnscannable("deep.zip", level0, ZIP_MIME);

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
    await expectUnscannable("many-nested.zip", outerNestedEntries, ZIP_MIME);

    // 6. Local vs Central Directory compression method mismatch fails closed.
    const mismatchedMethodZip = buildSingleEntryZip({
      name: "clean.txt",
      payload: Buffer.from("clean"),
      method: 0,
      localMethod: 8,
    });
    await expectUnscannable("mismatch.zip", mismatchedMethodZip, ZIP_MIME);
  });

  it("scans raw archive container headers and slack bytes (ZIP extra/slack, GZIP FNAME/FCOMMENT) with PII_BLOCKED", async () => {
    const { expectBlocked, expectUnscannable } = createUploadHarness(botId);
    const cleanPayload = Buffer.from("clean content");

    const zipWithExtra = buildSingleEntryZip({
      name: "clean.txt",
      payload: cleanPayload,
      localExtra: Buffer.from("owner ceo@secret-extra.example", "utf8"),
    });
    await expectBlocked("extra.zip", zipWithExtra, ZIP_MIME);

    const zipWithSlack = buildSingleEntryZip({
      name: "clean.txt",
      payload: cleanPayload,
      slack: Buffer.from("hidden slack@secret-gap.example bytes", "utf8"),
    });
    await expectUnscannable("slack.zip", zipWithSlack, ZIP_MIME);

    const gzWithFname = buildGzipWithHeaderFields(cleanPayload, { fname: "fname@secret-gz.example" });
    await expectBlocked("hdr-name.gz", gzWithFname, GZIP_MIME);

    const gzWithComment = buildGzipWithHeaderFields(cleanPayload, { fcomment: "contact comment@secret-gz.example" });
    await expectBlocked("hdr-comment.gz", gzWithComment, GZIP_MIME);
  });

  it("allows valid 0-byte archive entries when byte quota is exactly exhausted without Node 22 ERR_OUT_OF_RANGE, while rejecting 1-byte overflow", async () => {
    const exactQuota = 50 * 1024 * 1024;
    const emptyDeflateZip = buildSingleEntryZip({ name: "empty.txt", payload: Buffer.alloc(0), method: 8 });
    const emptyGz = gzipSync(Buffer.alloc(0));
    const oneByteGz = gzipSync(Buffer.from("x"));

    const fullQuota = { totalBytes: exactQuota, totalEntries: 0 };
    await expect(
      scanArchiveBytes(emptyDeflateZip, "zip", "empty.zip", 0, fullQuota, NOOP_SCAN_CALLBACKS),
    ).resolves.toBeUndefined();
    await expect(
      scanArchiveBytes(emptyGz, "gzip", "empty.gz", 0, fullQuota, NOOP_SCAN_CALLBACKS),
    ).resolves.toBeUndefined();
    await expectPiiErrorCode(
      scanArchiveBytes(oneByteGz, "gzip", "one.gz", 0, fullQuota, NOOP_SCAN_CALLBACKS),
      "PII_ARCHIVE_UNSCANNABLE",
    );
  });

  it("allows clean createPageZip and clean .gz, and does not block encrypted/corrupt archives when all PII rules are disabled", async () => {
    const { store, expectAllowed } = createUploadHarness(botId);
    const cleanHtml = "<!doctype html><html><body><h1>Quarterly Release Notes</h1><p>All green.</p></body></html>".repeat(10);
    const cleanZip = zipSingleText("index.html", cleanHtml);
    const cleanGz = gzipSync(Buffer.from("clean summary text\n".repeat(10)));

    await expectAllowed("page.zip", cleanZip, ZIP_MIME);
    await expectAllowed("summary.txt.gz", cleanGz, GZIP_MIME);

    await disableAllFilters(store, botId);
    const corruptZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xff, 0xff]);
    await expectAllowed("corrupt.zip", corruptZip, ZIP_MIME);
  });

  it("blocks non-PK-prefixed preamble ZIPs and filename* archive uploads even when filename has a text extension", async () => {
    const { expectBlocked, expectUnscannable, expectAllowed } = createUploadHarness(botId);
    const secret = Buffer.from("repeated padding for deflate compression ".repeat(20) + "ceo@preamble-secret.example");

    // (a1) Raw "JUNK" + DEFLATE ZIP uploaded as payload.bin is decoded with preamble adjustment
    // and blocked as PII_BLOCKED.
    const rawZip = createPageZip([{ path: "index.html", data: secret }], "page");
    const junkPrefixedZip = Buffer.concat([Buffer.from("JUNK"), rawZip]);
    expect(junkPrefixedZip.toString("latin1")).not.toContain("ceo@preamble-secret.example");
    await expectBlocked("payload.bin", junkPrefixedZip);

    // (a1b) 4-byte preamble + valid DEFLATE ZIP + trailing 0x00 garbage byte on .dat
    // is detected and blocked as PII_BLOCKED.
    await expectBlocked("payload.dat", Buffer.concat([Buffer.from("JUNK"), rawZip, Buffer.from([0x00])]));
    const cleanPreambleAndTrailingZip = Buffer.concat([
      Buffer.from("JUNK"),
      zipSingleText("index.html", "<h1>All clear</h1>".repeat(10)),
      Buffer.from([0x00, 0x01, 0x02]),
    ]);
    await expectAllowed("clean.dat", cleanPreambleAndTrailingZip);

    // (a1c) Concatenated polyglot ZIPs (PII ZIP/PDF prepended or appended around a clean ZIP)
    // recursively scan preamble/tail.
    const cleanZip = zipSingleText("index.html", "<h1>Clean</h1>".repeat(10));
    await expectBlocked("polyglot.zip", Buffer.concat([rawZip, cleanZip]), ZIP_MIME);
    const polyglotPdf = buildFlatePdf("BT (leak@polyglot-pdf.example) Tj ET");
    await expectBlocked("pdf-then-zip.zip", Buffer.concat([polyglotPdf, cleanZip]), ZIP_MIME);
    await expectBlocked("zip-then-pdf.zip", Buffer.concat([cleanZip, polyglotPdf]), ZIP_MIME);

    // (a1d) 22B empty EOCD appended to PII ZIP and rebased-offset SFX prefix
    await expectBlocked("empty-eocd-tail.zip", Buffer.concat([rawZip, makeZipEocd(0, 0, 0)]), ZIP_MIME);
    const rebasedSfxWithPiiPrefix = buildSingleEntryZip({
      name: "clean.txt",
      payload: Buffer.from("completely clean outer entry"),
      method: 8,
      preamble: Buffer.from(rawZip),
    });
    await expectBlocked("rebased-sfx.zip", rebasedSfxWithPiiPrefix, ZIP_MIME);

    // (a2) Offset-adjusted preamble DEFLATE ZIP uploaded as payload.bin is scanned and blocked with PII_BLOCKED.
    const sfxPiiZip = buildSingleEntryZip({
      name: "secret.txt",
      payload: secret,
      method: 8,
      preamble: Buffer.from("JUNK"),
    });
    expect(sfxPiiZip.toString("latin1")).not.toContain("ceo@preamble-secret.example");
    await expectBlocked("payload.bin", sfxPiiZip);

    // (b) Multipart with filename="note.txt"; filename*=UTF-8''secret.zip must NOT drop archive extension on filename*.
    await expectBlocked("note.txt", sfxPiiZip, OCTET_MIME, "; filename*=UTF-8''secret.zip");
    await expectUnscannable(
      "note.txt",
      Buffer.from("not-a-valid-zip-payload"),
      OCTET_MIME,
      "; filename*=UTF-8''secret.zip",
    );
    await expectBlocked(
      "note.txt",
      gzipSync(Buffer.concat([Buffer.from([0xff]), Buffer.from("leak@gz-star.example")])),
      OCTET_MIME,
      "; filename*=UTF-8''secret.txt.gz",
    );
    await expectBlocked(
      "note.txt",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("leak@text-fallback.example")]),
      OCTET_MIME,
      "; filename*=UTF-8''blob.bin",
    );
  });

  it("allows clean English/Chinese .docx archives with Word XML RSIDs, floats, and prose while blocking embedded secrets", async () => {
    const { expectAllowed, expectBlocked } = createUploadHarness(botId);
    const contentTypes =
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="xml" ContentType="application/xml"/></Types>';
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
    const makeDocx = (xml: string) => createPageZip([
      { path: "[Content_Types].xml", data: new TextEncoder().encode(contentTypes) },
      { path: "word/document.xml", data: new TextEncoder().encode(xml) },
    ], "docx");
    const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

    await expectAllowed("architecture-notes.docx", makeDocx(docXml), docxMime);
    const leakyDocXml = docXml.replace("basic principles", `Basic ${Buffer.from("abc:def").toString("base64")}`);
    await expectBlocked("architecture-notes.docx", makeDocx(leakyDocXml), docxMime);
  });

  it("fails closed on unsupported compressed containers (.bz2, .xz, .zst, .7z, .rar, .lz4) when PII is active", async () => {
    const { store, expectUnscannable, expectAllowed } = createUploadHarness(botId);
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
      await expectUnscannable("blob.bin", c.payload);
      await expectUnscannable(c.name, Buffer.from("plain"));
    }

    await disableAllFilters(store, botId);
    await expectAllowed("a.zst", cases[2]!.payload, cases[2]!.mime);
  });

  it("scans PDF FlateDecode streams, blocks PII and encrypted PDFs, and allows benign unencrypted PDFs", async () => {
    const { expectAllowed, expectBlocked, expectUnscannable } = createUploadHarness(botId);
    const buildPdf = (streamText: string, extraDict = "") =>
      buildFlatePdf(streamText, { version: "1.4", extraDict });

    // Benign unencrypted PDF passes cleanly
    const benignPdf = buildPdf("BT /F1 12 Tf (Quarterly architecture overview and release notes.) Tj ET");
    await expectAllowed("notes.pdf", benignPdf, PDF_MIME);

    // FlateDecode PDF containing PII is blocked (including split TJ kerning arrays)
    const piiPdf = buildPdf("BT /F1 12 Tf (Contact: alice@secret-corp.example) Tj ET");
    await expectBlocked("statement.pdf", piiPdf, PDF_MIME);
    const splitTjPdf = buildPdf("BT /F1 12 Tf [(alice) -10 (@secret-) 5 (corp.example)] TJ ET");
    await expectBlocked("split.pdf", splitTjPdf, PDF_MIME);

    // Encrypted PDF fails closed with PII_ARCHIVE_UNSCANNABLE
    const encryptedPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Encrypt 2 0 R >>\n%%EOF\n",
      "latin1",
    );
    await expectUnscannable("locked.pdf", encryptedPdf, PDF_MIME);

    // P1-1: % stream\n comment smuggling cannot bypass FlateDecode PII or /Encrypt
    const flatedPii = deflateSync(Buffer.from("BT (alice@smuggled.example) Tj ET", "utf8"));
    const commentSmuggledPii = buildFilterPdf("/FlateDecode", flatedPii, {
      version: "1.4",
      beforeObj: "% stream\n",
      streamEol: " \n",
    });
    await expectBlocked("smuggle.pdf", commentSmuggledPii, PDF_MIME);
    const commentSmuggledEncrypt = Buffer.from(
      "%PDF-1.4\n% stream\ntrailer << /Encrypt 2 0 R >>\n% endstream\n%%EOF\n",
      "latin1",
    );
    await expectUnscannable("smuggle-enc.pdf", commentSmuggledEncrypt, PDF_MIME);

    // P1-1: PDF #XX hex-name encoding cannot bypass /Encrypt or /FlateDecode
    const hexEncPdf = Buffer.from("%PDF-1.4\ntrailer << /#45ncrypt 2 0 R >>\n%%EOF\n", "latin1");
    await expectUnscannable("hex-enc.pdf", hexEncPdf, PDF_MIME);
    const hexFlateDict = `/#46ilter /#46lateDecode /#4cength ${flatedPii.length}`;
    await expectBlocked("hex-flate.pdf", buildPdfStream(hexFlateDict, flatedPii, { version: "1.4" }), PDF_MIME);

    // P1-1: Unsupported non-image compression filters fail closed
    const badFilters = [
      "/ASCII85Decode",
      "/LZWDecode",
      "/RunLengthDecode",
      "/ASCIIHexDecode",
      "[/ASCII85Decode /FlateDecode]",
    ];
    for (const filterExpr of badFilters) {
      const pdf = buildFilterPdf(filterExpr, Buffer.from("ABCDEFGH", "latin1"), { version: "1.4" });
      await expectUnscannable("filter.pdf", pdf, PDF_MIME);
    }

    // P1-1 false-positive guard 1: benign .md/.ts/.diff mentioning %PDF-, stream\n, and /Encrypt passes cleanly
    const benignDoc = Buffer.from(
      "# Notes\nWe inspect %PDF-1.4 files for /Encrypt and stream\nendstream markers.\n",
      "utf8",
    );
    await expectAllowed("notes.md", benignDoc, "text/markdown");

    // P1-1 false-positive guard 2: benign PDF with /FlateDecode text followed closely by /DCTDecode JPEG image passes cleanly
    const flatedBenign = deflateSync(Buffer.from("BT (Release summary) Tj ET", "utf8"));
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const imagePdf = Buffer.concat([
      buildFilterPdf("/FlateDecode", flatedBenign, { version: "1.4", suffix: "" }),
      Buffer.from(
        `2 0 obj\n<< /Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`,
        "latin1",
      ),
      jpegBytes,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    await expectAllowed("with-photo.pdf", imagePdf, PDF_MIME);

    // P2-1: Uncompressed PDF hex strings (<...>), octal escapes (\ddd), and line continuations are decoded and blocked
    const hexEmail = Buffer.from("alice@hex-stream.example", "latin1").toString("hex");
    const hexStreamBody = Buffer.from(`BT <${hexEmail}> Tj ET`, "latin1");
    const hexStrPdf = buildPdfStream(`/Length ${hexStreamBody.length}`, hexStreamBody, { version: "1.4" });
    await expectBlocked("hex-str.pdf", hexStrPdf, PDF_MIME);
    await expectBlocked("octal.pdf", buildPdf("BT (\\141lice@octal-\\\ncont.example) Tj ET"), PDF_MIME);

    // P0-1 + P2-1: Unclosed '<' in FlateDecode stream is strictly O(N) (<100ms for 200 KiB) and '<<' is skipped cleanly
    const dosPdf = buildFlatePdf(Buffer.from("< ".repeat(100_000), "latin1"), { version: "1.4" });
    const t0 = performance.now();
    await expectAllowed("unclosed-lt.pdf", dosPdf, PDF_MIME);
    expect(performance.now() - t0).toBeLessThan(200);

    // P1-1: Dictionary /Filter & /Length shadowing and >64 KiB truncation bypasses cannot fail open
    const flatedShadowPii = deflateSync(Buffer.from("BT (alice@shadow-bypass.example) Tj ET", "utf8"));
    const wrapFlate = (dictBody: string) => buildPdfStream(dictBody, flatedShadowPii, { version: "1.4" });
    const flateTail = `/Filter /FlateDecode /Length ${flatedShadowPii.length}`;
    // 1-3: Literal string, nested dict, and name #2f shadowing
    await expectBlocked("lit-shadow.pdf", wrapFlate(`/Info (/Filter /DCTDecode) ${flateTail}`), PDF_MIME);
    await expectBlocked("nest-shadow.pdf", wrapFlate(`/Meta << /Filter /DCTDecode >> ${flateTail}`), PDF_MIME);
    await expectBlocked("hex-slash.pdf", wrapFlate(`/X#2fFilter /DCTDecode ${flateTail}`), PDF_MIME);
    // 4. >64 KiB dictionary padding (both literal string and multi-key dict) fails closed
    await expectUnscannable("pad-lit.pdf", wrapFlate(`/Pad (${"A".repeat(66_000)}) ${flateTail}`), PDF_MIME);
    await expectUnscannable("pad-keys.pdf", wrapFlate(`${"/K 1 ".repeat(14_000)}${flateTail}`), PDF_MIME);
    // 5. /Length shadowing via literal string (/Info (/Length 0) /Length realLen)
    const hexShadowEmail = Buffer.from("alice@len-shadow.example", "latin1").toString("hex");
    const lenShadowBody = `% endstream\nBT <${hexShadowEmail}> Tj ET`;
    const lenShadowPdf = buildPdfStream(
      `/Info (/Length 0) /Length ${lenShadowBody.length}`,
      Buffer.from(lenShadowBody, "latin1"),
      { version: "1.4" },
    );
    await expectBlocked("len-shadow.pdf", lenShadowPdf, PDF_MIME);
    // 6. Duplicate /Filter, duplicate /Length, indirect /Filter, or malformed dict fail closed
    for (const badDict of [
      `/Filter /DCTDecode /Filter /FlateDecode /Length ${flatedShadowPii.length}`,
      `/Length 0 /Length ${flatedShadowPii.length} /Filter /FlateDecode`,
      `/Filter 9 0 R /Length ${flatedShadowPii.length}`,
      `/Filter [/FlateDecode 9 0 R] /Length ${flatedShadowPii.length}`,
    ]) {
      await expectUnscannable("bad-dict.pdf", wrapFlate(badDict), PDF_MIME);
    }

    // P1-2: Dead-zone unclosed '(' or '<<' (and wrapped closed '(' / '<<') fail closed instead of desyncing
    for (const prefix of ["(\n", "<<\n"]) {
      const desyncFlate = buildFilterPdf("/FlateDecode", flatedShadowPii, { version: "1.4", beforeObj: prefix });
      await expectUnscannable("desync-flate.pdf", desyncFlate, PDF_MIME);
      const desyncEncrypt = Buffer.from(`%PDF-1.4\n${prefix}trailer << /Encrypt 2 0 R >>\n%%EOF\n`, "latin1");
      await expectUnscannable("desync-enc.pdf", desyncEncrypt, PDF_MIME);
    }
    const closedParenSmuggle = buildFilterPdf("/FlateDecode", flatedShadowPii, {
      version: "1.4",
      beforeObj: "(\n",
      suffix: ")\n%%EOF\n",
    });
    await expectUnscannable("closed-paren.pdf", closedParenSmuggle, PDF_MIME);

    // P1-1/P1-2 (R3): Benign dictionary metadata strings containing '1 0 obj', 'endstream', or 'trailer' pass cleanly
    const benignMetaPdf = buildFilterPdf("/FlateDecode", flatedBenign, {
      version: "1.4",
      beforeObj:
        "1 0 obj\n<< /Title (Report on 1 0 obj) /Subject (Handling endstream markers) "
        + "/Note (Hello\ntrailer notes) >>\nendobj\n",
      objHeader: "2 0 obj",
    });
    await expectAllowed("benign-meta.pdf", benignMetaPdf, PDF_MIME);

    for (const deadZoneSmuggle of [
      Buffer.from("%PDF-1.4\n(xref 0 1 0000000000 65535 f trailer << /Encrypt 2 0 R >>)\n%%EOF\n", "latin1"),
      buildFilterPdf("/FlateDecode", flatedShadowPii, {
        version: "1.4",
        objHeader: "(1%\n0%\nobj",
        endStreamPrefix: ")\n",
      }),
      Buffer.from("%PDF-1.4\n<< /X (xref 0 1 trailer << /Encrypt 2 0 R >>) >>\n%%EOF\n", "latin1"),
    ]) {
      await expectUnscannable("deadzone.pdf", deadZoneSmuggle, PDF_MIME);
    }

    // P1-3 (R3): Indirect /Length 5 0 R and /Length +N do not truncate uncompressed streams at '% endstream'
    const indirectEndstreamPdf = buildPdfStream("/Length 5 0 R", Buffer.from(lenShadowBody, "latin1"), {
      version: "1.4",
      suffix: `5 0 obj\n${lenShadowBody.length}\nendobj\n%%EOF\n`,
    });
    await expectBlocked("indirect-endstream.pdf", indirectEndstreamPdf, PDF_MIME);
    const plusLenPdf = buildPdfStream(`/Length +${lenShadowBody.length}`, Buffer.from(lenShadowBody, "latin1"), {
      version: "1.4",
    });
    await expectBlocked("plus-len.pdf", plusLenPdf, PDF_MIME);

    // P2-1 (R3): /DCTDecode and /JPXDecode streams with non-image payloads (e.g. wrapped PDF objects) fail closed
    const fakeDctPayload = Buffer.concat([
      Buffer.from(`2 0 obj << /Filter /FlateDecode /Length ${flatedShadowPii.length} >> stream\n`, "latin1"),
      flatedShadowPii,
      Buffer.from("\nendstream endobj", "latin1"),
    ]);
    await expectUnscannable("fake-dct.pdf", buildFilterPdf("/DCTDecode", fakeDctPayload, { version: "1.4" }), PDF_MIME);
    const fakeJpxPdf = buildFilterPdf("/JPXDecode", Buffer.from("NOTAJ2K!", "latin1"), { version: "1.4" });
    await expectUnscannable("fake-jpx.pdf", fakeJpxPdf, PDF_MIME);
    const validJpxBytes = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20]);
    await expectAllowed("valid-jpx.pdf", buildFilterPdf("/JPXDecode", validJpxBytes, { version: "1.4" }), PDF_MIME);

    // R4 closeout: P0-1 single-line "endstream %" without newline is strictly O(N) (<100ms for 200 KiB)
    const endstreamDosBody = "endstream % ".repeat(17_000);
    const endstreamDosPdf = buildPdfStream("/Length 5 0 R", Buffer.from(endstreamDosBody, "latin1"), {
      version: "1.4",
      suffix: `5 0 obj\n${endstreamDosBody.length}\nendobj\n%%EOF\n`,
    });
    const tEndstream = performance.now();
    await expectAllowed("endstream-dos.pdf", endstreamDosPdf, PDF_MIME);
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
      await expectUnscannable("comment-smuggle.pdf", commentSmuggle, PDF_MIME);
    }

    // P1-2: Embedded '% endstream endobj' inside indirect-/Length stream fails closed when orphan endstream hits top-level
    const embeddedEndobjPdf = buildPdfStream(
      "/Length 5 0 R",
      Buffer.from(`% endstream endobj\nBT <${hexShadowEmail}> Tj ET`, "latin1"),
      { version: "1.4", suffix: "5 0 obj\n99\nendobj\n%%EOF\n" },
    );
    await expectUnscannable("embedded-endobj.pdf", embeddedEndobjPdf, PDF_MIME);

    // P1-3: Polyglot image streams wrapping PDF objects fail closed
    const polyglotDctPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0x0a]), fakeDctPayload]);
    const polyglotDctPdf = buildFilterPdf("/DCTDecode", polyglotDctPayload, { version: "1.4" });
    await expectUnscannable("polyglot-dct.pdf", polyglotDctPdf, PDF_MIME);
    const polyglotJbigPayload = Buffer.from("2 0 obj << /Filter /FlateDecode >> stream\nABC", "latin1");
    const polyglotJbigPdf = buildFilterPdf("/JBIG2Decode", polyglotJbigPayload, { version: "1.4" });
    await expectUnscannable("polyglot-jbig2.pdf", polyglotJbigPdf, PDF_MIME);

    // P2-1: Benign top-level indirect string objects with '/' (URLs, dates) pass cleanly
    const benignUrlObjPdf = Buffer.from(
      "%PDF-1.4\n5 0 obj\n(https://example.com/docs/2026/12/23)\nendobj\n%%EOF\n",
      "latin1",
    );
    await expectAllowed("url-obj.pdf", benignUrlObjPdf, PDF_MIME);

    // Valid real-world PDF features: indirect /Length 5 0 R, /Resources 4 0 R,
    // hex /ID <4142>, empty hex <>, << /MCID 0 >>.
    const markedBenign = deflateSync(Buffer.from("/P << /MCID 0 >> BDC BT (Benign report) Tj ET EMC", "utf8"));
    const indirectLenPdf = buildPdfStream(
      "/Filter [/FlateDecode] /DecodeParms [<< /Predictor 1 /Hex <4142> >>] "
      + "/Resources 4 0 R /Count 1 /ID <4142> /Length 5 0 R /EmptyHex <>",
      markedBenign,
      { version: "1.4", suffix: `5 0 obj\n${markedBenign.length}\nendobj\n%%EOF\n` },
    );
    await expectAllowed("real-world.pdf", indirectLenPdf, PDF_MIME);

    // Additional PDF parser coverage: UTF-16BE BOM hex string, literal escapes, raw deflate, BOM-prefixed %PDF-1.7
    const utf16BeEmail = encodeUtf16BeHex("alice@utf16.example");
    const utf16Body = Buffer.from(`BT <${utf16BeEmail}> Tj ET`, "latin1");
    const utf16Pdf = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf, 0x20]),
      buildPdfStream(`/Length ${utf16Body.length}`, utf16Body),
    ]);
    await expectBlocked("utf16.bin", utf16Pdf);
    const rawDeflatePii = deflateRawSync(
      Buffer.from("BT % comment\n((note) alice@raw-\\\r\ndeflate.example\\n\n) Tj ET", "latin1"),
    );
    const rawDeflatePdf = buildFilterPdf("/Fl", rawDeflatePii, {
      version: "1.4",
      streamEol: "\r\n",
      endStreamPrefix: "\r\n",
    });
    await expectBlocked("raw.pdf", rawDeflatePdf, PDF_MIME);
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
      await expectUnscannable("bad.pdf", Buffer.from(invalidPdf, "latin1"), PDF_MIME);
    }
    // MIME-based detection for unsupported archives and PDFs + non-numeric /Length + empty hex <> + PDF quota limits
    await expectUnscannable("blob.bin", Buffer.from("plain"), "application/x-bzip2");
    const mimePdf = Buffer.from("1 0 obj\n<< /Length null >>\nstream\nBT <> Tj ET\nendstream\nendobj\n", "latin1");
    await expectAllowed("blob.bin", mimePdf, PDF_MIME);
    const delimLenPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Length (0) >>\nstream\nBT (ok) Tj ET\nendstream\nendobj\n",
      "latin1",
    );
    await expectAllowed("delim-len.pdf", delimLenPdf, PDF_MIME);
    await expectPiiErrorCode(
      scanArchiveBytes(benignPdf, "pdf", "many.pdf", 0, { totalBytes: 0, totalEntries: 512 }, NOOP_SCAN_CALLBACKS),
      "PII_ARCHIVE_UNSCANNABLE",
    );
    const fullBytesQuota = { totalBytes: 50 * 1024 * 1024, totalEntries: 0 };
    await expectPiiErrorCode(
      scanArchiveBytes(benignPdf, "pdf", "full.pdf", 0, fullBytesQuota, NOOP_SCAN_CALLBACKS),
      "PII_ARCHIVE_UNSCANNABLE",
    );
  });

  it("blocks PDF /DecodeParms PNG/TIFF predictors, indirect /DecodeParms, and 1024-byte preamble PDFs without breaking .md/.ts prose", async () => {
    const { expectAllowed, expectBlocked, expectUnscannable } = createUploadHarness(botId);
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
      buildFilterPdf("/FlateDecode", streamBytes, { extraDict: dictExtra });

    const secretPdfText = padToRows("BT (contact secret-pred@example.com for keys) Tj ET");
    const benignPdfText = padToRows("BT (Quarterly summary with no sensitive data) Tj ET");

    // 1. PNG Sub/Up/Average/Paeth/Optimum and TIFF Predictor 2 (/DP shorthand) all unfilter and block PII!
    const predCases: ReadonlyArray<readonly [string, string, Buffer]> = [
      ["png-sub", `/DecodeParms << /Predictor 11 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [1])],
      ["png-up", `/DecodeParms << /Predictor 12 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [2])],
      ["png-avg", `/DecodeParms << /Predictor 13 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [3])],
      ["png-paeth", `/DecodeParms << /Predictor 14 /Columns ${cols} >>`, encodePngPredictor(secretPdfText, [4])],
      [
        "png-opt",
        `/DecodeParms << /Predictor 15 /Columns ${cols} >>`,
        encodePngPredictor(secretPdfText, [0, 1, 2, 3, 4]),
      ],
      ["tiff-dp", `/DP << /Predictor 2 /Columns ${cols} >>`, encodeTiff2(secretPdfText)],
    ];
    for (const [label, dictExtra, encoded] of predCases) {
      const deflated = deflateSync(encoded);
      expect(encoded.toString("latin1"), label).not.toContain("secret-pred@example.com");
      await expectBlocked(`${label}.pdf`, buildPredPdf(dictExtra, deflated), PDF_MIME);
    }

    // Benign PNG Sub predicted PDF passes cleanly (no false positives on Chrome/macOS PDFs)
    const benignSub = deflateSync(encodePngPredictor(benignPdfText, [1]));
    const benignPredPdf = buildPredPdf(`/DecodeParms << /Predictor 11 /Columns ${cols} >>`, benignSub);
    await expectAllowed("chrome-benign.pdf", benignPredPdf, PDF_MIME);

    // Indirect/unsupported/duplicate /DecodeParms fail closed PII_ARCHIVE_UNSCANNABLE
    for (const badParms of [
      "/DecodeParms 9 0 R",
      `/DecodeParms << /Predictor 99 /Columns ${cols} >>`,
      `/DecodeParms << /Predictor 11 /BitsPerComponent 4 /Columns ${cols} >>`,
      `/DecodeParms << /Predictor 1 >> /DP << /Predictor 11 /Columns ${cols} >>`,
    ]) {
      await expectUnscannable("bad-dp.pdf", buildPredPdf(badParms, benignSub), PDF_MIME);
    }

    // 2. 4-byte non-whitespace preamble before %PDF-1.7 on .dat catches deflated PII
    const flatedPreamblePii = deflateSync(Buffer.from("BT (owner@preamble-pdf.example) Tj ET", "utf8"));
    const corePdf = buildFilterPdf("/FlateDecode", flatedPreamblePii);
    for (const preamble of [Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.from("JUNK", "latin1")]) {
      await expectBlocked("hidden.dat", Buffer.concat([preamble, corePdf]));
    }

    // 2b. Full-buffer PDF preamble detection across text/plain, 4.1 KiB comment, ASCII85, and 65.5 KiB comment
    const txtComment4kPdf = buildFilterPdf("/FlateDecode", flatedPreamblePii, {
      preamble: "JUNK",
      beforeObj: `% ${"A".repeat(4100)}\n`,
    });
    await expectBlocked("notes.txt", txtComment4kPdf, "text/plain");
    const ascii85Pdf = buildFilterPdf("[/ASCII85Decode /FlateDecode]", Buffer.from("GarbAgeAscii", "latin1"), {
      preamble: "JUNK",
    });
    await expectUnscannable("notes.txt", ascii85Pdf, "text/plain");
    const datComment65kPdf = buildFilterPdf("/FlateDecode", flatedPreamblePii, {
      preamble: "JUNK",
      beforeObj: `% ${"B".repeat(65_536)}\n`,
    });
    await expectBlocked("payload.dat", datComment65kPdf);

    // 2c. PDF obj headers using PDF %comments or delimiters before num still detect preamble PDFs
    for (const [label, objHeader] of [
      ["comment-obj", "1%c\n0%c\nobj"],
      ["delim-obj", "()1 0 obj"],
    ] as const) {
      const trickyPdf = buildFilterPdf("/FlateDecode", flatedPreamblePii, { preamble: "JUNK", objHeader });
      await expectBlocked(`${label}.dat`, trickyPdf);
    }

    // Plain-text .md and .ts files mentioning %PDF-1.7 + PDF tokens in prose MUST NOT trigger PDF fail-closed errors
    const tsProse = Buffer.from(
      'const sample = "%PDF-1.7\\n1 0 obj\\n<< /Filter /FlateDecode /Encrypt 2 0 R >>\\nstream\\nendstream\\n%%EOF";\n',
      "utf8",
    );
    await expectAllowed("scanner.ts", tsProse, "application/typescript");
    await expectAllowed("guide.md", tsProse, "text/markdown");
  });

  it("tightens GZIP magic to RFC 1952 for raw PDF pixels while failing closed on all corrupt/polyglot nested GZIP vectors", async () => {
    const { expectAllowed, expectBlocked, expectUnscannable } = createUploadHarness("bot-pdf-gzip-fp");
    const makePdfWithFlateStream = (rawPayload: Buffer): Buffer => buildFlatePdf(rawPayload, { version: "1.4" });

    // 1. Raw RGB image pixels starting with 0x1f 0x8b (non-0x08 CM) must NOT match RFC-1952 GZIP magic
    for (const [label, pixels] of [
      ["rgb-cm-00", Buffer.from([0x1f, 0x8b, 0x00, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])],
      ["rgb-cm-99", Buffer.from([0x1f, 0x8b, 0x99, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88])],
    ] as const) {
      await expectAllowed(`${label}.pdf`, makePdfWithFlateStream(pixels), PDF_MIME);
    }

    // 2. Real GZIP payload containing PII nested inside a PDF FlateDecode stream is decompressed and blocked
    const realGzipPii = gzipSync(Buffer.from("Contact alice@example.com inside nested gzip", "utf8"));
    await expectBlocked("real-gz.pdf", makePdfWithFlateStream(realGzipPii), PDF_MIME);

    // 3. All 5 corrupt/trailing/truncated/polyglot nested GZIP vectors MUST fail closed with PII_ARCHIVE_UNSCANNABLE
    const gzWithTrailingByte = Buffer.concat([realGzipPii, Buffer.from("X")]);
    const gzBadCrc = Buffer.from(realGzipPii);
    gzBadCrc[gzBadCrc.length - 8] = (gzBadCrc[gzBadCrc.length - 8]! ^ 0xff) & 0xff;
    const gzTruncated = realGzipPii.subarray(0, realGzipPii.length - 1);
    const cleanZip = Buffer.from(zipSingleText("ok.txt", "clean"));

    const failClosedVectors: readonly (readonly [string, Buffer, string])[] = [
      ["pdf-stream-gz+X.pdf", makePdfWithFlateStream(gzWithTrailingByte), PDF_MIME],
      ["pdf-stream-gz-badCrc.pdf", makePdfWithFlateStream(gzBadCrc), PDF_MIME],
      ["pdf-stream-gz-trunc.pdf", makePdfWithFlateStream(gzTruncated), PDF_MIME],
      ["zip-slack-gz+X.zip", Buffer.concat([cleanZip, gzWithTrailingByte]), ZIP_MIME],
      ["tgz-nested-gz+X.tgz", gzipSync(gzWithTrailingByte), GZIP_MIME],
    ];
    for (const [filename, payload, contentType] of failClosedVectors) {
      await expectUnscannable(filename, payload, contentType);
    }
  });

  it("blocks dual-EOCD, unreferenced gaps, and overlaps while allowing DD and nested stored ZIPs", async () => {
    const { expectAllowed, expectUnscannable } = createUploadHarness(botId);

    // 1. Exact dual-EOCD differential ZIP: [clean @ 0] + [deflated secret @ A] + [secret CD @ B]
    //    + [clean CD @ C] + [EOCD #1 -> C, commentLen=23] + [EOCD #2 -> B, commentLen=0] + [0x20]
    const cleanEntry = makeZipLocal("page/index.html", Buffer.from("<h1>Clean page</h1>"), { method: 0 });
    const secretBody = Buffer.from(
      `${"<div>padding for raw deflate compression </div>\n".repeat(16)}<p>ceo@dual-eocd.example</p>`,
    );
    const secretEntry = makeZipLocal("page/index.html", secretBody, { method: 8 });
    const offsetA = cleanEntry.record.byteLength;
    const offsetB = offsetA + secretEntry.record.byteLength;
    const secretCd = makeZipCd(secretEntry, offsetA);
    const offsetC = offsetB + secretCd.byteLength;
    const cleanCd = makeZipCd(cleanEntry, 0);
    const eocd2 = makeZipEocd(1, secretCd.byteLength, offsetB);
    const eocd1 = makeZipEocd(1, cleanCd.byteLength, offsetC, Buffer.concat([eocd2, Buffer.from([0x20])]));
    const dualEocdZip = Buffer.concat([cleanEntry.record, secretEntry.record, secretCd, cleanCd, eocd1]);
    expect(dualEocdZip.toString("latin1")).not.toContain("ceo@dual-eocd.example");
    await expectUnscannable("dual.zip", dualEocdZip, ZIP_MIME);

    // 2. Single-EOCD ZIP with hidden deflated secret in unreferenced gap between local record and CD
    const gapBeforeCd = Buffer.concat([
      cleanEntry.record,
      secretEntry.record,
      cleanCd,
      makeZipEocd(1, cleanCd.byteLength, offsetB),
    ]);
    await expectUnscannable("gap-cd.zip", gapBeforeCd, ZIP_MIME);

    // 3. Unreferenced gap between two local records, gap after CD, overlap, and EOCD signature in comment
    const secondClean = makeZipLocal("page/app.js", Buffer.from("console.log(1);"), { method: 0 });
    const gapBetweenLocals = Buffer.concat([
      cleanEntry.record,
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      secondClean.record,
      makeZipCd(cleanEntry, 0),
      makeZipCd(secondClean, cleanEntry.record.byteLength + 4),
      makeZipEocd(
        2,
        makeZipCd(cleanEntry, 0).byteLength + makeZipCd(secondClean, 0).byteLength,
        cleanEntry.record.byteLength + 4 + secondClean.record.byteLength,
      ),
    ]);
    await expectUnscannable("gap-mid.zip", gapBetweenLocals, ZIP_MIME);

    const gapAfterCd = Buffer.concat([
      cleanEntry.record,
      cleanCd,
      Buffer.from("TAIL"),
      makeZipEocd(1, cleanCd.byteLength, cleanEntry.record.byteLength),
    ]);
    await expectUnscannable("gap-eocd.zip", gapAfterCd, ZIP_MIME);

    const overlapCd = Buffer.concat([makeZipCd(cleanEntry, 0), makeZipCd(cleanEntry, 0)]);
    const overlappingZip = Buffer.concat([
      cleanEntry.record,
      overlapCd,
      makeZipEocd(2, overlapCd.byteLength, cleanEntry.record.byteLength),
    ]);
    await expectUnscannable("overlap.zip", overlappingZip, ZIP_MIME);

    const commentSigZip = Buffer.concat([
      cleanEntry.record,
      cleanCd,
      makeZipEocd(1, cleanCd.byteLength, cleanEntry.record.byteLength, Buffer.from([0x50, 0x4b, 0x05, 0x06])),
    ]);
    await expectUnscannable("comment-sig.zip", commentSigZip, ZIP_MIME);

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
      const dirEntry = makeZipLocal("page/", Buffer.alloc(0), { method: 0 });
      const fileEntry = makeZipLocal("page/index.html", Buffer.from("<h1>Streamed report</h1>".repeat(4)), {
        method: 8,
        flags: 0x0008,
        zeroLocalSizes: true,
      });
      const dd = buildDd(ddKind, fileEntry.crc, fileEntry.compressedLen, fileEntry.uncompressedLen);
      const fileOffset = dirEntry.record.byteLength;
      const cdOffset = fileOffset + fileEntry.record.byteLength + dd.byteLength;
      const cd = Buffer.concat([makeZipCd(dirEntry, 0), makeZipCd(fileEntry, fileOffset)]);
      return Buffer.concat([dirEntry.record, fileEntry.record, dd, cd, makeZipEocd(2, cd.byteLength, cdOffset)]);
    };
    for (const kind of ["sig16", "raw12", "sig24", "raw20"] as const) {
      await expectAllowed(`stream-${kind}.zip`, buildDataDescZip(kind), ZIP_MIME);
    }
    await expectUnscannable("stream-bogus.zip", buildDataDescZip("bogus"), ZIP_MIME);

    // 5. Benign nested stored .zip inside a ZIP passes cleanly (its inner EOCD is before outer EOCD)
    const cleanInnerZip = Buffer.from(zipSingleText("hello.txt", "clean inner", "inner"));
    const outerStoredZip = buildSingleEntryZip({ name: "assets/nested.zip", payload: cleanInnerZip, method: 0 });
    await expectAllowed("nested-stored.zip", outerStoredZip, ZIP_MIME);
  });

  it("blocks PDF+ZIP polyglots, unvalidated image filters, JPEG ZIP markers, and non-stream PDF strings", async () => {
    const { upload, expectAllowed, expectBlocked, expectUnscannable } = createUploadHarness(botId);
    const secretHtml = "<div>padding for deflate compression </div>\n".repeat(20) + "<p>polyglot@secret-zip.example</p>";
    const secretZip = Buffer.from(zipSingleText("index.html", secretHtml));
    expect(secretZip.toString("latin1")).not.toContain("polyglot@secret-zip.example");

    // (a) PDF+ZIP polyglot with /Filter /CCITTFaxDecode + DEFLATE ZIP canary is blocked across .zip, .pdf, and .bin
    const ccittZipPolyglot = buildFilterPdf("/CCITTFaxDecode", secretZip);
    for (const [name, mime] of [
      ["archive.zip", ZIP_MIME],
      ["report.pdf", PDF_MIME],
      ["blob.bin", OCTET_MIME],
    ] as const) {
      await expectBlocked(name, ccittZipPolyglot, mime);
    }

    // Clean PDF + DEFLATE secret ZIP appended after %%EOF is blocked with PII_BLOCKED
    const cleanPdf = buildFlatePdf("BT (Quarterly summary) Tj ET");
    await expectBlocked("report.pdf", Buffer.concat([cleanPdf, secretZip]), PDF_MIME);

    // Clean PDF + clean ZIP (and clean PDF + empty EOCD) polyglots fail closed with PII_ARCHIVE_UNSCANNABLE
    const cleanZip = Buffer.from(zipSingleText("index.html", "<h1>Clean</h1>"));
    await expectUnscannable("polyglot-clean.pdf", Buffer.concat([cleanPdf, cleanZip]), PDF_MIME);
    await expectUnscannable("polyglot-empty-zip.pdf", Buffer.concat([cleanPdf, makeZipEocd(0, 0, 0)]), PDF_MIME);

    // Mismatched container filename/MIME (clean PDF declared as .zip, or clean ZIP declared as .pdf) fails closed
    await expectUnscannable("fake.zip", cleanPdf, ZIP_MIME);
    await expectUnscannable("fake.pdf", cleanZip, PDF_MIME);

    // Legitimate normal ZIP containing a stored (method 0) clean PDF still passes
    const zipWithStoredPdf = buildSingleEntryZip({ name: "docs/clean.pdf", payload: cleanPdf, method: 0 });
    await expectAllowed("bundle.zip", zipWithStoredPdf, ZIP_MIME);

    // (b) /CCITTFaxDecode, /CCF, and /JBIG2Decode streams with raw PII fail closed with a clear image-filter reason
    const rawPiiBytes = Buffer.from("Contact alice@fax-stream.example immediately", "utf8");
    for (const filter of ["/CCITTFaxDecode", "/CCF", "/JBIG2Decode"]) {
      await expect(upload("fax.pdf", buildFilterPdf(filter, rawPiiBytes), PDF_MIME)).rejects.toMatchObject({
        code: "PII_ARCHIVE_UNSCANNABLE",
        message: expect.stringContaining(`unsupported PDF image filter (${filter})`),
      });
    }

    // /DCTDecode JPEG stream smuggling PK\x03\x04 or PK\x05\x06 fails closed with PII_ARCHIVE_UNSCANNABLE
    for (const sig of [Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from([0x50, 0x4b, 0x05, 0x06])]) {
      const jpegWithPk = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
        sig,
        Buffer.from([0xff, 0xd9]),
      ]);
      await expectUnscannable("jpeg-pk.pdf", buildFilterPdf("/DCTDecode", jpegWithPk), PDF_MIME);
    }

    // (c) Non-stream PDF hex strings & literal strings in metadata/dicts/objects are decoded and blocked
    const hexCanary = Buffer.from("alice@hex-title.example", "latin1").toString("hex");
    const utf16Canary = encodeUtf16BeHex("alice@utf16-title.example");
    const utf8Canary = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("\u624b\u673a: 13812345678", "utf8"),
    ]).toString("hex");
    const utf16LitAuthor = Array.from("alice@utf16.example").map((ch) => `\\000${ch}`).join("");
    for (const [label, infoDict] of [
      ["hex-ascii", `<< /Title <${hexCanary}> >>`],
      ["hex-utf16be", `<< /Title <${utf16Canary}> >>`],
      ["hex-utf8-bom", `<< /Title <${utf8Canary}> >>`],
      ["lit-plain", "<< /Subject (Contact\r\nalice@lit-subject.example) >>"],
      ["lit-octal-cont", "<< /Subject (\\141lice@lit-\\\noctal.example\\n) >>"],
      ["lit-utf16be", `<< /Author (\\376\\377${utf16LitAuthor}) >>`],
    ] as const) {
      const metaPdf = Buffer.from(`%PDF-1.7\n1 0 obj\n${infoDict}\nendobj\n%%EOF\n`, "latin1");
      await expectBlocked(`${label}.pdf`, metaPdf, PDF_MIME);
    }
    const topLevelHexPdf = Buffer.from(`%PDF-1.7\n1 0 obj\n<${hexCanary}>\nendobj\n%%EOF\n`, "latin1");
    await expectBlocked("top-hex.pdf", topLevelHexPdf, PDF_MIME);

    // Bounded O(N) non-stream string flushing across >16 KiB of benign metadata still catches trailing canary quickly
    const buildMetaBlock = (offset: number) =>
      Array.from(
        { length: 220 },
        (_, idx) => `/K${offset + idx} (Benign metadata value number ${offset + idx} for test)`,
      ).join("\n");
    const largeMetaPdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Title (Summary) >>\nendobj\n`
      + `2 0 obj\n<< ${buildMetaBlock(0)} >>\nendobj\n`
      + `3 0 obj\n<< ${buildMetaBlock(220)} /Author <${hexCanary}> >>\nendobj\n%%EOF\n`,
      "latin1",
    );
    const tMeta = performance.now();
    await expectBlocked("large-meta.pdf", largeMetaPdf, PDF_MIME);
    expect(performance.now() - tMeta).toBeLessThan(500);

    // Non-stream decoded text exceeding ARCHIVE_MAX_TOTAL_BYTES fails closed with PII_ARCHIVE_UNSCANNABLE
    const overflowPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Title (overflow) >>\nendobj\n%%EOF\n", "latin1");
    const overflowQuota = { totalBytes: 50 * 1024 * 1024, totalEntries: 0 };
    await expectPiiErrorCode(
      scanArchiveBytes(overflowPdf, "pdf", "overflow.pdf", 0, overflowQuota, NOOP_SCAN_CALLBACKS),
      "PII_ARCHIVE_UNSCANNABLE",
    );

    // Chained image-only filters ([/DCTDecode /JPXDecode]) fail closed with PII_ARCHIVE_UNSCANNABLE
    const cleanJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    await expectUnscannable("chained-img.pdf", buildFilterPdf("[/DCTDecode /JPXDecode]", cleanJpeg), PDF_MIME);

    // (d) Normal valid JPEG /DCTDecode PDF with realistic metadata (/CreationDate, /ID, /Title) passes cleanly
    const validJpegPdf = buildPdfStream(
      `/Type /XObject /Subtype /Image /Filter /DCTDecode /Length ${cleanJpeg.length}`,
      cleanJpeg,
      {
        beforeObj:
          "1 0 obj\n<< /Title (Quarterly Design Review) /CreationDate (D:20261226023915+08'00') >>\nendobj\n",
        objHeader: "2 0 obj",
        suffix:
          "trailer\n<< /ID [<a1b2c3d4e5f678901234567890abcdef> <a1b2c3d4e5f678901234567890abcdef>] >>\n%%EOF\n",
      },
    );
    await expectAllowed("photo-report.pdf", validJpegPdf, PDF_MIME);

    // R2 P0/P1-1: ZIP-first polyglots hiding %PDF-1.7 + /FlateDecode PII in ZIP metadata regions are blocked
    const flatedZipMetaPii = deflateSync(Buffer.from("BT (alice@zip-meta-pdf.example) Tj ET", "utf8"));
    const embeddedSecretPdf = buildFilterPdf("/FlateDecode", flatedZipMetaPii);
    const cleanTxt = Buffer.from("clean");
    for (const [label, zipBytes] of [
      ["local-extra", buildSingleEntryZip({ name: "ok.txt", payload: cleanTxt, localExtra: embeddedSecretPdf })],
      ["cd-extra", buildSingleEntryZip({ name: "ok.txt", payload: cleanTxt, cdExtra: embeddedSecretPdf })],
      ["entry-comment", buildSingleEntryZip({ name: "ok.txt", payload: cleanTxt, entryComment: embeddedSecretPdf })],
      [
        "archive-comment",
        buildSingleEntryZip({ name: "ok.txt", payload: cleanTxt, archiveComment: embeddedSecretPdf }),
      ],
    ] as const) {
      await expectBlocked(`${label}.zip`, zipBytes, ZIP_MIME);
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
    await expectUnscannable("split-meta.zip", splitZipMetaPdf, ZIP_MIME);

    // R3 P0-1: %PDF-1.7 header in ZIP localName/entryName and cross-boundary localExtra+stored split fail closed
    const localNameSplitZip = buildSingleEntryZip({ name: "%PDF-1.7\n%", payload: splitPdfBody });
    await expectUnscannable("name-pdf.zip", localNameSplitZip, ZIP_MIME);
    const crossBoundarySplitZip = buildSingleEntryZip({
      name: "a.bin",
      localExtra: Buffer.from("ABCD%PDF", "latin1"),
      payload: Buffer.concat([Buffer.from("-1.7\n", "latin1"), splitPdfBody]),
    });
    await expectUnscannable("cross-split.zip", crossBoundarySplitZip, ZIP_MIME);

    // Mid-entry %PDF-1.7 in entry1 + PDF object body in entry2 fails closed (only start-of-entry stored PDFs are exempt)
    const e1 = makeZipLocal("p1.bin", Buffer.from("junk%PDF-1.7\n%", "latin1"));
    const e2 = makeZipLocal("p2.bin", splitPdfBody);
    const twoEntryCd = Buffer.concat([makeZipCd(e1, 0), makeZipCd(e2, e1.record.byteLength)]);
    const twoEntryEocd = makeZipEocd(2, twoEntryCd.byteLength, e1.record.byteLength + e2.record.byteLength);
    await expectUnscannable(
      "mid-entry-split.zip",
      Buffer.concat([e1.record, e2.record, twoEntryCd, twoEntryEocd]),
      ZIP_MIME,
    );

    // R2 P1-2: Uncompressed PDF stream (filters.length === 0) recursively scans embedded GZIP & >64 KiB padded ZIP
    const gzStreamPii = gzipSync(Buffer.from("Contact alice@raw-stream-gz.example", "utf8"));
    await expectBlocked("raw-gz.pdf", buildPdfStream(`/Length ${gzStreamPii.length}`, gzStreamPii), PDF_MIME);
    const rawPaddedZipPdf = buildPdfStream(`/Length ${secretZip.length}`, secretZip, {
      suffix: `% ${"P".repeat(70_000)}\n%%EOF\n`,
    });
    await expectBlocked("raw-padded-zip.pdf", rawPaddedZipPdf, PDF_MIME);

    // R2 P2: UTF-16BE embedded NUL (0000) word-splitting evasion is stripped and blocked in metadata and streams
    const utf16NulEmail = "FEFF" + Array.from("alice@utf16-nul.example")
      .map((ch, idx) => (idx % 3 === 1 ? "0000" : "") + ch.charCodeAt(0).toString(16).padStart(4, "0"))
      .join("");
    const utf16NulMetaPdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Title <${utf16NulEmail}> /Empty () >>\nendobj\n%%EOF\n`,
      "latin1",
    );
    await expectBlocked("utf16-nul-meta.pdf", utf16NulMetaPdf, PDF_MIME);
    const utf16NulBody = Buffer.from(`BT <${utf16NulEmail}> Tj ET`, "latin1");
    const utf16NulStreamPdf = buildPdfStream(`/Length ${utf16NulBody.length}`, utf16NulBody);
    await expectBlocked("utf16-nul-stream.pdf", utf16NulStreamPdf, PDF_MIME);
  });

  it("scans .tar/.tar.gz/.tgz members, metadata, trailing polyglots, and fails closed on corrupt TAR", async () => {
    const { expectBlocked, expectUnscannable, expectRawBlocked, upload } = createUploadHarness(botId);
    const tarMime = "application/x-tar";
    const expectTarBlocked = (name: string, bytes: Uint8Array, mime = tarMime) => expectBlocked(name, bytes, mime);
    const expectTarBad = (name: string, bytes: Uint8Array, mime = tarMime) => expectUnscannable(name, bytes, mime);
    const paxRec = (kv: string) => {
      let len = kv.length + 2;
      len = kv.length + String(len).length + 2;
      if (kv.length + String(len).length + 2 !== len) len += 1;
      return `${len} ${kv}\n`;
    };
    const paxTar = (
      paxPayload: string,
      nextEntries: Parameters<typeof makeTarEntry>[0][],
      paxName = "PaxHeaders/f",
    ) => buildTar([{ name: paxName, typeflag: "x", data: Buffer.from(paxPayload, "utf8") }, ...nextEntries]);

    // 1. Clean .tar (including a clean stored PDF as first entry) and .tgz pass
    const cleanPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Title (Clean) >>\nendobj\n%%EOF\n", "latin1");
    const cleanTar = buildTar([
      { name: "doc.pdf", data: cleanPdf },
      { name: "hello.txt", data: Buffer.from("clean notes", "utf8"), base256Size: true },
      { name: "legacy.txt", data: Buffer.from("v7 clean", "utf8"), v7: true },
    ]);
    await expect(upload("ok.tar", cleanTar, tarMime)).resolves.toBeDefined();
    await expect(upload("ok.tgz", gzipSync(cleanTar), GZIP_MIME)).resolves.toBeDefined();

    // 2. .tar, .tar.gz, and .tgz holding compressed .gz / .zip PII -> PII_BLOCKED
    const secretGz = gzipSync(Buffer.from("secret ceo@tar-leak.example\n".repeat(12), "utf8"));
    const tarWithGz = buildTar([{ name: "nested/payload.gz", data: secretGz }]);
    await expectTarBlocked("a.tar", tarWithGz);
    await expectRawBlocked(tarWithGz, OCTET_MIME);
    await expectTarBlocked("a.tgz", gzipSync(tarWithGz), GZIP_MIME);
    await expectTarBlocked("a.tar.gz", gzipSync(tarWithGz), GZIP_MIME);

    // 3. TAR containing unsupported .xz member -> PII_ARCHIVE_UNSCANNABLE
    const xzBytes = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x01, 0x02]);
    await expectTarBad("u.tar", buildTar([{ name: "inner.xz", data: xzBytes }]));

    // 4. PII in prefix/linkname, GNU longname ('L'), PAX extended header ('x'), and trailing bytes after EOF
    await expectTarBlocked("meta.tar", buildTar([{ name: "f.txt", prefix: "owner@prefix.example" }]));
    await expectTarBlocked("link.tar", buildTar([{ name: "l", typeflag: "2", linkname: "a@link.example" }]));
    await expectTarBlocked(
      "gnu.tar",
      buildTar([
        { name: "././@LongLink", typeflag: "L", data: Buffer.from("long/alice@gnu.example\0", "utf8") },
        { name: "short", data: Buffer.from("ok", "utf8") },
      ]),
    );
    await expectTarBlocked(
      "pax.tar",
      paxTar(`${paxRec("path=nested/pax.gz")}${paxRec(`size=${secretGz.byteLength}`)}`, [
        { name: "placeholder", data: secretGz, overrideSize: 0 },
      ]),
    );
    await expectTarBlocked("tail.tar", buildTar([{ name: "ok.txt", data: Buffer.from("hi") }], secretGz));

    // 5. TAR+PDF header polyglot & malformed/truncated/oversize TAR fail closed with PII_ARCHIVE_UNSCANNABLE
    const pdfPolyTar = buildTar([
      {
        name: "a\n%PDF-1.7\n",
        data: Buffer.from("1 0 obj\n<< /Length 4 >>\nstream\ntest\nendstream\nendobj\n%%EOF\n", "latin1"),
      },
    ]);
    await expectTarBad("poly.tar", pdfPolyTar);
    await expectTarBad("short.tar", Buffer.alloc(100, 0x41));
    const badChecksumTar = Buffer.from(cleanTar);
    badChecksumTar[0] ^= 0xff;
    await expectTarBad("badsum.tar", badChecksumTar);
    const truncatedTar = makeTarEntry({
      name: "cut.bin",
      data: Buffer.from("abcd"),
      overrideSize: 2000,
    }).subarray(0, 600);
    await expectTarBad("trunc.tar", truncatedTar);
    const oversizedTar = makeTarEntry({
      name: "huge.bin",
      data: Buffer.alloc(0),
      base256Size: true,
      overrideSize: ARCHIVE_MAX_ENTRY_BYTES + 1,
    });
    await expectTarBad("huge.tar", oversizedTar);
    const negBase256 = makeTarEntry({ name: "neg.bin", data: Buffer.alloc(0) });
    negBase256[124] = 0xc0;
    stampTarChecksum(negBase256);
    await expectTarBad("neg.tar", negBase256);

    // 6. R2 P0-1: TAR+ZIP polyglot (LFH in entry 1, CD+EOCD in entry 2) fails closed; clean stored ZIP in TAR passes
    const cleanInnerZip = createPageZip([{ path: "note.txt", data: Buffer.from("clean zip", "utf8") }], "page");
    const withZipTar = buildTar([{ name: "ok.zip", data: cleanInnerZip }]);
    await expect(upload("with-zip.tar", withZipTar, tarMime)).resolves.toBeDefined();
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
    await expectTarBad("poly-zip.tar", tarZipPoly);

    // 7. R2 P0-2: TAR+PDF@512 exploits (non-zero padding, split PDF body in entry 2, size=0 entry1 + entry2 header@512)
    const flateSecret = deflateSync(Buffer.from("BT (ceo@tar-pdf-poly.example) Tj ET", "utf8"));
    const splitPdfTail = Buffer.concat([
      Buffer.from(`1 0 obj\n<< /Filter /FlateDecode /Length ${flateSecret.byteLength} >>\nstream\n`, "latin1"),
      flateSecret,
      Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
    ]);
    const paddedPdfTar = makeTarEntry({ name: "a.pdf", data: Buffer.from("%PDF-1.7\n\n", "latin1") });
    splitPdfTail.copy(paddedPdfTar, 522);
    await expectTarBad("pad-pdf.tar", paddedPdfTar);
    const splitTwoEntryPdfTar = buildTar([
      { name: "a.pdf", data: Buffer.from("%PDF-1.7\n\n", "latin1") },
      { name: "b.bin", data: splitPdfTail },
    ]);
    await expectTarBad("split-pdf.tar", splitTwoEntryPdfTar);
    const zeroFirstPdfTar = buildTar([
      { name: "dir/", typeflag: "5", data: Buffer.alloc(0) },
      { name: "%PDF-1.7\n", data: splitPdfTail },
    ]);
    await expectTarBad("zero-pdf.tar", zeroFirstPdfTar);

    // 7b. R3 P1-1: Real FlateDecode PDF + HTML/binary/2nd PDF passes; PDF continuation in Entry 2 fails closed
    const realCleanPdf = buildFlatePdf("BT (clean report) Tj ET");
    const pdfPlusHtmlTar = buildTar([
      { name: "report.pdf", data: realCleanPdf },
      { name: "index.html", data: Buffer.from("<html><body><p>(unclosed paren</p></body></html>", "utf8") },
      { name: "blob.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x3c, 0x28, 0x00, 0x01]) },
      { name: "appendix.pdf", data: realCleanPdf },
    ]);
    await expect(upload("pdf-html.tar", pdfPlusHtmlTar, tarMime)).resolves.toBeDefined();
    await expectTarBad(
      "pdf-cont.tar",
      buildTar([
        { name: "report.pdf", data: realCleanPdf },
        { name: "extra.bin", data: splitPdfTail },
        { name: "appendix.pdf", data: realCleanPdf },
      ]),
    );
    await expectTarBad(
      "pdf-tail-cont.tar",
      buildTar([
        { name: "report.pdf", data: realCleanPdf },
        { name: "extra.bin", data: splitPdfTail },
      ]),
    );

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
    stampTarChecksum(zipTarPoly);
    await expectTarBlocked("poly.zip", zipTarPoly, ZIP_MIME);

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
    await expectTarBad("dual-cd.tar", Buffer.concat([e1Blocks, makeTarEntry({ name: "p2.bin", data: dualCdPayload })]));
    const multiEocdTar = Buffer.concat([
      e1Blocks,
      makeTarEntry({ name: "p2.bin", data: Buffer.concat([cdSlice, eocdSlice, Buffer.from([0])]) }),
      makeTarEntry({ name: "p3.zip", data: cleanTinyZip }),
      Buffer.alloc(1024, 0),
    ]);
    await expectTarBad("multi-eocd.tar", multiEocdTar);

    // 8. R2 P1-1 & P1-2: byte-length PAX, chained 'x'+'L', corrupt/global/sparse, 512B zero-step, .tgz RFC5987
    await expectTarBlocked(
      "pax-nl.tar",
      paxTar(paxRec("comment=ok\n10 size=0\n"), [{ name: "payload.gz", data: secretGz }]),
    );
    await expectTarBlocked(
      "pax-chain.tar",
      paxTar(paxRec(`size=${secretGz.byteLength}`), [
        { name: "././@LongLink", typeflag: "L", data: Buffer.from("nested/chained.gz\0", "utf8") },
        { name: "owner@raw-header.example", data: secretGz, overrideSize: 0 },
      ]),
    );
    const paxGlobalTar = buildTar([{ name: "pax_global", typeflag: "g", data: Buffer.from(paxRec("size=0")) }]);
    await expectTarBad("pax-global.tar", paxGlobalTar);
    await expectTarBad("gnu-sparse.tar", buildTar([{ name: "sparse.bin", typeflag: "S", data: Buffer.from("x") }]));
    await expectTarBad(
      "pax-sparse.tar",
      paxTar(paxRec("GNU.sparse.major=1"), [{ name: "s.bin", data: Buffer.from("x") }], "PaxHeaders/s"),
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
      await expectTarBad("bad-pax.tar", paxTar(rec, [{ name: "f.txt", data: Buffer.from("ok") }], "PaxHeaders/b"));
    }
    await expectTarBlocked("trailing-tar.tar", buildTar([{ name: "ok.txt", data: Buffer.from("hi") }], tarWithGz));
    // Corrupt octal with trailing non-space garbage fails closed
    const badOctal = makeTarEntry({ name: "o.txt", data: Buffer.alloc(0) });
    badOctal.write("0000000000\0X", 124, 12, "ascii");
    stampTarChecksum(badOctal);
    await expectTarBad("bad-octal.tar", badOctal);
    // RFC 5987 filename*=UTF-8''corrupt.tgz propagates .tgz archiveName
    await expectUnscannable(
      "data.bin",
      gzipSync(Buffer.alloc(100, 0x41)),
      OCTET_MIME,
      "; filename*=UTF-8''corrupt.tgz",
    );
  });

  it("scans commented ZIP, trailing-garbage ZIP, ZIP64 locator fail-closed, and preserves TAR short-circuit parity", async () => {
    const { expectBlocked, expectUnscannable } = createUploadHarness("bot-eocd-tar");
    const secretZip = Buffer.from(zipSingleText("note.txt", "leak: alice@example.com", "pkg"));

    // 1. Commented ZIP (exercises non-zero commentLen fallback in findEocdOffset)
    const comment = Buffer.from("archive-comment-payload", "utf8");
    const commentedZip = Buffer.concat([secretZip, comment]);
    commentedZip.writeUInt16LE(comment.length, secretZip.length - 2);
    await expectBlocked("commented.zip", commentedZip);

    // 2. Trailing garbage after EOCD (exercises plausible fallback EOCD scan)
    await expectBlocked("trailing.bin", Buffer.concat([secretZip, Buffer.from("TRAILING_BYTES_AFTER_EOCD")]));

    // 3. ZIP64 EOCD locator before EOCD fails closed as unscannable (exercises ZIP64 locator branch)
    const eocdOff = secretZip.length - 22;
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    const zip64Buf = Buffer.concat([secretZip.subarray(0, eocdOff), locator, secretZip.subarray(eocdOff)]);
    await expectUnscannable("zip64.bin", zip64Buf);

    // 4. detectArchiveKinds TAR short-circuit parity: plain text -> [], pure TAR -> ["tar"], ZIP+TAR polyglot -> both
    expect(detectArchiveKinds(Buffer.from("plain text file without magic bytes", "utf8"), "notes.txt")).toEqual([]);
    const pureTar = buildTar([{ name: "hello.txt" }]);
    expect(detectArchiveKinds(pureTar, "plain.bin")).toEqual(["tar"]);

    const zipTarPolyglot = Buffer.from(pureTar);
    zipTarPolyglot.writeUInt32LE(0x04034b50, 0);
    stampTarChecksum(zipTarPolyglot);
    expect(detectArchiveKinds(zipTarPolyglot, "poly.bin")).toEqual(["zip", "tar"]);
  });

  it("preserves ASCII bytes across PDF scratch growth and mixed UTF-16BE hex tokens", async () => {
    const { expectBlocked } = createUploadHarness("bot-pdf-growth");
    const emailHex = Buffer.from("lead.secret@example.com ", "latin1").toString("hex");
    const padding = "(a)".repeat(1_500);
    const utf16Trail = "feff007400610069006c";
    const streamBody = Buffer.from(`BT [${`<${emailHex}>`}${padding}<4><${utf16Trail}>] TJ ET`, "latin1");
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${streamBody.length} >>\nstream\n`),
      streamBody,
      Buffer.from("\nendstream\nendobj\n%%EOF\n"),
    ]);
    await expectBlocked("dense-ascii-growth.pdf", pdf, "application/pdf");
  });
});
