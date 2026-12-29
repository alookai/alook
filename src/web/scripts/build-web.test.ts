import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { runBuildWeb, runBuildWebCli } from "./build-web"

async function withTempSlotDir(fn: (slotDir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "alook-build-web-slot-"))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("build-web local resource guard", () => {
  it("acquires a local check slot for next build + post-build and releases it on completion", async () => {
    await withTempSlotDir(async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      const env: Record<string, string | undefined> = { ALOOK_LOCAL_GUARD_MEMORY: "0" }
      const order: string[] = []
      let lockDuringBuild = false
      let lockDuringPostBuild = false
      let lockLabel: string | null = null
      let childBuildId: string | undefined
      let childHeldEnv: string | undefined
      let nextArg = ""

      const code = await runBuildWeb({
        webRoot: "/tmp/alook-web",
        env,
        slotDir,
        slots: 1,
        ensureMessages: () => {
          order.push("paraglide")
        },
        execute: (_cmd, args, opts) => {
          order.push("build")
          nextArg = args[0] ?? ""
          lockDuringBuild = existsSync(lockPath)
          if (lockDuringBuild) {
            const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { label?: string }
            lockLabel = parsed.label ?? null
          }
          childBuildId = opts.env.ALOOK_WEB_BUILD_ID
          childHeldEnv = opts.env.ALOOK_LOCAL_CHECK_SLOT_HELD
          return { status: 0, signal: null }
        },
        postBuild: async () => {
          order.push("postBuild")
          lockDuringPostBuild = existsSync(lockPath)
        },
      })

      expect(code).toBe(0)
      expect(order).toEqual(["paraglide", "build", "postBuild"])
      expect(nextArg).toMatch(/next[/\\]dist[/\\]bin[/\\]next/)
      expect(lockDuringBuild).toBe(true)
      expect(lockDuringPostBuild).toBe(true)
      expect(lockLabel).toBe("web:build")
      expect(childBuildId).toBeTruthy()
      expect(childHeldEnv).toBe("1")
      expect(env.NODE_ENV).toBe("production")
      expect(env.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)
    })
  })

  it("preserves re-entrancy when ALOOK_LOCAL_CHECK_SLOT_HELD=1 and bypasses slots in CI", async () => {
    await withTempSlotDir(async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      const busyLock = JSON.stringify({
        pid: process.pid,
        token: "parent-holder",
        startedAt: Date.now(),
        label: "run-turbo",
      })
      writeFileSync(lockPath, busyLock)

      const envs: Array<Record<string, string | undefined>> = [
        { ALOOK_LOCAL_CHECK_SLOT_HELD: "1", ALOOK_LOCAL_GUARD_MEMORY: "0" },
        { CI: "true" },
        { CI: "1" },
        { ALOOK_LOCAL_CHECK_SLOTS: "0" },
      ]

      for (const env of envs) {
        const execute = vi.fn(() => ({ status: 0, signal: null }))
        const postBuild = vi.fn(async () => {})
        const code = await runBuildWeb({
          webRoot: "/tmp/alook-web",
          env,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          resolveNextBin: () => "/fake/next",
          execute,
          postBuild,
        })
        expect(code).toBe(0)
        expect(execute).toHaveBeenCalledTimes(1)
        expect(postBuild).toHaveBeenCalledTimes(1)
        expect(readFileSync(lockPath, "utf8")).toBe(busyLock)
      }
    })
  })

  it("releases the slot on non-zero exit, signal termination, spawn error, and post-build throw", async () => {
    await withTempSlotDir(async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      const failEnv: Record<string, string | undefined> = { ALOOK_LOCAL_GUARD_MEMORY: "0" }
      const codes: number[] = []
      const postBuild = vi.fn(async () => {})

      const exitFail = await runBuildWeb({
        webRoot: "/tmp/alook-web",
        env: failEnv,
        slotDir,
        slots: 1,
        ensureMessages: () => {},
        resolveNextBin: () => "/fake/next",
        execute: () => ({ status: 2, signal: null }),
        postBuild,
        setExitCode: (c) => codes.push(c),
      })
      expect(exitFail).toBe(2)
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      const signalFail = await runBuildWeb({
        webRoot: "/tmp/alook-web",
        env: failEnv,
        slotDir,
        slots: 1,
        ensureMessages: () => {},
        resolveNextBin: () => "/fake/next",
        execute: () => ({ status: null, signal: "SIGTERM" }),
        postBuild,
        setExitCode: (c) => codes.push(c),
      })
      expect(signalFail).toBe(1)
      expect(codes).toEqual([2, 1])
      expect(postBuild).not.toHaveBeenCalled()
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      await expect(
        runBuildWeb({
          webRoot: "/tmp/alook-web",
          env: failEnv,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          resolveNextBin: () => "/fake/next",
          execute: () => ({ error: new Error("ENOENT next"), status: null, signal: null }),
          postBuild,
        }),
      ).rejects.toThrow("ENOENT next")
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      await expect(
        runBuildWeb({
          webRoot: "/tmp/alook-web",
          env: failEnv,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          resolveNextBin: () => "/fake/next",
          execute: () => ({ status: 0, signal: null }),
          postBuild: async () => {
            throw new Error("budget exceeded")
          },
        }),
      ).rejects.toThrow("budget exceeded")
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      const cliErrors: unknown[] = []
      const cliCodes: number[] = []
      const cliCode = await runBuildWebCli({
        webRoot: "/tmp/alook-web",
        env: { CI: "true" },
        ensureMessages: () => {},
        resolveNextBin: () => "/fake/next",
        execute: () => ({ error: new Error("boom"), status: null, signal: null }),
        onError: (err) => cliErrors.push(err),
        setExitCode: (c) => cliCodes.push(c),
      })
      expect(cliCode).toBe(1)
      expect(cliCodes).toEqual([1])
      expect(cliErrors).toHaveLength(1)
    })
  })
})
