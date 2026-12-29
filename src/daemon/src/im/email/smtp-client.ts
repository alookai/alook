import crypto from "node:crypto";
import type { Duplex } from "node:stream";
import { normalizeStrictEmailAddress } from "@alook/shared";
import {
  BoundedSocketReader,
  GMAIL_SMTP_ENDPOINT,
  assertNoImapSmtpControlChars,
  connectHardcodedTls,
  dotStuffSmtpData,
  isValidMimeContentType,
  validateEmailHeaders,
} from "./email-protocol.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const SMTP_MAX_BUFFER_BYTES = 64 * 1024;

export interface SmtpTransportOverride { connect: () => Promise<Duplex>; }
export interface SmtpAttachmentInput { filename: string; contentType: string; data: Buffer; }
export interface SmtpSendInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: SmtpAttachmentInput[];
  includeBccHeader?: boolean;
}

function wrapBase64(buf: Buffer): string {
  const b64 = buf.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

function encodeRfc2047Word(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value) && value.length <= 75) return value;
  const bytes = Buffer.from(value, "utf8");
  const words: string[] = [];
  for (let off = 0; off < bytes.length;) {
    let end = Math.min(off + 36, bytes.length);
    while (end > off && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    if (end === off) end = Math.min(off + 36, bytes.length);
    words.push(`=?UTF-8?B?${bytes.subarray(off, end).toString("base64")}?=`);
    off = end;
  }
  return words.join("\r\n ");
}

function foldTokens(tokens: readonly string[], sep = " "): string {
  const lines: string[] = [];
  let cur = "";
  for (const tok of tokens) {
    if (cur && cur.length + sep.length + tok.length > 76) {
      lines.push(sep === ", " ? `${cur},` : cur);
      cur = tok;
    } else cur = cur ? `${cur}${sep}${tok}` : tok;
  }
  if (cur) lines.push(cur);
  return lines.join("\r\n ");
}

function encodeFilenameParam(filename: string): string {
  const safeAscii = filename.replace(/["\\]/g, "_");
  if (/^[\x20-\x7e]+$/.test(safeAscii) && safeAscii.length <= 60) return `filename="${safeAscii}"`;
  const fallback = `filename="${safeAscii.replace(/[^\x20-\x7e]/g, "_").slice(0, 48)}"`;
  const encoded = encodeURIComponent(filename).replace(/'/g, "%27");
  if (encoded.length <= 64) return `${fallback}; filename*=UTF-8''${encoded}`;
  const chunks: string[] = [];
  for (let i = 0; i < encoded.length;) {
    let end = Math.min(i + 56, encoded.length);
    if (end < encoded.length && encoded[end - 1] === "%") end -= 1;
    else if (end < encoded.length && end >= 2 && encoded[end - 2] === "%") end -= 2;
    if (end <= i) end = Math.min(i + 56, encoded.length);
    chunks.push(encoded.slice(i, end));
    i = end;
  }
  const cont = chunks.map((c, idx) => `filename*${idx}*=${idx === 0 ? "UTF-8''" : ""}${c}`).join(";\r\n ");
  return `${fallback};\r\n ${cont}`;
}

export function buildRfc5322Message(input: SmtpSendInput): { raw: string; messageId: string } {
  const from = normalizeStrictEmailAddress(input.from);
  if (!from) throw new Error("Invalid From address");
  const check = validateEmailHeaders({
    to: input.to,
    cc: input.cc,
    bcc: input.bcc,
    subject: input.subject,
    inReplyTo: input.inReplyTo,
    references: input.references,
    attachmentFilenames: input.attachments?.map((a) => a.filename),
  });
  if (!check.ok) throw new Error(check.error);
  for (const att of input.attachments ?? []) {
    if (!isValidMimeContentType(att.contentType)) throw new Error(`Invalid attachment Content-Type: ${att.contentType}`);
  }

  const messageId = `<alook.${Date.now()}.${crypto.randomBytes(8).toString("hex")}@${from.split("@")[1] ?? "alook.local"}>`;
  const headers: string[] = [
    `Date: ${new Date().toUTCString()}`,
    `From: <${from}>`,
    ...(input.to.length ? [`To: ${foldTokens(input.to, ", ")}`] : []),
    ...(input.cc?.length ? [`Cc: ${foldTokens(input.cc, ", ")}`] : []),
    ...(input.includeBccHeader && input.bcc?.length ? [`Bcc: ${foldTokens(input.bcc, ", ")}`] : []),
    `Subject: ${encodeRfc2047Word(input.subject)}`,
    `Message-ID: ${messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references?.length ? [`References: ${foldTokens(input.references)}`] : []),
    "MIME-Version: 1.0",
  ];

  const encodedText = wrapBase64(Buffer.from(input.text.replace(/\r\n|\r|\n/g, "\r\n"), "utf8"));
  const attachments = input.attachments ?? [];
  if (!attachments.length) {
    headers.push('Content-Type: text/plain; charset="utf-8"', "Content-Transfer-Encoding: base64");
    return { raw: `${headers.join("\r\n")}\r\n\r\n${encodedText}\r\n`, messageId };
  }

  const boundary = `----=_AlookPart_${crypto.randomBytes(12).toString("hex")}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${encodedText}`,
    ...attachments.map((att) =>
      `--${boundary}\r\nContent-Type: ${att.contentType.trim()}; name="${att.filename.replace(/[^\x20-\x7e]|["\\]/g, "_").slice(0, 60)}"\r\nContent-Disposition: attachment; ${encodeFilenameParam(att.filename)}\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrapBase64(att.data)}`),
    `--${boundary}--`,
  ];
  return { raw: `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}\r\n`, messageId };
}

export class GmailSmtpClient {
  private socket: Duplex | null = null;
  private reader: BoundedSocketReader | null = null;
  private abortListener: (() => void) | null = null;

  constructor(
    private readonly options?: {
      testTransport?: SmtpTransportOverride;
      timeoutMs?: number;
      signal?: AbortSignal;
      isWriteAlive?: () => boolean;
    },
  ) {}
  private get timeoutMs(): number { return this.options?.timeoutMs ?? DEFAULT_TIMEOUT_MS; }

  private isFenced(): boolean {
    return Boolean(
      this.options?.signal?.aborted
      || (this.options?.isWriteAlive && !this.options.isWriteAlive()),
    );
  }

  private assertAlive(): void {
    if (!this.isFenced()) return;
    try { this.socket?.destroy(); } catch { /* ignore */ }
    throw Object.assign(new Error("Email connector is stopped"), { code: "email_fenced" });
  }

  private detachAbort(): void {
    if (this.abortListener && this.options?.signal) {
      this.options.signal.removeEventListener("abort", this.abortListener);
    }
    this.abortListener = null;
  }

  private async readResponse(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.reader!.readLine(this.timeoutMs);
      lines.push(line);
      if (lines.length > 100) throw new Error("SMTP response exceeded line limit");
      const m = line.match(/^(\d{3})([ -])/);
      if (!m) throw new Error(`Malformed SMTP response: ${line}`);
      if (m[2] === " ") return { code: Number.parseInt(m[1]!, 10), lines };
    }
  }

  private async command(line: string, expected: number[]) {
    this.assertAlive();
    this.socket!.write(`${line}\r\n`);
    const res = await this.readResponse();
    if (!expected.includes(res.code)) {
      const err = new Error(`SMTP rejected command (${res.code})`) as Error & { code?: string };
      if (res.code === 535 || res.code === 534) err.code = "invalid_credentials";
      throw err;
    }
    return res;
  }

  async connectAndAuth(accountEmail: string, appPassword: string): Promise<void> {
    this.assertAlive();
    const email = normalizeStrictEmailAddress(accountEmail);
    if (!email) throw new Error("Invalid SMTP account email");
    assertNoImapSmtpControlChars("appPassword", appPassword);
    const socket = this.options?.testTransport
      ? await this.options.testTransport.connect()
      : await connectHardcodedTls(GMAIL_SMTP_ENDPOINT, this.timeoutMs);
    this.socket = socket;
    this.assertAlive();
    this.reader = new BoundedSocketReader(socket, {
      label: "SMTP",
      maxBufferBytes: SMTP_MAX_BUFFER_BYTES,
      maxLineBytes: SMTP_MAX_BUFFER_BYTES,
    });
    if (this.options?.signal) {
      this.abortListener = () => {
        try { this.socket?.destroy(new Error("Email send aborted")); } catch { /* ignore */ }
      };
      this.options.signal.addEventListener("abort", this.abortListener, { once: true });
    }
    const greeting = await this.readResponse();
    if (greeting.code !== 220) throw new Error(`Unexpected SMTP greeting (${greeting.code})`);
    await this.command("EHLO alook.local", [250]);
    await this.command(`AUTH PLAIN ${Buffer.from(`\0${email}\0${appPassword}`, "utf8").toString("base64")}`, [235]);
  }

  async verifyCredentials(accountEmail: string, appPassword: string): Promise<void> {
    try { await this.connectAndAuth(accountEmail, appPassword); } finally { await this.quit(); }
  }

  async sendMessage(accountEmail: string, appPassword: string, input: SmtpSendInput): Promise<{ messageId: string }> {
    const from = normalizeStrictEmailAddress(input.from);
    if (!from) throw new Error("Invalid From address");
    const recipients = [...new Set([...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])])];
    if (!recipients.length) throw new Error("At least one recipient is required");
    const { raw, messageId } = buildRfc5322Message({ ...input, includeBccHeader: false });
    const stuffed = dotStuffSmtpData(raw);
    try {
      await this.connectAndAuth(accountEmail, appPassword);
      await this.command(`MAIL FROM:<${from}>`, [250]);
      for (const rcpt of recipients) {
        const normalized = normalizeStrictEmailAddress(rcpt);
        if (!normalized) throw new Error(`Invalid recipient: ${rcpt}`);
        await this.command(`RCPT TO:<${normalized}>`, [250, 251]);
      }
      await this.command("DATA", [354]);
      this.assertAlive();
      this.socket!.write(stuffed.endsWith("\r\n") ? `${stuffed}.\r\n` : `${stuffed}\r\n.\r\n`);
      const res = await this.readResponse();
      if (res.code !== 250) throw new Error(`SMTP DATA failed (${res.code})`);
      return { messageId };
    } finally {
      await this.quit();
    }
  }

  async quit(): Promise<void> {
    this.detachAbort();
    if (!this.socket) return;
    try {
      if (!this.isFenced()) await this.command("QUIT", [221, 250]);
    } catch { /* ignore */ }
    finally {
      try { this.socket.destroy(); } catch { /* ignore */ }
      this.socket = null;
      this.reader = null;
    }
  }
}
