import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  buildUnitVitestOptions,
  ensureParaglideForScope,
  formatReceiptOutput,
  isNoCoverageCiContractSpec,
  NO_COVERAGE_CI_CONTRACT_SPECS,
  parseUnitShard,
  partitionUnitSpecifications,
  projectFullReason,
  selectUnitSpecifications,
  unitProjects,
} from "./run-unit-tests.mjs"

const spec = (project: string, file: string) => ({ project: { name: project }, moduleId: resolve(file) })
const plan = (path: string, status = "M") => ({
  full: false, plan_hash: "selection-fixture", paths: [path],
  changes: [{ path, status }], suites: { unit_tasks: ["@alook/web#test"], smoke: [] },
})

describe("native unit selection boundary", () => {
  it("admits the App filesystem contract when the native import graph has no related files", async () => {
    const app = { ...plan("src/web/src/lib/worker-runtime.ts"), suites: { unit_tasks: ["@alook/app#test"], smoke: [] } }
    const packed = spec("@alook/app", "src/app/test/packed-artifact.test.ts")
    const ordinary = spec("@alook/app", "src/app/test/index.test.ts")
    const ctx = { globTestSpecifications: async () => [packed, ordinary, spec("web-node", "src/web/src/lib/worker-runtime.test.ts")], getRelevantTestSpecifications: async () => [] }
    const selected = await selectUnitSpecifications(ctx, app, unitProjects(app))
    expect(selected.specs).toEqual(expect.arrayContaining([packed, ordinary]))
    expect(selected.specs).toHaveLength(2)
    expect(selected.receipt.fallback).toBeNull()
  })

  it("delegates the seven process and package cases only in CI", async () => {
    const files = [
      "src/daemon/agent-driver/src/pack.test.ts",
      "src/daemon/src/cli/daemon-lifecycle.real.test.ts",
      "src/daemon/src/cli/diagnostics-lifecycle.real.test.ts",
      "src/daemon/src/cli/daemon-stop.test.ts",
      "src/daemon/src/version.packed.test.ts",
      "src/daemon/src/agent-driver-bundle.packed.test.ts",
      "src/daemon/src/cli/daemon-self-update.real.test.ts",
    ]
    const packed = new Set([
      "src/daemon/src/version.packed.test.ts",
      "src/daemon/src/agent-driver-bundle.packed.test.ts",
      "src/daemon/src/cli/daemon-self-update.real.test.ts",
    ])
    const ordinary = spec("daemon-node", "src/daemon/src/config.test.ts")
    const all = [
      ...files.map(file => spec(
        file.includes("agent-driver/src")
          ? "@alook/agent-driver"
          : packed.has(file) ? "daemon-pack" : "daemon-node",
        file,
      )),
      ordinary,
    ]
    const ctx = { globTestSpecifications: async () => all }
    const scope = { projects: ["daemon-node", "daemon-pack", "@alook/agent-driver"], fullProjects: [], smoke: [] }
    const full = { ...plan("source.ts"), full: true }
    const selected = await selectUnitSpecifications(ctx, full, scope, { ci: true })
    expect(selected.specs).toEqual([ordinary])
    expect(selected.receipt.delegated_files.map(file => file.file).sort()).toEqual(files.sort())
    expect((await selectUnitSpecifications(ctx, full, scope)).specs).toHaveLength(8)
  })

  it("keeps native related, direct changed tests, and project contracts once per identity", async () => {
    const direct = spec("web-node", "direct.test.ts")
    const related = spec("web-dom", "related.dom.test.ts")
    const contract = spec("web-contracts", "architecture.test.ts")
    const unrelated = spec("web-node", "unrelated.test.ts")
    const ctx = {
      globTestSpecifications: vi.fn(async () => [direct, related, contract, unrelated, spec("blog-node", "foreign.test.ts")]),
      getRelevantTestSpecifications: vi.fn(async () => [related, related, spec("blog-node", "foreign.test.ts")]),
    }
    const result = await selectUnitSpecifications(ctx, plan("direct.test.ts"), {
      projects: ["web-node", "web-dom", "web-contracts"], fullProjects: ["web-contracts"], smoke: [],
    })
    expect(result.specs).toEqual(expect.arrayContaining([direct, related, contract]))
    expect(result.specs).toHaveLength(3)
    expect(result.receipt.fallback).toBeNull()
    expect(result.receipt.discovered_files).toBe(4)
  })

  it("reports a graph error and keeps the complete affected project set", async () => {
    const files = [spec("web-node", "a.test.ts"), spec("blog-node", "b.test.ts")]
    const ctx = { globTestSpecifications: async () => files, getRelevantTestSpecifications: async () => { throw new Error("MDX graph rejected") } }
    const result = await selectUnitSpecifications(ctx, plan("source.ts"), { projects: ["web-node", "blog-node"], fullProjects: [], smoke: [] })
    expect(result.specs).toHaveLength(2)
    expect(result.receipt).toMatchObject({ mode: "project_full", fallback: { reason: "native_related_analysis_failed", detail: "MDX graph rejected" } })
  })

  it.each(["D", "R100"])("keeps project scope for %s rather than losing deleted/renamed paths", async status => {
    const ctx = { globTestSpecifications: async () => [spec("web-node", "a.test.ts")], getRelevantTestSpecifications: vi.fn() }
    const result = await selectUnitSpecifications(ctx, plan("source.ts", status), { projects: ["web-node"], fullProjects: [], smoke: [] })
    expect(result.receipt.mode).toBe("deleted_or_renamed_input")
    expect(result.specs).toHaveLength(1)
    expect(ctx.getRelevantTestSpecifications).not.toHaveBeenCalled()
  })

  it("uses native_related for added module and test files while keeping directly added tests", async () => {
    const addedTest = spec("web-node", "src/web/src/lib/new-helper.test.ts")
    const relatedTest = spec("web-node", "src/web/src/lib/consumer.test.ts")
    const unrelatedTest = spec("web-node", "src/web/src/lib/unrelated.test.ts")
    const ctx = {
      globTestSpecifications: vi.fn(async () => [addedTest, relatedTest, unrelatedTest]),
      getRelevantTestSpecifications: vi.fn(async () => [relatedTest]),
    }
    const addedPlan = {
      full: false,
      plan_hash: "added-fixture",
      paths: ["src/web/src/lib/new-helper.ts", "src/web/src/lib/new-helper.test.ts"],
      changes: [
        { path: "src/web/src/lib/new-helper.ts", status: "A" },
        { path: "src/web/src/lib/new-helper.test.ts", status: "A" },
      ],
      suites: { unit_tasks: ["@alook/web#test"], smoke: [] },
    }
    const result = await selectUnitSpecifications(ctx, addedPlan, { projects: ["web-node"], fullProjects: [], smoke: [] })
    expect(result.receipt.mode).toBe("native_related")
    expect(result.specs).toEqual(expect.arrayContaining([addedTest, relatedTest]))
    expect(result.specs).not.toContain(unrelatedTest)
    expect(ctx.getRelevantTestSpecifications).toHaveBeenCalledTimes(1)
  })

  it.each(["post.mdx", "migrations/001.sql", "vitest.shared.mts", "react-dom-setup.ts", "next.config.ts", ".env"])("keeps project scope for nonmodule/config input %s", path => {
    expect(projectFullReason(plan(path))).toBe("nonmodule_input")
  })

  it("distinguishes a valid zero related result from a failed analysis", async () => {
    const ctx = { globTestSpecifications: async () => [spec("web-node", "a.test.ts")], getRelevantTestSpecifications: async () => [] }
    const result = await selectUnitSpecifications(ctx, plan("source.ts"), { projects: ["web-node"], fullProjects: [], smoke: [] })
    expect(result.receipt).toMatchObject({ mode: "native_related", fallback: null, selected_files: 0 })
  })

  it("rejects an unmapped native unit task and retains structural project execution", () => {
    const unknown = plan("source.ts")
    unknown.suites.unit_tasks = ["@alook/web#test:unknown"]
    expect(() => unitProjects(unknown)).toThrow("no execution project")
    const contracts = plan("source.ts")
    contracts.suites.unit_tasks = ["@alook/web#test:contracts"]
    expect(unitProjects(contracts)).toEqual({
      projects: ["web-contracts"],
      fullProjects: ["web-contracts"],
      smoke: [],
      ciContractTests: [],
    })
  })

  it("runs only matched ci-scripts contract files on incremental PRs in both native_related and project-full modes", async () => {
    const webContract = spec("ci-scripts", "scripts/ci/contracts/web-view-effect-contract.test.ts")
    const communityContract = spec("ci-scripts", "scripts/ci/contracts/community-architecture-contract.test.ts")
    const slowUnrelatedContract = spec("ci-scripts", "scripts/ci/contracts/eslint-deprecation.test.ts")
    const unrelatedWebTest = spec("web-node", "src/web/src/lib/unrelated.test.ts")
    const relatedWebTest = spec("web-dom", "src/web/src/components/community/example.dom.test.tsx")
    const allDiscovered = [webContract, communityContract, slowUnrelatedContract, unrelatedWebTest, relatedWebTest]

    const modifiedPlan = {
      ...plan("src/web/src/components/community/example.tsx", "M"),
      suites: {
        unit_tasks: ["@alook/web#test"],
        smoke: [],
        ci_contracts: [
          "scripts/ci/contracts/community-architecture-contract.test.ts",
          "scripts/ci/contracts/web-view-effect-contract.test.ts",
        ],
      },
    }
    const modifiedScope = unitProjects(modifiedPlan)
    expect(modifiedScope).toEqual({
      projects: ["ci-scripts", "web-dom", "web-node"],
      fullProjects: [],
      smoke: [],
      ciContractTests: [
        "scripts/ci/contracts/community-architecture-contract.test.ts",
        "scripts/ci/contracts/web-view-effect-contract.test.ts",
      ],
    })
    const relatedCtx = {
      globTestSpecifications: vi.fn(async () => allDiscovered),
      getRelevantTestSpecifications: vi.fn(async () => [relatedWebTest]),
    }
    const relatedSelection = await selectUnitSpecifications(relatedCtx, modifiedPlan, modifiedScope)
    expect(relatedSelection.receipt.mode).toBe("native_related")
    expect(relatedSelection.specs).toEqual(expect.arrayContaining([webContract, communityContract, relatedWebTest]))
    expect(relatedSelection.specs).not.toContain(slowUnrelatedContract)
    expect(relatedSelection.specs).not.toContain(unrelatedWebTest)

    const addedPlan = {
      ...modifiedPlan,
      paths: ["src/web/src/components/community/new-card.tsx"],
      changes: [{ path: "src/web/src/components/community/new-card.tsx", status: "A" }],
    }
    const addedCtx = {
      globTestSpecifications: vi.fn(async () => allDiscovered),
      getRelevantTestSpecifications: vi.fn(async () => [relatedWebTest]),
    }
    const addedSelection = await selectUnitSpecifications(addedCtx, addedPlan, unitProjects(addedPlan))
    expect(addedSelection.receipt.mode).toBe("native_related")
    expect(addedSelection.specs).toEqual(expect.arrayContaining([webContract, communityContract, relatedWebTest]))
    expect(addedSelection.specs).not.toContain(slowUnrelatedContract)
    expect(addedSelection.specs).not.toContain(unrelatedWebTest)
    expect(addedCtx.getRelevantTestSpecifications).toHaveBeenCalledTimes(1)

    const deletedPlan = { ...modifiedPlan, changes: [{ path: "src/web/src/components/community/old-card.tsx", status: "D" }] }
    const deletedCtx = {
      globTestSpecifications: vi.fn(async () => allDiscovered),
      getRelevantTestSpecifications: vi.fn(),
    }
    const deletedSelection = await selectUnitSpecifications(deletedCtx, deletedPlan, unitProjects(deletedPlan))
    expect(deletedSelection.receipt.mode).toBe("deleted_or_renamed_input")
    expect(deletedSelection.specs).toEqual(expect.arrayContaining([webContract, communityContract, unrelatedWebTest, relatedWebTest]))
    expect(deletedSelection.specs).not.toContain(slowUnrelatedContract)
    expect(deletedCtx.getRelevantTestSpecifications).not.toHaveBeenCalled()

    const desktopOnlyPlan = {
      ...plan("src/desktop/src-tauri/src/lib.rs", "M"),
      suites: {
        unit_tasks: [],
        smoke: [],
        ci_contracts: ["scripts/ci/contracts/native-oauth-desktop.test.ts"],
      },
    }
    const desktopContract = spec("ci-scripts", "scripts/ci/contracts/native-oauth-desktop.test.ts")
    const desktopScope = unitProjects(desktopOnlyPlan)
    expect(desktopScope).toEqual({
      projects: ["ci-scripts"],
      fullProjects: [],
      smoke: [],
      ciContractTests: ["scripts/ci/contracts/native-oauth-desktop.test.ts"],
    })
    const desktopSelection = await selectUnitSpecifications(
      { globTestSpecifications: async () => [desktopContract, slowUnrelatedContract, unrelatedWebTest] },
      desktopOnlyPlan,
      desktopScope,
    )
    expect(desktopSelection.receipt.mode).toBe("nonmodule_input")
    expect(desktopSelection.specs).toEqual([desktopContract])

    const unrelatedDaemon = {
      ...plan("src/daemon/src/config.ts", "M"),
      suites: { unit_tasks: ["@alook/daemon#test"], smoke: [], ci_contracts: [] },
    }
    expect(unitProjects(unrelatedDaemon).projects).toEqual(["daemon-node", "daemon-pack"])
  })

  it("uses silent passed-only, minimal reporter, and text-summary coverage in CI while preserving json and blob", () => {
    const fixture = { ...plan("source.ts"), coverage: { include_roots: ["src/web/src/**"] } }
    const scope = { projects: ["web-node"], fullProjects: [], smoke: [] }

    const ciCoverage = buildUnitVitestOptions(fixture, scope, { ci: true, coverage: true })
    expect(ciCoverage.silent).toBe("passed-only")
    expect(ciCoverage.reporters).toEqual(["minimal", "blob"])
    expect(ciCoverage.coverage?.reporter).toEqual(["json", "text-summary"])

    const ciSmoke = buildUnitVitestOptions(fixture, scope, { ci: true, coverage: false })
    expect(ciSmoke.silent).toBe("passed-only")
    expect(ciSmoke.reporters).toEqual(["minimal"])

    const local = buildUnitVitestOptions(fixture, scope, { ci: false, coverage: true })
    expect(local.silent).toBeUndefined()
    expect(local.reporters).toEqual(["default", "blob"])
    expect(local.coverage?.reporter).toEqual(["json", "text"])
    expect(local.fsModuleCache).toBeUndefined()

    const runtime = buildUnitVitestOptions(fixture, scope, {
      ci: true,
      coverage: true,
      coverageProvider: "istanbul",
      fsModuleCache: false,
    })
    expect(runtime.fsModuleCache).toBe(false)
    expect(runtime.coverage?.provider).toBe("istanbul")
  })

  it("prints a one-line summary when writing --receipt in run mode and full JSON for --list", () => {
    const receipt = {
      plan_hash: "abcdef1234567890",
      mode: "native_related",
      discovered_files: 1600,
      selected_files: 12,
      delegated_files: [{ project: "daemon-node", file: "src/daemon/src/cli/daemon-stop.test.ts" }],
      projects: ["web-node", "web-dom"],
      files: [{ project: "web-node", file: "src/web/src/a.test.ts" }],
    }

    const summary = formatReceiptOutput(receipt, { list: false, receiptFile: ".ci/unit-execution.json" })
    expect(summary.trim().split("\n")).toHaveLength(1)
    expect(summary).toContain("12/1600 files")
    expect(summary).toContain("1 delegated")
    expect(summary).toContain("abcdef123456")
    expect(summary).toContain(".ci/unit-execution.json")

    const listed = formatReceiptOutput(receipt, { list: true, receiptFile: ".ci/unit-execution.json" })
    expect(JSON.parse(listed)).toEqual(receipt)

    const withoutReceipt = formatReceiptOutput(receipt, { list: false })
    expect(JSON.parse(withoutReceipt)).toEqual(receipt)

    const shardedSummary = formatReceiptOutput({ ...receipt, shard: { index: 2, total: 5 }, total_selected_files: 1600 }, { list: false, receiptFile: ".ci/unit-execution-shard-2.json" })
    expect(shardedSummary).toContain("shard 2/5 of 1600")
  })

  it("parses --shard flags and partitions specs into a complete disjoint cover spreading daemon-node and isolating workerd runtime", () => {
    expect(parseUnitShard("2/5")).toEqual({ index: 2, total: 5 })
    expect(parseUnitShard(null)).toBeNull()
    expect(() => parseUnitShard("0/4")).toThrow("invalid --shard")
    expect(() => parseUnitShard("5/4")).toThrow("invalid --shard")
    expect(() => parseUnitShard("abc")).toThrow("invalid --shard")

    const specs = [
      ...Array.from({ length: 12 }, (_, i) => spec("web-dom", `src/web/src/c${i}.dom.test.tsx`)),
      ...Array.from({ length: 12 }, (_, i) => spec("web-node", `src/web/src/n${i}.test.ts`)),
      ...Array.from({ length: 8 }, (_, i) => spec("daemon-node", `src/daemon/src/d${i}.test.ts`)),
      ...Array.from({ length: 3 }, (_, i) => spec("web-runtime", `src/web/test-runtime/r${i}.runtime.test.ts`)),
      spec("ws-do-runtime", "src/ws-do/test-runtime/worker.runtime.test.ts"),
      spec("email-worker-runtime", "src/email-worker/test-runtime/worker.runtime.test.ts"),
      spec("ci-scripts", "scripts/ci/runners/changed-scopes.test.ts"),
    ]

    const seen = new Set<string>()
    const daemonShards = new Set<number>()
    const runtimeShards = new Set<number>()
    for (let index = 1; index <= 5; index += 1) {
      const part = partitionUnitSpecifications(specs, { index, total: 5 })
      expect(part.totalSelected).toBe(specs.length)
      for (const item of part.specs) {
        const key = `${item.project.name}:${item.moduleId}`
        expect(seen.has(key)).toBe(false)
        seen.add(key)
        if (item.project.name === "daemon-node") daemonShards.add(index)
        if (item.project.name.endsWith("-runtime")) runtimeShards.add(index)
      }
    }
    expect(seen.size).toBe(specs.length)
    expect(daemonShards.size).toBeGreaterThan(1)
    expect(runtimeShards.size).toBe(1)

    const splitSeen = new Set<string>()
    for (let index = 1; index <= 5; index += 1) {
      const part = partitionUnitSpecifications(specs, { index, total: 6 }, { runtimeSplit: "exclude" })
      expect(part.totalSelected).toBe(specs.length)
      for (const item of part.specs) {
        expect(item.project.name.endsWith("-runtime")).toBe(false)
        const key = `${item.project.name}:${item.moduleId}`
        expect(splitSeen.has(key)).toBe(false)
        splitSeen.add(key)
      }
    }
    const runtimePart = partitionUnitSpecifications(specs, { index: 6, total: 6 }, { runtimeSplit: "only" })
    expect(runtimePart.totalSelected).toBe(specs.length)
    expect(runtimePart.specs).toHaveLength(5)
    for (const item of runtimePart.specs) {
      expect(item.project.name.endsWith("-runtime")).toBe(true)
      const key = `${item.project.name}:${item.moduleId}`
      expect(splitSeen.has(key)).toBe(false)
      splitSeen.add(key)
    }
    expect(splitSeen.size).toBe(specs.length)
    expect(() => partitionUnitSpecifications(specs, { index: 6, total: 6 }, { runtimeSplit: "exclude" })).toThrow("invalid --shard")

    const emptyShard = partitionUnitSpecifications([specs[0]!], { index: 2, total: 2 })
    expect(emptyShard.specs).toEqual([])
    expect(emptyShard.totalSelected).toBe(1)

    const fixture = { ...plan("source.ts"), coverage: { include_roots: ["src/web/src/**"] } }
    const shardedOpts = buildUnitVitestOptions(fixture, { projects: ["web-node"], fullProjects: [], smoke: [] }, {
      ci: true,
      coverage: true,
      shard: { index: 3, total: 5 },
    })
    expect(shardedOpts.outputFile).toEqual({ blob: resolve(".vitest-reports/unit-shard-3.blob") })
  })

  it("isolates pure static AST contract tests from V8 coverage while keeping runner/src tests covered and preserving blob output", () => {
    for (const relPath of NO_COVERAGE_CI_CONTRACT_SPECS) {
      expect(existsSync(resolve(relPath))).toBe(true)
    }
    expect(isNoCoverageCiContractSpec(spec("ci-scripts", "scripts/ci/contracts/exported-type-uniqueness-contract.test.ts"))).toBe(true)
    for (const astSpec of [
      "scripts/ci/contracts/agents-doc-contract.test.ts",
      "scripts/ci/contracts/android-r8-proguard-contract.test.ts",
      "scripts/ci/contracts/canonical-ref-contract.test.ts",
      "scripts/ci/contracts/daemon-vitest-shared-alias-contract.test.ts",
      "scripts/ci/contracts/dev-registry-isolation.test.ts",
      "scripts/ci/contracts/e2e-selector-contract.test.ts",
      "scripts/ci/contracts/eslint-deprecation.test.ts",
      "scripts/ci/contracts/native-oauth-desktop.test.ts",
      "scripts/ci/contracts/native-webview-external-link-contract.test.ts",
      "scripts/ci/contracts/vitest-fake-timers-idb-contract.test.ts",
      "scripts/ci/contracts/vitest-mock-import-order-contract.test.ts",
      "scripts/ci/contracts/web-icon-button-tooltip-contract.test.ts",
      "scripts/ci/contracts/web-sdk-transport-contract.test.ts",
      "scripts/ci/contracts/worker-edge-cache-origin-contract.test.ts",
      "scripts/ci/contracts/worker-github-api-egress-contract.test.ts",
      "scripts/ci/contracts/workers-stream-and-r2-contract.test.ts",
    ]) {
      expect(isNoCoverageCiContractSpec(spec("ci-scripts", astSpec)), astSpec).toBe(true)
    }
    expect(
      isNoCoverageCiContractSpec(spec("ci-scripts", "scripts/ci/contracts/daemon-security-contract.test.ts")),
    ).toBe(false)
    expect(isNoCoverageCiContractSpec(spec("ci-scripts", "scripts/ci/runners/run-unit-tests.test.ts"))).toBe(false)
    expect(isNoCoverageCiContractSpec(spec("ci-scripts", "scripts/ci/contracts/workflow-contract.test.ts"))).toBe(false)
    expect(isNoCoverageCiContractSpec(spec("web-node", "scripts/ci/contracts/exported-type-uniqueness-contract.test.ts"))).toBe(false)

    const fixture = { ...plan("source.ts"), coverage: { include_roots: ["src/web/src/**"] } }
    const blobOnly = buildUnitVitestOptions(fixture, { projects: ["ci-scripts"], fullProjects: [], smoke: [] }, {
      ci: true,
      coverage: false,
      emitBlob: true,
      shard: { index: 1, total: 1 },
    })
    expect(blobOnly.coverage).toBeUndefined()
    expect(blobOnly.reporters).toEqual(["minimal", "blob"])
    expect(blobOnly.outputFile).toEqual({ blob: resolve(".vitest-reports/unit-shard-1.blob") })
    expect(blobOnly.passWithNoTests).toBe(true)
  })

  it("ensures Paraglide messages only when web, blog, storybook, or full projects are in scope", () => {
    const ensure = vi.fn()
    ensureParaglideForScope({ projects: ["daemon-node", "api-node"] }, { ensure })
    expect(ensure).not.toHaveBeenCalled()

    for (const projects of [["web-node"], ["blog-dom"], ["storybook"], undefined]) {
      ensure.mockClear()
      ensureParaglideForScope({ projects }, { ensure })
      expect(ensure).toHaveBeenCalledExactlyOnceWith(resolve("src/web"))
    }
  })
})
