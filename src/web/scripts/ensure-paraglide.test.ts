import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { afterEach, describe, expect, it } from "vitest"
import { computeParaglideStamp, ensureParaglide, isParaglideFresh } from "./ensure-paraglide.mjs"

const WEB_ROOT = resolve(import.meta.dirname, "..")
const ENSURE_SCRIPT = resolve(import.meta.dirname, "ensure-paraglide.mjs")
const tempDirs: string[] = []

function createFixtureWebRoot(messages: Record<string, string> = { common_ok: "OK" }): string {
  const dir = mkdtempSync(join(tmpdir(), "alook-paraglide-test-"))
  tempDirs.push(dir)
  mkdirSync(join(dir, "messages"), { recursive: true })
  mkdirSync(join(dir, "project.inlang"), { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "paraglide-fixture", private: true }), "utf8")
  writeFileSync(
    join(dir, "project.inlang/settings.json"),
    readFileSync(join(WEB_ROOT, "project.inlang/settings.json"), "utf8"),
    "utf8",
  )
  writeFileSync(
    join(dir, "messages/en.json"),
    JSON.stringify({ $schema: "https://inlang.com/schema/inlang-message-format", ...messages }, null, 2),
    "utf8",
  )
  symlinkSync(
    join(WEB_ROOT, "node_modules"),
    join(dir, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  )
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("ensure-paraglide", () => {
  it("compiles offline hermetically, skips cleanly on warm cache, and recompiles when en.json changes", () => {
    const fixture = createFixtureWebRoot({ common_save: "Save" })
    const cold = ensureParaglide(fixture)
    expect(cold.compiled).toBe(true)
    expect(isParaglideFresh(fixture, cold.stamp)).toBe(true)
    expect(existsSync(join(fixture, ".cache/paraglide/messages.js"))).toBe(true)
    expect(existsSync(join(fixture, ".cache/paraglide/messages.d.ts"))).toBe(true)
    expect(existsSync(join(fixture, ".cache/paraglide/messages/common_save.js"))).toBe(true)

    const warmStart = performance.now()
    const warm = ensureParaglide(fixture)
    const warmMs = performance.now() - warmStart
    expect(warm.compiled).toBe(false)
    expect(warm.stamp).toBe(cold.stamp)
    expect(warmMs).toBeLessThan(100)

    writeFileSync(
      join(fixture, "messages/en.json"),
      JSON.stringify({ $schema: "https://inlang.com/schema/inlang-message-format", common_save: "Save now" }, null, 2),
      "utf8",
    )
    const nextStamp = computeParaglideStamp(fixture)
    expect(nextStamp).not.toBe(cold.stamp)
    const recompiled = ensureParaglide(fixture)
    expect(recompiled.compiled).toBe(true)
    expect(recompiled.stamp).toBe(nextStamp)
    expect(readFileSync(join(fixture, ".cache/paraglide/messages/common_save.js"), "utf8")).toContain("Save now")
  })

  it("handles simultaneous cross-process cold builds safely via lockfile + atomic directory swap", async () => {
    const fixture = createFixtureWebRoot({
      common_save: "Save",
      pricing_eyebrow: "Pricing",
    })
    const runner = `import { ensureParaglide } from ${JSON.stringify(ENSURE_SCRIPT)};
const res = ensureParaglide(${JSON.stringify(fixture)});
console.log(JSON.stringify(res));`

    const runChild = () =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveChild, rejectChild) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", runner], {
          cwd: fixture,
          env: {
            ...process.env,
            HTTP_PROXY: "http://127.0.0.1:1",
            HTTPS_PROXY: "http://127.0.0.1:1",
            http_proxy: "http://127.0.0.1:1",
            https_proxy: "http://127.0.0.1:1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        })
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (chunk) => { stdout += String(chunk) })
        child.stderr.on("data", (chunk) => { stderr += String(chunk) })
        child.once("error", rejectChild)
        child.once("close", (status) => resolveChild({ status, stdout, stderr }))
      })

    const results = await Promise.all([runChild(), runChild(), runChild(), runChild()])
    for (const res of results) {
      expect(res.status, `child stderr: ${res.stderr}`).toBe(0)
    }
    const parsed = results.map((res) => JSON.parse(res.stdout.trim()) as { compiled: boolean; stamp: string })
    expect(parsed.filter((entry) => entry.compiled)).toHaveLength(1)
    expect(new Set(parsed.map((entry) => entry.stamp)).size).toBe(1)

    const cacheEntries = readdirSync(join(fixture, ".cache")).sort()
    expect(cacheEntries).toEqual(["paraglide"])
    expect(isParaglideFresh(fixture)).toBe(true)
  })

  it("recovers stale locks from dead PIDs and cleans up temp dirs and lockfiles on compiler failure", () => {
    const fixture = createFixtureWebRoot({ common_save: "Save" })
    mkdirSync(join(fixture, ".cache"), { recursive: true })
    writeFileSync(
      join(fixture, ".cache/paraglide.lock"),
      JSON.stringify({ pid: 999_999, token: "dead-owner", startedAt: Date.now() - 120_000 }),
      "utf8",
    )

    expect(() =>
      ensureParaglide(fixture, {
        staleLockMs: 1_000,
        runCompiler: () => {
          throw new Error("simulated compiler crash")
        },
      }),
    ).toThrow("simulated compiler crash")
    expect(readdirSync(join(fixture, ".cache"))).toEqual([])

    const recovered = ensureParaglide(fixture, { staleLockMs: 1_000 })
    expect(recovered.compiled).toBe(true)
    expect(readdirSync(join(fixture, ".cache"))).toEqual(["paraglide"])
  })

  it("hashes all configured locales in settings.json and registers custom-alookLocale runtime strategy", () => {
    const fixture = createFixtureWebRoot({ common_save: "Save" })
    writeFileSync(
      join(fixture, "project.inlang/settings.json"),
      JSON.stringify(
        {
          $schema: "https://inlang.com/schema/project-settings",
          baseLocale: "en",
          locales: ["en", "zh-CN"],
          modules: ["./node_modules/@inlang/plugin-message-format/dist/index.js"],
          "plugin.inlang.messageFormat": { pathPattern: "./messages/{locale}.json" },
        },
        null,
        2,
      ),
      "utf8",
    )
    writeFileSync(
      join(fixture, "messages/zh-CN.json"),
      JSON.stringify(
        { $schema: "https://inlang.com/schema/inlang-message-format", common_save: "Save ZH" },
        null,
        2,
      ),
      "utf8",
    )

    const initial = ensureParaglide(fixture)
    expect(initial.compiled).toBe(true)
    const runtimeJs = readFileSync(join(fixture, ".cache/paraglide/runtime.js"), "utf8")
    expect(runtimeJs).toContain('"custom-alookLocale"')
    expect(runtimeJs).toContain("__ALOOK_LOCALE__")
    expect(runtimeJs).toContain("defineCustomClientStrategy")
    expect(runtimeJs).toContain("experimentalStaticLocale = undefined")

    writeFileSync(
      join(fixture, "messages/zh-CN.json"),
      JSON.stringify(
        { $schema: "https://inlang.com/schema/inlang-message-format", common_save: "Save ZH v2" },
        null,
        2,
      ),
      "utf8",
    )
    const nextStamp = computeParaglideStamp(fixture)
    expect(nextStamp).not.toBe(initial.stamp)
    const recompiled = ensureParaglide(fixture)
    expect(recompiled.compiled).toBe(true)
    expect(readFileSync(join(fixture, ".cache/paraglide/messages/common_save.js"), "utf8")).toContain("Save ZH v2")
  })
})
