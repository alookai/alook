import type { IncomingMessage } from "node:http";
import {
  MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES,
  PII_ATTACHMENT_MAX_BYTES,
  PII_ATTACHMENT_MAX_FILTERS,
  PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES,
  PII_REDACTIONS_MAX_FILTER_ID_LENGTH,
  PII_REDACTIONS_MAX_FILTER_NAME_LENGTH,
  encodePiiAttachmentFiltersHeader,
  type PiiAttachmentFilter,
} from "@alook/shared";
import { PiiError } from "./evaluator.js";
import type { PiiProxy } from "./proxy.js";

export const PII_ATTACHMENT_MAX_OUTPUT_BYTES = PII_ATTACHMENT_MAX_BYTES * 2;
export const PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT =
  PII_ATTACHMENT_MAX_BYTES + MAX_ATTACHMENT_THUMBNAIL_SIZE_BYTES + PII_ATTACHMENT_MULTIPART_OVERHEAD_BYTES;
const PII_ATTACHMENT_CHUNK_MAX_CHARS = 1024;
const PII_ATTACHMENT_SEAM_OVERLAP_CHARS = 256;
const PII_ATTACHMENT_SEAM_EDGE_EXPAND_MAX_CHARS = 128;
const PII_ATTACHMENT_PEM_CHUNK_MAX_CHARS = 8 * 1024;
const SEAM_EDGE_DELIMITER_RE = /[\s,;"'<>()[\]{}|]/;
const PEM_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;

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
  "image/svg+xml",
]);

const TEXT_EXTENSIONS = new Set([
  "md", "markdown", "mdx", "txt", "log", "csv", "tsv",
  "json", "jsonl", "ndjson", "jsonc", "json5",
  "yml", "yaml", "toml", "ini", "cfg", "conf", "config", "properties", "env",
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
]);

const SPOOFED_UPLOAD_FIELDS = new Set(["piifilters", "piifiltered", "pii_filters", "pii_filtered"]);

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

function truncateUtf16Safely(value: string, maxUnits: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxUnits) return trimmed;
  let end = maxUnits;
  if (end > 0 && isHighSurrogate(trimmed.charCodeAt(end - 1))) {
    end -= 1;
  }
  return trimmed.slice(0, end).trimEnd();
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

export function detectTextAttachmentForPii(
  bytes: Uint8Array,
  filename?: string | null,
  contentType?: string | null,
): { text: string; matchedBy: "mime" | "extension" | "utf8" } | null {
  if (bytes.byteLength === 0 || bytes.byteLength > PII_ATTACHMENT_MAX_BYTES) return null;
  if (bytes.includes(0)) return null;

  const mimeText = isTextAttachmentMime(contentType);
  const extText = isTextAttachmentFilename(filename);

  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, matchedBy: mimeText ? "mime" : extText ? "extension" : "utf8" };
  } catch {
    if (!mimeText && !extText) return null;
    const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
    return { text, matchedBy: mimeText ? "mime" : "extension" };
  }
}

function isStructuralSplitDelimiter(ch: string): boolean {
  return ch === ","
    || ch === ";"
    || ch === "}"
    || ch === "]"
    || ch === "\""
    || ch === "'"
    || ch === "|"
    || ch === "("
    || ch === ")"
    || ch === "<"
    || ch === ">"
    || ch === "="
    || ch === ":"
    || ch === "?"
    || ch === "&";
}

function splitPlainTextForPii(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (text.length - start <= maxChars) {
      chunks.push(text.slice(start));
      break;
    }
    const limit = start + maxChars;
    let end = text.lastIndexOf("\n", limit);
    if (end > start) {
      end += 1;
    } else {
      end = limit;
      const minSplit = start + Math.floor(maxChars / 2);
      let structuralEnd = -1;
      let spaceEnd = -1;
      for (let i = limit; i > minSplit; i -= 1) {
        const ch = text[i - 1]!;
        if (isStructuralSplitDelimiter(ch)) {
          structuralEnd = i;
          break;
        }
        if (spaceEnd === -1 && (ch === " " || ch === "\t")) {
          spaceEnd = i;
        }
      }
      if (structuralEnd !== -1) end = structuralEnd;
      else if (spaceEnd !== -1) end = spaceEnd;
    }
    end = safeSliceEnd(text, end);
    if (end <= start) end = Math.min(text.length, start + maxChars);
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function splitTextForPiiAttachment(text: string, maxChars = PII_ATTACHMENT_CHUNK_MAX_CHARS): string[] {
  if (text.length <= maxChars) return [text];
  // Scan the full <= 64 KiB text for complete PEM private key blocks BEFORE
  // chunking so `-----BEGIN PRIVATE KEY-----` headers/bodies can never be split
  // across 1 KiB seams.
  PEM_BLOCK_RE.lastIndex = 0;
  const chunks: string[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = PEM_BLOCK_RE.exec(text)) !== null) {
    const matchStart = match.index;
    const pemBlock = match[0];
    if (matchStart > cursor) {
      chunks.push(...splitPlainTextForPii(text.slice(cursor, matchStart), maxChars));
    }
    if (pemBlock.length <= PII_ATTACHMENT_PEM_CHUNK_MAX_CHARS) {
      chunks.push(pemBlock);
    } else {
      chunks.push(...splitPlainTextForPii(pemBlock, maxChars));
    }
    cursor = matchStart + pemBlock.length;
  }
  PEM_BLOCK_RE.lastIndex = 0;
  if (cursor === 0) return splitPlainTextForPii(text, maxChars);
  if (cursor < text.length) {
    chunks.push(...splitPlainTextForPii(text.slice(cursor), maxChars));
  }
  return chunks;
}

async function filterBatchSegments(
  pii: PiiProxy,
  botId: string,
  segments: readonly string[],
): Promise<{ texts: string[]; triggeredFilters: { id: string; name: string }[] }> {
  if (segments.length === 0) return { texts: [], triggeredFilters: [] };
  if (segments.length === 1) {
    const single = await pii.filterWithResult(botId, segments[0]!);
    return { texts: [single.text], triggeredFilters: single.triggeredFilters };
  }
  if (pii.filterBatchWithResult) {
    return await pii.filterBatchWithResult(botId, segments);
  }
  const triggeredById = new Map<string, { id: string; name: string }>();
  const texts: string[] = [];
  for (const segment of segments) {
    const result = await pii.filterWithResult(botId, segment);
    for (const filter of result.triggeredFilters) {
      if (!triggeredById.has(filter.id)) triggeredById.set(filter.id, filter);
    }
    texts.push(result.text);
  }
  return { texts, triggeredFilters: [...triggeredById.values()] };
}

function isSeamEdgeTokenChar(ch: string): boolean {
  return !SEAM_EDGE_DELIMITER_RE.test(ch);
}

function computeSeamWindowBounds(text: string, pos: number): { start: number; end: number } {
  let start = Math.max(0, pos - PII_ATTACHMENT_SEAM_OVERLAP_CHARS);
  let end = Math.min(text.length, pos + PII_ATTACHMENT_SEAM_OVERLAP_CHARS);

  if (start > 0 && start < text.length && isSeamEdgeTokenChar(text[start]!) && isSeamEdgeTokenChar(text[start - 1]!)) {
    const minStart = Math.max(0, start - PII_ATTACHMENT_SEAM_EDGE_EXPAND_MAX_CHARS);
    while (start > minStart && isSeamEdgeTokenChar(text[start - 1]!)) {
      start -= 1;
    }
  }
  if (end > 0 && end < text.length && isSeamEdgeTokenChar(text[end - 1]!) && isSeamEdgeTokenChar(text[end]!)) {
    const maxEnd = Math.min(text.length, end + PII_ATTACHMENT_SEAM_EDGE_EXPAND_MAX_CHARS);
    while (end < maxEnd && isSeamEdgeTokenChar(text[end]!)) {
      end += 1;
    }
  }

  return {
    start: safeSliceStart(text, start),
    end: safeSliceEnd(text, end),
  };
}

async function filterTextWithSeamOverlap(
  pii: PiiProxy,
  botId: string,
  text: string,
): Promise<{ text: string; triggeredFilters: { id: string; name: string }[] }> {
  const chunks = splitTextForPiiAttachment(text);
  if (chunks.length === 1) {
    return await pii.filterWithResult(botId, chunks[0]!);
  }

  const triggeredById = new Map<string, { id: string; name: string }>();
  const recordTriggered = (filters: readonly { id: string; name: string }[]) => {
    for (const filter of filters) {
      if (!triggeredById.has(filter.id)) triggeredById.set(filter.id, filter);
    }
  };

  const pass1 = await filterBatchSegments(pii, botId, chunks);
  recordTriggered(pass1.triggeredFilters);

  const seamOffsets: number[] = [];
  let offset = 0;
  for (let i = 0; i < pass1.texts.length - 1; i += 1) {
    offset += pass1.texts[i]!.length;
    seamOffsets.push(offset);
  }
  const joined = pass1.texts.join("");
  if (seamOffsets.length === 0) {
    return { text: joined, triggeredFilters: [...triggeredById.values()] };
  }

  // Evaluate overlapping `[pos - 256, pos + 256]` windows (expanded to token
  // boundaries at the outer edges) around every chunk seam in one batch so
  // secrets straddling a 1 KiB boundary are caught without bisecting clean
  // tokens at the outer edges.
  const seamWindows = seamOffsets.map((pos) => {
    const { start, end } = computeSeamWindowBounds(joined, pos);
    return joined.slice(start, end);
  });

  const pass2 = await filterBatchSegments(pii, botId, seamWindows);
  recordTriggered(pass2.triggeredFilters);

  let anySeamChanged = false;
  for (let i = 0; i < seamWindows.length; i += 1) {
    if (pass2.texts[i] !== seamWindows[i]) {
      anySeamChanged = true;
      break;
    }
  }
  if (!anySeamChanged) {
    return { text: joined, triggeredFilters: [...triggeredById.values()] };
  }

  let result = joined;
  let delta = 0;
  let lastEditedEnd = -1;
  for (let i = 0; i < seamOffsets.length; i += 1) {
    const livePos = seamOffsets[i]! + delta;
    const { start, end } = computeSeamWindowBounds(result, livePos);
    const batchChanged = pass2.texts[i] !== seamWindows[i];
    const overlapsPriorEdit = start < lastEditedEnd;
    if (!batchChanged && !overlapsPriorEdit) continue;

    const before = result.slice(start, end);
    let after: string;
    if (!overlapsPriorEdit && before === seamWindows[i]) {
      after = pass2.texts[i]!;
    } else {
      const live = await pii.filterWithResult(botId, before);
      recordTriggered(live.triggeredFilters);
      after = live.text;
    }
    if (after !== before) {
      result = result.slice(0, start) + after + result.slice(end);
      delta += after.length - before.length;
      lastEditedEnd = start + after.length;
    }
  }

  return { text: result, triggeredFilters: [...triggeredById.values()] };
}

export function normalizePiiAttachmentFilters(
  triggeredFilters: readonly { id: string; name: string }[],
): PiiAttachmentFilter[] {
  const seen = new Set<string>();
  const out: PiiAttachmentFilter[] = [];
  for (const filter of triggeredFilters) {
    const filterId = truncateUtf16Safely(filter.id, PII_REDACTIONS_MAX_FILTER_ID_LENGTH);
    if (!filterId || seen.has(filterId)) continue;
    const filterName =
      truncateUtf16Safely(filter.name, PII_REDACTIONS_MAX_FILTER_NAME_LENGTH) ||
      truncateUtf16Safely(filterId, PII_REDACTIONS_MAX_FILTER_NAME_LENGTH);
    if (!filterName) continue;
    seen.add(filterId);
    out.push({ filterId, filterName });
    if (out.length >= PII_ATTACHMENT_MAX_FILTERS) break;
  }
  return out;
}

export interface PausedRequestErrorGuard {
  hasError: () => boolean;
  release: () => void;
}

type ProbeReadResult =
  | { kind: "complete"; body: Buffer }
  | { kind: "exceeded"; prefix: Buffer; errorGuard: PausedRequestErrorGuard }
  | { kind: "aborted" };

function readUpToLimit(request: IncomingMessage, maxBytes: number): Promise<ProbeReadResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("aborted", onAborted);
      request.off("error", onAborted);
      request.off("close", onClose);
    };

    const finish = (result: ProbeReadResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      chunks.push(chunk);
      total += chunk.byteLength;
      if (total > maxBytes) {
        const prefix = Buffer.concat(chunks, total);
        if (request.readableEnded) {
          finish({ kind: "complete", body: prefix });
        } else {
          // Attach a handoff error listener BEFORE cleanup() removes onAborted so a
          // paused request can never emit an unhandled 'error' during async hooks.
          let pausedErrorSeen = false;
          const onPausedError = () => {
            pausedErrorSeen = true;
          };
          const onPausedClose = () => {
            if (!request.complete) pausedErrorSeen = true;
          };
          request.on("error", onPausedError);
          request.on("close", onPausedClose);
          request.pause();
          finish({
            kind: "exceeded",
            prefix,
            errorGuard: {
              hasError: () =>
                pausedErrorSeen
                || Boolean(request.errored)
                || (!request.complete && request.destroyed),
              release: () => {
                request.off("error", onPausedError);
                request.off("close", onPausedClose);
              },
            },
          });
        }
      }
    };

    const onEnd = () => {
      finish({ kind: "complete", body: Buffer.concat(chunks, total) });
    };

    const onAborted = () => {
      finish({ kind: "aborted" });
    };

    const onClose = () => {
      if (!request.readableEnded) finish({ kind: "aborted" });
    };

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("aborted", onAborted);
    request.on("error", onAborted);
    request.on("close", onClose);
  });
}

function isFormFile(value: unknown): value is File {
  return typeof value === "object"
    && value !== null
    && "arrayBuffer" in value
    && typeof (value as { arrayBuffer?: unknown }).arrayBuffer === "function";
}

export type AttachmentPiiFilterResult =
  | { kind: "passthrough_stream"; prefix?: Buffer; pausedRequestGuard?: PausedRequestErrorGuard }
  | {
    kind: "buffered";
    body: Buffer;
    contentType?: string;
    piiFiltersHeader?: string;
    triggeredFilters: { id: string; name: string }[];
  };

export async function filterPiiAttachmentUploadRequest(
  request: IncomingMessage,
  botId: string,
  pii: PiiProxy,
): Promise<AttachmentPiiFilterResult> {
  const encodingHeader = request.headers["content-encoding"];
  const encoding = (Array.isArray(encodingHeader) ? encodingHeader.join(",") : encodingHeader ?? "").trim().toLowerCase();
  if (encoding && encoding !== "identity") {
    request.resume();
    throw new PiiError("PII_INVALID_REQUEST");
  }

  const rawContentType = request.headers["content-type"];
  const contentType = Array.isArray(rawContentType) ? rawContentType[0] ?? "" : rawContentType ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    return { kind: "passthrough_stream" };
  }

  const rawLength = request.headers["content-length"];
  const declaredLength = rawLength !== undefined ? Number(rawLength) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT) {
    return { kind: "passthrough_stream" };
  }

  const read = await readUpToLimit(request, PII_ATTACHMENT_MULTIPART_BUFFER_LIMIT);
  if (read.kind === "aborted") {
    throw new PiiError("PII_INVALID_REQUEST");
  }
  if (read.kind === "exceeded") {
    return { kind: "passthrough_stream", prefix: read.prefix, pausedRequestGuard: read.errorGuard };
  }

  const rawBody = read.body;
  let formData: FormData;
  try {
    const response = new Response(new Uint8Array(rawBody), {
      headers: { "content-type": contentType },
    });
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- rawBody is strictly bounded to <= 384 KiB above
    formData = await response.formData();
  } catch {
    throw new PiiError("PII_INVALID_REQUEST");
  }

  const files = formData.getAll("file");
  if (files.length > 1) {
    throw new PiiError("PII_INVALID_REQUEST");
  }
  const fileEntry = files[0];
  if (!fileEntry || !isFormFile(fileEntry)) {
    return { kind: "buffered", body: rawBody, triggeredFilters: [] };
  }
  if (fileEntry.size > PII_ATTACHMENT_MAX_BYTES) {
    return { kind: "buffered", body: rawBody, triggeredFilters: [] };
  }

  const fileBytes = new Uint8Array(await fileEntry.arrayBuffer());
  const detected = detectTextAttachmentForPii(fileBytes, fileEntry.name, fileEntry.type);
  if (!detected) {
    return { kind: "buffered", body: rawBody, triggeredFilters: [] };
  }

  const { text: filteredText, triggeredFilters } = await filterTextWithSeamOverlap(
    pii,
    botId,
    detected.text,
  );

  if (Buffer.byteLength(filteredText, "utf8") > PII_ATTACHMENT_MAX_OUTPUT_BYTES) {
    throw new PiiError("PII_OUTPUT_TOO_LARGE");
  }
  if (triggeredFilters.length === 0) {
    return { kind: "buffered", body: rawBody, triggeredFilters: [] };
  }

  const normalizedFilters = normalizePiiAttachmentFilters(triggeredFilters);
  if (normalizedFilters.length === 0) {
    return { kind: "buffered", body: rawBody, triggeredFilters: [] };
  }

  const nextForm = new FormData();
  for (const [key, value] of formData.entries()) {
    if (SPOOFED_UPLOAD_FIELDS.has(key.toLowerCase())) continue;
    if (key === "file") {
      const redactedBytes = Buffer.from(filteredText, "utf8");
      nextForm.append(
        "file",
        new File([redactedBytes], fileEntry.name, { type: fileEntry.type || "application/octet-stream" }),
      );
      continue;
    }
    if (isFormFile(value)) {
      nextForm.append(key, value, value.name);
    } else {
      nextForm.append(key, value);
    }
  }

  const rebuilt = new Response(nextForm);
  const nextContentType = rebuilt.headers.get("content-type") ?? undefined;
  const nextBody = Buffer.from(await rebuilt.arrayBuffer());

  return {
    kind: "buffered",
    body: nextBody,
    ...(nextContentType ? { contentType: nextContentType } : {}),
    piiFiltersHeader: encodePiiAttachmentFiltersHeader(normalizedFilters),
    triggeredFilters,
  };
}
