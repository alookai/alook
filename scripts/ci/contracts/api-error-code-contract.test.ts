import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  loadApiUncoded4xxRatchet,
  scanApiErrorCodesInSource,
  validateApiErrorCodeContract,
  type ApiUncoded4xxRatchet,
} from "./api-error-code-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("api error code static contract (uncoded 4xx ratchet + UPPER_SNAKE_CASE ban)", () => {
  it("matches the live src/api/src ratchet baseline with zero violations", () => {
    const ratchet = loadApiUncoded4xxRatchet(REPO_ROOT)
    const report = validateApiErrorCodeContract(REPO_ROOT, ratchet)
    expect(report.scannedFileCount).toBeGreaterThan(40)
    expect(report.violations).toEqual([])
  })

  it("rejects new uncoded 4xx responses and accepts canonical apiError / apiErrorResponse calls", () => {
    const emptyRatchet: ApiUncoded4xxRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxUncoded4xxByFile: {},
      legacyUpperErrorCodes: [],
    }
    const redReport = validateApiErrorCodeContract(REPO_ROOT, emptyRatchet, {
      filesOverride: [{
        file: "src/api/src/routes/example.ts",
        source: 'export const h = (c: any) => c.json({ error: "not found" }, 404)',
      }],
    })
    expect(redReport.violations).toHaveLength(1)
    expect(redReport.violations[0]).toContain("Unratcheted file")

    const greenReport = validateApiErrorCodeContract(REPO_ROOT, emptyRatchet, {
      filesOverride: [{
        file: "src/api/src/routes/example.ts",
        source: [
          'export const h1 = (c: any) => apiError(c, 404, "item_not_found", "item not found")',
          'export const h2 = () => apiErrorResponse(400, "invalid_slug", "invalid slug")',
          'export const h3 = (c: any) => c.json({ error: "already exists", code: "item_exists" }, 409)',
        ].join("\n"),
      }],
    })
    expect(greenReport.violations).toEqual([])
  })

  it("blocks new UPPER_SNAKE_CASE error codes while permitting frozen external compat codes", () => {
    const emptyRatchet: ApiUncoded4xxRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxUncoded4xxByFile: {},
      legacyUpperErrorCodes: [],
    }
    const redReport = validateApiErrorCodeContract(REPO_ROOT, emptyRatchet, {
      filesOverride: [{
        file: "src/api/src/routes/example.ts",
        source: 'export const h = (c: any) => apiError(c, 400, "BRAND_NEW_UPPER_CODE", "bad")',
      }],
    })
    expect(redReport.violations).toHaveLength(1)
    expect(redReport.violations[0]).toContain("BRAND_NEW_UPPER_CODE")

    const greenExternal = validateApiErrorCodeContract(REPO_ROOT, emptyRatchet, {
      filesOverride: [{
        file: "src/api/src/routes/example.ts",
        source: 'export const h = (c: any) => c.json({ error: "offline", code: "MACHINE_OFFLINE" }, 409)',
      }],
    })
    expect(greenExternal.violations).toEqual([])
  })

  it("enforces monotonic tightening and rejects stale entries in the ratchet", () => {
    const staleRatchet: ApiUncoded4xxRatchet = {
      schemaVersion: 1,
      policy: "test",
      maxUncoded4xxByFile: { "src/api/src/routes/example.ts": 2 },
      legacyUpperErrorCodes: ["OLD_REMOVED_CODE"],
    }
    const report = validateApiErrorCodeContract(REPO_ROOT, staleRatchet, {
      filesOverride: [{
        file: "src/api/src/routes/example.ts",
        source: 'export const h = (c: any) => c.json({ error: "bad" }, 400)',
      }],
    })
    expect(report.violations.some((v) => v.includes("can be tightened"))).toBe(true)
    expect(report.violations.some((v) => v.includes("OLD_REMOVED_CODE"))).toBe(true)
    expect(scanApiErrorCodesInSource("src/api/src/routes/example.ts", "export const ok = 1").uncoded4xxCount).toBe(0)
  })
})
