import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { render } from "@/test/react-dom-harness"
import { THEME_PACKS } from "../registry"
import { ensureThemePackLoaded } from "../theme-styles"
import {
  AiAgentsBerlinConversationBackdrop,
  AiAgentsBerlinInviteBackdrop,
  AiAgentsBerlinSidebarBackdrop,
} from "./ai-agents-berlin-decorations"
import {
  AiBuildersConversationBackdrop,
  AiBuildersInviteBackdrop,
  AiBuildersSidebarBackdrop,
} from "./ai-builders-decorations"
import {
  SfBuildNightConversationBackdrop,
  SfBuildNightInviteBackdrop,
  SfBuildNightSidebarBackdrop,
} from "./sf-build-night-decorations"
import {
  ShipmasInviteBackdrop,
  ShipmasMainBackdrop,
  ShipmasSidebarBackdrop,
} from "./shipmas-decorations"

const BRAND_DIR = resolve(import.meta.dirname, "../../../components/brand")

describe("shipmas-decorations", () => {
  it("memoizes ShipmasSidebarBackdrop and ShipmasMainBackdrop so unchanged parent renders preserve SVG nodes", () => {
    function Host({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <ShipmasSidebarBackdrop />
          <ShipmasMainBackdrop />
        </div>
      )
    }

    const view = render(<Host tick={0} />)
    const initialSidebarSvg = view.container.querySelector('[data-theme-decoration="shipmas-sidebar"] svg')
    const initialMainSvg = view.container.querySelector('[data-theme-decoration="shipmas-main"] svg')
    expect(initialSidebarSvg).not.toBeNull()
    expect(initialMainSvg).not.toBeNull()

    view.rerender(<Host tick={1} />)
    expect(view.container.querySelector('[data-theme-decoration="shipmas-sidebar"] svg')).toBe(initialSidebarSvg)
    expect(view.container.querySelector('[data-theme-decoration="shipmas-main"] svg')).toBe(initialMainSvg)
    expect(typeof ShipmasSidebarBackdrop).toBe("object")
    expect(typeof ShipmasMainBackdrop).toBe("object")

    view.unmount()
  })

  it("isolates every theme pack sidebar backdrop onto a strict GPU-contained layer", async () => {
    const brandModuleCssFiles = readdirSync(BRAND_DIR)
      .filter((name) => name.endsWith(".module.css"))
      .sort()
    const checkedPackIds: string[] = []

    for (const pack of THEME_PACKS) {
      const bundle = await ensureThemePackLoaded(pack.id)
      const SidebarBackdrop = bundle?.decorations?.sidebarBackdrop
      if (!SidebarBackdrop) continue

      checkedPackIds.push(pack.id)
      expect(typeof SidebarBackdrop, `${pack.id} sidebarBackdrop must be React.memo-wrapped`).toBe("object")

      const cssFile = `${pack.id}.module.css`
      expect(brandModuleCssFiles).toContain(cssFile)
      const css = readFileSync(resolve(BRAND_DIR, cssFile), "utf8")
      const styleEl = document.createElement("style")
      styleEl.textContent = css
      document.head.appendChild(styleEl)
      const view = render(
        <div className="theme">
          <SidebarBackdrop mode={pack.defaultMode} />
        </div>,
      )
      try {
        const backdrop = view.container.querySelector<HTMLElement>(
          `[data-theme-decoration="${pack.id}-sidebar"]`,
        )
        expect(backdrop, `${pack.id} must render [data-theme-decoration="${pack.id}-sidebar"]`).not.toBeNull()
        const computed = getComputedStyle(backdrop!)
        expect(computed.contain, `${pack.id} sidebar backdrop must set contain: strict`).toBe("strict")
        expect(computed.transform, `${pack.id} sidebar backdrop must promote a GPU layer`).toBe("translateZ(0)")
      } finally {
        view.unmount()
        styleEl.remove()
      }
    }

    expect(checkedPackIds).toEqual(
      expect.arrayContaining(["shipmas", "ai-builders", "ai-agents-berlin", "sf-build-night"]),
    )

    for (const cssFile of brandModuleCssFiles) {
      const css = readFileSync(resolve(BRAND_DIR, cssFile), "utf8")
      const matches = Array.from(css.matchAll(/data-theme-decoration="([^"]+-sidebar)"/g))
      for (const match of matches) {
        const decorationName = match[1]!
        const styleEl = document.createElement("style")
        styleEl.textContent = css
        document.head.appendChild(styleEl)
        const view = render(
          <div className="theme">
            <div data-theme-decoration={decorationName} />
          </div>,
        )
        try {
          const el = view.container.querySelector<HTMLElement>(
            `[data-theme-decoration="${decorationName}"]`,
          )!
          const computed = getComputedStyle(el)
          expect(computed.contain, `${cssFile} (${decorationName}) must set contain: strict`).toBe("strict")
          expect(computed.transform, `${cssFile} (${decorationName}) must set transform: translateZ(0)`).toBe("translateZ(0)")
        } finally {
          view.unmount()
          styleEl.remove()
        }
      }
    }
  })

  it("generates unique SVG defs IDs when two ShipmasMainBackdrop panes mount simultaneously", () => {
    const view = render(
      <div>
        <div data-pane="primary">
          <ShipmasMainBackdrop />
        </div>
        <div data-pane="secondary">
          <ShipmasMainBackdrop />
        </div>
      </div>,
    )

    const idNodes = Array.from(view.container.querySelectorAll("svg [id]"))
    const ids = idNodes.map((node) => node.getAttribute("id") ?? "")
    expect(ids.length).toBeGreaterThanOrEqual(10)
    expect(new Set(ids).size).toBe(ids.length)

    for (const svg of Array.from(view.container.querySelectorAll("svg"))) {
      const localIds = new Set(
        Array.from(svg.querySelectorAll("[id]")).map((el) => el.getAttribute("id")),
      )
      for (const el of Array.from(svg.querySelectorAll("[fill^='url(#']"))) {
        const match = /^url\(#([^)]+)\)$/.exec(el.getAttribute("fill") ?? "")
        expect(match).not.toBeNull()
        expect(localIds.has(match![1]!)).toBe(true)
      }
    }

    expect(view.container.querySelectorAll("[data-safe-zone-motif]")).toHaveLength(2)
    view.unmount()
  })

  it("generates unique SVG defs IDs across dual sidebar and invite Shipmas backdrops", () => {
    const view = render(
      <div>
        <ShipmasSidebarBackdrop />
        <ShipmasSidebarBackdrop />
        <ShipmasInviteBackdrop />
        <ShipmasInviteBackdrop />
      </div>,
    )

    const ids = Array.from(view.container.querySelectorAll("svg [id]")).map(
      (node) => node.getAttribute("id") ?? "",
    )
    expect(ids.length).toBeGreaterThanOrEqual(28)
    expect(new Set(ids).size).toBe(ids.length)
    expect(view.container.querySelectorAll("[data-safe-zone-motif]").length).toBeGreaterThanOrEqual(2)
    view.unmount()
  })

  it("keeps SVG defs IDs unique and mounts safe-zone motifs across all 3 partner packs on dual mount", () => {
    const view = render(
      <div>
        <AiBuildersSidebarBackdrop />
        <AiBuildersSidebarBackdrop />
        <AiBuildersConversationBackdrop />
        <AiBuildersConversationBackdrop />
        <AiBuildersInviteBackdrop />
        <AiBuildersInviteBackdrop />
        <AiAgentsBerlinSidebarBackdrop />
        <AiAgentsBerlinSidebarBackdrop />
        <AiAgentsBerlinConversationBackdrop />
        <AiAgentsBerlinConversationBackdrop />
        <AiAgentsBerlinInviteBackdrop />
        <AiAgentsBerlinInviteBackdrop />
        <SfBuildNightSidebarBackdrop />
        <SfBuildNightSidebarBackdrop />
        <SfBuildNightConversationBackdrop />
        <SfBuildNightConversationBackdrop />
        <SfBuildNightInviteBackdrop />
        <SfBuildNightInviteBackdrop />
      </div>,
    )

    const ids = Array.from(view.container.querySelectorAll("svg [id]")).map(
      (node) => node.getAttribute("id") ?? "",
    )
    expect(ids.length).toBeGreaterThan(0)
    expect(new Set(ids).size).toBe(ids.length)
    expect(view.container.querySelectorAll("[data-safe-zone-motif]").length).toBe(18)
    view.unmount()
  })
})
