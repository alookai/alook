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

vi.mock("@/lib/community-db/projections", async (importOriginal) => {
  const identities: Record<string, { name: string; avatar: string }> = {
    "u-maya": { name: "Maya", avatar: "M" },
    "u-jordan": { name: "Jordan", avatar: "J" },
    "u-me": { name: "Viewer", avatar: "V" },
  }
  const lookupIdentity = (userId: string | null | undefined) => {
    const entry = userId ? identities[userId] : undefined
    return entry ? { userId, ...entry, discriminator: "", avatarVersion: 0 } : undefined
  }
  return {
    ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
    useCanonicalCommunityIdentity: lookupIdentity,
    useCanonicalCommunityProfile: lookupIdentity,
  }
})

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

const makeMsg = (overrides: Partial<Msg> & Pick<Msg, "id" | "seq" | "authorId" | "authorName" | "content">): Msg => ({
  type: "chat",
  createdAt: `2026-12-21T10:${String(overrides.seq).padStart(2, "0")}:00.000Z`,
  ...overrides,
})

const makeTask = (overrides: Partial<BotTask> & Pick<BotTask, "id" | "status">): BotTask => ({
  messageId: overrides.id,
  channelId: "ch1",
  title: "Task",
  latestNote: "",
  createdAt: "2026-12-21T10:00:00.000Z",
  updatedAt: "2026-12-21T10:05:00.000Z",
  participants: [],
  ...overrides,
})

const getTicks = (container: HTMLElement | Document) =>
  container.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-tick"]')
const getTickById = (container: HTMLElement | Document, id: string) =>
  container.querySelector<HTMLButtonElement>(`[data-slot="timeline-tick"][data-timeline-anchor-id="${id}"]`)
const getPreviewCard = (container: HTMLElement | Document) =>
  container.querySelector<HTMLElement>('[data-slot="timeline-preview-card"]')

const SAMPLE_MESSAGES: Msg[] = [
  makeMsg({ id: "m1", seq: 1, authorId: "u-maya", authorName: "Maya", content: "Root topic for quote chain" }),
  makeMsg({
    id: "m2",
    seq: 2,
    authorId: "u-alex",
    authorName: "Alex",
    content: "First quote reply",
    replyTo: { id: "m1", authorId: "u-maya", authorName: "Maya", text: "Root topic for quote chain" },
  }),
  makeMsg({
    id: "m3",
    seq: 3,
    authorId: "u-sam",
    authorName: "Sam",
    content: "Latest reply in chain",
    replyTo: { id: "m2", authorId: "u-alex", authorName: "Alex", text: "First quote reply" },
  }),
  makeMsg({
    id: "m4",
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
  }),
  makeMsg({ id: "m5", seq: 5, authorId: "u-me", authorName: "Viewer", content: "My standalone note without replies" }),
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
  viewerUserId,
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
  viewerUserId?: string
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
          <MessageTimelineRail
            timeline={timeline}
            capsuleHeight={capsuleHeight}
            viewerUserId={viewerUserId}
            onOpenTask={onOpenTask}
          />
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
      makeMsg({
        id: "m-rich",
        seq: 1,
        authorId: "u-maya",
        authorName: "Maya",
        content: "Check https://alook.ai/c/invite/tok123\n```mermaid\ngraph TD\nA-->B\n```",
        attachments: [
          { id: "att-img", kind: "image", name: "shot.png", contentType: "image/png", sizeBytes: 1024, url: "https://cdn.example.test/shot.png", width: 800, height: 600 },
          { id: "att-html", kind: "file", name: "demo.html", contentType: "text/html", size: "512 B", sizeBytes: 512, url: "https://cdn.example.test/demo.html" },
        ],
        embeds: [{ title: "Embed card", desc: "Should not fetch", image: { url: "https://cdn.example.test/og.png" } }],
      }),
      makeMsg({
        id: "m-rich-reply",
        seq: 2,
        authorId: "u-alex",
        authorName: "Alex",
        content: "Looks good",
        replyTo: { id: "m-rich", authorId: "u-maya", authorName: "Maya", text: "Check" },
      }),
      makeMsg({
        id: "m-ext-reply",
        seq: 3,
        authorId: "u-sam",
        authorName: "Sam",
        content: "Replying to uncached external root",
        replyTo: { id: "m-ext-0", authorId: "u-uncached", authorName: "Elena", text: "Earlier uncached root" },
      }),
      makeMsg({
        id: "m-deleted-root",
        seq: 4,
        authorId: "u-maya",
        authorName: "Maya",
        content: "Secret deleted content",
        deletedAt: "2026-12-21T10:03:00.000Z",
      }),
      makeMsg({
        id: "m-deleted-reply",
        seq: 5,
        authorId: "u-anon",
        authorName: "",
        content: "Still discussing it",
        replyTo: { id: "m-deleted-root", authorId: "u-maya", authorName: "Maya", text: "Secret deleted content" },
      }),
    ]

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    const view = renderCommunity(<Harness messages={richMessages} initialHeight={140} capsuleHeight={40} />)
    const ticks = getTicks(view.container)
    expect(ticks).toHaveLength(3)

    // 1. Rich root preview strips attachments/embeds/invites/mermaid & avoids getBoundingClientRect / <Message>
    rectSpy.mockClear()
    fireEvent.pointerEnter(ticks[0]!, { pointerType: "mouse" })
    expect(rectSpy).not.toHaveBeenCalled()
    const card = getPreviewCard(view.container)!
    expect(card).toHaveClass("pointer-events-auto")
    expect(card.style.transform).toBe("translate3d(0, calc(50px - 50%), 0)")
    expect(card.querySelector('[data-community-message-body]')).toBeNull()
    expect(card.querySelector('[data-slot="timeline-preview-body"]')).toHaveClass("line-clamp-3")
    expect(card.querySelectorAll("iframe, img")).toHaveLength(0)
    expect(card.querySelectorAll(`[data-testid="${tid.messageImage("m-rich", 0)}"]`)).toHaveLength(0)
    expect(card.querySelector('[data-testid="forbidden-invite-card"]')).toBeNull()
    expect(card.textContent).toContain("Maya")
    expect(card.textContent).toContain("Looks good")
    expect(card.querySelectorAll('[data-slot="timeline-preview-reply-button"]')).toHaveLength(1)

    // 2. Uncached external root preserves authorName instead of "Deleted user"
    fireEvent.pointerEnter(ticks[1]!, { pointerType: "mouse" })
    const extCard = getPreviewCard(view.container)!
    expect(extCard.textContent).toContain("Elena")
    expect(extCard.textContent).not.toContain("Deleted user")

    // 3. Soft-deleted root with live reply renders plain text without DeletedMessageRow / duplicate testid
    fireEvent.pointerEnter(ticks[2]!, { pointerType: "mouse" })
    const delCard = getPreviewCard(view.container)!
    expect(delCard.textContent).toContain("Original message deleted")
    expect(delCard.querySelector(`[data-testid="${tid.messageDeleted("m-deleted-root")}"]`)).toBeNull()
    view.unmount()
  })

  it("renders Option A1 connected thread replies, omits empty footer and divider lines, jumps to individual replies, and dismisses preview on click or Enter", () => {
    const onJump = vi.fn()
    const view = renderCommunity(<Harness onJump={onJump} />)
    const ticks = getTicks(view.container)
    expect(ticks).toHaveLength(3)

    // Short 2-reply quote chain shows Opening + BOTH clickable replies with 0 hidden ("earlier") bar and 0 divider lines
    fireEvent.pointerEnter(ticks[0]!, { pointerType: "mouse" })
    const card = getPreviewCard(view.container)!
    expect(card.textContent).not.toMatch(/Thread\s*\(/i)
    expect(card.querySelector('[data-slot="timeline-preview-participants"]')).toBeNull()
    expect(card.querySelectorAll("hr")).toHaveLength(0)
    expect(card.innerHTML).not.toMatch(/\b(border-t|border-b|divide-y)\b/)
    const replyBtns = card.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-preview-reply-button"]')
    expect(replyBtns).toHaveLength(2)
    expect(replyBtns[0]!.textContent).toContain("First quote reply")
    expect(replyBtns[1]!.textContent).toContain("Latest reply in chain")

    // Clicking an individual reply jumps straight to that reply while holding root tick active, then releases hold after 1100ms
    fireEvent.click(replyBtns[1]!)
    expect(onJump).toHaveBeenCalledWith("m3", 3)
    expect(getPreviewCard(view.container)).toBeNull()
    expect(ticks[0]).toHaveAttribute("data-active", "true")
    act(() => { vi.advanceTimersByTime(1200) })

    // Clicking tick jumps to root and dismisses preview card
    fireEvent.pointerEnter(ticks[0]!, { pointerType: "mouse" })
    fireEvent.click(ticks[0]!)
    expect(onJump).toHaveBeenCalledWith("m1", 1)
    expect(getPreviewCard(view.container)).toBeNull()

    // Standalone Thread preview renders subtle EntityIcon before thread title with 0 divider lines
    fireEvent.pointerEnter(ticks[1]!, { pointerType: "mouse" })
    const threadCard = getPreviewCard(view.container)!
    expect(threadCard.innerHTML).not.toMatch(/\b(border-t|border-b|divide-y)\b/)
    const threadTitle = view.container.querySelector('[data-slot="timeline-preview-thread-title"]')!
    expect(threadTitle.querySelector("svg")).not.toBeNull()
    expect(threadTitle.textContent).toContain("Scroll budget notes")
    expect(view.container.querySelector('[data-slot="timeline-preview-participants"]')?.textContent).toContain("6 replies")

    // Viewer standalone message omits footer completely
    fireEvent.pointerEnter(ticks[2]!, { pointerType: "mouse" })
    expect(view.container.querySelector('[data-slot="timeline-preview-participants"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="timeline-preview-thread-title"]')).toBeNull()
    expect(view.container.querySelector('[data-slot="timeline-preview-reply-button"]')).toBeNull()

    // Keyboard focus-visible + Enter dismisses preview card
    vi.spyOn(ticks[2]!, "matches").mockImplementation((sel: string) => sel === ":focus-visible")
    fireEvent.focus(ticks[2]!)
    expect(getPreviewCard(view.container)).not.toBeNull()
    fireEvent.click(ticks[2]!)
    expect(getPreviewCard(view.container)).toBeNull()
    view.unmount()
  })

  it("hides older middle replies under max height, shows earlier-replies cue + fallback hidden-middle MessageTaskPill, and keeps per-reply MessageTaskPill clickable", () => {
    const longChain: Msg[] = [
      makeMsg({
        id: "c0",
        seq: 1,
        authorId: "u-maya",
        authorName: "Maya",
        content: "Upgrade timeline hover popover so hovering a chain shows opening plus latest replies cleanly.",
      }),
      ...Array.from({ length: 9 }, (_, i) =>
        makeMsg({
          id: `c${i + 1}`,
          seq: i + 2,
          authorId: i % 2 === 0 ? "u-alex" : "u-sam",
          authorName: i % 2 === 0 ? "Alex" : "Sam",
          content: `Chain reply #${i + 1}: checking max-height older-hiding keeps the newest replies crisp and clickable.`,
          replyTo: { id: i === 0 ? "c0" : `c${i}`, authorId: "u-maya", authorName: "Maya", text: "parent" },
        }),
      ),
    ]
    const hiddenMiddleTask = makeTask({
      id: "c1",
      title: "Hidden middle blocker",
      status: "blocked",
      latestNote: "Waiting on design sign-off",
      blockedBy: [{ id: "u-owner", name: "Lin" }],
      participants: [{
        botId: "b-mira",
        botName: "Mira",
        status: "blocked",
        latestNote: "Waiting on design sign-off",
        blockedBy: [{ id: "u-owner", name: "Lin" }],
        createdAt: "2026-12-21T10:01:00.000Z",
        updatedAt: "2026-12-21T10:15:00.000Z",
      }],
    })
    const latestReplyTask = makeTask({
      id: "c9",
      title: "Latest reply runner",
      status: "running",
      latestNote: "Measuring warm-cache paint",
      participants: [{
        botId: "b-sam",
        botName: "Sam",
        status: "running",
        latestNote: "Measuring warm-cache paint",
        createdAt: "2026-12-21T10:09:00.000Z",
        updatedAt: "2026-12-21T10:16:00.000Z",
      }],
    })
    const onJump = vi.fn()
    const onOpenTask = vi.fn()
    const view = renderCommunity(
      <Harness
        messages={longChain}
        botTasksByMessageId={new Map([["c1", hiddenMiddleTask], ["c9", latestReplyTask]])}
        onJump={onJump}
        onOpenTask={onOpenTask}
      />,
    )

    fireEvent.pointerEnter(getTickById(view.container, "c0")!, { pointerType: "mouse" })
    const card = getPreviewCard(view.container)!
    expect(card.innerHTML).not.toMatch(/\b(border-t|border-b|divide-y)\b/)

    const earlierRow = card.querySelector('[data-slot="timeline-preview-participants"]')!
    expect(earlierRow.textContent).toMatch(/\d+ earlier repl/)
    expect(earlierRow.querySelectorAll('[data-slot="avatar"]').length).toBeGreaterThanOrEqual(2)

    const replyBtns = card.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-preview-reply-button"]')
    expect(replyBtns.length).toBeGreaterThanOrEqual(2)
    expect(replyBtns.length).toBeLessThan(6)
    expect(replyBtns[replyBtns.length - 1]!.getAttribute("data-reply-id")).toBe("c9")

    // Both the hidden-middle Blocked fallback pill AND the visible latest-reply Running pill render via MessageTaskPill
    const taskPills = card.querySelectorAll<HTMLButtonElement>('[data-slot="timeline-preview-task"] [data-slot="message-task-pill"]')
    expect(taskPills).toHaveLength(2)
    expect(taskPills[0]!.getAttribute("data-task-id")).toBe("c1")
    expect(taskPills[0]!.textContent).toContain("Blocked · Lin")
    // hideSummary omits squeezed inline summary text while preserving full title tooltip & aria-label
    expect(taskPills[0]!.textContent).not.toContain("Waiting on design sign-off")
    expect(taskPills[0]!.getAttribute("title")).toBe("Waiting on design sign-off")
    expect(taskPills[1]!.getAttribute("data-task-id")).toBe("c9")
    expect(taskPills[1]!.textContent).toContain("Running")

    // Clicking reply's MessageTaskPill opens TaskDetail without triggering message jump
    fireEvent.click(taskPills[1]!)
    expect(onOpenTask).toHaveBeenCalledWith(latestReplyTask)
    expect(onJump).not.toHaveBeenCalled()
    expect(getPreviewCard(view.container)).toBeNull()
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
      ["m4", makeTask({ id: "m4", title: "Ship phase 2", status: "blocked", latestNote: "Waiting on Gus" })],
    ])
    const view = renderCommunity(<Harness botTasksByMessageId={botTasksByMessageId} />)
    const tick = getTickById(view.container, "m4")
    expect(tick).not.toBeNull()
    expect(tick?.getAttribute("data-task-status")).toBe("blocked")
    expect(tick?.getAttribute("aria-label")).toContain("Blocked task")
    expect(tick?.querySelector('[data-slot="timeline-tick-task-dot"]')?.getAttribute("data-task-status")).toBe("blocked")

    fireEvent.pointerEnter(tick!, { pointerType: "mouse" })
    const previewTask = view.container.querySelector('[data-slot="timeline-preview-task"]')
    const taskPill = previewTask?.querySelector<HTMLButtonElement>('[data-slot="message-task-pill"]')
    expect(taskPill).not.toBeNull()
    expect(taskPill?.textContent).toContain("Blocked")
    expect(taskPill?.getAttribute("title")).toContain("Waiting on Gus")
    view.unmount()
  })

  it("keeps preview open across hover bridge + grace delay, opens Task on click with zero-PII telemetry, collapses blank lines (incl. CJK), and keeps blocked dot stable on scroll", async () => {
    resetAnalyticsFoundationForTests()
    const sendBeacon = vi.fn((_url: string | URL, _data?: BodyInit | null) => true)
    Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: sendBeacon })

    const manyMessages: Msg[] = Array.from({ length: 28 }, (_, i) => makeMsg({
      id: `ms-${i + 1}`,
      seq: i + 1,
      authorId: "u-me",
      authorName: "Maya",
      content: i === 6
        // cjk-fixture: verify multi-paragraph CJK blank lines collapse before line-clamp-3
        ? "@Mira#6011 包括比如说 server daemon侧的埋点\n\n\n\n比如api的端到端延时\n\n第三段完整保留"
        : `Checkpoint message ${i + 1}`,
    }))
    const blockedTask = makeTask({
      id: "ms-7",
      title: "Daemon telemetry audit",
      status: "blocked",
      latestNote: "Need visual sign-off",
      blockedBy: [{ id: "u-owner", name: "Lin" }],
      participants: [{
        botId: "b-mira",
        botName: "Mira",
        status: "blocked",
        latestNote: "Need visual sign-off",
        blockedBy: [{ id: "u-owner", name: "Lin" }],
        createdAt: "2026-12-21T10:06:00.000Z",
        updatedAt: "2026-12-21T10:25:00.000Z",
      }],
    })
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

    const getSampledIds = () => [...getTicks(view.container)].map((b) => b.getAttribute("data-timeline-anchor-id"))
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
    const blockedTick = getTickById(view.container, "ms-7")!
    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    const card = getPreviewCard(view.container)!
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
    expect(getPreviewCard(view.container)).not.toBeNull()

    // Clicking Task pill opens TaskDetail, dismisses preview, and emits zero-PII telemetry
    const taskBtn = card.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-task"] [data-slot="message-task-pill"]')!
    expect(taskBtn.textContent).toContain("Blocked · Lin")
    expect(taskBtn.getAttribute("aria-label")).toContain("waiting on Lin")
    fireEvent.click(taskBtn)
    expect(onOpenTask).toHaveBeenCalledWith(blockedTask)
    expect(getPreviewCard(view.container)).toBeNull()

    // Clicking message body inside card jumps to message and emits timeline.jump (timeline_preview)
    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-message-button"]')!)
    expect(onJump).toHaveBeenCalledWith("ms-7", 7)
    expect(getPreviewCard(view.container)).toBeNull()

    // Leaving card without re-entering dismisses after 200ms grace delay; Escape dismisses immediately
    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    fireEvent.keyDown(getPreviewCard(view.container)!, { key: "Escape" })
    expect(getPreviewCard(view.container)).toBeNull()

    fireEvent.pointerEnter(blockedTick, { pointerType: "mouse" })
    fireEvent.pointerLeave(getPreviewCard(view.container)!)
    act(() => { vi.advanceTimersByTime(220) })
    expect(getPreviewCard(view.container)).toBeNull()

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
      fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-task"] [data-slot="message-task-pill"]')!)
      flushAnalyticsEvents()
      expect(sendBeacon).not.toHaveBeenCalled()
    } finally {
      document.cookie = "alook_analytics_consent=; max-age=0; Path=/"
    }

    // Clicking Task pill when onOpenTask is undefined emits zero timeline.open_task telemetry
    sendBeacon.mockClear()
    const noHandlerView = renderCommunity(
      <Harness messages={manyMessages} botTasksByMessageId={new Map([["ms-7", blockedTask]])} initialHeight={260} />,
    )
    fireEvent.pointerEnter(getTickById(noHandlerView.container, "ms-7")!, { pointerType: "mouse" })
    fireEvent.click(noHandlerView.container.querySelector<HTMLButtonElement>('[data-slot="timeline-preview-task"] [data-slot="message-task-pill"]')!)
    flushAnalyticsEvents()
    expect(sendBeacon).not.toHaveBeenCalled()
    noHandlerView.unmount()

    view.unmount()
  })

  it("renders quiet hollow hold tick dot, ranks hold between running and done, and displays On hold badge in hover preview", () => {
    const holdTask = makeTask({
      id: "m1",
      channelId: "ch-1",
      title: "Deferred billing export",
      status: "hold",
      latestNote: "Revisit after Q1 pricing",
      holdBy: [{ id: "u-lin", name: "Lin" }],
      participants: [{
        botId: "b1",
        botName: "Mira",
        status: "hold",
        holdBy: [{ id: "u-lin", name: "Lin" }],
        createdAt: "2026-12-21T10:00:00.000Z",
        updatedAt: "2026-12-21T10:05:00.000Z",
      }],
    })
    const doneTask: BotTask = { ...holdTask, id: "m2", messageId: "m2", status: "done" }
    const view = renderCommunity(
      <Harness
        messages={SAMPLE_MESSAGES}
        botTasksByMessageId={new Map([["m1", doneTask], ["m2", holdTask]])}
        initialHeight={260}
      />,
    )
    // m2 replies to m1 so both share anchor m1 -> hold outranks done
    const tick = getTickById(view.container, "m1")!
    expect(tick.getAttribute("data-task-status")).toBe("hold")
    expect(tick.querySelector('[data-slot="timeline-tick-task-dot"]')?.getAttribute("data-task-status")).toBe("hold")

    fireEvent.pointerEnter(tick, { pointerType: "mouse" })
    const previewPill = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="timeline-preview-card"] [data-slot="message-task-pill"][data-task-status="hold"]',
    )!
    expect(previewPill).not.toBeNull()
    expect(previewPill.getAttribute("data-task-id")).toBe(holdTask.id)
    expect(previewPill.textContent).toContain("On hold · Lin")
    expect(previewPill.getAttribute("aria-label")).toContain("held by Lin")
    view.unmount()
  })

  it("disables MessageTimelineSlot when active is false and renders ticks when active is true", () => {
    function SlotHarness({ active }: { active?: boolean }) {
      const scrollRef = useRef<HTMLDivElement | null>(null)
      const containerRef = useRef<HTMLDivElement | null>(null)
      const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
      const items = toFlatItems(SAMPLE_MESSAGES)
      const [bridge] = useState(() => createBridge({ current: items.length - 1 }, items.length))
      return (
        <QueryClientProvider client={queryClient}>
          <MessageOverlayHostProvider scrollRef={scrollRef}>
            <div
              ref={(node) => {
                if (node) {
                  Object.defineProperty(node, "clientWidth", { configurable: true, value: 720 })
                  Object.defineProperty(node, "clientHeight", { configurable: true, value: 640 })
                }
                containerRef.current = node
              }}
            >
              <div
                ref={(node) => {
                  if (node) {
                    Object.defineProperty(node, "clientHeight", { configurable: true, value: 640 })
                    Object.defineProperty(node, "scrollHeight", { configurable: true, value: 2000 })
                  }
                  scrollRef.current = node
                }}
              />
              <MessageTimelineSlot
                messages={SAMPLE_MESSAGES}
                items={items}
                viewerUserId="u-me"
                scrollRef={scrollRef}
                containerRef={containerRef}
                virtualizerBridge={bridge}
                capsuleHeight={40}
                scopeKey="channel:slot-active"
                active={active}
                ready={true}
                defaultWide={true}
                onJump={vi.fn()}
              />
            </div>
          </MessageOverlayHostProvider>
        </QueryClientProvider>
      )
    }

    const inactiveView = renderCommunity(<SlotHarness active={false} />)
    expect(getTicks(inactiveView.container)).toHaveLength(0)
    inactiveView.unmount()

    const activeView = renderCommunity(<SlotHarness active={true} />)
    expect(getTicks(activeView.container).length).toBeGreaterThan(0)
    activeView.unmount()
  })

  it("forwards viewerUserId to timeline tick aria-label and hover preview MessageTaskPill", () => {
    const viewerBlockedTask = makeTask({
      id: "m4",
      channelId: "ch-1",
      title: "Approve release",
      status: "blocked",
      latestNote: "Waiting on release sign-off",
      blockedBy: [{ id: "u-me", name: "Alex" }],
      participants: [{
        botId: "b1",
        botName: "Mira",
        status: "blocked",
        blockedBy: [{ id: "u-me", name: "Alex" }],
        createdAt: "2026-12-21T10:00:00.000Z",
        updatedAt: "2026-12-21T10:05:00.000Z",
      }],
    })
    const view = renderCommunity(
      <Harness
        viewerUserId="u-me"
        botTasksByMessageId={new Map([["m4", viewerBlockedTask]])}
      />,
    )
    const tick = getTickById(view.container, "m4")!
    expect(tick.getAttribute("aria-label")).toContain("Needs you task")
    expect(tick.getAttribute("aria-label")).not.toContain("Blocked task")

    fireEvent.pointerEnter(tick, { pointerType: "mouse" })
    const previewPill = view.container.querySelector<HTMLButtonElement>(
      '[data-slot="timeline-preview-card"] [data-slot="message-task-pill"]',
    )!
    expect(previewPill.textContent).toContain("Needs you")
    expect(previewPill.textContent).not.toContain("Alex")
    view.unmount()
  })
})
