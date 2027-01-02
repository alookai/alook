"use client"

import {
  community_messages_artifact_type_dashboard,
} from "#paraglide/messages/community_messages_artifact_type_dashboard"
import { community_messages_action_open } from "#paraglide/messages/community_messages_action_open"
import { community_messages_action_play } from "#paraglide/messages/community_messages_action_play"
import { community_messages_artifact_close_label } from "#paraglide/messages/community_messages_artifact_close_label"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { useRef, useState } from "react"
import { preconnect } from "react-dom"
import { usePreloadWhen } from "@/hooks/use-preload-when"
import {
  ArrowUpRight,
  BarChart3,
  Blocks,
  File,
  FileText,
  Gamepad2,
  MinusIcon,
  Play,
  Presentation,
  TrendingDown,
  TrendingUp,
} from "@/components/icons/lucide"
import { parseDashboardCardExcerpt } from "@alook/shared/dashboard"
import {
  useDebouncedIntentCallback,
  usePageViewerPrefetchAction,
} from "@/hooks/community/use-page-viewer-prefetch"
import {
  buildPageCoverUrl,
  describePageType,
  resolvePageHostPreconnectOrigin,
  type AlookPageEmbed,
  type AlookPageOpenTarget,
} from "@/lib/community/media/open-artifact-meta"
import { tid } from "@/lib/community/testids"
import { useUiHandlers } from "@/stores/community"
import { preloadAlookDocSheetSurface } from "@/components/community/pages/alook-doc-sheet-lazy"
import { preloadAlookSlidesSheetSurface } from "@/components/community/pages/alook-slides-sheet-lazy"
import { preloadAlookDashboardSheetSurface } from "@/components/community/pages/alook-dashboard-sheet-lazy"
import tn from "@/components/brand/technostalgia-community"
import { cn } from "@/lib/utils"
import {
  LazyOpenArtifactSheet,
  preloadOpenArtifactSheet,
  startPageOpenPointerDownTimer,
  startPageOpenTimer,
} from "./open-artifact-lazy"
import { isPrimaryUnmodifiedPointerDown } from "@/lib/analytics-foundation"
import styles from "./open-artifact-card.module.css"

function PageFallbackSvg() {
  return (
    <svg
      viewBox="0 0 320 200"
      fill="none"
      aria-hidden="true"
      data-fallback-kind="page"
      className={styles.fallbackSvg}
    >
      <rect x="18" y="18" width="284" height="46" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      <rect x="32" y="30" width="22" height="22" rx="6" fill="var(--oa-blue)" fillOpacity="0.22" stroke="var(--oa-blue)" strokeOpacity="0.4" />
      <rect x="66" y="34" width="112" height="7" rx="3.5" fill="var(--oa-svg-ink)" />
      <rect x="66" y="46" width="76" height="4.5" rx="2.25" fill="var(--oa-svg-muted)" />
      <rect x="246" y="33" width="42" height="16" rx="8" fill="var(--oa-blue)" />
      <rect x="18" y="76" width="146" height="106" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      <rect x="30" y="88" width="122" height="48" rx="6" fill="var(--oa-blue)" fillOpacity="0.16" />
      <rect x="30" y="148" width="96" height="5.5" rx="2.75" fill="var(--oa-svg-ink)" />
      <rect x="30" y="160" width="72" height="4.5" rx="2.25" fill="var(--oa-svg-muted)" />
      <rect x="176" y="76" width="126" height="48" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      <rect x="190" y="92" width="76" height="5.5" rx="2.75" fill="var(--oa-svg-ink)" />
      <rect x="190" y="104" width="54" height="4.5" rx="2.25" fill="var(--oa-svg-muted)" />
      <rect x="176" y="134" width="126" height="48" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      <rect x="190" y="150" width="66" height="5.5" rx="2.75" fill="var(--oa-sage)" />
      <rect x="190" y="162" width="88" height="4.5" rx="2.25" fill="var(--oa-svg-muted)" />
    </svg>
  )
}

function DocFallbackSvg() {
  return (
    <svg
      viewBox="0 0 320 200"
      fill="none"
      aria-hidden="true"
      data-fallback-kind="docs"
      className={styles.fallbackSvg}
    >
      <rect x="26" y="24" width="144" height="10" rx="4" fill="var(--oa-svg-ink)" />
      <rect x="26" y="42" width="84" height="5" rx="2.5" fill="var(--oa-svg-muted)" />
      <line x1="26" y1="58" x2="294" y2="58" stroke="var(--oa-svg-line)" strokeWidth="1" />
      <rect x="26" y="72" width="256" height="6" rx="3" fill="var(--oa-svg-muted)" />
      <rect x="26" y="86" width="232" height="6" rx="3" fill="var(--oa-svg-muted)" />
      <rect x="26" y="100" width="188" height="6" rx="3" fill="var(--oa-svg-muted)" />
      <rect x="26" y="122" width="3" height="28" rx="1.5" fill="var(--oa-blue)" />
      <rect x="37" y="126" width="198" height="6" rx="3" fill="var(--oa-svg-ink)" fillOpacity="0.6" />
      <rect x="37" y="140" width="152" height="6" rx="3" fill="var(--oa-svg-muted)" />
      <rect x="26" y="164" width="218" height="6" rx="3" fill="var(--oa-svg-muted)" />
    </svg>
  )
}

function SlidesFallbackSvg() {
  return (
    <svg
      viewBox="0 0 320 200"
      fill="none"
      aria-hidden="true"
      data-fallback-kind="slides"
      className={styles.fallbackSvg}
    >
      <rect x="20" y="20" width="280" height="156" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      <rect x="42" y="46" width="54" height="5" rx="2.5" fill="var(--oa-blue)" />
      <rect x="42" y="62" width="168" height="12" rx="4" fill="var(--oa-svg-ink)" />
      <rect x="42" y="82" width="128" height="10" rx="4" fill="var(--oa-svg-ink)" fillOpacity="0.55" />
      <rect x="42" y="106" width="196" height="5" rx="2.5" fill="var(--oa-svg-muted)" />
      <rect x="42" y="118" width="160" height="5" rx="2.5" fill="var(--oa-svg-muted)" />
      <circle cx="144" cy="156" r="3" fill="var(--oa-blue)" />
      <circle cx="158" cy="156" r="2.5" fill="var(--oa-svg-muted)" />
      <circle cx="170" cy="156" r="2.5" fill="var(--oa-svg-muted)" />
    </svg>
  )
}

function GameFallbackSvg() {
  return (
    <svg
      viewBox="0 0 320 200"
      fill="none"
      aria-hidden="true"
      data-fallback-kind="game"
      className={styles.fallbackSvg}
    >
      <rect x="18" y="16" width="284" height="168" rx="12" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      <circle cx="34" cy="32" r="3" fill="var(--oa-blue)" />
      <circle cx="45" cy="32" r="3" fill="var(--oa-blue)" fillOpacity="0.62" />
      <circle cx="56" cy="32" r="3" fill="var(--oa-svg-muted)" />
      <rect x="135" y="29" width="18" height="5" rx="2.5" fill="var(--oa-svg-ink)" />
      <circle cx="160" cy="31.5" r="1.5" fill="var(--oa-svg-muted)" />
      <rect x="167" y="29" width="18" height="5" rx="2.5" fill="var(--oa-svg-muted)" />
      <rect x="266" y="29" width="20" height="5" rx="2.5" fill="var(--oa-sage)" fillOpacity="0.82" />
      <line
        x1="160"
        y1="48"
        x2="160"
        y2="168"
        stroke="var(--oa-svg-line)"
        strokeDasharray="4 5"
        strokeLinecap="round"
      />
      <rect x="38" y="74" width="7" height="44" rx="3.5" fill="var(--oa-blue)" />
      <rect x="275" y="100" width="7" height="44" rx="3.5" fill="var(--oa-sage)" />
      <path
        d="M54 96 L152 62 L264 118"
        stroke="var(--oa-blue)"
        strokeOpacity="0.34"
        strokeWidth="2"
        strokeDasharray="3 5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="152" cy="62" r="3.5" fill="var(--oa-orange)" fillOpacity="0.32" />
      <circle cx="188" cy="80" r="5.5" fill="var(--oa-orange)" />
      <rect x="108" y="146" width="22" height="7" rx="3.5" fill="var(--oa-blue)" fillOpacity="0.2" />
      <rect x="190" y="54" width="22" height="7" rx="3.5" fill="var(--oa-sage)" fillOpacity="0.22" />
    </svg>
  )
}

function DocExcerptPreview({ title, excerpt }: { title: string; excerpt: string }) {
  return (
    <span className={styles.docPreview} data-testid={tid.docCardExcerpt}>
      <span className={styles.docPreviewTitle}>{title}</span>
      <span className={styles.docPreviewRule} />
      <span className={styles.docPreviewExcerpt}>{excerpt}</span>
      <span className={styles.docPreviewFade} />
    </span>
  )
}

function SkillCardPreview({ title, excerpt }: { title: string; excerpt?: string }) {
  return (
    <span
      data-slot="skill-card-preview"
      className="relative z-1 flex size-full flex-col items-center justify-center bg-background px-5 py-4 text-center"
    >
      <span className="mb-2.5 grid size-8 shrink-0 place-items-center rounded-xl bg-muted text-foreground">
        <Blocks className="size-4" aria-hidden="true" />
      </span>
      <span className="line-clamp-2 max-w-full text-lg font-bold leading-tight tracking-tight text-foreground">
        {title}
      </span>
      {excerpt && (
        <span className="mt-1.5 line-clamp-2 max-w-64 text-xs leading-relaxed text-muted-foreground">
          {excerpt}
        </span>
      )}
    </span>
  )
}

type DashboardCardKpi = ReturnType<typeof parseDashboardCardExcerpt>[number]

function DashboardCardPreview({
  kpis,
}: {
  kpis: readonly DashboardCardKpi[]
}) {
  return (
    <span
      data-dashboard-preview="true"
      className={cn(
        "relative z-1 flex size-full flex-col justify-center p-2 text-left text-foreground",
        tn.grid,
      )}
    >
      <span className={cn("grid gap-2", kpis.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
        {kpis.map((kpi, idx) => {
          const tone = kpi.positive === true
            ? "bg-approval-pass/12 text-approval-pass"
            : kpi.positive === false ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground"
          const Icon = kpi.deltaDirection === "up" ? TrendingUp : kpi.deltaDirection === "down" ? TrendingDown : MinusIcon
          return (
            <span
              key={`${kpi.label}-${idx}`}
              className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-card px-2 py-2"
            >
              <span className="truncate font-mono text-xs leading-snug text-muted-foreground">{kpi.label}</span>
              <span className="flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-1">
                <span className={cn(
                  "min-w-0 max-w-full truncate font-mono text-sm font-bold leading-snug",
                  "tracking-tight tabular-nums text-foreground",
                )}>
                  {kpi.formattedValue}
                </span>
                {kpi.deltaText ? (
                  <span
                    className={cn(
                      "inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5",
                      "font-mono text-xs font-semibold leading-none tabular-nums",
                      tone,
                    )}
                  >
                    <Icon className="size-2 shrink-0" aria-hidden="true" />
                    <span>{kpi.deltaText}</span>
                  </span>
                ) : null}
              </span>
            </span>
          )
        })}
      </span>
    </span>
  )
}

export function OpenArtifactCard({
  page,
  sourceMessageId,
  onOpen,
  onPrefetch,
  disabled = false,
}: {
  page: AlookPageEmbed
  sourceMessageId?: string
  onOpen?: (page: AlookPageOpenTarget) => void
  onPrefetch?: () => void
  disabled?: boolean
}) {
  const typeInfo = describePageType(page.type)
  const isDoc = typeInfo.kind === "docs"
  const isSkill = typeInfo.kind === "skill"
  const isSlides = typeInfo.kind === "slides"
  const isDashboard = typeInfo.kind === "dashboard"
  const isGame = typeInfo.kind === "game"
  const dashboardKpis = isDashboard ? parseDashboardCardExcerpt(page.excerpt) : []
  const isNativeMarkdown = isDoc || isSlides || isSkill
  const coverUrl = isDoc || isDashboard || isSkill ? null : buildPageCoverUrl(page.id, sourceMessageId)
  const preconnectOrigin = isNativeMarkdown || isDashboard ? null : resolvePageHostPreconnectOrigin()
  if (preconnectOrigin) {
    preconnect(preconnectOrigin)
  }
  const [coverStatus, setCoverStatus] = useState<{ url: string; state: "loaded" | "error" } | null>(null)
  const isLoaded = coverUrl !== null && coverStatus?.url === coverUrl && coverStatus.state === "loaded"
  const isError = coverUrl !== null && coverStatus?.url === coverUrl && coverStatus.state === "error"
  const triggerImmediatePrefetch = () => {
    if (disabled) return
    void preloadOpenArtifactSheet().catch(() => {})
    if (isDoc || isSkill) {
      void preloadAlookDocSheetSurface().catch(() => {})
    } else if (isSlides) {
      void preloadAlookSlidesSheetSurface().catch(() => {})
    } else if (isDashboard) {
      void preloadAlookDashboardSheetSurface().catch(() => {})
    }
    onPrefetch?.()
  }
  const cardRef = useRef<HTMLButtonElement | null>(null)
  // Defer passive Doc/Sheet CSS preload inside transient popovers (e.g. Inbox) so opening
  // does not inject a new <link rel="stylesheet"> and trigger full-document style invalidation.
  usePreloadWhen(!disabled, preloadOpenArtifactSheet, cardRef, '[data-alook="user-bar-extension"]')
  usePreloadWhen(
    !disabled && (isDoc || isSkill),
    preloadAlookDocSheetSurface,
    cardRef,
    '[data-alook="user-bar-extension"]',
  )
  const openPane = useOpenDesktopPane()
  const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedIntentCallback(
    onPrefetch || isNativeMarkdown || isDashboard ? triggerImmediatePrefetch : undefined,
    disabled,
  )

  return (
    <button
      ref={cardRef}
      type="button"
      disabled={disabled}
      data-testid={tid.openArtifactCard(page.id)}
      data-page-type={page.type}
      data-has-cover={coverUrl === null ? "false" : (isError ? "false" : "true")}
      onPointerEnter={schedulePrefetch}
      onPointerLeave={cancelPrefetch}
      onPointerDown={(event) => {
        cancelPrefetch()
        triggerImmediatePrefetch()
        if (onOpen && !disabled && isPrimaryUnmodifiedPointerDown(event)) {
          startPageOpenPointerDownTimer(page)
        }
      }}
      onFocus={schedulePrefetch}
      onBlur={cancelPrefetch}
      onClick={() => {
        cancelPrefetch()
        triggerImmediatePrefetch()
        const target = sourceMessageId ? { ...page, sourceMessageId } : page
        if (onOpen) startPageOpenTimer(page)
        if (openPane && onOpen) {
          openPane({
            key: `page:${page.id}`,
            title: page.title || community_messages_artifact_close_label(),
            icon: isSlides ? "slides" : (isDoc || isSkill) ? "doc" : isDashboard ? "diagram" : isGame ? "game" : "page",
            body: close => <LazyOpenArtifactSheet page={target} open loadControl={{ active: true, dismiss: close }}
              onOpenChange={next => { if (!next) close() }} />,
          })
        } else onOpen?.(target)
      }}
      className={`${styles.card} focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
    >
      <span className={styles.surface}>
        <span className={styles.viewportWrap} aria-hidden="true">
          <span className={cn(styles.viewport, dashboardKpis.length > 0 && styles.viewportDashboard)}>
            {isDashboard ? (
              dashboardKpis.length > 0 ? (
                <DashboardCardPreview kpis={dashboardKpis} />
              ) : (
                <DocExcerptPreview
                  title={page.title}
                  excerpt={page.excerpt ?? community_messages_artifact_type_dashboard()}
                />
              )
            ) : isSkill ? (
              <SkillCardPreview title={page.title} excerpt={page.excerpt} />
            ) : isNativeMarkdown ? (
              page.excerpt ? (
                <DocExcerptPreview title={page.title} excerpt={page.excerpt} />
              ) : isSlides ? (
                <SlidesFallbackSvg />
              ) : (
                <DocFallbackSvg />
              )
            ) : isGame ? (
              <GameFallbackSvg />
            ) : (
              <PageFallbackSvg />
            )}
            {coverUrl && !isError && (
              <img
                src={coverUrl}
                alt=""
                loading="lazy"
                decoding="async"
                onLoad={() => setCoverStatus({ url: coverUrl, state: "loaded" })}
                onError={() => setCoverStatus({ url: coverUrl, state: "error" })}
                className={`${styles.coverImage} ${isLoaded ? styles.coverImageLoaded : ""}`}
              />
            )}
          </span>
        </span>

        <span className={styles.footer}>
          <span className={styles.meta}>
            <span className={styles.icon} aria-hidden="true">
              {isSkill
                ? <Blocks className="size-3.5 shrink-0" aria-hidden="true" />
                : isDoc
                  ? <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                  : isSlides
                    ? <Presentation className="size-3.5 shrink-0" aria-hidden="true" />
                    : isDashboard
                      ? <BarChart3 className="size-3.5 shrink-0" aria-hidden="true" />
                      : isGame
                        ? <Gamepad2 className="size-3.5 shrink-0" aria-hidden="true" />
                        : <File className="size-3.5 shrink-0" aria-hidden="true" />}
            </span>
            <span className={styles.textGroup}>
              <span className={styles.title}>{page.title}</span>
              {" "}
              <span className={styles.subtitle}>{typeInfo.label}</span>
            </span>
          </span>
          {" "}
          {isGame ? (
            <span className={styles.playCue}>
              <Play className="size-3 shrink-0 fill-current" isAnimated={false} aria-hidden="true" />
              <span>{community_messages_action_play()}</span>
            </span>
          ) : (
            <span className={styles.openCue}>
              <span>{community_messages_action_open()}</span>
              <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
            </span>
          )}
        </span>
      </span>
    </button>
  )
}

function RuntimeOpenArtifactCard({
  page,
  sourceMessageId,
  disabled = false,
}: {
  page: AlookPageEmbed
  sourceMessageId?: string
  disabled?: boolean
}) {
  const uiHandlers = useUiHandlers()
  const handlePrefetch = usePageViewerPrefetchAction(page.id, sourceMessageId, page.type)

  return (
    <OpenArtifactCard
      page={page}
      sourceMessageId={sourceMessageId}
      disabled={disabled}
      onPrefetch={handlePrefetch}
      onOpen={(target) => uiHandlers.openPage?.(target)}
    />
  )
}

export function MessageOpenArtifactCard({
  page,
  sourceMessageId,
  onOpenPage,
  disabled = false,
}: {
  page: AlookPageEmbed
  sourceMessageId?: string
  onOpenPage?: (page: AlookPageOpenTarget) => void
  disabled?: boolean
}) {
  if (onOpenPage) {
    return (
      <OpenArtifactCard
        page={page}
        sourceMessageId={sourceMessageId}
        onOpen={onOpenPage}
        disabled={disabled}
      />
    )
  }
  return <RuntimeOpenArtifactCard page={page} sourceMessageId={sourceMessageId} disabled={disabled} />
}
