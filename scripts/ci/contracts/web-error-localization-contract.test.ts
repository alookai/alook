import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  MAX_WEB_ERRORS_LEAF_MESSAGE_IMPORTS,
  scanWebErrorsIsolationInSource,
  scanZodRawMessageInSource,
  validateWebErrorLocalization,
} from "./web-error-localization-contract"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

describe("web error localization static contracts (Zod raw message ban + lib/errors.ts isolation)", () => {
  it("passes with zero violations across live src/web/src and src/web/src/lib/errors.ts", () => {
    const report = validateWebErrorLocalization(REPO_ROOT)
    expect(report.scannedFileCount).toBeGreaterThan(200)
    expect(report.zodMessageViolations).toEqual([])
    expect(report.errorsIsolationViolations).toEqual([])
    expect(report.violations).toEqual([])
  })

  it("blocks every raw Zod issue .message read pattern while allowing structural path/code inspection", () => {
    const redCases = [
      'const msg = parsed.error.issues[0]?.message ?? "fallback"',
      "const msg = parsed.error.issues[0].message",
      "const msg = parsed.error?.issues.at(0)?.message",
      "const msg = result.error.errors[0]?.message",
      "const msgs = parsed.error.issues.map((issue) => issue.message)",
      "const msgs = parsed.error.issues.map(({ message }) => message)",
      "const first = parsed.error.errors.find((e) => Boolean(e.message))",
    ]
    for (const sample of redCases) {
      const violations = scanZodRawMessageInSource("src/web/src/components/sample.tsx", sample)
      expect(violations.length, `Expected violation for: ${sample}`).toBeGreaterThan(0)
    }

    const greenSource = `
      if (!parsed.success) {
        if (parsed.error.issues.some((issue) => issue.path.includes("limit"))) setAdvanced(true)
        const tooBig = parsed.error.issues[0]?.code === "too_big"
        return formatLocalizedError(parsed.error.issues, tooBig)
      }
    `
    expect(scanZodRawMessageInSource("src/web/src/components/sample.tsx", greenSource)).toEqual([])
  })

  it("blocks barrel Paraglide, >15 leaf imports, zod, sonner, and feature imports in lib/errors.ts", () => {
    expect(
      scanWebErrorsIsolationInSource('import * as m from "#paraglide/messages"\nexport const x = m'),
    ).toHaveLength(1)

    expect(
      scanWebErrorsIsolationInSource('import { z } from "zod"\nexport const s = z.string()'),
    ).toHaveLength(1)

    expect(
      scanWebErrorsIsolationInSource('import { toast } from "sonner"\nexport const t = toast'),
    ).toHaveLength(1)

    for (const forbidden of [
      '@/components/ui/button',
      '@/hooks/community/use-bots',
      '@/stores/community/ws-store',
      '@/lib/community/bots/bot-error-map',
      './bot-error-map',
    ]) {
      expect(
        scanWebErrorsIsolationInSource(`import { x } from "${forbidden}"\nexport const y = x`),
        `Expected isolation violation for ${forbidden}`,
      ).toHaveLength(1)
    }

    const tooManyLeaves = Array.from(
      { length: MAX_WEB_ERRORS_LEAF_MESSAGE_IMPORTS + 1 },
      (_, idx) => `import { errors_core_k${idx} } from "#paraglide/messages/errors_core_k${idx}"`,
    ).join("\n")
    expect(scanWebErrorsIsolationInSource(tooManyLeaves)).toHaveLength(1)

    const validSource = `
      import { AlookApiError } from "@alook/sdk/errors"
      import { errors_core_timeout } from "#paraglide/messages/errors_core_timeout"
      export const msg = (e: unknown) => e instanceof AlookApiError ? errors_core_timeout() : ""
    `
    expect(scanWebErrorsIsolationInSource(validSource)).toEqual([])
  })
})
