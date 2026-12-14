import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildExecutionPlan, loadScopeManifest, parseNameStatus, queryNativeTasks, stablePlanJson } from "./changed-scopes.mjs"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/
const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/
const TSCONFIG_FILE_RE = /(^|\/)tsconfig[^/]*\.json$/
const ESLINT_CONFIG_NAMES = ["eslint.config.mjs", "eslint.config.ts", "eslint.config.js", "eslint.config.cjs"]
const COLOCATED_TEST_SUFFIXES = [
  ".test.ts",
  ".test.tsx",
  ".test.js",
  ".test.mjs",
  ".dom.test.ts",
  ".dom.test.tsx",
  ".spec.ts",
  ".spec.tsx",
]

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
    if (!ESLINT_CONFIG_NAMES.some((name) => existsSync(resolve(root, pkg.root, name)))) continue
    const rel = relative(pkg.root, file).replaceAll("\\", "/")
    const set = byPkgRoot.get(pkg.root) ?? new Set()
    set.add(rel)
    byPkgRoot.set(pkg.root, set)
  }
  const commands = []
  for (const [pkgRoot, files] of [...byPkgRoot.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const sortedFiles = [...files].sort()
    if (existsSync(resolve(root, pkgRoot, ".oxlintrc.json"))) {
      commands.push(["pnpm", "--dir", pkgRoot, "exec", "oxlint", "--deny-warnings", "-c", ".oxlintrc.json", ...sortedFiles])
    }
    commands.push([
      "pnpm", "--dir", pkgRoot, "exec", "eslint", "--cache", "--cache-location", "node_modules/.cache/eslint/fast", "--max-warnings=0", "--no-warn-ignored", ...sortedFiles,
    ])
  }
  return commands
}

export function colocatedTestCommands(changes = [], { root = ROOT, packages = loadScopeManifest().packages } = {}) {
  const matched = new Set()
  for (const change of changes) {
    const file = typeof change === "string" ? change : change?.path
    if (!file || file.endsWith(".d.ts")) continue
    const abs = resolve(root, file)
    if (!existsSync(abs)) continue
    if (TEST_FILE_RE.test(file)) {
      matched.add(file)
      continue
    }
    if (!SOURCE_FILE_RE.test(file)) continue
    const stem = file.replace(SOURCE_FILE_RE, "")
    for (const suffix of COLOCATED_TEST_SUFFIXES) {
      const candidate = `${stem}${suffix}`
      if (existsSync(resolve(root, candidate))) matched.add(candidate)
    }
  }
  if (!matched.size) return []
  const sortedPackages = [...packages]
    .filter((pkg) => pkg.unit_root)
    .sort((a, b) => b.root.length - a.root.length)
  const ciScripts = []
  const byUnitRoot = new Map()
  for (const file of [...matched].sort()) {
    if (file.startsWith("scripts/ci/")) {
      ciScripts.push(file)
      continue
    }
    const pkg = sortedPackages.find((entry) => file.startsWith(`${entry.root}/`))
    if (!pkg) continue
    const rel = relative(pkg.unit_root, file).replaceAll("\\", "/")
    const list = byUnitRoot.get(pkg.unit_root) ?? []
    list.push(rel)
    byUnitRoot.set(pkg.unit_root, list)
  }
  const commands = []
  for (const [unitRoot, files] of [...byUnitRoot.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    commands.push(["pnpm", "--dir", unitRoot, "exec", "vitest", "run", ...files])
  }
  if (ciScripts.length) {
    commands.push(["pnpm", "exec", "vitest", "run", "--project", "ci-scripts", ...ciScripts])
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
    if (staged.length) {
      return {
        changes: staged,
        baseSha: headSha,
        headSha,
        stagedOnly: true,
      }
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

export function localCheckCommands(plan, { fast = false, changes = [], root = ROOT } = {}) {
  if (fast) {
    const commands = []
    const turbo = (tasks) => {
      if (tasks.length) commands.push(["node", "scripts/ci/runners/run-turbo.mjs", "run", ...tasks])
    }
    const lintCommands = changedLintCommands(changes, { root })
    const testCommands = colocatedTestCommands(changes, { root })
    if (plan.full) {
      const changedPaths = changes.map((c) => (typeof c === "string" ? c : c?.path)).filter(Boolean)
      if (changedPaths.some((file) => TSCONFIG_FILE_RE.test(file))) {
        commands.push(["pnpm", "typecheck"])
      } else {
        const sortedPackages = [...loadScopeManifest().packages]
          .filter((pkg) => pkg.static)
          .sort((a, b) => b.root.length - a.root.length)
        const touchedTypechecks = [...new Set(
          changedPaths
            .map((file) => findLongestPackage(file, sortedPackages))
            .filter(Boolean)
            .map((pkg) => `${pkg.name}#typecheck`),
        )].sort()
        turbo(touchedTypechecks)
      }
      commands.push(...lintCommands, ...testCommands)
      return commands
    }
    turbo(plan.suites.static_tasks.filter((task) => task.split("#")[1].startsWith("typecheck")))
    commands.push(...lintCommands)
    if (testCommands.length) {
      turbo(plan.suites.unit_build_tasks)
      commands.push(...testCommands)
    }
    return commands
  }
  if (plan.full) return ["typecheck", "lint", "test", "typegrep:ws", "typegrep:agent-driver", "knip"]
    .map((script) => ["pnpm", script])
  const commands = []
  const turbo = (tasks) => {
    if (tasks.length) commands.push(["node", "scripts/ci/runners/run-turbo.mjs", "run", ...tasks])
  }
  turbo(plan.suites.static_tasks.filter((task) => task.split("#")[1].startsWith("typecheck")))
  turbo(plan.suites.static_tasks.filter((task) => task.split("#")[1].startsWith("lint")))
  turbo(plan.suites.unit_build_tasks)
  if (plan.suites.unit_tasks.length || plan.suites.ci_contracts?.length) {
    commands.push(["node", "scripts/ci/runners/run-unit-tests.mjs", "--plan", ".ci/local-execution-plan.json"])
  }
  if (plan.suites.static.some((name) => ["@alook/web", "@alook/api", "@alook/shared", "@alook/ws-do"].includes(name))) {
    commands.push(["pnpm", "typegrep:ws"])
  }
  if (plan.suites.static.some((name) => ["@alook/agent-driver", "@alook/daemon"].includes(name))) {
    commands.push(["pnpm", "typegrep:agent-driver"])
  }
  turbo(plan.suites.knip_tasks)
  return commands
}

export function runLocalChecks(plan, { root = ROOT, execute = spawnSync, fast = false, changes = [] } = {}) {
  if (!fast && !plan.full && (plan.suites.unit_tasks.length || plan.suites.ci_contracts?.length)) {
    const file = resolve(root, ".ci/local-execution-plan.json")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, stablePlanJson(plan) + "\n")
  }
  const env = fast ? { ...process.env, ALOOK_CHECK_FAST: "1" } : process.env
  for (const [command, ...args] of localCheckCommands(plan, { fast, changes, root })) {
    const result = execute(command, args, { cwd: root, stdio: "inherit", env, shell: process.platform === "win32" })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal || result.status})`)
  }
}

export function runCli(argv = process.argv.slice(2)) {
  let base
  let forceFull = false
  let fast = process.env.ALOOK_CHECK_FAST === "1"
  let planOnly = false
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--full") {
      forceFull = true
      fast = false
    } else if (argv[index] === "--fast") fast = true
    else if (argv[index] === "--plan") planOnly = true
    else if (argv[index] === "--base" && argv[index + 1]) base = argv[++index]
    else throw new Error(`unknown or incomplete local check option: ${argv[index]}`)
  }
  let plan
  let changes = []
  try {
    const input = collectLocalChanges({ base, stagedOnly: fast && !base })
    changes = input.changes
    const nativeTasks = input.stagedOnly
      ? queryNativeTasks({ ...input, baseSha: input.headSha })
      : queryNativeTasks(input)
    plan = buildExecutionPlan(input.changes, { ...input, forceFull, nativeTasks })
  } catch (error) {
    const reason = String(error)
    process.stderr.write(`[check-local] warning: falling back to full scope (${reason})\n`)
    plan = buildExecutionPlan([], { forceFull: true, fallbackReason: reason })
  }
  if (plan.fallback_reason) {
    process.stderr.write(`[check-local] fallback reason: ${plan.fallback_reason}\n`)
  }
  if (planOnly) process.stdout.write(`${JSON.stringify({ plan, commands: localCheckCommands(plan, { fast, changes }) }, null, 2)}\n`)
  else runLocalChecks(plan, { fast, changes })
  return plan
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runCli()
