import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkCjkFriendly from "remark-cjk-friendly"
import remarkGfm from "remark-gfm"
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough"
import type {
  Blockquote,
  Code,
  Heading,
  Image,
  InlineCode,
  Link,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Table,
  Text,
} from "mdast"
import {
  escapeHtmlText,
  extractPlainText,
  isSafeDocUrl,
  slugifyDocHeading,
  type DocCalloutVariant,
  type DocMark,
  type DocNode,
} from "./doc-markdown-ast"

export {
  docJsonToMarkdown,
  escapeHtmlText,
  extractDocHeadings,
  isSafeDocUrl,
  stripLeadingMatchingTitleHeading,
  type DocNode,
} from "./doc-markdown-ast"

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\](?:\r?\n|$)/i

const markdownParser = unified()
  .use(remarkParse)
  .use(remarkCjkFriendly)
  .use(remarkGfm)
  .use(remarkCjkFriendlyGfmStrikethrough)

function normalizeCalloutVariant(tag: string): DocCalloutVariant {
  const upper = tag.toUpperCase()
  if (upper === "TIP") return "tip"
  if (upper === "WARNING" || upper === "CAUTION") return "warning"
  return "note"
}

function convertPhrasing(nodes: readonly PhrasingContent[], marks: DocMark[] = []): DocNode[] {
  const out: DocNode[] = []
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        const value = (node as Text).value
        if (value) {
          out.push(marks.length > 0 ? { type: "text", text: value, marks: [...marks] } : { type: "text", text: value })
        }
        break
      }
      case "break": {
        out.push({ type: "hardBreak" })
        break
      }
      case "strong": {
        out.push(...convertPhrasing(node.children, [...marks, { type: "bold" }]))
        break
      }
      case "emphasis": {
        out.push(...convertPhrasing(node.children, [...marks, { type: "italic" }]))
        break
      }
      case "delete": {
        out.push(...convertPhrasing(node.children, [...marks, { type: "strike" }]))
        break
      }
      case "inlineCode": {
        const value = (node as InlineCode).value
        if (value) {
          out.push({ type: "text", text: value, marks: [...marks, { type: "code" }] })
        }
        break
      }
      case "link": {
        const linkNode = node as Link
        if (isSafeDocUrl(linkNode.url, true)) {
          const href = linkNode.url.trim().replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase())
          const linkMark: DocMark = { type: "link", attrs: { href } }
          out.push(...convertPhrasing(linkNode.children, [...marks, linkMark]))
        } else {
          out.push(...convertPhrasing(linkNode.children, marks))
        }
        break
      }
      case "image": {
        const imgNode = node as Image
        if (isSafeDocUrl(imgNode.url, false)) {
          out.push({
            type: "image",
            attrs: {
              src: imgNode.url.trim(),
              alt: imgNode.alt ?? "",
              ...(imgNode.title ? { title: imgNode.title } : {}),
            },
          })
        } else if (imgNode.alt) {
          out.push({ type: "text", text: imgNode.alt })
        }
        break
      }
      case "html": {
        if (node.value) {
          out.push(marks.length > 0 ? { type: "text", text: node.value, marks: [...marks] } : { type: "text", text: node.value })
        }
        break
      }
      default: {
        if ("value" in node && typeof node.value === "string" && node.value) {
          out.push(marks.length > 0 ? { type: "text", text: node.value, marks: [...marks] } : { type: "text", text: node.value })
        }
        break
      }
    }
  }
  return out
}

function splitBlockImages(inlineNodes: DocNode[]): DocNode[] {
  const blocks: DocNode[] = []
  let currentInline: DocNode[] = []

  const flushParagraph = () => {
    if (currentInline.length > 0) {
      blocks.push({ type: "paragraph", content: currentInline })
      currentInline = []
    }
  }

  for (const node of inlineNodes) {
    if (node.type === "image") {
      flushParagraph()
      blocks.push(node)
    } else {
      currentInline.push(node)
    }
  }
  flushParagraph()
  return blocks.length > 0 ? blocks : [{ type: "paragraph" }]
}

function convertBlockquote(node: Blockquote): DocNode {
  const children = node.children
  const first = children[0]
  if (first && first.type === "paragraph" && first.children.length > 0) {
    const firstChild = first.children[0]
    if (firstChild && firstChild.type === "text") {
      const match = firstChild.value.match(CALLOUT_HEADER_RE)
      if (match?.[1]) {
        const variant = normalizeCalloutVariant(match[1])
        const remainder = firstChild.value.slice(match[0].length)
        const updatedFirstChildren: PhrasingContent[] = []
        if (remainder) {
          updatedFirstChildren.push({ type: "text", value: remainder })
        }
        updatedFirstChildren.push(...first.children.slice(1))
        if (updatedFirstChildren[0]?.type === "break") {
          updatedFirstChildren.shift()
        }
        const bodyBlocks: DocNode[] = []
        if (updatedFirstChildren.length > 0) {
          bodyBlocks.push(...splitBlockImages(convertPhrasing(updatedFirstChildren)))
        }
        for (const rest of children.slice(1)) {
          bodyBlocks.push(...convertBlock(rest))
        }
        return {
          type: "callout",
          attrs: { variant },
          content: bodyBlocks.length > 0 ? bodyBlocks : [{ type: "paragraph" }],
        }
      }
    }
  }
  const content = children.flatMap(convertBlock)
  return {
    type: "blockquote",
    content: content.length > 0 ? content : [{ type: "paragraph" }],
  }
}

function convertList(node: List): DocNode {
  const isTaskList = !node.ordered && node.children.some((item) => typeof item.checked === "boolean")
  if (isTaskList) {
    return {
      type: "taskList",
      content: node.children.map((item: ListItem) => {
        const itemContent = item.children.flatMap(convertBlock)
        return {
          type: "taskItem",
          attrs: { checked: Boolean(item.checked) },
          content: itemContent.length > 0 ? itemContent : [{ type: "paragraph" }],
        }
      }),
    }
  }
  const listContent = node.children.map((item: ListItem) => {
    const itemContent = item.children.flatMap(convertBlock)
    return {
      type: "listItem",
      content: itemContent.length > 0 ? itemContent : [{ type: "paragraph" }],
    }
  })
  if (node.ordered) {
    return {
      type: "orderedList",
      ...(node.start && node.start !== 1 ? { attrs: { start: node.start } } : {}),
      content: listContent,
    }
  }
  return {
    type: "bulletList",
    content: listContent,
  }
}

function convertTable(node: Table): DocNode {
  const rows = node.children.map((row, rowIndex) => ({
    type: "tableRow",
    content: row.children.map((cell) => {
      const inline = convertPhrasing(cell.children)
      return {
        type: rowIndex === 0 ? "tableHeader" : "tableCell",
        content: inline.length > 0 ? [{ type: "paragraph", content: inline }] : [{ type: "paragraph" }],
      }
    }),
  }))
  return {
    type: "table",
    content: rows,
  }
}

function convertBlock(node: RootContent): DocNode[] {
  switch (node.type) {
    case "heading": {
      const heading = node as Heading
      const level = Math.max(1, Math.min(heading.depth, 6))
      const inline = convertPhrasing(heading.children)
      return [{
        type: "heading",
        attrs: { level },
        ...(inline.length > 0 ? { content: inline } : {}),
      }]
    }
    case "paragraph": {
      const paragraph = node as Paragraph
      return splitBlockImages(convertPhrasing(paragraph.children))
    }
    case "blockquote":
      return [convertBlockquote(node as Blockquote)]
    case "list":
      return [convertList(node as List)]
    case "code": {
      const code = node as Code
      return [{
        type: "codeBlock",
        attrs: { language: code.lang?.trim() || null },
        ...(code.value ? { content: [{ type: "text", text: code.value }] } : {}),
      }]
    }
    case "thematicBreak":
      return [{ type: "horizontalRule" }]
    case "table":
      return [convertTable(node as Table)]
    case "html": {
      const value = node.value.trim()
      if (!value) return []
      return [{ type: "paragraph", content: [{ type: "text", text: value }] }]
    }
    default:
      return []
  }
}

export function markdownToDocJson(markdown: string): DocNode {
  const tree = markdownParser.parse(markdown.replace(/\r\n?/g, "\n")) as Root
  const content = tree.children.flatMap(convertBlock)
  return {
    type: "doc",
    content: content.length > 0 ? content : [{ type: "paragraph" }],
  }
}

function renderInlineHtml(nodes: readonly DocNode[] | undefined): string {
  if (!nodes || nodes.length === 0) return ""
  let html = ""
  for (const node of nodes) {
    if (node.type === "hardBreak") {
      html += "<br>"
      continue
    }
    if (node.type === "image") {
      const src = typeof node.attrs?.src === "string" ? node.attrs.src : ""
      if (isSafeDocUrl(src, false)) {
        const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : ""
        html += `<img src="${escapeHtmlText(src)}" alt="${escapeHtmlText(alt)}" loading="lazy" decoding="async">`
      }
      continue
    }
    if (node.type !== "text") continue
    let chunk = escapeHtmlText(node.text ?? "")
    const marks = node.marks ?? []
    if (marks.some((m) => m.type === "code")) chunk = `<code>${chunk}</code>`
    if (marks.some((m) => m.type === "bold")) chunk = `<strong>${chunk}</strong>`
    if (marks.some((m) => m.type === "italic")) chunk = `<em>${chunk}</em>`
    if (marks.some((m) => m.type === "strike")) chunk = `<del>${chunk}</del>`
    const linkMark = marks.find((m) => m.type === "link")
    const href = typeof linkMark?.attrs?.href === "string" ? linkMark.attrs.href.trim() : ""
    if (href && isSafeDocUrl(href, true)) {
      const external = /^https?:\/\//i.test(href)
      const normalizedHref = external
        ? href.replace(/^https?:\/\//i, (scheme) => scheme.toLowerCase())
        : href
      const rel = external ? ' target="_blank" rel="noopener noreferrer"' : ""
      chunk = `<a href="${escapeHtmlText(normalizedHref)}"${rel}>${chunk}</a>`
    }
    html += chunk
  }
  return html
}

export function renderDocJsonToHtml(doc: DocNode): string {
  const seenHeadings = new Map<string, number>()

  const renderNode = (node: DocNode): string => {
    switch (node.type) {
      case "heading": {
        const level = Math.max(1, Math.min(Number(node.attrs?.level ?? 2), 6))
        const text = extractPlainText(node).trim()
        let idAttr = ""
        if (level >= 2 && level <= 3 && text) {
          const base = slugifyDocHeading(text)
          const count = seenHeadings.get(base) ?? 0
          seenHeadings.set(base, count + 1)
          const id = count === 0 ? base : `${base}-${count + 1}`
          idAttr = ` id="${escapeHtmlText(id)}"`
        }
        return `<h${level}${idAttr}>${renderInlineHtml(node.content)}</h${level}>`
      }
      case "paragraph":
        return `<p>${renderInlineHtml(node.content)}</p>`
      case "image": {
        const src = typeof node.attrs?.src === "string" ? node.attrs.src : ""
        if (!isSafeDocUrl(src, false)) return ""
        const alt = typeof node.attrs?.alt === "string" ? node.attrs.alt : ""
        return `<figure><img src="${escapeHtmlText(src)}" alt="${escapeHtmlText(alt)}" loading="lazy" decoding="async"></figure>`
      }
      case "blockquote":
        return `<blockquote>${(node.content ?? []).map(renderNode).join("")}</blockquote>`
      case "callout": {
        const variant = node.attrs?.variant === "tip" || node.attrs?.variant === "warning" ? node.attrs.variant : "note"
        const label = variant === "tip" ? "Tip" : variant === "warning" ? "Warning" : "Note"
        return `<aside class="doc-callout" data-variant="${variant}"><div class="doc-callout-label">${label}</div><div class="doc-callout-body">${(node.content ?? []).map(renderNode).join("")}</div></aside>`
      }
      case "codeBlock": {
        const lang = typeof node.attrs?.language === "string" ? node.attrs.language.trim() : ""
        const code = extractPlainText(node)
        const langLabel = lang ? escapeHtmlText(lang) : "text"
        return `<div class="doc-code-block"><div class="doc-code-header"><span class="doc-code-lang">${langLabel}</span><button type="button" class="doc-code-copy" data-copy-code="true">Copy</button></div><pre><code>${escapeHtmlText(code)}</code></pre></div>`
      }
      case "horizontalRule":
        return "<hr>"
      case "bulletList":
        return `<ul>${(node.content ?? []).map((item) => `<li>${(item.content ?? []).map(renderNode).join("")}</li>`).join("")}</ul>`
      case "orderedList": {
        const start = Number(node.attrs?.start ?? 1)
        const startAttr = start > 1 ? ` start="${start}"` : ""
        return `<ol${startAttr}>${(node.content ?? []).map((item) => `<li>${(item.content ?? []).map(renderNode).join("")}</li>`).join("")}</ol>`
      }
      case "taskList":
        return `<ul class="doc-task-list">${(node.content ?? []).map((item) => {
          const checked = Boolean(item.attrs?.checked)
          return `<li data-checked="${checked ? "true" : "false"}"><span class="doc-task-box" aria-hidden="true">${checked ? "✓" : ""}</span><div class="doc-task-body">${(item.content ?? []).map(renderNode).join("")}</div></li>`
        }).join("")}</ul>`
      case "table": {
        const rows = node.content ?? []
        if (rows.length === 0) return ""
        const headRow = rows[0]
        const bodyRows = rows.slice(1)
        const renderRow = (row: DocNode, forceHeader: boolean) =>
          `<tr>${(row.content ?? []).map((cell) => {
            const tag = forceHeader || cell.type === "tableHeader" ? "th" : "td"
            return `<${tag}>${(cell.content ?? []).map((p) => renderInlineHtml(p.content)).join("<br>")}</${tag}>`
          }).join("")}</tr>`
        return `<div class="doc-table-scroll"><table><thead>${renderRow(headRow!, true)}</thead>${bodyRows.length > 0 ? `<tbody>${bodyRows.map((r) => renderRow(r, false)).join("")}</tbody>` : ""}</table></div>`
      }
      default:
        return ""
    }
  }

  return (doc.content ?? []).map(renderNode).join("")
}
