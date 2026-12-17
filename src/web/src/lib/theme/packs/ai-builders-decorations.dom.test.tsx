import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import {
  AiBuildersConversationBackdrop,
  AiBuildersInviteBackdrop,
  AiBuildersSidebarBackdrop,
} from "./ai-builders-decorations"

function assertUniqueScopedSvgIds(container: HTMLElement) {
  const idElements = Array.from(container.querySelectorAll("[id]"))
  const ids = idElements.map((el) => el.getAttribute("id")).filter((value): value is string => Boolean(value))

  expect(ids.length).toBeGreaterThan(0)
  expect(new Set(ids).size).toBe(ids.length)

  const idSet = new Set(ids)
  const urlRefs: string[] = []
  for (const el of container.querySelectorAll("*")) {
    for (const attr of ["fill", "stroke", "mask", "clip-path"]) {
      const value = el.getAttribute(attr)
      if (!value) continue
      const match = /^url\(#([^)]+)\)$/.exec(value)
      if (match?.[1]) {
        urlRefs.push(match[1])
      }
    }
  }

  expect(urlRefs.length).toBeGreaterThan(0)
  for (const refId of urlRefs) {
    expect(idSet.has(refId)).toBe(true)
  }
}

describe("ai-builders-decorations", () => {
  it("scopes SVG defs IDs per instance so simultaneous mounted backdrops never collide", () => {
    const view = render(
      <div>
        <div style={{ display: "none" }}>
          <AiBuildersConversationBackdrop />
        </div>
        <AiBuildersConversationBackdrop />
        <AiBuildersSidebarBackdrop />
        <AiBuildersSidebarBackdrop />
        <AiBuildersInviteBackdrop />
        <AiBuildersInviteBackdrop />
      </div>,
    )

    assertUniqueScopedSvgIds(view.container)
    view.unmount()
  })

  it("renders the sidebar blueprint grid with a tokenized pattern stroke and fade mask", () => {
    const view = render(<AiBuildersSidebarBackdrop />)

    const patternPath = view.container.querySelector("pattern path")
    expect(patternPath).not.toBeNull()
    expect(patternPath?.getAttribute("stroke")).toBe("var(--ab-grid-line)")

    const maskedRect = view.container.querySelector('rect[mask^="url(#"]')
    expect(maskedRect).not.toBeNull()
    const maskMatch = /^url\(#([^)]+)\)$/.exec(maskedRect?.getAttribute("mask") ?? "")
    expect(maskMatch?.[1]).toBeTruthy()
    expect(view.container.querySelector(`mask[id="${maskMatch?.[1]}"]`)).not.toBeNull()

    view.unmount()
  })

  it("memoizes AiBuildersSidebarBackdrop and AiBuildersConversationBackdrop so unchanged parent renders preserve SVG nodes", () => {
    function Host({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <AiBuildersSidebarBackdrop />
          <AiBuildersConversationBackdrop />
        </div>
      )
    }

    const view = render(<Host tick={0} />)
    const initialSidebarSvg = view.container.querySelector('[data-theme-decoration="ai-builders-sidebar"] svg')
    const initialConversationSvg = view.container.querySelector('[data-theme-decoration="ai-builders-conversation"] svg')
    expect(initialSidebarSvg).not.toBeNull()
    expect(initialConversationSvg).not.toBeNull()

    view.rerender(<Host tick={1} />)
    expect(view.container.querySelector('[data-theme-decoration="ai-builders-sidebar"] svg')).toBe(initialSidebarSvg)
    expect(view.container.querySelector('[data-theme-decoration="ai-builders-conversation"] svg')).toBe(initialConversationSvg)
    expect(typeof AiBuildersSidebarBackdrop).toBe("object")
    expect(typeof AiBuildersConversationBackdrop).toBe("object")

    view.unmount()
  })

  it("isolates the AI Builders sidebar backdrop onto a strict GPU-contained layer", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../../../components/brand/ai-builders.module.css"),
      "utf8",
    )
    const styleEl = document.createElement("style")
    styleEl.textContent = css
    document.head.appendChild(styleEl)
    const view = render(
      <div className="theme">
        <AiBuildersSidebarBackdrop />
      </div>,
    )
    try {
      const backdrop = view.container.querySelector<HTMLElement>('[data-theme-decoration="ai-builders-sidebar"]')!
      const computed = getComputedStyle(backdrop)
      expect(computed.contain).toBe("strict")
      expect(computed.transform).toBe("translateZ(0)")
    } finally {
      view.unmount()
      styleEl.remove()
    }
  })
})
