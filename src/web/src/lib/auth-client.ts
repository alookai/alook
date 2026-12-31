"use client"
import { beginSessionSignOut } from "./session-transport"
import { authClient, currentSessionViewer } from "./auth-session"
import { clearFirstTouchAttribution } from "./first-touch-attribution"
export { authClient, signIn, signUp, useSession, currentSessionViewer } from "./auth-session"

type SignOutHeaders = NonNullable<Parameters<typeof authClient.signOut>[1]>["headers"]

function mergeSignOutHeaders(existing: SignOutHeaders, headerName: string, installationId: string): SignOutHeaders {
  if (!existing) return { [headerName]: installationId }
  if (existing instanceof Headers) {
    const headers = new Headers(existing)
    headers.set(headerName, installationId)
    return headers
  }
  return { ...existing, [headerName]: installationId }
}

async function signOutOriginal(assertOriginal: () => void, args: Parameters<typeof authClient.signOut>) {
  const options = { ...args[1], ...args[0]?.fetchOptions }
  const assertActive = () => { if (options?.signal?.aborted) throw new DOMException("Retired sign-out", "AbortError"); assertOriginal() }
  assertActive()
  let accountId: string | undefined
  try { accountId = currentSessionViewer() ?? undefined } catch { accountId = undefined }
  const lease = beginSessionSignOut(assertActive)
  const [
    desktopNotifications,
    mobileNotifications,
    mobileLiveStatus,
    webNotifications,
    nativeUnreadBadge,
    deviceSchema,
    mobileShareIn,
    mediaCacheMod,
    ownerAuthMod,
  ] = await Promise.all([
    import("@/lib/community/notifications/desktop-system-notification"),
    import("@/lib/community/notifications/mobile-system-notification"),
    import("@/lib/community/notifications/mobile-live-status-sync"),
    import("@/lib/community/notifications/web-system-notification"),
    import("@/lib/community/notifications/native-unread-badge"),
    import("@/lib/community/notifications/notification-device-schema"),
    import("@/lib/community/share-in/mobile-share-in"),
    import("@/lib/media-cache"),
    import("@/lib/owner-auth/egress-stub"),
  ])
  mobileNotifications.suspendMobileSystemNotificationRegistration()
  let signedOutResult: Awaited<ReturnType<typeof authClient.signOut>>
  let signOutEpoch: number | undefined
  try {
    await lease.drain(options?.signal ?? undefined)
    const installationId = await mobileNotifications.unregisterCurrentMobileSystemNotification(lease.fetch, {
      signal: options?.signal ?? undefined,
      assertActive,
      accountId,
    }).catch(() => {
      assertActive()
      return mobileNotifications.readPendingMobileSystemNotificationUnregistration()?.installationId
    })
    assertActive()
    const headers = installationId
      ? mergeSignOutHeaders(options?.headers, deviceSchema.PUSH_INSTALLATION_ID_HEADER, installationId)
      : options?.headers
    const result = await authClient.signOut({
      ...args[0],
      fetchOptions: {
        ...options,
        ...(headers !== undefined ? { headers } : {}),
        customFetchImpl: lease.fetch,
      },
    })
    if ("error" in result && result.error) { assertActive(); mobileNotifications.resumeMobileSystemNotificationRegistration() }
    else {
      assertActive()
      clearFirstTouchAttribution()
      ownerAuthMod.clearDesktopOwnerAuthCaches()
      signOutEpoch = ownerAuthMod.getOwnerAccountEpoch()
      if (accountId) {
        void desktopNotifications.clearDesktopSystemNotificationsForViewer(accountId).catch(() => undefined)
        void mobileNotifications.clearMobileSystemNotificationsForViewer(accountId).catch(() => undefined)
        void webNotifications.clearWebSystemNotificationsForViewer(accountId).catch(() => undefined)
      }
      mobileNotifications.resetMobileLiveActivityTokenSyncCache()
      void mobileNotifications.clearMobileDirectReplyToken().catch(() => undefined)
      void mobileLiveStatus.clearMobileLiveStatus(accountId).catch(() => undefined)
      void nativeUnreadBadge.clearNativeUnreadBadge().catch(() => undefined)
      void mobileShareIn.discardAllMobileShareIn().catch(() => undefined)
      void mediaCacheMod.mediaCache.clearAll()
    }
    signedOutResult = result
  } catch (error) {
    try { assertActive(); mobileNotifications.resumeMobileSystemNotificationRegistration() } catch {}
    throw error
  } finally { lease.release() }
  if (signOutEpoch !== undefined) {
    await import("@/lib/owner-auth/device-auth")
      .then((mod) => mod.clearAllStoredDeviceAuth(signOutEpoch))
      .catch(() => undefined)
  }
  return signedOutResult
}

export const signOut = ((...args: Parameters<typeof authClient.signOut>) => signOutOriginal(() => undefined, args)) as typeof authClient.signOut
export const signOutWithOrigin = (assertActive: () => void, ...args: Parameters<typeof authClient.signOut>) => signOutOriginal(assertActive, args)
