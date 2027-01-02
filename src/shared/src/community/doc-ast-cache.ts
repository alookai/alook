import { markdownToDocJson, type DocNode } from "./doc-markdown"
import type { AlookDocPageKind } from "./page"
import { parseSkillFrontmatter } from "./skill-markdown"

const DOC_AST_CACHE_VERSION = 1

export interface DocAstBucket {
  get(key: string): Promise<{ text(): Promise<string> } | null>
  put(
    key: string,
    value: Uint8Array,
    options?: {
      httpMetadata?: { contentType?: string }
      customMetadata?: Record<string, string>
    },
  ): Promise<unknown>
}

export interface StoredDocAst {
  sourceEtag: string
  doc: DocNode
}

export function docAstKey(pageId: string): string {
  return `docs/${pageId}/ast.json`
}

function normalizeAstEtag(etag: string): string {
  let s = etag.trim()
  if (s.startsWith("W/")) s = s.slice(2)
  let start = 0
  let end = s.length
  while (start < end && s[start] === '"') start++
  while (end > start && s[end - 1] === '"') end--
  return s.slice(start, end)
}

export async function readDocAstFromR2(
  env: { COMMUNITY_MEDIA?: DocAstBucket },
  pageId: string,
): Promise<StoredDocAst | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const object = await env.COMMUNITY_MEDIA.get(docAstKey(pageId)).catch(() => null)
  if (!object) return null
  try {
    const parsed: unknown = JSON.parse(await object.text())
    if (
      typeof parsed === "object"
      && parsed !== null
      && (parsed as { version?: unknown }).version === DOC_AST_CACHE_VERSION
      && typeof (parsed as { sourceEtag?: unknown }).sourceEtag === "string"
      && typeof (parsed as { doc?: { type?: unknown } }).doc?.type === "string"
      && (parsed as { doc: { type: string } }).doc.type === "doc"
    ) {
      const sourceEtag = normalizeAstEtag((parsed as { sourceEtag: string }).sourceEtag)
      if (!sourceEtag) return null
      return { sourceEtag, doc: (parsed as { doc: DocNode }).doc }
    }
  } catch {
    return null
  }
  return null
}

export async function writeDocAstToR2(
  bucket: DocAstBucket,
  input: {
    pageId: string
    ownerUserId: string
    markdown: string
    etag: string
    docKind: AlookDocPageKind
  },
): Promise<void> {
  if (input.docKind !== "docs" && input.docKind !== "skill") return
  const bodyMarkdown = input.docKind === "skill"
    ? parseSkillFrontmatter(input.markdown).bodyMarkdown
    : input.markdown
  const astBytes = new TextEncoder().encode(JSON.stringify({
    version: DOC_AST_CACHE_VERSION,
    sourceEtag: input.etag,
    doc: markdownToDocJson(bodyMarkdown),
  }))
  await bucket.put(docAstKey(input.pageId), astBytes, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
    customMetadata: {
      ownerId: input.ownerUserId,
      sourceEtag: input.etag,
      version: String(DOC_AST_CACHE_VERSION),
    },
  }).catch(() => undefined)
}
