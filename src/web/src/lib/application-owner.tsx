"use client"

import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client"
import {
  createIdbPersister,
  PERSIST_BUSTER,
  PERSIST_MAX_AGE_MS,
  shouldDehydrateApplicationQuery,
} from "@/lib/query-persister"
import { usePersistedAccountLifecycle } from "@/hooks/use-persisted-account-lifecycle"
import { useSession, currentSessionViewer } from "@/lib/auth-client"
import { registerBusinessSchemaOwner } from "@/lib/business-schema-lifecycle"
import {
  ApplicationOwnerProvider,
  createApplicationOwner,
  retireApplicationOwner,
} from "./application-owner-core"

export {
  applicationKey,
  ApplicationOwnerProvider,
  assertApplicationOwner,
  captureApplicationOwner,
  createApplicationOwner,
  invalidateApplicationAuthentication,
  retireApplicationOwner,
  runApplicationRequest,
  useApplicationOwner,
  type ApplicationOwner,
} from "./application-owner-core"

export function PublicQueryProvider({ children }: { children: ReactNode }) {
  const session = useSession()
  const viewer = !session.isPending && !session.error ? session.data?.user.id ?? "__guest__" : undefined
  const [confirmed, setConfirmed] = useState(viewer ?? "__pending__")
  if (viewer !== undefined && viewer !== confirmed) setConfirmed(viewer)
  const userId = viewer ?? confirmed
  return <ScopedPublicQueryProvider key={userId} userId={userId}>{children}</ScopedPublicQueryProvider>
}

function ScopedPublicQueryProvider({ userId, children }: { userId: string; children: ReactNode }) {
  const accountId = userId === "__pending__" || userId === "__guest__" ? null : userId
  const [owner] = useState(() => createApplicationOwner(userId))
  const [persister] = useState(() => createIdbPersister(accountId, "application"))
  useLayoutEffect(() => { owner.bindAuthentication(currentSessionViewer, persister.retireAccount) }, [owner, persister])
  useLayoutEffect(() => registerBusinessSchemaOwner(async invalidatePersisted => {
    if (!invalidatePersisted) persister.stopPersisting()
    retireApplicationOwner(owner)
    owner.queryClient.clear()
    if (invalidatePersisted) await owner.retireDisk()
  }), [owner, persister])
  const onRetired = useCallback(() => {
    if (!owner.lifecycle.get().active) return
    retireApplicationOwner(owner)
    owner.queryClient.clear()
    window.location.reload()
  }, [owner])
  usePersistedAccountLifecycle(persister, onRetired)
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useLayoutEffect(() => {
    if (disposeTimer.current !== null) { clearTimeout(disposeTimer.current); disposeTimer.current = null }
    owner.lifecycle.setState((state) => ({ ...state, active: true }))
    return () => {
      retireApplicationOwner(owner)
      const viewer = owner.sessionViewer()
      if (accountId !== null && viewer !== undefined && viewer !== accountId) void owner.retireDisk().catch(() => undefined)
      disposeTimer.current = setTimeout(() => { persister.stopPersisting(); owner.queryClient.clear() }, 0)
    }
  }, [accountId, owner, persister])
  return <ApplicationOwnerProvider owner={owner}><PersistQueryClientProvider client={owner.queryClient}
    persistOptions={{ persister, buster: PERSIST_BUSTER, maxAge: PERSIST_MAX_AGE_MS,
      dehydrateOptions: { shouldDehydrateQuery: shouldDehydrateApplicationQuery, shouldDehydrateMutation: () => false } }}
    onSuccess={async () => { if (!owner.lifecycle.get().active || !await persister.isCurrent()) owner.queryClient.clear() }}>
    {children}
  </PersistQueryClientProvider></ApplicationOwnerProvider>
}
