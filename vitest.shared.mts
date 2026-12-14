import path from "node:path"
import { defineConfig } from "vitest/config"

const isCi = Boolean(process.env.CI && process.env.CI !== "0" && process.env.CI !== "false")
export const fsModuleCachePath = process.env.VITEST_FS_MODULE_CACHE_PATH?.trim()
  || path.resolve(import.meta.dirname, "node_modules/.cache/vitest-fs-cache")

export default defineConfig({
  test: {
    globals: true,
    css: { include: [/\?raw(?:&|$)/] },
    environment: "node",
    fsModuleCache: true,
    fsModuleCachePath,
    ...(isCi ? { silent: "passed-only" as const } : {}),
  },
})
