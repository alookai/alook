"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { IsRestoringProvider, QueryClientProvider, useIsRestoring, type QueryClient } from "@tanstack/react-query"
import { ReactQueryDevtools } from "@tanstack/react-query-devtools"
import { useCoalescedQueryPersist } from "@/hooks/use-coalesced-query-persist"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { createQueryClient } from "@/lib/query-client"
import { isAbortError } from "@/lib/errors"
import {
  createIdbPersister,
  createCommunityRestorePersister,
  type CommunityRestoredCollections,
  PERSIST_BUSTER,
  PERSIST_MAX_AGE_MS,
  PERSIST_THROTTLE_MS,
  shouldDehydrateCommunityQuery,
} from "@/lib/query-persister"
import { disposeAccountReadStateReconciliation } from "@/lib/community/ws/read-state-reconciliation"
import { disposeReadCoordinator } from "@/hooks/community/read-coordinator"

import {
  createCommunityDbRegistry,
  registerCommunityDbRegistry,
  type CommunityDbRegistry,
} from "@/lib/community-db/collections"
import { useSelector } from "@tanstack/react-store"
import { isRejectedSession } from "@/lib/session-rejection"
import { useSession, currentSessionViewer } from "@/lib/auth-client"
import { useRouter } from "next/navigation"
import { usePersistedAccountLifecycle } from "@/hooks/use-persisted-account-lifecycle"
import { markAccountSwitchPending } from "@/lib/analytics-foundation"
import { registerAccountCacheResetHook, retireCommunityAccount } from "@/lib/community/account-cache-lifecycle"
import {
  clearKnownLoadedImageSources,
  MediaCacheAdapterContext,
  registerMediaCacheAdapter,
  type MediaCacheAdapter,
} from "@/components/remote-image/remote-image-attempt"
import { isCommunityAccountCleanForAutoReload } from "@/lib/community/auto-reload-cleanliness"
import { bindAccountLocalStorageOwner } from "@/lib/community/account-local-storage"
import {
  queuePendingMobileSystemNotificationUnregistration,
  suspendMobileSystemNotificationRegistration,
} from "@/lib/community/notifications/mobile-system-notification"
import { registerAutoReloadCleanlinessProbe, registerBusinessSchemaOwner } from "@/lib/business-schema-lifecycle"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { discardCommunityRestoreReplacements, restoreCommunityCollections } from "@/lib/community-db/sync"
import { restoreConversationDisplayWindows } from "@/lib/community/navigation/restored-conversation-window"
import { cacheTransaction, IDB_RESTORE_TIMEOUT_MS } from "@/lib/query-cache-store"
import { warmHtmlPreviewMemoryHeights } from "@/lib/community/media/html-preview-height-cache"
import {
  invalidateHtmlPreviewSourceMemoryCache,
  warmHtmlPreviewMemorySources,
} from "@/lib/community/media/html-preview-source-cache"
import {
  clearHtmlPreviewSandboxUnavailable,
  clearKnownLoadedHtmlPreviewUrls,
} from "@/lib/community/media/html-preview-policy"
import { warmGenUiMemorySources, invalidateGenUiSourceMemoryCache } from "@/lib/community/media/genui-source-cache"
import { warmVideoMemoryDimensions } from "@/lib/community/media/video-preview-cache"
import { hydratePersistedMessageOutbox } from "@/lib/community/messages/outbox-persistence"
import { mediaCache } from "@/lib/media-cache"
import { hydratePartnerThemeTokenCache } from "@/lib/theme/partner-theme-token-cache"
import { clearDesktopOwnerAuthCaches, rememberActiveOwnerUserId } from "@/lib/owner-auth/egress-stub"

if (typeof window !== "undefined") {
  hydratePartnerThemeTokenCache()
}

registerAccountCacheResetHook(clearKnownLoadedImageSources)
registerAccountCacheResetHook(clearKnownLoadedHtmlPreviewUrls)
registerAccountCacheResetHook(clearHtmlPreviewSandboxUnavailable)
registerAccountCacheResetHook(invalidateHtmlPreviewSourceMemoryCache)
registerAccountCacheResetHook(invalidateGenUiSourceMemoryCache)
registerAccountCacheResetHook(() => mediaCache.evictMemoryUrls())
registerAccountCacheResetHook(clearDesktopOwnerAuthCaches)

const COMMUNITY_DEHYDRATE_OPTIONS = {
  shouldDehydrateQuery: shouldDehydrateCommunityQuery,
} as const

function createRestoreGate() {
  let release!: () => void
  const ready = new Promise<void>((resolve) => { release = resolve })
  return { ready, release }
}

function CommunityDbRuntime({
  children,
  onRestoreComplete,
  queryClient,
  registry,
}: {
  children: ReactNode
  onRestoreComplete: () => void
  queryClient: QueryClient
  registry: CommunityDbRegistry
}) {
  const isRestoring = useIsRestoring()
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (disposeTimer.current !== null) {
      clearTimeout(disposeTimer.current)
      disposeTimer.current = null
    }
    const unregisterCommunityDb = registerCommunityDbRegistry(registry)
    return () => {
      disposeTimer.current = setTimeout(() => {
        disposeTimer.current = null
        unregisterCommunityDb()
        void queryClient.cancelQueries().catch((error: unknown) => {
          if (!isAbortError(error)) console.error("Community query cancellation failed", error)
        })
        disposeReadCoordinator(queryClient)
        disposeAccountReadStateReconciliation(queryClient)
        const cleanupPromise = registry.cleanup()
        onRestoreComplete()
        void cleanupPromise.finally(() => queryClient.clear()).catch((error: unknown) => {
          if (!isAbortError(error)) console.error("Community collection cleanup failed", error)
        })
      }, 0)
    }
  }, [onRestoreComplete, queryClient, registry])

  useLayoutEffect(() => {
    if (isRestoring) return
    onRestoreComplete()
  }, [isRestoring, onRestoreComplete])

  return <CommunityDbProvider registry={registry}>{children}</CommunityDbProvider>
}

/**
 * Owns the TanStack QueryClient for the community subtree.
 *
 * The client is held in `useState(() => createQueryClient())` so React
 * strict-mode double-invoke in dev doesn't discard queries between mounts and
 * so each SSR request gets its own instance rather than sharing a
 * module-scoped singleton across users. Collections remain alive with this
 * account owner and are cleaned up after its descendants release.
 *
 * `userId` scopes the IndexedDB namespace so account switches never surface
 * the previous session's cached message list. Passing `null` (pre-auth) hits
 * an "anon" namespace that never carries real content.
 */
export function QueryProvider(props: { children: ReactNode; userId: string | null }) {
  const session = useSession()
  return <ScopedQueryProvider key={props.userId ?? "anon"} {...props} session={session} sessionViewer={currentSessionViewer} />
}

function ScopedQueryProvider({
  children,
  userId,
  session,
  sessionViewer,
}: {
  children: ReactNode
  userId: string | null
  session: ReturnType<typeof useSession>
  sessionViewer: () => string | null | undefined
}) {
  const [queryClient] = useState(createQueryClient)
  const [restoreGate] = useState(createRestoreGate)
  const [communityDb] = useState(() => createCommunityDbRegistry(queryClient, userId, { waitForRestore: restoreGate.ready, sessionViewer }))
  // Persister is bound to the userId at construction; on account switch the
  // whole community subtree unmounts and the shell re-renders with the new
  // id, so we don't need to reactively rebuild the persister mid-session.
  const [persister] = useState(() => createIdbPersister(userId, "community", { throttleTime: PERSIST_THROTTLE_MS }))
  const [restore] = useState(() => createCommunityRestorePersister(persister, userId))
  const active = useSelector(communityDb.runtime.lifecycle, (state) => state.active)
  const router = useRouter()
  const settleRestoredAccount = async (input: CommunityRestoredCollections, warmPreviews: boolean) => {
    try {
      if (!communityDb.runtime.lifecycle.get().active) {
        queryClient.clear()
        return
      }
      await restoreCommunityCollections(communityDb, input)
      communityDb.captureRestoredCollections(input)
      const profiles = communityDb.runtime.ws.get()
      if (profiles.profileViewerId !== userId) communityDb.runtime.ws.actions.activateProfileAccount(userId)
      if (warmPreviews && userId && communityDb.runtime.lifecycle.get().active) {
        const generation = communityDb.runtime.lifecycle.get().generation
        const isCurrent = () => {
          const state = communityDb.runtime.lifecycle.get()
          return state.active && state.generation === generation
        }
        try {
          await cacheTransaction("readonly", async (store) => {
            await Promise.all([
              warmHtmlPreviewMemoryHeights(queryClient, userId, { store, isCurrent }),
              warmHtmlPreviewMemorySources(queryClient, userId, { store, isCurrent }),
              warmGenUiMemorySources(queryClient, userId, { store, isCurrent }),
              warmVideoMemoryDimensions(communityDb, userId, { store, isCurrent }),
            ])
          }, { timeoutMs: IDB_RESTORE_TIMEOUT_MS })
        } catch {}
      }
    } finally {
      discardCommunityRestoreReplacements(communityDb)
      restoreGate.release()
    }
    try {
      await communityDb.preload()
      restoreConversationDisplayWindows(communityDb, input)
      if (userId) void hydratePersistedMessageOutbox(communityDb).catch(() => undefined)
    } catch (error: unknown) {
      if (!isAbortError(error)) console.error("Community collection preload failed", error)
    }
  }
  const { isRestoring, flush: flushCoalescedPersist, stop: stopCoalescedPersist } = useCoalescedQueryPersist({
    queryClient,
    persister: restore.persister,
    maxAge: PERSIST_MAX_AGE_MS,
    buster: PERSIST_BUSTER,
    dehydrateOptions: COMMUNITY_DEHYDRATE_OPTIONS,
    coalesceMs: persister.dehydrateCoalesceMs ?? 0,
    onSuccess: async () => {
      const input = restore.takeCollections()
      let current = false
      try {
        current = await persister.isCurrent()
      } catch {
        current = false
      }
      await settleRestoredAccount(current ? input : {}, current)
    },
    onError: async () => {
      restore.takeCollections()
      await settleRestoredAccount({}, false)
    },
  })
  const mediaCacheAdapter = useMemo<MediaCacheAdapter | null>(() => (
    userId
      ? {
          canCacheUrl: (url) => mediaCache.canonicalizeUrl(url) !== null,
          peekObjectUrl: (url) => mediaCache.peekObjectUrl(userId, url),
          readCachedObjectUrl: (url) => mediaCache.readCachedObjectUrl(userId, url),
          warmCache: (url) => { void mediaCache.warmCache(userId, url) },
        }
      : null
  ), [userId])
  useLayoutEffect(() => {
    bindAccountLocalStorageOwner(userId)
    rememberActiveOwnerUserId(userId)
    communityDb.bindAuthentication(sessionViewer, persister.retireAccount, persister.retireChannels, persister.retireAuxiliaryScopes, persister.captureAuxiliaryReadEpoch)
    if (!mediaCacheAdapter) return
    return registerMediaCacheAdapter(mediaCacheAdapter)
  }, [communityDb, mediaCacheAdapter, sessionViewer, persister, userId])
  useLayoutEffect(() => {
    if (!communityDb.confirmAuthentication()) return
    void queryClient.invalidateQueries(
      { predicate: (query) => query.queryKey[0] !== "community" || query.queryKey[1] !== "db" },
      { cancelRefetch: false },
    ).catch(() => undefined)
  }, [communityDb, queryClient, session.data?.user.id, session.error, session.isPending])
  useLayoutEffect(() => {
    const unregisterOwner = registerBusinessSchemaOwner(async invalidatePersisted => {
      if (!invalidatePersisted) {
        stopCoalescedPersist()
        persister.stopPersisting()
      }
      restoreGate.release()
      retireCommunityAccount(communityDb, { clearLocalStorage: false, clearAttachmentSessions: invalidatePersisted })
      if (invalidatePersisted) await communityDb.retireDisk()
    })
    const unregisterProbe = registerAutoReloadCleanlinessProbe(() =>
      isCommunityAccountCleanForAutoReload(communityDb),
    )
    return () => {
      unregisterProbe()
      unregisterOwner()
    }
  }, [communityDb, persister, restoreGate, stopCoalescedPersist])
  const identityRetired = useRef(false)
  const identityChanged = isRejectedSession(session.error) || !session.isPending && !session.error && session.data?.user.id !== userId
  useEffect(() => {
    const identity = session.data?.user
    if (session.isPending || session.error || identity?.id !== userId || !identity.email) return
    let active = true
    void persister.rememberAccountIdentity({ id: identity.id, email: identity.email }, () => {
      if (!active || !communityDb.runtime.lifecycle.get().active || sessionViewer() !== userId) throw new DOMException("Retired account identity", "AbortError")
    }).catch(() => undefined)
    return () => { active = false }
  }, [communityDb, persister, session.data?.user, session.error, session.isPending, sessionViewer, userId])
  useLayoutEffect(() => {
    communityDb.authenticationView.setState((state) => ({ ...state, active: true }))
    return () => {
      communityDb.authenticationView.setState((state) => ({ active: false, generation: state.generation + 1 }))
      const viewer = communityDb.sessionViewer()
      if (viewer !== undefined && viewer !== communityDb.accountId) {
        if (viewer && communityDb.accountId) markAccountSwitchPending("in_app")
        retireCommunityAccount(communityDb)
        restoreGate.release()
        void communityDb.retireDisk().catch(() => undefined)
        void mediaCache.clearAccount(communityDb.accountId)
      }
    }
  }, [communityDb, restoreGate])
  useLayoutEffect(() => {
    if (!identityChanged) return
    if (identityRetired.current) return
    identityRetired.current = true
    suspendMobileSystemNotificationRegistration()
    queuePendingMobileSystemNotificationUnregistration()
    restoreGate.release()
    retireCommunityAccount(communityDb)
    void communityDb.retireDisk().catch(() => undefined)
    void mediaCache.clearAccount(communityDb.accountId)
    if (!session.data?.user.id) router.replace("/sign-in")
  }, [communityDb, identityChanged, restoreGate, router, session.data?.user.id, sessionViewer, userId])
  const onRetired = useCallback((reason: "account" | "device" = "device") => {
    if (!communityDb.runtime.lifecycle.get().active) return
    const viewer = sessionViewer()
    const switchedAccount = viewer !== undefined && viewer !== userId
    if (switchedAccount && viewer && userId) markAccountSwitchPending("reload")
    retireCommunityAccount(communityDb, {
      clearLocalStorage: reason === "device" || switchedAccount,
    })
    if (switchedAccount) void mediaCache.clearAccount(userId)
    window.location.reload()
  }, [communityDb, sessionViewer, userId])
  const lifecyclePersister = useMemo(() => ({
    isCurrent: persister.isCurrent,
    getRetirementStatus: persister.getRetirementStatus,
    flushPendingPersist: () => {
      const pendingDehydrate = flushCoalescedPersist()
      const pendingWrite = persister.flushPendingPersist?.()
      if (!pendingDehydrate) return pendingWrite ?? Promise.resolve()
      return Promise.all([pendingDehydrate, pendingWrite]).then(() => undefined)
    },
  }), [flushCoalescedPersist, persister])
  usePersistedAccountLifecycle(lifecyclePersister, onRetired)
  const hydrated = useHydratedClient()
  const showDevtools = process.env.NODE_ENV !== "production" && hydrated && new URLSearchParams(window.location.search).get("query-devtools") === "1"

  return (
    <QueryClientProvider client={queryClient}>
      <MediaCacheAdapterContext value={mediaCacheAdapter}>
        <IsRestoringProvider value={isRestoring}>
          {active && !identityChanged ? <CommunityDbRuntime
            onRestoreComplete={restoreGate.release}
            queryClient={queryClient}
            registry={communityDb}
          >
            {children}
            {showDevtools ? <ReactQueryDevtools initialIsOpen={false} /> : null}
          </CommunityDbRuntime> : null}
        </IsRestoringProvider>
      </MediaCacheAdapterContext>
    </QueryClientProvider>
  )
}
