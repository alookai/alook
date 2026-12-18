"use client"

import { useLayoutEffect, useMemo } from "react"
import { assertApplicationOwner, captureApplicationOwner, useApplicationOwner } from "@/lib/application-owner"

class LazyApplicationViewState {
  active = true
  generation = 0
  private controller: AbortController | null = null
  private aborted = false

  ensureSignal(): AbortSignal {
    if (!this.controller) {
      const controller = new AbortController()
      if (this.aborted) controller.abort()
      this.controller = controller
    }
    return this.controller.signal
  }

  restore(): void {
    if (!this.aborted) return
    this.active = true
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

export function useApplicationViewSource(identity: string) {
  const owner = useApplicationOwner()
  const state = useMemo(() => {
    void owner
    void identity
    return new LazyApplicationViewState()
  }, [owner, identity])
  useLayoutEffect(() => {
    state.restore()
    return () => {
      state.retire()
    }
  }, [state])
  return useMemo(() => {
    const capture = () => {
      const token = captureApplicationOwner(owner)
      const generation = state.generation
      const assert = () => {
        assertApplicationOwner(token)
        if (!state.isCurrent(generation)) throw new DOMException("Retired application view", "AbortError")
      }
      return { token, assert, signal: state.ensureSignal() }
    }
    const retire = () => {
      state.retire()
    }
    return {
      owner,
      capture,
      get signal() {
        return state.ensureSignal()
      },
      retire,
    }
  }, [owner, state])
}
