import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { buildExecutionPlan, stablePlanJson } from "./changed-scopes.mjs"
import { resolvePlaywrightVersion } from "./e2e-shards.mjs"
import {
  createShardManifest,
  expectedMatrix,
  fetchExecutedShards,
  resolveExecutedShards,
  runCli,
  runCliEntry,
  verifyArtifactClosure,
  verifyMergedReport,
} from "./e2e-shard-artifacts.mjs"

const key = (file: string) => JSON.stringify([file, "chromium", "case"])
const row = (file: string, shard: number, total: number) => ({ shard, total, specs: ["src/test/e2e-ui/" + file], case_keys: [key(file)] })
const reportSuite = (file: string, title = "case") => ({ file, specs: [{ title, tests: [{ projectName: "chromium" }] }] })
const reportFor = (...files: string[]) => ({ errors: [], suites: files.map(file => reportSuite(file)) })

const matrix = {
  include: [
    row("a.spec.ts", 1, 2),
    row("b.spec.ts", 2, 2),
  ],
}

const singleShardMatrix = {
  include: [
    row("a.spec.ts", 1, 1),
  ],
}

const roots: string[] = []
afterEach(() => {
  vi.unstubAllGlobals()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function artifactRoot(attempts = [1, 2]) {
  const root = mkdtempSync(join(tmpdir(), "alook-shard-artifacts-"))
  roots.push(root)
  for (let shard = 1; shard <= 2; shard += 1) {
    const artifact = join(root, `blob-report-run-1-${shard}`)
    mkdirSync(join(artifact, "blob-report"), { recursive: true })
    mkdirSync(join(artifact, "e2e-shard-manifest"), { recursive: true })
    writeFileSync(join(artifact, "blob-report", `report-${shard}.zip`), `zip-${shard}`)
    writeFileSync(join(artifact, "e2e-shard-manifest", "shard-manifest.json"), JSON.stringify(
      createShardManifest({
        runId: "run-1",
        attempt: attempts[shard - 1],
        sha: "abc123",
        shard,
        total: 2,
        specs: matrix.include[shard - 1]!.specs,
        caseKeys: matrix.include[shard - 1]!.case_keys,
      }),
    ))
  }
  return root
}

function flatArtifactRoot() {
  const root = mkdtempSync(join(tmpdir(), "alook-flat-shard-artifact-"))
  roots.push(root)
  mkdirSync(join(root, "blob-report"), { recursive: true })
  mkdirSync(join(root, "e2e-shard-manifest"), { recursive: true })
  writeFileSync(join(root, "blob-report", "report-1.zip"), "zip-1")
  writeFileSync(join(root, "e2e-shard-manifest", "shard-manifest.json"), JSON.stringify(
    createShardManifest({
      runId: "run-1",
      attempt: 1,
      sha: "abc123",
      shard: 1,
      total: 1,
      specs: singleShardMatrix.include[0]!.specs,
      caseKeys: singleShardMatrix.include[0]!.case_keys,
    }),
  ))
  return root
}

describe("expectedMatrix", () => {
  it.each([
    ["missing include", {}],
    ["empty include", { include: [] }],
  ])("rejects a matrix with %s", (_, value) => {
    expect(() => expectedMatrix(value)).toThrow("non-empty include array")
  })

  it("rejects a shard without specs", () => {
    expect(() => expectedMatrix({ include: [
      { shard: 1, total: 1, specs: [] },
    ] })).toThrow("matrix shard 1 must contain specs")
  })

  it("rejects duplicate cross-shard assignment", () => {
    expect(() => expectedMatrix({ include: [
      row("a.spec.ts", 1, 2),
      row("a.spec.ts", 2, 2),
    ] })).toThrow("assigned to shards")
  })
})

describe("resolveExecutedShards", () => {
  const jobs = [
    { name: "UI Playwright E2E (1/2)", started_at: "2026-08-25T17:02:50Z" },
    { name: "UI Playwright E2E (2/2)", started_at: "2026-08-25T17:13:26Z" },
    { name: "Merge Playwright Reports", started_at: "2026-08-25T17:19:19Z" },
  ]

  it("excludes carry-forward jobs older than run_started_at", () => {
    expect([...resolveExecutedShards({
      jobs,
      runStartedAt: "2026-08-25T17:13:19Z",
      expectedTotal: 2,
    })]).toEqual([2])
  })

  it("accepts a merge-only rerun with a complete carry-forward roster", () => {
    expect(resolveExecutedShards({
      jobs,
      runStartedAt: "2026-08-25T17:20:00Z",
      expectedTotal: 2,
    })).toEqual(new Set())
  })

  it("rejects an incomplete attempt job roster", () => {
    expect(() => resolveExecutedShards({
      jobs: [jobs[0]],
      runStartedAt: "2026-08-25T17:20:00Z",
      expectedTotal: 2,
    })).toThrow("attempt job roster is missing UI Playwright shards: 2")
  })

  it("rejects a shard outside the declared matrix range", () => {
    expect(() => resolveExecutedShards({
      jobs: [{ name: "UI Playwright E2E (3/2)", started_at: "2026-08-25T17:13:26Z" }],
      runStartedAt: "2026-08-25T17:13:19Z",
      expectedTotal: 2,
    })).toThrow("out-of-range shard")
  })

  it("fetches the run and paged attempt jobs with actions-read API semantics", async () => {
    const urls: string[] = []
    const fetchImpl = async (url: string) => {
      urls.push(url)
      return {
        ok: true,
        json: async () => url.includes("/jobs?")
          ? { jobs }
          : { run_attempt: 2, run_started_at: "2026-08-25T17:13:19Z" },
      } as Response
    }
    await expect(fetchExecutedShards({
      repository: "alookai/alook",
      runId: "run-1",
      attempt: 2,
      expectedTotal: 2,
      token: "redacted",
      fetchImpl,
      apiUrl: "https://example.invalid",
    })).resolves.toEqual(new Set([2]))
    expect(urls).toHaveLength(2)
    expect(urls[1]).toContain("/attempts/2/jobs?per_page=30&page=1")
  })

  it("paginates across multiple pages at per_page=30", async () => {
    const urls: string[] = []
    const page1Jobs = Array.from({ length: 30 }, (_, index) => ({
      name: index === 0 ? "UI Playwright E2E (1/2)" : `Other Job ${index}`,
      started_at: "2026-08-25T17:02:50Z",
    }))
    const page2Jobs = [
      { name: "UI Playwright E2E (2/2)", started_at: "2026-08-25T17:13:26Z" },
      { name: "Merge Playwright Reports", started_at: "2026-08-25T17:19:19Z" },
    ]
    const fetchImpl = async (url: string) => {
      urls.push(url)
      return {
        ok: true,
        json: async () => url.includes("page=1")
          ? { jobs: page1Jobs }
          : url.includes("page=2")
            ? { jobs: page2Jobs }
            : { run_attempt: 2, run_started_at: "2026-08-25T17:13:19Z" },
      } as Response
    }
    await expect(fetchExecutedShards({
      repository: "alookai/alook",
      runId: "run-1",
      attempt: 2,
      expectedTotal: 2,
      token: "redacted",
      fetchImpl,
      apiUrl: "https://example.invalid",
    })).resolves.toEqual(new Set([2]))
    expect(urls).toEqual([
      "https://example.invalid/repos/alookai/alook/actions/runs/run-1",
      "https://example.invalid/repos/alookai/alook/actions/runs/run-1/attempts/2/jobs?per_page=30&page=1",
      "https://example.invalid/repos/alookai/alook/actions/runs/run-1/attempts/2/jobs?per_page=30&page=2",
    ])
  })

  it("retries transient 504, 429, and network errors with backoff and fails fast on 403", async () => {
    const delays: number[] = []
    let jobsCalls = 0
    const fetchImpl = vi.fn(async (url: string) => {
      if (!url.includes("/jobs?")) {
        return {
          ok: true,
          json: async () => ({ run_attempt: 2, run_started_at: "2026-08-25T17:13:19Z" }),
        } as Response
      }
      jobsCalls += 1
      if (jobsCalls === 1) return { ok: false, status: 504 } as Response
      if (jobsCalls === 2) throw new TypeError("terminated")
      if (jobsCalls === 3) return { ok: false, status: 429 } as Response
      return { ok: true, json: async () => ({ jobs }) } as Response
    })

    await expect(fetchExecutedShards({
      repository: "alookai/alook",
      runId: "run-1",
      attempt: 2,
      expectedTotal: 2,
      token: "redacted",
      fetchImpl,
      apiUrl: "https://example.invalid",
      retryDelayMs: 100,
      sleep: async (ms: number) => { delays.push(ms) },
    })).resolves.toEqual(new Set([2]))
    expect(jobsCalls).toBe(4)
    expect(delays).toEqual([100, 200, 300])

    const forbiddenFetch = vi.fn(async () => ({ ok: false, status: 403 } as Response))
    const forbiddenDelays: number[] = []
    await expect(fetchExecutedShards({
      repository: "alookai/alook",
      runId: "run-1",
      attempt: 2,
      expectedTotal: 2,
      token: "redacted",
      fetchImpl: forbiddenFetch,
      apiUrl: "https://example.invalid",
      retryDelayMs: 100,
      sleep: async (ms: number) => { forbiddenDelays.push(ms) },
    })).rejects.toThrow("GitHub API 403")
    expect(forbiddenFetch).toHaveBeenCalledTimes(1)
    expect(forbiddenDelays).toEqual([])
  })

  it("throws after exhausting max retry attempts on persistent 504", async () => {
    const delays: number[] = []
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 504 } as Response))
    await expect(fetchExecutedShards({
      repository: "alookai/alook",
      runId: "run-1",
      attempt: 2,
      expectedTotal: 2,
      token: "redacted",
      fetchImpl,
      apiUrl: "https://example.invalid",
      maxAttempts: 3,
      retryDelayMs: 50,
      sleep: async (ms: number) => { delays.push(ms) },
    })).rejects.toThrow("GitHub API 504")
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(delays).toEqual([50, 100])
  })

  it("uses the default fetch and API URL while rejecting an attempt mismatch", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ run_attempt: 1, run_started_at: "2026-08-25T17:13:19Z" }),
    } as Response))
    vi.stubGlobal("fetch", fetchImpl)

    await expect(fetchExecutedShards({
      repository: "alookai/alook",
      runId: "run-1",
      attempt: 2,
      expectedTotal: 2,
      token: "redacted",
    })).rejects.toThrow("GitHub run attempt 1 does not match 2")
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.github.com/repos/alookai/alook/actions/runs/run-1")
  })
})

describe("verifyArtifactClosure", () => {
  it("accepts the flat download layout for exactly one expected shard", () => {
    const root = flatArtifactRoot()
    const output = join(root, "..", `${root.split("/").at(-1)}-merged`)
    roots.push(output)

    const result = verifyArtifactClosure({
      root,
      output,
      matrix: singleShardMatrix,
      runId: "run-1",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1]),
    })

    expect(result.expectedSpecs).toEqual(["a.spec.ts"])
    expect(readFileSync(join(output, "shard-1-report-1.zip"), "utf8")).toBe("zip-1")
  })

  it("rejects flat multi-shard, mixed, and incomplete layouts", () => {
    const multiShard = flatArtifactRoot()
    expect(() => verifyArtifactClosure({
      root: multiShard,
      output: join(multiShard, "merged"),
      matrix,
      runId: "run-1",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1, 2]),
    })).toThrow("exactly match matrix shards")

    const mixed = flatArtifactRoot()
    mkdirSync(join(mixed, "blob-report-run-1-1"))
    expect(() => verifyArtifactClosure({
      root: mixed,
      output: join(mixed, "merged"),
      matrix: singleShardMatrix,
      runId: "run-1",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1]),
    })).toThrow("exactly match matrix shards")

    const incomplete = flatArtifactRoot()
    rmSync(join(incomplete, "e2e-shard-manifest"), { recursive: true })
    expect(() => verifyArtifactClosure({
      root: incomplete,
      output: join(incomplete, "merged"),
      matrix: singleShardMatrix,
      runId: "run-1",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1]),
    })).toThrow("exactly match matrix shards")
  })

  it("accepts all previous-attempt artifacts for a merge-only rerun", () => {
    const root = artifactRoot([1, 1])
    const output = join(root, "..", `${root.split("/").at(-1)}-merged`)
    roots.push(output)
    const result = verifyArtifactClosure({
      root,
      output,
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set(),
    })
    expect(result.manifests.map((manifest) => manifest.attempt)).toEqual([1, 1])
    expect(readFileSync(join(output, "shard-1-report-1.zip"), "utf8")).toBe("zip-1")
    expect(readFileSync(join(output, "shard-2-report-2.zip"), "utf8")).toBe("zip-2")
  })

  it("accepts an older unexecuted shard and a fresh executed shard", () => {
    const root = artifactRoot([1, 2])
    const output = join(root, "..", `${root.split("/").at(-1)}-merged`)
    roots.push(output)
    const result = verifyArtifactClosure({
      root,
      output,
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set([2]),
    })
    expect(result.expectedSpecs).toEqual(["a.spec.ts", "b.spec.ts"])
    expect(readFileSync(join(output, "shard-2-report-2.zip"), "utf8")).toBe("zip-2")
  })

  it("fails when an executed shard still has the previous attempt manifest", () => {
    const root = artifactRoot([1, 1])
    expect(() => verifyArtifactClosure({
      root,
      output: join(root, "merged"),
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set([2]),
    })).toThrow("shard 2 executed in attempt 2 but artifact is stale from attempt 1")
  })

  it.each([
    ["wrong run ID", (manifest: any) => { manifest.runId = "wrong" }, "run ID mismatch"],
    ["wrong SHA", (manifest: any) => { manifest.sha = "wrong" }, "SHA mismatch"],
    ["wrong cases", (manifest: any) => { manifest.caseKeys = [] }, "cases mismatch"],
    ["wrong identity", (manifest: any) => { manifest.shard = 99 }, "manifest identity mismatch"],
    ["wrong specs", (manifest: any) => { manifest.specs = ["unexpected.spec.ts"] }, "specs mismatch"],
  ])("rejects %s", (_, mutate, message) => {
    const root = artifactRoot([2, 2])
    const path = join(root, "blob-report-run-1-2", "e2e-shard-manifest", "shard-manifest.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    mutate(manifest)
    writeFileSync(path, JSON.stringify(manifest))
    expect(() => verifyArtifactClosure({
      root,
      output: join(root, "merged"),
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set([1, 2]),
    })).toThrow(message)
  })

  it("rejects a missing shard directory", () => {
    const root = artifactRoot([2, 2])
    rmSync(join(root, "blob-report-run-1-1"), { recursive: true })
    expect(() => verifyArtifactClosure({
      root,
      output: join(root, "merged"),
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set([1, 2]),
    })).toThrow("exactly match matrix shards")
  })

  it("rejects an unexpected shard directory", () => {
    const root = artifactRoot([2, 2])
    mkdirSync(join(root, "blob-report-run-1-3"))
    expect(() => verifyArtifactClosure({
      root,
      output: join(root, "merged"),
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set([1, 2]),
    })).toThrow("exactly match matrix shards")
  })

  it.each([
    ["missing manifest", (artifact: string) => {
      rmSync(join(artifact, "e2e-shard-manifest", "shard-manifest.json"))
    }, "exactly one manifest"],
    ["empty blob", (artifact: string) => {
      writeFileSync(join(artifact, "blob-report", "report-1.zip"), "")
    }, "blob zip is empty"],
    ["multiple blobs", (artifact: string) => {
      writeFileSync(join(artifact, "blob-report", "extra.zip"), "extra")
    }, "exactly one blob zip"],
  ])("rejects an artifact with a %s", (_, mutate, message) => {
    const root = artifactRoot([2, 2])
    mutate(join(root, "blob-report-run-1-1"))
    expect(() => verifyArtifactClosure({
      root,
      output: join(root, "merged"),
      matrix,
      runId: "run-1",
      attempt: 2,
      sha: "abc123",
      executedShards: new Set([1, 2]),
    })).toThrow(message)
  })

  it("verifies multi-stack shard artifacts with exact stackCount zip closure and rejects missing/tampered stack counts or invalid stacks", () => {
    const multiMatrix = {
      include: [
        {
          shard: 1,
          total: 1,
          specs: ["src/test/e2e-ui/a.spec.ts", "src/test/e2e-ui/b.spec.ts"],
          case_keys: [key("a.spec.ts"), key("b.spec.ts")],
          stacks: [
            { index: 0, port_offset: 0, specs: ["src/test/e2e-ui/a.spec.ts"], case_keys: [key("a.spec.ts")] },
            { index: 1, port_offset: 100, specs: ["src/test/e2e-ui/b.spec.ts"], case_keys: [key("b.spec.ts")] },
          ],
        },
      ],
    }
    expect(() => expectedMatrix({
      include: [{
        ...multiMatrix.include[0]!,
        stacks: [
          { index: 0, port_offset: 0, specs: ["src/test/e2e-ui/a.spec.ts"] },
          { index: 1, port_offset: 0, specs: ["src/test/e2e-ui/b.spec.ts"] },
        ],
      }],
    })).toThrow("duplicate stack port_offset")
    expect(() => expectedMatrix({
      include: [{
        ...multiMatrix.include[0]!,
        stacks: [{ index: 0, port_offset: 0, specs: ["src/test/e2e-ui/a.spec.ts"] }],
      }],
    })).toThrow("stack specs mismatch")
    const root = mkdtempSync(join(tmpdir(), "alook-multi-stack-artifacts-"))
    roots.push(root)
    const artifact = join(root, "blob-report-run-9-1")
    mkdirSync(join(artifact, "blob-report", "stack-0"), { recursive: true })
    mkdirSync(join(artifact, "blob-report", "stack-1"), { recursive: true })
    mkdirSync(join(artifact, "e2e-shard-manifest"), { recursive: true })
    writeFileSync(join(artifact, "blob-report", "stack-0", "report-stack-0.zip"), "zip-stack-0")
    writeFileSync(join(artifact, "blob-report", "stack-1", "report-stack-1.zip"), "zip-stack-1")
    writeFileSync(join(artifact, "e2e-shard-manifest", "shard-manifest.json"), JSON.stringify(
      createShardManifest({
        runId: "run-9",
        attempt: 1,
        sha: "abc123",
        shard: 1,
        total: 1,
        specs: multiMatrix.include[0]!.specs,
        caseKeys: multiMatrix.include[0]!.case_keys,
        stackCount: 2,
      }),
    ))

    const outputRoot = mkdtempSync(join(tmpdir(), "alook-shard-multi-out-"))
    roots.push(outputRoot)
    const output = join(outputRoot, "verified")
    const result = verifyArtifactClosure({
      root,
      output,
      matrix: multiMatrix,
      runId: "run-9",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1]),
    })
    expect(result.expectedSpecs).toEqual(["a.spec.ts", "b.spec.ts"])
    expect(readFileSync(join(output, "shard-1-stack-1-report-stack-0.zip"), "utf8")).toBe("zip-stack-0")
    expect(readFileSync(join(output, "shard-1-stack-2-report-stack-1.zip"), "utf8")).toBe("zip-stack-1")

    writeFileSync(join(artifact, "e2e-shard-manifest", "shard-manifest.json"), JSON.stringify(
      createShardManifest({
        runId: "run-9",
        attempt: 1,
        sha: "abc123",
        shard: 1,
        total: 1,
        specs: multiMatrix.include[0]!.specs,
        caseKeys: multiMatrix.include[0]!.case_keys,
        stackCount: 1,
      }),
    ))
    expect(() => verifyArtifactClosure({
      root,
      output,
      matrix: multiMatrix,
      runId: "run-9",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1]),
    })).toThrow("stackCount mismatch")

    writeFileSync(join(artifact, "e2e-shard-manifest", "shard-manifest.json"), JSON.stringify(
      createShardManifest({
        runId: "run-9",
        attempt: 1,
        sha: "abc123",
        shard: 1,
        total: 1,
        specs: multiMatrix.include[0]!.specs,
        caseKeys: multiMatrix.include[0]!.case_keys,
        stackCount: 2,
      }),
    ))
    rmSync(join(artifact, "blob-report", "stack-1", "report-stack-1.zip"))
    expect(() => verifyArtifactClosure({
      root,
      output,
      matrix: multiMatrix,
      runId: "run-9",
      attempt: 1,
      sha: "abc123",
      executedShards: new Set([1]),
    })).toThrow("shard 1 must contain exactly 2 blob zips (found 1)")
  })
})

describe("runCli", () => {
  it("writes a normalized shard manifest", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-shard-cli-"))
    roots.push(root)
    const output = join(root, "nested", "shard-manifest.json")

    await runCli([
      "write-manifest",
      "--run-id", "run-2",
      "--attempt", "2",
      "--sha", "def456",
      "--shard", "1",
      "--total", "2",
      "--output", output,
    ], {
      E2E_SPECS: JSON.stringify(["src/test/e2e-ui/a.spec.ts"]),
      E2E_CASE_KEYS: JSON.stringify([key("a.spec.ts")]),
    })

    const contents = readFileSync(output, "utf8")
    expect(contents.endsWith("\n")).toBe(true)
    expect(JSON.parse(contents)).toEqual({
      version: 3,
      runId: "run-2",
      attempt: 2,
      sha: "def456",
      shard: 1,
      total: 2,
      specs: ["a.spec.ts"],
      caseKeys: [key("a.spec.ts")],
    })
  })

  it("rejects an invalid CLI argument pair", async () => {
    await expect(runCli(["write-manifest", "--run-id"], {})).rejects.toThrow(
      "invalid CLI argument --run-id",
    )
  })

  it("verifies artifacts through the default GitHub fetch path", async () => {
    const root = artifactRoot([2, 2])
    const output = join(root, "merged")
    const fetchImpl = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes("/jobs?")
        ? { jobs: [
            { name: "UI Playwright E2E (1/2)", started_at: "2026-08-25T17:13:20Z" },
            { name: "UI Playwright E2E (2/2)", started_at: "2026-08-25T17:13:21Z" },
          ] }
        : { run_attempt: 2, run_started_at: "2026-08-25T17:13:19Z" },
    } as Response))
    vi.stubGlobal("fetch", fetchImpl)

    await runCli([
      "verify-artifacts",
      "--root", root,
      "--output", output,
      "--run-id", "run-1",
      "--attempt", "2",
      "--sha", "abc123",
    ], {
      E2E_MATRIX: JSON.stringify(matrix),
      GITHUB_REPOSITORY: "alookai/alook",
      GITHUB_TOKEN: "redacted",
    })

    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/alookai/alook/actions/runs/run-1",
      "https://api.github.com/repos/alookai/alook/actions/runs/run-1/attempts/2/jobs?per_page=30&page=1",
    ])
    expect(readFileSync(join(output, "shard-1-report-1.zip"), "utf8")).toBe("zip-1")
    expect(readFileSync(join(output, "shard-2-report-2.zip"), "utf8")).toBe("zip-2")
  })

  it("requires the matrix for artifact verification", async () => {
    await expect(runCli(["verify-artifacts"], {})).rejects.toThrow("E2E_MATRIX is required")
  })

  it("verifies an exact merged report", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-shard-cli-"))
    roots.push(root)
    const report = join(root, "report.json")
    writeFileSync(report, JSON.stringify(reportFor("src/test/e2e-ui/a.spec.ts", "b.spec.ts")))

    await expect(runCli([
      "verify-merged",
      "--report", report,
    ], {
      E2E_MATRIX: JSON.stringify(matrix),
    })).resolves.toBeUndefined()
  })

  it("requires the matrix for merged report verification", async () => {
    await expect(runCli(["verify-merged"], {})).rejects.toThrow("E2E_MATRIX is required")
  })

  it("loads e2e_matrix from a validated --plan file without E2E_MATRIX env", async () => {
    const root = mkdtempSync(join(tmpdir(), "alook-shard-plan-"))
    roots.push(root)
    const specFile = "auth.spec.ts"
    const caseKey = key(specFile)
    const nativeUi = {
      version: 2,
      selection: ["all"],
      files: [specFile],
      cases: [{ key: caseKey, file: specFile, project: "chromium", title: "case" }],
      weights: { [specFile]: 1 },
      shards: [{ current: 1, total: 1, files: [specFile], cases: [caseKey], weight: 1 }],
      playwright_version: resolvePlaywrightVersion(),
    }
    const plan = buildExecutionPlan(
      [{ status: "M", path: "src/web/src/components/community/shell/rail/server-rail.tsx" }],
      { baseSha: "a".repeat(40), headSha: "b".repeat(40), nativeUi },
    )
    const planFile = join(root, "execution-plan.json")
    writeFileSync(planFile, stablePlanJson(plan))
    const report = join(root, "report.json")
    writeFileSync(report, JSON.stringify(reportFor(specFile)))

    await expect(runCli([
      "verify-merged",
      "--plan", planFile,
      "--report", report,
    ], {
      CI_PLAN_HASH: "0".repeat(64),
    })).rejects.toThrow("envelope hash mismatch")

    await expect(runCli([
      "verify-merged",
      "--plan", planFile,
      "--report", report,
    ], {
      CI_PLAN_HASH: plan.plan_hash,
    })).resolves.toBeUndefined()
  })

  it("rejects an unknown command", async () => {
    await expect(runCli(["unknown"], {})).rejects.toThrow("unknown command unknown")
  })
})

describe("runCliEntry", () => {
  it("has no side effects for a non-direct import", () => {
    const stderr = { write: vi.fn() }
    const setExitCode = vi.fn()

    expect(runCliEntry({
      direct: false,
      argv: ["unknown"],
      env: {},
      stderr,
      setExitCode,
    })).toBeUndefined()
    expect(stderr.write).not.toHaveBeenCalled()
    expect(setExitCode).not.toHaveBeenCalled()
  })

  it("returns and catches the direct CLI promise", async () => {
    const stderr = { write: vi.fn() }
    const setExitCode = vi.fn()
    const result = runCliEntry({
      direct: true,
      argv: ["unknown"],
      env: {},
      stderr,
      setExitCode,
    })

    expect(result).toBeInstanceOf(Promise)
    await result
    expect(stderr.write).toHaveBeenCalledOnce()
    expect(stderr.write.mock.calls[0]![0]).toContain("unknown command unknown")
    expect(setExitCode).toHaveBeenCalledWith(1)
  })

  it("sets the process exit code through the production default", async () => {
    const previousExitCode = process.exitCode
    const stderr = { write: vi.fn() }
    try {
      await runCliEntry({
        direct: true,
        argv: ["unknown"],
        env: {},
        stderr,
      })
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = previousExitCode
    }
  })
})

describe("verifyMergedReport", () => {
  it("accepts exact native file and case identities", () => {
    expect(verifyMergedReport({ matrix, report: reportFor("a.spec.ts", "src/test/e2e-ui/b.spec.ts") })).toEqual(["a.spec.ts", "b.spec.ts"])
  })

  it.each([
    ["missing", ["a.spec.ts"]],
    ["unexpected", ["a.spec.ts", "b.spec.ts", "c.spec.ts"]],
  ])("rejects an exact-set %s report", (_, files) => {
    expect(() => verifyMergedReport({ matrix, report: reportFor(...files) })).toThrow("spec set mismatch")
  })

  it("rejects missing or duplicate cases even when files match", () => {
    expect(() => verifyMergedReport({ matrix, report: { errors: [], suites: [reportSuite("a.spec.ts"), reportSuite("b.spec.ts", "wrong")] } })).toThrow("case set mismatch")
    expect(() => verifyMergedReport({ matrix, report: reportFor("a.spec.ts", "a.spec.ts", "b.spec.ts") })).toThrow("duplicate native")
  })
})
