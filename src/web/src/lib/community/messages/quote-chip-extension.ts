import * as m from "#paraglide/messages"
import { MAX_MESSAGE_CONTENT_LENGTH } from "@alook/shared"
import { mergeAttributes, Node, type Editor } from "@tiptap/react"
import type { Node as ProseMirrorNode } from "@tiptap/pm/model"
import { TextSelection } from "@tiptap/pm/state"
import {
  formatQuotedBlockquote,
  formatQuotedSelectionPreview,
  MAX_SELECTION_QUOTE_CHARS,
  normalizeQuotedSelectionText,
  normalizeQuoteSourceRef,
  type ComposerQuoteInput,
  type QuoteChipJumpTarget,
  type QuoteChipKind,
} from "@/lib/community/messages/message-selection-quote"

const MAX_HTML_QUOTE_CHARS = MAX_MESSAGE_CONTENT_LENGTH - 500

export function maxQuoteCharsForKind(kind: QuoteChipKind): number {
  return kind === "html" ? MAX_HTML_QUOTE_CHARS : MAX_SELECTION_QUOTE_CHARS
}

const SVG_NS = "http://www.w3.org/2000/svg"

export type QuoteChipExtensionOptions = {
  onJumpToQuote?: (target: QuoteChipJumpTarget) => void
}

type SvgShape =
  | { tag: "path"; attrs: { d: string } }
  | { tag: "rect"; attrs: { x: string; y: string; width: string; height: string; rx: string } }
  | { tag: "circle"; attrs: { cx: string; cy: string; r: string } }

const KIND_ICON_SHAPES: Record<QuoteChipKind, readonly SvgShape[]> = {
  text: [
    { tag: "path", attrs: { d: "M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" } },
    { tag: "path", attrs: { d: "M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z" } },
  ],
  code: [
    { tag: "path", attrs: { d: "m18 16 4-4-4-4" } },
    { tag: "path", attrs: { d: "m6 8-4 4 4 4" } },
    { tag: "path", attrs: { d: "m14.5 4-5 16" } },
  ],
  table: [
    { tag: "path", attrs: { d: "M3 9h18" } },
    { tag: "path", attrs: { d: "M9 3v18" } },
    { tag: "rect", attrs: { x: "3", y: "3", width: "18", height: "18", rx: "2" } },
  ],
  mermaid: [
    { tag: "path", attrs: { d: "M15 6a9 9 0 0 0-9 9V3" } },
    { tag: "circle", attrs: { cx: "18", cy: "6", r: "3" } },
    { tag: "circle", attrs: { cx: "6", cy: "18", r: "3" } },
  ],
  html: [
    { tag: "path", attrs: { d: "M4 12.15V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.706.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2h-3.35" } },
    { tag: "path", attrs: { d: "M14 2v5a1 1 0 0 0 1 1h5" } },
    { tag: "path", attrs: { d: "m5 16-3 3 3 3" } },
    { tag: "path", attrs: { d: "m9 22 3-3-3-3" } },
  ],
}

const REMOVE_ICON_SHAPES: readonly SvgShape[] = [
  { tag: "path", attrs: { d: "M18 6 6 18" } },
  { tag: "path", attrs: { d: "m6 6 12 12" } },
]

function normalizeQuoteChipKind(value: unknown): QuoteChipKind {
  if (value === "code" || value === "table" || value === "mermaid" || value === "html") {
    return value
  }
  return "text"
}

function normalizeSourceSeq(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) {
    return value
  }
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed) && parsed >= 1) return parsed
  }
  return null
}

function createLucideSvg(
  doc: Document,
  shapes: readonly SvgShape[],
  className?: string,
): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", "0 0 24 24")
  svg.setAttribute("fill", "none")
  svg.setAttribute("stroke", "currentColor")
  svg.setAttribute("stroke-width", "2")
  svg.setAttribute("stroke-linecap", "round")
  svg.setAttribute("stroke-linejoin", "round")
  svg.setAttribute("aria-hidden", "true")
  if (className) svg.setAttribute("class", className)
  for (const shape of shapes) {
    const child = doc.createElementNS(SVG_NS, shape.tag)
    for (const [key, val] of Object.entries(shape.attrs)) {
      child.setAttribute(key, val)
    }
    svg.appendChild(child)
  }
  return svg
}

function resolveNodePreview(attrs: Record<string, unknown>): string {
  const preview = typeof attrs.preview === "string" ? formatQuotedSelectionPreview(attrs.preview) : ""
  if (preview) return preview
  const quoted = typeof attrs.quotedText === "string" ? formatQuotedSelectionPreview(attrs.quotedText) : ""
  return quoted || m.community_messages_action_quote()
}

function resolveJumpTarget(attrs: Record<string, unknown>): QuoteChipJumpTarget {
  const messageId = typeof attrs.messageId === "string" && attrs.messageId.length > 0 ? attrs.messageId : null
  const sourceRef = normalizeQuoteSourceRef(typeof attrs.sourceRef === "string" ? attrs.sourceRef : null)
  const sourceSeq = normalizeSourceSeq(attrs.sourceSeq)
  const sourceChannelId = typeof attrs.sourceChannelId === "string" && attrs.sourceChannelId.length > 0
    ? attrs.sourceChannelId
    : null
  return { messageId, sourceRef, sourceSeq, sourceChannelId }
}

export function createQuoteChipExtension(options: QuoteChipExtensionOptions = {}) {
  return Node.create<QuoteChipExtensionOptions>({
    name: "quoteChip",
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    draggable: false,

    addOptions() {
      return {
        onJumpToQuote: options.onJumpToQuote,
      }
    },

  addAttributes() {
    return {
      messageId: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-message-id") || null,
        renderHTML: (attrs) => (attrs.messageId ? { "data-message-id": String(attrs.messageId) } : {}),
      },
      sourceRef: {
        default: null,
        parseHTML: (element) => normalizeQuoteSourceRef(element.getAttribute("data-source-ref")),
        renderHTML: (attrs) => {
          const ref = normalizeQuoteSourceRef(typeof attrs.sourceRef === "string" ? attrs.sourceRef : null)
          return ref ? { "data-source-ref": ref } : {}
        },
      },
      sourceSeq: {
        default: null,
        parseHTML: (element) => normalizeSourceSeq(element.getAttribute("data-source-seq")),
        renderHTML: (attrs) => {
          const seq = normalizeSourceSeq(attrs.sourceSeq)
          return seq !== null ? { "data-source-seq": String(seq) } : {}
        },
      },
      sourceChannelId: {
        default: null,
        parseHTML: (element) => element.getAttribute("data-source-channel-id") || null,
        renderHTML: (attrs) => (
          typeof attrs.sourceChannelId === "string" && attrs.sourceChannelId.length > 0
            ? { "data-source-channel-id": attrs.sourceChannelId }
            : {}
        ),
      },
      kind: {
        default: "text",
        parseHTML: (element) => normalizeQuoteChipKind(element.getAttribute("data-quote-kind")),
        renderHTML: (attrs) => ({ "data-quote-kind": normalizeQuoteChipKind(attrs.kind) }),
      },
      preview: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-quote-preview") ?? element.textContent ?? "",
        renderHTML: (attrs) => ({ "data-quote-preview": String(attrs.preview ?? "") }),
      },
      quotedText: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-quoted-text") ?? "",
        renderHTML: (attrs) => ({ "data-quoted-text": String(attrs.quotedText ?? "") }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'span[data-type="quoteChip"]' }]
  },

  renderHTML({ node, HTMLAttributes }) {
    const preview = resolveNodePreview(node.attrs)
    return [
      "span",
      mergeAttributes(
        {
          "data-type": "quoteChip",
          "data-slot": "composer-quote-chip",
          class: "composer-quote-chip",
        },
        HTMLAttributes,
      ),
      preview,
    ]
  },

  renderText({ node }) {
    const kind = normalizeQuoteChipKind(node.attrs.kind)
    return formatQuotedBlockquote(
      String(node.attrs.quotedText ?? ""),
      maxQuoteCharsForKind(kind),
      typeof node.attrs.sourceRef === "string" ? node.attrs.sourceRef : null,
    )
  },

  addNodeView() {
    const onJumpToQuote = this.options.onJumpToQuote
    return ({ node: initialNode, editor, getPos }) => {
      let currentNode = initialNode
      const doc = editor.view.dom.ownerDocument

      const dom = doc.createElement("span")
      dom.setAttribute("data-type", "quoteChip")
      dom.setAttribute("data-slot", "composer-quote-chip")
      dom.setAttribute("contenteditable", "false")
      dom.className = "composer-quote-chip"

      const bodyBtn = doc.createElement("button")
      bodyBtn.type = "button"
      bodyBtn.setAttribute("data-slot", "composer-quote-chip-body")
      bodyBtn.className = "composer-quote-chip-body"

      const iconHost = doc.createElement("span")
      iconHost.setAttribute("aria-hidden", "true")
      iconHost.className = "inline-flex shrink-0 items-center"

      const previewEl = doc.createElement("span")
      previewEl.setAttribute("data-slot", "composer-quote-chip-preview")
      previewEl.className = "composer-quote-chip-preview"

      bodyBtn.appendChild(iconHost)
      bodyBtn.appendChild(previewEl)

      const removeBtn = doc.createElement("button")
      removeBtn.type = "button"
      removeBtn.setAttribute("data-slot", "composer-quote-chip-remove")
      removeBtn.setAttribute("aria-label", m.community_messages_markdown_remove_quote())
      removeBtn.className = "composer-quote-chip-remove"
      removeBtn.appendChild(createLucideSvg(doc, REMOVE_ICON_SHAPES))

      const isJumpable = () => {
        if (!onJumpToQuote) return false
        const target = resolveJumpTarget(currentNode.attrs)
        return target.sourceSeq !== null || target.messageId !== null
      }

      const syncDom = (node: ProseMirrorNode) => {
        const kind = normalizeQuoteChipKind(node.attrs.kind)
        const target = resolveJumpTarget(node.attrs)
        const preview = resolveNodePreview(node.attrs)
        const jumpable = Boolean(onJumpToQuote) && (target.sourceSeq !== null || target.messageId !== null)

        dom.setAttribute("data-quote-kind", kind)
        if (target.messageId) dom.setAttribute("data-message-id", target.messageId)
        else dom.removeAttribute("data-message-id")
        if (target.sourceRef) dom.setAttribute("data-source-ref", target.sourceRef)
        else dom.removeAttribute("data-source-ref")
        if (target.sourceSeq !== null) dom.setAttribute("data-source-seq", String(target.sourceSeq))
        else dom.removeAttribute("data-source-seq")
        if (target.sourceChannelId) dom.setAttribute("data-source-channel-id", target.sourceChannelId)
        else dom.removeAttribute("data-source-channel-id")
        dom.setAttribute("data-quote-preview", preview)

        bodyBtn.disabled = !jumpable
        bodyBtn.setAttribute("data-jumpable", jumpable ? "true" : "false")
        if (jumpable) {
          const jumpLabel = target.sourceSeq !== null
            ? m.community_messages_markdown_jump_quoted_seq_preview({ seq: String(target.sourceSeq), preview })
            : m.community_messages_markdown_jump_quoted_preview({ preview })
          bodyBtn.setAttribute("aria-label", jumpLabel)
          bodyBtn.setAttribute(
            "title",
            target.sourceSeq !== null
              ? m.community_messages_markdown_jump_msg({ seq: String(target.sourceSeq) })
              : m.community_messages_markdown_jump_quoted(),
          )
        } else {
          bodyBtn.removeAttribute("aria-label")
          bodyBtn.setAttribute("title", preview)
        }

        iconHost.replaceChildren(createLucideSvg(doc, KIND_ICON_SHAPES[kind], "composer-quote-chip-icon"))
        previewEl.textContent = preview
      }

      const stopPointer = (event: Event) => {
        event.preventDefault()
        event.stopPropagation()
      }

      const handleBodyPointer = (event: Event) => {
        if (!isJumpable()) return
        event.preventDefault()
        event.stopPropagation()
      }

      const handleBodyClick = (event: Event) => {
        if (!isJumpable() || !onJumpToQuote) return
        event.preventDefault()
        event.stopPropagation()
        onJumpToQuote(resolveJumpTarget(currentNode.attrs))
      }

      const handleRemoveClick = (event: Event) => {
        event.preventDefault()
        event.stopPropagation()
        if (typeof getPos !== "function") return
        const pos = getPos()
        if (typeof pos !== "number") return
        const { state } = editor.view
        let deleteTo = pos + currentNode.nodeSize
        const $after = state.doc.resolve(deleteTo)
        const textAfter = $after.nodeAfter
        if (textAfter?.isText && textAfter.text?.startsWith(" ")) {
          deleteTo += 1
        }
        const tr = state.tr.delete(pos, deleteTo)
        tr.setSelection(TextSelection.create(tr.doc, Math.min(pos, tr.doc.content.size)))
        editor.view.dispatch(tr)
        editor.view.focus()
      }

      bodyBtn.addEventListener("pointerdown", handleBodyPointer)
      bodyBtn.addEventListener("mousedown", handleBodyPointer)
      bodyBtn.addEventListener("click", handleBodyClick)

      removeBtn.addEventListener("pointerdown", stopPointer)
      removeBtn.addEventListener("mousedown", stopPointer)
      removeBtn.addEventListener("click", handleRemoveClick)

      syncDom(currentNode)
      dom.appendChild(bodyBtn)
      dom.appendChild(removeBtn)

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "quoteChip") return false
          currentNode = updatedNode
          syncDom(updatedNode)
          return true
        },
        stopEvent(event) {
          const target = event.target
          if (!(target instanceof globalThis.Node)) return false
          if (removeBtn.contains(target)) return true
          if (isJumpable() && bodyBtn.contains(target)) {
            return event.type === "click" || event.type === "mousedown" || event.type === "pointerdown"
          }
          return false
        },
        ignoreMutation() {
          return true
        },
        destroy() {
          bodyBtn.removeEventListener("pointerdown", handleBodyPointer)
          bodyBtn.removeEventListener("mousedown", handleBodyPointer)
          bodyBtn.removeEventListener("click", handleBodyClick)
          removeBtn.removeEventListener("pointerdown", stopPointer)
          removeBtn.removeEventListener("mousedown", stopPointer)
          removeBtn.removeEventListener("click", handleRemoveClick)
        },
      }
    }
  },
  })
}

const IDENTIFIER_CHAR = /[\p{L}\p{N}_-]/u

function isInlineAtomChip(node: ProseMirrorNode | null | undefined): boolean {
  return Boolean(node?.isAtom && !node.isText && node.type.name !== "hardBreak")
}

function quoteCaretBoundarySpacing(state: Editor["state"]): {
  leading: boolean
  trailing: boolean
} {
  const { from, to, $from, $to } = state.selection
  const beforeText = state.doc.textBetween(Math.max(0, from - 2), from, "\n", "\n")
  const afterText = state.doc.textBetween(to, Math.min(state.doc.content.size, to + 2), "\n", "\n")
  const before = Array.from(beforeText).at(-1)
  const after = Array.from(afterText)[0]
  const atBlockEnd = $to.parent.isTextblock && $to.parentOffset === $to.parent.content.size
  return {
    leading: isInlineAtomChip($from.nodeBefore) || (!!before && IDENTIFIER_CHAR.test(before)),
    trailing:
      atBlockEnd ||
      after === undefined ||
      after === "\n" ||
      isInlineAtomChip($to.nodeAfter) ||
      IDENTIFIER_CHAR.test(after),
  }
}

export function insertQuoteChip(editor: Editor, input: ComposerQuoteInput): boolean {
  const quoteChipType = editor.schema.nodes.quoteChip
  if (!quoteChipType) return false

  const kind = normalizeQuoteChipKind(input.kind)
  const quotedText = normalizeQuotedSelectionText(input.quotedText, maxQuoteCharsForKind(kind))
  if (!quotedText) return false
  const preview = formatQuotedSelectionPreview(input.preview || quotedText)
  const sourceRef = normalizeQuoteSourceRef(input.sourceRef)
  const sourceSeq = normalizeSourceSeq(input.sourceSeq)
  const sourceChannelId = typeof input.sourceChannelId === "string" && input.sourceChannelId.length > 0
    ? input.sourceChannelId
    : null
  const chipNode = quoteChipType.create({
    messageId: input.messageId ?? null,
    sourceRef,
    sourceSeq,
    sourceChannelId,
    kind,
    preview,
    quotedText,
  })

  const { state } = editor
  const { from, to, $from } = state.selection
  const spacing = quoteCaretBoundarySpacing(state)
  const trailingText = typeof input.trailingText === "string"
    ? input.trailingText.replace(/[\r\n]+/g, " ").trim()
    : ""
  const hardBreak = editor.schema.nodes.hardBreak
  const hasPriorContent = $from.parentOffset > 0
    && $from.parent.textBetween(0, $from.parentOffset, "\n", (n) => (n.type.name === "hardBreak" ? "" : "\uFFFC"))
      .trim().length > 0
  const nodes: ProseMirrorNode[] = trailingText
    ? [
        ...(hasPriorContent && $from.nodeBefore?.type.name !== "hardBreak" && hardBreak
          ? [hardBreak.create()]
          : spacing.leading ? [editor.schema.text(" ")] : []),
        chipNode,
        editor.schema.text(` ${trailingText}`),
      ]
    : [
        ...(spacing.leading ? [editor.schema.text(" ")] : []),
        chipNode,
        ...(spacing.trailing ? [editor.schema.text(" ")] : []),
      ]

  const tr = state.tr.replaceWith(from, to, nodes)
  const caretPos = tr.mapping.map(to, 1)
  tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos)))
  tr.scrollIntoView()
  editor.view.dispatch(tr)
  if (!editor.isDestroyed) {
    editor.commands.focus()
  }
  return true
}

export function resolveInferredQuoteReplyToId(doc: ProseMirrorNode | null | undefined): string | undefined {
  if (!doc || typeof doc.descendants !== "function") return undefined
  const uniqueMessageIds = new Set<string>()
  doc.descendants((node) => {
    if (node.type.name === "quoteChip") {
      const messageId = node.attrs.messageId
      if (typeof messageId === "string" && messageId.length > 0) {
        uniqueMessageIds.add(messageId)
      }
      return false
    }
    return undefined
  })
  if (uniqueMessageIds.size !== 1) return undefined
  return uniqueMessageIds.values().next().value
}
