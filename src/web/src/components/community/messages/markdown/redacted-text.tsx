"use client"

import { createContext, useCallback, useContext, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react"
import { REDACTED } from "@alook/shared/redaction"
import { ArrowUpRight } from "@/components/icons/lucide"
import { Tooltip, TooltipContent } from "@/components/ui/tooltip"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import {
  markHoverTooltipClosed,
  useDismissTooltipOnOutsideInteraction,
  useHoverTooltipDelay,
} from "@/hooks/use-hover-tooltip-delay"
import { useCanonicalCommunityIdentity, useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { isViewerOwnedBotProfile } from "@/lib/community/social/bot-ownership"

export { REDACTED } from "@alook/shared/redaction"

const INTERACTIVE_HOVER_CLOSE_DELAY_MS = 150

const RedactedAuthorContext = createContext<string | undefined>(undefined)

export function RedactedAuthorProvider({
  authorId,
  children,
}: {
  authorId?: string
  children: ReactNode
}) {
  return (
    <RedactedAuthorContext.Provider value={authorId}>
      {children}
    </RedactedAuthorContext.Provider>
  )
}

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

export function RedactedBadge({ children, authorId }: { children?: ReactNode; authorId?: string }) {
  const shareMode = useIsShareImage()
  const canHover = useHoverCapable()
  const registry = useOptionalCommunityDbRegistry()
  const contextAuthorId = useContext(RedactedAuthorContext)
  const resolvedAuthorId = authorId ?? contextAuthorId
  const authorProfile = useCanonicalCommunityIdentity(resolvedAuthorId)
  const { schedule, scheduleAfter, cancel } = useHoverTooltipDelay()
  const [anchorEl, setAnchorEl] = useState<HTMLSpanElement | null>(null)
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null)
  const [insideInteractive, setInsideInteractive] = useState(false)
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const [pinnedOpen, setPinnedOpen] = useState(false)
  const focusTurnOffOnOpenRef = useRef(false)

  const handleAnchorRef = useCallback((el: HTMLSpanElement | null) => {
    setAnchorEl(el)
    setInsideInteractive(Boolean(el?.closest("a, button")))
  }, [])

  const ownedBotId =
    resolvedAuthorId && isViewerOwnedBotProfile(authorProfile, registry?.accountId)
      ? resolvedAuthorId
      : null

  const canTurnOff = !shareMode && Boolean(registry) && Boolean(ownedBotId)
  const privacyTargetHref = canTurnOff && ownedBotId ? privacyHref(ownedBotId) : null
  const keyboardInteractive = canTurnOff && !insideInteractive
  const category = formatRedactedCategory(extractRawToken(children))

  const closeTooltip = useCallback(() => {
    cancel()
    focusTurnOffOnOpenRef.current = false
    setPinnedOpen(false)
    setTooltipOpen((prev) => {
      if (prev) markHoverTooltipClosed()
      return false
    })
  }, [cancel])

  const scheduleClose = useCallback(() => {
    cancel()
    if (pinnedOpen) return
    if (!canTurnOff) {
      closeTooltip()
      return
    }
    scheduleAfter(closeTooltip, INTERACTIVE_HOVER_CLOSE_DELAY_MS)
  }, [canTurnOff, cancel, closeTooltip, pinnedOpen, scheduleAfter])

  const handleTurnOffLinkRef = useCallback((el: HTMLAnchorElement | null) => {
    if (el && focusTurnOffOnOpenRef.current) {
      focusTurnOffOnOpenRef.current = false
      el.focus()
    }
  }, [])

  useDismissTooltipOnOutsideInteraction(tooltipOpen, anchorEl, closeTooltip, contentEl)

  const handleClick = useCallback((event: MouseEvent<HTMLSpanElement>) => {
    if (shareMode) return
    // Never hijack clicks inside links or unrevealed spoiler buttons.
    if (event.currentTarget.closest("a, button")) return
    if (typeof window !== "undefined" && window.getSelection()?.toString()) return

    event.stopPropagation()
    cancel()
    if (tooltipOpen && (pinnedOpen || !canHover)) {
      closeTooltip()
      return
    }
    setPinnedOpen(true)
    setTooltipOpen(true)
  }, [canHover, cancel, closeTooltip, pinnedOpen, shareMode, tooltipOpen])

  const handleChipKeyDown = useCallback((event: KeyboardEvent<HTMLSpanElement>) => {
    if (!keyboardInteractive) return
    if (event.key === "Escape") {
      if (tooltipOpen) {
        event.preventDefault()
        event.stopPropagation()
        closeTooltip()
      }
      return
    }
    if (event.key !== "Enter" && event.key !== " ") return
    event.preventDefault()
    event.stopPropagation()
    cancel()
    if (tooltipOpen) {
      closeTooltip()
      return
    }
    focusTurnOffOnOpenRef.current = true
    setPinnedOpen(true)
    setTooltipOpen(true)
  }, [cancel, closeTooltip, keyboardInteractive, tooltipOpen])

  const handleTurnOffKeyDown = useCallback((event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key !== "Escape") return
    event.preventDefault()
    event.stopPropagation()
    closeTooltip()
    anchorEl?.focus()
  }, [anchorEl, closeTooltip])

  const handleTurnOffBlur = useCallback((event: FocusEvent<HTMLAnchorElement>) => {
    const next = event.relatedTarget
    if (next instanceof Node && (contentEl?.contains(next) || anchorEl?.contains(next))) return
    closeTooltip()
  }, [anchorEl, closeTooltip, contentEl])

  const handleTurnOffClick = useCallback((event: MouseEvent<HTMLAnchorElement>) => {
    if (!privacyTargetHref) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      closeTooltip()
      return
    }
    const navigatePath = registry?.runtime.ui.get().uiHandlers.navigatePath
    if (!navigatePath) {
      closeTooltip()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    closeTooltip()
    navigatePath(privacyTargetHref)
  }, [closeTooltip, privacyTargetHref, registry])

  const heading = category ? `Hidden by Privacy Filters · ${category}` : "Hidden by Privacy Filters"

  return (
    <>
      <span
        ref={handleAnchorRef}
        data-redacted
        role={keyboardInteractive ? "button" : "img"}
        aria-label="redacted"
        tabIndex={keyboardInteractive ? 0 : undefined}
        aria-expanded={keyboardInteractive ? tooltipOpen : undefined}
        onPointerEnter={shareMode ? undefined : (event) => {
          if (event.pointerType === "touch") return
          schedule(() => setTooltipOpen(true))
        }}
        onPointerLeave={shareMode ? undefined : (event) => {
          if (event.pointerType === "touch") return
          scheduleClose()
        }}
        onClick={shareMode ? undefined : handleClick}
        onKeyDown={keyboardInteractive ? handleChipKeyDown : undefined}
        className={[
          "inline-block whitespace-nowrap rounded-sm bg-muted px-1 align-baseline font-sans text-xs font-medium leading-normal text-muted-foreground after:content-['redacted']",
          canTurnOff
            ? "cursor-pointer transition-colors hover:bg-muted-foreground/20 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
            : !shareMode
              ? "cursor-help"
              : "",
        ].filter(Boolean).join(" ")}
      >
        <span aria-hidden className="sr-only">{children}</span>
      </span>
      {!shareMode && tooltipOpen && anchorEl && (
        <Tooltip open>
          <TooltipContent
            ref={setContentEl}
            anchor={anchorEl}
            side="top"
            sideOffset={6}
            data-touch-allowed="true"
            onPointerEnter={canTurnOff ? (event) => {
              if (event.pointerType === "touch") return
              cancel()
            } : undefined}
            onPointerLeave={canTurnOff ? (event) => {
              if (event.pointerType === "touch") return
              scheduleClose()
            } : undefined}
            className={[
              "flex-col items-start gap-0.5 text-left leading-snug",
              canTurnOff ? "pointer-events-auto" : "",
            ].filter(Boolean).join(" ")}
          >
            <span className="font-medium">{heading}</span>
            <span className="opacity-80">Filtered locally before sending.</span>
            {privacyTargetHref && (
              <a
                ref={handleTurnOffLinkRef}
                href={privacyTargetHref}
                onClick={handleTurnOffClick}
                onKeyDown={handleTurnOffKeyDown}
                onBlur={handleTurnOffBlur}
                className="-mx-1 -mb-0.5 mt-1 inline-flex w-fit touch-manipulation items-center gap-0.5 rounded-xs px-1 py-0.5 font-medium underline underline-offset-2 opacity-95 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-background/70"
              >
                Turn it off
                <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
              </a>
            )}
          </TooltipContent>
        </Tooltip>
      )}
    </>
  )
}

export function parts(text: string): string[] {
  return text.split(new RegExp(`(${REDACTED.source})`, "g"))
}

export function RedactedText({ text, authorId }: { text: string; authorId?: string }) {
  return <>{parts(text).map((value, index) => index % 2 ? <RedactedBadge key={index} authorId={authorId}>{value}</RedactedBadge> : value)}</>
}
