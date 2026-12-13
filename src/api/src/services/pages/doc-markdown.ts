import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkGfm from "remark-gfm"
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
  isSafeDocUrl,
  type ApiDocCalloutVariant,
  type ApiDocMark,
  type ApiDocNode,
} from "./doc-markdown-ast"

export {
  extractDocHeadings,
  stripLeadingMatchingTitleHeading,
  type ApiDocNode,
} from "./doc-markdown-ast"

const CALLOUT_HEADER_RE = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\](?:\r?\n|$)/i

const markdownParser = unified().use(remarkParse).use(remarkGfm)

function normalizeCalloutVariant(tag: string): ApiDocCalloutVariant {
  const upper = tag.toUpperCase()
  if (upper === "TIP") return "tip"
  if (upper === "WARNING" || upper === "CAUTION") return "warning"
  return "note"
}

function convertPhrasing(nodes: readonly PhrasingContent[], marks: ApiDocMark[] = []): ApiDocNode[] {
  const out: ApiDocNode[] = []
  for (const node of nodes) {
    switch (node.type) {
      case "text": {
        const value = (node as Text).value
        if (value) {
          out.push(
            marks.length > 0
              ? { type: "text", text: value, marks: [...marks] }
              : { type: "text", text: value },
          )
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
          const linkMark: ApiDocMark = { type: "link", attrs: { href: linkNode.url.trim() } }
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
          out.push(
            marks.length > 0
              ? { type: "text", text: node.value, marks: [...marks] }
              : { type: "text", text: node.value },
          )
        }
        break
      }
      default: {
        if ("value" in node && typeof node.value === "string" && node.value) {
          out.push(
            marks.length > 0
              ? { type: "text", text: node.value, marks: [...marks] }
              : { type: "text", text: node.value },
          )
        }
        break
      }
    }
  }
  return out
}

function splitBlockImages(inlineNodes: ApiDocNode[]): ApiDocNode[] {
  const blocks: ApiDocNode[] = []
  let currentInline: ApiDocNode[] = []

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

function convertBlockquote(node: Blockquote): ApiDocNode {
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
        const bodyBlocks: ApiDocNode[] = []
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

function convertList(node: List): ApiDocNode {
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

function convertTable(node: Table): ApiDocNode {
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

function convertBlock(node: RootContent): ApiDocNode[] {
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

export function markdownToDocJson(markdown: string): ApiDocNode {
  const tree = markdownParser.parse(markdown.replace(/\r\n?/g, "\n")) as Root
  const content = tree.children.flatMap(convertBlock)
  return {
    type: "doc",
    content: content.length > 0 ? content : [{ type: "paragraph" }],
  }
}
