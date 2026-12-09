import rawContractInput0 from "./server-rail.tsx?raw"
import globalsCss from "../../../../app/globals.css?raw"
import { describe, expect, it } from "vitest"

describe("ServerRail Home brand mark", () => {
  it("uses the animated 40px mark with a consistent navigation label", () => {
    const source = rawContractInput0

    expect(source).toContain('import { AnimatedAlookLogo } from "../../../brand/animated-alook-logo"')
    expect(source).toContain('<AnimatedAlookLogo className="size-10" characterOnly={characterOnly} />')
    expect(source).toContain('aria-label="Home"')
    expect(source).toContain('data-testid={tid.homeButton}')
    expect(source).toContain('<TooltipContent side="right" sideOffset={8}>Home</TooltipContent>')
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

  it("layers an opaque app-frame shadow under the top-bridge edge to prevent seam darkening", () => {
    const match = globalsCss.match(/^\.alook-rail-active-tab-top-bridge\s*\{([^}]*)\}/ms)
    expect(match).not.toBeNull()
    const block = match![1]!
    expect(block).toMatch(
      /box-shadow:\s*0\s+calc\(var\(--shell-edge-width,\s*1px\)\s*\*\s*-1\)\s+0\s+0\s+var\(--shell-active-sidebar-edge,\s*var\(--shell-edge-color,\s*var\(--border\)\)\),\s*0\s+calc\(var\(--shell-edge-width,\s*1px\)\s*\*\s*-1\)\s+0\s+0\s+var\(--app-frame\)/s,
    )
  })
})
