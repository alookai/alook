import { z } from "zod";

const pageId = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);

export const ALOOK_PAGE_EMBED_KIND = "alook_page" as const;

export const ALOOK_DOC_MAX_BYTES = 512 * 1024;
export const ALOOK_DOC_EXCERPT_MAX_CHARS = 240;

export const AlookPageEmbedSchema = z.strictObject({
  kind: z.literal(ALOOK_PAGE_EMBED_KIND),
  id: pageId,
  type: z.string().min(1).max(64).regex(/^[a-z][a-z0-9-]*$/),
  title: z.string().trim().min(1).max(256),
  excerpt: z.string().trim().min(1).max(ALOOK_DOC_EXCERPT_MAX_CHARS).optional(),
});

export type AlookPageEmbed = z.infer<typeof AlookPageEmbedSchema>;

export const AlookDocUpdateSchema = z.strictObject({
  markdown: z.string(),
  title: z.string().trim().min(1).max(256).optional(),
  ifMatch: z.string().trim().min(1).max(256),
  themeCss: z.string().max(64 * 1024).nullable().optional(),
});

export type AlookDocUpdate = z.infer<typeof AlookDocUpdateSchema>;

export function deriveDocTitle(markdown: string, fallback = "Untitled doc"): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^<!--[\s\S]*-->$/.test(line)) continue;
    const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch?.[1]) {
      const cleaned = stripInlineMarkdown(headingMatch[1]).slice(0, 256).trim();
      if (cleaned) return cleaned;
    }
    break;
  }
  const normalizedFallback = fallback.trim().slice(0, 256);
  return normalizedFallback || "Untitled doc";
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractDocExcerpt(markdown: string, maxChars = ALOOK_DOC_EXCERPT_MAX_CHARS): string | undefined {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const parts: string[] = [];
  let inFence = false;
  let skippedFirstHeading = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !trimmed) continue;
    if (/^<!--[\s\S]*-->$/.test(trimmed) || trimmed === "|||") continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^\|?[\s:-]+\|[\s|:-]*$/.test(trimmed)) continue;
    if (/^>\s*\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]$/i.test(trimmed)) continue;
    if (!skippedFirstHeading && /^#\s+/.test(trimmed)) {
      skippedFirstHeading = true;
      continue;
    }
    const withoutPrefix = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s?/, "")
      .replace(/^[-*+]\s+\[[ xX]\]\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .replace(/\s*\|\s*/g, " · ");
    const cleaned = stripInlineMarkdown(withoutPrefix);
    if (!cleaned) continue;
    parts.push(cleaned);
    if (parts.join(" ").length >= maxChars + 40) break;
  }

  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return undefined;
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function getAlookPageEmbeds(embeds: readonly unknown[] | undefined): AlookPageEmbed[] {
  const pages = new Map<string, AlookPageEmbed>();
  for (const value of embeds ?? []) {
    const result = AlookPageEmbedSchema.safeParse(value);
    if (result.success) pages.set(result.data.id, result.data);
  }
  return [...pages.values()];
}

export const AlookPageSourceSchema = z.strictObject({ sourceMessageId: z.string().min(1).max(128).optional() });

export const AlookPagePublicTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const AlookPageSharePatchSchema = z.strictObject({
  publicAccess: z.boolean(),
});

export const AlookPageViewerSchema = z.strictObject({
  embedUrl: z.url(),
  allowedOrigins: z.array(z.url()).min(1).max(2),
  expiresAt: z.iso.datetime(),
  canManageShare: z.boolean().optional(),
});

export type AlookPageViewer = z.infer<typeof AlookPageViewerSchema>;

export const PAGE_COVER_MAX_BYTES = 2 * 1024 * 1024;
export function pageCoverContentType(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (!bytes.length || bytes.length > PAGE_COVER_MAX_BYTES) return null;
  const at = (offset: number, value: string) => [...value].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  if (bytes.length >= 33 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value) && at(12, "IHDR")) return "image/png";
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217) return "image/jpeg";
  if (bytes.length >= 20 && at(0, "RIFF") && at(8, "WEBP") && ["VP8 ", "VP8L", "VP8X"].some(value => at(12, value)) && new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) === bytes.length - 8) return "image/webp";
  return null;
}
