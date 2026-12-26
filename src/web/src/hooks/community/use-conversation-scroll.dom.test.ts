import { createElement } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, createMatchMediaMock, fireEvent, render } from "@/test/react-dom-harness"
import {
  bodyTop,
  installMessageScrollFixture,
  message,
  mount as rawMount,
  resize,
  resizeMeasureBeforeScroll,
  restoreMessageScrollFixture,
  runFrames,
  scrollFixture,
} from "@/test/message-scroll-fixture"
import type { MessageRequestResult } from "@/lib/community/messages/message-position"
import type { useConversationScroll } from "./use-conversation-scroll"
import { NativeKeyboardSync } from "@/hooks/use-native-keyboard"

type MountArgs = Parameters<typeof rawMount>
type PageAnchorReceive = (req: { accepted: true; completed: Promise<MessageRequestResult> }) => void

const mountedViews: Array<{ unmount: () => void }> = []

function mount(...args: MountArgs) {
  const handle = rawMount(...args)
  mountedViews.push(handle.view)
  return handle
}

function unmountHandle(handle: { view: { unmount: () => void } }) {
  const index = mountedViews.indexOf(handle.view)
  if (index !== -1) mountedViews.splice(index, 1)
  handle.view.unmount()
}

function maxScrollOf(root: HTMLElement): number {
  return root.scrollHeight - root.clientHeight
}

function distanceToBottom(root: HTMLElement): number {
  return root.scrollHeight - root.clientHeight - root.scrollTop
}

function setScrollAndDispatch(root: HTMLElement, top?: number): void {
  act(() => {
    if (top !== undefined) root.scrollTop = top
    root.dispatchEvent(new Event("scroll"))
  })
}

function expectAtBottom(root: HTMLElement, tolerance = 1): void {
  expect(distanceToBottom(root)).toBeLessThanOrEqual(tolerance)
}

function captureVisibleAnchor(root: HTMLElement) {
  const visible = Array.from(root.querySelectorAll<HTMLElement>("[data-msg-id]"))
    .find((el) => el.getBoundingClientRect().bottom > 1)!
  const id = visible.dataset.msgId!
  return { id, top: bodyTop(root, id) }
}

function expectAnchorStable(root: HTMLElement, anchor: { id: string; top: number }): void {
  expect(Math.abs(bodyTop(root, anchor.id) - anchor.top)).toBeLessThanOrEqual(1)
}

function makeMessages(count: number, prefix = "m", startIndex = 0) {
  return Array.from({ length: count }, (_, i) => message(`${prefix}${i + startIndex}`))
}

function makeSizedMessages(count: number, prefix: string, height = 184, startIndex = 1) {
  const items = makeMessages(count, prefix, startIndex)
  for (const item of items) scrollFixture.bodyHeights.set(item.m.id, height)
  return items
}

function sizedMessage(id: string, height: number) {
  scrollFixture.bodyHeights.set(id, height)
  return message(id)
}

function mockNoReducedMotion(preserveOtherQueries = false) {
  const original = window.matchMedia.bind(window)
  const fallback = createMatchMediaMock(false)
  return vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    if (preserveOtherQueries) {
      const result = original(query)
      return query === "(prefers-reduced-motion: reduce)" ? { ...result, matches: false } : result
    }
    return fallback(query)
  })
}

function spySmoothScrollTo(options: { suppress?: boolean; target?: HTMLElement } = {}) {
  const { suppress = true, target } = options
  const smoothCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
  const host = target ?? HTMLElement.prototype
  const originalScrollTo = host.scrollTo
  vi.spyOn(host, "scrollTo").mockImplementation(function (this: HTMLElement, arg?: ScrollToOptions | number) {
    if (typeof arg === "object" && arg?.behavior === "smooth") {
      smoothCalls.push({ top: arg.top ?? this.scrollTop, behavior: arg.behavior })
      if (suppress) return
    }
    return Reflect.apply(originalScrollTo, target ?? this, [arg])
  })
  return {
    smoothCalls,
    targets: () => smoothCalls.map((call) => call.top),
    clear: () => { smoothCalls.length = 0 },
  }
}

function capturePageRequest(captureFn: () => false | PageAnchorReceive) {
  let complete!: (result: MessageRequestResult) => void
  const completed = new Promise<MessageRequestResult>((resolve) => { complete = resolve })
  let receive!: false | PageAnchorReceive
  act(() => { receive = captureFn() })
  expect(receive).toBeTypeOf("function")
  return {
    completed,
    attach() {
      act(() => { if (typeof receive === "function") receive({ accepted: true, completed }) })
    },
    async resolve(result: MessageRequestResult) {
      await act(async () => {
        complete(result)
        await completed
      })
    },
  }
}

function countScrollHeightReads(root: HTMLElement) {
  let count = 0
  const desc = Object.getOwnPropertyDescriptor(root, "scrollHeight")
    ?? Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight")
  Object.defineProperty(root, "scrollHeight", {
    configurable: true,
    get() {
      count += 1
      return desc?.get ? desc.get.call(root) : 0
    },
  })
  return () => count
}

function installClampingScrollTop(root: HTMLElement, extraClampOffset = 0) {
  const protoDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")
  let backing = root.scrollTop
  let clamped = false
  Object.defineProperty(root, "scrollTop", {
    configurable: true,
    get() {
      const max = Math.max(0, maxScrollOf(root))
      if (backing > max && (extraClampOffset === 0 || !clamped)) {
        clamped = true
        backing = Math.max(0, max - extraClampOffset)
        protoDesc?.set?.call(root, backing)
      }
      return backing
    },
    set(value: number) {
      const max = Math.max(0, maxScrollOf(root))
      backing = Math.max(0, Math.min(value, max))
      protoDesc?.set?.call(root, backing)
    },
  })
  return { wasClamped: () => clamped }
}

const KEYBOARD_CSS_PROPS = [
  "--alook-keyboard-progress",
  "--alook-keyboard-bottom",
  "--alook-kb-layout-progress",
  "--alook-kb-visual-progress",
  "--alook-kb-translate-y",
  "--alook-kb-transition",
] as const

async function withOverlayKeyboardHarness(
  input: MountArgs[0],
  run: (
    h: ReturnType<typeof rawMount>,
    dispatchKbChange: (detail: { targetInset: number; sequence: number; durationMs?: number; phase?: string }) => void,
  ) => Promise<void> | void,
) {
  const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit")
  const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
  const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth")
  const baseEvent = {
    mode: "overlay-gpu",
    viewportWidth: 400,
    durationMs: 0,
    easing: "cubic-bezier(0.32, 0.72, 0, 1)",
    phase: "settled",
  }
  Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 })
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: {
      messageHandlers: {
        alookKeyboard: {
          postMessage: async () => ({ ...baseEvent, targetInset: 0, sequence: 0 }),
        },
      },
    },
  })
  const kbSync = render(createElement(NativeKeyboardSync))
  const h = rawMount(input)
  const dispatchKbChange = (detail: { targetInset: number; sequence: number; durationMs?: number; phase?: string }) => {
    act(() => {
      window.dispatchEvent(new CustomEvent("alook:keyboard-change", { detail: { ...baseEvent, ...detail } }))
    })
  }
  try {
    await act(async () => { await Promise.resolve() })
    await run(h, dispatchKbChange)
  } finally {
    h.view.unmount()
    kbSync.unmount()
    for (const prop of KEYBOARD_CSS_PROPS) document.documentElement.style.removeProperty(prop)
    document.documentElement.removeAttribute("data-alook-kb-animating")
    if (originalWebkit) Object.defineProperty(window, "webkit", originalWebkit)
    else Reflect.deleteProperty(window, "webkit")
    if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
    else Reflect.deleteProperty(window, "__TAURI__")
    if (originalWidth) Object.defineProperty(window, "innerWidth", originalWidth)
  }
}

beforeEach(installMessageScrollFixture)
afterEach(() => {
  while (mountedViews.length > 0) mountedViews.pop()!.unmount()
  restoreMessageScrollFixture()
})

describe("useConversationScroll", () => {
  it("anchors short lists at the bottom via mt-auto and snaps tall lists to bottom instantaneously before paint", () => {
    const short = mount({ items: [message("m1"), message("m2")] })
    expect(short.root.scrollTop).toBe(0)
    expect(short.root.scrollHeight).toBe(short.root.clientHeight)
    const rowsEl = short.root.querySelector<HTMLElement>("[data-message-rows]")!
    expect(rowsEl).toHaveClass("mt-auto")
    expect(rowsEl.getBoundingClientRect().top).toBeGreaterThan(0)
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(true)
    unmountHandle(short)

    const tall = mount()
    expect(tall.root.scrollHeight).toBeGreaterThan(tall.root.clientHeight)
    expect(tall.root.scrollTop).toBe(maxScrollOf(tall.root))
    expect(tall.root.querySelector<HTMLElement>("[data-message-rows]")!.getBoundingClientRect().top).toBeLessThan(0)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.readingTail).toBe(true)
  })

  it("synchronously pins live peer appends to maxScroll without smooth scroll or belowCount flash", () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo({ suppress: false })

    const observedBelow: number[] = []
    const h = mount(undefined, false, () => { observedBelow.push(scrollFixture.latest.belowCount) })
    observedBelow.length = 0
    smooth.clear()

    h.update({ items: [...h.input.items, message("live-1")] })
    expect(h.root.scrollTop).toBe(maxScrollOf(h.root))
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)

    h.update({ items: [...h.input.items, message("live-2")] })
    expect(h.root.scrollTop).toBe(maxScrollOf(h.root))
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(observedBelow.every((count) => count === 0)).toBe(true)
  })

  it("preserves exact reading anchor synchronously across older prepends, above-fold row growth, and viewport resizes (WebKit-safe)", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    h.move(400)
    expect(onTakeover).toHaveBeenCalled()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.belowCount).toBeGreaterThan(0)

    const anchor = captureVisibleAnchor(h.root)

    h.update({ items: [message("old-1"), message("old-2"), message("old-3"), ...h.input.items] })
    expectAnchorStable(h.root, anchor)

    scrollFixture.bodyHeights.set("old-1", 260)
    resize()
    expectAnchorStable(h.root, anchor)

    const topBeforePeer = h.root.scrollTop
    h.update({ items: [...h.input.items, message("peer-while-reading")] })
    expect(h.root.scrollTop).toBe(topBeforePeer)
    expect(scrollFixture.latest.followingTail).toBe(false)
  })

  it("enforces strict 40px physical tail re-attach boundary even on tall messages with belowCount === 0", () => {
    scrollFixture.bodyHeights.set("m13", 1200)
    const h = mount()
    h.move(maxScrollOf(h.root) - 600)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(false)

    // 600px away from physical bottom must stay detached even when belowCount === 0.
    fireEvent.wheel(h.root, { deltaY: 20 })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.readingTail).toBe(false)

    // Scrolling down into the physical 40px tail zone re-attaches cleanly.
    setScrollAndDispatch(h.root, maxScrollOf(h.root) - 20)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)

    const before = h.root.scrollTop
    scrollFixture.height -= 160
    resize()
    expect(h.root.scrollTop).toBe(before + 160)
    expect(scrollFixture.latest.followingTail).toBe(true)

    fireEvent.wheel(h.root, { deltaY: -20 })
    act(() => h.root.scrollTo({ top: h.root.scrollTop - 20 }))
    runFrames()
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const detachedTop = h.root.scrollTop
    h.update({ items: [...h.input.items, message("peer-detached")] })
    expect(h.root.scrollTop).toBe(detachedTop)
  })

  it("keeps unloaded newer pages detached and exposes jumpToPresentVisible", () => {
    scrollFixture.bodyHeights.set("m13", 1200)
    const h = mount({ hasMoreNewer: true })
    h.move(maxScrollOf(h.root) - 600)
    fireEvent.wheel(h.root, { deltaY: 20 })
    runFrames()
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(false)
  })

  it("tracks viewer last message visibility across visible, below, and above states and hides on jumpTo", async () => {
    const rows = Array.from({ length: 40 }, (_, i) => message(`m${i}`))

    const h1 = mount({ items: rows, trackedMessageId: "m39" })
    expect(scrollFixture.latest.trackedMessageVisibility).toBe("visible")
    unmountHandle(h1)

    const h2 = mount({ items: rows, trackedMessageId: "m39", initialPositionMessageId: "m0" })
    expect(scrollFixture.latest.trackedMessageVisibility).toBe("below")
    act(() => scrollFixture.latest.jumpTo("m39", "auto"))
    resize()
    expect(scrollFixture.latest.trackedMessageVisibility).toBe("visible")
    unmountHandle(h2)

    mount({ items: rows, trackedMessageId: "m5" })
    expect(scrollFixture.latest.trackedMessageVisibility).toBe("above")
    act(() => scrollFixture.latest.jumpTo("m5", "auto"))
    resize()
    expect(scrollFixture.latest.trackedMessageVisibility).toBe("visible")
  })

  it("supports scrollToMessageId, user cancellation, and foreground resume from hidden", async () => {
    const onPositioned = vi.fn()
    const onCancelled = vi.fn()
    const h = mount({
      items: makeMessages(30),
      scrollToMessageId: "m5",
      positionDataState: "pending",
      targetPositionDataState: "pending",
      onScrollTargetPositioned: onPositioned,
      onScrollTargetCancelled: onCancelled,
    })
    expect(onPositioned).not.toHaveBeenCalled()
    fireEvent.wheel(h.root, { deltaY: -20 })
    expect(onCancelled).toHaveBeenCalledWith("m5")
    unmountHandle(h)

    const h2 = mount()
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    h2.update({ active: false })
    h2.update({ items: [...h2.input.items, message("hidden-peer")] })
    expect(scrollFixture.latest.readPositionReady).toBe(false)
    h2.update({ active: true })
    expect(h2.root.scrollTop).toBe(maxScrollOf(h2.root))
    expect(scrollFixture.latest.readPositionReady).toBe(true)
  })

  it("serializes pagination anchors through MessageRequest completion and reports reading message", async () => {
    const reading = vi.fn()
    const beforeWindow = {}
    const nextWindow = {}
    const h = mount({ messageWindow: beforeWindow, onReadingMessage: reading })
    expect(reading).toHaveBeenCalled()
    h.move(200)

    const page = capturePageRequest(() => (h.input.items.length > 0 ? scrollFixture.latest.captureOlderPageAnchor() : false))
    expect(scrollFixture.latest.paginationRequestPending).toBe(true)
    page.attach()

    const beforeTop = bodyTop(h.root, "m2")
    await page.resolve({ status: "success", window: nextWindow })
    h.update({
      items: [message("p1"), message("p2"), message("p3"), ...h.input.items],
      messageWindow: nextWindow,
    })
    expect(Math.abs(bodyTop(h.root, "m2") - beforeTop)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.paginationRequestPending).toBe(false)
  })

  it("snaps tall live tail appends synchronously without smooth scroll or false unpin", () => {
    mockNoReducedMotion(true)
    const h = mount()
    expect(scrollFixture.latest.followingTail).toBe(true)

    const smooth = spySmoothScrollTo({ suppress: false, target: h.root })
    scrollFixture.bodyHeights.set("tall-append", 260)
    h.update({ items: [...h.input.items, message("tall-append")] })
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(distanceToBottom(h.root)).toBe(0)
  })

  it("does not restart smooth scrollToBottom on intermediate scroll frames", () => {
    mockNoReducedMotion(true)
    const h = mount()
    h.move(200)
    expect(scrollFixture.latest.followingTail).toBe(false)

    const smoothCalls: ScrollToOptions[] = []
    Object.defineProperty(h.root, "scrollTo", {
      configurable: true,
      value(options: ScrollToOptions) { smoothCalls.push(options) },
    })

    act(() => { scrollFixture.latest.scrollToBottom() })
    expect(smoothCalls).toHaveLength(1)
    expect(smoothCalls[0].behavior).toBe("smooth")

    const max = maxScrollOf(h.root)
    setScrollAndDispatch(h.root, Math.round((200 + max) / 2))
    expect(smoothCalls).toHaveLength(1)

    setScrollAndDispatch(h.root, max)
    runFrames()
    expect(smoothCalls).toHaveLength(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(distanceToBottom(h.root)).toBe(0)
  })

  it("retains pinned follow after clamped click and downward inputs at bottom", () => {
    const h = mount()
    expect(scrollFixture.latest.followingTail).toBe(true)

    fireEvent.pointerDown(h.root, { pointerId: 1 })
    fireEvent.pointerUp(document, { pointerId: 1 })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)

    for (const action of [
      () => fireEvent.wheel(h.root, { deltaY: 120 }),
      () => fireEvent.keyDown(h.root, { key: "ArrowDown" }),
      () => fireEvent.keyDown(h.root, { key: "PageDown" }),
      () => fireEvent.keyDown(h.root, { key: "End" }),
      () => fireEvent.keyDown(h.root, { key: " " }),
    ]) {
      action()
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
    }

    h.update({ items: [...h.input.items, message("after-clamped-input")] })
    expectAtBottom(h.root)
  })

  it("follows passive appends within CONVERSATION_TAIL_SPACE_PX and preserves distance=2 on viewport resize", () => {
    const h = mount()
    setScrollAndDispatch(h.root, maxScrollOf(h.root) - 2)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(distanceToBottom(h.root)).toBe(2)

    scrollFixture.height += 120
    resize()
    expect(distanceToBottom(h.root)).toBe(2)

    scrollFixture.height -= 120
    resize()
    expect(distanceToBottom(h.root)).toBe(2)

    h.update({ items: [...h.input.items, message("passive-within-tail")] })
    expectAtBottom(h.root)

    const nextMax = maxScrollOf(h.root)
    setScrollAndDispatch(h.root, nextMax - 40)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)

    setScrollAndDispatch(h.root, nextMax - 41)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    const beforeAwayTop = h.root.scrollTop
    scrollFixture.height += 120
    resize()
    const expectedClampedTop = Math.min(beforeAwayTop, Math.max(0, maxScrollOf(h.root)))
    expect(Math.abs(h.root.scrollTop - expectedClampedTop)).toBeLessThanOrEqual(1)
    scrollFixture.height -= 120
    resize()
    expect(Math.abs(h.root.scrollTop - expectedClampedTop)).toBeLessThanOrEqual(1)

    h.update({ items: [...h.input.items, message("passive-beyond-tail")] })
    expect(Math.abs(h.root.scrollTop - expectedClampedTop)).toBeLessThanOrEqual(1)
  })

  it("clears retired older viewport-fill suppression after user scroll reports a new reading message", async () => {
    const reading = vi.fn()
    const h = mount({ messageWindow: { tag: "before" }, onReadingMessage: reading })
    const fill = capturePageRequest(() => scrollFixture.latest.captureOlderPageAnchor(true))
    fill.attach()
    await fill.resolve({ status: "retired" })
    runFrames()

    expect(scrollFixture.latest.captureOlderPageAnchor(false)).toBe(false)

    setScrollAndDispatch(h.root, 0)
    runFrames()

    expect(reading).toHaveBeenCalledWith("m0")
    expect(typeof scrollFixture.latest.captureOlderPageAnchor(false)).toBe("function")
  })

  it("upgrades initialPositionMessageId jump to notifyTarget when scrollToMessageId becomes ready", () => {
    const onPositioned = vi.fn()
    const h = mount({
      items: makeMessages(30),
      initialScrollReady: true,
      positionDataState: "pending",
      targetPositionDataState: "pending",
      initialPositionMessageId: "m10",
      scrollToMessageId: "m10",
      onScrollTargetPositioned: onPositioned,
    })

    expect(onPositioned).not.toHaveBeenCalled()

    h.update({ positionDataState: "ready", targetPositionDataState: "ready" })
    runFrames()

    expect(onPositioned).toHaveBeenCalledTimes(1)
    expect(onPositioned).toHaveBeenCalledWith("m10")
  })

  it("avoids redundant React re-renders on steady-state history scrolls and preserves prepend anchor on 150 rows", () => {
    const rows = makeMessages(150)
    let renders = 0
    const h = mount({ items: rows }, false, () => { renders += 1 })

    h.move(5000)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const belowAt5000 = scrollFixture.latest.belowCount
    expect(belowAt5000).toBeGreaterThan(50)

    const rendersBeforeMicroScroll = renders
    setScrollAndDispatch(h.root, 5010)
    runFrames(4)
    expect(scrollFixture.latest.belowCount).toBe(belowAt5000)
    expect(renders).toBe(rendersBeforeMicroScroll)

    const anchor = captureVisibleAnchor(h.root)
    h.update({ items: [message("old-a"), message("old-b"), ...rows] })
    expectAnchorStable(h.root, anchor)
  })

  it("compensates above-anchor height growth even while a pointer drag is active", () => {
    const h = mount()
    h.move(500)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const beforeTop = bodyTop(h.root, "m5")
    const beforeScrollTop = h.root.scrollTop

    fireEvent.pointerDown(h.root, { pointerId: 9 })
    scrollFixture.bodyHeights.set("m1", 340)
    resize()

    expect(h.root.scrollTop).toBeGreaterThan(beforeScrollTop + 200)
    expect(Math.abs(bodyTop(h.root, "m5") - beforeTop)).toBeLessThanOrEqual(1)
    fireEvent.pointerUp(document, { pointerId: 9 })
  })

  it("keeps belowCount at 0 and pins synchronously without smooth scroll on bottom-pinned local submit", () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo()

    const observedBelowCounts: number[] = []
    const observedPagination: boolean[] = []
    const h = mount(undefined, false, () => {
      observedBelowCounts.push(scrollFixture.latest.belowCount)
      observedPagination.push(scrollFixture.latest.paginationEnabled)
    })
    observedBelowCounts.length = 0
    observedPagination.length = 0
    smooth.clear()

    const beforeTop = h.root.scrollTop
    h.update({ items: [...h.input.items, message("local-bottom-1")], localSubmitVersion: 1 })
    const expectedTarget = maxScrollOf(h.root)
    expect(expectedTarget).toBeGreaterThan(beforeTop)
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(h.root.scrollTop).toBe(expectedTarget)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.paginationEnabled).toBe(true)
    expect(observedBelowCounts.every((count) => count === 0)).toBe(true)
    expect(observedPagination.every(Boolean)).toBe(true)
  })

  it("suppresses belowCount immediately during async smooth return from history on local submit and restores it on upward interrupt", () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo()

    const observedAfterSubmit: number[] = []
    let recording = false
    const h = mount(undefined, false, () => {
      if (recording) observedAfterSubmit.push(scrollFixture.latest.belowCount)
    })
    h.move(200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.belowCount).toBeGreaterThan(0)

    smooth.clear()
    h.update({ items: [...h.input.items, message("local-history-1")], localSubmitVersion: 1 })
    const expectedTarget = maxScrollOf(h.root)
    expect(smooth.targets().at(-1)).toBe(expectedTarget)
    expect(scrollFixture.latest.belowCount).toBe(0)

    recording = true
    setScrollAndDispatch(h.root, Math.round((200 + expectedTarget) / 2))
    expect(scrollFixture.latest.belowCount).toBe(0)

    setScrollAndDispatch(h.root, expectedTarget)
    runFrames()
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(observedAfterSubmit.length).toBeGreaterThan(0)
    expect(observedAfterSubmit.every((count) => count === 0)).toBe(true)

    recording = false
    h.move(200)
    expect(scrollFixture.latest.belowCount).toBeGreaterThan(0)
    h.update({ items: [...h.input.items, message("local-history-2")], localSubmitVersion: 2 })
    expect(scrollFixture.latest.belowCount).toBe(0)

    fireEvent.wheel(h.root, { deltaY: -40 })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.belowCount).toBeGreaterThan(0)
  })

  it("preserves detached jumpToPresentVisible error retry and lands without belowCount flash once newest window arrives", async () => {
    spySmoothScrollTo()

    const beforeWindow = { tag: "older" }
    const newestWindow = { tag: "newest" }
    let resolveFail!: (result: MessageRequestResult) => void
    const failing = new Promise<MessageRequestResult>((resolve) => { resolveFail = resolve })
    const h = mount({ hasMoreNewer: true, messageWindow: beforeWindow, presentPending: true })
    h.move(200)
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)

    h.update({ localSubmitVersion: 1, presentRequest: { accepted: true, completed: failing } })
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)

    await act(async () => {
      resolveFail({ status: "error" })
      await failing
    })
    runFrames()
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(false)

    let resolveOk!: (result: MessageRequestResult) => void
    const succeeding = new Promise<MessageRequestResult>((resolve) => { resolveOk = resolve })
    h.update({ localSubmitVersion: 2, presentRequest: { accepted: true, completed: succeeding } })
    await act(async () => {
      resolveOk({ status: "success", window: newestWindow })
      await succeeding
    })
    h.update({
      hasMoreNewer: false,
      presentPending: false,
      messageWindow: newestWindow,
      items: [...h.input.items, message("local-detached-2")],
    })
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(false)
    expect(scrollFixture.latest.belowCount).toBe(0)
    setScrollAndDispatch(h.root, maxScrollOf(h.root))
    runFrames()
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
  })

  it("keeps bottom-pinned local submit snapped synchronously to true maxScroll across keyboard close, keyboard open, and tailPaddingEnd resize", () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo()

    const observedBelowCounts: number[] = []
    let recording = false
    const h = mount(undefined, false, () => {
      if (recording) observedBelowCounts.push(scrollFixture.latest.belowCount)
    })
    expect(scrollFixture.latest.followingTail).toBe(true)
    recording = true

    const initialBeforeHeight = scrollFixture.height
    const tallSent1 = sizedMessage("local-mobile-kb-close", 120)
    h.update({ items: [...h.input.items, tallSent1], localSubmitVersion: 1 })
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(h.root.scrollTop).toBe(maxScrollOf(h.root))
    expect(scrollFixture.latest.belowCount).toBe(0)

    scrollFixture.height = initialBeforeHeight + 240
    resize()
    runFrames()
    const maxAfterKbClose = maxScrollOf(h.root)
    expect(Math.abs(h.root.scrollTop - maxAfterKbClose)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    setScrollAndDispatch(h.root)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(Math.abs(h.root.scrollTop - maxAfterKbClose)).toBeLessThanOrEqual(1)

    const tallSent2 = sizedMessage("local-mobile-kb-open", 120)
    h.update({ items: [...h.input.items, tallSent2], localSubmitVersion: 2 })
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(h.root.scrollTop).toBe(maxScrollOf(h.root))
    scrollFixture.height = initialBeforeHeight - 80
    resize()
    runFrames()
    expect(Math.abs(h.root.scrollTop - maxScrollOf(h.root))).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    const tallSent3 = sizedMessage("local-mobile-tail-pad", 120)
    h.update({ items: [...h.input.items, tallSent3], localSubmitVersion: 3 })
    h.update({ tailPaddingEnd: 64 })
    resize()
    runFrames()
    expect(Math.abs(h.root.scrollTop - maxScrollOf(h.root))).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    const tallSent4 = sizedMessage("local-mobile-clamp-scroll", 120)
    h.update({ items: [...h.input.items, tallSent4], localSubmitVersion: 4 })
    scrollFixture.height = initialBeforeHeight + 280
    setScrollAndDispatch(h.root, Math.max(0, maxScrollOf(h.root)))
    runFrames()
    expect(Math.abs(h.root.scrollTop - maxScrollOf(h.root))).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(observedBelowCounts.every((count) => count === 0)).toBe(true)
    expect(smooth.smoothCalls).toHaveLength(0)
  })

  it("keeps reading-history local submit reaching true maxScroll across concurrent clientHeight resizes", () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo()

    const onReadingMessage = vi.fn()
    const h = mount({ onReadingMessage })
    const baseHeight = scrollFixture.height
    h.move(200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    onReadingMessage.mockClear()

    smooth.clear()
    h.update({ items: [...h.input.items, sizedMessage("history-resize-1", 120)], localSubmitVersion: 1 })
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(smooth.targets().at(-1)).toBe(maxScrollOf(h.root))

    scrollFixture.height = baseHeight + 140
    resize()
    expect(smooth.targets().at(-1)).toBe(maxScrollOf(h.root))
    expect(scrollFixture.latest.belowCount).toBe(0)

    scrollFixture.height = baseHeight - 60
    resize()
    const retargetedAfterShrink = maxScrollOf(h.root)
    expect(smooth.targets().at(-1)).toBe(retargetedAfterShrink)
    expect(scrollFixture.latest.belowCount).toBe(0)

    setScrollAndDispatch(h.root, retargetedAfterShrink)
    runFrames()
    expect(Math.abs(h.root.scrollTop - retargetedAfterShrink)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    h.move(maxScrollOf(h.root) - 160)
    expect(scrollFixture.latest.followingTail).toBe(false)
    h.update({ items: [...h.input.items, sizedMessage("history-resize-clamp", 120)], localSubmitVersion: 2 })
    expect(scrollFixture.latest.belowCount).toBe(0)

    scrollFixture.height = baseHeight + 240
    const clampedMax = Math.max(0, maxScrollOf(h.root))
    setScrollAndDispatch(h.root, clampedMax)
    runFrames()
    expect(Math.abs(h.root.scrollTop - clampedMax)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)
  })

  it("compensates scrollTop synchronously on overlay-gpu keyboard settle without false user takeover or resize rollback", async () => {
    const onTakeover = vi.fn()
    await withOverlayKeyboardHarness({ onUserTakeover: onTakeover }, (h, dispatchKbChange) => {
      const baseHeight = scrollFixture.height
      const pinnedBefore = h.root.scrollTop

      scrollFixture.height = baseHeight - 200
      dispatchKbChange({ targetInset: 200, sequence: 1 })
      expect(h.root.scrollTop).toBe(pinnedBefore + 200)
      resize()
      expect(h.root.scrollTop).toBe(pinnedBefore + 200)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()

      scrollFixture.height = baseHeight
      dispatchKbChange({ targetInset: 0, sequence: 2 })
      expect(h.root.scrollTop).toBe(pinnedBefore)
      resize()
      expect(h.root.scrollTop).toBe(pinnedBefore)
      expect(onTakeover).not.toHaveBeenCalled()

      h.move(260)
      onTakeover.mockClear()
      const historyBefore = h.root.scrollTop
      scrollFixture.height = baseHeight - 150
      dispatchKbChange({ targetInset: 150, sequence: 3 })
      expect(h.root.scrollTop).toBe(historyBefore + 150)
      resize()
      expect(h.root.scrollTop).toBe(historyBefore + 150)
      expect(onTakeover).not.toHaveBeenCalled()

      // Dismiss FLIP: browser grows clientHeight and auto-clamps scrollTop near bottom; settle avoids double-subtraction
      const openMax = h.root.scrollHeight - scrollFixture.height
      const nearBottomTop = openMax - 90
      h.move(openMax)
      h.move(nearBottomTop)
      onTakeover.mockClear()
      scrollFixture.height = baseHeight
      h.root.scrollTop = h.root.scrollHeight - baseHeight
      dispatchKbChange({ targetInset: 0, durationMs: 220, phase: "animating", sequence: 4 })
      expect(h.root.scrollTop).toBe(nearBottomTop - 150)
      resize()
      expect(h.root.scrollTop).toBe(nearBottomTop - 150)
      expect(onTakeover).not.toHaveBeenCalled()
    })
  })

  it("does not trigger user takeover, cancel smooth scroll, or unpin on ordinary mouse clicks including arrivals between down and up", () => {
    mockNoReducedMotion()
    const onTakeover = vi.fn()
    let renders = 0
    const h = mount({ onUserTakeover: onTakeover }, false, () => { renders += 1 })
    expect(scrollFixture.latest.followingTail).toBe(true)
    const btn = document.createElement("button")
    btn.textContent = "React"
    h.root.querySelector<HTMLElement>('[data-msg-id="m13"]')?.appendChild(btn)

    // Mouse click while pinned at rest: zero takeover, zero unpin, zero re-render.
    const rendersBeforeClick = renders
    fireEvent.pointerDown(btn, { pointerId: 11, pointerType: "mouse", clientY: 420 })
    expect(onTakeover).not.toHaveBeenCalled()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(renders).toBe(rendersBeforeClick)

    // Message arrives between mouse pointerdown and pointerup: snaps synchronously without smooth scroll.
    const smooth = spySmoothScrollTo({ target: h.root })
    h.stage({ items: [...h.input.items, message("mid-click-1")] })
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(h.root.scrollTop).toBe(maxScrollOf(h.root))

    // Another mouse pointerdown/pointerup around arrival must not trigger takeover or unpin.
    fireEvent.pointerDown(btn, { pointerId: 12, pointerType: "mouse", clientY: 420 })
    fireEvent.pointerUp(document, { pointerId: 11, pointerType: "mouse", clientY: 420 })
    fireEvent.pointerUp(document, { pointerId: 12, pointerType: "mouse", clientY: 420 })
    expect(onTakeover).not.toHaveBeenCalled()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
  })

  it("ignores touch taps on interactive controls and defers touch takeover until vertical drag on non-control content", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    const btn = document.createElement("button")
    btn.textContent = "Action"
    const row = h.root.querySelector<HTMLElement>('[data-msg-id="m13"]')!
    row.appendChild(btn)

    // Touch tap + slight move on interactive button does not trigger takeover.
    fireEvent.pointerDown(btn, { pointerId: 21, pointerType: "touch", clientY: 300 })
    fireEvent.pointerMove(document, { pointerId: 21, pointerType: "touch", clientY: 312 })
    fireEvent.pointerUp(document, { pointerId: 21, pointerType: "touch", clientY: 312 })
    expect(onTakeover).not.toHaveBeenCalled()
    expect(scrollFixture.latest.followingTail).toBe(true)

    // Touch tap on non-control row without vertical drag does not trigger takeover.
    fireEvent.pointerDown(row, { pointerId: 22, pointerType: "touch", clientY: 300 })
    fireEvent.pointerMove(document, { pointerId: 22, pointerType: "touch", clientY: 302 })
    fireEvent.pointerUp(document, { pointerId: 22, pointerType: "touch", clientY: 302 })
    expect(onTakeover).not.toHaveBeenCalled()
    expect(scrollFixture.latest.followingTail).toBe(true)

    // Real vertical touch drag on non-control row triggers takeover and unpins until release.
    fireEvent.pointerDown(row, { pointerId: 23, pointerType: "touch", clientY: 300 })
    fireEvent.pointerMove(document, { pointerId: 23, pointerType: "touch", clientY: 320 })
    expect(onTakeover).toHaveBeenCalledOnce()
    expect(scrollFixture.latest.followingTail).toBe(false)
    fireEvent.pointerUp(document, { pointerId: 23, pointerType: "touch", clientY: 320 })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
  })

  it("updates scrollIndicatorStore without re-rendering the scroll owner across belowCount and trackedMessageVisibility changes", () => {
    const items = Array.from({ length: 30 }, (_, index) => message(`m${index}`))
    let renders = 0
    const h = mount({ items, trackedMessageId: "m10" }, false, () => { renders += 1 })
    h.move(1200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const store = scrollFixture.latest.scrollIndicatorStore
    const initialBelow = store.get().belowCount
    const initialVisibility = store.get().trackedMessageVisibility
    const rendersAfterEnterHistory = renders

    setScrollAndDispatch(h.root, 200)
    runFrames(4)

    expect(store.get().belowCount).toBeGreaterThan(initialBelow)
    expect(store.get().trackedMessageVisibility).not.toBe(initialVisibility)
    expect(renders).toBe(rendersAfterEnterHistory)

    setScrollAndDispatch(h.root, 1800)
    runFrames(4)

    expect(store.get().trackedMessageVisibility).toBe("above")
    expect(renders).toBe(rendersAfterEnterHistory)
  })

  it("avoids subtree footer observation on unrelated composer churn while compensating composer growth before the next animation frame", async () => {
    const observedTargets: Array<{ target: Node; options?: MutationObserverInit }> = []
    const originalObserve = MutationObserver.prototype.observe
    vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(function (this: MutationObserver, target: Node, options?: MutationObserverInit) {
      observedTargets.push({ target, options })
      return originalObserve.call(this, target, options)
    })
    let renders = 0
    const h = mount({}, false, () => { renders += 1 })
    const footer = h.view.container.querySelector<HTMLElement>('[data-slot="community-conversation-footer"]')!
    expect(observedTargets.some((entry) => entry.target !== document.body && entry.options?.subtree === true)).toBe(false)

    // Mount accessory slot and nested unified composer subtree inside footer.
    const accessorySlot = document.createElement("div")
    accessorySlot.setAttribute("data-slot", "community-composer-accessory-slot")
    const composerHost = document.createElement("div")
    const heightSlot = document.createElement("div")
    heightSlot.setAttribute("data-slot", "composer-height-slot")
    const composerBase = document.createElement("div")
    composerBase.setAttribute("data-slot", "community-composer-base")
    const clipWrapper = document.createElement("div")
    const composerContent = document.createElement("div")
    composerContent.setAttribute("data-slot", "composer-content")
    const editable = document.createElement("div")
    editable.setAttribute("contenteditable", "true")
    const inlineParagraph = document.createElement("p")
    inlineParagraph.textContent = "hello"
    editable.appendChild(inlineParagraph)
    const nestedToolbar = document.createElement("div")
    composerContent.appendChild(editable)
    clipWrapper.appendChild(composerContent)
    composerBase.appendChild(clipWrapper)
    composerBase.appendChild(nestedToolbar)
    heightSlot.appendChild(composerBase)
    composerHost.appendChild(heightSlot)
    footer.appendChild(accessorySlot)
    footer.appendChild(composerHost)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    fireEvent.focusIn(editable)

    // Accessory updates and deep non-editable mutations (tooltips/inline marks) must not trigger scroll layout reads.
    const rendersBeforeChurn = renders
    const scrollTopBefore = h.root.scrollTop
    const clientHeightSpy = vi.spyOn(HTMLElement.prototype, "clientHeight", "get")
    clientHeightSpy.mockClear()

    await act(async () => {
      const typingChip = document.createElement("span")
      typingChip.textContent = "Alice is typing"
      accessorySlot.appendChild(typingChip)
      const tooltip = document.createElement("span")
      tooltip.textContent = "Format"
      nestedToolbar.appendChild(tooltip)
      const mark = document.createElement("strong")
      mark.textContent = "!"
      inlineParagraph.appendChild(mark)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(clientHeightSpy).not.toHaveBeenCalled()
    expect(renders).toBe(rendersBeforeChurn)
    expect(h.root.scrollTop).toBe(scrollTopBefore)

    // Mounting reply bar and pending attachments inside [data-slot="composer-content"] compensates scroll pre-rAF when pinned to bottom.
    const beforeReplyHeight = scrollFixture.height
    scrollFixture.height = beforeReplyHeight - 40
    editable.focus()
    const replyBar = document.createElement("div")
    replyBar.setAttribute("data-slot", "composer-reply-bar")
    await act(async () => {
      composerContent.insertBefore(replyBar, composerContent.firstChild)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(Math.max(0, distanceToBottom(h.root))).toBeLessThanOrEqual(1)

    scrollFixture.height = beforeReplyHeight - 88
    const attachmentsRow = document.createElement("div")
    attachmentsRow.setAttribute("data-slot", "composer-pending-attachments")
    await act(async () => {
      composerContent.insertBefore(attachmentsRow, editable)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(Math.max(0, distanceToBottom(h.root))).toBeLessThanOrEqual(1)

    // Unmounting reply bar and attachments + settling data-composer-morphing reconciles scroll pre-rAF without drift.
    heightSlot.setAttribute("data-composer-morphing", "true")
    await act(async () => {
      replyBar.remove()
      attachmentsRow.remove()
      await Promise.resolve()
      await Promise.resolve()
    })
    scrollFixture.height = beforeReplyHeight
    await act(async () => {
      heightSlot.removeAttribute("data-composer-morphing")
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(Math.max(0, distanceToBottom(h.root))).toBeLessThanOrEqual(1)

    // Multi-line composer growth shrinks the flex sibling viewport immediately; pre-rAF microtask must compensate before ResizeObserver or rAF runs.
    const beforeHeight = scrollFixture.height
    scrollFixture.height = beforeHeight - 168
    await act(async () => {
      for (let i = 0; i < 8; i += 1) {
        const line = document.createElement("p")
        line.textContent = `line ${i}`
        editable.appendChild(line)
      }
      fireEvent.input(editable)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(Math.max(0, distanceToBottom(h.root))).toBeLessThanOrEqual(1)
  })

  it("cancels an in-flight smooth jump on non-programmatic scroll takeover instead of re-launching scrollTo", () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo()

    const onTakeover = vi.fn()
    const h = mount({ items: makeMessages(40), onUserTakeover: onTakeover })
    const maxScroll = maxScrollOf(h.root)
    expect(h.root.scrollTop).toBe(maxScroll)

    smooth.clear()
    act(() => { scrollFixture.latest.jumpTo("m12", "smooth") })
    expect(smooth.smoothCalls).toHaveLength(1)
    const jumpTarget = smooth.targets()[0]!
    expect(jumpTarget).toBeLessThan(maxScroll - 200)

    const midFrameTop = Math.round((maxScroll + jumpTarget) / 2)
    setScrollAndDispatch(h.root, midFrameTop)
    expect(onTakeover).not.toHaveBeenCalled()
    expect(smooth.smoothCalls).toHaveLength(1)

    setScrollAndDispatch(h.root, maxScroll)
    resize()
    runFrames(4)
    expect(onTakeover).toHaveBeenCalledTimes(1)
    expect(smooth.smoothCalls).toHaveLength(1)
    expect(h.root.scrollTop).toBe(maxScroll)
    expect(scrollFixture.latest.followingTail).toBe(true)

    onTakeover.mockClear()
    smooth.clear()
    act(() => { scrollFixture.latest.jumpTo("m12", "smooth") })
    expect(smooth.smoothCalls).toHaveLength(1)
    setScrollAndDispatch(h.root, midFrameTop)
    const midHistoryTop = maxScroll - 200
    setScrollAndDispatch(h.root, midHistoryTop)
    resize()
    runFrames(4)
    expect(onTakeover).toHaveBeenCalledTimes(1)
    expect(smooth.smoothCalls).toHaveLength(1)
    expect(h.root.scrollTop).toBe(midHistoryTop)
    expect(scrollFixture.latest.followingTail).toBe(false)

    onTakeover.mockClear()
    smooth.clear()
    setScrollAndDispatch(h.root, maxScroll)
    runFrames()
    act(() => { scrollFixture.latest.jumpTo("m20", "smooth") })
    expect(smooth.smoothCalls).toHaveLength(1)
    expect(smooth.targets()[0]!).toBeGreaterThan(200)
    setScrollAndDispatch(h.root, 0)
    resize()
    runFrames(4)
    expect(onTakeover).toHaveBeenCalledTimes(1)
    expect(smooth.smoothCalls).toHaveLength(1)
    expect(h.root.scrollTop).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(false)
  })

  it("keeps pinned-to-bottom across async layout growth, shrink clamps, and WebKit scroll-before-ResizeObserver without false user takeover", () => {
    const onTakeover = vi.fn()
    const h = mount({ initialScrollReady: true, positionDataState: "pending", onUserTakeover: onTakeover })
    const initialMax = maxScrollOf(h.root)
    expect(h.root.scrollTop).toBe(initialMax)
    expect(scrollFixture.latest.followingTail).toBe(true)

    // Async preview/image growth increases scrollHeight before ResizeObserver runs,
    // and a queued WebKit scroll event fires while scrollTop is still at the previous bottom.
    scrollFixture.bodyHeights.set("m13", 360)
    setScrollAndDispatch(h.root)
    const grownMax = maxScrollOf(h.root)
    expect(grownMax).toBeGreaterThan(initialMax + 200)
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    resize()
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // Subsequent async shrink clamps scrollTop downward (delta < -0.5) before ResizeObserver runs.
    scrollFixture.bodyHeights.set("m13", 120)
    const shrunkMax = maxScrollOf(h.root)
    expect(shrunkMax).toBeLessThan(grownMax - 150)
    setScrollAndDispatch(h.root, shrunkMax)
    resize()
    expect(h.root.scrollTop).toBe(shrunkMax)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // Non-upward scroll event while stranded away from bottom without user gesture re-pins instead of detaching.
    scrollFixture.bodyHeights.set("m12", 260)
    expect(maxScrollOf(h.root) - h.root.scrollTop).toBeGreaterThan(40)
    setScrollAndDispatch(h.root)
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // Reconciled newer messages arriving next must still follow to the newest tail.
    h.update({ items: [...h.input.items, ...makeMessages(20, "new-")], positionDataState: "ready" })
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
  })

  it("keeps pinTail instant when onLoadOlder resolves alongside a concurrent messageWindow update and never smooth-scrolls prepended history", async () => {
    mockNoReducedMotion()
    const smooth = spySmoothScrollTo()

    const onTakeover = vi.fn()
    const h = mount({ messageWindow: { tag: "initial" }, onUserTakeover: onTakeover })
    expect(scrollFixture.latest.followingTail).toBe(true)
    const page = capturePageRequest(() => scrollFixture.latest.captureOlderPageAnchor(false))
    page.attach()

    smooth.clear()
    await page.resolve({ status: "success", window: { tag: "older-fetched" } })

    h.update({
      items: [...makeMessages(30, "older-"), ...h.input.items, message("live-concurrent-1")],
      messageWindow: { tag: "older-plus-live" },
    })

    expect(smooth.smoothCalls).toHaveLength(0)
    expect(scrollFixture.latest.paginationRequestPending).toBe(false)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expectAtBottom(h.root)
    expect(onTakeover).not.toHaveBeenCalled()

    // Even outside a tracked pagination receipt, a commit that prepends older rows alongside a tail append
    // must compensate instantaneously rather than smooth-scrolling across the prepended history.
    smooth.clear()
    h.update({
      items: [message("older-extra-0"), message("older-extra-1"), ...h.input.items, message("live-concurrent-2")],
      messageWindow: { tag: "prepend-and-append" },
    })
    expect(smooth.smoothCalls).toHaveLength(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
    expect(onTakeover).not.toHaveBeenCalled()
  })

  it("restores bottom immediately on hidden-to-visible resume during pending state without mistaking WebKit scrollTop=0 reset for user scroll", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(true)

    h.update({ active: false })
    // Simulate WebKit resetting scrollTop to 0 when the hidden container leaves display:none.
    h.root.scrollTop = 0
    h.stage({ active: true, positionDataState: "pending" })

    const maxWhilePending = maxScrollOf(h.root)
    expect(h.root.scrollTop).toBe(maxWhilePending)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readPositionReady).toBe(false)
    expect(onTakeover).not.toHaveBeenCalled()

    // A delayed WebKit scroll event with scrollTop=0 before dataState becomes ready must not trigger user takeover.
    setScrollAndDispatch(h.root, 0)
    runFrames()
    expect(h.root.scrollTop).toBe(maxWhilePending)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // Once revalidation settles with newer messages, resume completes cleanly at the newest tail.
    h.update({
      positionDataState: "ready",
      items: [...h.input.items, message("resume-new-1"), message("resume-new-2")],
    })
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
    expect(onTakeover).not.toHaveBeenCalled()

    // Genuine user wheel scroll during a subsequent pending resume still takes over immediately.
    h.update({ active: false })
    h.root.scrollTop = 0
    h.stage({ active: true, positionDataState: "pending" })
    fireEvent.wheel(h.root, { deltaY: -80 })
    runFrames()
    expect(onTakeover).toHaveBeenCalledTimes(1)
    expect(scrollFixture.latest.followingTail).toBe(false)
  })

  it("transitions explicit positioning beyond CONVERSATION_TAIL_SPACE_PX (41px, including subpixel steps) into reading-history so subsequent composer shrink clamps without preserving 41px tail gap", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    const baseHeight = scrollFixture.height
    // Establish 40px tail-zone position first, then step by a subpixel increment to 41px (> CONVERSATION_TAIL_SPACE_PX).
    const initialMax = maxScrollOf(h.root)
    setScrollAndDispatch(h.root, initialMax - 40)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)

    setScrollAndDispatch(h.root, initialMax - 40.6)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(onTakeover).toHaveBeenCalledTimes(1)

    // Reset back to pinned 40px, then verify direct 40 -> 41px positioning followed by composer shrink (viewport growth).
    setScrollAndDispatch(h.root, initialMax)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    onTakeover.mockClear()

    setScrollAndDispatch(h.root, initialMax - 40)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)

    setScrollAndDispatch(h.root, initialMax - 41)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(onTakeover).toHaveBeenCalledTimes(1)

    const beforeShrinkTop = h.root.scrollTop
    scrollFixture.height = baseHeight + 140
    resize()
    const expectedTop = Math.min(beforeShrinkTop, Math.max(0, maxScrollOf(h.root)))
    expect(Math.abs(h.root.scrollTop - expectedTop)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(false)

    // Downward jump from history to 41px (belowCount === 0) followed by an async delta=0 scroll event
    // must re-enter reading-history so a subsequent composer shrink clamps without preserving a 41px tail gap.
    scrollFixture.height = baseHeight
    resize()
    const restoredMax = maxScrollOf(h.root)
    h.move(restoredMax - 168)
    expect(scrollFixture.latest.followingTail).toBe(false)
    setScrollAndDispatch(h.root, restoredMax - 41)
    setScrollAndDispatch(h.root)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)

    const beforeSecondShrinkTop = h.root.scrollTop
    scrollFixture.height = baseHeight + 140
    resize()
    const expectedSecondTop = Math.min(beforeSecondShrinkTop, Math.max(0, maxScrollOf(h.root)))
    expect(Math.abs(h.root.scrollTop - expectedSecondTop)).toBeLessThanOrEqual(1)
  })

  it("snaps tall live appends synchronously with zero belowCount flicker and tolerates HiDPI fractional scrollTop", () => {
    const onTakeover = vi.fn()
    const observedBelow: number[] = []
    const h = mount({ onUserTakeover: onTakeover }, false, () => {
      observedBelow.push(scrollFixture.latest.belowCount)
    })
    observedBelow.length = 0
    scrollFixture.bodyHeights.set("tall-live-append", 420)
    h.update({ items: [...h.input.items, message("tall-live-append")] })
    expect(distanceToBottom(h.root)).toBe(0)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(observedBelow.every((c) => c === 0)).toBe(true)

    // Simulated HiDPI fractional rounding offset on programmatic write scroll event.
    setScrollAndDispatch(h.root, maxScrollOf(h.root) - 1.25)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
  })

  it("never unpins on downward inputs at bottom during pending state, first rAF, or touch+pointer overlap", () => {
    const onTakeover = vi.fn()
    const h = mount({ positionDataState: "pending", onUserTakeover: onTakeover }, false, undefined, undefined, 0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    fireEvent.wheel(h.root, { deltaY: 80 })
    fireEvent.keyDown(h.root, { key: "ArrowDown" })
    fireEvent.keyDown(h.root, { key: "PageDown" })
    fireEvent.keyDown(h.root, { key: "End" })
    fireEvent.keyDown(h.root, { key: " " })

    // Touch + pointer overlap moving finger upward (scrolling downward toward bottom).
    fireEvent.touchStart(h.root, { touches: [{ clientY: 300 }] })
    fireEvent.pointerDown(h.root, { pointerId: 31, pointerType: "touch", clientY: 300 })
    fireEvent.touchMove(h.root, { touches: [{ clientY: 260 }] })
    fireEvent.pointerMove(document, { pointerId: 31, pointerType: "touch", clientY: 260 })
    fireEvent.touchEnd(h.root, { touches: [] })
    fireEvent.pointerUp(document, { pointerId: 31, pointerType: "touch", clientY: 260 })

    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    h.update({ positionDataState: "ready", items: [...h.input.items, message("after-downward-input")] })
    expectAtBottom(h.root)
  })

  it("ignores trackpad jitter, scrollable child wheel, interactive ArrowUp, and short non-overflowing lists", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    // 1. Sub-threshold trackpad jitter (-1px)
    fireEvent.wheel(h.root, { deltaY: -1 })
    fireEvent.wheel(h.root, { deltaY: -3.5 })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // 2. Scrollable descendant that can still scroll up
    const child = document.createElement("div")
    child.style.overflowY = "auto"
    Object.defineProperty(child, "scrollHeight", { configurable: true, value: 400 })
    Object.defineProperty(child, "clientHeight", { configurable: true, value: 120 })
    Object.defineProperty(child, "scrollTop", { configurable: true, writable: true, value: 50 })
    h.root.appendChild(child)
    fireEvent.wheel(child, { deltaY: -40 })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // 3. Interactive ArrowUp targets inside scroller
    const input = document.createElement("input")
    const listbox = document.createElement("div")
    listbox.setAttribute("role", "listbox")
    h.root.appendChild(input)
    h.root.appendChild(listbox)
    fireEvent.keyDown(input, { key: "ArrowUp" })
    fireEvent.keyDown(listbox, { key: "ArrowUp" })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
    unmountHandle(h)

    // 4. Short non-overflowing conversation
    const shortTakeover = vi.fn()
    const short = mount({ items: [message("s1"), message("s2")], onUserTakeover: shortTakeover })
    expect(short.root.scrollHeight).toBe(short.root.clientHeight)
    fireEvent.wheel(short.root, { deltaY: -60 })
    fireEvent.keyDown(short.root, { key: "ArrowUp" })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(shortTakeover).not.toHaveBeenCalled()
  })

  it("stays pinned at maxScroll across multi-line local submit with simultaneous footer shrink", () => {
    const h = mount()
    const baseHeight = scrollFixture.height
    scrollFixture.height = baseHeight - 120
    resize()
    expect(scrollFixture.latest.followingTail).toBe(true)

    // Submit message while composer simultaneously shrinks back (+120px viewport growth).
    scrollFixture.height = baseHeight
    h.update({ items: [...h.input.items, sizedMessage("multi-line-sent", 140)], localSubmitVersion: 1 })
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)
  })

  it("snaps to maxScroll on tail height growth, streaming edit, and pending-to-ready transitions while following", () => {
    const h = mount({ positionDataState: "pending" })
    expect(scrollFixture.latest.followingTail).toBe(true)
    // Simulate streaming growth + pending->ready transition.
    scrollFixture.bodyHeights.set("m13", 320)
    h.update({ positionDataState: "ready" })
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)

    // Subsequent reaction wrap / streaming edit growth without changing message list identity.
    scrollFixture.bodyHeights.set("m13", 480)
    resize()
    expectAtBottom(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
  })

  it("settles smooth scrollToBottom via scrollend and timeout fallback when browser stops short", () => {
    mockNoReducedMotion()
    const h = mount()
    Object.defineProperty(h.root, "scrollTo", {
      configurable: true,
      value(options: ScrollToOptions) {
        if (options.behavior === "smooth") {
          // Simulate HiDPI smooth scroll stopping 4px short of target.
          this.scrollTop = Math.max(0, (options.top ?? 0) - 4)
          return
        }
        this.scrollTop = Math.max(0, Math.min(options.top ?? this.scrollTop, this.scrollHeight - this.clientHeight))
      },
    })

    // 1. Settles via scrollend even when stopped 4px short.
    h.move(200)
    act(() => { scrollFixture.latest.scrollToBottom() })
    expect(scrollFixture.latest.followingTail).toBe(false)
    act(() => { h.root.dispatchEvent(new Event("scrollend")) })
    runFrames(4)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)

    // 2. Settles via timeout fallback if scrollend never fires.
    h.move(200)
    act(() => { scrollFixture.latest.scrollToBottom() })
    expect(scrollFixture.latest.followingTail).toBe(false)
    act(() => { vi.advanceTimersByTime(700) })
    runFrames(4)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
  })

  it("ignores messages and stray scroll events while hidden and restores tail cleanly on return", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(true)

    h.update({ active: false })
    expect(scrollFixture.latest.readPositionReady).toBe(false)

    // Stray onScroll and incoming messages while hidden must not detach or poison state.
    setScrollAndDispatch(h.root, 100)
    h.update({ items: [...h.input.items, message("hidden-1"), message("hidden-2")] })
    expect(onTakeover).not.toHaveBeenCalled()

    // Returning to tab restores tail cleanly and re-enables readPositionReady.
    h.update({ active: true })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    expectAtBottom(h.root)
    expect(onTakeover).not.toHaveBeenCalled()
  })

  it("settles scrollToMessageId landing at physical bottom directly into following", () => {
    const onPositioned = vi.fn()
    const rows = makeMessages(20)
    const h = mount({ items: rows, initialPositionMessageId: "m0", onScrollTargetPositioned: onPositioned })
    expect(scrollFixture.latest.followingTail).toBe(false)
    h.update({ scrollToMessageId: "m19" })
    expect(onPositioned).toHaveBeenCalledWith("m19")
    expectAtBottom(h.root, 2)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)

    // Subsequent peer message auto-follows.
    h.update({ items: [...rows, message("m20")], scrollToMessageId: null })
    expectAtBottom(h.root)
  })

  it("preserves follow across iOS rubber-band rebound, re-attaches after touch/pointer overscroll rebound at bottom, and re-attaches on 120Hz 0.25px steps", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    const max = maxScrollOf(h.root)
    // Rubber-band overscroll rebound while already following near maxScroll.
    act(() => {
      h.root.scrollTop = max
      h.root.dispatchEvent(new Event("scroll"))
      h.root.scrollTop = max - 1
      h.root.dispatchEvent(new Event("scroll"))
      h.root.scrollTop = max
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()

    // Detached touch/pointer drag overscrolling past bottom and rebounding back to maxScroll (delta < 0, dist === 0) must re-attach.
    h.move(max - 200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    fireEvent.touchStart(h.root, { touches: [{ clientY: 360 }] })
    fireEvent.pointerDown(h.root, { pointerId: 41, pointerType: "touch", clientY: 360 })
    setScrollAndDispatch(h.root, max + 20)
    // iOS rubber-band rebounds from max + 20 back to max (delta = -20, dist = 0) before touch release.
    setScrollAndDispatch(h.root, max)
    fireEvent.touchEnd(h.root, { touches: [] })
    fireEvent.pointerUp(document, { pointerId: 41, pointerType: "touch", clientY: 200 })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)

    // Detach to history, then step down across the 40px boundary in 120Hz 0.25px increments.
    h.move(max - 41)
    expect(scrollFixture.latest.followingTail).toBe(false)
    for (let step = 1; step <= 8; step += 1) {
      setScrollAndDispatch(h.root, max - 41 + step * 0.25)
    }
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
  })

  it("snaps overlay-gpu keyboard settle to maxScroll even when a >40px message arrived mid-animation", async () => {
    await withOverlayKeyboardHarness(undefined, (h, dispatchKbChange) => {
      expect(scrollFixture.latest.followingTail).toBe(true)
      const baseHeight = scrollFixture.height

      // Keyboard shrinks viewport AND a >40px message arrives before settle fires.
      scrollFixture.height = baseHeight - 200
      scrollFixture.bodyHeights.set("mid-kb-tall", 180)
      h.stage({ items: [...h.input.items, message("mid-kb-tall")] })
      dispatchKbChange({ targetInset: 200, sequence: 1 })
      expectAtBottom(h.root)
      expect(scrollFixture.latest.followingTail).toBe(true)
    })
  })

  it("re-attaches cleanly when loading a newer page down to live tail (hasMoreNewer true -> false)", async () => {
    const liveWindow = { tag: "live-page" }
    const h = mount({ hasMoreNewer: true, messageWindow: { tag: "older-page" } })
    h.move(200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)

    const page = capturePageRequest(() => scrollFixture.latest.captureNewerPageAnchor())
    page.attach()
    await page.resolve({ status: "success", window: liveWindow })
    h.update({
      hasMoreNewer: false,
      messageWindow: liveWindow,
      items: [...h.input.items, message("newer-1"), message("newer-2")],
    })
    expect(scrollFixture.latest.paginationRequestPending).toBe(false)
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(false)

    // Scrolling down into the live tail re-attaches smoothly into following.
    setScrollAndDispatch(h.root, maxScrollOf(h.root))
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)

    h.update({ items: [...h.input.items, message("live-after-newer-page")] })
    expectAtBottom(h.root)
  })

  it("coalesces burst scroll bookkeeping into one rAF and skips anchor capture on detached wheel events", () => {
    const onReadingMessage = vi.fn()
    const h = mount({ onReadingMessage })
    h.move(200)
    onReadingMessage.mockClear()

    // Burst of scroll events within a single frame coalesces bookkeeping to 1 rAF flush.
    act(() => {
      h.root.scrollTop = 180
      h.root.dispatchEvent(new Event("scroll"))
      h.root.scrollTop = 150
      h.root.dispatchEvent(new Event("scroll"))
      h.root.scrollTop = 120
      h.root.dispatchEvent(new Event("scroll"))
    })
    expect(onReadingMessage).not.toHaveBeenCalled()
    runFrames()
    expect(onReadingMessage).toHaveBeenCalledTimes(1)

    // Detached upward wheel skips synchronous captureVisibleAnchor DOM reads.
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    rectSpy.mockClear()
    fireEvent.wheel(h.root, { deltaY: -24 })
    fireEvent.wheel(h.root, { deltaY: -24 })
    expect(rectSpy).not.toHaveBeenCalled()
  })

  it("detaches instead of snapping back when scrollHeight changes or ResizeObserver fires during an upward scroll in following mode", () => {
    const h = mount()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(Math.abs(h.root.scrollTop - maxScrollOf(h.root))).toBeLessThanOrEqual(1)

    scrollFixture.bodyHeights.set("m12", 260)
    resize()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)

    scrollFixture.bodyHeights.set("m12", 100)
    setScrollAndDispatch(h.root, Math.max(0, maxScrollOf(h.root)))
    resize()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)

    scrollFixture.bodyHeights.set("m0", 240)
    setScrollAndDispatch(h.root, 0)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(h.root.scrollTop).toBe(0)

    act(() => { h.root.scrollTo({ top: h.root.scrollHeight }) })
    resize()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)

    scrollFixture.bodyHeights.set("m1", 260)
    h.root.scrollTop = 0
    resizeMeasureBeforeScroll(0)
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(h.root.scrollTop).toBe(0)

    act(() => { h.root.scrollTo({ top: h.root.scrollHeight }) })
    resize()
    expect(scrollFixture.latest.followingTail).toBe(true)

    h.root.scrollTop = 0
    act(() => { scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged() })
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(h.root.scrollTop).toBe(0)
  })

  it("coalesces geometry reads inside onScroll to a single readGeometry pass", () => {
    const h = mount()
    h.move(200)
    const getReads = countScrollHeightReads(h.root)
    setScrollAndDispatch(h.root, 160)
    // Previously onScroll + snapshotGeometry + reconcileScroll read scrollHeight multiple times.
    expect(getReads()).toBe(1)
  })

  it("defers notifyTotalSizeChanged({ defer: true }) to rAF without synchronous layout reads and still pins to tail", () => {
    const h = mount()
    expect(scrollFixture.latest.followingTail).toBe(true)
    const tailBefore = h.root.scrollTop
    scrollFixture.bodyHeights.set("m15", 220)

    const getReads = countScrollHeightReads(h.root)
    act(() => { scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged({ defer: true }) })
    expect(getReads()).toBe(0)
    expect(h.root.scrollTop).toBe(tailBefore)

    runFrames()
    expect(getReads()).toBeGreaterThan(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
  })

  it("reports automatic reading range from cached geometry and virtualizer bridge without DOM reads", () => {
    const ranges: Array<{ topId: string; bottomId: string }> = []
    const items = makeMessages(12)
    // Probe wraps message inputs with a leading date divider (13 flat items total).
    const flatCount = items.length + 1
    const rowHeight = 80
    const getListTopOffset = vi.fn(() => 0)
    const findLastIndexAbove = vi.fn((offset: number) => {
      const idx = Math.min(flatCount - 1, Math.floor(offset / rowHeight))
      return idx >= 0 ? idx : -1
    })
    const bridge = {
      getTotalSize: () => flatCount * rowHeight,
      getListTopOffset,
      getItemBounds: (index: number) =>
        index >= 0 && index < flatCount
          ? { start: index * rowHeight, end: (index + 1) * rowHeight, size: rowHeight }
          : null,
      findFirstMessageAtOrBelow: (offset: number) => {
        const idx = Math.max(1, Math.floor(offset / rowHeight))
        return idx < flatCount ? idx : null
      },
      findLastIndexAbove,
      estimatePrefixHeight: (_list: readonly unknown[], count: number) => count * rowHeight,
      syncScrollOffset: () => {},
      setTransientPinKeys: () => {},
    }
    mount({
      items,
      hasMoreOlder: false,
      virtualizerBridge: bridge,
      onReadingRange: (topId, bottomId) => { ranges.push({ topId, bottomId: bottomId ?? "" }) },
    })
    expect(ranges).toHaveLength(1)
    expect(ranges[0]?.bottomId).toBe("m11")
    expect(findLastIndexAbove).toHaveBeenCalled()
    // Automatic bridge reading range uses cached lastGeometry instead of querying
    // bridge.getListTopOffset() / root.clientHeight / root.scrollTop.
    expect(getListTopOffset).not.toHaveBeenCalled()
  })

  it.each([
    { name: "net positive shDelta (+3600 append, -3400 top eviction, drift*shDelta < 0)", appendCount: 18, evictCount: 17 },
    { name: "zero shDelta (+3400 append, -3400 top eviction)", appendCount: 17, evictCount: 17 },
  ])("anchors active touch drag during simultaneous append + top eviction: $name", ({ appendCount, evictCount }) => {
    const initialItems = makeSizedMessages(40, "m")
    const h = mount({ items: initialItems, hasMoreNewer: true })
    // Scroll into the lower half of the window so top eviction removes rows strictly above anchor.
    h.move(5000)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const anchor = captureVisibleAnchor(h.root)
    const beforeScrollTop = h.root.scrollTop

    // Start an active touch drag downward.
    fireEvent.touchStart(h.root, { touches: [{ clientY: 320 }] })
    fireEvent.touchMove(h.root, { touches: [{ clientY: 300 }] })

    const appended = makeSizedMessages(appendCount, "new-")
    h.update({ items: [...initialItems.slice(evictCount), ...appended], hasMoreNewer: true })

    expect(h.root.scrollTop).toBeLessThan(beforeScrollTop - 2500)
    expectAnchorStable(h.root, anchor)
    fireEvent.touchEnd(h.root, { touches: [] })
  })

  it.each([
    { name: "net positive shDelta (+3600 prepend, -3400 bottom eviction, |drift| > |shDelta|)", prependCount: 18, evictCount: 17 },
    { name: "net negative shDelta (+3400 prepend, -3600 bottom eviction, drift*shDelta < 0)", prependCount: 17, evictCount: 18 },
  ])("anchors active touch drag during simultaneous prepend + bottom eviction: $name", ({ prependCount, evictCount }) => {
    const initialItems = makeSizedMessages(40, "m")
    const h = mount({ items: initialItems, hasMoreOlder: true })
    h.move(800)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const anchor = captureVisibleAnchor(h.root)
    const beforeScrollTop = h.root.scrollTop

    // Start an active touch drag upward.
    fireEvent.touchStart(h.root, { touches: [{ clientY: 300 }] })
    fireEvent.touchMove(h.root, { touches: [{ clientY: 320 }] })

    const prepended = makeSizedMessages(prependCount, "old-")
    h.update({ items: [...prepended, ...initialItems.slice(0, initialItems.length - evictCount)], hasMoreOlder: true })

    expect(h.root.scrollTop).toBeGreaterThan(beforeScrollTop + 2500)
    expectAnchorStable(h.root, anchor)
    fireEvent.touchEnd(h.root, { touches: [] })
  })

  it("does not double-count browser scrollTop auto-clamping when shorter append + taller top eviction shrinks maxScroll during active touch drag", () => {
    const initialItems = makeSizedMessages(40, "m")
    const h = mount({ items: initialItems, hasMoreNewer: true })
    // Position near the bottom of the 40-row window so shrinking scrollHeight forces a browser scrollTop auto-clamp.
    h.move(maxScrollOf(h.root) - 100)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const anchor = captureVisibleAnchor(h.root)

    fireEvent.touchStart(h.root, { touches: [{ clientY: 320 }] })
    fireEvent.touchMove(h.root, { touches: [{ clientY: 300 }] })

    // Evict 17 taller rows from top while appending only 8 rows at bottom, shrinking scrollHeight by ~1800px.
    const appended = makeSizedMessages(8, "short-new-")
    // Simulate real browser behavior: clamp scrollTop to the shrunk maxScroll before layout effect reconciliation.
    installClampingScrollTop(h.root)

    h.update({ items: [...initialItems.slice(17), ...appended], hasMoreNewer: true })

    expectAnchorStable(h.root, anchor)
    fireEvent.touchEnd(h.root, { touches: [] })
  })

  it("keeps anchor pinned during active touch drag when commit clamps scrollTop and row measurement grows maxScroll before layout effect", () => {
    const initialItems = makeSizedMessages(40, "m")
    const h = mount({ items: initialItems, hasMoreNewer: true })
    h.move(maxScrollOf(h.root) - 100)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const anchor = captureVisibleAnchor(h.root)

    fireEvent.touchStart(h.root, { touches: [{ clientY: 320 }] })
    fireEvent.touchMove(h.root, { touches: [{ clientY: 300 }] })

    // Simulate commit shrinking maxScroll enough to clamp scrollTop, then row measurement
    // growing maxScroll by +84px before useLayoutEffect reconciles.
    const appended = makeSizedMessages(8, "grow-new-")
    const clamp = installClampingScrollTop(h.root, 84)

    h.update({ items: [...initialItems.slice(17), ...appended], hasMoreNewer: true })

    expect(clamp.wasClamped()).toBe(true)
    expectAnchorStable(h.root, anchor)
    fireEvent.touchEnd(h.root, { touches: [] })
  })

  it("does not snap scrollTop back to bottom when detach syncLayout runs before onScroll after first wheel or flick away from tail, while preserving hidden-resume anchor restore", () => {
    const h = mount()
    const max = maxScrollOf(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(h.root.scrollTop).toBe(max)

    act(() => {
      h.root.dispatchEvent(new WheelEvent("wheel", { deltaY: -48, bubbles: true }))
      h.root.scrollTop = max - 48
    })
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(h.root.scrollTop).toBe(max - 48)

    setScrollAndDispatch(h.root, max)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)

    act(() => {
      h.root.dispatchEvent(Object.assign(new Event("touchstart", { bubbles: true }), { touches: [{ clientY: 200 }] }))
      h.root.dispatchEvent(Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientY: 236 }] }))
      h.root.dispatchEvent(Object.assign(new Event("touchend", { bubbles: true }), { touches: [] }))
      h.root.scrollTop = max - 36
    })
    expect(h.root.scrollTop).toBe(max - 36)

    setScrollAndDispatch(h.root, max - 80)
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    const detachedTop = h.root.scrollTop
    h.update({ active: false })
    h.root.scrollTop = 0
    h.update({ active: true })
    expect(Math.abs(h.root.scrollTop - detachedTop)).toBeLessThanOrEqual(1)
  })

  it.each([
    { name: "small shrink-then-grow (-20 -> +80)", shrinkPx: 20, growPx: 80 },
    { name: "large shrink-then-grow (-1000 -> +2400)", shrinkPx: 1000, growPx: 2400 },
  ])("preserves followingTail with 0 sync scrollHeight reads during same-frame $name while scrollbar drag still detaches", ({ shrinkPx, growPx }) => {
    const onTakeover = vi.fn()
    const items = makeSizedMessages(24, "m", 200)
    const h = mount({ items, onUserTakeover: onTakeover })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
    const beforeTop = h.root.scrollTop
    const beforeHeight = h.root.scrollHeight

    // Shrink first (browser clamps scrollTop down by shrinkPx), then grow in the same frame before rAF snapshots lastGeometry.
    const getReads = countScrollHeightReads(h.root)
    const shrunkHeight = beforeHeight - shrinkPx
    scrollFixture.bodyHeights.set("m1", Math.max(20, 200 - Math.min(180, shrinkPx)))
    if (shrinkPx > 180) {
      let remaining = shrinkPx - 180
      for (let i = 2; i <= 10 && remaining > 0; i += 1) {
        const cut = Math.min(180, remaining)
        scrollFixture.bodyHeights.set(`m${i}`, 200 - cut)
        remaining -= cut
      }
    }
    h.root.scrollTop = Math.max(0, beforeTop - shrinkPx)
    act(() => {
      scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged({
        defer: true,
        totalSize: shrunkHeight,
      })
    })
    expect(getReads()).toBe(0)

    scrollFixture.bodyHeights.set("m24", 200 + growPx)
    act(() => {
      scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged({
        defer: true,
        totalSize: shrunkHeight + growPx,
      })
    })
    expect(getReads()).toBe(0)

    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
    expectAtBottom(h.root)

    // Dragging scrollbar upward beyond clamp envelope still detaches immediately.
    setScrollAndDispatch(h.root, 0)
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(onTakeover).toHaveBeenCalledTimes(1)
  })

  it("re-pins to maxScroll on net-zero same-frame shrink-then-grow (-500 -> +500) even when scroll event fires before rAF", () => {
    const onTakeover = vi.fn()
    const items = makeSizedMessages(24, "m", 200)
    const h = mount({ items, onUserTakeover: onTakeover })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
    const beforeTop = h.root.scrollTop
    const beforeHeight = h.root.scrollHeight

    // Shrink by 500px (browser clamps scrollTop by -500px), then grow by +500px back to exact original scrollHeight.
    for (let i = 1; i <= 5; i += 1) scrollFixture.bodyHeights.set(`m${i}`, 100)
    h.root.scrollTop = Math.max(0, beforeTop - 500)
    act(() => {
      scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged({ defer: true, totalSize: beforeHeight - 500 })
    })
    scrollFixture.bodyHeights.set("m24", 700)
    act(() => {
      scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged({ defer: true, totalSize: beforeHeight })
    })

    // Browser delivers scroll event for the clamped scrollTop with shChanged === false.
    setScrollAndDispatch(h.root)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
    expectAtBottom(h.root)
  })

  it("stays pinned at bottom on fenced isOwn scroll with height growth and -0.25px subpixel dip", () => {
    const onTakeover = vi.fn()
    const items = makeMessages(18)
    const h = mount({ items, onUserTakeover: onTakeover })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)

    // Trigger a programmatic scroll write (sets writeFence) without clearing fenceClearRaf yet.
    h.stage({ items: [...items, message("m18")] })
    const fencedTop = h.root.scrollTop
    // Grow height + simulate -0.25px subpixel dip while writeFence is active, then dispatch scroll.
    scrollFixture.bodyHeights.set("m18", 280)
    setScrollAndDispatch(h.root, fencedTop - 0.25)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
    expectAtBottom(h.root)

    // After fence clears, a -0.25px subpixel dip without upward intent must not detach.
    runFrames()
    const settledTop = h.root.scrollTop
    scrollFixture.bodyHeights.set("m18", 380)
    setScrollAndDispatch(h.root, settledTop - 0.25)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
    expectAtBottom(h.root)
  })

  it("resumes following tail and re-attaches ResizeObserver when hidden before readReady settles", () => {
    const onTakeover = vi.fn()
    // initialFrames=0 leaves pendingReadReady=true (readReady === false) right after resolveInitialTailEntry.
    const h = mount({ onUserTakeover: onTakeover }, false, undefined, undefined, 0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readPositionReady).toBe(false)
    expectAtBottom(h.root)

    // Hide before readReady settles, simulate display:none resetting scrollTop=0 and replacing [data-message-rows].
    h.stage({ active: false })
    h.root.scrollTop = 0
    const oldRows = h.root.querySelector<HTMLElement>("[data-message-rows]")!
    const content = oldRows.parentElement!
    const nextRows = document.createElement("div")
    nextRows.setAttribute("data-message-rows", "")
    while (oldRows.firstChild) nextRows.appendChild(oldRows.firstChild)
    content.replaceChild(nextRows, oldRows)

    // Becoming visible again must restore tail without detaching AND observe the newly replaced rows container.
    h.update({ active: true })
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    expect(scrollFixture.latest.paginationEnabled).toBe(true)
    expect(scrollFixture.latest.underfillEnabled).toBe(true)
    expect(onTakeover).not.toHaveBeenCalled()
    expectAtBottom(h.root)

    // Growing a message inside the newly replaced rows container triggers ResizeObserver and stays pinned.
    scrollFixture.bodyHeights.set("m13", 320)
    resize()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expectAtBottom(h.root)
  })
})
