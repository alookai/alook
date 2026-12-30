import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { emitThemeInteraction } from "../pack-registry-runtime"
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
  FestiveLightsInviteBackdrop,
  FestiveLightsMainBackdrop,
  FestiveLightsSidebarBackdrop,
  FestiveLightsSidebarControls,
} from "./festive-lights-decorations"
import {
  SfBuildNightConversationBackdrop,
  SfBuildNightInviteBackdrop,
  SfBuildNightSidebarBackdrop,
} from "./sf-build-night-decorations"

const BRAND_DIR = resolve(import.meta.dirname, "../../../components/brand")

describe("festive-lights-decorations", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("memoizes sidebar and main backdrops so unchanged parent renders preserve SVG nodes", () => {
    function Host({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <FestiveLightsSidebarBackdrop />
          <FestiveLightsMainBackdrop />
        </div>
      )
    }

    const view = render(<Host tick={0} />)
    const initialSidebarSvg = view.container.querySelector('[data-theme-decoration="festive-lights-sidebar"] svg')
    const initialMainSvg = view.container.querySelector('[data-theme-decoration="festive-lights-main"] svg')
    expect(initialSidebarSvg).not.toBeNull()
    expect(initialMainSvg).not.toBeNull()

    view.rerender(<Host tick={1} />)
    expect(
      view.container.querySelector('[data-theme-decoration="festive-lights-sidebar"] svg'),
    ).toBe(initialSidebarSvg)
    expect(
      view.container.querySelector('[data-theme-decoration="festive-lights-main"] svg'),
    ).toBe(initialMainSvg)
    expect(typeof FestiveLightsSidebarBackdrop).toBe("object")
    expect(typeof FestiveLightsMainBackdrop).toBe("object")

    view.unmount()
  })

  it("cycles light modes and triggers snow bursts via controls and generic festive messages", () => {
    vi.useFakeTimers()
    const view = render(
      <div>
        <FestiveLightsSidebarBackdrop />
        <FestiveLightsSidebarControls />
        <FestiveLightsMainBackdrop />
      </div>,
    )

    const lightsBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="Fairy lights"]')!
    const snowBtn = view.container.querySelector<HTMLButtonElement>('button[aria-label="Winter snow"]')!
    expect(lightsBtn.getAttribute("data-light-mode")).toBe("twinkle")

    // Cycle twinkle -> chase -> steady -> twinkle
    fireEvent.click(lightsBtn)
    expect(lightsBtn.getAttribute("data-light-mode")).toBe("chase")
    fireEvent.click(lightsBtn)
    expect(lightsBtn.getAttribute("data-light-mode")).toBe("steady")
    fireEvent.click(lightsBtn)
    expect(lightsBtn.getAttribute("data-light-mode")).toBe("twinkle")

    // Trigger snow via control button and re-trigger while active to reset timer
    expect(view.container.querySelector('[data-slot="festive-lights-snow-burst"]')).toBeNull()
    fireEvent.click(snowBtn)
    expect(view.container.querySelector('[data-slot="festive-lights-snow-burst"]')).not.toBeNull()
    fireEvent.click(snowBtn)
    act(() => {
      vi.advanceTimersByTime(4700)
    })
    expect(view.container.querySelector('[data-slot="festive-lights-snow-burst"]')).toBeNull()

    // Generic festive keywords trigger snowfall; legacy non-festive slug does not
    act(() => {
      emitThemeInteraction({ type: "message_sent", text: "shipmas release notes" })
    })
    expect(view.container.querySelector('[data-slot="festive-lights-snow-burst"]')).toBeNull()
    act(() => {
      emitThemeInteraction({ type: "message_sent", text: "Happy holidays everyone!" })
    })
    expect(view.container.querySelector('[data-slot="festive-lights-snow-burst"]')).not.toBeNull()
    act(() => {
      vi.advanceTimersByTime(4700)
    })
    expect(view.container.querySelector('[data-slot="festive-lights-snow-burst"]')).toBeNull()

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
      expect.arrayContaining(["festive-lights", "ai-builders", "ai-agents-berlin", "sf-build-night"]),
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
          expect(
            computed.transform,
            `${cssFile} (${decorationName}) must set transform: translateZ(0)`,
          ).toBe("translateZ(0)")
        } finally {
          view.unmount()
          styleEl.remove()
        }
      }
    }
  })

  it("generates unique SVG defs IDs when two FestiveLightsMainBackdrop panes mount simultaneously", () => {
    const view = render(
      <div>
        <div data-pane="primary">
          <FestiveLightsMainBackdrop />
        </div>
        <div data-pane="secondary">
          <FestiveLightsMainBackdrop />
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

  it("generates unique SVG defs IDs across dual sidebar and invite Festive Lights backdrops", () => {
    const view = render(
      <div>
        <FestiveLightsSidebarBackdrop />
        <FestiveLightsSidebarBackdrop />
        <FestiveLightsInviteBackdrop />
        <FestiveLightsInviteBackdrop />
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
