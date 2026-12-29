import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { join, posix } from "node:path"
import { fileURLToPath } from "node:url"
import { ensureParaglide } from "../../../src/web/scripts/ensure-paraglide.mjs"

const ROOT = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)))
const WEB_DIR = join(ROOT, "src/web")

export const WEB_LINT_ROOTS = ["src", "scripts", "readme-capture", "app-store-capture"]

const LINT_EXTENSIONS = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/
const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  ".wrangler",
  "out",
  "build",
  "dist",
  "coverage",
])

export function parseShardSpec(raw) {
  if (typeof raw !== "string") throw new Error("Missing required --shard <index>/<total> argument")
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(raw.trim())
  if (!match) throw new Error(`Invalid --shard value: ${raw}`)
  const shard = Number(match[1])
  const total = Number(match[2])
  if (shard > total) throw new Error(`Shard index ${shard} exceeds total ${total}`)
  return { shard, total }
}

export function discoverWebLintFiles(webDir = WEB_DIR, roots = WEB_LINT_ROOTS) {
  const files = []
  function walk(absDir, relDir) {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue
      const rel = posix.join(relDir, entry.name)
      const abs = join(absDir, entry.name)
      if (entry.isDirectory()) {
        walk(abs, rel)
      } else if (entry.isFile() && LINT_EXTENSIONS.test(entry.name)) {
        files.push(rel)
      }
    }
  }
  for (const root of roots) {
    const absRoot = join(webDir, root)
    if (!existsSync(absRoot)) throw new Error(`Missing @alook/web lint root: ${root}`)
    walk(absRoot, root)
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export function selectWebLintShard(files, { shard, total }) {
  return files.filter((_, index) => index % total === shard - 1)
}

export function parseCliArgs(argv) {
  let shardRaw = null
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg.startsWith("--shard=")) {
      shardRaw = arg.slice("--shard=".length)
    } else if (arg === "--shard") {
      shardRaw = argv[index + 1]
      index++
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return parseShardSpec(shardRaw)
}

export function runWebLintShard(
  shardFiles,
  {
    execute = spawnSync,
    webDir = WEB_DIR,
    oxlintBin = join(ROOT, "node_modules/oxlint/bin/oxlint"),
    prepareMessages = webDir === WEB_DIR && execute === spawnSync ? () => ensureParaglide(webDir) : null,
  } = {},
) {
  if (prepareMessages) prepareMessages()
  const oxlintResult = execute(
    process.execPath,
    [oxlintBin, "--type-aware", "--deny-warnings", "-c", ".oxlintrc.json", ...shardFiles],
    { cwd: webDir, stdio: "inherit" },
  )
  if (oxlintResult.error) throw oxlintResult.error
  if (oxlintResult.signal) return { signal: oxlintResult.signal, status: null }
  if ((oxlintResult.status ?? 1) !== 0) return { signal: null, status: oxlintResult.status ?? 1 }
  const result = execute(
    process.execPath,
    [
      "--max-old-space-size=4096",
      "node_modules/eslint/bin/eslint.js",
      "--concurrency",
      "auto",
      "--max-warnings=0",
      "--no-warn-ignored",
      ...shardFiles,
    ],
    { cwd: webDir, stdio: "inherit" },
  )
  if (result.error) throw result.error
  if (result.signal) return { signal: result.signal, status: null }
  return { signal: null, status: result.status ?? 1 }
}

export function runCli(argv = process.argv.slice(2)) {
  const spec = parseCliArgs(argv)
  const allFiles = discoverWebLintFiles()
  if (allFiles.length === 0) throw new Error("No lintable files discovered in @alook/web")
  const shardFiles = selectWebLintShard(allFiles, spec)
  if (shardFiles.length === 0) {
    throw new Error(`Shard ${spec.shard}/${spec.total} received 0 files out of ${allFiles.length}`)
  }
  console.log(`Linting @alook/web shard ${spec.shard}/${spec.total}: ${shardFiles.length}/${allFiles.length} files`)
  const outcome = runWebLintShard(shardFiles)
  if (outcome.signal) process.kill(process.pid, outcome.signal)
  else process.exitCode = outcome.status ?? 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runCli()
