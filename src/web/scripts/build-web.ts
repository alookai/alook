import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { cpSync, existsSync, renameSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildTypecheckEnv } from "../../../scripts/ci/runners/run-web-typecheck.mjs"
import { stageLocaleDictScripts, stageLocalizedExportArtifacts } from "./dual-locale-export"
import { ensureParaglide, readConfiguredLocales } from "./ensure-paraglide.mjs"

const webRoot = fileURLToPath(new URL("../", import.meta.url))
const nextBin = createRequire(import.meta.url).resolve("next/dist/bin/next")

function runNextBuild(envOverrides: Record<string, string>): number {
  const result = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: webRoot,
    stdio: "inherit",
    env: { ...buildTypecheckEnv(process.env), ...envOverrides },
  })
  if (result.error) throw result.error
  return result.status ?? 1
}

ensureParaglide(webRoot)
const { baseLocale, locales } = readConfiguredLocales(webRoot)
const nonBaseLocales = locales.filter((locale: string) => locale !== baseLocale)
const buildId = randomUUID()
const outDir = join(webRoot, "out")
const nextDir = join(webRoot, ".next")

rmSync(join(outDir, "_locales"), { recursive: true, force: true })

const baseStatus = runNextBuild({
  ALOOK_WEB_BUILD_ID: buildId,
  ALOOK_BUILD_LOCALE: baseLocale,
})
if (baseStatus !== 0) {
  process.exitCode = baseStatus
} else {
  let failedStatus = 0
  if (nonBaseLocales.length > 0) {
    const baseOutBackup = join(webRoot, `.out-base-${process.pid}`)
    const baseNextBackup = join(webRoot, `.next-base-${process.pid}`)
    rmSync(baseOutBackup, { recursive: true, force: true })
    rmSync(baseNextBackup, { recursive: true, force: true })
    renameSync(outDir, baseOutBackup)
    if (existsSync(nextDir)) cpSync(nextDir, baseNextBackup, { recursive: true })
    try {
      const localeDictUrls = stageLocaleDictScripts({
        webRoot,
        baseOutDir: baseOutBackup,
      })
      for (const locale of nonBaseLocales) {
        const status = runNextBuild({
          ALOOK_WEB_BUILD_ID: buildId,
          ALOOK_BUILD_LOCALE: locale,
          ALOOK_CI_SKIP_NEXT_TYPECHECK: "1",
        })
        if (status !== 0) {
          failedStatus = status
          break
        }
        stageLocalizedExportArtifacts({
          baseOutDir: baseOutBackup,
          localeOutDir: outDir,
          locale,
          localeDictUrl: localeDictUrls[locale],
        })
        rmSync(outDir, { recursive: true, force: true })
      }
    } finally {
      if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true })
      if (existsSync(baseOutBackup)) renameSync(baseOutBackup, outDir)
      if (existsSync(baseNextBackup)) {
        if (existsSync(nextDir)) rmSync(nextDir, { recursive: true, force: true })
        renameSync(baseNextBackup, nextDir)
      }
    }
  }

  if (failedStatus !== 0) {
    process.exitCode = failedStatus
  } else {
    Object.assign(process.env, { NODE_ENV: "production" })
    void import("./stage-service-worker")
      .then(async ({ stageServiceWorker }) => {
        await stageServiceWorker(webRoot)
        const { verifyLandingBudget } = await import("./verify-landing-budget")
        verifyLandingBudget(webRoot)
        const { verifyCommunityBudget } = await import("./verify-community-budget")
        verifyCommunityBudget(webRoot)
      })
      .catch((error) => {
        console.error(error)
        process.exitCode = 1
      })
  }
}
