import type { QueryClient } from "@tanstack/react-query"
import {
  community_machines_owner_protection_check_failed,
} from "#paraglide/messages/community_machines_owner_protection_check_failed"
import { BotWebhookListResponseSchema, type BotWebhookSummary } from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { webSdk } from "@/lib/alook-sdk"
import { botsOptions, type BotsResourceResponse } from "@/lib/community/bots/bots"
import {
  OwnerEgressDeniedError,
  getAccountProtectionEnabled,
  getActiveOwnerUserId,
  getPersistedAccountProtectionHint,
  hasAuthorizedDeviceCertHint,
  isOwnerSigningActive,
  setAccountProtectionEnabled,
} from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"
import { ownerSecurityServerQueryOptions } from "./use-owner-auth-host-gate"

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

function isOwnerSignMetadataRequired(viewerId?: string | null): boolean {
  return isOwnerSigningActive(viewerId)
    || getAccountProtectionEnabled(viewerId) === true
    || hasAuthorizedDeviceCertHint(viewerId)
}

export async function resolveColdProtectionRequired(
  client: QueryClient,
  viewerId?: string | null,
): Promise<boolean> {
  if (isOwnerSignMetadataRequired(viewerId)) return true
  const cached = getAccountProtectionEnabled(viewerId)
  if (cached !== undefined) return cached
  const ownerId = viewerId?.trim() || getActiveOwnerUserId()
  const persisted = getPersistedAccountProtectionHint(ownerId)
  if (persisted !== undefined) {
    if (ownerId) void client.query(ownerSecurityServerQueryOptions(ownerId)).catch(() => {})
    return persisted
  }
  if (!ownerId && !(isTauri() && isDesktop())) return false
  try {
    const res = await client.query(ownerSecurityServerQueryOptions(ownerId))
    if (!res || typeof res !== "object" || !("inventory" in res)) {
      throw new OwnerEgressDeniedError(
        "OWNER_PROTECTION_CHECK_FAILED",
        community_machines_owner_protection_check_failed(),
        { userFacing: true },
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
      community_machines_owner_protection_check_failed(),
      { userFacing: true },
    )
  }
}

async function resolveEntityForOwnerSign<T>(
  client: QueryClient,
  target: "bot" | "webhook",
  findCached: () => { hit: T | undefined; hasCache: boolean },
  fetchFresh: (hasCache: boolean) => Promise<T | undefined>,
): Promise<T | undefined> {
  const { hit, hasCache } = findCached()
  if (hit) return hit
  if (!(await resolveColdProtectionRequired(client))) return undefined
  try {
    const found = await fetchFresh(hasCache)
    if (!found) throwSignMetaUnavailable(target)
    return found
  } catch (err) {
    if (err instanceof OwnerEgressDeniedError) throw err
    throwSignMetaUnavailable(target)
  }
}

/**
 * Resolves a bot resource for owner-auth signing: synchronous cache hit when warm;
 * when cold AND owner signing/protection is active (probing /inventory if unknown for an active owner),
 * fetches via TanStack Query and fails closed on error.
 */
export function resolveBotForOwnerSign(
  client: QueryClient,
  botId: string,
): Promise<CachedBotResource | undefined> {
  return resolveEntityForOwnerSign(
    client,
    "bot",
    () => {
      const cached = client.getQueryData<BotsResourceResponse>(communityKeys.bots())
      return { hit: cached?.bots.find((item) => item.id === botId), hasCache: Boolean(cached) }
    },
    async (hasCache) => {
      const loaded = await client.query({ ...botsOptions(), staleTime: hasCache ? 0 : "static" })
      return loaded?.bots.find((item) => item.id === botId)
    },
  )
}

/**
 * Resolves an existing IM/email trigger for owner-auth signing: synchronous cache hit when warm;
 * when cold/missed AND owner signing/protection is active (probing /inventory if unknown for an active owner),
 * fetches via TanStack Query and fails closed on error.
 */
export function resolveBotWebhookForOwnerSign(
  client: QueryClient,
  botId: string,
  webhookId: string,
  fetchList?: () => Promise<unknown>,
): Promise<BotWebhookSummary | undefined> {
  const queryKey = communityKeys.botWebhooks(botId)
  return resolveEntityForOwnerSign(
    client,
    "webhook",
    () => {
      const cached = client.getQueryData<{ webhooks: BotWebhookSummary[] }>(queryKey)
      return { hit: cached?.webhooks.find((item) => item.id === webhookId), hasCache: Boolean(cached) }
    },
    async (hasCache) => {
      const loaded = await client.query<{ webhooks: BotWebhookSummary[] }>({
        queryKey,
        queryFn: async ({ signal }) => {
          const raw = fetchList
            ? await fetchList()
            : await webSdk.bots.listWebhooks(botId, { signal, query: { emailMeta: "1" } })
          return BotWebhookListResponseSchema.parse(raw)
        },
        staleTime: hasCache ? 0 : "static",
      })
      return loaded?.webhooks.find((item) => item.id === webhookId)
    },
  )
}
