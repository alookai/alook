"use client"

import { useRef, useState, type ReactNode } from "react"
import type { Element, ElementContent, Root } from "hast"
import type { Plugin } from "unified"
import { CodeBlockContainer, CodeBlockHeader } from "streamdown"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { Check, Copy, Maximize2 } from "@/components/icons/lucide"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import { hashBlockContent, useBlockVerticalOverflow, useCopyFeedback, usePersistedBlockExpanded } from "@/hooks/community/use-message-block-actions"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { buildCodeBlockQuote } from "@/lib/community/messages/message-selection-quote"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  useMessageBlockActions,
} from "./message-block-action-bar"
import { LazyCodeBlockSheet as CodeBlockSheet } from "../media/markdown-block-sheets-lazy"
import { useMessageMarkdownId } from "./message-markdown-blocks"

import { REDACTED, parts, RedactedBadge, useRedactedContext } from "./redacted-text"
import {
  hasEscapedPuaLiteral,
  hasPiiSentinel,
  piiSpanOriginalSlice,
  restorePiiSentinelsToOriginal,
  splitPiiSentinels,
  unescapeLiteralPua,
} from "./pii-sentinel"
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

function unescapeNodeText(node: Element | ElementContent): void {
  if (node.type === "text") {
    node.value = unescapeLiteralPua(node.value)
    return
  }
  if ("children" in node) {
    for (const child of node.children) unescapeNodeText(child)
  }
}

export const redactedSentinelContentPlugin: Plugin<[], Root> = () => (tree) => {
  function visit(parent: Root | Element) {
    const merged: Root["children"] = []
    for (const node of parent.children) {
      const previous = merged.at(-1)
      if (node.type === "text" && previous?.type === "text") previous.value += node.value
      else merged.push(node)
    }
    parent.children = merged.flatMap((node): ElementContent[] => {
      if (node.type === "text") {
        if (!hasPiiSentinel(node.value)) {
          return [{ type: "text", value: unescapeLiteralPua(node.value) }]
        }
        return splitPiiSentinels(node.value).map((segment): ElementContent => (
          segment.kind === "span"
            ? {
                type: "element",
                tagName: "redacted",
                properties: { dataPiiIdx: String(segment.index) },
                children: [],
              }
            : { type: "text", value: segment.value }
        ))
      }
      if (node.type === "element") {
        const classes = node.properties.className as string[] | undefined
        if (["math", "annotation", "redacted", "redactedcode"].includes(node.tagName)) return [node]
        if (node.tagName === "code" && classes?.some((name) => name === "language-mermaid" || name === "math-inline" || name === "math-display")) {
          if (!classes.includes("language-mermaid")) {
            const raw = codeText(node)
            if (hasPiiSentinel(raw) || hasEscapedPuaLiteral(raw)) {
              const replaced = splitPiiSentinels(raw)
                .map((segment) => (segment.kind === "span" ? "\\text{redacted}" : segment.value))
                .join("")
              node.children = [{ type: "text", value: replaced }]
            }
          }
          return [node]
        }
        if (node.tagName === "code") {
          const raw = codeText(node)
          if (hasPiiSentinel(raw)) {
            const language = classes?.find((name) => name.startsWith("language-"))?.slice(9) ?? ""
            node.tagName = "redactedcode"
            node.properties = {
              dataRedactedBlock: parent.type === "element" && parent.tagName === "pre" ? "1" : "0",
              dataLanguage: language,
              dataPiiMode: "1",
            }
          } else if (hasEscapedPuaLiteral(raw)) {
            unescapeNodeText(node)
          }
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

function renderSentinelRedactedSegments(
  raw: string,
  piiSpans: ReturnType<typeof useRedactedContext>["piiSpans"],
  originalText: string | undefined,
): ReactNode[] {
  return splitPiiSentinels(raw).map((segment, index) => (
    segment.kind === "span"
      ? (
          <RedactedBadge key={index} piiIdx={segment.index}>
            {piiSpanOriginalSlice(piiSpans, originalText, segment.index) ?? ""}
          </RedactedBadge>
        )
      : segment.value
  ))
}

function renderRedactedLines(
  text: string,
  piiMode: boolean,
  piiSpans: ReturnType<typeof useRedactedContext>["piiSpans"],
  originalText: string | undefined,
): ReactNode[] {
  const normalized = text.endsWith("\n") ? text.slice(0, -1) : text
  return normalized.split("\n").map((line) => {
    if (line.length === 0) return "\u200b"
    if (piiMode) {
      return renderSentinelRedactedSegments(line, piiSpans, originalText)
    }
    return parts(line).map((value, index) => (
      index % 2 ? <RedactedBadge key={index}>{value}</RedactedBadge> : value
    ))
  })
}

function RedactedCodeBlock({
  text,
  rawText,
  piiMode,
  language,
  content,
}: {
  text: string
  rawText: string
  piiMode: boolean
  language: string
  content: ReactNode
}) {
  const { piiSpans, originalText } = useRedactedContext()
  const messageId = useMessageMarkdownId()
  const { enabled: actionsEnabled, onQuoteBlock } = useMessageBlockActions()
  const shareMode = useIsShareImage()
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const storageKey = messageId ? `${messageId}:code:h${hashBlockContent(`${language}\0${text}`)}` : null
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()
  const hasActionHeader = actionsEnabled && !shareMode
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
      data-has-action-header={hasActionHeader ? "true" : undefined}
      className={hasActionHeader
        ? "group/block relative my-2 overflow-clip rounded-md border border-(--code-block-border,oklch(1_0_0/8%)) bg-(--code-block-bg,#24292e)"
        : "group/block relative my-2"}
    >
      <MessageBlockActionBar
        placement="header"
        tone="code"
        leading={language.trim() || "text"}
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

      <CodeBlockSheet
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        code={text}
        language={language}
        customLines={fullscreenOpen ? renderRedactedLines(rawText, piiMode, piiSpans, originalText) : undefined}
        redacted
      />
    </div>
  )
}

export function RedactedCode({ children, ...props }: Record<string, unknown> & { children?: ReactNode }) {
  const { piiSpans, originalText } = useRedactedContext()
  const rawText = String(children ?? "")
  const piiMode = props["data-pii-mode"] === "1"
  const restoredText = piiMode
    ? restorePiiSentinelsToOriginal(rawText, piiSpans, originalText)
    : rawText
  const content = piiMode
    ? renderSentinelRedactedSegments(rawText, piiSpans, originalText)
    : parts(rawText).map((value, index) => index % 2 ? <RedactedBadge key={index}>{value}</RedactedBadge> : value)
  if (props["data-redacted-block"] !== "1") {
    return <code data-streamdown="inline-code" className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm">{content}</code>
  }
  const language = String(props["data-language"] ?? "")
  return <RedactedCodeBlock text={restoredText} rawText={rawText} piiMode={piiMode} language={language} content={content} />
}
