import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  parseCliArgs,
  parseShardName,
  runWebTypecheckShard,
  WEB_TYPECHECK_SHARDS,
} from "./run-web-typecheck.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const TSC_BIN = resolve(REPO_ROOT, "node_modules/typescript/bin/tsc")

function extractWebTypecheckConfigs(): string[] {
  const pkg = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "src/web/package.json"), "utf8"),
  ) as { scripts?: Record<string, string> }
  const script = pkg.scripts?.typecheck ?? ""
  return script
    .split("&&")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      const match = segment.match(/(?:^|\s)(?:-p|--project)(?:\s+|=)(\S+)/)
      return match ? match[1]! : "tsconfig.json"
    })
}

describe("run-web-typecheck", () => {
  it("parses valid shard names and rejects missing or unknown arguments", () => {
    expect(parseCliArgs(["--shard", "app"])).toBe("app")
    expect(parseCliArgs(["--shard=tests-ui"])).toBe("tests-ui")
    expect(parseShardName("tests-lib")).toBe("tests-lib")
    expect(parseShardName("tests-core")).toBe("tests-core")

    expect(() => parseCliArgs([])).toThrow(/Missing required --shard/)
    expect(() => parseCliArgs(["--shard", "unknown"])).toThrow(/Invalid --shard/)
    expect(() => parseCliArgs(["--bogus"])).toThrow(/Unknown argument/)
  })

  it("matches every tsconfig chained in src/web/package.json typecheck 1:1", () => {
    expect(Object.values(WEB_TYPECHECK_SHARDS)).toEqual(extractWebTypecheckConfigs())
  })

  it("invokes tsc --noEmit -p <config> in src/web and propagates status or signal", () => {
    const execute = vi.fn(() => ({ status: 0, signal: null }))
    expect(
      runWebTypecheckShard("tests-ui", { execute, webDir: "/repo/src/web", tscBin: TSC_BIN }),
    ).toEqual({ signal: null, status: 0 })
    expect(execute).toHaveBeenCalledWith(
      process.execPath,
      [TSC_BIN, "--noEmit", "-p", "tsconfig.tests-ui.json"],
      { cwd: "/repo/src/web", stdio: "inherit" },
    )

    const failExec = vi.fn(() => ({ status: 2, signal: null }))
    expect(
      runWebTypecheckShard("app", { execute: failExec, webDir: "/repo/src/web", tscBin: TSC_BIN }),
    ).toEqual({ signal: null, status: 2 })

    const sigExec = vi.fn(() => ({ status: null, signal: "SIGKILL" }))
    expect(
      runWebTypecheckShard("tests-core", {
        execute: sigExec,
        webDir: "/repo/src/web",
        tscBin: TSC_BIN,
      }),
    ).toEqual({ signal: "SIGKILL", status: null })
  })

  it("fails closed when the TypeScript binary does not exist", () => {
    expect(() =>
      runWebTypecheckShard("app", {
        execute: vi.fn(),
        webDir: "/repo/src/web",
        tscBin: "/nonexistent/typescript/bin/tsc",
      }),
    ).toThrow(/Missing TypeScript compiler binary/)
  })
})
