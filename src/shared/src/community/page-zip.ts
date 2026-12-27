import * as zlib from "node:zlib";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const DATA_DESCRIPTOR_SIG = 0x08074b50;
const EOCD_SIG_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const UTF8_FLAG = 0x0800;

const nativeCrc32 =
  "crc32" in zlib && typeof (zlib as { crc32?: unknown }).crc32 === "function"
    ? (zlib as { crc32: (data: Uint8Array) => number }).crc32
    : null;

let fallbackCrcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array): number {
  if (nativeCrc32) return nativeCrc32(bytes) >>> 0;
  if (!fallbackCrcTable) {
    fallbackCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      fallbackCrcTable[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = fallbackCrcTable[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function foldedName(relPath: string): string {
  return relPath.normalize("NFC").toLowerCase();
}

export function archiveKeeps(relPath: string): boolean {
  const normalized = relPath.replace(/^\/+/, "");
  if (!normalized || normalized.includes("\\")) return false;
  const parts = normalized.split("/");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (!part || part === "." || part === "..") return false;
    const lower = part.toLowerCase();
    if (lower === "node_modules" || lower === "__macosx" || lower === "_agent" || lower === ".ds_store" || lower === "thumbs.db") {
      return false;
    }
    if (part.startsWith(".")) {
      if (!(i === 0 && parts.length === 1 && part === ".artifact.json")) return false;
    }
  }
  return true;
}

const PRECOMPRESSED_ZIP_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|avif|mp4|webm|mp3|ogg|m4a|woff2|zip|gz|br|zst)$/i;
const MIN_DEFLATE_BYTES = 64;
const PRECOMPRESSED_PROBE_MIN_BYTES = 8192;
const PRECOMPRESSED_PROBE_SLICE_BYTES = 4096;

function isLikelyIncompressiblePrecompressedAsset(entryPath: string, raw: Buffer): boolean {
  if (raw.length < PRECOMPRESSED_PROBE_MIN_BYTES || !PRECOMPRESSED_ZIP_EXT_RE.test(entryPath)) {
    return false;
  }
  const probeOffset = Math.floor((raw.length - PRECOMPRESSED_PROBE_SLICE_BYTES) / 2);
  const sample = raw.subarray(probeOffset, probeOffset + PRECOMPRESSED_PROBE_SLICE_BYTES);
  return zlib.deflateRawSync(sample).length >= Math.floor(sample.length * 0.96);
}

export interface PageZipInputEntry {
  path: string;
  data: Uint8Array;
}

export function createPageZip(entries: readonly PageZipInputEntry[], enclosingDir = "page"): Uint8Array {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const fullName = enclosingDir ? `${enclosingDir}/${entry.path}` : entry.path;
    const nameBytes = Buffer.from(fullName, "utf8");
    const raw = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    const checksum = crc32(raw);
    const shouldTryDeflate =
      raw.length >= MIN_DEFLATE_BYTES && !isLikelyIncompressiblePrecompressedAsset(entry.path, raw);
    const deflated = shouldTryDeflate ? zlib.deflateRawSync(raw) : null;
    const useDeflate = deflated !== null && deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER_SIG, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIR_HEADER_SIG, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt32LE(((0o100644 << 16) >>> 0), 38);
    centralHeader.writeUInt32LE(offset, 42);

    localParts.push(localHeader, nameBytes, payload);
    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(END_OF_CENTRAL_DIR_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  const archive = Buffer.concat([...localParts, ...centralParts, eocd]);
  return archive.byteOffset === 0 && archive.buffer.byteLength === archive.byteLength
    ? new Uint8Array(archive.buffer, 0, archive.byteLength)
    : new Uint8Array(archive);
}

export interface InspectedZipEntry {
  path: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localOffset: number;
}

export function findCanonicalZipEocd(buf: Buffer): number {
  if (buf.length < 22) return -1;
  const maxOffset = buf.length - 22;
  if (
    buf.readUInt32LE(maxOffset) === END_OF_CENTRAL_DIR_SIG
    && buf.readUInt16LE(maxOffset + 20) === 0
  ) {
    return maxOffset;
  }
  const minOffset = Math.max(0, maxOffset - 65535);
  let lastValid = -1;
  for (
    let pos = buf.indexOf(EOCD_SIG_BYTES, minOffset);
    pos !== -1 && pos <= maxOffset;
    pos = buf.indexOf(EOCD_SIG_BYTES, pos + 1)
  ) {
    if (pos + 22 + buf.readUInt16LE(pos + 20) === buf.length) lastValid = pos;
  }
  return lastValid;
}

export function matchZipDataDescriptor(
  buf: Buffer,
  offset: number,
  limit: number,
  crc: number,
  comp: number,
  uncomp: number,
): number {
  const match = (pos: number): number => {
    if (
      pos + 20 <= limit
      && buf.readUInt32LE(pos) === crc
      && buf.readUInt32LE(pos + 4) === comp
      && buf.readUInt32LE(pos + 8) === 0
      && buf.readUInt32LE(pos + 12) === uncomp
      && buf.readUInt32LE(pos + 16) === 0
    ) return 20;
    if (
      pos + 12 <= limit
      && buf.readUInt32LE(pos) === crc
      && buf.readUInt32LE(pos + 4) === comp
      && buf.readUInt32LE(pos + 8) === uncomp
    ) return 12;
    return 0;
  };
  if (offset + 4 <= limit && buf.readUInt32LE(offset) === DATA_DESCRIPTOR_SIG) {
    const len = match(offset + 4);
    if (len > 0) return len + 4;
  }
  return match(offset);
}

export function validateZipLocalRanges(
  ranges: Array<readonly [number, number]>,
  expectedEnd: number,
  requireZeroStart = true,
): string | null {
  if (ranges.length === 0) return null;
  ranges.sort((a, b) => a[0] - b[0]);
  if (requireZeroStart && ranges[0]![0] !== 0) return "Unreferenced prefix before ZIP local file records";
  for (let i = 1; i < ranges.length; i += 1) {
    const prevEnd = ranges[i - 1]![1];
    const curStart = ranges[i]![0];
    if (curStart < prevEnd) return "Overlapping ZIP local file records";
    if (curStart > prevEnd) return "Unreferenced gap between ZIP local file records";
  }
  if (ranges[ranges.length - 1]![1] !== expectedEnd) return "Unreferenced gap before ZIP central directory";
  return null;
}

export function readPageZipEntries(bytes: Uint8Array): { top: string | null; files: InspectedZipEntry[] } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findCanonicalZipEocd(buf);
  if (eocdOffset < 0) throw new Error("Invalid Page ZIP archive");
  if (buf.indexOf(EOCD_SIG_BYTES, eocdOffset + 4) !== -1) {
    throw new Error("Ambiguous ZIP end of central directory");
  }
  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const count = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (
    (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIG)
    || count === 0xffff
    || cdSize === 0xffffffff
    || cdOffset === 0xffffffff
  ) {
    throw new Error("ZIP64 archives are not supported");
  }
  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== count) {
    throw new Error("Multi-disk ZIP archives are not supported");
  }
  if (cdOffset + cdSize !== eocdOffset || (count === 0 && eocdOffset !== 0)) {
    throw new Error("Corrupt ZIP central directory");
  }
  const rawEntries: Array<{ rawName: string; entry: Omit<InspectedZipEntry, "path"> }> = [];
  const localRanges: Array<readonly [number, number]> = [];
  let cursor = cdOffset;
  for (let i = 0; i < count; i++) {
    if (cursor + 46 > eocdOffset || buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new Error("Corrupt ZIP central directory");
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const checksum = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttr = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error("ZIP64 entries are not supported");
    }
    if (cursor + 46 + nameLen + extraLen + commentLen > eocdOffset) throw new Error("Truncated ZIP central directory");
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new Error("Corrupt ZIP local header");
    }
    const localFlags = buf.readUInt16LE(localOffset + 6);
    if (((flags | localFlags) & 0x0041) !== 0) {
      throw new Error("Encrypted ZIP entries are not supported");
    }
    if (buf.readUInt16LE(localOffset + 8) !== method) {
      throw new Error("ZIP local and central directory compression method mismatch");
    }
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) throw new Error("Truncated ZIP entry");
    const ddLen = ((flags | localFlags) & 0x08) !== 0
      ? matchZipDataDescriptor(buf, dataEnd, cdOffset, checksum, compressedSize, uncompressedSize)
      : 0;
    localRanges.push([localOffset, dataEnd + ddLen]);
    if (((extAttr >>> 16) & 0o170000) === 0o120000) throw new Error(`ZIP symlink entries are not allowed: ${rawName}`);
    if (rawName.endsWith("/")) continue;
    rawEntries.push({ rawName, entry: { method, compressedSize, uncompressedSize, crc32: checksum, localOffset } });
  }
  if (cursor !== eocdOffset) throw new Error("Corrupt ZIP central directory");
  const rangeError = validateZipLocalRanges(localRanges, cdOffset);
  if (rangeError) throw new Error(rangeError);
  const topCandidates = new Set(rawEntries.map((e) => (e.rawName.includes("/") ? e.rawName.split("/")[0]! : "")));
  const firstTop = [...topCandidates][0] ?? "";
  const top = topCandidates.size === 1 && firstTop !== "" && !firstTop.startsWith(".") ? firstTop : null;
  const files = rawEntries.map(({ rawName, entry }) => ({
    ...entry,
    path: top ? rawName.slice(top.length + 1) : rawName,
  }));
  return { top, files };
}

export function extractPageZipEntry(bytes: Uint8Array, entry: InspectedZipEntry, maxOutputLength?: number): Buffer {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (entry.method !== 0 && entry.method !== 8) throw new Error("Unsupported ZIP compression method");
  if (maxOutputLength !== undefined && entry.uncompressedSize > maxOutputLength) {
    throw new Error(`Entry exceeds limit: ${entry.path}`);
  }
  if (entry.localOffset + 30 > buf.length || buf.readUInt32LE(entry.localOffset) !== LOCAL_FILE_HEADER_SIG) {
    throw new Error("Corrupt ZIP local header");
  }
  const nameLen = buf.readUInt16LE(entry.localOffset + 26);
  const extraLen = buf.readUInt16LE(entry.localOffset + 28);
  const dataStart = entry.localOffset + 30 + nameLen + extraLen;
  if (dataStart + entry.compressedSize > buf.length) throw new Error("Truncated ZIP entry");
  const compressed = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0 && maxOutputLength !== undefined && compressed.length > maxOutputLength) {
    throw new Error(`Entry exceeds limit: ${entry.path}`);
  }
  const data = entry.method === 0
    ? Buffer.from(compressed)
    : zlib.inflateRawSync(compressed, maxOutputLength !== undefined ? { maxOutputLength } : undefined);
  if (crc32(data) !== entry.crc32) throw new Error(`ZIP CRC mismatch for ${entry.path}`);
  return data;
}
