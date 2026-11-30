"use client"

import { useEffect, useState, type RefObject } from "react"
import { computeStickerFrameGeometry, isDarkShareTheme } from "@/lib/community/share-sticker-frame"

type FrameSize = Readonly<{
  width: number
  height: number
  dark: boolean
}>

export function ShareStickerFrame({ targetRef }: { targetRef: RefObject<HTMLDivElement | null> }) {
  const [size, setSize] = useState<FrameSize>({ width: 640, height: 220, dark: false })

  useEffect(() => {
    const node = targetRef.current
    if (!node) return
    const measure = () => {
      const width = Math.max(80, Math.ceil(node.offsetWidth || node.getBoundingClientRect().width))
      const height = Math.max(60, Math.ceil(Math.max(node.offsetHeight, node.scrollHeight)))
      const dark = isDarkShareTheme(node)
      setSize((prev) => (
        prev.width === width && prev.height === height && prev.dark === dark
          ? prev
          : { width, height, dark }
      ))
    }
    const raf = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(measure)
      : null
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null
    observer?.observe(node)
    window.addEventListener("resize", measure)
    return () => {
      if (raf !== null) cancelAnimationFrame(raf)
      observer?.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [targetRef])

  const geometry = computeStickerFrameGeometry(size.width, size.height, size.dark)
  return (
    <svg
      data-share-sticker-frame=""
      aria-hidden="true"
      width={geometry.width}
      height={geometry.height}
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      preserveAspectRatio="none"
      className="pointer-events-none absolute inset-0 z-0 size-full overflow-visible"
    >
      <defs>
        <linearGradient id={geometry.gradId} x1="0%" y1="0%" x2="100%" y2="62%">
          <stop offset="26%" stopColor={geometry.sheenEdge} />
          <stop offset="39%" stopColor={geometry.sheenPeak} />
          <stop offset="50%" stopColor={geometry.sheenMid} />
          <stop offset="60%" stopColor={geometry.sheenEdge} />
        </linearGradient>
      </defs>
      <path
        d={geometry.outerPath}
        transform="translate(0 1.75)"
        fill={geometry.shadowFill}
        stroke={geometry.shadowHalo}
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <path
        d={geometry.outerPath}
        fill={geometry.rimFill}
        stroke={geometry.rimStroke}
        strokeWidth="0.8"
        strokeLinejoin="round"
      />
      <path d={geometry.innerPath} fill={geometry.faceFill} />
      <path d={geometry.innerPath} fill={`url(#${geometry.gradId})`} />
    </svg>
  )
}
