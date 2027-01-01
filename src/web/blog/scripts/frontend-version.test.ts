import { existsSync, readFileSync, statSync } from "node:fs"
import { execFileSync } from "node:child_process"
import Module from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PHASE_PRODUCTION_BUILD, PHASE_TEST } from "next/constants"
import { describe, expect, it, vi } from "vitest"
import blogConfig from "../next.config"

const webPkgPath = fileURLToPath(new URL("../../package.json", import.meta.url))
const blogDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const generatedDir = fileURLToPath(new URL("../public/blog/_generated", import.meta.url))

function loadBuildConfigs(mode: string) {
  const output = execFileSync(process.execPath, ["-e", `
    const path = require("node:path");
    const { PHASE_TEST } = require("next/constants");
    const { transpileConfig } = require("next/dist/build/next-config-ts/transpile-config");
    (async () => {
      const configs = [];
      for (const app of [".", "blog"]) {
        const dir = path.resolve(app);
        const loaded = await transpileConfig({ nextConfigPath: path.join(dir, "next.config.ts"), dir });
        const config = typeof loaded.default === "function" ? await loaded.default(PHASE_TEST) : loaded.default;
        configs.push({ env: config.env, assetPrefix: config.assetPrefix });
      }
      console.log("FRONTEND_BUILD_CONFIG=" + JSON.stringify(configs));
      process.exit(0);
    })().catch(error => { console.error(error); process.exit(1); });
  `], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: mode } as NodeJS.ProcessEnv,
  })
  const encoded = output.split("\n").find(line => line.startsWith("FRONTEND_BUILD_CONFIG="))!
  return JSON.parse(encoded.slice("FRONTEND_BUILD_CONFIG=".length)) as Array<{
    env: Record<string, string>
    assetPrefix?: string
  }>
}

function withInterceptedPrepareImages<T>(
  spy: (dir: string) => Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  const internalModule = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown
  }
  const originalLoad = internalModule._load
  internalModule._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === "./scripts/prepare-images.mjs") {
      return { prepareBlogImages: spy }
    }
    return originalLoad.call(this, request, parent, isMain)
  }
  return run().finally(() => {
    internalModule._load = originalLoad
  })
}

describe("frontend build config version & blog image-prepare phase guard", () => {
  it("injects the same shared frontend package version into the Web and Blog builds", () => {
    const pkg = JSON.parse(readFileSync(webPkgPath, "utf8"))
    const existedBefore = existsSync(generatedDir)
    const mtimeBefore = existedBefore ? statSync(generatedDir).mtimeMs : null
    const [webConfig, resolvedBlogConfig] = loadBuildConfigs("production")
    expect(webConfig.env?.NEXT_PUBLIC_APP_VERSION).toBe(pkg.version)
    expect(resolvedBlogConfig.env?.NEXT_PUBLIC_APP_VERSION).toBe(pkg.version)
    expect(resolvedBlogConfig.assetPrefix).toBe("/blog-static")
    expect(webConfig.env).not.toHaveProperty("NEXT_PUBLIC_FARO_RELEASE")
    expect(resolvedBlogConfig.env).not.toHaveProperty("NEXT_PUBLIC_FARO_RELEASE")
    expect(existsSync(generatedDir)).toBe(existedBefore)
    if (mtimeBefore !== null) {
      expect(statSync(generatedDir).mtimeMs).toBe(mtimeBefore)
    }
  })

  it("skips prepareBlogImages when blogConfig runs in PHASE_TEST without mutating _generated", async () => {
    const pkg = JSON.parse(readFileSync(webPkgPath, "utf8"))
    const existedBefore = existsSync(generatedDir)
    const mtimeBefore = existedBefore ? statSync(generatedDir).mtimeMs : null
    const prepareSpy = vi.fn(async () => {})
    const config = await withInterceptedPrepareImages(prepareSpy, () => blogConfig(PHASE_TEST))
    expect(prepareSpy).not.toHaveBeenCalled()
    expect(config.env?.NEXT_PUBLIC_APP_VERSION).toBe(pkg.version)
    expect(config.assetPrefix).toBe("/blog-static")
    expect(existsSync(generatedDir)).toBe(existedBefore)
    if (mtimeBefore !== null) {
      expect(statSync(generatedDir).mtimeMs).toBe(mtimeBefore)
    }
  })

  it("invokes prepareBlogImages with the blog directory when blogConfig runs in PHASE_PRODUCTION_BUILD", async () => {
    const pkg = JSON.parse(readFileSync(webPkgPath, "utf8"))
    const existedBefore = existsSync(generatedDir)
    const mtimeBefore = existedBefore ? statSync(generatedDir).mtimeMs : null
    const prepareSpy = vi.fn(async () => {})
    const config = await withInterceptedPrepareImages(prepareSpy, () => blogConfig(PHASE_PRODUCTION_BUILD))
    expect(prepareSpy).toHaveBeenCalledTimes(1)
    expect(prepareSpy).toHaveBeenCalledWith(blogDir)
    expect(config.env?.NEXT_PUBLIC_APP_VERSION).toBe(pkg.version)
    expect(config.assetPrefix).toBe("/blog-static")
    expect(existsSync(generatedDir)).toBe(existedBefore)
    if (mtimeBefore !== null) {
      expect(statSync(generatedDir).mtimeMs).toBe(mtimeBefore)
    }
  })
})
