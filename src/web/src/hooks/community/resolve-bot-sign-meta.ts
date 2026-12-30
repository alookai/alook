import type { QueryClient } from "@tanstack/react-query"
import { BotWebhookListResponseSchema, type BotWebhookSummary } from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { webInternalTransport, webSdk } from "@/lib/alook-sdk"
import { botsOptions, type BotsResourceResponse } from "@/lib/community/bots/bots"
import { OwnerEgressDeniedError, isOwnerSigningActive } from "@/lib/owner-auth/sign-context"
import {
  getAccountProtectionEnabled,
  getActiveOwnerUserId,
  hasAuthorizedDeviceCertHint,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"

type CachedBotResource = BotsResourceResponse["bots"][number]

function throwSignMetaUnavailable(target: "bot" | "webhook"): never {
  trackAnalyticsEvent({
    kind: "operation",
    name: "owner_auth.sign_meta_fetch",
    outcome: "error",
    target,
    errorCode: "sign_meta_unavailable",
  })
  throw new OwnerEgressDeniedError(
    "OWNER_SIGN_META_UNAVAILABLE",
    "Unable to load verified metadata required to sign this change.",
  )
}

function isOwnerSignMetadataRequired(): boolean {
  return isOwnerSigningActive() || getAccountProtectionEnabled() === true || hasAuthorizedDeviceCertHint()
}

export async function resolveColdProtectionRequired(client: QueryClient): Promise<boolean> {
  if (isOwnerSignMetadataRequired()) return true
  const cached = getAccountProtectionEnabled()
  if (cached !== undefined) return cached
  const ownerId = getActiveOwnerUserId()
  if (!ownerId && !(isTauri() && isDesktop())) return false
  try {
    const res = await client.query<{ inventory?: { rootKeyId?: string | null } }>({
      queryKey: [...communityKeys.ownerSecurityInventory(), "server", ownerId?.trim() || ""],
      queryFn: async () => {
        const loaded = await webInternalTransport.getOwnerSecurityInventory<{
          inventory?: { rootKeyId?: string | null }
        }>()
        setAccountProtectionEnabled(ownerId, Boolean(loaded?.inventory?.rootKeyId))
        return loaded
      },
      staleTime: 60_000,
    })
    if (!res || typeof res !== "object" || !("inventory" in res)) {
      throw new OwnerEgressDeniedError(
        "OWNER_PROTECTION_CHECK_FAILED",
        "Unable to confirm device protection status.",
      )
    }
    const enabled = Boolean(res.inventory?.rootKeyId)
    setAccountProtectionEnabled(ownerId, enabled)
    return enabled
  } catch (err) {
    if (err instanceof OwnerEgressDeniedError) throw err
    if (err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError") throw err
    throw new OwnerEgressDeniedError(
      "OWNER_PROTECTION_CHECK_FAILED",
      err instanceof Error ? err.message : "Unable to confirm device protection status.",
    )
  }
}

/**
 * Resolves a bot resource for owner-auth signing: synchronous cache hit when warm;
 * when cold AND owner signing/protection is active (probing /inventory if unknown for an active owner),
 * fetches via TanStack Query and fails closed on error.
 */
export async function resolveBotForOwnerSign(
  client: QueryClient,
  botId: string,
): Promise<CachedBotResource | undefined> {
  const cached = client.getQueryData<BotsResourceResponse>(communityKeys.bots())
  const hit = cached?.bots.find((item) => item.id === botId)
  if (hit) return hit
  const mustFailClosed = await resolveColdProtectionRequired(client)
  if (!mustFailClosed) return undefined
  try {
    const loaded = await client.query({ ...botsOptions(), staleTime: cached ? 0 : "static" })
    const found = loaded?.bots.find((item) => item.id === botId)
    if (!found && mustFailClosed) throwSignMetaUnavailable("bot")
    return found
  } catch (err) {
    if (err instanceof OwnerEgressDeniedError) throw err
    if (mustFailClosed) throwSignMetaUnavailable("bot")
    return undefined
  }
}

/**
 * Resolves an existing IM/email trigger for owner-auth signing: synchronous cache hit when warm;
 * when cold/missed AND owner signing/protection is active (probing /inventory if unknown for an active owner),
 * fetches via TanStack Query and fails closed on error.
 */
export async function resolveBotWebhookForOwnerSign(
  client: QueryClient,
  botId: string,
  webhookId: string,
  fetchList?: () => Promise<unknown>,
): Promise<BotWebhookSummary | undefined> {
  const queryKey = communityKeys.botWebhooks(botId)
  const cached = client.getQueryData<{ webhooks: BotWebhookSummary[] }>(queryKey)
  const hit = cached?.webhooks.find((item) => item.id === webhookId)
  if (hit) return hit
  const mustFailClosed = await resolveColdProtectionRequired(client)
  if (!mustFailClosed) return undefined
  try {
    const loaded = await client.query<{ webhooks: BotWebhookSummary[] }>({
      queryKey,
      queryFn: async ({ signal }) => {
        const raw = fetchList ? await fetchList() : await webSdk.bots.listWebhooks(botId, { signal })
        return BotWebhookListResponseSchema.parse(raw)
      },
      staleTime: cached ? 0 : "static",
    })
    const found = loaded?.webhooks.find((item) => item.id === webhookId)
    if (!found && mustFailClosed) throwSignMetaUnavailable("webhook")
    return found
  } catch (err) {
    if (err instanceof OwnerEgressDeniedError) throw err
    if (mustFailClosed) throwSignMetaUnavailable("webhook")
    return undefined
  }
}
