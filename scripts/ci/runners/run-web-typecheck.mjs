import { spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isMainEntry, withLocalCheckSlot } from "./local-resource-guard.mjs"
import { ensureParaglide } from "../../../src/web/scripts/ensure-paraglide.mjs"

const ROOT = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)))
const WEB_DIR = join(ROOT, "src/web")
const DEFAULT_TSC_BIN = join(ROOT, "node_modules/typescript/bin/tsc")
export const DEFAULT_HEAP_MB = 6144

export const WEB_TYPECHECK_SHARDS = Object.freeze({
  app: "tsconfig.json",
  "tests-ui": "tsconfig.tests-ui.json",
  "tests-lib": "tsconfig.tests-lib.json",
  "tests-core": "tsconfig.tests-core.json",
})

export function buildTypecheckEnv(baseEnv = process.env, heapMb = DEFAULT_HEAP_MB) {
  const existing = (baseEnv.NODE_OPTIONS ?? "").trim()
  const flag = `--max-old-space-size=${heapMb}`
  const nodeOptions = /(?:^|\s)--max-old-space-size(?:=|\s)/.test(existing)
    ? existing
    : existing
      ? `${existing} ${flag}`
      : flag
  return { ...baseEnv, NODE_OPTIONS: nodeOptions }
}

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
  let all = false
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--all") {
      all = true
    } else if (arg.startsWith("--shard=")) {
      shardRaw = arg.slice("--shard=".length)
    } else if (arg === "--shard") {
      shardRaw = argv[index + 1]
      index++
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (all) {
    if (shardRaw !== null) throw new Error("Cannot combine --all with --shard")
    return "all"
  }
  return parseShardName(shardRaw)
}

export function runWebTypecheckShard(
  shard,
  {
    execute = spawnSync,
    webDir = WEB_DIR,
    tscBin = DEFAULT_TSC_BIN,
    env = process.env,
    heapMb = DEFAULT_HEAP_MB,
    prepareMessages = webDir === WEB_DIR && execute === spawnSync ? () => ensureParaglide(webDir) : null,
  } = {},
) {
  const validShard = parseShardName(shard)
  const configFile = WEB_TYPECHECK_SHARDS[validShard]
  if (!existsSync(tscBin)) {
    throw new Error(`Missing TypeScript compiler binary: ${tscBin}`)
  }
  if (prepareMessages) prepareMessages()
  const result = execute(
    process.execPath,
    [tscBin, "--noEmit", "-p", configFile],
    { cwd: webDir, stdio: "inherit", env: buildTypecheckEnv(env, heapMb) },
  )
  if (result.error) throw result.error
  if (result.signal) return { signal: result.signal, status: null }
  return { signal: null, status: result.status ?? 1 }
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    runShard = runWebTypecheckShard,
    log = console.log,
    writeErr,
    setExitCode,
    env = process.env,
    slotDir,
    slots,
    probeMemory,
    maxPressureWaitMs,
    pressurePollMs,
  } = {},
) {
  const target = parseCliArgs(argv)
  const shards = target === "all" ? Object.keys(WEB_TYPECHECK_SHARDS) : [target]
  const emitErr = writeErr ?? ((text) => process.stderr.write(text))
  const applyExitCode = setExitCode ?? ((code) => {
    process.exitCode = code
  })
  return await withLocalCheckSlot(
    () => {
      let outcome = { signal: null, status: 0 }
      for (const shard of shards) {
        log(`Typechecking @alook/web shard ${shard}: ${WEB_TYPECHECK_SHARDS[shard]}`)
        outcome = runShard(shard, { env })
        if (outcome.signal) {
          emitErr(`TypeScript shard ${shard} terminated by signal ${outcome.signal}\n`)
          applyExitCode(1)
          return outcome
        }
        if ((outcome.status ?? 1) !== 0) {
          applyExitCode(outcome.status ?? 1)
          return outcome
        }
      }
      applyExitCode(0)
      return outcome
    },
    {
      root: ROOT,
      label: `web:typecheck:${target}`,
      env,
      slotDir,
      slots,
      probeMemory,
      maxPressureWaitMs,
      pressurePollMs,
    },
  )
}

if (isMainEntry(import.meta.url)) await runCli()
