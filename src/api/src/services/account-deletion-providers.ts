import { createLogger } from "@alook/shared"
import type { queries } from "@alook/shared/db"

const log = createLogger({ service: "api-account-deletion-providers" })

const APPLE_ISSUER = "https://appleid.apple.com"
const APPLE_CLIENT_SECRET_TTL_SECONDS = 180 * 24 * 60 * 60
const PROVIDER_TIMEOUT_MS = 10_000

const APPLE_CONFIG_KEYS = [
  "APPLE_CLIENT_ID",
  "APPLE_TEAM_ID",
  "APPLE_KEY_ID",
  "APPLE_PRIVATE_KEY",
] as const

type AppleConfigKey = (typeof APPLE_CONFIG_KEYS)[number]

export type ApiProviderRevocationEnv = Partial<
  Record<
    | AppleConfigKey
    | "GITHUB_CLIENT_ID"
    | "GITHUB_CLIENT_SECRET"
    | "RESEND_API_KEY",
    string | undefined
  >
>

export interface ApiAppleAuthConfig {
  clientId: string
  teamId: string
  keyId: string
  privateKey: string
}

export class ApiAppleAuthConfigurationError extends Error {
  constructor() {
    super("Apple authentication configuration is incomplete")
    this.name = "AppleAuthConfigurationError"
  }
}

export function resolveAppleAuthConfig(
  env: ApiProviderRevocationEnv,
): { enabled: false } | { enabled: true; config: ApiAppleAuthConfig } {
  const values = APPLE_CONFIG_KEYS.map((key) => {
    const value = env[key]
    return typeof value === "string" ? value.trim() : ""
  })
  const present = values.filter(Boolean).length
  if (present === 0) return { enabled: false }
  if (present !== APPLE_CONFIG_KEYS.length) throw new ApiAppleAuthConfigurationError()

  const [clientId, teamId, keyId, privateKey] = values as [string, string, string, string]
  return { enabled: true, config: { clientId, teamId, keyId, privateKey } }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
}

function jsonToBase64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)))
}

function pemToPkcs8Bytes(pem: string): ArrayBuffer {
  const normalized = pem
    .replaceAll("\\n", "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "")
  const binary = atob(normalized)
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out.buffer
}

export async function generateAppleClientSecret(
  config: ApiAppleAuthConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToPkcs8Bytes(config.privateKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const header = jsonToBase64Url({ alg: "ES256", kid: config.keyId })
  const payload = jsonToBase64Url({
    iss: config.teamId,
    sub: config.clientId,
    aud: APPLE_ISSUER,
    iat: nowSeconds,
    exp: nowSeconds + APPLE_CLIENT_SECRET_TTL_SECONDS,
  })
  const signingInput = `${header}.${payload}`
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`
}

async function providerFetch(url: string, init: RequestInit): Promise<void> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  })
  await response.body?.cancel().catch(() => undefined)
  if (!response.ok) throw new Error(`provider revocation returned ${response.status}`)
}

type DeletionProvider = queries.accountDeletion.AccountDeletionSnapshot["providers"][number]

export async function revokeProviderAccount(
  env: ApiProviderRevocationEnv,
  provider: DeletionProvider,
): Promise<void> {
  if (provider.providerId === "google") {
    const token = provider.refreshToken ?? provider.accessToken
    if (!token) return
    await providerFetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    })
    return
  }

  if (provider.providerId === "github") {
    if (!provider.accessToken) return
    const clientId = env.GITHUB_CLIENT_ID ?? ""
    const clientSecret = env.GITHUB_CLIENT_SECRET ?? ""
    const credentials = btoa(`${clientId}:${clientSecret}`)
    await providerFetch(
      `https://api.github.com/applications/${encodeURIComponent(clientId)}/grant`,
      {
        method: "DELETE",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/json",
          "User-Agent": "Alook",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body: JSON.stringify({ access_token: provider.accessToken }),
      },
    )
    return
  }

  if (provider.providerId === "apple") {
    const refreshToken = provider.refreshToken || undefined
    const token = refreshToken ?? provider.accessToken
    if (!token) throw new Error("Apple provider revocation token is unavailable")

    const state = resolveAppleAuthConfig(env)
    if (!state.enabled) throw new Error("Apple provider revocation configuration is unavailable")

    const clientSecret = await generateAppleClientSecret(state.config)
    await providerFetch("https://appleid.apple.com/auth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: state.config.clientId,
        client_secret: clientSecret,
        token,
        token_type_hint: refreshToken ? "refresh_token" : "access_token",
      }),
    })
  }
}

export async function unsubscribeResendContact(
  env: Pick<ApiProviderRevocationEnv, "RESEND_API_KEY">,
  email: string,
): Promise<void> {
  const apiKey = env.RESEND_API_KEY
  if (!apiKey) return
  try {
    const response = await fetch(
      `https://api.resend.com/contacts/${encodeURIComponent(email)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ unsubscribed: true }),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      },
    )
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) {
      log.warn("resend_contact_sync_failed", {
        action: "account-deletion",
        stage: "update",
        errorCategory: "provider_error",
        statusCode: response.status,
      })
    }
  } catch {
    log.warn("resend_contact_sync_failed", {
      action: "account-deletion",
      stage: "update",
      errorCategory: "exception",
    })
  }
}
