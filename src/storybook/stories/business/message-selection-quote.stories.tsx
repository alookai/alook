import { useCallback, useEffect, useRef, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, waitFor } from "storybook/test"
import { messagePreviewText } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { Composer, type ComposerHandle } from "@/components/community/messages/composer/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "@/components/community/messages/composer/conversation-footer-shell"
import { MessageList } from "@/components/community/messages/list/message-list"
import { MessagePaneNavigationProvider } from "@/components/community/messages/message-pane-navigation"
import {
  buildTextSelectionQuote,
  formatQuoteSourceRef,
  type BlockQuotePayload,
  type ComposerQuoteInput,
  type QuoteChipJumpTarget,
} from "@/lib/community/messages/message-selection-quote"
import type { Msg, ReplyTarget } from "@/lib/community/models/message"

const STORY_CHANNEL_ID = "demo-general"
const STORY_SERVER_HANDLE = "Studio#4012"
const STORY_CHANNEL_NAME = "general"

const HTML_PREVIEW_ATTACHMENT = {
  id: "story-html-preview-1",
  kind: "file" as const,
  name: "attachment.html",
  url: "/preview/attachment.html",
  size: "1 KB",
  contentType: "text/html",
}

const INITIAL_MESSAGES: Msg[] = [
  {
    id: "story-quote-1",
    type: "chat",
    seq: 1,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content: [
      "We can ship multi-quote and collapsible blockquote cards purely on the frontend using standard `>` Markdown with leading canonical Alook refs.",
      "",
      "Desktop floats the solid primary Quote pill above the selection; mobile places it below to stay clear of the OS selection menu.",
      "",
      "```ts",
      "export function resolveQuoteReplyTo(ids: readonly string[]): string | undefined {",
      "  const unique = new Set(ids.filter(Boolean))",
      "  return unique.size === 1 ? [...unique][0] : undefined",
      "}",
      "```",
      "",
      "```env",
      "API_TOKEN=[REDACTED_API_KEY]",
      "REGION=us-west-2",
      "```",
    ].join("\n"),
    createdAt: "2026-12-02T10:00:00.000Z",
  },
  {
    id: "story-quote-2",
    type: "chat",
    seq: 2,
    authorId: "demo-shelly",
    authorName: "Shelly",
    authorAvatar: "S",
    content: [
      "Here is the flow and rollout table across all 5 embedded block types:",
      "",
      "```mermaid",
      "flowchart LR",
      "  Select[Select text or click block Quote] --> Chip[Line-start quoteChip]",
      "  Chip --> Send[Serialize > ref + body]",
      "  Send --> Card[Collapsible blockquote card]",
      "```",
      "",
      "| Block type | Wire format | Chip icon |",
      "| --- | --- | --- |",
      "| Text selection | Canonical ref + quoted prose | Quote |",
      "| Code / Redacted | Fenced code block (redacted only) | Code2 |",
      "| Table / Mermaid | GFM table / mermaid fence | Table2 / GitBranch |",
      "| HTML preview | `[HTML preview: name]` | FileCode2 |",
    ].join("\n"),
    createdAt: "2026-12-02T10:02:00.000Z",
  },
  {
    id: "story-quote-3",
    type: "chat",
    seq: 3,
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: [
      "> /Studio#4012/general#1",
      "> We can ship multi-quote and collapsible blockquote cards purely on the frontend using standard `>` Markdown with leading canonical Alook refs.",
      "",
      "Clean wire format — bots read the canonical ref and humans can click the quote card directly to jump straight to #1.",
      "",
      "> /Studio#4012/general#2",
      "> Line 1: Long quoted passages collapse cleanly after two lines so multi-quote replies stay compact.",
      "> Line 2: Bottom fade signals there is more content below without adding heavy visual chrome.",
      "> Line 3: Hovering or focusing reveals the top-right action bar to expand or collapse in place.",
      "> Line 4: ShareCard automatically renders every blockquote expanded so screenshots never truncate.",
      "> Line 5: Clicking the quote card jumps directly to the original message in this conversation.",
      "",
      "Agreed on the 2-line resting height — try clicking any quote card, selecting text, or quoting an embedded block.",
    ].join("\n"),
    createdAt: "2026-12-02T10:04:00.000Z",
  },
  {
    id: "story-quote-4",
    type: "chat",
    seq: 4,
    authorId: "demo-shelly",
    authorName: "Shelly",
    authorAvatar: "S",
    content:
      'Inline quote pills stay right inside a sentence: compare [[> /Studio#4012/general#1 "We can ship multi-quote and collapsible blockquote cards purely on the frontend using standard `>` Markdown with leading canonical Alook refs."]] with [[> /Studio#4012/general#2 "flow and rollout table across all 5 embedded block types"]] — hover either pill for the full quote or click to jump.',
    createdAt: "2026-12-02T10:06:00.000Z",
  },
  {
    id: "story-quote-5",
    type: "chat",
    seq: 5,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content: "Embedded HTML preview ready for block-level quoting:\n\n[alook-html-preview](story-html-preview-1)",
    attachments: [HTML_PREVIEW_ATTACHMENT],
    createdAt: "2026-12-02T10:08:00.000Z",
  },
]

const SEEDED_COMPOSER_QUOTES: Array<{ prefix?: string; quote: ComposerQuoteInput; suffix: string }> = [
  {
    prefix: "Compare ",
    quote: {
      messageId: "story-quote-1",
      sourceRef: "/Studio#4012/general#1",
      sourceSeq: 1,
      sourceChannelId: STORY_CHANNEL_ID,
      kind: "text",
      preview: "We can ship multi-quote and collapsible blockquote cards purely on the frontend",
      quotedText: "We can ship multi-quote and collapsible blockquote cards purely on the frontend",
    },
    suffix: "with ",
  },
  {
    quote: {
      messageId: "story-quote-2",
      sourceRef: "/Studio#4012/general#2",
      sourceSeq: 2,
      sourceChannelId: STORY_CHANNEL_ID,
      kind: "text",
      preview: "flow and rollout table across all 5 embedded block types",
      quotedText: "flow and rollout table across all 5 embedded block types",
    },
    suffix: "before shipping.",
  },
  {
    quote: {
      messageId: "story-quote-1",
      sourceRef: "/Studio#4012/general#1",
      sourceSeq: 1,
      sourceChannelId: STORY_CHANNEL_ID,
      kind: "code",
      preview: "ts · export function resolveQuoteReplyTo(ids: readonly string[])",
      quotedText: [
        "```ts",
        "export function resolveQuoteReplyTo(ids: readonly string[]): string | undefined {",
        "  const unique = new Set(ids.filter(Boolean))",
        "  return unique.size === 1 ? [...unique][0] : undefined",
        "}",
        "```",
      ].join("\n"),
    },
    suffix: "Rich block quotes still render as Markdown blockquote cards.",
  },
]

function InteractiveSelectionQuoteWorkbench({
  mode,
  seedComposerChips = false,
}: {
  mode: "desktop" | "mobile"
  seedComposerChips?: boolean
}) {
  const hoverCapable = mode === "desktop"
  const composerRef = useRef<ComposerHandle>(null)
  const seededRef = useRef(false)
  const [messages, setMessages] = useState<Msg[]>(INITIAL_MESSAGES)
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null)
  const [scrollTargetId, setScrollTargetId] = useState<string | null>(null)
  const [jumpNotice, setJumpNotice] = useState<string | null>(null)
  const [lastPayload, setLastPayload] = useState<{
    replyToId: string | null
    content: string
  } | null>(null)

  useEffect(() => {
    if (!seedComposerChips || seededRef.current) return
    const timer = setTimeout(() => {
      const handle = composerRef.current
      if (!handle || seededRef.current) return
      seededRef.current = true
      for (const item of SEEDED_COMPOSER_QUOTES) {
        if (item.prefix) handle.insertTextAtCaret(item.prefix)
        handle.insertQuote(item.quote)
        handle.insertTextAtCaret(item.suffix)
      }
    }, 60)
    return () => clearTimeout(timer)
  }, [seedComposerChips])

  const jumpToSeq = useCallback((seq: number) => {
    const target = messages.find((item) => item.seq === seq)
    if (!target) {
      setJumpNotice(`Message #${seq} not in loaded feed`)
      return
    }
    setScrollTargetId(target.id)
    setJumpNotice(`Jumped to #${seq} (${target.authorName})`)
  }, [messages])

  const handleJumpToQuote = useCallback((target: QuoteChipJumpTarget) => {
    if (target.sourceSeq !== null) {
      jumpToSeq(target.sourceSeq)
      return
    }
    if (target.messageId) {
      const msg = messages.find((item) => item.id === target.messageId)
      if (msg) {
        setScrollTargetId(msg.id)
        setJumpNotice(`Jumped to ${msg.seq ? `#${msg.seq}` : msg.id} (${msg.authorName})`)
      }
    }
  }, [jumpToSeq, messages])

  const handleQuote = useCallback((id: string, quotedText: string) => {
    const target = messages.find((item) => item.id === id)
    if (!target || target.failed) return
    const sourceRef = formatQuoteSourceRef({
      kind: "channel",
      serverHandle: STORY_SERVER_HANDLE,
      channelName: STORY_CHANNEL_NAME,
      seq: target.seq,
    })
    const quote = buildTextSelectionQuote(target.id, quotedText, undefined, {
      sourceRef,
      sourceSeq: target.seq ?? null,
      sourceChannelId: STORY_CHANNEL_ID,
    })
    if (quote) composerRef.current?.insertQuote(quote)
  }, [messages])

  const handleQuoteBlock = useCallback((id: string, block: BlockQuotePayload) => {
    const target = messages.find((item) => item.id === id)
    if (!target || target.failed) return
    const sourceRef = formatQuoteSourceRef({
      kind: "channel",
      serverHandle: STORY_SERVER_HANDLE,
      channelName: STORY_CHANNEL_NAME,
      seq: target.seq,
    })
    composerRef.current?.insertQuote({
      messageId: target.id,
      kind: block.kind,
      preview: block.preview,
      quotedText: block.quotedText,
      ...(sourceRef ? { sourceRef } : {}),
      ...(typeof target.seq === "number" && target.seq >= 1 ? { sourceSeq: target.seq } : {}),
      sourceChannelId: STORY_CHANNEL_ID,
    })
  }, [messages])

  const handleReply = useCallback((id: string) => {
    const target = messages.find((item) => item.id === id)
    if (!target || target.failed) return
    setReplyTo({
      id: target.id,
      ...(target.authorId ? { authorId: target.authorId } : {}),
      authorName: target.authorName ?? "",
      text: messagePreviewText(target),
    })
  }, [messages])

  return (
    <MessagePaneNavigationProvider channelId={STORY_CHANNEL_ID} jumpToSeq={jumpToSeq}>
      <div
        className={
          mode === "mobile"
            ? "mx-auto flex h-175 w-97.5 max-w-full flex-col overflow-hidden rounded-2xl border border-border/70 bg-background shadow-(--e2)"
            : "mx-auto flex h-185 max-w-3xl flex-col overflow-hidden rounded-xl border border-border/70 bg-background shadow-(--e1)"
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-card px-4 py-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">
            {mode === "desktop"
              ? "Multi-Quote & Blockquote Card Workbench (Desktop)"
              : "Multi-Quote & Blockquote Card Workbench (Mobile)"}
          </span>
          <span data-slot="story-jump-status">
            {jumpNotice ?? "Select text, click Quote on any block, or click quote cards / chips to jump"}
          </span>
        </div>
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <MessageList
              channelId={STORY_CHANNEL_ID}
              channel={STORY_CHANNEL_NAME}
              messages={messages}
              hoverCapable={hoverCapable}
              active
              viewerUserId="demo-gus"
              scrollToMessageId={scrollTargetId}
              onScrollTargetConsumed={(consumedId) => {
                setScrollTargetId((current) => (current === consumedId ? null : current))
              }}
              onOpenThread={() => {}}
              onQuote={handleQuote}
              onQuoteBlock={handleQuoteBlock}
              onReply={handleReply}
            />
          </div>
          <ConversationFooterShell>
            <Composer
              ref={composerRef}
              channel={STORY_CHANNEL_NAME}
              context="channel"
              members={[]}
              sendContract="accepted"
              onJumpToQuote={handleJumpToQuote}
              replyingTo={replyTo ?? undefined}
              onCancelReply={() => setReplyTo(null)}
              onAcceptSend={(markdown, _attachments, _mentionType, meta) => {
                const nextSeq = messages.length + 1
                const inferredTarget = !replyTo && meta?.inferredReplyToId
                  ? messages.find((item) => item.id === meta.inferredReplyToId)
                  : undefined
                const activeReply = replyTo ?? (inferredTarget
                  ? {
                      id: inferredTarget.id,
                      ...(inferredTarget.authorId ? { authorId: inferredTarget.authorId } : {}),
                      authorName: inferredTarget.authorName ?? "",
                      text: messagePreviewText(inferredTarget),
                    }
                  : null)
                setMessages((current) => [
                  ...current,
                  {
                    id: `story-sent-${nextSeq}`,
                    type: "chat",
                    seq: nextSeq,
                    authorId: "demo-gus",
                    authorName: "Gus",
                    authorAvatar: "G",
                    content: markdown,
                    createdAt: new Date().toISOString(),
                    ...(activeReply
                      ? {
                          replyTo: {
                            id: activeReply.id,
                            authorId: activeReply.authorId,
                            authorName: activeReply.authorName,
                            text: activeReply.text,
                          },
                        }
                      : {}),
                  },
                ])
                setLastPayload({
                  replyToId: activeReply?.id ?? null,
                  content: markdown,
                })
                setReplyTo(null)
                return true
              }}
            />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
        {lastPayload && (
          <div className="border-t border-border/60 bg-muted/50 px-4 py-2 font-mono text-xs text-muted-foreground">
            Sent replyToId={lastPayload.replyToId ?? "null"} · {JSON.stringify(lastPayload.content)}
          </div>
        )}
      </div>
    </MessagePaneNavigationProvider>
  )
}

const meta = {
  title: "Web/Business/Message selection quote",
  component: InteractiveSelectionQuoteWorkbench,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "padded",
    docs: {
      description: {
        component:
          "Interactive multi-quote and collapsible blockquote card workbench backed by real MessageList, MessageBody, MessagePaneNavigationProvider, and Composer components. Select text or click Quote on any of the 5 embedded blocks (Code, Redacted, Mermaid, Table, HTML Preview), type directly after line-start quoteChips, click quote cards or chips to jump, expand/collapse long quotes via MessageBlockActionBar, and send.",
      },
    },
  },
  decorators: [
    (Story) => (
      <AccountFixtures>
        <Story />
      </AccountFixtures>
    ),
  ],
} satisfies Meta<typeof InteractiveSelectionQuoteWorkbench>

export default meta
type Story = StoryObj<typeof meta>

async function selectDemoQuotePhrase(
  canvasElement: HTMLElement,
  expectedPlacement: "above" | "below",
) {
  const targetPhrase = "Clean wire format"
  const { body, textNode } = await waitFor(() => {
    const body = canvasElement.querySelector<HTMLElement>('[data-msg-id="story-quote-3"] [data-community-message-body]')
    if (!body) throw new Error("Waiting for story-quote-3 message body")
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
    let current = walker.nextNode()
    while (current) {
      if (current.textContent?.includes(targetPhrase)) return { body, textNode: current as Text }
      current = walker.nextNode()
    }
    throw new Error("Waiting for quotable phrase text node")
  })
  // Wait for webfonts and MessageList's initial scroll-to-bottom layout pass to
  // settle so late reflow scroll events do not dismiss the selection pill.
  await document.fonts?.ready
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve())
    })
  })
  body.scrollIntoView({ block: "center" })
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve())
    })
  })
  const applySelection = () => {
    const start = textNode.textContent!.indexOf(targetPhrase)
    const range = document.createRange()
    range.setStart(textNode, start)
    range.setEnd(textNode, start + targetPhrase.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    document.dispatchEvent(new Event("selectionchange"))
  }

  applySelection()

  await waitFor(async () => {
    let pill = document.body.querySelector<HTMLElement>(
      '[data-testid="community-message-selection-quote-pill"]',
    )
    if (!pill) {
      applySelection()
      pill = document.body.querySelector<HTMLElement>(
        '[data-testid="community-message-selection-quote-pill"]',
      )
    }
    await expect(pill).not.toBeNull()
    await expect(pill).toHaveAttribute("data-placement", expectedPlacement)
  })
}

export const DesktopFloatingQuote: Story = {
  args: { mode: "desktop" },
  play: async ({ canvasElement }) => {
    await selectDemoQuotePhrase(canvasElement, "above")
  },
}

export const MultiQuoteComposerShowcase: Story = {
  args: { mode: "desktop", seedComposerChips: true },
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(
        canvasElement.querySelectorAll('[data-slot="composer-quote-chip"]').length,
      ).toBe(SEEDED_COMPOSER_QUOTES.length)
      await expect(
        canvasElement.querySelectorAll('[data-slot="inline-quote-pill"]').length,
      ).toBe(2)
    })
    await document.fonts?.ready
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => resolve())
      })
    })
  },
}

export const MobileFloatingQuote: Story = {
  args: { mode: "mobile" },
  play: async ({ canvasElement }) => {
    await selectDemoQuotePhrase(canvasElement, "below")
  },
}
