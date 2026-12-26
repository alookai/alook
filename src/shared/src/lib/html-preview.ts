import { unified } from "unified"
import remarkParse from "remark-parse"
import type { Root, RootContent, Paragraph, Link } from "mdast"
import type { CommunityMessageAttachment } from "../community/resources"
import { CHAT_REMARK_PLUGINS } from "./chat-markdown"

import {
  isHtmlPreviewFile,
  MAX_HTML_PREVIEW_BYTES,
} from "./html-preview-rules"

export {
  GENUI_PREVIEW_RULES,
  HTML_PREVIEW_THEME_VARIABLES,
  INLINE_HTML_PREVIEW_RULES,
  isHtmlPreviewFile,
  MAX_HTML_PREVIEW_BYTES,
} from "./html-preview-rules"

export type HtmlPreviewAttachment = Pick<CommunityMessageAttachment, "name"> & Partial<Pick<CommunityMessageAttachment, "id" | "contentType" | "sizeBytes">>

interface HtmlPreviewNode {
  type: "htmlPreview"
  data: { hName: "htmlpreview"; hProperties: { dataAttachmentId: string } }
}

declare module "mdast" {
  interface RootContentMap { htmlPreview: HtmlPreviewNode }
}

const previewMarkdownParser = unified().use(remarkParse).use(CHAT_REMARK_PLUGINS).freeze()

export interface AttachmentMarkerSpec<T extends HtmlPreviewAttachment> {
  text: string
  attachments?: readonly T[]
  label: string
  maxBytes: number
  isMatch: (name: string, contentType?: string | null) => boolean
  createNode: (attachmentId: string) => RootContent
}

function collectEligiblePreviewAttachments<T extends HtmlPreviewAttachment>(
  spec: Pick<AttachmentMarkerSpec<T>, "attachments" | "maxBytes" | "isMatch">,
): Map<string, T> {
  const files = new Map<string, T>()
  for (const attachment of spec.attachments ?? []) {
    if (
      attachment.id
      && spec.isMatch(attachment.name, attachment.contentType)
      && (attachment.sizeBytes == null || attachment.sizeBytes <= spec.maxBytes)
    ) {
      files.set(attachment.id, attachment)
    }
  }
  return files
}

export function replaceAttachmentPreviewMarkers<T extends HtmlPreviewAttachment>(
  tree: Root,
  spec: AttachmentMarkerSpec<T>,
  eligibleFiles?: ReadonlyMap<string, T>,
): Map<string, T> {
  const { text, label, createNode } = spec
  const marker = `[${label}]`
  const files = eligibleFiles ?? collectEligiblePreviewAttachments(spec)
  const selected = new Map<string, T>()
  if (!files.size || !text.includes(marker)) return selected

  function attachmentFor(node: Paragraph["children"][number]): T | undefined {
    if (node.type !== "link") return
    const link: Link = node
    const start = link.position?.start.offset, end = link.position?.end.offset
    if (start === undefined || end === undefined || link.title
      || link.children.length !== 1 || link.children[0]?.type !== "text" || link.children[0].value !== label
      || text.slice(start, end) !== `${marker}(${link.url})`
      || (start > 0 && !/\s/.test(text[start - 1]!))
      || (end < text.length && !/\s/.test(text[end]!))) return
    return files.get(link.url)
  }

  function walk(parent: { children: RootContent[] }) {
    parent.children = parent.children.flatMap((node): RootContent[] => {
      if (node.type === "blockquote" || node.type === "listItem" || node.type === "list") {
        walk(node)
        return [node]
      }
      if (node.type !== "paragraph") return [node]
      const blocks: RootContent[] = []
      let children: Paragraph["children"] = []
      function flush() {
        if (children.some((child) => child.type !== "text" || child.value.trim())) blocks.push({ type: "paragraph", children })
        children = []
      }
      for (const child of node.children) {
        const attachment = attachmentFor(child)
        if (!attachment?.id) { children.push(child); continue }
        flush()
        if (!selected.has(attachment.id)) {
          selected.set(attachment.id, attachment)
          blocks.push(createNode(attachment.id))
        }
      }
      if (!blocks.length && children.length === node.children.length) return [node]
      flush()
      return blocks
    })
  }
  walk(tree)
  return selected
}

export function selectAttachmentPreviewMarkers<T extends HtmlPreviewAttachment>(
  spec: AttachmentMarkerSpec<T>,
): Map<string, T> {
  const marker = `[${spec.label}]`
  if (!spec.attachments?.length || !spec.text.includes(marker)) return new Map()
  const files = collectEligiblePreviewAttachments(spec)
  if (![...files.keys()].some((id) => spec.text.includes(`${marker}(${id})`))) return new Map()
  const tree = previewMarkdownParser.runSync(previewMarkdownParser.parse(spec.text)) as Root
  return replaceAttachmentPreviewMarkers(tree, spec, files)
}

const HTML_MARKER_CONFIG = {
  label: "alook-html-preview",
  maxBytes: MAX_HTML_PREVIEW_BYTES,
  isMatch: isHtmlPreviewFile,
  createNode: (dataAttachmentId: string): HtmlPreviewNode => ({
    type: "htmlPreview",
    data: { hName: "htmlpreview", hProperties: { dataAttachmentId } },
  }),
}

type HtmlPreviewOptions<T extends HtmlPreviewAttachment = HtmlPreviewAttachment> = { text: string; attachments?: readonly T[] }

export function replaceHtmlPreviewMarkers<T extends HtmlPreviewAttachment>(tree: Root, opts: HtmlPreviewOptions<T>): Map<string, T> {
  return replaceAttachmentPreviewMarkers(tree, { ...opts, ...HTML_MARKER_CONFIG })
}

export function selectHtmlPreviews<T extends HtmlPreviewAttachment>(text: string, attachments?: readonly T[]): Map<string, T> {
  return selectAttachmentPreviewMarkers({ text, attachments, ...HTML_MARKER_CONFIG })
}
