import rawContractInput0 from "./server-rail.tsx?raw"
import globalsCss from "../../../../app/globals.css?raw"
import { seo_home_breadcrumb } from "#paraglide/messages/seo_home_breadcrumb"
import { describe, expect, it } from "vitest"

describe("ServerRail Home brand mark", () => {
  it("uses the animated 40px mark with a consistent navigation label", () => {
    const source = rawContractInput0

    expect(source).toContain('import { AnimatedAlookLogo } from "../../../brand/animated-alook-logo"')
    expect(source).toContain('<AnimatedAlookLogo className="size-10" characterOnly={characterOnly} />')
    expect(source).toContain('aria-label={homeAriaLabel}')
    expect(source).toContain('data-testid={tid.homeButton}')
    expect(source).toContain('<TooltipContent side="right" sideOffset={8}>{homeTooltipLabel}</TooltipContent>')
    expect(source).toContain("seo_home_breadcrumb()")
    expect(seo_home_breadcrumb()).toBe("Home")
    expect(source).not.toContain('>Direct Messages</TooltipContent>')
    expect(source).toContain("group/alook grid size-10")
    expect(source).toContain("relative flex min-h-0 w-14 shrink-0 flex-col items-center overflow-visible pt-3")
    expect(source).not.toContain("hover:scale-110")
    expect(source).not.toContain('src="/alook.svg"')
    expect(source).not.toContain("alook-dark.svg")
  })

  it("keeps an explicit active server controlled until the route commits", () => {
    const source = rawContractInput0

    expect(source).toContain("const activeId = activeFromProps || localActiveId")
    expect(source).toContain("setLocalActiveId(id)")
    expect(source).not.toContain("const [activeId, setActiveId]")
  })

  it("keeps the active rail tab hairline, seam seal, and flush-top corner strictly out of x >= 0 without seam darkening", () => {
    const tabMatch = globalsCss.match(/^\.alook-rail-active-tab\s*\{([^}]*)\}/ms)
    expect(tabMatch).not.toBeNull()
    expect(tabMatch![1]).not.toMatch(/\bbox-shadow\s*:/)

    const beforeMatch = globalsCss.match(/^\.alook-rail-active-tab::before\s*\{([^}]*)\}/ms)
    expect(beforeMatch).not.toBeNull()
    expect(beforeMatch![1]).toMatch(
      /box-shadow:\s*0\s+0\s+0\s+var\(--shell-edge-width,\s*1px\)\s+var\(--shell-active-sidebar-edge,\s*var\(--shell-edge-color,\s*var\(--border\)\)\),\s*0\s+0\s+0\s+var\(--shell-edge-width,\s*1px\)\s+var\(--app-frame\)/s,
    )
    expect(beforeMatch![1]).toMatch(/clip-path:\s*inset\([\s\S]+?\s+0\s+[\s\S]+?\);/)

    const afterMatch = globalsCss.match(/^\.alook-rail-active-tab::after\s*\{([^}]*)\}/ms)
    expect(afterMatch).not.toBeNull()
    expect(afterMatch![1]).toMatch(/\bright:\s*0\s*;/)
    expect(afterMatch![1]).not.toMatch(/\bright:\s*-/)

    expect(globalsCss).not.toContain(".alook-rail-active-tab-top-bridge")
    // Scope :has() with direct child combinators so deep rail mutations (e.g. popover focus guards)
    // do not trigger Blink subtree style invalidation across the entire [data-community-rail].
    expect(globalsCss).not.toContain('[data-community-rail]:has(.alook-rail-active-tab[data-flush-top="true"])')
    expect(globalsCss).toMatch(
      /\[data-community-rail\]:has\(>\s*nav\s*>\s*\.alook-rail-active-tab\[data-flush-top="true"\]\)\s*\+\s*\*\s*>\s*\[data-alook="app-surface"\]\s*\{[^}]*border-top-left-radius:\s*0\s*;/s,
    )
  })
})
