"use client"

import { createContext, useCallback, useContext, useLayoutEffect, useRef, type RefObject } from "react"
import type { FlatItem } from "@/lib/community/message-list-items"
import type { Reaction } from "@/lib/community/models/message"

const ARRIVAL_DURATION_MS = 220
const ARRIVAL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)"
const UPDATE_DURATION_MS = 150
export const MESSAGE_ARRIVAL_KEYFRAMES: Keyframe[] = [
  { opacity: 0, transform: "translate3d(0, 10px, 0)" },
  { opacity: 1, transform: "translate3d(0, 0, 0)" },
]
const updateFrames: Keyframe[] = [{ opacity: 0.65 }, { opacity: 1 }]

export const MessageUpdateMotionContext = createContext<boolean>(false)

function prefersReducedMotion(element: Element | null | undefined): boolean {
  return Boolean(element?.ownerDocument.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
}

function playMotion(
  element: Element | null | undefined,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
) {
  if (prefersReducedMotion(element)) return
  return element?.animate?.(frames, options)
}

export function playMessageArrivalMotion(
  element: Element | null | undefined,
  running?: Set<Animation>,
) {
  const animation = playMotion(element, MESSAGE_ARRIVAL_KEYFRAMES, {
    duration: ARRIVAL_DURATION_MS,
    easing: ARRIVAL_EASING,
    fill: "backwards",
  })
  if (animation && running) {
    running.add(animation)
    const remove = () => { running.delete(animation) }
    void animation.finished.then(remove, remove)
  }
  return animation
}

type ArrivalSnapshot = {
  root: HTMLDivElement
  channel: string
  entry: object | null | undefined
  tailAttached: boolean
  greatestSequence: number
  pendingKeys: ReadonlySet<string>
}

export function useMessageArrivalMotion(
  items: readonly FlatItem[],
  scrollRef: RefObject<HTMLDivElement | null>,
  options: { active: boolean; channel: string; entry?: object | null; tailAttached: boolean; viewerId?: string | null },
) {
  const { active, channel, entry, tailAttached, viewerId } = options
  const previous = useRef<ArrivalSnapshot | null>(null)
  const pendingArrivals = useRef(new Set<string>())
  const running = useRef(new Set<Animation>())

  useLayoutEffect(() => {
    const animations = running.current
    const queued = pendingArrivals.current
    return () => {
      queued.clear()
      for (const animation of animations) animation.cancel()
    }
  }, [])

  useLayoutEffect(() => {
    const root = scrollRef.current
    const last = previous.current
    const sameView = last !== null && last.root === root && last.channel === channel && last.entry === entry
    if (!active || !sameView) {
      pendingArrivals.current.clear()
      for (const animation of running.current) animation.cancel()
    }
    if (!active || !root) {
      previous.current = null
      return
    }

    const pendingKeys = new Set<string>()
    const presentKeys = new Set<string>()
    let greatestSequence = sameView ? last.greatestSequence : 0
    for (const item of items) {
      if (item.kind !== "message") continue
      presentKeys.add(item.key)
      const sequence = item.m.seq ?? 0
      const pending = !sequence && !!viewerId && item.m.authorId === viewerId && !!item.m.clientNonce
      greatestSequence = Math.max(greatestSequence, sequence)
      if (pending) pendingKeys.add(item.key)
      if (sameView && last.tailAttached && tailAttached
        && (sequence > last.greatestSequence && !last.pendingKeys.has(item.key)
          || pending && !last.pendingKeys.has(item.key))) {
        pendingArrivals.current.add(item.key)
      }
    }
    previous.current = { root, channel, entry, tailAttached, greatestSequence, pendingKeys }
    for (const key of pendingArrivals.current) {
      if (!presentKeys.has(key)) pendingArrivals.current.delete(key)
    }
    if (pendingArrivals.current.size === 0) return

    const animations = running.current
    for (const row of root.querySelectorAll<HTMLElement>("[data-message-row-key]")) {
      const key = row.dataset.messageRowKey ?? ""
      if (!pendingArrivals.current.has(key)) continue
      pendingArrivals.current.delete(key)
      const visual = row.querySelector<HTMLElement>("[data-message-renderer]") ?? row.firstElementChild?.firstElementChild
      playMessageArrivalMotion(visual, animations)
    }
  }, [active, channel, entry, items, scrollRef, tailAttached, viewerId])

  return useCallback((key: string, row: HTMLElement | null) => {
    if (!row || !pendingArrivals.current.has(key)) return
    pendingArrivals.current.delete(key)
    const visual = row.querySelector<HTMLElement>("[data-message-renderer]") ?? row.firstElementChild?.firstElementChild
    playMessageArrivalMotion(visual, running.current)
  }, [])
}

export function useMessageReactionMotion(reactions: readonly Reaction[] | undefined) {
  const active = useContext(MessageUpdateMotionContext)
  const group = useRef<HTMLDivElement | null>(null)
  const previous = useRef<readonly Reaction[] | undefined | null>(null)

  useLayoutEffect(() => {
    const last = previous.current
    previous.current = active ? reactions : null
    if (!active || last === null || !reactions?.length || !group.current) return

    const former = new Map(last?.map(reaction => [reaction.emoji, reaction]))
    const changed = new Set<string>()
    for (const reaction of reactions) {
      const before = former.get(reaction.emoji)
      if (before?.count !== reaction.count || before.me !== reaction.me) changed.add(reaction.emoji)
    }
    if (changed.size === 0) return

    const animations: Animation[] = []
    for (const chip of group.current.querySelectorAll<HTMLButtonElement>("[data-message-reaction]")) {
      if (!changed.has(chip.dataset.messageReaction ?? "")) continue
      const animation = playMotion(chip, updateFrames, { duration: UPDATE_DURATION_MS, easing: "ease-out" })
      if (animation) animations.push(animation)
    }
    return () => {
      for (const animation of animations) animation.cancel()
    }
  }, [active, reactions])

  return group
}
