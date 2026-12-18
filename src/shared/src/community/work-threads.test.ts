import { describe, expect, it } from "vitest";
import { HTML_PREVIEW_THEME_VARIABLES, INLINE_HTML_PREVIEW_RULES, selectHtmlPreviews } from "../lib/html-preview";
import { formatCanonicalRef, isReservedServerName, parseRef, RESERVED_SERVER_NAMES, WORK_SERVER } from "./cli-contract";
import {
  buildWorkThreadSystemPromptAppend,
  couldBeSilentWorkReplyPrefix,
  deriveWorkThreadAutoTitle,
  formatWorkAgentIdentity,
  isEmptyFailedWorkTurn,
  isHiddenWorkTurn,
  isReadOnlyWorkCommand,
  isSilentCompletedWorkTurn,
  LocalBridgeWorkSendRequestSchema,
  stripWorkTurnBlocksDetails,
  truncateWorkToolTarget,
  WORK_THREAD_CLI_GUIDE_CONTENT,
  WORK_THREAD_TITLE_MAX_LENGTH,
  WorkSendCommandSchema,
  WorkSessionCloseCommandSchema,
} from "./work-threads";

describe("work-threads inline HTML prompt & rules", () => {
  it("documents marker syntax accepted by selectHtmlPreviews and rejects legacy angle brackets", () => {
    const prompt = buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: "/tmp/guides/alook-inline-html.md" });
    const match = prompt.match(/\[alook-html-preview\]\([^)]+\)/);
    expect(match?.[0]).toBe("[alook-html-preview](attachment-id)");

    const attachment = { id: "attachment-id", name: "chart.html", contentType: "text/html", sizeBytes: 128 };
    expect([...selectHtmlPreviews(match![0], [attachment]).keys()]).toEqual(["attachment-id"]);
    expect([...selectHtmlPreviews("[alook-html-preview](<attachment-id>)", [attachment]).keys()]).toEqual([]);
  });

  it("emits 5 crisp lines with owner-identity rule, on-demand guide pointers, and zero legacy inline CLI bullet walls", () => {
    const htmlGuidePath = "/Users/dev/.alook/guides/alook-inline-html.md";
    const wtGuidePath = "/Users/dev/.alook/guides/alook-work-thread.md";
    const withGuides = buildWorkThreadSystemPromptAppend({
      inlineHtmlGuidePath: `  ${htmlGuidePath}\n`,
      workThreadGuidePath: `  ${wtGuidePath}\n`,
      workThreadRef: "/.work/wt_abc123",
      ownerHandle: "gus#1813",
      runtime: "claude",
    });
    const lines = withGuides.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("You are Work Agent (claude), running inside Alook Work Thread `/.work/wt_abc123` (owner: @gus#1813) on the owner's machine. Respond directly — your output streams natively to the owner and any participating bots.");
    expect(lines[1]).toBe("All `$ALOOK_CLI` actions run directly under @gus#1813's identity: `inbox pull`/`--ack` reads/marks the owner's own unread inbox, and `message send` posts directly as the owner (logging a system event in this thread).");
    expect(formatWorkAgentIdentity("claude")).toBe("Work Agent (claude)");
    expect(formatWorkAgentIdentity("   ")).toBe("Work Agent");
    expect(formatWorkAgentIdentity()).toBe("Work Agent");
    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: " ",
      blocks: [
        { kind: "reasoning", text: "Owner is speaking to HelperBot; stay silent." },
        { kind: "tool_call", callId: "c1", name: "read_file", category: "read", status: "completed" },
        { kind: "text", text: " " },
      ],
    })).toBe(true);
    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "NO_REPLY",
      blocks: [{ kind: "reasoning", text: "Stay silent" }],
    })).toBe(true);
    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "Done!",
      blocks: [{ kind: "text", text: "Done!" }],
    })).toBe(false);
    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "",
      blocks: [{ kind: "tool_call", callId: "c2", name: "edit_file", category: "edit", status: "completed" }],
    })).toBe(false);
    expect(isSilentCompletedWorkTurn({
      status: "failed",
      finalText: "",
      blocks: [],
      error: "boom",
    })).toBe(false);
    expect(lines[2]).toContain(`read \`${wtGuidePath}\``);
    expect(lines[2]).toContain("$ALOOK_CLI -h");
    expect(lines[2]).toContain("$ALOOK_CLI <group> -h");
    expect(lines[3]).toContain(`read \`${htmlGuidePath}\``);
    expect(lines[3]).toContain("`vh`/`dvh`/`svh`/`lvh` rejected with 422");
    expect(lines[3]).toContain("(<= 2 MiB)");
    expect(lines[3]).toContain("`[alook-html-preview](attachment-id)` in its own paragraph.");
    expect(lines[4]).toContain("Actively use your Alook context as the owner's proxy");
    expect(withGuides).not.toContain("Available `$ALOOK_CLI` utilities");
    expect(withGuides).not.toContain("$ALOOK_CLI server list");
    expect(withGuides).not.toContain("message attachment download");
    expect(withGuides).not.toContain("platform machine|bot|server|feedback");

    const fallback = buildWorkThreadSystemPromptAppend();
    expect(fallback.split("\n")).toHaveLength(5);
    expect(fallback).toContain("All `$ALOOK_CLI` actions run directly under the owner's identity:");
    expect(fallback).toContain("[alook-html-preview](attachment-id)");
    expect(fallback).not.toContain("[alook-html-preview](<attachmentId>)");
    expect(fallback).toContain("`vh`/`dvh`/`svh`/`lvh`");
    expect(fallback).toContain("[Bot @handle — NOT the owner]");
    expect(buildWorkThreadSystemPromptAppend({ inlineHtmlGuidePath: "   ", workThreadGuidePath: "   " })).toBe(fallback);
  });

  it("keeps WORK_THREAD_CLI_GUIDE_CONTENT aligned with files/platform utilities, CLI -h discovery, write boundary, @bot handoff, sender authority, and proactive help", () => {
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("$ALOOK_CLI -h");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("$ALOOK_CLI <group> -h");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("message attachment upload --file <path>");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("message attachment download --id <attachmentId> --out <path>");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("platform machine|bot|server|feedback");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("$ALOOK_CLI inbox pull");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("--ack <beacon>");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("/demo#1234/general");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).not.toContain("/Alook#5620/general");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("message send --target <ref> --stdin");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("403");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("@bot#NNNN");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("stay silent");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("final trailing reply text");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("$ALOOK_CLI platform bot --list");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("[Owner @handle]");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("[Bot @handle — NOT the owner]");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("## 5. Proactive Context & Collaboration");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("## 6. Ref Syntax & Clickable Pills");
    expect(WORK_THREAD_CLI_GUIDE_CONTENT).toContain("plain text (never in backticks, never bare `#N`)");
  });

  it("keeps INLINE_HTML_PREVIEW_RULES aligned with all injected theme tokens and core authoring rules", () => {
    for (const token of HTML_PREVIEW_THEME_VARIABLES) {
      expect(INLINE_HTML_PREVIEW_RULES).toContain(`\`--${token}\``);
    }
    expect(INLINE_HTML_PREVIEW_RULES).toContain("html.dark");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("color-scheme");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("16px");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("var(--radius)");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("422");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("height: 100%");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("80–2000px");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("<= 2 MiB");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("connect-src 'none'");
    expect(INLINE_HTML_PREVIEW_RULES).toContain("[alook-html-preview](attachment-id)");
  });

  it("parses and formats canonical /.work/<id> refs", () => {
    expect(WORK_SERVER).toBe(".work");
    expect(RESERVED_SERVER_NAMES.has(WORK_SERVER)).toBe(true);
    expect(isReservedServerName(".work")).toBe(true);

    expect(parseRef("/.work/wt_abc-123")).toEqual({ server: ".work", channel: "wt_abc-123" });
    expect(parseRef("/.work/wt_abc-123#42")).toEqual({ server: ".work", channel: "wt_abc-123", seq: 42 });
    expect(formatCanonicalRef({ type: "work_thread", workThreadId: "wt_abc-123" })).toBe("/.work/wt_abc-123");
    expect(formatCanonicalRef({ type: "work_thread", workThreadId: "wt_abc-123", seq: 7 })).toBe("/.work/wt_abc-123#7");
    expect(formatCanonicalRef({ type: "work_thread" })).toBeNull();
  });

  it("validates sender, ownerHandle, and cleanupScratch schemas", () => {
    const send = WorkSendCommandSchema.parse({
      type: "work:send",
      channelId: "wt_1",
      turnId: "turn_12345678",
      cwd: null,
      runtime: "claude",
      model: null,
      effort: null,
      externalSessionId: null,
      prompt: "Check status",
      sender: { role: "bot", handle: "Claudette#4567", displayName: "Claudette" },
      ownerHandle: "gus#1813",
    });
    expect(send.sender?.role).toBe("bot");
    expect(send.ownerHandle).toBe("gus#1813");

    const localSend = LocalBridgeWorkSendRequestSchema.parse({
      machineId: "m_1",
      channelId: "wt_1",
      turnId: "turn_12345678",
      prompt: "Check status",
      runtime: "claude",
      sender: { role: "owner", handle: "gus#1813" },
      ownerHandle: "gus#1813",
    });
    expect(localSend.sender?.handle).toBe("gus#1813");

    const close = WorkSessionCloseCommandSchema.parse({
      type: "work:session_close",
      channelId: "wt_1",
      cleanupScratch: true,
    });
    expect(close.cleanupScratch).toBe(true);
  });

  it("isSilentCompletedWorkTurn inspects blocks even when finalText is NO_REPLY", () => {
    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "NO_REPLY",
      blocks: [
        { kind: "reasoning", text: "Owner is speaking directly to the bot." },
        { kind: "tool_call", callId: "c1", name: "read_file", category: "read", status: "completed" },
        { kind: "text", text: "NO_REPLY" },
      ],
    })).toBe(true);

    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "NO_REPLY",
      blocks: [
        { kind: "tool_call", callId: "c2", name: "edit_file", category: "edit", status: "completed" },
        { kind: "text", text: "NO_REPLY" },
      ],
    })).toBe(false);

    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "NO_REPLY",
      blocks: [
        { kind: "text", text: "Investigating the failure now." },
        { kind: "text", text: "NO_REPLY" },
      ],
    })).toBe(false);

    // #8133: trailing newlines, whitespace, BOM/ZWSP, backticks, search tools, and read-only CLI commands stay silent
    for (const rawSentinel of ["NO_REPLY\n\n", "\n  NO_REPLY  \r\n\t", "`NO_REPLY`\n\n", "\uFEFFNO_REPLY\n\n", "**NO_REPLY**\n"]) {
      expect(isSilentCompletedWorkTurn({
        status: "completed",
        finalText: rawSentinel,
        blocks: [
          { kind: "reasoning", text: "Checked context; no reply needed." },
          { kind: "tool_call", callId: "s1", name: "Grep", category: "search", target: "NO_REPLY", status: "completed" },
          { kind: "tool_call", callId: "c1", name: "Bash", category: "command", target: "$ALOOK_CLI channel history --target /Alook#5620/gus-uiux --limit 10", status: "completed" },
          { kind: "tool_call", callId: "c2", name: "Bash", category: "command", target: "$ALOOK_CLI inbox pull", status: "completed" },
          { kind: "text", text: rawSentinel },
        ],
      })).toBe(true);
    }

    // Mutating commands (including inbox pull --ack and shell chaining) remain non-silent
    for (const mutatingCmd of [
      "$ALOOK_CLI message send --target /Alook#5620/general --stdin",
      "$ALOOK_CLI inbox pull --ack a7f2",
      "$ALOOK_CLI channel history --target /Alook#5620/general && touch /tmp/x",
      "rm -rf /tmp/foo",
    ]) {
      expect(isSilentCompletedWorkTurn({
        status: "completed",
        finalText: "NO_REPLY\n\n",
        blocks: [
          { kind: "tool_call", callId: "m1", name: "Bash", category: "command", target: mutatingCmd, status: "completed" },
          { kind: "text", text: "NO_REPLY\n\n" },
        ],
      })).toBe(false);
    }

    // Real prose mentioning NO_REPLY inside a sentence is never treated as silent
    expect(isSilentCompletedWorkTurn({
      status: "completed",
      finalText: "The agent returned NO_REPLY earlier.",
      blocks: [{ kind: "text", text: "The agent returned NO_REPLY earlier." }],
    })).toBe(false);
  });

  it("fails closed on multi-line, >200-char truncated, find file-writing, and git diff --output commands (P1-1)", () => {
    const multiLineCli = "$ALOOK_CLI channel history --target /demo#1234/general --limit 5\n$ALOOK_CLI message send --target /demo#1234/general --stdin <<< 'done'";
    const multiLineRm = "git status\nrm -rf ./dist";
    const over200Ack = `$ALOOK_CLI inbox pull ${"--flag ".repeat(35)}--ack a7f2`;
    const over200Chain = `$ALOOK_CLI channel history --target /demo#1234/${"a".repeat(180)} && rm -rf /tmp/x`;

    for (const rawCmd of [
      multiLineCli,
      multiLineRm,
      over200Ack,
      over200Chain,
      "find . -name '*.ts' -fprint /tmp/out",
      "find . -fprint0 /tmp/out",
      "find . -fprintf /tmp/out '%p\\n'",
      "find . -fls /tmp/out",
      "git diff --output=/tmp/x",
      "git diff --output /tmp/x",
      "git log --output=/tmp/x",
    ]) {
      const truncated = truncateWorkToolTarget(rawCmd);
      expect(isReadOnlyWorkCommand(rawCmd)).toBe(false);
      expect(isReadOnlyWorkCommand(truncated)).toBe(false);
      const stripped = stripWorkTurnBlocksDetails([
        { kind: "tool_call", callId: "c1", name: "Bash", category: "command", target: rawCmd, status: "completed" },
        { kind: "text", text: "NO_REPLY\n\n" },
      ]);
      expect(isSilentCompletedWorkTurn({
        status: "completed",
        finalText: "NO_REPLY\n\n",
        blocks: stripped,
      })).toBe(false);
    }

    // Multi-line targets get a trailing ellipsis; single-line read-only targets <= 200 chars stay exact and read-only.
    expect(truncateWorkToolTarget(multiLineRm)).toBe("git status…");
    expect(truncateWorkToolTarget("  git status  \n\n")).toBe("git status");
    expect(isReadOnlyWorkCommand("git status")).toBe(true);
    expect(isReadOnlyWorkCommand("git diff --stat")).toBe(true);
    expect(isReadOnlyWorkCommand("find src -name '*.ts'")).toBe(true);
  });

  it("handles fenced NO_REPLY blocks and long trailing whitespace in couldBeSilentWorkReplyPrefix (P2-2)", () => {
    const fenced = "```\nNO_REPLY\n```";
    for (let i = 1; i <= fenced.length; i += 1) {
      expect(couldBeSilentWorkReplyPrefix(fenced.slice(0, i))).toBe(true);
    }
    expect(couldBeSilentWorkReplyPrefix(`${fenced}\n${" ".repeat(48)}`)).toBe(true);
    expect(couldBeSilentWorkReplyPrefix(`NO_REPLY${" \n\t".repeat(30)}`)).toBe(true);
    expect(couldBeSilentWorkReplyPrefix(`${fenced} extra`)).toBe(false);
    expect(couldBeSilentWorkReplyPrefix("```ts\nNO_REPLY\n```")).toBe(false);
    expect(couldBeSilentWorkReplyPrefix("NO problem!")).toBe(false);
  });

  it("rejects shell injection payloads in model, effort, runtime, and externalSessionId (RedTeam #10)", () => {
    const baseSend = {
      type: "work:send" as const,
      channelId: "wt_1",
      turnId: "turn_12345678",
      cwd: null,
      runtime: "claude",
      model: "claude-opus-4-6",
      effort: "high",
      externalSessionId: "ses_abc-123:456",
      prompt: "ok",
    };
    expect(WorkSendCommandSchema.safeParse(baseSend).success).toBe(true);
    for (const cursorModel of ["composer-2.5[fast=true]", "grok-4.6[effort=high,fast=true]"]) {
      expect(WorkSendCommandSchema.safeParse({ ...baseSend, model: cursorModel }).success).toBe(true);
    }
    for (const badModel of ["opus&calc.exe", "opus|whoami", "opus^calc", "%COMSPEC%", "--danger", "a b", "opus\r\ncalc"]) {
      expect(WorkSendCommandSchema.safeParse({ ...baseSend, model: badModel }).success).toBe(false);
    }
    for (const badEffort of ["high&calc", "high|id", "--bad", "high low"]) {
      expect(WorkSendCommandSchema.safeParse({ ...baseSend, effort: badEffort }).success).toBe(false);
    }
    for (const badSession of ["ses_1&calc.exe", "$(whoami)", "--resume", "ses 1"]) {
      expect(WorkSendCommandSchema.safeParse({ ...baseSend, externalSessionId: badSession }).success).toBe(false);
    }
    for (const badRuntime of ["claude&calc", "../bin/sh", "-v"]) {
      expect(WorkSendCommandSchema.safeParse({ ...baseSend, runtime: badRuntime }).success).toBe(false);
    }
  });

  it("derives first-line bounded thread auto-titles consistently across client and server", () => {
    expect(deriveWorkThreadAutoTitle("  First line\nSecond line  ")).toBe("First line");
    expect(deriveWorkThreadAutoTitle("   \n\t  ")).toBeUndefined();
    const longLine = `${"a".repeat(WORK_THREAD_TITLE_MAX_LENGTH - 1)}   overflow`;
    expect(deriveWorkThreadAutoTitle(longLine)).toBe("a".repeat(WORK_THREAD_TITLE_MAX_LENGTH - 1));
  });

  it("identifies empty failed work turns while keeping failed turns with text or attachments", () => {
    expect(isEmptyFailedWorkTurn({ status: "failed", finalText: "", blocks: [] })).toBe(true);
    expect(isEmptyFailedWorkTurn({
      status: "failed",
      finalText: "   ",
      blocks: [{ kind: "reasoning", text: "Thinking..." }, { kind: "tool_call", callId: "c1", name: "Read", category: "read", status: "completed" }],
    })).toBe(true);
    expect(isEmptyFailedWorkTurn({ status: "failed", finalText: "Partial answer", blocks: [] })).toBe(false);
    expect(isEmptyFailedWorkTurn({
      status: "failed",
      finalText: "",
      blocks: [{ kind: "text", text: "Streamed chunk before error" }],
    })).toBe(false);
    expect(isEmptyFailedWorkTurn({ status: "failed", finalText: "", blocks: [], attachmentCount: 1 })).toBe(false);
    expect(isEmptyFailedWorkTurn({ status: "completed", finalText: "", blocks: [] })).toBe(false);
    expect(isHiddenWorkTurn({ status: "failed", finalText: "", blocks: [] })).toBe(true);
    expect(isHiddenWorkTurn({ status: "completed", finalText: "NO_REPLY", blocks: [] })).toBe(true);
    expect(isHiddenWorkTurn({ status: "completed", finalText: "Done", blocks: [] })).toBe(false);
  });
});
