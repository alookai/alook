"use client"

import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { useQueryClient } from "@tanstack/react-query"
import { useCallback, useMemo, useSyncExternalStore } from "react"
import type { ApiRequestOptions } from "@/lib/api/client"
import { beginCommunityProfileSeed } from "@/lib/community/social/profile-seed"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"

export function useCommunityOnlineAccount() {
  const registry = useOptionalCommunityDbRegistry()
  const subscribe = useCallback((notify: () => void) => {
    const subscription = registry?.authenticationBindings.subscribe(notify)
    return () => subscription?.unsubscribe()
  }, [registry])
  const read = useCallback(() => registry?.isOnlineAccount() ?? false, [registry])
  return useSyncExternalStore(subscribe, read, () => false)
}

// Hook callbacks and mutateAsync chains can survive unmount. Bind this domain's
// requests to the original provider; never look up a new account as a fallback.
export function useCommunityMutationOrigin() {
  const qc = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  return useMemo(() => {
  const begin = () => {
    const token = captureCommunityLiveSnapshotToken(qc)
    assertCommunityLiveSnapshotTokenCurrent(qc, token, undefined)
    return { token, profileSnapshot: beginCommunityProfileSeed(registry) }
  }
  const assert = (token: ReturnType<typeof begin>["token"]) => {
    if (!registry || getCommunityDbRegistry(qc) !== registry) {
      throw new DOMException("Retired bot mutation owner", "AbortError")
    }
    assertCommunityLiveSnapshotTokenCurrent(qc, token, undefined)
  }
  const assertOwner = (token: ReturnType<typeof begin>["token"]) => {
    const state = registry?.runtime.ws.get(), lifetime = registry?.runtime.lifecycle.get()
    if (!registry || getCommunityDbRegistry(qc) !== registry || token.registry !== registry || token.queryClient !== qc
      || !lifetime?.active || lifetime.generation !== token.ownerGeneration
      || state?.profileViewerId !== token.viewerId || state.profileAccountEpoch !== token.accountEpoch) {
      throw new DOMException("Retired community mutation owner", "AbortError")
    }
    registry.assertOnlineAccount()
  }
  const mergeOriginOptions = (
    origin: ApiRequestOptions,
    options?: Pick<ApiRequestOptions, "signal" | "assertActive">,
  ): ApiRequestOptions => ({
    ...origin,
    signal: options?.signal && origin.signal
      ? AbortSignal.any([options.signal, origin.signal])
      : options?.signal ?? origin.signal,
    assertActive: () => {
      origin.assertActive?.()
      options?.assertActive?.()
    },
  })
  const runWithGuard = async <T,>(
    token: ReturnType<typeof begin>["token"],
    guard: (currentToken: ReturnType<typeof begin>["token"]) => void,
    load: (options: ApiRequestOptions) => Promise<T>,
    extra?: Pick<ApiRequestOptions, "signal" | "assertActive">,
  ): Promise<T> => {
    guard(token)
    const controller = new AbortController()
    const changed = () => {
      try {
        guard(token)
      } catch {
        controller.abort()
      }
    }
    const subscription = registry!.runtime.lifecycle.subscribe(changed)
    try {
      await registry!.ready
      guard(token)
      const originOptions = communityRequestOptions(qc, token, controller.signal, () => guard(token))
      const data = await load(extra ? mergeOriginOptions(originOptions, extra) : originOptions)
      guard(token)
      return data
    } catch (error) {
      guard(token)
      throw error
    } finally { subscription.unsubscribe() }
  }
  const runWith = <T,>(
    token: ReturnType<typeof begin>["token"],
    load: (options: ApiRequestOptions) => Promise<T>,
    extra?: Pick<ApiRequestOptions, "signal" | "assertActive">,
  ): Promise<T> => runWithGuard(token, assert, load, extra)
  const runWithOwner = <T,>(
    token: ReturnType<typeof begin>["token"],
    load: (options: ApiRequestOptions) => Promise<T>,
    extra?: Pick<ApiRequestOptions, "signal" | "assertActive">,
  ): Promise<T> => runWithGuard(token, assertOwner, load, extra)
  const run = <T,>(
    load: (options: ApiRequestOptions) => Promise<T>,
    extra?: Pick<ApiRequestOptions, "signal" | "assertActive">,
  ) => runWith(begin().token, load, extra)
  return { registry, begin, assert, assertOwner, runWith, runWithOwner, run }
  }, [qc, registry])
}
