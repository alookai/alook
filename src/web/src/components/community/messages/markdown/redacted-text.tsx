"use client"

import { useCallback, useState, type MouseEvent, type ReactNode } from "react"
import { REDACTED } from "@alook/shared/redaction"
import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import {
  markHoverTooltipClosed,
  useDismissTooltipOnOutsideInteraction,
  useHoverTooltipDelay,
} from "@/hooks/use-hover-tooltip-delay"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"

export { REDACTED } from "@alook/shared/redaction"

const PRIVACY_FILTERS_PATH = "/c/me/privacy"

const REDACTED_CATEGORY_LABELS: Record<string, string> = {
  EMAIL: "Email",
  PHONE: "Phone",
  API_KEY: "API key",
  ENV_KEY: "Env key",
  TOKEN: "Token",
  SECRET: "Secret",
  ID_CARD: "ID number",
  BANK_CARD: "Bank card",
  IP: "IP address",
  PASSWORD: "Password",
  PRIVATE_KEY: "Private key",
}

function formatRedactedCategory(raw: string): string | null {
  const match = /^\[REDACTED_([A-Z0-9_]+)\]$/u.exec(raw.trim())
  if (!match) return null
  const key = match[1]!
  if (REDACTED_CATEGORY_LABELS[key]) return REDACTED_CATEGORY_LABELS[key]
  return key
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ")
}

function extractRawToken(children: ReactNode): string {
  if (typeof children === "string") return children
  if (Array.isArray(children)) return children.map((part) => (typeof part === "string" ? part : "")).join("")
  return ""
}

export function RedactedBadge({ children }: { children?: ReactNode }) {
  const shareMode = useIsShareImage()
  const canHover = useHoverCapable()
  const registry = useOptionalCommunityDbRegistry()
  const { schedule, cancel } = useHoverTooltipDelay()
  const [anchorEl, setAnchorEl] = useState<HTMLSpanElement | null>(null)
  const [tooltipOpen, setTooltipOpen] = useState(false)

  const navigateToPrivacy = useCallback(() => {
    registry?.runtime.ui.get().uiHandlers.navigatePath?.(PRIVACY_FILTERS_PATH)
  }, [registry])

  const isOnPrivacyPage = typeof window !== "undefined" && window.location.pathname === PRIVACY_FILTERS_PATH
  const canNavigate = !shareMode && Boolean(registry) && !isOnPrivacyPage
  const category = formatRedactedCategory(extractRawToken(children))

  const closeTooltip = useCallback(() => {
    cancel()
    setTooltipOpen((prev) => {
      if (prev) markHoverTooltipClosed()
      return false
    })
  }, [cancel])

  useDismissTooltipOnOutsideInteraction(tooltipOpen, anchorEl, closeTooltip)

  const handleClick = useCallback((event: MouseEvent<HTMLSpanElement>) => {
    if (shareMode) return
    // Never hijack clicks inside links or unrevealed spoiler buttons.
    if (event.currentTarget.closest("a, button")) return
    if (typeof window !== "undefined" && window.getSelection()?.toString()) return

    if (!canHover) {
      if (tooltipOpen && canNavigate) {
        event.stopPropagation()
        closeTooltip()
        navigateToPrivacy()
        return
      }
      event.stopPropagation()
      cancel()
      setTooltipOpen((prev) => !prev)
      return
    }

    if (!canNavigate) return
    event.stopPropagation()
    closeTooltip()
    navigateToPrivacy()
  }, [canHover, canNavigate, cancel, closeTooltip, navigateToPrivacy, shareMode, tooltipOpen])

  const heading = category ? `Hidden by Privacy Filters · ${category}` : "Hidden by Privacy Filters"
  const subtext = canNavigate
    ? (canHover ? "Filtered locally before sending. Click to open Privacy Filters." : "Filtered locally before sending. Tap again to open Privacy Filters.")
    : "Filtered locally before sending."

  return (
    <>
      <span
        ref={setAnchorEl}
        data-redacted
        role="img"
        aria-label="redacted"
        onPointerEnter={shareMode ? undefined : (event) => {
          if (event.pointerType === "touch") return
          schedule(() => setTooltipOpen(true))
        }}
        onPointerLeave={shareMode ? undefined : closeTooltip}
        onClick={shareMode ? undefined : handleClick}
        className={[
          "inline-block whitespace-nowrap rounded-sm bg-muted px-1 align-baseline font-sans text-xs font-medium leading-normal text-muted-foreground after:content-['redacted']",
          canNavigate ? "cursor-pointer transition-colors hover:bg-muted-foreground/20 hover:text-foreground" : "",
        ].filter(Boolean).join(" ")}
      >
        <span aria-hidden className="sr-only">{children}</span>
      </span>
      {!shareMode && tooltipOpen && anchorEl && (
        <Tooltip open>
          <TooltipContent
            anchor={anchorEl}
            side="top"
            sideOffset={6}
            data-touch-allowed="true"
            className="flex-col items-start gap-0.5 text-left leading-snug"
          >
            <span className="font-medium">{heading}</span>
            <span className="opacity-80">{subtext}</span>
          </TooltipContent>
        </Tooltip>
      )}
    </>
  )
}

export function parts(text: string): string[] {
  return text.split(new RegExp(`(${REDACTED.source})`, "g"))
}

export function RedactedText({ text }: { text: string }) {
  return <>{parts(text).map((value, index) => index % 2 ? <RedactedBadge key={index}>{value}</RedactedBadge> : value)}</>
}
