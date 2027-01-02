"use client"

import { useMemo, useRef, useState, type KeyboardEvent, type TouchEvent } from "react"
import { assertNever } from "@alook/shared"
import {
  buildSpotlightSceneSrcDoc,
  buildSpotlightAssetPublicUrl,
  resolveSpotlightLocalizedText,
  type FeatureSpotlightCatalogEntry,
  type FeatureSpotlightDismissAction,
  type FeatureSpotlightSlide,
  type SpotlightCta,
  type SpotlightVisual,
} from "@alook/shared/feature-spotlight"
import { common_action_next } from "#paraglide/messages/common_action_next"
import { community_billing_upgrade_got_it } from "#paraglide/messages/community_billing_upgrade_got_it"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_onboarding_gallery_previous } from "#paraglide/messages/community_onboarding_gallery_previous"
import {
  community_shell_spotlight_slide_indicator_aria,
} from "#paraglide/messages/community_shell_spotlight_slide_indicator_aria"
import {
  community_shell_spotlight_slide_nav_aria,
} from "#paraglide/messages/community_shell_spotlight_slide_nav_aria"
import { getLocale } from "#paraglide/runtime"
import { ChevronLeft, ChevronRight, X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useSpotlightSceneBundle } from "@/hooks/community/use-spotlight-scene-bundle"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { BASE_LOCALE, normalizeLocaleTag } from "@/lib/i18n/locale"
import { useThemeScope } from "@/lib/theme/theme-scope"
import { cn } from "@/lib/utils"
import styles from "./feature-spotlight-dialog.module.css"

type SlideDirection = "forward" | "backward" | "none"
type SpotlightActionCta = Exclude<SpotlightCta, { readonly type: "none" }>
const SWIPE_THRESHOLD_PX = 44

export interface FeatureSpotlightDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly spotlight: FeatureSpotlightCatalogEntry
  readonly onCtaAction?: (
    spotlight: FeatureSpotlightCatalogEntry,
    slide: FeatureSpotlightSlide,
    cta: SpotlightActionCta,
  ) => void
  readonly onDismiss?: (
    spotlight: FeatureSpotlightCatalogEntry,
    action: FeatureSpotlightDismissAction,
  ) => void
  readonly initialSlideIndex?: number
  readonly onSlideChange?: (index: number) => void
  readonly sceneReplayKey?: number
  readonly reducedMotion?: boolean
  readonly locale?: string
  readonly themeMode?: "light" | "dark"
  readonly resolveAssetUrl?: (assetKey: string) => string
  readonly resolveSceneBundle?: (assetKey: string) => string | Promise<string | null> | null
  readonly modal?: boolean
  readonly disablePointerDismissal?: boolean
  readonly className?: string
}

function clampSlideIndex(index: number, count: number): number {
  if (count <= 1 || !Number.isFinite(index)) return 0
  return Math.max(0, Math.min(Math.trunc(index), count - 1))
}

function SpotlightSlideVisual({
  visual, locale, themeMode, reducedMotion, sceneHtml, resolveAssetUrl,
}: {
  readonly visual: SpotlightVisual
  readonly locale: string
  readonly themeMode: "light" | "dark"
  readonly reducedMotion: boolean
  readonly sceneHtml: string | null
  readonly resolveAssetUrl: (assetKey: string) => string
}) {
  const srcDoc = useMemo(
    () => (visual.kind === "scene_bundle" && sceneHtml
      ? buildSpotlightSceneSrcDoc(sceneHtml, { theme: themeMode, reducedMotion, locale })
      : null),
    [locale, reducedMotion, sceneHtml, themeMode, visual.kind],
  )
  if (visual.kind === "scene_bundle") {
    const altText = resolveSpotlightLocalizedText(visual.alt, locale)
    return (
      <div
        role="img"
        aria-label={altText}
        data-slot="spotlight-scene-bundle"
        data-scene-key={visual.assetKey}
        data-theme-mode={themeMode}
        data-reduced-motion={reducedMotion ? "true" : "false"}
        className="relative flex aspect-16/10 w-full items-center justify-center overflow-hidden bg-muted"
      >
        {srcDoc ? (
          <iframe
            sandbox=""
            title={altText}
            tabIndex={-1}
            aria-hidden="true"
            referrerPolicy="no-referrer"
            loading="eager"
            srcDoc={srcDoc}
            style={{ colorScheme: themeMode }}
            className="pointer-events-none block h-full w-full border-0 bg-transparent"
          />
        ) : null}
      </div>
    )
  }
  if (visual.kind !== "media") return assertNever(visual)
  const altText = resolveSpotlightLocalizedText(visual.alt, locale)
  const lightSrc = resolveAssetUrl(visual.assetKeyLight)
  const darkSrc = visual.assetKeyDark ? resolveAssetUrl(visual.assetKeyDark) : undefined
  return (
    <div
      data-slot="spotlight-media"
      className="relative flex aspect-16/10 w-full items-center justify-center overflow-hidden bg-muted"
    >
      <img
        src={lightSrc} alt={altText} width={560} height={350}
        loading="eager" decoding="async"
        className={cn("h-full w-full object-cover", darkSrc && "dark:hidden")}
      />
      {darkSrc ? (
        <img
          src={darkSrc} alt={altText} width={560} height={350}
          loading="eager" decoding="async"
          className="hidden h-full w-full object-cover dark:block"
        />
      ) : null}
    </div>
  )
}

export function FeatureSpotlightDialog({
  open, onOpenChange, spotlight, onCtaAction, onDismiss,
  initialSlideIndex = 0, onSlideChange, sceneReplayKey, reducedMotion, locale, themeMode,
  resolveAssetUrl = buildSpotlightAssetPublicUrl, resolveSceneBundle,
  modal = true, disablePointerDismissal = false, className,
}: FeatureSpotlightDialogProps) {
  const prefersReducedMotion = useReducedMotion()
  const { mode: scopedThemeMode } = useThemeScope()
  const effectiveReducedMotion = reducedMotion ?? prefersReducedMotion
  const effectiveThemeMode = themeMode ?? scopedThemeMode
  const effectiveLocale = locale ?? getLocale()
  const paraglideLocale = normalizeLocaleTag(effectiveLocale) ?? BASE_LOCALE
  const localeOpts = { locale: paraglideLocale } as const
  const slides = spotlight.payload.slides
  const clampedInitial = clampSlideIndex(initialSlideIndex, slides.length)
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)

  const [slideState, setSlideState] = useState<{
    spotlightId: string; initialSlideIndex: number; wasOpen: boolean
    index: number; direction: SlideDirection
  }>({
    spotlightId: spotlight.id, initialSlideIndex: clampedInitial,
    wasOpen: open, index: clampedInitial, direction: "none",
  })

  if (
    slideState.spotlightId !== spotlight.id
    || slideState.initialSlideIndex !== clampedInitial
    || (open && !slideState.wasOpen)
  ) {
    setSlideState({
      spotlightId: spotlight.id, initialSlideIndex: clampedInitial,
      wasOpen: open, index: clampedInitial, direction: "none",
    })
  } else if (!open && slideState.wasOpen) {
    setSlideState((prev) => ({ ...prev, wasOpen: false }))
  }

  const slideIndex = clampSlideIndex(slideState.index, slides.length)
  const activeSlide = slides[slideIndex] ?? slides[0]!
  const activeSceneKey = activeSlide.visual.kind === "scene_bundle" ? activeSlide.visual.assetKey : null
  const activeSceneHtml = useSpotlightSceneBundle({
    open, slides, activeAssetKey: activeSceneKey, resolveAssetUrl, resolveSceneBundle,
  })
  const hasMultipleSlides = slides.length > 1
  const headlineText = resolveSpotlightLocalizedText(activeSlide.headline, effectiveLocale)
  const summaryText = resolveSpotlightLocalizedText(activeSlide.summary, effectiveLocale)
  const actionCta = activeSlide.cta.type === "none" ? null : activeSlide.cta
  const primaryCtaLabel = actionCta
    ? resolveSpotlightLocalizedText(actionCta.label, effectiveLocale)
    : community_billing_upgrade_got_it({}, localeOpts)
  const slideMotionClass = effectiveReducedMotion || slideState.direction === "none"
    ? undefined
    : slideState.direction === "forward"
      ? styles.slideEnterForward
      : styles.slideEnterBackward

  const selectSlide = (nextIndex: number) => {
    const clamped = clampSlideIndex(nextIndex, slides.length)
    const nextDirection: SlideDirection = clamped > slideIndex ? "forward" : clamped < slideIndex ? "backward" : "none"
    setSlideState((prev) => ({ ...prev, index: clamped, direction: nextDirection }))
    onSlideChange?.(clamped)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!hasMultipleSlides) return
    if (event.key === "ArrowLeft" && slideIndex > 0) {
      event.preventDefault()
      selectSlide(slideIndex - 1)
    } else if (event.key === "ArrowRight" && slideIndex < slides.length - 1) {
      event.preventDefault()
      selectSlide(slideIndex + 1)
    }
  }

  const handleTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    if (!hasMultipleSlides || event.touches.length !== 1) return
    const touch = event.touches[0]!
    touchStartRef.current = { x: touch.clientX, y: touch.clientY }
  }

  const handleTouchEnd = (event: TouchEvent<HTMLDivElement>) => {
    if (!hasMultipleSlides || !touchStartRef.current || event.changedTouches.length === 0) {
      touchStartRef.current = null
      return
    }
    const touch = event.changedTouches[0]!
    const dx = touch.clientX - touchStartRef.current.x
    const dy = touch.clientY - touchStartRef.current.y
    touchStartRef.current = null
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return
    if (dx < 0 && slideIndex < slides.length - 1) selectSlide(slideIndex + 1)
    else if (dx > 0 && slideIndex > 0) selectSlide(slideIndex - 1)
  }

  const closeWithAction = (action: FeatureSpotlightDismissAction) => {
    onDismiss?.(spotlight, action)
    onOpenChange(false)
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) onDismiss?.(spotlight, "dismissed")
    onOpenChange(nextOpen)
  }

  const handlePrimaryCtaClick = () => {
    if (actionCta) {
      closeWithAction("cta_clicked")
      onCtaAction?.(spotlight, activeSlide, actionCta)
      return
    }
    closeWithAction("completed")
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} modal={modal} disablePointerDismissal={disablePointerDismissal}>
      <DialogContent
        fullBleed
        showCloseButton={false}
        data-testid="community-feature-spotlight-dialog"
        data-spotlight-id={spotlight.id}
        className={cn("gap-0", styles.dialogShell, className)}
      >
        <div
          data-slot="spotlight-carousel-root"
          data-slide-index={slideIndex}
          data-slide-count={slides.length}
          onKeyDown={handleKeyDown}
          className="relative flex min-h-0 w-full flex-1 flex-col"
        >
          <IconButton
            type="button" variant="ghost" size="icon-sm"
            tooltip={community_bots_tasks_close_tooltip({}, localeOpts)}
            aria-label={community_bots_tasks_close_tooltip({}, localeOpts)}
            data-testid="community-feature-spotlight-close"
            className={styles.closePill}
            onClick={() => closeWithAction("dismissed")}
          >
            <X className="size-3.5" aria-hidden="true" />
          </IconButton>

          <ScrollArea
            className="flex min-h-0 flex-1 flex-col"
            viewportClassName="min-h-0 flex-1"
          >
            <div
              data-slot="spotlight-visual-stage"
              data-base-ui-swipe-ignore=""
              data-swipe-ignore=""
              onTouchStart={handleTouchStart}
              onTouchEnd={handleTouchEnd}
              className={styles.heroStageWrap}
            >
              <div
                key={`${spotlight.id}-${slideIndex}-${sceneReplayKey ?? 0}`}
                data-slot="spotlight-slide-track"
                data-slide-direction={slideState.direction}
                className={cn(styles.slideTrack, slideMotionClass)}
              >
                <SpotlightSlideVisual
                  visual={activeSlide.visual} locale={effectiveLocale}
                  themeMode={effectiveThemeMode} reducedMotion={effectiveReducedMotion}
                  sceneHtml={activeSceneHtml} resolveAssetUrl={resolveAssetUrl}
                />
              </div>
            </div>

            <div data-slot="spotlight-copy-block" className={styles.copyBlock}>
              <DialogTitle className={styles.headline}>{headlineText}</DialogTitle>
              <DialogDescription className={styles.bodyCopy}>{summaryText}</DialogDescription>
            </div>
          </ScrollArea>

          <div
            data-slot="spotlight-split-footer"
            className={cn("shrink-0", styles.splitFooter)}
          >
            {hasMultipleSlides ? (
              <nav
                aria-label={community_shell_spotlight_slide_nav_aria({}, localeOpts)}
                data-slot="spotlight-carousel-controls"
                className={styles.paginationCluster}
              >
                <IconButton
                  type="button" variant="ghost" size="icon-xs"
                  tooltip={community_onboarding_gallery_previous({}, localeOpts)}
                  aria-label={community_onboarding_gallery_previous({}, localeOpts)}
                  data-testid="community-feature-spotlight-prev"
                  className={styles.paginationArrow}
                  disabled={slideIndex === 0}
                  onClick={() => selectSlide(slideIndex - 1)}
                >
                  <ChevronLeft className="size-3.5" aria-hidden="true" />
                </IconButton>
                <div className={styles.carouselDots}>
                  {slides.map((_slide, index) => {
                    const active = index === slideIndex
                    return (
                      <button
                        key={`${spotlight.id}-dot-${index}`}
                        type="button"
                        data-testid={`community-feature-spotlight-dot-${index}`}
                        data-active={active ? "true" : undefined}
                        aria-label={community_shell_spotlight_slide_indicator_aria({
                          current: String(index + 1),
                          total: String(slides.length),
                        }, localeOpts)}
                        aria-current={active ? "step" : undefined}
                        className={styles.carouselDotButton}
                        onClick={() => selectSlide(index)}
                      >
                        <span aria-hidden="true" className={styles.carouselDotPill} />
                      </button>
                    )
                  })}
                </div>
                <IconButton
                  type="button" variant="ghost" size="icon-xs"
                  tooltip={common_action_next({}, localeOpts)}
                  aria-label={common_action_next({}, localeOpts)}
                  data-testid="community-feature-spotlight-next"
                  className={styles.paginationArrow}
                  disabled={slideIndex === slides.length - 1}
                  onClick={() => selectSlide(slideIndex + 1)}
                >
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </IconButton>
              </nav>
            ) : <span aria-hidden="true" />}

            <Button
              type="button" variant="default" size="sm"
              data-testid="community-feature-spotlight-cta"
              className="px-4"
              onClick={handlePrimaryCtaClick}
            >
              <span>{primaryCtaLabel}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
