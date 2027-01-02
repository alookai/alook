"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { errors_account_check_failed } from "#paraglide/messages/errors_account_check_failed"
import { errors_lazy_target_app } from "#paraglide/messages/errors_lazy_target_app"
import { stripInternalRedirectQueryParams } from "@alook/shared/safe-redirect"
import { useEffect, useState } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { discoverDocumentUpdate, isChunkLoadError, reloadForLatestDocument } from "@/lib/business-schema-lifecycle"
import { useAutoReloadCleanlinessProbe } from "@/hooks/use-auto-reload-blocker"
import {
  reportOnlineRetryAction,
  useOnlineErrorSurfaceTelemetry,
} from "@/hooks/use-client-error-telemetry"
import { useCommunityBootStageSignal, useCommunityBootStallMonitor } from "@/hooks/use-community-boot-stall"
import { notFound, usePathname, useRouter, useSearchParams } from "next/navigation"
import { useDocumentAttribute } from "@/hooks/use-document-attribute"
import { useLocaleDocumentTitle } from "@/hooks/use-locale-document-title"
import { getDocumentSsrLocale } from "@/lib/i18n/locale"
import { useLocaleDictReady } from "@/lib/i18n/locale-dict-client"
import { useSession } from "@/lib/auth-session"
import { signOut } from "@/lib/auth-client"
import { capturePersistedAccountIdentity } from "@/lib/persisted-account-identity"
import { isRejectedSession } from "@/lib/session-rejection"
import { CommunityAccountPendingFrame } from "@/components/community/shell/community-account-pending-frame"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { Button } from "@/components/ui/button"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { clearCommunityColdEntryAttempts, retireCommunityColdEntryAttempt } from "@/lib/community/navigation/last-community-route"
import { CommunityApplicationNavigation } from "@/contexts/community/application-navigation"
import type { PersistedAccountIdentity } from "@/lib/query-persister"

const entry = createPreloadableLazy(
  () => import("./community-authenticated-entry").then(module => module.CommunityAuthenticatedEntry),
  undefined, { stage: "the app", displayLabel: errors_lazy_target_app },
)

export function CommunityLayoutClient() {
  const hydrated = useHydratedClient()
  const dictReady = useLocaleDictReady()
  const pathname = usePathname()
  const unknownRoute = hydrated && resolveCommunityModulePlan(pathname).route === "unknown"
  useDocumentAttribute("data-community-shell-active", "true", { notifyThemeSurface: true })
  useLocaleDocumentTitle(dictReady)
  useCommunityBootStallMonitor(hydrated ? "session_check" : "hydration", unknownRoute)
  if (!hydrated || !dictReady) {
    return (
      <CommunityAccountPendingFrame
        pathname="/c"
        labelLocale={hydrated ? undefined : getDocumentSsrLocale()}
      />
    )
  }
  if (unknownRoute) notFound()
  return <CommunityApplicationNavigation value={true}><CommunityAccountEntry pathname={pathname} /></CommunityApplicationNavigation>
}

function CommunityAccountEntry({ pathname }: { pathname: string }) {
  const session = useSession()
  const router = useRouter()
  const searchParams = useSearchParams()
  const user = session.data?.user
  const invalid = !!user && (("isBot" in user && user.isBot === true)
    || ("deletedAt" in user && user.deletedAt != null))
  const rejected = isRejectedSession(session.error)
  const ready = !session.isPending && !session.error
  const confirmedId = ready && user && !invalid ? user.id : undefined
  const confirmedEmail = confirmedId ? user!.email : undefined
  const authoritative = ready || rejected || invalid
  const confirmedIdentity = confirmedId && confirmedEmail ? { id: confirmedId, email: confirmedEmail } : undefined
  const [localIdentity, setLocalIdentity] = useState<PersistedAccountIdentity>()
  if (authoritative && (localIdentity?.id !== confirmedIdentity?.id || localIdentity?.email !== confirmedIdentity?.email)) {
    setLocalIdentity(confirmedIdentity)
  }
  const currentUser = authoritative ? confirmedIdentity : localIdentity
  const search = searchParams.toString()
  const currentUserId = currentUser?.id
  const [retry, setRetry] = useState(0)
  const [signOutFailedFor, setSignOutFailedFor] = useState<number | null>(null)
  const [signOutError, setSignOutError] = useState<unknown>(null)
  const [entryLoadFailedFor, setEntryLoadFailedFor] = useState<string | null>(null)
  const signOutFailed = signOutFailedFor === retry
  const entryLoadFailed = Boolean(currentUserId && entryLoadFailedFor === currentUserId)
  const redirectingToSignIn = authoritative && !currentUserId && !signOutFailed
  const sessionEntryError = Boolean(session.error || signOutFailed)
  const activeSessionError = signOutFailed ? signOutError : session.error
  const sessionEndpoint = signOutFailed ? "/api/auth/sign-out" : "/api/auth/get-session"

  useAutoReloadCleanlinessProbe()
  useOnlineErrorSurfaceTelemetry(
    !currentUser && sessionEntryError,
    "community_session_entry",
    signOutFailed ? "sign_out_failed" : "session_check_failed",
    { error: activeSessionError, endpoint: sessionEndpoint },
  )
  useCommunityBootStageSignal(
    currentUser ? "entry_chunk" : "session_check",
    sessionEntryError || entryLoadFailed,
    redirectingToSignIn,
  )

  useEffect(() => {
    if (authoritative) return
    let active = true
    void capturePersistedAccountIdentity().then(origin => origin
      ? import("@/lib/query-persister").then(module => module.readPersistedAccountIdentity()) : undefined).then(identity => {
      if (active) setLocalIdentity(previous => previous ?? identity)
    }).catch((error: unknown) => {
      if (isChunkLoadError(error)) void discoverDocumentUpdate({ reloadIfClean: true, force: true })
    })
    return () => { active = false }
  }, [authoritative, retry])

  useEffect(() => {
    if (!authoritative || currentUserId) return
    clearCommunityColdEntryAttempts()
    const destination = stripInternalRedirectQueryParams(
      `${pathname}${search ? `?${search}` : ""}${window.location.hash}`,
    )
    const redirect = () => router.replace(`/sign-in?${new URLSearchParams({ redirect: destination })}`)
    if (!invalid) { redirect(); return }
    let active = true
    void signOut().then(result => {
      if (!active) return
      if (result.error) {
        setSignOutError(result.error)
        setSignOutFailedFor(retry)
      } else {
        setSignOutError(null)
        redirect()
      }
    }).catch((err: unknown) => {
      if (active) {
        setSignOutError(err)
        setSignOutFailedFor(retry)
      }
    })
    return () => { active = false }
  }, [authoritative, currentUserId, invalid, pathname, retry, router, search])

  useEffect(() => {
    if (currentUserId) retireCommunityColdEntryAttempt(currentUserId, pathname)
  }, [currentUserId, pathname])

  if (!currentUser) return <CommunityAccountPendingFrame pathname={pathname}>
    {session.error || signOutFailed ? <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8" role="alert">
      <p>{errors_account_check_failed()}</p>
      <Button
        variant="outline"
        onClick={() => {
          reportOnlineRetryAction("community_session_entry", "retry", {
            error: activeSessionError,
            endpoint: sessionEndpoint,
          })
          setRetry(value => value + 1)
          void session.refetch()
        }}
      >
        {common_action_retry()}
      </Button>
    </div> : undefined}
  </CommunityAccountPendingFrame>

  return <entry.Component
    key={currentUser.id}
    loadControl={{
      fallback: <CommunityAccountPendingFrame pathname={pathname} />,
      wrapStatus: status => <CommunityAccountPendingFrame pathname={pathname}>{status}</CommunityAccountPendingFrame>,
      onFailure: () => { setEntryLoadFailedFor(currentUser.id) },
      reload: () => { void reloadForLatestDocument() },
    }}
    currentUser={currentUser}
    confirmedAccountId={confirmedId}
  />
}
