import rawTooltip from "./tooltip.tsx?raw"
import { describe, expect, it } from "vitest"

describe("Tooltip stacking contract", () => {
  it("layers the tooltip positioner above popovers (z-60) and dropdown menus (z-70) without intercepting pointer clicks", () => {
    expect(rawTooltip).toContain('className="pointer-events-none isolate z-80"')
    expect(rawTooltip).toContain("pointer-events-none z-50")
    expect(rawTooltip).toContain("closeDelay = 0")
    expect(rawTooltip).toContain("timeout = 400")
    expect(rawTooltip).not.toContain('className="isolate z-50"')
  })
})
