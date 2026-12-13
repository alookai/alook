import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { scanWebApiImportBoundaries } from "./web-api-import-boundary-contract"

const root = resolve(import.meta.dirname, "../../..")

describe("Web-to-API import boundary AST contract", () => {
  it("enforces zero Hono/route leaks in src/web, Hono-free src/api/src/services, and no root @alook/api dependency", () => {
    const report = scanWebApiImportBoundaries(root)
    expect(report.scannedWebFiles).toBeGreaterThan(0)
    expect(report.scannedApiServiceFiles).toBeGreaterThan(0)
    expect(report.violations).toEqual([])

    const apiPkg = JSON.parse(readFileSync(resolve(root, "src/api/package.json"), "utf8")) as {
      exports?: Record<string, unknown>
    }
    expect(Object.keys(apiPkg.exports ?? {}).sort()).toEqual(["./services", "./types"])
  })

  it("allows value imports of @alook/api/services and type-only imports of @alook/api/types in src/web", () => {
    const report = scanWebApiImportBoundaries(root, {
      "src/web/src/lib/valid-consumer.ts": `
        import { getApiHealthPayload } from "@alook/api/services"
        import type { AppType, ApiHealthResponse } from "@alook/api/types"
        import { type ApiEnv } from "@alook/api/types"
        export type { AppType, ApiHealthResponse, ApiEnv } from "@alook/api/types"
        export function readHealth() { return getApiHealthPayload() }
      `,
      "src/api/src/services/pure-helper.ts": `
        import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
        export const version = BUSINESS_SCHEMA_VERSION
      `,
    })

    expect(report.violations).toEqual([])
  })

  it("rejects root @alook/api imports, value imports of @alook/api/types, unauthorized subpaths, direct hono imports, and relative escapes in src/web", () => {
    const report = scanWebApiImportBoundaries(root, {
      "src/web/src/lib/bad-imports.ts": `
        import { app } from "@alook/api"
        import { AppType } from "@alook/api/types"
        import { type AppType as T, something } from "@alook/api/types"
        import { healthRoutes } from "@alook/api/routes/health"
        import type { HealthRoute } from "@alook/api/app"
        import { Hono } from "hono"
        import { hc } from "hono/client"
        import { zValidator } from "@hono/zod-validator"
        import { app as relApp } from "../../../api/src/app"
        export async function load() {
          const a = await import("@alook/api")
          const b = await import("hono/cookie")
          const c = require("@alook/api/types")
          return [app, AppType, something, healthRoutes, Hono, hc, zValidator, relApp, a, b, c]
        }
        export { something as reexported } from "@alook/api/types"
      `,
    })

    expect(report.violations.map((v) => v.specifier)).toEqual([
      "@alook/api",
      "@alook/api/types",
      "@alook/api/types",
      "@alook/api/routes/health",
      "@alook/api/app",
      "hono",
      "hono/client",
      "@hono/zod-validator",
      "../../../api/src/app",
      "@alook/api",
      "hono/cookie",
      "@alook/api/types",
      "@alook/api/types",
    ])
  })

  it("rejects Hono runtime or route/app imports inside src/api/src/services", () => {
    const report = scanWebApiImportBoundaries(root, {
      "src/api/src/services/leaky-service.ts": `
        import { Hono } from "hono"
        import { app } from "../app"
        import { healthRoutes } from "../routes/health"
        import { communityContractMiddleware } from "../middleware/community-contract"
        export const leaked = [Hono, app, healthRoutes, communityContractMiddleware]
      `,
    })

    expect(report.violations.map((v) => v.specifier)).toEqual([
      "hono",
      "../app",
      "../routes/health",
      "../middleware/community-contract",
    ])
  })

  it.each([
    [
      "standalone ../middleware import",
      "src/api/src/services/only-middleware.ts",
      `import { communityContractMiddleware } from "../middleware/community-contract"\nexport const mw = communityContractMiddleware\n`,
      "../middleware/community-contract",
    ],
    [
      "standalone ../factory import",
      "src/api/src/services/only-factory.ts",
      `import { apiFactory } from "../factory"\nexport const f = apiFactory\n`,
      "../factory",
    ],
    [
      "standalone nested ../../factory import",
      "src/api/src/services/nested/deep-factory.ts",
      `import { apiFactory } from "../../factory"\nexport const f = apiFactory\n`,
      "../../factory",
    ],
    [
      "standalone @alook/api root self-import",
      "src/api/src/services/only-api-root.ts",
      `import { app } from "@alook/api"\nexport const a = app\n`,
      "@alook/api",
    ],
    [
      "standalone @alook/api/types self-import",
      "src/api/src/services/only-api-types.ts",
      `import type { AppType } from "@alook/api/types"\nexport type T = AppType\n`,
      "@alook/api/types",
    ],
    [
      "standalone parent .. index import",
      "src/api/src/services/only-parent-index.ts",
      `import worker from ".."\nexport const w = worker\n`,
      "..",
    ],
  ])("catches %s without prefilter bypass", (_label, filePath, source, expectedSpecifier) => {
    const report = scanWebApiImportBoundaries(root, { [filePath]: source })
    expect(report.violations).toHaveLength(1)
    expect(report.violations[0]?.specifier).toBe(expectedSpecifier)
  })
})
