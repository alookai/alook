import type { Command } from "commander";
import {
  EMAIL_BODY_MAX_LENGTH,
  EMAIL_MAX_ATTACHMENTS,
  EMAIL_MAX_RECIPIENTS,
  EMAIL_MESSAGE_LIST_DEFAULT_LIMIT,
  EMAIL_MESSAGE_LIST_MAX_LIMIT,
  EmailReplyRefSchema,
  MailDraftCreateRequestSchema,
  MailMessagesQuerySchema,
  MailSendRequestSchema,
  normalizeStrictEmailAddress,
} from "@alook/shared/email-trigger-contract";
import type { MailDraftCreateRequest, MailSendRequest } from "@alook/shared";
import type { ServerApi } from "../server/contract.js";
import { silentCommand } from "./command-helpers.js";
import {
  CliError,
  type CliInputStream,
  createJsonAction,
  getApi,
  readLiteralInput,
  resolveTargetArg,
  stripMalformedAlookHeredocTail,
} from "./cli-runtime.js";

const collect = (value: string, prev: string[] = []): string[] => [...prev, value];
const SETUP_POINTER =
  "To connect an email account, run `alook platform trigger --providers gmail` and request setup with `alook platform trigger --create`.";

function requireMailApi<K extends "mailAccounts" | "mailList" | "mailRead" | "mailDraft" | "mailSend">(
  command: string,
  method: K,
): NonNullable<ServerApi[K]> {
  const fn = getApi()[method];
  if (!fn) {
    throw new CliError(
      `${command}: local mail service is unavailable in this environment`,
      `Make sure this bot runs through the Alook daemon proxy and has a connected email account. ${SETUP_POINTER}`,
    );
  }
  return fn as NonNullable<ServerApi[K]>;
}

function parseAddressList(command: string, flag: string, rawValues: unknown): string[] | undefined {
  if (!Array.isArray(rawValues) || rawValues.length === 0) return undefined;
  const out: string[] = [];
  for (const raw of rawValues) {
    const trimmed = String(raw).trim();
    const normalized = trimmed ? normalizeStrictEmailAddress(trimmed) : null;
    if (!normalized) {
      throw new CliError(
        `${command}: invalid email address for ${flag}${trimmed ? `: "${trimmed}"` : ""}`,
        `Pass a plain email address without display names or angle brackets (e.g. ${flag} alice@example.com; repeatable up to ${EMAIL_MAX_RECIPIENTS}).`,
      );
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

async function cmdMailList(opts: Record<string, unknown>): Promise<unknown> {
  const mailList = requireMailApi("mail list", "mailList");
  const input: Record<string, unknown> = {};
  for (const key of ["account", "query", "cursor"] as const) {
    if (opts[key] !== undefined) {
      const value = String(opts[key]).trim();
      if (!value) throw new CliError(`mail list: --${key} must not be empty`);
      input[key] = value;
    }
  }
  if (opts.unread === true) input.unread = true;
  if (opts.limit !== undefined) {
    const raw = String(opts.limit).trim();
    if (!/^\d+$/.test(raw)) {
      throw new CliError(`mail list: --limit must be an integer between 1 and ${EMAIL_MESSAGE_LIST_MAX_LIMIT}`);
    }
    const n = Number.parseInt(raw, 10);
    if (n < 1 || n > EMAIL_MESSAGE_LIST_MAX_LIMIT) {
      throw new CliError(`mail list: --limit must be between 1 and ${EMAIL_MESSAGE_LIST_MAX_LIMIT} (got ${n})`);
    }
    input.limit = n;
  }
  const parsed = MailMessagesQuerySchema.safeParse(input);
  if (!parsed.success) throw new CliError(`mail list: ${parsed.error.issues[0]?.message ?? "invalid query options"}`);
  return mailList(parsed.data);
}

async function cmdMailRead(mailRefArg: string | undefined): Promise<unknown> {
  const mailRead = requireMailApi("mail read", "mailRead");
  const parsed = EmailReplyRefSchema.safeParse(mailRefArg ?? "");
  if (!parsed.success) {
    throw new CliError(
      mailRefArg?.trim()
        ? `mail read: invalid mail_ref "${mailRefArg}" — must start with ext_gm_`
        : "mail read: <mail_ref> is required (e.g. ext_gm_...)",
      "Run `alook mail list` to discover available mailRef values or use the ref from an inbound email wakeup.",
    );
  }
  return mailRead({ mailRef: parsed.data });
}

async function cmdMailCompose(mode: "draft" | "send", opts: Record<string, unknown>, stdin: CliInputStream): Promise<unknown> {
  const command = `mail ${mode}` as const;
  const invoke = mode === "draft" ? requireMailApi(command, "mailDraft") : requireMailApi(command, "mailSend");
  const to = parseAddressList(command, "--to", opts.to);
  const cc = parseAddressList(command, "--cc", opts.cc);
  const bcc = parseAddressList(command, "--bcc", opts.bcc);
  if (mode === "send" && opts.replyRef === undefined && (!to || to.length === 0)) {
    throw new CliError(
      "mail send: either --reply-ref <ref> or at least one --to <addr> is required",
      'Pass --reply-ref <ext_gm_...> (or use `alook message send --external-ref <ref> --stdin`) to reply, or pass --to <addr> and --subject "<text>" with --stdin for a new email.',
    );
  }
  const stdinSelected = opts.stdin === true;
  const filePath = typeof opts.file === "string" && opts.file.trim() ? opts.file : undefined;
  if (opts.file !== undefined && !filePath) {
    throw new CliError(`${command}: --file <path> must be a non-empty file path`);
  }
  if (!stdinSelected && filePath === undefined) {
    throw new CliError(
      `${command}: pass either --stdin or --file <path> for the plain-text UTF-8 email body`,
      `Pipe via heredoc: alook ${command} --to alice@example.com --subject "Update" --stdin <<'EOF'\nHello!\nEOF\n`
        + `Or pass a UTF-8 file: alook ${command} --to alice@example.com --subject "Update" --file body.txt`,
    );
  }
  const sourceLabel = filePath !== undefined ? "--file" : "--stdin";
  const literal = await readLiteralInput({
    command,
    stdinSelected,
    stdin,
    filePath,
    fileOption: "--file",
    maxBytes: EMAIL_BODY_MAX_LENGTH,
  });
  const text = stripMalformedAlookHeredocTail(literal ?? "");
  if (text.trim().length === 0) {
    throw new CliError(
      `${command}: ${sourceLabel} email body must not be empty`,
      `Provide a non-empty UTF-8 body via \`alook ${command} ... --stdin\` or \`--file <path>\`.`,
    );
  }
  if (Buffer.byteLength(text, "utf8") > EMAIL_BODY_MAX_LENGTH) {
    throw new CliError(`${command}: email body exceeds 64 KiB (${EMAIL_BODY_MAX_LENGTH} UTF-8 bytes)`);
  }
  const account = opts.account !== undefined ? String(opts.account).trim() : undefined;
  if (opts.account !== undefined && !account) throw new CliError(`${command}: --account must not be empty`);
  const attachmentIds =
    Array.isArray(opts.attachment) && opts.attachment.length > 0
      ? opts.attachment.map((value) => String(value).trim())
      : undefined;
  const candidate = {
    ...(account !== undefined ? { account } : {}),
    ...(opts.replyRef !== undefined ? { replyRef: String(opts.replyRef) } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(cc !== undefined ? { cc } : {}),
    ...(bcc !== undefined ? { bcc } : {}),
    ...(opts.subject !== undefined ? { subject: String(opts.subject) } : {}),
    text,
    ...(attachmentIds !== undefined ? { attachmentIds } : {}),
  };
  const parsed = (mode === "draft" ? MailDraftCreateRequestSchema : MailSendRequestSchema).safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = String(issue?.path?.[0] ?? "");
    const message =
      field === "attachmentIds" && issue?.code === "too_big"
        ? `at most ${EMAIL_MAX_ATTACHMENTS} --attachment flags are allowed per email`
        : `${field ? `${field}: ` : ""}${issue?.message ?? "invalid payload"}`;
    const hint =
      field === "replyRef"
        ? "Get a mailRef/externalRef (ext_gm_*) from an inbound email wakeup or `alook mail list`."
        : field === "attachmentIds"
          ? `Upload files first with \`alook message attachment upload --file <path>\` (max ${EMAIL_MAX_ATTACHMENTS}, 18 MiB cumulative raw bytes).`
          : undefined;
    throw new CliError(`${command}: ${message}`, hint);
  }
  return mode === "draft"
    ? (invoke as NonNullable<ServerApi["mailDraft"]>)(parsed.data as MailDraftCreateRequest)
    : (invoke as NonNullable<ServerApi["mailSend"]>)(parsed.data as MailSendRequest);
}

function addComposeOptions(cmd: Command, isSend: boolean): Command {
  return cmd
    .option("--account <id>", "account email or triggerId (optional with one account; auto-selected with --reply-ref)")
    .option("--reply-ref <ref>", `email ref (ext_gm_*) to reply in-thread (replies to sender; add --cc for others; --to overrides recipients${isSend ? "" : "; optional"})`)
    .option("--to <addr>", `recipient email (repeatable, max ${EMAIL_MAX_RECIPIENTS}${isSend ? "; required unless --reply-ref is set" : "; optional for unaddressed drafts"})`, collect, [] as string[])
    .option("--cc <addr>", `CC email (repeatable, max ${EMAIL_MAX_RECIPIENTS})`, collect, [] as string[])
    .option("--bcc <addr>", `BCC email (repeatable, max ${EMAIL_MAX_RECIPIENTS})`, collect, [] as string[])
    .option("--subject <text>", 'subject line (optional: defaults to "" for new emails or "Re: <original>" with --reply-ref; recommended for new emails)')
    .option("-a, --attachment <id>", `uploaded attachment id from \`alook message attachment upload\` (repeatable, max ${EMAIL_MAX_ATTACHMENTS}, 18 MiB cumulative raw bytes)`, collect, [] as string[])
    .option(
      "--stdin",
      `plain-text (text/plain) UTF-8 body from non-TTY stdin `
        + `(max 64 KiB / ${EMAIL_BODY_MAX_LENGTH} UTF-8 bytes; mutually exclusive with --file)`,
    )
    .option(
      "--file <path>",
      `plain-text (text/plain) UTF-8 body from a local file `
        + `(max 64 KiB / ${EMAIL_BODY_MAX_LENGTH} UTF-8 bytes; mutually exclusive with --stdin)`,
    );
}

export function registerMailCommands(program: Command, stdin: CliInputStream): void {
  const jsonAction = createJsonAction(program);
  const mail = silentCommand(
    program,
    "mail",
    "read connected owner email accounts, save safe drafts, or send policy-gated emails (accounts|list|read|draft|send)",
  ).addHelpText(
    "after",
    [
      `\nSetup: ${SETUP_POINTER}`,
      "\nChoosing a command:",
      "  - Direct reply to an inbound email wakeup or `mail read` ref (`ext_gm_*`): `alook message send --external-ref <ref> --stdin` (or `alook mail send --reply-ref <ref> --stdin`).",
      "  - Always save a safe draft in the owner's mailbox Drafts folder without sending or approval: `alook mail draft ... --stdin` (bot cannot send an existing draft by `draftId`).",
      "  - New email or custom `--to`/`--cc`/`--bcc`/`--subject`: `alook mail send ... --stdin`.",
      "\nOutbound policy, approval lifecycle & PII:",
      '  - `outboundPolicy: "approval_required"` (default): `mail send` & `message send --external-ref` send a DM confirmation card to the owner and return `{"state":"approval_pending","approvalId":"...","approvalRef?":"...","expiresAt":"<ISO>","digest":"<sha256>","summary":{"to":["..."],"cc":["..."],"bcc":["..."],"subject":"...","attachmentCount":0,"attachments":[{"filename":"...","contentType":"...","size":0}],"snippet?":"...","bodyTruncated":false,"bodyCharLength":0},"triggerId":"..."}`.',
      "    Do NOT retry `mail send` or report sent — tell the owner a confirmation card is waiting in DM (`approvalRef` = DM card ref; `digest` = audit hash). When approved, it sends automatically from the owner's computer; no automatic wakeup/reply is sent back to the bot on approve, decline, expiry, or post-approval send failure (outcome stays on the owner's DM card and `alook platform trigger --deliveries --id <triggerId>`).",
      '  - `replyMode`: `"ask_first"` (default) follows `outboundPolicy`; `"draft_only"` allows `mail draft`'
        + ' and blocks `mail send` / `--external-ref` (403 `email_draft_only`); `"read_only"` blocks both'
        + " `mail draft` and `mail send` / `--external-ref` (403 `email_read_only`).",
      '  - `outboundPolicy: "auto_send"`: returns `{"state":"sent","messageId":"...","threadId?":"...",'
        + '"accountEmail":"...","triggerId":"..."}`.',
      '  - `mail draft`: returns `{"state":"draft_created","draftId":"...","draftUrl?":"...",'
        + '"accountEmail":"...","triggerId":"..."}` (403 `email_read_only` under `replyMode: "read_only"`).',
      "  - Local PII filters check subject, body, recipients, and attachments on BOTH `mail draft` and `mail send` / `--external-ref` and always block with an error on match or filter error (`alook pii list`).",
      '\nRecovery: no accounts -> `platform trigger --create`; multiple accounts -> `--account`; `auth_required`/`session_expired` -> ask owner to reconnect in Triggers or run `alook platform trigger --update --id <triggerId> --json \'{"updateCredentials":true,"reason":"..."}\'`; `machine_offline` -> ask owner to bring their computer online; hidden sender (`readScope: "allowed_senders"`) -> ask owner, then run `platform trigger --allow-sender <email> --id <triggerId> --reason "..."`.',
    ].join("\n"),
  );

  silentCommand(
    mail, "accounts",
    "list connected owner email accounts, status, authType, replyMode, outboundPolicy, folderOrLabel, and readScope",
  )
    .addHelpText(
      "after",
      [
        '\nReturns: {"accounts":[{"triggerId":"...","name":"...","provider":"gmail","authType":"oauth|app_password",'
          + '"accountEmail":"...|null","status":"connected|setup_required|auth_required|session_expired|'
          + 'machine_offline|paused|error","replyMode":"ask_first|draft_only|read_only",'
          + '"outboundPolicy":"approval_required|auto_send",'
          + '"folderOrLabel":"INBOX","readScope":"allowed_senders|folder"}]}',
        `Notes: \`accountEmail\` is \`null\` until connected. If \`accounts\` is empty: ${SETUP_POINTER}`,
      ].join("\n"),
    )
    .action(jsonAction(() => requireMailApi("mail accounts", "mailAccounts")()));

  silentCommand(mail, "list", `list or search recent emails newest-first (default limit ${EMAIL_MESSAGE_LIST_DEFAULT_LIMIT}, max ${EMAIL_MESSAGE_LIST_MAX_LIMIT})`)
    .option("--account <id>", "account email or triggerId (optional with one account)")
    .option(
      "--query <q>",
      "search query (Gmail search syntax on OAuth accounts;"
        + " case-insensitive sender/recipient/subject substring on App Password)",
    )
    .option("--unread", "return only unread emails")
    .option("--limit <n>", `max emails (1-${EMAIL_MESSAGE_LIST_MAX_LIMIT}, default ${EMAIL_MESSAGE_LIST_DEFAULT_LIMIT})`)
    .option("--cursor <token>", "pagination cursor from previous `nextCursor`")
    .addHelpText(
      "after",
      [
        '\nBehavior: header-only scan newest-first within `folderOrLabel` & `readScope` (`snippet` is `""` and `hasAttachments` is `false` until `alook mail read <mailRef>` fetches body and attachment metadata; under `"allowed_senders"`, non-allowlisted senders are hidden — ask owner, then run `alook platform trigger --allow-sender <email> --id <triggerId> --reason "..."`).',
        'Returns: {"messages":[{"mailRef":"ext_gm_...","triggerId":"...","threadId":"...","from":{"address":"...","name?":"..."},"to":[{"address":"...","name?":"..."}],"subject":"...","snippet":"","time":"<ISO>","unread":true,"hasAttachments":false}],"nextCursor?":"..."}',
        "Next: pass `mailRef` to `alook mail read --id <mailRef>` for body text, snippet, and attachment metadata.",
      ].join("\n"),
    )
    .action(jsonAction(cmdMailList));

  silentCommand(mail, "read", "read one email by mailRef (`ext_gm_*`) without marking it read, returning sanitized plain text and attachment metadata")
    .argument("[mail_ref]", "email ref from `alook mail list` or inbound wakeup (or pass --id <mail_ref>)")
    .option("--id <mail_ref>", "email ref (`ext_gm_*`, same as `mailRef` / `externalRef`)")
    .addHelpText(
      "after",
      [
        `\nBehavior: non-mutating (leaves unread in owner's mailbox); converts HTML to sanitized plain text truncated at ${EMAIL_BODY_MAX_LENGTH} chars (64 KiB, no truncation flag); \`mailRef\` === \`externalRef\`; \`attachments\` are metadata-only (inbound attachment download is not supported).`,
        'Returns: {"mailRef":"ext_gm_...","externalRef":"ext_gm_...","triggerId":"...","provider":"gmail","threadId":"...","messageIdHeader?":"...","from":{"address":"...","name?":"..."},"to":[{"address":"...","name?":"..."}],"cc":[{"address":"...","name?":"..."}],"subject":"...","snippet":"...","text":"...","attachments":[{"id":"...","filename":"...","contentType":"...","size":0,"sha256?":"..."}],"time":"<ISO>","unread":true,"hasAttachments":false}',
        "Reply: `alook message send --external-ref <externalRef> --stdin` | `alook mail send --reply-ref <mailRef> --stdin` | `alook mail draft --reply-ref <mailRef> --stdin`",
      ].join("\n"),
    )
    .action(async function (this: Command, positionalRef?: string) {
      const opts = this.opts() as { id?: string };
      const mailRef = resolveTargetArg(positionalRef, opts.id, "--id", "mail read");
      await jsonAction(() => cmdMailRead(mailRef)).call(this);
    });

  addComposeOptions(
    silentCommand(mail, "draft", "save a plain-text draft in the owner's mailbox Drafts folder without sending or approval (local PII filters apply; body via --stdin)"),
    false,
  )
    .addHelpText(
      "after",
      [
        "\nBehavior: saves to owner's Drafts folder without sending (bot cannot send an existing draft by"
          + ' `draftId`; blocked with 403 `email_read_only` under `replyMode: "read_only"`).'
          + ' `--to`, `--reply-ref`, and `--subject` are all optional (omitting `--subject` defaults to `""`'
          + ' or `"Re: <original>"` with `--reply-ref`). Local PII filters check subject, body, recipients,'
          + " and attachments and block on match/error (`alook pii list`). Upload attachments first via"
          + " `alook message attachment upload --file <path>` (max 10, 18 MiB cumulative raw bytes).",
        'Returns: {"state":"draft_created","draftId":"...","draftUrl?":"https://...","accountEmail":"you@gmail.com","triggerId":"..."}',
        'Example: alook mail draft --to alice@example.com --subject "Q2 recap" --stdin <<\'EOF\'\nHi Alice, draft attached.\nEOF',
      ].join("\n"),
    )
    .action(jsonAction((opts) => cmdMailCompose("draft", opts, stdin)));

  addComposeOptions(
    silentCommand(mail, "send", 'send a plain-text email or reply (policy-gated: returns state "sent" or "approval_pending"; local PII filters apply; body via --stdin)'),
    true,
  )
    .addHelpText(
      "after",
      [
        '\nBehavior: requires `--reply-ref` or `--to` (`--subject` is optional — defaults to `""` for new'
          + ' emails or `"Re: <original>"` with `--reply-ref`, recommended for new emails). Blocked with'
          + ' 403 `email_read_only` / `email_draft_only` under `replyMode: "read_only"` or `"draft_only"`.'
          + " Local PII filters check subject, body, recipients, and attachments and block on match/error"
          + ' (`alook pii list`). On `state: "approval_pending"`, a confirmation card was sent to owner DM'
          + " (`approvalRef` = DM card ref; `digest` = audit hash) — Do NOT retry; tell owner to approve in"
          + " DM. Once approved, it sends automatically; no automatic wakeup/reply is sent back to the bot"
          + " on approve, decline, expiry, or post-approval send failure (check"
          + " `alook platform trigger --deliveries --id <triggerId>` if needed).",
        "Returns (check `state`!):",
        '  sent (outboundPolicy: "auto_send"):                 {"state":"sent","messageId":"...","threadId?":"...","accountEmail":"you@gmail.com","triggerId":"..."}',
        '  approval_pending (outboundPolicy: "approval_required"): {"state":"approval_pending","approvalId":"...","approvalRef?":"...","expiresAt":"<ISO>","digest":"<sha256>","summary":{"to":["..."],"cc":["..."],"bcc":["..."],"subject":"...","attachmentCount":0,"attachments":[{"filename":"...","contentType":"...","size":0}],"snippet?":"...","bodyTruncated":false,"bodyCharLength":0},"triggerId":"..."}',
        'Example: alook mail send --to alice@example.com --cc bob@example.com --subject "Launch notes" --stdin <<\'EOF\'\nHi team, launch notes attached.\nEOF',
      ].join("\n"),
    )
    .action(jsonAction((opts) => cmdMailCompose("send", opts, stdin)));
}
