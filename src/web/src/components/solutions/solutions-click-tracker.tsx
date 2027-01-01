"use client"

import type { MouseEvent, ReactNode } from "react"
import { trackLandingCtaClicked, trackSolutionCardClicked } from "@/lib/analytics"

export function dispatchSolutionsClick(isTrusted: boolean, anchor: Element | null): boolean {
  if (!isTrusted || !anchor) return false

  const slug = anchor.getAttribute("data-solution-slug")
  if (slug) {
    trackSolutionCardClicked(slug)
    return true
  }

  const ctaName = anchor.getAttribute("data-solutions-cta")
  if (ctaName) {
    trackLandingCtaClicked({ cta_name: ctaName }, anchor.getAttribute("href") ?? undefined)
    return true
  }

  return false
}

export function SolutionsClickTracker({ children }: { children: ReactNode }) {
  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target
    const anchor = target instanceof Element ? target.closest("a") : null
    dispatchSolutionsClick(event.isTrusted, anchor)
  }

  return (
    <div style={{ display: "contents" }} onClickCapture={handleClickCapture}>
      {children}
    </div>
  )
}
