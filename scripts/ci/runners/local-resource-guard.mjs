import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { availableParallelism, constants, freemem, getPriority, setPriority, tmpdir, totalmem } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

const GIB = 1024 ** 3
const MIB = 1024 ** 2
const LOW_MEMORY_HOST_BYTES = 24 * GIB
const DEFAULT_SLOTS = 2
const DEFAULT_MIN_AVAIL_BYTES = 2048 * MIB
const DEFAULT_MAX_SWAP_BYTES = 6144 * MIB
const DEFAULT_MAX_PRESSURE_WAIT_MS = 15_000
const DEFAULT_PRESSURE_POLL_MS = 1_000
const SIZE_UNIT_MULTIPLIERS = Object.freeze({ B: 1, K: 1024, M: MIB, G: GIB })
const BELOW_NORMAL_PRIORITY = constants.priority.PRIORITY_BELOW_NORMAL
const SLOT_DIR_NAME = "alook-local-check-slots"
const SLOT_HELD_ENV = "ALOOK_LOCAL_CHECK_SLOT_HELD"
const CLEANUP_SIGNALS = process.platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"]

export function isLocalGuardActive(env = process.env) {
  return env.CI !== "true" && env.CI !== "1" && env.ALOOK_LOCAL_CHECK_SLOTS !== "0"
}

export function resolveLocalCheckSlots(env = process.env, override, totalBytes = totalmem()) {
  const raw = override ?? env.ALOOK_LOCAL_CHECK_SLOTS
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim())) return Number(raw.trim())
  return totalBytes <= LOW_MEMORY_HOST_BYTES ? 1 : DEFAULT_SLOTS
}

function parsePositiveMbEnv(raw, fallbackBytes) {
  if (typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim())) return Number(raw.trim()) * MIB
  return fallbackBytes
}

function parseDarwinMemory(execSyncFn, fallbackFree) {
  let availableBytes = fallbackFree()
  try {
    const vmStat = execSyncFn("vm_stat", [], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    })
    const pageSizeMatch = vmStat.match(/page size of (\d+) bytes/i)
    if (pageSizeMatch) {
      const pageSize = Number(pageSizeMatch[1])
      const readPages = (name) => Number(vmStat.match(new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m"))?.[1] ?? 0)
      const pages = readPages("free") + readPages("inactive") + readPages("speculative") + readPages("purgeable")
      if (pageSize > 0 && pages > 0) availableBytes = pages * pageSize
    }
  } catch {}
  let swapUsedBytes = null
  try {
    const swapRaw = execSyncFn("sysctl", ["-n", "vm.swapusage"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    })
    const match = swapRaw.match(/used\s*=\s*(\d+(?:[.,]\d+)?)\s*([BKMG])/i)
    if (match) {
      swapUsedBytes = Math.round(Number(match[1].replace(",", ".")) * SIZE_UNIT_MULTIPLIERS[match[2].toUpperCase()])
    }
  } catch {}
  return { availableBytes, swapUsedBytes }
}

function parseLinuxMemory(readFileFn, fallbackFree) {
  let availableBytes = fallbackFree()
  let swapUsedBytes = null
  try {
    const meminfo = readFileFn("/proc/meminfo", "utf8")
    const readKb = (key) => {
      const match = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m"))
      return match ? Number(match[1]) * 1024 : null
    }
    const avail = readKb("MemAvailable")
    if (avail !== null) availableBytes = avail
    const swapTotal = readKb("SwapTotal")
    const swapFree = readKb("SwapFree")
    if (swapTotal !== null && swapFree !== null) swapUsedBytes = Math.max(0, swapTotal - swapFree)
  } catch {}
  return { availableBytes, swapUsedBytes }
}

export function probeLocalMemoryPressure({
  platform = process.platform,
  execFileSync: execSyncFn = execFileSync,
  readFileSync: readFileFn = readFileSync,
  freemem: freememFn = freemem,
  totalmem: totalmemFn = totalmem,
} = {}) {
  const totalBytes = totalmemFn()
  if (platform === "darwin") return { totalBytes, ...parseDarwinMemory(execSyncFn, freememFn) }
  if (platform === "linux") return { totalBytes, ...parseLinuxMemory(readFileFn, freememFn) }
  return { totalBytes, availableBytes: freememFn(), swapUsedBytes: null }
}

export function isMemoryUnderPressure(
  snapshot,
  { minAvailBytes = DEFAULT_MIN_AVAIL_BYTES, maxSwapBytes = DEFAULT_MAX_SWAP_BYTES } = {},
) {
  if (!snapshot) return false
  const lowAvail = typeof snapshot.availableBytes === "number" && snapshot.availableBytes < minAvailBytes
  const highSwap = typeof snapshot.swapUsedBytes === "number" && snapshot.swapUsedBytes > maxSwapBytes
  return lowAvail || highSwap
}

function formatMemorySnapshot(snapshot) {
  const availMb = Math.round((snapshot.availableBytes ?? 0) / MIB)
  const swapPart = typeof snapshot.swapUsedBytes === "number"
    ? `, swap=${Math.round(snapshot.swapUsedBytes / MIB)}MiB`
    : ""
  return `avail=${availMb}MiB${swapPart}`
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

export function countBusySlots(dir, count, staleCorruptMs = 5_000) {
  let busy = 0
  for (let index = 0; index < count; index += 1) {
    if (!reclaimIfStale(join(dir, `slot-${index}.lock`), staleCorruptMs)) busy += 1
  }
  return busy
}

/**
 * @typedef {{
 *   totalBytes: number
 *   availableBytes: number
 *   swapUsedBytes: number | null
 * }} LocalMemorySnapshot
 */

/**
 * @typedef {{
 *   root?: string
 *   label?: string
 *   slots?: number
 *   slotDir?: string
 *   env?: Record<string, string | undefined>
 *   pollMs?: number
 *   pressurePollMs?: number
 *   warnAfterMs?: number
 *   staleCorruptMs?: number
 *   probeMemory?: () => LocalMemorySnapshot | null
 *   maxPressureWaitMs?: number
 * }} LocalCheckSlotOptions
 */

/**
 * @template T
 * @param {() => Promise<T> | T} fn
 * @param {LocalCheckSlotOptions} [options]
 * @returns {Promise<T>}
 */
export async function withLocalCheckSlot(
  fn,
  {
    root = process.cwd(),
    label = "check",
    slots = undefined,
    slotDir = undefined,
    env = process.env,
    pollMs = 200,
    pressurePollMs = DEFAULT_PRESSURE_POLL_MS,
    warnAfterMs = 500,
    staleCorruptMs = 5_000,
    probeMemory = probeLocalMemoryPressure,
    maxPressureWaitMs = DEFAULT_MAX_PRESSURE_WAIT_MS,
  } = {},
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
        try {
          writeFileSync(slotPath, payload, { flag: "wx" })
          return slotPath
        } catch (error) {
          if (error?.code === "EPERM" || error?.code === "EBUSY" || error?.code === "EACCES") break
          if (error?.code !== "EEXIST") throw error
          if (attempt === 0 && reclaimIfStale(slotPath, staleCorruptMs)) continue
          break
        }
      }
    }
    return null
  }

  const memoryGateEnabled = env.ALOOK_LOCAL_GUARD_MEMORY !== "0"
  const minAvailBytes = parsePositiveMbEnv(env.ALOOK_LOCAL_GUARD_MIN_AVAIL_MB, DEFAULT_MIN_AVAIL_BYTES)
  const maxSwapBytes = parsePositiveMbEnv(env.ALOOK_LOCAL_GUARD_MAX_SWAP_MB, DEFAULT_MAX_SWAP_BYTES)
  const waitStart = Date.now()
  let pressureStart = null
  let slotWarned = false
  let pressureWarned = false
  let slotPath = null

  while (!slotPath) {
    let blockedByPressure = false
    let proceedNotice = null
    const busy = countBusySlots(dir, count, staleCorruptMs)
    if (busy >= count) {
      pressureStart = null
    } else if (memoryGateEnabled) {
      const snapshot = probeMemory()
      if (isMemoryUnderPressure(snapshot, { minAvailBytes, maxSwapBytes })) {
        pressureStart ??= Date.now()
        const waitedMs = Date.now() - pressureStart
        const details = formatMemorySnapshot(snapshot)
        if (busy > 0 || waitedMs < maxPressureWaitMs) {
          blockedByPressure = true
          if (!pressureWarned) {
            pressureWarned = true
            process.stderr.write(
              `[local-guard] waiting for memory pressure to ease (${details}, ${busy}/${count} busy): ${label}\n`,
            )
          }
        } else {
          proceedNotice =
            `[local-guard] proceeding after ${waitedMs}ms under memory pressure (${details}): ${label}\n`
        }
      } else {
        pressureStart = null
      }
    }
    if (busy < count && !blockedByPressure) slotPath = tryAcquire()
    if (slotPath) {
      if (proceedNotice) process.stderr.write(proceedNotice)
      break
    }
    if (!blockedByPressure && !slotWarned && Date.now() - waitStart >= warnAfterMs) {
      slotWarned = true
      process.stderr.write(`[local-guard] waiting for free slot (${count}/${count} busy, ${label})...\n`)
    }
    await new Promise((done) => setTimeout(done, blockedByPressure ? pressurePollMs : pollMs))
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

function normalizeSpawnOutcome(result) {
  if (result.error) throw result.error
  return result.signal ? { signal: result.signal, status: null } : { signal: null, status: result.status ?? 1 }
}

function slotOptions(label, options) {
  const { env = process.env, slotDir, slots, probeMemory, maxPressureWaitMs, pressurePollMs } = options
  return { label, env, slotDir, slots, probeMemory, maxPressureWaitMs, pressurePollMs }
}

function resolveGuardCommand(cmd, args, { env, platform = process.platform }) {
  if (platform !== "win32") return { file: cmd, args, shell: false }
  if (/\.exe$/i.test(cmd) || cmd.toLowerCase() === "node") return { file: cmd, args, shell: false }
  const pmCli = env?.npm_execpath
  if (typeof pmCli === "string") {
    if (/(?:^|[/\\])pnpm\.[cm]?js$/i.test(pmCli)) {
      return { file: process.execPath, args: [pmCli, "exec", "--", cmd, ...args], shell: false }
    }
    if (/(?:^|[/\\])pnpm\.exe$/i.test(pmCli)) {
      return { file: pmCli, args: ["exec", "--", cmd, ...args], shell: false }
    }
    if (/(?:^|[/\\])npm-cli\.[cm]?js$/i.test(pmCli)) {
      return { file: process.execPath, args: [pmCli, "exec", "--no", "--", cmd, ...args], shell: false }
    }
  }
  return { file: cmd, args, shell: true }
}

export async function runEslintCli(argv = process.argv.slice(2), options = {}) {
  if (argv[0] !== "--eslint" || !argv[1]) {
    throw new Error("Usage: local-resource-guard.mjs --eslint <eslint-bin> [args...]")
  }
  const { env = process.env, execute = spawnSync } = options
  const [, eslintBin, ...rest] = argv
  return await withLocalCheckSlot(
    () => normalizeSpawnOutcome(
      execute(
        process.execPath,
        ["--max-old-space-size=4096", eslintBin, "--concurrency", localEslintConcurrency(env), ...rest],
        { env, stdio: "inherit" },
      ),
    ),
    slotOptions("eslint", options),
  )
}

export async function runGuardCli(argv = process.argv.slice(2), options = {}) {
  if (argv[0] === "--eslint") return await runEslintCli(argv, options)
  if (argv[0] !== "--run" || !argv[1] || argv[2] !== "--" || !argv[3]) {
    throw new Error(
      "Usage: local-resource-guard.mjs --eslint <eslint-bin> [args...] | --run <label> -- <cmd> [args...]",
    )
  }
  const { env = process.env, execute = spawnSync, platform = process.platform } = options
  const label = argv[1]
  const [cmd, ...args] = argv.slice(3)
  return await withLocalCheckSlot(
    () => {
      const target = resolveGuardCommand(cmd, args, { env, platform })
      return normalizeSpawnOutcome(execute(target.file, target.args, { env, stdio: "inherit", shell: target.shell }))
    },
    slotOptions(label, options),
  )
}

export async function runMain(argv = process.argv.slice(2), options = {}) {
  const outcome = await runGuardCli(argv, options)
  if (outcome.signal) (options.onSignal ?? rethrowSignal)(outcome.signal)
  else (options.setExitCode ?? ((code) => { process.exitCode = code }))(outcome.status ?? 1)
  return outcome
}

function normalizeRealPath(targetPath) {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

/**
 * @param {string} metaUrl
 * @param {string} [argv1]
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isMainEntry(metaUrl, argv1 = process.argv[1], platform = process.platform) {
  if (!argv1) return false
  const entryPath = normalizeRealPath(argv1)
  const modulePath = normalizeRealPath(fileURLToPath(metaUrl))
  return platform === "win32"
    ? entryPath.toLowerCase() === modulePath.toLowerCase()
    : entryPath === modulePath
}

export function runCliEntry(argv = process.argv.slice(2), options = {}) {
  const writeErr = options.writeErr ?? ((text) => process.stderr.write(text))
  const setExitCode = options.setExitCode ?? ((code) => {
    process.exitCode = code
  })
  return runMain(argv, options).catch((error) => {
    writeErr(`${error instanceof Error ? error.message : String(error)}\n`)
    setExitCode(1)
    return null
  })
}

if (isMainEntry(import.meta.url)) void runCliEntry()
