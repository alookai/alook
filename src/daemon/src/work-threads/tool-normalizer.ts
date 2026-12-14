import * as path from "node:path";
import {
  WORK_TOOL_DIFF_PREVIEW_MAX_BYTES, WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES, WORK_TOOL_TARGET_MAX_BYTES,
  truncateUtf8, type WorkToolCategory, type WorkToolDiff,
} from "@alook/shared/community-cli-contract";

const CATEGORY_RULES: ReadonlyArray<readonly [RegExp, WorkToolCategory]> = [
  [/^(edit|write|multiedit|notebookedit|apply_patch|patch|str_replace|create_file|write_file|replace_file_content|multi_replace_file_content|file_change)/i, "edit"],
  [/^(bash|shell|exec|run_command|terminal|command_execution|exec_command)/i, "command"],
  [/^(read|view|read_file|view_file|cat|open_file|list_dir)/i, "read"],
  [/^(grep|glob|find|search|ripgrep|websearch|web_search|webfetch|web_fetch|find_by_name|grep_search)/i, "search"],
];
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/m;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function pickStr(obj: Record<string, unknown>, keys: readonly string[], allowEmpty = false): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && (allowEmpty || v.trim().length > 0)) return allowEmpty ? v : v.trim();
  }
  return undefined;
}

function relPath(raw: string, cwd?: string): string {
  if (!cwd) return raw;
  const rel = path.relative(cwd, path.isAbsolute(raw) ? raw : path.resolve(cwd, raw));
  return rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel.replaceAll("\\", "/") : raw;
}

export function classifyToolCategory(name: string): WorkToolCategory {
  const n = name.trim();
  return CATEGORY_RULES.find(([re]) => re.test(n))?.[1] ?? "other";
}

export function extractToolTarget(category: WorkToolCategory, input: unknown, cwd?: string): string | undefined {
  if (typeof input === "string" && input.trim()) {
    const t = input.trim();
    const raw = PATCH_FILE_RE.exec(t)?.[1]?.trim() ?? t.split("\n")[0] ?? t;
    return truncateUtf8(category === "edit" || category === "read" ? relPath(raw, cwd) : raw, WORK_TOOL_TARGET_MAX_BYTES);
  }
  const obj = asRecord(input);
  if (!obj) return undefined;
  if (category === "command") {
    const cmd = pickStr(obj, ["command", "cmd", "CommandLine", "script"])
      ?? (Array.isArray(obj.command) ? obj.command.filter((x): x is string => typeof x === "string").join(" ").trim() || undefined : undefined);
    return cmd ? truncateUtf8(cmd, WORK_TOOL_TARGET_MAX_BYTES) : undefined;
  }
  if (category === "search") {
    const q = pickStr(obj, ["pattern", "Pattern", "query", "Query", "url", "Url"]);
    const scope = pickStr(obj, ["path", "file_path", "filePath", "SearchPath", "SearchDirectory", "DirectoryPath"]);
    if (q) {
      const sameAsCwd = Boolean(cwd && scope && path.resolve(cwd, scope) === path.resolve(cwd));
      const relScope = scope && !sameAsCwd ? relPath(scope, cwd) : undefined;
      return truncateUtf8(relScope && relScope !== "." ? `${q} in ${relScope}` : q, WORK_TOOL_TARGET_MAX_BYTES);
    }
    if (scope) return truncateUtf8(relPath(scope, cwd), WORK_TOOL_TARGET_MAX_BYTES);
    return undefined;
  }
  const fp = pickStr(obj, ["file_path", "path", "filePath", "target_file", "TargetFile", "AbsolutePath", "DirectoryPath"]);
  if (fp) return truncateUtf8(relPath(fp, cwd), WORK_TOOL_TARGET_MAX_BYTES);
  const patchText = pickStr(obj, ["patch", "input"]);
  const patchFile = patchText ? PATCH_FILE_RE.exec(patchText)?.[1]?.trim() : undefined;
  if (patchFile) return truncateUtf8(relPath(patchFile, cwd), WORK_TOOL_TARGET_MAX_BYTES);
  const q = pickStr(obj, ["pattern", "query", "Query", "url", "Url"]);
  return q ? truncateUtf8(q, WORK_TOOL_TARGET_MAX_BYTES) : undefined;
}

const lineCount = (s: string): number => (s ? s.split("\n").length : 0);
const previewDiff = (o: string, n: string): string => truncateUtf8(
  [...(o ? o.split("\n").slice(0, 24).map((l) => `-${l}`) : []), ...(n ? n.split("\n").slice(0, 24).map((l) => `+${l}`) : [])].join("\n"),
  WORK_TOOL_DIFF_PREVIEW_MAX_BYTES,
);

export function extractToolDiff(category: WorkToolCategory, input: unknown): WorkToolDiff | undefined {
  if (category !== "edit") return undefined;
  const obj = asRecord(input);
  const patch = typeof input === "string" ? input : obj ? pickStr(obj, ["patch", "diff"]) : undefined;
  if (patch) {
    let added = 0; let removed = 0;
    for (const line of patch.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
    }
    return { added, removed, preview: truncateUtf8(patch, WORK_TOOL_DIFF_PREVIEW_MAX_BYTES) };
  }
  if (!obj) return undefined;
  const o = pickStr(obj, ["old_string", "oldText", "TargetContent"], true);
  const n = pickStr(obj, ["new_string", "newText", "ReplacementContent"], true);
  if (o !== undefined || n !== undefined) return { added: lineCount(n ?? ""), removed: lineCount(o ?? ""), preview: previewDiff(o ?? "", n ?? "") };
  const c = pickStr(obj, ["content", "CodeContent"], true);
  return c !== undefined ? { added: lineCount(c), removed: 0, preview: previewDiff("", c) } : undefined;
}

function safeJsonStringify(value: unknown): string {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

export function formatToolOutputPreview(output: unknown): string | undefined {
  if (output === undefined || output === null) return undefined;
  let text: string;
  if (typeof output === "string") text = output;
  else if (Array.isArray(output)) {
    const parts = output.map((i) => (typeof i === "string" ? i : typeof asRecord(i)?.text === "string" ? (asRecord(i)!.text as string) : "")).filter(Boolean);
    text = parts.length > 0 ? parts.join("\n") : safeJsonStringify(output);
  } else {
    const rec = asRecord(output);
    const joined = rec ? [rec.stdout, rec.stderr, rec.output, rec.content, rec.text].filter((v): v is string => typeof v === "string" && v.length > 0).join("\n") : "";
    text = joined || safeJsonStringify(output);
  }
  const trimmed = text.trim();
  return trimmed ? truncateUtf8(trimmed, WORK_TOOL_OUTPUT_PREVIEW_MAX_BYTES) : undefined;
}
