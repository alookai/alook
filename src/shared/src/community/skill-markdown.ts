import { sniffStickerImage } from "./meme";
import {
  ALOOK_DOC_EXCERPT_MAX_CHARS,
  deriveDocTitle,
  extractDocExcerpt,
  PAGE_BUNDLE_POLICIES,
  type AlookDocPageKind,
} from "./page";

export { PAGE_BUNDLE_POLICIES };
export const PAGE_ZIP_MAX_BYTES = 16 * 1024 * 1024;
export const PAGE_ZIP_MAX_UNPACKED_BYTES = 32 * 1024 * 1024;
export const PAGE_ASSET_MAX_PATH_LENGTH = 200;
export const SKILL_DESCRIPTION_MAX_CHARS = 2048;

export interface AlookSkillMeta { name?: string; description?: string }
export interface ParsedSkillFrontmatter { meta: AlookSkillMeta; bodyMarkdown: string; hasFrontmatter: boolean }

const FRONTMATTER_KEY_RE = /^([A-Za-z0-9_-]{1,64}):[ \t]*(.*)$/;
const BLOCK_SCALAR_RE = /^([|>])(?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+#.*)?$/;
const SAFE_MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}(?:;[ \t]*charset=[a-z0-9._-]+)?$/i;
export const SAFE_INLINE_RASTER_MIMES: ReadonlySet<string> = new Set([
  "image/png", "image/jpeg", "image/webp", "image/gif",
]);
export const PAGE_ASSET_PATH_PATTERN =
  "(?!.*\\.\\.)[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\\/[A-Za-z0-9_-][A-Za-z0-9._-]*){0,3}";
const PAGE_ASSET_PATH_RE = new RegExp(`^${PAGE_ASSET_PATH_PATTERN}$`);

const SKILL_MIME_BY_EXT: Readonly<Record<string, string>> = {
  md: "text/markdown", markdown: "text/markdown", txt: "text/plain", json: "application/json",
  jsonl: "application/x-ndjson", yaml: "application/yaml", yml: "application/yaml",
  toml: "application/toml", xml: "application/xml", csv: "text/csv",
  tsv: "text/tab-separated-values", html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript",
  ts: "text/typescript", tsx: "text/typescript", py: "text/x-python",
  sh: "text/x-shellscript", bash: "text/x-shellscript", sql: "text/x-sql",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  webp: "image/webp", gif: "image/gif", pdf: "application/pdf",
};

function parseYamlScalar(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const sq = s.match(/^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/);
  if (sq) return sq[1]!.replace(/''/g, "'");
  const dq = s.match(/^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/);
  if (dq) {
    return dq[1]!.replace(/\\([\\nrt"])/g, (_, c: string) =>
      c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c,
    );
  }
  return s.replace(/[ \t]+#.*$/, "").trim();
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const text = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length < 2 || !/^---[ \t]*$/.test(lines[0]!)) {
    return { meta: {}, bodyMarkdown: markdown, hasFrontmatter: false };
  }
  const closeIdx = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line));
  if (closeIdx < 0) return { meta: {}, bodyMarkdown: markdown, hasFrontmatter: false };

  const meta: AlookSkillMeta = {};
  for (let i = 1; i < closeIdx; i += 1) {
    const line = lines[i]!;
    if (!line.trim() || /^[ \t]/.test(line) || line.startsWith("#")) continue;
    const match = FRONTMATTER_KEY_RE.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const rest = match[2]!.trim();
    const block = BLOCK_SCALAR_RE.exec(rest);
    let value: string;
    if (block) {
      const parts: string[] = [];
      let indent = -1;
      while (i + 1 < closeIdx) {
        const next = lines[i + 1]!;
        if (!next.trim()) {
          parts.push("");
          i += 1;
          continue;
        }
        const lead = next.match(/^[ \t]+/)?.[0].length ?? 0;
        if (lead === 0) break;
        if (indent < 0) indent = lead;
        parts.push(next.slice(Math.min(indent, lead)));
        i += 1;
      }
      while (parts.at(-1) === "") parts.pop();
      value = (block[1] === ">" ? parts.join(" ") : parts.join("\n")).trim();
    } else {
      value = parseYamlScalar(rest);
    }
    const compact = value.replace(/\s+/g, " ").trim();
    if (!compact) continue;
    if (key === "name") meta.name = compact.slice(0, 256);
    else if (key === "description") meta.description = compact.slice(0, SKILL_DESCRIPTION_MAX_CHARS);
  }

  const bodyLines = lines.slice(closeIdx + 1);
  if (bodyLines[0] === "") bodyLines.shift();
  return { meta, bodyMarkdown: bodyLines.join("\n"), hasFrontmatter: true };
}

export function deriveSkillTitle(markdown: string, fallback = "Untitled skill"): string {
  const { meta, bodyMarkdown } = parseSkillFrontmatter(markdown);
  return meta.name || deriveDocTitle(bodyMarkdown, fallback);
}

export function deriveDocPageTitle(
  kind: AlookDocPageKind,
  markdown: string,
  explicitTitle?: string,
  fallback?: string,
): string {
  const trimmed = explicitTitle?.trim();
  if (trimmed) return trimmed.slice(0, 256);
  if (kind === "dashboard") return (fallback?.trim() || "Untitled dashboard").slice(0, 256);
  if (PAGE_BUNDLE_POLICIES[kind].hasFrontmatter) return deriveSkillTitle(markdown, fallback).slice(0, 256);
  return deriveDocTitle(markdown, fallback).slice(0, 256);
}

export function extractSkillExcerpt(markdown: string, maxChars = ALOOK_DOC_EXCERPT_MAX_CHARS): string | undefined {
  const { meta, bodyMarkdown } = parseSkillFrontmatter(markdown);
  if (meta.description) {
    return meta.description.length <= maxChars
      ? meta.description
      : `${meta.description.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  }
  return extractDocExcerpt(bodyMarkdown, maxChars);
}

export function isSafePageAssetPath(relPath: string, entryFileName?: string): boolean {
  return relPath.length <= PAGE_ASSET_MAX_PATH_LENGTH
    && (!entryFileName || relPath.toLowerCase() !== entryFileName.toLowerCase())
    && PAGE_ASSET_PATH_RE.test(relPath);
}

export const skillAssetBasename = (relPath: string): string => relPath.slice(relPath.lastIndexOf("/") + 1);

export function encodeAssetPathSegments(relPath: string): string {
  if (!isSafePageAssetPath(relPath)) throw new Error(`Invalid asset path: ${relPath}`);
  return relPath.split("/").map(encodeURIComponent).join("/");
}

export function isSafeInlineRasterMime(contentType: string): boolean {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return SAFE_INLINE_RASTER_MIMES.has(base);
}

export function inferSkillAssetContentType(relPath: string): string {
  const base = skillAssetBasename(relPath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "application/octet-stream";
  const mime = SKILL_MIME_BY_EXT[base.slice(dot + 1).toLowerCase()];
  if (!mime) return "application/octet-stream";
  return mime.startsWith("text/") || /^application\/(json|xml|yaml|toml|x-ndjson)$/.test(mime)
    ? `${mime}; charset=utf-8`
    : mime;
}

export function resolveSafePageAssetMime(
  relPath: string,
  bytes: Uint8Array,
  claimedContentType?: string,
): string {
  const trimmed = claimedContentType?.trim() ?? "";
  const base = trimmed.split(";")[0]?.trim().toLowerCase() ?? "";
  const candidate = base && base !== "application/octet-stream" && SAFE_MIME_RE.test(trimmed)
    ? trimmed
    : inferSkillAssetContentType(relPath);
  if (isSafeInlineRasterMime(candidate)) {
    const sniffed = sniffStickerImage(bytes);
    return sniffed && SAFE_INLINE_RASTER_MIMES.has(sniffed.contentType)
      ? sniffed.contentType
      : "application/octet-stream";
  }
  return candidate;
}
