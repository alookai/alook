import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import {
  AiAgentsBerlinConversationBackdrop,
  AiAgentsBerlinInviteBackdrop,
  AiAgentsBerlinSidebarBackdrop,
} from "./ai-agents-berlin-decorations"

function assertUniqueScopedSvgIds(container: HTMLElement) {
  const idElements = Array.from(container.querySelectorAll("[id]"))
  const ids = idElements
    .map((el) => el.getAttribute("id"))
    .filter((value): value is string => Boolean(value))

  expect(ids.length).toBeGreaterThan(0)
  expect(new Set(ids).size).toBe(ids.length)

  const idSet = new Set(ids)
  const urlRefs: string[] = []
  for (const el of container.querySelectorAll("*")) {
    for (const attr of ["fill", "stroke", "mask", "clip-path"]) {
      const value = el.getAttribute(attr)
      if (!value) continue
      const match = /^url\(#([^)]+)\)$/.exec(value)
      if (match?.[1]) urlRefs.push(match[1])
    }
  }

  expect(urlRefs.length).toBeGreaterThan(0)
  for (const refId of urlRefs) {
    expect(idSet.has(refId)).toBe(true)
  }
}

describe("ai-agents-berlin-decorations", () => {
  it("scopes SVG defs IDs per instance so simultaneous mounted backdrops never collide", () => {
    const view = render(
      <div>
        <div style={{ display: "none" }}>
          <AiAgentsBerlinConversationBackdrop />
        </div>
        <AiAgentsBerlinConversationBackdrop />
        <AiAgentsBerlinSidebarBackdrop />
        <AiAgentsBerlinSidebarBackdrop />
        <AiAgentsBerlinInviteBackdrop />
        <AiAgentsBerlinInviteBackdrop />
      </div>,
    )

    assertUniqueScopedSvgIds(view.container)
    view.unmount()
  })

  it("renders the 5-stop Bauhaus spectrum stops using tokenized CSS vars and zero raw hex in JSX", () => {
    const source = readFileSync(resolve(import.meta.dirname, "./ai-agents-berlin-decorations.tsx"), "utf8")
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(source).not.toMatch(/\brgba?\s*\(/i)

    const view = render(<AiAgentsBerlinConversationBackdrop />)
    const grad = Array.from(view.container.querySelectorAll("*")).find(
      (el) => el.tagName.toLowerCase() === "lineargradient",
    )
    expect(grad).toBeDefined()
    const stopColors = Array.from(grad!.querySelectorAll("stop")).map((el) =>
      el.getAttribute("stop-color"),
    )
    expect(stopColors).toEqual([
      "var(--aab-spec-1)",
      "var(--aab-spec-2)",
      "var(--aab-spec-3)",
      "var(--aab-spec-4)",
      "var(--aab-spec-5)",
    ])
    view.unmount()
  })

  it("memoizes all three AI Agents Berlin backdrop components so unchanged renders preserve SVG nodes", () => {
    function Host({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <AiAgentsBerlinSidebarBackdrop />
          <AiAgentsBerlinConversationBackdrop />
          <AiAgentsBerlinInviteBackdrop />
        </div>
      )
    }

    const view = render(<Host tick={0} />)
    const sbSvg = view.container.querySelector('[data-theme-decoration="ai-agents-berlin-sidebar"] svg')
    const cvSvg = view.container.querySelector('[data-theme-decoration="ai-agents-berlin-conversation"] svg')
    const invSvg = view.container.querySelector('[data-theme-decoration="ai-agents-berlin-invite"] svg')
    expect(sbSvg).not.toBeNull()
    expect(cvSvg).not.toBeNull()
    expect(invSvg).not.toBeNull()

    view.rerender(<Host tick={1} />)
    expect(view.container.querySelector('[data-theme-decoration="ai-agents-berlin-sidebar"] svg')).toBe(sbSvg)
    expect(view.container.querySelector('[data-theme-decoration="ai-agents-berlin-conversation"] svg')).toBe(cvSvg)
    expect(view.container.querySelector('[data-theme-decoration="ai-agents-berlin-invite"] svg')).toBe(invSvg)
    expect(typeof AiAgentsBerlinSidebarBackdrop).toBe("object")
    expect(typeof AiAgentsBerlinConversationBackdrop).toBe("object")
    expect(typeof AiAgentsBerlinInviteBackdrop).toBe("object")

    view.unmount()
  })

  it("isolates the AI Agents Berlin sidebar backdrop onto a strict GPU-contained layer", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../../../components/brand/ai-agents-berlin.module.css"),
      "utf8",
    )
    const styleEl = document.createElement("style")
    styleEl.textContent = css
    document.head.appendChild(styleEl)
    const view = render(
      <div className="theme">
        <AiAgentsBerlinSidebarBackdrop />
      </div>,
    )
    try {
      const backdrop = view.container.querySelector<HTMLElement>(
        '[data-theme-decoration="ai-agents-berlin-sidebar"]',
      )!
      const computed = getComputedStyle(backdrop)
      expect(computed.contain).toBe("strict")
      expect(computed.transform).toBe("translateZ(0)")
    } finally {
      view.unmount()
      styleEl.remove()
    }
  })
})
