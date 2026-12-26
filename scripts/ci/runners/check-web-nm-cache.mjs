import { accessSync, constants, existsSync } from "node:fs"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const REQUIRED_BINS = [
  "node_modules/.bin/turbo",
  "node_modules/.bin/wrangler",
  "src/web/node_modules/.bin/playwright",
]

const REQUIRED_DIRS = [
  "src/web/node_modules",
  "src/ws-do/node_modules",
  "src/queue-worker/node_modules",
  "src/api/node_modules",
  "src/shared/node_modules",
  "src/sdk/node_modules",
  "src/ui-perf-check/node_modules",
  "tests/utils/node_modules",
]

export function checkWebNmCache(root = process.cwd()) {
  for (const rel of REQUIRED_BINS) {
    accessSync(resolve(root, rel), constants.X_OK)
  }
  for (const rel of REQUIRED_DIRS) {
    if (!existsSync(resolve(root, rel))) {
      throw new Error(`missing workspace node_modules: ${rel}`)
    }
  }
  const webReq = createRequire(resolve(root, "src/web/package.json"))
  const esbuild = webReq("esbuild")
  if (!esbuild?.version || typeof esbuild.transformSync !== "function") {
    throw new Error("esbuild module is incomplete")
  }
  const transformed = esbuild.transformSync("const x: number = 1", { loader: "ts" })
  if (typeof transformed?.code !== "string") {
    throw new Error("esbuild binary transform failed")
  }
  const sharp = webReq("sharp")
  if (typeof sharp !== "function") throw new Error("sharp module is incomplete")
  const queueWorkerReq = createRequire(resolve(root, "src/queue-worker/package.json"))
  queueWorkerReq.resolve("@alook/shared")
  const sdkReq = createRequire(resolve(root, "src/sdk/package.json"))
  sdkReq.resolve("@alook/shared")
  const uiPerfReq = createRequire(resolve(root, "src/ui-perf-check/package.json"))
  uiPerfReq.resolve("typescript")
  const wranglerReq = createRequire(webReq.resolve("wrangler"))
  const workerdBin = wranglerReq("workerd")?.default
  if (typeof workerdBin !== "string") {
    throw new Error(`missing workerd binary: ${String(workerdBin)}`)
  }
  try {
    accessSync(workerdBin, process.platform === "win32" ? constants.F_OK : constants.X_OK)
  } catch {
    throw new Error(`missing or non-executable workerd binary: ${workerdBin}`)
  }
  const miniflareReq = createRequire(wranglerReq.resolve("miniflare"))
  const Database = miniflareReq("better-sqlite3")
  const db = new Database(":memory:")
  db.close()
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    checkWebNmCache(process.argv[2] ? resolve(process.argv[2]) : process.cwd())
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }
}
