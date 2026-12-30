"use client"

import { community_pages_doc_editor_hint_prefix } from "#paraglide/messages/community_pages_doc_editor_hint_prefix"
import { community_pages_doc_editor_hint_suffix } from "#paraglide/messages/community_pages_doc_editor_hint_suffix"
import { community_pages_doc_format_bold_aria } from "#paraglide/messages/community_pages_doc_format_bold_aria"
import { community_pages_doc_format_code_aria } from "#paraglide/messages/community_pages_doc_format_code_aria"
import { community_pages_doc_format_italic_aria } from "#paraglide/messages/community_pages_doc_format_italic_aria"
import { community_pages_doc_format_strike_aria } from "#paraglide/messages/community_pages_doc_format_strike_aria"
import { community_pages_doc_insert_block_aria } from "#paraglide/messages/community_pages_doc_insert_block_aria"
import { community_pages_doc_link_set } from "#paraglide/messages/community_pages_doc_link_set"
import { community_pages_doc_title_aria } from "#paraglide/messages/community_pages_doc_title_aria"
import { community_pages_doc_title_placeholder } from "#paraglide/messages/community_pages_doc_title_placeholder"
import { community_social_invite_link_tab } from "#paraglide/messages/community_social_invite_link_tab"
import { useRef } from "react"
import { isImeConfirming } from "@/lib/ime"
import { EditorContent } from "@tiptap/react"
import { BubbleMenu } from "@tiptap/react/menus"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useAlookDocEditor } from "@/hooks/community/use-alook-doc-editor"
import type { DocNode } from "@alook/shared/doc-markdown-ast"
import { tid } from "@/lib/community/testids"
import styles from "./alook-doc-editorial.module.css"

export function AlookDocEditor({
  title,
  initialDoc,
  initialMarkdown,
  fullscreen,
  saving,
  onTitleChange,
  onDirtyChange,
  getMarkdownRef,
  onSave,
}: {
  title: string
  initialDoc?: DocNode
  initialMarkdown?: string
  fullscreen: boolean
  saving: boolean
  onTitleChange: (title: string) => void
  onDirtyChange: (dirty: boolean) => void
  getMarkdownRef?: React.RefObject<(() => string) | null>
  onSave: () => void
}) {
  const articleRef = useRef<HTMLDivElement>(null)
  const {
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
  } = useAlookDocEditor({
    initialDoc,
    initialMarkdown,
    saving,
    articleRef,
    onDirtyChange,
    getMarkdownRef,
    onSave,
  })

  return (
    <ScrollArea className={styles.scrollArea}>
      <div className={styles.layout} data-fullscreen={fullscreen ? "true" : "false"}>
        <div ref={articleRef} className={`${styles.article} relative`} data-testid={tid.docEditor}>
          <div className={styles.headerBlock}>
            <input
              type="text"
              value={title}
              disabled={saving}
              data-testid={tid.docTitleInput}
              aria-label={community_pages_doc_title_aria()}
              placeholder={community_pages_doc_title_placeholder()}
              onChange={(event) => onTitleChange(event.target.value)}
              onKeyDown={(event) => {
                if (isImeConfirming(event)) return
                if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                  event.preventDefault()
                  onSave()
                } else if (event.key === "Enter") {
                  event.preventDefault()
                  editor?.commands.focus("start")
                }
              }}
              className={styles.docTitleInput}
            />
            <p className={styles.byline}>
              {community_pages_doc_editor_hint_prefix()} <code>/</code> {community_pages_doc_editor_hint_suffix()}
            </p>
          </div>

          {editor && (
            <BubbleMenu editor={editor} className={styles.bubbleMenu}>
              {linkDraftOpen ? (
                <form
                  className="flex items-center gap-1 px-1"
                  onSubmit={(event) => {
                    event.preventDefault()
                    applyLink()
                  }}
                >
                  <input
                    type="url"
                    value={linkDraftUrl}
                    onChange={(event) => setLinkDraftUrl(event.target.value)}
                    placeholder="https://..."
                    autoFocus
                    className="alook-touch-input h-6 w-44 max-sm:min-h-11 pointer-coarse:min-h-11 rounded bg-background px-2 text-xs text-foreground outline-none ring-1 ring-border focus:ring-ring"
                  />
                  <button type="submit" className={styles.bubbleButton}>
                    {community_pages_doc_link_set()}
                  </button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label={community_pages_doc_format_bold_aria()}
                    data-active={editor.isActive("bold") ? "true" : "false"}
                    className={styles.bubbleButton}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => editor.chain().focus().toggleBold().run()}
                  >
                    B
                  </button>
                  <button
                    type="button"
                    aria-label={community_pages_doc_format_italic_aria()}
                    data-active={editor.isActive("italic") ? "true" : "false"}
                    className={`${styles.bubbleButton} italic`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => editor.chain().focus().toggleItalic().run()}
                  >
                    I
                  </button>
                  <button
                    type="button"
                    aria-label={community_pages_doc_format_strike_aria()}
                    data-active={editor.isActive("strike") ? "true" : "false"}
                    className={`${styles.bubbleButton} line-through`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => editor.chain().focus().toggleStrike().run()}
                  >
                    S
                  </button>
                  <button
                    type="button"
                    aria-label={community_pages_doc_format_code_aria()}
                    data-active={editor.isActive("code") ? "true" : "false"}
                    className={`${styles.bubbleButton} font-mono`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => editor.chain().focus().toggleCode().run()}
                  >
                    {"</>"}
                  </button>
                  <button
                    type="button"
                    aria-label={community_social_invite_link_tab()}
                    data-active={editor.isActive("link") ? "true" : "false"}
                    className={styles.bubbleButton}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const existing = editor.getAttributes("link").href
                      setLinkDraftUrl(typeof existing === "string" ? existing : "")
                      setLinkDraftOpen(true)
                    }}
                  >
                    {community_social_invite_link_tab()}
                  </button>
                </>
              )}
            </BubbleMenu>
          )}

          <div className={styles.prose}>
            <EditorContent editor={editor} />
          </div>

          {editor && slash && filteredSlash.length > 0 && (
            <div
              role="listbox"
              aria-label={community_pages_doc_insert_block_aria()}
              className={`${styles.slashMenu} absolute z-30`}
              style={{ top: slash.top, left: Math.min(slash.left, 240) }}
            >
              {filteredSlash.map((item, idx) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  data-selected={idx === slashIndex ? "true" : "false"}
                  className={styles.slashItem}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => executeSlashItem(editor, item, slash)}
                >
                  <span>{item.label}</span>
                  <span className={styles.slashHint}>{item.hint}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </ScrollArea>
  )
}
