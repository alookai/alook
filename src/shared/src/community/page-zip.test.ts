import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createPageZip, extractPageZipEntry, findCanonicalZipEocd, readPageZipEntries } from "./page-zip";

function makeLocal(
  name: string,
  payload: Buffer,
  opts: { method?: 0 | 8; flags?: number; zeroLocalSizes?: boolean } = {},
) {
  const method = opts.method ?? 0;
  const flags = opts.flags ?? 0x0800;
  const nameBuf = Buffer.from(name, "utf8");
  const compressed = method === 8 ? deflateRawSync(payload) : payload;
  const checksum = crc32(payload);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(flags, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(opts.zeroLocalSizes ? 0 : checksum, 14);
  local.writeUInt32LE(opts.zeroLocalSizes ? 0 : compressed.length, 18);
  local.writeUInt32LE(opts.zeroLocalSizes ? 0 : payload.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  return {
    record: Buffer.concat([local, nameBuf, compressed]),
    nameBuf,
    method,
    flags,
    checksum,
    compressedLen: compressed.length,
    uncompressedLen: payload.length,
  };
}

function makeCd(entry: ReturnType<typeof makeLocal>, localOffset: number): Buffer {
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(entry.flags, 8);
  cd.writeUInt16LE(entry.method, 10);
  cd.writeUInt32LE(entry.checksum, 16);
  cd.writeUInt32LE(entry.compressedLen, 20);
  cd.writeUInt32LE(entry.uncompressedLen, 24);
  cd.writeUInt16LE(entry.nameBuf.length, 28);
  cd.writeUInt32LE(localOffset, 42);
  return Buffer.concat([cd, entry.nameBuf]);
}

function makeEocd(count: number, cdSize: number, cdOffset: number, comment = Buffer.alloc(0)): Buffer {
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([eocd, comment]);
}

describe("page-zip canonical EOCD & contiguity validation", () => {
  it("rejects dual-EOCD, comment EOCD, trailing bytes, gaps, overlaps, and ZIP64/multi-disk", () => {
    const clean = makeLocal("page/index.html", Buffer.from("<h1>Clean</h1>"), { method: 0 });
    const secret = makeLocal("page/index.html", Buffer.from(`${"a".repeat(64)}ceo@dual-eocd.example`), { method: 8 });
    const offsetA = clean.record.length;
    const offsetB = offsetA + secret.record.length;
    const secretCd = makeCd(secret, offsetA);
    const offsetC = offsetB + secretCd.length;
    const cleanCd = makeCd(clean, 0);
    const eocd2 = makeEocd(1, secretCd.length, offsetB);
    const eocd1 = makeEocd(1, cleanCd.length, offsetC, Buffer.concat([eocd2, Buffer.from([0x20])]));
    const dualEocd = Buffer.concat([clean.record, secret.record, secretCd, cleanCd, eocd1]);
    expect(() => readPageZipEntries(dualEocd)).toThrow();

    // Secondary EOCD signature inside archive comment
    const commentSig = Buffer.concat([
      clean.record,
      cleanCd,
      makeEocd(1, cleanCd.length, clean.record.length, Buffer.from([0x50, 0x4b, 0x05, 0x06])),
    ]);
    expect(() => readPageZipEntries(commentSig)).toThrow();

    // Trailing byte after EOCD
    const trailing = Buffer.concat([
      Buffer.from(createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>Hi</h1>") }], "page")),
      Buffer.from([0x20]),
    ]);
    expect(() => readPageZipEntries(trailing)).toThrow();

    // Unreferenced gaps (prefix, mid, before CD, after CD) and overlapping local records
    const gapBeforeCd = Buffer.concat([clean.record, secret.record, cleanCd, makeEocd(1, cleanCd.length, offsetB)]);
    expect(() => readPageZipEntries(gapBeforeCd)).toThrow();

    const second = makeLocal("page/app.js", Buffer.from("console.log(1);"), { method: 0 });
    const gapMid = Buffer.concat([
      clean.record,
      Buffer.from("GAP!"),
      second.record,
      makeCd(clean, 0),
      makeCd(second, clean.record.length + 4),
      makeEocd(2, makeCd(clean, 0).length + makeCd(second, 0).length, clean.record.length + 4 + second.record.length),
    ]);
    expect(() => readPageZipEntries(gapMid)).toThrow();

    const gapAfterCd = Buffer.concat([
      clean.record,
      cleanCd,
      Buffer.from("TAIL"),
      makeEocd(1, cleanCd.length, clean.record.length),
    ]);
    expect(() => readPageZipEntries(gapAfterCd)).toThrow();

    const prefixZip = Buffer.concat([
      Buffer.from("PREF"),
      clean.record,
      makeCd(clean, 4),
      makeEocd(1, cleanCd.length, 4 + clean.record.length),
    ]);
    expect(() => readPageZipEntries(prefixZip)).toThrow();

    const overlapCd = Buffer.concat([makeCd(clean, 0), makeCd(second, 0)]);
    const overlapZip = Buffer.concat([clean.record, overlapCd, makeEocd(2, overlapCd.length, clean.record.length)]);
    expect(() => readPageZipEntries(overlapZip)).toThrow();

    // Appended empty EOCD after hidden ZIP rejected
    const emptyEocdTail = Buffer.concat([
      Buffer.from(createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>Hidden</h1>") }], "page")),
      makeEocd(0, 0, 0),
    ]);
    expect(() => readPageZipEntries(emptyEocdTail)).toThrow();

    // ZIP64 locator/sentinels, multi-disk, encrypted, corrupt local header, method mismatch, and bogus DD rejected
    const zip64Locator = Buffer.alloc(20);
    zip64Locator.writeUInt32LE(0x07064b50, 0);
    expect(() => readPageZipEntries(
      Buffer.concat([clean.record, cleanCd, zip64Locator, makeEocd(1, cleanCd.length, clean.record.length)]),
    )).toThrow();

    const baseZip = () => Buffer.from(
      createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>Hi</h1>") }], "page"),
    );
    const multiDisk = baseZip();
    multiDisk.writeUInt16LE(1, multiDisk.length - 18);
    expect(() => readPageZipEntries(multiDisk)).toThrow();

    const zip64Entry = baseZip();
    const cdPos = zip64Entry.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip64Entry.writeUInt32LE(0xffffffff, cdPos + 20);
    expect(() => readPageZipEntries(zip64Entry)).toThrow();

    const badLocalSig = baseZip();
    badLocalSig.writeUInt32LE(0xdeadbeef, 0);
    expect(() => readPageZipEntries(badLocalSig)).toThrow();

    const encrypted = baseZip();
    encrypted.writeUInt16LE(encrypted.readUInt16LE(6) | 1, 6);
    expect(() => readPageZipEntries(encrypted)).toThrow();

    const methodMismatch = baseZip();
    methodMismatch.writeUInt16LE(8, 8);
    expect(() => readPageZipEntries(methodMismatch)).toThrow();

    const badDdFile = makeLocal("site/index.html", Buffer.from("<h1>BadDD</h1>"), {
      method: 8,
      flags: 0x0808,
      zeroLocalSizes: true,
    });
    const bogusDd = Buffer.from("BOGUS_DATA_DESC!");
    const badDdCd = makeCd(badDdFile, 0);
    expect(() => readPageZipEntries(Buffer.concat([
      badDdFile.record,
      bogusDd,
      badDdCd,
      makeEocd(1, badDdCd.length, badDdFile.record.length + bogusDd.length),
    ]))).toThrow();
  });

  it("allows legitimate single-EOCD, data-descriptor (bit 3), empty, and nested stored ZIPs", () => {
    // 1. Standard createPageZip
    const standard = createPageZip([{ path: "index.html", data: new TextEncoder().encode("<h1>OK</h1>") }], "page");
    const stdInspected = readPageZipEntries(standard);
    expect(stdInspected.top).toBe("page");
    expect(extractPageZipEntry(standard, stdInspected.files[0]!).toString("utf8")).toBe("<h1>OK</h1>");

    // 2. Clean 22-byte empty ZIP, benign commented ZIP (fallback scan), and non-ZIP
    expect(readPageZipEntries(makeEocd(0, 0, 0))).toEqual({ top: null, files: [] });
    const commentedZip = Buffer.concat([makeEocd(0, 0, 0, Buffer.from("benign-comment"))]);
    expect(findCanonicalZipEocd(commentedZip)).toBe(0);
    expect(readPageZipEntries(commentedZip)).toEqual({ top: null, files: [] });
    expect(findCanonicalZipEocd(Buffer.alloc(128, 0x41))).toBe(-1);

    // 3. Bit-3 data-descriptor ZIP (directory entry + 16B/12B and 24B/20B ZIP64 DD)
    const buildDd = (kind: "sig16" | "raw12" | "sig24" | "raw20", crcVal: number, comp: number, uncomp: number) => {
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
    for (const kind of ["sig16", "raw12", "sig24", "raw20"] as const) {
      const dir = makeLocal("site/", Buffer.alloc(0), { method: 0 });
      const file = makeLocal("site/index.html", Buffer.from("<h1>Streamed</h1>"), {
        method: 8,
        flags: 0x0808,
        zeroLocalSizes: true,
      });
      const dd = buildDd(kind, file.checksum, file.compressedLen, file.uncompressedLen);
      const cd = Buffer.concat([makeCd(dir, 0), makeCd(file, dir.record.length)]);
      const zip = Buffer.concat([
        dir.record,
        file.record,
        dd,
        cd,
        makeEocd(2, cd.length, dir.record.length + file.record.length + dd.length),
      ]);
      const parsed = readPageZipEntries(zip);
      expect(parsed.files).toHaveLength(1);
      expect(extractPageZipEntry(zip, parsed.files[0]!).toString("utf8")).toBe("<h1>Streamed</h1>");
    }

    // 4. Benign nested stored .zip inside a ZIP (including commented outer ZIP with 2 EOCD sigs in last 64 KiB)
    const inner = Buffer.from(createPageZip([{ path: "hello.txt", data: new TextEncoder().encode("hi") }], "inner"));
    const outerEntry = makeLocal("page/nested.zip", inner, { method: 0 });
    const outerCd = makeCd(outerEntry, 0);
    const outerZip = Buffer.concat([
      outerEntry.record,
      outerCd,
      makeEocd(1, outerCd.length, outerEntry.record.length),
    ]);
    const nested = readPageZipEntries(outerZip);
    expect(nested.files).toHaveLength(1);
    expect(extractPageZipEntry(outerZip, nested.files[0]!).equals(inner)).toBe(true);
    const commentedNestedZip = Buffer.concat([
      outerEntry.record,
      outerCd,
      makeEocd(1, outerCd.length, outerEntry.record.length, Buffer.from("outer-comment")),
    ]);
    expect(findCanonicalZipEocd(commentedNestedZip)).toBe(outerEntry.record.length + outerCd.length);
    expect(readPageZipEntries(commentedNestedZip).files).toHaveLength(1);
  });

  it("stores incompressible precompressed media without wasteful deflate while still compressing synthetic and container assets", () => {
    const incompressible = new Uint8Array(32 * 1024);
    let seed = 0x12345678;
    for (let i = 0; i < incompressible.length; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      incompressible[i] = seed >>> 24;
    }
    const compressible = new Uint8Array(32 * 1024);
    const hybridPdf = new Uint8Array(32 * 1024);
    hybridPdf.set(incompressible.subarray(0, 4096), 14 * 1024);
    const html = new TextEncoder().encode("<html><body>" + "hello world ".repeat(400) + "</body></html>");
    const fixtures = [
      { path: "assets/photo.png", data: incompressible, method: 0 },
      { path: "assets/blank.png", data: compressible, method: 8 },
      { path: "assets/report.pdf", data: hybridPdf, method: 8 },
      { path: "index.html", data: html, method: 8 },
    ];
    const zip = createPageZip(fixtures.map(({ path, data }) => ({ path, data })), "page");
    const byPath = new Map(readPageZipEntries(zip).files.map((entry) => [entry.path, entry]));
    for (const fixture of fixtures) {
      const entry = byPath.get(fixture.path)!;
      expect(entry.method).toBe(fixture.method);
      expect(extractPageZipEntry(zip, entry).equals(Buffer.from(fixture.data))).toBe(true);
    }
  });
});
