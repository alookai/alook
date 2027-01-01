import { existsSync, readFileSync, statSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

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

it("injects the same shared frontend package version into the Web and Blog builds", () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"))
  const generatedDir = fileURLToPath(new URL("../public/blog/_generated", import.meta.url))
  const existedBefore = existsSync(generatedDir)
  const mtimeBefore = existedBefore ? statSync(generatedDir).mtimeMs : null
  const [webConfig, blogConfig] = loadBuildConfigs("production")
  expect(webConfig.env?.NEXT_PUBLIC_APP_VERSION).toBe(pkg.version)
  expect(blogConfig.env?.NEXT_PUBLIC_APP_VERSION).toBe(pkg.version)
  expect(blogConfig.assetPrefix).toBe("/blog-static")
  expect(webConfig.env).not.toHaveProperty("NEXT_PUBLIC_FARO_RELEASE")
  expect(blogConfig.env).not.toHaveProperty("NEXT_PUBLIC_FARO_RELEASE")
  expect(existsSync(generatedDir)).toBe(existedBefore)
  if (mtimeBefore !== null) {
    expect(statSync(generatedDir).mtimeMs).toBe(mtimeBefore)
  }
})
