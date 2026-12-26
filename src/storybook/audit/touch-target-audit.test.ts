import { afterEach, describe, expect, it } from "vitest"
import {
  checkEditableInputFontFloor,
  checkMobileTouchTargets,
  computeEffectiveHitBox,
} from "./touch-target-audit"
import { checkThemePackParity } from "./theme-pack-parity-audit"

const mounted: HTMLElement[] = []

function mountFixture(html: string, css = ""): HTMLDivElement {
  const host = document.createElement("div")
  host.style.cssText = "position:fixed;top:32px;left:32px;width:320px;padding:24px;background:#fff;"
  if (css) {
    const style = document.createElement("style")
    style.textContent = css
    host.appendChild(style)
  }
  const inner = document.createElement("div")
  inner.innerHTML = html
  host.appendChild(inner)
  document.body.appendChild(host)
  mounted.push(host)
  return host
}

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.remove()
  document.body.classList.remove("alook-tn")
})

describe("touch-target-audit & theme-pack-parity-audit", () => {
  it("passes compact 24x24 button backed by unclipped 44x44 ::after and rejects bare <44px or overflow-hidden clipped ::after", () => {
    const host = mountFixture(
      `
        <div style="display:flex;gap:32px;align-items:center;">
          <button type="button" data-testid="compact-ok" class="compact-ok">OK</button>
          <button type="button" data-testid="bare-small" class="bare-small">S</button>
          <div style="overflow:hidden;width:24px;height:24px;">
            <button type="button" data-testid="clipped-btn" class="compact-ok">C</button>
          </div>
        </div>
      `,
      `
        .compact-ok { position:relative; width:24px; height:24px; border:1px solid transparent; padding:0; }
        .compact-ok::after { content:""; position:absolute; inset:min(0px, calc((100% - 44px) / 2)); }
        .bare-small { position:relative; width:24px; height:24px; border:1px solid transparent; padding:0; }
      `,
    )

    const okBtn = host.querySelector<HTMLElement>('[data-testid="compact-ok"]')!
    const okBox = computeEffectiveHitBox(okBtn)
    expect(okBox.visual.width).toBeCloseTo(24, 0)
    expect(okBox.effective.width).toBeCloseTo(44, 0)
    expect(okBox.effective.height).toBeCloseTo(44, 0)
    expect(okBox.hasAfterExpansion).toBe(true)
    expect(okBox.clippedByOverflow).toBe(false)

    const result = checkMobileTouchTargets(host, "viewport:390x844")
    expect(result.sampled).toBe(3)
    expect(result.violations.map((v) => ({ kind: v.kind, selector: v.selector }))).toEqual([
      { kind: "hit-target-too-small", selector: 'button[data-testid="bare-small"]' },
      { kind: "hit-target-clipped", selector: 'button[data-testid="clipped-btn"]' },
    ])
  })

  it("catches center occlusion by an overlaying element", () => {
    const host = mountFixture(
      `
        <div style="position:relative;width:60px;height:60px;">
          <button type="button" data-testid="covered-btn" style="width:44px;height:44px;">Hit</button>
          <div data-slot="blocker" style="position:absolute;inset:0;background:rgba(0,0,0,0.2);"></div>
        </div>
      `,
    )

    const result = checkMobileTouchTargets(host, "viewport:390x844")
    expect(result.violations).toHaveLength(1)
    expect(result.violations[0]?.kind).toBe("hit-target-occluded")
  })

  it("catches editable inputs below 16px while allowing >= 16px and non-text inputs", () => {
    const host = mountFixture(
      `
        <input data-testid="small-input" type="text" style="font-size:15px;height:44px;" />
        <input data-testid="ok-input" type="text" style="font-size:16px;height:44px;" />
        <input data-testid="heading-input" type="text" style="font-size:24px;height:44px;" />
        <input data-testid="checkbox-input" type="checkbox" style="font-size:12px;" />
      `,
    )

    const res = checkEditableInputFontFloor(host, "viewport:390x844", { forceCheck: true })
    expect(res.sampled).toBe(3)
    expect(res.violations).toHaveLength(1)
    expect(res.violations[0]?.kind).toBe("input-font-below-16px")
    expect(res.violations[0]?.selector).toBe('input[data-testid="small-input"]')
  })

  it("catches Technostalgia unlayered height collapse or hidden affordance vs Clean Warm", async () => {
    document.body.classList.add("alook-tn")
    const host = mountFixture(
      `
        <div data-storybook-product-surface class="alook-tn" data-alook-theme="technostalgia">
          <button type="button" data-testid="collapsed-in-tn" style="width:80px;height:32px;">Tab</button>
          <button type="button" data-testid="hidden-in-tn" style="width:80px;height:32px;">Action</button>
          <button type="button" data-testid="healthy" style="width:80px;height:32px;">OK</button>
        </div>
      `,
      `
        .alook-tn [data-testid="collapsed-in-tn"] { height: 10px !important; }
        .alook-tn [data-testid="hidden-in-tn"] { display: none !important; }
      `,
    )
    const surface = host.querySelector<HTMLElement>("[data-storybook-product-surface]")!
    const violations = await checkThemePackParity(host, surface, "baseline")
    expect(violations.map((v) => ({ kind: v.kind, selector: v.selector }))).toEqual([
      { kind: "height-collapsed", selector: 'button[data-testid="collapsed-in-tn"]' },
      { kind: "affordance-hidden", selector: 'button[data-testid="hidden-in-tn"]' },
    ])
    expect(surface.classList.contains("alook-tn")).toBe(true)
    expect(document.body.classList.contains("alook-tn")).toBe(true)
  })
})
