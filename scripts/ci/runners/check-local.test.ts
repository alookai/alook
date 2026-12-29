import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { buildExecutionPlan, loadScopeManifest, queryNativeTasks } from "./changed-scopes.mjs"
import {
  collectLocalChanges,
  localCheckCommands,
  localCheckWaves,
  runCli,
  runLocalChecks,
} from "./check-local.mjs"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"

function repository(files: Record<string, string> = { "base.ts": "export const base = 1\n" }) {
  const root = mkdtempSync(join(tmpdir(), "alook-local-check-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env: isolatedRepositoryGitEnvironment(), encoding: "utf8" })
  try {
    git("init", "--quiet")
    writeFileSync(join(root, ".git/info/exclude"), "/node_modules\n")
    git("config", "user.name", "Local Check")
    git("config", "user.email", "local@example.test")
    git("config", "commit.gpgsign", "false")
    mkdirSync(join(root, "fixture-hooks"))
    git("config", "core.hooksPath", join(root, "fixture-hooks"))
    const source = resolve(import.meta.dirname, "../../..")
    for (const path of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "turbo.json", ".gitignore",
      ...loadScopeManifest().packages.map(entry => entry.root + "/package.json")]) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), readFileSync(join(source, path)))
    }
    symlinkSync(join(source, "node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir")
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    git("add", ".")
    git("commit", "--quiet", "-m", "base")
    const base = git("rev-parse", "HEAD").trim()
    git("update-ref", "refs/remotes/origin/main", base)
    return { root, git, base }
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    throw error
  }
}

describe("local canonical checks", () => {
  it.each(["staged modification", "committed modification", "staged rename", "staged deletion"])(
    "retains runtime scope when the final disk cancels a %s", (kind) => {
      const runtime = "src/web/src/components/community/shell/user-bar/user-bar.tsx"
      const baseline = "export const original = true\n"
      const { root, git } = repository({ [runtime]: baseline, "README.md": "base\n" })
      try {
        if (kind === "staged rename") {
          git("mv", runtime, "moved-runtime.md")
          unlinkSync(join(root, "moved-runtime.md"))
        } else if (kind === "staged deletion") git("rm", runtime)
        else {
          writeFileSync(join(root, runtime), "export const changed = true\n")
          git("add", runtime)
          if (kind === "committed modification") git("commit", "--quiet", "-m", "runtime")
        }
        mkdirSync(dirname(join(root, runtime)), { recursive: true })
        writeFileSync(join(root, runtime), baseline)
        if (kind === "committed modification") git("add", runtime)
        writeFileSync(join(root, "README.md"), "documentation changed\n")
        const index = readFileSync(join(root, ".git/index"))
        const input = collectLocalChanges({ root })
        expect(input.changes.some((change) => change.path === runtime || change.old_path === runtime)).toBe(true)
        if (kind === "staged rename") expect(input.changes).toContainEqual({ status: "R100", old_path: runtime, path: "moved-runtime.md" })
        if (kind === "staged deletion") expect(input.changes).toContainEqual({ status: "D", path: runtime })
        const plan = buildExecutionPlan(input.changes, { nativeTasks: queryNativeTasks({ root, ...input }) })
        expect(plan.docs_only).toBe(false)
        expect(plan.suites.static).toContain("@alook/web")
        expect(localCheckCommands(plan).some((command) => command.includes("@alook/web#typecheck"))).toBe(true)
        expect(readFileSync(join(root, ".git/index"))).toEqual(index)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it("includes branch commits, staged, unstaged and untracked source without changing the index", () => {
    const { root, git, base } = repository()
    try {
      writeFileSync(join(root, "committed.ts"), "export const committed = 1\n")
      git("add", ".")
      git("commit", "--quiet", "-m", "branch")
      writeFileSync(join(root, "staged.ts"), "export const staged = 1\n")
      git("add", "staged.ts")
      writeFileSync(join(root, "base.ts"), "export const base = 2\n")
      writeFileSync(join(root, "untracked.ts"), "export const untracked = 1\n")
      const index = readFileSync(join(root, ".git/index"))
      const input = collectLocalChanges({ root })
      expect(input.baseSha).toBe(base)
      expect(input.changes).toEqual(expect.arrayContaining([
        { status: "M", path: "base.ts" },
        { status: "A", path: "committed.ts" },
        { status: "A", path: "staged.ts" },
        { status: "A", path: "untracked.ts" },
      ]))
      expect(input.changes).toHaveLength(4)
      expect(readFileSync(join(root, ".git/index"))).toEqual(index)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps full checks and native unit build prerequisites before affected execution", () => {
    const full = buildExecutionPlan([], { forceFull: true })
    expect(localCheckCommands(full)).toEqual([
      ["pnpm", "typecheck"], ["pnpm", "lint"], ["pnpm", "test"],
      ["pnpm", "typegrep:ws"], ["pnpm", "typegrep:agent-driver"], ["pnpm", "knip"],
    ])
    const path = "src/daemon/agent-driver/src/index.ts"
    const fixture = repository({ [path]: "export const original = true\n" })
    try {
      writeFileSync(join(fixture.root, path), "export const changed = true\n")
      const input = collectLocalChanges({ root: fixture.root })
      const nativeTasks = queryNativeTasks({ root: fixture.root, ...input })
      const plan = buildExecutionPlan(input.changes, { nativeTasks })
      const commands = localCheckCommands(plan)
      const build = commands.findIndex(command => command.includes("@alook/agent-driver#build"))
      const tests = commands.findIndex(command => command.includes("scripts/ci/runners/run-unit-tests.mjs"))
      expect(build).toBeGreaterThanOrEqual(0)
      expect(tests).toBeGreaterThan(build)
      expect(commands[tests]).toEqual(["node", "scripts/ci/runners/run-unit-tests.mjs", "--plan", ".ci/local-execution-plan.json"])
      expect(localCheckCommands(buildExecutionPlan([{ status: "M", path: "README.md" }]))).toEqual([])
    } finally { rmSync(fixture.root, { recursive: true, force: true }) }
  })

  it("stops later checks at the first child failure or launch error", () => {
    const full = buildExecutionPlan([], { forceFull: true })
    const execute = vi.fn().mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 7 })
    expect(() => runLocalChecks(full, { execute })).toThrow("failed (7)")
    expect(execute).toHaveBeenCalledTimes(2)
    const error = new Error("cannot launch")
    const launch = vi.fn().mockReturnValue({ error })
    expect(() => runLocalChecks(full, { execute: launch })).toThrow(error)
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it("runs unit runner locally when only ci_contracts match", () => {
    const desktopPlan = buildExecutionPlan([{ status: "M", path: "src/desktop/src-tauri/src/lib.rs" }], {
      nativeTasks: { inventory: [], affected: [], reason: null },
    })
    expect(desktopPlan.full).toBe(false)
    expect(desktopPlan.suites.unit_tasks).toEqual([])
    expect(desktopPlan.suites.ci_contracts).toContain("scripts/ci/contracts/native-oauth-desktop.test.ts")
    expect(localCheckCommands(desktopPlan)).toEqual([
      ["node", "scripts/ci/runners/run-unit-tests.mjs", "--plan", ".ci/local-execution-plan.json"],
    ])
    const root = mkdtempSync(join(tmpdir(), "alook-local-ci-contracts-"))
    const execute = vi.fn().mockReturnValue({ status: 0 })
    try {
      runLocalChecks(desktopPlan, { root, execute })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(JSON.parse(readFileSync(join(root, ".ci/local-execution-plan.json"), "utf8")).suites.ci_contracts)
        .toEqual(desktopPlan.suites.ci_contracts)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("uses the real CLI in plan-only and fast modes without starting package checks", () => {
    const output = execFileSync(process.execPath, ["scripts/ci/runners/check-local.mjs", "--base", "HEAD", "--full", "--plan"], { encoding: "utf8" })
    const result = JSON.parse(output)
    expect(result.plan.base_sha).toMatch(/^[0-9a-f]{40}$/)
    expect(result.plan.head_sha).toBe(result.plan.base_sha)
    expect(result.plan.full).toBe(true)
    expect(result.commands).toEqual(localCheckCommands(result.plan))

    const fastPlan = JSON.parse(execFileSync(process.execPath, ["scripts/ci/runners/check-local.mjs", "--fast", "--plan"], { encoding: "utf8" }))
    expect(fastPlan.commands.every((cmd: string[]) => cmd.includes("oxlint") || cmd.includes("eslint"))).toBe(true)
  })

  it("runs only changed-file linters in --fast mode without typecheck, builds, or tests", async () => {
    const source = "src/daemon/src/drivers/system-prompt.ts"
    const siblingTest = "src/daemon/src/drivers/system-prompt.test.ts"
    const ciScriptTest = "scripts/ci/runners/check-local.test.ts"
    const eslintCfg = "src/daemon/eslint.config.ts"
    const fixture = repository({
      [source]: "export const p = 1\n",
      [siblingTest]: "export const t = 1\n",
      [ciScriptTest]: "export const c = 1\n",
      [eslintCfg]: "export default []\n",
    })
    try {
      writeFileSync(join(fixture.root, source), "export const p = 2\n")
      const input = collectLocalChanges({ root: fixture.root })
      const plan = buildExecutionPlan(input.changes, { nativeTasks: queryNativeTasks({ root: fixture.root, ...input }) })
      const fastCmds = localCheckCommands(plan, { fast: true, changes: input.changes, root: fixture.root })
      expect(fastCmds).toEqual([
        ["pnpm", "--dir", "src/daemon", "exec", "eslint", "--max-warnings=0", "--no-warn-ignored", "src/drivers/system-prompt.ts"],
      ])
      expect(localCheckWaves(plan, { fast: true, changes: input.changes, root: fixture.root })).toEqual([
        [
          ["pnpm", "--dir", "src/daemon", "exec", "eslint", "--max-warnings=0", "--no-warn-ignored", "src/drivers/system-prompt.ts"],
        ],
      ])
      expect(fastCmds.some((cmd) => cmd.some((arg) => arg.includes("typecheck") || arg.includes("vitest") || arg.includes("#build") || arg.includes("run-unit-tests.mjs") || arg.includes("knip")))).toBe(false)

      const webFile = "src/web/src/components/sample.tsx"
      writeFileSync(join(fixture.root, "src/web/.oxlintrc.json"), "{}\n")
      writeFileSync(join(fixture.root, "src/web/eslint.config.mjs"), "export default []\n")
      mkdirSync(dirname(join(fixture.root, webFile)), { recursive: true })
      writeFileSync(join(fixture.root, webFile), "export const x = 1\n")
      const webLintCmds = localCheckCommands(buildExecutionPlan([], { forceFull: true }), {
        fast: true,
        changes: [{ status: "M", path: webFile }],
        root: fixture.root,
      })
      expect(webLintCmds).toEqual([
        ["pnpm", "--dir", "src/web", "exec", "oxlint", "--type-aware", "--threads=2", "--deny-warnings", "--no-error-on-unmatched-pattern", "-c", ".oxlintrc.json", "src/components/sample.tsx"],
        ["pnpm", "--dir", "src/web", "exec", "eslint", "--max-warnings=0", "--no-warn-ignored", "src/components/sample.tsx"],
      ])
      mkdirSync(join(fixture.root, "src/web/messages"), { recursive: true })
      writeFileSync(join(fixture.root, "src/web/messages/en.json"), "{}\n")
      const preparedRoots: string[] = []
      runLocalChecks(null, {
        root: fixture.root,
        fast: true,
        changes: [{ status: "M", path: webFile }],
        prepareParaglide: (dir: string) => { preparedRoots.push(dir) },
        execute: () => ({ status: 0 }),
      })
      expect(preparedRoots).toEqual([resolve(fixture.root, "src/web")])
      rmSync(join(fixture.root, "src/web/messages"), { recursive: true, force: true })
      rmSync(join(fixture.root, webFile), { force: true })
      rmSync(join(fixture.root, "src/web/.oxlintrc.json"), { force: true })
      rmSync(join(fixture.root, "src/web/eslint.config.mjs"), { force: true })

      const apiFile = "src/api/src/routes/sample.ts"
      writeFileSync(join(fixture.root, "src/api/.oxlintrc.json"), "{}\n")
      mkdirSync(dirname(join(fixture.root, apiFile)), { recursive: true })
      writeFileSync(join(fixture.root, apiFile), "export const api = 1\n")
      const oxlintOnlyCmds = localCheckCommands(null, {
        fast: true,
        changes: [{ status: "M", path: apiFile }],
        root: fixture.root,
      })
      expect(oxlintOnlyCmds).toEqual([
        ["pnpm", "--dir", "src/api", "exec", "oxlint", "--type-aware", "--threads=2", "--deny-warnings", "--no-error-on-unmatched-pattern", "-c", ".oxlintrc.json", "src/routes/sample.ts"],
      ])
      rmSync(join(fixture.root, apiFile), { force: true })
      rmSync(join(fixture.root, "src/api/.oxlintrc.json"), { force: true })

      // Root scripts / config changes without package linters produce no fast commands
      expect(localCheckCommands(buildExecutionPlan([], { forceFull: true }), {
        fast: true,
        changes: [{ status: "M", path: ciScriptTest }, { status: "M", path: "tsconfig.base.json" }],
        root: fixture.root,
      })).toEqual([])

      // stagedOnly returns empty when nothing is staged (does not fall back to unstaged/committed edits)
      const emptyStaged = collectLocalChanges({ root: fixture.root, stagedOnly: true })
      expect(emptyStaged.stagedOnly).toBe(true)
      expect(emptyStaged.changes).toEqual([])
      expect(await runCli(["--fast"], { root: fixture.root })).toBeNull()

      // stagedOnly ignores prior branch commits touching root files (e.g. package.json)
      writeFileSync(join(fixture.root, "package.json"), readFileSync(join(fixture.root, "package.json"), "utf8") + "\n")
      fixture.git("add", "package.json")
      fixture.git("commit", "--quiet", "-m", "touch root package.json earlier on branch")
      writeFileSync(join(fixture.root, source), "export const p = 3\n")
      fixture.git("add", source)
      const stagedInput = collectLocalChanges({ root: fixture.root, stagedOnly: true })
      expect(stagedInput.stagedOnly).toBe(true)
      expect(stagedInput.changes).toEqual([{ status: "M", path: source }])
      expect(localCheckCommands(null, { fast: true, changes: stagedInput.changes, root: fixture.root })).toEqual([
        ["pnpm", "--dir", "src/daemon", "exec", "eslint", "--max-warnings=0", "--no-warn-ignored", "src/drivers/system-prompt.ts"],
      ])
      const executedFast: string[][] = []
      vi.stubEnv("ALOOK_LOCAL_GUARD_MEMORY", "0")
      try {
        await runCli(["--fast"], {
          root: fixture.root,
          executeAsync: async (command: string, args: string[]) => {
            executedFast.push([command, ...args])
            return { status: 0 }
          },
        })
      } finally {
        vi.unstubAllEnvs()
      }
      expect(executedFast).toEqual([[
        "pnpm", "--dir", "src/daemon", "exec", "eslint",
        "--max-warnings=0", "--no-warn-ignored", "src/drivers/system-prompt.ts",
      ]])
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  })

  it("batches static+knip into one Turbo command and executes independent wave commands in parallel", async () => {
    const plan = buildExecutionPlan([{ status: "M", path: "src/api/src/index.ts" }], {
      nativeTasks: {
        inventory: queryNativeTasks().inventory,
        affected: queryNativeTasks().inventory.filter(
          (t) => t.package.name === "@alook/api" && ["typecheck", "lint", "test", "knip"].includes(t.name),
        ),
        reason: null,
      },
    })
    const waves = localCheckWaves(plan)
    expect(waves).toEqual([
      [
        ["node", "scripts/ci/runners/run-turbo.mjs", "run", "@alook/api#typecheck", "@alook/api#lint", "@alook/api#knip"],
        ["node", "scripts/ci/runners/run-unit-tests.mjs", "--plan", ".ci/local-execution-plan.json"],
        ["pnpm", "typegrep:ws"],
      ],
    ])

    let active = 0
    let peak = 0
    const root = mkdtempSync(join(tmpdir(), "alook-local-parallel-"))
    try {
      await runLocalChecks(plan, {
        root,
        serialWaves: false,
        executeAsync: async () => {
          active += 1
          peak = Math.max(peak, active)
          await new Promise((r) => setTimeout(r, 15))
          active -= 1
          return { status: 0 }
        },
      })
      expect(peak).toBe(3)

      let serialActive = 0
      let serialPeak = 0
      const serialOrder: string[] = []
      await runLocalChecks(plan, {
        root,
        serialWaves: true,
        executeAsync: async (command, args) => {
          serialActive += 1
          serialPeak = Math.max(serialPeak, serialActive)
          serialOrder.push(command === "pnpm" ? args.join(" ") : args[0] ?? command)
          await new Promise((r) => setTimeout(r, 10))
          serialActive -= 1
          return { status: 0 }
        },
      })
      expect(serialPeak).toBe(1)
      expect(serialOrder).toEqual([
        "scripts/ci/runners/run-turbo.mjs",
        "scripts/ci/runners/run-unit-tests.mjs",
        "typegrep:ws",
      ])
      await runLocalChecks(buildExecutionPlan([{ status: "M", path: "README.md" }]))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }

    const buildPlan = buildExecutionPlan([{ status: "M", path: "src/daemon/agent-driver/src/index.ts" }], {
      nativeTasks: {
        inventory: queryNativeTasks().inventory,
        affected: queryNativeTasks().inventory.filter(
          (t) => t.package.name === "@alook/agent-driver" && ["typecheck", "lint", "test", "knip"].includes(t.name),
        ),
        reason: null,
      },
    })
    const buildWaves = localCheckWaves(buildPlan)
    expect(buildWaves).toHaveLength(2)
    expect(buildWaves[0]).toEqual([["node", "scripts/ci/runners/run-turbo.mjs", "run", "@alook/agent-driver#build"]])
    expect(buildWaves[1]?.some((cmd) => cmd.includes("scripts/ci/runners/run-unit-tests.mjs"))).toBe(true)

    const order: string[] = []
    const failRoot = mkdtempSync(join(tmpdir(), "alook-local-failfast-"))
    try {
      await expect(runLocalChecks(buildPlan, {
        root: failRoot,
        executeAsync: async (command, args) => {
          order.push(`${command} ${args.join(" ")}`)
          return { status: 1 }
        },
      })).rejects.toThrow("failed (1)")
      expect(order).toHaveLength(1)
    } finally {
      rmSync(failRoot, { recursive: true, force: true })
    }
  })

  it("reuses plan.suites.knip_tasks (including dependents) in --fast --knip without affecting --fast", async () => {
    const sharedSource = "src/shared/src/constants.ts"
    const fixture = repository({
      [sharedSource]: "export const v = 1\n",
      "src/shared/.oxlintrc.json": "{}\n",
    })
    try {
      writeFileSync(join(fixture.root, sharedSource), "export const v = 2\n")
      const input = collectLocalChanges({ root: fixture.root })
      const plan = buildExecutionPlan(input.changes, {
        nativeTasks: queryNativeTasks({ root: fixture.root, ...input }),
      })
      expect(plan.suites.knip_tasks).toContain("@alook/shared#knip")
      expect(plan.suites.knip_tasks).toContain("@alook/daemon#knip")

      const fastKnipWaves = localCheckWaves(plan, {
        fast: true,
        knip: true,
        changes: input.changes,
        root: fixture.root,
      })
      expect(fastKnipWaves).toEqual([[
        [
          "pnpm", "--dir", "src/shared", "exec", "oxlint", "--type-aware", "--threads=2",
          "--deny-warnings", "--no-error-on-unmatched-pattern", "-c", ".oxlintrc.json",
          "src/constants.ts",
        ],
        ["node", "scripts/ci/runners/run-turbo.mjs", "run", ...plan.suites.knip_tasks],
      ]])

      const fullFastKnip = localCheckWaves(buildExecutionPlan([], { forceFull: true }), {
        fast: true,
        knip: true,
        changes: [],
        root: fixture.root,
      })
      expect(fullFastKnip).toEqual([[["pnpm", "knip"]]])

      const fastOnlyCmds = localCheckCommands(plan, {
        fast: true,
        changes: input.changes,
        root: fixture.root,
      })
      expect(fastOnlyCmds.some((cmd) => cmd.some((arg) => arg.includes("knip")))).toBe(false)

      const executed: string[][] = []
      vi.stubEnv("ALOOK_LOCAL_GUARD_MEMORY", "0")
      let cliPlan
      try {
        cliPlan = await runCli(["--fast", "--", "--knip"], {
          root: fixture.root,
          executeAsync: async (command: string, args: string[]) => {
            executed.push([command, ...args])
            return { status: 0 }
          },
        })
      } finally {
        vi.unstubAllEnvs()
      }
      expect(cliPlan?.suites.knip_tasks).toEqual(plan.suites.knip_tasks)
      expect(executed).toEqual(fastKnipWaves.flat())

      // Empty knip_tasks (e.g. docs-only change) skips knip command cleanly in --fast --knip
      const docsPlan = buildExecutionPlan([{ status: "M", path: "README.md" }])
      expect(localCheckWaves(docsPlan, { fast: true, knip: true, changes: [], root: fixture.root })).toEqual([])
      const docsFixture = repository({ "README.md": "base\n" })
      try {
        writeFileSync(join(docsFixture.root, "README.md"), "updated\n")
        const docsExecuted: string[][] = []
        await runCli(["--fast", "--knip"], {
          root: docsFixture.root,
          executeAsync: async (command: string, args: string[]) => {
            docsExecuted.push([command, ...args])
            return { status: 0 }
          },
        })
        expect(docsExecuted).toEqual([])
      } finally {
        rmSync(docsFixture.root, { recursive: true, force: true })
      }

      const planOut = JSON.parse(
        execFileSync(
          process.execPath,
          ["scripts/ci/runners/check-local.mjs", "--fast", "--", "--knip", "--base", "HEAD", "--plan"],
          { encoding: "utf8" },
        ),
      )
      expect(planOut.waves).toEqual(localCheckWaves(planOut.plan, {
        fast: true,
        knip: true,
        changes: planOut.plan.changes,
      }))
    } finally {
      rmSync(fixture.root, { recursive: true, force: true })
    }
  })
})
