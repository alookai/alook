"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { isImeConfirming } from "@/lib/ime"
import { useEditor, type Editor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  docJsonToMarkdown,
  fallbackTextToDocJson,
  isSafeDocUrl,
  type DocNode,
} from "@alook/shared/doc-markdown-ast"
import {
  DocCallout,
  DocImage,
  DocPlaceholder,
  DocTable,
  DocTableCell,
  DocTableHeader,
  DocTableRow,
  DocTaskItem,
  DocTaskList,
} from "@/lib/community/doc/doc-tiptap-extensions"

export interface SlashCommandItem {
  id: string
  label: string
  hint: string
  keywords: string
  run: (editor: Editor) => void
}

const DOC_SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "h1",
    label: "Heading 1",
    hint: "#",
    keywords: "heading h1 title",
    run: (editor) => editor.chain().focus().toggleHeading({ level: 1 }).run(),
  },
  {
    id: "h2",
    label: "Heading 2",
    hint: "##",
    keywords: "heading h2 section",
    run: (editor) => editor.chain().focus().toggleHeading({ level: 2 }).run(),
  },
  {
    id: "h3",
    label: "Heading 3",
    hint: "###",
    keywords: "heading h3 subsection",
    run: (editor) => editor.chain().focus().toggleHeading({ level: 3 }).run(),
  },
  {
    id: "bullet",
    label: "Bullet list",
    hint: "-",
    keywords: "bullet list ul",
    run: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    id: "ordered",
    label: "Numbered list",
    hint: "1.",
    keywords: "ordered number list ol",
    run: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    id: "task",
    label: "Task list",
    hint: "[ ]",
    keywords: "task todo check checklist",
    run: (editor) => {
      editor.chain().focus().insertContent({
        type: "taskList",
        content: [{ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] }],
      }).run()
    },
  },
  {
    id: "quote",
    label: "Quote",
    hint: ">",
    keywords: "quote blockquote",
    run: (editor) => editor.chain().focus().toggleBlockquote().run(),
  },
  {
    id: "callout-note",
    label: "Note box",
    hint: "Info",
    keywords: "note callout info alert",
    run: (editor) => {
      editor.chain().focus().insertContent({
        type: "callout",
        attrs: { variant: "note" },
        content: [{ type: "paragraph" }],
      }).run()
    },
  },
  {
    id: "callout-warning",
    label: "Warning box",
    hint: "Alert",
    keywords: "warning alert caution callout",
    run: (editor) => {
      editor.chain().focus().insertContent({
        type: "callout",
        attrs: { variant: "warning" },
        content: [{ type: "paragraph" }],
      }).run()
    },
  },
  {
    id: "code",
    label: "Code block",
    hint: "```",
    keywords: "code block pre fence",
    run: (editor) => editor.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: "table",
    label: "Table",
    hint: "3×2",
    keywords: "table grid columns",
    run: (editor) => {
      editor.chain().focus().insertContent({
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [
              { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Column 1" }] }] },
              { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Column 2" }] }] },
              { type: "tableHeader", content: [{ type: "paragraph", content: [{ type: "text", text: "Column 3" }] }] },
            ],
          },
          {
            type: "tableRow",
            content: [
              { type: "tableCell", content: [{ type: "paragraph" }] },
              { type: "tableCell", content: [{ type: "paragraph" }] },
              { type: "tableCell", content: [{ type: "paragraph" }] },
            ],
          },
        ],
      }).run()
    },
  },
  {
    id: "divider",
    label: "Divider",
    hint: "---",
    keywords: "divider hr rule line",
    run: (editor) => editor.chain().focus().setHorizontalRule().run(),
  },
]

export interface SlashState {
  query: string
  from: number
  to: number
  top: number
  left: number
}

function detectSlashTrigger(editor: Editor, container: HTMLElement | null): SlashState | null {
  const { selection } = editor.state
  if (!selection.empty) return null
  const { $from } = selection
  if (!$from.parent.isTextblock || $from.parent.type.name === "codeBlock") return null
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, "\0", "\0")
  const match = textBefore.match(/(?:^|\s)\/([a-z0-9-]*)$/i)
  if (!match) return null
  const query = match[1] ?? ""
  const slashLen = query.length + 1
  const from = selection.from - slashLen
  const to = selection.from
  try {
    const coords = editor.view.coordsAtPos(selection.from)
    const rect = container?.getBoundingClientRect()
    return {
      query,
      from,
      to,
      top: rect ? coords.bottom - rect.top + 6 : coords.bottom + 6,
      left: rect ? Math.max(0, coords.left - rect.left) : coords.left,
    }
  } catch {
    return { query, from, to, top: 48, left: 0 }
  }
}

export function useAlookDocEditor({
  initialDoc,
  initialMarkdown,
  saving,
  articleRef,
  onDirtyChange,
  getMarkdownRef,
  onSave,
}: {
  initialDoc?: DocNode
  initialMarkdown?: string
  saving: boolean
  articleRef: React.RefObject<HTMLDivElement | null>
  onDirtyChange: (dirty: boolean) => void
  getMarkdownRef?: React.RefObject<(() => string) | null>
  onSave: () => void
}) {
  const [slash, setSlash] = useState<SlashState | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const [linkDraftOpen, setLinkDraftOpen] = useState(false)
  const [linkDraftUrl, setLinkDraftUrl] = useState("")
  const dirtyReportedRef = useRef(false)
  const dirtyDuringCompositionRef = useRef(false)
  const compositionReconcileTokenRef = useRef(0)

  const initialContent = useMemo<DocNode>(() => {
    if (initialDoc) {
      return initialDoc.content && initialDoc.content.length > 0
        ? initialDoc
        : { type: "doc", content: [{ type: "paragraph" }] }
    }
    return fallbackTextToDocJson(initialMarkdown ?? "")
  }, [initialDoc, initialMarkdown])

  const filteredSlash = useMemo(() => {
    if (!slash) return []
    const q = slash.query.trim().toLowerCase()
    if (!q) return DOC_SLASH_COMMANDS
    return DOC_SLASH_COMMANDS.filter(
      (item) => item.label.toLowerCase().includes(q) || item.keywords.includes(q),
    )
  }, [slash])

  const stateRef = useRef<{
    onSave: () => void
    onDirtyChange: (dirty: boolean) => void
    slash: SlashState | null
    filteredSlash: SlashCommandItem[]
    slashIndex: number
    editor: Editor | null
  }>({
    onSave,
    onDirtyChange,
    slash: null,
    filteredSlash: [],
    slashIndex: 0,
    editor: null,
  })

  const executeSlashItem = useCallback((editorInstance: Editor, item: SlashCommandItem, state: SlashState) => {
    editorInstance.chain().focus().deleteRange({ from: state.from, to: state.to }).run()
    item.run(editorInstance)
    setSlash(null)
    setSlashIndex(0)
  }, [])

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        link: {
          openOnClick: false,
          HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" },
        },
      }),
      DocCallout,
      DocTaskList,
      DocTaskItem,
      DocTable,
      DocTableRow,
      DocTableHeader,
      DocTableCell,
      DocImage,
      DocPlaceholder,
    ],
    [],
  )

  const markDirty = useCallback(() => {
    if (dirtyReportedRef.current) return
    dirtyReportedRef.current = true
    stateRef.current.onDirtyChange(true)
  }, [])

  const syncAfterDocEdit = useCallback((current: Editor) => {
    markDirty()
    const nextSlash = detectSlashTrigger(current, articleRef.current)
    setSlash(nextSlash)
    setSlashIndex(0)
  }, [articleRef, markDirty])

  const flushCompositionEdit = useCallback((current: Editor | null) => {
    if (!dirtyDuringCompositionRef.current) return
    dirtyDuringCompositionRef.current = false
    if (current && !current.isDestroyed) syncAfterDocEdit(current)
  }, [syncAfterDocEdit])

  const scheduleCompositionReconcile = useCallback((afterLeaveComposition = false) => {
    const token = ++compositionReconcileTokenRef.current
    const run = () => {
      if (compositionReconcileTokenRef.current !== token) return
      const current = stateRef.current.editor
      if (!current || current.isDestroyed || current.view?.composing) return
      flushCompositionEdit(current)
    }
    if (afterLeaveComposition) {
      void Promise.resolve().then(() => Promise.resolve().then(run))
    } else {
      void Promise.resolve().then(run)
    }
  }, [flushCompositionEdit])

  const editorProps = useMemo<NonNullable<Parameters<typeof useEditor>[0]["editorProps"]>>(
    () => ({
      attributes: {
        "aria-label": "Document body",
        spellcheck: "true",
      },
      handleDOMEvents: {
        keydown: (view, event) => Boolean(isImeConfirming(event) || view.composing),
        compositionstart: () => {
          dirtyDuringCompositionRef.current = false
          return false
        },
        compositionend: () => {
          flushCompositionEdit(stateRef.current.editor)
          scheduleCompositionReconcile(true)
          return false
        },
        compositioncancel: () => {
          flushCompositionEdit(stateRef.current.editor)
          scheduleCompositionReconcile(true)
          return false
        },
      },
      handleKeyDown: (_view, event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault()
          stateRef.current.onSave()
          return true
        }
        const activeSlash = stateRef.current.slash
        const items = stateRef.current.filteredSlash
        if (activeSlash && items.length > 0) {
          if (event.key === "ArrowDown") {
            event.preventDefault()
            setSlashIndex((prev) => (prev + 1) % items.length)
            return true
          }
          if (event.key === "ArrowUp") {
            event.preventDefault()
            setSlashIndex((prev) => (prev - 1 + items.length) % items.length)
            return true
          }
          if (event.key === "Enter") {
            event.preventDefault()
            const chosen = items[stateRef.current.slashIndex] ?? items[0]
            if (chosen && stateRef.current.editor) {
              executeSlashItem(stateRef.current.editor, chosen, activeSlash)
            }
            return true
          }
          if (event.key === "Escape") {
            event.preventDefault()
            setSlash(null)
            return true
          }
        }
        return false
      },
    }),
    [executeSlashItem, flushCompositionEdit, scheduleCompositionReconcile],
  )

  const editor = useEditor({
    immediatelyRender: false,
    injectCSS: false,
    extensions,
    content: initialContent,
    editorProps,
    onUpdate: ({ editor: current }) => {
      if (current.view?.composing) {
        dirtyDuringCompositionRef.current = true
        markDirty()
        scheduleCompositionReconcile()
        return
      }
      syncAfterDocEdit(current)
    },
    onBlur: ({ editor: current }) => {
      flushCompositionEdit(current)
    },
    onSelectionUpdate: ({ editor: current }) => {
      if (current.view?.composing) return
      const nextSlash = detectSlashTrigger(current, articleRef.current)
      setSlash(nextSlash)
      if (!nextSlash) setSlashIndex(0)
      if (current.state.selection.empty) {
        setLinkDraftOpen(false)
      }
    },
  })

  useEffect(() => {
    stateRef.current = {
      onSave,
      onDirtyChange,
      slash,
      filteredSlash,
      slashIndex,
      editor,
    }
  }, [editor, filteredSlash, onDirtyChange, onSave, slash, slashIndex])

  useEffect(() => {
    if (!getMarkdownRef) return
    getMarkdownRef.current = () => {
      if (!editor) return initialMarkdown ?? docJsonToMarkdown(initialContent)
      return docJsonToMarkdown(editor.getJSON() as DocNode)
    }
    return () => {
      getMarkdownRef.current = null
    }
  }, [editor, getMarkdownRef, initialContent, initialMarkdown])

  useEffect(() => {
    if (!editor) return
    editor.setEditable(!saving, false)
  }, [editor, saving])

  const applyLink = useCallback(() => {
    if (!editor) return
    const trimmed = linkDraftUrl.trim()
    if (!trimmed) {
      editor.chain().focus().unsetLink().run()
    } else if (isSafeDocUrl(trimmed, true)) {
      editor.chain().focus().extendMarkRange("link").setLink({ href: trimmed }).run()
    }
    setLinkDraftOpen(false)
    setLinkDraftUrl("")
  }, [editor, linkDraftUrl])

  return {
    editor,
    slash,
    slashIndex,
    filteredSlash,
    linkDraftOpen,
    linkDraftUrl,
    setLinkDraftOpen,
    setLinkDraftUrl,
    executeSlashItem,
    applyLink,
  }
}
