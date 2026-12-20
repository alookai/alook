import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { availableParallelism, constants, getPriority, setPriority, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

const DEFAULT_SLOTS = 2
const BELOW_NORMAL_PRIORITY = constants.priority.PRIORITY_BELOW_NORMAL
const SLOT_DIR_NAME = "alook-local-check-slots"
const SLOT_HELD_ENV = "ALOOK_LOCAL_CHECK_SLOT_HELD"
const CLEANUP_SIGNALS = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"]

export function isLocalGuardActive(env = process.env) {
  return env.CI !== "true" && env.CI !== "1" && env.ALOOK_LOCAL_CHECK_SLOTS !== "0"
}

export function resolveLocalCheckSlots(env = process.env, override) {
  const raw = override ?? env.ALOOK_LOCAL_CHECK_SLOTS
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim())) return Number(raw.trim())
  return DEFAULT_SLOTS
}

export function localEslintConcurrency(env = process.env, cpus = availableParallelism()) {
  return isLocalGuardActive(env) ? String(Math.min(4, Math.max(2, Math.floor(cpus / 2)))) : "auto"
}

export function lowerLocalPriority(priority = BELOW_NORMAL_PRIORITY, { env = process.env } = {}) {
  if (!isLocalGuardActive(env)) return false
  try {
    if (getPriority(0) < priority) setPriority(0, priority)
    return true
  } catch {
    return false
  }
}

export function resolveLocalSlotDir(root = process.cwd(), { env = process.env } = {}) {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: root, env: isolatedRepositoryGitEnvironment(env), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim()
    if (commonDir) {
      const resolved = resolve(root, commonDir)
      try { return join(realpathSync(resolved), SLOT_DIR_NAME) } catch { return join(resolved, SLOT_DIR_NAME) }
    }
  } catch {}
  return join(tmpdir(), SLOT_DIR_NAME)
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

function rethrowSignal(signal) {
  if (process.platform !== "win32") {
    try { process.kill(process.pid, signal); return } catch {}
  }
  process.exit(signal === "SIGINT" ? 130 : 143)
}

function reclaimIfStale(slotPath, staleCorruptMs) {
  let raw
  try { raw = readFileSync(slotPath, "utf8") } catch (error) { return error?.code === "ENOENT" }
  let pid = null
  try {
    const parsed = JSON.parse(raw)
    if (Number.isSafeInteger(parsed?.pid) && parsed.pid > 1) pid = parsed.pid
  } catch {}
  if (pid !== null && isProcessAlive(pid)) return false
  if (pid === null) {
    try { if (Date.now() - statSync(slotPath).mtimeMs < staleCorruptMs) return false } catch (error) { return error?.code === "ENOENT" }
  }
  try {
    if (readFileSync(slotPath, "utf8") !== raw) return false
    unlinkSync(slotPath)
    return true
  } catch (error) {
    return error?.code === "ENOENT"
  }
}

export async function withLocalCheckSlot(
  fn,
  { root = process.cwd(), label = "check", slots, slotDir, env = process.env, pollMs = 200, warnAfterMs = 500, staleCorruptMs = 5_000 } = {},
) {
  if (!isLocalGuardActive(env)) return await fn()
  lowerLocalPriority(BELOW_NORMAL_PRIORITY, { env })
  if (env[SLOT_HELD_ENV] === "1") return await fn()

  const count = resolveLocalCheckSlots(env, slots)
  const dir = slotDir ?? resolveLocalSlotDir(root, { env })
  mkdirSync(dir, { recursive: true })
  const payload = JSON.stringify({ pid: process.pid, token: randomUUID(), startedAt: Date.now(), label })

  const tryAcquire = () => {
    for (let index = 0; index < count; index += 1) {
      const slotPath = join(dir, `slot-${index}.lock`)
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try { writeFileSync(slotPath, payload, { flag: "wx" }); return slotPath } catch (error) {
          if (error?.code === "EPERM" || error?.code === "EBUSY" || error?.code === "EACCES") break
          if (error?.code !== "EEXIST") throw error
          if (attempt === 0 && reclaimIfStale(slotPath, staleCorruptMs)) continue
          break
        }
      }
    }
    return null
  }

  let slotPath = tryAcquire()
  const waitStart = Date.now()
  let warned = false
  while (!slotPath) {
    await new Promise((done) => setTimeout(done, pollMs))
    slotPath = tryAcquire()
    if (!slotPath && !warned && Date.now() - waitStart >= warnAfterMs) {
      warned = true
      process.stderr.write(`[local-guard] waiting for free slot (${count}/${count} busy, ${label})...\n`)
    }
  }

  let released = false
  const release = () => {
    if (released) return
    released = true
    try { if (readFileSync(slotPath, "utf8") === payload) unlinkSync(slotPath) } catch {}
  }
  const onSignal = (signal) => {
    release()
    process.off(signal, onSignal)
    if (process.listenerCount(signal) === 0) rethrowSignal(signal)
  }
  process.once("exit", release)
  for (const signal of CLEANUP_SIGNALS) process.on(signal, onSignal)

  const prevHeld = env[SLOT_HELD_ENV]
  env[SLOT_HELD_ENV] = "1"
  try {
    return await fn()
  } finally {
    if (prevHeld === undefined) delete env[SLOT_HELD_ENV]
    else env[SLOT_HELD_ENV] = prevHeld
    process.off("exit", release)
    for (const signal of CLEANUP_SIGNALS) process.off(signal, onSignal)
    release()
  }
}

export function runEslintCli(argv = process.argv.slice(2), { env = process.env, execute = spawnSync } = {}) {
  if (argv[0] !== "--eslint" || !argv[1]) throw new Error("Usage: local-resource-guard.mjs --eslint <eslint-bin> [args...]")
  lowerLocalPriority(BELOW_NORMAL_PRIORITY, { env })
  const [, eslintBin, ...rest] = argv
  const result = execute(
    process.execPath,
    ["--max-old-space-size=4096", eslintBin, "--concurrency", localEslintConcurrency(env), ...rest],
    { env, stdio: "inherit" },
  )
  if (result.error) throw result.error
  return result.signal ? { signal: result.signal, status: null } : { signal: null, status: result.status ?? 1 }
}

const isMainEntry = Boolean(process.argv[1]) && (
  process.platform === "win32"
    ? resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
    : resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)

if (isMainEntry) {
  const outcome = runEslintCli()
  if (outcome.signal) rethrowSignal(outcome.signal)
  else process.exitCode = outcome.status ?? 1
}
