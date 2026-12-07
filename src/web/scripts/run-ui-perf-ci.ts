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
import { AUTH_DIR, SERVICE_STATE_PATH, WEB_URL } from "../src/test/e2e-ui/_setup/paths"
import { createLifecycleState, writeLifecycleState } from "../src/test/e2e-ui/_setup/service-lifecycle"
import { prepareServices, startServices, stopServicesAndRestore } from "../src/test/e2e-ui/_setup/services"

async function main() {
  rmSync(AUTH_DIR, { recursive: true, force: true })
  mkdirSync(AUTH_DIR, { recursive: true })
  writeLifecycleState(SERVICE_STATE_PATH, createLifecycleState())

  let exitCode = 1
  try {
    prepareServices()
    await startServices()

    const repoRoot = path.resolve(import.meta.dirname, "../../..")
    const outDir = process.env.UI_PERF_OUT_DIR ?? path.resolve(repoRoot, ".ci/ui-perf-check")
    const summaryPath = process.env.GITHUB_STEP_SUMMARY

    const res = spawnSync(
      process.execPath,
      [
        path.resolve(repoRoot, "scripts/ui-perf-check/run.mjs"),
        "--runtime",
        "--require-complete",
        "--web-url",
        WEB_URL,
        "--out-dir",
        outDir,
      ],
      {
        cwd: repoRoot,
        stdio: "inherit",
        env: process.env,
      },
    )
    if (res.error) throw res.error
    exitCode = res.status ?? 1

    const reportMdPath = path.resolve(outDir, "report.md")
    if (summaryPath && existsSync(reportMdPath)) {
      appendFileSync(summaryPath, `\n${readFileSync(reportMdPath, "utf8")}\n`)
    }
  } finally {
    await stopServicesAndRestore()
  }

  process.exit(exitCode)
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
