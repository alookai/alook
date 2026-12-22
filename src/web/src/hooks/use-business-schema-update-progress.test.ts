import { describe, expect, it } from "vitest"
import {
  BUSINESS_SCHEMA_PROGRESS_CAP,
  BUSINESS_SCHEMA_PROGRESS_EDGE_READY_FLOOR,
  BUSINESS_SCHEMA_PROGRESS_INITIAL,
  BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS,
  computeBusinessSchemaUpdateProgress,
} from "./use-business-schema-update-progress"

describe("computeBusinessSchemaUpdateProgress", () => {
  it("starts at the initial foothold and eases asymptotically below 90%", () => {
    expect(computeBusinessSchemaUpdateProgress(-500, false)).toBe(BUSINESS_SCHEMA_PROGRESS_INITIAL)
    expect(computeBusinessSchemaUpdateProgress(0, false)).toBe(BUSINESS_SCHEMA_PROGRESS_INITIAL)

    const at10s = computeBusinessSchemaUpdateProgress(10_000, false)
    const at25s = computeBusinessSchemaUpdateProgress(BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS, false)
    const at60s = computeBusinessSchemaUpdateProgress(60_000, false)
    const at180s = computeBusinessSchemaUpdateProgress(180_000, false)
    const at300s = computeBusinessSchemaUpdateProgress(300_000, false)
    const atExtreme = computeBusinessSchemaUpdateProgress(10_000_000, false)

    expect(BUSINESS_SCHEMA_TIMEOUT_FALLBACK_MS).toBe(25_000)
    expect(at10s).toBeGreaterThan(BUSINESS_SCHEMA_PROGRESS_INITIAL)
    expect(at25s).toBeGreaterThan(at10s)
    expect(at25s).toBeCloseTo(41.8, 1)
    expect(at60s).toBeGreaterThan(at25s)
    expect(at180s).toBeGreaterThan(at60s)
    expect(at180s).toBeGreaterThan(85)
    expect(at300s).toBeGreaterThan(at180s)
    expect(at300s).toBeLessThan(BUSINESS_SCHEMA_PROGRESS_CAP)
    expect(atExtreme).toBeLessThanOrEqual(BUSINESS_SCHEMA_PROGRESS_CAP)
  })

  it("raises progress to at least the edgeReady floor once CF edge confirms the new build while staying below 100%", () => {
    expect(computeBusinessSchemaUpdateProgress(30_000, false, true)).toBe(BUSINESS_SCHEMA_PROGRESS_EDGE_READY_FLOOR)
    expect(computeBusinessSchemaUpdateProgress(300_000, false, true)).toBeGreaterThan(BUSINESS_SCHEMA_PROGRESS_EDGE_READY_FLOOR)
    expect(computeBusinessSchemaUpdateProgress(300_000, false, true)).toBeLessThan(100)
  })

  it("fills immediately to 100% when ready regardless of elapsed time or edgeReady", () => {
    expect(computeBusinessSchemaUpdateProgress(0, true)).toBe(100)
    expect(computeBusinessSchemaUpdateProgress(15_000, true, true)).toBe(100)
    expect(computeBusinessSchemaUpdateProgress(300_000, true)).toBe(100)
  })
})
