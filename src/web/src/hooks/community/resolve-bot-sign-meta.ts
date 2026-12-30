import type { QueryClient } from "@tanstack/react-query"
import { BotWebhookListResponseSchema, type BotWebhookSummary } from "@alook/shared"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { webSdk } from "@/lib/alook-sdk"
import { botsOptions, type BotsResourceResponse } from "@/lib/community/bots/bots"
import { OwnerEgressDeniedError, isOwnerSigningActive } from "@/lib/owner-auth/sign-context"
import { getAccountProtectionEnabled, hasAuthorizedDeviceCertHint } from "@/lib/owner-auth/egress-stub"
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

/**
 * Resolves a bot resource for owner-auth signing: synchronous cache hit when warm;
 * when cold AND owner signing is active, fetches via TanStack Query and fails closed on error.
 */
export async function resolveBotForOwnerSign(
  client: QueryClient,
  botId: string,
): Promise<CachedBotResource | undefined> {
  const cached = client.getQueryData<BotsResourceResponse>(communityKeys.bots())
  const hit = cached?.bots.find((item) => item.id === botId)
  if (hit) return hit
  const signingActive = isOwnerSigningActive()
  const mustFailClosed = signingActive || getAccountProtectionEnabled() !== false
  if (!mustFailClosed && !hasAuthorizedDeviceCertHint()) return undefined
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
 * when cold/missed AND owner signing is active, fetches via TanStack Query and fails closed on error.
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
  const signingActive = isOwnerSigningActive()
  const mustFailClosed = signingActive || getAccountProtectionEnabled() !== false
  if (!mustFailClosed && !hasAuthorizedDeviceCertHint()) return undefined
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
