import { afterEach, describe, expect, it } from "vitest"
import { userEvent } from "vitest/browser"
import {
  checkActionBarBounds,
  checkBrokenImages,
  checkInteractiveHitTest,
  checkKeyboardFocusGeometry,
  checkLucideIconBorderRadius,
  checkRootHorizontalOverflow,
  checkRoundedChildCornerClipping,
  checkVirtualRowOverlaps,
  createRuntimeHygieneCollector,
  runUniversalStoryAudit,
} from "./universal-story-audit"
import { isBenignBrowserResizeObserverError } from "./story-audit-collectors"

async function primeKeyboardFocusVisible(): Promise<void> {
  const sentinelA = document.createElement("button")
  const sentinelB = document.createElement("button")
  for (const node of [sentinelA, sentinelB]) {
    node.type = "button"
    node.style.cssText =
      "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;margin:0;padding:0;border:0;"
    document.body.appendChild(node)
  }
  try {
    sentinelA.focus({ preventScroll: true })
    await userEvent.tab()
  } finally {
    sentinelA.remove()
    sentinelB.remove()
  }
}

function createHost(): HTMLDivElement {
  const host = document.createElement("div")
  host.id = "audit-probe-test-host"
  document.body.appendChild(host)
  return host
}

afterEach(() => {
  document.getElementById("audit-probe-test-host")?.remove()
  document.documentElement.classList.remove("dark")
})

describe("universal-story-audit probe", () => {
  it("detects adjacent virtualized row overlap and passes non-overlapping rows", () => {
    const host = createHost()
    host.innerHTML = `
      <div data-message-rows style="position: relative; width: 400px; height: 200px;">
        <div data-index="0" style="position: absolute; top: 0; left: 0; width: 100%; height: 60px;">row 0</div>
        <div data-index="1" style="position: absolute; top: 40px; left: 0; width: 100%; height: 60px;">row 1</div>
      </div>
    `

    const overlap = checkVirtualRowOverlaps(host, "synthetic")
    expect(overlap).toHaveLength(1)
    expect(overlap[0]).toMatchObject({
      stage: "synthetic",
      containerSelector: "[data-message-rows]",
      prevIndex: 0,
      nextIndex: 1,
      overlapPx: 20,
    })

    const second = host.querySelector<HTMLElement>('[data-index="1"]')!
    second.style.top = "60px"
    expect(checkVirtualRowOverlaps(host, "fixed")).toEqual([])
  })

  it("detects action bars overflowing above or below their block wrapper", () => {
    const host = createHost()
    host.innerHTML = `
      <div class="group/block" style="position: relative; margin-top: 40px; width: 400px; height: 48px;">
        <div data-slot="message-block-action-bar" style="position: absolute; top: -18px; right: 8px; width: 80px; height: 28px;">actions</div>
      </div>
    `

    const above = checkActionBarBounds(host, "synthetic")
    expect(above).toHaveLength(1)
    expect(above[0]?.reason).toBe("above-wrapper")

    const bar = host.querySelector<HTMLElement>('[data-slot="message-block-action-bar"]')!
    bar.style.top = "36px"
    const below = checkActionBarBounds(host, "synthetic")
    expect(below).toHaveLength(1)
    expect(below[0]?.reason).toBe("below-wrapper")

    bar.style.top = "8px"
    expect(checkActionBarBounds(host, "fixed")).toEqual([])
  })

  it("detects root horizontal overflow while ignoring iframe default body margin noise", () => {
    const host = createHost()
    const prevMargin = document.body.style.margin
    try {
      document.body.style.margin = "8px"
      const exactFit = document.createElement("div")
      exactFit.style.width = `${document.documentElement.clientWidth}px`
      exactFit.style.height = "20px"
      host.appendChild(exactFit)
      expect(checkRootHorizontalOverflow("margin-noise", host)).toBeNull()
      exactFit.remove()

      const wide = document.createElement("div")
      wide.style.width = `${window.innerWidth + 120}px`
      wide.style.height = "20px"
      host.appendChild(wide)

      const overflow = checkRootHorizontalOverflow("synthetic", host)
      expect(overflow).not.toBeNull()
      expect(overflow!.overflowPx).toBeGreaterThanOrEqual(100)

      wide.remove()
      expect(checkRootHorizontalOverflow("fixed", host)).toBeNull()
    } finally {
      document.body.style.margin = prevMargin
    }
  })

  it("detects broken visible images and passes loaded data-URL images", async () => {
    const host = createHost()
    host.innerHTML = `
      <img src="/__nonexistent-storybook-audit-probe__.png" alt="broken" width="32" height="32" />
      <img src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16'%3E%3Crect width='16' height='16' fill='red'/%3E%3C/svg%3E" alt="ok" width="16" height="16" />
    `

    const violations = await checkBrokenImages(host, "synthetic")
    expect(violations).toHaveLength(1)
    expect(violations[0]?.src).toBe("/__nonexistent-storybook-audit-probe__.png")
  })

  it("detects occluded interactive controls via elementFromPoint", () => {
    const host = createHost()
    host.innerHTML = `
      <div style="position: relative; width: 200px; height: 60px;">
        <button type="button" style="position: absolute; inset: 0; width: 120px; height: 40px;">Covered action</button>
        <div data-slot="blocker" style="position: absolute; inset: 0; width: 120px; height: 40px; background: rgba(0,0,0,0.1);"></div>
      </div>
    `

    const occluded = checkInteractiveHitTest(host, "synthetic")
    expect(occluded.sampled).toBe(1)
    expect(occluded.occlusions).toHaveLength(1)
    expect(occluded.occlusions[0]).toMatchObject({
      targetTag: "button",
      targetLabel: "Covered action",
      hitSlot: "blocker",
    })

    host.querySelector('[data-slot="blocker"]')?.remove()
    const clear = checkInteractiveHitTest(host, "fixed")
    expect(clear.occlusions).toEqual([])
  })

  it("skips interactive candidates inside inert, aria-hidden, and overflow-clipped ancestors", () => {
    const host = createHost()
    host.innerHTML = `
      <div style="position: relative; width: 240px; height: 180px;">
        <div inert style="position: relative; width: 160px; height: 40px;">
          <button type="button" style="position: absolute; inset: 0; width: 120px; height: 36px;">Inert action</button>
          <div style="position: absolute; inset: 0; width: 120px; height: 36px;"></div>
        </div>
        <div aria-hidden="true" style="position: relative; width: 160px; height: 40px;">
          <button type="button" style="position: absolute; inset: 0; width: 120px; height: 36px;">Hidden action</button>
          <div style="position: absolute; inset: 0; width: 120px; height: 36px;"></div>
        </div>
        <div style="display: grid; grid-template-rows: 0fr; width: 160px;">
          <div style="overflow: hidden; min-height: 0;">
            <a href="#clipped" style="display: block; width: 120px; height: 36px;">Clipped drawer link</a>
          </div>
        </div>
      </div>
    `

    const result = checkInteractiveHitTest(host, "filtered")
    expect(result.sampled).toBe(0)
    expect(result.occlusions).toEqual([])
  })

  it("captures console.error and tracks repeated mount/unmount DOM delta", () => {
    const collector = createRuntimeHygieneCollector()
    try {
      console.error("synthetic-audit-runtime-error")
      const snapshot = collector.snapshot()
      expect(snapshot.consoleErrors).toContain("synthetic-audit-runtime-error")
    } finally {
      collector.dispose()
    }

    const beforeNodes = document.body.querySelectorAll("*").length
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const mount = createHost()
      mount.innerHTML = `<div data-message-rows>${Array.from({ length: 40 }, (_, i) => `<div data-index="${i}">Row ${i}</div>`).join("")}</div>`
      mount.remove()
    }
    const afterNodes = document.body.querySelectorAll("*").length
    expect(afterNodes - beforeNodes).toBe(0)
  })

  it("flags visible svg.lucide icons with non-zero border-radius and passes clean, hidden, or non-lucide SVGs", () => {
    const host = createHost()
    host.innerHTML = `
      <svg class="lucide lucide-lock" data-testid="community-channel-row-read-only-ch1" width="14" height="14" style="border-radius: 10px;"></svg>
      <svg class="lucide lucide-bot-off" width="14" height="14" style="border-bottom-left-radius: 4px;"></svg>
      <svg class="lucide lucide-hash" width="14" height="14" style="border-radius: 50%;"></svg>
      <svg class="lucide lucide-check" width="14" height="14" style="border-radius: 0px;"></svg>
      <svg class="lucide lucide-bell-off" width="14" height="14" style="display: none; border-radius: 10px;"></svg>
      <svg class="custom-avatar-svg" width="16" height="16" style="border-radius: 8px;"></svg>
    `

    const violations = checkLucideIconBorderRadius(host, "synthetic")
    expect(violations).toHaveLength(3)
    expect(violations[0]).toMatchObject({
      stage: "synthetic",
      iconClass: "lucide-lock",
      testId: "community-channel-row-read-only-ch1",
      borderRadius: "10px",
    })
    expect(violations[1]).toMatchObject({
      stage: "synthetic",
      iconClass: "lucide-bot-off",
      testId: null,
    })
    expect(violations[2]).toMatchObject({
      stage: "synthetic",
      iconClass: "lucide-hash",
      testId: null,
    })

    for (const svg of host.querySelectorAll<SVGSVGElement>("svg.lucide")) {
      svg.style.borderRadius = "0px"
      svg.style.borderBottomLeftRadius = "0px"
    }
    expect(checkLucideIconBorderRadius(host, "fixed")).toEqual([])
  })

  it("triggers real :focus-visible even after a pointer click and detects rules (a), (b), and (c)", async () => {
    const host = createHost()
    host.innerHTML = `
      <style>
        .probe-ring-inset:focus-visible { outline: none; box-shadow: inset 0 0 0 2px rgb(61, 103, 168); }
        .probe-ring-out:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(61, 103, 168); }
        .probe-ring-out-transition { transition: box-shadow 200ms ease-out; }
        .probe-ring-out-transition:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(61, 103, 168); }
        .probe-auto-outline { border-radius: 8px; }
        .probe-clean:focus-visible { outline: none; box-shadow: 0 0 0 2px rgb(61, 103, 168); }
      </style>
      <div style="display:flex;flex-direction:column;gap:16px;padding:16px;">
        <!-- Rule (a): square inset focus ring inside rounded overflow-hidden card -->
        <div data-slot="card" style="overflow:hidden;border-radius:20px;border:1px solid #ccc;width:240px;">
          <button type="button" data-testid="rule-a-bad" class="probe-ring-inset" style="display:block;width:100%;height:40px;border-radius:0;border:0;background:transparent;">Square card trigger</button>
          <div style="height:24px;">Footer</div>
        </div>
        <!-- Rule (a) clean: rounded matching top corners -->
        <div data-slot="card" style="overflow:hidden;border-radius:20px;border:1px solid #ccc;width:240px;">
          <button type="button" data-testid="rule-a-good" class="probe-ring-inset" style="display:block;width:100%;height:40px;border-top-left-radius:19px;border-top-right-radius:19px;border:0;background:transparent;">Rounded card trigger</button>
          <div style="height:24px;">Footer</div>
        </div>
        <!-- Rule (a) clean for sharp 0px-parent theme -->
        <div data-slot="card" style="overflow:hidden;border-radius:0px;border:1px solid #ccc;width:240px;">
          <button type="button" data-testid="rule-a-sharp-theme" class="probe-ring-inset" style="display:block;width:100%;height:40px;border-radius:0;border:0;background:transparent;">Sharp theme trigger</button>
        </div>
        <!-- Rule (b): outward focus ring clipped by overflow: hidden (even with transition) -->
        <div data-testid="clip-parent" style="overflow:hidden;width:160px;padding:0;">
          <button type="button" data-testid="rule-b-bad" class="probe-ring-out-transition" style="display:block;width:100%;height:32px;border-radius:8px;border:0;">Clipped ring</button>
        </div>
        <!-- Rule (b) clean: sufficient padding for outward ring -->
        <div style="overflow:hidden;width:160px;padding:6px;">
          <button type="button" data-testid="rule-b-good" class="probe-ring-out" style="display:block;width:100%;height:32px;border-radius:8px;border:0;">Padded ring</button>
        </div>
        <!-- Rule (c): raw browser outline-style: auto -->
        <div>
          <button type="button" data-testid="rule-c-bad" class="probe-auto-outline" style="height:32px;padding:0 12px;">Raw auto outline</button>
        </div>
        <!-- Clean button -->
        <div>
          <button type="button" data-testid="clean-btn" class="probe-clean" style="height:32px;padding:0 12px;border-radius:8px;border:0;">Clean button</button>
        </div>
      </div>
    `

    // Force mouse interaction mode first to prove primeKeyboardFocus restores real :focus-visible.
    const cleanBtn = host.querySelector<HTMLButtonElement>('[data-testid="clean-btn"]')!
    await userEvent.click(cleanBtn)
    expect(cleanBtn.matches(":focus-visible")).toBe(false)

    const result = await checkKeyboardFocusGeometry(host, "synthetic", {
      primeKeyboardFocus: primeKeyboardFocusVisible,
    })

    expect(result.sampled).toBe(7)
    expect(result.focusVisibleMatched).toBe(7)

    const byTarget = new Map<string, string[]>()
    for (const v of result.violations) {
      const key = v.targetTestId ?? v.targetLabel
      byTarget.set(key, [...(byTarget.get(key) ?? []), v.kind])
    }

    expect(byTarget.get("rule-a-bad")).toEqual(["square-focus-ring-in-rounded-parent"])
    expect(byTarget.get("rule-a-good")).toBeUndefined()
    expect(byTarget.get("rule-a-sharp-theme")).toBeUndefined()
    expect(byTarget.get("rule-b-bad")).toEqual(["focus-ring-clipped-by-overflow"])
    expect(byTarget.get("rule-b-good")).toBeUndefined()
    expect(byTarget.get("rule-c-bad")).toEqual(["raw-browser-outline-auto"])
    expect(byTarget.get("clean-btn")).toBeUndefined()
  })

  it("respects CSS containing-block escape for fixed/absolute controls and overflow-clip-margin", async () => {
    const host = createHost()
    host.innerHTML = `
      <style>
        .probe-out-ring:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(61, 103, 168); }
      </style>
      <div style="position:relative;padding:24px;">
        <!-- Static overflow:hidden ancestor does NOT clip an absolute child whose containing block is outside -->
        <div style="overflow:hidden;width:120px;height:36px;">
          <button type="button" data-testid="abs-escape" class="probe-out-ring" style="position:absolute;top:24px;left:24px;width:120px;height:36px;border-radius:8px;border:0;">Absolute escape</button>
        </div>
        <!-- Fixed button escapes non-transform overflow:hidden ancestor -->
        <div style="overflow:hidden;width:120px;height:36px;margin-top:16px;">
          <button type="button" data-testid="fixed-escape" class="probe-out-ring" style="position:fixed;top:120px;left:24px;width:120px;height:36px;border-radius:8px;border:0;">Fixed escape</button>
        </div>
        <!-- overflow:clip with sufficient overflow-clip-margin preserves outward focus ring -->
        <div style="overflow:clip;overflow-clip-margin:6px;width:140px;margin-top:80px;padding:0;">
          <button type="button" data-testid="clip-margin-good" class="probe-out-ring" style="display:block;width:100%;height:32px;border-radius:8px;border:0;">Clip margin ok</button>
        </div>
        <!-- overflow:clip with insufficient overflow-clip-margin still flags clipping -->
        <div style="overflow:clip;overflow-clip-margin:1px;width:140px;margin-top:16px;padding:0;">
          <button type="button" data-testid="clip-margin-bad" class="probe-out-ring" style="display:block;width:100%;height:32px;border-radius:8px;border:0;">Clip margin short</button>
        </div>
      </div>
    `

    const result = await checkKeyboardFocusGeometry(host, "containing-block", {
      primeKeyboardFocus: primeKeyboardFocusVisible,
    })

    expect(result.sampled).toBe(4)
    expect(result.focusVisibleMatched).toBe(4)
    expect(result.violations).toHaveLength(1)
    expect(result.violations[0]).toMatchObject({
      kind: "focus-ring-clipped-by-overflow",
      targetTestId: "clip-margin-bad",
    })
  })

  it("treats individual transform properties as fixed containing blocks and resolves visible modals past hidden ones", async () => {
    const host = createHost()
    host.innerHTML = `
      <style>
        .probe-out-ring:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(61, 103, 168); }
        .probe-clean:focus-visible { outline: none; box-shadow: inset 0 0 0 2px rgb(61, 103, 168); }
      </style>
      <!-- Hidden modal precedes visible modal and must not mask it -->
      <div data-slot="dialog-content" style="display:none;">
        <button type="button" data-testid="hidden-modal-btn" class="probe-clean">Hidden</button>
      </div>
      <!-- Background control outside the visible modal should be skipped while modal is open -->
      <button type="button" data-testid="bg-outside-btn" style="outline-style:auto;">Outside</button>
      <div data-slot="dialog-content" style="position:relative;width:200px;padding:16px;">
        <!-- Individual CSS translate creates a containing block for position:fixed, so overflow:hidden still clips -->
        <div style="overflow:hidden;translate:0px 0px;width:120px;height:36px;">
          <button type="button" data-testid="fixed-in-translate" class="probe-out-ring" style="position:fixed;inset:0;width:120px;height:36px;border-radius:8px;border:0;">Trapped fixed</button>
        </div>
      </div>
    `

    const result = await checkKeyboardFocusGeometry(host, "modal-and-translate", {
      primeKeyboardFocus: primeKeyboardFocusVisible,
    })

    expect(result.sampled).toBe(1)
    expect(result.focusVisibleMatched).toBe(1)
    expect(result.violations).toHaveLength(1)
    expect(result.violations[0]).toMatchObject({
      kind: "focus-ring-clipped-by-overflow",
      targetTestId: "fixed-in-translate",
    })
  })

  it("awaits document.fonts.ready before inspecting baseline virtual row geometry", async () => {
    const host = createHost()
    host.innerHTML = `
      <div data-message-rows style="position: relative; width: 400px; height: 200px;">
        <div data-index="0" style="position: absolute; top: 0; left: 0; width: 100%; height: 60px;">row 0</div>
        <div data-index="1" style="position: absolute; top: 55px; left: 0; width: 100%; height: 60px;">row 1</div>
      </div>
    `
    const originalOwnFonts = Object.getOwnPropertyDescriptor(document, "fonts")
    const readyGate = Promise.withResolvers<FontFaceSet>()
    Object.defineProperty(document, "fonts", {
      configurable: true,
      get: () => ({ ready: readyGate.promise }),
    })
    try {
      const auditPromise = runUniversalStoryAudit({
        storyId: "fonts-ready-test",
        root: host,
        skipViewportPerturbations: true,
        skipThemeParity: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
      })
      await new Promise((resolve) => setTimeout(resolve, 40))
      const second = host.querySelector<HTMLElement>('[data-index="1"]')!
      second.style.top = "60px"
      readyGate.resolve({} as FontFaceSet)
      const report = await auditPromise
      expect(report.geometry.virtualRowOverlaps).toEqual([])
    } finally {
      if (originalOwnFonts) {
        Object.defineProperty(document, "fonts", originalOwnFonts)
      } else {
        delete (document as unknown as Record<string, unknown>).fonts
      }
    }
  })

  it("detects rounded menu/option children clipped by circular & elliptical overflow ancestor corners and guards false positives", () => {
    const host = createHost()
    host.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:24px;padding:16px;">
        <!-- Case 1 (RED): Technostalgia padded popup (16px outer, 1px border, 6px pad) with unfixed 16px viewport clipping 9px items + 1px inset highlight -->
        <div data-slot="dropdown-menu-content" style="width:220px;border:1px solid #333;border-radius:16px;padding:6px;overflow:hidden;">
          <div data-slot="scroll-area" style="border-radius:inherit;">
            <div data-slot="scroll-area-viewport" style="border-radius:inherit;overflow-x:hidden;overflow-y:auto;">
              <div role="menuitem" data-testid="tn-clipped-first" data-highlighted="" style="height:36px;border-radius:9px;box-shadow:inset 0 0 0 1px rgba(120,150,255,0.35);">First</div>
              <div role="menuitem" data-testid="tn-middle" style="height:36px;border-radius:9px;">Middle</div>
              <div role="menuitem" data-testid="tn-clipped-last" style="height:36px;border-radius:9px;">Last</div>
            </div>
          </div>
        </div>

        <!-- Case 2 (GREEN): Concentric 9px ScrollAreaRoot matches 9px items -->
        <div data-slot="dropdown-menu-content" style="width:220px;border:1px solid #333;border-radius:16px;padding:6px;overflow:hidden;">
          <div data-slot="scroll-area" style="border-radius:9px;">
            <div data-slot="scroll-area-viewport" style="border-radius:inherit;overflow-x:hidden;overflow-y:auto;">
              <div role="menuitem" data-testid="tn-clean-first" data-highlighted="" style="height:36px;border-radius:9px;box-shadow:inset 0 0 0 1px rgba(120,150,255,0.35);">First</div>
              <div role="menuitem" data-testid="tn-clean-last" style="height:36px;border-radius:9px;">Last</div>
            </div>
          </div>
        </div>

        <!-- Case 3 (RED): Elliptical ancestor corner (24px / 12px) clipping 6px option -->
        <div data-slot="elliptical-popup" style="width:220px;border-radius:24px / 12px;overflow:auto;">
          <div role="option" data-testid="elliptical-clipped" style="height:36px;border-radius:6px;">Elliptical option</div>
        </div>

        <!-- Case 4 (GREEN false-positive guards): non-rounded header, scrolled-past item, inset item, sub-threshold 1px delta -->
        <div style="width:220px;border-radius:16px;overflow:hidden;">
          <div role="menuitem" data-testid="fp-square-header" style="height:32px;border-radius:0px;">Full-bleed header</div>
        </div>
        <div style="width:220px;height:60px;border-radius:16px;overflow:auto;position:relative;">
          <div role="option" data-testid="fp-scrolled-past" style="margin-top:-12px;height:36px;border-radius:8px;">Scrolled past top edge</div>
          <div style="height:80px;"></div>
        </div>
        <div style="width:220px;border-radius:16px;padding:8px;overflow:hidden;">
          <div role="option" data-testid="fp-inset-ok" style="height:36px;border-radius:8px;">Inset enough</div>
        </div>
        <div style="width:220px;border:1px solid #333;border-radius:10px;overflow:hidden;">
          <div role="option" data-testid="fp-subthreshold" style="height:36px;border-radius:8px;">1px border sub-threshold</div>
        </div>
      </div>
    `

    const violations = checkRoundedChildCornerClipping(host, "synthetic", { includeDocumentPortals: false })
    const ids = violations.map((v) => v.targetTestId)
    expect(ids).toEqual(["tn-clipped-first", "tn-clipped-last", "elliptical-clipped"])

    const first = violations.find((v) => v.targetTestId === "tn-clipped-first")!
    expect(first.maxClipDepthPx).toBeGreaterThan(2.5)
    expect(first.maxClipDepthPx).toBeLessThan(3.3)
    expect(first.targetHighlighted).toBe(true)
    expect(first.insetHighlightSummary).toContain("inset(0px 0px 0px 1px)")
    expect(first.ancestorSlot).toBe("scroll-area-viewport")
    expect(first.clippedCorners.join(" ")).toContain("TL(")
    expect(first.clippedCorners.join(" ")).toContain("TR(")

    const last = violations.find((v) => v.targetTestId === "tn-clipped-last")!
    expect(last.clippedCorners.join(" ")).toContain("BL(")
    expect(last.clippedCorners.join(" ")).toContain("BR(")
  })

  it("catches outward focus ring on flush rounded child clipped by ancestor corner arc without falsely skipping via scrolled-past guard", async () => {
    const host = createHost()
    host.innerHTML = `
      <style>
        .probe-flush-outward:focus-visible { outline: none; box-shadow: 0 0 0 2px rgb(61, 103, 168); }
      </style>
      <div data-testid="rounded-clip-parent" style="width:200px;border-radius:12px;overflow:auto;">
        <button type="button" data-testid="flush-outward-btn" class="probe-flush-outward" style="display:block;width:100%;height:36px;border-radius:12px;border:0;background:transparent;">Flush rounded button</button>
      </div>
    `
    const result = await checkKeyboardFocusGeometry(host, "synthetic", {
      primeKeyboardFocus: primeKeyboardFocusVisible,
    })
    expect(result.violations).toHaveLength(1)
    expect(result.violations[0]).toMatchObject({
      kind: "focus-ring-clipped-by-overflow",
      targetTestId: "flush-outward-btn",
    })
  })

  describe("HTML preview theme-parity readiness", () => {
    const themeTokenStyle = `
      <style>
        #audit-probe-test-host {
          --background: #ffffff;
          --foreground: #111111;
          --border: #cccccc;
          --card: #ffffff;
          --muted-foreground: #666666;
        }
        .dark #audit-probe-test-host {
          --background: #000000;
          --foreground: #eeeeee;
          --border: #333333;
          --card: #111111;
          --muted-foreground: #999999;
        }
      </style>
    `

    function afterFrames(count: number, fn: () => void) {
      let remaining = count
      const tick = () => {
        remaining -= 1
        if (remaining <= 0) fn()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }

    it("waits for a delayed short-preview track clear lasting more than 3 frames after visibility restore", async () => {
      const host = createHost()
      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface>
          <div data-testid="community-message-scroller" style="height:300px;overflow:auto;">
            <div data-message-rows>
              <div data-msg-id="m-short">
                <div data-html-preview data-expanded="true" data-testid="short-delayed" data-html-preview-status="ready" style="position:relative;width:300px;">
                  <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px 14px 6px 6px;"></div>
                  <iframe style="display:block;width:100%;height:240px;opacity:1;border:0;"></iframe>
                  <div data-slot="html-preview-scrollbar" style="position:absolute;inset:0 0 0 auto;width:10px;"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      `
      const scroller = host.querySelector<HTMLElement>('[data-testid="community-message-scroller"]')!
      const preview = host.querySelector<HTMLElement>('[data-testid="short-delayed"]')!
      const overlay = preview.querySelector<HTMLElement>('[data-slot="message-block-action-bar-overlay"]')!
      let sawHidden = false
      let scheduledRestoreClear = false
      let trackRemovedInCallback = false
      let removedBeforeDark = false
      let sawDark = false
      const darkObserver = new MutationObserver(() => {
        if (document.documentElement.classList.contains("dark")) sawDark = true
      })
      darkObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
      const observer = new MutationObserver(() => {
        if (scroller.style.display === "none") {
          sawHidden = true
        } else if (sawHidden && !scheduledRestoreClear) {
          scheduledRestoreClear = true
          afterFrames(10, () => {
            const track = preview.querySelector('[data-slot="html-preview-scrollbar"]')
            const wasConnected = track !== null && track.isConnected
            track?.remove()
            overlay.style.paddingRight = "6px"
            if (wasConnected && track !== null && !track.isConnected) {
              trackRemovedInCallback = true
              removedBeforeDark = !sawDark && !document.documentElement.classList.contains("dark")
            }
          })
        }
      })
      observer.observe(scroller, { attributes: true, attributeFilter: ["style"] })
      try {
        const report = await runUniversalStoryAudit({
          storyId: "html-preview-delayed-settle",
          root: host,
          skipViewportPerturbations: true,
          skipKeyboardFocusGeometryCheck: true,
          skipBrokenImageCheck: true,
          skipRoundedChildCornerClipCheck: true,
        })
        expect(sawHidden).toBe(true)
        expect(trackRemovedInCallback).toBe(true)
        expect(removedBeforeDark).toBe(true)
        expect(sawDark).toBe(true)
        expect(preview.querySelector('[data-slot="html-preview-scrollbar"]')).toBeNull()
        expect(window.getComputedStyle(overlay).paddingRight).toBe("6px")
        expect(report.themeParity.checked).toBe(true)
        expect(report.themeParity.parityViolations).toEqual([])
      } finally {
        observer.disconnect()
        darkObserver.disconnect()
      }
    })

    it("still fails strict padding parity on a persistent dark-only 8px regression", async () => {
      const host = createHost()
      host.innerHTML = `
        ${themeTokenStyle}
        <style>
          .dark [data-testid="dark-pad-reg"] [data-slot="message-block-action-bar-overlay"] {
            padding-right: 14px !important;
          }
        </style>
        <div data-storybook-product-surface data-message-block-actions="enabled">
          <div data-html-preview data-expanded="true" data-testid="dark-pad-reg" data-html-preview-status="ready" style="position:relative;width:300px;">
            <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px;"></div>
            <iframe style="display:block;width:100%;height:200px;opacity:1;border:0;"></iframe>
          </div>
        </div>
      `
      const report = await runUniversalStoryAudit({
        storyId: "html-preview-dark-padding-regression",
        root: host,
        skipViewportPerturbations: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
      })
      expect(report.themeParity.parityViolations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "padding",
            property: "padding-right",
            lightValue: "6px",
            darkValue: "14px",
          }),
        ]),
      )
    })

    it("fails clearly when an expected visible preview reports error or times out", async () => {
      const host = createHost()
      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface>
          <div data-html-preview data-testid="preview-err" data-html-preview-status="error" style="width:300px;height:120px;">Error</div>
        </div>
      `
      const errReport = await runUniversalStoryAudit({
        storyId: "html-preview-error",
        root: host,
        htmlPreviewSettleTimeoutMs: 500,
        skipViewportPerturbations: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
      })
      expect(errReport.themeParity.parityViolations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "html-preview-readiness", selector: 'div[data-testid="preview-err"]' }),
        ]),
      )

      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface>
          <div data-html-preview data-expanded="true" data-testid="preview-stuck" data-html-preview-status="ready" style="position:relative;width:300px;">
            <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px 14px 6px 6px;"></div>
            <iframe style="display:block;width:100%;height:200px;opacity:1;border:0;"></iframe>
            <div data-slot="html-preview-scrollbar" style="position:absolute;inset:0 0 0 auto;width:10px;"></div>
          </div>
        </div>
      `
      const timeoutReport = await runUniversalStoryAudit({
        storyId: "html-preview-timeout",
        root: host,
        htmlPreviewSettleTimeoutMs: 80,
        skipViewportPerturbations: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
      })
      expect(timeoutReport.themeParity.parityViolations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "html-preview-readiness", selector: 'div[data-testid="preview-stuck"]' }),
        ]),
      )
    })

    it("fails clearly when a preview overlay element is replaced between light and dark captures", async () => {
      const host = createHost()
      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface data-message-block-actions="enabled">
          <div data-html-preview data-expanded="true" data-testid="preview-replace" data-html-preview-status="ready" style="position:relative;width:300px;">
            <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px;"></div>
            <iframe style="display:block;width:100%;height:200px;opacity:1;border:0;"></iframe>
          </div>
        </div>
      `
      const preview = host.querySelector<HTMLElement>('[data-testid="preview-replace"]')!
      let replaced = false
      const observer = new MutationObserver(() => {
        if (!replaced && document.documentElement.classList.contains("dark")) {
          replaced = true
          const oldOverlay = preview.querySelector('[data-slot="message-block-action-bar-overlay"]')
          const nextOverlay = document.createElement("div")
          nextOverlay.setAttribute("data-slot", "message-block-action-bar-overlay")
          nextOverlay.style.cssText = "position:absolute;inset:0;padding:6px;"
          oldOverlay?.replaceWith(nextOverlay)
        }
      })
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
      try {
        const report = await runUniversalStoryAudit({
          storyId: "html-preview-overlay-replaced",
          root: host,
          skipViewportPerturbations: true,
          skipKeyboardFocusGeometryCheck: true,
          skipBrokenImageCheck: true,
          skipRoundedChildCornerClipCheck: true,
        })
        expect(replaced).toBe(true)
        expect(report.themeParity.parityViolations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "html-preview-readiness",
              property: "overlay",
              selector: 'div[data-testid="preview-replace"]',
            }),
          ]),
        )
      } finally {
        observer.disconnect()
      }
    })

    it("allows capped tall overflow previews with a track and skips hidden or offscreen lazy placeholders", async () => {
      const host = createHost()
      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface data-message-block-actions="enabled">
          <div data-html-preview data-expanded="true" data-testid="tall-capped" data-html-preview-status="ready" style="position:relative;width:300px;">
            <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px 14px 6px 6px;"></div>
            <iframe style="display:block;width:100%;height:2000px;opacity:1;border:0;"></iframe>
            <div data-slot="html-preview-scrollbar" style="position:absolute;inset:0 0 0 auto;width:10px;"></div>
          </div>
          <div data-html-preview data-testid="collapsed-overflow" data-html-preview-status="ready" style="position:relative;width:300px;">
            <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px 14px 6px 6px;"></div>
            <iframe style="display:block;width:100%;height:300px;opacity:1;border:0;"></iframe>
            <div data-slot="html-preview-scrollbar" style="position:absolute;inset:0 0 0 auto;width:10px;"></div>
          </div>
          <div data-html-preview data-testid="hidden-lazy" data-html-preview-status="loading" style="display:none;width:300px;height:120px;"></div>
          <div data-html-preview data-testid="offscreen-lazy" data-html-preview-status="loading" style="position:absolute;top:5000px;width:300px;height:120px;"></div>
        </div>
      `
      const report = await runUniversalStoryAudit({
        storyId: "html-preview-tall-and-lazy",
        root: host,
        htmlPreviewSettleTimeoutMs: 150,
        skipViewportPerturbations: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
      })
      expect(report.themeParity.parityViolations).toEqual([])
    })

    it("fails when an action-enabled preview lacks a visible overlay in both captures and preserves legitimate opt-outs", async () => {
      const host = createHost()
      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface>
          <div data-message-rows>
            <div data-msg-id="m-missing">
              <div data-html-preview data-expanded="true" data-testid="missing-both-row" data-html-preview-status="ready" style="position:relative;width:300px;">
                <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
              </div>
            </div>
          </div>
          <div data-message-block-actions="enabled">
            <div data-html-preview data-expanded="true" data-testid="missing-both-direct" data-html-preview-status="ready" style="position:relative;width:300px;">
              <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
            </div>
            <div data-html-preview data-expanded="true" data-testid="hidden-both-direct" data-html-preview-status="ready" style="position:relative;width:300px;">
              <div data-slot="message-block-action-bar-overlay" style="position:absolute;inset:0;padding:6px;opacity:0;"></div>
              <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
            </div>
          </div>
        </div>
      `
      const missingReport = await runUniversalStoryAudit({
        storyId: "html-preview-missing-both-overlays",
        root: host,
        htmlPreviewSettleTimeoutMs: 60,
        skipViewportPerturbations: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
      })
      const expectedNegatives: Array<[string, string]> = [
        ['div[data-testid="missing-both-row"]', "expected action-bar overlay missing"],
        ['div[data-testid="missing-both-direct"]', "expected action-bar overlay missing"],
        ['div[data-testid="hidden-both-direct"]', "expected action-bar overlay hidden"],
      ]
      for (const [selector, reason] of expectedNegatives) {
        expect(missingReport.themeParity.parityViolations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "html-preview-readiness",
              property: "readiness",
              selector,
              lightValue: reason,
              darkValue: "not-checked",
              detail: `HTML preview failed to settle before light capture (${reason})`,
            }),
            expect.objectContaining({
              kind: "html-preview-readiness",
              property: "readiness",
              selector,
              lightValue: "settled",
              darkValue: reason,
              detail: `HTML preview failed to settle before dark capture (${reason})`,
            }),
          ]),
        )
      }

      host.innerHTML = `
        ${themeTokenStyle}
        <div data-storybook-product-surface>
          <div data-html-preview data-expanded="true" data-testid="default-off" data-html-preview-status="ready" style="position:relative;width:300px;">
            <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
          </div>
          <div data-message-rows>
            <div data-msg-id="m-optouts">
              <div data-share-card-width="520">
                <div data-html-preview data-expanded="true" data-testid="share-opt-out" data-html-preview-status="ready" style="position:relative;width:300px;">
                  <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
                </div>
              </div>
              <div data-slot="dialog-description">
                <div data-html-preview data-expanded="true" data-testid="dialog-opt-out" data-html-preview-status="ready" style="position:relative;width:300px;">
                  <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
                </div>
              </div>
            </div>
          </div>
          <div data-message-block-actions="enabled">
            <div data-message-block-actions="disabled">
              <div data-html-preview data-expanded="true" data-testid="explicit-opt-out" data-html-preview-status="ready" style="position:relative;width:300px;">
                <iframe style="display:block;width:100%;height:180px;opacity:1;border:0;"></iframe>
              </div>
            </div>
          </div>
        </div>
      `
      const optOutReport = await runUniversalStoryAudit({
        storyId: "html-preview-opt-outs",
        root: host,
        skipViewportPerturbations: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
      })
      expect(optOutReport.themeParity.parityViolations).toEqual([])
    })

    it("waits for bounded viewport-resize virtual row quiescence while still failing permanent overlaps", async () => {
      const host = createHost()
      host.innerHTML = `
        <div data-message-rows style="position: relative; width: 390px; height: 240px;">
          <div data-index="0" style="position: absolute; top: 0px; left: 0; width: 100%; height: 120px;">row 0</div>
          <div data-index="1" style="position: absolute; top: 120px; left: 0; width: 100%; height: 60px;">row 1</div>
        </div>
      `
      const row1 = host.querySelector<HTMLElement>('[data-index="1"]')!

      // Transient mid-resize overlap on frames 1..4 that converges on frame 5 must pass cleanly.
      const transientReport = await runUniversalStoryAudit({
        storyId: "viewport-settle-transient",
        root: host,
        initialViewport: { width: 1200, height: 800 },
        perturbationWidths: [390],
        setViewport: async (width) => {
          if (width !== 390) return
          row1.style.top = "60px"
          let ticks = 0
          const converge = () => {
            ticks += 1
            if (ticks < 4) {
              row1.style.top = `${60 + ticks * 12}px`
              requestAnimationFrame(converge)
            } else {
              row1.style.top = "120px"
            }
          }
          requestAnimationFrame(converge)
        },
        skipThemeParity: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
        skipHorizontalOverflowCheck: true,
      })
      expect(transientReport.geometry.virtualRowOverlaps).toEqual([])

      // Permanent overlap after viewport resize must still fail deterministically with zero weakening.
      const permanentReport = await runUniversalStoryAudit({
        storyId: "viewport-settle-permanent",
        root: host,
        initialViewport: { width: 1200, height: 800 },
        perturbationWidths: [390],
        setViewport: async (width) => {
          if (width === 390) row1.style.top = "60px"
          else row1.style.top = "120px"
        },
        skipThemeParity: true,
        skipKeyboardFocusGeometryCheck: true,
        skipBrokenImageCheck: true,
        skipRoundedChildCornerClipCheck: true,
        skipHorizontalOverflowCheck: true,
      })
      expect(permanentReport.geometry.virtualRowOverlaps).toEqual([
        expect.objectContaining({
          stage: "viewport:390x844",
          prevIndex: 0,
          nextIndex: 1,
          overlapPx: 60,
        }),
      ])
    })

    it("recognizes only benign browser ResizeObserver loop notifications for onUnhandledError filtering", () => {
      expect(
        isBenignBrowserResizeObserverError(
          new Error("ResizeObserver loop completed with undelivered notifications."),
        ),
      ).toBe(true)
      expect(
        isBenignBrowserResizeObserverError({ message: "ResizeObserver loop limit exceeded" }),
      ).toBe(true)
      expect(isBenignBrowserResizeObserverError("ResizeObserver loop completed with undelivered notifications.")).toBe(true)
      expect(isBenignBrowserResizeObserverError(new TypeError("Cannot read properties of undefined"))).toBe(false)
      expect(isBenignBrowserResizeObserverError(null)).toBe(false)
      expect(isBenignBrowserResizeObserverError({})).toBe(false)
    })
  })
})
