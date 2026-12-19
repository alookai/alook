import contractText0 from "./message-list-controller.ts?raw"
import React from "react"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { act, fireEvent, render as rtlRender } from "@/test/react-dom-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useMessageListController, type MessageListController } from "./message-list-controller"
import type { ResolvedMessageListProps } from "./message-list-types"
import { MESSAGE_RAIL_TAIL_PADDING_END_PX } from "@/lib/community/navigation/conversation-layout"
import { ConversationFooterShell, ConversationFooterSlotProvider, useConversationFooterSlot } from "../composer/conversation-footer-shell"
import { renderMessageListView } from "./message-list-view"
import { tid } from "@/lib/community/testids"

type ScrollInput = Parameters<typeof import("@/hooks/community/use-conversation-scroll").useConversationScroll>[0]
function notifyReached(input: ScrollInput, id: string) {
  input.onNewBoundaryReached?.({ id, entry: input.positionEntry, owner: input.newBoundaryOwner, epoch: 1 })
}

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..")
const contractSources: Record<string, string> = {
  "src/components/community/messages/list/message-list-controller.ts": contractText0,
}
const readWebSource = (path: string) => {
  if (!(path in contractSources)) throw new Error("unregistered contract source: " + path)
  return contractSources[path]
}

const mocks = vi.hoisted(() => ({
  readPositionReady: false,
  paginationEnabled: false,
  followingTail: false,
  readingTail: false,
  requestNewPosition: vi.fn(),
  newDividerVisibility: "above" as "above" | "below" | "visible" | "pending",
  scrollInputs: [] as unknown[],
  paginationInputs: [] as unknown[],
  scrollRef: { current: null as HTMLDivElement | null },
  jumpToIndex: vi.fn(),
  scrollToBottom: vi.fn(),
  requestPresentPosition: vi.fn(),
  onImageLoad: vi.fn(),
  finishPosition: (_outcome: "pending" | "success") => {},
  captureOlderPageAnchor: vi.fn(),
  captureNewerPageAnchor: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}))

vi.mock("sonner", () => ({
  toast: mocks.toast,
}))

vi.mock("@/hooks/community/use-conversation-scroll", () => ({
  useConversationScroll: (input: { tailPaddingEnd?: number; hasMoreNewer?: boolean; scrollToMessageId?: string | null; items: Array<{ kind: string; m?: { id: string } }>; onScrollTargetPositioned: (id: string) => void }) => {
    const [positionOutcome, setPositionOutcome] = React.useState<"pending" | "success">("pending")
    mocks.finishPosition = setPositionOutcome
    const consumed = React.useRef<string | null>(null)
    const loaded = input.items.some((item) => item.m?.id === input.scrollToMessageId)
    React.useLayoutEffect(() => {
      if (!input.scrollToMessageId) consumed.current = null
      if (input.scrollToMessageId && consumed.current !== input.scrollToMessageId && input.items.some((item) => item.m?.id === input.scrollToMessageId)) {
        consumed.current = input.scrollToMessageId
        input.onScrollTargetPositioned(input.scrollToMessageId)
      }
    }, [input, loaded])
    mocks.scrollInputs.push({ ...input, tailPaddingEnd: input.tailPaddingEnd ?? MESSAGE_RAIL_TAIL_PADDING_END_PX })
    return {
      scrollRef: mocks.scrollRef,
      belowCount: 2,
      scrollToBottom: mocks.scrollToBottom,
      requestPresentPosition: mocks.requestPresentPosition,
      jumpTo: mocks.jumpToIndex,
      positionOutcome,
      readPositionReady: mocks.readPositionReady,
      paginationEnabled: mocks.paginationEnabled,
      followingTail: mocks.followingTail,
      readingTail: mocks.readingTail,
      jumpToPresentVisible: !!input.hasMoreNewer,
      requestNewPosition: mocks.requestNewPosition,
      newDividerVisibility: mocks.newDividerVisibility,
      captureOlderPageAnchor: mocks.captureOlderPageAnchor,
      captureNewerPageAnchor: mocks.captureNewerPageAnchor,
    }
  },
}))
vi.mock("@/hooks/community/use-neighborhood-page-trigger", () => ({
  useNeighborhoodPageTrigger: (input: { direction: string }) => {
    mocks.paginationInputs.push(input)
  },
}))

const baseMessage = {
  id: "m1",
  type: "chat" as const,
  authorId: "u1",
  authorName: "Alice",
  content: "one",
  createdAt: new Date(0).toISOString(),
}

function props(overrides: Partial<ResolvedMessageListProps> = {}): ResolvedMessageListProps {
  return {
    channel: "general",
    messages: [baseMessage],
    onOpenThread: vi.fn(),
    variant: "channel",
    initialScrollReady: true,
    ...overrides,
  }
}

let latest: MessageListController
let currentScrollNode: HTMLDivElement
function assignRef<T>(ref: { current: T | null }, value: T | null) {
  ref.current = value
}
function Probe({
  value,
  attachHero = true,
  capsuleHeight = 0,
}: {
  value: ResolvedMessageListProps
  attachHero?: boolean
  capsuleHeight?: number
}) {
  const controller = useMessageListController(value, capsuleHeight)
  const attachScrollNode = React.useCallback((node: HTMLDivElement | null) => {
    assignRef(controller.scrollRef, node ? currentScrollNode : null)
  }, [controller.scrollRef])
  React.useLayoutEffect(() => { latest = controller }, [controller])
  return React.createElement(
    React.Fragment,
    null,
    attachHero ? React.createElement("div", { id: "hero" }) : null,
    React.createElement("div", { id: "scroll", ref: attachScrollNode }),
  )
}

describe("useMessageListController", () => {
  it("keeps the rendered present action available while the request owner is pending", () => {
    vi.stubGlobal("window", document.defaultView!)
    const target = document.createElement("div")
    document.body.append(target)
    const onJumpToPresent = vi.fn(() => ({ accepted: false as const }))
    const value = props({ hasMoreNewer: true, presentPending: true, onJumpToPresent })
    function Scene() {
      const controller = useMessageListController(value, 40)
      return renderMessageListView(value, controller, () => null, null, target, 40)
    }
    const view = rtlRender(React.createElement(Scene))
    try {
      act(() => mocks.finishPosition("success"))
      const present = view.getByRole("button", { name: /Jump to present/ })
      expect(present).toBeEnabled()
      expect(present).not.toHaveAttribute("aria-busy", "true")
      expect(present.querySelector(".animate-spin")).toBeNull()
      expect(view.queryByRole("button", { name: "Loading messages" })).toBeNull()
      fireEvent.click(present)
      fireEvent.click(present)
      expect(onJumpToPresent).toHaveBeenCalledTimes(2)
      expect(mocks.requestPresentPosition).toHaveBeenCalledWith({ accepted: false })
      expect(mocks.scrollInputs.at(-1)).toMatchObject({ presentPending: true })
    } finally { view.unmount(); target.remove() }
  })

  it("commits selection, footer and tail reservation together through dialog close and owner replacement", () => {
    const samples: Array<{ selected: boolean; footerSelected: boolean; capsule: number }> = []
    function SelectionOwner() {
      const slot = useConversationFooterSlot()!
      const controller = useMessageListController(props(), slot.capsuleHeight)
      React.useLayoutEffect(() => {
        latest = controller
        samples.push({ selected: controller.selectMode, footerSelected: slot.selectionActive, capsule: slot.capsuleHeight })
      })
      return null
    }
    const scene = (present: boolean) => React.createElement(ConversationFooterSlotProvider, null,
      present && React.createElement(SelectionOwner),
      React.createElement(ConversationFooterShell, null, React.createElement("input", { "aria-label": "Shared draft", defaultValue: "Keep draft" })),
    )
    const view = rtlRender(scene(true))
    const draft = view.getByRole("textbox", { name: "Shared draft" })
    draft.focus()
    samples.length = 0
    act(() => latest.onEnterSelectId("m1"))
    expect(samples.length).toBeGreaterThan(0)
    expect(samples.every(sample => sample.selected && sample.footerSelected && sample.capsule === 40)).toBe(true)
    act(() => latest.setShareOpen(true))
    samples.length = 0
    act(() => latest.closeShare())
    expect(samples.every(sample => !sample.selected && !sample.footerSelected && sample.capsule === 40)).toBe(true)
    expect(latest.shareOpen).toBe(false)
    expect(latest.selectedIds.size).toBe(0)
    expect(view.getByRole("textbox", { name: "Shared draft" })).toBe(draft)
    expect(draft).toHaveValue("Keep draft")
    act(() => latest.onEnterSelectId("m1"))
    view.rerender(scene(false))
    view.rerender(scene(true))
    expect(latest.selectMode).toBe(false)
    expect(view.getByRole("textbox", { name: "Shared draft" })).toBe(draft)
  })

  it("keeps the idle unknown sentinel at zero size and projects real loading, error or known-start content", () => {
    const input = props({ historyStartKnown: false, hasMore: true })
    const view = rtlRender(React.createElement(Probe, { value: input }))
    expect(latest.items[0]).toMatchObject({ kind: "leading", hidden: true, leadingState: "hidden" })
    view.rerender(React.createElement(Probe, { value: { ...input, isFetchingOlder: true } }))
    expect(latest.items[0]).toMatchObject({ kind: "leading", hidden: true, leadingState: "hidden" })
    act(() => { vi.advanceTimersByTime(150) })
    expect(latest.items[0]).toMatchObject({ kind: "leading", leadingState: "loading" })
    expect(latest.items[0]).not.toHaveProperty("hidden")
    view.rerender(React.createElement(Probe, { value: { ...input, olderLoadError: new Error("offline") } }))
    expect(latest.items[0]).toMatchObject({ kind: "leading", leadingState: "loading" })
    expect(latest.items[0]).not.toHaveProperty("hidden")
    view.rerender(React.createElement(Probe, { value: { ...input, historyStartKnown: true, hasMore: false } }))
    expect(latest.items[0]).toMatchObject({ kind: "leading", leadingState: "hero" })
    expect(latest.items[0]).not.toHaveProperty("hidden")
  })

  let resizeCallback: ((entries: Array<{ borderBoxSize?: Array<{ blockSize: number }> }>) => void) | null
  let nextFrameId: number
  let frameCallbacks: Map<number, FrameRequestCallback>
  let requestFrame: ReturnType<typeof vi.fn>
  let cancelFrame: ReturnType<typeof vi.fn>
  let visibleMessageIds: string[]
  const disconnect = vi.fn()
  const scrollNode = {
    scrollTop: 0,
    scrollHeight: 3206,
    clientHeight: 692,
    isConnected: true,
    querySelectorAll: () => visibleMessageIds.map((id) => ({
      dataset: { msgId: id },
      getBoundingClientRect: () => ({ top: 10, bottom: 20, left: 0, right: 100, width: 100, height: 10 }),
    })),
    getBoundingClientRect: () => ({ top: 0, bottom: 100, left: 0, right: 100, width: 100, height: 100 }),
  }

  beforeEach(() => {
    currentScrollNode = scrollNode as unknown as HTMLDivElement
    resizeCallback = null
    disconnect.mockClear()
    mocks.readPositionReady = false
    mocks.paginationEnabled = false
    mocks.followingTail = false
    mocks.readingTail = false
    mocks.newDividerVisibility = "above"
    mocks.requestNewPosition.mockReset().mockReturnValue({ accepted: false })
    mocks.captureOlderPageAnchor.mockClear()
    mocks.captureNewerPageAnchor.mockClear()
    mocks.scrollInputs.length = 0
    mocks.paginationInputs.length = 0
    mocks.scrollRef.current = null
    mocks.jumpToIndex.mockClear()
    mocks.scrollToBottom.mockClear()
    nextFrameId = 0
    frameCallbacks = new Map()
    visibleMessageIds = ["m1"]
    scrollNode.scrollTop = 0
    scrollNode.clientHeight = 692
    requestFrame = vi.fn((callback: FrameRequestCallback) => {
      const id = ++nextFrameId
      frameCallbacks.set(id, callback)
      return id
    })
    cancelFrame = vi.fn((id: number) => frameCallbacks.delete(id))
    vi.useFakeTimers()
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: typeof resizeCallback) { resizeCallback = callback }
      observe() {}
      disconnect() { disconnect() }
    })
    vi.stubGlobal("window", {
      setTimeout,
      clearTimeout,
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame: cancelFrame,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const runNextFrame = () => {
    const entry = frameCallbacks.entries().next().value as [number, FrameRequestCallback] | undefined
    if (!entry) throw new Error("expected a pending animation frame")
    frameCallbacks.delete(entry[0])
    act(() => entry[1](0))
    return entry[0]
  }

  const boundary = (seq: number | null, afterSeq = 0) => ({ afterSeq,
    target: seq === null ? null : { id: `m${seq}`, seq, channelId: "c1", authorId: "peer" } })
  const peer = (seq: number) => ({ ...baseMessage, id: `m${seq}`, seq, authorId: "peer" })

  it("keeps one New target across ACK and consumes only a completed successful position", async () => {
    let finish!: (value: "success" | "error") => void
    mocks.requestNewPosition.mockImplementation(() => ({ accepted: true, completed: new Promise(resolve => { finish = resolve }) }))
    const value = props({ messages: [peer(1), peer(2)], newBoundary: boundary(1), viewerUserId: "viewer" })
    const view = rtlRender(React.createElement(Probe, { value }))
    expect(latest.newJumpVisible).toBe(true)
    view.rerender(React.createElement(Probe, { value: { ...value, newBoundary: boundary(null, 2) } }))
    expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m1" && item.newDivider)).toBe(true)
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ newDividerBefore: "m1", newDividerSeq: 1 })
    act(() => latest.jumpToNew())
    expect(mocks.requestNewPosition).toHaveBeenCalledWith("m1", undefined)
    expect(latest.newJumpPending).toBe(true)
    act(() => latest.jumpToNew())
    expect(mocks.requestNewPosition).toHaveBeenCalledOnce()
    mocks.newDividerVisibility = "pending"
    view.rerender(React.createElement(Probe, { value: { ...value, presentPending: true } }))
    expect(latest.newJumpVisible).toBe(true)
    expect(latest.newJumpPending).toBe(true)
    mocks.newDividerVisibility = "above"
    view.rerender(React.createElement(Probe, { value }))
    await act(async () => finish("error"))
    expect(latest.newLoadError).toBeInstanceOf(Error)
    expect(latest.newJumpVisible).toBe(true)
    act(() => latest.retryNew())
    await act(async () => finish("success"))
    expect(latest.newJumpVisible).toBe(false)
    view.rerender(React.createElement(Probe, { value: { ...value, latestSeq: 2 } }))
    expect(latest.newJumpVisible).toBe(false)
    view.unmount()
  })

  it("keeps cancellation retryable and ignores completion after a new entry", async () => {
    let finish!: (value: "success" | "cancelled") => void
    mocks.requestNewPosition.mockImplementation(() => ({ accepted: true, completed: new Promise(resolve => { finish = resolve }) }))
    const value = props({ messages: [peer(1)], newBoundary: boundary(1), positionEntry: {} })
    const view = rtlRender(React.createElement(Probe, { value }))
    act(() => latest.jumpToNew())
    await act(async () => finish("cancelled"))
    expect(latest.newJumpVisible).toBe(true)
    act(() => latest.jumpToNew())
    view.rerender(React.createElement(Probe, { value: { ...value, newBoundary: boundary(2), positionEntry: {} } }))
    await act(async () => finish("success"))
    expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m1" && item.newDivider)).toBe(false)
    expect(latest.newJumpPending).toBe(false)
    view.unmount()
  })

  it.each(["above", "visible", "below", "pending"] as const)("offers New only above the viewport: %s", visibility => {
    mocks.newDividerVisibility = visibility
    const value = props({ messages: [peer(1)], newBoundary: boundary(1) })
    const view = rtlRender(React.createElement(Probe, { value }))
    expect(latest.newJumpVisible).toBe(visibility === "above")
    view.unmount()
  })

  it("consumes only the reached New capsule and retains its divider and later batch discovery", async () => {
    mocks.readPositionReady = true
    visibleMessageIds = []
    const read = vi.fn().mockResolvedValue({ boundary: boundary(4, 3), latestSeq: 4 })
    const load = vi.fn()
    const value = props({ messages: [peer(1), peer(2), peer(3)], newBoundary: boundary(1), positionEntry: {}, viewerUserId: "viewer",
      onReadNewBoundary: read, onLoadNewTarget: load })
    const view = rtlRender(React.createElement(Probe, { value }))
    try {
      expect(latest.newJumpVisible).toBe(true)
      mocks.newDividerVisibility = "visible"
      view.rerender(React.createElement(Probe, { value: { ...value } }))
      act(() => notifyReached(mocks.scrollInputs.at(-1) as ScrollInput, "m1"))
      mocks.newDividerVisibility = "above"
      view.rerender(React.createElement(Probe, { value: { ...value } }))
      expect(latest.newJumpVisible).toBe(false)
      expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m1" && item.newDivider)).toBe(true)
      expect(load).not.toHaveBeenCalled()
      expect(mocks.requestNewPosition).not.toHaveBeenCalled()
      expect(read).not.toHaveBeenCalled()
      view.rerender(React.createElement(Probe, { value: { ...value, messages: [...value.messages, peer(4)] } }))
      await act(async () => {})
      expect(read).toHaveBeenCalledExactlyOnceWith(3)
      expect(latest.newJumpVisible).toBe(true)
      expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m4" && item.newDivider)).toBe(true)
    } finally { view.unmount() }
  })

  it("rejects a stale entry recipient and an arrival for another target", () => {
    mocks.readPositionReady = true
    const value = props({ messages: [peer(1), peer(2)], newBoundary: boundary(1), positionEntry: {} })
    const view = rtlRender(React.createElement(Probe, { value }))
    try {
      const old = mocks.scrollInputs.at(-1) as ScrollInput
      view.rerender(React.createElement(Probe, { value: { ...value, newBoundary: boundary(2), positionEntry: {} } }))
      const current = mocks.scrollInputs.at(-1) as ScrollInput
      act(() => { notifyReached(old, "m1"); notifyReached(current, "m1") })
      expect(latest.newJumpVisible).toBe(true)
      expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m2" && item.newDivider)).toBe(true)
    } finally { view.unmount() }
  })

  it.each(["inactive", "position pending"] as const)("does not consume a reached capsule while %s", state => {
    mocks.readPositionReady = state !== "position pending"
    const value = props({ messages: [peer(1)], newBoundary: boundary(1), active: state !== "inactive" })
    const view = rtlRender(React.createElement(Probe, { value }))
    try {
      act(() => notifyReached(mocks.scrollInputs.at(-1) as ScrollInput, "m1"))
      expect(latest.newJumpVisible).toBe(true)
    } finally { view.unmount() }
  })

  it("keeps a manual arrival consumed when the interrupted click later reports cancellation", async () => {
    mocks.readPositionReady = true
    let finish!: (result: "cancelled") => void
    mocks.requestNewPosition.mockReturnValue({ accepted: true, completed: new Promise(resolve => { finish = resolve }) })
    const value = props({ messages: [peer(1)], newBoundary: boundary(1), positionEntry: {} })
    const view = rtlRender(React.createElement(Probe, { value }))
    try {
      act(() => latest.jumpToNew())
      expect(latest.newJumpPending).toBe(true)
      mocks.newDividerVisibility = "visible"
      view.rerender(React.createElement(Probe, { value: { ...value } }))
      act(() => notifyReached(mocks.scrollInputs.at(-1) as ScrollInput, "m1"))
      await act(async () => finish("cancelled"))
      mocks.newDividerVisibility = "above"
      view.rerender(React.createElement(Probe, { value: { ...value } }))
      expect(latest.newJumpPending).toBe(false)
      expect(latest.newJumpVisible).toBe(false)
      expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m1" && item.newDivider)).toBe(true)
    } finally { view.unmount() }
  })

  it("retires an exact deleted target and hides any partly visible divider", () => {
    const value = props({ messages: [peer(1)], newBoundary: boundary(1) })
    const view = rtlRender(React.createElement(Probe, { value }))
    expect(latest.newJumpVisible).toBe(true)
    mocks.newDividerVisibility = "visible"
    view.rerender(React.createElement(Probe, { value: { ...value } }))
    expect(latest.newJumpVisible).toBe(false)
    mocks.newDividerVisibility = "above"
    view.rerender(React.createElement(Probe, { value: { ...value, retiredNewTargetId: "m1" } }))
    expect(latest.newJumpVisible).toBe(false)
    expect(latest.items.some(item => item.kind === "divider" && item.newDivider)).toBe(false)
    view.unmount()
  })

  it("does not read or rearm a batch for own or normally visible arrivals", () => {
    mocks.readPositionReady = true
    const read = vi.fn()
    const value = props({ messages: [peer(1)], newBoundary: boundary(null, 1), viewerUserId: "viewer", onReadNewBoundary: read })
    const view = rtlRender(React.createElement(Probe, { value }))
    visibleMessageIds = ["m2"]
    view.rerender(React.createElement(Probe, { value: { ...value, messages: [peer(1), { ...peer(2), authorId: "viewer" }] } }))
    expect(read).not.toHaveBeenCalled()
    view.rerender(React.createElement(Probe, { value: { ...value, messages: [peer(1), peer(2)] } }))
    expect(read).not.toHaveBeenCalled()
    expect(latest.newJumpVisible).toBe(false)
    mocks.followingTail = true
    mocks.readingTail = true
    visibleMessageIds = []
    view.rerender(React.createElement(Probe, { value: { ...value, messages: [peer(1), peer(2), peer(3)] } }))
    expect(read).not.toHaveBeenCalled()
    view.unmount()
  })

  it.each(["before", "during"])("does not consume an unseen New boundary when loose follow resumes %s its read", async timing => {
    mocks.readPositionReady = true
    mocks.followingTail = timing === "before"
    mocks.readingTail = false
    visibleMessageIds = []
    let finish!: (value: { boundary: ReturnType<typeof boundary>; latestSeq: number }) => void
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const value = props({ messages: [peer(1)], newBoundary: boundary(null, 1), viewerUserId: "viewer", onReadNewBoundary: read })
    const view = rtlRender(React.createElement(Probe, { value }))
    const arrived = { ...value, messages: [peer(1), peer(2), peer(3)] }
    view.rerender(React.createElement(Probe, { value: arrived }))
    expect(read).toHaveBeenCalledExactlyOnceWith(1)
    mocks.followingTail = true
    view.rerender(React.createElement(Probe, { value: arrived }))
    await act(async () => finish({ boundary: boundary(2, 1), latestSeq: 3 }))
    expect(latest.newJumpVisible).toBe(true)
    expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m2" && item.newDivider)).toBe(true)
    expect(read).toHaveBeenCalledExactlyOnceWith(1)
    view.unmount()
  })

  it("does not skip an unseen peer when the first peer becomes visible during the boundary read", async () => {
    mocks.readPositionReady = true
    visibleMessageIds = []
    let finish!: (value: { boundary: ReturnType<typeof boundary>; latestSeq: number }) => void
    const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ boundary: boundary(3, 2), latestSeq: 3 })
    const value = props({ messages: [peer(1)], newBoundary: boundary(null, 1), viewerUserId: "viewer", onReadNewBoundary: read })
    const view = rtlRender(React.createElement(Probe, { value }))
    const arrived = { ...value, messages: [peer(1), peer(2), peer(3)] }
    view.rerender(React.createElement(Probe, { value: arrived }))
    expect(read).toHaveBeenCalledExactlyOnceWith(1)
    visibleMessageIds = ["m2"]
    await act(async () => finish({ boundary: boundary(2, 1), latestSeq: 3 }))
    expect(read.mock.calls).toEqual([[1], [2]])
    expect(latest.newJumpVisible).toBe(true)
    expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m3" && item.newDivider)).toBe(true)
    view.unmount()
  })

  it.each(["before the read", "during the read"] as const)("keeps a consumed visible New divider when the next batch arrives %s", async timing => {
    mocks.readPositionReady = true
    visibleMessageIds = []
    mocks.requestNewPosition.mockReturnValue({ accepted: true, completed: Promise.resolve("success") })
    const next = { boundary: boundary(3, 2), latestSeq: 3 }
    let finish!: (value: typeof next) => void
    const read = timing === "during the read"
      ? vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValue(next)
      : vi.fn().mockResolvedValue(next)
    const value = props({ messages: [peer(1), peer(2)], newBoundary: boundary(1), viewerUserId: "viewer", onReadNewBoundary: read })
    const view = rtlRender(React.createElement(Probe, { value }))
    try {
      await act(async () => latest.jumpToNew())
      if (timing === "before the read") mocks.newDividerVisibility = "visible"
      const arrived = { ...value, messages: [peer(1), peer(2), peer(3)] }
      view.rerender(React.createElement(Probe, { value: arrived }))
      if (timing === "during the read") {
        expect(read).toHaveBeenCalledExactlyOnceWith(2)
        mocks.newDividerVisibility = "visible"
        view.rerender(React.createElement(Probe, { value: arrived }))
        await act(async () => finish(next))
      } else {
        await act(async () => {})
        expect(read).not.toHaveBeenCalled()
      }
      expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m1" && item.newDivider)).toBe(true)
      expect(latest.newJumpVisible).toBe(false)
      mocks.newDividerVisibility = "above"
      view.rerender(React.createElement(Probe, { value: arrived }))
      await act(async () => {})
      expect(read).toHaveBeenCalledTimes(timing === "during the read" ? 2 : 1)
      expect(latest.items.some(item => item.kind === "divider" && item.messageId === "m3" && item.newDivider)).toBe(true)
      expect(latest.newJumpVisible).toBe(true)
    } finally { view.unmount() }
  })

  it("retries a failed later metadata read and creates a new batch after the prior successful use", async () => {
    mocks.readPositionReady = true
    visibleMessageIds = []
    mocks.requestNewPosition.mockReturnValue({ accepted: true, completed: Promise.resolve("success") })
    const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ boundary: boundary(3, 2), latestSeq: 3 })
    const value = props({ messages: [peer(1), peer(2)], newBoundary: boundary(1), viewerUserId: "viewer", onReadNewBoundary: read })
    const view = rtlRender(React.createElement(Probe, { value }))
    await act(async () => latest.jumpToNew())
    view.rerender(React.createElement(Probe, { value: { ...value, messages: [peer(1), peer(2), peer(3)] } }))
    await act(async () => {})
    expect(latest.newLoadError?.message).toBe("offline")
    expect(read).toHaveBeenCalledExactlyOnceWith(2)
    await act(async () => latest.retryNew())
    expect(read.mock.calls).toEqual([[2], [2]])
    expect(latest.newJumpVisible).toBe(true)
    view.unmount()
  })

  it("keeps qualified rows revealed without a positioning mask when a fresh entry arrives on the retained list", () => {
    const firstEntry = {}
    const nextEntry = {}
    const value = props({ positionEntry: firstEntry })
    const view = rtlRender(React.createElement(Probe, { value }))
    const settled = () => mocks.finishPosition("success")
    act(settled)
    expect(latest.initialPosition.phase).toBe("revealed")
    view.rerender(React.createElement(Probe, { value: { ...value } }))
    expect(latest.initialPosition.phase).toBe("revealed")
    act(() => {
      mocks.finishPosition("pending")
      view.rerender(React.createElement(Probe, { value: { ...value, positionEntry: nextEntry } }))
    })
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ positionEntry: nextEntry })
    expect(latest.initialPosition).toMatchObject({ phase: "revealed", showSkeleton: false, contentVisible: true, contentInteractive: true })
    expect(latest.readPositionReady).toBe(false)
    act(settled)
    expect(latest.initialPosition.phase).toBe("revealed")
  })

  it("passes only the current composer acceptance version through loading and loaded commits", () => {
    const value = props({ messages: [], loading: true, localSubmitVersion: 7, presentVersion: 3 })
    const view = rtlRender(React.createElement(Probe, { value }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ localSubmitVersion: 7, presentVersion: 3 })
    view.rerender(React.createElement(Probe, { value: { ...value, messages: [baseMessage], loading: false } }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ localSubmitVersion: 7, presentVersion: 3 })
    view.rerender(React.createElement(Probe, { value: { ...value, messages: [baseMessage], loading: false, localSubmitVersion: 8 } }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ localSubmitVersion: 8, presentVersion: 3 })
  })

  it("forwards the current takeover action to the existing position owner", () => {
    const first = vi.fn(), current = vi.fn()
    const view = rtlRender(React.createElement(Probe, { value: props({ onUserTakeover: first }) }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ onUserTakeover: first })
    view.rerender(React.createElement(Probe, { value: props({ onUserTakeover: current }) }))
    const action = (mocks.scrollInputs.at(-1) as { onUserTakeover: () => void }).onUserTakeover
    act(action)
    expect(current).toHaveBeenCalledOnce()
    expect(first).not.toHaveBeenCalled()
  })

  it("uses whole Query activity to pause both pagination directions", () => {
    const onLoadOlder = vi.fn(), onLoadNewer = vi.fn()
    rtlRender(React.createElement(Probe, { value: props({ isFetching: true, hasMore: true, hasMoreNewer: true, onLoadOlder, onLoadNewer }) }))
    expect(mocks.paginationInputs.slice(-2)).toEqual([
      expect.objectContaining({ direction: "older", isFetching: true }),
      expect.objectContaining({ direction: "newer", isFetching: true }),
    ])
  })

  it("decouples opposite-direction fetching locks and suppresses far-from-edge or sub-150ms loading flashes", () => {
    const onLoadOlder = vi.fn(), onLoadNewer = vi.fn()
    scrollNode.scrollTop = 1200
    const view = rtlRender(React.createElement(Probe, {
      value: props({
        historyStartKnown: false,
        hasMore: true,
        hasMoreNewer: true,
        isFetching: true,
        isFetchingOlder: true,
        isFetchingNewer: false,
        onLoadOlder,
        onLoadNewer,
      }),
    }))
    expect(mocks.paginationInputs.slice(-2)).toEqual([
      expect.objectContaining({ direction: "older", isFetching: true }),
      expect.objectContaining({ direction: "newer", isFetching: false }),
    ])
    // Far from top edge (scrollTop=1200), even past 150ms grace, older loading row stays hidden.
    act(() => { vi.advanceTimersByTime(200) })
    expect(latest.items[0]).toMatchObject({ kind: "leading", hidden: true, leadingState: "hidden" })

    // Reversing direction (newer fetching, older idle) only marks newer as fetching.
    view.rerender(React.createElement(Probe, {
      value: props({
        historyStartKnown: false,
        hasMore: true,
        hasMoreNewer: true,
        isFetching: true,
        isFetchingOlder: false,
        isFetchingNewer: true,
        onLoadOlder,
        onLoadNewer,
      }),
    }))
    expect(mocks.paginationInputs.slice(-2)).toEqual([
      expect.objectContaining({ direction: "older", isFetching: false }),
      expect.objectContaining({ direction: "newer", isFetching: true }),
    ])
    // Sub-150ms fetch even near bottom does not flash trailing loading row.
    scrollNode.scrollTop = scrollNode.scrollHeight - scrollNode.clientHeight
    act(() => { vi.advanceTimersByTime(100) })
    expect(latest.items.at(-1)?.kind).not.toBe("trailing")
    act(() => { vi.advanceTimersByTime(60) })
    expect(latest.items.at(-1)).toMatchObject({ kind: "trailing", key: "rail:trailing" })
  })

  it("keeps loading, reading and both pagination directions tied to the current scroll owner", () => {
    const messageNeighborhood = { page: {}, older: true, newer: true }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, { value: props({ loading: true, messageNeighborhood }) })
      )
    })
    expect(latest.isLoading).toBe(false)
    expect(mocks.scrollInputs[0]).toMatchObject({ initialScrollReady: true, positionDataState: "pending" })
    expect((mocks.scrollInputs[0] as { items: unknown }).items).toBe(latest.items)
    expect(mocks.paginationInputs.slice(0, 2)).toEqual([
      expect.objectContaining({
        scrollRef: mocks.scrollRef,
        count: latest.items.length,
        enabled: false,
        isError: false,
        onBeforeLoad: mocks.captureOlderPageAnchor,
        direction: "older",
        requestKey: messageNeighborhood.page,
      }),
      expect.objectContaining({
        scrollRef: mocks.scrollRef,
        count: latest.items.length,
        enabled: false,
        isError: false,
        onBeforeLoad: mocks.captureNewerPageAnchor,
        direction: "newer",
        requestKey: messageNeighborhood.page,
      }),
    ])
    expect(latest.scrollRef).toBe(mocks.scrollRef)
    expect(latest.tailPaddingEnd).toBeTypeOf("number")
    expect(latest.readPositionReady).toBe(false)
    expect(latest.pillCount).toBe(2)
    expect(latest.pillMode).toBe("scroll")
    expect(latest.pillOnClick).toBe(mocks.scrollToBottom)
    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({ loading: true, messages: [], messageNeighborhood }),
      }))
    })
    expect(latest.isLoading).toBe(true)
    act(() => mocks.finishPosition("success"))
    mocks.readPositionReady = true
    mocks.paginationEnabled = true
    renderer!.rerender(React.createElement(Probe, { value: props({ loading: false, messageNeighborhood }) }))
    expect(latest.isLoading).toBe(false)
    expect(latest.readPositionReady).toBe(true)
    expect(mocks.paginationInputs.slice(-2)).toEqual([
      expect.objectContaining({ direction: "older", enabled: true, onBeforeLoad: mocks.captureOlderPageAnchor }),
      expect.objectContaining({ direction: "newer", enabled: true, onBeforeLoad: mocks.captureNewerPageAnchor }),
    ])
    mocks.readPositionReady = false
    mocks.paginationEnabled = false
    renderer!.rerender(React.createElement(Probe, { value: props({ loading: false, messageNeighborhood }) }))
    expect(latest.readPositionReady).toBe(false)
    expect(mocks.paginationInputs.slice(-2)).toEqual([
      expect.objectContaining({ direction: "older", enabled: false }),
      expect.objectContaining({ direction: "newer", enabled: false }),
    ])
  })

  it("delegates the shared tail padding to the original virtualizer hook", () => {
    act(() => {
      rtlRender(React.createElement(Probe, { value: props(), capsuleHeight: 40 }))
    })
    expect(mocks.scrollInputs.at(-1)).toEqual(expect.objectContaining({
      tailPaddingEnd: 32,
    }))
  })

  it("keeps the virtual tail fixed when typing visibility changes", () => {
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe, {
        value: props({ typingUsers: [] }),
        capsuleHeight: 40,
      }))
    })
    const withoutTyping = mocks.scrollInputs.at(-1) as { tailPaddingEnd: number }

    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({ typingUsers: ["Alice"] }),
        capsuleHeight: 40,
      }))
    })
    const withTyping = mocks.scrollInputs.at(-1) as { tailPaddingEnd: number }

    expect(withoutTyping.tailPaddingEnd).toBe(32)
    expect(withTyping.tailPaddingEnd).toBe(withoutTyping.tailPaddingEnd)
  })

  it("uses one capsule reservation for a loading tail and removes it when hidden", () => {
    scrollNode.scrollTop = scrollNode.scrollHeight - scrollNode.clientHeight
    const value = props({ hasMoreNewer: true, isFetchingNewer: true })
    const view = rtlRender(React.createElement(Probe, { value, capsuleHeight: 40 }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ tailPaddingEnd: 32, viewportInsetEnd: 40 })
    act(() => { vi.advanceTimersByTime(150) })
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ tailPaddingEnd: 40, viewportInsetEnd: 40 })
    view.rerender(React.createElement(Probe, { value, capsuleHeight: 0 }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ tailPaddingEnd: 0, viewportInsetEnd: 0 })
    view.rerender(React.createElement(Probe, { value: props(), capsuleHeight: 40 }))
    expect(mocks.scrollInputs.at(-1)).toMatchObject({ tailPaddingEnd: 32, viewportInsetEnd: 40 })
  })

  it("reveals an authoritative empty window immediately and skips positioning effects", () => {
    act(() => {
      rtlRender(React.createElement(Probe, {
        value: props({ loading: false, messages: [] }),
      }))
    })
    expect(latest).toMatchObject({
      isLoading: false,
      initialPosition: {
        phase: "revealed",
        showSkeleton: false,
        contentVisible: true,
      },
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it("reveals qualified rows immediately while retaining separate read qualification", () => {
    let view: ReturnType<typeof rtlRender>
    act(() => {
      view = rtlRender(React.createElement(Probe, { value: props() }))
    })
    expect(latest.initialPosition).toMatchObject({
      phase: "revealed",
      showSkeleton: false,
      contentVisible: true,
      contentInteractive: true,
    })
    expect(latest.readPositionReady).toBe(false)
    const settle = () => mocks.finishPosition("success")
    act(() => settle())
    expect(latest.initialPosition).toMatchObject({
      phase: "revealed",
      contentVisible: true,
    })
    expect(latest.initialPosition.phase).toBe("revealed")
    expect(latest.readPositionReady).toBe(false)
    act(() => view.rerender(React.createElement(Probe, { value: props({ loading: true }) })))
    expect(latest.initialPosition).toMatchObject({ phase: "revealed", showSkeleton: false })
  })

  it("keeps an incomplete jump-to-present count unknown instead of using visible rows", () => {
    act(() => { rtlRender(React.createElement(Probe, { value: props({ hasMoreNewer: true, unreadCount: undefined }) })) })
    expect(latest.pillMode).toBe("jump")
    expect(latest.pillCount).toBeUndefined()
  })

  it("preserves requested pagination callbacks and gives jump mode server-count precedence", () => {
    scrollNode.scrollTop = scrollNode.scrollHeight - scrollNode.clientHeight
    const readingPage = {}
    const loadOlder = vi.fn()
    const loadNewer = vi.fn()
    const jumpToPresent = vi.fn()
    act(() => {
      rtlRender(React.createElement(Probe, {
        value: props({
          newDividerBefore: "m1",
          initialScrollReady: false,
          hasMore: true,
          messageNeighborhood: { page: readingPage, older: true, newer: true },
          isFetchingOlder: true,
          onLoadOlder: loadOlder,
          hasMoreNewer: true,
          isFetchingNewer: true,
          onLoadNewer: loadNewer,
          onJumpToPresent: jumpToPresent,
          presentVersion: 7,
          unreadCount: 9,
          viewerUserId: "viewer_1",
        }),
      }))
    })
    act(() => { vi.advanceTimersByTime(150) })
    expect(mocks.scrollInputs.at(-1)).toMatchObject({
      items: expect.any(Array),
      newDividerBefore: "m1",
      initialScrollReady: false,
      hasMoreNewer: true,
      isFetchingOlder: true,
      isFetchingNewer: true,
      presentVersion: 7,
      hasMoreOlder: true,
      tailPaddingEnd: 0,
      onScrollTargetPositioned: expect.any(Function),
    })
    expect(mocks.paginationInputs.slice(-2)).toEqual([
      expect.objectContaining({
        scrollRef: mocks.scrollRef,
        count: latest.items.length,
        enabled: false,
        hasMore: true,
        isFetching: true,
        isError: false,
        onBeforeLoad: mocks.captureOlderPageAnchor,
        onLoad: loadOlder,
        direction: "older",
        requestKey: readingPage,
      }),
      expect.objectContaining({
        scrollRef: mocks.scrollRef,
        count: latest.items.length,
        enabled: false,
        hasMore: true,
        isFetching: true,
        isError: false,
        onBeforeLoad: mocks.captureNewerPageAnchor,
        onLoad: loadNewer,
        direction: "newer",
        requestKey: readingPage,
      }),
    ])
    expect(latest.pillCount).toBe(9)
    expect(latest.pillMode).toBe("jump")
    expect(latest.pillOnClick).toBeTypeOf("function")
    act(() => latest.pillOnClick())
    expect(jumpToPresent).toHaveBeenCalledOnce()
  })

  it("publishes scroll roots cleanup-first without a hero measurement prerequisite", () => {
    const first = vi.fn(), second = vi.fn()
    const renderer = rtlRender(React.createElement(Probe, { value: props({ onScrollRoot: first }), attachHero: false }))
    expect(first).toHaveBeenCalledWith(scrollNode)
    expect(mocks.scrollInputs.at(-1)).not.toHaveProperty("heroHeight")
    expect(mocks.scrollInputs.at(-1)).not.toHaveProperty("heroMeasured")
    renderer.rerender(React.createElement(Probe, { value: props({ onScrollRoot: second }), attachHero: false }))
    expect(first.mock.calls.at(-1)).toEqual([null])
    expect(second).toHaveBeenCalledWith(scrollNode)
    expect(first.mock.invocationCallOrder.at(-1)!).toBeLessThan(second.mock.invocationCallOrder[0])
    renderer.unmount()
    expect(second.mock.calls.at(-1)).toEqual([null])
  })

  it("delegates explicit-target readiness to the scroll owner and preserves state across channel-only changes", () => {
    const consumed = vi.fn()
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe, {
        value: props({ scrollToMessageId: "m2", onScrollTargetConsumed: consumed }),
      }))
    })
    expect((mocks.scrollInputs.at(-1) as { initialScrollReady: boolean }).initialScrollReady).toBe(true)
    expect(latest.initialPosition.phase).toBe("revealed")
    expect(latest.readPositionReady).toBe(false)
    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({
          messages: [baseMessage, { ...baseMessage, id: "m2" }],
          scrollToMessageId: "m2",
          onScrollTargetConsumed: consumed,
        }),
      }))
    })
    expect((mocks.scrollInputs.at(-1) as { initialScrollReady: boolean }).initialScrollReady).toBe(true)
    expect(consumed).toHaveBeenCalledOnce()
    const settleAnchor = () => mocks.finishPosition("success")
    act(() => settleAnchor())
    expect(latest.initialPosition.phase).toBe("revealed")
    visibleMessageIds = ["m2"]
    runNextFrame()
    expect(latest.initialPosition.phase).toBe("revealed")
    expect(latest.initialPosition.phase).toBe("revealed")
    act(() => {
      latest.onEnterSelectId("m2")
      latest.setShareOpen(true)
    })
    expect(latest.jumped).toBe("m2")
    expect(latest.selectedIds).toEqual(new Set(["m2"]))
    expect(latest.shareOpen).toBe(true)

    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({
          channel: "random",
          messages: [baseMessage, { ...baseMessage, id: "m2" }],
          scrollToMessageId: "m2",
          onScrollTargetConsumed: consumed,
        }),
      }))
    })
    expect(latest.jumped).toBe("m2")
    expect(latest.selectedIds).toEqual(new Set(["m2"]))
    expect(latest.shareOpen).toBe(true)
    expect(consumed).toHaveBeenCalledOnce()

    act(() => latest.closeShare())
    expect(latest.shareOpen).toBe(false)
    expect(latest.selectMode).toBe(false)
    expect(latest.selectedIds).toEqual(new Set())

    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({ initialScrollReady: false, scrollToMessageId: null }),
      }))
    })
    expect((mocks.scrollInputs.at(-1) as { initialScrollReady: boolean }).initialScrollReady).toBe(false)
    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({
          messages: [baseMessage, { ...baseMessage, id: "m2" }],
          scrollToMessageId: "m2",
          onScrollTargetConsumed: consumed,
        }),
      }))
    })
    expect(consumed).toHaveBeenCalledTimes(2)
  })

  it("keeps selected-message regrouping asymmetric around replies", () => {
    const reply = { ...baseMessage, id: "reply", replyTo: { id: "p", authorName: "P", text: "x" } }
    const ordinary = { ...baseMessage, id: "ordinary", createdAt: new Date(1000).toISOString() }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, { value: props({ messages: [reply, ordinary] }) })
      )
    })
    act(() => {
      latest.onEnterSelectId("reply")
      latest.onToggleSelectId("ordinary")
    })
    expect(latest.selectedMessages.map((message) => [message.id, message.grouped]))
      .toEqual([["reply", false], ["ordinary", true]])

    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        value: props({ messages: [ordinary, reply] }),
      }))
      latest.onEnterSelectId("ordinary")
      latest.onToggleSelectId("reply")
    })
    expect(latest.selectedMessages.map((message) => [message.id, message.grouped]))
      .toEqual([["ordinary", false], ["reply", false]])
  })

  it("regroups selected messages by stable author id despite stale raw names", () => {
    const first = { ...baseMessage, id: "first", authorName: "Old Alice" }
    const second = {
      ...baseMessage,
      id: "second",
      authorName: "New Alice",
      createdAt: new Date(1000).toISOString(),
    }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, { value: props({ messages: [first, second] }) })
      )
    })
    act(() => {
      latest.onEnterSelectId("first")
      latest.onToggleSelectId("second")
    })

    expect(latest.selectedMessages.map((message) => [message.id, message.grouped]))
      .toEqual([["first", false], ["second", true]])
    act(() => renderer.unmount())
  })

  it("falls back to author name when selected legacy messages have no author id", () => {
    const first = { ...baseMessage, id: "first", authorId: undefined }
    const second = {
      ...baseMessage,
      id: "second",
      authorId: undefined,
      createdAt: new Date(1000).toISOString(),
    }
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, { value: props({ messages: [first, second] }) })
      )
    })
    act(() => {
      latest.onEnterSelectId("first")
      latest.onToggleSelectId("second")
    })

    expect(latest.selectedMessages.map((message) => [message.id, message.grouped]))
      .toEqual([["first", false], ["second", true]])
    act(() => renderer.unmount())
  })

  it("closes the share dialog before exiting selection mode", () => {
    const source = readWebSource(
      "src/components/community/messages/list/message-list-controller.ts",
    )
    const closeShare = source.slice(
      source.indexOf("const closeShare = useCallback"),
      source.indexOf("return {", source.indexOf("const closeShare = useCallback")),
    )
    expect(closeShare.indexOf("setShareOpen(false)")).toBeGreaterThan(-1)
    expect(closeShare.indexOf("setShareOpen(false)")).toBeLessThan(
      closeShare.indexOf("exitSelect()"),
    )
  })

  it("does not write scroll position for footer-owned selection controls", () => {
    const source = readWebSource(
      "src/components/community/messages/list/message-list-controller.ts",
    )
    expect(source).not.toContain("keepSelectionClearOfRail")
    expect(source).not.toContain("SELECTION_RAIL_GAP_PX")
    expect(source).not.toContain("[data-selection=\"active\"]")
  })

  it("uses owner completion and clears highlight after actual visibility", () => {
    const consumed = vi.fn()
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, {
          value: props({ scrollToMessageId: "m1", onScrollTargetConsumed: consumed }),
        })
      )
    })
    expect(mocks.jumpToIndex).not.toHaveBeenCalled()
    expect(consumed).toHaveBeenCalledWith("m1")
    expect(latest.jumped).toBe("m1")
    runNextFrame()
    act(() => vi.advanceTimersByTime(1599))
    expect(latest.jumped).toBe("m1")
    act(() => vi.advanceTimersByTime(1))
    expect(latest.jumped).toBeNull()
    act(() => renderer!.unmount())
  })

  it("delegates a loaded target to the owner even when its hero is virtualized away", () => {
    const consumed = vi.fn()
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, {
          attachHero: false,
          value: props({ scrollToMessageId: "m1", onScrollTargetConsumed: consumed }),
        })
      )
    })
    expect(mocks.jumpToIndex).not.toHaveBeenCalled()
    expect(consumed).toHaveBeenCalledWith("m1")

    act(() => {
      renderer!.rerender(React.createElement(Probe, {
        attachHero: true,
        value: props({
          hero: "mounted",
          scrollToMessageId: "m1",
          onScrollTargetConsumed: consumed,
        }),
      }))
    })
    expect(mocks.jumpToIndex).not.toHaveBeenCalled()
    expect(consumed).toHaveBeenCalledWith("m1")
    act(() => renderer!.unmount())
  })

  it("cancels explicit-target frames and transition timers when the keyed mount leaves", () => {
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe, {
        value: props({ scrollToMessageId: "m1" }),
      }))
    })
    const pendingFrames = [...frameCallbacks.keys()]
    expect(pendingFrames).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)

    act(() => renderer!.unmount())
    for (const frame of pendingFrames) expect(cancelFrame).toHaveBeenCalledWith(frame)
    expect(frameCallbacks.size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("bounds invisible-target polling and gives the newest pending frame and timer ownership", () => {
    visibleMessageIds = []
    let renderer: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, { value: props({ messages: [baseMessage, { ...baseMessage, id: "m2" }] }) })
      )
    })
    act(() => mocks.finishPosition("success"))
    expect(latest.initialPosition.phase).toBe("revealed")
    expect(latest.initialPosition.phase).toBe("revealed")
    act(() => latest.jumpTo("m1", "auto"))
    for (let index = 0; index < 120; index += 1) runNextFrame()
    expect(requestFrame).toHaveBeenCalledTimes(120)
    expect(frameCallbacks.size).toBe(0)
    expect(latest.jumped).toBe("m1")
    act(() => vi.advanceTimersByTime(1600))
    expect(latest.jumped).toBeNull()

    visibleMessageIds = []
    act(() => latest.jumpTo("m1", "smooth"))
    const replacedFrame = [...frameCallbacks.keys()][0]
    act(() => latest.jumpTo("m2", "smooth"))
    expect(cancelFrame).toHaveBeenCalledWith(replacedFrame)
    expect(frameCallbacks.has(replacedFrame)).toBe(false)
    expect(latest.jumped).toBe("m2")
    visibleMessageIds = ["m2"]
    runNextFrame()

    act(() => vi.advanceTimersByTime(400))
    visibleMessageIds = ["m1"]
    act(() => latest.jumpTo("m1", "smooth"))
    runNextFrame()
    expect(vi.getTimerCount()).toBe(1)
    act(() => vi.advanceTimersByTime(1200))
    expect(latest.jumped).toBe("m1")
    act(() => vi.advanceTimersByTime(399))
    expect(latest.jumped).toBe("m1")
    act(() => vi.advanceTimersByTime(1))
    expect(latest.jumped).toBeNull()
    expect(mocks.jumpToIndex.mock.calls.slice(-3)).toEqual([
      ["m1", "smooth"],
      ["m2", "smooth"],
      ["m1", "smooth"],
    ])

    act(() => latest.jumpTo("m1"))
    runNextFrame()
    expect(vi.getTimerCount()).toBe(1)
    act(() => renderer!.unmount())
    expect(vi.getTimerCount()).toBe(0)

    visibleMessageIds = []
    act(() => {
      renderer = rtlRender(
        React.createElement(Probe, { value: props({ messages: [baseMessage, { ...baseMessage, id: "m2" }] }) })
      )
    })
    act(() => latest.jumpTo("m1"))
    const pendingFrame = [...frameCallbacks.keys()][0]
    act(() => renderer!.unmount())
    expect(cancelFrame).toHaveBeenCalledWith(pendingFrame)
    expect(vi.getTimerCount()).toBe(0)
  })

  it("treats tall peer messages covering at least 20% of viewport height as visible and rejects thin slivers", () => {
    mocks.readPositionReady = true
    mocks.readingTail = false
    const tallPeer = (seq: number) => ({ ...baseMessage, id: `m${seq}`, seq, authorId: "peer" })
    const makeBoundary = (seq: number | null, afterSeq = 1) => ({
      afterSeq,
      target: seq === null ? null : { id: `m${seq}`, seq },
    })

    // Viewport is 400px tall (top=0, bottom=400). Message m2 is 3000px tall.
    // 1) Only 40px visible (top=360..3360) -> < 80px (20% of 400px) -> NOT visible -> triggers onReadNewBoundary.
    let tallRect = { top: 360, bottom: 3360, left: 0, right: 300, width: 300, height: 3000 }
    currentScrollNode = {
      scrollTop: 0,
      scrollHeight: 4000,
      clientHeight: 400,
      isConnected: true,
      querySelectorAll: () => [{
        dataset: { msgId: "m2" },
        getBoundingClientRect: () => tallRect,
      }],
      getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 300, width: 300, height: 400 }),
    } as unknown as HTMLDivElement

    const readSliver = vi.fn().mockResolvedValue({ boundary: makeBoundary(2, 1), latestSeq: 2 })
    const sliverView = rtlRender(React.createElement(Probe, {
      value: props({
        messages: [tallPeer(1)],
        newBoundary: makeBoundary(null, 1),
        viewerUserId: "viewer",
        onReadNewBoundary: readSliver,
      }),
    }))
    sliverView.rerender(React.createElement(Probe, {
      value: props({
        messages: [tallPeer(1), tallPeer(2)],
        newBoundary: makeBoundary(null, 1),
        viewerUserId: "viewer",
        onReadNewBoundary: readSliver,
      }),
    }))
    expect(readSliver).toHaveBeenCalledExactlyOnceWith(1)
    sliverView.unmount()

    // 2) 100px visible (top=300..3300) -> >= 80px (20% of 400px) despite ratio 100/3000 = 0.033 -> visible -> skips onReadNewBoundary.
    tallRect = { top: 300, bottom: 3300, left: 0, right: 300, width: 300, height: 3000 }
    const readTallVisible = vi.fn()
    const visibleView = rtlRender(React.createElement(Probe, {
      value: props({
        messages: [tallPeer(1)],
        newBoundary: makeBoundary(null, 1),
        viewerUserId: "viewer",
        onReadNewBoundary: readTallVisible,
      }),
    }))
    visibleView.rerender(React.createElement(Probe, {
      value: props({
        messages: [tallPeer(1), tallPeer(2)],
        newBoundary: makeBoundary(null, 1),
        viewerUserId: "viewer",
        onReadNewBoundary: readTallVisible,
      }),
    }))
    expect(readTallVisible).not.toHaveBeenCalled()
    visibleView.unmount()
  })

  it("folds consecutive bot errors, toggles expand/collapse with scope memory, and auto-expands on jumpTo", () => {
    const makeBotErr = (id: string, seq: number, createdAt: string) => ({
      ...baseMessage,
      id,
      seq,
      authorId: "bot-err-1",
      authorName: "Claudette",
      createdAt,
      botError: {
        kind: "bot_error" as const,
        version: 1 as const,
        botId: "bot-err-1",
        eventId: `ev-${id}`,
        scope: "runtime",
        code: "agy.prompt_failed",
        message: `Boom ${id}`,
        model: "gemini-4-neon-high",
        occurredAt: createdAt,
      },
    })
    const errMessages = [
      makeBotErr("be-1", 1, "2026-01-01T10:00:00.000Z"),
      makeBotErr("be-2", 2, "2026-01-01T10:05:00.000Z"),
      makeBotErr("be-3", 3, "2026-01-01T10:10:00.000Z"),
    ]

    const view = rtlRender(React.createElement(Probe, {
      value: props({ channelId: "dm-bot-fold", messages: errMessages }),
    }))
    expect(latest.items.find((item) => item.kind === "bot_error_fold")).toMatchObject({
      groupId: "be-1",
      count: 2,
      expanded: false,
    })
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-3"])

    // Toggle expand and collapse
    act(() => latest.toggleBotErrorGroup("be-1"))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-1", "be-2", "be-3"])

    act(() => latest.toggleBotErrorGroup("be-1"))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-3"])

    // jumpTo targeting a hidden error auto-expands its containing fold group
    act(() => latest.jumpTo("be-2"))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-1", "be-2", "be-3"])
    expect(mocks.jumpToIndex).toHaveBeenCalledWith("be-2", expect.any(String))

    // Prepending an older error to the expanded group keeps it expanded instead of silently re-collapsing.
    const withPrepended = [makeBotErr("be-0", 0, "2026-01-01T09:55:00.000Z"), ...errMessages]
    act(() => {
      view.rerender(React.createElement(Probe, {
        value: props({ channelId: "dm-bot-fold", messages: withPrepended }),
      }))
    })
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-0", "be-1", "be-2", "be-3"])

    // Toggling hide with memberIds cleanly collapses even after prepend + jump expansion.
    const expandedFold = latest.items.find((item) => item.kind === "bot_error_fold")
    expect(expandedFold?.kind).toBe("bot_error_fold")
    act(() => latest.toggleBotErrorGroup(expandedFold!.groupId, expandedFold!.kind === "bot_error_fold" ? expandedFold.memberIds : undefined))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-3"])
    view.unmount()

    // scrollToMessageId targeting a folded error persists expansion after onScrollTargetConsumed clears scrollToMessageId.
    const consumed = vi.fn()
    const scrollView = rtlRender(React.createElement(Probe, {
      value: props({
        channelId: "dm-bot-scroll-target",
        messages: errMessages,
        scrollToMessageId: "be-2",
        onScrollTargetConsumed: consumed,
      }),
    }))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-1", "be-2", "be-3"])
    expect(consumed).toHaveBeenCalledWith("be-2")

    // Clearing scrollToMessageId after consumption must NOT snap the card back inside a collapsed pill.
    act(() => {
      scrollView.rerender(React.createElement(Probe, {
        value: props({
          channelId: "dm-bot-scroll-target",
          messages: errMessages,
          scrollToMessageId: null,
          onScrollTargetConsumed: consumed,
        }),
      }))
    })
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["be-1", "be-2", "be-3"])
    scrollView.unmount()
  })

  it("auto-expands folded botMemoryUpdate runs on jumpTo and scrollToMessageId", () => {
    const makeMemMsg = (id: string, seq: number, createdAt: string) => ({
      ...baseMessage,
      id,
      seq,
      authorId: "bot-mem-1",
      authorName: "Elwira",
      content: "Updated memory (1 line)",
      createdAt,
      botMemoryUpdate: {
        kind: "bot_memory_updated" as const,
        version: 1 as const,
        botId: "bot-mem-1",
        eventId: `ev-${id}`,
        occurredAt: createdAt,
        memoryChanged: true,
        addedLines: 1,
        removedLines: 0,
      },
    })
    const memMessages = [
      makeMemMsg("bm-1", 1, "2026-01-01T10:00:00.000Z"),
      makeMemMsg("bm-2", 2, "2026-01-01T10:01:00.000Z"),
      makeMemMsg("bm-3", 3, "2026-01-01T10:02:00.000Z"),
      makeMemMsg("bm-4", 4, "2026-01-01T10:03:00.000Z"),
    ]

    const view = rtlRender(React.createElement(Probe, {
      value: props({ channelId: "dm-mem-fold", messages: memMessages }),
    }))
    expect(latest.items.find((item) => item.kind === "private_event_fold")).toMatchObject({
      groupId: "sys:bm-1",
      count: 2,
      expanded: false,
    })
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["bm-3", "bm-4"])

    act(() => latest.jumpTo("bm-2"))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["bm-1", "bm-2", "bm-3", "bm-4"])
    const expandedFold = latest.items.find((item) => item.kind === "private_event_fold")
    expect(expandedFold?.kind).toBe("private_event_fold")
    act(() => latest.togglePrivateEventGroup(
      expandedFold!.groupId,
      expandedFold!.kind === "private_event_fold" ? expandedFold.memberGroupIds : undefined,
    ))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["bm-3", "bm-4"])
    view.unmount()

    const consumed = vi.fn()
    const scrollView = rtlRender(React.createElement(Probe, {
      value: props({
        channelId: "dm-mem-scroll-target",
        messages: memMessages,
        scrollToMessageId: "bm-2",
        onScrollTargetConsumed: consumed,
      }),
    }))
    expect(latest.items.filter((item) => item.kind === "message").map((item) => item.m.id)).toEqual(["bm-1", "bm-2", "bm-3", "bm-4"])
    expect(consumed).toHaveBeenCalledWith("bm-2")
    scrollView.unmount()
  })

  it("exits message selection mode on Escape only when share modal is closed", () => {
    const keydownListeners = new Set<(event: KeyboardEvent) => void>()
    vi.stubGlobal("window", {
      setTimeout,
      clearTimeout,
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame: cancelFrame,
      addEventListener: vi.fn((type: string, cb: (event: KeyboardEvent) => void) => {
        if (type === "keydown") keydownListeners.add(cb)
      }),
      removeEventListener: vi.fn((type: string, cb: (event: KeyboardEvent) => void) => {
        if (type === "keydown") keydownListeners.delete(cb)
      }),
    })
    const view = rtlRender(React.createElement(Probe, { value: props({ messages: [baseMessage] }) }))
    expect(keydownListeners.size).toBe(0)

    act(() => latest.onEnterSelectId("m1"))
    expect(latest.selectMode).toBe(true)
    expect(keydownListeners.size).toBe(1)

    const preventDefault = vi.fn()
    act(() => {
      for (const listener of [...keydownListeners]) {
        listener({ key: "Escape", defaultPrevented: false, preventDefault } as unknown as KeyboardEvent)
      }
    })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(latest.selectMode).toBe(false)
    expect(latest.selectedIds.size).toBe(0)
    expect(keydownListeners.size).toBe(0)

    act(() => {
      latest.onEnterSelectId("m1")
      latest.setShareOpen(true)
    })
    expect(keydownListeners.size).toBe(0)
    view.unmount()
  })

  it("copies formatted selected messages to clipboard and exits select mode", async () => {
    mocks.toast.mockClear()
    mocks.toast.error.mockClear()
    const writeText = vi.fn().mockResolvedValue(undefined)
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    const messages = [
      { ...baseMessage, id: "m1", authorId: "u1", authorName: "Alice", content: "First note", createdAt: "2026-06-01T12:00:00Z" },
      { ...baseMessage, id: "m2", authorId: "u2", authorName: "Bob", content: "Second note", createdAt: "2026-06-01T12:02:00Z" },
    ]
    const view = rtlRender(React.createElement(Probe, {
      value: props({
        messages,
        resolveUserName: (id) => (id === "u1" ? "Alice Live" : id === "u2" ? "Bob Live" : id),
      }),
    }))
    try {
      act(() => {
        latest.onEnterSelectId("m1")
        latest.onToggleSelectId("m2")
      })
      expect(latest.selectMode).toBe(true)
      await act(async () => {
        await latest.copySelectedMessages()
      })
      expect(writeText).toHaveBeenCalledOnce()
      const copied = writeText.mock.calls[0]?.[0] as string
      expect(copied).toContain("Alice Live (")
      expect(copied).toContain("First note")
      expect(copied).toContain("Bob Live (")
      expect(copied).toContain("Second note")
      expect(mocks.toast).toHaveBeenCalledWith("Copied 2 messages")
      expect(latest.selectMode).toBe(false)
      expect(latest.selectedIds.size).toBe(0)

      writeText.mockRejectedValueOnce(new Error("Clipboard blocked"))
      act(() => latest.onEnterSelectId("m1"))
      await act(async () => {
        await latest.copySelectedMessages()
      })
      expect(mocks.toast.error).toHaveBeenCalledWith("Couldn't copy selected messages")
      expect(latest.selectMode).toBe(true)
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true })
      view.unmount()
    }
  })
})
