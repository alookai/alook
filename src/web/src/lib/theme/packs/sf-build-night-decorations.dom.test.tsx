import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import {
  SfBuildNightConversationBackdrop,
  SfBuildNightInviteBackdrop,
  SfBuildNightSidebarBackdrop,
} from "./sf-build-night-decorations"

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

describe("sf-build-night-decorations", () => {
  it("scopes SVG defs IDs per instance so simultaneous mounted backdrops never collide", () => {
    const view = render(
      <div>
        <div style={{ display: "none" }}>
          <SfBuildNightConversationBackdrop />
        </div>
        <SfBuildNightConversationBackdrop />
        <SfBuildNightSidebarBackdrop />
        <SfBuildNightSidebarBackdrop />
        <SfBuildNightInviteBackdrop />
        <SfBuildNightInviteBackdrop />
      </div>,
    )

    assertUniqueScopedSvgIds(view.container)
    view.unmount()
  })

  it("renders the official 4-tile Runware geometry and FSC double-frame stamp with zero raw hex in JSX", () => {
    const source = readFileSync(resolve(import.meta.dirname, "./sf-build-night-decorations.tsx"), "utf8")
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(source).not.toMatch(/\brgba?\s*\(/i)

    const cvView = render(<SfBuildNightConversationBackdrop />)
    const runwarePaths = Array.from(cvView.container.querySelectorAll("g[fill='var(--sfbn-lime)'] path"))
    expect(runwarePaths).toHaveLength(4)
    expect(runwarePaths[0]?.getAttribute("d")).toContain("M312.1,430h97.3")
    expect(runwarePaths[3]?.getAttribute("d")).toContain("M412.3,184.5l-48.5-92.6")
    cvView.unmount()

    const invView = render(<SfBuildNightInviteBackdrop />)
    expect(invView.container.textContent).toContain("FSC")
    expect(invView.container.querySelectorAll("g[fill='var(--sfbn-lime)'] path")).toHaveLength(8)
    invView.unmount()
  })

  it("memoizes all three SF Build Night backdrop components so unchanged renders preserve SVG nodes", () => {
    function Host({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <SfBuildNightSidebarBackdrop />
          <SfBuildNightConversationBackdrop />
          <SfBuildNightInviteBackdrop />
        </div>
      )
    }

    const view = render(<Host tick={0} />)
    const sbSvg = view.container.querySelector('[data-theme-decoration="sf-build-night-sidebar"] svg')
    const cvSvg = view.container.querySelector('[data-theme-decoration="sf-build-night-conversation"] svg')
    const invSvg = view.container.querySelector('[data-theme-decoration="sf-build-night-invite"] svg')
    expect(sbSvg).not.toBeNull()
    expect(cvSvg).not.toBeNull()
    expect(invSvg).not.toBeNull()

    view.rerender(<Host tick={1} />)
    expect(view.container.querySelector('[data-theme-decoration="sf-build-night-sidebar"] svg')).toBe(sbSvg)
    expect(view.container.querySelector('[data-theme-decoration="sf-build-night-conversation"] svg')).toBe(cvSvg)
    expect(view.container.querySelector('[data-theme-decoration="sf-build-night-invite"] svg')).toBe(invSvg)
    expect(typeof SfBuildNightSidebarBackdrop).toBe("object")
    expect(typeof SfBuildNightConversationBackdrop).toBe("object")
    expect(typeof SfBuildNightInviteBackdrop).toBe("object")

    view.unmount()
  })

  it("isolates the SF Build Night sidebar backdrop onto a strict GPU-contained layer", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../../../components/brand/sf-build-night.module.css"),
      "utf8",
    )
    const styleEl = document.createElement("style")
    styleEl.textContent = css
    document.head.appendChild(styleEl)
    const view = render(
      <div className="theme">
        <SfBuildNightSidebarBackdrop />
      </div>,
    )
    try {
      const backdrop = view.container.querySelector<HTMLElement>(
        '[data-theme-decoration="sf-build-night-sidebar"]',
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
