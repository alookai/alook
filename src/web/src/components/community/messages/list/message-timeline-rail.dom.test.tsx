import React, { useRef, useState } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { Msg } from "@/lib/community/models/message"
import type { FlatItem } from "@/lib/community/messages/message-list-items"
import type { VirtualizerScrollBridge } from "@/hooks/community/use-conversation-scroll-geometry"
import * as timelineModel from "@/lib/community/messages/message-timeline"
import { useMessageTimeline } from "@/hooks/community/use-message-timeline"
import { MessageTimelineRail } from "./message-timeline-rail"

vi.mock("../message", () => ({
  Message: ({ m, readOnly, compact, avatarSize }: { m: Msg; readOnly?: boolean; compact?: boolean; avatarSize?: number }) =>
    React.createElement(
      "div",
      {
        "data-testid": "reused-message-preview",
        "data-msg-read-only": readOnly ? "true" : "false",
        "data-compact": compact ? "true" : "false",
        "data-avatar-size": String(avatarSize ?? 40),
      },
      `${m.authorName ?? ""}: ${m.content ?? ""}`,
    ),
}))

vi.mock("@/lib/community-db/projections", () => ({
  useCanonicalCommunityIdentity: () => null,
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
  vi.advanceTimersByTime(20)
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

const SAMPLE_ITEMS: FlatItem[] = SAMPLE_MESSAGES.map((m) => ({
  kind: "message" as const,
  key: m.id,
  m: { ...m, grouped: false },
}))

function createBridge(firstVisibleIndexRef: { current: number }): VirtualizerScrollBridge {
  return {
    getTotalSize: () => 2000,
    getListTopOffset: () => 0,
    getItemBounds: (i) => ({ start: i * 200, end: (i + 1) * 200, size: 200 }),
    findFirstMessageAtOrBelow: () => firstVisibleIndexRef.current,
    findLastIndexAbove: () => Math.min(SAMPLE_ITEMS.length - 1, firstVisibleIndexRef.current + 1),
    estimatePrefixHeight: () => 0,
    syncScrollOffset: () => {},
    setTransientPinKeys: () => {},
  }
}

function Harness({
  enabled = true,
  initialWidth = 720,
  initialHeight = 640,
  firstVisibleIndexRef = { current: 4 },
  onJump = vi.fn(),
}: {
  enabled?: boolean
  initialWidth?: number
  initialHeight?: number
  firstVisibleIndexRef?: { current: number }
  onJump?: (id: string, seq?: number) => void
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [bridge] = useState(() => createBridge(firstVisibleIndexRef))
  const timeline = useMessageTimeline({
    messages: SAMPLE_MESSAGES,
    items: SAMPLE_ITEMS,
    viewerUserId: "u-me",
    scrollRef,
    virtualizerBridge: bridge,
    capsuleHeight: 40,
    scopeKey: "channel:1",
    enabled,
    onJump,
  })

  return (
    <div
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
            Object.defineProperty(node, "scrollHeight", { configurable: true, value: 2000 })
          }
          scrollRef.current = node
        }}
        data-testid="mock-scroller"
      />
      <MessageTimelineRail timeline={timeline} capsuleHeight={40} viewerUserId="u-me" />
    </div>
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

  it("performs zero timeline tree computation when disabled or narrower than 512px", () => {
    const spy = vi.spyOn(timelineModel, "buildMessageTimeline")

    const mobile = render(<Harness enabled={false} initialWidth={720} />)
    expect(mobile.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    expect(spy).not.toHaveBeenCalled()
    mobile.unmount()

    const narrow = render(<Harness enabled initialWidth={460} />)
    act(() => { vi.advanceTimersByTime(20) })
    expect(narrow.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    expect(spy).not.toHaveBeenCalled()

    act(() => { triggerContainerResize(620, 640) })
    expect(narrow.container.querySelector('[data-slot="message-timeline-rail"]')).not.toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)

    act(() => { triggerContainerResize(480, 640) })
    expect(narrow.container.querySelector('[data-slot="message-timeline-rail"]')).toBeNull()
    narrow.unmount()
  })

  it("renders reused read-only Message, participant avatars, unified reply count, Thread icon, and omits empty footer", () => {
    const view = render(<Harness />)
    act(() => { vi.advanceTimersByTime(20) })
    const ticks = view.container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')
    expect(ticks).toHaveLength(3)

    // 1. Quote chain preview
    fireEvent.pointerEnter(ticks[0]!, { pointerType: "mouse" })
    const card = view.container.querySelector('[data-slot="timeline-preview-card"]')!
    expect(card).toHaveClass("pointer-events-none")
    expect(card.querySelectorAll("button")).toHaveLength(0)
    const reused = view.getByTestId("reused-message-preview")
    expect(reused).toHaveAttribute("data-msg-read-only", "true")
    expect(reused).toHaveAttribute("data-compact", "true")
    expect(reused).toHaveAttribute("data-avatar-size", "28")
    expect(card.textContent).toContain("2 replies")
    expect(card.textContent).not.toMatch(/Thread\s*\(/i)
    expect(card.textContent).toContain("Sam: Latest reply in chain")
    expect(card.querySelectorAll('[data-slot="timeline-preview-participants"] [data-slot="avatar"]')).toHaveLength(2)

    // 2. Standalone Thread preview renders subtle EntityIcon before thread title
    fireEvent.pointerEnter(ticks[1]!, { pointerType: "mouse" })
    const threadTitle = view.container.querySelector('[data-slot="timeline-preview-thread-title"]')!
    expect(threadTitle).not.toBeNull()
    expect(threadTitle.querySelector("svg")).not.toBeNull()
    expect(threadTitle.textContent).toContain("Scroll budget notes")
    expect(view.container.querySelector('[data-slot="timeline-preview-participants"]')?.textContent).toContain("6 replies")

    // 3. Viewer standalone message omits footer completely
    fireEvent.pointerEnter(ticks[2]!, { pointerType: "mouse" })
    expect(view.container.querySelector('[data-slot="timeline-preview-participants"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="timeline-preview-thread-title"]')).toBeNull()

    fireEvent.pointerLeave(view.getByRole("toolbar"))
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()
  })

  it("supports keyboard roving toolbar, click-to-jump, descendant scroll sync, and wheel passthrough", () => {
    const onJump = vi.fn()
    const firstVisibleIndexRef = { current: 2 } // descendant m3 of root m1
    const view = render(<Harness firstVisibleIndexRef={firstVisibleIndexRef} onJump={onJump} />)
    act(() => { vi.advanceTimersByTime(20) })

    const toolbar = view.getByRole("toolbar", { name: "Conversation timeline" })
    expect(toolbar).toHaveAttribute("aria-orientation", "vertical")
    const ticks = view.container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')

    // Descendant m3 maps active tick to root m1 after async debounced sync
    act(() => { vi.advanceTimersByTime(150) })
    expect(ticks[0]).toHaveAttribute("data-active", "true")
    expect(ticks[0]).toHaveAttribute("tabindex", "0")
    expect(ticks[1]).toHaveAttribute("tabindex", "-1")

    // Keyboard roving focus
    act(() => { ticks[0]!.focus() })
    fireEvent.keyDown(toolbar, { key: "ArrowDown" })
    expect(document.activeElement).toBe(ticks[1])
    fireEvent.keyDown(toolbar, { key: "End" })
    expect(document.activeElement).toBe(ticks[2])
    fireEvent.keyDown(toolbar, { key: "Home" })
    expect(document.activeElement).toBe(ticks[0])
    fireEvent.keyDown(toolbar, { key: "Escape" })
    expect(view.container.querySelector('[data-slot="timeline-preview-card"]')).toBeNull()

    // Click jumps to root message
    fireEvent.click(ticks[1]!)
    expect(onJump).toHaveBeenCalledWith("m4", 4)
    expect(ticks[1]).toHaveAttribute("data-active", "true")

    // Wheel forwards scroll delta to scroller
    const scroller = view.getByTestId("mock-scroller")
    scroller.scrollTop = 100
    const rail = view.container.querySelector('[data-slot="message-timeline-rail"]')!
    fireEvent.wheel(rail, { deltaY: 120, deltaMode: 0 })
    expect(scroller.scrollTop).toBe(220)
    fireEvent.wheel(rail, { deltaY: 2, deltaMode: 1 })
    expect(scroller.scrollTop).toBe(252)

    // Manual wheel clears click-hold and debounced scroll sync updates active tick back to descendant root m1
    fireEvent.wheel(scroller, { deltaY: -40 })
    fireEvent.scroll(scroller)
    act(() => { vi.advanceTimersByTime(150) })
    expect(ticks[0]).toHaveAttribute("data-active", "true")
  })
})
