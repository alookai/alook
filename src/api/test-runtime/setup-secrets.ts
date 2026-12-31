/// <reference types="@cloudflare/vitest-plugin/types" />

import { env } from "cloudflare:workers"
import { beforeAll } from "vitest"

type LocalSecretsStoreAdmin = {
  create(value: string): Promise<string>
  list(): Promise<Array<{ name: string; metadata?: { uuid?: string } }>>
  delete(id: string): Promise<void>
}

type LocalSecretsStoreBinding = SecretsStoreSecret & {
  "SecretsStoreSecret::admin_api"?: () => Promise<LocalSecretsStoreAdmin>
}

const runtimeEnv = env as unknown as {
  BETTER_AUTH_SECRET?: string
  BETTER_AUTH_SECRET_STORE?: LocalSecretsStoreBinding
  ENCRYPTION_KEY?: string
  ENCRYPTION_KEY_STORE?: LocalSecretsStoreBinding
  MEDIA_SIGNING_SECRET?: string
  MEDIA_SIGNING_SECRET_STORE?: LocalSecretsStoreBinding
}

export async function seedLocalSecretStore(
  binding: LocalSecretsStoreBinding | undefined,
  value: string,
): Promise<string> {
  const adminFactory = binding?.["SecretsStoreSecret::admin_api"]
  if (typeof adminFactory !== "function") {
    throw new Error("Local Miniflare SecretsStoreSecret admin API unavailable")
  }
  const admin = await adminFactory()
  return await admin.create(value)
}

export async function clearLocalSecretStore(
  binding: LocalSecretsStoreBinding | undefined,
  secretName: string,
): Promise<void> {
  const adminFactory = binding?.["SecretsStoreSecret::admin_api"]
  if (typeof adminFactory !== "function") {
    throw new Error("Local Miniflare SecretsStoreSecret admin API unavailable")
  }
  const admin = await adminFactory()
  const keys = await admin.list()
  const match = keys.find((key) => key.name === secretName)
  const uuid = match?.metadata?.uuid
  if (uuid) await admin.delete(uuid)
}

beforeAll(async () => {
  if (runtimeEnv.BETTER_AUTH_SECRET_STORE && runtimeEnv.BETTER_AUTH_SECRET) {
    await seedLocalSecretStore(runtimeEnv.BETTER_AUTH_SECRET_STORE, runtimeEnv.BETTER_AUTH_SECRET)
  }
  if (runtimeEnv.ENCRYPTION_KEY_STORE && runtimeEnv.ENCRYPTION_KEY) {
    await seedLocalSecretStore(runtimeEnv.ENCRYPTION_KEY_STORE, runtimeEnv.ENCRYPTION_KEY)
  }
  if (runtimeEnv.MEDIA_SIGNING_SECRET_STORE && runtimeEnv.MEDIA_SIGNING_SECRET) {
    await seedLocalSecretStore(runtimeEnv.MEDIA_SIGNING_SECRET_STORE, runtimeEnv.MEDIA_SIGNING_SECRET)
  }
})
