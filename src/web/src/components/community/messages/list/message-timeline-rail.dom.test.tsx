import React, { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, fireEvent } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import type { Msg } from "@/lib/community/models/message"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import type { VirtualizerScrollBridge } from "@/hooks/community/use-conversation-scroll-geometry"
import * as timelineModel from "@/lib/community/messages/message-timeline"
import { useMessageTimeline } from "@/hooks/community/use-message-timeline"
import { MessageOverlayHostProvider } from "../message-overlay-host"
import { MessageTimelineRail, MessageTimelineSlot } from "./message-timeline-rail"
import { flushAnalyticsEvents, resetAnalyticsFoundationForTests } from "@/lib/analytics-foundation"
import type { BotTask } from "@/lib/community/models/bot-task"
import { tid } from "@/lib/community/testids"

vi.mock("@/lib/community-db/projections", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalCommunityIdentity: (userId: string | null | undefined) => (
    userId === "u-maya"
      ? { userId, name: "Maya", discriminator: "", avatar: "M", avatarVersion: 0 }
      : userId === "u-jordan"
        ? { userId, name: "Jordan", discriminator: "", avatar: "J", avatarVersion: 0 }
        : userId === "u-me"
          ? { userId, name: "Viewer", discriminator: "", avatar: "V", avatarVersion: 0 }
          : undefined
  ),
  useCanonicalCommunityProfile: (userId: string | null | undefined) => (
    userId === "u-maya"
      ? { userId, name: "Maya", discriminator: "", avatar: "M", avatarVersion: 0 }
      : userId === "u-jordan"
        ? { userId, name: "Jordan", discriminator: "", avatar: "J", avatarVersion: 0 }
        : userId === "u-me"
          ? { userId, name: "Viewer", discriminator: "", avatar: "V", avatarVersion: 0 }
          : undefined
  ),
}))

vi.mock("@/components/community/social/community-invite-card", () => ({
  CommunityInviteCard: () => React.createElement("div", { "data-testid": "forbidden-invite-card" }, "Invite"),
}))

let observedCallbacks: Array<(entries: ResizeObserverEntry[]) => void> = []

class FakeResizeObserver {
  private cb: (entries: ResizeObserverEntry[]) => void
  constructor(cb: (entries: ResizeObserverEntry[]) => void) {
    this.cb = cb
    observedCallbacks.push(cb)
  }
  observe(el: Element) {
    this.cb([{ contentRect: { width: el.clientWidth, height: el.clientHeight } } as ResizeObserverEntry])
  }
  unobserve() {}
  disconnect() {
    observedCallbacks = observedCallbacks.filter((item) => item !== this.cb)
  }
}

function triggerContainerResize(width: number, height: number) {
  for (const cb of observedCallbacks) {
    cb([{ contentRect: { width, height } } as ResizeObserverEntry])
  }
}

const SAMPLE_MESSAGES: Msg[] = [
  { id: "m1", type: "chat", seq: 1, authorId: "u-maya", authorName: "Maya", content: "Root topic for quote chain", createdAt: "2026-12-21T10:00:00.000Z" },
  {
    id: "m2",
    type: "chat",
    seq: 2,
    authorId: "u-alex",
    authorName: "Alex",
    content: "First quote reply",
    replyTo: { id: "m1", authorId: "u-maya", authorName: "Maya", text: "Root topic for quote chain" },
    createdAt: "2026-12-21T10:01:00.000Z",
  },
  {
    id: "m3",
    type: "chat",
    seq: 3,
    authorId: "u-sam",
    authorName: "Sam",
    content: "Latest reply in chain",
    replyTo: { id: "m2", authorId: "u-alex", authorName: "Alex", text: "First quote reply" },
    createdAt: "2026-12-21T10:02:00.000Z",
  },
  {
    id: "m4",
    type: "chat",
    seq: 4,
    authorId: "u-jordan",
    authorName: "Jordan",
    content: "Opened a standalone side thread",
    thread: {
      id: "th-1",
      name: "Scroll budget notes",
      messageCount: 6,
      participants: [
        { id: "u-jordan", name: "Jordan", avatar: null, avatarVersion: 0 },
        { id: "u-priya", name: "Priya", avatar: null, avatarVersion: 0 },
      ],
    },
    createdAt: "2026-12-21T10:05:00.000Z",
  },
  {
    id: "m5",
    type: "chat",
    seq: 5,
    authorId: "u-me",
    authorName: "Viewer",
    content: "My standalone note without replies",
    createdAt: "2026-12-21T10:08:00.000Z",
  },
]

const toFlatItems = (messages: readonly Msg[]): FlatItem[] =>
  messages.map((m) => ({ kind: "message" as const, key: m.id, m: { ...m, grouped: false } }))

function createBridge(firstVisibleIndexRef: { current: number }, itemCount: number): VirtualizerScrollBridge {
  return {
    getTotalSize: () => itemCount * 200,
    getListTopOffset: () => 0,
    getItemBounds: (i) => ({ start: i * 200, end: (i + 1) * 200, size: 200 }),
    findFirstMessageAtOrBelow: () => firstVisibleIndexRef.current,
    findLastIndexAbove: () => Math.min(itemCount - 1, firstVisibleIndexRef.current),
    estimatePrefixHeight: () => 0,
    syncScrollOffset: () => {},
    setTransientPinKeys: () => {},
  }
}

function Harness({
  messages = SAMPLE_MESSAGES,
  items = toFlatItems(messages),
  enabled = true,
  ready = true,
  initialWidth = 720,
  initialHeight = 640,
  capsuleHeight = 40,
  firstVisibleIndexRef = { current: items.length - 1 },
  onJump = vi.fn(),
  onOpenTask,
  botTasksByMessageId,
}: {
  messages?: readonly Msg[]
  items?: readonly FlatItem[]
  enabled?: boolean
  ready?: boolean
  initialWidth?: number
  initialHeight?: number
  capsuleHeight?: number
  firstVisibleIndexRef?: { current: number }
  onJump?: (id: string, seq?: number) => void
  onOpenTask?: (task: BotTask) => void
  botTasksByMessageId?: ReadonlyMap<string, BotTask>
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  const [bridge] = useState(() => createBridge(firstVisibleIndexRef, items.length))
  const timeline = useMessageTimeline({
    messages,
    items,
    viewerUserId: "u-me",
    botTasksByMessageId,
    scrollRef,
    virtualizerBridge: bridge,
    capsuleHeight,
    scopeKey: "channel:1",
    enabled,
    ready,
    onJump,
  })

  return (
    <QueryClientProvider client={queryClient}>
      <MessageOverlayHostProvider scrollRef={scrollRef}>
        <div
          data-reserve-slot={timeline.reserveSlot ? "true" : "false"}
          ref={(node) => {
            if (node) {
              Object.defineProperty(node, "clientWidth", { configurable: true, value: initialWidth })
              Object.defineProperty(node, "clientHeight", { configurable: true, value: initialHeight })
            }
            timeline.containerRef(node)
          }}
        >
          <div
            ref={(node) => {
              if (node) {
                Object.defineProperty(node, "clientHeight", { configurable: true, value: initialHeight })
                Object.defineProperty(node, "scrollHeight", { configurable: true, value: Math.max(initialHeight + 500, items.length * 200) })
              }
              scrollRef.current = node
            }}
            data-testid="mock-scroller"
          />
          <MessageTimelineRail timeline={timeline} capsuleHeight={capsuleHeight} onOpenTask={onOpenTask} />
        </div>
      </MessageOverlayHostProvider>
    </QueryClientProvider>
  )
}

describe("MessageTimelineRail & useMessageTimeline", () => {
  const originalResizeObserver = globalThis.ResizeObserver

  beforeEach(() => {
    vi.useFakeTimers()
    observedCallbacks = []
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    globalThis.ResizeObserver = originalResizeObserver
  })

  it("performs zero timeline tree computation when disabled or narrower than 512px and preserves desktop slot while not ready", () => {
    const spy = vi.spyOn(timelineModel, "buildMessageTimeline")

    const mobile = renderCommunity(<Harness enabled={false} initialWidth={720} />)
    expect(mobile.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    expect(spy).not.toHaveBeenCalled()
    mobile.unmount()

    const selectModeView = renderCommunity(<Harness enabled ready={false} initialWidth={720} />)
    expect(selectModeView.container.querySelector('[data-reserve-slot="true"]')).not.toBeNull()
    expect(selectModeView.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    expect(spy).not.toHaveBeenCalled()
    selectModeView.unmount()

    const narrow = renderCommunity(<Harness enabled initialWidth={460} />)
    expect(narrow.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    expect(spy).not.toHaveBeenCalled()

    act(() => { triggerContainerResize(620, 640) })
    expect(narrow.container.querySelector('[data-slot="message-timeline-rail"]')).not.toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)

    act(() => { triggerContainerResize(480, 640) })
    expect(narrow.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    narrow.unmount()
  })

  it("renders real read-only Message previews safely with 0 iframes, 0 remote/duplicate images, uncached external author, and safe short-pane clamp", () => {
    const richMessages: Msg[] = [
      {
        id: "m-rich",
        type: "chat",
        seq: 1,
        authorId: "u-maya",
        authorName: "Maya",
        content: "Check https://alook.ai/c/invite/tok123\n```mermaid\ngraph TD\nA-->B\n```",
        attachments: [
          { id: "att-img", kind: "image", name: "shot.png", contentType: "image/png", sizeBytes: 1024, url: "https://cdn.example.test/shot.png", width: 800, height: 600 },
          { id: "att-html", kind: "file", name: "demo.html", contentType: "text/html", size: "512 B", sizeBytes: 512, url: "https://cdn.example.test/demo.html" },
        ],
        embeds: [{ title: "Embed card", desc: "Should not fetch", image: { url: "https://cdn.example.test/og.png" } }],
        createdAt: "2026-12-21T10:00:00.000Z",
      },
      {
        id: "m-rich-reply",
        type: "chat",
        seq: 2,
        authorId: "u-alex",
        authorName: "Alex",
        content: "Looks good",
        replyTo: { id: "m-rich", authorId: "u-maya", authorName: "Maya", text: "Check" },
        createdAt: "2026-12-21T10:01:00.000Z",
      },
      {
        id: "m-ext-reply",
        type: "chat",
        seq: 3,
        authorId: "u-sam",
        authorName: "Sam",
        content: "Replying to uncached external root",
        replyTo: { id: "m-ext-0", authorId: "u-uncached", authorName: "Elena", text: "Earlier uncached root" },
        createdAt: "2026-12-21T10:02:00.000Z",
      },
      {
        id: "m-deleted-root",
        type: "chat",
        seq: 4,
        authorId: "u-maya",
        authorName: "Maya",
        content: "Secret deleted content",
        deletedAt: "2026-12-21T10:03:00.000Z",
        createdAt: "2026-12-21T10:02:30.000Z",
      },
      {
        id: "m-deleted-reply",
        type: "chat",
        seq: 5,
        authorId: "u-alex",
        authorName: "Alex",
        content: "Still discussing it",
        replyTo: { id: "m-deleted-root", authorId: "u-maya", authorName: "Maya", text: "Secret deleted content" },
        createdAt: "2026-12-21T10:03:30.000Z",
      },
    ]

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    const view = renderCommunity(<Harness messages={richMessages} initialHeight={140} capsuleHeight={40} />)
    const ticks = view.container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')
    expect(ticks).toHaveLength(3)

    // 1. Rich root preview strips attachments/embeds/invites/mermaid & avoids getBoundingClientRect / <Message>
    rectSpy.mockClear()
    fireEvent.pointerEnter(ticks[0]!, { pointerType: "mouse" })
    expect(rectSpy).not.toHaveBeenCalled()
    const card = view.container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')!
    expect(card).toHaveClass("pointer-events-auto")
    expect(card.style.transform).toBe("translate3d(0, calc(50px - 50%), 0)")
    expect(card.querySelector('[data-community-message-body]')).toBeNull()
    expect(card.querySelector('[data-slot="timeline-preview-body"]')).toHaveClass("line-clamp-3")
    expect(card.querySelectorAll("iframe")).toHaveLength(0)
    expect(card.querySelectorAll("img")).toHaveLength(0)
    expect(card.querySelectorAll(`[data-testid="${tid.messageImage("m-rich", 0)}"]`)).toHaveLength(0)
    expect(card.querySelector('[data-testid="forbidden-invite-card"]')).toBeNull()
    expect(card.textContent).toContain("Maya")
    expect(card.textContent).toContain("1 reply")

    // 2. Uncached external root preserves authorName instead of "Deleted user"
    fireEvent.pointerEnter(ticks[1]!, { pointerType: "mouse" })
    const extCard = view.container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')!
    expect(extCard.textContent).toContain("Elena")
    expect(extCard.textContent).not.toContain("Deleted user")

    // 3. Soft-deleted root with live reply renders plain text without DeletedMessageRow / duplicate testid
    fireEvent.pointerEnter(ticks[2]!, { pointerType: "mouse" })
    const delCard = view.container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')!
    expect(delCard.textContent).toContain("Original message deleted")
    expect(delCard.querySelector(`[data-testid="${tid.messageDeleted("m-deleted-root")}"]`)).toBeNull()
    view.unmount()
  })

  it("renders participant avatars, unified reply count, Thread icon, omits empty footer, and dismisses preview immediately on click or Enter", () => {
    const onJump = vi.fn()
    const view = renderCommunity(<Harness onJump={onJump} />)
    const ticks = view.container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')
    expect(ticks).toHaveLength(3)

    // Quote chain preview
    fireEvent.pointerEnter(ticks[0]!, { pointerType: "mouse" })
    const card = view.container.querySelector('[data-slot="timeline-preview-card"]')!
    expect(card.textContent).toContain("2 replies")
    expect(card.textContent).not.toMatch(/Thread\s*\(/i)
    expect(card.textContent).toContain("Sam: Latest reply in chain")
    expect(card.querySelectorAll('[data-slot="timeline-preview-participants"] [data-slot="avatar"]')).toHaveLength(2)

    // Click immediately dismisses preview card
    fireEvent.click(ticks[0]!)
    expect(onJump).toHaveBeenCalledWith("m1", 1)
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    // Standalone Thread preview renders subtle EntityIcon before thread title
    fireEvent.pointerEnter(ticks[1]!, { pointerType: "mouse" })
    const threadTitle = view.container.querySelector('[data-slot="timeline-preview-thread-title"]')!
    expect(threadTitle.querySelector("svg")).not.toBeNull()
    expect(threadTitle.textContent).toContain("Scroll budget notes")
    expect(view.container.querySelector('[data-slot="timeline-preview-participants"]')?.textContent).toContain("6 replies")

    // Viewer standalone message omits footer completely
    fireEvent.pointerEnter(ticks[2]!, { pointerType: "mouse" })
    expect(view.container.querySelector('[data-slot="timeline-preview-participants"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="timeline-preview-thread-title"]')).toBeNull()

    // Keyboard focus-visible + Enter dismisses preview card
    vi.spyOn(ticks[2]!, "matches").mockImplementation((sel: string) => sel === ":focus-visible")
    fireEvent.focus(ticks[2]!)
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).not.toBeNull()
    fireEvent.click(ticks[2]!)
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()
    view.unmount()
  })

  it("maps active anchor accurately across date dividers, collapsed folds, and >400 messages without mixing index spaces", () => {
    const messages: Msg[] = Array.from({ length: 430 }, (_, i) => ({
      id: `m-${i}`,
      type: "chat",
      seq: i + 1,
      authorId: i === 50 || i === 120 || i === 380 ? "u-me" : "u-peer",
      authorName: i === 50 || i === 120 || i === 380 ? "Viewer" : "Peer",
      content: `Message ${i}`,
      createdAt: "2026-12-21T10:00:00.000Z",
    }))

    // Inject 25 date dividers & collapsed folds so FlatItem[] index diverges significantly from messages[] index
    const items: FlatItem[] = []
    for (let i = 0; i < messages.length; i += 1) {
      if (i % 15 === 0) items.push({ kind: "divider", key: `div-${i}`, dateLabel: `Day ${i}`, newDivider: i === 120, messageId: messages[i]!.id })
      if (i % 40 === 5) items.push({ kind: "muted-fold", key: `fold-${i}`, groupId: `g-${i}`, label: "Muted", count: 3, messageIds: [] } as unknown as FlatItem)
      items.push({ kind: "message", key: messages[i]!.id, m: { ...messages[i]!, grouped: false } })
    }

    // Place viewport on standalone peer message m-125 (between anchors m-120 and m-380)
    const targetFlatIdx = items.findIndex((item) => item.kind === "message" && item.m.id === "m-125")
    expect(targetFlatIdx).toBeGreaterThan(125 + 10)

    const firstVisibleIndexRef = { current: targetFlatIdx }
    const view = renderCommunity(
      <Harness messages={messages} items={items} firstVisibleIndexRef={firstVisibleIndexRef} initialHeight={800} />,
    )
    act(() => { vi.advanceTimersByTime(150) })

    // m-120 (NOT m-380!) must be active despite FlatItem index being > 135
    const activeTick = view.container.querySelector('[data-slot="timeline-tick"][data-active="true"]')
    expect(activeTick?.getAttribute("data-timeline-anchor-id")).toBe("m-120")

    // Viewport on a divider row after m-120 resolves nearest message m-134 -> anchor m-120
    firstVisibleIndexRef.current = items.findIndex((item) => item.kind === "divider" && item.key === "div-135")
    fireEvent.scroll(view.getByTestId("mock-scroller"))
    act(() => { vi.advanceTimersByTime(150) })
    expect(view.container.querySelector('[data-slot="timeline-tick"][data-active="true"]')?.getAttribute("data-timeline-anchor-id")).toBe("m-120")

    // Viewport on message m-10 (older than the 400-message scan tail starting at index 30) clamps safely to earliest anchor m-50
    firstVisibleIndexRef.current = items.findIndex((item) => item.kind === "message" && item.m.id === "m-10")
    fireEvent.scroll(view.getByTestId("mock-scroller"))
    act(() => { vi.advanceTimersByTime(150) })
    expect(view.container.querySelector('[data-slot="timeline-tick"][data-active="true"]')?.getAttribute("data-timeline-anchor-id")).toBe("m-50")
    view.unmount()
  })

  it("supports keyboard roving toolbar, click-to-jump, descendant scroll sync, and wheel passthrough", () => {
    const onJump = vi.fn()
    const firstVisibleIndexRef = { current: 2 } // descendant m3 of root m1
    const view = renderCommunity(<Harness firstVisibleIndexRef={firstVisibleIndexRef} onJump={onJump} />)

    const toolbar = view.getByRole("toolbar", { name: "Conversation timeline" })
    expect(toolbar).toHaveAttribute("aria-orientation", "vertical")
    const ticks = view.container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')

    act(() => { vi.advanceTimersByTime(150) })
    expect(ticks[0]).toHaveAttribute("data-active", "true")
    expect(ticks[0]).toHaveAttribute("tabindex", "0")
    expect(ticks[1]).toHaveAttribute("tabindex", "-1")

    act(() => { ticks[0]!.focus() })
    fireEvent.keyDown(toolbar, { key: "ArrowDown" })
    expect(document.activeElement).toBe(ticks[1])
    fireEvent.keyDown(toolbar, { key: "End" })
    expect(document.activeElement).toBe(ticks[2])
    fireEvent.keyDown(toolbar, { key: "Home" })
    expect(document.activeElement).toBe(ticks[0])
    fireEvent.keyDown(toolbar, { key: "Escape" })
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    fireEvent.click(ticks[1]!)
    expect(onJump).toHaveBeenCalledWith("m4", 4)
    expect(ticks[1]).toHaveAttribute("data-active", "true")

    const scroller = view.getByTestId("mock-scroller")
    scroller.scrollTop = 100
    const rail = view.container.querySelector('[data-slot="message-timeline-rail"]')!
    fireEvent.wheel(rail, { deltaY: 120, deltaMode: 0 })
    expect(scroller.scrollTop).toBe(220)
    fireEvent.wheel(rail, { deltaY: 2, deltaMode: 1 })
    expect(scroller.scrollTop).toBe(252)

    fireEvent.wheel(scroller, { deltaY: -40 })
    fireEvent.scroll(scroller)
    act(() => { vi.advanceTimersByTime(150) })
    expect(ticks[0]).toHaveAttribute("data-active", "true")
    view.unmount()
  })

  it("resets stale narrow width across desktop -> narrow -> mobile -> desktop restore and uses CSS container-query slot reservation", () => {
    const view = renderCommunity(<Harness enabled initialWidth={880} />)
    expect(view.container.querySelector('[data-reserve-slot="true"]')).not.toBeNull()

    // Narrow desktop pane (< 512px) drops reserveSlot to false
    act(() => { triggerContainerResize(500, 800) })
    expect(view.container.querySelector('[data-reserve-slot="false"]')).not.toBeNull()
    expect(view.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()

    // Mobile breakpoint disables timeline and disconnects ResizeObserver (clearing stale 500px width)
    view.rerender(<Harness enabled={false} initialWidth={70} />)
    expect(view.container.querySelector('[data-reserve-slot="false"]')).not.toBeNull()

    // Restoring desktop breakpoint must NOT stay stuck on stale 500px (< 512px) width
    view.rerender(<Harness enabled initialWidth={880} />)
    expect(view.container.querySelector('[data-reserve-slot="true"]')).not.toBeNull()
    view.unmount()

    function SlotHarness({ embedded = false }: { embedded?: boolean }) {
      const scrollRef = useRef<HTMLDivElement | null>(null)
      const containerRef = useRef<HTMLDivElement | null>(null)
      const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
      return (
        <QueryClientProvider client={queryClient}>
          <MessageOverlayHostProvider scrollRef={scrollRef}>
            <div ref={containerRef} className="@container/message-stream">
              <div ref={scrollRef} />
              <MessageTimelineSlot
                messages={SAMPLE_MESSAGES}
                items={toFlatItems(SAMPLE_MESSAGES)}
                viewerUserId="u-me"
                scrollRef={scrollRef}
                containerRef={containerRef}
                capsuleHeight={0}
                scopeKey="channel:slot"
                embedded={embedded}
                ready
                defaultWide
                onJump={vi.fn()}
              />
            </div>
          </MessageOverlayHostProvider>
        </QueryClientProvider>
      )
    }

    const slotView = renderCommunity(<SlotHarness />)
    const slot = slotView.container.querySelector<HTMLElement>('[data-slot="message-timeline-slot"]')
    expect(slot).not.toBeNull()
    expect(slot).toHaveClass("hidden", "w-7", "shrink-0", "sm:@[512px]/message-stream:flex")
    // Before ResizeObserver reports >= 512px, rail ticks stay unmounted while CSS reserves slot width synchronously
    expect(slotView.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    slotView.unmount()

    const embeddedView = renderCommunity(<SlotHarness embedded />)
    expect(embeddedView.container.querySelector('[data-slot="message-timeline-slot"]')).toBeNull()
    embeddedView.unmount()
  })

  it("renders Bot Task semantic status dot and preview status badge on timeline ticks", () => {
    const botTasksByMessageId = new Map([
      ["m4", {
        id: "m4", messageId: "m4", channelId: "ch1", title: "Ship phase 2", status: "blocked" as const,
        latestNote: "Waiting on Gus", createdAt: "2026-12-21T10:03:00.000Z", updatedAt: "2026-12-21T10:05:00.000Z", participants: [],
      }],
    ])
    const view = renderCommunity(<Harness botTasksByMessageId={botTasksByMessageId} />)
    const tick = view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-tick"][data-timeline-anchor-id="m4"]')
    expect(tick).not.toBeNull()
    expect(tick?.getAttribute("data-task-status")).toBe("blocked")
    expect(tick?.getAttribute("aria-label")).toContain("Blocked task")
    const dot = tick?.querySelector('[data-slot="timeline-tick-task-dot"]')
    expect(dot?.getAttribute("data-task-status")).toBe("blocked")

    fireEvent.pointerEnter(tick!, { pointerType: "mouse" })
    const previewTask = view.container.querySelector('[data-slot="timeline-preview-task"]')
    expect(previewTask?.textContent).toContain("Blocked")
    expect(previewTask?.textContent).toContain("Waiting on Gus")
    view.unmount()
  })

  it("keeps preview open across hover bridge + grace delay, opens Task on click with zero-PII telemetry, collapses blank lines (incl. CJK), and keeps blocked dot stable on scroll", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn((_url: string | URL, _data?: BodyInit | null) => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: sendBeacon })

    const manyMessages: Msg[] = Array.from({ length: 28 }, (_, i) => ({
      id: `ms-${i + 1}`,
      type: "chat",
      seq: i + 1,
      authorId: "u-me",
      authorName: "Maya",
      content: i === 6
        // cjk-fixture: verify multi-paragraph CJK blank lines collapse before line-clamp-3
        ? "@Mira#6011 包括比如说 server daemon侧的埋点\n\n\n\n比如api的端到端延时\n\n第三段完整保留"
        : `Checkpoint message ${i + 1}`,
      createdAt: `2026-12-21T10:${String(i).padStart(2, "0")}:00.000Z`,
    }))
    const blockedTask: BotTask = {
      id: "ms-7",
      messageId: "ms-7",
      channelId: "ch1",
      title: "Daemon telemetry audit",
      status: "blocked",
      latestNote: "Need visual sign-off",
      blockedBy: [{ id: "u-owner", name: "Lin" }],
      createdAt: "2026-12-21T10:06:00.000Z",
      updatedAt: "2026-12-21T10:25:00.000Z",
      participants: [{
        botId: "b-mira",
        botName: "Mira",
        status: "blocked",
        latestNote: "Need visual sign-off",
        blockedBy: [{ id: "u-owner", name: "Lin" }],
        createdAt: "2026-12-21T10:06:00.000Z",
        updatedAt: "2026-12-21T10:25:00.000Z",
      }],
    }
    const onJump = vi.fn()
    const onOpenTask = vi.fn()
    const firstVisibleIndexRef = { current: 27 }
    const view = renderCommunity(
      <Harness
        messages={manyMessages}
        botTasksByMessageId={new Map([["ms-7", blockedTask]])}
        initialHeight={260}
        firstVisibleIndexRef={firstVisibleIndexRef}
        onJump={onJump}
        onOpenTask={onOpenTask}
      />,
    )

    const getSampledIds = () =>
      [...view.container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')].map((b) =>
        b.getAttribute("data-timeline-anchor-id"),
      )
    const idsBeforeScroll = getSampledIds()
    expect(idsBeforeScroll).toContain("ms-7")

    // Scrolling top -> middle -> bottom must never remove or replace the blocked tick
    const scroller = view.getByTestId("mock-scroller")
    for (const [top, visibleIdx] of [[0, 0], [1200, 12], [4800, 27]] as const) {
      firstVisibleIndexRef.current = visibleIdx
      scroller.scrollTop = top
      fireEvent.scroll(scroller)
      act(() => { vi.advanceTimersByTime(150) })
      expect(getSampledIds()).toEqual(idsBeforeScroll)
      expect(view.container.querySelector('[data-slot="timeline-tick-task-dot"][data-task-status="blocked"]')).not.toBeNull()
    }

    // Hover blocked tick -> verify collapsed blank lines & #NNNN stripped & line-clamp-3
    const blockedTick = view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-tick"][data-timeline-anchor-id="ms-7"]')!
    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    const card = view.container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')!
    expect(card.querySelector('[data-slot="timeline-preview-bridge"]')).not.toBeNull()
    const body = card.querySelector<HTMLElement>('[data-slot="timeline-preview-body"]')!
    expect(body).toHaveClass("line-clamp-3")
    expect(body.textContent).not.toContain("#6011")
    expect(body.textContent).not.toContain("\n\n")
    expect(body.textContent).toContain("@Mira")

    // Leaving toolbar and entering card before 200ms keeps card open
    const toolbar = view.container.querySelector('[role="toolbar"]')!
    fireEvent.pointerLeave(toolbar)
    act(() => { vi.advanceTimersByTime(100) })
    fireEvent.pointerEnter(card)
    act(() => { vi.advanceTimersByTime(250) })
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).not.toBeNull()

    // Clicking Task block opens TaskDetail, dismisses preview, and emits zero-PII telemetry
    const taskBtn = card.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-task-button"]')!
    expect(taskBtn.textContent).toContain("Waiting on")
    expect(taskBtn.textContent).toContain("Lin")
    fireEvent.click(taskBtn)
    expect(onOpenTask).toHaveBeenCalledWith(blockedTask)
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    // Clicking message body inside card jumps to message and emits timeline.jump (timeline_preview)
    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    const msgBtn = view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-message-button"]')!
    fireEvent.click(msgBtn)
    expect(onJump).toHaveBeenCalledWith("ms-7", 7)
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    // Leaving card without re-entering dismisses after 200ms grace delay; Escape dismisses immediately
    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    const reopened = view.container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')!
    fireEvent.keyDown(reopened, { key: "Escape" })
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    fireEvent.pointerLeave(view.container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')!)
    act(() => { vi.advanceTimersByTime(220) })
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    flushAnalyticsEvents()
    expect(sendBeacon).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(await (sendBeacon.mock.calls[0]?.[1] as Blob).text()) as {
      events: Array<Record<string, unknown>>
    }
    expect(payload.events.map((e) => ({ name: e.name, surface: e.surface, target: e.target }))).toEqual([
      { name: "timeline.open_task", surface: "timeline_preview", target: "blocked" },
      { name: "timeline.jump", surface: "timeline_preview", target: "blocked" },
    ])
    for (const ev of payload.events) {
      expect(JSON.stringify(ev)).not.toContain("ms-7")
      expect(JSON.stringify(ev)).not.toContain("u-owner")
    }

    // Privacy opt-out suppresses timeline telemetry cleanly
    sendBeacon.mockClear()
    document.cookie = "alook_analytics_consent=v1.denied; Path=/"
    try {
      fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
      fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-task-button"]')!)
      flushAnalyticsEvents()
      expect(sendBeacon).not.toHaveBeenCalled()
    } finally {
      document.cookie = "alook_analytics_consent=; max-age=0; Path=/"
    }

    // Clicking Task block when onOpenTask is undefined emits zero timeline.open_task telemetry
    sendBeacon.mockClear()
    const noHandlerView = renderCommunity(
      <Harness
        messages={manyMessages}
        botTasksByMessageId={new Map([["ms-7", blockedTask]])}
        initialHeight={260}
      />,
    )
    fireEvent.pointerEnter(noHandlerView.container.querySelector<HTMLButtonElement>('[data-slot="timeline-tick"][data-timeline-anchor-id="ms-7"]')!, { pointerType: "mouse" })
    fireEvent.click(noHandlerView.container.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-task-button"]')!)
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()
    noHandlerView.unmount()

    view.unmount()
  })

  it("renders quiet hollow hold tick dot, ranks hold between running and done, and displays On hold badge in hover preview", () => {
    const holdTask: BotTask = {
      id: "m1",
      messageId: "m1",
      channelId: "ch-1",
      title: "Deferred billing export",
      status: "hold",
      latestNote: "Revisit after Q1 pricing",
      holdBy: [{ id: "u-lin", name: "Lin" }],
      createdAt: "2026-12-21T10:00:00.000Z",
      updatedAt: "2026-12-21T10:05:00.000Z",
      participants: [{ botId: "b1", botName: "Mira", status: "hold", holdBy: [{ id: "u-lin", name: "Lin" }], createdAt: "2026-12-21T10:00:00.000Z", updatedAt: "2026-12-21T10:05:00.000Z" }],
    }
    const doneTask: BotTask = { ...holdTask, id: "m2", messageId: "m2", status: "done" }
    const view = renderCommunity(
      <Harness
        messages={SAMPLE_MESSAGES}
        botTasksByMessageId={new Map([["m1", doneTask], ["m2", holdTask]])}
        initialHeight={260}
      />,
    )
    // m2 replies to m1 so both share anchor m1 -> hold outranks done
    const tick = view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-tick"][data-timeline-anchor-id="m1"]')!
    expect(tick.getAttribute("data-task-status")).toBe("hold")
    const dot = tick.querySelector('[data-slot="timeline-tick-task-dot"]')!
    expect(dot.getAttribute("data-task-status")).toBe("hold")

    fireEvent.pointerEnter(tick, { pointerType: "mouse" })
    const previewBadge = view.container.querySelector('[data-slot="timeline-preview-card"] [data-slot="task-status-badge"]')!
    expect(previewBadge.getAttribute("data-task-status")).toBe("hold")
    expect(previewBadge.textContent).toContain("On hold")
    const previewHeldBy = view.container.querySelector('[data-slot="timeline-preview-card"] [data-slot="timeline-preview-held-by"]')!
    expect(previewHeldBy.textContent).toContain("Held by")
    expect(previewHeldBy.textContent).toContain("Lin")
    view.unmount()
  })
})
