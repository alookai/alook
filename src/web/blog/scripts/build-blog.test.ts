import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { runBuildBlog, runBuildBlogCli } from "./build-blog"

async function withTempSlotDir(fn: (slotDir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "alook-build-blog-slot-"))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const STAGED_RESULT = {
  buildId: "blog-build-1",
  postCount: 3,
  mirrorCount: 3,
  redirectCount: 1,
  ogRoutes: { openGraphPath: "/blog/opengraph-image", twitterPath: "/blog/twitter-image" },
}

describe("build-blog local resource guard", () => {
  it("acquires a local check slot for the blog build pipeline and releases it on completion", async () => {
    await withTempSlotDir(async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      const env: Record<string, string | undefined> = { ALOOK_LOCAL_GUARD_MEMORY: "0" }
      const order: string[] = []
      const logs: string[] = []
      let lockDuringBuild = false
      let lockLabel: string | null = null
      let childHeldEnv: string | undefined
      let nextArg = ""

      const code = await runBuildBlog({
        blogDir: "/tmp/alook-web/blog",
        webRoot: "/tmp/alook-web",
        env,
        slotDir,
        slots: 1,
        ensureMessages: () => {
          order.push("paraglide")
        },
        validateAssets: (_content, _pub, io) => {
          order.push("validateAssets")
          io.exit(0)
        },
        stageSharedAssets: () => {
          order.push("stageSharedAssets")
        },
        execute: (_cmd, args, opts) => {
          order.push("build")
          nextArg = args[0] ?? ""
          lockDuringBuild = existsSync(lockPath)
          if (lockDuringBuild) {
            const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { label?: string }
            lockLabel = parsed.label ?? null
          }
          childHeldEnv = opts.env.ALOOK_LOCAL_CHECK_SLOT_HELD
          return { status: 0, signal: null }
        },
        validateBuild: () => {
          order.push("validateBuild")
        },
        stageStaticOutput: () => {
          order.push("stageStaticOutput")
          return STAGED_RESULT
        },
        log: (msg) => logs.push(msg),
      })

      expect(code).toBe(0)
      expect(order).toEqual([
        "paraglide",
        "validateAssets",
        "stageSharedAssets",
        "build",
        "validateBuild",
        "stageStaticOutput",
      ])
      expect(nextArg).toMatch(/next[/\\]dist[/\\]bin[/\\]next/)
      expect(lockDuringBuild).toBe(true)
      expect(lockLabel).toBe("web:build:blog")
      expect(childHeldEnv).toBe("1")
      expect(env.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)
      expect(logs).toEqual([expect.stringContaining("Built Blog static export: build ID (blog-build-1)")])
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
        const code = await runBuildBlog({
          blogDir: "/tmp/alook-web/blog",
          webRoot: "/tmp/alook-web",
          env,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          validateAssets: (_content, _pub, io) => io.exit(0),
          stageSharedAssets: () => {},
          resolveNextBin: () => "/fake/next",
          execute,
          validateBuild: () => {},
          stageStaticOutput: () => STAGED_RESULT,
          log: () => {},
        })
        expect(code).toBe(0)
        expect(execute).toHaveBeenCalledTimes(1)
        expect(readFileSync(lockPath, "utf8")).toBe(busyLock)
      }
    })
  })

  it("releases the slot on validation/build/post-build failure, signal, and CLI error", async () => {
    await withTempSlotDir(async (slotDir) => {
      const lockPath = join(slotDir, "slot-0.lock")
      const failEnv: Record<string, string | undefined> = { ALOOK_LOCAL_GUARD_MEMORY: "0" }
      const stageShared = vi.fn()
      const execute = vi.fn(() => ({ status: 0, signal: null }))
      const validateBuild = vi.fn()
      const stageStaticOutput = vi.fn(() => STAGED_RESULT)

      const prevExitCode = process.exitCode
      try {
        const validationFail = await runBuildBlog({
          blogDir: "/tmp/alook-web/blog",
          webRoot: "/tmp/alook-web",
          env: failEnv,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          validateAssets: (_content, _pub, io) => io.exit(1),
          stageSharedAssets: stageShared,
          execute,
          validateBuild,
          stageStaticOutput,
          log: () => {},
        })
        expect(validationFail).toBe(1)
        expect(process.exitCode).toBe(1)
        expect(stageShared).not.toHaveBeenCalled()
        expect(execute).not.toHaveBeenCalled()
        expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
        expect(existsSync(lockPath)).toBe(false)
      } finally {
        process.exitCode = prevExitCode
      }

      const codes: number[] = []
      const buildFail = await runBuildBlog({
        blogDir: "/tmp/alook-web/blog",
        webRoot: "/tmp/alook-web",
        env: failEnv,
        slotDir,
        slots: 1,
        ensureMessages: () => {},
        validateAssets: (_content, _pub, io) => io.exit(0),
        stageSharedAssets: () => {},
        resolveNextBin: () => "/fake/next",
        execute: () => ({ status: 2, signal: null }),
        validateBuild,
        stageStaticOutput,
        setExitCode: (c) => codes.push(c),
      })
      expect(buildFail).toBe(2)
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      const signalFail = await runBuildBlog({
        blogDir: "/tmp/alook-web/blog",
        webRoot: "/tmp/alook-web",
        env: failEnv,
        slotDir,
        slots: 1,
        ensureMessages: () => {},
        validateAssets: (_content, _pub, io) => io.exit(0),
        stageSharedAssets: () => {},
        resolveNextBin: () => "/fake/next",
        execute: () => ({ status: null, signal: "SIGKILL" }),
        validateBuild,
        stageStaticOutput,
        setExitCode: (c) => codes.push(c),
      })
      expect(signalFail).toBe(1)
      expect(codes).toEqual([2, 1])
      expect(validateBuild).not.toHaveBeenCalled()
      expect(stageStaticOutput).not.toHaveBeenCalled()
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      await expect(
        runBuildBlog({
          blogDir: "/tmp/alook-web/blog",
          webRoot: "/tmp/alook-web",
          env: failEnv,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          validateAssets: (_content, _pub, io) => io.exit(0),
          stageSharedAssets: () => {},
          resolveNextBin: () => "/fake/next",
          execute: () => ({ error: new Error("ENOENT blog next"), status: null, signal: null }),
        }),
      ).rejects.toThrow("ENOENT blog next")
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      await expect(
        runBuildBlog({
          blogDir: "/tmp/alook-web/blog",
          webRoot: "/tmp/alook-web",
          env: failEnv,
          slotDir,
          slots: 1,
          ensureMessages: () => {},
          validateAssets: (_content, _pub, io) => io.exit(0),
          stageSharedAssets: () => {},
          resolveNextBin: () => "/fake/next",
          execute: () => ({ status: 0, signal: null }),
          validateBuild: () => {
            throw new Error("rendered validation failed")
          },
          stageStaticOutput,
        }),
      ).rejects.toThrow("rendered validation failed")
      expect(stageStaticOutput).not.toHaveBeenCalled()
      expect(failEnv.ALOOK_LOCAL_CHECK_SLOT_HELD).toBeUndefined()
      expect(existsSync(lockPath)).toBe(false)

      const cliErrors: string[] = []
      const cliCodes: number[] = []
      expect(
        await runBuildBlogCli({
          blogDir: "/tmp/alook-web/blog",
          webRoot: "/tmp/alook-web",
          env: { CI: "true" },
          ensureMessages: () => {},
          validateAssets: (_content, _pub, io) => io.exit(0),
          stageSharedAssets: () => {},
          resolveNextBin: () => "/fake/next",
          execute: () => ({ status: 0, signal: null }),
          validateBuild: () => {},
          stageStaticOutput: () => STAGED_RESULT,
          log: () => {},
          error: (msg) => cliErrors.push(msg),
          setExitCode: (c) => cliCodes.push(c),
        }),
      ).toBe(0)

      expect(
        await runBuildBlogCli({
          blogDir: "/tmp/alook-web/blog",
          webRoot: "/tmp/alook-web",
          env: { CI: "true" },
          ensureMessages: () => {},
          validateAssets: (_content, _pub, io) => io.exit(0),
          stageSharedAssets: () => {},
          resolveNextBin: () => "/fake/next",
          execute: () => ({ error: new Error("spawn boom"), status: null, signal: null }),
          error: (msg) => cliErrors.push(msg),
          setExitCode: (c) => cliCodes.push(c),
        }),
      ).toBe(1)

      const prevCliExit = process.exitCode
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        expect(
          await runBuildBlogCli({
            blogDir: "/tmp/alook-web/blog",
            webRoot: "/tmp/alook-web",
            env: { CI: "true" },
            ensureMessages: () => {
              throw "string boom"
            },
          }),
        ).toBe(1)
        expect(process.exitCode).toBe(1)
        expect(errSpy).toHaveBeenCalledWith("string boom")
      } finally {
        process.exitCode = prevCliExit
        errSpy.mockRestore()
      }

      expect(cliCodes).toEqual([1])
      expect(cliErrors).toEqual([expect.stringContaining("spawn boom")])
    })
  })
})
