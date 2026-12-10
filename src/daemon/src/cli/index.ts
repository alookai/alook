#!/usr/bin/env node
import { MEMORY_COMMIT_MAX_BYTES, validateMemoryCommit } from "../memory/commit.js";
import type {
  LocalPagePreviewOptions,
  LocalPagePreviewResult,
} from "./page-local-preview.js";
import { withTransientMutationRetry } from "./transient-mutation-retry.js";
import { silentCommand } from "./command-helpers.js";
import { registerPlatformCommands } from "./platform.js";
import { registerScheduleCommands } from "./schedule.js";
import { registerUseCommands } from "./use.js";
/**
 * `alook` — the agent-facing CLI.
 *
 * Built on commander; each subcommand is registered once and `-h` is auto-generated.
 *
 * OUTPUT CONTRACT (mandatory for EVERY agent-facing command): exactly one JSON
 * object on stdout, shape `{ success?, error?, hint? }`:
 *   - `success` carries the command's structured result;
 *   - `error` is a human-readable failure message (mutually exclusive with success);
 *   - `hint` is an optional "what to do next" recovery hint, surfaced when a
 *     rejected command carries one (e.g. `server join`'s owner-mismatch);
 *   - NULL fields are OMITTED, never printed (no wasted tokens).
 * There is no meaningful exit code — the process exits 0 and the JSON envelope is
 * the sole result channel.
 */
import { Command, CommanderError } from "commander";
import { registerPiiCommands } from "./pii.js";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { ServerApi, AckFailure, NotificationSettingCliLevel } from "../server/contract.js";
import { DM_SERVER, formatCanonicalMessageRef, formatRef, parseFullMessageRef, parseRef } from "../server/contract.js";
import { proxyServerApiFromEnv } from "./proxy-server-api.js";
import type { DaemonInfo } from "./daemon-start.js";
import { parseInviteToken } from "@alook/shared/lib/invite-link";
import { parseNameAndTag } from "@alook/shared/lib/discriminator";
import { MAX_PROFILE_ABOUT_LENGTH } from "@alook/shared/constants/community";
import { nowLocalISO } from "../util/local-time.js";
import { formatAgentMessages } from "../util/agent-message.js";
import { MESSAGE_SEND_STDIN_POLICY } from "../drivers/system-prompt.js";
import { normalizeAckBeaconId } from "../credentials/inbox-ack-beacon-store.js";
import { buildAckCursorsForMessages } from "../manager/unread-delivery.js";
import { checkSupportedNodeVersion } from "./node-version.js";

/** The mandatory output envelope. Null/undefined fields are stripped on print. */
interface Envelope {
  success?: unknown;
  error?: string;
  hint?: string;
  /** Stable machine code carried up from an upstream error body (e.g.
   *  `already_friends`, `blocked`). Present only on the error envelope. */
  code?: string;
  platformDetails?: Record<string, unknown>;
}

/** A command failure with a human-readable message destined for `error`. */
class CliError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}

function printEnvelope(env: Envelope): void {
  const out: Record<string, unknown> = {};
  if (env.success !== undefined && env.success !== null) out.success = env.success;
  if (env.error !== undefined && env.error !== null) out.error = env.error;
  if (env.code !== undefined && env.code !== null) out.code = env.code;
  if (env.hint !== undefined && env.hint !== null) out.hint = env.hint;
  if (env.platformDetails) Object.assign(out, env.platformDetails);
  process.stdout.write(JSON.stringify(out) + "\n");
}

function relTime(ms: number | null, nowMs: number): string {
  if (ms == null) return "—";
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (s < 60) return `just now (${s}s)`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.round(m / 60)}h ago`;
}

/**
 * Render `daemon list` as a human table (C2/C3). Columns: ID (pass to `daemon
 * stop <id>`), AGENTS (`running/total` — how many manager-owned sessions are
 * live vs total bots bound to the machine), LAST ACTIVE, PID, STATE. Data is
 * per-daemon since C0 (each row reads its own daemon's status.json), so no
 * multi-daemon caveat.
 * NO machine key / hash prefix (credential stays out of human view, red line 2).
 */
export function renderDaemonList(daemons: DaemonInfo[], nowMs: number = Date.now()): string {
  if (daemons.length === 0) return "No daemons running on this machine.";
  const header = ["ID", "AGENTS", "LAST ACTIVE", "PID", "STATE"];
  const rows = daemons.map((d) => [
    d.id,
    // `running/total`: e.g. "2/8" = 2 live, 8 bound. "—" if no snapshot.
    d.agents == null ? "—" : `${d.running ?? 0}/${d.agents}`,
    relTime(d.lastActiveMs, nowMs),
    String(d.pid),
    d.alive ? "● running" : "○ dead",
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const fmt = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  return [fmt(header), ...rows.map(fmt)].join("\n");
}

let injectedApi: ServerApi | null = null;
export function setApiForTesting(api: ServerApi | null): void {
  injectedApi = api;
}
function getApi(): ServerApi {
  if (injectedApi) return injectedApi;
  const fromEnv = proxyServerApiFromEnv();
  if (fromEnv) return fromEnv;
  throw new CliError("no ServerApi available — ALOOK_PROXY_URL + ALOOK_PROXY_TOKEN_FILE must be set");
}

function agentId(opts: Record<string, unknown>): string {
  const id = (opts.agent as string) || process.env.ALOOK_AGENT_ID || process.env.ALOOK_ID;
  if (!id) throw new CliError("agent identity required — pass --agent <id> or set ALOOK_AGENT_ID");
  return id;
}

const TEXT_ESCAPE_MAP: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\" };

/**
 * Decode the standard backslash escapes an agent types into `--text`
 * (`\n`→newline, `\t`→tab, `\r`→CR, `\\`→one backslash). Single left-to-right
 * pass via one regex so `\\` is consumed as a unit BEFORE its following char —
 * sequential `.replace` calls would turn `\\n` (an escaped backslash + n) into
 * a newline, which is wrong. Unknown escapes (`\q`) and a trailing lone `\`
 * pass through unchanged (backslash kept) — conservative, never drops data.
 * Only applied to `--text`; `--file` content stays byte-literal.
 */
export function decodeTextEscapes(s: string): string {
  return s.replace(/\\(.)/g, (m, c: string) => TEXT_ESCAPE_MAP[c] ?? m);
}

export interface CliInputStream extends AsyncIterable<string | Uint8Array> {
  isTTY?: boolean;
}

export interface CliIo {
  stdin?: CliInputStream;
}

/**
 * Read a free-form UTF-8 value without putting it in argv. `--stdin` is always
 * explicit so an omitted body can never hang waiting for an interactive
 * terminal. Both sources are byte-literal: validation may inspect `trim()`,
 * but the value returned to the caller is never decoded, trimmed, or rewritten.
 */
async function readLiteralInput(args: {
  command: string;
  stdinSelected: boolean;
  stdin?: CliInputStream;
  filePath?: string;
  fileOption?: string;
  maxBytes?: number;
  strictUtf8?: boolean;
}): Promise<string | undefined> {
  const { command, stdinSelected, stdin, filePath, fileOption } = args;
  if (stdinSelected && filePath !== undefined) {
    throw new CliError(`${command}: --stdin and ${fileOption} are mutually exclusive`);
  }

  if (stdinSelected) {
    if (!stdin) throw new CliError(`${command}: stdin is unavailable`);
    if (stdin.isTTY === true) {
      const suffix = fileOption ? `; use ${fileOption} in an interactive terminal` : "";
      throw new CliError(`${command}: --stdin requires piped input${suffix}`);
    }
    try {
      const chunks: Buffer[] = [];
      let byteCount = 0;
      for await (const chunk of stdin) {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
        byteCount += bytes.byteLength;
        if (args.maxBytes !== undefined && byteCount > args.maxBytes) throw new CliError(`${command}: input exceeds ${args.maxBytes} UTF-8 bytes`);
        chunks.push(bytes);
      }
      const raw = Buffer.concat(chunks);
      if (args.strictUtf8) {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(raw);
        } catch {
          throw new CliError(`${command}: --stdin must be valid UTF-8 JSON`);
        }
      }
      return raw.toString("utf8");
    } catch (err) {
      if (err instanceof CliError) throw err;
      throw new CliError(`${command}: cannot read stdin: ${(err as Error).message}`);
    }
  }

  if (filePath !== undefined) {
    const fs = await import("fs/promises");
    try {
      if (args.maxBytes !== undefined && (await fs.stat(filePath)).size > args.maxBytes) throw new CliError(`${command}: input exceeds ${args.maxBytes} UTF-8 bytes`);
      return await fs.readFile(filePath, "utf8");
    } catch (err) {
      throw new CliError(`${command}: cannot read file: ${(err as Error).message}`);
    }
  }

  return undefined;
}

const MALFORMED_ALOOK_HEREDOC_TAIL =
  /(^|\r?\n)(?:["']ALOOK_MESSAGE_[A-Z0-9_]+["']?|ALOOK_MESSAGE_[A-Z0-9_]+["'])(?:\r?\n)?$/;

function stripMalformedAlookHeredocTail(input: string): string {
  return input.replace(MALFORMED_ALOOK_HEREDOC_TAIL, "$1");
}

const CLIENT_MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const CLIENT_MAX_MESSAGE_BODY_BYTES = 1024;
// The agent tool stops waiting after 10 seconds. Do not start an acknowledgement
// once the pull has consumed the first nine, leaving the normal ack/output path
// one second of headroom at that outer boundary.
const INBOX_PULL_OUTPUT_DEADLINE_MS = 9_000;

function contentTypeFromFilename(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  switch (ext) {
    case "png": return "image/png";
    case "jpg": case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "svg": return "image/svg+xml";
    case "pdf": return "application/pdf";
    case "html": case "htm": return "text/html";
    case "txt": case "md": case "log": return "text/plain";
    case "json": return "application/json";
    case "zip": return "application/zip";
    default: return "application/octet-stream";
  }
}

/**
 * Send with a bounded, same-nonce internal retry (mutation-idempotency plan,
 * ② CLI). The `nonce` is generated ONCE by the caller and reused across every
 * attempt, so a "committed-but-response-lost" send is absorbed here — the
 * server dedupes on (author, nonce) and returns the canonical message — instead
 * of surfacing as an error the agent would naively re-run (creating a
 * duplicate). Only transient TRANSPORT errors are retried; business outcomes
 * (blocked return / thrown 4xx) pass straight through. Bounded so a genuinely
 * down gateway can't hang the agent: after the attempts are spent we throw the
 * real error. A lost response can still hide a committed send; a fresh nonce
 * would not preserve the same-send deduplication.
 */
async function sendWithRetry(
  api: ServerApi,
  req: Parameters<ServerApi["send"]>[0],
): Promise<Awaited<ReturnType<ServerApi["send"]>>> {
  return withTransientMutationRetry(() => api.send(req));
}

function parseReplySeqOption(command: string, replyFlag: unknown, targetChannel?: string): number | undefined {
  if (replyFlag === undefined || replyFlag === "") return undefined;
  const raw = String(replyFlag).trim();
  if (raw.startsWith("/")) {
    const parsed = parseFullMessageRef(raw);
    if (!parsed) {
      throw new CliError(`${command}: --reply must be a message seq like "#37" or a msg_ref in --target`);
    }
    if (targetChannel !== undefined && parsed.channelRef !== targetChannel) {
      throw new CliError(`${command}: --reply ref "${raw}" belongs to ${parsed.channelRef}, not --target ${targetChannel}`);
    }
    return parsed.seq;
  }
  const stripped = raw.startsWith("#") ? raw.slice(1) : raw;
  const n = Number(stripped);
  if (!/^\d+$/.test(stripped) || !Number.isInteger(n) || n < 1) {
    throw new CliError(`${command}: --reply must be a message seq like "#37" or a msg_ref in --target`);
  }
  return n;
}

async function dispatchSend(
  api: ServerApi,
  channel: string,
  req: Parameters<ServerApi["send"]>[0],
): Promise<unknown> {
  let res: Awaited<ReturnType<ServerApi["send"]>>;
  try {
    res = await sendWithRetry(api, req);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "duplicate_message") {
      (err as Error & { hint?: string }).hint = "If this message really needs to be sent, retry with --force. This only bypasses duplicate detection; channel alignment is still required.";
    }
    throw err;
  }
  if (res.state === "blocked") {
    const pullCmd = req.ack ? `alook inbox pull --ack ${req.ack}` : "alook inbox pull";
    throw new CliError(
      `channel not aligned: ${res.unreadCount} unread message(s) in ${channel} (latest ${formatCanonicalMessageRef(channel, res.latestSeq)}). ` +
        `Run \`${pullCmd}\` and READ the new messages before deciding whether to resend, ` +
        `adjust, or skip your message.`,
    );
  }
  const sent = `${res.message.channel}${res.message.seq}`;
  const pii = { ...(res.pii?.triggeredFilters.length ? { pii: res.pii } : {}), ...(res.message.content.pages?.length ? { pages: res.message.content.pages } : {}) };
  return { sent, ...pii };
}

export type LocalPageCoverCapturer = (directory: string, options?: LocalPagePreviewOptions) => Promise<LocalPagePreviewResult>;

let localPageCoverCapturerOverride: LocalPageCoverCapturer | null = null;

export function setLocalPageCoverCapturerForTesting(fn: LocalPageCoverCapturer | null): void {
  localPageCoverCapturerOverride = fn;
}

async function uploadDocFile(api: ServerApi, agent: string, filePath: string, options: { title?: string } = {}) {
  const { readFile } = await import("node:fs/promises");
  const { basename } = await import("node:path");
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const bytes = new Uint8Array(await readFile(filePath));
  if (bytes.byteLength === 0) {
    throw new CliError("page upload: Markdown file is empty");
  }
  if (bytes.byteLength > ALOOK_DOC_MAX_BYTES) {
    throw new CliError("page upload: Markdown file exceeds 512 KiB limit");
  }
  const filename = basename(filePath).toLowerCase().endsWith(".md") ? basename(filePath) : `${basename(filePath)}.md`;
  const uploaded = await api.attachmentUpload({
    agentId: agent,
    file: { data: bytes, filename, contentType: "text/markdown" },
  });
  const title = options.title?.trim() || undefined;
  return withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    type: "docs",
    ...(title ? { title } : {}),
  }));
}

async function readMarkdownInput(opts: { file?: string; stdin?: boolean }, stdin: CliInputStream, commandName: string): Promise<string> {
  const { ALOOK_DOC_MAX_BYTES } = await import("@alook/shared");
  const filePath = typeof opts.file === "string" && opts.file.trim().length > 0 ? opts.file : undefined;
  const stdinSelected = Boolean(opts.stdin);
  if (Boolean(filePath) === stdinSelected) {
    throw new CliError(`${commandName}: pass exactly one of --file <path.md> or --stdin`);
  }
  const value = await readLiteralInput({
    command: commandName,
    stdinSelected,
    stdin,
    filePath,
    fileOption: "--file",
    maxBytes: ALOOK_DOC_MAX_BYTES,
  });
  return value ?? "";
}

async function uploadPageDirectory(api: ServerApi, agent: string, directory: string, options: { coverFile?: string; title?: string } = {}) {
  const { preparePageDirectory } = await import("./page-directory.js");
  const prepared = await preparePageDirectory(directory);
  const cover = options.coverFile !== undefined
    ? await (await import("./page-cover.js")).preparePageCover(options.coverFile)
    : await (localPageCoverCapturerOverride ?? (await import("./page-local-preview.js")).captureLocalPagePreview)(directory);
  const uploaded = await api.attachmentUpload({ agentId: agent, file: { data: prepared.bytes, filename: "page.zip", contentType: "application/zip" } });
  const title = options.title?.trim() || undefined;
  const page = await withTransientMutationRetry(() => api.pageCreate({
    archiveAttachmentId: uploaded.id,
    ...(title ? { title } : {}),
  }));
  try {
    await withTransientMutationRetry(() => api.pageCover({ id: page.id, data: cover.data, contentType: cover.contentType }));
  } catch (error) {
    const rolledBack = await api.pageDelete({ id: page.id }).then(() => true, () => false);
    if (rolledBack) {
      throw new CliError(`page upload: cover upload failed (${(error as Error).message}); rolled back Page creation. Retry page upload.`);
    }
    throw new CliError(`Page ${page.id} was created; cover upload failed: ${(error as Error).message}. Delete it with page delete --id ${page.id} and re-upload.`);
  }
  return page;
}

function parseAckBeaconOption(raw: unknown, commandName: string): string | undefined {
  if (raw === undefined) return undefined;
  const normalized = normalizeAckBeaconId(String(raw));
  if (!normalized) {
    throw new CliError(`${commandName}: --ack <id> must be a short alphanumeric delivery beacon id (e.g. a7f2)`);
  }
  return normalized;
}

async function cmdMessageSend(opts: Record<string, unknown>, stdin: CliInputStream): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.target as string | undefined;
  const externalRef = (opts.externalRef as string | undefined)?.trim();
  const attachmentIds = Array.isArray(opts.attachment) ? (opts.attachment as string[]) : [];
  const ack = parseAckBeaconOption(opts.ack, "message send");

  if (externalRef && channel) {
    throw new CliError("message send: --external-ref and --target are mutually exclusive");
  }
  if (externalRef) {
    if (opts.ask === true) throw new CliError("message send: cannot combine --external-ref with --ask");
    if (opts.page) throw new CliError("message send: cannot combine --external-ref with --page");
    if (opts.reply !== undefined && opts.reply !== "") throw new CliError("message send: cannot combine --external-ref with --reply");
    if (ack !== undefined) throw new CliError("message send: cannot combine --external-ref with --ack");
    if (attachmentIds.length > 4) {
      throw new CliError("message send --external-ref: at most 4 --attachment flags are allowed per send");
    }
    if (!api.externalSend) throw new CliError("message send: --external-ref is unavailable in this environment");
    const literalText = await readLiteralInput({
      command: "message send --external-ref",
      stdinSelected: opts.stdin === true,
      stdin,
      maxBytes: 4096,
    });
    const text = stripMalformedAlookHeredocTail(literalText ?? "").trim();
    if (!text && attachmentIds.length === 0) {
      throw new CliError("message send --external-ref: --stdin must contain text unless --attachment <id> is present");
    }
    const res = await withTransientMutationRetry(() =>
      api.externalSend!({
        externalRef,
        text,
        ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
      }),
    );
    return {
      sent: res.externalRef,
      platform: res.platform,
      ...(res.messageId ? { messageId: res.messageId } : {}),
      ...(res.attachmentCount !== undefined ? { attachmentCount: res.attachmentCount } : {}),
      ...(res.pii?.triggeredFilters.length ? { pii: res.pii } : {}),
    };
  }

  if (!channel) throw new CliError("message send: --target <ref> or --external-ref <ref> is required (e.g. /demo-workspace#1234/general)");
  const parsedTarget = parseRef(channel);
  if (parsedTarget.seq !== undefined) {
    const targetChannel = formatRef({
      server: parsedTarget.server,
      channel: parsedTarget.channel,
      ...(parsedTarget.threadRootSeq !== undefined ? { threadRootSeq: parsedTarget.threadRootSeq } : {}),
    });
    throw new CliError(
      `message send: --target must be a channel, thread, or DM ref without trailing #${parsedTarget.seq}`,
      `strip the trailing #${parsedTarget.seq} from msg_ref: use --target "${targetChannel}" (and --reply "${channel}" to quote it)`,
    );
  }

  const replyToSeq = parseReplySeqOption("message send", opts.reply, channel);

  if (opts.ask === true) {
    if (opts.page) throw new CliError("message send: cannot combine --ask with --page");
    if (attachmentIds.length > 0) {
      throw new CliError("message send --ask: cannot combine --ask with --attachment");
    }
    const { DECISION_CARD_MAX_BYTES, parseDecisionCardCliInput } = await import("@alook/shared");
    const rawBody = await readLiteralInput({
      command: "message send --ask",
      stdinSelected: opts.stdin === true,
      stdin,
      maxBytes: DECISION_CARD_MAX_BYTES,
      strictUtf8: true,
    });
    const cleaned = stripMalformedAlookHeredocTail(rawBody ?? "").trim();
    if (!cleaned) {
      throw new CliError("message send --ask: --stdin must contain a JSON decision card payload");
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch {
      throw new CliError("message send --ask: --stdin must be valid UTF-8 JSON");
    }
    const validated = parseDecisionCardCliInput(parsedJson);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
      throw new CliError(`message send --ask: invalid decision card payload (${path}${issue?.message ?? "invalid schema"})`);
    }
    const nonce = randomUUID();
    return dispatchSend(api, channel, {
      agentId: agent,
      channel,
      content: { text: "" },
      question: validated.data,
      replyToSeq,
      nonce,
      ...(ack ? { ack } : {}),
      ...(opts.force === true ? { force: true } : {}),
    });
  }

  const literalText = await readLiteralInput({
    command: "message send",
    stdinSelected: opts.stdin === true,
    stdin,
  });
  const text = stripMalformedAlookHeredocTail(literalText ?? "");
  const textBytes = Buffer.byteLength(text, "utf8");
  if (textBytes > CLIENT_MAX_MESSAGE_BODY_BYTES) {
    throw new CliError(
      `message send: --stdin body is ${textBytes} bytes; max ${CLIENT_MAX_MESSAGE_BODY_BYTES}. ` +
      `Rewrite it before retrying.\n\n${MESSAGE_SEND_STDIN_POLICY}`,
    );
  }

  const hasText = text.trim().length > 0;
  if (!hasText && attachmentIds.length === 0) {
    throw new CliError("message send: --stdin must contain text unless --attachment <id> is present");
  }

  let page: { id: string } | undefined;
  if (opts.page) {
    const value = String(opts.page);
    if (!/^page_[A-Za-z0-9_-]{1,123}$/.test(value)) {
      throw new CliError("message send: --page requires a Page id from page upload --dir <dir>");
    }
    page = { id: value };
  }
  const nonce = randomUUID();
  return dispatchSend(api, channel, {
    agentId: agent,
    channel,
    content: { text: text ?? "" },
    ...(page ? { page } : {}),
    attachments: attachmentIds.length > 0 ? attachmentIds : undefined,
    replyToSeq,
    nonce,
    ...(ack ? { ack } : {}),
    ...(opts.force === true ? { force: true } : {}),
  });
}

function parseMessagePropertyJson(command: string, raw: unknown): unknown {
  if (typeof raw !== "string") throw new CliError(`${command}: --json <json> is required`);
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError(`${command}: --json must be valid JSON`);
  }
}

async function cmdMessagePropertySet(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const target = opts.target as string;
  if (!target) throw new CliError("message property set: --target <ref> is required");
  const request = parseMessageTarget("message property set", target);
  const property = parseMessagePropertyJson("message property set", opts.json);
  const result = await withTransientMutationRetry(() => api.messagePropertySet({ ...request, property }));
  return { target, ...result };
}

async function cmdMessagePropertyList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const target = opts.target as string;
  if (!target) throw new CliError("message property list: --target <ref> is required");
  const request = parseMessageTarget("message property list", target);
  const result = await api.messagePropertyList(request);
  return { target, ...result };
}

async function cmdMessagePropertyRemove(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const target = opts.target as string;
  if (!target) throw new CliError("message property remove: --target <ref> is required");
  const request = parseMessageTarget("message property remove", target);
  const property = parseMessagePropertyJson("message property remove", opts.json);
  const result = await withTransientMutationRetry(() => api.messagePropertyRemove({ ...request, property }));
  return { target, ...result };
}

function parseMessageTarget(command: string, target: string): { channel: string; seq: number } {
  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(target);
  } catch (err) {
    throw new CliError(`${command}: ${(err as Error).message}`);
  }

  const full = parseFullMessageRef(target);
  if (!full || parsed.seq === undefined) {
    const err = new CliError(`${command} needs a ref with a seq (e.g. ${target}#42)`);
    (err as { hint?: string }).hint =
      "pass --target /<server>/<channel>#N, /<server>/<channel>/#N#M for thread reply, /.dm/<peer>#N, or /.group/<id>#N";
    throw err;
  }

  return { channel: full.channelRef, seq: full.seq };
}

async function cmdMessageMarkList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const { marked } = await api.listMarks({ agentId: agentId(opts) });
  return { marked: formatAgentMessages(marked) };
}

async function cmdAttachmentUpload(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const target = opts.target as string | undefined;
  const filePath = opts.file as string;
  if (!filePath) throw new CliError("message attachment upload: --file <path> is required");

  const fs = await import("fs/promises");
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(filePath);
  } catch (err) {
    throw new CliError(`message attachment upload: cannot read file: ${(err as Error).message}`);
  }
  if (bytes.byteLength > CLIENT_MAX_ATTACHMENT_BYTES) {
    throw new CliError(
      `message attachment upload: file too large — ${bytes.byteLength} bytes, max ${CLIENT_MAX_ATTACHMENT_BYTES}`,
    );
  }
  const pathMod = await import("path");
  const filename = pathMod.basename(filePath);
  const contentType = contentTypeFromFilename(filename);

  let thumbnail: { data: Uint8Array; filename: string; contentType: string } | undefined;
  let width: number | undefined;
  let height: number | undefined;
  if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(contentType)) {
    try {
      const { prepareCommunityImageUpload } = await import("./image-thumbnail.js");
      const prepared = await prepareCommunityImageUpload(bytes, contentType);
      width = prepared.width;
      height = prepared.height;
      if (prepared.thumbnail) {
        thumbnail = {
          data: prepared.thumbnail,
          filename: "thumbnail.jpg",
          contentType: "image/jpeg",
        };
      }
    } catch (error) {
      throw new CliError(
        `message attachment upload: ${(error as Error).message}`,
      );
    }
  }

  const result = await api.attachmentUpload({
    agentId: agent,
    ...(target !== undefined ? { target } : {}),
    file: { data: new Uint8Array(bytes), filename, contentType },
    ...(thumbnail ? { thumbnail } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  });
  return result;
}

async function cmdAttachmentDownload(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const id = opts.id as string;
  if (!id) throw new CliError("message attachment download: --id <id> is required");

  const outFlag = opts.out as string | undefined;
  const os = await import("os");
  const pathMod = await import("path");
  const destPath = outFlag ?? pathMod.join(os.tmpdir(), "alook-attachments", agent, id, "file");

  const result = await api.attachmentDownload({ agentId: agent, id, destPath });
  if (!outFlag) {
    const fs = await import("fs/promises");
    const destDir = pathMod.dirname(destPath);
    // The server-supplied filename is untrusted: another user's attachment
    // could be named `../../etc/foo`. `path.basename` collapses any path
    // separators / traversal segments so the rename target stays inside
    // `destDir`.
    const safeName = pathMod.basename(result.filename) || "file";
    const renamed = pathMod.join(destDir, safeName);
    if (renamed !== destPath) {
      try {
        await fs.rename(destPath, renamed);
        return { ...result, path: renamed };
      } catch {
        return { ...result, path: destPath };
      }
    }
  }
  return result;
}

async function cmdSettingProfile(opts: Record<string, unknown>): Promise<unknown> {
  const bio = opts.setBio as string | undefined;
  const avatarPath = opts.setAvatar as string | undefined;
  if (bio === undefined && avatarPath === undefined) {
    throw new CliError("setting profile: --set-bio <text> or --set-avatar <path> is required");
  }
  if (bio !== undefined && bio.length > MAX_PROFILE_ABOUT_LENGTH) {
    throw new CliError(`setting profile: bio must be ≤ ${MAX_PROFILE_ABOUT_LENGTH} characters`);
  }

  let avatar: { filename: string; contentType: string; data: Uint8Array } | undefined;
  if (avatarPath !== undefined) {
    const fs = await import("fs/promises");
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(avatarPath);
    } catch (err) {
      throw new CliError(`setting profile: cannot read avatar: ${(err as Error).message}`);
    }
    const pathMod = await import("path");
    const filename = pathMod.basename(avatarPath);
    const contentType = contentTypeFromFilename(filename);
    try {
      const { prepareCliAvatarUpload } = await import("./avatar-image.js");
      avatar = await prepareCliAvatarUpload(filename, bytes, contentType);
    } catch (err) {
      throw new CliError((err as Error).message);
    }
  }

  const api = getApi();
  // updateProfile owns per-step retries so a successful avatar is never
  // replayed merely because the following bio step failed transiently.
  return api.updateProfile({
    ...(bio !== undefined ? { bio } : {}),
    ...(avatar ? { avatar } : {}),
  });
}

const VALID_NOTIFICATION_CLI_LEVELS = new Set<NotificationSettingCliLevel>([
  "all",
  "mentions",
  "nothing",
  "default",
]);

function validateNotificationTargetRef(target: string): string {
  const trimmed = target.trim();
  if (!trimmed.startsWith("/")) {
    throw new CliError(
      "setting notification: --target must be /<server#0042>, /<server#0042>/<channel>, /<server#0042>/<channel>/#N, /.dm/<peer#0042>, or /.group/<id>",
    );
  }
  const rest = trimmed.slice(1);
  if (!rest.includes("/")) {
    if (!parseNameAndTag(rest)) {
      throw new CliError("setting notification: server target must use /<name#0042>");
    }
    return trimmed;
  }
  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(trimmed);
  } catch (err) {
    throw new CliError(`setting notification: ${(err as Error).message}`);
  }
  if (!parsed.channel) {
    throw new CliError("setting notification: channel ref must include a non-empty channel name");
  }
  if (parsed.seq !== undefined) {
    throw new CliError("setting notification: --target must be a server, channel, thread, or DM ref, not a message ref");
  }
  return trimmed;
}

async function cmdSettingNotification(opts: Record<string, unknown>): Promise<unknown> {
  const rawTarget = opts.target as string | undefined;
  if (!rawTarget) {
    throw new CliError("setting notification: --target <ref> is required");
  }
  const target = validateNotificationTargetRef(rawTarget);
  const rawLevel = opts.level as string | undefined;
  const api = getApi();

  if (rawLevel === undefined) {
    if (!api.getNotificationSetting) {
      throw new CliError("setting notification is not supported by this server API");
    }
    return api.getNotificationSetting({ target });
  }

  if (!VALID_NOTIFICATION_CLI_LEVELS.has(rawLevel as NotificationSettingCliLevel)) {
    throw new CliError("setting notification: --level must be one of all, mentions, nothing, default");
  }
  if (!api.setNotificationSetting) {
    throw new CliError("setting notification is not supported by this server API");
  }
  return api.setNotificationSetting({ target, level: rawLevel as NotificationSettingCliLevel });
}

async function cmdInboxPull(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const max = opts.max ? Number(opts.max) : undefined;
  const ack = parseAckBeaconOption(opts.ack, "inbox pull");
  const pullStartedAt = performance.now();
  const { messages, hasMore, markedCount, ackCursors, ackApplied, ackFailed } = await api.inboxPull({
    agentId: agent,
    max,
    ...(ack ? { ack } : {}),
    ackPulled: true,
  });
  const pullElapsedMs = performance.now() - pullStartedAt;
  const pulledAt = nowLocalISO();

  let acked = 0;
  let ackError: string | undefined;
  let failed: AckFailure[] | undefined;
  let ackDeferred: { reason: "slow_pull"; thresholdMs: number; elapsedMs: number } | undefined;
  if (Array.isArray(ackApplied)) {
    acked = ackApplied.length;
    failed = ackFailed ?? [];
  } else if (messages.length > 0) {
    const fallbackCursors = buildAckCursorsForMessages(messages, ackCursors);
    if (pullElapsedMs >= INBOX_PULL_OUTPUT_DEADLINE_MS) {
      ackDeferred = {
        reason: "slow_pull",
        thresholdMs: INBOX_PULL_OUTPUT_DEADLINE_MS,
        elapsedMs: Math.round(pullElapsedMs),
      };
    } else {
      try {
        const result = await api.ack({ agentId: agent, cursors: fallbackCursors });
        acked = result.applied.length;
        failed = result.failed;
      } catch (err) {
        // Keep the successfully pulled messages visible even when the
        // automatic acknowledgement fails.
        ackError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return {
    messages: formatAgentMessages(messages),
    hasMore,
    acked,
    pulledAt,
    ...(failed ? { failed } : {}),
    ...(ackError ? { ackError } : {}),
    ...(ackDeferred ? { ackDeferred } : {}),
    ...(markedCount > 0
      ? {
          markedReminder: `You have ${markedCount} marked ${markedCount === 1 ? "message" : "messages"}. Resolve ${markedCount === 1 ? "it" : "them"} before going dark unless blocked.`,
        }
      : {}),
  };
}

async function cmdServerList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const { servers } = await api.listServers({ agentId: agent });
  return { servers };
}

async function cmdServerMember(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const server = opts.server as string;
  if (!server) throw new CliError("server member: --server <name#discriminator> is required");
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new CliError("server member: --limit must be a positive integer");
    }
  }
  const cursor = opts.cursor as string | undefined;
  const { members, cursor: nextCursor, hasMore } = await api.listMembers({
    agentId: agent,
    server,
    limit,
    cursor,
  });
  return { members, cursor: nextCursor, hasMore };
}

async function cmdServerJoin(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const raw = opts.invite as string;
  if (!raw) throw new CliError("server join: --invite <link> is required");
  const token = parseInviteToken(raw);
  if (!token) throw new CliError(`server join: could not find an invite token in "${raw}"`);
  const { server } = await api.joinServer({ agentId: agent, invite: token });
  return { server };
}

async function cmdServerLeave(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const server = opts.server as string;
  if (!server) throw new CliError("server leave: --server <name#NNNN> is required");
  return await api.leaveServer({ agentId: agent, server });
}

async function cmdChannelList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const server = opts.server as string;
  if (!server) throw new CliError("channel list: --server <name#discriminator> is required");
  return await api.listChannels({ agentId: agent, server });
}

async function cmdChannelMember(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string;
  if (!channel) throw new CliError("channel member: --channel <ref> is required");
  parseRef(channel);
  return await api.channelMember({ agentId: agent, channel });
}

async function cmdChannelLeave(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string;
  if (!channel) throw new CliError("channel leave: --channel <ref> is required");

  let parsed: ReturnType<typeof parseRef>;
  try {
    parsed = parseRef(channel);
  } catch {
    throw new CliError("channel leave: malformed channel ref");
  }
  if (parsed.server === DM_SERVER) {
    throw new CliError("channel leave: DMs cannot be left");
  }
  if (parsed.seq !== undefined) {
    throw new CliError("channel leave: message refs cannot be left; use a channel or thread-root ref");
  }
  return await api.leaveChannel({ agentId: agent, channel });
}

async function cmdChannelHistory(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.channel as string;
  if (!channel) throw new CliError("channel history: --channel <ref> is required");
  const parsedChannel = parseRef(channel);
  if (parsedChannel.seq !== undefined) {
    const targetChannel = formatRef({
      server: parsedChannel.server,
      channel: parsedChannel.channel,
      ...(parsedChannel.threadRootSeq !== undefined ? { threadRootSeq: parsedChannel.threadRootSeq } : {}),
    });
    throw new CliError(
      `channel history: --channel must be a channel, thread, or DM ref without trailing #${parsedChannel.seq}`,
      `strip the trailing #${parsedChannel.seq} from msg_ref: use --channel "${targetChannel}" (with --around ${parsedChannel.seq} to inspect around that message)`,
    );
  }
  const toSeq = (v: unknown): number | undefined => (v === undefined ? undefined : Number(v));
  const { items, hasMore, latestSeq } = await api.read({
    agentId: agent,
    channel,
    before: toSeq(opts.before),
    after: toSeq(opts.after),
    around: toSeq(opts.around),
    limit: toSeq(opts.limit),
  });
  return { items: formatAgentMessages(items), hasMore, ...(latestSeq !== undefined ? { latestSeq } : {}) };
}

async function cmdFriendRequest(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const username = opts.username as string;
  if (!username) throw new CliError("friend request: --username <name#0042> is required");
  // Pass the envelope through verbatim — the discriminated union
  // (`{ status: 'pending', hint }` | `{ status: 'accepted', hint: null }`) is
  // the agent-facing contract; do not collapse `hint: null`.
  return await api.friendRequest({ agentId: agent, username });
}

async function cmdFriendList(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  return await api.listFriends({ agentId: agent });
}

async function cmdFriendRemove(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const username = opts.username as string;
  if (!username) throw new CliError("friend remove: --username <name#0042> is required");
  return await api.friendRemove({ agentId: agent, username });
}

async function cmdCommit(opts: Record<string, unknown>, stdin: CliInputStream): Promise<unknown> {
  const log = await readLiteralInput({
    command: "commit",
    stdinSelected: opts.stdin === true,
    stdin,
    filePath: opts.file as string | undefined,
    fileOption: "--file <file>",
    maxBytes: MEMORY_COMMIT_MAX_BYTES,
  });
  const request = validateMemoryCommit({ log, reset: opts.reset !== false });
  return await getApi().commit(request);
}

function buildProgram(stdin: CliInputStream): Command {
  const program = new Command("alook")
    .description("agent CLI")
    .exitOverride()
    .configureOutput({
      writeOut: () => {},
      writeErr: () => {},
    })
    .option("--agent <id>", "agent identity (or ALOOK_AGENT_ID env)");

  const jsonAction = (handler: (opts: Record<string, unknown>) => Promise<unknown>) =>
    async function (this: Command) {
      printEnvelope({ success: await handler({ ...program.opts(), ...this.opts() }) });
    };

  registerPlatformCommands(program, getApi, printEnvelope, async (stdinOpts) => {
    const { BOT_FEEDBACK_MAX_BYTES } = await import("@alook/shared");
    return readLiteralInput({
      command: stdinOpts?.command ?? "platform feedback",
      stdinSelected: true,
      stdin,
      maxBytes: stdinOpts?.maxBytes ?? BOT_FEEDBACK_MAX_BYTES,
    });
  });
  registerScheduleCommands(program, getApi, printEnvelope);
  registerUseCommands(program, printEnvelope);

  registerPiiCommands(program, printEnvelope);
  const message = silentCommand(program, "message", "message operations");

  silentCommand(message, "send", "send a message to a channel, DM, temporary group chat, thread, or external IM reply ref")
    .option("--target <ref>", "destination (path-style ref, e.g. /demo-workspace#1234/general, /.dm/alice#0001, or /.group/<id>)")
    .option(
      "--external-ref <ref>",
      "external IM reply ref from an inbound IM JSON line (mutually exclusive with --target; read inbound attachments via message attachment download or local path for WeChat)",
    )
    .requiredOption("--stdin", "read the required UTF-8 message body from non-TTY stdin (max 1 KiB, or 8 KiB JSON with --ask)")
    .option(
      "--page <id>",
      "attach or forward an uploaded static HTML Page by id across channels without re-uploading",
    )
    .option(
      "--ask",
      'send a structured decision card from UTF-8 JSON on --stdin (max 8 KiB; required: summary 1-240 chars, questions with recommended: true option; optional: mentions, header), e.g. {"summary":"Pick next step","questions":[{"header":"Priority","question":"Where should we start?","options":[{"label":"Add dev bot","recommended":true},{"label":"Ship now"}]}]}',
    )
    .option(
      "-a, --attachment <id>",
      "attach an uploaded file by id (repeatable — order = message order)",
      (v, prev: string[] = []) => [...prev, v],
      [] as string[],
    )
    .option("--force", "bypass duplicate detection only; channel alignment and other send checks still apply")
    .option("--reply <msg_ref|seq>", 'reply to a message in --target by msg_ref (e.g. "/demo#1234/general#37")')
    .option("--ack <id>", "acknowledge an inline delivery beacon (e.g. a7f2) in the same request")
    .action(jsonAction((opts) => cmdMessageSend(opts, stdin)));

  const pageCommand = silentCommand(program, "page", "preview, upload, read, write, list, or delete Alook Pages and Markdown Docs");

  silentCommand(pageCommand, "preview", "render a local static HTML Page directory (requiring root index.html) at 16:10, save a screenshot to --out, and automatically shut down the temporary browser and local server")
    .requiredOption("--dir <directory>", "local static HTML directory containing index.html")
    .option("--out <path>", "required destination image path for the rendered 16:10 screenshot")
    .action(async function (this: Command) {
      const outPath = this.opts().out;
      if (!outPath) throw new CliError("page preview: --out <path> is required");
      const { writeLocalPagePreviewFile } = await import("./page-local-preview.js");
      printEnvelope({ success: await writeLocalPagePreviewFile(String(this.opts().dir), String(outPath)) });
    });

  silentCommand(pageCommand, "upload", "upload either a local static HTML directory (--dir; requires root index.html; limits: 16 MiB compressed, 32 MiB unpacked, 2,000 files; auto-captures 16:10 cover or uses --cover) or a plain UTF-8 Markdown Doc (--file <doc.md>, max 512 KiB, no cover needed), and return its reusable Page id")
    .option("--dir <directory>", "directory containing root index.html and static assets")
    .option("--file <path>", "UTF-8 Markdown file (.md, max 512 KiB) to create an Alook Doc")
    .option("--title <title>", "optional display title (defaults to Markdown H1 / filename, or index.html <title>)")
    .option("--cover <image>", "optional 16:10 cover image override for --dir HTML Pages (PNG, JPEG or WebP, max 2 MiB)")
    .action(async function (this: Command) {
      const opts = this.opts();
      const dir = opts.dir ? String(opts.dir) : undefined;
      const file = opts.file ? String(opts.file) : undefined;
      if (Boolean(dir) === Boolean(file)) {
        throw new CliError("page upload: pass exactly one of --dir <directory> or --file <doc.md>");
      }
      if (file) {
        if (opts.cover) throw new CliError("page upload: --cover is only supported for --dir HTML Pages");
        printEnvelope({
          success: await uploadDocFile(getApi(), agentId(program.opts()), file, {
            title: opts.title as string | undefined,
          }),
        });
        return;
      }
      printEnvelope({
        success: await uploadPageDirectory(getApi(), agentId(program.opts()), dir!, {
          coverFile: opts.cover as string | undefined,
          title: opts.title as string | undefined,
        }),
      });
    });

  silentCommand(pageCommand, "read", "read a Markdown Doc's current content and ETag by Page id")
    .option("--id <id>", "required Doc Page id")
    .action(async function (this: Command) {
      const id = this.opts().id;
      if (!id) throw new CliError("page read: --id is required");
      const api = getApi();
      if (!api.pageDocRead) throw new CliError("page read: not supported by current API client");
      printEnvelope({ success: await api.pageDocRead({ id: String(id) }) });
    });

  silentCommand(pageCommand, "write", "update a Markdown Doc with ETag optimistic locking (--if-match)")
    .option("--id <id>", "required Doc Page id")
    .option("--if-match <etag>", "required current ETag from page read (prevents overwriting concurrent edits)")
    .option("--file <path>", "UTF-8 Markdown file to write (mutually exclusive with --stdin)")
    .option("--stdin", "read UTF-8 Markdown content from non-TTY stdin (mutually exclusive with --file)")
    .option("--title <title>", "optional updated display title")
    .action(async function (this: Command) {
      const opts = this.opts();
      const id = opts.id ? String(opts.id) : "";
      const ifMatch = opts.ifMatch ? String(opts.ifMatch).trim() : "";
      if (!id) throw new CliError("page write: --id is required");
      if (!ifMatch) throw new CliError("page write: --if-match <etag> is required");
      const api = getApi();
      if (!api.pageDocWrite) throw new CliError("page write: not supported by current API client");
      const markdown = await readMarkdownInput(
        { file: opts.file as string | undefined, stdin: Boolean(opts.stdin) },
        stdin,
        "page write",
      );
      const title = opts.title ? String(opts.title).trim() : undefined;
      printEnvelope({
        success: await api.pageDocWrite({
          id,
          markdown,
          ifMatch,
          ...(title ? { title } : {}),
        }),
      });
    });

  silentCommand(pageCommand, "list", "list static HTML Pages owned by this household, including unused uploads; return the total and message counts")
    .option("--limit <n>", "page size, 1..100 (default 50)").option("--cursor <cursor>", "nextCursor from the previous result")
    .action(async function (this: Command) {
      const opts = this.opts();
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new CliError("page list: --limit must be an integer from 1 to 100");
      printEnvelope({ success: await getApi().pageList({ ...(limit === undefined ? {} : { limit }), ...(opts.cursor ? { cursor: String(opts.cursor) } : {}) }) });
    });

  silentCommand(pageCommand, "delete", "permanently delete a Page, destroy its hosted static files and cover, and unlink all messages (deleting a message removes only that link)")
    .option("--id <id>", "required Page id to delete")
    .action(async function (this: Command) {
      const id = this.opts().id;
      if (!id) throw new CliError("page delete: --id is required");
      printEnvelope({ success: await getApi().pageDelete({ id: String(id) }) });
    });

  const property = silentCommand(message, "property", "message property operations");

  silentCommand(property, "set", "add a supported property value to a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON: emoji {"type":"emoji","value":"👍"} (text/DM/thread), tag {"type":"tag","value":["bug"]} or reserved "archived" (forum openers), mark {"type":"mark","value":true,"note":"...","follow":true|false} (shared across bots; follow defaults to true on create, pass false to pause reminders while keeping a long-term mark, pass true to resume reminders and reset backoff, omit to keep current follow state; note <= 10 KiB UTF-8, omit to keep, null to clear)',
    )
    .action(jsonAction(cmdMessagePropertySet));

  silentCommand(property, "list", "list current properties and supported capabilities")
    .requiredOption("--target <ref>", "full message ref")
    .action(jsonAction(cmdMessagePropertyList));

  silentCommand(property, "remove", "remove a supported property value from a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON to remove: emoji {"type":"emoji","value":"👍"}, tag {"type":"tag","value":["bug"]} or "archived" (forum openers), or mark {"type":"mark","value":true}',
    )
    .action(jsonAction(cmdMessagePropertyRemove));

  const mark = silentCommand(message, "mark", "global durable-mark queries");
  silentCommand(mark, "list", "list all currently visible marked messages").action(jsonAction(cmdMessageMarkList));

  const attachment = silentCommand(message, "attachment", "attachment operations");

  silentCommand(attachment, "upload", "upload a local file and get its reusable attachment id")
    .option("--target <ref>", "optional legacy target (channel, DM, or thread ref)")
    .option("--file <path>", "local file to upload")
    .action(jsonAction(cmdAttachmentUpload));

  silentCommand(attachment, "download", "download an attachment you can read by id to disk, including your own unsent uploads")
    .option("--id <id>", "attachment id (from inbox pull / send response)")
    .option("--out <path>", "explicit output path (default: /tmp/alook-attachments/<agent>/<id>/<filename>)")
    .action(jsonAction(cmdAttachmentDownload));

  const inbox = silentCommand(program, "inbox", "inbox operations");
  silentCommand(inbox, "pull", "fetch unread messages from all channels and advance their read waterlines")
    .option("--max <n>", "max messages to return")
    .option("--ack <id>", "acknowledge an inline delivery beacon (e.g. a7f2) and return only newer unread messages")
    .action(jsonAction(cmdInboxPull));

  const server = silentCommand(program, "server", "server operations");
  silentCommand(server, "list", "list servers this agent is a member of").action(jsonAction(cmdServerList));

  silentCommand(server, "member", "list members of a server (paginated; each member carries online + status)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`)")
    .option("--limit <n>", "max members per page")
    .option("--cursor <cursor>", "opaque cursor from a prior page's response (omit for the first page)")
    .action(jsonAction(cmdServerMember));

  silentCommand(server, "join", "join a server via an invite link or token")
    .option("--invite <link>", "invite URL or bare token")
    .action(jsonAction(cmdServerJoin));

  silentCommand(server, "leave", "leave a server you belong to (server owners cannot leave)")
    .option("--server <handle>", "server name#NNNN handle (from `server list`)")
    .action(jsonAction(cmdServerLeave));

  const channel = silentCommand(program, "channel", "channel operations");

  silentCommand(channel, "list", "list top-level channels visible to this agent in one server (or pass --server .group for temporary group chats)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`) or `.group` for temporary group chats")
    .action(jsonAction(cmdChannelList));

  silentCommand(channel, "history", "fetch a page of messages from a channel, thread, DM, or group chat")
    .option("--channel <ref>", "channel/thread/DM/group ref (path-style)")
    .option("--before <seq>", "messages before this seq")
    .option("--after <seq>", "messages after this seq")
    .option("--around <seq>", "messages around this seq")
    .option("--limit <n>", "max messages to return")
    .action(jsonAction(cmdChannelHistory));

  silentCommand(channel, "member", "fetch the followed members of a channel, temporary group chat (/.group/<id>), or thread; public channels return a hint pointing at `alook server member`")
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .action(jsonAction(cmdChannelMember));

  silentCommand(channel, "leave", "leave a thread, temporary group chat, or private channel/forum (public channels require leaving the server; 1:1 DMs cannot be left)")
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .action(jsonAction(cmdChannelLeave));

  const friend = silentCommand(program, "friend", "friend operations");

  silentCommand(friend, "request", "send a friend request by handle (owner approves in DM -> pending; same-owner sibling bots auto-accept)")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .action(jsonAction(cmdFriendRequest));

  silentCommand(friend, "list", "list your friends and pending requests (accepted, pendingOutgoing, pendingIncoming)")
    .action(jsonAction(cmdFriendList));

  silentCommand(friend, "remove", "remove an accepted external friend or cancel your outgoing friend request by handle")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .action(jsonAction(cmdFriendRemove));

  const setting = silentCommand(program, "setting", "account settings");

  silentCommand(setting, "profile", "update your public bio and/or avatar (at least one flag is required)")
    .option("--set-bio <text>", "set public bio; pass an empty string to clear it")
    .option("--set-avatar <path>", "upload a png, jpeg, webp, or gif avatar")
    .action(jsonAction(cmdSettingProfile));

  silentCommand(setting, "notification", "inspect or update your notification level for a server, channel, thread, or DM")
    .option("--target <ref>", "target ref: /<server#0042>, /<server#0042>/<channel>, /<server#0042>/<channel>/#N, /.dm/<peer#0042>, or /.group/<id>")
    .option("--level <level>", "new level: all | mentions | nothing | default (omit to inspect current setting)")
    .action(jsonAction(cmdSettingNotification));

  silentCommand(program, "commit", "record memory review in .commits.jsonl, then reset; log max 10 KiB UTF-8")
    .option("--file <file>", "read the required memory-review log from a UTF-8 file")
    .option("--stdin", "read the required log from piped stdin (max 10 KiB UTF-8)")
    .option("--no-reset", "record the review and continue the current session")
    .action(async function (this: Command) {
      printEnvelope({ success: await cmdCommit(this.opts(), stdin) });
    });

  const daemon = silentCommand(program, "daemon", "daemon operations");

  silentCommand(daemon, "start", "start the daemon (connects to server, manages agent lifecycles)")
    .option("--machine-key <key>", "machine key for first-time pairing")
    .option("--id <machineId>", "restart a previously paired machine by id")
    .option("--server-url <url>", "server HTTP URL (or ALOOK_SERVER_URL; defaults to production)")
    .option("--ws-url <url>", "server WebSocket URL (or ALOOK_SERVER_WS_URL; defaults to production)")
    .option("--base-dir <path>", "data directory for agent workspaces and pidfile (or ALOOK_DATA_DIR env)")
    .option("--foreground", "run in the current process and tee daemon logs to the terminal")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const machineKey = localOpts.machineKey as string | undefined;
      const id = localOpts.id as string | undefined;
      if ((!machineKey && !id) || (machineKey && id)) {
        throw new CliError("daemon start requires exactly one of --machine-key <key> or --id <machineId>");
      }
      const { daemonStart, daemonStartById } = await import("./daemon-start.js");
      if (id) {
        await daemonStartById({
          id,
          baseDir: localOpts.baseDir as string | undefined,
          foreground: localOpts.foreground === true,
        });
        return;
      }
      await daemonStart({
        machineKey: machineKey!,
        serverUrl: localOpts.serverUrl as string | undefined,
        wsUrl: localOpts.wsUrl as string | undefined,
        baseDir: localOpts.baseDir as string | undefined,
        foreground: localOpts.foreground === true,
      });
    });

  silentCommand(daemon, "run", undefined, { hidden: true }).action(async () => {
    const { daemonRunFromIpc } = await import("./daemon-start.js");
    await daemonRunFromIpc();
  });

  silentCommand(daemon, "reconnect", "rotate and reconnect one previously paired machine")
    .requiredOption("--id <machineId>", "machine id shown by daemon list")
    .requiredOption("--machine-key <key>", "cmt_ reconnect token")
    .option("--server-url <url>", "server HTTP URL (defaults to the saved launch record)")
    .option("--ws-url <url>", "server WebSocket URL (defaults to the saved launch record)")
    .option("--base-dir <path>", "data directory for agent workspaces and pidfile")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonReconnect } = await import("./daemon-start.js");
      await daemonReconnect({
        id: localOpts.id as string,
        machineKey: localOpts.machineKey as string,
        serverUrl: localOpts.serverUrl as string | undefined,
        wsUrl: localOpts.wsUrl as string | undefined,
        baseDir: localOpts.baseDir as string | undefined,
      });
    });

  silentCommand(daemon, "resume", undefined, { hidden: true })
    .requiredOption("--id <machineId>")
    .requiredOption("--base-dir <path>")
    .requiredOption("--request-id <id>")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonResume } = await import("./daemon-start.js");
      await daemonResume({
        id: localOpts.id as string,
        baseDir: localOpts.baseDir as string,
        requestId: localOpts.requestId as string,
      });
    });

  silentCommand(daemon, "refresh-run", undefined, { hidden: true }).action(async () => {
    const { daemonRefreshFromIpc } = await import("./daemon-refresh.js");
    await daemonRefreshFromIpc();
  });

  silentCommand(daemon, "replace", undefined, { hidden: true })
    .requiredOption("--id <machineId>")
    .requiredOption("--base-dir <path>")
    .requiredOption("--request-id <id>")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonReplace } = await import("./daemon-update.js");
      await daemonReplace({
        id: localOpts.id as string,
        baseDir: localOpts.baseDir as string,
        requestId: localOpts.requestId as string,
      });
    });

  silentCommand(daemon, "stop", "stop a daemon by its id (from `alook daemon list`)")
    .argument("<id>", "daemon id from `alook daemon list` (the ID column)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command, id: string) {
      const { daemonStop } = await import("./daemon-start.js");
      await daemonStop({ id, baseDir: this.opts().baseDir as string | undefined });
    });

  silentCommand(daemon, "saved-machines", undefined, { hidden: true })
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command) {
      const { savedDaemonMachineIds } = await import("./daemon-state.js");
      printEnvelope({ success: { machineIds: savedDaemonMachineIds({ baseDir: this.opts().baseDir as string | undefined }) } });
    });

  silentCommand(daemon, "list", "list running daemons on this machine")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .option("--json", "print a machine-readable JSON envelope")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonList } = await import("./daemon-start.js");
      const daemons = daemonList({ baseDir: localOpts.baseDir as string | undefined });
      if (localOpts.json === true) {
        printEnvelope({ success: { daemons } });
        return;
      }
      // `daemon list` is for a HUMAN operator — print a table, not JSON (the
      // agent-facing commands keep their JSON envelope). The ID column is what
      // you pass to `daemon stop <id>`.
      process.stdout.write(renderDaemonList(daemons) + "\n");
    });

  silentCommand(daemon, "status", "dump each agent's current FSM state from a daemon's status snapshot")
    .argument("[id]", "daemon id from `alook daemon list` (omit if only one daemon)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .action(async function (this: Command, id: string | undefined) {
      const { daemonStatus } = await import("./daemon-start.js");
      const status = daemonStatus({ id, baseDir: this.opts().baseDir as string | undefined });

      if (status.ambiguous) {
        printEnvelope({
          error: "multiple daemons on this machine — pass an id: `alook daemon status <id>`",
          hint: `available ids: ${(status.availableIds ?? []).join(", ")} (see \`alook daemon list\`)`,
        });
        return;
      }
      printEnvelope({ success: { status } });
    });

  silentCommand(daemon, "probe", "probe local AI agent backends the same way the daemon does")
    .option("--backend <id>", "probe a single backend id instead of all builtin backends")
    .option("--current-env", "probe using the current process environment instead of loading the login shell environment")
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonProbe, UnknownBackendError } = await import("./daemon-probe.js");
      try {
        const report = await daemonProbe({
          backend: localOpts.backend as string | undefined,
          currentEnv: localOpts.currentEnv === true,
        });
        printEnvelope({ success: report });
      } catch (err) {
        if (err instanceof UnknownBackendError) {
          throw new CliError(
            err.message,
            `available backends: ${err.available.join(", ")}`,
          );
        }
        throw err;
      }
    });

  return program;
}

export async function main(argv = process.argv.slice(2), io: CliIo = {}): Promise<number> {
  const stdin = io.stdin ?? (process.stdin as CliInputStream);
  const program = buildProgram(stdin);
  let internalExitCode = 0;
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === "commander.helpDisplayed" || err.code === "commander.help") {
        // Human help is plain text; agent outcomes use one-line JSON.
        process.stdout.write(getHelpText(program, argv) + "\n");
      } else if (err.code === "commander.unknownCommand") {
        printEnvelope({ error: `unknown command: ${argv.join(" ") || "(none)"}. Run \`alook help\`.` });
      } else if (err.code === "commander.unknownOption" && (err.message.includes("--remind-after") || err.message.includes("--follow") || err.message.includes("--unfollow"))) {
        printEnvelope({
          error: err.message,
          hint: 'Channel follow is now driven automatically by marks: use `message property set --target <msg_ref> --json \'{"type":"mark","value":true}\'` (pass `"follow":false` to pause reminders while keeping the mark, or `message property remove` when finished).',
        });
      } else {
        printEnvelope({ error: err.message });
      }
    } else if (err instanceof CliError) {
      printEnvelope({ error: err.message, hint: (err as { hint?: string }).hint });
    } else {
      // Upstream API errors (thrown by proxyServerApi) may carry a stable
      // `.code` and `.hint` — surface both so agent prompts can discriminate.
      printEnvelope({
        error: (err as Error).message,
        code: (err as { code?: string }).code,
        hint: (err as { hint?: string }).hint,
        platformDetails: (err as { platformDetails?: Record<string, unknown> }).platformDetails,
      });
    }
    // Public agent-facing commands keep their JSON-only result contract. The
    // two hidden replacement primitives additionally need a process status so
    // the parent helper can distinguish ready from bounded rollback failure.
    if (argv[0] === "daemon" && (argv[1] === "resume" || argv[1] === "replace" || argv[1] === "refresh-run")) {
      internalExitCode = 1;
    }
  }
  return internalExitCode;
}

function getHelpText(program: Command, argv: string[]): string {
  const args = argv.filter((a) => a !== "-h" && a !== "--help");
  let cmd: Command = program;
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const sub = cmd.commands.find((c) => c.name() === arg);
    if (sub) cmd = sub;
    else break;
  }
  return cmd.helpInformation();
}

let isMainModule = false;
try {
  if (typeof process !== "undefined" && process.argv[1]) {
    isMainModule =
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  }
} catch {
  // Any realpath failure (argv[1] not a real file — worker threads, `node --eval`,
  // exotic sandboxes; or EACCES/EIO/ELOOP on a real path) falls through to not-main.
}

if (isMainModule) {
  const versionCheck = checkSupportedNodeVersion();
  if (!versionCheck.ok) {
    process.stderr.write(`${versionCheck.message}\n`);
    process.exit(1);
  }
  void main().then((code) => { process.stdout.write("", () => process.exit(code)); });
}
