"use client"

import { useReducedMotion } from "@/hooks/use-reduced-motion"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect } from "react"
import {
  DeferredMobileChatMotion as LandingMobileChatMotion,
  DeferredShellMotion as LandingShellMotion,
} from "./deferred-landing-media"
import { LandingReachFrame } from "./landing-reach-frame"
import {
  SCENE_BEAT_DURATION_MS,
  SCENE_FINAL_HOLD_MS,
  SCENE_MAX_BEAT,
} from "./landing-shell-motion-timeline"
import { useLandingMotionPlayback } from "./use-landing-motion-playback"

/**
 * Device shell anatomy adapted from OpensourceUI's LaptopMockupCard and
 * PhoneMockupCard. See ./opensourceui-mockups.LICENSE.txt.
 */


export function LandingReachMotion() {
  const maxBeat = SCENE_MAX_BEAT.server
  const reducedMotion = useReducedMotion()
  const [beat, setBeat] = useAtom(useCreateAtom(0))
  const {
    targetRef: playbackRef,
    isPlaying,
    shouldReset,
  } = useLandingMotionPlayback<HTMLDivElement>()

  useEffect(() => {
    setBeat(reducedMotion ? maxBeat : 0)
  }, [maxBeat, reducedMotion, setBeat])

  useEffect(() => {
    if (!reducedMotion && shouldReset) setBeat(0)
  }, [reducedMotion, setBeat, shouldReset])

  useEffect(() => {
    if (reducedMotion || !isPlaying) return
    const delay = beat >= maxBeat ? SCENE_FINAL_HOLD_MS : SCENE_BEAT_DURATION_MS
    const timer = window.setTimeout(() => {
      setBeat((current) => (current >= maxBeat ? 0 : current + 1))
    }, delay)
    return () => window.clearTimeout(timer)
  }, [beat, isPlaying, maxBeat, reducedMotion, setBeat])

  return (
    <LandingReachFrame
      stageRef={playbackRef}
      beat={beat}
      laptop={<LandingShellMotion scene="server" beat={beat} />}
      phone={<LandingMobileChatMotion beat={beat} />}
    />
  )
}
