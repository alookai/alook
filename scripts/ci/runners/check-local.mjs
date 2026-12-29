import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildExecutionPlan, loadScopeManifest, parseNameStatus, queryNativeTasks, stablePlanJson } from "./changed-scopes.mjs"
import { isLocalGuardActive, isMainEntry, resolveLocalCheckSlots, withLocalCheckSlot } from "./local-resource-guard.mjs"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import { ensureParaglide } from "../../../src/web/scripts/ensure-paraglide.mjs"

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))
const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/
const ESLINT_CONFIG_NAMES = ["eslint.config.mjs", "eslint.config.ts", "eslint.config.js", "eslint.config.cjs"]

function findLongestPackage(file, sortedPackages) {
  return sortedPackages.find((entry) => file.startsWith(`${entry.root}/`))
}

export function changedLintCommands(changes = [], { root = ROOT, packages = loadScopeManifest().packages } = {}) {
  const sortedPackages = [...packages]
    .filter((pkg) => pkg.static)
    .sort((a, b) => b.root.length - a.root.length)
  const byPkgRoot = new Map()
  for (const change of changes) {
    const file = typeof change === "string" ? change : change?.path
    if (!file || file.endsWith(".d.ts") || !SOURCE_FILE_RE.test(file)) continue
    if (!existsSync(resolve(root, file))) continue
    const pkg = findLongestPackage(file, sortedPackages)
    if (!pkg) continue
    const hasOxlint = existsSync(resolve(root, pkg.root, ".oxlintrc.json"))
    const hasEslint = ESLINT_CONFIG_NAMES.some((name) => existsSync(resolve(root, pkg.root, name)))
    if (!hasOxlint && !hasEslint) continue
    const rel = relative(pkg.root, file).replaceAll("\\", "/")
    const set = byPkgRoot.get(pkg.root) ?? new Set()
    set.add(rel)
    byPkgRoot.set(pkg.root, set)
  }
  const commands = []
  for (const [pkgRoot, files] of [...byPkgRoot.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sortedFiles = [...files].sort()
    if (existsSync(resolve(root, pkgRoot, ".oxlintrc.json"))) {
      commands.push([
        "pnpm", "--dir", pkgRoot, "exec", "oxlint", "--type-aware", "--threads=2", "--deny-warnings", "--no-error-on-unmatched-pattern", "-c", ".oxlintrc.json", ...sortedFiles,
      ])
    }
    if (ESLINT_CONFIG_NAMES.some((name) => existsSync(resolve(root, pkgRoot, name)))) {
      commands.push([
        "pnpm", "--dir", pkgRoot, "exec", "eslint", "--max-warnings=0", "--no-warn-ignored", ...sortedFiles,
      ])
    }
  }
  return commands
}

export function collectLocalChanges({ root = ROOT, base, stagedOnly = false } = {}) {
  const git = (...args) => execFileSync("git", args, {
    cwd: root,
    env: { ...isolatedRepositoryGitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const diffOptions = ["--name-status", "-z", "--find-renames", "--find-copies"]
  const headSha = git("rev-parse", "HEAD").toString().trim()
  if (stagedOnly) {
    const staged = parseNameStatus(git("diff", "--cached", ...diffOptions, "HEAD", "--"))
    return {
      changes: staged,
      baseSha: headSha,
      headSha,
      stagedOnly: true,
    }
  }
  const baseSha = base
    ? git("rev-parse", "--verify", base).toString().trim()
    : git("merge-base", "HEAD", "origin/main").toString().trim()
  const changes = [
    ...parseNameStatus(git("diff", ...diffOptions, baseSha, "HEAD", "--")),
    ...parseNameStatus(git("diff", "--cached", ...diffOptions, "HEAD", "--")),
    ...parseNameStatus(git("diff", ...diffOptions, "--")),
  ]
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z").toString().split("\0").filter(Boolean)
  const uniqueChanges = new Map([...changes, ...untracked.map((path) => ({ status: "A", path }))]
    .map((change) => [JSON.stringify([change.status, change.old_path ?? "", change.path]), change]))
  return {
    changes: [...uniqueChanges.values()],
    baseSha,
    headSha,
    stagedOnly: false,
  }
}

export function localCheckWaves(
  plan,
  { fast = false, knip = false, changes = [], root = ROOT } = {},
) {
  const turboCmd = (tasks) => (tasks.length ? ["node", "scripts/ci/runners/run-turbo.mjs", "run", ...tasks] : null)
  if (fast) {
    const commands = [...changedLintCommands(changes, { root })]
    if (knip) {
      if (plan?.full) commands.push(["pnpm", "knip"])
      else {
        const knipCmd = turboCmd(plan?.suites?.knip_tasks ?? [])
        if (knipCmd) commands.push(knipCmd)
      }
    }
    return commands.length ? [commands] : []
  }
  if (plan.full) {
    return [
      [["pnpm", "typecheck"]],
      [["pnpm", "lint"]],
      [["pnpm", "test"]],
      [["pnpm", "typegrep:ws"], ["pnpm", "typegrep:agent-driver"], ["pnpm", "knip"]],
    ]
  }
  const waves = []
  const buildCmd = turboCmd(plan.suites.unit_build_tasks)
  if (buildCmd) waves.push([buildCmd])
  const parallel = []
  const staticAndKnip = [
    ...plan.suites.static_tasks.filter((task) => task.split("#")[1].startsWith("typecheck")),
    ...plan.suites.static_tasks.filter((task) => task.split("#")[1].startsWith("lint")),
    ...plan.suites.knip_tasks,
  ]
  const staticCmd = turboCmd(staticAndKnip)
  if (staticCmd) parallel.push(staticCmd)
  if (plan.suites.unit_tasks.length || plan.suites.ci_contracts?.length) {
    parallel.push(["node", "scripts/ci/runners/run-unit-tests.mjs", "--plan", ".ci/local-execution-plan.json"])
  }
  if (plan.suites.static.some((name) => ["@alook/web", "@alook/api", "@alook/shared", "@alook/ws-do"].includes(name))) {
    parallel.push(["pnpm", "typegrep:ws"])
  }
  if (plan.suites.static.some((name) => ["@alook/agent-driver", "@alook/daemon"].includes(name))) {
    parallel.push(["pnpm", "typegrep:agent-driver"])
  }
  if (parallel.length) waves.push(parallel)
  return waves
}

export function localCheckCommands(plan, options = {}) {
  return localCheckWaves(plan, options).flat()
}

function spawnCommandAsync(command, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, options)
    child.once("error", (error) => resolvePromise({ error, status: null, signal: null }))
    child.once("close", (status, signal) => resolvePromise({ error: undefined, status, signal }))
  })
}

export function runLocalChecks(
  plan,
  {
    root = ROOT,
    execute,
    executeAsync,
    fast = false,
    knip = false,
    changes = [],
    serialWaves = isLocalGuardActive() && resolveLocalCheckSlots() === 1,
    prepareParaglide = ensureParaglide,
  } = {},
) {
  if (!fast && !plan.full && (plan.suites.unit_tasks.length || plan.suites.ci_contracts?.length)) {
    const file = resolve(root, ".ci/local-execution-plan.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, stablePlanJson(plan) + "\n")
  }
  const waves = localCheckWaves(plan, { fast, knip, changes, root })
  const needsWebParaglide = fast
    && waves.some((wave) =>
      wave.some(
        (cmd) => cmd[0] === "pnpm" && cmd[1] === "--dir" && (cmd[2] === "src/web" || cmd[2] === "src/storybook"),
      ),
    )
  if (needsWebParaglide && prepareParaglide && existsSync(resolve(root, "src/web/messages/en.json"))) {
    prepareParaglide(resolve(root, "src/web"))
  }
  const spawnOptions = { cwd: root, stdio: "inherit", shell: process.platform === "win32" }
  if (execute) {
    for (const [command, ...args] of waves.flat()) {
      const result = execute(command, args, spawnOptions)
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal || result.status})`)
    }
    return
  }
  const runAsync = executeAsync ?? spawnCommandAsync
  const checkOutcome = (label, result) => {
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`${label} failed (${result.signal || result.status})`)
  }
  return (async () => {
    for (const wave of waves) {
      if (serialWaves) {
        for (const [command, ...args] of wave) {
          checkOutcome(`${command} ${args.join(" ")}`, await runAsync(command, args, spawnOptions))
        }
        continue
      }
      const results = await Promise.all(
        wave.map(async ([command, ...args]) => ({
          label: `${command} ${args.join(" ")}`,
          result: await runAsync(command, args, spawnOptions),
        })),
      )
      for (const { label, result } of results) checkOutcome(label, result)
    }
  })()
}

export async function runCli(
  argv = process.argv.slice(2),
  { root = ROOT, execute, executeAsync } = {},
) {
  let base
  let forceFull = false
  let fast = process.env.ALOOK_CHECK_FAST === "1"
  let knip = false
  let planOnly = false
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--full") {
      forceFull = true
      fast = false
    } else if (argv[index] === "--fast") fast = true
    else if (argv[index] === "--knip") knip = true
    else if (argv[index] === "--plan") planOnly = true
    else if (argv[index] === "--") continue
    else if (argv[index] === "--base" && argv[index + 1]) base = argv[++index]
    else throw new Error(`unknown or incomplete local check option: ${argv[index]}`)
  }
  if (fast && !knip && !planOnly) {
    const input = collectLocalChanges({ root, base, stagedOnly: !base })
    const waves = localCheckWaves(null, { fast, changes: input.changes, root })
    if (waves.length > 0) {
      await withLocalCheckSlot(
        () => runLocalChecks(null, { root, fast, changes: input.changes, execute, executeAsync }),
        { root, label: "check-local:fast" },
      )
    }
    return null
  }
  let plan
  let changes = []
  try {
    const input = collectLocalChanges({ root, base, stagedOnly: fast && !knip && !base })
    changes = input.changes
    const nativeTasks = input.stagedOnly
      ? queryNativeTasks({ root, ...input, baseSha: input.headSha })
      : queryNativeTasks({ root, ...input })
    plan = buildExecutionPlan(input.changes, { ...input, forceFull, nativeTasks })
  } catch (error) {
    const reason = String(error)
    process.stderr.write(`[check-local] warning: falling back to full scope (${reason})\n`)
    plan = buildExecutionPlan([], { forceFull: true, fallbackReason: reason })
  }
  if (plan.fallback_reason) {
    process.stderr.write(`[check-local] fallback reason: ${plan.fallback_reason}\n`)
  }
  const waves = localCheckWaves(plan, { fast, knip, changes, root })
  if (planOnly) {
    process.stdout.write(`${JSON.stringify({ plan, commands: waves.flat(), waves }, null, 2)}\n`)
  } else if (waves.length > 0) {
    await withLocalCheckSlot(
      () => runLocalChecks(plan, { root, fast, knip, changes, execute, executeAsync }),
      { root, label: fast ? "check-local:fast-knip" : "check-local" },
    )
  }
  return plan
}

if (isMainEntry(import.meta.url)) {
  runCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
