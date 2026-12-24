import { Buffer } from "node:buffer";
import * as zlib from "node:zlib";

export const PAGE_ZIP_LIMITS = {
  maxCompressedBytes: 16 * 1024 * 1024,
  maxExpandedBytes: 32 * 1024 * 1024,
  maxFiles: 2_000,
};

const END_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const DATA_DESCRIPTOR_SIGNATURE = 0x08074b50;
const END_SIGNATURE_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

const nativeCrc32 = "crc32" in zlib && typeof zlib.crc32 === "function" ? zlib.crc32 : null;
let fallbackCrcTable = null;

function crc32(bytes) {
  if (nativeCrc32) return nativeCrc32(bytes) >>> 0;
  if (!fallbackCrcTable) {
    fallbackCrcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      fallbackCrcTable[i] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = fallbackCrcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export class StaticZipError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function foldedPathKey(relPath) {
  return relPath.normalize("NFC").toLowerCase();
}

export function isAllowedStaticPagePath(relPath) {
  if (!relPath || relPath.includes("\\") || relPath.includes("\0")) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/")) return false;
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (!seg || seg === "." || seg === "..") return false;
    const lower = seg.toLowerCase();
    if (lower === "node_modules" || lower === ".git" || lower === ".ds_store" || lower === "thumbs.db") return false;
    if (i === 0 && lower === "_agent") return false;
    if (seg.startsWith(".") && !(i === 0 && parts.length === 1 && seg === ".artifact.json")) return false;
  }
  return true;
}

function findCanonicalEocd(zip) {
  if (zip.length < 22) return -1;
  const minEnd = Math.max(0, zip.length - 22 - 65_535);
  for (let i = zip.length - 22; i >= minEnd; i -= 1) {
    if (zip.readUInt32LE(i) === END_SIGNATURE && i + 22 + zip.readUInt16LE(i + 20) === zip.length) return i;
  }
  return -1;
}

function matchDataDescriptor(buf, offset, limit, crc, comp, uncomp) {
  const match = (pos) => {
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
  if (offset + 4 <= limit && buf.readUInt32LE(offset) === DATA_DESCRIPTOR_SIGNATURE) {
    const len = match(offset + 4);
    if (len > 0) return len + 4;
  }
  return match(offset);
}

function validateLocalRanges(ranges, expectedEnd) {
  if (ranges.length === 0) return null;
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges[0][0] !== 0) return "unreferenced prefix before local file records";
  for (let i = 1; i < ranges.length; i += 1) {
    const prevEnd = ranges[i - 1][1];
    const curStart = ranges[i][0];
    if (curStart < prevEnd) return "overlapping local file records";
    if (curStart > prevEnd) return "unreferenced gap between local file records";
  }
  if (ranges[ranges.length - 1][1] !== expectedEnd) return "unreferenced gap before central directory";
  return null;
}

export function unpackStaticPageZip(rawBytes, limits = PAGE_ZIP_LIMITS) {
  const zip = Buffer.isBuffer(rawBytes)
    ? rawBytes
    : ArrayBuffer.isView(rawBytes)
      ? Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
      : Buffer.from(rawBytes);
  if (zip.length > limits.maxCompressedBytes) {
    throw new StaticZipError("Page archive exceeds compressed size limit", 413);
  }
  if (zip.length < 22) throw new StaticZipError("Invalid ZIP archive");

  const end = findCanonicalEocd(zip);
  if (end < 0) throw new StaticZipError("Invalid ZIP archive: missing end of central directory");
  if (zip.indexOf(END_SIGNATURE_BYTES, end + 4) !== -1) {
    throw new StaticZipError("Invalid ZIP archive: ambiguous end of central directory");
  }
  const diskNum = zip.readUInt16LE(end + 4);
  const cdStartDisk = zip.readUInt16LE(end + 6);
  const diskEntries = zip.readUInt16LE(end + 8);
  const declared = zip.readUInt16LE(end + 10);
  const cdSize = zip.readUInt32LE(end + 12);
  const directoryOffset = zip.readUInt32LE(end + 16);
  if (
    (end >= 20 && zip.readUInt32LE(end - 20) === ZIP64_LOCATOR_SIGNATURE)
    || declared === 0xffff
    || cdSize === 0xffffffff
    || directoryOffset === 0xffffffff
  ) {
    throw new StaticZipError("ZIP64 archives are not supported");
  }
  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== declared) {
    throw new StaticZipError("Multi-disk ZIP archives are not supported");
  }
  if (directoryOffset + cdSize !== end) throw new StaticZipError("Invalid ZIP archive: corrupt central directory");

  const rawEntries = [];
  const localRanges = [];
  let at = directoryOffset;
  for (let i = 0; i < declared; i += 1) {
    if (at + 46 > end || zip.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new StaticZipError("Invalid ZIP archive: truncated central directory");
    }
    const madeBy = zip.readUInt16LE(at + 4);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const commentLen = zip.readUInt16LE(at + 32);
    const externalAttr = zip.readUInt32LE(at + 38);
    const localOffset = zip.readUInt32LE(at + 42);
    if (packedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new StaticZipError("ZIP64 entries are not supported");
    }
    if (at + 46 + nameLen + extraLen + commentLen > end) {
      throw new StaticZipError("Invalid ZIP archive: central entry out of bounds");
    }
    const name = zip.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > directoryOffset || zip.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new StaticZipError(`Corrupt ZIP local header: ${name}`);
    }
    const localFlags = zip.readUInt16LE(localOffset + 6);
    if (((flags | localFlags) & 0x0041) !== 0) {
      throw new StaticZipError("Encrypted ZIP entries are not supported");
    }
    if (zip.readUInt16LE(localOffset + 8) !== method) {
      throw new StaticZipError(`ZIP local/central method mismatch: ${name}`);
    }
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + packedSize;
    if (dataEnd > directoryOffset) {
      throw new StaticZipError(`Corrupt ZIP entry bounds: ${name}`);
    }
    const ddLen = ((flags | localFlags) & 8) !== 0
      ? matchDataDescriptor(zip, dataEnd, directoryOffset, crc, packedSize, size)
      : 0;
    localRanges.push([localOffset, dataEnd + ddLen]);

    const isUnix = (madeBy >>> 8) === 3;
    const modeType = (externalAttr >>> 16) & 0o170000;
    if (isUnix && modeType === 0o120000) {
      throw new StaticZipError(`Symbolic links are not allowed in Page archives: ${name}`);
    }
    if (name.endsWith("/") || (isUnix && modeType === 0o040000)) continue;
    rawEntries.push({ name, method, crc, packedSize, size, dataStart, dataEnd });
  }
  if (at !== end) throw new StaticZipError("Invalid ZIP archive: corrupt central directory");
  const rangeError = validateLocalRanges(localRanges, directoryOffset);
  if (rangeError) throw new StaticZipError(`Invalid ZIP archive: ${rangeError}`);

  if (rawEntries.length === 0) throw new StaticZipError("Page archive is empty");
  if (rawEntries.length > limits.maxFiles) {
    throw new StaticZipError(`Page archive exceeds ${limits.maxFiles} files`);
  }

  const firstParts = rawEntries.map((e) => e.name.split("/")[0]);
  const stripRoot = rawEntries.every((e) => e.name.includes("/"))
    && firstParts.every((p) => p && p === firstParts[0] && p !== "." && p !== "..");
  const rootPrefix = stripRoot ? `${firstParts[0]}/` : "";

  const files = new Map();
  const seenFolded = new Set();
  let totalExpanded = 0;

  for (const entry of rawEntries) {
    const relPath = stripRoot ? entry.name.slice(rootPrefix.length) : entry.name;
    if (!isAllowedStaticPagePath(relPath)) {
      throw new StaticZipError(`Disallowed path in Page archive: ${relPath}`);
    }
    const folded = foldedPathKey(relPath);
    if (seenFolded.has(folded)) {
      throw new StaticZipError(`Duplicate path in Page archive: ${relPath}`);
    }
    seenFolded.add(folded);

    const remainingBudget = limits.maxExpandedBytes - totalExpanded;
    if (entry.size > remainingBudget) {
      throw new StaticZipError("Page archive exceeds unpacked size limit", 413);
    }

    const packed = zip.subarray(entry.dataStart, entry.dataEnd);
    let data;
    if (entry.method === 0) {
      if (packed.length !== entry.size) throw new StaticZipError(`Stored ZIP size mismatch: ${relPath}`);
      data = new Uint8Array(packed.buffer, packed.byteOffset, packed.byteLength);
    } else if (entry.method === 8) {
      try {
        data = new Uint8Array(zlib.inflateRawSync(packed, { maxOutputLength: remainingBudget }));
      } catch {
        throw new StaticZipError(`Failed to inflate ZIP entry or size limit exceeded: ${relPath}`);
      }
      if (data.byteLength !== entry.size) throw new StaticZipError(`Inflated ZIP size mismatch: ${relPath}`);
    } else {
      throw new StaticZipError(`Unsupported ZIP compression method (${entry.method}): ${relPath}`);
    }

    if (crc32(data) !== entry.crc) {
      throw new StaticZipError(`ZIP CRC mismatch: ${relPath}`);
    }
    totalExpanded += data.byteLength;
    files.set(relPath, data);
  }

  return { files, totalExpanded };
}
