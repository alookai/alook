import StarterKit from "@tiptap/starter-kit"
import {
  getText,
  getTextSerializersFromSchema,
  type AnyExtension,
  type Editor,
} from "@tiptap/react"
import {
  DOMParser as PMDOMParser,
  type Node as ProseMirrorNode,
  type Slice,
} from "@tiptap/pm/model"
import type { EditorView } from "@tiptap/pm/view"
import { buildPasteDom } from "@/lib/community/messages/paste-plain-text"
import { formatQuotedBlockquote, type QuoteChipJumpTarget } from "@/lib/community/messages/message-selection-quote"
import { createQuoteChipExtension } from "@/lib/community/messages/quote-chip-extension"

const ALLOWED_STARTER_KIT_EXTENSIONS = new Set([
  "doc",
  "paragraph",
  "text",
  "hardBreak",
  "undoRedo",
])

const ComposerBaseKit = StarterKit.extend({
  name: "composerBaseKit",
  addExtensions() {
    const parent = (this as { parent?: () => AnyExtension[] }).parent
    return (parent?.() ?? []).filter((extension) =>
      ALLOWED_STARTER_KIT_EXTENSIONS.has(extension.name),
    )
  },
})

export function composerDocumentExtensions(options?: {
  onJumpToQuote?: (target: QuoteChipJumpTarget) => void
}) {
  return [
    ComposerBaseKit,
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

    let textBuffer = ""
    const flushTextBuffer = () => {
      const trimmed = textBuffer.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "")
      if (trimmed.length > 0) {
        emittedBlocks.push(trimmed)
      }
      textBuffer = ""
    }

    block.forEach((child, _offset, index) => {
      if (child.type.name === "quoteChip") {
        flushTextBuffer()
        const blockquote = formatQuotedBlockquote(
          String(child.attrs.quotedText ?? ""),
          undefined,
          typeof child.attrs.sourceRef === "string" ? child.attrs.sourceRef : null,
        )
        if (blockquote) emittedBlocks.push(blockquote)
        return
      }
      textBuffer += serializeInlineNode(child, serializers, block, index)
    })
    flushTextBuffer()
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
