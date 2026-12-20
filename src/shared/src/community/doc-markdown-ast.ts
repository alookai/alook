export type DocCalloutVariant = "note" | "tip" | "warning"

export interface DocMark {
  type: "bold" | "italic" | "strike" | "code" | "link"
  attrs?: Record<string, unknown>
}

export interface DocNode {
  type: string
  attrs?: Record<string, unknown>
  content?: DocNode[]
  marks?: DocMark[]
  text?: string
}

export interface DocHeading {
  id: string
  level: number
  text: string
}

const DOC_HEADING_ID_PREFIX = "alook-doc-h-"
const MAX_PERCENT_DECODE_PASSES = 4
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/

function normalizeDocPathname(pathWithQuery: string): string | null {
  if (CONTROL_CHARACTERS.test(pathWithQuery) || pathWithQuery.includes("\\")) return null
  try {
    const base = new URL("https://alook.invalid")
    const initial = new URL(pathWithQuery, base)
    if (initial.origin !== base.origin) return null
    let current = initial.pathname.replace(/\/{2,}/g, "/")
    for (let depth = 0; depth <= MAX_PERCENT_DECODE_PASSES; depth += 1) {
      let decoded: string
      try {
        decoded = decodeURIComponent(current)
      } catch {
        return null
      }
      if (
        CONTROL_CHARACTERS.test(decoded)
        || decoded.includes("\\")
        || decoded.includes("?")
        || decoded.includes("#")
        || decoded.startsWith("//")
      ) {
        return null
      }
      const resolved = new URL(decoded, base)
      if (resolved.origin !== base.origin) return null
      const next = resolved.pathname.replace(/\/{2,}/g, "/")
      if (next === current) return current.toLowerCase()
      current = next
    }
    return null
  } catch {
    return null
  }
}

function isBlockedPreviewDocTarget(rawUrl: string, pathname: string): boolean {
  if (pathname === "/c/preview" || pathname.startsWith("/c/preview/")) return true
  if (pathname === "/p" || pathname.startsWith("/p/")) return true
  if (pathname.startsWith("/api/community/")) {
    try {
      const parsed = new URL(rawUrl, "https://alook.invalid")
      if (parsed.searchParams.get("preview")?.toLowerCase() === "html") return true
    } catch {
      return true
    }
  }
  return false
}

function isBlockedAlookImagePath(pathname: string): boolean {
  if (pathname === "/auth" || pathname.startsWith("/auth/")) return true
  if (pathname === "/c" || pathname.startsWith("/c/")) return true
  if (pathname === "/api" || (pathname.startsWith("/api/") && !pathname.startsWith("/api/community/"))) {
    return true
  }
  return false
}

export function isSafeDocUrl(
  raw: string | undefined | null,
  allowMailto = true,
  isImage = !allowMailto,
): boolean {
  if (!raw) return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  if (trimmed.startsWith("#")) return !isImage
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.includes("\\")) return false
    const pathname = normalizeDocPathname(trimmed)
    if (!pathname || isBlockedPreviewDocTarget(trimmed, pathname)) return false
    if (isImage) return pathname.startsWith("/api/community/")
    return pathname === "/c" || pathname.startsWith("/c/")
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase().replace(/\.+$/, "")
      if (host === "alook.ai" || host.endsWith(".alook.ai") || host === "localhost") {
        const pathname = normalizeDocPathname(parsed.pathname)
        if (!pathname || isBlockedPreviewDocTarget(trimmed, pathname)) return false
        if (isImage && isBlockedAlookImagePath(pathname)) return false
      }
      return true
    }
    if (allowMailto && !isImage && parsed.protocol === "mailto:") return true
    return false
  } catch {
    return false
  }
}

export function slugifyDocHeading(text: string): string {
  const base = text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
  return `${DOC_HEADING_ID_PREFIX}${base || "section"}`
}

function calloutTagFromVariant(variant: unknown): string {
  if (variant === "tip") return "TIP"
  if (variant === "warning") return "WARNING"
  return "NOTE"
}

export function extractPlainText(node: DocNode): string {
  if (node.type === "text") return node.text ?? ""
  if (node.type === "hardBreak") return " "
  return (node.content ?? []).map(extractPlainText).join("")
}

export function stripLeadingMatchingTitleHeading(doc: DocNode, title: string): DocNode {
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

export function extractDocHeadings(doc: DocNode): DocHeading[] {
  const seen = new Map<string, number>()
  const headings: DocHeading[] = []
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

export function fallbackTextToDocJson(markdown: string): DocNode {
  const normalized = markdown.replace(/\r\n?/g, "\n").trim()
  if (!normalized) {
    return { type: "doc", content: [{ type: "paragraph" }] }
  }
  const blocks = normalized
    .split(/\n{2,}/)
    .map((paragraph): DocNode => ({
      type: "paragraph",
      content: [{ type: "text", text: paragraph }],
    }))
  return {
    type: "doc",
    content: blocks.length > 0 ? blocks : [{ type: "paragraph" }],
  }
}

function serializeInline(nodes: readonly DocNode[] | undefined, inTableCell = false): string {
  if (!nodes || nodes.length === 0) return ""
  let out = ""
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      out += inTableCell ? "<br>" : "  \n"
      continue
    }
    if (node.type === "image") {
      const src = typeof node.attrs?.src === "string" ? node.attrs.src : ""
      const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt.replace(/[\[\]]/g, "") : ""
      if (src) out += `![${alt}](${src})`
      continue
    }
    if (node.type !== "text") continue
    let text = node.text ?? ""
    if (!text) continue
    const marks = node.marks ?? []
    const hasCode = marks.some((m) => m.type === "code")
    if (inTableCell) {
      // CommonMark/GFM inline code does not unescape `\\`; only table-cell `|` needs `\|`.
      text = hasCode
        ? text.split("|").join("\\|").replace(/\r?\n/g, " ")
        : text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ")
    }
    if (hasCode) {
      let maxRun = 0
      for (const match of text.matchAll(/`+/g)) {
        if (match[0].length > maxRun) maxRun = match[0].length
      }
      const fence = "`".repeat(maxRun + 1)
      const needsPad = text.startsWith("`")
        || text.endsWith("`")
        || (text.startsWith(" ") && text.endsWith(" ") && text.trim().length > 0)
      const padded = needsPad ? ` ${text} ` : text
      text = `${fence}${padded}${fence}`
    }
    for (const mark of marks) {
      if (mark.type === "bold") text = `**${text}**`
      else if (mark.type === "italic") text = `*${text}*`
      else if (mark.type === "strike") text = `~~${text}~~`
    }
    const linkMark = marks.find((m) => m.type === "link")
    if (linkMark && typeof linkMark.attrs?.href === "string" && linkMark.attrs.href) {
      text = `[${text}](${linkMark.attrs.href})`
    }
    out += text
  }
  return out
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `${prefix}${line}` : prefix.trimEnd()))
    .join("\n")
}

function serializeListItemContent(nodes: readonly DocNode[] | undefined, indent: string): string {
  if (!nodes || nodes.length === 0) return ""
  const blocks: string[] = []
  for (const child of nodes) {
    blocks.push(serializeBlock(child, indent))
  }
  return blocks
    .map((block, index) => (index === 0 ? block : prefixLines(block, indent)))
    .join("\n\n")
}

function serializeBlock(node: DocNode, indent = ""): string {
  switch (node.type) {
    case "heading": {
      const level = Math.max(1, Math.min(Number(node.attrs?.level ?? 1), 6))
      return `${"#".repeat(level)} ${serializeInline(node.content).trim()}`.trimEnd()
    }
    case "paragraph": {
      return serializeInline(node.content)
    }
    case "image": {
      const src = typeof node.attrs?.src === "string" ? node.attrs.src : ""
      const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt.replace(/[\[\]]/g, "") : ""
      return src ? `![${alt}](${src})` : ""
    }
    case "blockquote": {
      const inner = (node.content ?? []).map((child) => serializeBlock(child, indent)).filter(Boolean).join("\n\n")
      return prefixLines(inner, "> ")
    }
    case "callout": {
      const tag = calloutTagFromVariant(node.attrs?.variant)
      const inner = (node.content ?? []).map((child) => serializeBlock(child, indent)).filter(Boolean).join("\n\n")
      return inner ? `> [!${tag}]\n${prefixLines(inner, "> ")}` : `> [!${tag}]`
    }
    case "codeBlock": {
      const lang = typeof node.attrs?.language === "string" ? node.attrs.language.trim() : ""
      const code = extractPlainText(node)
      let maxBackticks = 0
      for (const match of code.matchAll(/`{3,}/g)) {
        if (match[0].length > maxBackticks) maxBackticks = match[0].length
      }
      const fence = "`".repeat(Math.max(3, maxBackticks + 1))
      return `${fence}${lang}\n${code}\n${fence}`
    }
    case "horizontalRule":
      return "---"
    case "bulletList": {
      return (node.content ?? [])
        .map((item) => {
          const body = serializeListItemContent(item.content, "  ")
          const lines = body.split("\n")
          return lines.map((line, i) => (i === 0 ? `- ${line}` : `  ${line}`)).join("\n")
        })
        .join("\n")
    }
    case "orderedList": {
      const start = Math.max(1, Number(node.attrs?.start ?? 1))
      return (node.content ?? [])
        .map((item, idx) => {
          const marker = `${start + idx}. `
          const pad = " ".repeat(marker.length)
          const body = serializeListItemContent(item.content, pad)
          const lines = body.split("\n")
          return lines.map((line, i) => (i === 0 ? `${marker}${line}` : `${pad}${line}`)).join("\n")
        })
        .join("\n")
    }
    case "taskList": {
      return (node.content ?? [])
        .map((item) => {
          const checked = Boolean(item.attrs?.checked) ? "x" : " "
          const body = serializeListItemContent(item.content, "  ")
          const lines = body.split("\n")
          return lines.map((line, i) => (i === 0 ? `- [${checked}] ${line}` : `  ${line}`)).join("\n")
        })
        .join("\n")
    }
    case "table": {
      const rows = (node.content ?? []).map((row) =>
        (row.content ?? []).map((cell) =>
          (cell.content ?? [])
            .map((p) => serializeInline(p.content, true).trim())
            .filter(Boolean)
            .join(" "),
        ),
      )
      if (rows.length === 0) return ""
      const colCount = Math.max(1, ...rows.map((r) => r.length))
      const normalizeRow = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? "")
      const header = normalizeRow(rows[0]!)
      const sep = Array.from({ length: colCount }, () => "---")
      const bodyRows = rows.slice(1).map(normalizeRow)
      return [
        `| ${header.join(" | ")} |`,
        `| ${sep.join(" | ")} |`,
        ...bodyRows.map((r) => `| ${r.join(" | ")} |`),
      ].join("\n")
    }
    default:
      return serializeInline(node.content)
  }
}

export function docJsonToMarkdown(doc: DocNode): string {
  const blocks = (doc.content ?? [])
    .map((block) => serializeBlock(block))
    .filter((block, index, arr) => block.length > 0 || (arr.length === 1 && index === 0))
  const joined = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trimEnd()
  return joined ? `${joined}\n` : ""
}

export function escapeHtmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}
