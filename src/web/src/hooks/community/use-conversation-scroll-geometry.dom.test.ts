import { describe, expect, it, vi } from "vitest"
import { computeBelowCount, type FlatItem } from "@/lib/community/messages/message-list-items"
import {
  captureVisibleAnchor,
  clampScrollTop,
  computeLoadedBelowCount,
  computeNewDividerVisibility,
  computeTargetScrollTop,
  distanceFromEnd,
  isInteractiveScrollTarget,
  messageContentBounds,
} from "./use-conversation-scroll-geometry"

function makeMessageItem(id: string, seq: number): FlatItem {
  return {
    kind: "message",
    key: `msg:${id}`,
    m: {
      id,
      seq,
      type: "chat",
      authorName: "Alice",
      content: `Message ${id}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      grouped: false,
    },
  }
}

function mockRect(el: HTMLElement, rect: { top: number; bottom: number; left?: number; right?: number }) {
  const left = rect.left ?? 0
  const right = rect.right ?? 400
  const height = rect.bottom - rect.top
  const width = right - left
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      top: rect.top,
      bottom: rect.bottom,
      left,
      right,
      width,
      height,
      x: left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  })
}

function makeScrollRoot({
  clientHeight = 300,
  clientWidth = 400,
  scrollHeight = 900,
  scrollTop = 200,
}: {
  clientHeight?: number
  clientWidth?: number
  scrollHeight?: number
  scrollTop?: number
} = {}) {
  const root = document.createElement("div")
  Object.defineProperty(root, "clientHeight", { configurable: true, value: clientHeight })
  Object.defineProperty(root, "clientWidth", { configurable: true, value: clientWidth })
  Object.defineProperty(root, "scrollHeight", { configurable: true, value: scrollHeight })
  Object.defineProperty(root, "scrollTop", { configurable: true, writable: true, value: scrollTop })
  mockRect(root, { top: 0, bottom: clientHeight, left: 0, right: clientWidth })
  return root
}

function appendIndexedRow(rows: HTMLElement, index: number, id: string, top: number, bottom: number) {
  const wrapper = document.createElement("div")
  wrapper.dataset.index = String(index)
  mockRect(wrapper, { top, bottom })
  const row = document.createElement("div")
  row.dataset.messageRowKey = `msg:${id}`
  const body = document.createElement("div")
  body.dataset.msgId = id
  mockRect(body, { top, bottom })
  Object.defineProperty(body, "scrollHeight", { configurable: true, value: bottom - top })
  row.appendChild(body)
  wrapper.appendChild(row)
  rows.appendChild(wrapper)
  return { wrapper, row, body }
}

describe("use-conversation-scroll-geometry", () => {
  it("clamps scrollTop and computes distanceFromEnd within bounds", () => {
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 900, scrollTop: 550 })
    expect(clampScrollTop(root, -40)).toBe(0)
    expect(clampScrollTop(root, 250)).toBe(250)
    expect(clampScrollTop(root, 900)).toBe(600)
    expect(distanceFromEnd(root)).toBe(50)
  })

  it("identifies interactive scroll targets accurately", () => {
    const container = document.createElement("div")
    const button = document.createElement("button")
    const span = document.createElement("span")
    button.appendChild(span)
    const plain = document.createElement("p")
    container.append(button, plain)

    expect(isInteractiveScrollTarget(span)).toBe(true)
    expect(isInteractiveScrollTarget(plain)).toBe(false)
    expect(isInteractiveScrollTarget(null)).toBe(false)
  })

  it("computes loaded below count and captures the first visible anchor from indexed rows", () => {
    const items: FlatItem[] = [
      makeMessageItem("m1", 1),
      makeMessageItem("m2", 2),
      makeMessageItem("m3", 3),
      makeMessageItem("m4", 4),
    ]
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 900, scrollTop: 200 })
    const content = document.createElement("div")
    const rows = document.createElement("div")
    rows.setAttribute("data-message-rows", "")
    content.appendChild(rows)
    root.appendChild(content)

    appendIndexedRow(rows, 0, "m1", -120, -20)
    appendIndexedRow(rows, 1, "m2", 10, 110)
    appendIndexedRow(rows, 2, "m3", 120, 220)
    appendIndexedRow(rows, 3, "m4", 320, 420)

    expect(computeLoadedBelowCount(items, root, 0)).toBe(1)
    expect(captureVisibleAnchor(root, items, 0)).toEqual({
      anchorId: "m2",
      anchorKey: "msg:m2",
      viewportOffset: 10,
      firstMessageKey: "msg:m1",
    })
  })

  it("computes target scroll offsets for present, start, and center alignments", () => {
    const root = makeScrollRoot({ clientHeight: 300, scrollHeight: 1000, scrollTop: 100 })
    const content = document.createElement("div")
    const rows = document.createElement("div")
    rows.setAttribute("data-message-rows", "")
    content.appendChild(rows)
    root.appendChild(content)

    const { body } = appendIndexedRow(rows, 0, "m2", 250, 310)

    expect(computeTargetScrollTop(root, "present", null, "end", 0)).toEqual({
      top: 700,
      targetEl: null,
      estimated: false,
    })
    expect(computeTargetScrollTop(root, "message", "m2", "start", 0)).toEqual({
      top: 350,
      targetEl: body,
      estimated: false,
    })
    expect(computeTargetScrollTop(root, "message", "m2", "center", 40)).toEqual({
      top: 250,
      targetEl: body,
      estimated: false,
    })
  })

  it("classifies new-divider visibility from DOM rect and falls back to sequence range", () => {
    const items: FlatItem[] = [
      makeMessageItem("m10", 10),
      makeMessageItem("m11", 11),
    ]
    const root = makeScrollRoot({ clientHeight: 300, clientWidth: 400, scrollHeight: 900, scrollTop: 100 })
    const dividerWrapper = document.createElement("div")
    dividerWrapper.dataset.messageDividerFor = "m11"
    const divider = document.createElement("div")
    divider.setAttribute("data-new-divider", "")
    mockRect(divider, { top: 40, bottom: 60, left: 0, right: 400 })
    dividerWrapper.appendChild(divider)
    root.appendChild(dividerWrapper)

    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m11",
      newDividerSeq: 11,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("visible")

    mockRect(divider, { top: -40, bottom: -10, left: 0, right: 400 })
    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m11",
      newDividerSeq: 11,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("above")

    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m2",
      newDividerSeq: 2,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("above")

    expect(computeNewDividerVisibility(root, {
      items,
      newDividerBefore: "m20",
      newDividerSeq: 20,
      visible: true,
      dataState: "ready",
      viewportInsetEnd: 0,
    })).toBe("below")
  })

  it("computes messageContentBounds from a single rect read without getComputedStyle and counts messages below without slicing", () => {
    const el = document.createElement("div")
    const rectSpy = vi.fn(() => ({
      top: 40,
      bottom: 120,
      left: 0,
      right: 300,
      width: 300,
      height: 80,
      x: 0,
      y: 40,
      toJSON: () => ({}),
    }) as DOMRect)
    Object.defineProperty(el, "getBoundingClientRect", { configurable: true, value: rectSpy })
    const styleSpy = vi.spyOn(window, "getComputedStyle")

    expect(messageContentBounds(el)).toEqual({ top: 40, bottom: 120, height: 80 })
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(styleSpy).not.toHaveBeenCalled()
    styleSpy.mockRestore()

    const items: FlatItem[] = [
      makeMessageItem("m1", 1),
      { kind: "divider", key: "div:1", messageId: "m2", dateLabel: "Today" },
      makeMessageItem("m2", 2),
      makeMessageItem("m3", 3),
      { kind: "trailing", key: "rail:trailing" },
    ]
    expect(computeBelowCount(items, -1)).toBe(3)
    expect(computeBelowCount(items, 0)).toBe(2)
    expect(computeBelowCount(items, 2)).toBe(1)
    expect(computeBelowCount(items, 3)).toBe(0)
  })
})
