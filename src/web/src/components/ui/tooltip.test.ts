import rawTooltip from "./tooltip.tsx?raw"
import { describe, expect, it } from "vitest"

describe("Tooltip stacking contract", () => {
  it("layers the tooltip positioner above popovers (z-60) and dropdown menus (z-70)", () => {
    expect(rawTooltip).toContain('className="isolate z-80"')
    expect(rawTooltip).not.toContain('className="isolate z-50"')
  })
})
