#!/usr/bin/env node
import { MEMORY_COMMIT_MAX_BYTES, validateMemoryCommit } from "../memory/commit.js";
import type {
  LocalPagePreviewOptions,
  LocalPagePreviewResult,
} from "./pageLocalPreview.js";
import { withTransientMutationRetry } from "./transientMutationRetry.js";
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
import type { ServerApi, Cursor, AckFailure } from "../server/contract.js";
import { DM_SERVER, parseRef } from "../server/contract.js";
import {
  markSendClearReminder,
  proxyServerApiFromEnv,
  wasReminderClearedByProxy,
} from "./proxyServerApi.js";
import type { DaemonInfo } from "./daemonStart.js";
import { armMessageReminderFromEnv, parseRemindAfter } from "./messageReminderClient.js";
import { parseInviteToken } from "@alook/shared/lib/invite-link";
import { MAX_PROFILE_ABOUT_LENGTH } from "@alook/shared/constants/community";
import { nowLocalISO } from "../util/localTime.js";
import { formatAgentMessages } from "../util/agentMessage.js";
import { MESSAGE_SEND_STDIN_POLICY } from "../drivers/systemPrompt.js";

function channelRefFromParsed(parsed: ReturnType<typeof parseRef>): string {
  return parsed.threadRootSeq !== undefined
    ? `/${parsed.server}/${parsed.channel}/#${parsed.threadRootSeq}`
    : `/${parsed.server}/${parsed.channel}`;
}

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
    let parsed: ReturnType<typeof parseRef>;
    try {
      parsed = parseRef(raw);
    } catch {
      throw new CliError(`${command}: --reply must be a message seq like "#37" or a msg_ref in --target`);
    }
    if (parsed.seq === undefined || !Number.isInteger(parsed.seq) || parsed.seq < 1) {
      throw new CliError(`${command}: --reply must be a message seq like "#37" or a msg_ref in --target`);
    }
    const replyChannel = channelRefFromParsed(parsed);
    if (targetChannel !== undefined && replyChannel !== targetChannel) {
      throw new CliError(`${command}: --reply ref "${raw}" belongs to ${replyChannel}, not --target ${targetChannel}`);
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

async function dispatchSendAndArmReminder(
  api: ServerApi,
  channel: string,
  remindAfterMs: number,
  req: Parameters<ServerApi["send"]>[0],
): Promise<unknown> {
  if (remindAfterMs === 0) markSendClearReminder(req);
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
    throw new CliError(
      `channel not aligned: ${res.unreadCount} unread message(s) in ${channel} (latest ${channel}#${res.latestSeq}). ` +
        `Run \`alook inbox pull\` and READ the new messages before deciding whether to resend, ` +
        `adjust, or skip your message.`,
    );
  }
  const sent = `${res.message.channel}${res.message.seq}`;
  const pii = { ...(res.pii?.triggeredFilters.length ? { pii: res.pii } : {}), ...(res.message.content.pages?.length ? { pages: res.message.content.pages } : {}) };
  const seqText = res.message.seq.replace(/^#/, "");
  const sentSeq = Number(seqText);
  if (!/^\d+$/.test(seqText) || !Number.isSafeInteger(sentSeq) || sentSeq < 1) {
    return { sent, ...pii, reminder: { armed: false, reason: "server returned an invalid canonical message seq" } };
  }
  if (remindAfterMs === 0 && wasReminderClearedByProxy(res)) {
    return { sent, ...pii, reminder: { armed: false, reason: "disabled" } };
  }
  try {
    const reminder = await armMessageReminderFromEnv({
      channel: res.message.channel,
      sentSeq,
      remindAfterMs,
    });
    return { sent, ...pii, reminder };
  } catch {
    return { sent, ...pii, reminder: { armed: false, reason: "local reminder request failed" } };
  }
}

export type LocalPageCoverCapturer = (directory: string, options?: LocalPagePreviewOptions) => Promise<LocalPagePreviewResult>;

let localPageCoverCapturerOverride: LocalPageCoverCapturer | null = null;

export function setLocalPageCoverCapturerForTesting(fn: LocalPageCoverCapturer | null): void {
  localPageCoverCapturerOverride = fn;
}

async function uploadPageDirectory(api: ServerApi, agent: string, directory: string, coverFile?: string) {
  const { preparePageDirectory } = await import("./pageDirectory.js");
  const prepared = await preparePageDirectory(directory);
  const cover = coverFile !== undefined
    ? await (await import("./pageCover.js")).preparePageCover(coverFile)
    : await (localPageCoverCapturerOverride ?? (await import("./pageLocalPreview.js")).captureLocalPagePreview)(directory);
  const uploaded = await api.attachmentUpload({ agentId: agent, file: { data: prepared.bytes, filename: "page.zip", contentType: "application/zip" } });
  const page = await withTransientMutationRetry(() => api.pageCreate({ archiveAttachmentId: uploaded.id }));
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

async function cmdMessageSend(opts: Record<string, unknown>, stdin: CliInputStream): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const channel = opts.target as string | undefined;
  const externalRef = (opts.externalRef as string | undefined)?.trim();
  const attachmentIds = Array.isArray(opts.attachment) ? (opts.attachment as string[]) : [];

  if (externalRef && channel) {
    throw new CliError("message send: --external-ref and --target are mutually exclusive");
  }
  if (externalRef) {
    if (opts.ask === true) throw new CliError("message send: cannot combine --external-ref with --ask");
    if (opts.page) throw new CliError("message send: cannot combine --external-ref with --page");
    if (opts.reply !== undefined && opts.reply !== "") throw new CliError("message send: cannot combine --external-ref with --reply");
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
      reminder: { armed: false, reason: "external IM replies do not arm Alook channel reminders" },
    };
  }

  if (!channel) throw new CliError("message send: --target <ref> or --external-ref <ref> is required (e.g. /demo-workspace#1234/general)");
  const remindAfterFlag = opts.remindAfter as string | undefined;
  if (remindAfterFlag === undefined) {
    throw new CliError("message send: --remind-after <0|Nm|Nh> is required");
  }
  const remindAfterMs = parseRemindAfter(remindAfterFlag);
  const parsedTarget = parseRef(channel);
  if (parsedTarget.seq !== undefined) {
    const targetChannel = channelRefFromParsed(parsedTarget);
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
    return dispatchSendAndArmReminder(api, channel, remindAfterMs, {
      agentId: agent,
      channel,
      content: { text: "" },
      question: validated.data,
      replyToSeq,
      nonce,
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
  return dispatchSendAndArmReminder(api, channel, remindAfterMs, {
    agentId: agent,
    channel,
    content: { text: text ?? "" },
    ...(page ? { page } : {}),
    attachments: attachmentIds.length > 0 ? attachmentIds : undefined,
    replyToSeq,
    nonce,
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

  if (parsed.seq === undefined) {
    const err = new CliError(`${command} needs a ref with a seq (e.g. ${target}#42)`);
    (err as { hint?: string }).hint =
      "pass --target /<server>/<channel>#N, /<server>/<channel>/#N#M for thread reply, /.dm/<peer>#N, or /.group/<id>#N";
    throw err;
  }

  return { channel: channelRefFromParsed(parsed), seq: parsed.seq };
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
      const { prepareCommunityImageUpload } = await import("./imageThumbnail.js");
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
      const { prepareCliAvatarUpload } = await import("./avatarImage.js");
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

async function cmdInboxPull(opts: Record<string, unknown>): Promise<unknown> {
  const api = getApi();
  const agent = agentId(opts);
  const max = opts.max ? Number(opts.max) : undefined;
  const pullStartedAt = performance.now();
  const { messages, hasMore, markedCount, ackCursors } = await api.inboxPull({ agentId: agent, max });
  const pullElapsedMs = performance.now() - pullStartedAt;
  const pulledAt = nowLocalISO();

  let acked = 0;
  let ackError: string | undefined;
  let failed: AckFailure[] | undefined;
  let ackDeferred: { reason: "slow_pull"; thresholdMs: number; elapsedMs: number } | undefined;
  if (messages.length > 0) {
    const channelIdByRef = new Map<string, string>();
    for (const cursor of ackCursors ?? []) {
      if (cursor.channel && cursor.channelId) channelIdByRef.set(cursor.channel, cursor.channelId);
    }
    const latest = new Map<string, Cursor>();
    for (const m of messages) {
      const seqN = Number(m.seq.replace("#", ""));
      const cur = latest.get(m.channel);
      if (!cur || seqN > cur.seq) {
        const channelId = channelIdByRef.get(m.channel);
        latest.set(m.channel, { channel: m.channel, ...(channelId ? { channelId } : {}), seq: seqN });
      }
    }
    if (pullElapsedMs >= INBOX_PULL_OUTPUT_DEADLINE_MS) {
      ackDeferred = {
        reason: "slow_pull",
        thresholdMs: INBOX_PULL_OUTPUT_DEADLINE_MS,
        elapsedMs: Math.round(pullElapsedMs),
      };
    } else {
      try {
        const result = await api.ack({ agentId: agent, cursors: [...latest.values()] });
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
    const targetChannel = channelRefFromParsed(parsedChannel);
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

  registerPlatformCommands(program, getApi, printEnvelope, async () => {
    const { BOT_FEEDBACK_MAX_BYTES } = await import("@alook/shared");
    return readLiteralInput({ command: "platform feedback", stdinSelected: true, stdin, maxBytes: BOT_FEEDBACK_MAX_BYTES });
  });
  registerScheduleCommands(program, getApi, printEnvelope);
  registerUseCommands(program, printEnvelope);

  registerPiiCommands(program, printEnvelope);
  const message = program.command("message").description("message operations").exitOverride();
  message.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  message
    .command("send")
    .description("send a message to a channel, DM, temporary group chat, thread, or external IM reply ref")
    .option("--target <ref>", "destination (path-style ref, e.g. /demo-workspace#1234/general, /.dm/alice#0001, or /.group/<id>)")
    .option(
      "--external-ref <ref>",
      "external IM reply ref from an inbound IM JSON line (mutually exclusive with --target; read inbound attachments via message attachment download or local path for WeChat)",
    )
    .requiredOption("--stdin", "read the required UTF-8 message body from non-TTY stdin (max 1 KiB, or 8 KiB JSON with --ask)")
    .option(
      "--page <id>",
      "attach or forward an uploaded live Page by id across channels without re-uploading (all linked cards share one live cloud Page)",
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
    .option(
      "--remind-after <0|Nm|Nh>",
      "required idle follow-up: 0 disables; 1m..24h arms/resets one same-scope timer; a newer message cancels it and daemon restarts preserve it",
    )
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdMessageSend({ ...globalOpts, ...localOpts }, stdin);
      printEnvelope({ success: result });
    });

  const pageCommand = program.command("page").description("read or change a published Page through its native file or editor actions")
    .option("--id <id>", "Page id from upload or a message card")
    .option(
      "--stdin",
      'operation JSON on stdin: {"kind":"manifest"}, {"kind":"read","path":"..."}, {"kind":"write","writes":[{"path":"...","content":"<base64>","if_match":"<etag>|null"}]} (read first; use null for new files), {"kind":"actions"}, or {"kind":"action","name":"...","args":{...}}',
    )
    .option("--out <path>", "write a read operation's base64 file response to this local path")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const opts = this.opts();
      if (!opts.id || !opts.stdin) throw new CliError("page: --id and --stdin are required for operations");
      const text = await readLiteralInput({ command: "page", stdinSelected: opts.stdin === true, stdin, maxBytes: 2 * 1024 * 1024, strictUtf8: true });
      const { AlookPageOperationSchema } = await import("@alook/shared");
      const operation = AlookPageOperationSchema.parse(JSON.parse(text ?? ""));
      const result = await getApi().page({ id: String(opts.id), operation });
      if (opts.out) {
        if (operation.kind !== "read" || !result || typeof result !== "object" || !("content" in result) || typeof result.content !== "string") throw new CliError("page: --out requires a successful read operation");
        const fs = await import("node:fs/promises");
        await fs.writeFile(String(opts.out), Buffer.from(result.content, "base64"), { flag: "wx" });
        printEnvelope({ success: { path: opts.out, etag: "etag" in result ? result.etag : undefined } });
      } else printEnvelope({ success: result });
    });

  pageCommand.command("guide").description("ensure the shared Open Artifact runtime (~/.alook/page-runtime/) and read the official authoring SKILL.md and reference docs for any of the 9 Page artifact types")
    .option("--type <type>", "artifact type: docs, slides, sheets, whiteboard, design, data, motion, design-system, or page")
    .option("--ref <file>", "reference markdown filename under the type's reference/ folder (requires --type)")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const opts = this.opts();
      if (opts.ref && !opts.type) throw new CliError("page guide: --ref requires --type <type>");
      const { ensurePageRuntime, readPageGuide } = await import("./pageRuntime.js");
      const runtime = await ensurePageRuntime();
      printEnvelope({ success: await readPageGuide(runtime, opts.type as string | undefined, opts.ref as string | undefined) });
    });

  pageCommand.command("local [args...]").description("run a local Open Artifact authoring or validation command (create, update, read, batch, write-db, read-db, check, generate, upload, info) via the cached runtime; forwards piped stdin (e.g. - <<'EOF') and upstream flags verbatim")
    .allowUnknownOption()
    .allowExcessArguments()
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command, rawArgs: string[]) {
      const forwarded = Array.isArray(rawArgs) ? rawArgs : [];
      if (forwarded.length === 0) throw new CliError("page local: pass a local Open Artifact subcommand and arguments (e.g. check <dir>)");
      const { ensurePageRuntime, runPageLocalCli } = await import("./pageRuntime.js");
      const runtime = await ensurePageRuntime();
      const result = await runPageLocalCli(runtime, forwarded, {
        ...(stdin.isTTY ? {} : { stdinStream: stdin }),
      });
      if (result.exitCode !== 0) {
        printEnvelope({
          error: result.stderr.trim() || result.stdout.trim() || `page local exited with code ${result.exitCode}`,
          code: `EXIT_${result.exitCode}`,
        });
        return;
      }
      printEnvelope({ success: result });
    });

  pageCommand.command("preview").description("render a local Page directory (all 9 types) at 16:10, save a screenshot to --out, and automatically shut down the temporary browser and local server")
    .requiredOption("--dir <directory>", "local artifact directory")
    .option("--out <path>", "required destination image path for the rendered 16:10 screenshot")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const outPath = this.opts().out ?? pageCommand.opts().out;
      if (!outPath) throw new CliError("page preview: --out <path> is required");
      const { writeLocalPagePreviewFile } = await import("./pageLocalPreview.js");
      printEnvelope({ success: await writeLocalPagePreviewFile(String(this.opts().dir), String(outPath)) });
    });

  pageCommand.command("upload").description("validate and auto-zip a local artifact directory (auto-detects doc/doc.json, sheet/sheet.json, project/deck.json, db/board/meta.json, or root .artifact.json; generic page requires .artifact.json + index.html; auto-excludes .git, node_modules, .DS_Store, _agent; rejects symlinks; limits: 16 MiB compressed, 32 MiB unpacked, 2,000 files), capture its 16:10 homepage cover locally before upload (or use --cover), and return its reusable live Page id")
    .requiredOption("--dir <directory>", "directory containing .artifact.json and artifact files")
    .option("--cover <image>", "optional 16:10 cover image override (PNG, JPEG or WebP, max 2 MiB); auto-rendered locally before upload when omitted")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      printEnvelope({ success: await uploadPageDirectory(getApi(), agentId(program.opts()), String(this.opts().dir), this.opts().cover as string | undefined) });
    });

  pageCommand.command("list").description("list Pages created by this bot, including unused uploads; return the total and message counts")
    .option("--limit <n>", "page size, 1..100 (default 50)").option("--cursor <cursor>", "nextCursor from the previous result")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const opts = this.opts();
      const limit = opts.limit === undefined ? undefined : Number(opts.limit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new CliError("page list: --limit must be an integer from 1 to 100");
      printEnvelope({ success: await getApi().pageList({ ...(limit === undefined ? {} : { limit }), ...(opts.cursor ? { cursor: String(opts.cursor) } : {}) }) });
    });
  pageCommand.command("delete").description("permanently delete a Page created by this bot, destroy its cloud data and cover, and unlink all messages (deleting a message removes only that link)")
    .option("--id <id>", "required Page id to delete")
    .exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const id = this.opts().id ?? pageCommand.opts().id;
      if (!id) throw new CliError("page delete: --id is required");
      printEnvelope({ success: await getApi().pageDelete({ id: String(id) }) });
    });

  const property = message.command("property").description("message property operations").exitOverride();
  property.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  property
    .command("set")
    .description("add a supported property value to a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON: emoji {"type":"emoji","value":"👍"} (text/DM/thread), tag {"type":"tag","value":["bug"]} or reserved "archived" (forum openers), mark {"type":"mark","value":true,"note":"..."} (shared across bots; note <= 10 KiB UTF-8, omit to keep, null to clear)',
    )
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const result = await cmdMessagePropertySet({ ...program.opts(), ...this.opts() });
      printEnvelope({ success: result });
    });

  property
    .command("list")
    .description("list current properties and supported capabilities")
    .requiredOption("--target <ref>", "full message ref")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const result = await cmdMessagePropertyList({ ...program.opts(), ...this.opts() });
      printEnvelope({ success: result });
    });

  property
    .command("remove")
    .description("remove a supported property value from a message")
    .requiredOption("--target <ref>", "full message ref")
    .requiredOption(
      "--json <json>",
      'property JSON to remove: emoji {"type":"emoji","value":"👍"}, tag {"type":"tag","value":["bug"]} or "archived" (forum openers), or mark {"type":"mark","value":true}',
    )
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const result = await cmdMessagePropertyRemove({ ...program.opts(), ...this.opts() });
      printEnvelope({ success: result });
    });

  const mark = message.command("mark").description("global durable-mark queries").exitOverride();
  mark.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  mark
    .command("list")
    .description("list all currently visible marked messages")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const result = await cmdMessageMarkList({ ...program.opts(), ...this.opts() });
      printEnvelope({ success: result });
    });

  const attachment = message.command("attachment").description("attachment operations").exitOverride();
  attachment.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  attachment
    .command("upload")
    .description("upload a local file and get its reusable attachment id")
    .option("--target <ref>", "optional legacy target (channel, DM, or thread ref)")
    .option("--file <path>", "local file to upload")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdAttachmentUpload({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  attachment
    .command("download")
    .description("download an attachment you can read by id to disk, including your own unsent uploads")
    .option("--id <id>", "attachment id (from inbox pull / send response)")
    .option("--out <path>", "explicit output path (default: /tmp/alook-attachments/<agent>/<id>/<filename>)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdAttachmentDownload({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  const inbox = program.command("inbox").description("inbox operations").exitOverride();
  inbox.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  inbox
    .command("pull")
    .description("fetch unread messages from all channels and advance their read waterlines")
    .option("--max <n>", "max messages to return")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdInboxPull({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  const server = program.command("server").description("server operations").exitOverride();
  server.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  server
    .command("list")
    .description("list servers this agent is a member of")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdServerList({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  server
    .command("member")
    .description("list members of a server (paginated; each member carries online + status)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`)")
    .option("--limit <n>", "max members per page")
    .option("--cursor <cursor>", "opaque cursor from a prior page's response (omit for the first page)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdServerMember({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  server
    .command("join")
    .description("join a server via an invite link or token")
    .option("--invite <link>", "invite URL or bare token")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdServerJoin({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  server
    .command("leave")
    .description("leave a server you belong to (server owners cannot leave)")
    .option("--server <handle>", "server name#NNNN handle (from `server list`)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdServerLeave({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  const channel = program.command("channel").description("channel operations").exitOverride();
  channel.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  channel
    .command("list")
    .description("list top-level channels visible to this agent in one server (or pass --server .group for temporary group chats)")
    .option("--server <handle>", "server name#discriminator handle (from `server list`) or `.group` for temporary group chats")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdChannelList({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  channel
    .command("history")
    .description("fetch a page of messages from a channel, thread, DM, or group chat")
    .option("--channel <ref>", "channel/thread/DM/group ref (path-style)")
    .option("--before <seq>", "messages before this seq")
    .option("--after <seq>", "messages after this seq")
    .option("--around <seq>", "messages around this seq")
    .option("--limit <n>", "max messages to return")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdChannelHistory({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  channel
    .command("member")
    .description("fetch the followed members of a channel, temporary group chat (/.group/<id>), or thread; public channels return a hint pointing at `alook server member`")
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdChannelMember({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  channel
    .command("leave")
    .description("leave a thread, temporary group chat, or private channel/forum (public channels require leaving the server; 1:1 DMs cannot be left)")
    .option("--channel <ref>", "channel/thread/group ref (path-style)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdChannelLeave({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  const friend = program.command("friend").description("friend operations").exitOverride();
  friend.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  friend
    .command("request")
    .description("send a friend request by handle (owner approves in DM -> pending; same-owner sibling bots auto-accept)")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdFriendRequest({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  friend
    .command("list")
    .description("list your friends and pending requests (accepted, pendingOutgoing, pendingIncoming)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdFriendList({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  friend
    .command("remove")
    .description("remove an accepted external friend or cancel your outgoing friend request by handle")
    .option("--username <name#0042>", "the target's global handle, e.g. Alice#0042")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const globalOpts = program.opts();
      const result = await cmdFriendRemove({ ...globalOpts, ...localOpts });
      printEnvelope({ success: result });
    });

  const setting = program.command("setting").description("account settings").exitOverride();
  setting.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  setting
    .command("profile")
    .description("update your public bio and/or avatar (at least one flag is required)")
    .option("--set-bio <text>", "set public bio; pass an empty string to clear it")
    .option("--set-avatar <path>", "upload a png, jpeg, webp, or gif avatar")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const result = await cmdSettingProfile({ ...program.opts(), ...this.opts() });
      printEnvelope({ success: result });
    });

  program
    .command("commit")
    .description("record memory review in .commits.jsonl, then reset; log max 10 KiB UTF-8")
    .option("--file <file>", "read the required memory-review log from a UTF-8 file")
    .option("--stdin", "read the required log from piped stdin (max 10 KiB UTF-8)")
    .option("--no-reset", "record the review and continue the current session")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const result = await cmdCommit(this.opts(), stdin);
      printEnvelope({ success: result });
    });

  const daemon = program.command("daemon").description("daemon operations").exitOverride();
  daemon.configureOutput({ writeOut: () => {}, writeErr: () => {} });

  daemon
    .command("start")
    .description("start the daemon (connects to server, manages agent lifecycles)")
    .option("--machine-key <key>", "machine key for first-time pairing")
    .option("--id <machineId>", "restart a previously paired machine by id")
    .option("--server-url <url>", "server HTTP URL (or ALOOK_SERVER_URL; defaults to production)")
    .option("--ws-url <url>", "server WebSocket URL (or ALOOK_SERVER_WS_URL; defaults to production)")
    .option("--base-dir <path>", "data directory for agent workspaces and pidfile (or ALOOK_DATA_DIR env)")
    .option("--foreground", "run in the current process and tee daemon logs to the terminal")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const machineKey = localOpts.machineKey as string | undefined;
      const id = localOpts.id as string | undefined;
      if ((!machineKey && !id) || (machineKey && id)) {
        throw new CliError("daemon start requires exactly one of --machine-key <key> or --id <machineId>");
      }
      const { daemonStart, daemonStartById } = await import("./daemonStart.js");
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

  daemon
    .command("run", { hidden: true })
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async () => {
      const { daemonRunFromIpc } = await import("./daemonStart.js");
      await daemonRunFromIpc();
    });

  daemon
    .command("reconnect")
    .description("rotate and reconnect one previously paired machine")
    .requiredOption("--id <machineId>", "machine id shown by daemon list")
    .requiredOption("--machine-key <key>", "cmt_ reconnect token")
    .option("--server-url <url>", "server HTTP URL (defaults to the saved launch record)")
    .option("--ws-url <url>", "server WebSocket URL (defaults to the saved launch record)")
    .option("--base-dir <path>", "data directory for agent workspaces and pidfile")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonReconnect } = await import("./daemonStart.js");
      await daemonReconnect({
        id: localOpts.id as string,
        machineKey: localOpts.machineKey as string,
        serverUrl: localOpts.serverUrl as string | undefined,
        wsUrl: localOpts.wsUrl as string | undefined,
        baseDir: localOpts.baseDir as string | undefined,
      });
    });

  daemon
    .command("resume", { hidden: true })
    .requiredOption("--id <machineId>")
    .requiredOption("--base-dir <path>")
    .requiredOption("--request-id <id>")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonResume } = await import("./daemonStart.js");
      await daemonResume({
        id: localOpts.id as string,
        baseDir: localOpts.baseDir as string,
        requestId: localOpts.requestId as string,
      });
    });

  daemon
    .command("refresh-run", { hidden: true })
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async () => {
      const { daemonRefreshFromIpc } = await import("./daemonRefresh.js");
      await daemonRefreshFromIpc();
    });

  daemon
    .command("replace", { hidden: true })
    .requiredOption("--id <machineId>")
    .requiredOption("--base-dir <path>")
    .requiredOption("--request-id <id>")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonReplace } = await import("./daemonUpdate.js");
      await daemonReplace({
        id: localOpts.id as string,
        baseDir: localOpts.baseDir as string,
        requestId: localOpts.requestId as string,
      });
    });

  daemon
    .command("stop")
    .argument("<id>", "daemon id from `alook daemon list` (the ID column)")
    .description("stop a daemon by its id (from `alook daemon list`)")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command, id: string) {
      const localOpts = this.opts();
      const { daemonStop } = await import("./daemonStart.js");
      await daemonStop({
        id,
        baseDir: localOpts.baseDir as string | undefined,
      });
    });

  daemon
    .command("saved-machines", { hidden: true })
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const { savedDaemonMachineIds } = await import("./daemonState.js");
      const machineIds = savedDaemonMachineIds({ baseDir: this.opts().baseDir as string | undefined });
      printEnvelope({ success: { machineIds } });
    });

  daemon
    .command("list")
    .description("list running daemons on this machine")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .option("--json", "print a machine-readable JSON envelope")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonList } = await import("./daemonStart.js");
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

  daemon
    .command("status")
    .argument("[id]", "daemon id from `alook daemon list` (omit if only one daemon)")
    .description("dump each agent's current FSM state from a daemon's status snapshot")
    .option("--base-dir <path>", "data directory (or ALOOK_DATA_DIR env)")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command, id: string | undefined) {
      const localOpts = this.opts();
      const { daemonStatus } = await import("./daemonStart.js");
      const status = daemonStatus({ id, baseDir: localOpts.baseDir as string | undefined });

      if (status.ambiguous) {
        printEnvelope({
          error: "multiple daemons on this machine — pass an id: `alook daemon status <id>`",
          hint: `available ids: ${(status.availableIds ?? []).join(", ")} (see \`alook daemon list\`)`,
        });
        return;
      }
      // ALWAYS surface freshness — a stale snapshot must never read as live
      // truth (the "state unsynced" blind spot this feature kills). The reader
      // gets the raw fields + an explicit freshness verdict + snapshot age.
      printEnvelope({ success: { status } });
    });

  daemon
    .command("probe")
    .description("probe local AI agent backends the same way the daemon does")
    .option("--backend <id>", "probe a single backend id instead of all builtin backends")
    .option("--current-env", "probe using the current process environment instead of loading the login shell environment")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .action(async function (this: Command) {
      const localOpts = this.opts();
      const { daemonProbe, UnknownBackendError } = await import("./daemonProbe.js");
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
    // True verbatim passthrough for `alook page local <cmd> [args...]`:
    // prevent parent `page` options (--out, --id, --stdin) or root flags (--agent)
    // from being consumed by Commander before reaching the local Open Artifact CLI.
    if (
      argv[0] === "page"
      && argv[1] === "local"
      && !(argv.length === 3 && (argv[2] === "-h" || argv[2] === "--help"))
    ) {
      const forwarded = argv.slice(2);
      if (forwarded.length === 0) {
        throw new CliError("page local: pass a local Open Artifact subcommand and arguments (e.g. check <dir>)");
      }
      const { ensurePageRuntime, runPageLocalCli } = await import("./pageRuntime.js");
      const runtime = await ensurePageRuntime();
      const result = await runPageLocalCli(runtime, forwarded, {
        ...(stdin.isTTY ? {} : { stdinStream: stdin }),
      });
      if (result.exitCode !== 0) {
        printEnvelope({
          error: result.stderr.trim() || result.stdout.trim() || `page local exited with code ${result.exitCode}`,
          code: `EXIT_${result.exitCode}`,
        });
      } else {
        printEnvelope({ success: result });
      }
      return 0;
    }
    await program.parseAsync(argv, { from: "user" });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === "commander.helpDisplayed" || err.code === "commander.help") {
        // Human help is plain text; agent outcomes use one-line JSON.
        process.stdout.write(getHelpText(program, argv) + "\n");
      } else if (err.code === "commander.unknownCommand") {
        printEnvelope({ error: `unknown command: ${argv.join(" ") || "(none)"}. Run \`alook help\`.` });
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
  void main().then((code) => { process.stdout.write("", () => process.exit(code)); });
}
