import { redactPemPrivateKeys } from "@alook/agent-driver/host";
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
    .replace(/\b(?:(?:sk-ant-|sk-proj-|sk-|xox[abprs]-|gh[pousr]_|github_pat_|glpat-|AIza)[A-Za-z0-9._-]{8,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g, "[redacted-token]")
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
    case "run_command":
    case "run_terminal_command":
    case "powershell":
    case "exec":
    case "exec_command":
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
  for (const raw of [rec.command, rec.CommandLine, rec.cmd]) {
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) return raw.filter((v) => typeof v === "string").join(" ");
  }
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
const BARE_ALOOK_PREFIX_RE = /^alook(?:[ \t]+|$)/;
const POSIX_VAR_PREFIX_RE = new RegExp(
  `^(?:\\$${ALOOK_CLI_ENV_VAR}|\\$\\{${ALOOK_CLI_ENV_VAR}\\}`
  + `|"\\$${ALOOK_CLI_ENV_VAR}"|"\\$\\{${ALOOK_CLI_ENV_VAR}\\}")(?:[ \\t]+|$)`,
);
const POWERSHELL_PREFIX_RE = new RegExp(
  `^&[ \\t]+(?:\\$[Ee][Nn][Vv]:${ALOOK_CLI_ENV_VAR}`
  + `|"\\$[Ee][Nn][Vv]:${ALOOK_CLI_ENV_VAR}")(?:[ \\t]+|$)`,
);
const SAFE_ALOOK_FIRST_ARG_RE = /^(?:[A-Za-z]|--?[A-Za-z])/;
const TRAILING_LITERAL_HEREDOC_RE = /(?:^|[ \t])<<(-?)[ \t]*'([A-Za-z0-9_-]+)'[ \t]*$/;
const UNSAFE_ARG_CHAR_RE = /[\u2018-\u201b\u201c-\u201e\u2028\u2029\x00-\x08\x0b-\x1f\x7f]/;

function hasSafeAlookArgs(
  argsText: string,
  powerShellMode: boolean,
  allowSingleQuotedCmdMeta: boolean,
): boolean {
  if (UNSAFE_ARG_CHAR_RE.test(argsText)) return false;
  let quote: "'" | '"' | null = null;
  let dqInSingle = 0;
  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText[i]!;
    if (quote === "'") {
      if (ch === "'") {
        if (!allowSingleQuotedCmdMeta && dqInSingle % 2 !== 0) return false;
        quote = null;
        dqInSingle = 0;
      } else if (!allowSingleQuotedCmdMeta) {
        if (ch === '"') dqInSingle += 1;
        else if (
          ch === "&" || ch === "|" || ch === ">" || ch === "<"
          || ch === "(" || ch === ")" || ch === "^"
        ) {
          return false;
        }
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "`" || (ch === "$" && (argsText[i + 1] === "(" || argsText[i + 1] === "{"))) {
        return false;
      }
      if (!powerShellMode && ch === "\\") return false;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      ch === ";" || ch === "|" || ch === "&" || ch === ">"
      || ch === "<" || ch === "`" || ch === "(" || ch === ")"
      || ch === "^" || ch === "{" || ch === "}"
    ) {
      return false;
    }
    if (!powerShellMode && ch === "$" && argsText[i + 1] === "'") return false;
    if (!powerShellMode && ch === "\\") return false;
    if (ch === "#" && (i === 0 || argsText[i - 1] === " " || argsText[i - 1] === "\t")) {
      return false;
    }
  }
  return quote === null;
}

export function isAlookShellInvocation(
  command: string | undefined,
  shellFlavor: "posix" | "powershell" | "auto" = "auto",
): boolean {
  if (!command) return false;
  const trimmed = command.trimStart();
  const nlIdx = trimmed.indexOf("\n");
  const firstLine = (nlIdx === -1 ? trimmed : trimmed.slice(0, nlIdx)).replace(/\r$/, "");
  if (firstLine.includes("\r")) return false;
  const psMatch = shellFlavor === "posix" ? null : POWERSHELL_PREFIX_RE.exec(firstLine);
  const prefixMatch = psMatch
    ?? BARE_ALOOK_PREFIX_RE.exec(firstLine)
    ?? (shellFlavor === "powershell" ? null : POSIX_VAR_PREFIX_RE.exec(firstLine));
  if (!prefixMatch) return false;

  const powerShellMode = shellFlavor === "powershell" || psMatch !== null;
  const rest = firstLine.slice(prefixMatch[0].length);
  if (rest.length > 0 && !SAFE_ALOOK_FIRST_ARG_RE.test(rest)) return false;
  if (powerShellMode) {
    if (nlIdx !== -1 || trimmed.includes("\r")) return false;
    return hasSafeAlookArgs(rest, true, true);
  }

  const hm = TRAILING_LITERAL_HEREDOC_RE.exec(rest);
  const argsText = hm ? rest.slice(0, hm.index) : rest;
  if (!hasSafeAlookArgs(argsText, false, shellFlavor === "posix")) return false;
  if (nlIdx === -1) return hm === null;

  const tailLines = trimmed.slice(nlIdx + 1).split(/\r?\n/);
  if (!hm) return tailLines.every((line) => line.trim().length === 0);
  const stripTabs = hm[1] === "-";
  const delimiter = hm[2]!;
  const termIdx = tailLines.findIndex(
    (line) => (stripTabs ? line.replace(/^\t+/, "") : line) === delimiter,
  );
  return termIdx !== -1 && tailLines.slice(termIdx + 1).every((line) => line.trim().length === 0);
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
    const shellFlavor = name === "powershell" ? "powershell" : name === "bash" ? "posix" : "auto";
    if (isAlookShellInvocation(raw, shellFlavor)) {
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
