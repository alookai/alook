import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command, CommanderError } from "commander";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import {
  EMAIL_MAX_ATTACHMENTS,
  LOCAL_MAIL_PROXY_ROUTES,
  type EmailMessageDetail,
  type MailAccountsResponse,
  type MailDraftCreateResponse,
  type MailMessagesResponse,
  type MailSendResponse,
} from "@alook/shared";
import { registerMailCommands } from "./cli-mail-commands";
import { CliError, printEnvelope, setApiForTesting, type CliInputStream } from "./cli-runtime";
import { createProxyServerApi } from "./proxy-server-api";
import type { ServerApi } from "../server/contract";

type CliEnvelope = Record<string, unknown> & {
  success?: Record<string, unknown>;
  error?: string;
  hint?: string;
  code?: string;
};

function captureStdout(): { lines: () => string[]; restore: () => void } {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  return { lines: () => lines, restore: () => spy.mockRestore() };
}

function testStdin(text: string, isTTY = false): CliInputStream {
  const input = Readable.from([Buffer.from(text, "utf8")]) as CliInputStream;
  Object.defineProperty(input, "isTTY", { value: isTTY });
  return input;
}

function stubApi(over: Partial<ServerApi> = {}): ServerApi {
  return {
    listServers: async () => ({ servers: [] }),
    listChannels: async () => ({ groups: [] }),
    createCategory: async (req) => ({
      server: req.server,
      category: { name: req.name, private: Boolean(req.private) },
    }),
    createChannel: async (req) => ({
      ref: `/${req.server}/${req.name}`,
      name: req.name,
      type: req.type ?? "text",
      visibility: "public",
    }),
    channelMember: async () => ({ visibility: "public", hint: "" }),
    leaveChannel: async (req) => ({ left: req.channel, scope: "channel" }),
    renameChannel: async (req) => ({ channel: req.channel, name: req.name }),
    inboxPull: async () => ({ messages: [], hasMore: false, markedCount: 0 }),
    inboxSnapshot: async () => ({ rows: [], pendingChannels: 0, pendingMessages: 0 }),
    ack: async (req) => ({ ok: true, applied: req.cursors, failed: [] }),
    send: async () => ({ state: "sent", message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } }),
    read: async () => ({ items: [], hasMore: false }),
    resolve: async () => ({ message: { seq: "#1", channel: "/s/c", sender: "@a", content: { text: "" }, time: "" } }),
    listMembers: async () => ({ members: [], hasMore: false }),
    joinServer: async () => ({ server: { handle: "s#0042" } }),
    leaveServer: async (req) => ({ left: req.server, scope: "server" }),
    messagePropertySet: async () => ({ type: "emoji", value: "👍", changed: true }),
    messagePropertyList: async () => ({ capabilities: ["emoji"], properties: [{ type: "emoji", value: [] }] }),
    messagePropertyRemove: async () => ({ type: "emoji", value: "👍", changed: true }),
    listMarks: async () => ({ marked: [] }),
    friendRequest: async () => ({ friendshipId: "fr_1", status: "pending", hint: "" }),
    friendRemove: async () => ({ removed: true, friendshipId: "fr_1", username: "Alice#0042", previousStatus: "accepted" }),
    listFriends: async () => ({ accepted: [], pendingOutgoing: [], pendingIncoming: [] }),
    updateProfile: async () => ({ updated: [] }),
    commit: async (req) => ({ committed: true, no: 0, reset: req.reset }),
    ...over,
  } as ServerApi;
}

const SAMPLE_ACCOUNTS: MailAccountsResponse = {
  accounts: [
    {
      triggerId: "trg_gm_1",
      name: "Work Gmail",
      provider: "gmail",
      accountEmail: "gus@gmail.com",
      status: "connected",
      outboundPolicy: "approval_required",
      folderOrLabel: "INBOX",
      readScope: "allowed_senders",
    },
  ],
};

const SAMPLE_LIST: MailMessagesResponse = {
  messages: [
    {
      mailRef: "ext_gm_msg001",
      triggerId: "trg_gm_1",
      threadId: "thr_001",
      from: { address: "gus@gmail.com", name: "Gus" },
      to: [{ address: "team@example.com" }],
      subject: "Q2 Launch Checklist",
      snippet: "Please review the blockers before noon.",
      time: "2026-12-22T01:00:00.000Z",
      unread: true,
      hasAttachments: true,
    },
  ],
  nextCursor: "cur_page2",
};

const SAMPLE_DETAIL: EmailMessageDetail = {
  mailRef: "ext_gm_msg001",
  externalRef: "ext_gm_msg001",
  triggerId: "trg_gm_1",
  provider: "gmail",
  threadId: "thr_001",
  messageIdHeader: "<abc@mail.gmail.com>",
  from: { address: "gus@gmail.com", name: "Gus" },
  to: [{ address: "team@example.com" }],
  cc: [{ address: "ops@example.com" }],
  subject: "Q2 Launch Checklist",
  snippet: "Please review the blockers before noon.",
  text: "Hi team,\n\nPlease review the remaining blockers before noon.\n",
  attachments: [
    {
      id: "att_pdf_1",
      filename: "checklist.pdf",
      contentType: "application/pdf",
      size: 14200,
    },
  ],
  time: "2026-12-22T01:00:00.000Z",
  unread: true,
  hasAttachments: true,
};

const SAMPLE_DRAFT_RES: MailDraftCreateResponse = {
  state: "draft_created",
  draftId: "draft_gm_42",
  draftUrl: "https://mail.google.com/mail/u/0/#drafts/draft_gm_42",
  accountEmail: "gus@gmail.com",
  triggerId: "trg_gm_1",
};

const SAMPLE_SENT_RES: MailSendResponse = {
  state: "sent",
  messageId: "<sent_1@mail.gmail.com>",
  threadId: "thr_001",
  accountEmail: "gus@gmail.com",
  triggerId: "trg_gm_1",
};

const SAMPLE_APPROVAL_RES: MailSendResponse = {
  state: "approval_pending",
  approvalId: "appr_mail_7",
  approvalRef: "/.dm/gus#1813#92",
  expiresAt: "2026-12-22T02:00:00.000Z",
  digest: "a".repeat(64),
  summary: {
    to: ["alice@example.com"],
    cc: ["bob@example.com"],
    bcc: [],
    subject: "Launch notes",
    attachmentCount: 1,
    attachments: [{ filename: "launch-notes.pdf", contentType: "application/pdf", size: 4096 }],
    snippet: "Hi team, launch notes attached.",
    bodyTruncated: false,
    bodyCharLength: 31,
  },
  triggerId: "trg_gm_1",
};

let cap: ReturnType<typeof captureStdout>;

async function runMailProgram(argv: string[], stdin?: CliInputStream): Promise<void> {
  const program = new Command("alook")
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerMailCommands(program, stdin ?? testStdin(""));
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === "commander.helpDisplayed" || err.code === "commander.help") {
        let cmd: Command = program;
        for (const arg of argv.filter((a) => a !== "-h" && a !== "--help")) {
          if (arg.startsWith("-")) continue;
          const sub = cmd.commands.find((c) => c.name() === arg);
          if (sub) cmd = sub;
          else break;
        }
        let out = "";
        const prev = cmd.configureOutput();
        cmd.configureOutput({ ...prev, writeOut: (s) => { out += s; } });
        try { cmd.outputHelp(); } finally { cmd.configureOutput(prev); }
        process.stdout.write(out);
      } else {
        printEnvelope({ error: err.message });
      }
    } else if (err instanceof CliError) {
      printEnvelope({ error: err.message, hint: err.hint });
    } else {
      printEnvelope({
        error: (err as Error).message,
        code: (err as { code?: string }).code,
        hint: (err as { hint?: string }).hint,
      });
    }
  }
}

async function runCli(argv: string[], api?: Partial<ServerApi>): Promise<CliEnvelope> {
  cap.lines().length = 0;
  if (api !== undefined) setApiForTesting(stubApi(api));
  await runMailProgram(argv);
  expect(cap.lines()).toHaveLength(1);
  return JSON.parse(cap.lines()[0]!) as CliEnvelope;
}

async function runStdin(argv: string[], body: string, api?: Partial<ServerApi>, isTTY = false): Promise<CliEnvelope> {
  cap.lines().length = 0;
  if (api !== undefined) setApiForTesting(stubApi(api));
  await runMailProgram(argv, testStdin(body, isTTY));
  expect(cap.lines()).toHaveLength(1);
  return JSON.parse(cap.lines()[0]!) as CliEnvelope;
}

async function runHelp(argv: string[]): Promise<string> {
  cap.lines().length = 0;
  await runMailProgram(argv);
  return cap.lines().join("");
}

beforeEach(() => {
  cap = captureStdout();
});

afterEach(() => {
  cap.restore();
  setApiForTesting(null);
  vi.restoreAllMocks();
});

describe("alook mail CLI commands", () => {
  it("lists connected email accounts via mail accounts", async () => {
    const mailAccounts = vi.fn(async () => SAMPLE_ACCOUNTS);
    const env = await runCli(["mail", "accounts"], { mailAccounts });
    expect(mailAccounts).toHaveBeenCalledTimes(1);
    expect(env).toEqual({ success: SAMPLE_ACCOUNTS });
  });

  it("lists emails with filters via mail list and rejects bad --limit", async () => {
    const mailList = vi.fn(async () => SAMPLE_LIST);
    const env = await runCli(
      ["mail", "list", "--account", "gus@gmail.com", "--query", "launch", "--unread", "--limit", "15", "--cursor", "cur_1"],
      { mailList },
    );
    expect(mailList).toHaveBeenCalledWith({
      account: "gus@gmail.com",
      query: "launch",
      unread: true,
      limit: 15,
      cursor: "cur_1",
    });
    expect(env).toEqual({ success: SAMPLE_LIST });

    const badLimit = await runCli(["mail", "list", "--limit", "999"], { mailList });
    expect(badLimit.error).toContain("between 1 and 50");

    const nonIntLimit = await runCli(["mail", "list", "--limit", "abc"], { mailList });
    expect(nonIntLimit.error).toContain("--limit must be an integer");
  });

  it("reads an email by ref and rejects non-email refs with actionable hint", async () => {
    const mailRead = vi.fn(async () => SAMPLE_DETAIL);
    const ok = await runCli(["mail", "read", "ext_gm_msg001"], { mailRead });
    expect(mailRead).toHaveBeenCalledWith({ mailRef: "ext_gm_msg001" });
    expect(ok).toEqual({ success: SAMPLE_DETAIL });

    const okByFlag = await runCli(["mail", "read", "--id", "ext_gm_msg001"], { mailRead });
    expect(okByFlag).toEqual({ success: SAMPLE_DETAIL });
    expect((await runCli(["mail", "read"], { mailRead })).error).toContain("--id is required");
    expect((await runCli(["mail", "read", "ext_gm_a", "--id", "ext_gm_b"], { mailRead })).error).toContain("conflicting");

    const bad = await runCli(["mail", "read", "ext_tg_not_email"], { mailRead });
    expect(bad.error).toContain("ext_gm_");
    expect(bad.hint).toContain("alook mail list");
  });

  it("creates a real draft via mail draft --stdin and validates flags", async () => {
    const mailDraft = vi.fn(async () => SAMPLE_DRAFT_RES);
    const env = await runStdin(
      [
        "mail",
        "draft",
        "--account",
        "gus@gmail.com",
        "--reply-ref",
        "ext_gm_msg001",
        "--to",
        "Alice@Example.com",
        "--cc",
        "bob@example.com",
        "--bcc",
        "audit@example.com",
        "--subject",
        "Re: Q2 Launch Checklist",
        "-a",
        "att_1",
        "-a",
        "att_2",
        "--stdin",
      ],
      "Draft body line 1.\n",
      { mailDraft },
    );
    expect(mailDraft).toHaveBeenCalledWith({
      account: "gus@gmail.com",
      replyRef: "ext_gm_msg001",
      to: ["alice@example.com"],
      cc: ["bob@example.com"],
      bcc: ["audit@example.com"],
      subject: "Re: Q2 Launch Checklist",
      text: "Draft body line 1.\n",
      attachmentIds: ["att_1", "att_2"],
    });
    expect(env).toEqual({ success: SAMPLE_DRAFT_RES });

    // Missing --stdin and --file produces an actionable hint instead of hanging
    const missingBody = await runCli(
      ["mail", "draft", "--to", "alice@example.com", "--subject", "Hi"],
      { mailDraft },
    );
    expect(missingBody.error).toContain("--stdin");
    expect(missingBody.error).toContain("--file");
    expect(missingBody.hint).toContain("<<'EOF'");

    // UTF-8 --file with BOM works cleanly and rejects --stdin + --file conflict
    const tmpDir = fs.mkdtempSync(path.join(tmpdir(), "alook-mail-file-"));
    try {
      const bodyFile = path.join(tmpDir, "draft.txt");
      const cjkBody = "你好 Alice，这是草稿正文。\r\n"; // cjk-fixture
      fs.writeFileSync(
        bodyFile,
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cjkBody, "utf8")]),
      );
      const fromFile = await runCli(
        // cjk-fixture
        ["mail", "draft", "--to", "alice@example.com", "--subject", "中文", "--file", bodyFile],
        { mailDraft },
      );
      expect(fromFile).toEqual({ success: SAMPLE_DRAFT_RES });
      expect(mailDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: cjkBody }));

      const conflict = await runStdin(
        ["mail", "draft", "--to", "alice@example.com", "--stdin", "--file", bodyFile],
        "dup",
        { mailDraft },
      );
      expect(conflict.error).toContain("mutually exclusive");

      const blankFile = await runCli(
        ["mail", "draft", "--to", "alice@example.com", "--file", "   "],
        { mailDraft },
      );
      expect(blankFile.error).toContain("must be a non-empty file path");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Empty body rejected cleanly
    const emptyBody = await runStdin(["mail", "draft", "--to", "alice@example.com", "--stdin"], "   \n", { mailDraft });
    expect(emptyBody.error).toContain("must not be empty");

    // Too many attachments rejected cleanly
    const tooManyAtts = [
      "mail",
      "draft",
      "--to",
      "alice@example.com",
      ...Array.from({ length: EMAIL_MAX_ATTACHMENTS + 1 }, (_, i) => ["-a", `att_${i}`]).flat(),
      "--stdin",
    ];
    const attErr = await runStdin(tooManyAtts, "Body", { mailDraft });
    expect(attErr.error).toContain(`at most ${EMAIL_MAX_ATTACHMENTS}`);
  });

  it("sends emails via mail send and preserves both sent and approval_pending states", async () => {
    const mailSend = vi.fn<NonNullable<ServerApi["mailSend"]>>()
      .mockResolvedValueOnce(SAMPLE_APPROVAL_RES)
      .mockResolvedValueOnce(SAMPLE_SENT_RES);

    const pending = await runStdin(
      [
        "mail",
        "send",
        "--to",
        "alice@example.com",
        "--cc",
        "bob@example.com",
        "--subject",
        "Launch notes",
        "-a",
        "att_1",
        "--stdin",
      ],
      "Hi team, launch notes attached.",
      { mailSend },
    );
    expect(pending).toEqual({ success: SAMPLE_APPROVAL_RES });
    expect(pending.success?.state).toBe("approval_pending");
    expect(pending.success?.approvalRef).toBe("/.dm/gus#1813#92");

    const sent = await runStdin(
      ["mail", "send", "--reply-ref", "ext_gm_msg001", "--stdin"],
      "Sounds good, on it!",
      { mailSend },
    );
    expect(sent).toEqual({ success: SAMPLE_SENT_RES });
    expect(sent.success?.state).toBe("sent");
  });

  it("gives actionable errors when mail send misses recipients/reply-ref or has invalid addresses", async () => {
    const mailSend = vi.fn();

    const noTarget = await runStdin(["mail", "send", "--subject", "Oops", "--stdin"], "Body", { mailSend });
    expect(noTarget.error).toContain("--reply-ref");
    expect(noTarget.error).toContain("--to");
    expect(noTarget.hint).toContain("message send --external-ref");
    expect(mailSend).not.toHaveBeenCalled();

    const badEmail = await runStdin(
      ["mail", "send", "--to", "Alice <alice@example.com>", "--stdin"],
      "Body",
      { mailSend },
    );
    expect(badEmail.error).toContain("invalid email address");
    expect(mailSend).not.toHaveBeenCalled();

    const badReplyRef = await runStdin(
      ["mail", "send", "--reply-ref", "ext_tg_wrong", "--stdin"],
      "Body",
      { mailSend },
    );
    expect(badReplyRef.error).toContain("ext_gm_");
    expect(mailSend).not.toHaveBeenCalled();
  });

  it("documents clear self-consistent guidance and return shapes across every mail -h screen", async () => {
    const rootHelp = await runHelp(["mail", "-h"]);
    expect(rootHelp).toContain("message send --external-ref");
    expect(rootHelp).toContain("mail draft");
    expect(rootHelp).toContain("mail send");
    expect(rootHelp).toContain("approval_pending");
    expect(rootHelp).toContain("draft_created");
    expect(rootHelp).toContain("outboundPolicy");
    expect(rootHelp).toContain("replyMode");
    expect(rootHelp).toContain("email_draft_only");
    expect(rootHelp).toContain("email_read_only");
    expect(rootHelp).toContain("platform trigger --providers gmail");
    expect(rootHelp).toContain("Do NOT retry");
    expect(rootHelp).toContain("no automatic wakeup/reply");
    expect(rootHelp).toContain("updateCredentials");
    expect(rootHelp).toContain("machine_offline");
    expect(rootHelp).toContain("subject, body, recipients, and attachments");
    expect(rootHelp).not.toContain("in Gmail");
    expect(rootHelp).not.toContain("outlook");
    expect(rootHelp).not.toContain("ext_ol_");
    expect(rootHelp).not.toContain('"pii?"');

    const accountsHelp = await runHelp(["mail", "accounts", "-h"]);
    expect(accountsHelp).toContain("replyMode");
    expect(accountsHelp).toContain("outboundPolicy");
    expect(accountsHelp).toContain("readScope");
    expect(accountsHelp).toContain("machine_offline");
    expect(accountsHelp).toContain("platform trigger --create");
    expect(accountsHelp).not.toContain("outlook");
    expect(accountsHelp).not.toContain("authType");
    expect(accountsHelp).not.toMatch(/oauth/i);

    const listHelp = await runHelp(["mail", "list", "-h"]);
    expect(listHelp).toContain("mailRef");
    expect(listHelp).toContain("mail read");
    expect(listHelp).toContain("newest-first");
    expect(listHelp).toContain("allowed_senders");
    expect(listHelp).toContain("ask owner, then run");
    expect(listHelp).not.toMatch(/oauth/i);

    const readHelp = await runHelp(["mail", "read", "-h"]);
    expect(readHelp).toContain("externalRef");
    expect(readHelp).toContain("message send --external-ref");
    expect(readHelp).toContain("non-mutating");
    expect(readHelp).toContain("metadata-only");
    expect(readHelp).toContain("65536 chars");
    expect(readHelp).not.toContain("outlook");
    expect(readHelp).not.toContain("ext_ol_");

    const draftHelp = await runHelp(["mail", "draft", "-h"]);
    expect(draftHelp).toContain("draft_created");
    expect(draftHelp).toContain("draftId");
    expect(draftHelp).toContain("--stdin");
    expect(draftHelp).toContain("18 MiB");
    expect(draftHelp).toContain("alook pii list");
    expect(draftHelp).toContain("email_read_only");
    expect(draftHelp).toContain("all optional");

    const sendHelp = await runHelp(["mail", "send", "-h"]);
    expect(sendHelp).toContain("approval_pending");
    expect(sendHelp).toContain("email_read_only");
    expect(sendHelp).toContain("email_draft_only");
    expect(sendHelp).toContain("approvalRef");
    expect(sendHelp).toContain("approvalRef` = DM card ref");
    expect(sendHelp).toContain("outboundPolicy");
    expect(sendHelp).toContain("--reply-ref");
    expect(sendHelp).toContain("Do NOT retry");
    expect(sendHelp).toContain("no automatic wakeup/reply");
    expect(sendHelp).toContain("18 MiB");
    expect(sendHelp).not.toContain('"pii?"');
    expect(sendHelp).not.toContain("ext_ol_");
  });
});

describe("createProxyServerApi — local mail proxy routes", () => {
  it("maps all 5 mail methods cleanly to LOCAL_MAIL_PROXY_ROUTES", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: headers.get("authorization"),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      const payload = url.endsWith(LOCAL_MAIL_PROXY_ROUTES.accounts)
        ? SAMPLE_ACCOUNTS
        : url.includes(`${LOCAL_MAIL_PROXY_ROUTES.messages}/`)
          ? SAMPLE_DETAIL
          : url.includes(LOCAL_MAIL_PROXY_ROUTES.messages)
            ? SAMPLE_LIST
            : url.endsWith(LOCAL_MAIL_PROXY_ROUTES.drafts)
              ? SAMPLE_DRAFT_RES
              : SAMPLE_APPROVAL_RES;
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify(payload),
      } as unknown as Response;
    });

    const api = createProxyServerApi({
      proxyUrl: "http://127.0.0.1:4199",
      voucher: "vch_mail",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(api.mailAccounts!()).resolves.toEqual(SAMPLE_ACCOUNTS);
    await expect(api.mailList!({ account: "gus@gmail.com", query: "invoice", unread: true, limit: 10 })).resolves.toEqual(SAMPLE_LIST);
    await expect(api.mailRead!({ mailRef: "ext_gm_msg/001" })).resolves.toEqual(SAMPLE_DETAIL);
    await expect(api.mailDraft!({ to: ["alice@example.com"], subject: "Draft", text: "Hello" })).resolves.toEqual(SAMPLE_DRAFT_RES);
    await expect(api.mailSend!({ replyRef: "ext_gm_msg001", text: "Reply" })).resolves.toEqual(SAMPLE_APPROVAL_RES);

    expect(calls).toEqual([
      {
        url: `http://127.0.0.1:4199${LOCAL_MAIL_PROXY_ROUTES.accounts}`,
        method: "GET",
        auth: "Bearer vch_mail",
        body: undefined,
      },
      {
        url: `http://127.0.0.1:4199${LOCAL_MAIL_PROXY_ROUTES.messages}?account=gus%40gmail.com&query=invoice&unread=true&limit=10`,
        method: "GET",
        auth: "Bearer vch_mail",
        body: undefined,
      },
      {
        url: `http://127.0.0.1:4199${LOCAL_MAIL_PROXY_ROUTES.message("ext_gm_msg/001")}`,
        method: "GET",
        auth: "Bearer vch_mail",
        body: undefined,
      },
      {
        url: `http://127.0.0.1:4199${LOCAL_MAIL_PROXY_ROUTES.drafts}`,
        method: "POST",
        auth: "Bearer vch_mail",
        body: JSON.stringify({ to: ["alice@example.com"], subject: "Draft", text: "Hello" }),
      },
      {
        url: `http://127.0.0.1:4199${LOCAL_MAIL_PROXY_ROUTES.send}`,
        method: "POST",
        auth: "Bearer vch_mail",
        body: JSON.stringify({ replyRef: "ext_gm_msg001", text: "Reply" }),
      },
    ]);
  });
});
