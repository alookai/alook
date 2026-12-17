"use client"

import { useLayoutEffect, useMemo, useRef } from "react"

const DEFAULT_DURATION_MS = 260
const MAX_OPACITY_DURATION_MS = 160
const TRANSFORM_EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)"
const OPACITY_EASING = "ease-out"

const formatterCache = new Map<string, Intl.NumberFormat>()

interface NumberTickerGlyphToken {
  key: string
  char: string
}

interface FormattedTickerSnapshot {
  value: number
  formatted: string
  tokens: NumberTickerGlyphToken[]
  tokensByKey: Map<string, string>
}

interface ActiveTickerRoll {
  rollId: number
  animations: Animation[]
  ghosts: HTMLSpanElement[]
}

function getNumberFormatter(compact: boolean, decimals: number): Intl.NumberFormat {
  const cacheKey = `${compact ? "c" : "s"}:${decimals}`
  let formatter = formatterCache.get(cacheKey)
  if (!formatter) {
    formatter = new Intl.NumberFormat(undefined, {
      notation: compact ? "compact" : "standard",
      compactDisplay: "short",
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
    })
    formatterCache.set(cacheKey, formatter)
  }
  return formatter
}

function formatTickerSnapshot(value: number, compact: boolean, decimals: number): FormattedTickerSnapshot {
  const normalizedValue = Object.is(value, -0) ? 0 : value
  const safeDecimals = Number.isFinite(decimals) ? Math.max(0, Math.min(20, Math.trunc(decimals))) : 0
  const formatter = getNumberFormatter(compact, safeDecimals)
  const parts = formatter.formatToParts(normalizedValue)

  let remainingInteger = 0
  let remainingGroup = 0
  for (const part of parts) {
    if (part.type === "integer") remainingInteger += Array.from(part.value).length
    else if (part.type === "group") remainingGroup += Array.from(part.value).length
  }

  let fractionIndex = 0
  let decimalIndex = 0
  let signIndex = 0
  let otherIndex = 0
  const tokens: NumberTickerGlyphToken[] = []
  const tokensByKey = new Map<string, string>()

  for (const part of parts) {
    for (const char of Array.from(part.value)) {
      let key: string
      if (part.type === "integer") {
        remainingInteger -= 1
        key = `int:${remainingInteger}`
      } else if (part.type === "group") {
        remainingGroup -= 1
        key = `grp:${remainingGroup}`
      } else if (part.type === "fraction") {
        key = `frac:${fractionIndex}`
        fractionIndex += 1
      } else if (part.type === "decimal") {
        key = `dec:${decimalIndex}`
        decimalIndex += 1
      } else if (part.type === "minusSign" || part.type === "plusSign") {
        key = `sign:${signIndex}`
        signIndex += 1
      } else {
        key = `${part.type}:${otherIndex}`
        otherIndex += 1
      }
      tokens.push({ key, char })
      tokensByKey.set(key, char)
    }
  }

  return {
    value: normalizedValue,
    formatted: parts.map((part) => part.value).join(""),
    tokens,
    tokensByKey,
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  )
}

function createExitingGhost(char: string): HTMLSpanElement {
  const ghost = document.createElement("span")
  ghost.setAttribute("aria-hidden", "true")
  ghost.setAttribute("data-ticker-part", "exiting")
  ghost.textContent = char
  ghost.style.position = "absolute"
  ghost.style.inset = "0"
  ghost.style.display = "inline-flex"
  ghost.style.alignItems = "center"
  ghost.style.justifyContent = "center"
  ghost.style.lineHeight = "1"
  ghost.style.pointerEvents = "none"
  return ghost
}

export function useNumberTicker({
  value,
  decimals = 0,
  compact = false,
  duration,
}: {
  value: number
  decimals?: number
  compact?: boolean
  duration?: number
}) {
  const snapshot = useMemo(
    () => formatTickerSnapshot(value, compact, decimals),
    [value, compact, decimals],
  )
  const effectiveDuration = duration === undefined
    ? DEFAULT_DURATION_MS
    : Number.isFinite(duration) ? Math.max(0, duration) : DEFAULT_DURATION_MS

  const hostRef = useRef<HTMLSpanElement | null>(null)
  const trackRef = useRef<HTMLSpanElement | null>(null)
  const prevSnapshotRef = useRef<FormattedTickerSnapshot | null>(null)
  const activeRollRef = useRef<ActiveTickerRoll | null>(null)
  const rollIdRef = useRef(0)

  const cancelActiveRoll = () => {
    rollIdRef.current += 1
    const active = activeRollRef.current
    if (!active) return
    activeRollRef.current = null
    for (const animation of active.animations) {
      try {
        animation.cancel()
      } catch {
        // Ignore cancellation errors on detached/mock animations.
      }
    }
    for (const ghost of active.ghosts) {
      ghost.remove()
    }
  }

  useLayoutEffect(() => {
    const prev = prevSnapshotRef.current
    prevSnapshotRef.current = snapshot
    if (!prev || prev.formatted === snapshot.formatted) return

    cancelActiveRoll()
    if (effectiveDuration <= 0 || prefersReducedMotion()) return

    const host = hostRef.current
    const track = trackRef.current
    if (!host || !track) return

    const rollId = rollIdRef.current
    const direction = snapshot.value >= prev.value ? 1 : -1
    const enterFromY = direction > 0 ? "100%" : "-100%"
    const exitToY = direction > 0 ? "-100%" : "100%"
    const opacityDuration = Math.min(effectiveDuration, MAX_OPACITY_DURATION_MS)
    const transformTiming: KeyframeAnimationOptions = {
      duration: effectiveDuration,
      easing: TRANSFORM_EASING,
      fill: "none",
    }
    const opacityTiming: KeyframeAnimationOptions = {
      duration: opacityDuration,
      easing: OPACITY_EASING,
      fill: "none",
    }

    const animations: Animation[] = []
    const ghosts: HTMLSpanElement[] = []

    for (const slotNode of Array.from(track.children)) {
      if (!(slotNode instanceof HTMLElement)) continue
      const slotKey = slotNode.dataset.tickerSlot
      if (!slotKey) continue
      const nextChar = snapshot.tokensByKey.get(slotKey)
      if (nextChar === undefined) continue
      const prevChar = prev.tokensByKey.get(slotKey)
      if (prevChar === nextChar) continue

      const activeEl = slotNode.firstElementChild
      if (!(activeEl instanceof HTMLElement) || typeof activeEl.animate !== "function") continue

      if (prevChar !== undefined) {
        const ghost = createExitingGhost(prevChar)
        if (typeof ghost.animate === "function") {
          slotNode.appendChild(ghost)
          ghosts.push(ghost)
          animations.push(
            ghost.animate(
              [
                { transform: "translate3d(0, 0%, 0)" },
                { transform: `translate3d(0, ${exitToY}, 0)` },
              ],
              transformTiming,
            ),
            ghost.animate(
              [{ opacity: 1 }, { opacity: 0 }],
              opacityTiming,
            ),
          )
        }
      }

      animations.push(
        activeEl.animate(
          [
            { transform: `translate3d(0, ${enterFromY}, 0)` },
            { transform: "translate3d(0, 0%, 0)" },
          ],
          transformTiming,
        ),
        activeEl.animate(
          [{ opacity: 0 }, { opacity: 1 }],
          opacityTiming,
        ),
      )
    }

    if (animations.length === 0) return

    activeRollRef.current = { rollId, animations, ghosts }
    host.dispatchEvent(new CustomEvent("animationsstart"))

    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      for (const ghost of ghosts) {
        ghost.remove()
      }
      if (rollIdRef.current !== rollId || activeRollRef.current?.rollId !== rollId) return
      activeRollRef.current = null
      host.dispatchEvent(new CustomEvent("animationsfinish"))
    })
  }, [snapshot, effectiveDuration])

  useLayoutEffect(() => () => {
    rollIdRef.current += 1
    const active = activeRollRef.current
    if (!active) return
    activeRollRef.current = null
    for (const animation of active.animations) {
      try {
        animation.cancel()
      } catch {
        // Ignore cancellation errors during unmount.
      }
    }
    for (const ghost of active.ghosts) {
      ghost.remove()
    }
  }, [])

  return {
    formatted: snapshot.formatted,
    tokens: snapshot.tokens,
    hostRef,
    trackRef,
  }
}
