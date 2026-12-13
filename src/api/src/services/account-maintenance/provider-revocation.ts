import type { queries } from "@alook/shared"
import type { ApiEnv } from "../../types"
import { generateAppleClientSecret, resolveAppleAuthConfig } from "../apple-auth"

type Provider = queries.accountDeletion.AccountDeletionSnapshot["providers"][number]

const PROVIDER_TIMEOUT_MS = 10_000

async function providerFetch(url: string, init: RequestInit): Promise<void> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  })
  await response.body?.cancel().catch(() => undefined)
  if (!response.ok) throw new Error(`provider revocation returned ${response.status}`)
}

export async function revokeProviderAccount(
  env: Pick<
    ApiEnv,
    | "GITHUB_CLIENT_ID"
    | "GITHUB_CLIENT_SECRET"
    | "APPLE_CLIENT_ID"
    | "APPLE_TEAM_ID"
    | "APPLE_KEY_ID"
    | "APPLE_PRIVATE_KEY"
  >,
  provider: Provider,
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
    if (!provider.accessToken || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return
    const credentials = btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)
    await providerFetch(
      `https://api.github.com/applications/${encodeURIComponent(env.GITHUB_CLIENT_ID)}/grant`,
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
