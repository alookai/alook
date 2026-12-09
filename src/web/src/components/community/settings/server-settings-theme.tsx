"use client"

import { Check, Eye, Palette } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent } from "@/components/ui/card"
import { Switch } from "@/components/ui/switch"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_PACKS,
  getThemePack,
  type ThemePackId,
} from "@/lib/theme/registry"
import {
  resolveServerThemePackId,
  setServerThemeOptOut,
  useServerThemeOptOut,
} from "@/lib/theme/theme-scope"
import { preloadThemePack } from "@/lib/theme/theme-styles"
import { cn } from "@/lib/utils"
import styles from "./server-settings-theme.module.css"

function ThemePackSwatch({ packId }: { packId: ThemePackId }) {
  if (packId === "shipmas") {
    return (
      <div aria-hidden="true" className={cn(styles.swatch, styles.shipmas)}>
        <div className={styles.shipmasBar}>
          <span className={cn(styles.bulbDot, styles.bulbAmber)} />
          <span className={cn(styles.bulbDot, styles.bulbRed)} />
          <span className={cn(styles.bulbDot, styles.bulbTeal)} />
          <span className={cn(styles.bulbDot, styles.bulbWarm)} />
          <span className={cn(styles.bulbDot, styles.bulbPine)} />
        </div>
        <div className={styles.swatchBody}>
          <div className={styles.swatchRail}>
            <span className={styles.shipmasActive} />
            <span className={styles.shipmasMuted} />
          </div>
          <div className={styles.swatchLines}>
            <span className={styles.shipmasLinePrimary} />
            <span className={styles.shipmasLineSecondary} />
          </div>
          <span className={styles.shipmasCta} />
        </div>
      </div>
    )
  }

  return (
    <div aria-hidden="true" className={cn(styles.swatch, styles.defaultPack)}>
      <div className={styles.defaultBar}>
        <span className={styles.defaultDot} />
        <span className={styles.defaultDot} />
      </div>
      <div className={styles.swatchBody}>
        <div className={styles.swatchRail}>
          <span className={styles.defaultActive} />
          <span className={styles.defaultMuted} />
        </div>
        <div className={styles.swatchLines}>
          <span className={styles.defaultLinePrimary} />
          <span className={styles.defaultLineSecondary} />
        </div>
        <span className={styles.defaultCta} />
      </div>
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
      <div className="space-y-1">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Choose the visual theme for <span className="font-medium text-foreground">{serverName}</span>. Applies to channels, settings, dialogs, and invite links for everyone in this server.
        </p>
      </div>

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
                "flex flex-col gap-3 rounded-xl border p-3.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60",
                selected
                  ? "border-primary bg-accent/55"
                  : "border-border bg-card hover:bg-accent/35",
              )}
            >
              <ThemePackSwatch packId={pack.id} />
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    <span>{pack.id === DEFAULT_THEME_PACK_ID ? "Default" : pack.label}</span>
                    {pack.supportedModes.length === 1 && (
                      <Badge variant="outline" className="px-1.5 py-0 text-xs">
                        Dark
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {pack.id === DEFAULT_THEME_PACK_ID
                      ? "Follows each member's personal Alook theme."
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
            Each member&apos;s personal server rail and account bar stay in their own theme, and anyone can turn off custom server themes for themselves under Personal → Appearance.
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
  const optedOut = useServerThemeOptOut(serverId)
  const serverPackId = resolveServerThemePackId(serverTheme)
  const serverPack = getThemePack(serverPackId)
  const hasCustomServerTheme = serverPackId !== DEFAULT_THEME_PACK_ID

  return (
    <div className="space-y-4">
      <Card size="sm">
        <CardContent className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              Show this server&apos;s custom theme
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Only affects how <span className="font-medium text-foreground">{serverName}</span> looks on this device. Turn off to always use your personal Alook theme here.
            </p>
          </div>
          <Switch
            aria-label="Show this server's custom theme"
            checked={!optedOut}
            onCheckedChange={(checked) => setServerThemeOptOut(serverId, !checked)}
            className="mt-0.5"
          />
        </CardContent>
      </Card>

      <Card size="sm" className="bg-muted/35">
        <CardContent className="flex items-start gap-2.5 text-xs leading-relaxed text-muted-foreground">
          <Eye className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {hasCustomServerTheme
              ? optedOut
                ? `Custom theme hidden for you — viewing ${serverName} in your personal Alook theme.`
                : `${serverName} uses the ${serverPack.label} theme. Turn this off anytime to switch back to your personal Alook theme.`
              : `${serverName} currently uses the default Alook theme. If an admin enables a custom theme later, this switch controls whether you see it.`}
          </span>
        </CardContent>
      </Card>
    </div>
  )
}
