"use client"

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { ImagePreview } from "@/lib/community/models/message"
import {
  computePaintedImageRect,
  type ImageDimensions,
} from "@/components/community/messages/media/image-lightbox-layout"
import {
  animateLightboxClose,
  animateLightboxOpen,
  animateLightboxSlide,
  captureFlightRect,
  findLightboxSourceRect,
  hideLightboxSource,
  restoreLightboxSource,
  type FlightRect,
} from "@/lib/motion/lightbox-flight"

export type LightboxCloseRunner = () => Promise<void> | false
export type LightboxTransitionKind = "open" | "slide-next" | "slide-prev"

export function useLightboxSession(image: ImagePreview | null, onClose: () => void) {
  const [session, setSession] = useState({ image, open: !!image, closing: false, generation: 0 })
  const closeRunnerRef = useRef<LightboxCloseRunner | null>(null)
  const closingInFlightRef = useRef<Promise<void> | null>(null)
  const registerCloseRunner = useCallback((runner: LightboxCloseRunner | null) => {
    closeRunnerRef.current = runner
  }, [])

  if (image && (image !== session.image || !session.open)) {
    setSession({
      image, open: true, closing: false,
      generation: session.generation + (session.closing || !session.open ? 1 : 0),
    })
  } else if (!image && session.open) {
    setSession({ ...session, open: false })
  }

  useLayoutEffect(() => () => {
    closingInFlightRef.current = null
  }, [image])

  const requestClose = useCallback(() => {
    if (!image || closingInFlightRef.current) return
    const result = closeRunnerRef.current?.()
    if (!result) {
      onClose()
      return
    }
    closingInFlightRef.current = result
    setSession(current => ({ ...current, closing: true }))
    void result.finally(() => {
      if (closingInFlightRef.current !== result) return
      closingInFlightRef.current = null
      onClose()
    })
  }, [image, onClose])

  const onOpenChangeComplete = useCallback((open: boolean) => {
    if (!open) setSession(current => current.open ? current : { ...current, image: null, closing: false })
  }, [])

  return {
    displayed: session.image,
    closing: !session.open || session.closing,
    generation: session.generation,
    registerCloseRunner, requestClose, onOpenChangeComplete,
  }
}

export function useLightboxFlight({
  stageRef,
  frameRef,
  sourceKey,
  originRect,
  naturalDimensions,
  maxDimensions,
  hasVisual,
  view,
  transitionKind = "open",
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
  transitionKind?: LightboxTransitionKind
  registerCloseRunner?: (runner: LightboxCloseRunner | null) => void
}) {
  const hasFlownOpenRef = useRef(false)
  const entryAnimationRef = useRef<Animation | null>(null)
  const hiddenKeyRef = useRef<string | undefined>(undefined)
  const closeAnimationRef = useRef<Animation | null>(null)

  const restoreSource = useCallback(() => {
    if (!hiddenKeyRef.current) return
    restoreLightboxSource(hiddenKeyRef.current)
    hiddenKeyRef.current = undefined
  }, [])

  // Keep source thumbnail hidden while lightbox owns this image so two copies never appear
  useLayoutEffect(() => {
    hideLightboxSource(sourceKey)
    hiddenKeyRef.current = sourceKey
    return () => {
      closeAnimationRef.current?.cancel()
      closeAnimationRef.current = null
      restoreSource()
    }
  }, [sourceKey, restoreSource])

  // Open flight (or horizontal gallery slide on Prev/Next):
  // Keep the running entry animation in a ref rather than cancelling it from
  // this effect's cleanup so late dimension updates when the original image
  // finishes loading never cut the open flight short mid-air.
  useLayoutEffect(() => {
    if (hasFlownOpenRef.current || !hasVisual) return
    const stage = stageRef.current
    const frame = frameRef.current
    if (!stage || !frame) return
    if (transitionKind === "slide-next" || transitionKind === "slide-prev") {
      hasFlownOpenRef.current = true
      entryAnimationRef.current = animateLightboxSlide(
        stage,
        transitionKind === "slide-next" ? 1 : -1,
      )
      return
    }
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
    entryAnimationRef.current = animateLightboxOpen(stage, sourceRect, targetRect)
  }, [frameRef, hasVisual, maxDimensions, naturalDimensions, originRect, sourceKey, stageRef, transitionKind])

  // Close flight: fly the image cleanly back to its live thumbnail rect before unmounting
  const runCloseFlight = useCallback<LightboxCloseRunner>(() => {
    entryAnimationRef.current?.cancel()
    entryAnimationRef.current = null
    const stage = stageRef.current
    const frame = frameRef.current
    if (!stage || typeof stage.animate !== "function") {
      restoreSource()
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
      restoreSource()
      return false
    }
    const animation = animateLightboxClose(stage, liveSourceRect, currentRect)
    if (!animation) {
      restoreSource()
      return false
    }
    closeAnimationRef.current = animation
    const settle = (finished: boolean) => {
      if (closeAnimationRef.current !== animation) return
      closeAnimationRef.current = null
      if (finished) stage.style.opacity = "0"
      restoreSource()
    }
    return animation.finished.then(() => settle(true), () => settle(false))
  }, [frameRef, maxDimensions, naturalDimensions, originRect, restoreSource, sourceKey, stageRef, view])

  useLayoutEffect(() => {
    registerCloseRunner?.(runCloseFlight)
    return () => {
      registerCloseRunner?.(null)
    }
  }, [registerCloseRunner, runCloseFlight])

  // Safety cleanup on full unmount
  useLayoutEffect(() => () => {
    entryAnimationRef.current?.cancel()
    entryAnimationRef.current = null
  }, [])
}
