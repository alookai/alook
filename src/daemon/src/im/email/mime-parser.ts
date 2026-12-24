import crypto from "node:crypto";
import {
  EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH,
  EMAIL_BODY_MAX_LENGTH,
  EMAIL_MAX_ATTACHMENTS,
  EMAIL_REFERENCES_MAX_LENGTH,
  EMAIL_SNIPPET_MAX_LENGTH,
  EMAIL_SUBJECT_MAX_LENGTH,
  type EmailAttachmentMetadata,
  type EmailParticipant,
} from "@alook/shared";
import { isValidEmailMessageId, parseMailboxHeader } from "./email-protocol.js";
import { sanitizeHtmlToPlainText, stripInvisibleAndBidi } from "./html-sanitizer.js";

const MAX_MIME_DEPTH = 8;
const MAX_MIME_PARTS = 64;
const CTRL_STRIP_RE = /[\x00-\x08\x0a-\x1f\x7f]/g;

function sanitizeHeaderField(value: string, maxLen: number): string {
  return stripInvisibleAndBidi(value).replace(CTRL_STRIP_RE, " ").trim().slice(0, maxLen);
}

function clampParticipant(p: EmailParticipant): EmailParticipant {
  const name = p.name ? sanitizeHeaderField(p.name, 200) : "";
  return name ? { address: p.address, name } : { address: p.address };
}

export interface EmailAuthResults {
  raw: string;
  authservId?: string;
  dmarc?: { result: string; headerFrom?: string };
  dkim: Array<{ result: string; domain?: string }>;
  spf: Array<{ result: string; domain?: string }>;
}

export interface ParsedEmailHeaders {
  from: EmailParticipant;
  rawFrom: string;
  duplicateFrom: boolean;
  hasAuthResultsHeader: boolean;
  authResult?: EmailAuthResults;
  replyTo?: EmailParticipant;
  rawReplyTo?: string;
  to: EmailParticipant[];
  cc: EmailParticipant[];
  subject: string;
  dateIso: string;
  messageIdHeader?: string;
  inReplyTo?: string;
  references: string[];
  autoSubmitted?: string;
  precedence?: string;
  xAutoreply?: string;
}

export interface ParsedEmailMessage extends ParsedEmailHeaders {
  text: string;
  snippet: string;
  attachments: EmailAttachmentMetadata[];
}

function decodeRfc2047(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (full, _cs: string, enc: string, payload: string) => {
    try {
      if (enc.toUpperCase() === "B") return Buffer.from(payload, "base64").toString("utf8");
      const bytes: number[] = [];
      for (let i = 0; i < payload.length; i += 1) {
        if (payload[i] === "_") bytes.push(0x20);
        else if (payload[i] === "=" && /^[0-9a-fA-F]{2}$/.test(payload.slice(i + 1, i + 3))) {
          bytes.push(Number.parseInt(payload.slice(i + 1, i + 3), 16));
          i += 2;
        } else bytes.push(payload.charCodeAt(i));
      }
      return Buffer.from(bytes).toString("utf8");
    } catch { return full; }
  });
}

function parseHeadersMap(raw: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const line of raw.replace(/\r\n|\r/g, "\n").replace(/\n[ \t]+/g, " ").split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const list = map.get(key) ?? [];
    list.push(line.slice(colon + 1).trim());
    map.set(key, list);
  }
  return map;
}

function parseParticipants(raw?: string): EmailParticipant[] {
  if (!raw) return [];
  const entries: string[] = [];
  let cur = "";
  let inQ = false;
  let esc = false;
  for (const ch of raw) {
    if (inQ) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inQ = false;
    } else if (ch === '"') {
      inQ = true;
      cur += ch;
    } else if (ch === ",") {
      if (cur.trim()) entries.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) entries.push(cur.trim());
  return entries.map((e) => parseMailboxHeader(decodeRfc2047(e))).filter((p): p is EmailParticipant => p !== null).map(clampParticipant);
}

function decodeBody(raw: string, encoding: string): Buffer {
  const enc = encoding.trim().toLowerCase();
  if (enc === "base64") return Buffer.from(raw.replace(/\s+/g, ""), "base64");
  if (enc === "quoted-printable") {
    const joined = raw.replace(/=\r?\n/g, "");
    const bytes: number[] = [];
    for (let i = 0; i < joined.length; i += 1) {
      if (joined[i] === "=" && /^[0-9a-fA-F]{2}$/.test(joined.slice(i + 1, i + 3))) {
        bytes.push(Number.parseInt(joined.slice(i + 1, i + 3), 16));
        i += 2;
      } else bytes.push(joined.charCodeAt(i) & 0xff);
    }
    return Buffer.from(bytes);
  }
  return Buffer.from(raw, "utf8");
}

const headerParam = (header: string, key: string): string | undefined => {
  const m = header.match(new RegExp(`(?:;|^)\\s*${key}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i"));
  return (m?.[1] ?? m?.[2])?.trim();
};

function walkMimePart(
  rawPart: string,
  out: { plain: string[]; html: string[]; attachments: EmailAttachmentMetadata[]; partsSeen: number },
  depth: number,
): void {
  if (depth > MAX_MIME_DEPTH || out.partsSeen >= MAX_MIME_PARTS) return;
  out.partsSeen += 1;
  const normalized = rawPart.replace(/\r\n/g, "\n");
  const split = normalized.indexOf("\n\n");
  const headers = parseHeadersMap(split === -1 ? "" : normalized.slice(0, split));
  const body = split === -1 ? normalized : normalized.slice(split + 2);
  const ct = headers.get("content-type")?.[0] ?? "text/plain; charset=utf-8";
  const mimeType = ct.split(";", 1)[0]!.trim().toLowerCase();
  const disp = headers.get("content-disposition")?.[0] ?? "";
  const enc = headers.get("content-transfer-encoding")?.[0] ?? "7bit";

  if (mimeType.startsWith("multipart/")) {
    const boundary = headerParam(ct, "boundary");
    if (!boundary) return;
    for (const chunk of body.split(`--${boundary}`, MAX_MIME_PARTS + 2).slice(1)) {
      if (out.partsSeen >= MAX_MIME_PARTS) break;
      const trimmed = chunk.replace(/^\n/, "");
      if (trimmed.startsWith("--")) break;
      walkMimePart(trimmed.replace(/\n$/, ""), out, depth + 1);
    }
    return;
  }

  const filename = headerParam(disp, "filename") ?? headerParam(ct, "name");
  if (disp.toLowerCase().startsWith("attachment") || (filename && !mimeType.startsWith("text/"))) {
    if (out.attachments.length >= EMAIL_MAX_ATTACHMENTS) return;
    const decoded = decodeBody(body, enc);
    const sha256 = crypto.createHash("sha256").update(decoded).digest("hex");
    const safeFilename = sanitizeHeaderField(decodeRfc2047(filename || "attachment"), EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH) || "attachment";
    const safeContentType = sanitizeHeaderField(mimeType || "application/octet-stream", 128) || "application/octet-stream";
    out.attachments.push({
      id: `ematt_${sha256.slice(0, 16)}`,
      filename: safeFilename,
      contentType: safeContentType,
      size: decoded.byteLength,
      sha256,
    });
    return;
  }

  const text = decodeBody(body, enc).toString("utf8");
  if (mimeType === "text/plain") out.plain.push(stripInvisibleAndBidi(text));
  else if (mimeType === "text/html") out.html.push(text);
}

function stripRfc5322Comments(value: string): string | null {
  let out = "";
  let depth = 0;
  let inQuote = false;
  let inCommentQuote = false;
  let escaped = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (inQuote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuote = false;
      continue;
    }
    if (depth > 0) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (inCommentQuote) {
        if (ch === '"') inCommentQuote = false;
      } else if (ch === '"') inCommentQuote = true;
      else if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) out += " ";
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      out += ch;
    } else if (ch === "(") {
      depth = 1;
    } else if (ch === ")") {
      return null;
    } else {
      out += ch;
    }
  }
  return depth === 0 && !inQuote ? out : null;
}

function normalizeAuthDomain(raw?: string): string | undefined {
  if (!raw) return undefined;
  let clean = raw.trim().replace(/^"+|"+$/g, "").replace(/^<|>$/g, "").trim().toLowerCase();
  const at = clean.lastIndexOf("@");
  if (at >= 0) clean = clean.slice(at + 1);
  clean = clean.replace(/^\.+|\.+$/g, "");
  return clean || undefined;
}

function splitOutsideQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (inQuote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuote = false;
    } else if (ch === '"') {
      inQuote = true;
    } else if (ch === delimiter) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

const AUTH_PROP_KEY_RE = /^[a-z0-9_-]+\.[a-z0-9_-]+$/;

function scanAuthTokenEnd(text: string, start: number): number {
  let i = start;
  let inQuote = false;
  let escaped = false;
  while (i < text.length && (inQuote || !/\s/.test(text[i]!))) {
    const ch = text[i++]!;
    if (inQuote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuote = false;
    } else if (ch === '"') inQuote = true;
  }
  return i;
}

function parseAuthProps(rest: string): Map<string, string> {
  const props = new Map<string, string>();
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
    if (i >= rest.length) break;
    const keyStart = i;
    while (i < rest.length && /[a-z0-9_.-]/i.test(rest[i]!)) i += 1;
    const keyEnd = i;
    const key = rest.slice(keyStart, keyEnd).toLowerCase();
    while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
    if (!key || rest[i] !== "=") {
      i = scanAuthTokenEnd(rest, keyEnd);
      continue;
    }
    i += 1;
    while (i < rest.length && /\s/.test(rest[i]!)) i += 1;
    const valEnd = scanAuthTokenEnd(rest, i);
    const val = rest.slice(i, valEnd);
    i = valEnd;
    if (val && AUTH_PROP_KEY_RE.test(key) && !props.has(key)) props.set(key, val);
  }
  return props;
}

function parseAuthenticationResults(raw: string): EmailAuthResults | undefined {
  const stripped = stripRfc5322Comments(raw);
  if (stripped === null) return undefined;
  const parts = splitOutsideQuotes(stripped, ";");
  const rawAuthserv = parts[0]?.trim().split(/\s+/, 1)[0]?.replace(/^"+|"+$/g, "").trim().toLowerCase().replace(/\.+$/, "") ?? "";
  const authservId = rawAuthserv && !rawAuthserv.includes("@") ? rawAuthserv : undefined;
  const segments = parts.slice(1);
  const out: EmailAuthResults = { raw, ...(authservId ? { authservId } : {}), dkim: [], spf: [] };
  for (const seg of segments) {
    const clause = seg.trim();
    const head = /^([a-z0-9_-]+)(?:\/\d+)?\s*=\s*([a-z0-9_-]+)\b/i.exec(clause);
    if (!head) continue;
    const method = head[1]!.toLowerCase();
    const result = head[2]!.toLowerCase();
    const props = parseAuthProps(clause.slice(head[0].length));
    if (method === "dmarc" && (!out.dmarc || result === "fail")) {
      const headerFrom = normalizeAuthDomain(props.get("header.from"));
      out.dmarc = { result, ...(headerFrom ? { headerFrom } : {}) };
    } else if (method === "dkim") {
      const domain = normalizeAuthDomain(props.get("header.d")) ?? normalizeAuthDomain(props.get("header.i"));
      out.dkim.push({ result, ...(domain ? { domain } : {}) });
    } else if (method === "spf") {
      const domain = normalizeAuthDomain(props.get("smtp.mailfrom"));
      out.spf.push({ result, ...(domain ? { domain } : {}) });
    }
  }
  return out;
}

export function parseEmailHeaderBlock(rawHeaderBlock: string): ParsedEmailHeaders {
  const h = parseHeadersMap(rawHeaderBlock);
  const first = (k: string) => h.get(k)?.[0]?.trim();
  const fromHeaders = h.get("from") ?? [];
  const rawFrom = fromHeaders[0] ?? "";
  const duplicateFrom = fromHeaders.length > 1;
  const rawAuthResults = first("authentication-results");
  const hasAuthResultsHeader = rawAuthResults !== undefined;
  const authResult = hasAuthResultsHeader ? parseAuthenticationResults(rawAuthResults) : undefined;
  const rawReplyTo = h.get("reply-to")?.[0];
  const from = clampParticipant(parseMailboxHeader(decodeRfc2047(rawFrom)) ?? { address: "unknown@invalid.test" });
  const rawReplyParsed = rawReplyTo ? parseMailboxHeader(decodeRfc2047(rawReplyTo)) : null;
  const replyTo = rawReplyParsed ? clampParticipant(rawReplyParsed) : undefined;
  const subject = sanitizeHeaderField(decodeRfc2047(first("subject") ?? ""), EMAIL_SUBJECT_MAX_LENGTH);
  const dateMs = Date.parse(first("date") ?? "");
  const refsRaw = h.get("references")?.join(" ") ?? "";
  const rawMsgId = first("message-id");
  const rawInReplyTo = first("in-reply-to");
  const msgId = rawMsgId && isValidEmailMessageId(rawMsgId) ? rawMsgId : undefined;
  const inReplyTo = rawInReplyTo && isValidEmailMessageId(rawInReplyTo) ? rawInReplyTo : undefined;
  const validRefs = refsRaw ? refsRaw.split(/\s+/).filter((r) => isValidEmailMessageId(r)) : [];
  const references: string[] = [];
  let refsLen = 0;
  for (const ref of validRefs) {
    const nextLen = refsLen + (references.length ? 1 : 0) + ref.length;
    if (nextLen > EMAIL_REFERENCES_MAX_LENGTH) break;
    references.push(ref);
    refsLen = nextLen;
  }
  const autoSubmitted = first("auto-submitted");
  const precedence = first("precedence");
  const xAutoreply = first("x-autoreply");
  return {
    from,
    rawFrom,
    duplicateFrom,
    hasAuthResultsHeader,
    ...(authResult ? { authResult } : {}),
    ...(replyTo ? { replyTo } : {}),
    ...(rawReplyTo ? { rawReplyTo } : {}),
    to: parseParticipants(h.get("to")?.join(", ")),
    cc: parseParticipants(h.get("cc")?.join(", ")),
    subject,
    dateIso: Number.isFinite(dateMs) ? new Date(dateMs).toISOString() : new Date().toISOString(),
    ...(msgId ? { messageIdHeader: msgId } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    references,
    ...(autoSubmitted ? { autoSubmitted } : {}),
    ...(precedence ? { precedence } : {}),
    ...(xAutoreply ? { xAutoreply } : {}),
  };
}

export function parseRawEmail(raw: string): ParsedEmailMessage {
  const normalized = raw.replace(/\r\n/g, "\n");
  const split = normalized.indexOf("\n\n");
  const headers = parseEmailHeaderBlock(split === -1 ? normalized : normalized.slice(0, split));
  const out = { plain: [] as string[], html: [] as string[], attachments: [] as EmailAttachmentMetadata[], partsSeen: 0 };
  walkMimePart(raw, out, 0);
  const text = (
    out.plain.length
      ? out.plain.join("\n\n").trim()
      : out.html.length ? sanitizeHtmlToPlainText(out.html.join("\n"), EMAIL_BODY_MAX_LENGTH) : ""
  ).slice(0, EMAIL_BODY_MAX_LENGTH);
  return { ...headers, text, snippet: text.replace(/\s+/g, " ").trim().slice(0, EMAIL_SNIPPET_MAX_LENGTH), attachments: out.attachments };
}
