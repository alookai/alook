"use client"

import { useCallback, useEffect, useRef, type PointerEvent } from "react"

type Pose = [rx: number, ry: number, tx: number, ty: number, sx: number, sy: number, op: number]
type DragState = { pointerId: number; startX: number; startY: number; dx: number; dy: number; moved: boolean }

const REST_RX = 2
const REST_RY = -3.5
const SWIPE_THRESHOLD_PX = 48
const restPose = (): Pose => [REST_RX, REST_RY, 0, 0, 0, 0, 0.24]
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches

export function useBotRolesStageMotion({
  open,
  activeIndex,
  onStep,
}: {
  open: boolean
  activeIndex: number
  onStep: (dir: 1 | -1) => void
}) {
  const stageRef = useRef<HTMLDivElement>(null)
  const sheenRef = useRef<HTMLDivElement>(null)
  const slotRefs = useRef<Array<HTMLButtonElement | null>>([])
  const st = useRef({
    activeIndex,
    rect: null as DOMRect | null,
    pose: restPose(),
    target: restPose(),
    raf: null as number | null,
    lastFrame: null as number | null,
    drag: null as DragState | null,
    suppressClick: false,
    suppressTimer: null as number | null,
  })

  const commitPose = useCallback(() => {
    const [rx, ry, tx, ty, sx, sy, op] = st.current.pose
    const slot = slotRefs.current[st.current.activeIndex]
    if (slot) {
      slot.style.transform =
        `translate3d(${clamp(tx, -96, 96).toFixed(2)}px, ${clamp(ty, -20, 20).toFixed(2)}px, 24px)` +
        ` rotateY(${clamp(ry, -18, 18).toFixed(2)}deg) rotateX(${clamp(rx, -14, 14).toFixed(2)}deg) scale(1)`
    }
    const sheen = sheenRef.current
    if (sheen) {
      sheen.style.transform = `translate3d(${clamp(sx, -24, 24).toFixed(2)}%, ${clamp(sy, -16, 16).toFixed(2)}%, 0)`
      sheen.style.opacity = clamp(op, 0, 0.5).toFixed(3)
    }
  }, [])

  const resetMotion = useCallback(() => {
    const s = st.current
    if (s.raf !== null) window.cancelAnimationFrame(s.raf)
    if (s.suppressTimer !== null) window.clearTimeout(s.suppressTimer)
    s.raf = s.lastFrame = s.drag = s.rect = s.suppressTimer = null
    s.suppressClick = false
    s.pose = restPose()
    s.target = restPose()
    stageRef.current?.removeAttribute("data-spring-live")
    slotRefs.current.forEach((slot) => {
      if (slot?.style.transform) slot.style.transform = ""
    })
    if (sheenRef.current) {
      sheenRef.current.style.transform = ""
      sheenRef.current.style.opacity = ""
    }
  }, [])

  useEffect(() => {
    st.current.activeIndex = activeIndex
    slotRefs.current.forEach((slot, i) => {
      if (slot && i !== activeIndex && slot.style.transform) slot.style.transform = ""
    })
  }, [activeIndex])

  useEffect(() => {
    if (!open) resetMotion()
    return resetMotion
  }, [open, resetMotion])

  const stepSpring = useCallback(function tick(ts: number) {
    const s = st.current
    const elapsed = s.lastFrame === null ? 1000 / 60 : clamp(ts - s.lastFrame, 0, 32)
    s.lastFrame = ts
    const blend = 1 - Math.exp(-elapsed / 100)
    let moving = false
    for (let i = 0; i < s.pose.length; i++) {
      s.pose[i] = s.pose[i]! + (s.target[i]! - s.pose[i]!) * blend
      if (Math.abs(s.target[i]! - s.pose[i]!) < 0.01) s.pose[i] = s.target[i]!
      else moving = true
    }
    commitPose()
    if (moving) {
      s.raf = window.requestAnimationFrame(tick)
      return
    }
    s.raf = s.lastFrame = null
    if (s.drag !== null) return
    stageRef.current?.removeAttribute("data-spring-live")
    const slot = slotRefs.current[s.activeIndex]
    if (slot && s.target[2] === 0 && s.target[3] === 0 && s.target[0] === REST_RX && s.target[1] === REST_RY) {
      slot.style.transform = ""
    }
  }, [commitPose])

  const setTarget = useCallback(
    (next: Pose) => {
      st.current.target = next
      if (prefersReducedMotion()) return
      stageRef.current?.setAttribute("data-spring-live", "true")
      if (st.current.raf === null) st.current.raf = window.requestAnimationFrame(stepSpring)
    },
    [stepSpring],
  )

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest("[data-role-nav-arrow]") || st.current.drag) return
    const slot = target?.closest<HTMLElement>("[data-offset]")
    if (slot && slot.getAttribute("data-offset") !== "0") return
    st.current.drag = {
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
    const drag = st.current.drag
    if (drag && drag.pointerId === event.pointerId) {
      drag.dx = event.clientX - drag.startX
      drag.dy = event.clientY - drag.startY
      if (Math.hypot(drag.dx, drag.dy) > 8) drag.moved = true
      if (prefersReducedMotion()) return
      const nx = clamp(drag.dx / 120, -1, 1)
      const ny = clamp(drag.dy / 140, -1, 1)
      setTarget([
        REST_RX - ny * 10,
        REST_RY + nx * 14,
        clamp(drag.dx * 0.72, -88, 88),
        clamp(drag.dy * 0.28, -16, 16),
        -nx * 22,
        -ny * 14,
        0.42,
      ])
      return
    }
    if (event.pointerType !== "mouse" || prefersReducedMotion()) return
    const rect = st.current.rect ?? stageRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return
    st.current.rect = rect
    const nx = clamp((event.clientX - (rect.left + rect.width / 2)) / (rect.width / 2), -1, 1)
    const ny = clamp((event.clientY - (rect.top + rect.height / 2)) / (rect.height / 2), -1, 1)
    setTarget([REST_RX - ny * 7, REST_RY + nx * 9, nx * 6, ny * 4, -nx * 18, -ny * 12, 0.38])
  }

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const s = st.current
    const drag = s.drag
    if (!drag || drag.pointerId !== event.pointerId) return
    s.drag = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const swipe = Math.abs(drag.dx) >= SWIPE_THRESHOLD_PX && Math.abs(drag.dx) > Math.abs(drag.dy) * 1.15
    if (swipe || drag.moved) {
      s.suppressClick = true
      if (s.suppressTimer !== null) window.clearTimeout(s.suppressTimer)
      s.suppressTimer = window.setTimeout(() => {
        s.suppressClick = false
        s.suppressTimer = null
      }, 0)
      if (swipe) onStep(drag.dx < 0 ? 1 : -1)
    }
    setTarget(restPose())
  }

  const onPointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse" || st.current.drag !== null) return
    st.current.rect = null
    setTarget(restPose())
  }

  const setStageRef = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node
    if (!node) st.current.rect = null
  }, [])
  const setSheenRef = useCallback((node: HTMLDivElement | null) => { sheenRef.current = node }, [])
  const registerSlotRef = useCallback(
    (index: number) => (node: HTMLButtonElement | null) => { slotRefs.current[index] = node },
    [],
  )
  const consumeSuppressedClick = useCallback(() => {
    if (!st.current.suppressClick) return false
    st.current.suppressClick = false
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
