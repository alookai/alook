import type { IncomingMessage } from "node:http";
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
} from "@alook/shared";
import {
  collectFilenameScanStrings,
  parseHeaderParams,
  parseMultipartFormData,
} from "./attachment-multipart.js";
import { PiiError } from "./evaluator.js";
import { createPiiBlockedError, type PiiProxy } from "./proxy.js";

export const PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT =
  MAX_ATTACHMENT_SIZE_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES;

const PII_SCAN_WINDOW_CHARS = 16 * 1024;
const PII_SCAN_OVERLAP_CHARS = 2048;
const PII_SCAN_EDGE_EXPAND_MAX_CHARS = 1024;
const PII_SCAN_BATCH_SIZE = 16;
const PII_ATTACHMENT_IDLE_READ_TIMEOUT_MS = 30_000;
const MAX_PEM_LABEL_CHARS = 64;
const BINARY_SMALL_BYTE_LIMIT = 4 * 1024;
const BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES = 64 * 1024;
const BINARY_HIGH_TEXT_RATIO = 0.7;
const BINARY_SMALL_MIN_ASCII_RUN = 6;
const BINARY_LARGE_MIN_ASCII_RUN = 10;
const BINARY_MIN_WIDE_UTF8_BYTES = 6;
const BINARY_MIN_MULTIBYTE_UTF8_BYTES = 10;
const BINARY_MIN_UTF16_CHARS = 8;
const BINARY_MIN_UTF32_CHARS = 6;

const SEAM_EDGE_DELIMITER_RE = /[\s,;"'<>()[\]{}|]/;

// 0 = non-text/invalid, 1 = printable ASCII/whitespace, 2/3/4 = valid UTF-8 lead byte length
const BYTE_CLASS = (() => {
  const table = new Uint8Array(256);
  for (let b = 0x20; b <= 0x7e; b += 1) table[b] = 1;
  table[0x09] = 1;
  table[0x0a] = 1;
  table[0x0d] = 1;
  for (let b = 0xc2; b <= 0xdf; b += 1) table[b] = 2;
  for (let b = 0xe0; b <= 0xef; b += 1) table[b] = 3;
  for (let b = 0xf0; b <= 0xf4; b += 1) table[b] = 4;
  return table;
})();

// Precomputed 64 KiB transition table for lossless stride-5 UTF-8 binary scanning:
// bit 0 (1): valid adjacent pair inside an RFC 3629 UTF-8 text run
// bit 1 (2): valid 3/4-byte UTF-8 lead+continuation pair (L3/L4, valid C)
// bit 2 (4): continuation+continuation pair (C, C)
const UTF8_PAIR_FLAGS = (() => {
  const table = new Uint8Array(65536);
  for (let a = 0; a < 256; a += 1) {
    const ca = BYTE_CLASS[a]!;
    const aCont = (a & 0xc0) === 0x80;
    if (ca === 0 && !aCont) continue;
    for (let b = 0; b < 256; b += 1) {
      const cb = BYTE_CLASS[b]!;
      const bCont = (b & 0xc0) === 0x80;
      let flags = 0;
      if (ca === 1 && cb >= 1) flags = 1;
      else if (ca === 2 && bCont) flags = 1;
      else if (ca === 3 && (a === 0xe0 ? (b >= 0xa0 && b <= 0xbf) : a === 0xed ? (b >= 0x80 && b <= 0x9f) : bCont)) flags = 3;
      else if (ca === 4 && (a === 0xf0 ? (b >= 0x90 && b <= 0xbf) : a === 0xf4 ? (b >= 0x80 && b <= 0x8f) : bCont)) flags = 3;
      else if (aCont) flags = bCont ? 5 : cb >= 1 ? 1 : 0;
      if (flags !== 0) table[(a << 8) | b] = flags;
    }
  }
  return table;
})();

const TRIPLE_NUL = Buffer.from([0, 0, 0]);

const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/typescript",
  "application/x-javascript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "application/x-shellscript",
  "application/graphql",
  "application/x-httpd-php",
  "application/x-terraform",
  "application/x-hcl",
  "application/mdx",
  "application/csv",
  "application/x-pem-file",
  "application/pkcs8",
  "image/svg+xml",
]);

const TEXT_EXTENSIONS = new Set([
  "md", "markdown", "mdx", "txt", "log", "csv", "tsv",
  "json", "jsonl", "ndjson", "jsonc", "json5",
  "yml", "yaml", "toml", "ini", "cfg", "conf", "config", "properties", "env", "dotenv",
  "pem", "key", "crt", "cer", "csr", "pub", "asc", "p8", "ovpn", "netrc", "htpasswd", "tfstate",
  "ts", "mts", "cts", "tsx", "js", "mjs", "cjs", "jsx",
  "py", "rb", "go", "rs", "java", "c", "h", "cc", "cpp", "cxx", "hpp", "cs", "php", "kt", "kts", "swift", "scala",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "sql", "diff", "patch",
  "xml", "html", "htm", "xhtml", "svg", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "graphql", "gql", "proto", "tf", "tfvars", "hcl",
  "rst", "tex", "org", "adoc", "asciidoc",
]);

const TEXT_BASENAMES = new Set([
  "dockerfile", "makefile", "gnumakefile", "procfile", "gemfile", "rakefile",
  "readme", "license", "changelog",
  ".gitignore", ".gitattributes", ".dockerignore", ".editorconfig", ".npmrc", ".env",
  ".netrc", ".pgpass", ".pypirc", ".htpasswd", "id_rsa", "id_ed25519", "id_ecdsa",
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeSliceStart(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isLowSurrogate(text.charCodeAt(index)) && isHighSurrogate(text.charCodeAt(index - 1))) {
    return index - 1;
  }
  return index;
}

function safeSliceEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  if (isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index))) {
    return index - 1;
  }
  return index;
}

export function isTextAttachmentMime(contentType: string | null | undefined): boolean {
  const normalized = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!normalized) return false;
  if (normalized.startsWith("text/")) return true;
  if (TEXT_MIME_EXACT.has(normalized)) return true;
  return normalized.endsWith("+json") || normalized.endsWith("+xml");
}

export function isTextAttachmentFilename(filename: string | null | undefined): boolean {
  if (!filename) return false;
  const basename = filename.toLowerCase().split(/[\\/]/).pop() ?? "";
  if (!basename) return false;
  if (basename.startsWith(".env.") || TEXT_BASENAMES.has(basename)) return true;
  const dot = basename.lastIndexOf(".");
  if (dot <= 0 || dot === basename.length - 1) return false;
  return TEXT_EXTENSIONS.has(basename.slice(dot + 1));
}

function detectUtf32Encoding(
  bytes: Uint8Array,
  hasNul: boolean,
  contentType?: string | null,
): "utf-32le" | "utf-32be" | null {
  if (bytes.byteLength < 4) return null;

  if (contentType) {
    const charset = parseHeaderParams(contentType).params.get("charset")?.trim().toLowerCase();
    if (charset === "utf-32le" || charset === "utf32le") return "utf-32le";
    if (charset === "utf-32be" || charset === "utf32be") return "utf-32be";
    if (charset === "utf-32" || charset === "utf32") {
      return bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff
        ? "utf-32be"
        : "utf-32le";
    }
  }

  if (bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return "utf-32le";
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) {
    return "utf-32be";
  }

  if (bytes.byteLength < 8 || !hasNul) return null;

  const sampleLen = Math.min(bytes.byteLength, 8192) & ~3;
  const quads = sampleLen >> 2;
  let leMatches = 0;
  let beMatches = 0;
  let pos0Nul = 0;
  let pos3Nul = 0;
  for (let i = 0; i < sampleLen; i += 4) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1]!;
    const b2 = bytes[i + 2]!;
    const b3 = bytes[i + 3]!;
    if (b0 === 0) pos0Nul += 1;
    if (b3 === 0) pos3Nul += 1;
    if (b1 === 0 && b2 === 0) {
      if (b3 === 0 && BYTE_CLASS[b0] === 1) leMatches += 1;
      if (b0 === 0 && BYTE_CLASS[b3] === 1) beMatches += 1;
    }
  }
  const minMatch = Math.max(2, Math.ceil(quads * 0.25));
  const maxOtherNul = Math.floor(quads * 0.05);
  if (leMatches >= minMatch && pos0Nul <= maxOtherNul) return "utf-32le";
  if (beMatches >= minMatch && pos3Nul <= maxOtherNul) return "utf-32be";
  return null;
}

function decodeUtf32(bytes: Uint8Array, encoding: "utf-32le" | "utf-32be"): string {
  const alignedLen = bytes.byteLength & ~3;
  if (alignedLen < 4) return "";
  let offset = 0;
  if (
    encoding === "utf-32le"
    && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00
  ) {
    offset = 4;
  } else if (
    encoding === "utf-32be"
    && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff
  ) {
    offset = 4;
  }
  const chunks: string[] = [];
  const codePoints: number[] = [];
  const flush = () => {
    if (codePoints.length === 0) return;
    chunks.push(String.fromCodePoint(...codePoints));
    codePoints.length = 0;
  };
  const le = encoding === "utf-32le";
  for (let i = offset; i < alignedLen; i += 4) {
    const cp = le
      ? (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24)) >>> 0
      : ((bytes[i]! << 24) | (bytes[i + 1]! << 16) | (bytes[i + 2]! << 8) | bytes[i + 3]!) >>> 0;
    if (cp === 0) {
      codePoints.push(0x0a);
    } else if (cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
      codePoints.push(cp);
    }
    if (codePoints.length >= 4096) flush();
  }
  flush();
  return chunks.join("");
}

function isLikelyUtf16TextUnit(unit: number): boolean {
  if (unit < 0x80) return BYTE_CLASS[unit] === 1;
  return (unit >= 0x3000 && unit <= 0x9fff)
    || (unit >= 0xac00 && unit <= 0xd7af)
    || (unit >= 0xff00 && unit <= 0xffef);
}

function detectUtf16Encoding(
  bytes: Uint8Array,
  hasNul: boolean,
  contentType?: string | null,
): "utf-16le" | "utf-16be" | null {
  if (bytes.byteLength < 2) return null;

  if (contentType) {
    const charset = parseHeaderParams(contentType).params.get("charset")?.trim().toLowerCase();
    if (charset === "utf-16le" || charset === "utf16le") return "utf-16le";
    if (charset === "utf-16be" || charset === "utf16be") return "utf-16be";
    if (charset === "utf-16" || charset === "utf16") {
      return bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-16le";
    }
  }

  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";

  if (bytes.byteLength < 4 || !hasNul) return null;

  const sampleLen = Math.min(bytes.byteLength, 8192) & ~1;
  const pairs = sampleLen >> 1;
  let evenNul = 0;
  let oddNul = 0;
  let evenText = 0;
  let oddText = 0;
  let leTextUnits = 0;
  let beTextUnits = 0;
  for (let i = 0; i < sampleLen; i += 2) {
    const a = bytes[i]!;
    const b = bytes[i + 1]!;
    if (a === 0) evenNul += 1;
    else if (BYTE_CLASS[a] === 1) evenText += 1;
    if (b === 0) oddNul += 1;
    else if (BYTE_CLASS[b] === 1) oddText += 1;
    if (isLikelyUtf16TextUnit(a | (b << 8))) leTextUnits += 1;
    if (isLikelyUtf16TextUnit((a << 8) | b)) beTextUnits += 1;
  }
  const minNul = Math.max(2, Math.ceil(pairs * 0.25));
  const maxOtherNul = Math.floor(pairs * 0.05);
  if (oddNul >= minNul && evenNul <= maxOtherNul && evenText >= minNul) return "utf-16le";
  if (evenNul >= minNul && oddNul <= maxOtherNul && oddText >= minNul) return "utf-16be";
  const minTextUnits = Math.ceil(pairs * 0.9);
  if (oddNul >= 1 && evenNul === 0 && leTextUnits >= minTextUnits) return "utf-16le";
  if (evenNul >= 1 && oddNul === 0 && beTextUnits >= minTextUnits) return "utf-16be";
  return null;
}

function isHighTextRatio(bytes: Uint8Array): boolean {
  const len = bytes.byteLength;
  if (len === 0) return false;
  let printable = 0;
  let sampled = 0;
  if (len <= BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES * 2) {
    sampled = len;
    for (let i = 0; i < len; i += 1) {
      if (BYTE_CLASS[bytes[i]!] === 1) printable += 1;
    }
  } else {
    sampled = BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES * 2;
    for (let i = 0; i < BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES; i += 1) {
      if (BYTE_CLASS[bytes[i]!] === 1) printable += 1;
    }
    for (let i = len - BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES; i < len; i += 1) {
      if (BYTE_CLASS[bytes[i]!] === 1) printable += 1;
    }
  }
  return printable / sampled >= BINARY_HIGH_TEXT_RATIO;
}

function scanUtf8TextRange(
  bytes: Uint8Array,
  buf: Buffer,
  runs: string[],
  minAsciiRun: number,
  startOffset: number,
  stopAfterOffset: number,
): number {
  const len = bytes.byteLength;
  let i = startOffset;
  let start = -1;
  let asciiBytes = 0;
  let multiByteBytes = 0;
  let wideUtf8Bytes = 0;

  while (i < len) {
    const b0 = bytes[i]!;
    const cls = BYTE_CLASS[b0]!;
    if (cls === 1) {
      if (start === -1) start = i;
      asciiBytes += 1;
      i += 1;
      continue;
    }
    let seqLen = 0;
    if (cls === 2) {
      if (i + 1 < len && (bytes[i + 1]! & 0xc0) === 0x80) seqLen = 2;
    } else if (cls === 3) {
      if (i + 2 < len && (bytes[i + 2]! & 0xc0) === 0x80) {
        const b1 = bytes[i + 1]!;
        if (b0 === 0xe0 ? (b1 >= 0xa0 && b1 <= 0xbf) : b0 === 0xed ? (b1 >= 0x80 && b1 <= 0x9f) : (b1 & 0xc0) === 0x80) {
          seqLen = 3;
        }
      }
    } else if (cls === 4 && i + 3 < len && (bytes[i + 2]! & 0xc0) === 0x80 && (bytes[i + 3]! & 0xc0) === 0x80) {
      const b1 = bytes[i + 1]!;
      if (b0 === 0xf0 ? (b1 >= 0x90 && b1 <= 0xbf) : b0 === 0xf4 ? (b1 >= 0x80 && b1 <= 0x8f) : (b1 & 0xc0) === 0x80) {
        seqLen = 4;
      }
    }
    if (seqLen > 0) {
      if (start === -1) start = i;
      multiByteBytes += seqLen;
      if (seqLen >= 3) wideUtf8Bytes += seqLen;
      i += seqLen;
      continue;
    }
    if (start !== -1) {
      if (
        asciiBytes >= minAsciiRun
        || wideUtf8Bytes >= BINARY_MIN_WIDE_UTF8_BYTES
        || multiByteBytes >= BINARY_MIN_MULTIBYTE_UTF8_BYTES
      ) {
        runs.push(buf.toString("utf8", start, i));
      }
      start = -1;
      asciiBytes = 0;
      multiByteBytes = 0;
      wideUtf8Bytes = 0;
    }
    i += 1;
    if (i > stopAfterOffset) break;
  }
  if (
    start !== -1
    && (
      asciiBytes >= minAsciiRun
      || wideUtf8Bytes >= BINARY_MIN_WIDE_UTF8_BYTES
      || multiByteBytes >= BINARY_MIN_MULTIBYTE_UTF8_BYTES
    )
  ) {
    runs.push(buf.toString("utf8", start, i));
  }
  return i;
}

function extractUtf8TextRuns(
  bytes: Uint8Array,
  minAsciiRun: number,
): string {
  const len = bytes.byteLength;
  const minRunBytes = Math.min(minAsciiRun, BINARY_MIN_WIDE_UTF8_BYTES);
  if (len < minRunBytes) return "";
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs: string[] = [];
  if (minAsciiRun < 10) {
    scanUtf8TextRange(bytes, buf, runs, minAsciiRun, 0, len);
    return runs.join("\n");
  }

  // Lossless branchless stride-5 filter: every run of length >= 10 covers a valid 6-byte
  // window [p..p+5] at stride 5, and every shorter wide-UTF-8 run (>= 6 bytes of 3/4-byte
  // chars) either fills [p..p+5] or places a complete (L3/L4, C, C) triple inside [p..p+5].
  let minScanStart = 0;
  let probe = 0;
  const probeLimit = len - 5;
  while (probe < probeLimit) {
    const b1 = bytes[probe + 1]!;
    const b2 = bytes[probe + 2]!;
    const b3 = bytes[probe + 3]!;
    const b4 = bytes[probe + 4]!;
    const p01 = UTF8_PAIR_FLAGS[(bytes[probe]! << 8) | b1]!;
    const p12 = UTF8_PAIR_FLAGS[(b1 << 8) | b2]!;
    const p23 = UTF8_PAIR_FLAGS[(b2 << 8) | b3]!;
    const p34 = UTF8_PAIR_FLAGS[(b3 << 8) | b4]!;
    const p45 = UTF8_PAIR_FLAGS[(b4 << 8) | bytes[probe + 5]!]!;
    const hitLong = p01 & p12 & p23 & p34 & p45 & 1;
    const hitWide = (((p01 << 1) & p12) | ((p12 << 1) & p23) | ((p23 << 1) & p34) | ((p34 << 1) & p45)) & 4;
    if ((hitLong | hitWide) === 0) {
      probe += 5;
      continue;
    }
    let scanStart = probe;
    while (scanStart > minScanStart && UTF8_PAIR_FLAGS[(bytes[scanStart - 1]! << 8) | bytes[scanStart]!] !== 0) {
      scanStart -= 1;
    }
    const nextPos = scanUtf8TextRange(bytes, buf, runs, minAsciiRun, scanStart, probe + 5);
    minScanStart = nextPos;
    probe = nextPos;
  }
  if (len - minScanStart >= BINARY_MIN_WIDE_UTF8_BYTES) {
    let scanStart = Math.max(minScanStart, probe - 5);
    while (scanStart > minScanStart && UTF8_PAIR_FLAGS[(bytes[scanStart - 1]! << 8) | bytes[scanStart]!] !== 0) {
      scanStart -= 1;
    }
    scanUtf8TextRange(bytes, buf, runs, minAsciiRun, scanStart, len);
  }
  return runs.join("\n");
}

function extractEmbeddedUtf16Runs(bytes: Uint8Array, minChars = BINARY_MIN_UTF16_CHARS): string {
  const len = bytes.byteLength;
  if (len < minChars * 2) return "";
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs: string[] = [];
  let pos = 0;
  while (pos < len) {
    const z = buf.indexOf(0, pos);
    if (z === -1 || z + 2 >= len) break;
    if (bytes[z + 2] !== 0) {
      pos = z + 1;
      continue;
    }
    const textIdx = z > 0 && BYTE_CLASS[bytes[z - 1]!] === 1
      ? z - 1
      : BYTE_CLASS[bytes[z + 1]!] === 1
        ? z + 1
        : -1;
    if (textIdx === -1) {
      if (bytes[z + 1] === 0) {
        let endZero = z + 3;
        while (endZero < len && bytes[endZero] === 0) endZero += 1;
        pos = endZero - 1;
      } else {
        pos = z + 2;
      }
      continue;
    }
    let start = textIdx;
    while (start >= 2 && bytes[start - 1] === 0 && BYTE_CLASS[bytes[start - 2]!] === 1) {
      start -= 2;
    }
    let end = textIdx;
    while (end + 2 < len && bytes[end + 1] === 0 && BYTE_CLASS[bytes[end + 2]!] === 1) {
      end += 2;
    }
    const charCount = ((end - start) >> 1) + 1;
    if (charCount >= minChars) {
      const chars = Buffer.allocUnsafe(charCount);
      for (let k = 0, p = start; k < charCount; k += 1, p += 2) {
        chars[k] = bytes[p]!;
      }
      runs.push(chars.toString("latin1"));
      pos = end + 2;
    } else if (bytes[z + 1] === 0) {
      let endZero = z + 3;
      while (endZero < len && bytes[endZero] === 0) endZero += 1;
      pos = endZero - 1;
    } else {
      pos = z + 1;
    }
  }
  return runs.join("\n");
}

function extractEmbeddedUtf32Runs(bytes: Uint8Array, minChars = BINARY_MIN_UTF32_CHARS): string {
  const len = bytes.byteLength;
  if (len < minChars * 4) return "";
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs: string[] = [];
  let pos = 0;
  while (pos < len) {
    const z = buf.indexOf(TRIPLE_NUL, pos);
    if (z === -1) break;
    let zEnd = z + 2;
    while (zEnd + 1 < len && bytes[zEnd + 1] === 0) zEnd += 1;
    if (zEnd - z + 1 !== 3) {
      pos = zEnd + 1;
      continue;
    }
    const textIdx = z > 0 && BYTE_CLASS[bytes[z - 1]!] === 1
      ? z - 1
      : zEnd + 1 < len && BYTE_CLASS[bytes[zEnd + 1]!] === 1
        ? zEnd + 1
        : -1;
    if (textIdx === -1) {
      pos = zEnd + 1;
      continue;
    }
    let start = textIdx;
    while (
      start >= 4
      && bytes[start - 1] === 0
      && bytes[start - 2] === 0
      && bytes[start - 3] === 0
      && BYTE_CLASS[bytes[start - 4]!] === 1
    ) {
      start -= 4;
    }
    let end = textIdx;
    while (
      end + 4 < len
      && bytes[end + 1] === 0
      && bytes[end + 2] === 0
      && bytes[end + 3] === 0
      && BYTE_CLASS[bytes[end + 4]!] === 1
    ) {
      end += 4;
    }
    const charCount = ((end - start) >> 2) + 1;
    if (charCount >= minChars) {
      const chars = Buffer.allocUnsafe(charCount);
      for (let k = 0, p = start; k < charCount; k += 1, p += 4) {
        chars[k] = bytes[p]!;
      }
      runs.push(chars.toString("latin1"));
      pos = end + 4;
    } else {
      pos = zEnd + 1;
    }
  }
  return runs.join("\n");
}

function* iteratePiiScanTexts(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
): Generator<string> {
  if (bytes.byteLength === 0) return;
  const hasNul = bytes.includes(0);

  const utf32 = detectUtf32Encoding(bytes, hasNul, contentType);
  if (utf32) {
    const decodedUtf32 = decodeUtf32(bytes, utf32);
    if (decodedUtf32.length > 0) yield decodedUtf32;
  }

  const utf16 = detectUtf16Encoding(bytes, hasNul, contentType);
  if (utf16) {
    const evenBytes = (bytes.byteLength & 1) === 0 ? bytes : bytes.subarray(0, bytes.byteLength & ~1);
    const decodedUtf16 = new TextDecoder(utf16, { fatal: false, ignoreBOM: true })
      .decode(evenBytes)
      .replaceAll("\0", "\n");
    if (decodedUtf16.length > 0) yield decodedUtf16;
  }

  const mimeText = isTextAttachmentMime(contentType);
  const extText = isTextAttachmentFilename(filename);

  if (mimeText || extText) {
    const decoded = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
    if (hasNul) {
      const stripped = decoded.replaceAll("\0", "");
      if (stripped.length > 0) {
        yield decoded.replaceAll("\0", "\n");
        yield stripped;
      }
    } else if (decoded.length > 0) {
      yield decoded;
    }
    return;
  }

  let strictUtf8: string | null = null;
  try {
    strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    strictUtf8 = null;
  }
  if (strictUtf8 !== null) {
    if (hasNul) {
      const stripped = strictUtf8.replaceAll("\0", "");
      if (stripped.length > 0) {
        yield strictUtf8.replaceAll("\0", "\n");
        yield stripped;
      }
    } else if (strictUtf8.length > 0) {
      yield strictUtf8;
    }
    return;
  }

  const minAsciiRun =
    bytes.byteLength <= BINARY_SMALL_BYTE_LIMIT || isHighTextRatio(bytes)
      ? BINARY_SMALL_MIN_ASCII_RUN
      : BINARY_LARGE_MIN_ASCII_RUN;
  const textRuns = extractUtf8TextRuns(bytes, minAsciiRun);
  if (textRuns.length > 0) yield textRuns;
  if (hasNul) {
    const utf16Runs = extractEmbeddedUtf16Runs(bytes, BINARY_MIN_UTF16_CHARS);
    if (utf16Runs.length > 0) yield utf16Runs;
    const utf32Runs = extractEmbeddedUtf32Runs(bytes, BINARY_MIN_UTF32_CHARS);
    if (utf32Runs.length > 0) yield utf32Runs;
  }
}

export function extractPiiScanTexts(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
): string[] {
  return [...iteratePiiScanTexts(bytes, filename, contentType)];
}

function isUpperAlphaNum(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x30 && code <= 0x39);
}

function parsePemMarkerEnd(text: string, start: number, prefix: "-----BEGIN " | "-----END "): number {
  const labelStart = start + prefix.length;
  const closeIdx = text.indexOf("-----", labelStart);
  if (closeIdx === -1 || closeIdx - labelStart > MAX_PEM_LABEL_CHARS) return -1;
  const label = text.slice(labelStart, closeIdx);
  let wordsEnd = -1;
  if (label.endsWith("PRIVATE KEY")) {
    wordsEnd = label.length - "PRIVATE KEY".length;
  } else if (label.endsWith("PRIVATE KEY BLOCK")) {
    wordsEnd = label.length - "PRIVATE KEY BLOCK".length;
  } else {
    return -1;
  }
  if (wordsEnd === 0) return closeIdx + 5;
  if (label.charCodeAt(wordsEnd - 1) !== 0x20 || label.charCodeAt(0) === 0x20) return -1;
  let prevSpace = false;
  for (let i = 0; i < wordsEnd; i += 1) {
    const code = label.charCodeAt(i);
    if (code === 0x20) {
      if (prevSpace) return -1;
      prevSpace = true;
    } else if (isUpperAlphaNum(code)) {
      prevSpace = false;
    } else {
      return -1;
    }
  }
  return closeIdx + 5;
}

function collectLargePemProbes(text: string): string[] {
  if (!text.includes("-----BEGIN ") || !text.includes("-----END ")) return [];
  const probes = new Set<string>();
  let cursor = 0;
  while (cursor < text.length) {
    const beginIdx = text.indexOf("-----BEGIN ", cursor);
    if (beginIdx === -1) break;
    const beginEnd = parsePemMarkerEnd(text, beginIdx, "-----BEGIN ");
    if (beginEnd === -1) {
      cursor = beginIdx + 11;
      continue;
    }
    let endSearch = beginEnd + 1;
    let matchedEndIdx = -1;
    let matchedEndEnd = -1;
    while (endSearch < text.length) {
      const endIdx = text.indexOf("-----END ", endSearch);
      if (endIdx === -1) break;
      const endEnd = parsePemMarkerEnd(text, endIdx, "-----END ");
      if (endEnd !== -1) {
        matchedEndIdx = endIdx;
        matchedEndEnd = endEnd;
        break;
      }
      endSearch = endIdx + 9;
    }
    if (matchedEndIdx === -1) break;
    if (matchedEndEnd - beginIdx > PII_SCAN_OVERLAP_CHARS) {
      probes.add(`${text.slice(beginIdx, beginEnd)}\nA\n${text.slice(matchedEndIdx, matchedEndEnd)}`);
    }
    cursor = matchedEndEnd;
  }
  return [...probes];
}

function isTokenChar(ch: string): boolean {
  return !SEAM_EDGE_DELIMITER_RE.test(ch);
}

function expandWindowBounds(text: string, rawStart: number, rawEnd: number): { start: number; end: number } {
  let start = rawStart;
  let end = rawEnd;
  if (start > 0 && start < text.length && isTokenChar(text[start]!) && isTokenChar(text[start - 1]!)) {
    const minStart = Math.max(0, start - PII_SCAN_EDGE_EXPAND_MAX_CHARS);
    while (start > minStart && isTokenChar(text[start - 1]!)) start -= 1;
  }
  if (end > 0 && end < text.length && isTokenChar(text[end - 1]!) && isTokenChar(text[end]!)) {
    const maxEnd = Math.min(text.length, end + PII_SCAN_EDGE_EXPAND_MAX_CHARS);
    while (end < maxEnd && isTokenChar(text[end]!)) end += 1;
  }
  return { start: safeSliceStart(text, start), end: safeSliceEnd(text, end) };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function scanSegmentBatch(
  pii: PiiProxy,
  botId: string,
  segments: readonly string[],
): Promise<void> {
  if (segments.length === 0) return;
  let triggeredFilters: { id: string; name: string }[];
  if (pii.filterBatchWithResult) {
    const batch = await pii.filterBatchWithResult(botId, segments);
    triggeredFilters = batch.triggeredFilters;
  } else {
    const triggeredById = new Map<string, { id: string; name: string }>();
    for (const segment of segments) {
      const result = await pii.filterWithResult(botId, segment);
      for (const filter of result.triggeredFilters) {
        if (!triggeredById.has(filter.id)) triggeredById.set(filter.id, filter);
      }
      if (triggeredById.size > 0) break;
    }
    triggeredFilters = [...triggeredById.values()];
  }
  if (triggeredFilters.length > 0) {
    throw createPiiBlockedError(triggeredFilters);
  }
}

async function scanTextForPii(pii: PiiProxy, botId: string, text: string): Promise<void> {
  if (text.length === 0) return;
  if (text.length <= PII_SCAN_WINDOW_CHARS) {
    await scanSegmentBatch(pii, botId, [text]);
    return;
  }

  const pemProbes = collectLargePemProbes(text);
  for (let i = 0; i < pemProbes.length; i += PII_SCAN_BATCH_SIZE) {
    if (i > 0) await yieldToEventLoop();
    await scanSegmentBatch(pii, botId, pemProbes.slice(i, i + PII_SCAN_BATCH_SIZE));
  }

  const step = PII_SCAN_WINDOW_CHARS - PII_SCAN_OVERLAP_CHARS;
  const batch: string[] = [];
  let batchesCompleted = 0;
  for (let rawStart = 0; rawStart < text.length; rawStart += step) {
    const rawEnd = Math.min(text.length, rawStart + PII_SCAN_WINDOW_CHARS);
    const { start, end } = expandWindowBounds(text, rawStart, rawEnd);
    batch.push(text.slice(start, end));
    if (batch.length >= PII_SCAN_BATCH_SIZE) {
      if (batchesCompleted > 0) await yieldToEventLoop();
      await scanSegmentBatch(pii, botId, batch);
      batch.length = 0;
      batchesCompleted += 1;
    }
    if (rawEnd === text.length) break;
  }
  if (batch.length > 0) {
    if (batchesCompleted > 0) await yieldToEventLoop();
    await scanSegmentBatch(pii, botId, batch);
  }
}

async function scanBytesForPii(
  pii: PiiProxy,
  botId: string,
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
): Promise<void> {
  for (const text of iteratePiiScanTexts(bytes, filename, contentType)) {
    await scanTextForPii(pii, botId, text);
  }
}

function readBoundedRequestBody(
  request: IncomingMessage,
  maxBytes: number,
  idleTimeoutMs: number,
): Promise<Buffer> {
  const rawLength = request.headers["content-length"];
  if (rawLength !== undefined) {
    const declared = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      request.on("error", () => {});
      request.resume();
      return Promise.reject(new PiiError("PII_INVALID_REQUEST"));
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("aborted", onAbort);
      request.off("error", onAbort);
      request.off("close", onClose);
    };

    const fail = () => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      request.on("error", () => {});
      request.resume();
      reject(new PiiError("PII_INVALID_REQUEST"));
    };

    const armIdleTimer = () => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(fail, idleTimeoutMs);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      armIdleTimer();
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail();
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total));
    };

    const onAbort = () => fail();
    const onClose = () => {
      if (!request.readableEnded) fail();
    };

    armIdleTimer();
    request.on("data", onData);
    request.on("end", onEnd);
    request.on("aborted", onAbort);
    request.on("error", onAbort);
    request.on("close", onClose);
  });
}

export interface AttachmentPiiFilterOptions {
  idleReadTimeoutMs?: number;
}

export interface AttachmentPiiFilterResult {
  kind: "buffered";
  body: Buffer;
  contentType?: string;
  triggeredFilters: { id: string; name: string }[];
}

export async function filterPiiAttachmentUploadRequest(
  request: IncomingMessage,
  botId: string,
  pii: PiiProxy,
  options?: AttachmentPiiFilterOptions,
): Promise<AttachmentPiiFilterResult> {
  const encodingHeader = request.headers["content-encoding"];
  const encoding = (Array.isArray(encodingHeader) ? encodingHeader.join(",") : encodingHeader ?? "")
    .trim()
    .toLowerCase();
  if (encoding && encoding !== "identity") {
    request.on("error", () => {});
    request.resume();
    throw new PiiError("PII_INVALID_REQUEST");
  }

  const rawContentType = request.headers["content-type"];
  const contentType = (Array.isArray(rawContentType) ? rawContentType[0] ?? "" : rawContentType ?? "").trim();
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";

  const idleTimeoutMs = options?.idleReadTimeoutMs ?? PII_ATTACHMENT_IDLE_READ_TIMEOUT_MS;
  const rawBody = await readBoundedRequestBody(request, PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT, idleTimeoutMs);

  if (mediaType !== "multipart/form-data") {
    await scanBytesForPii(pii, botId, rawBody, undefined, contentType);
    return { kind: "buffered", body: rawBody, triggeredFilters: [] };
  }

  const parts = parseMultipartFormData(rawBody, contentType);
  const metadataStrings: string[] = [];
  let filePartCount = 0;
  for (const part of parts) {
    if (part.name === "file") filePartCount += 1;
    collectFilenameScanStrings(part, metadataStrings);
    for (const val of part.extraHeaderValues) metadataStrings.push(val);
  }
  if (metadataStrings.length > 0) {
    await scanTextForPii(pii, botId, metadataStrings.join("\n"));
  }

  for (const part of parts) {
    const effectiveFilename = part.filenameStar ?? part.filename;
    const isFilePart = effectiveFilename !== undefined;
    const effectiveContentType = part.contentType ?? (isFilePart ? undefined : "text/plain");
    await scanBytesForPii(pii, botId, part.bytes, effectiveFilename, effectiveContentType);
    if (part.transferEncoding === "base64" && part.bytes.byteLength > 0) {
      const decoded = Buffer.from(part.bytes.toString("latin1"), "base64");
      if (decoded.byteLength > 0) {
        await scanBytesForPii(pii, botId, decoded, effectiveFilename, effectiveContentType);
      }
    }
  }

  if (filePartCount > 1) {
    throw new PiiError("PII_INVALID_REQUEST");
  }

  return { kind: "buffered", body: rawBody, triggeredFilters: [] };
}
