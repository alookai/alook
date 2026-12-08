import { describe, expect, it } from "vitest"
import {
  buildDieCutStickerPath,
  computeStickerFrameGeometry,
  isDarkShareTheme,
  syncShareStickerFrame,
} from "./share-sticker-frame"

describe("share-sticker-frame", () => {
  it("builds a closed wavy die-cut SVG path within bounds", () => {
    const path = buildDieCutStickerPath(3.5, 3, 633, 212.5, 21, 11, 3, 1)
    expect(path.startsWith("M ")).toBe(true)
    expect(path.endsWith(" Z")).toBe(true)
    expect(path).toContain("Q ")
  })

  it("computes light and dark palettes with minimum clamped dimensions", () => {
    const light = computeStickerFrameGeometry(40, 20, false)
    const dark = computeStickerFrameGeometry(640, 320, true)

    expect(light.width).toBe(80)
    expect(light.height).toBe(60)
    expect(light.rimFill).toBe("#fffdf8")
    expect(light.faceFill).toBe("#f6efe2")
    expect(light.gradId).toBe("alook-share-sheen-l")

    expect(dark.width).toBe(640)
    expect(dark.height).toBe(320)
    expect(dark.rimFill).toBe("#2c2f38")
    expect(dark.faceFill).toBe("#121317")
    expect(dark.gradId).toBe("alook-share-sheen-d")
  })

  it("re-syncs the sticker SVG frame when card dimensions grow", () => {
    const card = document.createElement("div")
    document.body.appendChild(card)
    try {
      syncShareStickerFrame(card, 640, 260)
      const initial = card.querySelector<SVGSVGElement>("[data-share-sticker-frame]")!
      expect(initial.getAttribute("width")).toBe("640")
      expect(initial.getAttribute("height")).toBe("260")
      expect(initial.getAttribute("viewBox")).toBe("0 0 640 260")

      syncShareStickerFrame(card, 640, 388)
      const frames = card.querySelectorAll<SVGSVGElement>("[data-share-sticker-frame]")
      expect(frames).toHaveLength(1)
      expect(frames[0]!.getAttribute("height")).toBe("388")
      expect(frames[0]!.getAttribute("viewBox")).toBe("0 0 640 388")
    } finally {
      card.remove()
    }
  })

  it("detects dark mode from root class or data-tn-mode", () => {
    const card = document.createElement("div")
    document.body.appendChild(card)
    try {
      document.documentElement.classList.remove("dark")
      document.documentElement.removeAttribute("data-tn-mode")
      expect(isDarkShareTheme(card)).toBe(false)

      document.documentElement.classList.add("dark")
      expect(isDarkShareTheme(card)).toBe(true)

      document.documentElement.classList.remove("dark")
      document.documentElement.setAttribute("data-tn-mode", "dark")
      expect(isDarkShareTheme(card)).toBe(true)
    } finally {
      document.documentElement.classList.remove("dark")
      document.documentElement.removeAttribute("data-tn-mode")
      card.remove()
    }
  })
})
