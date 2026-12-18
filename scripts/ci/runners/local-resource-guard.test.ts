import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { constants, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it, vi } from "vitest"
import {
  isLocalGuardActive,
  localEslintConcurrency,
  lowerLocalPriority,
  resolveLocalCheckSlots,
  resolveLocalSlotDir,
  runEslintCli,
  withLocalCheckSlot,
} from "./local-resource-guard.mjs"
import { isolatedRepositoryGitEnvironment } from "./repository-git.mjs"
import { shouldGuardTurboArgs } from "./run-turbo.mjs"

const GUARD_URL = pathToFileURL(resolve(import.meta.dirname, "local-resource-guard.mjs")).href

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

function spawnGuardWorker(script: string, env: Record<string, string | undefined> = {}) {
  const childEnv = Object.fromEntries(
    Object.entries({ ...process.env, CI: undefined, ALOOK_LOCAL_CHECK_SLOT_HELD: undefined, ...env })
      .filter((entry): entry is [string, string] => entry[1] !== undefined),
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

    expect(resolveLocalCheckSlots({})).toBe(2)
    expect(resolveLocalCheckSlots({ ALOOK_LOCAL_CHECK_SLOTS: "4" })).toBe(4)
    expect(resolveLocalCheckSlots({ ALOOK_LOCAL_CHECK_SLOTS: "invalid" })).toBe(2)
    expect(resolveLocalCheckSlots({}, 3)).toBe(3)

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
      }, { slotDir, slots: 1, env, pollMs: 20 })
      expect(result).toBe("nested-ok")
      expect(env.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
    })
  })

  it("reclaims stale locks from dead PIDs and old corrupt files, while sparing fresh corrupt files", async () => {
    await withTempDir("alook-guard-stale-", async (slotDir) => {
      const slotPath = join(slotDir, "slot-0.lock")
      writeFileSync(slotPath, JSON.stringify({ pid: await deadPid(), token: "dead", startedAt: 1, label: "crashed" }))
      expect(await withLocalCheckSlot(() => "reclaimed-dead", { slotDir, slots: 1, env: {}, pollMs: 20 })).toBe("reclaimed-dead")
      expect(existsSync(slotPath)).toBe(false)

      writeFileSync(slotPath, "{broken")
      const oldTime = new Date(Date.now() - 10_000)
      utimesSync(slotPath, oldTime, oldTime)
      expect(await withLocalCheckSlot(() => "reclaimed-corrupt", { slotDir, slots: 1, env: {}, pollMs: 20, staleCorruptMs: 5_000 })).toBe("reclaimed-corrupt")

      writeFileSync(slotPath, "{partial")
      let acquired = false
      const pending = withLocalCheckSlot(
        () => { acquired = true; return "after-corrupt-aged" },
        { slotDir, slots: 1, env: {}, pollMs: 20, staleCorruptMs: 120, warnAfterMs: 10_000 },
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
      await withLocalCheckSlot(() => { writeFileSync(slotPath, otherPayload) }, { slotDir, slots: 1, env: {}, pollMs: 20 })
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

  it("caps local eslint concurrency while keeping auto in CI and forwards CLI execution", () => {
    expect(localEslintConcurrency({ CI: "true" }, 16)).toBe("auto")
    expect(localEslintConcurrency({ CI: "1" }, 16)).toBe("auto")
    expect(localEslintConcurrency({ ALOOK_LOCAL_CHECK_SLOTS: "0" }, 16)).toBe("auto")
    expect([1, 4, 6, 8, 16].map((cpus) => localEslintConcurrency({}, cpus))).toEqual(["2", "2", "3", "4", "4"])

    const execCi = vi.fn().mockReturnValue({ status: 0, signal: null })
    expect(runEslintCli(["--eslint", "eslint.js", "--max-warnings=0", "src/"], { env: { CI: "true" }, execute: execCi })).toEqual({ signal: null, status: 0 })
    expect(execCi.mock.calls[0]?.[1]).toEqual(["--max-old-space-size=4096", "eslint.js", "--concurrency", "auto", "--max-warnings=0", "src/"])

    const execLocal = vi.fn().mockReturnValue({ status: 2, signal: null })
    expect(runEslintCli(["--eslint", "eslint.js", "src/"], { env: {}, execute: execLocal })).toEqual({ signal: null, status: 2 })
    expect(Number((execLocal.mock.calls[0]?.[1] as string[])[3])).toBeGreaterThanOrEqual(2)
    expect(Number((execLocal.mock.calls[0]?.[1] as string[])[3])).toBeLessThanOrEqual(4)
    expect(() => runEslintCli(["--invalid"])).toThrow(/Usage/)
  })

  it("skips local slot guard for turbo dry-run queries and persistent dev tasks", () => {
    expect(shouldGuardTurboArgs(["run", "@alook/web#build", "--dry=json"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "@alook/web#build", "--dry"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "dev", "--filter=@alook/web"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "--filter", "@alook/web", "@alook/web#dev"])).toBe(false)
    expect(shouldGuardTurboArgs(["run", "typecheck", "typecheck:blog"])).toBe(true)
    expect(shouldGuardTurboArgs(["run", "@alook/web#lint"])).toBe(true)
  })
})
