import { BOT_AUDIT_TEXT_MAX_BYTES } from "@alook/shared";
import { ALOOK_TOKEN_REDACTION_RE } from "../util/security.js";

const AUDIT_CREDENTIAL_NAME = String.raw`(?:[A-Za-z0-9]{1,32}[_-]){0,4}(?:api[_-]?key|access[_-]?key|secret(?:[_-]?access[_-]?key)?|client[_-]?secret|access[_-]?token|auth(?:orization)?|password|passwd|token|voucher)(?:[_-][A-Za-z0-9]{1,32}){0,4}`;
const AUDIT_QUOTED_CRED_RE = new RegExp(
  String.raw`(["'])(${AUDIT_CREDENTIAL_NAME})\1\s*[:=]\s*(["'])[^"'\r\n]*\3`,
  "gi",
);
const AUDIT_CRED_ASSIGN_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])((?:${AUDIT_CREDENTIAL_NAME})\s*[:=]\s*)(?!\[redacted\])[^\s,;}\]"']+`,
  "gi",
);

const PEM_BEGIN_PREFIX = "-----BEGIN ";
const PEM_END_PREFIX = "-----END ";
const PEM_KEY_SUFFIX = "PRIVATE KEY-----";
const MAX_PEM_LABEL_LEN = 64;

function isPemLabelChars(slice: string): boolean {
  for (let i = 0; i < slice.length; i += 1) {
    const code = slice.charCodeAt(i);
    const isUpper = code >= 65 && code <= 90;
    const isDigit = code >= 48 && code <= 57;
    if (!isUpper && !isDigit && code !== 32) return false;
  }
  return true;
}

function findPemMarker(text: string, prefix: string, from: number): { start: number; end: number } | null {
  let cursor = from;
  while (cursor < text.length) {
    const start = text.indexOf(prefix, cursor);
    if (start < 0) return null;
    const labelStart = start + prefix.length;
    const windowEnd = Math.min(text.length, labelStart + MAX_PEM_LABEL_LEN + PEM_KEY_SUFFIX.length);
    const relSuffix = text.slice(labelStart, windowEnd).indexOf(PEM_KEY_SUFFIX);
    if (relSuffix >= 0 && isPemLabelChars(text.slice(labelStart, labelStart + relSuffix))) {
      return { start, end: labelStart + relSuffix + PEM_KEY_SUFFIX.length };
    }
    cursor = labelStart;
  }
  return null;
}

function redactPemPrivateKeys(text: string): string {
  if (!text.includes(PEM_BEGIN_PREFIX) || !text.includes(PEM_END_PREFIX)) return text;
  let out = "";
  let copied = 0;
  let cursor = 0;
  while (cursor < text.length) {
    const begin = findPemMarker(text, PEM_BEGIN_PREFIX, cursor);
    if (!begin) break;
    const end = findPemMarker(text, PEM_END_PREFIX, begin.end);
    if (!end) break;
    out += text.slice(copied, begin.start) + "[redacted-private-key]";
    copied = end.end;
    cursor = end.end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

/**
 * Secret-only scrubber for `bot:audit_event` payloads. Redacts bearer/basic/provider/alook
 * tokens, PEM private keys, URL userinfo credentials, and credential assignments while
 * preserving file paths, shell commands, and Alook channel refs intact.
 */
export function scrubAuditSecrets(text: string): string {
  return redactPemPrivateKeys(text)
    .replace(ALOOK_TOKEN_REDACTION_RE, "[redacted-token]")
    .replace(/(Authorization\s*:\s*)(?:Bearer|Basic)\s+[^\s,;'"]+/gi, "$1[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b(?:sk-ant-|sk-proj-|sk-|xox[abprs]-|gh[pousr]_|github_pat_|glpat-|npm_|AIza)[A-Za-z0-9._-]{8,}\b|\bAKIA[0-9A-Z]{16}\b/g, "[redacted-token]")
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1$2:[redacted]@")
    .replace(AUDIT_QUOTED_CRED_RE, '$1$2$1:$3[redacted]$3')
    .replace(AUDIT_CRED_ASSIGN_RE, "$1[redacted]");
}

export const AUDIT_ERROR_MESSAGE_MAX_LEN = 2000;
const MAX_TARGET_CODE_UNITS = 200;

export function canonicalToolName(rawName: string): string {
  const lower = rawName.toLowerCase();
  switch (lower) {
    case "bash":
    case "shell":
      return "bash";
    case "read":
      return "read";
    case "edit":
    case "multiedit":
    case "file_change":
      return "edit";
    case "write":
      return "write";
    case "grep":
      return "grep";
    case "glob":
      return "glob";
    case "find":
      return "find";
    case "ls":
      return "ls";
    case "notebookedit":
    case "notebook_edit":
      return "notebook_edit";
    case "websearch":
    case "web_search":
      return "web_search";
    case "webfetch":
    case "web_fetch":
      return "web_fetch";
    case "todowrite":
    case "todo_write":
      return "todo_write";
    default:
      return lower;
  }
}

type ToolClass = "shell" | "file_target" | "pattern" | "fallthrough";

function classify(canonicalName: string): ToolClass {
  switch (canonicalName) {
    case "bash":
      return "shell";
    case "read":
    case "edit":
    case "write":
    case "ls":
    case "notebook_edit":
      return "file_target";
    case "grep":
    case "glob":
    case "find":
      return "pattern";
    default:
      return "fallthrough";
  }
}

function coerceInputRecord(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}

export function pickCommandString(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.command === "string") return rec.command;
  if (Array.isArray(rec.command)) return rec.command.filter((v) => typeof v === "string").join(" ");
  return undefined;
}

function pickFileTarget(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.file_path === "string") return rec.file_path;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.notebook_path === "string") return rec.notebook_path;
  return undefined;
}

function pickPatternTarget(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.pattern === "string") return rec.pattern;
  if (typeof rec.query === "string") return rec.query;
  if (typeof rec.path === "string") return rec.path;
  return undefined;
}

function pickFallthroughTarget(input: unknown): string | undefined {
  const rec = coerceInputRecord(input);
  if (!rec) return undefined;
  if (typeof rec.url === "string") return rec.url;
  if (typeof rec.query === "string") return rec.query;
  if (typeof rec.path === "string") return rec.path;
  if (typeof rec.name === "string") return rec.name;
  return undefined;
}

const ALOOK_CLI_ENV_VAR = "ALOOK_CLI";
const ALOOK_SHELL_INVOCATION_RE = new RegExp(
  `^(?:alook|\\$\\{?${ALOOK_CLI_ENV_VAR}\\}?)(\\s|$)`,
);

export function isAlookShellInvocation(command: string | undefined): boolean {
  if (!command) return false;
  return ALOOK_SHELL_INVOCATION_RE.test(command.trimStart());
}

export function truncateTargetToCodeUnits(s: string): string {
  if (s.length <= MAX_TARGET_CODE_UNITS) return s;
  let end = MAX_TARGET_CODE_UNITS - 1;
  const cu = s.charCodeAt(end - 1);
  if (cu >= 0xd800 && cu <= 0xdbff) end -= 1;
  return s.slice(0, end) + "…";
}

export function extractToolAudit(
  rawName: string,
  rawInput: unknown
): { name: string; target?: string; suppressed: boolean } {
  const name = canonicalToolName(rawName);
  const cls = classify(name);
  if (cls === "shell") {
    const raw = pickCommandString(rawInput);
    if (isAlookShellInvocation(raw)) {
      return { name, suppressed: true };
    }
    const firstLine = typeof raw === "string"
      ? raw.split("\n").map((s) => s.trim()).find((s) => s.length > 0)
      : undefined;
    if (!firstLine) return { name, suppressed: false };
    return { name, target: truncateTargetToCodeUnits(scrubAuditSecrets(firstLine)), suppressed: false };
  }
  let target: string | undefined;
  if (cls === "file_target") target = pickFileTarget(rawInput);
  else if (cls === "pattern") target = pickPatternTarget(rawInput);
  else target = pickFallthroughTarget(rawInput);
  if (typeof target !== "string" || target.length === 0) {
    return { name, suppressed: false };
  }
  return { name, target: truncateTargetToCodeUnits(scrubAuditSecrets(target)), suppressed: false };
}

export function truncateAuditText(
  text: string
): { text: string; truncated: boolean; chars: number } {
  const chars = [...text].length;
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= BOT_AUDIT_TEXT_MAX_BYTES) {
    return { text, truncated: false, chars };
  }
  let end = BOT_AUDIT_TEXT_MAX_BYTES;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  const truncatedText = buf.subarray(0, end).toString("utf8");
  return { text: truncatedText, truncated: true, chars };
}
