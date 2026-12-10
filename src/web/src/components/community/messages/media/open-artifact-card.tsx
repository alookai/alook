"use client"

import { useState } from "react"
import { preconnect } from "react-dom"
import { ArrowUpRight, File } from "@/components/icons/lucide"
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
  const coverUrl = buildPageCoverUrl(page.id, sourceMessageId)
  const preconnectOrigin = resolvePageHostPreconnectOrigin()
  if (preconnectOrigin) {
    preconnect(preconnectOrigin)
  }
  const [coverStatus, setCoverStatus] = useState<{ url: string; state: "loaded" | "error" } | null>(null)
  const isLoaded = coverStatus?.url === coverUrl && coverStatus.state === "loaded"
  const isError = coverStatus?.url === coverUrl && coverStatus.state === "error"
  const { schedule: schedulePrefetch, cancel: cancelPrefetch } = useDebouncedIntentCallback(onPrefetch, disabled)

  return (
    <button
      type="button"
      disabled={disabled}
      data-testid={tid.openArtifactCard(page.id)}
      data-page-type={page.type}
      data-has-cover={isError ? "false" : "true"}
      onPointerEnter={schedulePrefetch}
      onPointerLeave={cancelPrefetch}
      onFocus={schedulePrefetch}
      onBlur={cancelPrefetch}
      onClick={() => {
        cancelPrefetch()
        onOpen?.(sourceMessageId ? { ...page, sourceMessageId } : page)
      }}
      className={`${styles.card} focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none`}
    >
      <span className={styles.surface}>
        <span className={styles.viewportWrap} aria-hidden="true">
          <span className={styles.viewport}>
            <PageFallbackSvg />
            {!isError && (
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
              <File className="size-3.5 shrink-0" aria-hidden="true" />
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
  const handlePrefetch = usePageViewerPrefetchAction(page.id, sourceMessageId)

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
