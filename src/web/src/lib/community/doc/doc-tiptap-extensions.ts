import * as m from "#paraglide/messages"
import { Extension, Node, mergeAttributes } from "@tiptap/react"
import { Plugin, PluginKey } from "@tiptap/pm/state"
import { Decoration, DecorationSet } from "@tiptap/pm/view"
import { isSafeDocUrl, type DocCalloutVariant } from "@alook/shared/doc-markdown-ast"

export const DocCallout = Node.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      variant: {
        default: "note" as DocCalloutVariant,
        parseHTML: (el) => {
          const raw = el.getAttribute("data-doc-callout")
          return raw === "tip" || raw === "warning" ? raw : "note"
        },
        renderHTML: (attrs) => ({
          "data-doc-callout": attrs.variant === "tip" || attrs.variant === "warning" ? attrs.variant : "note",
        }),
      },
    }
  },

  parseHTML() {
    return [{ tag: "aside[data-doc-callout]" }]
  },

  renderHTML({ HTMLAttributes }) {
    const variant = HTMLAttributes["data-doc-callout"]
    const label = variant === "tip"
      ? m.community_pages_doc_callout_tip()
      : variant === "warning"
        ? m.tools_audit_warning()
        : m.community_pages_dashboard_note()
    return [
      "aside",
      mergeAttributes(HTMLAttributes),
      ["div", { class: "doc-callout-label", contenteditable: "false" }, label],
      ["div", { class: "doc-callout-content" }, 0],
    ]
  },
})

export const DocTaskList = Node.create({
  name: "taskList",
  group: "block list",
  content: "taskItem+",

  parseHTML() {
    return [{ tag: 'ul[data-type="taskList"]', priority: 51 }]
  },

  renderHTML({ HTMLAttributes }) {
    return ["ul", mergeAttributes(HTMLAttributes, { "data-type": "taskList" }), 0]
  },
})

export const DocTaskItem = Node.create({
  name: "taskItem",
  content: "paragraph block*",
  defining: true,

  addAttributes() {
    return {
      checked: {
        default: false,
        parseHTML: (el) => el.getAttribute("data-checked") === "true",
        renderHTML: (attrs) => ({ "data-checked": attrs.checked ? "true" : "false" }),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'li[data-type="taskItem"]', priority: 51 }]
  },

  renderHTML({ HTMLAttributes }) {
    return ["li", mergeAttributes(HTMLAttributes, { "data-type": "taskItem" }), 0]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const li = document.createElement("li")
      li.dataset.type = "taskItem"
      li.dataset.checked = node.attrs.checked ? "true" : "false"

      const label = document.createElement("label")
      label.contentEditable = "false"

      const checkbox = document.createElement("input")
      checkbox.type = "checkbox"
      checkbox.checked = Boolean(node.attrs.checked)
      checkbox.addEventListener("change", () => {
        if (!editor.isEditable) {
          checkbox.checked = Boolean(node.attrs.checked)
          return
        }
        const pos = typeof getPos === "function" ? getPos() : undefined
        if (typeof pos !== "number") return
        editor.view.dispatch(
          editor.state.tr.setNodeMarkup(pos, undefined, {
            ...node.attrs,
            checked: checkbox.checked,
          }),
        )
      })
      label.appendChild(checkbox)

      const content = document.createElement("div")
      li.appendChild(label)
      li.appendChild(content)

      return {
        dom: li,
        contentDOM: content,
        update(updatedNode) {
          if (updatedNode.type !== node.type) return false
          node = updatedNode
          li.dataset.checked = updatedNode.attrs.checked ? "true" : "false"
          checkbox.checked = Boolean(updatedNode.attrs.checked)
          return true
        },
      }
    }
  },
})

export const DocTable = Node.create({
  name: "table",
  group: "block",
  content: "tableRow+",
  isolating: true,

  parseHTML() {
    return [{ tag: "table" }]
  },

  renderHTML({ HTMLAttributes }) {
    return ["table", mergeAttributes(HTMLAttributes), ["tbody", 0]]
  },

  addNodeView() {
    return () => {
      const wrapper = document.createElement("div")
      wrapper.className = "tableWrapper"
      const table = document.createElement("table")
      const tbody = document.createElement("tbody")
      table.appendChild(tbody)
      wrapper.appendChild(table)
      return {
        dom: wrapper,
        contentDOM: tbody,
      }
    }
  },
})

export const DocTableRow = Node.create({
  name: "tableRow",
  content: "(tableCell | tableHeader)+",

  parseHTML() {
    return [{ tag: "tr" }]
  },

  renderHTML({ HTMLAttributes }) {
    return ["tr", mergeAttributes(HTMLAttributes), 0]
  },
})

export const DocTableHeader = Node.create({
  name: "tableHeader",
  content: "block+",
  isolating: true,

  parseHTML() {
    return [{ tag: "th" }]
  },

  renderHTML({ HTMLAttributes }) {
    return ["th", mergeAttributes(HTMLAttributes), 0]
  },
})

export const DocTableCell = Node.create({
  name: "tableCell",
  content: "block+",
  isolating: true,

  parseHTML() {
    return [{ tag: "td" }]
  },

  renderHTML({ HTMLAttributes }) {
    return ["td", mergeAttributes(HTMLAttributes), 0]
  },
})

export const DocImage = Node.create({
  name: "image",
  group: "block",
  atom: true,
  draggable: false,

  addAttributes() {
    return {
      src: { default: "" },
      alt: { default: "" },
      title: { default: null },
    }
  },

  parseHTML() {
    return [{ tag: "img[src]" }]
  },

  renderHTML({ HTMLAttributes }) {
    const src = typeof HTMLAttributes.src === "string" ? HTMLAttributes.src : ""
    if (!isSafeDocUrl(src, false)) {
      return [
        "span",
        { class: "text-muted-foreground text-xs" },
        HTMLAttributes.alt || m.community_messages_share_image_short(),
      ]
    }
    return ["img", mergeAttributes(HTMLAttributes, { loading: "lazy", decoding: "async" })]
  },
})

const placeholderPluginKey = new PluginKey("alookDocPlaceholder")

export const DocPlaceholder = Extension.create<{ placeholder: string }>({
  name: "docPlaceholder",

  addOptions() {
    return { placeholder: "" }
  },

  addProseMirrorPlugins() {
    const customPlaceholder = this.options.placeholder
    return [
      new Plugin({
        key: placeholderPluginKey,
        props: {
          decorations: (state) => {
            const { doc } = state
            if (doc.childCount === 1 && doc.firstChild?.isTextblock && doc.firstChild.content.size === 0) {
              const placeholder = customPlaceholder || m.community_pages_doc_editor_placeholder()
              return DecorationSet.create(doc, [
                Decoration.node(0, doc.firstChild.nodeSize, {
                  class: "is-editor-empty",
                  "data-placeholder": placeholder,
                }),
              ])
            }
            return DecorationSet.empty
          },
        },
      }),
    ]
  },
})
