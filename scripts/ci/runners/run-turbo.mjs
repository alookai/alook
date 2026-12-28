import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { isLocalGuardActive, resolveLocalCheckSlots, withLocalCheckSlot } from "./local-resource-guard.mjs"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import { validatePlanEnvelope } from "./validate-execution-plan.mjs"

const ROOT = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)))

export function taskEnvironment(root = ROOT) {
  let bun = "unavailable"
  try { bun = execFileSync("bun", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() } catch {}
  const libc = process.platform === "linux" ? "-glibc" + (process.report.getReport().header.glibcVersionRuntime || "unavailable") : ""
  return {
    ...isolatedRepositoryGitEnvironment(),
    ALOOK_TASK_PLATFORM: process.platform + "-" + process.arch + libc,
    ALOOK_TASK_NODE: process.versions.node,
    ALOOK_TASK_BUN: bun,
    ALOOK_TASK_WORKSPACE: realpathSync(root),
  }
}

function invokeTurbo(args, { root, stdio, environment }) {
  const localTurbo = process.platform === "win32" ? null : join(root, "node_modules", ".bin", "turbo")
  if (localTurbo && existsSync(localTurbo)) {
    return spawnSync(localTurbo, args, {
      cwd: root,
      env: environment,
      stdio,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  }
  return spawnSync("pnpm", ["exec", "turbo", ...args], {
    cwd: root,
    env: environment,
    stdio,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    shell: process.platform === "win32",
  })
}

export function executeTurbo(args, { root = ROOT, stdio = "inherit" } = {}) {
  return invokeTurbo(args, { root, stdio, environment: taskEnvironment(root) })
}

export function queryTurboTasks(tasks, { root = ROOT, nodeVersion } = {}) {
  if (!tasks.length || tasks.some(task => typeof task !== "string" || !task || task.startsWith("-"))) {
    throw new Error("native dry query requires named tasks")
  }
  const environment = taskEnvironment(root)
  if (nodeVersion !== undefined) environment.ALOOK_TASK_NODE = nodeVersion
  return invokeTurbo(["run", ...tasks, "--dry=json"], {
    root, stdio: ["ignore", "pipe", "pipe"], environment,
  })
}

export function filterPlanGroupTasks(tasks, extraArgs) {
  const excludedPackages = new Set()
  const excludedTasks = new Set()
  for (let index = 0; index < extraArgs.length; index++) {
    const arg = extraArgs[index]
    if (arg.startsWith("--filter=!")) {
      excludedPackages.add(arg.slice("--filter=!".length))
    } else if (arg === "--filter" && index + 1 < extraArgs.length && extraArgs[index + 1].startsWith("!")) {
      excludedPackages.add(extraArgs[index + 1].slice(1))
      index++
    } else if (arg.startsWith("--exclude-task=")) {
      excludedTasks.add(arg.slice("--exclude-task=".length))
    } else if (arg === "--exclude-task" && index + 1 < extraArgs.length) {
      excludedTasks.add(extraArgs[index + 1])
      index++
    }
  }
  if (!excludedPackages.size && !excludedTasks.size) return tasks
  return tasks.filter((task) => {
    if (excludedTasks.has(task)) return false
    const hash = task.indexOf("#")
    if (hash === -1) return true
    return !excludedPackages.has(task.slice(0, hash))
  })
}

export function stripPlanGroupArgs(extraArgs) {
  const turboArgs = []
  for (let index = 0; index < extraArgs.length; index++) {
    const arg = extraArgs[index]
    if (arg.startsWith("--exclude-task=")) continue
    if (arg === "--exclude-task") {
      index++
      continue
    }
    turboArgs.push(arg)
  }
  return turboArgs
}

export function shouldGuardTurboArgs(args = []) {
  if (args.some((arg) => arg === "--dry" || arg.startsWith("--dry="))) return false
  if (args[0] !== "run") return true
  const end = args.indexOf("--")
  const slice = args.slice(1, end === -1 ? undefined : end)
  const tasks = slice.filter((arg, i) => !arg.startsWith("-") && !["--filter", "--concurrency", "--output-logs"].includes(slice[i - 1]))
  return !(tasks.length > 0 && tasks.every((task) => task === "dev" || task.endsWith("#dev")))
}

export function withLocalTurboConcurrency(
  args = [],
  { env = process.env, slots = resolveLocalCheckSlots(env) } = {},
) {
  if (!isLocalGuardActive(env) || slots !== 1 || args[0] !== "run" || !shouldGuardTurboArgs(args)) {
    return args
  }
  const separator = args.indexOf("--")
  const turboPart = separator === -1 ? args : args.slice(0, separator)
  if (turboPart.some((arg) => arg === "--concurrency" || arg.startsWith("--concurrency="))) return args
  return separator === -1
    ? [...args, "--concurrency=2"]
    : [...turboPart, "--concurrency=2", ...args.slice(separator)]
}

export async function runCli(argv = process.argv.slice(2), options = {}) {
  const { execute = executeTurbo, env = process.env, slotDir } = options
  let args = argv
  if (args[0] === "--plan-group") {
    const group = args[1]
    if (!["static_tasks", "build_tasks", "knip_tasks", "unit_build_tasks"].includes(group)) throw new Error("unknown native task group")
    const plan = validatePlanEnvelope({ planJson: process.env.CI_EXECUTION_PLAN, planFile: process.env.CI_EXECUTION_PLAN_FILE, planHash: process.env.CI_PLAN_HASH })
    if (!plan.native_tasks) throw new Error("native task inventory is required for execution")
    const extraArgs = args.slice(2)
    const selectedTasks = filterPlanGroupTasks(plan.suites[group], extraArgs)
    if (!selectedTasks.length) return
    args = ["run", ...selectedTasks, ...stripPlanGroupArgs(extraArgs)]
  }
  const turboArgs = withLocalTurboConcurrency(args, { env })
  const run = () => execute(turboArgs)
  const result = shouldGuardTurboArgs(turboArgs)
    ? await withLocalCheckSlot(run, { root: ROOT, label: "run-turbo", env, slotDir })
    : run()
  if (result.error) throw result.error
  if (result.signal) process.kill(process.pid, result.signal)
  else process.exitCode = result.status ?? 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
