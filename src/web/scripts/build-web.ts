import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  isMainEntry,
  withLocalCheckSlot,
} from "../../../scripts/ci/runners/local-resource-guard.mjs"
import { ensureParaglide } from "./ensure-paraglide.mjs"

const DEFAULT_WEB_ROOT = fileURLToPath(new URL("../", import.meta.url))
const DEFAULT_REPO_ROOT = resolve(DEFAULT_WEB_ROOT, "../..")

type SpawnOutcome = {
  error?: Error
  status: number | null
  signal?: NodeJS.Signals | null
}

type BuildEnv = Record<string, string | undefined>

type BuildExecute = (
  command: string,
  args: readonly string[],
  options: { cwd: string; stdio: "inherit"; env: BuildEnv },
) => SpawnOutcome

type BuildWebOptions = {
  webRoot?: string
  repoRoot?: string
  env?: BuildEnv
  slotDir?: string
  slots?: number
  ensureMessages?: (root: string) => unknown
  resolveNextBin?: () => string
  execute?: BuildExecute
  postBuild?: (root: string) => Promise<void>
  onError?: (error: unknown) => void
  setExitCode?: (code: number) => void
}

async function runDefaultPostBuild(webRoot: string): Promise<void> {
  const { stageServiceWorker } = await import("./stage-service-worker")
  await stageServiceWorker(webRoot)
  const { verifyLandingBudget } = await import("./verify-landing-budget")
  verifyLandingBudget(webRoot)
  const { verifyCommunityBudget } = await import("./verify-community-budget")
  verifyCommunityBudget(webRoot)
}

export async function runBuildWeb({
  webRoot = DEFAULT_WEB_ROOT,
  repoRoot = DEFAULT_REPO_ROOT,
  env = process.env,
  slotDir,
  slots,
  ensureMessages = ensureParaglide,
  resolveNextBin = () => createRequire(import.meta.url).resolve("next/dist/bin/next"),
  execute = spawnSync as unknown as BuildExecute,
  postBuild = runDefaultPostBuild,
  setExitCode = (code) => {
    process.exitCode = code
  },
}: BuildWebOptions = {}): Promise<number> {
  return await withLocalCheckSlot(
    async () => {
      ensureMessages(webRoot)
      const result = execute(process.execPath, [resolveNextBin(), "build"], {
        cwd: webRoot,
        stdio: "inherit",
        env: { ...env, ALOOK_WEB_BUILD_ID: randomUUID() },
      })
      if (result.error) throw result.error
      if (result.status !== 0) {
        const code = result.status ?? 1
        setExitCode(code)
        return code
      }
      Object.assign(env, { NODE_ENV: "production" })
      await postBuild(webRoot)
      return 0
    },
    { root: repoRoot, label: "web:build", env, slotDir, slots },
  )
}

export function runBuildWebCli(options?: BuildWebOptions): Promise<number> {
  const onError = options?.onError ?? console.error.bind(console)
  const setExitCode = options?.setExitCode ?? ((code: number) => {
    process.exitCode = code
  })
  return runBuildWeb(options).catch((error: unknown) => {
    onError(error)
    setExitCode(1)
    return 1
  })
}

if (isMainEntry(import.meta.url)) void runBuildWebCli()
