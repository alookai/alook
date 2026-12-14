"use client"

import { useEffect, useState, type ComponentType } from "react"
import { notFound, usePathname, useRouter, useSearchParams } from "next/navigation"
import { useDocumentAttribute } from "@/hooks/use-document-attribute"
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

const AUTHENTICATED_ENTRY_IMPORT_TIMEOUT_MS = 15_000

export function CommunityLayoutClient() {
  const hydrated = useHydratedClient()
  const pathname = usePathname()
  useDocumentAttribute("data-community-shell-active", "true", { notifyThemeSurface: true })
  if (!hydrated) return <CommunityAccountPendingFrame pathname="/c" />
  if (resolveCommunityModulePlan(pathname).route === "unknown") notFound()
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
  const signOutFailed = signOutFailedFor === retry
  const [entry, setEntry] = useState<{ userId?: string; Component?: ComponentType<{ currentUser: PersistedAccountIdentity; confirmedAccountId?: string }>; failed: boolean }>({ failed: false })
  const entryFailed = entry.userId === currentUserId && entry.failed

  useEffect(() => {
    if (!currentUserId || entry.Component) return
    let active = true
    const timer = setTimeout(() => {
      if (active) setEntry(current => current.Component ? current : { userId: currentUserId, failed: true })
    }, AUTHENTICATED_ENTRY_IMPORT_TIMEOUT_MS)
    void import("./community-authenticated-entry").then(module => {
      if (active) setEntry({ userId: currentUserId, Component: module.CommunityAuthenticatedEntry, failed: false })
    }).catch(() => {
      if (active) setEntry({ userId: currentUserId, failed: true })
    }).finally(() => {
      clearTimeout(timer)
    })
    return () => { active = false; clearTimeout(timer) }
  }, [currentUserId, entry.Component])

  useEffect(() => {
    if (authoritative) return
    let active = true
    void capturePersistedAccountIdentity().then(origin => origin
      ? import("@/lib/query-persister").then(module => module.readPersistedAccountIdentity()) : undefined).then(identity => {
      if (active) setLocalIdentity(previous => previous ?? identity)
    }).catch(() => undefined)
    return () => { active = false }
  }, [authoritative, retry])

  useEffect(() => {
    if (!authoritative || currentUserId) return
    clearCommunityColdEntryAttempts()
    const destination = `${pathname}${search ? `?${search}` : ""}${window.location.hash}`
    const redirect = () => router.replace(`/sign-in?${new URLSearchParams({ redirect: destination })}`)
    if (!invalid) { redirect(); return }
    let active = true
    void signOut().then(result => {
      if (!active) return
      if (result.error) setSignOutFailedFor(retry)
      else redirect()
    }).catch(() => { if (active) setSignOutFailedFor(retry) })
    return () => { active = false }
  }, [authoritative, currentUserId, invalid, pathname, retry, router, search])

  useEffect(() => {
    if (currentUserId) retireCommunityColdEntryAttempt(currentUserId, pathname)
  }, [currentUserId, pathname])

  if (!currentUser) return <CommunityAccountPendingFrame pathname={pathname}>
    {session.error || signOutFailed ? <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8" role="alert">
      <p>Couldn&apos;t check your account.</p>
      <Button variant="outline" onClick={() => { setRetry(value => value + 1); void session.refetch() }}>Retry</Button>
    </div> : undefined}
  </CommunityAccountPendingFrame>

  if (!entry.Component) return <CommunityAccountPendingFrame pathname={pathname}>
    {entryFailed ? <div className="flex flex-1 flex-col items-center justify-center gap-4 p-8" role="alert">
      <p>Couldn&apos;t load the app.</p>
      <Button variant="outline" onClick={() => window.location.reload()}>Reload</Button>
    </div> : undefined}
  </CommunityAccountPendingFrame>

  return <entry.Component key={currentUser.id} currentUser={currentUser} confirmedAccountId={confirmedId} />
}
