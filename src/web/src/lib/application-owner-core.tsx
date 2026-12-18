"use client"

import { UnauthorizedError } from "@/lib/errors"
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client"
import { createStore, createStoreContext } from "@tanstack/react-store"
import { useSession, currentSessionViewer } from "@/lib/auth-client"
import { createQueryClient } from "@/lib/query-client"
import {
  clearApplicationPersistedCache,
  createApplicationIdbPersister,
  PERSIST_BUSTER,
  PERSIST_MAX_AGE_MS,
  shouldDehydrateApplicationDisplayQuery,
} from "@/lib/application-query-persister"
import { usePersistedAccountLifecycle } from "@/hooks/use-persisted-account-lifecycle"
import type { ApiRequestOptions } from "@/lib/api/client"
import { registerBusinessSchemaOwner } from "@/lib/business-schema-lifecycle"

export function createApplicationOwner(userId: string, queryClient = createQueryClient(), assertEligible = () => {}) {
  const bindings = createStore({
    retireDisk: () => clearApplicationPersistedCache(userId),
    sessionViewer: () => userId as string | null | undefined,
  })
  return {
    userId,
    queryClient,
    assertEligible,
    retireDisk: () => bindings.get().retireDisk(),
    sessionViewer: () => bindings.get().sessionViewer(),
    bindAuthentication: (
      sessionViewer: () => string | null | undefined,
      retireDisk: () => Promise<void>,
    ) => bindings.setState(() => ({ sessionViewer, retireDisk })),
    lifecycle: createStore({ active: true, generation: 0 }),
  }
}

export type ApplicationOwner = ReturnType<typeof createApplicationOwner>

const { StoreProvider, useStoreContext } = createStoreContext<{ owner: ApplicationOwner }>()
export const useApplicationOwner = () => useStoreContext().owner

export function ApplicationOwnerProvider({ owner, children }: { owner: ApplicationOwner; children?: ReactNode }) {
  return <StoreProvider value={{ owner }}>{children}</StoreProvider>
}

export function captureApplicationOwner(owner: ApplicationOwner) {
  return { owner, generation: owner.lifecycle.get().generation }
}

export function assertApplicationOwner(
  token: ReturnType<typeof captureApplicationOwner>, signal?: AbortSignal,
) {
  const state = token.owner.lifecycle.get()
  token.owner.assertEligible()
  if (!state.active || state.generation !== token.generation || signal?.aborted) {
    throw new DOMException("Retired application owner", "AbortError")
  }
}

export async function runApplicationRequest<T>(
  owner: ApplicationOwner, load: (options: ApiRequestOptions) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  const token = captureApplicationOwner(owner)
  assertApplicationOwner(token, signal)
  try {
    const result = await load({
      authenticationAccount: owner.userId,
      signal,
      assertActive: () => assertApplicationOwner(token, signal),
      onUnauthorized: () => invalidateApplicationAuthentication(token, signal),
    })
    assertApplicationOwner(token, signal)
    return result
  } catch (error) {
    if (error instanceof UnauthorizedError) throw error
    assertApplicationOwner(token, signal)
    throw error
  }
}

export function retireApplicationOwner(owner: ApplicationOwner) {
  owner.lifecycle.setState((state) => state.active ? { active: false, generation: state.generation + 1 } : state)
  void owner.queryClient.cancelQueries()
}

export function applicationKey(owner: ApplicationOwner, ...parts: readonly unknown[]) {
  return ["application", owner.userId, ...parts] as const
}

export async function invalidateApplicationAuthentication(
  token: ReturnType<typeof captureApplicationOwner>,
  signal?: AbortSignal,
) {
  assertApplicationOwner(token, signal)
  const owner = token.owner
  retireApplicationOwner(owner)
  const generation = owner.lifecycle.get().generation
  owner.queryClient.clear()
  await owner.retireDisk().catch(() => undefined)
  const state = owner.lifecycle.get()
  const viewer = owner.sessionViewer()
  return !state.active && state.generation === generation && (viewer === undefined || viewer === null || viewer === owner.userId)
}

type PublicPersister = {
  stopPersisting: () => void
  flushPendingPersist?: () => Promise<void>
  isCurrent: () => Promise<boolean>
  retireAccount: () => Promise<void>
} & import("@tanstack/react-query-persist-client").Persister

export function createPublicQueryProvider(config: {
  createPersister: (accountId: string | null) => PublicPersister
  shouldDehydrateQuery: (query: { queryKey: readonly unknown[]; state: { data: unknown } }) => boolean
}) {
  function ScopedProvider({ userId, children }: { userId: string; children: ReactNode }) {
    const accountId = userId === "__pending__" || userId === "__guest__" ? null : userId
    const [owner] = useState(() => createApplicationOwner(userId))
    const [persister] = useState(() => config.createPersister(accountId))
    useLayoutEffect(() => { owner.bindAuthentication(currentSessionViewer, persister.retireAccount) }, [owner, persister])
    useLayoutEffect(() => registerBusinessSchemaOwner(async (invalidatePersisted) => {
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
    return (
      <ApplicationOwnerProvider owner={owner}>
        <PersistQueryClientProvider
          client={owner.queryClient}
          persistOptions={{
            persister,
            buster: PERSIST_BUSTER,
            maxAge: PERSIST_MAX_AGE_MS,
            dehydrateOptions: {
              shouldDehydrateQuery: config.shouldDehydrateQuery,
              shouldDehydrateMutation: () => false,
            },
          }}
          onSuccess={async () => { if (!owner.lifecycle.get().active || !await persister.isCurrent()) owner.queryClient.clear() }}
        >
          {children}
        </PersistQueryClientProvider>
      </ApplicationOwnerProvider>
    )
  }

  return function ScopedPublicQueryProviderRoot({ children }: { children: ReactNode }) {
    const session = useSession()
    const viewer = !session.isPending && !session.error ? session.data?.user.id ?? "__guest__" : undefined
    const [confirmed, setConfirmed] = useState(viewer ?? "__pending__")
    if (viewer !== undefined && viewer !== confirmed) setConfirmed(viewer)
    const userId = viewer ?? confirmed
    return <ScopedProvider key={userId} userId={userId}>{children}</ScopedProvider>
  }
}

export const ApplicationPublicQueryProvider = createPublicQueryProvider({
  createPersister: (accountId) => createApplicationIdbPersister(accountId),
  shouldDehydrateQuery: (query) => shouldDehydrateApplicationDisplayQuery(query),
})
