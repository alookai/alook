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
  ENCRYPTION_KEY_STORE?: LocalSecretsStoreBinding
  MEDIA_SIGNING_SECRET_STORE?: LocalSecretsStoreBinding
}

export const QUEUE_RUNTIME_ENCRYPTION_KEY = "queue-runtime-encryption-key-32b"
export const QUEUE_RUNTIME_MEDIA_SIGNING_SECRET = "queue-runtime-media-signing-32b!"

export async function seedQueueSecretStore(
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

export async function clearQueueSecretStore(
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
  if (runtimeEnv.ENCRYPTION_KEY_STORE) {
    await seedQueueSecretStore(runtimeEnv.ENCRYPTION_KEY_STORE, QUEUE_RUNTIME_ENCRYPTION_KEY)
  }
  if (runtimeEnv.MEDIA_SIGNING_SECRET_STORE) {
    await seedQueueSecretStore(
      runtimeEnv.MEDIA_SIGNING_SECRET_STORE,
      QUEUE_RUNTIME_MEDIA_SIGNING_SECRET,
    )
  }
})
