#!/usr/bin/env tsx
/**
 * CI entry point for the Alook UI Performance Budget Gate.
 *
 * Boots the exact prebuilt production OpenNext stack via the shared E2E service
 * lifecycle (`ALOOK_E2E_PREBUILT=1`), runs the 12-scenario production benchmark
 * with `--check-budgets`, writes the Markdown table to `GITHUB_STEP_SUMMARY`,
 * and guarantees clean teardown.
 */

import { spawnSync } from "node:child_process"
import { mkdirSync, rmSync } from "node:fs"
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

    const sha = (process.env.GITHUB_SHA ?? "local").slice(0, 9)
    const runs = process.env.UI_PERF_RUNS ?? "3"
    const outPath = process.env.UI_PERF_OUT ?? path.resolve(import.meta.dirname, "../../../.ci/ui-perf-report.json")
    const summaryPath = process.env.GITHUB_STEP_SUMMARY

    const args = [
      "scripts/benchmark-ui-perf.ts",
      "--url",
      WEB_URL,
      "--label",
      `ci@${sha}`,
      "--engines",
      "chromium",
      "--runs",
      runs,
      "--out",
      outPath,
      "--check-budgets",
    ]
    if (summaryPath) {
      args.push("--summary-out", summaryPath)
    }

    const res = spawnSync("pnpm", ["exec", "tsx", ...args], {
      cwd: path.resolve(import.meta.dirname, ".."),
      stdio: "inherit",
      env: process.env,
    })
    if (res.error) throw res.error
    exitCode = res.status ?? 1
  } finally {
    await stopServicesAndRestore()
  }

  process.exit(exitCode)
}

main().catch((err: unknown) => {
  console.error(err)
  process.exit(1)
})
