"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import Image from "next/image"
import { AnimatePresence, LazyMotion, domMin, m } from "motion/react"
import { useTheme } from "next-themes"
import { AlertCircle, Lock, RefreshCw, Shield, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useOpenArtifactShellBridge } from "@/hooks/community/use-open-artifact-shell-bridge"
import { usePublicPageViewerToken } from "@/hooks/community/use-public-page-viewer-token"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { classifyPageViewerError } from "@/lib/community/open-artifact"
import {
  OPEN_ARTIFACT_FRAME_ALLOW,
  OPEN_ARTIFACT_SANDBOX,
  verifyOpenArtifactEmbedUrl,
  type OpenArtifactThemeScheme,
} from "@/lib/community/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { PageLoadingOverlay } from "./page-loading-overlay"
import styles from "./public-page-viewer.module.css"

const ALOOK_HOME_URL = "https://alook.ai"
const ICON_MORPH_SPRING = { type: "spring" as const, stiffness: 520, damping: 32, mass: 0.6 }
const BADGE_EXIT_EASE = [0.2, 0.8, 0.2, 1] as const
const SWIPE_SNAP_SPRING = { type: "spring" as const, stiffness: 480, damping: 34, mass: 0.7 }
const SWIPE_ACTIVATE_PX = 8
const SWIPE_DISMISS_PX = 48
const SWIPE_FLICK_MIN_PX = 24
const SWIPE_FLICK_VELOCITY_PX_PER_MS = 0.35
const SWIPE_FADE_DISTANCE_PX = 120

type SwipeSession = {
  pointerId: number
  startX: number
  startY: number
  startTime: number
  active: boolean
}

function MadeWithAlookBadge() {
  const reducedMotion = useReducedMotion()
  const [dismissed, setDismissed] = useState(false)
  const [dismissMode, setDismissMode] = useState<"button" | "swipe">("button")
  const [hovered, setHovered] = useState(false)
  const [dismissFocused, setDismissFocused] = useState(false)
  const [swipeOffset, setSwipeOffset] = useState(0)
  const [swiping, setSwiping] = useState(false)
  const swipeRef = useRef<SwipeSession | null>(null)
  const suppressClickRef = useRef(false)

  const showDismiss = hovered || dismissFocused
  const iconTransition = reducedMotion ? { duration: 0 } : ICON_MORPH_SPRING
  const swipeOpacity = swiping
    ? Math.max(0.25, 1 - swipeOffset / SWIPE_FADE_DISTANCE_PX)
    : 1

  const resetSwipe = useCallback(() => {
    swipeRef.current = null
    setSwiping(false)
    setSwipeOffset(0)
  }, [])

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLSpanElement>) => {
    suppressClickRef.current = false
    if (!event.isPrimary) return
    if (event.pointerType === "mouse" && event.button !== 0) return
    if (event.target instanceof Element && event.target.closest("button")) return
    swipeRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: performance.now(),
      active: false,
    }
  }, [])

  const handlePointerMove = useCallback((event: React.PointerEvent<HTMLSpanElement>) => {
    const session = swipeRef.current
    if (!session || session.pointerId !== event.pointerId) return
    const dx = event.clientX - session.startX
    const dy = event.clientY - session.startY

    if (!session.active) {
      if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) >= SWIPE_ACTIVATE_PX) {
        swipeRef.current = null
        return
      }
      if (dx < SWIPE_ACTIVATE_PX) return
      session.active = true
      setSwiping(true)
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId)
      } catch {
        // Synthetic pointer events in tests or unsupported browsers may reject capture.
      }
    }

    setSwipeOffset(Math.max(0, dx))
  }, [])

  const handlePointerUp = useCallback((event: React.PointerEvent<HTMLSpanElement>) => {
    const session = swipeRef.current
    if (!session || session.pointerId !== event.pointerId) return
    swipeRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      try {
        event.currentTarget.releasePointerCapture(event.pointerId)
      } catch {
        // Ignore release errors if capture was already dropped.
      }
    }
    if (!session.active) return

    suppressClickRef.current = true
    const dx = Math.max(0, event.clientX - session.startX)
    const elapsedMs = Math.max(1, performance.now() - session.startTime)
    const velocity = dx / elapsedMs

    if (
      dx >= SWIPE_DISMISS_PX
      || (dx >= SWIPE_FLICK_MIN_PX && velocity >= SWIPE_FLICK_VELOCITY_PX_PER_MS)
    ) {
      setSwiping(false)
      setDismissMode("swipe")
      setDismissed(true)
      return
    }

    setSwiping(false)
    setSwipeOffset(0)
  }, [])

  const handleClickCapture = useCallback((event: React.MouseEvent<HTMLSpanElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }, [])

  const anchorTransition = swiping || reducedMotion
    ? { duration: 0 }
    : dismissed
      ? { duration: dismissMode === "swipe" ? 0.2 : 0.18, ease: BADGE_EXIT_EASE }
      : SWIPE_SNAP_SPRING

  const anchorExit = reducedMotion
    ? { opacity: 0 }
    : dismissMode === "swipe"
      ? { opacity: 0, x: Math.max(swipeOffset + 96, 160), scale: 0.96 }
      : { opacity: 0, y: 6, scale: 0.92 }

  return (
    <LazyMotion features={domMin}>
      <AnimatePresence>
        {!dismissed && (
          <m.div
            key="made-with-alook-badge"
            className={styles.badgeAnchor}
            initial={reducedMotion ? false : { opacity: 0, y: 6, scale: 0.96 }}
            animate={swiping
              ? { opacity: swipeOpacity, x: swipeOffset, y: 0, scale: 1 }
              : { opacity: 1, x: 0, y: 0, scale: 1 }}
            exit={anchorExit}
            transition={anchorTransition}
          >
            <Badge
              variant="outline"
              data-testid={tid.publicPageBadge}
              data-dismiss-visible={showDismiss ? "true" : "false"}
              data-swiping={swiping ? "true" : "false"}
              className={styles.badgeShell}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") setHovered(true)
              }}
              onPointerLeave={() => setHovered(false)}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={resetSwipe}
              onClickCapture={handleClickCapture}
            >
              <a
                href={ALOOK_HOME_URL}
                target="_blank"
                rel="noopener noreferrer"
                draggable={false}
                data-testid={tid.publicPageBadgeLink}
                className={styles.brandLink}
              >
                <span className={styles.prefix}>Made with</span>
                <span className={styles.wordmark}>Alook</span>
              </a>

              <button
                type="button"
                data-testid={tid.publicPageBadgeDismiss}
                data-dismiss-visible={showDismiss ? "true" : "false"}
                aria-label="Hide Made with Alook badge"
                onFocus={() => setDismissFocused(true)}
                onBlur={() => setDismissFocused(false)}
                onClick={(event) => {
                  event.stopPropagation()
                  setDismissMode("button")
                  setDismissed(true)
                }}
                className={styles.iconButton}
              >
                <m.span
                  aria-hidden="true"
                  className={styles.iconLayer}
                  initial={false}
                  animate={showDismiss
                    ? { opacity: 0, scale: 0.45, rotate: -75 }
                    : { opacity: 1, scale: 1, rotate: 0 }}
                  transition={iconTransition}
                >
                  <Image src="/alook.svg" alt="" width={18} height={18} aria-hidden="true" />
                </m.span>

                <m.span
                  aria-hidden="true"
                  className={styles.iconLayer}
                  initial={false}
                  animate={showDismiss
                    ? { opacity: 1, scale: 1, rotate: 0 }
                    : { opacity: 0, scale: 0.45, rotate: 75 }}
                  transition={iconTransition}
                >
                  <X className="size-3.5" strokeWidth={2.25} aria-hidden="true" />
                </m.span>
              </button>
            </Badge>
          </m.div>
        )}
      </AnimatePresence>
    </LazyMotion>
  )
}

export function PublicPageUnavailable() {
  return (
    <main
      data-testid={tid.publicPageUnavailable}
      className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12 text-center"
    >
      <div className="flex max-w-sm flex-col items-center gap-4">
        <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Lock className="size-5" aria-hidden="true" />
        </span>
        <div className="space-y-1.5">
          <h1 className="text-base font-semibold text-foreground">Page unavailable</h1>
          <p className="text-sm text-muted-foreground">
            This page is unavailable or sharing is turned off.
          </p>
        </div>
        <Button render={<a href={ALOOK_HOME_URL} />} nativeButton={false} variant="outline" size="sm">
          Go to Alook
        </Button>
      </div>
      <MadeWithAlookBadge />
    </main>
  )
}

export function PublicPageViewer({
  token,
  title,
}: {
  token: string
  title: string
}) {
  const { resolvedTheme } = useTheme()
  const reducedMotion = useReducedMotion()
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const { state, retry } = usePublicPageViewerToken(token)

  const themeScheme: OpenArtifactThemeScheme = resolvedTheme === "dark" ? "dark" : "light"

  const verifiedEmbed = useMemo(() => {
    if (state.status !== "ready") return null
    return verifyOpenArtifactEmbedUrl(state.embedUrl, state.allowedOrigins)
  }, [state])

  const verifiedOrigin = verifiedEmbed?.ok ? verifiedEmbed.origin : null
  const verifiedUrl = verifiedEmbed?.ok ? verifiedEmbed.url : null
  if (verifiedOrigin) {
    preconnect(verifiedOrigin)
  }

  const noop = useCallback(() => {}, [])
  const bridgeResetKey = verifiedUrl ? `${verifiedUrl}#${retryNonce}` : null
  const { shellReady, fallbackRevealed, bootstrapError } = useOpenArtifactShellBridge({
    frameRef,
    open: true,
    verifiedOrigin,
    resetKey: bridgeResetKey,
    themeScheme,
    onConfirmClose: noop,
    onLeaveLosesWorkChange: noop,
  })

  const handleRetry = useCallback(() => {
    setRetryNonce((current) => current + 1)
    retry()
  }, [retry])

  if (state.status === "error") {
    const info = classifyPageViewerError(state.error)
    if (info.kind === "revoked") {
      return <PublicPageUnavailable />
    }
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12 text-center">
        <div className="flex max-w-sm flex-col items-center gap-4">
          <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <AlertCircle className="size-5" aria-hidden="true" />
          </span>
          <div className="space-y-1.5">
            <h1 className="text-base font-semibold text-foreground">{info.title}</h1>
            <p className="text-sm text-muted-foreground">{info.description}</p>
          </div>
          {info.retryable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleRetry}
            >
              <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
              Retry
            </Button>
          )}
        </div>
        <MadeWithAlookBadge />
      </main>
    )
  }

  if (verifiedEmbed && !verifiedEmbed.ok) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12 text-center">
        <div className="flex max-w-sm flex-col items-center gap-4">
          <span className="flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <Shield className="size-5" aria-hidden="true" />
          </span>
          <div className="space-y-1.5">
            <h1 className="text-base font-semibold text-foreground">Blocked untrusted page</h1>
            <p className="text-sm text-muted-foreground">
              This page link does not match a trusted host origin.
            </p>
          </div>
        </div>
        <MadeWithAlookBadge />
      </main>
    )
  }

  if (bootstrapError) {
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12 text-center">
        <div className="flex max-w-sm flex-col items-center gap-4">
          <span className="flex size-12 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <AlertCircle className="size-5" aria-hidden="true" />
          </span>
          <div className="space-y-1.5">
            <h1 className="text-base font-semibold text-foreground">Couldn&apos;t open page</h1>
            <p className="text-sm text-muted-foreground">
              This page couldn&apos;t finish loading. Try again in a moment.
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRetry}
          >
            <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
            Retry
          </Button>
        </div>
        <MadeWithAlookBadge />
      </main>
    )
  }

  const contentVisible = Boolean(verifiedUrl) && (shellReady || fallbackRevealed)

  return (
    <main className="fixed inset-0 flex flex-col bg-background">
      {verifiedUrl && (
        <iframe
          ref={frameRef}
          data-testid={tid.publicPageFrame}
          title={title}
          src={verifiedUrl}
          sandbox={OPEN_ARTIFACT_SANDBOX}
          allow={OPEN_ARTIFACT_FRAME_ALLOW}
          referrerPolicy="no-referrer"
          aria-hidden={!contentVisible || undefined}
          className={cn(
            "h-full w-full flex-1 border-0 bg-background transition-opacity duration-200",
            contentVisible ? "opacity-100" : "opacity-0",
          )}
        />
      )}
      <LazyMotion features={domMin}>
        <AnimatePresence>
          {!contentVisible && (
            <m.div
              key="public-page-loading-overlay"
              initial={false}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={reducedMotion ? { duration: 0 } : { duration: 0.2, ease: BADGE_EXIT_EASE }}
              className="pointer-events-none absolute inset-0 z-10 flex flex-col bg-background"
            >
              <PageLoadingOverlay
                title={title}
                label="Opening page…"
                testId={tid.publicPageLoading}
              />
            </m.div>
          )}
        </AnimatePresence>
      </LazyMotion>
      <MadeWithAlookBadge />
    </main>
  )
}
