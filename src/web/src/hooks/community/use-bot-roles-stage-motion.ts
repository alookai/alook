"use client"

import { useCallback, useEffect, useRef, type PointerEvent } from "react"

type PermissionCapableEvent = {
  requestPermission?: () => Promise<"granted" | "denied" | "default">
}

type StagePose = {
  rx: number
  ry: number
  tx: number
  ty: number
  sheenX: number
  sheenY: number
  sheenOpacity: number
}

const REST_RX = 2
const REST_RY = -3.5
const SWIPE_THRESHOLD_PX = 48
const POSE_KEYS = ["rx", "ry", "tx", "ty", "sheenX", "sheenY", "sheenOpacity"] as const

const restPose = (): StagePose => ({
  rx: REST_RX,
  ry: REST_RY,
  tx: 0,
  ty: 0,
  sheenX: 0,
  sheenY: 0,
  sheenOpacity: 0.24,
})

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches

function buildTiltPose(
  nx: number,
  ny: number,
  scales: readonly [number, number, number, number, number, number],
  sheenOpacity: number,
): StagePose {
  const [ryScale, rxScale, txScale, tyScale, sxScale, syScale] = scales
  return {
    ry: REST_RY + nx * ryScale,
    rx: REST_RX - ny * rxScale,
    tx: nx * txScale,
    ty: ny * tyScale,
    sheenX: -nx * sxScale,
    sheenY: -ny * syScale,
    sheenOpacity,
  }
}

export function useBotRolesStageMotion({
  open,
  isMobile,
  activeIndex,
  onStep,
}: {
  open: boolean
  isMobile: boolean
  activeIndex: number
  onStep: (dir: 1 | -1) => void
}) {
  const stageRef = useRef<HTMLDivElement>(null)
  const slotRefs = useRef<Array<HTMLButtonElement | null>>([])
  const sheenRef = useRef<HTMLDivElement>(null)
  const activeIndexRef = useRef(activeIndex)
  const stageRectRef = useRef<DOMRect | null>(null)
  const poseRef = useRef<StagePose>(restPose())
  const targetRef = useRef<StagePose>(restPose())
  const rafRef = useRef<number | null>(null)
  const lastFrameRef = useRef<number | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    dx: number
    dy: number
    moved: boolean
  } | null>(null)
  const suppressClickRef = useRef(false)
  const sensorRef = useRef<{ resetBaseline: () => void; unlockOnGesture: () => void } | null>(null)

  const commitPose = useCallback(() => {
    const p = poseRef.current
    const activeSlot = slotRefs.current[activeIndexRef.current]
    if (activeSlot) {
      const tx = clamp(p.tx, -96, 96).toFixed(2)
      const ty = clamp(p.ty, -20, 20).toFixed(2)
      const ry = clamp(p.ry, -18, 18).toFixed(2)
      const rx = clamp(p.rx, -14, 14).toFixed(2)
      activeSlot.style.transform =
        `translate3d(${tx}px, ${ty}px, 24px) rotateY(${ry}deg) rotateX(${rx}deg) scale(1)`
    }
    const sheen = sheenRef.current
    if (sheen) {
      const sx = clamp(p.sheenX, -24, 24).toFixed(2)
      const sy = clamp(p.sheenY, -16, 16).toFixed(2)
      sheen.style.transform = `translate3d(${sx}%, ${sy}%, 0)`
      sheen.style.opacity = clamp(p.sheenOpacity, 0, 0.5).toFixed(3)
    }
  }, [])

  useEffect(() => {
    activeIndexRef.current = activeIndex
    slotRefs.current.forEach((slot, index) => {
      if (slot && index !== activeIndex && slot.style.transform) slot.style.transform = ""
    })
  }, [activeIndex])

  const stepSpring = useCallback(function tick(timestamp: number) {
    const p = poseRef.current
    const target = targetRef.current
    const elapsed =
      lastFrameRef.current === null ? 1000 / 60 : clamp(timestamp - lastFrameRef.current, 0, 32)
    lastFrameRef.current = timestamp
    const blend = 1 - Math.exp(-elapsed / 100)
    let moving = false
    for (const key of POSE_KEYS) {
      p[key] += (target[key] - p[key]) * blend
      if (Math.abs(target[key] - p[key]) < 0.01) p[key] = target[key]
      else moving = true
    }
    commitPose()
    if (moving) {
      rafRef.current = window.requestAnimationFrame(tick)
      return
    }
    rafRef.current = null
    lastFrameRef.current = null
    if (dragRef.current !== null) return
    stageRef.current?.removeAttribute("data-spring-live")
    const activeSlot = slotRefs.current[activeIndexRef.current]
    if (
      activeSlot &&
      target.tx === 0 &&
      target.ty === 0 &&
      target.rx === REST_RX &&
      target.ry === REST_RY
    ) {
      activeSlot.style.transform = ""
    }
  }, [commitPose])

  const setTarget = useCallback(
    (next: StagePose) => {
      targetRef.current = next
      if (prefersReducedMotion()) return
      stageRef.current?.setAttribute("data-spring-live", "true")
      if (rafRef.current === null) rafRef.current = window.requestAnimationFrame(stepSpring)
    },
    [stepSpring],
  )

  useEffect(() => {
    if (!open || !isMobile || typeof window === "undefined" || prefersReducedMotion()) {
      sensorRef.current = null
      return
    }
    let active = true
    let attached = false
    let permissionAttempted = false
    let base: [number, number] | null = null
    let last: [number, number] | null = null

    const onOrientation = (event: DeviceOrientationEvent) => {
      if (typeof event.beta !== "number" || typeof event.gamma !== "number") return
      if (!Number.isFinite(event.beta) || !Number.isFinite(event.gamma) || dragRef.current) return
      base ??= [event.beta, event.gamma]
      if (last && Math.abs(event.beta - last[0]) < 0.5 && Math.abs(event.gamma - last[1]) < 0.5) {
        return
      }
      last = [event.beta, event.gamma]
      const nx = clamp(event.gamma - base[1], -30, 30) / 30
      const ny = clamp(event.beta - base[0], -25, 25) / 25
      setTarget(buildTiltPose(nx, ny, [11, 9, 10, 7, 16, 10], 0.34))
    }

    const attach = () => {
      if (!active || attached) return
      attached = true
      window.addEventListener("deviceorientation", onOrientation)
    }

    attach()
    sensorRef.current = {
      resetBaseline: () => {
        base = null
        last = null
      },
      unlockOnGesture: () => {
        if (!active || permissionAttempted) return
        const ctor = (window as Window & { DeviceOrientationEvent?: PermissionCapableEvent })
          .DeviceOrientationEvent
        if (typeof ctor?.requestPermission !== "function") return
        permissionAttempted = true
        void ctor
          .requestPermission()
          .catch(() => null)
          .then((result) => {
            permissionAttempted = result === "denied" || result === "granted"
            if (!active || result !== "granted") return
            if (attached) {
              window.removeEventListener("deviceorientation", onOrientation)
              attached = false
            }
            attach()
          })
      },
    }

    return () => {
      active = false
      sensorRef.current = null
      if (attached) window.removeEventListener("deviceorientation", onOrientation)
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
      lastFrameRef.current = null
      dragRef.current = null
    }
  }, [isMobile, open, setTarget])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest("[data-role-nav-arrow]") || dragRef.current || prefersReducedMotion()) {
      return
    }
    const slot = target?.closest<HTMLElement>("[data-offset]")
    if (slot && slot.getAttribute("data-offset") !== "0") return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dx: 0,
      dy: 0,
      moved: false,
    }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (prefersReducedMotion()) return
    const drag = dragRef.current
    if (drag && drag.pointerId === event.pointerId) {
      drag.dx = event.clientX - drag.startX
      drag.dy = event.clientY - drag.startY
      if (Math.hypot(drag.dx, drag.dy) > 8) drag.moved = true
      const nx = clamp(drag.dx / 120, -1, 1)
      const ny = clamp(drag.dy / 140, -1, 1)
      setTarget({
        ...buildTiltPose(nx, ny, [14, 10, 88, 16, 22, 14], 0.42),
        tx: clamp(drag.dx * 0.72, -88, 88),
        ty: clamp(drag.dy * 0.28, -16, 16),
      })
      return
    }
    if (event.pointerType !== "mouse") return
    const rect = stageRectRef.current ?? stageRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return
    stageRectRef.current = rect
    const nx = clamp((event.clientX - (rect.left + rect.width / 2)) / (rect.width / 2), -1, 1)
    const ny = clamp((event.clientY - (rect.top + rect.height / 2)) / (rect.height / 2), -1, 1)
    setTarget(buildTiltPose(nx, ny, [9, 7, 6, 4, 18, 12], 0.38))
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    sensorRef.current?.resetBaseline()
    if (event.type === "pointerup") sensorRef.current?.unlockOnGesture()
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const horizontalSwipe =
      Math.abs(drag.dx) >= SWIPE_THRESHOLD_PX && Math.abs(drag.dx) > Math.abs(drag.dy) * 1.15
    if (horizontalSwipe || drag.moved) {
      suppressClickRef.current = true
      window.setTimeout(() => {
        suppressClickRef.current = false
      }, 0)
      if (horizontalSwipe) onStep(drag.dx < 0 ? 1 : -1)
    }
    setTarget(restPose())
  }

  const onPointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || dragRef.current !== null) return
    stageRectRef.current = null
    setTarget(restPose())
  }

  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node
    if (!node) stageRectRef.current = null
  }, [])
  const setSheenRef = useCallback((node: HTMLDivElement | null) => {
    sheenRef.current = node
  }, [])
  const registerSlotRef = useCallback(
    (index: number) => (node: HTMLButtonElement | null) => {
      slotRefs.current[index] = node
    },
    [],
  )
  const consumeSuppressedClick = useCallback(() => {
    if (!suppressClickRef.current) return false
    suppressClickRef.current = false
    return true
  }, [])

  return {
    setStageRef,
    setSheenRef,
    registerSlotRef,
    consumeSuppressedClick,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: onPointerEnd,
      onPointerCancel: onPointerEnd,
      onLostPointerCapture: onPointerEnd,
      onPointerLeave,
    },
  }
}
