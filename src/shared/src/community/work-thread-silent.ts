import type { WorkTurnBlock, WorkTurnTerminalStatus } from "./work-turn-embed";

const SILENT_WORK_REPLY_SENTINEL = "NO_REPLY";
const SILENT_WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["```", "```"],
  ["**", "**"],
  ["__", "__"],
  ["`", "`"],
  ['"', '"'],
  ["'", "'"],
];
const SHELL_CHAIN_OR_REDIRECT_RE = /[;&|><`\r\n]|\$\(/;
const ALOOK_CLI_BINS = new Set(["$ALOOK_CLI", "${ALOOK_CLI}", "alook", "alook-cli"]);
const READ_ONLY_SIMPLE_BINS = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "stat", "file", "which", "rg", "grep", "find"]);
const READ_ONLY_GIT_SUBS = new Set(["status", "log", "diff", "show", "rev-parse"]);
const READ_ONLY_GIT_BRANCH_FLAGS = new Set(["--list", "--show-current", "-a", "-r", "-v", "-vv"]);
const FIND_MUTATING_FLAGS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
const READ_ONLY_CLI_PAIRS = new Set([
  "channel:list",
  "channel:history",
  "channel:member",
  "server:list",
  "server:member",
  "friend:list",
  "schedule:list",
  "clone:list",
  "page:read",
  "page:list",
  "page:preview",
]);

function isInvisibleOrWhitespace(code: number): boolean {
  return (
    code === 0x20
    || (code >= 0x09 && code <= 0x0d)
    || code === 0x00a0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200d)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x2060
    || code === 0x3000
    || code === 0xfeff
  );
}

function skipInvisible(text: string, from: number): number {
  let i = from;
  while (i < text.length && isInvisibleOrWhitespace(text.charCodeAt(i))) i += 1;
  return i;
}

function stripInvisibleTrim(text: string): string {
  const start = skipInvisible(text, 0);
  let end = text.length;
  while (end > start && isInvisibleOrWhitespace(text.charCodeAt(end - 1))) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

function unwrapSilentSentinel(text: string): string {
  let current = stripInvisibleTrim(text);
  for (const [open, close] of SILENT_WRAPPER_PAIRS) {
    if (current.length > open.length + close.length && current.startsWith(open) && current.endsWith(close)) {
      current = stripInvisibleTrim(current.slice(open.length, current.length - close.length));
      break;
    }
  }
  return current;
}

export function isSilentWorkReplyText(text: string): boolean {
  return unwrapSilentSentinel(text) === SILENT_WORK_REPLY_SENTINEL;
}

function matchSilentPrefixWithWrapper(text: string, open: string, close: string): boolean {
  let pos = skipInvisible(text, 0);
  if (pos >= text.length) return true;
  if (open.length > 0) {
    if (text.length - pos <= open.length) return open.startsWith(text.slice(pos));
    if (!text.startsWith(open, pos)) return false;
    pos = skipInvisible(text, pos + open.length);
    if (pos >= text.length) return true;
  }
  if (text.length - pos <= SILENT_WORK_REPLY_SENTINEL.length) {
    return SILENT_WORK_REPLY_SENTINEL.startsWith(text.slice(pos));
  }
  if (!text.startsWith(SILENT_WORK_REPLY_SENTINEL, pos)) return false;
  pos = skipInvisible(text, pos + SILENT_WORK_REPLY_SENTINEL.length);
  if (pos >= text.length) return true;
  if (close.length > 0) {
    if (text.length - pos <= close.length) return close.startsWith(text.slice(pos));
    if (!text.startsWith(close, pos)) return false;
    pos = skipInvisible(text, pos + close.length);
  }
  return pos >= text.length;
}

export function couldBeSilentWorkReplyPrefix(text: string): boolean {
  if (matchSilentPrefixWithWrapper(text, "", "")) return true;
  for (const [open, close] of SILENT_WRAPPER_PAIRS) {
    if (matchSilentPrefixWithWrapper(text, open, close)) return true;
  }
  return false;
}

export function isReadOnlyWorkCommand(target?: string | null): boolean {
  if (!target) return false;
  const trimmed = target.trim();
  if (!trimmed || trimmed.endsWith("…") || SHELL_CHAIN_OR_REDIRECT_RE.test(trimmed)) return false;
  const parts = trimmed.split(/\s+/);
  const [bin, sub, sub2, sub3] = parts;
  if (!bin) return false;
  if (ALOOK_CLI_BINS.has(bin)) {
    if (sub === "-h" || sub === "--help") return true;
    if (sub === "inbox" && sub2 === "pull") return !parts.slice(3).some((arg) => arg === "--ack" || arg.startsWith("--ack="));
    if (sub && sub2 && READ_ONLY_CLI_PAIRS.has(`${sub}:${sub2}`)) return true;
    if (sub === "message" && (sub2 === "property" || sub2 === "mark") && sub3 === "list") return true;
    return sub === "platform" && (sub2 === "bot" || sub2 === "machine") && (sub3 === "--list" || sub3 === "list");
  }
  if (bin === "git") {
    if (sub !== undefined && READ_ONLY_GIT_SUBS.has(sub)) {
      return !parts.slice(2).some((arg) => arg === "--output" || arg.startsWith("--output="));
    }
    return sub === "branch" && parts.slice(2).every((arg) => READ_ONLY_GIT_BRANCH_FLAGS.has(arg));
  }
  return READ_ONLY_SIMPLE_BINS.has(bin) && (bin !== "find" || !parts.slice(1).some((arg) => FIND_MUTATING_FLAGS.has(arg)));
}

export function sanitizeWorkTurnSilentSentinel(
  blocks: readonly WorkTurnBlock[],
  finalText: string,
): { blocks: WorkTurnBlock[]; finalText: string } {
  const sanitizedBlocks = blocks.filter(
    (block) => !(block.kind === "text" && isSilentWorkReplyText(block.text)),
  );
  if (!isSilentWorkReplyText(finalText)) {
    return { blocks: sanitizedBlocks, finalText };
  }
  let trailingStart = sanitizedBlocks.length;
  while (trailingStart > 0 && sanitizedBlocks[trailingStart - 1]?.kind === "text") trailingStart -= 1;
  const nextFinalText = sanitizedBlocks
    .slice(trailingStart)
    .map((b) => (b as Extract<WorkTurnBlock, { kind: "text" }>).text)
    .join("\n\n");
  return { blocks: sanitizedBlocks, finalText: nextFinalText };
}

export function isSilentCompletedWorkTurn(input: {
  status: WorkTurnTerminalStatus;
  finalText: string;
  blocks: readonly WorkTurnBlock[];
  error?: string | null;
  attachmentCount?: number;
}): boolean {
  if (input.status !== "completed") return false;
  if (input.error?.trim()) return false;
  if ((input.attachmentCount ?? 0) > 0) return false;
  const trimmed = stripInvisibleTrim(input.finalText);
  if (trimmed.length > 0 && !isSilentWorkReplyText(input.finalText)) return false;
  return !input.blocks.some(
    (block) =>
      (block.kind === "text" && stripInvisibleTrim(block.text).length > 0 && !isSilentWorkReplyText(block.text))
      || (block.kind === "tool_call"
        && block.category !== "read"
        && block.category !== "search"
        && !(block.category === "command" && isReadOnlyWorkCommand(block.target))),
  );
}

export function isEmptyFailedWorkTurn(input: {
  status: WorkTurnTerminalStatus;
  finalText: string;
  blocks: readonly WorkTurnBlock[];
  attachmentCount?: number;
}): boolean {
  if (input.status !== "failed") return false;
  if ((input.attachmentCount ?? 0) > 0) return false;
  if (stripInvisibleTrim(input.finalText).length > 0) return false;
  return !input.blocks.some(
    (block) => block.kind === "text" && stripInvisibleTrim(block.text).length > 0,
  );
}

export function isHiddenWorkTurn(input: {
  status: WorkTurnTerminalStatus;
  finalText: string;
  blocks: readonly WorkTurnBlock[];
  error?: string | null;
  attachmentCount?: number;
}): boolean {
  return isSilentCompletedWorkTurn(input) || isEmptyFailedWorkTurn(input);
}
