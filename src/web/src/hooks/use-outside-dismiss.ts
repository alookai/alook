import { useEffect, useRef } from "react"
import { isImeConfirming } from "@/lib/ime"

const SWALLOW_AFTER_RELEASE_MS = 450
const SWALLOW_HELD_MAX_MS = 4000
const DISMISS_EVENTS: readonly [string, boolean][] = [
  ["touchstart", true],
  ["pointerdown", false],
  ["click", false],
]
const FOLLOWUP_EVENTS: readonly [string, boolean][] = [
  ["touchend", true],
  ["touchcancel", false],
  ["pointerup", false],
  ["pointercancel", false],
  ["mousedown", false],
  ["mouseup", false],
]

export type OutsideDismissExempt = (target: EventTarget | null, event: Event) => boolean

export function resolveEventTargetElement(target: EventTarget | null): Element | null {
  if (typeof Element !== "undefined" && target instanceof Element) return target
  if (typeof Node !== "undefined" && target instanceof Node) return target.parentElement
  return null
}

function swallowEvent(event: Event) {
  event.preventDefault()
  event.stopPropagation()
  event.stopImmediatePropagation()
}

function isTouchPointerEvent(event: Event): boolean {
  return (event as { pointerType?: string }).pointerType === "touch"
}

function toggleListeners(
  target: EventTarget,
  events: readonly [string, boolean][],
  listener: EventListener,
  attach: boolean,
) {
  for (const [type, nonPassive] of events) {
    if (attach) target.addEventListener(type, listener, nonPassive ? { capture: true, passive: false } : true)
    else target.removeEventListener(type, listener, true)
  }
}

type GuardEntry = {
  onDismiss: () => void
  isExempt: OutsideDismissExempt
}

type TargetState = {
  stack: GuardEntry[]
  swallower: ((event: Event) => boolean) | null
  followupAttached: boolean
  detach: () => void
}

const targetStates = new WeakMap<EventTarget, TargetState>()

function createOneShotSwallower(
  originEvent: Event,
  isExempt: OutsideDismissExempt,
  onDone: () => void,
): (event: Event) => boolean {
  let active = true
  let released = false
  let pairedTouchPointerPending = originEvent.type === "touchstart"
  let pairedTouchStartPending = originEvent.type === "pointerdown" && isTouchPointerEvent(originEvent)
  let timer = globalThis.setTimeout(() => cleanup(), SWALLOW_HELD_MAX_MS)

  const cleanup = () => {
    if (!active) return
    active = false
    globalThis.clearTimeout(timer)
    onDone()
  }

  const armPostReleaseCleanup = () => {
    if (!active || released) return
    released = true
    pairedTouchPointerPending = false
    pairedTouchStartPending = false
    globalThis.clearTimeout(timer)
    timer = globalThis.setTimeout(cleanup, SWALLOW_AFTER_RELEASE_MS)
  }

  return (event: Event): boolean => {
    if (!active) return false
    if (event === originEvent) return true
    if (event.type === "touchstart") {
      if (pairedTouchStartPending && !released) {
        pairedTouchStartPending = false
        if (!isExempt(event.target, event)) swallowEvent(event)
        return true
      }
      cleanup()
      return false
    }
    if (event.type === "pointerdown") {
      if (pairedTouchPointerPending && !released && isTouchPointerEvent(event)) {
        pairedTouchPointerPending = false
        if (!isExempt(event.target, event)) swallowEvent(event)
        return true
      }
      cleanup()
      return false
    }
    if (event.type === "mousedown") {
      if (!isExempt(event.target, event)) swallowEvent(event)
      return true
    }
    if (event.type === "click") {
      cleanup()
      if (!isExempt(event.target, event)) swallowEvent(event)
      return true
    }
    armPostReleaseCleanup()
    if (!isExempt(event.target, event)) swallowEvent(event)
    return true
  }
}

function getOrCreateTargetState(target: EventTarget): TargetState {
  const existing = targetStates.get(target)
  if (existing) return existing

  const syncFollowup = (attach: boolean) => {
    if (state.followupAttached === attach) return
    state.followupAttached = attach
    toggleListeners(target, FOLLOWUP_EVENTS, onEvent, attach)
  }

  const maybeDetach = () => {
    if (!state.swallower) syncFollowup(false)
    if (state.stack.length === 0 && !state.swallower) {
      state.detach()
      targetStates.delete(target)
    }
  }

  const onEvent = (event: Event) => {
    if (state.swallower?.(event)) return
    if (event.type !== "touchstart" && event.type !== "pointerdown" && event.type !== "click") return
    const top = state.stack[state.stack.length - 1]
    if (!top || top.isExempt(event.target, event)) return
    swallowEvent(event)
    if (event.type === "touchstart" || event.type === "pointerdown") {
      syncFollowup(true)
      const swallower = createOneShotSwallower(event, top.isExempt, () => {
        if (state.swallower === swallower) {
          state.swallower = null
          maybeDetach()
        }
      })
      state.swallower = swallower
    }
    top.onDismiss()
  }

  toggleListeners(target, DISMISS_EVENTS, onEvent, true)

  const state: TargetState = {
    stack: [],
    swallower: null,
    followupAttached: false,
    detach: () => {
      syncFollowup(false)
      toggleListeners(target, DISMISS_EVENTS, onEvent, false)
    },
  }
  targetStates.set(target, state)
  return state
}

export function installOutsideDismissGuard(
  doc: Document,
  onDismiss: () => void,
  isExempt: OutsideDismissExempt,
): () => void {
  const target: EventTarget = doc.defaultView ?? doc
  const state = getOrCreateTargetState(target)
  const entry: GuardEntry = { onDismiss, isExempt }
  state.stack.push(entry)
  return () => {
    const index = state.stack.lastIndexOf(entry)
    if (index !== -1) state.stack.splice(index, 1)
    if (state.stack.length === 0 && !state.swallower) {
      state.detach()
      targetStates.delete(target)
    }
  }
}

export function useOutsideDismiss(
  active: boolean,
  onDismiss: (reason?: "outside" | "escape") => void,
  isExempt: OutsideDismissExempt,
  options?: { escape?: boolean; escapeExempt?: () => boolean },
) {
  const escape = options?.escape === true
  const onDismissRef = useRef(onDismiss)
  const isExemptRef = useRef(isExempt)
  const escapeExemptRef = useRef(options?.escapeExempt)
  useEffect(() => {
    onDismissRef.current = onDismiss
    isExemptRef.current = isExempt
    escapeExemptRef.current = options?.escapeExempt
  }, [onDismiss, isExempt, options?.escapeExempt])
  useEffect(() => {
    if (!active) return
    const stopOutside = installOutsideDismissGuard(
      document,
      () => onDismissRef.current("outside"),
      (target, event) => isExemptRef.current(target, event),
    )
    if (!escape) return stopOutside
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape"
        || event.defaultPrevented
        || isImeConfirming(event)
        || escapeExemptRef.current?.()
      ) return
      event.preventDefault()
      event.stopPropagation()
      onDismissRef.current("escape")
    }
    document.addEventListener("keydown", onKeyDown, true)
    return () => {
      stopOutside()
      document.removeEventListener("keydown", onKeyDown, true)
    }
  }, [active, escape])
}
