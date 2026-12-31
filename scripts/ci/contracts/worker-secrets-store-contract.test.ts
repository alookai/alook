import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  EXPECTED_SECRETS_STORE_ID,
  validateWorkerSecretsStoreContracts,
} from "./worker-secrets-store-contract"

const root = resolve(import.meta.dirname, "../../..")

function withTempWorkspace(run: (workspace: string) => void): void {
  const dir = mkdtempSync(resolve(tmpdir(), "worker-secrets-store-contract-"))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeFixture(rootDir: string, relPath: string, content: string): void {
  const full = resolve(rootDir, relPath)
  mkdirSync(resolve(full, ".."), { recursive: true })
  writeFileSync(full, content, "utf8")
}

function validTargetConfigs(dir: string): void {
  writeFixture(
    dir,
    "src/web/wrangler.toml",
    [
      'name = "alook-web"',
      'main = "custom-worker.ts"',
      "[[secrets_store_secrets]]",
      'binding = "MEDIA_SIGNING_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "PROD_MEDIA_SIGNING_SECRET"',
      "[env.staging]",
      'name = "alook-web-staging"',
      "[[env.staging.secrets_store_secrets]]",
      'binding = "MEDIA_SIGNING_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "STAGING_MEDIA_SIGNING_SECRET"',
      "",
    ].join("\n"),
  )
  writeFixture(
    dir,
    "src/api/wrangler.toml",
    [
      'name = "alook-api"',
      'main = "src/index.ts"',
      "[[secrets_store_secrets]]",
      'binding = "MEDIA_SIGNING_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "PROD_MEDIA_SIGNING_SECRET"',
      "[[secrets_store_secrets]]",
      'binding = "BETTER_AUTH_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "PROD_BETTER_AUTH_SECRET"',
      "[[secrets_store_secrets]]",
      'binding = "ENCRYPTION_KEY_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "PROD_ENCRYPTION_KEY"',
      "[env.staging]",
      'name = "alook-api-staging"',
      "[[env.staging.secrets_store_secrets]]",
      'binding = "MEDIA_SIGNING_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "STAGING_MEDIA_SIGNING_SECRET"',
      "[[env.staging.secrets_store_secrets]]",
      'binding = "BETTER_AUTH_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "STAGING_BETTER_AUTH_SECRET"',
      "[[env.staging.secrets_store_secrets]]",
      'binding = "ENCRYPTION_KEY_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "STAGING_ENCRYPTION_KEY"',
      "",
    ].join("\n"),
  )
  writeFixture(
    dir,
    "src/queue-worker/wrangler.toml",
    [
      'name = "alook-queue-worker"',
      'main = "src/index.ts"',
      "[[secrets_store_secrets]]",
      'binding = "MEDIA_SIGNING_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "PROD_MEDIA_SIGNING_SECRET"',
      "[[secrets_store_secrets]]",
      'binding = "ENCRYPTION_KEY_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "PROD_ENCRYPTION_KEY"',
      "[env.staging]",
      'name = "alook-queue-worker-staging"',
      "[[env.staging.secrets_store_secrets]]",
      'binding = "MEDIA_SIGNING_SECRET_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "STAGING_MEDIA_SIGNING_SECRET"',
      "[[env.staging.secrets_store_secrets]]",
      'binding = "ENCRYPTION_KEY_STORE"',
      `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
      'secret_name = "STAGING_ENCRYPTION_KEY"',
      "",
    ].join("\n"),
  )
}

describe("repo-wide Worker Cloudflare Secrets Store isolation contract", () => {
  it("enforces store_id, per-worker bindings, prod/staging isolation, and vars hygiene across all 10 Workers", () => {
    const report = validateWorkerSecretsStoreContracts(root)
    expect(report.discoveredConfigs).toEqual([
      "src/api/wrangler.toml",
      "src/email-worker/wrangler.toml",
      "src/page-host/wrangler.jsonc",
      "src/queue-worker/wrangler.toml",
      "src/release-host/wrangler.jsonc",
      "src/web/auth/wrangler.toml",
      "src/web/blog/wrangler.toml",
      "src/web/discord/wrangler.toml",
      "src/web/wrangler.toml",
      "src/ws-do/wrangler.toml",
    ])
    expect(report.violations).toEqual([])
  })

  it("rejects prod/staging cross-wiring, wrong store_id, missing staging bindings, legacy collisions, and banned vars", () => {
    withTempWorkspace((dir) => {
      validTargetConfigs(dir)
      // Cross-wire web: STAGING_* in prod, PROD_* in staging, plus banned NODE_ENV var
      writeFixture(
        dir,
        "src/web/wrangler.toml",
        [
          'name = "alook-web"',
          'main = "custom-worker.ts"',
          "[vars]",
          'NODE_ENV = "development"',
          'MEDIA_SIGNING_SECRET = "leaked-var"',
          "[[secrets_store_secrets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          'store_id = "00000000000000000000000000000000"',
          'secret_name = "STAGING_MEDIA_SIGNING_SECRET"',
          "[env.staging]",
          'name = "alook-web-staging"',
          "[env.staging.vars]",
          'ALOOK_SELF_HOSTED = "1"',
          "[[env.staging.secrets_store_secrets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_MEDIA_SIGNING_SECRET"',
          "",
        ].join("\n"),
      )
      // Queue worker: missing staging binding + legacy collision binding name
      writeFixture(
        dir,
        "src/queue-worker/wrangler.toml",
        [
          'name = "alook-queue-worker"',
          'main = "src/index.ts"',
          "[[secrets_store_secrets]]",
          'binding = "ENCRYPTION_KEY"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_ENCRYPTION_KEY"',
          "[[secrets_store_secrets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_MEDIA_SIGNING_SECRET"',
          "[env.staging]",
          'name = "alook-queue-worker-staging"',
          "[[env.staging.secrets_store_secrets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "STAGING_MEDIA_SIGNING_SECRET"',
          "",
        ].join("\n"),
      )
      // Unauthorized non-target Worker binding
      writeFixture(
        dir,
        "src/email-worker/wrangler.toml",
        [
          'name = "alook-email-worker"',
          'main = "src/index.ts"',
          "[[secrets_store_secrets]]",
          'binding = "ENCRYPTION_KEY_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_ENCRYPTION_KEY"',
          "",
        ].join("\n"),
      )

      const report = validateWorkerSecretsStoreContracts(dir)
      expect(report.violations).toEqual(expect.arrayContaining([
        'src/email-worker/wrangler.toml: non-target Worker must not bind secrets_store_secrets without updating contract.',
        'src/queue-worker/wrangler.toml: binding "ENCRYPTION_KEY" must use distinct *_STORE naming without legacy collision.',
        'src/queue-worker/wrangler.toml: missing required secrets_store_secrets binding "ENCRYPTION_KEY_STORE".',
        'src/queue-worker/wrangler.toml: unexpected secrets_store_secrets binding "ENCRYPTION_KEY".',
        'src/queue-worker/wrangler.toml [env.staging]: missing required secrets_store_secrets binding "ENCRYPTION_KEY_STORE".',
        'src/web/wrangler.toml: [vars] must not declare secret binding "MEDIA_SIGNING_SECRET".',
        'src/web/wrangler.toml: [vars] must not declare "NODE_ENV" in deployed Worker config.',
        `src/web/wrangler.toml: binding "MEDIA_SIGNING_SECRET_STORE" has store_id "00000000000000000000000000000000" (expected "${EXPECTED_SECRETS_STORE_ID}").`,
        'src/web/wrangler.toml: binding "MEDIA_SIGNING_SECRET_STORE" has secret_name "STAGING_MEDIA_SIGNING_SECRET" (expected "PROD_MEDIA_SIGNING_SECRET").',
        'src/web/wrangler.toml [env.staging]: [vars] must not declare "ALOOK_SELF_HOSTED" in deployed Worker config.',
        'src/web/wrangler.toml [env.staging]: binding "MEDIA_SIGNING_SECRET_STORE" has secret_name "PROD_MEDIA_SIGNING_SECRET" (expected "STAGING_MEDIA_SIGNING_SECRET").',
      ]))
    })
  })

  it("rejects non-staging custom env referencing PROD_* secrets and binding collisions with R2/vars", () => {
    withTempWorkspace((dir) => {
      validTargetConfigs(dir)
      writeFixture(
        dir,
        "src/api/wrangler.toml",
        [
          'name = "alook-api"',
          'main = "src/index.ts"',
          "[[r2_buckets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          'bucket_name = "clash"',
          "[[secrets_store_secrets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_MEDIA_SIGNING_SECRET"',
          "[[secrets_store_secrets]]",
          'binding = "BETTER_AUTH_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_BETTER_AUTH_SECRET"',
          "[[secrets_store_secrets]]",
          'binding = "ENCRYPTION_KEY_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_ENCRYPTION_KEY"',
          "[env.staging]",
          'name = "alook-api-staging"',
          "[[env.staging.secrets_store_secrets]]",
          'binding = "MEDIA_SIGNING_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "STAGING_MEDIA_SIGNING_SECRET"',
          "[[env.staging.secrets_store_secrets]]",
          'binding = "BETTER_AUTH_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "STAGING_BETTER_AUTH_SECRET"',
          "[[env.staging.secrets_store_secrets]]",
          'binding = "ENCRYPTION_KEY_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "STAGING_ENCRYPTION_KEY"',
          "[env.preview]",
          'name = "alook-api-preview"',
          "[[env.preview.secrets_store_secrets]]",
          'binding = "BETTER_AUTH_SECRET_STORE"',
          `store_id = "${EXPECTED_SECRETS_STORE_ID}"`,
          'secret_name = "PROD_BETTER_AUTH_SECRET"',
          "",
        ].join("\n"),
      )

      const report = validateWorkerSecretsStoreContracts(dir)
      expect(report.violations).toEqual([
        'src/api/wrangler.toml: binding "MEDIA_SIGNING_SECRET_STORE" collides with another Wrangler binding.',
        'src/api/wrangler.toml [env.preview]: non-prod environment must not bind "PROD_BETTER_AUTH_SECRET".',
      ])
    })
  })
})
