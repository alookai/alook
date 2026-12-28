import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { workspacePackageRoots } from "../../workspace-packages.mjs"

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))
const CI_CONTRACT_DISK_ROOT = "scripts/ci/contracts"
const CI_CONTRACT_DISK_PATTERN = /^scripts\/ci\/contracts\/.+\.test\.[cm]?[jt]sx?$/
const CI_CONTRACT_MANIFEST_PATTERN = /^scripts\/ci\/.+\.test\.ts$/
const FULL_ONLY_CONTRACT_PATTERN = /^scripts\/ci\/contracts\/.+\.test\.ts$/

function normalizePath(path) {
  return path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "")
}

function sorted(values) {
  return [...new Set(values.filter((value) => value !== null && value !== undefined))].sort()
}

function packageManifest(scopePackage, root = ROOT) {
  return JSON.parse(readFileSync(resolve(root, scopePackage.root, "package.json"), "utf8"))
}

function listDiskCiContractTests(root) {
  const contractsDir = resolve(root, CI_CONTRACT_DISK_ROOT)
  if (!existsSync(contractsDir)) return []
  const discovered = []
  const visitedDirs = new Set()
  const walk = (directory) => {
    const realDir = realpathSync(directory)
    if (visitedDirs.has(realDir)) return
    visitedDirs.add(realDir)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
        continue
      }
      if (entry.isSymbolicLink()) {
        const targetStat = statSync(fullPath, { throwIfNoEntry: false })
        if (targetStat?.isDirectory()) {
          walk(fullPath)
          continue
        }
        if (!targetStat?.isFile()) continue
      } else if (!entry.isFile()) {
        continue
      }
      const relPath = normalizePath(relative(root, fullPath))
      if (CI_CONTRACT_DISK_PATTERN.test(relPath)) discovered.push(relPath)
    }
  }
  walk(contractsDir)
  return discovered.sort()
}

function validateCodecovTargets(manifest, root) {
  const source = readFileSync(resolve(root, "codecov.yml"), "utf8").replaceAll("\r\n", "\n")
  const projectSection = source.match(/^[ ]{4}project:\n([\s\S]*?)^[ ]{4}patch:/m)?.[1]
  if (!projectSection) throw new Error("codecov.yml project status section is missing")
  const configuredNames = [...projectSection.matchAll(/^[ ]{6}([^\s:\n][^:\n]*):$/gm)]
    .map((match) => match[1])
    .sort()
  const manifestNames = Object.keys(manifest.codecov_targets).sort()
  if (JSON.stringify(configuredNames) !== JSON.stringify(manifestNames)) {
    throw new Error("scope manifest Codecov project target names do not match codecov.yml")
  }
  for (const [name, target] of Object.entries(manifest.codecov_targets)) {
    const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const escapedPath = target.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const contract = new RegExp(
      `^[ ]{6}${escapedName}:\\n[ ]{8}informational: true\\n[ ]{8}target: auto\\n[ ]{8}paths:\\n[ ]{10}- ${escapedPath}/\\*\\*$`,
      "m",
    )
    if (!contract.test(projectSection)) {
      throw new Error(`scope manifest Codecov target does not match codecov.yml: ${name}`)
    }
  }
}

function validateCiContractManifest(manifest, root) {
  if (!Array.isArray(manifest.ci_contract_tests) || manifest.ci_contract_tests.length === 0) {
    throw new Error("CI contract tests must be a nonempty array")
  }
  const contractFiles = manifest.ci_contract_tests.map((entry) => entry?.file)
  if (new Set(contractFiles).size !== contractFiles.length) {
    throw new Error("CI contract test files must be unique")
  }
  for (const entry of manifest.ci_contract_tests) {
    if (!entry || typeof entry.file !== "string" || entry.file.includes("..") || entry.file.includes("\\")
      || !CI_CONTRACT_MANIFEST_PATTERN.test(entry.file)) {
      throw new Error(`invalid CI contract test path: ${entry?.file}`)
    }
    if (!statSync(resolve(root, entry.file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing CI contract test: ${entry.file}`)
    }
    const isValidPrefix = (prefix) => {
      if (typeof prefix !== "string" || prefix.includes("..") || prefix.includes("\\")) return false
      return prefix.startsWith("src/") || prefix.startsWith("tests/") || /^[A-Za-z0-9._-]+\.md$/.test(prefix)
    }
    if (!Array.isArray(entry.prefixes) || entry.prefixes.length === 0
      || entry.prefixes.some((prefix) => !isValidPrefix(prefix))) {
      throw new Error(`invalid CI contract prefixes for ${entry.file}`)
    }
  }

  if (!Array.isArray(manifest.full_only_ci_contract_tests)) {
    throw new Error("full-only CI contract tests must be an array")
  }
  const fullOnlyFiles = manifest.full_only_ci_contract_tests
  if (new Set(fullOnlyFiles).size !== fullOnlyFiles.length) {
    throw new Error("full-only CI contract test files must be unique")
  }
  const contractFileSet = new Set(contractFiles)
  for (const file of fullOnlyFiles) {
    if (typeof file !== "string" || file.includes("..") || file.includes("\\")
      || !FULL_ONLY_CONTRACT_PATTERN.test(file)) {
      throw new Error(`invalid full-only CI contract test path: ${file}`)
    }
    if (!statSync(resolve(root, file), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing full-only CI contract test: ${file}`)
    }
    if (contractFileSet.has(file)) {
      throw new Error(`CI contract test cannot be in both ci_contract_tests and full_only_ci_contract_tests: ${file}`)
    }
  }

  const fullOnlyFileSet = new Set(fullOnlyFiles)
  const unregistered = listDiskCiContractTests(root)
    .filter((file) => !contractFileSet.has(file) && !fullOnlyFileSet.has(file))
  if (unregistered.length > 0) {
    throw new Error(
      `unregistered CI contract test(s) on disk (add to ci_contract_tests or full_only_ci_contract_tests): ${unregistered.join(", ")}`,
    )
  }
}

const ALLOWED_KNIP_FLAGS = new Set([
  "--no-progress",
  "--cache",
  "--strict",
  "--treat-config-hints-as-errors",
])

const LOCAL_GUARD_SCRIPT_RE = /^(?:\.\.\/)*scripts\/ci\/runners\/local-resource-guard\.mjs$/
const SAFE_GUARD_LABEL_RE = /^[A-Za-z0-9:._-]+$/

export function isValidKnipScript(scriptBody) {
  if (typeof scriptBody !== "string") return false
  const trimmed = scriptBody.replace(/^[ \t]+|[ \t]+$/g, "")
  if (!trimmed) return false
  const tokens = trimmed.split(/[ \t]+/)
  let offset = 0
  if (
    tokens[0] === "node"
    && LOCAL_GUARD_SCRIPT_RE.test(tokens[1] ?? "")
    && tokens[2] === "--run"
    && SAFE_GUARD_LABEL_RE.test(tokens[3] ?? "")
    && tokens[4] === "--"
  ) {
    offset = 5
  }
  const cmdIndex = tokens[offset] === "pnpm" && tokens[offset + 1] === "exec" ? offset + 2 : offset
  if (tokens[cmdIndex] !== "knip") return false
  return tokens.slice(cmdIndex + 1).every((flag) => ALLOWED_KNIP_FLAGS.has(flag))
}

export function validateScopeManifest(manifest, options = {}) {
  const root = options.root || ROOT
  if (manifest.schema_version !== 2 || manifest.policy_version !== 4) {
    throw new Error("scope manifest schema/policy version must be 2/4")
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error("scope manifest packages are required")
  }

  const names = manifest.packages.map((entry) => entry.name)
  const roots = manifest.packages.map((entry) => normalizePath(entry.root))
  if (new Set(names).size !== names.length) throw new Error("package names must be unique")
  if (new Set(roots).size !== roots.length) throw new Error("package root must be unique")
  const workspaceRoots = workspacePackageRoots(root).sort()
  if (JSON.stringify([...roots].sort()) !== JSON.stringify(workspaceRoots)) {
    throw new Error("scope manifest package roots must exactly match pnpm-workspace.yaml")
  }

  for (const [kind, registry] of Object.entries(manifest.suites)) {
    if (new Set(registry).size !== registry.length) throw new Error(`${kind} suite IDs must be unique`)
    for (const entry of manifest.packages) {
      for (const suite of entry[`${kind}_suites`]) {
        if (!registry.includes(suite)) throw new Error(`unknown ${kind} suite: ${suite}`)
      }
    }
    const declared = sorted(manifest.packages.flatMap((entry) => entry[`${kind}_suites`]))
    if (JSON.stringify([...registry].sort()) !== JSON.stringify(declared)) {
      throw new Error(`${kind} suite registry must exactly match package declarations`)
    }
  }
  const pathSuiteRoots = manifest.path_suites.map((entry) => normalizePath(entry.root))
  if (new Set(pathSuiteRoots).size !== pathSuiteRoots.length) {
    throw new Error("path suite roots must be unique")
  }
  for (const entry of manifest.path_suites) {
    for (const suite of entry.integration_suites ?? []) {
      if (!manifest.suites.integration.includes(suite)) {
        throw new Error(`unknown path integration suite: ${suite}`)
      }
    }
    for (const suite of entry.linux_suites ?? []) {
      if (!manifest.suites.linux.includes(suite)) {
        throw new Error(`unknown path linux suite: ${suite}`)
      }
    }
  }

  for (const entry of manifest.packages) {
    const workspacePackage = packageManifest(entry, root)
    if (workspacePackage.name !== entry.name) {
      throw new Error(`package manifest mismatch for ${entry.root}`)
    }
    if (entry.codecov_target && !manifest.codecov_targets[entry.codecov_target]) {
      throw new Error(`unknown Codecov target: ${entry.codecov_target}`)
    }
    if (entry.unit_root && !workspacePackage.scripts?.test) {
      throw new Error(`${entry.name} declares test scope without a package script`)
    }
    if (entry.knip && !isValidKnipScript(workspacePackage.scripts?.knip)) {
      throw new Error(`${entry.name} declares knip scope without a valid knip package script`)
    }
  }

  const knownSpec = (spec) => typeof spec === "string" && !spec.includes("..") && !spec.includes("\\")
    && spec.endsWith(".spec.ts") && (options.specs
      ? options.specs.includes(spec)
      : statSync(resolve(root, manifest.ui.root, spec), { throwIfNoEntry: false })?.isFile())
  for (const contractSpecs of Object.values(manifest.ui.contracts)) {
    for (const spec of contractSpecs) {
      if (!knownSpec(spec)) throw new Error(`unknown UI spec: ${spec}`)
    }
  }
  const groups = manifest.ui.groups
  for (const [label, prefixes] of [["full-scope", manifest.ui.full_prefixes], ["update-gate", manifest.ui.update_gate_prefixes]]) {
    if (!Array.isArray(prefixes) || prefixes.length === 0 || prefixes.some((prefix) => typeof prefix !== "string"
      || !prefix.startsWith("src/") || prefix.includes("..") || prefix.includes("\\"))) {
      throw new Error(`UI ${label} prefixes must be repository source paths`)
    }
  }
  if (!Array.isArray(groups) || new Set(groups.map((group) => group.name)).size !== groups.length) {
    throw new Error("UI feature group names must be unique")
  }
  for (const group of groups) {
    if (!group.name || !Array.isArray(group.prefixes) || group.prefixes.length === 0
      || !Array.isArray(group.specs) || group.specs.length === 0) {
      throw new Error("UI feature groups require a name, prefixes and specs")
    }
    for (const prefix of group.prefixes) {
      if (typeof prefix !== "string" || !/^src\/(?:api|web|ws-do)\//.test(prefix)
        || prefix.includes("..") || prefix.includes("\\")) {
        throw new Error(`invalid UI feature prefix: ${prefix}`)
      }
    }
    for (const spec of group.specs) {
      if (!knownSpec(spec)) throw new Error(`unknown UI spec: ${spec}`)
    }
  }
  if (!Array.isArray(manifest.smoke_tests) || manifest.smoke_tests.length === 0
    || new Set(manifest.smoke_tests).size !== manifest.smoke_tests.length
    || manifest.smoke_tests.some((path) => typeof path !== "string" || path.includes("..")
      || !/^(?:scripts\/ci|src\/(?:api|shared|web))\/.+\.test\.[cm]?[jt]sx?$/.test(path))) {
    throw new Error("main smoke tests must be unique repository test paths")
  }
  for (const path of manifest.smoke_tests) {
    if (!statSync(resolve(root, path), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`missing main smoke test: ${path}`)
    }
  }
  validateCiContractManifest(manifest, root)
  validateCodecovTargets(manifest, root)
  sorted(manifest.integrity_paths)
  return manifest
}
