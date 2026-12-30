import { useEffect, type RefObject } from "react"

export function usePreloadWhen(
  active: boolean,
  preload: () => Promise<unknown>,
  elementRef?: RefObject<Element | null>,
  skipInsideSelector?: string,
): void {
  useEffect(() => {
    if (!active) return
    if (skipInsideSelector && elementRef?.current?.closest(skipInsideSelector)) return
    void preload().catch(() => undefined)
  }, [active, preload, elementRef, skipInsideSelector])
}
