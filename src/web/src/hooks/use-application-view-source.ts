"use client"

import { useLayoutEffect, useMemo, useSyncExternalStore } from "react"
import { assertApplicationOwner, captureApplicationOwner, useApplicationOwner } from "@/lib/application-owner"

export class LazyAbortViewState {
  active: boolean
  generation = 0
  private controller: AbortController | null = null
  private aborted = false
  private revision = 0
  private listeners = new Set<() => void>()

  constructor(active = true) { this.active = active }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getRevision = (): number => this.revision

  ensureSignal(): AbortSignal {
    if (!this.controller) {
      const controller = new AbortController()
      if (this.aborted) controller.abort()
      this.controller = controller
    }
    return this.controller.signal
  }

  restore(active = true): void {
    if (!this.aborted) return
    const hadObservedSignal = this.controller !== null
    this.active = active
    this.aborted = false
    this.controller = null
    if (hadObservedSignal) {
      this.revision += 1
      for (const listener of this.listeners) listener()
    }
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

export function useLazyAbortViewLifecycle(state: LazyAbortViewState, active = true): number {
  const revision = useSyncExternalStore(state.subscribe, state.getRevision, state.getRevision)
  useLayoutEffect(() => {
    state.restore(active)
    return () => state.retire()
  }, [state, active])
  return revision
}

export function useApplicationViewSource(identity: string) {
  const owner = useApplicationOwner()
  const state = useMemo(() => { void owner; void identity; return new LazyAbortViewState(true) }, [owner, identity])
  const revision = useLazyAbortViewLifecycle(state, true)
  return useMemo(() => {
    void revision
    const capture = () => {
      const token = captureApplicationOwner(owner)
      const generation = state.generation
      const assert = () => {
        assertApplicationOwner(token)
        if (!state.isCurrent(generation)) throw new DOMException("Retired application view", "AbortError")
      }
      return { token, assert, signal: state.ensureSignal() }
    }
    return { owner, capture, get signal() { return state.ensureSignal() }, retire: () => state.retire() }
  }, [owner, revision, state])
}
