import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import {
  writeApiFixtureEnv,
  writeQueueWorkerFixtureEnv,
  writeUiFixtureEnv,
} from "./write-ui-fixture-env.mjs"

it("writes the exact UI, API, and queue-worker build inputs consumed by artifact verifiers", () => {
  const directory = mkdtempSync(join(tmpdir(), "alook-ui-fixture-"))
  try {
    const webPath = join(directory, "web.dev.vars")
    const apiPath = join(directory, "api.dev.vars")
    const queuePath = join(directory, "queue-worker.dev.vars")
    writeUiFixtureEnv(webPath)
    writeApiFixtureEnv(apiPath)
    writeQueueWorkerFixtureEnv(queuePath)
    const expected = [
      "BETTER_AUTH_SECRET=ci-e2e-ui-secret",
      "BETTER_AUTH_URL=http://localhost:3000",
      "ENCRYPTION_KEY=ci-e2e-encryption-key-32chars!!",
      "DEV_WS_DO_URL=http://localhost:3000",
      "NODE_ENV=development",
      "",
    ].join("\n")
    const expectedQueue = [
      "NODE_ENV=development",
      "ENCRYPTION_KEY=ci-e2e-encryption-key-32chars!!",
      "MEDIA_SIGNING_SECRET=ci-e2e-media-signing-secret",
      "ALOOK_PUBLIC_URL=http://localhost:3000",
      "",
    ].join("\n")
    expect(readFileSync(webPath, "utf8")).toBe(expected)
    expect(readFileSync(apiPath, "utf8")).toBe(expected)
    expect(readFileSync(queuePath, "utf8")).toBe(expectedQueue)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
