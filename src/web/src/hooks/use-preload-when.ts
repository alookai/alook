import { useEffect } from "react"

export function usePreloadWhen(active: boolean, preload: () => Promise<unknown>): void {
  useEffect(() => {
    if (active) void preload().catch(() => undefined)
  }, [active, preload])
}
