"use client"

import type { CSSProperties } from "react"
import { Check, Eye, Palette } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_PACKS,
  getThemePack,
  packSupportsMode,
  type ThemePackSwatchSpec,
} from "@/lib/theme/registry"
import {
  resolveServerThemePackId,
  setServerThemeModeOverride,
  setServerThemeOptOut,
  useServerThemeModeOverride,
  useServerThemeOptOut,
  useShellThemeScope,
} from "@/lib/theme/theme-scope"
import { usePersonalAppearance } from "@/lib/theme/personal-appearance"
import { tid } from "@/lib/community/testids"
import { preloadThemePack } from "@/lib/theme/theme-styles"
import { cn } from "@/lib/utils"
import styles from "./server-settings-theme.module.css"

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
  const packs = THEME_PACKS

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-muted-foreground">
        Sets the default theme for <span className="font-medium text-foreground">{serverName}</span> and its invite page.
      </p>

      <div
        role="radiogroup"
        aria-label="Server theme"
        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
      >
        {packs.map((pack) => {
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
                "stagger-fade flex flex-col gap-3 rounded-xl border p-3.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60",
                selected
                  ? "border-primary bg-accent/55"
                  : "border-border bg-card hover:bg-accent/35",
              )}
            >
              <ThemePackSwatch swatch={pack.swatch} />
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <span>{pack.id === DEFAULT_THEME_PACK_ID ? "Default" : pack.label}</span>
                    {pack.supportedModes.length === 1 && (
                      <Badge variant="outline" className="px-1.5 py-0 text-xs">
                        {pack.supportedModes[0] === "dark" ? "Dark" : "Light"}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {pack.id === DEFAULT_THEME_PACK_ID
                      ? "Follows each member's own theme."
                      : pack.description}
                  </p>
                </div>
                {selected && (
                  <span
                    aria-hidden="true"
                    className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                  >
                    <Check className="size-3" />
                  </span>
                )}
              </div>
            </button>
          )
        })}
      </div>

      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-start gap-2.5 text-xs leading-relaxed text-muted-foreground">
          <Palette className="mt-0.5 size-3.5 shrink-0" />
          <span>
            Members keep their own rail and account bar, and can opt out under Personal → Appearance.
          </span>
        </CardContent>
      </Card>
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
  const { serverPolicy } = usePersonalAppearance()
  const optedOut = useServerThemeOptOut(serverId)
  const modeOverride = useServerThemeModeOverride(serverId)
  const serverPackId = resolveServerThemePackId(serverTheme)
  const serverPack = getThemePack(serverPackId)
  const hasCustomServerTheme = serverPackId !== DEFAULT_THEME_PACK_ID
  const isDarkOnlyServerPack = hasCustomServerTheme && !packSupportsMode(serverPack, "light")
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
    <div className="space-y-4">
      <Card size="sm">
        <CardContent className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              Show this server&apos;s custom theme
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {globalPersonalOnly
                ? "Your global Server themes setting is Personal only. Switch it in User Settings → Appearance to view server themes."
                : <>Only affects how <span className="font-medium text-foreground">{serverName}</span> looks on this device. Turn off to always use your personal Alook theme here.</>}
            </p>
          </div>
          <Switch
            aria-label="Show this server's custom theme"
            checked={!globalPersonalOnly && !optedOut}
            disabled={globalPersonalOnly}
            onCheckedChange={(checked) => setServerThemeOptOut(serverId, !checked)}
            className="mt-0.5"
          />
        </CardContent>
      </Card>

      {showDarkOptIn && (
        <Card size="sm">
          <CardContent className="flex items-start justify-between gap-4">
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
              className="mt-0.5"
            />
          </CardContent>
        </Card>
      )}

      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-start gap-2.5 text-xs leading-relaxed text-muted-foreground">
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
        </CardContent>
      </Card>
    </div>
  )
}
