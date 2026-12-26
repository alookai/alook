"use client"

import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import { parseServerThemeConfig } from "@alook/shared/server-theme"
import { Check, ChevronLeft, ChevronRight, Eye } from "@/components/icons/lucide"
import { Switch } from "@/components/ui/switch"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_PACKS,
  getThemePack,
  packSupportsMode,
  type ThemePackId,
  type ThemePackSwatchSpec,
} from "@/lib/theme/registry"
import {
  createThemeScope,
  resolveServerThemePackId,
  setServerThemeModeOverride,
  setServerThemeOptOut,
  useHydratedThemeScope,
  useServerThemeModeOverride,
  useServerThemeOptOut,
  useShellThemeScope,
} from "@/lib/theme/theme-scope"
import {
  resolveRuntimeGlobalServerThemePolicy,
  usePersonalAppearance,
} from "@/lib/theme/personal-appearance"
import { tid } from "@/lib/community/testids"
import { preloadThemePack } from "@/lib/theme/theme-styles"
import { cn } from "@/lib/utils"
import styles from "./server-settings-theme.module.css"

function clampSplit(value: number): number {
  return Math.min(90, Math.max(10, Math.round(value)))
}

function toSwatchVars(swatch: ThemePackSwatchSpec): CSSProperties {
  return {
    "--swatch-bg": swatch.bg,
    "--swatch-border": swatch.border,
    "--swatch-shadow": swatch.shadow ?? "none",
    "--swatch-bar-bg": swatch.barBg,
    "--swatch-bar-border": swatch.barBorder,
    "--swatch-active": swatch.active,
    "--swatch-active-shadow": swatch.activeShadow ?? "none",
    "--swatch-muted": swatch.muted,
    "--swatch-line-primary": swatch.linePrimary,
    "--swatch-line-secondary": swatch.lineSecondary,
    "--swatch-cta": swatch.cta,
    "--swatch-cta-border": swatch.ctaBorder ?? "none",
    "--swatch-cta-shadow": swatch.ctaShadow ?? "none",
    "--swatch-cta-radius": swatch.ctaRadius ?? "3px",
  } as CSSProperties
}

function renderSwatchContent(swatch: ThemePackSwatchSpec) {
  return (
    <>
      <div
        className={cn(
          styles.swatchBar,
          swatch.barJustify === "around" ? styles.barAround : styles.barStart,
        )}
      >
        {swatch.dots.map((dot, idx) => (
          <span
            key={idx}
            className={styles.dot}
            style={{
              backgroundColor: dot.color,
              boxShadow: dot.glow,
            }}
          />
        ))}
      </div>
      <div className={styles.swatchBody}>
        <div className={styles.swatchRail}>
          <span className={styles.railActive} />
          <span className={styles.railMuted} />
        </div>
        <div className={styles.swatchLines}>
          <span className={styles.linePrimary} />
          <span className={styles.lineSecondary} />
        </div>
        <span className={styles.cta} />
      </div>
    </>
  )
}

export function ThemePackSwatch({
  swatch,
  splitRight,
}: {
  swatch: ThemePackSwatchSpec
  splitRight?: ThemePackSwatchSpec
}) {
  if (splitRight) {
    return (
      <div aria-hidden="true" className={styles.swatch} style={toSwatchVars(swatch)}>
        <div className={styles.swatchSplit}>
          <div className={styles.swatchSplitHalf} style={toSwatchVars(swatch)}>
            {renderSwatchContent(swatch)}
          </div>
          <div className={styles.swatchSplitHalf} style={toSwatchVars(splitRight)}>
            {renderSwatchContent(splitRight)}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div aria-hidden="true" className={styles.swatch} style={toSwatchVars(swatch)}>
      {renderSwatchContent(swatch)}
    </div>
  )
}

function SplitPreviewPaneContent({ serverName }: { serverName: string }) {
  return (
    <>
      <div className={styles.previewRail} aria-hidden="true">
        <span className="size-2.5 rounded bg-primary" />
        <span className="size-2.5 rounded-full bg-muted" />
        <span className="size-2.5 rounded-full bg-muted" />
      </div>
      <div className={styles.previewSidebar} aria-hidden="true">
        <span data-channel-tree-row="" data-active="true" className={styles.previewChannelActive}>
          <span className={styles.previewChannelLabel}># general</span>
        </span>
        <span className={styles.previewChannelMuted}>
          <span className={styles.previewChannelLabel}># design</span>
        </span>
        <span className={styles.previewChannelMuted}>
          <span className={styles.previewChannelLabel}># releases</span>
        </span>
      </div>
      <div className={styles.previewMain} aria-hidden="true">
        <div className={styles.previewMsg}>
          <span className="truncate text-xs font-semibold leading-snug text-foreground">
            {serverName || "Server"}
          </span>
          <span className="text-xs leading-tight text-muted-foreground">Live preview</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className={styles.previewLink}>#general</span>
          <span className={styles.previewCta}>Join</span>
        </div>
      </div>
    </>
  )
}

function ServerThemeSplitPreview({
  packId,
  serverName,
}: {
  packId: ThemePackId
  serverName: string
}) {
  const [split, setSplit] = useState(50)
  const frameRef = useRef<HTMLDivElement>(null)
  const dragRectRef = useRef<{ left: number; width: number } | null>(null)

  const rawLightScope = useMemo(
    () => createThemeScope({ scopeId: `preview-light:${packId}`, packId, mode: "light" }),
    [packId],
  )
  const rawDarkScope = useMemo(
    () => createThemeScope({ scopeId: `preview-dark:${packId}`, packId, mode: "dark" }),
    [packId],
  )
  const lightScope = useHydratedThemeScope(rawLightScope) ?? rawLightScope
  const darkScope = useHydratedThemeScope(rawDarkScope) ?? rawDarkScope
  const lightDomProps = useMemo(() => getThemeScopeDomProps(lightScope), [lightScope])
  const darkDomProps = useMemo(() => getThemeScopeDomProps(darkScope), [darkScope])

  const updateSplitFromClientX = useCallback(
    (clientX: number, rect: { left: number; width: number }) => {
      if (rect.width <= 0) return
      setSplit(clampSplit(((clientX - rect.left) / rect.width) * 100))
    },
    [],
  )

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const container = frameRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      dragRectRef.current = { left: rect.left, width: rect.width }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      updateSplitFromClientX(event.clientX, dragRectRef.current)
    },
    [updateSplitFromClientX],
  )

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!dragRectRef.current) return
      updateSplitFromClientX(event.clientX, dragRectRef.current)
    },
    [updateSplitFromClientX],
  )

  const endDrag = useCallback(() => {
    dragRectRef.current = null
  }, [])

  const onHandleKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault()
      setSplit((prev) => clampSplit(prev - 5))
    } else if (event.key === "ArrowRight") {
      event.preventDefault()
      setSplit((prev) => clampSplit(prev + 5))
    } else if (event.key === "Home") {
      event.preventDefault()
      setSplit(10)
    } else if (event.key === "End") {
      event.preventDefault()
      setSplit(90)
    }
  }, [])

  const splitStyle = useMemo(() => ({ "--split": `${split}%` }) as CSSProperties, [split])

  return (
    <div
      ref={frameRef}
      style={splitStyle}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      data-slot="server-theme-split-preview"
      data-base-ui-swipe-ignore=""
      data-swipe-ignore=""
      className={styles.previewFrame}
    >
      <div
        {...darkDomProps}
        data-slot="server-theme-preview-pane"
        data-preview-pane="dark"
        className={cn(darkDomProps.className, styles.previewPane)}
      >
        <SplitPreviewPaneContent serverName={serverName} />
      </div>
      <div
        {...lightDomProps}
        data-slot="server-theme-preview-pane"
        data-preview-pane="light"
        className={cn(lightDomProps.className, styles.previewPane, styles.previewLightPane)}
      >
        <SplitPreviewPaneContent serverName={serverName} />
      </div>

      <span className={cn(styles.previewCornerTag, "left-2")}>Light</span>
      <span className={cn(styles.previewCornerTag, "right-2")}>Dark</span>

      <button
        type="button"
        role="slider"
        aria-label="Light and dark split preview"
        aria-valuemin={10}
        aria-valuemax={90}
        aria-valuenow={split}
        data-testid={tid.serverThemePreviewHandle}
        onKeyDown={onHandleKeyDown}
        className={cn(
          styles.previewDivider,
          "focus-visible:outline-none focus-visible:[&>span:last-child]:ring-2 focus-visible:[&>span:last-child]:ring-ring",
        )}
      >
        <span aria-hidden="true" className={styles.previewDividerLine} />
        <span aria-hidden="true" className={styles.previewHandleKnob}>
          <span className="inline-flex items-center -space-x-1">
            <ChevronLeft className="size-3" />
            <ChevronRight className="size-3" />
          </span>
        </span>
      </button>
    </div>
  )
}

export function ServerSettingsAdminTheme({
  serverName,
  serverTheme,
  saving = false,
  onUpdateTheme,
}: {
  serverName: string
  serverTheme?: string | null
  saving?: boolean
  onUpdateTheme?: (theme: string | null) => void
}) {
  const activePackId = resolveServerThemePackId(serverTheme)

  return (
    <div className="space-y-4">
      <ServerThemeSplitPreview packId={activePackId} serverName={serverName} />

      <div
        role="radiogroup"
        aria-label="Server theme"
        className="grid grid-cols-1 gap-3 sm:grid-cols-3"
      >
        {THEME_PACKS.map((pack) => {
          const selected = pack.id === activePackId
          const nextValue = pack.id === DEFAULT_THEME_PACK_ID ? null : pack.id
          return (
            <button
              key={pack.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={saving || !onUpdateTheme}
              data-theme-pack-option={pack.id}
              onPointerEnter={() => preloadThemePack(pack.id)}
              onFocus={() => preloadThemePack(pack.id)}
              onClick={() => {
                if (selected || saving) return
                onUpdateTheme?.(nextValue)
              }}
              className={cn(
                "stagger-fade flex flex-col gap-2.5 rounded-xl border p-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60",
                selected
                  ? "border-primary bg-accent/55"
                  : "border-border bg-card hover:bg-accent/35",
              )}
            >
              <ThemePackSwatch swatch={pack.swatch} splitRight={pack.darkSwatch} />
              <div className="flex items-center justify-between gap-2 px-0.5">
                <span className="truncate text-sm font-medium text-foreground">
                  {pack.id === DEFAULT_THEME_PACK_ID ? "Default" : pack.label}
                </span>
                {selected && (
                  <span
                    aria-hidden="true"
                    className="grid size-4.5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                  >
                    <Check className="size-3" />
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function ServerSettingsPersonalAppearance({
  serverId,
  serverName,
  serverTheme,
}: {
  serverId: string
  serverName: string
  serverTheme?: string | null
}) {
  const shellScope = useShellThemeScope()
  const { serverPolicy: storedServerPolicy } = usePersonalAppearance()
  const serverPolicy = resolveRuntimeGlobalServerThemePolicy(storedServerPolicy)
  const optedOut = useServerThemeOptOut(serverId)
  const modeOverride = useServerThemeModeOverride(serverId)
  const parsedServerTheme = parseServerThemeConfig(serverTheme)
  const serverPackId = resolveServerThemePackId(serverTheme)
  const serverPack = getThemePack(serverPackId)
  const hasCustomServerTheme = serverPackId !== DEFAULT_THEME_PACK_ID
  const isDarkOnlyServerPack =
    hasCustomServerTheme
    && (!packSupportsMode(serverPack, "light") || parsedServerTheme?.mode === "dark")
  const globalPersonalOnly = serverPolicy === "personal-only"
  const globalAccentOnly = serverPolicy === "accent-only"
  const showDarkOptIn =
    isDarkOnlyServerPack
    && shellScope.mode === "light"
    && !optedOut
    && !globalPersonalOnly
    && !globalAccentOnly
  const darkOptedIn = modeOverride === "dark"

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium text-foreground">
            Show this server&apos;s custom theme
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {globalPersonalOnly
              ? <span>Your global Server themes setting is Personal only. Switch it in User Settings → Appearance to view server themes.</span>
              : <span>Only affects how <span className="font-medium text-foreground">{serverName}</span> looks on this device. Turn off to always use your personal Alook theme here.</span>}
          </p>
        </div>
        <Switch
          aria-label="Show this server's custom theme"
          checked={!globalPersonalOnly && !optedOut}
          disabled={globalPersonalOnly}
          onCheckedChange={(checked) => setServerThemeOptOut(serverId, !checked)}
          className="mt-0.5 shrink-0"
        />
      </div>

      {showDarkOptIn && (
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              Experience {serverPack.label}&apos;s full dark theme
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {darkOptedIn
                ? `Viewing ${serverName} in ${serverPack.label}'s full dark theme while keeping your light rail and account bar.`
                : `Light-safe accent active — keeps your light canvas with ${serverPack.label} accents.`}
            </p>
          </div>
          <Switch
            data-testid={tid.serverThemeDarkOptIn}
            aria-label={`Experience ${serverPack.label}'s full dark theme`}
            checked={darkOptedIn}
            onCheckedChange={(checked) =>
              setServerThemeModeOverride(serverId, checked ? "dark" : "inherit")
            }
            className="mt-0.5 shrink-0"
          />
        </div>
      )}

      <div className={`flex items-start gap-2.5 ${SURFACE_TONAL_CLASS} px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground`}>
        <Eye className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {globalPersonalOnly
            ? `Global Personal only mode is active — viewing ${serverName} in your personal Alook theme.`
            : hasCustomServerTheme
              ? optedOut
                ? `Custom theme hidden for you — viewing ${serverName} in your personal Alook theme.`
                : globalAccentOnly
                  ? `Global Accent only mode is active — keeping your personal canvas with ${serverPack.label} accents.`
                  : showDarkOptIn && !darkOptedIn
                    ? `${serverName} uses the dark-only ${serverPack.label} theme. Light-safe accent mode keeps your light canvas until you opt in to full dark above.`
                    : `${serverName} uses the ${serverPack.label} theme. Turn this off anytime to switch back to your personal Alook theme.`
              : `${serverName} currently uses the default Alook theme. If an admin enables a custom theme later, this switch controls whether you see it.`}
        </span>
      </div>
    </div>
  )
}
