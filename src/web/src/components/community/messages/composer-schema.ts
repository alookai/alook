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
import { buildPasteDom } from "@/lib/community/paste-plain-text"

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

export function composerDocumentExtensions() {
  return [ComposerBaseKit]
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
    if (node.type.name === "mention" || node.type.name === "channelRef") {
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

export function serializeComposerDocument(editor: Editor): string {
  return getText(editor.state.doc, {
    blockSeparator: "\n\n",
    textSerializers: getTextSerializersFromSchema(editor.schema),
  })
}

const INTERNAL_RICH_CHIP_HTML = /data-pm-slice=|data-type=["'](?:mention|channelRef)["']/i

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
