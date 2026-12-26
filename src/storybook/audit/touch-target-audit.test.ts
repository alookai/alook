import { afterEach, describe, expect, it } from "vitest"
import {
  checkEditableInputFontFloor,
  checkMobileTouchTargets,
  computeEffectiveHitBox,
  getMinTouchWidthPx,
} from "./touch-target-audit"
import { checkThemePackParity, compareThemePackMetrics } from "./theme-pack-parity-audit"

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

  it("uses horizontal text touch width threshold (32px) in theme-pack parity while still failing height < 44px", () => {
    const host = mountFixture(
      `
        <button type="button" data-slot="tabs-trigger" class="alook-tab-touch">Files</button>
        <button type="button" data-slot="tabs-trigger" class="alook-tab-touch">Docs</button>
        <button type="button" data-slot="button" class="alook-icon-touch">X</button>
      `,
    )
    const [tabWidthDelta, tabHeightCrushed, iconBtn] = Array.from(host.querySelectorAll<HTMLElement>("button"))
    expect(getMinTouchWidthPx(tabWidthDelta!)).toBe(32)
    expect(getMinTouchWidthPx(iconBtn!)).toBe(44)

    const metric = (selector: string, vw: number, vh: number, ew: number, eh: number) => ({
      selector,
      visible: true,
      visualWidth: vw,
      visualHeight: vh,
      effectiveWidth: ew,
      effectiveHeight: eh,
    })

    const cleanWarm = new Map([
      [tabWidthDelta!, metric('button[data-slot="tabs-trigger"]', 44, 32, 44, 44)],
      [tabHeightCrushed!, metric('button[data-slot="tabs-trigger"]', 44, 32, 44, 44)],
      [iconBtn!, metric('button[data-slot="button"]', 28, 28, 44, 44)],
    ])
    const technostalgia = new Map([
      [tabWidthDelta!, metric('button[data-slot="tabs-trigger"]', 42, 32, 42, 44)],
      [tabHeightCrushed!, metric('button[data-slot="tabs-trigger"]', 42, 28, 42, 36)],
      [iconBtn!, metric('button[data-slot="button"]', 28, 28, 42, 44)],
    ])

    const violations = compareThemePackMetrics(cleanWarm, technostalgia, "viewport:390x844", true)
    expect(violations).toHaveLength(2)
    expect(violations.map((v) => ({ kind: v.kind, selector: v.selector, tn: v.technostalgiaValue }))).toEqual([
      { kind: "touch-target-crushed", selector: 'button[data-slot="tabs-trigger"]', tn: "42x36" },
      { kind: "touch-target-crushed", selector: 'button[data-slot="button"]', tn: "42x44" },
    ])
  })
})
