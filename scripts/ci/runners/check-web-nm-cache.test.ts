import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { checkWebNmCache } from "./check-web-nm-cache.mjs"

describe("checkWebNmCache", () => {
  it("fails closed when required binaries or workspace node_modules are missing", () => {
    const root = mkdtempSync(join(tmpdir(), "web-nm-cache-"))
    try {
      expect(() => checkWebNmCache(root)).toThrow()
      mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
      mkdirSync(join(root, "src/web/node_modules/.bin"), { recursive: true })
      writeFileSync(join(root, "node_modules/.bin/turbo"), "#!/bin/sh\n", { mode: 0o755 })
      writeFileSync(join(root, "node_modules/.bin/wrangler"), "#!/bin/sh\n", { mode: 0o755 })
      writeFileSync(join(root, "src/web/node_modules/.bin/playwright"), "#!/bin/sh\n", { mode: 0o755 })
      expect(() => checkWebNmCache(root)).toThrow(/missing workspace node_modules/)

      for (const dir of [
        "src/web/node_modules/esbuild",
        "src/ws-do/node_modules",
        "src/queue-worker/node_modules",
        "src/api/node_modules",
        "src/shared/node_modules",
        "src/ui-perf-check/node_modules",
        "tests/utils/node_modules",
      ]) {
        mkdirSync(join(root, dir), { recursive: true })
      }
      writeFileSync(join(root, "src/web/package.json"), JSON.stringify({ name: "@alook/web" }))
      writeFileSync(join(root, "src/web/node_modules/esbuild/index.js"), "module.exports = { version: '0.28.2' }\n")
      expect(() => checkWebNmCache(root)).toThrow(/sharp/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
