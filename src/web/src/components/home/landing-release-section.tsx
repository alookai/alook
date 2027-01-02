"use client"

import * as m from "#paraglide/messages"
import { ArrowRight, ChevronRight } from "lucide-react"
import { useCallback, useMemo, useRef, useState } from "react"
import { HandAccent } from "@/components/brand/hand-accent"
import { ZoneLink } from "@/components/layout/public-layout"
import { Button, buttonVariants } from "@/components/ui/button"
import { trackLandingCtaClicked } from "@/lib/analytics"
import type { ChangelogEntry } from "@/lib/changelog"
import type { ChangelogSummaryEntry, LandingReleasePreview } from "@/lib/changelog-summary"
import { cn } from "@/lib/utils"
import { DocumentNavigationLink } from "./document-navigation-link"
import heatmapStyles from "./landing-release-heatmap.module.css"

type LandingReleaseEntry =
  | ChangelogSummaryEntry
  | (Pick<ChangelogEntry, "version" | "date" | "summary" | "highlights"> & {
      readonly highlightCount?: number
    })

const getHighlightCount = (entry: LandingReleaseEntry) =>
  "highlightCount" in entry && typeof entry.highlightCount === "number"
    ? entry.highlightCount
    : "highlights" in entry
      ? entry.highlights.length
      : 0

const HEATMAP_DAY_MS = 86_400_000
const HEATMAP_SHORT_DATE = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" })

type ReleaseHeatmapLevel = 0 | 1 | 2 | 3

type ReleaseHeatmapDay = {
  readonly date: string
  readonly label: string
  readonly count: number
  readonly level: ReleaseHeatmapLevel
  readonly versions: readonly string[]
  readonly versionRange?: string
}

type ReleaseHeatmapWindow = {
  readonly anchorDate: string
  readonly rangeLabel: string
  readonly totalReleases: number
  readonly activeDays: number
  readonly days: readonly ReleaseHeatmapDay[]
}

const formatShortReleaseDate = (date: string) => HEATMAP_SHORT_DATE.format(new Date(`${date}T00:00:00Z`))

function leadReleaseTitle(summary: string): string {
  let depth = 0
  for (let i = 0; i < summary.length; i++) {
    const ch = summary[i]
    if (ch === "(") depth++
    else if (ch === ")" && depth > 0) depth--
    else if (depth === 0 && (summary.startsWith(" + ", i) || summary.startsWith(", ", i))) return summary.slice(0, i).trim()
  }
  return summary.trim()
}

const formatVersionRange = (versions: readonly string[]) =>
  versions.length <= 1 ? (versions[0] ?? "") : `${versions[0]} – ${versions[versions.length - 1]}`

const levelFromCount = (count: number): ReleaseHeatmapLevel =>
  count <= 0 ? 0 : count === 1 ? 1 : count === 2 ? 2 : 3

const EMPTY_HEATMAP_WINDOW: ReleaseHeatmapWindow = {
  anchorDate: "", rangeLabel: "", totalReleases: 0, activeDays: 0, days: [],
}

let summaryEntriesPromise: Promise<readonly ChangelogSummaryEntry[]> | null = null

function loadSummaryEntries(): Promise<readonly ChangelogSummaryEntry[]> {
  if (!summaryEntriesPromise) {
    summaryEntriesPromise = import("@/lib/changelog-summary.json")
      .then((mod) => mod.default as readonly ChangelogSummaryEntry[])
      .catch((err: unknown) => {
        summaryEntriesPromise = null
        throw err
      })
  }
  return summaryEntriesPromise
}

function buildHeatmapWindow(
  anchorDate: string,
  daysCount: number,
  resolveDay: (date: string, index: number) => Pick<ReleaseHeatmapDay, "count" | "versions" | "versionRange">,
): ReleaseHeatmapWindow {
  if (!anchorDate || daysCount <= 0) return EMPTY_HEATMAP_WINDOW
  const startMs = Date.parse(`${anchorDate}T00:00:00Z`) - (daysCount - 1) * HEATMAP_DAY_MS
  let totalReleases = 0
  let activeDays = 0
  const days: ReleaseHeatmapDay[] = Array.from({ length: daysCount }, (_, i) => {
    const dayMs = startMs + i * HEATMAP_DAY_MS
    const date = new Date(dayMs).toISOString().slice(0, 10)
    const { count, versions, versionRange } = resolveDay(date, i)
    if (count > 0) {
      totalReleases += count
      activeDays += 1
    }
    const label = HEATMAP_SHORT_DATE.format(new Date(dayMs))
    return { date, label, count, level: levelFromCount(count), versions, versionRange }
  })
  const rangeLabel = `${days[0].label} – ${days[days.length - 1].label}`
  return { anchorDate, rangeLabel, totalReleases, activeDays, days }
}

const expandReleaseHeatmapPreview = (preview: LandingReleasePreview): ReleaseHeatmapWindow =>
  buildHeatmapWindow(preview.anchorDate, preview.buckets.length, (_, i) => {
    const bucket = preview.buckets[i]
    return { count: bucket === 0 ? 0 : bucket[0], versions: [], versionRange: bucket === 0 ? "" : bucket[1] }
  })

export function buildReleaseHeatmapWindow(entries: readonly LandingReleaseEntry[], days = 30): ReleaseHeatmapWindow {
  if (entries.length === 0) return EMPTY_HEATMAP_WINDOW
  const byDate = new Map<string, LandingReleaseEntry[]>()
  for (const entry of entries) (byDate.get(entry.date) ?? byDate.set(entry.date, []).get(entry.date)!).push(entry)
  return buildHeatmapWindow(entries[0].date, days, (date) => {
    const dayEntries = byDate.get(date) ?? []
    return { count: dayEntries.length, versions: [...dayEntries].reverse().map((e) => e.version) }
  })
}

function LandingReleaseHeatmap({
  windowData,
  selectedDate,
  onSelectDate,
  onWarmEntries,
}: {
  windowData: ReleaseHeatmapWindow
  selectedDate: string | null
  onSelectDate: (date: string | null, trigger?: HTMLButtonElement | null) => void
  onWarmEntries?: () => void
}) {
  const dayCount = windowData.days.length
  if (dayCount === 0) return null

  return (
    <div
      className={heatmapStyles.heatmap}
      data-testid="landing-release-heatmap"
      onPointerEnter={onWarmEntries}
      onFocus={onWarmEntries}
    >
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="m-0 inline-flex items-baseline gap-1.5 text-foreground">
          <span className={cn(heatmapStyles.countValue, "leading-none tabular-nums")}>{windowData.totalReleases}</span>
          <span className="text-sm font-medium leading-tight text-muted-foreground">
            {windowData.totalReleases === 1
              ? m.home_release_count_in_days_one({ days: dayCount })
              : m.home_release_count_in_days_other({ days: dayCount })}
          </span>
        </p>
        <span className="whitespace-nowrap font-mono text-xs leading-tight tabular-nums text-muted-foreground">
          {windowData.activeDays === 1
            ? m.home_release_active_days_one({ count: windowData.activeDays })
            : m.home_release_active_days_other({ count: windowData.activeDays })}
        </span>
      </div>
      <div className={heatmapStyles.bezel}>
        <div
          role="group"
          aria-label={m.home_release_heatmap_aria({ days: dayCount, range: windowData.rangeLabel })}
          className={heatmapStyles.grid}
        >
          {windowData.days.map((day, index) => {
            const isSelected = selectedDate === day.date
            const rangeText = day.versionRange ?? formatVersionRange(day.versions)
            const releaseText = day.count === 0
              ? m.home_release_none_short()
              : day.count === 1
                ? m.home_release_day_count_range_one({ count: day.count, range: rangeText })
                : m.home_release_day_count_range_other({ count: day.count, range: rangeText })
            return (
              <Button
                key={day.date}
                type="button"
                unstyled
                className={heatmapStyles.cell}
                data-level={day.level}
                data-date={day.date}
                data-latest={index === windowData.days.length - 1 ? "true" : undefined}
                data-selected={isSelected ? "true" : undefined}
                aria-pressed={isSelected}
                aria-label={`${day.label}: ${releaseText}`}
                title={`${day.label} · ${releaseText}`}
                onClick={(event) => onSelectDate(isSelected ? null : day.date, event.currentTarget)}
              >
                {isSelected ? <span className={heatmapStyles.keyLed} aria-hidden="true" /> : null}
              </Button>
            )
          })}
        </div>
      </div>
      <div className="mt-2 flex justify-end font-mono text-xs leading-tight text-muted-foreground" aria-hidden="true">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span>{m.home_release_legend_less()}</span>
          <span className="inline-flex items-center gap-1">
            {([0, 1, 2, 3] as const).map((lvl) => <span key={lvl} className={heatmapStyles.swatch} data-level={lvl} />)}
          </span>
          <span>{m.home_release_legend_more()}</span>
        </span>
      </div>
    </div>
  )
}

function ReleaseRow({ entry }: { entry: LandingReleaseEntry }) {
  const leadTitle = leadReleaseTitle(entry.summary)
  const extraCount = Math.max(0, getHighlightCount(entry) - 1)
  return (
    <li>
      <ZoneLink
        zone="main"
        href={`/changelog#${entry.version}`}
        prefetch={false}
        data-testid={`landing-release-card-${entry.version}`}
        className={[
          "group -mx-3 flex min-h-11 items-baseline gap-4 rounded-xl px-3 py-3 text-sm text-foreground",
          "transition-colors duration-150 hover:bg-foreground/4 hover:text-primary",
          "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring",
          "motion-reduce:transition-none sm:text-base",
        ].join(" ")}
      >
        <time dateTime={entry.date} className="w-14 shrink-0 font-mono text-xs text-muted-foreground tabular-nums sm:text-sm">
          {formatShortReleaseDate(entry.date)}
        </time>
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2">
            <span className="font-medium">{leadTitle}</span>
            {extraCount > 0 ? (
              <span className="whitespace-nowrap text-muted-foreground">
                {` ${m.home_release_extra_highlights({ count: extraCount })}`}
              </span>
            ) : null}
          </span>
          <span className="mt-1 block font-mono text-xs text-muted-foreground tabular-nums sm:hidden">{entry.version}</span>
        </span>
        <span className="hidden w-16 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums sm:inline">{entry.version}</span>
        <ChevronRight className="size-4 shrink-0 self-center text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden="true" />
      </ZoneLink>
    </li>
  )
}

export function LandingReleaseSection({
  entries,
  preview,
  containerClassName,
  isLoggedIn = false,
}: {
  entries?: readonly LandingReleaseEntry[]
  preview?: LandingReleasePreview
  containerClassName: string
  isLoggedIn?: boolean
}) {
  const [loadedEntries, setLoadedEntries] = useState<readonly ChangelogSummaryEntry[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [selectedDate, setSelectedDate] = useState<string | null>(null)
  const [hasInteracted, setHasInteracted] = useState(false)
  const lastKeycapRef = useRef<HTMLButtonElement | null>(null)
  const mountedRef = useRef(true)
  const sectionRef = useCallback(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fullEntries = entries ?? loadedEntries
  const recentReleases = useMemo(
    () => (entries ? entries.slice(0, 5) : (preview?.recent ?? [])),
    [entries, preview],
  )
  const windowData = useMemo(
    () => (entries
      ? buildReleaseHeatmapWindow(entries)
      : preview
        ? expandReleaseHeatmapPreview(preview)
        : EMPTY_HEATMAP_WINDOW),
    [entries, preview],
  )

  if (recentReleases.length === 0) return null

  const warmEntries = () => {
    if (fullEntries) return
    setLoadFailed(false)
    void loadSummaryEntries().then(
      (loaded) => {
        if (mountedRef.current) setLoadedEntries(loaded)
      },
      () => {
        if (mountedRef.current) setLoadFailed(true)
      },
    )
  }
  const selectedDay = selectedDate ? windowData.days.find((d) => d.date === selectedDate) ?? null : null
  const recentMatch = selectedDate ? recentReleases.filter((entry) => entry.date === selectedDate) : []
  const selectedEntries = selectedDate
    ? (fullEntries
      ? fullEntries.filter((entry) => entry.date === selectedDate)
      : (selectedDay && recentMatch.length === selectedDay.count ? recentMatch : []))
    : []
  const needsFullEntries = Boolean(
    selectedDate && !fullEntries && selectedDay && selectedDay.count > 0 && selectedEntries.length < selectedDay.count,
  )
  const selectedCount = selectedDay ? selectedDay.count : selectedEntries.length
  const selectedLabel = selectedDate ? formatShortReleaseDate(selectedDate) : ""
  const handleSelectDate = (next: string | null, trigger?: HTMLButtonElement | null) => {
    setHasInteracted(true)
    if (trigger) lastKeycapRef.current = trigger
    if (next) warmEntries()
    setSelectedDate(next)
  }
  const handleBackToLatest = () => {
    handleSelectDate(null)
    lastKeycapRef.current?.focus()
  }

  return (
    <section
      ref={sectionRef}
      aria-label={m.home_release_section_aria()}
      data-testid="landing-release-section"
      className="bg-(--landing-section-bg) py-12"
      onKeyDown={(event) => {
        if (event.key === "Escape" && selectedDate) handleBackToLatest()
      }}
    >
      <div className={containerClassName}>
        <div className={cn("grid gap-6 lg:grid-cols-12", heatmapStyles.sectionGrid)}>
          <div className="flex flex-col justify-start lg:col-span-5">
            <p className="font-mono text-xs text-muted-foreground">{m.nav_changelog()}</p>
            <h2 className={cn("mt-2 text-balance text-foreground", heatmapStyles.heading)}>
              {m.home_release_heading_prefix()}<HandAccent>{m.home_release_heading_accent()}</HandAccent>
            </h2>
            <div className={heatmapStyles.introBody}>
              <LandingReleaseHeatmap
                windowData={windowData}
                selectedDate={selectedDate}
                onSelectDate={handleSelectDate}
                onWarmEntries={fullEntries ? undefined : warmEntries}
              />
              <div className={cn("pt-6", heatmapStyles.ctaWrap)}>
                <p className="text-balance text-base font-medium leading-snug text-foreground">
                  {m.home_release_tagline()}
                </p>
                <DocumentNavigationLink
                  href={isLoggedIn ? "/c/me" : "/sign-in"}
                  data-variant="default"
                  data-size="lg"
                  data-testid="landing-release-cta"
                  className={cn(buttonVariants({ size: "lg" }), "mt-3 h-11 px-5 sm:px-6")}
                  onClick={(event) =>
                    trackLandingCtaClicked(
                      { cta_name: isLoggedIn ? "recently_shipped_open_app" : "recently_shipped_get_started" },
                      event,
                    )
                  }
                >
                  <span>{isLoggedIn ? m.common_open_alook() : m.home_release_cta_ship()}</span>
                  <ArrowRight className="size-4" aria-hidden="true" />
                </DocumentNavigationLink>
              </div>
            </div>
          </div>

          <div className="min-w-0 lg:col-span-7">
            {selectedDate ? (
              <div key={selectedDate} className={heatmapStyles.slidePane} data-testid="landing-release-day-panel">
                <div className="mb-2.5 flex min-h-8 items-center justify-between gap-3">
                  <div className="inline-flex min-w-0 items-baseline gap-2">
                    <span className="text-sm font-bold tracking-tight text-foreground">{selectedLabel}</span>
                    <span className="font-mono text-xs tabular-nums text-muted-foreground">
                      {selectedCount === 0
                        ? m.home_release_none_short()
                        : selectedCount === 1
                          ? m.home_release_day_count_one({ count: selectedCount })
                          : m.home_release_day_count_other({ count: selectedCount })}
                    </span>
                  </div>
                  <Button
                    type="button"
                    unstyled
                    className={cn(heatmapStyles.backButton, "inline-flex min-h-8 cursor-pointer items-center rounded-md border-0 bg-transparent px-1 font-semibold whitespace-nowrap underline-offset-4 transition-colors")}
                    data-testid="landing-release-back-latest"
                    onClick={handleBackToLatest}
                  >
                    {m.home_release_back_latest()}
                  </Button>
                </div>
                {selectedEntries.length > 0 ? (
                  <ul className="space-y-1">
                    {selectedEntries.map((entry) => <ReleaseRow key={entry.version} entry={entry} />)}
                  </ul>
                ) : needsFullEntries && loadFailed ? (
                  <div className="flex flex-wrap items-center gap-3 px-1 py-7 text-sm text-muted-foreground">
                    <span>{m.home_release_day_load_error({ date: selectedLabel })}</span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="landing-release-retry"
                      onClick={warmEntries}
                    >
                      {m.common_action_try_again()}
                    </Button>
                  </div>
                ) : needsFullEntries ? (
                  <p className="px-1 py-7 text-sm leading-relaxed text-muted-foreground">
                    {m.home_release_loading()}
                  </p>
                ) : (
                  <p className="px-1 py-7 text-sm leading-relaxed text-muted-foreground">
                    {m.home_release_day_empty({ date: selectedLabel })}
                  </p>
                )}
              </div>
            ) : (
              <div key="latest" className={hasInteracted ? heatmapStyles.slidePane : undefined}>
                <ul className="space-y-1">
                  {recentReleases.map((entry, index) => {
                    if (index > 0) return <ReleaseRow key={entry.version} entry={entry} />
                    const leadTitle = leadReleaseTitle(entry.summary)
                    const extraCount = Math.max(0, getHighlightCount(entry) - 1)
                    return (
                      <li key={entry.version} className="pb-5 pt-1">
                        <div className="flex items-baseline gap-4">
                          <time dateTime={entry.date} className="w-14 shrink-0 font-mono text-xs font-medium text-foreground tabular-nums sm:text-sm">
                            {formatShortReleaseDate(entry.date)}
                          </time>
                          <div className="flex min-w-0 flex-1 flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between">
                            <ZoneLink
                              zone="main"
                              href={`/changelog#${entry.version}`}
                              prefetch={false}
                              data-testid={`landing-release-card-${entry.version}`}
                              className="group min-w-0 flex-1 rounded-lg text-foreground transition-colors duration-150 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring motion-reduce:transition-none"
                            >
                              <span className="inline-flex items-baseline gap-2">
                                <span className="font-mono text-sm font-bold tracking-tight text-foreground tabular-nums sm:text-base">{entry.version}</span>
                                <span className="text-xs font-medium text-primary">
                                  {m.home_release_latest_badge()}
                                </span>
                              </span>
                              <span className="mt-1 block text-base font-semibold leading-snug">
                                <span>{leadTitle}</span>
                                {extraCount > 0 ? (
                                  <span className="whitespace-nowrap text-sm font-normal text-muted-foreground">
                                    {` ${m.home_release_extra_highlights({ count: extraCount })}`}
                                  </span>
                                ) : null}
                              </span>
                            </ZoneLink>
                            <ZoneLink
                              zone="main"
                              href="/download"
                              prefetch={false}
                              data-variant="outline"
                              data-testid="landing-release-featured"
                              className={cn(buttonVariants({ variant: "outline", size: "sm" }), "shrink-0 gap-1.5")}
                            >
                              <span>{m.home_release_try_latest()}</span>
                              <ArrowRight className="size-3.5" aria-hidden="true" />
                            </ZoneLink>
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </div>
            )}

            <ZoneLink
              zone="main"
              href="/changelog"
              prefetch={false}
              data-testid="landing-release-explore-more"
              className="group mt-6 -ml-3 inline-flex min-h-11 items-center gap-1.5 self-start rounded-lg px-3 text-sm font-medium text-primary transition-colors duration-150 hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring motion-reduce:transition-none"
            >
              <span>{m.home_release_explore_more()}</span>
              <ArrowRight className="size-4 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none" aria-hidden="true" />
            </ZoneLink>
          </div>
        </div>
      </div>
    </section>
  )
}
