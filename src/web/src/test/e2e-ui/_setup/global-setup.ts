import { existsSync, mkdirSync, writeFileSync, rmSync } from "fs"
import { resolve } from "path"
import { AUTH_DIR, MANIFEST_PATH, PRESEEDED_AUTH_DIR_NAME, SERVICE_STATE_PATH, STATE_DIR } from "./paths"
import { apiLoginAndSaveState, restorePreseededAuth, seedRunManifestUsers } from "./auth"
import {
  prepareServices,
  startServices,
  stopServicesAndRestore,
  publicStaticQaManifest,
} from "./services"
import { createLifecycleState, writeLifecycleState } from "./service-lifecycle"
import { measureSetupAsync, measureSetupSync } from "./setup-work"

export default async function globalSetup(): Promise<void> {
  publicStaticQaManifest()
  rmSync(AUTH_DIR, { recursive: true, force: true })
  mkdirSync(AUTH_DIR, { recursive: true })
  writeLifecycleState(SERVICE_STATE_PATH, createLifecycleState())

  try {
    measureSetupSync("prepare-services", prepareServices)
    await measureSetupAsync("start-services", startServices)

    if (process.env.ALOOK_E2E_PREBUILT_DB === "1") {
      const preseededDir = resolve(STATE_DIR, PRESEEDED_AUTH_DIR_NAME)
      if (existsSync(preseededDir)) {
        const restored = measureSetupSync("write-manifest", () => {
          const manifest = restorePreseededAuth(preseededDir, AUTH_DIR)
          if (!manifest) throw new Error(`Pre-seeded E2E auth directory is missing manifest.json: ${preseededDir}`)
          writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2))
          return manifest
        })
        if (restored) return
      }
    }

    const stamp = `${process.pid.toString(36)}${Math.floor(process.hrtime()[1] / 1e3).toString(36)}`
    const manifest = await seedRunManifestUsers({
      targetDir: AUTH_DIR,
      stamp,
      seedUser: (key, statePath, index) => measureSetupAsync("prepare-user", () => apiLoginAndSaveState(key, stamp, statePath), index + 1),
    })
    measureSetupSync("write-manifest", () => writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2)))
  } catch (error) {
    await measureSetupAsync("setup-cleanup", stopServicesAndRestore)
    throw error
  }
}
