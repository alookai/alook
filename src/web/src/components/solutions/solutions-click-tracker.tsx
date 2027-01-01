"use client"

import type { MouseEvent, ReactNode } from "react"
import { trackLandingCtaClicked, trackSolutionCardClicked } from "@/lib/analytics"

type ClickNavModifiers = Pick<MouseEvent, "defaultPrevented" | "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">

function isSameTabPrimaryClick(anchor: Element, mod?: Partial<ClickNavModifiers>): boolean {
  if (
    mod?.defaultPrevented || (mod?.button !== undefined && mod.button !== 0)
    || mod?.metaKey || mod?.ctrlKey || mod?.shiftKey || mod?.altKey || anchor.hasAttribute("download")
  ) return false
  const target = anchor.getAttribute("target")
  return !target || target.toLowerCase() === "_self"
}

export function dispatchSolutionsClick(
  isTrusted: boolean,
  anchor: Element | null,
  mod?: Partial<ClickNavModifiers>,
): boolean {
  if (!isTrusted || !anchor) return false
  const slug = anchor.getAttribute("data-solution-slug")
  if (slug) {
    trackSolutionCardClicked(slug)
    return true
  }
  const ctaName = anchor.getAttribute("data-solutions-cta")
  if (!ctaName) return false
  const href = isSameTabPrimaryClick(anchor, mod) ? anchor.getAttribute("href") ?? undefined : undefined
  trackLandingCtaClicked({ cta_name: ctaName }, href)
  return true
}

export function SolutionsClickTracker({ children }: { children: ReactNode }) {
  return (
    <div
      style={{ display: "contents" }}
      onClickCapture={(event) => {
        const anchor = event.target instanceof Element ? event.target.closest("a") : null
        dispatchSolutionsClick(event.isTrusted, anchor, event)
      }}
    >
      {children}
    </div>
  )
}
