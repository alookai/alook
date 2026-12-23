import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { readEnvValue, replaceEnvLine, runPredev } from "../../predev.mjs"

const repoRoot = resolve(import.meta.dirname, "../../..")
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function createFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "alook-predev-"))
  tempDirs.push(root)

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

describe("predev", () => {
  it("package.json predev uses cross-platform Node script instead of macOS sed -i ''", () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"))
    expect(pkg.scripts.predev).toBe("node scripts/predev.mjs")
    expect(pkg.scripts.predev).not.toMatch(/\bsed\s+-i\s+''/)
  })

  it("runPredev generates src/web/.dev.vars and syncs secrets across workers and api", () => {
    const root = createFixtureRepo()
    const logs: string[] = []
    const generated = ["auth+secret/with$special|chars==", "enc+key/with$special|chars=="]
    let idx = 0

    const secrets = runPredev(root, {
      secretGenerator: () => generated[idx++],
      log: (msg: string) => logs.push(msg),
    })

    expect(secrets.BETTER_AUTH_SECRET).toBe(generated[0])
    expect(secrets.ENCRYPTION_KEY).toBe(generated[1])
    expect(secrets.ALOOK_PAGE_SERVICE_KEY).toBe("")
    expect(logs).toEqual([
      "✓ Generated src/web/.dev.vars (fill in OAuth keys if needed)",
      "✓ Synced dev secrets to email-worker, queue-worker, and api",
    ])

    const webVars = readFileSync(join(root, "src/web/.dev.vars"), "utf8")
    const emailVars = readFileSync(join(root, "src/email-worker/.dev.vars"), "utf8")
    const queueVars = readFileSync(join(root, "src/queue-worker/.dev.vars"), "utf8")
    const apiVars = readFileSync(join(root, "src/api/.dev.vars"), "utf8")

    expect(readEnvValue(webVars, "BETTER_AUTH_SECRET")).toBe(generated[0])
    expect(readEnvValue(webVars, "ENCRYPTION_KEY")).toBe(generated[1])
    expect(readEnvValue(emailVars, "ENCRYPTION_KEY")).toBe(generated[1])
    expect(readEnvValue(queueVars, "ENCRYPTION_KEY")).toBe(generated[1])
    expect(readEnvValue(apiVars, "BETTER_AUTH_SECRET")).toBe(generated[0])
    expect(readEnvValue(apiVars, "ENCRYPTION_KEY")).toBe(generated[1])
    expect(readEnvValue(apiVars, "ALOOK_PAGE_SERVICE_KEY")).toBe("")
  })

  it("runPredev preserves existing src/web/.dev.vars and syncs updated values on re-run", () => {
    const root = createFixtureRepo()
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

    const logs: string[] = []
    let generatorCalled = false
    runPredev(root, {
      secretGenerator: () => {
        generatorCalled = true
        return "should-not-be-used"
      },
      log: (msg: string) => logs.push(msg),
    })

    expect(generatorCalled).toBe(false)
    expect(logs).toEqual(["✓ Synced dev secrets to email-worker, queue-worker, and api"])

    const webVars = readFileSync(join(root, "src/web/.dev.vars"), "utf8")
    const apiVars = readFileSync(join(root, "src/api/.dev.vars"), "utf8")
    const emailVars = readFileSync(join(root, "src/email-worker/.dev.vars"), "utf8")
    const queueVars = readFileSync(join(root, "src/queue-worker/.dev.vars"), "utf8")

    expect(readEnvValue(webVars, "GITHUB_CLIENT_ID")).toBe("keep-my-oauth-id")
    expect(readEnvValue(apiVars, "BETTER_AUTH_SECRET")).toBe("existing-auth-secret")
    expect(readEnvValue(apiVars, "ENCRYPTION_KEY")).toBe("existing-enc-key")
    expect(readEnvValue(apiVars, "ALOOK_PAGE_SERVICE_KEY")).toBe("page-svc-key-123")
    expect(readEnvValue(emailVars, "ENCRYPTION_KEY")).toBe("existing-enc-key")
    expect(readEnvValue(queueVars, "ENCRYPTION_KEY")).toBe("existing-enc-key")
  })

  it("runPredev fills empty secrets in an existing src/web/.dev.vars and syncs them", () => {
    const root = createFixtureRepo()
    writeFileSync(
      join(root, "src/web/.dev.vars"),
      readFileSync(join(root, "src/web/.dev.vars.example"), "utf8"),
      "utf8",
    )

    const logs: string[] = []
    const generated = ["filled-auth-secret", "filled-enc-key"]
    let idx = 0

    const secrets = runPredev(root, {
      secretGenerator: () => generated[idx++],
      log: (msg: string) => logs.push(msg),
    })

    expect(idx).toBe(2)
    expect(secrets.BETTER_AUTH_SECRET).toBe("filled-auth-secret")
    expect(secrets.ENCRYPTION_KEY).toBe("filled-enc-key")
    expect(logs).toEqual(["✓ Synced dev secrets to email-worker, queue-worker, and api"])

    const webVars = readFileSync(join(root, "src/web/.dev.vars"), "utf8")
    const apiVars = readFileSync(join(root, "src/api/.dev.vars"), "utf8")
    const emailVars = readFileSync(join(root, "src/email-worker/.dev.vars"), "utf8")
    const queueVars = readFileSync(join(root, "src/queue-worker/.dev.vars"), "utf8")

    expect(readEnvValue(webVars, "BETTER_AUTH_SECRET")).toBe("filled-auth-secret")
    expect(readEnvValue(webVars, "ENCRYPTION_KEY")).toBe("filled-enc-key")
    expect(readEnvValue(apiVars, "BETTER_AUTH_SECRET")).toBe("filled-auth-secret")
    expect(readEnvValue(apiVars, "ENCRYPTION_KEY")).toBe("filled-enc-key")
    expect(readEnvValue(emailVars, "ENCRYPTION_KEY")).toBe("filled-enc-key")
    expect(readEnvValue(queueVars, "ENCRYPTION_KEY")).toBe("filled-enc-key")

    // Re-running after fill is idempotent and never regenerates secrets.
    const rerunSecrets = runPredev(root, {
      secretGenerator: () => generated[idx++],
      log: () => {},
    })
    expect(idx).toBe(2)
    expect(rerunSecrets.BETTER_AUTH_SECRET).toBe("filled-auth-secret")
    expect(rerunSecrets.ENCRYPTION_KEY).toBe("filled-enc-key")
  })

  it("runPredev fills only the missing secret when one secret already exists in src/web/.dev.vars", () => {
    const root = createFixtureRepo()
    writeFileSync(
      join(root, "src/web/.dev.vars"),
      [
        "BETTER_AUTH_SECRET=keep-existing-auth",
        "ENCRYPTION_KEY=",
        "GITHUB_CLIENT_ID=keep-oauth-id",
        "ALOOK_PAGE_SERVICE_KEY=svc-key-1",
      ].join("\n") + "\n",
      "utf8",
    )

    const generated = ["only-missing-enc-key"]
    let calls = 0

    const secrets = runPredev(root, {
      secretGenerator: () => generated[calls++],
      log: () => {},
    })

    expect(calls).toBe(1)
    expect(secrets.BETTER_AUTH_SECRET).toBe("keep-existing-auth")
    expect(secrets.ENCRYPTION_KEY).toBe("only-missing-enc-key")

    const webVars = readFileSync(join(root, "src/web/.dev.vars"), "utf8")
    const apiVars = readFileSync(join(root, "src/api/.dev.vars"), "utf8")
    const emailVars = readFileSync(join(root, "src/email-worker/.dev.vars"), "utf8")
    const queueVars = readFileSync(join(root, "src/queue-worker/.dev.vars"), "utf8")

    expect(readEnvValue(webVars, "BETTER_AUTH_SECRET")).toBe("keep-existing-auth")
    expect(readEnvValue(webVars, "ENCRYPTION_KEY")).toBe("only-missing-enc-key")
    expect(readEnvValue(webVars, "GITHUB_CLIENT_ID")).toBe("keep-oauth-id")
    expect(readEnvValue(apiVars, "BETTER_AUTH_SECRET")).toBe("keep-existing-auth")
    expect(readEnvValue(apiVars, "ENCRYPTION_KEY")).toBe("only-missing-enc-key")
    expect(readEnvValue(apiVars, "ALOOK_PAGE_SERVICE_KEY")).toBe("svc-key-1")
    expect(readEnvValue(emailVars, "ENCRYPTION_KEY")).toBe("only-missing-enc-key")
    expect(readEnvValue(queueVars, "ENCRYPTION_KEY")).toBe("only-missing-enc-key")
  })

  it("replaceEnvLine and readEnvValue handle CRLF line endings cleanly", () => {
    const crlf = "BETTER_AUTH_SECRET=\r\nENCRYPTION_KEY=old\r\n"
    const updated = replaceEnvLine(
      replaceEnvLine(crlf, "BETTER_AUTH_SECRET", "new-auth", { onlyWhenEmpty: true }),
      "ENCRYPTION_KEY",
      "new-enc",
    )
    expect(updated).toBe("BETTER_AUTH_SECRET=new-auth\r\nENCRYPTION_KEY=new-enc\r\n")
    expect(readEnvValue(updated, "BETTER_AUTH_SECRET")).toBe("new-auth")
    expect(readEnvValue(updated, "ENCRYPTION_KEY")).toBe("new-enc")
  })
})
