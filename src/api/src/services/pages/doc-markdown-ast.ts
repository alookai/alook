export type ApiDocCalloutVariant = "note" | "tip" | "warning"

export interface ApiDocMark {
  type: "bold" | "italic" | "strike" | "code" | "link"
  attrs?: Record<string, unknown>
}

export interface ApiDocNode {
  type: string
  attrs?: Record<string, unknown>
  content?: ApiDocNode[]
  marks?: ApiDocMark[]
  text?: string
}

export interface ApiDocHeading {
  id: string
  level: number
  text: string
}

const DOC_HEADING_ID_PREFIX = "alook-doc-h-"

export function isSafeDocUrl(raw: string | undefined | null, allowMailto = true): boolean {
  if (!raw) return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed.startsWith("#") || (trimmed.startsWith("/") && !trimmed.startsWith("//"))) return true
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return true
    if (allowMailto && parsed.protocol === "mailto:") return true
    return false
  } catch {
    return false
  }
}

function slugifyDocHeading(text: string): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  return `${DOC_HEADING_ID_PREFIX}${base || "section"}`
}

function extractPlainText(node: ApiDocNode): string {
  if (node.type === "text") return node.text ?? ""
  if (node.type === "hardBreak") return " "
  return (node.content ?? []).map(extractPlainText).join("")
}

export function stripLeadingMatchingTitleHeading(doc: ApiDocNode, title: string): ApiDocNode {
  const first = doc.content?.[0]
  if (!first || first.type !== "heading" || Number(first.attrs?.level ?? 0) !== 1) return doc
  const firstText = extractPlainText(first).trim().toLowerCase()
  const targetTitle = title.trim().toLowerCase()
  if (!firstText || firstText !== targetTitle) return doc
  return {
    ...doc,
    content: doc.content!.slice(1),
  }
}

export function extractDocHeadings(doc: ApiDocNode): ApiDocHeading[] {
  const seen = new Map<string, number>()
  const headings: ApiDocHeading[] = []
  for (const node of doc.content ?? []) {
    if (node.type !== "heading") continue
    const level = Number(node.attrs?.level ?? 2)
    if (level < 2 || level > 3) continue
    const text = extractPlainText(node).trim()
    if (!text) continue
    const base = slugifyDocHeading(text)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    headings.push({
      id: count === 0 ? base : `${base}-${count + 1}`,
      level,
      text,
    })
  }
  return headings
}
