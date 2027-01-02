import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createVitest } from "vitest/node"
import { ensureParaglide } from "../../../src/web/scripts/ensure-paraglide.mjs"
import { loadScopeManifest, matchedCiContractTests, validateExecutionPlan } from "./changed-scopes.mjs"
import { mergeIstanbulCoverageReports, sanitizeV8CoverageReport } from "./merge-unit-coverage.mjs"
import { validatePlanEnvelope } from "./validate-execution-plan.mjs"

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))
export const WORKERD_RUNTIME_PROJECTS = new Set([
  "web-runtime",
  "web-db-runtime",
  "blog-runtime",
  "ws-do-runtime",
  "queue-worker-runtime",
  "email-worker-runtime",
  "release-host-runtime",
  "auth-runtime",
  "api-runtime",
])
// Pure static TS-AST / repo-invariant contract tests in `ci-scripts` that import
// zero covered `src/` or `.mjs` modules. Running them under V8 coverage profiles
// `node_modules/typescript` across 1,500+ files (8.5x slower, causing 60s shard
// timeouts) while contributing 0% coverage.
export const NO_COVERAGE_CI_CONTRACT_SPECS = new Set([
  "scripts/ci/contracts/actor-egress-contract.test.ts",
  "scripts/ci/contracts/agents-doc-contract.test.ts",
  "scripts/ci/contracts/android-notification-policy-contract.test.ts",
  "scripts/ci/contracts/android-r8-proguard-contract.test.ts",
  "scripts/ci/contracts/api-error-code-contract.test.ts",
  "scripts/ci/contracts/bot-running-ssot-contract.test.ts",
  "scripts/ci/contracts/bot-wake-contract.test.ts",
  "scripts/ci/contracts/brand-font-ssot-contract.test.ts",
  "scripts/ci/contracts/canonical-ref-contract.test.ts",
  "scripts/ci/contracts/cli-cold-start-contract.test.ts",
  "scripts/ci/contracts/community-architecture-contract.test.ts",
  "scripts/ci/contracts/css-testid-prefix-collision-contract.test.ts",
  "scripts/ci/contracts/d1-deprecated-column-contract.test.ts",
  "scripts/ci/contracts/d1-destructive-migration-contract.test.ts",
  "scripts/ci/contracts/d1-dynamic-bind-contract.test.ts",
  "scripts/ci/contracts/d1-mutation-primary-session-contract.test.ts",
  "scripts/ci/contracts/daemon-vitest-shared-alias-contract.test.ts",
  "scripts/ci/contracts/desktop-keepalive-listener-contract.test.ts",
  "scripts/ci/contracts/dev-registry-isolation.test.ts",
  "scripts/ci/contracts/dom-translation-safety-contract.test.ts",
  "scripts/ci/contracts/e2e-selector-contract.test.ts",
  "scripts/ci/contracts/eslint-deprecation.test.ts",
  "scripts/ci/contracts/ime-keydown-contract.test.ts",
  "scripts/ci/contracts/web-copy-hygiene-contract.test.ts",
  "scripts/ci/contracts/web-i18n-ast-contract.test.ts",
  "scripts/ci/contracts/exported-type-uniqueness-contract.test.ts",
  "scripts/ci/contracts/file-line-limit-contract.test.ts",
  "scripts/ci/contracts/filename-convention-contract.test.ts",
  "scripts/ci/contracts/message-preview-hygiene-contract.test.ts",
  "scripts/ci/contracts/native-oauth-desktop.test.ts",
  "scripts/ci/contracts/native-webview-external-link-contract.test.ts",
  "scripts/ci/contracts/primitive-touch-and-tabs-contract.test.ts",
  "scripts/ci/contracts/process-kill-safety-contract.test.ts",
  "scripts/ci/contracts/runtime-perf-antipattern-contract.test.ts",
  "scripts/ci/contracts/shared-extensionless-import-contract.test.ts",
  "scripts/ci/contracts/soft-delete-message-fk-contract.test.ts",
  "scripts/ci/contracts/system-message-type-contract.test.ts",
  "scripts/ci/contracts/tauri-ipc-error-parity-contract.test.ts",
  "scripts/ci/contracts/test-tamper-pattern-contract.test.ts",
  "scripts/ci/contracts/vitest-fake-timers-idb-contract.test.ts",
  "scripts/ci/contracts/vitest-mock-import-order-contract.test.ts",
  "scripts/ci/contracts/web-api-import-boundary-contract.test.ts",
  "scripts/ci/contracts/web-error-localization-contract.test.ts",
  "scripts/ci/contracts/web-icon-button-tooltip-contract.test.ts",
  "scripts/ci/contracts/web-sdk-transport-contract.test.ts",
  "scripts/ci/contracts/web-view-effect-contract.test.ts",
  "scripts/ci/contracts/worker-analytics-contract.test.ts",
  "scripts/ci/contracts/worker-cron-contract.test.ts",
  "scripts/ci/contracts/worker-edge-cache-origin-contract.test.ts",
  "scripts/ci/contracts/worker-github-api-egress-contract.test.ts",
  "scripts/ci/contracts/worker-secrets-store-contract.test.ts",
  "scripts/ci/contracts/workers-stream-and-r2-contract.test.ts",
  "scripts/ci/contracts/write-fence-contract.test.ts",
  "scripts/ci/contracts/ws-socket-io-contract.test.ts",
])

export function isNoCoverageCiContractSpec(spec, root = ROOT) {
  return spec.project.name === "ci-scripts"
    && NO_COVERAGE_CI_CONTRACT_SPECS.has(relative(root, spec.moduleId).replaceAll("\\", "/"))
}
const PROJECT_FILE_WEIGHTS = {
  "web-runtime": 7.5,
  "web-db-runtime": 7.5,
  "blog-runtime": 5.0,
  "ws-do-runtime": 5.0,
  "queue-worker-runtime": 10.0,
  "email-worker-runtime": 10.0,
  "release-host-runtime": 5.0,
  "release-host-node": 1.0,
  "api-runtime": 10.0,
  "api-node": 1.0,
  "ci-scripts": 3.5,
  "daemon-node": 2.4,
  "daemon-pack": 10.0,
  "web-dom": 6.2,
  "blog-dom": 5.0,
  "web-contracts": 2.4,
  "web-tooling": 1.6,
  "@alook/agent-driver": 1.5,
  "ws-do-node": 1.2,
  "blog-node": 1.0,
  "web-node": 1.0,
  "@alook/shared": 0.6,
}
const HEAVY_FILE_WEIGHTS = {
  "scripts/ci/runners/changed-scopes.test.ts": 22,
  "scripts/ci/contracts/eslint-deprecation.test.ts": 18,
  "src/web/src/hooks/community/use-conversation-entry.dom.test.tsx": 30,
  "src/web/blog/src/components/guides/scenes/scenes.dom.test.tsx": 28,
  "src/web/src/test/e2e-history-profile.test.ts": 22,
  "src/web/src/hooks/community/use-conversation-entry.position.dom.test.tsx": 26,
  "src/web/src/lib/query-persister.directory-owners.dom.test.tsx": 24,
  "scripts/ci/runners/e2e-shards.test.ts": 18,
  "src/web/src/hooks/community/conversation-cache-reveal.dom.test.tsx": 24,
  "src/web/src/components/community/messages/list/message-list.retry-entry.dom.test.tsx": 24,
  "src/web/src/lib/query-persister.display-owners.dom.test.tsx": 22,
  "src/web/src/lib/query-persister.bot-directories.dom.test.tsx": 18,
  "src/web/src/test/architecture/vitest-workspace-config.test.ts": 14,
}

export function parseUnitShard(value) {
  if (!value) return null
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(value).trim())
  if (!match) throw new Error(`invalid --shard value (expected <index>/<total>): ${value}`)
  const index = Number(match[1])
  const total = Number(match[2])
  if (index > total) throw new Error(`invalid --shard index ${index} > total ${total}`)
  return { index, total }
}

function specRelativeFile(spec, root = ROOT) {
  return relative(root, spec.moduleId).replaceAll("\\", "/")
}

function specWeight(spec, root = ROOT) {
  const file = specRelativeFile(spec, root)
  if (Object.hasOwn(HEAVY_FILE_WEIGHTS, file)) return HEAVY_FILE_WEIGHTS[file]
  const base = PROJECT_FILE_WEIGHTS[spec.project.name] ?? 1.0
  if (WORKERD_RUNTIME_PROJECTS.has(spec.project.name)) return base
  try {
    const bytes = statSync(spec.moduleId).size
    return base * (0.7 + 0.3 * Math.min(3, bytes / 8192))
  } catch {
    return base
  }
}

export function partitionUnitSpecifications(specs, shard, { root = ROOT, runtimeSplit = null } = {}) {
  const identity = (spec) => JSON.stringify([spec.project.name, spec.moduleId])
  if (runtimeSplit === "only") {
    const assigned = specs
      .filter((spec) => WORKERD_RUNTIME_PROJECTS.has(spec.project.name))
      .sort((left, right) => identity(left).localeCompare(identity(right)))
    return { specs: assigned, totalSelected: specs.length, shard: shard ?? null }
  }
  const pool = runtimeSplit === "exclude"
    ? specs.filter((spec) => !WORKERD_RUNTIME_PROJECTS.has(spec.project.name))
    : specs
  const bucketCount = runtimeSplit === "exclude" && shard ? shard.total - 1 : (shard?.total ?? 1)
  if (runtimeSplit === "exclude" && shard && (shard.total < 2 || shard.index > bucketCount)) {
    throw new Error(`invalid --shard ${shard.index}/${shard.total} for --runtime-split exclude`)
  }
  if (!shard || bucketCount <= 1) {
    const assigned = [...pool].sort((left, right) => identity(left).localeCompare(identity(right)))
    return { specs: assigned, totalSelected: specs.length, shard: shard ?? null }
  }
  const intactGroups = new Map()
  const units = []
  for (const spec of pool) {
    const project = spec.project.name
    const file = specRelativeFile(spec, root)
    const weight = specWeight(spec, root)
    if (WORKERD_RUNTIME_PROJECTS.has(project)) {
      const group = intactGroups.get("__workerd_runtime__") || { key: "__workerd_runtime__\0", weight: 0, specs: [] }
      group.weight += weight
      group.specs.push(spec)
      intactGroups.set("__workerd_runtime__", group)
    } else {
      units.push({ key: `${project}\0${file}`, weight, specs: [spec] })
    }
  }
  units.push(...intactGroups.values())
  units.sort((left, right) => (right.weight - left.weight) || left.key.localeCompare(right.key))

  const buckets = Array.from({ length: bucketCount }, () => ({ load: 0, specs: [] }))
  for (const unit of units) {
    let target = 0
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].load < buckets[target].load) target = i
    }
    buckets[target].load += unit.weight
    buckets[target].specs.push(...unit.specs)
  }

  const assigned = buckets[shard.index - 1].specs
    .sort((left, right) => identity(left).localeCompare(identity(right)))
  return { specs: assigned, totalSelected: specs.length, shard }
}
export const CI_DEDICATED_TEST_FILES = [
  "src/daemon/agent-driver/src/pack.test.ts",
  "src/daemon/src/cli/daemon-lifecycle.real.test.ts",
  "src/daemon/src/cli/diagnostics-lifecycle.real.test.ts",
  "src/daemon/src/cli/daemon-stop.test.ts",
  "src/daemon/src/version.packed.test.ts",
  "src/daemon/src/agent-driver-bundle.packed.test.ts",
  "src/daemon/src/cli/daemon-self-update.real.test.ts",
]
const dedicatedFiles = new Set(CI_DEDICATED_TEST_FILES.map(file => resolve(ROOT, file)))

export function unitProjects(plan, manifest = loadScopeManifest()) {
  if (plan.suites.smoke.length) return { projects: undefined, fullProjects: [], smoke: plan.suites.smoke, ciContractTests: [] }
  const tasks = plan.full
    ? Object.keys(manifest.unit_tasks)
    : plan.suites.unit_tasks
  const ciContractTests = plan.full
    ? []
    : (plan.suites.ci_contracts ?? matchedCiContractTests(plan.paths ?? [], manifest))
  const projects = new Set(plan.full || ciContractTests.length ? ["ci-scripts"] : [])
  const fullProjects = new Set(plan.full ? ["ci-scripts"] : [])
  for (const task of tasks) {
    const entry = manifest.unit_tasks[task]
    if (!entry) throw new Error("unit task has no execution project: " + task)
    for (const project of entry.projects) {
      projects.add(project)
      if (entry.selection === "project") fullProjects.add(project)
    }
  }
  return { projects: [...projects].sort(), fullProjects: [...fullProjects].sort(), smoke: [], ciContractTests }
}

function moduleInput(path) {
  return /\.[cm]?[jt]sx?$/.test(path)
    && !/(?:^|\/)(?:vitest[^/]*|tsconfig[^/]*|eslint[^/]*|next\.config|.*setup[^/]*|.*env[^/]*)\.[^/]+$/.test(path)
}

export function projectFullReason(plan) {
  if (plan.full) return plan.full_reason || "full_policy"
  if (plan.changes.some((change) => !change.status.startsWith("M") && !change.status.startsWith("A"))) {
    return "deleted_or_renamed_input"
  }
  if (plan.paths.some((path) => !moduleInput(path))) return "nonmodule_input"
  return null
}

export async function selectUnitSpecifications(ctx, plan, scope, { ci = false } = {}) {
  const allowedProjects = scope.projects && new Set(scope.projects)
  const allowedCiContractFiles = !plan.full && scope.ciContractTests?.length
    ? new Set(scope.ciContractTests.map((file) => resolve(ROOT, file)))
    : null
  const inScope = (spec) => {
    if (allowedProjects && !allowedProjects.has(spec.project.name)) return false
    if (allowedCiContractFiles && spec.project.name === "ci-scripts") {
      return allowedCiContractFiles.has(spec.moduleId)
    }
    return true
  }
  const discovered = (await ctx.globTestSpecifications(scope.smoke)).filter(inScope)
  const delegated = ci ? discovered.filter(spec => dedicatedFiles.has(spec.moduleId)) : []
  const eligible = spec => inScope(spec) && (!ci || !dedicatedFiles.has(spec.moduleId))
  const all = discovered.filter(eligible)
  const fullReason = scope.smoke.length ? "main_smoke" : projectFullReason(plan)
  let selected
  let fallback = null
  if (fullReason) selected = all
  else {
    try {
      selected = all.length ? (await ctx.getRelevantTestSpecifications(all.map((spec) => spec.moduleId))).filter(eligible) : []
    } catch (error) {
      fallback = { reason: "native_related_analysis_failed", detail: error instanceof Error ? error.message : String(error) }
      selected = all
    }
    const fullProjects = new Set(scope.fullProjects)
    const directlyChanged = new Set(plan.changes.flatMap((change) => [
      resolve(ROOT, change.path), ...(change.old_path ? [resolve(ROOT, change.old_path)] : []),
    ]))
    selected.push(...all.filter((spec) =>
      fullProjects.has(spec.project.name)
      || directlyChanged.has(spec.moduleId)
      || (allowedCiContractFiles?.has(spec.moduleId) ?? false),
    ))
  }
  const identity = (spec) => JSON.stringify([spec.project.name, spec.moduleId])
  const specs = [...new Map(selected.map((spec) => [identity(spec), spec])).values()]
    .sort((left, right) => identity(left).localeCompare(identity(right)))
  return {
    specs,
    receipt: {
      plan_hash: plan.plan_hash,
      mode: fallback ? "project_full" : fullReason || "native_related",
      fallback,
      cache: "bypassed",
      execution: null,
      discovered_files: discovered.length,
      delegated_files: delegated.map(spec => ({ project: spec.project.name, file: relative(ROOT, spec.moduleId).replaceAll("\\", "/") })),
      selected_files: specs.length,
      projects: scope.projects || [],
      files: specs.map((spec) => ({ project: spec.project.name, file: relative(ROOT, spec.moduleId).replaceAll("\\", "/") })),
    },
  }
}

export function buildUnitVitestOptions(plan, scope, { ci = false, coverage = false, coverageProvider = "v8", fsModuleCache, shard = null, blobFile, emitBlob = false, coverageDir } = {}) {
  const defaultBlob = shard ? `.vitest-reports/unit-shard-${shard.index}.blob` : ".vitest-reports/unit.blob"
  const writeBlob = (coverage || emitBlob) && blobFile !== null
  return {
    root: ROOT,
    watch: false,
    project: coverage ? undefined : scope.projects,
    passWithNoTests: coverage || emitBlob || Boolean(shard),
    related: plan.full || scope.smoke.length ? undefined : plan.paths.map((path) => resolve(ROOT, path)),
    ...(fsModuleCache === undefined ? {} : { fsModuleCache }),
    ...(ci ? { silent: "passed-only" } : {}),
    ...(coverage ? {
      coverage: {
        enabled: true,
        provider: coverageProvider,
        include: plan.coverage.include_roots,
        reporter: ["json", ci ? "text-summary" : "text"],
        reportOnFailure: true,
        ...(coverageDir ? { reportsDirectory: resolve(ROOT, coverageDir) } : {}),
      },
    } : {}),
    ...(writeBlob ? {
      reporters: [ci ? "minimal" : "default", "blob"],
      outputFile: { blob: resolve(ROOT, blobFile || defaultBlob) },
    } : ci ? {
      reporters: ["minimal"],
    } : {}),
  }
}

export function formatReceiptOutput(receipt, { list = false, receiptFile } = {}) {
  if (list || !receiptFile) return JSON.stringify(receipt, null, 2) + "\n"
  const { plan_hash, mode, discovered_files, selected_files, delegated_files, projects, shard, total_selected_files } = receipt
  const shardText = shard ? `, shard ${shard.index}/${shard.total} of ${total_selected_files}` : ""
  return `Unit selection (${mode}${shardText}): ${selected_files}/${discovered_files} files across ${projects.length} project(s), ${delegated_files.length} delegated, plan ${String(plan_hash).slice(0, 12)} -> ${receiptFile}\n`
}

export function ensureParaglideForScope(scope, { root = ROOT, ensure = ensureParaglide } = {}) {
  const needsParaglide = !scope.projects
    || scope.projects.some(
      (project) => project.startsWith("web-") || project.startsWith("blog-") || project === "storybook",
    )
  if (needsParaglide && existsSync(resolve(root, "src/web/messages/en.json"))) {
    ensure(resolve(root, "src/web"))
  }
}

export async function runUnitTests(plan, { ci = false, list = false, receiptFile, coverage = false, shard = null, runtimeSplit = null, blobFile, coverageDir } = {}) {
  validateExecutionPlan(plan)
  const scope = unitProjects(plan)
  if (scope.projects?.length === 0 && !scope.smoke.length) return null
  process.env.TEST = "true"
  process.env.VITEST = "true"
  process.env.NODE_ENV ??= "test"
  const allRuntimeScope = Boolean(scope.projects?.length && scope.projects.every((name) => WORKERD_RUNTIME_PROJECTS.has(name)))
  const runtimeOnly = allRuntimeScope || runtimeSplit === "only"
  const primaryProvider = runtimeOnly ? "istanbul" : "v8"
  const opts = buildUnitVitestOptions(plan, scope, {
    ci,
    coverage,
    coverageProvider: primaryProvider,
    fsModuleCache: runtimeOnly ? false : undefined,
    shard,
    blobFile,
    coverageDir,
  })
  ensureParaglideForScope(scope)
  const ctx = await createVitest(opts)
  let primaryClosed = false
  const closePrimary = async () => {
    if (!primaryClosed) {
      primaryClosed = true
      await ctx.close()
    }
  }
  try {
    if (coverage && !list) await ctx.standalone()
    const selected = await selectUnitSpecifications(ctx, plan, scope, { ci })
    const partitioned = partitionUnitSpecifications(selected.specs, shard, { runtimeSplit })
    const activeSpecs = partitioned.specs
    if (shard) {
      selected.receipt.shard = { index: shard.index, total: shard.total }
      selected.receipt.total_selected_files = partitioned.totalSelected
      selected.receipt.selected_files = activeSpecs.length
      selected.receipt.files = activeSpecs.map((spec) => ({
        project: spec.project.name,
        file: relative(ROOT, spec.moduleId).replaceAll("\\", "/"),
      }))
    }
    if (receiptFile) {
      mkdirSync(dirname(resolve(receiptFile)), { recursive: true })
      writeFileSync(receiptFile, JSON.stringify(selected.receipt, null, 2) + "\n")
    }
    process.stdout.write(formatReceiptOutput(selected.receipt, { list, receiptFile }))
    if (list) return selected.receipt
    if (activeSpecs.length === 0 && !coverage) {
      selected.receipt.execution = { unhandled_errors: 0, files: [] }
      if (receiptFile) writeFileSync(receiptFile, JSON.stringify(selected.receipt, null, 2) + "\n")
      return selected.receipt
    }
    if (!coverage) await ctx.standalone()

    const runtimeSpecs = coverage && primaryProvider === "v8"
      ? activeSpecs.filter((spec) => WORKERD_RUNTIME_PROJECTS.has(spec.project.name))
      : []
    const noCoverageSpecs = coverage && primaryProvider === "v8"
      ? activeSpecs.filter((spec) => isNoCoverageCiContractSpec(spec))
      : []
    const primarySpecs = (runtimeSpecs.length > 0 || noCoverageSpecs.length > 0)
      ? activeSpecs.filter((spec) => !WORKERD_RUNTIME_PROJECTS.has(spec.project.name) && !isNoCoverageCiContractSpec(spec))
      : activeSpecs

    const testModules = []
    let unhandledErrors = 0
    let wroteBlob = false
    const reportDir = resolve(ROOT, coverageDir || "coverage")
    const reportPath = resolve(reportDir, "coverage-final.json")

    if (primarySpecs.length > 0 || (coverage && runtimeSpecs.length === 0 && noCoverageSpecs.length === 0)) {
      const result = await ctx.runTestSpecifications(primarySpecs, true)
      unhandledErrors += result.unhandledErrors.length
      testModules.push(...result.testModules)
      if (coverage && blobFile !== null) wroteBlob = true
      if (coverage && primaryProvider === "v8" && existsSync(reportPath)) {
        const sanitized = sanitizeV8CoverageReport(JSON.parse(readFileSync(reportPath, "utf8")))
        writeFileSync(reportPath, JSON.stringify(sanitized))
      }
    }

    const runSecondaryPass = async (specs, passScope, passOptions) => {
      await closePrimary()
      const ids = new Set(specs.map((spec) => JSON.stringify([spec.project.name, spec.moduleId])))
      const passCtx = await createVitest(buildUnitVitestOptions(plan, passScope, passOptions))
      try {
        await passCtx.standalone()
        const discovered = await passCtx.globTestSpecifications(scope.smoke)
        const matched = discovered
          .filter((spec) => ids.has(JSON.stringify([spec.project.name, spec.moduleId])))
          .sort((left, right) => JSON.stringify([left.project.name, left.moduleId]).localeCompare(JSON.stringify([right.project.name, right.moduleId])))
        const passResult = await passCtx.runTestSpecifications(matched, true)
        unhandledErrors += passResult.unhandledErrors.length
        testModules.push(...passResult.testModules)
        if ((passOptions.coverage || passOptions.emitBlob) && passOptions.blobFile !== null) wroteBlob = true
      } finally {
        await passCtx.close()
      }
    }

    if (runtimeSpecs.length > 0) {
      const v8Report = primarySpecs.length > 0 && existsSync(reportPath)
        ? JSON.parse(readFileSync(reportPath, "utf8"))
        : null
      const runtimeCoverageDir = resolve(reportDir, ".workerd-istanbul")
      await runSecondaryPass(runtimeSpecs, scope, {
        ci,
        coverage: true,
        coverageProvider: "istanbul",
        fsModuleCache: false,
        shard,
        blobFile: wroteBlob ? null : blobFile,
        coverageDir: runtimeCoverageDir,
      })
      const runtimeReportPath = resolve(runtimeCoverageDir, "coverage-final.json")
      const runtimeReport = existsSync(runtimeReportPath)
        ? JSON.parse(readFileSync(runtimeReportPath, "utf8"))
        : {}
      const combined = v8Report
        ? mergeIstanbulCoverageReports([v8Report, runtimeReport], { root: ROOT })
        : runtimeReport
      mkdirSync(dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, JSON.stringify(combined))
      rmSync(runtimeCoverageDir, { recursive: true, force: true })
    }

    if (noCoverageSpecs.length > 0) {
      await runSecondaryPass(noCoverageSpecs, { ...scope, projects: ["ci-scripts"] }, {
        ci,
        coverage: false,
        shard,
        emitBlob: !wroteBlob && blobFile !== null,
        blobFile: wroteBlob ? null : blobFile,
      })
    }

    selected.receipt.execution = {
      unhandled_errors: unhandledErrors,
      files: testModules.map((module) => ({
        project: module.project.name,
        file: relative(ROOT, module.moduleId).replaceAll("\\", "/"),
        state: module.state(),
        ok: module.ok(),
      })),
    }
    if (receiptFile) writeFileSync(receiptFile, JSON.stringify(selected.receipt, null, 2) + "\n")
    if (coverage && primarySpecs.length === 0 && runtimeSpecs.length === 0 && !existsSync(reportPath)) {
      mkdirSync(dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, "{}")
    }
    if (unhandledErrors > 0 || testModules.some((module) => !module.ok())) {
      throw new Error("selected unit tests failed")
    }
    const actual = new Set(testModules.map((module) => JSON.stringify([module.project.name, module.moduleId])))
    if (activeSpecs.some((spec) => !actual.has(JSON.stringify([spec.project.name, spec.moduleId])))) {
      throw new Error("selected unit test did not execute")
    }
    return selected.receipt
  } finally {
    await closePrimary()
  }
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const args = { ci: false, list: false, coverage: false }
  let planFile
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]
    if (flag === "--ci") args.ci = true
    else if (flag === "--list") args.list = true
    else if (flag === "--coverage") args.coverage = true
    else if (flag === "--receipt") args.receiptFile = argv[++index]
    else if (flag === "--plan") planFile = argv[++index]
    else if (flag === "--shard") args.shard = parseUnitShard(argv[++index])
    else if (flag === "--runtime-split") {
      const value = argv[++index]
      if (value !== "exclude" && value !== "only") throw new Error("invalid --runtime-split value: " + value)
      args.runtimeSplit = value
    }
    else if (flag === "--blob") args.blobFile = argv[++index]
    else if (flag === "--coverage-dir") args.coverageDir = argv[++index]
    else throw new Error("unknown or incomplete unit option: " + flag)
  }
  const plan = planFile ? validateExecutionPlan(JSON.parse(readFileSync(planFile, "utf8")))
    : validatePlanEnvelope({ planJson: env.CI_EXECUTION_PLAN, planFile: env.CI_EXECUTION_PLAN_FILE, planHash: env.CI_PLAN_HASH })
  return runUnitTests(plan, args)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => { process.stderr.write(String(error) + "\n"); process.exitCode = 1 })
}
