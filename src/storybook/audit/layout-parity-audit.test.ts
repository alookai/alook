import { afterEach, describe, expect, it } from "vitest"
import {
  checkGroupResponsiveParity,
  checkTabsTriggerInlineCountBaseline,
} from "./layout-parity-audit"

let host: HTMLDivElement | null = null

function mountHtml(html: string): HTMLDivElement {
  host?.remove()
  const div = document.createElement("div")
  div.innerHTML = html
  document.body.appendChild(div)
  host = div
  return div
}

afterEach(() => {
  host?.remove()
  host = null
})

describe("layout-parity-audit (real Chromium)", () => {
  it("passes synchronized all-inline and all-stacked settings groups and catches mixed-wrapping rows", () => {
    const allInline = mountHtml(`
      <div data-slot="appearance-settings-group" style="width: 560px">
        <div style="display: flex; flex-direction: row; align-items: center; justify-content: space-between; gap: 12px">
          <label data-slot="label">Text size</label>
          <div data-slot="tabs-list" style="display: inline-flex; gap: 4px"><button>Default</button><button>Large</button></div>
        </div>
        <div style="display: flex; flex-direction: row; align-items: center; justify-content: space-between; gap: 12px">
          <label data-slot="label">Style</label>
          <div data-slot="tabs-list" style="display: inline-flex; gap: 4px"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    expect(checkGroupResponsiveParity(allInline, "baseline")).toEqual([])

    const allStacked = mountHtml(`
      <div data-slot="appearance-settings-group" style="width: 320px">
        <div style="display: flex; flex-direction: column; gap: 8px">
          <label data-slot="label">Text size</label>
          <div data-slot="tabs-list" style="display: inline-flex; gap: 4px"><button>Default</button><button>Large</button></div>
        </div>
        <div style="display: flex; flex-direction: column; gap: 8px">
          <label data-slot="label">Style</label>
          <div data-slot="tabs-list" style="display: inline-flex; gap: 4px"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    expect(checkGroupResponsiveParity(allStacked, "viewport:390x844")).toEqual([])

    const mixedGroup = mountHtml(`
      <div data-slot="appearance-settings-group" style="width: 400px">
        <div style="display: flex; flex-direction: column; gap: 8px">
          <label data-slot="label">Text size</label>
          <div data-slot="tabs-list" style="display: inline-flex; gap: 4px"><button>Default</button><button>Large</button></div>
        </div>
        <div style="display: flex; flex-direction: row; align-items: center; justify-content: space-between; gap: 12px">
          <label data-slot="label">Style</label>
          <div data-slot="tabs-list" style="display: inline-flex; gap: 4px"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    const violations = checkGroupResponsiveParity(mixedGroup, "viewport:390x844")
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({
      stage: "viewport:390x844",
      kind: "group-responsive-parity",
      selector: 'div[data-slot="appearance-settings-group"]',
    })
  })

  it("enforces baseline alignment for inline numeric counts in TabsTrigger while exempting pill TabsCount", () => {
    const baselineAligned = mountHtml(`
      <button data-slot="tabs-trigger" data-testid="tab-good" style="display: inline-flex; align-items: center; gap: 6px; font-size: 13px">
        <span style="display: inline-flex; align-items: baseline; gap: 4px">
          <span>Active</span>
          <span style="font-size: 11px">4</span>
        </span>
      </button>
      <button data-slot="tabs-trigger" data-testid="tab-pill" style="display: inline-flex; align-items: center; gap: 6px; font-size: 13px">
        <span>Unreads</span>
        <span data-slot="tabs-count" style="display: inline-grid; height: 16px; min-width: 16px; border-radius: 9999px; background: rgb(30, 30, 30); color: white; font-size: 11px">12</span>
      </button>
    `)
    expect(checkTabsTriggerInlineCountBaseline(baselineAligned, "baseline")).toEqual([])

    const centeredMismatch = mountHtml(`
      <button data-slot="tabs-trigger" data-testid="tab-bad" style="display: inline-flex; align-items: center; gap: 4px; font-size: 13px">
        <span>Needs you</span>
        <span style="font-size: 11px; line-height: 1">2</span>
      </button>
    `)
    const violations = checkTabsTriggerInlineCountBaseline(centeredMismatch, "baseline")
    expect(violations).toHaveLength(1)
    expect(violations[0]).toMatchObject({
      stage: "baseline",
      kind: "tabs-count-baseline",
      selector: 'button[data-testid="tab-bad"]',
    })
  })
})
