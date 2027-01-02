import type { Command } from "commander";
import { randomUUID } from "node:crypto";
import {
  EMAIL_BODY_MAX_LENGTH,
  EMAIL_MAX_ATTACHMENTS,
  isEmailReplyRef,
  parseEmailReplyRefPlatform,
} from "@alook/shared/email-trigger-contract";
import type { SendResponse, ServerApi } from "../server/contract.js";
import {
  LOCAL_CLONES_MAX_TEXT_BYTES,
  formatCanonicalMessageRef,
  formatRef,
  isLocalClonesRef,
  parseFullMessageRef,
  parseRef,
} from "../server/contract.js";
import { MESSAGE_SEND_STDIN_POLICY } from "../drivers/system-prompt.js";
import { readBoundedRegularFileUtf8 } from "../util/security.js";
import { withTransientMutationRetry } from "./transient-mutation-retry.js";
import { silentCommand } from "./command-helpers.js";
import { formatDraftSavedHint, saveStdinDraft } from "./stdin-draft.js";
import {
  CliError,
  type CliInputStream,
  agentId,
  contentTypeFromFilename,
  createJsonAction,
  getApi,
  parseAckBeaconOption,
  readLiteralInput,
  stripMalformedAlookHeredocTail,
} from "./cli-runtime.js";

const CLIENT_WARN_MESSAGE_BODY_BYTES = 1024;
const CLIENT_MAX_MESSAGE_BODY_BYTES = 1536;
const CLIENT_MAX_STDIN_READ_BYTES = 64 * 1024;

function formatMessageBodyLengthWarning(textBytes: number): string {
  return (
    `Warning: message body is ${textBytes} bytes (over the 1 KiB / ${CLIENT_WARN_MESSAGE_BODY_BYTES}-byte norm — `
    + "too long). Sent this time; keep future chat messages <= 1 KiB and move long prose/logs to a .md "
    + "attachment, Interactive UI (--ui), or Alook Page."
  );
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

/**
 * Send or forward with a bounded, same-nonce internal retry (mutation-idempotency
 * plan, ② CLI). The `nonce` is generated ONCE by the caller and reused across
 * every attempt, so a "committed-but-response-lost" send is absorbed here — the
 * server dedupes on (author, nonce) and returns the canonical message — instead
 * of surfacing as an error the agent would naively re-run (creating a
 * duplicate). Only transient TRANSPORT errors are retried; business outcomes
 * (blocked return / thrown 4xx) pass straight through. Bounded so a genuinely
 * down gateway can't hang the agent: after the attempts are spent we throw the
 * real error. A lost response can still hide a committed send; a fresh nonce
 * would not preserve the same-send deduplication.
 */
function isChannelNotAlignedError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as Error & { code?: unknown; status?: unknown };
  if (e.code === "channel_not_aligned") return true;
  return e.status === 409 && /channel not aligned/i.test(e.message);
}

function saveDraftHint(
  stdinDraftText: string | undefined,
  options: { truncatedMaxBytes?: number; alignmentPullCmd?: string; existingHint?: string } = {},
): string | undefined {
  if (!stdinDraftText) return options.existingHint;
  const draftPath = saveStdinDraft(stdinDraftText);
  if (!draftPath) return options.existingHint;
  return formatDraftSavedHint(draftPath, options);
}

async function readSendLiteralInput(args: {
  command: string;
  stdinSelected: boolean;
  stdin: CliInputStream;
  filePath?: string;
  maxBytes: number;
  strictUtf8?: boolean;
  utf8ErrorLabel?: string;
  formatMaxBytesError?: () => string;
}): Promise<string | undefined> {
  let truncatedPrefix: string | undefined;
  try {
    return await readLiteralInput({
      command: args.command,
      stdinSelected: args.stdinSelected,
      stdin: args.stdin,
      filePath: args.filePath,
      fileOption: "--file",
      maxBytes: args.maxBytes,
      strictUtf8: args.strictUtf8,
      utf8ErrorLabel: args.utf8ErrorLabel,
      ...(args.stdinSelected ? { onStdinTruncated: (prefix) => { truncatedPrefix = prefix; } } : {}),
    });
  } catch (err) {
    if (err instanceof CliError && err.message.includes(`exceeds ${args.maxBytes} UTF-8 bytes`)) {
      const hint = args.stdinSelected
        ? saveDraftHint(truncatedPrefix, { truncatedMaxBytes: args.maxBytes, existingHint: err.hint })
        : err.hint;
      if (args.formatMaxBytesError) throw new CliError(args.formatMaxBytesError(), hint);
      err.hint = hint;
    }
    throw err;
  }
}

export async function dispatchCommunitySend(
  channel: string,
  ack: string | undefined,
  run: () => Promise<SendResponse>,
  extraHint?: string,
  stdinDraftText?: string,
): Promise<unknown> {
  const pullCmd = ack ? `alook inbox pull --ack ${ack}` : "alook inbox pull";
  let res: SendResponse;
  try {
    res = await withTransientMutationRetry(run);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "duplicate_message") {
      (err as Error & { hint?: string }).hint =
        "If this message really needs to be sent, retry with --force. "
        + "This only bypasses duplicate detection; channel alignment is still required.";
    } else if (stdinDraftText && isChannelNotAlignedError(err)) {
      const typed = err as Error & { hint?: string };
      const mergedHint = saveDraftHint(stdinDraftText, {
        alignmentPullCmd: pullCmd,
        existingHint: typed.hint,
      });
      if (mergedHint) typed.hint = mergedHint;
    }
    throw err;
  }
  if (res.state === "blocked") {
    throw new CliError(
      `channel not aligned: ${res.unreadCount} unread message(s) in ${channel} `
        + `(latest ${formatCanonicalMessageRef(channel, res.latestSeq)}). `
        + `Run \`${pullCmd}\` and READ the new messages before deciding whether to resend, `
        + "adjust, or skip your message.",
      saveDraftHint(stdinDraftText, { alignmentPullCmd: pullCmd }),
    );
  }
  const sent = `${res.message.channel}${res.message.seq}`;
  const hint = [res.hint, extraHint].filter(Boolean).join(" ");
  const pii = {
    ...(res.pii?.triggeredFilters.length ? { pii: res.pii } : {}),
    ...(res.message.content.pages?.length ? { pages: res.message.content.pages } : {}),
  };
  return { sent, ...(hint ? { hint } : {}), ...pii };
}

function dispatchSend(
  api: ServerApi,
  channel: string,
  req: Parameters<ServerApi["send"]>[0],
  extraHint?: string,
  stdinDraftText?: string,
): Promise<unknown> {
  return dispatchCommunitySend(channel, req.ack, () => api.send(req), extraHint, stdinDraftText);
}

async function cmdMessageSend(opts: Record<string, unknown>, stdin: CliInputStream): Promise<unknown> {
  const api = getApi();
  const channel = opts.target as string | undefined;
  const externalRef = (opts.externalRef as string | undefined)?.trim();
  const rawAttachments = Array.isArray(opts.attachment) ? (opts.attachment as unknown[]) : [];
  const attachmentIds = rawAttachments.map((value) => {
    const id = String(value).trim();
    if (!id) {
      throw new CliError(
        "message send: --attachment <id> must be a non-empty attachment id",
        "Upload a file first with `alook message attachment upload --file <path>` and pass the returned id to `-a <id>`.",
      );
    }
    return id;
  });
  const ack = parseAckBeaconOption(opts.ack, "message send");

  const uiFile = typeof opts.ui === "string" && opts.ui.trim() ? opts.ui.trim() : undefined;
  const stdinSelected = opts.stdin === true;
  const rawFile = opts.file;
  const filePath = typeof rawFile === "string" && rawFile.trim() ? rawFile : undefined;
  if (rawFile !== undefined && !filePath) {
    throw new CliError("message send: --file <path> must be a non-empty file path");
  }
  if (stdinSelected && filePath !== undefined) {
    throw new CliError("message send: --stdin and --file are mutually exclusive");
  }
  if (!stdinSelected && filePath === undefined) {
    throw new CliError(
      "message send: pass either --stdin or --file <path> for the UTF-8 message body",
      "Pipe via quoted heredoc (--stdin <<'EOF') or pass a UTF-8 file "
        + "(--file <path>; recommended on Windows PowerShell).",
    );
  }
  const sourceLabel = filePath !== undefined ? "--file" : "--stdin";

  if (externalRef && channel) {
    throw new CliError("message send: --external-ref and --target are mutually exclusive");
  }
  if (externalRef) {
    if (opts.ask === true) throw new CliError("message send: cannot combine --external-ref with --ask");
    if (opts.page) throw new CliError("message send: cannot combine --external-ref with --page");
    if (uiFile) throw new CliError("message send: cannot combine --external-ref with --ui");
    if (opts.reply !== undefined && opts.reply !== "") throw new CliError("message send: cannot combine --external-ref with --reply");
    if (ack !== undefined) throw new CliError("message send: cannot combine --external-ref with --ack");
    const isEmailRef = isEmailReplyRef(externalRef);
    const maxAttachments = isEmailRef ? EMAIL_MAX_ATTACHMENTS : 4;
    const maxBodyBytes = isEmailRef ? EMAIL_BODY_MAX_LENGTH : 4096;
    if (attachmentIds.length > maxAttachments) {
      throw new CliError(`message send --external-ref: at most ${maxAttachments} --attachment flags are allowed per send`);
    }
    if (!api.externalSend) throw new CliError("message send: --external-ref is unavailable in this environment");
    const literalText = await readSendLiteralInput({
      command: "message send --external-ref",
      stdinSelected,
      stdin,
      filePath,
      maxBytes: maxBodyBytes,
    });
    const text = stripMalformedAlookHeredocTail(literalText ?? "").trim();
    if (!text && (isEmailRef || attachmentIds.length === 0)) {
      throw new CliError(
        isEmailRef
          ? `message send --external-ref: ${sourceLabel} must contain non-empty email reply text`
          : `message send --external-ref: ${sourceLabel} must contain text unless --attachment <id> is present`,
      );
    }
    const sendPayload = {
      externalRef,
      text,
      ...(attachmentIds.length > 0 ? { attachments: attachmentIds } : {}),
    };
    const res = isEmailRef
      ? await api.externalSend!(sendPayload)
      : await withTransientMutationRetry(() => api.externalSend!(sendPayload));
    const resolvedRef = ("externalRef" in res && res.externalRef) ? res.externalRef : externalRef;
    const resolvedPlatform =
      ("platform" in res && res.platform)
        ? res.platform
        : parseEmailReplyRefPlatform(externalRef) ?? undefined;
    const pii = res.pii?.triggeredFilters.length ? { pii: res.pii } : {};

    if (res.state === "approval_pending") {
      return {
        state: "approval_pending",
        externalRef: resolvedRef,
        ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
        approvalId: res.approvalId,
        ...(res.approvalRef ? { approvalRef: res.approvalRef } : {}),
        expiresAt: res.expiresAt,
        digest: res.digest,
        summary: res.summary,
        triggerId: res.triggerId,
        ...pii,
      };
    }

    return {
      ...(isEmailRef ? { state: "sent" as const } : {}),
      sent: resolvedRef,
      ...(resolvedPlatform ? { platform: resolvedPlatform } : {}),
      ...("messageId" in res && res.messageId ? { messageId: res.messageId } : {}),
      ...("threadId" in res && res.threadId ? { threadId: res.threadId } : {}),
      ...("accountEmail" in res && res.accountEmail ? { accountEmail: res.accountEmail } : {}),
      ...("triggerId" in res && res.triggerId ? { triggerId: res.triggerId } : {}),
      ...("attachmentCount" in res && res.attachmentCount !== undefined ? { attachmentCount: res.attachmentCount } : {}),
      ...("failedAttachments" in res && res.failedAttachments?.length
        ? { failedAttachments: res.failedAttachments }
        : {}),
      ...pii,
    };
  }

  const agent = agentId(opts);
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
    if (uiFile) throw new CliError("message send: cannot combine --ask with --ui");
    if (attachmentIds.length > 0) {
      throw new CliError("message send --ask: cannot combine --ask with --attachment");
    }
    const { DECISION_CARD_MAX_BYTES, parseDecisionCardCliInput } = await import("@alook/shared");
    const rawBody = await readSendLiteralInput({
      command: "message send --ask",
      stdinSelected,
      stdin,
      filePath,
      maxBytes: DECISION_CARD_MAX_BYTES,
      strictUtf8: true,
      utf8ErrorLabel: "valid UTF-8 JSON",
    });
    const cleaned = stripMalformedAlookHeredocTail(rawBody ?? "").trim();
    if (!cleaned) {
      throw new CliError(`message send --ask: ${sourceLabel} must contain a JSON decision card payload`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch {
      throw new CliError(`message send --ask: ${sourceLabel} must be valid UTF-8 JSON`);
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
    }, undefined, stdinSelected ? cleaned : undefined);
  }

  const isLocalTarget = isLocalClonesRef(channel);
  const stdinMaxBytes = isLocalTarget ? LOCAL_CLONES_MAX_TEXT_BYTES : CLIENT_MAX_STDIN_READ_BYTES;
  const literalText = await readSendLiteralInput({
    command: "message send",
    stdinSelected,
    stdin,
    filePath,
    maxBytes: stdinMaxBytes,
    formatMaxBytesError: () =>
      isLocalTarget
        ? `message send: ${sourceLabel} body exceeds 256 KiB (${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) `
          + "limit for local clone chat. Write long content to a file or upload an attachment instead."
        : `message send: ${sourceLabel} body exceeds ${CLIENT_MAX_MESSAGE_BODY_BYTES} bytes `
          + `(read stopped at ${CLIENT_MAX_STDIN_READ_BYTES} bytes). Rewrite it before retrying.\n\n`
          + MESSAGE_SEND_STDIN_POLICY,
  });
  const text = stripMalformedAlookHeredocTail(literalText ?? "");
  const textBytes = Buffer.byteLength(text, "utf8");
  if (!isLocalTarget && textBytes > CLIENT_MAX_MESSAGE_BODY_BYTES) {
    throw new CliError(
      `message send: ${sourceLabel} body is ${textBytes} bytes; max ${CLIENT_MAX_MESSAGE_BODY_BYTES}. ` +
        `Rewrite it before retrying.\n\n${MESSAGE_SEND_STDIN_POLICY}`,
      stdinSelected ? saveDraftHint(text) : undefined,
    );
  }
  if (isLocalTarget && textBytes > LOCAL_CLONES_MAX_TEXT_BYTES) {
    throw new CliError(
      `message send: ${sourceLabel} body is ${textBytes} bytes; max 256 KiB `
        + `(${LOCAL_CLONES_MAX_TEXT_BYTES} UTF-8 bytes) for local clone chat.`,
    );
  }
  const bodyLengthWarning = !isLocalTarget && textBytes > CLIENT_WARN_MESSAGE_BODY_BYTES
    ? formatMessageBodyLengthWarning(textBytes)
    : undefined;

  const hasText = text.trim().length > 0;
  if (!hasText && attachmentIds.length === 0 && !uiFile) {
    throw new CliError(
      `message send: ${sourceLabel} must contain text unless --attachment <id> or --ui <file> is present`,
    );
  }

  let page: { id: string } | undefined;
  if (opts.page) {
    if (uiFile) throw new CliError("message send: cannot combine --page with --ui");
    const value = String(opts.page);
    if (!/^page_[A-Za-z0-9_-]{1,123}$/.test(value)) {
      throw new CliError("message send: --page requires a Page id from page upload");
    }
    page = { id: value };
  }

  let finalText = text ?? "";
  let uiAttachmentId: string | undefined;
  if (uiFile) {
    if (isLocalTarget) {
      throw new CliError("message send --ui: interactive UI cards are not supported in local clone chat");
    }
    const { MAX_GENUI_BYTES, isGenUiFile } = await import("@alook/shared/genui-preview");
    const { preflightGenUiSource } = await import("@alook/shared/genui-evaluator");
    const pathMod = await import("node:path");
    const filename = pathMod.basename(uiFile);
    const contentType = contentTypeFromFilename(filename);
    if (!isGenUiFile(filename, contentType)) {
      throw new CliError(
        `message send --ui: file "${filename}" must end with .jsx, .ui, or .genui`,
        "Save your GenUI component to a .jsx file and retry.",
      );
    }
    const source = readBoundedRegularFileUtf8(uiFile, MAX_GENUI_BYTES);
    if (source === null) {
      throw new CliError(
        `message send --ui: cannot read "${uiFile}" (missing, symlink/non-regular file, or exceeds ${MAX_GENUI_BYTES} bytes)`,
      );
    }
    const check = preflightGenUiSource(source);
    if (!check.ok) {
      throw new CliError(`message send --ui: ${check.error}`, check.hint);
    }
    const uploaded = await api.attachmentUpload({
      agentId: agent,
      file: { data: new Uint8Array(Buffer.from(source, "utf8")), filename, contentType },
    });
    uiAttachmentId = uploaded.id;
    if (!attachmentIds.includes(uploaded.id)) attachmentIds.push(uploaded.id);
    const marker = `[alook-ui](${uploaded.id})`;
    if (!finalText.includes(marker)) {
      finalText = finalText.trim().length > 0 ? `${finalText.trimEnd()}\n\n${marker}` : marker;
    }
  }

  const nonce = randomUUID();
  const result = await dispatchSend(api, channel, {
    agentId: agent,
    channel,
    content: { text: finalText },
    ...(page ? { page } : {}),
    attachments: attachmentIds.length > 0 ? attachmentIds : undefined,
    replyToSeq,
    nonce,
    ...(ack ? { ack } : {}),
    ...(opts.force === true ? { force: true } : {}),
  }, bodyLengthWarning, stdinSelected ? text : undefined);
  return uiAttachmentId && result && typeof result === "object"
    ? { ...(result as Record<string, unknown>), uiAttachmentId }
    : result;
}

export function registerMessageSendCommand(message: Command, program: Command, stdin: CliInputStream): void {
  const jsonAction = createJsonAction(program);

  silentCommand(
    message,
    "send",
    "send plain text (max 1 KiB Alook / 4 KiB IM / 64 KiB email / 256 KiB /.local/* via --stdin), an interactive UI card (--ui <file>), a decision card (--ask, max 8 KiB JSON), an Alook Page (Doc/Slides/Dashboard/Skill/HTML/Game, --page), attachments (-a), or an external IM/email reply (--external-ref); pass --ack <id> to align in one step",
  )
    .option("--target <ref>", "destination conversation ref without trailing #N (e.g. /demo#1234/general, /demo#1234/general/#10, /.dm/alice#0001, /.group/<id>, or /.local/clones/#1)")
    .option(
      "--external-ref <ref>",
      "external IM (`ext_tg_*`, `ext_fs_*`, `ext_lk_*`, `ext_sl_*`, `ext_wx_*`, max 4 KiB / 4 attachments) or email reply ref (`ext_gm_*`, max 64 KiB UTF-8 / 10 attachments / 18 MiB cumulative raw bytes; replies to sender only; use `alook mail send` for Cc/Bcc/custom To or Subject; mutually exclusive with --target). Email replies return `state: \"sent\" | \"approval_pending\"` — if `approval_pending`, a confirmation card was sent to owner DM: do NOT retry, tell the owner to approve in DM (no automatic wakeup/reply is sent back to the bot after owner decision). Local PII filters check subject, body, recipients, and attachments and block on match/error (`alook pii list`). Use `alook mail draft` for safe drafts",
    )
    .option(
      "--stdin",
      "read UTF-8 message body from non-TTY stdin (mutually exclusive with --file; "
        + "max 1 KiB Alook, 4 KiB IM, 64 KiB email, 8 KiB JSON with --ask, or 256 KiB in /.local/*)",
    )
    .option(
      "--file <path>",
      "read UTF-8 message body from a local file (recommended on Windows PowerShell; mutually exclusive with --stdin)",
    )
    .option(
      "--page <id>",
      "attach or forward an uploaded Alook Page (Doc, Slides, Dashboard, Skill, HTML, or Game) by id across channels without re-uploading",
    )
    .option(
      "--ui <file>",
      "validate locally, upload, and embed an interactive UI file (.jsx/.ui/.genui, <= 256 KiB) in one step; mutually exclusive with --ask, --page, and --external-ref",
    )
    .option(
      "--ask",
      'send a structured decision card from UTF-8 JSON on --stdin (max 8 KiB; required: summary 1-240 chars, questions with recommended: true option; optional: mentions, header), e.g. {"summary":"Pick next step","questions":[{"header":"Priority","question":"Where should we start?","options":[{"label":"Add dev bot","recommended":true},{"label":"Ship now"}]}]}',
    )
    .option(
      "-a, --attachment <id>",
      "attach an uploaded item by id (repeatable — order = message order)",
      (v, prev: string[] = []) => [...prev, v],
      [] as string[],
    )
    .option("--force", "bypass duplicate detection only; channel alignment and other send checks still apply")
    .option("--reply <msg_ref|seq>", 'quote a message in --target by msg_ref (e.g. "/demo#1234/general#37")')
    .option("--ack <id>", "acknowledge an inline delivery beacon (e.g. a7f2) in the same request (acknowledges the delivered batch)")
    .addHelpText(
      "after",
      [
        "",
        "Rules:",
        "  - Pass the body via a quoted heredoc on --stdin or a UTF-8 --file <path>, never on the command line.",
        "  - On Windows PowerShell 5.1, prefer --file <path> written as UTF-8, or set "
          + "`$OutputEncoding = [System.Text.UTF8Encoding]::new($false)` before piping into --stdin.",
        "  - Strip only the trailing #N from msg_ref for --target; pass msg_ref to --reply to quote.",
        "  - Write full refs and @mentions as plain text (never backticks, never bare #N); never paste DM, /.group/<id>, or /.local/clones refs into server channels.",
        "  - On `channel not aligned`, run `alook inbox pull` (with --ack <id> if unacked) and read new messages before deciding — never chain pull/history with send.",
        "",
        "Examples:",
        '  alook message send --target "/demo#1234/general" --ack a7f2 --reply "/demo#1234/general#42" --stdin <<\'EOF\'',
        "  @alice#0001 Done — see attached report.",
        "  EOF",
        '  alook message send --target "/demo#1234/general" -a att_123 --stdin <<\'EOF\'',
        "  Uploaded the full review.",
        "  EOF",
        '  alook message send --target "/demo#1234/general" --page page_123 --stdin <<\'EOF\'',
        "  Shared the interactive preview.",
        "  EOF",
        '  alook message send --target "/demo#1234/general" --ui /tmp/estimator.jsx --stdin <<\'EOF\'',
        "  Pick a plan below:",
        "  EOF",
      ].join("\n"),
    )
    .action(jsonAction((opts) => cmdMessageSend(opts, stdin)));
}
