import { crc32, gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { PiiError } from "./evaluator.js";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;

const ARCHIVE_MAX_ENTRIES = 512;
const ARCHIVE_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const ARCHIVE_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const ARCHIVE_MAX_DEPTH = 2;
const PDF_MAX_DICT_BYTES = 64 * 1024;
const BZIP2_BLOCK_MAGIC = [0x31, 0x41, 0x59, 0x26, 0x53, 0x59] as const;
const BZIP2_EOS_MAGIC = [0x17, 0x72, 0x45, 0x38, 0x50, 0x90] as const;

const ZIP_MIME_TYPES = new Set(["application/zip", "application/x-zip", "application/x-zip-compressed"]);
const GZIP_MIME_TYPES = new Set(["application/gzip", "application/x-gzip"]);
const PDF_MIME_TYPES = new Set(["application/pdf", "application/x-pdf"]);
const UNSUPPORTED_MIME_KINDS: Readonly<Record<string, UnsupportedArchiveKind>> = {
  "application/x-bzip2": "bzip2", "application/bzip2": "bzip2", "application/x-xz": "xz",
  "application/zstd": "zstd", "application/x-zstd": "zstd", "application/x-7z-compressed": "7z",
  "application/vnd.rar": "rar", "application/x-rar-compressed": "rar", "application/x-rar": "rar",
  "application/x-lz4": "lz4",
};

function unscannableArchiveError(reason: string): PiiError {
  return new PiiError("PII_ARCHIVE_UNSCANNABLE", undefined, {
    message: `Blocked locally because compressed attachment could not be scanned for PII (${reason}).`,
    hint:
      "Upload an unencrypted, valid ZIP/GZIP/PDF within scan limits "
      + "(max 512 entries, 20 MiB/entry, 50 MiB total, depth <= 2) or extract the files before uploading.",
  });
}

type UnsupportedArchiveKind = "bzip2" | "xz" | "zstd" | "7z" | "rar" | "lz4";
type ArchiveKind = "zip" | "gzip" | "pdf" | UnsupportedArchiveKind;

const EXTENSION_KINDS: readonly (readonly [string, ArchiveKind])[] = [
  [".zip", "zip"], [".gz", "gzip"], [".tgz", "gzip"], [".pdf", "pdf"],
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

function hasPrefixAt(bytes: Uint8Array, offset: number, prefix: readonly number[]): boolean {
  if (bytes.byteLength < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  let i = 0;
  if (hasPrefixAt(bytes, 0, [0xef, 0xbb, 0xbf])) i = 3;
  while (i < bytes.byteLength && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0d || bytes[i] === 0x0a)) {
    i += 1;
  }
  return (
    hasPrefixAt(bytes, i, [0x25, 0x50, 0x44, 0x46, 0x2d])
    && i + 7 < bytes.byteLength
    && bytes[i + 5]! >= 0x30 && bytes[i + 5]! <= 0x39
    && bytes[i + 6] === 0x2e
    && bytes[i + 7]! >= 0x30 && bytes[i + 7]! <= 0x39
  );
}

const UNSUPPORTED_MAGIC: readonly (readonly [readonly number[], UnsupportedArchiveKind])[] = [
  [[0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00], "xz"],
  [[0x28, 0xb5, 0x2f, 0xfd], "zstd"],
  [[0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c], "7z"],
  [[0x52, 0x61, 0x72, 0x21, 0x1a, 0x07], "rar"],
  [[0x04, 0x22, 0x4d, 0x18], "lz4"],
];

export function detectArchiveKind(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
  altFilename?: string | null,
): ArchiveKind | null {
  if (bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const b2 = bytes[2];
    const b3 = bytes[3];
    if ((b2 === 0x03 && b3 === 0x04) || (b2 === 0x05 && b3 === 0x06) || (b2 === 0x07 && b3 === 0x08)) {
      return "zip";
    }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
  if (
    bytes.byteLength >= 4 && bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68
    && bytes[3]! >= 0x31 && bytes[3]! <= 0x39
    && (bytes.byteLength < 10 || hasPrefixAt(bytes, 4, BZIP2_BLOCK_MAGIC) || hasPrefixAt(bytes, 4, BZIP2_EOS_MAGIC))
  ) return "bzip2";
  for (const [magic, kind] of UNSUPPORTED_MAGIC) {
    if (hasPrefixAt(bytes, 0, magic)) return kind;
  }
  if (hasPdfMagic(bytes)) return "pdf";

  const nameKind = archiveKindFromFilename(filename) ?? archiveKindFromFilename(altFilename);
  if (nameKind !== null) return nameKind;
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (ZIP_MIME_TYPES.has(mediaType)) return "zip";
  if (GZIP_MIME_TYPES.has(mediaType)) return "gzip";
  if (PDF_MIME_TYPES.has(mediaType)) return "pdf";
  const unsupportedMime = UNSUPPORTED_MIME_KINDS[mediaType];
  if (unsupportedMime) return unsupportedMime;
  if (findEocdOffset(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)) >= 0) {
    return "zip";
  }
  return null;
}

export interface ArchiveScanState {
  totalBytes: number;
  totalEntries: number;
}

interface ArchiveScanCallbacks {
  assertBudget: () => void;
  scanText: (text: string) => Promise<void>;
  scanBytes: (bytes: Uint8Array, filename: string | undefined, depth: number, state: ArchiveScanState) => Promise<void>;
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < 22) return -1;
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === END_OF_CENTRAL_DIR_SIG && i + 22 + buf.readUInt16LE(i + 20) === buf.length) {
      return i;
    }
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

  if (archiveCommentLen > 0) {
    const archiveComment = buf.subarray(eocdOffset + 22, eocdOffset + 22 + archiveCommentLen).toString("utf8");
    if (archiveComment.length > 0) await callbacks.scanText(archiveComment);
  }

  const cdEnd = cdOffset + cdSize;
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    callbacks.assertBudget();
    if (cursor + 46 > cdEnd || buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw unscannableArchiveError("corrupt ZIP central directory header");
    }
    const flags = buf.readUInt16LE(cursor + 8);
    if ((flags & 0x0001) !== 0) throw unscannableArchiveError("encrypted ZIP entry");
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

    const entryName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    const entryComment = commentLen > 0
      ? buf.subarray(cursor + 46 + nameLen + extraLen, entryEnd).toString("utf8")
      : "";
    cursor = entryEnd;

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw unscannableArchiveError("corrupt ZIP local file header");
    }
    if ((buf.readUInt16LE(localOffset + 6) & 0x0001) !== 0) {
      throw unscannableArchiveError("encrypted ZIP entry");
    }
    if (buf.readUInt16LE(localOffset + 8) !== method) {
      throw unscannableArchiveError("ZIP local and central directory compression method mismatch");
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > cdOffset) {
      throw unscannableArchiveError("truncated ZIP entry payload");
    }
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString("utf8");

    const meta = [entryName, localName !== entryName ? localName : "", entryComment].filter(Boolean).join("\n");
    if (meta) await callbacks.scanText(meta);

    if (entryName.endsWith("/") && compressedSize === 0 && uncompressedSize === 0) continue;

    const maxOutputLength = Math.min(ARCHIVE_MAX_ENTRY_BYTES, ARCHIVE_MAX_TOTAL_BYTES - state.totalBytes);
    if (uncompressedSize > maxOutputLength) {
      throw unscannableArchiveError("ZIP decompressed size limit exceeded");
    }

    const compressed = buf.subarray(dataStart, dataStart + compressedSize);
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
  const innerName = filename && filename.toLowerCase().endsWith(".gz")
    ? filename.slice(0, -3) || undefined
    : undefined;
  await callbacks.scanBytes(decompressed, innerName, depth + 1, state);
}

const PDF_ESCAPE_MAP: Readonly<Record<number, string>> = {
  0x6e: "\n", 0x72: "\r", 0x74: "\t", 0x62: "\b", 0x66: "\f",
};
const PDF_WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const PDF_DELIM_OR_WS = new Set([
  0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25,
]);
const PDF_FLATE_FILTERS = new Set(["/FlateDecode", "/Fl"]);
const PDF_IMAGE_ONLY_FILTERS = new Set([
  "/DCTDecode", "/DCT", "/JPXDecode", "/JBIG2Decode", "/CCITTFaxDecode", "/CCF",
]);

function skipPdfComment(buf: Uint8Array, i: number, limit = buf.byteLength): number {
  while (i < limit && buf[i] !== 0x0a && buf[i] !== 0x0d) i += 1;
  return i;
}

function skipPdfWsAndComments(buf: Uint8Array, i: number, limit = buf.byteLength): number {
  while (i < limit) {
    if (buf[i] === 0x25) i = skipPdfComment(buf, i, limit);
    else if (PDF_WS.has(buf[i]!)) i += 1;
    else break;
  }
  return i;
}

function skipPdfLiteralStrict(buf: Uint8Array, i: number, limit = buf.byteLength): number {
  let litDepth = 1;
  i += 1;
  while (i < limit && litDepth > 0) {
    if (buf[i] === 0x5c) {
      i += 2;
    } else {
      if (buf[i] === 0x28) litDepth += 1;
      else if (buf[i] === 0x29) litDepth -= 1;
      i += 1;
    }
  }
  if (litDepth > 0) throw unscannableArchiveError("unterminated PDF literal string");
  return i;
}

function decodePdfName(raw: string): string {
  if (!raw.includes("#")) return raw;
  return raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function readPdfName(buf: Buffer, i: number, limit = buf.length): [string, number] {
  let end = i + 1;
  while (end < limit && !PDF_DELIM_OR_WS.has(buf[end]!)) end += 1;
  return [decodePdfName(buf.subarray(i, end).toString("latin1")), end];
}

function readPdfWord(buf: Buffer, i: number, limit: number): [string, number] {
  let end = i;
  while (end < limit && !PDF_DELIM_OR_WS.has(buf[end]!)) end += 1;
  return [buf.subarray(i, end).toString("latin1"), end];
}

function trySkipIndirectRefSuffix(buf: Buffer, pos: number, limit: number): number {
  const p1 = skipPdfWsAndComments(buf, pos, limit);
  const [gen, p2] = readPdfWord(buf, p1, limit);
  if (!/^\d+$/.test(gen)) return -1;
  const p3 = skipPdfWsAndComments(buf, p2, limit);
  const [refKw, p4] = readPdfWord(buf, p3, limit);
  return refKw === "R" ? p4 : -1;
}

function isPdfHexBody(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const c = buf[i]!;
    if (
      !(c >= 0x30 && c <= 0x39)
      && !(c >= 0x41 && c <= 0x46)
      && !(c >= 0x61 && c <= 0x66)
      && !PDF_WS.has(c)
    ) {
      return false;
    }
  }
  return true;
}

function skipPdfHex(buf: Buffer, pos: number, limit: number): number {
  const end = buf.indexOf(0x3e, pos + 1);
  if (end < 0 || end >= limit) throw unscannableArchiveError("unterminated PDF hex string");
  return end + 1;
}

function skipPdfValue(buf: Buffer, pos: number, limit: number, depth = 0): number {
  if (depth > 16) throw unscannableArchiveError("PDF stream dictionary nesting exceeds limit");
  pos = skipPdfWsAndComments(buf, pos, limit);
  if (pos >= limit) throw unscannableArchiveError("malformed PDF stream dictionary");
  const b = buf[pos]!;
  if (b === 0x28) return skipPdfLiteralStrict(buf, pos, limit);
  if (b === 0x2f) return readPdfName(buf, pos, limit)[1];
  if (b === 0x3c && pos + 1 < limit && buf[pos + 1] === 0x3c) {
    let i = pos + 2;
    while (true) {
      i = skipPdfWsAndComments(buf, i, limit);
      if (i + 1 < limit && buf[i] === 0x3e && buf[i + 1] === 0x3e) return i + 2;
      if (i >= limit || buf[i] !== 0x2f) throw unscannableArchiveError("malformed nested PDF dictionary");
      i = skipPdfValue(buf, readPdfName(buf, i, limit)[1], limit, depth + 1);
    }
  }
  if (b === 0x3c) return skipPdfHex(buf, pos, limit);
  if (b === 0x5b) {
    let i = pos + 1;
    while (true) {
      i = skipPdfWsAndComments(buf, i, limit);
      if (i >= limit) throw unscannableArchiveError("unterminated PDF array");
      if (buf[i] === 0x5d) return i + 1;
      i = skipPdfValue(buf, i, limit, depth + 1);
    }
  }
  if (PDF_DELIM_OR_WS.has(b)) throw unscannableArchiveError("malformed PDF stream dictionary");
  const [word, end] = readPdfWord(buf, pos, limit);
  if (/^\d+$/.test(word)) {
    const refEnd = trySkipIndirectRefSuffix(buf, end, limit);
    if (refEnd >= 0) return refEnd;
  }
  return end;
}

function parsePdfStreamDict(dictBuf: Buffer): { filters: string[]; declaredLength: number | null } {
  let pos = 2;
  const limit = dictBuf.length - 2;
  let filters: string[] | null = null;
  let sawLength = false;
  let declaredLength: number | null = null;

  while (true) {
    pos = skipPdfWsAndComments(dictBuf, pos, limit);
    if (pos >= limit) break;
    if (dictBuf[pos] !== 0x2f) throw unscannableArchiveError("malformed PDF stream dictionary");
    const [key, afterKey] = readPdfName(dictBuf, pos, limit);
    pos = skipPdfWsAndComments(dictBuf, afterKey, limit);
    if (key === "/Filter") {
      if (filters !== null) throw unscannableArchiveError("duplicate PDF /Filter key");
      if (pos < limit && dictBuf[pos] === 0x2f) {
        const [name, nextPos] = readPdfName(dictBuf, pos, limit);
        filters = [name];
        pos = nextPos;
      } else if (pos < limit && dictBuf[pos] === 0x5b) {
        pos += 1;
        const list: string[] = [];
        while (true) {
          pos = skipPdfWsAndComments(dictBuf, pos, limit);
          if (pos >= limit) throw unscannableArchiveError("unterminated PDF /Filter array");
          if (dictBuf[pos] === 0x5d) {
            pos += 1;
            break;
          }
          if (dictBuf[pos] !== 0x2f) throw unscannableArchiveError("unsupported non-name PDF /Filter entry");
          const [name, nextPos] = readPdfName(dictBuf, pos, limit);
          list.push(name);
          pos = nextPos;
        }
        if (list.length === 0) throw unscannableArchiveError("empty PDF /Filter array");
        filters = list;
      } else {
        throw unscannableArchiveError("unsupported indirect or non-name PDF /Filter");
      }
    } else if (key === "/Length") {
      if (sawLength) throw unscannableArchiveError("duplicate PDF /Length key");
      sawLength = true;
      if (pos < limit && !PDF_DELIM_OR_WS.has(dictBuf[pos]!)) {
        const [word, end] = readPdfWord(dictBuf, pos, limit);
        if (/^\+?\d+$/.test(word)) {
          const refEnd = word.startsWith("+") ? -1 : trySkipIndirectRefSuffix(dictBuf, end, limit);
          if (refEnd >= 0) {
            pos = refEnd;
          } else {
            declaredLength = Number(word);
            pos = end;
          }
        } else {
          pos = end;
        }
      } else {
        pos = skipPdfValue(dictBuf, pos, limit);
      }
    } else {
      pos = skipPdfValue(dictBuf, pos, limit);
    }
  }
  return { filters: filters ?? [], declaredLength };
}

function decodePdfHexString(content: Uint8Array, start: number, end: number): string {
  const hex = Buffer.from(content.subarray(start, end)).toString("latin1").replace(/[^0-9a-fA-F]/g, "");
  if (!hex) return "";
  const raw = Buffer.from(hex.length % 2 === 1 ? `${hex}0` : hex, "hex");
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < raw.length; i += 2) out += String.fromCharCode((raw[i]! << 8) | raw[i + 1]!);
    return out;
  }
  return raw.toString("latin1");
}

function extractPdfTextStrings(content: Uint8Array): string {
  const parts: string[] = [];
  let hasClosingGt = true;
  for (let i = 0; i < content.byteLength; ) {
    const b = content[i]!;
    if (b === 0x25) {
      i = skipPdfComment(content, i);
    } else if (b === 0x3c) {
      if (content[i + 1] === 0x3c) {
        i += 2;
      } else if (hasClosingGt) {
        const end = content.indexOf(0x3e, i + 1);
        if (end >= 0) {
          const decoded = decodePdfHexString(content, i + 1, end);
          if (decoded) parts.push(decoded);
          i = end + 1;
        } else {
          hasClosingGt = false;
          i += 1;
        }
      } else {
        i += 1;
      }
    } else if (b === 0x28) {
      let depth = 1;
      let cur = "";
      i += 1;
      while (i < content.byteLength && depth > 0) {
        const c = content[i]!;
        if (c === 0x5c) {
          i += 1;
          if (i >= content.byteLength) break;
          const esc = content[i]!;
          if (esc === 0x0d) {
            if (content[i + 1] === 0x0a) i += 1;
          } else if (esc >= 0x30 && esc <= 0x37) {
            let oct = esc - 0x30;
            for (let k = 0; k < 2 && i + 1 < content.byteLength; k += 1) {
              const next = content[i + 1]!;
              if (next < 0x30 || next > 0x37) break;
              oct = (oct << 3) | (next - 0x30);
              i += 1;
            }
            cur += String.fromCharCode(oct & 0xff);
          } else if (esc !== 0x0a) {
            cur += PDF_ESCAPE_MAP[esc] ?? String.fromCharCode(esc);
          }
        } else if (c === 0x28) {
          depth += 1;
          cur += "(";
        } else if (c === 0x29) {
          depth -= 1;
          if (depth > 0) cur += ")";
        } else if (c >= 0x20 && c <= 0x7e) {
          cur += String.fromCharCode(c);
        } else if (c === 0x09 || c === 0x0a || c === 0x0d) {
          cur += " ";
        }
        i += 1;
      }
      if (cur) parts.push(cur);
    } else {
      i += 1;
    }
  }
  return parts.join("");
}

function matchStreamKeywordEol(buf: Buffer, i: number): number {
  if (i + 6 > buf.length || buf.subarray(i, i + 6).toString("latin1") !== "stream") return -1;
  let j = i + 6;
  while (j < buf.length && (buf[j] === 0x20 || buf[j] === 0x09)) j += 1;
  if (j >= buf.length) return -1;
  if (buf[j] === 0x0d && buf[j + 1] === 0x0a) return j + 2;
  return buf[j] === 0x0a || buf[j] === 0x0d ? j + 1 : -1;
}

function isPdfTokenAt(buf: Buffer, pos: number, kw: string): boolean {
  const end = pos + kw.length;
  return (
    pos >= 0
    && end <= buf.length
    && (pos === 0 || PDF_DELIM_OR_WS.has(buf[pos - 1]!))
    && buf.subarray(pos, end).toString("latin1") === kw
    && (end === buf.length || PDF_DELIM_OR_WS.has(buf[end]!))
  );
}

function isSafePdfImageStream(filters: readonly string[], rawStream: Buffer): boolean {
  const first = filters[0];
  if ((first === "/DCTDecode" || first === "/DCT") && !hasPrefixAt(rawStream, 0, [0xff, 0xd8])) return false;
  if (
    first === "/JPXDecode"
    && !hasPrefixAt(rawStream, 0, [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50])
    && !hasPrefixAt(rawStream, 0, [0xff, 0x4f, 0xff, 0x51])
  ) {
    return false;
  }
  if (rawStream.includes("endstream")) return false;
  if (
    rawStream.includes("<<")
    && (
      rawStream.includes("stream")
      || rawStream.includes("/Encrypt")
      || rawStream.includes("/FlateDecode")
      || rawStream.includes("/Fl ")
      || rawStream.includes("/Fl>")
      || rawStream.includes("/Fl\n")
      || rawStream.includes("/Fl\r")
    )
  ) {
    return false;
  }
  return true;
}

function resolvePdfStreamBounds(
  buf: Buffer,
  dataStart: number,
  declaredLength: number | null,
): { dataEnd: number; endstreamIdx: number } {
  if (declaredLength !== null && Number.isSafeInteger(declaredLength) && declaredLength >= 0) {
    const candidateEnd = dataStart + declaredLength;
    if (candidateEnd <= buf.length) {
      let p = candidateEnd;
      const maxWsEnd = Math.min(buf.length, candidateEnd + 16);
      while (p < maxWsEnd && (buf[p] === 0x20 || buf[p] === 0x09 || buf[p] === 0x0d || buf[p] === 0x0a)) p += 1;
      if (isPdfTokenAt(buf, p, "endstream")) return { dataEnd: candidateEnd, endstreamIdx: p };
    }
  }
  let endstreamIdx = -1;
  let firstEndstream = -1;
  let searchFrom = dataStart;
  let skippedTo = -1;
  while (searchFrom < buf.length) {
    const idx = buf.indexOf("endstream", searchFrom, "latin1");
    if (idx < 0) break;
    if (firstEndstream < 0) firstEndstream = idx;
    if (idx + 9 >= skippedTo && isPdfTokenAt(buf, idx, "endstream")) {
      const afterEndstream = skipPdfWsAndComments(buf, idx + 9, buf.length);
      skippedTo = afterEndstream;
      if (isPdfTokenAt(buf, afterEndstream, "endobj")) {
        endstreamIdx = idx;
        break;
      }
    }
    searchFrom = idx + 9;
  }
  if (endstreamIdx < 0) endstreamIdx = firstEndstream;
  if (endstreamIdx < 0) throw unscannableArchiveError("unterminated PDF stream");
  let dataEnd = endstreamIdx;
  if (dataEnd >= dataStart + 2 && buf[dataEnd - 2] === 0x0d && buf[dataEnd - 1] === 0x0a) dataEnd -= 2;
  else if (dataEnd >= dataStart + 1 && (buf[dataEnd - 1] === 0x0a || buf[dataEnd - 1] === 0x0d)) dataEnd -= 1;
  return { dataEnd, endstreamIdx };
}

function inflatePdfFlate(rawStream: Buffer, maxOut: number): Buffer {
  const opts = { maxOutputLength: Math.max(1, maxOut) };
  try {
    return inflateSync(rawStream, opts);
  } catch {
    try {
      return inflateRawSync(rawStream, opts);
    } catch {
      throw unscannableArchiveError("corrupt or oversized PDF FlateDecode stream");
    }
  }
}

async function scanPdfDocument(
  bytes: Uint8Array,
  depth: number,
  state: ArchiveScanState,
  callbacks: ArchiveScanCallbacks,
): Promise<void> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dictDepth = 0;
  let curDictStart = -1;
  let lastDict: { start: number; end: number } | null = null;

  for (let i = 0; i < buf.length; ) {
    const b = buf[i]!;
    if (b === 0x25) {
      const end = skipPdfComment(buf, i);
      const comment = buf.subarray(i + 1, end);
      if (comment.includes("<<") && (comment.includes("/") || comment.includes("stream"))) {
        throw unscannableArchiveError("suspicious PDF comment");
      }
      i = end;
      continue;
    }
    if (PDF_WS.has(b)) {
      i += 1;
      continue;
    }
    if (b === 0x28) {
      const end = skipPdfLiteralStrict(buf, i);
      if (end - i > PDF_MAX_DICT_BYTES) throw unscannableArchiveError("oversized PDF literal string");
      const litBody = buf.subarray(i + 1, end - 1).toString("latin1");
      const smuggled = dictDepth === 0
        ? litBody.includes("<<") || litBody.includes("stream")
        : litBody.includes("<<") && (litBody.includes("/") || litBody.includes("stream"));
      if (smuggled) throw unscannableArchiveError("suspicious PDF literal string");
      if (dictDepth === 0) lastDict = null;
      i = end;
      continue;
    }
    if (b === 0x3c && buf[i + 1] === 0x3c) {
      if (dictDepth === 0) {
        curDictStart = i;
        lastDict = null;
      }
      dictDepth += 1;
      i += 2;
      continue;
    }
    if (b === 0x3c && dictDepth > 0) {
      const hexEnd = buf.indexOf(0x3e, i + 1);
      if (hexEnd < 0 || hexEnd - i > PDF_MAX_DICT_BYTES || !isPdfHexBody(buf, i + 1, hexEnd)) {
        throw unscannableArchiveError("unterminated or invalid PDF hex string");
      }
      i = hexEnd + 1;
      continue;
    }
    if (b === 0x3e && buf[i + 1] === 0x3e) {
      if (dictDepth > 0) {
        dictDepth -= 1;
        if (dictDepth === 0 && curDictStart >= 0) {
          lastDict = { start: curDictStart, end: i + 2 };
          curDictStart = -1;
        }
      } else {
        lastDict = null;
      }
      i += 2;
      continue;
    }
    if (b === 0x2f) {
      const [name, end] = readPdfName(buf, i);
      if (name === "/Encrypt") {
        throw unscannableArchiveError("encrypted PDF cannot be scanned for PII");
      }
      if (dictDepth === 0) lastDict = null;
      i = end;
      continue;
    }
    if (!PDF_DELIM_OR_WS.has(b) && (i === 0 || PDF_DELIM_OR_WS.has(buf[i - 1]!))) {
      if (isPdfTokenAt(buf, i, "endobj")) {
        if (dictDepth > 0) throw unscannableArchiveError("unclosed PDF dictionary before endobj");
        lastDict = null;
        i += 6;
        continue;
      }
      if (isPdfTokenAt(buf, i, "endstream")) {
        throw unscannableArchiveError("unexpected PDF endstream");
      }
      const dataStart = matchStreamKeywordEol(buf, i);
      if (dataStart >= 0) {
        if (dictDepth > 0) throw unscannableArchiveError("unclosed PDF dictionary before stream");
        if (lastDict === null) throw unscannableArchiveError("PDF stream without preceding dictionary");
        callbacks.assertBudget();
        if (lastDict.end - lastDict.start > PDF_MAX_DICT_BYTES) {
          throw unscannableArchiveError("PDF stream dictionary exceeds size limit");
        }
        const { filters, declaredLength } = parsePdfStreamDict(buf.subarray(lastDict.start, lastDict.end));
        lastDict = null;
        const { dataEnd, endstreamIdx } = resolvePdfStreamBounds(buf, dataStart, declaredLength);
        if (filters.includes("/Crypt")) {
          throw unscannableArchiveError("encrypted PDF stream cannot be scanned for PII");
        }
        if (dataEnd > dataStart) {
          const rawStream = buf.subarray(dataStart, dataEnd);
          if (filters.length === 0) {
            const extracted = extractPdfTextStrings(rawStream);
            if (extracted.length > 0) await callbacks.scanText(extracted);
          } else if (filters.length === 1 && PDF_FLATE_FILTERS.has(filters[0]!)) {
            state.totalEntries += 1;
            if (state.totalEntries > ARCHIVE_MAX_ENTRIES) {
              throw unscannableArchiveError(`PDF stream count exceeds limit of ${ARCHIVE_MAX_ENTRIES}`);
            }
            const maxOut = Math.min(ARCHIVE_MAX_ENTRY_BYTES, ARCHIVE_MAX_TOTAL_BYTES - state.totalBytes);
            if (maxOut <= 0) throw unscannableArchiveError("PDF total decompressed size limit exceeded");
            const inflated = inflatePdfFlate(rawStream, maxOut);
            if (inflated.byteLength > maxOut) throw unscannableArchiveError("PDF total decompressed size limit exceeded");
            state.totalBytes += inflated.byteLength;
            await callbacks.scanBytes(inflated, undefined, depth + 1, state);
            const extracted = extractPdfTextStrings(inflated);
            if (extracted.length > 0) await callbacks.scanText(extracted);
          } else if (!filters.every((f) => PDF_IMAGE_ONLY_FILTERS.has(f)) || !isSafePdfImageStream(filters, rawStream)) {
            throw unscannableArchiveError(`unsupported or invalid PDF stream filter (${filters.join(", ")})`);
          }
        }
        i = endstreamIdx + 9;
        continue;
      }
      if (dictDepth === 0) lastDict = null;
      while (i < buf.length && !PDF_DELIM_OR_WS.has(buf[i]!)) i += 1;
      continue;
    }
    if (dictDepth === 0) lastDict = null;
    i += 1;
  }
  if (dictDepth > 0) throw unscannableArchiveError("unterminated PDF dictionary");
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
  } else if (kind === "pdf") {
    await scanPdfDocument(bytes, depth, state, callbacks);
  } else {
    throw unscannableArchiveError(`unsupported compressed format (${kind})`);
  }
}
