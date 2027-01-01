import type { Duplex } from "node:stream";
import { z } from "zod";
import type { ParsedEmailHeaders } from "./mime-parser.js";
import {
  EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH,
  EMAIL_CONNECT_ERROR_MESSAGES,
  EMAIL_HEADER_VALUE_MAX_LENGTH,
  EMAIL_REFERENCES_MAX_LENGTH,
  containsForbiddenHeaderChars,
  getEmailConnectErrorMessage,
  normalizeStrictEmailAddress,
  type EmailAuthType,
} from "@alook/shared";
import {
  connectTlsWithSystemProxy,
  type ConnectTlsOptions,
  type HardcodedTlsEndpoint,
} from "./proxy-tunnel.js";

export const GMAIL_IMAP_ENDPOINT = { host: "imap.gmail.com", port: 993, tls: true, rejectUnauthorized: true } as const;
export const GMAIL_SMTP_ENDPOINT = { host: "smtp.gmail.com", port: 465, tls: true, rejectUnauthorized: true } as const;
export const GMAIL_DRAFTS_MAILBOX = "[Gmail]/Drafts" as const;

export type EmailHeaderFieldName = "To" | "Cc" | "Bcc" | "Subject" | "In-Reply-To" | "References" | "Attachment-Filename";

const CTRL_RE = /[\x00-\x1f\x7f]/;
const MIME_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const MSG_ID_RE = /^<[^\s<>@]+@[^\s<>@]+>$/;

export const isValidMimeContentType = (value: string): boolean => MIME_TYPE_RE.test(value.trim());
export const isValidEmailMessageId = (value: string): boolean => MSG_ID_RE.test(value.trim());

export const createEmailFencedError = (): Error & { code: "email_fenced" } =>
  Object.assign(new Error("Email connector is stopped"), { code: "email_fenced" as const });

export class EmailSocketFence {
  private abortListener: (() => void) | null = null;
  constructor(private readonly signal?: AbortSignal, private readonly isWriteAlive?: () => boolean) {}
  isFenced(): boolean {
    return Boolean(this.signal?.aborted || (this.isWriteAlive && !this.isWriteAlive()));
  }
  assertAlive(socket?: Duplex | null): void {
    if (!this.isFenced()) return;
    try { socket?.destroy(); } catch { /* ignore */ }
    throw createEmailFencedError();
  }
  attach(socket: Duplex, abortMessage = "Email operation aborted"): void {
    this.detach();
    if (!this.signal) return;
    this.abortListener = () => {
      try { socket.destroy(new Error(abortMessage)); } catch { /* ignore */ }
    };
    this.signal.addEventListener("abort", this.abortListener, { once: true });
  }
  detach(): void {
    if (this.abortListener && this.signal) this.signal.removeEventListener("abort", this.abortListener);
    this.abortListener = null;
  }
}

export class BoundedSocketReader {
  private readonly chunks: Buffer[] = [];
  private buffered = 0;
  private closed = false;
  private err: Error | null = null;
  private waiters: Array<() => void> = [];
  private readonly label: string;
  private readonly maxLineBytes: number;
  private readonly maxLiteralBytes: number;

  constructor(
    socket: Duplex,
    opts: { label: string; maxBufferBytes: number; maxLineBytes: number; maxLiteralBytes?: number },
  ) {
    this.label = opts.label;
    this.maxLineBytes = opts.maxLineBytes;
    this.maxLiteralBytes = opts.maxLiteralBytes ?? opts.maxBufferBytes;
    socket.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (this.buffered + buf.length > opts.maxBufferBytes) {
        this.err = new Error(`${this.label} response exceeded maximum buffer size`);
        socket.destroy(this.err);
        this.wake();
        return;
      }
      this.chunks.push(buf);
      this.buffered += buf.length;
      this.wake();
    });
    socket.on("error", (e) => { this.err = e; this.wake(); });
    socket.on("close", () => { this.closed = true; this.wake(); });
    socket.on("end", () => { this.closed = true; this.wake(); });
  }

  private wake(): void {
    for (const fn of this.waiters.splice(0)) fn();
  }

  private wait(timeoutMs: number): Promise<void> {
    if (this.err) return Promise.reject(this.err);
    if (this.closed) return Promise.reject(new Error(`${this.label} connection closed unexpectedly`));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.label} read timeout`)), timeoutMs);
      this.waiters.push(() => {
        clearTimeout(timer);
        if (this.err) reject(this.err);
        else resolve();
      });
    });
  }

  private consume(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const head = this.chunks[0]!;
      const take = Math.min(head.length, n - off);
      head.copy(out, off, 0, take);
      off += take;
      this.buffered -= take;
      if (take === head.length) this.chunks.shift();
      else this.chunks[0] = head.subarray(take);
    }
    return out;
  }

  private findCrlf(): number {
    let seen = 0;
    let prevCr = false;
    for (const c of this.chunks) {
      for (let i = 0; i < c.length; i += 1) {
        if (prevCr && c[i] === 0x0a) return seen + i - 1;
        prevCr = c[i] === 0x0d;
      }
      seen += c.length;
      if (seen > this.maxLineBytes) throw new Error(`${this.label} line exceeded ${this.maxLineBytes} bytes`);
    }
    return -1;
  }

  async readLine(timeoutMs: number): Promise<string> {
    while (true) {
      const idx = this.findCrlf();
      if (idx !== -1) {
        if (idx > this.maxLineBytes) throw new Error(`${this.label} line exceeded ${this.maxLineBytes} bytes`);
        const line = this.consume(idx).toString("utf8");
        this.consume(2);
        return line;
      }
      if (this.buffered > this.maxLineBytes) throw new Error(`${this.label} line exceeded ${this.maxLineBytes} bytes`);
      await this.wait(timeoutMs);
    }
  }

  async readExact(len: number, timeoutMs: number): Promise<Buffer> {
    if (len > this.maxLiteralBytes) throw new Error(`${this.label} literal ${len} exceeds ${this.maxLiteralBytes} bytes`);
    while (this.buffered < len) await this.wait(timeoutMs);
    return this.consume(len);
  }
}

export function connectHardcodedTls(
  endpoint: HardcodedTlsEndpoint,
  timeoutMs: number,
  options?: ConnectTlsOptions,
): Promise<Duplex> {
  return connectTlsWithSystemProxy(endpoint, timeoutMs, options);
}

export function assertNoImapSmtpControlChars(field: string, value: string): string {
  if (typeof value !== "string" || CTRL_RE.test(value)) {
    throw new Error(`${field} must not contain CR, LF, NUL, or control characters`);
  }
  return value;
}

export function formatImapLiteral(value: string): string {
  if (value.includes("\0")) throw new Error("IMAP literal must not contain NUL bytes");
  return `{${Buffer.byteLength(value, "utf8")}}\r\n${value}`;
}

export function encodeImapModifiedUtf7(mailbox: string): string {
  assertNoImapSmtpControlChars("mailbox", mailbox);
  let out = "";
  let nonAscii = "";
  const flush = () => {
    if (!nonAscii) return;
    const buf = Buffer.alloc(nonAscii.length * 2);
    for (let i = 0; i < nonAscii.length; i += 1) buf.writeUInt16BE(nonAscii.charCodeAt(i), i * 2);
    out += `&${buf.toString("base64").replace(/=+$/, "").replace(/\//g, ",")}-`;
    nonAscii = "";
  };
  for (let i = 0; i < mailbox.length; i += 1) {
    const code = mailbox.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      flush();
      out += mailbox[i] === "&" ? "&-" : mailbox[i];
    } else nonAscii += mailbox[i];
  }
  flush();
  return out;
}

export function dotStuffSmtpData(rawMessage: string): string {
  if (rawMessage.includes("\0")) throw new Error("SMTP message data must not contain NUL bytes");
  return rawMessage.replace(/\r\n|\r|\n/g, "\r\n").split("\r\n").map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n");
}

function unquoteDisplayName(raw: string): string | null {
  if (!raw) return "";
  if (!raw.startsWith('"')) return /[<>"]/.test(raw) ? null : raw.trim();
  if (raw.length < 2 || !raw.endsWith('"')) return null;
  let out = "";
  let esc = false;
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (esc) {
      out += ch;
      esc = false;
    } else if (ch === "\\") esc = true;
    else if (ch === '"') return null;
    else out += ch;
  }
  return esc ? null : out.trim();
}

export function parseMailboxHeader(raw: string): { address: string; name?: string } | null {
  if (typeof raw !== "string" || containsForbiddenHeaderChars(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (!trimmed.includes("<") && !trimmed.includes(">")) {
    const bare = normalizeStrictEmailAddress(trimmed);
    return bare ? { address: bare } : null;
  }
  let inQ = false;
  let esc = false;
  let lt = -1;
  let gt = -1;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inQ) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inQ = false;
      continue;
    }
    if (ch === '"') {
      if (lt !== -1) return null;
      inQ = true;
    } else if (ch === "," || ch === ";") return null;
    else if (ch === "<") {
      if (lt !== -1) return null;
      lt = i;
    } else if (ch === ">") {
      if (lt === -1 || gt !== -1) return null;
      gt = i;
    } else if (gt !== -1 && ch !== " " && ch !== "\t") return null;
  }
  if (inQ || lt === -1 || gt === -1) return null;
  const rawAddr = trimmed.slice(lt + 1, gt);
  const address = rawAddr === rawAddr.trim() ? normalizeStrictEmailAddress(rawAddr) : null;
  if (!address) return null;
  const name = unquoteDisplayName(trimmed.slice(0, lt).trim());
  if (name === null || /[<>]/.test(name)) return null;
  if (name.includes("@") && normalizeStrictEmailAddress(name) !== address) return null;
  return name ? { address, name } : { address };
}

export const extractStrictAddrSpec = (raw: string): string | null => parseMailboxHeader(raw)?.address ?? null;

export function isEmailSenderAllowed(rawSender: string, allowedSenders: readonly string[]): boolean {
  const addr = extractStrictAddrSpec(rawSender);
  return Boolean(addr && allowedSenders.some((a) => normalizeStrictEmailAddress(a) === addr));
}

function validateEmailHeaderValue(
  field: EmailHeaderFieldName,
  value: string,
): { ok: true; value: string } | { ok: false; field: EmailHeaderFieldName; error: string } {
  if (typeof value !== "string" || containsForbiddenHeaderChars(value)) {
    return { ok: false, field, error: `${field} must not contain CR, LF, NUL, or control characters` };
  }
  if (field === "To" || field === "Cc" || field === "Bcc") {
    const normalized = normalizeStrictEmailAddress(value);
    return normalized ? { ok: true, value: normalized } : { ok: false, field, error: `${field} must be a valid email address` };
  }
  if (field === "In-Reply-To" || field === "References") {
    if (CTRL_RE.test(value)) return { ok: false, field, error: `${field} must not contain control characters or tabs` };
    const tokens = value.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || !tokens.every((t) => MSG_ID_RE.test(t))) {
      return { ok: false, field, error: `${field} must contain valid Message-ID values` };
    }
  }
  const max = field === "References" ? EMAIL_REFERENCES_MAX_LENGTH : field === "Attachment-Filename" ? EMAIL_ATTACHMENT_FILENAME_MAX_LENGTH : EMAIL_HEADER_VALUE_MAX_LENGTH;
  if (value.length > max) return { ok: false, field, error: `${field} exceeds maximum length of ${max}` };
  if (field === "Attachment-Filename" && !value.trim()) return { ok: false, field, error: "Attachment-Filename must not be empty" };
  return { ok: true, value };
}

export function validateEmailHeaders(headers: {
  to?: readonly string[];
  cc?: readonly string[];
  bcc?: readonly string[];
  subject?: string;
  inReplyTo?: string;
  references?: string | readonly string[];
  attachmentFilenames?: readonly string[];
}): { ok: true } | { ok: false; field: EmailHeaderFieldName; error: string } {
  const checks: Array<[EmailHeaderFieldName, readonly string[]]> = [
    ["To", headers.to ?? []],
    ["Cc", headers.cc ?? []],
    ["Bcc", headers.bcc ?? []],
    ["Subject", headers.subject !== undefined ? [headers.subject] : []],
    ["In-Reply-To", headers.inReplyTo !== undefined ? [headers.inReplyTo] : []],
    ["References", headers.references !== undefined ? (Array.isArray(headers.references) ? headers.references : [headers.references]) : []],
    ["Attachment-Filename", headers.attachmentFilenames ?? []],
  ];
  if (headers.references !== undefined) {
    const joined = Array.isArray(headers.references) ? headers.references.join(" ") : headers.references;
    if (joined.length > EMAIL_REFERENCES_MAX_LENGTH) {
      return { ok: false, field: "References", error: `References exceeds maximum length of ${EMAIL_REFERENCES_MAX_LENGTH}` };
    }
  }
  for (const [field, values] of checks) {
    for (const v of values) {
      const r = validateEmailHeaderValue(field, v);
      if (!r.ok) return r;
    }
  }
  return { ok: true };
}

export const EmailImapSyncCursorSchema = z.strictObject({
  uidValidity: z.number().int().positive(),
  lastUid: z.number().int().nonnegative(),
  updatedAt: z.iso.datetime().optional(),
});
export type EmailImapSyncCursor = z.infer<typeof EmailImapSyncCursorSchema>;

export function reconcileImapCursor(
  saved: EmailImapSyncCursor | null,
  currentUidValidity: number,
  latestUid: number,
  nowIso?: string,
): { cursor: EmailImapSyncCursor; reanchored: boolean; reason: "initial_sync" | "uidvalidity_changed" | "preserved" } {
  if (!Number.isSafeInteger(currentUidValidity) || currentUidValidity <= 0) throw new Error("currentUidValidity must be a positive safe integer");
  if (!Number.isSafeInteger(latestUid) || latestUid < 0) throw new Error("latestUid must be a non-negative safe integer");
  if (saved === null || saved.uidValidity !== currentUidValidity) {
    return {
      cursor: { uidValidity: currentUidValidity, lastUid: latestUid, ...(nowIso ? { updatedAt: nowIso } : {}) },
      reanchored: true,
      reason: saved === null ? "initial_sync" : "uidvalidity_changed",
    };
  }
  return {
    cursor: { uidValidity: saved.uidValidity, lastUid: saved.lastUid, ...(saved.updatedAt ? { updatedAt: saved.updatedAt } : {}) },
    reanchored: false,
    reason: "preserved",
  };
}

const NETWORK_ERRNO_CODES = new Set([
  "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
]);
const TLS_ERR_CODE_RE = new RegExp(
  "^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY_|DEPTH_ZERO_SELF_SIGNED|SELF_SIGNED_CERT|HOSTNAME_MISMATCH)",
  "i",
);

export function sanitizeEmailTransportError(
  err: unknown, fallback = "Email operation failed", authType?: EmailAuthType,
): string {
  const rawCode = (err as { code?: unknown } | null)?.code;
  const code = typeof rawCode === "string" ? rawCode : "";
  const upper = code.toUpperCase();
  if (code === "token_expired") return EMAIL_CONNECT_ERROR_MESSAGES.token_expired;
  if (code === "invalid_credentials") return getEmailConnectErrorMessage("invalid_credentials", authType);
  if (code === "timeout" || upper === "ETIMEDOUT" || upper === "ESOCKETTIMEDOUT") {
    return getEmailConnectErrorMessage("timeout", authType);
  }
  if (code === "proxy_error") {
    return authType === "oauth"
      ? "Couldn't connect to Gmail over HTTPS through your system proxy. Check your proxy or VPN settings."
      : "Couldn't connect to Gmail through your system proxy (ports 993/465). Check your proxy or VPN settings.";
  }
  const msg = err instanceof Error ? err.message.toLowerCase() : "";
  if (msg.includes("535") || msg.includes("authenticationfailed") || msg.includes("invalid credentials")) {
    return getEmailConnectErrorMessage("invalid_credentials", authType);
  }
  if (msg.includes("timeout") || msg.includes("timed out")) {
    return getEmailConnectErrorMessage("timeout", authType);
  }
  if (NETWORK_ERRNO_CODES.has(upper) || TLS_ERR_CODE_RE.test(upper)) {
    return getEmailConnectErrorMessage("connection_failed", authType);
  }
  return fallback;
}

export function isAutoOrLoopMessage(
  parsed: ParsedEmailHeaders,
  hasSentMessageId: (messageId: string) => boolean,
): boolean {
  const from = parsed.from.address.toLowerCase();
  return (
    /^(?:mailer-daemon|postmaster|noreply|no-reply)@/i.test(from)
    || Boolean(
      parsed.messageIdHeader
      && (/^<alook\./i.test(parsed.messageIdHeader) || hasSentMessageId(parsed.messageIdHeader)),
    )
    || Boolean(parsed.autoSubmitted && parsed.autoSubmitted.toLowerCase() !== "no")
    || Boolean(parsed.precedence && /^(?:bulk|list|junk|auto_reply)$/i.test(parsed.precedence))
    || Boolean(parsed.xAutoreply && parsed.xAutoreply.toLowerCase() !== "no")
  );
}

const AUTHSERV_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

function isGoogleAuthservId(authservId?: string): boolean {
  return Boolean(
    authservId
    && AUTHSERV_HOST_RE.test(authservId)
    && (authservId === "google.com" || authservId.endsWith(".google.com")),
  );
}

export function isAuthenticatedAllowedSender(
  parsed: ParsedEmailHeaders,
  allowedSenders: readonly string[],
  ownAccountEmail?: string | null,
): boolean {
  if (parsed.duplicateFrom) return false;
  if (!isEmailSenderAllowed(parsed.rawFrom, allowedSenders)) return false;
  const fromAddress = parsed.from.address.toLowerCase();
  const normalizedOwn = ownAccountEmail?.trim().toLowerCase() ?? "";
  if (!parsed.hasAuthResultsHeader && normalizedOwn && fromAddress === normalizedOwn) return true;
  const fromDomain = fromAddress.split("@")[1] ?? "";
  const auth = parsed.authResult;
  if (!fromDomain || !auth || !isGoogleAuthservId(auth.authservId)) return false;
  if (auth.dmarc) {
    if (auth.dmarc.result === "fail") return false;
    if (auth.dmarc.result === "pass" && auth.dmarc.headerFrom === fromDomain) return true;
  }
  if (auth.dkim.some((entry) => entry.result === "pass" && entry.domain === fromDomain)) return true;
  if (auth.spf.some((entry) => entry.result === "pass" && entry.domain === fromDomain)) return true;
  return false;
}
