"use client"

import { useConversationActivity } from "@/contexts/view-activity"
import { useMemo } from "react"
import { useCommunityMutationOrigin, useCommunityOnlineAccount } from "./community-origin"
import { LazyAbortViewState, useLazyAbortViewLifecycle } from "../use-application-view-source"
import { isAbortError } from "@/lib/errors"

export function useCommunityViewSource(identity: string, enabled = true) {
  enabled = useConversationActivity() && enabled
  const origin = useCommunityMutationOrigin()
  const onlineAccount = useCommunityOnlineAccount()
  const active = enabled && onlineAccount
  const state = useMemo(() => {
    void origin.registry
    void identity
    return new LazyAbortViewState(active)
  }, [origin.registry, identity, active])
  const revision = useLazyAbortViewLifecycle(state, active)
  return useMemo(() => {
    void revision
    const capture = () => {
      const token = origin.begin().token
      const generation = state.generation
      const assertOwner = () => {
        origin.assertOwner(token)
        if (!state.isCurrent(generation)) throw new DOMException("Retired community view", "AbortError")
      }
      const assert = () => { origin.assert(token); assertOwner() }
      return Object.assign(assert, { signal: state.ensureSignal(), assertOwner })
    }
    const retire = () => {
      state.retire()
    }
    const tryCapture = () => {
      if (!onlineAccount || !origin.registry?.isOnlineAccount()) return
      try {
        const assert = capture()
        assert()
        return assert
      } catch (error) {
        if (!isAbortError(error)) throw error
      }
    }
    return {
      capture,
      tryCapture,
      online: onlineAccount,
      get signal() {
        return state.ensureSignal()
      },
      retire,
    }
  }, [onlineAccount, origin, revision, state])
}
