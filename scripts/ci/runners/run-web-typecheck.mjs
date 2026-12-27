import { spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)))
const WEB_DIR = join(ROOT, "src/web")
const DEFAULT_TSC_BIN = join(ROOT, "node_modules/typescript/bin/tsc")

export const WEB_TYPECHECK_SHARDS = Object.freeze({
  app: "tsconfig.json",
  "tests-ui": "tsconfig.tests-ui.json",
  "tests-lib": "tsconfig.tests-lib.json",
  "tests-core": "tsconfig.tests-core.json",
})

export function parseShardName(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Missing required --shard <name> argument")
  }
  const shard = raw.trim()
  if (!Object.hasOwn(WEB_TYPECHECK_SHARDS, shard)) {
    const allowed = Object.keys(WEB_TYPECHECK_SHARDS).join(", ")
    throw new Error(`Invalid --shard value: ${raw} (expected one of: ${allowed})`)
  }
  return shard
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
  return parseShardName(shardRaw)
}

export function runWebTypecheckShard(
  shard,
  { execute = spawnSync, webDir = WEB_DIR, tscBin = DEFAULT_TSC_BIN } = {},
) {
  const validShard = parseShardName(shard)
  const configFile = WEB_TYPECHECK_SHARDS[validShard]
  if (!existsSync(tscBin)) {
    throw new Error(`Missing TypeScript compiler binary: ${tscBin}`)
  }
  const result = execute(
    process.execPath,
    [tscBin, "--noEmit", "-p", configFile],
    { cwd: webDir, stdio: "inherit" },
  )
  if (result.error) throw result.error
  if (result.signal) return { signal: result.signal, status: null }
  return { signal: null, status: result.status ?? 1 }
}

export function runCli(argv = process.argv.slice(2)) {
  const shard = parseCliArgs(argv)
  const configFile = WEB_TYPECHECK_SHARDS[shard]
  console.log(`Typechecking @alook/web shard ${shard}: ${configFile}`)
  const outcome = runWebTypecheckShard(shard)
  if (outcome.signal) {
    process.stderr.write(`TypeScript shard ${shard} terminated by signal ${outcome.signal}\n`)
    process.exitCode = 1
  } else {
    process.exitCode = outcome.status ?? 1
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runCli()
