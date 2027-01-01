"use client"
import { PUSH_E2E_DISPATCH_EVENT } from "@alook/shared/analytics";
import { finishAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation";
import { createNotificationActivationDrain } from "@/lib/community/notifications/notification-activation-drain";
import { businessSchemaLifecycle } from "@/lib/business-schema-lifecycle"
import { releasePushActivationLock } from "@/lib/service-worker/auto-reload-guard"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import {
  recordClientErrorBreadcrumb,
  reportClientError,
  type MobilePushWakeOutcome,
  type MobilePushWakeSource,
  type NotifPipelineOutcome,
} from "@/lib/client-errors"
import { listenNativeWindowLifecycle } from "@/lib/native-window-lifecycle"
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import { useQueryClient, QueryObserver, type QueryClient } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotOwnerCurrent } from "@/lib/community-db/sync"
import { useCommunityViewSource } from "./use-community-view-source"
import { isAbortError } from "@/lib/errors"
import { normalizeCommunityHref, resolveCommunityModulePlan, type CommunityCommittedFrame } from "@/lib/community/navigation/community-route"
import { conversationEntryOptions, type ConversationEntryResource } from "@/lib/community/navigation/conversation-entry"
import { cachedConversationNavigationHref } from "@/lib/community/navigation/navigation-metadata"
import { useCommunityRouteFrame, type NativeNotificationConversationConsumer, type CommunityNavigationController } from "@/contexts/community/route-frame"
import { isDesktop, isMobile } from "@alook/shared"
import { parseOpenPanelDeepLink } from "@alook/shared/app-action"
import { dispatchAppAction } from "@/lib/community/app-action-dispatch"
import { getCommunityRuntime } from "@/stores/community/runtime"
import {
  ackDesktopSystemNotificationActivation,
  clearDesktopSystemNotificationsForViewer,
  dismissDesktopSystemNotification,
  dismissDesktopSystemNotificationConversation,
  listenDesktopSystemNotificationActivations,
  peekDesktopSystemNotificationActivation,
  traceNotificationDiagnostic,
} from "@/lib/community/notifications/desktop-system-notification"
import {
  systemNotificationHref,
  systemNotificationPathname,
  type DesktopSystemNotificationActivation,
} from "@/lib/community/notifications/system-notification-route"
import {
  ackMobileSystemNotificationActivation,
  acknowledgeMobileSystemNotificationRegistration,
  checkMobileSystemNotificationPermission,
  classifyMobilePushPeekError,
  clearMobileDirectReplyToken,
  clearMobileSystemNotificationsForViewer,
  clearPendingMobileSystemNotificationUnregistration,
  createMobileSystemNotificationActivationController,
  createMobileSystemNotificationRegistrationController,
  deleteMobileSystemNotificationRegistration,
  dismissMobileSystemNotification,
  dismissMobileSystemNotificationConversation,
  listenMobileSystemNotificationSignals,
  peekMobileSystemNotificationActivation,
  postMobileLiveActivityToken,
  postMobileSystemNotificationRegistration,
  readPendingMobileSystemNotificationUnregistration,
  requestMobileSystemNotificationPermission,
  resetMobileLiveActivityTokenSyncCache,
  resumeMobileSystemNotificationRegistration,
  snapshotMobileSystemNotificationRegistration,
} from "@/lib/community/notifications/mobile-system-notification"
import { useMobileLiveStatusSync } from "./use-mobile-live-status-sync"
import {
  createNativeSystemNotificationConversationDismissalQueue,
  createNativeSystemNotificationDismissalQueue,
  type NativeSystemNotificationConversation,
  type NativeSystemNotificationPlatform,
} from "@/lib/community/notifications/native-system-notification-dismissal"
import {
  clearWebSystemNotificationsForViewer,
  dismissWebSystemNotificationConversation,
  listenWebSystemNotificationActivations,
  reportNotificationPipeline,
} from "@/lib/community/notifications/web-system-notification"

export type RequestNativeConversationDismissal = (viewerUserId: string, target: NativeSystemNotificationConversation) => void
const nativeRetryDelays = [1_000, 5_000, 30_000, 60_000] as const
const MOBILE_WAKE_TO_NOTIF_OUTCOME: Record<MobilePushWakeOutcome, NotifPipelineOutcome | null> = {
  navigated: "ok",
  viewer_mismatch: "stale",
  aborted: "suppressed",
  navigate_failed: "error",
  ack_failed: "error",
  peek_failed: null,
}
function toOwnerGuard(assertOwner: () => void, signal: AbortSignal): ActiveViewGuard {
  return Object.assign(() => assertOwner(), { signal })
}
async function nativeCommand<T>(
  client: QueryClient,
  key: readonly unknown[],
  original: ActiveViewGuard,
  load: () => Promise<T>,
  retry = false,
): Promise<T> {
  original()
  return await client.getMutationCache().build<T, Error, void, unknown>(client, {
    mutationKey: key,
    gcTime: 0,
    scope: { id: JSON.stringify(key) },
    retry: (count, error) => retry && !isAbortError(error) && !original.signal.aborted && count < nativeRetryDelays.length,
    retryDelay: (count) => nativeRetryDelays[Math.min(count, nativeRetryDelays.length - 1)]!,
    mutationFn: async () => { original(); const result = await load(); original(); return result },
  }).execute(undefined)
}
async function nativeRead<T>(client: QueryClient, key: readonly unknown[], original: ActiveViewGuard, load: (options: { signal: AbortSignal; assertActive: () => void }) => Promise<T>, retry = false) {
  original()
  const token = captureCommunityLiveSnapshotToken(client)
  const options = { queryKey: key, gcTime: 0, staleTime: 0,
    retry: (count: number, error: Error) => retry && !isAbortError(error) && count < nativeRetryDelays.length,
    retryDelay: (count: number) => nativeRetryDelays[Math.min(count, nativeRetryDelays.length - 1)]!,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const assertActive = () => assertCommunityLiveSnapshotOwnerCurrent(client, token, signal)
      assertActive()
      const value = await load({ signal, assertActive })
      assertActive()
      return value
    },
  }
  const observer = new QueryObserver(client, { ...options, enabled: false })
  const release = observer.subscribe(() => undefined)
  original.signal.addEventListener("abort", release, { once: true })
  try { const value = await client.query({ ...options, select: undefined }); original(); return value }
  finally { original.signal.removeEventListener("abort", release); release() }
}

function conversationKey(target: NativeSystemNotificationConversation) {
  return target.kind === "dm"
    ? `dm:${target.channelId}`
    : `server:${target.serverId}:${target.channelId}`
}

function dismissNativeSystemNotificationConversation(
  platform: NativeSystemNotificationPlatform,
  viewerUserId: string,
  target: NativeSystemNotificationConversation,
) {
  if (platform === "desktop") {
    return dismissDesktopSystemNotificationConversation(viewerUserId, target)
  }
  return dismissMobileSystemNotificationConversation(viewerUserId, target.channelId)
}

function drainNativeSystemNotificationConversationDismissals(
  platform: NativeSystemNotificationPlatform,
  viewerUserId: string,
  queue: ReturnType<typeof createNativeSystemNotificationConversationDismissalQueue>,
  client: QueryClient,
  original: ActiveViewGuard,
) {
  for (const { target, revision } of queue.pending(platform, viewerUserId)) {
    const key = ["community", "native-conversation-dismiss", platform, viewerUserId, conversationKey(target)]
    const pendingMutations = client.getMutationCache().findAll({ mutationKey: key, status: "pending" }).length
    traceNotificationDiagnostic("queue.drain", { platform, viewerUserId, target, revision, pendingMutations })
    if (pendingMutations) continue
    void nativeCommand(client, key, original, async () => {
      await dismissNativeSystemNotificationConversation(platform, viewerUserId, target)
      original()
      const completed = queue.complete(platform, viewerUserId, target, revision)
      traceNotificationDiagnostic("queue.complete", { platform, viewerUserId, target, revision, completed })
    }).catch((error: unknown) => {
      traceNotificationDiagnostic("queue.retained", { platform, viewerUserId, target, revision,
        sourceRetired: original.signal.aborted, errorType: typeof error,
        nativeError: typeof error === "string" ? error : null })
    }).finally(() => {
      try { original() } catch { return }
      if (queue.pending(platform, viewerUserId).some((entry) => conversationKey(entry.target) === conversationKey(target) && entry.revision !== revision)) {
        drainNativeSystemNotificationConversationDismissals(platform, viewerUserId, queue, client, original)
      }
    })
  }
}

function queueNativeSystemNotificationConversationDismissal(
  platform: NativeSystemNotificationPlatform,
  viewerUserId: string,
  target: NativeSystemNotificationConversation,
  queue: ReturnType<typeof createNativeSystemNotificationConversationDismissalQueue>,
  client: QueryClient,
  original: ActiveViewGuard,
) {
  const queued = queue.queue(platform, viewerUserId, target)
  traceNotificationDiagnostic("queue.write", { platform, viewerUserId, dismissalTarget: target, queued })
  drainNativeSystemNotificationConversationDismissals(platform, viewerUserId, queue, client, original)
}

const embeddedNotificationConsumers = new Set<NativeNotificationConversationConsumer>()

export async function clearNativeSystemNotificationsForViewer(viewerUserId: string): Promise<void> {
  if (!viewerUserId) return
  if (isDesktop()) {
    await clearDesktopSystemNotificationsForViewer(viewerUserId).catch(() => undefined)
  } else if (isMobile()) {
    await clearMobileSystemNotificationsForViewer(viewerUserId).catch(() => undefined)
  } else {
    await clearWebSystemNotificationsForViewer(viewerUserId).catch(() => undefined)
  }
}

export function useNativeSystemNotificationConversationDismissal(
  viewerUserId: string,
  target: NativeSystemNotificationConversation,
  ready: boolean,
  options?: { embedded?: boolean },
) {
  const embedded = options?.embedded === true
  const client = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()!
  const onlineAccount = useSelector(registry.authenticationBindings, registry.isOnlineAccount)
  const { frame, navigation, notificationConsumer: notificationConsumerRef } = useCommunityRouteFrame()
  const current = useRef({ frame, navigation })
  useLayoutEffect(() => { current.current = { frame, navigation } }, [frame, navigation])
  const source = useCommunityViewSource(`native-conversation-dismiss:${viewerUserId}:${target.channelId}`, ready)
  const captureIntent = navigation.captureIntent
  const kind = target.kind
  const channelId = target.channelId
  const serverId = target.kind === "server" ? target.serverId : undefined
  useEffect(() => {
    traceNotificationDiagnostic("ready.effect", { viewerUserId, kind, serverId, channelId, ready,
      frame: current.current.frame, publishedHref: current.current.navigation.publishedHref,
      navigationPending: current.current.navigation.navigationPending, visibility: document.visibilityState })
    if (!ready || !onlineAccount || !registry.isOnlineAccount()) return
    const platform = isDesktop() ? "desktop" : isMobile() ? "mobile" : "web"
    const dismissalTarget: NativeSystemNotificationConversation = kind === "server"
      ? { kind, serverId: serverId!, channelId } : { kind, channelId }
    const queue = platform === "web"
      ? null
      : createNativeSystemNotificationConversationDismissalQueue({
          getItem: (storageKey) => window.localStorage.getItem(storageKey),
          setItem: (storageKey, value) => window.localStorage.setItem(storageKey, value),
          removeItem: (storageKey) => window.localStorage.removeItem(storageKey),
        })
    let original: ActiveViewGuard
    try {
      const captured = source.capture()
      original = toOwnerGuard(captured.assertOwner, captured.signal)
      original()
    }
    catch (error) { if (isAbortError(error)) return; throw error }
    const intent = captureIntent()
    const consumer: NativeNotificationConversationConsumer = {
      matches: (viewer, targetId) => {
        try { original() } catch {
          traceNotificationDiagnostic("ready.retired", { viewerUserId, dismissalTarget })
          return false
        }
        const route = current.current
        let intentCurrent: boolean | undefined
        const routeMatches = embedded
          ? !route.navigation.navigationPending
          : !route.navigation.navigationPending
            && route.frame.pathname === systemNotificationPathname(dismissalTarget)
            && normalizeCommunityHref(route.navigation.publishedHref).pathname === route.frame.pathname
        const matches = viewer === viewerUserId && targetId === channelId && (intentCurrent = intent())
          && document.visibilityState === "visible" && routeMatches
        traceNotificationDiagnostic("ready.matches", { viewerUserId, viewer, targetId, dismissalTarget,
          sourceCurrent: true, intentCurrent: intentCurrent ?? null, matches,
          frame: route.frame, publishedHref: route.navigation.publishedHref,
          navigationPending: route.navigation.navigationPending, visibility: document.visibilityState })
        return matches
      },
      requestDismiss: () => {
        if (!consumer.matches(viewerUserId, channelId)) return
        if (platform === "web") {
          void dismissWebSystemNotificationConversation(viewerUserId, channelId).catch(() => undefined)
          return
        }
        queueNativeSystemNotificationConversationDismissal(
          platform,
          viewerUserId,
          dismissalTarget,
          queue!,
          client,
          original,
        )
      },
    }
    if (embedded) {
      embeddedNotificationConsumers.add(consumer)
    } else {
      const actual = current.current
      if (notificationConsumerRef && !actual.navigation.navigationPending
        && actual.frame.pathname === systemNotificationPathname(dismissalTarget)
        && normalizeCommunityHref(actual.navigation.publishedHref).pathname === actual.frame.pathname) {
        notificationConsumerRef.current = consumer
      }
    }
    consumer.requestDismiss()
    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      recordClientErrorBreadcrumb("notif:dismiss")
      consumer.requestDismiss()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      document.removeEventListener("visibilitychange", onVisible)
      if (embedded) {
        embeddedNotificationConsumers.delete(consumer)
      } else if (notificationConsumerRef?.current === consumer) {
        notificationConsumerRef.current = null
      }
    }
  }, [channelId, client, embedded, kind, ready, serverId, source, viewerUserId, notificationConsumerRef,
    frame.pathname, navigation.publishedHref, navigation.navigationPending, captureIntent, onlineAccount, registry])
}

const MAX_PENDING_DISMISSAL_DRAIN = 16

function dismissPendingNativeSystemNotification(
  platform: "desktop" | "mobile",
  viewerUserId: string,
  pathname: string,
  dismissal: ReturnType<typeof createNativeSystemNotificationDismissalQueue>,
  dismiss: (notificationId: string) => Promise<void>,
  client: QueryClient,
  original: ActiveViewGuard,
  remaining = MAX_PENDING_DISMISSAL_DRAIN,
) {
  const notificationId = dismissal.peek(platform, viewerUserId, pathname)
  if (!notificationId) return
  const key = [
    "community",
    "native-notification-dismiss",
    platform,
    viewerUserId,
    pathname,
    notificationId,
  ]
  if (client.getMutationCache().findAll({ mutationKey: key, status: "pending" }).length) return
  let completed = false
  void nativeCommand(client, key, original, async () => {
    await dismiss(notificationId)
    original()
    completed = dismissal.complete(platform, viewerUserId, pathname, notificationId)
  }).then(() => {
    if (!completed || remaining <= 1) return
    original()
    if (dismissal.peek(platform, viewerUserId, pathname)) {
      dismissPendingNativeSystemNotification(
        platform,
        viewerUserId,
        pathname,
        dismissal,
        dismiss,
        client,
        original,
        remaining - 1,
      )
    }
  }).catch(() => undefined)
}

export type DesktopSystemNotificationActivationDeps = {
  listen: (ready: () => void) => Promise<() => void>
  peek: () => Promise<DesktopSystemNotificationActivation | null>
  ack?: (notificationId: string) => Promise<void>
  expectedViewerUserId?: string
  queueDismiss: (notificationId: string, href: string, targetId?: string) => void
  prewarm?: (activation: DesktopSystemNotificationActivation, href: string) => void
  navigate: (href: string) => void
}

function prewarmNotificationConversation(
  client: QueryClient,
  viewerUserId: string,
  original: ActiveViewGuard,
  target: {
    channelId: string
    serverId: string | null
    messageId?: string
    seq?: number
  },
) {
  try { original() } catch { return }
  if (typeof navigator !== "undefined" && navigator.onLine === false) return
  const registry = getCommunityDbRegistry(client)
  if (
    !registry
    || registry.accountId !== viewerUserId
    || !registry.isOnlineAccount()
    || !registry.runtime.lifecycle.get().active
  ) return
  const sessionViewer = registry.sessionViewer()
  if (sessionViewer !== undefined && sessionViewer !== viewerUserId) return
  if (registry.runtime.ws.actions.isChannelAccessRevoked(target.channelId, target.serverId)) return
  const options = conversationEntryOptions(client, {
    channelId: target.channelId,
    serverId: target.serverId,
  })
  const cached = client.getQueryData<ConversationEntryResource>(options.queryKey)
  const missingNotifiedMessage = Boolean(
    (target.messageId && !registry.collections.messages.has(target.messageId))
    || (target.seq !== undefined && (!cached || cached.latestSeqAtEntry < target.seq)),
  )
  void client.query({
    ...options,
    ...(missingNotifiedMessage ? { staleTime: 0 } : {}),
    retry: false,
    select: undefined,
  }).catch(() => undefined)
}

export function createDesktopSystemNotificationActivationController(
  deps: DesktopSystemNotificationActivationDeps,
) {
  const activation = createNotificationActivationDrain({
    surface: "desktop",
    peek: () => deps.peek(),
    ack: deps.ack,
    expectedViewerUserId: deps.expectedViewerUserId,
    hrefFor: (value) => systemNotificationHref(value.target),
    targetIdFor: (value) => value.target.channelId,
    queueDismiss: (id, href, targetId) => deps.queueDismiss(id, href, targetId),
    prewarm: deps.prewarm,
    navigate: (href) => deps.navigate(href),
    shouldAbortAck: () => businessSchemaLifecycle.get().phase !== "current",
  })
  let unlisten: (() => void) | undefined
  return {
    async connect() {
      const stop = await deps.listen(() => { void activation.drain().catch(() => undefined) })
      if (activation.disposed) { stop(); return }
      unlisten = stop
      await activation.drain("mount")
    },
    dispose() {
      if (activation.disposed) return
      activation.dispose()
      unlisten?.()
      unlisten = undefined
    },
  }
}

export function useNativeSystemNotifications(
  viewerUserId: string,
  frame: CommunityCommittedFrame,
  navigation: CommunityNavigationController,
  notificationConsumer: RefObject<NativeNotificationConversationConsumer | null>,
) {
  const currentRoute = useRef({ frame, navigation })
  const committedDismissal = useRef<() => void>(() => undefined)
  const conversationDismissal = useRef<RequestNativeConversationDismissal | null>(null)
  const previousViewerRef = useRef<string | null>(null)
  useLayoutEffect(() => { currentRoute.current = { frame, navigation } }, [frame, navigation])
  const client = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()!
  const onlineAccount = useSelector(registry.authenticationBindings, registry.isOnlineAccount)
  const source = useCommunityViewSource(`native-notifications:${viewerUserId}`)
  useMobileLiveStatusSync(viewerUserId)
  useEffect(() => {
    if (previousViewerRef.current && previousViewerRef.current !== viewerUserId) {
      void clearNativeSystemNotificationsForViewer(previousViewerRef.current)
      void clearMobileDirectReplyToken()
      resetMobileLiveActivityTokenSyncCache()
    }
    previousViewerRef.current = viewerUserId
  }, [viewerUserId])
  useEffect(() => {
    if (!onlineAccount || !registry.isOnlineAccount()) return
    let original: ActiveViewGuard
    try {
      const captured = source.capture()
      original = toOwnerGuard(captured.assertOwner, captured.signal)
      original()
    }
    catch (error) { if (isAbortError(error)) return; throw error }
    const presentationWindow = window as Window & { alookNativeNotificationPresentationV1?: (identity: unknown) => boolean }
    const presentation = (identity: unknown) => {
      try { original() } catch { return false }
      if (!identity || typeof identity !== "object" || Array.isArray(identity)) return false
      const value = identity as Record<string, unknown>
      if (Object.keys(value).length !== 2 || typeof value.viewerUserId !== "string"
        || typeof value.targetId !== "string" || value.viewerUserId !== viewerUserId) {
        return false
      }
      if (notificationConsumer.current?.matches(value.viewerUserId, value.targetId) === true) {
        return true
      }
      for (const embedded of embeddedNotificationConsumers) {
        if (embedded.matches(value.viewerUserId, value.targetId)) return true
      }
      return false
    }
    presentationWindow.alookNativeNotificationPresentationV1 = presentation
    const requestCurrentDismissal = () => {
      try { original() } catch { return }
      notificationConsumer.current?.requestDismiss()
      for (const embedded of embeddedNotificationConsumers) {
        embedded.requestDismiss()
      }
    }
    const key = (...parts: readonly unknown[]) => ["community", "native-notifications", viewerUserId, ...parts]
    const dismissal = createNativeSystemNotificationDismissalQueue({
      getItem: (key) => window.sessionStorage.getItem(key),
      setItem: (key, value) => window.sessionStorage.setItem(key, value),
      removeItem: (key) => window.sessionStorage.removeItem(key),
      now: () => Date.now(),
    })
    const conversationDismissals = createNativeSystemNotificationConversationDismissalQueue({
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
      removeItem: (key) => window.localStorage.removeItem(key),
    })
    const platform = isDesktop() ? "desktop" : isMobile() ? "mobile" : "web"
    const dismissConversation: RequestNativeConversationDismissal = (viewer, target) => {
      if (viewer !== viewerUserId) return
      try { original() } catch { return }
      if (platform === "web") {
        void dismissWebSystemNotificationConversation(viewer, target.channelId).catch(() => undefined)
        return
      }
      queueNativeSystemNotificationConversationDismissal(platform, viewer, target, conversationDismissals, client, original)
    }
    conversationDismissal.current = dismissConversation
    const dismissPending = (releaseLock = true) => {
      try { original() } catch { return }
      const { frame: actualFrame, navigation: currentNavigation } = currentRoute.current
      if (
        currentNavigation.navigationPending
        || normalizeCommunityHref(currentNavigation.publishedHref).pathname !== actualFrame.pathname
      ) {
        return
      }
      if (releaseLock) releasePushActivationLock()
      if (platform === "web") return
      dismissPendingNativeSystemNotification(
        platform,
        viewerUserId,
        actualFrame.pathname,
        dismissal,
        platform === "desktop" ? dismissDesktopSystemNotification : dismissMobileSystemNotification,
        client,
        original,
      )
    }
    const dismissPendingWithLock = () => dismissPending(true)
    committedDismissal.current = dismissPendingWithLock
    const releaseDismissal = () => {
      releasePushActivationLock()
      if (presentationWindow.alookNativeNotificationPresentationV1 === presentation) {
        delete presentationWindow.alookNativeNotificationPresentationV1
      }
      if (committedDismissal.current === dismissPendingWithLock) {
        committedDismissal.current = () => undefined
      }
      if (conversationDismissal.current === dismissConversation) conversationDismissal.current = null
    }

    if (platform === "desktop") {
      const drainConversations = () => drainNativeSystemNotificationConversationDismissals(
        "desktop",
        viewerUserId,
        conversationDismissals, client, original,
      )
      dismissPending()
      drainConversations()
      window.addEventListener("focus", dismissPendingWithLock)
      window.addEventListener("focus", drainConversations)
      window.addEventListener("focus", requestCurrentDismissal)
      window.addEventListener("online", drainConversations)
      const browserDeps: DesktopSystemNotificationActivationDeps = {
        listen: (wake) => listenDesktopSystemNotificationActivations(() => { requestCurrentDismissal(); wake() }),
        peek: () => nativeCommand(client, key("desktop", "peek"), original, peekDesktopSystemNotificationActivation),
        ack: (notificationId) => nativeCommand(
          client,
          key("desktop", "ack", notificationId),
          original,
          () => ackDesktopSystemNotificationActivation(notificationId),
        ),
        expectedViewerUserId: viewerUserId,
        queueDismiss: (notificationId, href, targetId) => {
          original(); dismissal.queue("desktop", viewerUserId, notificationId, normalizeCommunityHref(href).pathname, targetId)
        },
        prewarm: (activation) => {
          prewarmNotificationConversation(client, viewerUserId, original, {
            channelId: activation.target.channelId,
            serverId: activation.target.kind === "server" ? activation.target.serverId : null,
            messageId: activation.target.messageId,
            seq: activation.target.seq,
          })
        },
        navigate: (href) => { original(); currentRoute.current.navigation.pushImmediate(href); dismissPending() },
      }
      const controller = createDesktopSystemNotificationActivationController(browserDeps)
      void controller.connect().catch(() => controller.dispose())
      return () => {
        window.removeEventListener("focus", dismissPendingWithLock)
        window.removeEventListener("focus", drainConversations)
        window.removeEventListener("focus", requestCurrentDismissal)
        window.removeEventListener("online", drainConversations)
        controller.dispose()
        releaseDismissal()
      }
    }

    if (platform === "web") {
      window.addEventListener("focus", requestCurrentDismissal)
      const stopListening = listenWebSystemNotificationActivations((data, reply) => {
        try {
          original()
        } catch {
          reportNotificationPipeline("tap", "stale")
          reply({ accepted: false, reason: "unavailable" })
          return
        }
        if (data.viewerUserId !== viewerUserId) {
          reportNotificationPipeline("tap", "stale")
          reply({ accepted: false, reason: "viewer-mismatch" })
          return
        }
        prewarmNotificationConversation(client, viewerUserId, original, {
          channelId: data.targetId,
          serverId: data.serverId ?? null,
          messageId: data.messageId,
          ...(data.seq !== undefined ? { seq: data.seq } : {}),
        })
        startAnalyticsTimer(PUSH_E2E_DISPATCH_EVENT, PUSH_E2E_DISPATCH_EVENT, {
          surface: "web", target: "click_land", matchId: data.targetId, emitPhaseSpans: false, allowHiddenStart: true,
        })
        try {
          currentRoute.current.navigation.pushImmediate(data.href)
        } catch (error) {
          finishAnalyticsTimer(PUSH_E2E_DISPATCH_EVENT, {
            matchId: data.targetId, outcome: "error", errorCode: "navigate_failed",
          })
          throw error
        }
        void dismissWebSystemNotificationConversation(viewerUserId, data.targetId).catch(() => {
          reportNotificationPipeline("dismiss", "error")
        })
        reportNotificationPipeline("tap", "ok")
        reply({ accepted: true })
      })
      return () => {
        window.removeEventListener("focus", requestCurrentDismissal)
        stopListening()
        releaseDismissal()
      }
    }

    if (platform !== "mobile") return releaseDismissal

    resumeMobileSystemNotificationRegistration()
    dismissPending(false)

    const registration = createMobileSystemNotificationRegistrationController({
      checkPermission: () => nativeRead(client, key("mobile", "permission"), original, () => checkMobileSystemNotificationPermission(), true),
      requestPermission: () => nativeCommand(client, key("mobile", "request-permission"), original, requestMobileSystemNotificationPermission),
      snapshot: () => nativeRead(client, key("mobile", "registration"), original, () => snapshotMobileSystemNotificationRegistration(), true),
      register: (snapshot) => nativeCommand(client, key("mobile", "register"), original, () => postMobileSystemNotificationRegistration(snapshot, fetch, { signal: original.signal, assertActive: original, accountId: viewerUserId }), true),
      acknowledge: (token) => nativeCommand(client, key("mobile", "acknowledge"), original, () => acknowledgeMobileSystemNotificationRegistration(token), true),
      syncLiveActivityToken: (input) => nativeCommand(
        client,
        key("mobile", "live-activity-token", input.installationId, input.kind),
        original,
        () => postMobileLiveActivityToken(input, fetch, {
          signal: original.signal,
          assertActive: original,
          accountId: viewerUserId,
        }),
      ),
      unregister: (id, proof) => nativeCommand(client, key("mobile", "unregister", id), original, () => deleteMobileSystemNotificationRegistration(id, fetch, { signal: original.signal, assertActive: original, accountId: viewerUserId, ...proof }), true),
      readPendingUnregistration: readPendingMobileSystemNotificationUnregistration,
      clearPendingUnregistration: clearPendingMobileSystemNotificationUnregistration,
    })
    const activation = createMobileSystemNotificationActivationController({
      peek: () => nativeCommand(client, key("mobile", "peek"), original, peekMobileSystemNotificationActivation),
      ack: (notificationId) => nativeCommand(
        client,
        key("mobile", "ack", notificationId),
        original,
        () => ackMobileSystemNotificationActivation(notificationId),
      ),
      expectedViewerUserId: viewerUserId,
      resolveHref: (activation) => {
        original()
        if (activation.deepLinkPath) return activation.deepLinkPath
        if (typeof activation.serverId === "string") {
          return systemNotificationHref({
            kind: "server",
            serverId: activation.serverId,
            channelId: activation.targetId,
            seq: activation.seq ?? null,
          })
        }
        if (activation.targetKind === "dm") {
          return systemNotificationHref({
            kind: "dm",
            channelId: activation.targetId,
            seq: activation.seq ?? null,
          })
        }
        return cachedConversationNavigationHref(
          client,
          viewerUserId,
          activation.targetId,
          activation.seq ?? null,
        )
      },
      queueDismiss: (notificationId, href, targetId) => {
        original()
        dismissal.queue(
          "mobile",
          viewerUserId,
          notificationId,
          normalizeCommunityHref(href).pathname,
          targetId,
        )
      },
      prewarm: (activation, href) => {
        const main = resolveCommunityModulePlan(href).main
        if (main.kind !== "dm" && main.kind !== "server-conversation") return
        prewarmNotificationConversation(client, viewerUserId, original, {
          channelId: main.kind === "dm" ? main.dmId : main.leafId,
          serverId: main.kind === "dm" ? null : main.serverId,
          messageId: activation.messageId,
          ...(activation.seq !== undefined ? { seq: activation.seq } : {}),
        })
      },
      navigate: (href) => {
        original()
        const openPanel = parseOpenPanelDeepLink(href)
        if (openPanel) {
          dispatchAppAction(openPanel, {
            source: "live_status",
            isMobile: true,
            currentPathname: normalizeCommunityHref(currentRoute.current.navigation.publishedHref).pathname,
            openTasksPanel: () => getCommunityRuntime(client).ui.actions.openTasksPanel(),
            navigate: (path) => currentRoute.current.navigation.pushImmediate(path),
          })
          dismissPending()
          return
        }
        currentRoute.current.navigation.pushImmediate(href)
        dismissPending()
      },
      shouldAbortAck: () => businessSchemaLifecycle.get().phase !== "current",
      onOutcome: (event) => {
        const wakeSource = (event.source as MobilePushWakeSource | undefined) ?? "mount"
        const peekReason = event.outcome === "peek_failed"
          ? classifyMobilePushPeekError(event.error)
          : undefined
        reportClientError(
          peekReason
            ? { name: peekReason, message: "Mobile push activation wake" }
            : "Mobile push activation wake",
          {
            kind: "mobile_push_wake",
            boundary: "mobile_push_wake",
            code: event.outcome,
            noStack: true,
            breadcrumbs: [],
            force: true,
            state: {
              wakeSource,
              wakeOutcome: event.outcome,
              durationMs: Math.round(event.durationMs),
            },
          },
        )
        const notifOutcome = MOBILE_WAKE_TO_NOTIF_OUTCOME[event.outcome]
        if (notifOutcome) {
          reportNotificationPipeline("tap", notifOutcome, event.durationMs)
        }
      },
    })
    let disposed = false
    let unlisten: (() => void) | undefined
    let listenInFlight = false
    let listenAttempt = 0
    let listenRetryTimer: ReturnType<typeof setTimeout> | undefined

    const ensureMobileListener = async (): Promise<void> => {
      if (disposed || unlisten || listenInFlight) return
      listenInFlight = true
      try {
        const stop = await listenMobileSystemNotificationSignals(() => synchronize("channel"))
        if (disposed) {
          stop()
          return
        }
        unlisten = stop
        listenAttempt = 0
      } catch {
        unlisten = undefined
        if (!disposed) {
          const delay = nativeRetryDelays[Math.min(listenAttempt, nativeRetryDelays.length - 1)]!
          listenAttempt += 1
          clearTimeout(listenRetryTimer)
          listenRetryTimer = setTimeout(() => {
            void ensureMobileListener()
          }, delay)
        }
      } finally {
        listenInFlight = false
      }
    }

    const synchronize = (wakeSource: MobilePushWakeSource) => {
      recordClientErrorBreadcrumb(`notif:wake:${wakeSource}`)
      void ensureMobileListener()
      void activation.drain(wakeSource).catch(() => undefined)
      requestCurrentDismissal()
      dismissPending(false)
      drainNativeSystemNotificationConversationDismissals(
        "mobile",
        viewerUserId,
        conversationDismissals,
        client,
        original,
      )
      void registration.sync().catch(() => undefined)
    }
    const onOnline = () => synchronize("online")
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") synchronize("visibility")
    }
    const onPageShow = () => synchronize("visibility")
    const onPageResume = () => synchronize("resume")
    const unlistenLifecycle = listenNativeWindowLifecycle({
      resumed: () => synchronize("resume"),
      suspended: () => {},
    })
    window.addEventListener("online", onOnline)
    window.addEventListener("pageshow", onPageShow)
    document.addEventListener("visibilitychange", onVisibilityChange)
    document.addEventListener("resume", onPageResume)

    drainNativeSystemNotificationConversationDismissals(
      "mobile",
      viewerUserId,
      conversationDismissals,
      client,
      original,
    )
    void (async () => {
      await ensureMobileListener()
      if (disposed) return
      await Promise.all([registration.sync(true), activation.drain("mount")])
    })()

    return () => {
      disposed = true
      clearTimeout(listenRetryTimer)
      unlistenLifecycle()
      window.removeEventListener("online", onOnline)
      window.removeEventListener("pageshow", onPageShow)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      document.removeEventListener("resume", onPageResume)
      unlisten?.()
      registration.dispose()
      activation.dispose()
      releaseDismissal()
    }
  }, [viewerUserId, client, source, notificationConsumer, onlineAccount, registry])
  useEffect(() => { committedDismissal.current() }, [frame.href, navigation.publishedHref, navigation.navigationPending])
  return useCallback<RequestNativeConversationDismissal>((viewer, target) => {
    conversationDismissal.current?.(viewer, target)
  }, [])
}
