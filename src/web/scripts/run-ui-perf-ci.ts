#!/usr/bin/env tsx
/**
 * CI entry point for the Alook UI Performance Structural & Engine Check.
 *
 * Boots the exact prebuilt production OpenNext stack via the shared E2E service
 * lifecycle (`ALOOK_E2E_PREBUILT=1`), runs `scripts/ui-perf-check/run.mjs --runtime`,
 * appends `.ci/ui-perf-check/report.md` to `GITHUB_STEP_SUMMARY`, and guarantees
 * clean teardown.
 */

import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { AUTH_DIR, SERVICE_STATE_PATH, STATE_DIR, WEB_URL } from "../src/test/e2e-ui/_setup/paths"
import { createLifecycleState, readLifecycleState, writeLifecycleState } from "../src/test/e2e-ui/_setup/service-lifecycle"
import { prepareServices, startServices, stopServicesAndRestore } from "../src/test/e2e-ui/_setup/services"
import { seedDataset } from "../../../scripts/ui-perf-check/probes/dataset-seeder.mjs"
import {
  computeUiPerfSeedHash,
  restoreUiPerfSeedSnapshot,
  saveUiPerfSeedSnapshot,
  seedSnapshotPaths,
} from "../../../scripts/ui-perf-check/seed-cache.mjs"

export const UI_PERF_MAX_WARNINGS = 0

type UiPerfCheckArgsOptions = {
  repoRoot: string
  webUrl: string
  outDir: string
  maxWarnings?: number
}

export function buildUiPerfCheckArgs({
  repoRoot,
  webUrl,
  outDir,
  maxWarnings = UI_PERF_MAX_WARNINGS,
}: UiPerfCheckArgsOptions): string[] {
  return [
    path.resolve(repoRoot, "scripts/ui-perf-check/run.mjs"),
    "--runtime",
    "--require-complete",
    "--max-warnings",
    String(maxWarnings),
    "--web-url",
    webUrl,
    "--out-dir",
    outDir,
  ]
}

type SpawnSyncRunner = (
  command: string,
  args: readonly string[],
  options: { cwd: string; stdio: "inherit"; env: NodeJS.ProcessEnv },
) => Pick<ReturnType<typeof spawnSync>, "status" | "error">

export function runUiPerfCheckProcess({
  repoRoot,
  webUrl,
  outDir,
  maxWarnings = UI_PERF_MAX_WARNINGS,
  env = process.env,
  spawn = spawnSync,
}: UiPerfCheckArgsOptions & {
  env?: NodeJS.ProcessEnv
  spawn?: SpawnSyncRunner
}): number {
  const res = spawn(
    process.execPath,
    buildUiPerfCheckArgs({ repoRoot, webUrl, outDir, maxWarnings }),
    { cwd: repoRoot, stdio: "inherit", env },
  )
  if (res.error) throw res.error
  return res.status ?? 1
}

async function main() {
  rmSync(AUTH_DIR, { recursive: true, force: true })
  mkdirSync(AUTH_DIR, { recursive: true })
  writeLifecycleState(SERVICE_STATE_PATH, createLifecycleState())

  const repoRoot = path.resolve(import.meta.dirname, "../../..")
  const seedCacheEnabled = process.env.ALOOK_UI_PERF_SEED_CACHE !== "0"
  const seedCacheDir = process.env.ALOOK_UI_PERF_SEED_CACHE_DIR
    ? path.resolve(repoRoot, process.env.ALOOK_UI_PERF_SEED_CACHE_DIR)
    : path.resolve(repoRoot, ".ci/ui-perf-seed-cache")
  const seedHash = seedCacheEnabled ? computeUiPerfSeedHash(repoRoot) : null
  let restoredSeedSnapshot = false

  if (seedCacheEnabled && seedHash) {
    const restored = restoreUiPerfSeedSnapshot({
      root: repoRoot,
      cacheDir: seedCacheDir,
      stateDir: STATE_DIR,
      hash: seedHash,
    })
    restoredSeedSnapshot = restored.restored
    if (restored.restored) {
      process.env.ALOOK_E2E_PREBUILT_DB = "1"
      console.log(`[ui-perf-ci] Restored pre-seeded D1 snapshot (${seedHash.slice(0, 12)})`)
    } else {
      console.log(`[ui-perf-ci] Pre-seeded D1 snapshot ${restored.reason} (${seedHash.slice(0, 12)}); seeding fresh`)
    }
  }

  let exitCode = 1
  try {
    prepareServices()
    await startServices()

    if (seedCacheEnabled && seedHash && !restoredSeedSnapshot) {
      console.log(`[ui-perf-ci] Seeding clean dataset before quiescent D1 snapshot (${seedHash.slice(0, 12)})...`)
      await seedDataset(WEB_URL, repoRoot)
      // Stop wrangler dev before copying .wrangler/state so SQLite flushes and closes WAL cleanly.
      await stopServicesAndRestore({ restore: false })
      const saved = saveUiPerfSeedSnapshot({
        root: repoRoot,
        cacheDir: seedCacheDir,
        stateDir: STATE_DIR,
        hash: seedHash,
      })
      console.log(`[ui-perf-ci] Captured quiescent post-seed D1 snapshot (${saved.hash.slice(0, 12)})`)
      process.env.ALOOK_E2E_PREBUILT_DB = "1"
      const priorState = readLifecycleState(SERVICE_STATE_PATH)
      writeLifecycleState(SERVICE_STATE_PATH, createLifecycleState(priorState?.restorePending ?? false))
      await startServices()
    }

    const outDir = process.env.UI_PERF_OUT_DIR ?? path.resolve(repoRoot, ".ci/ui-perf-check")
    const summaryPath = process.env.GITHUB_STEP_SUMMARY

    exitCode = runUiPerfCheckProcess({ repoRoot, webUrl: WEB_URL, outDir })

    const reportMdPath = path.resolve(outDir, "report.md")
    if (summaryPath && existsSync(reportMdPath)) {
      appendFileSync(summaryPath, `\n${readFileSync(reportMdPath, "utf8")}\n`)
    }
  } finally {
    await stopServicesAndRestore()
  }

  if (exitCode !== 0 && seedCacheEnabled && seedHash && !restoredSeedSnapshot) {
    rmSync(seedSnapshotPaths(seedCacheDir, seedHash).dir, { recursive: true, force: true })
  }

  process.exit(exitCode)
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  main().catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
