"use client"

import { usePathname } from "next/navigation"
import { NotFoundContent } from "@/components/layout/not-found-content"
import { SignupTracker } from "@/components/runtime/signup-tracker"
import { NATIVE_APP_HOME_PATH } from "@/lib/native-app-routes"
import { InviteAcceptClient } from "./invite-accept-client"

const INVITE_PATH_PATTERN = /^\/c\/invite\/([^/]+)\/?$/

function parseInviteTokenFromPathname(pathname: string | null): string | null {
  if (!pathname) return null
  const match = INVITE_PATH_PATTERN.exec(pathname)
  if (!match?.[1]) return null
  try {
    const decoded = decodeURIComponent(match[1]).trim()
    return decoded.length > 0 ? decoded : null
  } catch {
    return null
  }
}

export function InviteShellClient() {
  const pathname = usePathname()
  const token = parseInviteTokenFromPathname(pathname)
  if (!token) return <NotFoundContent homeHref={NATIVE_APP_HOME_PATH} />
  return (
    <>
      <SignupTracker skipOnboarding />
      <InviteAcceptClient token={token} />
    </>
  )
}
