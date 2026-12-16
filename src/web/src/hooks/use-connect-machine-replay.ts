"use client"

import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import type { ConnectReplayTimeline } from "@/components/home/connect-machine-motion"
import { useReducedMotion } from "@/hooks/use-reduced-motion"

type ConnectReplayStatus = "static" | "playing" | "paused" | "ended" | "failed"
type LoadedScene = { timeline: ConnectReplayTimeline; clear: () => void }

export function useConnectMachineReplay(stageRef: RefObject<HTMLDivElement | null>, active: boolean) {
  const reducedMotion = useReducedMotion()
  const [inView, setInView] = useState(() => typeof window !== "undefined" && !("IntersectionObserver" in window))
  const [docVisible, setDocVisible] = useState(() => (typeof document === "undefined" ? true : !document.hidden))
  const [engine, setEngine] = useState<"idle" | "loaded" | "ended" | "failed">("idle")
  const [userPaused, setUserPaused] = useState(false)

  const sceneRef = useRef<LoadedScene | null>(null)
  const loadingRef = useRef(false)
  const genRef = useRef(0)
  const shouldPlayRef = useRef(false)

  const shouldRun = active && inView && docVisible && !reducedMotion
  const shouldPlay = shouldRun && !userPaused

  const loadScene = useCallback(() => {
    const el = stageRef.current
    if (!el || !shouldRun || loadingRef.current || sceneRef.current) return
    loadingRef.current = true
    const req = ++genRef.current
    void import("@/components/home/connect-machine-motion")
      .then((mod) => {
        if (req !== genRef.current || !stageRef.current) return
        const timeline = mod.createConnectMachineScene(el, () => setEngine("ended"))
        sceneRef.current = { timeline, clear: () => mod.clearConnectMachineInlineStyles(el) }
        if (!shouldPlayRef.current) timeline.progress(0.001, false)
        setEngine("loaded")
      })
      .catch(() => { if (req === genRef.current) setEngine("failed") })
      .finally(() => { loadingRef.current = false })
  }, [shouldRun, stageRef])

  useEffect(() => {
    shouldPlayRef.current = shouldPlay
    const scene = sceneRef.current
    if (reducedMotion) {
      genRef.current += 1
      if (scene) { scene.timeline.kill(); scene.clear(); sceneRef.current = null }
      return
    }
    if (!scene) { if (shouldRun && engine === "idle") loadScene(); return }
    if (engine === "ended") return
    if (shouldPlay) scene.timeline.play()
    else scene.timeline.pause()
  }, [engine, loadScene, reducedMotion, shouldPlay, shouldRun])

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onVis = () => setDocVisible(!document.hidden)
    document.addEventListener("visibilitychange", onVis)
    const io = typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(([e]) => setInView(Boolean(e?.isIntersecting && e.intersectionRatio >= 0.25)), { threshold: [0, 0.25] })
      : null
    io?.observe(el)
    return () => {
      genRef.current += 1; io?.disconnect(); document.removeEventListener("visibilitychange", onVis)
      sceneRef.current?.timeline.kill(); sceneRef.current = null
    }
  }, [stageRef])

  const status: ConnectReplayStatus = reducedMotion || engine === "idle" ? "static" : engine === "loaded" ? (shouldPlay ? "playing" : "paused") : engine

  function play(restart = false) {
    const timeline = sceneRef.current?.timeline
    if (!timeline || !shouldRun) return
    setUserPaused(false)
    if (restart || engine === "ended") { setEngine("loaded"); timeline.restart() }
    else timeline.play()
  }

  return {
    status,
    play,
    pause: () => { setUserPaused(true); sceneRef.current?.timeline.pause() },
    retry: () => { setEngine("idle"); loadScene() },
  }
}
