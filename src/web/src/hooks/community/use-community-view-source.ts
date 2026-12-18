"use client"

import { useConversationActivity } from "@/contexts/view-activity"
import { useLayoutEffect, useMemo } from "react"
import { useCommunityMutationOrigin, useCommunityOnlineAccount } from "./community-origin"
import { isAbortError } from "@/lib/errors"

class LazyViewSourceState {
  active: boolean
  generation = 0
  private controller: AbortController | null = null
  private aborted = false

  constructor(active: boolean) {
    this.active = active
  }

  ensureSignal(): AbortSignal {
    if (!this.controller) {
      const controller = new AbortController()
      if (this.aborted) controller.abort()
      this.controller = controller
    }
    return this.controller.signal
  }

  restore(active: boolean): void {
    if (!this.aborted) return
    this.active = active
    this.aborted = false
    this.controller = null
  }

  retire(): void {
    this.active = false
    this.generation += 1
    this.aborted = true
    this.controller?.abort()
  }

  isCurrent(generation: number): boolean {
    return this.active && this.generation === generation
  }
}

export function useCommunityViewSource(identity: string, enabled = true) {
  enabled = useConversationActivity() && enabled
  const origin = useCommunityMutationOrigin()
  const onlineAccount = useCommunityOnlineAccount()
  const active = enabled && onlineAccount
  const state = useMemo(() => {
    void origin.registry
    void identity
    return new LazyViewSourceState(active)
  }, [origin.registry, identity, active])
  useLayoutEffect(() => {
    state.restore(active)
    return () => {
      state.retire()
    }
  }, [state, active])
  return useMemo(() => {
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
  }, [onlineAccount, origin, state])
}
