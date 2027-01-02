import { writeFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

const UI_FIXTURE_ENV = [
  "BETTER_AUTH_SECRET=ci-e2e-ui-secret",
  "BETTER_AUTH_URL=http://localhost:3000",
  "ENCRYPTION_KEY=ci-e2e-encryption-key-32chars!!",
  "DEV_WS_DO_URL=http://localhost:3000",
  "NODE_ENV=development",
  "",
].join("\n")

const QUEUE_WORKER_FIXTURE_ENV = [
  "NODE_ENV=development",
  "ENCRYPTION_KEY=ci-e2e-encryption-key-32chars!!",
  "MEDIA_SIGNING_SECRET=ci-e2e-media-signing-secret",
  "ALOOK_PUBLIC_URL=http://localhost:3000",
  "",
].join("\n")

export function writeUiFixtureEnv(
  path = fileURLToPath(new URL("../../../src/web/.dev.vars", import.meta.url)),
) {
  writeFileSync(path, UI_FIXTURE_ENV)
}

export function writeApiFixtureEnv(
  path = fileURLToPath(new URL("../../../src/api/.dev.vars", import.meta.url)),
) {
  writeFileSync(path, UI_FIXTURE_ENV)
}

export function writeQueueWorkerFixtureEnv(
  path = fileURLToPath(new URL("../../../src/queue-worker/.dev.vars", import.meta.url)),
) {
  writeFileSync(path, QUEUE_WORKER_FIXTURE_ENV)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeUiFixtureEnv()
  writeApiFixtureEnv()
  writeQueueWorkerFixtureEnv()
}
