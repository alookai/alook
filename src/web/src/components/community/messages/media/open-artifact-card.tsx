"use client"

import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { useState } from "react"
import { preconnect } from "react-dom"
import { ArrowUpRight, BarChart3, File, FileText, MinusIcon, Presentation, TrendingDown, TrendingUp } from "@/components/icons/lucide"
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
} from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import { useUiHandlers } from "@/stores/community"
import { preloadAlookDocSheetSurface } from "@/components/community/pages/alook-doc-sheet-lazy"
import { preloadAlookSlidesSheetSurface } from "@/components/community/pages/alook-slides-sheet-lazy"
import { preloadAlookDashboardSheetSurface } from "@/components/community/pages/alook-dashboard-sheet-lazy"
import tn from "@/components/brand/technostalgia-community"
import { cn } from "@/lib/utils"
import { LazyOpenArtifactSheet, preloadOpenArtifactSheet } from "./open-artifact-lazy"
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

function DashboardFallbackSvg() {
  return (
    <svg viewBox="0 0 320 200" fill="none" aria-hidden="true" data-fallback-kind="dashboard" className={styles.fallbackSvg}>
      {[20, 166].map((x, idx) => (
        <g key={x}>
          <rect x={x} y="18" width="134" height="54" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
          <rect x={x + 12} y="32" width="56" height="5" rx="2.5" fill="var(--oa-svg-muted)" />
          <rect x={x + 12} y="46" width="72" height="12" rx="3" fill={idx === 0 ? "var(--oa-svg-ink)" : "var(--tn-sage)"} />
        </g>
      ))}
      <rect x="20" y="84" width="280" height="96" rx="10" fill="var(--oa-svg-surface)" stroke="var(--oa-svg-line)" />
      {[32, 48, 38, 58, 50, 66].map((h, i) => (
        <rect key={i} x={44 + i * 38} y={166 - h} width="24" height={h} rx="4" fill={i % 3 === 1 ? "var(--tn-sage)" : i === 4 ? "var(--tn-amber)" : "var(--tn-blue)"} />
      ))}
    </svg>
  )
}

function DashboardCardPreview({ excerpt }: { excerpt?: string }) {
  const kpis = parseDashboardCardExcerpt(excerpt)
  if (!kpis.length) return <DashboardFallbackSvg />
  return (
    <span
      data-dashboard-preview="true"
      className={cn(
        "relative z-1 flex size-full flex-col justify-between gap-2 overflow-hidden px-2.5 pt-2.5 pb-2 text-left text-foreground",
        tn.grid,
      )}
    >
      <span className={cn("grid flex-1 content-start gap-2", kpis.length === 1 ? "grid-cols-1" : "grid-cols-2")}>
        {kpis.map((kpi) => {
          const tone = kpi.positive === true
            ? "bg-(--approval-pass)/12 text-(--approval-pass)"
            : kpi.positive === false
              ? "bg-destructive/12 text-destructive"
              : "bg-muted text-muted-foreground"
          const Icon = kpi.deltaDirection === "up" ? TrendingUp : kpi.deltaDirection === "down" ? TrendingDown : MinusIcon
          return (
            <span key={kpi.label} className="flex min-w-0 flex-col gap-1 rounded-lg border border-border bg-card px-2.5 py-1.5">
              <span className={cn("truncate font-mono text-muted-foreground", styles.dashTileLabel)}>{kpi.label}</span>
              <span className="flex items-baseline justify-between gap-1.5">
                <span className="truncate font-mono text-sm font-bold leading-none tracking-tight tabular-nums text-foreground">
                  {kpi.formattedValue}
                </span>
                {kpi.deltaText ? (
                  <span className={cn("inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 font-mono font-semibold tabular-nums", styles.dashTileDelta, tone)}>
                    <Icon className="size-2 shrink-0" aria-hidden="true" />
                    <span>{kpi.deltaText}</span>
                  </span>
                ) : null}
              </span>
            </span>
          )
        })}
      </span>
      <span className="flex h-7 items-end gap-1.5 px-0.5 opacity-90" aria-hidden="true">
        {[34, 62, 46, 84, 66, 96].map((pct, i) => (
          <i
            key={i}
            className="flex-1 rounded-t-xs"
            style={{ height: `${pct}%`, background: i % 3 === 1 ? "var(--tn-sage)" : i === 3 ? "var(--tn-amber)" : "var(--tn-blue)" }}
          />
        ))}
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
  const isSlides = typeInfo.kind === "slides"
  const isDashboard = typeInfo.kind === "dashboard"
  const isNativeMarkdown = isDoc || isSlides
  const coverUrl = isDoc || isDashboard ? null : buildPageCoverUrl(page.id, sourceMessageId)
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
    if (isDoc) {
      void preloadAlookDocSheetSurface().catch(() => {})
    } else if (isSlides) {
      void preloadAlookSlidesSheetSurface().catch(() => {})
    } else if (isDashboard) {
      void preloadAlookDashboardSheetSurface().catch(() => {})
    }
    onPrefetch?.()
  }
  const openPane = useOpenDesktopPane()
  const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedIntentCallback(
    onPrefetch || isNativeMarkdown || isDashboard ? triggerImmediatePrefetch : undefined,
    disabled,
  )

  return (
    <button
      type="button"
      disabled={disabled}
      data-testid={tid.openArtifactCard(page.id)}
      data-page-type={page.type}
      data-has-cover={coverUrl === null ? "false" : (isError ? "false" : "true")}
      onPointerEnter={schedulePrefetch}
      onPointerLeave={cancelPrefetch}
      onPointerDown={() => {
        cancelPrefetch()
        triggerImmediatePrefetch()
      }}
      onFocus={schedulePrefetch}
      onBlur={cancelPrefetch}
      onClick={() => {
        cancelPrefetch()
        triggerImmediatePrefetch()
        const target = sourceMessageId ? { ...page, sourceMessageId } : page
        if (openPane && onOpen) {
          openPane({
            key: `page:${page.id}`,
            title: page.title || "Page",
            icon: isSlides ? "slides" : isDoc ? "doc" : isDashboard ? "diagram" : "page",
            body: close => <LazyOpenArtifactSheet page={target} open loadControl={{ active: true, dismiss: close }}
              onOpenChange={next => { if (!next) close() }} />,
          })
        } else onOpen?.(target)
      }}
      className={`${styles.card} focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
    >
      <span className={styles.surface}>
        <span className={styles.viewportWrap} aria-hidden="true">
          <span className={styles.viewport}>
            {isDashboard ? (
              <DashboardCardPreview excerpt={page.excerpt} />
            ) : isNativeMarkdown ? (
              page.excerpt ? (
                <span className={styles.docPreview} data-testid={tid.docCardExcerpt}>
                  <span className={styles.docPreviewTitle}>{page.title}</span>
                  <span className={styles.docPreviewRule} />
                  <span className={styles.docPreviewExcerpt}>{page.excerpt}</span>
                  <span className={styles.docPreviewFade} />
                </span>
              ) : isSlides ? (
                <SlidesFallbackSvg />
              ) : (
                <DocFallbackSvg />
              )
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
              {isDoc
                ? <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                : isSlides
                  ? <Presentation className="size-3.5 shrink-0" aria-hidden="true" />
                  : isDashboard
                    ? <BarChart3 className="size-3.5 shrink-0" aria-hidden="true" />
                    : <File className="size-3.5 shrink-0" aria-hidden="true" />}
            </span>
            <span className={styles.textGroup}>
              <span className={styles.title}>{page.title}</span>
              {" "}
              <span className={styles.subtitle}>{typeInfo.label}</span>
            </span>
          </span>
          {" "}
          <span className={styles.openCue}>
            <span>Open</span>
            <ArrowUpRight className="size-3.5 shrink-0" aria-hidden="true" />
          </span>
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
