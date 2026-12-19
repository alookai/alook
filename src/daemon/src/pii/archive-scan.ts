import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import { PiiError } from "./evaluator.js";

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;

const ARCHIVE_MAX_ENTRIES = 512;
const ARCHIVE_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const ARCHIVE_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const ARCHIVE_MAX_DEPTH = 2;

const ZIP_MIME_TYPES = new Set(["application/zip", "application/x-zip", "application/x-zip-compressed"]);
const GZIP_MIME_TYPES = new Set(["application/gzip", "application/x-gzip"]);

function unscannableArchiveError(reason: string): PiiError {
  return new PiiError("PII_ARCHIVE_UNSCANNABLE", undefined, {
    message: `Blocked locally because compressed attachment could not be scanned for PII (${reason}).`,
    hint: "Upload an unencrypted, valid ZIP/GZIP archive within scan limits (max 512 entries, 20 MiB/entry, 50 MiB total, depth <= 2) or extract the files before uploading.",
  });
}

type ArchiveKind = "zip" | "gzip";

function archiveKindFromFilename(filename?: string | null): ArchiveKind | null {
  const lowerName = filename?.toLowerCase().split(/[\\/]/).pop() ?? "";
  if (lowerName.endsWith(".zip")) return "zip";
  if (lowerName.endsWith(".gz")) return "gzip";
  return null;
}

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
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return "gzip";
  }
  const nameKind = archiveKindFromFilename(filename) ?? archiveKindFromFilename(altFilename);
  if (nameKind !== null) return nameKind;
  const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (ZIP_MIME_TYPES.has(mediaType)) return "zip";
  if (GZIP_MIME_TYPES.has(mediaType)) return "gzip";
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
  } else {
    await scanGzipArchive(bytes, filename, depth, state, callbacks);
  }
}
