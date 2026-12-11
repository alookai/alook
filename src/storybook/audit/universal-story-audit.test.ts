import { afterEach, describe, expect, it } from "vitest"
import {
  checkActionBarBounds,
  checkBrokenImages,
  checkInteractiveHitTest,
  checkLucideIconBorderRadius,
  checkRootHorizontalOverflow,
  checkVirtualRowOverlaps,
  createRuntimeHygieneCollector,
} from "./universal-story-audit"

function createHost(): HTMLDivElement {
  const host = document.createElement("div")
  host.id = "audit-probe-test-host"
  document.body.appendChild(host)
  return host
}

afterEach(() => {
  document.getElementById("audit-probe-test-host")?.remove()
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
})
