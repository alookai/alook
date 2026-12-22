import { resolve } from "node:path"
import { gzipSync } from "node:zlib"
import esbuild from "esbuild"
import { describe, expect, it } from "vitest"

// True shipped client graph = collector.ts + client-core.ts (NO client redaction/helper hidden in external).
// Only baseline shared leaves already present on every Web route stay external.
const TRUE_CLIENT_BUNDLE_MAX_GZ_BYTES = 4096 // 4.00 KiB ceiling above true ~3.87 KiB gz combined bundle

describe("Web client error collector bundle budget", () => {
  it("bundles the true shipped client graph (collector + client redaction core) within a tight gzip ceiling with zero zod or server-only code", () => {
    const entry = resolve(import.meta.dirname, "../../../shared/src/client-errors/collector.ts")
    const result = esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      minify: true,
      format: "esm",
      external: [
        "../business-schema-version",
        "../mode",
      ],
      write: false,
      define: {
        "process.env.NEXT_PUBLIC_APP_VERSION": '"0.1.110"',
        "process.env.NEXT_PUBLIC_WEB_BUILD_ID": '"build-1"',
      },
    })
    const raw = result.outputFiles[0]!.contents
    const gzBytes = gzipSync(raw, { level: 9 }).length
    const text = Buffer.from(raw).toString("utf8")
    expect(gzBytes).toBeGreaterThan(2000)
    expect(gzBytes).toBeLessThanOrEqual(TRUE_CLIENT_BUNDLE_MAX_GZ_BYTES)
    expect(text).not.toContain("ZodError")
    expect(text).not.toContain('"@alook/shared"')
    expect(text).not.toContain("normalizeClientErrorEvent")
    expect(text).not.toContain("toClientErrorWaeDataPoint")
    expect(text).not.toContain("parseApiClientUserAgent")
  })
})
