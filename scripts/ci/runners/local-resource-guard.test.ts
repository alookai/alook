import { execFileSync, spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { constants, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it, vi } from "vitest"
import {
  countBusySlots,
  isLocalGuardActive,
  isMainEntry,
  isMemoryUnderPressure,
  localEslintConcurrency,
  lowerLocalPriority,
  probeLocalMemoryPressure,
  resolveLocalCheckSlots,
  resolveLocalSlotDir,
  runEslintCli,
  runGuardCli,
  runMain,
  withLocalCheckSlot,
} from "./local-resource-guard.mjs"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import { runCli as runTurboCli, shouldGuardTurboArgs, withLocalTurboConcurrency } from "./run-turbo.mjs"

const GIB = 1024 ** 3
const MIB = 1024 ** 2

const GUARD_URL = pathToFileURL(resolve(import.meta.dirname, "local-resource-guard.mjs")).href

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function spawnGuardWorker(script: string, env: Record<string, string | undefined> = {}) {
  const childEnv = Object.fromEntries(
    Object.entries({
      ...process.env,
      CI: undefined,
      ALOOK_LOCAL_CHECK_SLOT_HELD: undefined,
      ALOOK_LOCAL_GUARD_MEMORY: "0",
      ...env,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
  child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((res) => {
    child.once("close", (code, signal) => res({ code, signal, stdout, stderr }))
  })
  return { child, done }
}

function slotWorkerScript(slotDir: string, enteredPath: string, opts: { waitPath?: string; label: string; slots: number; holdMs?: number }) {
  const body = opts.waitPath
    ? `while (!existsSync(${JSON.stringify(opts.waitPath)})) await new Promise((r) => setTimeout(r, 20));`
    : opts.holdMs ? `await new Promise((r) => setTimeout(r, ${opts.holdMs}));` : ""
  return `
    import { existsSync, writeFileSync } from "node:fs";
    import { withLocalCheckSlot } from ${JSON.stringify(GUARD_URL)};
    await withLocalCheckSlot(async () => {
      writeFileSync(${JSON.stringify(enteredPath)}, String(Date.now()));
      ${body}
    }, { slotDir: ${JSON.stringify(slotDir)}, label: ${JSON.stringify(opts.label)}, slots: ${opts.slots}, pollMs: 25, warnAfterMs: 60 });
  `
}

function waitForFile(filePath: string, timeoutMs = 5_000) {
  return new Promise<void>((res, rej) => {
    const start = Date.now()
    const timer = setInterval(() => {
      if (existsSync(filePath)) { clearInterval(timer); res() }
      else if (Date.now() - start > timeoutMs) { clearInterval(timer); rej(new Error(`Timed out waiting for ${filePath}`)) }
    }, 15)
  })
}

function deadPid(): Promise<number> {
  return new Promise((res, rej) => {
    const probe = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" })
    probe.once("error", rej)
    probe.once("close", () => res(probe.pid!))
  })
}

describe("local-resource-guard", () => {
  it("disables guard in CI and when ALOOK_LOCAL_CHECK_SLOTS=0, bypassing busy slots", async () => {
    expect(isLocalGuardActive({})).toBe(true)
    expect(isLocalGuardActive({ CI: "true" })).toBe(false)
    expect(isLocalGuardActive({ CI: "1" })).toBe(false)
    expect(isLocalGuardActive({ ALOOK_LOCAL_CHECK_SLOTS: "0" })).toBe(false)

    expect(resolveLocalCheckSlots({}, undefined, 16 * GIB)).toBe(1)
    expect(resolveLocalCheckSlots({}, undefined, 24 * GIB)).toBe(1)
    expect(resolveLocalCheckSlots({}, undefined, 32 * GIB)).toBe(2)
    expect(resolveLocalCheckSlots({ ALOOK_LOCAL_CHECK_SLOTS: "4" }, undefined, 16 * GIB)).toBe(4)
    expect(resolveLocalCheckSlots({ ALOOK_LOCAL_CHECK_SLOTS: "invalid" }, undefined, 32 * GIB)).toBe(2)
    expect(resolveLocalCheckSlots({}, 3, 16 * GIB)).toBe(3)

    expect(lowerLocalPriority(undefined, { env: { CI: "true" } })).toBe(false)
    expect(lowerLocalPriority(undefined, { env: { ALOOK_LOCAL_CHECK_SLOTS: "0" } })).toBe(false)

    const prioOutcome = await spawnGuardWorker(`
      import { getPriority } from "node:os";
      import { lowerLocalPriority } from ${JSON.stringify(GUARD_URL)};
      process.stdout.write(JSON.stringify({ ok: lowerLocalPriority(), priority: getPriority(0) }));
    `).done
    expect(prioOutcome.code).toBe(0)
    const prioInfo = JSON.parse(prioOutcome.stdout) as { ok: boolean; priority: number }
    expect(prioInfo.ok).toBe(true)
    expect(prioInfo.priority).toBeGreaterThanOrEqual(constants.priority.PRIORITY_BELOW_NORMAL)

    await withTempDir("alook-guard-ci-", async (slotDir) => {
      const liveLock = JSON.stringify({ pid: process.pid, token: "busy", startedAt: Date.now(), label: "busy" })
      writeFileSync(join(slotDir, "slot-0.lock"), liveLock)
      writeFileSync(join(slotDir, "slot-1.lock"), liveLock)
      expect([
        await withLocalCheckSlot(() => "ci-ok", { slotDir, env: { CI: "true" }, pollMs: 20 }),
        await withLocalCheckSlot(() => "ci-1-ok", { slotDir, env: { CI: "1" }, pollMs: 20 }),
        await withLocalCheckSlot(() => "zero-ok", { slotDir, env: { ALOOK_LOCAL_CHECK_SLOTS: "0" }, pollMs: 20 }),
      ]).toEqual(["ci-ok", "ci-1-ok", "zero-ok"])
    })
  })

  it("allows 2 concurrent processes immediately and queues a 3rd until one releases", async () => {
    await withTempDir("alook-guard-slots-", async (slotDir) => {
      const [release1, release2] = [join(slotDir, "release-1"), join(slotDir, "release-2")]
      const [entered1, entered2, entered3] = [join(slotDir, "entered-1"), join(slotDir, "entered-2"), join(slotDir, "entered-3")]
      const p1 = spawnGuardWorker(slotWorkerScript(slotDir, entered1, { waitPath: release1, label: "worker-1", slots: 2 }))
      const p2 = spawnGuardWorker(slotWorkerScript(slotDir, entered2, { waitPath: release2, label: "worker-2", slots: 2 }))
      try {
        await Promise.all([waitForFile(entered1), waitForFile(entered2)])
        const p3 = spawnGuardWorker(slotWorkerScript(slotDir, entered3, { label: "worker-3", slots: 2 }))
        await new Promise((r) => setTimeout(r, 180))
        expect(existsSync(entered3)).toBe(false)

        writeFileSync(release1, "go")
        await waitForFile(entered3)
        writeFileSync(release2, "go")

        const [r1, r2, r3] = await Promise.all([p1.done, p2.done, p3.done])
        expect([r1.code, r2.code, r3.code]).toEqual([0, 0, 0])
        expect(r3.stderr.match(/\[local-guard\] waiting for free slot \(2\/2 busy, worker-3\)\.\.\./g) ?? []).toHaveLength(1)
        expect(readdirSync(slotDir).filter((name) => name.endsWith(".lock"))).toEqual([])
      } finally {
        writeFileSync(release1, "cleanup")
        writeFileSync(release2, "cleanup")
        await Promise.allSettled([p1.done, p2.done])
      }
    })
  })

  it("never deadlocks when ALOOK_LOCAL_CHECK_SLOT_HELD=1 is already set in a child runner", async () => {
    await withTempDir("alook-guard-reentrant-", async (slotDir) => {
      const env: Record<string, string | undefined> = {}
      const result = await withLocalCheckSlot(async () => {
        expect(env.ALOOK_LOCAL_CHECK_SLOT_HELD).toBe("1")
        return await withLocalCheckSlot(() => "nested-ok", { slotDir, slots: 1, env, pollMs: 20 })
      }, {
        slotDir,
        slots: 1,
        env: Object.assign(env, { ALOOK_LOCAL_GUARD_MEMORY: "0" }),
        pollMs: 20,
      })
      expect(result).toBe("nested-ok")
      expect(env.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
    })
  })

  it("reclaims stale locks from dead PIDs and old corrupt files, while sparing fresh corrupt files", async () => {
    await withTempDir("alook-guard-stale-", async (slotDir) => {
      const slotPath = join(slotDir, "slot-0.lock")
      const noMemEnv = { ALOOK_LOCAL_GUARD_MEMORY: "0" }
      writeFileSync(slotPath, JSON.stringify({ pid: await deadPid(), token: "dead", startedAt: 1, label: "crashed" }))
      expect(
        await withLocalCheckSlot(() => "reclaimed-dead", { slotDir, slots: 1, env: noMemEnv, pollMs: 20 }),
      ).toBe("reclaimed-dead")
      expect(existsSync(slotPath)).toBe(false)

      writeFileSync(slotPath, "{broken")
      const oldTime = new Date(Date.now() - 10_000)
      utimesSync(slotPath, oldTime, oldTime)
      expect(
        await withLocalCheckSlot(() => "reclaimed-corrupt", {
          slotDir,
          slots: 1,
          env: noMemEnv,
          pollMs: 20,
          staleCorruptMs: 5_000,
        }),
      ).toBe("reclaimed-corrupt")

      writeFileSync(slotPath, "{partial")
      let acquired = false
      const pending = withLocalCheckSlot(
        () => {
          acquired = true
          return "after-corrupt-aged"
        },
        { slotDir, slots: 1, env: noMemEnv, pollMs: 20, staleCorruptMs: 120, warnAfterMs: 10_000 },
      )
      await new Promise((r) => setTimeout(r, 45))
      expect(acquired).toBe(false)
      expect(await pending).toBe("after-corrupt-aged")
    })
  })

  it("never unlinks a slot file replaced by another holder", async () => {
    await withTempDir("alook-guard-owner-", async (slotDir) => {
      const slotPath = join(slotDir, "slot-0.lock")
      const otherPayload = JSON.stringify({ pid: process.pid, token: "other-holder", startedAt: Date.now(), label: "other" })
      await withLocalCheckSlot(
        () => {
          writeFileSync(slotPath, otherPayload)
        },
        { slotDir, slots: 1, env: { ALOOK_LOCAL_GUARD_MEMORY: "0" }, pollMs: 20 },
      )
      expect(existsSync(slotPath)).toBe(true)
      expect(readFileSync(slotPath, "utf8")).toBe(otherPayload)
    })
  })

  it("releases held slot on SIGTERM", async () => {
    if (process.platform === "win32") return
    await withTempDir("alook-guard-sigterm-", async (slotDir) => {
      const readyPath = join(slotDir, "ready")
      const worker = spawnGuardWorker(slotWorkerScript(slotDir, readyPath, { label: "sigterm", slots: 1, holdMs: 30_000 }))
      await waitForFile(readyPath)
      expect(existsSync(join(slotDir, "slot-0.lock"))).toBe(true)
      worker.child.kill("SIGTERM")
      expect((await worker.done).signal).toBe("SIGTERM")
      expect(existsSync(join(slotDir, "slot-0.lock"))).toBe(false)
    })
  })

  it("shares one slot directory across linked git worktrees and falls back to tmpdir outside git", async () => {
    await withTempDir("alook-guard-git-", (tempRoot) => {
      const [mainRepo, linkedWorktree, nonGit] = [join(tempRoot, "main"), join(tempRoot, "wt"), join(tempRoot, "nogit")]
      mkdirSync(mainRepo, { recursive: true })
      mkdirSync(nonGit, { recursive: true })
      const git = (...args: string[]) => execFileSync("git", args, { cwd: mainRepo, env: isolatedRepositoryGitEnvironment(), encoding: "utf8" })
      git("init", "--quiet")
      git("config", "user.name", "Guard Test")
      git("config", "user.email", "guard@example.test")
      git("config", "commit.gpgsign", "false")
      writeFileSync(join(mainRepo, "README.md"), "test\n")
      git("add", ".")
      git("commit", "--quiet", "-m", "init")
      git("worktree", "add", "--quiet", "-b", "wt-branch", linkedWorktree)

      const mainSlotDir = resolveLocalSlotDir(mainRepo)
      expect(mainSlotDir).toBe(resolveLocalSlotDir(linkedWorktree))
      expect(mainSlotDir.endsWith("alook-local-check-slots")).toBe(true)
      expect(resolveLocalSlotDir(nonGit)).toBe(join(tmpdir(), "alook-local-check-slots"))
    })
  })

  it("caps local eslint concurrency while keeping auto in CI and forwards CLI execution", async () => {
    expect(localEslintConcurrency({ CI: "true" }, 16)).toBe("auto")
    expect(localEslintConcurrency({ CI: "1" }, 16)).toBe("auto")
    expect(localEslintConcurrency({ ALOOK_LOCAL_CHECK_SLOTS: "0" }, 16)).toBe("auto")
    expect([1, 4, 6, 8, 16].map((cpus) => localEslintConcurrency({}, cpus))).toEqual(["2", "2", "3", "4", "4"])

    await withTempDir("alook-guard-cli-", async (slotDir) => {
      const execCi = vi.fn().mockReturnValue({ status: 0, signal: null })
      expect(
        await runEslintCli(["--eslint", "eslint.js", "--max-warnings=0", "src/"], {
          env: { CI: "true" },
          execute: execCi,
          slotDir,
        }),
      ).toEqual({ signal: null, status: 0 })
      expect(execCi.mock.calls[0]?.[1]).toEqual([
        "--max-old-space-size=4096",
        "eslint.js",
        "--concurrency",
        "auto",
        "--max-warnings=0",
        "src/",
      ])

      const execLocal = vi.fn().mockReturnValue({ status: 2, signal: null })
      expect(
        await runEslintCli(["--eslint", "eslint.js", "src/"], {
          env: { ALOOK_LOCAL_GUARD_MEMORY: "0" },
          execute: execLocal,
          slotDir,
          slots: 1,
        }),
      ).toEqual({ signal: null, status: 2 })
      const localArgs = execLocal.mock.calls[0]?.[1] as string[] | undefined
      expect(Number(localArgs?.[3])).toBeGreaterThanOrEqual(2)
      expect(Number(localArgs?.[3])).toBeLessThanOrEqual(4)
      await expect(runEslintCli()).rejects.toThrow(/Usage/)
      await expect(runEslintCli(["--invalid"])).rejects.toThrow(/Usage/)

      const execRun = vi.fn().mockReturnValue({ status: 0, signal: null })
      expect(
        await runGuardCli(["--run", "web:knip", "--", "knip", "--strict"], {
          env: { ALOOK_LOCAL_GUARD_MEMORY: "0" },
          execute: execRun,
          slotDir,
          slots: 1,
        }),
      ).toEqual({ signal: null, status: 0 })
      expect(execRun).toHaveBeenCalledWith("knip", ["--strict"], {
        env: { ALOOK_LOCAL_GUARD_MEMORY: "0" },
        stdio: "inherit",
        shell: false,
      })

      const execWinPm = vi.fn().mockReturnValue({ status: 0, signal: null })
      await runGuardCli(["--run", "web:knip", "--", "knip", "--strict"], {
        env: { CI: "true", npm_execpath: "C:/pnpm/pnpm.cjs" },
        execute: execWinPm,
        platform: "win32",
      })
      expect(execWinPm).toHaveBeenCalledWith(process.execPath, ["C:/pnpm/pnpm.cjs", "exec", "--", "knip", "--strict"], {
        env: { CI: "true", npm_execpath: "C:/pnpm/pnpm.cjs" },
        stdio: "inherit",
        shell: false,
      })

      const execWinPnpmExe = vi.fn().mockReturnValue({ status: 0, signal: null })
      await runGuardCli(["--run", "web:knip", "--", "knip"], {
        env: { CI: "true", npm_execpath: "C:\\pnpm\\pnpm.exe" },
        execute: execWinPnpmExe,
        platform: "win32",
      })
      expect(execWinPnpmExe).toHaveBeenCalledWith("C:\\pnpm\\pnpm.exe", ["exec", "--", "knip"], {
        env: { CI: "true", npm_execpath: "C:\\pnpm\\pnpm.exe" },
        stdio: "inherit",
        shell: false,
      })

      const execWinNpmCli = vi.fn().mockReturnValue({ status: 0, signal: null })
      await runGuardCli(["--run", "web:knip", "--", "knip"], {
        env: { CI: "true", npm_execpath: "C:/node/npm-cli.js" },
        execute: execWinNpmCli,
        platform: "win32",
      })
      expect(execWinNpmCli).toHaveBeenCalledWith(
        process.execPath,
        ["C:/node/npm-cli.js", "exec", "--no", "--", "knip"],
        {
          env: { CI: "true", npm_execpath: "C:/node/npm-cli.js" },
          stdio: "inherit",
          shell: false,
        },
      )

      const execWinExe = vi.fn().mockReturnValue({ status: 0, signal: null })
      await runGuardCli(["--run", "web:node", "--", "node", "-v"], {
        env: { CI: "true" },
        execute: execWinExe,
        platform: "win32",
      })
      expect(execWinExe).toHaveBeenCalledWith("node", ["-v"], {
        env: { CI: "true" },
        stdio: "inherit",
        shell: false,
      })

      const execWinFallback = vi.fn().mockReturnValue({ status: 0, signal: null })
      await runGuardCli(["--run", "web:knip", "--", "knip"], {
        env: { CI: "true", npm_execpath: "C:/other/custom.js" },
        execute: execWinFallback,
        platform: "win32",
      })
      expect(execWinFallback).toHaveBeenCalledWith("knip", [], {
        env: { CI: "true", npm_execpath: "C:/other/custom.js" },
        stdio: "inherit",
        shell: true,
      })

      const execSig = vi.fn().mockReturnValue({ status: null, signal: "SIGTERM" })
      expect(
        await runGuardCli(["--eslint", "eslint.js"], {
          env: { CI: "true" },
          execute: execSig,
          slotDir,
        }),
      ).toEqual({ signal: "SIGTERM", status: null })

      const spawnErr = new Error("ENOENT")
      const execErr = vi.fn().mockReturnValue({ error: spawnErr, status: null, signal: null })
      await expect(
        runGuardCli(["--run", "web:knip", "--", "knip"], { env: { CI: "true" }, execute: execErr }),
      ).rejects.toThrow("ENOENT")
      await expect(runGuardCli(["--bad"])).rejects.toThrow(/Usage/)

      const codes: number[] = []
      const signals: string[] = []
      await runMain(["--run", "web:knip", "--", "knip"], {
        env: { CI: "true" },
        execute: vi.fn().mockReturnValue({ status: 3, signal: null }),
        setExitCode: (code: number) => codes.push(code),
      })
      await runMain(["--run", "web:knip", "--", "knip"], {
        env: { CI: "true" },
        execute: vi.fn().mockReturnValue({ status: null, signal: "SIGINT" }),
        onSignal: (sig: string) => signals.push(sig),
      })
      expect(codes).toEqual([3])
      expect(signals).toEqual(["SIGINT"])
    })
  })

  it("routes @alook/web build and typecheck scripts through local-resource-guard", async () => {
    const webPkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../../src/web/package.json"), "utf8"),
    ) as { scripts?: Record<string, string> }
    expect(webPkg.scripts?.typecheck).toBe("node ../../scripts/ci/runners/run-web-typecheck.mjs --all")

    type GuardedScriptCase = {
      name: "build" | "build:next" | "build:blog" | "typecheck:blog" | "typecheck:auth"
      label: string
      cmd: string
      args: string[]
    }
    const cases: GuardedScriptCase[] = [
      { name: "build", label: "web:build", cmd: "tsx", args: ["scripts/build-web.ts"] },
      { name: "build:next", label: "web:build:next", cmd: "tsx", args: ["scripts/build-web.ts"] },
      { name: "build:blog", label: "web:build:blog", cmd: "tsx", args: ["blog/scripts/build-blog.ts"] },
      {
        name: "typecheck:blog",
        label: "web:typecheck:blog",
        cmd: "tsc",
        args: ["--noEmit", "-p", "blog/tsconfig.json"],
      },
      {
        name: "typecheck:auth",
        label: "web:typecheck:auth",
        cmd: "tsc",
        args: ["--noEmit", "-p", "auth/tsconfig.json"],
      },
    ]

    await withTempDir("alook-web-pkg-guard-", async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      let firstArgv: string[] = []
      for (const item of cases) {
        const tokens = (webPkg.scripts?.[item.name] ?? "").trim().split(/\s+/)
        expect(tokens.slice(0, 2)).toEqual([
          "node",
          "../../scripts/ci/runners/local-resource-guard.mjs",
        ])
        const argv = tokens.slice(2)
        if (firstArgv.length === 0) firstArgv = argv
        let sawLock = false
        let lockLabel: string | null = null
        let sawHeldEnv: string | undefined
        const localEnv: Record<string, string | undefined> = { ALOOK_LOCAL_GUARD_MEMORY: "0" }
        const execLocal = vi.fn(() => {
          sawLock = existsSync(lockPath)
          if (sawLock) {
            const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { label?: string }
            lockLabel = parsed.label ?? null
          }
          sawHeldEnv = localEnv.ALOOK_LOCAL_CHECK_SLOT_HELD
          return { status: 0, signal: null }
        })

        expect(
          await runGuardCli(argv, {
            env: localEnv,
            execute: execLocal,
            platform: "darwin",
            slotDir,
            slots: 1,
          }),
        ).toEqual({ signal: null, status: 0 })
        expect(execLocal).toHaveBeenCalledWith(item.cmd, item.args, {
          env: localEnv,
          stdio: "inherit",
          shell: false,
        })
        expect(sawLock).toBe(true)
        expect(lockLabel).toBe(item.label)
        expect(sawHeldEnv).toBe("1")
        expect(localEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
        expect(existsSync(lockPath)).toBe(false)
      }

      const busyLock = JSON.stringify({
        pid: process.pid,
        token: "busy-holder",
        startedAt: Date.now(),
        label: "parent",
      })
      writeFileSync(lockPath, busyLock)
      try {
        for (const bypassEnv of [
          { ALOOK_LOCAL_CHECK_SLOT_HELD: "1", ALOOK_LOCAL_GUARD_MEMORY: "0" },
          { CI: "true" },
          { CI: "1" },
          { ALOOK_LOCAL_CHECK_SLOTS: "0" },
        ]) {
          const bypassExec = vi.fn().mockReturnValue({ status: 0, signal: null })
          expect(
            await runGuardCli(firstArgv, {
              env: bypassEnv,
              execute: bypassExec,
              platform: "darwin",
              slotDir,
              slots: 1,
            }),
          ).toEqual({ signal: null, status: 0 })
          expect(bypassExec).toHaveBeenCalledTimes(1)
        }
      } finally {
        rmSync(lockPath, { force: true })
      }
    })
  })

  it("forwards SIGTERM to --run children, awaits exit before unlocking, and surfaces spawn errors", async () => {
    await withTempDir("alook-guard-run-sigterm-", async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      expect(
        await runGuardCli(["--run", "ok-child", "--", process.execPath, "-e", "process.exit(0)"], {
          env: { ...process.env, CI: "true" },
        }),
      ).toEqual({ signal: null, status: 0 })

      await expect(
        runGuardCli(
          ["--run", "missing-bin", "--", join(slotDir, "nonexistent-alook-guard-bin.exe")],
          { env: { ALOOK_LOCAL_GUARD_MEMORY: "0" }, slotDir, slots: 1 },
        ),
      ).rejects.toThrow()
      expect(existsSync(lockPath)).toBe(false)

      if (process.platform === "win32") return

      const childCode = [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {',
        "  setTimeout(() => {",
        "    fs.writeFileSync(process.env.CHILD_DONE_PATH, String(fs.existsSync(process.env.LOCK_PATH)));",
        "    process.exit(0);",
        "  }, 80);",
        "});",
        'fs.writeFileSync(process.env.CHILD_READY_PATH, String(process.pid));',
        "setInterval(() => {}, 1000);",
      ].join("\n")

      const inProcReady = join(slotDir, "inproc-ready")
      const inProcDone = join(slotDir, "inproc-done")
      const inProcEnv: Record<string, string | undefined> = {
        ...process.env,
        ALOOK_LOCAL_GUARD_MEMORY: "0",
        CHILD_READY_PATH: inProcReady,
        CHILD_DONE_PATH: inProcDone,
        LOCK_PATH: lockPath,
      }
      delete inProcEnv.CI
      delete inProcEnv.ALOOK_LOCAL_CHECK_SLOT_HELD
      delete inProcEnv.ALOOK_LOCAL_CHECK_SLOTS

      const onSpy = vi.spyOn(process, "on")
      let pendingRun: Promise<{ signal: string | null; status: number | null }> | undefined
      let forwardListener: ((sig: NodeJS.Signals) => void) | undefined
      try {
        pendingRun = runGuardCli(
          ["--run", "inproc-sigterm", "--", process.execPath, "-e", childCode],
          { env: inProcEnv, slotDir, slots: 1 },
        )
        await waitForFile(inProcReady)
        expect(existsSync(lockPath)).toBe(true)
        const sigtermCall = onSpy.mock.calls.find(([event]) => event === "SIGTERM")
        forwardListener = sigtermCall?.[1] as ((sig: NodeJS.Signals) => void) | undefined
        expect(typeof forwardListener).toBe("function")
        forwardListener!("SIGTERM")
        expect(await pendingRun).toEqual({ signal: "SIGTERM", status: null })
        expect(existsSync(inProcDone)).toBe(true)
        expect(readFileSync(inProcDone, "utf8")).toBe("true")
        expect(existsSync(lockPath)).toBe(false)
        expect(process.listeners("SIGTERM")).not.toContain(forwardListener)
      } finally {
        const fallbackCall = onSpy.mock.calls.find(([event]) => event === "SIGTERM")
        forwardListener ??= fallbackCall?.[1] as ((sig: NodeJS.Signals) => void) | undefined
        onSpy.mockRestore()
        if (forwardListener && process.listeners("SIGTERM").includes(forwardListener)) {
          forwardListener("SIGTERM")
        }
        await Promise.allSettled(pendingRun ? [pendingRun] : [])
      }

      const runSignalCase = async (name: string, extraEnv: Record<string, string | undefined>) => {
        const readyPath = join(slotDir, `${name}-ready`)
        const donePath = join(slotDir, `${name}-done`)
        const script = [
          `import { runMain } from ${JSON.stringify(GUARD_URL)};`,
          "await runMain(",
          `  ["--run", ${JSON.stringify(name)}, "--", process.execPath, "-e", ${JSON.stringify(childCode)}],`,
          `  { slotDir: ${JSON.stringify(slotDir)}, slots: 1 },`,
          ");",
        ].join("\n")
        const worker = spawnGuardWorker(script, {
          ...extraEnv,
          CHILD_READY_PATH: readyPath,
          CHILD_DONE_PATH: donePath,
          LOCK_PATH: lockPath,
        })
        try {
          await waitForFile(readyPath)
          if (!extraEnv.CI) expect(existsSync(lockPath)).toBe(true)
          worker.child.kill("SIGTERM")
          const outcome = await worker.done
          expect(outcome.signal).toBe("SIGTERM")
          expect(existsSync(donePath)).toBe(true)
          if (!extraEnv.CI) expect(readFileSync(donePath, "utf8")).toBe("true")
          expect(existsSync(lockPath)).toBe(false)
        } finally {
          if (worker.child.exitCode === null && worker.child.signalCode === null) {
            worker.child.kill("SIGKILL")
            await Promise.allSettled([worker.done])
          }
        }
      }

      await runSignalCase("guarded-sigterm", {})
      await runSignalCase("bypass-sigterm", { CI: "true" })
    })
  })

  it("probes memory and swap pressure across darwin, linux, windows, and fail-open error paths", () => {
    const darwinExec = vi.fn((cmd: string) => {
      if (cmd === "vm_stat") {
        return [
          "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
          "Pages free: 1000.",
          "Pages inactive: 2000.",
          "Pages speculative: 500.",
          "Pages purgeable: 500.",
        ].join("\n")
      }
      return "total = 8192.00M  used = 6.50G  free = 1536.00M  (encrypted)"
    })
    const darwin = probeLocalMemoryPressure({
      platform: "darwin",
      execFileSync: darwinExec,
      freemem: () => 512 * MIB,
      totalmem: () => 18 * GIB,
    })
    expect(darwin).toEqual({
      totalBytes: 18 * GIB,
      availableBytes: 4000 * 16384,
      swapUsedBytes: Math.round(6.5 * GIB),
    })
    expect(darwinExec).toHaveBeenNthCalledWith(1, "vm_stat", [], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    })
    expect(darwinExec).toHaveBeenNthCalledWith(2, "sysctl", ["-n", "vm.swapusage"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    })

    const darwinCommaLocale = probeLocalMemoryPressure({
      platform: "darwin",
      execFileSync: (cmd: string) =>
        cmd === "vm_stat"
          ? "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.\n"
          : "total = 8192,00M  used = 5117,56M  free = 3074,44M  (encrypted)",
      freemem: () => 512 * MIB,
      totalmem: () => 18 * GIB,
    })
    expect(darwinCommaLocale).toEqual({
      totalBytes: 18 * GIB,
      availableBytes: 100 * 16384,
      swapUsedBytes: Math.round(5117.56 * MIB),
    })

    const darwinFail = probeLocalMemoryPressure({
      platform: "darwin",
      execFileSync: () => {
        throw new Error("unavailable")
      },
      freemem: () => 4 * GIB,
      totalmem: () => 16 * GIB,
    })
    expect(darwinFail).toEqual({ totalBytes: 16 * GIB, availableBytes: 4 * GIB, swapUsedBytes: null })

    const darwinTruncated = probeLocalMemoryPressure({
      platform: "darwin",
      execFileSync: (cmd: string) =>
        cmd === "vm_stat"
          ? "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
          : "total = 1024.00M  used = .M  free = 1024.00M",
      freemem: () => 3 * GIB,
      totalmem: () => 16 * GIB,
    })
    expect(darwinTruncated).toEqual({ totalBytes: 16 * GIB, availableBytes: 3 * GIB, swapUsedBytes: null })

    const linux = probeLocalMemoryPressure({
      platform: "linux",
      readFileSync: () => [
        "MemTotal:       16384000 kB",
        "MemAvailable:    3072000 kB",
        "SwapTotal:       8192000 kB",
        "SwapFree:        1024000 kB",
      ].join("\n"),
      freemem: () => 1 * GIB,
      totalmem: () => 16 * GIB,
    })
    expect(linux).toEqual({
      totalBytes: 16 * GIB,
      availableBytes: 3072000 * 1024,
      swapUsedBytes: 7168000 * 1024,
    })

    const linuxFail = probeLocalMemoryPressure({
      platform: "linux",
      readFileSync: () => {
        throw new Error("EACCES")
      },
      freemem: () => 3 * GIB,
      totalmem: () => 16 * GIB,
    })
    expect(linuxFail).toEqual({ totalBytes: 16 * GIB, availableBytes: 3 * GIB, swapUsedBytes: null })

    const win = probeLocalMemoryPressure({
      platform: "win32",
      freemem: () => 5 * GIB,
      totalmem: () => 32 * GIB,
    })
    expect(win).toEqual({ totalBytes: 32 * GIB, availableBytes: 5 * GIB, swapUsedBytes: null })

    const liveSnapshot = probeLocalMemoryPressure()
    expect(liveSnapshot.totalBytes).toBeGreaterThan(0)
    expect(liveSnapshot.availableBytes).toBeGreaterThanOrEqual(0)

    expect(isMemoryUnderPressure(null)).toBe(false)
    expect(isMemoryUnderPressure({ availableBytes: 4 * GIB, swapUsedBytes: 2 * GIB })).toBe(false)
    expect(isMemoryUnderPressure({ availableBytes: 1 * GIB, swapUsedBytes: 2 * GIB })).toBe(true)
    expect(isMemoryUnderPressure({ availableBytes: 4 * GIB, swapUsedBytes: 7 * GIB })).toBe(true)
    expect(
      isMemoryUnderPressure(
        { availableBytes: 3 * GIB, swapUsedBytes: 1 * GIB },
        { minAvailBytes: 4 * GIB, maxSwapBytes: 2 * GIB },
      ),
    ).toBe(true)
  })

  it("gates admission on memory pressure, times out solo task, and blocks 2nd slot", async () => {
    await withTempDir("alook-guard-pressure-", async (slotDir) => {
      const dead = await deadPid()
      writeFileSync(
        join(slotDir, "slot-0.lock"),
        JSON.stringify({ pid: dead, token: "stale", startedAt: 1, label: "dead" }),
      )
      expect(countBusySlots(slotDir, 2, 5_000)).toBe(0)

      const stderrChunks: string[] = []
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
        stderrChunks.push(String(chunk))
        return true
      })
      try {
        let checks = 0
        const checkTimestamps: number[] = []
        const recovered = await withLocalCheckSlot(() => "recovered", {
          slotDir,
          slots: 1,
          label: "ease-test",
          env: { ALOOK_LOCAL_GUARD_MIN_AVAIL_MB: "2048", ALOOK_LOCAL_GUARD_MAX_SWAP_MB: "6144" },
          pollMs: 10,
          pressurePollMs: 45,
          maxPressureWaitMs: 5_000,
          probeMemory: () => {
            checks += 1
            checkTimestamps.push(Date.now())
            return checks < 3
              ? { totalBytes: 18 * GIB, availableBytes: 1024 * MIB, swapUsedBytes: 7000 * MIB }
              : { totalBytes: 18 * GIB, availableBytes: 4096 * MIB, swapUsedBytes: 1024 * MIB }
          },
        })
        expect(recovered).toBe("recovered")
        expect(checks).toBe(3)
        expect(checkTimestamps[1]! - checkTimestamps[0]!).toBeGreaterThanOrEqual(30)
        expect(stderrChunks.filter((line) => line.includes("waiting for memory pressure to ease"))).toHaveLength(1)

        stderrChunks.length = 0
        const proceeded = await withLocalCheckSlot(() => "proceeded", {
          slotDir,
          slots: 1,
          label: "timeout-test",
          env: {},
          pollMs: 15,
          pressurePollMs: 15,
          maxPressureWaitMs: 35,
          probeMemory: () => ({ totalBytes: 18 * GIB, availableBytes: 512 * MIB, swapUsedBytes: null }),
        })
        expect(proceeded).toBe("proceeded")
        expect(stderrChunks.filter((line) => line.includes("proceeding after"))).toHaveLength(1)

        const slot0 = join(slotDir, "slot-0.lock")
        writeFileSync(
          slot0,
          JSON.stringify({ pid: process.pid, token: "live-holder", startedAt: Date.now(), label: "holder" }),
        )
        expect(countBusySlots(slotDir, 2, 5_000)).toBe(1)

        let secondEntered = false
        const secondPending = withLocalCheckSlot(
          () => {
            secondEntered = true
            return "second-ok"
          },
          {
            slotDir,
            slots: 2,
            label: "second-slot",
            env: {},
            pollMs: 15,
            pressurePollMs: 15,
            maxPressureWaitMs: 25,
            probeMemory: () => ({ totalBytes: 32 * GIB, availableBytes: 1024 * MIB, swapUsedBytes: 8000 * MIB }),
          },
        )
        await new Promise((r) => setTimeout(r, 80))
        expect(secondEntered).toBe(false)

        rmSync(slot0, { force: true })
        expect(await secondPending).toBe("second-ok")
        expect(secondEntered).toBe(true)

        const fullSlotProbe = vi.fn(() => ({
          totalBytes: 18 * GIB,
          availableBytes: 4096 * MIB,
          swapUsedBytes: 1024 * MIB,
        }))
        stderrChunks.length = 0
        writeFileSync(
          slot0,
          JSON.stringify({ pid: process.pid, token: "busy-warn", startedAt: Date.now(), label: "busy" }),
        )
        const waitSlot = withLocalCheckSlot(() => "slot-freed", {
          slotDir,
          slots: 1,
          label: "busy-warn-test",
          env: {},
          pollMs: 15,
          pressurePollMs: 15,
          warnAfterMs: 20,
          probeMemory: fullSlotProbe,
        })
        await new Promise((r) => setTimeout(r, 55))
        expect(fullSlotProbe).toHaveBeenCalledTimes(0)
        rmSync(slot0, { force: true })
        expect(await waitSlot).toBe("slot-freed")
        expect(fullSlotProbe).toHaveBeenCalledTimes(1)
        expect(stderrChunks.some((line) => line.includes("waiting for free slot (1/1 busy, busy-warn-test)"))).toBe(
          true,
        )

        vi.stubEnv("CI", "true")
        try {
          expect(await withLocalCheckSlot(() => "default-opts-ci")).toBe("default-opts-ci")
        } finally {
          vi.unstubAllEnvs()
        }
      } finally {
        errSpy.mockRestore()
      }
    })
  })

  it("skips local slot guard for turbo dry-run queries and caps turbo concurrency on 1-slot hosts", async () => {
    expect(shouldGuardTurboArgs(["run", "@alook/web#build", "--dry=json"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "@alook/web#build", "--dry"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "dev", "--filter=@alook/web"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "--filter", "@alook/web", "@alook/web#dev"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "typecheck", "typecheck:blog"])).toBe(true)
    expect(shouldGuardTurboArgs(["run", "@alook/web#lint"])).toBe(true)

    expect(withLocalTurboConcurrency()).toEqual([])
    expect(withLocalTurboConcurrency(["run", "typecheck"], { env: {}, slots: 1 })).toEqual([
      "run",
      "typecheck",
      "--concurrency=2",
    ])
    expect(withLocalTurboConcurrency(["run", "test", "--", "--reporter=dot"], { env: {}, slots: 1 })).toEqual([
      "run",
      "test",
      "--concurrency=2",
      "--",
      "--reporter=dot",
    ])
    expect(withLocalTurboConcurrency(["run", "typecheck", "--concurrency=4"], { env: {}, slots: 1 })).toEqual([
      "run",
      "typecheck",
      "--concurrency=4",
    ])
    expect(withLocalTurboConcurrency(["run", "typecheck", "--concurrency", "3"], { env: {}, slots: 1 })).toEqual([
      "run",
      "typecheck",
      "--concurrency",
      "3",
    ])
    expect(withLocalTurboConcurrency(["run", "typecheck"], { env: {}, slots: 2 })).toEqual(["run", "typecheck"])
    expect(withLocalTurboConcurrency(["run", "typecheck"], { env: { CI: "true" }, slots: 1 })).toEqual([
      "run",
      "typecheck",
    ])
    expect(withLocalTurboConcurrency(["run", "dev"], { env: {}, slots: 1 })).toEqual(["run", "dev"])
    expect(withLocalTurboConcurrency(["prune"], { env: {}, slots: 1 })).toEqual(["prune"])

    await withTempDir("alook-turbo-cli-", async (slotDir) => {
      const prevExitCode = process.exitCode
      const execTurbo = vi.fn().mockReturnValue({ status: 0, signal: null })
      try {
        await runTurboCli(["run", "typecheck"], {
          execute: execTurbo,
          env: { ALOOK_LOCAL_CHECK_SLOTS: "1", ALOOK_LOCAL_GUARD_MEMORY: "0" },
          slotDir,
        })
        expect(execTurbo).toHaveBeenCalledWith(["run", "typecheck", "--concurrency=2"])
        await runTurboCli(["run", "typecheck", "--dry=json"], {
          execute: execTurbo,
          env: { CI: "true" },
          slotDir,
        })
        expect(execTurbo).toHaveBeenLastCalledWith(["run", "typecheck", "--dry=json"])
        await expect(runTurboCli(["--plan-group", "invalid"])).rejects.toThrow(/unknown native task group/)
      } finally {
        process.exitCode = prevExitCode
      }
    })
  })

  it("resolves symlinked/case-insensitive entrypoints and passes guard env via turbo.json", async () => {
    const turboConfig = JSON.parse(
      readFileSync(resolve(import.meta.dirname, "../../../turbo.json"), "utf8"),
    ) as { globalPassThroughEnv?: string[] }
    expect(turboConfig.globalPassThroughEnv).toEqual(
      expect.arrayContaining([
        "ALOOK_LOCAL_CHECK_SLOT_HELD",
        "ALOOK_LOCAL_CHECK_SLOTS",
        "ALOOK_LOCAL_GUARD_MEMORY",
        "ALOOK_LOCAL_GUARD_MIN_AVAIL_MB",
        "ALOOK_LOCAL_GUARD_MAX_SWAP_MB",
      ]),
    )

    expect(isMainEntry(GUARD_URL, undefined)).toBe(false)
    expect(isMainEntry(GUARD_URL, "/nonexistent/guard.mjs")).toBe(false)
    const guardPath = resolve(import.meta.dirname, "local-resource-guard.mjs")
    expect(isMainEntry(GUARD_URL, guardPath, "darwin")).toBe(true)
    expect(isMainEntry(GUARD_URL, guardPath.toUpperCase(), "win32")).toBe(true)

    await withTempDir("alook-guard-main-", (dir) => {
      const target = join(dir, "entry.mjs")
      const link = join(dir, "link-entry.mjs")
      writeFileSync(target, "export {}\n")
      symlinkSync(target, link)
      expect(isMainEntry(pathToFileURL(target).href, link, "darwin")).toBe(true)
    })
  })
})
