import { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { messagePreviewText, type MentionType } from "@alook/shared"
import { detectChatMentionType } from "@alook/shared/chat-markdown"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ShareImageRenderContext } from "@/components/remote-image/share-image-context"
import type { FileAttachment, Msg, ReplyTarget, SendAttachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import {
  buildTextSelectionQuote,
  CANONICAL_TEXT_ATTR,
  formatQuoteSourceRef,
  resolveMessageSelectionQuote,
  SELECTION_QUOTE_ATTR,
  serializeSelectionRange,
  type BlockQuotePayload,
  type QuotableMessageSnapshot,
  type QuoteChipJumpTarget,
} from "@/lib/community/messages/message-selection-quote"
import { ChannelPill, InlineQuotePill, MentionPill, ServerPill } from "./markdown/inline-marks"
import { MessageBody } from "./markdown/message-body"
import { MessagePaneNavigationProvider } from "./message-pane-navigation"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "./composer/conversation-footer-shell"
import { MessageList } from "./list/message-list"
import { Composer, type ComposerHandle } from "./composer/composer"

vi.mock("@/lib/theme/embed-theme", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/theme/embed-theme")>()
  return {
    ...actual,
    readComputedEmbedTheme: (_host: Element, dark: boolean) => ({
      themeId: "default" as const,
      scheme: dark ? ("dark" as const) : ("light" as const),
      dark,
      variables: {},
    }),
  }
})

const MESSAGES: Msg[] = [
  {
    id: "m1",
    type: "chat",
    seq: 1,
    authorId: "u-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content: "First message with @everyone and a sharp detail to quote.",
    createdAt: "2026-12-02T10:00:00.000Z",
  },
  {
    id: "m2",
    type: "chat",
    seq: 2,
    authorId: "u-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "Second message line one\nSecond message line two",
    createdAt: "2026-12-02T10:01:00.000Z",
  },
  {
    id: "m-failed",
    type: "chat",
    authorId: "u-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "Failed unsent message text",
    createdAt: "2026-12-02T10:02:00.000Z",
    failed: true,
    clientNonce: "nonce-failed",
  },
]

function selectTextRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
  rect = { top: 220, left: 160, right: 320, bottom: 240, width: 160, height: 20 },
) {
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  range.getBoundingClientRect = () => ({
    ...rect,
    x: rect.left,
    y: rect.top,
    toJSON: () => rect,
  })
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  return range
}

function allTextNodes(root: Element): Text[] {
  const nodes: Text[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    nodes.push(current as Text)
    current = walker.nextNode()
  }
  return nodes
}

function firstTextNode(root: Element): Text {
  const node = allTextNodes(root)[0]
  if (!node) throw new Error("Expected a text node inside element")
  return node
}

function QuoteConversationHarness({
  hoverCapable,
  messages = MESSAGES,
  onSendCapture,
  onJumpToQuote,
}: {
  hoverCapable: boolean
  messages?: Msg[]
  onSendCapture: (payload: {
    markdown: string
    replyToId: string | undefined
    mentionType: MentionType | undefined
    attachments: SendAttachment[] | undefined
  }) => void
  onJumpToQuote?: (target: QuoteChipJumpTarget) => void
}) {
  const composerRef = useRef<ComposerHandle>(null)
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null)

  const handleQuote = (id: string, quotedText: string) => {
    const message = messages.find((item) => item.id === id)
    if (!message || message.failed) return
    const sourceRef = formatQuoteSourceRef({
      kind: "channel",
      serverHandle: "Alook#5620",
      channelName: "general",
      seq: message.seq,
    })
    const quote = buildTextSelectionQuote(message.id, quotedText, undefined, {
      sourceRef,
      sourceSeq: message.seq ?? null,
      sourceChannelId: "ch-quote",
    })
    if (quote) composerRef.current?.insertQuote(quote)
  }

  const handleQuoteBlock = (id: string, block: BlockQuotePayload) => {
    const message = messages.find((item) => item.id === id)
    if (!message || message.failed) return
    const sourceRef = formatQuoteSourceRef({
      kind: "channel",
      serverHandle: "Alook#5620",
      channelName: "general",
      seq: message.seq,
    })
    composerRef.current?.insertQuote({
      messageId: message.id,
      kind: block.kind,
      preview: block.preview,
      quotedText: block.quotedText,
      ...(sourceRef ? { sourceRef } : {}),
      ...(typeof message.seq === "number" && message.seq >= 1 ? { sourceSeq: message.seq } : {}),
      sourceChannelId: "ch-quote",
    })
  }

  return (
    <div className="flex h-150 flex-col">
      <ConversationFooterSlotProvider reserveAccessorySlot>
        <div className="flex min-h-0 flex-1 flex-col">
          <MessageList
            channelId="ch-quote"
            channel="general"
            messages={messages}
            hoverCapable={hoverCapable}
            active
            onOpenThread={() => {}}
            onQuote={handleQuote}
            onQuoteBlock={handleQuoteBlock}
            onReply={(id) => {
              const message = messages.find((item) => item.id === id)
              if (!message) return
              setReplyTo({
                id: message.id,
                authorName: message.authorName ?? "",
                text: messagePreviewText(message),
              })
            }}
          />
        </div>
        <ConversationFooterShell>
          <Composer
            ref={composerRef}
            channel="general"
            context="channel"
            members={[]}
            sendContract="accepted"
            onJumpToQuote={onJumpToQuote}
            replyingTo={replyTo ?? undefined}
            onCancelReply={() => setReplyTo(null)}
            onAcceptSend={(markdown, attachments, mentionType, meta) => {
              onSendCapture({
                markdown,
                replyToId: replyTo?.id ?? meta?.inferredReplyToId,
                mentionType,
                attachments,
              })
              setReplyTo(null)
              return true
            }}
          />
        </ConversationFooterShell>
      </ConversationFooterSlotProvider>
    </div>
  )
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const zeroRect = {
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect
  if (typeof Range !== "undefined" && !Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as DOMRectList
  }
  if (typeof Range !== "undefined" && !Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => zeroRect
  }
  if (typeof Text !== "undefined" && !("getClientRects" in Text.prototype)) {
    Object.defineProperty(Text.prototype, "getClientRects", {
      configurable: true,
      value: () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }),
    })
  }
  if (typeof Text !== "undefined" && !("getBoundingClientRect" in Text.prototype)) {
    Object.defineProperty(Text.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => zeroRect,
    })
  }
})

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("resolveMessageSelectionQuote DOM guards", () => {
  it("skips cross-message, failed, read-only, and toolbar selections", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div data-msg-id="m1">
        <div data-message-controls=""><button>Reply</button></div>
        <div data-community-message-body="">Hello world from message one</div>
      </div>
      <div data-msg-id="m2">
        <div data-community-message-body="">Second message content</div>
      </div>
      <div data-msg-id="m-ro" data-msg-read-only="true">
        <div data-community-message-body="">Read only body</div>
      </div>
      <div data-msg-id="m-fail" data-msg-failed="true">
        <div data-community-message-body="">Failed body</div>
      </div>
    `
    document.body.appendChild(container)
    const map: Record<string, QuotableMessageSnapshot> = {
      m1: { id: "m1", authorName: "Alli", text: "Hello world from message one" },
      m2: { id: "m2", authorName: "Gus", text: "Second message content" },
      "m-ro": { id: "m-ro", authorName: "Alli", text: "Read only body" },
      "m-fail": { id: "m-fail", authorName: "Gus", text: "Failed body", failed: true },
    }
    const resolveMessage = (id: string) => map[id] ?? null

    try {
      const m1Body = container.querySelector('[data-msg-id="m1"] [data-community-message-body]')!
      const m2Body = container.querySelector('[data-msg-id="m2"] [data-community-message-body]')!
      const roBody = container.querySelector('[data-msg-id="m-ro"] [data-community-message-body]')!
      const failBody = container.querySelector('[data-msg-id="m-fail"] [data-community-message-body]')!
      const toolbarBtn = container.querySelector('[data-message-controls] button')!

      // Valid single-message selection
      selectTextRange(firstTextNode(m1Body), 0, firstTextNode(m1Body), 11)
      expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })).toMatchObject({
        messageId: "m1",
        authorName: "Alli",
        quotedText: "Hello world",
      })

      // Cross-message selection -> null
      selectTextRange(firstTextNode(m1Body), 0, firstTextNode(m2Body), 6)
      expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })).toBeNull()

      // Read-only message -> null
      selectTextRange(firstTextNode(roBody), 0, firstTextNode(roBody), 9)
      expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })).toBeNull()

      // Failed message -> null
      selectTextRange(firstTextNode(failBody), 0, firstTextNode(failBody), 6)
      expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })).toBeNull()

      // Toolbar selection -> null
      selectTextRange(firstTextNode(toolbarBtn), 0, firstTextNode(toolbarBtn), 5)
      expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })).toBeNull()
    } finally {
      container.remove()
    }
  })

  it("serializes ChannelPill, ServerPill, and MentionPill to canonical inline text without bogus newlines while preserving partial selections", () => {
    const view = render(
      <div data-testid="pill-quote-root">
        <div data-msg-id="m-pills">
          <div data-community-message-body="">
            <p>
              Check{" "}
              <ChannelPill
                state="ready"
                serverPrefix="Alook"
                seqSuffix={18}
                canonicalText="/Alook#5620/fix/#259#18"
                onClick={() => {}}
              >
                Archived post
              </ChannelPill>{" "}
              on{" "}
              <ServerPill canonicalText="/Alook#5620" onClick={() => {}}>
                Alook
              </ServerPill>{" "}
              with{" "}
              <MentionPill canonicalText="@Alli#0042" onClick={() => {}}>
                @Alli
              </MentionPill>{" "}
              and{" "}
              <ChannelPill
                muted
                showIcon={false}
                state="loading"
                statusLabel="Loading link…"
                canonicalText="/Alook#5620/general"
              >
                /Alook#5620/general
              </ChannelPill>{" "}
              today.
            </p>
          </div>
        </div>
      </div>,
    )

    const container = view.getByTestId("pill-quote-root")
    const body = container.querySelector("[data-community-message-body]")!
    const resolveMessage = (id: string): QuotableMessageSnapshot | null =>
      id === "m-pills"
        ? { id: "m-pills", authorName: "Gus", text: "Check /Alook#5620/fix/#259#18" }
        : null

    const nodes = allTextNodes(body)
    const first = nodes[0]!
    const last = nodes[nodes.length - 1]!

    // Full sentence across all pills emits canonical inline text with zero bogus newlines
    selectTextRange(first, 0, last, last.length)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "Check /Alook#5620/fix/#259#18 on /Alook#5620 with @Alli#0042 and /Alook#5620/general today.",
    )

    // Partial outer text spanning pills keeps exact outer slices and canonical pills
    selectTextRange(first, 2, last, 3)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "eck /Alook#5620/fix/#259#18 on /Alook#5620 with @Alli#0042 and /Alook#5620/general tod",
    )

    // Selecting a full MentionPill alone emits its canonical @name#tag text
    const mentionEl = body.querySelector<HTMLElement>(`[${CANONICAL_TEXT_ATTR}="@Alli#0042"]`)!
    const mentionText = firstTextNode(mentionEl)
    selectTextRange(mentionText, 0, mentionText, mentionText.length)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "@Alli#0042",
    )

    // Selecting a strict partial substring inside a single MentionPill preserves partial text
    selectTextRange(mentionText, 1, mentionText, 4)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "All",
    )

    // Selecting a full multi-span ChannelPill alone emits its canonical ref
    const channelEl = body.querySelector<HTMLElement>(`[${CANONICAL_TEXT_ATTR}="/Alook#5620/fix/#259#18"]`)!
    const channelNodes = allTextNodes(channelEl)
    selectTextRange(channelNodes[0]!, 0, channelNodes[channelNodes.length - 1]!, channelNodes[channelNodes.length - 1]!.length)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "/Alook#5620/fix/#259#18",
    )

    // Boundary range starting at the very end of a pill does not leak that pill's canonical text
    const serverEl = body.querySelector<HTMLElement>(`[${CANONICAL_TEXT_ATTR}="/Alook#5620"]`)!
    const serverText = firstTextNode(serverEl)
    selectTextRange(serverText, serverText.length, mentionText, mentionText.length)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "with @Alli#0042",
    )

    // Boundary range starting mid-pill emits only the selected slice of that boundary pill
    selectTextRange(mentionText, 2, last, last.length)
    expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
      "lli and /Alook#5620/general today.",
    )
  })

  it("preserves real breaks across paragraphs, <br>, lists, tables, and code blocks while skipping excluded action bars", () => {
    const container = document.createElement("div")
    container.innerHTML = `
      <div data-msg-id="m-blocks">
        <div data-community-message-body="">
          <p>Para one<br>line two with <button data-canonical-text="/Alook#5620/general"><span>general</span></button></p>
          <p>Para two</p>
          <ul>
            <li>First item</li>
            <li>Second item</li>
          </ul>
          <div data-streamdown="code-block">
            <div data-slot="message-block-action-bar"><button>Copy</button><button>Quote</button></div>
            <div data-streamdown="code-block-body"><pre><code><span class="block"><span>const a = 1</span></span><span class="block">\n</span><span class="block"><span>const b = 2</span></span></code></pre></div>
          </div>
          <table>
            <thead><tr><th>Col A</th><th>Col B</th></tr></thead>
            <tbody><tr><td>Val 1</td><td>Val 2</td></tr></tbody>
          </table>
        </div>
      </div>
    `
    document.body.appendChild(container)
    const resolveMessage = (id: string): QuotableMessageSnapshot | null =>
      id === "m-blocks" ? { id: "m-blocks", authorName: "Alli", text: "Para one" } : null

    try {
      const body = container.querySelector("[data-community-message-body]")!
      const nodes = allTextNodes(body)
      const first = nodes.find((n) => n.nodeValue === "Para one")!
      const last = nodes.find((n) => n.nodeValue === "Val 2")!

      selectTextRange(first, 0, last, last.length)
      expect(resolveMessageSelectionQuote({ selection: window.getSelection(), container, resolveMessage })?.quotedText).toBe(
        [
          "Para one",
          "line two with /Alook#5620/general",
          "",
          "Para two",
          "",
          "First item",
          "Second item",
          "",
          "const a = 1",
          "",
          "const b = 2",
          "",
          "Col A\tCol B",
          "Val 1\tVal 2",
        ].join("\n"),
      )

      // Partial selection strictly inside a Streamdown code block preserves block-span line breaks
      const codeA = nodes.find((n) => n.nodeValue === "const a = 1")!
      const codeB = nodes.find((n) => n.nodeValue === "const b = 2")!
      const codeRange = document.createRange()
      codeRange.setStart(codeA, 6)
      codeRange.setEnd(codeB, 7)
      expect(serializeSelectionRange(codeRange)).toBe("a = 1\n\nconst b")
    } finally {
      container.remove()
    }
  })

  it("quotes real rendered messages containing tagged mentions with canonical #tag text", async () => {
    const onSendCapture = vi.fn()
    const messagesWithTag: Msg[] = [
      {
        id: "m-tag",
        type: "chat",
        seq: 5,
        authorId: "u-alli",
        authorName: "Alli",
        authorAvatar: "A",
        content: "Ping @Gus#0042 about /Alook#5620/general#42 please.",
        createdAt: "2026-12-02T10:00:00.000Z",
      },
    ]
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        messages={messagesWithTag}
        onSendCapture={onSendCapture}
      />,
    )
    const body = view.getByTestId(tid.message("m-tag")).querySelector("[data-community-message-body]")!
    const nodes = allTextNodes(body)
    act(() => {
      selectTextRange(nodes[0]!, 0, nodes[nodes.length - 1]!, nodes[nodes.length - 1]!.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })
    const sendButton = await waitFor(() => {
      const btn = view.getByTestId(tid.composerSend)
      expect(btn).not.toBeDisabled()
      return btn
    })
    await act(async () => {
      fireEvent.click(sendButton)
    })
    await waitFor(() => expect(onSendCapture).toHaveBeenCalledOnce())
    expect(onSendCapture.mock.calls[0]![0].markdown).toBe(
      "> /Alook#5620/general#5\n> Ping @Gus#0042 about /Alook#5620/general#42 please.",
    )
  })
})

describe("Message selection quote — line-start quoteChip on desktop and mobile", () => {
  it("desktop: inserts a jumpable line-start quoteChip, supports chip jump and remove, and sends canonical blockquote with inferred replyToId without broadcasting quoted @everyone", async () => {
    const onSendCapture = vi.fn()
    const onJumpToQuote = vi.fn()
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        onSendCapture={onSendCapture}
        onJumpToQuote={onJumpToQuote}
      />,
    )
    const scroller = view.getByTestId(tid.messageScroller)
    const m1Body = view.getByTestId(tid.message("m1")).querySelector("[data-community-message-body]")!
    const m1Nodes = allTextNodes(m1Body)
    const mentionNode = m1Nodes.find((node) => node.textContent?.includes("@everyone"))!
    const tailNode = m1Nodes[m1Nodes.length - 1]!

    const selectPhrase = () => {
      selectTextRange(mentionNode, 0, tailNode, tailNode.length)
      document.dispatchEvent(new Event("selectionchange"))
    }
    act(() => { selectPhrase() })

    const pill = screen.getByTestId(tid.messageSelectionQuotePill)
    expect(pill).toBeInTheDocument()
    expect(pill).toHaveAttribute(SELECTION_QUOTE_ATTR, "floating")
    expect(pill).toHaveAttribute("data-placement", "above")
    expect(screen.getByRole("button", { name: "Quote" })).toHaveAttribute("data-variant", "default")

    // Escape dismisses pill
    act(() => {
      fireEvent.keyDown(document, { key: "Escape" })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Re-trigger and verify scroll dismisses pill
    act(() => { selectPhrase() })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
    act(() => {
      fireEvent.scroll(scroller)
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Re-trigger and click Quote -> inserts line-start quoteChip without opening replyingTo bar
    act(() => { selectPhrase() })
    const quoteBtn = screen.getByRole("button", { name: "Quote" })
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    quoteBtn.dispatchEvent(mouseDown)
    expect(mouseDown.defaultPrevented).toBe(true)

    act(() => {
      fireEvent.click(quoteBtn)
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    expect(view.container.querySelector('[data-slot="composer-reply-preview"]')).toBeNull()

    const chip = view.container.querySelector<HTMLElement>('[data-slot="composer-quote-chip"]')!
    expect(chip).not.toBeNull()
    expect(chip).toHaveAttribute("data-quote-kind", "text")
    expect(chip).toHaveAttribute("data-source-ref", "/Alook#5620/general#1")
    expect(chip).toHaveAttribute("data-source-seq", "1")
    expect(chip.querySelector('[data-slot="composer-quote-chip-preview"]')).toHaveTextContent(
      "@everyone and a sharp detail to quote.",
    )

    // Clicking the chip body jumps to the quoted message
    const chipBody = chip.querySelector<HTMLButtonElement>('[data-slot="composer-quote-chip-body"]')!
    expect(chipBody).toHaveAttribute("data-jumpable", "true")
    act(() => {
      fireEvent.click(chipBody)
    })
    expect(onJumpToQuote).toHaveBeenCalledExactlyOnceWith({
      messageId: "m1",
      sourceRef: "/Alook#5620/general#1",
      sourceSeq: 1,
      sourceChannelId: "ch-quote",
    })

    // Clicking × removes the chip without triggering jump
    const removeBtn = chip.querySelector<HTMLButtonElement>('[data-slot="composer-quote-chip-remove"]')!
    act(() => {
      fireEvent.click(removeBtn)
    })
    expect(view.container.querySelector('[data-slot="composer-quote-chip"]')).toBeNull()
    expect(onJumpToQuote).toHaveBeenCalledOnce()

    // Re-quote and send (quoteChip alone is sendable and infers single-source replyToId)
    act(() => { selectPhrase() })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    const sendButton = await waitFor(() => {
      const btn = view.getByTestId(tid.composerSend)
      expect(btn).not.toBeDisabled()
      return btn
    })
    await act(async () => {
      fireEvent.click(sendButton)
    })

    await waitFor(() => expect(onSendCapture).toHaveBeenCalledOnce())
    expect(onSendCapture).toHaveBeenCalledWith({
      markdown: "> /Alook#5620/general#1\n> @everyone and a sharp detail to quote.",
      replyToId: "m1",
      mentionType: undefined,
      attachments: undefined,
    })
  })

  it("mobile: renders the same floating Quote pill via selectionchange, supports multi-message quotes omitting replyToId", async () => {
    const onSendCapture = vi.fn()
    const view = render(<QuoteConversationHarness hoverCapable={false} onSendCapture={onSendCapture} />)
    const scroller = view.getByTestId(tid.messageScroller)
    const m1Body = view.getByTestId(tid.message("m1")).querySelector("[data-community-message-body]")!
    const m2Body = view.getByTestId(tid.message("m2")).querySelector("[data-community-message-body]")!
    const m1Nodes = allTextNodes(m1Body)
    const m2Nodes = allTextNodes(m2Body)
    expect(m2Nodes.length).toBeGreaterThanOrEqual(2)

    const selectLines = () => {
      selectTextRange(m2Nodes[0]!, 0, m2Nodes[m2Nodes.length - 1]!, m2Nodes[m2Nodes.length - 1]!.length)
      document.dispatchEvent(new Event("selectionchange"))
    }

    act(() => { selectLines() })

    const pill = screen.getByTestId(tid.messageSelectionQuotePill)
    expect(pill).toBeInTheDocument()
    expect(pill).toHaveAttribute(SELECTION_QUOTE_ATTR, "floating")
    expect(pill).toHaveAttribute("data-placement", "below")
    expect(pill).toHaveTextContent("Quote")
    expect(pill.querySelectorAll("button")).toHaveLength(1)

    const quoteBtn = screen.getByRole("button", { name: "Quote" })
    expect(quoteBtn).toHaveAttribute("data-variant", "default")
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true })
    quoteBtn.dispatchEvent(mouseDown)
    expect(mouseDown.defaultPrevented).toBe(true)

    // Escape, scroll, and collapse dismiss pill on mobile
    act(() => { fireEvent.keyDown(document, { key: "Escape" }) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    act(() => { selectLines() })
    act(() => { fireEvent.scroll(scroller) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    act(() => { selectLines() })
    act(() => {
      window.getSelection()?.removeAllRanges()
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Quote message 2, then also quote message 1 -> 2 chips from different sources -> replyToId omitted
    act(() => { selectLines() })
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Quote" })) })

    act(() => {
      selectTextRange(m1Nodes[0]!, 0, m1Nodes[0]!, m1Nodes[0]!.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Quote" })) })

    expect(view.container.querySelectorAll('[data-slot="composer-quote-chip"]')).toHaveLength(2)

    const sendButton = await waitFor(() => {
      const btn = view.getByTestId(tid.composerSend)
      expect(btn).not.toBeDisabled()
      return btn
    })
    await act(async () => {
      fireEvent.click(sendButton)
    })

    await waitFor(() => expect(onSendCapture).toHaveBeenCalledOnce())
    const sent = onSendCapture.mock.calls[0]![0]
    expect(sent.replyToId).toBeUndefined()
    expect(sent.markdown).toContain("> /Alook#5620/general#2")
    expect(sent.markdown).toContain("> /Alook#5620/general#1")

    // Mobile flips above when the selection sits near the bottom viewport boundary
    act(() => {
      selectTextRange(
        m2Nodes[0]!,
        0,
        m2Nodes[m2Nodes.length - 1]!,
        m2Nodes[m2Nodes.length - 1]!.length,
        { top: 730, left: 120, right: 280, bottom: 752, width: 160, height: 22 },
      )
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toHaveAttribute("data-placement", "above")
  })

  it("suppresses selection quote UI when read-only (no onQuote) or while selectMode is active", () => {
    const view = render(
      <div className="flex h-150 flex-col">
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <MessageList
              channelId="ch-readonly"
              channel="general"
              messages={MESSAGES}
              hoverCapable
              active
              onOpenThread={() => {}}
            />
          </div>
          <ConversationFooterShell>
            <div />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </div>,
    )
    const m1Body = view.getByTestId(tid.message("m1")).querySelector("[data-community-message-body]")!
    const nodes = allTextNodes(m1Body)
    act(() => {
      selectTextRange(nodes[0]!, 0, nodes[0]!, nodes[0]!.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
  })
})

describe("Inline quote pill rendering, hover preview, click jump, and re-quoting", () => {
  it("renders inline quote pills in MessageBody with responsive truncation, canonical text, tooltip hover preview, DM jump, selection guard, and ShareCard fallback", async () => {
    const jumpToSeq = vi.fn()
    const dmRaw = '[[> #42 "This single-line inline quote pill stays inline with no character cutoff"]]';
    const plainRaw = '[[> "Unreferenced inline quote"]]'
    const messageText = `Compare ${dmRaw} and ${plainRaw} today.`

    const view = render(
      <TooltipProvider delay={0}>
        <MessagePaneNavigationProvider channelId="dm-1" jumpToSeq={jumpToSeq}>
          <div data-testid="inline-quote-body-root">
            <div data-msg-id="m-inline">
              <MessageBody messageId="m-inline" text={messageText} />
            </div>
          </div>
        </MessagePaneNavigationProvider>
      </TooltipProvider>,
    )

    const pills = view.container.querySelectorAll<HTMLElement>('[data-slot="inline-quote-pill"]')
    expect(pills).toHaveLength(2)

    // 1. DM-ref pill is jumpable, carries CANONICAL_TEXT_ATTR, truncates with CSS ellipsis
    const dmPill = pills[0]!
    expect(dmPill.tagName).toBe("BUTTON")
    expect(dmPill).toHaveAttribute("data-jumpable", "true")
    expect(dmPill).toHaveAttribute("data-source-ref", "#42")
    expect(dmPill).toHaveAttribute(CANONICAL_TEXT_ATTR, dmRaw)
    expect(dmPill.querySelector('[data-slot="inline-quote-pill-text"]')).toHaveClass("truncate")
    expect(dmPill).toHaveTextContent("This single-line inline quote pill stays inline with no character cutoff")

    // Hovering opens tooltip preview showing full quoted text and jump destination
    act(() => {
      fireEvent.focus(dmPill)
    })
    await waitFor(() => {
      const preview = document.body.querySelector<HTMLElement>('[data-slot="inline-quote-preview"]')
      expect(preview).not.toBeNull()
      expect(preview).toHaveTextContent("This single-line inline quote pill stays inline with no character cutoff")
    })

    // Non-collapsed text selection suppresses accidental click jump
    const selectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "inline quote",
    } as unknown as Selection)
    act(() => { fireEvent.click(dmPill) })
    expect(jumpToSeq).not.toHaveBeenCalled()
    selectionSpy.mockRestore()

    // Normal click jumps to DM seq #42
    act(() => { fireEvent.click(dmPill) })
    expect(jumpToSeq).toHaveBeenCalledExactlyOnceWith(42)

    // 2. Unreferenced pill renders as non-clickable <span> with CANONICAL_TEXT_ATTR
    const plainPill = pills[1]!
    expect(plainPill.tagName).toBe("SPAN")
    expect(plainPill).not.toHaveAttribute("data-jumpable")
    expect(plainPill).toHaveAttribute(CANONICAL_TEXT_ATTR, plainRaw)

    // 3. Re-selecting across rendered inline quote pills emits canonical wire syntax cleanly
    const container = view.getByTestId("inline-quote-body-root")
    const body = container.querySelector("[data-community-message-body]")!
    const nodes = allTextNodes(body)
    selectTextRange(nodes[0]!, 0, nodes[nodes.length - 1]!, nodes[nodes.length - 1]!.length)
    expect(
      resolveMessageSelectionQuote({
        selection: window.getSelection(),
        container,
        resolveMessage: (id) => (id === "m-inline" ? { id: "m-inline", authorName: "Alli", text: messageText } : null),
      })?.quotedText,
    ).toBe(messageText)

    // 4. ShareCard mode renders non-jumpable static <span> with tooltip disabled
    const shareView = render(
      <ShareImageRenderContext.Provider value={true}>
        <MessagePaneNavigationProvider channelId="dm-1" jumpToSeq={jumpToSeq}>
          <MessageBody messageId="m-inline-share" text={messageText} />
        </MessagePaneNavigationProvider>
      </ShareImageRenderContext.Provider>,
    )
    const sharePills = shareView.container.querySelectorAll<HTMLElement>('[data-slot="inline-quote-pill"]')
    expect(sharePills).toHaveLength(2)
    expect(sharePills[0]!.tagName).toBe("SPAN")
    expect(sharePills[0]).not.toHaveAttribute("data-jumpable")
  })

  it("supports direct InlineQuotePill partial selection without leaking canonical wrapper", () => {
    const view = render(
      <div data-testid="direct-inline-pill-root">
        <div data-msg-id="m-direct">
          <div data-community-message-body="">
            <p>
              See{" "}
              <InlineQuotePill
                disableTooltip
                sourceRef="/Alook#5620/general#1"
                canonicalText='[[> /Alook#5620/general#1 "Alpha Beta Gamma"]]'
              >
                Alpha Beta Gamma
              </InlineQuotePill>{" "}
              now.
            </p>
          </div>
        </div>
      </div>,
    )
    const container = view.getByTestId("direct-inline-pill-root")
    const pillText = firstTextNode(container.querySelector('[data-slot="inline-quote-pill-text"]')!)
    selectTextRange(pillText, 6, pillText, 10)
    expect(
      resolveMessageSelectionQuote({
        selection: window.getSelection(),
        container,
        resolveMessage: (id) => (id === "m-direct" ? { id: "m-direct", authorName: "Gus", text: "See Alpha Beta Gamma" } : null),
      })?.quotedText,
    ).toBe("Beta")
  })

  it("inserts multiple inline quote chips in one sentence without broadcasting quoted @everyone", async () => {
    const onSendCapture = vi.fn()
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        onSendCapture={onSendCapture}
      />,
    )
    const m1Body = view.getByTestId(tid.message("m1")).querySelector("[data-community-message-body]")!
    const m1Nodes = allTextNodes(m1Body)
    const mentionNode = m1Nodes.find((node) => node.textContent?.includes("@everyone"))!
    const tailNode = m1Nodes[m1Nodes.length - 1]!

    // 1. Quote @everyone phrase from m1 -> inserts inline chip at caret
    act(() => {
      selectTextRange(mentionNode, 0, tailNode, tailNode.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    // 2. Type prose in the same paragraph so the single-line text quote stays inline
    const editable = view.container.querySelector<HTMLElement>('[contenteditable="true"]')!
    const textNode = editable.querySelector("p")!
    expect(textNode.querySelectorAll('[data-slot="composer-quote-chip"]')).toHaveLength(1)

    // Insert trailing comment via paste/input into TipTap's active selection
    const m2Body = view.getByTestId(tid.message("m2")).querySelector("[data-community-message-body]")!
    const m2FirstNode = allTextNodes(m2Body)[0]!
    // Insert text between two inline quote chips
    act(() => {
      const clipboardData = {
        getData: (type: string) => (type === "text/plain" ? "and compare" : ""),
        items: [],
      }
      fireEvent.paste(editable, { clipboardData })
    })

    // 3. Quote single line from m2 -> inserts second chip in the SAME paragraph
    act(() => {
      selectTextRange(m2FirstNode, 0, m2FirstNode, m2FirstNode.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    const paragraphs = editable.querySelectorAll("p")
    expect(paragraphs).toHaveLength(1)
    expect(paragraphs[0]!.querySelectorAll('[data-slot="composer-quote-chip"]')).toHaveLength(2)

    const sendButton = await waitFor(() => {
      const btn = view.getByTestId(tid.composerSend)
      expect(btn).not.toBeDisabled()
      return btn
    })
    await act(async () => { fireEvent.click(sendButton) })
    await waitFor(() => expect(onSendCapture).toHaveBeenCalledOnce())

    const sent = onSendCapture.mock.calls[0]![0]
    expect(sent.replyToId).toBeUndefined()
    expect(sent.mentionType).toBeUndefined()
    expect(detectChatMentionType(sent.markdown)).toBeUndefined()
    expect(sent.markdown).toBe(
      '[[> /Alook#5620/general#1 "@everyone and a sharp detail to quote."]] and compare [[> /Alook#5620/general#2 "Second message line one"]]',
    )
  })
})

function mockRect(rect: { top: number; left: number; right: number; bottom: number; width: number; height: number }): DOMRect {
  return { ...rect, x: rect.left, y: rect.top, toJSON: () => rect } as DOMRect
}

function sendFrameMessage(
  frame: HTMLIFrameElement,
  data: unknown,
  overrides: MessageEventInit = {},
) {
  fireEvent(
    window,
    new MessageEvent("message", {
      data,
      source: frame.contentWindow,
      origin: "null",
      ...overrides,
    }),
  )
}

const HTML_ATTACHMENT_1: FileAttachment & { id: string } = {
  id: "html-a1",
  name: "report.html",
  contentType: "text/html",
  kind: "file",
  url: "/api/community/channels/ch-quote/attachments/html-a1",
  size: "240 B",
}

const HTML_ATTACHMENT_2: FileAttachment & { id: string } = {
  id: "html-a2",
  name: "summary.html",
  contentType: "text/html",
  kind: "file",
  url: "/api/community/channels/ch-quote/attachments/html-a2",
  size: "310 B",
}

const HTML_MESSAGES: Msg[] = [
  {
    id: "m-html-1",
    type: "chat",
    seq: 11,
    authorId: "u-alli",
    authorName: "Alli",
    authorAvatar: "A",
    content: "Report preview:\n\n[alook-html-preview](html-a1)",
    attachments: [HTML_ATTACHMENT_1],
    createdAt: "2026-12-07T10:00:00.000Z",
  },
  {
    id: "m-html-2",
    type: "chat",
    seq: 12,
    authorId: "u-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "Second card and host text.\n\n[alook-html-preview](html-a2)",
    attachments: [HTML_ATTACHMENT_2],
    createdAt: "2026-12-07T10:01:00.000Z",
  },
  {
    id: "m-html-failed",
    type: "chat",
    authorId: "u-gus",
    authorName: "Gus",
    authorAvatar: "G",
    content: "[alook-html-preview](html-fail)",
    attachments: [{ ...HTML_ATTACHMENT_1, id: "html-fail", name: "failed.html" }],
    createdAt: "2026-12-07T10:02:00.000Z",
    failed: true,
    clientNonce: "nonce-html-failed",
  },
]

describe("Inline HTML preview iframe partial text selection-quote", () => {
  it("verifies source/origin/ready state, translates iframe rect, hides clipped selections, quotes with #seq jump, clears iframe selection, and preserves whole-block Quote", async () => {
    const onSendCapture = vi.fn()
    const onJumpToQuote = vi.fn()
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        messages={HTML_MESSAGES}
        onSendCapture={onSendCapture}
        onJumpToQuote={onJumpToQuote}
      />,
    )

    const scroller = view.getByTestId(tid.messageScroller)
    const frame1 = view.getByTestId(tid.htmlPreviewFrame("html-a1")) as HTMLIFrameElement
    const post1 = vi.spyOn(frame1.contentWindow!, "postMessage")

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 40, left: 0, right: 800, bottom: 600, width: 800, height: 560 }),
    )
    vi.spyOn(frame1, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 150, left: 100, right: 500, bottom: 400, width: 400, height: 250 }),
    )

    const validSelection = {
      type: "alook-html-selection",
      text: "quarterly revenue grew 18%",
      rect: { top: 40, left: 30, right: 210, bottom: 60, width: 180, height: 20 },
    }

    // Before alook-html-ready -> ignored
    act(() => { sendFrameMessage(frame1, validSelection) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Mark ready, then reject wrong source and wrong origin
    act(() => { sendFrameMessage(frame1, { type: "alook-html-ready" }) })
    act(() => { sendFrameMessage(frame1, validSelection, { source: window }) })
    act(() => { sendFrameMessage(frame1, validSelection, { origin: "https://evil.example" }) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Clipped outside iframe viewport -> hidden
    act(() => {
      sendFrameMessage(frame1, {
        type: "alook-html-selection",
        text: "scrolled away",
        rect: { top: -40, left: 10, right: 110, bottom: -10, width: 100, height: 30 },
      })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Valid selection -> translated to viewport coords (top=190, left=130..310 -> pill left=180, top=190-32-8=150)
    act(() => { sendFrameMessage(frame1, validSelection) })
    const pill = screen.getByTestId(tid.messageSelectionQuotePill)
    expect(pill).toBeInTheDocument()
    expect(pill).toHaveAttribute("data-placement", "above")
    expect(pill.style.left).toBe("180px")
    expect(pill.style.top).toBe("150px")

    // Clicking Quote inserts text quoteChip with #seq jump, dismisses pill, and sends alook-html-clear-selection
    act(() => { fireEvent.click(screen.getByRole("button", { name: "Quote" })) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    expect(post1).toHaveBeenCalledWith({ type: "alook-html-clear-selection" }, "*")

    const chip = view.container.querySelector<HTMLElement>('[data-slot="composer-quote-chip"]')!
    expect(chip).not.toBeNull()
    expect(chip).toHaveAttribute("data-quote-kind", "text")
    expect(chip).toHaveAttribute("data-source-ref", "/Alook#5620/general#11")
    expect(chip).toHaveAttribute("data-source-seq", "11")
    expect(chip.querySelector('[data-slot="composer-quote-chip-preview"]')).toHaveTextContent(
      "quarterly revenue grew 18%",
    )

    act(() => {
      fireEvent.click(chip.querySelector<HTMLButtonElement>('[data-slot="composer-quote-chip-body"]')!)
    })
    expect(onJumpToQuote).toHaveBeenCalledExactlyOnceWith({
      messageId: "m-html-1",
      sourceRef: "/Alook#5620/general#11",
      sourceSeq: 11,
      sourceChannelId: "ch-quote",
    })

    // Whole-block Quote button remains intact alongside partial text selection-quote
    const quoteBlockButtons = view.getAllByRole("button", { name: "Quote block" })
    expect(quoteBlockButtons.length).toBeGreaterThanOrEqual(1)
    act(() => { fireEvent.click(quoteBlockButtons[0]!) })
    const chips = view.container.querySelectorAll<HTMLElement>('[data-slot="composer-quote-chip"]')
    expect(chips).toHaveLength(2)
    expect(chips[1]).toHaveAttribute("data-quote-kind", "html")

    // Send verifies canonical blockquote output
    const sendButton = await waitFor(() => {
      const btn = view.getByTestId(tid.composerSend)
      expect(btn).not.toBeDisabled()
      return btn
    })
    await act(async () => { fireEvent.click(sendButton) })
    await waitFor(() => expect(onSendCapture).toHaveBeenCalledOnce())
    expect(onSendCapture.mock.calls[0]![0].markdown).toContain("> /Alook#5620/general#11\n> quarterly revenue grew 18%")
    expect(onSendCapture.mock.calls[0]![0].replyToId).toBe("m-html-1")
  })

  it("keeps one active pill across host DOM selections and multiple HTML preview iframes without collapsed host selectionchange wiping an iframe pill", () => {
    const onSendCapture = vi.fn()
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        messages={HTML_MESSAGES}
        onSendCapture={onSendCapture}
      />,
    )
    const scroller = view.getByTestId(tid.messageScroller)
    const frame1 = view.getByTestId(tid.htmlPreviewFrame("html-a1")) as HTMLIFrameElement
    const frame2 = view.getByTestId(tid.htmlPreviewFrame("html-a2")) as HTMLIFrameElement
    const post1 = vi.spyOn(frame1.contentWindow!, "postMessage")
    const post2 = vi.spyOn(frame2.contentWindow!, "postMessage")

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 0, left: 0, right: 800, bottom: 700, width: 800, height: 700 }),
    )
    vi.spyOn(frame1, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 100, left: 50, right: 450, bottom: 260, width: 400, height: 160 }),
    )
    vi.spyOn(frame2, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 320, left: 50, right: 450, bottom: 480, width: 400, height: 160 }),
    )

    act(() => {
      sendFrameMessage(frame1, { type: "alook-html-ready" })
      sendFrameMessage(frame2, { type: "alook-html-ready" })
    })

    // 1. Select inside iframe 1
    act(() => {
      sendFrameMessage(frame1, {
        type: "alook-html-selection",
        text: "first iframe snippet",
        rect: { top: 20, left: 20, right: 160, bottom: 40, width: 140, height: 20 },
      })
    })
    expect(screen.getAllByTestId(tid.messageSelectionQuotePill)).toHaveLength(1)

    // Collapsed host DOM selectionchange must not clear active iframe pill
    act(() => {
      window.getSelection()?.removeAllRanges()
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(screen.getAllByTestId(tid.messageSelectionQuotePill)).toHaveLength(1)

    // 2. Selecting in iframe 2 clears iframe 1 and keeps a single pill
    act(() => {
      sendFrameMessage(frame2, {
        type: "alook-html-selection",
        text: "second iframe snippet",
        rect: { top: 30, left: 20, right: 180, bottom: 50, width: 160, height: 20 },
      })
    })
    expect(screen.getAllByTestId(tid.messageSelectionQuotePill)).toHaveLength(1)
    expect(post1).toHaveBeenCalledWith({ type: "alook-html-clear-selection" }, "*")

    // 3. Selecting host DOM text clears iframe 2 and switches the single pill to host DOM
    const m2Body = view.getByTestId(tid.message("m-html-2")).querySelector("[data-community-message-body]")!
    const textNode = allTextNodes(m2Body).find((node) => node.textContent?.includes("Second card and host text."))!
    act(() => {
      selectTextRange(textNode, 0, textNode, 11)
      document.dispatchEvent(new Event("selectionchange"))
    })
    expect(screen.getAllByTestId(tid.messageSelectionQuotePill)).toHaveLength(1)
    expect(post2).toHaveBeenCalledWith({ type: "alook-html-clear-selection" }, "*")

    act(() => { fireEvent.click(screen.getByRole("button", { name: "Quote" })) })
    expect(view.container.querySelector('[data-slot="composer-quote-chip-preview"]')).toHaveTextContent("Second card")
  })

  it("mobile: places pill below with flip near bottom, survives iframe blur-before-tap race to insert exact words once, then dismisses pill and clears iframe selection", () => {
    vi.useFakeTimers()
    const onSendCapture = vi.fn()
    const originalInnerWidth = window.innerWidth
    const originalInnerHeight = window.innerHeight
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 })
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 })
    try {
      const view = render(
        <QuoteConversationHarness
          hoverCapable={false}
          messages={HTML_MESSAGES}
          onSendCapture={onSendCapture}
        />,
      )
      const scroller = view.getByTestId(tid.messageScroller)
      const frame1 = view.getByTestId(tid.htmlPreviewFrame("html-a1")) as HTMLIFrameElement
      const post1 = vi.spyOn(frame1.contentWindow!, "postMessage")

      vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(
        mockRect({ top: 64, left: 0, right: 390, bottom: 740, width: 390, height: 676 }),
      )
      vi.spyOn(frame1, "getBoundingClientRect").mockReturnValue(
        mockRect({ top: 140, left: 16, right: 374, bottom: 720, width: 358, height: 580 }),
      )

      act(() => { sendFrameMessage(frame1, { type: "alook-html-ready" }) })

      // Near top/middle -> mobile prefers below (16px gap)
      act(() => {
        sendFrameMessage(frame1, {
          type: "alook-html-selection",
          text: "exact mobile words",
          rect: { top: 60, left: 20, right: 180, bottom: 84, width: 160, height: 24 },
        })
      })
      const pill = screen.getByTestId(tid.messageSelectionQuotePill)
      expect(pill).toHaveAttribute("data-placement", "below")
      expect(pill.style.top).toBe("240px")

      // Near bottom -> mobile flips above
      act(() => {
        sendFrameMessage(frame1, {
          type: "alook-html-selection",
          text: "exact mobile words",
          rect: { top: 550, left: 20, right: 180, bottom: 574, width: 160, height: 24 },
        })
      })
      expect(screen.getByTestId(tid.messageSelectionQuotePill)).toHaveAttribute("data-placement", "above")

      // Mobile blur-before-tap race: iframe fires blur (and even collapsed selectionchange) BEFORE tap completes on Quote pill
      act(() => {
        sendFrameMessage(frame1, {
          type: "alook-html-selection",
          text: "",
          rect: null,
          reason: "blur",
        })
        sendFrameMessage(frame1, {
          type: "alook-html-selection",
          text: "",
          rect: null,
        })
      })
      // Pill stays mounted during the blur grace window so the tap completes
      const quoteBtn = screen.getByRole("button", { name: "Quote" })
      act(() => {
        fireEvent.pointerDown(quoteBtn)
        fireEvent.pointerUp(quoteBtn)
        fireEvent.click(quoteBtn)
        // Duplicate click must not insert a second chip
        fireEvent.click(quoteBtn)
      })

      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
      expect(post1).toHaveBeenCalledWith({ type: "alook-html-clear-selection" }, "*")
      const chips = view.container.querySelectorAll<HTMLElement>('[data-slot="composer-quote-chip"]')
      expect(chips).toHaveLength(1)
      expect(chips[0]!.querySelector('[data-slot="composer-quote-chip-preview"]')).toHaveTextContent(
        "exact mobile words",
      )

      // Negative path 1: blur without tapping Quote dismisses after grace period
      act(() => {
        sendFrameMessage(frame1, {
          type: "alook-html-selection",
          text: "abandoned blur",
          rect: { top: 60, left: 20, right: 180, bottom: 84, width: 160, height: 24 },
        })
      })
      expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
      act(() => {
        sendFrameMessage(frame1, { type: "alook-html-selection", text: "", rect: null, reason: "blur" })
      })
      expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // Negative path 2: tapping elsewhere in host dismisses immediately
      act(() => {
        sendFrameMessage(frame1, {
          type: "alook-html-selection",
          text: "dismiss on outside tap",
          rect: { top: 60, left: 20, right: 180, bottom: 84, width: 160, height: 24 },
        })
      })
      expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
      act(() => { fireEvent.pointerDown(scroller) })
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth })
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight })
    }
  })

  it("hides iframe selection quote for failed messages, read-only surfaces, and selectMode", () => {
    // 1. Failed message inside normal quotable list -> ignored
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        messages={HTML_MESSAGES}
        onSendCapture={vi.fn()}
      />,
    )
    const scroller = view.getByTestId(tid.messageScroller)
    const failedFrame = view.getByTestId(tid.htmlPreviewFrame("html-fail")) as HTMLIFrameElement
    const readyFrame = view.getByTestId(tid.htmlPreviewFrame("html-a1")) as HTMLIFrameElement
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 0, left: 0, right: 800, bottom: 700, width: 800, height: 700 }),
    )
    vi.spyOn(failedFrame, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 100, left: 50, right: 450, bottom: 260, width: 400, height: 160 }),
    )
    vi.spyOn(readyFrame, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 100, left: 50, right: 450, bottom: 260, width: 400, height: 160 }),
    )

    act(() => {
      sendFrameMessage(failedFrame, { type: "alook-html-ready" })
      sendFrameMessage(failedFrame, {
        type: "alook-html-selection",
        text: "failed iframe text",
        rect: { top: 20, left: 20, right: 140, bottom: 40, width: 120, height: 20 },
      })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // 2. Active iframe pill hides when entering selectMode and ignores selections while selectMode is active
    act(() => {
      sendFrameMessage(readyFrame, { type: "alook-html-ready" })
      sendFrameMessage(readyFrame, {
        type: "alook-html-selection",
        text: "select mode hide",
        rect: { top: 20, left: 20, right: 140, bottom: 40, width: 120, height: 20 },
      })
    })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
    const m1Row = view.getByTestId(tid.message("m-html-1")).querySelector<HTMLElement>("[data-message-context-menu]")!
    act(() => { fireEvent.pointerEnter(m1Row, { pointerType: "mouse" }) })
    const shareButton = view.getByTestId(tid.messageShare("m-html-1"))
    act(() => { fireEvent.click(shareButton) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    act(() => {
      sendFrameMessage(readyFrame, {
        type: "alook-html-selection",
        text: "blocked during selectMode",
        rect: { top: 20, left: 20, right: 140, bottom: 40, width: 120, height: 20 },
      })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    view.unmount()

    // 3. Read-only message attribute (data-msg-read-only="true") suppresses iframe selection quote
    const roMsgView = render(
      <QuoteConversationHarness
        hoverCapable
        messages={HTML_MESSAGES}
        onSendCapture={vi.fn()}
      />,
    )
    const roMsgRow = roMsgView.getByTestId(tid.message("m-html-1")).querySelector<HTMLElement>("[data-message-context-menu]")!
    roMsgRow.setAttribute("data-msg-read-only", "true")
    const roMsgFrame = roMsgView.getByTestId(tid.htmlPreviewFrame("html-a1")) as HTMLIFrameElement
    vi.spyOn(roMsgFrame, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 100, left: 50, right: 450, bottom: 260, width: 400, height: 160 }),
    )
    act(() => {
      sendFrameMessage(roMsgFrame, { type: "alook-html-ready" })
      sendFrameMessage(roMsgFrame, {
        type: "alook-html-selection",
        text: "read only row text",
        rect: { top: 20, left: 20, right: 140, bottom: 40, width: 120, height: 20 },
      })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    roMsgView.unmount()

    // 3. Read-only surface (no onQuote) -> never displays pill
    const roView = render(
      <div className="flex h-150 flex-col">
        <ConversationFooterSlotProvider reserveAccessorySlot>
          <div className="flex min-h-0 flex-1 flex-col">
            <MessageList
              channelId="ch-readonly"
              channel="general"
              messages={HTML_MESSAGES}
              hoverCapable
              active
              onOpenThread={() => {}}
            />
          </div>
          <ConversationFooterShell>
            <div />
          </ConversationFooterShell>
        </ConversationFooterSlotProvider>
      </div>,
    )
    const roFrame = roView.getByTestId(tid.htmlPreviewFrame("html-a1")) as HTMLIFrameElement
    vi.spyOn(roFrame, "getBoundingClientRect").mockReturnValue(
      mockRect({ top: 100, left: 50, right: 450, bottom: 260, width: 400, height: 160 }),
    )
    act(() => {
      sendFrameMessage(roFrame, { type: "alook-html-ready" })
      sendFrameMessage(roFrame, {
        type: "alook-html-selection",
        text: "read only text",
        rect: { top: 20, left: 20, right: 140, bottom: 40, width: 120, height: 20 },
      })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
  })
})

describe("Inline quote pill rendering, hover preview, click jump, and re-quoting", () => {
  it("renders inline quote pills in MessageBody with responsive truncation, canonical text, tooltip hover preview, DM jump, selection guard, and ShareCard fallback", async () => {
    const jumpToSeq = vi.fn()
    const dmRaw = '[[> #42 "This single-line inline quote pill stays inline with no character cutoff"]]';
    const plainRaw = '[[> "Unreferenced inline quote"]]'
    const messageText = `Compare ${dmRaw} and ${plainRaw} today.`

    const view = render(
      <TooltipProvider delay={0}>
        <MessagePaneNavigationProvider channelId="dm-1" jumpToSeq={jumpToSeq}>
          <div data-testid="inline-quote-body-root">
            <div data-msg-id="m-inline">
              <MessageBody messageId="m-inline" text={messageText} />
            </div>
          </div>
        </MessagePaneNavigationProvider>
      </TooltipProvider>,
    )

    const pills = view.container.querySelectorAll<HTMLElement>('[data-slot="inline-quote-pill"]')
    expect(pills).toHaveLength(2)

    // 1. DM-ref pill is jumpable, carries CANONICAL_TEXT_ATTR, truncates with CSS ellipsis
    const dmPill = pills[0]!
    expect(dmPill.tagName).toBe("BUTTON")
    expect(dmPill).toHaveAttribute("data-jumpable", "true")
    expect(dmPill).toHaveAttribute("data-source-ref", "#42")
    expect(dmPill).toHaveAttribute(CANONICAL_TEXT_ATTR, dmRaw)
    expect(dmPill.querySelector('[data-slot="inline-quote-pill-text"]')).toHaveClass("truncate")
    expect(dmPill).toHaveTextContent("This single-line inline quote pill stays inline with no character cutoff")

    // Hovering opens tooltip preview showing full quoted text and jump destination
    act(() => {
      fireEvent.focus(dmPill)
    })
    await waitFor(() => {
      const preview = document.body.querySelector<HTMLElement>('[data-slot="inline-quote-preview"]')
      expect(preview).not.toBeNull()
      expect(preview).toHaveTextContent("This single-line inline quote pill stays inline with no character cutoff")
    })

    // Non-collapsed text selection suppresses accidental click jump
    const selectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      toString: () => "inline quote",
    } as unknown as Selection)
    act(() => { fireEvent.click(dmPill) })
    expect(jumpToSeq).not.toHaveBeenCalled()
    selectionSpy.mockRestore()

    // Normal click jumps to DM seq #42
    act(() => { fireEvent.click(dmPill) })
    expect(jumpToSeq).toHaveBeenCalledExactlyOnceWith(42)

    // 2. Unreferenced pill renders as non-clickable <span> with CANONICAL_TEXT_ATTR
    const plainPill = pills[1]!
    expect(plainPill.tagName).toBe("SPAN")
    expect(plainPill).not.toHaveAttribute("data-jumpable")
    expect(plainPill).toHaveAttribute(CANONICAL_TEXT_ATTR, plainRaw)

    // 3. Re-selecting across rendered inline quote pills emits canonical wire syntax cleanly
    const container = view.getByTestId("inline-quote-body-root")
    const body = container.querySelector("[data-community-message-body]")!
    const nodes = allTextNodes(body)
    selectTextRange(nodes[0]!, 0, nodes[nodes.length - 1]!, nodes[nodes.length - 1]!.length)
    expect(
      resolveMessageSelectionQuote({
        selection: window.getSelection(),
        container,
        resolveMessage: (id) => (id === "m-inline" ? { id: "m-inline", authorName: "Alli", text: messageText } : null),
      })?.quotedText,
    ).toBe(messageText)

    // 4. ShareCard mode renders non-jumpable static <span> with tooltip disabled
    const shareView = render(
      <ShareImageRenderContext.Provider value={true}>
        <MessagePaneNavigationProvider channelId="dm-1" jumpToSeq={jumpToSeq}>
          <MessageBody messageId="m-inline-share" text={messageText} />
        </MessagePaneNavigationProvider>
      </ShareImageRenderContext.Provider>,
    )
    const sharePills = shareView.container.querySelectorAll<HTMLElement>('[data-slot="inline-quote-pill"]')
    expect(sharePills).toHaveLength(2)
    expect(sharePills[0]!.tagName).toBe("SPAN")
    expect(sharePills[0]).not.toHaveAttribute("data-jumpable")
  })

  it("supports direct InlineQuotePill partial selection without leaking canonical wrapper", () => {
    const view = render(
      <div data-testid="direct-inline-pill-root">
        <div data-msg-id="m-direct">
          <div data-community-message-body="">
            <p>
              See{" "}
              <InlineQuotePill
                disableTooltip
                sourceRef="/Alook#5620/general#1"
                canonicalText='[[> /Alook#5620/general#1 "Alpha Beta Gamma"]]'
              >
                Alpha Beta Gamma
              </InlineQuotePill>{" "}
              now.
            </p>
          </div>
        </div>
      </div>,
    )
    const container = view.getByTestId("direct-inline-pill-root")
    const pillText = firstTextNode(container.querySelector('[data-slot="inline-quote-pill-text"]')!)
    selectTextRange(pillText, 6, pillText, 10)
    expect(
      resolveMessageSelectionQuote({
        selection: window.getSelection(),
        container,
        resolveMessage: (id) => (id === "m-direct" ? { id: "m-direct", authorName: "Gus", text: "See Alpha Beta Gamma" } : null),
      })?.quotedText,
    ).toBe("Beta")
  })

  it("inserts multiple inline quote chips in one sentence without broadcasting quoted @everyone", async () => {
    const onSendCapture = vi.fn()
    const view = render(
      <QuoteConversationHarness
        hoverCapable
        onSendCapture={onSendCapture}
      />,
    )
    const m1Body = view.getByTestId(tid.message("m1")).querySelector("[data-community-message-body]")!
    const m1Nodes = allTextNodes(m1Body)
    const mentionNode = m1Nodes.find((node) => node.textContent?.includes("@everyone"))!
    const tailNode = m1Nodes[m1Nodes.length - 1]!

    // 1. Quote @everyone phrase from m1 -> inserts inline chip at caret
    act(() => {
      selectTextRange(mentionNode, 0, tailNode, tailNode.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    // 2. Type prose in the same paragraph so the single-line text quote stays inline
    const editable = view.container.querySelector<HTMLElement>('[contenteditable="true"]')!
    const textNode = editable.querySelector("p")!
    expect(textNode.querySelectorAll('[data-slot="composer-quote-chip"]')).toHaveLength(1)

    // Insert trailing comment via paste/input into TipTap's active selection
    const m2Body = view.getByTestId(tid.message("m2")).querySelector("[data-community-message-body]")!
    const m2FirstNode = allTextNodes(m2Body)[0]!
    // Insert text between two inline quote chips
    act(() => {
      const clipboardData = {
        getData: (type: string) => (type === "text/plain" ? "and compare" : ""),
        items: [],
      }
      fireEvent.paste(editable, { clipboardData })
    })

    // 3. Quote single line from m2 -> inserts second chip in the SAME paragraph
    act(() => {
      selectTextRange(m2FirstNode, 0, m2FirstNode, m2FirstNode.length)
      document.dispatchEvent(new Event("selectionchange"))
    })
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Quote" }))
    })

    const paragraphs = editable.querySelectorAll("p")
    expect(paragraphs).toHaveLength(1)
    expect(paragraphs[0]!.querySelectorAll('[data-slot="composer-quote-chip"]')).toHaveLength(2)

    const sendButton = await waitFor(() => {
      const btn = view.getByTestId(tid.composerSend)
      expect(btn).not.toBeDisabled()
      return btn
    })
    await act(async () => { fireEvent.click(sendButton) })
    await waitFor(() => expect(onSendCapture).toHaveBeenCalledOnce())

    const sent = onSendCapture.mock.calls[0]![0]
    expect(sent.replyToId).toBeUndefined()
    expect(sent.mentionType).toBeUndefined()
    expect(detectChatMentionType(sent.markdown)).toBeUndefined()
    expect(sent.markdown).toBe(
      '[[> /Alook#5620/general#1 "@everyone and a sharp detail to quote."]] and compare [[> /Alook#5620/general#2 "Second message line one"]]',
    )
  })
})
