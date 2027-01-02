import { z } from "zod"
import { encodeAssetPathSegments, isSafePageAssetPath } from "@alook/shared/skill-markdown"
import { webInternalTransport, webSdk } from "@/lib/alook-sdk"
import { ApiError } from "@/lib/errors"

export const PageBundleAssetSchema = z.object({
  path: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  contentType: z.string().trim().min(1),
  size: z.number().nonnegative(),
  etag: z.string().trim().min(1).optional(),
  updatedAt: z.string().trim().min(1).optional(),
})
export type PageBundleAssetItem = z.infer<typeof PageBundleAssetSchema>

export const PageShareWriterSchema = z.object({
  userId: z.string().trim().min(1),
  handle: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  avatarUrl: z.string().trim().min(1).nullable().optional(),
  isBot: z.boolean().optional(),
  createdAt: z.string().trim().min(1).optional(),
})
export type PageShareWriterSummary = z.infer<typeof PageShareWriterSchema>

const SkillPageSummarySchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  title: z.string().trim().min(1),
  excerpt: z.string().trim().min(1).optional(),
})
export type SkillPageListItem = z.infer<typeof SkillPageSummarySchema>

const SkillPageListSchema = z.object({ pages: z.array(SkillPageSummarySchema) })
const SaveAssetSchema = z.object({
  path: z.string().min(1),
  size: z.number().nonnegative(),
  etag: z.string().trim().min(1).optional(),
})
const RevokeWriterSchema = z.object({
  removed: z.boolean(),
  writers: z.array(PageShareWriterSchema),
})

export class PageAssetConflictError extends Error {
  readonly status = 409
  readonly code = "asset_etag_conflict" as const
  readonly currentEtag?: string
  constructor(message: string, currentEtag?: string) {
    super(message)
    this.name = "PageAssetConflictError"
    this.currentEtag = currentEtag
  }
}

function encodeBundleAssetPath(relPath: string): string {
  const trimmed = relPath.trim()
  if (!isSafePageAssetPath(trimmed)) {
    throw new Error(`Invalid page asset path: ${relPath}`)
  }
  return encodeAssetPathSegments(trimmed)
}

function sourceQuery(sourceMessageId?: string): string {
  const trimmed = sourceMessageId?.trim()
  return trimmed ? `?sourceMessageId=${encodeURIComponent(trimmed)}` : ""
}

export function buildPageAssetUrl(pageId: string, relPath: string, sourceMessageId?: string): string {
  const base = `/api/community/pages/${encodeURIComponent(pageId)}/assets/${encodeBundleAssetPath(relPath)}`
  return `${base}${sourceQuery(sourceMessageId)}`
}

export async function listOwnedSkillPages(opts?: { limit?: number; signal?: AbortSignal }) {
  const raw = await webSdk.pages.list(
    { type: "skill", limit: opts?.limit ?? 50, includeExcerpt: true },
    { signal: opts?.signal },
  )
  return SkillPageListSchema.parse(raw).pages
}

export async function fetchPageBundleAssetText(
  pageId: string,
  relPath: string,
  opts?: { sourceMessageId?: string; signal?: AbortSignal },
): Promise<{ text: string; etag?: string }> {
  const res = await webInternalTransport.fetchPageAssetRaw(
    buildPageAssetUrl(pageId, relPath, opts?.sourceMessageId),
    { signal: opts?.signal },
  )
  if (!res.ok) throw new ApiError(`Failed to load file (${res.status})`, res.status)
  const text = await res.text()
  const etag = res.headers.get("etag")?.trim().replace(/^W\//, "").replace(/^"|"$/g, "")
  return { text, ...(etag ? { etag } : {}) }
}

export async function savePageBundleAssetText(
  pageId: string,
  input: { path: string; text: string; contentType?: string; ifMatch?: string; sourceMessageId?: string },
) {
  encodeBundleAssetPath(input.path)
  const form = new FormData()
  const filename = input.path.split("/").pop() || "file.txt"
  form.append("file", new Blob([input.text], { type: input.contentType || "text/plain; charset=utf-8" }), filename)
  form.append("path", input.path)
  if (input.ifMatch) form.append("ifMatch", input.ifMatch)
  const url = `/api/community/pages/${encodeURIComponent(pageId)}/assets${sourceQuery(input.sourceMessageId)}`
  const res = await webInternalTransport.savePageAssetRaw(url, form)
  const raw = await res.json().catch(() => null) as Record<string, unknown> | null
  if (res.status === 409 && raw?.code === "asset_etag_conflict") {
    throw new PageAssetConflictError(
      typeof raw.error === "string" ? raw.error : "File was updated elsewhere",
      typeof raw.etag === "string" ? raw.etag : undefined,
    )
  }
  if (!res.ok) {
    throw new ApiError(typeof raw?.error === "string" ? raw.error : `Failed to save file (${res.status})`, res.status)
  }
  return SaveAssetSchema.parse(raw)
}

export async function deletePageBundleAsset(pageId: string, relPath: string, sourceMessageId?: string) {
  await webSdk.pages.deleteAsset(pageId, relPath, sourceMessageId)
}

export const SKILL_ENTRY_PATH = "SKILL.md"
const MAX_INLINE_PREVIEW_BYTES = 256 * 1024

export const TEXT_EXT_LANG: Record<string, string> = {
  py: "python", ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript",
  cjs: "javascript", sh: "bash", bash: "bash", zsh: "bash", json: "json", yaml: "yaml", yml: "yaml",
  toml: "toml", sql: "sql", css: "css", html: "html", xml: "xml", go: "go", rs: "rust",
  md: "markdown", markdown: "markdown", txt: "text", csv: "csv", tsv: "text", env: "text",
  ini: "text", cfg: "text",
}
export const PROSE_EXTS = new Set(["md", "markdown", "txt", "csv", "tsv", "env", "ini", "cfg"])

export function bundleAssetExtOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

export function isMarkdownBundleAsset(asset: PageBundleAssetItem): boolean {
  const ext = bundleAssetExtOf(asset.path)
  return ext === "md" || ext === "markdown"
}

export function isPreviewableBundleAsset(asset: PageBundleAssetItem): boolean {
  if (asset.size > MAX_INLINE_PREVIEW_BYTES) return false
  return Object.hasOwn(TEXT_EXT_LANG, bundleAssetExtOf(asset.path))
    || asset.contentType.startsWith("text/")
    || asset.contentType === "application/json"
}

export function formatBundleAssetSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}\u00A0B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)}\u00A0KB`
  return `${(kb / 1024).toFixed(1)}\u00A0MB`
}

export async function revokePageShareWriter(pageId: string, userId: string) {
  return RevokeWriterSchema.parse(await webSdk.pages.revokeWriter(pageId, userId))
}
