"use client"

import { useRef, useState, type ReactNode } from "react"
import type { Element, ElementContent, Root } from "hast"
import type { Plugin } from "unified"
import { CodeBlockContainer, CodeBlockHeader } from "streamdown"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { Check, Copy, Maximize2 } from "@/components/icons/lucide"
import {
  ScrollArea,
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { hashBlockContent, useBlockVerticalOverflow, useCopyFeedback, usePersistedBlockExpanded } from "@/hooks/community/use-message-block-actions"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { buildCodeBlockQuote } from "@/lib/community/message-selection-quote"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  useMessageBlockActions,
} from "./message-block-action-bar"
import { MessageBlockFullscreenModal } from "./message-block-fullscreen-modal"
import { useMessageMarkdownId } from "./message-markdown-blocks"

import { REDACTED, parts, RedactedBadge } from "./redacted-text"
export { RedactedBadge } from "./redacted-text"

function codeText(node: Element | ElementContent): string {
  return node.type === "text" ? node.value : "children" in node ? node.children.map(codeText).join("") : ""
}

export const redactedContentPlugin: Plugin<[], Root> = () => (tree) => {
  function visit(parent: Root | Element) {
    const merged: Root["children"] = []
    for (const node of parent.children) {
      const previous = merged.at(-1)
      if (node.type === "text" && previous?.type === "text") previous.value += node.value
      else merged.push(node)
    }
    parent.children = merged.flatMap((node): ElementContent[] => {
      if (node.type === "text") {
        return parts(node.value).map((value, index) => index % 2 ? {
          type: "element", tagName: "redacted", properties: {}, children: [{ type: "text", value }],
        } : { type: "text", value })
      }
      if (node.type === "element") {
        const classes = node.properties.className as string[] | undefined
        if (["math", "annotation", "redacted", "redactedcode"].includes(node.tagName)) return [node]
        if (node.tagName === "code" && classes?.some((name) => name === "language-mermaid" || name === "math-inline" || name === "math-display")) {
          if (!classes.includes("language-mermaid")) {
            node.children = [{ type: "text", value: codeText(node).replace(REDACTED, (value) => `\\text{${value.replaceAll("_", "\\_")}}`) }]
          }
          return [node]
        }
        if (node.tagName === "code" && parts(codeText(node)).length > 1) {
          const language = (node.properties.className as string[] | undefined)?.find((name) => name.startsWith("language-"))?.slice(9) ?? ""
          node.tagName = "redactedcode"
          node.properties = { dataRedactedBlock: parent.type === "element" && parent.tagName === "pre" ? "1" : "0", dataLanguage: language }
        } else {
          visit(node)
        }
        return [node]
      }
      return node.type === "comment" ? [node] : []
    })
  }
  visit(tree)
}

function RedactedCodeBlock({
  text,
  language,
  content,
}: {
  text: string
  language: string
  content: ReactNode
}) {
  const messageId = useMessageMarkdownId()
  const { onQuoteBlock } = useMessageBlockActions()
  const shareMode = useIsShareImage()
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const storageKey = messageId ? `${messageId}:code:h${hashBlockContent(`${language}\0${text}`)}` : null
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()
  const hasOverflow = useBlockVerticalOverflow(
    wrapperRef,
    effectiveExpanded,
    '[data-streamdown="code-block-body"]',
    `${language}\0${text}`,
  )

  return (
    <div
      ref={wrapperRef}
      data-message-block-wrapper="code"
      data-expanded={effectiveExpanded ? "true" : undefined}
      className="group/block relative my-2"
    >
      <MessageBlockActionBar
        ariaLabel="Code block actions"
        data-streamdown="code-block-actions"
        visible={copied}
      >
        {onQuoteBlock && (
          <MessageBlockActionButton
            label="Quote block"
            onClick={() => {
              const payload = buildCodeBlockQuote(text, language)
              if (payload) onQuoteBlock(payload)
            }}
          >
            <Quote />
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={copied ? "Copied" : "Copy code"}
          data-streamdown="code-block-copy-button"
          onClick={() => void copyText(text)}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {(hasOverflow || expanded) && (
          <MessageBlockActionButton
            label={expanded ? "Collapse code" : "Expand code"}
            pressed={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label="View fullscreen"
          onClick={() => setFullscreenOpen(true)}
        >
          <Maximize2 />
        </MessageBlockActionButton>
      </MessageBlockActionBar>

      <CodeBlockContainer
        language={language}
        style={{ contentVisibility: "visible", containIntrinsicSize: "none" }}
      >
        <CodeBlockHeader language={language} />
        <ScrollAreaRoot>
          <ScrollAreaViewport
            data-streamdown="code-block-body"
            tabIndex={0}
            className="overflow-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ScrollAreaContent className={shareMode ? "w-full min-w-0" : "w-max min-w-full"}>
              <pre><code>{content}</code></pre>
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar
            orientation="vertical"
            thumbClassName="bg-(--code-block-fg,#e1e4e8)/22 hover:bg-(--code-block-fg,#e1e4e8)/38 active:bg-(--code-block-fg,#e1e4e8)/50"
          />
          <ScrollBar
            orientation="horizontal"
            thumbClassName="bg-(--code-block-fg,#e1e4e8)/22 hover:bg-(--code-block-fg,#e1e4e8)/38 active:bg-(--code-block-fg,#e1e4e8)/50"
          />
        </ScrollAreaRoot>
      </CodeBlockContainer>

      <MessageBlockFullscreenModal
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        title={language ? `${language} code` : "Code block"}
        blockKind="code"
      >
        <ScrollArea
          orientation="both"
          className="size-full min-h-0 flex-1"
          viewportProps={{
            onClick: (event) => {
              if (!(event.target instanceof Element && event.target.closest("pre"))) {
                setFullscreenOpen(false)
              }
            },
          }}
          contentClassName="p-6 pt-14"
        >
          <pre className="w-max min-w-full rounded-lg bg-(--code-block-bg,#24292e) p-4 font-mono text-sm text-(--code-block-fg,#e1e4e8) shadow-sm">
            <code>{content}</code>
          </pre>
        </ScrollArea>
      </MessageBlockFullscreenModal>
    </div>
  )
}

export function RedactedCode({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) {
  const text = String(children ?? "")
  const content = parts(text).map((value, index) => index % 2 ? <RedactedBadge key={index}>{value}</RedactedBadge> : value)
  if (props["data-redacted-block"] !== "1") {
    return <code data-streamdown="inline-code" className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">{content}</code>
  }
  const language = String(props["data-language"] ?? "")
  return <RedactedCodeBlock text={text} language={language} content={content} />
}
