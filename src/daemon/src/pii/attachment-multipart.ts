import { PiiError } from "./evaluator.js";

const MAX_MULTIPART_PARTS = 256;
const MAX_PART_HEADER_BYTES = 16 * 1024;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SINGLETON_PART_HEADERS = new Set(["content-disposition", "content-type", "content-transfer-encoding"]);

export interface ParsedHeaderParams {
  main: string;
  params: Map<string, string>;
  duplicateKeys: Set<string>;
}

export interface ParsedMultipartPart {
  name: string | undefined;
  filename: string | undefined;
  filenameStar: string | undefined;
  contentType: string | undefined;
  transferEncoding: string | undefined;
  extraHeaderValues: string[];
  bytes: Buffer;
}

export function parseHeaderParams(headerValue: string): ParsedHeaderParams {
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

function matchBoundaryLineEnd(
  buf: Buffer,
  boundaryEnd: number,
): { kind: "end"; epilogueStart: number } | { kind: "next"; partStart: number } | null {
  const len = buf.byteLength;
  const isEnd = boundaryEnd + 1 < len && buf[boundaryEnd] === 0x2d && buf[boundaryEnd + 1] === 0x2d;
  let p = isEnd ? boundaryEnd + 2 : boundaryEnd;
  while (p < len && (buf[p] === 0x20 || buf[p] === 0x09)) p += 1;
  if (isEnd && p === len) return { kind: "end", epilogueStart: p };
  const afterNewline = p + 1 < len && buf[p] === 0x0d && buf[p + 1] === 0x0a
    ? p + 2
    : p < len && buf[p] === 0x0a
      ? p + 1
      : -1;
  if (afterNewline === -1) return null;
  return isEnd ? { kind: "end", epilogueStart: afterNewline } : { kind: "next", partStart: afterNewline };
}

function parsePartHeaders(
  rawBody: Buffer,
  partStart: number,
  partEnd: number,
): { headers: Map<string, string>; extraHeaderValues: string[]; bodyStart: number } {
  const headerLimit = Math.min(partEnd, partStart + MAX_PART_HEADER_BYTES);
  let cursor = partStart;
  let bodyStart = -1;
  const headers = new Map<string, string>();
  const extraHeaderValues: string[] = [];

  while (cursor < headerLimit) {
    let lineEnd = cursor;
    while (lineEnd < headerLimit && rawBody[lineEnd] !== 0x0a && rawBody[lineEnd] !== 0x0d) lineEnd += 1;
    if (lineEnd >= headerLimit) throw new PiiError("PII_INVALID_REQUEST");
    let nextCursor: number;
    if (rawBody[lineEnd] === 0x0d) {
      if (lineEnd + 1 >= headerLimit || rawBody[lineEnd + 1] !== 0x0a) throw new PiiError("PII_INVALID_REQUEST");
      nextCursor = lineEnd + 2;
    } else {
      nextCursor = lineEnd + 1;
    }
    if (lineEnd === cursor) {
      bodyStart = nextCursor;
      break;
    }
    const rawLine = rawBody.subarray(cursor, lineEnd).toString("utf8");
    const colon = rawLine.indexOf(":");
    if (colon <= 0) throw new PiiError("PII_INVALID_REQUEST");
    const rawName = rawLine.slice(0, colon);
    if (!HEADER_NAME_RE.test(rawName)) throw new PiiError("PII_INVALID_REQUEST");
    const key = rawName.toLowerCase();
    const val = rawLine.slice(colon + 1).trim();
    if (SINGLETON_PART_HEADERS.has(key)) {
      if (headers.has(key)) throw new PiiError("PII_INVALID_REQUEST");
      headers.set(key, val);
    } else if (val.length > 0) {
      extraHeaderValues.push(val);
    }
    cursor = nextCursor;
  }

  if (bodyStart === -1) throw new PiiError("PII_INVALID_REQUEST");
  return { headers, extraHeaderValues, bodyStart };
}

export function parseMultipartFormData(rawBody: Buffer, contentType: string): ParsedMultipartPart[] {
  const { params, duplicateKeys } = parseHeaderParams(contentType);
  const boundary = params.get("boundary");
  if (duplicateKeys.has("boundary") || !boundary || boundary.length > 70) {
    throw new PiiError("PII_INVALID_REQUEST");
  }

  const delimiter = Buffer.from(`--${boundary}`, "latin1");
  const delimLen = delimiter.byteLength;
  const len = rawBody.byteLength;
  if (len < delimLen || !rawBody.subarray(0, delimLen).equals(delimiter)) {
    throw new PiiError("PII_INVALID_REQUEST");
  }
  const firstBoundary = matchBoundaryLineEnd(rawBody, delimLen);
  if (!firstBoundary || firstBoundary.kind === "end") throw new PiiError("PII_INVALID_REQUEST");

  let partStart = firstBoundary.partStart;
  const parts: ParsedMultipartPart[] = [];
  while (partStart <= len) {
    let nextSearch = partStart;
    let partEnd = -1;
    let nextState: { kind: "end"; epilogueStart: number } | { kind: "next"; partStart: number } | null = null;
    while (nextSearch < len) {
      const idx = rawBody.indexOf(delimiter, nextSearch);
      if (idx === -1) throw new PiiError("PII_INVALID_REQUEST");
      const candidateEnd = idx >= 2 && rawBody[idx - 2] === 0x0d && rawBody[idx - 1] === 0x0a
        ? idx - 2
        : idx >= 1 && rawBody[idx - 1] === 0x0a
          ? idx - 1
          : -1;
      const lineEnd = candidateEnd !== -1 ? matchBoundaryLineEnd(rawBody, idx + delimLen) : null;
      if (!lineEnd) {
        nextSearch = idx + 1;
        continue;
      }
      partEnd = candidateEnd;
      nextState = lineEnd;
      break;
    }
    if (!nextState || parts.length >= MAX_MULTIPART_PARTS) throw new PiiError("PII_INVALID_REQUEST");

    const { headers, extraHeaderValues, bodyStart } = parsePartHeaders(rawBody, partStart, partEnd);
    const dispHeader = headers.get("content-disposition");
    const disp = dispHeader ? parseHeaderParams(dispHeader) : null;
    const partContentType = headers.get("content-type");
    if (
      (disp && disp.duplicateKeys.size > 0)
      || (partContentType && parseHeaderParams(partContentType).duplicateKeys.has("charset"))
    ) {
      throw new PiiError("PII_INVALID_REQUEST");
    }

    const rawFilenameStar = disp?.params.get("filename*");
    parts.push({
      name: disp?.params.get("name"),
      filename: disp?.params.get("filename"),
      filenameStar: rawFilenameStar !== undefined ? decodeRfc5987Value(rawFilenameStar) : undefined,
      contentType: partContentType,
      transferEncoding: headers.get("content-transfer-encoding")?.trim().toLowerCase(),
      extraHeaderValues,
      bytes: rawBody.subarray(bodyStart, partEnd),
    });

    if (nextState.kind === "end") {
      for (let i = nextState.epilogueStart; i < len; i += 1) {
        const b = rawBody[i]!;
        if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) throw new PiiError("PII_INVALID_REQUEST");
      }
      break;
    }
    partStart = nextState.partStart;
  }

  if (parts.length === 0) throw new PiiError("PII_INVALID_REQUEST");
  return parts;
}

export function collectFilenameScanStrings(part: ParsedMultipartPart, out: string[]): void {
  const pushName = (value: string | undefined) => {
    if (!value) return;
    out.push(value);
    let current = value.split(/[\\/]/).pop() ?? value;
    let dot = current.lastIndexOf(".");
    while (dot > 0) {
      current = current.slice(0, dot);
      if (current && current !== value) out.push(current);
      dot = current.lastIndexOf(".");
    }
  };
  pushName(part.filename);
  if (part.filenameStar && part.filenameStar !== part.filename) pushName(part.filenameStar);
}
