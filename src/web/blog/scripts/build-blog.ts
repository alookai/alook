import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  isMainEntry,
  withLocalCheckSlot,
} from "../../../../scripts/ci/runners/local-resource-guard.mjs"
import { ensureParaglide } from "../../scripts/ensure-paraglide.mjs"
import { runValidateBlogAssetsCli } from "../src/lib/blog/validate-assets"
import { stageBlogStaticOutput } from "./stage-blog-output"
import { stageSharedBlogAssets } from "./stage-shared-assets"
import { validateBlogBuild } from "./validate-rendered"

const DEFAULT_BLOG_DIR = fileURLToPath(new URL("../", import.meta.url))
const DEFAULT_WEB_ROOT = resolve(DEFAULT_BLOG_DIR, "..")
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

type BuildBlogOptions = {
  blogDir?: string
  webRoot?: string
  repoRoot?: string
  env?: BuildEnv
  slotDir?: string
  slots?: number
  ensureMessages?: (root: string) => unknown
  validateAssets?: typeof runValidateBlogAssetsCli
  stageSharedAssets?: typeof stageSharedBlogAssets
  resolveNextBin?: () => string
  execute?: BuildExecute
  validateBuild?: typeof validateBlogBuild
  stageStaticOutput?: typeof stageBlogStaticOutput
  log?: (message: string) => void
  error?: (message: string) => void
  setExitCode?: (code: number) => void
}

export async function runBuildBlog({
  blogDir = DEFAULT_BLOG_DIR,
  webRoot = DEFAULT_WEB_ROOT,
  repoRoot = DEFAULT_REPO_ROOT,
  env = process.env,
  slotDir,
  slots,
  ensureMessages = ensureParaglide,
  validateAssets = runValidateBlogAssetsCli,
  stageSharedAssets = stageSharedBlogAssets,
  resolveNextBin = () =>
    createRequire(import.meta.url).resolve("next/dist/bin/next"),
  execute = spawnSync as unknown as BuildExecute,
  validateBuild = validateBlogBuild,
  stageStaticOutput = stageBlogStaticOutput,
  log = console.log.bind(console),
  error = console.error.bind(console),
  setExitCode = (code) => {
    process.exitCode = code
  },
}: BuildBlogOptions = {}): Promise<number> {
  return await withLocalCheckSlot(
    () => {
      ensureMessages(webRoot)

      let validationExitCode = 0
      validateAssets(
        resolve(blogDir, "src/content"),
        resolve(blogDir, "public"),
        {
          log,
          error,
          exit: (code) => {
            validationExitCode = code
          },
        },
      )
      if (validationExitCode !== 0) {
        setExitCode(validationExitCode)
        return validationExitCode
      }

      stageSharedAssets(webRoot)

      const result = execute(
        process.execPath,
        [resolveNextBin(), "build", "blog"],
        { cwd: webRoot, stdio: "inherit", env },
      )
      if (result.error) throw result.error
      if (result.status !== 0) {
        const code = result.status ?? 1
        setExitCode(code)
        return code
      }

      validateBuild(blogDir)
      const staged = stageStaticOutput(blogDir)
      log(
        `Built Blog static export: build ID (${staged.buildId}), `
          + `${staged.postCount} discovery posts, `
          + `${staged.mirrorCount} Markdown mirrors, `
          + `${staged.redirectCount} Markdown redirects, and index OG routes `
          + `(${staged.ogRoutes.openGraphPath}, ${staged.ogRoutes.twitterPath}).`,
      )
      return 0
    },
    { root: repoRoot, label: "web:build:blog", env, slotDir, slots },
  )
}

export function runBuildBlogCli(options?: BuildBlogOptions): Promise<number> {
  const onError = options?.error ?? console.error.bind(console)
  const setExitCode = options?.setExitCode ?? ((code: number) => {
    process.exitCode = code
  })
  return runBuildBlog(options).catch((err: unknown) => {
    onError(err instanceof Error ? (err.stack ?? err.message) : String(err))
    setExitCode(1)
    return 1
  })
}

if (isMainEntry(import.meta.url)) void runBuildBlogCli()
