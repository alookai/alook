import type { ComponentProps } from "react"
import { describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import { PaperFlurry } from "./landing-sky"
import styles from "./landing-sky.module.css"

vi.mock("next/image", () => ({
  default: ({ src, alt, ...props }: ComponentProps<"img">) => (
    <img src={src} alt={alt} {...props} />
  ),
}))

describe("PaperFlurry", () => {
  it("renders decorative human portraits and generated agent avatars across all six sheets", () => {
    const { container } = render(<PaperFlurry />)
    const flurry = container.firstElementChild as HTMLElement | null
    expect(flurry).not.toBeNull()
    expect(flurry).toHaveAttribute("aria-hidden", "true")
    expect(flurry).toHaveClass(styles.flurry)

    const sheets = Array.from(flurry!.children)
    expect(sheets).toHaveLength(6)
    expect(sheets.filter((sheet) => sheet.getAttribute("data-mobile-hidden") === "true")).toHaveLength(2)

    const authorRows = Array.from(flurry!.querySelectorAll(`.${styles.lineAuthor}`))
    expect(authorRows).toHaveLength(6)

    const expectedHumans = [
      { who: "Gus", seed: "gus", size: Math.round(118 * 0.17) },
      { who: "Shelly", seed: "shelly", size: Math.round(100 * 0.17) },
      { who: "Tracy", seed: "tracy", size: Math.round(96 * 0.17) },
    ] as const

    for (const { who, seed, size } of expectedHumans) {
      const row = authorRows.find((el) => el.querySelector("b")?.textContent === who)
      expect(row, `missing human sheet for ${who}`).toBeDefined()
      const img = row!.firstElementChild
      expect(img?.tagName).toBe("IMG")
      expect(img).toHaveAttribute("src", LANDING_HUMAN_AVATARS[seed])
      expect(img).toHaveAttribute("alt", "")
      expect(img).toHaveAttribute("aria-hidden", "true")
      expect(img).toHaveAttribute("width", String(size))
      expect(img).toHaveAttribute("height", String(size))
      expect(img).toHaveClass("shrink-0", "rounded-full", "object-cover")
    }

    const expectedAgents = [
      { who: "Alli · agent", size: Math.round(126 * 0.17) },
      { who: "Claude Code", size: Math.round(112 * 0.17) },
      { who: "Codex", size: Math.round(92 * 0.17) },
    ] as const

    for (const { who, size } of expectedAgents) {
      const row = authorRows.find((el) => el.querySelector("b")?.textContent === who)
      expect(row, `missing agent sheet for ${who}`).toBeDefined()
      expect(row!.querySelector("img")).toBeNull()
      const wrapper = row!.firstElementChild
      expect(wrapper?.tagName).toBe("SPAN")
      expect(wrapper).toHaveAttribute("aria-hidden", "true")
      expect(wrapper).toHaveClass("inline-flex", "shrink-0")
      const avatar = wrapper!.firstElementChild as HTMLElement | null
      expect(avatar).not.toBeNull()
      expect(avatar).toHaveClass("shrink-0", "rounded-full")
      expect(avatar?.style.width).toBe(`${size}px`)
      expect(avatar?.style.height).toBe(`${size}px`)
      expect(wrapper!.querySelector("svg")).not.toBeNull()
    }
  })
})
