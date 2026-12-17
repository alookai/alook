import { BUSINESS_SCHEMA_VERSION, COMMUNITY_CONTRACT_HEADER } from "@alook/shared"
import { queries, schema } from "@alook/shared/db"
import { getPrimaryDb } from "../src/services/db"

interface RuntimeWorker {
  fetch(request: Request): Promise<Response>
}

export function getRuntimeWorker(exportsObj: unknown): RuntimeWorker {
  return (exportsObj as { default: RuntimeWorker }).default
}

export async function cleanupR2Keys(bucket: R2Bucket, keys: string[]): Promise<void> {
  for (const key of keys.splice(0)) {
    await bucket.delete(key)
  }
}

export async function signSessionCookie(
  token: string,
  secret: string,
  cookieName = "__Secure-better-auth.session_token",
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token))
  const b64 = btoa(String.fromCharCode(...new Uint8Array(sig)))
  return `${cookieName}=${encodeURIComponent(`${token}.${b64}`)}`
}

export async function createRuntimeHuman(
  db: D1Database,
  secret: string,
  opts: {
    name: string
    email?: string
    tokenPrefix?: string
    cookieName?: string
  },
) {
  const primaryDb = getPrimaryDb(db)
  const email = opts.email ?? `${crypto.randomUUID()}@runtime.test`
  const user = await queries.user.createUser(primaryDb, { name: opts.name, email })
  const token = `${opts.tokenPrefix ?? "rt_tok"}_${crypto.randomUUID()}`
  const nowIso = new Date().toISOString()
  await primaryDb.insert(schema.session).values({
    id: `rt_sess_${crypto.randomUUID()}`,
    userId: user.id,
    token,
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdAt: nowIso,
    updatedAt: nowIso,
  })
  const cookie = await signSessionCookie(token, secret, opts.cookieName)
  return {
    user,
    email,
    token,
    cookie,
    headers: (extra: Record<string, string> = {}) => ({
      Cookie: cookie,
      [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      ...extra,
    }),
  }
}

export async function insertRuntimeMachine(
  db: D1Database,
  opts: {
    userId: string
    displayName: string
    hostname: string
    availableRuntimes: unknown[]
    status?: string
  },
): Promise<string> {
  const machineId = `mach_${crypto.randomUUID()}`
  const nowIso = new Date().toISOString()
  await db
    .prepare(
      `INSERT INTO community_machine (id, user_id, display_name, hostname, status, available_runtimes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      machineId,
      opts.userId,
      opts.displayName,
      opts.hostname,
      opts.status ?? "online",
      JSON.stringify(opts.availableRuntimes),
      nowIso,
      nowIso,
    )
    .run()
  return machineId
}
