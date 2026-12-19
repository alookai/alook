import { randomBytes } from "node:crypto"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const WEB_VARS = "src/web/.dev.vars"
const WEB_EXAMPLE = "src/web/.dev.vars.example"

const SYNC_TARGETS = [
  {
    target: "src/email-worker/.dev.vars",
    example: "src/email-worker/.dev.vars.example",
    keys: ["ENCRYPTION_KEY"],
  },
  {
    target: "src/queue-worker/.dev.vars",
    example: "src/queue-worker/.dev.vars.example",
    keys: ["ENCRYPTION_KEY"],
  },
  {
    target: "src/api/.dev.vars",
    example: "src/api/.dev.vars.example",
    keys: ["BETTER_AUTH_SECRET", "ENCRYPTION_KEY", "ALOOK_PAGE_SERVICE_KEY"],
  },
]

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function generateSecret() {
  return randomBytes(32).toString("base64")
}

export function readEnvValue(content, key) {
  const match = content.match(new RegExp(`^${escapeRegExp(key)}=([^\\r\\n]*)`, "m"))
  return match ? match[1] : ""
}

export function replaceEnvLine(content, key, value, { onlyWhenEmpty = false } = {}) {
  const pattern = onlyWhenEmpty
    ? new RegExp(`^(${escapeRegExp(key)}=)(\\r?)$`, "m")
    : new RegExp(`^(${escapeRegExp(key)}=)[^\\r\\n]*(\\r?)$`, "m")
  return content.replace(pattern, (_match, prefix, cr) => `${prefix}${value}${cr}`)
}

export function runPredev(
  rootDir = repoRoot,
  { secretGenerator = generateSecret, log = console.log } = {},
) {
  const webVarsPath = resolve(rootDir, WEB_VARS)
  const webExamplePath = resolve(rootDir, WEB_EXAMPLE)

  const created = !existsSync(webVarsPath)
  if (created) {
    copyFileSync(webExamplePath, webVarsPath)
  }

  const original = readFileSync(webVarsPath, "utf8")
  let webContent = original
  for (const key of ["BETTER_AUTH_SECRET", "ENCRYPTION_KEY"]) {
    if (!readEnvValue(webContent, key)) {
      webContent = replaceEnvLine(webContent, key, secretGenerator(), {
        onlyWhenEmpty: true,
      })
    }
  }
  if (webContent !== original) {
    writeFileSync(webVarsPath, webContent, "utf8")
  }
  if (created) {
    log("✓ Generated src/web/.dev.vars (fill in OAuth keys if needed)")
  }

  const secrets = {
    ENCRYPTION_KEY: readEnvValue(webContent, "ENCRYPTION_KEY"),
    BETTER_AUTH_SECRET: readEnvValue(webContent, "BETTER_AUTH_SECRET"),
    ALOOK_PAGE_SERVICE_KEY: readEnvValue(webContent, "ALOOK_PAGE_SERVICE_KEY"),
  }

  for (const { target, example, keys } of SYNC_TARGETS) {
    const targetPath = resolve(rootDir, target)
    const examplePath = resolve(rootDir, example)
    if (!existsSync(targetPath)) {
      copyFileSync(examplePath, targetPath)
    }
    let content = readFileSync(targetPath, "utf8")
    for (const key of keys) {
      content = replaceEnvLine(content, key, secrets[key])
    }
    writeFileSync(targetPath, content, "utf8")
  }

  log("✓ Synced dev secrets to email-worker, queue-worker, and api")
  return secrets
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPredev()
}
