import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"
import {
  buildTypecheckEnv,
  DEFAULT_HEAP_MB,
  parseCliArgs,
  parseShardName,
  runCli,
  runWebTypecheckShard,
  WEB_TYPECHECK_SHARDS,
} from "./run-web-typecheck.mjs"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const TSC_BIN = resolve(REPO_ROOT, "node_modules/typescript/bin/tsc")

describe("run-web-typecheck", () => {
  it("parses valid shard names and --all while rejecting missing, conflicting, or unknown arguments", () => {
    expect(parseCliArgs(["--shard", "app"])).toBe("app")
    expect(parseCliArgs(["--shard=tests-ui"])).toBe("tests-ui")
    expect(parseCliArgs(["--all"])).toBe("all")
    expect(parseShardName("tests-lib")).toBe("tests-lib")
    expect(parseShardName("tests-core")).toBe("tests-core")

    expect(() => parseCliArgs([])).toThrow(/Missing required --shard/)
    expect(() => parseCliArgs(["--all", "--shard", "app"])).toThrow(/Cannot combine --all with --shard/)
    expect(() => parseCliArgs(["--shard", "unknown"])).toThrow(/Invalid --shard/)
    expect(() => parseCliArgs(["--bogus"])).toThrow(/Unknown argument/)
  })

  it("wires src/web/package.json typecheck through --all and keeps every shard tsconfig present", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "src/web/package.json"), "utf8"),
    ) as { scripts?: Record<string, string> }
    expect(pkg.scripts?.typecheck).toBe("node ../../scripts/ci/runners/run-web-typecheck.mjs --all")
    for (const configFile of Object.values(WEB_TYPECHECK_SHARDS)) {
      expect(existsSync(resolve(REPO_ROOT, "src/web", configFile))).toBe(true)
    }
  })

  it("sets --max-old-space-size=6144 in NODE_OPTIONS without clobbering existing flags", () => {
    expect(DEFAULT_HEAP_MB).toBe(6144)
    expect(buildTypecheckEnv({ PATH: "/bin" })).toEqual({
      PATH: "/bin",
      NODE_OPTIONS: "--max-old-space-size=6144",
    })
    expect(buildTypecheckEnv({ NODE_OPTIONS: "--trace-warnings" })).toEqual({
      NODE_OPTIONS: "--trace-warnings --max-old-space-size=6144",
    })
    expect(
      buildTypecheckEnv({ NODE_OPTIONS: "--trace-warnings --max-old-space-size=8192" }),
    ).toEqual({
      NODE_OPTIONS: "--trace-warnings --max-old-space-size=8192",
    })
  })

  it("invokes tsc --noEmit -p <config> in src/web with heap env and propagates outcomes", () => {
    const execute = vi.fn(() => ({ status: 0, signal: null }))
    expect(
      runWebTypecheckShard("tests-ui", {
        execute,
        webDir: "/repo/src/web",
        tscBin: TSC_BIN,
        env: { NODE_OPTIONS: "--trace-warnings" },
      }),
    ).toEqual({ signal: null, status: 0 })
    expect(execute).toHaveBeenCalledWith(
      process.execPath,
      [TSC_BIN, "--noEmit", "-p", "tsconfig.tests-ui.json"],
      {
        cwd: "/repo/src/web",
        stdio: "inherit",
        env: { NODE_OPTIONS: "--trace-warnings --max-old-space-size=6144" },
      },
    )

    const failExec = vi.fn(() => ({ status: 2, signal: null }))
    expect(
      runWebTypecheckShard("app", { execute: failExec, webDir: "/repo/src/web", tscBin: TSC_BIN }),
    ).toEqual({ signal: null, status: 2 })

    const nullStatusExec = vi.fn(() => ({ status: null, signal: null }))
    expect(
      runWebTypecheckShard("tests-lib", {
        execute: nullStatusExec,
        webDir: "/repo/src/web",
        tscBin: TSC_BIN,
      }),
    ).toEqual({ signal: null, status: 1 })

    const sigExec = vi.fn(() => ({ status: null, signal: "SIGKILL" }))
    expect(
      runWebTypecheckShard("tests-core", {
        execute: sigExec,
        webDir: "/repo/src/web",
        tscBin: TSC_BIN,
      }),
    ).toEqual({ signal: "SIGKILL", status: null })

    const spawnErr = new Error("ENOENT spawn")
    const errExec = vi.fn(() => ({ error: spawnErr, status: null, signal: null }))
    expect(() =>
      runWebTypecheckShard("app", { execute: errExec, webDir: "/repo/src/web", tscBin: TSC_BIN }),
    ).toThrow("ENOENT spawn")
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

  it("handles CLI success, --all, non-zero exit, null status, and signal termination cleanly", async () => {
    const logs: string[] = []
    const errs: string[] = []
    const codes: number[] = []
    const deps = (outcome: { signal: string | null; status: number | null }) => ({
      runShard: vi.fn(() => outcome),
      log: (line: string) => {
        logs.push(line)
      },
      writeErr: (text: string) => {
        errs.push(text)
      },
      setExitCode: (code: number) => {
        codes.push(code)
      },
      env: { CI: "true" },
    })

    await runCli(["--shard", "app"], deps({ signal: null, status: 0 }))
    await runCli(["--shard=tests-lib"], deps({ signal: null, status: 2 }))
    await runCli(["--shard", "tests-ui"], deps({ signal: null, status: null }))
    await runCli(["--shard", "tests-core"], deps({ signal: "SIGKILL", status: null }))

    expect(logs).toEqual([
      "Typechecking @alook/web shard app: tsconfig.json",
      "Typechecking @alook/web shard tests-lib: tsconfig.tests-lib.json",
      "Typechecking @alook/web shard tests-ui: tsconfig.tests-ui.json",
      "Typechecking @alook/web shard tests-core: tsconfig.tests-core.json",
    ])
    expect(errs).toEqual(["TypeScript shard tests-core terminated by signal SIGKILL\n"])
    expect(codes).toEqual([0, 2, 1, 1])

    const allShards: string[] = []
    const allEnvs: Array<Record<string, string | undefined> | undefined> = []
    const allCodes: number[] = []
    const slotDir = mkdtempSync(join(tmpdir(), "alook-web-tc-slot-"))
    const localEnv = { ALOOK_LOCAL_GUARD_MEMORY: "0", CUSTOM_TC_FLAG: "1" }
    try {
      await runCli(["--all"], {
        runShard: vi.fn((shard: string, opts?: { env?: Record<string, string | undefined> }) => {
          allShards.push(shard)
          allEnvs.push(opts?.env)
          return { signal: null, status: 0 }
        }),
        log: () => {},
        setExitCode: (code: number) => allCodes.push(code),
        env: localEnv,
        slotDir,
        slots: 1,
      })
    } finally {
      rmSync(slotDir, { recursive: true, force: true })
    }
    expect(allShards).toEqual(Object.keys(WEB_TYPECHECK_SHARDS))
    expect(allEnvs.every((received) => received?.CUSTOM_TC_FLAG === "1")).toBe(true)
    expect(allCodes).toEqual([0])

    const stopShards: string[] = []
    const stopCodes: number[] = []
    await runCli(["--all"], {
      runShard: vi.fn((shard: string) => {
        stopShards.push(shard)
        return shard === "tests-ui" ? { signal: null, status: 2 } : { signal: null, status: 0 }
      }),
      log: () => {},
      setExitCode: (code: number) => stopCodes.push(code),
      env: { CI: "true" },
    })
    expect(stopShards).toEqual(["app", "tests-ui"])
    expect(stopCodes).toEqual([2])

    await expect(runCli()).rejects.toThrow(/Missing required --shard|Unknown argument/)

    const prevExitCode = process.exitCode
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {})
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    try {
      await runCli(["--shard", "app"], {
        runShard: vi.fn(() => ({ signal: null, status: 0 })),
        env: { CI: "true" },
      })
      expect(process.exitCode).toBe(0)
      await runCli(["--shard", "tests-core"], {
        runShard: vi.fn(() => ({ signal: "SIGTERM", status: null })),
        env: { CI: "true" },
      })
      expect(process.exitCode).toBe(1)
      expect(errSpy).toHaveBeenCalledWith("TypeScript shard tests-core terminated by signal SIGTERM\n")
      expect(logSpy).toHaveBeenCalledTimes(2)
    } finally {
      process.exitCode = prevExitCode
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})
