"use client"

import { useCallback, useEffect, useRef } from "react"
import type React from "react"
import { movedBeyondLongPressTolerance } from "./mobile-message-gesture"

const AVATAR_MENTION_LONG_PRESS_MS = 500
const AVATAR_MENTION_STYLE = {
  WebkitTouchCallout: "none",
  WebkitUserSelect: "none",
  WebkitUserDrag: "none",
  userSelect: "none",
} as React.CSSProperties

export function useMobileAvatarMention({
  onMention,
  onProfileClick,
}: {
  onMention?: () => void
  onProfileClick: (event: React.MouseEvent<HTMLButtonElement>) => void
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const startRef = useRef<{ pointerId: number | undefined; x: number; y: number } | null>(null)
  const suppressClickRef = useRef(false)

  const clear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    startRef.current = null
  }, [])
  const cancelAndSuppressClick = useCallback(() => {
    clear()
    suppressClickRef.current = true
  }, [clear])

  useEffect(() => {
    if (!onMention) {
      clear()
      suppressClickRef.current = false
    }
    return clear
  }, [clear, onMention])

  return {
    draggable: onMention ? false : undefined,
    style: onMention ? AVATAR_MENTION_STYLE : undefined,
    onDragStart: onMention
      ? (event: React.DragEvent<HTMLButtonElement>) => {
          event.preventDefault()
        }
      : undefined,
    onPointerDown: onMention
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          clear()
          suppressClickRef.current = false
          if (event.pointerType !== "touch") return
          startRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            suppressClickRef.current = true
            navigator.vibrate?.(10)
            onMention()
          }, AVATAR_MENTION_LONG_PRESS_MS)
        }
      : undefined,
    onPointerMove: onMention
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== "touch") return
          const start = startRef.current
          if (!start || start.pointerId !== event.pointerId) return
          if (movedBeyondLongPressTolerance(
            start.x,
            start.y,
            event.clientX,
            event.clientY,
          )) cancelAndSuppressClick()
        }
      : undefined,
    onPointerUp: onMention
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== "touch") return
          if (startRef.current && startRef.current.pointerId !== event.pointerId) return
          clear()
        }
      : undefined,
    onPointerCancel: onMention
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== "touch") return
          if (!startRef.current || startRef.current.pointerId !== event.pointerId) return
          cancelAndSuppressClick()
        }
      : undefined,
    onContextMenu: onMention
      ? (event: React.MouseEvent<HTMLButtonElement>) => {
          if (startRef.current || suppressClickRef.current) {
            event.preventDefault()
            event.stopPropagation()
          }
        }
      : undefined,
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false
        if (onMention) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
      }
      onProfileClick(event)
    },
  }
}
