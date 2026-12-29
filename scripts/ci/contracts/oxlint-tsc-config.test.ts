import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import ts from "typescript"
import { afterEach, describe, expect, it } from "vitest"
import { workspacePackageRoots } from "../../workspace-packages.mjs"
import { WEB_TYPECHECK_SHARDS } from "../runners/run-web-typecheck.mjs"
import { isValidKnipScript } from "../runners/scope-manifest-validation.mjs"

const repositoryRoot = resolve(import.meta.dirname, "../../..")
const EXCLUDED_DIRS = new Set([
  "node_modules",
  ".next",
  "out",
  "dist",
  ".git",
  ".turbo",
  ".wrangler",
  "target",
])
const TS_NO_INPUTS_DIAGNOSTIC_CODE = 18003
const TS_BUILD_INFO_CACHE_PATTERN = /(?:^|\/)node_modules\/\.cache\/tsc\/[^/]+(?:\/[^/]+)*$/
const OXLINT_COMMAND_PATTERN = /(?:^|[\s/\\])oxlint(?:\.(?:c|m)?js)?(?=\s|$)/
const OXLINT_CONFIG_FLAG_PATTERN = /(?:^|\s)(?:-c|--config)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/g
const TURBO_LINT_TASK_KEY_PATTERN = /^(.+)#(lint(?::.+)?)$/
const TSC_COMMAND_PATTERN =
  /^(?:(?:pnpm\s+exec|npx)\s+)?(?:[^\s/\\]*[/\\])*tsc(?:\.(?:c|m)?js)?(?=\s|$)/
const LOCAL_GUARD_RUN_PREFIX_PATTERN =
  /^node[ \t]+(?:\.\.\/)*scripts\/ci\/runners\/local-resource-guard\.mjs[ \t]+--run[ \t]+[A-Za-z0-9:._-]+[ \t]+--[ \t]+/
const WEB_TYPECHECK_ALL_PATTERN =
  /^node[ \t]+(?:\.\.\/)*scripts\/ci\/runners\/run-web-typecheck\.mjs[ \t]+--all$/
const TSC_TOKEN_PATTERN = /(?:^|[\s/\\])tsc(?:\.(?:c|m)?js)?(?=\s|$)/
const UNSAFE_SHELL_OPERATOR_PATTERN = /[;&|#`\n]|\$\(|^!/
const TSC_PROJECT_FLAG_PATTERN = /(?:^|\s)(?:-p|--project)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/
const TEST_FILE_EXCLUSION_PATTERN = /(?:^|[/*])\*\.test\.tsx?(?:$|[/*])/
const TEST_SUPPORT_EXCLUSION_PATTERN =
  /(?:^|[/*])(?:test-harness(?:\.ts)?|__mocks__|test-runtime)(?:$|[/*])/
const TEST_FILE_PATTERN = /\.test\.tsx?$/
// Pre-existing non-daemon static packages not yet onboarded to knip (self-shrinking ratchet).
const PENDING_KNIP_EXEMPT_STATIC_PACKAGES = new Set([
  "@alook/db-query-check",
  "@alook/page-host",
  "@alook/storybook",
  "@alook/test-utils",
  "@alook/ui-perf-check",
])
const KNIP_CONFIG_FILES = [
  "knip.json",
  "knip.jsonc",
  "knip.ts",
  "knip.config.ts",
  "knip.config.js",
  "knip.config.mjs",
  "knip.config.cjs",
]

type TurboConfig = {
  tasks?: Record<string, { inputs?: string[] }>
}

type PackageJson = {
  name?: string
  scripts?: Record<string, string>
  knip?: unknown
}

type ScopeManifest = {
  packages: Array<{
    name: string
    root: string
    static: boolean
    knip: boolean
  }>
}

function toPosix(pathValue: string): string {
  return pathValue.replaceAll("\\", "/")
}

function isOutsideDir(dir: string, target: string): boolean {
  const rel = toPosix(relative(dir, target))
  return rel === ".." || rel.startsWith("../") || isAbsolute(rel)
}

function discoverTsConfigs(root: string): string[] {
  const discovered: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) continue
        walk(join(directory, entry.name))
        continue
      }
      if (entry.isFile() && /^tsconfig.*\.json$/.test(entry.name)) {
        discovered.push(join(directory, entry.name))
      }
    }
  }
  walk(root)
  return discovered.sort((a, b) => toPosix(relative(root, a)).localeCompare(toPosix(relative(root, b))))
}

function validateIncrementalTsConfigs(root: string): {
  scannedCount: number
  incrementalCount: number
  violations: string[]
} {
  const configs = discoverTsConfigs(root)
  const violations: string[] = []
  const buildInfoOwners = new Map<string, string[]>()
  let incrementalCount = 0

  for (const configPath of configs) {
    const relConfig = toPosix(relative(root, configPath))
    const readResult = ts.readConfigFile(configPath, ts.sys.readFile)
    if (readResult.error) {
      violations.push(`${relConfig}: failed to read tsconfig (${ts.flattenDiagnosticMessageText(readResult.error.messageText, " ")})`)
      continue
    }

    const parsed = ts.parseJsonConfigFileContent(
      readResult.config,
      ts.sys,
      dirname(configPath),
      undefined,
      configPath,
    )
    const fatalErrors = parsed.errors.filter((error) => error.code !== TS_NO_INPUTS_DIAGNOSTIC_CODE)
    if (fatalErrors.length > 0) {
      const messages = fatalErrors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, " "))
      violations.push(`${relConfig}: failed to parse tsconfig (${messages.join("; ")})`)
      continue
    }

    if (parsed.options.incremental !== true && parsed.options.composite !== true) {
      continue
    }
    incrementalCount += 1

    const rawBuildInfo = parsed.options.tsBuildInfoFile
    if (!rawBuildInfo) {
      violations.push(`${relConfig}: effective incremental/composite tsconfig must set an explicit tsBuildInfoFile inside node_modules/.cache/tsc/`)
      continue
    }

    const resolvedBuildInfo = resolve(rawBuildInfo)
    const relBuildInfo = toPosix(relative(root, resolvedBuildInfo))
    if (isOutsideDir(root, resolvedBuildInfo) || !TS_BUILD_INFO_CACHE_PATTERN.test(relBuildInfo)) {
      violations.push(`${relConfig}: tsBuildInfoFile (${relBuildInfo}) must reside inside node_modules/.cache/tsc/`)
      continue
    }

    const owners = buildInfoOwners.get(relBuildInfo) ?? []
    owners.push(relConfig)
    buildInfoOwners.set(relBuildInfo, owners)
  }

  for (const [buildInfoPath, owners] of [...buildInfoOwners.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (owners.length > 1) {
      violations.push(`tsBuildInfoFile collision at ${buildInfoPath}: ${owners.join(", ")}`)
    }
  }

  return {
    scannedCount: configs.length,
    incrementalCount,
    violations,
  }
}

function extractOxlintEntryConfigs(script: string, packageDir: string): string[] {
  const configs = new Set<string>()
  const segments = script.split(/&&|\|\||[;|\n]/).map((segment) => segment.trim())

  for (const segment of segments) {
    if (!OXLINT_COMMAND_PATTERN.test(segment)) continue
    let foundExplicitConfig = false
    for (const match of segment.matchAll(OXLINT_CONFIG_FLAG_PATTERN)) {
      const configArg = match[1] ?? match[2] ?? match[3]
      if (!configArg) continue
      foundExplicitConfig = true
      configs.add(resolve(packageDir, configArg))
    }
    if (!foundExplicitConfig) {
      const defaultConfig = resolve(packageDir, ".oxlintrc.json")
      if (existsSync(defaultConfig)) {
        configs.add(defaultConfig)
      }
    }
  }

  return [...configs].sort((a, b) => toPosix(a).localeCompare(toPosix(b)))
}

function resolveOxlintConfigClosure(
  entryConfigs: string[],
  root: string,
  context: string,
  violations: string[],
): string[] {
  const visited = new Set<string>()

  const visit = (configPath: string) => {
    const resolvedPath = resolve(configPath)
    if (visited.has(resolvedPath)) return
    visited.add(resolvedPath)

    const relPath = toPosix(relative(root, resolvedPath))
    if (!existsSync(resolvedPath)) {
      violations.push(`${context}: referenced oxlint config does not exist (${relPath})`)
      return
    }

    const parsed = ts.parseConfigFileTextToJson(resolvedPath, readFileSync(resolvedPath, "utf8"))
    if (parsed.error) {
      violations.push(
        `${context}: failed to parse oxlint config ${relPath} (${ts.flattenDiagnosticMessageText(parsed.error.messageText, " ")})`,
      )
      return
    }

    const config = parsed.config as { extends?: unknown } | undefined
    if (!Array.isArray(config?.extends)) return

    for (const target of config.extends) {
      if (typeof target !== "string") continue
      const candidate = resolve(dirname(resolvedPath), target)
      if (target.startsWith(".") || isAbsolute(target) || existsSync(candidate)) {
        visit(candidate)
      }
    }
  }

  for (const entry of entryConfigs) {
    visit(entry)
  }

  return [...visited].sort((a, b) => toPosix(relative(root, a)).localeCompare(toPosix(relative(root, b))))
}

function validateOxlintTurboInputs(root: string): {
  checkedTasks: string[]
  inheritedOxlintPackages: string[]
  overriddenLintTasks: string[]
  violations: string[]
} {
  const violations: string[] = []
  const turboPath = resolve(root, "turbo.json")
  const parsedTurbo = ts.parseConfigFileTextToJson(turboPath, readFileSync(turboPath, "utf8"))
  if (parsedTurbo.error) {
    violations.push(
      `turbo.json: failed to parse (${ts.flattenDiagnosticMessageText(parsedTurbo.error.messageText, " ")})`,
    )
    return {
      checkedTasks: [],
      inheritedOxlintPackages: [],
      overriddenLintTasks: [],
      violations,
    }
  }
  const turboConfig = (parsedTurbo.config ?? {}) as TurboConfig
  const tasks = turboConfig.tasks ?? {}

  const rootLintInputs = tasks.lint?.inputs ?? []
  if (!rootLintInputs.includes("$TURBO_ROOT$/.oxlintrc.ts.json")) {
    violations.push('turbo.json root "lint" task inputs must include "$TURBO_ROOT$/.oxlintrc.ts.json"')
  }

  const packagesByName = new Map<string, { name: string; root: string; dir: string; scripts: Record<string, string> }>()
  for (const pkgRoot of workspacePackageRoots(root)) {
    const dir = resolve(root, pkgRoot)
    const pkgJson = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8")) as PackageJson
    if (!pkgJson.name) continue
    packagesByName.set(pkgJson.name, {
      name: pkgJson.name,
      root: pkgRoot,
      dir,
      scripts: pkgJson.scripts ?? {},
    })
  }

  const taskTargets = new Map<string, {
    pkg: { name: string; root: string; dir: string; scripts: Record<string, string> }
    taskName: string
    entryConfigs: Set<string>
  }>()

  const ensureTarget = (
    pkg: { name: string; root: string; dir: string; scripts: Record<string, string> },
    taskName: string,
  ) => {
    const key = `${pkg.name}#${taskName}`
    let target = taskTargets.get(key)
    if (!target) {
      target = { pkg, taskName, entryConfigs: new Set<string>() }
      taskTargets.set(key, target)
    }
    return target
  }

  for (const pkg of packagesByName.values()) {
    for (const [scriptName, scriptBody] of Object.entries(pkg.scripts)) {
      if (scriptName !== "lint" && !scriptName.startsWith("lint:")) continue
      const taskKey = `${pkg.name}#${scriptName}`
      const registeredInTurbo = Object.prototype.hasOwnProperty.call(tasks, taskKey)
        || Object.prototype.hasOwnProperty.call(tasks, scriptName)
      if (!registeredInTurbo) continue
      const entryConfigs = extractOxlintEntryConfigs(scriptBody, pkg.dir)
      if (entryConfigs.length === 0) continue
      const target = ensureTarget(pkg, scriptName)
      for (const configPath of entryConfigs) target.entryConfigs.add(configPath)
    }
  }

  for (const taskKey of Object.keys(tasks)) {
    const match = taskKey.match(TURBO_LINT_TASK_KEY_PATTERN)
    if (!match) continue
    const [, pkgName, taskName] = match
    const pkg = packagesByName.get(pkgName)
    if (!pkg) {
      violations.push(`turbo.json defines "${taskKey}" for unknown workspace package "${pkgName}"`)
      continue
    }
    const scriptBody = pkg.scripts[taskName] ?? ""
    const entryConfigs = extractOxlintEntryConfigs(scriptBody, pkg.dir)
    const packageOxlintrc = resolve(pkg.dir, ".oxlintrc.json")
    if (entryConfigs.length === 0 && taskName === "lint" && existsSync(packageOxlintrc)) {
      entryConfigs.push(packageOxlintrc)
    }
    if (entryConfigs.length === 0) continue
    const target = ensureTarget(pkg, taskName)
    for (const configPath of entryConfigs) target.entryConfigs.add(configPath)
  }

  const checkedTasks: string[] = []
  const inheritedOxlintPackages: string[] = []
  const overriddenLintTasks: string[] = []

  for (const [taskKey, target] of [...taskTargets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    checkedTasks.push(taskKey)
    const hasPackageOverride = Object.prototype.hasOwnProperty.call(tasks, taskKey)
    if (hasPackageOverride) {
      overriddenLintTasks.push(taskKey)
    } else if (target.taskName === "lint") {
      inheritedOxlintPackages.push(target.pkg.name)
    }

    const effectiveInputs = hasPackageOverride
      ? (tasks[taskKey]?.inputs ?? ["$TURBO_DEFAULT$"])
      : (tasks[target.taskName]?.inputs ?? ["$TURBO_DEFAULT$"])
    const hasTurboDefault = effectiveInputs.includes("$TURBO_DEFAULT$")
    const closure = resolveOxlintConfigClosure([...target.entryConfigs], root, taskKey, violations)

    for (const configPath of closure) {
      const repoRel = toPosix(relative(root, configPath))
      const pkgRel = toPosix(relative(target.pkg.dir, configPath))
      if (isOutsideDir(target.pkg.dir, configPath)) {
        const requiredInput = `$TURBO_ROOT$/${repoRel}`
        if (!effectiveInputs.includes(requiredInput)) {
          const sourceLabel = hasPackageOverride
            ? `turbo.json "${taskKey}" override`
            : `turbo.json root "${target.taskName}" task`
          violations.push(
            `${taskKey}: ${sourceLabel} effective inputs must include "${requiredInput}" (required by oxlint config graph)`,
          )
        }
      } else if (!hasTurboDefault) {
        const covered = effectiveInputs.includes(pkgRel) || effectiveInputs.includes(`$TURBO_ROOT$/${repoRel}`)
        if (!covered) {
          violations.push(
            `${taskKey}: explicit inputs without "$TURBO_DEFAULT$" must include "${pkgRel}"`,
          )
        }
      }
    }
  }

  return {
    checkedTasks,
    inheritedOxlintPackages,
    overriddenLintTasks,
    violations,
  }
}

function readEffectiveExclude(configPath: string): string[] {
  const visited = new Set<string>()
  let current: string | null = resolve(configPath)
  while (current && !visited.has(current)) {
    visited.add(current)
    const raw = ts.readConfigFile(current, ts.sys.readFile).config as
      | { exclude?: unknown; extends?: unknown }
      | undefined
    if (Array.isArray(raw?.exclude)) {
      return raw.exclude.filter((entry): entry is string => typeof entry === "string")
    }
    const base = typeof raw?.extends === "string"
      ? raw.extends
      : Array.isArray(raw?.extends) && typeof raw.extends[0] === "string"
        ? raw.extends[0]
        : null
    if (!base || (!base.startsWith(".") && !isAbsolute(base))) break
    const resolvedBase = resolve(dirname(current), base.endsWith(".json") ? base : `${base}.json`)
    current = existsSync(resolvedBase) ? resolvedBase : null
  }
  return []
}

function collectTestFiles(dir: string, nestedRoots: ReadonlySet<string>): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name) || nestedRoots.has(resolve(full))) continue
        walk(full)
        continue
      }
      if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) found.push(resolve(full))
    }
  }
  walk(dir)
  return found.sort()
}

function validateTypecheckTestCoverage(
  root: string,
  allowlist: ReadonlySet<string> = new Set(),
): { checkedConfigs: string[]; violations: string[] } {
  const pkgRoots = workspacePackageRoots(root).map((rel) => resolve(root, rel))
  const pkgRootSet = new Set(pkgRoots)
  type ScriptConfig = { relConfig: string; configPath: string; configDir: string }
  const scriptGroups: Array<{ pkgDir: string; configs: ScriptConfig[] }> = []
  const allTargets = new Set<string>()
  const violations: string[] = []

  for (const pkgDir of pkgRoots) {
    const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8")) as PackageJson
    for (const [scriptName, scriptBody] of Object.entries(pkgJson.scripts ?? {})) {
      if (scriptName !== "typecheck" && !scriptName.startsWith("typecheck:")) continue
      if (toPosix(relative(root, pkgDir)) === "src/web" && WEB_TYPECHECK_ALL_PATTERN.test(scriptBody.trim())) {
        const configs = Object.values(WEB_TYPECHECK_SHARDS).map((configArg) => {
          const configPath = resolve(pkgDir, configArg)
          const relConfig = toPosix(relative(root, configPath))
          allTargets.add(relConfig)
          return { relConfig, configPath, configDir: dirname(configPath) }
        })
        if (configs.length > 0) scriptGroups.push({ pkgDir, configs })
        continue
      }
      const seenInScript = new Set<string>()
      const configs: ScriptConfig[] = []
      for (const rawSeg of scriptBody.split("&&")) {
        const segment = rawSeg.trim()
        if (!segment) continue
        if (UNSAFE_SHELL_OPERATOR_PATTERN.test(segment)) {
          if (TSC_TOKEN_PATTERN.test(segment)) {
            const relPkg = toPosix(relative(root, pkgDir))
            violations.push(
              `${relPkg}/package.json (${scriptName}): unsafe shell operator around tsc`,
            )
          }
          continue
        }
        const command = segment.replace(LOCAL_GUARD_RUN_PREFIX_PATTERN, "")
        if (!TSC_COMMAND_PATTERN.test(command)) continue
        const match = command.match(TSC_PROJECT_FLAG_PATTERN)
        const configArg = match ? (match[1] ?? match[2] ?? match[3] ?? "tsconfig.json") : "tsconfig.json"
        const configPath = resolve(pkgDir, configArg)
        const relConfig = toPosix(relative(root, configPath))
        if (seenInScript.has(relConfig)) continue
        seenInScript.add(relConfig)
        allTargets.add(relConfig)
        configs.push({ relConfig, configPath, configDir: dirname(configPath) })
      }
      if (configs.length > 0) scriptGroups.push({ pkgDir, configs })
    }
  }

  scriptGroups.sort((a, b) => a.configs[0]!.relConfig.localeCompare(b.configs[0]!.relConfig))
  const checkedConfigs = [...allTargets].sort()
  const allGroupDirs = new Set([
    ...pkgRootSet,
    ...scriptGroups.map((group) => group.configs[0]!.configDir),
  ])

  for (const { configs } of scriptGroups) {
    const primary = configs[0]!
    const scriptViolations: string[] = []
    const covered = new Set<string>()

    for (const { relConfig, configPath, configDir } of configs) {
      for (const pattern of readEffectiveExclude(configPath)) {
        if (
          TEST_SUPPORT_EXCLUSION_PATTERN.test(pattern)
          || (configs.length === 1 && TEST_FILE_EXCLUSION_PATTERN.test(pattern))
        ) {
          scriptViolations.push(`${relConfig}: excludes test files via "${pattern}"`)
        }
      }
      const readResult = ts.readConfigFile(configPath, ts.sys.readFile)
      if (readResult.error) {
        scriptViolations.push(`${relConfig}: failed to read tsconfig`)
        continue
      }
      const parsed = ts.parseJsonConfigFileContent(
        readResult.config,
        ts.sys,
        configDir,
        undefined,
        configPath,
      )
      for (const file of parsed.fileNames) covered.add(resolve(file))
    }

    const nestedRoots = new Set([...allGroupDirs].filter((dir) => dir !== primary.configDir))
    for (const testFile of collectTestFiles(primary.configDir, nestedRoots)) {
      if (!covered.has(testFile)) {
        const relFile = toPosix(relative(root, testFile))
        scriptViolations.push(`${primary.relConfig}: omits test file ${relFile} from typecheck`)
      }
    }

    if (configs.some((c) => allowlist.has(c.relConfig))) {
      if (scriptViolations.length === 0) {
        violations.push(`${primary.relConfig}: stale entry in pending test-exclusion allowlist`)
      }
    } else {
      violations.push(...scriptViolations)
    }
  }

  for (const relConfig of [...allowlist].sort()) {
    if (!allTargets.has(relConfig)) {
      violations.push(`${relConfig}: unknown entry in pending test-exclusion allowlist`)
    }
  }

  return { checkedConfigs, violations }
}

function hasKnipConfig(pkgDir: string, pkgJson: PackageJson): boolean {
  if (typeof pkgJson.knip === "object" && pkgJson.knip !== null && !Array.isArray(pkgJson.knip)) {
    return true
  }
  return KNIP_CONFIG_FILES.some((file) => existsSync(resolve(pkgDir, file)))
}

function validateStaticPackageKnipCoverage(
  root: string,
  exemptAllowlist: ReadonlySet<string> = new Set(),
): { checkedPackages: string[]; violations: string[] } {
  const manifestPath = resolve(root, "scripts/ci/change-scope-manifest.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as ScopeManifest
  const violations: string[] = []
  const checkedPackages: string[] = []
  const knownStaticPackages = new Set<string>()

  for (const entry of [...manifest.packages].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.static) continue
    knownStaticPackages.add(entry.name)
    checkedPackages.push(entry.name)
    const pkgDir = resolve(root, entry.root)
    const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, "package.json"), "utf8")) as PackageJson

    if (!entry.knip) {
      if (!exemptAllowlist.has(entry.name)) {
        violations.push(`${entry.name}: static package must set "knip": true in change-scope-manifest.json`)
      }
      continue
    }

    if (exemptAllowlist.has(entry.name)) {
      violations.push(`${entry.name}: stale entry in pending knip-exempt static package allowlist`)
    }
    if (!isValidKnipScript(pkgJson.scripts?.knip)) {
      violations.push(
        `${entry.name}: sets "knip": true without a valid "knip" script in ${entry.root}/package.json`,
      )
    }
    if (!hasKnipConfig(pkgDir, pkgJson)) {
      violations.push(`${entry.name}: sets "knip": true without a knip config in ${entry.root}/`)
    }
  }

  for (const name of [...exemptAllowlist].sort()) {
    if (!knownStaticPackages.has(name)) {
      violations.push(`${name}: unknown entry in pending knip-exempt static package allowlist`)
    }
  }

  return { checkedPackages, violations }
}

const tempRoots: string[] = []

function createFixtureRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "alook-oxlint-tsc-contract-"))
  tempRoots.push(root)
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(root, relPath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content, "utf8")
  }
  return root
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("tsc --incremental tsBuildInfoFile contract", () => {
  it("requires every effective incremental or composite tsconfig to define a globally unique tsBuildInfoFile inside node_modules/.cache/tsc/", () => {
    const result = validateIncrementalTsConfigs(repositoryRoot)
    expect(result.scannedCount).toBeGreaterThanOrEqual(20)
    expect(result.incrementalCount).toBeGreaterThanOrEqual(15)
    expect(result.violations).toEqual([])
  })

  it("rejects missing, misplaced, and inherited/duplicate tsBuildInfoFile paths while allowing non-incremental children", () => {
    const fixture = createFixtureRoot({
      "packages/a/tsconfig.json": JSON.stringify({
        compilerOptions: {
          incremental: true,
          tsBuildInfoFile: "./node_modules/.cache/tsc/a.tsbuildinfo",
        },
      }),
      "packages/a/tsconfig.eslint.json": JSON.stringify({
        extends: "./tsconfig.json",
        compilerOptions: {
          incremental: false,
        },
      }),
      "packages/a/tsconfig.child-collision.json": JSON.stringify({
        extends: "./tsconfig.json",
      }),
      "packages/b/tsconfig.json": JSON.stringify({
        compilerOptions: {
          incremental: true,
        },
      }),
      "packages/c/tsconfig.json": JSON.stringify({
        compilerOptions: {
          composite: true,
          tsBuildInfoFile: "./tsconfig.tsbuildinfo",
        },
      }),
      "packages/d/tsconfig.json": JSON.stringify({
        compilerOptions: {
          incremental: true,
          tsBuildInfoFile: "../a/node_modules/.cache/tsc/a.tsbuildinfo",
        },
      }),
      "src/desktop/src-tauri/target/tsconfig.json": JSON.stringify({
        compilerOptions: {
          incremental: true,
        },
      }),
    })

    const result = validateIncrementalTsConfigs(fixture)
    expect(result.scannedCount).toBe(6)
    expect(result.incrementalCount).toBe(5)
    expect(result.violations).toEqual([
      "packages/b/tsconfig.json: effective incremental/composite tsconfig must set an explicit tsBuildInfoFile inside node_modules/.cache/tsc/",
      "packages/c/tsconfig.json: tsBuildInfoFile (packages/c/tsconfig.tsbuildinfo) must reside inside node_modules/.cache/tsc/",
      "tsBuildInfoFile collision at packages/a/node_modules/.cache/tsc/a.tsbuildinfo: packages/a/tsconfig.child-collision.json, packages/a/tsconfig.json, packages/d/tsconfig.json",
    ])
  })
})

describe("turbo.json #lint inputs vs .oxlintrc.json extends contract", () => {
  it("covers root .oxlintrc.ts.json and every external oxlint config extend target across all workspace lint tasks", () => {
    const result = validateOxlintTurboInputs(repositoryRoot)
    expect(result.checkedTasks.length).toBeGreaterThanOrEqual(12)
    expect(result.inheritedOxlintPackages.length).toBeGreaterThanOrEqual(7)
    expect(result.overriddenLintTasks).toEqual(
      expect.arrayContaining([
        "@alook/daemon#lint",
        "@alook/storybook#lint",
        "@alook/web#lint",
        "@alook/web#lint:auth",
        "@alook/web#lint:blog",
      ]),
    )
    expect(result.violations).toEqual([])
  })

  it("rejects package #lint overrides that drop root inputs, omit recursive extends, or omit -c external configs", () => {
    const fixture = createFixtureRoot({
      "pnpm-workspace.yaml": [
        "packages:",
        '  - "packages/dropped-override"',
        '  - "packages/transitive-missing"',
        '  - "packages/custom-flag"',
        '  - "packages/explicit-missing-local"',
        '  - "packages/inherited-extra-extend"',
      ].join("\n"),
      ".oxlintrc.ts.json": JSON.stringify({ rules: {} }),
      "shared/.oxlintrc.base.json": JSON.stringify({ extends: ["../.oxlintrc.ts.json"] }),
      "shared/.oxlintrc.mid.json": JSON.stringify({ extends: ["./.oxlintrc.base.json"] }),
      "turbo.json": `// JSONC comment allowed in turbo.json\n${JSON.stringify({
        tasks: {
          lint: {
            inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/.oxlintrc.ts.json"],
          },
          "@fixture/dropped-override#lint": {
            dependsOn: ["^source"],
          },
          "@fixture/transitive-missing#lint": {
            inputs: ["$TURBO_DEFAULT$", "$TURBO_ROOT$/shared/.oxlintrc.mid.json"],
          },
          "@fixture/custom-flag#lint:extra": {
            inputs: ["$TURBO_DEFAULT$"],
          },
          "@fixture/explicit-missing-local#lint": {
            inputs: ["package.json", "src/**"],
          },
        },
      })}`,
      "packages/dropped-override/package.json": JSON.stringify({
        name: "@fixture/dropped-override",
        scripts: {
          lint: "oxlint -c .oxlintrc.json src",
          "lint:fix": "oxlint --fix -c ../../shared/.oxlintrc.mid.json src",
        },
      }),
      "packages/dropped-override/.oxlintrc.json": JSON.stringify({
        extends: ["../../.oxlintrc.ts.json"],
      }),
      "packages/transitive-missing/package.json": JSON.stringify({
        name: "@fixture/transitive-missing",
        scripts: { lint: "oxlint -c .oxlintrc.json src" },
      }),
      "packages/transitive-missing/.oxlintrc.json": JSON.stringify({
        extends: ["../../shared/.oxlintrc.mid.json"],
      }),
      "packages/custom-flag/package.json": JSON.stringify({
        name: "@fixture/custom-flag",
        scripts: { "lint:extra": "oxlint --config ../../shared/.oxlintrc.base.json src" },
      }),
      "packages/explicit-missing-local/package.json": JSON.stringify({
        name: "@fixture/explicit-missing-local",
        scripts: { lint: "oxlint -c .oxlintrc.json src" },
      }),
      "packages/explicit-missing-local/.oxlintrc.json": JSON.stringify({
        rules: {},
      }),
      "packages/inherited-extra-extend/package.json": JSON.stringify({
        name: "@fixture/inherited-extra-extend",
        scripts: { lint: "oxlint -c .oxlintrc.json src" },
      }),
      "packages/inherited-extra-extend/.oxlintrc.json": JSON.stringify({
        extends: ["../../shared/.oxlintrc.base.json"],
      }),
    })

    const result = validateOxlintTurboInputs(fixture)
    expect(result.inheritedOxlintPackages).toEqual(["@fixture/inherited-extra-extend"])
    expect(result.violations).toEqual([
      '@fixture/custom-flag#lint:extra: turbo.json "@fixture/custom-flag#lint:extra" override effective inputs must include "$TURBO_ROOT$/.oxlintrc.ts.json" (required by oxlint config graph)',
      '@fixture/custom-flag#lint:extra: turbo.json "@fixture/custom-flag#lint:extra" override effective inputs must include "$TURBO_ROOT$/shared/.oxlintrc.base.json" (required by oxlint config graph)',
      '@fixture/dropped-override#lint: turbo.json "@fixture/dropped-override#lint" override effective inputs must include "$TURBO_ROOT$/.oxlintrc.ts.json" (required by oxlint config graph)',
      '@fixture/explicit-missing-local#lint: explicit inputs without "$TURBO_DEFAULT$" must include ".oxlintrc.json"',
      '@fixture/inherited-extra-extend#lint: turbo.json root "lint" task effective inputs must include "$TURBO_ROOT$/shared/.oxlintrc.base.json" (required by oxlint config graph)',
      '@fixture/transitive-missing#lint: turbo.json "@fixture/transitive-missing#lint" override effective inputs must include "$TURBO_ROOT$/.oxlintrc.ts.json" (required by oxlint config graph)',
      '@fixture/transitive-missing#lint: turbo.json "@fixture/transitive-missing#lint" override effective inputs must include "$TURBO_ROOT$/shared/.oxlintrc.base.json" (required by oxlint config graph)',
    ])
  })

  it("rejects root lint task missing $TURBO_ROOT$/.oxlintrc.ts.json", () => {
    const fixture = createFixtureRoot({
      "pnpm-workspace.yaml": 'packages:\n  - "packages/app"\n',
      ".oxlintrc.ts.json": JSON.stringify({ rules: {} }),
      "turbo.json": JSON.stringify({
        tasks: {
          lint: {
            inputs: ["$TURBO_DEFAULT$"],
          },
        },
      }),
      "packages/app/package.json": JSON.stringify({
        name: "@fixture/app",
        scripts: { lint: "oxlint -c .oxlintrc.json src" },
      }),
      "packages/app/.oxlintrc.json": JSON.stringify({
        extends: ["../../.oxlintrc.ts.json"],
      }),
    })

    const result = validateOxlintTurboInputs(fixture)
    expect(result.violations).toEqual([
      'turbo.json root "lint" task inputs must include "$TURBO_ROOT$/.oxlintrc.ts.json"',
      '@fixture/app#lint: turbo.json root "lint" task effective inputs must include "$TURBO_ROOT$/.oxlintrc.ts.json" (required by oxlint config graph)',
    ])
  })
})

describe("typecheck tsconfig test-file coverage contract", () => {
  it("forbids excluding or omitting test files in any workspace typecheck tsconfig", () => {
    const result = validateTypecheckTestCoverage(repositoryRoot)
    expect(result.checkedConfigs).toEqual(
      expect.arrayContaining([
        "src/app/tsconfig.typecheck.json",
        "src/shared/tsconfig.typecheck.json",
        "src/ws-do/tsconfig.typecheck.json",
        "src/daemon/tsconfig.typecheck.json",
        "src/web/tsconfig.tests-ui.json",
        "src/web/tsconfig.tests-lib.json",
        "src/web/tsconfig.tests-core.json",
        "src/web/blog/tsconfig.json",
        "src/web/auth/tsconfig.json",
      ]),
    )
    expect(result.checkedConfigs.length).toBeGreaterThanOrEqual(17)
    expect(result.violations).toEqual([])
  })

  it(
    "accepts split typecheck union and rejects dead, incomplete, bypass, or harness-excluding splits",
    () => {
    const splitCfg = JSON.stringify({ include: ["src/**/*.ts"], exclude: ["**/*.test.ts"] })
    const fixture = createFixtureRoot({
      "pnpm-workspace.yaml": [
        "packages:",
        '  - "packages/valid-split"',
        '  - "packages/dead-split"',
        '  - "packages/incomplete-split"',
        '  - "packages/bypass-split"',
        '  - "packages/harness-split"',
      ].join("\n"),
      "packages/valid-split/package.json": JSON.stringify({
        name: "@fixture/valid-split",
        scripts: {
          typecheck: "tsc --noEmit && tsc --noEmit -p tsconfig.tests.json",
          "typecheck:sub":
            "node ../../scripts/ci/runners/local-resource-guard.mjs"
            + " --run fixture:sub -- tsc --noEmit -p sub/tsconfig.json",
        },
      }),
      "packages/valid-split/tsconfig.json": splitCfg,
      "packages/valid-split/tsconfig.tests.json": JSON.stringify({
        include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
      }),
      "packages/valid-split/src/a.ts": "export {}\n",
      "packages/valid-split/src/a.test.ts": "export {}\n",
      "packages/valid-split/scripts/ok.test.ts": "export {}\n",
      "packages/valid-split/sub/tsconfig.json": JSON.stringify({ include: ["**/*.ts"] }),
      "packages/valid-split/sub/nested.test.ts": "export {}\n",
      "packages/dead-split/package.json": JSON.stringify({
        name: "@fixture/dead-split",
        scripts: { typecheck: "tsc --noEmit" },
      }),
      "packages/dead-split/tsconfig.json": splitCfg,
      "packages/dead-split/tsconfig.tests.json": JSON.stringify({ include: ["src/**/*.test.ts"] }),
      "packages/dead-split/src/a.test.ts": "export {}\n",
      "packages/incomplete-split/package.json": JSON.stringify({
        name: "@fixture/incomplete-split",
        scripts: { typecheck: "tsc --noEmit && tsc --noEmit -p tsconfig.tests-a.json" },
      }),
      "packages/incomplete-split/tsconfig.json": splitCfg,
      "packages/incomplete-split/tsconfig.tests-a.json": JSON.stringify({
        include: ["src/a.test.ts"],
      }),
      "packages/incomplete-split/src/a.test.ts": "export {}\n",
      "packages/incomplete-split/scripts/foo.test.ts": "export {}\n",
      "packages/bypass-split/package.json": JSON.stringify({
        name: "@fixture/bypass-split",
        scripts: {
          typecheck: "tsc --noEmit && echo tsc -p tsconfig.tests.json"
            + " && node ../../scripts/ci/runners/other.mjs --run bad -- tsc -p tsconfig.tests.json"
            + " && tsc -p tsconfig.tests.json || true"
            + " && tsc -p tsconfig.tests.json &"
            + " && ! tsc -p tsconfig.tests.json"
            + " && # tsc -p tsconfig.tests.json",
        },
      }),
      "packages/bypass-split/tsconfig.json": splitCfg,
      "packages/bypass-split/tsconfig.tests.json": JSON.stringify({ include: ["src/**/*.test.ts"] }),
      "packages/bypass-split/src/a.test.ts": "export {}\n",
      "packages/harness-split/package.json": JSON.stringify({
        name: "@fixture/harness-split",
        scripts: { typecheck: "tsc --noEmit && tsc --noEmit -p tsconfig.tests.json" },
      }),
      "packages/harness-split/tsconfig.json": JSON.stringify({
        include: ["src/**/*.ts"],
        exclude: ["**/*.test.ts", "test-runtime"],
      }),
      "packages/harness-split/tsconfig.tests.json": JSON.stringify({
        include: ["src/**/*.test.ts"],
        exclude: ["**/__mocks__"],
      }),
      "packages/harness-split/src/a.test.ts": "export {}\n",
    })
    const result = validateTypecheckTestCoverage(fixture, new Set())
    expect(result.violations).toEqual([
      "packages/bypass-split/package.json (typecheck): unsafe shell operator around tsc",
      "packages/bypass-split/package.json (typecheck): unsafe shell operator around tsc",
      "packages/bypass-split/package.json (typecheck): unsafe shell operator around tsc",
      "packages/bypass-split/package.json (typecheck): unsafe shell operator around tsc",
      'packages/bypass-split/tsconfig.json: excludes test files via "**/*.test.ts"',
      "packages/bypass-split/tsconfig.json: omits test file packages/bypass-split/src/a.test.ts from typecheck",
      'packages/dead-split/tsconfig.json: excludes test files via "**/*.test.ts"',
      "packages/dead-split/tsconfig.json: omits test file packages/dead-split/src/a.test.ts from typecheck",
      'packages/harness-split/tsconfig.json: excludes test files via "test-runtime"',
      'packages/harness-split/tsconfig.tests.json: excludes test files via "**/__mocks__"',
      "packages/incomplete-split/tsconfig.json: omits test file "
        + "packages/incomplete-split/scripts/foo.test.ts from typecheck",
    ])
  })

  it("rejects direct/inherited test exclusions, omitted tests via narrow include, and stale allowlist entries", () => {
    const fixture = createFixtureRoot({
      "pnpm-workspace.yaml": [
        "packages:",
        '  - "packages/direct-excl"',
        '  - "packages/inherited-excl"',
        '  - "packages/narrow-include"',
        '  - "packages/clean-stale"',
      ].join("\n"),
      "packages/direct-excl/package.json": JSON.stringify({
        name: "@fixture/direct-excl",
        scripts: { typecheck: "tsc --noEmit -p tsconfig.typecheck.json" },
      }),
      "packages/direct-excl/tsconfig.typecheck.json": JSON.stringify({
        include: ["src/**/*.ts"],
        exclude: ["src/**/*.test.ts"],
      }),
      "packages/direct-excl/src/a.test.ts": "export {}\n",
      "packages/inherited-excl/package.json": JSON.stringify({
        name: "@fixture/inherited-excl",
        scripts: { typecheck: "tsc --noEmit" },
      }),
      "packages/inherited-excl/tsconfig.base.json": JSON.stringify({
        exclude: ["src/__mocks__"],
      }),
      "packages/inherited-excl/tsconfig.json": JSON.stringify({
        extends: "./tsconfig.base.json",
        include: ["src/**/*.ts"],
      }),
      "packages/inherited-excl/src/a.ts": "export {}\n",
      "packages/narrow-include/package.json": JSON.stringify({
        name: "@fixture/narrow-include",
        scripts: { typecheck: "tsc --noEmit" },
      }),
      "packages/narrow-include/tsconfig.json": JSON.stringify({
        include: ["src/index.ts"],
        references: [{ path: "./tsconfig.lint-extra.json" }],
      }),
      "packages/narrow-include/tsconfig.lint-extra.json": JSON.stringify({
        compilerOptions: { composite: true },
        include: ["src/**/*.test.ts"],
      }),
      "packages/narrow-include/src/index.ts": "export {}\n",
      "packages/narrow-include/src/index.test.ts": "export {}\n",
      "packages/clean-stale/package.json": JSON.stringify({
        name: "@fixture/clean-stale",
        scripts: { typecheck: "tsc --noEmit" },
      }),
      "packages/clean-stale/tsconfig.json": JSON.stringify({
        include: ["src/**/*.ts"],
      }),
      "packages/clean-stale/src/ok.test.ts": "export {}\n",
    })

    const result = validateTypecheckTestCoverage(
      fixture,
      new Set(["packages/clean-stale/tsconfig.json", "packages/missing/tsconfig.json"]),
    )
    expect(result.violations).toEqual([
      'packages/clean-stale/tsconfig.json: stale entry in pending test-exclusion allowlist',
      'packages/direct-excl/tsconfig.typecheck.json: excludes test files via "src/**/*.test.ts"',
      'packages/direct-excl/tsconfig.typecheck.json: omits test file packages/direct-excl/src/a.test.ts from typecheck',
      'packages/inherited-excl/tsconfig.json: excludes test files via "src/__mocks__"',
      'packages/narrow-include/tsconfig.json: omits test file packages/narrow-include/src/index.test.ts from typecheck',
      'packages/missing/tsconfig.json: unknown entry in pending test-exclusion allowlist',
    ])
  })
})

describe("static workspace packages knip coverage contract", () => {
  it("requires every non-exempt static package (including @alook/daemon) to run knip with config", () => {
    const result = validateStaticPackageKnipCoverage(
      repositoryRoot,
      PENDING_KNIP_EXEMPT_STATIC_PACKAGES,
    )
    expect(result.checkedPackages).toContain("@alook/daemon")
    expect(result.checkedPackages.length).toBeGreaterThanOrEqual(15)
    expect(result.violations).toEqual([])
  })

  it("rejects unlisted knip:false packages, bypass scripts, invalid configs, and stale allowlist entries", () => {
    const bypassScripts: Record<string, string> = {
      "bypass-true": "true",
      "bypass-or": "knip || true",
      "bypass-no-exit": "knip --no-exit-code",
      "bypass-quoted": 'knip "--no-exit-code"',
      "bypass-help": "knip --help",
      "bypass-max-issues": "knip --max-issues=9999",
      "bypass-production": "knip --production",
      "bypass-exclude": "knip --exclude files",
      "bypass-fix": "knip --fix",
      "bypass-redirect": "knip > /dev/null",
      "bypass-guarded-flag": "node ../../scripts/ci/runners/local-resource-guard.mjs --run web:knip -- knip --fix",
      "bypass-guarded-script": "node ../../scripts/ci/runners/other.mjs --run web:knip -- knip",
    }
    const fixtureFiles: Record<string, string> = {
      "scripts/ci/change-scope-manifest.json": JSON.stringify({
        packages: [
          { name: "@fixture/good", root: "packages/good", static: true, knip: true },
          { name: "@fixture/good-inline", root: "packages/good-inline", static: true, knip: true },
          { name: "@fixture/unlisted-false", root: "packages/unlisted-false", static: true, knip: false },
          { name: "@fixture/missing-wiring", root: "packages/missing-wiring", static: true, knip: true },
          { name: "@fixture/null-config", root: "packages/null-config", static: true, knip: true },
          { name: "@fixture/stale-exempt", root: "packages/stale-exempt", static: true, knip: true },
          { name: "@fixture/non-static", root: "packages/non-static", static: false, knip: false },
          ...Object.keys(bypassScripts).map((name) => ({
            name: `@fixture/${name}`,
            root: `packages/${name}`,
            static: true,
            knip: true,
          })),
        ],
      }),
      "packages/good/package.json": JSON.stringify({
        name: "@fixture/good",
        scripts: { knip: "knip" },
      }),
      "packages/good/knip.json": JSON.stringify({ project: ["src/**/*.ts"] }),
      "packages/good-inline/package.json": JSON.stringify({
        name: "@fixture/good-inline",
        scripts: { knip: "pnpm exec knip --strict --no-progress" },
        knip: { project: ["src/**/*.ts"] },
      }),
      "packages/unlisted-false/package.json": JSON.stringify({ name: "@fixture/unlisted-false" }),
      "packages/missing-wiring/package.json": JSON.stringify({ name: "@fixture/missing-wiring" }),
      "packages/null-config/package.json": JSON.stringify({
        name: "@fixture/null-config",
        scripts: { knip: "knip" },
        knip: null,
      }),
      "packages/stale-exempt/package.json": JSON.stringify({
        name: "@fixture/stale-exempt",
        scripts: { knip: "knip" },
      }),
      "packages/stale-exempt/knip.json": JSON.stringify({ project: ["src/**/*.ts"] }),
      "packages/non-static/package.json": JSON.stringify({ name: "@fixture/non-static" }),
    }
    for (const [name, script] of Object.entries(bypassScripts)) {
      fixtureFiles[`packages/${name}/package.json`] = JSON.stringify({
        name: `@fixture/${name}`,
        scripts: { knip: script },
        knip: { project: ["src/**/*.ts"] },
      })
    }

    const result = validateStaticPackageKnipCoverage(
      createFixtureRoot(fixtureFiles),
      new Set(["@fixture/stale-exempt", "@fixture/unknown"]),
    )
    const expectedBypassViolations = Object.keys(bypassScripts)
      .sort()
      .map((name) => (
        `@fixture/${name}: sets "knip": true without a valid "knip" script in packages/${name}/package.json`
      ))
    expect(result.violations).toEqual([
      ...expectedBypassViolations,
      '@fixture/missing-wiring: sets "knip": true without a valid "knip" script in '
        + "packages/missing-wiring/package.json",
      '@fixture/missing-wiring: sets "knip": true without a knip config in packages/missing-wiring/',
      '@fixture/null-config: sets "knip": true without a knip config in packages/null-config/',
      "@fixture/stale-exempt: stale entry in pending knip-exempt static package allowlist",
      '@fixture/unlisted-false: static package must set "knip": true in change-scope-manifest.json',
      "@fixture/unknown: unknown entry in pending knip-exempt static package allowlist",
    ])
  })
})
