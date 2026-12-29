import { isDesktop, tauriInvoke } from "@alook/shared"
import type { TauriWindow } from "@/lib/native-window-lifecycle"
import {
  parseDesktopSystemNotificationActivation,
  type DesktopSystemNotificationActivation,
} from "./system-notification-route"
import {
  buildSystemNotificationCandidate,
  resolveSystemNotificationCandidate,
  type SystemNotificationCandidate,
} from "./system-notification-candidate"

export type DesktopSystemNotificationCandidate = SystemNotificationCandidate
export const buildDesktopSystemNotificationCandidate = buildSystemNotificationCandidate
export const resolveDesktopSystemNotificationCandidate = resolveSystemNotificationCandidate

type DesktopDismissConversationTarget =
  | { kind: "server"; serverId: string; channelId: string }
  | { kind: "dm"; channelId: string }

const MAX_SHOWN_DESKTOP_TARGETS_PER_VIEWER = 256
const shownDesktopTargets = new Map<string, Map<string, DesktopDismissConversationTarget>>()

function recordShownDesktopNotificationConversation(
  viewerUserId: string,
  target: DesktopDismissConversationTarget,
): void {
  let byChannel = shownDesktopTargets.get(viewerUserId)
  if (!byChannel) {
    byChannel = new Map()
    shownDesktopTargets.set(viewerUserId, byChannel)
  }
  byChannel.delete(target.channelId)
  byChannel.set(target.channelId, target)
  if (byChannel.size > MAX_SHOWN_DESKTOP_TARGETS_PER_VIEWER) {
    const oldest = byChannel.keys().next().value
    if (oldest !== undefined) byChannel.delete(oldest)
  }
}

export function resolveShownDesktopNotificationConversation(
  viewerUserId: string,
  channelId: string,
): DesktopDismissConversationTarget | null {
  return shownDesktopTargets.get(viewerUserId)?.get(channelId) ?? null
}

export function traceNotificationDiagnostic(stage: string, data: Record<string, unknown>) {
  if (
    process.env.NODE_ENV !== "development"
    || process.env.NEXT_PUBLIC_ALOOK_NOTIFICATION_DIAGNOSTICS !== "208"
    || !isDesktop()
  ) {
    return
  }
  try {
    console.info("ALOOK208", JSON.stringify({ stage, timeMs: Date.now(), data }))
  } catch {}
}

export async function showDesktopSystemNotification(
  candidate: DesktopSystemNotificationCandidate,
): Promise<void> {
  if (!isDesktop()) return
  const presentation = (typeof window !== "undefined"
    ? (window as Window & { alookNativeNotificationPresentationV1?: (identity: unknown) => boolean })
        .alookNativeNotificationPresentationV1
    : undefined)
  if (presentation?.({
    viewerUserId: candidate.viewerUserId,
    targetId: candidate.target.channelId,
  }) === true) {
    return
  }
  recordShownDesktopNotificationConversation(
    candidate.viewerUserId,
    candidate.target.kind === "server"
      ? {
          kind: "server",
          serverId: candidate.target.serverId,
          channelId: candidate.target.channelId,
        }
      : { kind: "dm", channelId: candidate.target.channelId },
  )
  await tauriInvoke("desktop_system_notification_show", { candidate })
}

export async function listenDesktopSystemNotificationActivations(
  ready: () => void,
): Promise<() => void> {
  const Channel = (window as TauriWindow).__TAURI__?.core?.Channel
  if (!Channel) throw new Error("native_bridge_unavailable")
  const channel = new Channel()
  channel.onmessage = ready
  const registrationId = await tauriInvoke<number>("desktop_system_notification_listen", { channel })
  return () => {
    void tauriInvoke("desktop_system_notification_unlisten", { registrationId }).catch(() => undefined)
  }
}

export async function peekDesktopSystemNotificationActivation(): Promise<DesktopSystemNotificationActivation | null> {
  const value = await tauriInvoke<unknown>("desktop_system_notification_peek_activation")
  return parseDesktopSystemNotificationActivation(value)
}

export async function ackDesktopSystemNotificationActivation(notificationId: string): Promise<void> {
  await tauriInvoke("desktop_system_notification_ack_activation", { notificationId })
}

export async function clearDesktopSystemNotificationsForViewer(viewerUserId: string): Promise<void> {
  if (!isDesktop()) return
  shownDesktopTargets.delete(viewerUserId)
  await tauriInvoke("desktop_system_notification_clear_viewer", { viewerUserId })
}

export async function dismissDesktopSystemNotification(notificationId: string): Promise<void> {
  traceNotificationDiagnostic("invoke.id.start", { notificationId })
  try {
    await tauriInvoke("desktop_system_notification_dismiss", { notificationId })
    traceNotificationDiagnostic("invoke.id.ok", { notificationId })
  } catch (error) {
    traceNotificationDiagnostic("invoke.id.error", {
      notificationId,
      errorType: typeof error,
      nativeError: typeof error === "string" ? error : null,
    })
    throw error
  }
}

export async function dismissDesktopSystemNotificationConversation(
  viewerUserId: string,
  target: DesktopDismissConversationTarget,
): Promise<void> {
  traceNotificationDiagnostic("invoke.conversation.start", { viewerUserId, target })
  try {
    await tauriInvoke("desktop_system_notification_dismiss_conversation", { viewerUserId, target })
    shownDesktopTargets.get(viewerUserId)?.delete(target.channelId)
    traceNotificationDiagnostic("invoke.conversation.ok", { viewerUserId, target })
  } catch (error) {
    traceNotificationDiagnostic("invoke.conversation.error", {
      viewerUserId,
      target,
      errorType: typeof error,
      nativeError: typeof error === "string" ? error : null,
    })
    throw error
  }
}
