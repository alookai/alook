import { writeCommunityProfilePatches } from "./social/profile-seed"
import type { CommunityProfilePatch } from "./models/people"
import { withCommunityCollectionWrites } from "@/lib/community-db/write"
import { clearAccountLocalStorage } from "./account-local-storage"
import { clearComposerAttachmentSessionsForAccount } from "./messages/composer-attachment-session"
import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { clearAllServerScopedBotVisibility } from "@/lib/community-db/scoped-bot-visibility"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent, assertCommunityLiveSnapshotOwnerCurrent, type CommunityLiveSnapshotToken } from "@/lib/community-db/sync"
import { runWorkAccountResetHooks } from "@/lib/community/work/work-lifecycle-hooks"
import { cancelBotTaskDetailRefresh } from "@/lib/community/ws/bot-task-detail-refresh"
import type { QueryClient } from "@tanstack/react-query"

const accountCacheResetHooks = new Set<() => void>()

export function registerAccountCacheResetHook(hook: () => void): () => void {
  accountCacheResetHooks.add(hook)
  return () => {
    accountCacheResetHooks.delete(hook)
  }
}

export function retireCommunityAccount(
  registry: CommunityDbRegistry,
  options?: { clearLocalStorage?: boolean; clearAttachmentSessions?: boolean },
) {
  registry.runtime.lifecycle.setState((state) => state.active ? { active: false, generation: state.generation + 1 } : state)
  if (registry.accountId && (options?.clearAttachmentSessions ?? true)) clearComposerAttachmentSessionsForAccount(registry.accountId)
  if (options?.clearLocalStorage ?? true) clearAccountLocalStorage(registry.accountId)
  registry.runtime.transport.send = null
  clearAllServerScopedBotVisibility(registry.runtime.serverBotVisibility)
  runWorkAccountResetHooks(registry.queryClient)
  cancelBotTaskDetailRefresh(registry.queryClient)
  for (const hook of accountCacheResetHooks) hook()
  void registry.queryClient.cancelQueries()
  registry.queryClient.clear()
}
export function communityRequestOptions(queryClient: QueryClient, token: CommunityLiveSnapshotToken, signal?: AbortSignal, assertActive = () => assertCommunityLiveSnapshotTokenCurrent(queryClient, token, signal)): ApiRequestOptions & { assertActive: () => void } {
  const registry = getCommunityDbRegistry(queryClient)
  const assertEligible = () => { assertCommunityLiveSnapshotOwnerCurrent(queryClient, token, signal); assertActive() }
  return { authenticationAccount: registry?.accountId ?? undefined, signal, assertActive: assertEligible, onUnauthorized: async () => {
    assertEligible()
    if (!registry || getCommunityDbRegistry(queryClient) !== registry || !registry.authenticationView.get().active) return false
    const generation = registry.authenticationView.get().generation
    retireCommunityAccount(registry)
    await registry.retireDisk().catch(() => undefined)
    const viewer = registry.sessionViewer()
    return registry.authenticationView.get().active && registry.authenticationView.get().generation === generation && (viewer === undefined || viewer === null || viewer === registry.accountId)
  } }
}

async function loadCommunityRequest<T>(
  load: (options: ApiRequestOptions) => Promise<T>,
  token: CommunityLiveSnapshotToken,
  signal?: AbortSignal,
  assertCurrent?: () => void,
): Promise<T> {
  const registry = token.registry
  if (!registry) throw new DOMException("Missing community profile owner", "AbortError")
  const assertActive = assertCurrent ?? (() => assertCommunityLiveSnapshotTokenCurrent(registry.queryClient, token, signal))
  await Promise.resolve()
  assertActive()
  const ready = (async () => {
    await registry.ready
    assertActive()
    await registry.collections.profiles.preload()
    assertActive()
  })()
  void ready.catch(() => undefined)
  try {
    const data = await load(communityRequestOptions(registry.queryClient, token, signal, assertActive))
    assertActive()
    await ready
    assertActive()
    return data
  } catch (error) {
    assertActive()
    throw error
  }
}

export function apiFetchCommunity<T>(
  path: string,
  options: ApiRequestOptions | undefined,
  token: CommunityLiveSnapshotToken,
  assertCurrent?: () => void,
): Promise<T> {
  return loadCommunityRequest((origin) => apiFetch<T>(path, {
    ...options, ...origin, signal: options?.signal,
    assertActive: () => { origin.assertActive?.(); options?.assertActive?.() },
  }), token, options?.signal ?? undefined, assertCurrent)
}

export function seedBotActivityFromPatches(
  registry: CommunityDbRegistry,
  overlaySnapshot: ReturnType<CommunityDbRegistry["runtime"]["ws"]["actions"]["beginPresenceSnapshot"]>,
  projected: readonly CommunityProfilePatch[],
) {
  const wsState = registry.runtime.ws.get()
  const botActivity = projected.flatMap((patch) => {
    if (!patch.status || (patch.status.statusEmoji === undefined && patch.status.statusText === undefined)) return []
    const isBot = patch.identityAbout?.kind === "bot"
      || registry.collections.profiles.get(patch.id)?.kind === "bot"
      || wsState.botActivityById.has(patch.id)
    if (!isBot) return []
    const offline = patch.presence === "offline"
      || (patch.presence === undefined && wsState.presenceByUserId.get(patch.id) === "offline")
    return [{ userId: patch.id, statusEmoji: offline ? null : (patch.status.statusEmoji ?? null), statusText: offline ? null : (patch.status.statusText ?? null) }]
  })
  if (botActivity.length > 0) {
    registry.runtime.ws.actions.seedBotActivity(overlaySnapshot, botActivity)
  }
}

export async function loadAndSeedProfiles<T>(
  load: (options: ApiRequestOptions) => Promise<T>,
  patches: (data: T) => readonly CommunityProfilePatch[],
  registry: CommunityDbRegistry | null,
  signal?: AbortSignal,
  requestToken?: ReturnType<typeof captureCommunityLiveSnapshotToken>,
): Promise<T> {
  if (!registry) throw new DOMException("Missing community profile owner", "AbortError")
  const token = requestToken ?? captureCommunityLiveSnapshotToken(registry.queryClient)
  const overlay = registry.runtime.ws.actions
  const overlaySnapshot = overlay.beginPresenceSnapshot()
  const profileSnapshot = token.profileSnapshot
  if (token.registry !== registry) throw new DOMException("Mismatched community profile owner", "AbortError")
  const data = await loadCommunityRequest(load, token, signal)
  const projected = patches(data)
  await writeCommunityProfilePatches(projected, profileSnapshot.registry, {
    snapshot: profileSnapshot,
  })
  assertCommunityLiveSnapshotTokenCurrent(registry.queryClient, token, signal)
  const presence = projected.flatMap((patch) => (
    patch.presence === undefined
      ? []
      : [{ id: patch.id, presence: patch.presence }]
  ))
  if (presence.length > 0) {
    await withCommunityCollectionWrites(registry, () => overlay.seedPresence(
      overlaySnapshot,
      presence.map((patch) => [patch.id, patch.presence] as const),
    ))
    assertCommunityLiveSnapshotTokenCurrent(registry.queryClient, token, signal)
  }
  seedBotActivityFromPatches(registry, overlaySnapshot, projected)
  return data
}

export function apiFetchProfiles<T>(
  path: string,
  patches: (data: T) => readonly CommunityProfilePatch[],
  options: ApiRequestOptions | undefined,
  registry: CommunityDbRegistry | null,
  requestToken?: ReturnType<typeof captureCommunityLiveSnapshotToken>,
): Promise<T> {
  return loadAndSeedProfiles(
    (origin) => apiFetch<T>(path, {
      ...options,
      ...origin,
      signal: options?.signal,
      assertActive: () => { origin.assertActive?.(); options?.assertActive?.() },
    }),
    patches,
    registry,
    options?.signal ?? undefined,
    requestToken,
  )
}
