import React from "react"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { MessageListSkeleton, renderMessageListView as renderView } from "./message-list-view"
import { ComposerAccessoryRail } from "../composer/composer-accessory-rail"
import { MessageShareDialog } from "../message-share-dialog"
import type { MessageListController } from "./message-list-controller"
import type { ResolvedMessageListProps } from "./message-list-types"

vi.mock("../composer/composer-accessory-rail", () => ({
  ComposerAccessoryRail: vi.fn((props: Record<string, unknown>) => React.createElement("accessory-rail", props)),
  MessageSelectionFooter: ({
    selectedCount,
    onCancel,
    onCopy,
    onForward,
    onShare,
  }: {
    selectedCount: number
    onCancel: () => void
    onCopy?: () => void
    onForward?: () => void
    onShare: () => void
  }) => React.createElement("div", { "data-selection": "active" },
    React.createElement("button", {
      "aria-label": "Cancel message selection",
      onClick: onCancel,
    }),
    onCopy ? React.createElement("button", {
      "aria-label": `Copy ${selectedCount} selected messages`,
      onClick: onCopy,
    }) : null,
    onForward ? React.createElement("button", {
      "aria-label": `Forward ${selectedCount} selected messages`,
      onClick: onForward,
    }) : null,
    React.createElement("button", {
      "aria-label": `Share ${selectedCount} selected messages as image`,
      onClick: onShare,
    })),
}))
vi.mock("../message-share-dialog", () => ({ MessageShareDialog: vi.fn(() => null) }))
vi.mock("../../shell/shell-overlays-bundle", async () => ({
  MessageShareDialog: (await import("../message-share-dialog")).MessageShareDialog,
  ForwardMessageDialog: (await import("../forward-message-dialog")).ForwardMessageDialog,
}))
beforeAll(async () => {
  await import("../../shell/shell-overlays-bundle")
})
vi.mock("@/components/ui/number-ticker", () => ({
  NumberTicker: ({ value }: { value: number }) => React.createElement("ticker", { value }),
}))
const mockedRail = vi.mocked(ComposerAccessoryRail)
const mockedShareDialog = vi.mocked(MessageShareDialog)

function initialPosition(
  overrides: Partial<MessageListController["initialPosition"]> = {},
): MessageListController["initialPosition"] {
  return {
    phase: "revealed",
    showSkeleton: false,
    contentVisible: true,
    contentInteractive: true,
    ...overrides,
  }
}

function props(overrides: Partial<ResolvedMessageListProps> = {}): ResolvedMessageListProps {
  return {
    channel: "general",
    messages: [{
      id: "m1",
      type: "chat",
      authorName: "Alice",
      content: "hi",
      createdAt: new Date(0).toISOString(),
    }],
    loading: true,
    typingUsers: ["Alice"],
    onOpenThread: vi.fn(),
    variant: "channel",
    initialScrollReady: true,
    ...overrides,
  }
}

function controller(overrides: Partial<MessageListController> = {}): MessageListController {
  return {
    items: [{ kind: "message", key: "m1", m: props().messages[0] }],
    isLoading: false,
    initialPosition: initialPosition(),
    jumped: null,
    selectMode: false,
    selectedIds: new Set(),
    selectedMessages: [],
    shareOpen: false,
    setShareOpen: vi.fn(),
    exitSelect: vi.fn(),
    copySelectedMessages: vi.fn(),
    closeShare: vi.fn(),
    onEnterSelectId: vi.fn(),
    onToggleSelectId: vi.fn(),
    scrollRef: { current: null },
    tailPaddingEnd: 16,
    readPositionReady: true,
    jumpTo: vi.fn(),
    pillCount: 3,
    pillMode: "jump",
    pillOnClick: vi.fn(),
    ...overrides,
  } as MessageListController
}

describe("renderMessageListView", () => {
  let accessoryFooterSlot: HTMLDivElement
  function renderMessageListView(...args: Parameters<typeof renderView>) {
    return renderView(args[0], args[1], args[2], args[3], accessoryFooterSlot, args[5])
  }
  beforeEach(() => {
    vi.clearAllMocks()
    accessoryFooterSlot = document.createElement("div")
    document.body.appendChild(accessoryFooterSlot)
  })
  afterEach(() => accessoryFooterSlot.remove())

  it("keeps warm non-empty loading data on the loaded DOM with typing and the away pill", () => {
    const listProps = props()
    const state = controller()
    const renderRows = vi.fn(() => React.createElement("virtual-rows"))
    const renderer = render(renderMessageListView(listProps, state, renderRows))
    expect(mockedRail).toHaveBeenCalledWith(expect.objectContaining({
      typingNames: ["Alice"],
      scrollCount: 3,
    }), undefined)
    expect(mockedRail.mock.calls.at(-1)?.[0]).not.toHaveProperty("composerOverlap")
    const scrollerBoundary = renderer.container.querySelector("[data-message-scroller-boundary]")!
    expect(renderer.container.querySelector("[data-message-list-content]")).toHaveClass(
      "pl-(--community-composer-inline-start)", "pr-(--community-composer-inline-end)",
    )
    expect(scrollerBoundary.querySelectorAll("accessory-rail")).toHaveLength(0)
    expect(accessoryFooterSlot.querySelectorAll("accessory-rail")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-message-typing-space]")).toHaveLength(0)
    expect(renderRows).toHaveBeenCalledOnce()
    expect(renderer.container.querySelectorAll("virtual-rows")).toHaveLength(1)
    expect(renderer.container.querySelectorAll(".mb-6")).toHaveLength(0)
  })

  it.each([
    { kind: "entry", ready: false },
    { kind: "target", ready: false },
  ])("keeps cached $kind failure out of flow with read/page readiness $ready", ({ kind, ready }) => {
    const input = props({ loading: false })
    const state = controller({ readPositionReady: ready, paginationEnabled: ready })
    const renderRows = () => React.createElement("p", { "data-testid": "cached-body" }, "Original cached message")
    const renderer = render(renderMessageListView(input, state, renderRows))
    const root = renderer.container.firstElementChild!
    const flow = [...root.children]
    const scroller = renderer.getByTestId("community-message-scroller")
    const content = renderer.container.querySelector("[data-message-list-content]")!
    const rows = [...content.children]
    const body = renderer.getByTestId("cached-body")
    const failure = new Error("Transient loading failure")
    renderer.rerender(renderMessageListView(
      { ...input, initialLoadError: kind === "entry" ? failure : null, targetLoadError: kind === "target" ? failure : null },
      state,
      renderRows,
    ))
    expect(renderer.queryByRole("alert")).toBeNull()
    expect(renderer.queryByRole("button", { name: /Retry/ })).toBeNull()
    expect([...root.children]).toEqual(flow)
    expect([...content.children]).toEqual(rows)
    expect(renderer.getByTestId("cached-body")).toBe(body)
    expect(content.textContent).toBe("Original cached message")
    expect(renderer.getByTestId("community-message-scroller")).toBe(scroller)
    expect(content).toHaveAttribute("data-read-position-ready", String(ready))
    expect(scroller).toHaveAttribute("data-pagination-enabled", String(ready))
    renderer.rerender(renderMessageListView(input, state, renderRows))
    expect([...root.children]).toEqual(flow)
    expect(renderer.getByTestId("cached-body")).toBe(body)
    expect(renderer.getByTestId("community-message-scroller")).toBe(scroller)
  })


  it("does not restore an accessory overlay inside the list while its Footer target is absent", () => {
    const renderer = render(renderView(props(), controller(), () => React.createElement("virtual-rows")))
    expect(mockedRail).not.toHaveBeenCalled()
    expect(renderer.container.querySelector("accessory-rail")).toBeNull()
    expect(renderer.getByTestId("community-message-scroller")).toBeInTheDocument()
  })

  it.each([[undefined, 0], [40, 40]] as const)("keeps the same loading wrappers without the interactive rail for capsule input %s and %ipx tail", (capsuleHeight, expectedHeight) => {
    const listProps = props({ messages: [] })
    const state = controller({
      isLoading: true,
      initialPosition: initialPosition({
        phase: "skeleton",
        showSkeleton: true,
        contentVisible: false,
        contentInteractive: false,
      }),
      pillCount: 8,
    })
    const renderRows = vi.fn(() => React.createElement("virtual-rows"))
    const renderer = render(renderMessageListView(listProps, state, renderRows, null, null, capsuleHeight))
    expect(renderer.getByTestId("community-message-scroller")).toHaveAttribute("data-composer-occlusion", String(expectedHeight))
    expect(renderer.container.firstElementChild).toHaveClass(
      "relative", "flex", "min-h-0", "flex-1", "flex-col",
    )
    expect(mockedRail).not.toHaveBeenCalled()
    expect(renderRows).not.toHaveBeenCalled()
    expect(renderer.container.querySelectorAll(".mb-6")).toHaveLength(1)
    expect(renderer.container.querySelectorAll("[data-message-typing-space]")).toHaveLength(0)
    const content = renderer.container.querySelector<HTMLElement>("[data-message-list-content]")!
    expect(content).not.toHaveClass("opacity-0")
    expect(content).not.toHaveClass("transition-opacity", "duration-300")
    expect(content.querySelector("[data-message-list-skeleton-tail]")).toHaveClass("shrink-0")
    expect(content.querySelector("[data-message-list-skeleton-tail]")).toHaveStyle({ height: `${expectedHeight}px` })
    expect(renderer.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()
    expect(renderer.queryByText(/Beginning of the channel/)).toBeNull()
  })

  it("keeps qualified rows visible without a secondary positioning skeleton while read readiness is pending", () => {
    const renderRows = vi.fn(() => React.createElement("virtual-rows"))
    const renderer = render(renderMessageListView(
      props({ loading: false }),
      controller({ readPositionReady: false, initialPosition: initialPosition() }),
      renderRows,
    ))
    const content = renderer.container.querySelector<HTMLElement>("[data-message-list-content]")!
    expect(renderRows).toHaveBeenCalledOnce()
    expect(renderer.container.querySelector("virtual-rows")).toBeInTheDocument()
    expect(content).toHaveAttribute("data-initial-position-phase", "revealed")
    expect(content).toHaveAttribute("data-read-position-ready", "false")
    expect(content).toHaveAttribute("aria-hidden", "false")
    expect(content).not.toHaveAttribute("inert")
    expect(content.style.visibility).toBe("")
    expect(content).not.toHaveClass("opacity-0", "transition-opacity", "duration-300")
    const scroller = renderer.getByTestId("community-message-scroller")
    expect(renderer.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()
    expect(scroller).toHaveAttribute("aria-busy", "false")
    expect(scroller).not.toHaveAttribute("inert")
    expect(mockedRail).toHaveBeenCalled()
  })

  it.each([[undefined, 40], [0, 0], [40, 40]] as const)("reserves the supplied capsule input %s as %ipx in the standalone skeleton", (capsuleHeight, expectedHeight) => {
    const renderer = render(React.createElement(MessageListSkeleton, { capsuleHeight }))
    expect(renderer.getByTestId("community-message-scroller")).toHaveAttribute("data-composer-occlusion", String(expectedHeight))
    const content = renderer.container.querySelector<HTMLElement>("[data-message-list-content]")!
    const tail = content.querySelector("[data-message-list-skeleton-tail]")

    expect(content).not.toHaveClass("pb-4", "sm:pb-6", "pb-14", "sm:pb-18")
    expect(tail).toHaveAttribute("aria-hidden", "true")
    expect(tail).toHaveClass("shrink-0")
    expect(tail).toHaveStyle({ height: `${expectedHeight}px` })
    expect(content).toHaveClass("pl-(--community-composer-inline-start)", "pr-(--community-composer-inline-end)")
  })

  it("keeps the same rows mounted and visible across read readiness without replaying a skeleton", () => {
    const mounted = vi.fn()
    const unmounted = vi.fn()
    function Rows() {
      React.useLayoutEffect(() => { mounted(); return unmounted }, [])
      return React.createElement("virtual-rows")
    }
    const renderRows = () => React.createElement(Rows)
    const renderer = render(renderMessageListView(
      props({ loading: false }),
      controller({ readPositionReady: false, initialPosition: initialPosition() }),
      renderRows,
    ))
    const content = renderer.container.querySelector<HTMLElement>("[data-message-list-content]")!
    const scroller = renderer.getByTestId("community-message-scroller")
    const rows = content.querySelector("virtual-rows")
    expect(content).toHaveAttribute("data-read-position-ready", "false")
    expect(content.style.visibility).toBe("")
    expect(content).toHaveAttribute("aria-hidden", "false")
    expect(content).not.toHaveAttribute("inert")
    expect(renderer.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()
    renderer.rerender(renderMessageListView(props({ loading: true }), controller(), renderRows))
    expect(content).toHaveAttribute("data-read-position-ready", "true")
    expect(content).not.toHaveClass("opacity-0", "transition-opacity", "duration-300")
    expect(content).not.toHaveAttribute("inert")
    expect(renderer.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()
    expect(renderer.getByTestId("community-message-scroller")).toBe(scroller)
    expect(content.querySelector("virtual-rows")).toBe(rows)
    expect(scroller).toHaveAttribute("aria-busy", "false")
    expect(mounted).toHaveBeenCalledOnce()
    expect(unmounted).not.toHaveBeenCalled()
  })

  it("routes typing through the rail without adding a dynamic flex sibling", () => {
    const renderer = render(renderMessageListView(
      props({ loading: false, typingUsers: [] }),
      controller({ isLoading: false, pillCount: 0 }),
      () => React.createElement("virtual-rows"),
    ))
    expect(mockedRail).toHaveBeenLastCalledWith(expect.objectContaining({
      typingNames: [],
      scrollCount: 0,
    }), undefined)
    expect(renderer.container.querySelectorAll("[data-message-typing-space]")).toHaveLength(0)
    renderer.rerender(renderMessageListView(
      props({ loading: false, typingUsers: ["Alice"] }),
      controller({ isLoading: false, pillCount: 0 }),
      () => React.createElement("virtual-rows"),
    ))
    expect(mockedRail).toHaveBeenLastCalledWith(expect.objectContaining({
      typingNames: ["Alice"],
    }), undefined)
  })

  it("leaves tail spacing to the virtualizer across scroll and selection state", () => {
    const renderer = render(renderMessageListView(
      props(),
      controller({ pillCount: 0 }),
      () => React.createElement("virtual-rows"),
    ))
    const content = () => renderer.container.querySelector<HTMLElement>("[data-message-list-content]")!
    for (const state of [
      { pillCount: 0, selectMode: false },
      { pillCount: 2, selectMode: false },
      { pillCount: 0, selectMode: true },
    ]) {
      expect(content()).not.toHaveClass("pb-4", "sm:pb-6", "pb-14", "sm:pb-18")
      renderer.rerender(renderMessageListView(
        props(),
        controller({ pillCount: state.pillCount, selectMode: state.selectMode }),
        () => React.createElement("virtual-rows"),
      ))
    }
    expect(content()).not.toHaveClass("pb-4", "sm:pb-6")
  })

  it("wires selection actions through the footer slot and closes the share dialog", async () => {
    const exitSelect = vi.fn()
    const copySelectedMessages = vi.fn()
    const setShareOpen = vi.fn()
    const closeShare = vi.fn()
    const state = controller({
      selectMode: true,
      selectedIds: new Set(["m1"]),
      selectedMessages: props().messages,
      shareOpen: true,
      exitSelect,
      copySelectedMessages,
      setShareOpen,
      closeShare,
    })
    const footerSlot = document.createElement("div")
    document.body.appendChild(footerSlot)
    const renderer = render(renderMessageListView(
      props(),
      state,
      () => React.createElement("virtual-rows"),
      footerSlot,
    ))
    expect(mockedRail).not.toHaveBeenCalled()
    expect(footerSlot.querySelector("[data-selection='active']")).not.toBeNull()
    const cancel = footerSlot.querySelector<HTMLButtonElement>(
      '[aria-label="Cancel message selection"]',
    )!
    const copy = footerSlot.querySelector<HTMLButtonElement>(
      '[aria-label="Copy 1 selected messages"]',
    )!
    const share = footerSlot.querySelector<HTMLButtonElement>(
      '[aria-label="Share 1 selected messages as image"]',
    )!
    cancel.click()
    expect(exitSelect).toHaveBeenCalledOnce()
    copy.click()
    expect(copySelectedMessages).toHaveBeenCalledOnce()
    share.click()
    expect(setShareOpen).toHaveBeenCalledWith(true)
    await waitFor(() => expect(mockedShareDialog).toHaveBeenCalled())
    expect(mockedShareDialog).toHaveBeenCalledWith(expect.objectContaining({
      m: state.selectedMessages,
      open: true,
      onClose: closeShare,
    }), undefined)
    mockedShareDialog.mock.calls.at(-1)![0].onClose()
    expect(closeShare).toHaveBeenCalledOnce()
    expect(renderer.container.querySelectorAll("accessory-rail")).toHaveLength(0)
    footerSlot.remove()
  })

  it("keeps nonempty content at the native origin with edges delegated to rows", () => {
    const state = controller({ readPositionReady: false })
    const renderRows = vi.fn(() => React.createElement("virtual-rows"))
    const renderer = render(renderMessageListView(props({ hasMore: true, hasMoreNewer: true }), state, renderRows))
    const content = renderer.container.querySelector("[data-message-list-content]")!
    expect(content.children).toHaveLength(1)
    expect(content).toHaveClass("min-h-full")
    expect(content).not.toHaveClass("pt-8", "justify-end")
    expect(content).toHaveAttribute("data-read-position-ready", "false")
    expect(renderer.queryByText(/Beginning of the channel/)).toBeNull()
    expect(renderer.container.querySelectorAll(".h-8")).toHaveLength(0)
    renderer.rerender(renderMessageListView(props({ messages: [], historyStartKnown: true }), state, renderRows))
    expect(content).toHaveClass("pt-8", "min-h-full")
    expect(content).not.toHaveClass("justify-end")
    expect(content.firstElementChild).toHaveClass("mt-auto")
    expect(renderer.getByText(/Beginning of the channel/)).toBeInTheDocument()
    renderer.rerender(renderMessageListView(props({ messages: [] }), state, renderRows))
    expect(renderer.queryByText(/Beginning of the channel/)).toBeNull()
    renderer.rerender(renderMessageListView(
      props({
        messages: [],
        historyStartKnown: true,
        privateEvents: [{
          id: "pe-1",
          eventKind: "schedule",
          source: "Schedule",
          summary: "Daily check",
          createdAt: new Date(0).toISOString(),
        }],
      }),
      controller({
        readPositionReady: false,
        items: [{
          kind: "private_event",
          key: "pe:pe-1",
          event: {
            id: "pe-1",
            eventKind: "schedule",
            source: "Schedule",
            summary: "Daily check",
            createdAt: new Date(0).toISOString(),
          },
        }],
      }),
      renderRows,
    ))
    expect(content).not.toHaveClass("pt-8")
    expect(renderer.container.querySelectorAll("virtual-rows")).toHaveLength(1)
  })

  it("keeps the original scroller mounted through a cold error and retry, without rendering an empty hero", () => {
    const retry = vi.fn()
    const renderRows = vi.fn(() => React.createElement("virtual-rows"))
    const state = controller({ initialPosition: initialPosition({ phase: "skeleton", showSkeleton: true, contentVisible: false, contentInteractive: false }) })
    const input = props({ messages: [], initialLoadError: new Error("timeout"), onRetryInitialLoad: retry })
    const view = render(renderMessageListView(input, state, renderRows))
    const scroller = view.container.querySelector('[data-testid="community-message-scroller"]')
    expect(scroller).toHaveAttribute("data-slot", "scroll-area-viewport")
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(retry).toHaveBeenCalledOnce()
    expect(renderRows).not.toHaveBeenCalled()
    expect(view.getByRole("alert")).toBeVisible()
    expect(view.container.querySelector("[data-message-list-content]")).not.toHaveAttribute("inert")
    expect(view.container.querySelector("[data-message-list-content]")).not.toHaveClass("pt-8", "pl-(--community-composer-inline-start)", "pr-(--community-composer-inline-end)")
    expect(view.container.querySelector("[data-message-positioning-skeleton]")).toBeNull()
    expect(view.queryByText(/Beginning of the channel/)).toBeNull()
    view.rerender(renderMessageListView({ ...input, retryingInitialLoad: true }, state, renderRows))
    expect(view.getByRole("button", { name: "Retrying…" })).toBeDisabled()
    expect(view.container.querySelector('[data-testid="community-message-scroller"]')).toBe(scroller)
    view.rerender(renderMessageListView(props({ loading: false }), controller(), renderRows))
    expect(view.container.querySelector('[data-testid="community-message-scroller"]')).toBe(scroller)
    expect(view.queryByRole("alert")).toBeNull()
    expect(renderRows).toHaveBeenCalledOnce()
  })

  it("keeps flex-col bottom anchoring by default and switches ScrollAreaContent to block flow when alignTop is true", () => {
    const renderRows = () => React.createElement("virtual-rows")
    const view = render(renderMessageListView(props(), controller(), renderRows))
    const content = view.container.querySelector("[data-message-list-content]")!
    expect(content).toHaveClass("flex", "min-h-full", "flex-col")

    view.rerender(renderMessageListView(props({ alignTop: true }), controller(), renderRows))
    expect(content).toHaveClass("min-h-full")
    expect(content).not.toHaveClass("flex", "flex-col")
  })

  it("hides Forward in selection footer when disableForward is true or a selected message is a workTurn", () => {
    const footerSlot = document.createElement("div")
    document.body.appendChild(footerSlot)
    try {
      const workMessage = {
        ...props().messages[0]!,
        id: "m-work",
        workTurn: {
          kind: "work_turn" as const,
          turnId: "t1",
          runtime: "codex",
          status: "completed" as const,
          blocks: [{ kind: "text" as const, text: "Done" }],
        },
      }
      const view = render(renderMessageListView(
        props({ channelId: "ch-1" }),
        controller({
          selectMode: true,
          selectedIds: new Set(["m1"]),
          selectedMessages: props().messages,
        }),
        () => React.createElement("virtual-rows"),
        footerSlot,
      ))
      expect(footerSlot.querySelector('[aria-label="Forward 1 selected messages"]')).not.toBeNull()
      expect(footerSlot.querySelector('[aria-label="Share 1 selected messages as image"]')).not.toBeNull()

      view.rerender(renderMessageListView(
        props({ channelId: "ch-1", messages: [workMessage] }),
        controller({
          selectMode: true,
          selectedIds: new Set(["m-work"]),
          selectedMessages: [workMessage],
        }),
        () => React.createElement("virtual-rows"),
        footerSlot,
      ))
      expect(footerSlot.querySelector('[aria-label="Forward 1 selected messages"]')).toBeNull()
      expect(footerSlot.querySelector('[aria-label="Share 1 selected messages as image"]')).not.toBeNull()

      view.rerender(renderMessageListView(
        props({ channelId: "ch-1", disableForward: true }),
        controller({
          selectMode: true,
          selectedIds: new Set(["m1"]),
          selectedMessages: props().messages,
        }),
        () => React.createElement("virtual-rows"),
        footerSlot,
      ))
      expect(footerSlot.querySelector('[aria-label="Forward 1 selected messages"]')).toBeNull()
      expect(footerSlot.querySelector('[aria-label="Share 1 selected messages as image"]')).not.toBeNull()
    } finally {
      footerSlot.remove()
    }
  })

  it.each([0, 40])("keeps bottom scroll-fade on a non-scrolling layer in ScrollAreaRoot driven by data-overflow-y-end for capsuleHeight=%i", async (capsuleHeight) => {
    const view = render(renderMessageListView(
      props({ loading: false }),
      controller(),
      () => React.createElement("virtual-rows"),
      null,
      accessoryFooterSlot,
      capsuleHeight,
    ))
    const scrollArea = view.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
    const fadeLayer = view.container.querySelector<HTMLElement>('[data-slot="message-list-fade-layer"]')!
    const viewport = view.getByTestId("community-message-scroller")

    expect(fadeLayer).not.toBeNull()
    expect(fadeLayer.parentElement).toBe(scrollArea)
    expect(fadeLayer).toHaveClass("relative", "z-10", "size-full", "min-h-0", "min-w-0", "alook-rounded-inherit")
    if (capsuleHeight >= 40) expect(fadeLayer).toHaveAttribute("data-fade-static", "")
    else expect(fadeLayer).not.toHaveAttribute("data-fade-static")
    expect(viewport.parentElement).toBe(fadeLayer)
    expect(viewport).not.toHaveClass("scroll-fade-b", "supports-[animation-timeline:scroll()]:scroll-fade-b")

    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 200 })
    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1200 })
    Object.defineProperty(viewport, "clientWidth", { configurable: true, value: 320 })
    Object.defineProperty(viewport, "scrollWidth", { configurable: true, value: 320 })

    await act(async () => {
      viewport.scrollTop = 0
      fireEvent.scroll(viewport)
      await Promise.resolve()
    })
    expect(scrollArea).toHaveAttribute("data-overflow-y-end")
    expect(viewport).toHaveAttribute("data-overflow-y-end")
    const scrollbar = scrollArea.querySelector<HTMLElement>('[data-slot="scroll-area-scrollbar"]')
    expect(scrollbar).not.toBeNull()
    expect(scrollbar!.parentElement).toBe(scrollArea)
    expect(fadeLayer.contains(scrollbar)).toBe(false)

    await act(async () => {
      viewport.scrollTop = 1000
      fireEvent.scroll(viewport)
      await Promise.resolve()
    })
    expect(scrollArea).not.toHaveAttribute("data-overflow-y-end")
    expect(viewport).not.toHaveAttribute("data-overflow-y-end")
    view.unmount()

    const skeleton = render(React.createElement(MessageListSkeleton, { capsuleHeight }))
    const skeletonRoot = skeleton.container.querySelector<HTMLElement>('[data-slot="scroll-area"]')!
    const skeletonFadeLayer = skeleton.container.querySelector<HTMLElement>('[data-slot="message-list-fade-layer"]')!
    const skeletonViewport = skeleton.getByTestId("community-message-scroller")
    expect(skeletonFadeLayer.parentElement).toBe(skeletonRoot)
    expect(skeletonFadeLayer).toHaveClass("relative", "z-10", "size-full", "min-h-0", "min-w-0", "alook-rounded-inherit")
    if (capsuleHeight >= 40) expect(skeletonFadeLayer).toHaveAttribute("data-fade-static", "")
    else expect(skeletonFadeLayer).not.toHaveAttribute("data-fade-static")
    expect(skeletonViewport.parentElement).toBe(skeletonFadeLayer)
    expect(skeletonViewport).not.toHaveClass("scroll-fade-b", "supports-[animation-timeline:scroll()]:scroll-fade-b")
  })

  it("marks message-stream-row as a named inline-size container for synchronous CSS timeline slot reservation", () => {
    const view = render(renderMessageListView(props(), controller(), () => React.createElement("virtual-rows")))
    const streamRow = view.container.querySelector<HTMLElement>('[data-slot="message-stream-row"]')
    expect(streamRow).not.toBeNull()
    expect(streamRow).toHaveClass("@container/message-stream", "relative", "flex", "min-h-0", "min-w-0", "flex-1")
    view.unmount()
  })

})
