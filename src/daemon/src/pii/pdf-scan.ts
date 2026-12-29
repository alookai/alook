import { inflateRawSync, inflateSync } from "node:zlib";
import { PiiError } from "./evaluator.js";

export const ARCHIVE_MAX_ENTRIES = 512;
export const ARCHIVE_MAX_ENTRY_BYTES = 20 * 1024 * 1024;
export const ARCHIVE_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const PDF_MAX_DICT_BYTES = 64 * 1024;
const PDF_NON_STREAM_FLUSH_CHARS = 16 * 1024;
const ZIP_LOCAL_HEADER_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_EOCD_BYTES = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface PdfScanState {
  totalBytes: number;
  totalEntries: number;
}

export interface PdfScanCallbacks {
  assertBudget: () => void;
  scanText: (text: string) => Promise<void>;
  scanBytes: (bytes: Uint8Array, filename: string | undefined, depth: number, state: PdfScanState) => Promise<void>;
}

export function unscannableArchiveError(reason: string): PiiError {
  return new PiiError("PII_ARCHIVE_UNSCANNABLE", undefined, {
    message: `Blocked locally because compressed attachment could not be scanned for PII (${reason}).`,
    hint:
      "Upload an unencrypted, valid ZIP/GZIP/TAR/PDF within scan limits "
      + "(max 512 entries, 20 MiB/entry, 50 MiB total, depth <= 2) or extract the files before uploading.",
  });
}

export function hasPrefixAt(bytes: Uint8Array, offset: number, prefix: readonly number[]): boolean {
  if (bytes.byteLength < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}

export function isPdfVersionAt(bytes: Uint8Array, offset: number): boolean {
  return (
    hasPrefixAt(bytes, offset, [0x25, 0x50, 0x44, 0x46, 0x2d])
    && offset + 7 < bytes.byteLength
    && bytes[offset + 5]! >= 0x30 && bytes[offset + 5]! <= 0x39
    && bytes[offset + 6] === 0x2e
    && bytes[offset + 7]! >= 0x30 && bytes[offset + 7]! <= 0x39
  );
}

export function findPdfHeaderAtStart(bytes: Uint8Array): number {
  let i = 0;
  if (hasPrefixAt(bytes, 0, [0xef, 0xbb, 0xbf])) i = 3;
  while (i < bytes.byteLength && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0d || bytes[i] === 0x0a)) {
    i += 1;
  }
  return isPdfVersionAt(bytes, i) ? i : -1;
}

export function findPdfHeaderOffset(bytes: Uint8Array, maxOffset = 1024): number {
  const startMatch = findPdfHeaderAtStart(bytes);
  if (startMatch >= 0) return startMatch;
  const limit = Math.min(bytes.byteLength - 8, maxOffset - 8);
  for (let i = 0; i <= limit; i += 1) {
    if (bytes[i] === 0x25 && isPdfVersionAt(bytes, i)) return i;
  }
  return -1;
}

function skipPdfWsAndCommentsBack(buf: Buffer, i: number): number {
  while (i >= 0 && PDF_WS.has(buf[i]!)) {
    const isEol = buf[i] === 0x0a || buf[i] === 0x0d;
    i -= 1;
    if (isEol) {
      let lineStart = i;
      while (lineStart >= 0 && buf[lineStart] !== 0x0a && buf[lineStart] !== 0x0d) {
        lineStart -= 1;
      }
      for (let k = lineStart + 1; k <= i; k += 1) {
        if (buf[k] === 0x25) {
          i = k - 1;
          break;
        }
      }
    }
  }
  return i;
}

function isPdfObjHeaderAt(buf: Buffer, objPos: number): boolean {
  const afterObj = objPos + 3;
  if (afterObj < buf.length && !PDF_DELIM_OR_WS.has(buf[afterObj]!)) return false;
  const beforeObj = objPos - 1;
  let i = skipPdfWsAndCommentsBack(buf, beforeObj);
  if (i === beforeObj || i < 0) return false;
  let genDigits = 0;
  while (i >= 0 && buf[i]! >= 0x30 && buf[i]! <= 0x39) {
    genDigits += 1;
    i -= 1;
  }
  if (genDigits === 0 || i < 0) return false;
  const beforeGen = i;
  i = skipPdfWsAndCommentsBack(buf, beforeGen);
  if (i === beforeGen || i < 0) return false;
  let numDigits = 0;
  while (i >= 0 && buf[i]! >= 0x30 && buf[i]! <= 0x39) {
    numDigits += 1;
    i -= 1;
  }
  return numDigits > 0 && (i < 0 || PDF_DELIM_OR_WS.has(buf[i]!));
}

function hasPdfObjHeader(buf: Buffer): boolean {
  let from = 0;
  while (from < buf.length) {
    const idx = buf.indexOf("obj", from, "latin1");
    if (idx < 0) return false;
    if (isPdfObjHeaderAt(buf, idx)) return true;
    from = idx + 3;
  }
  return false;
}

function hasPdfTrailerEncrypt(buf: Buffer): boolean {
  if (!buf.includes("/Encrypt") && !buf.includes("/#45ncrypt")) return false;
  let from = 0;
  while (from < buf.length) {
    const idx = buf.indexOf("trailer", from, "latin1");
    if (idx < 0) return false;
    if (idx === 0 || PDF_DELIM_OR_WS.has(buf[idx - 1]!)) {
      const next = skipPdfWsAndComments(buf, idx + 7, buf.length);
      if (next + 1 < buf.length && buf[next] === 0x3c && buf[next + 1] === 0x3c) return true;
    }
    from = idx + 7;
  }
  return false;
}

export function hasPdfContinuationStructure(bytes: Uint8Array): boolean {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (hasPdfTrailerEncrypt(buf)) return true;
  const hasStreamOrDirective =
    buf.includes("stream")
    || buf.includes("/Filter")
    || buf.includes("/Encrypt")
    || (buf.includes("<<") && buf.includes("/#"));
  return hasStreamOrDirective && hasPdfObjHeader(buf);
}

export function hasPreamblePdfMagic(bytes: Uint8Array): boolean {
  const preamblePdfOffset = findPdfHeaderOffset(bytes, 1024);
  if (preamblePdfOffset <= 0) return false;
  return hasPdfContinuationStructure(bytes.subarray(preamblePdfOffset));
}

const PDF_ESCAPE_BYTE: Readonly<Record<number, number>> = {
  0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c,
};
const PDF_WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const PDF_DELIM_OR_WS = new Set([
  0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25,
]);
const PDF_FLATE_FILTERS = new Set(["/FlateDecode", "/Fl"]);
const PDF_IMAGE_ONLY_FILTERS = new Set(["/DCTDecode", "/DCT", "/JPXDecode"]);
const PDF_UNSUPPORTED_IMAGE_FILTERS = new Set(["/CCITTFaxDecode", "/CCF", "/JBIG2Decode"]);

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

interface PdfFlateDecodeParms {
  predictor: number;
  colors: number;
  bitsPerComponent: number;
  columns: number;
}

type ParsedDecodeParmsEntry = PdfFlateDecodeParms | null | "invalid";

function readDirectPdfInt(buf: Buffer, pos: number, limit: number): { value: number; nextPos: number } | null {
  if (pos >= limit || PDF_DELIM_OR_WS.has(buf[pos]!)) return null;
  const [word, end] = readPdfWord(buf, pos, limit);
  if (!/^\+?\d+$/.test(word)) return null;
  if (!word.startsWith("+") && trySkipIndirectRefSuffix(buf, end, limit) >= 0) return null;
  const value = Number(word);
  return Number.isSafeInteger(value) ? { value, nextPos: end } : null;
}

function parsePdfDecodeParmsDict(buf: Buffer, pos: number, limit: number): { entry: ParsedDecodeParmsEntry; nextPos: number } {
  let i = pos + 2;
  let predictor = 1;
  let colors = 1;
  let bitsPerComponent = 8;
  let columns = 1;
  let invalid = false;
  const seenKeys = new Set<string>();
  while (true) {
    i = skipPdfWsAndComments(buf, i, limit);
    if (i + 1 < limit && buf[i] === 0x3e && buf[i + 1] === 0x3e) {
      return { entry: invalid ? "invalid" : { predictor, colors, bitsPerComponent, columns }, nextPos: i + 2 };
    }
    if (i >= limit || buf[i] !== 0x2f) throw unscannableArchiveError("malformed PDF /DecodeParms dictionary");
    const [key, afterKey] = readPdfName(buf, i, limit);
    i = skipPdfWsAndComments(buf, afterKey, limit);
    if (key === "/Predictor" || key === "/Colors" || key === "/BitsPerComponent" || key === "/Columns") {
      if (seenKeys.has(key)) throw unscannableArchiveError(`duplicate PDF /DecodeParms ${key} key`);
      seenKeys.add(key);
      const parsedInt = readDirectPdfInt(buf, i, limit);
      if (!parsedInt) {
        invalid = true;
        i = skipPdfValue(buf, i, limit, 1);
      } else {
        if (key === "/Predictor") predictor = parsedInt.value;
        else if (key === "/Colors") colors = parsedInt.value;
        else if (key === "/BitsPerComponent") bitsPerComponent = parsedInt.value;
        else columns = parsedInt.value;
        i = parsedInt.nextPos;
      }
    } else {
      i = skipPdfValue(buf, i, limit, 1);
    }
  }
}

function parsePdfDecodeParmsValue(buf: Buffer, pos: number, limit: number): { entries: ParsedDecodeParmsEntry[]; nextPos: number } {
  if (pos + 1 < limit && buf[pos] === 0x3c && buf[pos + 1] === 0x3c) {
    const parsed = parsePdfDecodeParmsDict(buf, pos, limit);
    return { entries: [parsed.entry], nextPos: parsed.nextPos };
  }
  if (pos < limit && buf[pos] === 0x5b) {
    let i = pos + 1;
    const entries: ParsedDecodeParmsEntry[] = [];
    while (true) {
      i = skipPdfWsAndComments(buf, i, limit);
      if (i >= limit) throw unscannableArchiveError("unterminated PDF /DecodeParms array");
      if (buf[i] === 0x5d) return { entries, nextPos: i + 1 };
      if (i + 1 < limit && buf[i] === 0x3c && buf[i + 1] === 0x3c) {
        const parsed = parsePdfDecodeParmsDict(buf, i, limit);
        entries.push(parsed.entry);
        i = parsed.nextPos;
      } else {
        const [word, end] = readPdfWord(buf, i, limit);
        if (word === "null") {
          entries.push(null);
          i = end;
        } else {
          entries.push("invalid");
          i = skipPdfValue(buf, i, limit, 1);
        }
      }
    }
  }
  const [word, end] = readPdfWord(buf, pos, limit);
  if (word === "null") return { entries: [null], nextPos: end };
  return { entries: ["invalid"], nextPos: skipPdfValue(buf, pos, limit) };
}

function unfilterPdfPredictor(inflated: Buffer, parms: PdfFlateDecodeParms, maxOut: number): Buffer {
  const { predictor, colors, bitsPerComponent, columns } = parms;
  if (predictor === 1) return inflated;
  if (predictor !== 2 && (predictor < 10 || predictor > 15)) {
    throw unscannableArchiveError(`unsupported PDF FlateDecode /Predictor ${predictor}`);
  }
  if (bitsPerComponent !== 8 || colors < 1 || colors > 4 || columns < 1 || columns > 65_536) {
    throw unscannableArchiveError("unsupported PDF FlateDecode /DecodeParms bounds");
  }
  if (inflated.byteLength === 0) return inflated;
  const bpp = colors;
  const rowBytes = columns * bpp;
  if (rowBytes > 262_144) throw unscannableArchiveError("PDF predictor row size exceeds limit");

  if (predictor === 2) {
    if (inflated.byteLength % rowBytes !== 0 || inflated.byteLength > maxOut) {
      throw unscannableArchiveError("invalid PDF TIFF predictor stream length");
    }
    const out = Buffer.allocUnsafe(inflated.byteLength);
    for (let off = 0; off < inflated.byteLength; off += rowBytes) {
      for (let x = 0; x < rowBytes; x += 1) {
        out[off + x] = (inflated[off + x]! + (x >= bpp ? out[off + x - bpp]! : 0)) & 0xff;
      }
    }
    return out;
  }

  const stride = rowBytes + 1;
  if (inflated.byteLength % stride !== 0) {
    throw unscannableArchiveError("invalid PDF PNG predictor stream length");
  }
  const rows = inflated.byteLength / stride;
  const outBytes = rows * rowBytes;
  if (outBytes > maxOut) throw unscannableArchiveError("PDF predictor output exceeds size limit");
  const out = Buffer.allocUnsafe(outBytes);
  for (let r = 0; r < rows; r += 1) {
    const srcOff = r * stride;
    const dstOff = r * rowBytes;
    const filterType = inflated[srcOff]!;
    for (let x = 0; x < rowBytes; x += 1) {
      const raw = inflated[srcOff + 1 + x]!;
      const left = x >= bpp ? out[dstOff + x - bpp]! : 0;
      const up = r > 0 ? out[dstOff - rowBytes + x]! : 0;
      const upLeft = r > 0 && x >= bpp ? out[dstOff - rowBytes + x - bpp]! : 0;
      let pred = 0;
      if (filterType === 0) pred = 0;
      else if (filterType === 1) pred = left;
      else if (filterType === 2) pred = up;
      else if (filterType === 3) pred = (left + up) >> 1;
      else if (filterType === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else {
        throw unscannableArchiveError(`invalid PDF PNG predictor row filter ${filterType}`);
      }
      out[dstOff + x] = (raw + pred) & 0xff;
    }
  }
  return out;
}

function parsePdfStreamDict(dictBuf: Buffer): {
  filters: string[];
  declaredLength: number | null;
  decodeParms: ParsedDecodeParmsEntry[] | null;
} {
  let pos = 2;
  const limit = dictBuf.length - 2;
  let filters: string[] | null = null;
  let sawLength = false;
  let declaredLength: number | null = null;
  let decodeParms: ParsedDecodeParmsEntry[] | null = null;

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
    } else if (key === "/DecodeParms" || key === "/DP") {
      if (decodeParms !== null) throw unscannableArchiveError("duplicate PDF /DecodeParms key");
      const parsed = parsePdfDecodeParmsValue(dictBuf, pos, limit);
      decodeParms = parsed.entries;
      pos = parsed.nextPos;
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
  return { filters: filters ?? [], declaredLength, decodeParms };
}

const PDF_HEX_NIBBLE = (() => {
  const table = new Int8Array(256).fill(-1);
  for (let c = 0x30; c <= 0x39; c += 1) table[c] = c - 0x30;
  for (let c = 0x41; c <= 0x46; c += 1) table[c] = c - 0x41 + 10;
  for (let c = 0x61; c <= 0x66; c += 1) table[c] = c - 0x61 + 10;
  return table;
})();

class PdfScratchBuffer {
  buf: Buffer;
  constructor(initialSize = 256) {
    this.buf = Buffer.allocUnsafe(initialSize);
  }
  ensure(minLen: number, preserveLen = 0): Buffer {
    if (this.buf.length < minLen) {
      let next = this.buf.length;
      while (next < minLen) next *= 2;
      const grown = Buffer.allocUnsafe(next);
      if (preserveLen > 0) this.buf.copy(grown, 0, 0, preserveLen);
      this.buf = grown;
    }
    return this.buf;
  }
}

function decodePdfStringBytes(raw: Buffer, len: number, hasHighOrZero: boolean): string {
  if (len === 0) return "";
  if (!hasHighOrZero) {
    return len === 1 ? String.fromCharCode(raw[0]!) : raw.toString("latin1", 0, len);
  }
  if (len >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < len; i += 2) {
      const code = (raw[i]! << 8) | raw[i + 1]!;
      if (code !== 0) out += String.fromCharCode(code);
    }
    return out;
  }
  const view = raw.subarray(0, len);
  let text: string;
  try {
    text = UTF8_FATAL_DECODER.decode(view);
  } catch {
    text = raw.toString("latin1", 0, len);
  }
  return text.includes("\0") ? text.replaceAll("\0", "") : text;
}

function decodePdfHexBytes(
  content: Uint8Array,
  start: number,
  end: number,
  scratch: PdfScratchBuffer,
): { out: Buffer; outLen: number; hasHighOrZero: boolean } {
  const maxBytes = ((end - start) >> 1) + 1;
  if (maxBytes <= 0) return { out: scratch.buf, outLen: 0, hasHighOrZero: false };
  const out = scratch.ensure(maxBytes);
  let outLen = 0;
  let highNibble = -1;
  let hasHighOrZero = false;
  for (let i = start; i < end; i += 1) {
    const nibble = PDF_HEX_NIBBLE[content[i]!]!;
    if (nibble < 0) continue;
    if (highNibble < 0) highNibble = nibble;
    else {
      const byte = (highNibble << 4) | nibble;
      out[outLen++] = byte;
      if (byte === 0 || byte >= 0x80) hasHighOrZero = true;
      highNibble = -1;
    }
  }
  if (highNibble >= 0) {
    const byte = highNibble << 4;
    out[outLen++] = byte;
    if (byte === 0 || byte >= 0x80) hasHighOrZero = true;
  }
  return { out, outLen, hasHighOrZero };
}

function decodePdfLiteralBytes(
  content: Uint8Array,
  start: number,
  end: number,
  scratch: PdfScratchBuffer,
): { out: Buffer; outLen: number; hasHighOrZero: boolean } {
  const len = end - start;
  if (len <= 0) return { out: scratch.buf, outLen: 0, hasHighOrZero: false };
  const out = scratch.ensure(len);
  let outLen = 0;
  let hasHighOrZero = false;
  for (let i = start; i < end; ) {
    const c = content[i]!;
    if (c === 0x5c) {
      i += 1;
      if (i >= end) break;
      const esc = content[i]!;
      if (esc === 0x0d) {
        if (i + 1 < end && content[i + 1] === 0x0a) i += 1;
      } else if (esc >= 0x30 && esc <= 0x37) {
        let oct = esc - 0x30;
        for (let k = 0; k < 2 && i + 1 < end; k += 1) {
          const next = content[i + 1]!;
          if (next < 0x30 || next > 0x37) break;
          oct = (oct << 3) | (next - 0x30);
          i += 1;
        }
        const byte = oct & 0xff;
        out[outLen++] = byte;
        if (byte === 0 || byte >= 0x80) hasHighOrZero = true;
      } else if (esc !== 0x0a) {
        const byte = PDF_ESCAPE_BYTE[esc] ?? esc;
        out[outLen++] = byte;
        if (byte === 0 || byte >= 0x80) hasHighOrZero = true;
      }
    } else if (c === 0x0d) {
      if (i + 1 < end && content[i + 1] === 0x0a) i += 1;
      out[outLen++] = 0x0a;
    } else {
      out[outLen++] = c;
      if (c === 0 || c >= 0x80) hasHighOrZero = true;
    }
    i += 1;
  }
  return { out, outLen, hasHighOrZero };
}

function extractPdfTextStrings(
  content: Uint8Array,
  scratch: PdfScratchBuffer,
  asciiOut: PdfScratchBuffer,
): string {
  const parts: string[] = [];
  let asciiLen = 0;
  let hasClosingGt = true;

  const pushDecoded = (out: Buffer, outLen: number, hasHighOrZero: boolean) => {
    if (outLen === 0) return;
    if (!hasHighOrZero) {
      const dst = asciiOut.ensure(asciiLen + outLen, asciiLen);
      if (outLen === 1) dst[asciiLen++] = out[0]!;
      else {
        out.copy(dst, asciiLen, 0, outLen);
        asciiLen += outLen;
      }
      return;
    }
    const decoded = decodePdfStringBytes(out, outLen, true);
    if (!decoded) return;
    if (asciiLen > 0) {
      parts.push(asciiOut.buf.toString("latin1", 0, asciiLen));
      asciiLen = 0;
    }
    parts.push(decoded);
  };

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
          const decoded = decodePdfHexBytes(content, i + 1, end, scratch);
          pushDecoded(decoded.out, decoded.outLen, decoded.hasHighOrZero);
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
      const bodyStart = i + 1;
      i += 1;
      while (i < content.byteLength && depth > 0) {
        const c = content[i]!;
        if (c === 0x5c) {
          i += 2;
          continue;
        }
        if (c === 0x28) depth += 1;
        else if (c === 0x29) depth -= 1;
        i += 1;
      }
      const decoded = decodePdfLiteralBytes(content, bodyStart, depth === 0 ? i - 1 : content.byteLength, scratch);
      pushDecoded(decoded.out, decoded.outLen, decoded.hasHighOrZero);
    } else {
      i += 1;
    }
  }
  if (parts.length === 0) return asciiLen === 0 ? "" : asciiOut.buf.toString("latin1", 0, asciiLen);
  if (asciiLen > 0) parts.push(asciiOut.buf.toString("latin1", 0, asciiLen));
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
  if (filters.length !== 1) return false;
  const first = filters[0];
  if ((first === "/DCTDecode" || first === "/DCT") && !hasPrefixAt(rawStream, 0, [0xff, 0xd8])) return false;
  if (
    first === "/JPXDecode"
    && !hasPrefixAt(rawStream, 0, [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50])
    && !hasPrefixAt(rawStream, 0, [0xff, 0x4f, 0xff, 0x51])
  ) {
    return false;
  }
  if (rawStream.includes(ZIP_LOCAL_HEADER_BYTES) || rawStream.includes(ZIP_EOCD_BYTES)) return false;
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

export async function scanPdfDocument(
  bytes: Uint8Array,
  depth: number,
  state: PdfScanState,
  callbacks: PdfScanCallbacks,
): Promise<void> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let dictDepth = 0;
  let curDictStart = -1;
  let lastDict: { start: number; end: number } | null = null;
  const headerStart = findPdfHeaderOffset(buf, 1024);
  const nonStreamParts: string[] = [];
  let nonStreamChars = 0;
  const scratch = new PdfScratchBuffer();
  const asciiOut = new PdfScratchBuffer(1024);
  const flushNonStreamText = async () => {
    if (nonStreamParts.length === 0) return;
    callbacks.assertBudget();
    const text = nonStreamParts.join("\n");
    nonStreamParts.length = 0;
    nonStreamChars = 0;
    await callbacks.scanText(text);
  };
  const pushNonStreamText = (decoded: string): Promise<void> | undefined => {
    if (decoded.length === 0) return undefined;
    state.totalBytes += decoded.length;
    if (state.totalBytes > ARCHIVE_MAX_TOTAL_BYTES) {
      throw unscannableArchiveError("PDF total decoded text size limit exceeded");
    }
    nonStreamParts.push(decoded);
    nonStreamChars += decoded.length;
    return nonStreamChars >= PDF_NON_STREAM_FLUSH_CHARS ? flushNonStreamText() : undefined;
  };

  for (let i = headerStart > 0 ? headerStart : 0; i < buf.length; ) {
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
      const litSlice = buf.subarray(i + 1, end - 1);
      const hasDictOpen = litSlice.includes("<<");
      const smuggled = dictDepth === 0
        ? hasDictOpen || litSlice.includes("stream")
        : hasDictOpen && (litSlice.includes(0x2f) || litSlice.includes("stream"));
      if (smuggled) throw unscannableArchiveError("suspicious PDF literal string");
      const litDecoded = decodePdfLiteralBytes(buf, i + 1, end - 1, scratch);
      const flush = pushNonStreamText(
        decodePdfStringBytes(litDecoded.out, litDecoded.outLen, litDecoded.hasHighOrZero),
      );
      if (flush) await flush;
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
    if (b === 0x3c) {
      const hexEnd = buf.indexOf(0x3e, i + 1);
      if (hexEnd < 0 || hexEnd - i > PDF_MAX_DICT_BYTES || !isPdfHexBody(buf, i + 1, hexEnd)) {
        throw unscannableArchiveError("unterminated or invalid PDF hex string");
      }
      const hexDecoded = decodePdfHexBytes(buf, i + 1, hexEnd, scratch);
      const flush = pushNonStreamText(
        decodePdfStringBytes(hexDecoded.out, hexDecoded.outLen, hexDecoded.hasHighOrZero),
      );
      if (flush) await flush;
      if (dictDepth === 0) lastDict = null;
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
        const { filters, declaredLength, decodeParms } = parsePdfStreamDict(buf.subarray(lastDict.start, lastDict.end));
        lastDict = null;
        const { dataEnd, endstreamIdx } = resolvePdfStreamBounds(buf, dataStart, declaredLength);
        if (filters.includes("/Crypt")) {
          throw unscannableArchiveError("encrypted PDF stream cannot be scanned for PII");
        }
        if (dataEnd > dataStart) {
          const rawStream = buf.subarray(dataStart, dataEnd);
          if (filters.length === 0) {
            const extracted = extractPdfTextStrings(rawStream, scratch, asciiOut);
            if (extracted.length > 0) await callbacks.scanText(extracted);
            await callbacks.scanBytes(rawStream, undefined, depth + 1, state);
          } else if (filters.length === 1 && PDF_FLATE_FILTERS.has(filters[0]!)) {
            let flateParms: PdfFlateDecodeParms | null = null;
            if (decodeParms !== null) {
              if (decodeParms.length !== 1 || decodeParms[0] === "invalid") {
                throw unscannableArchiveError("unsupported or indirect PDF FlateDecode /DecodeParms");
              }
              flateParms = decodeParms[0] ?? null;
            }
            state.totalEntries += 1;
            if (state.totalEntries > ARCHIVE_MAX_ENTRIES) {
              throw unscannableArchiveError(`PDF stream count exceeds limit of ${ARCHIVE_MAX_ENTRIES}`);
            }
            const maxOut = Math.min(ARCHIVE_MAX_ENTRY_BYTES, ARCHIVE_MAX_TOTAL_BYTES - state.totalBytes);
            if (maxOut <= 0) throw unscannableArchiveError("PDF total decompressed size limit exceeded");
            const inflated = inflatePdfFlate(rawStream, maxOut);
            if (inflated.byteLength > maxOut) throw unscannableArchiveError("PDF total decompressed size limit exceeded");
            const decoded = flateParms ? unfilterPdfPredictor(inflated, flateParms, maxOut) : inflated;
            state.totalBytes += decoded.byteLength;
            await callbacks.scanBytes(decoded, undefined, depth + 1, state);
            const extracted = extractPdfTextStrings(decoded, scratch, asciiOut);
            if (extracted.length > 0) await callbacks.scanText(extracted);
          } else if (!filters.every((f) => PDF_IMAGE_ONLY_FILTERS.has(f)) || !isSafePdfImageStream(filters, rawStream)) {
            if (filters.some((f) => PDF_UNSUPPORTED_IMAGE_FILTERS.has(f))) {
              throw unscannableArchiveError(
                `unsupported PDF image filter (${filters.join(", ")}); re-export the PDF without CCITT/JBIG2 streams`,
              );
            }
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
  await flushNonStreamText();
}
