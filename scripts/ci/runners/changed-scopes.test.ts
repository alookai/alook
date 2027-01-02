import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import ts from "typescript"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { unwrap } from "../contracts/ast-scan-helpers"
import rootVitestConfig from "../../../vitest.config.mts"
import {
  buildExecutionPlan as createExecutionPlan,
  createUnitMatrix,
  hasRuntimeUnitTasks,
  queryNativeTasks,
  loadScopeManifest,
  matchedCiContractTests,
  packageDependencyVersionChanged,
  parseNameStatus,
  projectPlan,
  stablePlanJson,
  unitShardCount,
  validateExecutionPlan,
  validateScopeManifest,
} from "./changed-scopes.mjs"
import { queryNativeUiFacts, validateNativeUiFacts } from "./e2e-shards.mjs"

let nativeFixture: { root: string; base: string; compatibilityBase: string } | undefined
let nativeInventory: ReturnType<typeof queryNativeTasks>["inventory"]

function nativeRepository() {
  if (nativeFixture) return nativeFixture
  const source = resolve(import.meta.dirname, "../../..")
  const { root } = workspaceFixture()
  const paths = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: source, encoding: "utf8", env: cleanGitEnvironment() }).split("\0").filter(Boolean)
  for (const file of paths) {
    if (!existsSync(join(source, file))) continue
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    const metadata = /(?:^|\/)package\.json$/.test(file) || file.endsWith(".json")
      || ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "turbo.json", ".gitignore", "codecov.yml"].includes(file)
      || /^scripts\/ci\/.*\.mjs$/.test(file) || file === "scripts/workspace-packages.mjs"
      || file === "src/web/.gitignore" || file === "src/web/scripts/ensure-paraglide.mjs"
    writeFileSync(target, metadata ? readFileSync(join(source, file)) : "")
  }
  symlinkSync(join(source, "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  symlinkSync(join(source, "src/web/node_modules"), join(root, "src/web/node_modules"), process.platform === "win32" ? "junction" : "dir")
  writeFileSync(join(root, "src/web/playwright.config.ts"), 'export default { testDir: "./src/test/e2e-ui", fullyParallel: false, workers: 1, retries: 0, projects: [{ name: "chromium" }] }')
  for (const file of paths.filter(path => /^src\/web\/src\/test\/e2e-ui\/.+\.spec\.ts$/.test(path))) {
    if (existsSync(join(source, file))) writeFileSync(join(root, file), 'import { test } from "@playwright/test"; test(' + JSON.stringify(file) + ', () => {})')
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: cleanGitEnvironment() })
  git("init", "--quiet")
  writeFileSync(join(root, ".git/info/exclude"), "/node_modules\n/src/web/node_modules\n")
  git("config", "user.name", "Native task fixture")
  git("config", "user.email", "native-tasks@example.test")
  git("config", "commit.gpgsign", "false")
  mkdirSync(join(root, "fixture-hooks"))
  git("config", "core.hooksPath", join(root, "fixture-hooks"))
  git("add", ".")
  git("commit", "--quiet", "-m", "native task input baseline")
  const base = git("rev-parse", "HEAD").trim()
  nativeFixture = { root, base, compatibilityBase: base }
  const packagePath = join(root, "src/web/package.json")
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"))
  pkg.dependencies["react-resizable-panels"] = "4.12.3"
  writeFileSync(packagePath, JSON.stringify(pkg))
  git("add", "src/web/package.json")
  git("commit", "--quiet", "-m", "baseline compatibility version")
  nativeFixture.compatibilityBase = git("rev-parse", "HEAD").trim()
  git("reset", "--hard", "--quiet", base)
  nativeInventory = queryNativeTasks({ root, baseSha: base, headSha: base }).inventory
  return nativeFixture
}

const nativeObservations = new Map<string, ReturnType<typeof queryNativeTasks>>()
function nativeFacts(changes) {
  const observationKey = JSON.stringify(changes)
  if (nativeObservations.has(observationKey)) return structuredClone(nativeObservations.get(observationKey))
  const { root, base } = nativeRepository()
  const saved = new Map<string, Buffer | null>()
  try {
    for (const change of changes) {
      for (const original of [change.old_path, change.path].filter(Boolean)) {
        const file = resolve(root, String(original).replaceAll("\\", "/"))
        if (!file.startsWith(root + "/")
          || ["turbo.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].some(name => file === join(root, name))) continue
        if (!saved.has(file)) saved.set(file, existsSync(file) ? readFileSync(file) : null)
        if (original === change.old_path || change.status?.startsWith("D")) {
          if (existsSync(file)) unlinkSync(file)
        } else {
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(file, file.endsWith("/package.json") ? JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), nativeFixtureChange: true }) : "native task fixture changed bytes\n")
        }
      }
    }
    const facts = queryNativeTasks({ root, baseSha: base, headSha: base })
    nativeObservations.set(observationKey, structuredClone(facts))
    return facts
  } finally {
    for (const [file, bytes] of saved) {
      if (bytes) writeFileSync(file, bytes)
      else if (existsSync(file)) unlinkSync(file)
    }
  }
}

// Policy projections share one real observation of this immutable one-case-per-file,
// single-partition fixture. Native selection and CLI integration tests below still
// invoke the collector independently; this helper does not predict native shards.
let browserFacts: ReturnType<typeof queryNativeUiFacts>
function buildExecutionPlan(changes, options = {}) {
  const settings = { nativeTasks: nativeFacts(changes), ...options }
  const draft = createExecutionPlan(changes, settings)
  if (!draft.jobs.ui_e2e) return draft
  const selection = [...draft.ui.specs].sort()
  const files = selection[0] === "all" ? browserFacts.files : selection
  const cases = browserFacts.cases.filter(test => files.includes(test.file))
  const weights = Object.fromEntries(files.map(file => [file, browserFacts.weights[file]!]))
  const weight = Math.round(files.reduce((sum, file) => sum + weights[file]!, 0) * 100) / 100
  const nativeUi = validateNativeUiFacts({
    ...browserFacts,
    selection,
    files,
    cases,
    weights,
    shards: [{ current: 1, total: 1, weight, files, cases: cases.map(test => test.key) }],
  }, draft.ui.specs)
  return createExecutionPlan(changes, { ...settings, nativeUi })
}

function classifyPaths(paths, options = {}) {
  return buildExecutionPlan(paths.map(path => ({ status: "M", path })), options)
}

beforeAll(() => {
  browserFacts = queryNativeUiFacts(["all"], { root: nativeRepository().root, shardCount: 1 })
})
let reusableGitWorktree: { root: string; gitDir: string; busy: boolean } | undefined

afterAll(() => {
  if (reusableGitWorktree) {
    const baseline = nativeFixture
    if (baseline) {
      execFileSync("git", ["worktree", "remove", "--force", reusableGitWorktree.root], { cwd: baseline.root, env: cleanGitEnvironment(), stdio: "ignore" })
    }
    reusableGitWorktree = undefined
  }
  if (nativeFixture) rmSync(nativeFixture.root, { recursive: true, force: true })
})

const sha = (character: string) => character.repeat(40)
const modified = (...paths: string[]) => paths.map((path) => ({ status: "M", path }))

function plan(paths: string[], options = {}) {
  return buildExecutionPlan(modified(...paths), {
    baseSha: sha("a"),
    headSha: sha("b"),
    ...options,
  })
}

function resignPlan(value) {
  const { plan_hash: _ignored, ...unsigned } = value
  return {
    ...value,
    plan_hash: createHash("sha256").update(stablePlanJson(unsigned)).digest("hex"),
  }
}

function workspaceFixture({
  codecov = (source: string) => source,
} = {}) {
  const manifest = loadScopeManifest()
  const root = mkdtempSync(join(tmpdir(), "alook-ci-workspace-"))
  writeFileSync(
    join(root, "pnpm-workspace.yaml"),
    readFileSync("pnpm-workspace.yaml", "utf8"),
  )
  writeFileSync(
    join(root, "codecov.yml"),
    codecov(readFileSync("codecov.yml", "utf8")),
  )
  for (const scopePackage of manifest.packages) {
    const packageRoot = join(root, scopePackage.root)
    mkdirSync(packageRoot, { recursive: true })
    writeFileSync(
      join(packageRoot, "package.json"),
      readFileSync(join(scopePackage.root, "package.json"), "utf8"),
    )
  }
  for (const path of [
    ...manifest.smoke_tests,
    ...manifest.ci_contract_tests.map((entry) => entry.file),
    ...(manifest.full_only_ci_contract_tests ?? []),
  ]) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), "")
  }
  return { manifest, root }
}

function localGitEnvironmentNames() {
  return execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean)
}

function cleanGitEnvironment() {
  const environment = { ...process.env }
  for (const name of localGitEnvironmentNames()) delete environment[name]
  return environment
}

function runFixtureCli(args: string[], root = nativeRepository().root) {
  return execFileSync(process.execPath, [realpathSync(join(root, "scripts/ci/runners/changed-scopes.mjs")), ...args], {
    cwd: root, env: cleanGitEnvironment(), encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  })
}

const BASE_CI_CONTRACTS = [
  "exported-type-uniqueness-contract",
  "file-line-limit-contract",
  "filename-convention-contract",
  "oxlint-tsc-config",
  "process-kill-safety-contract",
  "runtime-perf-antipattern-contract",
  "test-tamper-pattern-contract",
  "vitest-fake-timers-idb-contract",
  "vitest-mock-import-order-contract",
  "worker-analytics-contract",
  "worker-cron-contract",
  "worker-secrets-store-contract",
]

function ciContracts(...extra: string[]): string[] {
  return [...BASE_CI_CONTRACTS, ...extra]
    .map((name) => `scripts/ci/contracts/${name}.test.ts`)
    .sort()
}

function allManifestUiSpecs(manifest: ReturnType<typeof loadScopeManifest>): string[] {
  return [
    ...Object.values(manifest.ui.contracts).flat() as string[],
    ...manifest.ui.groups.flatMap((group: { specs: string[] }) => group.specs),
  ]
}

function turboDryTasks(root: string, ...tasks: string[]) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [realpathSync(join(root, "scripts/ci/runners/run-turbo.mjs")), "run", ...tasks, "--dry=json"],
      { cwd: root, env: cleanGitEnvironment(), encoding: "utf8" },
    ),
  ).tasks as Array<{ taskId: string; hash: string; dependencies: string[]; outputs: string[] }>
}

function turboDryTask(root: string, task: string) {
  return turboDryTasks(root, task).find((entry) => entry.taskId === task)!
}

function withScopeCliOutputs(fn: (paths: { directory: string; output: string; planFile: string; summary: string }) => void) {
  const directory = mkdtempSync(join(tmpdir(), "alook-ci-scope-"))
  try {
    fn({
      directory,
      output: join(directory, "output"),
      planFile: join(directory, "plan.json"),
      summary: join(directory, "summary.md"),
    })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function gitDiffFixture(changedPath = "src/app/src/commands/inbox.ts") {
  const baseline = nativeRepository()
  let root: string
  let gitDir: string
  let ownedShared = false
  if (!reusableGitWorktree) {
    root = mkdtempSync(join(tmpdir(), "alook-ci-git-"))
    execFileSync("git", ["worktree", "add", "--quiet", "--detach", root, baseline.compatibilityBase], { cwd: baseline.root, env: cleanGitEnvironment(), stdio: "ignore" })
    if (!existsSync(join(root, "node_modules"))) symlinkSync(resolve(import.meta.dirname, "../../../node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir")
    symlinkSync(resolve(import.meta.dirname, "../../../src/web/node_modules"), join(root, "src/web/node_modules"), process.platform === "win32" ? "junction" : "dir")
    gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: root, env: cleanGitEnvironment(), encoding: "utf8" }).trim()
    reusableGitWorktree = { root, gitDir, busy: true }
    ownedShared = true
  } else if (!reusableGitWorktree.busy) {
    reusableGitWorktree.busy = true
    ownedShared = true
    root = reusableGitWorktree.root
    gitDir = reusableGitWorktree.gitDir
    execFileSync("git", ["checkout", "--quiet", "--force", "--detach", baseline.compatibilityBase], { cwd: root, env: cleanGitEnvironment(), stdio: "ignore" })
    execFileSync("git", ["clean", "-fdq", "-e", "/node_modules", "-e", "/src/web/node_modules"], { cwd: root, env: cleanGitEnvironment(), stdio: "ignore" })
    if (!existsSync(join(root, "node_modules"))) symlinkSync(resolve(import.meta.dirname, "../../../node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir")
    if (!existsSync(join(root, "src/web/node_modules"))) symlinkSync(resolve(import.meta.dirname, "../../../src/web/node_modules"), join(root, "src/web/node_modules"), process.platform === "win32" ? "junction" : "dir")
  } else {
    root = mkdtempSync(join(tmpdir(), "alook-ci-git-"))
    execFileSync("git", ["worktree", "add", "--quiet", "--detach", root, baseline.compatibilityBase], { cwd: baseline.root, env: cleanGitEnvironment(), stdio: "ignore" })
    if (!existsSync(join(root, "node_modules"))) symlinkSync(resolve(import.meta.dirname, "../../../node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir")
    symlinkSync(resolve(import.meta.dirname, "../../../src/web/node_modules"), join(root, "src/web/node_modules"), process.platform === "win32" ? "junction" : "dir")
    gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: root, env: cleanGitEnvironment(), encoding: "utf8" }).trim()
  }
  const runGit = (...args: string[]) => execFileSync("git", args, { cwd: root, env: cleanGitEnvironment(), stdio: "ignore" })
  const commit = (message: string) => runGit("-c", "user.name=Alook CI", "-c", "user.email=ci@alook.local",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message)
  const packagePath = join(root, "src/web/package.json")
  const pkg = JSON.parse(readFileSync(packagePath, "utf8"))
  if (changedPath === "src/web/package.json") {
    pkg.dependencies["react-resizable-panels"] = "4.12.4"
    writeFileSync(packagePath, JSON.stringify(pkg))
  } else {
    mkdirSync(dirname(join(root, changedPath)), { recursive: true })
    writeFileSync(join(root, changedPath), "export const fixture = true\\n")
  }
  runGit("add", changedPath)
  commit("changed input")
  return {
    changedPath,
    root,
    gitDir,
    cleanup: () => {
      if (ownedShared && reusableGitWorktree) {
        reusableGitWorktree.busy = false
      } else {
        execFileSync("git", ["worktree", "remove", "--force", root], { cwd: baseline.root, env: cleanGitEnvironment(), stdio: "ignore" })
      }
    },
  }
}

describe("canonical execution plan", () => {
  it("skips the DB check on frontend changes even when Linux tests run", () => {
    const path = "src/web/src/components/home/landing-content.ts"
    for (const result of [plan([path]), plan([path], { mainSmoke: true })]) {
      expect(result.jobs.test_linux).toBe(true)
      expect(projectPlan(result).run_db_query_check).toBe("false")
    }
  })

  it.each([
    ["src/web/src/hooks/community/member-read.status.test.ts", true],
    ["src/web/src/hooks/community/use-conversation-scroll.ts", false],
    ["src/web/src/components/community/channels/channel-leave.closed-loop.dom.test.tsx", false],
    ["src/web/src/components/community/channels/channel-view.tsx", false],
    ["src/web/src/test/e2e-ui/63-mobile-notification-routing.spec.ts", false],
    ["src/web/wrangler.toml", false],
    ["src/ws-do/wrangler.toml", false],
    ["src/web/eslint.config.mjs", false],
    ["src/web/blog/src/content/ai-agent-communication.mdx", false],
    ["src/daemon/src/drivers/system-prompt.ts", false],
    ["src/app/src/index.ts", false],
    ["src/page-host/src/index.mjs", false],
    ["src/web/src/app/discord-alternative/page.tsx", false],
    ["src/web/src/app/multiplayer-ai/page.tsx", false],
    ["src/web/src/app/chatgpt-group-chat/page.tsx", false],
    ["src/web/src/app/claude-group-chat/page.tsx", false],
    ["src/web/src/app/ai-team-chat/page.tsx", false],
    ["src/web/src/app/slack-alternative/page.tsx", false],
    ["src/web/src/lib/seo/public-page-metadata.ts", false],
    ["src/web/src/lib/root-sitemap.ts", false],
    ["src/web/src/lib/analytics-consent.ts", false],
    ["CONTRIBUTING.md", false],
    ["src/web/src/app/api/community/billing/route.ts", true],
    ["src/web/src/lib/community/server/server-directory.server.ts", true],
    ["src/web/migrations/9999_new.sql", true],
    ["src/shared/src/db/queries/community/inbox.ts", true],
    ["src/ws-do/src/ws-durable/provider-telemetry-persistence.ts", true],
    ["scripts/db-query-check/run.mjs", true],
    ["src/db-query-check/src/analyzer/analyze.mjs", true],
    ["src/ui-perf-check/src/analyzers/css.mjs", false],
    ["pnpm-lock.yaml", true],
    ["unknown-new-package/read-data.ts", true],
  ])("selects the DB check for %s as %s", (path, expected) => {
    expect(plan([path]).jobs.db_query_check).toBe(expected)
  })

  it("includes both sides of path moves and retains forced full DB checks", () => {
    const moved = buildExecutionPlan([{
      status: "R100",
      old_path: "src/web/src/lib/community/server/server-directory.server.ts",
      path: "src/web/src/components/community/server-directory.ts",
    }])
    expect(moved.jobs.db_query_check).toBe(true)
    expect(plan(["CONTRIBUTING.md"], { forceFull: true }).jobs.db_query_check).toBe(true)
  })

  it("builds the cold service dependency for Web contracts without daemon unit selection", () => {
    const result = plan(["src/web/src/components/home/landing-content.ts"])
    expect(result.full).toBe(false)
    expect(result.suites.unit_tasks).toContain("@alook/web#test:contracts")
    expect(result.suites.unit_tasks).not.toContain("@alook/daemon#test")
    expect(result.suites.unit_build_tasks).toContain("@alook/agent-driver#build")
  })

  it("triggers @alook/web#test:contracts when only a blog CSS module changes (PR #2966 P1-1)", () => {
    const result = plan(["src/web/blog/src/components/guides/guide.module.css"])
    expect(result.full).toBe(false)
    expect(result.suites.unit_tasks).toContain("@alook/web#test:contracts")
  })

  it.each([
    {
      path: "src/web/src/hooks/community/use-friends.ts",
      owner: "@alook/web",
      unitRoot: "src/web",
      consumers: ["04-dm.spec.ts", "07-invite.spec.ts"],
    },
    {
      path: "src/web/src/lib/community/ws/presence-machine-events.ts",
      owner: "@alook/web",
      unitRoot: "src/web",
      consumers: ["07-invite.spec.ts", "30-bot-lifecycle-audit-modal.spec.ts"],
    },
    {
      path: "src/ws-do/src/ws-durable/presence-typing.ts",
      owner: "@alook/ws-do",
      unitRoot: "src/ws-do",
      consumers: ["07-invite.spec.ts"],
    },
  ])("keeps cross-feature browser consumers for $path through the existing full UI fallback", ({ path, owner, unitRoot, consumers }) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.execution_mode).toBe("affected")
    expect(result.packages.direct).toEqual([owner])
    expect(result.suites.unit).toContain(unitRoot)
    expect(result.ui.specs).toEqual(["all"])
    const matrix = JSON.parse(projectPlan(result).e2e_matrix)
    expect(matrix.include.flatMap((entry) => entry.specs)).toEqual(expect.arrayContaining(
      consumers.map((spec) => `src/test/e2e-ui/${spec}`),
    ))
    expect(plan(["src/web/src/components/community/shell/user-bar/user-bar.tsx", path]).ui.specs).toEqual(["all"])
    const main = plan([path], { mainSmoke: true })
    expect(main.execution_mode).toBe("main-smoke")
    expect(main.ui.specs).toEqual([...loadScopeManifest().ui.contracts.smoke].sort())
  })

  it.each([
    ["src/web/src/components/runtime/authenticated-context-menu-boundary.tsx", "01-auth.spec.ts"],
    ["src/web/src/app/(auth)/sign-in/sign-in-client.tsx", "10-eject-nav-auth.spec.ts"],
    ["src/web/src/components/download/download-current-platform.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/(home)/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/_og/render-og-image.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/contact/page.tsx", "19-marketing-seo.spec.ts"],
  ])("maps real feature path %s to its existing HTTP/browser journey", (path, consumer) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.ui.specs).not.toContain("all")
    expect(result.ui.specs).toContain(consumer)
    expect(JSON.parse(projectPlan(result).e2e_matrix).include.flatMap(entry => entry.specs)).toContain("src/test/e2e-ui/" + consumer)
    expect(plan([path, "src/web/src/lib/billing/service.ts"]).ui.specs).toEqual(["all"])
  })

  it("selects the real invite journey for the localized invitation dialog", () => {
    const result = plan(["src/web/src/components/community/social/invite-dialog.tsx"])
    expect(result.full).toBe(false)
    expect(result.ui.specs).not.toContain("all")
    expect(result.ui.specs).toContain("07-invite.spec.ts")
    expect(JSON.parse(projectPlan(result).e2e_matrix).include.flatMap((entry) => entry.specs))
      .toContain("src/test/e2e-ui/07-invite.spec.ts")
  })

  it("selects the complete history continuity journey for ordinary message changes", () => {
    const result = plan(["src/web/src/components/community/messages/composer/composer-accessory-rail.tsx"])
    expect(result.full).toBe(false)
    expect(result.ui.specs).not.toContain("all")
    expect(result.ui.specs).toContain("55-history-reading-continuity.spec.ts")
    const matrix = JSON.parse(projectPlan(result).e2e_matrix).include
    expect(matrix.flatMap(entry => entry.specs)).toContain("src/test/e2e-ui/55-history-reading-continuity.spec.ts")
  })

  it("unions localized UI features with key journeys without selecting unrelated browser groups", () => {
    const source = "src/web/src/components/community/shell/user-bar/user-bar.tsx"
    const result = plan([source])
    expect(result.full).toBe(false)
    expect(result.ui.specs).toEqual(expect.arrayContaining([
      "01-auth.spec.ts", "03-realtime-multiuser.spec.ts", "06-channel-member-admin.spec.ts",
      "34-inbox-read-race.spec.ts", "53-mobile-inbox-surface.spec.ts", "56-inbox-friend-requests.spec.ts",
    ]))
    expect(result.ui.specs).not.toContain("all")
    expect(result.ui.specs.some(spec => spec.startsWith("55-"))).toBe(false)
    const mixed = plan([source, "src/web/src/components/home/landing-workspace-skeleton.tsx"])
    expect(mixed.ui.specs).toEqual(expect.arrayContaining([
      ...result.ui.specs, "19-marketing-seo.spec.ts",
    ]))
    expect(new Set(mixed.ui.specs).size).toBe(mixed.ui.specs.length)
    expect(projectPlan(mixed).e2e_matrix).not.toContain('"all"')
  })

  it.each([
    ["src/web/src/components/community/shell/rail/server-rail.tsx", "37-server-rail-dnd.spec.ts"],
    ["src/web/src/hooks/community/use-server-rail-active-tab.ts", "40-account-unread-and-rail.spec.ts"],
    ["src/web/src/components/community/channels/forum/create-forum-thread.tsx", "09-forum-thread.spec.ts"],
    ["src/web/src/components/community/shell/community-shell-layout.tsx", "45-desktop-thread-split-view.spec.ts"],
    ["src/web/src/components/community/channels/dm/dm-view.tsx", "65-group-dm.spec.ts"],
    ["src/web/src/components/community/bots/bot-list-card.tsx", "30-bot-lifecycle-audit-modal.spec.ts"],
    ["src/web/src/components/community/settings/create-server-dialog.tsx", "06-channel-member-admin.spec.ts"],
    ["src/web/src/app/discord-alternative/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/multiplayer-ai/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/chatgpt-group-chat/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/claude-group-chat/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/ai-team-chat/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/app/slack-alternative/page.tsx", "19-marketing-seo.spec.ts"],
    ["src/web/src/lib/root-sitemap.ts", "19-marketing-seo.spec.ts"],
  ])("scopes %s without full E2E or backend E2E", (path, expectedSpec) => {
    const result = plan([path])
    expect(result.full, path).toBe(false)
    expect(result.ui.specs, path).not.toContain("all")
    expect(result.ui.specs, path).toContain(expectedSpec)
    expect(result.ui.specs, path).not.toContain("54-blog-multizone.spec.ts")
    expect(result.jobs.e2e, path).toBe(false)
    expect(result.jobs.app_packed_artifact, path).toBe(false)
    expect(result.jobs.db_query_check, path).toBe(false)
  })

  it("skips Storybook on backend-only Web API changes while keeping backend E2E, DB check, and packed app verification", () => {
    const api = plan(["src/web/src/app/api/community/billing/route.ts"])
    expect(api.full).toBe(false)
    expect(api.jobs.storybook_audit).toBe(false)
    expect(api.jobs.e2e).toBe(true)
    expect(api.jobs.app_packed_artifact).toBe(true)
    expect(api.jobs.db_query_check).toBe(true)

    const mixed = plan([
      "src/web/src/components/community/shell/rail/server-rail.tsx",
      "src/web/src/app/api/community/billing/route.ts",
    ])
    expect(mixed.jobs.storybook_audit).toBe(true)
    expect(mixed.jobs.e2e).toBe(true)
    expect(mixed.jobs.app_packed_artifact).toBe(true)
    expect(mixed.jobs.db_query_check).toBe(true)
  })

  it("keeps 54-blog-multizone when public layout or landing footer changes even alongside localized community UI", () => {
    const result = plan(["src/web/src/components/home/landing-footer.tsx"])
    expect(result.full).toBe(false)
    expect(result.ui.specs).toContain("19-marketing-seo.spec.ts")
    expect(result.ui.specs).toContain("54-blog-multizone.spec.ts")
    expect(result.jobs.blog_build).toBe(true)
  })

  it("keeps direct browser edits and expands removed specs, shared helpers and unclassified runtime inputs", () => {
    const spec = "src/web/src/test/e2e-ui/12-friends.spec.ts"
    const nativeTasks = nativeFacts(modified(spec))
    const uiPlan = (changes) => createExecutionPlan(changes, { nativeTasks })
    expect(uiPlan(modified(spec)).ui.specs).toContain("12-friends.spec.ts")
    expect(uiPlan(modified("src/web/src/components/community/shell/user-bar/user-bar.test.ts")).ui.specs).toEqual([])
    for (const path of [
      "src/web/src/test/e2e-ui/_fixtures/actions.ts",
      "src/web/src/test/e2e-ui/community-cache-first-warm-reload.journey.ts",
      "src/web/src/lib/community/community-db/sync.ts",
      "src/web/src/components/community/messages/list/message-list.tsx",
      "src/api/src/routes/channels/messages.ts",
      "src/web/src/app/globals.css",
      "src/shared/src/schema.ts",
    ]) expect(uiPlan(modified(path)).ui.specs, path).toEqual(["all"])
    const removed = uiPlan([{ status: "D", path: "src/web/src/test/e2e-ui/retired.spec.ts" }])
    expect(removed.ui.specs).toEqual(["all"])
    const renamed = uiPlan([{ status: "R100", old_path: spec, path: "src/web/src/lib/moved-runtime.ts" }])
    expect(renamed.ui.specs).toEqual(["all"])
  })

  it("starts Blog for the native partition containing54 and keeps Web-only consumers isolated", () => {
    const blog = plan(["src/web/src/test/e2e-ui/54-blog-multizone.spec.ts"])
    expect(blog.ui.zones).toEqual(["web", "blog", "api"])
    expect(JSON.parse(projectPlan(blog).e2e_matrix).include).toEqual([
      expect.objectContaining({ specs: expect.arrayContaining(["src/test/e2e-ui/54-blog-multizone.spec.ts"]), zones: ["web", "blog", "api"] }),
    ])
    const web = plan(["src/web/src/test/e2e-ui/12-friends.spec.ts"])
    expect(web.ui.zones).toEqual(["web", "api"])
    expect(JSON.parse(projectPlan(web).e2e_matrix).include).toEqual([
      expect.objectContaining({ specs: expect.arrayContaining(["src/test/e2e-ui/12-friends.spec.ts"]), zones: ["web", "api"] }),
    ])
  })

  it("runs the complete small main smoke set without repeating full package or platform suites", () => {
    const result = plan(["src/web/src/components/community/shell/user-bar/user-bar.tsx"], { mainSmoke: true })
    const manifest = loadScopeManifest()
    expect(result.execution_mode).toBe("main-smoke")
    expect(result.suites.smoke).toEqual(manifest.smoke_tests)
    for (const kind of ["static", "build", "knip", "unit", "windows", "integration", "linux"]) {
      expect(result.suites[kind], kind).toEqual([])
    }
    expect(result.ui.specs).toEqual([...manifest.ui.contracts.smoke].sort())
    expect(result.jobs.test_linux).toBe(true)
    expect(result.jobs.ui_e2e).toBe(true)
    expect(result.jobs.e2e).toBe(false)
    expect(result.coverage.targets).toEqual([])
    expect(result.coverage.required_changed_files).toEqual([])
    expect(validateExecutionPlan(result)).toEqual(result)
    expect(projectPlan(result).smoke_test_files).toBe(JSON.stringify(manifest.smoke_tests))
    expect(plan(["src/web/src/components/community/shell/user-bar/user-bar.test.ts"], { mainSmoke: true }).ui.specs).toEqual([])
    expect(plan(["src/web/blog/src/content/example.mdx"], { mainSmoke: true }).ui.specs).toEqual(manifest.ui.contracts.blog)
  })

  it.each([
    ["forceFull", { forceFull: true }],
    ["fallbackReason", { mainSmoke: true, fallbackReason: "diff failed" }],
  ])("preserves full fallback for %s instead of labelling it smoke", (_label, options) => {
    const result = plan(["src/web/src/components/home/hero.tsx"], options)
    expect(result.execution_mode).toBe("full")
    expect(result.ui.specs).toEqual(["all"])
    expect(result.suites.integration).toContain("web")
    expect(result.suites.smoke).toEqual([])
  })

  it.each([
    "unknown/runtime.ts",
    "scripts/ci/runners/changed-scopes.mjs",
    "pnpm-lock.yaml",
  ])("preserves full fallback on main smoke for %s", (path) => {
    expect(plan([path], { mainSmoke: true }).execution_mode).toBe("full")
  })

  it("rejects a correctly rehashed plan that drops smoke or claims an inconsistent execution mode", () => {
    const original = plan(["src/web/src/components/home/hero.tsx"], { mainSmoke: true })
    const dropped = structuredClone(original)
    dropped.suites.smoke.pop()
    expect(() => validateExecutionPlan(resignPlan(dropped))).toThrow("complete smoke set")
    const wrongMode = { ...original, execution_mode: "full" }
    expect(() => validateExecutionPlan(resignPlan(wrongMode))).toThrow("mode")
    const unknown = structuredClone(original)
    unknown.suites.smoke.push("unknown.test.ts")
    expect(() => validateExecutionPlan(resignPlan(unknown))).toThrow("smoke tests")
    const skipped = structuredClone(original)
    skipped.jobs.test_linux = false
    expect(() => validateExecutionPlan(resignPlan(skipped))).toThrow("complete selected behavior")
  })

  it("keeps benchmark-only changes out of product jobs while retaining diff evidence", () => {
    const changes = [
      { status: "A", path: "src/benchmark/package.json" },
      { status: "M", path: "src/benchmark/README.md" },
      { status: "D", path: "src/benchmark/src/old.mjs" },
      { status: "R100", old_path: "src/benchmark/src/a.mjs", path: "src/benchmark/src/b.mjs" },
    ]
    const result = buildExecutionPlan(changes)
    expect(result.change_class).toBe("benchmark")
    expect(result.full).toBe(false)
    expect(result.paths).toHaveLength(5)
    expect(result.changes).toHaveLength(4)
    expect(Object.values(result.jobs).every((run) => !run)).toBe(true)
    expect(result.packages.affected).toEqual([])
    expect(result.coverage.include_roots).toEqual([])
    expect(Object.entries(projectPlan(result)).filter(([name]) => name.startsWith("run_")).every(([, run]) => run === "false")).toBe(true)
    expect(validateExecutionPlan(result)).toEqual(result)
  })

  it.each([
    "src/app/src/commands/inbox.ts", "src/daemon/src/index.ts", "src/web/src/app/page.tsx",
    "src/web/auth/index.ts", "src/web/blog/src/app/page.tsx", "src/web/blog/src/content/example.mdx", "src/shared/src/schema.ts",
  ])("preserves the product contract for %s when benchmark changes are mixed in", (product) => {
    const expected = plan([product])
    const mixed = plan([product, "src/benchmark/src/cli.mjs"])
    for (const field of ["change_class", "full", "packages", "suites", "jobs", "coverage", "ui", "auth_only", "blog_only"]) expect(mixed[field]).toEqual(expected[field])
  })

  it.each([
    ["src/web/auth/index.ts", "src/benchmark/index.ts"],
    ["src/benchmark/index.ts", "src/web/auth/index.ts"],
  ])("preserves both sides of a product/benchmark rename from %s to %s", (old_path, path) => {
    const result = buildExecutionPlan([{ status: "R100", old_path, path }])
    expect(result.jobs).toEqual(plan(["src/web/auth/index.ts"]).jobs)
    expect(result.paths).toEqual(["src/benchmark/index.ts", "src/web/auth/index.ts"])
  })

  it.each([
    "src/benchmark-other/new.mjs",
    "unknown/code.js",
    ".github/workflows/ci.yml",
  ])("keeps %s mixed with benchmark changes fail-closed", (path) => {
    expect(plan([path, "src/benchmark/src/cli.mjs"]).full).toBe(true)
  })

  it("keeps empty, explicit full, fallback, and non-product smoke changes fail-closed", () => {
    expect(plan([]).full).toBe(true)
    expect(plan(["src/benchmark/src/cli.mjs"], { forceFull: true }).full).toBe(true)
    expect(plan(["src/benchmark/src/cli.mjs"], { fallbackReason: "diff failed" }).full).toBe(true)
    expect(plan(["src/benchmark/src/cli.mjs"], { mainSmoke: true }).full).toBe(false)
    expect(plan(["README.md"], { mainSmoke: true }).suites.smoke).toEqual([])
  })

  it("routes Blog runtime through its independent tasks and cross-zone consumers", () => {
    const result = plan(["src/web/blog/src/app/page.tsx"])

    expect(result.change_class).toBe("blog")
    expect(result.packages.direct).toEqual(["@alook/web"])
    expect(result.packages.affected).toEqual(["@alook/agent-driver", "@alook/storybook", "@alook/web"])
    expect(result.suites.unit_build_tasks).toEqual(["@alook/agent-driver#build"])
    expect(result.suites.unit_tasks).not.toContain("@alook/agent-driver#test")
    expect(result.suites.unit).toEqual(["src/web"])
    expect(result.coverage.targets).toEqual(["web"])
    expect(result.coverage.include_roots).toEqual(["src/web/**/*.{ts,tsx,js,jsx}"])
    expect(result.ui.specs).toEqual(["54-blog-multizone.spec.ts"])
    expect(result.suites.integration).toEqual([])
    expect(result.suites.windows).toEqual([])
    expect(result.suites.build_tasks).toContain("@alook/web#build:blog")
    expect(result.suites.knip_tasks).toContain("@alook/web#knip")
    expect(result.jobs.blog_build).toBe(true)
    expect(result.jobs.app_packed_artifact).toBe(false)
  })

  it("selects Blog unit tasks and its cross-worker contract for content", () => {
    const result = plan([
      "src/web/blog/src/content/example.mdx",
      "src/web/blog/public/blog/example/hero.webp",
    ])

    expect(result.change_class).toBe("blog")
    expect(result.blog_only).toBe(true)
    expect(result.packages.direct).toEqual(["@alook/web"])
    expect(result.packages.affected).toEqual(["@alook/agent-driver", "@alook/storybook", "@alook/web"])
    expect(result.suites.unit_build_tasks).toEqual(["@alook/agent-driver#build"])
    expect(result.suites.unit_tasks).not.toContain("@alook/agent-driver#test")
    expect(result.suites.unit).toEqual(["src/web"])
    expect(result.suites.unit_tasks).toContain("@alook/web#test:blog")
    expect(result.suites.unit_tasks).not.toContain("@alook/web#test")
    expect(result.coverage.include_roots).toEqual(["src/web/**/*.{ts,tsx,js,jsx}"])
    expect(result.ui.specs).toEqual(["54-blog-multizone.spec.ts"])
    expect(result.jobs.blog_build).toBe(true)
  })

  it("routes the standalone auth Worker through Web checks and its own dry-run only", () => {
    const result = plan(["src/web/auth/index.ts"])

    expect(result.native_tasks.affected.find(task => task.fullName === "@alook/web#build:blog")).toBeUndefined()
    expect(result.change_class).toBe("auth")
    expect(result.auth_only).toBe(true)
    expect(result.packages.direct).toEqual(["@alook/web"])
    expect(result.packages.affected).toEqual(["@alook/agent-driver", "@alook/storybook", "@alook/web"])
    expect(result.suites.unit_build_tasks).toEqual(["@alook/agent-driver#build"])
    expect(result.suites.unit_tasks).not.toContain("@alook/agent-driver#test")
    expect(result.suites.static).toEqual(["@alook/storybook", "@alook/web"])
    expect(result.suites.build_tasks).toEqual(["@alook/web#build:auth"])
    expect(result.suites.knip_tasks).toEqual(["@alook/web#knip"])
    expect(result.suites.unit).toEqual(["src/web"])
    expect(result.coverage.targets).toEqual(["web"])
    expect(result.suites.integration).toEqual([])
    expect(result.ui.specs).toEqual([])
    expect(result.jobs.auth_build).toBe(true)
    expect(result.jobs.blog_build).toBe(false)
    expect(result.jobs.storybook_audit).toBe(false)
    expect(result.jobs.app_packed_artifact).toBe(false)
    expect(result.artifacts.worker_zones).toEqual([])
  })

  it("checks standalone workbench source without scheduling product execution", () => {
    const result = plan(["src/storybook/stories/foundations/button.stories.tsx"])

    expect(result.full).toBe(false)
    expect(result.packages.direct).toEqual(["@alook/storybook"])
    expect(result.packages.affected).toEqual(["@alook/storybook"])
    expect(result.suites.static_tasks).toEqual(["@alook/storybook#typecheck", "@alook/storybook#lint"])
    expect(result.suites.unit_tasks).toEqual([])
    expect(result.suites.unit_build_tasks).toEqual([])
    expect(result.coverage.targets).toEqual([])
    expect(result.suites.build_tasks).toEqual([])
    expect(result.suites.knip_tasks).toEqual([])
    expect(result.suites.integration).toEqual([])
    expect(result.suites.windows).toEqual([])
    expect(result.ui.specs).toEqual([])
    expect(result.jobs.app_packed_artifact).toBe(false)
    expect(result.jobs.blog_build).toBe(false)
    expect(result.jobs.auth_build).toBe(false)
    expect(result.jobs.storybook_audit).toBe(true)
  })

  it.each([
    "src/web/messages/en.json",
    "src/web/messages/zh-CN.json",
    "src/web/scripts/pseudo-locale.mjs",
    "src/web/scripts/paraglide-virtual-plugin.mjs",
  ])("enables storybook-audit for i18n message and pseudo-locale change %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.jobs.storybook_audit).toBe(true)
    expect(projectPlan(result).run_storybook_audit).toBe("true")
  })

  it("scopes @alook/db-query-check library edits without fanning out to unrelated product packages", () => {
    const result = plan(["src/db-query-check/src/analyzer/analyze.mjs"])

    expect(result.full).toBe(false)
    expect(result.packages.direct).toEqual(["@alook/db-query-check"])
    expect(result.packages.affected).toEqual(["@alook/db-query-check"])
    expect(result.suites.static_tasks).toEqual(["@alook/db-query-check#lint"])
    expect(result.suites.unit_tasks).toEqual([])
    expect(result.suites.build_tasks).toEqual([])
    expect(result.suites.knip_tasks).toEqual([])
    expect(result.suites.ci_contracts).toContain("scripts/ci/contracts/db-query-check-boundary-contract.test.ts")
    expect(result.jobs.db_query_check).toBe(true)
    expect(result.jobs.static_checks).toBe(true)
    expect(result.jobs.test_linux).toBe(true)
    expect(result.jobs.test_windows).toBe(false)
    expect(result.jobs.e2e).toBe(false)
    expect(result.jobs.ui_e2e).toBe(false)
    expect(result.jobs.worker_build).toBe(false)
    expect(result.jobs.blog_build).toBe(false)
    expect(result.jobs.auth_build).toBe(false)
    expect(result.jobs.app_packed_artifact).toBe(false)
  })

  it("scopes @alook/ui-perf-check library edits to lint, boundary contract, and UI Performance Budget without triggering 30 Playwright shards", () => {
    const result = plan(["src/ui-perf-check/src/analyzers/css.mjs"])

    expect(result.full).toBe(false)
    expect(result.packages.direct).toEqual(["@alook/ui-perf-check"])
    expect(result.packages.affected).toEqual(["@alook/ui-perf-check"])
    expect(result.suites.static_tasks).toEqual(["@alook/ui-perf-check#lint"])
    expect(result.suites.unit_tasks).toEqual([])
    expect(result.suites.build_tasks).toEqual([])
    expect(result.suites.knip_tasks).toEqual([])
    expect(result.suites.ci_contracts).toContain("scripts/ci/contracts/ui-perf-check-boundary-contract.test.ts")
    expect(result.jobs.db_query_check).toBe(false)
    expect(result.jobs.static_checks).toBe(true)
    expect(result.jobs.test_linux).toBe(true)
    expect(result.jobs.test_windows).toBe(false)
    expect(result.jobs.e2e).toBe(false)
    expect(result.jobs.ui_e2e).toBe(false)
    expect(result.jobs.ui_perf_budget).toBe(true)
    expect(result.jobs.worker_build).toBe(true)
    expect(result.artifacts.worker_zones).toEqual(["web"])
    expect(result.jobs.blog_build).toBe(false)
    expect(result.jobs.auth_build).toBe(false)
    expect(result.jobs.app_packed_artifact).toBe(false)

    const projected = projectPlan(result)
    expect(projected.run_ui_perf_budget).toBe("true")
    expect(projected.run_ui_e2e).toBe("false")
    expect(projected.run_worker_build).toBe("true")
    expect(JSON.parse(projected.worker_zones)).toEqual(["web"])

    const adapterEdit = plan(["scripts/ui-perf-check/config.mjs"])
    expect(adapterEdit.full).toBe(false)
    expect(adapterEdit.jobs.ui_perf_budget).toBe(true)
    expect(adapterEdit.jobs.worker_build).toBe(true)
    expect(adapterEdit.artifacts.worker_zones).toEqual(["web"])
    expect(adapterEdit.jobs.ui_e2e).toBe(false)
    expect(adapterEdit.jobs.db_query_check).toBe(false)
    expect(adapterEdit.jobs.rust).toBe(false)
    expect(adapterEdit.suites.ci_contracts).toEqual(["scripts/ci/contracts/ui-perf-check-boundary-contract.test.ts"])
    expect(projectPlan(adapterEdit).run_ui_perf_budget).toBe("true")
  })

  it("scopes scripts/db-query-check, declared CI contracts, and mapped ratchet fixtures while staying fail-closed for policy scripts", () => {
    const dbScript = plan(["scripts/db-query-check/config.mjs"])
    expect(dbScript.full).toBe(false)
    expect(dbScript.jobs.db_query_check).toBe(true)
    expect(dbScript.jobs.test_linux).toBe(true)
    expect(dbScript.jobs.ui_e2e).toBe(false)
    expect(dbScript.jobs.ui_perf_budget).toBe(false)
    expect(dbScript.jobs.rust).toBe(false)
    expect(dbScript.suites.ci_contracts).toEqual(["scripts/ci/contracts/db-query-check-boundary-contract.test.ts"])

    const contractTest = plan(["scripts/ci/contracts/file-line-limit-contract.test.ts"])
    expect(contractTest.full).toBe(false)
    expect(contractTest.jobs.test_linux).toBe(true)
    expect(contractTest.jobs.db_query_check).toBe(false)
    expect(contractTest.jobs.ui_e2e).toBe(false)
    expect(contractTest.suites.ci_contracts).toEqual(["scripts/ci/contracts/file-line-limit-contract.test.ts"])

    const contractHelper = plan(["scripts/ci/contracts/file-line-limit-contract.ts"])
    expect(contractHelper.full).toBe(false)
    expect(contractHelper.suites.ci_contracts).toEqual(["scripts/ci/contracts/file-line-limit-contract.test.ts"])

    const lineRatchet = plan(["scripts/ci/fixtures/file-line-limit-ratchet.json"])
    expect(lineRatchet.full).toBe(false)
    expect(lineRatchet.jobs.test_linux).toBe(true)
    expect(lineRatchet.jobs.db_query_check).toBe(false)
    expect(lineRatchet.jobs.ui_e2e).toBe(false)
    expect(lineRatchet.suites.ci_contracts).toEqual(["scripts/ci/contracts/file-line-limit-contract.test.ts"])

    const viewRatchet = plan(["scripts/ci/fixtures/web-view-effect-ratchet.json"])
    expect(viewRatchet.full).toBe(false)
    expect(viewRatchet.suites.ci_contracts).toEqual(["scripts/ci/contracts/web-view-effect-contract.test.ts"])
    expect(viewRatchet.jobs.db_query_check).toBe(false)
    expect(viewRatchet.jobs.ui_e2e).toBe(false)

    const urlFixture = plan(["scripts/ci/fixtures/adversarial-url-paths.json"])
    expect(urlFixture.full).toBe(false)
    expect(urlFixture.jobs.test_linux).toBe(true)
    expect(urlFixture.jobs.rust).toBe(true)
    expect(urlFixture.jobs.db_query_check).toBe(false)
    expect(urlFixture.jobs.ui_e2e).toBe(false)
    expect(urlFixture.suites.ci_contracts).toEqual(["scripts/ci/contracts/adversarial-url-fixture-contract.test.ts"])

    for (const guardedUrlFile of [
      "src/desktop/src-tauri/src/native_command_guard.rs",
      "src/shared/src/lib/safe-redirect.ts",
      "src/shared/src/community/doc-markdown-ast.ts",
    ]) {
      const guardedPlan = plan([guardedUrlFile])
      expect(guardedPlan.full, guardedUrlFile).toBe(false)
      expect(guardedPlan.suites.ci_contracts, guardedUrlFile).toContain(
        "scripts/ci/contracts/adversarial-url-fixture-contract.test.ts",
      )
    }

    for (const androidProguardFile of [
      "src/desktop/src-tauri/plugins/mobile-push/android/proguard-rules.pro",
      "src/desktop/src-tauri/gen/android/app/build.gradle.kts",
    ]) {
      const androidPlan = plan([androidProguardFile])
      expect(androidPlan.full, androidProguardFile).toBe(false)
      expect(androidPlan.jobs.test_linux, androidProguardFile).toBe(true)
      expect(androidPlan.suites.ci_contracts, androidProguardFile).toContain(
        "scripts/ci/contracts/android-r8-proguard-contract.test.ts",
      )
    }

    for (const guardedPiiRouteFile of [
      "src/daemon/src/credentials/credential-proxy.ts",
      "src/daemon/src/credentials/proxy-attachment-transport.ts",
      "src/daemon/src/credentials/proxy-body-helpers.ts",
      "src/daemon/src/credentials/route-policy.ts",
      "src/daemon/src/credentials/proxy-ack-rewrite.ts",
      "src/daemon/src/pii/proxy.ts",
      "src/daemon/src/pii/attachment-filter.ts",
      "src/shared/src/community/slide-markdown.ts",
      "src/shared/src/community/slide-theme-css.ts",
    ]) {
      const piiPlan = plan([guardedPiiRouteFile])
      expect(piiPlan.full, guardedPiiRouteFile).toBe(false)
      expect(piiPlan.suites.ci_contracts, guardedPiiRouteFile).toContain(
        "scripts/ci/contracts/proxy-route-pii-contract.test.ts",
      )
    }

    for (const guardedDaemonSecFile of [
      "src/daemon/src/triggers/runner.ts",
      "src/daemon/agent-driver/src/internal/probe.ts",
      "src/daemon/computer-driver/src/host-process.ts",
    ]) {
      const secPlan = plan([guardedDaemonSecFile])
      expect(secPlan.full, guardedDaemonSecFile).toBe(false)
      expect(secPlan.suites.ci_contracts, guardedDaemonSecFile).toContain(
        "scripts/ci/contracts/daemon-security-contract.test.ts",
      )
    }

    const stagingWorkflow = plan([".github/workflows/staging-loadtest.yml"])
    expect(stagingWorkflow.full).toBe(false)
    expect(stagingWorkflow.workflow_changed).toBe(true)
    expect(stagingWorkflow.jobs.test_linux).toBe(true)
    expect(stagingWorkflow.jobs.db_query_check).toBe(false)
    expect(stagingWorkflow.jobs.ui_e2e).toBe(false)
    expect(stagingWorkflow.jobs.rust).toBe(false)
    expect(stagingWorkflow.jobs.static_checks).toBe(false)
    expect(stagingWorkflow.suites.ci_contracts).toEqual(["scripts/ci/contracts/workflow-contract.test.ts"])
    expect(unitShardCount(stagingWorkflow)).toBe(1)

    const stagingWithBenchmark = plan([
      ".github/workflows/staging-route-benchmark.yml",
      "src/benchmark/src/route.ts",
    ])
    expect(stagingWithBenchmark.full).toBe(false)
    expect(stagingWithBenchmark.suites.ci_contracts).toEqual(["scripts/ci/contracts/workflow-contract.test.ts"])
    expect(stagingWithBenchmark.jobs.db_query_check).toBe(false)

    for (const failClosedPath of [
      "scripts/ci/runners/changed-scopes.mjs",
      "scripts/ci/change-scope-manifest.json",
      "scripts/ci/contracts/queue-migration.test.ts",
      "scripts/ci/contracts/workspace-version-cohort.test.ts",
      "scripts/ci/contracts/lint-ws-events.mjs",
      "scripts/ci/contracts/unregistered-new.test.ts",
      "scripts/ci/fixtures/unknown-ratchet.json",
      "scripts/workspace-packages.mjs",
      ".github/workflows/cache-cleanup.yml",
      ".github/workflows/staging-invalid.yaml",
    ]) {
      const fullPlan = plan([failClosedPath])
      expect(fullPlan.full, failClosedPath).toBe(true)
      expect(fullPlan.full_reason, failClosedPath).toBe("policy_change")
    }

    const mixedStagingAndCi = plan([".github/workflows/staging-loadtest.yml", ".github/workflows/ci.yml"])
    expect(mixedStagingAndCi.full).toBe(true)
    expect(mixedStagingAndCi.full_reason).toBe("policy_change")
  })

  it("selects the active app package without retired CLI suites", () => {
    const result = plan(["src/app/src/commands/inbox.ts"])
    expect(result.change_class).toBe("package")
    expect(result.packages.affected).toEqual(["@alook/agent-driver", "@alook/app", "@alook/computer-driver", "@alook/daemon"])
    expect(result.suites.static).toEqual(["@alook/app"])
    expect(result.suites.unit).toEqual(["src/app"])
    expect(result.suites.integration).toEqual([])
    expect(result.suites.windows).toEqual(["app"])
    expect(result.ui.specs).toEqual([])
    expect(result.coverage.targets).toEqual([])
    expect(result.jobs.app_packed_artifact).toBe(true)
  })

  it("routes integration-owned paths without widening to unrelated suites", () => {
    const integration = plan(["tests/integration/daemon/lifecycle.test.ts"])
    expect(integration.suites.integration).toEqual(["daemon"])
    expect(integration.jobs.e2e).toBe(true)
    expect(integration.jobs.static_checks).toBe(false)

    const webPageHtml = plan(["src/web/src/lib/community/server/public-page-html.server.ts"])
    expect(webPageHtml.suites.linux).toEqual([])
    expect(webPageHtml.jobs.test_linux).toBe(true)

    const webPageSheet = plan(["src/web/src/components/community/messages/media/open-artifact-sheet.tsx"])
    expect(webPageSheet.suites.linux).toEqual([])
    expect(webPageSheet.jobs.test_linux).toBe(true)

    const undeclared = plan(["tests/integration/future/case.test.ts"])
    expect(undeclared.full).toBe(true)
    expect(undeclared.full_reason).toBe("unknown_path")
    expect(undeclared.suites.integration).toEqual(["daemon", "web"])

    const trailingSlashManifest = structuredClone(loadScopeManifest())
    const daemonPathSuite = trailingSlashManifest.path_suites.find((entry) => (
      entry.root === "tests/integration/daemon"
    ))
    expect(daemonPathSuite).toBeDefined()
    daemonPathSuite!.root += "/"
    const canonicalized = buildExecutionPlan(
      modified("tests/integration/daemon/lifecycle.test.ts"),
      {
        baseSha: sha("a"),
        headSha: sha("b"),
        manifest: trailingSlashManifest,
      },
    )
    expect(canonicalized.full).toBe(false)
    expect(canonicalized.suites.integration).toEqual(["daemon"])
  })

  it("uses native shared task owners and their declared build prerequisites", () => {
    const result = plan(["src/shared/src/schema.ts"])

    expect(result.change_class).toBe("shared")
    expect(result.packages.affected).toEqual([
      "@alook/agent-driver",
      "@alook/api",
      "@alook/app",
      "@alook/computer-driver",
      "@alook/daemon",
      "@alook/email-worker",
      "@alook/queue-worker",
      "@alook/sdk",
      "@alook/shared",
      "@alook/storybook",
      "@alook/test-utils",
      "@alook/web",
      "@alook/ws-do",
    ])
    expect(result.suites.integration).toEqual(["daemon", "web"])
    expect(result.suites.windows).toEqual(["app", "daemon"])
    expect(result.ui.specs).toEqual(["all"])
    expect(result.jobs.app_packed_artifact).toBe(true)
    expect(result.jobs.rust).toBe(false)
  })

  it("includes @alook/api typecheck, lint, and runtime tests when src/sdk/src files change", () => {
    const result = plan(["src/sdk/src/transport.ts"])

    expect(result.full).toBe(false)
    expect(result.suites.static).toContain("@alook/api")
    expect(result.suites.static_tasks).toEqual(
      expect.arrayContaining(["@alook/api#typecheck", "@alook/api#lint", "@alook/sdk#typecheck"]),
    )
    expect(result.suites.unit_tasks).toContain("@alook/api#test:runtime")
  })

  it.each([
    [[".github/workflows/ci.yml"], "policy_change"],
    [["pnpm-lock.yaml"], undefined],
    [["docs/architecture.png"], undefined],
    [[".claude/settings.json"], undefined],
    [["src/future-package/src/index.ts"], undefined],
    [["unexpected/file.txt"], undefined],
    [[], undefined],
  ] as const)("fails closed for %j", (paths, expectedReason) => {
    const result = plan([...paths])
    expect(result.full, paths.join(",") || "empty").toBe(true)
    expect(result.ui.specs).toEqual(["all"])
    expect(result.suites.integration).toEqual(["daemon", "web"])
    expect(result.suites.windows).toEqual(["agent-driver", "app", "computer-driver", "daemon"])
    if (expectedReason) expect(result.full_reason).toBe(expectedReason)
  })

  it("selects the computer-driver Windows suite when @alook/computer-driver changes", () => {
    const result = plan(["src/daemon/computer-driver/src/providers/windows.ts"])
    expect(result.suites.windows).toEqual(["computer-driver", "daemon"])
    expect(result.jobs.test_windows).toBe(true)
  })

  it("fails closed when forceFull is requested on docs-only changes", () => {
    expect(plan(["README.md"], { forceFull: true }).full).toBe(true)
  })

  it("keeps Markdown-only changes empty and mixed content fail-closed", () => {
    const docs = plan(["README.md", "docs/operations.md"])
    expect(docs.docs_only).toBe(true)
    expect(Object.values(docs.jobs).some(Boolean)).toBe(false)

    const mixed = plan(["README.md", "src/web/blog/src/content/example.mdx"])
    expect(mixed.full).toBe(true)
    expect(mixed.full_reason).toBe("mixed_content")
  })

  it.each([
    "AGENTS.md",
    "DESIGN.md",
    "CONTRIBUTING.md",
    "src/web/AGENTS.md",
    "src/web/blog/AGENTS.md",
    "src/daemon/AGENTS.md",
    "src/daemon/agent-driver/AGENTS.md",
    "src/daemon/computer-driver/AGENTS.md",
    "src/api/AGENTS.md",
  ])("triggers agents-doc-contract.test.ts for governed doc %s without full fanout", (docPath) => {
    const result = plan([docPath])
    expect(result.full).toBe(false)
    expect(result.docs_only).toBe(true)
    expect(result.suites.ci_contracts).toEqual(["scripts/ci/contracts/agents-doc-contract.test.ts"])
    expect(result.jobs.test_linux).toBe(true)
    expect(result.jobs.ui_e2e).toBe(docPath.startsWith("src/web/blog/"))
    expect(result.jobs.db_query_check).toBe(false)
  })

  it.each([
    "src/app/README.md",
    "src/daemon/README.md",
    "src/shared/README.md",
  ])("preserves the packed app contract for package-local Markdown %s", (path) => {
    expect(plan([path]).jobs.app_packed_artifact).toBe(true)
  })

  it("takes a monotonic union for multiple paths", () => {
    const app = plan(["src/app/src/index.ts"])
    const web = plan(["src/web/src/app/page.tsx"])
    const combined = plan(["src/web/src/app/page.tsx", "src/app/src/index.ts"])

    for (const value of app.packages.affected) expect(combined.packages.affected).toContain(value)
    for (const value of web.packages.affected) expect(combined.packages.affected).toContain(value)
    for (const value of app.suites.integration) expect(combined.suites.integration).toContain(value)
    for (const value of web.suites.integration) expect(combined.suites.integration).toContain(value)
  })

  it("produces byte-identical plans, hashes, and mechanical projections", () => {
    const first = plan(["src/app/src/index.ts", "src/web/src/app/page.tsx"])
    const second = plan(["src/web/src/app/page.tsx", "src/app/src/index.ts"])

    expect(first).toEqual(second)
    expect(stablePlanJson(first)).toBe(stablePlanJson(second))
    expect(validateExecutionPlan(first)).toEqual(first)
    const projection = projectPlan(first)
    expect(projection.plan_hash).toBe(first.plan_hash)
    expect(JSON.parse(projection.static_packages)).toEqual(first.suites.static)
    expect(JSON.parse(projection.integration_suites)).toEqual(first.suites.integration)

    const auth = projectPlan(plan(["src/web/auth/wrangler.toml"]))
    expect(auth.auth_only).toBe("true")
    expect(auth.run_auth_build).toBe("true")

    expect(() => validateExecutionPlan({ ...first, head_sha: sha("c") })).toThrow("hash")
  })

  it("runs the dual-build update gate only for update-mechanism sources, full plans and never main smoke", () => {
    const updateGateSources = [
      "src/web/src/app/sw.ts",
      "src/web/scripts/dual-locale-export.ts",
      "src/web/scripts/ensure-paraglide.mjs",
      "src/web/src/lib/i18n/locale.ts",
      "src/web/src/lib/business-schema-lifecycle.ts",
      "src/web/src/test/e2e-ui/_qa/public-static/versions.qa.ts",
      "src/web/public/_headers",
      "src/web/src/app/global-error.tsx",
      "src/web/src/components/community/shell/shell-frame-view.tsx",
    ]
    for (const path of updateGateSources) {
      expect(plan([path]).jobs.update_gate, path).toBe(true)
      expect(plan([path], { mainSmoke: true }).jobs.update_gate, path).toBe(false)
    }
    expect(projectPlan(plan(["src/web/src/app/sw.ts"])).run_update_gate).toBe("true")
    expect(projectPlan(plan(["src/web/scripts/ensure-paraglide.mjs"])).run_update_gate).toBe("true")
    const nonUpdateGateSources = [
      "src/web/scripts/ensure-paraglide.test.ts",
      "src/web/src/lib/business-schema-lifecycle.test.ts",
      "src/web/src/components/community/shell/shell-frame.dom.test.ts",
      "src/web/src/components/community/shell/user-bar/user-bar.tsx",
      "src/api/src/app.ts",
    ]
    for (const path of nonUpdateGateSources) {
      expect(plan([path]).jobs.update_gate, path).toBe(false)
    }
    expect(plan([".github/workflows/ci.yml"]).jobs.update_gate).toBe(true)
    const altered = structuredClone(plan(["src/web/src/app/sw.ts"]))
    altered.jobs.update_gate = false
    expect(() => validateExecutionPlan(resignPlan(altered))).toThrow("projections do not match")
  })

  it("routes resizable-panels compatibility specs into e2e-ui from the dependency diff", () => {
    const unchanged = plan(["src/web/package.json"])
    expect(unchanged.compatibility.resizable_panels).toBe(false)

    const changed = plan(["src/web/package.json"], { resizablePanelsChanged: true })
    expect(changed.compatibility.resizable_panels).toBe(true)
    expect(changed.jobs.ui_e2e).toBe(true)
    expect(
      changed.ui.specs.includes("all") || changed.ui.specs.includes("53-mobile-inbox-surface.spec.ts"),
    ).toBe(true)
    expect(projectPlan(changed).run_ui_e2e).toBe("true")

    const scopedChanged = plan(["src/web/src/components/home/landing-footer.tsx"], { resizablePanelsChanged: true })
    expect(scopedChanged.compatibility.resizable_panels).toBe(true)
    expect(scopedChanged.ui.specs).toContain("53-mobile-inbox-surface.spec.ts")

    const altered = structuredClone(scopedChanged)
    altered.ui.specs = altered.ui.specs.filter((spec) => spec !== "53-mobile-inbox-surface.spec.ts")
    expect(() => validateExecutionPlan(resignPlan(altered)))
      .toThrow("do not match")

    const missingFlag = structuredClone(changed)
    delete missingFlag.compatibility.resizable_panels
    expect(() => validateExecutionPlan(resignPlan(missingFlag)))
      .toThrow("compatibility flag is required")
  })

  it("rejects every stale identifier in an otherwise authentic signed plan", () => {
    const current = plan(["src/shared/src/schema.ts"])
    expect(() => validateExecutionPlan({ ...current, schema_version: current.schema_version + 1 }))
      .toThrow("schema/policy")

    for (const [section, key, expected] of [
      ["packages", "direct", "package"],
      ["suites", "windows", "windows suite"],
      ["suites", "integration", "integration suite"],
      ["suites", "linux", "linux suite"],
    ]) {
      const altered = structuredClone(current)
      altered[section][key] = ["future"]
      expect(() => validateExecutionPlan(resignPlan(altered))).toThrow(expected)
    }

    const staleUi = structuredClone(current)
    staleUi.ui.specs = ["future.spec.ts"]
    expect(() => validateExecutionPlan(resignPlan(staleUi))).toThrow("UI spec")
  })
})

describe("coverage name-status contract", () => {
  it("excludes E2E support files according to Web's Vitest project boundary", () => {
    const webConfig = readFileSync("src/web/vitest.config.mts", "utf8")
    expect(webConfig).toContain('"src/test/e2e/**"')
    expect(webConfig).toContain('"src/test/e2e-ui/**"')
    const fixtures = [
      "src/web/src/test/e2e-ui/_fixtures/community-notification-requests.ts",
      "src/web/src/test/e2e-ui/_setup/global-setup.ts",
      "src/web/src/test/e2e/_fixtures/session.ts",
      "src/web/src/test/react-dom-harness.ts",
      "src/web/src/test/react-dom-setup.ts",
    ]
    const product = "src/web/src/lib/community/server/message-dispatcher.server.ts"
    const lookalike = "src/web/src/test/e2e-ui-helpers/session.ts"
    const result = plan([...fixtures, product, lookalike])
    expect(result.coverage.required_changed_files).toEqual([product, lookalike])
    expect(result.jobs.ui_e2e).toBe(true)
    expect(result.coverage.targets).toContain("web")
  })

  it("requires surviving A/M and rename/copy new sides but not deleted or old paths", () => {
    const result = buildExecutionPlan([
      { status: "A", path: "src/app/src/added.ts" },
      { status: "M", path: "src/app/src/modified.ts" },
      { status: "D", path: "src/app/src/deleted.ts" },
      { status: "R100", old_path: "src/app/src/old.ts", path: "src/app/src/renamed.ts" },
      { status: "C090", old_path: "src/app/src/source.ts", path: "src/app/src/copied.ts" },
    ], { baseSha: sha("a"), headSha: sha("b") })

    expect(result.coverage.required_changed_files).toEqual([
      "src/app/src/added.ts",
      "src/app/src/copied.ts",
      "src/app/src/modified.ts",
      "src/app/src/renamed.ts",
    ])
  })

  it("requires only files selected by the actual coverage globs", () => {
    const coveragePlan = (path: string) => createExecutionPlan(modified(path), {
      forceFull: true, nativeTasks: { inventory: nativeInventory, affected: nativeInventory },
    })
    for (const path of [
      "src/app/scripts/app-packed-artifact.mjs",
      "src/app/scripts/bundle-daemon.mjs",
      "src/shared/src/index.ts",
      "src/web/auth/vitest.config.mts",
      "src/web/vitest.config.mts",
      "src/web/vitest.runtime.config.mts",
      "src/web/vitest.workspace.config.mts",
      "src/web/src/components/community/bots/bot-list-types.ts",
      "src/web/src/test/community-link-mock.tsx",
    ]) {
      expect(coveragePlan(path).coverage.required_changed_files).toEqual([])
    }

    expect(
      coveragePlan("src/web/src/components/community/bots/bot-card-view.tsx").coverage.required_changed_files,
    ).toEqual(["src/web/src/components/community/bots/bot-card-view.tsx"])
    expect(coveragePlan("scripts/ci/runners/changed-scopes.mjs").coverage.required_changed_files)
      .toEqual(["scripts/ci/runners/changed-scopes.mjs"])
  })

  it("includes src/desktop/scripts/**/*.mjs in vitest and manifest coverage roots without extra fanout", () => {
    const desktopRoot = "src/desktop/scripts/**/*.mjs"
    const serverScript = "src/desktop/scripts/smoke-cache-reset-server.mjs"
    const vitestInclude = rootVitestConfig.test?.coverage?.include ?? []
    expect(vitestInclude).toContain(desktopRoot)

    const desktopPkg = loadScopeManifest().packages.find((entry) => entry.name === "@alook/desktop")
    expect(desktopPkg?.coverage_roots).toContain(desktopRoot)

    const affected = plan([serverScript])
    expect(affected.full).toBe(false)
    expect(affected.packages.direct).toEqual(["@alook/desktop"])
    expect(affected.suites.ci_contracts).toContain("scripts/ci/contracts/workflow-contract.test.ts")
    expect(affected.coverage.targets).toEqual([])
    expect(affected.coverage.include_roots).toEqual([desktopRoot])
    expect(affected.coverage.required_changed_files).toEqual([serverScript])
    expect(affected.jobs.test_linux).toBe(true)
    expect(affected.jobs.rust).toBe(true)
    expect(affected.jobs.static_checks).toBe(false)
    expect(affected.jobs.db_query_check).toBe(false)
    expect(affected.jobs.test_windows).toBe(false)
    expect(affected.jobs.e2e).toBe(false)
    expect(affected.jobs.ui_e2e).toBe(false)
    expect(validateExecutionPlan(affected)).toEqual(affected)

    for (const nonMjsPath of ["src/desktop/src-tauri/src/lib.rs", "src/desktop/scripts/build.sh"]) {
      const skipped = plan([nonMjsPath])
      expect(skipped.coverage.include_roots).toEqual([])
      expect(skipped.coverage.required_changed_files).toEqual([])
    }

    const smoke = plan([serverScript], { mainSmoke: true })
    expect(smoke.coverage.include_roots).toEqual([])
    expect(smoke.coverage.required_changed_files).toEqual([])

    const fullPlan = createExecutionPlan(modified(serverScript), {
      forceFull: true,
      nativeTasks: { inventory: nativeInventory, affected: nativeInventory },
    })
    expect(fullPlan.coverage.include_roots).toEqual(expect.arrayContaining([
      desktopRoot,
      "scripts/ci/**/*.mjs",
    ]))
    expect(fullPlan.coverage.required_changed_files).toEqual([serverScript])
  })

  it("excludes vitest config files while keeping config-lookalike runtime files in coverage", () => {
    const result = plan([
      "src/web/vitest.config.mts",
      "src/web/src/lib/runtime-lookalike.config.ts",
    ])

    expect(result.packages.affected).toEqual(["@alook/agent-driver", "@alook/app", "@alook/storybook", "@alook/web"])
    expect(result.suites.unit_build_tasks).toEqual(["@alook/agent-driver#build"])
    expect(result.suites.unit_tasks).not.toContain("@alook/agent-driver#test")
    expect(result.suites.unit).toEqual(["src/app", "src/web"])
    expect(result.coverage.targets).toEqual(["web"])
    expect(result.coverage.required_changed_files).toEqual([
      "src/web/src/lib/runtime-lookalike.config.ts",
    ])
  })

  it("parses NUL-delimited statuses without losing rename/copy identity", () => {
    const input = Buffer.from(
      "M\0src/app/src/a.ts\0D\0src/app/src/deleted.ts\0R100\0src/app/src/old.ts\0src/app/src/new.ts\0C090\0src/shared/src/a.ts\0src/shared/src/b.ts\0",
    )

    expect(parseNameStatus(input)).toEqual([
      { status: "M", path: "src/app/src/a.ts" },
      { status: "D", path: "src/app/src/deleted.ts" },
      { status: "R100", old_path: "src/app/src/old.ts", path: "src/app/src/new.ts" },
      { status: "C090", old_path: "src/shared/src/a.ts", path: "src/shared/src/b.ts" },
    ])
  })

  it("rejects truncated NUL-delimited status records", () => {
    expect(() => parseNameStatus(Buffer.from("M\0"))).toThrow("missing path")
    expect(() => parseNameStatus(Buffer.from("R100\0old.ts\0"))).toThrow("missing destination")
  })

  it("sorts equal destination paths by old path and then status", () => {
    const input = Buffer.from([
      "R100", "src/app/src/z.ts", "src/app/src/same.ts",
      "R090", "src/app/src/a.ts", "src/app/src/same.ts",
      "C100", "src/app/src/a.ts", "src/app/src/same.ts",
      "M", "src/app/src/same.ts",
      "A", "src/app/src/same.ts",
      "",
    ].join("\0"))

    expect(parseNameStatus(input)).toEqual([
      { status: "A", path: "src/app/src/same.ts" },
      { status: "M", path: "src/app/src/same.ts" },
      { status: "C100", old_path: "src/app/src/a.ts", path: "src/app/src/same.ts" },
      { status: "R090", old_path: "src/app/src/a.ts", path: "src/app/src/same.ts" },
      { status: "R100", old_path: "src/app/src/z.ts", path: "src/app/src/same.ts" },
    ])
  })
})

describe("scope manifest", () => {
  it("rejects broken smoke and feature definitions before selecting jobs", () => {
    const original = loadScopeManifest()
    const noFallback = structuredClone(original)
    noFallback.ui.full_prefixes = []
    expect(() => validateScopeManifest(noFallback)).toThrow("full-scope prefixes")
    const missingSpec = structuredClone(original)
    missingSpec.ui.groups[0].specs.push("missing.spec.ts")
    expect(() => validateScopeManifest(missingSpec)).toThrow("unknown UI spec")
    const duplicatedGroup = structuredClone(original)
    duplicatedGroup.ui.groups.push(structuredClone(duplicatedGroup.ui.groups[0]))
    expect(() => validateScopeManifest(duplicatedGroup)).toThrow("group names")
    const outside = structuredClone(original)
    outside.smoke_tests.push("../outside.test.ts")
    expect(() => validateScopeManifest(outside)).toThrow("main smoke tests")
    const missingSmoke = structuredClone(original)
    missingSmoke.smoke_tests.push("src/web/src/missing-main-smoke.test.ts")
    expect(() => validateScopeManifest(missingSmoke)).toThrow("missing main smoke test")
  })
  it("matches workspace package manifests and the complete UI inventory", () => {
    const manifest = loadScopeManifest()
    expect(() => validateScopeManifest(manifest)).not.toThrow()
    expect(manifest.schema_version).toBe(2)
  })

  it("rejects invalid versions, registries, packages, paths, targets, and specs", () => {
    const manifest = loadScopeManifest()
    const mutateAndValidate = (mutate: (draft: ReturnType<typeof loadScopeManifest>) => void) => {
      const draft = structuredClone(manifest)
      mutate(draft)
      return () => validateScopeManifest(draft)
    }

    expect(() => validateScopeManifest({ ...manifest, schema_version: manifest.schema_version + 1 }))
      .toThrow("schema/policy")
    expect(() => validateScopeManifest({ ...manifest, packages: [] }))
      .toThrow("packages are required")
    expect(mutateAndValidate((d) => { d.packages[1].name = d.packages[0].name })).toThrow("names must be unique")
    expect(mutateAndValidate((d) => { d.packages[0].windows_suites = ["future"] })).toThrow("windows suite")
    expect(mutateAndValidate((d) => { d.suites.windows.push(d.suites.windows[0]) })).toThrow("IDs must be unique")
    expect(mutateAndValidate((d) => { d.suites.windows.push("future") })).toThrow("registry")
    expect(mutateAndValidate((d) => { d.packages[1].root = d.packages[0].root })).toThrow("root")
    expect(mutateAndValidate((d) => { d.path_suites.push(structuredClone(d.path_suites[0])) })).toThrow("path suite roots")
    expect(mutateAndValidate((d) => { d.path_suites[0].integration_suites = ["future"] })).toThrow("path integration suite")
    expect(mutateAndValidate((d) => { d.packages.pop() })).toThrow("pnpm-workspace")
    expect(mutateAndValidate((d) => { d.packages[0].name = "@alook/future" })).toThrow("package manifest mismatch")
    expect(mutateAndValidate((d) => {
      const targetPackage = d.packages.find((entry) => entry.codecov_target)
      expect(targetPackage).toBeDefined()
      targetPackage!.codecov_target = "future"
    })).toThrow("unknown Codecov target")
    expect(mutateAndValidate((d) => { d.codecov_targets.shared.path = "src/other-shared" })).toThrow("Codecov target")
    expect(() => validateScopeManifest(manifest, { specs: [] })).toThrow("unknown UI spec")
    expect(mutateAndValidate((d) => { d.ci_contract_tests = [] })).toThrow("CI contract tests")
    expect(mutateAndValidate((d) => { d.ci_contract_tests.push(structuredClone(d.ci_contract_tests[0])) })).toThrow("CI contract test files must be unique")
    expect(mutateAndValidate((d) => { d.ci_contract_tests[0].file = "src/web/bad.test.ts" })).toThrow("invalid CI contract test path")
    expect(mutateAndValidate((d) => { d.ci_contract_tests[0].file = "scripts/ci/nonexistent-contract.test.ts" })).toThrow("missing CI contract test")
    expect(mutateAndValidate((d) => { d.ci_contract_tests[0].prefixes = ["../outside"] })).toThrow("invalid CI contract prefixes")
    expect(mutateAndValidate((d) => { d.ci_contract_tests[0].prefixes = ["docs/"] })).toThrow("invalid CI contract prefixes")
    expect(mutateAndValidate((d) => { d.ci_contract_tests[0].prefixes = ["tests/utils/"] })).not.toThrow()
    expect(mutateAndValidate((d) => { d.full_only_ci_contract_tests = "scripts/ci/contracts/queue-migration.test.ts" })).toThrow("full-only CI contract tests must be an array")
    expect(mutateAndValidate((d) => { d.full_only_ci_contract_tests = ["scripts/ci/runners/not-contract.test.ts"] })).toThrow("invalid full-only CI contract test path")
    expect(mutateAndValidate((d) => {
      d.full_only_ci_contract_tests = [
        "scripts/ci/contracts/queue-migration.test.ts",
        "scripts/ci/contracts/queue-migration.test.ts",
      ]
    })).toThrow("full-only CI contract test files must be unique")
    expect(mutateAndValidate((d) => {
      d.full_only_ci_contract_tests = [
        ...d.full_only_ci_contract_tests,
        "scripts/ci/contracts/missing-full-only.test.ts",
      ]
    })).toThrow("missing full-only CI contract test")
    expect(mutateAndValidate((d) => {
      d.full_only_ci_contract_tests = [
        ...d.full_only_ci_contract_tests,
        "scripts/ci/contracts/web-icon-button-tooltip-contract.test.ts",
      ]
    })).toThrow("both ci_contract_tests and full_only_ci_contract_tests")
  })

  it("rejects unregistered scripts/ci/contracts test files on disk (.test.ts, .test.mts, .test.mjs)", () => {
    for (const orphanFile of [
      "scripts/ci/contracts/orphan-contract.test.ts",
      "scripts/ci/contracts/orphan-contract.test.mts",
      "scripts/ci/contracts/orphan-contract.test.mjs",
    ]) {
      const { manifest, root } = workspaceFixture()
      try {
        writeFileSync(join(root, orphanFile), "")
        expect(() => validateScopeManifest(manifest, { root, specs: allManifestUiSpecs(manifest) })).toThrow(orphanFile)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it("validates the same Codecov contracts from a CRLF checkout", () => {
    const { manifest, root } = workspaceFixture({
      codecov: (source) => source.replaceAll(/\r?\n/g, "\r\n"),
    })
    try {
      expect(() => validateScopeManifest(manifest, { root, specs: allManifestUiSpecs(manifest) })).not.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects malformed Codecov sections and package test contracts", () => {
    for (const codecov of [
      (source: string) => source.replace("    project:", "    projects:"),
      (source: string) => source.replace(/^      ([^:\n]+):$/m, "      future:"),
      (source: string) => source.replace("informational: true", "informational: false"),
    ]) {
      const { manifest, root } = workspaceFixture({ codecov })
      try {
        expect(() => validateScopeManifest(manifest, { root, specs: allManifestUiSpecs(manifest) })).toThrow("codecov.yml")
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }

    const { manifest, root } = workspaceFixture()
    try {
      const unitPackage = manifest.packages.find((entry) => entry.unit_root)
      expect(unitPackage).toBeDefined()
      const packagePath = join(root, unitPackage!.root, "package.json")
      const packageManifest = JSON.parse(readFileSync(packagePath, "utf8"))
      delete packageManifest.scripts.test
      writeFileSync(packagePath, JSON.stringify(packageManifest))
      expect(() => validateScopeManifest(manifest, { root, specs: allManifestUiSpecs(manifest) })).toThrow("declares test scope")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }

    for (const badKnip of [
      undefined, "", "true", "echo ok", "knip || true", "knip --no-exit-code",
      'knip "--no-exit-code"', "knip --help", "knip --max-issues=9999",
      "knip --production", "knip --exclude files", "knip --fix", "knip > /dev/null",
      "knip\u00a0--strict", "knip\n--strict",
    ]) {
      const { manifest: knipManifest, root: knipRoot } = workspaceFixture()
      try {
        const knipPkg = knipManifest.packages.find((entry) => entry.knip)!
        const pkgPath = join(knipRoot, knipPkg.root, "package.json")
        const pkgJson = JSON.parse(readFileSync(pkgPath, "utf8"))
        if (badKnip === undefined) delete pkgJson.scripts.knip
        else pkgJson.scripts.knip = badKnip
        writeFileSync(pkgPath, JSON.stringify(pkgJson))
        expect(() => validateScopeManifest(knipManifest, {
          root: knipRoot,
          specs: allManifestUiSpecs(knipManifest),
        })).toThrow("declares knip scope")
      } finally {
        rmSync(knipRoot, { recursive: true, force: true })
      }
    }
  })
})

describe("compatibility and CLI fail-closed behavior", () => {
  it("keeps Web Knip independent of Blog builds while mapping worker declarations", () => {
    const fixture = gitDiffFixture()
    const previous = process.env.WORKERS_CI_COMMIT_SHA
    const dry = (task: string) => turboDryTasks(fixture.root, task)
    try {
      process.env.WORKERS_CI_COMMIT_SHA = "a".repeat(40)
      const web = dry("@alook/web#knip")
      const unrelated = dry("@alook/agent-driver#knip")
      const knip = web.find(task => task.taskId === "@alook/web#knip")!
      expect(web.map(task => task.taskId)).not.toContain("@alook/web#build:blog")
      expect(knip.dependencies).not.toContain("@alook/web#build:blog")
      expect(unrelated.map(task => task.taskId)).not.toContain("@alook/web#build:blog")
      expect(unrelated.map(task => task.taskId)).not.toContain("@alook/web#knip")
      process.env.WORKERS_CI_COMMIT_SHA = "b".repeat(40)
      expect(dry("@alook/web#knip").find(task => task.taskId === "@alook/web#knip")!.hash).toBe(knip.hash)
      expect(dry("@alook/agent-driver#knip").find(task => task.taskId === "@alook/agent-driver#knip")!.hash).toBe(unrelated.find(task => task.taskId === "@alook/agent-driver#knip")!.hash)
    } finally {
      if (previous === undefined) delete process.env.WORKERS_CI_COMMIT_SHA
      else process.env.WORKERS_CI_COMMIT_SHA = previous
      fixture.cleanup()
    }
  })

  it("ignores generated Web outputs through the capture public alias and hashes real public and capture inputs", () => {
    const fixture = gitDiffFixture()
    const dry = () => turboDryTask(fixture.root, "@alook/web#build")
    try {
      const web = join(fixture.root, "src/web")
      const alias = join(web, "readme-capture/public")
      rmSync(alias, { force: true })
      symlinkSync(join(web, "public"), alias, process.platform === "win32" ? "junction" : "dir")
      const before = dry()
      writeFileSync(join(web, "public/sw.js"), "generated service worker")
      mkdirSync(join(web, "public/community-shell"), { recursive: true })
      writeFileSync(join(web, "public/community-shell/shell.html"), "generated app shell")
      expect(dry().hash).toBe(before.hash)
      writeFileSync(join(web, "public/alook.svg"), "changed canonical public asset")
      const changedPublic = dry()
      expect(changedPublic.hash).not.toBe(before.hash)
      writeFileSync(join(web, "readme-capture/next.config.ts"), "changed capture configuration")
      expect(dry().hash).not.toBe(changedPublic.hash)
    } finally { fixture.cleanup() }
  })

  it("ignores untracked generated Blog images and hashes tracked manifests and canonical image inputs", () => {
    const fixture = gitDiffFixture()
    const dry = () => turboDryTask(fixture.root, "@alook/web#build:blog")
    try {
      const before = dry()
      const generated = join(fixture.root, "src/web/blog/public/blog/_generated")
      const manifest = join(fixture.root, "src/web/blog/src/lib/blog/image-assets.json")
      const canonical = Object.keys(JSON.parse(readFileSync(manifest, "utf8")))[0]!
      mkdirSync(generated, { recursive: true })
      writeFileSync(join(generated, "derived.webp"), "generated output bytes")
      expect(dry().hash).toBe(before.hash)
      writeFileSync(manifest, '{"derived":true}\n')
      const changedManifest = dry()
      expect(changedManifest.hash).not.toBe(before.hash)
      writeFileSync(join(fixture.root, "src/web/blog/public", canonical), "changed canonical image bytes")
      expect(dry().hash).not.toBe(changedManifest.hash)
    } finally { fixture.cleanup() }
  })

  it.each([
    "src/web/src/lib/worker-runtime.ts",
    "src/web/src/lib/blog-worker-client.ts",
    "src/web/package.json",
  ])("selects and invalidates the App filesystem contract for %s", path => {
    const fixture = gitDiffFixture()
    const dry = () => turboDryTask(fixture.root, "@alook/app#test")
    try {
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.root, env: cleanGitEnvironment(), encoding: "utf8" }).trim()
      const before = dry()
      const file = join(fixture.root, path)
      const bytes = readFileSync(file, "utf8")
      writeFileSync(file, path.endsWith("package.json") ? JSON.stringify({ ...JSON.parse(bytes), nativeAppContractFixture: true }) : bytes + "\n// changed borrowed runtime source\n")
      const facts = queryNativeTasks({ root: fixture.root, baseSha: head, headSha: head })
      expect(facts.reason).toBeNull()
      expect(facts.affected.map(task => task.fullName)).toContain("@alook/app#test")
      expect(dry().hash).not.toBe(before.hash)
      expect(createExecutionPlan([{ status: "M", path }], { nativeTasks: facts }).suites.unit_tasks).toContain("@alook/app#test")
    } finally { fixture.cleanup() }
  })

  it("keeps an unrelated Web component outside the App filesystem task and cache", () => {
    const fixture = gitDiffFixture()
    const dry = () => turboDryTask(fixture.root, "@alook/app#test")
    try {
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.root, env: cleanGitEnvironment(), encoding: "utf8" }).trim()
      const before = dry()
      writeFileSync(join(fixture.root, "src/web/src/components/home/landing-content.ts"), "export const unrelated = true\n")
      const facts = queryNativeTasks({ root: fixture.root, baseSha: head, headSha: head })
      expect(facts.reason).toBeNull()
      expect(facts.affected.map(task => task.fullName)).not.toContain("@alook/app#test")
      expect(dry().hash).toBe(before.hash)
    } finally { fixture.cleanup() }
  })

  it("hashes the real Worker-CI telemetry release input in both builds", () => {
    const fixture = gitDiffFixture("src/web/src/lib/worker-source-input-fixture.ts")
    const previous = process.env.WORKERS_CI_COMMIT_SHA
    const dry = () => turboDryTasks(fixture.root, "@alook/web#build", "@alook/web#build:blog")
    try {
      process.env.WORKERS_CI_COMMIT_SHA = "a".repeat(40)
      const before = dry()
      process.env.WORKERS_CI_COMMIT_SHA = "b".repeat(40)
      const after = dry()
      for (const id of ["@alook/web#build", "@alook/web#build:blog"]) {
        expect(after.find(task => task.taskId === id)!.hash).not.toBe(before.find(task => task.taskId === id)!.hash)
      }
    } finally {
      if (previous === undefined) delete process.env.WORKERS_CI_COMMIT_SHA
      else process.env.WORKERS_CI_COMMIT_SHA = previous
      fixture.cleanup()
    }
  })

  it("invalidates builds when their shared repository Git policy changes", () => {
    const fixture = gitDiffFixture("src/app/src/policy-input-fixture.ts")
    const tasks = ["@alook/agent-driver#build", "@alook/web#build"]
    const dry = () => turboDryTasks(fixture.root, ...tasks)
    try {
      const before = dry()
      const path = join(fixture.root, "scripts/ci/runners/repository-git.mjs")
      writeFileSync(path, readFileSync(path, "utf8") + "\n")
      const after = dry()
      for (const id of tasks) expect(after.find(task => task.taskId === id)!.hash).not.toBe(before.find(task => task.taskId === id)!.hash)
    } finally { fixture.cleanup() }
  })

  it("invalidates the driver build for root LICENSE and declares its ignored license output", () => {
    const fixture = gitDiffFixture("src/daemon/agent-driver/src/license-input-fixture.ts")
    const dry = () => turboDryTask(fixture.root, "@alook/agent-driver#build")
    try {
      const before = dry()
      writeFileSync(join(fixture.root, "LICENSE"), "changed root license input")
      const after = dry()
      expect(after.hash).not.toBe(before.hash)
      expect(after.outputs).toEqual(expect.arrayContaining(["dist/**", "LICENSE"]))
    } finally { fixture.cleanup() }
  })

  it("reports native conservative fallback as full instead of a successful localized query", () => {
    const fixture = gitDiffFixture("src/web/src/lib/native-fallback-fixture.ts")
    try {
      const file = join(fixture.root, "turbo.json")
      const config = JSON.parse(readFileSync(file, "utf8"))
      config.tasks["@alook/web#test"].inputs.push("!public/{sw.js,sw.js.map,community-shell/**}")
      writeFileSync(file, JSON.stringify(config))
      const git = (...args: string[]) => execFileSync("git", args, { cwd: fixture.root, env: cleanGitEnvironment(), encoding: "utf8" })
      git("add", "turbo.json")
      git("-c", "user.name=Native fallback fixture", "-c", "user.email=native@example.test", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "native invalid glob input")
      const head = git("rev-parse", "HEAD").trim()
      const nativeTasks = queryNativeTasks({ root: fixture.root, baseSha: head, headSha: head })
      expect(nativeTasks.reason).toBe("native_affected_fallback")
      const result = createExecutionPlan([{ status: "M", path: "src/web/src/lib/native-fallback-fixture.ts" }], { baseSha: head, headSha: head, nativeTasks })
      expect(result).toMatchObject({ full: true, full_reason: "native_affected_fallback" })
    } finally { fixture.cleanup() }
  })

  describe("workflow scope events", () => {
    let fixture: ReturnType<typeof gitDiffFixture>
    beforeAll(() => {
      fixture = gitDiffFixture("src/web/src/components/community/shell/user-bar/user-bar.tsx")
    })
    afterAll(() => { fixture?.cleanup() })

    it.each([
      ["pull_request", "change", "affected"],
      ["merge_group", "change", "affected"],
      ["push", "fix: localized user bar", "main-smoke"],
      ["push", "release: v0.1.64", "full"],
      ["workflow_dispatch", "change", "full"],
    ])("runs the actual workflow scope entry for %s / %s", (event, message, mode) => {
      try {
        const workflow = readFileSync(join(import.meta.dirname, "../../../.github/workflows/ci.yml"), "utf8").replaceAll("\r\n", "\n")
        const scope = workflow.slice(workflow.indexOf("\n  scope:\n"), workflow.indexOf("\n  auth-build:\n"))
        const body = scope.slice(scope.indexOf("      - id: scope\n")).match(/        run: \|\n([\s\S]*?)(?=^      - uses:)/m)?.[1]
        expect(body).toBeTruthy()
        const script = body!.replace(/^ {10}/gm, "").replaceAll(
          "node scripts/ci/runners/changed-scopes.mjs", '"$CLASSIFIER_NODE" "$CLASSIFIER_SCRIPT" --ui-shards 1',
        ).replaceAll(".ci/execution-plan.json", '"$SCOPE_PLAN_FILE"').replace("mkdir -p .ci", 'mkdir -p "$SCOPE_DIR"')
        const workflowOutput = execFileSync("bash", ["-c", script], {
          cwd: fixture.root,
          env: {
            ...cleanGitEnvironment(),
            GIT_DIR: fixture.gitDir, GIT_WORK_TREE: fixture.root,
            CLASSIFIER_NODE: process.execPath, CLASSIFIER_SCRIPT: realpathSync(join(fixture.root, "scripts/ci/runners/changed-scopes.mjs")),
            SCOPE_DIR: join(fixture.root, ".ci"), SCOPE_PLAN_FILE: join(fixture.root, ".ci/execution-plan.json"),
            EVENT_NAME: event, EVENT_SHA: "HEAD", PR_BASE_SHA: "HEAD^", PR_HEAD_SHA: "HEAD",
            MERGE_BASE_SHA: "HEAD^", PUSH_BASE_SHA: "HEAD^", HEAD_COMMIT_MESSAGE: message,
            DISPATCH_MODE: "full", GITHUB_OUTPUT: join(fixture.root, "outputs"),
            GITHUB_STEP_SUMMARY: join(fixture.root, "summary"),
          },
        })
        expect(existsSync(join(fixture.root, ".ci/execution-plan.json")), workflowOutput.toString()).toBe(true)
        const result = JSON.parse(readFileSync(join(fixture.root, ".ci/execution-plan.json"), "utf8"))
        expect(result.execution_mode).toBe(mode)
        expect(validateExecutionPlan(result)).toEqual(result)
        if (mode === "full") {
          expect(result.ui.specs).toEqual(["all"])
          expect(result.suites.integration).toContain("web")
        } else if (mode === "main-smoke") {
          expect(result.suites.unit).toEqual([])
          expect(result.suites.smoke).toEqual(loadScopeManifest().smoke_tests)
          expect(result.ui.specs).toEqual([...loadScopeManifest().ui.contracts.smoke].sort())
        } else {
          expect(result.ui.specs).toContain("53-mobile-inbox-surface.spec.ts")
          expect(result.ui.specs).not.toContain("all")
        }
        expect(readFileSync(join(fixture.root, "outputs"), "utf8")).toContain(`execution_mode=${mode}\n`)
      } finally {
        for (const path of [".ci", "outputs", "summary"]) {
          rmSync(join(fixture.root, path), { recursive: true, force: true })
        }
      }
    })

  })

  it("detects dependency changes from package manifests instead of branch names", () => {
    const manifest = (version?: string) => JSON.stringify({
      dependencies: version ? { "react-resizable-panels": version } : {},
    })

    expect(packageDependencyVersionChanged(
      manifest("4.12.3"),
      manifest("4.12.3"),
      "react-resizable-panels",
    )).toBe(false)
    expect(packageDependencyVersionChanged(
      manifest("4.12.3"),
      manifest("4.13.3"),
      "react-resizable-panels",
    )).toBe(true)
    expect(packageDependencyVersionChanged(
      manifest(),
      manifest("4.13.3"),
      "react-resizable-panels",
    )).toBe(true)
  })

  it("keeps classifyPaths as a canonical-plan adapter", () => {
    const result = classifyPaths(["src/desktop/src-tauri/src/lib.rs"])
    expect(result.jobs.rust).toBe(true)
    expect(result.jobs.test_linux).toBe(true)
    expect(result.suites.ci_contracts).toEqual([
      ...ciContracts(
        "html-preview-csp-parity-contract",
        "native-oauth-desktop",
        "native-oauth-mobile",
        "tauri-ipc-error-parity-contract",
        "workflow-contract",
      ),
      "scripts/ci/release/compile-macos-icon.test.ts",
      "scripts/ci/release/verify-windows-pe-imports.test.ts",
    ].sort())
    expect(result.ui.specs).toEqual([])
  })

  it("scopes Cargo Dependabot manifest and lock updates to Rust and desktop contracts without affecting non-desktop PRs", () => {
    const cargoUpdate = plan([
      "src/desktop/src-tauri/Cargo.toml",
      "src/desktop/src-tauri/Cargo.lock",
    ])
    expect(cargoUpdate.full).toBe(false)
    expect(cargoUpdate.jobs.rust).toBe(true)
    expect(cargoUpdate.jobs.test_linux).toBe(true)
    expect(cargoUpdate.jobs.static_checks).toBe(false)
    expect(cargoUpdate.jobs.db_query_check).toBe(false)
    expect(cargoUpdate.jobs.test_windows).toBe(false)
    expect(cargoUpdate.jobs.ui_e2e).toBe(false)
    expect(cargoUpdate.jobs.auth_build).toBe(false)
    expect(cargoUpdate.jobs.blog_build).toBe(false)
    expect(cargoUpdate.suites.ci_contracts).toEqual([
      ...ciContracts(
        "native-oauth-desktop",
        "native-oauth-mobile",
        "workflow-contract",
      ),
      "scripts/ci/release/compile-macos-icon.test.ts",
      "scripts/ci/release/verify-windows-pe-imports.test.ts",
    ].sort())

    const nonDesktop = plan(["src/daemon/src/config.ts"])
    expect(nonDesktop.full).toBe(false)
    expect(nonDesktop.jobs.rust).toBe(false)
  })

  it.each([
    [
      "src/web/src/components/community/messages/example.tsx",
      ciContracts(
        "bot-running-ssot-contract",
        "brand-font-ssot-contract",
        "canonical-ref-contract",
        "community-architecture-contract",
        "css-testid-prefix-collision-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "desktop-keepalive-listener-contract",
        "dom-translation-safety-contract",
        "ime-keydown-contract",
        "message-preview-hygiene-contract",
        "native-webview-external-link-contract",
        "primitive-touch-and-tabs-contract",
        "web-api-import-boundary-contract",
        "web-copy-hygiene-contract",
        "web-error-localization-contract",
        "web-i18n-ast-contract",
        "web-icon-button-tooltip-contract",
        "web-sdk-transport-contract",
        "web-view-effect-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
      ),
    ],
    [
      "src/web/blog/src/app/page.tsx",
      ciContracts(
        "brand-font-ssot-contract",
        "css-testid-prefix-collision-contract",
        "web-api-import-boundary-contract",
        "web-copy-hygiene-contract",
        "web-view-effect-contract",
        "worker-edge-cache-origin-contract",
      ),
    ],
    [
      "src/shared/src/db/queries/messages.ts",
      ciContracts(
        "actor-egress-contract",
        "brand-font-ssot-contract",
        "canonical-ref-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "d1-dynamic-bind-contract",
        "message-preview-hygiene-contract",
        "rate-limit-policy-contract",
        "shared-extensionless-import-contract",
        "soft-delete-message-fk-contract",
        "system-message-type-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
        "workers-stream-and-r2-contract",
      ),
    ],
    [
      "src/web/src/app/api/community/channels/route.ts",
      ciContracts(
        "bot-running-ssot-contract",
        "brand-font-ssot-contract",
        "css-testid-prefix-collision-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "d1-mutation-primary-session-contract",
        "desktop-keepalive-listener-contract",
        "dom-translation-safety-contract",
        "ime-keydown-contract",
        "message-preview-hygiene-contract",
        "primitive-touch-and-tabs-contract",
        "web-api-import-boundary-contract",
        "web-copy-hygiene-contract",
        "web-error-localization-contract",
        "web-i18n-ast-contract",
        "web-icon-button-tooltip-contract",
        "web-sdk-transport-contract",
        "web-view-effect-contract",
        "webview-route-policy-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
      ),
    ],
    [
      "src/web/src/lib/community/server/create-server.server.ts",
      ciContracts(
        "bot-running-ssot-contract",
        "brand-font-ssot-contract",
        "canonical-ref-contract",
        "community-architecture-contract",
        "css-testid-prefix-collision-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "d1-mutation-primary-session-contract",
        "desktop-keepalive-listener-contract",
        "dom-translation-safety-contract",
        "ime-keydown-contract",
        "message-preview-hygiene-contract",
        "native-webview-external-link-contract",
        "primitive-touch-and-tabs-contract",
        "tauri-ipc-error-parity-contract",
        "web-api-import-boundary-contract",
        "web-copy-hygiene-contract",
        "web-error-localization-contract",
        "web-i18n-ast-contract",
        "web-icon-button-tooltip-contract",
        "web-sdk-transport-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
      ),
    ],
    [
      "src/web/eslint.config.mjs",
      ciContracts(
        "canonical-ref-contract",
        "eslint-deprecation",
        "web-icon-button-tooltip-contract",
      ),
    ],
    [
      "src/daemon/src/config.ts",
      ciContracts(
        "canonical-ref-contract",
        "cli-cold-start-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "daemon-security-contract",
        "subprocess-env-hygiene-contract",
      ),
    ],
    ["src/page-host/wrangler.jsonc", ciContracts()],
    ["src/email-worker/wrangler.toml", ciContracts("workflow-contract")],
    [
      "src/web/src/components/brand/technostalgia-community.css",
      ciContracts(
        "bot-running-ssot-contract",
        "brand-font-ssot-contract",
        "css-testid-prefix-collision-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "desktop-keepalive-listener-contract",
        "dom-translation-safety-contract",
        "ime-keydown-contract",
        "message-preview-hygiene-contract",
        "primitive-touch-and-tabs-contract",
        "theme-pack-contract",
        "web-api-import-boundary-contract",
        "web-copy-hygiene-contract",
        "web-error-localization-contract",
        "web-i18n-ast-contract",
        "web-icon-button-tooltip-contract",
        "web-sdk-transport-contract",
        "web-view-effect-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
      ),
    ],
    [
      "src/web/src/lib/theme/registry.ts",
      ciContracts(
        "bot-running-ssot-contract",
        "brand-font-ssot-contract",
        "css-testid-prefix-collision-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "desktop-keepalive-listener-contract",
        "dom-translation-safety-contract",
        "ime-keydown-contract",
        "message-preview-hygiene-contract",
        "primitive-touch-and-tabs-contract",
        "theme-pack-contract",
        "web-api-import-boundary-contract",
        "web-copy-hygiene-contract",
        "web-error-localization-contract",
        "web-i18n-ast-contract",
        "web-icon-button-tooltip-contract",
        "web-sdk-transport-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
      ),
    ],
    [
      "src/api/src/routes/health.ts",
      ciContracts(
        "actor-egress-contract",
        "api-error-code-contract",
        "bot-wake-contract",
        "brand-font-ssot-contract",
        "canonical-ref-contract",
        "d1-deprecated-column-contract",
        "d1-destructive-migration-contract",
        "d1-mutation-primary-session-contract",
        "message-preview-hygiene-contract",
        "rate-limit-policy-contract",
        "system-message-type-contract",
        "web-api-import-boundary-contract",
        "worker-edge-cache-origin-contract",
        "worker-github-api-egress-contract",
        "workers-stream-and-r2-contract",
      ),
    ],
    [
      "src/api/wrangler.toml",
      ciContracts("canonical-ref-contract", "workflow-contract"),
    ],
    ["README.md", []],
  ])("matches source-scanning CI contract tests incrementally for %s", (path, expectedContracts) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toEqual(expectedContracts)
    expect(projectPlan(result).ci_contract_tests).toBe(JSON.stringify(expectedContracts))
  })

  it.each([
    "src/release-host/src/index.ts",
    "src/page-host/src/static-host.mjs",
    "src/web/blog/custom-worker.ts",
    "src/web/auth/src/index.ts",
    "scripts/ci/contracts/worker-edge-cache-origin-contract.ts",
    "scripts/ci/contracts/worker-edge-cache-origin-contract.test.ts",
  ])("selects worker-edge-cache-origin-contract in affected mode for %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain(
      "scripts/ci/contracts/worker-edge-cache-origin-contract.test.ts",
    )
  })

  it.each([
    "src/shared/src/db/community-schema.ts",
    "src/shared/src/db/queries/community/message-delete.ts",
    "src/web/migrations/0146_bot_trigger_request.sql",
    "scripts/ci/contracts/soft-delete-message-fk-contract.ts",
    "scripts/ci/contracts/soft-delete-message-fk-contract.test.ts",
  ])("selects soft-delete-message-fk-contract in affected mode for single-file change %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain("scripts/ci/contracts/soft-delete-message-fk-contract.test.ts")
  })

  it.each([
    "src/web/migrations/0187_drop_community_server_official.sql",
    "src/shared/src/db/community-schema.ts",
    "scripts/ci/contracts/d1-destructive-migration-contract.ts",
    "scripts/ci/contracts/d1-destructive-migration-contract.test.ts",
  ])("selects d1-destructive-migration-contract in affected mode for single-file change %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain(
      "scripts/ci/contracts/d1-destructive-migration-contract.test.ts",
    )
  })

  it.each([
    "src/daemon/src/credentials/proxy-local-mail.ts",
    "src/daemon/src/im/email/smtp-client.ts",
    "src/daemon/src/daemon/daemon-ws-handlers.ts",
    "src/daemon/src/clones/runtime.ts",
    "src/ws-do/src/ws-durable/machine-ready.ts",
    "scripts/ci/contracts/write-fence-contract.ts",
    "scripts/ci/contracts/write-fence-contract.test.ts",
  ])("selects write-fence-contract in affected mode for single-file change %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain(
      "scripts/ci/contracts/write-fence-contract.test.ts",
    )
  })

  it.each([
    "src/web/src/components/brand/technostalgia.css",
    "src/web/src/components/brand/technostalgia-community.css",
    "src/web/src/components/brand/festive-lights.module.css",
    "src/web/src/lib/theme/registry.ts",
    "src/web/src/lib/theme/theme-styles.ts",
    "src/web/src/app/layout.tsx",
    "src/web/src/hooks/use-theme-pack-assets.ts",
    "src/web/src/hooks/use-preload-server-theme-packs.ts",
    "src/web/src/components/runtime/analytics-consent.tsx",
    "src/web/src/components/home/landing-footer.tsx",
    "src/web/src/components/layout/error-content.tsx",
    "src/web/src/components/layout/not-found-content.tsx",
  ])("selects theme-pack-contract in affected mode for single-file change %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain("scripts/ci/contracts/theme-pack-contract.test.ts")
  })

  it.each([
    "src/web/src/components/ui/button.tsx",
    "src/web/src/app/page.tsx",
    "src/web/eslint.config.mjs",
  ])("selects web-icon-button-tooltip-contract in affected mode for %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain("scripts/ci/contracts/web-icon-button-tooltip-contract.test.ts")
    expect(result.suites.ci_contracts).not.toContain("scripts/ci/contracts/queue-migration.test.ts")
    expect(result.suites.ci_contracts).not.toContain("scripts/ci/contracts/workspace-version-cohort.test.ts")
  })

  it.each([
    "src/web/package.json",
    "tests/utils/tsconfig.json",
    "src/web/blog/.oxlintrc.json",
  ])("selects oxlint-tsc-config contract in affected mode for %s", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.suites.ci_contracts).toContain("scripts/ci/contracts/oxlint-tsc-config.test.ts")
  })

  it.each([
    ["src/web/.dev.vars.example", "scripts/ci/contracts/predev.test.ts", "scripts/ci/contracts/generate-readme-badges.test.ts"],
    ["src/api/.dev.vars.example", "scripts/ci/contracts/predev.test.ts", "scripts/ci/contracts/generate-readme-badges.test.ts"],
    ["src/email-worker/.dev.vars.example", "scripts/ci/contracts/predev.test.ts", "scripts/ci/contracts/generate-readme-badges.test.ts"],
    ["src/queue-worker/.dev.vars.example", "scripts/ci/contracts/predev.test.ts", "scripts/ci/contracts/generate-readme-badges.test.ts"],
    ["src/web/src/app/favicon.ico", "scripts/ci/contracts/generate-readme-badges.test.ts", "scripts/ci/contracts/predev.test.ts"],
  ])("selects root script contract in affected mode for %s", (path, expectedContract, unrelatedContract) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.jobs.test_linux).toBe(true)
    expect(result.suites.ci_contracts).toContain(expectedContract)
    expect(result.suites.ci_contracts).not.toContain(unrelatedContract)
  })

  it.each([
    "scripts/ci/contracts/predev.test.ts",
    "scripts/ci/contracts/generate-readme-badges.test.ts",
  ])("scopes direct edits to %s incrementally without db_query_check", (path) => {
    const result = plan([path])
    expect(result.full).toBe(false)
    expect(result.jobs.test_linux).toBe(true)
    expect(result.jobs.db_query_check).toBe(false)
    expect(result.suites.ci_contracts).toEqual([path])
    expect(projectPlan(result).ci_contract_tests).toBe(JSON.stringify([path]))
  })

  it("drops incremental CI contract tests on main smoke and rejects tampered contract lists", () => {
    const communityView = plan(["src/web/src/components/community/messages/example.tsx"])
    const mainSmoke = plan(["src/web/src/components/community/messages/example.tsx"], { mainSmoke: true })
    expect(mainSmoke.suites.ci_contracts).toEqual([])

    const tamperedUnknown = structuredClone(communityView)
    tamperedUnknown.suites.ci_contracts.push("scripts/ci/not-declared.test.ts")
    expect(() => validateExecutionPlan(resignPlan(tamperedUnknown))).toThrow("CI contract tests")

    const tamperedMainSmoke = structuredClone(mainSmoke)
    tamperedMainSmoke.suites.ci_contracts = ["scripts/ci/contracts/web-view-effect-contract.test.ts"]
    expect(() => validateExecutionPlan(resignPlan(tamperedMainSmoke))).toThrow("CI contract tests")
  })

  it("writes a full plan when the diff cannot be resolved", () => {
    withScopeCliOutputs(({ output, planFile, summary }) => {
      runFixtureCli(["--ui-shards", "1",
        "--base", "missing-base",
        "--head", "missing-head",
        "--output", output,
        "--plan-file", planFile,
        "--summary", summary,
      ])
      const values = readFileSync(output, "utf8")
      const writtenPlan = JSON.parse(readFileSync(planFile, "utf8"))
      expect(values).toContain("full=true")
      expect(values).toContain("run_ui_e2e=true")
      expect(writtenPlan.full).toBe(true)
      expect(writtenPlan.full_reason).toBe("classifier_error")
      expect(writtenPlan.suites.static_tasks.length).toBeGreaterThan(0)
      expect(writtenPlan.suites.unit_build_tasks).toContain("@alook/agent-driver#build")
      expect(writtenPlan.compatibility.resizable_panels).toBe(true)
      expect(readFileSync(summary, "utf8")).toContain("Fail-closed reason:")
    })
  })

  it("writes every canonical artifact for an explicit diagnostic full run", () => {
    withScopeCliOutputs(({ output, planFile, summary }) => {
      runFixtureCli(["--ui-shards", "1",
        "--force-full",
        "--diagnostic-only",
        "--output", output,
        "--plan-file", planFile,
        "--summary", summary,
      ])

      const writtenPlan = JSON.parse(readFileSync(planFile, "utf8"))
      expect(writtenPlan).toMatchObject({
        full: true,
        full_reason: "forced",
        diagnostic_only: true,
        changes: [],
      })
      expect(readFileSync(output, "utf8")).toContain(`plan_hash=${writtenPlan.plan_hash}`)
      expect(readFileSync(summary, "utf8")).toContain("- none")
      expect(readFileSync(summary, "utf8")).not.toContain("Fail-closed reason:")
    })
  })

  it("reads a real Git diff and prints its canonical plan when no output file is requested", () => {
    const fixture = gitDiffFixture()
    const summary = join(fixture.root, "summary.md")
    try {
      const written = runFixtureCli(["--ui-shards", "1", "--base", "HEAD^", "--head", "HEAD", "--main-smoke", "--summary", summary], fixture.root)
      const writtenPlan = JSON.parse(written)
      expect(writtenPlan.full).toBe(false)
      expect(writtenPlan.execution_mode).toBe("main-smoke")
      expect(writtenPlan.base_sha).toBe("HEAD^")
      expect(writtenPlan.head_sha).toBe("HEAD")
      expect(writtenPlan.changes).toEqual([{ status: "A", path: fixture.changedPath }])
      expect(readFileSync(summary, "utf8")).toContain(fixture.changedPath)
    } finally {
      fixture.cleanup()
    }
  })

  it.each([
    ["src/benchmark/src/cli.mjs", false],
    ["src/web/auth/index.ts", false],
  ])("applies main-push policy through the actual CLI diff for %s", (path, full) => {
    const fixture = gitDiffFixture(String(path))
    const output = join(fixture.root, "projection")
    const planFile = join(fixture.root, "plan.json")
    try {
      execFileSync(process.execPath, [realpathSync(join(fixture.root, "scripts/ci/runners/changed-scopes.mjs")), "--ui-shards", "1", "--base", "HEAD^", "--head", "HEAD", "--main-smoke", "--output", output, "--plan-file", planFile], {
        cwd: fixture.root,
        env: cleanGitEnvironment(),
      })
      const result = JSON.parse(readFileSync(planFile, "utf8"))
      expect(result.full).toBe(full)
      expect(result.changes).toEqual([{ status: "M", path }])
    } finally {
      fixture.cleanup()
    }
  })

  describe("actual package-version diff", () => {
    let fixture: ReturnType<typeof gitDiffFixture>
    beforeAll(() => { fixture = gitDiffFixture("src/web/package.json") })
    afterAll(() => { fixture?.cleanup() })

    it("enables the compatibility gate", () => {
      const output = join(fixture.root, "projection")
      const planFile = join(fixture.root, "plan.json")
      execFileSync(process.execPath, [realpathSync(join(fixture.root, "scripts/ci/runners/changed-scopes.mjs")), "--ui-shards", "1", "--base", "HEAD^", "--head", "HEAD", "--output", output, "--plan-file", planFile], {
        cwd: fixture.root,
        env: cleanGitEnvironment(),
      })
      const result = JSON.parse(readFileSync(planFile, "utf8"))
      expect(result.compatibility.resizable_panels).toBe(true)
      expect(result.jobs.ui_e2e).toBe(true)
      expect(result.ui.specs.includes("all") || result.ui.specs.includes("53-mobile-inbox-surface.spec.ts")).toBe(true)
      expect(readFileSync(output, "utf8")).toContain("run_ui_e2e=true")
    })
  })

  it("fails closed when the CLI SHA boundary is omitted", () => {
    withScopeCliOutputs(({ output, planFile }) => {
      runFixtureCli(["--ui-shards", "1", "--output", output, "--plan-file", planFile])
      expect(JSON.parse(readFileSync(planFile, "utf8"))).toMatchObject({
        full: true,
        full_reason: "classifier_error",
      })
    })
  })

  it("scales unit_matrix dynamically across narrow web, high-fanout web core, large PR, and full runs", () => {
    const base = {
      jobs: { test_linux: true },
      full: false,
      paths: ["src/web/src/components/a.tsx"],
      changes: [{ status: "M", path: "src/web/src/components/a.tsx" }],
      suites: { smoke: [], unit_tasks: ["@alook/web#test"], linux: [] },
    }
    expect(unitShardCount({ ...base, jobs: { test_linux: false } })).toBe(0)
    expect(createUnitMatrix({ ...base, jobs: { test_linux: false } })).toEqual({ include: [] })
    expect(unitShardCount({ ...base, suites: { ...base.suites, smoke: ["src/shared/src/refs.test.ts"] } })).toBe(1)
    expect(unitShardCount(base)).toBe(1)
    expect(unitShardCount({ ...base, paths: ["src/web/src/components/new.tsx"], changes: [{ status: "A", path: "src/web/src/components/new.tsx" }] })).toBe(1)
    for (const corePath of [
      "src/web/src/hooks/use-chat.ts",
      "src/web/src/stores/community/chat.ts",
      "src/web/src/lib/a.ts",
      "src/web/src/contexts/auth-context.tsx",
    ]) {
      expect(unitShardCount({
        ...base,
        paths: [corePath],
        changes: [{ status: "M", path: corePath }],
      }), corePath).toBe(4)
    }
    for (const coreTestOnlyPath of [
      "src/web/src/hooks/use-foo.test.ts",
      "src/web/src/hooks/community/use-chat.dom.test.tsx",
      "src/web/src/lib/a.spec.ts",
    ]) {
      expect(unitShardCount({
        ...base,
        paths: [coreTestOnlyPath],
        changes: [{ status: "M", path: coreTestOnlyPath }],
      }), coreTestOnlyPath).toBe(1)
    }
    expect(unitShardCount({
      ...base,
      paths: ["src/web/src/hooks/use-foo.ts", "src/web/src/hooks/use-foo.test.ts"],
      changes: [
        { status: "M", path: "src/web/src/hooks/use-foo.ts" },
        { status: "M", path: "src/web/src/hooks/use-foo.test.ts" },
      ],
    })).toBe(4)
    expect(unitShardCount({
      ...base,
      paths: ["src/web/src/lib/a.ts"],
      changes: [{ status: "M", path: "src/web/src/lib/a.ts" }],
      suites: { smoke: [], unit_tasks: ["@alook/daemon#test"], linux: [] },
    })).toBe(1)
    expect(unitShardCount({ ...base, changes: [{ status: "D", path: "src/web/src/lib/old.ts" }] })).toBe(12)
    expect(unitShardCount({ ...base, changes: [{ status: "R100", old_path: "src/web/src/lib/a.ts", path: "src/web/src/lib/b.ts" }] })).toBe(12)
    expect(unitShardCount({ ...base, paths: ["src/web/vitest.dom.config.mts"], changes: [{ status: "M", path: "src/web/vitest.dom.config.mts" }] })).toBe(12)
    expect(unitShardCount({ ...base, full: true })).toBe(12)
    expect(hasRuntimeUnitTasks({ ...base, full: true })).toBe(true)
    expect(hasRuntimeUnitTasks(base)).toBe(false)
    expect(hasRuntimeUnitTasks({ ...base, suites: { ...base.suites, smoke: ["src/shared/src/refs.test.ts"] }, full: true })).toBe(false)
    expect(hasRuntimeUnitTasks({ ...base, suites: { ...base.suites, unit_tasks: ["@alook/ws-do#test:runtime"] } })).toBe(true)
    expect(createUnitMatrix({ ...base, full: true })).toEqual({
      include: Array.from({ length: 12 }, (_, index) => ({ shard: index + 1, total: 13 })),
    })
    const manyNonCoreWebPaths = Array.from({ length: 25 }, (_, i) => `src/web/src/components/f${i}.tsx`)
    expect(unitShardCount({
      ...base,
      paths: manyNonCoreWebPaths,
      changes: manyNonCoreWebPaths.map((path) => ({ status: "M", path })),
    })).toBe(2)
    const manyWithCorePath = [...manyNonCoreWebPaths, "src/web/src/hooks/use-shared.ts"]
    expect(unitShardCount({
      ...base,
      paths: manyWithCorePath,
      changes: manyWithCorePath.map((path) => ({ status: "M", path })),
    })).toBe(4)

    const sharedFanOutPlan = {
      ...base,
      paths: ["src/shared/src/community-capabilities.ts"],
      changes: [{ status: "M", path: "src/shared/src/community-capabilities.ts" }],
      suites: { smoke: [], unit_tasks: ["@alook/shared#test", "@alook/web#test"], linux: [] },
    }
    expect(unitShardCount(sharedFanOutPlan)).toBe(12)
    expect(createUnitMatrix(sharedFanOutPlan).include).toHaveLength(12)

    // @alook/shared#test without @alook/web#test does not fan out into web coverage shards.
    expect(unitShardCount({
      ...sharedFanOutPlan,
      suites: { smoke: [], unit_tasks: ["@alook/shared#test"], linux: [] },
    })).toBe(1)
  })

  it("projects 12 shards for shared fan-out, 4 shards for web core paths, and 1 shard for narrow web changes", () => {
    const sharedPlan = plan(["src/shared/src/community-capabilities.ts"])
    expect(sharedPlan.full).toBe(false)
    expect(sharedPlan.suites.unit_tasks).toContain("@alook/shared#test")
    expect(sharedPlan.suites.unit_tasks).toContain("@alook/web#test")
    expect(unitShardCount(sharedPlan)).toBe(12)
    expect(JSON.parse(projectPlan(sharedPlan).unit_matrix).include).toHaveLength(12)

    const coreWebPlan = plan(["src/web/src/hooks/community/use-dms.ts"])
    expect(coreWebPlan.full).toBe(false)
    expect(coreWebPlan.suites.unit_tasks).toContain("@alook/web#test")
    expect(coreWebPlan.suites.unit_tasks).not.toContain("@alook/shared#test")
    expect(unitShardCount(coreWebPlan)).toBe(4)
    const coreProj = projectPlan(coreWebPlan)
    expect(JSON.parse(coreProj.unit_matrix).include).toHaveLength(4)
    expect(coreProj.run_linux_runtime).toBe("true")
    expect(coreProj.unit_shard_count).toBe("5")

    const narrowWebPlan = plan(["src/web/src/app/page.tsx"])
    expect(narrowWebPlan.full).toBe(false)
    expect(narrowWebPlan.suites.unit_tasks).toContain("@alook/web#test")
    expect(narrowWebPlan.suites.unit_tasks).not.toContain("@alook/shared#test")
    expect(unitShardCount(narrowWebPlan)).toBe(1)
    const narrowProj = projectPlan(narrowWebPlan)
    expect(JSON.parse(narrowProj.unit_matrix).include).toHaveLength(1)
    expect(narrowProj.run_linux_runtime).toBe("true")
    expect(narrowProj.unit_shard_count).toBe("2")

    const daemonOnlyPlan = plan(["src/daemon/src/config.ts"])
    const daemonProj = projectPlan(daemonOnlyPlan)
    expect(daemonProj.run_linux_runtime).toBe("false")
    expect(daemonProj.unit_shard_count).toBe("1")
    expect(JSON.parse(daemonProj.unit_matrix).include).toEqual([{ shard: 1, total: 1 }])

    const fullProj = projectPlan(plan([], { forceFull: true }))
    expect(fullProj.run_linux_runtime).toBe("true")
    expect(fullProj.unit_shard_count).toBe("13")
    expect(JSON.parse(fullProj.unit_matrix).include).toHaveLength(12)
  })
})

const SCAN_WALKER_RE = /^(?:walk|walkRepoFiles|readdirSync|list[A-Za-z]*(?:Files|Sources)|collect[A-Za-z]*(?:Files|Sources|ViewEffectCounts)|sourceFiles|scan[A-Za-z]*)$/
const SCAN_BODY_RE = /\b(?:walk|walkRepoFiles|readdirSync|list[A-Za-z]*(?:Files|Sources)|collect[A-Za-z]*(?:Files|Sources)|sourceFiles)\b/

function extractScannedContractDirs(root: string, contractFile: string): string[] {
  const files = [contractFile, contractFile.replace(/\.test\.ts$/, ".ts")].filter((f) => existsSync(resolve(root, f)))
  const asRepoDir = (raw: string): string[] => {
    const clean = raw.replace(/^(?:\.\.\/)+/, "").replace(/\/$/, "")
    return /^(?:src|tests)(?:\/|$)/.test(clean) && statSync(resolve(root, clean), { throwIfNoEntry: false })?.isDirectory() ? [`${clean}/`] : []
  }
  const callee = (e: ts.Expression) => (ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "")
  const scanned = new Set<string>()
  for (const relFile of files) {
    const sf = ts.createSourceFile(relFile, readFileSync(resolve(root, relFile), "utf8"), ts.ScriptTarget.Latest, true)
    const bindings = new Map<string, string[]>()
    const resolveDirs = (node: ts.Expression | undefined): string[] => {
      if (!node) return []
      const expr = unwrap(node)
      if (ts.isStringLiteralLike(expr)) return asRepoDir(expr.text)
      if (ts.isIdentifier(expr)) return bindings.get(expr.text) ?? []
      if (ts.isArrayLiteralExpression(expr)) return expr.elements.flatMap((el) => resolveDirs(ts.isSpreadElement(el) ? el.expression : el))
      if (!ts.isCallExpression(expr)) return []
      const name = callee(expr.expression)
      if ((name === "resolve" || name === "join") && expr.arguments.length >= 2) {
        const last = expr.arguments[expr.arguments.length - 1]
        const bases = resolveDirs(expr.arguments[0])
        return last && ts.isStringLiteralLike(last)
          ? (bases.length ? bases.map((b) => `${b}${last.text}`) : [last.text]).flatMap(asRepoDir)
          : resolveDirs(last)
      }
      return name === "map" && ts.isPropertyAccessExpression(expr.expression) ? resolveDirs(expr.expression.expression) : []
    }
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const dirs = resolveDirs(node.initializer)
        if (dirs.length) bindings.set(node.name.text, [...new Set(dirs)])
      } else if (ts.isCallExpression(node)) {
        const name = callee(node.expression)
        if (SCAN_WALKER_RE.test(name)) node.arguments.flatMap(resolveDirs).forEach((d) => scanned.add(d))
        else if (/^(?:flatMap|map|forEach)$/.test(name) && ts.isPropertyAccessExpression(node.expression) && SCAN_BODY_RE.test(node.arguments[0]?.getText(sf) ?? "")) {
          resolveDirs(node.expression.expression).forEach((d) => scanned.add(d))
        }
      } else if (ts.isForOfStatement(node) && SCAN_BODY_RE.test(node.statement.getText(sf))) {
        resolveDirs(node.expression).forEach((d) => scanned.add(d))
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return [...scanned].sort()
}

function findContractManifestPrefixGaps(manifest: ReturnType<typeof loadScopeManifest>, root = resolve(import.meta.dirname, "../../..")): string[] {
  const registered = new Set([...manifest.ci_contract_tests.map((e: { file: string }) => e.file), ...(manifest.full_only_ci_contract_tests ?? [])])
  const unregistered = readdirSync(resolve(root, "scripts/ci/contracts"))
    .filter((f) => f.endsWith(".test.ts") && !registered.has(`scripts/ci/contracts/${f}`))
    .sort()
    .map((f) => `unregistered: scripts/ci/contracts/${f}`)
  const missingPrefixes = (manifest.ci_contract_tests as Array<{ file: string; prefixes: string[] }>)
    .filter(({ file }) => file.startsWith("scripts/ci/contracts/"))
    .flatMap(({ file, prefixes }) => extractScannedContractDirs(root, file)
      .filter((dir) => !prefixes.some((p) => dir.startsWith(p)) || !matchedCiContractTests([`${dir}__probe__.ts`], manifest).includes(file))
      .map((dir) => `missing prefix: ${file} scans ${dir}`))
  return [...unregistered, ...missingPrefixes]
}

describe("CI contract manifest coverage meta-contract", () => {
  it("registers every scripts/ci/contracts/*.test.ts and covers every scanned repo directory", () => {
    expect(findContractManifestPrefixGaps(loadScopeManifest())).toEqual([])
    expect(plan(["tests/integration/daemon/vitest.config.mts"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/daemon-vitest-shared-alias-contract.test.ts")
    expect(plan(["src/shared/package.json"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/daemon-vitest-shared-alias-contract.test.ts")
    expect(plan(["src/ws-do/src/routes/health.ts"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/rate-limit-policy-contract.test.ts")
    expect(plan(["src/ws-do/src/ws-durable/user-auth.ts"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/ws-socket-io-contract.test.ts")
    expect(plan(["src/page-host/wrangler.jsonc"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/worker-analytics-contract.test.ts")
    expect(plan(["src/shared/src/analytics/events.ts"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/worker-analytics-contract.test.ts")
    expect(plan(["src/web/src/lib/query-persister.cold-restore.test.ts"]).suites.ci_contracts)
      .toContain("scripts/ci/contracts/vitest-fake-timers-idb-contract.test.ts")
    const waeReportPlan = plan(["scripts/analytics/wae-report.mjs"])
    expect(waeReportPlan.full).toBe(true)
    expect(waeReportPlan.full_reason).toBe("policy_change")
    expect(waeReportPlan.suites.unit).toEqual(expect.arrayContaining(["scripts/ci", "src/shared"]))
  })
  it("catches an unregistered contract test and a contract missing a scanned directory prefix", () => {
    const manifest = structuredClone(loadScopeManifest())
    manifest.ci_contract_tests = manifest.ci_contract_tests.filter((e: { file: string }) => e.file !== "scripts/ci/contracts/daemon-security-contract.test.ts")
    const workers = manifest.ci_contract_tests.find((e: { file: string }) => e.file === "scripts/ci/contracts/workers-stream-and-r2-contract.test.ts")
    workers!.prefixes = workers!.prefixes.filter((p: string) => p !== "src/page-host/src/")
    expect(findContractManifestPrefixGaps(manifest)).toEqual([
      "unregistered: scripts/ci/contracts/daemon-security-contract.test.ts",
      "missing prefix: scripts/ci/contracts/workers-stream-and-r2-contract.test.ts scans src/page-host/src/",
    ])
  })
})
