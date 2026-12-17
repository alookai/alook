"use client"

import { useCallback, useEffect, useLayoutEffect, useRef } from "react"
import { FLIGHT_EASE } from "@/lib/motion/lightbox-flight"

type BoxRect = { top: number; left: number; width: number; height: number }

type ActiveEntry = {
  animation: Animation
  detach: () => void
}

type PendingTransition = {
  cardRects: Map<string, BoxRect>
  bubbleRects: Map<string, BoxRect>
  trayRect: BoxRect | null
  clickedBubbleId: string | null
  wasExpanded: boolean
}

function isReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function toBoxRect(rect: DOMRect): BoxRect {
  return { top: rect.top, left: rect.left, width: rect.width, height: rect.height }
}

/**
 * Pure-GPU WAAPI physical motion for the homepage Use Cases keyboard picker:
 * 1) Full-width <-> split-column FLIP across the retro keyboard chassis and keycaps.
 * 2) Damped mechanical switch press travel and tight plate micro-shock on neighbor keys.
 * 3) Spring-overshoot slide-in from the right and FLIP slot promotion across
 *    the Spotlight + 2x2 use-case sticker deck.
 * Animates strictly `transform` and `opacity` (0 layout transitions in flight),
 * suppresses mount animation for CLS=0, and cleans up paired finish/cancel
 * listeners synchronously.
 */
export function useUseCaseListMotion(itemKeys: readonly string[], isExpanded: boolean) {
  const cardNodesRef = useRef<Map<string, HTMLElement>>(new Map())
  const bubbleNodesRef = useRef<Map<string, HTMLElement>>(new Map())
  const trayNodeRef = useRef<HTMLElement | null>(null)
  const pendingRef = useRef<PendingTransition | null>(null)
  const cardAnimationsRef = useRef<Set<ActiveEntry>>(new Set())
  const bubbleAnimationsRef = useRef<Set<ActiveEntry>>(new Set())

  const cancelSet = useCallback((pool: Set<ActiveEntry>) => {
    for (const entry of pool) {
      entry.detach()
      entry.animation.cancel()
    }
    pool.clear()
  }, [])

  const startTracked = useCallback(
    (
      pool: Set<ActiveEntry>,
      node: HTMLElement,
      keyframes: Keyframe[],
      options: KeyframeAnimationOptions,
      willChange: string,
    ) => {
      if (typeof node.animate !== "function") return
      const animation = node.animate(keyframes, options)
      const previousWillChange = node.style.willChange
      node.style.willChange = willChange
      const entry: ActiveEntry = {
        animation,
        detach: () => {
          animation.removeEventListener?.("finish", onDone)
          animation.removeEventListener?.("cancel", onDone)
          node.style.willChange = previousWillChange
        },
      }
      const onDone = () => {
        entry.detach()
        pool.delete(entry)
      }
      pool.add(entry)
      animation.addEventListener?.("finish", onDone, { once: true })
      animation.addEventListener?.("cancel", onDone, { once: true })
    },
    [],
  )

  const registerCard = useCallback((key: string, node: HTMLElement | null) => {
    if (node) {
      cardNodesRef.current.set(key, node)
    } else {
      cardNodesRef.current.delete(key)
    }
  }, [])

  const registerBubble = useCallback((id: string, node: HTMLElement | null) => {
    if (node) {
      bubbleNodesRef.current.set(id, node)
    } else {
      bubbleNodesRef.current.delete(id)
    }
  }, [])

  const registerTray = useCallback((node: HTMLElement | null) => {
    trayNodeRef.current = node
  }, [])

  const captureBeforeChange = useCallback(
    (clickedBubbleId: string | null) => {
      const cardRects = new Map<string, BoxRect>()
      for (const [key, node] of cardNodesRef.current) {
        cardRects.set(key, toBoxRect(node.getBoundingClientRect()))
      }
      const bubbleRects = new Map<string, BoxRect>()
      for (const [id, node] of bubbleNodesRef.current) {
        bubbleRects.set(id, toBoxRect(node.getBoundingClientRect()))
      }
      const trayRect = trayNodeRef.current
        ? toBoxRect(trayNodeRef.current.getBoundingClientRect())
        : null

      pendingRef.current = {
        cardRects,
        bubbleRects,
        trayRect,
        clickedBubbleId,
        wasExpanded: isExpanded,
      }
    },
    [isExpanded],
  )

  const signature = `${isExpanded ? "1" : "0"}:${itemKeys.join("|")}`

  useLayoutEffect(() => {
    const pending = pendingRef.current
    pendingRef.current = null
    if (!pending) return

    cancelSet(cardAnimationsRef.current)
    cancelSet(bubbleAnimationsRef.current)

    const reduced = isReducedMotion()

    // Batch-read all post-commit rects before launching any WAAPI animations
    const nextBubbleRects = new Map<string, BoxRect>()
    for (const [id, node] of bubbleNodesRef.current) {
      nextBubbleRects.set(id, toBoxRect(node.getBoundingClientRect()))
    }
    const nextCardRects = new Map<string, BoxRect>()
    for (const key of itemKeys) {
      const node = cardNodesRef.current.get(key)
      if (node) nextCardRects.set(key, toBoxRect(node.getBoundingClientRect()))
    }
    const nextTrayRect = trayNodeRef.current
      ? toBoxRect(trayNodeRef.current.getBoundingClientRect())
      : null

    // 1) Tray gentle GPU FLIP when expanding/collapsing between full-width and split column
    if (
      !reduced &&
      trayNodeRef.current &&
      pending.trayRect &&
      nextTrayRect &&
      pending.wasExpanded !== isExpanded
    ) {
      const dx = pending.trayRect.left - nextTrayRect.left
      const dy = pending.trayRect.top - nextTrayRect.top
      const sx =
        nextTrayRect.width > 0
          ? Math.max(0.55, Math.min(1.85, pending.trayRect.width / nextTrayRect.width))
          : 1
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.abs(sx - 1) > 0.02) {
        trayNodeRef.current.style.transformOrigin = "top left"
        startTracked(
          bubbleAnimationsRef.current,
          trayNodeRef.current,
          [
            { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, 1)` },
            { transform: "translate3d(0, 0, 0) scale(1, 1)" },
          ],
          { duration: 290, easing: FLIGHT_EASE },
          "transform",
        )
      }
    }

    // 2) Keycaps: damped mechanical switch travel + tight plate micro-shock
    if (!reduced) {
      const originRect = pending.clickedBubbleId
        ? pending.bubbleRects.get(pending.clickedBubbleId) ?? nextBubbleRects.get(pending.clickedBubbleId)
        : null
      const cx = originRect ? originRect.left + originRect.width / 2 : 0
      const cy = originRect ? originRect.top + originRect.height / 2 : 0
      const maxRadius = 220

      for (const [id, node] of bubbleNodesRef.current) {
        const prev = pending.bubbleRects.get(id)
        const next = nextBubbleRects.get(id)
        if (!prev || !next) continue

        const dx = prev.left - next.left
        const dy = prev.top - next.top
        const moved = Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5

        if (id === pending.clickedBubbleId) {
          startTracked(
            bubbleAnimationsRef.current,
            node,
            moved
              ? [
                  { transform: `translate3d(${dx.toFixed(1)}px, ${(dy + 3).toFixed(1)}px, 0) scale(0.985)` },
                  { transform: "translate3d(0, 0, 0) scale(1)" },
                ]
              : [
                  { transform: "translate3d(0, 4px, 0) scale(0.985)", offset: 0 },
                  { transform: "translate3d(0, 1.5px, 0) scale(1)", offset: 0.55 },
                  { transform: "translate3d(0, 0, 0) scale(1)", offset: 1 },
                ],
            moved
              ? { duration: 280, easing: FLIGHT_EASE }
              : { duration: 155, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)" },
            "transform",
          )
          continue
        }

        let pushX = 0
        let pushY = 0
        let tilt = 0
        let delay = 0
        if (originRect) {
          const nx = prev.left + prev.width / 2
          const ny = prev.top + prev.height / 2
          const rdx = nx - cx
          const rdy = ny - cy
          const dist = Math.hypot(rdx, rdy)
          if (dist >= 1 && dist <= maxRadius) {
            const falloff = 1 - dist / maxRadius
            const push = Math.max(1.5, Math.min(4.5, falloff * falloff * 5 + 1.5))
            pushX = Number(((rdx / dist) * push).toFixed(2))
            pushY = Number(((rdy / dist) * push).toFixed(2))
            tilt = Number(((rdx >= 0 ? 1 : -1) * falloff * 0.7).toFixed(2))
            delay = Math.min(36, Math.round(dist * 0.12))
          }
        }

        if (moved) {
          startTracked(
            bubbleAnimationsRef.current,
            node,
            [
              { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`, offset: 0 },
              {
                transform: `translate3d(${(dx * 0.4 + pushX).toFixed(1)}px, ${(dy * 0.4 + pushY).toFixed(1)}px, 0)`,
                offset: 0.4,
              },
              { transform: "translate3d(0, 0, 0)", offset: 1 },
            ],
            {
              duration: 290,
              delay: Math.round(delay * 0.5),
              easing: FLIGHT_EASE,
              fill: "backwards",
            },
            "transform",
          )
        } else if (pushX !== 0 || pushY !== 0) {
          startTracked(
            bubbleAnimationsRef.current,
            node,
            [
              { transform: "translate3d(0, 0, 0)", offset: 0 },
              { transform: `translate3d(${pushX}px, ${pushY}px, 0) rotate(${tilt}deg)`, offset: 0.32 },
              { transform: "translate3d(0, 0, 0) rotate(0deg)", offset: 1 },
            ],
            {
              duration: 175,
              delay,
              easing: "cubic-bezier(0.22, 1, 0.36, 1)",
              fill: "backwards",
            },
            "transform",
          )
        }
      }
    }

    // 3) Right-side Use Case Sticker Deck: slide in from the right + FLIP slot promotion
    if (!isExpanded) return

    const justOpened = !pending.wasExpanded
    let enterIndex = 0
    for (let index = 0; index < itemKeys.length; index += 1) {
      const key = itemKeys[index]
      const node = cardNodesRef.current.get(key)
      if (!node) continue
      const prev = pending.cardRects.get(key)
      const next = nextCardRects.get(key)

      if (prev && next && !justOpened) {
        if (reduced) continue
        const dx = prev.left - next.left
        const dy = prev.top - next.top
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          const sx =
            prev.width > 0 && next.width > 0
              ? Math.max(0.82, Math.min(1.18, prev.width / next.width))
              : 1
          startTracked(
            cardAnimationsRef.current,
            node,
            [
              { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${sx.toFixed(3)}, 1)`, offset: 0 },
              { transform: "translate3d(0, -2.5px, 0) scale(1.012, 1)", offset: 0.76 },
              { transform: "translate3d(0, 0, 0) scale(1, 1)", offset: 1 },
            ],
            { duration: 360, easing: FLIGHT_EASE },
            "transform",
          )
        }
      } else {
        const delay = reduced ? 0 : Math.min(enterIndex * 46, 184) + (justOpened ? 35 : 0)
        enterIndex += 1
        const startX = justOpened ? 52 : 34
        const startTilt = index % 2 === 0 ? 1.5 : -1.3
        startTracked(
          cardAnimationsRef.current,
          node,
          reduced
            ? [{ opacity: 0.65 }, { opacity: 1 }]
            : [
                {
                  opacity: 0,
                  transform: `translate3d(${startX}px, 8px, 0) scale(0.94) rotate(${startTilt}deg)`,
                  offset: 0,
                },
                {
                  opacity: 1,
                  transform: "translate3d(-4px, -1.5px, 0) scale(1.014) rotate(-0.2deg)",
                  offset: 0.72,
                },
                {
                  opacity: 1,
                  transform: "translate3d(0, 0, 0) scale(1) rotate(0deg)",
                  offset: 1,
                },
              ],
          {
            duration: reduced ? 120 : 410,
            delay,
            easing: reduced ? "ease-out" : FLIGHT_EASE,
            fill: "backwards",
          },
          reduced ? "opacity" : "transform, opacity",
        )
      }
    }
  }, [cancelSet, isExpanded, itemKeys, signature, startTracked])

  useEffect(() => () => {
    cancelSet(cardAnimationsRef.current)
    cancelSet(bubbleAnimationsRef.current)
  }, [cancelSet])

  return { registerCard, registerBubble, registerTray, captureBeforeChange }
}
