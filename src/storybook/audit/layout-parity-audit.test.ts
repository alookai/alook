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

const ROW_INLINE = "display: flex; flex-direction: row; align-items: center; justify-content: space-between; gap: 12px"
const ROW_STACKED = "display: flex; flex-direction: column; gap: 8px"
const TABS_STYLE = "display: inline-flex; gap: 4px"
const TRIG_CENTER = "display: inline-flex; align-items: center; gap: 4px; font-size: 13px"
const PILL_STYLE = [
  "display: inline-grid; height: 16px; min-width: 16px; border-radius: 9999px;",
  "background: rgb(30, 30, 30); color: white; font-size: 11px",
].join(" ")

describe("layout-parity-audit (real Chromium)", () => {
  it("passes synchronized settings groups and catches mixed wrapping including nested label+helper wrappers", () => {
    const allInline = mountHtml(`
      <div data-slot="appearance-settings-group" style="width: 560px">
        <div style="${ROW_INLINE}">
          <label data-slot="label">Text size</label>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Default</button><button>Large</button></div>
        </div>
        <div style="${ROW_INLINE}">
          <label data-slot="label">Style</label>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    expect(checkGroupResponsiveParity(allInline, "baseline")).toEqual([])

    const allStacked = mountHtml(`
      <div data-slot="appearance-settings-group" style="width: 320px">
        <div style="${ROW_STACKED}">
          <label data-slot="label">Text size</label>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Default</button><button>Large</button></div>
        </div>
        <div style="${ROW_STACKED}">
          <label data-slot="label">Style</label>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    expect(checkGroupResponsiveParity(allStacked, "viewport:390x844")).toEqual([])

    // Settings rows with inner <div> wrapping <label> + helper <p> (no explicit data-slot group attr).
    const nestedMixed = mountHtml(`
      <div data-testid="nested-group" style="width: 400px">
        <div style="${ROW_STACKED}">
          <div><label data-slot="label">Text size</label><p>Controls body scale</p></div>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Default</button><button>Large</button></div>
        </div>
        <div style="${ROW_INLINE}">
          <div><label data-slot="label">Style</label><p>Controls pack</p></div>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    const nestedViolations = checkGroupResponsiveParity(nestedMixed, "viewport:390x844")
    expect(nestedViolations).toHaveLength(1)
    expect(nestedViolations[0]).toMatchObject({
      stage: "viewport:390x844",
      kind: "group-responsive-parity",
      selector: 'div[data-testid="nested-group"]',
    })

    // Inner flex <label> + help <button> wrapper MUST resolve to the real outer setting row.
    const helpBtnMixed = mountHtml(`
      <div data-testid="help-btn-group" style="width: 400px">
        <div style="${ROW_STACKED}">
          <div style="display: flex; align-items: center; gap: 4px">
            <label data-slot="label">Text size</label>
            <button type="button" aria-label="Help">?</button>
          </div>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Default</button><button>Large</button></div>
        </div>
        <div style="${ROW_INLINE}">
          <div style="display: flex; align-items: center; gap: 4px">
            <label data-slot="label">Style</label>
            <button type="button" aria-label="Help">?</button>
          </div>
          <div data-slot="tabs-list" style="${TABS_STYLE}"><button>Clean</button><button>Warm</button></div>
        </div>
      </div>
    `)
    expect(checkGroupResponsiveParity(helpBtnMixed, "viewport:390x844")).toEqual([
      expect.objectContaining({
        stage: "viewport:390x844",
        kind: "group-responsive-parity",
        selector: 'div[data-testid="help-btn-group"]',
      }),
    ])
  })

  it("enforces baseline alignment for span and bare-text TabsTrigger counts while exempting pill TabsCount", () => {
    const baselineAligned = mountHtml(`
      <button data-slot="tabs-trigger" data-testid="tab-good" style="${TRIG_CENTER}">
        <span style="display: inline-flex; align-items: baseline; gap: 4px">
          <span>Active</span>
          <span style="font-size: 11px">4</span>
        </span>
      </button>
      <button data-slot="tabs-trigger" data-testid="tab-bare-good"
        style="display: inline-flex; align-items: baseline; gap: 4px; font-size: 13px">
        Active <span style="font-size: 11px">4</span>
      </button>
      <button data-slot="tabs-trigger" data-testid="tab-pill" style="${TRIG_CENTER}">
        <span>Unreads</span>
        <span data-slot="tabs-count" style="${PILL_STYLE}">12</span>
      </button>
    `)
    expect(checkTabsTriggerInlineCountBaseline(baselineAligned, "baseline")).toEqual([])

    const centeredMismatch = mountHtml(`
      <button data-slot="tabs-trigger" data-testid="tab-bad" style="${TRIG_CENTER}">
        <span>Needs you</span>
        <span style="font-size: 11px; line-height: 1">2</span>
      </button>
      <button data-slot="tabs-trigger" data-testid="tab-bare-bad" style="${TRIG_CENTER}">
        Needs you <span style="font-size: 11px; line-height: 1">2</span>
      </button>
      <button data-slot="tabs-trigger" data-testid="tab-nested-bad" style="${TRIG_CENTER}">
        <span>Needs you</span>
        <span><span style="font-size: 11px; line-height: 1">2</span></span>
      </button>
    `)
    const violations = checkTabsTriggerInlineCountBaseline(centeredMismatch, "baseline")
    expect(violations).toHaveLength(3)
    expect(violations.map((v) => v.selector)).toEqual([
      'button[data-testid="tab-bad"]',
      'button[data-testid="tab-bare-bad"]',
      'button[data-testid="tab-nested-bad"]',
    ])
  })
})
