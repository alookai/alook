import path from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  UI_PERF_MAX_WARNINGS,
  buildUiPerfCheckArgs,
  runUiPerfCheckProcess,
} from "./run-ui-perf-ci"

function mockSpawn(result: { status: number | null; error?: Error }) {
  return vi.fn(() => result)
}

describe("run-ui-perf-ci", () => {
  const repoRoot = "/tmp/alook-repo"
  const webUrl = "http://localhost:3000"
  const outDir = "/tmp/alook-repo/.ci/ui-perf-check"
  const expectedArgv = [
    path.resolve(repoRoot, "scripts/ui-perf-check/run.mjs"),
    "--runtime",
    "--require-complete",
    "--max-warnings",
    "0",
    "--web-url",
    webUrl,
    "--out-dir",
    outDir,
  ]

  it("wires --max-warnings 0 into the ui-perf-check argv by default", () => {
    expect(UI_PERF_MAX_WARNINGS).toBe(0)
    expect(buildUiPerfCheckArgs({ repoRoot, webUrl, outDir })).toEqual(expectedArgv)
  })

  it("spawns node with exact argv, cwd, stdio, and env and returns exit status", () => {
    const fakeEnv = { ...process.env, UI_PERF_TEST: "1" }
    const spawn = mockSpawn({ status: 0 })

    expect(runUiPerfCheckProcess({ repoRoot, webUrl, outDir, env: fakeEnv, spawn })).toBe(0)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn).toHaveBeenCalledWith(process.execPath, expectedArgv, {
      cwd: repoRoot,
      stdio: "inherit",
      env: fakeEnv,
    })
  })

  it("propagates non-zero exit status, defaults null status to 1, and rethrows spawn errors", () => {
    expect(runUiPerfCheckProcess({ repoRoot, webUrl, outDir, spawn: mockSpawn({ status: 2 }) })).toBe(2)
    expect(runUiPerfCheckProcess({ repoRoot, webUrl, outDir, spawn: mockSpawn({ status: null }) })).toBe(1)
    expect(() =>
      runUiPerfCheckProcess({
        repoRoot,
        webUrl,
        outDir,
        spawn: mockSpawn({ status: null, error: new Error("ENOENT") }),
      }),
    ).toThrow("ENOENT")
  })
})
