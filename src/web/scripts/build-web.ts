import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { buildTypecheckEnv } from "../../../scripts/ci/runners/run-web-typecheck.mjs"
import { ensureParaglide } from "./ensure-paraglide.mjs"

const webRoot = fileURLToPath(new URL("../", import.meta.url))
ensureParaglide(webRoot)
const result = spawnSync(process.execPath, [createRequire(import.meta.url).resolve("next/dist/bin/next"), "build"], {
  cwd: webRoot,
  stdio: "inherit",
  env: { ...buildTypecheckEnv(process.env), ALOOK_WEB_BUILD_ID: randomUUID() },
})
if (result.error) throw result.error
if (result.status !== 0) process.exitCode = result.status ?? 1
else {
  Object.assign(process.env, { NODE_ENV: "production" })
  void import("./stage-service-worker")
    .then(async ({ stageServiceWorker }) => {
      await stageServiceWorker(webRoot)
      const { verifyLandingBudget } = await import("./verify-landing-budget")
      verifyLandingBudget(webRoot)
      const { verifyCommunityBudget } = await import("./verify-community-budget")
      verifyCommunityBudget(webRoot)
    })
    .catch(error => { console.error(error); process.exitCode = 1 })
}
