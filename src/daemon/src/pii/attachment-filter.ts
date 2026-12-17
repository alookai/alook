import type { IncomingMessage } from "node:http";
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
} from "@alook/shared";
import { PiiError } from "./evaluator.js";
import { createPiiBlockedError, type PiiProxy } from "./proxy.js";

export const PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT =
  MAX_ATTACHMENT_SIZE_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES;

const PII_SCAN_WINDOW_CHARS = 16 * 1024;
const PII_SCAN_OVERLAP_CHARS = 1024;
const PII_SCAN_EDGE_EXPAND_MAX_CHARS = 128;
const PII_SCAN_BATCH_SIZE = 16;
const MAX_MULTIPART_PARTS = 256;
const MAX_PART_HEADER_BYTES = 16 * 1024;
const MAX_PEM_LABEL_CHARS = 64;
const BINARY_SMALL_BYTE_LIMIT = 4 * 1024;
const BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES = 64 * 1024;
const BINARY_HIGH_TEXT_RATIO = 0.7;
const BINARY_SMALL_MIN_ASCII_RUN = 6;
const BINARY_LARGE_MIN_ASCII_RUN = 10;
const BINARY_MIN_UTF16_CHARS = 8;

const SEAM_EDGE_DELIMITER_RE = /[\s,;"'<>()[\]{}|]/;

const IS_TEXT_BYTE = (() => {
  const table = new Uint8Array(256);
  for (let b = 0x20; b <= 0x7e; b += 1) table[b] = 1;
  table[0x09] = 1;
  table[0x0a] = 1;
  table[0x0d] = 1;
  return table;
})();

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

function parseHeaderParams(headerValue: string): {
  main: string;
  params: Map<string, string>;
  duplicateKeys: Set<string>;
} {
  const semi = headerValue.indexOf(";");
  const main = (semi === -1 ? headerValue : headerValue.slice(0, semi)).trim().toLowerCase();
  const params = new Map<string, string>();
  const duplicateKeys = new Set<string>();
  if (semi === -1) return { main, params, duplicateKeys };

  let i = semi + 1;
  const len = headerValue.length;
  while (i < len) {
    while (i < len && (headerValue[i] === " " || headerValue[i] === "\t" || headerValue[i] === ";")) i += 1;
    if (i >= len) break;
    const eq = headerValue.indexOf("=", i);
    const nextSemi = headerValue.indexOf(";", i);
    if (eq === -1 || (nextSemi !== -1 && nextSemi < eq)) {
      if (nextSemi === -1) break;
      i = nextSemi + 1;
      continue;
    }
    const key = headerValue.slice(i, eq).trim().toLowerCase();
    i = eq + 1;
    while (i < len && (headerValue[i] === " " || headerValue[i] === "\t")) i += 1;
    let value = "";
    if (i < len && headerValue[i] === "\"") {
      i += 1;
      let out = "";
      while (i < len) {
        const ch = headerValue[i]!;
        if (ch === "\\" && i + 1 < len) {
          out += headerValue[i + 1]!;
          i += 2;
          continue;
        }
        if (ch === "\"") {
          i += 1;
          break;
        }
        out += ch;
        i += 1;
      }
      value = out;
      const tailSemi = headerValue.indexOf(";", i);
      i = tailSemi === -1 ? len : tailSemi + 1;
    } else {
      const end = headerValue.indexOf(";", i);
      value = (end === -1 ? headerValue.slice(i) : headerValue.slice(i, end)).trim();
      i = end === -1 ? len : end + 1;
    }
    if (key) {
      if (params.has(key)) duplicateKeys.add(key);
      else params.set(key, value);
    }
  }
  return { main, params, duplicateKeys };
}

function decodeRfc5987Value(raw: string): string {
  const first = raw.indexOf("'");
  const second = first === -1 ? -1 : raw.indexOf("'", first + 1);
  const encoded = second === -1 ? raw : raw.slice(second + 1);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function detectUtf16Encoding(
  bytes: Uint8Array,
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

  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return "utf-16le";
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return "utf-16be";
  }

  if (bytes.byteLength < 4 || (bytes.byteLength & 1) !== 0 || !bytes.includes(0)) return null;

  const sampleLen = Math.min(bytes.byteLength, 8192) & ~1;
  const pairs = sampleLen >> 1;
  let evenNul = 0;
  let oddNul = 0;
  let evenText = 0;
  let oddText = 0;
  for (let i = 0; i < sampleLen; i += 2) {
    const a = bytes[i]!;
    const b = bytes[i + 1]!;
    if (a === 0) evenNul += 1;
    else if (IS_TEXT_BYTE[a]) evenText += 1;
    if (b === 0) oddNul += 1;
    else if (IS_TEXT_BYTE[b]) oddText += 1;
  }
  const minNul = Math.max(2, Math.ceil(pairs * 0.25));
  const maxOtherNul = Math.floor(pairs * 0.05);
  if (oddNul >= minNul && evenNul <= maxOtherNul && evenText >= minNul) return "utf-16le";
  if (evenNul >= minNul && oddNul <= maxOtherNul && oddText >= minNul) return "utf-16be";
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
      if (IS_TEXT_BYTE[bytes[i]!]) printable += 1;
    }
  } else {
    sampled = BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES * 2;
    for (let i = 0; i < BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES; i += 1) {
      if (IS_TEXT_BYTE[bytes[i]!]) printable += 1;
    }
    for (let i = len - BINARY_TEXT_RATIO_SAMPLE_HALF_BYTES; i < len; i += 1) {
      if (IS_TEXT_BYTE[bytes[i]!]) printable += 1;
    }
  }
  return printable / sampled >= BINARY_HIGH_TEXT_RATIO;
}

function extractAsciiTextRuns(bytes: Uint8Array, minRunLen: number): string {
  const len = bytes.byteLength;
  if (len < minRunLen) return "";
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const runs: string[] = [];
  let i = minRunLen - 1;
  while (i < len) {
    if (!IS_TEXT_BYTE[bytes[i]!]) {
      i += minRunLen;
      continue;
    }
    let start = i;
    while (start > 0 && IS_TEXT_BYTE[bytes[start - 1]!]) start -= 1;
    let end = i + 1;
    while (end < len && IS_TEXT_BYTE[bytes[end]!]) end += 1;
    if (end - start >= minRunLen) {
      runs.push(buf.toString("latin1", start, end));
    }
    i = end + minRunLen;
  }
  return runs.join("\n");
}

function extractEmbeddedUtf16Runs(bytes: Uint8Array, minChars = BINARY_MIN_UTF16_CHARS): string {
  const len = bytes.byteLength;
  const minBytes = minChars * 2;
  if (len < minBytes) return "";
  const stride = minBytes - 2;
  const runs: string[] = [];
  let i = 0;
  while (i + 1 < len) {
    const a = bytes[i]!;
    const b = bytes[i + 1]!;
    let textIdx = -1;
    if (IS_TEXT_BYTE[a] && b === 0) textIdx = i;
    else if (a === 0 && IS_TEXT_BYTE[b]) textIdx = i + 1;
    if (textIdx === -1) {
      i += stride;
      continue;
    }
    let start = textIdx;
    while (start >= 2 && bytes[start - 1] === 0 && IS_TEXT_BYTE[bytes[start - 2]!]) {
      start -= 2;
    }
    let end = textIdx;
    while (end + 2 < len && bytes[end + 1] === 0 && IS_TEXT_BYTE[bytes[end + 2]!]) {
      end += 2;
    }
    const charCount = ((end - start) >> 1) + 1;
    if (charCount >= minChars) {
      const chars = Buffer.allocUnsafe(charCount);
      for (let k = 0, pos = start; k < charCount; k += 1, pos += 2) {
        chars[k] = bytes[pos]!;
      }
      runs.push(chars.toString("latin1"));
    }
    i = end + 2;
  }
  return runs.join("\n");
}

export function extractPiiScanTexts(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
): string[] {
  if (bytes.byteLength === 0) return [];
  const texts: string[] = [];
  const hasNul = bytes.includes(0);
  const utf16 = detectUtf16Encoding(bytes, contentType);
  if (utf16) {
    const decodedUtf16 = new TextDecoder(utf16, { fatal: false, ignoreBOM: true })
      .decode(bytes)
      .replaceAll("\0", "\n");
    if (decodedUtf16.length > 0) texts.push(decodedUtf16);
  }

  const mimeText = isTextAttachmentMime(contentType);
  const extText = isTextAttachmentFilename(filename);

  const pushDecodedUtf8 = (decoded: string) => {
    if (hasNul) {
      const replaced = decoded.replaceAll("\0", "\n");
      if (replaced.length > 0) texts.push(replaced);
      if (!utf16) {
        const stripped = decoded.replaceAll("\0", "");
        if (stripped.length > 0) texts.push(stripped);
      }
    } else if (decoded.length > 0) {
      texts.push(decoded);
    }
  };

  if (mimeText || extText) {
    pushDecodedUtf8(new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes));
    return texts;
  }

  try {
    pushDecodedUtf8(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    return texts;
  } catch {
    const minAsciiRun =
      bytes.byteLength <= BINARY_SMALL_BYTE_LIMIT || isHighTextRatio(bytes)
        ? BINARY_SMALL_MIN_ASCII_RUN
        : BINARY_LARGE_MIN_ASCII_RUN;
    const asciiRuns = extractAsciiTextRuns(bytes, minAsciiRun);
    if (asciiRuns.length > 0) texts.push(asciiRuns);
    if (!utf16 && hasNul) {
      const utf16Runs = extractEmbeddedUtf16Runs(bytes, BINARY_MIN_UTF16_CHARS);
      if (utf16Runs.length > 0) texts.push(utf16Runs);
    }
    return texts;
  }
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
  if (pemProbes.length > 0) {
    await scanSegmentBatch(pii, botId, pemProbes);
  }

  const step = PII_SCAN_WINDOW_CHARS - PII_SCAN_OVERLAP_CHARS;
  const batch: string[] = [];
  for (let rawStart = 0; rawStart < text.length; rawStart += step) {
    const rawEnd = Math.min(text.length, rawStart + PII_SCAN_WINDOW_CHARS);
    const { start, end } = expandWindowBounds(text, rawStart, rawEnd);
    batch.push(text.slice(start, end));
    if (batch.length >= PII_SCAN_BATCH_SIZE) {
      await scanSegmentBatch(pii, botId, batch);
      batch.length = 0;
    }
    if (rawEnd === text.length) break;
  }
  if (batch.length > 0) {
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
  const candidates = extractPiiScanTexts(bytes, filename, contentType);
  for (const text of candidates) {
    await scanTextForPii(pii, botId, text);
  }
}

interface ParsedMultipartPart {
  name: string | undefined;
  filename: string | undefined;
  filenameStar: string | undefined;
  contentType: string | undefined;
  transferEncoding: string | undefined;
  bytes: Buffer;
}

function matchBoundaryLineEnd(
  buf: Buffer,
  boundaryEnd: number,
): { kind: "end" } | { kind: "next"; partStart: number } | null {
  const len = buf.byteLength;
  if (boundaryEnd + 1 < len && buf[boundaryEnd] === 0x2d && buf[boundaryEnd + 1] === 0x2d) {
    const afterClose = boundaryEnd + 2;
    if (
      afterClose === len
      || buf[afterClose] === 0x0d
      || buf[afterClose] === 0x0a
      || buf[afterClose] === 0x20
      || buf[afterClose] === 0x09
    ) {
      return { kind: "end" };
    }
    return null;
  }
  let p = boundaryEnd;
  while (p < len && (buf[p] === 0x20 || buf[p] === 0x09)) p += 1;
  if (p + 1 < len && buf[p] === 0x0d && buf[p + 1] === 0x0a) {
    return { kind: "next", partStart: p + 2 };
  }
  if (p < len && buf[p] === 0x0a) {
    return { kind: "next", partStart: p + 1 };
  }
  return null;
}

function parseMultipartFormData(rawBody: Buffer, contentType: string): ParsedMultipartPart[] {
  const { params, duplicateKeys } = parseHeaderParams(contentType);
  if (duplicateKeys.has("boundary")) {
    throw new PiiError("PII_INVALID_REQUEST");
  }
  const boundary = params.get("boundary");
  if (!boundary || boundary.length > 70) {
    throw new PiiError("PII_INVALID_REQUEST");
  }

  const delimiter = Buffer.from(`--${boundary}`, "latin1");
  const delimLen = delimiter.byteLength;
  const len = rawBody.byteLength;

  let search = 0;
  let partStart = -1;
  while (search < len) {
    const idx = rawBody.indexOf(delimiter, search);
    if (idx === -1) throw new PiiError("PII_INVALID_REQUEST");
    const atLineStart = idx === 0
      || (idx >= 2 && rawBody[idx - 2] === 0x0d && rawBody[idx - 1] === 0x0a)
      || (idx >= 1 && rawBody[idx - 1] === 0x0a);
    if (!atLineStart) {
      search = idx + 1;
      continue;
    }
    const lineEnd = matchBoundaryLineEnd(rawBody, idx + delimLen);
    if (!lineEnd) {
      search = idx + 1;
      continue;
    }
    if (lineEnd.kind === "end") return [];
    partStart = lineEnd.partStart;
    break;
  }
  if (partStart === -1) throw new PiiError("PII_INVALID_REQUEST");

  const crlfSep = Buffer.from("\r\n\r\n", "latin1");
  const lfSep = Buffer.from("\n\n", "latin1");
  const parts: ParsedMultipartPart[] = [];

  while (partStart <= len) {
    let nextSearch = partStart;
    let partEnd = -1;
    let nextState: { kind: "end" } | { kind: "next"; partStart: number } | null = null;
    while (nextSearch < len) {
      const idx = rawBody.indexOf(delimiter, nextSearch);
      if (idx === -1) throw new PiiError("PII_INVALID_REQUEST");
      let candidateEnd = -1;
      if (idx >= 2 && rawBody[idx - 2] === 0x0d && rawBody[idx - 1] === 0x0a) {
        candidateEnd = idx - 2;
      } else if (idx >= 1 && rawBody[idx - 1] === 0x0a) {
        candidateEnd = idx - 1;
      } else {
        nextSearch = idx + 1;
        continue;
      }
      const lineEnd = matchBoundaryLineEnd(rawBody, idx + delimLen);
      if (!lineEnd) {
        nextSearch = idx + 1;
        continue;
      }
      partEnd = candidateEnd;
      nextState = lineEnd;
      break;
    }
    if (!nextState) throw new PiiError("PII_INVALID_REQUEST");

    if (parts.length >= MAX_MULTIPART_PARTS) {
      throw new PiiError("PII_INVALID_REQUEST");
    }

    const headerSearchEnd = Math.min(rawBody.byteLength, partEnd + 4, partStart + MAX_PART_HEADER_BYTES);
    const headerRegion = rawBody.subarray(partStart, headerSearchEnd);
    const relCrlfIdx = headerRegion.indexOf(crlfSep);
    const relLfIdx = headerRegion.indexOf(lfSep);
    const crlfIdx = relCrlfIdx === -1 ? -1 : partStart + relCrlfIdx;
    const lfIdx = relLfIdx === -1 ? -1 : partStart + relLfIdx;
    let headerEnd = -1;
    let sepLen = 0;
    if (crlfIdx !== -1 && crlfIdx <= partEnd && (lfIdx === -1 || crlfIdx < lfIdx)) {
      headerEnd = crlfIdx;
      sepLen = 4;
    } else if (lfIdx !== -1 && lfIdx <= partEnd) {
      headerEnd = lfIdx;
      sepLen = 2;
    } else {
      throw new PiiError("PII_INVALID_REQUEST");
    }

    const headerText = rawBody.subarray(partStart, headerEnd).toString("utf8");
    const headers = new Map<string, string>();
    let lastKey = "";
    for (const rawLine of headerText.split(/\r?\n/)) {
      if (!rawLine) continue;
      if ((rawLine[0] === " " || rawLine[0] === "\t") && lastKey) {
        headers.set(lastKey, `${headers.get(lastKey) ?? ""} ${rawLine.trim()}`);
        continue;
      }
      const colon = rawLine.indexOf(":");
      if (colon === -1) continue;
      const key = rawLine.slice(0, colon).trim().toLowerCase();
      const val = rawLine.slice(colon + 1).trim();
      headers.set(key, val);
      lastKey = key;
    }

    const dispHeader = headers.get("content-disposition");
    const disp = dispHeader ? parseHeaderParams(dispHeader) : null;
    const name = disp?.params.get("name");
    const filename = disp?.params.get("filename");
    const rawFilenameStar = disp?.params.get("filename*");
    const filenameStar = rawFilenameStar !== undefined ? decodeRfc5987Value(rawFilenameStar) : undefined;
    const bodyStart = headerEnd + sepLen;
    const bodyEnd = Math.max(bodyStart, partEnd);

    parts.push({
      name,
      filename,
      filenameStar,
      contentType: headers.get("content-type"),
      transferEncoding: headers.get("content-transfer-encoding")?.trim().toLowerCase(),
      bytes: rawBody.subarray(bodyStart, bodyEnd),
    });

    if (nextState.kind === "end") break;
    partStart = nextState.partStart;
  }

  return parts;
}

function collectFilenameScanStrings(part: ParsedMultipartPart, out: string[]): void {
  const pushName = (value: string | undefined) => {
    if (!value) return;
    out.push(value);
    const basename = value.split(/[\\/]/).pop() ?? value;
    const dot = basename.lastIndexOf(".");
    if (dot > 0) {
      const stem = basename.slice(0, dot);
      if (stem && stem !== value) out.push(stem);
    }
  };
  pushName(part.filename);
  if (part.filenameStar && part.filenameStar !== part.filename) {
    pushName(part.filenameStar);
  }
}

function readBoundedRequestBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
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

    const cleanup = () => {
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

    const onData = (chunk: Buffer) => {
      if (settled) return;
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

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("aborted", onAbort);
    request.on("error", onAbort);
    request.on("close", onClose);
  });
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

  const rawBody = await readBoundedRequestBody(request, PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT);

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
