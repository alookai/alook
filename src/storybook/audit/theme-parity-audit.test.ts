import { afterEach, describe, expect, it } from "vitest"
import {
  captureThemeParitySnapshot,
  compareThemeParitySnapshots,
  installThemeParityTransitionFreeze,
  parseCssColorToOklch,
} from "./theme-parity-audit"
import { runUniversalStoryAudit } from "./universal-story-audit"

function createHost(): HTMLDivElement {
  const host = document.createElement("div")
  host.id = "theme-parity-probe-host"
  document.body.appendChild(host)
  return host
}

function withDarkToggle(host: HTMLElement, fn: () => void): {
  light: ReturnType<typeof captureThemeParitySnapshot>
  dark: ReturnType<typeof captureThemeParitySnapshot>
} {
  const docEl = document.documentElement
  const wasDark = docEl.classList.contains("dark")
  const prevThemeMode = docEl.getAttribute("data-theme-mode")
  const prevTnMode = docEl.getAttribute("data-tn-mode")
  const release = installThemeParityTransitionFreeze()
  try {
    docEl.classList.remove("dark")
    docEl.removeAttribute("data-theme-mode")
    docEl.removeAttribute("data-tn-mode")
    fn()
    const light = captureThemeParitySnapshot(host, host)
    docEl.classList.add("dark")
    docEl.setAttribute("data-theme-mode", "dark")
    docEl.setAttribute("data-tn-mode", "dark")
    const dark = captureThemeParitySnapshot(host, host)
    return { light, dark }
  } finally {
    release()
    if (!wasDark) docEl.classList.remove("dark")
    if (prevThemeMode === null) docEl.removeAttribute("data-theme-mode")
    else docEl.setAttribute("data-theme-mode", prevThemeMode)
    if (prevTnMode === null) docEl.removeAttribute("data-tn-mode")
    else docEl.setAttribute("data-tn-mode", prevTnMode)
  }
}

afterEach(() => {
  document.getElementById("theme-parity-probe-host")?.remove()
})

describe("theme-parity-audit", () => {
  it("parses rgb, rgba, color(srgb), oklch, oklab, and transparent colors into OKLCH", () => {
    const red = parseCssColorToOklch("rgb(184, 72, 54)")
    expect(red).not.toBeNull()
    expect(red!.c).toBeGreaterThan(0.12)
    expect(red!.alpha).toBe(1)

    const neutralDarkInput = parseCssColorToOklch("oklch(1 0.005 80 / 0.15)")
    expect(neutralDarkInput).not.toBeNull()
    expect(neutralDarkInput!.c).toBeCloseTo(0.005, 4)
    expect(neutralDarkInput!.alpha).toBeCloseTo(0.15, 4)

    const destructiveOklab = parseCssColorToOklch("oklab(0.51 0.1866 0.0964 / 0.3)")
    expect(destructiveOklab).not.toBeNull()
    expect(destructiveOklab!.c).toBeGreaterThan(0.18)
    expect(destructiveOklab!.alpha).toBeCloseTo(0.3, 4)

    const clear = parseCssColorToOklch("transparent")
    expect(clear).toEqual({ l: 0, c: 0, h: 0, alpha: 0 })
  })

  it("detects border-width drops (RC-1), dark-only borders (RC-8), line-height inflation (RC-2), shadow flips (RC-4/AMB-1), and SVG group opacity drift (AMB-2)", () => {
    const host = createHost()
    const { light, dark } = withDarkToggle(host, () => {
      host.innerHTML = `
        <style>
          #theme-parity-probe-host {
            --border: oklch(0.86 0.01 80);
            --input: oklch(0.86 0.01 80);
            --muted: oklch(0.925 0.012 80);
            --secondary: oklch(0.96 0.006 80);
            --background: oklch(1 0 0);
            --card: oklch(1 0.003 80);
            --popover: oklch(1 0.003 80);
          }
          .dark #theme-parity-probe-host {
            --border: oklch(1 0.005 80 / 10%);
            --input: oklch(1 0.005 80 / 15%);
            --muted: oklch(0.27 0.008 60);
            --secondary: oklch(0.27 0.008 60);
            --background: oklch(0.16 0.008 60);
            --card: oklch(0.21 0.008 60);
            --popover: oklch(0.21 0.008 60);
          }
          .probe-outline { border: 1px solid #888; padding: 4px 10px; box-shadow: none; }
          .dark .probe-outline { border-width: 0; box-shadow: 0 2px 8px rgba(91, 124, 255, 0.4); }
          .probe-log { border: 0; padding: 8px; }
          .dark .probe-log { border: 1px solid #30363d; }
          .probe-md { font-size: 15px; line-height: 1.7; }
          .dark .probe-md { line-height: 1.75; }
          .probe-grid { opacity: 0.65; }
          .dark .probe-grid { opacity: 0.55; }
        </style>
        <button type="button" data-testid="probe-outline" class="probe-outline">Outline</button>
        <div data-testid="probe-log" class="probe-log">Log output</div>
        <p data-testid="probe-md" class="probe-md">Markdown paragraph line</p>
        <svg width="100" height="40">
          <g data-testid="probe-grid" class="probe-grid">
            <line x1="0" x2="100" y1="20" y2="20" stroke="#999" stroke-width="1" />
          </g>
        </svg>
      `
    })

    const violations = compareThemeParitySnapshots(light, dark)
    const kindsBySelector = new Map<string, Set<string>>()
    for (const v of violations) {
      const set = kindsBySelector.get(v.selector) ?? new Set<string>()
      set.add(v.kind)
      kindsBySelector.set(v.selector, set)
    }

    expect(kindsBySelector.get('button[data-testid="probe-outline"]')).toEqual(
      new Set(["border-width", "box-shadow-presence", "layout-size"]),
    )
    expect(kindsBySelector.get('div[data-testid="probe-log"]')).toEqual(
      new Set(["border-width", "layout-size"]),
    )
    expect(kindsBySelector.get('p[data-testid="probe-md"]')).toContain("typography")
    expect(kindsBySelector.get('g[data-testid="probe-grid"]')).toEqual(new Set(["opacity"]))
  })

  it("detects semantic chromatic border and background collapse in dark mode (RC-3/RC-5/RC-6)", () => {
    const host = createHost()
    const { light, dark } = withDarkToggle(host, () => {
      host.innerHTML = `
        <style>
          #theme-parity-probe-host {
            --border: oklch(0.86 0.01 80);
            --input: oklch(0.86 0.01 80);
            --muted: oklch(0.925 0.012 80);
            --secondary: oklch(0.96 0.006 80);
            --background: oklch(1 0 0);
            --card: oklch(1 0.003 80);
            --popover: oklch(1 0.003 80);
          }
          .dark #theme-parity-probe-host {
            --border: oklch(1 0.005 80 / 10%);
            --input: oklch(1 0.005 80 / 15%);
            --muted: oklch(0.27 0.008 60);
            --secondary: oklch(0.27 0.008 60);
            --background: oklch(0.16 0.008 60);
            --card: oklch(0.21 0.008 60);
            --popover: oklch(0.21 0.008 60);
          }
          .collapse-border { border: 1px solid oklch(0.51 0.21 27.325); background: var(--popover); }
          .dark .collapse-border { border-color: var(--input); }
          .collapse-bg { border: 1px solid transparent; background: rgba(220, 38, 38, 0.2); }
          .dark .collapse-bg { background: color-mix(in oklab, var(--muted) 50%, transparent); }
          .preserved-accent { border: 1px solid oklch(0.51 0.21 27.325); background: rgba(220, 38, 38, 0.16); }
          .dark .preserved-accent { border-color: oklch(0.704 0.191 22.216); background: rgba(248, 113, 113, 0.2); }
        </style>
        <button type="button" data-testid="collapse-border" class="collapse-border">New</button>
        <span data-testid="collapse-bg" class="collapse-bg">Completed</span>
        <button type="button" data-testid="preserved-accent" class="preserved-accent">Healthy</button>
      `
    })

    const violations = compareThemeParitySnapshots(light, dark)
    expect(violations).toEqual([
      expect.objectContaining({
        kind: "semantic-border-collapse",
        selector: 'button[data-testid="collapse-border"]',
      }),
      expect.objectContaining({
        kind: "semantic-bg-collapse",
        selector: 'span[data-testid="collapse-bg"]',
      }),
    ])
  })

  it("permits documented intentional INT-1 artwork swaps, INT-4 active reaction glow, and INT-5 blue-tint chroma shifts", () => {
    const host = createHost()
    const { light, dark } = withDarkToggle(host, () => {
      host.innerHTML = `
        <style>
          #theme-parity-probe-host {
            --border: oklch(0.86 0.012 80);
            --input: oklch(0.86 0.012 80);
            --muted: #efe7d8;
            --secondary: #d0c0a5;
            --background: #fffdf8;
            --card: #ffffff;
            --popover: #ffffff;
          }
          .dark #theme-parity-probe-host {
            --border: oklch(1 0 0 / 9%);
            --input: oklch(1 0 0 / 9%);
            --muted: #151515;
            --secondary: #141414;
            --background: #000;
            --card: #0f0f10;
            --popover: #171719;
          }
          .art-light { display: block; width: 40px; height: 40px; }
          .art-dark { display: none; width: 40px; height: 40px; }
          .dark .art-light { display: none; }
          .dark .art-dark { display: block; }
          .alook-tn [data-testid="community-reaction-chip-1"][aria-pressed="true"] {
            border: 1px solid rgba(61, 103, 168, 0.55);
            background: #d6e3f3;
            box-shadow: none;
          }
          .dark .alook-tn [data-testid="community-reaction-chip-1"][aria-pressed="true"] {
            border-color: rgba(91, 124, 255, 0.55);
            background: rgba(91, 124, 255, 0.22);
            box-shadow: 0 0 12px -4px rgba(91, 124, 255, 0.7);
          }
          .mention-pill { background: #d6e3f3; }
          .dark .mention-pill { background: rgba(91, 124, 255, 0.16); }
        </style>
        <div class="alook-tn">
          <div data-testid="art-light" class="art-light">L</div>
          <div data-testid="art-dark" class="art-dark">D</div>
          <button type="button" data-testid="community-reaction-chip-1" aria-pressed="true">👍 2</button>
          <span data-testid="mention-pill" class="mention-pill">@Livia</span>
        </div>
      `
    })

    expect(compareThemeParitySnapshots(light, dark)).toEqual([])
  })

  it("reports parityViolations through runUniversalStoryAudit when themeParity is enabled", async () => {
    const host = createHost()
    host.innerHTML = `
      <style>
        #theme-parity-probe-host {
          --background: #ffffff;
          --foreground: #111111;
          --border: #cccccc;
          --card: #ffffff;
          --muted-foreground: #666666;
        }
        .dark #theme-parity-probe-host {
          --background: #000000;
          --foreground: #eeeeee;
          --border: #333333;
          --card: #111111;
          --muted-foreground: #999999;
        }
        .bad-md { font-size: 15px; line-height: 1.7; }
        .dark .bad-md { line-height: 1.75; }
      </style>
      <div data-storybook-product-surface>
        <p data-testid="bad-md" class="bad-md">Line-height drift probe</p>
      </div>
    `

    const report = await runUniversalStoryAudit({
      storyId: "parity-integration-probe",
      root: host,
      skipViewportPerturbations: true,
      skipKeyboardFocusGeometryCheck: true,
      skipBrokenImageCheck: true,
    })

    expect(report.themeParity.checked).toBe(true)
    expect(report.themeParity.parityViolations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "typography",
          property: "line-height",
          selector: 'p[data-testid="bad-md"]',
        }),
      ]),
    )
  })

  it("distinguishes reversible theme opacity/height regressions from non-reversible INT-6 live settle drift", () => {
    const host = createHost()
    host.innerHTML = `
      <div data-testid="theme-opacity" style="width:80px;height:30px;opacity:0.65;">Theme</div>
      <div data-testid="live-settle" style="width:80px;height:120px;opacity:0.85;">Live</div>
    `
    const themeEl = host.querySelector<HTMLElement>('[data-testid="theme-opacity"]')!
    const liveEl = host.querySelector<HTMLElement>('[data-testid="live-settle"]')!

    const lightBefore = captureThemeParitySnapshot(host, host)

    themeEl.style.opacity = "0.55"
    liveEl.style.height = "114px"
    liveEl.style.opacity = "0.4"
    const darkSnap = captureThemeParitySnapshot(host, host)

    themeEl.style.opacity = "0.65"
    liveEl.style.height = "110px"
    liveEl.style.opacity = "0.2"
    const lightAfter = captureThemeParitySnapshot(host, host)

    const violations = compareThemeParitySnapshots(lightBefore, darkSnap, lightAfter)
    expect(violations).toEqual([
      expect.objectContaining({
        kind: "opacity",
        selector: 'div[data-testid="theme-opacity"]',
      }),
    ])
  })

  it("recognizes running animations on SVG child elements and ancestor elements without masking static parity regressions", () => {
    const host = createHost()
    const { light, dark } = withDarkToggle(host, () => {
      host.innerHTML = `
        <style>
          @keyframes parity-spin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
          }
          @keyframes parity-pulse {
            from { opacity: 0.7; }
            to { opacity: 1; }
          }
          .svg-animated-child {
            transform-box: fill-box;
            transform-origin: center;
            animation: parity-spin 2s linear infinite;
          }
          .animated-ancestor {
            animation: parity-pulse 2s linear infinite;
          }
          .shift-on-dark {
            display: inline-block;
            width: 18px;
            height: 18px;
          }
          .dark .shift-on-dark {
            width: 24px;
          }
        </style>
        <svg data-testid="animated-svg" class="shift-on-dark" viewBox="0 0 24 24">
          <g class="svg-animated-child">
            <path d="M4 12h16" stroke="currentColor" stroke-width="2" />
          </g>
        </svg>
        <div class="animated-ancestor">
          <span data-testid="child-under-animated" class="shift-on-dark">Live</span>
        </div>
        <svg data-testid="static-broken-svg" class="shift-on-dark" viewBox="0 0 24 24">
          <path d="M4 12h16" stroke="currentColor" stroke-width="2" />
        </svg>
        <div data-testid="static-broken-box" class="shift-on-dark">Static</div>
      `
    })

    const animatedSvg = host.querySelector('[data-testid="animated-svg"]')!
    const childUnderAnimated = host.querySelector('[data-testid="child-under-animated"]')!
    const staticBrokenSvg = host.querySelector('[data-testid="static-broken-svg"]')!
    const staticBrokenBox = host.querySelector('[data-testid="static-broken-box"]')!

    expect(light.elements.get(animatedSvg)?.hasRunningAnimation).toBe(true)
    expect(light.elements.get(childUnderAnimated)?.hasRunningAnimation).toBe(true)
    expect(light.elements.get(staticBrokenSvg)?.hasRunningAnimation).toBe(false)
    expect(light.elements.get(staticBrokenBox)?.hasRunningAnimation).toBe(false)

    const violations = compareThemeParitySnapshots(light, dark)
    const sizeSelectors = violations
      .filter((v) => v.kind === "layout-size")
      .map((v) => v.selector)

    expect(sizeSelectors).not.toContain('svg[data-testid="animated-svg"]')
    expect(sizeSelectors).not.toContain('span[data-testid="child-under-animated"]')
    expect(sizeSelectors).toContain('svg[data-testid="static-broken-svg"]')
    expect(sizeSelectors).toContain('div[data-testid="static-broken-box"]')
  })

  it("handles mocked/older environments where getAnimations is undefined or ignores subtree options", () => {
    const host = createHost()
    host.innerHTML = `
      <svg data-testid="mock-svg" width="20" height="20" viewBox="0 0 20 20">
        <g data-testid="mock-svg-g">
          <path data-testid="mock-svg-path" d="M2 10h16" stroke="#333" stroke-width="2" />
        </g>
      </svg>
      <div data-testid="mock-parent" style="width:40px;height:20px;">
        <span data-testid="mock-child" style="display:inline-block;width:20px;height:20px;">Hi</span>
      </div>
    `
    const svg = host.querySelector('[data-testid="mock-svg"]')!
    const path = host.querySelector('[data-testid="mock-svg-path"]')!
    const parent = host.querySelector('[data-testid="mock-parent"]')!
    const child = host.querySelector('[data-testid="mock-child"]')!

    Object.defineProperty(svg, "getAnimations", {
      configurable: true,
      value: () => {
        throw new Error("options unsupported")
      },
    })
    Object.defineProperty(path, "getAnimations", {
      configurable: true,
      value: () => [{ playState: "running" } as Animation],
    })
    Object.defineProperty(child, "getAnimations", {
      configurable: true,
      value: undefined,
    })
    Object.defineProperty(parent, "getAnimations", {
      configurable: true,
      value: () => [{ playState: "running" } as Animation],
    })

    const snap = captureThemeParitySnapshot(host, host)
    expect(snap.elements.get(svg)?.hasRunningAnimation).toBe(true)
    expect(snap.elements.get(child)?.hasRunningAnimation).toBe(true)
  })

  it("treats AlookLoading animated frame canvases as time-driven while still auditing regular status elements", () => {
    const host = createHost()
    const { light, dark } = withDarkToggle(host, () => {
      host.innerHTML = `
        <style>
          .loader-piece { width: 79px; height: 79px; }
          .dark .loader-piece { width: 98px; }
        </style>
        <span role="status" aria-label="Setting up" style="display:inline-block;width:128px;height:128px;">
          <span aria-hidden="true" style="display:block;width:1080px;height:1080px;">
            <div data-testid="live-loader-piece" class="loader-piece"></div>
          </span>
        </span>
        <span role="status" aria-label="Regular status">
          <div data-testid="regular-status-piece" class="loader-piece"></div>
        </span>
      `
    })

    const livePiece = host.querySelector('[data-testid="live-loader-piece"]')!
    const regularPiece = host.querySelector('[data-testid="regular-status-piece"]')!

    expect(light.elements.get(livePiece)?.hasRunningAnimation).toBe(true)
    expect(light.elements.get(regularPiece)?.hasRunningAnimation).toBe(false)

    const sizeSelectors = compareThemeParitySnapshots(light, dark)
      .filter((v) => v.kind === "layout-size")
      .map((v) => v.selector)

    expect(sizeSelectors).not.toContain('div[data-testid="live-loader-piece"]')
    expect(sizeSelectors).toContain('div[data-testid="regular-status-piece"]')
  })

  it("skips invisible subtrees without losing parity detection on visible elements", () => {
    const host = createHost()
    const { light, dark } = withDarkToggle(host, () => {
      host.innerHTML = `
        <style>
          .visible-shift { width: 40px; height: 20px; }
          .dark .visible-shift { width: 52px; }
          .hidden-shift { display: none; width: 40px; height: 20px; }
          .dark .hidden-shift { width: 52px; }
        </style>
        <div data-testid="visible-shift" class="visible-shift">Visible</div>
        <div data-testid="hidden-shift" class="hidden-shift">Hidden</div>
      `
    })

    const visibleEl = host.querySelector('[data-testid="visible-shift"]')!
    const hiddenEl = host.querySelector('[data-testid="hidden-shift"]')!
    expect(light.elements.has(visibleEl)).toBe(true)
    expect(light.elements.has(hiddenEl)).toBe(false)

    const violations = compareThemeParitySnapshots(light, dark)
    expect(violations).toEqual([
      expect.objectContaining({
        kind: "layout-size",
        selector: 'div[data-testid="visible-shift"]',
      }),
    ])
  })
})
