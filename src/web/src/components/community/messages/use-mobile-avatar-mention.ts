"use client"

import { useCallback, useEffect, useRef } from "react"
import type React from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { triggerMobileHapticOrVibrate } from "@/lib/mobile-haptics"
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
  const mentionEnabled = Boolean(onMention)
  const onMentionRef = useLatestRef(onMention)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const blurCleanupRef = useRef<(() => void) | null>(null)
  const startRef = useRef<{ pointerId: number | undefined; x: number; y: number } | null>(null)
  const suppressClickRef = useRef(false)

  const clear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    blurCleanupRef.current?.()
    blurCleanupRef.current = null
    startRef.current = null
  }, [])
  const cancelAndSuppressClick = useCallback(() => {
    clear()
    suppressClickRef.current = true
  }, [clear])

  const attachBlurGuard = useCallback(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return
    const onBlur = () => cancelAndSuppressClick()
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") cancelAndSuppressClick()
    }
    window.addEventListener("blur", onBlur)
    document.addEventListener("visibilitychange", onVisibilityChange)
    blurCleanupRef.current = () => {
      window.removeEventListener("blur", onBlur)
      document.removeEventListener("visibilitychange", onVisibilityChange)
    }
  }, [cancelAndSuppressClick])

  useEffect(() => {
    if (!mentionEnabled) {
      clear()
      suppressClickRef.current = false
    }
    return clear
  }, [clear, mentionEnabled])

  return {
    draggable: mentionEnabled ? false : undefined,
    style: mentionEnabled ? AVATAR_MENTION_STYLE : undefined,
    onDragStart: mentionEnabled
      ? (event: React.DragEvent<HTMLButtonElement>) => {
          event.preventDefault()
        }
      : undefined,
    onPointerDown: mentionEnabled
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          clear()
          suppressClickRef.current = false
          if (event.pointerType !== "touch") return
          startRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
          attachBlurGuard()
          timerRef.current = setTimeout(() => {
            timerRef.current = null
            blurCleanupRef.current?.()
            blurCleanupRef.current = null
            suppressClickRef.current = true
            triggerMobileHapticOrVibrate("medium", 10)
            onMentionRef.current?.()
          }, AVATAR_MENTION_LONG_PRESS_MS)
        }
      : undefined,
    onPointerMove: mentionEnabled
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
    onPointerUp: mentionEnabled
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== "touch") return
          if (startRef.current && startRef.current.pointerId !== event.pointerId) return
          clear()
        }
      : undefined,
    onPointerCancel: mentionEnabled
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== "touch") return
          if (!startRef.current || startRef.current.pointerId !== event.pointerId) return
          cancelAndSuppressClick()
        }
      : undefined,
    onLostPointerCapture: mentionEnabled
      ? (event: React.PointerEvent<HTMLButtonElement>) => {
          if (event.pointerType !== "touch") return
          if (!startRef.current || startRef.current.pointerId !== event.pointerId) return
          cancelAndSuppressClick()
        }
      : undefined,
    onContextMenu: mentionEnabled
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
        if (mentionEnabled) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
      }
      onProfileClick(event)
    },
  }
}
