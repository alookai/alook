import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent } from "@/test/react-dom-harness"
import {
  bodyTop,
  installMessageScrollFixture,
  message,
  mount,
  resize,
  resizeMeasureBeforeScroll,
  restoreMessageScrollFixture,
  runFrames,
  scrollFixture,
} from "@/test/message-scroll-fixture"
import type { MessageRequestResult, NewPositionRequest } from "@/lib/community/messages/message-position"
import type { useConversationScroll } from "./use-conversation-scroll"
import { NativeKeyboardSync } from "@/hooks/use-native-keyboard"
import { createElement } from "react"
import { render } from "@/test/react-dom-harness"

type BoundaryReached = NonNullable<Parameters<typeof useConversationScroll>[0]["onNewBoundaryReached"]>

beforeEach(installMessageScrollFixture)
afterEach(restoreMessageScrollFixture)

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
    short.view.unmount()

    const tall = mount()
    expect(tall.root.scrollHeight).toBeGreaterThan(tall.root.clientHeight)
    expect(tall.root.scrollTop).toBe(tall.root.scrollHeight - tall.root.clientHeight)
    expect(tall.root.querySelector<HTMLElement>("[data-message-rows]")!.getBoundingClientRect().top).toBeLessThan(0)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.readingTail).toBe(true)
    tall.view.unmount()
  })

  it("synchronously pins live peer appends to maxScroll without smooth scroll or belowCount flash", () => {
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothCalls: Array<ScrollBehavior | undefined> = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") smoothCalls.push(options.behavior)
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const observedBelow: number[] = []
    const h = mount(undefined, false, () => { observedBelow.push(scrollFixture.latest.belowCount) })
    observedBelow.length = 0
    smoothCalls.length = 0

    h.update({ items: [...h.input.items, message("live-1")] })
    expect(h.root.scrollTop).toBe(h.root.scrollHeight - h.root.clientHeight)
    expect(smoothCalls).toHaveLength(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)

    h.update({ items: [...h.input.items, message("live-2")] })
    expect(h.root.scrollTop).toBe(h.root.scrollHeight - h.root.clientHeight)
    expect(smoothCalls).toHaveLength(0)
    expect(observedBelow.every((count) => count === 0)).toBe(true)
    matchMedia.mockRestore()
    h.view.unmount()
  })

  it("preserves exact reading anchor synchronously across older prepends, above-fold row growth, and viewport resizes (WebKit-safe)", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    h.move(400)
    expect(onTakeover).toHaveBeenCalled()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.belowCount).toBeGreaterThan(0)

    const visible = Array.from(h.root.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find((el) => el.getBoundingClientRect().bottom > 1)!
    const anchorId = visible.dataset.msgId!
    const beforeTop = bodyTop(h.root, anchorId)

    h.update({
      items: [message("old-1"), message("old-2"), message("old-3"), ...h.input.items],
    })
    expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)

    scrollFixture.bodyHeights.set("old-1", 260)
    resize()
    expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)

    const topBeforePeer = h.root.scrollTop
    h.update({ items: [...h.input.items, message("peer-while-reading")] })
    expect(h.root.scrollTop).toBe(topBeforePeer)
    expect(scrollFixture.latest.followingTail).toBe(false)
    h.view.unmount()
  })

  it("enforces strict 40px physical tail re-attach boundary even on tall messages with belowCount === 0", () => {
    scrollFixture.bodyHeights.set("m13", 1200)
    const h = mount()
    h.move(h.root.scrollHeight - h.root.clientHeight - 600)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(false)

    // 600px away from physical bottom must stay detached even when belowCount === 0.
    fireEvent.wheel(h.root, { deltaY: 20 })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.readingTail).toBe(false)

    // Scrolling down into the physical 40px tail zone re-attaches cleanly.
    const max = h.root.scrollHeight - h.root.clientHeight
    act(() => {
      h.root.scrollTop = max - 20
      h.root.dispatchEvent(new Event("scroll"))
    })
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
    h.view.unmount()
  })

  it("keeps unloaded newer pages detached and exposes jumpToPresentVisible", () => {
    scrollFixture.bodyHeights.set("m13", 1200)
    const h = mount({ hasMoreNewer: true })
    h.move(h.root.scrollHeight - h.root.clientHeight - 600)
    fireEvent.wheel(h.root, { deltaY: 20 })
    runFrames()
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)
    expect(scrollFixture.latest.followingTail).toBe(false)
    h.view.unmount()
  })

  it("qualifies New boundary consumption only from manual scroll or explicit present jump", async () => {
    const reached = vi.fn<BoundaryReached>()
    const entry = {}
    const owner = {}
    const rows = Array.from({ length: 40 }, (_, i) => ({ ...message(`m${i}`), newDivider: i === 39 }))

    const h1 = mount({ items: rows, newDividerBefore: "m39", positionEntry: entry, newBoundaryOwner: owner, onNewBoundaryReached: reached })
    expect(scrollFixture.latest.newDividerVisibility).toBe("visible")
    expect(reached).not.toHaveBeenCalled()
    h1.update({ items: [...rows, message("passive-append")] })
    expect(reached).not.toHaveBeenCalled()
    h1.view.unmount()

    const h2 = mount({ items: rows, newDividerBefore: "m39", initialPositionMessageId: "m0", positionEntry: entry, newBoundaryOwner: owner, onNewBoundaryReached: reached })
    expect(scrollFixture.latest.newDividerVisibility).toBe("below")
    act(() => scrollFixture.latest.scrollToBottom())
    resize()
    expect(scrollFixture.latest.newDividerVisibility).toBe("visible")
    expect(reached).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "m39", entry, owner }))
    h2.view.unmount()

    const aboveRows = Array.from({ length: 40 }, (_, i) => ({ ...message(`m${i}`), newDivider: i === 5 }))
    const h3 = mount({ items: aboveRows, newDividerBefore: "m5" })
    expect(scrollFixture.latest.newDividerVisibility).toBe("above")
    let request!: NewPositionRequest
    act(() => { request = scrollFixture.latest.requestNewPosition("m5") })
    expect(request.accepted).toBe(true)
    resize()
    if (request.accepted) {
      await expect(request.completed).resolves.toBe("success")
    }
    expect(scrollFixture.latest.newDividerVisibility).toBe("visible")
    h3.view.unmount()
  })

  it("supports scrollToMessageId, user cancellation, and foreground resume from hidden", async () => {
    const onPositioned = vi.fn()
    const onCancelled = vi.fn()
    const h = mount({
      items: Array.from({ length: 30 }, (_, i) => message(`m${i}`)),
      scrollToMessageId: "m5",
      positionDataState: "pending",
      targetPositionDataState: "pending",
      onScrollTargetPositioned: onPositioned,
      onScrollTargetCancelled: onCancelled,
    })
    expect(onPositioned).not.toHaveBeenCalled()
    fireEvent.wheel(h.root, { deltaY: -20 })
    expect(onCancelled).toHaveBeenCalledWith("m5")
    h.view.unmount()

    const h2 = mount()
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    h2.update({ active: false })
    h2.update({ items: [...h2.input.items, message("hidden-peer")] })
    expect(scrollFixture.latest.readPositionReady).toBe(false)
    h2.update({ active: true })
    expect(h2.root.scrollTop).toBe(h2.root.scrollHeight - h2.root.clientHeight)
    expect(scrollFixture.latest.readPositionReady).toBe(true)
    h2.view.unmount()
  })

  it("serializes pagination anchors through MessageRequest completion and reports reading message", async () => {
    const reading = vi.fn()
    const beforeWindow = {}
    const nextWindow = {}
    const h = mount({ messageWindow: beforeWindow, onReadingMessage: reading })
    expect(reading).toHaveBeenCalled()
    h.move(200)

    let complete!: (result: MessageRequestResult) => void
    const completed = new Promise<MessageRequestResult>((resolve) => { complete = resolve })
    let receive!: false | ((req: { accepted: true; completed: Promise<MessageRequestResult> }) => void)
    act(() => { receive = h.input.items.length > 0 ? scrollFixture.latest.captureOlderPageAnchor() : false })
    expect(receive).toBeTypeOf("function")
    expect(scrollFixture.latest.paginationRequestPending).toBe(true)
    act(() => { if (typeof receive === "function") receive({ accepted: true, completed }) })

    const beforeTop = bodyTop(h.root, "m2")
    await act(async () => { complete({ status: "success", window: nextWindow }); await completed })
    h.update({
      items: [message("p1"), message("p2"), message("p3"), ...h.input.items],
      messageWindow: nextWindow,
    })
    expect(Math.abs(bodyTop(h.root, "m2") - beforeTop)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.paginationRequestPending).toBe(false)
    h.view.unmount()
  })

  it("snaps tall live tail appends synchronously without smooth scroll or false unpin", () => {
    const matchMedia = window.matchMedia.bind(window)
    const preference = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const result = matchMedia(query)
      return query === "(prefers-reduced-motion: reduce)" ? { ...result, matches: false } : result
    })
    const h = mount()
    try {
      expect(scrollFixture.latest.followingTail).toBe(true)

      const originalScrollTo = h.root.scrollTo
      const smoothCalls: ScrollToOptions[] = []
      Object.defineProperty(h.root, "scrollTo", {
        configurable: true,
        value(options: ScrollToOptions) {
          if (options.behavior === "smooth") smoothCalls.push(options)
          originalScrollTo.call(this, options)
        },
      })

      scrollFixture.bodyHeights.set("tall-append", 260)
      h.update({ items: [...h.input.items, message("tall-append")] })
      expect(smoothCalls).toHaveLength(0)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)
      expect(scrollFixture.latest.belowCount).toBe(0)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBe(0)
    } finally {
      h.view.unmount()
      preference.mockRestore()
    }
  })

  it("does not restart smooth scrollToBottom on intermediate scroll frames", () => {
    const matchMedia = window.matchMedia.bind(window)
    const preference = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const result = matchMedia(query)
      return query === "(prefers-reduced-motion: reduce)" ? { ...result, matches: false } : result
    })
    const h = mount()
    try {
      h.move(200)
      expect(scrollFixture.latest.followingTail).toBe(false)

      const smoothCalls: ScrollToOptions[] = []
      Object.defineProperty(h.root, "scrollTo", {
        configurable: true,
        value(options: ScrollToOptions) {
          smoothCalls.push(options)
        },
      })

      act(() => { scrollFixture.latest.scrollToBottom() })
      expect(smoothCalls).toHaveLength(1)
      expect(smoothCalls[0].behavior).toBe("smooth")

      const max = h.root.scrollHeight - h.root.clientHeight
      act(() => {
        h.root.scrollTop = Math.round((200 + max) / 2)
        h.root.dispatchEvent(new Event("scroll"))
      })
      expect(smoothCalls).toHaveLength(1)

      act(() => {
        h.root.scrollTop = max
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(smoothCalls).toHaveLength(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBe(0)
    } finally {
      h.view.unmount()
      preference.mockRestore()
    }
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
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    h.view.unmount()
  })

  it("follows passive appends within CONVERSATION_TAIL_SPACE_PX and preserves distance=2 on viewport resize", () => {
    const h = mount()
    const max = h.root.scrollHeight - h.root.clientHeight
    act(() => {
      h.root.scrollTop = max - 2
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBe(2)

    scrollFixture.height += 120
    resize()
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBe(2)

    scrollFixture.height -= 120
    resize()
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBe(2)

    h.update({ items: [...h.input.items, message("passive-within-tail")] })
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)

    const nextMax = h.root.scrollHeight - h.root.clientHeight
    act(() => {
      h.root.scrollTop = nextMax - 40
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)

    act(() => {
      h.root.scrollTop = nextMax - 41
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(false)
    const beforeAwayTop = h.root.scrollTop
    scrollFixture.height += 120
    resize()
    const expectedClampedTop = Math.min(beforeAwayTop, Math.max(0, h.root.scrollHeight - h.root.clientHeight))
    expect(Math.abs(h.root.scrollTop - expectedClampedTop)).toBeLessThanOrEqual(1)
    scrollFixture.height -= 120
    resize()
    expect(Math.abs(h.root.scrollTop - expectedClampedTop)).toBeLessThanOrEqual(1)

    h.update({ items: [...h.input.items, message("passive-beyond-tail")] })
    expect(Math.abs(h.root.scrollTop - expectedClampedTop)).toBeLessThanOrEqual(1)
    h.view.unmount()
  })

  it("clamps cleanly to tail when viewport expands after scrollToNew and preserves New reading near tail until local submit", async () => {
    scrollFixture.height = 300
    const rows = Array.from({ length: 23 }, (_, i) => ({ ...message(`m${i}`), newDivider: i === 18 }))
    const h = mount({ items: rows, newDividerBefore: "m18" })
    expect(scrollFixture.latest.newDividerVisibility).toBe("above")

    let req!: NewPositionRequest
    act(() => { req = scrollFixture.latest.requestNewPosition("m18") })
    resize()
    if (req.accepted) await expect(req.completed).resolves.toBe("success")

    scrollFixture.height = 800
    resize()
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)

    const max = h.root.scrollHeight - h.root.clientHeight
    act(() => {
      h.root.scrollTop = max - 20
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    const beforePeerTop = h.root.scrollTop
    h.update({ items: [...rows, message("peer-near-new")] })
    expect(h.root.scrollTop).toBe(beforePeerTop)

    h.update({ items: [...rows, message("peer-near-new"), message("local-submit")], localSubmitVersion: 1 })
    expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    h.view.unmount()
  })

  it("clears retired older viewport-fill suppression after user scroll reports a new reading message", async () => {
    const reading = vi.fn()
    const beforeWindow = { tag: "before" }
    const h = mount({ messageWindow: beforeWindow, onReadingMessage: reading })
    let resolveFill!: (result: { status: "retired" }) => void
    const fillCompleted = new Promise<{ status: "retired" }>((resolve) => { resolveFill = resolve })

    act(() => {
      const receive = scrollFixture.latest.captureOlderPageAnchor(true)
      expect(typeof receive).toBe("function")
      if (typeof receive === "function") receive({ accepted: true, completed: fillCompleted })
    })
    await act(async () => {
      resolveFill({ status: "retired" })
      await fillCompleted
    })
    runFrames()

    expect(scrollFixture.latest.captureOlderPageAnchor(false)).toBe(false)

    act(() => {
      h.root.scrollTop = 0
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()

    expect(reading).toHaveBeenCalledWith("m0")
    expect(typeof scrollFixture.latest.captureOlderPageAnchor(false)).toBe("function")
    h.view.unmount()
  })

  it("upgrades initialPositionMessageId jump to notifyTarget when scrollToMessageId becomes ready", () => {
    const onPositioned = vi.fn()
    const rows = Array.from({ length: 30 }, (_, i) => message(`m${i}`))
    const h = mount({
      items: rows,
      initialScrollReady: true,
      positionDataState: "pending",
      targetPositionDataState: "pending",
      initialPositionMessageId: "m10",
      scrollToMessageId: "m10",
      onScrollTargetPositioned: onPositioned,
    })

    expect(onPositioned).not.toHaveBeenCalled()

    h.update({
      positionDataState: "ready",
      targetPositionDataState: "ready",
    })
    runFrames()

    expect(onPositioned).toHaveBeenCalledTimes(1)
    expect(onPositioned).toHaveBeenCalledWith("m10")
    h.view.unmount()
  })

  it("avoids redundant React re-renders on steady-state history scrolls and preserves prepend anchor on 150 rows", () => {
    const rows = Array.from({ length: 150 }, (_, i) => message(`m${i}`))
    let renders = 0
    const h = mount({ items: rows }, false, () => { renders += 1 })

    h.move(5000)
    expect(scrollFixture.latest.followingTail).toBe(false)
    const belowAt5000 = scrollFixture.latest.belowCount
    expect(belowAt5000).toBeGreaterThan(50)

    const rendersBeforeMicroScroll = renders
    act(() => {
      h.root.scrollTop = 5010
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames(4)
    expect(scrollFixture.latest.belowCount).toBe(belowAt5000)
    expect(renders).toBe(rendersBeforeMicroScroll)

    const visible = Array.from(h.root.querySelectorAll<HTMLElement>("[data-msg-id]"))
      .find((el) => el.getBoundingClientRect().bottom > 1)!
    const anchorId = visible.dataset.msgId!
    const beforeTop = bodyTop(h.root, anchorId)
    h.update({ items: [message("old-a"), message("old-b"), ...rows] })
    expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)
    h.view.unmount()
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
    h.view.unmount()
  })

  it("keeps belowCount at 0 and pins synchronously without smooth scroll on bottom-pinned local submit", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothCalls: Array<{ top: number; behavior?: ScrollBehavior }> = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothCalls.push({ top: options.top ?? this.scrollTop, behavior: options.behavior })
        return
      }
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const observedBelowCounts: number[] = []
    const observedPagination: boolean[] = []
    const h = mount(undefined, false, () => {
      observedBelowCounts.push(scrollFixture.latest.belowCount)
      observedPagination.push(scrollFixture.latest.paginationEnabled)
    })
    observedBelowCounts.length = 0
    observedPagination.length = 0
    smoothCalls.length = 0

    const beforeTop = h.root.scrollTop
    h.update({ items: [...h.input.items, message("local-bottom-1")], localSubmitVersion: 1 })
    const expectedTarget = h.root.scrollHeight - h.root.clientHeight
    expect(expectedTarget).toBeGreaterThan(beforeTop)
    expect(smoothCalls).toHaveLength(0)
    expect(h.root.scrollTop).toBe(expectedTarget)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.paginationEnabled).toBe(true)
    expect(observedBelowCounts.every((count) => count === 0)).toBe(true)
    expect(observedPagination.every(Boolean)).toBe(true)
    h.view.unmount()
  })

  it("suppresses belowCount immediately during async smooth return from history on local submit and restores it on upward interrupt", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothTargets: number[] = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothTargets.push(options.top ?? this.scrollTop)
        return
      }
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const observedAfterSubmit: number[] = []
    let recording = false
    const h = mount(undefined, false, () => {
      if (recording) observedAfterSubmit.push(scrollFixture.latest.belowCount)
    })
    h.move(200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    expect(scrollFixture.latest.belowCount).toBeGreaterThan(0)

    smoothTargets.length = 0
    h.update({ items: [...h.input.items, message("local-history-1")], localSubmitVersion: 1 })
    const expectedTarget = h.root.scrollHeight - h.root.clientHeight
    expect(smoothTargets.at(-1)).toBe(expectedTarget)
    expect(scrollFixture.latest.belowCount).toBe(0)

    recording = true
    act(() => {
      h.root.scrollTop = Math.round((200 + expectedTarget) / 2)
      h.root.dispatchEvent(new Event("scroll"))
    })
    expect(scrollFixture.latest.belowCount).toBe(0)

    act(() => {
      h.root.scrollTop = expectedTarget
      h.root.dispatchEvent(new Event("scroll"))
    })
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
    h.view.unmount()
  })

  it("preserves detached jumpToPresentVisible error retry and lands without belowCount flash once newest window arrives", async () => {
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") return
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const beforeWindow = { tag: "older" }
    const newestWindow = { tag: "newest" }
    let resolveFail!: (result: MessageRequestResult) => void
    const failing = new Promise<MessageRequestResult>((resolve) => { resolveFail = resolve })
    const h = mount({ hasMoreNewer: true, messageWindow: beforeWindow, presentPending: true })
    h.move(200)
    expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)

    h.update({
      localSubmitVersion: 1,
      presentRequest: { accepted: true, completed: failing },
    })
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
    h.update({
      localSubmitVersion: 2,
      presentRequest: { accepted: true, completed: succeeding },
    })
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
    act(() => {
      h.root.scrollTop = h.root.scrollHeight - h.root.clientHeight
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(scrollFixture.latest.followingTail).toBe(true)
    h.view.unmount()
  })

  it("keeps bottom-pinned local submit snapped synchronously to true maxScroll across keyboard close, keyboard open, and tailPaddingEnd resize", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothTargets: number[] = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothTargets.push(options.top ?? this.scrollTop)
        return
      }
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const observedBelowCounts: number[] = []
    let recording = false
    const h = mount(undefined, false, () => {
      if (recording) observedBelowCounts.push(scrollFixture.latest.belowCount)
    })
    expect(scrollFixture.latest.followingTail).toBe(true)
    recording = true

    const initialBeforeHeight = scrollFixture.height
    const tallSent1 = message("local-mobile-kb-close", 120)
    h.update({ items: [...h.input.items, tallSent1], localSubmitVersion: 1 })
    expect(smoothTargets).toHaveLength(0)
    expect(h.root.scrollTop).toBe(h.root.scrollHeight - h.root.clientHeight)
    expect(scrollFixture.latest.belowCount).toBe(0)

    scrollFixture.height = initialBeforeHeight + 240
    resize()
    runFrames()
    const maxAfterKbClose = h.root.scrollHeight - h.root.clientHeight
    expect(Math.abs(h.root.scrollTop - maxAfterKbClose)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    act(() => {
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(Math.abs(h.root.scrollTop - maxAfterKbClose)).toBeLessThanOrEqual(1)

    const tallSent2 = message("local-mobile-kb-open", 120)
    h.update({ items: [...h.input.items, tallSent2], localSubmitVersion: 2 })
    expect(smoothTargets).toHaveLength(0)
    expect(h.root.scrollTop).toBe(h.root.scrollHeight - h.root.clientHeight)
    scrollFixture.height = initialBeforeHeight - 80
    resize()
    runFrames()
    const maxAfterKbOpen = h.root.scrollHeight - h.root.clientHeight
    expect(Math.abs(h.root.scrollTop - maxAfterKbOpen)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    const tallSent3 = message("local-mobile-tail-pad", 120)
    h.update({ items: [...h.input.items, tallSent3], localSubmitVersion: 3 })
    h.update({ tailPaddingEnd: 64 })
    resize()
    runFrames()
    const maxAfterTailPad = h.root.scrollHeight - h.root.clientHeight
    expect(Math.abs(h.root.scrollTop - maxAfterTailPad)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    const tallSent4 = message("local-mobile-clamp-scroll", 120)
    h.update({ items: [...h.input.items, tallSent4], localSubmitVersion: 4 })
    scrollFixture.height = initialBeforeHeight + 280
    act(() => {
      h.root.scrollTop = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    const maxAfterClamp = h.root.scrollHeight - h.root.clientHeight
    expect(Math.abs(h.root.scrollTop - maxAfterClamp)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(observedBelowCounts.every((count) => count === 0)).toBe(true)
    expect(smoothTargets).toHaveLength(0)
    h.view.unmount()
  })

  it("keeps reading-history local submit reaching true maxScroll across concurrent clientHeight resizes", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothTargets: number[] = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothTargets.push(options.top ?? this.scrollTop)
        return
      }
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const onReadingMessage = vi.fn()
    const h = mount({ onReadingMessage })
    const baseHeight = scrollFixture.height
    h.move(200)
    expect(scrollFixture.latest.followingTail).toBe(false)
    onReadingMessage.mockClear()

    smoothTargets.length = 0
    h.update({ items: [...h.input.items, message("history-resize-1", 120)], localSubmitVersion: 1 })
    expect(scrollFixture.latest.belowCount).toBe(0)
    expect(smoothTargets.at(-1)).toBe(h.root.scrollHeight - h.root.clientHeight)

    scrollFixture.height = baseHeight + 140
    resize()
    const retargetedAfterGrow = h.root.scrollHeight - h.root.clientHeight
    expect(smoothTargets.at(-1)).toBe(retargetedAfterGrow)
    expect(scrollFixture.latest.belowCount).toBe(0)

    scrollFixture.height = baseHeight - 60
    resize()
    const retargetedAfterShrink = h.root.scrollHeight - h.root.clientHeight
    expect(smoothTargets.at(-1)).toBe(retargetedAfterShrink)
    expect(scrollFixture.latest.belowCount).toBe(0)

    act(() => {
      h.root.scrollTop = retargetedAfterShrink
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(Math.abs(h.root.scrollTop - retargetedAfterShrink)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)

    h.move(h.root.scrollHeight - h.root.clientHeight - 160)
    expect(scrollFixture.latest.followingTail).toBe(false)
    h.update({ items: [...h.input.items, message("history-resize-clamp", 120)], localSubmitVersion: 2 })
    expect(scrollFixture.latest.belowCount).toBe(0)

    scrollFixture.height = baseHeight + 240
    const clampedMax = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
    act(() => {
      h.root.scrollTop = clampedMax
      h.root.dispatchEvent(new Event("scroll"))
    })
    runFrames()
    expect(Math.abs(h.root.scrollTop - clampedMax)).toBeLessThanOrEqual(1)
    expect(scrollFixture.latest.followingTail).toBe(true)
    expect(scrollFixture.latest.readingTail).toBe(true)
    expect(scrollFixture.latest.belowCount).toBe(0)
    h.view.unmount()
  })

  it("compensates scrollTop synchronously on overlay-gpu keyboard settle without false user takeover or resize rollback", async () => {
    const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit")
    const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 })
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          alookKeyboard: {
            postMessage: async () => ({
              mode: "overlay-gpu",
              targetInset: 0,
              viewportWidth: 400,
              durationMs: 0,
              easing: "cubic-bezier(0.32, 0.72, 0, 1)",
              phase: "settled",
              sequence: 0,
            }),
          },
        },
      },
    })
    const kbSync = render(createElement(NativeKeyboardSync))
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
      await act(async () => { await Promise.resolve() })
      const baseHeight = scrollFixture.height
      const pinnedBefore = h.root.scrollTop

      scrollFixture.height = baseHeight - 200
      act(() => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 200,
            viewportWidth: 400,
            durationMs: 0,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "settled",
            sequence: 1,
          },
        }))
      })
      expect(h.root.scrollTop).toBe(pinnedBefore + 200)
      resize()
      expect(h.root.scrollTop).toBe(pinnedBefore + 200)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()

      scrollFixture.height = baseHeight
      act(() => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 0,
            viewportWidth: 400,
            durationMs: 0,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "settled",
            sequence: 2,
          },
        }))
      })
      expect(h.root.scrollTop).toBe(pinnedBefore)
      resize()
      expect(h.root.scrollTop).toBe(pinnedBefore)
      expect(onTakeover).not.toHaveBeenCalled()

      h.move(260)
      onTakeover.mockClear()
      const historyBefore = h.root.scrollTop
      scrollFixture.height = baseHeight - 150
      act(() => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 150,
            viewportWidth: 400,
            durationMs: 0,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "settled",
            sequence: 3,
          },
        }))
      })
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
      const expandedMax = h.root.scrollHeight - baseHeight
      h.root.scrollTop = expandedMax
      act(() => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 0,
            viewportWidth: 400,
            durationMs: 220,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "animating",
            sequence: 4,
          },
        }))
      })
      expect(h.root.scrollTop).toBe(nearBottomTop - 150)
      resize()
      expect(h.root.scrollTop).toBe(nearBottomTop - 150)
      expect(onTakeover).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
      kbSync.unmount()
      document.documentElement.style.removeProperty("--alook-keyboard-progress")
      document.documentElement.style.removeProperty("--alook-keyboard-bottom")
      document.documentElement.style.removeProperty("--alook-kb-layout-progress")
      document.documentElement.style.removeProperty("--alook-kb-visual-progress")
      document.documentElement.style.removeProperty("--alook-kb-translate-y")
      document.documentElement.style.removeProperty("--alook-kb-transition")
      document.documentElement.removeAttribute("data-alook-kb-animating")
      if (originalWebkit) Object.defineProperty(window, "webkit", originalWebkit)
      else Reflect.deleteProperty(window, "webkit")
      if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
      else Reflect.deleteProperty(window, "__TAURI__")
      if (originalWidth) Object.defineProperty(window, "innerWidth", originalWidth)
    }
  })

  it("does not trigger user takeover, cancel smooth scroll, or unpin on ordinary mouse clicks including arrivals between down and up", () => {
    const preference = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const onTakeover = vi.fn()
    let renders = 0
    const h = mount({ onUserTakeover: onTakeover }, false, () => { renders += 1 })
    try {
      expect(scrollFixture.latest.followingTail).toBe(true)
      const btn = document.createElement("button")
      btn.textContent = "React"
      h.root.querySelector<HTMLElement>('[data-msg-id="m13"]')?.append(btn)

      // Mouse click while pinned at rest: zero takeover, zero unpin, zero re-render.
      const rendersBeforeClick = renders
      fireEvent.pointerDown(btn, { pointerId: 11, pointerType: "mouse", clientY: 420 })
      expect(onTakeover).not.toHaveBeenCalled()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(renders).toBe(rendersBeforeClick)

      // Message arrives between mouse pointerdown and pointerup: snaps synchronously without smooth scroll.
      const smoothTargets: number[] = []
      const nativeScrollTo = h.root.scrollTo
      vi.spyOn(h.root, "scrollTo").mockImplementation((options?: ScrollToOptions | number) => {
        if (typeof options === "object" && options.behavior === "smooth") {
          smoothTargets.push(options.top ?? 0)
          return
        }
        return nativeScrollTo.call(h.root, options as ScrollToOptions)
      })
      h.stage({ items: [...h.input.items, message("mid-click-1")] })
      expect(smoothTargets).toHaveLength(0)
      expect(h.root.scrollTop).toBe(h.root.scrollHeight - h.root.clientHeight)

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
    } finally {
      h.view.unmount()
      preference.mockRestore()
    }
  })

  it("ignores touch taps on interactive controls and defers touch takeover until vertical drag on non-control content", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
      const btn = document.createElement("button")
      btn.textContent = "Action"
      const row = h.root.querySelector<HTMLElement>('[data-msg-id="m13"]')!
      row.append(btn)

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
    } finally {
      h.view.unmount()
    }
  })

  it("updates scrollIndicatorStore without re-rendering the scroll owner across belowCount and newDividerVisibility changes", () => {
    const items = Array.from({ length: 30 }, (_, index) => (
      index === 10 ? { ...message(`m${index}`), newDivider: true } : message(`m${index}`)
    ))
    let renders = 0
    const h = mount({ items, newDividerBefore: "m10" }, false, () => { renders += 1 })
    try {
      h.move(1200)
      expect(scrollFixture.latest.followingTail).toBe(false)
      const store = scrollFixture.latest.scrollIndicatorStore
      const initialBelow = store.get().belowCount
      const initialDivider = store.get().newDividerVisibility
      const rendersAfterEnterHistory = renders

      act(() => {
        h.root.scrollTop = 200
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames(4)

      expect(store.get().belowCount).toBeGreaterThan(initialBelow)
      expect(store.get().newDividerVisibility).not.toBe(initialDivider)
      expect(renders).toBe(rendersAfterEnterHistory)

      act(() => {
        h.root.scrollTop = 1800
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames(4)

      expect(store.get().newDividerVisibility).toBe("above")
      expect(renders).toBe(rendersAfterEnterHistory)
    } finally {
      h.view.unmount()
    }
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
    try {
      const footer = h.view.container.querySelector<HTMLElement>('[data-slot="community-conversation-footer"]')!
      expect(observedTargets.some((entry) => entry.target !== document.body && entry.options?.subtree === true)).toBe(false)

      // Mount accessory slot and nested composer subtree inside footer.
      const accessorySlot = document.createElement("div")
      accessorySlot.setAttribute("data-slot", "community-composer-accessory-slot")
      const composerHost = document.createElement("div")
      const composerStack = document.createElement("div")
      const composerBase = document.createElement("div")
      composerBase.setAttribute("data-slot", "community-composer-base")
      const editable = document.createElement("div")
      editable.setAttribute("contenteditable", "true")
      const inlineParagraph = document.createElement("p")
      inlineParagraph.textContent = "hello"
      editable.append(inlineParagraph)
      const nestedToolbar = document.createElement("div")
      composerBase.append(editable, nestedToolbar)
      composerStack.append(composerBase)
      composerHost.append(composerStack)
      footer.append(accessorySlot, composerHost)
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
        accessorySlot.append(typingChip)
        const tooltip = document.createElement("span")
        tooltip.textContent = "Format"
        nestedToolbar.append(tooltip)
        const mark = document.createElement("strong")
        mark.textContent = "!"
        inlineParagraph.append(mark)
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(clientHeightSpy).not.toHaveBeenCalled()
      expect(renders).toBe(rendersBeforeChurn)
      expect(h.root.scrollTop).toBe(scrollTopBefore)

      // Multi-line composer growth shrinks the flex sibling viewport immediately; pre-rAF microtask must compensate before ResizeObserver or rAF runs.
      const beforeHeight = scrollFixture.height
      scrollFixture.height = beforeHeight - 168
      await act(async () => {
        for (let i = 0; i < 8; i += 1) {
          const line = document.createElement("p")
          line.textContent = `line ${i}`
          editable.append(line)
        }
        fireEvent.input(editable)
        await Promise.resolve()
        await Promise.resolve()
      })

      const distanceToEndBeforeRaf = Math.max(0, h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop)
      expect(distanceToEndBeforeRaf).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("cancels an in-flight smooth jump on non-programmatic scroll takeover instead of re-launching scrollTo", () => {
    const preference = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothTargets: number[] = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothTargets.push(options.top ?? this.scrollTop)
        return
      }
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const onTakeover = vi.fn()
    const items = Array.from({ length: 40 }, (_, index) => message(`m${index}`))
    const h = mount({ items, onUserTakeover: onTakeover })
    try {
      const maxScroll = h.root.scrollHeight - h.root.clientHeight
      expect(h.root.scrollTop).toBe(maxScroll)

      smoothTargets.length = 0
      act(() => { scrollFixture.latest.jumpTo("m12", "smooth") })
      expect(smoothTargets).toHaveLength(1)
      const jumpTarget = smoothTargets[0]!
      expect(jumpTarget).toBeLessThan(maxScroll - 200)

      const midFrameTop = Math.round((maxScroll + jumpTarget) / 2)
      act(() => {
        h.root.scrollTop = midFrameTop
        h.root.dispatchEvent(new Event("scroll"))
      })
      expect(onTakeover).not.toHaveBeenCalled()
      expect(smoothTargets).toHaveLength(1)

      act(() => {
        h.root.scrollTop = maxScroll
        h.root.dispatchEvent(new Event("scroll"))
      })
      resize()
      runFrames(4)
      expect(onTakeover).toHaveBeenCalledTimes(1)
      expect(smoothTargets).toHaveLength(1)
      expect(h.root.scrollTop).toBe(maxScroll)
      expect(scrollFixture.latest.followingTail).toBe(true)

      onTakeover.mockClear()
      smoothTargets.length = 0
      act(() => { scrollFixture.latest.jumpTo("m12", "smooth") })
      expect(smoothTargets).toHaveLength(1)
      act(() => {
        h.root.scrollTop = midFrameTop
        h.root.dispatchEvent(new Event("scroll"))
      })
      const midHistoryTop = maxScroll - 200
      act(() => {
        h.root.scrollTop = midHistoryTop
        h.root.dispatchEvent(new Event("scroll"))
      })
      resize()
      runFrames(4)
      expect(onTakeover).toHaveBeenCalledTimes(1)
      expect(smoothTargets).toHaveLength(1)
      expect(h.root.scrollTop).toBe(midHistoryTop)
      expect(scrollFixture.latest.followingTail).toBe(false)

      onTakeover.mockClear()
      smoothTargets.length = 0
      act(() => {
        h.root.scrollTop = maxScroll
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      act(() => { scrollFixture.latest.jumpTo("m20", "smooth") })
      expect(smoothTargets).toHaveLength(1)
      const secondTarget = smoothTargets[0]!
      expect(secondTarget).toBeGreaterThan(200)
      act(() => {
        h.root.scrollTop = 0
        h.root.dispatchEvent(new Event("scroll"))
      })
      resize()
      runFrames(4)
      expect(onTakeover).toHaveBeenCalledTimes(1)
      expect(smoothTargets).toHaveLength(1)
      expect(h.root.scrollTop).toBe(0)
      expect(scrollFixture.latest.followingTail).toBe(false)
    } finally {
      h.view.unmount()
      preference.mockRestore()
    }
  })

  it("keeps pinned-to-bottom across async layout growth, shrink clamps, and WebKit scroll-before-ResizeObserver without false user takeover", () => {
    const onTakeover = vi.fn()
    const h = mount({
      initialScrollReady: true,
      positionDataState: "pending",
      onUserTakeover: onTakeover,
    })
    try {
      const initialMax = h.root.scrollHeight - h.root.clientHeight
      expect(h.root.scrollTop).toBe(initialMax)
      expect(scrollFixture.latest.followingTail).toBe(true)

      // Async preview/image growth increases scrollHeight before ResizeObserver runs,
      // and a queued WebKit scroll event fires while scrollTop is still at the previous bottom.
      scrollFixture.bodyHeights.set("m13", 360)
      act(() => {
        h.root.dispatchEvent(new Event("scroll"))
      })
      const grownMax = h.root.scrollHeight - h.root.clientHeight
      expect(grownMax).toBeGreaterThan(initialMax + 200)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()

      resize()
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()

      // Subsequent async shrink clamps scrollTop downward (delta < -0.5) before ResizeObserver runs.
      scrollFixture.bodyHeights.set("m13", 120)
      const shrunkMax = h.root.scrollHeight - h.root.clientHeight
      expect(shrunkMax).toBeLessThan(grownMax - 150)
      act(() => {
        h.root.scrollTop = shrunkMax
        h.root.dispatchEvent(new Event("scroll"))
      })
      resize()
      expect(h.root.scrollTop).toBe(shrunkMax)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()

      // Non-upward scroll event while stranded away from bottom without user gesture re-pins instead of detaching.
      scrollFixture.bodyHeights.set("m12", 260)
      const secondGrownMax = h.root.scrollHeight - h.root.clientHeight
      expect(secondGrownMax - h.root.scrollTop).toBeGreaterThan(40)
      act(() => {
        h.root.dispatchEvent(new Event("scroll"))
      })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()

      // Reconciled newer messages arriving next must still follow to the newest tail.
      const newerBatch = Array.from({ length: 20 }, (_, index) => message(`new-${index}`))
      h.update({
        items: [...h.input.items, ...newerBatch],
        positionDataState: "ready",
      })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
    }
  })

  it("keeps pinTail instant when onLoadOlder resolves alongside a concurrent messageWindow update and never smooth-scrolls prepended history", async () => {
    const preference = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const smoothCalls: ScrollToOptions[] = []
    const originalScrollTo = HTMLElement.prototype.scrollTo
    vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options?: ScrollToOptions | number) {
      if (typeof options === "object" && options?.behavior === "smooth") {
        smoothCalls.push(options)
        return
      }
      return Reflect.apply(originalScrollTo, this, [options])
    })

    const onTakeover = vi.fn()
    const beforeWindow = { tag: "initial" }
    const olderResultWindow = { tag: "older-fetched" }
    const concurrentLiveWindow = { tag: "older-plus-live" }
    const h = mount({
      messageWindow: beforeWindow,
      onUserTakeover: onTakeover,
    })
    try {
      expect(scrollFixture.latest.followingTail).toBe(true)
      let complete!: (result: MessageRequestResult) => void
      const completed = new Promise<MessageRequestResult>((resolve) => { complete = resolve })
      let receive!: false | ((req: { accepted: true; completed: Promise<MessageRequestResult> }) => void)
      act(() => { receive = scrollFixture.latest.captureOlderPageAnchor(false) })
      expect(receive).toBeTypeOf("function")
      act(() => { if (typeof receive === "function") receive({ accepted: true, completed }) })

      smoothCalls.length = 0
      await act(async () => {
        complete({ status: "success", window: olderResultWindow })
        await completed
      })

      const olderBatch = Array.from({ length: 30 }, (_, index) => message(`older-${index}`))
      h.update({
        items: [...olderBatch, ...h.input.items, message("live-concurrent-1")],
        messageWindow: concurrentLiveWindow,
      })

      expect(smoothCalls).toHaveLength(0)
      expect(scrollFixture.latest.paginationRequestPending).toBe(false)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(onTakeover).not.toHaveBeenCalled()

      // Even outside a tracked pagination receipt, a commit that prepends older rows alongside a tail append
      // must compensate instantaneously rather than smooth-scrolling across the prepended history.
      smoothCalls.length = 0
      h.update({
        items: [message("older-extra-0"), message("older-extra-1"), ...h.input.items, message("live-concurrent-2")],
        messageWindow: { tag: "prepend-and-append" },
      })
      expect(smoothCalls).toHaveLength(0)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(onTakeover).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
      preference.mockRestore()
    }
  })

  it("restores bottom immediately on hidden-to-visible resume during pending state without mistaking WebKit scrollTop=0 reset for user scroll", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
      expect(scrollFixture.latest.readPositionReady).toBe(true)
      expect(scrollFixture.latest.followingTail).toBe(true)

      h.update({ active: false })
      // Simulate WebKit resetting scrollTop to 0 when the hidden container leaves display:none.
      h.root.scrollTop = 0
      h.stage({
        active: true,
        positionDataState: "pending",
      })

      const maxWhilePending = h.root.scrollHeight - h.root.clientHeight
      expect(h.root.scrollTop).toBe(maxWhilePending)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readPositionReady).toBe(false)
      expect(onTakeover).not.toHaveBeenCalled()

      // A delayed WebKit scroll event with scrollTop=0 before dataState becomes ready must not trigger user takeover.
      act(() => {
        h.root.scrollTop = 0
        h.root.dispatchEvent(new Event("scroll"))
      })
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
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(onTakeover).not.toHaveBeenCalled()

      // Genuine user wheel scroll during a subsequent pending resume still takes over immediately.
      h.update({ active: false })
      h.root.scrollTop = 0
      h.stage({ active: true, positionDataState: "pending" })
      fireEvent.wheel(h.root, { deltaY: -80 })
      runFrames()
      expect(onTakeover).toHaveBeenCalledTimes(1)
      expect(scrollFixture.latest.followingTail).toBe(false)
    } finally {
      h.view.unmount()
    }
  })

  it("transitions explicit positioning beyond CONVERSATION_TAIL_SPACE_PX (41px, including subpixel steps) into reading-history so subsequent composer shrink clamps without preserving 41px tail gap", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
      const baseHeight = scrollFixture.height
      // Establish 40px tail-zone position first, then step by a subpixel increment to 41px (> CONVERSATION_TAIL_SPACE_PX).
      const initialMax = h.root.scrollHeight - h.root.clientHeight
      act(() => {
        h.root.scrollTop = initialMax - 40
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)

      act(() => {
        h.root.scrollTop = initialMax - 40.6
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(onTakeover).toHaveBeenCalledTimes(1)

      // Reset back to pinned 40px, then verify direct 40 -> 41px positioning followed by composer shrink (viewport growth).
      act(() => {
        h.root.scrollTop = initialMax
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
      onTakeover.mockClear()

      act(() => {
        h.root.scrollTop = initialMax - 40
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)

      act(() => {
        h.root.scrollTop = initialMax - 41
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(onTakeover).toHaveBeenCalledTimes(1)

      const beforeShrinkTop = h.root.scrollTop
      scrollFixture.height = baseHeight + 140
      resize()
      const expectedTop = Math.min(beforeShrinkTop, Math.max(0, h.root.scrollHeight - h.root.clientHeight))
      expect(Math.abs(h.root.scrollTop - expectedTop)).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(false)

      // Downward jump from history to 41px (belowCount === 0) followed by an async delta=0 scroll event
      // must re-enter reading-history so a subsequent composer shrink clamps without preserving a 41px tail gap.
      scrollFixture.height = baseHeight
      resize()
      const restoredMax = h.root.scrollHeight - h.root.clientHeight
      h.move(restoredMax - 168)
      expect(scrollFixture.latest.followingTail).toBe(false)
      act(() => {
        h.root.scrollTop = restoredMax - 41
        h.root.dispatchEvent(new Event("scroll"))
      })
      act(() => {
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(false)

      const beforeSecondShrinkTop = h.root.scrollTop
      scrollFixture.height = baseHeight + 140
      resize()
      const expectedSecondTop = Math.min(beforeSecondShrinkTop, Math.max(0, h.root.scrollHeight - h.root.clientHeight))
      expect(Math.abs(h.root.scrollTop - expectedSecondTop)).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("keeps requestNewPosition detached on upward scroll near tail and re-attaches on explicit downward scroll to physical bottom", async () => {
    scrollFixture.height = 300
    const rows = Array.from({ length: 23 }, (_, i) => ({ ...message(`m${i}`), newDivider: i === 18 }))
    const h = mount({ items: rows, newDividerBefore: "m18" })
    try {
      let req!: NewPositionRequest
      act(() => { req = scrollFixture.latest.requestNewPosition("m18") })
      resize()
      if (req.accepted) await expect(req.completed).resolves.toBe("success")

      // Passive viewport growth clamps near bottom but stays detached in new-boundary.
      scrollFixture.height = 800
      resize()
      const max = h.root.scrollHeight - h.root.clientHeight
      act(() => {
        h.root.scrollTop = max - 20
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(false)
      const detachedTop = h.root.scrollTop
      h.update({ items: [...rows, message("peer-while-new")] })
      expect(h.root.scrollTop).toBe(detachedTop)

      // Explicit downward scroll to physical bottom (dist <= 2) clears new-boundary and re-attaches.
      const nextMax = h.root.scrollHeight - h.root.clientHeight
      act(() => {
        h.root.scrollTop = nextMax - 1
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)

      h.update({ items: [...h.input.items, message("peer-after-reattach")] })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("snaps tall live appends synchronously with zero belowCount flicker and tolerates HiDPI fractional scrollTop", () => {
    const onTakeover = vi.fn()
    const observedBelow: number[] = []
    const h = mount({ onUserTakeover: onTakeover }, false, () => {
      observedBelow.push(scrollFixture.latest.belowCount)
    })
    try {
      observedBelow.length = 0
      scrollFixture.bodyHeights.set("tall-live-append", 420)
      h.update({ items: [...h.input.items, message("tall-live-append")] })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBe(0)
      expect(scrollFixture.latest.readingTail).toBe(true)
      expect(observedBelow.every((c) => c === 0)).toBe(true)

      // Simulated HiDPI fractional rounding offset on programmatic write scroll event.
      const max = h.root.scrollHeight - h.root.clientHeight
      act(() => {
        h.root.scrollTop = max - 1.25
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
    }
  })

  it("never unpins on downward inputs at bottom during pending state, first rAF, or touch+pointer overlap", () => {
    const onTakeover = vi.fn()
    const h = mount({ positionDataState: "pending", onUserTakeover: onTakeover }, false, undefined, undefined, 0)
    try {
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
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("ignores trackpad jitter, scrollable child wheel, interactive ArrowUp, and short non-overflowing lists", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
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
      h.root.append(input, listbox)
      fireEvent.keyDown(input, { key: "ArrowUp" })
      fireEvent.keyDown(listbox, { key: "ArrowUp" })
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(onTakeover).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
    }

    // 4. Short non-overflowing conversation
    const shortTakeover = vi.fn()
    const short = mount({ items: [message("s1"), message("s2")], onUserTakeover: shortTakeover })
    try {
      expect(short.root.scrollHeight).toBe(short.root.clientHeight)
      fireEvent.wheel(short.root, { deltaY: -60 })
      fireEvent.keyDown(short.root, { key: "ArrowUp" })
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(shortTakeover).not.toHaveBeenCalled()
    } finally {
      short.view.unmount()
    }
  })

  it("stays pinned at maxScroll across multi-line local submit with simultaneous footer shrink", () => {
    const h = mount()
    try {
      const baseHeight = scrollFixture.height
      scrollFixture.height = baseHeight - 120
      resize()
      expect(scrollFixture.latest.followingTail).toBe(true)

      // Submit message while composer simultaneously shrinks back (+120px viewport growth).
      scrollFixture.height = baseHeight
      h.update({ items: [...h.input.items, message("multi-line-sent", 140)], localSubmitVersion: 1 })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.belowCount).toBe(0)
    } finally {
      h.view.unmount()
    }
  })

  it("snaps to maxScroll on tail height growth, streaming edit, and pending-to-ready transitions while following", () => {
    const h = mount({ positionDataState: "pending" })
    try {
      expect(scrollFixture.latest.followingTail).toBe(true)
      // Simulate streaming growth + pending->ready transition.
      scrollFixture.bodyHeights.set("m13", 320)
      h.update({ positionDataState: "ready" })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)

      // Subsequent reaction wrap / streaming edit growth without changing message list identity.
      scrollFixture.bodyHeights.set("m13", 480)
      resize()
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
    } finally {
      h.view.unmount()
    }
  })

  it("settles smooth scrollToBottom via scrollend and timeout fallback when browser stops short", () => {
    const preference = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList)
    const h = mount()
    try {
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
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)

      // 2. Settles via timeout fallback if scrollend never fires.
      h.move(200)
      act(() => { scrollFixture.latest.scrollToBottom() })
      expect(scrollFixture.latest.followingTail).toBe(false)
      act(() => { vi.advanceTimersByTime(700) })
      runFrames(4)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
      preference.mockRestore()
    }
  })

  it("ignores messages and stray scroll events while hidden and restores tail cleanly on return", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
      expect(scrollFixture.latest.readPositionReady).toBe(true)
      expect(scrollFixture.latest.followingTail).toBe(true)

      h.update({ active: false })
      expect(scrollFixture.latest.readPositionReady).toBe(false)

      // Stray onScroll and incoming messages while hidden must not detach or poison state.
      act(() => {
        h.root.scrollTop = 100
        h.root.dispatchEvent(new Event("scroll"))
      })
      h.update({ items: [...h.input.items, message("hidden-1"), message("hidden-2")] })
      expect(onTakeover).not.toHaveBeenCalled()

      // Returning to tab restores tail cleanly and re-enables readPositionReady.
      h.update({ active: true })
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readPositionReady).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(onTakeover).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
    }
  })

  it("settles scrollToMessageId landing at physical bottom directly into following", () => {
    const onPositioned = vi.fn()
    const rows = Array.from({ length: 20 }, (_, i) => message(`m${i}`))
    const h = mount({
      items: rows,
      initialPositionMessageId: "m0",
      onScrollTargetPositioned: onPositioned,
    })
    try {
      expect(scrollFixture.latest.followingTail).toBe(false)
      h.update({ scrollToMessageId: "m19" })
      expect(onPositioned).toHaveBeenCalledWith("m19")
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(2)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)

      // Subsequent peer message auto-follows.
      h.update({ items: [...rows, message("m20")], scrollToMessageId: null })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("preserves follow across iOS rubber-band rebound, re-attaches after touch/pointer overscroll rebound at bottom, and re-attaches on 120Hz 0.25px steps", () => {
    const onTakeover = vi.fn()
    const h = mount({ onUserTakeover: onTakeover })
    try {
      const max = h.root.scrollHeight - h.root.clientHeight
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
      act(() => {
        h.root.scrollTop = max + 20
        h.root.dispatchEvent(new Event("scroll"))
      })
      // iOS rubber-band rebounds from max + 20 back to max (delta = -20, dist = 0) before touch release.
      act(() => {
        h.root.scrollTop = max
        h.root.dispatchEvent(new Event("scroll"))
      })
      fireEvent.touchEnd(h.root, { touches: [] })
      fireEvent.pointerUp(document, { pointerId: 41, pointerType: "touch", clientY: 200 })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)

      // Detach to history, then step down across the 40px boundary in 120Hz 0.25px increments.
      h.move(max - 41)
      expect(scrollFixture.latest.followingTail).toBe(false)
      for (let step = 1; step <= 8; step += 1) {
        act(() => {
          h.root.scrollTop = max - 41 + step * 0.25
          h.root.dispatchEvent(new Event("scroll"))
        })
      }
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
    } finally {
      h.view.unmount()
    }
  })

  it("snaps overlay-gpu keyboard settle to maxScroll even when a >40px message arrived mid-animation", async () => {
    const originalWebkit = Object.getOwnPropertyDescriptor(window, "webkit")
    const originalTauri = Object.getOwnPropertyDescriptor(window, "__TAURI__")
    const originalWidth = Object.getOwnPropertyDescriptor(window, "innerWidth")
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 })
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: {
        messageHandlers: {
          alookKeyboard: {
            postMessage: async () => ({
              mode: "overlay-gpu",
              targetInset: 0,
              viewportWidth: 400,
              durationMs: 0,
              easing: "cubic-bezier(0.32, 0.72, 0, 1)",
              phase: "settled",
              sequence: 0,
            }),
          },
        },
      },
    })
    const kbSync = render(createElement(NativeKeyboardSync))
    const h = mount()
    try {
      await act(async () => { await Promise.resolve() })
      expect(scrollFixture.latest.followingTail).toBe(true)
      const baseHeight = scrollFixture.height

      // Keyboard shrinks viewport AND a >40px message arrives before settle fires.
      scrollFixture.height = baseHeight - 200
      scrollFixture.bodyHeights.set("mid-kb-tall", 180)
      h.stage({ items: [...h.input.items, message("mid-kb-tall")] })
      act(() => {
        window.dispatchEvent(new CustomEvent("alook:keyboard-change", {
          detail: {
            mode: "overlay-gpu",
            targetInset: 200,
            viewportWidth: 400,
            durationMs: 0,
            easing: "cubic-bezier(0.32, 0.72, 0, 1)",
            phase: "settled",
            sequence: 1,
          },
        }))
      })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
      expect(scrollFixture.latest.followingTail).toBe(true)
    } finally {
      h.view.unmount()
      kbSync.unmount()
      document.documentElement.style.removeProperty("--alook-keyboard-progress")
      document.documentElement.style.removeProperty("--alook-keyboard-bottom")
      document.documentElement.style.removeProperty("--alook-kb-layout-progress")
      document.documentElement.style.removeProperty("--alook-kb-visual-progress")
      document.documentElement.style.removeProperty("--alook-kb-translate-y")
      document.documentElement.style.removeProperty("--alook-kb-transition")
      document.documentElement.removeAttribute("data-alook-kb-animating")
      if (originalWebkit) Object.defineProperty(window, "webkit", originalWebkit)
      else Reflect.deleteProperty(window, "webkit")
      if (originalTauri) Object.defineProperty(window, "__TAURI__", originalTauri)
      else Reflect.deleteProperty(window, "__TAURI__")
      if (originalWidth) Object.defineProperty(window, "innerWidth", originalWidth)
    }
  })

  it("re-attaches cleanly when loading a newer page down to live tail (hasMoreNewer true -> false)", async () => {
    const beforeWindow = { tag: "older-page" }
    const liveWindow = { tag: "live-page" }
    const h = mount({ hasMoreNewer: true, messageWindow: beforeWindow })
    try {
      h.move(200)
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(scrollFixture.latest.jumpToPresentVisible).toBe(true)

      let complete!: (result: MessageRequestResult) => void
      const completed = new Promise<MessageRequestResult>((resolve) => { complete = resolve })
      let receive!: false | ((req: { accepted: true; completed: Promise<MessageRequestResult> }) => void)
      act(() => { receive = scrollFixture.latest.captureNewerPageAnchor() })
      expect(receive).toBeTypeOf("function")
      act(() => { if (typeof receive === "function") receive({ accepted: true, completed }) })

      await act(async () => { complete({ status: "success", window: liveWindow }); await completed })
      h.update({
        hasMoreNewer: false,
        messageWindow: liveWindow,
        items: [...h.input.items, message("newer-1"), message("newer-2")],
      })
      expect(scrollFixture.latest.paginationRequestPending).toBe(false)
      expect(scrollFixture.latest.jumpToPresentVisible).toBe(false)

      // Scrolling down into the live tail re-attaches smoothly into following.
      const max = h.root.scrollHeight - h.root.clientHeight
      act(() => {
        h.root.scrollTop = max
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(scrollFixture.latest.readingTail).toBe(true)

      h.update({ items: [...h.input.items, message("live-after-newer-page")] })
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("coalesces burst scroll bookkeeping into one rAF and skips anchor capture on detached wheel events", () => {
    const onReadingMessage = vi.fn()
    const h = mount({ onReadingMessage })
    try {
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
    } finally {
      h.view.unmount()
    }
  })

  it("detaches instead of snapping back when scrollHeight changes or ResizeObserver fires during an upward scroll in following mode", () => {
    const h = mount()
    try {
      expect(scrollFixture.latest.followingTail).toBe(true)
      const bottomBeforeGrowth = h.root.scrollHeight - h.root.clientHeight
      expect(Math.abs(h.root.scrollTop - bottomBeforeGrowth)).toBeLessThanOrEqual(1)

      scrollFixture.bodyHeights.set("m12", 260)
      resize()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)

      scrollFixture.bodyHeights.set("m12", 100)
      act(() => {
        h.root.scrollTop = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
        h.root.dispatchEvent(new Event("scroll"))
      })
      resize()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)

      scrollFixture.bodyHeights.set("m0", 240)
      act(() => {
        h.root.scrollTop = 0
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(h.root.scrollTop).toBe(0)

      act(() => {
        h.root.scrollTo({ top: h.root.scrollHeight })
      })
      resize()
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)

      scrollFixture.bodyHeights.set("m1", 260)
      h.root.scrollTop = 0
      resizeMeasureBeforeScroll(0)
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(h.root.scrollTop).toBe(0)

      act(() => {
        h.root.scrollTo({ top: h.root.scrollHeight })
      })
      resize()
      expect(scrollFixture.latest.followingTail).toBe(true)

      h.root.scrollTop = 0
      act(() => {
        scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged()
      })
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(h.root.scrollTop).toBe(0)
    } finally {
      h.view.unmount()
    }
  })

  it("coalesces geometry reads inside onScroll to a single readGeometry pass", () => {
    const h = mount()
    try {
      h.move(200)
      let scrollHeightReads = 0
      const desc = Object.getOwnPropertyDescriptor(h.root, "scrollHeight")
      Object.defineProperty(h.root, "scrollHeight", {
        configurable: true,
        get() {
          scrollHeightReads += 1
          return desc?.get ? desc.get.call(h.root) : 0
        },
      })
      act(() => {
        h.root.scrollTop = 160
        h.root.dispatchEvent(new Event("scroll"))
      })
      // Previously onScroll + snapshotGeometry + reconcileScroll read scrollHeight multiple times.
      expect(scrollHeightReads).toBe(1)
    } finally {
      h.view.unmount()
    }
  })

  it("defers notifyTotalSizeChanged({ defer: true }) to rAF without synchronous layout reads and still pins to tail", () => {
    const h = mount()
    try {
      expect(scrollFixture.latest.followingTail).toBe(true)
      const tailBefore = h.root.scrollTop
      scrollFixture.bodyHeights.set("m15", 220)

      let syncReads = 0
      const desc = Object.getOwnPropertyDescriptor(h.root, "scrollHeight")
      Object.defineProperty(h.root, "scrollHeight", {
        configurable: true,
        get() {
          syncReads += 1
          return desc?.get ? desc.get.call(h.root) : 0
        },
      })

      act(() => {
        scrollFixture.latest.scrollBridgeControl.notifyTotalSizeChanged({ defer: true })
      })
      expect(syncReads).toBe(0)
      expect(h.root.scrollTop).toBe(tailBefore)

      runFrames()
      expect(syncReads).toBeGreaterThan(0)
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollHeight - h.root.clientHeight - h.root.scrollTop).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })

  it("reports automatic reading range from cached geometry and virtualizer bridge without DOM reads", () => {
    const ranges: Array<{ topId: string; bottomId: string }> = []
    const items = Array.from({ length: 12 }, (_, i) => message(`m${i}`))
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
    const h = mount({
      items,
      hasMoreOlder: false,
      virtualizerBridge: bridge,
      onReadingRange: (topId, bottomId) => {
        ranges.push({ topId, bottomId: bottomId ?? "" })
      },
    })
    try {
      expect(ranges).toHaveLength(1)
      expect(ranges[0]?.bottomId).toBe("m11")
      expect(findLastIndexAbove).toHaveBeenCalled()
      // Automatic bridge reading range uses cached lastGeometry instead of querying
      // bridge.getListTopOffset() / root.clientHeight / root.scrollTop.
      expect(getListTopOffset).not.toHaveBeenCalled()
    } finally {
      h.view.unmount()
    }
  })

  it.each([
    { name: "net positive shDelta (+3600 append, -3400 top eviction, drift*shDelta < 0)", appendCount: 18, evictCount: 17 },
    { name: "zero shDelta (+3400 append, -3400 top eviction)", appendCount: 17, evictCount: 17 },
  ])("anchors active touch drag during simultaneous append + top eviction: $name", ({ appendCount, evictCount }) => {
    const initialItems = Array.from({ length: 40 }, (_, i) => message(`m${i + 1}`))
    for (const item of initialItems) scrollFixture.bodyHeights.set(item.m.id, 184)
    const h = mount({ items: initialItems, hasMoreNewer: true })
    try {
      // Scroll into the lower half of the window so top eviction removes rows strictly above anchor.
      h.move(5000)
      expect(scrollFixture.latest.followingTail).toBe(false)
      const visible = Array.from(h.root.querySelectorAll<HTMLElement>("[data-msg-id]"))
        .find((el) => el.getBoundingClientRect().bottom > 1)!
      const anchorId = visible.dataset.msgId!
      const beforeTop = bodyTop(h.root, anchorId)
      const beforeScrollTop = h.root.scrollTop

      // Start an active touch drag downward.
      fireEvent.touchStart(h.root, { touches: [{ clientY: 320 }] })
      fireEvent.touchMove(h.root, { touches: [{ clientY: 300 }] })

      const appended = Array.from({ length: appendCount }, (_, i) => message(`new-${i + 1}`))
      for (const item of appended) scrollFixture.bodyHeights.set(item.m.id, 184)
      const nextItems = [...initialItems.slice(evictCount), ...appended]
      h.update({ items: nextItems, hasMoreNewer: true })

      expect(h.root.scrollTop).toBeLessThan(beforeScrollTop - 2500)
      expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)
      fireEvent.touchEnd(h.root, { touches: [] })
    } finally {
      h.view.unmount()
    }
  })

  it.each([
    { name: "net positive shDelta (+3600 prepend, -3400 bottom eviction, |drift| > |shDelta|)", prependCount: 18, evictCount: 17 },
    { name: "net negative shDelta (+3400 prepend, -3600 bottom eviction, drift*shDelta < 0)", prependCount: 17, evictCount: 18 },
  ])("anchors active touch drag during simultaneous prepend + bottom eviction: $name", ({ prependCount, evictCount }) => {
    const initialItems = Array.from({ length: 40 }, (_, i) => message(`m${i + 1}`))
    for (const item of initialItems) scrollFixture.bodyHeights.set(item.m.id, 184)
    const h = mount({ items: initialItems, hasMoreOlder: true })
    try {
      h.move(800)
      expect(scrollFixture.latest.followingTail).toBe(false)
      const visible = Array.from(h.root.querySelectorAll<HTMLElement>("[data-msg-id]"))
        .find((el) => el.getBoundingClientRect().bottom > 1)!
      const anchorId = visible.dataset.msgId!
      const beforeTop = bodyTop(h.root, anchorId)
      const beforeScrollTop = h.root.scrollTop

      // Start an active touch drag upward.
      fireEvent.touchStart(h.root, { touches: [{ clientY: 300 }] })
      fireEvent.touchMove(h.root, { touches: [{ clientY: 320 }] })

      const prepended = Array.from({ length: prependCount }, (_, i) => message(`old-${i + 1}`))
      for (const item of prepended) scrollFixture.bodyHeights.set(item.m.id, 184)
      const nextItems = [...prepended, ...initialItems.slice(0, initialItems.length - evictCount)]
      h.update({ items: nextItems, hasMoreOlder: true })

      expect(h.root.scrollTop).toBeGreaterThan(beforeScrollTop + 2500)
      expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)
      fireEvent.touchEnd(h.root, { touches: [] })
    } finally {
      h.view.unmount()
    }
  })

  it("does not double-count browser scrollTop auto-clamping when shorter append + taller top eviction shrinks maxScroll during active touch drag", () => {
    const initialItems = Array.from({ length: 40 }, (_, i) => message(`m${i + 1}`))
    for (const item of initialItems) scrollFixture.bodyHeights.set(item.m.id, 184)
    const h = mount({ items: initialItems, hasMoreNewer: true })
    try {
      // Position near the bottom of the 40-row window so shrinking scrollHeight forces a browser scrollTop auto-clamp.
      const startTop = h.root.scrollHeight - h.root.clientHeight - 100
      h.move(startTop)
      expect(scrollFixture.latest.followingTail).toBe(false)
      const visible = Array.from(h.root.querySelectorAll<HTMLElement>("[data-msg-id]"))
        .find((el) => el.getBoundingClientRect().bottom > 1)!
      const anchorId = visible.dataset.msgId!
      const beforeTop = bodyTop(h.root, anchorId)

      fireEvent.touchStart(h.root, { touches: [{ clientY: 320 }] })
      fireEvent.touchMove(h.root, { touches: [{ clientY: 300 }] })

      // Evict 17 taller rows from top while appending only 8 rows at bottom, shrinking scrollHeight by ~1800px.
      const appended = Array.from({ length: 8 }, (_, i) => message(`short-new-${i + 1}`))
      for (const item of appended) scrollFixture.bodyHeights.set(item.m.id, 184)
      const nextItems = [...initialItems.slice(17), ...appended]

      // Simulate real browser behavior: clamp scrollTop to the shrunk maxScroll before layout effect reconciliation.
      const protoScrollTopDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")
      let backingScrollTop = h.root.scrollTop
      Object.defineProperty(h.root, "scrollTop", {
        configurable: true,
        get() {
          const max = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
          if (backingScrollTop > max) {
            backingScrollTop = max
            protoScrollTopDesc?.set?.call(h.root, backingScrollTop)
          }
          return backingScrollTop
        },
        set(value: number) {
          const max = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
          backingScrollTop = Math.max(0, Math.min(value, max))
          protoScrollTopDesc?.set?.call(h.root, backingScrollTop)
        },
      })

      h.update({ items: nextItems, hasMoreNewer: true })

      expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)
      fireEvent.touchEnd(h.root, { touches: [] })
    } finally {
      h.view.unmount()
    }
  })

  it("keeps anchor pinned during active touch drag when commit clamps scrollTop and row measurement grows maxScroll before layout effect", () => {
    const initialItems = Array.from({ length: 40 }, (_, i) => message(`m${i + 1}`))
    for (const item of initialItems) scrollFixture.bodyHeights.set(item.m.id, 184)
    const h = mount({ items: initialItems, hasMoreNewer: true })
    try {
      const startTop = h.root.scrollHeight - h.root.clientHeight - 100
      h.move(startTop)
      expect(scrollFixture.latest.followingTail).toBe(false)
      const visible = Array.from(h.root.querySelectorAll<HTMLElement>("[data-msg-id]"))
        .find((el) => el.getBoundingClientRect().bottom > 1)!
      const anchorId = visible.dataset.msgId!
      const beforeTop = bodyTop(h.root, anchorId)

      fireEvent.touchStart(h.root, { touches: [{ clientY: 320 }] })
      fireEvent.touchMove(h.root, { touches: [{ clientY: 300 }] })

      // Simulate commit shrinking maxScroll enough to clamp scrollTop, then row measurement
      // growing maxScroll by +84px before useLayoutEffect reconciles.
      const appended = Array.from({ length: 8 }, (_, i) => message(`grow-new-${i + 1}`))
      for (const item of appended) scrollFixture.bodyHeights.set(item.m.id, 184)
      const nextItems = [...initialItems.slice(17), ...appended]

      const protoScrollTopDesc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")
      let backingScrollTop = h.root.scrollTop
      let clampedOnce = false
      Object.defineProperty(h.root, "scrollTop", {
        configurable: true,
        get() {
          const max = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
          if (!clampedOnce && backingScrollTop > max) {
            clampedOnce = true
            backingScrollTop = Math.max(0, max - 84)
            protoScrollTopDesc?.set?.call(h.root, backingScrollTop)
          }
          return backingScrollTop
        },
        set(value: number) {
          const max = Math.max(0, h.root.scrollHeight - h.root.clientHeight)
          backingScrollTop = Math.max(0, Math.min(value, max))
          protoScrollTopDesc?.set?.call(h.root, backingScrollTop)
        },
      })

      h.update({ items: nextItems, hasMoreNewer: true })

      expect(clampedOnce).toBe(true)
      expect(Math.abs(bodyTop(h.root, anchorId) - beforeTop)).toBeLessThanOrEqual(1)
      fireEvent.touchEnd(h.root, { touches: [] })
    } finally {
      h.view.unmount()
    }
  })

  it("does not snap scrollTop back to bottom when detach syncLayout runs before onScroll after first wheel or flick away from tail, while preserving hidden-resume anchor restore", () => {
    const h = mount()
    try {
      const max = h.root.scrollHeight - h.root.clientHeight
      expect(scrollFixture.latest.followingTail).toBe(true)
      expect(h.root.scrollTop).toBe(max)

      act(() => {
        h.root.dispatchEvent(new WheelEvent("wheel", { deltaY: -48, bubbles: true }))
        h.root.scrollTop = max - 48
      })
      expect(scrollFixture.latest.followingTail).toBe(false)
      expect(h.root.scrollTop).toBe(max - 48)

      act(() => {
        h.root.scrollTop = max
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(true)

      act(() => {
        h.root.dispatchEvent(Object.assign(new Event("touchstart", { bubbles: true }), { touches: [{ clientY: 200 }] }))
        h.root.dispatchEvent(Object.assign(new Event("touchmove", { bubbles: true }), { touches: [{ clientY: 236 }] }))
        h.root.dispatchEvent(Object.assign(new Event("touchend", { bubbles: true }), { touches: [] }))
        h.root.scrollTop = max - 36
      })
      expect(h.root.scrollTop).toBe(max - 36)

      act(() => {
        h.root.scrollTop = max - 80
        h.root.dispatchEvent(new Event("scroll"))
      })
      runFrames()
      expect(scrollFixture.latest.followingTail).toBe(false)
      const detachedTop = h.root.scrollTop
      h.update({ active: false })
      h.root.scrollTop = 0
      h.update({ active: true })
      expect(Math.abs(h.root.scrollTop - detachedTop)).toBeLessThanOrEqual(1)
    } finally {
      h.view.unmount()
    }
  })
})
