"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import {
  computePaintedImageRect,
  type ImageDimensions,
} from "@/components/community/messages/image-lightbox-layout"
import {
  animateLightboxClose,
  animateLightboxOpen,
  captureFlightRect,
  findLightboxSourceRect,
  hideLightboxSource,
  restoreLightboxSource,
  type FlightRect,
} from "@/lib/motion/lightbox-flight"

export type LightboxCloseRunner = () => Promise<void> | false

export function useLightboxFlight({
  stageRef,
  frameRef,
  sourceKey,
  originRect,
  naturalDimensions,
  maxDimensions,
  hasVisual,
  view,
  registerCloseRunner,
}: {
  stageRef: RefObject<HTMLDivElement | null>
  frameRef: RefObject<HTMLDivElement | null>
  sourceKey: string | undefined
  originRect: FlightRect | null | undefined
  naturalDimensions: ImageDimensions | undefined
  maxDimensions: ImageDimensions | undefined
  hasVisual: boolean
  view: { scale: number; x: number; y: number }
  registerCloseRunner?: (runner: LightboxCloseRunner | null) => void
}) {
  const hasFlownOpenRef = useRef(false)
  const hiddenKeyRef = useRef<string | undefined>(undefined)
  const closingRef = useRef(false)

  // Keep source thumbnail hidden while lightbox owns this image so two copies never appear
  useLayoutEffect(() => {
    if (!sourceKey) return
    if (hiddenKeyRef.current && hiddenKeyRef.current !== sourceKey) {
      restoreLightboxSource(hiddenKeyRef.current)
    }
    hideLightboxSource(sourceKey)
    hiddenKeyRef.current = sourceKey
    return () => {
      if (!closingRef.current && hiddenKeyRef.current === sourceKey) {
        restoreLightboxSource(sourceKey)
        hiddenKeyRef.current = undefined
      }
    }
  }, [sourceKey])

  // Open flight: lift image off the thumbnail's exact painted rect into center
  useLayoutEffect(() => {
    if (hasFlownOpenRef.current || !hasVisual) return
    const stage = stageRef.current
    const frame = frameRef.current
    if (!stage || !frame) return
    const sourceRect = originRect ?? findLightboxSourceRect(sourceKey)
    if (!sourceRect) {
      hasFlownOpenRef.current = true
      return
    }
    const frameRect = captureFlightRect(frame)
    if (!frameRect) return
    const natural = naturalDimensions ?? { width: sourceRect.width, height: sourceRect.height }
    const targetRect = computePaintedImageRect({
      frame: frameRect,
      natural,
      maxDimensions,
      view: { scale: 1, x: 0, y: 0 },
    })
    if (!targetRect) return
    hasFlownOpenRef.current = true
    const animation = animateLightboxOpen(stage, sourceRect, targetRect)
    return () => {
      animation?.cancel()
    }
  }, [frameRef, hasVisual, maxDimensions, naturalDimensions, originRect, sourceKey, stageRef])

  // Close flight: fly the image cleanly back to its live thumbnail rect before unmounting
  const runCloseFlight = useCallback<LightboxCloseRunner>(() => {
    const stage = stageRef.current
    const frame = frameRef.current
    if (!stage || typeof stage.animate !== "function") {
      if (hiddenKeyRef.current) {
        restoreLightboxSource(hiddenKeyRef.current)
        hiddenKeyRef.current = undefined
      }
      return false
    }
    const frameRect = captureFlightRect(frame)
    const liveSourceRect = view.scale <= 1.05 ? findLightboxSourceRect(sourceKey) : null
    const natural = naturalDimensions ?? (liveSourceRect ? { width: liveSourceRect.width, height: liveSourceRect.height } : undefined)
    const currentRect = frameRect && natural
      ? computePaintedImageRect({
          frame: frameRect,
          natural,
          maxDimensions,
          view,
        })
      : null
    if (!liveSourceRect && !originRect) {
      if (hiddenKeyRef.current) {
        restoreLightboxSource(hiddenKeyRef.current)
        hiddenKeyRef.current = undefined
      }
      return false
    }
    closingRef.current = true
    const animation = animateLightboxClose(stage, liveSourceRect, currentRect)
    if (!animation) {
      closingRef.current = false
      if (hiddenKeyRef.current) {
        restoreLightboxSource(hiddenKeyRef.current)
        hiddenKeyRef.current = undefined
      }
      return false
    }
    return animation.finished
      .catch(() => undefined)
      .then(() => {
        closingRef.current = false
        // Hide the flying stage in the same paint frame that restores the
        // chat thumbnail so the two copies never overlap during unmount.
        stage.style.opacity = "0"
        if (hiddenKeyRef.current) {
          restoreLightboxSource(hiddenKeyRef.current)
          hiddenKeyRef.current = undefined
        }
      })
  }, [frameRef, maxDimensions, naturalDimensions, originRect, sourceKey, stageRef, view])

  useEffect(() => {
    registerCloseRunner?.(runCloseFlight)
    return () => {
      registerCloseRunner?.(null)
    }
  }, [registerCloseRunner, runCloseFlight])

  // Safety cleanup on full unmount
  useEffect(() => () => {
    closingRef.current = false
    if (hiddenKeyRef.current) {
      restoreLightboxSource(hiddenKeyRef.current)
      hiddenKeyRef.current = undefined
    }
  }, [])
}
