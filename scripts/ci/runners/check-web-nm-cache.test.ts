import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { checkWebNmCache } from "./check-web-nm-cache.mjs"

function seedBaseWorkspace(root: string) {
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
  mkdirSync(join(root, "src/web/node_modules/.bin"), { recursive: true })
  writeFileSync(join(root, "node_modules/.bin/turbo"), "#!/bin/sh\n", { mode: 0o755 })
  writeFileSync(join(root, "node_modules/.bin/wrangler"), "#!/bin/sh\n", { mode: 0o755 })
  writeFileSync(join(root, "src/web/node_modules/.bin/playwright"), "#!/bin/sh\n", { mode: 0o755 })
  for (const dir of [
    "src/web/node_modules/esbuild",
    "src/web/node_modules/sharp",
    "src/web/node_modules/wrangler/node_modules/workerd",
    "src/web/node_modules/wrangler/node_modules/miniflare/node_modules/better-sqlite3",
    "src/ws-do/node_modules",
    "src/queue-worker/node_modules/@alook/shared",
    "src/api/node_modules",
    "src/shared/node_modules",
    "src/sdk/node_modules/@alook/shared",
    "src/ui-perf-check/node_modules/typescript",
    "tests/utils/node_modules",
  ]) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  writeFileSync(join(root, "src/web/package.json"), JSON.stringify({ name: "@alook/web" }))
  writeFileSync(join(root, "src/queue-worker/package.json"), JSON.stringify({ name: "@alook/queue-worker" }))
  writeFileSync(join(root, "src/queue-worker/node_modules/@alook/shared/index.js"), "module.exports = {}\n")
  writeFileSync(join(root, "src/sdk/package.json"), JSON.stringify({ name: "@alook/sdk" }))
  writeFileSync(join(root, "src/sdk/node_modules/@alook/shared/index.js"), "module.exports = {}\n")
  writeFileSync(join(root, "src/ui-perf-check/package.json"), JSON.stringify({ name: "@alook/ui-perf-check" }))
  writeFileSync(join(root, "src/ui-perf-check/node_modules/typescript/index.js"), "module.exports = {}\n")
  writeFileSync(join(root, "src/web/node_modules/sharp/index.js"), "module.exports = () => ({})\n")
  writeFileSync(join(root, "src/web/node_modules/wrangler/index.js"), "module.exports = {}\n")
  writeFileSync(join(root, "src/web/node_modules/wrangler/node_modules/miniflare/index.js"), "module.exports = {}\n")
  writeFileSync(
    join(root, "src/web/node_modules/wrangler/node_modules/miniflare/node_modules/better-sqlite3/index.js"),
    "module.exports = class Database { close() {} }\n",
  )
}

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
        "src/sdk/node_modules",
        "src/ui-perf-check/node_modules",
        "tests/utils/node_modules",
      ]) {
        mkdirSync(join(root, dir), { recursive: true })
      }
      writeFileSync(join(root, "src/web/package.json"), JSON.stringify({ name: "@alook/web" }))
      writeFileSync(join(root, "src/web/node_modules/esbuild/index.js"), "module.exports = { version: '0.28.2' }\n")
      expect(() => checkWebNmCache(root)).toThrow(/esbuild module is incomplete/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("verifies esbuild.transformSync execution and workerd execute permissions", () => {
    const brokenEsbuildRoot = mkdtempSync(join(tmpdir(), "web-nm-cache-esbuild-"))
    const execRoot = mkdtempSync(join(tmpdir(), "web-nm-cache-exec-"))
    try {
      seedBaseWorkspace(brokenEsbuildRoot)
      writeFileSync(
        join(brokenEsbuildRoot, "src/web/node_modules/esbuild/index.js"),
        "module.exports = { version: '0.28.2', transformSync() { throw new Error('missing platform binary') } }\n",
      )
      expect(() => checkWebNmCache(brokenEsbuildRoot)).toThrow(/missing platform binary/)

      seedBaseWorkspace(execRoot)
      const workerdBin = join(execRoot, "src/web/node_modules/wrangler/node_modules/workerd/workerd-bin")
      writeFileSync(workerdBin, "#!/bin/sh\n", { mode: 0o755 })
      writeFileSync(
        join(execRoot, "src/web/node_modules/wrangler/node_modules/workerd/index.js"),
        `module.exports = { default: ${JSON.stringify(workerdBin)} }\n`,
      )
      writeFileSync(
        join(execRoot, "src/web/node_modules/esbuild/index.js"),
        "module.exports = { version: '0.28.2', transformSync() { return { code: 'const x = 1;' } } }\n",
      )
      if (process.platform !== "win32") {
        chmodSync(workerdBin, 0o644)
        expect(() => checkWebNmCache(execRoot)).toThrow(/missing or non-executable workerd binary/)
        chmodSync(workerdBin, 0o755)
      }

      expect(() => checkWebNmCache(execRoot)).not.toThrow()
    } finally {
      rmSync(brokenEsbuildRoot, { recursive: true, force: true })
      rmSync(execRoot, { recursive: true, force: true })
    }
  })
})
