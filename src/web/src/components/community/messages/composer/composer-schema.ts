import { formatInlineQuote } from "@alook/shared/chat-syntax"
import Document from "@tiptap/extension-document"
import HardBreak from "@tiptap/extension-hard-break"
import Paragraph from "@tiptap/extension-paragraph"
import Text from "@tiptap/extension-text"
import { UndoRedo } from "@tiptap/extensions/undo-redo"
import {
  getText,
  getTextSerializersFromSchema,
  type Editor,
} from "@tiptap/react"
import {
  DOMParser as PMDOMParser,
  type Node as ProseMirrorNode,
  type Slice,
} from "@tiptap/pm/model"
import type { EditorView } from "@tiptap/pm/view"
import { buildPasteDom } from "@/lib/community/messages/paste-plain-text"
import {
  formatQuotedBlockquote,
  normalizeQuotedSelectionText,
  type QuoteChipJumpTarget,
} from "@/lib/community/messages/message-selection-quote"
import {
  createQuoteChipExtension,
  maxQuoteCharsForKind,
} from "@/lib/community/messages/quote-chip-extension"

export function composerDocumentExtensions(options?: {
  onJumpToQuote?: (target: QuoteChipJumpTarget) => void
}) {
  return [
    Document,
    Paragraph,
    Text,
    HardBreak,
    UndoRedo,
    createQuoteChipExtension(options),
  ]
}

export function isVisuallyBareEmpty(doc: ProseMirrorNode): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild?.type.name === "paragraph" &&
    doc.firstChild.content.size === 0
  )
}

export function hasSendableContent(doc: ProseMirrorNode): boolean {
  let sendable = false
  doc.descendants((node) => {
    if (sendable) return false
    if (node.type.name === "mention" || node.type.name === "channelRef" || node.type.name === "quoteChip") {
      sendable = true
      return false
    }
    if (node.isText && /\S/.test(node.text ?? "")) {
      sendable = true
      return false
    }
    return undefined
  })
  return sendable
}

function serializeInlineNode(
  node: ProseMirrorNode,
  serializers: ReturnType<typeof getTextSerializersFromSchema>,
  parent: ProseMirrorNode,
  index: number,
): string {
  if (node.isText) return node.text ?? ""
  if (node.type.name === "hardBreak") return "\n"
  const serializer = serializers[node.type.name]
  if (serializer) {
    return serializer({
      node,
      pos: 0,
      parent,
      index,
      range: { from: 0, to: node.nodeSize },
    })
  }
  return node.textContent
}

function paragraphContainsQuoteChip(paragraph: ProseMirrorNode): boolean {
  let found = false
  paragraph.forEach((child) => {
    if (child.type.name === "quoteChip") found = true
  })
  return found
}

type IndexedInlineNode = {
  node: ProseMirrorNode
  index: number
}

function isInlineEligibleQuoteChip(node: ProseMirrorNode): boolean {
  if (node.type.name !== "quoteChip") return false
  if (node.attrs.kind === "html") {
    return normalizeQuotedSelectionText(String(node.attrs.quotedText ?? ""), maxQuoteCharsForKind("html")).length > 0
  }
  if (node.attrs.kind !== "text") return false
  const normalized = normalizeQuotedSelectionText(String(node.attrs.quotedText ?? ""))
  return normalized.length > 0 && !normalized.includes("\n")
}

function formatBlockQuoteChip(node: ProseMirrorNode): string {
  const kind = node.attrs.kind === "html" ? "html" : "text"
  return formatQuotedBlockquote(
    String(node.attrs.quotedText ?? ""),
    maxQuoteCharsForKind(kind),
    typeof node.attrs.sourceRef === "string" ? node.attrs.sourceRef : null,
  )
}

function formatInlineQuoteChip(node: ProseMirrorNode): string {
  const isHtml = node.attrs.kind === "html"
  const raw = normalizeQuotedSelectionText(
    String(node.attrs.quotedText ?? ""),
    maxQuoteCharsForKind(isHtml ? "html" : "text"),
  )
  const normalized = isHtml ? raw.replace(/\s*\n+\s*/g, " ").trim() : raw
  if (!normalized || normalized.includes("\n")) return ""
  return formatInlineQuote(
    normalized,
    typeof node.attrs.sourceRef === "string" ? node.attrs.sourceRef : null,
  )
}

function segmentHasNonQuoteProse(items: readonly IndexedInlineNode[]): boolean {
  return items.some(({ node }) => {
    if (node.type.name === "quoteChip") return false
    if (node.isText) return (node.text ?? "").trim().length > 0
    return true
  })
}

export function serializeComposerDocument(editor: Editor): string {
  const { doc } = editor.state
  const serializers = getTextSerializersFromSchema(editor.schema)
  let hasQuoteChip = false
  doc.forEach((block) => {
    if (paragraphContainsQuoteChip(block)) hasQuoteChip = true
  })
  if (!hasQuoteChip) {
    return getText(doc, {
      blockSeparator: "\n\n",
      textSerializers: serializers,
    })
  }

  const emittedBlocks: string[] = []
  doc.forEach((block) => {
    if (!paragraphContainsQuoteChip(block)) {
      const plain = getText(block, {
        blockSeparator: "\n\n",
        textSerializers: serializers,
      })
      emittedBlocks.push(plain)
      return
    }

    // Split the paragraph into hardBreak-delimited lines so a standalone quoteChip
    // separated by Shift+Enter still renders as a Markdown blockquote card.
    const lines: IndexedInlineNode[][] = [[]]
    block.forEach((child, _offset, index) => {
      if (child.type.name === "hardBreak") {
        lines.push([])
        return
      }
      lines[lines.length - 1]!.push({ node: child, index })
    })

    let pendingInlineLines: string[] = []
    const flushPendingInlineLines = () => {
      if (pendingInlineLines.length === 0) return
      const joined = pendingInlineLines.join("\n")
      if (joined.trim().length > 0) {
        emittedBlocks.push(joined)
      }
      pendingInlineLines = []
    }

    for (const line of lines) {
      // Partition each line around unconditional block quotes (multi-line or rich blocks).
      const partitions: Array<
        | { kind: "blockQuote"; node: ProseMirrorNode }
        | { kind: "segment"; items: IndexedInlineNode[] }
      > = []
      let currentSegment: IndexedInlineNode[] = []
      const pushSegment = () => {
        if (currentSegment.length === 0) return
        partitions.push({ kind: "segment", items: currentSegment })
        currentSegment = []
      }

      for (const item of line) {
        if (item.node.type.name === "quoteChip" && !isInlineEligibleQuoteChip(item.node)) {
          pushSegment()
          partitions.push({ kind: "blockQuote", node: item.node })
        } else {
          currentSegment.push(item)
        }
      }
      pushSegment()

      const lineHasBlockSplit = partitions.some(
        (part) =>
          part.kind === "blockQuote" ||
          (part.kind === "segment" &&
            part.items.some((item) => item.node.type.name === "quoteChip") &&
            !segmentHasNonQuoteProse(part.items)),
      )

      if (!lineHasBlockSplit) {
        // Pure text + inline single-line quote pills sharing this line.
        let lineText = ""
        for (const item of line) {
          if (item.node.type.name === "quoteChip") {
            lineText += formatInlineQuoteChip(item.node)
          } else {
            lineText += serializeInlineNode(item.node, serializers, block, item.index)
          }
        }
        pendingInlineLines.push(lineText)
        continue
      }

      for (const part of partitions) {
        if (part.kind === "blockQuote") {
          flushPendingInlineLines()
          const blockquote = formatBlockQuoteChip(part.node)
          if (blockquote) emittedBlocks.push(blockquote)
          continue
        }

        const hasQuoteInSegment = part.items.some((item) => item.node.type.name === "quoteChip")
        if (hasQuoteInSegment && !segmentHasNonQuoteProse(part.items)) {
          // Standalone quoteChip(s) with no sibling prose on this line -> Markdown blockquote card(s)
          // (except html quoteChips, which stay compact inline quote pills).
          flushPendingInlineLines()
          for (const item of part.items) {
            if (item.node.type.name !== "quoteChip") continue
            const rendered = item.node.attrs.kind === "html"
              ? formatInlineQuoteChip(item.node)
              : formatBlockQuoteChip(item.node)
            if (rendered) emittedBlocks.push(rendered)
          }
          continue
        }

        let segmentText = ""
        for (const item of part.items) {
          if (item.node.type.name === "quoteChip") {
            segmentText += formatInlineQuoteChip(item.node)
          } else {
            segmentText += serializeInlineNode(item.node, serializers, block, item.index)
          }
        }
        const trimmed = segmentText.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "")
        if (trimmed.length > 0) {
          pendingInlineLines.push(trimmed)
        }
      }
    }

    flushPendingInlineLines()
  })

  return emittedBlocks.join("\n\n")
}

export function serializeComposerTextWithoutQuotes(editor: Editor): string {
  const { doc } = editor.state
  const serializers = getTextSerializersFromSchema(editor.schema)
  const blocks: string[] = []
  doc.forEach((block) => {
    let text = ""
    block.forEach((child, _offset, index) => {
      if (child.type.name === "quoteChip") return
      text += serializeInlineNode(child, serializers, block, index)
    })
    const trimmed = text.trim()
    if (trimmed) blocks.push(trimmed)
  })
  return blocks.join("\n\n")
}

const INTERNAL_RICH_CHIP_HTML = /data-pm-slice=|data-type=["'](?:mention|channelRef|quoteChip)["']/i

export function normalizeComposerPaste(
  view: EditorView,
  text: string | undefined,
  html: string | undefined,
  _slice: Slice,
): boolean {
  if (!text) return false
  if (html && INTERNAL_RICH_CHIP_HTML.test(html)) return false
  const dom = buildPasteDom(text, view.dom.ownerDocument)
  const plainSlice = PMDOMParser.fromSchema(view.state.schema).parseSlice(dom, {
    preserveWhitespace: true,
    context: view.state.selection.$from,
  })
  view.dispatch(
    view.state.tr
      .replaceSelection(plainSlice)
      .scrollIntoView()
      .setMeta("paste", true)
      .setMeta("uiEvent", "paste"),
  )
  return true
}
