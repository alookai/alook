"use client"

import { usePathname } from "next/navigation"
import { NotFoundContent } from "@/components/layout/not-found-content"
import { SignupTracker } from "@/components/runtime/signup-tracker"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useLocaleDocumentTitle } from "@/hooks/use-locale-document-title"
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"
import { InviteAcceptClient } from "./invite-accept-client"
import { InviteLoadingSkeleton, InviteShellFrame } from "./invite-shell-frame"

const INVITE_PATH_PATTERN = /^\/c\/invite\/([A-Za-z0-9_-]{6,64})\/?$/

function parseInviteTokenFromPathname(pathname: string | null): string | null {
  if (!pathname) return null
  const match = INVITE_PATH_PATTERN.exec(pathname)
  return match?.[1] ?? null
}

export function InviteShellClient() {
  useLocaleDocumentTitle()
  const hydrated = useHydratedClient()
  const pathname = usePathname()
  if (!hydrated) {
    return (
      <InviteShellFrame>
        <InviteLoadingSkeleton />
      </InviteShellFrame>
    )
  }
  const token = parseInviteTokenFromPathname(pathname)
  if (!token) return <NotFoundContent homeHref={NATIVE_APP_HOME_PATH} />
  return (
    <>
      <SignupTracker skipOnboarding />
      <InviteAcceptClient token={token} />
    </>
  )
}
