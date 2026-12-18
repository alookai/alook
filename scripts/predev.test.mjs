import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { readEnvValue, replaceEnvLine, runPredev } from "./predev.mjs"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

function createFixtureRepo(t) {
  const root = mkdtempSync(join(tmpdir(), "alook-predev-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const examplePaths = [
    "src/web/.dev.vars.example",
    "src/email-worker/.dev.vars.example",
    "src/queue-worker/.dev.vars.example",
    "src/api/.dev.vars.example",
  ]
  for (const relPath of examplePaths) {
    const dest = join(root, relPath)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, readFileSync(resolve(repoRoot, relPath), "utf8"), "utf8")
  }
  return root
}

test("package.json predev uses cross-platform Node script instead of macOS sed -i ''", () => {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
  assert.equal(pkg.scripts.predev, "node scripts/predev.mjs")
  assert.doesNotMatch(pkg.scripts.predev, /\bsed\s+-i\s+''/)
})

test("runPredev generates src/web/.dev.vars and syncs secrets across workers and api", (t) => {
  const root = createFixtureRepo(t)
  const logs = []
  const generated = ["auth+secret/with$special|chars==", "enc+key/with$special|chars=="]
  let idx = 0

  const secrets = runPredev(root, {
    secretGenerator: () => generated[idx++],
    log: (msg) => logs.push(msg),
  })

  assert.equal(secrets.BETTER_AUTH_SECRET, generated[0])
  assert.equal(secrets.ENCRYPTION_KEY, generated[1])
  assert.equal(secrets.ALOOK_PAGE_SERVICE_KEY, "")
  assert.deepEqual(logs, [
    "✓ Generated src/web/.dev.vars (fill in OAuth keys if needed)",
    "✓ Synced dev secrets to email-worker, queue-worker, and api",
  ])

  const webVars = readFileSync(join(root, "src/web/.dev.vars"), "utf8")
  const emailVars = readFileSync(join(root, "src/email-worker/.dev.vars"), "utf8")
  const queueVars = readFileSync(join(root, "src/queue-worker/.dev.vars"), "utf8")
  const apiVars = readFileSync(join(root, "src/api/.dev.vars"), "utf8")

  assert.equal(readEnvValue(webVars, "BETTER_AUTH_SECRET"), generated[0])
  assert.equal(readEnvValue(webVars, "ENCRYPTION_KEY"), generated[1])
  assert.equal(readEnvValue(emailVars, "ENCRYPTION_KEY"), generated[1])
  assert.equal(readEnvValue(queueVars, "ENCRYPTION_KEY"), generated[1])
  assert.equal(readEnvValue(apiVars, "BETTER_AUTH_SECRET"), generated[0])
  assert.equal(readEnvValue(apiVars, "ENCRYPTION_KEY"), generated[1])
  assert.equal(readEnvValue(apiVars, "ALOOK_PAGE_SERVICE_KEY"), "")
})

test("runPredev preserves existing src/web/.dev.vars and syncs updated values on re-run", (t) => {
  const root = createFixtureRepo(t)
  writeFileSync(
    join(root, "src/web/.dev.vars"),
    [
      "BETTER_AUTH_SECRET=existing-auth-secret",
      "ENCRYPTION_KEY=existing-enc-key",
      "GITHUB_CLIENT_ID=keep-my-oauth-id",
      "ALOOK_PAGE_SERVICE_KEY=page-svc-key-123",
    ].join("\n") + "\n",
    "utf8",
  )

  const logs = []
  let generatorCalled = false
  runPredev(root, {
    secretGenerator: () => {
      generatorCalled = true
      return "should-not-be-used"
    },
    log: (msg) => logs.push(msg),
  })

  assert.equal(generatorCalled, false)
  assert.deepEqual(logs, ["✓ Synced dev secrets to email-worker, queue-worker, and api"])

  const webVars = readFileSync(join(root, "src/web/.dev.vars"), "utf8")
  const apiVars = readFileSync(join(root, "src/api/.dev.vars"), "utf8")
  const emailVars = readFileSync(join(root, "src/email-worker/.dev.vars"), "utf8")
  const queueVars = readFileSync(join(root, "src/queue-worker/.dev.vars"), "utf8")

  assert.equal(readEnvValue(webVars, "GITHUB_CLIENT_ID"), "keep-my-oauth-id")
  assert.equal(readEnvValue(apiVars, "BETTER_AUTH_SECRET"), "existing-auth-secret")
  assert.equal(readEnvValue(apiVars, "ENCRYPTION_KEY"), "existing-enc-key")
  assert.equal(readEnvValue(apiVars, "ALOOK_PAGE_SERVICE_KEY"), "page-svc-key-123")
  assert.equal(readEnvValue(emailVars, "ENCRYPTION_KEY"), "existing-enc-key")
  assert.equal(readEnvValue(queueVars, "ENCRYPTION_KEY"), "existing-enc-key")
})

test("replaceEnvLine and readEnvValue handle CRLF line endings cleanly", () => {
  const crlf = "BETTER_AUTH_SECRET=\r\nENCRYPTION_KEY=old\r\n"
  const updated = replaceEnvLine(
    replaceEnvLine(crlf, "BETTER_AUTH_SECRET", "new-auth", { onlyWhenEmpty: true }),
    "ENCRYPTION_KEY",
    "new-enc",
  )
  assert.equal(updated, "BETTER_AUTH_SECRET=new-auth\r\nENCRYPTION_KEY=new-enc\r\n")
  assert.equal(readEnvValue(updated, "BETTER_AUTH_SECRET"), "new-auth")
  assert.equal(readEnvValue(updated, "ENCRYPTION_KEY"), "new-enc")
})
