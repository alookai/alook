import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import { findCanonicalZipEocd, matchZipDataDescriptor, validateZipLocalRanges } from "@alook/shared/page-zip";
import {
  ARCHIVE_MAX_ENTRIES,
  ARCHIVE_MAX_ENTRY_BYTES,
  ARCHIVE_MAX_TOTAL_BYTES,
  findPdfHeaderAtStart,
  findPdfHeaderOffset,
  hasPdfContinuationStructure,
  hasPreamblePdfMagic,
  hasPrefixAt,
  isPdfVersionAt,
  scanPdfDocument,
  unscannableArchiveError,
  type PdfScanCallbacks,
  type PdfScanState,
} from "./pdf-scan.js";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const EOCD_SIG_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

const ARCHIVE_MAX_DEPTH = 2;
const BZIP2_BLOCK_MAGIC = [0x31, 0x41, 0x59, 0x26, 0x53, 0x59] as const;
const BZIP2_EOS_MAGIC = [0x17, 0x72, 0x45, 0x38, 0x50, 0x90] as const;

const ZIP_MIME_TYPES = new Set(["application/zip", "application/x-zip", "application/x-zip-compressed"]);
const GZIP_MIME_TYPES = new Set(["application/gzip", "application/x-gzip"]);
const TAR_MIME_TYPES = new Set(["application/x-tar", "application/tar", "application/x-gtar"]);
const PDF_MIME_TYPES = new Set(["application/pdf", "application/x-pdf"]);
const UNSUPPORTED_MIME_KINDS: Readonly<Record<string, UnsupportedArchiveKind>> = {
  "application/x-bzip2": "bzip2", "application/bzip2": "bzip2", "application/x-xz": "xz",
  "application/zstd": "zstd", "application/x-zstd": "zstd", "application/x-7z-compressed": "7z",
  "application/vnd.rar": "rar", "application/x-rar-compressed": "rar", "application/x-rar": "rar",
  "application/x-lz4": "lz4",
};

type UnsupportedArchiveKind = "bzip2" | "xz" | "zstd" | "7z" | "rar" | "lz4";
type ArchiveKind = "zip" | "gzip" | "tar" | "pdf" | UnsupportedArchiveKind;

const EXTENSION_KINDS: readonly (readonly [string, ArchiveKind])[] = [
  [".zip", "zip"], [".gz", "gzip"], [".tgz", "gzip"], [".tar", "tar"], [".pdf", "pdf"],
  [".bz2", "bzip2"], [".tbz2", "bzip2"], [".tbz", "bzip2"], [".xz", "xz"], [".txz", "xz"],
  [".zstd", "zstd"], [".zst", "zstd"], [".tzst", "zstd"], [".7z", "7z"], [".rar", "rar"], [".lz4", "lz4"],
];

function archiveKindFromFilename(filename?: string | null): ArchiveKind | null {
  const lowerName = filename?.toLowerCase().split(/[\\/]/).pop() ?? "";
  for (const [ext, kind] of EXTENSION_KINDS) {
    if (lowerName.endsWith(ext)) return kind;
  }
  return null;
}

const UNSUPPORTED_MAGIC: readonly (readonly [readonly number[], UnsupportedArchiveKind])[] = [
  [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "xz"],
  [[0x28, 0xb5, 0x2f, 0xfd], "zstd"],
  [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "7z"],
  [[0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], "rar"],
  [[0x04, 0x22, 0x4d, 0x18], "lz4"],
];

function parseTarOctal(bytes: Uint8Array, start: number, len: number): number | null {
  let i = start;
  const end = start + len;
  while (i < end && (bytes[i] === 0x20 || bytes[i] === 0x00)) i += 1;
  let value = 0;
  let digits = 0;
  while (i < end && bytes[i] !== 0x20 && bytes[i] !== 0x00) {
    const ch = bytes[i]!;
    if (ch < 0x30 || ch > 0x37) return null;
    value = value * 8 + (ch - 0x30);
    digits += 1;
    if (!Number.isSafeInteger(value)) return null;
    i += 1;
  }
  while (i < end) {
    if (bytes[i] !== 0x20 && bytes[i] !== 0x00) return null;
    i += 1;
  }
  return digits > 0 ? value : null;
}

function parseTarSize(bytes: Uint8Array, offset: number): number | null {
  const first = bytes[offset + 124]!;
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) return null;
    let size = first & 0x7f;
    for (let i = 1; i < 12; i += 1) {
      size = size * 256 + bytes[offset + 124 + i]!;
      if (!Number.isSafeInteger(size)) return null;
    }
    return size;
  }
  return parseTarOctal(bytes, offset + 124, 12);
}

function isTarZeroBlock(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (bytes[offset + i] !== 0) return false;
  }
  return true;
}

function isTarHeaderBlock(bytes: Uint8Array, offset: number): boolean {
  if (offset + 512 > bytes.byteLength || isTarZeroBlock(bytes, offset)) return false;
  const expected = parseTarOctal(bytes, offset + 148, 8);
  if (expected === null) return false;
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : bytes[offset + i]!;
    unsignedSum += b;
    signedSum += b < 128 ? b : b - 256;
  }
  if (expected !== unsignedSum && expected !== signedSum) return false;
  const hasUstar = hasPrefixAt(bytes, offset + 257, [0x75, 0x73, 0x74, 0x61, 0x72]);
  if (hasUstar) return true;
  const typeflag = bytes[offset + 156]!;
  const validType = typeflag === 0 || (typeflag >= 0x30 && typeflag <= 0x7a);
  return validType && parseTarOctal(bytes, offset + 100, 8) !== null && parseTarSize(bytes, offset) !== null;
}

function readTarString(bytes: Uint8Array, start: number, len: number): string {
  let end = start;
  const limit = start + len;
  while (end < limit && bytes[end] !== 0) end += 1;
  return Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString("utf8");
}

function detectLeadingMagicKind(bytes: Uint8Array): ArchiveKind | null {
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const b2 = bytes[2];
    const b3 = bytes[3];
    if ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06) || (b2 === 0x07 && b3 === 0x08)) {
      return "zip";
    }
  }
  if (
    bytes.byteLength >= 10
    && bytes[0] === 0x1f
    && bytes[1] === 0x8b
    && bytes[2] === 0x08
    && (bytes[3]! & 0xe0) === 0
  ) return "gzip";
  if (
    bytes.byteLength >= 4 && bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68
    && bytes[3]! >= 0x31 && bytes[3]! <= 0x39
    && (bytes.byteLength < 10 || hasPrefixAt(bytes, 4, BZIP2_BLOCK_MAGIC) || hasPrefixAt(bytes, 4, BZIP2_EOS_MAGIC))
  ) return "bzip2";
  for (const [magic, kind] of UNSUPPORTED_MAGIC) {
    if (hasPrefixAt(bytes, 0, magic)) return kind;
  }
  if (findPdfHeaderAtStart(bytes) >= 0) return "pdf";
  if (isTarHeaderBlock(bytes, 0)) return "tar";
  return null;
}

export function detectArchiveKinds(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
  altFilename?: string | null,
): ArchiveKind[] {
  const kinds: ArchiveKind[] = [];
  const add = (kind: ArchiveKind | null | undefined) => {
    if (kind && !kinds.includes(kind)) kinds.push(kind);
  };

  const leadingKind = detectLeadingMagicKind(bytes);
  add(leadingKind);
  if (isTarHeaderBlock(bytes, 0)) add("tar");
  add(archiveKindFromFilename(filename));
  add(archiveKindFromFilename(altFilename));

  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (ZIP_MIME_TYPES.has(mediaType)) add("zip");
  else if (GZIP_MIME_TYPES.has(mediaType)) add("gzip");
  else if (TAR_MIME_TYPES.has(mediaType)) add("tar");
  else if (PDF_MIME_TYPES.has(mediaType)) add("pdf");
  else add(UNSUPPORTED_MIME_KINDS[mediaType]);

  // Skip outer PDF/ZIP polyglot heuristics when leading magic is already ZIP or TAR
  // so valid container entries (including stored PDFs/ZIPs) are scanned recursively by the container parser.
  const isContainerMagic = leadingKind === "zip" || leadingKind === "tar";
  if (!isContainerMagic && !kinds.includes("pdf") && hasPreamblePdfMagic(bytes)) {
    add("pdf");
  }
  if (
    !isContainerMagic
    && !kinds.includes("zip")
    && findEocdOffset(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) >= 0
  ) {
    add("zip");
  }
  return kinds;
}

export function detectArchiveKind(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
  altFilename?: string | null,
): ArchiveKind | null {
  return detectArchiveKinds(bytes, filename, contentType, altFilename)[0] ?? null;
}

export type ArchiveScanState = PdfScanState;
type ArchiveScanCallbacks = PdfScanCallbacks;

function findEocdOffset(buf: Buffer): number {
  const canonical = findCanonicalZipEocd(buf);
  if (canonical >= 0) return canonical;
  if (buf.length < 22) return -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) !== END_OF_CENTRAL_DIR_SIG) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen > buf.length) continue;
    if (i >= 20 && buf.readUInt32LE(i - 20) === ZIP64_EOCD_LOCATOR_SIG) return i;
    const diskNum = buf.readUInt16LE(i + 4);
    const cdStartDisk = buf.readUInt16LE(i + 6);
    const diskEntries = buf.readUInt16LE(i + 8);
    const totalEntries = buf.readUInt16LE(i + 10);
    const cdSize = buf.readUInt32LE(i + 12);
    const cdOffset = buf.readUInt32LE(i + 16);
    if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) continue;
    if (cdOffset + cdSize > i) continue;
    if (totalEntries === 0) {
      if (cdSize === 0) return i;
      continue;
    }
    const directValid = cdOffset + 46 <= i && buf.readUInt32LE(cdOffset) === CENTRAL_DIR_HEADER_SIG;
    const shiftedCdOffset = i - cdSize;
    const shiftedValid = shiftedCdOffset >= cdOffset
      && shiftedCdOffset + 46 <= i
      && buf.readUInt32LE(shiftedCdOffset) === CENTRAL_DIR_HEADER_SIG;
    if (directValid || shiftedValid) return i;
  }
  return -1;
}

async function scanZipArchive(
  bytes: Uint8Array,
  depth: number,
  state: ArchiveScanState,
  callbacks: ArchiveScanCallbacks,
): Promise<void> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) throw unscannableArchiveError("missing or corrupt ZIP end-of-central-directory");
  if (buf.indexOf(EOCD_SIG_BYTES, eocdOffset + 4) !== -1) {
    throw unscannableArchiveError("ambiguous ZIP end-of-central-directory");
  }
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIG) {
    throw unscannableArchiveError("ZIP64 archives are not supported");
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const archiveCommentLen = buf.readUInt16LE(eocdOffset + 20);

  if (
    diskNum === 0xffff
    || cdStartDisk === 0xffff
    || diskEntries === 0xffff
    || totalEntries === 0xffff
    || cdSize === 0xffffffff
    || cdOffset === 0xffffffff
  ) {
    throw unscannableArchiveError("ZIP64 archives are not supported");
  }
  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw unscannableArchiveError("multi-disk ZIP archives are not supported");
  }
  if (state.totalEntries + totalEntries > ARCHIVE_MAX_ENTRIES) {
    throw unscannableArchiveError(`archive entry count exceeds limit of ${ARCHIVE_MAX_ENTRIES}`);
  }
  state.totalEntries += totalEntries;
  if (cdOffset + cdSize > eocdOffset) {
    throw unscannableArchiveError("corrupt ZIP central directory bounds");
  }

  let sawMetadataPdf = false;
  const scanZipMetaBytes = async (slice: Buffer): Promise<void> => {
    await callbacks.scanBytes(slice, undefined, depth + 1, state);
    if (findPdfHeaderOffset(slice, slice.byteLength) >= 0) sawMetadataPdf = true;
  };

  if (archiveCommentLen > 0) {
    await scanZipMetaBytes(buf.subarray(eocdOffset + 22, eocdOffset + 22 + archiveCommentLen));
  }

  let baseOffset = 0;
  if (totalEntries > 0 && (cdOffset + 46 > eocdOffset || buf.readUInt32LE(cdOffset) !== CENTRAL_DIR_HEADER_SIG)) {
    const candidateBase = eocdOffset - cdSize - cdOffset;
    if (candidateBase > 0 && candidateBase + cdOffset + 46 <= eocdOffset && buf.readUInt32LE(candidateBase + cdOffset) === CENTRAL_DIR_HEADER_SIG) {
      baseOffset = candidateBase;
    }
  }
  const actualCdOffset = cdOffset + baseOffset;
  const cdEnd = actualCdOffset + cdSize;
  if (totalEntries > 0 && cdEnd !== eocdOffset) {
    throw unscannableArchiveError("unreferenced gap after ZIP central directory");
  }
  let cursor = actualCdOffset;
  const localRanges: Array<readonly [number, number]> = [];
  const storedPayloadRanges: Array<readonly [number, number]> = [];
  for (let i = 0; i < totalEntries; i += 1) {
    callbacks.assertBudget();
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw unscannableArchiveError("corrupt ZIP central directory header");
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    if (method !== 0 && method !== 8) {
      throw unscannableArchiveError(`unsupported ZIP compression method ${method}`);
    }
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw unscannableArchiveError("ZIP64 entries are not supported");
    }
    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) throw unscannableArchiveError("truncated ZIP central directory entry");

    const entryNameBytes = buf.subarray(cursor + 46, cursor + 46 + nameLen);
    const entryName = entryNameBytes.toString("utf8");
    const cdExtra = extraLen > 0 ? buf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen) : undefined;
    const entryComment = commentLen > 0 ? buf.subarray(cursor + 46 + nameLen + extraLen, entryEnd) : undefined;
    cursor = entryEnd;

    const actualLocalOffset = baseOffset + localOffset;
    if (actualLocalOffset + 30 > actualCdOffset || buf.readUInt32LE(actualLocalOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw unscannableArchiveError("corrupt ZIP local file header");
    }
    const localFlags = buf.readUInt16LE(actualLocalOffset + 6);
    if (((flags | localFlags) & 0x0041) !== 0) {
      throw unscannableArchiveError("encrypted ZIP entry");
    }
    if (buf.readUInt16LE(actualLocalOffset + 8) !== method) {
      throw unscannableArchiveError("ZIP local and central directory compression method mismatch");
    }
    const localNameLen = buf.readUInt16LE(actualLocalOffset + 26);
    const localExtraLen = buf.readUInt16LE(actualLocalOffset + 28);
    const dataStart = actualLocalOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > actualCdOffset) {
      throw unscannableArchiveError("truncated ZIP entry payload");
    }
    const ddLen = ((flags | localFlags) & 0x0008) !== 0
      ? matchZipDataDescriptor(buf, dataEnd, actualCdOffset, expectedCrc, compressedSize, uncompressedSize)
      : 0;
    localRanges.push([actualLocalOffset, dataEnd + ddLen]);
    if (method === 0 && dataEnd > dataStart) storedPayloadRanges.push([dataStart, dataEnd]);
    const localNameBytes = buf.subarray(actualLocalOffset + 30, actualLocalOffset + 30 + localNameLen);
    const localName = localNameBytes.toString("utf8");
    const localExtra = localExtraLen > 0
      ? buf.subarray(actualLocalOffset + 30 + localNameLen, dataStart)
      : undefined;

    const meta = localName !== entryName ? `${entryName}\n${localName}` : entryName;
    if (meta) await callbacks.scanText(meta);
    for (const nameBuf of localName === entryName ? [entryNameBytes] : [entryNameBytes, localNameBytes]) {
      if (findPdfHeaderOffset(nameBuf, nameBuf.byteLength) >= 0) await scanZipMetaBytes(nameBuf);
    }
    if (localExtra) await scanZipMetaBytes(localExtra);
    if (cdExtra) await scanZipMetaBytes(cdExtra);
    if (entryComment) await scanZipMetaBytes(entryComment);

    if (entryName.endsWith("/") && compressedSize === 0 && uncompressedSize === 0) continue;

    const maxOutputLength = Math.min(ARCHIVE_MAX_ENTRY_BYTES, ARCHIVE_MAX_TOTAL_BYTES - state.totalBytes);
    if (uncompressedSize > maxOutputLength) {
      throw unscannableArchiveError("ZIP decompressed size limit exceeded");
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw unscannableArchiveError("ZIP stored entry size mismatch");
      data = compressed;
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, maxOutputLength) });
      } catch {
        throw unscannableArchiveError("corrupt or oversized DEFLATE stream");
      }
      if (data.byteLength !== uncompressedSize) {
        throw unscannableArchiveError("ZIP inflated entry size mismatch");
      }
    }
    if (crc32(data) !== expectedCrc) throw unscannableArchiveError("ZIP entry CRC32 mismatch");

    state.totalBytes += data.byteLength;
    await callbacks.scanBytes(data, entryName, depth + 1, state);
  }

  if (cursor !== cdEnd) throw unscannableArchiveError("corrupt ZIP central directory size");
  const rangeError = validateZipLocalRanges(localRanges, actualCdOffset, false);
  if (rangeError) throw unscannableArchiveError(rangeError);

  const prefixEnd = totalEntries === 0 ? eocdOffset : Math.min(actualCdOffset, localRanges[0]![0]);
  if (prefixEnd > 0) await scanZipMetaBytes(buf.subarray(0, prefixEnd));
  const zipEnd = eocdOffset + 22 + archiveCommentLen;
  if (zipEnd < buf.length) await scanZipMetaBytes(buf.subarray(zipEnd));
  const headerLimit = Math.min(buf.length - 8, 1024);
  for (let off = 0; !sawMetadataPdf && off <= headerLimit; off += 1) {
    if (buf[off] !== 0x25 || !isPdfVersionAt(buf, off)) continue;
    const coveredByStoredPdf = storedPayloadRanges.some(
      ([s, e]) => off >= s && off + 8 <= e && findPdfHeaderAtStart(buf.subarray(s, e)) === off - s,
    );
    if (!coveredByStoredPdf) sawMetadataPdf = true;
  }
  if (sawMetadataPdf) throw unscannableArchiveError("embedded PDF header in ZIP metadata");
}

async function scanGzipArchive(
  bytes: Uint8Array,
  filename: string | null | undefined,
  depth: number,
  state: ArchiveScanState,
  callbacks: ArchiveScanCallbacks,
): Promise<void> {
  callbacks.assertBudget();
  state.totalEntries += 1;
  if (state.totalEntries > ARCHIVE_MAX_ENTRIES) {
    throw unscannableArchiveError(`archive entry count exceeds limit of ${ARCHIVE_MAX_ENTRIES}`);
  }
  const maxOutputLength = Math.min(ARCHIVE_MAX_ENTRY_BYTES, ARCHIVE_MAX_TOTAL_BYTES - state.totalBytes);
  let decompressed: Buffer;
  try {
    decompressed = gunzipSync(bytes, { maxOutputLength: Math.max(1, maxOutputLength) });
  } catch {
    throw unscannableArchiveError("corrupt or oversized GZIP stream");
  }
  if (decompressed.byteLength > maxOutputLength) {
    throw unscannableArchiveError("GZIP total decompressed size limit exceeded");
  }
  state.totalBytes += decompressed.byteLength;
  const lower = filename?.toLowerCase() ?? "";
  const innerName = lower.endsWith(".tgz")
    ? `${filename!.slice(0, -4)}.tar`
    : lower.endsWith(".gz")
      ? filename!.slice(0, -3) || undefined
      : undefined;
  await callbacks.scanBytes(decompressed, innerName, depth + 1, state);
}

function parsePaxRecords(entryBytes: Uint8Array): { path?: string; size?: number } {
  let pos = 0;
  let path: string | undefined;
  let size: number | undefined;
  while (pos < entryBytes.byteLength) {
    let spaceIdx = pos;
    while (spaceIdx < entryBytes.byteLength && entryBytes[spaceIdx]! >= 0x30 && entryBytes[spaceIdx]! <= 0x39) {
      spaceIdx += 1;
    }
    if (spaceIdx === pos || spaceIdx >= entryBytes.byteLength || entryBytes[spaceIdx] !== 0x20) {
      throw unscannableArchiveError("corrupt PAX extended header");
    }
    const lenStr = Buffer.from(entryBytes.buffer, entryBytes.byteOffset + pos, spaceIdx - pos).toString("ascii");
    const recLen = Number(lenStr);
    const minLen = (spaceIdx - pos) + 3;
    if (!Number.isSafeInteger(recLen) || recLen < minLen || pos + recLen > entryBytes.byteLength) {
      throw unscannableArchiveError("corrupt PAX record length");
    }
    if (entryBytes[pos + recLen - 1] !== 0x0a) {
      throw unscannableArchiveError("unterminated PAX record");
    }
    const bodyStart = spaceIdx + 1;
    const bodyLen = pos + recLen - 1 - bodyStart;
    const record = Buffer.from(entryBytes.buffer, entryBytes.byteOffset + bodyStart, bodyLen).toString("utf8");
    const eqIdx = record.indexOf("=");
    if (eqIdx <= 0) throw unscannableArchiveError("malformed PAX key/value");
    const key = record.slice(0, eqIdx);
    const val = record.slice(eqIdx + 1);
    if (key.startsWith("GNU.sparse.")) {
      throw unscannableArchiveError("GNU sparse TAR entries are not supported");
    }
    if (key === "path") path = val;
    if (key === "size") {
      if (!/^\d+$/.test(val)) throw unscannableArchiveError("corrupt PAX entry size");
      const parsed = Number(val);
      if (!Number.isSafeInteger(parsed)) throw unscannableArchiveError("corrupt PAX entry size");
      size = parsed;
    }
    pos += recLen;
  }
  return { path, size };
}

async function scanTarArchive(
  bytes: Uint8Array,
  depth: number,
  state: ArchiveScanState,
  callbacks: ArchiveScanCallbacks,
): Promise<void> {
  if (bytes.byteLength < 512) throw unscannableArchiveError("truncated TAR archive");
  let offset = 0;
  let pendingName: string | undefined;
  let pendingSize: number | undefined;
  const regularSpans: Array<{ start: number; end: number }> = [];
  while (offset < bytes.byteLength) {
    callbacks.assertBudget();
    if (offset + 512 > bytes.byteLength) throw unscannableArchiveError("truncated TAR header");
    if (isTarZeroBlock(bytes, offset)) {
      let tail = offset + 512;
      while (tail + 512 <= bytes.byteLength && isTarZeroBlock(bytes, tail)) tail += 512;
      if (tail < bytes.byteLength) {
        const remainder = bytes.subarray(tail);
        if (remainder.some((b) => b !== 0)) {
          await callbacks.scanBytes(remainder, undefined, depth + 1, state);
        }
      }
      break;
    }
    if (!isTarHeaderBlock(bytes, offset)) throw unscannableArchiveError("corrupt TAR header checksum");
    const typeflag = bytes[offset + 156]!;
    if (typeflag === 0x67) throw unscannableArchiveError("PAX global TAR headers are not supported");
    if (typeflag === 0x53) throw unscannableArchiveError("GNU sparse TAR entries are not supported");
    const isMetaHeader = typeflag === 0x78 || typeflag === 0x58 || typeflag === 0x4c || typeflag === 0x4b;

    const headerSize = parseTarSize(bytes, offset);
    if (headerSize === null) throw unscannableArchiveError("corrupt TAR entry size");
    const size = isMetaHeader ? headerSize : (pendingSize ?? headerSize);
    if (!isMetaHeader) pendingSize = undefined;
    if (size < 0 || size > ARCHIVE_MAX_ENTRY_BYTES) {
      throw unscannableArchiveError(`TAR entry exceeds ${ARCHIVE_MAX_ENTRY_BYTES} byte limit`);
    }
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.byteLength) throw unscannableArchiveError("truncated TAR entry payload");
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;
    for (let p = dataEnd; p < Math.min(nextOffset, bytes.byteLength); p += 1) {
      if (bytes[p] !== 0) throw unscannableArchiveError("non-zero TAR block padding");
    }

    state.totalEntries += 1;
    if (state.totalEntries > ARCHIVE_MAX_ENTRIES) {
      throw unscannableArchiveError(`archive entry count exceeds limit of ${ARCHIVE_MAX_ENTRIES}`);
    }
    if (state.totalBytes + size > ARCHIVE_MAX_TOTAL_BYTES) {
      throw unscannableArchiveError(`archive total decompressed size exceeds ${ARCHIVE_MAX_TOTAL_BYTES} byte limit`);
    }
    state.totalBytes += size;
    const rawName = readTarString(bytes, offset, 100);
    const prefix = readTarString(bytes, offset + 345, 155);
    const linkname = readTarString(bytes, offset + 157, 100);
    const headerName = prefix ? `${prefix}/${rawName}` : rawName;
    const targetName = isMetaHeader ? headerName : (pendingName ?? headerName);
    if (!isMetaHeader) pendingName = undefined;
    if (headerName) await callbacks.scanText(headerName);
    if (!isMetaHeader && targetName && targetName !== headerName) await callbacks.scanText(targetName);
    if (linkname) await callbacks.scanText(linkname);

    const entryBytes = bytes.subarray(dataStart, dataEnd);
    if (isMetaHeader) {
      const metaText = Buffer.from(entryBytes.buffer, entryBytes.byteOffset, entryBytes.byteLength).toString("utf8");
      if (metaText) await callbacks.scanText(metaText);
      if (typeflag === 0x4c) pendingName = metaText.replace(/\0+$/, "");
      if (typeflag === 0x78 || typeflag === 0x58) {
        const pax = parsePaxRecords(entryBytes);
        if (pax.path !== undefined) pendingName = pax.path;
        if (pax.size !== undefined) pendingSize = pax.size;
      }
    } else if (size > 0) {
      regularSpans.push({ start: dataStart, end: dataEnd });
      await callbacks.scanBytes(entryBytes, targetName || undefined, depth + 1, state);
    }
    offset = nextOffset;
  }
  assertNoTarPdfPolyglot(bytes, regularSpans);
  assertNoTarZipPolyglot(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), regularSpans);
}

function isPlausibleZipEocdAt(buf: Buffer, pos: number): boolean {
  const diskNum = buf.readUInt16LE(pos + 4);
  const cdStartDisk = buf.readUInt16LE(pos + 6);
  const diskEntries = buf.readUInt16LE(pos + 8);
  const totalEntries = buf.readUInt16LE(pos + 10);
  const cdSize = buf.readUInt32LE(pos + 12);
  const cdOffset = buf.readUInt32LE(pos + 16);
  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries || cdOffset + cdSize > pos) {
    return false;
  }
  if (totalEntries === 0) return cdSize === 0;
  const directValid = cdOffset + 46 <= pos && buf.readUInt32LE(cdOffset) === CENTRAL_DIR_HEADER_SIG;
  const shiftedCd = pos - cdSize;
  const shiftedValid =
    shiftedCd >= cdOffset
    && shiftedCd + 46 <= pos
    && buf.readUInt32LE(shiftedCd) === CENTRAL_DIR_HEADER_SIG;
  return directValid || shiftedValid;
}

function assertNoTarZipPolyglot(
  buf: Buffer,
  regularSpans: readonly { start: number; end: number }[],
): void {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (
    let pos = buf.indexOf(EOCD_SIG_BYTES, minOffset);
    pos >= 0 && pos <= buf.length - 22;
    pos = buf.indexOf(EOCD_SIG_BYTES, pos + 1)
  ) {
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen > buf.length) continue;
    if (pos >= 20 && buf.readUInt32LE(pos - 20) === ZIP64_EOCD_LOCATOR_SIG) {
      throw unscannableArchiveError("TAR archive contains split ZIP polyglot");
    }
    if (!isPlausibleZipEocdAt(buf, pos)) continue;
    const cdSize = buf.readUInt32LE(pos + 12);
    const cdOffset = buf.readUInt32LE(pos + 16);
    const enclosing = regularSpans.find((s) => pos >= s.start && pos + 22 + commentLen <= s.end);
    const innerEocd = enclosing ? findEocdOffset(buf.subarray(enclosing.start, enclosing.end)) : -1;
    const exactZeroSfx = enclosing !== undefined && enclosing.start + cdOffset + cdSize === pos;
    const directOuterCdCollision =
      cdOffset !== pos - cdSize
      && cdOffset + 46 <= pos
      && buf.readUInt32LE(cdOffset) === CENTRAL_DIR_HEADER_SIG;
    if (!enclosing || innerEocd !== pos - enclosing.start || !exactZeroSfx || directOuterCdCollision) {
      throw unscannableArchiveError("TAR archive contains split ZIP polyglot");
    }
  }
}

function assertNoTarPdfPolyglot(
  bytes: Uint8Array,
  regularSpans: readonly { start: number; end: number }[],
): void {
  if (!hasPreamblePdfMagic(bytes)) return;
  const pdfAt = findPdfHeaderOffset(bytes, 1024);
  const first = regularSpans[0];
  if (pdfAt !== 512 || first?.start !== 512) {
    throw unscannableArchiveError("TAR archive contains PDF polyglot header");
  }
  const firstBuf = Buffer.from(bytes.buffer, bytes.byteOffset + 512, first.end - 512);
  if (!firstBuf.includes("%%EOF")) {
    throw unscannableArchiveError("TAR archive contains split PDF polyglot");
  }
  let cursor = first.end;
  for (let i = 1; i < regularSpans.length; i += 1) {
    const span = regularSpans[i]!;
    if (findPdfHeaderAtStart(bytes.subarray(span.start, span.end)) >= 0) {
      if (hasPdfContinuationStructure(bytes.subarray(cursor, span.start))) {
        throw unscannableArchiveError("TAR archive contains split PDF polyglot");
      }
      cursor = span.end;
    }
  }
  if (hasPdfContinuationStructure(bytes.subarray(cursor))) {
    throw unscannableArchiveError("TAR archive contains split PDF polyglot");
  }
}

export async function scanArchiveBytes(
  bytes: Uint8Array,
  kind: ArchiveKind,
  filename: string | null | undefined,
  depth: number,
  state: ArchiveScanState,
  callbacks: ArchiveScanCallbacks,
): Promise<void> {
  if (depth > ARCHIVE_MAX_DEPTH) {
    throw unscannableArchiveError(`nested archive depth exceeds limit of ${ARCHIVE_MAX_DEPTH}`);
  }
  if (kind === "zip") {
    await scanZipArchive(bytes, depth, state, callbacks);
  } else if (kind === "gzip") {
    await scanGzipArchive(bytes, filename, depth, state, callbacks);
  } else if (kind === "tar") {
    await scanTarArchive(bytes, depth, state, callbacks);
  } else if (kind === "pdf") {
    await scanPdfDocument(bytes, depth, state, callbacks);
  } else {
    throw unscannableArchiveError(`unsupported compressed format (${kind})`);
  }
}
