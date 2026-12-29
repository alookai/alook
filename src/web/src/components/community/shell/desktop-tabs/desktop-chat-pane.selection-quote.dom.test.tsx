import React, { useEffect, useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { DesktopChatPane } from "./desktop-chat-pane"
import {
  DesktopPaneContext,
  useOpenDesktopPane,
  type DesktopPaneContent,
} from "@/contexts/community/desktop-pane-context"
import { getActiveSlotComposer, registerSlotComposer } from "@/lib/community/messages/slot-composer"
import type { ComposerQuoteInput } from "@/lib/community/messages/message-selection-quote"
import { SelectionQuotePill } from "../../messages/message-selection-quote-overlay"
import {
  useMessageSelectionQuote,
  useMessageSelectionQuoteHost,
} from "@/hooks/community/use-message-selection-quote"
import { CodePreview } from "../../messages/media/code-preview"
import { CodeBlockSheet } from "../../messages/media/code-block-sheet"
import { TableBlockSheet } from "../../messages/media/table-block-sheet"
import { AttachmentCard } from "../../messages/media/attachment-card"
import { AttachmentPreviewSheet } from "../../messages/media/attachment-preview-sheet"
import { MessageBlockActionsContext } from "../../messages/markdown/message-block-action-bar"
import { MessageBody } from "../../messages/markdown/message-body"
import { tid } from "@/lib/community/testids"
import {
  ConversationFooterSlotProvider,
  useConversationFooterSlot,
} from "../../messages/composer/conversation-footer-shell"
import { Composer } from "../../messages/composer/composer"
import { ConversationActivityContext } from "@/contexts/view-activity"

const mocks = vi.hoisted(() => ({
  registry: vi.fn<() => unknown>(() => null),
  fetchAttachment: vi.fn<() => Promise<Response>>(),
}))

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))
vi.mock("@/hooks/use-hover-capable", () => ({ useHoverCapable: () => true }))
vi.mock("@/lib/file-save", async (orig) => ({
  ...(await orig<object>()),
  fetchAttachmentResponse: () => mocks.fetchAttachment(),
}))
vi.mock("@/lib/community-db/projections", async (orig) => ({
  ...(await orig<object>()),
  useOptionalCommunityDbRegistry: () => mocks.registry(),
}))
vi.mock("@/lib/community/messages/code-highlight", async (orig) => ({
  ...(await orig<object>()),
  highlightCode: async (content: string) => ({
    kind: "highlighted" as const,
    lines: content.split("\n").map((line) => [
      { content: line, light: { color: "#111" }, dark: { color: "#eee" } },
    ]),
    reason: null,
  }),
}))

const resizeCallbacks = new Map<Element, (width: number) => void>()
const cleanups: Array<() => void> = []

function makeRegistry() {
  return {
    isOnlineAccount: () => true,
    authenticationBindings: { subscribe: () => ({ unsubscribe: () => {} }) },
    collections: {
      servers: new Map([["srv_1", { name: "Alook", discriminator: "5620" }]]),
      channels: new Map([
        ["ch_a", { id: "ch_a", serverId: "srv_1", name: "general", type: "text" }],
        ["ch_b", { id: "ch_b", serverId: "srv_1", name: "random", type: "text" }],
        ["ch_dm", { id: "ch_dm", serverId: null, name: "dm", type: "dm" }],
      ]),
      messages: new Map([
        ["m_a", { id: "m_a", channelId: "ch_a", seq: 42, authorId: "u_1" }],
        ["m_dm", { id: "m_dm", channelId: "ch_dm", seq: 17, authorId: "u_2" }],
      ]),
    },
    runtime: {
      lifecycle: { get: () => ({ active: true, generation: 1 }), subscribe: () => ({ unsubscribe: () => {} }) },
      ui: { get: () => ({ currentServerId: "srv_1", currentChannelId: "ch_a" }) },
      ws: { get: () => ({}), subscribe: () => ({ unsubscribe: () => {} }) },
    },
  }
}

function registerComposerForSlot(channelId: string | null, slotKey = "home") {
  const quotes: ComposerQuoteInput[] = []
  let unsub!: () => void
  act(() => {
    unsub = registerSlotComposer(slotKey, {
      channelId,
      insertQuote: (q) => {
        quotes.push(q)
        return true
      },
    })
  })
  cleanups.push(() => act(() => { unsub() }))
  return quotes
}

function selectRange(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
  rect = new DOMRect(480, 140, 140, 22),
) {
  const selection = window.getSelection()!
  selection.removeAllRanges()
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  range.getBoundingClientRect = () => rect
  range.getClientRects = () => [rect] as unknown as DOMRectList
  selection.addRange(range)
  fireEvent(document, new Event("selectionchange"))
  return range
}

function mockPaneGeometry(root: HTMLElement) {
  const pane = root.querySelector<HTMLElement>("[data-desktop-side-pane]")
  if (pane) {
    pane.getBoundingClientRect = () => new DOMRect(400, 0, 560, 720)
  }
}

beforeEach(() => {
  mocks.registry.mockReturnValue(makeRegistry())
  mocks.fetchAttachment.mockReset()
  vi.stubGlobal("ResizeObserver", class implements ResizeObserver {
    private readonly cb: ResizeObserverCallback
    constructor(cb: ResizeObserverCallback) { this.cb = cb }
    observe(target: Element) {
      resizeCallbacks.set(target, (width) => this.cb([{
        target,
        contentRect: new DOMRect(0, 0, width, 720),
      } as ResizeObserverEntry], this))
    }
    unobserve(target: Element) { resizeCallbacks.delete(target) }
    disconnect() {}
  })
})

afterEach(() => {
  act(() => {
    while (cleanups.length) cleanups.pop()?.()
  })
  window.getSelection()?.removeAllRanges()
  resizeCallbacks.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function OpenerTrigger({
  paneContent,
  secondaryContent,
}: {
  paneContent: DesktopPaneContent
  secondaryContent?: DesktopPaneContent
}) {
  const open = useOpenDesktopPane()
  return (
    <>
      <button type="button" onClick={() => open?.(paneContent)}>Open Primary Pane</button>
      {secondaryContent && (
        <button type="button" onClick={() => open?.(secondaryContent)}>Open Secondary Pane</button>
      )}
    </>
  )
}

function OpenerHarness({
  paneContent,
  secondaryContent,
  primaryChildren,
  slotId,
  active = true,
}: {
  paneContent: DesktopPaneContent
  secondaryContent?: DesktopPaneContent
  primaryChildren?: React.ReactNode
  slotId?: string
  active?: boolean
}) {
  return (
    <DesktopChatPane slotId={slotId} active={active}>
      <OpenerTrigger paneContent={paneContent} secondaryContent={secondaryContent} />
      {primaryChildren}
    </DesktopChatPane>
  )
}

function MockHtmlPaneBody({
  title,
  onHost,
}: {
  title: string
  onHost: (host: ReturnType<typeof useMessageSelectionQuoteHost>) => void
}) {
  const host = useMessageSelectionQuoteHost()
  useEffect(() => { onHost(host) }, [host, onHost])
  return (
    <div data-sidepane-quote-body="html">
      <iframe
        ref={(el) => {
          if (el) el.getBoundingClientRect = () => new DOMRect(420, 60, 500, 400)
        }}
        title={title}
      />
    </div>
  )
}

function mountWide(element: React.ReactElement) {
  const view = renderCommunity(element)
  const host = view.container.firstElementChild!
  act(() => { resizeCallbacks.get(host)?.(1080) })
  return view
}

function collectNonGutterTextNodes(root: Element): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  let current = walker.nextNode()
  while (current) {
    const insideGutter = current.parentElement?.closest("[data-code-preview-line-numbers]")
    if ((current.nodeValue ?? "").trim().length > 0 && !insideGutter) {
      nodes.push(current as Text)
    }
    current = walker.nextNode()
  }
  return nodes
}

describe("DesktopChatPane split-pane selection quoting", () => {
  it("quotes single-line and multi-line selections in CodePreview while skipping line-number gutter", async () => {
    const quotes = registerComposerForSlot("ch_a")
    const code = "function greet(name: string) {\n  if (name) {\n\n    return name\n  }\n}"
    const view = mountWide(
      <OpenerHarness
        paneContent={{
          key: "attachment:code-1",
          title: "greet.ts",
          icon: "code",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42, authorName: "Alice" },
          body: <CodePreview content={code} language="typescript" />,
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(view.container)

    await waitFor(() => {
      expect(view.container.querySelectorAll("[data-code-preview-line]").length).toBeGreaterThan(0)
    })

    const gutters = view.container.querySelectorAll("[data-code-preview-line-numbers]")
    expect(gutters.length).toBeGreaterThan(0)
    for (const gutter of gutters) {
      expect(gutter).toHaveAttribute("data-selection-quote-ignore", "")
    }

    const codeBody = view.container.querySelector<HTMLElement>('[data-sidepane-quote-body="code"]')!
    const textNodes = collectNonGutterTextNodes(codeBody)
    const ifNode = textNodes.find((n) => n.nodeValue?.includes("if (name)"))!
    const retNode = textNodes.find((n) => n.nodeValue?.includes("return name"))!

    // Single-line selection -> inline text quote
    act(() => { selectRange(retNode, 0, retNode, retNode.nodeValue!.length) })
    fireEvent.click(screen.getByTestId(tid.messageSelectionQuotePill).querySelector("button")!)
    expect(quotes[0]).toMatchObject({
      messageId: "m_a",
      kind: "text",
      quotedText: "return name",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_a",
    })

    // Multi-line selection spanning gutters & blank line -> fenced code block preserving indentation
    act(() => { selectRange(ifNode, 0, retNode, retNode.nodeValue!.length) })
    fireEvent.click(screen.getByTestId(tid.messageSelectionQuotePill).querySelector("button")!)
    expect(quotes[1]).toMatchObject({
      messageId: "m_a",
      kind: "code",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_a",
    })
    expect(quotes[1]?.quotedText).toBe("```typescript\n  if (name) {\n\n    return name\n```")
    expect(quotes[1]?.quotedText).not.toContain("\u200b")

    // Selecting inside CodePreview toolbar button is ignored
    const copyBtn = screen.getByTestId(tid.codePreviewCopy)
    const copyText = Array.from(copyBtn.childNodes).find((n) => n.nodeType === 3)!
    act(() => { selectRange(copyText, 0, copyText, 1) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
  })

  it("quotes markdown text and code/table blocks inside embedded AttachmentPreviewSheet", async () => {
    const quotes = registerComposerForSlot("ch_a")
    const markdown = [
      "Intro paragraph for notes.",
      "",
      "```ts",
      "const answer = 42",
      "```",
    ].join("\n")
    mocks.fetchAttachment.mockResolvedValue(
      new Response(markdown, { status: 200, headers: { "content-type": "text/markdown" } }),
    )
    const quoteSource = { messageId: "m_a", channelId: "ch_a", messageSeq: 42, authorName: "Alice" }
    const view = mountWide(
      <OpenerHarness
        paneContent={{
          key: "attachment:md-att",
          title: "notes.md",
          icon: "file",
          quoteSource,
          body: (close) => (
            <AttachmentPreviewSheet
              embedded
              open
              quoteSource={quoteSource}
              attachment={{
                id: "md-att",
                kind: "file",
                name: "notes.md",
                url: "/api/files/md-att",
                size: "1 KB",
              }}
              onOpenChange={(next) => { if (!next) close() }}
            />
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(view.container)

    await waitFor(() => {
      expect(screen.getByText("Intro paragraph for notes.")).toBeInTheDocument()
    })

    // 1. Text selection inside .md preview
    const introP = screen.getByText("Intro paragraph for notes.")
    act(() => { selectRange(introP.firstChild!, 0, introP.firstChild!, 15) })
    fireEvent.click(screen.getByTestId(tid.messageSelectionQuotePill).querySelector("button")!)
    expect(quotes[0]).toMatchObject({
      messageId: "m_a",
      kind: "text",
      quotedText: "Intro paragraph",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_a",
    })

    // 2. Markdown block Quote button inside .md preview
    const quoteBlockBtn = screen.getByRole("button", { name: "Quote block" })
    fireEvent.click(quoteBlockBtn)
    expect(quotes[1]).toMatchObject({
      messageId: "m_a",
      kind: "code",
      quotedText: "```ts\nconst answer = 42\n```",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_a",
    })
  })

  it("quotes TableBlockSheet selections as TSV and ignores header controls", () => {
    const quotes = registerComposerForSlot("ch_a")
    const view = mountWide(
      <OpenerHarness
        paneContent={{
          key: "block:table-1",
          title: "Table",
          icon: "table",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (close) => (
            <TableBlockSheet open onOpenChange={(next) => { if (!next) close() }}>
              <thead>
                <tr><th>Metric</th><th>Value</th></tr>
              </thead>
              <tbody>
                <tr><td>Latency</td><td>12ms</td></tr>
              </tbody>
            </TableBlockSheet>
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(view.container)

    const cells = view.container.querySelectorAll("th, td")
    act(() => {
      selectRange(cells[0]!.firstChild!, 0, cells[3]!.firstChild!, cells[3]!.textContent!.length)
    })
    fireEvent.click(screen.getByTestId(tid.messageSelectionQuotePill).querySelector("button")!)
    expect(quotes[0]).toEqual({
      messageId: "m_a",
      kind: "text",
      preview: "Metric Value Latency 12ms",
      quotedText: "Metric\tValue\nLatency\t12ms",
      sourceRef: "/Alook#5620/general#42",
      sourceSeq: 42,
      sourceChannelId: "ch_a",
    })
  })

  it("bridges HTML iframe alook-html-selection and intercepts Escape before closing right tab", () => {
    const quotes = registerComposerForSlot("ch_a")
    const clearSelection = vi.fn()
    const hostRef: { current: ReturnType<typeof useMessageSelectionQuoteHost> } = { current: null }

    const view = mountWide(
      <OpenerHarness
        paneContent={{
          key: "attachment:html-1",
          title: "preview.html",
          icon: "html",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: <MockHtmlPaneBody title="preview.html" onHost={(h) => { hostRef.current = h }} />,
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(view.container)

    const frame = view.container.querySelector("iframe")!
    act(() => {
      hostRef.current?.reportIframeSelection({
        frame,
        selection: {
          kind: "active",
          text: "Revenue up 24%",
          rect: { top: 40, left: 20, right: 160, bottom: 60, width: 140, height: 20 },
        },
        clearSelection,
      })
    })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()

    // 1st Escape dismisses pill WITHOUT closing right pane tab
    const paneEl = view.container.querySelector<HTMLElement>("[data-desktop-side-pane]")!
    fireEvent.keyDown(paneEl, { key: "Escape" })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    expect(view.container.querySelector("[data-desktop-side-pane]")).not.toBeNull()

    // Re-report selection and click Quote -> inserts & clears iframe selection
    act(() => {
      hostRef.current?.reportIframeSelection({
        frame,
        selection: {
          kind: "active",
          text: "Revenue up 24%",
          rect: { top: 40, left: 20, right: 160, bottom: 60, width: 140, height: 20 },
        },
        clearSelection,
      })
    })
    fireEvent.click(screen.getByTestId(tid.messageSelectionQuotePill).querySelector("button")!)
    expect(clearSelection).toHaveBeenCalled()
    expect(quotes[0]).toMatchObject({
      messageId: "m_a",
      kind: "text",
      quotedText: "Revenue up 24%",
      sourceRef: "/Alook#5620/general#42",
    })

    // 2nd Escape (with no pill open) closes the right pane tab
    fireEvent.keyDown(paneEl, { key: "Escape" })
    expect(view.container.querySelector("[data-desktop-side-pane]")).toBeNull()
  })

  it("fails closed on no composer, cross-channel, hidden tab, and dismisses on capture-phase scroll", () => {
    // 1. No composer -> no pill
    const viewNoComposer = mountWide(
      <OpenerHarness
        paneContent={{
          key: "block:code-ro",
          title: "Code",
          icon: "code",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (close) => (
            <CodeBlockSheet open onOpenChange={(next) => { if (!next) close() }} code="const x = 1" language="ts" />
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(viewNoComposer.container)
    const codeEl = viewNoComposer.container.querySelector("code")!
    act(() => { selectRange(codeEl.firstChild!, 0, codeEl.firstChild!, 5) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    viewNoComposer.unmount()

    // 2. Cross-channel composer (ch_b while preview is from ch_a) -> fail closed
    registerComposerForSlot("ch_b")
    const viewCross = mountWide(
      <OpenerHarness
        paneContent={{
          key: "block:code-cross",
          title: "Code",
          icon: "code",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (close) => (
            <CodeBlockSheet open onOpenChange={(next) => { if (!next) close() }} code="const y = 2" language="ts" />
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(viewCross.container)
    const crossCode = viewCross.container.querySelector("code")!
    act(() => { selectRange(crossCode.firstChild!, 0, crossCode.firstChild!, 5) })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    viewCross.unmount()

    // 3. Same-channel composer -> inner ScrollAreaViewport scroll & tab switch dismiss pill
    registerComposerForSlot("ch_a")
    const viewScroll = mountWide(
      <OpenerHarness
        paneContent={{
          key: "block:code-scroll",
          title: "Code A",
          icon: "code",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (close) => (
            <CodeBlockSheet open onOpenChange={(next) => { if (!next) close() }} code="const z = 3" language="ts" />
          ),
        }}
        secondaryContent={{
          key: "block:code-other",
          title: "Code B",
          icon: "code",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (close) => (
            <CodeBlockSheet open onOpenChange={(next) => { if (!next) close() }} code="const w = 4" language="ts" />
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(viewScroll.container)
    const scrollCode = viewScroll.container.querySelector("code")!
    act(() => { selectRange(scrollCode.firstChild!, 0, scrollCode.firstChild!, 5) })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()

    // Capture-phase scroll on descendant ScrollAreaViewport dismisses pill
    const viewport = viewScroll.container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
    fireEvent.scroll(viewport)
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Switching right tab clears active pill on hidden tab
    act(() => { selectRange(scrollCode.firstChild!, 0, scrollCode.firstChild!, 5) })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open Secondary Pane" }))
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
  })

  it("enforces single-pill mutual exclusion between primary list and side pane", () => {
    registerComposerForSlot("ch_a")
    function PrimaryListWithSelection() {
      const scrollerRef = useRef<HTMLDivElement>(null)
      const state = useMessageSelectionQuote({
        containerRef: scrollerRef,
        enabled: true,
        hoverCapable: true,
        resolveMessage: (id) => (
          id === "m_a" ? { id: "m_a", authorName: "Alice", text: "Primary text" } : null
        ),
        onQuote: vi.fn(),
      })
      return (
        <div
          ref={(el) => {
            (scrollerRef as { current: HTMLDivElement | null }).current = el
            if (el) el.getBoundingClientRect = () => new DOMRect(0, 0, 400, 720)
          }}
        >
          {state.selectionQuote && (
            <SelectionQuotePill quote={state.selectionQuote} hoverCapable onQuote={state.quoteSelection} />
          )}
          <div data-msg-id="m_a">
            <MessageBody messageId="m_a" text="Primary message line" />
          </div>
        </div>
      )
    }

    const view = mountWide(
      <OpenerHarness
        primaryChildren={<PrimaryListWithSelection />}
        paneContent={{
          key: "attachment:md-1",
          title: "notes.md",
          icon: "file",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (
            <div data-sidepane-quote-body="markdown">
              <MessageBody text="Sidepane markdown line" />
            </div>
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(view.container)

    const primaryText = view.container.querySelector('[data-msg-id="m_a"] p')!.firstChild!
    act(() => { selectRange(primaryText, 0, primaryText, 7, new DOMRect(40, 120, 120, 20)) })
    expect(screen.getAllByTestId(tid.messageSelectionQuotePill)).toHaveLength(1)

    const sideText = view.container.querySelector('[data-sidepane-quote-body="markdown"] p')!.firstChild!
    act(() => { selectRange(sideText, 0, sideText, 8, new DOMRect(480, 140, 140, 22)) })
    expect(screen.getAllByTestId(tid.messageSelectionQuotePill)).toHaveLength(1)
  })

  it("threads quoteSource from AttachmentCard into openPane", () => {
    const openSpy = vi.fn<(content: DesktopPaneContent) => void>()
    renderCommunity(
      <DesktopPaneContext value={openSpy}>
        <div data-channel-id="ch_a">
          <MessageBlockActionsContext value={{
            enabled: true,
            messageId: "m_a",
            messageSeq: 42,
            authorId: "u_1",
            authorName: "Alice",
          }}>
            <AttachmentCard
              attachment={{
                id: "att_1",
                kind: "file",
                name: "spec.md",
                url: "/api/files/att_1",
                size: "2 KB",
              }}
              onPreview={vi.fn()}
            />
          </MessageBlockActionsContext>
        </div>
      </DesktopPaneContext>,
    )
    fireEvent.click(screen.getByTestId(tid.attachmentCard("spec.md")))
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
      key: "attachment:att_1",
      quoteSource: expect.objectContaining({
        messageId: "m_a",
        messageSeq: 42,
        channelId: "ch_a",
        authorId: "u_1",
        authorName: "Alice",
      }),
    }))
  })

  it("unregisters Composer from slotComposers while multi-select selectionActive is true", () => {
    function SelectionToggleButton() {
      const slot = useConversationFooterSlot()
      return (
        <button
          type="button"
          onClick={() => slot?.setSelectionActive(!slot.selectionActive)}
        >
          Toggle Select Mode
        </button>
      )
    }

    renderCommunity(
      <ConversationActivityContext value={true}>
        <ConversationFooterSlotProvider>
          <SelectionToggleButton />
          <Composer
            channel="general"
            context="channel"
            members={[]}
            sendContract="accepted"
            onAcceptSend={() => true}
            deferEditorMount
            draftKey="srv_1/ch_a"
          />
        </ConversationFooterSlotProvider>
      </ConversationActivityContext>,
    )

    expect(getActiveSlotComposer("home")?.channelId).toBe("ch_a")
    fireEvent.click(screen.getByRole("button", { name: "Toggle Select Mode" }))
    expect(getActiveSlotComposer("home")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Toggle Select Mode" }))
    expect(getActiveSlotComposer("home")?.channelId).toBe("ch_a")
  })

  it("handles iframe blur timer, pill pointer hold, outside pointerdown, resize, and hidden visibility", () => {
    vi.useFakeTimers()
    try {
      registerComposerForSlot("ch_a")
      const clearSelection = vi.fn()
      const hostRef: { current: ReturnType<typeof useMessageSelectionQuoteHost> } = { current: null }

      const view = mountWide(
        <OpenerHarness
          paneContent={{
            key: "attachment:html-blur",
            title: "blur-test.html",
            icon: "html",
            quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
            body: <MockHtmlPaneBody title="blur-test.html" onHost={(h) => { hostRef.current = h }} />,
          }}
        />,
      )
      fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
      mockPaneGeometry(view.container)
      const frame = view.container.querySelector("iframe")!
      const reportActive = () => act(() => {
        hostRef.current?.reportIframeSelection({
          frame,
          selection: {
            kind: "active",
            text: "Selected line",
            rect: { top: 40, left: 20, right: 160, bottom: 60, width: 140, height: 20 },
          },
          clearSelection,
        })
      })

      // Blur dismissal waits for grace period unless pointer holds pill
      reportActive()
      const pill = screen.getByTestId(tid.messageSelectionQuotePill)
      fireEvent.pointerDown(pill)
      act(() => {
        hostRef.current?.reportIframeSelection({
          frame,
          selection: { kind: "clear", reason: "blur" },
          clearSelection,
        })
      })
      expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
      fireEvent(window, new Event("pointerup"))
      act(() => { vi.advanceTimersByTime(200) })
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // Direct blur without pill pointer hold dismisses after blur grace delay
      reportActive()
      act(() => {
        hostRef.current?.reportIframeSelection({
          frame,
          selection: { kind: "clear", reason: "blur" },
          clearSelection,
        })
      })
      act(() => { vi.advanceTimersByTime(300) })
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // Clear selection event dismisses immediately
      reportActive()
      act(() => {
        hostRef.current?.reportIframeSelection({
          frame,
          selection: { kind: "clear", reason: "selection" },
          clearSelection,
        })
      })
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // Outside pointerdown dismisses active iframe pill
      reportActive()
      fireEvent.pointerDown(document.body)
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // Window resize dismisses active iframe pill
      reportActive()
      fireEvent(window, new Event("resize"))
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // clearIframeSelection dismisses active frame pill
      reportActive()
      act(() => { hostRef.current?.clearIframeSelection(frame) })
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

      // Touch cancel on pill clears pending blur dismiss
      reportActive()
      fireEvent.touchStart(screen.getByTestId(tid.messageSelectionQuotePill))
      act(() => {
        hostRef.current?.reportIframeSelection({
          frame,
          selection: { kind: "clear", reason: "blur" },
          clearSelection,
        })
      })
      fireEvent(window, new Event("touchcancel"))
      expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it("threads quoteSource from MarkdownTableBlock and MarkdownCodeBlock into openPane", () => {
    const openSpy = vi.fn<(content: DesktopPaneContent) => void>()
    const md = [
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "```ts",
      "const k = 9",
      "```",
    ].join("\n")
    renderCommunity(
      <DesktopPaneContext value={openSpy}>
        <div data-channel-id="ch_a">
          <MessageBlockActionsContext value={{
            enabled: true,
            messageId: "m_a",
            messageSeq: 42,
            authorId: "u_1",
            authorName: "Alice",
          }}>
            <MessageBody messageId="m_a" text={md} />
          </MessageBlockActionsContext>
        </div>
      </DesktopPaneContext>,
    )
    const buttons = screen.getAllByRole("button", { name: "Open in side panel" })
    expect(buttons.length).toBeGreaterThanOrEqual(2)
    fireEvent.click(buttons[0]!)
    fireEvent.click(buttons[1]!)
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
      icon: "table",
      quoteSource: expect.objectContaining({
        messageId: "m_a",
        messageSeq: 42,
        channelId: "ch_a",
        authorId: "u_1",
        authorName: "Alice",
      }),
    }))
    expect(openSpy).toHaveBeenCalledWith(expect.objectContaining({
      icon: "code",
      quoteSource: expect.objectContaining({
        messageId: "m_a",
        messageSeq: 42,
        channelId: "ch_a",
        authorId: "u_1",
        authorName: "Alice",
      }),
    }))
  })

  it("degrades cleanly when AttachmentPreviewSheet renders standalone outside DesktopChatPane", async () => {
    registerComposerForSlot("ch_a")
    mocks.fetchAttachment.mockResolvedValue(
      new Response("```ts\nconst standalone = 1\n```", {
        status: 200,
        headers: { "content-type": "text/markdown" },
      }),
    )
    renderCommunity(
      <AttachmentPreviewSheet
        open
        quoteSource={{ messageId: "m_a", channelId: "ch_a", messageSeq: 42 }}
        attachment={{
          id: "att_standalone",
          kind: "file",
          name: "standalone.md",
          url: "/api/files/att_standalone",
          size: "1 KB",
        }}
        onOpenChange={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(screen.getByText(/const standalone = 1/)).toBeInTheDocument()
    })
    expect(screen.queryByRole("button", { name: "Quote block" })).toBeNull()
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
  })

  it("handles desktop drag-select lifecycle, collapsed clear, getClientRects union, and visibilitychange", () => {
    registerComposerForSlot("ch_a")
    const clearA = vi.fn()
    const clearB = vi.fn()
    const hostRef: { current: ReturnType<typeof useMessageSelectionQuoteHost> } = { current: null }

    const view = mountWide(
      <OpenerHarness
        paneContent={{
          key: "attachment:drag-1",
          title: "drag.md",
          icon: "file",
          quoteSource: { messageId: "m_a", channelId: "ch_a", messageSeq: 42 },
          body: (
            <div>
              <div data-sidepane-quote-body="code" data-code-language="ts">
                <code>alpha<br />beta</code>
              </div>
              <MockHtmlPaneBody title="frame-a.html" onHost={(h) => { hostRef.current = h }} />
              <div data-sidepane-quote-body="html">
                <iframe
                  ref={(el) => {
                    if (el) el.getBoundingClientRect = () => new DOMRect(420, 480, 500, 200)
                  }}
                  title="frame-b.html"
                />
              </div>
            </div>
          ),
        }}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Open Primary Pane" }))
    mockPaneGeometry(view.container)

    const codeBody = view.container.querySelector<HTMLElement>('[data-sidepane-quote-body="code"]')!
    const alphaNode = codeBody.querySelector("code")!.firstChild!
    const betaNode = codeBody.querySelector("code")!.lastChild!

    // Desktop drag: pointerdown defers pill until pointerup, getClientRects fallback computes union rect
    fireEvent.pointerDown(codeBody)
    act(() => {
      const sel = window.getSelection()!
      sel.removeAllRanges()
      const range = document.createRange()
      range.setStart(alphaNode, 0)
      range.setEnd(betaNode, 4)
      range.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
      range.getClientRects = () => [
        new DOMRect(480, 120, 80, 18),
        new DOMRect(470, 140, 110, 18),
      ] as unknown as DOMRectList
      sel.addRange(range)
      fireEvent(document, new Event("selectionchange"))
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    fireEvent(window, new Event("pointerup"))
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()

    // New pointerdown inside clears previous pill, pointercancel re-syncs
    fireEvent.pointerDown(codeBody)
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    fireEvent(window, new Event("pointercancel"))
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()

    // Collapsed selectionchange clears DOM pill
    act(() => {
      window.getSelection()?.removeAllRanges()
      fireEvent(document, new Event("selectionchange"))
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // Reporting iframe selection clears previous iframe & DOM selection; hidden visibility clears iframe pill
    const [frameA, frameB] = Array.from(view.container.querySelectorAll("iframe"))
    act(() => { selectRange(alphaNode, 0, alphaNode, 5) })
    act(() => {
      hostRef.current?.reportIframeSelection({
        frame: frameA!,
        selection: {
          kind: "active",
          text: "From frame A",
          rect: { top: 20, left: 20, right: 120, bottom: 40, width: 100, height: 20 },
        },
        clearSelection: clearA,
      })
    })
    expect(screen.getByTestId(tid.messageSelectionQuotePill)).toBeInTheDocument()
    act(() => {
      hostRef.current?.reportIframeSelection({
        frame: frameB!,
        selection: {
          kind: "active",
          text: "From frame B",
          rect: { top: 20, left: 20, right: 120, bottom: 40, width: 100, height: 20 },
        },
        clearSelection: clearB,
      })
    })
    expect(clearA).toHaveBeenCalledTimes(1)

    // Clipped-out iframe selection clears active iframe quote
    act(() => {
      hostRef.current?.reportIframeSelection({
        frame: frameB!,
        selection: {
          kind: "active",
          text: "Scrolled offscreen",
          rect: { top: -80, left: 20, right: 120, bottom: -50, width: 100, height: 30 },
        },
        clearSelection: clearB,
      })
    })
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()

    // document.hidden dismisses active iframe pill
    act(() => {
      hostRef.current?.reportIframeSelection({
        frame: frameA!,
        selection: {
          kind: "active",
          text: "Visible again",
          rect: { top: 20, left: 20, right: 120, bottom: 40, width: 100, height: 20 },
        },
        clearSelection: clearA,
      })
    })
    const hiddenDesc = Object.getOwnPropertyDescriptor(document, "hidden")
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
    fireEvent(document, new Event("visibilitychange"))
    expect(screen.queryByTestId(tid.messageSelectionQuotePill)).toBeNull()
    if (hiddenDesc) Object.defineProperty(document, "hidden", hiddenDesc)
    else Object.defineProperty(document, "hidden", { configurable: true, get: () => false })
  })

  it("omits quoteSource on AttachmentCard without message context and invokes openPane body close callbacks", () => {
    const openSpy = vi.fn<(content: DesktopPaneContent) => void>()
    renderCommunity(
      <DesktopPaneContext value={openSpy}>
        <AttachmentCard
          attachment={{
            id: "att_plain",
            kind: "file",
            name: "plain.txt",
            url: "/api/files/att_plain",
            size: "1 KB",
          }}
          onPreview={vi.fn()}
        />
      </DesktopPaneContext>,
    )
    fireEvent.click(screen.getByTestId(tid.attachmentCard("plain.txt")))
    expect(openSpy).toHaveBeenCalledTimes(1)
    const opened = openSpy.mock.calls[0]![0]!
    expect(opened.quoteSource).toBeUndefined()
    const closeSpy = vi.fn()
    const bodyNode = typeof opened.body === "function" ? opened.body(closeSpy) : null
    expect(bodyNode).not.toBeNull()
  })
})
