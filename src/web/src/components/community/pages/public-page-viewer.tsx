"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import Image from "next/image"
import { AnimatePresence, LazyMotion, domMin, m } from "motion/react"
import { useTheme } from "next-themes"
import { AlertCircle, Loader2, Lock, RefreshCw, Shield, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useOpenArtifactShellBridge } from "@/hooks/community/use-open-artifact-shell-bridge"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { classifyPageViewerError, fetchPublicPageViewerToken } from "@/lib/community/open-artifact"
import {
  OPEN_ARTIFACT_FRAME_ALLOW,
  OPEN_ARTIFACT_SANDBOX,
  verifyOpenArtifactEmbedUrl,
  type OpenArtifactThemeScheme,
} from "@/lib/community/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./public-page-viewer.module.css"

const ALOOK_HOME_URL = "https://alook.ai"
const ICON_MORPH_SPRING = { type: "spring" as const, stiffness: 520, damping: 32, mass: 0.6 }
const BADGE_EXIT_EASE = [0.2, 0.8, 0.2, 1] as const

function MadeWithAlookBadge() {
  const reducedMotion = useReducedMotion()
  const [dismissed, setDismissed] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [dismissFocused, setDismissFocused] = useState(false)

  const showDismiss = hovered || dismissFocused
  const iconTransition = reducedMotion ? { duration: 0 } : ICON_MORPH_SPRING

  return (
    <LazyMotion features={domMin}>
      <AnimatePresence>
        {!dismissed && (
          <m.div
            key="made-with-alook-badge"
            className={styles.badgeAnchor}
            initial={reducedMotion ? false : { opacity: 0, y: 6, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.92 }}
            transition={reducedMotion ? { duration: 0 } : { duration: 0.18, ease: BADGE_EXIT_EASE }}
          >
            <Badge
              variant="outline"
              data-testid={tid.publicPageBadge}
              data-dismiss-visible={showDismiss ? "true" : "false"}
              className={styles.badgeShell}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") setHovered(true)
              }}
              onPointerLeave={() => setHovered(false)}
            >
              <a
                href={ALOOK_HOME_URL}
                target="_blank"
                rel="noopener noreferrer"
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
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [frameLoaded, setFrameLoaded] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "ready"; embedUrl: string; allowedOrigins: string[] }
    | { status: "error"; error: unknown }
  >({ status: "loading" })

  const themeScheme: OpenArtifactThemeScheme = resolvedTheme === "dark" ? "dark" : "light"

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    fetchPublicPageViewerToken(token, { signal: controller.signal })
      .then((data) => {
        if (!active) return
        setState({ status: "ready", embedUrl: data.embedUrl, allowedOrigins: data.allowedOrigins })
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return
        setState({ status: "error", error })
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [token, attempt])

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
  const { shellReady } = useOpenArtifactShellBridge({
    frameRef,
    open: true,
    verifiedOrigin,
    themeScheme,
    onConfirmClose: noop,
    onLeaveLosesWorkChange: noop,
  })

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
              onClick={() => {
                setState({ status: "loading" })
                setFrameLoaded(false)
                setAttempt((count) => count + 1)
              }}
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
          onLoad={() => setFrameLoaded(true)}
          className={cn(
            "h-full w-full flex-1 border-0 bg-background transition-opacity duration-200",
            frameLoaded || shellReady ? "opacity-100" : "opacity-0",
          )}
        />
      )}
      {(!verifiedUrl || (!frameLoaded && !shellReady)) && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background">
          <Loader2 className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
          <span className="text-xs text-muted-foreground">Opening page…</span>
        </div>
      )}
      <MadeWithAlookBadge />
    </main>
  )
}
