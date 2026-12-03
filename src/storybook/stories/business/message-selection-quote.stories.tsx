import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { messagePreviewText } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { Composer } from "../../../web/src/components/community/messages/composer"
import {
  ConversationFooterShell,
  ConversationFooterSlotProvider,
} from "../../../web/src/components/community/messages/conversation-footer-shell"
import { MessageList } from "../../../web/src/components/community/messages/message-list"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import type { Msg, ReplyTarget } from "../../../web/src/lib/community/models/message"

const INITIAL_MESSAGES: Msg[] = [
  {
    id: "story-quote-1",
    type: "chat",
    seq: 1,
    authorId: "demo-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content:
      "We can ship the selection quote flow purely on the frontend by reusing `replyToId` and prepending a line-by-line Markdown blockquote on send.\n\nDesktop keeps a floating Quote pill above the selection, while mobile shows a compact centered Quote capsule pill above the Composer so it never collides with the native Copy callout.",
    createdAt: "2026-12-02T10:00:00.000Z",
  },
  {
    id: "story-quote-2",
    type: "chat",
    seq: 2,
    authorId: "demo-shelly",
    authorName: "Shelly",
    authorAvatar: "S",
    content:
      "Sounds clean. Highlight any single sentence or multi-line span in a bubble:\n- Cross-message drags stay ignored\n- Escape, scroll, or collapsing selection dismisses the desktop pill",
    createdAt: "2026-12-02T10:02:00.000Z",
  },
  {
    id: "story-quote-3",
    type: "chat",
    seq: 3,
    authorId: "demo-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content:
      "Try selecting part of Alli's message above, clicking Quote, checking the `replyingTo` preview bar, and sending a reply directly in this sandbox.",
    createdAt: "2026-12-02T10:04:00.000Z",
  },
]

function InteractiveSelectionQuoteWorkbench({
  mode,
}: {
  mode: "desktop" | "mobile"
}) {
  const hoverCapable = mode === "desktop"
  const [messages, setMessages] = useState<Msg[]>(INITIAL_MESSAGES)
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null)
  const [lastPayload, setLastPayload] = useState<{
    replyToId: string | null
    content: string
  } | null>(null)

  const handleQuote = (id: string, quotedText: string) => {
    const target = messages.find((item) => item.id === id)
    if (!target || target.failed) return
    setReplyTo({
      id: target.id,
      ...(target.authorId ? { authorId: target.authorId } : {}),
      authorName: target.authorName ?? "",
      text: messagePreviewText(target),
      quotedText,
    })
  }

  const handleReply = (id: string) => {
    const target = messages.find((item) => item.id === id)
    if (!target || target.failed) return
    setReplyTo({
      id: target.id,
      ...(target.authorId ? { authorId: target.authorId } : {}),
      authorName: target.authorName ?? "",
      text: messagePreviewText(target),
    })
  }

  return (
    <div
      className={
        mode === "mobile"
          ? "mx-auto flex h-170 w-97.5 max-w-full flex-col overflow-hidden rounded-2xl border border-border/70 bg-background shadow-(--e2)"
          : "mx-auto flex h-160 max-w-3xl flex-col overflow-hidden rounded-xl border border-border/70 bg-background shadow-(--e1)"
      }
    >
      <div className="flex items-center justify-between border-b border-border/60 bg-card px-4 py-2 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {mode === "desktop"
            ? "Desktop floating Quote pill (hoverCapable = true)"
            : "Mobile centered Quote pill (hoverCapable = false)"}
        </span>
        <span>Select text in any bubble to quote</span>
      </div>
      <ConversationFooterSlotProvider reserveAccessorySlot>
        <div className="flex min-h-0 flex-1 flex-col">
          <MessageList
            channelId={`story-selection-quote-${mode}`}
            channel="selection-quote"
            messages={messages}
            hoverCapable={hoverCapable}
            active
            viewerUserId="demo-gus"
            onOpenThread={() => {}}
            onQuote={handleQuote}
            onReply={handleReply}
          />
        </div>
        <ConversationFooterShell>
          <Composer
            channel="selection-quote"
            context="channel"
            members={[]}
            sendContract="accepted"
            replyingTo={replyTo ?? undefined}
            onCancelReply={() => setReplyTo(null)}
            onAcceptSend={(markdown) => {
              const nextSeq = messages.length + 1
              const activeReply = replyTo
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
          "Interactive selection-to-quote workbench backed by the real MessageList, Message, ConversationFooterShell, and Composer components. Select text inside any message bubble, click Quote, inspect the replyingTo preview, and send directly.",
      },
    },
  },
  decorators: [
    (Story) => (
      <Fixtures>
        <CommunityPreviewNavigation value={true}>
          <Story />
        </CommunityPreviewNavigation>
      </Fixtures>
    ),
  ],
} satisfies Meta<typeof InteractiveSelectionQuoteWorkbench>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopFloatingQuote: Story = {
  args: { mode: "desktop" },
}

export const MobileBottomDockedQuote: Story = {
  args: { mode: "mobile" },
}
