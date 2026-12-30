"use client"

import { useCallback } from "react"
import { useMutation, useQueryClient, type MutateOptions } from "@tanstack/react-query"
import { sessionIdentityGeneration } from "@/lib/session-transport"
import { authClient, signOutWithOrigin } from "@/lib/auth-client"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent, assertCommunitySnapshotTokenCurrent } from "@/lib/community-db/sync"
import { retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import {
  clearMobileDirectReplyToken,
  queuePendingMobileSystemNotificationUnregistration,
  resetMobileLiveActivityTokenSyncCache,
  suspendMobileSystemNotificationRegistration,
} from "@/lib/community/notifications/mobile-system-notification"
import { clearMobileLiveStatus } from "@/lib/community/notifications/mobile-live-status-sync"
import { clearNativeUnreadBadge } from "@/lib/community/notifications/native-unread-badge"
import { discardAllMobileShareIn } from "@/lib/community/share-in/mobile-share-in"
import { mediaCache } from "@/lib/media-cache"
import { clearNativeSystemNotificationsForViewer } from "./use-native-system-notifications"

export function useAccountSignOut() {
  const queryClient = useQueryClient()
  const registry = getCommunityDbRegistry(queryClient)
  const capture = useCallback(() => {
    if (!registry) throw new DOMException("Missing sign-out account", "AbortError")
    if (getCommunityDbRegistry(queryClient) !== registry) throw new DOMException("Retired sign-out account", "AbortError")
    const token = captureCommunityLiveSnapshotToken(queryClient)
    const localOnly = registry.sessionViewer() === undefined
    if (localOnly) assertCommunitySnapshotTokenCurrent(queryClient, token, undefined)
    else assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
    return { registry, token, localOnly, authenticationGeneration: registry.authenticationView.get().generation }
  }, [queryClient, registry])
  const native = useMutation({ mutationKey: ["community", "sign-out"], scope: { id: "account-sign-out" }, gcTime: 0, mutationFn: async ({ registry, token, localOnly }: ReturnType<typeof capture>) => {
    const assertActive = () => (localOnly ? assertCommunitySnapshotTokenCurrent : assertCommunityLiveSnapshotTokenCurrent)(queryClient, token, undefined)
    assertActive()
    const generation = registry.authenticationView.get().generation
    const identityGeneration = sessionIdentityGeneration()
    const controller = new AbortController()
    const subscription = registry.runtime.lifecycle.subscribe(() => { try { assertActive() } catch { controller.abort() } })
    try {
      if (!localOnly) {
        const result = await signOutWithOrigin(assertActive, { fetchOptions: { signal: controller.signal, onRequest: assertActive, onSuccess: assertActive } })
        if (result?.error) { assertActive(); throw new Error(result.error.message || "Failed to log out") }
      } else {
        suspendMobileSystemNotificationRegistration()
        queuePendingMobileSystemNotificationUnregistration()
        if (registry.accountId) {
          void clearNativeSystemNotificationsForViewer(registry.accountId)
        }
        resetMobileLiveActivityTokenSyncCache()
        void clearMobileDirectReplyToken().catch(() => undefined)
        void clearMobileLiveStatus(registry.accountId ?? undefined).catch(() => undefined)
        void clearNativeUnreadBadge().catch(() => undefined)
        void discardAllMobileShareIn().catch(() => undefined)
      }
      retireCommunityAccount(registry)
      await Promise.all([
        registry.retireDisk().catch((error: unknown) => {
          console.error("Account disk cache retirement failed", error)
        }),
        mediaCache.clearAll(),
      ])
      const viewer = registry.sessionViewer()
      return sessionIdentityGeneration() === identityGeneration && registry.authenticationView.get().active && registry.authenticationView.get().generation === generation && (viewer === undefined || viewer === null || viewer === registry.accountId)
    } catch (error) {
      assertActive()
      // A queued identity request may start when the logout lease releases.
      // Confirm the cookie-bound account before restoring any old-owner reads.
      const session = await authClient.getSession()
      assertActive()
      if (session.data?.user?.id !== registry.accountId) throw error
      // Pause rejects new reads. Cancel unfinished attempts before refetching so
      // even retry-disabled queries recover after the transport lease releases.
      await queryClient.cancelQueries()
      assertActive()
      void queryClient.invalidateQueries().catch(() => undefined)
      throw error
    }
    finally { subscription.unsubscribe() }
  } })
  const qualify = useCallback((options?: MutateOptions<boolean, Error, void, unknown>): MutateOptions<boolean, Error, ReturnType<typeof capture>, unknown> | undefined => {
    if (!options) return undefined
    const successCurrent = (intent: ReturnType<typeof capture>) => {
      const authentication = intent.registry.authenticationView.get(), viewer = intent.registry.sessionViewer()
      return getCommunityDbRegistry(queryClient) === intent.registry && authentication.active && authentication.generation === intent.authenticationGeneration && (viewer === undefined || viewer === null || viewer === intent.registry.accountId)
    }
    const errorCurrent = (intent: ReturnType<typeof capture>) => { try { (intent.localOnly ? assertCommunitySnapshotTokenCurrent : assertCommunityLiveSnapshotTokenCurrent)(queryClient, intent.token, undefined); return true } catch { return false } }
    return {
      onSuccess: (allowed, intent, result, context) => { if (allowed && successCurrent(intent)) options.onSuccess?.(allowed, undefined, result, context) },
      onError: (error, intent, result, context) => { if (errorCurrent(intent)) options.onError?.(error, undefined, result, context) },
      onSettled: (allowed, error, intent, result, context) => { if (error ? errorCurrent(intent) : allowed && successCurrent(intent)) options.onSettled?.(allowed, error, undefined, result, context) },
    }
  }, [queryClient])
  const nativeMutate = native.mutate, nativeMutateAsync = native.mutateAsync
  const mutate = useCallback((_?: void, options?: MutateOptions<boolean, Error, void, unknown>) => nativeMutate(capture(), qualify(options)), [nativeMutate, capture, qualify])
  const mutateAsync = useCallback((_?: void, options?: MutateOptions<boolean, Error, void, unknown>) => nativeMutateAsync(capture(), qualify(options)), [nativeMutateAsync, capture, qualify])
  return { ...native, mutate, mutateAsync }
}
