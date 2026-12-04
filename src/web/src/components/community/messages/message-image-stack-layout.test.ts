import { describe, expect, it } from "vitest"
import type { Attachment } from "@/lib/community/models/message"
import {
  clampStackAspectRatio,
  clampStackDragX,
  computeDragCardTransform,
  computeFanCardTransform,
  computeStackBottomOverhang,
  computeStackFanStepPx,
  getVisibleStackSlots,
  groupVisibleAttachments,
  IMAGE_STACK_REST_TRANSFORMS,
  normalizeStackActiveIndex,
} from "./message-image-stack-layout"

function makeImage(n: number, width = 800, height = 600): Extract<Attachment, { kind: "image" }> {
  return {
    kind: "image",
    name: `photo-${n}.webp`,
    url: `https://example.test/photo-${n}.webp`,
    width,
    height,
  }
}

function makeFile(n: number): Extract<Attachment, { kind: "file" }> {
  return {
    id: `file-${n}`,
    kind: "file",
    name: `doc-${n}.pdf`,
    url: `https://example.test/doc-${n}.pdf`,
    size: "12 KB",
    contentType: "application/pdf",
  }
}

describe("groupVisibleAttachments", () => {
  it("keeps 1 or 2 consecutive images as single items", () => {
    const one = groupVisibleAttachments([{ attachment: makeImage(0), index: 0 }])
    expect(one).toEqual([{ kind: "single", item: { attachment: makeImage(0), index: 0 } }])

    const two = groupVisibleAttachments([
      { attachment: makeImage(0), index: 0 },
      { attachment: makeImage(1), index: 1 },
    ])
    expect(two).toHaveLength(2)
    expect(two.every((group) => group.kind === "single")).toBe(true)
  })

  it("groups 3 or more consecutive images into an image stack", () => {
    const grouped = groupVisibleAttachments([
      { attachment: makeImage(0), index: 0 },
      { attachment: makeImage(1), index: 1 },
      { attachment: makeImage(2), index: 2 },
      { attachment: makeImage(3), index: 3 },
    ])

    expect(grouped).toHaveLength(1)
    expect(grouped[0]?.kind).toBe("image-stack")
    if (grouped[0]?.kind === "image-stack") {
      expect(grouped[0].items.map((entry) => entry.index)).toEqual([0, 1, 2, 3])
    }
  })

  it("preserves non-image attachment order around stacked and unstacked image runs", () => {
    const entries = [
      { attachment: makeImage(0), index: 0 },
      { attachment: makeImage(1), index: 1 },
      { attachment: makeFile(2), index: 2 },
      { attachment: makeImage(3), index: 3 },
      { attachment: makeImage(4), index: 4 },
      { attachment: makeImage(5), index: 5 },
      { attachment: makeFile(6), index: 6 },
      { attachment: makeImage(7), index: 7 },
    ]

    const grouped = groupVisibleAttachments(entries)

    expect(grouped.map((group) => (
      group.kind === "image-stack"
        ? `stack:${group.items.map((item) => item.index).join(",")}`
        : `single:${group.item.index}`
    ))).toEqual([
      "single:0",
      "single:1",
      "single:2",
      "stack:3,4,5",
      "single:6",
      "single:7",
    ])
  })
})

describe("clampStackAspectRatio", () => {
  it("clamps portrait and ultrawide ratios to 3:4..4:3 and defaults to 4:3 when missing", () => {
    expect(clampStackAspectRatio(300, 1200)).toBeCloseTo(3 / 4, 5)
    expect(clampStackAspectRatio(1600, 400)).toBeCloseTo(4 / 3, 5)
    expect(clampStackAspectRatio(500, 500)).toBeCloseTo(1, 5)
    expect(clampStackAspectRatio(undefined, undefined)).toBeCloseTo(4 / 3, 5)
    expect(clampStackAspectRatio(0, 500)).toBeCloseTo(4 / 3, 5)
    expect(clampStackAspectRatio(500, -10)).toBeCloseTo(4 / 3, 5)
  })
})

describe("computeStackFanStepPx", () => {
  it("uses full card width + gap when container has room and clamps to container width when narrow", () => {
    expect(computeStackFanStepPx(900, 160, 4)).toBe(168)
    expect(computeStackFanStepPx(400, 160, 4)).toBe(80)
    expect(computeStackFanStepPx(150, 160, 4)).toBe(0)
    expect(computeStackFanStepPx(0, 160, 4)).toBe(168)
    expect(computeStackFanStepPx(600, 160, 1)).toBe(0)
  })
})

describe("getVisibleStackSlots", () => {
  const sixItems = Array.from({ length: 6 }, (_, index) => ({
    attachment: makeImage(index),
    index,
  }))

  it("caps visible cards at 4 and attaches +N overflow to the 4th slot", () => {
    const slots = getVisibleStackSlots(sixItems, 0)
    expect(slots.map((entry) => entry.item.index)).toEqual([0, 1, 2, 3])
    expect(slots.map((entry) => entry.overflowCount)).toEqual([0, 0, 0, 2])
  })

  it("wraps cyclically on positive and negative activeIndex shifts", () => {
    expect(normalizeStackActiveIndex(-1, 6)).toBe(5)
    const forward = getVisibleStackSlots(sixItems, 1)
    expect(forward.map((entry) => entry.item.index)).toEqual([1, 2, 3, 4])

    const wrapped = getVisibleStackSlots(sixItems, -1)
    expect(wrapped.map((entry) => entry.item.index)).toEqual([5, 0, 1, 2])
    expect(wrapped[3]?.overflowCount).toBe(2)
  })
})

describe("computeFanCardTransform & computeDragCardTransform", () => {
  it("builds a subtle arc across fanned slots and lifts/scales the highlighted card by -10px and 1.04", () => {
    const baseSlot2 = computeFanCardTransform({ slot: 2, visibleCount: 4, fanStepPx: 80, highlighted: false })
    expect(baseSlot2).toBe("translate3d(160px, 1px, 0) rotate(1.3deg)")

    const highlightedSlot2 = computeFanCardTransform({ slot: 2, visibleCount: 4, fanStepPx: 80, highlighted: true })
    expect(highlightedSlot2).toBe("translate3d(160px, -9px, 0) rotate(0deg) scale(1.04)")
  })

  it("clamps horizontal drag distance and computes live drag translate3d + rotation", () => {
    expect(clampStackDragX(-999)).toBe(-220)
    expect(clampStackDragX(999)).toBe(220)
    expect(clampStackDragX(Number.NaN)).toBe(0)
    expect(computeDragCardTransform(-100)).toBe("translate3d(-100px, 6px, 0) rotate(-8deg)")
    expect(computeDragCardTransform(50)).toBe("translate3d(50px, 3px, 0) rotate(4deg)")
  })
})

describe("computeStackBottomOverhang", () => {
  it.each([
    { visibleCount: 3, aspectRatio: 3 / 4 },
    { visibleCount: 3, aspectRatio: 1 },
    { visibleCount: 3, aspectRatio: 4 / 3 },
    { visibleCount: 4, aspectRatio: 3 / 4 },
    { visibleCount: 4, aspectRatio: 1 },
    { visibleCount: 4, aspectRatio: 4 / 3 },
    { visibleCount: 6, aspectRatio: 4 / 3 },
  ])("reserves exact rotation overhang + shadow clearance for $visibleCount cards at ratio $aspectRatio", ({ visibleCount, aspectRatio }) => {
    const reserve = computeStackBottomOverhang({ visibleCount, aspectRatio })
    const cappedSlots = IMAGE_STACK_REST_TRANSFORMS.slice(0, Math.min(visibleCount, IMAGE_STACK_REST_TRANSFORMS.length))

    for (const cardHeightPx of [140, 160]) {
      const cardWidthPx = cardHeightPx * aspectRatio
      const exactProtrusion = Math.max(
        ...cappedSlots.map((slot) => slot.yPx + cardWidthPx * Math.sin((slot.rotateDeg * Math.PI) / 180)),
      )
      const reservedPx = cardHeightPx * reserve.heightFactor + reserve.basePx
      expect(reservedPx).toBeGreaterThanOrEqual(exactProtrusion + 4)
      expect(reservedPx - (exactProtrusion + 4)).toBeLessThan(0.05)
    }

    expect(reserve.css).toBe(`calc(var(--image-stack-height) * ${reserve.heightFactor} + ${reserve.basePx}px)`)
  })

  it("handles 1-card unrotated and invalid inputs without NaN or negative reserves", () => {
    expect(computeStackBottomOverhang({ visibleCount: 1, aspectRatio: 4 / 3 })).toEqual({
      heightFactor: 0,
      basePx: 4,
      css: "4px",
    })
    expect(computeStackBottomOverhang({ visibleCount: 0, aspectRatio: 4 / 3 })).toEqual({
      heightFactor: 0,
      basePx: 4,
      css: "4px",
    })
    expect(computeStackBottomOverhang({ visibleCount: 4, aspectRatio: Number.NaN })).toEqual({
      heightFactor: 0,
      basePx: 4,
      css: "4px",
    })
  })
})
