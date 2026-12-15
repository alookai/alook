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
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
