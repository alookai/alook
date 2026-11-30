"use client"

import { useEffect, useState, type RefObject } from "react"
import { isDarkShareTheme } from "@/lib/community/share-sticker-frame"

export type ShareStickerFrameSize = Readonly<{
  width: number
  height: number
  dark: boolean
}>

const DEFAULT_SHARE_STICKER_FRAME_SIZE: ShareStickerFrameSize = {
  width: 640,
  height: 220,
  dark: false,
}

export function useShareStickerFrameSize(
  targetRef: RefObject<HTMLDivElement | null>,
): ShareStickerFrameSize {
  const [size, setSize] = useState<ShareStickerFrameSize>(DEFAULT_SHARE_STICKER_FRAME_SIZE)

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

  return size
}
