import { useRef, useState } from "react"
import { useCommunityViewSource } from "./use-community-view-source"

export function useCopyFeedback(sourceKey: string) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const source = useCommunityViewSource(sourceKey)

  async function runCopy(performCopy: () => Promise<boolean | void>): Promise<void> {
    const original = source.capture()
    original()
    try {
      const ok = await performCopy()
      original()
      setCopyState(ok === false ? "failed" : "copied")
      if (ok === false) return
    } catch {
      try {
        original()
      } catch {
        return
      }
      setCopyState("failed")
    }
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      try {
        original()
        setCopyState("idle")
      } catch {}
    }, 2_000)
  }

  return { copyState, runCopy }
}
