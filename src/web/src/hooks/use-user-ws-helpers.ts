import { onlineManager } from "@tanstack/react-query"
import {
  isCommunityEventType,
  type CommunityBrowserEventFailureReason,
} from "@alook/shared"
import { reportClientError } from "@alook/shared/client-errors/collector"
import { authClient } from "@/lib/auth-client"

export function currentSdkWsSession(viewerUserId: string | null | undefined) {
  if (!viewerUserId) return
  const current = authClient.$store.atoms.session.get()
  const data = current.data
  const session = data?.session
  if (
    current.isPending
    || current.error
    || data?.user?.id !== viewerUserId
    || !session
    || session.userId !== viewerUserId
    || !session.id
    || !session.token
  ) {
    return
  }
  const expiresAt = session.expiresAt
  if (
    !(expiresAt instanceof Date)
    || !Number.isFinite(expiresAt.getTime())
    || expiresAt.getTime() <= Date.now()
  ) {
    return
  }
  return data
}

export function isCurrentWsAccount(viewerUserId: string | null | undefined): boolean {
  if (viewerUserId === undefined) return true
  if (!viewerUserId) return false
  const current = authClient.$store.atoms.session.get()
  return current.isPending || Boolean(current.error) || current.data?.user?.id === viewerUserId
}

export function isWsCredentialRejection(event?: Pick<CloseEvent, "code" | "reason">): boolean {
  return event?.code === 1008 && event.reason === "Unauthorized"
}

export function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden"
}

export function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false
}

export function reconcileOnlineManager(): void {
  if (!isBrowserOffline() && !onlineManager.isOnline()) {
    onlineManager.setOnline(true)
    if (typeof navigator !== "undefined" && navigator.onLine === true) {
      reportClientError("Reconciled stuck offline QueryClient onlineManager", {
        kind: "sync_online_reconciled",
        boundary: "use_user_ws",
        code: "online_manager_reconciled",
        noStack: true,
      })
    }
  }
}

export function runLifecycleCallback(
  name: "authenticated" | "initial-authenticated" | "connection-state" | "disconnect" | "foreground" | "reconnect",
  callback: (() => void | Promise<void>) | undefined,
): void {
  if (!callback) return
  try {
    const result = callback()
    if (result && typeof result.then === "function") {
      void result.catch(() => {
        console.warn("[ws] lifecycle callback rejected", { callback: name })
      })
    }
  } catch {
    console.warn("[ws] lifecycle callback threw", { callback: name })
  }
}

export function reportDroppedFrame(
  reason: CommunityBrowserEventFailureReason,
  value?: Record<string, unknown>,
  byteCount?: number,
): void {
  const rawType = value?.type
  const type = isCommunityEventType(rawType) ? rawType : "unknown"
  const metadata = {
    reason,
    type,
    ...(byteCount === undefined ? {} : { byteCount }),
  }
  console.warn("[ws] frame dropped", { event: "community_ws_frame_dropped", ...metadata })
}
