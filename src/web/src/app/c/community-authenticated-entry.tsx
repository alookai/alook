"use client"

import { AuthenticatedContextMenuBoundary } from "@/components/runtime/authenticated-context-menu-boundary"
import { AuthenticatedNativeOauthCleanup } from "@/components/runtime/authenticated-native-oauth-cleanup"
import { CommunityRouteFrame } from "@/components/community/shell/community-route-frame"
import { SignupTracker } from "@/components/runtime/signup-tracker"
import { useServiceWorkerEntryWarm } from "@/hooks/use-service-worker-entry-warm"
import { registerCommunityReadDecoder } from "@/lib/api/client"
import { decodeCommunityReadResponse } from "@/lib/community/read-response"
import type { PersistedAccountIdentity } from "@/lib/query-persister"
import { CommunityShell } from "./community-shell"

registerCommunityReadDecoder(decodeCommunityReadResponse)

export function CommunityAuthenticatedEntry({ currentUser, confirmedAccountId }: { currentUser: PersistedAccountIdentity; confirmedAccountId?: string }) {
  useServiceWorkerEntryWarm()
  const confirmed = confirmedAccountId === currentUser.id
  return <AuthenticatedContextMenuBoundary>
    {confirmed && <AuthenticatedNativeOauthCleanup />}
    <CommunityShell key={currentUser.id} currentUser={currentUser}>
      {confirmed && <SignupTracker redirectTo="/c/me/machines" />}
      <CommunityRouteFrame sidebar={null}>{null}</CommunityRouteFrame>
    </CommunityShell>
  </AuthenticatedContextMenuBoundary>
}
