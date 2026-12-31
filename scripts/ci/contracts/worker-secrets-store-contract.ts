import { resolve } from "node:path"
import { experimental_readRawConfig } from "wrangler"
import { compareCodePoint } from "./ast-scan-helpers"
import { discoverWranglerConfigs } from "./worker-cron-contract"

export const EXPECTED_SECRETS_STORE_ID = "2058cd966d2745b99f5473c12b4b587b"

export const TARGET_WORKER_SECRET_BINDINGS: Readonly<Record<string, readonly string[]>> = {
  "src/api/wrangler.toml": [
    "BETTER_AUTH_SECRET_STORE",
    "ENCRYPTION_KEY_STORE",
    "MEDIA_SIGNING_SECRET_STORE",
  ],
  "src/queue-worker/wrangler.toml": [
    "ENCRYPTION_KEY_STORE",
    "MEDIA_SIGNING_SECRET_STORE",
  ],
  "src/web/wrangler.toml": [
    "MEDIA_SIGNING_SECRET_STORE",
  ],
}

const LEGACY_PLAIN_SECRET_NAMES = new Set([
  "BETTER_AUTH_SECRET",
  "ENCRYPTION_KEY",
  "MEDIA_SIGNING_SECRET",
])

const BANNED_DEPLOYED_VAR_NAMES = new Set([
  "ALOOK_SELF_HOSTED",
  "NODE_ENV",
])

interface RawSecretsStoreEntry {
  binding?: unknown
  store_id?: unknown
  secret_name?: unknown
}

interface RawEnvBlock {
  secrets_store_secrets?: unknown
  vars?: Record<string, unknown>
  d1_databases?: Array<{ binding?: unknown }>
  r2_buckets?: Array<{ binding?: unknown }>
  kv_namespaces?: Array<{ binding?: unknown }>
  services?: Array<{ binding?: unknown }>
  analytics_engine_datasets?: Array<{ binding?: unknown }>
  queues?: { producers?: Array<{ binding?: unknown }> }
  durable_objects?: { bindings?: Array<{ name?: unknown }> }
  send_email?: Array<{ name?: unknown }>
  version_metadata?: { binding?: unknown }
  assets?: { binding?: unknown }
}

interface RawWranglerSecretsConfig extends RawEnvBlock {
  env?: Record<string, RawEnvBlock | undefined>
}

export interface WorkerSecretsStoreReport {
  discoveredConfigs: string[]
  violations: string[]
}

function collectOtherBindingNames(block: RawEnvBlock): Set<string> {
  const names = new Set<string>()
  if (block.vars && typeof block.vars === "object") {
    for (const key of Object.keys(block.vars)) names.add(key)
  }
  for (const list of [
    block.d1_databases,
    block.r2_buckets,
    block.kv_namespaces,
    block.services,
    block.analytics_engine_datasets,
    block.queues?.producers,
  ]) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (typeof entry?.binding === "string") names.add(entry.binding)
    }
  }
  for (const list of [block.durable_objects?.bindings, block.send_email]) {
    if (!Array.isArray(list)) continue
    for (const entry of list) {
      if (typeof entry?.name === "string") names.add(entry.name)
    }
  }
  if (typeof block.version_metadata?.binding === "string") {
    names.add(block.version_metadata.binding)
  }
  if (typeof block.assets?.binding === "string") {
    names.add(block.assets.binding)
  }
  return names
}

function parseEntries(raw: unknown): RawSecretsStoreEntry[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return null
  return raw as RawSecretsStoreEntry[]
}

function checkVarsHygiene(
  label: string,
  vars: Record<string, unknown> | undefined,
  isTargetWorker: boolean,
  violations: string[],
): void {
  if (!vars || typeof vars !== "object") return
  for (const key of Object.keys(vars).sort(compareCodePoint)) {
    if (LEGACY_PLAIN_SECRET_NAMES.has(key) || key.endsWith("_STORE")) {
      violations.push(`${label}: [vars] must not declare secret binding "${key}".`)
    }
    if (isTargetWorker && BANNED_DEPLOYED_VAR_NAMES.has(key)) {
      violations.push(`${label}: [vars] must not declare "${key}" in deployed Worker config.`)
    }
  }
}

function validateEnvSecretsBlock(
  label: string,
  block: RawEnvBlock,
  expectedBindings: readonly string[],
  expectedPrefix: "PROD_" | "STAGING_",
  violations: string[],
): void {
  const entries = parseEntries(block.secrets_store_secrets)
  if (entries === null) {
    violations.push(`${label}: secrets_store_secrets must be an array.`)
    return
  }

  const otherBindings = collectOtherBindingNames(block)
  const seen = new Map<string, string>()

  for (const entry of entries) {
    const binding = typeof entry?.binding === "string" ? entry.binding : ""
    const storeId = typeof entry?.store_id === "string" ? entry.store_id : ""
    const secretName = typeof entry?.secret_name === "string" ? entry.secret_name : ""

    if (!binding) {
      violations.push(`${label}: secrets_store_secrets entry is missing string "binding".`)
      continue
    }
    if (seen.has(binding)) {
      violations.push(`${label}: duplicate secrets_store_secrets binding "${binding}".`)
    }
    seen.set(binding, secretName)

    if (LEGACY_PLAIN_SECRET_NAMES.has(binding) || !binding.endsWith("_STORE")) {
      violations.push(
        `${label}: binding "${binding}" must use distinct *_STORE naming without legacy collision.`,
      )
    }
    if (otherBindings.has(binding)) {
      violations.push(`${label}: binding "${binding}" collides with another Wrangler binding.`)
    }
    if (storeId !== EXPECTED_SECRETS_STORE_ID) {
      violations.push(
        `${label}: binding "${binding}" has store_id "${storeId}" (expected "${EXPECTED_SECRETS_STORE_ID}").`,
      )
    }
    const baseName = binding.replace(/_STORE$/, "")
    const expectedSecretName = `${expectedPrefix}${baseName}`
    if (secretName !== expectedSecretName) {
      violations.push(
        `${label}: binding "${binding}" has secret_name "${secretName}" (expected "${expectedSecretName}").`,
      )
    }
  }

  const actualNames = [...seen.keys()].sort(compareCodePoint)
  const expectedSorted = [...expectedBindings].sort(compareCodePoint)
  for (const missing of expectedSorted.filter((name) => !seen.has(name))) {
    violations.push(`${label}: missing required secrets_store_secrets binding "${missing}".`)
  }
  for (const extra of actualNames.filter((name) => !expectedSorted.includes(name))) {
    violations.push(`${label}: unexpected secrets_store_secrets binding "${extra}".`)
  }
}

export function validateWorkerSecretsStoreContracts(
  root: string,
  options?: { scanSubdir?: string },
): WorkerSecretsStoreReport {
  const discoveredConfigs = discoverWranglerConfigs(root, options?.scanSubdir ?? "src")
  const violations: string[] = []
  const discoveredSet = new Set(discoveredConfigs)

  for (const requiredConfig of Object.keys(TARGET_WORKER_SECRET_BINDINGS).sort(compareCodePoint)) {
    if (!discoveredSet.has(requiredConfig)) {
      violations.push(`${requiredConfig}: required target Worker Wrangler config was not found.`)
    }
  }

  for (const relConfig of discoveredConfigs) {
    const fullConfig = resolve(root, relConfig)
    let rawConfig: RawWranglerSecretsConfig
    try {
      rawConfig = experimental_readRawConfig({ config: fullConfig }).rawConfig as RawWranglerSecretsConfig
    } catch (error) {
      violations.push(
        `${relConfig}: failed to parse Wrangler config (${error instanceof Error ? error.message : String(error)}).`,
      )
      continue
    }

    const expectedBindings = TARGET_WORKER_SECRET_BINDINGS[relConfig]
    const isTargetWorker = expectedBindings !== undefined

    checkVarsHygiene(relConfig, rawConfig.vars, isTargetWorker, violations)

    if (isTargetWorker) {
      validateEnvSecretsBlock(relConfig, rawConfig, expectedBindings, "PROD_", violations)

      const staging = rawConfig.env?.staging
      if (!staging || typeof staging !== "object") {
        violations.push(`${relConfig}: missing [env.staging] section for staging Secrets Store isolation.`)
      } else {
        checkVarsHygiene(`${relConfig} [env.staging]`, staging.vars, true, violations)
        validateEnvSecretsBlock(
          `${relConfig} [env.staging]`,
          staging,
          expectedBindings,
          "STAGING_",
          violations,
        )
      }
    } else {
      const topEntries = parseEntries(rawConfig.secrets_store_secrets)
      if (topEntries === null || topEntries.length > 0) {
        violations.push(
          `${relConfig}: non-target Worker must not bind secrets_store_secrets without updating contract.`,
        )
      }
    }

    if (rawConfig.env && typeof rawConfig.env === "object") {
      for (const envName of Object.keys(rawConfig.env).sort(compareCodePoint)) {
        if (isTargetWorker && envName === "staging") continue
        const envBlock = rawConfig.env[envName]
        if (!envBlock || typeof envBlock !== "object") continue
        const envLabel = `${relConfig} [env.${envName}]`
        checkVarsHygiene(envLabel, envBlock.vars, isTargetWorker, violations)
        const envEntries = parseEntries(envBlock.secrets_store_secrets)
        if (envEntries === null) {
          violations.push(`${envLabel}: secrets_store_secrets must be an array.`)
          continue
        }
        if (!isTargetWorker && envEntries.length > 0) {
          violations.push(
            `${envLabel}: non-target Worker must not bind secrets_store_secrets without updating contract.`,
          )
          continue
        }
        for (const entry of envEntries) {
          if (typeof entry?.secret_name === "string" && entry.secret_name.startsWith("PROD_")) {
            violations.push(`${envLabel}: non-prod environment must not bind "${entry.secret_name}".`)
          }
        }
      }
    }
  }

  return { discoveredConfigs, violations }
}
