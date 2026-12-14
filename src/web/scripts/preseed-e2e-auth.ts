#!/usr/bin/env tsx
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { seedRunManifestUsers } from "../src/test/e2e-ui/_setup/auth"
import { AUTH_DIR, PRESEEDED_AUTH_DIR_NAME, SERVICE_STATE_PATH, STATE_DIR } from "../src/test/e2e-ui/_setup/paths"
import { createLifecycleState, writeLifecycleState } from "../src/test/e2e-ui/_setup/service-lifecycle"
import { prepareServices, startServices, stopServicesAndRestore } from "../src/test/e2e-ui/_setup/services"
import { USER_KEYS } from "../src/test/e2e-ui/_setup/users"

async function main() {
  process.env.ALOOK_E2E_PREBUILT = "1"
  process.env.ALOOK_E2E_PREBUILT_DB = "1"
  process.env.ALOOK_E2E_ZONES = JSON.stringify(["web", "api"])

  const preseededDir = resolve(STATE_DIR, PRESEEDED_AUTH_DIR_NAME)
  for (const dir of [AUTH_DIR, preseededDir]) {
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
  }
  writeLifecycleState(SERVICE_STATE_PATH, createLifecycleState())

  try {
    prepareServices()
    await startServices()
    const manifest = await seedRunManifestUsers({ targetDir: preseededDir, stamp: "preseeded" })
    writeFileSync(resolve(preseededDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(`[preseed-e2e-auth] Pre-seeded ${USER_KEYS.length} users into ${preseededDir}`)
  } finally {
    await stopServicesAndRestore()
    rmSync(AUTH_DIR, { recursive: true, force: true })
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
