import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { analyzeSurfaceCoverage } from "../../../../../scripts/ui-perf-check/surface-inventory.mjs"
import { ALL_DECLARED_SURFACES } from "../../../../../scripts/ui-perf-check/runtime-probe.mjs"

const repoRoot = resolve(import.meta.dirname, "../../../../..")

describe("ui-perf interactive surface AST auto-discovery contract", () => {
  it("keeps every community Dialog/AlertDialog/Drawer/Popover/Sheet/SwipePopup and /c route covered without backlog growth or stale entries", () => {
    const result = analyzeSurfaceCoverage(repoRoot, {
      declaredRuntimeSurfaces: ALL_DECLARED_SURFACES,
    })

    expect(result.summary.totalDiscovered).toBeGreaterThan(0)
    expect(result.hazards).toEqual([])
  })
})
