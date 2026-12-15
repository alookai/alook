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
})
