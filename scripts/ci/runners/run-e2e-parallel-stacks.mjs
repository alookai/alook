#!/usr/bin/env node
import { spawn } from "node:child_process"
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { E2E_PORT_OFFSET_STEP } from "./e2e-shards.mjs"

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url))

export function buildStackEnvironment({
  root = REPO_ROOT,
  baseEnv = process.env,
  stack,
  blobRoot = resolve(root, "src/web/blob-report"),
  resultsRoot = resolve(root, "src/web/test-results"),
}) {
  const offset = stack.port_offset
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error(`Invalid stack port_offset: ${String(offset)}`)
  }
  const webUrl = `http://localhost:${3000 + offset}`
  return {
    ...baseEnv,
    ALOOK_E2E_PORT_OFFSET: String(offset),
    BETTER_AUTH_URL: webUrl,
    ALOOK_E2E_TEST_RESULTS_DIR: resolve(resultsRoot, `stack-${stack.index}`),
    ALOOK_E2E_ZONES: JSON.stringify(stack.zones ?? ["web", "api"]),
    PLAYWRIGHT_BLOB_OUTPUT_DIR: resolve(blobRoot, `stack-${stack.index}`),
    PLAYWRIGHT_BLOB_OUTPUT_NAME: `report-stack-${stack.index}.zip`,
  }
}

export function prepareStackStateCopies({ root = REPO_ROOT, stacks, masterStateDir = resolve(root, "src/web/.wrangler/state") }) {
  if (!existsSync(masterStateDir)) {
    throw new Error(`Master E2E D1 state directory does not exist: ${masterStateDir}`)
  }
  for (const stack of stacks) {
    if (stack.port_offset === 0) continue
    const targetDir = resolve(root, `src/web/.wrangler/state-e2e-${stack.port_offset}`)
    rmSync(targetDir, { recursive: true, force: true })
    cpSync(masterStateDir, targetDir, { recursive: true })
  }
}

function prefixStream(stream, prefix, target) {
  let buffered = ""
  stream.on("data", (chunk) => {
    buffered += chunk.toString("utf8")
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) target.write(`${prefix} ${line}\n`)
  })
  stream.on("end", () => {
    if (buffered.length > 0) target.write(`${prefix} ${buffered}\n`)
  })
}

function spawnCommand(command, args, { cwd, env, prefix }) {
  return new Promise((resolveRun) => {
    const startedAt = Date.now()
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    prefixStream(child.stdout, prefix, process.stdout)
    prefixStream(child.stderr, prefix, process.stderr)
    child.once("error", (error) => {
      resolveRun({ code: 1, signal: null, durationMs: Date.now() - startedAt, error })
    })
    child.once("close", (code, signal) => {
      resolveRun({ code: code ?? 1, signal, durationMs: Date.now() - startedAt })
    })
  })
}

async function runStackTeardown(root, env, prefix, exec) {
  return exec(
    "pnpm",
    [
      "--filter", "@alook/web", "exec", "tsx", "-e",
      'import teardown from "./src/test/e2e-ui/_setup/global-teardown.ts"; teardown().catch(error => { console.error(error); process.exitCode = 1 })',
    ],
    { cwd: root, env, prefix: `${prefix}:teardown` },
  )
}

export async function runParallelStacks({
  root = REPO_ROOT,
  stacks,
  baseEnv = process.env,
  blobRoot = resolve(root, "src/web/blob-report"),
  logRoot = resolve(root, "src/web/e2e-service-logs"),
  resultsRoot = resolve(root, "src/web/test-results"),
  teardownOnly = false,
  exec = spawnCommand,
}) {
  if (!Array.isArray(stacks) || stacks.length === 0) {
    throw new Error("runParallelStacks requires at least one stack")
  }
  const normalized = stacks.map((stack, index) => ({
    index: stack.index ?? index,
    port_offset: stack.port_offset ?? index * E2E_PORT_OFFSET_STEP,
    specs: stack.specs,
    zones: stack.zones ?? JSON.parse(baseEnv.ALOOK_E2E_ZONES ?? '["web","api"]'),
  }))

  if (teardownOnly) {
    await Promise.all(normalized.map((stack) => {
      const env = buildStackEnvironment({ root, baseEnv, stack, blobRoot, resultsRoot })
      return runStackTeardown(root, env, `[stack-${stack.index}:+${stack.port_offset}]`, exec)
    }))
    return []
  }

  for (const dir of [blobRoot, logRoot, resultsRoot]) {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
  }

  if (baseEnv.ALOOK_E2E_PREBUILT_DB === "1") {
    prepareStackStateCopies({ root, stacks: normalized })
  }

  return Promise.all(normalized.map(async (stack) => {
    const prefix = `[stack-${stack.index}:+${stack.port_offset}]`
    const env = buildStackEnvironment({ root, baseEnv, stack, blobRoot, resultsRoot })
    mkdirSync(env.PLAYWRIGHT_BLOB_OUTPUT_DIR, { recursive: true })
    try {
      const outcome = await exec(
        "pnpm",
        ["--filter", "@alook/web", "exec", "playwright", "test", ...stack.specs],
        { cwd: root, env, prefix },
      )
      return { stack, ...outcome }
    } finally {
      await runStackTeardown(root, env, prefix, exec)
    }
  }))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const teardownOnly = argv.includes("--teardown-only")
  const unknown = argv.filter((arg) => arg !== "--teardown-only")
  if (unknown.length > 0) {
    console.error(`Unknown argument: ${unknown[0]}`)
    process.exit(1)
  }
  const rawStacks = process.env.E2E_SHARD_STACKS
  if (!rawStacks) {
    console.error("E2E_SHARD_STACKS is required")
    process.exit(1)
  }
  runParallelStacks({ stacks: JSON.parse(rawStacks), teardownOnly })
    .then((results) => {
      if (teardownOnly) return
      const failed = results.filter((entry) => entry.code !== 0)
      for (const entry of results) {
        console.log(
          `[e2e-parallel-stacks] stack=${entry.stack.index} offset=+${entry.stack.port_offset} specs=${entry.stack.specs.length} exit=${entry.code} duration=${(entry.durationMs / 1000).toFixed(1)}s`,
        )
      }
      if (failed.length > 0) process.exitCode = failed[0].code || 1
    })
    .catch((error) => {
      console.error(error)
      process.exit(1)
    })
}
